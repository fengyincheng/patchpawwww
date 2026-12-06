import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ApiError,
  adminApi,
  type AutomationTrigger,
  type AutomationTriggerStatus,
  type Command,
  type Permission,
  type Repository,
  type WorkflowOverview,
  type WorkflowRule,
  type WorkflowRulePayload,
  type WorkflowTriggerType,
} from './api.js';
import { useI18n, type MessageKey } from './i18n.js';

const TRIGGER_TYPES: WorkflowTriggerType[] = [
  'pr_opened',
  'pr_synchronized',
  'pr_labeled',
  'ci_failed',
  'pr_conflicted',
];

function triggerLabelKey(triggerType: WorkflowTriggerType): MessageKey {
  switch (triggerType) {
    case 'pr_opened': return 'wfTriggerPrOpened';
    case 'pr_synchronized': return 'wfTriggerPrSynchronized';
    case 'pr_labeled': return 'wfTriggerPrLabeled';
    case 'ci_failed': return 'wfTriggerCiFailed';
    case 'pr_conflicted': return 'wfTriggerPrConflicted';
  }
}

function triggerDescKey(triggerType: WorkflowTriggerType): MessageKey {
  switch (triggerType) {
    case 'pr_opened': return 'wfTriggerPrOpenedDesc';
    case 'pr_synchronized': return 'wfTriggerPrSynchronizedDesc';
    case 'pr_labeled': return 'wfTriggerPrLabeledDesc';
    case 'ci_failed': return 'wfTriggerCiFailedDesc';
    case 'pr_conflicted': return 'wfTriggerPrConflictedDesc';
  }
}

function triggerTone(triggerType: WorkflowTriggerType): 'accent' | 'slate' | 'plum' | 'danger' | 'ochre' {
  switch (triggerType) {
    case 'pr_opened': return 'accent';
    case 'pr_synchronized': return 'slate';
    case 'pr_labeled': return 'plum';
    case 'ci_failed': return 'danger';
    case 'pr_conflicted': return 'ochre';
  }
}

function permissionLabelKey(permission: Permission | null): MessageKey {
  if (permission === 'read_write') return 'readWrite';
  if (permission === 'read_write_approval') return 'readWriteApproval';
  return 'readOnly';
}

function permissionTone(permission: Permission | null): 'sage' | 'ochre' | 'accent' {
  if (permission === 'read_write') return 'accent';
  if (permission === 'read_write_approval') return 'ochre';
  return 'sage';
}

function triggerStatusMeta(status: AutomationTriggerStatus): { key: MessageKey; tone: 'sage' | 'slate' | 'ochre' | 'sand' | 'danger' } {
  switch (status) {
    case 'dispatched': return { key: 'wfStatusDispatched', tone: 'sage' };
    case 'queued': return { key: 'wfStatusQueued', tone: 'slate' };
    case 'running': return { key: 'wfStatusRunning', tone: 'slate' };
    case 'pending_check': return { key: 'wfStatusPendingCheck', tone: 'ochre' };
    case 'skipped': return { key: 'wfStatusSkipped', tone: 'sand' };
    case 'failed': return { key: 'wfStatusFailed', tone: 'danger' };
  }
}

function skipReasonKey(reason: string | null): MessageKey | null {
  switch (reason) {
    case 'draft_pr': return 'wfSkipReasonDraft';
    case 'bot_author': return 'wfSkipReasonBotAuthor';
    case 'author_excluded': return 'wfSkipReasonAuthorExcluded';
    case 'base_branch_filtered': return 'wfSkipReasonBaseBranch';
    case 'label_excluded': return 'wfSkipReasonLabelExcluded';
    case 'label_not_matched': return 'wfSkipReasonLabelNotMatched';
    case 'fork_pr_blocked': return 'wfSkipReasonForkBlocked';
    case 'fork_pr_write_blocked': return 'wfSkipReasonForkWriteBlocked';
    case 'bot_push_ignored': return 'wfSkipReasonBotPush';
    case 'deduped': return 'wfSkipReasonDedupe';
    case 'max_runs_reached': return 'wfSkipReasonMaxRuns';
    case 'cooldown_active': return 'wfSkipReasonCooldown';
    case 'stale_head_sha': return 'wfSkipReasonStaleSha';
    case 'not_conflicted': return 'wfSkipReasonNotConflicted';
    case 'mergeable_unknown': return 'wfSkipReasonMergeableUnknown';
    case 'pr_closed': return 'wfSkipReasonPrClosed';
    case 'rule_disabled': return 'wfSkipReasonRuleDisabled';
    case 'command_disabled': return 'wfSkipReasonCommandDisabled';
    case 'pr_conflicted': return 'wfSkipReasonPrConflicted';
    case 'awaiting_approval': return 'wfSkipReasonAwaitingApproval';
    default: return null;
  }
}

function formatTime(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function parseCsv(value: string): string[] {
  return value.split(',').map(item => item.trim()).filter(Boolean);
}

function slugifyRuleName(value: string): string {
  const cleaned = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!cleaned) return '';
  return /^[a-z]/.test(cleaned) ? cleaned.slice(0, 63) : `rule-${cleaned}`.slice(0, 63);
}

function ToggleSwitch({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`wf-switch ${checked ? 'is-on' : ''}`}
      onClick={() => onChange(!checked)}
    >
      <span className="wf-switch-thumb" />
    </button>
  );
}

interface RuleFormState {
  slug: string;
  displayName: string;
  description: string;
  triggerType: WorkflowTriggerType;
  commandId: string;
  enabled: boolean;
  ignoreDraft: boolean;
  ignoreBotAuthors: boolean;
  allowForkPr: boolean;
  baseBranches: string;
  requireLabels: string;
  excludeLabels: string;
  excludeAuthors: string;
  maxRunsPerPr: string;
  cooldownSeconds: string;
  triggerOnBotPush: boolean;
}

function initialFormState(rule: WorkflowRule | null, commands: Command[]): RuleFormState {
  if (rule) {
    return {
      slug: rule.slug,
      displayName: rule.display_name,
      description: rule.description,
      triggerType: rule.trigger_type,
      commandId: rule.command_id,
      enabled: rule.enabled,
      ignoreDraft: rule.filters.ignore_draft,
      ignoreBotAuthors: rule.filters.ignore_bot_authors,
      allowForkPr: rule.filters.allow_fork_pr,
      baseBranches: rule.filters.base_branches.join(', '),
      requireLabels: rule.filters.require_labels.join(', '),
      excludeLabels: rule.filters.exclude_labels.join(', '),
      excludeAuthors: rule.filters.exclude_authors.join(', '),
      maxRunsPerPr: rule.guardrails.max_runs_per_pr === null ? '' : String(rule.guardrails.max_runs_per_pr),
      cooldownSeconds: String(rule.guardrails.cooldown_seconds),
      triggerOnBotPush: rule.guardrails.trigger_on_bot_push,
    };
  }
  const defaultCommand = commands.find(cmd => cmd.enabled) ?? commands[0];
  const isReadOnly = defaultCommand?.permission === 'read_only';
  return {
    slug: '',
    displayName: '',
    description: '',
    triggerType: 'pr_opened',
    commandId: defaultCommand?.id ?? '',
    enabled: false,
    ignoreDraft: true,
    ignoreBotAuthors: true,
    allowForkPr: false,
    baseBranches: '',
    requireLabels: '',
    excludeLabels: 'skip-patchpaw',
    excludeAuthors: '',
    maxRunsPerPr: isReadOnly ? '' : '2',
    cooldownSeconds: '60',
    triggerOnBotPush: false,
  };
}

function WorkflowRuleModal({
  editingRule,
  commands,
  saving,
  error,
  onClose,
  onSave,
}: {
  editingRule: WorkflowRule | null;
  commands: Command[];
  saving: boolean;
  error: string | null;
  onClose: () => void;
  onSave: (payload: WorkflowRulePayload) => Promise<void>;
}) {
  const { t } = useI18n();
  const [form, setForm] = useState<RuleFormState>(() => initialFormState(editingRule, commands));
  const [slugTouched, setSlugTouched] = useState(Boolean(editingRule));

  const selectedCommand = commands.find(cmd => cmd.id === form.commandId);
  const isWriteCommand = selectedCommand ? selectedCommand.permission !== 'read_only' : false;

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedMaxRuns = form.maxRunsPerPr.trim();
    const maxRunsPerPr = trimmedMaxRuns === '' ? null : Number(trimmedMaxRuns);
    const cooldownSeconds = form.cooldownSeconds.trim() === '' ? 0 : Number(form.cooldownSeconds);
    await onSave({
      slug: form.slug.trim(),
      display_name: form.displayName.trim() || form.slug.trim(),
      description: form.description.trim(),
      trigger_type: form.triggerType,
      command_id: form.commandId,
      enabled: form.enabled,
      filters: {
        ignore_draft: form.ignoreDraft,
        ignore_bot_authors: form.ignoreBotAuthors,
        allow_fork_pr: isWriteCommand ? false : form.allowForkPr,
        base_branches: parseCsv(form.baseBranches),
        require_labels: parseCsv(form.requireLabels),
        exclude_labels: parseCsv(form.excludeLabels),
        exclude_authors: parseCsv(form.excludeAuthors),
      },
      guardrails: {
        max_runs_per_pr: maxRunsPerPr,
        cooldown_seconds: cooldownSeconds,
        trigger_on_bot_push: form.triggerOnBotPush,
      },
    });
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={editingRule ? t('wfEditRule') : t('wfCreateRule')}>
      <div className="modal wf-modal">
        <div className="modal-head">
          <div>
            <h2>{editingRule ? t('wfEditRule') : t('wfCreateRule')}</h2>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
            {t('close')}
          </button>
        </div>

        <form onSubmit={handleSubmit} className="wf-form">
          <div className="modal-body wf-modal-body">
            {error && (
              <div className="wf-alert-error" role="alert">
                {error}
              </div>
            )}

            <div className="wf-form-grid">
              <div className="field">
                <label>{t('displayName')}</label>
                <input
                  className="input"
                  value={form.displayName}
                  required
                  placeholder="Auto Explain PR"
                  onChange={event => {
                    const nextName = event.target.value;
                    setForm(prev => ({
                      ...prev,
                      displayName: nextName,
                      slug: slugTouched ? prev.slug : slugifyRuleName(nextName),
                    }));
                  }}
                />
              </div>

              <div className="field">
                <label>{t('slug')}</label>
                <input
                  className="input mono"
                  value={form.slug}
                  required
                  placeholder="auto-readme"
                  onChange={event => {
                    setSlugTouched(true);
                    setForm(prev => ({ ...prev, slug: event.target.value }));
                  }}
                />
              </div>
            </div>

            <div className="field">
              <label>{t('description')}</label>
              <input
                className="input"
                value={form.description}
                placeholder="Run /readme when a new pull request opens."
                onChange={event => setForm(prev => ({ ...prev, description: event.target.value }))}
              />
            </div>

            <div className="wf-form-grid">
              <div className="field">
                <label>{t('wfTriggerType')}</label>
                <select
                  className="input select"
                  value={form.triggerType}
                  onChange={event => setForm(prev => ({ ...prev, triggerType: event.target.value as WorkflowTriggerType }))}
                >
                  {TRIGGER_TYPES.map(type => (
                    <option key={type} value={type}>
                      {t(triggerLabelKey(type))}
                    </option>
                  ))}
                </select>
                <p className="field-hint">{t(triggerDescKey(form.triggerType))}</p>
              </div>

              <div className="field">
                <label>{t('wfTargetCommand')}</label>
                <select
                  className="input select"
                  value={form.commandId}
                  required
                  onChange={event => {
                    const nextCmdId = event.target.value;
                    const nextCmd = commands.find(cmd => cmd.id === nextCmdId);
                    setForm(prev => ({
                      ...prev,
                      commandId: nextCmdId,
                      allowForkPr: nextCmd && nextCmd.permission !== 'read_only' ? false : prev.allowForkPr,
                    }));
                  }}
                >
                  {commands.map(cmd => (
                    <option key={cmd.id} value={cmd.id}>
                      /{cmd.slash_name} · {t(permissionLabelKey(cmd.permission))}{cmd.enabled ? '' : ` (${t('disabledShort')})`}
                    </option>
                  ))}
                </select>
                {selectedCommand && (
                  <p className="field-hint">
                    {t('wfCommandPermissionHint', { permission: t(permissionLabelKey(selectedCommand.permission)) })}
                  </p>
                )}
              </div>
            </div>

            <div className="wf-section-divider">
              <h3>{t('wfFiltersTitle')}</h3>
            </div>

            <div className="wf-checkbox-grid">
              <label className="wf-check-row">
                <input
                  type="checkbox"
                  checked={form.ignoreDraft}
                  onChange={event => setForm(prev => ({ ...prev, ignoreDraft: event.target.checked }))}
                />
                <span>
                  <strong>{t('wfIgnoreDraft')}</strong>
                  <small>{t('wfIgnoreDraftHint')}</small>
                </span>
              </label>

              <label className="wf-check-row">
                <input
                  type="checkbox"
                  checked={form.ignoreBotAuthors}
                  onChange={event => setForm(prev => ({ ...prev, ignoreBotAuthors: event.target.checked }))}
                />
                <span>
                  <strong>{t('wfIgnoreBots')}</strong>
                  <small>{t('wfIgnoreBotsHint')}</small>
                </span>
              </label>

              <label className={`wf-check-row ${isWriteCommand ? 'is-disabled' : ''}`}>
                <input
                  type="checkbox"
                  checked={isWriteCommand ? false : form.allowForkPr}
                  disabled={isWriteCommand}
                  onChange={event => setForm(prev => ({ ...prev, allowForkPr: event.target.checked }))}
                />
                <span>
                  <strong>{t('wfAllowForkPr')}</strong>
                  <small>{isWriteCommand ? t('wfAllowForkWriteLocked') : t('wfAllowForkPrHint')}</small>
                </span>
              </label>
            </div>

            <div className="wf-form-grid">
              <div className="field">
                <label>{t('wfBaseBranches')}</label>
                <input
                  className="input mono"
                  value={form.baseBranches}
                  placeholder="main"
                  onChange={event => setForm(prev => ({ ...prev, baseBranches: event.target.value }))}
                />
                <p className="field-hint">{t('wfBaseBranchesHint')}</p>
              </div>

              <div className="field">
                <label>
                  {t('wfRequireLabels')}
                  {form.triggerType === 'pr_labeled' && <span className="required">{t('required')}</span>}
                </label>
                <input
                  className="input mono"
                  value={form.requireLabels}
                  required={form.triggerType === 'pr_labeled'}
                  placeholder="auto-review, security"
                  onChange={event => setForm(prev => ({ ...prev, requireLabels: event.target.value }))}
                />
                <p className="field-hint">{t('wfRequireLabelsHint')}</p>
              </div>

              <div className="field">
                <label>{t('wfExcludeLabels')}</label>
                <input
                  className="input mono"
                  value={form.excludeLabels}
                  placeholder="skip-patchpaw, wip"
                  onChange={event => setForm(prev => ({ ...prev, excludeLabels: event.target.value }))}
                />
                <p className="field-hint">{t('wfExcludeLabelsHint')}</p>
              </div>

              <div className="field">
                <label>{t('wfExcludeAuthors')}</label>
                <input
                  className="input mono"
                  value={form.excludeAuthors}
                  placeholder="release-bot"
                  onChange={event => setForm(prev => ({ ...prev, excludeAuthors: event.target.value }))}
                />
                <p className="field-hint">{t('wfExcludeAuthorsHint')}</p>
              </div>
            </div>

            <div className="wf-section-divider">
              <h3>{t('wfGuardrailsTitle')}</h3>
            </div>

            <div className="wf-form-grid">
              <div className="field">
                <label>{t('wfMaxRunsPerPr')}</label>
                <input
                  className="input mono"
                  type="number"
                  min={1}
                  max={50}
                  value={form.maxRunsPerPr}
                  placeholder={t('wfUnlimited')}
                  onChange={event => setForm(prev => ({ ...prev, maxRunsPerPr: event.target.value }))}
                />
                <p className="field-hint">{t('wfMaxRunsPerPrHint')}</p>
              </div>

              <div className="field">
                <label>{t('wfCooldownSeconds')}</label>
                <input
                  className="input mono"
                  type="number"
                  min={0}
                  max={86400}
                  value={form.cooldownSeconds}
                  onChange={event => setForm(prev => ({ ...prev, cooldownSeconds: event.target.value }))}
                />
                <p className="field-hint">{t('wfCooldownSecondsHint')}</p>
              </div>
            </div>

            <label className="wf-check-row">
              <input
                type="checkbox"
                checked={form.triggerOnBotPush}
                onChange={event => setForm(prev => ({ ...prev, triggerOnBotPush: event.target.checked }))}
              />
              <span>
                <strong>{t('wfTriggerOnBotPush')}</strong>
                <small>{t('wfTriggerOnBotPushHint')}</small>
              </span>
            </label>
          </div>

          <div className="modal-foot">
            <label className="wf-inline-enable">
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={event => setForm(prev => ({ ...prev, enabled: event.target.checked }))}
              />
              <span>{form.enabled ? t('enabledShort') : t('disabledShort')}</span>
            </label>
            <div style={{ display: 'flex', gap: 10 }}>
              <button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>
                {t('cancel')}
              </button>
              <button type="submit" className="btn btn-primary" disabled={saving || !form.commandId}>
                {saving ? '…' : editingRule ? t('wfSaveRule') : t('wfCreateRule')}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

function TriggerLedgerCard({
  triggers,
  showRepoColumn,
  statusFilter,
  onStatusFilterChange,
  repoFilter,
  repoOptions,
  onRepoFilterChange,
  onRefresh,
  onOpenTrace,
}: {
  triggers: AutomationTrigger[];
  showRepoColumn: boolean;
  statusFilter: string;
  onStatusFilterChange: (next: string) => void;
  repoFilter?: string;
  repoOptions?: string[];
  onRepoFilterChange?: (next: string) => void;
  onRefresh: () => void;
  onOpenTrace: (runId: string) => void;
}) {
  const { t } = useI18n();
  const visible = useMemo(
    () =>
      triggers.filter(item => {
        if (statusFilter !== 'all' && item.status !== statusFilter) return false;
        if (repoFilter && repoFilter !== 'all' && item.repo !== repoFilter) return false;
        return true;
      }),
    [triggers, statusFilter, repoFilter],
  );

  return (
    <section className="card">
      <div className="card-head wf-card-head-wrap">
        <div>
          <h2>{t('wfLedgerTitle')}</h2>
          <p>{t('wfLedgerSubtitle')}</p>
        </div>
        <div className="wf-ledger-controls">
          {showRepoColumn && repoOptions && onRepoFilterChange && (
            <select className="input select wf-compact-select" value={repoFilter ?? 'all'} onChange={e => onRepoFilterChange(e.target.value)}>
              <option value="all">{t('wfFilterAllRepos')}</option>
              {repoOptions.map(name => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          )}
          <select className="input select wf-compact-select" value={statusFilter} onChange={e => onStatusFilterChange(e.target.value)}>
            <option value="all">{t('wfFilterAllStatuses')}</option>
            <option value="dispatched">{t('wfStatusDispatched')}</option>
            <option value="skipped">{t('wfStatusSkipped')}</option>
            <option value="pending_check">{t('wfStatusPendingCheck')}</option>
            <option value="queued">{t('wfStatusQueued')}</option>
            <option value="failed">{t('wfStatusFailed')}</option>
          </select>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onRefresh}>
            {t('refresh')}
          </button>
        </div>
      </div>

      <div className="card-body" style={{ padding: 0 }}>
        {visible.length === 0 ? (
          <div className="empty-state" style={{ padding: '28px 20px' }}>
            <p style={{ margin: 0 }}>{t('wfLedgerEmpty')}</p>
          </div>
        ) : (
          <div className="wf-table-wrap">
            <table className="wf-table">
              <thead>
                <tr>
                  <th>{t('updatedColumn')}</th>
                  {showRepoColumn && <th>{t('repositories')}</th>}
                  <th>PR</th>
                  <th>{t('wfTriggerType')}</th>
                  <th>{t('wfTargetCommand')}</th>
                  <th>{t('status')}</th>
                  <th>{t('description')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {visible.map(item => {
                  const statusMeta = triggerStatusMeta(item.status);
                  const reasonMsgKey = skipReasonKey(item.skip_reason);
                  const detailText = item.status === 'skipped'
                    ? (reasonMsgKey ? t(reasonMsgKey) : item.skip_reason ?? '')
                    : item.summary ?? '';
                  return (
                    <tr key={item.trigger_id}>
                      <td className="mono wf-nowrap">{formatTime(item.created_at)}</td>
                      {showRepoColumn && <td className="mono wf-nowrap">{item.repo}</td>}
                      <td className="mono wf-nowrap">
                        {item.pr_html_url ? (
                          <a href={item.pr_html_url} target="_blank" rel="noreferrer" className="wf-link">
                            #{item.pr_number}
                          </a>
                        ) : (
                          `#${item.pr_number}`
                        )}
                        {item.head_sha && <span className="wf-sha">{item.head_sha.slice(0, 7)}</span>}
                      </td>
                      <td className="wf-nowrap">
                        <span className={`cell-status ${triggerTone(item.trigger_type)}`}>
                          {t(triggerLabelKey(item.trigger_type))}
                        </span>
                      </td>
                      <td className="mono wf-nowrap">
                        <span className="wf-cmd-pill">/{item.command_slash_name}</span>
                      </td>
                      <td className="wf-nowrap">
                        <span className={`cell-status ${statusMeta.tone}`}>
                          {t(statusMeta.key)}
                        </span>
                      </td>
                      <td className="wf-detail-cell">{detailText}</td>
                      <td className="wf-nowrap" style={{ textAlign: 'right' }}>
                        {item.run_id && (
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => onOpenTrace(item.run_id!)}>
                            {t('wfViewTrace')}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}

export function RepoWorkflowStudio({
  repo,
  repository,
  onToast,
  onOpenTrace,
}: {
  repo: string;
  repository: Repository;
  onToast: (message: string) => void;
  onOpenTrace: (runId: string) => void;
}) {
  const { t } = useI18n();
  const [rules, setRules] = useState<WorkflowRule[]>([]);
  const [commands, setCommands] = useState<Command[]>([]);
  const [triggers, setTriggers] = useState<AutomationTrigger[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<WorkflowRule | null>(null);
  const [savingModal, setSavingModal] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState('all');

  const isGitLab = repository.scm_kind === 'gitlab';

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ruleList, commandList, triggerList] = await Promise.all([
        adminApi.repositoryWorkflows(repo),
        adminApi.commands(repo),
        adminApi.workflowTriggers({ repository_id: repository.id, limit: 60 }),
      ]);
      setRules(ruleList);
      setCommands(commandList);
      setTriggers(triggerList);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [repo, repository.id]);

  useEffect(() => {
    if (!isGitLab) void load();
    else setLoading(false);
  }, [isGitLab, load]);

  if (isGitLab) {
    return (
      <section className="card">
        <div className="card-head">
          <div>
            <h2>{t('wfGitLabNoticeTitle')}</h2>
            <p>{t('wfGitLabNoticeBody')}</p>
          </div>
          <span className="cell-status ochre">GitHub P1</span>
        </div>
      </section>
    );
  }

  const handleToggle = async (rule: WorkflowRule, nextEnabled: boolean) => {
    setBusyId(rule.id);
    try {
      const updated = await adminApi.updateRepositoryWorkflow(repo, rule, { enabled: nextEnabled });
      setRules(prev => prev.map(item => (item.id === updated.id ? updated : item)));
      onToast(nextEnabled ? t('wfRuleEnabled', { name: updated.display_name }) : t('wfRuleDisabled', { name: updated.display_name }));
    } catch (err) {
      onToast(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveRule = async (payload: WorkflowRulePayload) => {
    setSavingModal(true);
    setModalError(null);
    try {
      if (editingRule) {
        const updated = await adminApi.updateRepositoryWorkflow(repo, editingRule, payload);
        setRules(prev => prev.map(item => (item.id === updated.id ? updated : item)));
        onToast(t('wfRuleUpdated'));
      } else {
        const created = await adminApi.createRepositoryWorkflow(repo, payload);
        setRules(prev => [...prev, created]);
        onToast(t('wfRuleCreated'));
      }
      setModalOpen(false);
      setEditingRule(null);
    } catch (err) {
      setModalError(err instanceof ApiError ? err.message : err instanceof Error ? err.message : t('requestFailed'));
    } finally {
      setSavingModal(false);
    }
  };

  const handleDelete = async (rule: WorkflowRule) => {
    setBusyId(rule.id);
    try {
      await adminApi.deleteRepositoryWorkflow(repo, rule);
      setRules(prev => prev.filter(item => item.id !== rule.id));
      setConfirmDeleteId(null);
      onToast(t('wfRuleDeleted'));
    } catch (err) {
      onToast(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setBusyId(null);
    }
  };

  if (loading) {
    return (
      <div className="state-panel">
        <span className="spinner" aria-hidden="true" />
        <p style={{ margin: 0 }}>{t('loadingConfiguration')}</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="state-panel state-error">
        <div>
          <h3>{t('couldNotLoadView')}</h3>
          <p>{error instanceof Error ? error.message : t('requestFailed')}</p>
          <button type="button" className="btn btn-secondary" onClick={() => void load()}>
            {t('tryAgain')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="wf-stack">
      <div className="wf-header-bar">
        <div>
          <h2 className="wf-section-title">{t('workflow')}</h2>
          <p className="wf-section-sub">{t('wfRepoSubtitle')}</p>
        </div>
        <button
          type="button"
          className="btn btn-primary"
          disabled={commands.length === 0}
          onClick={() => {
            setEditingRule(null);
            setModalError(null);
            setModalOpen(true);
          }}
        >
          + {t('wfNewRule')}
        </button>
      </div>

      <div className="wf-hint-banner">
        <strong>{t('wfWebhookHintTitle')}</strong>
        <span>{t('wfWebhookHintBody')}</span>
      </div>

      {rules.length === 0 ? (
        <section className="card">
          <div className="empty-state">
            <h3>{t('wfNoRulesTitle')}</h3>
            <p>{t('wfNoRulesBody')}</p>
            <button
              type="button"
              className="btn btn-primary"
              disabled={commands.length === 0}
              onClick={() => {
                setEditingRule(null);
                setModalError(null);
                setModalOpen(true);
              }}
            >
              + {t('wfNewRule')}
            </button>
          </div>
        </section>
      ) : (
        <div className="wf-rule-list">
          {rules.map(rule => (
            <article key={rule.id} className={`card wf-rule-card ${rule.enabled ? 'is-enabled' : 'is-disabled'}`}>
              <div className="wf-rule-main">
                <div className="wf-rule-toggle-col">
                  <ToggleSwitch
                    checked={rule.enabled}
                    disabled={busyId === rule.id}
                    label={rule.display_name}
                    onChange={next => void handleToggle(rule, next)}
                  />
                </div>
                <div className="wf-rule-content">
                  <div className="wf-rule-top">
                    <div className="wf-rule-title-group">
                      <h3>{rule.display_name}</h3>
                      <span className="mono wf-slug">{rule.slug}</span>
                    </div>
                    <div className="wf-rule-actions">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setEditingRule(rule);
                          setModalError(null);
                          setModalOpen(true);
                        }}
                      >
                        {t('edit')}
                      </button>
                      {confirmDeleteId === rule.id ? (
                        <div className="wf-confirm-inline">
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            disabled={busyId === rule.id}
                            onClick={() => void handleDelete(rule)}
                          >
                            {t('delete')}
                          </button>
                          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmDeleteId(null)}>
                            {t('cancel')}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => setConfirmDeleteId(rule.id)}
                        >
                          {t('delete')}
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="wf-rule-flow">
                    <span className={`cell-status ${triggerTone(rule.trigger_type)}`}>
                      {t(triggerLabelKey(rule.trigger_type))}
                    </span>
                    <span className="wf-arrow" aria-hidden="true">→</span>
                    <span className="wf-cmd-pill mono">/{rule.command_slash_name ?? 'unknown'}</span>
                    <span className={`cell-status ${permissionTone(rule.command_permission)}`}>
                      {t(permissionLabelKey(rule.command_permission))}
                    </span>
                    {!rule.command_enabled && <span className="cell-status danger">{t('disabledShort')}</span>}
                  </div>

                  {rule.description && <p className="wf-rule-desc">{rule.description}</p>}

                  <div className="wf-meta-chips">
                    {rule.filters.ignore_draft && <span className="wf-chip">{t('wfSkipDraftShort')}</span>}
                    {rule.filters.ignore_bot_authors && <span className="wf-chip">{t('wfIgnoreBotsShort')}</span>}
                    {rule.filters.base_branches.length > 0 && (
                      <span className="wf-chip mono">base: {rule.filters.base_branches.join(', ')}</span>
                    )}
                    {rule.filters.require_labels.length > 0 && (
                      <span className="wf-chip mono">label: {rule.filters.require_labels.join(', ')}</span>
                    )}
                    <span className="wf-chip">
                      {rule.guardrails.max_runs_per_pr === null
                        ? t('wfUnlimited')
                        : t('wfMaxPerPrShort', { count: rule.guardrails.max_runs_per_pr })}
                    </span>
                    {rule.guardrails.cooldown_seconds > 0 && (
                      <span className="wf-chip">{t('wfCooldownShort', { seconds: rule.guardrails.cooldown_seconds })}</span>
                    )}
                  </div>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}

      <TriggerLedgerCard
        triggers={triggers}
        showRepoColumn={false}
        statusFilter={statusFilter}
        onStatusFilterChange={setStatusFilter}
        onRefresh={() => void load()}
        onOpenTrace={onOpenTrace}
      />

      {modalOpen && (
        <WorkflowRuleModal
          editingRule={editingRule}
          commands={commands}
          saving={savingModal}
          error={modalError}
          onClose={() => {
            setModalOpen(false);
            setEditingRule(null);
          }}
          onSave={handleSaveRule}
        />
      )}
    </div>
  );
}

export function GlobalWorkflowOverview({
  onOpenRepo,
  onOpenTrace,
  onToast,
}: {
  onOpenRepo: (repo: string, tab?: 'overview' | 'prompts' | 'skills' | 'commands' | 'conversation' | 'workflow') => void;
  onOpenTrace: (runId: string) => void;
  onToast: (message: string) => void;
}) {
  const { t } = useI18n();
  const [overview, setOverview] = useState<WorkflowOverview | null>(null);
  const [triggers, setTriggers] = useState<AutomationTrigger[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState('all');
  const [repoFilter, setRepoFilter] = useState('all');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [wfOverview, triggerList] = await Promise.all([
        adminApi.workflowsOverview(),
        adminApi.workflowTriggers({ limit: 80 }),
      ]);
      setOverview(wfOverview);
      setTriggers(triggerList);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const githubRepos = useMemo(
    () => (overview?.repositories ?? []).filter(entry => entry.repository.scm_kind !== 'gitlab'),
    [overview],
  );
  const activeRuleCount = useMemo(
    () => (overview?.rules ?? []).filter(rule => rule.enabled).length,
    [overview],
  );
  const totalRuleCount = overview?.rules.length ?? 0;
  const dispatchedCount = useMemo(() => triggers.filter(item => item.status === 'dispatched').length, [triggers]);
  const skippedCount = useMemo(() => triggers.filter(item => item.status === 'skipped').length, [triggers]);
  const repoOptions = useMemo(() => [...new Set(triggers.map(item => item.repo))].sort(), [triggers]);

  const handleQuickToggle = async (repoId: string, rule: WorkflowRule, nextEnabled: boolean) => {
    setBusyId(rule.id);
    try {
      const updated = await adminApi.updateRepositoryWorkflow(repoId, rule, { enabled: nextEnabled });
      setOverview(prev => {
        if (!prev) return prev;
        return {
          repositories: prev.repositories.map(entry =>
            entry.repository.id === repoId
              ? { ...entry, rules: entry.rules.map(r => (r.id === updated.id ? updated : r)) }
              : entry,
          ),
          rules: prev.rules.map(r => (r.id === updated.id ? updated : r)),
        };
      });
      onToast(nextEnabled ? t('wfRuleEnabled', { name: updated.display_name }) : t('wfRuleDisabled', { name: updated.display_name }));
    } catch (err) {
      onToast(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setBusyId(null);
    }
  };

  if (loading) {
    return (
      <div className="state-panel">
        <span className="spinner" aria-hidden="true" />
        <p style={{ margin: 0 }}>{t('loadingConfiguration')}</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="state-panel state-error">
        <div>
          <h3>{t('couldNotLoadView')}</h3>
          <p>{error instanceof Error ? error.message : t('requestFailed')}</p>
          <button type="button" className="btn btn-secondary" onClick={() => void load()}>
            {t('tryAgain')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="wf-stack">
      <div className="page-head">
        <div>
          <h1>{t('workflow')}</h1>
          <p>{t('wfOverviewSubtitle')}</p>
        </div>
        <button type="button" className="btn btn-secondary" onClick={() => void load()}>
          {t('refresh')}
        </button>
      </div>

      <div className="wf-kpi-grid">
        <div className="card wf-kpi-card">
          <span className="wf-kpi-label">{t('wfKpiActiveRules')}</span>
          <strong className="wf-kpi-value">
            {activeRuleCount} <span className="wf-kpi-muted">/ {totalRuleCount}</span>
          </strong>
        </div>
        <div className="card wf-kpi-card">
          <span className="wf-kpi-label">{t('wfKpiGithubRepos')}</span>
          <strong className="wf-kpi-value">{githubRepos.length}</strong>
        </div>
        <div className="card wf-kpi-card">
          <span className="wf-kpi-label">{t('wfKpiDispatched')}</span>
          <strong className="wf-kpi-value wf-kpi-sage">{dispatchedCount}</strong>
        </div>
        <div className="card wf-kpi-card">
          <span className="wf-kpi-label">{t('wfKpiSkipped')}</span>
          <strong className="wf-kpi-value">{skippedCount}</strong>
        </div>
      </div>

      <div className="wf-hint-banner">
        <strong>{t('wfWebhookHintTitle')}</strong>
        <span>{t('wfWebhookHintBody')}</span>
      </div>

      {githubRepos.length === 0 ? (
        <section className="card">
          <div className="empty-state">
            <h3>{t('wfNoRulesTitle')}</h3>
            <p>{t('wfNoRulesBody')}</p>
          </div>
        </section>
      ) : (
        <div className="wf-repo-grid">
          {githubRepos.map(({ repository, rules }) => (
            <section key={repository.id} className="card wf-repo-card">
              <div className="card-head">
                <div>
                  <h2 className="mono" style={{ fontSize: '1rem' }}>{repository.full_name}</h2>
                  <p>{repository.display_name}</p>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => onOpenRepo(repository.id, 'workflow')}
                >
                  {t('wfManageRepoRules')} →
                </button>
              </div>
              <div className="card-body wf-repo-rules-body">
                {rules.length === 0 ? (
                  <p className="field-hint" style={{ margin: 0 }}>{t('wfNoRulesTitle')}</p>
                ) : (
                  rules.map(rule => (
                    <div key={rule.id} className="wf-overview-rule-row">
                      <ToggleSwitch
                        checked={rule.enabled}
                        disabled={busyId === rule.id}
                        label={`${repository.full_name} ${rule.display_name}`}
                        onChange={next => void handleQuickToggle(repository.id, rule, next)}
                      />
                      <div className="wf-overview-rule-info">
                        <div className="wf-overview-rule-line">
                          <strong>{rule.display_name}</strong>
                          <span className={`cell-status ${triggerTone(rule.trigger_type)}`}>
                            {t(triggerLabelKey(rule.trigger_type))}
                          </span>
                          <span className="wf-arrow" aria-hidden="true">→</span>
                          <span className="wf-cmd-pill mono">/{rule.command_slash_name ?? 'unknown'}</span>
                          <span className={`cell-status ${permissionTone(rule.command_permission)}`}>
                            {t(permissionLabelKey(rule.command_permission))}
                          </span>
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </section>
          ))}
        </div>
      )}

      <TriggerLedgerCard
        triggers={triggers}
        showRepoColumn
        statusFilter={statusFilter}
        onStatusFilterChange={setStatusFilter}
        repoFilter={repoFilter}
        repoOptions={repoOptions}
        onRepoFilterChange={setRepoFilter}
        onRefresh={() => void load()}
        onOpenTrace={onOpenTrace}
      />
    </div>
  );
}
