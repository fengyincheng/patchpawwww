import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  ApiError,
  adminApi,
  type ActorPermissionTier,
  type GlobalAccessPolicy,
  type GlobalActorPermission,
  type RepoAccessPolicy,
  type RepoActorPermission,
  type Repository,
} from './api.js';
import { useI18n, type MessageKey } from './i18n.js';

const TIER_ORDER: ActorPermissionTier[] = ['lv2', 'lv1', 'lv0', 'blocked'];

type ActorRow = GlobalActorPermission | RepoActorPermission;
type RepoStrangerMode = 'inherit' | 'allow' | 'deny';

function tierMeta(tier: ActorPermissionTier): {
  labelKey: MessageKey;
  descKey: MessageKey;
  tone: 'sage' | 'ochre' | 'slate' | 'danger';
} {
  switch (tier) {
    case 'lv2':
      return { labelKey: 'permTierLv2', descKey: 'permTierLv2Desc', tone: 'sage' };
    case 'lv1':
      return { labelKey: 'permTierLv1', descKey: 'permTierLv1Desc', tone: 'ochre' };
    case 'lv0':
      return { labelKey: 'permTierLv0', descKey: 'permTierLv0Desc', tone: 'slate' };
    case 'blocked':
      return { labelKey: 'permTierBlocked', descKey: 'permTierBlockedDesc', tone: 'danger' };
  }
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function repoPolicyMode(policy: RepoAccessPolicy | null): RepoStrangerMode {
  if (!policy || policy.inherit_global) return 'inherit';
  return policy.allow_stranger_lv0 ? 'allow' : 'deny';
}

interface PermissionsBackend {
  scope: 'global' | 'repository';
  load(): Promise<{
    globalPolicy: GlobalAccessPolicy;
    repoPolicy: RepoAccessPolicy | null;
    actors: ActorRow[];
    inheritedGlobalActors: GlobalActorPermission[];
  }>;
  createActor(body: { github_user_id: string; login_cached: string | null; tier: ActorPermissionTier }): Promise<ActorRow>;
  updateActor(id: string, body: { github_user_id?: string; login_cached?: string | null; tier?: ActorPermissionTier }): Promise<ActorRow>;
  deleteActor(id: string): Promise<void>;
}

function PermissionsManager({
  backend,
  onOpenGlobalPermissions,
  onToast,
}: {
  backend: PermissionsBackend;
  onOpenGlobalPermissions?: () => void;
  onToast: (message: string) => void;
}) {
  const { t, count } = useI18n();
  const isGlobal = backend.scope === 'global';

  const [globalPolicy, setGlobalPolicy] = useState<GlobalAccessPolicy | null>(null);
  const [repoPolicy, setRepoPolicy] = useState<RepoAccessPolicy | null>(null);
  const [actors, setActors] = useState<ActorRow[]>([]);
  const [inheritedGlobalActors, setInheritedGlobalActors] = useState<GlobalActorPermission[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);

  const [policyBusy, setPolicyBusy] = useState(false);
  const [rowBusyId, setRowBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [tierFilter, setTierFilter] = useState<'all' | ActorPermissionTier>('all');
  const [search, setSearch] = useState('');

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingActor, setEditingActor] = useState<ActorRow | null>(null);
  const [formUserId, setFormUserId] = useState('');
  const [formLogin, setFormLogin] = useState('');
  const [formTier, setFormTier] = useState<ActorPermissionTier>('lv0');
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await backend.load();
      setGlobalPolicy(data.globalPolicy);
      setRepoPolicy(data.repoPolicy);
      setActors(data.actors);
      setInheritedGlobalActors(data.inheritedGlobalActors);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [backend]);

  useEffect(() => {
    void load();
  }, [load]);

  const counts = useMemo(() => {
    const summary: Record<ActorPermissionTier, number> = { lv2: 0, lv1: 0, lv0: 0, blocked: 0 };
    for (const actor of actors) {
      summary[actor.tier] = (summary[actor.tier] ?? 0) + 1;
    }
    return summary;
  }, [actors]);

  const overriddenUserIds = useMemo(
    () => new Set(actors.map(actor => actor.github_user_id)),
    [actors],
  );

  const filteredActors = useMemo(() => {
    const q = search.trim().toLowerCase();
    return actors.filter(actor => {
      if (tierFilter !== 'all' && actor.tier !== tierFilter) return false;
      if (!q) return true;
      return (
        actor.github_user_id.toLowerCase().includes(q)
        || (actor.login_cached ?? '').toLowerCase().includes(q)
      );
    });
  }, [actors, search, tierFilter]);

  if (loading) {
    return (
      <div className="state-panel">
        <span className="spinner" aria-hidden="true" />
        <p style={{ margin: 0 }}>{t('loadingConfiguration')}</p>
      </div>
    );
  }

  if (error && !globalPolicy) {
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

  const toggleGlobalStranger = async () => {
    if (!globalPolicy || policyBusy) return;
    const next = !globalPolicy.allow_stranger_lv0;
    setPolicyBusy(true);
    setError(null);
    try {
      const updated = await adminApi.updateGlobalAccessPolicy(next);
      setGlobalPolicy(updated);
      onToast(updated.allow_stranger_lv0 ? t('permPolicyEnabled') : t('permPolicyDisabled'));
    } catch (err) {
      setError(err);
      onToast(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setPolicyBusy(false);
    }
  };

  const setRepoStrangerMode = async (mode: RepoStrangerMode) => {
    if (!repoPolicy || policyBusy) return;
    setPolicyBusy(true);
    setError(null);
    try {
      const updated = await adminApi.updateAccessPolicy(
        repoPolicy.repository_id,
        mode === 'inherit'
          ? { inherit_global: true }
          : { inherit_global: false, allow_stranger_lv0: mode === 'allow' },
      );
      setRepoPolicy(updated);
      if (updated.inherit_global) {
        onToast(t('permPolicyInheritedSaved'));
      } else {
        onToast(updated.effective_allow_stranger_lv0 ? t('permPolicyEnabled') : t('permPolicyDisabled'));
      }
    } catch (err) {
      setError(err);
      onToast(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setPolicyBusy(false);
    }
  };

  const openCreateDrawer = () => {
    setEditingActor(null);
    setFormUserId('');
    setFormLogin('');
    setFormTier('lv0');
    setFormError(null);
    setDrawerOpen(true);
  };

  const openEditDrawer = (actor: ActorRow) => {
    setEditingActor(actor);
    setFormUserId(actor.github_user_id);
    setFormLogin(actor.login_cached ?? '');
    setFormTier(actor.tier);
    setFormError(null);
    setDrawerOpen(true);
  };

  const submitDrawer = async (event: FormEvent) => {
    event.preventDefault();
    const uid = formUserId.trim();
    if (!uid) return;
    const login = formLogin.trim() || null;

    setFormBusy(true);
    setFormError(null);
    try {
      if (editingActor) {
        const updated = await backend.updateActor(editingActor.id, {
          github_user_id: uid,
          login_cached: login,
          tier: formTier,
        });
        setActors(prev => prev.map(item => (item.id === updated.id ? updated : item)));
        onToast(t('permUserUpdated'));
      } else {
        const created = await backend.createActor({
          github_user_id: uid,
          login_cached: login,
          tier: formTier,
        });
        setActors(prev => [created, ...prev]);
        onToast(t('permUserAdded'));
      }
      setDrawerOpen(false);
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : err instanceof Error ? err.message : t('requestFailed'));
    } finally {
      setFormBusy(false);
    }
  };

  const changeRowTier = async (actor: ActorRow, nextTier: ActorPermissionTier) => {
    if (actor.tier === nextTier) return;
    setRowBusyId(actor.id);
    try {
      const updated = await backend.updateActor(actor.id, { tier: nextTier });
      setActors(prev => prev.map(item => (item.id === updated.id ? updated : item)));
      onToast(
        t('permTierChanged', {
          user: updated.login_cached ? `@${updated.login_cached}` : updated.github_user_id,
          tier: nextTier,
        }),
      );
    } catch (err) {
      onToast(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setRowBusyId(null);
    }
  };

  const removeActor = async (actor: ActorRow) => {
    setRowBusyId(actor.id);
    try {
      await backend.deleteActor(actor.id);
      setActors(prev => prev.filter(item => item.id !== actor.id));
      setConfirmDeleteId(null);
      onToast(t('permUserDeleted'));
    } catch (err) {
      onToast(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setRowBusyId(null);
    }
  };

  const effectiveStranger = isGlobal
    ? Boolean(globalPolicy?.allow_stranger_lv0)
    : Boolean(repoPolicy?.effective_allow_stranger_lv0);
  const currentRepoMode = repoPolicyMode(repoPolicy);

  return (
    <div className="wf-stack">
      <div className="wf-header-bar">
        <div>
          <h2 className="wf-section-title">{t(isGlobal ? 'globalPermTitle' : 'permTitle')}</h2>
          <p className="wf-section-sub">{t(isGlobal ? 'globalPermSubtitle' : 'permSubtitle')}</p>
        </div>
        <div className="header-actions">
          {!isGlobal && onOpenGlobalPermissions && (
            <button type="button" className="button button-secondary button-sm" onClick={onOpenGlobalPermissions}>
              {t('permManageGlobal')}
            </button>
          )}
          <button type="button" className="button button-secondary button-sm" onClick={() => void load()}>
            {t('refresh')}
          </button>
          <button type="button" className="pill-btn pill-btn-accent" onClick={openCreateDrawer}>
            <span>+ {t('permAddUser')}</span>
          </button>
        </div>
      </div>

      {/* Stranger lv0 policy */}
      <section className="card">
        <div className="card-head">
          <div>
            <h3>{t('permStrangerPolicyTitle')}</h3>
            <p>{t('allowStrangerLv0Desc')}</p>
          </div>
          <span className={`cell-status ${effectiveStranger ? 'sage' : 'neutral'}`}>
            <span className={`status-dot ${effectiveStranger ? 'dot-sage' : 'dot-off'}`} />
            {effectiveStranger ? t('enabledShort') : t('disabledShort')}
          </span>
        </div>
        <div className="card-body perm-policy-row">
          <div className="perm-policy-label">
            <strong>{t('allowStrangerLv0')}</strong>
            {isGlobal ? (
              <span className="mono perm-policy-key">global.allow_stranger_lv0 = {String(effectiveStranger)}</span>
            ) : (
              <span className="mono perm-policy-key">
                {repoPolicy?.inherit_global
                  ? t('permInheritedPolicySummary', {
                      value: repoPolicy.global_allow_stranger_lv0 ? t('enabledShort') : t('disabledShort'),
                    })
                  : `allow_stranger_lv0 = ${String(effectiveStranger)}`}
              </span>
            )}
          </div>
          {isGlobal ? (
            <button
              type="button"
              role="switch"
              aria-checked={effectiveStranger}
              aria-label={t('allowStrangerLv0')}
              disabled={policyBusy || !globalPolicy}
              className={`wf-switch ${effectiveStranger ? 'is-on' : ''}`}
              onClick={() => void toggleGlobalStranger()}
            >
              <span className="wf-switch-thumb" />
            </button>
          ) : (
            <div className="segmented" role="group" aria-label={t('permStrangerPolicyTitle')}>
              {(['inherit', 'allow', 'deny'] as const).map(mode => (
                <button
                  key={mode}
                  type="button"
                  disabled={policyBusy || !repoPolicy}
                  className={`segmented-opt ${currentRepoMode === mode ? 'active' : ''}`}
                  onClick={() => void setRepoStrangerMode(mode)}
                >
                  {t(
                    mode === 'inherit'
                      ? 'permInheritGlobal'
                      : mode === 'allow'
                        ? 'permOverrideAllow'
                        : 'permOverrideDeny',
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* 4-tier legend & counts */}
      <div className="perm-tier-grid">
        {TIER_ORDER.map(tier => {
          const meta = tierMeta(tier);
          return (
            <div key={tier} className={`card perm-tier-card tone-${meta.tone}`}>
              <div className="perm-tier-top">
                <span className={`cell-status ${meta.tone}`}>{t(meta.labelKey)}</span>
                <strong className="mono perm-tier-count">{counts[tier]}</strong>
              </div>
              <p className="perm-tier-desc">{t(meta.descKey)}</p>
            </div>
          );
        })}
      </div>

      {/* Whitelist / Blacklist Table */}
      <section className="card">
        <div className="card-head wf-card-head-wrap">
          <div>
            <h2>{t('permWhitelistTable')}</h2>
            <p>
              {count(actors.length, 'permUserSingular', 'permUserPlural')} ·{' '}
              {t(isGlobal ? 'globalPermWhitelistSubtitle' : 'permWhitelistSubtitle')}
            </p>
          </div>
          <div className="wf-ledger-controls">
            <input
              type="search"
              className="input perm-search-input"
              value={search}
              onChange={event => setSearch(event.target.value)}
              placeholder={t('permSearchPlaceholder')}
              aria-label={t('permSearchPlaceholder')}
            />
            <select
              className="input select wf-compact-select"
              value={tierFilter}
              onChange={event => setTierFilter(event.target.value as 'all' | ActorPermissionTier)}
              aria-label={t('permTierLabel')}
            >
              <option value="all">{t('permFilterAllTiers')}</option>
              {TIER_ORDER.map(tier => (
                <option key={tier} value={tier}>
                  {t(tierMeta(tier).labelKey)}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="card-body" style={{ padding: 0 }}>
          {filteredActors.length === 0 ? (
            <div className="empty-state" style={{ minHeight: 180 }}>
              <p>{actors.length === 0 ? t(isGlobal ? 'globalPermNoUsers' : 'permNoUsers') : t('permNoMatchingUsers')}</p>
              {actors.length === 0 && (
                <button type="button" className="button button-primary" onClick={openCreateDrawer}>
                  {t('permAddUser')}
                </button>
              )}
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>{t('permGithubUserId')}</th>
                    <th>{t('permTierLabel')}</th>
                    <th>{t('permCapabilitiesCol')}</th>
                    <th>{t('updatedColumn')}</th>
                    <th style={{ textAlign: 'right' }}>{t('actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredActors.map(actor => {
                    const meta = tierMeta(actor.tier);
                    const busy = rowBusyId === actor.id;
                    const confirming = confirmDeleteId === actor.id;
                    return (
                      <tr key={actor.id}>
                        <td>
                          <div className="perm-user-cell">
                            {actor.login_cached && <strong>@{actor.login_cached}</strong>}
                            <span className="mono perm-uid">{actor.github_user_id}</span>
                          </div>
                        </td>
                        <td>
                          <select
                            className={`input select wf-compact-select perm-tier-select tone-${meta.tone}`}
                            aria-label={`${actor.login_cached ?? actor.github_user_id} ${t('permTierLabel')}`}
                            value={actor.tier}
                            disabled={busy}
                            onChange={event => void changeRowTier(actor, event.target.value as ActorPermissionTier)}
                          >
                            {TIER_ORDER.map(tierOption => (
                              <option key={tierOption} value={tierOption}>
                                {t(tierMeta(tierOption).labelKey)}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="perm-cap-cell">{t(meta.descKey)}</td>
                        <td className="mono" style={{ color: 'var(--ink-muted)', fontSize: 'var(--text-sm)', whiteSpace: 'nowrap' }}>
                          {formatDate(actor.updated_at)}
                        </td>
                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <div className="perm-row-actions">
                            <button
                              type="button"
                              className="button button-ghost button-sm"
                              disabled={busy}
                              onClick={() => openEditDrawer(actor)}
                            >
                              {t('editButton')}
                            </button>
                            {confirming ? (
                              <span className="wf-confirm-inline">
                                <button
                                  type="button"
                                  className="button button-danger button-sm"
                                  disabled={busy}
                                  onClick={() => void removeActor(actor)}
                                >
                                  {t('permConfirmRemove')}
                                </button>
                                <button
                                  type="button"
                                  className="button button-ghost button-sm"
                                  disabled={busy}
                                  onClick={() => setConfirmDeleteId(null)}
                                >
                                  {t('cancel')}
                                </button>
                              </span>
                            ) : (
                              <button
                                type="button"
                                className="button button-danger button-sm"
                                disabled={busy}
                                onClick={() => setConfirmDeleteId(actor.id)}
                              >
                                {t('delete')}
                              </button>
                            )}
                          </div>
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

      {/* Inherited Global Entries preview on repository page */}
      {!isGlobal && inheritedGlobalActors.length > 0 && (
        <section className="card">
          <div className="card-head">
            <div>
              <h3>{t('permGlobalInheritedTitle')}</h3>
              <p>{t('permGlobalInheritedSubtitle')}</p>
            </div>
            {onOpenGlobalPermissions && (
              <button type="button" className="button button-secondary button-sm" onClick={onOpenGlobalPermissions}>
                {t('permManageGlobal')}
              </button>
            )}
          </div>
          <div className="card-body" style={{ padding: 0 }}>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>{t('permGithubUserId')}</th>
                    <th>{t('permTierLabel')}</th>
                    <th>{t('permCapabilitiesCol')}</th>
                    <th>{t('status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {inheritedGlobalActors.map(actor => {
                    const meta = tierMeta(actor.tier);
                    const overridden = overriddenUserIds.has(actor.github_user_id);
                    return (
                      <tr key={actor.id} style={overridden ? { opacity: 0.55 } : undefined}>
                        <td>
                          <div className="perm-user-cell">
                            {actor.login_cached && <strong>@{actor.login_cached}</strong>}
                            <span className="mono perm-uid">{actor.github_user_id}</span>
                          </div>
                        </td>
                        <td>
                          <span className={`cell-status ${meta.tone}`}>{t(meta.labelKey)}</span>
                        </td>
                        <td className="perm-cap-cell">{t(meta.descKey)}</td>
                        <td>
                          {overridden ? (
                            <span className="cell-status neutral">{t('permOverriddenByRepo')}</span>
                          ) : (
                            <span className="cell-status sage">{t('enabledShort')}</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}

      {/* Add / Edit Drawer */}
      {drawerOpen && (
        <div className="drawer-backdrop" onClick={() => setDrawerOpen(false)}>
          <div
            className="drawer-panel"
            role="dialog"
            aria-labelledby="perm-drawer-title"
            onClick={event => event.stopPropagation()}
          >
            <div className="drawer-head">
              <h2 id="perm-drawer-title">{editingActor ? t('permEditUser') : t('permAddUser')}</h2>
              <button className="icon-btn" type="button" onClick={() => setDrawerOpen(false)} aria-label={t('close')}>
                ✕
              </button>
            </div>
            <form className="drawer-body" onSubmit={submitDrawer}>
              <div className="field">
                <label htmlFor="perm-github-uid">
                  {t('permGithubUserId')}
                  <span className="required">{t('required')}</span>
                </label>
                <input
                  id="perm-github-uid"
                  className="input mono"
                  value={formUserId}
                  onChange={event => setFormUserId(event.target.value)}
                  placeholder="12345678"
                  required
                  autoFocus
                />
                <p className="field-hint">{t('permGithubUserIdHint')}</p>
              </div>

              <div className="field">
                <label htmlFor="perm-login-cached">{t('permLoginCached')}</label>
                <input
                  id="perm-login-cached"
                  className="input mono"
                  value={formLogin}
                  onChange={event => setFormLogin(event.target.value)}
                  placeholder="octocat"
                />
                <p className="field-hint">{t('permLoginCachedHint')}</p>
              </div>

              <div className="field">
                <span className="field-label">
                  {t('permTierLabel')}
                  <span className="required">{t('required')}</span>
                </span>
                <div className="perm-tier-options" role="radiogroup" aria-label={t('permTierLabel')}>
                  {TIER_ORDER.map(tierOption => {
                    const meta = tierMeta(tierOption);
                    const active = formTier === tierOption;
                    return (
                      <label key={tierOption} className={`perm-tier-option ${active ? 'is-selected' : ''}`}>
                        <input
                          type="radio"
                          name="perm-tier"
                          value={tierOption}
                          checked={active}
                          onChange={() => setFormTier(tierOption)}
                        />
                        <div className="perm-tier-option-body">
                          <span className={`cell-status ${meta.tone}`}>{t(meta.labelKey)}</span>
                          <small>{t(meta.descKey)}</small>
                        </div>
                      </label>
                    );
                  })}
                </div>
              </div>

              {formError && (
                <div className="form-error" role="alert">
                  {formError}
                </div>
              )}

              <div className="drawer-foot">
                <button type="button" className="button button-secondary" onClick={() => setDrawerOpen(false)} disabled={formBusy}>
                  {t('cancel')}
                </button>
                <button type="submit" className="button button-primary" disabled={formBusy || !formUserId.trim()}>
                  {formBusy ? t('saving') : t('saveChanges')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

export function GlobalPermissions({ onToast }: { onToast: (message: string) => void }) {
  const backend = useMemo<PermissionsBackend>(
    () => ({
      scope: 'global',
      async load() {
        const [globalPolicy, actors] = await Promise.all([
          adminApi.globalAccessPolicy(),
          adminApi.globalActorPermissions(),
        ]);
        return { globalPolicy, repoPolicy: null, actors, inheritedGlobalActors: [] };
      },
      createActor: body => adminApi.createGlobalActorPermission(body),
      updateActor: (id, body) => adminApi.updateGlobalActorPermission(id, body),
      deleteActor: async id => {
        await adminApi.deleteGlobalActorPermission(id);
      },
    }),
    [],
  );

  return (
    <div className="page-pad">
      <PermissionsManager backend={backend} onToast={onToast} />
    </div>
  );
}

export function RepoPermissions({
  repo,
  repository,
  onOpenGlobalPermissions,
  onToast,
}: {
  repo: string;
  repository: Repository;
  onOpenGlobalPermissions?: () => void;
  onToast: (message: string) => void;
}) {
  const { t } = useI18n();
  const isGitLab = repository.scm_kind === 'gitlab';

  const backend = useMemo<PermissionsBackend>(
    () => ({
      scope: 'repository',
      async load() {
        const [globalPolicy, repoPolicy, actors, inheritedGlobalActors] = await Promise.all([
          adminApi.globalAccessPolicy(),
          adminApi.accessPolicy(repo),
          adminApi.actorPermissions(repo),
          adminApi.globalActorPermissions(),
        ]);
        return { globalPolicy, repoPolicy, actors, inheritedGlobalActors };
      },
      createActor: body => adminApi.createActorPermission(repo, body),
      updateActor: (id, body) => adminApi.updateActorPermission(repo, id, body),
      deleteActor: async id => {
        await adminApi.deleteActorPermission(repo, id);
      },
    }),
    [repo],
  );

  if (isGitLab) {
    return (
      <section className="card">
        <div className="card-head">
          <div>
            <h2>{t('permGitLabNoticeTitle')}</h2>
            <p>{t('permGitLabNoticeBody')}</p>
          </div>
          <span className="cell-status ochre">GitHub</span>
        </div>
      </section>
    );
  }

  return <PermissionsManager backend={backend} onOpenGlobalPermissions={onOpenGlobalPermissions} onToast={onToast} />;
}
