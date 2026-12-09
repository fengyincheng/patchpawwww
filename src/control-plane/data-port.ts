import type {
  BootstrapMarker,
  BootstrapMarkerState,
  Command,
  ConversationProfile,
  PromptAsset,
  PromptBinding,
  Provider,
  ProviderModel,
  Repository,
  ScmConnection,
  SkillAsset,
  SkillBinding,
  WorkflowRule,
  WorkflowTriggerType,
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

export interface BoundPromptRecord {
  binding: PromptBinding;
  asset: PromptAsset;
}

export interface BoundSkillRecord {
  binding: SkillBinding;
  asset: SkillAsset;
}

export interface ControlPlaneDataPort {
  // Meta & Migrations
  getMeta(key: string): Promise<string | undefined>;
  setMeta(key: string, value: string): Promise<void>;
  hasBuiltinMigration(id: string): Promise<boolean>;
  upsertBuiltinMigration(id: string, appliedAt: string, reportJson: Record<string, unknown>): Promise<void>;
  listBuiltinMigrations(): Promise<Array<{ id: string; appliedAt: string; reportJson: unknown }>>;

  // Repositories
  getRepositoryById(id: string): Promise<Repository | undefined>;
  getRepositoryByName(fullNameNormalized: string): Promise<Repository | undefined>;
  getRepositoryByStorageKey(storageKey: string): Promise<Repository | undefined>;
  getRepositoryByRemote(connectionId: string, remoteProjectId: string): Promise<Repository | undefined>;
  listRepositories(): Promise<Repository[]>;
  insertRepository(repo: Repository): Promise<void>;
  updateRepository(
    id: string,
    patch: Partial<Pick<Repository, 'displayName' | 'issuesEnabled' | 'issuesMaxPerPr'>>,
    updatedAt: string,
  ): Promise<Repository | undefined>;
  bumpRepository(id: string, updatedAt: string): Promise<boolean>;
  countRepositoryRefs(id: string): Promise<number>;
  deleteRepository(id: string): Promise<boolean>;

  // SCM Connections
  getScmConnection(id: string): Promise<ScmConnection | undefined>;
  listScmConnections(): Promise<ScmConnection[]>;
  insertScmConnection(conn: ScmConnection): Promise<void>;
  updateScmConnection(id: string, patch: Omit<ScmConnection, 'id' | 'createdAt' | 'revision' | 'updatedAt'>, updatedAt: string): Promise<ScmConnection | undefined>;
  countScmConnectionRepoRefs(id: string): Promise<number>;
  deleteScmConnection(id: string): Promise<boolean>;

  // Providers & Models
  getProvider(id: string): Promise<Provider | undefined>;
  findDefaultProviderByType(type: Provider['type']): Promise<Provider | undefined>;
  listProviders(): Promise<Provider[]>;
  insertProvider(provider: Provider): Promise<void>;
  updateProvider(
    id: string,
    patch: Pick<Provider, 'type' | 'displayName' | 'baseUrl' | 'credentialRef' | 'requestOptions' | 'embeddingEnabled' | 'embeddingModel' | 'embeddingDimension' | 'embeddingBaseUrl' | 'enabled'>,
    updatedAt: string,
  ): Promise<Provider | undefined>;
  countProviderRefs(id: string): Promise<number>;
  deleteProvider(id: string): Promise<boolean>;

  getProviderModel(id: string): Promise<ProviderModel | undefined>;
  findProviderModelByIdentifier(providerId: string, modelIdentifier: string): Promise<ProviderModel | undefined>;
  listProviderModels(providerId: string): Promise<ProviderModel[]>;
  insertProviderModel(model: ProviderModel): Promise<void>;
  updateProviderModel(
    id: string,
    patch: Pick<ProviderModel, 'modelIdentifier' | 'displayName' | 'enabled'>,
    updatedAt: string,
  ): Promise<ProviderModel | undefined>;
  countProviderModelRefs(id: string): Promise<number>;
  deleteProviderModel(id: string): Promise<boolean>;
  getProviderModelWithProvider(modelId: string): Promise<{ model: ProviderModel; provider: Provider } | undefined>;

  // Prompt Assets
  getPrompt(id: string): Promise<PromptAsset | undefined>;
  findPromptBySlug(scope: PromptAsset['scope'], repositoryId: string | null, slug: string): Promise<PromptAsset | undefined>;
  findActivePromptByRole(scope: PromptAsset['scope'], repositoryId: string | null, role: string): Promise<PromptAsset | undefined>;
  listPrompts(filter: { scope?: PromptAsset['scope']; repositoryId?: string | null }): Promise<PromptAsset[]>;
  insertPrompt(asset: PromptAsset): Promise<void>;
  updatePrompt(
    id: string,
    patch: Partial<Pick<PromptAsset, 'slug' | 'title' | 'role' | 'content' | 'enabled' | 'sourcePublicId' | 'sourcePublicRevision'>>,
    updatedAt: string,
  ): Promise<PromptAsset | undefined>;
  countPromptBindings(id: string): Promise<number>;
  deletePrompt(id: string): Promise<boolean>;

  // Skill Assets
  getSkill(id: string): Promise<SkillAsset | undefined>;
  findSkillBySlug(scope: SkillAsset['scope'], repositoryId: string | null, slug: string): Promise<SkillAsset | undefined>;
  listSkills(filter: { scope?: SkillAsset['scope']; repositoryId?: string | null }): Promise<SkillAsset[]>;
  insertSkill(asset: SkillAsset): Promise<void>;
  updateSkill(
    id: string,
    patch: Partial<Pick<SkillAsset, 'slug' | 'title' | 'description' | 'content' | 'enabled' | 'sourcePublicId' | 'sourcePublicRevision'>>,
    updatedAt: string,
  ): Promise<SkillAsset | undefined>;
  countSkillBindings(id: string): Promise<number>;
  deleteSkill(id: string): Promise<boolean>;

  // Commands & Conversation Profiles
  getCommand(id: string): Promise<Command | undefined>;
  getCommandByName(repositoryId: string, slashName: string): Promise<Command | undefined>;
  listCommands(repositoryId: string): Promise<Command[]>;
  insertCommand(command: Omit<Command, 'promptBindings' | 'skillBindings'>): Promise<void>;
  updateCommand(
    id: string,
    patch: Partial<Pick<Command, 'slashName' | 'displayName' | 'description' | 'executionType' | 'permission' | 'providerModelId' | 'enabled'>>,
    updatedAt: string,
  ): Promise<Omit<Command, 'promptBindings' | 'skillBindings'> | undefined>;
  countCommandWorkflowRefs(id: string): Promise<number>;
  deleteCommand(id: string): Promise<boolean>;
  loadCommandBindings(commandId: string): Promise<{ promptBindings: PromptBinding[]; skillBindings: SkillBinding[] }>;
  writeCommandBindings(commandId: string, promptBindings: PromptBinding[], skillBindings: SkillBinding[]): Promise<void>;
  loadCommandBoundAssets(commandId: string): Promise<{ prompts: BoundPromptRecord[]; skills: BoundSkillRecord[] }>;

  getConversationProfile(repositoryId: string): Promise<ConversationProfile | undefined>;
  insertConversationProfile(profile: Omit<ConversationProfile, 'promptBindings' | 'skillBindings'>): Promise<void>;
  updateConversationProfile(
    id: string,
    patch: Pick<ConversationProfile, 'displayName' | 'providerModelId' | 'enabled'>,
    updatedAt: string,
  ): Promise<Omit<ConversationProfile, 'promptBindings' | 'skillBindings'> | undefined>;
  loadProfileBindings(profileId: string): Promise<{ promptBindings: PromptBinding[]; skillBindings: SkillBinding[] }>;
  writeProfileBindings(profileId: string, promptBindings: PromptBinding[], skillBindings: SkillBinding[]): Promise<void>;
  loadProfileBoundAssets(profileId: string): Promise<{ prompts: BoundPromptRecord[]; skills: BoundSkillRecord[] }>;

  // Bootstrap Markers
  findMarker(repositoryId: string | null, seedKey: string): Promise<BootstrapMarker | undefined>;
  putMarker(input: {
    id: string;
    repositoryId: string | null;
    seedKey: string;
    resourceKind: string;
    resourceId: string | null;
    sourceDigest: string;
    sourceRevision?: number | null;
    state: BootstrapMarkerState;
    now: string;
  }): Promise<BootstrapMarker>;
  updateMarkersByResourceId(resourceId: string, state: BootstrapMarkerState, updatedAt: string, nullRepoOnly?: boolean): Promise<void>;

  // Workflow Rules
  getWorkflowRule(id: string): Promise<WorkflowRule | undefined>;
  getWorkflowRuleBySlug(repositoryId: string, slug: string): Promise<WorkflowRule | undefined>;
  listWorkflowRules(repositoryId: string): Promise<WorkflowRule[]>;
  listAllWorkflowRules(): Promise<WorkflowRule[]>;
  listEnabledWorkflowRules(repositoryId: string, triggerType?: WorkflowTriggerType): Promise<WorkflowRule[]>;
  insertWorkflowRule(rule: WorkflowRule): Promise<void>;
  updateWorkflowRule(
    id: string,
    patch: Pick<WorkflowRule, 'slug' | 'displayName' | 'description' | 'triggerType' | 'commandId' | 'enabled' | 'filters' | 'guardrails'>,
    updatedAt: string,
  ): Promise<WorkflowRule | undefined>;
  deleteWorkflowRule(id: string): Promise<boolean>;

  // Global & Repository Access Policies & Actor Permissions
  getGlobalAccessPolicy(): Promise<GlobalAccessPolicy | undefined>;
  upsertGlobalAccessPolicy(allowStrangerLv0: boolean, now: string): Promise<GlobalAccessPolicy>;
  listGlobalActorPermissions(): Promise<GlobalActorPermission[]>;
  getGlobalActorPermission(id: string): Promise<GlobalActorPermission | undefined>;
  getGlobalActorPermissionByGithubUser(githubUserId: string): Promise<GlobalActorPermission | undefined>;
  insertGlobalActorPermission(record: GlobalActorPermission): Promise<void>;
  updateGlobalActorPermission(
    id: string,
    patch: { githubUserId?: string; loginCached?: string | null; tier?: ActorPermissionTier },
    updatedAt: string,
  ): Promise<GlobalActorPermission | undefined>;
  deleteGlobalActorPermission(id: string): Promise<boolean>;

  getAccessPolicy(repositoryId: string): Promise<RepositoryAccessPolicyRecord | undefined>;
  upsertAccessPolicy(repositoryId: string, patch: { inheritGlobal: boolean; allowStrangerLv0: boolean }, now: string): Promise<RepositoryAccessPolicyRecord>;
  listActorPermissions(repositoryId: string): Promise<RepositoryActorPermission[]>;
  getActorPermission(repositoryId: string, id: string): Promise<RepositoryActorPermission | undefined>;
  getActorPermissionByGithubUser(repositoryId: string, githubUserId: string): Promise<RepositoryActorPermission | undefined>;
  insertActorPermission(record: RepositoryActorPermission): Promise<void>;
  updateActorPermission(
    repositoryId: string,
    id: string,
    patch: { githubUserId?: string; loginCached?: string | null; tier?: ActorPermissionTier },
    updatedAt: string,
  ): Promise<RepositoryActorPermission | undefined>;
  deleteActorPermission(repositoryId: string, id: string): Promise<boolean>;

  // Memory Items
  listMemoryItems(filter: {
    scopeType: MemoryScopeType;
    scopeKey: string;
    status?: 'active' | 'deleted' | 'all';
    generation?: number;
  }): Promise<MemoryItemRecord[]>;
  getMemoryItem(id: string): Promise<MemoryItemRecord | undefined>;
  findActiveMemoryByFactKey(scopeType: MemoryScopeType, scopeKey: string, generation: number, factKey: string): Promise<MemoryItemRecord | undefined>;
  insertMemoryItem(item: MemoryItemRecord): Promise<void>;
  updateMemoryItem(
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
  ): Promise<MemoryItemRecord | undefined>;
  deleteMemoryItem(id: string): Promise<boolean>;
}
