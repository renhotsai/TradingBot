import { neon } from "@neondatabase/serverless";

/**
 * Idempotent schema setup — the hosted equivalent of `npm run db:push`.
 * Every statement is IF NOT EXISTS, so it is safe to run repeatedly.
 * Used by /api/admin/migrate and by the tick when it finds the schema behind (#35).
 */
export const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS "bot_state" (
    "id" integer PRIMARY KEY NOT NULL,
    "last_bars" jsonb NOT NULL,
    "last_heartbeat" timestamp with time zone,
    "last_error" text,
    "locked_until" timestamp with time zone,
    "lock_owner" text
  )`,
  `CREATE TABLE IF NOT EXISTS "daily_pnl" (
    "date" date PRIMARY KEY NOT NULL,
    "start_equity" double precision NOT NULL,
    "end_equity" double precision NOT NULL,
    "pnl" double precision NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS "equity_snapshots" (
    "id" serial PRIMARY KEY NOT NULL,
    "time" timestamp with time zone NOT NULL,
    "equity" double precision NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS "positions" (
    "id" serial PRIMARY KEY NOT NULL,
    "symbol" text NOT NULL,
    "strategy" text NOT NULL,
    "direction" text NOT NULL,
    "qty" double precision NOT NULL,
    "entry_price" double precision NOT NULL,
    "entry_time" timestamp with time zone NOT NULL,
    "atr_at_entry" double precision NOT NULL,
    "hard_stop" double precision NOT NULL,
    "watermark" double precision NOT NULL,
    "trail_stop" double precision,
    "trail_atr_mult" double precision,
    "last_price" double precision,
    CONSTRAINT "positions_symbol_unique" UNIQUE("symbol")
  )`,
  `CREATE TABLE IF NOT EXISTS "trades" (
    "id" serial PRIMARY KEY NOT NULL,
    "closed_at" timestamp with time zone NOT NULL,
    "symbol" text NOT NULL,
    "strategy" text NOT NULL,
    "direction" text NOT NULL,
    "qty" double precision NOT NULL,
    "entry_price" double precision NOT NULL,
    "exit_price" double precision NOT NULL,
    "pnl" double precision NOT NULL,
    "exit_reason" text NOT NULL,
    "entry_time" timestamp with time zone NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS "pending_orders" (
    "id" serial PRIMARY KEY NOT NULL,
    "client_order_id" text NOT NULL,
    "broker_order_id" text,
    "symbol" text NOT NULL,
    "side" text NOT NULL,
    "purpose" text NOT NULL,
    "qty" double precision NOT NULL,
    "strategy" text NOT NULL,
    "direction" text NOT NULL,
    "atr_at_entry" double precision,
    "trail_atr_mult" double precision,
    "entry_price" double precision,
    "entry_time" timestamp with time zone,
    "exit_reason" text,
    "created_at" timestamp with time zone NOT NULL,
    CONSTRAINT "pending_orders_client_order_id_unique" UNIQUE("client_order_id")
  )`,
  // #13: lock owner token. Nullable, so it is safe to add to a live table.
  `ALTER TABLE "bot_state" ADD COLUMN IF NOT EXISTS "lock_owner" text`,
  // #31: restart reset request + baseline.
  `ALTER TABLE "bot_state" ADD COLUMN IF NOT EXISTS "reset_requested_at" timestamp with time zone`,
  `ALTER TABLE "bot_state" ADD COLUMN IF NOT EXISTS "baseline_time" timestamp with time zone`,
  `ALTER TABLE "bot_state" ADD COLUMN IF NOT EXISTS "baseline_equity" double precision`,
  // #47: order ids on positions/trades/pending orders, plus the Alpaca fills mirror.
  `ALTER TABLE "positions" ADD COLUMN IF NOT EXISTS "entry_order_id" text`,
  `ALTER TABLE "trades" ADD COLUMN IF NOT EXISTS "entry_order_id" text`,
  `ALTER TABLE "trades" ADD COLUMN IF NOT EXISTS "exit_order_id" text`,
  `ALTER TABLE "pending_orders" ADD COLUMN IF NOT EXISTS "entry_order_id" text`,
  `CREATE TABLE IF NOT EXISTS "fills" (
    "activity_id" text PRIMARY KEY NOT NULL,
    "order_id" text NOT NULL,
    "symbol" text NOT NULL,
    "side" text NOT NULL,
    "qty" double precision NOT NULL,
    "price" double precision NOT NULL,
    "time" timestamp with time zone NOT NULL,
    "checked" boolean DEFAULT false NOT NULL
  )`,
];

const MISSING_RE = /(column|relation) .* does not exist/;

/** Postgres "undefined column / undefined table" (by code; message text only as a fallback). */
export function isMissingSchemaError(e: unknown): boolean {
  for (let err = e as { code?: string; message?: string; cause?: unknown } | undefined, d = 0; err && d < 4; d++) {
    if (err.code) return err.code === "42703" || err.code === "42P01";
    if (MISSING_RE.test(err.message ?? "")) return true;
    err = err.cause as typeof err;
  }
  return false;
}

/** Same check for error strings the engine collects into report.errors. */
export const mentionsMissingSchema = (messages: string[]): boolean => messages.some((m) => MISSING_RE.test(m));

/** Runs every statement; returns the tables ensured and all tables now in the DB. */
export async function runMigrations(): Promise<{ ensured: string[]; tablesInDatabase: string[] }> {
  const sql = neon(process.env.DATABASE_URL!);
  const created: string[] = [];
  for (const statement of STATEMENTS) {
    await sql.query(statement);
    created.push(statement.match(/"(\w+)"/)![1]);
  }
  const tables = (await sql.query(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
  )) as { tablename: string }[];
  return { ensured: created, tablesInDatabase: tables.map((t) => t.tablename) };
}
