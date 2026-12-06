import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hasHumanReplies, readHumanReplies } from './human-feedback.ts';
import { parsePRIntent, parsePRTask } from './command.ts';
import { liveActiveRuns, readState, statePath, type RunState } from './state.ts';
import { patchpawPaths } from '../config/paths.ts';
import { readUnfinishedConflictApproval } from './conflict-approval.ts';
import { readUnfinishedApprovalPlanClaim } from './approval-plans.ts';
import { readPaused, type PausedWorkspace } from './resume.ts';
import { needsReviewRecovery, readArtifact } from './review-lifecycle.ts';
import { closeCommunicationStore, communicationDbPath, openCommunicationStore } from './communication-store.ts';
import type { AutomationTriggerRecord } from './communication-types.ts';
import type { HumanReply } from './human-reply.ts';
import { getCommand, getRepositoryByName, getRepositoryByStorageKey, openPreparedControlPlaneDb } from '../control-plane/index.ts';
import type { ControlPlaneDb } from '../control-plane/db.ts';

async function json(path: string) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

function isApprovalComment(body: string) {
  return /^\s*@[^\s]+\s+\/(?:approval|approve)(?=$|\s)/i.test(body);
}

function inferMentionBot(body: string) {
  const match = /^\s*@([^\s]+)\s+\//m.exec(body);
  return match?.[1]?.replace(/\[bot\]$/i, '');
}

export async function hasQueuedAutomationTriggersForPr(root: string, repo: string, number: number) {
  if (!existsSync(communicationDbPath(root))) return false;
  const store = await openCommunicationStore(root);
  try {
    return await store.hasQueuedAutomationTriggers(repo, number);
  } finally {
    await closeCommunicationStore(store);
  }
}

export async function listQueuedAutomationTriggersForPr(root: string, repo: string, number: number, limit = 50): Promise<AutomationTriggerRecord[]> {
  if (!existsSync(communicationDbPath(root))) return [];
  const store = await openCommunicationStore(root);
  try {
    return await store.listQueuedAutomationTriggersForPr(repo, number, limit);
  } finally {
    await closeCommunicationStore(store);
  }
}

export type RunnableItemKind =
  | 'entry_lifecycle'
  | 'approval_recovery'
  | 'comment'
  | 'automation_trigger';

export type RunnableLockMode = 'read' | 'exclusive' | 'stop' | 'close';

export interface RunnableWorkItem {
  kind: RunnableItemKind;
  lockMode: RunnableLockMode;
  comment?: HumanReply;
  trigger?: AutomationTriggerRecord;
  commandPermission?: 'read_only' | 'read_write' | 'read_write_approval';
  task?: string;
}

export interface RunnableWorkSummary {
  items: RunnableWorkItem[];
  hasWork: boolean;
  headMode: RunnableLockMode | null;
  leadingReadCount: number;
}

function isBlockingPausedStatus(status: PausedWorkspace['status']) {
  return ['budget_exhausted', 'needs_human', 'stopped', 'publication_pending', 'awaiting_approval', 'claimed', 'repairing'].includes(status);
}

function isResumableOrBlockingForRead(retained: PausedWorkspace | null, task: string) {
  if (!retained) return false;
  if (['budget_exhausted', 'needs_human', 'stopped'].includes(retained.status)) return true;
  if (isBlockingPausedStatus(retained.status) && retained.task === task) return true;
  return false;
}

async function openOptionalControlPlane(root: string, provided?: ControlPlaneDb): Promise<{ db?: ControlPlaneDb; owns: boolean }> {
  if (provided) return { db: provided, owns: false };
  const dbPath = patchpawPaths(root).controlPlaneDb;
  if (!existsSync(dbPath)) return { db: undefined, owns: false };
  try {
    return { db: await openPreparedControlPlaneDb(root), owns: true };
  } catch {
    return { db: undefined, owns: false };
  }
}

async function hasExclusiveEntryLifecycleWork(root: string, path: string, state: RunState | null): Promise<boolean> {
  if (!state) return false;
  if (state.completion_notice_status === 'pending' || state.pending_close_refusal) return true;
  const journal = await json(`${path}.close.json`);
  if (journal?.status === 'closing') return true;
  if (state.run_id) {
    const runDir = join(patchpawPaths(root).runs, state.run_id);
    if (await needsReviewRecovery(state, runDir)) return true;
    const notice = await json(join(runDir, 'run-notice.json'));
    const notification = await json(join(runDir, 'notification.json'));
    if (notice && notification?.status !== 'published') return true;
  }
  return false;
}

/**
 * Inspect ordered runnable work on a PR and classify each item as `read`,
 * `exclusive`, `stop`, or `close` without mutating queues or state.
 */
export async function inspectRunnablePrWork(
  root: string,
  repo: string,
  number: number,
  options: { controlPlaneDb?: ControlPlaneDb; botLogin?: string; appSlug?: string } = {},
): Promise<RunnableWorkSummary> {
  const path = statePath(patchpawPaths(root).state, repo, number);
  const state = await readState(path);
  const items: RunnableWorkItem[] = [];

  if (await hasExclusiveEntryLifecycleWork(root, path, state)) {
    items.push({ kind: 'entry_lifecycle', lockMode: 'exclusive' });
  }
  if (await readUnfinishedConflictApproval(path) || await readUnfinishedApprovalPlanClaim(path)) {
    items.push({ kind: 'approval_recovery', lockMode: 'exclusive' });
  }

  const retired = state?.closed_through_comment_id ?? 0;
  const handled = new Set(state?.handled_comment_ids ?? []);
  const claimedInFlight = new Set(
    liveActiveRuns(state)
      .map(run => run.comment_id)
      .filter((id): id is number => typeof id === 'number'),
  );
  const replies = (await readHumanReplies(path)).filter(
    reply => reply.comment_id > retired && !handled.has(reply.comment_id) && !claimedInFlight.has(reply.comment_id),
  );
  const triggers = await listQueuedAutomationTriggersForPr(root, repo, number, 50);

  if (replies.length > 0 || triggers.length > 0) {
    const retained = await readPaused(path);
    const opened = await openOptionalControlPlane(root, options.controlPlaneDb);
    try {
      const db = opened.db;
      const repository = db
        ? (repo.startsWith('gitlab:')
          ? await getRepositoryByStorageKey(db, repo).catch(() => undefined)
          : await getRepositoryByName(db, repo).catch(() => undefined))
        : undefined;

      for (const reply of replies) {
        const botSlug = options.appSlug ?? options.botLogin?.replace(/\[bot\]$/i, '') ?? inferMentionBot(reply.body) ?? '';
        const staticTask = botSlug ? parsePRTask(reply.body, botSlug) : 'conversation';
        if (staticTask === 'close') {
          items.push({ kind: 'comment', lockMode: 'close', comment: reply, task: 'close' });
          continue;
        }
        if (staticTask === 'stop') {
          items.push({ kind: 'comment', lockMode: 'stop', comment: reply, task: 'stop' });
          continue;
        }
        if (isApprovalComment(reply.body)) {
          items.push({ kind: 'comment', lockMode: 'exclusive', comment: reply, task: 'approval' });
          continue;
        }
        if (!db || !repository || !botSlug) {
          // If the repository is not bootstrapped yet, bootstrap safely under exclusive lock.
          items.push({ kind: 'comment', lockMode: 'exclusive', comment: reply });
          continue;
        }
        const intent = await parsePRIntent(db, repository.id, reply.body, botSlug);
        if (intent.kind === 'control') {
          const lockMode: RunnableLockMode = intent.control === 'close' ? 'close' : intent.control === 'stop' ? 'stop' : 'exclusive';
          items.push({ kind: 'comment', lockMode, comment: reply, task: intent.control });
          continue;
        }
        if (intent.kind === 'command') {
          const canRead = intent.permission === 'read_only' && !isResumableOrBlockingForRead(retained, intent.executionType);
          items.push({
            kind: 'comment',
            lockMode: canRead ? 'read' : 'exclusive',
            comment: reply,
            commandPermission: intent.permission,
            task: intent.executionType,
          });
          continue;
        }
        // Conversation without retained/paused discussion workspace is read-only.
        const retainedForDiscussion = retained && isBlockingPausedStatus(retained.status);
        items.push({
          kind: 'comment',
          lockMode: retainedForDiscussion ? 'exclusive' : 'read',
          comment: reply,
          commandPermission: 'read_only',
          task: 'conversation',
        });
      }

      for (const trigger of triggers) {
        if (!db) {
          items.push({ kind: 'automation_trigger', lockMode: 'exclusive', trigger });
          continue;
        }
        const command = await getCommand(db, trigger.command_id);
        if (!command || !command.enabled) {
          // Disabled/missing command settles cleanly in exclusive or read mode; exclusive avoids churn.
          items.push({ kind: 'automation_trigger', lockMode: 'exclusive', trigger });
          continue;
        }
        const canRead = command.permission === 'read_only' && !isResumableOrBlockingForRead(retained, command.executionType);
        items.push({
          kind: 'automation_trigger',
          lockMode: canRead ? 'read' : 'exclusive',
          trigger,
          commandPermission: command.permission,
          task: command.executionType,
        });
      }
    } finally {
      if (opened.owns) opened.db?.close();
    }
  }

  let leadingReadCount = 0;
  for (const item of items) {
    if (item.lockMode === 'read') leadingReadCount++;
    else break;
  }

  return {
    items,
    hasWork: items.length > 0,
    headMode: items[0]?.lockMode ?? null,
    leadingReadCount,
  };
}

// One wake predicate for PR-local mechanical work. Pure outbound retries are
// handled by the outbox scheduler, while this predicate lets legacy review,
// notice, close recovery, and queued automation triggers run without requiring
// another human comment.
export async function hasRunnableWork(root: string, repo: string, number: number) {
  const path = statePath(patchpawPaths(root).state, repo, number);
  if (await hasHumanReplies(path)) return true;
  if (await hasQueuedAutomationTriggersForPr(root, repo, number)) return true;
  const state = await readState(path);
  if (!state) return false;
  // An approval claim/repair is durable work even after the source comment has been
  // marked handled. This lets a webhook redelivery or a later human entry wake the
  // mechanical recovery path without consuming the approval a second time.
  if (await readUnfinishedConflictApproval(path)) return true;
  if (await readUnfinishedApprovalPlanClaim(path)) return true;
  if (state.completion_notice_status === 'pending' || state.pending_close_refusal) return true;
  const journal = await json(`${path}.close.json`);
  if (journal?.status === 'closing') return true;
  const runDir = join(patchpawPaths(root).runs, state.run_id);
  const review = await json(join(runDir, 'review.json'));
  const publication = await json(join(runDir, 'review-publication.json'));
  if (review && !publication && ['review_ready', 'review_publishing'].includes(state.phase)) return true;
  const notice = await json(join(runDir, 'run-notice.json'));
  const notification = await json(join(runDir, 'notification.json'));
  return !!notice && notification?.status !== 'published';
}
