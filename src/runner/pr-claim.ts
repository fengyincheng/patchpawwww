import { maxConcurrentReadsPerPr } from '../config/env.ts';
import { patchpawPaths } from '../config/paths.ts';
import type { ControlPlaneDb } from '../control-plane/db.ts';
import { FileLockBusyError } from '../platform/lock.ts';
import { awaitInFlightCloseRefusal, consumeRecentActiveCloseRefusal } from './close-refusal.ts';
import { closeCommunicationStore, openCommunicationStore } from './communication-store.ts';
import type { AutomationTriggerRecord } from './communication-types.ts';
import type { HumanReply } from './human-reply.ts';
import { createRunState } from './phases.ts';
import { acquirePrLock, inspectPrLock, withPrStateLock, type PrLockMode } from './pr-lock.ts';
import { inspectRunnablePrWork } from './runnable.ts';
import {
  deadActiveRuns,
  liveActiveRuns,
  projectTopLevelActiveFields,
  readPerRunState,
  readState,
  updatePrState,
  writePerRunState,
  type ActiveRunLease,
  type RunState,
} from './state.ts';

export type PrExecutionClaimResult =
  | { kind: 'nothing_to_run' }
  | { kind: 'already_running' }
  | { kind: 'close_refused_active_worker' }
  | {
      kind: 'claimed';
      lockMode: PrLockMode;
      releaseLock: () => Promise<void>;
      claimedComment?: HumanReply;
      claimedTrigger?: AutomationTriggerRecord;
      baselineHandledIds: number[];
      priorState: RunState | null;
    };

export async function reconcileDeadActiveRuns(root: string, path: string): Promise<void> {
  const snapshot = await readState(path);
  if (!snapshot?.active_runs?.length || deadActiveRuns(snapshot).length === 0) return;

  const removedDead = await updatePrState(path, current => {
    if (!current?.active_runs?.length) return { next: null, result: [] as ActiveRunLease[] };
    const dead = deadActiveRuns(current);
    if (dead.length === 0) return { next: null, result: [] as ActiveRunLease[] };
    const live = liveActiveRuns(current);
    const next: RunState = {
      ...current,
      active_runs: live,
    };
    if (live.length === 0 && next.active_stop) {
      next.handled_comment_ids = [...new Set([...(next.handled_comment_ids ?? []), next.active_stop.comment_id])];
      next.active_stop = undefined;
    }
    projectTopLevelActiveFields(next);
    return { next, result: dead };
  });

  if (removedDead.length === 0) return;
  const runsRoot = patchpawPaths(root).runs;
  const needsCommStore = removedDead.some(dead => Boolean(dead.trigger_id));
  const store = needsCommStore ? await openCommunicationStore(root) : undefined;
  try {
    for (const dead of removedDead) {
      const perRun = await readPerRunState(runsRoot, dead.run_id).catch(() => null);
      if (perRun && perRun.active) {
        await writePerRunState(runsRoot, {
          ...perRun,
          active: false,
          updated_at: new Date().toISOString(),
        }).catch(() => {});
      }
      if (dead.trigger_id && store) {
        await store.markAutomationTriggerInterruptedIfRunning(dead.trigger_id, {
          status: null,
          code: 'worker_interrupted',
          name: 'WorkerInterrupted',
          category: 'internal',
          classification: 'permanent',
          message: `Worker PID ${dead.pid} terminated before completing trigger`,
          retry_after_ms: null,
        }).catch(() => {});
      }
    }
  } finally {
    if (store) await closeCommunicationStore(store);
  }
}

export async function claimPrExecution(input: {
  root: string;
  repo: string;
  prNumber: number;
  path: string;
  runId: string;
  controlPlaneDb?: ControlPlaneDb;
  botLogin?: string;
  appSlug?: string;
  nonblock?: boolean;
  refuseClose: (comment: HumanReply) => Promise<void>;
}): Promise<PrExecutionClaimResult> {
  const { root, repo, prNumber, path, runId } = input;
  await reconcileDeadActiveRuns(root, path);

  const runsRoot = patchpawPaths(root).runs;
  const maxShared = maxConcurrentReadsPerPr();

  for (let attempt = 0; attempt < 16; attempt++) {
    const work = await inspectRunnablePrWork(root, repo, prNumber, {
      controlPlaneDb: input.controlPlaneDb,
      botLogin: input.botLogin,
      appSlug: input.appSlug,
    });
    if (!work.hasWork || !work.headMode) {
      const lock = await inspectPrLock(path);
      if (lock.sharedOwners.length > 0 || lock.exclusiveOwners.length > 0) {
        await awaitInFlightCloseRefusal(path);
        const currentState = await readState(path);
        if (consumeRecentActiveCloseRefusal(path, currentState)) {
          return { kind: 'close_refused_active_worker' };
        }
      }
      return { kind: 'nothing_to_run' };
    }

    if (work.headMode === 'stop') {
      const lock = await inspectPrLock(path);
      if (lock.sharedOwners.length > 0 || lock.exclusiveOwners.length > 0) {
        return { kind: 'already_running' };
      }
    }

    if (work.headMode === 'close') {
      const lock = await inspectPrLock(path);
      if (lock.sharedOwners.length > 0 || lock.exclusiveOwners.length > 0) {
        const closeComment = work.items[0]?.comment;
        if (closeComment) await input.refuseClose(closeComment);
        return { kind: 'close_refused_active_worker' };
      }
    }

    if (work.headMode === 'exclusive' && work.items.every(item => item.kind === 'entry_lifecycle')) {
      const lock = await inspectPrLock(path);
      if (lock.sharedOwners.length > 0 || lock.exclusiveOwners.length > 0) {
        const currentState = await readState(path);
        if (currentState?.pending_close_refusal) {
          await awaitInFlightCloseRefusal(path, currentState.pending_close_refusal.comment_id);
          consumeRecentActiveCloseRefusal(path, currentState);
          return { kind: 'close_refused_active_worker' };
        }
      }
    }

    const desiredMode: PrLockMode = work.headMode === 'read' ? 'shared' : 'exclusive';
    let releaseLock: () => Promise<void>;
    try {
      releaseLock = await acquirePrLock(path, desiredMode, {
        nonblock: input.nonblock ?? false,
        maxShared,
      });
    } catch (error) {
      if (error instanceof FileLockBusyError) return { kind: 'already_running' };
      throw error;
    }

    try {
      await reconcileDeadActiveRuns(root, path);

      if (desiredMode === 'exclusive') {
        const priorState = await readState(path);
        return {
          kind: 'claimed',
          lockMode: 'exclusive',
          releaseLock,
          baselineHandledIds: [...(priorState?.handled_comment_ids ?? [])],
          priorState,
        };
      }

      const sharedAttempt = await withPrStateLock(path, async (): Promise<
        | { kind: 'retry' }
        | { kind: 'empty' }
        | {
            kind: 'ok';
            claimedComment?: HumanReply;
            claimedTrigger?: AutomationTriggerRecord;
            baselineHandledIds: number[];
            priorState: RunState | null;
          }
      > => {
        const fresh = await inspectRunnablePrWork(root, repo, prNumber, {
          controlPlaneDb: input.controlPlaneDb,
          botLogin: input.botLogin,
          appSlug: input.appSlug,
        });
        if (!fresh.hasWork || !fresh.headMode) return { kind: 'empty' };
        if (fresh.headMode !== 'read') return { kind: 'retry' };

        const target = fresh.items[0]!;
        const priorState = await readState(path);
        const baselineHandledIds = [...(priorState?.handled_comment_ids ?? [])];
        const nowIso = new Date().toISOString();

        if (target.kind === 'comment' && target.comment) {
          const lease: ActiveRunLease = {
            run_id: runId,
            pid: process.pid,
            mode: 'read',
            task: target.task ?? 'conversation',
            phase: 'inspect',
            started_at: nowIso,
            comment_id: target.comment.comment_id,
          };
          const base: RunState = priorState ?? createRunState({
            repo,
            pr_number: prNumber,
            run_id: runId,
            current_head_sha: '',
            repair_attempts: 0,
            last_patchpaw_commit: null,
            active: true,
            pid: process.pid,
          }, 'inspect');
          const { closed_at: _closedAt, ...restBase } = base;
          const next: RunState = {
            ...restBase,
            handled_comment_ids: [...new Set([...baselineHandledIds, target.comment.comment_id])],
            active_runs: [...liveActiveRuns(base), lease],
          };
          projectTopLevelActiveFields(next);
          const { writeState } = await import('./state.ts');
          await writeState(path, next);
          await writePerRunState(runsRoot, {
            repo,
            pr_number: prNumber,
            run_id: runId,
            mode: 'read',
            task: lease.task,
            current_head_sha: next.current_head_sha,
            phase: 'inspect',
            waiting_for_ci: false,
            active: true,
            pid: process.pid,
            updated_at: nowIso,
          });
          return {
            kind: 'ok',
            claimedComment: target.comment,
            baselineHandledIds,
            priorState,
          };
        }

        if (target.kind === 'automation_trigger' && target.trigger) {
          const store = await openCommunicationStore(root);
          let claimedTrigger: AutomationTriggerRecord | undefined;
          try {
            claimedTrigger = await store.claimAutomationTriggerById(target.trigger.trigger_id);
          } finally {
            await closeCommunicationStore(store);
          }
          if (!claimedTrigger) return { kind: 'retry' };

          const lease: ActiveRunLease = {
            run_id: runId,
            pid: process.pid,
            mode: 'read',
            task: target.task ?? 'custom',
            phase: 'inspect',
            started_at: nowIso,
            trigger_id: claimedTrigger.trigger_id,
          };
          const base: RunState = priorState ?? createRunState({
            repo,
            pr_number: prNumber,
            run_id: runId,
            current_head_sha: '',
            repair_attempts: 0,
            last_patchpaw_commit: null,
            active: true,
            pid: process.pid,
          }, 'inspect');
          const { closed_at: _closedAt, ...restBase } = base;
          const next: RunState = {
            ...restBase,
            active_runs: [...liveActiveRuns(base), lease],
          };
          projectTopLevelActiveFields(next);
          const { writeState } = await import('./state.ts');
          await writeState(path, next);
          await writePerRunState(runsRoot, {
            repo,
            pr_number: prNumber,
            run_id: runId,
            mode: 'read',
            task: lease.task,
            current_head_sha: next.current_head_sha,
            phase: 'inspect',
            waiting_for_ci: false,
            active: true,
            pid: process.pid,
            updated_at: nowIso,
          });
          return {
            kind: 'ok',
            claimedTrigger,
            baselineHandledIds,
            priorState,
          };
        }

        return { kind: 'retry' };
      });

      if (sharedAttempt.kind === 'empty') {
        await releaseLock();
        return { kind: 'nothing_to_run' };
      }
      if (sharedAttempt.kind === 'retry') {
        await releaseLock();
        continue;
      }

      return {
        kind: 'claimed',
        lockMode: 'shared',
        releaseLock,
        claimedComment: sharedAttempt.claimedComment,
        claimedTrigger: sharedAttempt.claimedTrigger,
        baselineHandledIds: sharedAttempt.baselineHandledIds,
        priorState: sharedAttempt.priorState,
      };
    } catch (error) {
      await releaseLock().catch(() => {});
      throw error;
    }
  }

  return { kind: 'already_running' };
}
