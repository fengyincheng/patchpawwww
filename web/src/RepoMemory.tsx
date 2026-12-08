import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  ApiError,
  adminApi,
  type MemoryAuthorityTier,
  type RepoMemoryItem,
  type Repository,
} from './api.js';
import { useI18n, type MessageKey } from './i18n.js';

function authorityMeta(tier: MemoryAuthorityTier): { labelKey: MessageKey; tone: 'accent' | 'plum' | 'slate'; dot: string } {
  switch (tier) {
    case 'manual':
      return { labelKey: 'memAuthManual', tone: 'accent', dot: 'dot-accent' };
    case 'explicit_declaration':
      return { labelKey: 'memAuthExplicit', tone: 'plum', dot: 'dot-plum' };
    case 'auto_extracted':
      return { labelKey: 'memAuthAuto', tone: 'slate', dot: 'dot-slate' };
  }
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function parseKeywords(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(',')
        .map(item => item.trim())
        .filter(Boolean),
    ),
  );
}

interface MemoryDraft {
  fact_key: string;
  kind: string;
  keywordsText: string;
  content: string;
}

export function RepoMemory({
  repo,
  repository,
  onToast,
  onOpenTrace,
}: {
  repo: string;
  repository: Repository;
  onToast: (message: string) => void;
  onOpenTrace: (runId?: string) => void;
}) {
  const { t, count } = useI18n();
  const [statusFilter, setStatusFilter] = useState<'active' | 'deleted' | 'all'>('active');
  const [memories, setMemories] = useState<RepoMemoryItem[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [isNew, setIsNew] = useState(false);
  const [draft, setDraft] = useState<MemoryDraft>();
  const [dirty, setDirty] = useState(false);
  const [search, setSearch] = useState('');

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const items = await adminApi.repositoryMemories(repo, statusFilter);
      setMemories(items);
      setSelectedId(current => (current && items.some(item => item.id === current) ? current : items[0]?.id));
      setIsNew(false);
      setDirty(false);
      setConfirmDelete(false);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [repo, statusFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return memories;
    return memories.filter(item =>
      item.fact_key.toLowerCase().includes(q)
      || item.kind.toLowerCase().includes(q)
      || item.content.toLowerCase().includes(q)
      || item.keywords.some(kw => kw.toLowerCase().includes(q)),
    );
  }, [memories, search]);

  const selected = useMemo(
    () => (isNew ? undefined : memories.find(item => item.id === selectedId)),
    [isNew, memories, selectedId],
  );

  useEffect(() => {
    if (isNew) return;
    if (!selected) {
      setDraft(undefined);
      setDirty(false);
      setConfirmDelete(false);
      return;
    }
    setDraft({
      fact_key: selected.fact_key,
      kind: selected.kind,
      keywordsText: selected.keywords.join(', '),
      content: selected.content,
    });
    setDirty(false);
    setConfirmDelete(false);
  }, [isNew, selected]);

  const startNew = () => {
    if (dirty && !window.confirm(t('discardChangesConfirm'))) return;
    setSelectedId(undefined);
    setIsNew(true);
    setDirty(true);
    setConfirmDelete(false);
    setError(null);
    setDraft({
      fact_key: '',
      kind: 'rule',
      keywordsText: '',
      content: '',
    });
  };

  const selectItem = (item: RepoMemoryItem) => {
    if (dirty && !window.confirm(t('discardChangesConfirm'))) return;
    setIsNew(false);
    setSelectedId(item.id);
    setError(null);
    setConfirmDelete(false);
  };

  const updateField = <K extends keyof MemoryDraft>(key: K, value: MemoryDraft[K]) => {
    setDraft(prev => (prev ? { ...prev, [key]: value } : prev));
    setDirty(true);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft || !draft.content.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const keywords = parseKeywords(draft.keywordsText);
      const factKey = draft.fact_key.trim();
      const kind = draft.kind.trim();
      if (isNew) {
        const created = await adminApi.createRepositoryMemory(repo, {
          ...(factKey ? { fact_key: factKey } : {}),
          ...(kind ? { kind } : {}),
          content: draft.content.trim(),
          keywords,
        });
        setMemories(prev => [created, ...prev]);
        setSelectedId(created.id);
        setIsNew(false);
        setDirty(false);
        onToast(t('memCreated'));
      } else if (selected) {
        const updated = await adminApi.updateRepositoryMemory(repo, selected.id, {
          ...(factKey ? { fact_key: factKey } : {}),
          ...(kind ? { kind } : {}),
          content: draft.content.trim(),
          keywords,
        });
        setMemories(prev => prev.map(item => (item.id === updated.id ? updated : item)));
        setDirty(false);
        onToast(t('memUpdated'));
      }
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const toggleStatus = async () => {
    if (!selected) return;
    const nextStatus = selected.status === 'active' ? 'deleted' : 'active';
    setSaving(true);
    setError(null);
    try {
      const updated = await adminApi.updateRepositoryMemory(repo, selected.id, { status: nextStatus });
      if (statusFilter !== 'all' && updated.status !== statusFilter) {
        const remaining = memories.filter(item => item.id !== updated.id);
        setMemories(remaining);
        setSelectedId(remaining[0]?.id);
      } else {
        setMemories(prev => prev.map(item => (item.id === updated.id ? updated : item)));
      }
      onToast(nextStatus === 'deleted' ? t('memArchived') : t('memRestored'));
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!selected) return;
    setSaving(true);
    setError(null);
    try {
      await adminApi.deleteRepositoryMemory(repo, selected.id);
      const remaining = memories.filter(item => item.id !== selected.id);
      setMemories(remaining);
      setSelectedId(remaining[0]?.id);
      setDraft(undefined);
      setConfirmDelete(false);
      onToast(t('memDeleted'));
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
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

  if (error && !draft && memories.length === 0) {
    return (
      <div className="state-panel state-error">
        <div>
          <h3>{t('couldNotLoadView')}</h3>
          <p>{error instanceof Error ? error.message : t('requestFailed')}</p>
          <button type="button" className="button button-secondary" onClick={() => void load()}>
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
          <h2 className="wf-section-title">{t('memoryTitle')}</h2>
          <p className="wf-section-sub">
            {t('memorySubtitle')} ({repository.path_with_namespace ?? repository.full_name})
          </p>
        </div>
        <div className="header-actions">
          <button type="button" className="button button-secondary button-sm" onClick={() => onOpenTrace()}>
            {t('memOpenTraceStudio')}
          </button>
          <button type="button" className="button button-secondary button-sm" onClick={() => void load()}>
            {t('refresh')}
          </button>
          <button type="button" className="pill-btn pill-btn-accent" onClick={startNew}>
            <span>+ {t('memNewManualRule')}</span>
          </button>
        </div>
      </div>

      {/* Filter & mobile picker bar */}
      <div className="mem-toolbar">
        <div className="segmented" role="tablist" aria-label={t('status')}>
          {(['active', 'deleted', 'all'] as const).map(status => (
            <button
              key={status}
              type="button"
              role="tab"
              aria-selected={statusFilter === status}
              className={`segmented-opt ${statusFilter === status ? 'active' : ''}`}
              onClick={() => {
                if (dirty && !window.confirm(t('discardChangesConfirm'))) return;
                setStatusFilter(status);
              }}
            >
              {status === 'active'
                ? t('memStatusActive')
                : status === 'deleted'
                  ? t('memStatusDeleted')
                  : t('memStatusAll')}
            </button>
          ))}
        </div>
        <input
          type="search"
          className="input mem-search-input"
          value={search}
          onChange={event => setSearch(event.target.value)}
          placeholder={t('memSearchPlaceholder')}
          aria-label={t('memSearchPlaceholder')}
        />
      </div>

      {filtered.length > 0 && (
        <div className="mobile-picker">
          <select
            className="input select"
            aria-label={t('memSelectMemory')}
            value={isNew ? '' : (selectedId ?? '')}
            onChange={event => {
              const found = filtered.find(item => item.id === event.target.value);
              if (found) selectItem(found);
            }}
          >
            {filtered.map(item => (
              <option key={item.id} value={item.id}>
                {item.fact_key} · {item.kind}
              </option>
            ))}
          </select>
          <button type="button" className="button button-secondary button-sm" onClick={startNew}>
            + {t('memNewManualRule')}
          </button>
        </div>
      )}

      <div className="studio-2col">
        <aside className="index-card">
          <div className="index-head">
            <span>{count(filtered.length, 'memRuleSingular', 'memRulePlural')}</span>
            <button type="button" className="button button-ghost button-sm" onClick={startNew}>
              + {t('memNewManualRule')}
            </button>
          </div>
          {filtered.length === 0 ? (
            <p className="index-empty">{t('memNoMemories')}</p>
          ) : (
            filtered.map(item => {
              const meta = authorityMeta(item.authority_tier);
              const active = !isNew && item.id === selectedId;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`index-item ${active ? 'active' : ''}`}
                  onClick={() => selectItem(item)}
                >
                  <div className="index-item-top">
                    <span className="index-title mono">{item.fact_key}</span>
                    <span className={`status-dot ${item.status === 'deleted' ? 'dot-off' : meta.dot}`} />
                  </div>
                  <span className="index-sub">
                    {item.kind} · {t(meta.labelKey)}
                    {item.status === 'deleted' ? ` · ${t('memStatusDeleted')}` : ''}
                  </span>
                </button>
              );
            })
          )}
        </aside>

        <section className="card">
          {!draft ? (
            <div className="empty-state">
              <h3>{t('memSelectMemory')}</h3>
              <p>{t('memSelectMemoryBody')}</p>
              <button type="button" className="button button-primary" onClick={startNew}>
                + {t('memNewManualRule')}
              </button>
            </div>
          ) : (
            <form onSubmit={save}>
              <div className="card-head">
                <div>
                  <h2>{isNew ? t('memNewManualRule') : selected?.fact_key}</h2>
                  <p style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    {isNew ? (
                      <span className="cell-status accent">{t('memAuthManual')}</span>
                    ) : (
                      selected && (
                        <>
                          <span className={`cell-status ${authorityMeta(selected.authority_tier).tone}`}>
                            {t(authorityMeta(selected.authority_tier).labelKey)}
                          </span>
                          <span className={`cell-status ${selected.status === 'active' ? 'sage' : 'neutral'}`}>
                            {selected.status === 'active' ? t('memStatusActive') : t('memStatusDeleted')}
                          </span>
                          <span className="mono">{formatTime(selected.updated_at)}</span>
                        </>
                      )
                    )}
                    {dirty && <span className="cell-status accent">{t('unsavedChanges')}</span>}
                  </p>
                </div>

                {!isNew && selected?.source_run_id && (
                  <button
                    type="button"
                    className="button button-secondary button-sm"
                    onClick={() => onOpenTrace(selected.source_run_id!)}
                  >
                    {t('memViewSourceTrace')}
                  </button>
                )}
              </div>

              {!isNew && selected && (selected.source_run_id || selected.source_actor_id) && (
                <div className="section-block mem-provenance-bar">
                  {selected.source_actor_id && (
                    <span className="context-mono-pill">
                      {t('memSourceActor')}: {selected.source_actor_id}
                    </span>
                  )}
                  {selected.source_run_id && (
                    <span className="context-mono-pill">
                      {t('memSourceRun')}: {selected.source_run_id}
                    </span>
                  )}
                </div>
              )}

              <div className="section-block">
                <div className="form-grid">
                  <div className="field">
                    <label htmlFor="mem-fact-key">{t('memFactKey')}</label>
                    <input
                      id="mem-fact-key"
                      className="input mono"
                      value={draft.fact_key}
                      onChange={event => updateField('fact_key', event.target.value)}
                      placeholder="coding-style/no-default-export"
                    />
                    <p className="field-hint">{t('memFactKeyHint')}</p>
                  </div>

                  <div className="field">
                    <label htmlFor="mem-kind">{t('memKind')}</label>
                    <input
                      id="mem-kind"
                      className="input mono"
                      list="mem-kind-suggestions"
                      value={draft.kind}
                      onChange={event => updateField('kind', event.target.value)}
                      placeholder="rule"
                    />
                    <datalist id="mem-kind-suggestions">
                      <option value="rule" />
                      <option value="convention" />
                      <option value="architecture" />
                      <option value="pitfall" />
                      <option value="fact" />
                    </datalist>
                    <p className="field-hint">{t('memKindHint')}</p>
                  </div>
                </div>

                <div className="field">
                  <label htmlFor="mem-keywords">{t('memKeywords')}</label>
                  <input
                    id="mem-keywords"
                    className="input mono"
                    value={draft.keywordsText}
                    onChange={event => updateField('keywordsText', event.target.value)}
                    placeholder="postgres, auth, migration"
                  />
                  <p className="field-hint">{t('memKeywordsHint')}</p>
                </div>

                <div className="field">
                  <label htmlFor="mem-content">
                    {t('memContent')}
                    <span className="required">{t('required')}</span>
                  </label>
                  <textarea
                    id="mem-content"
                    className="markdown-editor mem-content-area"
                    value={draft.content}
                    onChange={event => updateField('content', event.target.value)}
                    placeholder={t('memContentPlaceholder')}
                    required
                  />
                </div>
              </div>

              {Boolean(error) && (
                <div className="section-block" style={{ paddingBottom: 0 }}>
                  <div className="form-error" role="alert">
                    {error instanceof ApiError ? error.message : error instanceof Error ? error.message : t('saveFailed')}
                  </div>
                </div>
              )}

              <div className="section-block">
                <div className="editor-actions">
                  <div className="editor-actions-group">
                    <button
                      type="submit"
                      className="button button-primary"
                      disabled={saving || !dirty || !draft.content.trim()}
                    >
                      {saving ? t('savingChanges') : isNew ? t('memCreateRule') : t('memSaveRule')}
                    </button>
                    {!isNew && selected && (
                      <button
                        type="button"
                        className="button button-secondary"
                        disabled={saving}
                        onClick={() => void toggleStatus()}
                      >
                        {selected.status === 'active' ? t('memArchiveRule') : t('memRestoreRule')}
                      </button>
                    )}
                    {dirty && (
                      <button
                        type="button"
                        className="button button-ghost"
                        disabled={saving}
                        onClick={() => {
                          setIsNew(false);
                          if (selected) {
                            setDraft({
                              fact_key: selected.fact_key,
                              kind: selected.kind,
                              keywordsText: selected.keywords.join(', '),
                              content: selected.content,
                            });
                          } else {
                            setDraft(undefined);
                          }
                          setDirty(false);
                        }}
                      >
                        {t('discard')}
                      </button>
                    )}
                  </div>

                  {!isNew && selected && (
                    confirmDelete ? (
                      <div className="wf-confirm-inline">
                        <span className="field-hint" style={{ color: 'var(--danger)' }}>
                          {t('memDeleteConfirm')}
                        </span>
                        <button type="button" className="button button-danger button-sm" disabled={saving} onClick={() => void remove()}>
                          {t('memDeletePermanent')}
                        </button>
                        <button type="button" className="button button-ghost button-sm" disabled={saving} onClick={() => setConfirmDelete(false)}>
                          {t('cancel')}
                        </button>
                      </div>
                    ) : (
                      <button type="button" className="button button-danger" disabled={saving} onClick={() => setConfirmDelete(true)}>
                        {t('delete')}
                      </button>
                    )
                  )}
                </div>
              </div>
            </form>
          )}
        </section>
      </div>
    </div>
  );
}
