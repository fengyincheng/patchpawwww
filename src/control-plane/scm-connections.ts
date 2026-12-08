import { ControlPlaneDb, isoNow } from './db.ts';
import { assertExpectedRevision, ControlPlaneError, isDbConstraint, notFound } from './errors.ts';
import { createId } from './common.ts';
import { normalizeInstanceUrl } from '../scm/identity.ts';
import type { ScmConnection } from '../scm/types.ts';
import type { ScmConnectionInput } from './types.ts';
import { validateCredentialRef } from './secrets.ts';

function validate(input: ScmConnectionInput) {
  if (input.kind !== 'gitlab' && input.kind !== 'github') throw new ControlPlaneError('invalid_configuration', 'Unsupported SCM kind.', 'kind');
  let instanceUrl: string;
  try { instanceUrl = normalizeInstanceUrl(input.instanceUrl); } catch { throw new ControlPlaneError('invalid_configuration', 'SCM instance URL is invalid.', 'instance_url'); }
  validateCredentialRef(input.credentialRef);
  validateCredentialRef(input.webhookSecretRef);
  if (!(input.projectIds ?? []).some(value => String(value).trim()) && input.kind === 'gitlab') {
    throw new ControlPlaneError('invalid_configuration', 'GitLab connections must list at least one registered project.', 'project_ids');
  }
  return instanceUrl;
}

export async function getScmConnection(db: ControlPlaneDb, id: string) {
  return db.data.getScmConnection(id);
}

export async function listScmConnections(db: ControlPlaneDb) {
  return db.data.listScmConnections();
}

export async function createScmConnection(db: ControlPlaneDb, input: ScmConnectionInput) {
  const instanceUrl = validate(input);
  const now = isoNow();
  const id = input.id?.trim() || createId();
  const projectIds = [...new Set((input.projectIds ?? []).map(value => String(value).trim().toLowerCase()).filter(Boolean))];
  const connection: ScmConnection = {
    id,
    kind: input.kind,
    instanceUrl,
    credentialRef: input.credentialRef ?? null,
    webhookMode: input.webhookMode ?? 'secret',
    webhookSecretRef: input.webhookSecretRef ?? null,
    botUserId: input.botUserId ?? null,
    botLogin: input.botLogin ?? null,
    projectIds,
    enabled: input.enabled ?? true,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await db.data.insertScmConnection(connection);
  } catch (error) {
    if (isDbConstraint(error)) throw new ControlPlaneError('slug_conflict', 'SCM connection id already exists.', 'id');
    throw error;
  }
  return connection;
}

export async function updateScmConnection(db: ControlPlaneDb, id: string, patch: Partial<ScmConnectionInput>, options: { expectedRevision?: number } = {}) {
  return db.transaction(async transaction => {
    const current = await transaction.data.getScmConnection(id);
    if (!current) notFound('SCM connection', id);
    assertExpectedRevision(current.revision ?? 1, options.expectedRevision, 'SCM connection');
    const nextInput: ScmConnectionInput = { ...current, ...patch, id };
    const instanceUrl = validate(nextInput);
    const projectIds = [...new Set((patch.projectIds ?? current.projectIds).map(value => String(value).trim().toLowerCase()).filter(Boolean))];
    const updated = await transaction.data.updateScmConnection(id, {
      kind: nextInput.kind,
      instanceUrl,
      credentialRef: patch.credentialRef === undefined ? current.credentialRef : (patch.credentialRef ?? null),
      webhookMode: patch.webhookMode ?? current.webhookMode,
      webhookSecretRef: patch.webhookSecretRef === undefined ? current.webhookSecretRef : (patch.webhookSecretRef ?? null),
      botUserId: patch.botUserId === undefined ? current.botUserId : (patch.botUserId ?? null),
      botLogin: patch.botLogin === undefined ? current.botLogin : (patch.botLogin ?? null),
      projectIds,
      enabled: patch.enabled ?? current.enabled,
    }, isoNow());
    if (!updated) notFound('SCM connection', id);
    return updated;
  });
}

export async function deleteScmConnection(db: ControlPlaneDb, id: string) {
  const references = await db.data.countScmConnectionRepoRefs(id);
  if (references > 0) throw new ControlPlaneError('referenced_resource', 'SCM connection is still referenced by configured repositories.', 'id');
  const deleted = await db.data.deleteScmConnection(id);
  if (!deleted) notFound('SCM connection', id);
  return true;
}
