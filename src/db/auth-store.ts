import { randomUUID } from 'node:crypto';
import type { ControlPlaneDb, ControlPlaneTransaction } from '../control-plane/db.ts';
import { ControlPlaneError, isDbConstraint, notFound } from '../control-plane/errors.ts';
import { getRepositoryByName, requireRepository } from '../control-plane/repositories.ts';

export const ACTOR_PERMISSION_TIERS = ['blocked', 'lv0', 'lv1', 'lv2'] as const;
export type ActorPermissionTier = typeof ACTOR_PERMISSION_TIERS[number];
export type ResolvedActorTier = ActorPermissionTier | 'stranger_denied';

export const GLOBAL_ACCESS_POLICY_ID = 'default';

export interface GlobalAccessPolicy {
  id: string;
  allowStrangerLv0: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface GlobalActorPermission {
  id: string;
  githubUserId: string;
  loginCached: string | null;
  tier: ActorPermissionTier;
  createdAt: string;
  updatedAt: string;
}

export interface RepositoryAccessPolicyRecord {
  repositoryId: string;
  inheritGlobal: boolean;
  allowStrangerLv0: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RepositoryAccessPolicy extends RepositoryAccessPolicyRecord {
  effectiveAllowStrangerLv0: boolean;
  globalAllowStrangerLv0: boolean;
}

export interface RepositoryActorPermission {
  id: string;
  repositoryId: string;
  githubUserId: string;
  loginCached: string | null;
  tier: ActorPermissionTier;
  createdAt: string;
  updatedAt: string;
}

export interface RepositoryActorPermissionInput {
  githubUserId: string;
  loginCached?: string | null;
  tier: ActorPermissionTier;
}

export interface RepositoryActorPermissionPatch {
  githubUserId?: string;
  loginCached?: string | null;
  tier?: ActorPermissionTier;
}

export interface ResolvedGithubActorTier {
  tier: ResolvedActorTier;
  allowStrangerLv0: boolean;
  source: 'repository' | 'global' | 'stranger' | 'none';
  record?: RepositoryActorPermission | GlobalActorPermission;
}

function normalizeGithubUserId(value: string): string {
  const trimmed = String(value ?? '').trim();
  if (!trimmed || !/^[A-Za-z0-9_.-]+$/.test(trimmed)) {
    throw new ControlPlaneError('invalid_configuration', 'github_user_id must be a non-empty identifier.', 'github_user_id');
  }
  return trimmed;
}

function normalizeTier(value: string): ActorPermissionTier {
  if (!ACTOR_PERMISSION_TIERS.includes(value as ActorPermissionTier)) {
    throw new ControlPlaneError('invalid_configuration', `Unsupported actor permission tier: ${value}`, 'tier');
  }
  return value as ActorPermissionTier;
}

function normalizeLoginCached(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export async function getGlobalAccessPolicy(db: ControlPlaneDb | ControlPlaneTransaction): Promise<GlobalAccessPolicy> {
  const existing = await db.data.getGlobalAccessPolicy();
  if (existing) return existing;
  const fallbackAt = new Date(0).toISOString();
  return {
    id: GLOBAL_ACCESS_POLICY_ID,
    allowStrangerLv0: false,
    createdAt: fallbackAt,
    updatedAt: fallbackAt,
  };
}

export async function upsertGlobalAccessPolicy(
  db: ControlPlaneDb,
  patch: { allowStrangerLv0: boolean },
): Promise<GlobalAccessPolicy> {
  if (typeof patch.allowStrangerLv0 !== 'boolean') {
    throw new ControlPlaneError('invalid_configuration', 'allow_stranger_lv0 must be a boolean.', 'allow_stranger_lv0');
  }
  return db.data.upsertGlobalAccessPolicy(patch.allowStrangerLv0, new Date().toISOString());
}

export async function listGlobalActorPermissions(db: ControlPlaneDb): Promise<GlobalActorPermission[]> {
  return db.data.listGlobalActorPermissions();
}

export async function getGlobalActorPermission(
  db: ControlPlaneDb,
  id: string,
): Promise<GlobalActorPermission | undefined> {
  return db.data.getGlobalActorPermission(id);
}

export async function getGlobalActorPermissionByGithubUser(
  db: ControlPlaneDb | ControlPlaneTransaction,
  githubUserId: string,
): Promise<GlobalActorPermission | undefined> {
  const normalized = String(githubUserId ?? '').trim();
  if (!normalized) return undefined;
  return db.data.getGlobalActorPermissionByGithubUser(normalized);
}

export async function createGlobalActorPermission(
  db: ControlPlaneDb,
  input: RepositoryActorPermissionInput,
): Promise<GlobalActorPermission> {
  const githubUserId = normalizeGithubUserId(input.githubUserId);
  const tier = normalizeTier(input.tier);
  const loginCached = normalizeLoginCached(input.loginCached);
  const now = new Date().toISOString();
  const record: GlobalActorPermission = {
    id: randomUUID(),
    githubUserId,
    loginCached,
    tier,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await db.data.insertGlobalActorPermission(record);
  } catch (error) {
    if (isDbConstraint(error)) {
      throw new ControlPlaneError('slug_conflict', `Global actor permission already exists for GitHub user ${githubUserId}`, 'github_user_id');
    }
    throw error;
  }
  return record;
}

export async function updateGlobalActorPermission(
  db: ControlPlaneDb,
  id: string,
  patch: RepositoryActorPermissionPatch,
): Promise<GlobalActorPermission> {
  const existing = await db.data.getGlobalActorPermission(id);
  if (!existing) notFound('Global actor permission', id);
  const nextPatch: { githubUserId?: string; loginCached?: string | null; tier?: ActorPermissionTier } = {};
  if (patch.githubUserId !== undefined) nextPatch.githubUserId = normalizeGithubUserId(patch.githubUserId);
  if (patch.loginCached !== undefined) nextPatch.loginCached = normalizeLoginCached(patch.loginCached);
  if (patch.tier !== undefined) nextPatch.tier = normalizeTier(patch.tier);
  try {
    const updated = await db.data.updateGlobalActorPermission(id, nextPatch, new Date().toISOString());
    if (!updated) notFound('Global actor permission', id);
    return updated;
  } catch (error) {
    if (isDbConstraint(error)) {
      throw new ControlPlaneError('slug_conflict', 'GitHub user ID already has a global permission entry.', 'github_user_id');
    }
    throw error;
  }
}

export async function deleteGlobalActorPermission(db: ControlPlaneDb, id: string): Promise<boolean> {
  const deleted = await db.data.deleteGlobalActorPermission(id);
  if (!deleted) notFound('Global actor permission', id);
  return true;
}

function enrichAccessPolicy(
  record: RepositoryAccessPolicyRecord,
  globalAllowStrangerLv0: boolean,
): RepositoryAccessPolicy {
  return {
    ...record,
    globalAllowStrangerLv0,
    effectiveAllowStrangerLv0: record.inheritGlobal ? globalAllowStrangerLv0 : record.allowStrangerLv0,
  };
}

export async function getRepositoryAccessPolicy(db: ControlPlaneDb, repositoryId: string): Promise<RepositoryAccessPolicy> {
  const repository = await requireRepository(db, repositoryId);
  const [existing, globalPolicy] = await Promise.all([
    db.data.getAccessPolicy(repositoryId),
    getGlobalAccessPolicy(db),
  ]);
  if (existing) return enrichAccessPolicy(existing, globalPolicy.allowStrangerLv0);
  return enrichAccessPolicy({
    repositoryId,
    inheritGlobal: true,
    allowStrangerLv0: false,
    createdAt: repository.createdAt,
    updatedAt: repository.updatedAt,
  }, globalPolicy.allowStrangerLv0);
}

export async function upsertRepositoryAccessPolicy(
  db: ControlPlaneDb,
  repositoryId: string,
  patch: { allowStrangerLv0?: boolean; inheritGlobal?: boolean },
): Promise<RepositoryAccessPolicy> {
  await requireRepository(db, repositoryId);
  if (patch.inheritGlobal !== undefined && typeof patch.inheritGlobal !== 'boolean') {
    throw new ControlPlaneError('invalid_configuration', 'inherit_global must be a boolean.', 'inherit_global');
  }
  if (patch.allowStrangerLv0 !== undefined && typeof patch.allowStrangerLv0 !== 'boolean') {
    throw new ControlPlaneError('invalid_configuration', 'allow_stranger_lv0 must be a boolean.', 'allow_stranger_lv0');
  }
  if (patch.inheritGlobal === undefined && patch.allowStrangerLv0 === undefined) {
    throw new ControlPlaneError('invalid_configuration', 'Either inherit_global or allow_stranger_lv0 is required.', 'allow_stranger_lv0');
  }
  const existing = await db.data.getAccessPolicy(repositoryId);
  const nextInheritGlobal = patch.inheritGlobal ?? false;
  const nextAllowStrangerLv0 = patch.allowStrangerLv0 ?? existing?.allowStrangerLv0 ?? false;
  const [saved, globalPolicy] = await Promise.all([
    db.data.upsertAccessPolicy(repositoryId, { inheritGlobal: nextInheritGlobal, allowStrangerLv0: nextAllowStrangerLv0 }, new Date().toISOString()),
    getGlobalAccessPolicy(db),
  ]);
  return enrichAccessPolicy(saved, globalPolicy.allowStrangerLv0);
}

export async function listRepositoryActorPermissions(
  db: ControlPlaneDb,
  repositoryId: string,
): Promise<RepositoryActorPermission[]> {
  await requireRepository(db, repositoryId);
  return db.data.listActorPermissions(repositoryId);
}

export async function getRepositoryActorPermission(
  db: ControlPlaneDb,
  repositoryId: string,
  id: string,
): Promise<RepositoryActorPermission | undefined> {
  await requireRepository(db, repositoryId);
  return db.data.getActorPermission(repositoryId, id);
}

export async function getRepositoryActorPermissionByGithubUser(
  db: ControlPlaneDb | ControlPlaneTransaction,
  repositoryId: string,
  githubUserId: string,
): Promise<RepositoryActorPermission | undefined> {
  const normalized = String(githubUserId ?? '').trim();
  if (!normalized) return undefined;
  return db.data.getActorPermissionByGithubUser(repositoryId, normalized);
}

export async function createRepositoryActorPermission(
  db: ControlPlaneDb,
  repositoryId: string,
  input: RepositoryActorPermissionInput,
): Promise<RepositoryActorPermission> {
  await requireRepository(db, repositoryId);
  const githubUserId = normalizeGithubUserId(input.githubUserId);
  const tier = normalizeTier(input.tier);
  const loginCached = normalizeLoginCached(input.loginCached);
  const now = new Date().toISOString();
  const record: RepositoryActorPermission = {
    id: randomUUID(),
    repositoryId,
    githubUserId,
    loginCached,
    tier,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await db.data.insertActorPermission(record);
  } catch (error) {
    if (isDbConstraint(error)) {
      throw new ControlPlaneError('slug_conflict', `Actor permission already exists for GitHub user ${githubUserId}`, 'github_user_id');
    }
    throw error;
  }
  return record;
}

export async function updateRepositoryActorPermission(
  db: ControlPlaneDb,
  repositoryId: string,
  id: string,
  patch: RepositoryActorPermissionPatch,
): Promise<RepositoryActorPermission> {
  await requireRepository(db, repositoryId);
  const existing = await db.data.getActorPermission(repositoryId, id);
  if (!existing) notFound('Repository actor permission', id);
  const nextPatch: { githubUserId?: string; loginCached?: string | null; tier?: ActorPermissionTier } = {};
  if (patch.githubUserId !== undefined) nextPatch.githubUserId = normalizeGithubUserId(patch.githubUserId);
  if (patch.loginCached !== undefined) nextPatch.loginCached = normalizeLoginCached(patch.loginCached);
  if (patch.tier !== undefined) nextPatch.tier = normalizeTier(patch.tier);
  try {
    const updated = await db.data.updateActorPermission(repositoryId, id, nextPatch, new Date().toISOString());
    if (!updated) notFound('Repository actor permission', id);
    return updated;
  } catch (error) {
    if (isDbConstraint(error)) {
      throw new ControlPlaneError('slug_conflict', 'GitHub user ID already has a permission entry in this repository.', 'github_user_id');
    }
    throw error;
  }
}

export async function deleteRepositoryActorPermission(
  db: ControlPlaneDb,
  repositoryId: string,
  id: string,
): Promise<boolean> {
  await requireRepository(db, repositoryId);
  const deleted = await db.data.deleteActorPermission(repositoryId, id);
  if (!deleted) notFound('Repository actor permission', id);
  return true;
}

export async function resolveGithubActorTier(
  db: ControlPlaneDb | ControlPlaneTransaction,
  repositoryId: string,
  githubUserId: string | number | null | undefined,
): Promise<ResolvedGithubActorTier> {
  const [repoPolicy, globalPolicy] = await Promise.all([
    db.data.getAccessPolicy(repositoryId),
    getGlobalAccessPolicy(db),
  ]);
  const effectiveAllowStrangerLv0 = repoPolicy && !repoPolicy.inheritGlobal
    ? repoPolicy.allowStrangerLv0
    : globalPolicy.allowStrangerLv0;
  const userIdStr = githubUserId === null || githubUserId === undefined ? '' : String(githubUserId).trim();
  if (!userIdStr) {
    return { tier: 'stranger_denied', allowStrangerLv0: effectiveAllowStrangerLv0, source: 'none' };
  }
  const repoRecord = await db.data.getActorPermissionByGithubUser(repositoryId, userIdStr);
  if (repoRecord) {
    return { tier: repoRecord.tier, allowStrangerLv0: effectiveAllowStrangerLv0, source: 'repository', record: repoRecord };
  }
  const globalRecord = await db.data.getGlobalActorPermissionByGithubUser(userIdStr);
  if (globalRecord) {
    return { tier: globalRecord.tier, allowStrangerLv0: effectiveAllowStrangerLv0, source: 'global', record: globalRecord };
  }
  return {
    tier: effectiveAllowStrangerLv0 ? 'lv0' : 'stranger_denied',
    allowStrangerLv0: effectiveAllowStrangerLv0,
    source: effectiveAllowStrangerLv0 ? 'stranger' : 'none',
  };
}

export async function resolveGithubActorTierByRepoName(
  db: ControlPlaneDb,
  repoFullName: string,
  githubUserId: string | number | null | undefined,
): Promise<ResolvedGithubActorTier & { repositoryId?: string }> {
  const repository = await getRepositoryByName(db, repoFullName);
  if (!repository) {
    const globalPolicy = await getGlobalAccessPolicy(db);
    return { tier: 'stranger_denied', allowStrangerLv0: globalPolicy.allowStrangerLv0, source: 'none' };
  }
  const resolved = await resolveGithubActorTier(db, repository.id, githubUserId);
  return { ...resolved, repositoryId: repository.id };
}
