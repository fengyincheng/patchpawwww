import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isProcessAlive } from '../platform/process.ts';
import { safeStorageDirectory } from '../scm/identity.ts';
import { isRunPhase, parseRunPhase, type RunPhase } from './phases.ts';
import { tryAcquirePrLock, withPrStateLock } from './pr-lock.ts';

export interface ActiveRunLease {
  run_id: string;
  pid: number;
  mode: 'read' | 'write';
  task: string;
  phase: RunPhase;
  started_at: string;
  comment_id?: number;
  trigger_id?: string;
  execution_id?: number;
  waiting_for_ci?: boolean;
}

export interface StopBroadcast {
  comment_id: number;
  author?: string;
  requested_at: string;
}

export interface PerRunState {
  repo: string;
  pr_number: number;
  run_id: string;
  mode: 'read' | 'write';
  task: string;
  current_head_sha: string;
  phase: RunPhase;
  waiting_for_ci: boolean;
  active: boolean;
  pid: number;
  execution_id?: number;
  updated_at: string;
}

export interface RunState {
  repo: string; pr_number: number; run_id: string; current_head_sha: string;
  phase: RunPhase; repair_attempts: number; last_patchpaw_commit: string | null; last_patchpaw_task?: string | null; waiting_for_ci: boolean;
  active: boolean; pid: number;
  handled_comment_ids?: number[];
  execution_id?: number;
  active_runs?: ActiveRunLease[];
  active_stop?: StopBroadcast;
  // `closed_at` is tombstone-only: it records that this local generation ended. It is not carried
  // into a fresh generation. `closed_through_comment_id` is a durable cross-generation high-water
  // mark: comments retired by /close can never execute again even if SCM redelivers them later.
  closed_at?: string;
  closed_through_comment_id?: number;
  close_start_notice_id?: number;
  close_comment_id?: number;
  close_mentions?: string[];
  completion_notice_id?: number;
  completion_notice_status?: 'pending' | 'published' | 'failed';
  // Durable outbox for an active-task /close refusal whose notice could not be published yet.
  // The comment itself is retired immediately in handled_comment_ids; only the notice retries.
  pending_close_refusal?: { comment_id: number; author?: string };
  // The latest Conflict Proposal is an index into immutable proposal versions. The proposal
  // files and communication outbox remain the evidence sources; this pointer is never enough
  // to reconstruct a proposal by itself.
  conflict_proposal?: {
    proposal_id: string; proposal_revision: number; proposal_hash: string;
    status: 'draft' | 'publication_pending' | 'published' | 'superseded' | 'stale';
    run_id: string; execution_id: string; workspace_path: string;
    pr_head_sha: string; pr_head_ref?: string; pr_head_repo?: string; current_base_tip_sha: string; base_ref: string;
    workspace_evidence_sha256: string; command_snapshot_id: string; command_snapshot_sha256: string;
    publication_delivery_id?: string; publication_remote_id?: number; publication_remote_url?: string; published_at?: string;
  };
  // The generic approval Plan is an immutable, versioned read-only result plus
  // a mutable lifecycle pointer. The files under the run directory remain the
  // evidence source; this projection only locates the current revision.
  approval_plan?: {
    plan_id: string; plan_revision: number; body_sha256: string;
    status: 'draft' | 'publication_pending' | 'published' | 'approved' | 'stale' | 'superseded';
    run_id: string; execution_id: number; workspace_path: string;
    pr_head_sha: string; pr_head_ref: string; pr_head_repo: string;
    current_base_tip_sha: string; base_ref: string; workspace_evidence_sha256: string;
    command_snapshot_id: string; command_snapshot_sha256: string;
    publication_delivery_id?: string; publication_remote_id?: number; publication_remote_url?: string; published_at?: string;
  };
}
export function statePath(root: string, repo: string, number: number) {
  const directory = repo.startsWith('gitlab:') ? safeStorageDirectory(repo) : repo.replace('/', '__');
  return join(root, directory, `pr-${number}.json`);
}
export function perRunStatePath(runsRoot: string, runId: string) {
  return join(runsRoot, runId, 'run-state.json');
}
export async function readPerRunState(runsRoot: string, runId: string): Promise<PerRunState | null> {
  try {
    const raw: unknown = JSON.parse(await readFile(perRunStatePath(runsRoot, runId), 'utf8'));
    if (!isRecord(raw)) return null;
    const normalized: Record<string, unknown> = { ...raw, phase: parseRunPhase(raw.phase) };
    if (typeof normalized.repo !== 'string' || !Number.isSafeInteger(normalized.pr_number)
      || typeof normalized.run_id !== 'string' || typeof normalized.active !== 'boolean'
      || !Number.isSafeInteger(normalized.pid)) return null;
    return normalized as unknown as PerRunState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
export async function writePerRunState(runsRoot: string, state: PerRunState) {
  const path = perRunStatePath(runsRoot, state.run_id);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(state) + '\n');
  await rename(temporary, path);
}
export async function readState(path: string): Promise<RunState | null> {
  try {
    const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!isRecord(raw)) throw new Error(`Run state at ${path} is not an object`);
    const normalized = { ...raw, phase: parseRunPhase(raw.phase) };
    if (!isRunState(normalized)) throw new Error(`Run state at ${path} has invalid required fields`);
    return normalized;
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRunState(value: unknown): value is RunState {
  if (!isRecord(value)) return false;
  return typeof value.repo === 'string'
    && Number.isSafeInteger(value.pr_number)
    && typeof value.run_id === 'string'
    && typeof value.current_head_sha === 'string'
    && isRunPhase(value.phase)
    && Number.isSafeInteger(value.repair_attempts)
    && (typeof value.last_patchpaw_commit === 'string' || value.last_patchpaw_commit === null)
    && typeof value.waiting_for_ci === 'boolean'
    && typeof value.active === 'boolean'
    && Number.isSafeInteger(value.pid);
}
export async function writeState(path: string, state: RunState) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(state) + '\n'); await rename(temporary, path);
}

export function liveActiveRuns(state: RunState | null): ActiveRunLease[] {
  if (!state?.active_runs?.length) return [];
  return state.active_runs.filter(run => pidAlive(run.pid));
}

export function deadActiveRuns(state: RunState | null): ActiveRunLease[] {
  if (!state?.active_runs?.length) return [];
  return state.active_runs.filter(run => !pidAlive(run.pid));
}

export function hasLiveWorkers(state: RunState | null): boolean {
  if (!state) return false;
  if (state.active_runs && state.active_runs.length > 0) {
    return state.active_runs.some(run => pidAlive(run.pid));
  }
  return Boolean(state.active && pidAlive(state.pid));
}

export function workerStatus(state: RunState | null): 'idle' | 'running' | 'interrupted' {
  if (!state) return 'idle';
  if (state.active_runs && state.active_runs.length > 0) {
    if (state.active_runs.some(run => pidAlive(run.pid))) return 'running';
    return state.active ? 'interrupted' : 'idle';
  }
  if (!state.active) return 'idle';
  return pidAlive(state.pid) ? 'running' : 'interrupted';
}

export function runWorkerStatus(
  state: RunState | null,
  runId: string,
  perRun?: PerRunState | null,
): 'idle' | 'running' | 'interrupted' {
  const lease = state?.active_runs?.find(run => run.run_id === runId);
  if (lease) return pidAlive(lease.pid) ? 'running' : 'interrupted';
  if (perRun) {
    if (!perRun.active) return 'idle';
    return pidAlive(perRun.pid) ? 'running' : 'interrupted';
  }
  if (state?.run_id === runId) return workerStatus(state);
  return 'idle';
}

export function pidAlive(pid: number): boolean {
  return isProcessAlive(pid);
}

/**
 * Atomically read, transform, and write `pr-<number>.json` under the short PR
 * state mutex so concurrent readers never lose updates to `handled_comment_ids`,
 * `active_runs`, `active_stop`, or PR-level durable pointers.
 */
export async function updatePrState<T>(
  path: string,
  mutator: (current: RunState | null) => Promise<{ next: RunState | null; result: T }> | { next: RunState | null; result: T },
): Promise<T> {
  return withPrStateLock(path, async () => {
    const current = await readState(path);
    const { next, result } = await mutator(current);
    if (next) await writeState(path, next);
    return result;
  });
}

export function projectTopLevelActiveFields(state: RunState, fallback?: { runId?: string; phase?: RunPhase; pid?: number; waitingForCi?: boolean }): RunState {
  const live = liveActiveRuns(state);
  if (live.length > 0) {
    const lead = live[live.length - 1];
    state.active = true;
    state.pid = lead.pid;
    state.run_id = lead.run_id;
    state.phase = lead.phase;
    state.waiting_for_ci = Boolean(lead.waiting_for_ci ?? (lead.phase === 'ci'));
    if (lead.execution_id !== undefined) state.execution_id = lead.execution_id;
    return state;
  }
  state.active = false;
  if (fallback?.runId) state.run_id = fallback.runId;
  if (fallback?.phase) state.phase = fallback.phase;
  if (fallback?.pid !== undefined) state.pid = fallback.pid;
  state.waiting_for_ci = fallback?.waitingForCi ?? (state.phase === 'ci');
  return state;
}

export async function claimRun(path: string) {
  await mkdir(dirname(path), { recursive: true });
  const releaseLock = await tryAcquirePrLock(path, 'exclusive');
  if (!releaseLock) return null;
  const lock = `${path}.lock`;
  try {
    // Respect a still-running worker from the previous PID-file implementation.
    let previous: string | null = null;
    try { previous = await readFile(lock, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (previous !== null && pidAlive(Number(previous))) { await releaseLock(); return null; }
    await writeFile(lock, String(process.pid));
  } catch (error) { await releaseLock(); throw error; }
  let released = false;
  return async () => {
    if (released) return; released = true;
    try {
      // Do not remove a marker written by a newer owner if cleanup is delayed.
      const owner = await readFile(lock, 'utf8').catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      });
      if (owner?.trim() === String(process.pid)) await unlink(lock).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      });
    } finally { await releaseLock(); }
  };
}
export async function savePending(path: string, headSha: string) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.pending.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify({ head_sha: headSha }));
  await rename(temporary, `${path}.pending.json`);
}
export async function takePending(path: string): Promise<string | null> {
  const claimed = `${path}.claimed.${randomUUID()}.json`;
  try {
    await rename(`${path}.pending.json`, claimed);
    const value = JSON.parse(await readFile(claimed, 'utf8'));
    await unlink(claimed); return value.head_sha;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
