/** `signal` is the check's `CheckContext.signal`, or `undefined` without a context. */
export type MetadataFn = (
  response: Response,
  signal?: AbortSignal,
) => Promise<Record<string, unknown>> | Record<string, unknown>;

export interface BaseHttpOptions {
  /**
   * Optional function to populate metadata from the response.
   */
  metadata?: MetadataFn;
}

export {
  buildResult,
  buildErrorResult,
  type AdapterResult,
  type HealthAdapter,
} from "@healthzkit/shared";
