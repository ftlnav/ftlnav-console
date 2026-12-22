import { useEffect, useMemo, useState } from 'react'
import {
  DashboardSurface,
  type DashboardDocument,
  type Observations,
  type StatusValue,
} from '@dashboard-collections/framework'
import { formatUnitValue } from '@dashboard-collections/framework/charts'
import { GraphView, type GraphEdge, type GraphNode } from '@dashboard-collections/framework/graph'
import { HudFrame, SegmentedGauge, SignalPulse, TechGridBackdrop, TelemetryReadout } from '@dashboard-collections/framework/hud'
import {
  AlertList,
  EventTimeline,
  type AlertItem,
  type LiveConnectionState,
  type TimelineEvent,
} from '@dashboard-collections/framework/observability'
import { StatusBadge, type SemanticStatus } from '@dashboard-collections/framework/overlays'
import { DetailGrid, KeyValueList, MetricCard } from '@dashboard-collections/framework/table'
import type { AppearancePreset } from '@dashboard-collections/framework/theme'
import type { Locale } from '@dashboard-collections/framework/i18n'
import { Radio, RotateCcw, Sliders } from 'lucide-react'
import type { InstanceSummary, SkinManifest, TelemetrySnapshot } from '../api/client.ts'
import { translateStatus, translateWidgetId, type ConsoleMessages } from '../i18n/messages.ts'
import { instanceSemanticStatus, stateBadgeLabel, type NavTab } from '../components/ShellLayout.tsx'

export interface OverviewSectionHealth {
  status: SemanticStatus
  certificates: SemanticStatus
  pairs: SemanticStatus
  endpoints: SemanticStatus
  audit: SemanticStatus
}

interface Props {
  instance?: InstanceSummary
  allInstances?: InstanceSummary[]
  onSelectInstance?: (alias: string) => void
  deploymentMode?: 'hub_only' | 'outpost_only' | 'combined' | 'empty'
  statusData: Record<string, unknown> | null
  snapshotData: Record<string, unknown> | null
  telemetrySnapshot?: TelemetrySnapshot | null
  sseState?: LiveConnectionState
  sseAlerts?: Array<{ id: string; severity: 'info' | 'warning' | 'critical'; title: string; observed_at: string }>
  certificates: Record<string, unknown>[] | null
  pairs: Record<string, unknown>[] | null
  endpoints: Record<string, unknown>[] | null
  auditItems: Record<string, unknown>[] | null
  sectionHealth: OverviewSectionHealth
  observedAt: string
  revision: string
  skin: SkinManifest
  appearance: AppearancePreset
  effectiveMotion: 'off' | 'standard'
  locale: Locale
  timeZone: string
  widgetOrder: string[]
  hiddenWidgets: string[]
  t: ConsoleMessages
  onNavigate?: (tab: NavTab) => void
  onInspectOutpostFlows?: (outpostAlias: string) => void
  onUpdateWidgets: (order: string[], hidden: string[]) => void
}

function buildOverviewDocument(
  instance: InstanceSummary | undefined,
  widgetOrder: string[],
  hiddenWidgets: string[],
  t: ConsoleMessages,
): DashboardDocument {
  // For Outpost, replace Hub-only routing-policy slot with Outpost-native live-flows-summary so both roles keep a balanced 8-card 4x2 / 2x4 grid
  const visible = widgetOrder
    .map(id => (instance?.product === 'outpost' && id === 'routing-policy' ? 'live-flows-summary' : id))
    .filter((id, idx, arr) => !hiddenWidgets.includes(id) && arr.indexOf(id) === idx)
  const widgets = visible.map(id => {
    const type =
      id === 'federation-summary' || id === 'endpoint-status' || id === 'resource-telemetry'
        ? 'metric'
        : id === 'recent-events'
          ? 'list'
          : 'service'
    return { id, type, title: translateWidgetId(id, t), sourceRef: id, settings: {} }
  })

  const ultrawide: Record<string, { x: number; y: number; w: number; h: number; visible: boolean }> = {}
  const landscape: Record<string, { x: number; y: number; w: number; h: number; visible: boolean }> = {}
  const portrait: Record<string, { x: number; y: number; w: number; h: number; visible: boolean }> = {}
  const compact: Record<string, { x: number; y: number; w: number; h: number; visible: boolean }> = {}
  visible.forEach((id, index) => {
    ultrawide[id] = { x: (index % 4) * 6, y: Math.floor(index / 4) * 3, w: 6, h: 3, visible: true }
    landscape[id] = { x: (index % 4) * 4, y: Math.floor(index / 4) * 3, w: 4, h: 3, visible: true }
    portrait[id] = { x: (index % 2) * 4, y: Math.floor(index / 2) * 3, w: 4, h: 3, visible: true }
    compact[id] = { x: 0, y: index * 3, w: 4, h: 3, visible: true }
  })

  return {
    schemaVersion: 1,
    id: `ftlnav-overview-${instance?.alias ?? 'empty'}`,
    title: instance ? `${instance.alias} (${instance.product})` : 'Overview',
    revision: 1,
    instances: widgets,
    layouts: { ultrawide, landscape, portrait, compact },
  }
}

function toStatusValue(raw: string): StatusValue {
  if (raw === 'ready' || raw === 'current' || raw === 'online' || raw === 'active') return 'healthy'
  if (raw === 'degraded' || raw === 'expired' || raw === 'not_yet_valid') return 'degraded'
  if (raw === 'stopped' || raw === 'unavailable' || raw === 'unreachable') return 'offline'
  if (raw === 'pending') return 'pending'
  return 'unknown'
}

export function OverviewView({
  instance,
  allInstances = [],
  onSelectInstance,
  deploymentMode,
  statusData,
  snapshotData,
  telemetrySnapshot,
  sseState,
  sseAlerts = [],
  certificates,
  pairs,
  endpoints,
  auditItems,
  sectionHealth,
  observedAt,
  revision,
  skin,
  appearance,
  effectiveMotion,
  locale,
  timeZone,
  widgetOrder,
  hiddenWidgets,
  t,
  onNavigate,
  onInspectOutpostFlows,
  onUpdateWidgets,
}: Props) {
  const [editingGrid, setEditingGrid] = useState(false)
  const [graphPlane, setGraphPlane] = useState<'control' | 'data'>('data')
  const [ackedAlerts, setAckedAlerts] = useState<Set<string>>(() => new Set())
  const [surfaceProfile, setSurfaceProfile] = useState<'portrait' | 'landscape'>(() =>
    typeof window !== 'undefined' && (window.innerWidth < 960 || window.innerWidth / Math.max(window.innerHeight, 1) < 0.92)
      ? 'portrait'
      : 'landscape',
  )

  useEffect(() => {
    if (typeof window === 'undefined') return
    const sync = () => {
      const next =
        window.innerWidth < 960 || window.innerWidth / Math.max(window.innerHeight, 1) < 0.92
          ? 'portrait'
          : 'landscape'
      setSurfaceProfile(next)
    }
    window.addEventListener('resize', sync, { passive: true })
    return () => window.removeEventListener('resize', sync)
  }, [])

  const liveUpBps = telemetrySnapshot?.rates_bps?.upload ?? null
  const liveDownBps = telemetrySnapshot?.rates_bps?.download ?? null
  const total24hBytes = telemetrySnapshot?.totals_bytes?.['24h']?.total ?? null
  const liveTotalRate =
    liveUpBps !== null || liveDownBps !== null ? (liveUpBps ?? 0) + (liveDownBps ?? 0) : 0
  const isMeasuredLive = telemetrySnapshot?.quality === 'measured' && liveTotalRate > 0

  const resources =
    (statusData?.resources as Record<string, unknown> | undefined) ??
    (snapshotData?.resources as Record<string, unknown> | undefined) ??
    {}
  const rssMbNum =
    typeof resources.rss_bytes === 'number'
      ? Number((resources.rss_bytes / (1024 * 1024)).toFixed(1))
      : null
  const healthRaw = String(statusData?.health ?? snapshotData?.health ?? instance?.health ?? 'unknown')
  const healthSemantic: SemanticStatus =
    sectionHealth.status !== 'healthy' && sectionHealth.status !== 'partial'
      ? sectionHealth.status
      : healthRaw === 'ready'
        ? 'healthy'
        : healthRaw === 'degraded'
          ? 'warning'
          : 'unknown'

  const alerts: AlertItem[] = useMemo(() => {
    const list: AlertItem[] = []
    const ts = observedAt || new Date().toISOString()
    const opJournal = statusData?.operation_journal as { locked?: boolean; reason?: string } | undefined
    if (opJournal?.locked) {
      list.push({
        id: 'journal-lock',
        severity: 'critical',
        severityLabel: t.journalLockedTitle,
        source: instance?.alias ?? 'local',
        timestamp: ts,
        title: t.journalLockedTitle,
        guidance: t.journalLockedBody,
      })
    }
    if (instance && instance.state !== 'online') {
      list.push({
        id: `state-${instance.alias}`,
        severity: instance.state === 'online_v1_readonly' ? 'info' : 'warning',
        source: instance.alias,
        timestamp: ts,
        title: `${instance.alias}: ${stateBadgeLabel(instance.state, t)}`,
      })
    }
    if (healthRaw === 'degraded') {
      list.push({
        id: 'degraded-health',
        severity: 'warning',
        source: instance?.alias ?? 'local',
        timestamp: ts,
        title: locale === 'zh-CN' ? '服务健康状态为降级（检查证书、规则库或操作日志）' : 'Service health is degraded (check certificates, rules, or operation journal).',
      })
    }
    for (const cert of certificates ?? []) {
      if (cert.status !== 'current') {
        list.push({
          id: `cert-${String(cert.role)}`,
          severity: 'warning',
          source: instance?.alias ?? 'local',
          timestamp: ts,
          title: `${t.certAlertPrefix} (${String(cert.role)}): ${translateStatus(String(cert.status ?? 'unknown'), t)}`,
        })
      }
    }
    for (const pair of pairs ?? []) {
      if (pair.status === 'revoked' && pair.revocation_confirmed === false) {
        list.push({
          id: `rev-${String(pair.pair_id ?? pair.id)}`,
          severity: 'warning',
          source: instance?.alias ?? 'local',
          timestamp: ts,
          title:
            locale === 'zh-CN'
              ? `联邦配对 ${String(pair.pair_id ?? pair.id).slice(0, 8)} 撤销待收敛`
              : `Pair ${String(pair.pair_id ?? pair.id).slice(0, 8)} revocation pending confirmation`,
        })
      }
    }
    if (telemetrySnapshot?.storage?.watermark_exceeded) {
      list.push({
        id: 'telemetry-watermark',
        severity: 'warning',
        source: instance?.alias ?? 'local',
        timestamp: ts,
        title:
          locale === 'zh-CN'
            ? '遥测存储达到 64 MiB 高水位（已触发旧桶淘汰保护）'
            : 'Telemetry storage reached 64 MiB watermark (eviction active)',
        action: onNavigate ? (
          <button type="button" className="btn ghost xs" onClick={() => onNavigate('telemetry')}>
            {t.navTelemetry}
          </button>
        ) : undefined,
      })
    }
    for (const sa of sseAlerts) {
      list.push({
        id: sa.id,
        severity: sa.severity,
        source: instance?.alias ?? 'sse',
        timestamp: sa.observed_at,
        title: sa.title,
      })
    }
    return list
  }, [instance, statusData, healthRaw, certificates, pairs, telemetrySnapshot, sseAlerts, observedAt, locale, t, onNavigate])

  // Control Plane vs Data Plane topology (NEVER draws Hub as a proxy data relay!)
  const { topoNodes, topoEdges } = useMemo(() => {
    const nodes: GraphNode[] = []
    const edges: GraphEdge[] = []
    if (!instance) return { topoNodes: nodes, topoEdges: edges }

    if (graphPlane === 'data') {
      const rateFlow = isMeasuredLive ? Math.max(1, Math.round(liveTotalRate)) : 0
      const flowQuality = telemetrySnapshot?.quality === 'measured' ? 'measured' : telemetrySnapshot?.quality === 'stale' ? 'stale' : 'missing'
      const rateLabel =
        liveUpBps !== null || liveDownBps !== null
          ? `↑ ${formatUnitValue(liveUpBps ?? 0, 'bytes/s')} · ↓ ${formatUnitValue(liveDownBps ?? 0, 'bytes/s')}`
          : t.telemetryQualityMissing

      nodes.push({
        id: 'client-authz',
        label: t.graphClientNode,
        kind: 'CLIENT',
        status: isMeasuredLive ? 'healthy' : 'unknown',
        subtitle: t.attributionScopeLogical,
      })

      if (instance.product === 'outpost') {
        nodes.push({
          id: `outpost-${instance.alias}`,
          label: instance.name ?? instance.alias,
          kind: 'OUTPOST',
          status: instanceSemanticStatus(instance.state),
          statusLabel: stateBadgeLabel(instance.state, t),
          subtitle: t.graphPlaneData,
          badge: t.authorityLocal,
        })
        nodes.push({
          id: 'egress-agg',
          label: t.graphEgressNode,
          kind: 'EGRESS',
          status: isMeasuredLive ? 'healthy' : 'unknown',
          subtitle: total24hBytes !== null ? `24h: ${formatUnitValue(total24hBytes, 'bytes')}` : '—',
        })
        edges.push({
          id: 'flow-c-o',
          from: 'client-authz',
          to: `outpost-${instance.alias}`,
          directed: true,
          kind: 'data',
          status: isMeasuredLive ? 'healthy' : 'unknown',
          label: rateLabel,
          flow: rateFlow,
          quality: flowQuality,
        })
        edges.push({
          id: 'flow-o-e',
          from: `outpost-${instance.alias}`,
          to: 'egress-agg',
          directed: true,
          kind: 'data',
          status: isMeasuredLive ? 'healthy' : 'unknown',
          label: total24hBytes !== null ? formatUnitValue(total24hBytes, 'bytes') : '—',
          flow: rateFlow,
          quality: flowQuality,
        })
        // Control plane peers (Hubs) connect ONLY via dashed control edge (flow=0)
        for (const pair of pairs ?? []) {
          const hubPeerId = String(pair.hub_id ?? pair.local_id ?? 'hub')
          nodes.push({
            id: `ctrl-hub-${hubPeerId}`,
            label: `Hub ${hubPeerId.slice(0, 8)}`,
            kind: 'HUB',
            status: String(pair.status) === 'active' ? 'healthy' : 'warning',
            subtitle: t.graphPlaneControl,
            badge: t.authorityRemote,
          })
          edges.push({
            id: `ctrl-edge-${hubPeerId}`,
            from: `ctrl-hub-${hubPeerId}`,
            to: `outpost-${instance.alias}`,
            directed: true,
            kind: 'control',
            status: 'info',
            label: t.graphPlaneControl,
            flow: 0,
          })
        }
      } else {
        // Hub view: Hub is strictly a control-plane node; data flows Client -> Outpost(s) -> Egress!
        nodes.push({
          id: `ctrl-hub-${instance.alias}`,
          label: instance.name ?? instance.alias,
          kind: 'HUB',
          status: instanceSemanticStatus(instance.state),
          subtitle: t.graphPlaneControl,
          badge: t.authorityLocal,
        })
        nodes.push({
          id: 'egress-agg',
          label: t.graphEgressNode,
          kind: 'EGRESS',
          status: isMeasuredLive ? 'healthy' : 'unknown',
          subtitle: total24hBytes !== null ? `24h: ${formatUnitValue(total24hBytes, 'bytes')}` : '—',
        })
        const byOutpostMap = new Map(
          (telemetrySnapshot?.by_outpost ?? []).map(row => [row.outpost_instance_id, row]),
        )
        const activePairs = pairs ?? []
        for (const pair of activePairs) {
          const outId = String(pair.outpost_id ?? pair.pair_id ?? 'outpost')
          const pStatus = String(pair.status ?? 'unknown')
          const sem: SemanticStatus = pStatus === 'active' ? 'healthy' : 'warning'
          const opMetrics = byOutpostMap.get(outId)
          const opRateTotal = opMetrics ? opMetrics.upload_bps + opMetrics.download_bps : 0
          const opHasRate = opMetrics !== undefined && opRateTotal > 0
          const op24hBytes = opMetrics ? opMetrics.upload_bytes_24h + opMetrics.download_bytes_24h : null
          const opRateLabel = opMetrics
            ? `↑ ${formatUnitValue(opMetrics.upload_bps, 'bytes/s')} · ↓ ${formatUnitValue(opMetrics.download_bps, 'bytes/s')}`
            : '—'
          const opFlow = pStatus === 'active' && opHasRate ? Math.max(1, Math.round(opRateTotal)) : 0
          const opQuality = opMetrics ? (opHasRate ? 'measured' : 'stale') : 'missing'
          nodes.push({
            id: `outpost-${outId}`,
            label: `Outpost ${outId.slice(0, 8)}`,
            kind: 'OUTPOST',
            status: sem,
            subtitle: t.graphPlaneData,
            badge: t.authorityRemote,
          })
          edges.push({
            id: `flow-c-${outId}`,
            from: 'client-authz',
            to: `outpost-${outId}`,
            directed: true,
            kind: 'data',
            status: opHasRate && pStatus === 'active' ? 'healthy' : 'unknown',
            label: opRateLabel,
            flow: opFlow,
            quality: opQuality,
          })
          edges.push({
            id: `flow-${outId}-e`,
            from: `outpost-${outId}`,
            to: 'egress-agg',
            directed: true,
            kind: 'data',
            status: opHasRate && pStatus === 'active' ? 'healthy' : 'unknown',
            label: op24hBytes !== null ? formatUnitValue(op24hBytes, 'bytes') : '—',
            flow: opFlow,
            quality: opQuality,
          })
          edges.push({
            id: `ctrl-hub-${outId}`,
            from: `ctrl-hub-${instance.alias}`,
            to: `outpost-${outId}`,
            directed: true,
            kind: 'control',
            status: sem,
            label: t.graphPlaneControl,
            flow: 0,
          })
        }
      }
      return { topoNodes: nodes, topoEdges: edges }
    }

    // Control Plane static view
    nodes.push({
      id: `local-${instance.alias}`,
      label: instance.name ?? instance.alias,
      kind: instance.product.toUpperCase(),
      status: instanceSemanticStatus(instance.state),
      statusLabel: stateBadgeLabel(instance.state, t),
      subtitle: instance.instance_id.slice(0, 8),
      badge: t.authorityLocal,
    })
    for (const pair of pairs ?? []) {
      const isHub = instance.product === 'hub'
      const peerId = String(isHub ? pair.outpost_id ?? pair.pair_id : pair.hub_id ?? pair.local_id)
      const pairStatus = String(pair.status ?? 'unknown')
      const semantic: SemanticStatus =
        pairStatus === 'active' ? 'healthy' : pairStatus === 'pending' ? 'warning' : 'critical'
      const grant = pair.grant as Record<string, unknown> | null | undefined
      nodes.push({
        id: `peer-${peerId}`,
        label: `${isHub ? 'Outpost' : 'Hub'} ${peerId.slice(0, 8)}`,
        kind: isHub ? 'OUTPOST' : 'HUB',
        status: semantic,
        statusLabel: translateStatus(pairStatus, t),
        subtitle: t.fedRemoteReadOnly,
        badge: t.authorityRemote,
      })
      edges.push({
        id: `edge-${String(pair.pair_id ?? pair.local_id ?? peerId)}`,
        from: isHub ? `local-${instance.alias}` : `peer-${peerId}`,
        to: isHub ? `peer-${peerId}` : `local-${instance.alias}`,
        directed: true,
        kind: 'control',
        status: semantic,
        label: grant
          ? `${Array.isArray(grant.allowed_endpoint_ids) ? grant.allowed_endpoint_ids.length : 0} ep`
          : translateStatus(pairStatus, t),
        flow: 0,
      })
    }
    return { topoNodes: nodes, topoEdges: edges }
  }, [instance, pairs, graphPlane, isMeasuredLive, liveTotalRate, liveUpBps, liveDownBps, total24hBytes, telemetrySnapshot, t])

  const planeToggle = (
    <div className="btn-group" role="group" aria-label="Topology plane">
      <button
        type="button"
        className={`btn small ${graphPlane === 'data' ? 'primary' : 'ghost'}`}
        data-testid="graph-plane-data"
        onClick={() => setGraphPlane('data')}
      >
        {t.graphPlaneData}
      </button>
      <button
        type="button"
        className={`btn small ${graphPlane === 'control' ? 'primary' : 'ghost'}`}
        data-testid="graph-plane-control"
        onClick={() => setGraphPlane('control')}
      >
        {t.graphPlaneControl}
      </button>
    </div>
  )

  const timelineEvents: TimelineEvent[] = useMemo(
    () =>
      (auditItems ?? []).slice(0, 8).map((item, idx) => {
        const outcome = String(item.outcome ?? 'unknown')
        const st: SemanticStatus =
          outcome === 'succeeded'
            ? 'healthy'
            : outcome === 'outcome_unknown'
              ? 'warning'
              : outcome === 'failed' || outcome === 'rejected'
                ? 'critical'
                : 'unknown'
        return {
          id: String(item.request_id ?? idx),
          timestamp: String(item.timestamp ?? ''),
          category: String(item.action ?? 'op'),
          title: String(item.action ?? 'operation'),
          actor: item.actor_id ? String(item.actor_id) : undefined,
          status: st,
          statusLabel: translateStatus(outcome, t),
          summary: item.error_code ? String(item.error_code) : undefined,
        }
      }),
    [auditItems, t],
  )

  const doc = useMemo(
    () => buildOverviewDocument(instance, widgetOrder, hiddenWidgets, t),
    [instance, widgetOrder, hiddenWidgets, t],
  )

  const isInitialLoading = sectionHealth.status === 'loading' && !statusData && !snapshotData

  const observations: Observations = useMemo(() => {
    const ts = observedAt || new Date().toISOString()
    return {
      'instance-health': {
        sourceId: 'instance-health',
        quality: sectionHealth.status === 'healthy' ? 'measured' : isInitialLoading ? 'stale' : 'unavailable',
        observedAt: ts,
        model: {
          kind: 'status',
          items: [
            {
              id: 'service',
              label: instance?.name ?? instance?.alias ?? '—',
              status: isInitialLoading ? 'pending' : toStatusValue(healthRaw),
              detail: isInitialLoading
                ? t.loading
                : `${instance?.product?.toUpperCase() ?? ''} v${instance?.product_version ?? '?'} · ${stateBadgeLabel(instance?.state, t)}`,
            },
          ],
        },
      },
      'federation-summary': {
        sourceId: 'federation-summary',
        quality: pairs !== null ? 'measured' : isInitialLoading ? 'stale' : 'unavailable',
        observedAt: ts,
        model: {
          kind: 'metric',
          label: t.pairsLabel,
          value: pairs !== null ? pairs.length : null,
          unit: locale === 'zh-CN' ? '组' : 'pairs',
        },
      },
      'endpoint-status': {
        sourceId: 'endpoint-status',
        quality: endpoints !== null ? 'measured' : isInitialLoading ? 'stale' : 'unavailable',
        observedAt: ts,
        model: {
          kind: 'metric',
          label: t.navEndpoints,
          value: endpoints !== null ? endpoints.length : null,
          unit: locale === 'zh-CN' ? '个' : 'endpoints',
        },
      },
      'certificate-expiry': {
        sourceId: 'certificate-expiry',
        quality: certificates !== null ? 'measured' : isInitialLoading ? 'stale' : 'unavailable',
        observedAt: ts,
        model: {
          kind: 'status',
          items: (certificates ?? []).map((c, idx) => ({
            id: String(c.role ?? idx),
            label: String(c.role ?? 'tls'),
            status: toStatusValue(String(c.status ?? 'unknown')),
            detail: String(c.expires_at ?? '—'),
          })),
        },
      },
      'routing-policy': {
        sourceId: 'routing-policy',
        quality: statusData ? 'measured' : isInitialLoading ? 'stale' : 'unavailable',
        observedAt: ts,
        model: {
          kind: 'status',
          items: [
            {
              id: 'policy',
              label: String(statusData?.default_policy ?? (isInitialLoading ? t.loading : '—')),
              status: isInitialLoading
                ? 'pending'
                : toStatusValue(String((statusData?.rules as Record<string, unknown> | undefined)?.status ?? 'unknown')),
              detail: `${t.revision}: ${revision || '—'}`,
            },
          ],
        },
      },
      'live-flows-summary': {
        sourceId: 'live-flows-summary',
        quality: sectionHealth.status === 'healthy' ? 'measured' : isInitialLoading ? 'stale' : 'unavailable',
        observedAt: ts,
        model: {
          kind: 'status',
          items: [
            {
              id: 'live-flows',
              label: instance?.alias ?? 'outpost',
              status: isInitialLoading ? 'pending' : instance?.state === 'online' ? 'healthy' : 'unknown',
              detail:
                locale === 'zh-CN'
                  ? '本机代理面实时流向观测（仅统计经由 Outpost 的代理连接）'
                  : 'Local Outpost proxy-plane live flow monitor (proxy connections only)',
            },
          ],
        },
      },
      'recent-events': {
        sourceId: 'recent-events',
        quality: auditItems !== null ? 'measured' : isInitialLoading ? 'stale' : 'unavailable',
        observedAt: ts,
        model: {
          kind: 'events',
          items: (auditItems ?? []).slice(0, 5).map((a, idx) => ({
            id: String(a.request_id ?? idx),
            title: `${String(a.action ?? 'op')} (${translateStatus(String(a.outcome ?? 'unknown'), t)})`,
            at: String(a.timestamp ?? ts),
          })),
        },
      },
      'action-alerts': {
        sourceId: 'action-alerts',
        quality: 'measured',
        observedAt: ts,
        model: {
          kind: 'status',
          items:
            alerts.length > 0
              ? alerts.map(a => ({ id: a.id, label: a.title, status: a.severity === 'critical' ? 'degraded' : 'pending' }))
              : [{ id: 'ok', label: t.noAttentionItems, status: 'healthy' }],
        },
      },
      'resource-telemetry': {
        sourceId: 'resource-telemetry',
        quality: rssMbNum !== null ? 'measured' : isInitialLoading ? 'stale' : 'unavailable',
        observedAt: ts,
        model: {
          kind: 'metric',
          label: 'RSS',
          value: rssMbNum,
          unit: 'MiB',
        },
      },
    }
  }, [instance, statusData, certificates, pairs, endpoints, auditItems, alerts, rssMbNum, healthRaw, sectionHealth.status, isInitialLoading, observedAt, revision, locale, t])

  // P0-05 fix: NEVER fabricate 100/75/35 health percentages! Compute exact verified checks x/y.
  const sectionCheckList = [
    sectionHealth.status,
    sectionHealth.certificates,
    sectionHealth.pairs,
    sectionHealth.endpoints,
  ]
  const verifiedTotalChecks = sectionCheckList.filter(s => s !== 'unsupported').length
  const verifiedOkChecks = sectionCheckList.filter(s => s === 'healthy' || s === 'empty').length
  const readinessRatio =
    verifiedTotalChecks === 0 || sectionHealth.status === 'unavailable'
      ? null
      : verifiedOkChecks / verifiedTotalChecks
  const readinessText =
    readinessRatio === null ? t.unavailable : `${verifiedOkChecks}/${verifiedTotalChecks}`

  const globalInventoryStrip =
    allInstances.length > 1 ? (
      <section className="global-inventory-bar" aria-label={t.workspaceGlobal} data-testid="global-instance-inventory">
        <span className="global-inventory-label">
          {t.workspaceGlobal} ({allInstances.length})
        </span>
        <div className="global-inventory-pills">
          {allInstances.map(inst => {
            const isActive = inst.instance_id === instance?.instance_id
            return (
              <div key={inst.instance_id} className="instance-tile-wrap">
                <button
                  type="button"
                  className={`instance-tile ${isActive ? 'active' : ''}`}
                  data-testid={`global-tile-${inst.alias}`}
                  onClick={() => onSelectInstance?.(inst.alias)}
                >
                  <strong>{inst.alias}</strong>
                  <StatusBadge status={instanceSemanticStatus(inst.state)} label={stateBadgeLabel(inst.state, t)} />
                  <span className="instance-tile-meta">
                    {inst.product.toUpperCase()} · {inst.instance_id.slice(0, 6)}
                  </span>
                </button>
                {inst.product === 'outpost' && inst.state === 'online' && onInspectOutpostFlows && (
                  <button
                    type="button"
                    className="btn ghost instance-tile-flow-btn"
                    data-testid={`overview-inspect-flows-${inst.alias}`}
                    aria-label={`${t.liveFlowsInspectDrawerBtn} (${inst.alias})`}
                    title={t.liveFlowsInspectDrawerBtn}
                    onClick={() => onInspectOutpostFlows(inst.alias)}
                  >
                    <Radio size={13} aria-hidden="true" />
                  </button>
                )}
              </div>
            )
          })}
        </div>
      </section>
    ) : null

  // --- FLIGHT HUD SKIN (Original geometric FUI cockpit layout) ---
  if (skin.shell === 'flight-hud') {
    return (
      <TechGridBackdrop>
        <section className="page-section hud-cockpit" aria-labelledby="overview-heading" data-testid="flight-hud-overview">
          {globalInventoryStrip}
          <HudFrame
            title={t.hudDeckTitle}
            subtitle={`${instance?.alias ?? '—'} (${instance?.product.toUpperCase() ?? '—'}) · ${observedAt || '—'} · ${revision || '—'}`}
            status={healthSemantic}
            statusLabel={translateStatus(healthRaw, t)}
            actions={
              <SignalPulse
                label={t.graphPlaneData}
                rate={liveUpBps !== null || liveDownBps !== null ? (liveUpBps ?? 0) + (liveDownBps ?? 0) : null}
                valueText={
                  liveUpBps !== null || liveDownBps !== null
                    ? `${formatUnitValue((liveUpBps ?? 0) + (liveDownBps ?? 0), 'bytes/s')}`
                    : undefined
                }
                motion={effectiveMotion}
                inactiveLabel={liveUpBps !== null || liveDownBps !== null ? '0 B/s' : t.telemetryQualityMissing}
              />
            }
          >
            <div className="hud-three-col">
              <div className="hud-wing">
                <TelemetryReadout
                  label={t.pairsLabel}
                  value={pairs !== null ? pairs.length : null}
                  unit={locale === 'zh-CN' ? '组' : 'pairs'}
                  status={sectionHealth.pairs}
                  meta={sectionHealth.pairs === 'unavailable' ? t.sectionUnavailable : t.authorityLocal}
                />
                <TelemetryReadout
                  label={t.navEndpoints}
                  value={endpoints !== null ? endpoints.length : null}
                  unit={locale === 'zh-CN' ? '个' : 'ep'}
                  status={sectionHealth.endpoints}
                />
                <TelemetryReadout
                  label="RSS"
                  value={rssMbNum}
                  unit="MiB"
                  status={rssMbNum !== null ? 'healthy' : 'unavailable'}
                />
              </div>

              <div className="hud-center">
                <GraphView
                  title={graphPlane === 'data' ? t.graphPlaneData : t.hudTopologyTitle}
                  headerActions={planeToggle}
                  maxHeight={260}
                  nodes={topoNodes}
                  edges={topoEdges}
                  motion={effectiveMotion}
                  notice={graphPlane === 'data' ? t.graphDataPlaneNotice : t.fedGraphNotice}
                  listToggleLabel={t.fedGraphListToggle}
                  graphToggleLabel={t.fedGraphCanvasToggle}
                  onSelectNode={() => onNavigate?.(graphPlane === 'data' ? 'telemetry' : 'federation')}
                  legend={[
                    { label: t.graphPlaneData, kind: 'solid', status: 'healthy' },
                    { label: t.graphPlaneControl, kind: 'dashed', status: 'info' },
                  ]}
                />
              </div>

              <div className="hud-wing">
                <SegmentedGauge
                  label={t.checksVerifiedLabel}
                  ratio={readinessRatio}
                  valueText={readinessText}
                  status={healthSemantic}
                  missingLabel={t.unavailable}
                />
                <TelemetryReadout
                  label={t.rateUpload}
                  value={liveUpBps !== null ? formatUnitValue(liveUpBps, 'bytes/s') : null}
                  status={isMeasuredLive ? 'healthy' : 'unknown'}
                  meta={`SSE: ${sseState ?? 'idle'}`}
                />
                <TelemetryReadout
                  label={t.rateDownload}
                  value={liveDownBps !== null ? formatUnitValue(liveDownBps, 'bytes/s') : null}
                  status={isMeasuredLive ? 'healthy' : 'unknown'}
                  meta={total24hBytes !== null ? `24h: ${formatUnitValue(total24hBytes, 'bytes')}` : t.telemetryQualityMissing}
                />
              </div>
            </div>
          </HudFrame>

          <div className="two-col-grid">
            <HudFrame title={t.attentionItems} status={alerts.length > 0 ? 'warning' : 'healthy'} statusLabel={`${alerts.length}`}>
              <AlertList
                alerts={alerts}
                acknowledgedIds={ackedAlerts}
                onAcknowledge={id => setAckedAlerts(prev => new Set(prev).add(id))}
                acknowledgeLabel={locale === 'zh-CN' ? '已知晓（仅本机界面）' : 'Acknowledge (local UI)'}
                acknowledgedLabel={locale === 'zh-CN' ? '已在界面标记已知晓' : 'Acknowledged locally'}
                emptyTitle={t.noAttentionItems}
              />
            </HudFrame>

            <HudFrame title={t.hudEventsTitle} status={sectionHealth.audit} statusLabel={translateStatus(sectionHealth.audit, t)}>
              <EventTimeline
                events={timelineEvents}
                emptyTitle={t.statusEmpty}
                filterPlaceholder={t.searchPlaceholder}
                detailsLabel={locale === 'zh-CN' ? '详情' : 'Details'}
                statusFilterLabels={locale === 'zh-CN' ? { all: '全部', healthy: '正常', warning: '告警', critical: '失败', unknown: '未知' } : undefined}
              />
            </HudFrame>
          </div>
        </section>
      </TechGridBackdrop>
    )
  }

  // --- COMMAND DECK SKIN (Asymmetric high-density operational workbench) ---
  if (skin.shell === 'sidebar') {
    return (
      <section className="page-section command-deck-overview" aria-labelledby="overview-heading" data-testid="command-deck-overview">
        {globalInventoryStrip}
        <header className="workspace-header">
          <div>
            <h1 id="overview-heading">{t.overviewTitle}</h1>
            <p className="subheading">
              {instance?.name ?? instance?.alias ?? '—'} · {t.observedAt}: {observedAt || '—'} · {t.revision}: {revision || '—'}
            </p>
          </div>
          <StatusBadge status={healthSemantic} label={translateStatus(healthRaw, t)} />
        </header>

        <div className="deck-workbench-grid">
          <div className="deck-main-col">
            <DetailGrid columns={3}>
              <MetricCard
                label={t.pairsLabel}
                value={pairs !== null ? pairs.length : null}
                status={sectionHealth.pairs}
                statusLabel={translateStatus(sectionHealth.pairs, t)}
                source={instance?.alias}
                observedAt={observedAt}
                missingLabel={t.unavailable}
              />
              <MetricCard
                label={t.navEndpoints}
                value={endpoints !== null ? endpoints.length : null}
                status={sectionHealth.endpoints}
                statusLabel={translateStatus(sectionHealth.endpoints, t)}
                source={instance?.alias}
                observedAt={observedAt}
                missingLabel={t.unavailable}
              />
              <MetricCard
                label={locale === 'zh-CN' ? '24h 累计流量' : '24h Traffic'}
                value={total24hBytes !== null ? formatUnitValue(total24hBytes, 'bytes') : null}
                status={isMeasuredLive ? 'healthy' : 'unknown'}
                statusLabel={
                  isMeasuredLive
                    ? locale === 'zh-CN'
                      ? '活跃'
                      : 'Active'
                    : locale === 'zh-CN'
                      ? '空闲'
                      : 'Idle'
                }
                source={instance?.alias}
                observedAt={telemetrySnapshot?.last_sample_at ?? observedAt}
                missingLabel={t.telemetryQualityMissing}
                detail={
                  liveUpBps !== null || liveDownBps !== null ? (
                    <span className="mono-sub">
                      ↑ {formatUnitValue(liveUpBps ?? 0, 'bytes/s')} · ↓ {formatUnitValue(liveDownBps ?? 0, 'bytes/s')}
                    </span>
                  ) : undefined
                }
              />
            </DetailGrid>

            <GraphView
              title={graphPlane === 'data' ? t.graphPlaneData : t.fedGraphTitle}
              headerActions={planeToggle}
              maxHeight={280}
              nodes={topoNodes}
              edges={topoEdges}
              motion={effectiveMotion}
              notice={graphPlane === 'data' ? t.graphDataPlaneNotice : t.fedGraphNotice}
              listToggleLabel={t.fedGraphListToggle}
              graphToggleLabel={t.fedGraphCanvasToggle}
              onSelectNode={() => onNavigate?.(graphPlane === 'data' ? 'telemetry' : 'federation')}
            />
          </div>

          <div className="deck-side-col">
            <article className="panel">
              <h2>{t.attentionItems}</h2>
              <AlertList
                alerts={alerts}
                acknowledgedIds={ackedAlerts}
                onAcknowledge={id => setAckedAlerts(prev => new Set(prev).add(id))}
                acknowledgeLabel={locale === 'zh-CN' ? '已知晓（仅本机界面）' : 'Acknowledge (local UI)'}
                acknowledgedLabel={locale === 'zh-CN' ? '已在界面标记已知晓' : 'Acknowledged locally'}
                emptyTitle={t.noAttentionItems}
              />
            </article>

            {timelineEvents.length > 0 ? (
              <EventTimeline
                title={t.widgetRecentEvents}
                events={timelineEvents}
                emptyTitle={t.statusEmpty}
                filterPlaceholder={t.searchPlaceholder}
                detailsLabel={locale === 'zh-CN' ? '详情' : 'Details'}
                statusFilterLabels={locale === 'zh-CN' ? { all: '全部', healthy: '正常', warning: '告警', critical: '失败', unknown: '未知' } : undefined}
              />
            ) : (
              <article className="panel">
                <h2>{t.widgetRecentEvents}</h2>
                <p className="muted-text">{t.statusEmpty}</p>
              </article>
            )}
          </div>
        </div>
      </section>
    )
  }

  // --- MINIMAL SKIN (Compact linear editorial view) ---
  if (skin.shell === 'minimal') {
    return (
      <section className="page-section minimal-overview" aria-labelledby="overview-heading" data-testid="minimal-overview">
        {globalInventoryStrip}
        <header className="workspace-header">
          <h1 id="overview-heading">{t.overviewTitle}</h1>
          <StatusBadge status={healthSemantic} label={translateStatus(healthRaw, t)} />
        </header>
        <article className="panel minimal-kv-panel">
          <KeyValueList
            items={[
              { key: 'inst', label: t.instanceSelector, value: `${instance?.alias ?? '—'} (${instance?.product ?? '—'})` },
              { key: 'pairs', label: t.pairsLabel, value: pairs !== null ? String(pairs.length) : t.unavailable },
              { key: 'eps', label: t.navEndpoints, value: endpoints !== null ? String(endpoints.length) : t.unavailable },
              { key: 'certs', label: t.certificatesTitle, value: certificates !== null ? String(certificates.length) : t.unavailable },
              { key: 'rss', label: 'RSS', value: rssMbNum !== null ? `${rssMbNum} MiB` : t.unavailable },
              { key: 'obs', label: t.observedAt, value: observedAt || '—' },
              {
                key: 'tel',
                label: t.telemetryTitle,
                value:
                  total24hBytes !== null
                    ? `↑ ${formatUnitValue(liveUpBps ?? 0, 'bytes/s')} · ↓ ${formatUnitValue(liveDownBps ?? 0, 'bytes/s')} · 24h ${formatUnitValue(total24hBytes, 'bytes')}`
                    : t.telemetryQualityMissing,
              },
            ]}
          />
        </article>
        <div className="two-col-grid">
          <article className="panel">
            <h2>{t.attentionItems}</h2>
            <AlertList
              alerts={alerts}
              acknowledgeLabel={locale === 'zh-CN' ? '已知晓（仅本机界面）' : 'Acknowledge (local UI)'}
              acknowledgedLabel={locale === 'zh-CN' ? '已在界面标记已知晓' : 'Acknowledged locally'}
              emptyTitle={t.noAttentionItems}
            />
          </article>
          {timelineEvents.length > 0 ? (
            <EventTimeline
              title={t.widgetRecentEvents}
              events={timelineEvents}
              emptyTitle={t.statusEmpty}
              filterPlaceholder={t.searchPlaceholder}
              detailsLabel={locale === 'zh-CN' ? '详情' : 'Details'}
              statusFilterLabels={locale === 'zh-CN' ? { all: '全部', healthy: '正常', warning: '告警', critical: '失败', unknown: '未知' } : undefined}
            />
          ) : (
            <article className="panel">
              <h2>{t.widgetRecentEvents}</h2>
              <p className="muted-text">{t.statusEmpty}</p>
            </article>
          )}
        </div>
      </section>
    )
  }

  // --- CLASSIC SKIN (Framework DashboardSurface collection grid) ---
  return (
    <section className="page-section classic-overview" aria-labelledby="overview-heading" data-testid="classic-overview">
      {globalInventoryStrip}
      <header className="workspace-header">
        <div>
          <h1 id="overview-heading">{t.overviewTitle}</h1>
          <p className="subheading">
            {instance?.name ?? instance?.alias ?? '—'} · {t.observedAt}: {observedAt || '—'} · {t.revision}: {revision || '—'}
          </p>
        </div>
        <div className="actions">
          <button type="button" className="btn" onClick={() => setEditingGrid(v => !v)}>
            <Sliders size={14} /> {editingGrid ? t.overviewDoneGrid : t.overviewEditGrid}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() =>
              onUpdateWidgets(
                [
                  'instance-health',
                  'federation-summary',
                  'endpoint-status',
                  'certificate-expiry',
                  'routing-policy',
                  'recent-events',
                  'action-alerts',
                  'resource-telemetry',
                ],
                [],
              )
            }
          >
            <RotateCcw size={14} /> {t.overviewResetGrid}
          </button>
        </div>
      </header>

      <div
        className="panel"
        data-testid="live-telemetry-summary-bar"
        title={deploymentMode === 'combined' ? t.authorityCombinedNote : undefined}
      >
        <div className="inline-actions" style={{ justifyContent: 'space-between', width: '100%' }}>
          <div className="inline-actions">
            <StatusBadge
              status={isMeasuredLive ? 'healthy' : 'info'}
              label={
                isMeasuredLive
                  ? locale === 'zh-CN'
                    ? '实时活跃'
                    : 'Live'
                  : locale === 'zh-CN'
                    ? '实时遥测'
                    : 'Live Telemetry'
              }
            />
            <span className="mono-sub" style={{ display: 'inline', fontSize: '0.82rem', color: 'var(--dc-text)' }}>
              {liveUpBps !== null || liveDownBps !== null
                ? `↑ ${formatUnitValue(liveUpBps ?? 0, 'bytes/s')} · ↓ ${formatUnitValue(liveDownBps ?? 0, 'bytes/s')} · 24h: ${formatUnitValue(total24hBytes ?? 0, 'bytes')}`
                : t.telemetryNoData}
            </span>
          </div>
          {onNavigate && (
            <button type="button" className="btn small" onClick={() => onNavigate('telemetry')}>
              {locale === 'zh-CN' ? '遥测详情 →' : 'Telemetry →'}
            </button>
          )}
        </div>
      </div>

      <div className="surface-shell" data-testid="dc-dashboard-surface">
        <DashboardSurface
          key={`${doc.id}-${surfaceProfile}`}
          dashboard={doc}
          profile={surfaceProfile}
          dataBySource={observations}
          locale={locale}
          timeZone={timeZone}
          appearance={appearance}
          initialEditing={editingGrid}
          showToolbar={editingGrid}
          onChange={next => {
            const order = next.instances.map(i => i.id)
            onUpdateWidgets(order, hiddenWidgets)
          }}
        />
      </div>

      <GraphView
        title={graphPlane === 'data' ? t.graphPlaneData : t.fedGraphTitle}
        headerActions={planeToggle}
        maxHeight={280}
        nodes={topoNodes}
        edges={topoEdges}
        motion={effectiveMotion}
        notice={graphPlane === 'data' ? t.graphDataPlaneNotice : t.fedGraphNotice}
        listToggleLabel={t.fedGraphListToggle}
        graphToggleLabel={t.fedGraphCanvasToggle}
        onSelectNode={() => onNavigate?.(graphPlane === 'data' ? 'telemetry' : 'federation')}
      />
    </section>
  )
}
