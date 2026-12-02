import type { PosDatabase } from "./db.js";

export function applyHoldSchema(db: PosDatabase): void {
  const reservesInventoryColumn = "reserves_inventory INTEGER NOT NULL DEFAULT 1 CHECK(reserves_inventory IN (0,1))";
  db.exec(`
    CREATE TABLE IF NOT EXISTS holds (
      hold_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, business_session_id TEXT,
      business_date TEXT NOT NULL, session_no INTEGER NOT NULL CHECK(session_no BETWEEN 1 AND 999),
      public_reference TEXT NOT NULL, public_reference_display TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('active','claimed','released','carried')),
      created_by TEXT NOT NULL, terminal_id TEXT NOT NULL, created_at TEXT NOT NULL,
      claimed_draft_id TEXT, claimed_at TEXT, released_by TEXT, released_at TEXT, release_reason TEXT,
      carried_from_hold_id TEXT, UNIQUE(event_id, public_reference)
    );
    CREATE TABLE IF NOT EXISTS hold_lines (
      hold_line_id TEXT PRIMARY KEY, hold_id TEXT NOT NULL, product_id TEXT NOT NULL,
      product_code TEXT NOT NULL, product_name TEXT NOT NULL, quantity INTEGER NOT NULL CHECK(quantity > 0),
      ${reservesInventoryColumn},
      created_at TEXT NOT NULL, FOREIGN KEY(hold_id) REFERENCES holds(hold_id),
      FOREIGN KEY(product_id) REFERENCES event_products(product_id)
    );
    CREATE INDEX IF NOT EXISTS ix_holds_event_state ON holds(event_id,state,created_at DESC);
    CREATE TABLE IF NOT EXISTS hold_draft_creations (
      draft_id TEXT PRIMARY KEY NOT NULL REFERENCES sale_drafts(draft_id),
      draft_version INTEGER NOT NULL,
      hold_id TEXT NOT NULL UNIQUE REFERENCES holds(hold_id),
      print_job_id TEXT NOT NULL REFERENCES print_jobs(job_id)
    );
    CREATE TABLE IF NOT EXISTS hold_carryovers (
      carryover_id TEXT PRIMARY KEY, hold_id TEXT NOT NULL, from_business_session_id TEXT,
      to_business_session_id TEXT NOT NULL, carried_by TEXT NOT NULL, terminal_id TEXT NOT NULL,
      carried_at TEXT NOT NULL, FOREIGN KEY(hold_id) REFERENCES holds(hold_id)
    );
    CREATE TABLE IF NOT EXISTS hold_carry_requests (
      hold_id TEXT PRIMARY KEY, from_business_session_id TEXT,
      requested_by TEXT NOT NULL, terminal_id TEXT NOT NULL, requested_at TEXT NOT NULL,
      FOREIGN KEY(hold_id) REFERENCES holds(hold_id)
    );
  `);
  // 既存の取り置き明細は全数引当済みなので、既定値の1を使う。
  const columns = db.prepare("PRAGMA table_info(hold_lines)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "reserves_inventory")) {
    db.exec(`ALTER TABLE hold_lines ADD COLUMN ${reservesInventoryColumn}`);
  }
  const now = new Date().toISOString();
  db.prepare("INSERT INTO schema_migrations(version,applied_at) VALUES (10,?),(11,?),(12,?) ON CONFLICT(version) DO NOTHING").run(now, now, now);
  db.prepare("INSERT INTO app_metadata(key,value) VALUES ('schema_version','12') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
}
