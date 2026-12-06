import { listRunManifests, resolveRun, RunResolutionError, type ResolvedRun } from './run-resolver.ts';
import { readCommandFacts, readNormalizedTrace, readRunArtifact } from './run-reader.ts';
import { readPublicationView, type PublicationRecord } from './publication.ts';
import { summarizeRun } from './run-summary.ts';
import { redactText, redactValue } from './redaction.ts';
import type { ObservableEvent, ObservableKind } from './types.ts';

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
  kind: ObservableKind;
  title: string;
  source_event: string;
  status: string | null;
  duration_ms: number | null;
  detail_summary: string;
  card_id: string;
  detail?: Record<string, unknown>;
}

export interface TraceProjectionDto {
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
    records: PublicationRecord[];
    primary: PublicationRecord | null;
    blocked_without_delivery: boolean;
    any_delivered: boolean;
    plan_id: string | null;
    result_body_excerpt: string | null;
  };
  cards: TraceCard[];
  raw_events: TraceRawEventItem[];
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function manifestRepo(manifest: Record<string, unknown> | undefined): string | null {
  if (!manifest) return null;
  for (const key of ['repo', 'repository', 'repository_path', 'path_with_namespace', 'full_name']) {
    const val = asString(manifest[key]);
    if (val) return val;
  }
  return null;
}

function manifestCommand(manifest: Record<string, unknown> | undefined): string | null {
  if (!manifest) return null;
  const direct = asString(manifest.command);
  if (direct) return direct;
  const chain = manifest.task_chain;
  if (Array.isArray(chain) && typeof chain[0] === 'string') return chain[0];
  return null;
}

export function normalizeTraceStatus(rawStatus: string | null | undefined, worker?: string): TraceStatus {
  const s = (rawStatus ?? '').toLowerCase();
  if (worker === 'running' && (!s || s === 'active' || s === 'running' || s === 'inspect' || s === 'workspace' || s === 'execute')) {
    return 'running';
  }
  if (
    s.endsWith('_completed')
    || ['completed', 'succeeded', 'success', 'delivered', 'fixed', 'reviewed', 'replied', 'clean', 'no_conflict'].includes(s)
  ) {
    return 'succeeded';
  }
  if (s === 'awaiting_approval' || s === 'proposal_published' || s === 'plan_published') return 'awaiting_approval';
  if (s === 'needs_human' || s === 'human_help_requested') return 'needs_human';
  if (s === 'paused' || s === 'stopped' || s === 'interrupted') return 'paused';
  if (
    s.includes('fail')
    || s.includes('error')
    || s.endsWith('_unavailable')
    || s.endsWith('_exhausted')
    || s === 'ci_still_red'
    || s === 'timed_out'
    || s === 'blocked'
  ) {
    return 'failed';
  }
  if (s === 'active' || s === 'running') return 'running';
  return 'unknown';
}

function parseTimestamp(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function unescapeJsonFragment(fragment: string): string {
  try {
    return JSON.parse(`"${fragment}"`) as string;
  } catch {
    return fragment
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
}

/**
 * Safely extract reasoning/thinking text and assistant content from a bounded
 * OpenAI-compatible `model_response.raw_excerpt`, including truncated excerpts.
 */
export function extractFromModelResponseExcerpt(rawExcerpt: string | null | undefined): {
  reasoning: string | null;
  content: string | null;
  toolNames: string[];
} {
  if (!rawExcerpt) return { reasoning: null, content: null, toolNames: [] };
  let reasoning: string | null = null;
  let content: string | null = null;
  const toolNames: string[] = [];

  try {
    const parsed = JSON.parse(rawExcerpt) as Record<string, unknown>;
    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const first = asObject(choices[0]);
    const message = asObject(first?.message);
    if (message) {
      reasoning = asString(message.reasoning_content) ?? asString(message.reasoning) ?? asString(message.thinking);
      content = asString(message.content);
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      for (const call of calls) {
        const fn = asObject(asObject(call)?.function);
        const name = asString(fn?.name);
        if (name) toolNames.push(name);
      }
    }
  } catch {
    // Handle bounded/truncated JSON strings cleanly without throwing
    const reasoningMatch = rawExcerpt.match(/"(?:reasoning_content|reasoning|thinking)"\s*:\s*"((?:\\.|[^"\\])*)/);
    if (reasoningMatch?.[1]) {
      reasoning = unescapeJsonFragment(reasoningMatch[1]).slice(0, 3500);
    }
    const contentMatch = rawExcerpt.match(/"content"\s*:\s*"((?:\\.|[^"\\])*)/);
    if (contentMatch?.[1]) {
      content = unescapeJsonFragment(contentMatch[1]).slice(0, 2000);
    }
    const toolMatches = rawExcerpt.matchAll(/"function"\s*:\s*\{\s*"name"\s*:\s*"([^"]+)"/g);
    for (const match of toolMatches) {
      if (match[1]) toolNames.push(match[1]);
    }
  }

  return {
    reasoning: reasoning ? redactText(reasoning) : null,
    content: content ? redactText(content) : null,
    toolNames,
  };
}

interface ParsedUsage {
  input: number;
  cacheHit: number;
  cacheMiss: number;
  output: number;
  reasoning: number;
  text: number;
  total: number;
}

function parseStepUsage(usageRaw: unknown): ParsedUsage | null {
  const u = asObject(usageRaw);
  if (!u) return null;
  const rawObj = asObject(u.raw);
  const rawInput = asObject(rawObj?.inputTokens);
  const rawOutput = asObject(rawObj?.outputTokens);
  const innerRaw = asObject(rawObj?.raw);
  const promptDetails = asObject(innerRaw?.prompt_tokens_details);
  const completionDetails = asObject(innerRaw?.completion_tokens_details);

  const input = asNumber(u.inputTokens) ?? asNumber(u.promptTokens) ?? asNumber(rawInput?.total) ?? asNumber(innerRaw?.prompt_tokens) ?? 0;
  const output = asNumber(u.outputTokens) ?? asNumber(u.completionTokens) ?? asNumber(rawOutput?.total) ?? asNumber(innerRaw?.completion_tokens) ?? 0;
  const total = asNumber(u.totalTokens) ?? asNumber(innerRaw?.total_tokens) ?? (input + output);
  const cacheHit = asNumber(u.cachedInputTokens) ?? asNumber(rawInput?.cacheRead) ?? asNumber(promptDetails?.cached_tokens) ?? 0;
  const cacheMiss = asNumber(rawInput?.noCache) ?? Math.max(0, input - cacheHit);
  const reasoning = asNumber(u.reasoningTokens) ?? asNumber(rawOutput?.reasoning) ?? asNumber(completionDetails?.reasoning_tokens) ?? 0;
  const text = asNumber(rawOutput?.text) ?? Math.max(0, output - reasoning);

  if (total === 0 && input === 0 && output === 0) return null;
  return { input, cacheHit, cacheMiss, output, reasoning, text, total };
}

function shortSummaryFromDetail(event: ObservableEvent): string {
  const d = event.detail;
  if (!d) return '';
  const parts: string[] = [];
  const preferred = ['phase', 'tool', 'model', 'provider', 'status', 'finish_reason', 'exit_code', 'exitCode', 'reason', 'error', 'sha', 'state', 'command', 'path', 'duration_ms'];
  for (const key of preferred) {
    const val = d[key];
    if (val === undefined || val === null || val === '') continue;
    const text = typeof val === 'string' ? val.slice(0, 80) : typeof val === 'number' || typeof val === 'boolean' ? String(val) : '';
    if (text) parts.push(`${key}=${text}`);
    if (parts.length >= 4) break;
  }
  return redactText(parts.join(' · '));
}

function friendlyToolTitle(toolName: string): string {
  const map: Record<string, string> = {
    git_diff: 'git_diff',
    mastra_workspace_read_file: '读取文件',
    mastra_workspace_edit_file: '编辑文件',
    mastra_workspace_write_file: '写入文件',
    mastra_workspace_grep: '工作区搜索',
    mastra_workspace_list_files: '列出文件',
    mastra_workspace_file_stat: '文件信息',
    mastra_workspace_execute_command: '执行命令',
    read_current_base_file: '读取基线文件',
    grep_current_base: '搜索基线分支',
    list_current_base_files: '列出基线文件',
    read_ci_evidence: '读取 CI 证据',
    read_pr_comments: '读取 PR 评论',
    reply_to_pr: '回复 PR',
    request_human_help: '向人类求助',
    submit_stop_report: '提交暂停报告',
    task_write: '记录任务清单',
    task_update: '更新任务状态',
  };
  return map[toolName] ?? toolName;
}

function toolHighlight(toolName: string, args: unknown, error: string | null, exitCode: number | null): string {
  if (error) return error.slice(0, 72);
  const obj = asObject(args);
  if (obj) {
    if (typeof obj.path === 'string' && obj.path) return obj.path;
    if (typeof obj.pattern === 'string' && obj.pattern) return obj.pattern;
    if (typeof obj.query === 'string' && obj.query) return obj.query;
    if (typeof obj.command === 'string' && obj.command) return obj.command.slice(0, 64);
    if (typeof obj.reason === 'string' && obj.reason) return obj.reason.slice(0, 64);
  }
  if (exitCode !== null) return `exit ${exitCode}`;
  return toolName;
}

export async function listTraceRuns(
  runtimeHome: string,
  options: { repo?: string; limit?: number } = {},
): Promise<TraceRunListItem[]> {
  const listed = await listRunManifests(runtimeHome);
  const repoFilter = options.repo?.trim().toLowerCase();
  const limit = Math.min(300, Math.max(1, options.limit ?? 100));
  const items: TraceRunListItem[] = [];

  for (const entry of listed) {
    if (entry.error || !entry.runId || !entry.manifest) continue;
    const repo = manifestRepo(entry.manifest);
    if (repoFilter && (!repo || !repo.toLowerCase().includes(repoFilter))) continue;
    const rawStatus = asString(entry.result?.status) ?? 'active';
    items.push({
      run_id: entry.runId,
      repo,
      pr_number: asNumber(entry.manifest.pr_number),
      command: manifestCommand(entry.manifest),
      model: asString(entry.manifest.model),
      provider: asString(entry.manifest.provider),
      status: normalizeTraceStatus(rawStatus),
      raw_status: rawStatus,
      started_at: entry.startedAt ?? asString(entry.manifest.started_at),
      duration_ms: asNumber(entry.result?.duration_ms),
      execution_id: asNumber(entry.manifest.execution_id),
      request_author: asString(entry.manifest.request_author),
      entry: asString(entry.manifest.entry),
    });
    if (items.length >= limit) break;
  }

  return redactValue(items) as TraceRunListItem[];
}

export async function resolveRunByQuery(runtimeHome: string, query: string): Promise<ResolvedRun> {
  const trimmed = query.trim();
  if (!trimmed) throw new RunResolutionError('invalid_target', 'Search query cannot be empty.');

  // Match explicit `owner/repo#123` or `owner/repo 123`
  const prMatch = trimmed.match(/^([^\s#]+)#(\d+)$/) ?? trimmed.match(/^([^\s]+)\s+#?(\d+)$/);
  if (prMatch) {
    return resolveRun({ repo: prMatch[1], changeNumber: Number(prMatch[2]), runtimeHome });
  }

  // Try direct run ID first
  try {
    return await resolveRun({ runId: trimmed, runtimeHome });
  } catch (error) {
    if (!(error instanceof RunResolutionError)) throw error;
  }

  // Fallback: substring match across local manifests (Run ID, repo, or #PR)
  const listed = await listRunManifests(runtimeHome);
  const needle = trimmed.toLowerCase();
  const match = listed.find(item => {
    if (item.error || !item.runId || !item.manifest) return false;
    const repo = manifestRepo(item.manifest)?.toLowerCase() ?? '';
    const pr = asNumber(item.manifest.pr_number);
    return item.runId.toLowerCase().includes(needle)
      || (pr !== null && (`#${pr}` === needle || `${repo}#${pr}`.includes(needle)))
      || repo.includes(needle);
  });
  if (!match?.runId) {
    throw new RunResolutionError('run_not_found', `No local run matched "${trimmed}".`);
  }
  return resolveRun({ runId: match.runId, runtimeHome });
}

export async function buildTraceProjection(
  runtimeHome: string,
  target: { runId?: string; repo?: string; changeNumber?: number; query?: string },
): Promise<TraceProjectionDto> {
  const resolved = target.query !== undefined
    ? await resolveRunByQuery(runtimeHome, target.query)
    : await resolveRun({ runId: target.runId, repo: target.repo, changeNumber: target.changeNumber, runtimeHome });

  const [traceData, commandFacts, snapshotArtifact] = await Promise.all([
    readNormalizedTrace(resolved),
    readCommandFacts(resolved.dir),
    readRunArtifact(resolved.dir, 'command-snapshot.json'),
  ]);

  const events = traceData.events;
  const publication = await readPublicationView({
    dir: resolved.dir,
    events,
    terminal: Boolean(resolved.result),
  });
  const summary = summarizeRun({
    runId: resolved.runId,
    manifest: resolved.manifest,
    result: resolved.result,
    state: resolved.state,
    events,
    publication,
    command: commandFacts,
  });

  // Compute reference timeline bounds
  const manifestStartMs = parseTimestamp(asString(resolved.manifest.started_at));
  const firstEventMs = parseTimestamp(events[0]?.time);
  const baseMs = manifestStartMs ?? firstEventMs ?? 0;
  const lastEventMs = parseTimestamp(events.at(-1)?.time);
  const resultDurationMs = asNumber(resolved.result?.duration_ms);
  const computedSpan = lastEventMs !== null ? Math.max(0, lastEventMs - baseMs) : 0;
  const extentMs = Math.max(resultDurationMs ?? 0, computedSpan, 1);

  const offsetOf = (iso: string | undefined) => {
    const ms = parseTimestamp(iso);
    if (ms === null) return 0;
    return Math.max(0, ms - baseMs);
  };

  // Context slots & skills from command-snapshot.json
  const snapshot = snapshotArtifact.value;
  const contextSlots: TraceContextSlot[] = [];
  const skills: Array<{ name: string; revision?: number | null }> = [];
  const slotTones: Array<TraceContextSlot['tone']> = ['accent', 'plum', 'slate', 'ochre', 'sage', 'sand'];
  const composition = asObject(snapshot?.composition);
  const parts = Array.isArray(composition?.parts) ? composition.parts : [];
  let promptBytesTotal = 0;
  let skillBytesTotal = 0;

  parts.forEach((rawPart, index) => {
    const part = asObject(rawPart);
    if (!part) return;
    const kind = part.kind === 'skill' ? 'skill' : 'prompt';
    const slug = asString(part.slug) ?? asString(part.role) ?? `part-${index + 1}`;
    const content = typeof part.content === 'string' ? part.content : '';
    const bytes = Buffer.byteLength(content, 'utf8');
    if (kind === 'skill') {
      skillBytesTotal += bytes;
      skills.push({ name: slug, revision: asNumber(part.revision) });
    } else {
      promptBytesTotal += bytes;
    }
    if (contextSlots.length < 5) {
      contextSlots.push({
        label: `${kind === 'skill' ? 'Skill' : 'Prompt'} ${slug}`,
        kind,
        bytes,
        tone: slotTones[contextSlots.length % slotTones.length],
      });
    }
  });

  // Add initial seed prompt size if present in task_turn_start
  let initialSeedBytes = 0;
  let firstRequestBodyBytes = 0;
  let outputBudget: number | null = asNumber(asObject(snapshot?.output_budget)?.effective);

  // Build semantic cards from trace events
  const runCardId = 'run-root';
  const runStatus = normalizeTraceStatus(summary.status, summary.worker);
  const cmdName = manifestCommand(resolved.manifest) ?? summary.task ?? 'run';

  const workspaceChildren: TraceCard[] = [];
  const ciChildren: TraceCard[] = [];
  const gitDeliverChildren: TraceCard[] = [];
  const validationCards: TraceCard[] = [];
  const publicationCards: TraceCard[] = [];
  const errorCards: TraceCard[] = [];
  const modelRounds: Array<{ card: TraceCard; tools: TraceCard[] }> = [];

  // Trackers for pairing start/end events
  interface PendingModel {
    roundIndex: number;
    requestKey: string;
    startOffset: number;
    provider: string | null;
    model: string | null;
    bodyChars: number | null;
    outputBudget: number | null;
    inputExcerpt: string | null;
    retries: number;
    httpStatus: number | null;
    durationMs: number | null;
    rawExcerpt: string | null;
    error: string | null;
    sourceEvents: string[];
    card: TraceCard;
    tools: TraceCard[];
  }

  let roundCounter = 0;
  let activeModel: PendingModel | null = null;
  const activeModelByReq = new Map<string, PendingModel>();
  const pendingTools = new Map<string, { startOffset: number; toolName: string; args: unknown; argsChars: number | null; parentModel: PendingModel | null; rawIndices: number[] }>();
  const toolCounts = new Map<string, { count: number; errors: number }>();

  let gitCount = 0;
  let modelMsTotal = 0;
  let toolMsTotal = 0;
  let validationMsTotal = 0;
  let budgetStatus: TraceProjectionDto['metrics']['budget_status'] = 'normal';

  // Token accumulators
  let tokTotal = 0;
  let tokInput = 0;
  let tokCacheHit = 0;
  let tokCacheMiss = 0;
  let tokOutput = 0;
  let tokReasoning = 0;
  let tokText = 0;
  let peakInput: number | null = null;
  let stepsWithUsage = 0;
  let totalModelSteps = 0;

  const rawEvents: TraceRawEventItem[] = [];

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const src = ev.sourceEvent ?? '';
    const d = ev.detail ?? {};
    const offset = offsetOf(ev.time);
    let mappedCardId = runCardId;

    if (src === 'git') gitCount++;
    if (src === 'budget_warning' && budgetStatus === 'normal') budgetStatus = 'warning';
    if (src === 'budget_critical' && budgetStatus !== 'exhausted') budgetStatus = 'critical';
    if (src === 'budget_exhausted') budgetStatus = 'exhausted';

    if (src === 'task_turn_start') {
      const promptText = asString(d.prompt);
      if (promptText && initialSeedBytes === 0) {
        initialSeedBytes = Buffer.byteLength(promptText, 'utf8');
      }
    }

    // Workspace & initial prep events (before first model call)
    if (
      (src === 'phase' && ['inspect', 'workspace', 'prepare'].includes(String(d.phase ?? '')))
      || ['repo_cache_fetched', 'repo_cache_initialized', 'worktree_created', 'workspace_resumed', 'workspace_evidence_captured'].includes(src)
    ) {
      const childId = `ws-${workspaceChildren.length + 1}`;
      mappedCardId = 'prep-workspace';
      const phaseLabel = src === 'phase' ? `阶段 · ${String(d.phase ?? '')}` : ev.title;
      workspaceChildren.push({
        id: childId,
        parent_id: 'prep-workspace',
        kind: 'workspace',
        title: phaseLabel,
        highlight: shortSummaryFromDetail(ev) || src,
        status: 'succeeded',
        raw_status: 'succeeded',
        offset_ms: offset,
        duration_ms: asNumber(d.duration_ms) ?? 0,
        source_events: [src],
        detail: d,
      });
    } else if (src === 'ci_poll' || src === 'ci_failure_evidence' || (src === 'phase' && String(d.phase ?? '') === 'ci')) {
      const childId = `ci-${ciChildren.length + 1}`;
      mappedCardId = 'ci-stage';
      ciChildren.push({
        id: childId,
        parent_id: 'ci-stage',
        kind: 'ci',
        title: src === 'ci_poll' ? `CI 轮询 #${ciChildren.length + 1}` : src === 'ci_failure_evidence' ? 'CI 失败证据' : '阶段 · CI',
        highlight: (asString(d.state) ?? asString(d.job) ?? asString(d.workflow) ?? shortSummaryFromDetail(ev)) || src,
        status: asString(d.conclusion) === 'failure' ? 'failed' : 'succeeded',
        raw_status: asString(d.conclusion) ?? asString(d.state) ?? 'observed',
        offset_ms: offset,
        duration_ms: asNumber(d.duration_ms) ?? 0,
        source_events: [src],
        detail: d,
      });
    } else if (src === 'model_request') {
      roundCounter++;
      const reqKey = String(d.request ?? roundCounter);
      const bodyChars = asNumber(d.body_chars);
      if (bodyChars && firstRequestBodyBytes === 0) firstRequestBodyBytes = bodyChars;
      const reqBudget = asNumber(d.output_budget);
      if (reqBudget && outputBudget === null) outputBudget = reqBudget;

      const cardId = `model-${roundCounter}`;
      mappedCardId = cardId;
      const card: TraceCard = {
        id: cardId,
        parent_id: runCardId,
        kind: 'model',
        title: `模型思考 · 第 ${roundCounter} 轮`,
        highlight: asString(d.model) ?? summary.model ?? '模型请求中',
        status: 'running',
        raw_status: 'running',
        offset_ms: offset,
        duration_ms: 0,
        source_events: [`model_request#${reqKey}`],
        model: asString(d.model) ?? summary.model ?? null,
        provider: asString(d.provider) ?? summary.provider ?? null,
        body_chars: bodyChars,
        output_budget: reqBudget ?? outputBudget,
        input_excerpt: asString(d.body_excerpt),
        retries: 0,
        invocations: [],
      };
      const pending: PendingModel = {
        roundIndex: roundCounter,
        requestKey: reqKey,
        startOffset: offset,
        provider: card.provider ?? null,
        model: card.model ?? null,
        bodyChars,
        outputBudget: card.output_budget ?? null,
        inputExcerpt: card.input_excerpt ?? null,
        retries: 0,
        httpStatus: null,
        durationMs: null,
        rawExcerpt: null,
        error: null,
        sourceEvents: card.source_events,
        card,
        tools: [],
      };
      activeModel = pending;
      activeModelByReq.set(reqKey, pending);
      modelRounds.push({ card, tools: pending.tools });
    } else if (src === 'provider_attempt' || src === 'provider_retry' || src === 'provider_error') {
      const reqKey = d.request !== undefined ? String(d.request) : activeModel?.requestKey;
      const targetModel = (reqKey ? activeModelByReq.get(reqKey) : undefined) ?? activeModel;
      if (targetModel) {
        mappedCardId = targetModel.card.id;
        targetModel.sourceEvents.push(src);
        if (src === 'provider_retry') {
          targetModel.retries++;
          targetModel.card.retries = targetModel.retries;
        }
        if (src === 'provider_error') {
          targetModel.error = asString(d.reason) ?? asString(d.code) ?? asString(d.message) ?? 'provider_error';
          targetModel.card.error = targetModel.error;
          targetModel.card.status = 'failed';
          targetModel.card.raw_status = 'provider_error';
          targetModel.card.highlight = `Provider 错误: ${targetModel.error}`;
          const errDur = asNumber(d.duration_ms);
          if (errDur) targetModel.card.duration_ms += errDur;
        }
      }
    } else if (src === 'model_response') {
      const reqKey = d.request !== undefined ? String(d.request) : activeModel?.requestKey;
      const targetModel = (reqKey ? activeModelByReq.get(reqKey) : undefined) ?? activeModel;
      if (targetModel) {
        mappedCardId = targetModel.card.id;
        targetModel.sourceEvents.push(`model_response#${reqKey ?? targetModel.roundIndex}`);
        const dur = asNumber(d.duration_ms) ?? Math.max(0, offset - targetModel.startOffset);
        modelMsTotal += dur;
        targetModel.durationMs = dur;
        targetModel.card.duration_ms = Math.max(targetModel.card.duration_ms, dur);
        targetModel.httpStatus = asNumber(d.status);
        targetModel.card.http_status = targetModel.httpStatus;
        const ok = targetModel.httpStatus === null || (targetModel.httpStatus >= 200 && targetModel.httpStatus < 300);
        targetModel.card.status = ok ? 'succeeded' : 'failed';
        targetModel.card.raw_status = targetModel.retries > 0 && ok ? 'retried_ok' : ok ? 'succeeded' : `http_${targetModel.httpStatus}`;
        const rawExcerpt = asString(d.raw_excerpt);
        targetModel.rawExcerpt = rawExcerpt;
        const extracted = extractFromModelResponseExcerpt(rawExcerpt);
        if (extracted.reasoning) targetModel.card.reasoning = extracted.reasoning;
        targetModel.card.output_excerpt = extracted.content ?? rawExcerpt;
        if (extracted.toolNames.length > 0) {
          targetModel.card.highlight = extracted.toolNames.length > 1
            ? `并行调用 ${extracted.toolNames.slice(0, 2).join(' + ')}${extracted.toolNames.length > 2 ? ` 等 ${extracted.toolNames.length} 项` : ''}`
            : `调用 ${extracted.toolNames[0]}`;
        } else if (targetModel.retries > 0 && ok) {
          targetModel.card.highlight = `重试 ${targetModel.retries} 次后成功`;
        } else if (ok) {
          targetModel.card.highlight = '模型完成响应';
        }
      }
    } else if (src === 'model_step') {
      totalModelSteps++;
      const targetModel = activeModel;
      if (targetModel) {
        mappedCardId = targetModel.card.id;
        targetModel.sourceEvents.push('model_step');
        const finishReason = asString(d.finish_reason);
        if (finishReason) {
          targetModel.card.finish_reason = finishReason;
          if (finishReason === 'stop' && (!targetModel.tools.length)) {
            targetModel.card.highlight = '输出最终回复';
          }
        }
        const usage = parseStepUsage(d.usage);
        if (usage) {
          stepsWithUsage++;
          tokTotal += usage.total;
          tokInput += usage.input;
          tokCacheHit += usage.cacheHit;
          tokCacheMiss += usage.cacheMiss;
          tokOutput += usage.output;
          tokReasoning += usage.reasoning;
          tokText += usage.text;
          if (peakInput === null || usage.input > peakInput) peakInput = usage.input;
          targetModel.card.tokens = {
            total: usage.total,
            input: usage.input,
            cache_hit: usage.cacheHit,
            cache_miss: usage.cacheMiss,
            output: usage.output,
            reasoning: usage.reasoning,
            text: usage.text,
          };
        }
      }
    } else if (src === 'tool_start') {
      const toolName = asString(d.tool) ?? 'unknown';
      const idxKey = d.index !== undefined ? String(d.index) : `${toolName}-${i}`;
      const toolCardId = `tool-${idxKey}`;
      mappedCardId = toolCardId;
      pendingTools.set(idxKey, {
        startOffset: offset,
        toolName,
        args: d.args,
        argsChars: asNumber(d.args_chars),
        parentModel: activeModel,
        rawIndices: [i],
      });
    } else if (src === 'tool_end') {
      const toolName = asString(d.tool) ?? 'unknown';
      const idxKey = d.index !== undefined ? String(d.index) : [...pendingTools.entries()].find(([, v]) => v.toolName === toolName)?.[0] ?? `${toolName}-${i}`;
      const started = pendingTools.get(idxKey);
      if (started) pendingTools.delete(idxKey);
      const toolCardId = `tool-${idxKey}`;
      mappedCardId = toolCardId;
      const dur = asNumber(d.duration_ms) ?? (started ? Math.max(0, offset - started.startOffset) : 0);
      toolMsTotal += dur;
      const exitCode = asNumber(d.exit_code);
      const errText = asString(d.error);
      const isFailed = Boolean(errText) || (exitCode !== null && exitCode !== 0);
      const isHuman = toolName === 'request_human_help';
      const parent = started?.parentModel ?? activeModel;

      const prevCount = toolCounts.get(toolName) ?? { count: 0, errors: 0 };
      prevCount.count++;
      if (isFailed) prevCount.errors++;
      toolCounts.set(toolName, prevCount);

      const toolCard: TraceCard = {
        id: toolCardId,
        parent_id: parent?.card.id ?? runCardId,
        kind: isHuman ? 'human' : 'tool',
        title: friendlyToolTitle(toolName),
        highlight: toolHighlight(toolName, d.args ?? started?.args, errText, exitCode),
        status: isFailed ? 'failed' : isHuman ? 'needs_human' : 'succeeded',
        raw_status: isFailed ? 'failed' : isHuman ? 'needs_human' : 'succeeded',
        offset_ms: started ? started.startOffset : Math.max(0, offset - dur),
        duration_ms: dur,
        source_events: [`tool_start#${idxKey}`, `tool_end#${idxKey}`],
        tool_name: toolName,
        args: d.args ?? started?.args,
        args_chars: started?.argsChars ?? asNumber(d.args_chars),
        result_chars: asNumber(d.result_chars),
        exit_code: exitCode,
        truncated: Boolean(d.output_truncated || d.truncated),
        sha256: asString(d.output_sha256)?.slice(0, 12) ?? null,
        error: errText,
        output_excerpt: asString(d.output_excerpt),
      };
      if (parent) {
        parent.tools.push(toolCard);
        parent.card.invocations = [...(parent.card.invocations ?? []), toolCard.id];
      } else {
        validationCards.push(toolCard);
      }
    } else if (src === 'validation' || src === 'repair_verification') {
      const valId = `val-${validationCards.length + 1}`;
      mappedCardId = valId;
      const exitCode = asNumber(d.exitCode) ?? asNumber(d.exit_code);
      const dur = asNumber(d.duration_ms) ?? 0;
      validationMsTotal += dur;
      const failed = Boolean(d.timedOut) || (exitCode !== null && exitCode !== 0);
      validationCards.push({
        id: valId,
        parent_id: runCardId,
        kind: 'validation',
        title: src === 'validation' ? '验证命令执行' : '修复验证',
        highlight: asString(d.command)?.slice(0, 60) ?? (failed ? '验证失败' : '验证通过'),
        status: failed ? 'failed' : 'succeeded',
        raw_status: failed ? 'failed' : 'succeeded',
        offset_ms: offset,
        duration_ms: dur,
        source_events: [src],
        exit_code: exitCode,
        output_excerpt: asString(d.stdout) ?? asString(d.stderr),
        detail: d,
      });
    } else if (['repair_commit', 'repair_push', 'repair_push_confirmed', 'conflict_repair_push_confirmed', 'gitlab_conflict_repair_push_confirmed'].includes(src)) {
      const childId = `git-deliver-${gitDeliverChildren.length + 1}`;
      mappedCardId = 'git-delivery';
      gitDeliverChildren.push({
        id: childId,
        parent_id: 'git-delivery',
        kind: 'git',
        title: ev.title,
        highlight: asString(d.sha)?.slice(0, 8) ?? asString(d.branch) ?? src,
        status: 'succeeded',
        raw_status: 'succeeded',
        offset_ms: offset,
        duration_ms: asNumber(d.duration_ms) ?? 0,
        source_events: [src],
        detail: d,
      });
    } else if (ev.kind === 'publication' || src === 'execution_completed' || src === 'execution_paused') {
      mappedCardId = 'pub-final';
      publicationCards.push({
        id: `pub-ev-${publicationCards.length + 1}`,
        parent_id: 'pub-final',
        kind: 'publication',
        title: ev.title,
        highlight: (asString(d.status) ?? asString(d.purpose) ?? shortSummaryFromDetail(ev)) || src,
        status: src.includes('failed') ? 'failed' : runStatus,
        raw_status: asString(d.status) ?? src,
        offset_ms: offset,
        duration_ms: asNumber(d.duration_ms) ?? 0,
        source_events: [src],
        detail: d,
      });
    } else if (src === 'run_error') {
      const errId = `err-${errorCards.length + 1}`;
      mappedCardId = errId;
      errorCards.push({
        id: errId,
        parent_id: runCardId,
        kind: 'error',
        title: '运行异常',
        highlight: asString(d.message) ?? asString(d.failure_code) ?? 'run_error',
        status: 'failed',
        raw_status: 'failed',
        offset_ms: offset,
        duration_ms: 0,
        source_events: [src],
        error: asString(d.message) ?? asString(d.failure_code),
        detail: d,
      });
    } else if (ev.kind === 'thinking' && activeModel) {
      mappedCardId = activeModel.card.id;
      const thoughtText = asString(d.reasoning) ?? asString(d.thinking) ?? asString(d.reasoning_content) ?? asString(d.reasoning_summary);
      if (thoughtText) activeModel.card.reasoning = thoughtText;
    }

    // Record raw event item (capped at 600 items for responsive browser rendering)
    if (rawEvents.length < 600) {
      rawEvents.push({
        id: `ev-${i + 1}`,
        index: i + 1,
        time: ev.time,
        offset_ms: offset,
        kind: ev.kind,
        title: ev.title,
        source_event: src,
        status: ev.status ?? null,
        duration_ms: asNumber(d.duration_ms),
        detail_summary: shortSummaryFromDetail(ev),
        card_id: mappedCardId,
        detail: d,
      });
    }
  }

  // Finalize unfinished tools (for live active runs)
  for (const [idxKey, started] of pendingTools.entries()) {
    const toolCard: TraceCard = {
      id: `tool-${idxKey}`,
      parent_id: started.parentModel?.card.id ?? runCardId,
      kind: 'tool',
      title: friendlyToolTitle(started.toolName),
      highlight: toolHighlight(started.toolName, started.args, null, null),
      status: 'running',
      raw_status: 'running',
      offset_ms: started.startOffset,
      duration_ms: Math.max(0, extentMs - started.startOffset),
      source_events: [`tool_start#${idxKey}`],
      tool_name: started.toolName,
      args: started.args,
      args_chars: started.argsChars,
    };
    if (started.parentModel) {
      started.parentModel.tools.push(toolCard);
      started.parentModel.card.invocations = [...(started.parentModel.card.invocations ?? []), toolCard.id];
    }
  }

  // Compute approximate durations for workspace/CI child events from consecutive offsets
  const fillChildDurations = (children: TraceCard[], fallbackEnd: number) => {
    for (let i = 0; i < children.length; i++) {
      if (children[i].duration_ms > 0) continue;
      const nextOffset = i + 1 < children.length ? children[i + 1].offset_ms : fallbackEnd;
      children[i].duration_ms = Math.max(0, nextOffset - children[i].offset_ms);
    }
  };

  const firstModelOffset = modelRounds[0]?.card.offset_ms ?? extentMs;
  const cards: TraceCard[] = [
    {
      id: runCardId,
      parent_id: null,
      kind: 'run',
      title: '本次运行',
      highlight: `/${cmdName.replace(/^\//, '')}${summary.prNumber ? ` · PR #${summary.prNumber}` : ''}`,
      status: runStatus,
      raw_status: summary.status,
      offset_ms: 0,
      duration_ms: resultDurationMs ?? extentMs,
      source_events: ['execution_started', ...(resolved.result ? ['execution_completed'] : [])],
    },
  ];

  let workspaceMsTotal = 0;
  if (workspaceChildren.length > 0) {
    const wsEnd = ciChildren[0]?.offset_ms ?? firstModelOffset;
    fillChildDurations(workspaceChildren, wsEnd);
    const wsStart = workspaceChildren[0].offset_ms;
    workspaceMsTotal = Math.max(0, wsEnd - wsStart);
    cards.push({
      id: 'prep-workspace',
      parent_id: runCardId,
      kind: 'workspace',
      title: '工作区与基线准备',
      highlight: workspaceChildren.length > 1 ? `${workspaceChildren.length} 步初始化 · Git ${gitCount}` : workspaceChildren[0].highlight,
      status: 'succeeded',
      raw_status: 'succeeded',
      offset_ms: wsStart,
      duration_ms: workspaceMsTotal,
      stack_count: workspaceChildren.length,
      source_events: workspaceChildren.flatMap(c => c.source_events),
      detail: {
        workspace: summary.workspace ?? resolved.manifest.workspace_path ?? null,
        base_ref: resolved.manifest.current_base_ref ?? null,
        head_sha: resolved.manifest.initial_head_sha ?? null,
        git_commands: gitCount,
      },
      children: workspaceChildren,
    });
  }

  let ciMsTotal = 0;
  if (ciChildren.length > 0) {
    const ciEnd = firstModelOffset;
    fillChildDurations(ciChildren, ciEnd);
    const ciStart = ciChildren[0].offset_ms;
    ciMsTotal = Math.max(0, ciEnd - ciStart);
    cards.push({
      id: 'ci-stage',
      parent_id: runCardId,
      kind: 'ci',
      title: 'CI 状态轮询',
      highlight: `${summary.ciPolls || ciChildren.length} 次轮询观测`,
      status: ciChildren.some(c => c.status === 'failed') ? 'failed' : 'succeeded',
      raw_status: 'observed',
      offset_ms: ciStart,
      duration_ms: ciMsTotal,
      stack_count: ciChildren.length,
      source_events: ciChildren.flatMap(c => c.source_events),
      children: ciChildren,
    });
  }

  // Collapse middle model rounds when a run has > 8 rounds so the initial DAG stays scannable
  const HEAD_KEEP = 3;
  const TAIL_KEEP = 2;
  if (modelRounds.length > HEAD_KEEP + TAIL_KEEP + 2) {
    for (let idx = 0; idx < HEAD_KEEP; idx++) {
      cards.push(modelRounds[idx].card, ...modelRounds[idx].tools);
    }
    const middle = modelRounds.slice(HEAD_KEEP, modelRounds.length - TAIL_KEEP);
    const midStart = middle[0].card.offset_ms;
    const midLast = middle[middle.length - 1];
    const midEnd = Math.max(
      midLast.card.offset_ms + midLast.card.duration_ms,
      ...midLast.tools.map(t => t.offset_ms + t.duration_ms),
    );
    const midToolsCount = middle.reduce((sum, m) => sum + m.tools.length, 0);
    const midChildren: TraceCard[] = [];
    let midTokIn = 0, midTokCache = 0, midTokMiss = 0, midTokOut = 0, midTokReason = 0, midTokText = 0, midTokTotal = 0;
    for (const item of middle) {
      item.card.parent_id = 'model-middle-stack';
      midChildren.push(item.card, ...item.tools);
      if (item.card.tokens) {
        midTokIn += item.card.tokens.input;
        midTokCache += item.card.tokens.cache_hit;
        midTokMiss += item.card.tokens.cache_miss;
        midTokOut += item.card.tokens.output;
        midTokReason += item.card.tokens.reasoning;
        midTokText += item.card.tokens.text;
        midTokTotal += item.card.tokens.total;
      }
    }
    const firstMidNum = HEAD_KEEP + 1;
    const lastMidNum = modelRounds.length - TAIL_KEEP;
    cards.push({
      id: 'model-middle-stack',
      parent_id: runCardId,
      kind: 'model',
      title: `模型排查 · 第 ${firstMidNum}-${lastMidNum} 轮`,
      highlight: `${middle.length} 轮模型 · ${midToolsCount} 次工具`,
      status: middle.some(m => m.card.status === 'failed') ? 'failed' : 'succeeded',
      raw_status: 'grouped',
      offset_ms: midStart,
      duration_ms: Math.max(0, midEnd - midStart),
      stack_count: middle.length,
      source_events: [`model_request#${firstMidNum}..${lastMidNum}`],
      model: summary.model ?? null,
      provider: summary.provider ?? null,
      ...(midTokTotal > 0 ? {
        tokens: {
          total: midTokTotal,
          input: midTokIn,
          cache_hit: midTokCache,
          cache_miss: midTokMiss,
          output: midTokOut,
          reasoning: midTokReason,
          text: midTokText,
        },
      } : {}),
      children: midChildren,
    });
    for (let idx = modelRounds.length - TAIL_KEEP; idx < modelRounds.length; idx++) {
      cards.push(modelRounds[idx].card, ...modelRounds[idx].tools);
    }
  } else {
    for (const round of modelRounds) {
      cards.push(round.card, ...round.tools);
    }
  }

  cards.push(...validationCards);

  if (gitDeliverChildren.length > 0) {
    const gdStart = gitDeliverChildren[0].offset_ms;
    const gdEnd = Math.max(...gitDeliverChildren.map(c => c.offset_ms + c.duration_ms), gdStart);
    cards.push({
      id: 'git-delivery',
      parent_id: runCardId,
      kind: 'git',
      title: 'Harness 提交与推送',
      highlight: summary.lastCommit ? `commit ${summary.lastCommit.slice(0, 8)}` : `${gitDeliverChildren.length} 步 Git 写回`,
      status: 'succeeded',
      raw_status: summary.remoteConfirmations > 0 ? 'remote_confirmed' : 'pushed',
      offset_ms: gdStart,
      duration_ms: Math.max(0, gdEnd - gdStart),
      stack_count: gitDeliverChildren.length,
      source_events: gitDeliverChildren.flatMap(c => c.source_events),
      detail: {
        commits: summary.commits,
        pushes: summary.pushes,
        remote_confirmations: summary.remoteConfirmations,
        last_commit: summary.lastCommit ?? null,
        last_push: summary.lastPush ?? null,
      },
      children: gitDeliverChildren,
    });
  }

  cards.push(...errorCards);

  const primaryPub = publication.records.find(r => r.state === 'delivered')
    ?? publication.notice
    ?? publication.records[0]
    ?? null;

  if (publicationCards.length > 0 || primaryPub) {
    const pubStart = publicationCards[0]?.offset_ms ?? Math.max(0, extentMs - 500);
    const pubEnd = Math.max(extentMs, ...publicationCards.map(c => c.offset_ms + c.duration_ms));
    cards.push({
      id: 'pub-final',
      parent_id: runCardId,
      kind: 'publication',
      title: primaryPub?.purpose === 'approval_plan' ? '发布审批计划' : primaryPub?.purpose === 'pr_review' ? '发布代码审查' : '结果交付与完结',
      highlight: primaryPub ? `${primaryPub.purpose} · ${primaryPub.state}` : summary.status,
      status: publication.blockedWithoutDelivery ? 'failed' : runStatus,
      raw_status: primaryPub?.state ?? summary.status,
      offset_ms: pubStart,
      duration_ms: Math.max(0, pubEnd - pubStart),
      source_events: publicationCards.flatMap(c => c.source_events),
      detail: {
        purpose: primaryPub?.purpose ?? null,
        state: primaryPub?.state ?? null,
        remote_url: primaryPub?.remoteUrl ?? null,
        plan_id: asString(resolved.result?.plan_id),
        final_head_sha: summary.head ?? null,
      },
    });
  }

  // Add seed & remaining request bytes into context slots when available
  if (initialSeedBytes > 0) {
    contextSlots.push({ label: 'PR Seed 与任务输入', kind: 'seed', bytes: initialSeedBytes, tone: 'ochre' });
  }
  const knownSlotBytes = promptBytesTotal + skillBytesTotal + initialSeedBytes;
  if (firstRequestBodyBytes > knownSlotBytes) {
    contextSlots.push({
      label: '工具定义与请求封装',
      kind: 'request',
      bytes: firstRequestBodyBytes - knownSlotBytes,
      tone: 'sage',
    });
  }

  // Timing breakdown (honest sum against total run duration)
  const totalRunMs = resultDurationMs ?? extentMs;
  const accounted = modelMsTotal + workspaceMsTotal + ciMsTotal + toolMsTotal + validationMsTotal;
  const otherMs = Math.max(0, totalRunMs - accounted);
  const timingBreakdown: TraceTimingSegment[] = [
    ...(modelMsTotal > 0 ? [{ key: 'model', label: '模型响应耗时', ms: modelMsTotal, tone: 'accent' as const }] : []),
    ...(ciMsTotal > 0 ? [{ key: 'ci', label: 'CI 轮询等待', ms: ciMsTotal, tone: 'ochre' as const }] : []),
    ...(workspaceMsTotal > 0 ? [{ key: 'workspace', label: '工作区与 Git', ms: workspaceMsTotal, tone: 'sand' as const }] : []),
    ...(validationMsTotal > 0 ? [{ key: 'validation', label: '测试与验证', ms: validationMsTotal, tone: 'slate' as const }] : []),
    ...(toolMsTotal > 0 ? [{ key: 'tool', label: '工具执行', ms: toolMsTotal, tone: 'sage' as const }] : []),
    ...(otherMs > 0 ? [{ key: 'other', label: '调度与发布', ms: otherMs, tone: 'plum' as const }] : []),
  ];

  const toolSummary = [...toolCounts.entries()]
    .map(([name, stat]) => ({ name, count: stat.count, errors: stat.errors }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const resultBody = asString(resolved.result?.body);

  const dto: TraceProjectionDto = {
    schema_version: 'patchpaw.trace-projection.v1',
    run: {
      run_id: resolved.runId,
      repo: summary.repo ?? manifestRepo(resolved.manifest),
      pr_number: summary.prNumber ?? asNumber(resolved.manifest.pr_number),
      command: cmdName,
      permission: summary.permission ?? commandFacts.permission ?? null,
      execution_id: summary.executionId ?? asNumber(resolved.manifest.execution_id),
      worker: summary.worker,
      status: runStatus,
      raw_status: summary.status,
      current_activity: summary.currentActivity,
      provider: summary.provider ?? asString(asObject(snapshot?.provider)?.type) ?? asString(resolved.manifest.provider),
      model: summary.model ?? asString(resolved.manifest.model),
      started_at: summary.startedAt ?? asString(resolved.manifest.started_at),
      last_event_at: summary.lastEventAt ?? null,
      request_author: asString(resolved.manifest.request_author),
      entry: asString(resolved.manifest.entry),
      base_ref: asString(resolved.manifest.current_base_ref),
      base_tip_sha: asString(resolved.manifest.current_base_tip_sha),
      initial_head_sha: asString(resolved.manifest.initial_head_sha),
      final_head_sha: summary.head ?? asString(resolved.result?.final_head_sha),
      snapshot_sha256: commandFacts.snapshotSha256 ?? asString(resolved.manifest.snapshot_sha256),
      duration_ms: resultDurationMs ?? (computedSpan > 0 ? computedSpan : null),
      extent_ms: extentMs,
      malformed_lines: traceData.malformed.length,
    },
    metrics: {
      raw_event_count: events.length,
      model_calls: summary.requests || modelRounds.length,
      attempts: summary.attempts,
      retries: summary.retries,
      tool_calls: summary.tools,
      tool_errors: summary.toolErrors,
      errors: summary.errors,
      git_calls: gitCount,
      validations: summary.validations,
      ci_polls: summary.ciPolls,
      commits: summary.commits,
      pushes: summary.pushes,
      remote_confirmations: summary.remoteConfirmations,
      budget_status: budgetStatus,
    },
    tokens: {
      total: tokTotal,
      input: tokInput,
      cache_hit: tokCacheHit,
      cache_miss: tokCacheMiss,
      output: tokOutput,
      reasoning: tokReasoning,
      text: tokText,
      peak_input: peakInput,
      output_budget: outputBudget,
      usage_complete: totalModelSteps > 0 && stepsWithUsage === totalModelSteps,
    },
    timing_breakdown: timingBreakdown,
    context_slots: contextSlots,
    skills,
    tool_summary: toolSummary,
    publication: {
      records: publication.records,
      primary: primaryPub,
      blocked_without_delivery: publication.blockedWithoutDelivery,
      any_delivered: publication.anyDelivered,
      plan_id: asString(resolved.result?.plan_id),
      result_body_excerpt: resultBody ? redactText(resultBody.slice(0, 1200)) : null,
    },
    cards,
    raw_events: rawEvents,
  };

  return redactValue(dto) as TraceProjectionDto;
}
