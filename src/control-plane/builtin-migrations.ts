import { ControlPlaneDb, isoNow, type ControlPlaneTransaction } from './db.ts';
import { ControlPlaneError } from './errors.ts';
import { bumpRepository, contentDigest, createId, findMarker, putMarker } from './common.ts';
import { builtinPromptByRole, builtinPromptBySlug, type BuiltinPromptDefinition } from './builtin-prompts.ts';
import { loadOperationSource } from '../operation/load.ts';
import type { Permission, PromptAsset } from './types.ts';

export type BuiltinAssetAction =
  | 'created'
  | 'already_present'
  | 'preserved_override'
  | 'preserved_disabled'
  | 'preserved_tombstone'
  | 'converged_legacy'
  | 'conflict'
  | 'skipped'
  | 'binding_added'
  | 'binding_removed'
  | 'binding_present'
  | 'command_permission_converged'
  | 'command_layout_converged';

export interface BuiltinMigrationAction {
  assetKey: string;
  kind: 'prompt' | 'binding' | 'command';
  scope: 'public' | 'repository';
  repositoryId: string | null;
  action: BuiltinAssetAction;
  detail?: string;
}

export interface BuiltinAssetMigrationReport {
  migrationId: string;
  description: string;
  appliedAt: string;
  actions: BuiltinMigrationAction[];
}

export interface BuiltinAssetMigrationOptions {
  operationRoot?: string;
  only?: readonly string[];
  force?: boolean;
}

interface BuiltinMigrationContext {
  sourceContent(definition: BuiltinPromptDefinition): Promise<string>;
}

interface BuiltinAssetMigration {
  id: string;
  description: string;
  apply(transaction: ControlPlaneTransaction, context: BuiltinMigrationContext): Promise<BuiltinMigrationAction[]>;
}

export const KNOWN_LEGACY_BUILTIN_CONTENT_DIGESTS: Readonly<Record<string, readonly string[]>> = {
  review: [
    '1ccaf4590c4a4913d2e95393f71985be4e76b0965b19d992bf274c3578fec559',
    '0aa7e9f1019dcedaf946e707587d18327779a9a6494cc130fe4d9750c30e854d',
  ],
  conflict: [
    'de5ba926f350e6fd0e62a3beda702ae431386507ec9efab93920df044b50888f',
    '4028e5715b4efc9d7105b9366ee063694cf18f3a246e010a8893b53e2b23c9d8',
    '2fd0feaa5ab9308fddbff951d6dac09a39704b125d1448688ce8a3a2a695f608',
  ],
  conversation: ['e9449c847f8274db059441c14e88fa430145c5ca0e8fe822f7708c708fa8f3ba'],
  'ci-repair': ['b1cd7145611e8e7a4cfc30b1cfdeb4b54b9a50c22c0a280c8277a374da7d068a'],
  'repair-completion': ['2386e39b776a4ddc6fcd9c694892a853418de512bc3d7b7c1b9a4547f6226c80'],
  'repair-closeout': ['4537e91542e403f950d127e4f2248bce6053953200ffafe74c6cd28f147806ba'],
  'repair-no-verification': ['2db09ee7493a057911e982853b7a59dc9b9031426e004960c2f4b36a7c98e72c'],
  'repair-verification-empty': ['b2560ec043093774f1576f11df97582737458432649295ad39afef6c71bec4fc'],
  'runtime-budget': ['982cfbc9684c808bc33c6ba483f9bce4d4ca13bd256c0183acd1970e43f5f1b6'],
} as const;

const OPAQUE_OUTPUT_PROMPT_KEYS = [
  'review', 'conflict', 'conversation', 'ci-repair', 'repair-completion',
  'repair-closeout', 'repair-no-verification', 'repair-verification-empty', 'runtime-budget',
] as const;

type BuiltinCommandName = 'review' | 'ci' | 'conflict';
type LayoutBindingKind = 'main' | 'common' | 'auxiliary';

interface CommandLayoutBinding { role: string; bindingKind: LayoutBindingKind; }
interface CommandLayoutVariant { id: string; permission: Permission | 'any'; bindings: readonly CommandLayoutBinding[]; }
interface BuiltinCommandLayout { current: (permission: string) => CommandLayoutVariant; historical: readonly CommandLayoutVariant[]; }

const binding = (role: string, bindingKind: LayoutBindingKind): CommandLayoutBinding => ({ role, bindingKind });

function currentPermission(value: string): Permission {
  if (value === 'read_only' || value === 'read_write' || value === 'read_write_approval') return value;
  return 'read_write';
}

const BUILTIN_COMMAND_LAYOUTS: Record<BuiltinCommandName, BuiltinCommandLayout> = {
  review: {
    current: permission => ({
      id: `review_current_${currentPermission(permission)}`,
      permission: currentPermission(permission),
      bindings: [
        binding('review', 'main'), binding('stop-closeout', 'auxiliary'),
        ...(permission === 'read_write_approval' ? [binding('plan-mode', 'auxiliary')] : []),
        binding('shared', 'common'),
      ],
    }),
    historical: [
      { id: 'review_v1_json_retry', permission: 'any', bindings: [
        binding('review', 'main'), binding('review-json-retry', 'auxiliary'), binding('stop-closeout', 'auxiliary'), binding('shared', 'common'),
      ] },
      { id: 'review_v1_json_retry_with_plan_mode_tail', permission: 'read_write_approval', bindings: [
        binding('review', 'main'), binding('review-json-retry', 'auxiliary'), binding('stop-closeout', 'auxiliary'),
        binding('shared', 'common'), binding('plan-mode', 'auxiliary'),
      ] },
    ],
  },
  ci: {
    current: permission => ({
      id: `ci_current_${currentPermission(permission)}`,
      permission: currentPermission(permission),
      bindings: [
        binding('ci-repair', 'main'), binding('repair-closeout', 'auxiliary'), binding('stop-closeout', 'auxiliary'),
        ...(permission === 'read_write_approval' ? [binding('plan-mode', 'auxiliary')] : []),
        binding('shared', 'common'),
      ],
    }),
    historical: [
      { id: 'ci_v1_verification', permission: 'read_write', bindings: [
        binding('ci-repair', 'main'), binding('repair-completion', 'auxiliary'), binding('repair-feedback', 'auxiliary'),
        binding('repair-no-verification', 'auxiliary'), binding('repair-verification-empty', 'auxiliary'),
        binding('repair-closeout', 'auxiliary'), binding('stop-closeout', 'auxiliary'), binding('shared', 'common'),
      ] },
      { id: 'ci_v1_verification_with_plan_mode_tail', permission: 'read_write_approval', bindings: [
        binding('ci-repair', 'main'), binding('repair-completion', 'auxiliary'), binding('repair-feedback', 'auxiliary'),
        binding('repair-no-verification', 'auxiliary'), binding('repair-verification-empty', 'auxiliary'),
        binding('repair-closeout', 'auxiliary'), binding('stop-closeout', 'auxiliary'), binding('shared', 'common'),
        binding('plan-mode', 'auxiliary'),
      ] },
    ],
  },
  conflict: {
    current: permission => ({
      id: `conflict_current_${currentPermission(permission)}`,
      permission: currentPermission(permission),
      bindings: [
        binding('conflict', 'main'), binding('repair-closeout', 'auxiliary'), binding('stop-closeout', 'auxiliary'),
        ...(permission === 'read_write_approval' ? [binding('plan-mode', 'auxiliary')] : []),
        binding('shared', 'common'),
      ],
    }),
    historical: [
      { id: 'conflict_v1_verification', permission: 'read_write', bindings: [
        binding('conflict', 'main'), binding('repair-completion', 'auxiliary'), binding('repair-feedback', 'auxiliary'),
        binding('repair-no-verification', 'auxiliary'), binding('repair-verification-empty', 'auxiliary'),
        binding('repair-closeout', 'auxiliary'), binding('stop-closeout', 'auxiliary'), binding('shared', 'common'),
      ] },
      { id: 'conflict_v1_verification_with_plan_mode_tail', permission: 'read_write_approval', bindings: [
        binding('conflict', 'main'), binding('repair-completion', 'auxiliary'), binding('repair-feedback', 'auxiliary'),
        binding('repair-no-verification', 'auxiliary'), binding('repair-verification-empty', 'auxiliary'),
        binding('repair-closeout', 'auxiliary'), binding('stop-closeout', 'auxiliary'), binding('shared', 'common'),
        binding('plan-mode', 'auxiliary'),
      ] },
      { id: 'conflict_v1_verification_with_plan_mode_before_shared', permission: 'read_write_approval', bindings: [
        binding('conflict', 'main'), binding('repair-completion', 'auxiliary'), binding('repair-feedback', 'auxiliary'),
        binding('repair-no-verification', 'auxiliary'), binding('repair-verification-empty', 'auxiliary'),
        binding('repair-closeout', 'auxiliary'), binding('stop-closeout', 'auxiliary'), binding('plan-mode', 'auxiliary'),
        binding('shared', 'common'),
      ] },
    ],
  },
};

function builtinConflict(message: string): never {
  throw new ControlPlaneError('invalid_configuration', message, 'builtin_asset');
}

async function sourceContent(definition: BuiltinPromptDefinition, operationRoot: string | undefined) {
  return loadOperationSource(definition.source, operationRoot);
}

async function promptBySlug(transaction: ControlPlaneTransaction, scope: PromptAsset['scope'], repositoryId: string | null, slug: string) {
  return transaction.data.findPromptBySlug(scope, repositoryId, slug);
}

async function activePromptWithRole(transaction: ControlPlaneTransaction, scope: PromptAsset['scope'], repositoryId: string | null, role: string) {
  return transaction.data.findActivePromptByRole(scope, repositoryId, role);
}

async function insertPublicPrompt(transaction: ControlPlaneTransaction, definition: BuiltinPromptDefinition, content: string) {
  const now = isoNow();
  const id = createId();
  const asset: PromptAsset = {
    id, scope: 'public', repositoryId: null, slug: definition.slug, title: definition.slug, role: definition.role,
    content, enabled: true, revision: 1, sourcePublicId: null, sourcePublicRevision: null, createdAt: now, updatedAt: now,
  };
  await transaction.data.insertPrompt(asset);
  await putMarker(transaction, {
    repositoryId: null, seedKey: `public-prompt:${definition.slug}`, resourceKind: 'prompt', resourceId: id,
    sourceDigest: contentDigest(content), sourceRevision: 1, state: 'seeded',
  });
  return asset;
}

async function ensurePublicBuiltinPrompt(
  transaction: ControlPlaneTransaction,
  definition: BuiltinPromptDefinition,
  content: string,
  actions: BuiltinMigrationAction[],
) {
  const asset = await promptBySlug(transaction, 'public', null, definition.slug);
  const marker = await findMarker(transaction, null, `public-prompt:${definition.slug}`);
  const record = (action: BuiltinAssetAction, detail?: string) => {
    actions.push({ assetKey: definition.key, kind: 'prompt', scope: 'public', repositoryId: null, action, ...(detail ? { detail } : {}) });
  };

  if (asset) {
    if (!marker) builtinConflict(`Public Prompt "${definition.slug}" exists without an ownership marker; refusing to adopt it.`);
    if (marker.resourceId && marker.resourceId !== asset.id) builtinConflict(`Public Prompt "${definition.slug}" marker points at a different asset; refusing to overwrite.`);
    if (asset.role !== definition.role) builtinConflict(`Public Prompt "${definition.slug}" has role "${asset.role ?? 'null'}"; expected "${definition.role}".`);
    if (!asset.enabled || marker.state === 'disabled') { record('preserved_disabled'); return undefined; }
    if (marker.state === 'tombstone') { record('preserved_tombstone'); return undefined; }
    if (marker.state === 'override') { record('preserved_override'); return asset; }
    record('already_present');
    return asset;
  }

  if (marker?.state === 'tombstone') { record('preserved_tombstone'); return undefined; }
  if (marker?.state === 'disabled') { record('preserved_disabled'); return undefined; }
  if (marker?.state === 'override') builtinConflict(`Public Prompt "${definition.slug}" is operator-owned but its asset is missing; refusing to recreate it.`);
  const collision = await activePromptWithRole(transaction, 'public', null, definition.role);
  if (collision) builtinConflict(`Public role "${definition.role}" is already held by "${collision.slug}"; refusing to overwrite it.`);
  const created = await insertPublicPrompt(transaction, definition, content);
  record('created');
  return created;
}

async function ensureRepositoryPlanModeCopy(
  transaction: ControlPlaneTransaction,
  definition: BuiltinPromptDefinition,
  repositoryId: string,
  publicAsset: PromptAsset,
  actions: BuiltinMigrationAction[],
) {
  const record = (action: BuiltinAssetAction, detail?: string) => {
    actions.push({ assetKey: definition.key, kind: 'prompt', scope: 'repository', repositoryId, action, ...(detail ? { detail } : {}) });
  };
  const asset = await promptBySlug(transaction, 'repository', repositoryId, definition.slug);
  const marker = await findMarker(transaction, repositoryId, `prompt:${definition.slug}`);

  if (asset) {
    if (!marker) builtinConflict(`Repository Prompt "${definition.slug}" exists without an ownership marker; refusing to adopt it.`);
    if (marker.resourceId && marker.resourceId !== asset.id) builtinConflict(`Repository Prompt "${definition.slug}" marker points at a different asset; refusing to overwrite.`);
    if (asset.role !== definition.role) builtinConflict(`Repository Prompt "${definition.slug}" has role "${asset.role ?? 'null'}"; expected "${definition.role}".`);
    if (!asset.enabled || marker.state === 'disabled') { record('preserved_disabled'); return undefined; }
    if (marker.state === 'tombstone') { record('preserved_tombstone'); return undefined; }
    if (marker.state === 'override') { record('preserved_override'); return asset; }
    record('already_present');
    return asset;
  }

  if (marker?.state === 'tombstone') { record('preserved_tombstone'); return undefined; }
  if (marker?.state === 'disabled') { record('preserved_disabled'); return undefined; }
  if (marker?.state === 'override') builtinConflict(`Repository Prompt "${definition.slug}" is operator-owned but its asset is missing; refusing to recreate it.`);
  const collision = await activePromptWithRole(transaction, 'repository', repositoryId, definition.role);
  if (collision) builtinConflict(`Repository role "${definition.role}" is already held by "${collision.slug}"; refusing to overwrite it.`);

  const now = isoNow();
  const id = createId();
  const created: PromptAsset = {
    id, scope: 'repository', repositoryId, slug: definition.slug, title: publicAsset.title, role: definition.role,
    content: publicAsset.content, enabled: true, revision: 1, sourcePublicId: publicAsset.id, sourcePublicRevision: publicAsset.revision,
    createdAt: now, updatedAt: now,
  };
  await transaction.data.insertPrompt(created);
  await putMarker(transaction, {
    repositoryId, seedKey: `prompt:${definition.slug}`, resourceKind: 'prompt', resourceId: id,
    sourceDigest: contentDigest(publicAsset.content), sourceRevision: publicAsset.revision, state: 'seeded',
  });
  await bumpRepository(transaction, repositoryId);
  record('created');
  return created;
}

async function convergeKnownLegacyPrompt(
  transaction: ControlPlaneTransaction,
  definition: BuiltinPromptDefinition,
  content: string,
  asset: PromptAsset,
  actions: BuiltinMigrationAction[],
) {
  const repositoryId = asset.repositoryId;
  const marker = await findMarker(transaction, repositoryId, repositoryId === null ? `public-prompt:${definition.slug}` : `prompt:${definition.slug}`);
  const record = (action: BuiltinAssetAction, detail?: string) => {
    actions.push({ assetKey: definition.key, kind: 'prompt', scope: asset.scope, repositoryId, action, ...(detail ? { detail } : {}) });
  };

  if (!marker) builtinConflict(`${asset.scope === 'public' ? 'Public' : 'Repository'} Prompt "${definition.slug}" exists without an ownership marker; refusing to adopt it.`);
  if (marker.resourceId && marker.resourceId !== asset.id) builtinConflict(`Prompt "${definition.slug}" marker points at a different asset; refusing to overwrite.`);
  if (asset.role !== definition.role) builtinConflict(`Prompt "${definition.slug}" has role "${asset.role ?? 'null'}"; expected "${definition.role}".`);
  if (!asset.enabled || marker.state === 'disabled') { record('preserved_disabled'); return; }
  if (marker.state === 'tombstone') { record('preserved_tombstone'); return; }

  const currentDigest = contentDigest(asset.content);
  const targetDigest = contentDigest(content);
  if (currentDigest === targetDigest) { record('already_present'); return; }
  if (!(KNOWN_LEGACY_BUILTIN_CONTENT_DIGESTS[definition.key] ?? []).includes(currentDigest)) {
    record(marker.state === 'override' ? 'preserved_override' : 'skipped', 'content digest is not a PatchPaw-known legacy version');
    return;
  }

  await transaction.data.updatePrompt(asset.id, { content }, isoNow());
  if (repositoryId) await bumpRepository(transaction, repositoryId);
  await putMarker(transaction, {
    repositoryId, seedKey: repositoryId === null ? `public-prompt:${definition.slug}` : `prompt:${definition.slug}`,
    resourceKind: 'prompt', resourceId: asset.id, sourceDigest: targetDigest, sourceRevision: marker.sourceRevision, state: marker.state,
  });
  record('converged_legacy', `${currentDigest} → ${targetDigest}`);
}

function hasExactLayout(
  rows: Array<{ role: string; slug: string; position: number; bindingKind: string; bindingEnabled: boolean; assetEnabled: boolean }>,
  layout: CommandLayoutVariant,
) {
  if (rows.length !== layout.bindings.length || rows.some(row => !row.bindingEnabled || !row.assetEnabled)) return false;
  return rows.every((row, index) => {
    const expected = layout.bindings[index];
    const definition = builtinPromptByRole(expected.role);
    return row.position === index + 1
      && row.role === expected.role
      && row.bindingKind === expected.bindingKind
      && definition?.role === row.role
      && definition.slug === row.slug
      && builtinPromptBySlug(row.slug)?.role === expected.role;
  });
}

async function convergeLegacyCommandLayout(
  transaction: ControlPlaneTransaction,
  repositoryId: string,
  commandName: keyof typeof BUILTIN_COMMAND_LAYOUTS,
  actions: BuiltinMigrationAction[],
) {
  const layout = BUILTIN_COMMAND_LAYOUTS[commandName];
  const command = await transaction.data.getCommandByName(repositoryId, commandName);
  if (!command) return;
  const bound = await transaction.data.loadCommandBoundAssets(command.id);
  const rows = bound.prompts.map(b => ({
    assetId: b.asset.id,
    position: b.binding.position,
    bindingEnabled: b.binding.enabled,
    bindingKind: b.binding.bindingKind,
    slug: b.asset.slug,
    role: b.asset.role ?? '',
    assetEnabled: b.asset.enabled,
  }));
  const legacyLayout = layout.historical.find(candidate =>
    (candidate.permission === 'any' || candidate.permission === command.permission) && hasExactLayout(rows, candidate));
  if (!legacyLayout) return;

  const marker = await findMarker(transaction, repositoryId, `command:${commandName}`);
  if (!marker) builtinConflict(`Built-in /${commandName} has no ownership marker; refusing to rewrite its Prompt bindings.`);
  if (marker.resourceId && marker.resourceId !== command.id) builtinConflict(`Built-in /${commandName} marker points at a different command; refusing to rewrite it.`);
  if (marker.state === 'disabled' || marker.state === 'tombstone') {
    actions.push({ assetKey: commandName, kind: 'command', scope: 'repository', repositoryId, action: 'skipped', detail: `/${commandName} is ${marker.state}` });
    return;
  }

  const targetLayout = layout.current(command.permission);
  const targetAssets = new Map<string, PromptAsset>();
  for (const targetBinding of targetLayout.bindings) {
    const role = targetBinding.role;
    const definition = builtinPromptByRole(role);
    const asset = await activePromptWithRole(transaction, 'repository', repositoryId, role);
    if (!definition || !definition.newRuns || !asset || builtinPromptBySlug(asset.slug)?.slug !== definition.slug || builtinPromptBySlug(asset.slug)?.role !== role) {
      actions.push({ assetKey: commandName, kind: 'command', scope: 'repository', repositoryId, action: 'skipped', detail: `required active Prompt role is unavailable: ${role}` });
      return;
    }
    targetAssets.set(role, asset);
  }

  const targetBindings = targetLayout.bindings.map((targetBinding, index) => {
    const asset = targetAssets.get(targetBinding.role);
    if (!asset) builtinConflict(`required active Prompt role is unavailable: ${targetBinding.role}`);
    return { assetId: asset.id, position: index + 1, enabled: true, bindingKind: targetBinding.bindingKind };
  });
  await transaction.data.writeCommandBindings(command.id, targetBindings, command.skillBindings);
  const updatedCommand = await transaction.data.updateCommand(command.id, {}, isoNow());
  await bumpRepository(transaction, repositoryId);
  await putMarker(transaction, {
    repositoryId, seedKey: `command:${commandName}`, resourceKind: 'command', resourceId: command.id,
    sourceDigest: contentDigest(targetBindings.map(b => b.assetId).join(':')),
    sourceRevision: updatedCommand?.revision ?? command.revision + 1,
    state: marker.state,
  });
  const currentRoles = new Set(targetLayout.bindings.map(targetBinding => targetBinding.role));
  for (const legacyBinding of legacyLayout.bindings) {
    if (!currentRoles.has(legacyBinding.role)) actions.push({ assetKey: commandName, kind: 'binding', scope: 'repository', repositoryId, action: 'binding_removed', detail: legacyBinding.role });
  }
  actions.push({ assetKey: commandName, kind: 'command', scope: 'repository', repositoryId, action: 'command_layout_converged', detail: `${legacyLayout.id} → ${targetLayout.id}` });
}

const OPAQUE_OUTPUT_MIGRATION: BuiltinAssetMigration = {
  id: 'builtin-assets-v2-opaque-output',
  description: 'Converge known legacy Prompt bodies and command bindings to the opaque-output new-run contract.',
  async apply(transaction, context) {
    const actions: BuiltinMigrationAction[] = [];
    const repositories = await transaction.data.listRepositories();
    for (const key of OPAQUE_OUTPUT_PROMPT_KEYS) {
      const definition = builtinPromptBySlug(key);
      if (!definition) builtinConflict(`The ${key} Prompt is missing from the builtin registry.`);
      const content = await context.sourceContent(definition);
      const publicAsset = await promptBySlug(transaction, 'public', null, definition.slug);
      if (publicAsset) await convergeKnownLegacyPrompt(transaction, definition, content, publicAsset, actions);
      for (const repository of repositories) {
        const asset = await promptBySlug(transaction, 'repository', repository.id, definition.slug);
        if (asset) await convergeKnownLegacyPrompt(transaction, definition, content, asset, actions);
      }
    }
    for (const repository of repositories) {
      await convergeLegacyCommandLayout(transaction, repository.id, 'review', actions);
      await convergeLegacyCommandLayout(transaction, repository.id, 'ci', actions);
      await convergeLegacyCommandLayout(transaction, repository.id, 'conflict', actions);
    }
    return actions;
  },
};

async function convergeSeededConflictCommand(
  transaction: ControlPlaneTransaction,
  repositoryId: string,
  definition: BuiltinPromptDefinition,
  planMode: PromptAsset,
  command: { id: string; permission: string; skillBindings: { assetId: string; position: number; enabled: boolean }[] },
  actions: BuiltinMigrationAction[],
) {
  const record = (kind: 'command' | 'binding', action: BuiltinAssetAction, detail?: string) => {
    actions.push({ assetKey: definition.key, kind, scope: 'repository', repositoryId, action, ...(detail ? { detail } : {}) });
  };
  const bound = await transaction.data.loadCommandBoundAssets(command.id);
  const planModeRows = bound.prompts.filter(row => row.asset.role === definition.role);
  const activePlanMode = planModeRows.some(row => row.binding.enabled && row.asset.enabled);

  if (planModeRows.length > 0 && !activePlanMode) {
    record('binding', 'skipped', 'inactive plan-mode binding preserved');
    return;
  }
  const permissionNeedsChange = command.permission === 'read_write';
  const bindingNeedsChange = planModeRows.length === 0;
  if (!permissionNeedsChange && !bindingNeedsChange) { record('binding', 'binding_present'); return; }

  if (permissionNeedsChange) {
    await transaction.data.updateCommand(command.id, { permission: 'read_write_approval' }, isoNow());
    record('command', 'command_permission_converged', 'read_write → read_write_approval');
  }
  if (bindingNeedsChange) {
    const existingBindings = [...bound.prompts].sort((left, right) => left.binding.position - right.binding.position).map(row => row.binding);
    const commonIndex = existingBindings.findIndex(row => row.bindingKind === 'common');
    const nextBindings = [...existingBindings];
    nextBindings.splice(commonIndex < 0 ? nextBindings.length : commonIndex, 0, {
      assetId: planMode.id, position: 0, enabled: true, bindingKind: 'auxiliary',
    });
    const reindexed = nextBindings.map((b, index) => ({ ...b, position: index + 1 }));
    await transaction.data.writeCommandBindings(command.id, reindexed, command.skillBindings);
    record('binding', 'binding_added');
  }
  if (bindingNeedsChange && !permissionNeedsChange) {
    await transaction.data.updateCommand(command.id, {}, isoNow());
  }
  await bumpRepository(transaction, repositoryId);
  const finalCommand = (await transaction.data.getCommand(command.id))!;
  await putMarker(transaction, {
    repositoryId, seedKey: 'command:conflict', resourceKind: 'command', resourceId: command.id,
    sourceDigest: contentDigest(finalCommand.promptBindings.map(b => b.assetId).join(':')),
    sourceRevision: finalCommand.revision, state: 'seeded',
  });
}

const PLAN_MODE_MIGRATION: BuiltinAssetMigration = {
  id: 'builtin-assets-v1-plan-mode',
  description: 'Install the plan-mode lifecycle Prompt and converge the system-owned read_write_approval contract.',
  async apply(transaction, context) {
    const definition = builtinPromptBySlug('plan-mode');
    if (!definition) builtinConflict('The plan-mode Prompt is missing from the builtin registry.');
    const actions: BuiltinMigrationAction[] = [];
    const content = await context.sourceContent(definition);
    const publicAsset = await ensurePublicBuiltinPrompt(transaction, definition, content, actions);
    if (!publicAsset) {
      actions.push({ assetKey: definition.key, kind: 'command', scope: 'repository', repositoryId: null, action: 'skipped', detail: 'public plan-mode Prompt is unavailable' });
      return actions;
    }
    const repositories = await transaction.data.listRepositories();
    for (const repository of repositories) {
      const command = await transaction.data.getCommandByName(repository.id, 'conflict');
      if (!command) {
        actions.push({ assetKey: definition.key, kind: 'command', scope: 'repository', repositoryId: repository.id, action: 'skipped', detail: 'no built-in /conflict command' });
        continue;
      }
      const commandMarker = await findMarker(transaction, repository.id, 'command:conflict');
      if (commandMarker?.state !== 'seeded') {
        actions.push({ assetKey: definition.key, kind: 'command', scope: 'repository', repositoryId: repository.id, action: 'preserved_override', detail: 'operator-owned /conflict' });
        continue;
      }
      const planMode = await ensureRepositoryPlanModeCopy(transaction, definition, repository.id, publicAsset, actions);
      if (!planMode) {
        actions.push({ assetKey: definition.key, kind: 'command', scope: 'repository', repositoryId: repository.id, action: 'skipped', detail: 'repository plan-mode Prompt is unavailable' });
        continue;
      }
      await convergeSeededConflictCommand(transaction, repository.id, definition, planMode, {
        id: command.id, permission: command.permission, skillBindings: command.skillBindings,
      }, actions);
    }
    return actions;
  },
};

export const BUILTIN_ASSET_MIGRATIONS: readonly BuiltinAssetMigration[] = [PLAN_MODE_MIGRATION, OPAQUE_OUTPUT_MIGRATION];
export const BUILTIN_ASSET_MIGRATION_IDS = BUILTIN_ASSET_MIGRATIONS.map(migration => migration.id);

export async function runBuiltinAssetMigrations(db: ControlPlaneDb, options: BuiltinAssetMigrationOptions = {}): Promise<BuiltinAssetMigrationReport[]> {
  const context: BuiltinMigrationContext = { sourceContent: definition => sourceContent(definition, options.operationRoot) };
  return db.transaction(async transaction => {
    const reports: BuiltinAssetMigrationReport[] = [];
    for (const migration of BUILTIN_ASSET_MIGRATIONS) {
      if (options.only && !options.only.includes(migration.id)) continue;
      if (!options.force && await transaction.data.hasBuiltinMigration(migration.id)) continue;
      const actions = await migration.apply(transaction, context);
      const report: BuiltinAssetMigrationReport = { migrationId: migration.id, description: migration.description, appliedAt: isoNow(), actions };
      await transaction.data.upsertBuiltinMigration(migration.id, report.appliedAt, report as unknown as Record<string, unknown>);
      reports.push(report);
    }
    return reports;
  });
}

export async function listBuiltinAssetMigrations(db: ControlPlaneDb) {
  const rows = await db.data.listBuiltinMigrations();
  return rows.map(row => ({
    id: row.id,
    appliedAt: row.appliedAt,
    report: parseBuiltinAssetMigrationReport(row.reportJson),
  }));
}

const BUILTIN_ASSET_ACTIONS: ReadonlySet<string> = new Set([
  'created', 'already_present', 'preserved_override', 'preserved_disabled', 'preserved_tombstone',
  'converged_legacy', 'conflict', 'skipped', 'binding_added', 'binding_removed', 'binding_present',
  'command_permission_converged', 'command_layout_converged',
]);
const BUILTIN_ASSET_KINDS: ReadonlySet<string> = new Set(['prompt', 'binding', 'command']);
const BUILTIN_ASSET_SCOPES: ReadonlySet<string> = new Set(['public', 'repository']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBuiltinMigrationAction(value: unknown): value is BuiltinMigrationAction {
  if (!isRecord(value) || typeof value.assetKey !== 'string' || typeof value.kind !== 'string' || !BUILTIN_ASSET_KINDS.has(value.kind)
      || typeof value.scope !== 'string' || !BUILTIN_ASSET_SCOPES.has(value.scope)
      || (value.repositoryId !== null && typeof value.repositoryId !== 'string')
      || typeof value.action !== 'string' || !BUILTIN_ASSET_ACTIONS.has(value.action)) return false;
  return value.detail === undefined || typeof value.detail === 'string';
}

function parseBuiltinAssetMigrationReport(raw: unknown): BuiltinAssetMigrationReport {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw) as unknown; }
    catch { throw new ControlPlaneError('invalid_configuration', 'Builtin asset migration report is not valid JSON.', 'builtin_asset_migrations'); }
  }
  if (!isRecord(value) || typeof value.migrationId !== 'string' || typeof value.description !== 'string'
      || typeof value.appliedAt !== 'string' || !Array.isArray(value.actions) || !value.actions.every(isBuiltinMigrationAction)) {
    throw new ControlPlaneError('invalid_configuration', 'Builtin asset migration report has an invalid shape.', 'builtin_asset_migrations');
  }
  return {
    migrationId: value.migrationId,
    description: value.description,
    appliedAt: value.appliedAt,
    actions: value.actions,
  };
}
