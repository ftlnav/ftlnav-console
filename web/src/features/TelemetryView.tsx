import { useEffect, useMemo, useState } from 'react'
import { TimeSeriesChart, formatUnitValue, type TimeSeries } from '@dashboard-collections/framework/charts'
import { HudFrame, SegmentedGauge } from '@dashboard-collections/framework/hud'
import {
  DiagnosticsPanel,
  EventTimeline,
  type DiagnosticCheck,
  type LiveConnectionState,
  type TimelineEvent,
} from '@dashboard-collections/framework/observability'
import { EmptyState, StatusBadge, type SemanticStatus } from '@dashboard-collections/framework/overlays'
import { DataTable, DetailGrid, MetricCard } from '@dashboard-collections/framework/table'
import {
  api,
  ApiError,
  type InstanceSummary,
  type TelemetryBreakdownRow,
  type TelemetryCapabilities,
  type TelemetryEventItem,
  type TelemetrySeriesResponse,
  type TelemetrySnapshot,
} from '../api/client.ts'
import type { ConsoleMessages } from '../i18n/messages.ts'

type TimeRangeKey = '1h' | '24h' | '30d' | '365d'
type RateUnit = 'bytes/s' | 'bits/s'

interface Props {
  instance: InstanceSummary
  deploymentMode: 'hub_only' | 'outpost_only' | 'combined' | 'empty'
  liveSnapshot: TelemetrySnapshot | null
  liveEvents: TelemetryEventItem[] | null
  liveError?: string | null
  sseState: LiveConnectionState
  refreshTick: number
  t: ConsoleMessages
}

function qualitySemantic(q?: string): SemanticStatus {
  switch (q) {
    case 'measured':
      return 'healthy'
    case 'partial':
      return 'partial'
    case 'stale':
      return 'stale'
    case 'unsupported':
      return 'unsupported'
    default:
      return 'unknown'
  }
}

function qualityLabel(q: string | undefined, t: ConsoleMessages): string {
  switch (q) {
    case 'measured':
      return t.telemetryQualityMeasured
    case 'partial':
      return t.telemetryQualityPartial
    case 'stale':
      return t.telemetryQualityStale
    case 'unsupported':
      return t.telemetryQualityUnsupported
    default:
      return t.telemetryQualityMissing
  }
}

export function TelemetryView({
  instance,
  deploymentMode,
  liveSnapshot,
  liveEvents,
  liveError,
  sseState,
  refreshTick,
  t,
}: Props) {
  const [range, setRange] = useState<TimeRangeKey>('1h')
  const [rateUnit, setRateUnit] = useState<RateUnit>('bytes/s')
  const [protocolFilter, setProtocolFilter] = useState<string>('')
  const [endpointFilter, setEndpointFilter] = useState<string>('')
  const [userFilter, setUserFilter] = useState<string>('')

  const [caps, setCaps] = useState<TelemetryCapabilities | null>(null)
  const [fetchedSnapshot, setFetchedSnapshot] = useState<TelemetrySnapshot | null>(null)
  const [seriesData, setSeriesData] = useState<TelemetrySeriesResponse | null>(null)
  const [fetchedEvents, setFetchedEvents] = useState<TelemetryEventItem[]>([])
  const [error, setError] = useState<string>('')
  const [unsupported, setUnsupported] = useState(false)

  const snapshot = liveSnapshot ?? fetchedSnapshot
  const events = liveEvents ?? fetchedEvents
  const isHub = instance.product === 'hub'

  const resolution: 'raw_5s' | 'minute' | 'hour' | 'day' = useMemo(() => {
    if (range === '1h') return isHub ? 'minute' : 'raw_5s'
    if (range === '24h') return 'minute'
    if (range === '30d') return 'hour'
    return 'day'
  }, [range, isHub])

  useEffect(() => {
    setCaps(null)
    setFetchedSnapshot(null)
    setSeriesData(null)
    setFetchedEvents([])
    setError('')
    setUnsupported(false)
    if (instance.state !== 'online') return
    const ctrl = new AbortController()
    let cancelled = false
    void Promise.all([
      api.getTelemetryCapabilities(instance.alias, ctrl.signal),
      api.getTelemetrySnapshot(instance.alias, ctrl.signal),
      api.getTelemetryEvents(instance.alias, 50, ctrl.signal),
    ])
      .then(([c, s, e]) => {
        if (cancelled || ctrl.signal.aborted) return
        setCaps(c.data)
        setFetchedSnapshot(s.data)
        setFetchedEvents(e.data.items ?? [])
      })
      .catch(err => {
        if (cancelled || ctrl.signal.aborted) return
        if (err instanceof ApiError && err.code === 'not_supported') {
          setUnsupported(true)
        } else {
          setError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
        }
      })
    return () => {
      cancelled = true
      ctrl.abort()
    }
  }, [instance.alias, instance.state, refreshTick])

  useEffect(() => {
    if (instance.state !== 'online' || unsupported) return
    const ctrl = new AbortController()
    let cancelled = false
    const nowSec = Math.floor(Date.now() / 1000)
    const spanSecs =
      range === '1h' ? 3600 : range === '24h' ? 86400 : range === '30d' ? 30 * 86400 : 365 * 86400
    void api
      .getTelemetrySeries(
        instance.alias,
        {
          resolution,
          from_ts: nowSec - spanSecs,
          to_ts: nowSec,
          protocol: protocolFilter || undefined,
          endpoint_id: endpointFilter || undefined,
          user_id: isHub && userFilter ? userFilter : undefined,
          max_points: 720,
        },
        ctrl.signal,
      )
      .then(res => {
        if (!cancelled && !ctrl.signal.aborted) {
          setSeriesData(res.data)
        }
      })
      .catch(err => {
        if (!cancelled && !ctrl.signal.aborted) {
          if (err instanceof ApiError && err.code === 'not_supported') {
            setUnsupported(true)
          }
        }
      })
    return () => {
      cancelled = true
      ctrl.abort()
    }
  }, [
    instance.alias,
    instance.state,
    resolution,
    range,
    protocolFilter,
    endpointFilter,
    userFilter,
    isHub,
    unsupported,
    refreshTick,
    snapshot?.telemetry_revision,
  ])

  const unitMult = rateUnit === 'bits/s' ? 8 : 1
  const rateUnitStr = rateUnit === 'bits/s' ? 'bits/s' : 'bytes/s'

  const chartSeries: readonly TimeSeries[] = useMemo(() => {
    const pts = seriesData?.points ?? []
    if (pts.length === 0) return []
    const uploadPts = pts.map(p => ({
      ts: p.ts * 1000,
      value: p.gap || p.upload_bps === null ? null : Number((p.upload_bps * unitMult).toFixed(2)),
    }))
    const downloadPts = pts.map(p => ({
      ts: p.ts * 1000,
      value: p.gap || p.download_bps === null ? null : Number((p.download_bps * unitMult).toFixed(2)),
    }))
    const observedRatio = pts.filter(p => !p.gap && p.upload_bps !== null).length / pts.length
    return [
      {
        id: 'upload',
        label: t.rateUpload,
        unit: rateUnitStr,
        source: `${instance.alias} (${resolution})`,
        coverage: observedRatio,
        points: uploadPts,
      },
      {
        id: 'download',
        label: t.rateDownload,
        unit: rateUnitStr,
        source: `${instance.alias} (${resolution})`,
        coverage: observedRatio,
        points: downloadPts,
      },
    ]
  }, [seriesData, unitMult, rateUnitStr, instance.alias, resolution, t])

  const upLive =
    snapshot?.rates_bps?.upload !== null && snapshot?.rates_bps?.upload !== undefined
      ? Number((snapshot.rates_bps.upload * unitMult).toFixed(2))
      : null
  const downLive =
    snapshot?.rates_bps?.download !== null && snapshot?.rates_bps?.download !== undefined
      ? Number((snapshot.rates_bps.download * unitMult).toFixed(2))
      : null
  const windowTotals = snapshot?.totals_bytes?.[range]

  const storage = snapshot?.storage ?? caps?.storage
  const storageRatio =
    storage && storage.max_storage_bytes > 0
      ? Math.min(1, storage.total_bytes / storage.max_storage_bytes)
      : null

  const diagChecks: DiagnosticCheck[] = useMemo(() => {
    const list: DiagnosticCheck[] = [
      {
        id: 'quality',
        label: t.telemetryQualityLabel,
        status: qualitySemantic(snapshot?.quality),
        statusLabel: qualityLabel(snapshot?.quality, t),
        summary: snapshot?.last_sample_at
          ? `last_sample_at=${snapshot.last_sample_at} · rev=${snapshot.telemetry_revision}`
          : t.telemetryNoData,
      },
      {
        id: 'storage',
        label: t.telemetryStorageTitle,
        status: storage?.watermark_exceeded ? 'warning' : storage ? 'healthy' : 'unknown',
        statusLabel: storage?.watermark_exceeded ? t.statusPartial : t.statusHealthy,
        summary: storage
          ? `${formatUnitValue(storage.total_bytes, 'bytes')} / ${formatUnitValue(storage.max_storage_bytes, 'bytes')} · raw=${storage.raw_series_count} min=${storage.minute_rows} hr=${storage.hour_rows} day=${storage.day_rows} · dropped=${storage.dropped_samples}`
          : '—',
      },
    ]
    for (const p of snapshot?.federation_push ?? []) {
      list.push({
        id: `push-${p.pair_id}`,
        label: `Federation Push (${p.pair_id.slice(0, 8)})`,
        status: p.status === 'ok' ? 'healthy' : p.status === 'not_supported' ? 'unsupported' : 'warning',
        statusLabel: p.status,
        summary: `seq=${p.last_pushed_seq} accepted=${p.accepted_total} dup=${p.duplicate_total} rej=${p.rejected_total}`,
        rawCode: p.last_error ?? undefined,
      })
    }
    return list
  }, [snapshot, storage, t])

  const timelineEvents: TimelineEvent[] = useMemo(
    () =>
      events.map(ev => ({
        id: ev.id,
        timestamp: new Date(ev.ts * 1000).toISOString(),
        category: ev.category,
        title: ev.title,
        actor: ev.source,
        status:
          ev.severity === 'critical'
            ? 'critical'
            : ev.severity === 'warning'
              ? 'warning'
              : 'healthy',
        summary: ev.detail ?? undefined,
      })),
    [events],
  )

  if (unsupported || liveError === 'not_supported') {
    return (
      <section className="page-section" data-testid="telemetry-view">
        <header className="workspace-header">
          <div>
            <h1>{t.telemetryTitle}</h1>
            <p className="subheading">{t.telemetrySubtitle}</p>
          </div>
        </header>
        <EmptyState title={t.statusUnsupported} description={t.telemetryUnsupported} />
      </section>
    )
  }

  return (
    <section className="page-section" data-testid="telemetry-view" aria-labelledby="telemetry-heading">
      <header className="workspace-header">
        <div>
          <h1 id="telemetry-heading">{t.telemetryTitle}</h1>
          <p className="subheading">{t.telemetrySubtitle}</p>
        </div>
        <div className="actions">
          <div className="btn-group" role="group" aria-label="Rate unit">
            <button
              type="button"
              className={`btn ${rateUnit === 'bytes/s' ? 'primary' : 'ghost'}`}
              data-testid="unit-bytes-btn"
              onClick={() => setRateUnit('bytes/s')}
            >
              {t.unitBytesPerSec}
            </button>
            <button
              type="button"
              className={`btn ${rateUnit === 'bits/s' ? 'primary' : 'ghost'}`}
              data-testid="unit-bits-btn"
              onClick={() => setRateUnit('bits/s')}
            >
              {t.unitBitsPerSec}
            </button>
          </div>
          <div className="btn-group" role="group" aria-label="Time range">
            {(['1h', '24h', '30d', '365d'] as const).map(rk => (
              <button
                key={rk}
                type="button"
                className={`btn ${range === rk ? 'primary' : 'ghost'}`}
                data-testid={`range-${rk}-btn`}
                onClick={() => setRange(rk)}
              >
                {rk === '1h' ? t.range1h : rk === '24h' ? t.range24h : rk === '30d' ? t.range30d : t.range365d}
              </button>
            ))}
          </div>
        </div>
      </header>

      {error && (
        <div className="alert-box danger" role="alert">
          {error}
        </div>
      )}

      {/* Explicit semantic boundary notices */}
      <div className="telemetry-notices" data-testid="telemetry-boundaries">
        <StatusBadge status="info" label={t.directTrafficUnobservable} />
        {isHub && <StatusBadge status="info" label={t.attributionScopeLogical} />}
        {deploymentMode === 'combined' && <StatusBadge status="warning" label={t.authorityCombinedNote} />}
      </div>

      {/* Live Rate & Cumulative KPI Row */}
      <HudFrame
        title={`${instance.name ?? instance.alias} · ${instance.product.toUpperCase()} (${resolution})`}
        subtitle={`SSE: ${sseState} · rev ${snapshot?.telemetry_revision ?? 0}`}
        status={qualitySemantic(snapshot?.quality)}
        statusLabel={qualityLabel(snapshot?.quality, t)}
      >
        <DetailGrid columns={3}>
          <MetricCard
            label={t.rateUpload}
            value={upLive}
            unit={rateUnit === 'bits/s' ? 'bit/s' : 'B/s'}
            status={qualitySemantic(snapshot?.quality)}
            statusLabel={qualityLabel(snapshot?.quality, t)}
            source={instance.alias}
            observedAt={snapshot?.last_sample_at ?? undefined}
          />
          <MetricCard
            label={t.rateDownload}
            value={downLive}
            unit={rateUnit === 'bits/s' ? 'bit/s' : 'B/s'}
            status={qualitySemantic(snapshot?.quality)}
            statusLabel={qualityLabel(snapshot?.quality, t)}
            source={instance.alias}
            observedAt={snapshot?.last_sample_at ?? undefined}
          />
          <MetricCard
            label={`${t.windowTotalTraffic} (${range})`}
            value={windowTotals ? formatUnitValue(windowTotals.total, 'bytes') : null}
            status={windowTotals ? 'healthy' : 'unknown'}
            statusLabel={
              windowTotals
                ? `↑ ${formatUnitValue(windowTotals.upload, 'bytes')} · ↓ ${formatUnitValue(windowTotals.download, 'bytes')}`
                : t.telemetryQualityMissing
            }
            source={snapshot?.authority ?? instance.product}
          />
        </DetailGrid>
        <SegmentedGauge
          label={t.telemetryStorageTitle}
          ratio={storageRatio}
          valueText={
            storage
              ? `${formatUnitValue(storage.total_bytes, 'bytes')} / ${formatUnitValue(storage.max_storage_bytes, 'bytes')}`
              : '—'
          }
          status={storage?.watermark_exceeded ? 'warning' : 'healthy'}
        />
      </HudFrame>

      {/* Filter Bar + TimeSeriesChart (Framework generic chart with explicit null gaps) */}
      <article className="panel" data-testid="telemetry-chart-panel">
        <div className="panel-toolbar">
          <label className="compact-select">
            <span>Protocol</span>
            <select value={protocolFilter} onChange={e => setProtocolFilter(e.target.value)}>
              <option value="">{t.telemetryFilterAll}</option>
              <option value="hysteria2">Hysteria2</option>
              <option value="vless_reality">VLESS+REALITY</option>
            </select>
          </label>
          {(snapshot?.by_endpoint?.length ?? 0) > 0 && (
            <label className="compact-select">
              <span>Endpoint</span>
              <select value={endpointFilter} onChange={e => setEndpointFilter(e.target.value)}>
                <option value="">{t.telemetryFilterAll}</option>
                {(snapshot?.by_endpoint ?? []).map(ep => (
                  <option key={ep.endpoint_id} value={ep.endpoint_id}>
                    {ep.endpoint_id?.slice(0, 10)} ({ep.protocol})
                  </option>
                ))}
              </select>
            </label>
          )}
          {isHub && (snapshot?.by_user?.length ?? 0) > 0 && (
            <label className="compact-select">
              <span>User</span>
              <select value={userFilter} onChange={e => setUserFilter(e.target.value)}>
                <option value="">{t.telemetryFilterAll}</option>
                {(snapshot?.by_user ?? []).map(u => (
                  <option key={u.user_id} value={u.user_id}>
                    {u.user_name ?? u.user_id?.slice(0, 8)}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        <TimeSeriesChart
          title={`${t.telemetryTitle} (${range} · ${resolution})`}
          series={chartSeries}
          emptyTitle={t.telemetryNoData}
        />
      </article>

      {/* Breakdown Tables (Protocol & Endpoint on both; User/Logical Device/Subscription on Hub) */}
      <div className="split-grid">
        <article className="panel">
          <h2>{t.telemetryByProtocol}</h2>
          <DataTable<TelemetryBreakdownRow>
            rows={snapshot?.by_protocol ?? []}
            getRowId={r => r.protocol ?? 'unknown'}
            emptyTitle={t.telemetryNoData}
            columns={[
              { id: 'proto', header: 'Protocol', render: r => <code>{r.protocol}</code>, sortValue: r => r.protocol ?? '' },
              {
                id: 'up_rate',
                header: t.rateUpload,
                render: r => formatUnitValue(r.upload_bps * unitMult, rateUnitStr),
                sortValue: r => r.upload_bps,
              },
              {
                id: 'dn_rate',
                header: t.rateDownload,
                render: r => formatUnitValue(r.download_bps * unitMult, rateUnitStr),
                sortValue: r => r.download_bps,
              },
              {
                id: 'up_24h',
                header: '↑ 24h',
                render: r => formatUnitValue(r.upload_bytes_24h, 'bytes'),
                sortValue: r => r.upload_bytes_24h,
              },
              {
                id: 'dn_24h',
                header: '↓ 24h',
                render: r => formatUnitValue(r.download_bytes_24h, 'bytes'),
                sortValue: r => r.download_bytes_24h,
              },
            ]}
          />
        </article>

        <article className="panel">
          <h2>{t.telemetryByEndpoint}</h2>
          <DataTable<TelemetryBreakdownRow>
            rows={snapshot?.by_endpoint ?? []}
            getRowId={r => r.endpoint_id ?? 'unknown'}
            emptyTitle={t.telemetryNoData}
            columns={[
              {
                id: 'ep',
                header: 'Endpoint',
                render: r => (
                  <span>
                    <code>{r.endpoint_id?.slice(0, 12)}</code>{' '}
                    <small className="dc-muted">{r.protocol}</small>
                  </span>
                ),
                sortValue: r => r.endpoint_id ?? '',
              },
              {
                id: 'up_24h',
                header: '↑ 24h',
                render: r => formatUnitValue(r.upload_bytes_24h, 'bytes'),
                sortValue: r => r.upload_bytes_24h,
              },
              {
                id: 'dn_24h',
                header: '↓ 24h',
                render: r => formatUnitValue(r.download_bytes_24h, 'bytes'),
                sortValue: r => r.download_bytes_24h,
              },
            ]}
          />
        </article>
      </div>

      {isHub && (
        <div className="split-grid" data-testid="hub-attribution-section">
          <article className="panel">
            <h2>{t.telemetryByUser}</h2>
            <DataTable<TelemetryBreakdownRow>
              rows={snapshot?.by_user ?? []}
              getRowId={r => r.user_id ?? 'unknown'}
              emptyTitle={t.telemetryNoData}
              columns={[
                { id: 'user', header: 'User', render: r => r.user_name ?? r.user_id?.slice(0, 10), sortValue: r => r.user_name ?? '' },
                { id: 'up_24h', header: '↑ 24h', render: r => formatUnitValue(r.upload_bytes_24h, 'bytes'), sortValue: r => r.upload_bytes_24h },
                { id: 'dn_24h', header: '↓ 24h', render: r => formatUnitValue(r.download_bytes_24h, 'bytes'), sortValue: r => r.download_bytes_24h },
              ]}
            />
          </article>

          <article className="panel">
            <h2>{t.telemetryByDevice}</h2>
            <p className="muted-text">{t.attributionScopeLogical}</p>
            <DataTable<TelemetryBreakdownRow>
              rows={snapshot?.by_device ?? []}
              getRowId={r => r.device_id ?? 'unknown'}
              emptyTitle={t.telemetryNoData}
              columns={[
                {
                  id: 'dev',
                  header: 'Logical Device',
                  render: r => (
                    <span>
                      <strong>{r.device_name ?? r.device_id?.slice(0, 10)}</strong>{' '}
                      <small className="dc-muted">({r.user_name})</small>
                    </span>
                  ),
                  sortValue: r => r.device_name ?? '',
                },
                { id: 'up_24h', header: '↑ 24h', render: r => formatUnitValue(r.upload_bytes_24h, 'bytes'), sortValue: r => r.upload_bytes_24h },
                { id: 'dn_24h', header: '↓ 24h', render: r => formatUnitValue(r.download_bytes_24h, 'bytes'), sortValue: r => r.download_bytes_24h },
              ]}
            />
            {snapshot?.unattributed_bytes_24h && snapshot.unattributed_bytes_24h.total > 0 && (
              <div className="banner info">
                {t.telemetryUnattributed}: {formatUnitValue(snapshot.unattributed_bytes_24h.total, 'bytes')}
              </div>
            )}
          </article>
        </div>
      )}

      {/* Diagnostics + Telemetry Events */}
      <div className="split-grid">
        <DiagnosticsPanel title={t.telemetryStorageTitle} checks={diagChecks} rawPayload={storage} />
        <EventTimeline title={t.hudEventsTitle} events={timelineEvents} emptyTitle={t.telemetryNoData} />
      </div>
    </section>
  )
}
