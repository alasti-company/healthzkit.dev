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
  procMountInfoPath?: string;
}

const DEFAULT_CGROUP_ROOT = "/sys/fs/cgroup";
const DEFAULT_PROC_CGROUP_PATH = "/proc/self/cgroup";
const DEFAULT_PROC_MOUNTINFO_PATH = "/proc/self/mountinfo";
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

type OptionalFileResult = { kind: "ok"; content: string } | { kind: "missing" } | { kind: "error" };

interface MountEntry {
  mountRoot: string;
  mountPoint: string;
}

interface ParsedMountInfo {
  v2?: MountEntry;
  v1Memory?: MountEntry;
}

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

function unescapeMountField(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_, oct: string) =>
    String.fromCharCode(Number.parseInt(oct, 8)),
  );
}

function parseMountInfo(content: string): ParsedMountInfo {
  let v2: MountEntry | undefined;
  let v1Memory: MountEntry | undefined;
  const defaultV1MountPoint = `${DEFAULT_CGROUP_ROOT}/memory`;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const fields = line.split(" ");
    const separator = fields.indexOf("-", 6);
    if (separator === -1 || separator + 3 >= fields.length) continue;
    const mountRoot = unescapeMountField(fields[3]);
    const mountPoint = unescapeMountField(fields[4]);
    const fsType = fields[separator + 1];
    const superOptions = fields[separator + 3];
    if (fsType === "cgroup2") {
      if (!v2 || mountPoint === DEFAULT_CGROUP_ROOT) {
        v2 = { mountRoot, mountPoint };
      }
    } else if (fsType === "cgroup" && superOptions.split(",").includes("memory")) {
      if (!v1Memory || mountPoint === defaultV1MountPoint) {
        v1Memory = { mountRoot, mountPoint };
      }
    }
  }
  return { v2, v1Memory };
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

function splitCgroupSegments(cgroupPath: string): string[] | null {
  if (cgroupPath.includes("\0")) return null;
  const segments: string[] = [];
  for (const segment of cgroupPath.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") return null;
    segments.push(segment);
  }
  return segments;
}

function translateCgroupPath(
  cgroupPath: string | undefined,
  mountRoot: string | undefined,
): string[] | null {
  const processSegments = cgroupPath ? splitCgroupSegments(cgroupPath) : [];
  if (processSegments === null) return null;
  if (!mountRoot) return processSegments;
  const rootSegments = splitCgroupSegments(mountRoot);
  if (rootSegments === null) return null;
  if (processSegments.length < rootSegments.length) return null;
  for (let i = 0; i < rootSegments.length; i++) {
    if (processSegments[i] !== rootSegments[i]) return null;
  }
  return processSegments.slice(rootSegments.length);
}

function buildAncestorDirectories(baseRoot: string, segments: string[]): string[] | null {
  const resolvedBase = resolve(baseRoot);
  if (segments.length === 0) return [resolvedBase];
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
  v2Root: string,
  v2Path: string | undefined,
  mountRoot: string | undefined,
  signal?: AbortSignal,
): Promise<CgroupMemoryLimitResult | undefined> {
  const segments = translateCgroupPath(v2Path, mountRoot);
  if (!segments) return { kind: "unavailable" };
  const directories = buildAncestorDirectories(v2Root, segments);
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
  v1Root: string,
  v1MemoryPath: string | undefined,
  mountRoot: string | undefined,
  signal?: AbortSignal,
): Promise<CgroupMemoryLimitResult> {
  const segments = translateCgroupPath(v1MemoryPath, mountRoot);
  if (!segments) return { kind: "unavailable" };
  const directories = buildAncestorDirectories(v1Root, segments);
  if (!directories) return { kind: "unavailable" };

  let leafIndex = -1;
  let leafLimit: ParsedByteCount | undefined;
  for (let i = 0; i < directories.length; i++) {
    if (signal?.aborted) return { kind: "unavailable" };
    const file = await readOptionalFile(join(directories[i], "memory.limit_in_bytes"), signal);
    if (file.kind === "missing") continue;
    if (file.kind === "error") return { kind: "unavailable" };
    const parsed = parsePositiveInt(file.content);
    if (parsed.kind === "invalid") return { kind: "unavailable" };
    leafIndex = i;
    leafLimit = parsed;
    break;
  }
  if (leafIndex === -1 || !leafLimit) return { kind: "unavailable" };

  let minBytes = leafLimit.kind === "limit" ? leafLimit.bytes : undefined;
  if (signal?.aborted) return { kind: "unavailable" };
  const stat = await readOptionalFile(join(directories[leafIndex], "memory.stat"), signal);
  if (stat.kind === "error") return { kind: "unavailable" };

  let usedStatHierarchicalLimit = false;
  if (stat.kind === "ok") {
    const match = /^hierarchical_memory_limit\s+(\S+)$/m.exec(stat.content);
    if (match) {
      const parsed = parsePositiveInt(match[1]);
      if (parsed.kind === "invalid") return { kind: "unavailable" };
      if (parsed.kind === "limit" && (minBytes === undefined || parsed.bytes < minBytes)) {
        minBytes = parsed.bytes;
      }
      usedStatHierarchicalLimit = true;
    }
  }

  if (!usedStatHierarchicalLimit) {
    for (let i = leafIndex + 1; i < directories.length; i++) {
      if (signal?.aborted) return { kind: "unavailable" };
      const hierarchy = await readOptionalFile(
        join(directories[i], "memory.use_hierarchy"),
        signal,
      );
      if (hierarchy.kind === "error") return { kind: "unavailable" };
      if (hierarchy.kind === "ok") {
        const flag = hierarchy.content.trim();
        if (flag === "0") break;
        if (flag !== "1") return { kind: "unavailable" };
      }
      const file = await readOptionalFile(join(directories[i], "memory.limit_in_bytes"), signal);
      if (file.kind === "missing") continue;
      if (file.kind === "error") return { kind: "unavailable" };
      const parsed = parsePositiveInt(file.content);
      if (parsed.kind === "invalid") return { kind: "unavailable" };
      if (parsed.kind === "limit" && (minBytes === undefined || parsed.bytes < minBytes)) {
        minBytes = parsed.bytes;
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
  const procCgroupPath = paths?.procCgroupPath ?? DEFAULT_PROC_CGROUP_PATH;
  const procMountInfoPath = paths?.procMountInfoPath ?? DEFAULT_PROC_MOUNTINFO_PATH;

  const proc = await readOptionalFile(procCgroupPath, signal);
  if (proc.kind === "error") return { kind: "unavailable" };
  const { v2Path, v1MemoryPath } = proc.kind === "ok" ? parseProcCgroup(proc.content) : {};

  if (v2Path && splitCgroupSegments(v2Path) === null) return { kind: "unavailable" };
  if (v1MemoryPath && splitCgroupSegments(v1MemoryPath) === null) return { kind: "unavailable" };

  const mountInfoFile = await readOptionalFile(procMountInfoPath, signal);
  if (mountInfoFile.kind === "error") return { kind: "unavailable" };
  const mountInfo = mountInfoFile.kind === "ok" ? parseMountInfo(mountInfoFile.content) : {};

  const v2Root = paths?.cgroupRoot ?? mountInfo.v2?.mountPoint ?? DEFAULT_CGROUP_ROOT;
  const v1Root =
    paths?.cgroupRoot !== undefined
      ? join(paths.cgroupRoot, "memory")
      : (mountInfo.v1Memory?.mountPoint ?? join(DEFAULT_CGROUP_ROOT, "memory"));

  const shouldTryV2 = v1MemoryPath === undefined || v2Path !== undefined;
  if (shouldTryV2) {
    const v2 = await readV2Limit(v2Root, v2Path, mountInfo.v2?.mountRoot, signal);
    if (v2 && (v2.kind !== "unavailable" || (v1MemoryPath === undefined && !mountInfo.v1Memory))) {
      return v2;
    }
  }
  return readV1Limit(v1Root, v1MemoryPath, mountInfo.v1Memory?.mountRoot, signal);
}
