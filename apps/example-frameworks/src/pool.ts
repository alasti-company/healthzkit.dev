import { Pool } from "pg";

export function createPool() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  // The application owns this pool. The adapter only borrows/releases its clients.
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 10,
    connectionTimeoutMillis: 1_000,
    query_timeout: 1_500,
    statement_timeout: 1_500,
  });
  // Avoid unhandled idle-client errors; never print connection strings or driver errors.
  pool.on("error", () => console.error("Postgres idle connection failed"));
  return pool;
}

export function readPort() {
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");
  return port;
}
