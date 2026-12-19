import { useMemo, useState } from 'react'
import {
  DashboardSurface,
  type DashboardDocument,
  type Observations,
  type StatusValue,
} from '@dashboard-collections/framework'
import type { AppearancePreset } from '@dashboard-collections/framework/theme'
import type { Locale } from '@dashboard-collections/framework/i18n'
import { AlertTriangle, CheckCircle2, RotateCcw, Sliders } from 'lucide-react'
import type { InstanceSummary, SkinManifest } from '../api/client.ts'
import { translateStatus, translateWidgetId, type ConsoleMessages } from '../i18n/messages.ts'
import { stateBadgeLabel } from '../components/ShellLayout.tsx'

interface Props {
  instance?: InstanceSummary
  statusData: Record<string, unknown> | null
  snapshotData: Record<string, unknown> | null
  certificates: Record<string, unknown>[]
  pairs: Record<string, unknown>[]
  endpoints: Record<string, unknown>[]
  auditItems: Record<string, unknown>[]
  observedAt: string
  revision: string
  skin: SkinManifest
  appearance: AppearancePreset
  locale: Locale
  timeZone: string
  widgetOrder: string[]
  hiddenWidgets: string[]
  t: ConsoleMessages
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
    return {
      id,
      type,
      title: translateWidgetId(id, t),
      sourceRef: id,
      settings: {},
    }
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
    layouts: {
      ultrawide,
      landscape,
      portrait,
      compact,
    },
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
  observedAt,
  revision,
  skin,
  appearance,
  locale,
  timeZone,
  widgetOrder,
  hiddenWidgets,
  t,
  onUpdateWidgets,
}: Props) {
  const [editingGrid, setEditingGrid] = useState(false)

  const counts = (statusData?.counts as Record<string, number> | undefined) ?? {}
  const resources =
    (statusData?.resources as Record<string, unknown> | undefined) ??
    (snapshotData?.resources as Record<string, unknown> | undefined) ??
    {}
  const rssMbNum =
    typeof resources.rss_bytes === 'number'
      ? Number((resources.rss_bytes / (1024 * 1024)).toFixed(1))
      : null
  const rssMb = rssMbNum !== null ? `${rssMbNum} MiB` : '—'
  const health = String(statusData?.health ?? snapshotData?.health ?? instance?.health ?? t.unknown)

  const attention = useMemo(() => {
    const list: string[] = []
    if (instance && instance.state !== 'online') {
      list.push(`${instance.alias}: ${stateBadgeLabel(instance.state, t)}`)
    }
    if (health === 'degraded') {
      list.push(
        locale === 'zh-CN'
          ? '服务健康状态为降级（检查证书或规则库）'
          : 'Service health is degraded (check certificates or rules).',
      )
    }
    for (const cert of certificates) {
      if (cert.status !== 'current') {
        list.push(`${t.certAlertPrefix} (${String(cert.role)}): ${translateStatus(String(cert.status ?? 'unknown'), t)}`)
      }
    }
    for (const pair of pairs) {
      if (pair.status === 'revoked' && pair.revocation_confirmed === false) {
        list.push(
          locale === 'zh-CN'
            ? `联邦配对 ${String(pair.pair_id ?? pair.id).slice(0, 8)} 撤销待收敛`
            : `Pair ${String(pair.pair_id ?? pair.id).slice(0, 8)} revocation pending confirmation`,
        )
      }
    }
    return list
  }, [instance, health, certificates, pairs, locale, t])

  const doc = useMemo(
    () => buildOverviewDocument(instance, widgetOrder, hiddenWidgets, t),
    [instance, widgetOrder, hiddenWidgets, t],
  )

  const observations: Observations = useMemo(() => {
    const ts = observedAt || new Date().toISOString()
    return {
      'instance-health': {
        sourceId: 'instance-health',
        quality: 'measured',
        observedAt: ts,
        model: {
          kind: 'status',
          items: [
            {
              id: 'service',
              label: instance?.name ?? instance?.alias ?? '—',
              status: toStatusValue(health),
              detail: `${instance?.product?.toUpperCase() ?? ''} v${instance?.product_version ?? '?'} · ${stateBadgeLabel(instance?.state, t)}`,
            },
          ],
        },
      },
      'federation-summary': {
        sourceId: 'federation-summary',
        quality: 'measured',
        observedAt: ts,
        model: {
          kind: 'metric',
          value: pairs.length,
          unit: t.pairsLabel,
          label: `${pairs.filter(p => p.grant != null).length} ${t.grantCountUnit}`,
        },
      },
      'endpoint-status': {
        sourceId: 'endpoint-status',
        quality: 'measured',
        observedAt: ts,
        model: {
          kind: 'metric',
          value: endpoints.length,
          unit: t.endpointsLabelShort,
          label: `${endpoints.filter(e => e.health === 'ready').length} ${t.readyCountUnit}`,
        },
      },
      'resource-telemetry': {
        sourceId: 'resource-telemetry',
        quality: rssMbNum !== null ? 'measured' : 'unavailable',
        observedAt: ts,
        model: {
          kind: 'metric',
          value: rssMbNum,
          unit: 'MiB',
          label: resources.pid ? `PID ${String(resources.pid)} (${String(resources.source ?? 'procfs')})` : 'procfs',
        },
      },
      'certificate-expiry': {
        sourceId: 'certificate-expiry',
        quality: 'measured',
        observedAt: ts,
        model: {
          kind: 'status',
          items:
            certificates.length === 0
              ? [{ id: 'none', label: t.noCertificatesObserved, status: 'unknown' }]
              : certificates.map((c, idx) => ({
                  id: `cert-${idx}`,
                  label: String(c.role ?? 'tls'),
                  status: toStatusValue(String(c.status ?? 'unknown')),
                  detail: String(c.expires_at ?? '—'),
                })),
        },
      },
      'routing-policy': {
        sourceId: 'routing-policy',
        quality: 'measured',
        observedAt: ts,
        model: {
          kind: 'status',
          items: [
            {
              id: 'policy',
              label: t.defaultPolicyCard,
              status: 'healthy',
              detail: String(
                statusData?.default_policy ??
                  (snapshotData?.policy as Record<string, unknown> | undefined)?.default_policy ??
                  '—',
              ),
            },
            {
              id: 'inventory',
              label: locale === 'zh-CN' ? '用户 / 订阅数' : 'Users / Subscriptions',
              status: 'healthy',
              detail: `${counts.users ?? (Array.isArray(snapshotData?.users) ? snapshotData.users.length : 0)} / ${counts.subscriptions ?? (Array.isArray(snapshotData?.subscriptions) ? snapshotData.subscriptions.length : 0)}`,
            },
          ],
        },
      },
      'action-alerts': {
        sourceId: 'action-alerts',
        quality: 'measured',
        observedAt: ts,
        model: {
          kind: 'status',
          items:
            attention.length === 0
              ? [{ id: 'ok', label: t.noAttentionItems, status: 'healthy' }]
              : attention.map((msg, idx) => ({ id: `a-${idx}`, label: msg, status: 'degraded' })),
        },
      },
      'recent-events': {
        sourceId: 'recent-events',
        quality: 'measured',
        observedAt: ts,
        model: {
          kind: 'events',
          timeZone,
          items:
            auditItems.length === 0
              ? [
                  {
                    id: 'empty',
                    title: locale === 'zh-CN' ? '暂无最近写入审计记录' : 'No recent mutations logged',
                    at: ts,
                    status: 'healthy',
                  },
                ]
              : auditItems.slice(0, 5).map((ev, idx) => ({
                  id: `ev-${idx}`,
                  title: `${String(ev.action)} · ${translateStatus(String(ev.outcome ?? ''), t)}`,
                  at: String(ev.timestamp ?? ts),
                  status: ev.outcome === 'succeeded' || ev.outcome === 'consumed' ? 'healthy' : 'degraded',
                  detail: String(ev.actor_id ?? ''),
                })),
        },
      },
    }
  }, [
    observedAt,
    health,
    instance,
    pairs,
    endpoints,
    rssMbNum,
    resources,
    certificates,
    statusData,
    snapshotData,
    counts,
    attention,
    auditItems,
    locale,
    timeZone,
    t,
  ])

  const defaultOrder = [
    'instance-health',
    'federation-summary',
    'endpoint-status',
    'certificate-expiry',
    'routing-policy',
    'recent-events',
    'action-alerts',
    'resource-telemetry',
  ]

  return (
    <section className="page-section" aria-labelledby="overview-heading">
      <header className="workspace-header">
        <div>
          <h1 id="overview-heading">{t.overviewTitle}</h1>
          <p className="subheading">
            {instance
              ? `${instance.alias} · ${instance.product.toUpperCase()} · ${instance.instance_id}`
              : t.emptyInstancesTitle}
          </p>
        </div>
        <div className="actions">
          {skin.overviewLayout === 'collection-grid' && (
            <>
              <button type="button" className="btn" onClick={() => setEditingGrid(v => !v)}>
                <Sliders size={14} /> {editingGrid ? t.overviewDoneGrid : t.overviewEditGrid}
              </button>
              <button
                type="button"
                className="btn ghost"
                onClick={() => onUpdateWidgets(defaultOrder, [])}
              >
                <RotateCcw size={14} /> {t.overviewResetGrid}
              </button>
            </>
          )}
        </div>
      </header>

      <div className="meta-strip">
        <span>
          {t.observedAt}: <strong>{observedAt || '—'}</strong>
        </span>
        {revision && (
          <span>
            {t.revision}: <code>{revision}</code>
          </span>
        )}
        <span>
          {t.apiLabel}: <strong>{instance?.api_version ? `v${instance.api_version}` : '—'}</strong>
        </span>
        <span>
          {t.version}: <strong>{instance?.product_version ?? '—'}</strong>
        </span>
      </div>

      <div className={`panel attention-panel ${attention.length > 0 ? 'warn-border' : ''}`}>
        <h2>{t.attentionItems}</h2>
        {attention.length === 0 ? (
          <p className="inline-status good">
            <CheckCircle2 size={15} /> {t.noAttentionItems}
          </p>
        ) : (
          <ul className="plain-list">
            {attention.map((item, idx) => (
              <li key={idx} className="inline-status warn">
                <AlertTriangle size={15} /> {item}
              </li>
            ))}
          </ul>
        )}
      </div>

      {skin.overviewLayout === 'collection-grid' && (
        <div className="surface-shell" data-testid="dc-dashboard-surface">
          <DashboardSurface
            dashboard={doc}
            dataBySource={observations}
            appearance={appearance}
            locale={locale}
            timeZone={timeZone}
            initialEditing={editingGrid}
            showToolbar={editingGrid}
            onChange={next => {
              const nextOrder = next.instances.map(w => w.id)
              const missing = defaultOrder.filter(id => !nextOrder.includes(id))
              onUpdateWidgets([...nextOrder, ...missing], missing)
            }}
          />
        </div>
      )}

      {skin.overviewLayout === 'telemetry-split' && (
        <div className="telemetry-split-grid" data-testid="deck-telemetry-grid">
          <article className="panel">
            <h3>{locale === 'zh-CN' ? '核心遥测' : 'Core Telemetry'}</h3>
            <dl className="kv-list">
              <div><dt>{t.healthLabel}</dt><dd>{translateStatus(health, t)}</dd></div>
              <div><dt>{t.rssLabel}</dt><dd>{rssMb}</dd></div>
              <div><dt>{t.pidLabel}</dt><dd>{String(resources.pid ?? '—')}</dd></div>
              <div><dt>{t.endpointsLabelShort}</dt><dd>{endpoints.length}</dd></div>
              <div>
                <dt>{t.pairsGrantsLabel}</dt>
                <dd>
                  {pairs.length} / {pairs.filter(p => p.grant != null).length}
                </dd>
              </div>
            </dl>
          </article>
          <article className="panel">
            <h3>{t.certificatesTitle}</h3>
            {certificates.length === 0 ? (
              <p className="muted-text">—</p>
            ) : (
              <ul className="plain-list">
                {certificates.map((c, i) => (
                  <li key={i}>
                    <strong>{String(c.role)}</strong>: {translateStatus(String(c.status ?? 'unknown'), t)} · {String(c.expires_at ?? '—')}
                  </li>
                ))}
              </ul>
            )}
          </article>
          <article className="panel">
            <h3>{t.endpointsTitle}</h3>
            {endpoints.length === 0 ? (
              <p className="muted-text">—</p>
            ) : (
              <ul className="plain-list">
                {endpoints.map((ep, i) => (
                  <li key={i}>
                    <strong>{String(ep.label)}</strong> ({String(ep.protocol)}) · {String(ep.host)}:
                    {String(ep.port)} · {translateStatus(String(ep.health ?? 'unknown'), t)}
                  </li>
                ))}
              </ul>
            )}
          </article>
        </div>
      )}

      {skin.overviewLayout === 'linear-stack' && (
        <div className="minimal-stack" data-testid="minimal-overview-stack">
          <div className="panel">
            <dl className="kv-list">
              <div><dt>{t.role}</dt><dd>{instance?.product ?? '—'}</dd></div>
              <div><dt>{t.healthLabel}</dt><dd>{translateStatus(health, t)}</dd></div>
              <div><dt>{t.rssLabel} / {t.pidLabel}</dt><dd>{rssMb} / {String(resources.pid ?? '—')}</dd></div>
              <div><dt>{t.pairsLabel}</dt><dd>{pairs.length}</dd></div>
              <div><dt>{t.endpointsLabelShort}</dt><dd>{endpoints.length}</dd></div>
              <div>
                <dt>{t.certificatesLabel}</dt>
                <dd>{certificates.map(c => `${String(c.role)}:${translateStatus(String(c.status ?? 'unknown'), t)}`).join(', ') || '—'}</dd>
              </div>
            </dl>
          </div>
        </div>
      )}
    </section>
  )
}
