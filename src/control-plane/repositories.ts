import { ControlPlaneDb, isoNow, type ControlPlaneTransaction } from './db.ts';
import { assertExpectedRevision, ControlPlaneError, isDbConstraint, notFound, rethrowConstraint } from './errors.ts';
import { createId, normalizeRepositoryName, repositoryStorageKey } from './common.ts';
import {
  DEFAULT_REPOSITORY_ISSUES_ENABLED,
  DEFAULT_REPOSITORY_ISSUES_MAX_PER_PR,
  MAX_REPOSITORY_ISSUES_MAX_PER_PR,
  MIN_REPOSITORY_ISSUES_MAX_PER_PR,
  type ExpectedRevision,
  type Repository,
  type RepositoryInput,
  type RepositoryPatch,
} from './types.ts';

export function normalizeIssuesEnabled(value: unknown, fallback = DEFAULT_REPOSITORY_ISSUES_ENABLED): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    throw new ControlPlaneError('invalid_configuration', 'issues_enabled must be a boolean.', 'issues_enabled');
  }
  return value;
}

export function normalizeIssuesMaxPerPr(value: unknown, fallback = DEFAULT_REPOSITORY_ISSUES_MAX_PER_PR): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < MIN_REPOSITORY_ISSUES_MAX_PER_PR ||
    value > MAX_REPOSITORY_ISSUES_MAX_PER_PR
  ) {
    throw new ControlPlaneError(
      'invalid_configuration',
      `issues_max_per_pr must be an integer between ${MIN_REPOSITORY_ISSUES_MAX_PER_PR} and ${MAX_REPOSITORY_ISSUES_MAX_PER_PR}.`,
      'issues_max_per_pr',
    );
  }
  return value;
}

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
  const issuesEnabled = normalizeIssuesEnabled(input.issuesEnabled, DEFAULT_REPOSITORY_ISSUES_ENABLED);
  const issuesMaxPerPr = normalizeIssuesMaxPerPr(input.issuesMaxPerPr, DEFAULT_REPOSITORY_ISSUES_MAX_PER_PR);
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
    issuesEnabled,
    issuesMaxPerPr,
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

export async function updateRepository(db: ControlPlaneDb, id: string, patch: RepositoryPatch, options: ExpectedRevision = {}) {
  return db.transaction(async transaction => updateRepositoryInTransaction(transaction, id, patch, options));
}

export async function updateRepositoryInTransaction(transaction: ControlPlaneTransaction, id: string, patch: RepositoryPatch, options: ExpectedRevision = {}) {
  const current = await transaction.data.getRepositoryById(id);
  if (!current) notFound('Repository', id);
  assertExpectedRevision(current.revision, options.expectedRevision, 'Repository');
  const displayName = patch.displayName?.trim() || current.displayName;
  const issuesEnabled = normalizeIssuesEnabled(patch.issuesEnabled, current.issuesEnabled);
  const issuesMaxPerPr = normalizeIssuesMaxPerPr(patch.issuesMaxPerPr, current.issuesMaxPerPr);
  const updated = await transaction.data.updateRepository(id, { displayName, issuesEnabled, issuesMaxPerPr }, isoNow());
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
