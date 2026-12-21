import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { FieldCrypto } from './crypto'
import type { ParsedAccount } from '../lib/parse-accounts'
import { EMPTY_PLAN_META, type PlanMeta, type PlanPatch, type PlanType } from '../lib/plan-meta'

/**
 * SQLite 存储：账号与运行任务。机密字段经 FieldCrypto 加密。
 * @author wangzhong
 */
export type AccountStatus =
  | 'pending'
  | 'authorizing'
  | 'authorized'
  | 'importing'
  | 'imported'
  | 'auth_failed'
  | 'import_failed'
  | 'import_unknown'
  | 'free_only'

export const ACCOUNT_STATUSES: AccountStatus[] = [
  'pending', 'authorizing', 'authorized', 'importing', 'imported',
  'auth_failed', 'import_failed', 'import_unknown', 'free_only',
]

export interface AccountView {
  id: number
  email: string
  status: AccountStatus
  error: string | null
  attempts: number
  hasRt: boolean
  /** sub2api 中该邮箱的账号 ID（每个工作空间一条），逗号分隔 */
  sub2apiAccountIds: string | null
  /** 套餐类型 */
  planType: PlanType | null
  /** 购买价格，单位为分 */
  priceCents: number | null
  /** 理论过期时间，ISO 8601（UTC） */
  expiresAt: string | null
  /** 采购订单号（店铺订单号）；手工导入的账号为空 */
  orderNo: string | null
  createdAt: string
  updatedAt: string
}

export interface AccountSecrets {
  id: number
  email: string
  password: string
  mfaSecret: string
  rt: string | null
  status: AccountStatus
}

export interface GuardStateRow {
  accountId: number
  attempts: number
  nextAllowedAt: string | null
  paused: boolean
  lastAlertReason: string | null
}

export interface GuardEventRow {
  id: number
  at: string
  kind: string
  email: string | null
  reason: string | null
  message: string | null
}

export type JobStatus = 'running' | 'finished' | 'stopped'

export interface JobItemView {
  accountId: number
  email: string
  status: AccountStatus
  message: string | null
}

export interface JobView {
  id: number
  status: JobStatus
  total: number
  createdAt: string
  finishedAt: string | null
  options: Record<string, unknown>
  items: JobItemView[]
}

interface AccountRow {
  id: number
  email: string
  password_enc: Buffer
  mfa_secret_enc: Buffer
  rt_enc: Buffer | null
  status: AccountStatus
  error: string | null
  attempts: number
  sub2api_account_ids: string | null
  plan_type: PlanType | null
  price_cents: number | null
  expires_at: string | null
  order_no: string | null
  created_at: string
  updated_at: string
}

const now = (): string => new Date().toISOString()

const toView = (r: AccountRow): AccountView => ({
  id: r.id,
  email: r.email,
  status: r.status,
  error: r.error,
  attempts: r.attempts,
  hasRt: r.rt_enc !== null,
  sub2apiAccountIds: r.sub2api_account_ids,
  planType: r.plan_type,
  priceCents: r.price_cents,
  expiresAt: r.expires_at,
  orderNo: r.order_no,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

export class Repository {
  private readonly db: Database.Database

  constructor(dbPath: string, private readonly crypto: FieldCrypto) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
    this.db = new Database(dbPath)
    this.db.pragma('journal_mode = WAL')
    this.migrate()
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS purchases (
        id TEXT PRIMARY KEY, group_id TEXT NOT NULL, active INTEGER NOT NULL,
        created INTEGER NOT NULL, amount INTEGER NOT NULL, payload BLOB NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS purchase_active_group ON purchases(group_id) WHERE active=1;
      CREATE TABLE IF NOT EXISTS accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL UNIQUE,
        password_enc BLOB NOT NULL,
        mfa_secret_enc BLOB NOT NULL,
        rt_enc BLOB,
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        sub2api_account_ids TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS guard_state (
        account_id INTEGER PRIMARY KEY,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_allowed_at TEXT,
        paused INTEGER NOT NULL DEFAULT 0,
        last_alert_reason TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS guard_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        email TEXT,
        reason TEXT,
        message TEXT
      );
      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        status TEXT NOT NULL,
        total INTEGER NOT NULL,
        options_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE TABLE IF NOT EXISTS job_items (
        job_id INTEGER NOT NULL,
        account_id INTEGER NOT NULL,
        status TEXT NOT NULL,
        message TEXT,
        PRIMARY KEY (job_id, account_id)
      );
    `)
    this.addColumnIfMissing('accounts', 'plan_type', 'TEXT')
    this.addColumnIfMissing('accounts', 'price_cents', 'INTEGER')
    this.addColumnIfMissing('accounts', 'expires_at', 'TEXT')
    this.addColumnIfMissing('accounts', 'order_no', 'TEXT')
  }

  /** 旧库升级：缺列时补列（SQLite 不支持 ADD COLUMN IF NOT EXISTS）。 */
  private addColumnIfMissing(table: string, column: string, type: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
    if (!cols.some((c) => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
  }

  close(): void {
    this.db.close()
  }

  /** 启动时修复上次异常退出遗留的中间状态。 */
  recoverInterrupted(): void {
    this.db.prepare(`UPDATE accounts SET status='pending', updated_at=? WHERE status='authorizing'`).run(now())
    this.db
      .prepare(`UPDATE accounts SET status='import_unknown', error='服务中断，导入结果未知', updated_at=? WHERE status='importing'`)
      .run(now())
    this.db.prepare(`UPDATE jobs SET status='stopped', finished_at=? WHERE status='running'`).run(now())
  }

  // ---------- accounts ----------

  /** 批量新增；已存在的邮箱计入 duplicates。meta 写入本批每个新增账号。 */
  addMany(items: ParsedAccount[], meta: PlanMeta = EMPTY_PLAN_META, orderNo: string | null = null): { added: number; addedIds: number[]; duplicates: string[] } {
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO accounts
         (email, password_enc, mfa_secret_enc, status, plan_type, price_cents, expires_at, order_no, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
    )
    const duplicates: string[] = []
    const addedIds: number[] = []
    let added = 0
    this.db.transaction(() => {
      for (const a of items) {
        const ts = now()
        const res = insert.run(a.email, this.crypto.encrypt(a.password), this.crypto.encrypt(a.mfaSecret), meta.planType, meta.priceCents, meta.expiresAt, orderNo, ts, ts)
        if (res.changes === 1) {
          added += 1
          addedIds.push(Number(res.lastInsertRowid))
        } else duplicates.push(a.email)
      }
    })()
    return { added, addedIds, duplicates }
  }

  /** 给还没有订单号的账号补订单号，用于关联旧订单。返回实际更新数。 */
  backfillOrderNo(ids: number[], orderNo: string): number {
    const stmt = this.db.prepare('UPDATE accounts SET order_no = ? WHERE id = ? AND order_no IS NULL')
    return this.db.transaction(() => ids.reduce((n, id) => n + stmt.run(orderNo, id).changes, 0))()
  }

  /** 批量修改购买信息：patch 里存在的字段才更新。返回实际存在并被更新的账号数。 */
  updatePlan(ids: number[], patch: PlanPatch): number {
    const columns: [keyof PlanPatch, string][] = [['planType', 'plan_type'], ['priceCents', 'price_cents'], ['expiresAt', 'expires_at']]
    const sets = columns.filter(([k]) => k in patch)
    if (sets.length === 0 || ids.length === 0) return 0
    const sql = `UPDATE accounts SET ${sets.map(([, c]) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`
    const stmt = this.db.prepare(sql)
    const values = sets.map(([k]) => patch[k] ?? null)
    let changed = 0
    this.db.transaction(() => {
      for (const id of ids) changed += stmt.run(...values, now(), id).changes
    })()
    return changed
  }

  list(opts: { status?: AccountStatus; search?: string; page?: number; pageSize?: number }): {
    items: AccountView[]
    total: number
  } {
    const where: string[] = []
    const args: unknown[] = []
    if (opts.status) {
      where.push('status = ?')
      args.push(opts.status)
    }
    if (opts.search) {
      where.push(`email LIKE ? ESCAPE '\\'`)
      args.push(`%${opts.search.replace(/[\\%_]/g, '\\$&')}%`)
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const pageSize = Math.min(Math.max(opts.pageSize ?? 50, 1), 200)
    const page = Math.max(opts.page ?? 1, 1)
    const total = (this.db.prepare(`SELECT COUNT(*) c FROM accounts ${clause}`).get(...args) as { c: number }).c
    const rows = this.db
      .prepare(`SELECT * FROM accounts ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...args, pageSize, (page - 1) * pageSize) as AccountRow[]
    return { items: rows.map(toView), total }
  }

  counts(): Record<string, number> {
    const rows = this.db.prepare('SELECT status, COUNT(*) c FROM accounts GROUP BY status').all() as {
      status: string
      c: number
    }[]
    return Object.fromEntries(rows.map((r) => [r.status, r.c]))
  }

  /** 按邮箱（不区分大小写）批量查本地账号，用于和 sub2api 账号对照。 */
  findByEmails(emails: string[]): Map<string, { id: number; status: AccountStatus }> {
    const out = new Map<string, { id: number; status: AccountStatus }>()
    const lowered = [...new Set(emails.map((e) => e.toLowerCase()))]
    if (lowered.length === 0) return out
    const marks = lowered.map(() => '?').join(',')
    const rows = this.db.prepare(`SELECT id, email, status FROM accounts WHERE email IN (${marks})`).all(...lowered) as {
      id: number
      email: string
      status: AccountStatus
    }[]
    rows.forEach((r) => out.set(r.email, { id: r.id, status: r.status }))
    return out
  }

  getView(id: number): AccountView | null {
    const row = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as AccountRow | undefined
    return row ? toView(row) : null
  }

  /** 选出任务目标账号：显式 ID 优先，否则按状态集合。 */
  selectIds(opts: { ids?: number[]; statuses?: AccountStatus[] }): number[] {
    if (opts.ids && opts.ids.length > 0) {
      const marks = opts.ids.map(() => '?').join(',')
      const rows = this.db.prepare(`SELECT id FROM accounts WHERE id IN (${marks}) ORDER BY id`).all(...opts.ids) as {
        id: number
      }[]
      return rows.map((r) => r.id)
    }
    const statuses = opts.statuses && opts.statuses.length > 0 ? opts.statuses : (['pending', 'auth_failed', 'authorized', 'import_failed', 'import_unknown'] as AccountStatus[])
    const marks = statuses.map(() => '?').join(',')
    const rows = this.db.prepare(`SELECT id FROM accounts WHERE status IN (${marks}) ORDER BY id`).all(...statuses) as {
      id: number
    }[]
    return rows.map((r) => r.id)
  }

  getSecrets(id: number): AccountSecrets | null {
    const r = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as AccountRow | undefined
    if (!r) return null
    return {
      id: r.id,
      email: r.email,
      password: this.crypto.decrypt(r.password_enc),
      mfaSecret: this.crypto.decrypt(r.mfa_secret_enc),
      rt: r.rt_enc ? this.crypto.decrypt(r.rt_enc) : null,
      status: r.status,
    }
  }

  setStatus(id: number, status: AccountStatus, error: string | null = null): void {
    this.db.prepare('UPDATE accounts SET status=?, error=?, updated_at=? WHERE id=?').run(status, error, now(), id)
  }

  incAttempts(id: number): void {
    this.db.prepare('UPDATE accounts SET attempts = attempts + 1, updated_at=? WHERE id=?').run(now(), id)
  }

  /** 暂存授权结果（转换站导出的 JSON，含令牌）；导入成功后由 markImported 清除。 */
  saveRt(id: number, rt: string): void {
    this.db.prepare('UPDATE accounts SET rt_enc=?, updated_at=? WHERE id=?').run(this.crypto.encrypt(rt), now(), id)
  }

  clearRt(id: number): void {
    this.db.prepare('UPDATE accounts SET rt_enc=NULL, updated_at=? WHERE id=?').run(now(), id)
  }

  /** 导入成功：状态置 imported，并清除暂存的授权结果（含令牌）密文。 */
  markImported(id: number, sub2apiAccountIds: string[]): void {
    this.db
      .prepare(`UPDATE accounts SET status='imported', error=NULL, rt_enc=NULL, sub2api_account_ids=?, updated_at=? WHERE id=?`)
      .run(sub2apiAccountIds.join(',') || null, now(), id)
  }

  /** 授权结果全是 free 空间，已按「清理 free」丢弃：不导入，不保留 sub2api 账号 ID。 */
  markFreeOnly(id: number, message: string): void {
    this.db
      .prepare(`UPDATE accounts SET status='free_only', error=?, rt_enc=NULL, sub2api_account_ids=NULL, updated_at=? WHERE id=?`)
      .run(message, now(), id)
  }

  delete(id: number): boolean {
    return this.db.prepare('DELETE FROM accounts WHERE id=?').run(id).changes > 0
  }

  /** 批量删除本地账号，返回实际删除数。 */
  deleteMany(ids: number[]): number {
    const del = this.db.prepare('DELETE FROM accounts WHERE id=?')
    return this.db.transaction(() => ids.reduce((n, id) => n + del.run(id).changes, 0))()
  }

  // ---------- guard ----------

  getGuardState(accountId: number): GuardStateRow | null {
    const r = this.db.prepare('SELECT * FROM guard_state WHERE account_id=?').get(accountId) as
      | { account_id: number; attempts: number; next_allowed_at: string | null; paused: number; last_alert_reason: string | null }
      | undefined
    return r
      ? { accountId: r.account_id, attempts: r.attempts, nextAllowedAt: r.next_allowed_at, paused: r.paused === 1, lastAlertReason: r.last_alert_reason }
      : null
  }

  listGuardStates(): GuardStateRow[] {
    const rows = this.db.prepare('SELECT account_id FROM guard_state').all() as { account_id: number }[]
    return rows.flatMap((r) => this.getGuardState(r.account_id) ?? [])
  }

  saveGuardState(s: GuardStateRow): void {
    this.db
      .prepare(
        `INSERT INTO guard_state (account_id, attempts, next_allowed_at, paused, last_alert_reason, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET attempts=excluded.attempts, next_allowed_at=excluded.next_allowed_at,
           paused=excluded.paused, last_alert_reason=excluded.last_alert_reason, updated_at=excluded.updated_at`,
      )
      .run(s.accountId, s.attempts, s.nextAllowedAt, s.paused ? 1 : 0, s.lastAlertReason, now())
  }

  deleteGuardState(accountId: number): void {
    this.db.prepare('DELETE FROM guard_state WHERE account_id=?').run(accountId)
  }

  addGuardEvent(kind: string, email: string | null, reason: string | null, message: string | null): void {
    this.db
      .prepare('INSERT INTO guard_events (at, kind, email, reason, message) VALUES (?, ?, ?, ?, ?)')
      .run(now(), kind, email, reason, message)
    // 只保留最近 500 条
    this.db.prepare('DELETE FROM guard_events WHERE id <= (SELECT MAX(id) FROM guard_events) - 500').run()
  }

  listGuardEvents(limit = 100): GuardEventRow[] {
    return this.db
      .prepare('SELECT id, at, kind, email, reason, message FROM guard_events ORDER BY id DESC LIMIT ?')
      .all(limit) as GuardEventRow[]
  }

  countGuardEventsSince(kind: string, sinceIso: string): number {
    return (
      this.db.prepare('SELECT COUNT(*) c FROM guard_events WHERE kind=? AND at>=?').get(kind, sinceIso) as { c: number }
    ).c
  }

  // ---------- settings ----------

  getSetting<T>(key: string): T | null {
    const r = this.db.prepare('SELECT value_json FROM settings WHERE key=?').get(key) as { value_json: string } | undefined
    return r ? (JSON.parse(r.value_json) as T) : null
  }

  setSetting(key: string, value: unknown): void {
    this.db
      .prepare('INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json')
      .run(key, JSON.stringify(value))
  }

  /** 店铺会话含 cookie 凭据，加密后存入 settings。 */
  getShopSession<T>(): T | null {
    const r = this.getSetting<{ enc: string }>('shopSession')
    return r?.enc ? (JSON.parse(this.crypto.decrypt(Buffer.from(r.enc, 'base64'))) as T) : null
  }

  setShopSession(state: unknown): void {
    this.setSetting('shopSession', { enc: this.crypto.encrypt(JSON.stringify(state)).toString('base64') })
  }

  purchases<T>(all = false): T[] {
    const rows = this.db
      .prepare(
        'SELECT payload FROM purchases ' +
          (all ? 'WHERE active=1 OR created >= ?' : 'WHERE active=1') +
          ' ORDER BY created DESC',
      )
      .all(...(all ? [Date.now() - 30 * 86400000] : [])) as { payload: Buffer }[]
    return rows.map((row) => JSON.parse(this.crypto.decrypt(row.payload)) as T)
  }

  // 跨重启保留每一笔预留。订单链接与查询密码只写密文。
  savePurchase(
    order: { id: string; group: string; created: number; amount: number },
    active: boolean,
    reserve?: { since: number; budget: number },
  ) {
    this.db
      .transaction(() => {
        if (reserve) {
          const { spent } = this.db
            .prepare('SELECT COALESCE(SUM(amount),0) spent FROM purchases WHERE created>=? OR active=1')
            .get(reserve.since) as { spent: number }
          if (spent + order.amount > reserve.budget) throw Error('超过预算')
        }
        this.db
          .prepare(
            'INSERT INTO purchases VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET active=excluded.active,amount=excluded.amount,payload=excluded.payload',
          )
          .run(
            order.id,
            order.group,
            Number(active),
            order.created,
            order.amount,
            this.crypto.encrypt(JSON.stringify(order)),
          )
      })
      .immediate()
  }

  // ---------- jobs ----------

  createJob(accountIds: number[], options: Record<string, unknown>): number {
    const res = this.db
      .prepare(`INSERT INTO jobs (status, total, options_json, created_at) VALUES ('running', ?, ?, ?)`)
      .run(accountIds.length, JSON.stringify(options), now())
    const jobId = Number(res.lastInsertRowid)
    const ins = this.db.prepare(`INSERT INTO job_items (job_id, account_id, status) VALUES (?, ?, 'pending')`)
    this.db.transaction(() => accountIds.forEach((id) => ins.run(jobId, id)))()
    return jobId
  }

  setJobItem(jobId: number, accountId: number, status: AccountStatus, message: string | null): void {
    this.db
      .prepare('UPDATE job_items SET status=?, message=? WHERE job_id=? AND account_id=?')
      .run(status, message, jobId, accountId)
  }

  finishJob(jobId: number, status: JobStatus): void {
    this.db.prepare('UPDATE jobs SET status=?, finished_at=? WHERE id=?').run(status, now(), jobId)
  }

  /** 某个任务涉及的全部本地账号 ID。 */
  jobAccountIds(jobId: number): number[] {
    const rows = this.db.prepare('SELECT account_id FROM job_items WHERE job_id=?').all(jobId) as { account_id: number }[]
    return rows.map((r) => r.account_id)
  }

  getJob(jobId: number): JobView | null {
    const j = this.db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId) as
      | { id: number; status: JobStatus; total: number; options_json: string; created_at: string; finished_at: string | null }
      | undefined
    if (!j) return null
    const items = this.db
      .prepare(
        `SELECT ji.account_id accountId, a.email email, ji.status status, ji.message message
         FROM job_items ji LEFT JOIN accounts a ON a.id = ji.account_id
         WHERE ji.job_id=? ORDER BY ji.account_id`,
      )
      .all(jobId) as JobItemView[]
    return {
      id: j.id,
      status: j.status,
      total: j.total,
      createdAt: j.created_at,
      finishedAt: j.finished_at,
      options: JSON.parse(j.options_json) as Record<string, unknown>,
      items,
    }
  }

  latestJobId(): number | null {
    const r = this.db.prepare('SELECT id FROM jobs ORDER BY id DESC LIMIT 1').get() as { id: number } | undefined
    return r?.id ?? null
  }
}
