export type ProviderType = 'zhipu' | 'deepseek' | 'openrouter' | 'kimi' | 'qwen';
export type ExecutionType = 'custom' | 'review' | 'repair' | 'ci' | 'conflict';
export type Permission = 'read_only' | 'read_write' | 'read_write_approval';
export type BindingKind = 'main' | 'common' | 'auxiliary';
export type WorkflowTriggerType = 'pr_opened' | 'pr_synchronized' | 'pr_labeled' | 'ci_failed' | 'pr_conflicted';
export type AutomationTriggerStatus = 'pending_check' | 'queued' | 'running' | 'dispatched' | 'skipped' | 'failed';
export type ActorPermissionTier = 'blocked' | 'lv0' | 'lv1' | 'lv2';
export type MemoryAuthorityTier = 'manual' | 'explicit_declaration' | 'auto_extracted';
export type MemoryStatus = 'active' | 'deleted';

export interface Repository {
  id: string;
  full_name: string;
  display_name: string;
  issues_enabled?: boolean;
  issues_max_per_pr?: number;
  revision: number;
  created_at: string;
  updated_at: string;
  scm_kind?: 'github' | 'gitlab';
  connection_id?: string | null;
  remote_project_id?: string | null;
  path_with_namespace?: string | null;
  web_url?: string | null;
  clone_url?: string | null;
  storage_key?: string;
}

export interface RepositoryPatchPayload {
  display_name?: string;
  issues_enabled?: boolean;
  issues_max_per_pr?: number;
}

export interface ScmConnection {
  id: string;
  kind: 'github' | 'gitlab';
  instance_url: string;
  credential_ref: string | null;
  credential_configured: boolean;
  webhook_mode: 'secret' | 'signing';
  webhook_secret_ref: string | null;
  webhook_secret_configured: boolean;
  bot_user_id: string | null;
  bot_login: string | null;
  project_ids: string[];
  enabled: boolean;
  revision: number;
  created_at: string;
  updated_at: string;
}

export interface PromptAsset {
  id: string;
  scope: 'public' | 'repository';
  repository_id: string | null;
  slug: string;
  title: string;
  role: string | null;
  content: string;
  enabled: boolean;
  revision: number;
  source_public_id: string | null;
  source_public_revision: number | null;
  source_status: 'active' | 'deleted' | null;
  builtin_key: string | null;
  builtin_category: string | null;
  identity_locked: boolean;
  content_editable: boolean;
  new_runs: boolean;
  created_at: string;
  updated_at: string;
}

export interface SkillAsset {
  id: string;
  scope: 'public' | 'repository';
  repository_id: string | null;
  slug: string;
  title: string;
  description: string;
  content: string;
  enabled: boolean;
  revision: number;
  source_public_id: string | null;
  source_public_revision: number | null;
  source_status: 'active' | 'deleted' | null;
  created_at: string;
  updated_at: string;
}

export interface Model {
  id: string;
  provider_id: string;
  model_identifier: string;
  display_name: string;
  enabled: boolean;
  revision: number;
  created_at: string;
  updated_at: string;
}

export interface Provider {
  id: string;
  type: ProviderType;
  display_name: string;
  base_url: string;
  credential_ref: string | null;
  credential_configured: boolean;
  request_options: Record<string, string | number | boolean>;
  embedding_enabled: boolean;
  embedding_model: string | null;
  embedding_dimension: number | null;
  embedding_base_url: string | null;
  enabled: boolean;
  revision: number;
  created_at: string;
  updated_at: string;
  models?: Model[];
}

export interface GlobalAccessPolicy {
  allow_stranger_lv0: boolean;
  created_at: string;
  updated_at: string;
}

export interface GlobalActorPermission {
  id: string;
  github_user_id: string;
  login_cached: string | null;
  tier: ActorPermissionTier;
  created_at: string;
  updated_at: string;
}

export interface RepoAccessPolicy {
  repository_id: string;
  inherit_global: boolean;
  allow_stranger_lv0: boolean;
  effective_allow_stranger_lv0: boolean;
  global_allow_stranger_lv0: boolean;
  created_at: string;
  updated_at: string;
}

export interface RepoActorPermission {
  id: string;
  repository_id: string;
  github_user_id: string;
  login_cached: string | null;
  tier: ActorPermissionTier;
  created_at: string;
  updated_at: string;
}

export interface RepoMemoryItem {
  id: string;
  repository_id: string;
  scope_type: 'repo';
  scope_key: string;
  fact_key: string;
  kind: string;
  authority_tier: MemoryAuthorityTier;
  source_actor_id: string | null;
  source_run_id: string | null;
  content: string;
  keywords: string[];
  status: MemoryStatus;
  created_at: string;
  updated_at: string;
}

export interface PromptBinding {
  asset_id: string;
  position: number;
  enabled: boolean;
  binding_kind: BindingKind;
}

export interface SkillBinding {
  asset_id: string;
  position: number;
  enabled: boolean;
}

export interface Command {
  id: string;
  repository_id: string;
  slash_name: string;
  display_name: string;
  description: string;
  execution_type: ExecutionType;
  permission: Permission;
  provider_model_id: string;
  enabled: boolean;
  revision: number;
  prompt_bindings: PromptBinding[];
  skill_bindings: SkillBinding[];
  created_at: string;
  updated_at: string;
}

export interface ConversationProfile {
  id: string;
  repository_id: string;
  display_name: string;
  provider_model_id: string;
  permission: 'read_only';
  enabled: boolean;
  revision: number;
  prompt_bindings: PromptBinding[];
  skill_bindings: SkillBinding[];
  created_at: string;
  updated_at: string;
}

export interface WorkflowRuleFilters {
  ignore_draft: boolean;
  ignore_bot_authors: boolean;
  exclude_authors: string[];
  base_branches: string[];
  require_labels: string[];
  exclude_labels: string[];
  allow_fork_pr: boolean;
}

export interface WorkflowRuleGuardrails {
  max_runs_per_pr: number | null;
  cooldown_seconds: number;
  trigger_on_bot_push: boolean;
}

export interface WorkflowRule {
  id: string;
  repository_id: string;
  repository_full_name: string | null;
  repository_display_name: string | null;
  slug: string;
  display_name: string;
  description: string;
  trigger_type: WorkflowTriggerType;
  command_id: string;
  command_slash_name: string | null;
  command_display_name: string | null;
  command_permission: Permission | null;
  command_execution_type: ExecutionType | null;
  command_enabled: boolean;
  enabled: boolean;
  filters: WorkflowRuleFilters;
  guardrails: WorkflowRuleGuardrails;
  revision: number;
  created_at: string;
  updated_at: string;
}

export interface WorkflowOverview {
  repositories: Array<{ repository: Repository; rules: WorkflowRule[] }>;
  rules: WorkflowRule[];
}

export interface AutomationTrigger {
  id: number;
  trigger_id: string;
  repo: string;
  repository_id: string;
  pr_number: number;
  rule_id: string;
  rule_slug: string;
  rule_display_name: string;
  trigger_type: WorkflowTriggerType;
  command_id: string;
  command_slash_name: string;
  head_sha: string | null;
  base_sha: string | null;
  status: AutomationTriggerStatus;
  skip_reason: string | null;
  run_id: string | null;
  attempt_count: number;
  summary: string | null;
  pr_title: string | null;
  pr_html_url: string | null;
  pr_author: string | null;
  base_ref: string | null;
  source_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface EffectivePart {
  kind: 'prompt' | 'skill';
  position: number;
  asset_id: string;
  slug: string;
  role: string | null;
  scope: 'repository';
  revision: number;
  sha256: string;
  content: string;
  source_public_id: string | null;
  source_public_revision: number | null;
  source_status: 'active' | 'deleted' | null;
}

export interface EffectiveConfiguration {
  target: 'command' | 'conversation';
  execution_id: string;
  command?: { id: string; slash_name: string; revision: number };
  conversation_profile?: { id: string; revision: number; permission: 'read_only' };
  execution_type: string;
  permission: Permission;
  output_contract: { kind: string; schema_id?: string };
  provider: { id: string; type: string; display_name: string; base_url: string; revision: number; credential_ref: string; request_options: Record<string, string | number | boolean> };
  model: Model;
  parts: EffectivePart[];
  snapshot_id: string;
  snapshot_sha256: string;
}

export interface Session {
  authenticated: boolean;
  expires_at: string;
}

export interface PublicSetupInfo {
  public_origin: string | null;
  webhook_url: string | null;
  https_enabled: boolean;
  admin_auth_configured: boolean;
}

export interface BootstrapResult {
  repository: Repository;
  bootstrap_version: number;
  migration_version: number;
  repository_result: unknown;
}

export class ApiError extends Error {
  readonly code: string;
  readonly field?: string;
  readonly details?: Record<string, string | number | boolean | null>;
  readonly status: number;
  readonly requestId?: string;

  constructor(message: string, status: number, payload: { code?: string; field?: string; details?: Record<string, string | number | boolean | null> } = {}, requestId?: string) {
    super(message);
    this.name = 'ApiError';
    this.code = payload.code ?? 'request_failed';
    this.field = payload.field;
    this.details = payload.details;
    this.status = status;
    this.requestId = requestId;
  }
}

type Envelope<T> = { data: T } | { error: { code: string; message: string; field?: string; details?: Record<string, string | number | boolean | null> }; request_id?: string };

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: 'include',
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
  });
  let payload: Envelope<T> | undefined;
  try { payload = await response.json() as Envelope<T>; } catch { payload = undefined; }
  if (!response.ok || !payload || !('data' in payload)) {
    const error = payload && 'error' in payload ? payload.error : undefined;
    throw new ApiError(error?.message ?? `Request failed (${response.status}).`, response.status,
      { code: error?.code, field: error?.field, details: error?.details }, payload && 'request_id' in payload ? payload.request_id : undefined);
  }
  return payload.data;
}

const encodedRepo = (fullName: string) => encodeURIComponent(fullName);
const json = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });
const patch = (body: unknown): RequestInit => ({ method: 'PATCH', body: JSON.stringify(body) });
const revisionQuery = (path: string, revision: number) => `${path}?expected_revision=${encodeURIComponent(revision)}`;

export const adminApi = {
  setup: () => request<PublicSetupInfo>('/api/setup'),
  session: () => request<Session>('/api/admin/auth/session'),
  login: (token: string) => request<Session>('/api/admin/auth/login', json({ token })),
  logout: () => request<Session>('/api/admin/auth/logout', json({})),
  repositories: () => request<Repository[]>('/api/admin/repositories'),
  scmConnections: () => request<ScmConnection[]>('/api/admin/scm-connections'),
  createScmConnection: (body: ScmConnectionPayload) => request<ScmConnection>('/api/admin/scm-connections', json(body)),
  setScmCredential: (connection: ScmConnection, credential: string) => request<ScmConnection>(`/api/admin/scm-connections/${encodeURIComponent(connection.id)}/credential`, { method: 'PUT', body: JSON.stringify({ secret: credential }) }),
  setScmWebhookSecret: (connection: ScmConnection, secret: string) => request<ScmConnection>(`/api/admin/scm-connections/${encodeURIComponent(connection.id)}/webhook-secret`, { method: 'PUT', body: JSON.stringify({ secret }) }),
  verifyScmConnection: (connection: ScmConnection) => request<{ status: string; bot?: { id: string; login: string }; projects?: Array<{ id: string; path_with_namespace?: string }> }>(`/api/admin/scm-connections/${encodeURIComponent(connection.id)}/verify`, json({})),
  repository: (repo: string) => request<Repository>(`/api/admin/repositories/${encodedRepo(repo)}`),
  bootstrap: (repo: string, displayName?: string) => request<BootstrapResult>(`/api/admin/repositories/${encodedRepo(repo)}/bootstrap`, json(displayName ? { display_name: displayName } : {})),
  updateRepository: (repo: Repository, patchOrDisplayName: string | RepositoryPatchPayload) => {
    const body = typeof patchOrDisplayName === 'string' ? { display_name: patchOrDisplayName } : patchOrDisplayName;
    return request<Repository>(`/api/admin/repositories/${encodedRepo(repo.id)}`, patch({ ...body, expected_revision: repo.revision }));
  },
  publicPrompts: () => request<PromptAsset[]>('/api/admin/prompts/public'),
  createPublicPrompt: (body: PromptPayload) => request<PromptAsset>('/api/admin/prompts/public', json(body)),
  updatePublicPrompt: (asset: PromptAsset, body: PromptPayload) => request<PromptAsset>(`/api/admin/prompts/public/${asset.id}`, patch({ ...body, expected_revision: asset.revision })),
  deletePublicPrompt: (asset: PromptAsset) => request<{ deleted: boolean }>(revisionQuery(`/api/admin/prompts/public/${asset.id}`, asset.revision), { method: 'DELETE' }),
  repositoryPrompts: (repo: string) => request<PromptAsset[]>(`/api/admin/repositories/${encodedRepo(repo)}/prompts`),
  createRepositoryPrompt: (repo: string, body: PromptPayload) => request<PromptAsset>(`/api/admin/repositories/${encodedRepo(repo)}/prompts`, json(body)),
  updateRepositoryPrompt: (repo: string, asset: PromptAsset, body: PromptPayload) => request<PromptAsset>(`/api/admin/repositories/${encodedRepo(repo)}/prompts/${asset.id}`, patch({ ...body, expected_revision: asset.revision })),
  deleteRepositoryPrompt: (repo: string, asset: PromptAsset) => request<{ deleted: boolean }>(revisionQuery(`/api/admin/repositories/${encodedRepo(repo)}/prompts/${asset.id}`, asset.revision), { method: 'DELETE' }),
  copyPublicPrompt: (repo: string, publicId: string, replace = false, expectedRepositoryRevision?: number) => request<PromptAsset>(`/api/admin/repositories/${encodedRepo(repo)}/prompts/copy-public/${publicId}`, json({ replace, ...(expectedRepositoryRevision ? { expected_repository_revision: expectedRepositoryRevision } : {}) })),
  publicSkills: () => request<SkillAsset[]>('/api/admin/skills/public'),
  createPublicSkill: (body: SkillPayload) => request<SkillAsset>('/api/admin/skills/public', json(body)),
  updatePublicSkill: (asset: SkillAsset, body: SkillPayload) => request<SkillAsset>(`/api/admin/skills/public/${asset.id}`, patch({ ...body, expected_revision: asset.revision })),
  deletePublicSkill: (asset: SkillAsset) => request<{ deleted: boolean }>(revisionQuery(`/api/admin/skills/public/${asset.id}`, asset.revision), { method: 'DELETE' }),
  repositorySkills: (repo: string) => request<SkillAsset[]>(`/api/admin/repositories/${encodedRepo(repo)}/skills`),
  createRepositorySkill: (repo: string, body: SkillPayload) => request<SkillAsset>(`/api/admin/repositories/${encodedRepo(repo)}/skills`, json(body)),
  updateRepositorySkill: (repo: string, asset: SkillAsset, body: SkillPayload) => request<SkillAsset>(`/api/admin/repositories/${encodedRepo(repo)}/skills/${asset.id}`, patch({ ...body, expected_revision: asset.revision })),
  deleteRepositorySkill: (repo: string, asset: SkillAsset) => request<{ deleted: boolean }>(revisionQuery(`/api/admin/repositories/${encodedRepo(repo)}/skills/${asset.id}`, asset.revision), { method: 'DELETE' }),
  copyPublicSkill: (repo: string, publicId: string, replace = false, expectedRepositoryRevision?: number) => request<SkillAsset>(`/api/admin/repositories/${encodedRepo(repo)}/skills/copy-public/${publicId}`, json({ replace, ...(expectedRepositoryRevision ? { expected_repository_revision: expectedRepositoryRevision } : {}) })),
  providers: () => request<Provider[]>('/api/admin/providers'),
  createProvider: (body: ProviderPayload) => request<Provider>('/api/admin/providers', json(body)),
  updateProvider: (provider: Provider, body: Partial<ProviderPayload>) => request<Provider>(`/api/admin/providers/${provider.id}`, patch({ ...body, expected_revision: provider.revision })),
  deleteProvider: (provider: Provider) => request<{ deleted: boolean }>(revisionQuery(`/api/admin/providers/${provider.id}`, provider.revision), { method: 'DELETE' }),
  setCredential: (provider: Provider, credential: string) => request<{ configured: boolean; credential_ref: string | null }>(`/api/admin/providers/${provider.id}/credential`, { method: 'PUT', body: JSON.stringify({ credential, expected_revision: provider.revision }) }),
  clearCredential: (provider: Provider) => request<{ configured: boolean; credential_ref: string | null }>(revisionQuery(`/api/admin/providers/${provider.id}/credential`, provider.revision), { method: 'DELETE' }),
  createModel: (provider: Provider, body: ModelPayload) => request<Model>(`/api/admin/providers/${provider.id}/models`, json(body)),
  updateModel: (model: Model, body: ModelPayload) => request<Model>(`/api/admin/providers/${model.provider_id}/models/${model.id}`, patch({ ...body, expected_revision: model.revision })),
  deleteModel: (model: Model) => request<{ deleted: boolean }>(revisionQuery(`/api/admin/providers/${model.provider_id}/models/${model.id}`, model.revision), { method: 'DELETE' }),
  commands: (repo: string) => request<Command[]>(`/api/admin/repositories/${encodedRepo(repo)}/commands`),
  createCommand: (repo: string, body: CommandPayload) => request<Command>(`/api/admin/repositories/${encodedRepo(repo)}/commands`, json(body)),
  updateCommand: (repo: string, command: Command, body: CommandPayload) => request<Command>(`/api/admin/repositories/${encodedRepo(repo)}/commands/${command.id}`, patch({ ...body, expected_revision: command.revision })),
  deleteCommand: (repo: string, command: Command) => request<{ deleted: boolean }>(revisionQuery(`/api/admin/repositories/${encodedRepo(repo)}/commands/${command.id}`, command.revision), { method: 'DELETE' }),
  effectiveCommand: (repo: string, command: Command) => request<EffectiveConfiguration>(`/api/admin/repositories/${encodedRepo(repo)}/commands/${command.id}/effective`),
  profile: (repo: string) => request<ConversationProfile>(`/api/admin/repositories/${encodedRepo(repo)}/conversation-profile`),
  saveProfile: (repo: string, profile: ConversationProfile, body: ProfilePayload) => request<ConversationProfile>(`/api/admin/repositories/${encodedRepo(repo)}/conversation-profile`, { method: 'PUT', body: JSON.stringify({ ...body, expected_revision: profile.revision }) }),
  effectiveProfile: (repo: string) => request<EffectiveConfiguration>(`/api/admin/repositories/${encodedRepo(repo)}/conversation-profile/effective`),
  repositoryWorkflows: (repo: string) => request<WorkflowRule[]>(`/api/admin/repositories/${encodedRepo(repo)}/workflows`),
  createRepositoryWorkflow: (repo: string, body: WorkflowRulePayload) => request<WorkflowRule>(`/api/admin/repositories/${encodedRepo(repo)}/workflows`, json(body)),
  updateRepositoryWorkflow: (repo: string, rule: WorkflowRule, body: Partial<WorkflowRulePayload>) => request<WorkflowRule>(`/api/admin/repositories/${encodedRepo(repo)}/workflows/${rule.id}`, patch({ ...body, expected_revision: rule.revision })),
  deleteRepositoryWorkflow: (repo: string, rule: WorkflowRule) => request<{ deleted: boolean }>(revisionQuery(`/api/admin/repositories/${encodedRepo(repo)}/workflows/${rule.id}`, rule.revision), { method: 'DELETE' }),
  workflowsOverview: () => request<WorkflowOverview>('/api/admin/workflows'),
  workflowTriggers: (options?: { repo?: string; repository_id?: string; rule_id?: string; status?: AutomationTriggerStatus; limit?: number }) => {
    const params = new URLSearchParams();
    if (options?.repo) params.set('repo', options.repo);
    if (options?.repository_id) params.set('repository_id', options.repository_id);
    if (options?.rule_id) params.set('rule_id', options.rule_id);
    if (options?.status) params.set('status', options.status);
    if (options?.limit) params.set('limit', String(options.limit));
    const qs = params.toString();
    return request<AutomationTrigger[]>(`/api/admin/workflows/triggers${qs ? `?${qs}` : ''}`);
  },
  runs: (options?: { repo?: string; limit?: number }) => {
    const params = new URLSearchParams();
    if (options?.repo) params.set('repo', options.repo);
    if (options?.limit) params.set('limit', String(options.limit));
    const qs = params.toString();
    return request<TraceRunListItem[]>(`/api/admin/runs${qs ? `?${qs}` : ''}`);
  },
  runTrace: (runId: string) => request<TraceProjection>(`/api/admin/runs/${encodeURIComponent(runId)}/trace`),
  resolveRunTrace: (query: string) => request<TraceProjection>(`/api/admin/runs/resolve?q=${encodeURIComponent(query)}`),
  globalAccessPolicy: () => request<GlobalAccessPolicy>('/api/admin/global-access-policy'),
  updateGlobalAccessPolicy: (allowStrangerLv0: boolean) =>
    request<GlobalAccessPolicy>('/api/admin/global-access-policy', {
      method: 'PUT',
      body: JSON.stringify({ allow_stranger_lv0: allowStrangerLv0 }),
    }),
  globalActorPermissions: () => request<GlobalActorPermission[]>('/api/admin/global-actor-permissions'),
  createGlobalActorPermission: (body: RepoActorPermissionPayload) =>
    request<GlobalActorPermission>('/api/admin/global-actor-permissions', json(body)),
  updateGlobalActorPermission: (id: string, body: RepoActorPermissionPatch) =>
    request<GlobalActorPermission>(`/api/admin/global-actor-permissions/${encodeURIComponent(id)}`, patch(body)),
  deleteGlobalActorPermission: (id: string) =>
    request<{ deleted: boolean; id: string }>(`/api/admin/global-actor-permissions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  accessPolicy: (repo: string) => request<RepoAccessPolicy>(`/api/admin/repositories/${encodedRepo(repo)}/access-policy`),
  updateAccessPolicy: (repo: string, body: { inherit_global?: boolean; allow_stranger_lv0?: boolean }) =>
    request<RepoAccessPolicy>(`/api/admin/repositories/${encodedRepo(repo)}/access-policy`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  actorPermissions: (repo: string) => request<RepoActorPermission[]>(`/api/admin/repositories/${encodedRepo(repo)}/actor-permissions`),
  createActorPermission: (repo: string, body: RepoActorPermissionPayload) =>
    request<RepoActorPermission>(`/api/admin/repositories/${encodedRepo(repo)}/actor-permissions`, json(body)),
  updateActorPermission: (repo: string, id: string, body: RepoActorPermissionPatch) =>
    request<RepoActorPermission>(`/api/admin/repositories/${encodedRepo(repo)}/actor-permissions/${encodeURIComponent(id)}`, patch(body)),
  deleteActorPermission: (repo: string, id: string) =>
    request<{ deleted: boolean; id: string }>(`/api/admin/repositories/${encodedRepo(repo)}/actor-permissions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  repositoryMemories: (repo: string, status: 'active' | 'deleted' | 'all' = 'active') =>
    request<RepoMemoryItem[]>(`/api/admin/repositories/${encodedRepo(repo)}/memories?status=${encodeURIComponent(status)}`),
  createRepositoryMemory: (repo: string, body: RepoMemoryCreatePayload) =>
    request<RepoMemoryItem>(`/api/admin/repositories/${encodedRepo(repo)}/memories`, json(body)),
  updateRepositoryMemory: (repo: string, id: string, body: RepoMemoryPatchPayload) =>
    request<RepoMemoryItem>(`/api/admin/repositories/${encodedRepo(repo)}/memories/${encodeURIComponent(id)}`, patch(body)),
  deleteRepositoryMemory: (repo: string, id: string) =>
    request<{ deleted: boolean; id: string }>(`/api/admin/repositories/${encodedRepo(repo)}/memories/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};

export type TraceCardKind =
  | 'run'
  | 'workspace'
  | 'ci'
  | 'model'
  | 'tool'
  | 'validation'
  | 'git'
  | 'publication'
  | 'human'
  | 'error';

export type TraceStatus = 'succeeded' | 'awaiting_approval' | 'needs_human' | 'failed' | 'running' | 'paused' | 'unknown';

export interface TraceRunListItem {
  run_id: string;
  repo: string | null;
  pr_number: number | null;
  command: string | null;
  model: string | null;
  provider: string | null;
  status: TraceStatus;
  raw_status: string;
  started_at: string | null;
  duration_ms: number | null;
  execution_id: number | null;
  request_author: string | null;
  entry: string | null;
}

export interface TraceTokenStats {
  total: number;
  input: number;
  cache_hit: number;
  cache_miss: number;
  output: number;
  reasoning: number;
  text: number;
  peak_input: number | null;
  output_budget: number | null;
  usage_complete: boolean;
}

export interface TraceTimingSegment {
  key: string;
  label: string;
  ms: number;
  tone: 'accent' | 'sand' | 'sage' | 'ochre' | 'slate' | 'danger' | 'plum';
}

export interface TraceContextSlot {
  label: string;
  kind: 'prompt' | 'skill' | 'seed' | 'request';
  bytes: number;
  tone: 'accent' | 'plum' | 'slate' | 'ochre' | 'sage' | 'sand';
}

export interface TraceCard {
  id: string;
  parent_id: string | null;
  kind: TraceCardKind;
  title: string;
  highlight: string;
  status: TraceStatus;
  raw_status: string;
  offset_ms: number;
  duration_ms: number;
  stack_count?: number;
  source_events: string[];
  model?: string | null;
  provider?: string | null;
  http_status?: number | null;
  finish_reason?: string | null;
  retries?: number;
  body_chars?: number | null;
  output_budget?: number | null;
  tokens?: {
    total: number;
    input: number;
    cache_hit: number;
    cache_miss: number;
    output: number;
    reasoning: number;
    text: number;
  };
  reasoning?: string | null;
  invocations?: string[];
  tool_name?: string | null;
  args?: unknown;
  args_chars?: number | null;
  result_chars?: number | null;
  exit_code?: number | null;
  truncated?: boolean;
  sha256?: string | null;
  error?: string | null;
  input_excerpt?: string | null;
  output_excerpt?: string | null;
  detail?: Record<string, unknown>;
  children?: TraceCard[];
}

export interface TraceRawEventItem {
  id: string;
  index: number;
  time: string;
  offset_ms: number;
  kind: string;
  title: string;
  source_event: string;
  status: string | null;
  duration_ms: number | null;
  detail_summary: string;
  card_id: string;
  detail?: Record<string, unknown>;
}

export interface TracePublicationRecord {
  purpose: string;
  artifacts: string[];
  status?: string;
  state: 'delivered' | 'blocked' | 'pending' | 'stale' | 'unknown';
  classification: 'delivered' | 'retryable' | 'permanent' | 'stale' | 'unknown';
  deliveryId?: string;
  remoteId?: number;
  remoteUrl?: string;
  publishedAt?: string;
  httpStatus?: number | null;
  errorMessage?: string | null;
}

export interface TraceProjection {
  schema_version: 'patchpaw.trace-projection.v1';
  run: {
    run_id: string;
    repo: string | null;
    pr_number: number | null;
    command: string | null;
    permission: string | null;
    execution_id: number | null;
    worker: 'idle' | 'running' | 'interrupted' | 'unknown';
    status: TraceStatus;
    raw_status: string;
    current_activity: string;
    provider: string | null;
    model: string | null;
    started_at: string | null;
    last_event_at: string | null;
    request_author: string | null;
    entry: string | null;
    base_ref: string | null;
    base_tip_sha: string | null;
    initial_head_sha: string | null;
    final_head_sha: string | null;
    snapshot_sha256: string | null;
    duration_ms: number | null;
    extent_ms: number;
    malformed_lines: number;
  };
  metrics: {
    raw_event_count: number;
    model_calls: number;
    attempts: number;
    retries: number;
    tool_calls: number;
    tool_errors: number;
    errors: number;
    git_calls: number;
    validations: number;
    ci_polls: number;
    commits: number;
    pushes: number;
    remote_confirmations: number;
    budget_status: 'normal' | 'warning' | 'critical' | 'exhausted';
  };
  tokens: TraceTokenStats;
  timing_breakdown: TraceTimingSegment[];
  context_slots: TraceContextSlot[];
  skills: Array<{ name: string; revision?: number | null }>;
  tool_summary: Array<{ name: string; count: number; errors: number }>;
  publication: {
    records: TracePublicationRecord[];
    primary: TracePublicationRecord | null;
    blocked_without_delivery: boolean;
    any_delivered: boolean;
    plan_id: string | null;
    result_body_excerpt: string | null;
  };
  cards: TraceCard[];
  raw_events: TraceRawEventItem[];
}

export interface PromptPayload { slug: string; title: string; role?: string | null; content: string; enabled?: boolean }
export interface SkillPayload { slug: string; title: string; description?: string; content: string; enabled?: boolean }
export interface ProviderPayload {
  type: ProviderType;
  display_name: string;
  base_url: string;
  credential_ref?: string | null;
  request_options?: Record<string, string | number | boolean>;
  embedding_enabled?: boolean;
  embedding_model?: string | null;
  embedding_dimension?: number | null;
  embedding_base_url?: string | null;
  enabled?: boolean;
}
export interface RepoActorPermissionPayload {
  github_user_id: string;
  login_cached?: string | null;
  tier: ActorPermissionTier;
}
export interface RepoActorPermissionPatch {
  github_user_id?: string;
  login_cached?: string | null;
  tier?: ActorPermissionTier;
}
export interface RepoMemoryCreatePayload {
  fact_key?: string;
  kind?: string;
  content: string;
  keywords?: string[];
}
export interface RepoMemoryPatchPayload {
  fact_key?: string;
  kind?: string;
  content?: string;
  keywords?: string[];
  status?: MemoryStatus;
}
export interface ScmConnectionPayload { id?: string; kind: 'gitlab'; instance_url: string; webhook_mode?: 'secret' | 'signing'; bot_user_id?: string | null; bot_login?: string | null; project_ids: string[]; enabled?: boolean }
export interface ModelPayload { model_identifier: string; display_name?: string; enabled?: boolean }
export interface CommandPayload {
  slash_name: string;
  display_name: string;
  description: string;
  execution_type: ExecutionType;
  permission: Permission;
  provider_model_id: string;
  enabled: boolean;
  prompt_bindings: PromptBinding[];
  skill_bindings: SkillBinding[];
}
export interface ProfilePayload {
  display_name: string;
  provider_model_id: string;
  enabled: boolean;
  prompt_bindings: PromptBinding[];
  skill_bindings: SkillBinding[];
}
export interface WorkflowRulePayload {
  slug: string;
  display_name: string;
  description?: string;
  trigger_type: WorkflowTriggerType;
  command_id: string;
  enabled?: boolean;
  filters?: Partial<WorkflowRuleFilters>;
  guardrails?: Partial<WorkflowRuleGuardrails>;
}
