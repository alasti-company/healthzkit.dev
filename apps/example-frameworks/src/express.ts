import { createExpressApplication } from "./express-app.ts";
import { createPool, readPort } from "./pool.ts";
import { createShutdown } from "./shutdown.ts";

const pool = createPool();
const application = createExpressApplication(pool);
const server = application.app.listen(readPort(), "0.0.0.0");
application.kit.start();
const shutdown = createShutdown({
  beginDrain: application.beginDrain,
  closeServer: () =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    }),
  closeKit: () => application.kit.close(),
  closePool: () => pool.end(),
  drainMs: 5_000,
  deadlineMs: 25_000,
  forceExit: () => {
    console.error("Shutdown deadline exceeded");
    process.exit(1);
  },
});
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    void shutdown().catch(() => process.exit(1));
  });
}
