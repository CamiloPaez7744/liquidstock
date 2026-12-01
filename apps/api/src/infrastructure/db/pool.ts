import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

const { Pool } = pg;

export interface QueryResultLike<T extends Record<string, unknown> = Record<string, unknown>> {
  rows: T[];
  rowCount: number | null;
}

export interface DbClient {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<QueryResultLike<T>>;
  exec(sql: string): Promise<void>;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function sanitizeDatabaseUrl(raw?: string): string {
  const cleaned = (raw ?? "")
    .trim()
    .replace(/^psql\s+/i, "")
    .replace(/^['"]+|['"]+$/g, "")
    .trim();
  return cleaned || "pglite://./data/pgdata";
}

const databaseUrl = sanitizeDatabaseUrl(process.env.DATABASE_URL);
const isPglite = databaseUrl.startsWith("pglite://");

let pgPool: pg.Pool | null = null;
let pgliteInstance: PGlite | null = null;
let pgliteTxQueue: Promise<unknown> = Promise.resolve();

function getPglite(): PGlite {
  if (!pgliteInstance) {
    const rawTarget = databaseUrl.replace(/^pglite:\/\//, "");
    if (rawTarget === "memory") {
      pgliteInstance = new PGlite();
    } else {
      const apiRoot = path.resolve(__dirname, "../../..");
      const dataDir = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(apiRoot, rawTarget);
      fs.mkdirSync(path.dirname(dataDir), { recursive: true });
      pgliteInstance = new PGlite(dataDir);
    }
  }
  return pgliteInstance;
}

function shouldUseSsl(url: string): boolean {
  const lower = url.toLowerCase();
  if (lower.includes("sslmode=disable") || lower.includes("ssl=false")) {
    return false;
  }
  return (
    lower.includes("sslmode=require") ||
    lower.includes("sslmode=verify") ||
    lower.includes("ssl=true") ||
    lower.includes(".neon.tech") ||
    lower.includes(".render.com")
  );
}

function buildPgConnectionConfig(rawUrl: string): {
  connectionString: string;
  useSsl: boolean;
  rejectUnauthorized: boolean;
  safeSummary: string;
} {
  const useSsl = shouldUseSsl(rawUrl);
  const lower = rawUrl.toLowerCase();
  const explicitVerify =
    lower.includes("sslmode=verify-full") ||
    lower.includes("sslmode=verify-ca") ||
    process.env.PG_SSL_REJECT_UNAUTHORIZED === "true";
  const rejectUnauthorized =
    process.env.PG_SSL_REJECT_UNAUTHORIZED === "false" ? false : explicitVerify;

  try {
    const parsed = new URL(rawUrl);
    // Neon's default connection string includes `channel_binding=require`,
    // which can stall TLS/SCRAM negotiation in node-postgres (`pg`).
    parsed.searchParams.delete("channel_binding");
    // Avoid pg-connection-string overriding our explicit `ssl` Pool option.
    if (useSsl) {
      parsed.searchParams.delete("sslmode");
    }
    const safeSummary = `host=${parsed.hostname} port=${parsed.port || "5432"} db=${parsed.pathname.replace(/^\//, "") || "postgres"} ssl=${useSsl} verifyTls=${rejectUnauthorized}`;
    return {
      connectionString: parsed.toString(),
      useSsl,
      rejectUnauthorized,
      safeSummary,
    };
  } catch {
    return {
      connectionString: rawUrl,
      useSsl,
      rejectUnauthorized,
      safeSummary: `ssl=${useSsl} verifyTls=${rejectUnauthorized} (unparsed connection string)`,
    };
  }
}

function getPgPool(): pg.Pool {
  if (!pgPool) {
    const cfg = buildPgConnectionConfig(databaseUrl);
    console.log(`[db] Initializing PostgreSQL pool (${cfg.safeSummary})`);
    pgPool = new Pool({
      connectionString: cfg.connectionString,
      max: Number(process.env.PG_POOL_MAX ?? 10),
      idleTimeoutMillis: 20_000,
      connectionTimeoutMillis: 30_000,
      keepAlive: true,
      ssl: cfg.useSsl ? { rejectUnauthorized: cfg.rejectUnauthorized } : undefined,
    });
    // Prevent unhandled 'error' crashes when serverless Postgres (e.g. Neon) closes idle connections
    pgPool.on("error", (err) => {
      console.error("[pg-pool] idle client error:", err.message);
    });
  }
  return pgPool;
}

function enqueuePgliteOp<T>(op: () => Promise<T>): Promise<T> {
  const next = pgliteTxQueue.then(op, op);
  pgliteTxQueue = next.catch(() => {});
  return next;
}

export const db: DbClient = {
  async query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<QueryResultLike<T>> {
    if (isPglite) {
      return enqueuePgliteOp(async () => {
        const res = await getPglite().query<T>(sql, params);
        const count = res.rows.length > 0 ? res.rows.length : (res.affectedRows ?? 0);
        return { rows: res.rows, rowCount: count };
      });
    }
    const res = await getPgPool().query<T>(sql, params);
    return { rows: res.rows, rowCount: res.rowCount };
  },
  async exec(sql: string): Promise<void> {
    if (isPglite) {
      return enqueuePgliteOp(async () => {
        await getPglite().exec(sql);
      });
    }
    await getPgPool().query(sql);
  },
};

export async function withTransaction<T>(fn: (client: DbClient) => Promise<T>): Promise<T> {
  if (isPglite) {
    // Serialize all PGlite operations and transactions (single-connection engine)
    return enqueuePgliteOp(async () => {
      const instance = getPglite();
      return instance.transaction(async (tx) => {
        const txClient: DbClient = {
          async query<R extends Record<string, unknown> = Record<string, unknown>>(
            sql: string,
            params?: unknown[],
          ): Promise<QueryResultLike<R>> {
            const res = await tx.query<R>(sql, params);
            const count = res.rows.length > 0 ? res.rows.length : (res.affectedRows ?? 0);
            return { rows: res.rows, rowCount: count };
          },
          async exec(sql: string): Promise<void> {
            await tx.exec(sql);
          },
        };
        return fn(txClient);
      });
    });
  }

  const client = await getPgPool().connect();
  const wrapped: DbClient = {
    async query<R extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: unknown[],
    ): Promise<QueryResultLike<R>> {
      const res = await client.query<R>(sql, params);
      return { rows: res.rows, rowCount: res.rowCount };
    },
    async exec(sql: string): Promise<void> {
      await client.query(sql);
    },
  };

  let releaseErr: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await fn(wrapped);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rbErr) {
      releaseErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
      console.error("[pg-pool] rollback failed:", releaseErr.message);
    }
    throw error;
  } finally {
    client.release(releaseErr);
  }
}

export async function closeDb(): Promise<void> {
  if (pgPool) {
    await pgPool.end();
    pgPool = null;
  }
  if (pgliteInstance) {
    await pgliteInstance.close();
    pgliteInstance = null;
  }
}

export const dbEngineLabel = isPglite ? "pglite (PostgreSQL 16 embedded)" : "postgresql";
