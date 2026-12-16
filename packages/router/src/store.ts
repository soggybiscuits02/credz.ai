/**
 * Router persistence (node:sqlite, WAL). Holds buyers, vouchers, sessions,
 * nodes, slots, tasks, ledger, canaries, coroner probes, settlements, files,
 * batches, audit events and nullifiers.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type SqlRow = Record<string, unknown>;

export interface StoreOptions {
  /** File path or ':memory:'. */
  path?: string;
  /** Optional logger for slow queries (unused placeholder). */
  verbose?: boolean;
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS buyers (
  address TEXT PRIMARY KEY,
  label TEXT,
  deposit_micro INTEGER NOT NULL DEFAULT 0,
  spent_micro INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS vouchers (
  buyer TEXT PRIMARY KEY,
  epoch_id INTEGER NOT NULL,
  cumulative_micro INTEGER NOT NULL,
  nonce INTEGER NOT NULL,
  signature TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  engine TEXT NOT NULL,
  minter_wallet TEXT NOT NULL,
  nullifier TEXT NOT NULL,
  plan TEXT,
  models TEXT NOT NULL,
  status TEXT NOT NULL,
  status_until INTEGER,
  credentials_sealed TEXT NOT NULL,
  quota_requests INTEGER NOT NULL,
  quota_window_seconds INTEGER NOT NULL,
  min_jitter_ms INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL DEFAULT 0,
  window_count INTEGER NOT NULL DEFAULT 0,
  last_request_at INTEGER,
  assigned_node TEXT,
  trust_score REAL NOT NULL DEFAULT 1.0,
  total_requests INTEGER NOT NULL DEFAULT 0,
  total_output_tokens INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  note TEXT
);

CREATE TABLE IF NOT EXISTS nullifiers (
  nullifier TEXT PRIMARY KEY,
  session_id TEXT,
  provider TEXT,
  provider_user_id TEXT,
  minter_wallet TEXT,
  burned INTEGER NOT NULL DEFAULT 0,
  burned_reason TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  wallet TEXT NOT NULL,
  version TEXT,
  engines TEXT,
  models TEXT,
  region TEXT,
  asn_type TEXT,
  has_webgpu INTEGER NOT NULL DEFAULT 0,
  vram_gb REAL NOT NULL DEFAULT 0,
  max_streams INTEGER NOT NULL DEFAULT 2,
  connected INTEGER NOT NULL DEFAULT 0,
  connected_at INTEGER,
  last_seen_at INTEGER,
  trust_score REAL NOT NULL DEFAULT 1.0,
  slashed INTEGER NOT NULL DEFAULT 0,
  stats TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS slots (
  slot_id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  engine TEXT NOT NULL,
  models TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  request_id TEXT,
  buyer TEXT,
  kind TEXT NOT NULL,
  batch_id TEXT,
  custom_id TEXT,
  model TEXT NOT NULL,
  engine TEXT,
  slot_id TEXT,
  session_id TEXT,
  node_id TEXT,
  is_canary INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  ttft_ms INTEGER,
  total_ms INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_message TEXT,
  response_text TEXT,
  usage_json TEXT,
  route_tier TEXT,
  escalated INTEGER NOT NULL DEFAULT 0,
  draft_model TEXT,
  cascade_confidence TEXT,
  committed INTEGER NOT NULL DEFAULT 0,
  finish_reason TEXT,
  preempted INTEGER NOT NULL DEFAULT 0,
  profile_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_batch ON tasks(batch_id);
CREATE INDEX IF NOT EXISTS idx_tasks_buyer ON tasks(buyer);

CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  epoch_id INTEGER NOT NULL,
  task_id TEXT,
  kind TEXT NOT NULL,
  wallet TEXT NOT NULL,
  role TEXT,
  amount_micro INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  settled INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_ledger_epoch ON ledger(epoch_id);
CREATE INDEX IF NOT EXISTS idx_ledger_wallet ON ledger(wallet);
CREATE INDEX IF NOT EXISTS idx_ledger_task ON ledger(task_id);

CREATE TABLE IF NOT EXISTS canaries (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  category TEXT NOT NULL,
  seed INTEGER NOT NULL,
  slot_id TEXT,
  session_id TEXT,
  node_id TEXT,
  expected_json TEXT NOT NULL,
  response_text TEXT,
  passed INTEGER,
  similarity REAL,
  reason TEXT,
  created_at INTEGER NOT NULL,
  evaluated_at INTEGER
);

CREATE TABLE IF NOT EXISTS coroner_probes (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  node_id TEXT,
  task_id TEXT,
  reason TEXT,
  http_status INTEGER,
  provider_error_type TEXT,
  verdict TEXT NOT NULL,
  detail TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settlements (
  epoch_id INTEGER PRIMARY KEY,
  merkle_root TEXT NOT NULL,
  leaves_json TEXT NOT NULL,
  tree_size INTEGER NOT NULL,
  total_amount_micro INTEGER NOT NULL,
  buyers_json TEXT,
  slashed_nullifiers TEXT,
  tx_hash TEXT,
  created_at INTEGER NOT NULL,
  buyer_spend_micro INTEGER,
  protocol_fee_micro INTEGER,
  supplier_pool_micro INTEGER,
  cumulative_spends_json TEXT
);

CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  buyer TEXT,
  filename TEXT,
  purpose TEXT,
  bytes INTEGER NOT NULL DEFAULT 0,
  lines INTEGER NOT NULL DEFAULT 0,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY,
  buyer TEXT NOT NULL,
  input_file_id TEXT NOT NULL,
  endpoint TEXT,
  completion_window TEXT,
  status TEXT NOT NULL,
  output_file_id TEXT,
  error_file_id TEXT,
  total INTEGER NOT NULL DEFAULT 0,
  completed INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  metadata TEXT,
  created_at INTEGER NOT NULL,
  in_progress_at INTEGER,
  completed_at INTEGER,
  cancelled_at INTEGER,
  errors_json TEXT
);

CREATE TABLE IF NOT EXISTS batch_results (
  batch_id TEXT NOT NULL,
  custom_id TEXT NOT NULL,
  status_code INTEGER,
  body TEXT,
  error TEXT,
  PRIMARY KEY (batch_id, custom_id)
);

CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info',
  message TEXT,
  data TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_events(ts);

CREATE TABLE IF NOT EXISTS ptu_leases (
  lease_id TEXT PRIMARY KEY,
  node_id TEXT,
  session_id TEXT,
  model TEXT NOT NULL,
  prompt_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  created_at INTEGER NOT NULL,
  leased_at INTEGER,
  expires_at INTEGER NOT NULL,
  result_json TEXT,
  error TEXT,
  pool TEXT NOT NULL DEFAULT 'pool2',
  sla_class TEXT NOT NULL DEFAULT 'baseload'
);
CREATE INDEX IF NOT EXISTS idx_ptu_leases_status ON ptu_leases(status, created_at);

CREATE TABLE IF NOT EXISTS toploc_audits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT,
  node_id TEXT,
  profile_id TEXT,
  sampled INTEGER NOT NULL DEFAULT 0,
  passed INTEGER,
  max_kl REAL,
  reason TEXT,
  commitment_json TEXT,
  receipt_hash TEXT,
  created_at INTEGER NOT NULL
);
`;

export class Store {
  readonly db: DatabaseSync;
  readonly path: string;

  constructor(opts: StoreOptions = {}) {
    this.path = opts.path ?? ':memory:';
    if (this.path !== ':memory:') mkdirSync(dirname(this.path), { recursive: true });
    this.db = new DatabaseSync(this.path);
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** Additive column migrations for stores created by earlier versions. */
  private migrate(): void {
    const taskCols: Array<[string, string]> = [
      ['route_tier', 'TEXT'],
      ['escalated', 'INTEGER NOT NULL DEFAULT 0'],
      ['draft_model', 'TEXT'],
      ['cascade_confidence', 'TEXT'],
      ['committed', 'INTEGER NOT NULL DEFAULT 0'],
      ['finish_reason', 'TEXT'],
      ['preempted', 'INTEGER NOT NULL DEFAULT 0'],
      ['profile_id', 'TEXT'],
    ];
    const existing = new Set(this.all<{ name: string }>("PRAGMA table_info('tasks')").map((r) => r.name));
    for (const [name, decl] of taskCols) {
      if (!existing.has(name)) this.db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${decl}`);
    }
    // V2.2 two-pool SLA isolation columns for pre-existing lease tables.
    const leaseCols = new Set(this.all<{ name: string }>("PRAGMA table_info('ptu_leases')").map((r) => r.name));
    if (!leaseCols.has('pool')) this.db.exec("ALTER TABLE ptu_leases ADD COLUMN pool TEXT NOT NULL DEFAULT 'pool2'");
    if (!leaseCols.has('sla_class')) this.db.exec("ALTER TABLE ptu_leases ADD COLUMN sla_class TEXT NOT NULL DEFAULT 'baseload'");
    // Full-blueprint: TOPLOC divergence slash receipt hash (on-chain slash binding).
    const auditCols = new Set(this.all<{ name: string }>("PRAGMA table_info('toploc_audits')").map((r) => r.name));
    if (!auditCols.has('receipt_hash')) this.db.exec('ALTER TABLE toploc_audits ADD COLUMN receipt_hash TEXT');
    // V3: on-chain 18% protocol fee snapshot per settlement epoch.
    const settleCols = new Set(this.all<{ name: string }>("PRAGMA table_info('settlements')").map((r) => r.name));
    if (!settleCols.has('buyer_spend_micro')) this.db.exec('ALTER TABLE settlements ADD COLUMN buyer_spend_micro INTEGER');
    if (!settleCols.has('protocol_fee_micro')) this.db.exec('ALTER TABLE settlements ADD COLUMN protocol_fee_micro INTEGER');
    if (!settleCols.has('supplier_pool_micro')) this.db.exec('ALTER TABLE settlements ADD COLUMN supplier_pool_micro INTEGER');
    if (!settleCols.has('cumulative_spends_json')) this.db.exec('ALTER TABLE settlements ADD COLUMN cumulative_spends_json TEXT');
  }

  /** Run a function inside an immediate transaction. */
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  run(sql: string, ...params: unknown[]): { changes: number; lastInsertRowid: number } {
    const stmt = this.db.prepare(sql);
    const res = stmt.run(...normalizeParams(params));
    return { changes: Number(res.changes), lastInsertRowid: Number(res.lastInsertRowid) };
  }

  get<T = SqlRow>(sql: string, ...params: unknown[]): T | undefined {
    const stmt = this.db.prepare(sql);
    const row = stmt.get(...normalizeParams(params));
    return row as T | undefined;
  }

  all<T = SqlRow>(sql: string, ...params: unknown[]): T[] {
    const stmt = this.db.prepare(sql);
    return stmt.all(...normalizeParams(params)) as T[];
  }

  getKv(key: string): string | null {
    const row = this.get<{ value: string }>('SELECT value FROM kv WHERE key = ?', key);
    return row?.value ?? null;
  }

  setKv(key: string, value: string): void {
    this.run('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
  }

  audit(type: string, message: string, data?: unknown, severity: 'info' | 'warn' | 'error' = 'info'): void {
    this.run(
      'INSERT INTO audit_events (ts, type, severity, message, data) VALUES (?, ?, ?, ?, ?)',
      Date.now(),
      type,
      severity,
      message,
      data === undefined ? null : JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
    );
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }
}

function normalizeParams(params: unknown[]): Array<string | number | bigint | null | Uint8Array> {
  return params.map((p) => {
    if (p === undefined) return null;
    if (typeof p === 'boolean') return p ? 1 : 0;
    if (typeof p === 'bigint') return p;
    if (typeof p === 'number' || typeof p === 'string' || p === null) return p;
    return JSON.stringify(p);
  });
}
