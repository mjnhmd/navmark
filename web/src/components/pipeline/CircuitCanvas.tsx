import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  PIPELINE_ACTIVE_STAGES,
  formatRelativeTime,
  type EntityLineage,
  type PipelineActiveStage,
  type PipelineCardItem,
  type PipelineOverviewSnapshot,
  type PipelineSelection,
  type PipelineTopicAsset,
} from '../../pipeline/pipelineData';
import { statusLabel } from '../../labels';
import { useI18n, type I18nContextValue } from '../../i18n';
import { PlanetAnchor } from '../../universe/context';
import { hash, itemNodeId } from '../../universe/model';

const PROJECT_DOT_CLASSES = [
  'po-proj-dot po-proj-dot-accent',
  'po-proj-dot po-proj-dot-ok',
  'po-proj-dot po-proj-dot-purple',
  'po-proj-dot po-proj-dot-warn',
  'po-proj-dot po-proj-dot-orange',
] as const;

function projectDotClass(projectKey: string): string {
  return PROJECT_DOT_CLASSES[hash(projectKey) % PROJECT_DOT_CLASSES.length] ?? PROJECT_DOT_CLASSES[0];
}

function entityMatchesProject(
  entity: { projectKey: string | null; projectKeys: string[] },
  projectKey: string,
): boolean {
  return entity.projectKey === projectKey || entity.projectKeys.includes(projectKey);
}

export interface WikiFacetState {
  codeRefs: boolean;
  hits7d: boolean;
  freshness: boolean;
}

export interface CircuitCanvasProps {
  snapshot: PipelineOverviewSnapshot;
  selection: PipelineSelection;
  lineage: EntityLineage;
  wireFocusActive: boolean;
  pulseSerial: number;
  pulseRunning: boolean;
  selectedProjectKey?: string | null;
  highlightProjectKey?: string | null;
  graphNodeIds?: ReadonlySet<string> | null;
  onSelect: (selection: PipelineSelection, activateFocus?: boolean) => void;
  onPulseStateChange: (running: boolean, statusText: string) => void;
  onUndoStep: (stepId: number, label: string) => void;
}

interface Point {
  x: number;
  y: number;
}

type WireTone = 'accent' | 'orange' | 'ok' | 'warn' | 'slate';

interface WireDescriptor {
  id: string;
  tone: WireTone;
  d: string;
  tick: boolean;
  slow?: boolean;
  dashed?: boolean;
  returnBus?: boolean;
  label?: {
    text: string;
    x: number;
    y: number;
    width: number;
  };
}

interface WireLayout {
  width: number;
  height: number;
  wires: WireDescriptor[];
}

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

function roundedOrthogonalPath(pts: Point[], radius = 6): string {
  if (pts.length < 2) return '';
  const first = pts[0];
  if (!first) return '';
  const clean: Point[] = [first];
  for (let i = 1; i < pts.length; i += 1) {
    const pt = pts[i];
    const prev = clean[clean.length - 1];
    if (pt && prev && Math.hypot(pt.x - prev.x, pt.y - prev.y) > 1) {
      clean.push(pt);
    }
  }
  if (clean.length < 2) return '';
  let d = `M ${clean[0]!.x.toFixed(1)} ${clean[0]!.y.toFixed(1)}`;
  for (let i = 1; i < clean.length - 1; i += 1) {
    const p0 = clean[i - 1]!;
    const p1 = clean[i]!;
    const p2 = clean[i + 1]!;
    const v1x = p1.x - p0.x;
    const v1y = p1.y - p0.y;
    const v2x = p2.x - p1.x;
    const v2y = p2.y - p1.y;
    const d1 = Math.hypot(v1x, v1y);
    const d2 = Math.hypot(v2x, v2y);
    if (d1 < 0.1 || d2 < 0.1) continue;
    const r = Math.min(radius, d1 / 2, d2 / 2);
    const sx = p1.x - (v1x / d1) * r;
    const sy = p1.y - (v1y / d1) * r;
    const ex = p1.x + (v2x / d2) * r;
    const ey = p1.y + (v2y / d2) * r;
    d += ` L ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`;
  }
  const last = clean[clean.length - 1]!;
  d += ` L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
  return d;
}

function estimateTagWidth(text: string): number {
  let width = 14;
  for (const ch of Array.from(text)) {
    width += /[\u4e00-\u9fff]/.test(ch) ? 10.6 : 6.2;
  }
  return width;
}

function toneCssVar(tone: WireTone): string {
  switch (tone) {
    case 'orange':
      return 'var(--signal-orange)';
    case 'ok':
      return 'var(--ok)';
    case 'warn':
      return 'var(--warn)';
    case 'slate':
      return 'var(--slate)';
    default:
      return 'var(--accent)';
  }
}

function markerUrlFor(tone: WireTone): string {
  return `url(#po-arr-${tone})`;
}

function topicTone(
  topic: PipelineTopicAsset,
  t: I18nContextValue['t'],
): { text: string; tone: WireTone } {
  if (topic.verification === 'conflicted') return { text: t('po.badge.docConflict'), tone: 'orange' };
  if (topic.summaryStale || topic.needsCompile) return { text: t('po.badge.needsRecompile'), tone: 'warn' };
  return { text: t('po.badge.verified'), tone: 'ok' };
}

function formatPct(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  return `${(rate * 100).toFixed(1)}%`;
}

function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const rel = formatRelativeTime(iso);
  if (rel.length <= 8) return rel;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return rel.slice(0, 8);
  const d = new Date(parsed);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function CircuitCanvas({
  snapshot,
  selection,
  lineage,
  wireFocusActive,
  pulseSerial,
  pulseRunning,
  selectedProjectKey = null,
  highlightProjectKey = null,
  graphNodeIds = null,
  onSelect,
  onPulseStateChange,
  onUndoStep,
}: CircuitCanvasProps) {
  const boardRef = useRef<HTMLDivElement>(null);
  const pulseLayerRef = useRef<SVGGElement>(null);
  const pulseRunIdRef = useRef(0);
  const { t } = useI18n();
  const [wireLayout, setWireLayout] = useState<WireLayout>({ width: 0, height: 0, wires: [] });
  const [pulseHits, setPulseHits] = useState<ReadonlySet<string>>(() => new Set());
  const [facets, setFacets] = useState<WikiFacetState>({
    codeRefs: true,
    hits7d: true,
    freshness: true,
  });

  const activeFilterKey = selectedProjectKey ?? null;
  const activeHighlightKey = highlightProjectKey ?? activeFilterKey;

  const featuredTopics = useMemo(() => {
    if (activeFilterKey) {
      const matched = snapshot.knowledge.allTopics.filter((t) => t.projectKey === activeFilterKey);
      if (matched.length > 0) return matched.slice(0, 4);
    }
    return snapshot.knowledge.featuredTopics.slice(0, 4);
  }, [activeFilterKey, snapshot.knowledge.allTopics, snapshot.knowledge.featuredTopics]);

  const highlightedWires = useMemo(
    () => new Set(lineage.wireIds),
    [lineage.wireIds],
  );

  const selectedStationId = useMemo((): string | null => {
    switch (selection.type) {
      case 'source':
        return selection.id;
      case 'triage':
      case 'inbox-event':
        return 'triage';
      case 'stage':
        return `stage-${selection.id}`;
      case 'item': {
        const hit = snapshot.processing.allItems.find((it) => it.id === selection.id);
        return hit ? `stage-${hit.status}` : null;
      }
      case 'rack':
        return 'rack';
      case 'archive':
        return 'archive';
      case 'noise':
        return 'noise';
      case 'distiller':
      case 'rule':
        return 'distiller';
      case 'wiki':
        return 'wiki';
      case 'topic':
        return `topic-${selection.id}`;
    }
  }, [selection, snapshot.processing.allItems]);

  const measureWires = useCallback(() => {
    if (typeof window === 'undefined') return;
    const board = boardRef.current;
    if (!board) return;
    const width = board.scrollWidth;
    const height = board.scrollHeight;
    if (width < 100 || height < 100) return;

    const boardRect = board.getBoundingClientRect();
    const getPort = (name: string): Point | null => {
      const el = board.querySelector(`[data-port="${name}"]`);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        x: Math.round((r.left + r.width / 2 - boardRect.left) * 10) / 10,
        y: Math.round((r.top + r.height / 2 - boardRect.top) * 10) / 10,
      };
    };

    const pSrcG = getPort('src-webhook:out');
    const pSrcD = getPort('src-chat:out');
    const pSrcJ = getPort('src-tracker:out');
    const pTrL1 = getPort('triage:in-l1');
    const pTrL2 = getPort('triage:in-l2');
    const pTrL3 = getPort('triage:in-l3');
    const pTrTop = getPort('triage:in-orange');
    const pTrOut = getPort('triage:out-main');
    const pTrNoise = getPort('triage:out-noise');

    const pDevTop = getPort('dev:in-orange');
    const pDevIn = getPort('dev:in');
    const pDevOut = getPort('dev:out');
    const pDevR1 = getPort('dev:rack-1');
    const pDevR2 = getPort('dev:rack-2');
    const pPtIn = getPort('pt:in');
    const pPtOut = getPort('pt:out');
    const pTestIn = getPort('test:in');
    const pTestOut = getPort('test:out');
    const pPrIn = getPort('pr:in');
    const pPrOut = getPort('pr:out');

    const pRackU1 = getPort('rack:up-1');
    const pRackU2 = getPort('rack:up-2');
    const pRackWiki = getPort('rack:out-wiki');

    const pArchIn = getPort('archive:in');
    const pArchTop = getPort('archive:out-orange');
    const pArchWiki = getPort('archive:out-wiki');
    const pNoiseIn = getPort('noise:in-bottom');

    const pDistIn = getPort('distiller:in-right');
    const pDistOut = getPort('distiller:out-left');
    const pDistDev = getPort('distiller:out-dev');

    const pWikiIn = getPort('wiki:in-top');
    const pWikiBus = getPort('wiki:out-bus');

    if (
      !pSrcG || !pSrcD || !pSrcJ || !pTrL1 || !pTrL2 || !pTrL3 || !pTrTop || !pTrOut || !pTrNoise
      || !pDevTop || !pDevIn || !pDevOut || !pDevR1 || !pDevR2
      || !pPtIn || !pPtOut || !pTestIn || !pTestOut || !pPrIn || !pPrOut
      || !pRackU1 || !pRackU2 || !pRackWiki
      || !pArchIn || !pArchTop || !pArchWiki || !pNoiseIn
      || !pDistIn || !pDistOut || !pDistDev || !pWikiIn || !pWikiBus
    ) {
      return;
    }

    const archNode = board.querySelector('[data-station="archive"]');
    const archGutterX = archNode
      ? Math.round((archNode.getBoundingClientRect().left - boardRect.left - 6) * 10) / 10
      : pArchIn.x - 6;

    const noiseBusY = pNoiseIn.y + 6.5;
    const wikiFeedY = pWikiIn.y - 9.5;
    const midSrcX = (pSrcG.x + pTrL1.x) / 2;
    const midRackY1 = (pRackU1.y + pDevR1.y) / 2 - 3;
    const midRackY2 = (pRackU2.y + pDevR2.y) / 2 + 3;

    const rawWires: Array<{
      id: string;
      tone: WireTone;
      pts: Point[];
      tick: boolean;
      slow?: boolean;
      dashed?: boolean;
      returnBus?: boolean;
      label?: { text: string; x: number; y: number };
    }> = [
      {
        id: 'w-src-webhook',
        tone: 'accent',
        tick: true,
        pts: [pSrcG, { x: midSrcX, y: pSrcG.y }, { x: midSrcX, y: pTrL1.y }, pTrL1],
      },
      {
        id: 'w-src-chat',
        tone: 'accent',
        tick: true,
        slow: true,
        pts: [pSrcD, { x: midSrcX, y: pSrcD.y }, { x: midSrcX, y: pTrL2.y }, pTrL2],
      },
      {
        id: 'w-src-tracker',
        tone: 'ok',
        tick: true,
        slow: true,
        pts: [pSrcJ, { x: midSrcX, y: pSrcJ.y }, { x: midSrcX, y: pTrL3.y }, pTrL3],
      },
      {
        id: 'w-triage-dev',
        tone: 'accent',
        tick: true,
        pts: [
          pTrOut,
          { x: (pTrOut.x + pDevIn.x) / 2, y: pTrOut.y },
          { x: (pTrOut.x + pDevIn.x) / 2, y: pDevIn.y },
          pDevIn,
        ],
      },
      {
        id: 'w-triage-noise',
        tone: 'slate',
        tick: false,
        dashed: true,
        pts: [pTrNoise, { x: pTrNoise.x, y: noiseBusY }, { x: pNoiseIn.x, y: noiseBusY }, pNoiseIn],
        label: {
          text: t('po.wire.noiseDrain', { count: snapshot.archived.filteredNoiseCount }),
          x: (pTrNoise.x + pNoiseIn.x) / 2 + 22,
          y: noiseBusY,
        },
      },
      { id: 'w-dev-pt', tone: 'accent', tick: true, pts: [pDevOut, pPtIn] },
      { id: 'w-pt-test', tone: 'accent', tick: true, pts: [pPtOut, pTestIn] },
      { id: 'w-test-pr', tone: 'accent', tick: true, pts: [pTestOut, pPrIn] },
      {
        id: 'w-pr-arch',
        tone: 'ok',
        tick: true,
        pts: [
          pPrOut,
          { x: (pPrOut.x + pArchIn.x) / 2, y: pPrOut.y },
          { x: (pPrOut.x + pArchIn.x) / 2, y: pArchIn.y },
          pArchIn,
        ],
      },
      {
        id: 'w-rack-1',
        tone: 'accent',
        tick: true,
        dashed: true,
        pts: [pRackU1, { x: pRackU1.x, y: midRackY1 }, { x: pDevR1.x, y: midRackY1 }, pDevR1],
      },
      {
        id: 'w-rack-2',
        tone: 'warn',
        tick: true,
        dashed: true,
        slow: true,
        pts: [pRackU2, { x: pRackU2.x, y: midRackY2 }, { x: pDevR2.x, y: midRackY2 }, pDevR2],
      },
      {
        id: 'w-arch-orange',
        tone: 'orange',
        tick: true,
        returnBus: true,
        pts: [pArchTop, { x: pArchTop.x, y: pDistIn.y }, pDistIn],
        label: {
          text: t('po.wire.distill'),
          x: (pArchTop.x + pDistIn.x) / 2,
          y: pDistIn.y - 12,
        },
      },
      {
        id: 'w-orange-to-dev',
        tone: 'orange',
        tick: true,
        returnBus: true,
        pts: [
          pDistDev,
          { x: pDistDev.x, y: (pDistDev.y + pDevTop.y) / 2 },
          { x: pDevTop.x, y: (pDistDev.y + pDevTop.y) / 2 },
          pDevTop,
        ],
      },
      {
        id: 'w-orange-to-triage',
        tone: 'orange',
        tick: true,
        returnBus: true,
        pts: [pDistOut, { x: pTrTop.x, y: pDistOut.y }, pTrTop],
        label: {
          text: t('po.wire.ruleInject'),
          x: Math.min(pDistOut.x - 32, (pDistOut.x + pTrTop.x) / 2),
          y: pDistOut.y - 12,
        },
      },
      {
        id: 'w-rack-wiki',
        tone: 'ok',
        tick: true,
        slow: true,
        pts: [
          pRackWiki,
          { x: pRackWiki.x, y: wikiFeedY },
          { x: pWikiIn.x + 10, y: wikiFeedY },
          { x: pWikiIn.x + 10, y: pWikiIn.y },
        ],
      },
      {
        id: 'w-arch-wiki',
        tone: 'ok',
        tick: true,
        slow: true,
        pts: [
          pArchWiki,
          { x: pArchWiki.x, y: pArchWiki.y + 6 },
          { x: archGutterX, y: pArchWiki.y + 6 },
          { x: archGutterX, y: wikiFeedY - 4.5 },
          { x: pWikiIn.x - 10, y: wikiFeedY - 4.5 },
          { x: pWikiIn.x - 10, y: pWikiIn.y },
        ],
      },
    ];

    const firstTopicPort = featuredTopics[0]
      ? getPort(`topic-${featuredTopics[0].id}:in`)
      : null;
    if (firstTopicPort) {
      const topicBusY = firstTopicPort.y - 7.5;
      const stepX = pWikiBus.x + 6;
      for (const topic of featuredTopics) {
        const tp = getPort(`topic-${topic.id}:in`);
        if (!tp) continue;
        const meta = topicTone(topic, t);
        rawWires.push({
          id: `w-wiki-t${topic.id}`,
          tone: meta.tone,
          tick: true,
          slow: topic.verification === 'verified',
          pts: [
            pWikiBus,
            { x: stepX, y: pWikiBus.y },
            { x: stepX, y: topicBusY },
            { x: tp.x, y: topicBusY },
            tp,
          ],
        });
      }
    }

    const wires: WireDescriptor[] = rawWires.map((w) => ({
      id: w.id,
      tone: w.tone,
      d: roundedOrthogonalPath(w.pts, 6),
      tick: w.tick,
      slow: w.slow,
      dashed: w.dashed,
      returnBus: w.returnBus,
      label: w.label
        ? {
            text: w.label.text,
            x: w.label.x,
            y: w.label.y,
            width: estimateTagWidth(w.label.text),
          }
        : undefined,
    }));

    setWireLayout({ width, height, wires });
  }, [featuredTopics, snapshot.archived.filteredNoiseCount, t]);

  useIsomorphicLayoutEffect(() => {
    if (typeof window === 'undefined') return;
    let rafId = window.requestAnimationFrame(() => measureWires());
    const board = boardRef.current;
    let ro: ResizeObserver | null = null;
    if (board && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        window.cancelAnimationFrame(rafId);
        rafId = window.requestAnimationFrame(() => measureWires());
      });
      ro.observe(board);
    }
    const onResize = () => {
      window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => measureWires());
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.cancelAnimationFrame(rafId);
      ro?.disconnect();
      window.removeEventListener('resize', onResize);
    };
  }, [measureWires, snapshot, facets, activeFilterKey]);

  // Live directional signal packet animation across all 5 pillars + top return bus
  useEffect(() => {
    if (pulseSerial <= 0 || typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }
    const runId = pulseRunIdRef.current + 1;
    pulseRunIdRef.current = runId;
    let cancelled = false;
    const timers: number[] = [];

    const flash = (stationId: string, ms = 440) => {
      if (cancelled || pulseRunIdRef.current !== runId) return;
      setPulseHits((prev) => {
        const next = new Set(prev);
        next.add(stationId);
        return next;
      });
      const tid = window.setTimeout(() => {
        setPulseHits((prev) => {
          const next = new Set(prev);
          next.delete(stationId);
          return next;
        });
      }, ms);
      timers.push(tid);
    };

    const animateWire = (
      wireId: string,
      tone: WireTone,
      durationMs: number,
      label?: string,
    ): Promise<void> =>
      new Promise((resolve) => {
        if (cancelled || pulseRunIdRef.current !== runId) {
          resolve();
          return;
        }
        const board = boardRef.current;
        const layer = pulseLayerRef.current;
        const pathEl = board?.querySelector<SVGPathElement>(`#po-path-${wireId}`) ?? null;
        if (!pathEl || !layer || typeof pathEl.getTotalLength !== 'function') {
          if (label) onPulseStateChange(true, label);
          const tid = window.setTimeout(resolve, Math.min(260, durationMs));
          timers.push(tid);
          return;
        }
        if (label) onPulseStateChange(true, label);
        const totalLen = pathEl.getTotalLength();
        const ns = 'http://www.w3.org/2000/svg';
        const g = document.createElementNS(ns, 'g');
        const rect = document.createElementNS(ns, 'rect');
        rect.setAttribute('width', '10');
        rect.setAttribute('height', '10');
        rect.setAttribute('x', '-5');
        rect.setAttribute('y', '-5');
        rect.setAttribute('rx', '2');
        rect.setAttribute('fill', toneCssVar(tone));
        rect.setAttribute('stroke', 'var(--bg)');
        rect.setAttribute('stroke-width', '1.8');
        g.appendChild(rect);
        layer.appendChild(g);

        const start = performance.now();
        const step = (now: number) => {
          if (cancelled || pulseRunIdRef.current !== runId) {
            g.remove();
            resolve();
            return;
          }
          const t = Math.min(1, (now - start) / durationMs);
          const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
          const pt = pathEl.getPointAtLength(totalLen * eased);
          g.setAttribute('transform', `translate(${pt.x.toFixed(1)}, ${pt.y.toFixed(1)})`);
          if (t < 1) {
            window.requestAnimationFrame(step);
          } else {
            g.remove();
            resolve();
          }
        };
        window.requestAnimationFrame(step);
      });

    const run = async () => {
      const topEvent = snapshot.intake.pendingEvents[0] ?? snapshot.intake.recentEvents[0] ?? null;
      const topDev = snapshot.processing.stages.developing[0] ?? snapshot.processing.allItems[0] ?? null;
      const topRule = snapshot.evolution.tierARules[0] ?? snapshot.evolution.activeRules[0] ?? null;
      const firstTopic = featuredTopics[0] ?? null;

      onPulseStateChange(true, t('po.pulse.step1'));
      flash('src-webhook');
      await animateWire(
        'w-src-webhook',
        'accent',
        440,
        t('po.pulse.step1Src', {
          source: topEvent?.trackerKey ?? topEvent?.channelName ?? t('po.pulse.externalSignal'),
        }),
      );
      if (cancelled) return;

      flash('triage');
      await animateWire(
        'w-triage-dev',
        'accent',
        420,
        t('po.pulse.step2', { item: topDev?.id ?? t('po.pulse.mainline') }),
      );
      if (cancelled) return;

      flash('stage-developing');
      flash('rack', 520);
      await Promise.all([
        animateWire(
          'w-rack-1',
          'accent',
          460,
          t('po.pulse.step3', {
            active: snapshot.processing.computeQuota.activeSessions,
            max: snapshot.processing.computeQuota.maxSessions,
          }),
        ),
        animateWire('w-dev-pt', 'accent', 460),
      ]);
      if (cancelled) return;

      flash('stage-pending_test', 260);
      await animateWire('w-pt-test', 'accent', 300, t('po.pulse.step4'));
      if (cancelled) return;

      flash('stage-testing', 260);
      await animateWire('w-test-pr', 'accent', 300);
      if (cancelled) return;

      flash('stage-pending_release', 260);
      await animateWire(
        'w-pr-arch',
        'ok',
        400,
        t('po.pulse.step5', { count: snapshot.processing.counts.recentReleasedCount }),
      );
      if (cancelled) return;

      flash('archive', 480);
      await Promise.all([
        animateWire(
          'w-arch-orange',
          'orange',
          520,
          t('po.pulse.step6'),
        ),
        animateWire('w-arch-wiki', 'ok', 580),
      ]);
      if (cancelled) return;

      flash('distiller', 560);
      flash('wiki', 480);
      const finalHops: Array<Promise<void>> = [
        animateWire(
          'w-orange-to-dev',
          'orange',
          500,
          t('po.pulse.step7', {
            rule: topRule ? `RULE-${topRule.id}` : t('po.pulse.experienceRule'),
            wiki: firstTopic ? t('po.pulse.step7Wiki', { topic: firstTopic.shortKey }) : '',
          }),
        ),
        animateWire('w-orange-to-triage', 'orange', 540),
      ];
      if (firstTopic) {
        finalHops.push(animateWire(`w-wiki-t${firstTopic.id}`, 'ok', 520));
      }
      await Promise.all(finalHops);
      if (cancelled) return;

      flash('triage', 360);
      flash('stage-developing', 360);
      if (firstTopic) flash(`topic-${firstTopic.id}`, 440);

      onPulseStateChange(false, t('po.pulse.done'));
    };

    void run();

    return () => {
      cancelled = true;
      for (const timer of timers) window.clearTimeout(timer);
      if (pulseLayerRef.current) {
        pulseLayerRef.current.innerHTML = '';
      }
    };
  }, [pulseSerial, snapshot, featuredTopics, onPulseStateChange, t]);

  const stationClass = (
    stationId: string,
    extra: string,
    selectedTone: 'accent' | 'orange' | 'ok' | 'warn' = 'accent',
  ): string => {
    const parts = ['po-station', extra];
    if (selectedStationId === stationId) {
      if (selectedTone === 'orange') parts.push('po-station-selected-orange');
      else if (selectedTone === 'ok') parts.push('po-station-selected-ok');
      else if (selectedTone === 'warn') parts.push('po-station-selected-warn');
      else parts.push('po-station-selected');
    }
    if (pulseHits.has(stationId)) {
      parts.push('po-station-pulse-hit');
    }
    return parts.filter(Boolean).join(' ');
  };

  // Top Distiller rule chips: up to 3 active rules + 1 retired tombstone
  const distillerChips = useMemo(() => {
    const prioritize = <T extends { projectKey: string | null; projectKeys: string[] }>(
      list: readonly T[],
    ): T[] => {
      if (!activeFilterKey) return [...list];
      const matched = list.filter((r) => entityMatchesProject(r, activeFilterKey));
      const rest = list.filter((r) => !entityMatchesProject(r, activeFilterKey));
      return [...matched, ...rest];
    };
    const tierA = prioritize(snapshot.evolution.tierARules);
    const tierB = prioritize(snapshot.evolution.tierBRules);
    const active = [
      ...tierA.slice(0, 2),
      ...tierB.slice(0, 1),
    ].slice(0, 3);
    const retired = prioritize(snapshot.evolution.retiredRules).slice(0, 1);
    return [...active, ...retired];
  }, [
    activeFilterKey,
    snapshot.evolution.tierARules,
    snapshot.evolution.tierBRules,
    snapshot.evolution.retiredRules,
  ]);

  const sc = snapshot.evolution.scorecard30d;
  const dual = snapshot.evolution.dualTokens;
  const q = snapshot.processing.computeQuota;
  const p24 = snapshot.archived.pulse24h;

  // Rack live slots (up to 2 active items with agent sessions or dirty workspaces)
  const rackSlots = useMemo(() => {
    const source = activeFilterKey
      ? [
          ...snapshot.processing.allItems.filter((it) => entityMatchesProject(it, activeFilterKey)),
          ...snapshot.processing.allItems.filter((it) => !entityMatchesProject(it, activeFilterKey)),
        ]
      : snapshot.processing.allItems;
    const withThread = source.filter((it) => it.agentSession !== null);
    const fallback = source.filter(
      (it) => it.agentSession === null && (it.dirtyCount > 0 || it.isActiveNow),
    );
    return [...withThread, ...fallback].slice(0, 2);
  }, [activeFilterKey, snapshot.processing.allItems]);

  const stageVisibleByStage = useMemo(() => {
    const out = new Map<PipelineActiveStage, { visible: PipelineCardItem[]; count: number }>();
    for (const stage of PIPELINE_ACTIVE_STAGES) {
      const rawList = snapshot.processing.stages[stage];
      const filtered = activeFilterKey
        ? rawList.filter((it) => entityMatchesProject(it, activeFilterKey))
        : rawList;
      out.set(stage, {
        visible: filtered.slice(0, 2),
        count: activeFilterKey ? filtered.length : snapshot.processing.counts[stage],
      });
    }
    return out;
  }, [activeFilterKey, snapshot.processing.stages, snapshot.processing.counts]);

  const stageVisibleItemIds = useMemo(() => {
    const ids = new Set<string>();
    for (const stage of PIPELINE_ACTIVE_STAGES) {
      const entry = stageVisibleByStage.get(stage);
      if (!entry) continue;
      for (const it of entry.visible) ids.add(it.id);
    }
    return ids;
  }, [stageVisibleByStage]);

  const latestReleased = useMemo(() => {
    if (activeFilterKey) {
      return (
        snapshot.archived.recentReleased.find((r) => entityMatchesProject(r, activeFilterKey))
        ?? null
      );
    }
    return snapshot.archived.recentReleased[0] ?? null;
  }, [activeFilterKey, snapshot.archived.recentReleased]);
  const fallbackUndoStep = p24.recentUndoableSteps[0] ?? null;
  const latestNoise = snapshot.archived.recentNoiseEvents[0] ?? null;

  const wm = snapshot.knowledge.metrics7d;
  const topicsTotal = wm?.topics.total ?? snapshot.knowledge.allTopics.length;
  const topicsCompiled = wm?.topics.compiled ?? snapshot.knowledge.allTopics.filter((t) => !t.needsCompile).length;
  const topicsVerified = wm?.topics.verified ?? snapshot.knowledge.allTopics.filter((t) => t.verification === 'verified').length;
  const topicsStale = wm?.topics.stale ?? snapshot.knowledge.allTopics.filter((t) => t.summaryStale).length;
  const topicsConflicted = wm?.topics.conflicted ?? snapshot.knowledge.allTopics.filter((t) => t.verification === 'conflicted').length;
  const latestRun = snapshot.knowledge.recentRuns[0] ?? null;

  const toggleFacet = (key: keyof WikiFacetState) => {
    setFacets((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const renderedIssueAnchors = new Set<string>();
  const canRenderIssuePlanet = (itemId: string): boolean => {
    if (renderedIssueAnchors.has(itemId)) return false;
    const nodeId = itemNodeId(itemId);
    if (graphNodeIds && !graphNodeIds.has(nodeId)) return false;
    renderedIssueAnchors.add(itemId);
    return true;
  };

  const renderIssueChip = (it: PipelineCardItem) => {
    const isSel = selection.type === 'item' && selection.id === it.id;
    const isProjMatch =
      activeHighlightKey !== null && entityMatchesProject(it, activeHighlightKey);
    const isProjDim = activeHighlightKey !== null && !isProjMatch;
    const cls = [
      'po-issue-chip',
      isSel ? 'po-issue-chip-selected' : '',
      it.isBlocked ? 'po-issue-chip-blocked' : '',
      isProjMatch ? 'po-proj-match' : '',
      isProjDim ? 'po-proj-dim' : '',
    ]
      .filter(Boolean)
      .join(' ');

    const showPlanet = canRenderIssuePlanet(it.id);

    let badgeEl: ReactNode = null;
    if (it.agentSession) {
      if (it.agentSession.status === 'running' || it.agentSession.status === 'queued') {
        badgeEl = <span className="po-badge po-badge-orange po-mono">● Agent</span>;
      } else {
        badgeEl = <span className="po-badge po-badge-warn po-mono">{it.isBlocked ? t('po.chip.blocked') : t('po.chip.waiting')}</span>;
      }
    } else if (it.isBlocked) {
      badgeEl = <span className="po-badge po-badge-orange po-mono">{t('po.chip.blocked')}</span>;
    } else if (it.harvestSummary?.reviewVerdict === 'pass') {
      badgeEl = <span className="po-badge po-badge-ok po-mono">PASS</span>;
    }

    return (
      <button
        key={it.id}
        type="button"
        className={cls}
        onClick={(e) => {
          e.stopPropagation();
          onSelect({ type: 'item', id: it.id }, true);
        }}
      >
        <span className="po-issue-chip-top">
          <span className="po-issue-id-wrap">
            {showPlanet ? <PlanetAnchor id={itemNodeId(it.id)} size={16} /> : null}
            <span className="po-issue-id">{it.id}</span>
          </span>
          {badgeEl}
        </span>
        <span className="po-issue-title" title={it.title}>
          {it.title}
        </span>
        <span className="po-issue-foot">
          <span>{it.projectLabel}</span>
          {it.isBlocked ? (
            <span className="po-tone-orange">{it.blockedReason?.slice(0, 8) ?? t('po.chip.blocked')}</span>
          ) : it.dirtyCount > 0 ? (
            <span className="po-mono po-tone-accent">{t('po.chip.dirty', { count: it.dirtyCount })}</span>
          ) : it.trackerKey ? (
            <span className="po-mono" title={it.trackerKey}>{it.trackerKey}</span>
          ) : null}
        </span>
      </button>
    );
  };

  const distillerCls = stationClass('distiller', 'po-accent-top-orange', 'orange');
  const triageCls = stationClass('triage', 'po-triage-card po-accent-top-accent');
  const rackCls = stationClass('rack', 'po-rack-card po-accent-left-accent');
  const archiveCls = stationClass('archive', 'po-accent-left-ok', 'ok');
  const noiseCls = stationClass('noise', 'po-noise-card po-accent-left-slate');
  const wikiCls = stationClass('wiki', 'po-accent-top-ok', 'ok');

  return (
    <div className="po-circuit-viewport" data-testid="pipeline-circuit-viewport">
      <div className="po-circuit-board" ref={boardRef}>
        {/* Orthogonal PCB SVG Wire Layer */}
        <svg
          className="po-circuit-svg"
          aria-hidden="true"
          viewBox={wireLayout.width > 0 ? `0 0 ${wireLayout.width} ${wireLayout.height}` : undefined}
          width={wireLayout.width || undefined}
          height={wireLayout.height || undefined}
        >
          <defs>
            <marker id="po-arr-accent" viewBox="0 0 8 8" refX="6.5" refY="4" markerWidth="5" markerHeight="5" orient="auto">
              <path d="M1 1.5 L6.5 4 L1 6.5 Z" fill="var(--accent)" />
            </marker>
            <marker id="po-arr-orange" viewBox="0 0 8 8" refX="6.5" refY="4" markerWidth="5.2" markerHeight="5.2" orient="auto">
              <path d="M1 1.5 L6.5 4 L1 6.5 Z" fill="var(--signal-orange)" />
            </marker>
            <marker id="po-arr-ok" viewBox="0 0 8 8" refX="6.5" refY="4" markerWidth="5" markerHeight="5" orient="auto">
              <path d="M1 1.5 L6.5 4 L1 6.5 Z" fill="var(--ok)" />
            </marker>
            <marker id="po-arr-warn" viewBox="0 0 8 8" refX="6.5" refY="4" markerWidth="5" markerHeight="5" orient="auto">
              <path d="M1 1.5 L6.5 4 L1 6.5 Z" fill="var(--warn)" />
            </marker>
            <marker id="po-arr-slate" viewBox="0 0 8 8" refX="6.5" refY="4" markerWidth="5" markerHeight="5" orient="auto">
              <path d="M1 1.5 L6.5 4 L1 6.5 Z" fill="var(--slate)" />
            </marker>
          </defs>

          {wireLayout.wires.map((wire) => {
            const isHi = highlightedWires.has(wire.id);
            const useFocus = wireFocusActive && !pulseRunning;
            const groupCls = useFocus
              ? isHi
                ? 'po-wire-group po-wire-highlighted'
                : 'po-wire-group po-wire-dimmed'
              : isHi
                ? 'po-wire-group po-wire-highlighted'
                : 'po-wire-group';
            const color = toneCssVar(wire.tone);
            const sigCls = wire.returnBus ? 'po-wire-signal po-wire-return' : 'po-wire-signal';
            const tickCls = [
              'po-wire-ticks',
              wire.slow ? 'po-wire-ticks-slow' : '',
              wire.returnBus ? 'po-wire-ticks-return' : '',
              wire.dashed ? 'po-wire-ticks-dashed' : '',
            ]
              .filter(Boolean)
              .join(' ');

            return (
              <g key={wire.id} className={groupCls} data-wire={wire.id}>
                <path className="po-wire-base" d={wire.d} />
                <path
                  id={`po-path-${wire.id}`}
                  className={sigCls}
                  d={wire.d}
                  stroke={color}
                  strokeOpacity={wire.returnBus ? 0.88 : wire.dashed ? 0.78 : 0.68}
                  strokeDasharray={wire.dashed ? '4 4' : undefined}
                  markerEnd={markerUrlFor(wire.tone)}
                />
                {wire.tick ? <path className={tickCls} d={wire.d} stroke={color} /> : null}
                {wire.label ? (
                  <g className="po-wire-label-group">
                    <rect
                      className="po-wire-tag-bg"
                      x={(wire.label.x - wire.label.width / 2).toFixed(1)}
                      y={(wire.label.y - 8).toFixed(1)}
                      width={wire.label.width.toFixed(1)}
                      height="16"
                      rx="2.5"
                      stroke={color}
                      strokeOpacity={0.55}
                    />
                    <text
                      className="po-wire-tag-text"
                      x={wire.label.x.toFixed(1)}
                      y={(wire.label.y + 3.5).toFixed(1)}
                      textAnchor="middle"
                      fill={color}
                    >
                      {wire.label.text}
                    </text>
                  </g>
                ) : null}
              </g>
            );
          })}

          <g ref={pulseLayerRef} />
        </svg>

        {/* ==================== ZONE 0: 04 // 顶部经验闭环返回总线 ==================== */}
        <div className="po-zone-top">
          <div className="po-return-bus-caption">
            <div className="po-bus-pill-banner">
              <span aria-hidden="true">↺</span>
              <span className="po-mono">{t('po.bus.title')}</span>
            </div>
            <div className="po-return-bus-sub">
              {t('po.bus.sub')}
            </div>
          </div>

          <div
            className={distillerCls}
            data-station="distiller"
            role="button"
            tabIndex={0}
            onClick={() => onSelect({ type: 'distiller' }, true)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onSelect({ type: 'distiller' }, true);
              }
            }}
          >
            <span className="po-port po-port-l po-port-orange" data-port="distiller:out-left" style={{ top: '54%' }} />
            <span className="po-port po-port-b po-port-orange" data-port="distiller:out-dev" style={{ left: '12px' }} />
            <span className="po-port po-port-r po-port-orange" data-port="distiller:in-right" style={{ top: '54%' }} />

            <div className="po-station-head">
              <div className="po-station-title">
                <span className="po-dot po-dot-orange" />
                <span>{t('po.distiller.title')}</span>
                <span className="po-station-code">DISTILLER</span>
              </div>
              <div className="po-station-head-right">
                <span className="po-badge po-badge-orange po-mono">
                  {t('po.tier.aInlineCount', { count: snapshot.evolution.tierARules.length })}
                </span>
                <span className="po-badge po-badge-accent po-mono">
                  {t('po.tier.bIndexCount', { count: snapshot.evolution.tierBRules.length })}
                </span>
                <span className="po-badge po-badge-slate po-mono">
                  {t('po.common.retiredCount', { count: snapshot.evolution.retiredRules.length })}
                </span>
              </div>
            </div>

            <div className="po-station-body">
              <div className="po-distiller-rules">
                {distillerChips.length > 0 ? (
                  distillerChips.map((r) => {
                    const isSel = selection.type === 'rule' && selection.id === r.id;
                    const isProjScoped = r.projectKey !== null || r.projectKeys.length > 0;
                    const isProjMatch =
                      activeHighlightKey !== null && entityMatchesProject(r, activeHighlightKey);
                    const isProjDim =
                      activeHighlightKey !== null && isProjScoped && !isProjMatch;
                    if (r.status === 'retired') {
                      const cls = [
                        'po-mini-chip',
                        'po-mini-chip-tombstone',
                        isSel ? 'po-mini-chip-active' : '',
                        isProjMatch ? 'po-proj-match' : '',
                        isProjDim ? 'po-proj-dim' : '',
                      ]
                        .filter(Boolean)
                        .join(' ');
                      return (
                        <button
                          key={r.id}
                          type="button"
                          className={cls}
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelect({ type: 'rule', id: r.id }, true);
                          }}
                        >
                          {t('po.distiller.tombstone', { id: r.id })}
                        </button>
                      );
                    }
                    const cls = [
                      'po-mini-chip',
                      isSel ? 'po-mini-chip-active' : '',
                      isProjMatch ? 'po-proj-match' : '',
                      isProjDim ? 'po-proj-dim' : '',
                    ]
                      .filter(Boolean)
                      .join(' ');
                    const dotCls = r.mountTier === 'inline' ? 'po-dot po-dot-orange' : 'po-dot po-dot-accent';
                    return (
                      <button
                        key={r.id}
                        type="button"
                        className={cls}
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelect({ type: 'rule', id: r.id }, true);
                        }}
                      >
                        <span className={dotCls} />
                        <span className="po-mono">RULE-{r.id}</span>
                        <span className="po-mini-chip-meta">
                          {r.mountTier === 'inline' ? 'A' : 'B'} · +{r.helpedCount}/-{r.hurtCount}
                        </span>
                      </button>
                    );
                  })
                ) : (
                  <span className="po-mini-chip-meta">{t('po.distiller.empty')}</span>
                )}
              </div>

              <div className="po-distiller-metrics">
                <span>
                  30d:{' '}
                  <strong className="po-tone-ok">{t('po.distiller.triagePct', { pct: formatPct(sc?.triage.precisionRate) })}</strong>
                  {' · '}
                  <strong className="po-tone-accent">{t('po.distiller.firstPassPct', { pct: formatPct(sc?.execution.firstPassRate) })}</strong>
                  {' · '}
                  {t('po.distiller.negatives')}{' '}
                  <strong className="po-tone-orange">
                    {sc?.negativeSamples.totalHitsBlocked ?? snapshot.evolution.negativeSamples.length}
                  </strong>
                </span>
                <span className="po-distiller-tokens">
                  Brain{' '}
                  <strong className="po-tone-accent">
                    {dual.brain.pct !== null ? `${dual.brain.pct.toFixed(1)}%` : '—'}
                  </strong>
                  {' ≠ '}
                  Agent{' '}
                  <strong className="po-tone-orange">
                    {dual.agentRuntime.estimated ? '~' : ''}
                    {dual.agentRuntime.pct !== null ? `${dual.agentRuntime.pct.toFixed(1)}%` : '—'}
                  </strong>
                </span>
              </div>
            </div>
          </div>

          <div aria-hidden="true" />
        </div>

        {/* ==================== ZONE 1: MAIN HORIZONTAL SPINE (01 / 02 / 03) ==================== */}
        <div className="po-zone-main">
          {/* COL 1: 01 // 消息进来 Source Bus */}
          <div className="po-source-col">
            <div className="po-col-kicker">
              <span>{t('po.col.intake')}</span>
              <span className="po-kicker-poll">LIVE</span>
            </div>

            <div className="po-source-stack">
              {snapshot.intake.sources.map((src) => {
                const isTracker = src.id === 'src-tracker';
                const accentCls = isTracker ? 'po-source-card po-accent-left-ok' : 'po-source-card po-accent-left-accent';
                const portCls = isTracker ? 'po-port po-port-r po-port-ok' : 'po-port po-port-r po-port-accent';
                const badgeCls = isTracker ? 'po-badge po-badge-ok po-mono' : 'po-badge po-badge-accent po-mono';
                const latestEvt = src.events[0] ?? null;
                const srcStationCls = stationClass(src.id, accentCls);

                return (
                  <div
                    key={src.id}
                    className={srcStationCls}
                    data-station={src.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => onSelect({ type: 'source', id: src.id }, true)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelect({ type: 'source', id: src.id }, true);
                      }
                    }}
                  >
                    <span className={portCls} data-port={`${src.id}:out`} />
                    <div className="po-source-name">
                      <span>{src.label}</span>
                      <span className={badgeCls}>{src.count}</span>
                    </div>
                    <div className="po-source-meta" title={latestEvt?.channelName ?? t('po.source.awaitingSignal')}>
                      {latestEvt?.channelName ?? t('po.source.noSession')}
                    </div>
                    <div
                      className={
                        isTracker
                          ? 'po-source-meta po-source-meta-ok'
                          : latestEvt?.trackerKey
                            ? 'po-source-meta po-mono po-source-meta-accent'
                            : 'po-source-meta'
                      }
                    >
                      {latestEvt?.trackerKey
                        ?? (src.pendingCount > 0
                          ? t('po.source.pendingTriage', { count: src.pendingCount })
                          : latestEvt?.title ?? t('po.source.queueIdle'))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* COL 2: AI Cognitive Triage Router */}
          <div className="po-triage-col">
            <div
              className={triageCls}
              data-station="triage"
              role="button"
              tabIndex={0}
              onClick={() => onSelect({ type: 'triage' }, true)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelect({ type: 'triage' }, true);
                }
              }}
            >
              <span className="po-port po-port-t po-port-orange" data-port="triage:in-orange" style={{ left: '54%' }} />
              <span className="po-port po-port-l po-port-accent" data-port="triage:in-l1" style={{ top: '28%' }} />
              <span className="po-port po-port-l po-port-accent" data-port="triage:in-l2" style={{ top: '50%' }} />
              <span className="po-port po-port-l po-port-ok" data-port="triage:in-l3" style={{ top: '72%' }} />
              <span className="po-port po-port-r po-port-accent" data-port="triage:out-main" style={{ top: '34%' }} />
              <span className="po-port po-port-b po-port-slate" data-port="triage:out-noise" />

              <div className="po-station-head">
                <div className="po-station-title">
                  <span className="po-dot po-dot-accent" />
                  <span>{t('po.triage.title')}</span>
                </div>
                <span className="po-station-code">ROUTER</span>
              </div>

              <div className="po-station-body">
                <div className="po-triage-stats">
                  <div className="po-triage-stat-box">
                    <div className="po-triage-stat-num po-tone-orange">{snapshot.intake.counts.pending}</div>
                    <div className="po-triage-stat-lbl">
                      <span className="po-lbl-full">{t('po.triage.pendingFull')}</span>
                      <span className="po-lbl-short">{t('po.triage.pendingShort')}</span>
                    </div>
                  </div>
                  <div className="po-triage-stat-box">
                    <div className="po-triage-stat-num po-tone-ok">{snapshot.intake.counts.processed}</div>
                    <div className="po-triage-stat-lbl">
                      <span className="po-lbl-full">{t('po.triage.autoFull')}</span>
                      <span className="po-lbl-short">{t('po.triage.autoShort')}</span>
                    </div>
                  </div>
                  <div className="po-triage-stat-box">
                    <div className="po-triage-stat-num po-tone-slate">{snapshot.intake.counts.ignored}</div>
                    <div className="po-triage-stat-lbl">
                      <span className="po-lbl-full">{t('po.triage.noiseFull')}</span>
                      <span className="po-lbl-short">{t('po.triage.noiseShort')}</span>
                    </div>
                  </div>
                </div>

                <div className="po-triage-queue">
                  {snapshot.intake.pendingEvents.length > 0 ? (
                    snapshot.intake.pendingEvents.slice(0, 3).map((ev) => {
                      const kindCls =
                        ev.kind === 'bug'
                          ? 'po-tone-orange'
                          : ev.kind === 'requirement'
                            ? 'po-tone-accent'
                            : 'po-tone-warn';
                      const tag = ev.dispatchedSessionId ? t('po.triage.running') : t('po.triage.queued');
                      return (
                        <button
                          key={ev.id}
                          type="button"
                          className="po-triage-mini-evt"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelect({ type: 'inbox-event', id: ev.id }, true);
                          }}
                        >
                          <span className="po-triage-mini-evt-top">
                            <span className={kindCls}>{ev.trackerKey ?? ev.id.slice(0, 8)}</span>
                            <span className="po-tone-muted">{tag}</span>
                          </span>
                          <span className="po-triage-mini-evt-title" title={ev.title}>
                            {ev.title}
                          </span>
                        </button>
                      );
                    })
                  ) : (
                    <div className="po-triage-mini-evt po-triage-empty">{t('po.triage.queueCleared')}</div>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* COL 3: 02 // 问题处理 — 4 Active Stages + Agent & Worktree Compute Rack */}
          <div className="po-center-col">
            <div className="po-stages-wrap">
              <div className="po-col-kicker">
                <span className="po-kicker-indent">{t('po.col.processing')}</span>
                <span className="po-badge po-badge-orange po-mono">
                  {t('po.focus.blockedCount', { count: snapshot.processing.counts.blockedCount })}
                </span>
              </div>

              <div className="po-stages-row">
                {PIPELINE_ACTIVE_STAGES.map((stage: PipelineActiveStage) => {
                  const stageBucket = stageVisibleByStage.get(stage);
                  const visible = stageBucket?.visible ?? [];
                  const stageCount = stageBucket?.count ?? snapshot.processing.counts[stage];
                  const hiddenCount = Math.max(0, stageCount - visible.length);
                  const accentCls =
                    stage === 'developing'
                      ? 'po-stage-card po-accent-top-accent'
                      : stage === 'pending_release'
                        ? 'po-stage-card po-accent-top-ok'
                        : 'po-stage-card';

                  const stageStationCls = stationClass(`stage-${stage}`, accentCls);

                  return (
                    <div
                      key={stage}
                      className={stageStationCls}
                      data-station={`stage-${stage}`}
                      role="button"
                      tabIndex={0}
                      onClick={() => onSelect({ type: 'stage', id: stage }, true)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelect({ type: 'stage', id: stage }, true);
                        }
                      }}
                    >
                      {stage === 'developing' ? (
                        <>
                          <span className="po-port po-port-t po-port-orange" data-port="dev:in-orange" style={{ left: '12px' }} />
                          <span className="po-port po-port-l po-port-accent" data-port="dev:in" />
                          <span className="po-port po-port-r po-port-accent" data-port="dev:out" />
                          <span className="po-port po-port-b po-port-accent" data-port="dev:rack-1" style={{ left: '32%' }} />
                          <span className="po-port po-port-b po-port-warn" data-port="dev:rack-2" style={{ left: '72%' }} />
                        </>
                      ) : stage === 'pending_test' ? (
                        <>
                          <span className="po-port po-port-l po-port-accent" data-port="pt:in" />
                          <span className="po-port po-port-r po-port-accent" data-port="pt:out" />
                        </>
                      ) : stage === 'testing' ? (
                        <>
                          <span className="po-port po-port-l po-port-accent" data-port="test:in" />
                          <span className="po-port po-port-r po-port-accent" data-port="test:out" />
                        </>
                      ) : (
                        <>
                          <span className="po-port po-port-l po-port-accent" data-port="pr:in" />
                          <span className="po-port po-port-r po-port-ok" data-port="pr:out" />
                        </>
                      )}

                      <div className="po-station-head">
                        <span className="po-station-title">
                          {stage === 'developing' ? <span className="po-dot po-dot-accent" /> : null}
                          {statusLabel(stage)}
                        </span>
                        <span className="po-stage-count">{stageCount}</span>
                      </div>

                      <div className="po-station-body">
                        {visible.length > 0 ? (
                          visible.map(renderIssueChip)
                        ) : (
                          <div className="po-stage-empty">
                            {activeFilterKey ? t('po.stage.projectIdle') : t('po.stage.idle')}
                          </div>
                        )}
                        {hiddenCount > 0 ? (
                          <div className="po-stage-extra-hint">
                            <span>{t('po.stage.moreCount', { count: hiddenCount })}</span>
                            <span>{t('po.stage.viewAll')}</span>
                          </div>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Agent & Worktree Compute Rack */}
            <div
              className={rackCls}
              data-station="rack"
              role="button"
              tabIndex={0}
              onClick={() => onSelect({ type: 'rack' }, true)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelect({ type: 'rack' }, true);
                }
              }}
            >
              <span className="po-port po-port-t po-port-accent" data-port="rack:up-1" style={{ left: '45%' }} />
              <span className="po-port po-port-t po-port-warn" data-port="rack:up-2" style={{ left: '78%' }} />
              <span className="po-port po-port-b po-port-ok" data-port="rack:out-wiki" style={{ left: '16%' }} />

              <div className="po-station-head">
                <div className="po-station-title">
                  <span className="po-dot po-dot-accent" />
                  <span>{t('po.rack.title')}</span>
                  <span className="po-station-code">RACK</span>
                </div>
                <div className="po-station-head-right">
                  <span className="po-badge po-badge-accent po-mono">
                    Agent {q.activeSessions}/{q.maxSessions}
                  </span>
                  <span className="po-badge po-mono">
                    WT {q.activeManagedWorktrees}/{q.maxGlobalWorktrees}
                  </span>
                  <span className="po-rack-idle-hint">
                    {t('po.rack.idleDirty', {
                      idle: q.archivableIdleSessions,
                      dirty: q.staleDirtyWorktrees,
                    })}
                  </span>
                </div>
              </div>

              <div className="po-station-body">
                <div className="po-rack-grid">
                  <div className="po-rack-quota-col">
                    <div className="po-seg-meter-row">
                      <div className="po-seg-meter-head">
                        <span>{t('po.rack.sessionSlots')}</span>
                        <span className="po-mono">
                          {q.activeSessions}/{q.maxSessions}
                        </span>
                      </div>
                      <div className="po-seg-cells po-seg-cells-8">
                        {Array.from({ length: Math.max(1, q.maxSessions) }, (_, idx) => {
                          const activeWorking = Math.max(0, q.activeSessions - q.archivableIdleSessions);
                          const cellCls =
                            idx < activeWorking
                              ? 'po-seg-cell po-seg-lit-accent'
                              : idx < q.activeSessions
                                ? 'po-seg-cell po-seg-lit-idle'
                                : 'po-seg-cell';
                          return <span key={idx} className={cellCls} />;
                        })}
                      </div>
                    </div>

                    <div className="po-seg-meter-row">
                      <div className="po-seg-meter-head">
                        <span>Worktree</span>
                        <span className="po-mono">
                          {q.activeManagedWorktrees}/{q.maxGlobalWorktrees}
                        </span>
                      </div>
                      <div className="po-seg-cells po-seg-cells-4">
                        {Array.from({ length: Math.max(1, q.maxGlobalWorktrees) }, (_, idx) => (
                          <span
                            key={idx}
                            className={
                              idx < q.activeManagedWorktrees
                                ? 'po-seg-cell po-seg-lit-ok'
                                : 'po-seg-cell'
                            }
                          />
                        ))}
                      </div>
                    </div>
                  </div>

                  {[0, 1].map((slotIdx) => {
                    const slotItem = rackSlots[slotIdx] ?? null;
                    if (!slotItem) {
                      return (
                        <div key={`idle-${slotIdx}`} className="po-rack-slot po-rack-slot-empty">
                          <span>{t('po.rack.slotIdle', { index: slotIdx + 1 })}</span>
                        </div>
                      );
                    }
                    const isRunning =
                      slotItem.agentSession?.status === 'running' || slotItem.agentSession?.status === 'queued';
                    const isSlotMatch =
                      activeHighlightKey !== null && entityMatchesProject(slotItem, activeHighlightKey);
                    const isSlotDim = activeHighlightKey !== null && !isSlotMatch;
                    const slotCls = [
                      'po-rack-slot',
                      isSlotMatch ? 'po-proj-match' : '',
                      isSlotDim ? 'po-proj-dim' : '',
                    ]
                      .filter(Boolean)
                      .join(' ');
                    const slotToneCls = isRunning ? 'po-rack-slot-label po-tone-accent' : 'po-rack-slot-label po-tone-warn';
                    const badgeCls = isRunning ? 'po-badge po-badge-orange po-mono' : 'po-badge po-badge-warn po-mono';
                    const threadTag = slotItem.agentSession
                      ? `${slotItem.agentSession.sessionId.slice(0, 8)} → ${slotItem.id}`
                      : slotItem.id;
                    return (
                      <button
                        key={slotItem.id}
                        type="button"
                        className={slotCls}
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelect({ type: 'item', id: slotItem.id }, true);
                        }}
                      >
                        <span className="po-rack-slot-top">
                          <span className={slotToneCls}>
                            {isRunning ? '● ' : '⏸ '}
                            {threadTag}
                          </span>
                          <span className={badgeCls}>
                            {slotItem.agentSession?.model?.split('/').pop()?.slice(0, 12) ?? statusLabel(slotItem.status)}
                          </span>
                        </span>
                        <span className="po-rack-slot-branch">
                          branch: {slotItem.activeBranch ?? t('po.common.mainBranch')}
                        </span>
                        <span className="po-rack-slot-foot">
                          <span className={slotItem.isBlocked ? 'po-tone-orange' : 'po-tone-ok'}>
                            {slotItem.isBlocked
                              ? slotItem.blockedReason?.slice(0, 14) ?? t('po.rack.blocking')
                              : t('po.rack.worktreeDirty', {
                                  where: slotItem.agentSession?.worktreePath ? 'Worktree' : t('po.rack.local'),
                                  count: slotItem.dirtyCount,
                                })}
                          </span>
                          <span className="po-mono po-tone-accent">
                            {slotItem.triggeredRulesCount > 0
                              ? t('po.rack.rulesCount', { count: slotItem.triggeredRulesCount })
                              : slotItem.projectLabel}
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          {/* COL 4: 03 // 问题归档 Output Sinks */}
          <div className="po-sink-col">
            <div>
              <div className="po-col-kicker">
                <span>{t('po.col.archive')}</span>
              </div>
              <div
                className={archiveCls}
                data-station="archive"
                role="button"
                tabIndex={0}
                onClick={() => onSelect({ type: 'archive' }, true)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelect({ type: 'archive' }, true);
                  }
                }}
              >
                <span className="po-port po-port-t po-port-orange" data-port="archive:out-orange" style={{ left: '78%' }} />
                <span className="po-port po-port-l po-port-ok" data-port="archive:in" />
                <span className="po-port po-port-b po-port-ok" data-port="archive:out-wiki" style={{ left: '28%' }} />

                <div className="po-station-head">
                  <span className="po-station-title">
                    <span className="po-dot po-dot-ok" />
                    {t('po.archive.title')}
                  </span>
                </div>

                <div className="po-station-body">
                  <div className="po-archive-big-row">
                    <span className="po-archive-big-num">
                      {Math.max(
                        snapshot.processing.counts.recentReleasedCount,
                        snapshot.archived.recentReleased.length,
                      )}
                    </span>
                    <span className="po-badge po-badge-ok po-mono">
                      {t('po.archive.last7d', { count: snapshot.archived.recentReleasedCount7d })}
                    </span>
                  </div>

                  <div className="po-archive-pulse-mini">
                    <div>
                      {t('po.archive.pulseMini', {
                        triaged: p24.autoInboxResolved,
                        moved: p24.autoLifecycleMoved,
                      })}
                    </div>
                    <div>
                      {t('po.archive.pulseMini2', {
                        guarded: p24.rulesGuardedSessions,
                        healed: p24.selfHealFixed,
                        negatives: p24.negativeSamplesLearned,
                      })}
                    </div>
                  </div>

                  <div
                    className={[
                      'po-archive-latest',
                      latestReleased && activeHighlightKey !== null && entityMatchesProject(latestReleased, activeHighlightKey)
                        ? 'po-proj-match'
                        : '',
                      latestReleased && activeHighlightKey !== null && !entityMatchesProject(latestReleased, activeHighlightKey)
                        ? 'po-proj-dim'
                        : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    {latestReleased ? (
                      <>
                        <div className="po-archive-latest-row">
                          <span className="po-archive-latest-id-wrap">
                            {!stageVisibleItemIds.has(latestReleased.id) && canRenderIssuePlanet(latestReleased.id) ? (
                              <PlanetAnchor id={itemNodeId(latestReleased.id)} size={16} />
                            ) : null}
                            <span className="po-archive-latest-id">{latestReleased.id}</span>
                          </span>
                          <span className="po-archive-latest-time" title={latestReleased.updatedAt}>
                            {formatShortTime(latestReleased.updatedAt)}
                          </span>
                        </div>
                        <div className="po-archive-latest-title" title={latestReleased.title}>
                          {latestReleased.title}
                        </div>
                        <div className="po-archive-latest-foot">
                          <span className="po-archive-rule-tag">
                            {latestReleased.distilledRuleIds[0]
                              ? `→ RULE-${latestReleased.distilledRuleIds[0]}`
                              : t('po.focus.archived')}
                          </span>
                          {(latestReleased.undoableStep ?? fallbackUndoStep) ? (
                            <button
                              type="button"
                              className="po-btn-key po-btn-sm po-btn-orange"
                              onClick={(e) => {
                                e.stopPropagation();
                                const targetStep = latestReleased.undoableStep ?? fallbackUndoStep;
                                if (targetStep) {
                                  onUndoStep(targetStep.id, targetStep.title);
                                }
                              }}
                            >
                              {t('po.btn.undo0ms')}
                            </button>
                          ) : null}
                        </div>
                      </>
                    ) : (
                      <div className="po-noise-sub">
                        {activeFilterKey ? t('po.archive.projectEmpty') : t('po.archive.empty')}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>

            <div
              className={noiseCls}
              data-station="noise"
              role="button"
              tabIndex={0}
              onClick={() => onSelect({ type: 'noise' }, true)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelect({ type: 'noise' }, true);
                }
              }}
            >
              <span className="po-port po-port-b po-port-slate" data-port="noise:in-bottom" />
              <div className="po-station-head">
                <span className="po-station-title po-station-title-muted">
                  <span className="po-dot po-dot-slate" />
                  {t('po.noise.title')}
                </span>
                <span className="po-stage-count po-tone-slate">
                  {snapshot.archived.filteredNoiseCount}
                </span>
              </div>
              <div className="po-station-body">
                <div className="po-noise-sub">{t('po.noise.sub')}</div>
                <div className="po-noise-latest" title={latestNoise?.title ?? t('po.noise.noneTitle')}>
                  {latestNoise ? `${latestNoise.id.slice(0, 7)} · ${latestNoise.title}` : t('po.noise.queueClean')}
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* ==================== ZONE 2: 05 // 底部 WIKI 知识血缘 ==================== */}
        <div className="po-zone-bottom">
          <div
            className={wikiCls}
            data-station="wiki"
            role="button"
            tabIndex={0}
            onClick={() => onSelect({ type: 'wiki' }, true)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onSelect({ type: 'wiki' }, true);
              }
            }}
          >
            <span className="po-port po-port-t po-port-ok" data-port="wiki:in-top" />
            <span className="po-port po-port-r po-port-ok" data-port="wiki:out-bus" style={{ top: '26px' }} />

            <div className="po-station-head">
              <span className="po-station-title">
                <span className="po-dot po-dot-ok" />
                {t('po.wiki.title')}
              </span>
              <span className="po-station-code">05</span>
            </div>

            <div className="po-station-body">
              <div className="po-wiki-stat-row">
                <span className="po-wiki-compiled">
                  {topicsCompiled}/{topicsTotal}{' '}
                  <span className="po-wiki-compiled-sub">{t('po.wiki.compiled')}</span>
                </span>
                <span className="po-badge po-badge-ok po-mono">{t('po.wiki.verifiedCount', { count: topicsVerified })}</span>
              </div>

              <div className="po-wiki-queries">
                {t('po.wiki.queriesHead')} <strong>{wm?.queries.total ?? 0}</strong>{t('po.wiki.queriesMid')}{' '}
                <strong>{wm?.queries.p50 !== null && wm?.queries.p50 !== undefined ? `${Math.round(wm.queries.p50)}ms` : '—'}</strong>
              </div>

              <div className="po-wiki-badges">
                <span className="po-badge po-badge-warn po-mono">{t('po.wiki.staleCount', { count: topicsStale })}</span>
                <span className="po-badge po-badge-orange po-mono">{t('po.wiki.conflictCount', { count: topicsConflicted })}</span>
              </div>

              <div className="po-wiki-foot" title={latestRun?.summary ?? undefined}>
                {latestRun
                  ? `${formatShortTime(latestRun.finishedAt ?? latestRun.startedAt)} · ${latestRun.summary ?? latestRun.status}`
                  : t('po.wiki.loadedProjects', { count: snapshot.knowledge.loadedProjectKeys.length })}
              </div>
            </div>
          </div>

          <div className="po-wiki-right-wrap">
            <div className="po-facet-bar">
              <span className="po-col-kicker po-col-kicker-flush">
                {t('po.col.wikiLineage')}
              </span>
              <div className="po-facet-toggles" role="group" aria-label={t('po.wiki.facetTogglesAria')}>
                <button
                  type="button"
                  className={facets.codeRefs ? 'po-facet-toggle po-facet-toggle-on' : 'po-facet-toggle'}
                  aria-pressed={facets.codeRefs}
                  onClick={() => toggleFacet('codeRefs')}
                >
                  {facets.codeRefs ? '✓' : '○'} codeRefs
                </button>
                <button
                  type="button"
                  className={facets.hits7d ? 'po-facet-toggle po-facet-toggle-on' : 'po-facet-toggle'}
                  aria-pressed={facets.hits7d}
                  onClick={() => toggleFacet('hits7d')}
                >
                  {facets.hits7d ? '✓' : '○'} 7d hits
                </button>
                <button
                  type="button"
                  className={facets.freshness ? 'po-facet-toggle po-facet-toggle-on' : 'po-facet-toggle'}
                  aria-pressed={facets.freshness}
                  onClick={() => toggleFacet('freshness')}
                >
                  {facets.freshness ? '✓' : '○'} freshness
                </button>
              </div>
            </div>

            <div className="po-topics-grid">
              {featuredTopics.length > 0 ? (
                featuredTopics.map((topic) => {
                  const meta = topicTone(topic, t);
                  const topAccent =
                    meta.tone === 'orange'
                      ? 'po-topic-card po-accent-top-orange'
                      : meta.tone === 'warn'
                        ? 'po-topic-card po-accent-top-warn'
                        : 'po-topic-card po-accent-top-ok';
                  const portCls =
                    meta.tone === 'orange'
                      ? 'po-port po-port-t po-port-orange'
                      : meta.tone === 'warn'
                        ? 'po-port po-port-t po-port-warn'
                        : 'po-port po-port-t po-port-ok';
                  const badgeCls =
                    meta.tone === 'orange'
                      ? 'po-badge po-badge-orange'
                      : meta.tone === 'warn'
                        ? 'po-badge po-badge-warn'
                        : 'po-badge po-badge-ok';
                  const topicSelectedTone =
                    meta.tone === 'orange' ? 'orange' : meta.tone === 'warn' ? 'warn' : 'ok';
                  const isTopicProjMatch =
                    activeHighlightKey !== null && topic.projectKey === activeHighlightKey;
                  const isTopicProjDim = activeHighlightKey !== null && !isTopicProjMatch;
                  const topicStationCls = [
                    stationClass(`topic-${topic.id}`, topAccent, topicSelectedTone),
                    isTopicProjMatch ? 'po-proj-match' : '',
                    isTopicProjDim ? 'po-proj-dim' : '',
                  ]
                    .filter(Boolean)
                    .join(' ');

                  return (
                    <div
                      key={topic.id}
                      className={topicStationCls}
                      data-station={`topic-${topic.id}`}
                      role="button"
                      tabIndex={0}
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelect({ type: 'topic', id: topic.id }, true);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelect({ type: 'topic', id: topic.id }, true);
                        }
                      }}
                    >
                      <span className={portCls} data-port={`topic-${topic.id}:in`} />
                      <div className="po-station-head">
                        <span className="po-topic-slug" title={topic.topicKey}>
                          {topic.shortKey}
                        </span>
                        <span className={badgeCls}>{meta.text}</span>
                      </div>

                      <div className="po-station-body">
                        <div className="po-topic-title" title={topic.title}>
                          {topic.title}
                        </div>
                        <div className="po-topic-proj" title={topic.projectKey}>
                          <span className={projectDotClass(topic.projectKey)} aria-hidden="true" />
                          <span className="po-topic-proj-name">{topic.projectLabel}</span>
                        </div>

                        {facets.codeRefs || facets.hits7d || facets.freshness ? (
                          <div className="po-topic-facets">
                            {facets.codeRefs ? (
                              <div className="po-facet-row">
                                <span>codeRefs</span>
                                <span className={topic.staleCode > 0 ? 'po-facet-val po-tone-warn' : 'po-facet-val'}>
                                  {topic.codeRefs}
                                  {topic.staleCode > 0
                                    ? t('po.topic.staleRefs', { count: topic.staleCode })
                                    : t('po.topic.validRefs')}
                                </span>
                              </div>
                            ) : null}
                            {facets.hits7d ? (
                              <div className="po-facet-row">
                                <span>7d hits</span>
                                <span className="po-facet-val po-tone-accent">{t('po.topic.hits', { count: topic.hits7d })}</span>
                              </div>
                            ) : null}
                            {facets.freshness ? (
                              <div className="po-facet-row">
                                <span>{topic.verification === 'conflicted' ? t('po.topic.conflictFacet') : t('po.topic.evidenceFacet')}</span>
                                <span
                                  className={
                                    topic.verification === 'conflicted'
                                      ? 'po-facet-val po-tone-orange'
                                      : topic.summaryStale
                                        ? 'po-facet-val po-tone-warn'
                                        : 'po-facet-val po-tone-ok'
                                  }
                                >
                                  {topic.verification === 'conflicted'
                                    ? t('po.topic.hasConflict')
                                    : topic.summaryStale
                                      ? t('po.badge.needsRecompile')
                                      : t('po.topic.counts', {
                                          current: topic.counts.current,
                                          proposal: topic.counts.proposal,
                                          history: topic.counts.history,
                                        })}
                                </span>
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  );
                })
              ) : (
                <div className="po-topics-empty">
                  {t('po.wiki.topicsEmpty')}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
