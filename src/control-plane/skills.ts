import { ControlPlaneDb, booleanValue, isoNow, numberValue, optionalNumberValue, rowValue, textValue, type ControlPlaneTransaction } from './db.ts';
import type { PgRow } from '../db/pool.ts';
import { assertExpectedRevision, ControlPlaneError, isDbConstraint, notFound } from './errors.ts';
import { bumpRepository, contentDigest, createId, findMarker, normalizeAssetSlug, normalizedContent, putMarker } from './common.ts';
import { requireRepository } from './repositories.ts';
import type { CopyOptions, ExpectedRevision, SkillAsset, SkillInput } from './types.ts';

export function skillFromRow(row: PgRow): SkillAsset {
  return {
    id: textValue(row, 'id'), scope: textValue(row, 'scope') as SkillAsset['scope'],
    repositoryId: rowValue(row, 'repository_id') === null ? null : textValue(row, 'repository_id'),
    slug: textValue(row, 'slug'), title: textValue(row, 'title'), description: textValue(row, 'description'), content: textValue(row, 'content'),
    enabled: booleanValue(row, 'enabled'), revision: numberValue(row, 'revision'),
    sourcePublicId: rowValue(row, 'source_public_id') === null ? null : textValue(row, 'source_public_id'),
    sourcePublicRevision: optionalNumberValue(row, 'source_public_revision'),
    createdAt: textValue(row, 'created_at'), updatedAt: textValue(row, 'updated_at'),
  };
}

function assertScope(input: { scope: SkillInput['scope']; repositoryId?: string | null }) {
  if (input.scope === 'public' && input.repositoryId) throw new ControlPlaneError('invalid_configuration', 'Public assets cannot have a repository.', 'repository_id');
  if (input.scope === 'repository' && !input.repositoryId) throw new ControlPlaneError('invalid_configuration', 'Repository assets require a repository.', 'repository_id');
}

export async function getSkill(db: ControlPlaneDb, id: string) {
  return db.data.getSkill(id);
}

export async function requireSkill(db: ControlPlaneDb, id: string) {
  const asset = await getSkill(db, id);
  if (!asset) notFound('Skill asset', id);
  return asset;
}

export async function listSkills(db: ControlPlaneDb, filter: { scope?: SkillAsset['scope']; repositoryId?: string | null } = {}) {
  return db.data.listSkills(filter);
}

export async function createSkill(db: ControlPlaneDb, input: SkillInput) {
  assertScope(input);
  const slug = normalizeAssetSlug(input.slug);
  const content = normalizedContent(input.content);
  if (input.scope === 'repository') await requireRepository(db, input.repositoryId!);
  const now = isoNow();
  const asset: SkillAsset = {
    id: createId(), scope: input.scope, repositoryId: input.repositoryId ?? null, slug,
    title: input.title.trim() || slug, description: input.description?.trim() ?? '', content, enabled: input.enabled ?? true,
    revision: 1, sourcePublicId: null, sourcePublicRevision: null, createdAt: now, updatedAt: now,
  };
  try {
    await db.transaction(async transaction => {
      await transaction.data.insertSkill(asset);
      if (asset.repositoryId) {
        await bumpRepository(transaction, asset.repositoryId);
        await putMarker(transaction, {
          repositoryId: asset.repositoryId, seedKey: `skill:${asset.slug}`, resourceKind: 'skill', resourceId: asset.id,
          sourceDigest: contentDigest(asset.content), sourceRevision: 1, state: asset.enabled ? 'override' : 'disabled',
        });
      } else {
        await putMarker(transaction, {
          repositoryId: null, seedKey: `public-skill:${asset.slug}`, resourceKind: 'skill', resourceId: asset.id,
          sourceDigest: contentDigest(asset.content), sourceRevision: 1, state: asset.enabled ? 'override' : 'disabled',
        });
      }
    });
  } catch (error) {
    if (isDbConstraint(error)) throw new ControlPlaneError('slug_conflict', `Skill slug already exists: ${slug}`, 'slug');
    throw error;
  }
  return asset;
}

async function assertSkillIsNotBound(transaction: ControlPlaneTransaction, id: string, code: 'required_binding' | 'referenced_resource' = 'referenced_resource') {
  const count = await transaction.data.countSkillBindings(id);
  if (count > 0) throw new ControlPlaneError(code, `Skill asset is still bound: ${id}`);
}

export async function updateSkill(db: ControlPlaneDb, id: string, patch: Partial<Pick<SkillInput, 'slug' | 'title' | 'description' | 'content' | 'enabled'>> = {}, options: ExpectedRevision = {}) {
  return db.transaction(async transaction => {
    const current = await transaction.data.getSkill(id);
    if (!current) notFound('Skill asset', id);
    assertExpectedRevision(current.revision, options.expectedRevision, 'Skill asset');
    const enabled = patch.enabled ?? current.enabled;
    if (current.enabled && !enabled) await assertSkillIsNotBound(transaction, id, 'required_binding');
    const slug = patch.slug === undefined ? current.slug : normalizeAssetSlug(patch.slug);
    const content = patch.content === undefined ? current.content : normalizedContent(patch.content);
    const updatedAt = isoNow();
    let updated: SkillAsset | undefined;
    try {
      updated = await transaction.data.updateSkill(id, {
        slug,
        title: patch.title?.trim() || current.title,
        description: patch.description?.trim() ?? current.description,
        content,
        enabled,
      }, updatedAt);
    } catch (error) {
      if (isDbConstraint(error)) throw new ControlPlaneError('slug_conflict', `Skill slug already exists: ${slug}`, 'slug');
      throw error;
    }
    if (current.repositoryId) {
      await bumpRepository(transaction, current.repositoryId);
      await putMarker(transaction, {
        repositoryId: current.repositoryId, seedKey: `skill:${slug}`, resourceKind: 'skill', resourceId: id,
        sourceDigest: contentDigest(content), sourceRevision: current.sourcePublicRevision, state: enabled ? 'override' : 'disabled',
      });
      if (slug !== current.slug) {
        await putMarker(transaction, {
          repositoryId: current.repositoryId, seedKey: `skill:${current.slug}`, resourceKind: 'skill', resourceId: id,
          sourceDigest: contentDigest(current.content), sourceRevision: current.sourcePublicRevision, state: 'tombstone',
        });
      }
    } else {
      await putMarker(transaction, {
        repositoryId: null, seedKey: `public-skill:${slug}`, resourceKind: 'skill', resourceId: id,
        sourceDigest: contentDigest(content), sourceRevision: current.sourcePublicRevision, state: enabled ? 'override' : 'disabled',
      });
      if (slug !== current.slug) {
        await putMarker(transaction, {
          repositoryId: null, seedKey: `public-skill:${current.slug}`, resourceKind: 'skill', resourceId: id,
          sourceDigest: contentDigest(current.content), sourceRevision: current.sourcePublicRevision, state: 'tombstone',
        });
      }
    }
    return updated!;
  });
}

export async function deleteSkill(db: ControlPlaneDb, id: string, options: ExpectedRevision = {}) {
  return db.transaction(async transaction => {
    const current = await transaction.data.getSkill(id);
    if (!current) notFound('Skill asset', id);
    assertExpectedRevision(current.revision, options.expectedRevision, 'Skill asset');
    await assertSkillIsNotBound(transaction, id);
    await transaction.data.deleteSkill(id);
    if (current.repositoryId) {
      await bumpRepository(transaction, current.repositoryId);
      await putMarker(transaction, {
        repositoryId: current.repositoryId, seedKey: `skill:${current.slug}`, resourceKind: 'skill', resourceId: id,
        sourceDigest: contentDigest(current.content), sourceRevision: current.sourcePublicRevision, state: 'tombstone',
      });
    } else {
      await putMarker(transaction, {
        repositoryId: null, seedKey: `public-skill:${current.slug}`, resourceKind: 'skill', resourceId: id,
        sourceDigest: contentDigest(current.content), sourceRevision: current.sourcePublicRevision, state: 'tombstone',
      });
    }
    return true;
  });
}

export async function copyPublicSkill(db: ControlPlaneDb, repositoryId: string, publicId: string, options: CopyOptions = {}) {
  return db.transaction(async transaction => {
    const repo = await transaction.data.getRepositoryById(repositoryId);
    if (!repo) notFound('Repository', repositoryId);
    const source = await transaction.data.getSkill(publicId);
    if (!source || source.scope !== 'public' || source.repositoryId !== null) notFound('Public skill asset', publicId);
    const existing = await transaction.data.findSkillBySlug('repository', repositoryId, source.slug);
    if (existing && !options.replace) throw new ControlPlaneError('slug_conflict', `Repository skill already exists: ${source.slug}`, 'slug');
    if (options.replace) {
      if (options.expectedRepositoryRevision === undefined) throw new ControlPlaneError('revision_conflict', 'Replacing a repository skill requires expected_repository_revision.', 'expected_repository_revision');
      assertExpectedRevision(repo.revision, options.expectedRepositoryRevision, 'Repository');
      if (!existing) throw new ControlPlaneError('not_found', `Repository skill does not exist for replacement: ${source.slug}`);
      const updated = await transaction.data.updateSkill(existing.id, {
        title: source.title,
        description: source.description,
        content: source.content,
        enabled: source.enabled,
        sourcePublicId: source.id,
        sourcePublicRevision: source.revision,
      }, isoNow());
      await bumpRepository(transaction, repositoryId);
      await putMarker(transaction, {
        repositoryId, seedKey: `skill:${source.slug}`, resourceKind: 'skill', resourceId: existing.id,
        sourceDigest: contentDigest(source.content), sourceRevision: source.revision, state: 'override',
      });
      return updated!;
    }
    const now = isoNow();
    const copy: SkillAsset = {
      ...source,
      id: createId(),
      scope: 'repository',
      repositoryId,
      revision: 1,
      sourcePublicId: source.id,
      sourcePublicRevision: source.revision,
      createdAt: now,
      updatedAt: now,
    };
    try {
      await transaction.data.insertSkill(copy);
    } catch (error) {
      if (isDbConstraint(error)) throw new ControlPlaneError('slug_conflict', `Repository skill already exists: ${source.slug}`, 'slug');
      throw error;
    }
    await bumpRepository(transaction, repositoryId);
    await putMarker(transaction, {
      repositoryId, seedKey: `skill:${copy.slug}`, resourceKind: 'skill', resourceId: copy.id,
      sourceDigest: contentDigest(copy.content), sourceRevision: copy.sourcePublicRevision, state: 'seeded',
    });
    return copy;
  });
}

export async function findSkillMarker(db: ControlPlaneDb, repositoryId: string, slug: string) {
  return findMarker(db, repositoryId, `skill:${normalizeAssetSlug(slug)}`);
}
