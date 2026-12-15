import { randomBytes } from "node:crypto";
import { connect, createServer, type Socket } from "node:net";
import { createHealthKit, type HealthAdapter } from "healthzkit";

export function serviceUrl(name: string): string {
  const value = process.env[`HEALTHZKIT_${name}_URL`];
  if (!value) throw new Error(`Set HEALTHZKIT_${name}_URL for integration tests`);
  return value;
}

export function servicePort(name: string): number {
  const value = serviceUrl(name);
  const port = value.includes("://")
    ? Number(new URL(value).port)
    : Number(value.slice(value.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`HEALTHZKIT_${name}_URL has no TCP port`);
  }
  return port;
}

export function marker(prefix: string): string {
  return `${prefix}-${randomBytes(4).toString("hex")}`;
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Reserve an OS-assigned port rather than assuming a hard-coded port is unused.
export async function refusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if (!address || typeof address === "string") throw new Error("Expected a TCP address");
  return address.port;
}

export function readinessKit(adapter: HealthAdapter) {
  return createHealthKit({
    checks: [{ name: "dependency", type: ["readiness"], adapter }],
  });
}

export async function closeTwice(kit: { close(): Promise<void> }): Promise<void> {
  const closing = kit.close();
  const again = kit.close();
  if (again !== closing) {
    await Promise.allSettled([closing, again]);
    throw new Error("a second kit.close() started another shutdown");
  }
  await closing;
}

export function assertDisposed(result: { status: string; error?: Error | string }): void {
  const message = result.error instanceof Error ? result.error.message : result.error;
  if (result.status !== "fail" || message !== "Adapter is disposed") {
    throw new Error(
      `expected a disposed adapter, got ${result.status}${message ? `: ${message}` : ""}`,
    );
  }
}

export async function within<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`operation did not settle within ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function waitFor(
  read: () => Promise<boolean> | boolean,
  timeoutMs = 1_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (await read()) return;
    await delay(20);
  }
  throw new Error(`condition was not met within ${timeoutMs}ms`);
}

// RabbitMQ and Kafka do not expose another client's connection from the protocol.
// Count this process's sockets to the service port instead.
export async function settledSockets(port: number): Promise<number> {
  let count = socketsTo(port);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await delay(25);
    const next = socketsTo(port);
    if (next === count) return count;
    count = next;
  }
  return socketsTo(port);
}

export function socketsTo(port: number): number {
  const handles = (
    process as unknown as { _getActiveHandles?: () => unknown[] }
  )._getActiveHandles?.();
  if (!handles) throw new Error("process._getActiveHandles is unavailable");
  let count = 0;
  for (const handle of handles) {
    if (!handle || typeof handle !== "object" || !("remotePort" in handle)) continue;
    if (handle.remotePort === port) count += 1;
  }
  return count;
}

export async function capturePort(port: number): Promise<{
  accepted(): number;
  close(): Promise<void>;
}> {
  let accepted = 0;
  const server = createServer((socket) => {
    accepted += 1;
    socket.destroy();
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    accepted: () => accepted,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

export async function expectNoReconnect(port: number, waitMs = 750): Promise<void> {
  const capture = await capturePort(port);
  try {
    await delay(waitMs);
    if (capture.accepted() !== 0) {
      throw new Error(`adapter connected ${capture.accepted()} time(s) after disposal`);
    }
  } finally {
    await capture.close();
  }
}

// Forward to a local service and count the client connections it accepted and those still
// open, as the service sees them. holdNextResponse() swallows the next response so a request stays in flight
// until the client gives up; a held connection never forwards again.
export async function holdingProxy(targetPort: number): Promise<{
  port: number;
  acceptedConnections(): number;
  openConnections(): number;
  holdNextResponse(): Promise<{ clientClosed(): boolean }>;
  close(): Promise<void>;
}> {
  let onHeld: ((connection: { clientClosed(): boolean }) => void) | undefined;
  let accepted = 0;
  let open = 0;
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    accepted += 1;
    open += 1;
    const upstream = connect(targetPort, "127.0.0.1");
    let held = false;
    let closed = false;
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => {});
    }
    client.once("close", () => {
      open -= 1;
      closed = true;
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.once("close", () => {
      sockets.delete(upstream);
      client.destroy();
    });
    client.pipe(upstream);
    upstream.on("data", (chunk: Buffer) => {
      if (!held && onHeld) {
        held = true;
        onHeld({ clientClosed: () => closed });
        onHeld = undefined;
      }
      if (!held) client.write(chunk);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP address");
  return {
    port: address.port,
    acceptedConnections: () => accepted,
    openConnections: () => open,
    holdNextResponse: () =>
      new Promise((resolve) => {
        onHeld = resolve;
      }),
    close: () =>
      new Promise((resolve, reject) => {
        for (const socket of sockets) socket.destroy();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
