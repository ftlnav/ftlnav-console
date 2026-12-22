import { useEffect, useState } from 'react'
import { Cpu, Pencil, Radio, RotateCcw } from 'lucide-react'
import { api, ApiError, type InstanceSummary } from '../api/client.ts'
import type { PendingOperationRequest } from '../components/OperationModal.tsx'
import { translateStatus, type ConsoleMessages } from '../i18n/messages.ts'

interface Props {
  instance: InstanceSummary
  canWrite: boolean
  refreshTick: number
  t: ConsoleMessages
  onPlan: (req: PendingOperationRequest) => void
  onInspectOutpostFlows?: (outpostAlias: string) => void
}

export function EndpointsView({ instance, canWrite, refreshTick, t, onPlan, onInspectOutpostFlows }: Props) {
  const [endpoints, setEndpoints] = useState<Record<string, unknown>[]>([])
  const [cores, setCores] = useState<Record<string, unknown>[]>([])
  const [revision, setRevision] = useState('')
  const [configDigest, setConfigDigest] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const [editingId, setEditingId] = useState('')
  const [editLabel, setEditLabel] = useState('')
  const [editBind, setEditBind] = useState('')
  const [editHost, setEditHost] = useState('')
  const [editPort, setEditPort] = useState('')

  const isOutpost = instance.product === 'outpost'
  const writable = canWrite && instance.write_supported && isOutpost

  useEffect(() => {
    if (instance.state !== 'online') {
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setError('')
    const calls: Promise<unknown>[] = [api.getEndpoints(instance.alias)]
    if (isOutpost) calls.push(api.getCores(instance.alias))
    void Promise.all(calls)
      .then(results => {
        if (cancelled) return
        const epRes = results[0] as Awaited<ReturnType<typeof api.getEndpoints>>
        setEndpoints(epRes.data.items ?? [])
        setRevision(epRes.revision)
        setConfigDigest(epRes.data.config_digest ?? '')
        if (isOutpost && results[1]) {
          const coreRes = results[1] as Awaited<ReturnType<typeof api.getCores>>
          setCores((coreRes.data.releases as Record<string, unknown>[]) ?? [])
        } else {
          setCores([])
        }
      })
      .catch(err => {
        if (!cancelled) setError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [instance.alias, instance.state, isOutpost, refreshTick])

  return (
    <section className="page-section" aria-labelledby="endpoints-heading">
      <header className="workspace-header">
        <div>
          <h1 id="endpoints-heading">{t.endpointsTitle}</h1>
          <p className="subheading">{isOutpost ? t.neighborPidNote : t.observedCatalogNote}</p>
        </div>
        {isOutpost && onInspectOutpostFlows && (
          <button
            type="button"
            className="btn small primary"
            data-testid="endpoints-inspect-flows-btn"
            onClick={() => onInspectOutpostFlows(instance.alias)}
          >
            <Radio size={14} aria-hidden="true" /> {t.liveFlowsInspectDrawerBtn}
          </button>
        )}
      </header>

      {error && (
        <div className="alert-box danger" role="alert">
          {error}
        </div>
      )}

      <article className="panel">
        <h2>
          {t.endpointsLabelShort} ({endpoints.length})
          {configDigest && <small className="mono-sub">{t.digestLabel}: {configDigest.slice(0, 16)}</small>}
        </h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t.colLabelId}</th>
                <th>{t.colProtocol}</th>
                <th>{t.colAddress}</th>
                {isOutpost && <th>{t.colBindTarget}</th>}
                {isOutpost && <th>{t.colCorePid}</th>}
                <th>{t.colHealth}</th>
                {writable && <th>{t.actions}</th>}
              </tr>
            </thead>
            <tbody>
              {endpoints.length === 0 ? (
                <tr>
                  <td colSpan={isOutpost ? 7 : 4} className="muted-text">
                    {loading ? t.loading : '—'}
                  </td>
                </tr>
              ) : (
                endpoints.map(ep => {
                  const id = String(ep.id)
                  return (
                    <tr key={id}>
                      <td>
                        <strong>{String(ep.label)}</strong>
                        <small className="mono-sub">{id.slice(0, 12)}</small>
                      </td>
                      <td><code>{String(ep.protocol)}</code></td>
                      <td>
                        <code>
                          {String(ep.host)}:{String(ep.port)}
                        </code>
                      </td>
                      {isOutpost && (
                        <td>
                          <code>{String(ep.bind ?? '—')}</code>
                          <small className="mono-sub">{String(ep.target_mode ?? '')}</small>
                        </td>
                      )}
                      {isOutpost && <td><code>{ep.pid ? String(ep.pid) : '—'}</code></td>}
                      <td>
                        <span className={`pill ${ep.health === 'ready' ? 'good' : 'warn'}`}>
                          {translateStatus(String(ep.health ?? 'unknown'), t)}
                        </span>
                      </td>
                      {writable && (
                        <td>
                          <button
                            type="button"
                            className="btn small"
                            onClick={() => {
                              setEditingId(id)
                              setEditLabel(String(ep.label ?? ''))
                              setEditBind(String(ep.bind ?? ''))
                              setEditHost(String(ep.host ?? ''))
                              setEditPort(String(ep.port ?? ''))
                            }}
                          >
                            <Pencil size={13} /> {t.editEndpoint}
                          </button>
                        </td>
                      )}
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>

        {writable && editingId && (
          <form
            className="sub-panel wizard-grid"
            onSubmit={e => {
              e.preventDefault()
              const payload: Record<string, unknown> = {}
              if (editLabel.trim()) payload.label = editLabel.trim()
              if (editBind.trim()) payload.bind = editBind.trim()
              if (editHost.trim()) payload.advertise_host = editHost.trim()
              if (editPort.trim()) payload.advertise_port = Number(editPort)
              onPlan({
                alias: instance.alias,
                action: 'endpoint.edit',
                resourceId: editingId,
                ifRevision: revision || undefined,
                ifDigest: configDigest || undefined,
                payload,
                title: `${t.editEndpoint} (${editingId.slice(0, 8)})`,
              })
              setEditingId('')
            }}
          >
            <h3 className="span-full">
              {t.editEndpoint}: <code>{editingId}</code>
            </h3>
            <label>
              <span>{t.fieldLabel}</span>
              <input type="text" value={editLabel} onChange={e => setEditLabel(e.target.value)} />
            </label>
            <label>
              <span>{t.fieldBind}</span>
              <input type="text" value={editBind} onChange={e => setEditBind(e.target.value)} />
            </label>
            <label>
              <span>{t.fieldAdvertiseHost}</span>
              <input type="text" value={editHost} onChange={e => setEditHost(e.target.value)} />
            </label>
            <label>
              <span>{t.fieldAdvertisePort}</span>
              <input type="number" min={1} max={65535} value={editPort} onChange={e => setEditPort(e.target.value)} />
            </label>
            <div className="span-full inline-actions">
              <button type="submit" className="btn primary">
                {t.planAction}
              </button>
              <button type="button" className="btn" onClick={() => setEditingId('')}>
                {t.cancel}
              </button>
            </div>
          </form>
        )}
      </article>

      {isOutpost && (
        <article className="panel">
          <h2>{t.coreCatalogTitle}</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t.colEngine}</th>
                  <th>{t.colPinnedVersion}</th>
                  <th>{t.colCached}</th>
                  {writable && <th>{t.actions}</th>}
                </tr>
              </thead>
              <tbody>
                {cores.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="muted-text">
                      {loading ? t.loading : '—'}
                    </td>
                  </tr>
                ) : (
                  cores.map(c => {
                    const engine = String(c.engine)
                    const proto = engine === 'hysteria' ? 'hysteria2' : 'reality'
                    return (
                      <tr key={engine}>
                        <td><code>{engine}</code></td>
                        <td><code>{String(c.version)}</code></td>
                        <td>{c.installed ? t.yes : t.no}</td>
                        {writable && (
                          <td className="row-actions">
                            <button
                              type="button"
                              className="btn small primary"
                              onClick={() =>
                                onPlan({
                                  alias: instance.alias,
                                  action: 'core.use',
                                  ifRevision: revision || undefined,
                                  ifDigest: configDigest || undefined,
                                  payload: { protocol: proto },
                                  title: `${t.coreUse} (${engine})`,
                                })
                              }
                            >
                              <Cpu size={13} /> {t.coreUse}
                            </button>
                            <button
                              type="button"
                              className="btn small"
                              onClick={() =>
                                onPlan({
                                  alias: instance.alias,
                                  action: 'core.rollback',
                                  ifRevision: revision || undefined,
                                  ifDigest: configDigest || undefined,
                                  payload: { protocol: proto },
                                  title: `${t.coreRollback} (${engine})`,
                                })
                              }
                            >
                              <RotateCcw size={13} /> {t.coreRollback}
                            </button>
                          </td>
                        )}
                      </tr>
                    )
                  })
                )}
              </tbody>
            </table>
          </div>
        </article>
      )}
    </section>
  )
}
