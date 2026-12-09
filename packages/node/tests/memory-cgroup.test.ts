import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryUsage } from "node:process";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { CgroupPaths } from "../src/cgroup.ts";
import { memoryAdapter } from "../src/index.ts";

const rss = vi.hoisted(() => vi.fn<() => number>());
const fixturePaths = vi.hoisted(() => ({ current: undefined as CgroupPaths | undefined }));

vi.mock("node:process", () => ({ memoryUsage: Object.assign(vi.fn(), { rss }) }));
vi.mock("../src/cgroup.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/cgroup.ts")>();
  return {
    ...actual,
    readCgroupMemoryLimit: (paths?: CgroupPaths, signal?: AbortSignal) =>
      actual.readCgroupMemoryLimit(paths ?? fixturePaths.current, signal),
  };
});

const tempDirs: string[] = [];

async function createFixture(files: Record<string, string | null>): Promise<CgroupPaths> {
  const root = await mkdtemp(join(tmpdir(), "healthzkit-cgroup-"));
  tempDirs.push(root);
  const cgroupRoot = join(root, "cgroup");
  const procCgroupPath = join(root, "proc-cgroup");
  const procMountInfoPath = join(root, "proc-mountinfo");
  await mkdir(cgroupRoot, { recursive: true });
  for (const [relativePath, content] of Object.entries(files)) {
    const target =
      relativePath === "proc/self/cgroup"
        ? procCgroupPath
        : relativePath === "proc/self/mountinfo"
          ? procMountInfoPath
          : join(cgroupRoot, relativePath);
    if (content === null) {
      await mkdir(target, { recursive: true });
    } else {
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, content, "utf8");
    }
  }
  const paths = { cgroupRoot, procCgroupPath, procMountInfoPath };
  fixturePaths.current = paths;
  return paths;
}

afterEach(async () => {
  fixturePaths.current = undefined;
  vi.resetAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("memory cgroup limit", () => {
  it("reads cgroup v2 memory.max and applies inclusive comparison", async () => {
    const paths = await createFixture({
      "proc/self/cgroup": "0::/\n",
      "memory.max": "1000\n",
    });
    const adapter = memoryAdapter({ useCgroupLimit: true });

    rss.mockReturnValue(1000);
    expect(await adapter.check()).toEqual({
      status: "ok",
      metadata: { metric: "rss", usedBytes: 1000, maxBytes: 1000, cgroupVersion: "v2" },
    });

    rss.mockReturnValue(1001);
    expect(await adapter.check()).toEqual({
      status: "fail",
      metadata: { metric: "rss", usedBytes: 1001, maxBytes: 1000, cgroupVersion: "v2" },
    });

    // Live updates to the cgroup limit take effect on subsequent checks.
    await writeFile(join(paths.cgroupRoot!, "memory.max"), "2000\n", "utf8");
    rss.mockReturnValue(1500);
    expect(await adapter.check()).toEqual({
      status: "ok",
      metadata: { metric: "rss", usedBytes: 1500, maxBytes: 2000, cgroupVersion: "v2" },
    });
  });

  it("compares V8 heapUsed against the cgroup limit when metric is heapUsed", async () => {
    await createFixture({
      "proc/self/cgroup": "0::/\n",
      "memory.max": "512\n",
    });
    vi.mocked(memoryUsage).mockReturnValue({
      rss: 900,
      heapUsed: 512,
      heapTotal: 600,
      external: 0,
      arrayBuffers: 0,
    });
    const adapter = memoryAdapter({ metric: "heapUsed", useCgroupLimit: true });
    expect(await adapter.check()).toEqual({
      status: "ok",
      metadata: { metric: "heapUsed", usedBytes: 512, maxBytes: 512, cgroupVersion: "v2" },
    });
  });

  it("walks nested cgroup v2 ancestors and takes the tightest finite limit", async () => {
    await createFixture({
      "proc/self/cgroup": "0::/kubepods.slice/pod123.slice/container1.scope\n",
      "kubepods.slice/memory.max": "4096\n",
      "kubepods.slice/pod123.slice/memory.max": "1024\n",
      "kubepods.slice/pod123.slice/container1.scope/memory.max": "max\n",
    });
    rss.mockReturnValue(1024);
    expect(await memoryAdapter({ useCgroupLimit: true }).check()).toEqual({
      status: "ok",
      metadata: { metric: "rss", usedBytes: 1024, maxBytes: 1024, cgroupVersion: "v2" },
    });
  });

  it("falls back to cgroup root when /proc/self/cgroup names a host path outside the bind mount", async () => {
    await createFixture({
      "proc/self/cgroup": "0::/kubepods.slice/pod123.slice\n",
      "memory.max": "2048\n",
    });
    rss.mockReturnValue(2048);
    expect(await memoryAdapter({ useCgroupLimit: true }).check()).toEqual({
      status: "ok",
      metadata: { metric: "rss", usedBytes: 2048, maxBytes: 2048, cgroupVersion: "v2" },
    });
  });

  it("fails closed when cgroup v2 memory.max is max (no limit)", async () => {
    await createFixture({
      "proc/self/cgroup": "0::/\n",
      "memory.max": "max\n",
    });
    const result = await memoryAdapter({ useCgroupLimit: true }).check();
    expect(result.status).toBe("fail");
    expect(String(result.error)).toContain("Container cgroup memory limit is not set");
  });

  it("reads cgroup v1 memory.limit_in_bytes and nested hierarchy limits", async () => {
    await createFixture({
      "proc/self/cgroup": "12:devices:/docker/abc\n8:memory:/docker/abc\n",
      "memory/docker/memory.limit_in_bytes": "2048\n",
      "memory/docker/abc/memory.limit_in_bytes": "4096\n",
    });
    rss.mockReturnValue(2048);
    expect(await memoryAdapter({ useCgroupLimit: true }).check()).toEqual({
      status: "ok",
      metadata: { metric: "rss", usedBytes: 2048, maxBytes: 2048, cgroupVersion: "v1" },
    });
  });

  it("respects cgroup v1 hierarchical_memory_limit from memory.stat when tighter", async () => {
    await createFixture({
      "proc/self/cgroup": "8:memory:/docker/abc\n",
      "memory/memory.limit_in_bytes": "9223372036854771712\n",
      "memory/memory.stat": "cache 100\nrss 200\nhierarchical_memory_limit 1536\n",
    });
    rss.mockReturnValue(1536);
    expect(await memoryAdapter({ useCgroupLimit: true }).check()).toEqual({
      status: "ok",
      metadata: { metric: "rss", usedBytes: 1536, maxBytes: 1536, cgroupVersion: "v1" },
    });
  });

  it.each(["9223372036854771712\n", "9223372036854710272\n", "9223372036854775807\n"])(
    "fails closed when cgroup v1 limit uses unbounded sentinel %s",
    async (sentinel) => {
      await createFixture({
        "proc/self/cgroup": "8:memory:/docker/abc\n",
        "memory/memory.limit_in_bytes": sentinel,
      });
      const result = await memoryAdapter({ useCgroupLimit: true }).check();
      expect(result.status).toBe("fail");
      expect(String(result.error)).toContain("Container cgroup memory limit is not set");
    },
  );

  it("supports hybrid cgroup systems where memory is on v1", async () => {
    await createFixture({
      "proc/self/cgroup": "0::/system.slice/app.scope\n5:cpu,memory:/docker/abc\n",
      "memory/docker/abc/memory.limit_in_bytes": "4096\n",
    });
    rss.mockReturnValue(4096);
    expect(await memoryAdapter({ useCgroupLimit: true }).check()).toEqual({
      status: "ok",
      metadata: { metric: "rss", usedBytes: 4096, maxBytes: 4096, cgroupVersion: "v1" },
    });
  });

  it("fails closed with sanitized error when cgroup files are missing or unreadable", async () => {
    const paths = await createFixture({});
    const missingResult = await memoryAdapter({ useCgroupLimit: true }).check();
    expect(missingResult.status).toBe("fail");
    expect(String(missingResult.error)).toContain("Unable to read container cgroup memory limit");
    expect(String(missingResult.error)).not.toContain(paths.cgroupRoot!);

    // Place a directory at memory.max to trigger a non-ENOENT read error (EISDIR).
    const unreadablePaths = await createFixture({
      "proc/self/cgroup": "0::/\n",
      "memory.max": null,
    });
    const unreadableResult = await memoryAdapter({ useCgroupLimit: true }).check();
    expect(unreadableResult.status).toBe("fail");
    expect(String(unreadableResult.error)).toContain(
      "Unable to read container cgroup memory limit",
    );
    expect(String(unreadableResult.error)).not.toContain(unreadablePaths.cgroupRoot!);
  });

  it.each(["", "not-a-number\n", "0\n", "-512\n", "123.45\n", "9223372036854775807\n"])(
    "fails closed on malformed or unsafe cgroup v2 memory.max value %j",
    async (value) => {
      await createFixture({
        "proc/self/cgroup": "0::/\n",
        "memory.max": value,
      });
      const result = await memoryAdapter({ useCgroupLimit: true }).check();
      expect(result.status).toBe("fail");
      expect(String(result.error)).toContain("Unable to read container cgroup memory limit");
    },
  );

  it("translates subtree mount roots from /proc/self/mountinfo in cgroup v2 and v1", async () => {
    await createFixture({
      "proc/self/cgroup": "0::/kubepods/pod123/container1\n",
      "proc/self/mountinfo":
        "29 22 0:26 /kubepods/pod123 /sys/fs/cgroup rw,nosuid,nodev,noexec - cgroup2 cgroup2 rw\n",
      "memory.max": "max\n",
      "container1/memory.max": "1024\n",
    });
    rss.mockReturnValue(1024);
    expect(await memoryAdapter({ useCgroupLimit: true }).check()).toEqual({
      status: "ok",
      metadata: { metric: "rss", usedBytes: 1024, maxBytes: 1024, cgroupVersion: "v2" },
    });

    await createFixture({
      "proc/self/cgroup": "0::/kubepods/pod123/container1\n",
      "proc/self/mountinfo": "29 22 0:26 /kubepods/pod123 /sys/fs/cgroup rw - cgroup2 cgroup2 rw\n",
      "memory.max": "4096\n",
      "container1/memory.max": "1024\n",
    });
    rss.mockReturnValue(1025);
    expect(await memoryAdapter({ useCgroupLimit: true }).check()).toEqual({
      status: "fail",
      metadata: { metric: "rss", usedBytes: 1025, maxBytes: 1024, cgroupVersion: "v2" },
    });

    await createFixture({
      "proc/self/cgroup": "8:memory:/kubepods/pod123/container1\n",
      "proc/self/mountinfo":
        "35 28 0:30 /kubepods/pod123 /sys/fs/cgroup/memory rw - cgroup cgroup rw,memory\n",
      "memory/memory.limit_in_bytes": "9223372036854771712\n",
      "memory/container1/memory.limit_in_bytes": "2048\n",
    });
    rss.mockReturnValue(2048);
    expect(await memoryAdapter({ useCgroupLimit: true }).check()).toEqual({
      status: "ok",
      metadata: { metric: "rss", usedBytes: 2048, maxBytes: 2048, cgroupVersion: "v1" },
    });

    // Fail closed when the process cgroup lies outside the mounted subtree.
    await createFixture({
      "proc/self/cgroup": "0::/other/container1\n",
      "proc/self/mountinfo": "29 22 0:26 /kubepods/pod123 /sys/fs/cgroup rw - cgroup2 cgroup2 rw\n",
      "memory.max": "4096\n",
    });
    expect(String((await memoryAdapter({ useCgroupLimit: true }).check()).error)).toContain(
      "Unable to read container cgroup memory limit",
    );
  });

  it("ignores non-hierarchical cgroup v1 parent limits", async () => {
    // Without memory.stat, stop walking ancestors when parent has memory.use_hierarchy = 0.
    await createFixture({
      "proc/self/cgroup": "8:memory:/parent/child\n",
      "memory/parent/memory.use_hierarchy": "0\n",
      "memory/parent/memory.limit_in_bytes": "1024\n",
      "memory/parent/child/memory.limit_in_bytes": "2048\n",
    });
    rss.mockReturnValue(2048);
    expect(await memoryAdapter({ useCgroupLimit: true }).check()).toEqual({
      status: "ok",
      metadata: { metric: "rss", usedBytes: 2048, maxBytes: 2048, cgroupVersion: "v1" },
    });

    // With memory.stat, trust the leaf's hierarchical_memory_limit without pulling in parent limits.
    await createFixture({
      "proc/self/cgroup": "8:memory:/parent/child\n",
      "memory/parent/memory.use_hierarchy": "0\n",
      "memory/parent/memory.limit_in_bytes": "1024\n",
      "memory/parent/child/memory.limit_in_bytes": "2048\n",
      "memory/parent/child/memory.stat": "hierarchical_memory_limit 2048\n",
    });
    rss.mockReturnValue(2048);
    expect(await memoryAdapter({ useCgroupLimit: true }).check()).toEqual({
      status: "ok",
      metadata: { metric: "rss", usedBytes: 2048, maxBytes: 2048, cgroupVersion: "v1" },
    });

    // When parent has memory.use_hierarchy = 1 and memory.stat is absent, include parent limit.
    await createFixture({
      "proc/self/cgroup": "8:memory:/parent/child\n",
      "memory/parent/memory.use_hierarchy": "1\n",
      "memory/parent/memory.limit_in_bytes": "1024\n",
      "memory/parent/child/memory.limit_in_bytes": "2048\n",
    });
    rss.mockReturnValue(1025);
    expect(await memoryAdapter({ useCgroupLimit: true }).check()).toEqual({
      status: "fail",
      metadata: { metric: "rss", usedBytes: 1025, maxBytes: 1024, cgroupVersion: "v1" },
    });
  });

  it("reads root cgroup v2 or v1 limits when /proc/self/cgroup is absent", async () => {
    await createFixture({ "memory.max": "3072\n" });
    rss.mockReturnValue(3072);
    expect(await memoryAdapter({ useCgroupLimit: true }).check()).toEqual({
      status: "ok",
      metadata: { metric: "rss", usedBytes: 3072, maxBytes: 3072, cgroupVersion: "v2" },
    });

    await createFixture({ "memory/memory.limit_in_bytes": "4096\n" });
    rss.mockReturnValue(4096);
    expect(await memoryAdapter({ useCgroupLimit: true }).check()).toEqual({
      status: "ok",
      metadata: { metric: "rss", usedBytes: 4096, maxBytes: 4096, cgroupVersion: "v1" },
    });
  });

  it("fails closed on malformed cgroup v1 files and unreadable /proc/self/cgroup", async () => {
    await createFixture({
      "proc/self/cgroup": "8:memory:/docker/abc\n",
      "memory/memory.limit_in_bytes": "0\n",
    });
    expect(String((await memoryAdapter({ useCgroupLimit: true }).check()).error)).toContain(
      "Unable to read container cgroup memory limit",
    );

    await createFixture({
      "proc/self/cgroup": "8:memory:/docker/abc\n",
      "memory/memory.limit_in_bytes": "2048\n",
      "memory/memory.stat": "hierarchical_memory_limit invalid\n",
    });
    expect(String((await memoryAdapter({ useCgroupLimit: true }).check()).error)).toContain(
      "Unable to read container cgroup memory limit",
    );

    const unreadableProc = await createFixture({
      "proc/self/cgroup": null,
      "memory.max": "1000\n",
    });
    const procResult = await memoryAdapter({ useCgroupLimit: true }).check();
    expect(procResult.status).toBe("fail");
    expect(String(procResult.error)).toContain("Unable to read container cgroup memory limit");
    expect(String(procResult.error)).not.toContain(unreadableProc.procCgroupPath!);
  });

  it("rejects path traversal entries in /proc/self/cgroup", async () => {
    await createFixture({
      "proc/self/cgroup": "0::/../../etc\n",
      "memory.max": "1000\n",
    });
    const result = await memoryAdapter({ useCgroupLimit: true }).check();
    expect(result.status).toBe("fail");
    expect(String(result.error)).toContain("Unable to read container cgroup memory limit");
  });

  it("lets explicit maxBytes win over useCgroupLimit even when cgroup files are missing or unbounded", async () => {
    await createFixture({});
    rss.mockReturnValue(500);
    const adapter = memoryAdapter({ maxBytes: 500, useCgroupLimit: true });
    expect(await adapter.check()).toEqual({
      status: "ok",
      metadata: { metric: "rss", usedBytes: 500, maxBytes: 500 },
    });

    await createFixture({
      "proc/self/cgroup": "0::/\n",
      "memory.max": "100\n",
    });
    expect(await adapter.check()).toEqual({
      status: "ok",
      metadata: { metric: "rss", usedBytes: 500, maxBytes: 500 },
    });
  });

  it("honors an aborted signal before reading cgroup files", async () => {
    await createFixture({
      "proc/self/cgroup": "0::/\n",
      "memory.max": "1000\n",
    });
    const adapter = memoryAdapter({ useCgroupLimit: true });
    const result = await adapter.check({ signal: AbortSignal.abort(new Error("cancelled")) });
    expect(result.status).toBe("fail");
    expect(String(result.error)).toContain("cancelled");
  });

  it("validates configuration eagerly when neither maxBytes nor useCgroupLimit is enabled", () => {
    expect(() => memoryAdapter({} as never)).toThrow(TypeError);
    expect(() => memoryAdapter({ useCgroupLimit: false } as never)).toThrow(TypeError);
    expect(() => memoryAdapter({ useCgroupLimit: "true" as never })).toThrow(TypeError);
    expect(() => memoryAdapter({ maxBytes: 0, useCgroupLimit: true })).toThrow(RangeError);
  });
});
