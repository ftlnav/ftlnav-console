import { useEffect, useState } from 'react'
import { Archive, Play, Radio, RefreshCw, RotateCw, ShieldCheck, Square, Terminal } from 'lucide-react'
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
  const [error, setError] = useState('')

  const isOutpost = instance.product === 'outpost'
  const onlineV2 = instance.state === 'online'
  const writable = canWrite && instance.write_supported

  useEffect(() => {
    let cancelled = false
    setError('')
    setCerts(null)
    setDiagnostics(null)
    setBeacon(null)
    setRevision('')
    const tasks: Promise<void>[] = [
      api
        .getLifecycle(instance.alias)
        .then(res => {
          if (!cancelled) setLifecycle(res)
        })
        .catch(() => undefined),
      api
        .getAudit(instance.alias)
        .then(res => {
          if (cancelled) return
          setConsoleAudit(res.console_audit ?? [])
          setProductOps(res.product_operations?.items ?? [])
        })
        .catch(() => undefined),
    ]
    if (onlineV2) {
      tasks.push(
        api
          .getCertificates(instance.alias)
          .then(res => {
            if (!cancelled) {
              setCerts(res.data)
              setRevision(res.revision)
            }
          })
          .catch(err => {
            if (!cancelled) setError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
          }),
        api
          .getDiagnostics(instance.alias)
          .then(res => {
            if (!cancelled) setDiagnostics(res.data)
          })
          .catch(() => undefined),
      )
      if (isOutpost) {
        tasks.push(
          api
            .getBeacon(instance.alias)
            .then(res => {
              if (!cancelled) setBeacon(res.data)
            })
            .catch(() => undefined),
        )
      } else {
        setBeacon(null)
      }
    }
    void Promise.all(tasks)
    return () => {
      cancelled = true
    }
  }, [instance.alias, onlineV2, isOutpost, refreshTick])

  const unitAdapter = lifecycle?.systemd_adapter as Record<string, unknown> | undefined
  const unitSupported = unitAdapter?.adapter_supported === true
  const certRows = (certs?.certificates as Array<Record<string, unknown>> | undefined) ?? []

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

        {/* Diagnostics & Safe Settings-Only Backup */}
        <article className="panel">
          <h2>{t.diagnosticsTitle}</h2>
          {diagnostics ? (
            <pre className="code-block">{JSON.stringify(diagnostics, null, 2)}</pre>
          ) : (
            <p className="muted-text">—</p>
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
        </article>
      </div>

      {/* Controlled Native CLI Handoff */}
      <article className="panel">
        <h2>
          <Terminal size={16} aria-hidden="true" /> {t.controlledCliTitle}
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
      <article className="panel">
        <h2>{t.auditTitle}</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t.colTime}</th>
                <th>{t.colSource}</th>
                <th>{t.colActor}</th>
                <th>{t.colAction}</th>
                <th>{t.colOutcome}</th>
                <th>{t.colIdError}</th>
              </tr>
            </thead>
            <tbody>
              {consoleAudit.length === 0 && productOps.length === 0 ? (
                <tr>
                  <td colSpan={6} className="muted-text">
                    —
                  </td>
                </tr>
              ) : (
                <>
                  {consoleAudit.map((row, idx) => (
                    <tr key={`c-${idx}`}>
                      <td><small>{String(row.timestamp ?? '')}</small></td>
                      <td><span className="pill subtle">{t.sourceConsole}</span></td>
                      <td><code>{String(row.actor_id ?? '')}</code></td>
                      <td><code>{String(row.action ?? '')}</code></td>
                      <td>
                        <span className={`pill ${row.outcome === 'succeeded' || row.outcome === 'consumed' ? 'good' : 'warn'}`}>
                          {translateStatus(String(row.outcome ?? ''), t)}
                        </span>
                      </td>
                      <td>
                        <code>{String(row.operation_id ?? row.error_code ?? row.request_id ?? '')}</code>
                      </td>
                    </tr>
                  ))}
                  {productOps.map(op => (
                    <tr key={`p-${op.operation_id}`}>
                      <td><small>{op.updated_at ?? op.created_at ?? ''}</small></td>
                      <td><span className="pill subtle">{instance.product}</span></td>
                      <td><code>{op.actor_id ?? ''}</code></td>
                      <td><code>{op.action}</code></td>
                      <td>
                        <span className={`pill ${op.state === 'succeeded' ? 'good' : 'warn'}`}>{translateStatus(op.state, t)}</span>
                      </td>
                      <td>
                        <code>{op.operation_id}</code>
                        {op.error && <small className="mono-sub">{op.error.code}</small>}
                      </td>
                    </tr>
                  ))}
                </>
              )}
            </tbody>
          </table>
        </div>
      </article>
    </section>
  )
}
