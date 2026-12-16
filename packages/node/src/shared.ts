export { buildErrorResult, withDisposal } from "@healthzkit/shared";
export type { HealthAdapter, AdapterResult } from "healthzkit";

export function positive(value: number, name: string, integer = false): void {
  if (!Number.isFinite(value) || value <= 0 || (integer && !Number.isSafeInteger(value))) {
    throw new RangeError(
      `${name} must be a finite positive ${integer ? "safe integer" : "number"}`,
    );
  }
}

export function consecutiveFailures(
  failAfterConsecutive: number | undefined,
): (bad: boolean) => boolean {
  if (failAfterConsecutive !== undefined)
    positive(failAfterConsecutive, "failAfterConsecutive", true);
  const limit = failAfterConsecutive ?? 1;
  let streak = 0;
  return (bad) => {
    streak = bad ? Math.min(streak + 1, limit) : 0;
    return streak >= limit;
  };
}
