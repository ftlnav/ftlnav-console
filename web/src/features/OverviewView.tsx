import { useMemo, useState } from 'react'
import {
  DashboardSurface,
  type DashboardDocument,
  type Observations,
  type StatusValue,
} from '@dashboard-collections/framework'
import { GraphView, type GraphEdge, type GraphNode } from '@dashboard-collections/framework/graph'
import { HudFrame, SegmentedGauge, TechGridBackdrop, TelemetryReadout } from '@dashboard-collections/framework/hud'
import { AlertList, EventTimeline, type AlertItem, type TimelineEvent } from '@dashboard-collections/framework/observability'
import { StatusBadge, type SemanticStatus } from '@dashboard-collections/framework/overlays'
import { DetailGrid, KeyValueList, MetricCard } from '@dashboard-collections/framework/table'
import type { AppearancePreset } from '@dashboard-collections/framework/theme'
import type { Locale } from '@dashboard-collections/framework/i18n'
import { RotateCcw, Sliders } from 'lucide-react'
import type { InstanceSummary, SkinManifest } from '../api/client.ts'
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
  statusData: Record<string, unknown> | null
  snapshotData: Record<string, unknown> | null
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
  onUpdateWidgets: (order: string[], hidden: string[]) => void
}

function buildOverviewDocument(
  instance: InstanceSummary | undefined,
  widgetOrder: string[],
  hiddenWidgets: string[],
  t: ConsoleMessages,
): DashboardDocument {
  const visible = widgetOrder.filter(id => !hiddenWidgets.includes(id))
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
    defaultProfile: 'landscape',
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
  statusData,
  snapshotData,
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
  onUpdateWidgets,
}: Props) {
  const [editingGrid, setEditingGrid] = useState(false)
  const [ackedAlerts, setAckedAlerts] = useState<Set<string>>(() => new Set())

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
    return list
  }, [instance, statusData, healthRaw, certificates, pairs, observedAt, locale, t])

  // Build static control-plane mini topology from real pairs (NEVER fake traffic!)
  const { topoNodes, topoEdges } = useMemo(() => {
    const nodes: GraphNode[] = []
    const edges: GraphEdge[] = []
    if (instance) {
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
    }
    return { topoNodes: nodes, topoEdges: edges }
  }, [instance, pairs, t])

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

  const observations: Observations = useMemo(() => {
    const ts = observedAt || new Date().toISOString()
    return {
      'instance-health': {
        sourceId: 'instance-health',
        quality: sectionHealth.status === 'healthy' ? 'measured' : 'unavailable',
        observedAt: ts,
        model: {
          kind: 'status',
          items: [
            {
              id: 'service',
              label: instance?.name ?? instance?.alias ?? '—',
              status: toStatusValue(healthRaw),
              detail: `${instance?.product?.toUpperCase() ?? ''} v${instance?.product_version ?? '?'} · ${stateBadgeLabel(instance?.state, t)}`,
            },
          ],
        },
      },
      'federation-summary': {
        sourceId: 'federation-summary',
        quality: pairs !== null ? 'measured' : 'unavailable',
        observedAt: ts,
        model: {
          kind: 'metric',
          label: t.pairsLabel,
          value: pairs !== null ? pairs.length : null,
          unit: 'pairs',
        },
      },
      'endpoint-status': {
        sourceId: 'endpoint-status',
        quality: endpoints !== null ? 'measured' : 'unavailable',
        observedAt: ts,
        model: {
          kind: 'metric',
          label: t.navEndpoints,
          value: endpoints !== null ? endpoints.length : null,
          unit: 'endpoints',
        },
      },
      'certificate-expiry': {
        sourceId: 'certificate-expiry',
        quality: certificates !== null ? 'measured' : 'unavailable',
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
        quality: statusData ? 'measured' : 'unavailable',
        observedAt: ts,
        model: {
          kind: 'status',
          items: [
            {
              id: 'policy',
              label: String(statusData?.default_policy ?? '—'),
              status: toStatusValue(String((statusData?.rules as Record<string, unknown> | undefined)?.status ?? 'unknown')),
              detail: `${t.revision}: ${revision || '—'}`,
            },
          ],
        },
      },
      'recent-events': {
        sourceId: 'recent-events',
        quality: auditItems !== null ? 'measured' : 'unavailable',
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
        quality: rssMbNum !== null ? 'measured' : 'unavailable',
        observedAt: ts,
        model: {
          kind: 'metric',
          label: 'RSS',
          value: rssMbNum,
          unit: 'MiB',
        },
      },
    }
  }, [instance, statusData, certificates, pairs, endpoints, auditItems, alerts, rssMbNum, healthRaw, sectionHealth.status, observedAt, revision, t])

  const readinessRatio =
    sectionHealth.status !== 'healthy'
      ? null
      : healthRaw === 'ready' && alerts.length === 0
        ? 1
        : healthRaw === 'ready'
          ? 0.75
          : 0.35

  // --- FLIGHT HUD SKIN (Original geometric FUI cockpit layout) ---
  if (skin.shell === 'flight-hud') {
    return (
      <TechGridBackdrop>
        <section className="page-section hud-cockpit" aria-labelledby="overview-heading" data-testid="flight-hud-overview">
          <HudFrame
            title={t.hudDeckTitle}
            subtitle={`${instance?.alias ?? '—'} · ${observedAt || '—'} · ${revision || '—'}`}
            status={healthSemantic}
            statusLabel={translateStatus(healthRaw, t)}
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
                  title={t.hudTopologyTitle}
                  nodes={topoNodes}
                  edges={topoEdges}
                  motion={effectiveMotion}
                  notice={t.telemetryPending008B}
                  listToggleLabel={t.fedGraphListToggle}
                  graphToggleLabel={t.fedGraphCanvasToggle}
                  onSelectNode={() => onNavigate?.('federation')}
                  legend={[{ label: t.fedGraphTitle, kind: 'dashed', status: 'healthy' }]}
                />
              </div>

              <div className="hud-wing">
                <SegmentedGauge
                  label={t.hudReadinessLabel}
                  ratio={readinessRatio}
                  status={healthSemantic}
                  missingLabel={t.unavailable}
                />
                <TelemetryReadout
                  label={t.certificatesTitle}
                  value={certificates !== null ? certificates.length : null}
                  unit={locale === 'zh-CN' ? '份' : 'certs'}
                  status={sectionHealth.certificates}
                />
                <div className="hud-telemetry-note" data-testid="telemetry-008b-notice">
                  <StatusBadge status="info" label="008B" />
                  <span>{t.telemetryPending008B}</span>
                </div>
              </div>
            </div>
          </HudFrame>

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
        </section>
      </TechGridBackdrop>
    )
  }

  // --- COMMAND DECK SKIN (Precision operational split) ---
  if (skin.shell === 'sidebar') {
    return (
      <section className="page-section command-deck-overview" aria-labelledby="overview-heading" data-testid="command-deck-overview">
        <header className="workspace-header">
          <div>
            <h1 id="overview-heading">{t.overviewTitle}</h1>
            <p className="subheading">
              {instance?.name ?? instance?.alias ?? '—'} · {t.observedAt}: {observedAt || '—'} · {t.revision}: {revision || '—'}
            </p>
          </div>
          <StatusBadge status={healthSemantic} label={translateStatus(healthRaw, t)} />
        </header>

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
            label={t.widgetResourceTelemetry}
            value={rssMbNum}
            unit="MiB"
            status={rssMbNum !== null ? 'healthy' : 'unavailable'}
            statusLabel={rssMbNum !== null ? t.statusHealthy : t.unavailable}
            source={instance?.alias}
            observedAt={observedAt}
            missingLabel={t.unavailable}
            detail={<span className="dc-muted" data-testid="telemetry-008b-notice">{t.telemetryPending008B}</span>}
          />
        </DetailGrid>

        <div className="two-col-grid">
          <GraphView
            title={t.fedGraphTitle}
            nodes={topoNodes}
            edges={topoEdges}
            motion={effectiveMotion}
            notice={t.fedGraphNotice}
            listToggleLabel={t.fedGraphListToggle}
            graphToggleLabel={t.fedGraphCanvasToggle}
            onSelectNode={() => onNavigate?.('federation')}
          />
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
        </div>

        <EventTimeline
          title={t.widgetRecentEvents}
          events={timelineEvents}
          emptyTitle={t.statusEmpty}
          filterPlaceholder={t.searchPlaceholder}
          detailsLabel={locale === 'zh-CN' ? '详情' : 'Details'}
          statusFilterLabels={locale === 'zh-CN' ? { all: '全部', healthy: '正常', warning: '告警', critical: '失败', unknown: '未知' } : undefined}
        />
      </section>
    )
  }

  // --- MINIMAL SKIN (Compact linear stack) ---
  if (skin.shell === 'minimal') {
    return (
      <section className="page-section minimal-overview" aria-labelledby="overview-heading" data-testid="minimal-overview">
        <header className="workspace-header">
          <h1 id="overview-heading">{t.overviewTitle}</h1>
          <StatusBadge status={healthSemantic} label={translateStatus(healthRaw, t)} />
        </header>
        <article className="panel">
          <KeyValueList
            items={[
              { key: 'inst', label: t.instanceSelector, value: `${instance?.alias ?? '—'} (${instance?.product ?? '—'})` },
              { key: 'pairs', label: t.pairsLabel, value: pairs !== null ? String(pairs.length) : t.unavailable },
              { key: 'eps', label: t.navEndpoints, value: endpoints !== null ? String(endpoints.length) : t.unavailable },
              { key: 'certs', label: t.certificatesTitle, value: certificates !== null ? String(certificates.length) : t.unavailable },
              { key: 'rss', label: 'RSS', value: rssMbNum !== null ? `${rssMbNum} MiB` : t.unavailable },
              { key: 'obs', label: t.observedAt, value: observedAt || '—' },
              { key: 'tel', label: t.widgetResourceTelemetry, value: t.telemetryPending008B },
            ]}
          />
        </article>
        <article className="panel">
          <h2>{t.attentionItems}</h2>
          <AlertList
            alerts={alerts}
            acknowledgeLabel={locale === 'zh-CN' ? '已知晓（仅本机界面）' : 'Acknowledge (local UI)'}
            acknowledgedLabel={locale === 'zh-CN' ? '已在界面标记已知晓' : 'Acknowledged locally'}
            emptyTitle={t.noAttentionItems}
          />
        </article>
        <EventTimeline
          title={t.widgetRecentEvents}
          events={timelineEvents}
          emptyTitle={t.statusEmpty}
          filterPlaceholder={t.searchPlaceholder}
          detailsLabel={locale === 'zh-CN' ? '详情' : 'Details'}
          statusFilterLabels={locale === 'zh-CN' ? { all: '全部', healthy: '正常', warning: '告警', critical: '失败', unknown: '未知' } : undefined}
        />
      </section>
    )
  }

  // --- CLASSIC SKIN (Framework DashboardSurface collection grid) ---
  return (
    <section className="page-section classic-overview" aria-labelledby="overview-heading" data-testid="classic-overview">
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

      <div className="panel" data-testid="telemetry-008b-notice">
        <StatusBadge status="info" label="008B" /> <span className="muted-text">{t.telemetryPending008B}</span>
      </div>

      <div className="surface-shell" data-testid="dc-dashboard-surface">
        <DashboardSurface
          dashboard={doc}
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
        title={t.fedGraphTitle}
        nodes={topoNodes}
        edges={topoEdges}
        motion={effectiveMotion}
        notice={t.fedGraphNotice}
        listToggleLabel={t.fedGraphListToggle}
        graphToggleLabel={t.fedGraphCanvasToggle}
        onSelectNode={() => onNavigate?.('federation')}
      />
    </section>
  )
}
