import { readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

export type CgroupVersion = "v1" | "v2";

export type CgroupMemoryLimitResult =
  | { kind: "limit"; bytes: number; version: CgroupVersion }
  | { kind: "unlimited"; version: CgroupVersion }
  | { kind: "unavailable" };

export interface CgroupPaths {
  cgroupRoot?: string;
  procCgroupPath?: string;
}

const DEFAULT_CGROUP_ROOT = "/sys/fs/cgroup";
const DEFAULT_PROC_CGROUP_PATH = "/proc/self/cgroup";
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

type OptionalFileResult = { kind: "ok"; content: string } | { kind: "missing" } | { kind: "error" };

function isMissingError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return error.code === "ENOENT" || error.code === "ENOTDIR";
}

async function readOptionalFile(
  filePath: string,
  signal?: AbortSignal,
): Promise<OptionalFileResult> {
  try {
    const content = await readFile(filePath, { encoding: "utf8", signal });
    return { kind: "ok", content };
  } catch (error) {
    if (isMissingError(error)) return { kind: "missing" };
    return { kind: "error" };
  }
}

function parseProcCgroup(content: string): { v2Path?: string; v1MemoryPath?: string } {
  let v2Path: string | undefined;
  let v1MemoryPath: string | undefined;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const first = line.indexOf(":");
    const second = first === -1 ? -1 : line.indexOf(":", first + 1);
    if (first === -1 || second === -1) continue;
    const hierarchyId = line.slice(0, first);
    const controllers = line.slice(first + 1, second);
    const cgroupPath = line.slice(second + 1);
    if (hierarchyId === "0" && controllers === "") {
      v2Path = cgroupPath;
    } else if (controllers.split(",").includes("memory")) {
      v1MemoryPath = cgroupPath;
    }
  }
  return { v2Path, v1MemoryPath };
}

function buildAncestorDirectories(baseRoot: string, cgroupPath?: string): string[] | null {
  const resolvedBase = resolve(baseRoot);
  if (!cgroupPath || cgroupPath === "/") return [resolvedBase];
  if (cgroupPath.includes("\0")) return null;
  const segments: string[] = [];
  for (const segment of cgroupPath.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") return null;
    segments.push(segment);
  }
  const directories: string[] = [];
  const prefix = resolvedBase.endsWith(sep) ? resolvedBase : `${resolvedBase}${sep}`;
  for (let i = segments.length; i >= 1; i--) {
    const dir = resolve(resolvedBase, ...segments.slice(0, i));
    if (!dir.startsWith(prefix)) return null;
    directories.push(dir);
  }
  directories.push(resolvedBase);
  return directories;
}

type ParsedByteCount =
  | { kind: "limit"; bytes: number }
  | { kind: "overflow" }
  | { kind: "invalid" };

function parsePositiveInt(raw: string): ParsedByteCount {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return { kind: "invalid" };
  const value = BigInt(trimmed);
  if (value <= 0n) return { kind: "invalid" };
  if (value > MAX_SAFE_BIGINT) return { kind: "overflow" };
  return { kind: "limit", bytes: Number(value) };
}

async function readV2Limit(
  cgroupRoot: string,
  v2Path: string | undefined,
  signal?: AbortSignal,
): Promise<CgroupMemoryLimitResult | undefined> {
  const directories = buildAncestorDirectories(cgroupRoot, v2Path);
  if (!directories) return { kind: "unavailable" };
  let sawFile = false;
  let minBytes: number | undefined;
  for (const dir of directories) {
    if (signal?.aborted) return { kind: "unavailable" };
    const file = await readOptionalFile(join(dir, "memory.max"), signal);
    if (file.kind === "missing") continue;
    if (file.kind === "error") return { kind: "unavailable" };
    sawFile = true;
    const trimmed = file.content.trim();
    if (trimmed === "max") continue;
    const parsed = parsePositiveInt(trimmed);
    if (parsed.kind !== "limit") return { kind: "unavailable" };
    if (minBytes === undefined || parsed.bytes < minBytes) minBytes = parsed.bytes;
  }
  if (!sawFile) return undefined;
  if (minBytes !== undefined) return { kind: "limit", bytes: minBytes, version: "v2" };
  return { kind: "unlimited", version: "v2" };
}

async function readV1Limit(
  cgroupRoot: string,
  v1MemoryPath: string | undefined,
  signal?: AbortSignal,
): Promise<CgroupMemoryLimitResult> {
  const v1Root = join(cgroupRoot, "memory");
  const directories = buildAncestorDirectories(v1Root, v1MemoryPath);
  if (!directories) return { kind: "unavailable" };
  let sawFile = false;
  let minBytes: number | undefined;
  let firstExistingDir: string | undefined;
  for (const dir of directories) {
    if (signal?.aborted) return { kind: "unavailable" };
    const file = await readOptionalFile(join(dir, "memory.limit_in_bytes"), signal);
    if (file.kind === "missing") continue;
    if (file.kind === "error") return { kind: "unavailable" };
    sawFile = true;
    firstExistingDir ??= dir;
    const parsed = parsePositiveInt(file.content);
    if (parsed.kind === "invalid") return { kind: "unavailable" };
    if (parsed.kind === "limit" && (minBytes === undefined || parsed.bytes < minBytes)) {
      minBytes = parsed.bytes;
    }
  }
  if (!sawFile) return { kind: "unavailable" };
  if (firstExistingDir) {
    if (signal?.aborted) return { kind: "unavailable" };
    const stat = await readOptionalFile(join(firstExistingDir, "memory.stat"), signal);
    if (stat.kind === "error") return { kind: "unavailable" };
    if (stat.kind === "ok") {
      const match = /^hierarchical_memory_limit\s+(\S+)$/m.exec(stat.content);
      if (match) {
        const parsed = parsePositiveInt(match[1]);
        if (parsed.kind === "invalid") return { kind: "unavailable" };
        if (parsed.kind === "limit" && (minBytes === undefined || parsed.bytes < minBytes)) {
          minBytes = parsed.bytes;
        }
      }
    }
  }
  if (minBytes !== undefined) return { kind: "limit", bytes: minBytes, version: "v1" };
  return { kind: "unlimited", version: "v1" };
}

export async function readCgroupMemoryLimit(
  paths?: CgroupPaths,
  signal?: AbortSignal,
): Promise<CgroupMemoryLimitResult> {
  if (signal?.aborted) return { kind: "unavailable" };
  const cgroupRoot = paths?.cgroupRoot ?? DEFAULT_CGROUP_ROOT;
  const procCgroupPath = paths?.procCgroupPath ?? DEFAULT_PROC_CGROUP_PATH;
  const proc = await readOptionalFile(procCgroupPath, signal);
  if (proc.kind === "error") return { kind: "unavailable" };
  const { v2Path, v1MemoryPath } = proc.kind === "ok" ? parseProcCgroup(proc.content) : {};
  const v2 = await readV2Limit(cgroupRoot, v2Path, signal);
  if (v2) return v2;
  return readV1Limit(cgroupRoot, v1MemoryPath, signal);
}
