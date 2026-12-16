import { statfs } from "node:fs/promises";
import { positive, buildErrorResult, consecutiveFailures } from "./shared.ts";
import type { HealthAdapter } from "./shared.ts";

export interface DiskAdapterOptions {
  /** Existing path on the filesystem to measure. Never included in metadata/errors. */
  path: string;
  /** Inclusive minimum bytes available to unprivileged users (safe integer). */
  minAvailableBytes?: number;
  /** Inclusive minimum available percentage of total blocks, from >0 through 100. */
  minAvailablePercent?: number;
  /** Inclusive minimum free inodes reported by the filesystem (safe integer). */
  minAvailableInodes?: number;
  /** Inclusive minimum free percentage of total inodes, from >0 through 100. */
  minAvailableInodePercent?: number;
  /** Consecutive below-budget samples before failing (positive safe integer). Default: 1. */
  failAfterConsecutive?: number;
}

function percent(value: number | undefined, name: string): void {
  if (value === undefined) return;
  positive(value, name);
  if (value > 100) throw new RangeError(`${name} must be <= 100`);
}

export function diskAdapter(options: DiskAdapterOptions): HealthAdapter {
  const {
    path,
    minAvailableBytes,
    minAvailablePercent,
    minAvailableInodes,
    minAvailableInodePercent,
    failAfterConsecutive,
  } = options;
  if (typeof path !== "string" || !path.trim() || path.includes("\0")) {
    throw new TypeError("path must be a nonempty filesystem path");
  }
  const checksInodes = minAvailableInodes !== undefined || minAvailableInodePercent !== undefined;
  if (minAvailableBytes === undefined && minAvailablePercent === undefined && !checksInodes) {
    throw new TypeError(
      "Specify minAvailableBytes, minAvailablePercent, minAvailableInodes, or minAvailableInodePercent",
    );
  }
  if (minAvailableBytes !== undefined) positive(minAvailableBytes, "minAvailableBytes", true);
  percent(minAvailablePercent, "minAvailablePercent");
  if (minAvailableInodes !== undefined) positive(minAvailableInodes, "minAvailableInodes", true);
  percent(minAvailableInodePercent, "minAvailableInodePercent");
  const failed = consecutiveFailures(failAfterConsecutive);
  return {
    async check(context) {
      if (context?.signal.aborted) return buildErrorResult(context.signal.reason);
      try {
        const stats = await statfs(path, { bigint: true });
        if (context?.signal.aborted) return buildErrorResult(context.signal.reason);
        if (
          stats.blocks <= 0n ||
          stats.bsize <= 0n ||
          stats.bavail < 0n ||
          stats.bavail > stats.blocks
        ) {
          return buildErrorResult(new Error("Filesystem capacity is unavailable or invalid"));
        }
        if (checksInodes && (stats.files <= 0n || stats.ffree < 0n || stats.ffree > stats.files)) {
          return buildErrorResult(new Error("Filesystem inode counts are unavailable or invalid"));
        }
        const availableBytes = stats.bavail * stats.bsize;
        const totalBytes = stats.blocks * stats.bsize;
        const availablePercent = (Number(stats.bavail) * 100) / Number(stats.blocks);
        const availableInodePercent = checksInodes
          ? (Number(stats.ffree) * 100) / Number(stats.files)
          : 0;
        const withinBudget =
          (minAvailableBytes === undefined || availableBytes >= BigInt(minAvailableBytes)) &&
          (minAvailablePercent === undefined || availablePercent >= minAvailablePercent) &&
          (minAvailableInodes === undefined || stats.ffree >= BigInt(minAvailableInodes)) &&
          (minAvailableInodePercent === undefined ||
            availableInodePercent >= minAvailableInodePercent);
        return {
          status: failed(!withinBudget) ? "fail" : "ok",
          metadata: {
            // Decimal strings preserve exact byte counts even on very large filesystems.
            availableBytes: availableBytes.toString(),
            totalBytes: totalBytes.toString(),
            availablePercent,
            ...(minAvailableBytes === undefined ? {} : { minAvailableBytes }),
            ...(minAvailablePercent === undefined ? {} : { minAvailablePercent }),
            ...(checksInodes
              ? {
                  availableInodes: stats.ffree.toString(),
                  totalInodes: stats.files.toString(),
                  availableInodePercent,
                }
              : {}),
            ...(minAvailableInodes === undefined ? {} : { minAvailableInodes }),
            ...(minAvailableInodePercent === undefined ? {} : { minAvailableInodePercent }),
            ...(failAfterConsecutive === undefined ? {} : { failAfterConsecutive }),
          },
        };
      } catch {
        return buildErrorResult(new Error("Unable to read filesystem capacity"));
      }
    },
  };
}
