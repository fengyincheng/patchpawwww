import { ControlPlaneDb, isoNow, type ControlPlaneTransaction } from './db.ts';
import { assertExpectedRevision, ControlPlaneError, isDbConstraint, notFound, rethrowConstraint } from './errors.ts';
import { createId, normalizeRepositoryName, repositoryStorageKey } from './common.ts';
import type { ExpectedRevision, Repository, RepositoryInput } from './types.ts';

export async function getRepository(db: ControlPlaneDb, id: string) {
  return db.data.getRepositoryById(id);
}

export async function getRepositoryByName(db: ControlPlaneDb, fullName: string) {
  const fullNameNormalized = normalizeRepositoryName(fullName);
  return db.data.getRepositoryByName(fullNameNormalized);
}

export async function getRepositoryByStorageKey(db: ControlPlaneDb, key: string) {
  return db.data.getRepositoryByStorageKey(key);
}

export async function requireRepository(db: ControlPlaneDb, id: string) {
  const repository = await getRepository(db, id);
  if (!repository) notFound('Repository', id);
  return repository;
}

export async function listRepositories(db: ControlPlaneDb) {
  return db.data.listRepositories();
}

export async function createRepository(db: ControlPlaneDb, input: RepositoryInput) {
  const fullNameNormalized = input.scmKind === 'gitlab' ? repositoryStorageKey(input) : normalizeRepositoryName(input.fullName);
  const storage = input.storageKey ?? repositoryStorageKey(input);
  const now = isoNow();
  const repository: Repository = {
    id: createId(),
    fullNameNormalized,
    displayName: input.displayName?.trim() || input.fullName.trim(),
    scmKind: input.scmKind ?? 'github',
    connectionId: input.connectionId ?? null,
    remoteProjectId: input.remoteProjectId === null || input.remoteProjectId === undefined ? null : String(input.remoteProjectId),
    pathWithNamespace: input.pathWithNamespace ?? null,
    webUrl: input.webUrl ?? null,
    cloneUrl: input.cloneUrl ?? null,
    storageKey: storage,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await db.data.insertRepository(repository);
  } catch (error) {
    if (isDbConstraint(error)) throw new ControlPlaneError('slug_conflict', `Repository already exists: ${fullNameNormalized}`, 'full_name');
    throw error;
  }
  return repository;
}

export async function updateRepository(db: ControlPlaneDb, id: string, patch: { displayName?: string }, options: ExpectedRevision = {}) {
  return db.transaction(async transaction => updateRepositoryInTransaction(transaction, id, patch, options));
}

export async function updateRepositoryInTransaction(transaction: ControlPlaneTransaction, id: string, patch: { displayName?: string }, options: ExpectedRevision = {}) {
  const current = await transaction.data.getRepositoryById(id);
  if (!current) notFound('Repository', id);
  assertExpectedRevision(current.revision, options.expectedRevision, 'Repository');
  const displayName = patch.displayName?.trim() || current.displayName;
  const updated = await transaction.data.updateRepositoryDisplayName(id, displayName, isoNow());
  if (!updated) notFound('Repository', id);
  return updated;
}

export async function deleteRepository(db: ControlPlaneDb, id: string, options: ExpectedRevision = {}) {
  return db.transaction(async transaction => {
    const current = await transaction.data.getRepositoryById(id);
    if (!current) notFound('Repository', id);
    assertExpectedRevision(current.revision, options.expectedRevision, 'Repository');
    const refs = await transaction.data.countRepositoryRefs(id);
    if (refs > 0) {
      throw new ControlPlaneError('referenced_resource', `Repository is still referenced by control-plane configuration: ${id}`);
    }
    try {
      await transaction.data.deleteRepository(id);
    } catch (error) {
      if (isDbConstraint(error)) rethrowConstraint(error, `Repository is still referenced: ${id}`);
      throw error;
    }
    return true;
  });
}
