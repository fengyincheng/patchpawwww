import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withFileLock } from '../platform/lock.ts';
import { patchpawPaths } from '../config/paths.ts';
import { loadOperationSource } from '../operation/load.ts';
import { openControlPlaneDb, isoNow, type ControlPlaneDb, type ControlPlaneTransaction } from './db.ts';
import { CONTROL_PLANE_MIGRATION_VERSION } from './schema.ts';
import { ControlPlaneError } from './errors.ts';
import { bumpRepository, contentDigest, createId, findMarker, normalizeRepositoryName, putMarker, repositoryStorageKey } from './common.ts';
import { discoverManagedRepositories } from './managed-repositories.ts';
import { builtinPromptBySlug, publicBuiltinPrompts } from './builtin-prompts.ts';
import { seedDefaultWorkflowRulesInTransaction } from './workflows.ts';
import { normalizeIssuesEnabled, normalizeIssuesMaxPerPr } from './repositories.ts';
import {
  DEFAULT_REPOSITORY_ISSUES_ENABLED,
  DEFAULT_REPOSITORY_ISSUES_MAX_PER_PR,
  type BootstrapOptions,
  type BootstrapReport,
  type BootstrapRepositoryInput,
  type PromptAsset,
  type Provider,
  type ProviderModel,
  type Repository,
  type SkillAsset,
} from './types.ts';

export const CONTROL_PLANE_BOOTSTRAP_VERSION = 'patchpaw-bootstrap-v1';
const defaultOperationRoot = fileURLToPath(new URL('../../operation/', import.meta.url));
const defaultHumanHelpSkillPath = fileURLToPath(new URL('../../skills/patchpaw-human-help/SKILL.md', import.meta.url));

interface SourcePrompt { slug: string; title: string; role: string; content: string; digest: string; }
interface SourceSkill { slug: string; title: string; description: string; content: string; digest: string; }

async function sourcePrompts(root: string) {
  const result: SourcePrompt[] = [];
  for (const definition of publicBuiltinPrompts()) {
    const content = loadOperationSource(definition.source, root);
    result.push({ slug: definition.slug, title: definition.slug, role: definition.role, content, digest: contentDigest(content) });
  }
  return result;
}

async function sourceSkill(path: string): Promise<SourceSkill> {
  const content = (await readFile(path, 'utf8')).replaceAll('\r\n', '\n').replaceAll('\r', '\n').trim();
  return { slug: 'patchpaw-human-help', title: 'PatchPaw human help', description: 'Guidance for requesting human help during a task.', content, digest: contentDigest(content) };
}

async function lockBootstrap<T>(runtimeHome: string, work: () => Promise<T>) {
  return withFileLock(join(patchpawPaths(runtimeHome).locks, 'control-plane-bootstrap.lock'), 'exclusive',
    { timeoutMs: 600_000, reentrant: false }, work);
}

async function repositoryInTransaction(transaction: ControlPlaneTransaction, input: BootstrapRepositoryInput) {
  const normalized = input.scmKind === 'gitlab' ? repositoryStorageKey(input) : normalizeRepositoryName(input.fullName);
  const found = input.scmKind === 'gitlab'
    ? await transaction.data.getRepositoryByRemote(input.connectionId ?? '', String(input.remoteProjectId ?? ''))
    : await transaction.data.getRepositoryByName(normalized);
  if (found) return { repository: found, created: false };
  const now = isoNow();
  const repository: Repository = {
    id: createId(), fullNameNormalized: normalized, displayName: input.displayName?.trim() || input.fullName.trim(),
    scmKind: input.scmKind ?? 'github', connectionId: input.connectionId ?? null,
    remoteProjectId: input.remoteProjectId === null || input.remoteProjectId === undefined ? null : String(input.remoteProjectId),
    pathWithNamespace: input.pathWithNamespace ?? null, webUrl: input.webUrl ?? null, cloneUrl: input.cloneUrl ?? null,
    storageKey: input.storageKey ?? repositoryStorageKey(input),
    issuesEnabled: normalizeIssuesEnabled(input.issuesEnabled, DEFAULT_REPOSITORY_ISSUES_ENABLED),
    issuesMaxPerPr: normalizeIssuesMaxPerPr(input.issuesMaxPerPr, DEFAULT_REPOSITORY_ISSUES_MAX_PER_PR),
    revision: 1, createdAt: now, updatedAt: now,
  };
  await transaction.data.insertRepository(repository);
  return { repository, created: true };
}

async function publicPromptInTransaction(transaction: ControlPlaneTransaction, source: SourcePrompt) {
  const marker = await findMarker(transaction, null, `public-prompt:${source.slug}`);
  const found = await transaction.data.findPromptBySlug('public', null, source.slug);
  if (found) return found;
  if (marker?.state === 'tombstone' || marker?.state === 'disabled') return undefined;
  const now = isoNow();
  const id = createId();
  const asset: PromptAsset = {
    id, scope: 'public', repositoryId: null, slug: source.slug, title: source.title, role: source.role,
    content: source.content, enabled: true, revision: 1, sourcePublicId: null, sourcePublicRevision: null,
    createdAt: now, updatedAt: now,
  };
  await transaction.data.insertPrompt(asset);
  await putMarker(transaction, {
    repositoryId: null, seedKey: `public-prompt:${source.slug}`, resourceKind: 'prompt', resourceId: id,
    sourceDigest: source.digest, sourceRevision: 1, state: 'seeded',
  });
  return asset;
}

async function publicSkillInTransaction(transaction: ControlPlaneTransaction, source: SourceSkill) {
  const marker = await findMarker(transaction, null, `public-skill:${source.slug}`);
  const found = await transaction.data.findSkillBySlug('public', null, source.slug);
  if (found) return found;
  if (marker?.state === 'tombstone' || marker?.state === 'disabled') return undefined;
  const now = isoNow();
  const id = createId();
  const asset: SkillAsset = {
    id, scope: 'public', repositoryId: null, slug: source.slug, title: source.title, description: source.description,
    content: source.content, enabled: true, revision: 1, sourcePublicId: null, sourcePublicRevision: null,
    createdAt: now, updatedAt: now,
  };
  await transaction.data.insertSkill(asset);
  await putMarker(transaction, {
    repositoryId: null, seedKey: `public-skill:${source.slug}`, resourceKind: 'skill', resourceId: id,
    sourceDigest: source.digest, sourceRevision: 1, state: 'seeded',
  });
  return asset;
}

async function providerInTransaction(transaction: ControlPlaneTransaction, env: NodeJS.ProcessEnv) {
  const seedKey = 'provider:zhipu';
  const marker = await findMarker(transaction, null, seedKey);
  if (marker?.state === 'tombstone' || marker?.state === 'disabled') throw new ControlPlaneError('required_binding', 'The default Zhipu provider was explicitly removed.');
  const existing = marker?.resourceId
    ? await transaction.data.getProvider(marker.resourceId)
    : await transaction.data.findDefaultProviderByType('zhipu');
  if (existing) {
    return { provider: existing, created: false };
  }
  const now = isoNow();
  const id = createId();
  const baseUrl = env.ZAI_BASE_URL?.trim() || 'https://api.z.ai/api/paas/v4';
  const requestOptions: Record<string, string | number | boolean> = {};
  if (env.ZAI_REASONING_EFFORT?.trim()) requestOptions.reasoning_effort = env.ZAI_REASONING_EFFORT.trim();
  const provider: Provider = {
    id, type: 'zhipu', displayName: 'Zhipu', baseUrl, credentialRef: 'env:ZAI_API_KEY', requestOptions,
    embeddingEnabled: false, embeddingModel: null, embeddingDimension: null, embeddingBaseUrl: null,
    enabled: true, revision: 1, createdAt: now, updatedAt: now,
  };
  await transaction.data.insertProvider(provider);
  await putMarker(transaction, { repositoryId: null, seedKey, resourceKind: 'provider', resourceId: id, sourceDigest: contentDigest(`${baseUrl}|${JSON.stringify(requestOptions)}`), state: 'seeded' });
  return { provider, created: true };
}

async function modelInTransaction(transaction: ControlPlaneTransaction, provider: Provider, env: NodeJS.ProcessEnv) {
  const identifier = env.ZAI_MODEL?.trim() || 'glm-4.5-flash';
  const seedKey = `model:zhipu:${identifier}`;
  const marker = await findMarker(transaction, null, seedKey);
  if (marker?.state === 'tombstone' || marker?.state === 'disabled') throw new ControlPlaneError('required_binding', `Default model seed was explicitly removed: ${identifier}`);
  const existing = marker?.resourceId
    ? await transaction.data.getProviderModel(marker.resourceId)
    : await transaction.data.findProviderModelByIdentifier(provider.id, identifier);
  if (existing) {
    return { model: existing, created: false };
  }
  const now = isoNow();
  const id = createId();
  const model: ProviderModel = {
    id, providerId: provider.id, modelIdentifier: identifier, displayName: identifier,
    enabled: true, revision: 1, createdAt: now, updatedAt: now,
  };
  await transaction.data.insertProviderModel(model);
  await putMarker(transaction, { repositoryId: null, seedKey, resourceKind: 'provider_model', resourceId: id, sourceDigest: contentDigest(identifier), state: 'seeded' });
  return { model, created: true };
}

async function copyAssetsForRepository(transaction: ControlPlaneTransaction, repository: Repository, publicPrompts: PromptAsset[], publicSkills: SkillAsset[]) {
  const prompts: PromptAsset[] = [];
  let createdAny = false;
  for (const source of publicPrompts) {
    const definition = builtinPromptBySlug(source.slug);
    if (definition && !definition.newRuns) continue;
    const found = await transaction.data.findPromptBySlug('repository', repository.id, source.slug);
    if (found) { prompts.push(found); continue; }
    const marker = await findMarker(transaction, repository.id, `prompt:${source.slug}`);
    if (marker?.state === 'tombstone' || marker?.state === 'disabled') continue;
    const now = isoNow();
    const id = createId();
    const copy: PromptAsset = {
      id, scope: 'repository', repositoryId: repository.id, slug: source.slug, title: source.title,
      role: source.role, content: source.content, enabled: source.enabled, revision: 1,
      sourcePublicId: source.id, sourcePublicRevision: source.revision, createdAt: now, updatedAt: now,
    };
    await transaction.data.insertPrompt(copy);
    await putMarker(transaction, { repositoryId: repository.id, seedKey: `prompt:${source.slug}`, resourceKind: 'prompt', resourceId: id, sourceDigest: contentDigest(source.content), sourceRevision: source.revision, state: 'seeded' });
    createdAny = true;
    prompts.push(copy);
  }
  const skills: SkillAsset[] = [];
  for (const source of publicSkills) {
    const found = await transaction.data.findSkillBySlug('repository', repository.id, source.slug);
    if (found) { skills.push(found); continue; }
    const marker = await findMarker(transaction, repository.id, `skill:${source.slug}`);
    if (marker?.state === 'tombstone' || marker?.state === 'disabled') continue;
    const now = isoNow();
    const id = createId();
    const copy: SkillAsset = {
      id, scope: 'repository', repositoryId: repository.id, slug: source.slug, title: source.title,
      description: source.description, content: source.content, enabled: source.enabled, revision: 1,
      sourcePublicId: source.id, sourcePublicRevision: source.revision, createdAt: now, updatedAt: now,
    };
    await transaction.data.insertSkill(copy);
    await putMarker(transaction, { repositoryId: repository.id, seedKey: `skill:${source.slug}`, resourceKind: 'skill', resourceId: id, sourceDigest: contentDigest(source.content), sourceRevision: source.revision, state: 'seeded' });
    createdAny = true;
    skills.push(copy);
  }
  if (createdAny) await bumpRepository(transaction, repository.id);
  return { prompts, skills };
}

async function builtInCommand(transaction: ControlPlaneTransaction, repository: Repository, model: ProviderModel, name: 'review' | 'ci' | 'conflict', prompts: PromptAsset[], humanHelp: SkillAsset, shared: PromptAsset) {
  const found = await transaction.data.getCommandByName(repository.id, name);
  if (found) {
    const marker = await findMarker(transaction, repository.id, `command:${name}`);
    if (marker?.state !== 'seeded') return found.id;
    let nextRevision = found.revision;
    if (name === 'conflict' && found.permission === 'read_write') {
      await transaction.data.updateCommand(found.id, { permission: 'read_write_approval' }, isoNow());
      nextRevision += 1;
    }
    const auxiliaryRoles = name === 'review'
      ? ['stop-closeout']
      : ['repair-closeout', 'stop-closeout', ...(name === 'conflict' ? ['plan-mode'] : [])];
    const bound = await transaction.data.loadCommandBoundAssets(found.id);
    const boundRoles = new Set(bound.prompts.map(b => b.asset.role ?? ''));
    let nextPosition = Math.max(0, ...bound.prompts.map(b => b.binding.position)) + 1;
    const nextBindings = bound.prompts.map(b => b.binding);
    let added = false;
    for (const role of auxiliaryRoles) {
      if (boundRoles.has(role)) continue;
      const asset = prompts.find(value => value.role === role && value.enabled);
      if (!asset) throw new ControlPlaneError('required_binding', `Required bootstrap asset is unavailable for /${name}: ${role}`);
      nextBindings.push({ assetId: asset.id, position: nextPosition++, enabled: true, bindingKind: 'auxiliary' });
      added = true;
    }
    if (added) {
      await transaction.data.writeCommandBindings(found.id, nextBindings, found.skillBindings);
      const updatedCmd = await transaction.data.updateCommand(found.id, {}, isoNow());
      nextRevision = updatedCmd?.revision ?? nextRevision + 1;
      await bumpRepository(transaction, repository.id);
      await putMarker(transaction, {
        repositoryId: repository.id, seedKey: `command:${name}`, resourceKind: 'command', resourceId: found.id,
        sourceDigest: contentDigest(nextBindings.map(b => b.assetId).join(':')), sourceRevision: nextRevision, state: 'seeded',
      });
    }
    return found.id;
  }
  if (!model.enabled) throw new ControlPlaneError('required_binding', `Cannot bind disabled provider model to /${name}`);
  const marker = await findMarker(transaction, repository.id, `command:${name}`);
  if (marker?.state === 'tombstone' || marker?.state === 'disabled') throw new ControlPlaneError('required_binding', `Built-in command was explicitly removed: /${name}`);
  const mainRole = name === 'review' ? 'review' : name === 'ci' ? 'ci-repair' : 'conflict';
  const auxiliaryRoles = name === 'review'
    ? ['stop-closeout']
    : ['repair-closeout', 'stop-closeout', ...(name === 'conflict' ? ['plan-mode'] : [])];
  const main = prompts.find(asset => asset.role === mainRole && asset.enabled);
  const auxiliary = auxiliaryRoles.map(role => prompts.find(asset => asset.role === role && asset.enabled));
  if (!main || auxiliary.some(asset => !asset) || !shared.enabled || !humanHelp.enabled) throw new ControlPlaneError('required_binding', `Required bootstrap asset is unavailable for /${name}`);
  const now = isoNow();
  const id = createId();
  const permission = name === 'review' ? 'read_only' : name === 'conflict' ? 'read_write_approval' : 'read_write';
  await transaction.data.insertCommand({
    id, repositoryId: repository.id, slashName: name, displayName: name === 'ci' ? '/CI' : `/${name}`,
    description: `Built-in ${name} command`, executionType: name, permission, providerModelId: model.id,
    enabled: true, revision: 1, createdAt: now, updatedAt: now,
  });
  const promptBindings = [
    { assetId: main.id, position: 1, enabled: true, bindingKind: 'main' as const },
    ...auxiliary.map((asset, index) => ({ assetId: asset!.id, position: index + 2, enabled: true, bindingKind: 'auxiliary' as const })),
    { assetId: shared.id, position: auxiliary.length + 2, enabled: true, bindingKind: 'common' as const },
  ];
  await transaction.data.writeCommandBindings(id, promptBindings, [{ assetId: humanHelp.id, position: 1, enabled: true }]);
  await bumpRepository(transaction, repository.id);
  await putMarker(transaction, {
    repositoryId: repository.id, seedKey: `command:${name}`, resourceKind: 'command', resourceId: id,
    sourceDigest: contentDigest(`${main.id}:${auxiliary.map(asset => asset!.id).join(':')}:${shared.id}:${humanHelp.id}`), state: 'seeded',
  });
  return id;
}

async function conversationProfile(transaction: ControlPlaneTransaction, repository: Repository, model: ProviderModel, prompts: PromptAsset[], humanHelp: SkillAsset, shared: PromptAsset) {
  const found = await transaction.data.getConversationProfile(repository.id);
  if (found) {
    const marker = await findMarker(transaction, repository.id, 'conversation-profile');
    if (marker?.state !== 'seeded') return found.id;
    const bound = await transaction.data.loadProfileBoundAssets(found.id);
    if (bound.prompts.some(b => b.asset.role === 'stop-closeout')) return found.id;
    const stopCloseout = prompts.find(asset => asset.role === 'stop-closeout' && asset.enabled);
    if (!stopCloseout) throw new ControlPlaneError('required_binding', 'Required bootstrap asset is unavailable for Conversation Profile: stop-closeout');
    const nextPosition = Math.max(0, ...bound.prompts.map(b => b.binding.position)) + 1;
    const nextBindings = [...bound.prompts.map(b => b.binding), { assetId: stopCloseout.id, position: nextPosition, enabled: true, bindingKind: 'auxiliary' as const }];
    await transaction.data.writeProfileBindings(found.id, nextBindings, found.skillBindings);
    const updatedProfile = await transaction.data.updateConversationProfile(found.id, {
      displayName: found.displayName, providerModelId: found.providerModelId, enabled: found.enabled,
    }, isoNow());
    await bumpRepository(transaction, repository.id);
    await putMarker(transaction, {
      repositoryId: repository.id, seedKey: 'conversation-profile', resourceKind: 'conversation_profile', resourceId: found.id,
      sourceDigest: contentDigest(nextBindings.map(b => b.assetId).join(':')), sourceRevision: updatedProfile?.revision ?? found.revision + 1, state: 'seeded',
    });
    return found.id;
  }
  if (!model.enabled) throw new ControlPlaneError('required_binding', 'Cannot bind a disabled provider model to Conversation Profile.');
  const marker = await findMarker(transaction, repository.id, 'conversation-profile');
  if (marker?.state === 'tombstone' || marker?.state === 'disabled') throw new ControlPlaneError('required_binding', 'Conversation Profile was explicitly removed.');
  const main = prompts.find(asset => asset.role === 'conversation' && asset.enabled);
  const auxiliary = prompts.find(asset => asset.role === 'conversation-retry' && asset.enabled);
  const stopCloseout = prompts.find(asset => asset.role === 'stop-closeout' && asset.enabled);
  if (!main || !auxiliary || !stopCloseout || !shared.enabled || !humanHelp.enabled) {
    throw new ControlPlaneError('required_binding', 'Required bootstrap assets are unavailable for Conversation Profile.');
  }
  const now = isoNow();
  const id = createId();
  await transaction.data.insertConversationProfile({
    id, repositoryId: repository.id, displayName: 'Conversation', providerModelId: model.id,
    enabled: true, revision: 1, createdAt: now, updatedAt: now,
  });
  await transaction.data.writeProfileBindings(
    id,
    [
      { assetId: main.id, position: 1, enabled: true, bindingKind: 'main' },
      { assetId: auxiliary.id, position: 2, enabled: true, bindingKind: 'auxiliary' },
      { assetId: shared.id, position: 3, enabled: true, bindingKind: 'common' },
      { assetId: stopCloseout.id, position: 4, enabled: true, bindingKind: 'auxiliary' },
    ],
    [{ assetId: humanHelp.id, position: 1, enabled: true }],
  );
  await bumpRepository(transaction, repository.id);
  await putMarker(transaction, {
    repositoryId: repository.id, seedKey: 'conversation-profile', resourceKind: 'conversation_profile', resourceId: id,
    sourceDigest: contentDigest(`${main.id}:${auxiliary.id}:${shared.id}:${stopCloseout.id}:${humanHelp.id}`), state: 'seeded',
  });
  return id;
}

export async function bootstrapControlPlane(options: BootstrapOptions): Promise<BootstrapReport> {
  const operationRoot = options.operationRoot ?? defaultOperationRoot;
  const skillPath = options.humanHelpSkillPath ?? defaultHumanHelpSkillPath;
  const [promptSources, skillSource] = await Promise.all([sourcePrompts(operationRoot), sourceSkill(skillPath)]);
  const repositoryInputs: NonNullable<BootstrapOptions['repositories']> = options.repositories ?? (await discoverManagedRepositories(options.root)).map(fullName => ({ fullName }));
  const ownsDb = !options.controlPlaneDb;
  const db: ControlPlaneDb = options.controlPlaneDb ?? await openControlPlaneDb(options.root);
  try {
    return await lockBootstrap(options.root, async () => db.transaction(async transaction => {
      const publicPrompts: PromptAsset[] = [];
      for (const source of promptSources) {
        const prompt = await publicPromptInTransaction(transaction, source);
        if (prompt) publicPrompts.push(prompt);
      }
      const publicSkills: SkillAsset[] = [];
      const skill = await publicSkillInTransaction(transaction, skillSource);
      if (skill) publicSkills.push(skill);
      const providerSeed = await providerInTransaction(transaction, options.env ?? process.env);
      const modelSeed = await modelInTransaction(transaction, providerSeed.provider, options.env ?? process.env);
      const repositoryResults: BootstrapReport['repositoryResults'] = [];
      const repositories: Repository[] = [];
      for (const input of repositoryInputs) {
        const managed = await repositoryInTransaction(transaction, input);
        repositories.push(managed.repository);
        const copied = await copyAssetsForRepository(transaction, managed.repository, publicPrompts, publicSkills);
        const repoPrompts = await transaction.data.listPrompts({ scope: 'repository', repositoryId: managed.repository.id });
        const repoSkills = await transaction.data.listSkills({ scope: 'repository', repositoryId: managed.repository.id });
        const shared = copied.prompts.find(asset => asset.role === 'shared') ?? repoPrompts.find(asset => asset.role === 'shared');
        const humanHelp = copied.skills.find(asset => asset.slug === 'patchpaw-human-help') ?? repoSkills.find(asset => asset.slug === 'patchpaw-human-help');
        if (!shared || !humanHelp) throw new ControlPlaneError('required_binding', `Bootstrap copies are incomplete for ${managed.repository.fullNameNormalized}`);
        const commandIds = [
          await builtInCommand(transaction, managed.repository, modelSeed.model, 'review', copied.prompts, humanHelp, shared),
          await builtInCommand(transaction, managed.repository, modelSeed.model, 'ci', copied.prompts, humanHelp, shared),
          await builtInCommand(transaction, managed.repository, modelSeed.model, 'conflict', copied.prompts, humanHelp, shared),
        ];
        const profileId = await conversationProfile(transaction, managed.repository, modelSeed.model, copied.prompts, humanHelp, shared);
        const seededWorkflows = await seedDefaultWorkflowRulesInTransaction(transaction, managed.repository);
        const finalRepository = (await transaction.data.getRepositoryById(managed.repository.id))!;
        repositories[repositories.length - 1] = finalRepository;
        repositoryResults.push({ repository: finalRepository, created: managed.created, commandIds, profileId, workflowRuleIds: seededWorkflows.ruleIds });
      }
      await db.setMeta('bootstrap_version', CONTROL_PLANE_BOOTSTRAP_VERSION, transaction);
      await db.setMeta('bootstrap_completed_at', isoNow(), transaction);
      return {
        bootstrapVersion: CONTROL_PLANE_BOOTSTRAP_VERSION,
        migrationVersion: CONTROL_PLANE_MIGRATION_VERSION,
        repositories,
        publicPrompts,
        publicSkills,
        provider: providerSeed.provider,
        model: modelSeed.model,
        repositoryResults,
      };
    }));
  } finally { if (ownsDb) db.close(); }
}

export const bootstrap = bootstrapControlPlane;
