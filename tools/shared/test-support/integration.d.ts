import type { HealthAdapter } from "healthzkit";

export declare function serviceUrl(name: string): string;
export declare function servicePort(name: string): number;
export declare function marker(prefix: string): string;
export declare function delay(ms: number): Promise<void>;
export declare function refusedPort(): Promise<number>;
export declare function readinessKit(adapter: HealthAdapter): {
  close(): Promise<void>;
};
export declare function closeTwice(kit: { close(): Promise<void> }): Promise<void>;
export declare function assertDisposed(result: { status: string; error?: Error | string }): void;
export declare function waitFor(
  read: () => Promise<boolean> | boolean,
  timeoutMs?: number,
): Promise<void>;
export declare function settledSockets(port: number): Promise<number>;
export declare function socketsTo(port: number): number;
export declare function capturePort(port: number): Promise<{
  accepted(): number;
  close(): Promise<void>;
}>;
export declare function expectNoReconnect(port: number, waitMs?: number): Promise<void>;
