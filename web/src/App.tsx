import { cloneElement, isValidElement, useCallback, useEffect, useId, useMemo, useState } from 'react';
import type { FormEvent, ReactElement, ReactNode } from 'react';
import {
  adminApi,
  ApiError,
  type BindingKind,
  type Command,
  type CommandPayload,
  type ConversationProfile,
  type EffectiveConfiguration,
  type ExecutionType,
  type Model,
  type ModelPayload,
  type Permission,
  type PromptAsset,
  type PromptBinding,
  type PromptPayload,
  type Provider,
  type ProviderPayload,
  type PublicSetupInfo,
  type Repository,
  type ScmConnection,
  type Session,
  type SkillAsset,
  type SkillBinding,
  type SkillPayload,
} from './api.js';
import { I18nProvider, useI18n, type MessageKey } from './i18n.js';
import { RepoMemory } from './RepoMemory.js';
import { GlobalPermissions, RepoPermissions } from './RepoPermissions.js';
import { TraceStudio } from './TraceStudio.js';
import { GlobalWorkflowOverview, RepoWorkflowStudio } from './WorkflowStudio.js';

type Section = 'repositories' | 'traces' | 'public-prompts' | 'public-skills' | 'models' | 'workflow' | 'permissions' | 'settings';
type RepoTab = 'overview' | 'prompts' | 'skills' | 'commands' | 'conversation' | 'workflow' | 'permissions' | 'memory';
type Route = { section: Section; repo?: string; tab?: RepoTab; runId?: string; repoFilter?: string };
type Theme = 'light' | 'dark';
type Tone = 'accent' | 'sage' | 'slate' | 'ochre' | 'plum' | 'danger' | 'neutral';
type IconName =
  | 'repo'
  | 'trace'
  | 'file'
  | 'spark'
  | 'cube'
  | 'workflow'
  | 'gear'
  | 'logout'
  | 'arrow'
  | 'plus'
  | 'save'
  | 'trash'
  | 'copy'
  | 'up'
  | 'down'
  | 'check'
  | 'warning'
  | 'lock'
  | 'refresh'
  | 'eye'
  | 'menu'
  | 'close'
  | 'sun'
  | 'moon';

const THEME_STORAGE_KEY = 'patchpaw.theme';

function useTheme() {
  const [theme, setTheme] = useState<Theme>(() => {
    if (typeof window === 'undefined') return 'light';
    try {
      const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
      return saved === 'dark' || saved === 'light' ? saved : 'light';
    } catch {
      return 'light';
    }
  });

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#151412' : '#F5F4F0');
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      /* storage may be unavailable */
    }
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme(current => (current === 'light' ? 'dark' : 'light'));
  }, []);

  return { theme, setTheme, toggleTheme };
}

function parseRoute(): Route {
  const pathname = window.location.pathname.replace(/\/+$/, '') || '/';
  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] === 'repositories' && parts[1]) {
    let repo = parts[1];
    try {
      repo = decodeURIComponent(repo);
    } catch {
      /* malformed deep link handled as missing repository */
    }
    const tab = parts[2] as RepoTab | undefined;
    return {
      section: 'repositories',
      repo,
      tab:
        tab && ['overview', 'prompts', 'skills', 'commands', 'conversation', 'workflow', 'permissions', 'memory'].includes(tab)
          ? tab
          : 'commands',
    };
  }
  if (parts[0] === 'traces') {
    let runId = parts[1];
    if (runId) {
      try {
        runId = decodeURIComponent(runId);
      } catch {
        /* malformed deep link handled gracefully */
      }
    }
    const params = new URLSearchParams(window.location.search);
    const repoFilter = params.get('repo') || undefined;
    return { section: 'traces', ...(runId ? { runId } : {}), ...(repoFilter ? { repoFilter } : {}) };
  }
  const section = parts[0] as Section | undefined;
  return {
    section:
      section && ['repositories', 'traces', 'public-prompts', 'public-skills', 'models', 'workflow', 'permissions', 'settings'].includes(section)
        ? section
        : 'repositories',
  };
}

function useRoute() {
  const [route, setRoute] = useState<Route>(() => parseRoute());
  useEffect(() => {
    const onPopState = () => setRoute(parseRoute());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  const go = useCallback((href: string) => {
    window.history.pushState({}, '', href);
    setRoute(parseRoute());
    window.scrollTo({ top: 0, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }, []);
  return { route, go };
}

function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  const paths: Record<IconName, string> = {
    repo: 'M4 5.5A2.5 2.5 0 0 1 6.5 3H20v18H6.5A2.5 2.5 0 0 1 4 18.5v-13ZM4 17.5A2.5 2.5 0 0 1 6.5 15H20',
    trace: 'M3 12h4l2.5-6 4 12 2.5-6H21',
    file: 'M6 3h9l5 5v13H6zM15 3v5h5M9 13h6M9 17h4',
    spark: 'M12 3l2.2 6.2L20.5 11l-6.3 1.8L12 19l-2.2-6.2L3.5 11l6.3-1.8Z',
    cube: 'M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5L12 12l8-4.5M12 12v9',
    workflow: 'M3 4h6v6H3zM15 4h6v6h-6zM15 14h6v6h-6zM9 7h6M18 10v4M6 10v7h9',
    gear: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zm0-5.5 1 .2.7 2 1.6.7 1.8-.9 1.4 1.4-.9 1.8.7 1.6 2 .7.2 1v2l-2 .7-.7 1.6.9 1.8-1.4 1.4-1.8-.9-1.6.7-.7 2-1 .2h-2l-.7-2-1.6-.7-1.8.9-1.4-1.4.9-1.8-.7-1.6-2-.7v-2l2-.7.7-1.6-.9-1.8 1.4-1.4 1.8.9 1.6-.7.7-2z',
    logout: 'M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3',
    arrow: 'M5 12h14m-6-6 6 6-6 6',
    plus: 'M12 5v14M5 12h14',
    save: 'M5 4h12l2 2v14H5zM8 4v6h8V4M8 20v-6h8v6',
    trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
    copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
    up: 'M12 19V5m-6 6 6-6 6 6',
    down: 'M12 5v14m-6-6 6 6 6-6',
    check: 'M5 12l5 5L20 7',
    warning: 'M12 4l9 16H3zM12 9v5m0 3v.1',
    lock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4',
    refresh: 'M20 11a8 8 0 1 0 1 4M20 5v6h-6',
    eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
    menu: 'M4 7h16M4 12h16M4 17h16',
    close: 'M18 6L6 18M6 6l12 12',
    sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41',
    moon: 'M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79Z',
  };
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}

function Button({
  children,
  variant = 'secondary',
  size = 'md',
  icon,
  type = 'button',
  disabled,
  onClick,
  className = '',
}: {
  children: ReactNode;
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
  size?: 'md' | 'sm';
  icon?: IconName;
  type?: 'button' | 'submit';
  disabled?: boolean;
  onClick?: () => void;
  className?: string;
}) {
  return (
    <button
      type={type}
      className={`button button-${variant} ${size === 'sm' ? 'button-sm' : ''} ${className}`}
      disabled={disabled}
      onClick={onClick}
    >
      {icon && <Icon name={icon} size={size === 'sm' ? 14 : 15} />}
      <span>{children}</span>
    </button>
  );
}

function StatusChip({ children, tone = 'neutral', dot = false }: { children: ReactNode; tone?: Tone; dot?: boolean }) {
  const dotClass =
    tone === 'sage'
      ? 'dot-sage'
      : tone === 'accent'
        ? 'dot-accent'
        : tone === 'slate'
          ? 'dot-slate'
          : tone === 'ochre'
            ? 'dot-ochre'
            : tone === 'plum'
              ? 'dot-plum'
              : tone === 'danger'
                ? 'dot-danger'
                : 'dot-off';
  return (
    <span className={`cell-status ${tone}`}>
      {dot && <span className={`status-dot ${dotClass}`} />}
      {children}
    </span>
  );
}

function Field({
  label,
  hint,
  error,
  children,
  required = false,
}: {
  label: string;
  hint?: string;
  error?: string;
  children: ReactNode;
  required?: boolean;
}) {
  const { t } = useI18n();
  const controlId = useId();
  const childIsLabel = isValidElement(children) && children.type === 'label';
  const labelledChildren =
    !childIsLabel && isValidElement(children)
      ? cloneElement(children as ReactElement<{ id?: string }>, { id: (children.props as { id?: string }).id ?? controlId })
      : children;
  return (
    <div className="field">
      <label htmlFor={childIsLabel ? undefined : controlId}>
        {label}
        {required && <span className="required">{t('required')}</span>}
      </label>
      {labelledChildren}
      {hint && <p className="field-hint">{hint}</p>}
      {Boolean(error) && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function TextInput(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={`input ${props.className ?? ''}`} />;
}

function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} className={`input select ${props.className ?? ''}`} />;
}

function Loading({ label }: { label?: string }) {
  const { t } = useI18n();
  return (
    <div className="state-panel">
      <span className="spinner" aria-hidden="true" />
      <p style={{ margin: 0 }}>{label ?? t('loadingConfiguration')}</p>
    </div>
  );
}

function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const { t } = useI18n();
  const errorMessage = error instanceof ApiError ? error.message : error instanceof Error ? error.message : t('requestFailed');
  return (
    <div className="state-panel state-error">
      <Icon name="warning" size={20} />
      <div>
        <h3>{t('couldNotLoadView')}</h3>
        <p>{errorMessage}</p>
        {error instanceof ApiError && error.requestId && <p className="mono">{t('requestId', { id: error.requestId })}</p>}
        {onRetry && (
          <Button variant="secondary" icon="refresh" onClick={onRetry}>
            {t('tryAgain')}
          </Button>
        )}
      </div>
    </div>
  );
}

function EmptyState({ title, body, action }: { title: string; body: string; action?: ReactNode }) {
  return (
    <div className="empty-state">
      <h3>{title}</h3>
      <p>{body}</p>
      {action}
    </div>
  );
}

function useUnsavedChangesGuard(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function renderInlineCode(text: string): ReactNode[] {
  const parts = text.split(/(`[^`]+`)/g);
  return parts.map((part, index) =>
    part.startsWith('`') && part.endsWith('`') && part.length >= 2 ? (
      <code key={index}>{part.slice(1, -1)}</code>
    ) : (
      <span key={index}>{part}</span>
    ),
  );
}

function MarkdownPreview({ content }: { content: string }) {
  const { t } = useI18n();
  const blocks = useMemo(() => {
    const lines = content.split('\n');
    const nodes: ReactNode[] = [];
    let listItems: string[] = [];
    const flushList = (key: string) => {
      if (listItems.length === 0) return;
      nodes.push(
        <ul key={key}>
          {listItems.map((item, idx) => (
            <li key={idx}>{renderInlineCode(item)}</li>
          ))}
        </ul>,
      );
      listItems = [];
    };

    lines.forEach((raw, idx) => {
      const line = raw.trim();
      if (!line) {
        flushList(`ul-empty-${idx}`);
        return;
      }
      if (line.startsWith('- ') || line.startsWith('* ')) {
        listItems.push(line.slice(2));
        return;
      }
      flushList(`ul-${idx}`);
      if (line.startsWith('### ')) nodes.push(<h3 key={idx}>{renderInlineCode(line.slice(4))}</h3>);
      else if (line.startsWith('## ')) nodes.push(<h2 key={idx}>{renderInlineCode(line.slice(3))}</h2>);
      else if (line.startsWith('# ')) nodes.push(<h1 key={idx}>{renderInlineCode(line.slice(2))}</h1>);
      else nodes.push(<p key={idx}>{renderInlineCode(line)}</p>);
    });
    flushList('ul-end');
    return nodes;
  }, [content]);

  return <div className="md-preview">{blocks.length > 0 ? blocks : <p className="field-hint">{t('noPreviewContent')}</p>}</div>;
}

function CompositionDonut({
  segments,
  centerTop,
  centerBottom,
}: {
  segments: Array<{ value: number; color: string }>;
  centerTop: string;
  centerBottom: string;
}) {
  const radius = 46;
  const circumference = 2 * Math.PI * radius;
  const activeSegments = segments.filter(segment => segment.value > 0);
  const total = activeSegments.reduce((sum, segment) => sum + segment.value, 0) || 1;
  let offset = 0;

  return (
    <svg className="donut-svg" viewBox="0 0 124 124" aria-hidden="true">
      <circle cx="62" cy="62" r={radius} fill="none" stroke="var(--surface-well)" strokeWidth="11" />
      {activeSegments.map((segment, index) => {
        const len = (segment.value / total) * circumference;
        const gap = activeSegments.length > 1 ? 3 : 0;
        const dash = Math.max(0, len - gap);
        const currentOffset = offset;
        offset += len;
        return (
          <circle
            key={index}
            cx="62"
            cy="62"
            r={radius}
            fill="none"
            stroke={segment.color}
            strokeWidth="11"
            strokeDasharray={`${dash.toFixed(2)} ${(circumference - dash).toFixed(2)}`}
            strokeDashoffset={(-currentOffset).toFixed(2)}
            transform="rotate(-90 62 62)"
          />
        );
      })}
      <text x="62" y="58" textAnchor="middle" fill="var(--ink)" fontSize="16" fontWeight="600">
        {centerTop}
      </text>
      <text x="62" y="76" textAnchor="middle" fill="var(--ink-muted)" fontSize="11.5" fontFamily="var(--mono)">
        {centerBottom}
      </text>
    </svg>
  );
}

function SetupGuide({ setup, loading = false, error }: { setup?: PublicSetupInfo; loading?: boolean; error?: unknown }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState<string>();
  const [copyFailed, setCopyFailed] = useState(false);
  const browserOrigin = typeof window === 'undefined' ? undefined : window.location.origin;
  const originMismatch = Boolean(setup?.public_origin && browserOrigin && setup.public_origin !== browserOrigin);

  const copy = async (key: string, value: string | null) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(key);
      setCopyFailed(false);
      window.setTimeout(() => setCopied(current => (current === key ? undefined : current)), 2200);
    } catch {
      setCopyFailed(true);
    }
  };

  const statusChip = (configured: boolean | undefined) => (
    <StatusChip tone={configured === undefined ? 'neutral' : configured ? 'sage' : 'ochre'} dot>
      {configured === undefined ? t('setupLoading') : configured ? t('configured') : t('notConfigured')}
    </StatusChip>
  );

  return (
    <section className="card" aria-labelledby="setup-guide-title">
      <div className="card-head">
        <div>
          <h2 id="setup-guide-title">{t('setupGuideTitle')}</h2>
          <p>{t('setupGuideDescription')}</p>
        </div>
        {setup ? (
          originMismatch ? (
            <StatusChip tone="danger" dot>
              {t('originMismatch')}
            </StatusChip>
          ) : (
            <StatusChip tone="sage" dot>
              {t('originMatches')}
            </StatusChip>
          )
        ) : (
          statusChip(undefined)
        )}
      </div>
      {Boolean(error) && (
        <div className="section-block" style={{ paddingBottom: 0 }}>
          <div className="inline-alert">
            <span>{t('setupUnavailable')}</span>
          </div>
        </div>
      )}
      <dl className="kv-list">
        <div className="kv-row">
          <dt>{t('publicOrigin')}</dt>
          <dd>
            <span className="mono setup-value">{setup?.public_origin ?? t('notConfigured')}</span>
            {setup?.public_origin && (
              <Button variant="ghost" size="sm" icon="copy" onClick={() => void copy('origin', setup.public_origin)}>
                {copied === 'origin' ? t('copied') : t('copy')}
              </Button>
            )}
          </dd>
        </div>
        <div className="kv-row">
          <dt>{t('githubWebhookUrl')}</dt>
          <dd>
            <span className="mono setup-value">{setup?.webhook_url ?? t('notConfigured')}</span>
            {setup?.webhook_url && (
              <Button variant="ghost" size="sm" icon="copy" onClick={() => void copy('webhook', setup.webhook_url)}>
                {copied === 'webhook' ? t('copied') : t('copy')}
              </Button>
            )}
          </dd>
        </div>
        <div className="kv-row">
          <dt>{t('httpsStatus')}</dt>
          <dd>
            {statusChip(setup?.https_enabled)}
            {setup && !setup.https_enabled && <span className="setup-note">{t('httpsRequiredForProduction')}</span>}
          </dd>
        </div>
        <div className="kv-row">
          <dt>{t('adminTokenStatus')}</dt>
          <dd>{statusChip(setup?.admin_auth_configured)}</dd>
        </div>
        <div className="kv-row">
          <dt>{t('browserOriginStatus')}</dt>
          <dd>
            {setup ? (
              originMismatch ? (
                <StatusChip tone="danger" dot>
                  {t('originMismatch')}
                </StatusChip>
              ) : (
                <StatusChip tone="sage" dot>
                  {t('originMatches')}
                </StatusChip>
              )
            ) : (
              statusChip(undefined)
            )}
          </dd>
        </div>
      </dl>
      {copyFailed && (
        <p className="field-error" role="alert" style={{ padding: '0 20px 12px' }}>
          {t('copyFailed')}
        </p>
      )}
      <p className="setup-instructions">{t('setupGuideInstructions')}</p>
      {loading && (
        <div style={{ padding: '0 20px 16px', display: 'inline-flex', alignItems: 'center', gap: 8, color: 'var(--ink-muted)', fontSize: 'var(--text-sm)' }}>
          <span className="spinner" style={{ width: 14, height: 14 }} aria-hidden="true" />
          <span>{t('loadingSetup')}</span>
        </div>
      )}
    </section>
  );
}

function Login({
  onLogin,
  setup,
  setupLoading,
  setupError,
  theme,
  onToggleTheme,
}: {
  onLogin: (token: string) => Promise<void>;
  setup?: PublicSetupInfo;
  setupLoading: boolean;
  setupError?: unknown;
  theme: Theme;
  onToggleTheme: () => void;
}) {
  const { t } = useI18n();
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await onLogin(token);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('invalidAdminCredentials'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="login-view">
      <section className="login-aside">
        <div>
          <div className="brand">
            <span className="brand-wordmark">PatchPaw</span>
          </div>
          <h1>{t('loginTitle')}</h1>
          <p>{t('loginCopy')}</p>
        </div>
        <SetupGuide setup={setup} loading={setupLoading} error={setupError} />
      </section>

      <section className="login-main">
        <h2>{t('controlPlaneLogin')}</h2>
        <p>{t('tokenHint')}</p>
        <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          <Field label={t('operatorToken')} hint={t('tokenHint')} error={error} required>
            <TextInput
              type="password"
              className="mono"
              autoComplete="current-password"
              value={token}
              onChange={event => setToken(event.target.value)}
              autoFocus
              required
            />
          </Field>
          <Button type="submit" variant="primary" disabled={busy || !token} icon="arrow">
            {busy ? t('signingIn') : t('signIn')}
          </Button>
        </form>
        <div className="login-footnote">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Icon name="lock" size={14} />
            {t('protectedBySession')}
          </span>
          <Button variant="ghost" size="sm" icon={theme === 'light' ? 'moon' : 'sun'} onClick={onToggleTheme}>
            {theme === 'light' ? t('darkTheme') : t('lightTheme')}
          </Button>
        </div>
      </section>
    </main>
  );
}

function AppContent() {
  const { t } = useI18n();
  const { theme, setTheme, toggleTheme } = useTheme();
  const [session, setSession] = useState<Session>();
  const [setup, setSetup] = useState<PublicSetupInfo>();
  const [setupLoading, setSetupLoading] = useState(true);
  const [setupError, setSetupError] = useState<unknown>();
  const [checking, setChecking] = useState(true);
  const { route, go } = useRoute();

  useEffect(() => {
    adminApi
      .session()
      .then(setSession)
      .catch(() => setSession(undefined))
      .finally(() => setChecking(false));
  }, []);
  useEffect(() => {
    adminApi
      .setup()
      .then(setSetup)
      .catch(setSetupError)
      .finally(() => setSetupLoading(false));
  }, []);

  const login = async (token: string) => {
    const next = await adminApi.login(token);
    setSession(next);
  };
  const logout = async () => {
    await adminApi.logout().catch(() => undefined);
    setSession(undefined);
    go('/');
  };

  if (checking) return <main className="workspace"><Loading label={t('checkingSession')} /></main>;
  if (!session) {
    return (
      <Login
        onLogin={login}
        setup={setup}
        setupLoading={setupLoading}
        setupError={setupError}
        theme={theme}
        onToggleTheme={toggleTheme}
      />
    );
  }
  return (
    <Console
      session={session}
      setup={setup}
      route={route}
      go={go}
      theme={theme}
      setTheme={setTheme}
      onToggleTheme={toggleTheme}
      onLogout={logout}
    />
  );
}

function App() {
  return (
    <I18nProvider>
      <AppContent />
    </I18nProvider>
  );
}

function Console({
  session,
  setup,
  route,
  go,
  theme,
  setTheme,
  onToggleTheme,
  onLogout,
}: {
  session: Session;
  setup?: PublicSetupInfo;
  route: Route;
  go: (path: string) => void;
  theme: Theme;
  setTheme: (theme: Theme) => void;
  onToggleTheme: () => void;
  onLogout: () => Promise<void>;
}) {
  const { t, language } = useI18n();
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [repoError, setRepoError] = useState<unknown>();
  const [toast, setToast] = useState<string>();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const refreshRepositories = useCallback(async () => {
    try {
      setRepoError(undefined);
      setRepositories(await adminApi.repositories());
    } catch (error) {
      setRepoError(error);
    }
  }, []);

  useEffect(() => {
    void refreshRepositories();
  }, [refreshRepositories]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(undefined), 4200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const currentRepo = route.repo
    ? repositories.find(repository => repository.id === route.repo || repository.full_name === route.repo)
    : undefined;

  const goRepo = (repo: string, tab: RepoTab = 'commands') => {
    setMobileMenuOpen(false);
    go(`/repositories/${encodeURIComponent(repo)}/${tab}`);
  };
  const navigate = (href: string) => {
    setMobileMenuOpen(false);
    go(href);
  };

  const sessionExpiry = new Date(session.expires_at).toLocaleTimeString(language === 'zh-CN' ? 'zh-CN' : 'en-US', {
    hour: '2-digit',
    minute: '2-digit',
  });

  const navItems: Array<{ href: string; active: boolean; icon: IconName; label: string; tag?: string }> = [
    { href: '/repositories', active: route.section === 'repositories', icon: 'repo', label: t('repositories') },
    { href: '/traces', active: route.section === 'traces', icon: 'trace', label: t('traces') },
    { href: '/public-prompts', active: route.section === 'public-prompts', icon: 'file', label: t('publicPrompts') },
    { href: '/public-skills', active: route.section === 'public-skills', icon: 'spark', label: t('publicSkills') },
    { href: '/models', active: route.section === 'models', icon: 'cube', label: t('models') },
    { href: '/workflow', active: route.section === 'workflow', icon: 'workflow', label: t('workflow') },
    { href: '/permissions', active: route.section === 'permissions', icon: 'lock', label: t('globalPermissionsNav') },
    { href: '/settings', active: route.section === 'settings', icon: 'gear', label: t('settings') },
  ];

  const displayOrigin = setup?.public_origin?.replace(/^https?:\/\//, '') ?? window.location.host;

  return (
    <div className="app-frame">
      <a className="skip-link" href="#main-content">
        {t('skipToMain')}
      </a>

      <header className="masthead">
        <div className="masthead-row">
          <div className="masthead-left">
            <button
              className="mobile-menu-btn"
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label={t('openMenu')}
            >
              <Icon name="menu" size={18} />
            </button>
            <a
              href="/repositories"
              className="brand"
              onClick={event => {
                event.preventDefault();
                navigate('/repositories');
              }}
            >
              <span className="brand-wordmark">PatchPaw</span>
            </a>
            <span className="brand-divider" />
            <span className="brand-context">{t('controlPlane')}</span>
            <span className="brand-accent-note">{t('selfHostedInstance')}</span>
          </div>

          <nav className="top-nav" aria-label={t('primaryNavigation')}>
            {navItems.map(item => (
              <a
                key={item.href}
                href={item.href}
                className={`top-nav-btn ${item.active ? 'active' : ''}`}
                aria-current={item.active ? 'page' : undefined}
                onClick={event => {
                  event.preventDefault();
                  navigate(item.href);
                }}
              >
                <Icon name={item.icon} size={15} />
                <span>{item.label}</span>
                {item.tag && <span className="top-nav-tag">{item.tag}</span>}
              </a>
            ))}
          </nav>

          <div className="masthead-right">
            <button type="button" className="pill-btn" onClick={onToggleTheme} title={t('switchTheme')}>
              <Icon name={theme === 'light' ? 'moon' : 'sun'} size={15} />
              <span className="pill-label-hide">{theme === 'light' ? t('darkTheme') : t('lightTheme')}</span>
            </button>
            <button type="button" className="pill-btn" onClick={() => void onLogout()} title={t('signOut')}>
              <Icon name="logout" size={15} />
              <span className="pill-label-hide">{t('signOut')}</span>
            </button>
          </div>
        </div>
      </header>

      {mobileMenuOpen && (
        <>
          <div className="mobile-sheet-backdrop" onClick={() => setMobileMenuOpen(false)} />
          <nav className="mobile-sheet" aria-label={t('primaryNavigation')}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '4px 4px 12px',
                borderBottom: '1px solid var(--hairline)',
              }}
            >
              <span className="brand">
                <span className="brand-wordmark">PatchPaw</span>
              </span>
              <button className="icon-btn" type="button" onClick={() => setMobileMenuOpen(false)} aria-label={t('close')}>
                <Icon name="close" size={16} />
              </button>
            </div>
            {navItems.map(item => (
              <a
                key={item.href}
                href={item.href}
                className={`top-nav-btn ${item.active ? 'active' : ''}`}
                style={{ justifyContent: 'flex-start' }}
                onClick={event => {
                  event.preventDefault();
                  navigate(item.href);
                }}
              >
                <Icon name={item.icon} size={15} />
                <span>{item.label}</span>
                {item.tag && <span className="top-nav-tag">{item.tag}</span>}
              </a>
            ))}
          </nav>
        </>
      )}

      {route.repo && (
        <div className="context-strip">
          <div className="context-strip-inner">
            <div className="context-left">
              {repositories.length > 0 ? (
                <select
                  className="repo-switcher"
                  aria-label={t('chooseRepository')}
                  value={currentRepo?.id ?? route.repo}
                  onChange={event => goRepo(event.target.value, route.tab ?? 'commands')}
                >
                  {repositories.map(repository => (
                    <option key={repository.id} value={repository.id}>
                      {repository.display_name} ({repository.path_with_namespace ?? repository.full_name})
                    </option>
                  ))}
                </select>
              ) : (
                <span className="context-mono-pill">{route.repo}</span>
              )}
              <span className="context-chip-soft">
                <span className="status-dot dot-sage" />
                {t('configurationActive')}
              </span>
              {currentRepo && (
                <span className="context-mono-pill">
                  {currentRepo.scm_kind === 'gitlab' ? 'GitLab' : 'GitHub App'} · rev {currentRepo.revision}
                </span>
              )}
            </div>
            <div className="context-right">
              <span className="context-origin">
                <span className="status-dot dot-accent" />
                <span className="mono">{displayOrigin}</span>
              </span>
              <span>{t('sessionActiveUntil', { time: sessionExpiry })}</span>
            </div>
          </div>
        </div>
      )}

      <main id="main-content" className={route.section === 'traces' ? 'workspace workspace-trace' : 'workspace'}>
        {Boolean(repoError) && route.section !== 'traces' && (
          <div className="inline-alert">
            <span>{repoError instanceof Error ? repoError.message : t('repositoryListUnavailable')}</span>
            <button type="button" onClick={() => void refreshRepositories()}>
              {t('retry')}
            </button>
          </div>
        )}

        {route.section === 'traces' ? (
          <TraceStudio
            initialRunId={route.runId}
            initialRepo={route.repoFilter}
            onSelectRunId={runId => window.history.replaceState({}, '', `/traces/${encodeURIComponent(runId)}`)}
            onToast={setToast}
          />
        ) : route.repo ? (
          <RepositoryPage
            repo={currentRepo}
            repoKey={route.repo}
            tab={route.tab ?? 'commands'}
            go={go}
            onRepositoryUpdated={updated =>
              setRepositories(previous => previous.map(repository => (repository.id === updated.id ? updated : repository)))
            }
            onToast={setToast}
          />
        ) : route.section === 'repositories' ? (
          <RepositoriesPage
            repositories={repositories}
            setup={setup}
            onRefresh={refreshRepositories}
            onOpen={goRepo}
            onToast={setToast}
          />
        ) : route.section === 'public-prompts' ? (
          <AssetLibrary kind="prompt" scope="public" onToast={setToast} />
        ) : route.section === 'public-skills' ? (
          <AssetLibrary kind="skill" scope="public" onToast={setToast} />
        ) : route.section === 'models' ? (
          <ModelsPage onToast={setToast} />
        ) : route.section === 'workflow' ? (
          <GlobalWorkflowOverview
            onOpenRepo={goRepo}
            onOpenTrace={runId => go(`/traces/${encodeURIComponent(runId)}`)}
            onToast={setToast}
          />
        ) : route.section === 'permissions' ? (
          <GlobalPermissions onToast={setToast} />
        ) : (
          <SettingsPage session={session} setup={setup} theme={theme} setTheme={setTheme} onLogout={onLogout} />
        )}
      </main>

      {toast && (
        <div className="toast" role="status">
          <Icon name="check" size={15} />
          <span>{toast}</span>
        </div>
      )}
    </div>
  );
}

function RepositoriesPage({
  repositories,
  setup,
  onRefresh,
  onOpen,
  onToast,
}: {
  repositories: Repository[];
  setup?: PublicSetupInfo;
  onRefresh: () => Promise<void>;
  onOpen: (repo: string, tab?: RepoTab) => void;
  onToast: (message: string) => void;
}) {
  const { t, count } = useI18n();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [fullName, setFullName] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [providersCount, setProvidersCount] = useState<{ ready: number; total: number }>();

  useEffect(() => {
    adminApi
      .providers()
      .then(items => {
        const ready = items.filter(item => item.enabled && item.credential_configured).length;
        setProvidersCount({ ready, total: items.length });
      })
      .catch(() => setProvidersCount(undefined));
  }, []);

  const addRepository = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const result = await adminApi.bootstrap(fullName.trim(), displayName.trim() || undefined);
      await onRefresh();
      onToast(`${t('bootstrapRepository')}: ${result.repository.full_name}`);
      setDrawerOpen(false);
      setFullName('');
      setDisplayName('');
      onOpen(result.repository.id, 'commands');
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const githubCount = repositories.filter(repository => repository.scm_kind !== 'gitlab').length;
  const gitlabCount = repositories.filter(repository => repository.scm_kind === 'gitlab').length;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>{t('repositories')}</h1>
          <p>{t('repositoryDescription')}</p>
        </div>
        <div className="header-actions">
          <button type="button" className="pill-btn pill-btn-accent" onClick={() => setDrawerOpen(true)}>
            <Icon name="plus" size={15} />
            <span>{t('bootstrapRepository')}</span>
          </button>
        </div>
      </div>

      <div className="metric-row">
        <div className="metric-card">
          <span>{t('activeRepositories')}</span>
          <strong>{repositories.length}</strong>
        </div>
        <div className="metric-card c-slate">
          <span>GitHub / GitLab</span>
          <strong>
            {githubCount} / {gitlabCount}
          </strong>
        </div>
        <div className="metric-card c-sage">
          <span>{t('enabledProviders')}</span>
          <strong>{providersCount ? `${providersCount.ready} / ${providersCount.total}` : '—'}</strong>
        </div>
        <div className="metric-card c-ochre">
          <span>{t('writeProtectionShort')}</span>
          <strong>{setup?.https_enabled ? t('sameOriginHttps') : t('sameOriginRequired')}</strong>
        </div>
      </div>

      <section className="card">
        <div className="card-head">
          <div>
            <h2>{t('configuredRepositories')}</h2>
            <p>
              {count(repositories.length, 'repository', 'repositoriesPlural')} {t('inThisControlPlane')} {t('clickRepoToEnter')}
            </p>
          </div>
          <Button variant="secondary" size="sm" icon="refresh" onClick={() => void onRefresh()}>
            {t('refresh')}
          </Button>
        </div>
        {repositories.length === 0 ? (
          <EmptyState
            title={t('noRepositoriesYet')}
            body={t('bootstrapRepositoryCopies')}
            action={
              <Button variant="primary" icon="plus" onClick={() => setDrawerOpen(true)}>
                {t('bootstrapRepository')}
              </Button>
            }
          />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>{t('repositories')}</th>
                  <th>{t('scmColumn')}</th>
                  <th>{t('revisionColumn')}</th>
                  <th>{t('updatedColumn')}</th>
                </tr>
              </thead>
              <tbody>
                {repositories.map(repository => {
                  const isGitLab = repository.scm_kind === 'gitlab';
                  return (
                    <tr key={repository.id} className="clickable" onClick={() => onOpen(repository.id, 'commands')}>
                      <td>
                        <strong style={{ display: 'block', fontWeight: 600 }}>{repository.display_name}</strong>
                        <span className="mono" style={{ color: 'var(--ink-muted)' }}>
                          {repository.path_with_namespace ?? repository.full_name}
                        </span>
                      </td>
                      <td>
                        <StatusChip tone={isGitLab ? 'accent' : 'slate'} dot>
                          {isGitLab ? `GitLab · ${repository.connection_id ?? 'self-managed'}` : 'GitHub App'}
                        </StatusChip>
                      </td>
                      <td>
                        <span className="mono">rev {repository.revision}</span>
                      </td>
                      <td style={{ color: 'var(--ink-muted)', fontSize: 'var(--text-sm)' }}>
                        {new Date(repository.updated_at).toLocaleDateString()}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {drawerOpen && (
        <div className="drawer-backdrop" onClick={() => setDrawerOpen(false)}>
          <div className="drawer-panel" role="dialog" aria-labelledby="bootstrap-drawer-title" onClick={event => event.stopPropagation()}>
            <div className="drawer-head">
              <h2 id="bootstrap-drawer-title">{t('bootstrapRepository')}</h2>
              <button className="icon-btn" type="button" onClick={() => setDrawerOpen(false)} aria-label={t('close')}>
                <Icon name="close" size={16} />
              </button>
            </div>
            <form className="drawer-body" onSubmit={addRepository}>
              <p className="field-hint">{t('copiesPublicAssets')}</p>
              <Field
                label={t('githubRepository')}
                hint={t('repositoryHint')}
                error={error instanceof ApiError && error.field === 'repo' ? error.message : undefined}
                required
              >
                <TextInput
                  className="mono"
                  value={fullName}
                  onChange={event => setFullName(event.target.value)}
                  placeholder={t('ownerRepository')}
                  pattern="[^/]+/[^/]+"
                  required
                />
              </Field>
              <Field label={t('displayName')} hint={t('optionalConsoleLabel')}>
                <TextInput value={displayName} onChange={event => setDisplayName(event.target.value)} placeholder={t('widget')} />
              </Field>
              {Boolean(error) && !(error instanceof ApiError && error.field === 'repo') && (
                <div className="form-error" role="alert">
                  {error instanceof Error ? error.message : t('bootstrapFailed')}
                </div>
              )}
              <div className="drawer-foot">
                <Button variant="secondary" onClick={() => setDrawerOpen(false)}>
                  {t('cancel')}
                </Button>
                <Button type="submit" variant="primary" icon="plus" disabled={busy || !fullName.trim()}>
                  {busy ? t('bootstrapping') : t('bootstrapRepository')}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}

function RepositoryPage({
  repo,
  repoKey,
  tab,
  go,
  onRepositoryUpdated,
  onToast,
}: {
  repo?: Repository;
  repoKey: string;
  tab: RepoTab;
  go: (path: string) => void;
  onRepositoryUpdated: (repo: Repository) => void;
  onToast: (message: string) => void;
}) {
  const { t } = useI18n();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>();
  const [details, setDetails] = useState<Repository>();

  useEffect(() => {
    setLoading(true);
    setError(undefined);
    adminApi
      .repository(repoKey)
      .then(setDetails)
      .catch(setError)
      .finally(() => setLoading(false));
  }, [repoKey]);

  if (loading) return <Loading />;
  if (error) {
    return (
      <ErrorState
        error={error}
        onRetry={() => {
          setLoading(true);
          adminApi
            .repository(repoKey)
            .then(setDetails)
            .catch(setError)
            .finally(() => setLoading(false));
        }}
      />
    );
  }
  const current = details ?? repo;
  if (!current) {
    return (
      <EmptyState
        title={t('repositoryNotFound')}
        body={t('repositoryNotConfigured')}
        action={
          <Button variant="primary" onClick={() => go('/repositories')}>
            {t('backToRepositories')}
          </Button>
        }
      />
    );
  }

  const tabs: Array<[RepoTab, string]> = [
    ['commands', t('commandStudio')],
    ['workflow', t('workflow')],
    ['permissions', t('permissionsTab')],
    ['memory', t('memoryTab')],
    ['prompts', t('repositoryPrompts')],
    ['skills', t('repositorySkills')],
    ['conversation', t('conversationProfile')],
    ['overview', t('overview')],
  ];

  return (
    <>
      <div className="subtab-bar">
        <nav className="subtabs" aria-label={t('repositorySections')}>
          {tabs.map(([value, label]) => (
            <a
              key={value}
              href={`/repositories/${encodeURIComponent(repoKey)}/${value}`}
              className={`subtab-btn ${tab === value ? 'active' : ''}`}
              aria-current={tab === value ? 'page' : undefined}
              onClick={event => {
                event.preventDefault();
                go(`/repositories/${encodeURIComponent(repoKey)}/${value}`);
              }}
            >
              <span>{label}</span>
            </a>
          ))}
        </nav>
      </div>

      {tab === 'overview' && (
        <RepositoryOverview
          repository={current}
          repoKey={repoKey}
          go={go}
          onUpdated={(updated, toastMessage) => {
            onRepositoryUpdated(updated);
            setDetails(updated);
            onToast(toastMessage ?? t('repositoryNameSaved'));
          }}
          onToast={onToast}
        />
      )}
      {tab === 'prompts' && <AssetLibrary kind="prompt" scope="repository" repo={repoKey} repository={current} onToast={onToast} />}
      {tab === 'skills' && <AssetLibrary kind="skill" scope="repository" repo={repoKey} repository={current} onToast={onToast} />}
      {tab === 'commands' && <CommandStudio repo={repoKey} onToast={onToast} />}
      {tab === 'workflow' && (
        <RepoWorkflowStudio
          repo={repoKey}
          repository={current}
          onToast={onToast}
          onOpenTrace={runId => go(`/traces/${encodeURIComponent(runId)}`)}
        />
      )}
      {tab === 'permissions' && (
        <RepoPermissions
          repo={repoKey}
          repository={current}
          onOpenGlobalPermissions={() => go('/permissions')}
          onToast={onToast}
        />
      )}
      {tab === 'memory' && (
        <RepoMemory
          repo={repoKey}
          repository={current}
          onToast={onToast}
          onOpenTrace={runId =>
            go(runId ? `/traces/${encodeURIComponent(runId)}` : `/traces?repo=${encodeURIComponent(current.full_name)}`)
          }
        />
      )}
      {tab === 'conversation' && <ConversationProfilePage repo={repoKey} onToast={onToast} />}
    </>
  );
}

function RepositoryOverview({
  repository,
  repoKey,
  go,
  onUpdated,
  onToast,
}: {
  repository: Repository;
  repoKey: string;
  go: (path: string) => void;
  onUpdated: (repo: Repository, toastMessage?: string) => void;
  onToast: (message: string) => void;
}) {
  const { t } = useI18n();
  const [displayName, setDisplayName] = useState(repository.display_name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();

  const currentIssuesEnabled = repository.issues_enabled ?? true;
  const currentIssuesMaxPerPr = repository.issues_max_per_pr ?? 7;
  const [issuesEnabled, setIssuesEnabled] = useState(currentIssuesEnabled);
  const [issuesMaxPerPrText, setIssuesMaxPerPrText] = useState(String(currentIssuesMaxPerPr));
  const [issuesBusy, setIssuesBusy] = useState(false);
  const [issuesError, setIssuesError] = useState<unknown>();

  useEffect(() => {
    setDisplayName(repository.display_name);
  }, [repository.display_name]);

  useEffect(() => {
    setIssuesEnabled(repository.issues_enabled ?? true);
    setIssuesMaxPerPrText(String(repository.issues_max_per_pr ?? 7));
  }, [repository.issues_enabled, repository.issues_max_per_pr]);

  const parsedIssuesMax = Number(issuesMaxPerPrText.trim());
  const issuesMaxValid = issuesMaxPerPrText.trim().length > 0 && Number.isSafeInteger(parsedIssuesMax) && parsedIssuesMax >= 1 && parsedIssuesMax <= 50;
  const issuesChanged = issuesEnabled !== currentIssuesEnabled || (issuesMaxValid && parsedIssuesMax !== currentIssuesMaxPerPr);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      onUpdated(await adminApi.updateRepository(repository, displayName.trim()));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const saveIssueSettings = async (event: FormEvent) => {
    event.preventDefault();
    if (!issuesMaxValid) {
      setIssuesError(new Error(t('issueSettingsMaxPerPrInvalid')));
      return;
    }
    setIssuesBusy(true);
    setIssuesError(undefined);
    try {
      const updated = await adminApi.updateRepository(repository, {
        issues_enabled: issuesEnabled,
        issues_max_per_pr: parsedIssuesMax,
      });
      onUpdated(updated, t('issueSettingsSaved'));
    } catch (err) {
      setIssuesError(err);
    } finally {
      setIssuesBusy(false);
    }
  };

  return (
    <>
      <div className="two-col">
        <section className="card">
          <div className="card-head">
            <div>
              <h2>{t('identity')}</h2>
              <p>{t('stableRepositoryIdentity')}</p>
            </div>
          </div>
          <form className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }} onSubmit={save}>
            <Field
              label={t('displayName')}
              error={error instanceof ApiError && error.field === 'display_name' ? error.message : undefined}
              required
            >
              <TextInput value={displayName} onChange={event => setDisplayName(event.target.value)} required />
            </Field>
            <Field label={t('repositoryKey')}>
              <TextInput className="mono" value={repository.path_with_namespace ?? repository.full_name} disabled />
            </Field>
            {Boolean(error) && !(error instanceof ApiError && error.field === 'display_name') && (
              <div className="form-error" role="alert">
                {error instanceof Error ? error.message : t('couldNotSaveRepository')}
              </div>
            )}
            <div>
              <Button type="submit" variant="primary" icon="save" disabled={busy || !displayName.trim() || displayName === repository.display_name}>
                {busy ? t('saving') : t('saveChanges')}
              </Button>
            </div>
          </form>
        </section>

        <section className="card">
          <div className="card-head">
            <div>
              <h2>{t('configurationBoundary')}</h2>
              <p>{t('managedByControlPlane')}</p>
            </div>
          </div>
          <dl className="kv-list">
            <div className="kv-row">
              <dt>{t('repositoryKey')}</dt>
              <dd className="mono">{repoKey}</dd>
            </div>
            <div className="kv-row">
              <dt>{t('currentRevision')}</dt>
              <dd className="mono">rev {repository.revision}</dd>
            </div>
            <div className="kv-row">
              <dt>{t('promptSkillScope')}</dt>
              <dd>
                <StatusChip tone="sage">{t('repositoryCopies')}</StatusChip>
              </dd>
            </div>
            <div className="kv-row">
              <dt>{t('credentials')}</dt>
              <dd>
                <Button variant="ghost" size="sm" onClick={() => go('/models')}>
                  {t('managedInModels')}
                </Button>
              </dd>
            </div>
          </dl>
        </section>
      </div>

      <section className="card">
        <div className="card-head">
          <div>
            <h2>{t('issueSettingsTitle')}</h2>
            <p>{t('issueSettingsDesc')}</p>
          </div>
          <label className="switch-line">
            <input
              type="checkbox"
              checked={issuesEnabled}
              onChange={event => setIssuesEnabled(event.target.checked)}
            />
            <span className="switch" />
            <span>{issuesEnabled ? t('enabledShort') : t('disabledShort')}</span>
          </label>
        </div>
        <form className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }} onSubmit={saveIssueSettings}>
          <p className="field-hint">{t('issueSettingsEnabledHint')}</p>
          <Field
            label={t('issueSettingsMaxPerPr')}
            hint={t('issueSettingsMaxPerPrHint')}
            error={
              !issuesMaxValid
                ? t('issueSettingsMaxPerPrInvalid')
                : issuesError instanceof ApiError && issuesError.field === 'issues_max_per_pr'
                  ? issuesError.message
                  : undefined
            }
          >
            <TextInput
              className="mono"
              type="number"
              min={1}
              max={50}
              step={1}
              value={issuesMaxPerPrText}
              onChange={event => setIssuesMaxPerPrText(event.target.value)}
            />
          </Field>
          {Boolean(issuesError) && !(issuesError instanceof ApiError && issuesError.field === 'issues_max_per_pr') && (
            <div className="form-error" role="alert">
              {issuesError instanceof Error ? issuesError.message : t('couldNotSaveIssueSettings')}
            </div>
          )}
          <div>
            <Button type="submit" variant="primary" icon="save" disabled={issuesBusy || !issuesMaxValid || !issuesChanged}>
              {issuesBusy ? t('saving') : t('saveChanges')}
            </Button>
          </div>
        </form>
      </section>

      <section className="card">
        <div className="card-head">
          <div>
            <h2>{t('conversationProfile')}</h2>
            <p>{t('plainMentionsDedicated')}</p>
          </div>
          <Button
            variant="secondary"
            icon="arrow"
            onClick={() => {
              go(`/repositories/${encodeURIComponent(repoKey)}/conversation`);
              onToast(t('conversationProfileOpened'));
            }}
          >
            {t('editProfile')}
          </Button>
        </div>
      </section>

      <div className="two-col">
        <section className="card">
          <div className="card-head">
            <div>
              <h2>{t('overviewAccessTitle')}</h2>
              <p>{t('overviewAccessDesc')}</p>
            </div>
            <Button
              variant="secondary"
              icon="arrow"
              onClick={() => go(`/repositories/${encodeURIComponent(repoKey)}/permissions`)}
            >
              {t('openPermissions')}
            </Button>
          </div>
        </section>

        <section className="card">
          <div className="card-head">
            <div>
              <h2>{t('overviewMemoryTitle')}</h2>
              <p>{t('overviewMemoryDesc')}</p>
            </div>
            <Button
              variant="secondary"
              icon="arrow"
              onClick={() => go(`/repositories/${encodeURIComponent(repoKey)}/memory`)}
            >
              {t('openMemory')}
            </Button>
          </div>
        </section>
      </div>

      <section className="card">
        <div className="card-head">
          <div>
            <h2>{t('overviewTraceTitle')}</h2>
            <p>{t('overviewTraceDesc')}</p>
          </div>
          <Button
            variant="secondary"
            icon="trace"
            onClick={() => go(`/traces?repo=${encodeURIComponent(repository.full_name)}`)}
          >
            {t('openTraces')}
          </Button>
        </div>
      </section>
    </>
  );
}

type AssetKind = 'prompt' | 'skill';
type AssetScope = 'public' | 'repository';
type Asset = PromptAsset | SkillAsset;

function assetDotClass(kind: AssetKind, asset: Asset): string {
  if (!asset.enabled) return 'dot-off';
  if (kind === 'skill') return 'dot-sage';
  const role = (asset as PromptAsset).role;
  if (role === 'plan-mode') return 'dot-ochre';
  if (role === 'review') return 'dot-slate';
  if (role === 'repair') return 'dot-accent';
  return 'dot-plum';
}

function AssetLibrary({
  kind,
  scope,
  repo,
  repository,
  onToast,
}: {
  kind: AssetKind;
  scope: AssetScope;
  repo?: string;
  repository?: Repository;
  onToast: (message: string) => void;
}) {
  const { t, count } = useI18n();
  const [assets, setAssets] = useState<Asset[]>([]);
  const [publicAssets, setPublicAssets] = useState<Asset[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [draft, setDraft] = useState<PromptPayload | SkillPayload>();
  const [isNew, setIsNew] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>();
  const [editorMode, setEditorMode] = useState<'edit' | 'preview'>('edit');

  const load = useCallback(async () => {
    if (scope === 'repository' && !repo) return;
    setLoading(true);
    setError(undefined);
    try {
      const [items, publicItems] =
        scope === 'public'
          ? [kind === 'prompt' ? await adminApi.publicPrompts() : await adminApi.publicSkills(), []]
          : [
              kind === 'prompt' ? await adminApi.repositoryPrompts(repo!) : await adminApi.repositorySkills(repo!),
              kind === 'prompt' ? await adminApi.publicPrompts() : await adminApi.publicSkills(),
            ];
      setAssets(items);
      setPublicAssets(publicItems as Asset[]);
      setSelectedId(current => (current && items.some(item => item.id === current) ? current : items[0]?.id));
      setIsNew(false);
      setDirty(false);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [kind, scope, repo]);

  useEffect(() => {
    void load();
  }, [load]);

  const selected = assets.find(asset => asset.id === selectedId);
  const identityLocked = kind === 'prompt' && selected ? (selected as PromptAsset).identity_locked : false;

  useEffect(() => {
    if (isNew) return;
    if (!selected) {
      setDraft(undefined);
      return;
    }
    setDraft(
      kind === 'prompt'
        ? {
            slug: selected.slug,
            title: selected.title,
            role: (selected as PromptAsset).role,
            content: selected.content,
            enabled: selected.enabled,
          }
        : {
            slug: selected.slug,
            title: selected.title,
            description: (selected as SkillAsset).description,
            content: selected.content,
            enabled: selected.enabled,
          },
    );
    setDirty(false);
  }, [selected, kind, isNew]);

  useUnsavedChangesGuard(dirty);

  const title =
    kind === 'prompt'
      ? scope === 'public'
        ? t('publicPrompts')
        : t('repositoryPrompts')
      : scope === 'public'
        ? t('publicSkills')
        : t('repositorySkills');
  const kindLabel = kind === 'prompt' ? t('prompts') : t('skills');

  const selectAsset = (asset: Asset) => {
    if (dirty && !window.confirm(t('discardOpenAssetConfirm'))) return;
    setSelectedId(asset.id);
    setIsNew(false);
    setEditorMode('edit');
  };

  const newAsset = () => {
    if (dirty && !window.confirm(t('discardCreateAssetConfirm'))) return;
    setSelectedId(undefined);
    setIsNew(true);
    setDirty(true);
    setEditorMode('edit');
    setDraft(
      kind === 'prompt'
        ? { slug: '', title: '', role: null, content: t('newPromptTemplate'), enabled: true }
        : { slug: '', title: '', description: '', content: t('newSkillTemplate'), enabled: true },
    );
  };

  const change = <K extends keyof (PromptPayload & SkillPayload)>(key: K, value: (PromptPayload & SkillPayload)[K]) => {
    if (identityLocked && !isNew && (key === 'slug' || key === 'role')) return;
    setDraft(previous => (previous ? { ...previous, [key]: value } : previous));
    setDirty(true);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft) return;
    setSaving(true);
    setError(undefined);
    try {
      const saved =
        scope === 'public'
          ? isNew
            ? kind === 'prompt'
              ? await adminApi.createPublicPrompt(draft as PromptPayload)
              : await adminApi.createPublicSkill(draft as SkillPayload)
            : kind === 'prompt'
              ? await adminApi.updatePublicPrompt(selected as PromptAsset, draft as PromptPayload)
              : await adminApi.updatePublicSkill(selected as SkillAsset, draft as SkillPayload)
          : isNew
            ? kind === 'prompt'
              ? await adminApi.createRepositoryPrompt(repo!, draft as PromptPayload)
              : await adminApi.createRepositorySkill(repo!, draft as SkillPayload)
            : kind === 'prompt'
              ? await adminApi.updateRepositoryPrompt(repo!, selected as PromptAsset, draft as PromptPayload)
              : await adminApi.updateRepositorySkill(repo!, selected as SkillAsset, draft as SkillPayload);
      setAssets(previous =>
        isNew ? [...previous, saved as Asset] : previous.map(asset => (asset.id === (saved as Asset).id ? (saved as Asset) : asset)),
      );
      setSelectedId((saved as Asset).id);
      setIsNew(false);
      setDirty(false);
      onToast(kind === 'prompt' ? t('promptSaved') : t('skillSaved'));
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!selected || !window.confirm(t('deleteAssetConfirm', { title: selected.title }))) return;
    setSaving(true);
    setError(undefined);
    try {
      if (kind === 'prompt') {
        if (scope === 'public') await adminApi.deletePublicPrompt(selected as PromptAsset);
        else await adminApi.deleteRepositoryPrompt(repo!, selected as PromptAsset);
      } else if (scope === 'public') {
        await adminApi.deletePublicSkill(selected as SkillAsset);
      } else {
        await adminApi.deleteRepositorySkill(repo!, selected as SkillAsset);
      }
      const remaining = assets.filter(asset => asset.id !== selected.id);
      setAssets(remaining);
      setSelectedId(remaining[0]?.id);
      setDraft(undefined);
      setDirty(false);
      onToast(kind === 'prompt' ? t('promptDeleted') : t('skillDeleted'));
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const copy = async (source: Asset, replace: boolean) => {
    if (!repo || !repository) return;
    if (replace && !window.confirm(t('replaceRepositoryConfirm', { title: source.title }))) return;
    setSaving(true);
    setError(undefined);
    try {
      const copied =
        kind === 'prompt'
          ? await adminApi.copyPublicPrompt(repo, source.id, replace, repository.revision)
          : await adminApi.copyPublicSkill(repo, source.id, replace, repository.revision);
      setAssets(previous =>
        previous.some(asset => asset.id === copied.id)
          ? previous.map(asset => (asset.id === copied.id ? copied : asset))
          : [...previous, copied],
      );
      setSelectedId(copied.id);
      setIsNew(false);
      setDirty(false);
      onToast(replace ? t('repositoryCopyReplaced') : t('copiedToRepository'));
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <Loading label={t('loadingConfiguration')} />;
  if (error && !draft && assets.length === 0) return <ErrorState error={error} onRetry={() => void load()} />;

  return (
    <>
      {scope === 'public' && (
        <div className="page-head">
          <div>
            <h1>{title}</h1>
            <p>{kind === 'prompt' ? t('longFormPromptDescription') : t('skillDescription')}</p>
          </div>
          <button type="button" className="pill-btn pill-btn-accent" onClick={newAsset}>
            <Icon name="plus" size={15} />
            <span>{kind === 'prompt' ? t('newPrompt') : t('newSkill')}</span>
          </button>
        </div>
      )}

      {assets.length > 0 && (
        <div className="mobile-picker">
          <Select
            aria-label={kind === 'prompt' ? t('selectPrompt') : t('selectSkill')}
            value={selectedId ?? ''}
            onChange={event => {
              const found = assets.find(item => item.id === event.target.value);
              if (found) selectAsset(found);
            }}
          >
            {assets.map(asset => (
              <option key={asset.id} value={asset.id}>
                {asset.title || asset.slug} ({asset.slug})
              </option>
            ))}
          </Select>
          <Button variant="secondary" size="sm" icon="plus" onClick={newAsset}>
            {kind === 'prompt' ? t('newPrompt') : t('newSkill')}
          </Button>
        </div>
      )}

      <div className="studio-2col">
        <aside className="index-card">
          <div className="index-head">
            <span>{count(assets.length, 'asset', 'assets')}</span>
            <Button variant="ghost" size="sm" icon="plus" onClick={newAsset}>
              {kind === 'prompt' ? t('newPrompt') : t('newSkill')}
            </Button>
          </div>
          {assets.length === 0 ? (
            <p className="index-empty">{t('nothingConfigured')}</p>
          ) : (
            assets.map(asset => (
              <button
                key={asset.id}
                type="button"
                className={`index-item ${asset.id === selectedId && !isNew ? 'active' : ''}`}
                onClick={() => selectAsset(asset)}
              >
                <div className="index-item-top">
                  <span className="index-title">{asset.title || asset.slug}</span>
                  <span className={`status-dot ${assetDotClass(kind, asset)}`} />
                </div>
                <span className="index-sub mono">
                  {asset.slug || t('untitled')} · rev {asset.revision}
                </span>
              </button>
            ))
          )}

          {scope === 'repository' && publicAssets.length > 0 && (
            <>
              <div className="source-divider">{t('publicSourceAssets')}</div>
              {publicAssets.map(source => (
                <div className="source-row" key={source.id}>
                  <div className="source-row-meta">
                    <strong>{source.title || source.slug}</strong>
                    <span>{source.slug}</span>
                  </div>
                  <span className="source-actions">
                    <Button variant="ghost" size="sm" onClick={() => void copy(source, false)}>
                      {t('copy')}
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => void copy(source, true)}>
                      {t('replace')}
                    </Button>
                  </span>
                </div>
              ))}
            </>
          )}
        </aside>

        <section className="card">
          {!draft ? (
            <EmptyState
              title={kind === 'prompt' ? t('selectPrompt') : t('selectSkill')}
              body={t('selectAssetBody')}
              action={
                <Button variant="primary" icon="plus" onClick={newAsset}>
                  {kind === 'prompt' ? t('createPrompt') : t('createSkill')}
                </Button>
              }
            />
          ) : (
            <form onSubmit={save}>
              <div className="card-head">
                <div>
                  <h2>{draft.title || `${t('untitled')} ${kindLabel}`}</h2>
                  <p style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    {selected && (
                      <span className="mono">
                        {selected.slug} · rev {selected.revision}
                      </span>
                    )}
                    {selected?.source_status === 'deleted' && <StatusChip tone="ochre">{t('sourceDeleted')}</StatusChip>}
                    {identityLocked && (
                      <StatusChip tone="ochre">
                        <Icon name="lock" size={13} />
                        {t('lockedBuiltinIdentity')}
                      </StatusChip>
                    )}
                    {dirty && <StatusChip tone="accent">{t('unsavedChanges')}</StatusChip>}
                  </p>
                </div>
                <label className="switch-line">
                  <input type="checkbox" checked={draft.enabled ?? true} onChange={event => change('enabled', event.target.checked)} />
                  <span className="switch" />
                  <span>{draft.enabled ? t('availableForSelection') : t('disabledExcluded')}</span>
                </label>
              </div>

              <div className="section-block">
                <div className="form-grid">
                  <Field label={t('title')} required>
                    <TextInput value={draft.title} onChange={event => change('title', event.target.value)} maxLength={200} required />
                  </Field>
                  <Field label={t('slug')} hint={t('stableBindingName')} required>
                    <TextInput
                      className="mono"
                      value={draft.slug}
                      onChange={event => change('slug', event.target.value)}
                      pattern="[a-z][a-z0-9-]{0,63}" disabled={identityLocked} required
                    />
                  </Field>
                </div>
                {kind === 'prompt' ? (
                  <div style={{ maxWidth: 360 }}>
                    <Field label={t('engineRole')} hint={t('optionalResolverRole')}>
                      <TextInput
                        className="mono"
                        value={(draft as PromptPayload).role ?? ''}
                        onChange={event => change('role', event.target.value || null)} disabled={identityLocked}
                      />
                    </Field>
                  </div>
                ) : (
                  <Field label={t('description')}>
                    <TextInput
                      value={(draft as SkillPayload).description ?? ''}
                      onChange={event => change('description', event.target.value)}
                      maxLength={1000}
                    />
                  </Field>
                )}
              </div>

              <div className="section-block">
                <div className="section-title">
                  <div>
                    <h3>{t('markdownContent')}</h3>
                    <p>{t('markdownHint')}</p>
                  </div>
                  <div className="segmented" role="tablist">
                    <button
                      type="button"
                      className={`segmented-opt ${editorMode === 'edit' ? 'active' : ''}`}
                      onClick={() => setEditorMode('edit')}
                    >
                      {t('editSource')}
                    </button>
                    <button
                      type="button"
                      className={`segmented-opt ${editorMode === 'preview' ? 'active' : ''}`}
                      onClick={() => setEditorMode('preview')}
                    >
                      {t('renderPreview')}
                    </button>
                  </div>
                </div>
                {editorMode === 'edit' ? (
                  <textarea
                    className="markdown-editor" value={draft.content}
                    onChange={event => change('content', event.target.value)}
                    spellCheck={false}
                    required
                  />
                ) : (
                  <MarkdownPreview content={draft.content} />
                )}
                {Boolean(error) && (
                  <div className="form-error" role="alert">
                    <strong>{error instanceof ApiError && error.code === 'revision_conflict' ? t('assetChanged') : t('saveFailed')}</strong>{' '}
                    {error instanceof Error ? error.message : ''}
                    {error instanceof ApiError && error.requestId && (
                      <span className="mono"> {t('request', { id: error.requestId })}</span>
                    )}
                  </div>
                )}
              </div>

              <div className="section-block">
                <div className="editor-actions">
                  <div className="editor-actions-group">
                    <Button type="submit" variant="primary" icon="save" disabled={saving || !dirty}>
                      {saving ? t('savingChanges') : t('saveChanges')}
                    </Button>
                    {dirty && (
                      <Button
                        variant="ghost"
                        onClick={() => {
                          setDirty(false);
                          if (selected) {
                            setDraft(
                              kind === 'prompt'
                                ? {
                                    slug: selected.slug,
                                    title: selected.title,
                                    role: (selected as PromptAsset).role,
                                    content: selected.content,
                                    enabled: selected.enabled,
                                  }
                                : {
                                    slug: selected.slug,
                                    title: selected.title,
                                    description: (selected as SkillAsset).description,
                                    content: selected.content,
                                    enabled: selected.enabled,
                                  },
                            );
                          } else {
                            setDraft(undefined);
                            setIsNew(false);
                          }
                        }}
                      >
                        {t('discard')}
                      </Button>
                    )}
                  </div>
                  {selected && !identityLocked && (
                    <Button variant="danger" icon="trash" disabled={saving} onClick={() => void remove()}>
                      {t('delete')}
                    </Button>
                  )}
                </div>
              </div>
            </form>
          )}
        </section>
      </div>
    </>
  );
}

function providerDotTone(type: Provider['type']): string {
  switch (type) {
    case 'deepseek':
      return 'dot-slate';
    case 'zhipu':
      return 'dot-accent';
    case 'openrouter':
      return 'dot-plum';
    case 'kimi':
      return 'dot-ochre';
    case 'qwen':
      return 'dot-sage';
    default:
      return 'dot-sage';
  }
}

function providerFlowTone(type: Provider['type'] | undefined): string {
  switch (type) {
    case 'deepseek':
      return 'slate';
    case 'zhipu':
      return 'accent';
    case 'openrouter':
      return 'plum';
    case 'kimi':
      return 'ochre';
    case 'qwen':
      return 'sage';
    default:
      return 'sand';
  }
}

function parseEmbeddingPayload(
  enabled: boolean | undefined,
  model: string | null | undefined,
  dimText: string,
  baseUrl: string | null | undefined,
  invalidMsg: string,
): {
  embedding_enabled: boolean;
  embedding_model: string | null;
  embedding_dimension: number | null;
  embedding_base_url: string | null;
} {
  const trimmedDim = dimText.trim();
  let embedding_dimension: number | null = null;
  if (trimmedDim !== '') {
    const parsed = Number(trimmedDim);
    if (!Number.isInteger(parsed) || parsed !== 1536) {
      throw new Error(invalidMsg);
    }
    embedding_dimension = parsed;
  }
  return {
    embedding_enabled: Boolean(enabled),
    embedding_model: model?.trim() || null,
    embedding_dimension,
    embedding_base_url: baseUrl?.trim() || null,
  };
}

function ProviderEmbeddingFields({
  enabled,
  model,
  dimensionText,
  baseUrl,
  onChangeEnabled,
  onChangeModel,
  onChangeDimensionText,
  onChangeBaseUrl,
}: {
  enabled: boolean;
  model: string;
  dimensionText: string;
  baseUrl: string;
  onChangeEnabled: (next: boolean) => void;
  onChangeModel: (next: string) => void;
  onChangeDimensionText: (next: string) => void;
  onChangeBaseUrl: (next: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="embedding-config-box">
      <div className="section-title">
        <div>
          <h3>{t('embeddingHeading')}</h3>
          <p>{t('embeddingDescription')}</p>
        </div>
        <label className="switch-line">
          <input type="checkbox" checked={enabled} onChange={event => onChangeEnabled(event.target.checked)} />
          <span className="switch" />
          <span>{enabled ? t('enabledShort') : t('disabledShort')}</span>
        </label>
      </div>
      <p className="field-hint">{t('embeddingEnabledDesc')}</p>
      <div className="form-grid">
        <Field label={t('embeddingModel')} hint={t('embeddingModelHint')}>
          <TextInput
            className="mono"
            value={model}
            onChange={event => onChangeModel(event.target.value)}
            placeholder="text-embedding-3-small"
          />
        </Field>
        <Field label={t('embeddingDimension')} hint={t('embeddingDimensionHint')}>
          <TextInput
            className="mono"
            type="number"
            min={1}
            step={1}
            value={dimensionText}
            onChange={event => onChangeDimensionText(event.target.value)}
            placeholder="1536"
          />
        </Field>
      </div>
      <Field label={t('embeddingBaseUrl')} hint={t('embeddingBaseUrlHint')}>
        <TextInput
          className="mono"
          type="url"
          value={baseUrl}
          onChange={event => onChangeBaseUrl(event.target.value)}
          placeholder="https://api.example.com/v1"
        />
      </Field>
    </div>
  );
}

function ModelsPage({ onToast }: { onToast: (message: string) => void }) {
  const { t, count } = useI18n();
  const [providers, setProviders] = useState<Provider[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [creatingNew, setCreatingNew] = useState(false);
  const [draft, setDraft] = useState<ProviderPayload>();
  const [draftDimText, setDraftDimText] = useState('');
  const [credential, setCredential] = useState('');
  const [newModel, setNewModel] = useState<ModelPayload>({ model_identifier: '', display_name: '', enabled: true });
  const [editingModels, setEditingModels] = useState<Record<string, ModelPayload>>({});
  const [newProvider, setNewProvider] = useState<ProviderPayload>({
    type: 'zhipu',
    display_name: '',
    base_url: '',
    embedding_enabled: false,
    embedding_model: null,
    embedding_dimension: null,
    embedding_base_url: null,
    enabled: true,
  });
  const [newDimText, setNewDimText] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const items = await adminApi.providers();
      setProviders(items);
      setSelectedId(current => (current && items.some(item => item.id === current) ? current : items[0]?.id));
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const provider = creatingNew ? undefined : providers.find(item => item.id === selectedId);

  useEffect(() => {
    if (!provider) {
      setDraft(undefined);
      setDraftDimText('');
      return;
    }
    setDraft({
      type: provider.type,
      display_name: provider.display_name,
      base_url: provider.base_url,
      embedding_enabled: Boolean(provider.embedding_enabled),
      embedding_model: provider.embedding_model ?? null,
      embedding_dimension: provider.embedding_dimension ?? null,
      embedding_base_url: provider.embedding_base_url ?? null,
      enabled: provider.enabled,
    });
    setDraftDimText(provider.embedding_dimension != null ? String(provider.embedding_dimension) : '');
    setCredential('');
    setEditingModels(
      Object.fromEntries(
        (provider.models ?? []).map(model => [
          model.id,
          { model_identifier: model.model_identifier, display_name: model.display_name, enabled: model.enabled },
        ]),
      ),
    );
  }, [provider]);

  const saveProvider = async (event: FormEvent) => {
    event.preventDefault();
    if (!provider || !draft) return;
    let embeddingPayload: ReturnType<typeof parseEmbeddingPayload>;
    try {
      embeddingPayload = parseEmbeddingPayload(
        draft.embedding_enabled,
        draft.embedding_model,
        draftDimText,
        draft.embedding_base_url,
        t('embeddingDimensionInvalid'),
      );
    } catch (err) {
      setError(err);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const saved = await adminApi.updateProvider(provider, { ...draft, ...embeddingPayload });
      setProviders(previous => previous.map(item => (item.id === saved.id ? { ...item, ...saved, models: item.models } : item)));
      onToast(t('providerSettingsSaved'));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const createProvider = async (event: FormEvent) => {
    event.preventDefault();
    let embeddingPayload: ReturnType<typeof parseEmbeddingPayload>;
    try {
      embeddingPayload = parseEmbeddingPayload(
        newProvider.embedding_enabled,
        newProvider.embedding_model,
        newDimText,
        newProvider.embedding_base_url,
        t('embeddingDimensionInvalid'),
      );
    } catch (err) {
      setError(err);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const saved = await adminApi.createProvider({ ...newProvider, ...embeddingPayload });
      setProviders(previous => [...previous, saved]);
      setSelectedId(saved.id);
      setCreatingNew(false);
      setNewProvider({
        type: 'zhipu',
        display_name: '',
        base_url: '',
        embedding_enabled: false,
        embedding_model: null,
        embedding_dimension: null,
        embedding_base_url: null,
        enabled: true,
      });
      setNewDimText('');
      onToast(t('providerAdded'));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const setProviderCredential = async () => {
    if (!provider || !credential) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await adminApi.setCredential(provider, credential);
      setProviders(previous =>
        previous.map(item =>
          item.id === provider.id
            ? { ...item, credential_configured: result.configured, credential_ref: result.credential_ref, revision: item.revision + 1 }
            : item,
        ),
      );
      setCredential('');
      onToast(t('credentialReplaced'));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const clearProviderCredential = async () => {
    if (!provider || !provider.credential_configured || !window.confirm(t('removeProviderCredentialConfirm'))) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await adminApi.clearCredential(provider);
      setProviders(previous =>
        previous.map(item =>
          item.id === provider.id
            ? { ...item, credential_configured: result.configured, credential_ref: result.credential_ref, revision: item.revision + 1 }
            : item,
        ),
      );
      onToast(t('credentialRemoved'));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const addModel = async (event: FormEvent) => {
    event.preventDefault();
    if (!provider || !newModel.model_identifier.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      const model = await adminApi.createModel(provider, newModel);
      setProviders(previous =>
        previous.map(item => (item.id === provider.id ? { ...item, models: [...(item.models ?? []), model] } : item)),
      );
      setNewModel({ model_identifier: '', display_name: '', enabled: true });
      onToast(t('modelAdded'));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const saveModel = async (model: Model) => {
    if (!provider) return;
    setBusy(true);
    setError(undefined);
    try {
      const saved = await adminApi.updateModel(model, editingModels[model.id]);
      setProviders(previous =>
        previous.map(item =>
          item.id === provider.id
            ? { ...item, models: (item.models ?? []).map(candidate => (candidate.id === model.id ? saved : candidate)) }
            : item,
        ),
      );
      onToast(t('modelSaved'));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const deleteModel = async (model: Model) => {
    if (!window.confirm(t('deleteModelConfirm', { name: model.display_name || model.model_identifier }))) return;
    setBusy(true);
    setError(undefined);
    try {
      await adminApi.deleteModel(model);
      setProviders(previous =>
        previous.map(item =>
          item.id === provider?.id ? { ...item, models: (item.models ?? []).filter(candidate => candidate.id !== model.id) } : item,
        ),
      );
      onToast(t('modelDeleted'));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <Loading label={t('loadingModelProviders')} />;
  if (error && providers.length === 0 && !creatingNew) return <ErrorState error={error} onRetry={() => void load()} />;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>{t('providersAndModels')}</h1>
          <p>{t('providerDescription')}</p>
        </div>
        <button
          type="button"
          className="pill-btn pill-btn-accent"
          onClick={() => {
            setCreatingNew(true);
            setError(undefined);
          }}
        >
          <Icon name="plus" size={15} />
          <span>{t('addProvider')}</span>
        </button>
      </div>

      {providers.length > 0 && (
        <div className="mobile-picker">
          <Select
            aria-label={t('selectProvider')}
            value={creatingNew ? '' : (selectedId ?? '')}
            onChange={event => {
              setCreatingNew(false);
              setSelectedId(event.target.value);
            }}
          >
            {providers.map(item => (
              <option key={item.id} value={item.id}>
                {item.display_name} ({item.models?.length ?? 0})
              </option>
            ))}
          </Select>
        </div>
      )}

      <div className="studio-2col">
        <aside className="index-card">
          <div className="index-head">
            <span>{count(providers.length, 'provider', 'providers')}</span>
          </div>
          {providers.length === 0 ? (
            <p className="index-empty">{t('noProvidersConfigured')}</p>
          ) : (
            providers.map(item => (
              <button
                key={item.id}
                type="button"
                className={`index-item ${!creatingNew && item.id === selectedId ? 'active' : ''}`}
                onClick={() => {
                  setCreatingNew(false);
                  setSelectedId(item.id);
                  setError(undefined);
                }}
              >
                <div className="index-item-top">
                  <span className="index-title">{item.display_name}</span>
                  <span
                    className={`status-dot ${
                      item.enabled && item.credential_configured ? providerDotTone(item.type) : 'dot-off'
                    }`}
                  />
                </div>
                <span className="index-sub">
                  {count(item.models?.length ?? 0, 'model', 'modelsPlural')} ·{' '}
                  {item.credential_configured ? t('credentialConfigured') : t('credentialMissing')}
                  {item.embedding_enabled ? ` · ${t('embeddingConfiguredShort')}` : ''}
                </span>
              </button>
            ))
          )}
        </aside>

        <section className="card">
          {creatingNew ? (
            <form onSubmit={createProvider}>
              <div className="card-head">
                <div>
                  <h2>{t('addProvider')}</h2>
                  <p>{t('onlyHttpUrl')}</p>
                </div>
                {providers.length > 0 && (
                  <Button variant="ghost" size="sm" onClick={() => setCreatingNew(false)}>
                    {t('cancel')}
                  </Button>
                )}
              </div>
              <div className="section-block">
                <div className="form-grid">
                  <Field label={t('type')} required>
                    <Select
                      value={newProvider.type}
                      onChange={event =>
                        setNewProvider(previous => ({ ...previous, type: event.target.value as ProviderPayload['type'] }))
                      }
                    >
                      <option value="zhipu">Zhipu</option>
                      <option value="deepseek">DeepSeek</option>
                      <option value="openrouter">OpenRouter</option>
                      <option value="kimi">Kimi</option>
                      <option value="qwen">Qwen</option>
                    </Select>
                  </Field>
                  <Field label={t('displayName')} required>
                    <TextInput
                      value={newProvider.display_name}
                      onChange={event => setNewProvider(previous => ({ ...previous, display_name: event.target.value }))}
                      required
                    />
                  </Field>
                </div>
                <Field label={t('baseUrl')} hint={t('onlyHttpUrl')} required>
                  <TextInput
                    className="mono"
                    type="url"
                    value={newProvider.base_url}
                    onChange={event => setNewProvider(previous => ({ ...previous, base_url: event.target.value }))}
                    placeholder="https://api.example.com/v1"
                    required
                  />
                </Field>
                <ProviderEmbeddingFields
                  enabled={Boolean(newProvider.embedding_enabled)}
                  model={newProvider.embedding_model ?? ''}
                  dimensionText={newDimText}
                  baseUrl={newProvider.embedding_base_url ?? ''}
                  onChangeEnabled={next => setNewProvider(previous => ({ ...previous, embedding_enabled: next }))}
                  onChangeModel={next => setNewProvider(previous => ({ ...previous, embedding_model: next }))}
                  onChangeDimensionText={setNewDimText}
                  onChangeBaseUrl={next => setNewProvider(previous => ({ ...previous, embedding_base_url: next }))}
                />
                {Boolean(error) && (
                  <div className="form-error" role="alert">
                    {error instanceof Error ? error.message : t('changeCouldNotBeSaved')}
                  </div>
                )}
                <div>
                  <Button type="submit" variant="primary" icon="plus" disabled={busy || !newProvider.display_name || !newProvider.base_url}>
                    {t('addProviderButton')}
                  </Button>
                </div>
              </div>
            </form>
          ) : provider && draft ? (
            <>
              <div className="card-head">
                <div>
                  <h2>{provider.display_name}</h2>
                  <p style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    <span className="mono">
                      {provider.type} · rev {provider.revision}
                    </span>
                    <StatusChip tone={provider.credential_configured ? 'sage' : 'ochre'} dot>
                      {provider.credential_configured ? t('credentialConfigured') : t('credentialMissing')}
                    </StatusChip>
                  </p>
                </div>
                <label className="switch-line">
                  <input
                    type="checkbox"
                    checked={draft.enabled ?? true}
                    onChange={event => setDraft({ ...draft, enabled: event.target.checked })}
                  />
                  <span className="switch" />
                  <span>{draft.enabled ? t('providerCanBeSelected') : t('providerDisabled')}</span>
                </label>
              </div>

              <form className="section-block" onSubmit={saveProvider}>
                <div className="form-grid">
                  <Field label={t('displayName')} required>
                    <TextInput
                      value={draft.display_name}
                      onChange={event => setDraft({ ...draft, display_name: event.target.value })}
                      required
                    />
                  </Field>
                  <Field label={t('baseUrl')} hint={t('onlyHttpUrl')} required>
                    <TextInput
                      className="mono"
                      type="url"
                      value={draft.base_url}
                      onChange={event => setDraft({ ...draft, base_url: event.target.value })}
                      required
                    />
                  </Field>
                </div>
                <ProviderEmbeddingFields
                  enabled={Boolean(draft.embedding_enabled)}
                  model={draft.embedding_model ?? ''}
                  dimensionText={draftDimText}
                  baseUrl={draft.embedding_base_url ?? ''}
                  onChangeEnabled={next => setDraft({ ...draft, embedding_enabled: next })}
                  onChangeModel={next => setDraft({ ...draft, embedding_model: next })}
                  onChangeDimensionText={setDraftDimText}
                  onChangeBaseUrl={next => setDraft({ ...draft, embedding_base_url: next })}
                />
                <div>
                  <Button type="submit" variant="primary" icon="save" disabled={busy}>
                    {busy ? t('saving') : t('saveProvider')}
                  </Button>
                </div>
              </form>

              <div className="section-block">
                <div className="section-title">
                  <div>
                    <h3>{t('credential')}</h3>
                    <p>{t('credentialServerOnly')}</p>
                  </div>
                </div>
                <div className="credential-row">
                  <TextInput
                    type="password"
                    value={credential}
                    onChange={event => setCredential(event.target.value)}
                    placeholder={t('replacementCredential')}
                    autoComplete="new-password"
                    aria-label={t('replacementProviderCredential')}
                  />
                  <Button variant="secondary" onClick={() => void setProviderCredential()} disabled={busy || !credential}>
                    {t('replaceCredential')}
                  </Button>
                  {provider.credential_configured && (
                    <Button variant="danger" onClick={() => void clearProviderCredential()} disabled={busy}>
                      {t('removeCredential')}
                    </Button>
                  )}
                </div>
              </div>

              <div className="section-block">
                <div className="section-title">
                  <div>
                    <h3>{t('modelsHeading')}</h3>
                    <p>{t('modelsBody', { provider: provider.display_name })}</p>
                  </div>
                  <StatusChip tone="slate">
                    {provider.models?.length ?? 0} {t('configured')}
                  </StatusChip>
                </div>

                <div className="card" style={{ boxShadow: 'none' }}>
                  {(provider.models ?? []).length > 0 && (
                    <div className="table-wrap">
                      <table className="data-table" aria-label={`${provider.display_name} ${t('modelsHeading')}`}>
                        <thead>
                          <tr>
                            <th>{t('identifier')}</th>
                            <th>{t('displayName')}</th>
                            <th>{t('status')}</th>
                            <th style={{ textAlign: 'right' }}>{t('actions')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(provider.models ?? []).map(model => (
                            <tr key={model.id}>
                              <td>
                                <TextInput
                                  className="mono model-input"
                                  aria-label={`${model.model_identifier} ${t('identifier')}`}
                                  value={editingModels[model.id]?.model_identifier ?? model.model_identifier}
                                  onChange={event =>
                                    setEditingModels(previous => ({
                                      ...previous,
                                      [model.id]: { ...previous[model.id], model_identifier: event.target.value },
                                    }))
                                  }
                                />
                              </td>
                              <td>
                                <TextInput
                                  className="model-input"
                                  aria-label={`${model.model_identifier} ${t('displayName')}`}
                                  value={editingModels[model.id]?.display_name ?? model.display_name}
                                  onChange={event =>
                                    setEditingModels(previous => ({
                                      ...previous,
                                      [model.id]: { ...previous[model.id], display_name: event.target.value },
                                    }))
                                  }
                                />
                              </td>
                              <td>
                                <label className="switch-line">
                                  <input
                                    type="checkbox"
                                    checked={editingModels[model.id]?.enabled ?? model.enabled}
                                    onChange={event =>
                                      setEditingModels(previous => ({
                                        ...previous,
                                        [model.id]: { ...previous[model.id], enabled: event.target.checked },
                                      }))
                                    }
                                  />
                                  <span className="switch" />
                                  <span>{editingModels[model.id]?.enabled ?? model.enabled ? t('enabledShort') : t('disabledShort')}</span>
                                </label>
                              </td>
                              <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                                <Button variant="ghost" size="sm" icon="save" onClick={() => void saveModel(model)}>
                                  {t('saveChanges')}
                                </Button>
                                <Button variant="ghost" size="sm" icon="trash" onClick={() => void deleteModel(model)}>
                                  {t('delete')}
                                </Button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  <form className="add-model-form" onSubmit={addModel}>
                    <TextInput
                      className="mono"
                      style={{ flex: 1.2, minWidth: 170 }}
                      aria-label={t('newModelIdentifier')}
                      placeholder={t('modelIdentifier')}
                      value={newModel.model_identifier}
                      onChange={event => setNewModel(previous => ({ ...previous, model_identifier: event.target.value }))}
                      required
                    />
                    <TextInput
                      style={{ flex: 1, minWidth: 150 }}
                      aria-label={t('newModelDisplayName')}
                      placeholder={`${t('displayName')} (${t('optional')})`}
                      value={newModel.display_name}
                      onChange={event => setNewModel(previous => ({ ...previous, display_name: event.target.value }))}
                    />
                    <Button type="submit" variant="secondary" icon="plus" disabled={busy || !newModel.model_identifier.trim()}>
                      {t('addModel')}
                    </Button>
                  </form>
                </div>

                {Boolean(error) && (
                  <div className="form-error" role="alert">
                    {error instanceof ApiError && error.code === 'revision_conflict'
                      ? t('configurationChanged')
                      : error instanceof Error
                        ? error.message
                        : t('changeCouldNotBeSaved')}
                  </div>
                )}
              </div>
            </>
          ) : (
            <EmptyState
              title={t('selectProvider')}
              body={t('providerEditBody')}
              action={
                <Button variant="primary" icon="plus" onClick={() => setCreatingNew(true)}>
                  {t('addProvider')}
                </Button>
              }
            />
          )}
        </section>
      </div>
    </>
  );
}

const executionKeys: Record<ExecutionType, MessageKey> = {
  custom: 'customCommand',
  review: 'review',
  repair: 'repair',
  ci: 'ciRepair',
  conflict: 'conflict',
};
const permissionKeys: Record<Permission, MessageKey> = {
  read_only: 'readOnly',
  read_write: 'readWrite',
  read_write_approval: 'readWriteApproval',
};

function modelOptions(providers: Provider[]) {
  return providers
    .map(provider => ({ provider, models: (provider.models ?? []).filter(model => model.enabled) }))
    .filter(group => group.models.length > 0);
}

function findProviderModel(providers: Provider[], modelId: string): { provider?: Provider; model?: Model } {
  for (const provider of providers) {
    const model = (provider.models ?? []).find(item => item.id === modelId);
    if (model) return { provider, model };
  }
  return {};
}

function commandPayload(command: Command): CommandPayload {
  return {
    slash_name: command.slash_name,
    display_name: command.display_name,
    description: command.description,
    execution_type: command.execution_type,
    permission: command.permission,
    provider_model_id: command.provider_model_id,
    enabled: command.enabled,
    prompt_bindings: command.prompt_bindings.map(binding => ({ ...binding })),
    skill_bindings: command.skill_bindings.map(binding => ({ ...binding })),
  };
}

function ModelSelect({ providers, value, onChange }: { providers: Provider[]; value: string; onChange: (value: string) => void }) {
  const { t } = useI18n();
  const groups = modelOptions(providers);
  return (
    <Select value={value} onChange={event => onChange(event.target.value)} required>
      <option value="">{t('selectModel')}</option>
      {groups.map(group => (
        <optgroup key={group.provider.id} label={group.provider.display_name}>
          {group.models.map(model => (
            <option key={model.id} value={model.id}>
              {model.display_name || model.model_identifier} · {group.provider.display_name}
            </option>
          ))}
        </optgroup>
      ))}
    </Select>
  );
}

function OrderedBindings({
  kind,
  bindings,
  assets,
  onChange,
}: {
  kind: AssetKind;
  bindings: PromptBinding[] | SkillBinding[];
  assets: Asset[];
  onChange: (bindings: PromptBinding[] | SkillBinding[]) => void;
}) {
  const { t } = useI18n();
  const move = (index: number, direction: -1 | 1) => {
    const next = [...bindings];
    const target = index + direction;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next.map((binding, position) => ({ ...binding, position: position + 1 })));
  };
  const remove = (index: number) =>
    onChange(bindings.filter((_, candidate) => candidate !== index).map((binding, position) => ({ ...binding, position: position + 1 })));
  const add = (event: React.ChangeEvent<HTMLSelectElement>) => {
    const asset = assets.find(item => item.id === event.target.value);
    if (!asset) return;
    if (bindings.some(binding => binding.asset_id === asset.id)) {
      event.target.value = '';
      return;
    }
    const binding =
      kind === 'prompt'
        ? { asset_id: asset.id, position: bindings.length + 1, enabled: true, binding_kind: 'main' as BindingKind }
        : { asset_id: asset.id, position: bindings.length + 1, enabled: true };
    onChange([...bindings, binding]);
    event.target.value = '';
  };

  return (
    <div className="stack-list">
      {bindings.length === 0 && (
        <p className="binding-empty">{kind === 'prompt' ? t('noPromptsSelected') : t('noSkillsSelected')}</p>
      )}
      {bindings.map((binding, index) => {
        const asset = assets.find(item => item.id === binding.asset_id);
        const rowClass =
          kind === 'skill'
            ? 'stack-row skill-row'
            : `stack-row kind-${(binding as PromptBinding).binding_kind}`;
        return (
          <div className={rowClass} key={`${binding.asset_id}-${index}`}>
            <span className="stack-num">{index + 1}</span>
            <span className="stack-info">
              <strong>{asset?.title ?? t('missingAsset')}</strong>
              <span>{asset?.slug ?? binding.asset_id}</span>
            </span>
            {kind === 'prompt' && (
              <Select
                className="stack-select"
                aria-label={t('promptBindingKind')}
                value={(binding as PromptBinding).binding_kind}
                onChange={event =>
                  onChange(
                    bindings.map((candidate, candidateIndex) =>
                      candidateIndex === index ? { ...candidate, binding_kind: event.target.value as BindingKind } : candidate,
                    ) as never,
                  )
                }
              >
                <option value="main">{t('main')}</option>
                <option value="common">{t('common')}</option>
                <option value="auxiliary">{t('auxiliary')}</option>
              </Select>
            )}
            <label className="switch-line">
              <input
                type="checkbox"
                checked={binding.enabled}
                onChange={event =>
                  onChange(
                    bindings.map((candidate, candidateIndex) =>
                      candidateIndex === index ? { ...candidate, enabled: event.target.checked } : candidate,
                    ) as never,
                  )
                }
              />
              <span className="switch" />
              <span>{binding.enabled ? t('enabledShort') : t('disabledShort')}</span>
            </label>
            <span className="stack-actions">
              <button
                type="button"
                className="icon-btn"
                onClick={() => move(index, -1)}
                disabled={index === 0}
                aria-label={t('up')}
              >
                <Icon name="up" size={14} />
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={() => move(index, 1)}
                disabled={index === bindings.length - 1}
                aria-label={t('down')}
              >
                <Icon name="down" size={14} />
              </button>
              <button type="button" className="icon-btn danger" onClick={() => remove(index)} aria-label={t('delete')}>
                <Icon name="trash" size={14} />
              </button>
            </span>
          </div>
        );
      })}
      <div className="stack-add">
        <Select aria-label={kind === 'prompt' ? t('addPrompt') : t('addSkill')} defaultValue="" onChange={add}>
          <option value="">{kind === 'prompt' ? t('addPrompt') : t('addSkill')}</option>
          {assets
            .filter(asset => !bindings.some(binding => binding.asset_id === asset.id))
            .map(asset => (
              <option key={asset.id} value={asset.id}>
                {asset.title || asset.slug} ({asset.slug})
              </option>
            ))}
        </Select>
      </div>
    </div>
  );
}

function CommandStudio({ repo, onToast }: { repo: string; onToast: (message: string) => void }) {
  const { t, count } = useI18n();
  const [commands, setCommands] = useState<Command[]>([]);
  const [prompts, setPrompts] = useState<PromptAsset[]>([]);
  const [publicPrompts, setPublicPrompts] = useState<PromptAsset[]>([]);
  const [skills, setSkills] = useState<SkillAsset[]>([]);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [selectedCommand, setSelectedCommand] = useState<Command>();
  const [draft, setDraft] = useState<CommandPayload>();
  const [isNew, setIsNew] = useState(false);
  const [effective, setEffective] = useState<EffectiveConfiguration>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>();
  const [dirty, setDirty] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const [nextCommands, nextPrompts, nextSkills, nextProviders, nextPublicPrompts] = await Promise.all([
        adminApi.commands(repo),
        adminApi.repositoryPrompts(repo),
        adminApi.repositorySkills(repo),
        adminApi.providers(),
        adminApi.publicPrompts(),
      ]);
      setCommands(nextCommands);
      setPrompts(nextPrompts);
      setSkills(nextSkills);
      setProviders(nextProviders);
      setPublicPrompts(nextPublicPrompts);
      setSelectedId(current => (current && nextCommands.some(item => item.id === current) ? current : nextCommands[0]?.id));
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [repo]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const command = commands.find(candidate => candidate.id === selectedId);
    setSelectedCommand(command);
    if (command && !isNew) {
      setDraft(commandPayload(command));
      setEffective(undefined);
      setDirty(false);
    }
  }, [commands, selectedId, isNew]);

  useUnsavedChangesGuard(dirty);

  const newCommand = () => {
    if (dirty && !window.confirm(t('discardCreateCommandConfirm'))) return;
    const firstModel = modelOptions(providers)[0]?.models[0]?.id ?? '';
    setSelectedId(undefined);
    setSelectedCommand(undefined);
    setIsNew(true);
    setEffective(undefined);
    setDirty(true);
    setDraft({
      slash_name: '',
      display_name: '',
      description: '',
      execution_type: 'custom',
      permission: 'read_only',
      provider_model_id: firstModel,
      enabled: true,
      prompt_bindings: [],
      skill_bindings: [],
    });
  };

  const update = <K extends keyof CommandPayload>(key: K, value: CommandPayload[K]) => {
    setDraft(previous => (previous ? { ...previous, [key]: value } : previous));
    setDirty(true);
  };

  const validate = () => {
    if (!draft) return t('createCommandFirst');
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(draft.slash_name)) return t('commandNameValidation');
    if (!draft.provider_model_id) return t('chooseModelForCommand');
    if (draft.enabled && !draft.prompt_bindings.some(binding => binding.enabled && binding.binding_kind === 'main')) {
      return t('customMainPromptRequired');
    }
    return undefined;
  };

  const hasPlanMode =
    draft?.prompt_bindings.some(
      binding =>
        binding.enabled &&
        binding.binding_kind === 'auxiliary' &&
        prompts.find(asset => asset.id === binding.asset_id)?.role === 'plan-mode',
    ) ?? false;

  const addPlanMode = async () => {
    if (!draft || hasPlanMode) return;
    setSaving(true);
    setError(undefined);
    try {
      let asset = prompts.find(candidate => candidate.role === 'plan-mode' && candidate.enabled);
      if (!asset) {
        const source = publicPrompts.find(candidate => candidate.role === 'plan-mode');
        if (!source) {
          setError(new Error(t('planModeUnavailable')));
          return;
        }
        asset = await adminApi.copyPublicPrompt(repo, source.id);
        setPrompts(previous => (previous.some(candidate => candidate.id === asset!.id) ? previous : [...previous, asset!]));
      }
      update('prompt_bindings', [
        ...draft.prompt_bindings,
        { asset_id: asset.id, position: draft.prompt_bindings.length + 1, enabled: true, binding_kind: 'auxiliary' },
      ]);
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const validation = validate();
    if (validation) {
      setError(new Error(validation));
      return;
    }
    if (!draft) return;
    setSaving(true);
    setError(undefined);
    try {
      const saved = isNew ? await adminApi.createCommand(repo, draft) : await adminApi.updateCommand(repo, selectedCommand!, draft);
      setCommands(previous =>
        isNew ? [...previous, saved] : previous.map(command => (command.id === saved.id ? saved : command)),
      );
      setSelectedId(saved.id);
      setIsNew(false);
      setDirty(false);
      onToast(t('commandSaved'));
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!selectedCommand || !window.confirm(t('deleteCommandConfirm', { name: selectedCommand.slash_name }))) return;
    setSaving(true);
    setError(undefined);
    try {
      await adminApi.deleteCommand(repo, selectedCommand);
      const remaining = commands.filter(command => command.id !== selectedCommand.id);
      setCommands(remaining);
      setSelectedId(remaining[0]?.id);
      setDraft(undefined);
      onToast(t('commandDeleted'));
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const preview = async () => {
    if (!selectedCommand) return;
    setError(undefined);
    try {
      setEffective(await adminApi.effectiveCommand(repo, selectedCommand));
    } catch (err) {
      setError(err);
    }
  };

  if (loading) return <Loading label={t('loadingCommandStudio')} />;
  if (error && !draft && commands.length === 0) return <ErrorState error={error} onRetry={() => void load()} />;

  // Live composition metrics for the topology strip and right inspector
  const activePrompts = (draft?.prompt_bindings ?? []).filter(binding => binding.enabled);
  const activeSkills = (draft?.skill_bindings ?? []).filter(binding => binding.enabled);
  let mainBytes = 0;
  let commonBytes = 0;
  let auxBytes = 0;
  let skillBytes = 0;
  const traceItems: Array<{ kind: 'Prompt' | 'Skill'; bkind: string; slug: string; rev: number }> = [];

  for (const binding of activePrompts) {
    const asset = prompts.find(item => item.id === binding.asset_id);
    if (!asset) continue;
    const size = byteLength(asset.content);
    if (binding.binding_kind === 'main') mainBytes += size;
    else if (binding.binding_kind === 'common') commonBytes += size;
    else auxBytes += size;
    traceItems.push({ kind: 'Prompt', bkind: binding.binding_kind, slug: asset.slug, rev: asset.revision });
  }
  for (const binding of activeSkills) {
    const asset = skills.find(item => item.id === binding.asset_id);
    if (!asset) continue;
    skillBytes += byteLength(asset.content);
    traceItems.push({ kind: 'Skill', bkind: 'skill', slug: asset.slug, rev: asset.revision });
  }

  const totalBytes = mainBytes + commonBytes + auxBytes + skillBytes;
  const pct = (value: number) => (totalBytes > 0 ? Math.round((value / totalBytes) * 100) : 0);
  const { provider: boundProvider, model: boundModel } = draft ? findProviderModel(providers, draft.provider_model_id) : {};
  const permTone =
    draft?.permission === 'read_only' ? 'slate' : draft?.permission === 'read_write' ? 'plum' : 'ochre';

  return (
    <>
      {draft && (
        <section className="flow-stage" aria-label={t('executionTopology')}>
          <div className="flow-stage-head">
            <span className="flow-stage-title">{t('executionTopology')}</span>
            {effective && (
              <span className="mono" style={{ color: 'var(--accent-ink)' }}>
                snapshot · {effective.snapshot_sha256.slice(0, 12)}
              </span>
            )}
          </div>
          <div className="flow-track">
            <div className="flow-node tone-accent active-ring">
              <span className="flow-node-title mono">/{draft.slash_name || 'command'}</span>
              <span className="flow-node-sub">{draft.display_name || t('unnamedCommand')}</span>
              <div className="flow-node-foot">
                <span>{draft.enabled ? t('enabled') : t('disabled')}</span>
                {selectedCommand && <span className="mono">rev {selectedCommand.revision}</span>}
              </div>
            </div>
            <span className="flow-connector" />
            <div className="flow-node tone-slate">
              <span className="flow-node-title">{t('promptAssembly')}</span>
              <span className="flow-node-sub">
                {activePrompts.length} / {draft.prompt_bindings.length}
              </span>
              <div className="flow-node-foot">
                <span>{t(executionKeys[draft.execution_type])}</span>
                <span className="mono">{((mainBytes + commonBytes + auxBytes) / 1000).toFixed(1)} KB</span>
              </div>
            </div>
            <span className="flow-connector" />
            <div className="flow-node tone-sage">
              <span className="flow-node-title">{t('skillGuidance')}</span>
              <span className="flow-node-sub">
                {activeSkills.length} / {draft.skill_bindings.length}
              </span>
              <div className="flow-node-foot">
                <span>Markdown</span>
                <span className="mono">{(skillBytes / 1000).toFixed(1)} KB</span>
              </div>
            </div>
            <span className="flow-connector" />
            <div className={`flow-node tone-${permTone}`}>
              <span className="flow-node-title">{t('harnessBoundary')}</span>
              <span className="flow-node-sub">{t(permissionKeys[draft.permission])}</span>
              <div className="flow-node-foot">
                <span>
                  {draft.permission === 'read_write_approval'
                    ? hasPlanMode
                      ? t('planBound')
                      : t('planPending')
                    : t('enforced')}
                </span>
              </div>
            </div>
            <span className="flow-connector" />
            <div className={`flow-node tone-${providerFlowTone(boundProvider?.type)}`}>
              <span className="flow-node-title">{boundProvider?.display_name ?? t('selectModel')}</span>
              <span className="flow-node-sub mono">{boundModel?.model_identifier ?? '—'}</span>
              <div className="flow-node-foot">
                <span>{draft.execution_type === 'review' ? 'JSON' : 'Markdown'}</span>
              </div>
            </div>
          </div>
        </section>
      )}

      {commands.length > 0 && (
        <div className="mobile-picker">
          <Select
            aria-label={t('selectCommand')}
            value={isNew ? '' : (selectedId ?? '')}
            onChange={event => {
              if (dirty && !window.confirm(t('discardChangesConfirm'))) return;
              setIsNew(false);
              setSelectedId(event.target.value);
            }}
          >
            {commands.map(command => (
              <option key={command.id} value={command.id}>
                /{command.slash_name} · {command.display_name}
              </option>
            ))}
          </Select>
          <Button variant="primary" size="sm" icon="plus" onClick={newCommand}>
            {t('newCommand')}
          </Button>
        </div>
      )}

      <div className="studio-3col">
        <aside className="index-card">
          <div className="index-head">
            <span>{count(commands.length, 'command', 'commandPlural')}</span>
            <Button variant="ghost" size="sm" icon="plus" onClick={newCommand}>
              {t('newCommand')}
            </Button>
          </div>
          {commands.length === 0 ? (
            <p className="index-empty">{t('noCommandsConfigured')}</p>
          ) : (
            commands.map(command => (
              <button
                key={command.id}
                type="button"
                className={`index-item ${!isNew && command.id === selectedId ? 'active' : ''}`}
                onClick={() => {
                  if (dirty && !window.confirm(t('discardChangesConfirm'))) return;
                  setIsNew(false);
                  setSelectedId(command.id);
                }}
              >
                <div className="index-item-top">
                  <span className="index-slash">/{command.slash_name}</span>
                  <span className={`status-dot ${command.enabled ? 'dot-sage' : 'dot-off'}`} />
                </div>
                <span className="index-sub">
                  {command.display_name} · {t(permissionKeys[command.permission])}
                </span>
              </button>
            ))
          )}
        </aside>

        <section className="card">
          {!draft ? (
            <EmptyState
              title={t('noCommandsConfigured')}
              body={t('selectCommandBody')}
              action={
                <Button variant="primary" icon="plus" onClick={newCommand}>
                  {t('createCommand')}
                </Button>
              }
            />
          ) : (
            <form onSubmit={save}>
              <div className="card-head">
                <div>
                  <h2 style={{ display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap' }}>
                    <span className="mono" style={{ fontSize: 'var(--text-h2)', color: 'var(--accent-ink)' }}>
                      {draft.slash_name ? `/${draft.slash_name}` : t('unnamedCommand')}
                    </span>
                    {draft.display_name && <span>{draft.display_name}</span>}
                  </h2>
                  <p style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span>{t(executionKeys[draft.execution_type])}</span>
                    {selectedCommand && <span className="mono">rev {selectedCommand.revision}</span>}
                    {dirty && <StatusChip tone="accent">{t('unsavedChanges')}</StatusChip>}
                  </p>
                </div>
                <label className="switch-line">
                  <input type="checkbox" checked={draft.enabled} onChange={event => update('enabled', event.target.checked)} />
                  <span className="switch" />
                  <span>{draft.enabled ? t('availableCommandParser') : t('disabledConversational')}</span>
                </label>
              </div>

              <div className="section-block">
                <div className="form-grid">
                  <Field label={t('commandName')} hint={t('commandNameHint')} required>
                    <TextInput
                      className="mono"
                      value={draft.slash_name}
                      onChange={event => update('slash_name', event.target.value)}
                      placeholder="readme"
                      required
                    />
                  </Field>
                  <Field label={t('displayName')} required>
                    <TextInput value={draft.display_name} onChange={event => update('display_name', event.target.value)} required />
                  </Field>
                </div>
                <Field label={t('description')}>
                  <textarea
                    className="input compact-textarea"
                    value={draft.description}
                    onChange={event => update('description', event.target.value)}
                  />
                </Field>
                <div className="form-grid">
                  <Field label={t('executionTemplate')} required>
                    <Select
                      value={draft.execution_type}
                      onChange={event => update('execution_type', event.target.value as ExecutionType)}
                    >
                      <option value="custom">{t('customCommand')}</option>
                      <option value="review">{t('review')}</option>
                      <option value="repair">{t('repair')}</option>
                      <option value="ci">{t('ciRepair')}</option>
                      <option value="conflict">{t('conflict')}</option>
                    </Select>
                  </Field>
                  <Field label={t('modelsHeading')} hint={t('modelHint')} required>
                    <ModelSelect providers={providers} value={draft.provider_model_id} onChange={value => update('provider_model_id', value)} />
                  </Field>
                </div>

                <div className="field">
                  <span className="field-label">
                    {t('permission')} ({t('permissionHint')})
                  </span>
                  <div className="segmented segmented-full" role="radiogroup" aria-label={t('permission')}>
                    {(['read_only', 'read_write', 'read_write_approval'] as Permission[]).map(value => (
                      <button
                        key={value}
                        type="button"
                        role="radio"
                        aria-checked={draft.permission === value}
                        className={`segmented-opt ${draft.permission === value ? 'active' : ''}`}
                        onClick={() => update('permission', value)}
                      >
                        {t(permissionKeys[value])}
                      </button>
                    ))}
                  </div>
                </div>

                {draft.execution_type === 'custom' && (
                  <div className="info-callout accent">
                    <span>{t('customCommandHint')}</span>
                  </div>
                )}
                {draft.execution_type === 'conflict' && draft.permission === 'read_only' && (
                  <div className="info-callout">
                    <span>{t('conflictReadOnly')}</span>
                  </div>
                )}
                {draft.permission === 'read_write_approval' && (
                  <div className="info-callout">
                    <span>{t('approvalPermissionHint')}</span>
                    {!hasPlanMode ? (
                      <Button type="button" variant="secondary" size="sm" onClick={() => void addPlanMode()} disabled={saving}>
                        {t('addPlanMode')}
                      </Button>
                    ) : (
                      <StatusChip tone="sage">
                        <Icon name="check" size={13} />
                        {t('planBound')}
                      </StatusChip>
                    )}
                  </div>
                )}
              </div>

              <div className="section-block">
                <div className="section-title">
                  <div>
                    <h3>{t('promptStack')}</h3>
                    <p>{draft.execution_type === 'custom' ? t('customPromptStackBody') : t('promptStackBody')}</p>
                  </div>
                </div>
                <OrderedBindings
                  kind="prompt"
                  bindings={draft.prompt_bindings}
                  assets={prompts}
                  onChange={bindings => update('prompt_bindings', bindings as PromptBinding[])}
                />
              </div>

              <div className="section-block">
                <div className="section-title">
                  <div>
                    <h3>{t('skillStack')}</h3>
                    <p>{t('skillStackBody')}</p>
                  </div>
                </div>
                <OrderedBindings
                  kind="skill"
                  bindings={draft.skill_bindings}
                  assets={skills}
                  onChange={bindings => update('skill_bindings', bindings as SkillBinding[])}
                />
              </div>

              {Boolean(error) && (
                <div className="section-block" style={{ paddingBottom: 0 }}>
                  <div className="form-error" role="alert">
                    {error instanceof ApiError && error.code === 'revision_conflict'
                      ? t('commandChanged')
                      : error instanceof Error
                        ? error.message
                        : t('commandCouldNotSave')}
                  </div>
                </div>
              )}

              <div className="section-block">
                <div className="editor-actions">
                  <div className="editor-actions-group">
                    <Button type="submit" variant="primary" icon="save" disabled={saving || !dirty}>
                      {saving ? t('savingChanges') : t('saveCommand')}
                    </Button>
                    {selectedCommand && (
                      <Button variant="secondary" icon="eye" onClick={() => void preview()}>
                        {t('previewEffective')}
                      </Button>
                    )}
                    {dirty && (
                      <Button
                        variant="ghost"
                        onClick={() => {
                          setDirty(false);
                          setDraft(selectedCommand ? commandPayload(selectedCommand) : undefined);
                          setSelectedId(selectedCommand?.id);
                          setIsNew(false);
                        }}
                      >
                        {t('discard')}
                      </Button>
                    )}
                  </div>
                  {selectedCommand && (
                    <Button variant="danger" icon="trash" disabled={saving} onClick={() => void remove()}>
                      {t('delete')}
                    </Button>
                  )}
                </div>
                {effective && <EffectivePreview effective={effective} />}
              </div>
            </form>
          )}
        </section>

        <aside className="inspector-col" aria-label={t('stackComposition')}>
          <div className="inspector-card">
            <div className="inspector-card-head">
              <h3>{t('stackComposition')}</h3>
              <span className="mono">{(totalBytes / 1000).toFixed(1)} KB</span>
            </div>
            <div className="donut-wrap">
              <CompositionDonut
                segments={[
                  { value: mainBytes, color: 'var(--accent)' },
                  { value: commonBytes, color: 'var(--slate)' },
                  { value: auxBytes, color: 'var(--ochre)' },
                  { value: skillBytes, color: 'var(--sage)' },
                ]}
                centerTop={`${traceItems.length}`}
                centerBottom={t('enabledParts')}
              />
              <div className="legend-list">
                <div className="legend-row">
                  <span className="legend-left">
                    <span className="legend-swatch" style={{ background: 'var(--accent)' }} />
                    {t('mainPromptShort')}
                  </span>
                  <span className="legend-val">
                    {mainBytes} B · {pct(mainBytes)}%
                  </span>
                </div>
                <div className="legend-row">
                  <span className="legend-left">
                    <span className="legend-swatch" style={{ background: 'var(--slate)' }} />
                    {t('commonBoundary')}
                  </span>
                  <span className="legend-val">
                    {commonBytes} B · {pct(commonBytes)}%
                  </span>
                </div>
                <div className="legend-row">
                  <span className="legend-left">
                    <span className="legend-swatch" style={{ background: 'var(--ochre)' }} />
                    {t('auxPlan')}
                  </span>
                  <span className="legend-val">
                    {auxBytes} B · {pct(auxBytes)}%
                  </span>
                </div>
                <div className="legend-row">
                  <span className="legend-left">
                    <span className="legend-swatch" style={{ background: 'var(--sage)' }} />
                    {t('skillGuidanceShort')}
                  </span>
                  <span className="legend-val">
                    {skillBytes} B · {pct(skillBytes)}%
                  </span>
                </div>
              </div>
            </div>
          </div>

          <div className="inspector-card">
            <div className="inspector-card-head">
              <h3>{t('resolverDistribution')}</h3>
              {effective && (
                <span className="mono" style={{ color: 'var(--accent-ink)' }}>
                  {effective.snapshot_sha256.slice(0, 8)}
                </span>
              )}
            </div>
            <div className="dist-bar" aria-hidden="true">
              <span className="dist-seg" style={{ width: `${pct(mainBytes)}%`, background: 'var(--accent)' }} />
              <span className="dist-seg" style={{ width: `${pct(commonBytes)}%`, background: 'var(--slate)' }} />
              <span className="dist-seg" style={{ width: `${pct(auxBytes)}%`, background: 'var(--ochre)' }} />
              <span className="dist-seg" style={{ width: `${pct(skillBytes)}%`, background: 'var(--sage)' }} />
            </div>
            {traceItems.length === 0 ? (
              <p className="field-hint">{t('noEnabledParts')}</p>
            ) : (
              <ol className="trace-list">
                {traceItems.map((item, idx) => {
                  const tone =
                    item.kind === 'Skill'
                      ? 'tone-sage'
                      : item.bkind === 'common'
                        ? 'tone-slate'
                        : item.bkind === 'auxiliary'
                          ? 'tone-ochre'
                          : '';
                  return (
                    <li key={`${item.slug}-${idx}`} className={`trace-item ${tone}`}>
                      <div className="trace-item-main">
                        <strong>{item.slug}</strong>
                        <span>
                          {item.kind} · rev {item.rev}
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        </aside>
      </div>
    </>
  );
}

function EffectivePreview({ effective }: { effective: EffectiveConfiguration }) {
  const { t } = useI18n();
  const permission =
    effective.permission === 'read_only'
      ? t('readOnly')
      : effective.permission === 'read_write'
        ? t('readWrite')
        : t('readWriteApproval');
  const planModeBound = effective.parts.some(part => part.kind === 'prompt' && part.role === 'plan-mode');

  return (
    <section className="effective-sheet">
      <div className="effective-head">
        <div>
          <h3>{t('effectiveConfiguration')}</h3>
          <p>{t('effectivePreviewBody')}</p>
        </div>
        <StatusChip tone="accent">{permission}</StatusChip>
      </div>
      <div className="effective-grid">
        <div className="effective-cell">
          <span>{t('permission')}</span>
          <strong>{permission}</strong>
        </div>
        <div className="effective-cell">
          <span>{t('providerLabel')}</span>
          <strong>{effective.provider.display_name}</strong>
        </div>
        <div className="effective-cell">
          <span>{t('modelsHeading')}</span>
          <strong className="mono">{effective.model.display_name || effective.model.model_identifier}</strong>
        </div>
        <div className="effective-cell">
          <span>{t('outputContract')}</span>
          <strong className="mono">{effective.output_contract.kind}</strong>
        </div>
        <div className="effective-cell">
          <span>{t('planModeBinding')}</span>
          <strong>{planModeBound ? t('bound') : t('notBound')}</strong>
        </div>
        <div className="effective-cell">
          <span>{t('snapshot')}</span>
          <strong className="mono">{effective.snapshot_sha256.slice(0, 12)}…</strong>
        </div>
      </div>
      <ol className="effective-parts">
        {effective.parts.map(part => (
          <li key={`${part.kind}-${part.asset_id}-${part.position}`}>
            <span style={{ fontWeight: 600, color: part.kind === 'skill' ? 'var(--sage-ink)' : 'var(--accent-ink)' }}>
              {part.kind === 'prompt' ? t('prompts') : t('skills')}
            </span>
            <strong className="mono">{part.slug}</strong>
            <span className="mono" style={{ color: 'var(--ink-muted)' }}>
              {part.role ?? t('selectedBinding')} · rev {part.revision} · {part.sha256.slice(0, 8)}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function ConversationProfilePage({ repo, onToast }: { repo: string; onToast: (message: string) => void }) {
  const { t } = useI18n();
  const [profile, setProfile] = useState<ConversationProfile>();
  const [prompts, setPrompts] = useState<PromptAsset[]>([]);
  const [skills, setSkills] = useState<SkillAsset[]>([]);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [draft, setDraft] = useState<{
    display_name: string;
    provider_model_id: string;
    enabled: boolean;
    prompt_bindings: PromptBinding[];
    skill_bindings: SkillBinding[];
  }>();
  const [effective, setEffective] = useState<EffectiveConfiguration>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>();
  const [dirty, setDirty] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const [nextProfile, nextPrompts, nextSkills, nextProviders] = await Promise.all([
        adminApi.profile(repo),
        adminApi.repositoryPrompts(repo),
        adminApi.repositorySkills(repo),
        adminApi.providers(),
      ]);
      setProfile(nextProfile);
      setPrompts(nextPrompts);
      setSkills(nextSkills);
      setProviders(nextProviders);
      setDraft({
        display_name: nextProfile.display_name,
        provider_model_id: nextProfile.provider_model_id,
        enabled: nextProfile.enabled,
        prompt_bindings: nextProfile.prompt_bindings.map(binding => ({ ...binding })),
        skill_bindings: nextProfile.skill_bindings.map(binding => ({ ...binding })),
      });
      setDirty(false);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [repo]);

  useEffect(() => {
    void load();
  }, [load]);

  useUnsavedChangesGuard(dirty);

  const update = <K extends keyof NonNullable<typeof draft>>(key: K, value: NonNullable<typeof draft>[K]) => {
    setDraft(previous => (previous ? { ...previous, [key]: value } : previous));
    setDirty(true);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!profile || !draft) return;
    setSaving(true);
    setError(undefined);
    try {
      const saved = await adminApi.saveProfile(repo, profile, draft);
      setProfile(saved);
      setDirty(false);
      onToast(t('conversationProfileSaved'));
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const preview = async () => {
    setError(undefined);
    try {
      setEffective(await adminApi.effectiveProfile(repo));
    } catch (err) {
      setError(err);
    }
  };

  if (loading) return <Loading label={t('loadingConversation')} />;
  if (error && !draft) return <ErrorState error={error} onRetry={() => void load()} />;
  if (!draft || !profile) return <EmptyState title={t('profileUnavailable')} body={t('profileUnavailableBody')} />;

  return (
    <section className="card" style={{ maxWidth: 960 }}>
      <div className="card-head">
        <div>
          <h2>{draft.display_name || t('conversationProfile')}</h2>
          <p>{t('profileDescription')}</p>
        </div>
        <div className="header-actions">
          {dirty && <StatusChip tone="accent">{t('unsavedChanges')}</StatusChip>}
          <StatusChip tone="slate">
            <Icon name="lock" size={13} />
            {t('readOnly')}
          </StatusChip>
        </div>
      </div>

      <form onSubmit={save}>
        <div className="section-block">
          <div className="form-grid">
            <Field label={t('displayName')} required>
              <TextInput value={draft.display_name} onChange={event => update('display_name', event.target.value)} required />
            </Field>
            <Field label={t('modelsHeading')} hint={t('conversationModelHint')} required>
              <ModelSelect providers={providers} value={draft.provider_model_id} onChange={value => update('provider_model_id', value)} />
            </Field>
          </div>
          <label className="switch-line">
            <input type="checkbox" checked={draft.enabled} onChange={event => update('enabled', event.target.checked)} />
            <span className="switch" />
            <span>{draft.enabled ? t('plainMentionsUseProfile') : t('conversationProfileDisabled')}</span>
          </label>
        </div>

        <div className="section-block">
          <div className="section-title">
            <div>
              <h3>{t('promptStack')}</h3>
              <p>{t('conversationPromptBody')}</p>
            </div>
          </div>
          <OrderedBindings
            kind="prompt"
            bindings={draft.prompt_bindings}
            assets={prompts}
            onChange={bindings => update('prompt_bindings', bindings as PromptBinding[])}
          />
        </div>

        <div className="section-block">
          <div className="section-title">
            <div>
              <h3>{t('skillStack')}</h3>
              <p>{t('conversationSkillBody')}</p>
            </div>
          </div>
          <OrderedBindings
            kind="skill"
            bindings={draft.skill_bindings}
            assets={skills}
            onChange={bindings => update('skill_bindings', bindings as SkillBinding[])}
          />
        </div>

        {Boolean(error) && (
          <div className="section-block" style={{ paddingBottom: 0 }}>
            <div className="form-error" role="alert">
              {error instanceof ApiError && error.code === 'revision_conflict'
                ? t('profileChanged')
                : error instanceof Error
                  ? error.message
                  : t('profileCouldNotSave')}
            </div>
          </div>
        )}

        <div className="section-block">
          <div className="editor-actions">
            <div className="editor-actions-group">
              <Button type="submit" variant="primary" icon="save" disabled={saving || !dirty}>
                {saving ? t('savingChanges') : t('saveProfile')}
              </Button>
              <Button variant="secondary" icon="eye" onClick={() => void preview()}>
                {t('previewEffective')}
              </Button>
            </div>
            <span className="form-note">
              <Icon name="lock" size={14} /> {t('permissionFixedReadOnly')} · rev {profile.revision}
            </span>
          </div>
          {effective && <EffectivePreview effective={effective} />}
        </div>
      </form>
    </section>
  );
}

function SettingsPage({
  session,
  setup,
  theme,
  setTheme,
  onLogout,
}: {
  session: Session;
  setup?: PublicSetupInfo;
  theme: Theme;
  setTheme: (theme: Theme) => void;
  onLogout: () => Promise<void>;
}) {
  const { t, language, setLanguage } = useI18n();
  return (
    <>
      <div className="page-head">
        <div>
          <h1>{t('settings')}</h1>
          <p>{t('settingsDescription')}</p>
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 18, maxWidth: 1040 }}>
        <SetupGuide setup={setup} />
        <ScmConnectionsPanel />

        <div className="two-col">
          <section className="card">
            <div className="card-head">
              <div>
                <h2>{t('session')}</h2>
                <p>{t('cookieDescription')}</p>
              </div>
            </div>
            <dl className="kv-list">
              <div className="kv-row">
                <dt>{t('status')}</dt>
                <dd>
                  <StatusChip tone="sage" dot>
                    {t('authenticated')}
                  </StatusChip>
                </dd>
              </div>
              <div className="kv-row">
                <dt>{t('expires')}</dt>
                <dd className="mono">{new Date(session.expires_at).toLocaleString(language === 'zh-CN' ? 'zh-CN' : 'en-US')}</dd>
              </div>
              <div className="kv-row">
                <dt>{t('credentialAccess')}</dt>
                <dd>{t('neverReturned')}</dd>
              </div>
              <div className="kv-row">
                <dt>{t('writeProtection')}</dt>
                <dd>{t('sameOriginRequired')}</dd>
              </div>
              <div className="kv-row">
                <dt>{t('appearance')}</dt>
                <dd>
                  <div className="segmented">
                    <button
                      type="button"
                      className={`segmented-opt ${theme === 'light' ? 'active' : ''}`}
                      onClick={() => setTheme('light')}
                    >
                      {t('warmLight')}
                    </button>
                    <button
                      type="button"
                      className={`segmented-opt ${theme === 'dark' ? 'active' : ''}`}
                      onClick={() => setTheme('dark')}
                    >
                      {t('warmDark')}
                    </button>
                  </div>
                </dd>
              </div>
              <div className="kv-row">
                <dt>{t('interfaceLanguage')}</dt>
                <dd>
                  <div className="segmented">
                    <button
                      type="button"
                      className={`segmented-opt ${language === 'zh-CN' ? 'active' : ''}`}
                      onClick={() => setLanguage('zh-CN')}
                    >
                      {t('simplifiedChinese')}
                    </button>
                    <button
                      type="button"
                      className={`segmented-opt ${language === 'en' ? 'active' : ''}`}
                      onClick={() => setLanguage('en')}
                    >
                      {t('english')}
                    </button>
                  </div>
                </dd>
              </div>
            </dl>
            <div className="card-body" style={{ borderTop: '1px solid var(--hairline)' }}>
              <Button variant="danger" icon="logout" onClick={() => void onLogout()}>
                {t('signOut')}
              </Button>
            </div>
          </section>

          <section className="card">
            <div className="card-head">
              <div>
                <h2>{t('safetyBoundaries')}</h2>
                <p>{t('safetyDescription')}</p>
              </div>
            </div>
            <ul className="rule-list">
              <li>
                <Icon name="check" size={15} />
                <span>{t('noProviderDiscovery')}</span>
              </li>
              <li>
                <Icon name="check" size={15} />
                <span>{t('promptEditsStay')}</span>
              </li>
              <li>
                <Icon name="check" size={15} />
                <span>{t('runningExecutions')}</span>
              </li>
              <li>
                <Icon name="check" size={15} />
                <span>{t('workflowP1')}</span>
              </li>
            </ul>
          </section>
        </div>
      </div>
    </>
  );
}

function ScmConnectionsPanel() {
  const { t } = useI18n();
  const [connections, setConnections] = useState<ScmConnection[]>([]);
  const [form, setForm] = useState({ id: '', instance_url: '', project_ids: '', bot_login: '', credential: '', webhook_secret: '' });
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>();

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setConnections(await adminApi.scmConnections());
      setError(undefined);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const connection = await adminApi.createScmConnection({
        id: form.id.trim() || undefined,
        kind: 'gitlab',
        instance_url: form.instance_url.trim(),
        project_ids: form.project_ids
          .split(',')
          .map(value => value.trim())
          .filter(Boolean),
        bot_login: form.bot_login.trim() || null,
      });
      let updated = connection;
      if (form.credential) updated = await adminApi.setScmCredential(updated, form.credential);
      if (form.webhook_secret) updated = await adminApi.setScmWebhookSecret(updated, form.webhook_secret);
      setConnections(previous => [...previous.filter(value => value.id !== updated.id), updated]);
      setForm({ id: '', instance_url: '', project_ids: '', bot_login: '', credential: '', webhook_secret: '' });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const verify = async (connection: ScmConnection) => {
    try {
      const result = await adminApi.verifyScmConnection(connection);
      setError(undefined);
      window.alert(t('verificationSucceeded', { name: result.bot?.login ?? connection.id }));
    } catch (err) {
      setError(err);
    }
  };

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>{t('gitlabConnections')}</h2>
          <p>{t('scmConnectionsDescription')}</p>
        </div>
      </div>

      {loading ? (
        <Loading label={t('loadingScmConnections')} />
      ) : (
        connections.length > 0 && (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>{t('connectionId')}</th>
                  <th>{t('instanceUrl')}</th>
                  <th>{t('projectIds')}</th>
                  <th>{t('status')}</th>
                  <th style={{ textAlign: 'right' }}>{t('actions')}</th>
                </tr>
              </thead>
              <tbody>
                {connections.map(connection => {
                  const ready = connection.enabled && connection.credential_configured && connection.webhook_secret_configured;
                  return (
                    <tr key={connection.id}>
                      <td>
                        <strong className="mono">{connection.id}</strong>
                      </td>
                      <td>
                        <span className="mono">{connection.instance_url}</span>
                      </td>
                      <td>
                        <span className="mono">{connection.project_ids.join(', ')}</span>
                      </td>
                      <td>
                        <StatusChip tone={ready ? 'sage' : 'ochre'} dot>
                          {ready ? t('connectionReady') : t('connectionNeedsSetup')}
                        </StatusChip>
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <Button variant="secondary" size="sm" onClick={() => void verify(connection)}>
                          {t('verifyConnection')}
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )
      )}

      {Boolean(error) && (
        <div className="card-body" style={{ paddingBottom: 0 }}>
          <div className="form-error" role="alert">
            {error instanceof Error ? error.message : t('connectionOperationFailed')}
          </div>
        </div>
      )}

      <form
        className="card-body"
        style={{ borderTop: '1px solid var(--hairline)', display: 'flex', flexDirection: 'column', gap: 16 }}
        onSubmit={create}
      >
        <div className="form-grid">
          <Field label={t('connectionId')} hint={t('connectionIdHint')}>
            <TextInput
              className="mono"
              value={form.id}
              onChange={event => setForm({ ...form, id: event.target.value })}
              placeholder="gitlab-prod"
            />
          </Field>
          <Field label={t('instanceUrl')} required>
            <TextInput
              className="mono"
              type="url"
              value={form.instance_url}
              onChange={event => setForm({ ...form, instance_url: event.target.value })}
              placeholder="https://gitlab.example.com"
              required
            />
          </Field>
        </div>
        <Field label={t('projectIds')} hint={t('projectIdsHint')} required>
          <TextInput
            className="mono"
            value={form.project_ids}
            onChange={event => setForm({ ...form, project_ids: event.target.value })}
            required
          />
        </Field>
        <div className="form-grid">
          <Field label={t('botUsername')}>
            <TextInput value={form.bot_login} onChange={event => setForm({ ...form, bot_login: event.target.value })} placeholder="patchpaw" />
          </Field>
          <Field label={t('patProjectToken')} hint={t('secretSentServer')}>
            <TextInput
              type="password"
              value={form.credential}
              onChange={event => setForm({ ...form, credential: event.target.value })}
              autoComplete="new-password"
            />
          </Field>
        </div>
        <Field label={t('webhookSecret')} hint={t('webhookSecretHint')}>
          <TextInput
            type="password"
            value={form.webhook_secret}
            onChange={event => setForm({ ...form, webhook_secret: event.target.value })}
            autoComplete="new-password"
          />
        </Field>
        <div>
          <Button type="submit" variant="primary" icon="plus" disabled={busy || !form.instance_url.trim() || !form.project_ids.trim()}>
            {busy ? t('saving') : t('addGitlabConnection')}
          </Button>
        </div>
      </form>
    </section>
  );
}

export default App;
