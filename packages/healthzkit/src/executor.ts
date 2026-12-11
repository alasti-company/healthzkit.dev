import { withTimeout } from "./timeout.ts";
import type { AdapterResult, CheckConfig } from "./types.ts";

/** One underlying adapter operation per check, scoped to a HealthKit instance. */
export class CheckExecutor {
  private inFlight = new Map<string, Promise<AdapterResult>>();
  private operations = new Set<Promise<AdapterResult>>();
  private controllers = new Set<AbortController>();
  private aborted = false;
  private abortReason: unknown;

  abort(reason: unknown): void {
    if (this.aborted) return;
    this.aborted = true;
    this.abortReason = reason;
    const controllers = [...this.controllers];
    this.controllers.clear();
    for (const controller of controllers) {
      if (!controller.signal.aborted) {
        controller.abort(reason);
      }
    }
  }

  async settle(): Promise<void> {
    await Promise.allSettled(this.operations);
  }

  get(name: string): Promise<AdapterResult> | undefined {
    return this.inFlight.get(name);
  }

  run(check: CheckConfig, timeoutMs: number): Promise<AdapterResult> {
    const existing = this.inFlight.get(check.name);
    if (existing) return existing;

    const controller = new AbortController();
    if (this.aborted) {
      controller.abort(this.abortReason);
    } else {
      this.controllers.add(controller);
    }
    const pending = Promise.resolve()
      .then(() => check.adapter.check({ signal: controller.signal }))
      .finally(() => {
        // The deadline bounds the response; only settlement releases the operation.
        this.inFlight.delete(check.name);
        this.operations.delete(pending);
        this.controllers.delete(controller);
      });
    this.operations.add(pending);
    const result = withTimeout(pending, timeoutMs, check.name, controller);
    this.inFlight.set(check.name, result);
    return result;
  }
}
