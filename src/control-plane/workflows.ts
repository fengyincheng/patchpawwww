import type { Row } from '@libsql/client';
import {
  ControlPlaneDb,
  booleanValue,
  isoNow,
  jsonValue,
  numberValue,
  textValue,
  type ControlPlaneExecutor,
  type ControlPlaneTransaction,
} from './db.ts';
import { assertExpectedRevision, ControlPlaneError, invalid, isSqliteConstraint, notFound } from './errors.ts';
import { bumpRepository, contentDigest, createId, findMarker, normalizeAssetSlug, putMarker } from './common.ts';
import { requireRepository } from './repositories.ts';
import {
  WORKFLOW_TRIGGER_TYPES,
  type ExpectedRevision,
  type Permission,
  type Repository,
  type WorkflowRule,
  type WorkflowRuleFilters,
  type WorkflowRuleGuardrails,
  type WorkflowRuleInput,
  type WorkflowRulePatch,
  type WorkflowTriggerType,
} from './types.ts';

const TRIGGER_TYPE_SET = new Set<string>(WORKFLOW_TRIGGER_TYPES);

export interface SeededWorkflowRuleSpec {
  slug: string;
  displayName: string;
  description: string;
  triggerType: WorkflowTriggerType;
  commandSlashName: 'review' | 'ci' | 'conflict';
  filters: WorkflowRuleFilters;
  guardrails: WorkflowRuleGuardrails;
}

export const BUILTIN_WORKFLOW_RULE_SPECS: readonly SeededWorkflowRuleSpec[] = [
  {
    slug: 'auto-review',
    displayName: 'Auto Review on PR Open',
    description: 'Automatically run /review when a non-draft pull request opens or becomes ready for review.',
    triggerType: 'pr_opened',
    commandSlashName: 'review',
    filters: {
      ignoreDraft: true,
      ignoreBotAuthors: true,
      excludeAuthors: [],
      baseBranches: [],
      requireLabels: [],
      excludeLabels: ['skip-patchpaw'],
      allowForkPr: false,
    },
    guardrails: {
      maxRunsPerPr: null,
      cooldownSeconds: 60,
      triggerOnBotPush: false,
    },
  },
  {
    slug: 'auto-ci',
    displayName: 'Auto Repair on CI Failure',
    description: 'Automatically run /ci when GitHub Actions checks fail on the latest pull request head commit.',
    triggerType: 'ci_failed',
    commandSlashName: 'ci',
    filters: {
      ignoreDraft: true,
      ignoreBotAuthors: true,
      excludeAuthors: [],
      baseBranches: [],
      requireLabels: [],
      excludeLabels: ['skip-patchpaw'],
      allowForkPr: false,
    },
    guardrails: {
      maxRunsPerPr: 2,
      cooldownSeconds: 60,
      triggerOnBotPush: false,
    },
  },
  {
    slug: 'auto-conflict',
    displayName: 'Auto Resolve Merge Conflicts',
    description: 'Automatically run /conflict when a pull request conflicts with its target branch on PR updates or target branch pushes.',
    triggerType: 'pr_conflicted',
    commandSlashName: 'conflict',
    filters: {
      ignoreDraft: true,
      ignoreBotAuthors: true,
      excludeAuthors: [],
      baseBranches: [],
      requireLabels: [],
      excludeLabels: ['skip-patchpaw'],
      allowForkPr: false,
    },
    guardrails: {
      maxRunsPerPr: 2,
      cooldownSeconds: 60,
      triggerOnBotPush: false,
    },
  },
];

function cleanStringList(input: unknown, field: string, lower = false): string[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) invalid(`${field} must be an array of strings.`, field);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of input) {
    if (typeof item !== 'string') invalid(`${field} entries must be strings.`, field);
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = lower ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(lower ? key : trimmed);
  }
  return result;
}

export function defaultWorkflowFilters(): WorkflowRuleFilters {
  return {
    ignoreDraft: true,
    ignoreBotAuthors: true,
    excludeAuthors: [],
    baseBranches: [],
    requireLabels: [],
    excludeLabels: ['skip-patchpaw'],
    allowForkPr: false,
  };
}

export function defaultWorkflowGuardrails(permission: Permission): WorkflowRuleGuardrails {
  return {
    maxRunsPerPr: permission === 'read_only' ? null : 2,
    cooldownSeconds: 60,
    triggerOnBotPush: false,
  };
}

export function normalizeTriggerType(value: unknown): WorkflowTriggerType {
  if (typeof value !== 'string' || !TRIGGER_TYPE_SET.has(value)) {
    invalid(`Unsupported workflow trigger type: ${String(value)}`, 'trigger_type');
  }
  return value as WorkflowTriggerType;
}

export function normalizeWorkflowFilters(
  input: Partial<WorkflowRuleFilters> | undefined,
  triggerType: WorkflowTriggerType,
  fallback: WorkflowRuleFilters = defaultWorkflowFilters(),
): WorkflowRuleFilters {
  const filters: WorkflowRuleFilters = {
    ignoreDraft: input?.ignoreDraft ?? fallback.ignoreDraft,
    ignoreBotAuthors: input?.ignoreBotAuthors ?? fallback.ignoreBotAuthors,
    excludeAuthors: input?.excludeAuthors !== undefined ? cleanStringList(input.excludeAuthors, 'filters.exclude_authors', true) : [...fallback.excludeAuthors],
    baseBranches: input?.baseBranches !== undefined ? cleanStringList(input.baseBranches, 'filters.base_branches', false) : [...fallback.baseBranches],
    requireLabels: input?.requireLabels !== undefined ? cleanStringList(input.requireLabels, 'filters.require_labels', true) : [...fallback.requireLabels],
    excludeLabels: input?.excludeLabels !== undefined ? cleanStringList(input.excludeLabels, 'filters.exclude_labels', true) : [...fallback.excludeLabels],
    allowForkPr: input?.allowForkPr ?? fallback.allowForkPr,
  };
  if (triggerType === 'pr_labeled' && filters.requireLabels.length === 0) {
    invalid('pr_labeled rules require at least one label in filters.require_labels.', 'filters.require_labels');
  }
  return filters;
}

export function normalizeWorkflowGuardrails(
  input: Partial<WorkflowRuleGuardrails> | undefined,
  permission: Permission,
  fallback: WorkflowRuleGuardrails = defaultWorkflowGuardrails(permission),
): WorkflowRuleGuardrails {
  const maxRunsRaw = input?.maxRunsPerPr !== undefined ? input.maxRunsPerPr : fallback.maxRunsPerPr;
  if (maxRunsRaw !== null && (!Number.isSafeInteger(maxRunsRaw) || maxRunsRaw < 1 || maxRunsRaw > 50)) {
    invalid('guardrails.max_runs_per_pr must be null or an integer between 1 and 50.', 'guardrails.max_runs_per_pr');
  }
  const cooldownRaw = input?.cooldownSeconds !== undefined ? input.cooldownSeconds : fallback.cooldownSeconds;
  if (!Number.isSafeInteger(cooldownRaw) || cooldownRaw < 0 || cooldownRaw > 86400) {
    invalid('guardrails.cooldown_seconds must be an integer between 0 and 86400.', 'guardrails.cooldown_seconds');
  }
  const triggerOnBotPush = input?.triggerOnBotPush ?? fallback.triggerOnBotPush;
  return {
    maxRunsPerPr: maxRunsRaw,
    cooldownSeconds: cooldownRaw,
    triggerOnBotPush: Boolean(triggerOnBotPush),
  };
}

function workflowRuleFromRow(row: Row): WorkflowRule {
  const rawFilters = jsonValue<Partial<WorkflowRuleFilters>>(row, 'filters_json', {});
  const rawGuardrails = jsonValue<Partial<WorkflowRuleGuardrails>>(row, 'guardrails_json', {});
  const defaults = defaultWorkflowFilters();
  return {
    id: textValue(row, 'id'),
    repositoryId: textValue(row, 'repository_id'),
    slug: textValue(row, 'slug'),
    displayName: textValue(row, 'display_name'),
    description: textValue(row, 'description'),
    triggerType: textValue(row, 'trigger_type') as WorkflowTriggerType,
    commandId: textValue(row, 'command_id'),
    enabled: booleanValue(row, 'enabled'),
    filters: {
      ignoreDraft: rawFilters.ignoreDraft ?? defaults.ignoreDraft,
      ignoreBotAuthors: rawFilters.ignoreBotAuthors ?? defaults.ignoreBotAuthors,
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
    revision: numberValue(row, 'revision'),
    createdAt: textValue(row, 'created_at'),
    updatedAt: textValue(row, 'updated_at'),
  };
}

async function validateCommandForWorkflow(
  executor: ControlPlaneExecutor | ControlPlaneTransaction,
  repositoryId: string,
  commandId: string,
  enabled: boolean,
): Promise<{ id: string; permission: Permission; enabled: boolean }> {
  const result = await executor.execute(
    'SELECT id, repository_id, permission, enabled FROM commands WHERE id = :id',
    { id: commandId },
  );
  const row = result.rows[0];
  if (!row || String(row.repository_id) !== repositoryId) {
    throw new ControlPlaneError('invalid_configuration', `Workflow rule must bind a command belonging to this repository: ${commandId}`, 'command_id');
  }
  const commandEnabled = Number(row.enabled) === 1;
  if (enabled && !commandEnabled) {
    throw new ControlPlaneError('required_binding', `Cannot enable a workflow rule bound to a disabled command: ${commandId}`, 'command_id');
  }
  return { id: String(row.id), permission: String(row.permission) as Permission, enabled: commandEnabled };
}

export async function seedDefaultWorkflowRulesInTransaction(
  transaction: ControlPlaneTransaction,
  repository: Pick<Repository, 'id' | 'scmKind'>,
): Promise<{ ruleIds: string[]; createdAny: boolean }> {
  if (repository.scmKind !== 'github') return { ruleIds: [], createdAny: false };
  const ruleIds: string[] = [];
  let createdAny = false;
  for (const spec of BUILTIN_WORKFLOW_RULE_SPECS) {
    const seedKey = `workflow-rule:${spec.slug}`;
    const existing = await transaction.execute(
      'SELECT id FROM workflow_rules WHERE repository_id = :repository_id AND slug = :slug',
      { repository_id: repository.id, slug: spec.slug },
    );
    if (existing.rows[0]) {
      ruleIds.push(String(existing.rows[0].id));
      continue;
    }
    const marker = await findMarker(transaction, repository.id, seedKey);
    if (marker?.state === 'tombstone' || marker?.state === 'disabled' || marker?.state === 'override') continue;
    const commandRow = await transaction.execute(
      'SELECT id FROM commands WHERE repository_id = :repository_id AND slash_name = :slash_name',
      { repository_id: repository.id, slash_name: spec.commandSlashName },
    );
    if (!commandRow.rows[0]) continue;
    const commandId = String(commandRow.rows[0].id);
    const now = isoNow();
    const id = createId();
    const filtersJson = JSON.stringify(spec.filters);
    const guardrailsJson = JSON.stringify(spec.guardrails);
    await transaction.execute(
      `INSERT INTO workflow_rules(
        id, repository_id, slug, display_name, description, trigger_type, command_id, enabled, filters_json, guardrails_json, revision, created_at, updated_at
      ) VALUES (:id, :repository_id, :slug, :display_name, :description, :trigger_type, :command_id, 0, :filters_json, :guardrails_json, 1, :created_at, :updated_at)`,
      {
        id,
        repository_id: repository.id,
        slug: spec.slug,
        display_name: spec.displayName,
        description: spec.description,
        trigger_type: spec.triggerType,
        command_id: commandId,
        filters_json: filtersJson,
        guardrails_json: guardrailsJson,
        created_at: now,
        updated_at: now,
      },
    );
    await putMarker(transaction, {
      repositoryId: repository.id,
      seedKey,
      resourceKind: 'workflow_rule',
      resourceId: id,
      sourceDigest: contentDigest(`${spec.triggerType}:${spec.commandSlashName}:${filtersJson}:${guardrailsJson}`),
      sourceRevision: 1,
      state: 'seeded',
    });
    ruleIds.push(id);
    createdAny = true;
  }
  return { ruleIds, createdAny };
}

export async function ensureSeededWorkflowRulesForRepository(db: ControlPlaneDb, repositoryId: string) {
  const repository = await requireRepository(db, repositoryId);
  if (repository.scmKind !== 'github') return;
  await db.transaction(async transaction => {
    await seedDefaultWorkflowRulesInTransaction(transaction, repository);
  });
}

export async function getWorkflowRule(db: ControlPlaneDb, id: string) {
  const result = await db.execute('SELECT * FROM workflow_rules WHERE id = :id', { id });
  return result.rows[0] ? workflowRuleFromRow(result.rows[0]) : undefined;
}

export async function getWorkflowRuleBySlug(db: ControlPlaneDb, repositoryId: string, slug: string) {
  const normalized = normalizeAssetSlug(slug);
  const result = await db.execute(
    'SELECT * FROM workflow_rules WHERE repository_id = :repository_id AND slug = :slug',
    { repository_id: repositoryId, slug: normalized },
  );
  return result.rows[0] ? workflowRuleFromRow(result.rows[0]) : undefined;
}

export async function listWorkflowRules(db: ControlPlaneDb, repositoryId: string) {
  await requireRepository(db, repositoryId);
  const result = await db.execute(
    'SELECT * FROM workflow_rules WHERE repository_id = :repository_id ORDER BY slug',
    { repository_id: repositoryId },
  );
  return result.rows.map(workflowRuleFromRow);
}

export async function listAllWorkflowRules(db: ControlPlaneDb) {
  const result = await db.execute('SELECT * FROM workflow_rules ORDER BY repository_id, slug');
  return result.rows.map(workflowRuleFromRow);
}

export async function listEnabledWorkflowRules(
  db: ControlPlaneDb,
  repositoryId: string,
  triggerType?: WorkflowTriggerType,
) {
  const result = triggerType
    ? await db.execute(
      'SELECT * FROM workflow_rules WHERE repository_id = :repository_id AND trigger_type = :trigger_type AND enabled = 1 ORDER BY created_at, slug',
      { repository_id: repositoryId, trigger_type: triggerType },
    )
    : await db.execute(
      'SELECT * FROM workflow_rules WHERE repository_id = :repository_id AND enabled = 1 ORDER BY created_at, slug',
      { repository_id: repositoryId },
    );
  return result.rows.map(workflowRuleFromRow);
}

export async function createWorkflowRule(db: ControlPlaneDb, input: WorkflowRuleInput): Promise<WorkflowRule> {
  await requireRepository(db, input.repositoryId);
  const slug = normalizeAssetSlug(input.slug);
  const triggerType = normalizeTriggerType(input.triggerType);
  const enabled = input.enabled ?? false;
  const displayName = input.displayName.trim() || slug;
  const description = input.description?.trim() ?? '';
  const now = isoNow();
  const id = createId();
  try {
    await db.transaction(async transaction => {
      const command = await validateCommandForWorkflow(transaction, input.repositoryId, input.commandId, enabled);
      const filters = normalizeWorkflowFilters(input.filters, triggerType);
      const guardrails = normalizeWorkflowGuardrails(input.guardrails, command.permission);
      await transaction.execute(
        `INSERT INTO workflow_rules(
          id, repository_id, slug, display_name, description, trigger_type, command_id, enabled, filters_json, guardrails_json, revision, created_at, updated_at
        ) VALUES (:id, :repository_id, :slug, :display_name, :description, :trigger_type, :command_id, :enabled, :filters_json, :guardrails_json, 1, :created_at, :updated_at)`,
        {
          id,
          repository_id: input.repositoryId,
          slug,
          display_name: displayName,
          description,
          trigger_type: triggerType,
          command_id: input.commandId,
          enabled: enabled ? 1 : 0,
          filters_json: JSON.stringify(filters),
          guardrails_json: JSON.stringify(guardrails),
          created_at: now,
          updated_at: now,
        },
      );
      await bumpRepository(transaction, input.repositoryId);
      await putMarker(transaction, {
        repositoryId: input.repositoryId,
        seedKey: `workflow-rule:${slug}`,
        resourceKind: 'workflow_rule',
        resourceId: id,
        sourceDigest: 'manual',
        sourceRevision: 1,
        state: 'override',
      });
    });
  } catch (error) {
    if (isSqliteConstraint(error)) throw new ControlPlaneError('slug_conflict', `Workflow rule already exists: ${slug}`, 'slug');
    throw error;
  }
  return (await getWorkflowRule(db, id))!;
}

export async function updateWorkflowRule(
  db: ControlPlaneDb,
  id: string,
  patch: WorkflowRulePatch,
  options: ExpectedRevision = {},
): Promise<WorkflowRule> {
  try {
    return await db.transaction(async transaction => {
      const result = await transaction.execute('SELECT * FROM workflow_rules WHERE id = :id', { id });
      if (!result.rows[0]) notFound('WorkflowRule', id);
      const current = workflowRuleFromRow(result.rows[0]);
      assertExpectedRevision(current.revision, options.expectedRevision, 'WorkflowRule');
      if (patch.repositoryId !== undefined && patch.repositoryId !== current.repositoryId) {
        throw new ControlPlaneError('invalid_configuration', 'A workflow rule cannot move between repositories.', 'repository_id');
      }
      const nextSlug = patch.slug === undefined ? current.slug : normalizeAssetSlug(patch.slug);
      const nextTriggerType = patch.triggerType === undefined ? current.triggerType : normalizeTriggerType(patch.triggerType);
      const nextCommandId = patch.commandId ?? current.commandId;
      const nextEnabled = patch.enabled ?? current.enabled;
      const command = await validateCommandForWorkflow(transaction, current.repositoryId, nextCommandId, nextEnabled);
      const nextFilters = normalizeWorkflowFilters(patch.filters, nextTriggerType, current.filters);
      const nextGuardrails = normalizeWorkflowGuardrails(patch.guardrails, command.permission, current.guardrails);
      const nextDisplayName = patch.displayName?.trim() || current.displayName;
      const nextDescription = patch.description === undefined ? current.description : patch.description.trim();
      const now = isoNow();
      await transaction.execute(
        `UPDATE workflow_rules SET
          slug = :slug,
          display_name = :display_name,
          description = :description,
          trigger_type = :trigger_type,
          command_id = :command_id,
          enabled = :enabled,
          filters_json = :filters_json,
          guardrails_json = :guardrails_json,
          revision = revision + 1,
          updated_at = :updated_at
        WHERE id = :id`,
        {
          id,
          slug: nextSlug,
          display_name: nextDisplayName,
          description: nextDescription,
          trigger_type: nextTriggerType,
          command_id: nextCommandId,
          enabled: nextEnabled ? 1 : 0,
          filters_json: JSON.stringify(nextFilters),
          guardrails_json: JSON.stringify(nextGuardrails),
          updated_at: now,
        },
      );
      await bumpRepository(transaction, current.repositoryId);
      await putMarker(transaction, {
        repositoryId: current.repositoryId,
        seedKey: `workflow-rule:${nextSlug}`,
        resourceKind: 'workflow_rule',
        resourceId: id,
        sourceDigest: 'manual',
        sourceRevision: current.revision + 1,
        state: 'override',
      });
      if (nextSlug !== current.slug) {
        await putMarker(transaction, {
          repositoryId: current.repositoryId,
          seedKey: `workflow-rule:${current.slug}`,
          resourceKind: 'workflow_rule',
          resourceId: id,
          sourceDigest: 'manual',
          sourceRevision: current.revision,
          state: 'tombstone',
        });
      }
      const updated = await transaction.execute('SELECT * FROM workflow_rules WHERE id = :id', { id });
      return workflowRuleFromRow(updated.rows[0]);
    });
  } catch (error) {
    if (isSqliteConstraint(error)) throw new ControlPlaneError('slug_conflict', 'Workflow rule slug already exists in this repository.', 'slug');
    throw error;
  }
}

export async function deleteWorkflowRule(db: ControlPlaneDb, id: string, options: ExpectedRevision = {}) {
  return db.transaction(async transaction => {
    const result = await transaction.execute('SELECT * FROM workflow_rules WHERE id = :id', { id });
    if (!result.rows[0]) notFound('WorkflowRule', id);
    const current = workflowRuleFromRow(result.rows[0]);
    assertExpectedRevision(current.revision, options.expectedRevision, 'WorkflowRule');
    await transaction.execute('DELETE FROM workflow_rules WHERE id = :id', { id });
    await bumpRepository(transaction, current.repositoryId);
    await putMarker(transaction, {
      repositoryId: current.repositoryId,
      seedKey: `workflow-rule:${current.slug}`,
      resourceKind: 'workflow_rule',
      resourceId: id,
      sourceDigest: 'manual',
      sourceRevision: current.revision,
      state: 'tombstone',
    });
    return true;
  });
}
