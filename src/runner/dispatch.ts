import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { maxConcurrentReadsPerPr } from '../config/env.ts';
import type { HumanReply } from '../github/comments.ts';
import { withRuntimeLock } from '../migration/runtime-lock.ts';
import { patchpawPaths } from '../config/paths.ts';
import { isProcessAlive } from '../platform/process.ts';
import type { AutomationTriggerRecord } from './communication-types.ts';
import { saveHumanReply } from './human-feedback.ts';
import { inspectPrLock } from './pr-lock.ts';
import { inspectRunnablePrWork } from './runnable.ts';
import { statePath } from './state.ts';

interface BootingWorker {
  pid: number;
  mode: 'read' | 'exclusive';
}

const bootingWorkersByPr = new Map<string, Set<BootingWorker>>();

function prKey(runtimeHome: string, repo: string, number: number) {
  return `${runtimeHome}\u0000${repo.toLowerCase()}\u0000${number}`;
}

function getBootingWorkers(key: string): Set<BootingWorker> {
  let set = bootingWorkersByPr.get(key);
  if (!set) return new Set();
  for (const entry of set) {
    if (!isProcessAlive(entry.pid)) set.delete(entry);
  }
  if (set.size === 0) bootingWorkersByPr.delete(key);
  return set;
}

export function workerEnvironment(runtimeHome: string, environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...environment, PATCHPAW_HOME: runtimeHome };
}

function startWorker(sourceRoot: string, runtimeHome: string, repo: string, number: number, mode: 'read' | 'exclusive') {
  const child = spawn(process.execPath, ['--import', 'tsx', join(sourceRoot, 'scripts/run-pr.ts'), repo, String(number)],
    { cwd: sourceRoot, env: workerEnvironment(runtimeHome), detached: true, stdio: 'ignore' });
  if (child.pid) {
    const key = prKey(runtimeHome, repo, number);
    let set = bootingWorkersByPr.get(key);
    if (!set) {
      set = new Set();
      bootingWorkersByPr.set(key, set);
    }
    const entry: BootingWorker = { pid: child.pid, mode };
    set.add(entry);
    const cleanup = () => {
      const current = bootingWorkersByPr.get(key);
      if (!current) return;
      current.delete(entry);
      if (current.size === 0) bootingWorkersByPr.delete(key);
    };
    child.once('exit', cleanup);
    child.once('error', cleanup);
  }
  child.unref();
}

export interface DispatchOptions {
  botLogin?: string;
  appSlug?: string;
  reserveLocalSlot?: boolean;
}

export async function dispatchPullRequestWork(
  runtimeHome: string,
  repo: string,
  prNumber: number,
  sourceRoot = process.cwd(),
  options: DispatchOptions = {},
): Promise<number> {
  return withRuntimeLock(runtimeHome, 'shared', false, async () => {
    const path = statePath(patchpawPaths(runtimeHome).state, repo, prNumber);
    const lock = await inspectPrLock(path);
    const booting = getBootingWorkers(prKey(runtimeHome, repo, prNumber));
    const bootingExclusive = [...booting].some(entry => entry.mode === 'exclusive');
    const bootingReads = [...booting].filter(entry => entry.mode === 'read').length;

    if (lock.exclusiveOwners.length > 0 || lock.exclusiveWaiters.length > 0 || bootingExclusive) {
      return 0;
    }

    const work = await inspectRunnablePrWork(runtimeHome, repo, prNumber, {
      botLogin: options.botLogin,
      appSlug: options.appSlug,
    });
    if (!work.hasWork || !work.headMode) return 0;

    const totalLiveOrBooting = lock.sharedOwners.length + lock.exclusiveOwners.length + booting.size;
    if (work.headMode === 'stop') {
      // Running workers consume /stop via watchStop; only spawn when the PR is idle.
      if (totalLiveOrBooting > 0) return 0;
      startWorker(sourceRoot, runtimeHome, repo, prNumber, 'exclusive');
      return 1;
    }

    if (work.headMode === 'close') {
      if (totalLiveOrBooting > 0) return 0;
      startWorker(sourceRoot, runtimeHome, repo, prNumber, 'exclusive');
      return 1;
    }

    if (work.headMode === 'exclusive') {
      startWorker(sourceRoot, runtimeHome, repo, prNumber, 'exclusive');
      return 1;
    }

    // Read-only fanout up to maxConcurrentReadsPerPr.
    const maxReads = maxConcurrentReadsPerPr();
    const occupied = lock.sharedOwners.length + bootingReads + (options.reserveLocalSlot ? 1 : 0);
    const availableSlots = Math.max(0, maxReads - occupied);
    const desiredCount = Math.max(0, work.leadingReadCount - (options.reserveLocalSlot ? 1 : 0));
    const toSpawn = Math.min(availableSlots, desiredCount);
    for (let i = 0; i < toSpawn; i++) {
      startWorker(sourceRoot, runtimeHome, repo, prNumber, 'read');
    }
    return toSpawn;
  });
}

export async function dispatchHumanReply(
  runtimeHome: string,
  reply: HumanReply,
  sourceRoot = process.cwd(),
  options: DispatchOptions = {},
) {
  await withRuntimeLock(runtimeHome, 'shared', false, async () => {
    const path = statePath(patchpawPaths(runtimeHome).state, reply.repo, reply.pr_number);
    await saveHumanReply(path, reply);
  });
  await dispatchPullRequestWork(runtimeHome, reply.repo, reply.pr_number, sourceRoot, options);
}

export async function dispatchAutomationTrigger(
  runtimeHome: string,
  trigger: Pick<AutomationTriggerRecord, 'repo' | 'pr_number'>,
  sourceRoot = process.cwd(),
  options: DispatchOptions = {},
) {
  await dispatchPullRequestWork(runtimeHome, trigger.repo, trigger.pr_number, sourceRoot, options);
}
