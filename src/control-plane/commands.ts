import { ControlPlaneDb, booleanValue, isoNow, numberValue, textValue, type ControlPlaneTransaction } from './db.ts';
import type { PgRow } from '../db/pool.ts';
import { assertExpectedRevision, ControlPlaneError, isDbConstraint, notFound } from './errors.ts';
import { assertBindingPositions, bumpRepository, createId, putMarker, normalizeCommandName } from './common.ts';
import { requireRepository } from './repositories.ts';
import { getProviderModel } from './providers.ts';
import type { Command, CommandInput, ConversationProfile, ConversationProfileInput, Permission, PromptBinding, SkillBinding } from './types.ts';

function promptBindingFromRow(row: PgRow): PromptBinding {
  return { assetId: textValue(row, 'prompt_asset_id'), position: numberValue(row, 'position'), enabled: booleanValue(row, 'enabled'), bindingKind: textValue(row, 'binding_kind') as PromptBinding['bindingKind'] };
}

function skillBindingFromRow(row: PgRow): SkillBinding {
  return { assetId: textValue(row, 'skill_asset_id'), position: numberValue(row, 'position'), enabled: booleanValue(row, 'enabled') };
}

function commandBaseFromRow(row: PgRow): Omit<Command, 'promptBindings' | 'skillBindings'> {
  return {
    id: textValue(row, 'id'), repositoryId: textValue(row, 'repository_id'), slashName: textValue(row, 'slash_name'),
    displayName: textValue(row, 'display_name'), description: textValue(row, 'description'), executionType: textValue(row, 'execution_type') as Command['executionType'],
    permission: textValue(row, 'permission') as Permission, providerModelId: textValue(row, 'provider_model_id'), enabled: booleanValue(row, 'enabled'),
    revision: numberValue(row, 'revision'), createdAt: textValue(row, 'created_at'), updatedAt: textValue(row, 'updated_at'),
  };
}

function profileBaseFromRow(row: PgRow): Omit<ConversationProfile, 'promptBindings' | 'skillBindings'> {
  return {
    id: textValue(row, 'id'), repositoryId: textValue(row, 'repository_id'), displayName: textValue(row, 'display_name'),
    providerModelId: textValue(row, 'provider_model_id'), enabled: booleanValue(row, 'enabled'), revision: numberValue(row, 'revision'),
    createdAt: textValue(row, 'created_at'), updatedAt: textValue(row, 'updated_at'),
  };
}

async function loadCommandBindings(executor: ControlPlaneDb | ControlPlaneTransaction, commandId: string) {
  return executor.data.loadCommandBindings(commandId);
}

async function loadProfileBindings(executor: ControlPlaneDb | ControlPlaneTransaction, profileId: string) {
  return executor.data.loadProfileBindings(profileId);
}

async function validateModelInTransaction(transaction: ControlPlaneTransaction, modelId: string) {
  const joined = await transaction.data.getProviderModelWithProvider(modelId);
  if (!joined || !joined.model.enabled || !joined.provider.enabled) {
    throw new ControlPlaneError('invalid_configuration', `Provider model is missing or disabled: ${modelId}`, 'provider_model_id');
  }
}

async function validatePromptBindings(transaction: ControlPlaneTransaction, repositoryId: string, bindings: PromptBinding[] | undefined) {
  if (!bindings) return;
  assertBindingPositions(bindings.map(binding => binding.position), 'prompt binding');
  if (new Set(bindings.map(binding => binding.assetId)).size !== bindings.length) throw new ControlPlaneError('binding_conflict', 'A prompt cannot be bound twice to one target.');
  for (const binding of bindings) {
    const asset = await transaction.data.getPrompt(binding.assetId);
    if (!asset || asset.scope !== 'repository' || asset.repositoryId !== repositoryId) throw new ControlPlaneError('invalid_configuration', `Prompt binding must reference a repository copy: ${binding.assetId}`);
    if (binding.enabled && !asset.enabled) throw new ControlPlaneError('required_binding', `Cannot enable a disabled prompt asset: ${binding.assetId}`);
  }
}

async function validateSkillBindings(transaction: ControlPlaneTransaction, repositoryId: string, bindings: SkillBinding[] | undefined) {
  if (!bindings) return;
  assertBindingPositions(bindings.map(binding => binding.position), 'skill binding');
  if (new Set(bindings.map(binding => binding.assetId)).size !== bindings.length) throw new ControlPlaneError('binding_conflict', 'A skill cannot be bound twice to one target.');
  for (const binding of bindings) {
    const asset = await transaction.data.getSkill(binding.assetId);
    if (!asset || asset.scope !== 'repository' || asset.repositoryId !== repositoryId) throw new ControlPlaneError('invalid_configuration', `Skill binding must reference a repository copy: ${binding.assetId}`);
    if (binding.enabled && !asset.enabled) throw new ControlPlaneError('required_binding', `Cannot enable a disabled skill asset: ${binding.assetId}`);
  }
}

function validateCommandCombination(input: Pick<CommandInput, 'executionType' | 'permission'>) {
  void input;
}

function requireMainPrompt(bindings: PromptBinding[] | undefined, enabled: boolean) {
  if (enabled && !(bindings ?? []).some(binding => binding.enabled && binding.bindingKind === 'main')) {
    throw new ControlPlaneError('required_binding', 'An enabled command requires an enabled main prompt binding.');
  }
}

export async function getCommand(db: ControlPlaneDb, id: string) {
  return db.data.getCommand(id);
}

export async function listCommands(db: ControlPlaneDb, repositoryId: string) {
  await requireRepository(db, repositoryId);
  return db.data.listCommands(repositoryId);
}

export async function getCommandByName(db: ControlPlaneDb, repositoryId: string, slashName: string) {
  return db.data.getCommandByName(repositoryId, slashName);
}

async function writeCommandBindings(transaction: ControlPlaneTransaction, commandId: string, repositoryId: string, promptBindings: PromptBinding[], skillBindings: SkillBinding[]) {
  await validatePromptBindings(transaction, repositoryId, promptBindings);
  await validateSkillBindings(transaction, repositoryId, skillBindings);
  await transaction.data.writeCommandBindings(commandId, promptBindings, skillBindings);
}

export async function createCommand(db: ControlPlaneDb, input: CommandInput) {
  validateCommandCombination(input);
  const slashName = normalizeCommandName(input.slashName);
  const enabled = input.enabled ?? true;
  const promptBindings = input.promptBindings ?? [];
  const skillBindings = input.skillBindings ?? [];
  requireMainPrompt(promptBindings, enabled);
  await requireRepository(db, input.repositoryId);
  const now = isoNow();
  const command: Command = {
    id: createId(), repositoryId: input.repositoryId, slashName, displayName: input.displayName.trim() || slashName,
    description: input.description?.trim() ?? '', executionType: input.executionType, permission: input.permission, providerModelId: input.providerModelId,
    enabled, revision: 1, promptBindings, skillBindings, createdAt: now, updatedAt: now,
  };
  try {
    await db.transaction(async transaction => {
      await validateModelInTransaction(transaction, command.providerModelId);
      await transaction.data.insertCommand(command);
      await writeCommandBindings(transaction, command.id, command.repositoryId, promptBindings, skillBindings);
      await bumpRepository(transaction, command.repositoryId);
      await putMarker(transaction, {
        repositoryId: command.repositoryId, seedKey: `command:${command.slashName}`, resourceKind: 'command', resourceId: command.id,
        sourceDigest: 'manual', sourceRevision: 1, state: 'override',
      });
    });
  } catch (error) {
    if (isDbConstraint(error)) throw new ControlPlaneError('slug_conflict', `Command already exists: ${command.slashName}`, 'slash_name');
    throw error;
  }
  return (await getCommand(db, command.id))!;
}

export async function updateCommand(db: ControlPlaneDb, id: string, patch: Partial<Omit<CommandInput, 'repositoryId'>> & { repositoryId?: string }, options: { expectedRevision?: number } = {}) {
  try {
    return await db.transaction(async transaction => {
      const current = await transaction.data.getCommand(id);
      if (!current) notFound('Command', id);
      assertExpectedRevision(current.revision, options.expectedRevision, 'Command');
      if (patch.repositoryId !== undefined && patch.repositoryId !== current.repositoryId) {
        throw new ControlPlaneError('invalid_configuration', 'A command cannot move between repositories.', 'repository_id');
      }
      const next = {
        repositoryId: current.repositoryId,
        slashName: patch.slashName === undefined ? current.slashName : normalizeCommandName(patch.slashName),
        displayName: patch.displayName?.trim() || current.displayName,
        description: patch.description?.trim() ?? current.description,
        executionType: patch.executionType ?? current.executionType,
        permission: patch.permission ?? current.permission,
        providerModelId: patch.providerModelId ?? current.providerModelId,
        enabled: patch.enabled ?? current.enabled,
        promptBindings: patch.promptBindings ?? current.promptBindings,
        skillBindings: patch.skillBindings ?? current.skillBindings,
      };
      validateCommandCombination(next);
      requireMainPrompt(next.promptBindings, next.enabled ?? true);
      await validateModelInTransaction(transaction, next.providerModelId);
      await writeCommandBindings(transaction, id, current.repositoryId, next.promptBindings, next.skillBindings);
      const updatedBase = await transaction.data.updateCommand(id, {
        slashName: next.slashName,
        displayName: next.displayName,
        description: next.description,
        executionType: next.executionType,
        permission: next.permission,
        providerModelId: next.providerModelId,
        enabled: next.enabled,
      }, isoNow());
      await bumpRepository(transaction, current.repositoryId);
      await putMarker(transaction, {
        repositoryId: current.repositoryId, seedKey: `command:${next.slashName}`, resourceKind: 'command', resourceId: id,
        sourceDigest: 'manual', sourceRevision: current.revision + 1, state: next.enabled ? 'override' : 'disabled',
      });
      if (next.slashName !== current.slashName) {
        await putMarker(transaction, {
          repositoryId: current.repositoryId, seedKey: `command:${current.slashName}`, resourceKind: 'command', resourceId: id,
          sourceDigest: 'manual', sourceRevision: current.revision, state: 'tombstone',
        });
      }
      return { ...updatedBase!, ...(await loadCommandBindings(transaction, id)) } as Command;
    });
  } catch (error) {
    if (isDbConstraint(error)) throw new ControlPlaneError('slug_conflict', 'Command slash name already exists in this repository.', 'slash_name');
    throw error;
  }
}

export async function deleteCommand(db: ControlPlaneDb, id: string, options: { expectedRevision?: number } = {}) {
  return db.transaction(async transaction => {
    const current = await transaction.data.getCommand(id);
    if (!current) notFound('Command', id);
    assertExpectedRevision(current.revision, options.expectedRevision, 'Command');
    const workflowRefs = await transaction.data.countCommandWorkflowRefs(id);
    if (workflowRefs > 0) {
      throw new ControlPlaneError('referenced_resource', `Command is still referenced by workflow rule(s): /${current.slashName}`);
    }
    await transaction.data.deleteCommand(id);
    await bumpRepository(transaction, current.repositoryId);
    await putMarker(transaction, {
      repositoryId: current.repositoryId, seedKey: `command:${current.slashName}`, resourceKind: 'command', resourceId: id,
      sourceDigest: 'manual', sourceRevision: current.revision, state: 'tombstone',
    });
    return true;
  });
}

export async function getConversationProfile(db: ControlPlaneDb, repositoryId: string) {
  return db.data.getConversationProfile(repositoryId);
}

async function writeProfileBindings(transaction: ControlPlaneTransaction, profileId: string, repositoryId: string, promptBindings: PromptBinding[], skillBindings: SkillBinding[]) {
  await validatePromptBindings(transaction, repositoryId, promptBindings);
  await validateSkillBindings(transaction, repositoryId, skillBindings);
  await transaction.data.writeProfileBindings(profileId, promptBindings, skillBindings);
}

export async function saveConversationProfile(db: ControlPlaneDb, input: ConversationProfileInput, options: { expectedRevision?: number } = {}) {
  await requireRepository(db, input.repositoryId);
  const promptBindings = input.promptBindings ?? [];
  const skillBindings = input.skillBindings ?? [];
  const existing = await getConversationProfile(db, input.repositoryId);
  if (input.enabled === false && !existing) throw new ControlPlaneError('required_binding', 'Every managed repository must retain an active Conversation Profile.');
  if (!(promptBindings.some(binding => binding.enabled && binding.bindingKind === 'main'))) throw new ControlPlaneError('required_binding', 'Conversation profile requires an enabled main prompt binding.');
  return db.transaction(async transaction => {
    await validateModelInTransaction(transaction, input.providerModelId);
    const now = isoNow();
    if (!existing) {
      const profile: ConversationProfile = {
        id: createId(), repositoryId: input.repositoryId, displayName: input.displayName.trim() || 'Conversation',
        providerModelId: input.providerModelId, enabled: input.enabled ?? true, revision: 1, promptBindings, skillBindings, createdAt: now, updatedAt: now,
      };
      await transaction.data.insertConversationProfile(profile);
      await writeProfileBindings(transaction, profile.id, profile.repositoryId, promptBindings, skillBindings);
      await bumpRepository(transaction, profile.repositoryId);
      await putMarker(transaction, {
        repositoryId: profile.repositoryId, seedKey: 'conversation-profile', resourceKind: 'conversation_profile', resourceId: profile.id,
        sourceDigest: 'manual', sourceRevision: 1, state: 'override',
      });
      return { ...profile };
    }
    assertExpectedRevision(existing.revision, options.expectedRevision, 'Conversation profile');
    if (existing.enabled && input.enabled === false) throw new ControlPlaneError('required_binding', 'Every managed repository must retain an active Conversation Profile.');
    const updatedBase = await transaction.data.updateConversationProfile(existing.id, {
      displayName: input.displayName.trim() || existing.displayName,
      providerModelId: input.providerModelId,
      enabled: input.enabled ?? existing.enabled,
    }, now);
    await writeProfileBindings(transaction, existing.id, existing.repositoryId, promptBindings, skillBindings);
    await bumpRepository(transaction, existing.repositoryId);
    await putMarker(transaction, {
      repositoryId: existing.repositoryId, seedKey: 'conversation-profile', resourceKind: 'conversation_profile', resourceId: existing.id,
      sourceDigest: 'manual', sourceRevision: existing.revision + 1, state: 'override',
    });
    return { ...updatedBase!, ...(await loadProfileBindings(transaction, existing.id)) } as ConversationProfile;
  });
}

export async function findModelForCommand(db: ControlPlaneDb, modelId: string) {
  return getProviderModel(db, modelId);
}

export { commandBaseFromRow, profileBaseFromRow, loadCommandBindings, loadProfileBindings, promptBindingFromRow, skillBindingFromRow };
