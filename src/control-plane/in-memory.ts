import type { PgQueryResult, PgRow } from '../db/pool.ts';
import {
  DEFAULT_REPOSITORY_ISSUES_ENABLED,
  DEFAULT_REPOSITORY_ISSUES_MAX_PER_PR,
  type BootstrapMarker,
  type BootstrapMarkerState,
  type Command,
  type ConversationProfile,
  type PromptAsset,
  type PromptBinding,
  type Provider,
  type ProviderModel,
  type Repository,
  type ScmConnection,
  type SkillAsset,
  type SkillBinding,
  type WorkflowRule,
  type WorkflowTriggerType,
} from './types.ts';
import type {
  ActorPermissionTier,
  GlobalAccessPolicy,
  GlobalActorPermission,
  RepositoryAccessPolicyRecord,
  RepositoryActorPermission,
} from '../db/auth-store.ts';
import type {
  MemoryAuthorityTier,
  MemoryItemRecord,
  MemoryItemStatus,
  MemoryScopeType,
} from '../db/memory-store.ts';
import type { BoundPromptRecord, BoundSkillRecord, ControlPlaneDataPort } from './data-port.ts';

interface StoredCommandPromptBinding extends PromptBinding {
  commandId: string;
}

interface StoredCommandSkillBinding extends SkillBinding {
  commandId: string;
}

interface StoredProfilePromptBinding extends PromptBinding {
  profileId: string;
}

interface StoredProfileSkillBinding extends SkillBinding {
  profileId: string;
}

export interface InMemoryControlPlaneState {
  meta: Map<string, string>;
  builtinMigrations: Map<string, { id: string; appliedAt: string; reportJson: Record<string, unknown> }>;
  repositories: Map<string, Repository>;
  scmConnections: Map<string, ScmConnection>;
  providers: Map<string, Provider>;
  providerModels: Map<string, ProviderModel>;
  prompts: Map<string, PromptAsset>;
  skills: Map<string, SkillAsset>;
  commands: Map<string, Omit<Command, 'promptBindings' | 'skillBindings'>>;
  commandPrompts: StoredCommandPromptBinding[];
  commandSkills: StoredCommandSkillBinding[];
  profiles: Map<string, Omit<ConversationProfile, 'promptBindings' | 'skillBindings'>>;
  profilePrompts: StoredProfilePromptBinding[];
  profileSkills: StoredProfileSkillBinding[];
  markers: Map<string, BootstrapMarker>;
  workflowRules: Map<string, WorkflowRule>;
  globalAccessPolicy: GlobalAccessPolicy | undefined;
  globalActorPermissions: Map<string, GlobalActorPermission>;
  accessPolicies: Map<string, RepositoryAccessPolicyRecord>;
  actorPermissions: Map<string, RepositoryActorPermission>;
  memoryItems: Map<string, MemoryItemRecord>;
}

export function createInMemoryControlPlaneState(): InMemoryControlPlaneState {
  return {
    meta: new Map(),
    builtinMigrations: new Map(),
    repositories: new Map(),
    scmConnections: new Map(),
    providers: new Map(),
    providerModels: new Map(),
    prompts: new Map(),
    skills: new Map(),
    commands: new Map(),
    commandPrompts: [],
    commandSkills: [],
    profiles: new Map(),
    profilePrompts: [],
    profileSkills: [],
    markers: new Map(),
    workflowRules: new Map(),
    globalAccessPolicy: undefined,
    globalActorPermissions: new Map(),
    accessPolicies: new Map(),
    actorPermissions: new Map(),
    memoryItems: new Map(),
  };
}

export function cloneInMemoryControlPlaneState(source: InMemoryControlPlaneState): InMemoryControlPlaneState {
  const cloneMap = <K, V>(map: Map<K, V>) => new Map([...map.entries()].map(([k, v]) => [k, structuredClone(v)]));
  return {
    meta: new Map(source.meta),
    builtinMigrations: cloneMap(source.builtinMigrations),
    repositories: cloneMap(source.repositories),
    scmConnections: cloneMap(source.scmConnections),
    providers: cloneMap(source.providers),
    providerModels: cloneMap(source.providerModels),
    prompts: cloneMap(source.prompts),
    skills: cloneMap(source.skills),
    commands: cloneMap(source.commands),
    commandPrompts: structuredClone(source.commandPrompts),
    commandSkills: structuredClone(source.commandSkills),
    profiles: cloneMap(source.profiles),
    profilePrompts: structuredClone(source.profilePrompts),
    profileSkills: structuredClone(source.profileSkills),
    markers: cloneMap(source.markers),
    workflowRules: cloneMap(source.workflowRules),
    globalAccessPolicy: source.globalAccessPolicy ? structuredClone(source.globalAccessPolicy) : undefined,
    globalActorPermissions: cloneMap(source.globalActorPermissions),
    accessPolicies: cloneMap(source.accessPolicies),
    actorPermissions: cloneMap(source.actorPermissions),
    memoryItems: cloneMap(source.memoryItems),
  };
}

function withRepositoryDefaults(repo: Repository): Repository {
  return {
    ...structuredClone(repo),
    issuesEnabled: repo.issuesEnabled ?? DEFAULT_REPOSITORY_ISSUES_ENABLED,
    issuesMaxPerPr: repo.issuesMaxPerPr ?? DEFAULT_REPOSITORY_ISSUES_MAX_PER_PR,
  };
}

function uniqueConstraintError(message: string): Error {
  return Object.assign(new Error(`duplicate key value violates unique constraint: ${message}`), { code: '23505' });
}

export class InMemoryControlPlaneDataPort implements ControlPlaneDataPort {
  constructor(public state: InMemoryControlPlaneState) {}

  async getMeta(key: string) {
    return this.state.meta.get(key);
  }

  async setMeta(key: string, value: string) {
    this.state.meta.set(key, value);
  }

  async hasBuiltinMigration(id: string) {
    return this.state.builtinMigrations.has(id);
  }

  async upsertBuiltinMigration(id: string, appliedAt: string, reportJson: Record<string, unknown>) {
    this.state.builtinMigrations.set(id, { id, appliedAt, reportJson: structuredClone(reportJson) });
  }

  async listBuiltinMigrations() {
    return [...this.state.builtinMigrations.values()]
      .sort((a, b) => a.appliedAt.localeCompare(b.appliedAt) || a.id.localeCompare(b.id))
      .map(item => structuredClone(item));
  }

  async getRepositoryById(id: string) {
    const found = this.state.repositories.get(id);
    return found ? withRepositoryDefaults(found) : undefined;
  }

  async getRepositoryByName(fullNameNormalized: string) {
    const needle = fullNameNormalized.trim().toLowerCase();
    for (const repo of this.state.repositories.values()) {
      if (repo.fullNameNormalized.toLowerCase() === needle && repo.scmKind === 'github') {
        return withRepositoryDefaults(repo);
      }
    }
    return undefined;
  }

  async getRepositoryByStorageKey(storageKey: string) {
    for (const repo of this.state.repositories.values()) {
      if (repo.storageKey === storageKey) return withRepositoryDefaults(repo);
    }
    return undefined;
  }

  async getRepositoryByRemote(connectionId: string, remoteProjectId: string) {
    for (const repo of this.state.repositories.values()) {
      if (repo.connectionId === connectionId && repo.remoteProjectId === remoteProjectId) {
        return withRepositoryDefaults(repo);
      }
    }
    return undefined;
  }

  async listRepositories() {
    return [...this.state.repositories.values()]
      .sort((a, b) => a.fullNameNormalized.localeCompare(b.fullNameNormalized))
      .map(item => withRepositoryDefaults(item));
  }

  async insertRepository(repo: Repository) {
    const needle = repo.fullNameNormalized.toLowerCase();
    for (const existing of this.state.repositories.values()) {
      if (existing.fullNameNormalized.toLowerCase() === needle) {
        throw uniqueConstraintError('repositories_full_name_lower_uidx');
      }
      if (repo.connectionId && repo.remoteProjectId && existing.connectionId === repo.connectionId && existing.remoteProjectId === repo.remoteProjectId) {
        throw uniqueConstraintError('repositories_connection_remote');
      }
    }
    this.state.repositories.set(repo.id, withRepositoryDefaults(repo));
  }

  async updateRepository(
    id: string,
    patch: Partial<Pick<Repository, 'displayName' | 'issuesEnabled' | 'issuesMaxPerPr'>>,
    updatedAt: string,
  ) {
    const existing = this.state.repositories.get(id);
    if (!existing) return undefined;
    const base = withRepositoryDefaults(existing);
    const next: Repository = {
      ...base,
      ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
      ...(patch.issuesEnabled !== undefined ? { issuesEnabled: patch.issuesEnabled } : {}),
      ...(patch.issuesMaxPerPr !== undefined ? { issuesMaxPerPr: patch.issuesMaxPerPr } : {}),
      revision: base.revision + 1,
      updatedAt,
    };
    this.state.repositories.set(id, next);
    return withRepositoryDefaults(next);
  }

  async bumpRepository(id: string, updatedAt: string) {
    const existing = this.state.repositories.get(id);
    if (!existing) return false;
    this.state.repositories.set(id, { ...existing, revision: existing.revision + 1, updatedAt });
    return true;
  }

  async countRepositoryRefs(id: string) {
    let count = 0;
    for (const p of this.state.prompts.values()) if (p.repositoryId === id) count++;
    for (const s of this.state.skills.values()) if (s.repositoryId === id) count++;
    for (const c of this.state.commands.values()) if (c.repositoryId === id) count++;
    for (const cp of this.state.profiles.values()) if (cp.repositoryId === id) count++;
    for (const w of this.state.workflowRules.values()) if (w.repositoryId === id) count++;
    return count;
  }

  async deleteRepository(id: string) {
    return this.state.repositories.delete(id);
  }

  async getScmConnection(id: string) {
    const found = this.state.scmConnections.get(id);
    return found ? structuredClone(found) : undefined;
  }

  async listScmConnections() {
    return [...this.state.scmConnections.values()]
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.instanceUrl.localeCompare(b.instanceUrl) || a.id.localeCompare(b.id))
      .map(item => structuredClone(item));
  }

  async insertScmConnection(conn: ScmConnection) {
    if (this.state.scmConnections.has(conn.id)) throw uniqueConstraintError('scm_connections_pkey');
    this.state.scmConnections.set(conn.id, structuredClone(conn));
  }

  async updateScmConnection(id: string, patch: Omit<ScmConnection, 'id' | 'createdAt' | 'revision' | 'updatedAt'>, updatedAt: string) {
    const existing = this.state.scmConnections.get(id);
    if (!existing) return undefined;
    const next: ScmConnection = {
      ...existing,
      ...structuredClone(patch),
      revision: (existing.revision ?? 1) + 1,
      updatedAt,
    };
    this.state.scmConnections.set(id, next);
    return structuredClone(next);
  }

  async countScmConnectionRepoRefs(id: string) {
    let count = 0;
    for (const repo of this.state.repositories.values()) if (repo.connectionId === id) count++;
    return count;
  }

  async deleteScmConnection(id: string) {
    return this.state.scmConnections.delete(id);
  }

  async getProvider(id: string) {
    const found = this.state.providers.get(id);
    return found ? structuredClone(found) : undefined;
  }

  async findDefaultProviderByType(type: Provider['type']) {
    const matches = [...this.state.providers.values()]
      .filter(p => p.type === type)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return matches[0] ? structuredClone(matches[0]) : undefined;
  }

  async listProviders() {
    return [...this.state.providers.values()]
      .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id))
      .map(item => structuredClone(item));
  }

  async insertProvider(provider: Provider) {
    this.state.providers.set(provider.id, structuredClone(provider));
  }

  async updateProvider(
    id: string,
    patch: Pick<Provider, 'type' | 'displayName' | 'baseUrl' | 'credentialRef' | 'requestOptions' | 'embeddingEnabled' | 'embeddingModel' | 'embeddingDimension' | 'embeddingBaseUrl' | 'enabled'>,
    updatedAt: string,
  ) {
    const existing = this.state.providers.get(id);
    if (!existing) return undefined;
    const next: Provider = {
      ...existing,
      ...structuredClone(patch),
      revision: existing.revision + 1,
      updatedAt,
    };
    this.state.providers.set(id, next);
    return structuredClone(next);
  }

  async countProviderRefs(id: string) {
    const modelIds = new Set<string>();
    let count = 0;
    for (const model of this.state.providerModels.values()) {
      if (model.providerId === id) {
        count++;
        modelIds.add(model.id);
      }
    }
    for (const cmd of this.state.commands.values()) if (modelIds.has(cmd.providerModelId)) count++;
    for (const prof of this.state.profiles.values()) if (modelIds.has(prof.providerModelId)) count++;
    return count;
  }

  async deleteProvider(id: string) {
    return this.state.providers.delete(id);
  }

  async getProviderModel(id: string) {
    const found = this.state.providerModels.get(id);
    return found ? structuredClone(found) : undefined;
  }

  async findProviderModelByIdentifier(providerId: string, modelIdentifier: string) {
    for (const model of this.state.providerModels.values()) {
      if (model.providerId === providerId && model.modelIdentifier === modelIdentifier) {
        return structuredClone(model);
      }
    }
    return undefined;
  }

  async listProviderModels(providerId: string) {
    return [...this.state.providerModels.values()]
      .filter(m => m.providerId === providerId)
      .sort((a, b) => a.modelIdentifier.localeCompare(b.modelIdentifier))
      .map(item => structuredClone(item));
  }

  async insertProviderModel(model: ProviderModel) {
    for (const existing of this.state.providerModels.values()) {
      if (existing.providerId === model.providerId && existing.modelIdentifier === model.modelIdentifier) {
        throw uniqueConstraintError('provider_models_provider_identifier_uidx');
      }
    }
    this.state.providerModels.set(model.id, structuredClone(model));
  }

  async updateProviderModel(id: string, patch: Pick<ProviderModel, 'modelIdentifier' | 'displayName' | 'enabled'>, updatedAt: string) {
    const existing = this.state.providerModels.get(id);
    if (!existing) return undefined;
    for (const other of this.state.providerModels.values()) {
      if (other.id !== id && other.providerId === existing.providerId && other.modelIdentifier === patch.modelIdentifier) {
        throw uniqueConstraintError('provider_models_provider_identifier_uidx');
      }
    }
    const next: ProviderModel = {
      ...existing,
      modelIdentifier: patch.modelIdentifier,
      displayName: patch.displayName,
      enabled: patch.enabled,
      revision: existing.revision + 1,
      updatedAt,
    };
    this.state.providerModels.set(id, next);
    return structuredClone(next);
  }

  async countProviderModelRefs(id: string) {
    let count = 0;
    for (const cmd of this.state.commands.values()) if (cmd.providerModelId === id) count++;
    for (const prof of this.state.profiles.values()) if (prof.providerModelId === id) count++;
    return count;
  }

  async deleteProviderModel(id: string) {
    return this.state.providerModels.delete(id);
  }

  async getProviderModelWithProvider(modelId: string) {
    const model = this.state.providerModels.get(modelId);
    if (!model) return undefined;
    const provider = this.state.providers.get(model.providerId);
    if (!provider) return undefined;
    return { model: structuredClone(model), provider: structuredClone(provider) };
  }

  private assertPromptConstraints(candidate: PromptAsset, ignoreId?: string) {
    for (const existing of this.state.prompts.values()) {
      if (existing.id === ignoreId) continue;
      if (existing.scope === candidate.scope && existing.repositoryId === candidate.repositoryId && existing.slug === candidate.slug) {
        throw uniqueConstraintError('prompt_slug_uidx');
      }
      if (
        candidate.enabled &&
        candidate.role !== null &&
        existing.enabled &&
        existing.role === candidate.role &&
        existing.scope === candidate.scope &&
        existing.repositoryId === candidate.repositoryId
      ) {
        throw uniqueConstraintError('prompt_active_role_uidx');
      }
    }
  }

  async getPrompt(id: string) {
    const found = this.state.prompts.get(id);
    return found ? structuredClone(found) : undefined;
  }

  async findPromptBySlug(scope: PromptAsset['scope'], repositoryId: string | null, slug: string) {
    for (const asset of this.state.prompts.values()) {
      if (asset.scope === scope && asset.repositoryId === (scope === 'public' ? null : repositoryId) && asset.slug === slug) {
        return structuredClone(asset);
      }
    }
    return undefined;
  }

  async findActivePromptByRole(scope: PromptAsset['scope'], repositoryId: string | null, role: string) {
    for (const asset of this.state.prompts.values()) {
      if (asset.scope === scope && asset.repositoryId === (scope === 'public' ? null : repositoryId) && asset.role === role && asset.enabled) {
        return structuredClone(asset);
      }
    }
    return undefined;
  }

  async listPrompts(filter: { scope?: PromptAsset['scope']; repositoryId?: string | null }) {
    return [...this.state.prompts.values()]
      .filter(asset => {
        if (filter.scope && asset.scope !== filter.scope) return false;
        if (filter.repositoryId === null && asset.repositoryId !== null) return false;
        if (filter.repositoryId && asset.repositoryId !== filter.repositoryId) return false;
        return true;
      })
      .sort((a, b) => a.slug.localeCompare(b.slug))
      .map(item => structuredClone(item));
  }

  async insertPrompt(asset: PromptAsset) {
    this.assertPromptConstraints(asset);
    this.state.prompts.set(asset.id, structuredClone(asset));
  }

  async updatePrompt(
    id: string,
    patch: Partial<Pick<PromptAsset, 'slug' | 'title' | 'role' | 'content' | 'enabled' | 'sourcePublicId' | 'sourcePublicRevision'>>,
    updatedAt: string,
  ) {
    const existing = this.state.prompts.get(id);
    if (!existing) return undefined;
    const next: PromptAsset = {
      ...existing,
      ...patch,
      revision: existing.revision + 1,
      updatedAt,
    };
    this.assertPromptConstraints(next, id);
    this.state.prompts.set(id, next);
    return structuredClone(next);
  }

  async countPromptBindings(id: string) {
    let count = 0;
    for (const b of this.state.commandPrompts) if (b.assetId === id) count++;
    for (const b of this.state.profilePrompts) if (b.assetId === id) count++;
    return count;
  }

  async deletePrompt(id: string) {
    return this.state.prompts.delete(id);
  }

  private assertSkillConstraints(candidate: SkillAsset, ignoreId?: string) {
    for (const existing of this.state.skills.values()) {
      if (existing.id === ignoreId) continue;
      if (existing.scope === candidate.scope && existing.repositoryId === candidate.repositoryId && existing.slug === candidate.slug) {
        throw uniqueConstraintError('skill_slug_uidx');
      }
    }
  }

  async getSkill(id: string) {
    const found = this.state.skills.get(id);
    return found ? structuredClone(found) : undefined;
  }

  async findSkillBySlug(scope: SkillAsset['scope'], repositoryId: string | null, slug: string) {
    for (const asset of this.state.skills.values()) {
      if (asset.scope === scope && asset.repositoryId === (scope === 'public' ? null : repositoryId) && asset.slug === slug) {
        return structuredClone(asset);
      }
    }
    return undefined;
  }

  async listSkills(filter: { scope?: SkillAsset['scope']; repositoryId?: string | null }) {
    return [...this.state.skills.values()]
      .filter(asset => {
        if (filter.scope && asset.scope !== filter.scope) return false;
        if (filter.repositoryId === null && asset.repositoryId !== null) return false;
        if (filter.repositoryId && asset.repositoryId !== filter.repositoryId) return false;
        return true;
      })
      .sort((a, b) => a.slug.localeCompare(b.slug))
      .map(item => structuredClone(item));
  }

  async insertSkill(asset: SkillAsset) {
    this.assertSkillConstraints(asset);
    this.state.skills.set(asset.id, structuredClone(asset));
  }

  async updateSkill(
    id: string,
    patch: Partial<Pick<SkillAsset, 'slug' | 'title' | 'description' | 'content' | 'enabled' | 'sourcePublicId' | 'sourcePublicRevision'>>,
    updatedAt: string,
  ) {
    const existing = this.state.skills.get(id);
    if (!existing) return undefined;
    const next: SkillAsset = {
      ...existing,
      ...patch,
      revision: existing.revision + 1,
      updatedAt,
    };
    this.assertSkillConstraints(next, id);
    this.state.skills.set(id, next);
    return structuredClone(next);
  }

  async countSkillBindings(id: string) {
    let count = 0;
    for (const b of this.state.commandSkills) if (b.assetId === id) count++;
    for (const b of this.state.profileSkills) if (b.assetId === id) count++;
    return count;
  }

  async deleteSkill(id: string) {
    return this.state.skills.delete(id);
  }

  async getCommand(id: string) {
    const found = this.state.commands.get(id);
    if (!found) return undefined;
    return { ...structuredClone(found), ...(await this.loadCommandBindings(id)) };
  }

  async getCommandByName(repositoryId: string, slashName: string) {
    const name = slashName.trim().replace(/^\/+/, '').toLowerCase();
    for (const cmd of this.state.commands.values()) {
      if (cmd.repositoryId === repositoryId && cmd.slashName === name) {
        return { ...structuredClone(cmd), ...(await this.loadCommandBindings(cmd.id)) };
      }
    }
    return undefined;
  }

  async listCommands(repositoryId: string) {
    const cmds = [...this.state.commands.values()]
      .filter(c => c.repositoryId === repositoryId)
      .sort((a, b) => a.slashName.localeCompare(b.slashName));
    return Promise.all(cmds.map(async cmd => ({ ...structuredClone(cmd), ...(await this.loadCommandBindings(cmd.id)) })));
  }

  async insertCommand(command: Omit<Command, 'promptBindings' | 'skillBindings'>) {
    for (const existing of this.state.commands.values()) {
      if (existing.repositoryId === command.repositoryId && existing.slashName === command.slashName) {
        throw uniqueConstraintError('commands_repository_slash_uidx');
      }
    }
    this.state.commands.set(command.id, structuredClone(command));
  }

  async updateCommand(
    id: string,
    patch: Partial<Pick<Command, 'slashName' | 'displayName' | 'description' | 'executionType' | 'permission' | 'providerModelId' | 'enabled'>>,
    updatedAt: string,
  ) {
    const existing = this.state.commands.get(id);
    if (!existing) return undefined;
    const nextSlash = patch.slashName ?? existing.slashName;
    for (const other of this.state.commands.values()) {
      if (other.id !== id && other.repositoryId === existing.repositoryId && other.slashName === nextSlash) {
        throw uniqueConstraintError('commands_repository_slash_uidx');
      }
    }
    const next = {
      ...existing,
      ...patch,
      revision: existing.revision + 1,
      updatedAt,
    };
    this.state.commands.set(id, next);
    return structuredClone(next);
  }

  async countCommandWorkflowRefs(id: string) {
    let count = 0;
    for (const rule of this.state.workflowRules.values()) if (rule.commandId === id) count++;
    return count;
  }

  async deleteCommand(id: string) {
    const deleted = this.state.commands.delete(id);
    if (deleted) {
      this.state.commandPrompts = this.state.commandPrompts.filter(b => b.commandId !== id);
      this.state.commandSkills = this.state.commandSkills.filter(b => b.commandId !== id);
    }
    return deleted;
  }

  async loadCommandBindings(commandId: string) {
    const promptBindings = this.state.commandPrompts
      .filter(b => b.commandId === commandId)
      .sort((a, b) => a.position - b.position)
      .map(({ commandId: _ignored, ...rest }) => structuredClone(rest));
    const skillBindings = this.state.commandSkills
      .filter(b => b.commandId === commandId)
      .sort((a, b) => a.position - b.position)
      .map(({ commandId: _ignored, ...rest }) => structuredClone(rest));
    return { promptBindings, skillBindings };
  }

  async writeCommandBindings(commandId: string, promptBindings: PromptBinding[], skillBindings: SkillBinding[]) {
    this.state.commandPrompts = this.state.commandPrompts.filter(b => b.commandId !== commandId);
    this.state.commandSkills = this.state.commandSkills.filter(b => b.commandId !== commandId);
    for (const b of promptBindings) this.state.commandPrompts.push({ ...structuredClone(b), commandId });
    for (const b of skillBindings) this.state.commandSkills.push({ ...structuredClone(b), commandId });
  }

  async loadCommandBoundAssets(commandId: string) {
    const { promptBindings, skillBindings } = await this.loadCommandBindings(commandId);
    const prompts: BoundPromptRecord[] = [];
    for (const binding of promptBindings) {
      const asset = this.state.prompts.get(binding.assetId);
      if (asset) prompts.push({ binding, asset: structuredClone(asset) });
    }
    const skills: BoundSkillRecord[] = [];
    for (const binding of skillBindings) {
      const asset = this.state.skills.get(binding.assetId);
      if (asset) skills.push({ binding, asset: structuredClone(asset) });
    }
    return { prompts, skills };
  }

  async getConversationProfile(repositoryId: string) {
    for (const profile of this.state.profiles.values()) {
      if (profile.repositoryId === repositoryId) {
        return { ...structuredClone(profile), ...(await this.loadProfileBindings(profile.id)) };
      }
    }
    return undefined;
  }

  async insertConversationProfile(profile: Omit<ConversationProfile, 'promptBindings' | 'skillBindings'>) {
    for (const existing of this.state.profiles.values()) {
      if (existing.repositoryId === profile.repositoryId) {
        throw uniqueConstraintError('conversation_profiles_repository_id_key');
      }
    }
    this.state.profiles.set(profile.id, structuredClone(profile));
  }

  async updateConversationProfile(
    id: string,
    patch: Pick<ConversationProfile, 'displayName' | 'providerModelId' | 'enabled'>,
    updatedAt: string,
  ) {
    const existing = this.state.profiles.get(id);
    if (!existing) return undefined;
    const next = { ...existing, ...patch, revision: existing.revision + 1, updatedAt };
    this.state.profiles.set(id, next);
    return structuredClone(next);
  }

  async loadProfileBindings(profileId: string) {
    const promptBindings = this.state.profilePrompts
      .filter(b => b.profileId === profileId)
      .sort((a, b) => a.position - b.position)
      .map(({ profileId: _ignored, ...rest }) => structuredClone(rest));
    const skillBindings = this.state.profileSkills
      .filter(b => b.profileId === profileId)
      .sort((a, b) => a.position - b.position)
      .map(({ profileId: _ignored, ...rest }) => structuredClone(rest));
    return { promptBindings, skillBindings };
  }

  async writeProfileBindings(profileId: string, promptBindings: PromptBinding[], skillBindings: SkillBinding[]) {
    this.state.profilePrompts = this.state.profilePrompts.filter(b => b.profileId !== profileId);
    this.state.profileSkills = this.state.profileSkills.filter(b => b.profileId !== profileId);
    for (const b of promptBindings) this.state.profilePrompts.push({ ...structuredClone(b), profileId });
    for (const b of skillBindings) this.state.profileSkills.push({ ...structuredClone(b), profileId });
  }

  async loadProfileBoundAssets(profileId: string) {
    const { promptBindings, skillBindings } = await this.loadProfileBindings(profileId);
    const prompts: BoundPromptRecord[] = [];
    for (const binding of promptBindings) {
      const asset = this.state.prompts.get(binding.assetId);
      if (asset) prompts.push({ binding, asset: structuredClone(asset) });
    }
    const skills: BoundSkillRecord[] = [];
    for (const binding of skillBindings) {
      const asset = this.state.skills.get(binding.assetId);
      if (asset) skills.push({ binding, asset: structuredClone(asset) });
    }
    return { prompts, skills };
  }

  async findMarker(repositoryId: string | null, seedKey: string) {
    for (const marker of this.state.markers.values()) {
      if (marker.repositoryId === repositoryId && marker.seedKey === seedKey) {
        return structuredClone(marker);
      }
    }
    return undefined;
  }

  async putMarker(input: {
    id: string;
    repositoryId: string | null;
    seedKey: string;
    resourceKind: string;
    resourceId: string | null;
    sourceDigest: string;
    sourceRevision?: number | null;
    state: BootstrapMarkerState;
    now: string;
  }) {
    const existing = await this.findMarker(input.repositoryId, input.seedKey);
    if (existing) {
      const next: BootstrapMarker = {
        ...existing,
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        sourceDigest: input.sourceDigest,
        sourceRevision: input.sourceRevision ?? null,
        state: input.state,
        updatedAt: input.now,
      };
      this.state.markers.set(existing.id, next);
      return structuredClone(next);
    }
    const created: BootstrapMarker = {
      id: input.id,
      repositoryId: input.repositoryId,
      seedKey: input.seedKey,
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      sourceDigest: input.sourceDigest,
      sourceRevision: input.sourceRevision ?? null,
      state: input.state,
      createdAt: input.now,
      updatedAt: input.now,
    };
    this.state.markers.set(created.id, created);
    return structuredClone(created);
  }

  async updateMarkersByResourceId(resourceId: string, state: BootstrapMarkerState, updatedAt: string, nullRepoOnly = false) {
    for (const [id, marker] of this.state.markers.entries()) {
      if (marker.resourceId !== resourceId) continue;
      if (nullRepoOnly && marker.repositoryId !== null) continue;
      this.state.markers.set(id, { ...marker, state, updatedAt });
    }
  }

  async getWorkflowRule(id: string) {
    const found = this.state.workflowRules.get(id);
    return found ? structuredClone(found) : undefined;
  }

  async getWorkflowRuleBySlug(repositoryId: string, slug: string) {
    for (const rule of this.state.workflowRules.values()) {
      if (rule.repositoryId === repositoryId && rule.slug === slug) return structuredClone(rule);
    }
    return undefined;
  }

  async listWorkflowRules(repositoryId: string) {
    return [...this.state.workflowRules.values()]
      .filter(rule => rule.repositoryId === repositoryId)
      .sort((a, b) => a.slug.localeCompare(b.slug))
      .map(item => structuredClone(item));
  }

  async listAllWorkflowRules() {
    return [...this.state.workflowRules.values()]
      .sort((a, b) => a.repositoryId.localeCompare(b.repositoryId) || a.slug.localeCompare(b.slug))
      .map(item => structuredClone(item));
  }

  async listEnabledWorkflowRules(repositoryId: string, triggerType?: WorkflowTriggerType) {
    return [...this.state.workflowRules.values()]
      .filter(rule => rule.repositoryId === repositoryId && rule.enabled && (!triggerType || rule.triggerType === triggerType))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.slug.localeCompare(b.slug))
      .map(item => structuredClone(item));
  }

  async insertWorkflowRule(rule: WorkflowRule) {
    for (const existing of this.state.workflowRules.values()) {
      if (existing.repositoryId === rule.repositoryId && existing.slug === rule.slug) {
        throw uniqueConstraintError('workflow_rules_repository_slug_uidx');
      }
    }
    this.state.workflowRules.set(rule.id, structuredClone(rule));
  }

  async updateWorkflowRule(
    id: string,
    patch: Pick<WorkflowRule, 'slug' | 'displayName' | 'description' | 'triggerType' | 'commandId' | 'enabled' | 'filters' | 'guardrails'>,
    updatedAt: string,
  ) {
    const existing = this.state.workflowRules.get(id);
    if (!existing) return undefined;
    for (const other of this.state.workflowRules.values()) {
      if (other.id !== id && other.repositoryId === existing.repositoryId && other.slug === patch.slug) {
        throw uniqueConstraintError('workflow_rules_repository_slug_uidx');
      }
    }
    const next: WorkflowRule = {
      ...existing,
      ...structuredClone(patch),
      revision: existing.revision + 1,
      updatedAt,
    };
    this.state.workflowRules.set(id, next);
    return structuredClone(next);
  }

  async deleteWorkflowRule(id: string) {
    return this.state.workflowRules.delete(id);
  }

  async getGlobalAccessPolicy() {
    return this.state.globalAccessPolicy ? structuredClone(this.state.globalAccessPolicy) : undefined;
  }

  async upsertGlobalAccessPolicy(allowStrangerLv0: boolean, now: string) {
    const existing = this.state.globalAccessPolicy;
    const next: GlobalAccessPolicy = {
      id: 'default',
      allowStrangerLv0,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.state.globalAccessPolicy = next;
    return structuredClone(next);
  }

  async listGlobalActorPermissions() {
    return [...this.state.globalActorPermissions.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.githubUserId.localeCompare(b.githubUserId))
      .map(item => structuredClone(item));
  }

  async getGlobalActorPermission(id: string) {
    const found = this.state.globalActorPermissions.get(id);
    return found ? structuredClone(found) : undefined;
  }

  async getGlobalActorPermissionByGithubUser(githubUserId: string) {
    for (const item of this.state.globalActorPermissions.values()) {
      if (item.githubUserId === githubUserId) return structuredClone(item);
    }
    return undefined;
  }

  async insertGlobalActorPermission(record: GlobalActorPermission) {
    for (const existing of this.state.globalActorPermissions.values()) {
      if (existing.githubUserId === record.githubUserId) {
        throw uniqueConstraintError('global_actor_permissions_user_uidx');
      }
    }
    this.state.globalActorPermissions.set(record.id, structuredClone(record));
  }

  async updateGlobalActorPermission(
    id: string,
    patch: { githubUserId?: string; loginCached?: string | null; tier?: ActorPermissionTier },
    updatedAt: string,
  ) {
    const existing = this.state.globalActorPermissions.get(id);
    if (!existing) return undefined;
    const nextUserId = patch.githubUserId ?? existing.githubUserId;
    for (const other of this.state.globalActorPermissions.values()) {
      if (other.id !== id && other.githubUserId === nextUserId) {
        throw uniqueConstraintError('global_actor_permissions_user_uidx');
      }
    }
    const next: GlobalActorPermission = {
      ...existing,
      githubUserId: nextUserId,
      loginCached: patch.loginCached === undefined ? existing.loginCached : patch.loginCached,
      tier: patch.tier ?? existing.tier,
      updatedAt,
    };
    this.state.globalActorPermissions.set(id, next);
    return structuredClone(next);
  }

  async deleteGlobalActorPermission(id: string) {
    return this.state.globalActorPermissions.delete(id);
  }

  async getAccessPolicy(repositoryId: string) {
    const found = this.state.accessPolicies.get(repositoryId);
    return found ? structuredClone(found) : undefined;
  }

  async upsertAccessPolicy(repositoryId: string, patch: { inheritGlobal: boolean; allowStrangerLv0: boolean }, now: string) {
    const existing = this.state.accessPolicies.get(repositoryId);
    const next: RepositoryAccessPolicyRecord = {
      repositoryId,
      inheritGlobal: patch.inheritGlobal,
      allowStrangerLv0: patch.allowStrangerLv0,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.state.accessPolicies.set(repositoryId, next);
    return structuredClone(next);
  }

  async listActorPermissions(repositoryId: string) {
    return [...this.state.actorPermissions.values()]
      .filter(item => item.repositoryId === repositoryId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.githubUserId.localeCompare(b.githubUserId))
      .map(item => structuredClone(item));
  }

  async getActorPermission(repositoryId: string, id: string) {
    const found = this.state.actorPermissions.get(id);
    return found && found.repositoryId === repositoryId ? structuredClone(found) : undefined;
  }

  async getActorPermissionByGithubUser(repositoryId: string, githubUserId: string) {
    for (const item of this.state.actorPermissions.values()) {
      if (item.repositoryId === repositoryId && item.githubUserId === githubUserId) {
        return structuredClone(item);
      }
    }
    return undefined;
  }

  async insertActorPermission(record: RepositoryActorPermission) {
    for (const existing of this.state.actorPermissions.values()) {
      if (existing.repositoryId === record.repositoryId && existing.githubUserId === record.githubUserId) {
        throw uniqueConstraintError('repository_actor_permissions_repo_user_uidx');
      }
    }
    this.state.actorPermissions.set(record.id, structuredClone(record));
  }

  async updateActorPermission(
    repositoryId: string,
    id: string,
    patch: { githubUserId?: string; loginCached?: string | null; tier?: ActorPermissionTier },
    updatedAt: string,
  ) {
    const existing = this.state.actorPermissions.get(id);
    if (!existing || existing.repositoryId !== repositoryId) return undefined;
    const nextUserId = patch.githubUserId ?? existing.githubUserId;
    for (const other of this.state.actorPermissions.values()) {
      if (other.id !== id && other.repositoryId === repositoryId && other.githubUserId === nextUserId) {
        throw uniqueConstraintError('repository_actor_permissions_repo_user_uidx');
      }
    }
    const next: RepositoryActorPermission = {
      ...existing,
      githubUserId: nextUserId,
      loginCached: patch.loginCached === undefined ? existing.loginCached : patch.loginCached,
      tier: patch.tier ?? existing.tier,
      updatedAt,
    };
    this.state.actorPermissions.set(id, next);
    return structuredClone(next);
  }

  async deleteActorPermission(repositoryId: string, id: string) {
    const existing = this.state.actorPermissions.get(id);
    if (!existing || existing.repositoryId !== repositoryId) return false;
    return this.state.actorPermissions.delete(id);
  }

  async listMemoryItems(filter: {
    scopeType: MemoryScopeType;
    scopeKey: string;
    status?: 'active' | 'deleted' | 'all';
    generation?: number;
  }) {
    return [...this.state.memoryItems.values()]
      .filter(item => {
        if (item.scopeType !== filter.scopeType || item.scopeKey !== filter.scopeKey) return false;
        if (filter.status && filter.status !== 'all' && item.status !== filter.status) return false;
        if (filter.generation !== undefined && item.generation !== filter.generation) return false;
        return true;
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.factKey.localeCompare(b.factKey))
      .map(item => structuredClone(item));
  }

  async getMemoryItem(id: string) {
    const found = this.state.memoryItems.get(id);
    return found ? structuredClone(found) : undefined;
  }

  async findActiveMemoryByFactKey(scopeType: MemoryScopeType, scopeKey: string, generation: number, factKey: string) {
    for (const item of this.state.memoryItems.values()) {
      if (
        item.scopeType === scopeType &&
        item.scopeKey === scopeKey &&
        item.generation === generation &&
        item.factKey === factKey &&
        item.status === 'active'
      ) {
        return structuredClone(item);
      }
    }
    return undefined;
  }

  async insertMemoryItem(item: MemoryItemRecord) {
    if (item.status === 'active') {
      const existing = await this.findActiveMemoryByFactKey(item.scopeType, item.scopeKey, item.generation, item.factKey);
      if (existing) throw uniqueConstraintError('memory_items_scope_fact_active_uidx');
    }
    this.state.memoryItems.set(item.id, structuredClone(item));
  }

  async updateMemoryItem(
    id: string,
    patch: {
      factKey?: string;
      kind?: string;
      authorityTier?: MemoryAuthorityTier;
      sourceActorId?: string | null;
      sourceRunId?: string | null;
      content?: string;
      keywords?: string[];
      embedding?: number[] | null;
      status?: MemoryItemStatus;
    },
    updatedAt: string,
  ) {
    const existing = this.state.memoryItems.get(id);
    if (!existing) return undefined;
    const next: MemoryItemRecord = {
      ...existing,
      ...(patch.factKey !== undefined ? { factKey: patch.factKey } : {}),
      ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
      ...(patch.authorityTier !== undefined ? { authorityTier: patch.authorityTier } : {}),
      ...(patch.sourceActorId !== undefined ? { sourceActorId: patch.sourceActorId } : {}),
      ...(patch.sourceRunId !== undefined ? { sourceRunId: patch.sourceRunId } : {}),
      ...(patch.content !== undefined ? { content: patch.content } : {}),
      ...(patch.keywords !== undefined ? { keywords: [...patch.keywords] } : {}),
      ...(patch.embedding !== undefined ? { embedding: patch.embedding ? [...patch.embedding] : null } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      updatedAt,
    };
    if (next.status === 'active') {
      for (const other of this.state.memoryItems.values()) {
        if (
          other.id !== id &&
          other.status === 'active' &&
          other.scopeType === next.scopeType &&
          other.scopeKey === next.scopeKey &&
          other.generation === next.generation &&
          other.factKey === next.factKey
        ) {
          throw uniqueConstraintError('memory_items_scope_fact_active_uidx');
        }
      }
    }
    this.state.memoryItems.set(id, next);
    return structuredClone(next);
  }

  async deleteMemoryItem(id: string) {
    return this.state.memoryItems.delete(id);
  }

  /**
   * Minimal SQL handler for unit tests (e.g. test/builtin-migrations.test.ts)
   * running without a PostgreSQL server. Production always uses PostgreSQL.
   */
  async executeTestSql(sqlText: string, args: Record<string, unknown> = {}): Promise<PgQueryResult> {
    const normalized = sqlText.replace(/\s+/g, ' ').trim();

    if (/^DELETE FROM command_prompts WHERE prompt_asset_id IN \(SELECT id FROM prompt_assets WHERE slug = '([^']+)'\)$/i.test(normalized)) {
      const slug = normalized.match(/slug = '([^']+)'/i)![1]!;
      const ids = new Set([...this.state.prompts.values()].filter(p => p.slug === slug).map(p => p.id));
      const before = this.state.commandPrompts.length;
      this.state.commandPrompts = this.state.commandPrompts.filter(b => !ids.has(b.assetId));
      return { rows: [], rowsAffected: before - this.state.commandPrompts.length };
    }
    if (/^DELETE FROM prompt_assets WHERE slug = '([^']+)'$/i.test(normalized)) {
      const slug = normalized.match(/slug = '([^']+)'/i)![1]!;
      let deleted = 0;
      for (const [id, p] of this.state.prompts.entries()) {
        if (p.slug === slug) { this.state.prompts.delete(id); deleted++; }
      }
      return { rows: [], rowsAffected: deleted };
    }
    if (/^DELETE FROM bootstrap_markers WHERE seed_key LIKE '%([^']+)%'$/i.test(normalized)) {
      const needle = normalized.match(/LIKE '%([^']+)%'/i)![1]!;
      let deleted = 0;
      for (const [id, m] of this.state.markers.entries()) {
        if (m.seedKey.includes(needle)) { this.state.markers.delete(id); deleted++; }
      }
      return { rows: [], rowsAffected: deleted };
    }
    if (/^DELETE FROM bootstrap_markers WHERE repository_id IS NULL AND seed_key = '([^']+)'$/i.test(normalized)) {
      const seedKey = normalized.match(/seed_key = '([^']+)'/i)![1]!;
      let deleted = 0;
      for (const [id, m] of this.state.markers.entries()) {
        if (m.repositoryId === null && m.seedKey === seedKey) { this.state.markers.delete(id); deleted++; }
      }
      return { rows: [], rowsAffected: deleted };
    }
    if (/^UPDATE commands SET permission = '([^']+)' WHERE slash_name = '([^']+)'$/i.test(normalized)) {
      const [, perm, slash] = normalized.match(/permission = '([^']+)' WHERE slash_name = '([^']+)'/i)!;
      let updated = 0;
      for (const [id, c] of this.state.commands.entries()) {
        if (c.slashName === slash) { this.state.commands.set(id, { ...c, permission: perm as Command['permission'] }); updated++; }
      }
      return { rows: [], rowsAffected: updated };
    }
    if (/^UPDATE commands SET permission = :permission WHERE id = :id$/i.test(normalized)) {
      const cmd = this.state.commands.get(String(args.id));
      if (!cmd) return { rows: [], rowsAffected: 0 };
      this.state.commands.set(cmd.id, { ...cmd, permission: String(args.permission) as Command['permission'] });
      return { rows: [], rowsAffected: 1 };
    }
    if (/^DELETE FROM command_prompts WHERE command_id = :command_id$/i.test(normalized)) {
      const before = this.state.commandPrompts.length;
      this.state.commandPrompts = this.state.commandPrompts.filter(b => b.commandId !== String(args.command_id));
      return { rows: [], rowsAffected: before - this.state.commandPrompts.length };
    }
    if (/^INSERT INTO command_prompts\(/i.test(normalized)) {
      this.state.commandPrompts.push({
        commandId: String(args.command_id),
        assetId: String(args.prompt_asset_id),
        position: Number(args.position),
        enabled: args.enabled === undefined ? true : Boolean(Number(args.enabled) === 1 || args.enabled === true),
        bindingKind: String(args.binding_kind) as PromptBinding['bindingKind'],
      });
      return { rows: [], rowsAffected: 1 };
    }
    if (/^INSERT INTO prompt_assets\(/i.test(normalized)) {
      const asset: PromptAsset = {
        id: String(args.id),
        scope: String(args.scope) as PromptAsset['scope'],
        repositoryId: args.repository_id == null ? null : String(args.repository_id),
        slug: String(args.slug),
        title: String(args.title),
        role: args.role == null ? null : String(args.role),
        content: String(args.content),
        enabled: true,
        revision: 1,
        sourcePublicId: null,
        sourcePublicRevision: null,
        createdAt: String(args.created_at),
        updatedAt: String(args.updated_at),
      };
      this.state.prompts.set(asset.id, asset);
      return { rows: [], rowsAffected: 1 };
    }
    if (/^INSERT INTO bootstrap_markers\(/i.test(normalized)) {
      const marker: BootstrapMarker = {
        id: String(args.id),
        repositoryId: args.repository_id == null ? null : String(args.repository_id),
        seedKey: String(args.seed_key),
        resourceKind: 'prompt',
        resourceId: args.resource_id == null ? null : String(args.resource_id),
        sourceDigest: String(args.source_digest),
        sourceRevision: 1,
        state: 'override',
        createdAt: String(args.created_at),
        updatedAt: String(args.updated_at),
      };
      this.state.markers.set(marker.id, marker);
      return { rows: [], rowsAffected: 1 };
    }
    if (/^UPDATE bootstrap_markers SET state = 'override', source_digest = 'manual' WHERE repository_id = :id AND seed_key = '([^']+)'$/i.test(normalized)) {
      const seedKey = normalized.match(/seed_key = '([^']+)'/i)![1]!;
      let updated = 0;
      for (const [id, m] of this.state.markers.entries()) {
        if (m.repositoryId === String(args.id) && m.seedKey === seedKey) {
          this.state.markers.set(id, { ...m, state: 'override', sourceDigest: 'manual' });
          updated++;
        }
      }
      return { rows: [], rowsAffected: updated };
    }
    if (/^SELECT prompt_asset_id FROM command_prompts WHERE command_id = :id ORDER BY position$/i.test(normalized)) {
      const rows: PgRow[] = this.state.commandPrompts
        .filter(b => b.commandId === String(args.id))
        .sort((a, b) => a.position - b.position)
        .map(b => ({ prompt_asset_id: b.assetId }));
      return { rows, rowsAffected: rows.length };
    }
    if (/^UPDATE command_prompts SET enabled = (?:0|false) WHERE prompt_asset_id IN \(SELECT id FROM prompt_assets WHERE slug = '([^']+)'\)$/i.test(normalized)) {
      const slug = normalized.match(/slug = '([^']+)'/i)![1]!;
      const ids = new Set([...this.state.prompts.values()].filter(p => p.slug === slug).map(p => p.id));
      let updated = 0;
      for (const b of this.state.commandPrompts) {
        if (ids.has(b.assetId)) { b.enabled = false; updated++; }
      }
      return { rows: [], rowsAffected: updated };
    }
    if (/^UPDATE prompt_assets SET enabled = (?:0|false) WHERE scope = 'repository' AND slug = '([^']+)'$/i.test(normalized)) {
      const slug = normalized.match(/slug = '([^']+)'/i)![1]!;
      let updated = 0;
      for (const [id, p] of this.state.prompts.entries()) {
        if (p.scope === 'repository' && p.slug === slug) {
          this.state.prompts.set(id, { ...p, enabled: false });
          updated++;
        }
      }
      return { rows: [], rowsAffected: updated };
    }
    throw new Error(`Unsupported SQL in InMemoryControlPlaneDataPort: ${normalized}`);
  }
}
