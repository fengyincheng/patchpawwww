import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, PointerEvent as ReactPointerEvent, WheelEvent as ReactWheelEvent } from 'react';
import {
  adminApi,
  ApiError,
  type TraceCard,
  type TraceCardKind,
  type TraceProjection,
  type TraceRunListItem,
  type TraceStatus,
} from './api.js';
import { useI18n } from './i18n.js';
import './trace-styles.css';

const NODE_W = 172;
const NODE_H = 70;
const COL_STEP = 224;
const LANE_STEP = 96;

interface PositionedNode {
  id: string;
  x: number;
  y: number;
  data: TraceCard;
}

interface LayoutEdge {
  id: string;
  source: string;
  target: string;
  kind: 'order' | 'branch' | 'join' | 'ancestry' | 'ancestor';
}

interface TraceLayout {
  nodes: PositionedNode[];
  seqEdges: LayoutEdge[];
  ancEdges: LayoutEdge[];
  allMap: Map<string, TraceCard>;
}

const TONE_CSS: Record<string, string> = {
  accent: 'var(--accent)',
  sand: 'var(--sand)',
  sage: 'var(--sage)',
  ochre: 'var(--ochre)',
  slate: 'var(--slate)',
  danger: 'var(--danger)',
  plum: 'var(--plum)',
};

const RAW_KIND_COLORS: Record<string, string> = {
  run: 'var(--ink)',
  phase: 'var(--sand)',
  workspace: 'var(--sand)',
  ci_poll: 'var(--ochre)',
  ci_failure_evidence: 'var(--danger)',
  model: 'var(--accent)',
  thinking: 'var(--accent)',
  tool: 'var(--sage)',
  validation: 'var(--slate)',
  git: 'var(--sand)',
  approval: 'var(--slate)',
  publication: 'var(--plum)',
  human: 'var(--ochre)',
  warning: 'var(--ochre)',
  error: 'var(--danger)',
  result: 'var(--plum)',
};

function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(2).replace(/\.?0+$/, '')} s`;
  const m = Math.floor(ms / 60000);
  const s = ((ms % 60000) / 1000).toFixed(1).replace(/\.0$/, '');
  return `${m}m ${s}s`;
}

function formatNum(n: number | null | undefined, locale: string): string {
  if (n == null || !Number.isFinite(n)) return '—';
  return new Intl.NumberFormat(locale).format(n);
}

function compactNum(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  if (n >= 1000000) return `${(n / 1000000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(n);
}

function formatBytes(b: number | null | undefined, locale: string): string {
  if (b == null || !Number.isFinite(b)) return '—';
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KiB`;
  return `${formatNum(b, locale)} B`;
}

function formatRunLabel(item: TraceRunListItem): string {
  const repo = item.repo ?? item.run_id;
  const pr = item.pr_number != null ? ` #${item.pr_number}` : '';
  const cmd = item.command ? ` · /${item.command.replace(/^\//, '')}` : '';
  return `${repo}${pr}${cmd}`;
}

function statusLabel(status: TraceStatus, isZh: boolean): string {
  const map: Record<TraceStatus, [string, string]> = {
    succeeded: ['成功', 'Succeeded'],
    awaiting_approval: ['等待审批', 'Awaiting approval'],
    needs_human: ['求助人类', 'Needs human'],
    failed: ['失败', 'Failed'],
    running: ['运行中', 'Running'],
    paused: ['已暂停', 'Paused'],
    unknown: ['未知', 'Unknown'],
  };
  return isZh ? map[status][0] : map[status][1];
}

function budgetLabel(status: TraceProjection['metrics']['budget_status'], isZh: boolean): string {
  const map = {
    normal: isZh ? '未触发' : 'Normal',
    warning: isZh ? '已触发收敛预警' : 'Warning',
    critical: isZh ? '已触发临近上限' : 'Critical',
    exhausted: isZh ? '预算耗尽' : 'Exhausted',
  };
  return map[status];
}

function TraceKindIcon({ kind, size = 14 }: { kind: TraceCardKind | 'check' | 'clock' | 'token'; size?: number }) {
  const paths: Record<string, string> = {
    run: 'M4 5h16v14H4zM8 9h8M8 13h5',
    model: 'M12 3l2.2 6.2L20.5 11l-6.3 1.8L12 19l-2.2-6.2L3.5 11l6.3-1.8Z',
    tool: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.1-3.1a5 5 0 0 1-6.9 6.9l-6.8 6.8a2 2 0 1 1-2.8-2.8l6.8-6.8a5 5 0 0 1 6.9-6.9l-3.3 3Z',
    workspace: 'M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z',
    git: 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM18 9a9 9 0 0 1-9 9',
    ci: 'M12 2v4m0 12v4M4.9 4.9l2.8 2.8m8.6 8.6 2.8 2.8M2 12h4m12 0h4M4.9 19.1l2.8-2.8m8.6-8.6 2.8-2.8',
    validation: 'M9 12l2 2 4-4m6 2a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
    publication: 'M22 2 11 13M22 2l-7 20-4-9-9-4 20-7Z',
    human: 'M12 9v4m0 4h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z',
    error: 'M12 9v4m0 4h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z',
    check: 'M5 12l5 5L20 7',
    clock: 'M12 6v6l4 2m6-2a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z',
    token: 'M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5L12 12l8-4.5M12 12v9',
  };
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={paths[kind] ?? paths.run} />
    </svg>
  );
}

function TraceDonut({
  segments,
  valueText,
  unitText,
  captionText,
}: {
  segments: Array<{ value: number; color: string }>;
  valueText: string;
  unitText?: string;
  captionText?: string;
}) {
  const r = 44;
  const circ = 2 * Math.PI * r;
  const positive = segments.filter(s => s.value > 0);
  const total = positive.reduce((acc, s) => acc + s.value, 0);

  let offset = 0;
  return (
    <div className="trace-donut-wrap">
      <svg className="trace-donut-svg" viewBox="0 0 112 112" aria-hidden="true">
        {!total ? (
          <circle cx="56" cy="56" r={r} fill="none" stroke="var(--hairline)" strokeWidth="10" />
        ) : positive.length === 1 ? (
          <circle cx="56" cy="56" r={r} fill="none" stroke={positive[0].color} strokeWidth="10" />
        ) : (
          positive.map((seg, idx) => {
            const share = seg.value / total;
            const gap = Math.min(0.012, share / 2.5);
            const len = Math.max(0.004, share - gap) * circ;
            const dashOffset = -(offset + gap / 2) * circ;
            offset += share;
            return (
              <circle
                key={idx}
                cx="56"
                cy="56"
                r={r}
                fill="none"
                stroke={seg.color}
                strokeWidth="10"
                strokeDasharray={`${len.toFixed(2)} ${circ.toFixed(2)}`}
                strokeDashoffset={dashOffset.toFixed(2)}
              />
            );
          })
        )}
      </svg>
      <div className="trace-donut-center">
        <span className="trace-donut-value">
          {valueText}
          {unitText && <span className="trace-donut-unit">{unitText}</span>}
        </span>
        {captionText && <span className="trace-donut-caption">{captionText}</span>}
      </div>
    </div>
  );
}

function buildTraceLayout(cards: TraceCard[], expanded: Set<string>): TraceLayout {
  const visible: TraceCard[] = [];
  const allMap = new Map<string, TraceCard>();

  function walk(card: TraceCard) {
    allMap.set(card.id, card);
    visible.push(card);
    if (card.children?.length) {
      if (expanded.has(card.id)) {
        for (const child of card.children) walk(child);
      } else {
        const collectHidden = (item: TraceCard) => {
          allMap.set(item.id, item);
          if (item.children) for (const sub of item.children) collectHidden(sub);
        };
        for (const child of card.children) collectHidden(child);
      }
    }
  }
  for (const c of cards) walk(c);

  const visibleIds = new Set(visible.map(n => n.id));
  const ancestors = new Map<string, Set<string>>();
  for (const node of visible) {
    const set = new Set<string>();
    let cur = node.parent_id ? allMap.get(node.parent_id) : undefined;
    while (cur && !set.has(cur.id)) {
      set.add(cur.id);
      cur = cur.parent_id ? allMap.get(cur.parent_id) : undefined;
    }
    ancestors.set(node.id, set);
  }

  const sorted = [...visible].sort(
    (a, b) => a.offset_ms - b.offset_ms || (ancestors.get(a.id)?.size ?? 0) - (ancestors.get(b.id)?.size ?? 0),
  );
  const lanes: PositionedNode[][] = [];
  const positioned: PositionedNode[] = [];
  const seqEdges: LayoutEdge[] = [];
  const continued = new Set<string>();

  const addEdge = (source: PositionedNode, target: PositionedNode, kind: LayoutEdge['kind']) => {
    seqEdges.push({ id: `${kind}:${source.id}:${target.id}`, source: source.id, target: target.id, kind });
    continued.add(source.id);
  };

  const endOf = (n: TraceCard) => n.offset_ms + Math.max(0, n.duration_ms || 0);
  let col = -1;
  let lastStart = -Infinity;

  for (const node of sorted) {
    let lane = lanes.findIndex(items =>
      items.every(item => endOf(item.data) <= node.offset_ms || ancestors.get(node.id)?.has(item.data.id)),
    );
    if (lane < 0) {
      lane = lanes.length;
      lanes.push([]);
    }
    const prevInLane = lanes[lane][lanes[lane].length - 1];
    const sameStartAsLast = Math.abs(node.offset_ms - lastStart) <= 8;
    if (!sameStartAsLast || (prevInLane && prevInLane.x === col * COL_STEP)) {
      col++;
    }
    lastStart = node.offset_ms;

    const item: PositionedNode = { id: node.id, x: col * COL_STEP, y: lane * LANE_STEP, data: node };
    if (prevInLane) {
      addEdge(prevInLane, item, 'order');
    }
    if (!prevInLane && lane > 0) {
      const preceding =
        [...positioned].reverse().find(c => endOf(c.data) <= node.offset_ms)
        ?? [...positioned].reverse().find(c => ancestors.get(node.id)?.has(c.id));
      if (preceding) addEdge(preceding, item, 'branch');
    }
    lanes.forEach((items, idx) => {
      const tail = items[items.length - 1];
      if (
        idx !== lane
        && tail
        && !continued.has(tail.id)
        && items.every(entry => endOf(entry.data) <= node.offset_ms || ancestors.get(node.id)?.has(entry.id))
      ) {
        addEdge(tail, item, 'join');
      }
    });
    positioned.push(item);
    lanes[lane].push(item);
  }

  // Vertically center parallel columns around the main lane
  const byX = new Map<number, PositionedNode[]>();
  for (const p of positioned) {
    const group = byX.get(p.x) ?? [];
    group.push(p);
    byX.set(p.x, group);
  }
  const baseMidY = 128;
  for (const group of byX.values()) {
    if (group.length > 1) {
      const span = (group.length - 1) * LANE_STEP;
      group.forEach((item, idx) => {
        item.y = baseMidY - span / 2 + idx * LANE_STEP;
      });
    } else {
      group[0].y = baseMidY;
    }
  }

  const ancEdges: LayoutEdge[] = [];
  for (const item of positioned) {
    let pId = item.data.parent_id;
    let indirect = false;
    while (pId && !visibleIds.has(pId)) {
      pId = allMap.get(pId)?.parent_id ?? null;
      indirect = true;
    }
    if (pId) {
      ancEdges.push({
        id: `anc:${pId}:${item.id}`,
        source: pId,
        target: item.id,
        kind: indirect ? 'ancestor' : 'ancestry',
      });
    }
  }

  return { nodes: positioned, seqEdges, ancEdges, allMap };
}

function orthogonalPath(src: PositionedNode, dst: PositionedNode, isAncestryRoot: boolean): string {
  const sx = src.x + NODE_W;
  const sy = src.y + NODE_H / 2;
  const tx = dst.x;
  const ty = dst.y + NODE_H / 2;
  if (isAncestryRoot && tx > sx + 40) {
    const railY = 24;
    return `M ${sx} ${sy} H ${sx + 16} V ${railY} H ${tx - 16} V ${ty} H ${tx}`;
  }
  if (Math.abs(sy - ty) < 1) {
    return `M ${sx} ${sy} L ${tx} ${ty}`;
  }
  const midX = (sx + tx) / 2;
  return `M ${sx} ${sy} H ${midX} V ${ty} H ${tx}`;
}

function CodeBlock({
  title,
  meta,
  content,
  isReasoning = false,
  onCopy,
  copyLabel,
}: {
  title: string;
  meta?: string | null;
  content: string;
  isReasoning?: boolean;
  onCopy: (text: string) => void;
  copyLabel: string;
}) {
  return (
    <section className="trace-code-card">
      <div className="trace-code-head">
        <div className="trace-code-head-left">
          <h4>{title}</h4>
          {meta && <span className="trace-code-meta">{meta}</span>}
        </div>
        <button type="button" className="trace-copy-btn" onClick={() => onCopy(content)}>
          {copyLabel}
        </button>
      </div>
      {isReasoning ? (
        <div className="trace-reasoning-body">{content}</div>
      ) : (
        <pre className="trace-code-pre">{content}</pre>
      )}
    </section>
  );
}

export function TraceStudio({
  initialRunId,
  initialRepo,
  onSelectRunId,
  onToast,
}: {
  initialRunId?: string;
  initialRepo?: string;
  onSelectRunId: (runId: string) => void;
  onToast: (message: string) => void;
}) {
  const { language } = useI18n();
  const isZh = language === 'zh-CN';
  const locale = isZh ? 'zh-CN' : 'en-US';

  const [repoFilter, setRepoFilter] = useState<string | undefined>(initialRepo);
  const [runs, setRuns] = useState<TraceRunListItem[]>([]);
  const [runsLoading, setRunsLoading] = useState(true);
  const [runsError, setRunsError] = useState<string | null>(null);

  const [activeRunId, setActiveRunId] = useState<string | undefined>(initialRunId);
  const [trace, setTrace] = useState<TraceProjection | null>(null);
  const [traceLoading, setTraceLoading] = useState(false);
  const [traceError, setTraceError] = useState<string | null>(null);

  const [queryInput, setQueryInput] = useState(initialRunId ?? '');
  const [selectedId, setSelectedId] = useState<string>('run-root');
  const [mode, setMode] = useState<'graph' | 'raw'>('graph');
  const [graphView, setGraphView] = useState<'sequence' | 'ancestry'>('sequence');
  const [rawFilter, setRawFilter] = useState<string>('all');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

  const [viewport, setViewport] = useState({ x: 28, y: 80, zoom: 1 });
  const [panning, setPanning] = useState(false);
  const panStartRef = useRef({ x: 0, y: 0, vx: 0, vy: 0 });
  const stageRef = useRef<HTMLDivElement | null>(null);
  const inspectorRef = useRef<HTMLElement | null>(null);

  const [inspectorWidth, setInspectorWidth] = useState(() =>
    typeof window !== 'undefined' ? Math.min(540, Math.max(430, Math.round(window.innerWidth * 0.35))) : 470,
  );
  const [resizing, setResizing] = useState(false);
  const resizeStartRef = useRef({ x: 0, width: 470 });

  const loadRuns = useCallback(async () => {
    setRunsLoading(true);
    setRunsError(null);
    try {
      const list = await adminApi.runs({ ...(repoFilter ? { repo: repoFilter } : {}), limit: 150 });
      setRuns(list);
      setActiveRunId(prev => {
        if (prev && (!repoFilter || list.some(item => item.run_id === prev))) return prev;
        return list[0]?.run_id;
      });
    } catch (error) {
      setRunsError(error instanceof Error ? error.message : 'Failed to load runs.');
    } finally {
      setRunsLoading(false);
    }
  }, [repoFilter]);

  useEffect(() => {
    setRepoFilter(initialRepo);
  }, [initialRepo]);

  useEffect(() => {
    void loadRuns();
  }, [loadRuns]);

  useEffect(() => {
    if (initialRunId && initialRunId !== activeRunId) {
      setActiveRunId(initialRunId);
    }
  }, [initialRunId, activeRunId]);

  const loadTrace = useCallback(async (runId: string, silent = false) => {
    if (!silent) {
      setTraceLoading(true);
      setTraceError(null);
    }
    try {
      const data = await adminApi.runTrace(runId);
      setTrace(data);
      setQueryInput(data.run.run_id);
      if (!silent) {
        setExpanded(new Set());
        setRawFilter('all');
        setSelectedId(data.cards[0]?.id ?? 'run-root');
      }
    } catch (error) {
      if (!silent) {
        setTraceError(error instanceof ApiError ? error.message : error instanceof Error ? error.message : 'Failed to load trace.');
        setTrace(null);
      }
    } finally {
      if (!silent) setTraceLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!activeRunId) return;
    void loadTrace(activeRunId, false);
  }, [activeRunId, loadTrace]);

  // Live auto-refresh when observing an active running worker
  useEffect(() => {
    if (!trace || trace.run.worker !== 'running') return;
    const timer = window.setInterval(() => {
      void loadTrace(trace.run.run_id, true);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [trace, loadTrace]);

  const layout = useMemo<TraceLayout>(() => {
    if (!trace) return { nodes: [], seqEdges: [], ancEdges: [], allMap: new Map() };
    return buildTraceLayout(trace.cards, expanded);
  }, [trace, expanded]);

  const fitGraph = useCallback(
    (readable = true) => {
      const stage = stageRef.current;
      if (!stage || !layout.nodes.length) return;
      const sw = stage.clientWidth || 720;
      const sh = stage.clientHeight || 360;
      const minX = Math.min(...layout.nodes.map(n => n.x));
      const maxX = Math.max(...layout.nodes.map(n => n.x + NODE_W));
      const minY = Math.min(...layout.nodes.map(n => n.y));
      const maxY = Math.max(...layout.nodes.map(n => n.y + NODE_H));
      const gw = Math.max(1, maxX - minX);
      const gh = Math.max(1, maxY - minY);

      let zoom = Math.min(1, (sw - 64) / gw, (sh - 76) / gh);
      if (readable && zoom < 0.82) {
        zoom = 0.94;
        setViewport({
          x: 28 - minX * zoom,
          y: sh * 0.48 - ((minY + maxY) / 2) * zoom,
          zoom,
        });
      } else {
        setViewport({
          x: Math.max(24 - minX * zoom, (sw - gw * zoom) / 2 - minX * zoom),
          y: (sh - gh * zoom) / 2 - minY * zoom,
          zoom: Math.max(0.25, zoom),
        });
      }
    },
    [layout.nodes],
  );

  // Refit whenever the loaded run changes or returning to graph tab
  useEffect(() => {
    if (!trace || mode !== 'graph') return;
    const id = window.requestAnimationFrame(() => fitGraph(true));
    return () => window.cancelAnimationFrame(id);
  }, [trace?.run.run_id, mode, fitGraph]);

  const panNodeIntoView = useCallback(
    (nodeId: string) => {
      if (mode !== 'graph') return;
      const stage = stageRef.current;
      const item = layout.nodes.find(n => n.id === nodeId);
      if (!stage || !item) return;
      const sw = stage.clientWidth;
      const sh = stage.clientHeight;
      setViewport(curr => {
        const sx = item.x * curr.zoom + curr.x;
        const sy = item.y * curr.zoom + curr.y;
        const outX = sx < 24 || sx + NODE_W * curr.zoom > sw - 24;
        const outY = sy < 24 || sy + NODE_H * curr.zoom > sh - 54;
        if (!outX && !outY) return curr;
        return {
          x: outX ? sw * 0.38 - item.x * curr.zoom : curr.x,
          y: outY ? sh * 0.45 - item.y * curr.zoom : curr.y,
          zoom: curr.zoom,
        };
      });
    },
    [layout.nodes, mode],
  );

  const selectNode = useCallback(
    (id: string, scrollGraph = true) => {
      const target = layout.allMap.get(id);
      if (!target) return;
      if (target.parent_id && layout.allMap.get(target.parent_id)?.children && !expanded.has(target.parent_id)) {
        setExpanded(prev => new Set([...prev, target.parent_id!]));
      }
      setSelectedId(id);
      if (inspectorRef.current) inspectorRef.current.scrollTop = 0;
      if (scrollGraph) panNodeIntoView(id);
    },
    [expanded, layout.allMap, panNodeIntoView],
  );

  const toggleGroup = useCallback((id: string) => {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleRunSelect = (runId: string) => {
    setActiveRunId(runId);
    onSelectRunId(runId);
  };

  const handleSearch = async (event: FormEvent) => {
    event.preventDefault();
    const q = queryInput.trim();
    if (!q) return;
    setTraceLoading(true);
    setTraceError(null);
    try {
      const resolved = await adminApi.resolveRunTrace(q);
      setTrace(resolved);
      setActiveRunId(resolved.run.run_id);
      onSelectRunId(resolved.run.run_id);
      setExpanded(new Set());
      setRawFilter('all');
      setSelectedId(resolved.cards[0]?.id ?? 'run-root');
      setRuns(prev =>
        prev.some(item => item.run_id === resolved.run.run_id)
          ? prev
          : [
              {
                run_id: resolved.run.run_id,
                repo: resolved.run.repo,
                pr_number: resolved.run.pr_number,
                command: resolved.run.command,
                model: resolved.run.model,
                provider: resolved.run.provider,
                status: resolved.run.status,
                raw_status: resolved.run.raw_status,
                started_at: resolved.run.started_at,
                duration_ms: resolved.run.duration_ms,
                execution_id: resolved.run.execution_id,
                request_author: resolved.run.request_author,
                entry: resolved.run.entry,
              },
              ...prev,
            ],
      );
      onToast(isZh ? `已定位运行 ${resolved.run.run_id}` : `Loaded run ${resolved.run.run_id}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : isZh ? '未找到匹配的本地运行' : 'No local run matched.';
      setTraceError(message);
      onToast(message);
    } finally {
      setTraceLoading(false);
    }
  };

  const handleCopy = useCallback(
    (text: string) => {
      navigator.clipboard?.writeText(text).then(
        () => onToast(isZh ? '已复制到剪贴板' : 'Copied to clipboard'),
        () => onToast(isZh ? '复制失败，请手动复制' : 'Copy failed'),
      );
    },
    [isZh, onToast],
  );

  const handleExport = () => {
    if (!trace) return;
    const blob = new Blob([JSON.stringify(trace, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `patchpaw-trace-${trace.run.run_id}.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    onToast(isZh ? '已导出脱敏结构化记录 JSON' : 'Exported redacted structured trace JSON');
  };

  // Canvas pointer pan & wheel zoom
  const onStagePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('.trace-node') || target.closest('.trace-graph-controls')) return;
    setPanning(true);
    e.currentTarget.setPointerCapture(e.pointerId);
    panStartRef.current = { x: e.clientX, y: e.clientY, vx: viewport.x, vy: viewport.y };
  };

  const onStagePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!panning) return;
    setViewport(curr => ({
      ...curr,
      x: panStartRef.current.vx + (e.clientX - panStartRef.current.x),
      y: panStartRef.current.vy + (e.clientY - panStartRef.current.y),
    }));
  };

  const onStagePointerUp = () => setPanning(false);

  const onStageWheel = (e: ReactWheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      setViewport(curr => ({ ...curr, zoom: Math.max(0.25, Math.min(1.75, curr.zoom * factor)) }));
    } else {
      setViewport(curr => ({ ...curr, x: curr.x - e.deltaX, y: curr.y - e.deltaY * 0.6 }));
    }
  };

  // Resizable splitter handlers
  const clampInspector = (w: number) => {
    const maxW = Math.max(360, Math.min(680, window.innerWidth - 520));
    return Math.max(340, Math.min(maxW, Math.round(w)));
  };

  const onDividerPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    setResizing(true);
    resizeStartRef.current = { x: e.clientX, width: inspectorWidth };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onDividerPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!resizing) return;
    setInspectorWidth(clampInspector(resizeStartRef.current.width - (e.clientX - resizeStartRef.current.x)));
  };

  const onDividerPointerUp = () => setResizing(false);

  const selectedCard = useMemo(() => {
    if (!trace) return null;
    return layout.allMap.get(selectedId) ?? trace.cards[0] ?? null;
  }, [layout.allMap, selectedId, trace]);

  const edges = graphView === 'ancestry' ? layout.ancEdges : layout.seqEdges;
  const nodeById = useMemo(() => new Map(layout.nodes.map(n => [n.id, n])), [layout.nodes]);
  const svgW = Math.max(1200, ...layout.nodes.map(n => n.x + NODE_W + 120));
  const svgH = Math.max(460, ...layout.nodes.map(n => n.y + NODE_H + 120));

  const rawKinds = useMemo(() => {
    if (!trace) return [];
    const present = new Set(trace.raw_events.map(e => e.kind));
    return ['all', ...Array.from(present)];
  }, [trace]);

  const filteredRawEvents = useMemo(() => {
    if (!trace) return [];
    return rawFilter === 'all' ? trace.raw_events : trace.raw_events.filter(e => e.kind === rawFilter);
  }, [rawFilter, trace]);

  const rawKindLabel = (kind: string) => {
    if (!isZh) return kind;
    const map: Record<string, string> = {
      all: '全部',
      run: '运行',
      phase: '阶段',
      workspace: '工作区',
      ci_poll: 'CI 轮询',
      ci_failure_evidence: 'CI 失败',
      model: '模型',
      thinking: '思考',
      tool: '工具',
      validation: '验证',
      git: 'Git',
      approval: '审批',
      publication: '发布',
      human: '求助',
      warning: '预警',
      error: '异常',
      result: '结果',
    };
    return map[kind] ?? kind;
  };

  if (runsLoading && !trace) {
    return (
      <div className="trace-studio">
        <div className="trace-empty-state">
          <span className="spinner" aria-hidden="true" />
          <p>{isZh ? '正在读取本地运行记录…' : 'Loading local runs…'}</p>
        </div>
      </div>
    );
  }

  if (runsError && !trace) {
    return (
      <div className="trace-studio">
        <div className="trace-empty-state">
          <p>{runsError}</p>
          <button type="button" className="trace-tool-btn" onClick={() => void loadRuns()}>
            {isZh ? '重试' : 'Retry'}
          </button>
        </div>
      </div>
    );
  }

  if (!runs.length && !trace && !traceLoading) {
    return (
      <div className="trace-studio">
        <div className="trace-empty-state">
          <h2>{isZh ? '暂无本地运行记录' : 'No local runs yet'}</h2>
          <p style={{ maxWidth: '52ch', margin: 0 }}>
            {isZh
              ? 'PatchPaw 会在执行 PR Review / Repair / CI / Conflict 任务时自动写入 PATCHPAW_HOME/runs/<run-id>/trace.jsonl。触发一次运行后刷新即可查看全链路追踪。'
              : 'PatchPaw writes PATCHPAW_HOME/runs/<run-id>/trace.jsonl whenever an agent run executes. Trigger a run and refresh to inspect its full trace.'}
          </p>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="trace-tool-btn" onClick={() => void loadRuns()}>
              {isZh ? '刷新列表' : 'Refresh'}
            </button>
            {repoFilter && (
              <button
                type="button"
                className="trace-tool-btn"
                onClick={() => {
                  setRepoFilter(undefined);
                  window.history.replaceState({}, '', '/traces');
                }}
              >
                {isZh ? `清除仓库筛选 (${repoFilter})` : `Show all repos (${repoFilter})`}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className={`trace-studio ${resizing ? 'resizing' : ''}`}
      style={{ '--trace-inspector-width': `${inspectorWidth}px` } as React.CSSProperties}
    >
      {/* Run Toolbar */}
      <div className="trace-toolbar">
        <div className="trace-picker-wrap">
          <select
            className="trace-run-select"
            aria-label={isZh ? '选择本地运行记录' : 'Select local run'}
            value={activeRunId ?? ''}
            onChange={e => handleRunSelect(e.target.value)}
          >
            {runs.map(item => (
              <option key={item.run_id} value={item.run_id}>
                {formatRunLabel(item)}
              </option>
            ))}
          </select>
          {repoFilter && (
            <button
              type="button"
              className="trace-tool-btn"
              title={isZh ? '清除仓库筛选' : 'Clear repository filter'}
              onClick={() => {
                setRepoFilter(undefined);
                window.history.replaceState({}, '', activeRunId ? `/traces/${encodeURIComponent(activeRunId)}` : '/traces');
              }}
            >
              {repoFilter} ×
            </button>
          )}
          {trace?.run.model && (
            <span className="trace-model-label">
              {trace.run.model}
              {trace.run.provider ? ` · ${trace.run.provider}` : ''}
            </span>
          )}
          {trace && (
            <span className={`trace-status-pill ${trace.run.status}`}>
              <span className="trace-status-dot" />
              {statusLabel(trace.run.status, isZh)}
            </span>
          )}
        </div>

        <form className="trace-search" onSubmit={e => void handleSearch(e)}>
          <label htmlFor="trace-run-query">Run ID / PR</label>
          <div className="trace-search-field">
            <input
              id="trace-run-query"
              type="text"
              value={queryInput}
              onChange={e => setQueryInput(e.target.value)}
              placeholder={isZh ? 'Run ID 或 owner/repo#204' : 'Run ID or owner/repo#204'}
              autoComplete="off"
              spellCheck={false}
            />
            <button type="submit" aria-label={isZh ? '定位运行' : 'Find run'} title={isZh ? '定位运行' : 'Find run'}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M5 12h14m-6-6 6 6-6 6" />
              </svg>
            </button>
          </div>
        </form>

        {trace && (
          <div className="trace-metrics">
            <span className="trace-metric-item" title={isZh ? '来自 result.json duration_ms 或首尾事件跨度' : 'Recorded run duration'}>
              <TraceKindIcon kind="clock" size={13} />
              <small>{isZh ? '运行耗时' : 'Duration'}</small>
              <strong>{formatDuration(trace.run.duration_ms ?? trace.run.extent_ms)}</strong>
            </span>
            <span className="trace-metric-item" title={isZh ? '来自 trace.jsonl model_step.usage 累计' : 'Cumulative model_step usage'}>
              <TraceKindIcon kind="token" size={13} />
              <strong>{formatNum(trace.tokens.total, locale)}</strong>
              <small>
                Token{!trace.tokens.usage_complete && trace.tokens.total > 0 ? (isZh ? ' · 部分' : ' · partial') : ''}
              </small>
            </span>
            <span className="trace-metric-item">
              <small>{isZh ? '本次调用：' : 'Calls:'}</small>
              <strong>
                {isZh ? '模型' : 'Model'} {trace.metrics.model_calls}
              </strong>
              <small>·</small>
              <strong>
                {isZh ? '工具' : 'Tools'} {trace.metrics.tool_calls}
              </strong>
              <small>·</small>
              <strong>Git {trace.metrics.git_calls}</strong>
            </span>
          </div>
        )}

        <div className="trace-toolbar-actions">
          {trace && (
            <details className="trace-run-info">
              <summary>{isZh ? '运行信息' : 'Run info'}</summary>
              <div className="trace-run-info-card">
                <dl>
                  <dt>{isZh ? '开始时间' : 'Started'}</dt>
                  <dd>{trace.run.started_at ? new Date(trace.run.started_at).toLocaleString(locale) : '—'}</dd>
                  <dt>Run ID</dt>
                  <dd>{trace.run.run_id}</dd>
                  <dt>{isZh ? '仓库 / PR' : 'Repo / PR'}</dt>
                  <dd>
                    {trace.run.repo ?? '—'}
                    {trace.run.pr_number != null ? `#${trace.run.pr_number}` : ''}
                  </dd>
                  <dt>{isZh ? '命令 / 权限' : 'Command'}</dt>
                  <dd>
                    /{(trace.run.command ?? 'run').replace(/^\//, '')} · {trace.run.permission ?? '—'}
                  </dd>
                  <dt>{isZh ? '触发方式' : 'Trigger'}</dt>
                  <dd>
                    {trace.run.entry ?? '—'}
                    {trace.run.request_author ? ` (@${trace.run.request_author})` : ''}
                  </dd>
                  <dt>Base / Head</dt>
                  <dd>
                    {trace.run.base_ref ?? '—'} {trace.run.base_tip_sha ? `@ ${trace.run.base_tip_sha.slice(0, 7)}` : ''} →{' '}
                    {trace.run.final_head_sha?.slice(0, 8) ?? trace.run.initial_head_sha?.slice(0, 8) ?? '—'}
                  </dd>
                  <dt>Snapshot</dt>
                  <dd>{trace.run.snapshot_sha256?.slice(0, 16) ?? '—'}</dd>
                  <dt>Worker</dt>
                  <dd>
                    {trace.run.worker} · {trace.run.current_activity}
                  </dd>
                </dl>
              </div>
            </details>
          )}
          <button
            type="button"
            className="trace-tool-btn"
            onClick={() => {
              void loadRuns();
              if (activeRunId) void loadTrace(activeRunId, false);
            }}
            disabled={traceLoading}
          >
            {isZh ? '刷新' : 'Refresh'}
          </button>
          <button type="button" className="trace-tool-btn" onClick={handleExport} disabled={!trace}>
            {isZh ? '导出记录' : 'Export JSON'}
          </button>
        </div>
      </div>

      {traceLoading && !trace ? (
        <div className="trace-empty-state">
          <span className="spinner" aria-hidden="true" />
          <p>{isZh ? '正在解析 trace.jsonl 投影…' : 'Projecting trace.jsonl…'}</p>
        </div>
      ) : traceError && !trace ? (
        <div className="trace-empty-state">
          <p>{traceError}</p>
          {activeRunId && (
            <button type="button" className="trace-tool-btn" onClick={() => void loadTrace(activeRunId, false)}>
              {isZh ? '重试加载' : 'Retry'}
            </button>
          )}
        </div>
      ) : trace ? (
        <div className="trace-panels">
          {/* Left: Graph + Timeline */}
          <section className="trace-graph-col" aria-label={isZh ? '执行过程' : 'Execution graph'}>
            <div className="trace-view-tabs">
              <button
                type="button"
                className={`trace-view-tab-btn ${mode === 'graph' ? 'active' : ''}`}
                aria-pressed={mode === 'graph'}
                onClick={() => setMode('graph')}
              >
                {isZh ? '执行图' : 'Graph'}
              </button>
              <button
                type="button"
                className={`trace-view-tab-btn ${mode === 'raw' ? 'active' : ''}`}
                aria-pressed={mode === 'raw'}
                onClick={() => setMode('raw')}
              >
                {isZh ? '原始事件' : 'Raw Events'}
              </button>

              <div className="trace-view-meta">
                {mode === 'graph' && (
                  <div className="trace-segmented" role="group" aria-label={isZh ? '连线视图' : 'Edge layout'}>
                    <button
                      type="button"
                      aria-pressed={graphView === 'sequence'}
                      onClick={() => setGraphView('sequence')}
                    >
                      {isZh ? '执行顺序 · 时间' : 'Sequence'}
                    </button>
                    <button
                      type="button"
                      aria-pressed={graphView === 'ancestry'}
                      onClick={() => setGraphView('ancestry')}
                    >
                      {isZh ? '阶段归属' : 'Hierarchy'}
                    </button>
                  </div>
                )}
                {mode === 'graph' && graphView === 'ancestry' && (
                  <div className="trace-edge-legend">
                    <span>─ {isZh ? '直接归属' : 'Parent'}</span>
                    <span>┄ {isZh ? '跨层祖先' : 'Ancestor'}</span>
                  </div>
                )}
                <span className="trace-view-count">
                  {layout.nodes.length} {isZh ? '卡片' : 'cards'} / {trace.metrics.raw_event_count} {isZh ? '事件' : 'events'}
                </span>
              </div>
            </div>

            {/* Graph Canvas */}
            <div
              ref={stageRef}
              className={`trace-graph-stage ${panning ? 'panning' : ''}`}
              hidden={mode !== 'graph'}
              tabIndex={0}
              onPointerDown={onStagePointerDown}
              onPointerMove={onStagePointerMove}
              onPointerUp={onStagePointerUp}
              onPointerCancel={onStagePointerUp}
              onWheel={onStageWheel}
            >
              <div
                className="trace-graph-viewport"
                style={{ transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})` }}
              >
                <svg className="trace-graph-edges" width={svgW} height={svgH}>
                  <defs>
                    <marker id="pp-arrow-muted" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                      <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--trace-connector)" />
                    </marker>
                    <marker id="pp-arrow-accent" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                      <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--accent)" />
                    </marker>
                  </defs>
                  {edges.map(edge => {
                    const src = nodeById.get(edge.source);
                    const dst = nodeById.get(edge.target);
                    if (!src || !dst) return null;
                    const highlighted = edge.source === selectedId || edge.target === selectedId;
                    const d = orthogonalPath(src, dst, graphView === 'ancestry' && src.data.kind === 'run');
                    return (
                      <path
                        key={edge.id}
                        className={`trace-edge-path ${edge.kind} ${highlighted ? 'highlighted' : ''}`}
                        d={d}
                        markerEnd={`url(#${highlighted ? 'pp-arrow-accent' : 'pp-arrow-muted'})`}
                      />
                    );
                  })}
                </svg>

                {layout.nodes.map(item => {
                  const n = item.data;
                  const selected = n.id === selectedId;
                  const hasChildren = Boolean(n.children?.length);
                  const isCollapsedStack = (hasChildren && !expanded.has(n.id)) || (!hasChildren && (n.stack_count ?? 0) > 1);
                  const stClass =
                    n.status === 'failed'
                      ? 'st-err'
                      : n.status === 'needs_human'
                        ? 'st-warn'
                        : n.status === 'awaiting_approval'
                          ? 'st-wait'
                          : n.status === 'running'
                            ? 'st-run'
                            : 'st-ok';
                  return (
                    <div
                      key={n.id}
                      role="button"
                      tabIndex={0}
                      className={`trace-node tone-${n.kind} ${selected ? 'is-selected' : ''} ${isCollapsedStack ? 'is-stack' : ''} ${n.status === 'failed' ? 'is-failed' : ''}`}
                      style={{ left: item.x, top: item.y }}
                      title={`${n.title} · ${n.highlight}`}
                      onClick={() => selectNode(n.id, false)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          selectNode(n.id, false);
                        }
                      }}
                    >
                      {hasChildren && (
                        <button
                          type="button"
                          className="trace-cluster-toggle"
                          title={expanded.has(n.id) ? (isZh ? '折叠内部步骤' : 'Collapse') : (isZh ? '展开内部步骤' : 'Expand')}
                          onClick={e => {
                            e.stopPropagation();
                            toggleGroup(n.id);
                          }}
                        >
                          {expanded.has(n.id) ? (isZh ? '收起' : 'Hide') : `×${n.stack_count ?? n.children!.length}`}
                        </button>
                      )}
                      <span className="trace-node-name">{n.title}</span>
                      <span className="trace-node-highlight">{n.highlight}</span>
                      <span className="trace-node-facts">
                        <span className={stClass}>{statusLabel(n.status, isZh)}</span>
                        <span>{formatDuration(n.duration_ms)}</span>
                      </span>
                    </div>
                  );
                })}
              </div>

              <div className="trace-graph-controls" aria-label={isZh ? '画布控制' : 'Canvas controls'}>
                <button
                  type="button"
                  title={isZh ? '上一段流程' : 'Pan left'}
                  onClick={() => setViewport(c => ({ ...c, x: c.x + (stageRef.current?.clientWidth ?? 600) * 0.55 }))}
                >
                  ‹
                </button>
                <button
                  type="button"
                  title={isZh ? '下一段流程' : 'Pan right'}
                  onClick={() => setViewport(c => ({ ...c, x: c.x - (stageRef.current?.clientWidth ?? 600) * 0.55 }))}
                >
                  ›
                </button>
                <span className="trace-ctrl-sep" aria-hidden="true" />
                <button
                  type="button"
                  title={isZh ? '缩小' : 'Zoom out'}
                  onClick={() => setViewport(c => ({ ...c, zoom: Math.max(0.25, c.zoom * 0.85) }))}
                >
                  −
                </button>
                <button
                  type="button"
                  title={isZh ? '放大' : 'Zoom in'}
                  onClick={() => setViewport(c => ({ ...c, zoom: Math.min(1.75, c.zoom * 1.18) }))}
                >
                  +
                </button>
                <button
                  type="button"
                  title={isZh ? '返回时间起点' : 'Reset origin'}
                  onClick={() =>
                    setViewport({ x: 28, y: Math.max(40, (stageRef.current?.clientHeight ?? 360) * 0.48 - 155), zoom: 1 })
                  }
                >
                  {isZh ? '起点' : 'Start'}
                </button>
                <span className="trace-ctrl-sep" aria-hidden="true" />
                <button type="button" title={isZh ? '适应画布' : 'Fit view'} onClick={() => fitGraph(false)}>
                  {isZh ? '适应' : 'Fit'}
                </button>
              </div>
            </div>

            {/* Raw Events Table */}
            <div className="trace-raw-view" hidden={mode !== 'raw'}>
              <div className="trace-raw-filters" role="group" aria-label={isZh ? '按事件类型筛选' : 'Filter by event kind'}>
                {rawKinds.map(kind => (
                  <button
                    key={kind}
                    type="button"
                    className={`trace-raw-filter-btn ${rawFilter === kind ? 'active' : ''}`}
                    onClick={() => setRawFilter(kind)}
                  >
                    {rawKindLabel(kind)}
                  </button>
                ))}
              </div>
              <div className="trace-raw-table-wrap">
                <table className="trace-raw-table">
                  <thead>
                    <tr>
                      <th style={{ width: 92 }}>{isZh ? '时间偏移' : 'Offset'}</th>
                      <th style={{ width: 175 }}>{isZh ? '事件标题' : 'Event'}</th>
                      <th>{isZh ? '原始事件 / 摘要' : 'Details'}</th>
                      <th style={{ width: 82, textAlign: 'right' }}>{isZh ? '耗时' : 'Duration'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRawEvents.map(ev => (
                      <tr
                        key={ev.id}
                        className={ev.card_id === selectedId ? 'active' : ''}
                        onClick={() => selectNode(ev.card_id, false)}
                      >
                        <td className="mono">+{formatDuration(ev.offset_ms)}</td>
                        <td>
                          <span
                            className="trace-raw-dot"
                            style={{ background: RAW_KIND_COLORS[ev.kind] ?? 'var(--trace-connector)' }}
                          />
                          <strong>{ev.title}</strong>
                        </td>
                        <td className="mono" style={{ color: 'var(--ink-secondary)' }}>
                          {ev.source_event}
                          {ev.detail_summary ? ` · ${ev.detail_summary}` : ''}
                        </td>
                        <td className="mono" style={{ textAlign: 'right', color: 'var(--ink-muted)' }}>
                          {ev.duration_ms != null ? formatDuration(ev.duration_ms) : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Bottom Waterfall Timeline */}
            <section className="trace-timing-panel" aria-label={isZh ? '执行时间线' : 'Execution timeline'}>
              <div className="trace-timing-header">
                <div className="trace-timing-heading">
                  <h2>{isZh ? '执行时间线' : 'Execution timeline'}</h2>
                  <span>
                    {isZh ? '节点跨度' : 'Span'} {formatDuration(trace.run.extent_ms)}
                  </span>
                </div>
                <div className="trace-timing-axis">
                  <span>0 ms</span>
                  <span>{formatDuration(trace.run.extent_ms / 2)}</span>
                  <span>{formatDuration(trace.run.extent_ms)}</span>
                </div>
              </div>
              <div>
                {layout.nodes.map(({ data: n }) => {
                  const extent = trace.run.extent_ms || 1;
                  const left = Math.min(100, Math.max(0, (n.offset_ms / extent) * 100));
                  const width = Math.min(100 - left, Math.max(0.6, ((n.duration_ms || 0) / extent) * 100));
                  return (
                    <button
                      key={n.id}
                      type="button"
                      className={`trace-timing-row ${n.id === selectedId ? 'active' : ''}`}
                      onClick={() => selectNode(n.id, true)}
                    >
                      <span className="trace-timing-name" title={n.title}>
                        {n.title}
                      </span>
                      <span className="trace-timing-track">
                        <span
                          className={`trace-timing-bar tone-${n.kind} ${n.status === 'failed' ? 'is-failed' : ''}`}
                          style={{ left: `${left.toFixed(2)}%`, width: `${width.toFixed(2)}%` }}
                        />
                      </span>
                      <span className="trace-timing-value">{formatDuration(n.duration_ms)}</span>
                    </button>
                  );
                })}
              </div>
            </section>
          </section>

          {/* Resizable Divider */}
          <div
            className="trace-divider"
            role="separator"
            aria-orientation="vertical"
            aria-label={isZh ? '调整节点详情面板宽度' : 'Resize inspector'}
            tabIndex={0}
            title={isZh ? '拖拽调整宽度，双击重置' : 'Drag to resize, double-click to reset'}
            onPointerDown={onDividerPointerDown}
            onPointerMove={onDividerPointerMove}
            onPointerUp={onDividerPointerUp}
            onDoubleClick={() => setInspectorWidth(clampInspector(window.innerWidth * 0.35))}
          />

          {/* Right: Node Inspector */}
          <aside ref={inspectorRef} className="trace-inspector-col" aria-label={isZh ? '节点详情' : 'Node details'}>
            <div className="trace-inspector-heading">
              <span className="trace-inspector-label">{isZh ? '节点详情' : 'Inspector'}</span>
              {selectedCard && (
                <div className="trace-inspector-selection">
                  <TraceKindIcon kind={selectedCard.kind} size={14} />
                  <strong title={selectedCard.title}>{selectedCard.title}</strong>
                  {selectedCard.kind !== 'run' && (
                    <>
                      <span className={`trace-status-pill ${selectedCard.status}`}>{statusLabel(selectedCard.status, isZh)}</span>
                      <span className="sel-dur">{formatDuration(selectedCard.duration_ms)}</span>
                    </>
                  )}
                </div>
              )}
            </div>

            {selectedCard && (
              <div className="trace-inspector-content">
                {selectedCard.kind === 'run' ? (
                  <RunInspectorBody
                    trace={trace}
                    isZh={isZh}
                    locale={locale}
                    onSelect={id => selectNode(id, true)}
                  />
                ) : (
                  <NodeInspectorBody
                    trace={trace}
                    node={selectedCard}
                    allMap={layout.allMap}
                    expanded={expanded}
                    isZh={isZh}
                    locale={locale}
                    onSelect={id => selectNode(id, true)}
                    onToggle={toggleGroup}
                    onCopy={handleCopy}
                  />
                )}
              </div>
            )}
          </aside>
        </div>
      ) : null}
    </div>
  );
}

function RunInspectorBody({
  trace,
  isZh,
  locale,
  onSelect,
}: {
  trace: TraceProjection;
  isZh: boolean;
  locale: string;
  onSelect: (id: string) => void;
}) {
  const ctxTotalBytes = trace.context_slots.reduce((s, x) => s + x.bytes, 0) || 1;
  const ctxSegments = trace.context_slots.length
    ? trace.context_slots.map(s => ({ color: TONE_CSS[s.tone] ?? 'var(--accent)', value: s.bytes }))
    : [{ color: 'var(--hairline)', value: 1 }];

  const timingTotal = trace.timing_breakdown.reduce((s, x) => s + x.ms, 0) || 1;
  const timingSegments = trace.timing_breakdown.map(t => ({ color: TONE_CSS[t.tone] ?? 'var(--accent)', value: t.ms }));

  const tok = trace.tokens;
  const cacheHitPct = tok.input > 0 ? ((tok.cache_hit / tok.input) * 100).toFixed(1) : '0.0';
  const hasTokens = tok.input + tok.output > 0;
  const inShare = hasTokens ? (100 * Math.sqrt(tok.input)) / (Math.sqrt(tok.input) + Math.sqrt(tok.output)) : 0;
  const cacheBar = tok.input > 0 ? inShare * (tok.cache_hit / tok.input) : 0;
  const missBar = Math.max(0, inShare - cacheBar);
  const outBar = Math.max(0, 100 - inShare);

  const trailCards = trace.cards.filter(c => c.kind !== 'run');

  return (
    <>
      <div className="trace-dashboard">
        {/* 1. Context Composition */}
        <section className="trace-panel-card" aria-label={isZh ? '上下文构成' : 'Context composition'}>
          <div className="trace-panel-head">
            <h3>{isZh ? '上下文构成' : 'Context composition'}</h3>
            <span className="trace-panel-sub">Snapshot</span>
          </div>
          <TraceDonut
            segments={ctxSegments}
            valueText={tok.peak_input != null ? compactNum(tok.peak_input) : formatBytes(ctxTotalBytes, locale)}
            unitText={tok.peak_input != null ? 'Token' : undefined}
            captionText={tok.peak_input != null ? (isZh ? '峰值输入' : 'Peak input') : isZh ? '初始装配' : 'Initial seed'}
          />
          <p className="trace-donut-label">
            {isZh ? 'command-snapshot 装配与输入构成' : 'Snapshot assembly & request payload'}
          </p>
          <dl className="trace-slot-list">
            {trace.context_slots.length ? (
              trace.context_slots.map((slot, idx) => (
                <div key={idx} className="trace-slot-row">
                  <dt title={slot.label}>
                    <span className="trace-swatch" style={{ background: TONE_CSS[slot.tone] ?? 'var(--sand)' }} />
                    {slot.label}
                  </dt>
                  <dd>
                    <span>{formatBytes(slot.bytes, locale)}</span>
                    <span className="pct">{((slot.bytes / ctxTotalBytes) * 100).toFixed(1)}%</span>
                  </dd>
                </div>
              ))
            ) : (
              <p style={{ margin: '8px 0 0', fontSize: '0.74rem', color: 'var(--ink-muted)' }}>
                {isZh ? '该历史运行未记录快照装配明细。' : 'No command-snapshot parts recorded for this run.'}
              </p>
            )}
          </dl>
        </section>

        {/* 2. Timing + Token Distribution */}
        <div className="trace-perf-stack">
          <section className="trace-panel-card" aria-label={isZh ? '响应与耗时' : 'Timing breakdown'}>
            <div className="trace-panel-head">
              <h3>{isZh ? '响应与耗时' : 'Timing'}</h3>
              <span className="trace-panel-sub">
                {trace.metrics.model_calls} {isZh ? '轮调用' : 'calls'}
              </span>
            </div>
            <TraceDonut
              segments={timingSegments}
              valueText={formatDuration(trace.run.duration_ms ?? trace.run.extent_ms)}
              captionText={isZh ? '累计运行耗时' : 'Total duration'}
            />
            <p className="trace-donut-label">{isZh ? '缓冲 HTTP 传输 · 暂无 TTFT' : 'Buffered HTTP · No TTFT'}</p>
            <dl className="trace-slot-list">
              {trace.timing_breakdown.map(seg => (
                <div key={seg.key} className="trace-slot-row">
                  <dt>
                    <span className="trace-swatch" style={{ background: TONE_CSS[seg.tone] ?? 'var(--accent)' }} />
                    {seg.label}
                  </dt>
                  <dd>
                    <span>{formatDuration(seg.ms)}</span>
                    <span className="pct">{((seg.ms / timingTotal) * 100).toFixed(1)}%</span>
                  </dd>
                </div>
              ))}
            </dl>
          </section>

          <section className="trace-panel-card" aria-label={isZh ? 'Token 分布' : 'Token usage'}>
            <div className="trace-panel-head">
              <h3>{isZh ? 'Token 分布' : 'Token usage'}</h3>
              <span className="trace-panel-sub">
                {isZh ? `缓存 ${cacheHitPct}%` : `Cache ${cacheHitPct}%`}
              </span>
            </div>
            <p className="trace-token-total">
              {formatNum(tok.total, locale)}
              <small>Token</small>
            </p>
            {hasTokens && (
              <div className="trace-token-bar" title={isZh ? '缓存命中 / 未命中 / 输出' : 'Cache hit / miss / output'}>
                <span style={{ width: `${cacheBar.toFixed(1)}%`, background: 'var(--accent)' }} />
                <span style={{ width: `${missBar.toFixed(1)}%`, background: 'var(--ochre)' }} />
                <span style={{ width: `${outBar.toFixed(1)}%`, background: 'var(--ink-muted)' }} />
              </div>
            )}
            <dl className="trace-token-split">
              <div>
                <dt>
                  <span className="trace-swatch" style={{ background: 'var(--accent)' }} />
                  {isZh ? '输入' : 'Input'}
                </dt>
                <dd>
                  {formatNum(tok.input, locale)}
                  <small>
                    {isZh ? '缓存' : 'Cached'} {formatNum(tok.cache_hit, locale)}
                  </small>
                </dd>
              </div>
              <div>
                <dt>
                  <span className="trace-swatch" style={{ background: 'var(--ink-muted)' }} />
                  {isZh ? '输出' : 'Output'}
                </dt>
                <dd>
                  {formatNum(tok.output, locale)}
                  <small>
                    {isZh ? '思考' : 'Reasoning'} {formatNum(tok.reasoning, locale)} · {isZh ? '正文' : 'Text'}{' '}
                    {formatNum(tok.text, locale)}
                  </small>
                </dd>
              </div>
            </dl>
          </section>
        </div>

        {/* 3. Model & Tool Summary */}
        <section className="trace-panel-card" aria-label={isZh ? '模型情况' : 'Model & tool summary'}>
          <div className="trace-panel-head">
            <h3>{isZh ? '模型情况' : 'Model details'}</h3>
          </div>
          <dl className="trace-kv">
            <div className="trace-kv-row">
              <dt>{isZh ? '缓存命中' : 'Cache hit'}</dt>
              <dd>{formatNum(tok.cache_hit, locale)} Token</dd>
            </div>
            <div className="trace-kv-row">
              <dt>{isZh ? '缓存未命中' : 'Cache miss'}</dt>
              <dd>{formatNum(tok.cache_miss, locale)} Token</dd>
            </div>
            <div className="trace-kv-row">
              <dt>{isZh ? '模型 / 供应商' : 'Model'}</dt>
              <dd className="mono">
                {trace.run.model ?? '—'}
                {trace.run.provider ? ` · ${trace.run.provider}` : ''}
              </dd>
            </div>
            <div className="trace-kv-row">
              <dt>{isZh ? '权限模式' : 'Permission'}</dt>
              <dd className="mono">{trace.run.permission ?? '—'}</dd>
            </div>
            <div className="trace-kv-row">
              <dt>{isZh ? '模型调用 / 重试' : 'Calls / Retries'}</dt>
              <dd>
                {trace.metrics.model_calls} / {trace.metrics.retries}
              </dd>
            </div>
            <div className="trace-kv-row">
              <dt>{isZh ? '预算状态' : 'Budget'}</dt>
              <dd>{budgetLabel(trace.metrics.budget_status, isZh)}</dd>
            </div>
          </dl>

          {trace.skills.length > 0 && (
            <div className="trace-named-group">
              <div className="trace-named-head">
                <span>{isZh ? 'Skill 装配' : 'Skills'}</span>
                <strong>{trace.skills.length}</strong>
              </div>
              <ul className="trace-named-list">
                {trace.skills.map(skill => (
                  <li key={skill.name}>
                    <span>{skill.name}</span>
                    <span>{skill.revision != null ? `rev ${skill.revision}` : isZh ? '快照锁定' : 'locked'}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {trace.tool_summary.length > 0 && (
            <div className="trace-named-group">
              <div className="trace-named-head">
                <span>{isZh ? 'Tool 调用' : 'Tool calls'}</span>
                <strong>
                  {trace.metrics.tool_calls} {isZh ? '次' : ''}
                </strong>
              </div>
              <ul className="trace-named-list">
                {trace.tool_summary.map(tool => (
                  <li key={tool.name}>
                    <span>{tool.name}</span>
                    <span>
                      ×{tool.count}
                      {tool.errors > 0 ? ` (${tool.errors} err)` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>

        {/* 4. Call Trail */}
        <section className="trace-panel-card" aria-label={isZh ? '调用轨迹' : 'Call trail'}>
          <div className="trace-panel-head">
            <h3>{isZh ? '调用轨迹' : 'Invocation trail'}</h3>
            <span className="trace-panel-sub">{isZh ? '点击定位' : 'Jump'}</span>
          </div>
          {trailCards.length === 0 ? (
            <p style={{ margin: 0, fontSize: '0.74rem', color: 'var(--ink-muted)' }}>
              {isZh ? '暂无步骤记录' : 'No steps recorded yet.'}
            </p>
          ) : (
            <ol className="trace-trail-list">
              {trailCards.map(card => {
                const iconClass =
                  card.kind === 'model'
                    ? 'model'
                    : card.kind === 'tool'
                      ? 'tool'
                      : card.status === 'failed'
                        ? 'error'
                        : 'other';
                return (
                  <li key={card.id} className="trace-trail-item">
                    <span className={`trace-trail-icon ${iconClass}`}>
                      <TraceKindIcon kind={card.kind === 'tool' && card.status === 'succeeded' ? 'check' : card.kind} size={12} />
                    </span>
                    <div className="trace-trail-body">
                      <button type="button" className="trace-trail-link" onClick={() => onSelect(card.id)}>
                        {card.title}
                      </button>
                      <span className="trace-trail-sub">{card.highlight}</span>
                      <span className={`trace-trail-status ${card.status === 'failed' ? 'err' : ''}`}>
                        {statusLabel(card.status, isZh)} · {formatDuration(card.duration_ms)}
                      </span>
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
        </section>
      </div>

      {/* Publication & Delivery Summary */}
      <section className="trace-panel-card" aria-label={isZh ? '交付与发布状态' : 'Publication status'}>
        <div className="trace-panel-head">
          <h3>{isZh ? '交付与发布状态' : 'Publication & result'}</h3>
          <span
            className={`trace-status-pill ${
              trace.publication.blocked_without_delivery
                ? 'failed'
                : trace.publication.any_delivered
                  ? 'succeeded'
                  : trace.run.status
            }`}
          >
            {trace.publication.primary?.state ?? trace.run.raw_status}
          </span>
        </div>
        {trace.publication.result_body_excerpt && (
          <p style={{ margin: '0 0 10px', fontSize: '0.76rem', color: 'var(--ink-secondary)', lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>
            {trace.publication.result_body_excerpt.slice(0, 360)}
            {trace.publication.result_body_excerpt.length > 360 ? '…' : ''}
          </p>
        )}
        <dl className="trace-kv">
          {trace.publication.primary && (
            <div className="trace-kv-row">
              <dt>{isZh ? '发布类型' : 'Purpose'}</dt>
              <dd className="mono">{trace.publication.primary.purpose}</dd>
            </div>
          )}
          {trace.publication.plan_id && (
            <div className="trace-kv-row">
              <dt>Plan ID</dt>
              <dd className="mono">{trace.publication.plan_id}</dd>
            </div>
          )}
          {trace.run.final_head_sha && (
            <div className="trace-kv-row">
              <dt>Final HEAD</dt>
              <dd className="mono">{trace.run.final_head_sha.slice(0, 12)}</dd>
            </div>
          )}
          {trace.publication.primary?.remoteUrl && (
            <div className="trace-kv-row">
              <dt>{isZh ? '远端回执' : 'Remote URL'}</dt>
              <dd className="mono">
                <a href={trace.publication.primary.remoteUrl} target="_blank" rel="noreferrer" style={{ color: 'var(--accent-ink)' }}>
                  {trace.publication.primary.remoteUrl}
                </a>
              </dd>
            </div>
          )}
        </dl>
      </section>
    </>
  );
}

function NodeInspectorBody({
  trace,
  node,
  allMap,
  expanded,
  isZh,
  locale,
  onSelect,
  onToggle,
  onCopy,
}: {
  trace: TraceProjection;
  node: TraceCard;
  allMap: Map<string, TraceCard>;
  expanded: Set<string>;
  isZh: boolean;
  locale: string;
  onSelect: (id: string) => void;
  onToggle: (id: string) => void;
  onCopy: (text: string) => void;
}) {
  const copyLabel = isZh ? '复制' : 'Copy';
  const linkedTools = (node.invocations ?? []).map(id => allMap.get(id)).filter((v): v is TraceCard => Boolean(v));

  return (
    <>
      <div className="trace-selected-result">{node.highlight}</div>

      {node.kind === 'model' && (
        <div className="trace-dashboard">
          <section className="trace-panel-card">
            <div className="trace-panel-head">
              <h3>{isZh ? '本轮响应' : 'Response'}</h3>
              <span className="trace-panel-sub">{node.http_status ? `HTTP ${node.http_status}` : node.raw_status}</span>
            </div>
            <TraceDonut
              segments={[{ color: node.status === 'failed' ? 'var(--danger)' : 'var(--accent)', value: Math.max(1, node.duration_ms) }]}
              valueText={formatDuration(node.duration_ms)}
              captionText={isZh ? '模型调用耗时' : 'Response time'}
            />
            <dl className="trace-kv">
              <div className="trace-kv-row">
                <dt>{isZh ? '模型' : 'Model'}</dt>
                <dd className="mono">{node.model ?? trace.run.model ?? '—'}</dd>
              </div>
              {node.finish_reason && (
                <div className="trace-kv-row">
                  <dt>{isZh ? '结束原因' : 'Finish'}</dt>
                  <dd className="mono">{node.finish_reason}</dd>
                </div>
              )}
              {node.output_budget != null && (
                <div className="trace-kv-row">
                  <dt>{isZh ? '输出预算' : 'Output budget'}</dt>
                  <dd>{formatNum(node.output_budget, locale)} Token</dd>
                </div>
              )}
              {node.body_chars != null && (
                <div className="trace-kv-row">
                  <dt>{isZh ? '请求体积' : 'Request size'}</dt>
                  <dd>{formatBytes(node.body_chars, locale)}</dd>
                </div>
              )}
              {(node.retries ?? 0) > 0 && (
                <div className="trace-kv-row">
                  <dt>{isZh ? '重试次数' : 'Retries'}</dt>
                  <dd style={{ color: 'var(--danger)' }}>{node.retries}</dd>
                </div>
              )}
            </dl>
          </section>

          {node.tokens && (
            <section className="trace-panel-card">
              <div className="trace-panel-head">
                <h3>{isZh ? '本轮 Token' : 'Step Tokens'}</h3>
                <span className="trace-panel-sub">
                  {isZh ? '缓存' : 'Cache'}{' '}
                  {node.tokens.input > 0 ? `${((node.tokens.cache_hit / node.tokens.input) * 100).toFixed(1)}%` : '0%'}
                </span>
              </div>
              <p className="trace-token-total">
                {formatNum(node.tokens.total, locale)}
                <small>Token</small>
              </p>
              {node.tokens.input + node.tokens.output > 0 && (
                <div className="trace-token-bar">
                  <span
                    style={{
                      width: `${((100 * Math.sqrt(node.tokens.input)) / (Math.sqrt(node.tokens.input) + Math.sqrt(node.tokens.output))).toFixed(1)}%`,
                      background: 'var(--accent)',
                    }}
                  />
                  <span
                    style={{
                      width: `${((100 * Math.sqrt(node.tokens.output)) / (Math.sqrt(node.tokens.input) + Math.sqrt(node.tokens.output))).toFixed(1)}%`,
                      background: 'var(--ink-muted)',
                    }}
                  />
                </div>
              )}
              <dl className="trace-token-split">
                <div>
                  <dt>
                    <span className="trace-swatch" style={{ background: 'var(--accent)' }} />
                    {isZh ? '输入' : 'Input'}
                  </dt>
                  <dd>
                    {formatNum(node.tokens.input, locale)}
                    <small>
                      {isZh ? '命中' : 'Cached'} {formatNum(node.tokens.cache_hit, locale)}
                    </small>
                  </dd>
                </div>
                <div>
                  <dt>
                    <span className="trace-swatch" style={{ background: 'var(--ink-muted)' }} />
                    {isZh ? '输出' : 'Output'}
                  </dt>
                  <dd>
                    {formatNum(node.tokens.output, locale)}
                    <small>
                      {isZh ? '思考' : 'Reasoning'} {formatNum(node.tokens.reasoning, locale)} · {isZh ? '正文' : 'Text'}{' '}
                      {formatNum(node.tokens.text, locale)}
                    </small>
                  </dd>
                </div>
              </dl>
            </section>
          )}
        </div>
      )}

      {node.reasoning && (
        <CodeBlock
          title={isZh ? '模型思考 (Reasoning)' : 'Model reasoning'}
          meta={node.tokens?.reasoning ? `${formatNum(node.tokens.reasoning, locale)} Token` : 'raw_excerpt'}
          content={node.reasoning}
          isReasoning
          onCopy={onCopy}
          copyLabel={copyLabel}
        />
      )}

      {linkedTools.length > 0 && (
        <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h3 style={{ margin: 0, fontSize: '0.8125rem', fontWeight: 600 }}>
              {isZh ? `本轮调用工具 · ${linkedTools.length} 项` : `Tool calls · ${linkedTools.length}`}
            </h3>
            <span style={{ fontSize: '0.72rem', color: 'var(--ink-muted)' }}>
              {linkedTools.length > 1 ? (isZh ? '同轮调度' : 'Batched') : isZh ? '单次调用' : 'Single'}
            </span>
          </div>
          {linkedTools.map(tool => (
            <article key={tool.id} className="trace-invocation-card">
              <div className="trace-invocation-head">
                <strong>{tool.title}</strong>
                <span className={`trace-status-pill ${tool.status}`}>
                  {statusLabel(tool.status, isZh)} · {formatDuration(tool.duration_ms)}
                </span>
              </div>
              <div className="mono" style={{ fontSize: '0.72rem', color: 'var(--ink-muted)' }}>
                {tool.tool_name ?? tool.id}
              </div>
              {tool.args !== undefined && (
                <pre className="trace-code-pre" style={{ maxHeight: 110, border: '1px solid var(--hairline)', borderRadius: 6 }}>
                  {typeof tool.args === 'string' ? tool.args : JSON.stringify(tool.args, null, 2)}
                </pre>
              )}
              <button type="button" className="trace-invocation-jump" onClick={() => onSelect(tool.id)}>
                {isZh ? '查看工具执行节点 →' : 'Inspect tool node →'}
              </button>
            </article>
          ))}
        </section>
      )}

      {node.error && (
        <CodeBlock
          title={isZh ? '错误详情' : 'Error'}
          meta={node.raw_status}
          content={node.error}
          onCopy={onCopy}
          copyLabel={copyLabel}
        />
      )}

      {node.args !== undefined && (
        <CodeBlock
          title={isZh ? '输入参数 (args)' : 'Arguments'}
          meta={node.args_chars != null ? `${formatNum(node.args_chars, locale)} chars` : null}
          content={typeof node.args === 'string' ? node.args : JSON.stringify(node.args, null, 2)}
          onCopy={onCopy}
          copyLabel={copyLabel}
        />
      )}

      {node.input_excerpt && (
        <CodeBlock
          title={isZh ? '请求载荷摘要 (body_excerpt)' : 'Request excerpt'}
          meta={node.body_chars != null ? `${formatNum(node.body_chars, locale)} chars · bounded` : 'bounded'}
          content={node.input_excerpt}
          onCopy={onCopy}
          copyLabel={copyLabel}
        />
      )}

      {node.output_excerpt && (
        <CodeBlock
          title={node.kind === 'tool' ? (isZh ? '工具返回摘要 (output_excerpt)' : 'Tool output') : isZh ? '输出摘要' : 'Output excerpt'}
          meta={[
            node.result_chars != null ? `${formatNum(node.result_chars, locale)} chars` : null,
            node.truncated ? (isZh ? '已截断' : 'truncated') : null,
            node.sha256 ? `sha256:${node.sha256}` : null,
          ]
            .filter(Boolean)
            .join(' · ')}
          content={node.output_excerpt}
          onCopy={onCopy}
          copyLabel={copyLabel}
        />
      )}

      {node.detail && Object.keys(node.detail).length > 0 && (
        <CodeBlock
          title={isZh ? '结构化事件属性' : 'Structured attributes'}
          meta="trace.jsonl"
          content={JSON.stringify(node.detail, null, 2)}
          onCopy={onCopy}
          copyLabel={copyLabel}
        />
      )}

      {node.children && node.children.length > 0 && (
        <section className="trace-panel-card">
          <div className="trace-panel-head">
            <h3>
              {isZh ? `聚合内部步骤 · ${node.children.length}` : `Grouped steps · ${node.children.length}`}
            </h3>
            <button type="button" className="trace-copy-btn" onClick={() => onToggle(node.id)}>
              {expanded.has(node.id) ? (isZh ? '在图中收起' : 'Collapse') : isZh ? '在图中展开' : 'Expand'}
            </button>
          </div>
          <div>
            {node.children.map(child => (
              <button key={child.id} type="button" className="trace-member-btn" onClick={() => onSelect(child.id)}>
                <span>
                  {child.title} · <span style={{ color: 'var(--ink-muted)' }}>{child.highlight}</span>
                </span>
                <small>
                  {statusLabel(child.status, isZh)} · {formatDuration(child.duration_ms)}
                </small>
              </button>
            ))}
          </div>
        </section>
      )}

      <section className="trace-panel-card">
        <div className="trace-panel-head">
          <h3>{isZh ? '节点属性' : 'Metadata'}</h3>
        </div>
        <dl className="trace-kv">
          <div className="trace-kv-row">
            <dt>{isZh ? '节点 ID' : 'Node ID'}</dt>
            <dd className="mono">{node.id}</dd>
          </div>
          <div className="trace-kv-row">
            <dt>{isZh ? '归属父节点' : 'Parent'}</dt>
            <dd className="mono">{node.parent_id ?? 'run-root'}</dd>
          </div>
          <div className="trace-kv-row">
            <dt>{isZh ? '相对起点' : 'Offset'}</dt>
            <dd className="mono">+{formatDuration(node.offset_ms)}</dd>
          </div>
          <div className="trace-kv-row">
            <dt>{isZh ? '持续耗时' : 'Duration'}</dt>
            <dd className="mono">{formatDuration(node.duration_ms)}</dd>
          </div>
          {node.exit_code != null && (
            <div className="trace-kv-row">
              <dt>Exit Code</dt>
              <dd className="mono">{node.exit_code}</dd>
            </div>
          )}
          <div className="trace-kv-row">
            <dt>{isZh ? '映射原始事件' : 'Source events'}</dt>
            <dd className="mono">{node.source_events.join(', ')}</dd>
          </div>
        </dl>
      </section>
    </>
  );
}
