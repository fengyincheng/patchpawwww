import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { PatchPawDatabase } from '../db/pool.ts';
import {
  builtinAssetMigrations,
  commandPrompts,
  commands,
  commandSkills,
  bootstrapMarkers,
  controlPlaneMeta,
  conversationProfiles,
  globalAccessPolicies,
  globalActorPermissions,
  memoryItems,
  profilePrompts,
  profileSkills,
  promptAssets,
  providerModels,
  providers,
  repositories,
  repositoryAccessPolicies,
  repositoryActorPermissions,
  scmConnections,
  skillAssets,
  workflowRules,
} from '../db/schema.ts';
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
  type WorkflowRuleFilters,
  type WorkflowRuleGuardrails,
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

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function mapRepository(row: typeof repositories.$inferSelect): Repository {
  return {
    id: row.id,
    fullNameNormalized: row.fullNameNormalized,
    displayName: row.displayName,
    scmKind: row.scmKind as Repository['scmKind'],
    connectionId: row.connectionId ?? null,
    remoteProjectId: row.remoteProjectId ?? null,
    pathWithNamespace: row.pathWithNamespace ?? null,
    webUrl: row.webUrl ?? null,
    cloneUrl: row.cloneUrl ?? null,
    storageKey: row.storageKey,
    issuesEnabled: row.issuesEnabled ?? DEFAULT_REPOSITORY_ISSUES_ENABLED,
    issuesMaxPerPr: row.issuesMaxPerPr ?? DEFAULT_REPOSITORY_ISSUES_MAX_PER_PR,
    revision: row.revision,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function mapScmConnection(row: typeof scmConnections.$inferSelect): ScmConnection {
  return {
    id: row.id,
    kind: row.kind as ScmConnection['kind'],
    instanceUrl: row.instanceUrl,
    credentialRef: row.credentialRef ?? null,
    webhookMode: row.webhookMode as 'secret' | 'signing',
    webhookSecretRef: row.webhookSecretRef ?? null,
    botUserId: row.botUserId ?? null,
    botLogin: row.botLogin ?? null,
    projectIds: Array.isArray(row.projectIdsJson) ? row.projectIdsJson : [],
    enabled: row.enabled,
    revision: row.revision,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function mapProvider(row: typeof providers.$inferSelect): Provider {
  return {
    id: row.id,
    type: row.type as Provider['type'],
    displayName: row.displayName,
    baseUrl: row.baseUrl,
    credentialRef: row.credentialRef ?? null,
    requestOptions: (row.requestOptionsJson ?? {}) as Record<string, string | number | boolean>,
    embeddingEnabled: row.embeddingEnabled,
    embeddingModel: row.embeddingModel ?? null,
    embeddingDimension: row.embeddingDimension ?? null,
    embeddingBaseUrl: row.embeddingBaseUrl ?? null,
    enabled: row.enabled,
    revision: row.revision,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function mapProviderModel(row: typeof providerModels.$inferSelect): ProviderModel {
  return {
    id: row.id,
    providerId: row.providerId,
    modelIdentifier: row.modelIdentifier,
    displayName: row.displayName,
    enabled: row.enabled,
    revision: row.revision,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function mapPrompt(row: typeof promptAssets.$inferSelect): PromptAsset {
  return {
    id: row.id,
    scope: row.scope as PromptAsset['scope'],
    repositoryId: row.repositoryId ?? null,
    slug: row.slug,
    title: row.title,
    role: row.role ?? null,
    content: row.content,
    enabled: row.enabled,
    revision: row.revision,
    sourcePublicId: row.sourcePublicId ?? null,
    sourcePublicRevision: row.sourcePublicRevision ?? null,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function mapSkill(row: typeof skillAssets.$inferSelect): SkillAsset {
  return {
    id: row.id,
    scope: row.scope as SkillAsset['scope'],
    repositoryId: row.repositoryId ?? null,
    slug: row.slug,
    title: row.title,
    description: row.description,
    content: row.content,
    enabled: row.enabled,
    revision: row.revision,
    sourcePublicId: row.sourcePublicId ?? null,
    sourcePublicRevision: row.sourcePublicRevision ?? null,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function mapCommandBase(row: typeof commands.$inferSelect): Omit<Command, 'promptBindings' | 'skillBindings'> {
  return {
    id: row.id,
    repositoryId: row.repositoryId,
    slashName: row.slashName,
    displayName: row.displayName,
    description: row.description,
    executionType: row.executionType as Command['executionType'],
    permission: row.permission as Command['permission'],
    providerModelId: row.providerModelId,
    enabled: row.enabled,
    revision: row.revision,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function mapProfileBase(row: typeof conversationProfiles.$inferSelect): Omit<ConversationProfile, 'promptBindings' | 'skillBindings'> {
  return {
    id: row.id,
    repositoryId: row.repositoryId,
    displayName: row.displayName,
    providerModelId: row.providerModelId,
    enabled: row.enabled,
    revision: row.revision,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function mapMarker(row: typeof bootstrapMarkers.$inferSelect): BootstrapMarker {
  return {
    id: row.id,
    repositoryId: row.repositoryId ?? null,
    seedKey: row.seedKey,
    resourceKind: row.resourceKind,
    resourceId: row.resourceId ?? null,
    sourceDigest: row.sourceDigest,
    sourceRevision: row.sourceRevision ?? null,
    state: row.state as BootstrapMarkerState,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function mapWorkflowRule(row: typeof workflowRules.$inferSelect): WorkflowRule {
  const rawFilters = (row.filtersJson ?? {}) as Partial<WorkflowRuleFilters>;
  const rawGuardrails = (row.guardrailsJson ?? {}) as Partial<WorkflowRuleGuardrails>;
  return {
    id: row.id,
    repositoryId: row.repositoryId,
    slug: row.slug,
    displayName: row.displayName,
    description: row.description,
    triggerType: row.triggerType as WorkflowTriggerType,
    commandId: row.commandId,
    enabled: row.enabled,
    filters: {
      ignoreDraft: rawFilters.ignoreDraft ?? true,
      ignoreBotAuthors: rawFilters.ignoreBotAuthors ?? true,
      excludeAuthors: Array.isArray(rawFilters.excludeAuthors) ? rawFilters.excludeAuthors : [],
      baseBranches: Array.isArray(rawFilters.baseBranches) ? rawFilters.baseBranches : [],
      requireLabels: Array.isArray(rawFilters.requireLabels) ? rawFilters.requireLabels : [],
      excludeLabels: Array.isArray(rawFilters.excludeLabels) ? rawFilters.excludeLabels : [],
      allowForkPr: rawFilters.allowForkPr ?? false,
    },
    guardrails: {
      maxRunsPerPr: rawGuardrails.maxRunsPerPr === undefined ? null : rawGuardrails.maxRunsPerPr,
      cooldownSeconds: typeof rawGuardrails.cooldownSeconds === 'number' ? rawGuardrails.cooldownSeconds : 60,
      triggerOnBotPush: Boolean(rawGuardrails.triggerOnBotPush),
    },
    revision: row.revision,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function mapGlobalAccessPolicy(row: typeof globalAccessPolicies.$inferSelect): GlobalAccessPolicy {
  return {
    id: row.id,
    allowStrangerLv0: row.allowStrangerLv0,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function mapGlobalActorPermission(row: typeof globalActorPermissions.$inferSelect): GlobalActorPermission {
  return {
    id: row.id,
    githubUserId: row.githubUserId,
    loginCached: row.loginCached ?? null,
    tier: row.tier as ActorPermissionTier,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function mapAccessPolicy(row: typeof repositoryAccessPolicies.$inferSelect): RepositoryAccessPolicyRecord {
  return {
    repositoryId: row.repositoryId,
    inheritGlobal: row.inheritGlobal,
    allowStrangerLv0: row.allowStrangerLv0,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function mapActorPermission(row: typeof repositoryActorPermissions.$inferSelect): RepositoryActorPermission {
  return {
    id: row.id,
    repositoryId: row.repositoryId,
    githubUserId: row.githubUserId,
    loginCached: row.loginCached ?? null,
    tier: row.tier as ActorPermissionTier,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function mapMemoryItem(row: typeof memoryItems.$inferSelect): MemoryItemRecord {
  return {
    id: row.id,
    scopeType: row.scopeType as MemoryScopeType,
    scopeKey: row.scopeKey,
    generation: row.generation,
    factKey: row.factKey,
    kind: row.kind,
    authorityTier: row.authorityTier as MemoryAuthorityTier,
    sourceActorId: row.sourceActorId ?? null,
    sourceRunId: row.sourceRunId ?? null,
    content: row.content,
    keywords: Array.isArray(row.keywords) ? row.keywords : [],
    embedding: Array.isArray(row.embedding) ? row.embedding : null,
    status: row.status as MemoryItemStatus,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

export class PgControlPlaneDataPort implements ControlPlaneDataPort {
  constructor(private readonly db: PatchPawDatabase) {}

  async getMeta(key: string) {
    const rows = await this.db.select().from(controlPlaneMeta).where(eq(controlPlaneMeta.key, key));
    return rows[0]?.value;
  }

  async setMeta(key: string, value: string) {
    await this.db
      .insert(controlPlaneMeta)
      .values({ key, value })
      .onConflictDoUpdate({ target: controlPlaneMeta.key, set: { value } });
  }

  async hasBuiltinMigration(id: string) {
    const rows = await this.db
      .select({ id: builtinAssetMigrations.id })
      .from(builtinAssetMigrations)
      .where(eq(builtinAssetMigrations.id, id));
    return rows.length > 0;
  }

  async upsertBuiltinMigration(id: string, appliedAt: string, reportJson: Record<string, unknown>) {
    await this.db
      .insert(builtinAssetMigrations)
      .values({ id, appliedAt: new Date(appliedAt), reportJson })
      .onConflictDoUpdate({
        target: builtinAssetMigrations.id,
        set: { appliedAt: new Date(appliedAt), reportJson },
      });
  }

  async listBuiltinMigrations() {
    const rows = await this.db
      .select()
      .from(builtinAssetMigrations)
      .orderBy(asc(builtinAssetMigrations.appliedAt), asc(builtinAssetMigrations.id));
    return rows.map(row => ({ id: row.id, appliedAt: iso(row.appliedAt), reportJson: row.reportJson }));
  }

  async getRepositoryById(id: string) {
    const rows = await this.db.select().from(repositories).where(eq(repositories.id, id));
    return rows[0] ? mapRepository(rows[0]) : undefined;
  }

  async getRepositoryByName(fullNameNormalized: string) {
    const normalized = fullNameNormalized.trim().toLowerCase();
    const rows = await this.db
      .select()
      .from(repositories)
      .where(and(sql`lower(${repositories.fullNameNormalized}) = ${normalized}`, eq(repositories.scmKind, 'github')));
    return rows[0] ? mapRepository(rows[0]) : undefined;
  }

  async getRepositoryByStorageKey(storageKey: string) {
    const rows = await this.db.select().from(repositories).where(eq(repositories.storageKey, storageKey));
    return rows[0] ? mapRepository(rows[0]) : undefined;
  }

  async getRepositoryByRemote(connectionId: string, remoteProjectId: string) {
    const rows = await this.db
      .select()
      .from(repositories)
      .where(and(eq(repositories.connectionId, connectionId), eq(repositories.remoteProjectId, remoteProjectId)));
    return rows[0] ? mapRepository(rows[0]) : undefined;
  }

  async listRepositories() {
    const rows = await this.db.select().from(repositories).orderBy(asc(repositories.fullNameNormalized));
    return rows.map(mapRepository);
  }

  async insertRepository(repo: Repository) {
    await this.db.insert(repositories).values({
      id: repo.id,
      fullNameNormalized: repo.fullNameNormalized,
      displayName: repo.displayName,
      scmKind: repo.scmKind,
      connectionId: repo.connectionId,
      remoteProjectId: repo.remoteProjectId,
      pathWithNamespace: repo.pathWithNamespace,
      webUrl: repo.webUrl,
      cloneUrl: repo.cloneUrl,
      storageKey: repo.storageKey,
      issuesEnabled: repo.issuesEnabled,
      issuesMaxPerPr: repo.issuesMaxPerPr,
      revision: repo.revision,
      createdAt: new Date(repo.createdAt),
      updatedAt: new Date(repo.updatedAt),
    });
  }

  async updateRepository(
    id: string,
    patch: Partial<Pick<Repository, 'displayName' | 'issuesEnabled' | 'issuesMaxPerPr'>>,
    updatedAt: string,
  ) {
    const rows = await this.db
      .update(repositories)
      .set({
        ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
        ...(patch.issuesEnabled !== undefined ? { issuesEnabled: patch.issuesEnabled } : {}),
        ...(patch.issuesMaxPerPr !== undefined ? { issuesMaxPerPr: patch.issuesMaxPerPr } : {}),
        revision: sql`${repositories.revision} + 1`,
        updatedAt: new Date(updatedAt),
      })
      .where(eq(repositories.id, id))
      .returning();
    return rows[0] ? mapRepository(rows[0]) : undefined;
  }

  async bumpRepository(id: string, updatedAt: string) {
    const rows = await this.db
      .update(repositories)
      .set({ revision: sql`${repositories.revision} + 1`, updatedAt: new Date(updatedAt) })
      .where(eq(repositories.id, id))
      .returning({ id: repositories.id });
    return rows.length > 0;
  }

  async countRepositoryRefs(id: string) {
    const [p, s, c, cp, w] = await Promise.all([
      this.db.select({ c: sql<number>`count(*)::int` }).from(promptAssets).where(eq(promptAssets.repositoryId, id)),
      this.db.select({ c: sql<number>`count(*)::int` }).from(skillAssets).where(eq(skillAssets.repositoryId, id)),
      this.db.select({ c: sql<number>`count(*)::int` }).from(commands).where(eq(commands.repositoryId, id)),
      this.db.select({ c: sql<number>`count(*)::int` }).from(conversationProfiles).where(eq(conversationProfiles.repositoryId, id)),
      this.db.select({ c: sql<number>`count(*)::int` }).from(workflowRules).where(eq(workflowRules.repositoryId, id)),
    ]);
    return (p[0]?.c ?? 0) + (s[0]?.c ?? 0) + (c[0]?.c ?? 0) + (cp[0]?.c ?? 0) + (w[0]?.c ?? 0);
  }

  async deleteRepository(id: string) {
    const rows = await this.db.delete(repositories).where(eq(repositories.id, id)).returning({ id: repositories.id });
    return rows.length > 0;
  }

  async getScmConnection(id: string) {
    const rows = await this.db.select().from(scmConnections).where(eq(scmConnections.id, id));
    return rows[0] ? mapScmConnection(rows[0]) : undefined;
  }

  async listScmConnections() {
    const rows = await this.db
      .select()
      .from(scmConnections)
      .orderBy(asc(scmConnections.kind), asc(scmConnections.instanceUrl), asc(scmConnections.id));
    return rows.map(mapScmConnection);
  }

  async insertScmConnection(conn: ScmConnection) {
    await this.db.insert(scmConnections).values({
      id: conn.id,
      kind: conn.kind,
      instanceUrl: conn.instanceUrl,
      credentialRef: conn.credentialRef,
      webhookMode: conn.webhookMode,
      webhookSecretRef: conn.webhookSecretRef,
      botUserId: conn.botUserId,
      botLogin: conn.botLogin,
      projectIdsJson: conn.projectIds,
      enabled: conn.enabled,
      revision: conn.revision ?? 1,
      createdAt: new Date(conn.createdAt),
      updatedAt: new Date(conn.updatedAt),
    });
  }

  async updateScmConnection(id: string, patch: Omit<ScmConnection, 'id' | 'createdAt' | 'revision' | 'updatedAt'>, updatedAt: string) {
    const rows = await this.db
      .update(scmConnections)
      .set({
        kind: patch.kind,
        instanceUrl: patch.instanceUrl,
        credentialRef: patch.credentialRef,
        webhookMode: patch.webhookMode,
        webhookSecretRef: patch.webhookSecretRef,
        botUserId: patch.botUserId,
        botLogin: patch.botLogin,
        projectIdsJson: patch.projectIds,
        enabled: patch.enabled,
        revision: sql`${scmConnections.revision} + 1`,
        updatedAt: new Date(updatedAt),
      })
      .where(eq(scmConnections.id, id))
      .returning();
    return rows[0] ? mapScmConnection(rows[0]) : undefined;
  }

  async countScmConnectionRepoRefs(id: string) {
    const rows = await this.db
      .select({ c: sql<number>`count(*)::int` })
      .from(repositories)
      .where(eq(repositories.connectionId, id));
    return rows[0]?.c ?? 0;
  }

  async deleteScmConnection(id: string) {
    const rows = await this.db.delete(scmConnections).where(eq(scmConnections.id, id)).returning({ id: scmConnections.id });
    return rows.length > 0;
  }

  async getProvider(id: string) {
    const rows = await this.db.select().from(providers).where(eq(providers.id, id));
    return rows[0] ? mapProvider(rows[0]) : undefined;
  }

  async findDefaultProviderByType(type: Provider['type']) {
    const rows = await this.db
      .select()
      .from(providers)
      .where(eq(providers.type, type))
      .orderBy(asc(providers.createdAt))
      .limit(1);
    return rows[0] ? mapProvider(rows[0]) : undefined;
  }

  async listProviders() {
    const rows = await this.db.select().from(providers).orderBy(asc(providers.displayName), asc(providers.id));
    return rows.map(mapProvider);
  }

  async insertProvider(provider: Provider) {
    await this.db.insert(providers).values({
      id: provider.id,
      type: provider.type,
      displayName: provider.displayName,
      baseUrl: provider.baseUrl,
      credentialRef: provider.credentialRef,
      requestOptionsJson: provider.requestOptions,
      embeddingEnabled: provider.embeddingEnabled,
      embeddingModel: provider.embeddingModel,
      embeddingDimension: provider.embeddingDimension,
      embeddingBaseUrl: provider.embeddingBaseUrl,
      enabled: provider.enabled,
      revision: provider.revision,
      createdAt: new Date(provider.createdAt),
      updatedAt: new Date(provider.updatedAt),
    });
  }

  async updateProvider(
    id: string,
    patch: Pick<Provider, 'type' | 'displayName' | 'baseUrl' | 'credentialRef' | 'requestOptions' | 'embeddingEnabled' | 'embeddingModel' | 'embeddingDimension' | 'embeddingBaseUrl' | 'enabled'>,
    updatedAt: string,
  ) {
    const rows = await this.db
      .update(providers)
      .set({
        type: patch.type,
        displayName: patch.displayName,
        baseUrl: patch.baseUrl,
        credentialRef: patch.credentialRef,
        requestOptionsJson: patch.requestOptions,
        embeddingEnabled: patch.embeddingEnabled,
        embeddingModel: patch.embeddingModel,
        embeddingDimension: patch.embeddingDimension,
        embeddingBaseUrl: patch.embeddingBaseUrl,
        enabled: patch.enabled,
        revision: sql`${providers.revision} + 1`,
        updatedAt: new Date(updatedAt),
      })
      .where(eq(providers.id, id))
      .returning();
    return rows[0] ? mapProvider(rows[0]) : undefined;
  }

  async countProviderRefs(id: string) {
    const [m, c, p] = await Promise.all([
      this.db.select({ c: sql<number>`count(*)::int` }).from(providerModels).where(eq(providerModels.providerId, id)),
      this.db
        .select({ c: sql<number>`count(*)::int` })
        .from(commands)
        .innerJoin(providerModels, eq(providerModels.id, commands.providerModelId))
        .where(eq(providerModels.providerId, id)),
      this.db
        .select({ c: sql<number>`count(*)::int` })
        .from(conversationProfiles)
        .innerJoin(providerModels, eq(providerModels.id, conversationProfiles.providerModelId))
        .where(eq(providerModels.providerId, id)),
    ]);
    return (m[0]?.c ?? 0) + (c[0]?.c ?? 0) + (p[0]?.c ?? 0);
  }

  async deleteProvider(id: string) {
    const rows = await this.db.delete(providers).where(eq(providers.id, id)).returning({ id: providers.id });
    return rows.length > 0;
  }

  async getProviderModel(id: string) {
    const rows = await this.db.select().from(providerModels).where(eq(providerModels.id, id));
    return rows[0] ? mapProviderModel(rows[0]) : undefined;
  }

  async findProviderModelByIdentifier(providerId: string, modelIdentifier: string) {
    const rows = await this.db
      .select()
      .from(providerModels)
      .where(and(eq(providerModels.providerId, providerId), eq(providerModels.modelIdentifier, modelIdentifier)));
    return rows[0] ? mapProviderModel(rows[0]) : undefined;
  }

  async listProviderModels(providerId: string) {
    const rows = await this.db
      .select()
      .from(providerModels)
      .where(eq(providerModels.providerId, providerId))
      .orderBy(asc(providerModels.modelIdentifier));
    return rows.map(mapProviderModel);
  }

  async insertProviderModel(model: ProviderModel) {
    await this.db.insert(providerModels).values({
      id: model.id,
      providerId: model.providerId,
      modelIdentifier: model.modelIdentifier,
      displayName: model.displayName,
      enabled: model.enabled,
      revision: model.revision,
      createdAt: new Date(model.createdAt),
      updatedAt: new Date(model.updatedAt),
    });
  }

  async updateProviderModel(id: string, patch: Pick<ProviderModel, 'modelIdentifier' | 'displayName' | 'enabled'>, updatedAt: string) {
    const rows = await this.db
      .update(providerModels)
      .set({
        modelIdentifier: patch.modelIdentifier,
        displayName: patch.displayName,
        enabled: patch.enabled,
        revision: sql`${providerModels.revision} + 1`,
        updatedAt: new Date(updatedAt),
      })
      .where(eq(providerModels.id, id))
      .returning();
    return rows[0] ? mapProviderModel(rows[0]) : undefined;
  }

  async countProviderModelRefs(id: string) {
    const [c, p] = await Promise.all([
      this.db.select({ c: sql<number>`count(*)::int` }).from(commands).where(eq(commands.providerModelId, id)),
      this.db.select({ c: sql<number>`count(*)::int` }).from(conversationProfiles).where(eq(conversationProfiles.providerModelId, id)),
    ]);
    return (c[0]?.c ?? 0) + (p[0]?.c ?? 0);
  }

  async deleteProviderModel(id: string) {
    const rows = await this.db.delete(providerModels).where(eq(providerModels.id, id)).returning({ id: providerModels.id });
    return rows.length > 0;
  }

  async getProviderModelWithProvider(modelId: string) {
    const rows = await this.db
      .select({ model: providerModels, provider: providers })
      .from(providerModels)
      .innerJoin(providers, eq(providers.id, providerModels.providerId))
      .where(eq(providerModels.id, modelId));
    if (!rows[0]) return undefined;
    return { model: mapProviderModel(rows[0].model), provider: mapProvider(rows[0].provider) };
  }

  async getPrompt(id: string) {
    const rows = await this.db.select().from(promptAssets).where(eq(promptAssets.id, id));
    return rows[0] ? mapPrompt(rows[0]) : undefined;
  }

  async findPromptBySlug(scope: PromptAsset['scope'], repositoryId: string | null, slug: string) {
    const rows = await this.db
      .select()
      .from(promptAssets)
      .where(
        scope === 'public'
          ? and(eq(promptAssets.scope, 'public'), isNull(promptAssets.repositoryId), eq(promptAssets.slug, slug))
          : and(eq(promptAssets.scope, 'repository'), eq(promptAssets.repositoryId, repositoryId!), eq(promptAssets.slug, slug)),
      );
    return rows[0] ? mapPrompt(rows[0]) : undefined;
  }

  async findActivePromptByRole(scope: PromptAsset['scope'], repositoryId: string | null, role: string) {
    const rows = await this.db
      .select()
      .from(promptAssets)
      .where(
        scope === 'public'
          ? and(eq(promptAssets.scope, 'public'), isNull(promptAssets.repositoryId), eq(promptAssets.role, role), eq(promptAssets.enabled, true))
          : and(eq(promptAssets.scope, 'repository'), eq(promptAssets.repositoryId, repositoryId!), eq(promptAssets.role, role), eq(promptAssets.enabled, true)),
      );
    return rows[0] ? mapPrompt(rows[0]) : undefined;
  }

  async listPrompts(filter: { scope?: PromptAsset['scope']; repositoryId?: string | null }) {
    const conditions = [];
    if (filter.scope) conditions.push(eq(promptAssets.scope, filter.scope));
    if (filter.repositoryId === null) conditions.push(isNull(promptAssets.repositoryId));
    else if (filter.repositoryId) conditions.push(eq(promptAssets.repositoryId, filter.repositoryId));
    const rows = await this.db
      .select()
      .from(promptAssets)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(asc(promptAssets.slug));
    return rows.map(mapPrompt);
  }

  async insertPrompt(asset: PromptAsset) {
    await this.db.insert(promptAssets).values({
      id: asset.id,
      scope: asset.scope,
      repositoryId: asset.repositoryId,
      slug: asset.slug,
      title: asset.title,
      role: asset.role,
      content: asset.content,
      enabled: asset.enabled,
      revision: asset.revision,
      sourcePublicId: asset.sourcePublicId,
      sourcePublicRevision: asset.sourcePublicRevision,
      createdAt: new Date(asset.createdAt),
      updatedAt: new Date(asset.updatedAt),
    });
  }

  async updatePrompt(
    id: string,
    patch: Partial<Pick<PromptAsset, 'slug' | 'title' | 'role' | 'content' | 'enabled' | 'sourcePublicId' | 'sourcePublicRevision'>>,
    updatedAt: string,
  ) {
    const rows = await this.db
      .update(promptAssets)
      .set({
        ...(patch.slug !== undefined ? { slug: patch.slug } : {}),
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.role !== undefined ? { role: patch.role } : {}),
        ...(patch.content !== undefined ? { content: patch.content } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.sourcePublicId !== undefined ? { sourcePublicId: patch.sourcePublicId } : {}),
        ...(patch.sourcePublicRevision !== undefined ? { sourcePublicRevision: patch.sourcePublicRevision } : {}),
        revision: sql`${promptAssets.revision} + 1`,
        updatedAt: new Date(updatedAt),
      })
      .where(eq(promptAssets.id, id))
      .returning();
    return rows[0] ? mapPrompt(rows[0]) : undefined;
  }

  async countPromptBindings(id: string) {
    const [cp, pp] = await Promise.all([
      this.db.select({ c: sql<number>`count(*)::int` }).from(commandPrompts).where(eq(commandPrompts.promptAssetId, id)),
      this.db.select({ c: sql<number>`count(*)::int` }).from(profilePrompts).where(eq(profilePrompts.promptAssetId, id)),
    ]);
    return (cp[0]?.c ?? 0) + (pp[0]?.c ?? 0);
  }

  async deletePrompt(id: string) {
    const rows = await this.db.delete(promptAssets).where(eq(promptAssets.id, id)).returning({ id: promptAssets.id });
    return rows.length > 0;
  }

  async getSkill(id: string) {
    const rows = await this.db.select().from(skillAssets).where(eq(skillAssets.id, id));
    return rows[0] ? mapSkill(rows[0]) : undefined;
  }

  async findSkillBySlug(scope: SkillAsset['scope'], repositoryId: string | null, slug: string) {
    const rows = await this.db
      .select()
      .from(skillAssets)
      .where(
        scope === 'public'
          ? and(eq(skillAssets.scope, 'public'), isNull(skillAssets.repositoryId), eq(skillAssets.slug, slug))
          : and(eq(skillAssets.scope, 'repository'), eq(skillAssets.repositoryId, repositoryId!), eq(skillAssets.slug, slug)),
      );
    return rows[0] ? mapSkill(rows[0]) : undefined;
  }

  async listSkills(filter: { scope?: SkillAsset['scope']; repositoryId?: string | null }) {
    const conditions = [];
    if (filter.scope) conditions.push(eq(skillAssets.scope, filter.scope));
    if (filter.repositoryId === null) conditions.push(isNull(skillAssets.repositoryId));
    else if (filter.repositoryId) conditions.push(eq(skillAssets.repositoryId, filter.repositoryId));
    const rows = await this.db
      .select()
      .from(skillAssets)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(asc(skillAssets.slug));
    return rows.map(mapSkill);
  }

  async insertSkill(asset: SkillAsset) {
    await this.db.insert(skillAssets).values({
      id: asset.id,
      scope: asset.scope,
      repositoryId: asset.repositoryId,
      slug: asset.slug,
      title: asset.title,
      description: asset.description,
      content: asset.content,
      enabled: asset.enabled,
      revision: asset.revision,
      sourcePublicId: asset.sourcePublicId,
      sourcePublicRevision: asset.sourcePublicRevision,
      createdAt: new Date(asset.createdAt),
      updatedAt: new Date(asset.updatedAt),
    });
  }

  async updateSkill(
    id: string,
    patch: Partial<Pick<SkillAsset, 'slug' | 'title' | 'description' | 'content' | 'enabled' | 'sourcePublicId' | 'sourcePublicRevision'>>,
    updatedAt: string,
  ) {
    const rows = await this.db
      .update(skillAssets)
      .set({
        ...(patch.slug !== undefined ? { slug: patch.slug } : {}),
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.content !== undefined ? { content: patch.content } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.sourcePublicId !== undefined ? { sourcePublicId: patch.sourcePublicId } : {}),
        ...(patch.sourcePublicRevision !== undefined ? { sourcePublicRevision: patch.sourcePublicRevision } : {}),
        revision: sql`${skillAssets.revision} + 1`,
        updatedAt: new Date(updatedAt),
      })
      .where(eq(skillAssets.id, id))
      .returning();
    return rows[0] ? mapSkill(rows[0]) : undefined;
  }

  async countSkillBindings(id: string) {
    const [cs, ps] = await Promise.all([
      this.db.select({ c: sql<number>`count(*)::int` }).from(commandSkills).where(eq(commandSkills.skillAssetId, id)),
      this.db.select({ c: sql<number>`count(*)::int` }).from(profileSkills).where(eq(profileSkills.skillAssetId, id)),
    ]);
    return (cs[0]?.c ?? 0) + (ps[0]?.c ?? 0);
  }

  async deleteSkill(id: string) {
    const rows = await this.db.delete(skillAssets).where(eq(skillAssets.id, id)).returning({ id: skillAssets.id });
    return rows.length > 0;
  }

  async getCommand(id: string) {
    const rows = await this.db.select().from(commands).where(eq(commands.id, id));
    if (!rows[0]) return undefined;
    return { ...mapCommandBase(rows[0]), ...(await this.loadCommandBindings(id)) };
  }

  async getCommandByName(repositoryId: string, slashName: string) {
    const name = slashName.trim().replace(/^\/+/, '').toLowerCase();
    const rows = await this.db
      .select()
      .from(commands)
      .where(and(eq(commands.repositoryId, repositoryId), eq(commands.slashName, name)));
    if (!rows[0]) return undefined;
    return { ...mapCommandBase(rows[0]), ...(await this.loadCommandBindings(rows[0].id)) };
  }

  async listCommands(repositoryId: string) {
    const rows = await this.db
      .select()
      .from(commands)
      .where(eq(commands.repositoryId, repositoryId))
      .orderBy(asc(commands.slashName));
    return Promise.all(rows.map(async row => ({ ...mapCommandBase(row), ...(await this.loadCommandBindings(row.id)) })));
  }

  async insertCommand(command: Omit<Command, 'promptBindings' | 'skillBindings'>) {
    await this.db.insert(commands).values({
      id: command.id,
      repositoryId: command.repositoryId,
      slashName: command.slashName,
      displayName: command.displayName,
      description: command.description,
      executionType: command.executionType,
      permission: command.permission,
      providerModelId: command.providerModelId,
      enabled: command.enabled,
      revision: command.revision,
      createdAt: new Date(command.createdAt),
      updatedAt: new Date(command.updatedAt),
    });
  }

  async updateCommand(
    id: string,
    patch: Partial<Pick<Command, 'slashName' | 'displayName' | 'description' | 'executionType' | 'permission' | 'providerModelId' | 'enabled'>>,
    updatedAt: string,
  ) {
    const rows = await this.db
      .update(commands)
      .set({
        ...(patch.slashName !== undefined ? { slashName: patch.slashName } : {}),
        ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.executionType !== undefined ? { executionType: patch.executionType } : {}),
        ...(patch.permission !== undefined ? { permission: patch.permission } : {}),
        ...(patch.providerModelId !== undefined ? { providerModelId: patch.providerModelId } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        revision: sql`${commands.revision} + 1`,
        updatedAt: new Date(updatedAt),
      })
      .where(eq(commands.id, id))
      .returning();
    return rows[0] ? mapCommandBase(rows[0]) : undefined;
  }

  async countCommandWorkflowRefs(id: string) {
    const rows = await this.db
      .select({ c: sql<number>`count(*)::int` })
      .from(workflowRules)
      .where(eq(workflowRules.commandId, id));
    return rows[0]?.c ?? 0;
  }

  async deleteCommand(id: string) {
    const rows = await this.db.delete(commands).where(eq(commands.id, id)).returning({ id: commands.id });
    return rows.length > 0;
  }

  async loadCommandBindings(commandId: string) {
    const [promptRows, skillRows] = await Promise.all([
      this.db.select().from(commandPrompts).where(eq(commandPrompts.commandId, commandId)).orderBy(asc(commandPrompts.position)),
      this.db.select().from(commandSkills).where(eq(commandSkills.commandId, commandId)).orderBy(asc(commandSkills.position)),
    ]);
    return {
      promptBindings: promptRows.map(row => ({
        assetId: row.promptAssetId,
        position: row.position,
        enabled: row.enabled,
        bindingKind: row.bindingKind as PromptBinding['bindingKind'],
      })),
      skillBindings: skillRows.map(row => ({
        assetId: row.skillAssetId,
        position: row.position,
        enabled: row.enabled,
      })),
    };
  }

  async writeCommandBindings(commandId: string, promptBindings: PromptBinding[], skillBindings: SkillBinding[]) {
    await this.db.delete(commandPrompts).where(eq(commandPrompts.commandId, commandId));
    await this.db.delete(commandSkills).where(eq(commandSkills.commandId, commandId));
    if (promptBindings.length > 0) {
      await this.db.insert(commandPrompts).values(
        promptBindings.map(b => ({
          commandId,
          promptAssetId: b.assetId,
          position: b.position,
          enabled: b.enabled,
          bindingKind: b.bindingKind,
        })),
      );
    }
    if (skillBindings.length > 0) {
      await this.db.insert(commandSkills).values(
        skillBindings.map(b => ({
          commandId,
          skillAssetId: b.assetId,
          position: b.position,
          enabled: b.enabled,
        })),
      );
    }
  }

  async loadCommandBoundAssets(commandId: string) {
    const [promptRows, skillRows] = await Promise.all([
      this.db
        .select({ binding: commandPrompts, asset: promptAssets })
        .from(commandPrompts)
        .innerJoin(promptAssets, eq(promptAssets.id, commandPrompts.promptAssetId))
        .where(eq(commandPrompts.commandId, commandId))
        .orderBy(asc(commandPrompts.position)),
      this.db
        .select({ binding: commandSkills, asset: skillAssets })
        .from(commandSkills)
        .innerJoin(skillAssets, eq(skillAssets.id, commandSkills.skillAssetId))
        .where(eq(commandSkills.commandId, commandId))
        .orderBy(asc(commandSkills.position)),
    ]);
    return {
      prompts: promptRows.map(row => ({
        binding: {
          assetId: row.binding.promptAssetId,
          position: row.binding.position,
          enabled: row.binding.enabled,
          bindingKind: row.binding.bindingKind as PromptBinding['bindingKind'],
        },
        asset: mapPrompt(row.asset),
      })),
      skills: skillRows.map(row => ({
        binding: {
          assetId: row.binding.skillAssetId,
          position: row.binding.position,
          enabled: row.binding.enabled,
        },
        asset: mapSkill(row.asset),
      })),
    };
  }

  async getConversationProfile(repositoryId: string) {
    const rows = await this.db
      .select()
      .from(conversationProfiles)
      .where(eq(conversationProfiles.repositoryId, repositoryId));
    if (!rows[0]) return undefined;
    return { ...mapProfileBase(rows[0]), ...(await this.loadProfileBindings(rows[0].id)) };
  }

  async insertConversationProfile(profile: Omit<ConversationProfile, 'promptBindings' | 'skillBindings'>) {
    await this.db.insert(conversationProfiles).values({
      id: profile.id,
      repositoryId: profile.repositoryId,
      displayName: profile.displayName,
      providerModelId: profile.providerModelId,
      enabled: profile.enabled,
      revision: profile.revision,
      createdAt: new Date(profile.createdAt),
      updatedAt: new Date(profile.updatedAt),
    });
  }

  async updateConversationProfile(
    id: string,
    patch: Pick<ConversationProfile, 'displayName' | 'providerModelId' | 'enabled'>,
    updatedAt: string,
  ) {
    const rows = await this.db
      .update(conversationProfiles)
      .set({
        displayName: patch.displayName,
        providerModelId: patch.providerModelId,
        enabled: patch.enabled,
        revision: sql`${conversationProfiles.revision} + 1`,
        updatedAt: new Date(updatedAt),
      })
      .where(eq(conversationProfiles.id, id))
      .returning();
    return rows[0] ? mapProfileBase(rows[0]) : undefined;
  }

  async loadProfileBindings(profileId: string) {
    const [promptRows, skillRows] = await Promise.all([
      this.db.select().from(profilePrompts).where(eq(profilePrompts.profileId, profileId)).orderBy(asc(profilePrompts.position)),
      this.db.select().from(profileSkills).where(eq(profileSkills.profileId, profileId)).orderBy(asc(profileSkills.position)),
    ]);
    return {
      promptBindings: promptRows.map(row => ({
        assetId: row.promptAssetId,
        position: row.position,
        enabled: row.enabled,
        bindingKind: row.bindingKind as PromptBinding['bindingKind'],
      })),
      skillBindings: skillRows.map(row => ({
        assetId: row.skillAssetId,
        position: row.position,
        enabled: row.enabled,
      })),
    };
  }

  async writeProfileBindings(profileId: string, promptBindings: PromptBinding[], skillBindings: SkillBinding[]) {
    await this.db.delete(profilePrompts).where(eq(profilePrompts.profileId, profileId));
    await this.db.delete(profileSkills).where(eq(profileSkills.profileId, profileId));
    if (promptBindings.length > 0) {
      await this.db.insert(profilePrompts).values(
        promptBindings.map(b => ({
          profileId,
          promptAssetId: b.assetId,
          position: b.position,
          enabled: b.enabled,
          bindingKind: b.bindingKind,
        })),
      );
    }
    if (skillBindings.length > 0) {
      await this.db.insert(profileSkills).values(
        skillBindings.map(b => ({
          profileId,
          skillAssetId: b.assetId,
          position: b.position,
          enabled: b.enabled,
        })),
      );
    }
  }

  async loadProfileBoundAssets(profileId: string) {
    const [promptRows, skillRows] = await Promise.all([
      this.db
        .select({ binding: profilePrompts, asset: promptAssets })
        .from(profilePrompts)
        .innerJoin(promptAssets, eq(promptAssets.id, profilePrompts.promptAssetId))
        .where(eq(profilePrompts.profileId, profileId))
        .orderBy(asc(profilePrompts.position)),
      this.db
        .select({ binding: profileSkills, asset: skillAssets })
        .from(profileSkills)
        .innerJoin(skillAssets, eq(skillAssets.id, profileSkills.skillAssetId))
        .where(eq(profileSkills.profileId, profileId))
        .orderBy(asc(profileSkills.position)),
    ]);
    return {
      prompts: promptRows.map(row => ({
        binding: {
          assetId: row.binding.promptAssetId,
          position: row.binding.position,
          enabled: row.binding.enabled,
          bindingKind: row.binding.bindingKind as PromptBinding['bindingKind'],
        },
        asset: mapPrompt(row.asset),
      })),
      skills: skillRows.map(row => ({
        binding: {
          assetId: row.binding.skillAssetId,
          position: row.binding.position,
          enabled: row.binding.enabled,
        },
        asset: mapSkill(row.asset),
      })),
    };
  }

  async findMarker(repositoryId: string | null, seedKey: string) {
    const rows = await this.db
      .select()
      .from(bootstrapMarkers)
      .where(
        repositoryId === null
          ? and(isNull(bootstrapMarkers.repositoryId), eq(bootstrapMarkers.seedKey, seedKey))
          : and(eq(bootstrapMarkers.repositoryId, repositoryId), eq(bootstrapMarkers.seedKey, seedKey)),
      );
    return rows[0] ? mapMarker(rows[0]) : undefined;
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
      const rows = await this.db
        .update(bootstrapMarkers)
        .set({
          resourceKind: input.resourceKind,
          resourceId: input.resourceId,
          sourceDigest: input.sourceDigest,
          sourceRevision: input.sourceRevision ?? null,
          state: input.state,
          updatedAt: new Date(input.now),
        })
        .where(eq(bootstrapMarkers.id, existing.id))
        .returning();
      return mapMarker(rows[0]!);
    }
    const rows = await this.db
      .insert(bootstrapMarkers)
      .values({
        id: input.id,
        repositoryId: input.repositoryId,
        seedKey: input.seedKey,
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        sourceDigest: input.sourceDigest,
        sourceRevision: input.sourceRevision ?? null,
        state: input.state,
        createdAt: new Date(input.now),
        updatedAt: new Date(input.now),
      })
      .returning();
    return mapMarker(rows[0]!);
  }

  async updateMarkersByResourceId(resourceId: string, state: BootstrapMarkerState, updatedAt: string, nullRepoOnly = false) {
    await this.db
      .update(bootstrapMarkers)
      .set({ state, updatedAt: new Date(updatedAt) })
      .where(
        nullRepoOnly
          ? and(isNull(bootstrapMarkers.repositoryId), eq(bootstrapMarkers.resourceId, resourceId))
          : eq(bootstrapMarkers.resourceId, resourceId),
      );
  }

  async getWorkflowRule(id: string) {
    const rows = await this.db.select().from(workflowRules).where(eq(workflowRules.id, id));
    return rows[0] ? mapWorkflowRule(rows[0]) : undefined;
  }

  async getWorkflowRuleBySlug(repositoryId: string, slug: string) {
    const rows = await this.db
      .select()
      .from(workflowRules)
      .where(and(eq(workflowRules.repositoryId, repositoryId), eq(workflowRules.slug, slug)));
    return rows[0] ? mapWorkflowRule(rows[0]) : undefined;
  }

  async listWorkflowRules(repositoryId: string) {
    const rows = await this.db
      .select()
      .from(workflowRules)
      .where(eq(workflowRules.repositoryId, repositoryId))
      .orderBy(asc(workflowRules.slug));
    return rows.map(mapWorkflowRule);
  }

  async listAllWorkflowRules() {
    const rows = await this.db
      .select()
      .from(workflowRules)
      .orderBy(asc(workflowRules.repositoryId), asc(workflowRules.slug));
    return rows.map(mapWorkflowRule);
  }

  async listEnabledWorkflowRules(repositoryId: string, triggerType?: WorkflowTriggerType) {
    const rows = await this.db
      .select()
      .from(workflowRules)
      .where(
        triggerType
          ? and(eq(workflowRules.repositoryId, repositoryId), eq(workflowRules.triggerType, triggerType), eq(workflowRules.enabled, true))
          : and(eq(workflowRules.repositoryId, repositoryId), eq(workflowRules.enabled, true)),
      )
      .orderBy(asc(workflowRules.createdAt), asc(workflowRules.slug));
    return rows.map(mapWorkflowRule);
  }

  async insertWorkflowRule(rule: WorkflowRule) {
    await this.db.insert(workflowRules).values({
      id: rule.id,
      repositoryId: rule.repositoryId,
      slug: rule.slug,
      displayName: rule.displayName,
      description: rule.description,
      triggerType: rule.triggerType,
      commandId: rule.commandId,
      enabled: rule.enabled,
      filtersJson: rule.filters as unknown as Record<string, unknown>,
      guardrailsJson: rule.guardrails as unknown as Record<string, unknown>,
      revision: rule.revision,
      createdAt: new Date(rule.createdAt),
      updatedAt: new Date(rule.updatedAt),
    });
  }

  async updateWorkflowRule(
    id: string,
    patch: Pick<WorkflowRule, 'slug' | 'displayName' | 'description' | 'triggerType' | 'commandId' | 'enabled' | 'filters' | 'guardrails'>,
    updatedAt: string,
  ) {
    const rows = await this.db
      .update(workflowRules)
      .set({
        slug: patch.slug,
        displayName: patch.displayName,
        description: patch.description,
        triggerType: patch.triggerType,
        commandId: patch.commandId,
        enabled: patch.enabled,
        filtersJson: patch.filters as unknown as Record<string, unknown>,
        guardrailsJson: patch.guardrails as unknown as Record<string, unknown>,
        revision: sql`${workflowRules.revision} + 1`,
        updatedAt: new Date(updatedAt),
      })
      .where(eq(workflowRules.id, id))
      .returning();
    return rows[0] ? mapWorkflowRule(rows[0]) : undefined;
  }

  async deleteWorkflowRule(id: string) {
    const rows = await this.db.delete(workflowRules).where(eq(workflowRules.id, id)).returning({ id: workflowRules.id });
    return rows.length > 0;
  }

  async getGlobalAccessPolicy() {
    const rows = await this.db
      .select()
      .from(globalAccessPolicies)
      .where(eq(globalAccessPolicies.id, 'default'));
    return rows[0] ? mapGlobalAccessPolicy(rows[0]) : undefined;
  }

  async upsertGlobalAccessPolicy(allowStrangerLv0: boolean, now: string) {
    const ts = new Date(now);
    const rows = await this.db
      .insert(globalAccessPolicies)
      .values({ id: 'default', allowStrangerLv0, createdAt: ts, updatedAt: ts })
      .onConflictDoUpdate({
        target: globalAccessPolicies.id,
        set: { allowStrangerLv0, updatedAt: ts },
      })
      .returning();
    return mapGlobalAccessPolicy(rows[0]!);
  }

  async listGlobalActorPermissions() {
    const rows = await this.db
      .select()
      .from(globalActorPermissions)
      .orderBy(asc(globalActorPermissions.createdAt), asc(globalActorPermissions.githubUserId));
    return rows.map(mapGlobalActorPermission);
  }

  async getGlobalActorPermission(id: string) {
    const rows = await this.db
      .select()
      .from(globalActorPermissions)
      .where(eq(globalActorPermissions.id, id));
    return rows[0] ? mapGlobalActorPermission(rows[0]) : undefined;
  }

  async getGlobalActorPermissionByGithubUser(githubUserId: string) {
    const rows = await this.db
      .select()
      .from(globalActorPermissions)
      .where(eq(globalActorPermissions.githubUserId, githubUserId));
    return rows[0] ? mapGlobalActorPermission(rows[0]) : undefined;
  }

  async insertGlobalActorPermission(record: GlobalActorPermission) {
    await this.db.insert(globalActorPermissions).values({
      id: record.id,
      githubUserId: record.githubUserId,
      loginCached: record.loginCached,
      tier: record.tier,
      createdAt: new Date(record.createdAt),
      updatedAt: new Date(record.updatedAt),
    });
  }

  async updateGlobalActorPermission(
    id: string,
    patch: { githubUserId?: string; loginCached?: string | null; tier?: ActorPermissionTier },
    updatedAt: string,
  ) {
    const rows = await this.db
      .update(globalActorPermissions)
      .set({
        ...(patch.githubUserId !== undefined ? { githubUserId: patch.githubUserId } : {}),
        ...(patch.loginCached !== undefined ? { loginCached: patch.loginCached } : {}),
        ...(patch.tier !== undefined ? { tier: patch.tier } : {}),
        updatedAt: new Date(updatedAt),
      })
      .where(eq(globalActorPermissions.id, id))
      .returning();
    return rows[0] ? mapGlobalActorPermission(rows[0]) : undefined;
  }

  async deleteGlobalActorPermission(id: string) {
    const rows = await this.db
      .delete(globalActorPermissions)
      .where(eq(globalActorPermissions.id, id))
      .returning({ id: globalActorPermissions.id });
    return rows.length > 0;
  }

  async getAccessPolicy(repositoryId: string) {
    const rows = await this.db
      .select()
      .from(repositoryAccessPolicies)
      .where(eq(repositoryAccessPolicies.repositoryId, repositoryId));
    return rows[0] ? mapAccessPolicy(rows[0]) : undefined;
  }

  async upsertAccessPolicy(repositoryId: string, patch: { inheritGlobal: boolean; allowStrangerLv0: boolean }, now: string) {
    const ts = new Date(now);
    const rows = await this.db
      .insert(repositoryAccessPolicies)
      .values({ repositoryId, inheritGlobal: patch.inheritGlobal, allowStrangerLv0: patch.allowStrangerLv0, createdAt: ts, updatedAt: ts })
      .onConflictDoUpdate({
        target: repositoryAccessPolicies.repositoryId,
        set: { inheritGlobal: patch.inheritGlobal, allowStrangerLv0: patch.allowStrangerLv0, updatedAt: ts },
      })
      .returning();
    return mapAccessPolicy(rows[0]!);
  }

  async listActorPermissions(repositoryId: string) {
    const rows = await this.db
      .select()
      .from(repositoryActorPermissions)
      .where(eq(repositoryActorPermissions.repositoryId, repositoryId))
      .orderBy(asc(repositoryActorPermissions.createdAt), asc(repositoryActorPermissions.githubUserId));
    return rows.map(mapActorPermission);
  }

  async getActorPermission(repositoryId: string, id: string) {
    const rows = await this.db
      .select()
      .from(repositoryActorPermissions)
      .where(and(eq(repositoryActorPermissions.repositoryId, repositoryId), eq(repositoryActorPermissions.id, id)));
    return rows[0] ? mapActorPermission(rows[0]) : undefined;
  }

  async getActorPermissionByGithubUser(repositoryId: string, githubUserId: string) {
    const rows = await this.db
      .select()
      .from(repositoryActorPermissions)
      .where(and(eq(repositoryActorPermissions.repositoryId, repositoryId), eq(repositoryActorPermissions.githubUserId, githubUserId)));
    return rows[0] ? mapActorPermission(rows[0]) : undefined;
  }

  async insertActorPermission(record: RepositoryActorPermission) {
    await this.db.insert(repositoryActorPermissions).values({
      id: record.id,
      repositoryId: record.repositoryId,
      githubUserId: record.githubUserId,
      loginCached: record.loginCached,
      tier: record.tier,
      createdAt: new Date(record.createdAt),
      updatedAt: new Date(record.updatedAt),
    });
  }

  async updateActorPermission(
    repositoryId: string,
    id: string,
    patch: { githubUserId?: string; loginCached?: string | null; tier?: ActorPermissionTier },
    updatedAt: string,
  ) {
    const rows = await this.db
      .update(repositoryActorPermissions)
      .set({
        ...(patch.githubUserId !== undefined ? { githubUserId: patch.githubUserId } : {}),
        ...(patch.loginCached !== undefined ? { loginCached: patch.loginCached } : {}),
        ...(patch.tier !== undefined ? { tier: patch.tier } : {}),
        updatedAt: new Date(updatedAt),
      })
      .where(and(eq(repositoryActorPermissions.repositoryId, repositoryId), eq(repositoryActorPermissions.id, id)))
      .returning();
    return rows[0] ? mapActorPermission(rows[0]) : undefined;
  }

  async deleteActorPermission(repositoryId: string, id: string) {
    const rows = await this.db
      .delete(repositoryActorPermissions)
      .where(and(eq(repositoryActorPermissions.repositoryId, repositoryId), eq(repositoryActorPermissions.id, id)))
      .returning({ id: repositoryActorPermissions.id });
    return rows.length > 0;
  }

  async listMemoryItems(filter: {
    scopeType: MemoryScopeType;
    scopeKey: string;
    status?: 'active' | 'deleted' | 'all';
    generation?: number;
  }) {
    const conditions = [eq(memoryItems.scopeType, filter.scopeType), eq(memoryItems.scopeKey, filter.scopeKey)];
    if (filter.status && filter.status !== 'all') conditions.push(eq(memoryItems.status, filter.status));
    if (filter.generation !== undefined) conditions.push(eq(memoryItems.generation, filter.generation));
    const rows = await this.db
      .select()
      .from(memoryItems)
      .where(and(...conditions))
      .orderBy(sql`${memoryItems.updatedAt} DESC`, asc(memoryItems.factKey));
    return rows.map(mapMemoryItem);
  }

  async getMemoryItem(id: string) {
    const rows = await this.db.select().from(memoryItems).where(eq(memoryItems.id, id));
    return rows[0] ? mapMemoryItem(rows[0]) : undefined;
  }

  async findActiveMemoryByFactKey(scopeType: MemoryScopeType, scopeKey: string, generation: number, factKey: string) {
    const rows = await this.db
      .select()
      .from(memoryItems)
      .where(
        and(
          eq(memoryItems.scopeType, scopeType),
          eq(memoryItems.scopeKey, scopeKey),
          eq(memoryItems.generation, generation),
          eq(memoryItems.factKey, factKey),
          eq(memoryItems.status, 'active'),
        ),
      );
    return rows[0] ? mapMemoryItem(rows[0]) : undefined;
  }

  async insertMemoryItem(item: MemoryItemRecord) {
    await this.db.insert(memoryItems).values({
      id: item.id,
      scopeType: item.scopeType,
      scopeKey: item.scopeKey,
      generation: item.generation,
      factKey: item.factKey,
      kind: item.kind,
      authorityTier: item.authorityTier,
      sourceActorId: item.sourceActorId,
      sourceRunId: item.sourceRunId,
      content: item.content,
      keywords: item.keywords,
      embedding: item.embedding,
      status: item.status,
      createdAt: new Date(item.createdAt),
      updatedAt: new Date(item.updatedAt),
    });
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
    const rows = await this.db
      .update(memoryItems)
      .set({
        ...(patch.factKey !== undefined ? { factKey: patch.factKey } : {}),
        ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
        ...(patch.authorityTier !== undefined ? { authorityTier: patch.authorityTier } : {}),
        ...(patch.sourceActorId !== undefined ? { sourceActorId: patch.sourceActorId } : {}),
        ...(patch.sourceRunId !== undefined ? { sourceRunId: patch.sourceRunId } : {}),
        ...(patch.content !== undefined ? { content: patch.content } : {}),
        ...(patch.keywords !== undefined ? { keywords: patch.keywords } : {}),
        ...(patch.embedding !== undefined ? { embedding: patch.embedding } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        updatedAt: new Date(updatedAt),
      })
      .where(eq(memoryItems.id, id))
      .returning();
    return rows[0] ? mapMemoryItem(rows[0]) : undefined;
  }

  async deleteMemoryItem(id: string) {
    const rows = await this.db.delete(memoryItems).where(eq(memoryItems.id, id)).returning({ id: memoryItems.id });
    return rows.length > 0;
  }
}
