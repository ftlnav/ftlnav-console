import { useEffect, useRef, useState } from 'react'
import { Download, KeyRound, Link2, Pause, Play, Plus, QrCode, RefreshCw, ShieldOff, Trash2, Upload, UserPlus } from 'lucide-react'
import { QRDisplay, SecretReveal } from '@dashboard-collections/framework/delivery'
import { Drawer, Modal, StatusBadge } from '@dashboard-collections/framework/overlays'
import { api, ApiError, type DeliveryCapabilities, type InstanceSummary } from '../api/client.ts'
import type { PendingOperationRequest } from '../components/OperationModal.tsx'
import { translateStatus, type ConsoleMessages } from '../i18n/messages.ts'

interface Props {
  instance: InstanceSummary
  canWrite: boolean
  refreshTick: number
  t: ConsoleMessages
  onPlan: (req: PendingOperationRequest) => void
}

const POLICIES = ['default-proxy', 'default-direct', 'cn-whitelist-v1', 'gfw-blacklist-v1'] as const

export function DevicesSubscriptionsView({ instance, canWrite, refreshTick, t, onPlan }: Props) {
  const [users, setUsers] = useState<Record<string, unknown>[]>([])
  const [devices, setDevices] = useState<Record<string, unknown>[]>([])
  const [subs, setSubs] = useState<Record<string, unknown>[]>([])
  const [endpoints, setEndpoints] = useState<Record<string, unknown>[]>([])
  const [revision, setRevision] = useState('')
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [error, setError] = useState('')
  const [deliveryCaps, setDeliveryCaps] = useState<DeliveryCapabilities | null>(null)

  // Subscription Delivery Center Drawer (SD01-SD10): strictly ephemeral in-memory secret state
  const [deliverSub, setDeliverSub] = useState<Record<string, unknown> | null>(null)
  const [revealedUrl, setRevealedUrl] = useState<string | null>(null)
  const [revealedYaml, setRevealedYaml] = useState<string | null>(null)
  const [revealedNotice, setRevealedNotice] = useState<string>('')
  const [revealLoading, setRevealLoading] = useState(false)
  const [revealError, setRevealError] = useState('')
  const [importHolderUrl, setImportHolderUrl] = useState('')
  const revealGenRef = useRef(0)

  const clearRevealedSecret = () => {
    revealGenRef.current += 1
    setRevealedUrl(null)
    setRevealedYaml(null)
    setRevealedNotice('')
    setRevealError('')
  }

  // Clear any revealed secret immediately on instance switch or unmount
  useEffect(() => {
    clearRevealedSecret()
    setDeliverSub(null)
    setImportHolderUrl('')
    return () => clearRevealedSecret()
  }, [instance.instance_id])

  // Debounce search input (300ms) so typing never triggers 4 API calls per keystroke (P0-04)
  useEffect(() => {
    const id = window.setTimeout(() => setDebouncedSearch(search.trim()), 300)
    return () => window.clearTimeout(id)
  }, [search])

  // Form states
  const [newUserName, setNewUserName] = useState('')
  const [newDevUserId, setNewDevUserId] = useState('')
  const [newDevName, setNewDevName] = useState('')

  // Onboard / Create Subscription wizard
  const [wizUserId, setWizUserId] = useState('')
  const [wizUserName, setWizUserName] = useState('')
  const [wizDevId, setWizDevId] = useState('')
  const [wizDevName, setWizDevName] = useState('')
  const [wizPolicy, setWizPolicy] = useState<string>('cn-whitelist-v1')
  const [wizSelectedEndpoints, setWizSelectedEndpoints] = useState<string[]>([])
  const [wizExpiryMode, setWizExpiryMode] = useState<'indefinite' | 'days'>('indefinite')
  const [wizDays, setWizDays] = useState(30)
  const [wizOverrides, setWizOverrides] = useState('')

  // Edit / Export / Wizard / Rename Modal state
  const [wizardOpen, setWizardOpen] = useState(false)
  const [renameTarget, setRenameTarget] = useState<{ id: string; name: string } | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [editingSubId, setEditingSubId] = useState('')
  const [editPolicy, setEditPolicy] = useState<string>('cn-whitelist-v1')
  const [editOverrides, setEditOverrides] = useState('')
  const [editSelectedEndpoints, setEditSelectedEndpoints] = useState<string[]>([])
  const [exportSubId, setExportSubId] = useState('')
  const [exportUrl, setExportUrl] = useState('')

  const writable = canWrite && instance.write_supported

  useEffect(() => {
    if (instance.state !== 'online') return
    const controller = new AbortController()
    let cancelled = false
    setError('')
    void Promise.all([
      api.getUsers(instance.alias, debouncedSearch || undefined, controller.signal),
      api.getDevices(instance.alias, debouncedSearch || undefined, controller.signal),
      api.getSubscriptions(instance.alias, debouncedSearch || undefined, controller.signal),
      api.getEndpoints(instance.alias, controller.signal),
      api.getCapabilities(instance.alias, controller.signal).catch(() => null),
    ])
      .then(([u, d, s, e, caps]) => {
        if (cancelled || controller.signal.aborted) return
        setUsers(u.data.items ?? [])
        setDevices(d.data.items ?? [])
        setSubs(s.data.items ?? [])
        setEndpoints(e.data.items ?? [])
        setRevision(s.revision || u.revision)
        const rawCaps = (caps as unknown as Record<string, unknown> | null)
        const dCap = (
          (rawCaps?.capabilities as Record<string, unknown> | undefined)?.delivery ??
          (rawCaps?.data as Record<string, unknown> | undefined)?.delivery ??
          rawCaps?.delivery
        ) as DeliveryCapabilities | undefined
        setDeliveryCaps(dCap && dCap.api_version === 1 ? dCap : null)
      })
      .catch(err => {
        if (!cancelled && !controller.signal.aborted) {
          setError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
        }
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [instance.instance_id, instance.alias, instance.state, debouncedSearch, refreshTick])

  const handleRevealSubscription = async (sub: Record<string, unknown>, includeYaml: boolean) => {
    const subId = String(sub.id)
    const gen = ++revealGenRef.current
    const scopeInstanceId = instance.instance_id
    setRevealLoading(true)
    setRevealError('')
    try {
      const ticket = await api.revealDelivery(instance.alias, {
        subscription_id: subId,
        expected_url_generation: typeof sub.url_generation === 'number' ? sub.url_generation : undefined,
        include_yaml: includeYaml,
        confirm: true,
      })
      if (revealGenRef.current !== gen || instance.instance_id !== scopeInstanceId) return
      const consumed = await api.consumeDelivery(instance.alias, ticket.delivery_id)
      if (revealGenRef.current !== gen || instance.instance_id !== scopeInstanceId) return
      const content = (consumed.delivery?.content ?? {}) as Record<string, unknown>
      const urlVal = typeof content.url === 'string' ? content.url : null
      const yamlVal = typeof content.yaml === 'string' ? content.yaml : null
      setRevealedUrl(urlVal)
      setRevealedYaml(yamlVal)
      setRevealedNotice(consumed.delivery?.notice ?? '')
    } catch (err) {
      if (revealGenRef.current !== gen) return
      setRevealError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
    } finally {
      if (revealGenRef.current === gen) setRevealLoading(false)
    }
  }

  const downloadStaticYaml = (subId: string, yamlText: string) => {
    const blob = new Blob([yamlText], { type: 'application/yaml;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `ftlnav-${instance.alias}-${subId.slice(0, 8)}.yaml`
    document.body.appendChild(a)
    a.click()
    a.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const toggleScope = (key: string, current: string[], setter: (v: string[]) => void) => {
    setter(current.includes(key) ? current.filter(k => k !== key) : [...current, key])
  }

  const parseScopes = (keys: string[]) =>
    keys
      .map(k => {
        const [pair, endpoint] = k.split('/')
        return pair && endpoint ? { pair, endpoint } : null
      })
      .filter((x): x is { pair: string; endpoint: string } => x !== null)

  const parseOverrides = (raw: string) =>
    raw
      .split('\n')
      .map(s => s.trim())
      .filter(Boolean)

  const startEditSub = (sub: Record<string, unknown>) => {
    setEditingSubId(String(sub.id))
    setEditPolicy(String(sub.policy ?? 'cn-whitelist-v1'))
    const ov = Array.isArray(sub.overrides) ? sub.overrides.map(String).join('\n') : ''
    setEditOverrides(ov)
    const sc = Array.isArray(sub.scope)
      ? (sub.scope as Array<{ pair: string; endpoint: string }>).map(s => `${s.pair}/${s.endpoint}`)
      : []
    setEditSelectedEndpoints(sc)
  }

  return (
    <section className="page-section" aria-labelledby="devices-heading">
      <header className="workspace-header">
        <div>
          <h1 id="devices-heading">{t.devicesTitle}</h1>
          <p className="subheading">
            {deliveryCaps
              ? `${t.deliveryCenterTitle} · ${deliveryCaps.default_mode} (${deliveryCaps.vault_status})`
              : t.deliveryLegacyNotice}
          </p>
        </div>
        <div className="actions">
          {writable && (
            <button
              type="button"
              className="btn primary small"
              data-testid="open-onboard-wizard-btn"
              onClick={() => setWizardOpen(true)}
            >
              <Plus size={14} /> {t.onboardWizard}
            </button>
          )}
          {writable && deliveryCaps?.supports_mode_change && (
            <button
              type="button"
              className="btn small"
              data-testid="toggle-instance-delivery-mode"
              onClick={() => {
                const nextMode = deliveryCaps.default_mode === 'managed' ? 'digest_only' : 'managed'
                onPlan({
                  alias: instance.alias,
                  action: 'subscription.delivery.mode',
                  ifRevision: revision || undefined,
                  payload: { scope: 'instance', mode: nextMode },
                  title: `${t.deliverySwitchModeBtn} -> ${nextMode}`,
                })
              }}
            >
              {t.deliverySwitchModeBtn}: {deliveryCaps.default_mode === 'managed' ? 'managed -> digest_only' : 'digest_only -> managed'}
            </button>
          )}
          <input
            type="search"
            className="search-input"
            placeholder={t.searchPlaceholder}
            value={search}
            onChange={e => setSearch(e.target.value)}
            aria-label={t.searchPlaceholder}
          />
        </div>
      </header>

      {error && (
        <div className="alert-box danger" role="alert">
          {error}
        </div>
      )}

      {/* Subscriptions inventory table FRONT-AND-CENTER above the fold */}
      <article className="panel">
        <h2>
          {t.subscriptionsHeading} ({subs.length})
        </h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>ID / {t.deviceLabel}</th>
                <th>{t.colPhase}</th>
                <th>{t.policyLabel}</th>
                <th>{t.expiryLabel}</th>
                <th>{t.colScopeBindings}</th>
                <th>{t.actions}</th>
              </tr>
            </thead>
            <tbody>
              {subs.length === 0 ? (
                <tr>
                  <td colSpan={6} className="muted-text">
                    —
                  </td>
                </tr>
              ) : (
                subs.map(s => {
                  const id = String(s.id)
                  const phase = String(s.phase)
                  const indefinite = Boolean(s.indefinite) || s.expires_at === null
                  const expiryDisplay = indefinite ? t.indefinite : String(s.expires_at)
                  return (
                    <tr key={id}>
                      <td>
                        <strong>
                          {String(s.user_name ?? '')} / {String(s.device_name ?? '')}
                        </strong>
                        <small className="mono-sub">{id.slice(0, 12)}</small>
                      </td>
                      <td>
                        <span className={`pill ${phase === 'active' ? 'good' : phase === 'suspended' ? 'warn' : 'danger'}`}>
                          {translateStatus(phase, t)}
                        </span>
                        {Boolean(s.expired) && <span className="pill danger">{t.expired}</span>}
                        {typeof s.delivery_status === 'string' && (
                          <span
                            className={`pill ${
                              s.delivery_status === 'managed'
                                ? 'good'
                                : s.delivery_status === 'unavailable' || s.delivery_status === 'revoked'
                                  ? 'danger'
                                  : 'warn'
                            }`}
                          >
                            {s.delivery_status === 'managed'
                              ? t.deliveryStatusManaged
                              : s.delivery_status === 'external_holder'
                                ? t.deliveryStatusExternalHolder
                                : s.delivery_status === 'missing'
                                  ? t.deliveryStatusMissing
                                  : s.delivery_status === 'unavailable'
                                    ? t.deliveryStatusUnavailable
                                    : translateStatus(String(s.delivery_status), t)}
                          </span>
                        )}
                      </td>
                      <td>
                        <code>{String(s.policy)}</code>
                      </td>
                      <td>{expiryDisplay}</td>
                      <td>
                        {Array.isArray(s.scope) ? s.scope.length : 0} {t.scopeEpUnit} · {String(s.binding_count ?? 0)} {t.scopeBindUnit}
                        {typeof s.published_count === 'number' && typeof s.expected_count === 'number' && (
                          <small className="mono-sub">
                            {s.publication_status === 'ready'
                              ? t.pubStatusReady
                              : s.publication_status === 'pending'
                                ? t.pubStatusPending
                                : t.pubStatusInactive}{' '}
                            ({String(s.published_count)}/{String(s.expected_count)})
                          </small>
                        )}
                      </td>
                      <td className="row-actions">
                        {phase === 'active' && !Boolean(s.expired) && (
                          <button
                            type="button"
                            className="btn primary small"
                            data-testid={`deliver-sub-${id}`}
                            onClick={() => {
                              clearRevealedSecret()
                              setImportHolderUrl('')
                              setDeliverSub(s)
                            }}
                          >
                            <QrCode size={12} /> {t.deliverSubBtn}
                          </button>
                        )}
                        {writable && (
                          <>
                            <button type="button" className="btn small" onClick={() => startEditSub(s)}>
                              {t.editSub}
                            </button>
                            {phase === 'active' ? (
                              <button
                                type="button"
                                className="btn small"
                                onClick={() =>
                                  onPlan({
                                    alias: instance.alias,
                                    action: 'subscription.transition',
                                    resourceId: id,
                                    ifRevision: revision || undefined,
                                    payload: { phase: 'suspended' },
                                    title: t.pauseSub,
                                  })
                                }
                              >
                                <Pause size={12} /> {t.pauseSub}
                              </button>
                            ) : phase === 'suspended' ? (
                              <button
                                type="button"
                                className="btn small"
                                onClick={() =>
                                  onPlan({
                                    alias: instance.alias,
                                    action: 'subscription.transition',
                                    resourceId: id,
                                    ifRevision: revision || undefined,
                                    payload: { phase: 'active' },
                                    title: t.resumeSub,
                                  })
                                }
                              >
                                <Play size={12} /> {t.resumeSub}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="btn small"
                              onClick={() =>
                                onPlan({
                                  alias: instance.alias,
                                  action: 'subscription.rotate_url',
                                  resourceId: id,
                                  ifRevision: revision || undefined,
                                  payload: {},
                                  title: t.rotateUrl,
                                })
                              }
                            >
                              <Link2 size={12} /> {t.rotateUrl}
                            </button>
                            <button
                              type="button"
                              className="btn small"
                              onClick={() =>
                                onPlan({
                                  alias: instance.alias,
                                  action: 'subscription.rotate_credentials',
                                  resourceId: id,
                                  ifRevision: revision || undefined,
                                  payload: {},
                                  title: t.rotateCreds,
                                })
                              }
                            >
                              <KeyRound size={12} /> {t.rotateCreds}
                            </button>
                            <button
                              type="button"
                              className="btn small"
                              onClick={() => {
                                setExportSubId(id)
                                setExportUrl('')
                              }}
                            >
                              <RefreshCw size={12} /> {t.exportYamlBtn}
                            </button>
                            {phase !== 'revoked' && phase !== 'deleted' && (
                              <button
                                type="button"
                                className="btn small danger"
                                onClick={() =>
                                  onPlan({
                                    alias: instance.alias,
                                    action: 'subscription.transition',
                                    resourceId: id,
                                    ifRevision: revision || undefined,
                                    payload: { phase: 'revoked' },
                                    title: t.revokeSub,
                                  })
                                }
                              >
                                {t.revokeSub}
                              </button>
                            )}
                            {phase === 'revoked' && (
                              <button
                                type="button"
                                className="btn small danger"
                                onClick={() =>
                                  onPlan({
                                    alias: instance.alias,
                                    action: 'subscription.transition',
                                    resourceId: id,
                                    ifRevision: revision || undefined,
                                    payload: { phase: 'deleted' },
                                    title: t.deleteSub,
                                  })
                                }
                              >
                                {t.deleteSub}
                              </button>
                            )}
                          </>
                        )}
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Inline subscription editor */}
        {writable && editingSubId && (
          <form
            className="sub-panel"
            onSubmit={e => {
              e.preventDefault()
              onPlan({
                alias: instance.alias,
                action: 'subscription.edit',
                resourceId: editingSubId,
                ifRevision: revision || undefined,
                payload: {
                  policy: editPolicy,
                  scope: parseScopes(editSelectedEndpoints),
                  overrides: parseOverrides(editOverrides),
                },
                title: `${t.editSub} ${editingSubId.slice(0, 8)}`,
              })
              setEditingSubId('')
            }}
          >
            <h3>
              {t.editSub}: <code>{editingSubId}</code>
            </h3>
            <label>
              <span>{t.policyLabel}</span>
              <select value={editPolicy} onChange={e => setEditPolicy(e.target.value)}>
                {POLICIES.map(p => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </label>
            <div className="checkbox-chips">
              {endpoints.map(ep => {
                const key = `${String(ep.pair_id)}/${String(ep.id)}`
                return (
                  <label key={key} className="chip-check">
                    <input
                      type="checkbox"
                      checked={editSelectedEndpoints.includes(key)}
                      onChange={() => toggleScope(key, editSelectedEndpoints, setEditSelectedEndpoints)}
                    />
                    <span>
                      {String(ep.label)} ({String(ep.protocol)})
                    </span>
                  </label>
                )
              })}
            </div>
            <label>
              <span>{t.overridesLabel}</span>
              <textarea rows={3} value={editOverrides} onChange={e => setEditOverrides(e.target.value)} />
            </label>
            <div className="inline-actions">
              <button type="submit" className="btn primary">
                {t.planAction}
              </button>
              <button type="button" className="btn" onClick={() => setEditingSubId('')}>
                {t.cancel}
              </button>
            </div>
          </form>
        )}

        {/* Holder-verified YAML export form */}
        {writable && exportSubId && (
          <form
            className="sub-panel"
            onSubmit={e => {
              e.preventDefault()
              if (!exportUrl.trim()) return
              onPlan({
                alias: instance.alias,
                action: 'subscription.export',
                resourceId: exportSubId,
                ifRevision: revision || undefined,
                payload: { url: exportUrl.trim(), yaml: true },
                title: t.exportSub,
              })
              setExportSubId('')
              setExportUrl('')
            }}
          >
            <h3>
              {t.exportSub}: <code>{exportSubId}</code>
            </h3>
            <p className="muted-text">{t.digestIrreversibleNote}</p>
            <input
              type="text"
              placeholder="https://hub.example.test/s/<holder-token>"
              value={exportUrl}
              onChange={e => setExportUrl(e.target.value)}
            />
            <div className="inline-actions">
              <button type="submit" className="btn primary">
                {t.planAction}
              </button>
              <button type="button" className="btn" onClick={() => setExportSubId('')}>
                {t.cancel}
              </button>
            </div>
          </form>
        )}
      </article>

      {/* Users & Devices side-by-side compact panels */}
      <div className="two-col-grid">
        <article className="panel">
          <header className="panel-head">
            <h2>
              {t.userLabel} ({users.length})
            </h2>
          </header>
          {writable && (
            <form
              className="inline-form"
              onSubmit={e => {
                e.preventDefault()
                if (!newUserName.trim()) return
                onPlan({
                  alias: instance.alias,
                  action: 'user.create',
                  ifRevision: revision || undefined,
                  payload: { name: newUserName.trim() },
                  title: t.createUser,
                })
                setNewUserName('')
              }}
            >
              <input
                type="text"
                placeholder={t.createUser}
                value={newUserName}
                onChange={e => setNewUserName(e.target.value)}
                data-testid="new-user-name"
              />
              <button type="submit" className="btn primary" data-testid="create-user-btn">
                <UserPlus size={14} /> {t.createUser}
              </button>
            </form>
          )}
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t.colName}</th>
                  <th>{t.colStatus}</th>
                  <th>{t.colDevices}</th>
                  <th>{t.actions}</th>
                </tr>
              </thead>
              <tbody>
                {users.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="muted-text">
                      —
                    </td>
                  </tr>
                ) : (
                  users.map(u => {
                    const id = String(u.id)
                    const name = String(u.name)
                    const disabled = Boolean(u.disabled)
                    return (
                      <tr key={id}>
                        <td>
                          <strong>{name}</strong>
                          <small className="mono-sub">{id.slice(0, 8)}</small>
                        </td>
                        <td>
                          <span className={`pill ${disabled ? 'warn' : 'good'}`}>
                            {u.deleting ? t.deleted : disabled ? t.disabled : t.enabled}
                          </span>
                        </td>
                        <td>{String(u.device_count ?? 0)}</td>
                        <td className="row-actions">
                          {writable && (
                            <>
                              <button
                                type="button"
                                className="btn small"
                                onClick={() => {
                                  setRenameTarget({ id, name })
                                  setRenameDraft(name)
                                }}
                              >
                                {t.renameUser}
                              </button>
                              <button
                                type="button"
                                className="btn small"
                                onClick={() =>
                                  onPlan({
                                    alias: instance.alias,
                                    action: 'user.set_enabled',
                                    resourceId: id,
                                    ifRevision: revision || undefined,
                                    payload: { enabled: disabled },
                                    title: `${disabled ? t.enableUser : t.disableUser}: ${name}`,
                                  })
                                }
                              >
                                {disabled ? t.enableUser : t.disableUser}
                              </button>
                              <button
                                type="button"
                                className="btn small danger"
                                onClick={() =>
                                  onPlan({
                                    alias: instance.alias,
                                    action: 'user.delete',
                                    resourceId: id,
                                    ifRevision: revision || undefined,
                                    payload: {},
                                    title: `${t.deleteUser}: ${name}`,
                                  })
                                }
                              >
                                <Trash2 size={13} />
                              </button>
                            </>
                          )}
                        </td>
                      </tr>
                    )
                  })
                )}
              </tbody>
            </table>
          </div>
        </article>

        <article className="panel">
          <header className="panel-head">
            <h2>
              {t.deviceLabel} ({devices.length})
            </h2>
          </header>
          {writable && (
            <form
              className="inline-form"
              onSubmit={e => {
                e.preventDefault()
                if (!newDevUserId || !newDevName.trim()) return
                onPlan({
                  alias: instance.alias,
                  action: 'device.create',
                  ifRevision: revision || undefined,
                  payload: { user_id: newDevUserId, name: newDevName.trim() },
                  title: t.createDevice,
                })
                setNewDevName('')
              }}
            >
              <select
                value={newDevUserId}
                onChange={e => setNewDevUserId(e.target.value)}
                aria-label={t.userLabel}
                data-testid="new-device-user"
              >
                <option value="">{t.userLabel}…</option>
                {users.map(u => (
                  <option key={String(u.id)} value={String(u.id)}>
                    {String(u.name)}
                  </option>
                ))}
              </select>
              <input
                type="text"
                placeholder={t.createDevice}
                value={newDevName}
                onChange={e => setNewDevName(e.target.value)}
                data-testid="new-device-name"
              />
              <button type="submit" className="btn primary" data-testid="create-device-btn">
                <Plus size={14} /> {t.createDevice}
              </button>
            </form>
          )}
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t.deviceLabel}</th>
                  <th>{t.userLabel}</th>
                  <th>{t.colStatus}</th>
                  <th>{t.actions}</th>
                </tr>
              </thead>
              <tbody>
                {devices.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="muted-text">
                      —
                    </td>
                  </tr>
                ) : (
                  devices.map(d => {
                    const id = String(d.id)
                    const name = String(d.name)
                    const disabled = Boolean(d.disabled)
                    return (
                      <tr key={id}>
                        <td>
                          <strong>{name}</strong>
                          <small className="mono-sub">{id.slice(0, 8)}</small>
                        </td>
                        <td>{String(d.user_name ?? '')}</td>
                        <td>
                          <span className={`pill ${d.revoked ? 'danger' : disabled ? 'warn' : 'good'}`}>
                            {d.revoked ? t.revoked : disabled ? t.disabled : t.enabled}
                          </span>
                        </td>
                        <td className="row-actions">
                          {writable && (
                            <>
                              <button
                                type="button"
                                className="btn small"
                                onClick={() =>
                                  onPlan({
                                    alias: instance.alias,
                                    action: 'device.set_enabled',
                                    resourceId: id,
                                    ifRevision: revision || undefined,
                                    payload: { enabled: disabled },
                                    title: `${disabled ? t.enableUser : t.disableUser}: ${name}`,
                                  })
                                }
                              >
                                {disabled ? t.enableUser : t.disableUser}
                              </button>
                              <button
                                type="button"
                                className="btn small danger"
                                onClick={() =>
                                  onPlan({
                                    alias: instance.alias,
                                    action: 'device.revoke',
                                    resourceId: id,
                                    ifRevision: revision || undefined,
                                    payload: { delete: false },
                                    title: `${t.revokeDevice}: ${name}`,
                                  })
                                }
                              >
                                <ShieldOff size={13} /> {t.revokeDevice}
                              </button>
                            </>
                          )}
                        </td>
                      </tr>
                    )
                  })
                )}
              </tbody>
            </table>
          </div>
        </article>
      </div>

      {/* Onboarding & Subscription Creation Wizard Drawer (keeps main screen uncluttered) */}
      <Drawer
        open={writable && wizardOpen}
        size="md"
        title={t.onboardWizard}
        onClose={() => setWizardOpen(false)}
        closeLabel={t.close}
      >
        <form
          className="wizard-grid"
          onSubmit={e => {
            e.preventDefault()
            const scope = parseScopes(wizSelectedEndpoints)
            const overrides = parseOverrides(wizOverrides)
            const expires_at =
              wizExpiryMode === 'days'
                ? Math.floor(Date.now() / 1000) + wizDays * 86400
                : undefined
            onPlan({
              alias: instance.alias,
              action: 'subscription.onboard',
              ifRevision: revision || undefined,
              payload: {
                ...(wizUserId ? { user_id: wizUserId } : { user_name: wizUserName.trim() }),
                ...(wizDevId ? { device_id: wizDevId } : { device_name: wizDevName.trim() }),
                policy: wizPolicy,
                scope,
                ...(overrides.length > 0 ? { overrides } : {}),
                ...(wizExpiryMode === 'indefinite' ? { indefinite: true } : { expires_at }),
              },
              title: t.onboardWizard,
            })
            setWizardOpen(false)
          }}
        >
          <label>
            <span>{t.userLabel} ({t.userSelectHint})</span>
            <select value={wizUserId} onChange={e => setWizUserId(e.target.value)} data-testid="wiz-user-select">
              <option value="">{t.newUserOption}</option>
              {users.map(u => (
                <option key={String(u.id)} value={String(u.id)}>
                  {String(u.name)}
                </option>
              ))}
            </select>
          </label>
          {!wizUserId && (
            <label>
              <span>{t.newUserNameLabel}</span>
              <input
                type="text"
                value={wizUserName}
                onChange={e => setWizUserName(e.target.value)}
                data-testid="wiz-user-name"
              />
            </label>
          )}

          <label>
            <span>{t.deviceLabel}</span>
            <select value={wizDevId} onChange={e => setWizDevId(e.target.value)} data-testid="wiz-device-select">
              <option value="">{t.newDeviceOption}</option>
              {devices
                .filter(d => !wizUserId || String(d.user_id) === wizUserId)
                .map(d => (
                  <option key={String(d.id)} value={String(d.id)}>
                    {String(d.name)} ({String(d.user_name ?? '')})
                  </option>
                ))}
            </select>
          </label>
          {!wizDevId && (
            <label>
              <span>{t.newDeviceNameLabel}</span>
              <input
                type="text"
                value={wizDevName}
                onChange={e => setWizDevName(e.target.value)}
                data-testid="wiz-device-name"
              />
            </label>
          )}

          <label>
            <span>{t.policyLabel}</span>
            <select value={wizPolicy} onChange={e => setWizPolicy(e.target.value)} data-testid="wiz-policy">
              {POLICIES.map(p => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>

          <label>
            <span>{t.expiryLabel}</span>
            <select
              value={wizExpiryMode}
              onChange={e => setWizExpiryMode(e.target.value as 'indefinite' | 'days')}
            >
              <option value="indefinite">{t.indefiniteOption}</option>
              <option value="days">{t.deadlineDaysOption}</option>
            </select>
          </label>

          {wizExpiryMode === 'days' && (
            <label>
              <span>{t.daysLabel}</span>
              <input
                type="number"
                min={1}
                max={3650}
                value={wizDays}
                onChange={e => setWizDays(Number(e.target.value))}
              />
            </label>
          )}

          <fieldset className="span-full">
            <legend>{t.endpointsLabel}</legend>
            <div className="checkbox-chips">
              {endpoints.length === 0 ? (
                <span className="muted-text">{t.noAuthorizedEndpoints}</span>
              ) : (
                endpoints.map(ep => {
                  const key = `${String(ep.pair_id)}/${String(ep.id)}`
                  return (
                    <label key={key} className="chip-check">
                      <input
                        type="checkbox"
                        checked={wizSelectedEndpoints.includes(key)}
                        onChange={() => toggleScope(key, wizSelectedEndpoints, setWizSelectedEndpoints)}
                      />
                      <span>
                        {String(ep.label)} ({String(ep.protocol)}) · {String(ep.host)}:{String(ep.port)} [{translateStatus(String(ep.health ?? 'unknown'), t)}]
                      </span>
                    </label>
                  )
                })
              )}
            </div>
          </fieldset>

          <label className="span-full">
            <span>{t.overridesLabel}</span>
            <textarea
              rows={2}
              placeholder="DOMAIN-SUFFIX,example.test,FORCE_PROXY"
              value={wizOverrides}
              onChange={e => setWizOverrides(e.target.value)}
            />
          </label>

          <div className="span-full inline-actions">
            <button
              type="submit"
              className="btn primary"
              data-testid="wiz-submit-btn"
              disabled={wizSelectedEndpoints.length === 0}
            >
              {t.planAction}: {t.onboardWizard}
            </button>
            <button type="button" className="btn" onClick={() => setWizardOpen(false)}>
              {t.cancel}
            </button>
          </div>
        </form>
      </Drawer>

      {/* Rename User Modal (replaces blocking window.prompt) */}
      <Modal
        open={Boolean(renameTarget)}
        title={renameTarget ? `${t.renameUser}: ${renameTarget.name}` : t.renameUser}
        size="sm"
        onClose={() => setRenameTarget(null)}
        closeLabel={t.close}
      >
        {renameTarget && (
          <form
            className="stack-form"
            onSubmit={e => {
              e.preventDefault()
              const next = renameDraft.trim()
              if (!next || next === renameTarget.name) return
              onPlan({
                alias: instance.alias,
                action: 'user.rename',
                resourceId: renameTarget.id,
                ifRevision: revision || undefined,
                payload: { name: next },
                title: `${t.renameUser}: ${renameTarget.name}`,
              })
              setRenameTarget(null)
            }}
          >
            <label>
              <span>{t.colName}</span>
              <input
                type="text"
                value={renameDraft}
                onChange={e => setRenameDraft(e.target.value)}
                data-testid="rename-user-input"
              />
            </label>
            <div className="inline-actions">
              <button type="submit" className="btn primary" disabled={!renameDraft.trim() || renameDraft.trim() === renameTarget.name}>
                {t.planAction}
              </button>
              <button type="button" className="btn" onClick={() => setRenameTarget(null)}>
                {t.cancel}
              </button>
            </div>
          </form>
        )}
      </Modal>

      {/* Protected Subscription Delivery Center Drawer (SD01-SD10, responsive size="md" + localized badges) */}
      <Drawer
        open={Boolean(deliverSub)}
        size="md"
        title={
          deliverSub
            ? `${t.deliveryCenterTitle} · ${String(deliverSub.user_name ?? '')} / ${String(deliverSub.device_name ?? '')}`
            : t.deliveryCenterTitle
        }
        onClose={() => {
          clearRevealedSecret()
          setDeliverSub(null)
        }}
        closeLabel={t.close}
      >
        {deliverSub && (
          <div className="delivery-drawer-body" data-testid="delivery-center-drawer">
            <div className="inline-actions">
              <StatusBadge
                status={
                  deliverSub.delivery_status === 'managed'
                    ? 'healthy'
                    : deliverSub.delivery_status === 'unavailable'
                      ? 'critical'
                      : 'warning'
                }
                label={
                  deliverSub.delivery_status === 'managed'
                    ? t.deliveryStatusManaged
                    : deliverSub.delivery_status === 'external_holder'
                      ? t.deliveryStatusExternalHolder
                      : deliverSub.delivery_status === 'missing'
                        ? t.deliveryStatusMissing
                        : deliverSub.delivery_status === 'unavailable'
                          ? t.deliveryStatusUnavailable
                          : translateStatus(String(deliverSub.delivery_status ?? 'external_holder'), t)
                }
              />
              <StatusBadge
                status={deliverSub.publication_status === 'ready' ? 'healthy' : 'warning'}
                label={`${
                  deliverSub.publication_status === 'ready'
                    ? t.pubStatusReady
                    : deliverSub.publication_status === 'pending'
                      ? t.pubStatusPending
                      : t.pubStatusInactive
                } (${String(deliverSub.published_count ?? 0)}/${String(deliverSub.expected_count ?? 0)})`}
              />
              <span className="dc-muted">
                {instance.alias} · gen {String(deliverSub.url_generation ?? 1)} · {String(deliverSub.id).slice(0, 12)}
              </span>
            </div>

            {!deliveryCaps && (
              <div className="banner info" role="status">
                {t.deliveryLegacyNotice}
              </div>
            )}

            {revealError && (
              <div className="alert-box danger" role="alert">
                {revealError}
              </div>
            )}

            {deliveryCaps && Boolean(deliverSub.can_reveal) ? (
              <>
                <SecretReveal
                  label={t.deliverySubUrlLabel}
                  value={revealedUrl}
                  scopeKey={`${instance.instance_id}:${String(deliverSub.id)}`}
                  autoClearSec={60}
                  clearOnBlur={true}
                  loading={revealLoading}
                  onReveal={() => void handleRevealSubscription(deliverSub, deliverSub.publication_status === 'ready')}
                  onClear={clearRevealedSecret}
                  revealLabel={t.deliveryRevealNow}
                  hideLabel={t.deliveryHideClear}
                  copyLabel={t.copy}
                  copiedLabel={t.copied}
                  warningNotice={t.deliveryBearerWarning}
                />

                {revealedUrl && (
                  <QRDisplay
                    value={revealedUrl}
                    quietZone={4}
                    sizePx={220}
                    label={t.localQrAlt}
                    downloadLabel={t.deliverySavePng}
                    downloadFilename={`ftlnav-qr-${instance.alias}-${String(deliverSub.id).slice(0, 8)}.png`}
                    notice={t.deliveryQrNotice}
                  />
                )}

                {revealedYaml && (
                  <div className="inline-actions">
                    <button
                      type="button"
                      className="btn"
                      data-testid="download-static-yaml-btn"
                      onClick={() => downloadStaticYaml(String(deliverSub.id), revealedYaml)}
                    >
                      <Download size={14} /> {t.deliveryStaticYamlBtn}
                    </button>
                    <span className="dc-muted">{revealedNotice || t.deliveryYamlNotice}</span>
                  </div>
                )}
              </>
            ) : (
              <>
                <p className="dc-muted">{t.deliveryLostUrlHint}</p>
                {writable && deliveryCaps?.supports_import && (
                  <form
                    className="grid-form"
                    onSubmit={e => {
                      e.preventDefault()
                      if (!importHolderUrl.trim()) return
                      onPlan({
                        alias: instance.alias,
                        action: 'subscription.delivery.import',
                        resourceId: String(deliverSub.id),
                        ifRevision: revision || undefined,
                        payload: { url: importHolderUrl.trim() },
                        title: `${t.deliveryImportHolderBtn} (${String(deliverSub.device_name ?? '')})`,
                      })
                      setImportHolderUrl('')
                      setDeliverSub(null)
                    }}
                  >
                    <label className="span-full">
                      <span>{t.deliveryImportHolderBtn}</span>
                      <input
                        type="password"
                        autoComplete="off"
                        data-testid="holder-import-url-input"
                        placeholder={t.deliveryImportPlaceholder}
                        value={importHolderUrl}
                        onChange={e => setImportHolderUrl(e.target.value)}
                      />
                    </label>
                    <div className="inline-actions span-full">
                      <button type="submit" className="btn primary" data-testid="holder-import-submit">
                        <Upload size={14} /> {t.deliveryImportSubmit}
                      </button>
                      <button
                        type="button"
                        className="btn danger"
                        data-testid="lost-url-rotate-btn"
                        onClick={() => {
                          onPlan({
                            alias: instance.alias,
                            action: 'subscription.rotate_url',
                            resourceId: String(deliverSub.id),
                            ifRevision: revision || undefined,
                            payload: {},
                            title: t.rotateUrl,
                          })
                          setDeliverSub(null)
                        }}
                      >
                        <RefreshCw size={14} /> {t.rotateUrl}
                      </button>
                    </div>
                  </form>
                )}
              </>
            )}
          </div>
        )}
      </Drawer>
    </section>
  )
}
