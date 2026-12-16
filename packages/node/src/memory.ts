import { memoryUsage } from "node:process";
import { readCgroupMemoryLimit } from "./cgroup.ts";
import { positive, buildErrorResult, consecutiveFailures } from "./shared.ts";
import type { HealthAdapter } from "./shared.ts";

export interface MemoryAdapterBaseOptions {
  /** Process RSS (default) or current isolate's V8 heap usage. Both are bytes. */
  metric?: "rss" | "heapUsed";
  /** Consecutive over-budget samples before failing (positive safe integer). Default: 1. */
  failAfterConsecutive?: number;
}

export interface MemoryAdapterFixedOptions extends MemoryAdapterBaseOptions {
  /** Inclusive upper bound in bytes. Wins over `useCgroupLimit` when both are provided. */
  maxBytes: number;
  /** Opt in to using the container cgroup memory limit when `maxBytes` is omitted. */
  useCgroupLimit?: boolean;
}

export interface MemoryAdapterCgroupOptions extends MemoryAdapterBaseOptions {
  /** Optional inclusive upper bound in bytes. When provided, it wins over `useCgroupLimit`. */
  maxBytes?: number;
  /** Read the current container cgroup v2 (`memory.max`) or v1 (`memory.limit_in_bytes`) limit as `maxBytes`. */
  useCgroupLimit: true;
}

export type MemoryAdapterOptions = MemoryAdapterFixedOptions | MemoryAdapterCgroupOptions;

export function memoryAdapter(options: MemoryAdapterOptions): HealthAdapter {
  const { maxBytes, metric = "rss", useCgroupLimit = false, failAfterConsecutive } = options;
  if (typeof useCgroupLimit !== "boolean") {
    throw new TypeError("useCgroupLimit must be a boolean");
  }
  if (maxBytes !== undefined) {
    positive(maxBytes, "maxBytes", true);
  } else if (!useCgroupLimit) {
    throw new TypeError("Specify maxBytes or set useCgroupLimit to true");
  }
  if (metric !== "rss" && metric !== "heapUsed") throw new TypeError("Invalid memory metric");
  const failed = consecutiveFailures(failAfterConsecutive);
  return {
    async check(context) {
      if (context?.signal.aborted) return buildErrorResult(context.signal.reason);
      let limitBytes = maxBytes;
      let cgroupVersion: "v1" | "v2" | undefined;
      if (limitBytes === undefined) {
        const limit = await readCgroupMemoryLimit(undefined, context?.signal);
        if (context?.signal.aborted) return buildErrorResult(context.signal.reason);
        if (limit.kind === "unlimited") {
          return buildErrorResult(new Error("Container cgroup memory limit is not set"));
        }
        if (limit.kind !== "limit") {
          return buildErrorResult(new Error("Unable to read container cgroup memory limit"));
        }
        limitBytes = limit.bytes;
        cgroupVersion = limit.version;
      }
      try {
        const usedBytes = metric === "rss" ? memoryUsage.rss() : memoryUsage().heapUsed;
        return {
          status: failed(!(usedBytes <= limitBytes)) ? "fail" : "ok",
          metadata: {
            metric,
            usedBytes,
            maxBytes: limitBytes,
            ...(cgroupVersion === undefined ? {} : { cgroupVersion }),
            ...(failAfterConsecutive === undefined ? {} : { failAfterConsecutive }),
          },
        };
      } catch {
        return buildErrorResult(new Error("Unable to read process memory usage"));
      }
    },
  };
}
