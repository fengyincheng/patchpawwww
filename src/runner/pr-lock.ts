import { randomUUID } from 'node:crypto';
import { chmod, link, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { maxConcurrentReadsPerPr } from '../config/env.ts';
import { isProcessAlive } from '../platform/process.ts';
import { FileLockBusyError, FileLockTimeoutError } from '../platform/lock.ts';

export type PrLockMode = 'shared' | 'exclusive';

export interface PrLockEntry {
  kind: 'owner' | 'waiter';
  mode: PrLockMode;
  pid: number;
  token: string;
  name: string;
}

export interface PrLockSnapshot {
  sharedOwners: PrLockEntry[];
  exclusiveOwners: PrLockEntry[];
  exclusiveWaiters: PrLockEntry[];
}

export interface PrLockOptions {
  nonblock?: boolean;
  timeoutMs?: number;
  maxShared?: number;
}

const POLL_MS = 25;
const STATE_LOCK_TIMEOUT_MS = 30_000;

function lockDirectoryFor(statePath: string) {
  return `${resolve(statePath)}.patchpaw-lock`;
}

function stateMutexPath(statePath: string) {
  return `${resolve(statePath)}.state.lock`;
}

function ownerName(mode: PrLockMode, pid: number, token: string) {
  return `owner-${mode}-${pid}-${token}`;
}

function waiterName(pid: number, token: string) {
  return `waiter-exclusive-${pid}-${token}`;
}

function parseEntry(name: string): PrLockEntry | undefined {
  const ownerMatch = /^owner-(shared|exclusive)-(\d+)-([0-9a-f-]+)$/.exec(name);
  if (ownerMatch) {
    return {
      kind: 'owner',
      mode: ownerMatch[1] as PrLockMode,
      pid: Number(ownerMatch[2]),
      token: ownerMatch[3],
      name,
    };
  }
  const waiterMatch = /^waiter-(exclusive)-(\d+)-([0-9a-f-]+)$/.exec(name);
  if (waiterMatch) {
    return {
      kind: 'waiter',
      mode: 'exclusive',
      pid: Number(waiterMatch[2]),
      token: waiterMatch[3],
      name,
    };
  }
  return undefined;
}

async function secureDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(path, 0o700);
}

async function listEntries(lockDirectory: string) {
  try { return await readdir(lockDirectory, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function removeStaleEntries(lockDirectory: string, entries?: Awaited<ReturnType<typeof listEntries>>) {
  for (const entry of entries ?? await listEntries(lockDirectory)) {
    const parsed = parseEntry(entry.name);
    if (parsed && !isProcessAlive(parsed.pid)) {
      await rm(join(lockDirectory, entry.name), { recursive: true, force: true });
    }
  }
}

async function acquireGate(lockDirectory: string, nonblock: boolean, timeoutMs?: number) {
  const gatePath = join(lockDirectory, 'gate');
  const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
  while (true) {
    await secureDirectory(lockDirectory);
    const token = randomUUID();
    const temporaryOwner = join(lockDirectory, `gate-owner-${process.pid}-${token}.tmp`);
    await writeFile(temporaryOwner, JSON.stringify({
      pid: process.pid,
      token,
      kind: 'gate',
      acquired_at: new Date().toISOString(),
    }) + '\n', { mode: 0o600 });
    try {
      await link(temporaryOwner, gatePath);
      return gatePath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
      await rm(temporaryOwner, { force: true });
    }

    let ownerPid: number | undefined;
    try {
      const value = JSON.parse(await readFile(gatePath, 'utf8')) as { pid?: unknown };
      if (Number.isSafeInteger(value.pid) && Number(value.pid) > 0) ownerPid = Number(value.pid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && nonblock) {
        throw new FileLockBusyError(lockDirectory);
      }
    }
    if (ownerPid === undefined) {
      if (nonblock) throw new FileLockBusyError(lockDirectory);
    } else if (isProcessAlive(ownerPid)) {
      if (nonblock) throw new FileLockBusyError(lockDirectory);
    } else {
      await rm(gatePath, { force: true });
      continue;
    }
    if (deadline !== undefined && Date.now() >= deadline) throw new FileLockTimeoutError(lockDirectory);
    await new Promise<void>(resolveDelay => setTimeout(resolveDelay, POLL_MS));
  }
}

async function releaseGate(gate: string) {
  await rm(gate, { recursive: true, force: true });
}

async function readActiveEntries(lockDirectory: string): Promise<PrLockSnapshot> {
  const entries = await listEntries(lockDirectory);
  await removeStaleEntries(lockDirectory, entries);
  const parsed = (await listEntries(lockDirectory))
    .map(entry => parseEntry(entry.name))
    .filter((entry): entry is PrLockEntry => !!entry);
  return {
    sharedOwners: parsed.filter(entry => entry.kind === 'owner' && entry.mode === 'shared'),
    exclusiveOwners: parsed.filter(entry => entry.kind === 'owner' && entry.mode === 'exclusive'),
    exclusiveWaiters: parsed.filter(entry => entry.kind === 'waiter' && entry.mode === 'exclusive'),
  };
}

/**
 * Inspect currently live PR RWLock holders and exclusive waiters, reclaiming
 * any entries belonging to dead PIDs.
 */
export async function inspectPrLock(statePath: string): Promise<PrLockSnapshot> {
  const lockDirectory = lockDirectoryFor(statePath);
  const entries = await listEntries(lockDirectory);
  if (entries.length === 0) {
    return { sharedOwners: [], exclusiveOwners: [], exclusiveWaiters: [] };
  }
  const gate = await acquireGate(lockDirectory, false, STATE_LOCK_TIMEOUT_MS);
  try {
    return await readActiveEntries(lockDirectory);
  } finally {
    await releaseGate(gate);
  }
}

/**
 * Acquire a Per-PR Read-Write lock backed by atomic filesystem operations.
 *
 * - Each acquisition uses a distinct token so both cross-process workers and
 *   same-process concurrent async tasks hold independent leases.
 * - Writer anti-starvation: an exclusive requester waiting on active readers
 *   records a `waiter-exclusive-<pid>-<token>` marker inside the lock directory,
 *   blocking any new shared readers until the exclusive run drains and completes.
 * - Dead-PID reclamation: if a holder or waiting writer dies (e.g. SIGKILL),
 *   its entries are automatically reclaimed by the next lock participant.
 */
export async function acquirePrLock(
  statePath: string,
  mode: PrLockMode,
  options: PrLockOptions = {},
): Promise<() => Promise<void>> {
  const lockDirectory = lockDirectoryFor(statePath);
  const nonblock = options.nonblock ?? false;
  const maxShared = Math.max(1, options.maxShared ?? maxConcurrentReadsPerPr());
  const deadline = options.timeoutMs === undefined ? undefined : Date.now() + options.timeoutMs;
  const token = randomUUID();
  const waiterDirectory = mode === 'exclusive' && !nonblock ? join(lockDirectory, waiterName(process.pid, token)) : undefined;
  let waiterRegistered = false;

  const cleanupWaiter = async () => {
    if (!waiterDirectory || !waiterRegistered) return;
    waiterRegistered = false;
    await rm(waiterDirectory, { recursive: true, force: true }).catch(() => {});
  };

  try {
    while (true) {
      const remaining = deadline === undefined ? undefined : Math.max(0, deadline - Date.now());
      const gate = await acquireGate(lockDirectory, nonblock, remaining);
      try {
        const snapshot = await readActiveEntries(lockDirectory);
        const ownerCount = snapshot.sharedOwners.length + snapshot.exclusiveOwners.length;
        const canAcquire = mode === 'shared'
          ? snapshot.exclusiveOwners.length === 0
            && snapshot.exclusiveWaiters.length === 0
            && snapshot.sharedOwners.length < maxShared
          : ownerCount === 0;

        if (canAcquire) {
          const ownerDirectory = join(lockDirectory, ownerName(mode, process.pid, token));
          await mkdir(ownerDirectory, { mode: 0o700 });
          await writeFile(join(ownerDirectory, 'owner.json'), JSON.stringify({
            pid: process.pid,
            token,
            mode,
            acquired_at: new Date().toISOString(),
            lease_until: null,
          }) + '\n', { mode: 0o600 });
          await cleanupWaiter();
          let released = false;
          return async () => {
            if (released) return;
            released = true;
            await rm(ownerDirectory, { recursive: true, force: true });
          };
        }

        if (waiterDirectory && !waiterRegistered) {
          await mkdir(waiterDirectory, { recursive: true, mode: 0o700 });
          await writeFile(join(waiterDirectory, 'waiter.json'), JSON.stringify({
            pid: process.pid,
            token,
            mode: 'exclusive',
            queued_at: new Date().toISOString(),
          }) + '\n', { mode: 0o600 });
          waiterRegistered = true;
        }
      } finally {
        await releaseGate(gate);
      }

      if (nonblock) throw new FileLockBusyError(statePath);
      if (deadline !== undefined && Date.now() >= deadline) throw new FileLockTimeoutError(statePath);
      await new Promise<void>(resolveDelay => setTimeout(resolveDelay, POLL_MS));
    }
  } catch (error) {
    await cleanupWaiter();
    throw error;
  }
}

export async function tryAcquirePrLock(
  statePath: string,
  mode: PrLockMode,
  options: Omit<PrLockOptions, 'nonblock'> = {},
): Promise<(() => Promise<void>) | null> {
  try {
    return await acquirePrLock(statePath, mode, { ...options, nonblock: true });
  } catch (error) {
    if (error instanceof FileLockBusyError) return null;
    throw error;
  }
}

/**
 * Short-lived exclusive mutex protecting atomic Read-Modify-Write updates to
 * `pr-<number>.json` and comment/trigger claiming across concurrent readers.
 */
export async function withPrStateLock<T>(statePath: string, work: () => Promise<T>): Promise<T> {
  const release = await acquirePrLock(stateMutexPath(statePath), 'exclusive', {
    nonblock: false,
    timeoutMs: STATE_LOCK_TIMEOUT_MS,
  });
  try {
    return await work();
  } finally {
    await release();
  }
}
