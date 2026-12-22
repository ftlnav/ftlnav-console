import { useEffect, useMemo, useState } from 'react'
import { Archive, Play, Radio, RefreshCw, RotateCw, ShieldCheck, Square, Terminal } from 'lucide-react'
import {
  DiagnosticsPanel,
  EventTimeline,
  type DiagnosticCheck,
  type TimelineEvent,
} from '@dashboard-collections/framework/observability'
import type { SemanticStatus } from '@dashboard-collections/framework/overlays'
import { api, ApiError, type InstanceSummary, type OperationRecord } from '../api/client.ts'
import type { PendingOperationRequest } from '../components/OperationModal.tsx'
import { translateStatus, type ConsoleMessages } from '../i18n/messages.ts'

interface Props {
  instance: InstanceSummary
  canWrite: boolean
  refreshTick: number
  t: ConsoleMessages
  onPlan: (req: PendingOperationRequest) => void
}

export function OperationsView({ instance, canWrite, refreshTick, t, onPlan }: Props) {
  const [lifecycle, setLifecycle] = useState<Record<string, unknown> | null>(null)
  const [certs, setCerts] = useState<Record<string, unknown> | null>(null)
  const [beacon, setBeacon] = useState<Record<string, unknown> | null>(null)
  const [diagnostics, setDiagnostics] = useState<Record<string, unknown> | null>(null)
  const [consoleAudit, setConsoleAudit] = useState<Record<string, unknown>[]>([])
  const [productOps, setProductOps] = useState<OperationRecord[]>([])
  const [revision, setRevision] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const isOutpost = instance.product === 'outpost'
  const onlineV2 = instance.state === 'online'
  const writable = canWrite && instance.write_supported

  useEffect(() => {
    const controller = new AbortController()
    let cancelled = false
    setLoading(true)
    setError('')
    setCerts(null)
    setDiagnostics(null)
    setBeacon(null)
    setRevision('')
    const tasks: Promise<void>[] = [
      api
        .getLifecycle(instance.alias, controller.signal)
        .then(res => {
          if (!cancelled && !controller.signal.aborted) setLifecycle(res)
        })
        .catch(() => undefined),
      api
        .getAudit(instance.alias, controller.signal)
        .then(res => {
          if (cancelled || controller.signal.aborted) return
          setConsoleAudit(res.console_audit ?? [])
          setProductOps(res.product_operations?.items ?? [])
        })
        .catch(() => undefined),
    ]
    if (onlineV2) {
      tasks.push(
        api
          .getCertificates(instance.alias, controller.signal)
          .then(res => {
            if (!cancelled && !controller.signal.aborted) {
              setCerts(res.data)
              setRevision(res.revision)
            }
          })
          .catch(err => {
            if (!cancelled && !controller.signal.aborted) {
              setError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
            }
          }),
        api
          .getDiagnostics(instance.alias, controller.signal)
          .then(res => {
            if (!cancelled && !controller.signal.aborted) setDiagnostics(res.data)
          })
          .catch(() => undefined),
      )
      if (isOutpost) {
        tasks.push(
          api
            .getBeacon(instance.alias, controller.signal)
            .then(res => {
              if (!cancelled && !controller.signal.aborted) setBeacon(res.data)
            })
            .catch(() => undefined),
        )
      } else {
        setBeacon(null)
      }
    }
    void Promise.all(tasks).finally(() => {
      if (!cancelled && !controller.signal.aborted) setLoading(false)
    })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [instance.alias, onlineV2, isOutpost, refreshTick])

  const unitAdapter = lifecycle?.systemd_adapter as Record<string, unknown> | undefined
  const unitSupported = unitAdapter?.adapter_supported === true
  const certRows = (certs?.certificates as Array<Record<string, unknown>> | undefined) ?? []
  const rawLifecycleReason = typeof unitAdapter?.reason === 'string' ? unitAdapter.reason : undefined

  const diagnosticChecks: DiagnosticCheck[] = useMemo(() => {
    const checks: DiagnosticCheck[] = []
    if (unitAdapter) {
      checks.push({
        id: 'systemd-unit',
        label: t.lifecycleTitle,
        status: unitSupported ? 'healthy' : 'unsupported',
        statusLabel: unitSupported ? t.active : translateStatus(String(unitAdapter.reason ?? 'unsupported'), t),
        summary: unitSupported
          ? String(unitAdapter.unit ?? '')
          : translateStatus(String(unitAdapter.reason ?? 'unit_not_installed'), t),
        rawCode: rawLifecycleReason,
      })
    }
    const opJournal = diagnostics?.operation_journal as
      | { healthy?: boolean; locked?: boolean; reason?: string; message?: string }
      | undefined
    if (opJournal) {
      checks.push({
        id: 'operation-journal',
        label: t.journalHealthTitle,
        status: opJournal.locked ? 'critical' : opJournal.healthy === false ? 'warning' : 'healthy',
        statusLabel: opJournal.locked ? t.journalLockedTitle : opJournal.healthy === false ? t.degraded : t.statusHealthy,
        summary: opJournal.locked ? t.journalLockedBody : opJournal.message ?? t.statusHealthy,
        rawCode: opJournal.reason,
      })
    }
    if (diagnostics?.configuration) {
      checks.push({
        id: 'config',
        label: t.diagnosticsTitle,
        status: diagnostics.configuration === 'valid' ? 'healthy' : 'warning',
        statusLabel: translateStatus(String(diagnostics.configuration), t),
        summary: `${instance.product.toUpperCase()} · ${instance.instance_id.slice(0, 12)}`,
      })
    }
    return checks
  }, [unitAdapter, unitSupported, rawLifecycleReason, diagnostics, instance, t])

  const timelineEvents: TimelineEvent[] = useMemo(() => {
    const merged: TimelineEvent[] = []
    for (const op of productOps) {
      const st: SemanticStatus =
        op.state === 'succeeded' ? 'healthy' : op.state === 'outcome_unknown' ? 'warning' : 'critical'
      merged.push({
        id: `prod-${op.operation_id}`,
        timestamp: op.updated_at ?? op.created_at ?? '',
        category: instance.product,
        title: op.action,
        actor: op.actor_id,
        status: st,
        statusLabel: translateStatus(op.state, t),
        summary: op.error ? `${op.operation_id} · ${op.error.code}` : op.operation_id,
      })
    }
    consoleAudit.forEach((row, idx) => {
      const outcome = String(row.outcome ?? 'unknown')
      const st: SemanticStatus =
        outcome === 'succeeded' || outcome === 'consumed'
          ? 'healthy'
          : outcome === 'outcome_unknown'
            ? 'warning'
            : 'critical'
      merged.push({
        id: `con-${String(row.request_id ?? idx)}`,
        timestamp: String(row.timestamp ?? ''),
        category: t.sourceConsole,
        title: String(row.action ?? 'operation'),
        actor: row.actor_id ? String(row.actor_id) : undefined,
        status: st,
        statusLabel: translateStatus(outcome, t),
        summary: String(row.operation_id ?? row.error_code ?? row.request_id ?? ''),
      })
    })
    return merged.sort((a, b) => b.timestamp.localeCompare(a.timestamp))
  }, [productOps, consoleAudit, instance.product, t])

  return (
    <section className="page-section" aria-labelledby="ops-heading">
      <header className="workspace-header">
        <div>
          <h1 id="ops-heading">{t.operationsTitle}</h1>
          <p className="subheading">
            {instance.alias} ({instance.product}) · {instance.instance_id}
          </p>
        </div>
      </header>

      {error && (
        <div className="alert-box danger" role="alert">
          {error}
        </div>
      )}

      <div className="two-col-grid">
        {/* Local Service Lifecycle */}
        <article className="panel">
          <h2>{t.lifecycleTitle}</h2>
          <dl className="kv-list">
            <div><dt>{t.daemonOnlineLabel}</dt><dd>{lifecycle?.daemon_online ? t.yes : t.no}</dd></div>
            <div><dt>{t.ownedUserUnitLabel}</dt><dd><code>{String(unitAdapter?.unit ?? '—')}</code></dd></div>
            <div><dt>{t.unitInstalledLabel}</dt><dd>{unitAdapter?.installed ? t.yes : t.no}</dd></div>
            <div><dt>{t.activeStateLabel}</dt><dd>{translateStatus(String(unitAdapter?.active_state ?? unitAdapter?.reason ?? '—'), t)}</dd></div>
          </dl>
          {canWrite && unitSupported ? (
            <div className="inline-actions">
              <button
                type="button"
                className="btn small"
                onClick={() =>
                  onPlan({
                    alias: instance.alias,
                    action: 'service.start',
                    title: `${t.serviceStart} (${instance.alias})`,
                  })
                }
              >
                <Play size={13} /> {t.serviceStart}
              </button>
              <button
                type="button"
                className="btn small"
                onClick={() =>
                  onPlan({
                    alias: instance.alias,
                    action: 'service.restart',
                    title: `${t.serviceRestart} (${instance.alias})`,
                  })
                }
              >
                <RotateCw size={13} /> {t.serviceRestart}
              </button>
              <button
                type="button"
                className="btn small danger"
                onClick={() =>
                  onPlan({
                    alias: instance.alias,
                    action: 'service.stop',
                    title: `${t.serviceStop} (${instance.alias})`,
                  })
                }
              >
                <Square size={13} /> {t.serviceStop}
              </button>
            </div>
          ) : (
            <p className="muted-text">
              CLI: <code>{String(unitAdapter?.cli_guidance ?? `ftlnav-${instance.product} service status`)}</code>
            </p>
          )}
        </article>

        {/* Certificates */}
        <article className="panel">
          <h2>{t.certificatesTitle}</h2>
          {certRows.length === 0 ? (
            <p className="muted-text">—</p>
          ) : (
            <ul className="plain-list">
              {certRows.map((c, idx) => (
                <li key={idx}>
                  <strong>{String(c.role)}</strong>:{' '}
                  <span className={`pill ${c.status === 'current' ? 'good' : 'warn'}`}>{translateStatus(String(c.status ?? 'unknown'), t)}</span> ·{' '}
                  {String(c.expires_at ?? '—')}
                </li>
              ))}
            </ul>
          )}
          <dl className="kv-list">
            <div><dt>{t.managedRenewableLabel}</dt><dd>{certs?.managed_renewable ? t.yes : t.no}</dd></div>
            <div><dt>{t.nextRenewalLabel}</dt><dd>{String(certs?.next_scheduled_renewal ?? '—')}</dd></div>
          </dl>
          {writable && (
            <div className="inline-actions">
              <button
                type="button"
                className="btn small primary"
                onClick={() =>
                  onPlan({
                    alias: instance.alias,
                    action: 'certificate.renew',
                    ifRevision: revision || undefined,
                    payload: {},
                    title: t.certRenew,
                  })
                }
              >
                <ShieldCheck size={13} /> {t.certRenew}
              </button>
              <button
                type="button"
                className="btn small"
                onClick={() =>
                  onPlan({
                    alias: instance.alias,
                    action: 'certificate.schedule',
                    ifRevision: revision || undefined,
                    payload: {},
                    title: t.certSchedule,
                  })
                }
              >
                {t.certSchedule}
              </button>
            </div>
          )}
        </article>
      </div>

      <div className="two-col-grid">
        {/* Outpost Beacon */}
        {isOutpost && (
          <article className="panel">
            <h2>{t.beaconTitle}</h2>
            <dl className="kv-list">
              <div><dt>{t.beaconModeLabel}</dt><dd><code>{String(beacon?.mode ?? '—')}</code></dd></div>
              <div><dt>{t.beaconStatusLabel}</dt><dd>{translateStatus(String(beacon?.status ?? '—'), t)}</dd></div>
              <div><dt>{t.beaconSniLabel}</dt><dd><code>{String(beacon?.server_name ?? '—')}</code></dd></div>
              <div><dt>{t.beaconPortLabel}</dt><dd><code>{String(beacon?.port ?? '—')}</code></dd></div>
            </dl>
            {writable && beacon?.mode === 'managed' && (
              <div className="inline-actions">
                <button
                  type="button"
                  className="btn small primary"
                  onClick={() =>
                    onPlan({
                      alias: instance.alias,
                      action: 'beacon.reload',
                      ifRevision: revision || undefined,
                      payload: {},
                      title: t.beaconReload,
                    })
                  }
                >
                  <Radio size={13} /> {t.beaconReload}
                </button>
                <button
                  type="button"
                  className="btn small"
                  onClick={() =>
                    onPlan({
                      alias: instance.alias,
                      action: 'beacon.renew',
                      ifRevision: revision || undefined,
                      payload: {},
                      title: t.beaconRenew,
                    })
                  }
                >
                  <RefreshCw size={13} /> {t.beaconRenew}
                </button>
                <button
                  type="button"
                  className="btn small"
                  onClick={() =>
                    onPlan({
                      alias: instance.alias,
                      action: 'beacon.schedule',
                      ifRevision: revision || undefined,
                      payload: {},
                      title: t.beaconSchedule,
                    })
                  }
                >
                  {t.beaconSchedule}
                </button>
              </div>
            )}
          </article>
        )}

        {/* Diagnostics & Safe Settings-Only Backup (no double-boxed outer .panel) */}
        <div className="telemetry-compact-kpi">
          {diagnosticChecks.length > 0 ? (
            <DiagnosticsPanel
              title={t.diagnosticsTitle}
              checks={diagnosticChecks}
              rawPayload={diagnostics ?? undefined}
              rawLabel={t.rawDiagnosticsLabel}
            />
          ) : (
            <article className="panel">
              <h2>{t.diagnosticsTitle}</h2>
              <p className="muted-text">{loading ? t.loading : t.statusEmpty}</p>
            </article>
          )}
          {writable && (
            <div className="inline-actions">
              <button
                type="button"
                className="btn primary"
                data-testid="create-backup-btn"
                onClick={() =>
                  onPlan({
                    alias: instance.alias,
                    action: 'backup.create',
                    ifRevision: revision || undefined,
                    payload: {},
                    title: t.createBackup,
                  })
                }
              >
                <Archive size={14} /> {t.createBackup}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Controlled Native CLI Handoff */}
      <article className="panel">
        <h2>
          <span className="panel-title-inline">
            <Terminal size={16} aria-hidden="true" /> {t.controlledCliTitle}
          </span>
        </h2>
        <p className="muted-text">{t.controlledCliNote}</p>
        <ul className="plain-list mono-list">
          <li><code>ftlnav-{instance.product} init</code> — {t.cliInitDesc}</li>
          <li><code>ftlnav-{instance.product} cert setup / cert import</code> — {t.cliCertDesc}</li>
          <li><code>ftlnav-{instance.product} backup restore &lt;FILE&gt;</code> — {t.cliRestoreDesc}</li>
          <li><code>ftlnav-{instance.product} update</code> — {t.cliUpdateDesc}</li>
        </ul>
        <p className="muted-text">{t.nativePairingNotice}</p>
      </article>

      {/* Audit & Operation History */}
      <div data-testid="audit-timeline-section">
        <EventTimeline
          title={t.auditTitle}
          events={timelineEvents}
          emptyTitle={t.statusEmpty}
          filterPlaceholder={t.searchPlaceholder}
          detailsLabel={t.close === '关闭' ? '详情' : 'Details'}
          statusFilterLabels={t.close === '关闭' ? { all: '全部', healthy: '正常', warning: '告警', critical: '失败', unknown: '未知' } : undefined}
        />
      </div>
    </section>
  )
}
