import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Radio, ShieldCheck } from 'lucide-react'
import { LiveStreamToolbar, type LiveCaptureMode } from '@dashboard-collections/framework/observability'
import { StatusBadge, type SemanticStatus } from '@dashboard-collections/framework/overlays'
import { DataTable, type DataTableColumn } from '@dashboard-collections/framework/table'
import {
  api,
  ApiError,
  type ConsolePreferences,
  type InstanceSummary,
  type LiveFlowEvent,
  type LiveFlowMode,
  type LiveFlowSnapshot,
  type TelemetrySnapshot,
} from '../api/client.ts'
import type { ConsoleMessages } from '../i18n/messages.ts'
import { GeoMapSection } from './GeoMapSection.tsx'

interface AuthEnrichment {
  userName: string
  deviceName: string
  subscriptionId?: string
}

interface Props {
  instance: InstanceSummary
  allInstances?: InstanceSummary[]
  telemetrySnapshot?: TelemetrySnapshot | null
  preferences?: ConsolePreferences
  effectiveMotion?: 'off' | 'standard'
  locale?: 'zh-CN' | 'en'
  onSavePreferences?: (next: ConsolePreferences) => Promise<void>
  canWrite: boolean
  refreshTick: number
  compactDrawer?: boolean
  t: ConsoleMessages
  onExplainInHub?: (hubAlias: string, targetHost: string) => void
}

const GRACE_OPTIONS = [60, 180, 300, 600, 1800] as const

function maskHost(host: string): string {
  const trimmed = host.trim()
  if (!trimmed) return '—'
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(trimmed)) {
    const parts = trimmed.split('.')
    return `${parts[0]}.${parts[1]}.*.*`
  }
  if (trimmed.includes(':')) {
    const head = trimmed.split(':').slice(0, 2).join(':')
    return `${head}:****`
  }
  const labels = trimmed.split('.')
  if (labels.length <= 2) {
    return `${labels[0].slice(0, 2)}***.${labels[1] ?? ''}`
  }
  return `***.${labels.slice(-2).join('.')}`
}

function formatCountdown(secs?: number | null): string {
  if (secs === null || secs === undefined) return '—'
  const m = Math.floor(secs / 60)
  const s = secs % 60
  return m > 0 ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`
}

function useCompactCards(compactDrawer: boolean): boolean {
  const [narrow, setNarrow] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 768px)').matches
      : false,
  )
  useEffect(() => {
    if (compactDrawer || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return
    }
    const mq = window.matchMedia('(max-width: 768px)')
    const onChange = (e: MediaQueryListEvent) => setNarrow(e.matches)
    setNarrow(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [compactDrawer])
  return compactDrawer || narrow
}

export function LiveFlowsView({
  instance,
  allInstances = [],
  telemetrySnapshot,
  preferences,
  effectiveMotion = 'standard',
  locale = 'zh-CN',
  onSavePreferences,
  canWrite,
  refreshTick,
  compactDrawer = false,
  t,
  onExplainInHub,
}: Props) {
  const useCardList = useCompactCards(compactDrawer)
  const [cardPage, setCardPage] = useState(0)
  const [snapshot, setSnapshot] = useState<LiveFlowSnapshot | null>(null)
  const [events, setEvents] = useState<LiveFlowEvent[]>([])
  const [paused, setPaused] = useState(false)
  const [masked, setMasked] = useState(false)
  const [search, setSearch] = useState('')
  const [protoFilter, setProtoFilter] = useState('')
  const [netFilter, setNetFilter] = useState('')
  const [error, setError] = useState('')
  const [busyAction, setBusyAction] = useState(false)
  const [authMap, setAuthMap] = useState<Record<string, AuthEnrichment>>({})

  const latestSeqRef = useRef(0)
  const pausedRef = useRef(paused)
  pausedRef.current = paused

  const hubInstances = useMemo(
    () => allInstances.filter(i => i.product === 'hub' && i.state === 'online'),
    [allInstances],
  )
  const primaryHub = hubInstances[0]
  const writable = canWrite && instance.write_supported

  // Reset state on instance switch
  useEffect(() => {
    latestSeqRef.current = 0
    setSnapshot(null)
    setEvents([])
    setError('')
    setAuthMap({})
  }, [instance.instance_id])

  // Combined-mode read-only enrichment from local Hub inventory (never alters authorization boundaries)
  useEffect(() => {
    if (hubInstances.length === 0) return
    let cancelled = false
    const ctrl = new AbortController()
    void Promise.all(
      hubInstances.map(h => api.getSubscriptions(h.alias, undefined, ctrl.signal).catch(() => null)),
    ).then(results => {
      if (cancelled) return
      const next: Record<string, AuthEnrichment> = {}
      for (const res of results) {
        for (const sub of res?.data?.items ?? []) {
          const userName = String(sub.user_name ?? '')
          const deviceName = String(sub.device_name ?? '')
          const subId = String(sub.id ?? '')
          const bindings = Array.isArray(sub.bindings) ? (sub.bindings as Array<Record<string, unknown>>) : []
          for (const b of bindings) {
            const aid = String(b.authorization_id ?? b.id ?? '')
            if (aid) next[aid] = { userName, deviceName, subscriptionId: subId }
          }
          if (typeof sub.authorization_id === 'string' && sub.authorization_id) {
            next[sub.authorization_id] = { userName, deviceName, subscriptionId: subId }
          }
        }
      }
      setAuthMap(next)
    })
    return () => {
      cancelled = true
      ctrl.abort()
    }
  }, [hubInstances, refreshTick])

  const pollOnce = useCallback(
    async (fullReset = false, signal?: AbortSignal) => {
      if (instance.state !== 'online') return
      try {
        const res = await api.getLiveFlows(
          instance.alias,
          {
            since_seq: fullReset ? undefined : latestSeqRef.current || undefined,
            limit: 300,
          },
          signal,
        )
        if (signal?.aborted) return
        const snap = res.data
        const snapItems = Array.isArray(snap.items) ? snap.items : []
        setSnapshot(snap)
        latestSeqRef.current = snap.latest_seq
        if (!pausedRef.current || fullReset) {
          if (fullReset || snap.buffered_events === 0) {
            setEvents(snapItems.slice().reverse())
          } else if (snapItems.length > 0) {
            setEvents(prev => {
              const seen = new Set(prev.map(e => e.seq))
              const incoming = snapItems.filter(e => !seen.has(e.seq))
              if (incoming.length === 0) return prev
              return [...incoming.reverse(), ...prev].slice(0, 500)
            })
          }
        }
        setError('')
      } catch (err) {
        if (signal?.aborted) return
        setError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
      }
    },
    [instance.alias, instance.state],
  )

  // Initial load & manual refreshTick
  useEffect(() => {
    const ctrl = new AbortController()
    void pollOnce(true, ctrl.signal)
    return () => ctrl.abort()
  }, [pollOnce, refreshTick])

  // Incremental 2s polling ONLY while this view is mounted & capturing (0 background reqs when unmounted!)
  useEffect(() => {
    if (instance.state !== 'online' || !snapshot?.capturing || paused) return
    const timer = window.setInterval(() => {
      void pollOnce(false)
    }, 2000)
    return () => window.clearInterval(timer)
  }, [instance.state, snapshot?.capturing, paused, pollOnce])

  // Server-side on_demand lease heartbeat every 30s ONLY while mounted & capturing in on_demand mode
  useEffect(() => {
    if (instance.state !== 'online' || !writable) return
    if (snapshot?.mode !== 'on_demand' || !snapshot?.capturing) return
    const hb = window.setInterval(() => {
      void api
        .touchLiveFlowsLease(instance.alias)
        .then(res => setSnapshot(res.data))
        .catch(() => undefined)
    }, 30000)
    return () => window.clearInterval(hb)
  }, [instance.alias, instance.state, writable, snapshot?.mode, snapshot?.capturing])

  const handleModeChange = async (mode: LiveCaptureMode) => {
    if (!writable) return
    setBusyAction(true)
    setError('')
    try {
      const res = await api.configureLiveFlows(instance.alias, {
        mode: mode as LiveFlowMode,
        grace_secs: snapshot?.grace_secs ?? 300,
        clear_on_idle: snapshot?.clear_on_idle ?? true,
      })
      setSnapshot(res.data)
      if (res.data.buffered_events === 0) {
        latestSeqRef.current = res.data.latest_seq
        setEvents([])
      }
    } catch (err) {
      setError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
    } finally {
      setBusyAction(false)
    }
  }

  const handleGraceChange = async (graceSecs: number) => {
    if (!writable || !snapshot) return
    setBusyAction(true)
    setError('')
    try {
      const res = await api.configureLiveFlows(instance.alias, {
        mode: snapshot.mode,
        grace_secs: graceSecs,
        clear_on_idle: snapshot.clear_on_idle,
      })
      setSnapshot(res.data)
    } catch (err) {
      setError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
    } finally {
      setBusyAction(false)
    }
  }

  const handleClearOnIdleToggle = async (next: boolean) => {
    if (!writable || !snapshot) return
    setBusyAction(true)
    setError('')
    try {
      const res = await api.configureLiveFlows(instance.alias, {
        mode: snapshot.mode,
        grace_secs: snapshot.grace_secs,
        clear_on_idle: next,
      })
      setSnapshot(res.data)
    } catch (err) {
      setError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
    } finally {
      setBusyAction(false)
    }
  }

  const handleStartLease = async () => {
    if (!writable) return
    setBusyAction(true)
    setError('')
    try {
      const res = await api.touchLiveFlowsLease(instance.alias)
      setSnapshot(res.data)
      setPaused(false)
      void pollOnce(true)
    } catch (err) {
      setError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
    } finally {
      setBusyAction(false)
    }
  }

  const handleStopLease = async () => {
    if (!writable) return
    setBusyAction(true)
    setError('')
    try {
      const res = await api.stopLiveFlowsLease(instance.alias, snapshot?.clear_on_idle ?? true)
      setSnapshot(res.data)
      if (res.data.buffered_events === 0) {
        latestSeqRef.current = res.data.latest_seq
        setEvents([])
      }
    } catch (err) {
      setError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
    } finally {
      setBusyAction(false)
    }
  }

  const handleClear = async () => {
    if (!writable) return
    setBusyAction(true)
    setError('')
    try {
      const res = await api.clearLiveFlows(instance.alias)
      setSnapshot(res.data)
      latestSeqRef.current = res.data.latest_seq
      setEvents([])
    } catch (err) {
      setError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
    } finally {
      setBusyAction(false)
    }
  }

  const filteredEvents = useMemo(() => {
    const q = search.trim().toLowerCase()
    return events.filter(ev => {
      if (protoFilter && ev.protocol !== protoFilter) return false
      if (netFilter && ev.network !== netFilter) return false
      if (!q) return true
      const enrich = ev.authorization_id ? authMap[ev.authorization_id] : undefined
      const hay = `${ev.target_host}:${ev.target_port} ${ev.protocol} ${ev.network} ${ev.authorization_id ?? ''} ${enrich?.userName ?? ''} ${enrich?.deviceName ?? ''}`.toLowerCase()
      return hay.includes(q)
    })
  }, [events, protoFilter, netFilter, search, authMap])

  const toolbarSemanticStatus: SemanticStatus = !snapshot
    ? 'unknown'
    : snapshot.mode === 'off'
      ? 'unknown'
      : snapshot.capturing
        ? 'healthy'
        : 'warning'

  const toolbarStatusLabel = !snapshot
    ? t.liveFlowsStateIdle
    : snapshot.mode === 'off'
      ? t.liveFlowsStateOff
      : snapshot.capturing
        ? t.liveFlowsStateCapturing
        : t.liveFlowsStateIdle

  const columns = useMemo<DataTableColumn<LiveFlowEvent>[]>(
    () => [
      {
        id: 'time',
        header: t.liveFlowsColTime,
        sortValue: e => e.seq,
        render: e => (
          <code className="nowrap-cell">{e.observed_at.slice(11, 19) || e.observed_at}</code>
        ),
      },
      {
        id: 'protocol',
        header: t.liveFlowsColProtocol,
        sortValue: e => e.protocol,
        render: e => (
          <span className="pill nowrap-cell">
            {e.protocol} / {e.network.toUpperCase()}
          </span>
        ),
      },
      {
        id: 'target',
        header: t.liveFlowsColTarget,
        sortValue: e => `${e.target_host}:${e.target_port}`,
        render: e => (
          <code className="mono-sub" data-testid="live-flow-target">
            {masked ? maskHost(e.target_host) : e.target_host}:{e.target_port}
          </code>
        ),
      },
      {
        id: 'auth',
        header: t.liveFlowsColAuth,
        sortValue: e => e.authorization_id ?? '',
        render: e => {
          const aid = e.authorization_id ?? ''
          const enrich = aid ? authMap[aid] : undefined
          return enrich ? (
            <span className="nowrap-cell">
              <strong>
                {enrich.userName} · {enrich.deviceName}
              </strong>{' '}
              <small className="mono-sub">({aid.slice(0, 8)})</small>
            </span>
          ) : (
            <code className="mono-sub">{aid ? aid.slice(0, 12) : '—'}</code>
          )
        },
      },
      {
        id: 'action',
        header: t.liveFlowsColAction,
        sortValue: e => e.status,
        render: e => (
          <div className="row-actions">
            <span className={`pill nowrap-cell ${e.status === 'error' || e.status === 'rejected' ? 'warn' : 'good'}`}>
              PROXY · {(e.status || 'accepted').toUpperCase()}
            </span>
            {primaryHub && onExplainInHub && (
              <button
                type="button"
                className="btn small"
                data-testid="live-flow-explain-btn"
                onClick={() => onExplainInHub(primaryHub.alias, e.target_host)}
              >
                <ShieldCheck size={12} aria-hidden="true" /> {t.liveFlowsExplainBtn}
              </button>
            )}
          </div>
        ),
      },
    ],
    [t, masked, authMap, primaryHub, onExplainInHub],
  )

  const emptyMessage =
    !writable && !snapshot?.capturing
      ? t.close === '关闭'
        ? '当前为只读会话，请使用管理员登录码登录后开启实时流向采集。'
        : 'Read-only session: sign in with an admin login code to start live capture.'
      : snapshot?.mode === 'off'
        ? t.liveFlowsEmptyOff
        : snapshot?.capturing
          ? t.liveFlowsEmptyWaiting
          : t.liveFlowsEmptyIdle

  const cardPageSize = compactDrawer ? 12 : 20
  const totalCardPages = Math.max(1, Math.ceil(filteredEvents.length / cardPageSize))
  const clampedCardPage = Math.min(cardPage, totalCardPages - 1)
  const pagedCardEvents = useCardList
    ? filteredEvents.slice(clampedCardPage * cardPageSize, (clampedCardPage + 1) * cardPageSize)
    : []

  return (
    <section
      className={compactDrawer ? 'live-flows-drawer-body' : 'page-section'}
      aria-labelledby={compactDrawer ? undefined : 'live-flows-heading'}
      data-testid="live-flows-view"
    >
      {!compactDrawer && (
        <header className="workspace-header">
          <div>
            <h1 id="live-flows-heading">
              <Radio size={18} aria-hidden="true" style={{ verticalAlign: 'text-bottom', marginRight: 6 }} />
              {t.liveFlowsTitle} · <code>{instance.alias}</code>
            </h1>
            <p className="subheading">{t.liveFlowsSubtitle}</p>
          </div>
        </header>
      )}

      <div className="banner info" role="status" data-testid="live-flows-scope-notice">
        {t.liveFlowsScopeNotice}
      </div>

      {error && (
        <div className="alert-box danger" role="alert">
          {error}
        </div>
      )}

      <article className="panel live-flows-toolbar-panel" data-testid="live-flows-toolbar-panel">
        <LiveStreamToolbar
          status={toolbarSemanticStatus}
          statusLabel={toolbarStatusLabel}
          mode={(snapshot?.mode ?? 'on_demand') as LiveCaptureMode}
          modeLabel={t.liveFlowsModeLabel}
          modeOptions={[
            { value: 'off', label: t.liveFlowsModeOff },
            { value: 'on_demand', label: t.liveFlowsModeOnDemand },
            { value: 'always_on', label: t.liveFlowsModeAlwaysOn },
          ]}
          capturing={Boolean(snapshot?.capturing)}
          paused={paused}
          leaseBadge={
            snapshot?.mode === 'on_demand' && snapshot.capturing
              ? `${t.liveFlowsLeaseRemaining}: ${formatCountdown(snapshot.lease_remaining_secs)}`
              : undefined
          }
          searchValue={search}
          searchPlaceholder={t.searchPlaceholder}
          categoryFilterValue={protoFilter || 'all'}
          categoryFilterLabel={t.liveFlowsColProtocol}
          categoryFilterOptions={[
            { value: 'all', label: t.allFilterOption },
            { value: 'hysteria2', label: 'Hysteria2' },
            { value: 'vless_reality', label: 'VLESS+REALITY' },
          ]}
          privacyMasked={masked}
          busy={!writable || busyAction}
          onModeChange={writable ? m => void handleModeChange(m) : undefined}
          onStartCapture={writable ? () => void handleStartLease() : undefined}
          onStopCapture={writable ? () => void handleStopLease() : undefined}
          onTogglePause={() => setPaused(p => !p)}
          onClear={writable ? () => void handleClear() : undefined}
          onTogglePrivacyMask={() => setMasked(m => !m)}
          onSearchChange={setSearch}
          onCategoryFilterChange={v => setProtoFilter(v === 'all' ? '' : v)}
          labels={{
            start: t.liveFlowsStartBtn,
            stop: t.liveFlowsStopBtn,
            pause: t.liveFlowsPauseBtn,
            resume: t.liveFlowsResumeBtn,
            clear: t.liveFlowsClearBtn,
            maskOn: t.liveFlowsUnmaskBtn,
            maskOff: t.liveFlowsMaskBtn,
          }}
        />

        <div className="live-flows-subbar">
          <div className="inline-actions">
            <StatusBadge
              status={snapshot?.capturing ? 'healthy' : snapshot?.mode === 'off' ? 'unknown' : 'warning'}
              label={`${t.liveFlowsBuffered}: ${snapshot?.buffered_events ?? 0} / ${snapshot?.max_buffer_events ?? 500}`}
            />
            {snapshot && snapshot.dropped_events > 0 && (
              <StatusBadge status="warning" label={`${t.liveFlowsDropped}: ${snapshot.dropped_events}`} />
            )}
            <span className="pill">
              {t.liveFlowsOnlineCount}: {snapshot?.online_by_auth?.length ?? 0}
            </span>
          </div>

          <div className="inline-actions">
            <label className="compact-select">
              <span>{t.liveFlowsColNetwork}:</span>
              <select
                value={netFilter}
                onChange={e => setNetFilter(e.target.value)}
                data-testid="live-flows-net-filter"
              >
                <option value="">{t.allFilterOption}</option>
                <option value="tcp">TCP</option>
                <option value="udp">UDP</option>
              </select>
            </label>
            {writable && snapshot && (
              <>
                <label className="compact-select">
                  <span>{t.liveFlowsGraceLabel}:</span>
                  <select
                    value={snapshot.grace_secs}
                    disabled={busyAction}
                    onChange={e => void handleGraceChange(Number(e.target.value))}
                    data-testid="live-flows-grace-select"
                  >
                    {GRACE_OPTIONS.map(sec => (
                      <option key={sec} value={sec}>
                        {sec < 60 ? `${sec}s` : `${sec / 60} min`}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="chip-check">
                  <input
                    type="checkbox"
                    checked={snapshot.clear_on_idle}
                    disabled={busyAction}
                    onChange={e => void handleClearOnIdleToggle(e.target.checked)}
                    data-testid="live-flows-clear-on-idle"
                  />
                  <span>{t.liveFlowsClearOnIdle}</span>
                </label>
              </>
            )}
          </div>
        </div>
      </article>

      {!compactDrawer && preferences && (
        <GeoMapSection
          instance={instance}
          allInstances={allInstances.length > 0 ? allInstances : [instance]}
          telemetrySnapshot={telemetrySnapshot}
          liveFlowEvents={events}
          preferences={preferences}
          effectiveMotion={effectiveMotion}
          locale={locale}
          canSavePrefs={Boolean(onSavePreferences)}
          onSavePreferences={onSavePreferences}
          title={locale === 'zh-CN' ? '实时代理连接全球跳转图（第一跳 + 第二跳）' : 'Live Proxy Connections World Hop Map (Hop 1 + Hop 2)'}
          height={290}
        />
      )}

      <article className="panel" data-testid="live-flows-table-panel">
        {useCardList ? (
          pagedCardEvents.length === 0 ? (
            <div className="empty-state" role="status">
              {emptyMessage}
            </div>
          ) : (
            <div className="live-flow-card-list" data-testid="live-flows-card-list">
              {pagedCardEvents.map(e => {
                const aid = e.authorization_id ?? ''
                const enrich = aid ? authMap[aid] : undefined
                const hostDisplay = `${masked ? maskHost(e.target_host) : e.target_host}:${e.target_port}`
                return (
                  <div key={String(e.seq)} className="live-flow-card">
                    <div className="live-flow-card-top">
                      <div className="live-flow-card-meta">
                        <code className="nowrap-cell">{e.observed_at.slice(11, 19) || e.observed_at}</code>
                        <span className="pill nowrap-cell">
                          {e.protocol} / {e.network.toUpperCase()}
                        </span>
                        <span
                          className={`pill nowrap-cell ${e.status === 'error' || e.status === 'rejected' ? 'warn' : 'good'}`}
                        >
                          PROXY · {(e.status || 'accepted').toUpperCase()}
                        </span>
                      </div>
                      {primaryHub && onExplainInHub && (
                        <button
                          type="button"
                          className="btn small live-flow-card-explain"
                          data-testid="live-flow-explain-btn"
                          onClick={() => onExplainInHub(primaryHub.alias, e.target_host)}
                        >
                          <ShieldCheck size={12} aria-hidden="true" /> {t.liveFlowsExplainBtn}
                        </button>
                      )}
                    </div>
                    <div className="live-flow-card-target">
                      <code className="mono-sub" data-testid="live-flow-target">
                        {hostDisplay}
                      </code>
                    </div>
                    <div className="live-flow-card-auth">
                      {enrich ? (
                        <span>
                          <strong>
                            {enrich.userName} · {enrich.deviceName}
                          </strong>{' '}
                          <small className="mono-sub">({aid.slice(0, 8)})</small>
                        </span>
                      ) : (
                        <code className="mono-sub">{aid ? aid.slice(0, 12) : '—'}</code>
                      )}
                    </div>
                  </div>
                )
              })}
              {totalCardPages > 1 && (
                <div className="live-flow-card-pager">
                  <button
                    type="button"
                    className="btn small"
                    disabled={clampedCardPage <= 0}
                    onClick={() => setCardPage(p => Math.max(0, p - 1))}
                  >
                    {t.prevPageBtn}
                  </button>
                  <span className="muted-text">
                    {clampedCardPage + 1} / {totalCardPages}
                  </span>
                  <button
                    type="button"
                    className="btn small"
                    disabled={clampedCardPage >= totalCardPages - 1}
                    onClick={() => setCardPage(p => Math.min(totalCardPages - 1, p + 1))}
                  >
                    {t.nextPageBtn}
                  </button>
                </div>
              )}
            </div>
          )
        ) : (
          <DataTable<LiveFlowEvent>
            rows={filteredEvents}
            columns={columns}
            getRowId={e => String(e.seq)}
            density="compact"
            pageSize={25}
            prevLabel={t.prevPageBtn}
            nextLabel={t.nextPageBtn}
            emptyTitle={emptyMessage}
          />
        )}
      </article>
    </section>
  )
}
