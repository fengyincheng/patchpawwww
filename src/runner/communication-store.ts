import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Pool } from 'pg';
import { patchpawPaths, legacyRuntimePaths } from '../config/paths.ts';
import type { HumanReply } from '../github/comments.ts';
import {
  executeNamedQuery,
  getSharedPgPool,
  hasConfiguredDatabaseUrl,
  isSharedPgPool,
  isTestRuntime,
  type PgQueryResult,
  type PgRow,
} from '../db/pool.ts';
import { ensurePgSchema, PG_COMMUNICATION_SCHEMA_VERSION } from '../db/bootstrap.ts';
import {
  type AutomationEventKind,
  type AutomationEventRecord,
  type AutomationEventStatus,
  type AutomationTriggerContext,
  type AutomationTriggerRecord,
  type AutomationTriggerStatus,
  type InboundRecord,
  type InboundStatus,
  LIFECYCLE_PURPOSES,
  type OutboundItem,
  type OutboundLifecycleStatus,
  type OutboundStatus,
  type SafeCommunicationError,
} from './communication-types.ts';

export const COMMUNICATION_SCHEMA_VERSION = PG_COMMUNICATION_SCHEMA_VERSION;
export const communicationDbPath = (runtimeHome: string) => patchpawPaths(runtimeHome).communicationDb;

type DbArgs = Record<string, string | number | boolean | null>;

function rowVal(row: PgRow, key: string) {
  return row[key] as string | number | bigint | boolean | Date | null | undefined;
}

function textValue(row: PgRow, key: string, fallback = '') {
  const current = rowVal(row, key);
  if (current === null || current === undefined) return fallback;
  return current instanceof Date ? current.toISOString() : String(current);
}

function optionalTextValue(row: PgRow, key: string): string | null {
  const current = rowVal(row, key);
  if (current === null || current === undefined) return null;
  return current instanceof Date ? current.toISOString() : String(current);
}

function numberValue(row: PgRow, key: string, fallback = 0) {
  const current = rowVal(row, key);
  return current === null || current === undefined ? fallback : Number(current);
}

function jsonValue<T>(row: PgRow, key: string, fallback: T): T {
  const current = rowVal(row, key);
  if (current === null || current === undefined || current === '') return fallback;
  if (typeof current === 'string') return JSON.parse(current) as T;
  return current as T;
}

function optionalJsonValue<T>(row: PgRow, key: string): T | null {
  const current = rowVal(row, key);
  if (current === null || current === undefined) return null;
  if (typeof current === 'string') return JSON.parse(current) as T;
  return current as T;
}

function lifecycleRequired(purpose: string) {
  return LIFECYCLE_PURPOSES.includes(purpose as typeof LIFECYCLE_PURPOSES[number]);
}

const LIFECYCLE_PURPOSES_SQL = LIFECYCLE_PURPOSES.map(purpose => `'${purpose}'`).join(', ');

function toOutbound(row: PgRow, dbPath: string): { item: OutboundItem; path: string } {
  const purpose = textValue(row, 'purpose');
  const lifecycleStatus = textValue(row, 'lifecycle_status', lifecycleRequired(purpose) ? 'pending' : 'finalized') as OutboundLifecycleStatus;
  return {
    path: dbPath,
    item: {
      version: 1,
      delivery_id: textValue(row, 'delivery_id'),
      semantic_key: textValue(row, 'semantic_key'),
      repo: textValue(row, 'repo'),
      pr_number: numberValue(row, 'pr_number'),
      sequence: numberValue(row, 'id'),
      kind: textValue(row, 'kind') as OutboundItem['kind'],
      purpose,
      created_at: textValue(row, 'created_at'),
      updated_at: textValue(row, 'updated_at'),
      status: textValue(row, 'status') as OutboundStatus,
      payload: jsonValue(row, 'payload_json', {} as OutboundItem['payload']),
      marker: textValue(row, 'marker'),
      source: jsonValue(row, 'source_json', {}),
      attempt_count: numberValue(row, 'attempt_count'),
      last_attempt_at: optionalTextValue(row, 'last_attempt_at'),
      next_attempt_at: textValue(row, 'next_attempt_at'),
      sending_until_at: optionalTextValue(row, 'sending_until_at'),
      last_error: optionalJsonValue<SafeCommunicationError>(row, 'last_error_json'),
      receipt: optionalJsonValue<OutboundItem['receipt']>(row, 'receipt_json'),
      lifecycle_status: lifecycleStatus,
      finalized_at: optionalTextValue(row, 'finalized_at'),
      finalization_attempt_count: numberValue(row, 'finalization_attempt_count'),
      finalization_last_error: optionalJsonValue<SafeCommunicationError>(row, 'finalization_last_error_json'),
      next_finalization_at: optionalTextValue(row, 'next_finalization_at'),
    },
  };
}

function toInbound(row: PgRow, dbPath: string): { record: InboundRecord; path: string } {
  const reply = jsonValue<HumanReply>(row, 'reply_json', {
    repo: textValue(row, 'repo'),
    pr_number: numberValue(row, 'pr_number'),
    comment_id: numberValue(row, 'comment_id'),
    installation_id: 0,
    author: '',
    body: '',
    url: '',
  });
  return {
    path: dbPath,
    record: {
      version: 1,
      delivery_id: textValue(row, 'delivery_id'),
      repo: textValue(row, 'repo'),
      pr_number: numberValue(row, 'pr_number'),
      comment_id: numberValue(row, 'comment_id'),
      reply,
      status: textValue(row, 'status') as InboundStatus,
      attempt_count: numberValue(row, 'attempt_count'),
      next_attempt_at: textValue(row, 'next_attempt_at'),
      last_error: optionalJsonValue<SafeCommunicationError>(row, 'last_error_json'),
      rejected_reason: optionalTextValue(row, 'rejected_reason') ?? undefined,
      created_at: textValue(row, 'created_at'),
      updated_at: textValue(row, 'updated_at'),
    },
  };
}

function toAutomationEvent(row: PgRow): AutomationEventRecord {
  const prNumberVal = rowVal(row, 'pr_number');
  return {
    id: numberValue(row, 'id'),
    delivery_id: textValue(row, 'delivery_id'),
    repo: textValue(row, 'repo'),
    event_kind: textValue(row, 'event_kind') as AutomationEventKind,
    pr_number: prNumberVal === null || prNumberVal === undefined ? null : Number(prNumberVal),
    branch_ref: optionalTextValue(row, 'branch_ref'),
    head_sha: optionalTextValue(row, 'head_sha'),
    payload: jsonValue<Record<string, unknown>>(row, 'payload_json', {}),
    status: textValue(row, 'status') as AutomationEventStatus,
    attempt_count: numberValue(row, 'attempt_count'),
    next_attempt_at: textValue(row, 'next_attempt_at'),
    last_error: optionalJsonValue<SafeCommunicationError>(row, 'last_error_json'),
    created_at: textValue(row, 'created_at'),
    updated_at: textValue(row, 'updated_at'),
  };
}

function toAutomationTrigger(row: PgRow): AutomationTriggerRecord {
  return {
    id: numberValue(row, 'id'),
    trigger_id: textValue(row, 'trigger_id'),
    event_id: numberValue(row, 'event_id'),
    repo: textValue(row, 'repo'),
    repository_id: textValue(row, 'repository_id'),
    pr_number: numberValue(row, 'pr_number'),
    rule_id: textValue(row, 'rule_id'),
    rule_slug: textValue(row, 'rule_slug'),
    rule_display_name: textValue(row, 'rule_display_name'),
    trigger_type: textValue(row, 'trigger_type'),
    command_id: textValue(row, 'command_id'),
    command_slash_name: textValue(row, 'command_slash_name'),
    head_sha: optionalTextValue(row, 'head_sha'),
    base_sha: optionalTextValue(row, 'base_sha'),
    dedupe_key: optionalTextValue(row, 'dedupe_key'),
    status: textValue(row, 'status') as AutomationTriggerStatus,
    skip_reason: optionalTextValue(row, 'skip_reason'),
    run_id: optionalTextValue(row, 'run_id'),
    attempt_count: numberValue(row, 'attempt_count'),
    next_attempt_at: textValue(row, 'next_attempt_at'),
    last_error: optionalJsonValue<SafeCommunicationError>(row, 'last_error_json'),
    context: jsonValue<AutomationTriggerContext>(row, 'context_json', { event_delivery_id: '', event_kind: 'pr_lifecycle' }),
    created_at: textValue(row, 'created_at'),
    updated_at: textValue(row, 'updated_at'),
  };
}

function isoNow() {
  return new Date().toISOString();
}

function normalizeRepo(repo: string) {
  return repo.trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// In-Memory test backend (unit tests without DATABASE_URL)
// ---------------------------------------------------------------------------

interface InMemoryCommunicationState {
  meta: Map<string, string>;
  nextOutboundId: number;
  outbound: OutboundItem[];
  nextInboundId: number;
  inbound: Array<{ id: number; record: InboundRecord }>;
  nextEventId: number;
  events: AutomationEventRecord[];
  nextTriggerId: number;
  triggers: AutomationTriggerRecord[];
}

const inMemoryCommunicationRegistry = new Map<string, InMemoryCommunicationState>();

function getOrCreateInMemoryCommState(root: string): InMemoryCommunicationState {
  const key = resolve(root);
  let state = inMemoryCommunicationRegistry.get(key);
  if (!state) {
    state = {
      meta: new Map([['schema_version', COMMUNICATION_SCHEMA_VERSION]]),
      nextOutboundId: 1,
      outbound: [],
      nextInboundId: 1,
      inbound: [],
      nextEventId: 1,
      events: [],
      nextTriggerId: 1,
      triggers: [],
    };
    inMemoryCommunicationRegistry.set(key, state);
  }
  return state;
}

export function clearInMemoryCommunicationRegistry(root?: string) {
  if (root) inMemoryCommunicationRegistry.delete(resolve(root));
  else inMemoryCommunicationRegistry.clear();
}

// ---------------------------------------------------------------------------
// CommunicationStore (PG + InMemory test port)
// ---------------------------------------------------------------------------

export class CommunicationStore {
  readonly path: string;
  readonly isPg: boolean;
  private readonly pool?: Pool;
  private readonly ownsPool: boolean;
  private readonly mem?: InMemoryCommunicationState;

  constructor(
    readonly root: string,
    backend:
      | { kind: 'pg'; pool: Pool; ownsPool?: boolean }
      | { kind: 'memory'; state: InMemoryCommunicationState },
  ) {
    this.path = communicationDbPath(root);
    if (backend.kind === 'pg') {
      this.isPg = true;
      this.pool = backend.pool;
      this.ownsPool = backend.ownsPool ?? false;
    } else {
      this.isPg = false;
      this.ownsPool = false;
      this.mem = backend.state;
    }
  }

  async execute(sql: string, args: DbArgs = {}): Promise<PgQueryResult> {
    if (this.isPg && this.pool) {
      return executeNamedQuery(this.pool, sql, args);
    }
    return this.executeInMemorySql(sql, args);
  }

  private async executeInMemorySql(sqlText: string, args: DbArgs = {}): Promise<PgQueryResult> {
    const normalized = sqlText.replace(/\s+/g, ' ').trim();
    const mem = this.mem!;
    if (/^UPDATE outbound_delivery SET /i.test(normalized) && /WHERE delivery_id = :(delivery_id|id)$/i.test(normalized)) {
      const id = String(args.delivery_id ?? args.id ?? '');
      const item = mem.outbound.find(o => o.delivery_id === id);
      if (!item) return { rows: [], rowsAffected: 0 };
      if (/status = COALESCE\(:status/i.test(normalized)) {
        if (args.status !== null && args.status !== undefined) item.status = String(args.status) as OutboundStatus;
        if (args.next_attempt_at !== null && args.next_attempt_at !== undefined) item.next_attempt_at = String(args.next_attempt_at);
        if ('sending_until_at' in args) item.sending_until_at = args.sending_until_at === null ? null : String(args.sending_until_at);
        if (args.receipt_json !== null && args.receipt_json !== undefined) {
          item.receipt = typeof args.receipt_json === 'string' ? JSON.parse(args.receipt_json) : args.receipt_json as unknown as OutboundItem['receipt'];
        }
        if ('next_finalization_at' in args) item.next_finalization_at = args.next_finalization_at === null ? null : String(args.next_finalization_at);
        if (args.lifecycle_status !== null && args.lifecycle_status !== undefined) item.lifecycle_status = String(args.lifecycle_status) as OutboundLifecycleStatus;
        if (args.updated_at !== undefined) item.updated_at = String(args.updated_at);
        return { rows: [], rowsAffected: 1 };
      }
      if (args.status !== undefined) item.status = String(args.status) as OutboundStatus;
      if (args.attempt_count !== undefined) item.attempt_count = Number(args.attempt_count);
      if (/attempt_count = 1/i.test(normalized)) item.attempt_count = 1;
      if (/status = 'sending'/i.test(normalized)) item.status = 'sending';
      if (/status = 'blocked'/i.test(normalized)) item.status = 'blocked';
      if (/status = 'delivered'/i.test(normalized)) item.status = 'delivered';
      if (/lifecycle_status = 'pending'/i.test(normalized)) item.lifecycle_status = 'pending';
      if (args.until !== undefined) {
        if (/sending_until_at = :until/i.test(normalized)) item.sending_until_at = String(args.until);
        if (/next_attempt_at = :until/i.test(normalized)) item.next_attempt_at = String(args.until);
      }
      if (args.future !== undefined) item.next_attempt_at = String(args.future);
      if (args.now !== undefined) {
        if (/next_attempt_at = :now/i.test(normalized)) item.next_attempt_at = String(args.now);
        if (/next_finalization_at = :now/i.test(normalized)) item.next_finalization_at = String(args.now);
        if (/updated_at = :now/i.test(normalized)) item.updated_at = String(args.now);
      }
      return { rows: [], rowsAffected: 1 };
    }
    if (/^UPDATE inbound_comment SET next_attempt_at = :now, updated_at = :now WHERE lower\(repo\) = lower\(:repo\)|^UPDATE inbound_comment SET next_attempt_at = :now, updated_at = :now WHERE repo = :repo/i.test(normalized)) {
      const repo = normalizeRepo(String(args.repo ?? ''));
      const prNumber = Number(args.pr_number);
      const commentId = Number(args.comment_id);
      const found = mem.inbound.find(e => normalizeRepo(e.record.repo) === repo && e.record.pr_number === prNumber && e.record.comment_id === commentId);
      if (!found) return { rows: [], rowsAffected: 0 };
      found.record.next_attempt_at = String(args.now);
      found.record.updated_at = String(args.now);
      return { rows: [], rowsAffected: 1 };
    }
    throw new Error(`Unsupported SQL in InMemory CommunicationStore: ${normalized}`);
  }

  async close() {
    if (this.isPg && this.pool && this.ownsPool && !isSharedPgPool(this.pool)) {
      await this.pool.end().catch(() => undefined);
    }
  }

  async getMeta(key: string) {
    if (!this.isPg) return this.mem!.meta.get(key);
    const result = await this.execute('SELECT value FROM communication_meta WHERE key = :key', { key });
    return result.rows[0] ? textValue(result.rows[0], 'value') : undefined;
  }

  async setMeta(key: string, valueToSet: string) {
    if (!this.isPg) {
      this.mem!.meta.set(key, valueToSet);
      return;
    }
    await this.execute(
      `INSERT INTO communication_meta(key, value) VALUES (:key, :value)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      { key, value: valueToSet },
    );
  }

  async enqueueOutbound(item: Omit<OutboundItem, 'sequence' | 'updated_at'> & { updated_at?: string }) {
    const now = item.updated_at ?? isoNow();
    const repoNormalized = normalizeRepo(item.repo);
    if (!this.isPg) {
      if (!['pending', 'sending', 'sent', 'dead'].includes(item.status)) {
        throw new Error(`Invalid outbound status: ${String(item.status)}`);
      }
      if (!['comment', 'review'].includes(item.kind)) {
        throw new Error(`Invalid outbound kind: ${String(item.kind)}`);
      }
      if (!['pending', 'finalized', 'dead'].includes(item.lifecycle_status)) {
        throw new Error(`Invalid outbound lifecycle_status: ${String(item.lifecycle_status)}`);
      }
      const mem = this.mem!;
      const existing = mem.outbound.find(
        o => normalizeRepo(o.repo) === repoNormalized && o.pr_number === item.pr_number && o.semantic_key === item.semantic_key,
      );
      if (!existing && !mem.outbound.some(o => o.delivery_id === item.delivery_id)) {
        const stored: OutboundItem = {
          ...structuredClone(item),
          repo: repoNormalized,
          sequence: mem.nextOutboundId++,
          updated_at: now,
        };
        mem.outbound.push(stored);
      }
      return this.getOutboundBySemanticKey(repoNormalized, item.pr_number, item.semantic_key);
    }
    await this.execute(
      `INSERT INTO outbound_delivery(
        delivery_id, semantic_key, repo, pr_number, kind, purpose, payload_json, marker, source_json,
        status, attempt_count, last_attempt_at, next_attempt_at, sending_until_at, last_error_json, receipt_json,
        lifecycle_status, finalized_at, finalization_attempt_count, finalization_last_error_json, next_finalization_at,
        created_at, updated_at
      ) VALUES (
        :delivery_id, :semantic_key, :repo, :pr_number, :kind, :purpose, :payload_json::jsonb, :marker, :source_json::jsonb,
        :status, :attempt_count, :last_attempt_at::timestamptz, :next_attempt_at::timestamptz, :sending_until_at::timestamptz,
        :last_error_json::jsonb, :receipt_json::jsonb, :lifecycle_status, :finalized_at::timestamptz, :finalization_attempt_count,
        :finalization_last_error_json::jsonb, :next_finalization_at::timestamptz, :created_at::timestamptz, :updated_at::timestamptz
      ) ON CONFLICT DO NOTHING`,
      {
        delivery_id: item.delivery_id,
        semantic_key: item.semantic_key,
        repo: repoNormalized,
        pr_number: item.pr_number,
        kind: item.kind,
        purpose: item.purpose,
        payload_json: JSON.stringify(item.payload),
        marker: item.marker,
        source_json: JSON.stringify(item.source),
        status: item.status,
        attempt_count: item.attempt_count,
        last_attempt_at: item.last_attempt_at,
        next_attempt_at: item.next_attempt_at,
        sending_until_at: item.sending_until_at ?? null,
        last_error_json: item.last_error ? JSON.stringify(item.last_error) : null,
        receipt_json: item.receipt ? JSON.stringify(item.receipt) : null,
        lifecycle_status: item.lifecycle_status,
        finalized_at: item.finalized_at ?? null,
        finalization_attempt_count: item.finalization_attempt_count,
        finalization_last_error_json: item.finalization_last_error ? JSON.stringify(item.finalization_last_error) : null,
        next_finalization_at: item.next_finalization_at ?? null,
        created_at: item.created_at,
        updated_at: now,
      },
    );
    return this.getOutboundBySemanticKey(repoNormalized, item.pr_number, item.semantic_key);
  }

  async getOutboundBySemanticKey(repo: string, prNumber: number, semanticKey: string) {
    const repoNormalized = normalizeRepo(repo);
    if (!this.isPg) {
      const found = this.mem!.outbound.find(
        o => normalizeRepo(o.repo) === repoNormalized && o.pr_number === prNumber && o.semantic_key === semanticKey,
      );
      return found ? { item: structuredClone(found), path: this.path } : undefined;
    }
    const result = await this.execute(
      `SELECT * FROM outbound_delivery
       WHERE lower(repo) = lower(:repo) AND pr_number = :pr_number AND semantic_key = :semantic_key`,
      { repo: repoNormalized, pr_number: prNumber, semantic_key: semanticKey },
    );
    return result.rows[0] ? toOutbound(result.rows[0], this.path) : undefined;
  }

  async getOutboundByDeliveryId(deliveryId: string) {
    if (!this.isPg) {
      const found = this.mem!.outbound.find(o => o.delivery_id === deliveryId);
      return found ? { item: structuredClone(found), path: this.path } : undefined;
    }
    const result = await this.execute('SELECT * FROM outbound_delivery WHERE delivery_id = :delivery_id', { delivery_id: deliveryId });
    return result.rows[0] ? toOutbound(result.rows[0], this.path) : undefined;
  }

  async listOutbound(filters?: { repo?: string; prNumber?: number }) {
    if (!this.isPg) {
      return this.mem!.outbound
        .filter(o => (!filters?.repo || normalizeRepo(o.repo) === normalizeRepo(filters.repo))
          && (filters?.prNumber === undefined || o.pr_number === filters.prNumber))
        .sort((a, b) => a.sequence - b.sequence)
        .map(item => ({ item: structuredClone(item), path: this.path }));
    }
    const where: string[] = [];
    const args: DbArgs = {};
    if (filters?.repo) { where.push('lower(repo) = lower(:repo)'); args.repo = normalizeRepo(filters.repo); }
    if (filters?.prNumber !== undefined) { where.push('pr_number = :pr_number'); args.pr_number = filters.prNumber; }
    const result = await this.execute(`SELECT * FROM outbound_delivery ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id`, args);
    return result.rows.map(row => toOutbound(row, this.path));
  }

  async claimOutbound(deliveryId: string, now: string, leaseUntil: string, force = false) {
    if (!this.isPg) {
      const mem = this.mem!;
      const target = mem.outbound.find(o => o.delivery_id === deliveryId);
      if (!target) return undefined;
      if (target.status !== 'pending' && target.status !== 'pending_retry') return undefined;
      if (!force && target.next_attempt_at > now) return undefined;
      const blockedByOlder = mem.outbound.some(
        older => normalizeRepo(older.repo) === normalizeRepo(target.repo)
          && older.pr_number === target.pr_number
          && older.sequence < target.sequence
          && older.status !== 'delivered'
          && older.status !== 'cancelled_stale',
      );
      if (blockedByOlder) return undefined;
      target.status = 'sending';
      target.attempt_count += 1;
      target.last_attempt_at = now;
      target.sending_until_at = leaseUntil;
      target.next_attempt_at = leaseUntil;
      target.updated_at = now;
      return { item: structuredClone(target), path: this.path };
    }

    const client = await this.pool!.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        `WITH candidate AS (
           SELECT target.id
           FROM outbound_delivery AS target
           WHERE target.delivery_id = $1
             AND target.status IN ('pending', 'pending_retry')
             AND ($4::boolean OR target.next_attempt_at <= $2::timestamptz)
             AND NOT EXISTS (
               SELECT 1 FROM outbound_delivery AS older
               WHERE lower(older.repo) = lower(target.repo)
                 AND older.pr_number = target.pr_number
                 AND older.id < target.id
                 AND older.status NOT IN ('delivered', 'cancelled_stale')
             )
           FOR UPDATE OF target SKIP LOCKED
         )
         UPDATE outbound_delivery AS target
         SET status = 'sending',
             attempt_count = attempt_count + 1,
             last_attempt_at = $2::timestamptz,
             sending_until_at = $3::timestamptz,
             next_attempt_at = $3::timestamptz,
             updated_at = $2::timestamptz
         FROM candidate
         WHERE target.id = candidate.id
         RETURNING target.*`,
        [deliveryId, now, leaseUntil, force],
      );
      await client.query('COMMIT');
      return res.rows[0] ? toOutbound(res.rows[0] as PgRow, this.path) : undefined;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async markOutboundDelivered(deliveryId: string, receipt: OutboundItem['receipt'], now = isoNow()) {
    if (!this.isPg) {
      const target = this.mem!.outbound.find(o => o.delivery_id === deliveryId);
      if (target && target.status === 'sending') {
        target.status = 'delivered';
        target.receipt = receipt ?? null;
        target.last_error = null;
        target.sending_until_at = null;
        target.next_attempt_at = now;
        if (!lifecycleRequired(target.purpose)) {
          target.lifecycle_status = 'finalized';
          target.finalized_at = now;
        }
        target.updated_at = now;
      }
      return this.getOutboundByDeliveryId(deliveryId);
    }
    await this.execute(
      `UPDATE outbound_delivery SET status = 'delivered', receipt_json = :receipt_json::jsonb,
        last_error_json = NULL, sending_until_at = NULL, next_attempt_at = :now::timestamptz,
        lifecycle_status = CASE WHEN purpose IN (${LIFECYCLE_PURPOSES_SQL})
          THEN lifecycle_status ELSE 'finalized' END,
        finalized_at = CASE WHEN purpose IN (${LIFECYCLE_PURPOSES_SQL})
          THEN finalized_at ELSE :now::timestamptz END,
        updated_at = :now::timestamptz WHERE delivery_id = :delivery_id AND status = 'sending'`,
      { delivery_id: deliveryId, receipt_json: receipt ? JSON.stringify(receipt) : null, now },
    );
    return this.getOutboundByDeliveryId(deliveryId);
  }

  async markOutboundStale(deliveryId: string, error: SafeCommunicationError, now = isoNow()) {
    if (!this.isPg) {
      const target = this.mem!.outbound.find(o => o.delivery_id === deliveryId);
      if (target && target.status === 'sending') {
        target.status = 'cancelled_stale';
        target.last_error = error;
        target.sending_until_at = null;
        target.next_attempt_at = now;
        target.updated_at = now;
      }
      return this.getOutboundByDeliveryId(deliveryId);
    }
    await this.execute(
      `UPDATE outbound_delivery SET status = 'cancelled_stale', last_error_json = :error_json::jsonb,
        sending_until_at = NULL, next_attempt_at = :now::timestamptz, updated_at = :now::timestamptz
        WHERE delivery_id = :delivery_id AND status = 'sending'`,
      { delivery_id: deliveryId, error_json: JSON.stringify(error), now },
    );
    return this.getOutboundByDeliveryId(deliveryId);
  }

  async cancelOutboundStale(deliveryId: string, error: SafeCommunicationError, now = isoNow()) {
    if (!this.isPg) {
      const target = this.mem!.outbound.find(o => o.delivery_id === deliveryId);
      if (target && !['delivered', 'cancelled_stale', 'sending'].includes(target.status)) {
        target.status = 'cancelled_stale';
        target.last_error = error;
        target.sending_until_at = null;
        target.next_attempt_at = now;
        target.next_finalization_at = now;
        target.updated_at = now;
      }
      return this.getOutboundByDeliveryId(deliveryId);
    }
    await this.execute(
      `UPDATE outbound_delivery SET status = 'cancelled_stale', last_error_json = :error_json::jsonb,
        sending_until_at = NULL, next_attempt_at = :now::timestamptz, next_finalization_at = :now::timestamptz, updated_at = :now::timestamptz
        WHERE delivery_id = :delivery_id AND status NOT IN ('delivered', 'cancelled_stale', 'sending')`,
      { delivery_id: deliveryId, error_json: JSON.stringify(error), now },
    );
    return this.getOutboundByDeliveryId(deliveryId);
  }

  async markOutboundRetry(deliveryId: string, error: SafeCommunicationError, nextAttemptAt: string, now = isoNow()) {
    if (!this.isPg) {
      const target = this.mem!.outbound.find(o => o.delivery_id === deliveryId);
      if (target && target.status === 'sending') {
        target.status = 'pending_retry';
        target.last_error = error;
        target.sending_until_at = null;
        target.next_attempt_at = nextAttemptAt;
        target.updated_at = now;
      }
      return this.getOutboundByDeliveryId(deliveryId);
    }
    await this.execute(
      `UPDATE outbound_delivery SET status = 'pending_retry', last_error_json = :error_json::jsonb,
        sending_until_at = NULL, next_attempt_at = :next_attempt_at::timestamptz, updated_at = :now::timestamptz
        WHERE delivery_id = :delivery_id AND status = 'sending'`,
      { delivery_id: deliveryId, error_json: JSON.stringify(error), next_attempt_at: nextAttemptAt, now },
    );
    return this.getOutboundByDeliveryId(deliveryId);
  }

  async markOutboundBlocked(deliveryId: string, error: SafeCommunicationError, now = isoNow()) {
    if (!this.isPg) {
      const target = this.mem!.outbound.find(o => o.delivery_id === deliveryId);
      if (target && target.status === 'sending') {
        target.status = 'blocked';
        target.last_error = error;
        target.sending_until_at = null;
        target.next_attempt_at = now;
        target.updated_at = now;
      }
      return this.getOutboundByDeliveryId(deliveryId);
    }
    await this.execute(
      `UPDATE outbound_delivery SET status = 'blocked', last_error_json = :error_json::jsonb,
        sending_until_at = NULL, next_attempt_at = :now::timestamptz, updated_at = :now::timestamptz
        WHERE delivery_id = :delivery_id AND status = 'sending'`,
      { delivery_id: deliveryId, error_json: JSON.stringify(error), now },
    );
    return this.getOutboundByDeliveryId(deliveryId);
  }

  async recordOutboundFailure(deliveryId: string, error: SafeCommunicationError, nextAttemptAt?: string, now = isoNow()) {
    if (!this.isPg) {
      const target = this.mem!.outbound.find(o => o.delivery_id === deliveryId);
      if (target && target.status !== 'delivered' && target.status !== 'cancelled_stale') {
        const wasSending = target.status === 'sending';
        target.status = nextAttemptAt === undefined ? 'blocked' : 'pending_retry';
        if (!wasSending) target.attempt_count += 1;
        target.last_attempt_at = now;
        target.last_error = error;
        target.sending_until_at = null;
        target.next_attempt_at = nextAttemptAt ?? now;
        target.updated_at = now;
      }
      return this.getOutboundByDeliveryId(deliveryId);
    }
    await this.execute(
      `UPDATE outbound_delivery SET
        status = CASE WHEN :next_attempt_at::timestamptz IS NULL THEN 'blocked' ELSE 'pending_retry' END,
        attempt_count = attempt_count + CASE WHEN status = 'sending' THEN 0 ELSE 1 END,
        last_attempt_at = :now::timestamptz, last_error_json = :error_json::jsonb, sending_until_at = NULL,
        next_attempt_at = COALESCE(:next_attempt_at::timestamptz, :now::timestamptz), updated_at = :now::timestamptz
        WHERE delivery_id = :delivery_id AND status NOT IN ('delivered', 'cancelled_stale')`,
      { delivery_id: deliveryId, error_json: JSON.stringify(error), next_attempt_at: nextAttemptAt ?? null, now },
    );
    return this.getOutboundByDeliveryId(deliveryId);
  }

  async recoverExpiredSending(now = isoNow()) {
    const leaseExpired: SafeCommunicationError = { status: null, code: 'sending_lease_expired', name: 'SendingLeaseExpired', category: 'transport', retry_after_ms: null };
    if (!this.isPg) {
      let count = 0;
      for (const item of this.mem!.outbound) {
        if (item.status === 'sending' && (item.sending_until_at ?? item.next_attempt_at) <= now) {
          item.status = 'pending_retry';
          item.attempt_count = item.attempt_count < 2 ? 2 : item.attempt_count;
          item.sending_until_at = null;
          item.next_attempt_at = now;
          item.last_error = leaseExpired;
          item.updated_at = now;
          count++;
        }
      }
      return count;
    }
    const result = await this.execute(
      `UPDATE outbound_delivery SET status = 'pending_retry',
        attempt_count = CASE WHEN attempt_count < 2 THEN 2 ELSE attempt_count END,
        sending_until_at = NULL, next_attempt_at = :now::timestamptz,
        last_error_json = :error_json::jsonb, updated_at = :now::timestamptz
        WHERE status = 'sending' AND COALESCE(sending_until_at, next_attempt_at) <= :now::timestamptz`,
      { now, error_json: JSON.stringify(leaseExpired) },
    );
    return result.rowsAffected;
  }

  private inMemoryOutboundHeads(): OutboundItem[] {
    const byPr = new Map<string, OutboundItem>();
    for (const item of this.mem!.outbound) {
      if (item.status === 'delivered' || item.status === 'cancelled_stale') continue;
      const key = `${normalizeRepo(item.repo)}\u0000${item.pr_number}`;
      const cur = byPr.get(key);
      if (!cur || item.sequence < cur.sequence) byPr.set(key, item);
    }
    return [...byPr.values()];
  }

  async listDueOutboundHeads(now = isoNow(), limit = 25) {
    if (!this.isPg) {
      return this.inMemoryOutboundHeads()
        .filter(o => (o.status === 'pending' || o.status === 'pending_retry') && o.next_attempt_at <= now)
        .sort((a, b) => a.next_attempt_at.localeCompare(b.next_attempt_at) || a.sequence - b.sequence)
        .slice(0, limit)
        .map(item => ({ item: structuredClone(item), path: this.path }));
    }
    const result = await this.execute(
      `WITH heads AS (
        SELECT MIN(id) AS id FROM outbound_delivery
        WHERE status NOT IN ('delivered', 'cancelled_stale') GROUP BY lower(repo), pr_number
      ) SELECT o.* FROM outbound_delivery o JOIN heads h ON h.id = o.id
        WHERE o.status IN ('pending', 'pending_retry') AND o.next_attempt_at <= :now::timestamptz
        ORDER BY o.next_attempt_at, o.id LIMIT :limit`,
      { now, limit },
    );
    return result.rows.map(row => toOutbound(row, this.path));
  }

  async nextCommunicationDeadline() {
    if (!this.isPg) {
      const mem = this.mem!;
      const deadlines: string[] = [];
      for (const o of this.inMemoryOutboundHeads()) {
        if (o.status === 'sending') deadlines.push(o.sending_until_at ?? o.next_attempt_at);
        else if (o.status === 'pending' || o.status === 'pending_retry') deadlines.push(o.next_attempt_at);
      }
      for (const o of mem.outbound) {
        if (o.lifecycle_status === 'pending' && (o.status === 'delivered' || o.status === 'cancelled_stale') && o.next_finalization_at) {
          deadlines.push(o.next_finalization_at);
        }
      }
      for (const i of mem.inbound) {
        if (i.record.status === 'pending_verification' || i.record.status === 'verified') deadlines.push(i.record.next_attempt_at);
      }
      for (const e of mem.events) {
        if (e.status === 'pending') deadlines.push(e.next_attempt_at);
      }
      for (const t of mem.triggers) {
        if (t.status === 'pending_check') deadlines.push(t.next_attempt_at);
      }
      deadlines.sort();
      return deadlines[0];
    }
    const result = await this.execute(`WITH heads AS (
      SELECT MIN(id) AS id FROM outbound_delivery
      WHERE status NOT IN ('delivered', 'cancelled_stale') GROUP BY lower(repo), pr_number
    ), deadlines AS (
      SELECT CASE
        WHEN o.status = 'sending' THEN COALESCE(o.sending_until_at, o.next_attempt_at)
        WHEN o.status IN ('pending', 'pending_retry') THEN o.next_attempt_at
        ELSE NULL END AS deadline
      FROM outbound_delivery o JOIN heads h ON h.id = o.id WHERE o.status <> 'blocked'
      UNION ALL
      SELECT next_finalization_at FROM outbound_delivery
      WHERE lifecycle_status = 'pending' AND status IN ('delivered', 'cancelled_stale')
        AND next_finalization_at IS NOT NULL
      UNION ALL
      SELECT next_attempt_at FROM inbound_comment
      WHERE status IN ('pending_verification', 'verified')
      UNION ALL
      SELECT next_attempt_at FROM automation_event
      WHERE status = 'pending'
      UNION ALL
      SELECT next_attempt_at FROM automation_trigger
      WHERE status = 'pending_check'
    ) SELECT MIN(deadline) AS deadline FROM deadlines WHERE deadline IS NOT NULL`);
    return result.rows[0] && rowVal(result.rows[0], 'deadline') !== null && rowVal(result.rows[0], 'deadline') !== undefined
      ? textValue(result.rows[0], 'deadline')
      : undefined;
  }

  async hasDueCommunication(now = isoNow()) {
    const deadline = await this.nextCommunicationDeadline();
    return deadline !== undefined && deadline <= now;
  }

  async listDueFinalizations(now = isoNow(), limit = 25) {
    if (!this.isPg) {
      return this.mem!.outbound
        .filter(o => (o.status === 'delivered' || o.status === 'cancelled_stale')
          && o.lifecycle_status === 'pending'
          && o.next_finalization_at !== null
          && o.next_finalization_at <= now)
        .sort((a, b) => (a.next_finalization_at!).localeCompare(b.next_finalization_at!) || a.sequence - b.sequence)
        .slice(0, limit)
        .map(item => ({ item: structuredClone(item), path: this.path }));
    }
    const result = await this.execute(
      `SELECT * FROM outbound_delivery
       WHERE status IN ('delivered', 'cancelled_stale') AND lifecycle_status = 'pending'
         AND next_finalization_at IS NOT NULL AND next_finalization_at <= :now::timestamptz
       ORDER BY next_finalization_at, id LIMIT :limit`,
      { now, limit },
    );
    return result.rows.map(row => toOutbound(row, this.path));
  }

  async markFinalized(deliveryId: string, now = isoNow()) {
    if (!this.isPg) {
      const target = this.mem!.outbound.find(o => o.delivery_id === deliveryId);
      if (target && (target.status === 'delivered' || target.status === 'cancelled_stale') && target.lifecycle_status === 'pending') {
        target.lifecycle_status = 'finalized';
        target.finalized_at = now;
        target.finalization_last_error = null;
        target.next_finalization_at = null;
        target.updated_at = now;
      }
      return this.getOutboundByDeliveryId(deliveryId);
    }
    await this.execute(
      `UPDATE outbound_delivery SET lifecycle_status = 'finalized', finalized_at = :now::timestamptz,
        finalization_last_error_json = NULL, next_finalization_at = NULL, updated_at = :now::timestamptz
        WHERE delivery_id = :delivery_id AND status IN ('delivered', 'cancelled_stale') AND lifecycle_status = 'pending'`,
      { delivery_id: deliveryId, now },
    );
    return this.getOutboundByDeliveryId(deliveryId);
  }

  async deferFinalization(deliveryId: string, error: SafeCommunicationError, nextAttemptAt: string, now = isoNow()) {
    if (!this.isPg) {
      const target = this.mem!.outbound.find(o => o.delivery_id === deliveryId);
      if (target && (target.status === 'delivered' || target.status === 'cancelled_stale') && target.lifecycle_status === 'pending') {
        target.finalization_attempt_count += 1;
        target.finalization_last_error = error;
        target.next_finalization_at = nextAttemptAt;
        target.updated_at = now;
      }
      return this.getOutboundByDeliveryId(deliveryId);
    }
    await this.execute(
      `UPDATE outbound_delivery SET finalization_attempt_count = finalization_attempt_count + 1,
        finalization_last_error_json = :error_json::jsonb, next_finalization_at = :next_attempt_at::timestamptz, updated_at = :now::timestamptz
        WHERE delivery_id = :delivery_id AND status IN ('delivered', 'cancelled_stale') AND lifecycle_status = 'pending'`,
      { delivery_id: deliveryId, error_json: JSON.stringify(error), next_attempt_at: nextAttemptAt, now },
    );
    return this.getOutboundByDeliveryId(deliveryId);
  }

  async requeueOldestBlocked(repo: string, prNumber: number, now = isoNow()) {
    const repoNormalized = normalizeRepo(repo);
    if (!this.isPg) {
      const oldest = this.mem!.outbound
        .filter(o => normalizeRepo(o.repo) === repoNormalized && o.pr_number === prNumber && o.status === 'blocked')
        .sort((a, b) => a.sequence - b.sequence)[0];
      if (!oldest) return undefined;
      oldest.status = 'pending';
      oldest.next_attempt_at = now;
      oldest.last_error = null;
      oldest.updated_at = now;
      return structuredClone(oldest);
    }
    const result = await this.execute(
      `UPDATE outbound_delivery SET status = 'pending', next_attempt_at = :now::timestamptz,
        last_error_json = NULL, updated_at = :now::timestamptz WHERE id = (
          SELECT id FROM outbound_delivery WHERE lower(repo) = lower(:repo) AND pr_number = :pr_number AND status = 'blocked'
          ORDER BY id LIMIT 1
        ) RETURNING *`,
      { repo: repoNormalized, pr_number: prNumber, now },
    );
    return result.rows[0] ? toOutbound(result.rows[0], this.path).item : undefined;
  }

  async insertInbound(deliveryId: string, reply: HumanReply, now = isoNow(), initial: {
    status?: InboundStatus;
    attemptCount?: number;
    nextAttemptAt?: string;
    lastError?: SafeCommunicationError | null;
    rejectedReason?: string;
    updatedAt?: string;
  } = {}) {
    const status = initial.status ?? 'pending_verification';
    const attemptCount = initial.attemptCount ?? 0;
    const nextAttemptAt = initial.nextAttemptAt ?? now;
    const updatedAt = initial.updatedAt ?? now;
    const repoNormalized = normalizeRepo(reply.repo);
    if (!this.isPg) {
      const mem = this.mem!;
      const existing = mem.inbound.find(
        e => normalizeRepo(e.record.repo) === repoNormalized && e.record.pr_number === reply.pr_number && e.record.comment_id === reply.comment_id,
      );
      if (!existing) {
        mem.inbound.push({
          id: mem.nextInboundId++,
          record: {
            version: 1,
            delivery_id: deliveryId,
            repo: repoNormalized,
            pr_number: reply.pr_number,
            comment_id: reply.comment_id,
            reply: structuredClone(reply),
            status,
            attempt_count: attemptCount,
            next_attempt_at: nextAttemptAt,
            last_error: initial.lastError ?? null,
            rejected_reason: initial.rejectedReason,
            created_at: now,
            updated_at: updatedAt,
          },
        });
      }
      return this.getInbound(repoNormalized, reply.pr_number, reply.comment_id);
    }
    await this.execute(
      `INSERT INTO inbound_comment(
        delivery_id, repo, pr_number, comment_id, reply_json, status, attempt_count, next_attempt_at,
        last_error_json, rejected_reason, created_at, updated_at
      ) VALUES (:delivery_id, :repo, :pr_number, :comment_id, :reply_json::jsonb, :status, :attempt_count, :next_attempt_at::timestamptz,
        :last_error_json::jsonb, :rejected_reason, :created_at::timestamptz, :updated_at::timestamptz) ON CONFLICT DO NOTHING`,
      {
        delivery_id: deliveryId,
        repo: repoNormalized,
        pr_number: reply.pr_number,
        comment_id: reply.comment_id,
        reply_json: JSON.stringify(reply),
        status,
        attempt_count: attemptCount,
        next_attempt_at: nextAttemptAt,
        last_error_json: initial.lastError ? JSON.stringify(initial.lastError) : null,
        rejected_reason: initial.rejectedReason ?? null,
        created_at: now,
        updated_at: updatedAt,
      },
    );
    return this.getInbound(repoNormalized, reply.pr_number, reply.comment_id);
  }

  async getInbound(repo: string, prNumber: number, commentId: number) {
    const repoNormalized = normalizeRepo(repo);
    if (!this.isPg) {
      const found = this.mem!.inbound.find(
        e => normalizeRepo(e.record.repo) === repoNormalized && e.record.pr_number === prNumber && e.record.comment_id === commentId,
      );
      return found ? { record: structuredClone(found.record), path: this.path } : undefined;
    }
    const result = await this.execute(
      `SELECT * FROM inbound_comment
       WHERE lower(repo) = lower(:repo) AND pr_number = :pr_number AND comment_id = :comment_id`,
      { repo: repoNormalized, pr_number: prNumber, comment_id: commentId },
    );
    return result.rows[0] ? toInbound(result.rows[0], this.path) : undefined;
  }

  async listInbound(filters?: { repo?: string; prNumber?: number }) {
    if (!this.isPg) {
      return this.mem!.inbound
        .filter(e => (!filters?.repo || normalizeRepo(e.record.repo) === normalizeRepo(filters.repo))
          && (filters?.prNumber === undefined || e.record.pr_number === filters.prNumber))
        .sort((a, b) => a.id - b.id)
        .map(e => ({ record: structuredClone(e.record), path: this.path }));
    }
    const where: string[] = [];
    const args: DbArgs = {};
    if (filters?.repo) { where.push('lower(repo) = lower(:repo)'); args.repo = normalizeRepo(filters.repo); }
    if (filters?.prNumber !== undefined) { where.push('pr_number = :pr_number'); args.pr_number = filters.prNumber; }
    const result = await this.execute(`SELECT * FROM inbound_comment ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id`, args);
    return result.rows.map(row => toInbound(row, this.path));
  }

  async listDueInbound(now = isoNow(), limit = 25) {
    if (!this.isPg) {
      return this.mem!.inbound
        .filter(e => (e.record.status === 'pending_verification' || e.record.status === 'verified') && e.record.next_attempt_at <= now)
        .sort((a, b) => a.record.next_attempt_at.localeCompare(b.record.next_attempt_at) || a.id - b.id)
        .slice(0, limit)
        .map(e => ({ record: structuredClone(e.record), path: this.path }));
    }
    const result = await this.execute(
      `SELECT * FROM inbound_comment
       WHERE status IN ('pending_verification', 'verified') AND next_attempt_at <= :now::timestamptz
       ORDER BY next_attempt_at, id LIMIT :limit`,
      { now, limit },
    );
    return result.rows.map(row => toInbound(row, this.path));
  }

  async markInboundVerified(repo: string, prNumber: number, commentId: number, now = isoNow()) {
    const repoNormalized = normalizeRepo(repo);
    if (!this.isPg) {
      const found = this.mem!.inbound.find(
        e => normalizeRepo(e.record.repo) === repoNormalized && e.record.pr_number === prNumber && e.record.comment_id === commentId,
      );
      if (found && found.record.status === 'pending_verification') {
        found.record.status = 'verified';
        found.record.next_attempt_at = now;
        found.record.last_error = null;
        found.record.rejected_reason = undefined;
        found.record.updated_at = now;
      }
      return this.getInbound(repoNormalized, prNumber, commentId);
    }
    await this.execute(
      `UPDATE inbound_comment SET status = 'verified', next_attempt_at = :now::timestamptz,
        last_error_json = NULL, rejected_reason = NULL, updated_at = :now::timestamptz
        WHERE lower(repo) = lower(:repo) AND pr_number = :pr_number AND comment_id = :comment_id AND status = 'pending_verification'`,
      { repo: repoNormalized, pr_number: prNumber, comment_id: commentId, now },
    );
    return this.getInbound(repoNormalized, prNumber, commentId);
  }

  async markInboundDispatched(repo: string, prNumber: number, commentId: number, now = isoNow()) {
    const repoNormalized = normalizeRepo(repo);
    if (!this.isPg) {
      const found = this.mem!.inbound.find(
        e => normalizeRepo(e.record.repo) === repoNormalized && e.record.pr_number === prNumber && e.record.comment_id === commentId,
      );
      if (found && found.record.status === 'verified') {
        found.record.status = 'dispatched';
        found.record.next_attempt_at = now;
        found.record.last_error = null;
        found.record.updated_at = now;
      }
      return this.getInbound(repoNormalized, prNumber, commentId);
    }
    await this.execute(
      `UPDATE inbound_comment SET status = 'dispatched', next_attempt_at = :now::timestamptz,
        last_error_json = NULL, updated_at = :now::timestamptz
        WHERE lower(repo) = lower(:repo) AND pr_number = :pr_number AND comment_id = :comment_id AND status = 'verified'`,
      { repo: repoNormalized, pr_number: prNumber, comment_id: commentId, now },
    );
    return this.getInbound(repoNormalized, prNumber, commentId);
  }

  async markInboundRetired(repo: string, prNumber: number, commentId: number, now = isoNow()) {
    const repoNormalized = normalizeRepo(repo);
    if (!this.isPg) {
      const found = this.mem!.inbound.find(
        e => normalizeRepo(e.record.repo) === repoNormalized && e.record.pr_number === prNumber && e.record.comment_id === commentId,
      );
      if (found && (found.record.status === 'pending_verification' || found.record.status === 'verified')) {
        found.record.status = 'retired';
        found.record.next_attempt_at = now;
        found.record.last_error = null;
        found.record.updated_at = now;
      }
      return this.getInbound(repoNormalized, prNumber, commentId);
    }
    await this.execute(
      `UPDATE inbound_comment SET status = 'retired', next_attempt_at = :now::timestamptz,
        last_error_json = NULL, updated_at = :now::timestamptz
        WHERE lower(repo) = lower(:repo) AND pr_number = :pr_number AND comment_id = :comment_id
          AND status IN ('pending_verification', 'verified')`,
      { repo: repoNormalized, pr_number: prNumber, comment_id: commentId, now },
    );
    return this.getInbound(repoNormalized, prNumber, commentId);
  }

  async markInboundRetry(repo: string, prNumber: number, commentId: number, error: SafeCommunicationError, nextAttemptAt: string, now = isoNow()) {
    const repoNormalized = normalizeRepo(repo);
    if (!this.isPg) {
      const found = this.mem!.inbound.find(
        e => normalizeRepo(e.record.repo) === repoNormalized && e.record.pr_number === prNumber && e.record.comment_id === commentId,
      );
      if (found && (found.record.status === 'pending_verification' || found.record.status === 'verified')) {
        found.record.status = 'pending_verification';
        found.record.attempt_count += 1;
        found.record.next_attempt_at = nextAttemptAt;
        found.record.last_error = error;
        found.record.updated_at = now;
      }
      return this.getInbound(repoNormalized, prNumber, commentId);
    }
    await this.execute(
      `UPDATE inbound_comment SET status = 'pending_verification', attempt_count = attempt_count + 1,
        next_attempt_at = :next_attempt_at::timestamptz, last_error_json = :error_json::jsonb, updated_at = :now::timestamptz
        WHERE lower(repo) = lower(:repo) AND pr_number = :pr_number AND comment_id = :comment_id
          AND status IN ('pending_verification', 'verified')`,
      { repo: repoNormalized, pr_number: prNumber, comment_id: commentId, next_attempt_at: nextAttemptAt, error_json: JSON.stringify(error), now },
    );
    return this.getInbound(repoNormalized, prNumber, commentId);
  }

  async markInboundRejected(repo: string, prNumber: number, commentId: number, reason: string, error: SafeCommunicationError | null = null, now = isoNow()) {
    const repoNormalized = normalizeRepo(repo);
    if (!this.isPg) {
      const found = this.mem!.inbound.find(
        e => normalizeRepo(e.record.repo) === repoNormalized && e.record.pr_number === prNumber && e.record.comment_id === commentId,
      );
      if (found && (found.record.status === 'pending_verification' || found.record.status === 'verified')) {
        found.record.status = 'rejected';
        found.record.rejected_reason = reason;
        found.record.next_attempt_at = now;
        found.record.last_error = error;
        found.record.updated_at = now;
      }
      return this.getInbound(repoNormalized, prNumber, commentId);
    }
    await this.execute(
      `UPDATE inbound_comment SET status = 'rejected', rejected_reason = :reason,
        next_attempt_at = :now::timestamptz, last_error_json = :error_json::jsonb, updated_at = :now::timestamptz
        WHERE lower(repo) = lower(:repo) AND pr_number = :pr_number AND comment_id = :comment_id
          AND status IN ('pending_verification', 'verified')`,
      { repo: repoNormalized, pr_number: prNumber, comment_id: commentId, reason, error_json: error ? JSON.stringify(error) : null, now },
    );
    return this.getInbound(repoNormalized, prNumber, commentId);
  }

  async maxInboundCommentId(repo: string, prNumber: number) {
    const repoNormalized = normalizeRepo(repo);
    if (!this.isPg) {
      let max = 0;
      for (const e of this.mem!.inbound) {
        if (normalizeRepo(e.record.repo) === repoNormalized && e.record.pr_number === prNumber && e.record.comment_id > max) {
          max = e.record.comment_id;
        }
      }
      return max;
    }
    const result = await this.execute(
      `SELECT MAX(comment_id) AS max_comment_id FROM inbound_comment
       WHERE lower(repo) = lower(:repo) AND pr_number = :pr_number`,
      { repo: repoNormalized, pr_number: prNumber },
    );
    const current = result.rows[0] ? rowVal(result.rows[0], 'max_comment_id') : null;
    return current === null || current === undefined ? 0 : Number(current);
  }

  async insertAutomationEvent(input: {
    deliveryId: string;
    repo: string;
    eventKind: AutomationEventKind;
    prNumber?: number | null;
    branchRef?: string | null;
    headSha?: string | null;
    payload: Record<string, unknown>;
    now?: string;
  }): Promise<{ record: AutomationEventRecord; duplicate: boolean }> {
    const now = input.now ?? isoNow();
    const repoNormalized = normalizeRepo(input.repo);
    const existing = await this.getAutomationEventByDeliveryId(input.deliveryId);
    if (existing) return { record: existing, duplicate: true };
    if (!this.isPg) {
      const record: AutomationEventRecord = {
        id: this.mem!.nextEventId++,
        delivery_id: input.deliveryId,
        repo: repoNormalized,
        event_kind: input.eventKind,
        pr_number: input.prNumber ?? null,
        branch_ref: input.branchRef ?? null,
        head_sha: input.headSha ?? null,
        payload: structuredClone(input.payload),
        status: 'pending',
        attempt_count: 0,
        next_attempt_at: now,
        last_error: null,
        created_at: now,
        updated_at: now,
      };
      this.mem!.events.push(record);
      return { record: structuredClone(record), duplicate: false };
    }
    await this.execute(
      `INSERT INTO automation_event(
        delivery_id, repo, event_kind, pr_number, branch_ref, head_sha, payload_json, status, attempt_count, next_attempt_at, last_error_json, created_at, updated_at
      ) VALUES (:delivery_id, :repo, :event_kind, :pr_number, :branch_ref, :head_sha, :payload_json::jsonb, 'pending', 0, :now::timestamptz, NULL, :now::timestamptz, :now::timestamptz)
      ON CONFLICT(delivery_id) DO NOTHING`,
      {
        delivery_id: input.deliveryId,
        repo: repoNormalized,
        event_kind: input.eventKind,
        pr_number: input.prNumber ?? null,
        branch_ref: input.branchRef ?? null,
        head_sha: input.headSha ?? null,
        payload_json: JSON.stringify(input.payload),
        now,
      },
    );
    const record = (await this.getAutomationEventByDeliveryId(input.deliveryId))!;
    return { record, duplicate: false };
  }

  async getAutomationEventByDeliveryId(deliveryId: string) {
    if (!this.isPg) {
      const found = this.mem!.events.find(e => e.delivery_id === deliveryId);
      return found ? structuredClone(found) : undefined;
    }
    const result = await this.execute('SELECT * FROM automation_event WHERE delivery_id = :delivery_id', { delivery_id: deliveryId });
    return result.rows[0] ? toAutomationEvent(result.rows[0]) : undefined;
  }

  async listDueAutomationEvents(now = isoNow(), limit = 25) {
    if (!this.isPg) {
      return this.mem!.events
        .filter(e => e.status === 'pending' && e.next_attempt_at <= now)
        .sort((a, b) => a.next_attempt_at.localeCompare(b.next_attempt_at) || a.id - b.id)
        .slice(0, limit)
        .map(e => structuredClone(e));
    }
    const result = await this.execute(
      `SELECT * FROM automation_event
       WHERE status = 'pending' AND next_attempt_at <= :now::timestamptz
       ORDER BY next_attempt_at, id LIMIT :limit`,
      { now, limit },
    );
    return result.rows.map(toAutomationEvent);
  }

  async markAutomationEventCompleted(deliveryId: string, now = isoNow()) {
    if (!this.isPg) {
      const found = this.mem!.events.find(e => e.delivery_id === deliveryId);
      if (found) { found.status = 'completed'; found.last_error = null; found.updated_at = now; }
      return this.getAutomationEventByDeliveryId(deliveryId);
    }
    await this.execute(
      `UPDATE automation_event SET status = 'completed', last_error_json = NULL, updated_at = :now::timestamptz
       WHERE delivery_id = :delivery_id`,
      { delivery_id: deliveryId, now },
    );
    return this.getAutomationEventByDeliveryId(deliveryId);
  }

  async markAutomationEventRetry(deliveryId: string, error: SafeCommunicationError, nextAttemptAt: string, now = isoNow()) {
    if (!this.isPg) {
      const found = this.mem!.events.find(e => e.delivery_id === deliveryId);
      if (found && found.status === 'pending') {
        found.attempt_count += 1;
        found.next_attempt_at = nextAttemptAt;
        found.last_error = error;
        found.updated_at = now;
      }
      return this.getAutomationEventByDeliveryId(deliveryId);
    }
    await this.execute(
      `UPDATE automation_event SET status = 'pending', attempt_count = attempt_count + 1,
         next_attempt_at = :next_attempt_at::timestamptz, last_error_json = :error_json::jsonb, updated_at = :now::timestamptz
       WHERE delivery_id = :delivery_id AND status = 'pending'`,
      { delivery_id: deliveryId, next_attempt_at: nextAttemptAt, error_json: JSON.stringify(error), now },
    );
    return this.getAutomationEventByDeliveryId(deliveryId);
  }

  async markAutomationEventFailed(deliveryId: string, error: SafeCommunicationError, now = isoNow()) {
    if (!this.isPg) {
      const found = this.mem!.events.find(e => e.delivery_id === deliveryId);
      if (found) { found.status = 'failed'; found.last_error = error; found.updated_at = now; }
      return this.getAutomationEventByDeliveryId(deliveryId);
    }
    await this.execute(
      `UPDATE automation_event SET status = 'failed', last_error_json = :error_json::jsonb, updated_at = :now::timestamptz
       WHERE delivery_id = :delivery_id`,
      { delivery_id: deliveryId, error_json: JSON.stringify(error), now },
    );
    return this.getAutomationEventByDeliveryId(deliveryId);
  }

  async insertAutomationTrigger(input: {
    triggerId: string;
    eventId: number;
    repo: string;
    repositoryId: string;
    prNumber: number;
    ruleId: string;
    ruleSlug: string;
    ruleDisplayName: string;
    triggerType: string;
    commandId: string;
    commandSlashName: string;
    headSha?: string | null;
    baseSha?: string | null;
    dedupeKey?: string | null;
    status?: AutomationTriggerStatus;
    skipReason?: string | null;
    nextAttemptAt?: string;
    context: AutomationTriggerContext;
    now?: string;
  }): Promise<AutomationTriggerRecord> {
    const now = input.now ?? isoNow();
    const status = input.status ?? 'pending_check';
    const nextAttemptAt = input.nextAttemptAt ?? now;
    const repoNormalized = normalizeRepo(input.repo);
    if (!this.isPg) {
      const record: AutomationTriggerRecord = {
        id: this.mem!.nextTriggerId++,
        trigger_id: input.triggerId,
        event_id: input.eventId,
        repo: repoNormalized,
        repository_id: input.repositoryId,
        pr_number: input.prNumber,
        rule_id: input.ruleId,
        rule_slug: input.ruleSlug,
        rule_display_name: input.ruleDisplayName,
        trigger_type: input.triggerType,
        command_id: input.commandId,
        command_slash_name: input.commandSlashName,
        head_sha: input.headSha ?? null,
        base_sha: input.baseSha ?? null,
        dedupe_key: input.dedupeKey ?? null,
        status,
        skip_reason: input.skipReason ?? null,
        run_id: null,
        attempt_count: 0,
        next_attempt_at: nextAttemptAt,
        last_error: null,
        context: structuredClone(input.context),
        created_at: now,
        updated_at: now,
      };
      this.mem!.triggers.push(record);
      return structuredClone(record);
    }
    await this.execute(
      `INSERT INTO automation_trigger(
        trigger_id, event_id, repo, repository_id, pr_number, rule_id, rule_slug, rule_display_name, trigger_type,
        command_id, command_slash_name, head_sha, base_sha, dedupe_key, status, skip_reason, run_id,
        attempt_count, next_attempt_at, last_error_json, context_json, created_at, updated_at
      ) VALUES (
        :trigger_id, :event_id, :repo, :repository_id, :pr_number, :rule_id, :rule_slug, :rule_display_name, :trigger_type,
        :command_id, :command_slash_name, :head_sha, :base_sha, :dedupe_key, :status, :skip_reason, NULL,
        0, :next_attempt_at::timestamptz, NULL, :context_json::jsonb, :now::timestamptz, :now::timestamptz
      )`,
      {
        trigger_id: input.triggerId,
        event_id: input.eventId,
        repo: repoNormalized,
        repository_id: input.repositoryId,
        pr_number: input.prNumber,
        rule_id: input.ruleId,
        rule_slug: input.ruleSlug,
        rule_display_name: input.ruleDisplayName,
        trigger_type: input.triggerType,
        command_id: input.commandId,
        command_slash_name: input.commandSlashName,
        head_sha: input.headSha ?? null,
        base_sha: input.baseSha ?? null,
        dedupe_key: input.dedupeKey ?? null,
        status,
        skip_reason: input.skipReason ?? null,
        next_attempt_at: nextAttemptAt,
        context_json: JSON.stringify(input.context),
        now,
      },
    );
    return (await this.getAutomationTrigger(input.triggerId))!;
  }

  async getAutomationTrigger(triggerId: string) {
    if (!this.isPg) {
      const found = this.mem!.triggers.find(t => t.trigger_id === triggerId);
      return found ? structuredClone(found) : undefined;
    }
    const result = await this.execute('SELECT * FROM automation_trigger WHERE trigger_id = :trigger_id', { trigger_id: triggerId });
    return result.rows[0] ? toAutomationTrigger(result.rows[0]) : undefined;
  }

  async listDueAutomationTriggerChecks(now = isoNow(), limit = 25) {
    if (!this.isPg) {
      return this.mem!.triggers
        .filter(t => t.status === 'pending_check' && t.next_attempt_at <= now)
        .sort((a, b) => a.next_attempt_at.localeCompare(b.next_attempt_at) || a.id - b.id)
        .slice(0, limit)
        .map(t => structuredClone(t));
    }
    const result = await this.execute(
      `SELECT * FROM automation_trigger
       WHERE status = 'pending_check' AND next_attempt_at <= :now::timestamptz
       ORDER BY next_attempt_at, id LIMIT :limit`,
      { now, limit },
    );
    return result.rows.map(toAutomationTrigger);
  }

  async hasActiveOrDispatchedDedupe(repo: string, prNumber: number, ruleId: string, dedupeKey: string, excludeTriggerId?: string) {
    const repoNormalized = normalizeRepo(repo);
    if (!this.isPg) {
      return this.mem!.triggers.some(
        t => normalizeRepo(t.repo) === repoNormalized
          && t.pr_number === prNumber
          && t.rule_id === ruleId
          && t.dedupe_key === dedupeKey
          && ['queued', 'running', 'dispatched'].includes(t.status)
          && (!excludeTriggerId || t.trigger_id !== excludeTriggerId),
      );
    }
    const result = await this.execute(
      `SELECT 1 FROM automation_trigger
       WHERE lower(repo) = lower(:repo) AND pr_number = :pr_number AND rule_id = :rule_id AND dedupe_key = :dedupe_key
         AND status IN ('queued', 'running', 'dispatched')
         AND (:exclude_trigger_id::text IS NULL OR trigger_id <> :exclude_trigger_id::text)
       LIMIT 1`,
      { repo: repoNormalized, pr_number: prNumber, rule_id: ruleId, dedupe_key: dedupeKey, exclude_trigger_id: excludeTriggerId ?? null },
    );
    return result.rows.length > 0;
  }

  async countRuleRunsForPr(repo: string, prNumber: number, ruleId: string, excludeTriggerId?: string) {
    const repoNormalized = normalizeRepo(repo);
    if (!this.isPg) {
      return this.mem!.triggers.filter(
        t => normalizeRepo(t.repo) === repoNormalized
          && t.pr_number === prNumber
          && t.rule_id === ruleId
          && ['queued', 'running', 'dispatched'].includes(t.status)
          && (!excludeTriggerId || t.trigger_id !== excludeTriggerId),
      ).length;
    }
    const result = await this.execute(
      `SELECT COUNT(*) AS count FROM automation_trigger
       WHERE lower(repo) = lower(:repo) AND pr_number = :pr_number AND rule_id = :rule_id
         AND status IN ('queued', 'running', 'dispatched')
         AND (:exclude_trigger_id::text IS NULL OR trigger_id <> :exclude_trigger_id::text)`,
      { repo: repoNormalized, pr_number: prNumber, rule_id: ruleId, exclude_trigger_id: excludeTriggerId ?? null },
    );
    return Number(result.rows[0] ? rowVal(result.rows[0], 'count') ?? 0 : 0);
  }

  async latestRuleRunAtForPr(repo: string, prNumber: number, ruleId: string, excludeTriggerId?: string) {
    const repoNormalized = normalizeRepo(repo);
    if (!this.isPg) {
      let latest: string | null = null;
      for (const t of this.mem!.triggers) {
        if (
          normalizeRepo(t.repo) === repoNormalized
          && t.pr_number === prNumber
          && t.rule_id === ruleId
          && ['queued', 'running', 'dispatched'].includes(t.status)
          && (!excludeTriggerId || t.trigger_id !== excludeTriggerId)
        ) {
          if (!latest || t.updated_at > latest) latest = t.updated_at;
        }
      }
      return latest;
    }
    const result = await this.execute(
      `SELECT MAX(updated_at) AS latest_at FROM automation_trigger
       WHERE lower(repo) = lower(:repo) AND pr_number = :pr_number AND rule_id = :rule_id
         AND status IN ('queued', 'running', 'dispatched')
         AND (:exclude_trigger_id::text IS NULL OR trigger_id <> :exclude_trigger_id::text)`,
      { repo: repoNormalized, pr_number: prNumber, rule_id: ruleId, exclude_trigger_id: excludeTriggerId ?? null },
    );
    const raw = result.rows[0] ? rowVal(result.rows[0], 'latest_at') : null;
    if (raw === null || raw === undefined) return null;
    return raw instanceof Date ? raw.toISOString() : String(raw);
  }

  async markAutomationTriggerRetryCheck(triggerId: string, error: SafeCommunicationError | null, nextAttemptAt: string, now = isoNow()) {
    if (!this.isPg) {
      const found = this.mem!.triggers.find(t => t.trigger_id === triggerId);
      if (found && found.status === 'pending_check') {
        found.attempt_count += 1;
        found.next_attempt_at = nextAttemptAt;
        found.last_error = error;
        found.updated_at = now;
      }
      return this.getAutomationTrigger(triggerId);
    }
    await this.execute(
      `UPDATE automation_trigger SET status = 'pending_check', attempt_count = attempt_count + 1,
         next_attempt_at = :next_attempt_at::timestamptz, last_error_json = :error_json::jsonb, updated_at = :now::timestamptz
       WHERE trigger_id = :trigger_id AND status = 'pending_check'`,
      { trigger_id: triggerId, next_attempt_at: nextAttemptAt, error_json: error ? JSON.stringify(error) : null, now },
    );
    return this.getAutomationTrigger(triggerId);
  }

  async markAutomationTriggerQueued(
    triggerId: string,
    patch: { headSha: string; baseSha: string; dedupeKey: string; context?: AutomationTriggerContext },
    now = isoNow(),
  ) {
    const current = await this.getAutomationTrigger(triggerId);
    if (!current || current.status !== 'pending_check') return current;
    if (await this.hasActiveOrDispatchedDedupe(current.repo, current.pr_number, current.rule_id, patch.dedupeKey, triggerId)) {
      return this.markAutomationTriggerSkipped(triggerId, 'deduped', {
        headSha: patch.headSha,
        baseSha: patch.baseSha,
        dedupeKey: patch.dedupeKey,
        context: patch.context,
      }, now);
    }
    if (!this.isPg) {
      const found = this.mem!.triggers.find(t => t.trigger_id === triggerId && t.status === 'pending_check');
      if (found) {
        found.status = 'queued';
        found.head_sha = patch.headSha;
        found.base_sha = patch.baseSha;
        found.dedupe_key = patch.dedupeKey;
        found.skip_reason = null;
        found.last_error = null;
        if (patch.context) found.context = structuredClone(patch.context);
        found.next_attempt_at = now;
        found.updated_at = now;
      }
      return this.getAutomationTrigger(triggerId);
    }
    await this.execute(
      `UPDATE automation_trigger SET status = 'queued', head_sha = :head_sha, base_sha = :base_sha,
         dedupe_key = :dedupe_key, skip_reason = NULL, last_error_json = NULL,
         context_json = COALESCE(:context_json::jsonb, context_json), next_attempt_at = :now::timestamptz, updated_at = :now::timestamptz
       WHERE trigger_id = :trigger_id AND status = 'pending_check'`,
      {
        trigger_id: triggerId,
        head_sha: patch.headSha,
        base_sha: patch.baseSha,
        dedupe_key: patch.dedupeKey,
        context_json: patch.context ? JSON.stringify(patch.context) : null,
        now,
      },
    );
    return this.getAutomationTrigger(triggerId);
  }

  async markAutomationTriggerSkipped(
    triggerId: string,
    skipReason: string,
    patch: { headSha?: string | null; baseSha?: string | null; dedupeKey?: string | null; context?: AutomationTriggerContext } = {},
    now = isoNow(),
  ) {
    if (!this.isPg) {
      const found = this.mem!.triggers.find(t => t.trigger_id === triggerId && ['pending_check', 'queued', 'running'].includes(t.status));
      if (found) {
        found.status = 'skipped';
        found.skip_reason = skipReason;
        if (patch.headSha !== undefined && patch.headSha !== null) found.head_sha = patch.headSha;
        if (patch.baseSha !== undefined && patch.baseSha !== null) found.base_sha = patch.baseSha;
        if (patch.dedupeKey !== undefined && patch.dedupeKey !== null) found.dedupe_key = patch.dedupeKey;
        if (patch.context) found.context = structuredClone(patch.context);
        found.last_error = null;
        found.updated_at = now;
      }
      return this.getAutomationTrigger(triggerId);
    }
    await this.execute(
      `UPDATE automation_trigger SET status = 'skipped', skip_reason = :skip_reason,
         head_sha = COALESCE(:head_sha::text, head_sha), base_sha = COALESCE(:base_sha::text, base_sha),
         dedupe_key = COALESCE(:dedupe_key::text, dedupe_key),
         context_json = COALESCE(:context_json::jsonb, context_json),
         last_error_json = NULL, updated_at = :now::timestamptz
       WHERE trigger_id = :trigger_id AND status IN ('pending_check', 'queued', 'running')`,
      {
        trigger_id: triggerId,
        skip_reason: skipReason,
        head_sha: patch.headSha ?? null,
        base_sha: patch.baseSha ?? null,
        dedupe_key: patch.dedupeKey ?? null,
        context_json: patch.context ? JSON.stringify(patch.context) : null,
        now,
      },
    );
    return this.getAutomationTrigger(triggerId);
  }

  async markAutomationTriggerFailed(triggerId: string, error: SafeCommunicationError, now = isoNow()) {
    if (!this.isPg) {
      const found = this.mem!.triggers.find(t => t.trigger_id === triggerId && ['pending_check', 'queued', 'running'].includes(t.status));
      if (found) { found.status = 'failed'; found.last_error = error; found.updated_at = now; }
      return this.getAutomationTrigger(triggerId);
    }
    await this.execute(
      `UPDATE automation_trigger SET status = 'failed', last_error_json = :error_json::jsonb, updated_at = :now::timestamptz
       WHERE trigger_id = :trigger_id AND status IN ('pending_check', 'queued', 'running')`,
      { trigger_id: triggerId, error_json: JSON.stringify(error), now },
    );
    return this.getAutomationTrigger(triggerId);
  }

  async hasQueuedAutomationTriggers(repo: string, prNumber: number) {
    const repoNormalized = normalizeRepo(repo);
    if (!this.isPg) {
      return this.mem!.triggers.some(t => normalizeRepo(t.repo) === repoNormalized && t.pr_number === prNumber && t.status === 'queued');
    }
    const result = await this.execute(
      `SELECT 1 FROM automation_trigger WHERE lower(repo) = lower(:repo) AND pr_number = :pr_number AND status = 'queued' LIMIT 1`,
      { repo: repoNormalized, pr_number: prNumber },
    );
    return result.rows.length > 0;
  }

  async listQueuedAutomationTriggersForPr(repo: string, prNumber: number, limit = 50) {
    const repoNormalized = normalizeRepo(repo);
    if (!this.isPg) {
      return this.mem!.triggers
        .filter(t => normalizeRepo(t.repo) === repoNormalized && t.pr_number === prNumber && t.status === 'queued')
        .sort((a, b) => a.id - b.id)
        .slice(0, limit)
        .map(t => structuredClone(t));
    }
    const result = await this.execute(
      `SELECT * FROM automation_trigger
       WHERE lower(repo) = lower(:repo) AND pr_number = :pr_number AND status = 'queued'
       ORDER BY id ASC LIMIT :limit`,
      { repo: repoNormalized, pr_number: prNumber, limit },
    );
    return result.rows.map(toAutomationTrigger);
  }

  async listQueuedAutomationTriggerHeads(limit = 25) {
    if (!this.isPg) {
      const byPr = new Map<string, AutomationTriggerRecord>();
      for (const t of this.mem!.triggers) {
        if (t.status !== 'queued') continue;
        const key = `${normalizeRepo(t.repo)}\u0000${t.pr_number}`;
        const cur = byPr.get(key);
        if (!cur || t.id < cur.id) byPr.set(key, t);
      }
      return [...byPr.values()].sort((a, b) => a.id - b.id).slice(0, limit).map(t => structuredClone(t));
    }
    const result = await this.execute(
      `WITH heads AS (
         SELECT MIN(id) AS id FROM automation_trigger WHERE status = 'queued' GROUP BY lower(repo), pr_number
       )
       SELECT t.* FROM automation_trigger t JOIN heads h ON h.id = t.id
       ORDER BY t.id ASC LIMIT :limit`,
      { limit },
    );
    return result.rows.map(toAutomationTrigger);
  }

  async claimAutomationTriggerById(triggerId: string, now = isoNow()) {
    if (!this.isPg) {
      const found = this.mem!.triggers.find(t => t.trigger_id === triggerId && t.status === 'queued');
      if (!found) return undefined;
      found.status = 'running';
      found.updated_at = now;
      return structuredClone(found);
    }
    const client = await this.pool!.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        `WITH target AS (
           SELECT id FROM automation_trigger
           WHERE trigger_id = $1 AND status = 'queued'
           FOR UPDATE SKIP LOCKED
         )
         UPDATE automation_trigger AS t
         SET status = 'running', updated_at = $2::timestamptz
         FROM target
         WHERE t.id = target.id
         RETURNING t.*`,
        [triggerId, now],
      );
      await client.query('COMMIT');
      return res.rows[0] ? toAutomationTrigger(res.rows[0] as PgRow) : undefined;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async claimNextQueuedAutomationTrigger(repo: string, prNumber: number, now = isoNow()) {
    const repoNormalized = normalizeRepo(repo);
    if (!this.isPg) {
      const next = this.mem!.triggers
        .filter(t => normalizeRepo(t.repo) === repoNormalized && t.pr_number === prNumber && t.status === 'queued')
        .sort((a, b) => a.id - b.id)[0];
      if (!next) return undefined;
      next.status = 'running';
      next.updated_at = now;
      return structuredClone(next);
    }
    const client = await this.pool!.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        `WITH next_trigger AS (
           SELECT id
           FROM automation_trigger
           WHERE lower(repo) = lower($1)
             AND pr_number = $2
             AND status = 'queued'
           ORDER BY id ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         UPDATE automation_trigger AS t
         SET status = 'running',
             updated_at = $3::timestamptz
         FROM next_trigger
         WHERE t.id = next_trigger.id
         RETURNING t.*`,
        [repoNormalized, prNumber, now],
      );
      await client.query('COMMIT');
      return res.rows[0] ? toAutomationTrigger(res.rows[0] as PgRow) : undefined;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async markAutomationTriggerInterruptedIfRunning(triggerId: string, error: SafeCommunicationError, now = isoNow()) {
    if (!this.isPg) {
      const found = this.mem!.triggers.find(t => t.trigger_id === triggerId && t.status === 'running');
      if (!found) return undefined;
      found.status = 'failed';
      found.last_error = error;
      found.updated_at = now;
      return structuredClone(found);
    }
    const updated = await this.execute(
      `UPDATE automation_trigger SET status = 'failed', last_error_json = :error_json::jsonb, updated_at = :now::timestamptz
       WHERE trigger_id = :trigger_id AND status = 'running'`,
      { trigger_id: triggerId, error_json: JSON.stringify(error), now },
    );
    if (!updated.rowsAffected) return undefined;
    return this.getAutomationTrigger(triggerId);
  }

  async markAutomationTriggerDispatched(triggerId: string, runId: string, now = isoNow()) {
    if (!this.isPg) {
      const found = this.mem!.triggers.find(t => t.trigger_id === triggerId && (t.status === 'queued' || t.status === 'running'));
      if (found) {
        found.status = 'dispatched';
        found.run_id = runId;
        found.updated_at = now;
      }
      return this.getAutomationTrigger(triggerId);
    }
    await this.execute(
      `UPDATE automation_trigger SET status = 'dispatched', run_id = :run_id, updated_at = :now::timestamptz
       WHERE trigger_id = :trigger_id AND status IN ('queued', 'running')`,
      { trigger_id: triggerId, run_id: runId, now },
    );
    return this.getAutomationTrigger(triggerId);
  }

  async requeueAutomationTrigger(triggerId: string, now = isoNow()) {
    if (!this.isPg) {
      const found = this.mem!.triggers.find(t => t.trigger_id === triggerId && t.status === 'running');
      if (found) {
        found.status = 'queued';
        found.updated_at = now;
      }
      return this.getAutomationTrigger(triggerId);
    }
    await this.execute(
      `UPDATE automation_trigger SET status = 'queued', updated_at = :now::timestamptz
       WHERE trigger_id = :trigger_id AND status = 'running'`,
      { trigger_id: triggerId, now },
    );
    return this.getAutomationTrigger(triggerId);
  }

  async listAutomationTriggers(filters: {
    repo?: string;
    repositoryId?: string;
    ruleId?: string;
    status?: AutomationTriggerStatus;
    limit?: number;
  } = {}) {
    const limit = Math.max(1, Math.min(filters.limit ?? 50, 200));
    if (!this.isPg) {
      return this.mem!.triggers
        .filter(t => (!filters.repo || normalizeRepo(t.repo) === normalizeRepo(filters.repo))
          && (!filters.repositoryId || t.repository_id === filters.repositoryId)
          && (!filters.ruleId || t.rule_id === filters.ruleId)
          && (!filters.status || t.status === filters.status))
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id)
        .slice(0, limit)
        .map(t => structuredClone(t));
    }
    const where: string[] = [];
    const args: DbArgs = { limit };
    if (filters.repo) { where.push('lower(repo) = lower(:repo)'); args.repo = normalizeRepo(filters.repo); }
    if (filters.repositoryId) { where.push('repository_id = :repository_id'); args.repository_id = filters.repositoryId; }
    if (filters.ruleId) { where.push('rule_id = :rule_id'); args.rule_id = filters.ruleId; }
    if (filters.status) { where.push('status = :status'); args.status = filters.status; }
    const result = await this.execute(
      `SELECT * FROM automation_trigger ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY created_at DESC, id DESC LIMIT :limit`,
      args,
    );
    return result.rows.map(toAutomationTrigger);
  }
}

async function readJsonFile(path: string) {
  return JSON.parse(await readFile(path, 'utf8')) as Record<string, any>;
}

async function legacyOutboundFiles(runtimeHome: string, legacyHome?: string) {
  const rootDir = legacyRuntimePaths(runtimeHome, legacyHome).outbox;
  const files: { path: string; item: Record<string, any> }[] = [];
  let repoKeys: string[];
  try { repoKeys = await readdir(rootDir); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return files; throw error; }
  for (const repoKey of repoKeys) {
    let prs: string[];
    try { prs = await readdir(join(rootDir, repoKey)); } catch { continue; }
    for (const pr of prs) {
      if (!/^pr-\d+$/.test(pr)) continue;
      let names: string[];
      try { names = await readdir(join(rootDir, repoKey, pr)); } catch { continue; }
      for (const name of names.filter(value => /^\d+-[\w-]+\.json$/.test(value))) {
        const path = join(rootDir, repoKey, pr, name);
        files.push({ path, item: await readJsonFile(path) });
      }
    }
  }
  return files;
}

async function legacyInboundFiles(runtimeHome: string, legacyHome?: string) {
  const rootDir = legacyRuntimePaths(runtimeHome, legacyHome).inbound;
  const files: { path: string; record: Record<string, any> }[] = [];
  let repoKeys: string[];
  try { repoKeys = await readdir(rootDir); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return files; throw error; }
  for (const repoKey of repoKeys) {
    let prs: string[];
    try { prs = await readdir(join(rootDir, repoKey)); } catch { continue; }
    for (const pr of prs.filter(value => /^pr-\d+$/.test(value))) {
      let names: string[];
      try { names = await readdir(join(rootDir, repoKey, pr)); } catch { continue; }
      for (const name of names.filter(value => /^comment-\d+\.json$/.test(value))) {
        const path = join(rootDir, repoKey, pr, name);
        files.push({ path, record: await readJsonFile(path) });
      }
    }
  }
  return files;
}

async function importLegacyFiles(store: CommunicationStore, legacyHome?: string) {
  if (await store.getMeta('file_queue_import_v1')) return { outbound: 0, inbound: 0, skipped: true };
  const outbound = await legacyOutboundFiles(store.root, legacyHome);
  outbound.sort((a, b) => {
    const ak = `${String(a.item.repo ?? '')}\u0000${String(a.item.pr_number ?? '')}`;
    const bk = `${String(b.item.repo ?? '')}\u0000${String(b.item.pr_number ?? '')}`;
    return ak.localeCompare(bk) || Number(a.item.sequence ?? 0) - Number(b.item.sequence ?? 0);
  });
  for (const { item } of outbound) {
    if (!item.repo || !Number.isSafeInteger(item.pr_number) || !item.delivery_id || !item.semantic_key) continue;
    const purpose = String(item.purpose ?? 'legacy');
    const lifecycle = (item.lifecycle_status ?? (lifecycleRequired(purpose) ? 'pending' : 'finalized')) as OutboundLifecycleStatus;
    await store.enqueueOutbound({
      version: 1,
      delivery_id: String(item.delivery_id),
      semantic_key: String(item.semantic_key),
      repo: String(item.repo),
      pr_number: Number(item.pr_number),
      kind: item.kind === 'review' ? 'review' : 'comment',
      purpose,
      created_at: String(item.created_at ?? isoNow()),
      status: item.status as OutboundStatus ?? 'pending',
      payload: item.payload,
      marker: String(item.marker ?? ''),
      source: item.source ?? {},
      attempt_count: Number(item.attempt_count ?? 0),
      last_attempt_at: item.last_attempt_at ?? null,
      next_attempt_at: String(item.next_attempt_at ?? isoNow()),
      sending_until_at: item.sending_until_at ?? null,
      last_error: item.last_error ?? null,
      receipt: item.receipt ?? null,
      lifecycle_status: lifecycle,
      finalized_at: item.finalized_at ?? null,
      finalization_attempt_count: Number(item.finalization_attempt_count ?? 0),
      finalization_last_error: item.finalization_last_error ?? null,
      next_finalization_at: item.next_finalization_at ?? (lifecycle === 'pending' ? isoNow() : null),
    });
  }
  const inbound = await legacyInboundFiles(store.root, legacyHome);
  for (const { record } of inbound) {
    const reply = record.reply as HumanReply | undefined;
    if (!reply?.repo || !Number.isSafeInteger(reply.pr_number) || !Number.isSafeInteger(reply.comment_id)) continue;
    const knownStatuses: InboundStatus[] = ['pending_verification', 'verified', 'rejected', 'dispatched', 'retired'];
    const status = knownStatuses.includes(record.status) ? record.status : 'pending_verification';
    await store.insertInbound(
      String(record.delivery_id ?? `legacy-${reply.comment_id}`),
      reply,
      String(record.created_at ?? isoNow()),
      {
        status,
        attemptCount: Number(record.attempt_count ?? 0),
        nextAttemptAt: String(record.next_attempt_at ?? record.created_at ?? isoNow()),
        lastError: record.last_error ?? null,
        rejectedReason: record.rejected_reason,
        updatedAt: String(record.updated_at ?? record.created_at ?? isoNow()),
      },
    );
  }
  await store.setMeta('file_queue_import_v1', isoNow());
  return { outbound: outbound.length, inbound: inbound.length, skipped: false };
}

function shouldUseInMemoryPort(): boolean {
  return isTestRuntime() && !hasConfiguredDatabaseUrl();
}

export function openInMemoryCommunicationStore(root = '/in-memory'): CommunicationStore {
  return new CommunicationStore(root, { kind: 'memory', state: getOrCreateInMemoryCommState(root) });
}

export async function openCommunicationStore(
  root: string,
  legacyHome = process.env.PATCHPAW_LEGACY_HOME,
  connectionString?: string,
) {
  if (!connectionString && shouldUseInMemoryPort()) {
    const store = openInMemoryCommunicationStore(root);
    await importLegacyFiles(store, legacyHome);
    return store;
  }
  const pool = getSharedPgPool(connectionString);
  await ensurePgSchema(pool);
  const store = new CommunicationStore(root, { kind: 'pg', pool });
  await store.setMeta('schema_version', COMMUNICATION_SCHEMA_VERSION);
  await importLegacyFiles(store, legacyHome);
  return store;
}

export async function ensureCommunicationStore(root: string, connectionString?: string) {
  return openCommunicationStore(root, process.env.PATCHPAW_LEGACY_HOME, connectionString);
}

export async function closeCommunicationStore(store: CommunicationStore) {
  await store.close();
}
