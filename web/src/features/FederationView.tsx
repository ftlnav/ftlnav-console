import { useEffect, useMemo, useState } from 'react'
import { Check, Link, Plus, Radio, ShieldOff, XCircle } from 'lucide-react'
import { formatUnitValue } from '@dashboard-collections/framework/charts'
import { GraphView, type GraphEdge, type GraphNode } from '@dashboard-collections/framework/graph'
import { Modal, StatusBadge, type SemanticStatus } from '@dashboard-collections/framework/overlays'
import { api, ApiError, type InstanceSummary, type TelemetrySnapshot } from '../api/client.ts'
import type { PendingOperationRequest } from '../components/OperationModal.tsx'
import { translateStatus, type ConsoleMessages } from '../i18n/messages.ts'

interface Props {
  instance: InstanceSummary
  allInstances?: InstanceSummary[]
  telemetrySnapshot?: TelemetrySnapshot | null
  canWrite: boolean
  effectiveMotion?: 'off' | 'standard'
  refreshTick: number
  t: ConsoleMessages
  onPlan: (req: PendingOperationRequest) => void
  onInspectOutpostFlows?: (outpostAlias: string) => void
}

export function FederationView({
  instance,
  allInstances = [],
  telemetrySnapshot,
  canWrite,
  effectiveMotion = 'standard',
  refreshTick,
  t,
  onPlan,
  onInspectOutpostFlows,
}: Props) {
  const [plane, setPlane] = useState<'control' | 'data'>('control')
  const [pairs, setPairs] = useState<Record<string, unknown>[]>([])
  const [invitations, setInvitations] = useState<Record<string, unknown>[]>([])
  const [grants, setGrants] = useState<Record<string, unknown>[]>([])
  const [localEndpoints, setLocalEndpoints] = useState<Record<string, unknown>[]>([])
  const [selectedPairKey, setSelectedPairKey] = useState<string | null>(null)
  const [revision, setRevision] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  // Outpost Join form
  const [joinOrigin, setJoinOrigin] = useState('')
  const [joinHubId, setJoinHubId] = useState('')
  const [joinToken, setJoinToken] = useState('')
  const [joinCaFile, setJoinCaFile] = useState('')

  // Outpost Grant form
  const [grantPairId, setGrantPairId] = useState('')
  const [grantEndpoints, setGrantEndpoints] = useState<string[]>([])
  const [grantQuota, setGrantQuota] = useState(32)
  const [grantTtl, setGrantTtl] = useState(604800)

  // Hub Approve Pair Modal (replaces blocking window.prompt)
  const [approveTarget, setApproveTarget] = useState<{ id: string; code: string } | null>(null)
  const [approveCode, setApproveCode] = useState('')

  const writable = canWrite && instance.write_supported
  const isHub = instance.product === 'hub'

  // P0-04 fix: preserve pairs/grants/selection across background refresh; clear only on instance_id switch!
  const prevInstId = useMemo(() => ({ current: '' }), [])
  useEffect(() => {
    if (prevInstId.current !== instance.instance_id) {
      prevInstId.current = instance.instance_id
      setPairs([])
      setInvitations([])
      setGrants([])
      setLocalEndpoints([])
      setSelectedPairKey(null)
    }
    if (instance.state !== 'online') {
      setLoading(false)
      return
    }
    const controller = new AbortController()
    let cancelled = false
    setLoading(true)
    setError('')
    void Promise.all([
      api.getFederationPairs(instance.alias, controller.signal),
      api.getFederationGrants(instance.alias, controller.signal),
      api.getEndpoints(instance.alias, controller.signal),
    ])
      .then(([p, g, e]) => {
        if (cancelled || controller.signal.aborted) return
        setPairs(p.data.items ?? [])
        setInvitations(p.data.invitations ?? [])
        setGrants(g.data.items ?? [])
        setLocalEndpoints(e.data.items ?? [])
        setRevision(p.revision)
      })
      .catch(err => {
        if (!cancelled && !controller.signal.aborted) {
          setError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
        }
      })
      .finally(() => {
        if (!cancelled && !controller.signal.aborted) setLoading(false)
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [instance.instance_id, instance.alias, instance.state, refreshTick, prevInstId])

  const { fedNodes, fedEdges } = useMemo(() => {
    if (plane === 'data') {
      const liveUp = telemetrySnapshot?.rates_bps?.upload ?? null
      const liveDown = telemetrySnapshot?.rates_bps?.download ?? null
      const totalRate = (liveUp ?? 0) + (liveDown ?? 0)
      const measured = telemetrySnapshot?.quality === 'measured' && totalRate > 0
      const flow = measured ? Math.max(1, Math.round(totalRate)) : 0
      const quality = telemetrySnapshot?.quality === 'measured' ? 'measured' : telemetrySnapshot?.quality === 'stale' ? 'stale' : 'missing'
      const rateLbl =
        liveUp !== null || liveDown !== null
          ? `↑ ${formatUnitValue(liveUp ?? 0, 'bytes/s')} · ↓ ${formatUnitValue(liveDown ?? 0, 'bytes/s')}`
          : t.telemetryQualityMissing
      const nodes: GraphNode[] = [
        { id: 'fed-client', label: t.graphClientNode, kind: 'CLIENT', subtitle: t.attributionScopeLogical, status: measured ? 'healthy' : 'unknown' },
        { id: 'fed-egress', label: t.graphEgressNode, kind: 'EGRESS', subtitle: t.graphPlaneData, status: measured ? 'healthy' : 'unknown' },
      ]
      const edges: GraphEdge[] = []
      if (!isHub) {
        nodes.push({
          id: `local-${instance.alias}`,
          label: instance.name ?? instance.alias,
          kind: 'OUTPOST',
          subtitle: t.graphPlaneData,
          status: instance.state === 'online' ? 'healthy' : 'warning',
          badge: t.authorityLocal,
        })
        edges.push(
          { id: 'd-in', from: 'fed-client', to: `local-${instance.alias}`, directed: true, kind: 'data', status: measured ? 'healthy' : 'unknown', label: rateLbl, flow, quality },
          { id: 'd-out', from: `local-${instance.alias}`, to: 'fed-egress', directed: true, kind: 'data', status: measured ? 'healthy' : 'unknown', label: t.graphEgressNode, flow, quality },
        )
        for (const p of pairs) {
          const id = String(p.local_id ?? p.pair_id ?? '')
          const peerId = String(p.hub_id ?? '')
          nodes.push({ id: `pair-${id}`, label: `Hub ${peerId.slice(0, 8)}`, kind: 'HUB', status: String(p.status) === 'active' ? 'healthy' : 'warning', subtitle: t.graphPlaneControl, badge: t.authorityRemote })
          edges.push({ id: `c-${id}`, from: `pair-${id}`, to: `local-${instance.alias}`, directed: true, kind: 'control', status: 'info', label: t.graphPlaneControl, flow: 0 })
        }
      } else {
        nodes.push({
          id: `local-${instance.alias}`,
          label: instance.name ?? instance.alias,
          kind: 'HUB',
          status: instance.state === 'online' ? 'healthy' : 'warning',
          subtitle: t.graphPlaneControl,
          badge: t.authorityLocal,
        })
        const byOutpostMap = new Map(
          (telemetrySnapshot?.by_outpost ?? []).map(row => [row.outpost_instance_id, row]),
        )
        for (const p of pairs) {
          const id = String(p.pair_id ?? '')
          const peerId = String(p.outpost_id ?? '')
          const active = String(p.status) === 'active'
          const opMetrics = byOutpostMap.get(peerId)
          const opRateTotal = opMetrics ? opMetrics.upload_bps + opMetrics.download_bps : 0
          const opHasRate = opMetrics !== undefined && opRateTotal > 0
          const opRateLbl = opMetrics
            ? `↑ ${formatUnitValue(opMetrics.upload_bps, 'bytes/s')} · ↓ ${formatUnitValue(opMetrics.download_bps, 'bytes/s')}`
            : '—'
          const op24hLbl = opMetrics
            ? formatUnitValue(opMetrics.upload_bytes_24h + opMetrics.download_bytes_24h, 'bytes')
            : '—'
          const opFlow = active && opHasRate ? Math.max(1, Math.round(opRateTotal)) : 0
          const opQuality = opMetrics ? (opHasRate ? 'measured' : 'stale') : 'missing'
          nodes.push({ id: `pair-${id}`, label: `Outpost ${peerId.slice(0, 8)}`, kind: 'OUTPOST', subtitle: t.graphPlaneData, status: active ? 'healthy' : 'warning', badge: t.authorityRemote })
          edges.push(
            { id: `d-in-${id}`, from: 'fed-client', to: `pair-${id}`, directed: true, kind: 'data', status: opHasRate && active ? 'healthy' : 'unknown', label: opRateLbl, flow: opFlow, quality: opQuality },
            { id: `d-out-${id}`, from: `pair-${id}`, to: 'fed-egress', directed: true, kind: 'data', status: opHasRate && active ? 'healthy' : 'unknown', label: op24hLbl, flow: opFlow, quality: opQuality },
            { id: `c-${id}`, from: `local-${instance.alias}`, to: `pair-${id}`, directed: true, kind: 'control', status: active ? 'healthy' : 'warning', label: t.graphPlaneControl, flow: 0 },
          )
        }
      }
      return { fedNodes: nodes, fedEdges: edges }
    }
    const nodes: GraphNode[] = [
      {
        id: `local-${instance.alias}`,
        label: instance.name ?? instance.alias,
        kind: instance.product.toUpperCase(),
        status: instance.state === 'online' ? 'healthy' : 'warning',
        subtitle: instance.instance_id.slice(0, 12),
        badge: t.authorityLocal,
      },
    ]
    const edges: GraphEdge[] = []
    for (const p of pairs) {
      const id = String(isHub ? p.pair_id ?? '' : p.local_id ?? p.pair_id ?? '')
      const peerId = String(isHub ? p.outpost_id ?? '' : p.hub_id ?? '')
      const status = String(p.status ?? 'unknown')
      const semantic: SemanticStatus =
        status === 'active' ? 'healthy' : status === 'pending' ? 'warning' : 'critical'
      const grant = p.grant as Record<string, unknown> | null | undefined
      const epCount = grant && Array.isArray(grant.allowed_endpoint_ids) ? grant.allowed_endpoint_ids.length : 0
      nodes.push({
        id: `pair-${id}`,
        label: `${isHub ? 'Outpost' : 'Hub'} ${peerId.slice(0, 8)}`,
        kind: isHub ? 'OUTPOST' : 'HUB',
        status: semantic,
        statusLabel: translateStatus(status, t),
        subtitle: t.fedRemoteReadOnly,
        badge: t.authorityRemote,
      })
      edges.push({
        id: `edge-${id}`,
        from: isHub ? `local-${instance.alias}` : `pair-${id}`,
        to: isHub ? `pair-${id}` : `local-${instance.alias}`,
        directed: true,
        kind: 'control',
        status: semantic,
        label: grant ? `${epCount} ep · q=${String(grant.max_authorizations ?? '—')}` : translateStatus(status, t),
        flow: 0,
      })
    }
    return { fedNodes: nodes, fedEdges: edges }
  }, [instance, pairs, isHub, plane, telemetrySnapshot, t])

  return (
    <section className="page-section" aria-labelledby="fed-heading">
      <header className="workspace-header">
        <div>
          <h1 id="fed-heading">{t.federationTitle}</h1>
          <p className="subheading">{t.federationSubtitle}</p>
        </div>
        <div className="actions">
          {isHub && writable && (
            <button
              type="button"
              className="btn primary"
              data-testid="issue-invite-btn"
              onClick={() =>
                onPlan({
                  alias: instance.alias,
                  action: 'federation.invite',
                  ifRevision: revision || undefined,
                  payload: {},
                  title: t.issueInvite,
                })
              }
            >
              <Plus size={14} /> {t.issueInvite}
            </button>
          )}
        </div>
      </header>

      {error && (
        <div className="alert-box danger" role="alert">
          {error}
        </div>
      )}

      {/* Control Plane / Data Plane Federation Graph synced with Pairs Table */}
      <div data-testid="federation-graph-section">
        <GraphView
          title={plane === 'data' ? t.graphPlaneData : t.fedGraphTitle}
          maxHeight={280}
          headerActions={
            <div className="btn-group" role="group" aria-label="Federation graph plane">
              <button
                type="button"
                className={`btn small ${plane === 'control' ? 'primary' : 'ghost'}`}
                data-testid="fed-plane-control"
                onClick={() => setPlane('control')}
              >
                {t.graphPlaneControl}
              </button>
              <button
                type="button"
                className={`btn small ${plane === 'data' ? 'primary' : 'ghost'}`}
                data-testid="fed-plane-data"
                onClick={() => setPlane('data')}
              >
                {t.graphPlaneData}
              </button>
            </div>
          }
          nodes={fedNodes}
          edges={fedEdges}
          selectedNodeId={selectedPairKey ? `pair-${selectedPairKey}` : null}
          onSelectNode={node => {
            if (node.id.startsWith('pair-')) {
              setSelectedPairKey(node.id.slice('pair-'.length))
            }
          }}
          motion={effectiveMotion}
          notice={plane === 'data' ? t.graphDataPlaneNotice : t.fedGraphNotice}
          listToggleLabel={t.fedGraphListToggle}
          graphToggleLabel={t.fedGraphCanvasToggle}
          legend={[
            { label: t.graphPlaneData, kind: 'solid', status: 'healthy' },
            { label: `${t.active} Grant`, kind: 'dashed', status: 'info' },
            { label: t.statusPending, kind: 'dashed', status: 'warning' },
            { label: t.revoked, kind: 'dashed', status: 'critical' },
          ]}
        />
      </div>

      {/* Three-object Federation Pairs table */}
      <article className="panel">
        <h2>
          {t.pairsLabel} ({pairs.length}) · {instance.product.toUpperCase()} {t.fedLocalView}
        </h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t.colPairLocalId}</th>
                <th>{isHub ? 'Outpost' : 'Hub'}</th>
                <th>{t.colStatus}</th>
                <th>{t.comparisonCode}</th>
                <th>{t.colRevisions}</th>
                <th>{t.colGrant}</th>
                <th>{t.actions}</th>
              </tr>
            </thead>
            <tbody>
              {pairs.length === 0 ? (
                <tr>
                  <td colSpan={7} className="muted-text">
                    {loading ? t.loading : '—'}
                  </td>
                </tr>
              ) : (
                pairs.map((p, idx) => {
                  const id = String(isHub ? p.pair_id ?? '' : p.local_id ?? p.pair_id ?? '')
                  const status = String(p.status ?? 'unknown')
                  const grant = p.grant as Record<string, unknown> | null | undefined
                  return (
                    <tr
                      key={id || idx}
                      className={selectedPairKey === id ? 'dc-row-selected' : 'dc-row-clickable'}
                      onClick={() => setSelectedPairKey(id)}
                    >
                      <td>
                        <code>{id.slice(0, 12)}</code>
                        {!isHub && Boolean(p.pair_id) && (
                          <small className="mono-sub">pair: {String(p.pair_id).slice(0, 8)}</small>
                        )}
                      </td>
                      <td>
                        <code>{String(isHub ? p.outpost_id : p.hub_id).slice(0, 12)}</code>
                        {Boolean(p.origin) && <small className="mono-sub">{String(p.origin)}</small>}
                      </td>
                      <td>
                        <StatusBadge
                          status={status === 'active' ? 'healthy' : status === 'pending' ? 'warning' : 'critical'}
                          label={translateStatus(status, t)}
                        />
                        {status === 'revoked' && !p.revocation_confirmed && (
                          <StatusBadge status="warning" label={t.statusPending} />
                        )}
                      </td>
                      <td>
                        <code>{String(p.comparison_code ?? '—')}</code>
                      </td>
                      <td>
                        {isHub ? `des:${String(p.desired_revision ?? 0)} / ` : ''}ack:
                        {String(p.acknowledged_revision ?? 0)}
                      </td>
                      <td>
                        {grant ? (
                          <span>
                            {grant.enabled ? t.enabled : t.disabled} · {t.grantSummaryQuota} {String(grant.max_authorizations)} ·{' '}
                            {Array.isArray(grant.allowed_endpoint_ids) ? grant.allowed_endpoint_ids.length : 0} {t.grantSummaryEndpoints}
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="row-actions">
                        {writable && isHub && status === 'pending' && (
                          <button
                            type="button"
                            className="btn small primary"
                            onClick={() => {
                              const preset = String(p.comparison_code ?? '')
                              setApproveTarget({ id, code: preset })
                              setApproveCode(preset)
                            }}
                          >
                            <Check size={13} /> {t.approvePair}
                          </button>
                        )}
                        {writable && !isHub && !p.local_revoke && (
                          <button
                            type="button"
                            className="btn small primary"
                            onClick={() => {
                              setGrantPairId(id)
                              setGrantEndpoints(localEndpoints.map(e => String(e.id)))
                            }}
                          >
                            {t.upsertGrant}
                          </button>
                        )}
                        {(() => {
                          const targetOutpost = onInspectOutpostFlows
                            ? !isHub
                              ? instance
                              : allInstances.find(
                                  inst => inst.product === 'outpost' && inst.instance_id === String(p.outpost_id ?? ''),
                                )
                            : undefined
                          const canInspect = Boolean(targetOutpost && targetOutpost.state === 'online')
                          const hasAnyAction =
                            canInspect ||
                            (writable && isHub && status === 'pending') ||
                            (writable && !isHub && !p.local_revoke) ||
                            (writable && status !== 'revoked')
                          return (
                            <>
                              {canInspect && targetOutpost && onInspectOutpostFlows && (
                                <button
                                  type="button"
                                  className="btn small"
                                  data-testid={`fed-inspect-flows-${targetOutpost.alias}`}
                                  onClick={() => onInspectOutpostFlows(targetOutpost.alias)}
                                >
                                  <Radio size={13} aria-hidden="true" /> {t.liveFlowsInspectDrawerBtn}
                                </button>
                              )}
                              {writable && status !== 'revoked' && (
                                <button
                                  type="button"
                                  className="btn small danger"
                                  onClick={() =>
                                    onPlan({
                                      alias: instance.alias,
                                      action: 'federation.revoke_pair',
                                      resourceId: id,
                                      ifRevision: revision || undefined,
                                      payload: isHub ? { immediate: false } : {},
                                      title: `${t.revokePair} ${id.slice(0, 8)}`,
                                    })
                                  }
                                >
                                  <ShieldOff size={13} /> {t.revokePair}
                                </button>
                              )}
                              {!hasAnyAction && <span className="muted-text">—</span>}
                            </>
                          )
                        })()}
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>
      </article>

      {/* Hub Pending Invitations */}
      {isHub && invitations.length > 0 && (
        <article className="panel">
          <h2>{t.pendingInvitations}</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t.colInvitationId}</th>
                  <th>{t.colExpires}</th>
                  <th>{t.colStatus}</th>
                  <th>{t.actions}</th>
                </tr>
              </thead>
              <tbody>
                {invitations.map(inv => {
                  const id = String(inv.invitation_id)
                  return (
                    <tr key={id}>
                      <td><code>{id}</code></td>
                      <td>{String(inv.expires_at ?? '—')}</td>
                      <td>{inv.cancelled ? t.statusCancelled : inv.expired ? t.expired : t.statusPending}</td>
                      <td>
                        {writable && !inv.cancelled && !inv.expired && (
                          <button
                            type="button"
                            className="btn small danger"
                            onClick={() =>
                              onPlan({
                                alias: instance.alias,
                                action: 'federation.invite_cancel',
                                resourceId: id,
                                ifRevision: revision || undefined,
                                payload: {},
                                title: t.cancelInvite,
                              })
                            }
                          >
                            <XCircle size={13} /> {t.cancelInvite}
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </article>
      )}

      {/* Outpost Join Hub + Grant Upsert forms */}
      {!isHub && writable && (
        <div className="two-col-grid">
          <article className="panel">
            <h2>{t.joinHub}</h2>
            <form
              className="stack-form"
              onSubmit={e => {
                e.preventDefault()
                if (!joinOrigin.trim() || !joinHubId.trim() || !joinToken.trim()) return
                onPlan({
                  alias: instance.alias,
                  action: 'federation.join',
                  ifRevision: revision || undefined,
                  payload: {
                    origin: joinOrigin.trim(),
                    hub_id: joinHubId.trim(),
                    invitation: joinToken.trim(),
                    ...(joinCaFile.trim() ? { ca_file: joinCaFile.trim() } : {}),
                  },
                  title: t.joinHub,
                })
                setJoinToken('')
              }}
            >
              <label>
                <span>{t.hubOrigin}</span>
                <input
                  type="text"
                  placeholder="https://hub.example.test:8443"
                  value={joinOrigin}
                  onChange={e => setJoinOrigin(e.target.value)}
                  data-testid="join-origin"
                />
              </label>
              <label>
                <span>{t.hubId}</span>
                <input
                  type="text"
                  placeholder="00000000-0000-4000-8000-000000000001"
                  value={joinHubId}
                  onChange={e => setJoinHubId(e.target.value)}
                  data-testid="join-hub-id"
                />
              </label>
              <label>
                <span>{t.inviteToken}</span>
                <input
                  type="password"
                  value={joinToken}
                  onChange={e => setJoinToken(e.target.value)}
                  data-testid="join-token"
                />
              </label>
              <label>
                <span>{t.caFile}</span>
                <input
                  type="text"
                  placeholder="/path/to/ca.pem"
                  value={joinCaFile}
                  onChange={e => setJoinCaFile(e.target.value)}
                />
              </label>
              <button type="submit" className="btn primary" data-testid="join-submit-btn">
                <Link size={14} /> {t.planAction}: {t.joinHub}
              </button>
            </form>
          </article>

          <article className="panel">
            <h2>{t.upsertGrant}</h2>
            {!grantPairId ? (
              <p className="muted-text">{t.selectPairForGrantHint}</p>
            ) : (
              <form
                className="stack-form"
                onSubmit={e => {
                  e.preventDefault()
                  onPlan({
                    alias: instance.alias,
                    action: 'federation.grant_upsert',
                    resourceId: grantPairId,
                    ifRevision: revision || undefined,
                    payload: {
                      endpoints: grantEndpoints,
                      quota: grantQuota,
                      ttl_secs: grantTtl,
                    },
                    title: `${t.upsertGrant} (${grantPairId.slice(0, 8)})`,
                  })
                  setGrantPairId('')
                }}
              >
                <p>
                  {t.pairLabel}: <code>{grantPairId}</code>
                </p>
                <div className="checkbox-chips">
                  {localEndpoints.map(ep => {
                    const eid = String(ep.id)
                    return (
                      <label key={eid} className="chip-check">
                        <input
                          type="checkbox"
                          checked={grantEndpoints.includes(eid)}
                          onChange={() =>
                            setGrantEndpoints(prev =>
                              prev.includes(eid) ? prev.filter(x => x !== eid) : [...prev, eid],
                            )
                          }
                        />
                        <span>
                          {String(ep.label)} ({String(ep.protocol)})
                        </span>
                      </label>
                    )
                  })}
                </div>
                <label>
                  <span>{t.grantQuota}</span>
                  <input
                    type="number"
                    min={1}
                    max={1024}
                    value={grantQuota}
                    onChange={e => setGrantQuota(Number(e.target.value))}
                  />
                </label>
                <label>
                  <span>{t.grantTtl}</span>
                  <input
                    type="number"
                    min={60}
                    max={31536000}
                    value={grantTtl}
                    onChange={e => setGrantTtl(Number(e.target.value))}
                  />
                </label>
                <div className="inline-actions">
                  <button type="submit" className="btn primary" disabled={grantEndpoints.length === 0}>
                    {t.planAction}
                  </button>
                  <button type="button" className="btn" onClick={() => setGrantPairId('')}>
                    {t.cancel}
                  </button>
                </div>
              </form>
            )}
          </article>
        </div>
      )}

      {/* Independent Grants Inventory */}
      <article className="panel">
        <h2>{t.grantsLabel} ({grants.length})</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t.colGrantId}</th>
                <th>{t.revision}</th>
                <th>{t.colQuota}</th>
                <th>{t.colExpires}</th>
                <th>{t.colAuthority}</th>
              </tr>
            </thead>
            <tbody>
              {grants.length === 0 ? (
                <tr>
                  <td colSpan={5} className="muted-text">
                    —
                  </td>
                </tr>
              ) : (
                grants.map(g => (
                  <tr key={String(g.grant_id)}>
                    <td><code>{String(g.grant_id).slice(0, 12)}</code></td>
                    <td>{String(g.revision ?? 0)}</td>
                    <td>{String(g.max_authorizations)}</td>
                    <td>{String(g.expires_at ?? '—')}</td>
                    <td><span className="pill subtle">{translateStatus(String(g.authority ?? 'local'), t)}</span></td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </article>
      <Modal
        open={Boolean(approveTarget)}
        title={approveTarget ? `${t.approvePair} (${approveTarget.id.slice(0, 8)})` : t.approvePair}
        size="sm"
        onClose={() => setApproveTarget(null)}
        closeLabel={t.close}
      >
        {approveTarget && (
          <form
            className="stack-form"
            onSubmit={e => {
              e.preventDefault()
              if (!approveCode.trim()) return
              onPlan({
                alias: instance.alias,
                action: 'federation.approve',
                resourceId: approveTarget.id,
                ifRevision: revision || undefined,
                payload: { code: approveCode.trim() },
                title: `${t.approvePair} ${approveTarget.id.slice(0, 8)}`,
              })
              setApproveTarget(null)
            }}
          >
            <label>
              <span>{t.comparisonCode}</span>
              <input
                type="text"
                value={approveCode}
                onChange={e => setApproveCode(e.target.value)}
                data-testid="approve-pair-code-input"
              />
            </label>
            <div className="inline-actions">
              <button type="submit" className="btn primary" disabled={!approveCode.trim()}>
                {t.planAction}
              </button>
              <button type="button" className="btn" onClick={() => setApproveTarget(null)}>
                {t.cancel}
              </button>
            </div>
          </form>
        )}
      </Modal>
    </section>
  )
}
