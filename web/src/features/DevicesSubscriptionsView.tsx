import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Download, KeyRound, Link2, Pause, Play, Plus, QrCode, RefreshCw, ShieldAlert, ShieldOff, Trash2, Upload, UserPlus } from 'lucide-react'
import { QRDisplay, SecretReveal } from '@dashboard-collections/framework/delivery'
import { Drawer, Modal, StatusBadge } from '@dashboard-collections/framework/overlays'
import { DataTable, type DataTableColumn } from '@dashboard-collections/framework/table'
import {
  api,
  ApiError,
  type DeliveryCapabilities,
  type GroupNamingPreset,
  type InstanceSummary,
  type PilotPairingListData,
  type RoutingMode,
} from '../api/client.ts'
import type { PendingOperationRequest } from '../components/OperationModal.tsx'
import { formatSecretCountdown, translateStatus, type ConsoleMessages } from '../i18n/messages.ts'

interface Props {
  instance: InstanceSummary
  canWrite: boolean
  refreshTick: number
  t: ConsoleMessages
  onPlan: (req: PendingOperationRequest) => void
}

const POLICIES = ['default-proxy', 'default-direct', 'cn-whitelist-v1', 'gfw-blacklist-v1'] as const

const SUB_NAMING_PREVIEW: Record<GroupNamingPreset, { proxy: string; final: string; gfw: string; cn: string; fallback: string }> = {
  minimal_en: { proxy: 'PROXY', final: 'FINAL', gfw: 'GFW', cn: 'CN', fallback: 'FTL-FALLBACK' },
  professional: {
    proxy: 'Outbound-Proxy',
    final: 'Default-Route',
    gfw: 'Restricted-Net',
    cn: 'CN-Direct',
    fallback: 'Auto-Failover',
  },
  bilingual_emoji: {
    proxy: '🚀 节点选择 (PROXY)',
    final: '🐟 兜底分流 (FINAL)',
    gfw: '🧱 受限名单 (GFW)',
    cn: '🇨🇳 国内直连 (CN)',
    fallback: '⚡ 自动容灾',
  },
  star_wars: {
    proxy: '🚀 超空间跃迁 (Hyperdrive)',
    final: '🌌 航线总控 (Navicomputer)',
    gfw: '🛡️ 帝国封锁区 (Blockade)',
    cn: '🪐 核心星区 (Core Worlds)',
    fallback: '⚡ 千年隼优选 (Falcon)',
  },
}

export function DevicesSubscriptionsView({ instance, canWrite, refreshTick, t, onPlan }: Props) {
  const [users, setUsers] = useState<Record<string, unknown>[]>([])
  const [devices, setDevices] = useState<Record<string, unknown>[]>([])
  const [subs, setSubs] = useState<Record<string, unknown>[]>([])
  const [endpoints, setEndpoints] = useState<Record<string, unknown>[]>([])
  const [revision, setRevision] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [deliveryCaps, setDeliveryCaps] = useState<DeliveryCapabilities | null>(null)
  const [pilotPairing, setPilotPairing] = useState<PilotPairingListData | null>(null)
  const [pilotApproveCode, setPilotApproveCode] = useState<Record<string, string>>({})

  // Subscription Delivery Center Drawer (SD01-SD10 / R05-R07 / R14): strictly ephemeral in-memory secret state
  const [deliverSub, setDeliverSub] = useState<Record<string, unknown> | null>(null)
  const [deliveryClientTab, setDeliveryClientTab] = useState<'clash' | 'pilot'>('clash')
  const [revealedUrl, setRevealedUrl] = useState<string | null>(null)
  const [revealedYaml, setRevealedYaml] = useState<string | null>(null)
  const [revealedNotice, setRevealedNotice] = useState<string>('')
  const [revealLoading, setRevealLoading] = useState(false)
  const [revealError, setRevealError] = useState('')
  const [importHolderUrl, setImportHolderUrl] = useState('')
  const [selectedSubIds, setSelectedSubIds] = useState<Set<string>>(() => new Set())
  const revealGenRef = useRef(0)
  const revealAbortRef = useRef<AbortController | null>(null)

  const clearRevealedSecret = useCallback(() => {
    revealGenRef.current += 1
    if (revealAbortRef.current) {
      revealAbortRef.current.abort()
      revealAbortRef.current = null
    }
    setRevealLoading(false)
    setRevealedUrl(null)
    setRevealedYaml(null)
    setRevealedNotice('')
    setRevealError('')
  }, [])

  // Pre-request + active blur/visibility guard (P0-04 / R05 / R06):
  // Immediately abort any in-flight reveal or clear displayed secret if tab loses focus/visibility.
  useEffect(() => {
    if ((!revealLoading && !revealedUrl) || typeof window === 'undefined') return
    const onHide = () => clearRevealedSecret()
    const onVis = () => {
      if (document.visibilityState === 'hidden') clearRevealedSecret()
    }
    window.addEventListener('blur', onHide)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      window.removeEventListener('blur', onHide)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [revealLoading, revealedUrl, clearRevealedSecret])

  // Clear any revealed secret immediately on instance switch or unmount
  useEffect(() => {
    clearRevealedSecret()
    setDeliverSub(null)
    setDeliveryClientTab('clash')
    setImportHolderUrl('')
    setSelectedSubIds(new Set())
    return () => clearRevealedSecret()
  }, [instance.instance_id, clearRevealedSecret])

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
  const [wizRoutingMode, setWizRoutingMode] = useState<RoutingMode>('client_managed')
  const [wizNamingPreset, setWizNamingPreset] = useState<GroupNamingPreset>('minimal_en')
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
  const [editRoutingMode, setEditRoutingMode] = useState<RoutingMode>('client_managed')
  const [editNamingPreset, setEditNamingPreset] = useState<GroupNamingPreset>('minimal_en')
  const [editOverrides, setEditOverrides] = useState('')
  const [editSelectedEndpoints, setEditSelectedEndpoints] = useState<string[]>([])
  const [exportSubId, setExportSubId] = useState('')
  const [exportUrl, setExportUrl] = useState('')

  const writable = canWrite && instance.write_supported

  useEffect(() => {
    if (instance.state !== 'online') {
      setLoading(false)
      return
    }
    const controller = new AbortController()
    let cancelled = false
    setLoading(true)
    setError('')
    void Promise.all([
      api.getUsers(instance.alias, undefined, controller.signal),
      api.getDevices(instance.alias, undefined, controller.signal),
      api.getSubscriptions(instance.alias, undefined, controller.signal),
      api.getEndpoints(instance.alias, controller.signal),
      api.getCapabilities(instance.alias, controller.signal).catch(() => null),
      api.getPilotPairing(instance.alias, controller.signal).catch(() => null),
    ])
      .then(([u, d, s, e, caps, pilot]) => {
        if (cancelled || controller.signal.aborted) return
        setUsers(u.data.items ?? [])
        setDevices(d.data.items ?? [])
        setSubs(s.data.items ?? [])
        setEndpoints(e.data.items ?? [])
        setRevision(s.revision || u.revision)
        setPilotPairing(pilot?.data ?? null)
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
      .finally(() => {
        if (!cancelled && !controller.signal.aborted) setLoading(false)
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [instance.instance_id, instance.alias, instance.state, refreshTick])

  const handleRevealSubscription = async (sub: Record<string, unknown>, includeYaml: boolean) => {
    const subId = String(sub.id)
    if (revealAbortRef.current) {
      revealAbortRef.current.abort()
    }
    const ctrl = new AbortController()
    revealAbortRef.current = ctrl
    const gen = ++revealGenRef.current
    const scopeInstanceId = instance.instance_id
    setRevealLoading(true)
    setRevealError('')
    try {
      const ticket = await api.revealDelivery(
        instance.alias,
        {
          subscription_id: subId,
          expected_url_generation: typeof sub.url_generation === 'number' ? sub.url_generation : undefined,
          include_yaml: includeYaml,
          confirm: true,
        },
        ctrl.signal,
      )
      if (ctrl.signal.aborted || revealGenRef.current !== gen || instance.instance_id !== scopeInstanceId) return
      const consumed = await api.consumeDelivery(instance.alias, ticket.delivery_id, ctrl.signal)
      if (ctrl.signal.aborted || revealGenRef.current !== gen || instance.instance_id !== scopeInstanceId) return
      const content = (consumed.delivery?.content ?? {}) as Record<string, unknown>
      const urlVal = typeof content.url === 'string' ? content.url : null
      const yamlVal = typeof content.yaml === 'string' ? content.yaml : null
      setRevealedUrl(urlVal)
      setRevealedYaml(yamlVal)
      setRevealedNotice(consumed.delivery?.notice ?? '')
    } catch (err) {
      if (ctrl.signal.aborted || revealGenRef.current !== gen) return
      setRevealError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
    } finally {
      if (revealAbortRef.current === ctrl) revealAbortRef.current = null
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
    setEditRoutingMode(sub.routing_mode === 'hub_locked' ? 'hub_locked' : 'client_managed')
    const rawPreset = String(sub.effective_group_naming_preset ?? sub.group_naming_preset ?? 'minimal_en')
    setEditNamingPreset(
      rawPreset === 'professional' || rawPreset === 'bilingual_emoji' || rawPreset === 'star_wars'
        ? rawPreset
        : 'minimal_en',
    )
    const ov = Array.isArray(sub.overrides) ? sub.overrides.map(String).join('\n') : ''
    setEditOverrides(ov)
    const sc = Array.isArray(sub.scope)
      ? (sub.scope as Array<{ pair: string; endpoint: string }>).map(s => `${s.pair}/${s.endpoint}`)
      : []
    setEditSelectedEndpoints(sc)
  }

  const subColumns = useMemo<DataTableColumn<Record<string, unknown>>[]>(
    () => [
      {
        id: 'device',
        header: `ID / ${t.deviceLabel}`,
        sortValue: s => `${String(s.user_name ?? '')}/${String(s.device_name ?? '')}`,
        render: s => (
          <div>
            <strong>
              {String(s.user_name ?? '')} / {String(s.device_name ?? '')}
            </strong>
            <small className="mono-sub">{String(s.id).slice(0, 12)}</small>
          </div>
        ),
      },
      {
        id: 'phase',
        header: t.colPhase,
        sortValue: s => String(s.phase ?? ''),
        render: s => {
          const phase = String(s.phase)
          return (
            <div className="pill-row">
              <span className={`pill nowrap-cell ${phase === 'active' ? 'good' : phase === 'suspended' ? 'warn' : 'danger'}`}>
                {translateStatus(phase, t)}
              </span>
              {Boolean(s.expired) && <span className="pill nowrap-cell danger">{t.expired}</span>}
              {typeof s.delivery_status === 'string' && (
                <span
                  className={`pill nowrap-cell ${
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
            </div>
          )
        },
      },
      {
        id: 'policy',
        header: t.policyLabel,
        sortValue: s => String(s.policy ?? ''),
        render: s => {
          const rMode = s.routing_mode === 'hub_locked' ? 'hub_locked' : 'client_managed'
          const preset = String(s.effective_group_naming_preset ?? s.group_naming_preset ?? 'minimal_en')
          return (
            <div>
              <code className="nowrap-cell">{String(s.policy)}</code>
              <div className="pill-row" style={{ marginTop: 3 }}>
                <span className={`pill nowrap-cell ${rMode === 'client_managed' ? 'good' : 'warn'}`}>
                  {translateStatus(rMode, t)}
                </span>
                <span className="pill nowrap-cell">{translateStatus(preset, t)}</span>
              </div>
            </div>
          )
        },
      },
      {
        id: 'expiry',
        header: t.expiryLabel,
        sortValue: s => (Boolean(s.indefinite) || s.expires_at === null ? '9999' : String(s.expires_at)),
        render: s => (
          <span className="nowrap-cell">
            {Boolean(s.indefinite) || s.expires_at === null ? t.indefinite : String(s.expires_at)}
          </span>
        ),
      },
      {
        id: 'scope',
        header: t.colScopeBindings,
        sortValue: s => Number(s.binding_count ?? 0),
        render: s => (
          <div>
            <span className="nowrap-cell">
              {Array.isArray(s.scope) ? s.scope.length : 0} {t.scopeEpUnit} · {String(s.binding_count ?? 0)} {t.scopeBindUnit}
            </span>
            {typeof s.published_count === 'number' && typeof s.expected_count === 'number' && (
              <small className="mono-sub nowrap-cell">
                {s.publication_status === 'ready'
                  ? t.pubStatusReady
                  : s.publication_status === 'pending'
                    ? t.pubStatusPending
                    : t.pubStatusInactive}{' '}
                ({String(s.published_count)}/{String(s.expected_count)})
              </small>
            )}
          </div>
        ),
      },
      {
        id: 'actions',
        header: t.actions,
        render: s => {
          const id = String(s.id)
          const phase = String(s.phase)
          return (
            <div className="row-actions">
              {phase === 'active' && !Boolean(s.expired) && (
                <button
                  type="button"
                  className="btn primary small nowrap-cell"
                  data-testid={`deliver-sub-${id}`}
                  onClick={() => {
                    clearRevealedSecret()
                    setDeliveryClientTab('clash')
                    setImportHolderUrl('')
                    setDeliverSub(s)
                  }}
                >
                  <QrCode size={12} /> {t.deliverSubBtn}
                </button>
              )}
              {writable && (
                <>
                  <button type="button" className="btn small nowrap-cell" onClick={() => startEditSub(s)}>
                    {t.editSub}
                  </button>
                  {phase === 'active' ? (
                    <button
                      type="button"
                      className="btn small nowrap-cell"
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
                      className="btn small nowrap-cell"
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
                    className="btn small nowrap-cell"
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
                    className="btn small nowrap-cell"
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
                    className="btn small nowrap-cell"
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
                      className="btn small danger nowrap-cell"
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
                      className="btn small danger nowrap-cell"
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
            </div>
          )
        },
      },
    ],
    [t, writable, instance.alias, revision, onPlan, clearRevealedSecret],
  )

  const userColumns = useMemo<DataTableColumn<Record<string, unknown>>[]>(
    () => [
      {
        id: 'name',
        header: t.colName,
        sortValue: u => String(u.name ?? ''),
        render: u => (
          <div>
            <strong>{String(u.name ?? '')}</strong>
            <small className="mono-sub">{String(u.id).slice(0, 8)}</small>
          </div>
        ),
      },
      {
        id: 'status',
        header: t.colStatus,
        sortValue: u => (u.deleting ? 'deleted' : u.disabled ? 'disabled' : 'enabled'),
        render: u => (
          <span className={`pill nowrap-cell ${u.disabled ? 'warn' : 'good'}`}>
            {u.deleting ? t.deleted : u.disabled ? t.disabled : t.enabled}
          </span>
        ),
      },
      {
        id: 'devices',
        header: t.colDevices,
        align: 'right',
        sortValue: u => Number(u.device_count ?? 0),
        render: u => String(u.device_count ?? 0),
      },
      {
        id: 'actions',
        header: t.actions,
        render: u => {
          const id = String(u.id)
          const name = String(u.name)
          const disabled = Boolean(u.disabled)
          if (!writable) return <span className="muted-text">—</span>
          return (
            <div className="row-actions">
              <button
                type="button"
                className="btn small nowrap-cell"
                onClick={() => {
                  setRenameTarget({ id, name })
                  setRenameDraft(name)
                }}
              >
                {t.renameUser}
              </button>
              <button
                type="button"
                className="btn small nowrap-cell"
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
                aria-label={`${t.deleteUser}: ${name}`}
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
            </div>
          )
        },
      },
    ],
    [t, writable, instance.alias, revision, onPlan],
  )

  const deviceColumns = useMemo<DataTableColumn<Record<string, unknown>>[]>(
    () => [
      {
        id: 'name',
        header: t.deviceLabel,
        sortValue: d => String(d.name ?? ''),
        render: d => (
          <div>
            <strong>{String(d.name ?? '')}</strong>
            <small className="mono-sub">{String(d.id).slice(0, 8)}</small>
          </div>
        ),
      },
      {
        id: 'user',
        header: t.userLabel,
        sortValue: d => String(d.user_name ?? ''),
        render: d => String(d.user_name ?? ''),
      },
      {
        id: 'status',
        header: t.colStatus,
        sortValue: d => (d.revoked ? 'revoked' : d.disabled ? 'disabled' : 'enabled'),
        render: d => (
          <span className={`pill nowrap-cell ${d.revoked ? 'danger' : d.disabled ? 'warn' : 'good'}`}>
            {d.revoked ? t.revoked : d.disabled ? t.disabled : t.enabled}
          </span>
        ),
      },
      {
        id: 'actions',
        header: t.actions,
        render: d => {
          const id = String(d.id)
          const name = String(d.name)
          const disabled = Boolean(d.disabled)
          if (!writable) return <span className="muted-text">—</span>
          return (
            <div className="row-actions">
              <button
                type="button"
                className="btn small nowrap-cell"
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
                className="btn small danger nowrap-cell"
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
            </div>
          )
        },
      },
    ],
    [t, writable, instance.alias, revision, onPlan],
  )

  return (
    <section className="page-section" aria-labelledby="devices-heading">
      <header className="workspace-header">
        <div>
          <h1 id="devices-heading">{t.devicesTitle}</h1>
          <p className="subheading">
            {loading
              ? t.loading
              : deliveryCaps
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
                  title:
                    deliveryCaps.default_mode === 'managed'
                      ? t.deliveryModeSwitchToDigest
                      : t.deliveryModeSwitchToManaged,
                })
              }}
            >
              {deliveryCaps.default_mode === 'managed'
                ? t.deliveryModeSwitchToDigest
                : t.deliveryModeSwitchToManaged}
            </button>
          )}
        </div>
      </header>

      {error && (
        <div className="alert-box danger" role="alert">
          {error}
        </div>
      )}

      {/* Subscriptions inventory table upgraded to Framework DataTable (R16: sort, filter, pagination, batch bar) */}
      <article className="panel" data-testid="subscriptions-datatable-panel">
        <h2>
          {t.subscriptionsHeading} ({subs.length})
        </h2>
        <DataTable<Record<string, unknown>>
          rows={subs}
          columns={subColumns}
          getRowId={s => String(s.id)}
          density="compact"
          pageSize={10}
          selectable={writable}
          selectedIds={selectedSubIds}
          onSelectionChange={setSelectedSubIds}
          searchPlaceholder={t.searchPlaceholder}
          searchAccessor={s => `${String(s.user_name ?? '')} ${String(s.device_name ?? '')} ${String(s.policy ?? '')} ${String(s.id ?? '')}`}
          filterLabel={t.colPhase}
          allFilterLabel={t.allFilterOption}
          prevLabel={t.prevPageBtn}
          nextLabel={t.nextPageBtn}
          filterOptions={[
            { value: 'active', label: t.active },
            { value: 'suspended', label: t.suspended },
            { value: 'revoked', label: t.revoked },
          ]}
          filterAccessor={s => String(s.phase ?? '')}
          toolbarExtra={
            writable && selectedSubIds.size > 0 ? (
              <div className="inline-actions" data-testid="sub-batch-bar">
                <span className="pill info nowrap-cell">
                  {t.batchSelectedLabel}: {selectedSubIds.size}
                </span>
                <button
                  type="button"
                  className="btn small"
                  onClick={() => {
                    const firstId = Array.from(selectedSubIds)[0]
                    if (!firstId) return
                    onPlan({
                      alias: instance.alias,
                      action: 'subscription.transition',
                      resourceId: firstId,
                      ifRevision: revision || undefined,
                      payload: { phase: 'suspended' },
                      title: `${t.batchPauseBtn} (${firstId.slice(0, 8)})`,
                    })
                  }}
                >
                  <Pause size={12} /> {t.batchPauseBtn}
                </button>
                <button
                  type="button"
                  className="btn small"
                  onClick={() => {
                    const firstId = Array.from(selectedSubIds)[0]
                    if (!firstId) return
                    onPlan({
                      alias: instance.alias,
                      action: 'subscription.transition',
                      resourceId: firstId,
                      ifRevision: revision || undefined,
                      payload: { phase: 'active' },
                      title: `${t.batchResumeBtn} (${firstId.slice(0, 8)})`,
                    })
                  }}
                >
                  <Play size={12} /> {t.batchResumeBtn}
                </button>
              </div>
            ) : undefined
          }
          emptyTitle={t.statusEmpty}
        />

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
                  routing_mode: editRoutingMode,
                  group_naming_preset: editNamingPreset,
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
            <div className="wizard-grid">
              <label>
                <span>{t.routingModeLabel}</span>
                <select
                  value={editRoutingMode}
                  onChange={e => setEditRoutingMode(e.target.value as RoutingMode)}
                  data-testid="edit-routing-mode"
                >
                  <option value="client_managed">{t.routingModeClientManaged}</option>
                  <option value="hub_locked">{t.routingModeHubLocked}</option>
                </select>
              </label>
              <label>
                <span>{t.namingPresetLabel}</span>
                <select
                  value={editNamingPreset}
                  onChange={e => setEditNamingPreset(e.target.value as GroupNamingPreset)}
                  data-testid="edit-naming-preset"
                >
                  <option value="minimal_en">{t.namingPresetMinimalEn}</option>
                  <option value="professional">{t.namingPresetProfessional}</option>
                  <option value="bilingual_emoji">{t.namingPresetBilingualEmoji}</option>
                  <option value="star_wars">{t.namingPresetStarWars}</option>
                </select>
              </label>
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
            </div>
            <div className="naming-preset-preview" data-testid="edit-naming-preview">
              <span className="muted-text">{t.namingPresetPreviewLabel}:</span>{' '}
              <code>{SUB_NAMING_PREVIEW[editNamingPreset].proxy}</code> ·{' '}
              <code>{SUB_NAMING_PREVIEW[editNamingPreset].final}</code> ·{' '}
              <code>{SUB_NAMING_PREVIEW[editNamingPreset].gfw}</code> ·{' '}
              <code>{SUB_NAMING_PREVIEW[editNamingPreset].cn}</code> ·{' '}
              <code>{SUB_NAMING_PREVIEW[editNamingPreset].fallback}</code>
            </div>
            <p className="muted-text">{t.namingPresetRefreshNotice}</p>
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
              className="dc-inline-form inline-form"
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
          <DataTable<Record<string, unknown>>
            rows={users}
            columns={userColumns}
            getRowId={u => String(u.id)}
            density="compact"
            pageSize={8}
            prevLabel={t.prevPageBtn}
            nextLabel={t.nextPageBtn}
            emptyTitle={t.statusEmpty}
          />
        </article>

        <article className="panel">
          <header className="panel-head">
            <h2>
              {t.deviceLabel} ({devices.length})
            </h2>
          </header>
          {writable && (
            <form
              className="dc-inline-form inline-form"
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
          <DataTable<Record<string, unknown>>
            rows={devices}
            columns={deviceColumns}
            getRowId={d => String(d.id)}
            density="compact"
            pageSize={8}
            prevLabel={t.prevPageBtn}
            nextLabel={t.nextPageBtn}
            emptyTitle={t.statusEmpty}
          />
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
                routing_mode: wizRoutingMode,
                group_naming_preset: wizNamingPreset,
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
            <span>{t.routingModeLabel}</span>
            <select
              value={wizRoutingMode}
              onChange={e => setWizRoutingMode(e.target.value as RoutingMode)}
              data-testid="wiz-routing-mode"
            >
              <option value="client_managed">{t.routingModeClientManaged}</option>
              <option value="hub_locked">{t.routingModeHubLocked}</option>
            </select>
          </label>

          <label>
            <span>{t.namingPresetLabel}</span>
            <select
              value={wizNamingPreset}
              onChange={e => setWizNamingPreset(e.target.value as GroupNamingPreset)}
              data-testid="wiz-naming-preset"
            >
              <option value="minimal_en">{t.namingPresetMinimalEn}</option>
              <option value="professional">{t.namingPresetProfessional}</option>
              <option value="bilingual_emoji">{t.namingPresetBilingualEmoji}</option>
              <option value="star_wars">{t.namingPresetStarWars}</option>
            </select>
          </label>

          <div className="span-full naming-preset-preview" data-testid="wiz-naming-preview">
            <span className="muted-text">{t.namingPresetPreviewLabel}:</span>{' '}
            <code>{SUB_NAMING_PREVIEW[wizNamingPreset].proxy}</code> ·{' '}
            <code>{SUB_NAMING_PREVIEW[wizNamingPreset].final}</code> ·{' '}
            <code>{SUB_NAMING_PREVIEW[wizNamingPreset].gfw}</code> ·{' '}
            <code>{SUB_NAMING_PREVIEW[wizNamingPreset].cn}</code> ·{' '}
            <code>{SUB_NAMING_PREVIEW[wizNamingPreset].fallback}</code>
            <small className="mono-sub" style={{ display: 'block', marginTop: 4 }}>{t.routingModeHint}</small>
          </div>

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
                {instance.alias} ·{' '}
                {t.close === '关闭'
                  ? `${t.deliveryGenPrefix} ${String(deliverSub.url_generation ?? 1)} 代`
                  : `${t.deliveryGenPrefix} ${String(deliverSub.url_generation ?? 1)}`}{' '}
                · {translateStatus(String(deliverSub.routing_mode ?? 'client_managed'), t)} ·{' '}
                {translateStatus(String(deliverSub.effective_group_naming_preset ?? deliverSub.group_naming_preset ?? 'minimal_en'), t)} ·{' '}
                <code>{String(deliverSub.id).slice(0, 12)}</code>
              </span>
            </div>

            {/* Explicit Client Family Switcher (R14: Clash-Compatible vs Pilot SPEC_FROZEN_NOT_IMPLEMENTED) */}
            <div className="delivery-client-tabs" role="tablist" aria-label={t.deliveryClientTargetLabel} data-testid="delivery-client-tabs">
              <button
                type="button"
                role="tab"
                aria-selected={deliveryClientTab === 'clash'}
                className={`btn small ${deliveryClientTab === 'clash' ? 'primary' : ''}`}
                data-testid="delivery-client-clash"
                onClick={() => setDeliveryClientTab('clash')}
              >
                {t.deliveryClientClashTab}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={deliveryClientTab === 'pilot'}
                className={`btn small ${deliveryClientTab === 'pilot' ? 'primary' : ''}`}
                data-testid="delivery-client-pilot"
                onClick={() => {
                  clearRevealedSecret()
                  setDeliveryClientTab('pilot')
                }}
              >
                {t.deliveryClientPilotTab}
              </button>
            </div>

            {deliveryClientTab === 'pilot' ? (
              deliveryCaps?.pilot_pairing?.status === 'ready' ? (
                <div className="pilot-frozen-card" data-testid="delivery-pilot-panel" role="region" aria-label={t.deliveryClientPilotTab}>
                  <div className="inline-actions" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                    <div className="inline-actions">
                      <StatusBadge
                        status="healthy"
                        label={t.close === '关闭' ? 'native-pairing-v1 就绪' : 'native-pairing-v1 Ready'}
                      />
                      <span className="dc-muted">
                        {t.close === '关闭' ? 'Hub 密钥指纹' : 'Hub Key Fingerprint'}:{' '}
                        <code>{pilotPairing?.hub_key_fingerprint ?? deliveryCaps.pilot_pairing.hub_key_fingerprint ?? '—'}</code>
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn small primary"
                      disabled={!writable}
                      data-testid="issue-pilot-pairing-btn"
                      onClick={() =>
                        onPlan({
                          alias: instance.alias,
                          action: 'pilot.pairing.issue',
                          ifRevision: revision || undefined,
                          payload: {
                            subscription_id: String(deliverSub.id),
                            device_label: `${String(deliverSub.user_name ?? '')} / ${String(deliverSub.device_name ?? '')}`.trim(),
                            ttl_secs: 600,
                          },
                          title: t.close === '关闭' ? '签发 Pilot 原生配对邀请' : 'Issue Pilot Native Pairing Invitation',
                        })
                      }
                    >
                      <QrCode size={14} />{' '}
                      {t.close === '关闭' ? '签发一次性 Pilot 配对码' : 'Issue One-Time Pilot Pairing Code'}
                    </button>
                  </div>

                  {pilotPairing?.hub_verify_key && (
                    <details className="dc-raw-disclosure">
                      <summary>{t.close === '关闭' ? '查看 Hub 固定公钥 (Ed25519 Pin)' : 'Show Hub Ed25519 Verify Key Pin'}</summary>
                      <code style={{ wordBreak: 'break-all' }}>{pilotPairing.hub_verify_key}</code>
                    </details>
                  )}

                  {pilotPairing && pilotPairing.invitations.filter(i => i.subscription_id === String(deliverSub.id) && (i.status === 'issued' || i.status === 'pending_approval' || i.status === 'approved')).length > 0 && (
                    <div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
                      <strong style={{ fontSize: '0.85rem' }}>
                        {t.close === '关闭' ? '待核对与进行中的配对邀请' : 'Pending & Active Pairing Invitations'}
                      </strong>
                      {pilotPairing.invitations
                        .filter(i => i.subscription_id === String(deliverSub.id) && (i.status === 'issued' || i.status === 'pending_approval' || i.status === 'approved'))
                        .map(inv => (
                          <div key={inv.invitation_id} className="panel" style={{ padding: '10px 12px', display: 'grid', gap: 8 }}>
                            <div className="inline-actions" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
                              <div className="inline-actions">
                                <StatusBadge
                                  status={inv.status === 'pending_approval' ? 'warning' : inv.status === 'approved' ? 'healthy' : 'info'}
                                  label={inv.status}
                                />
                                <code>{inv.invitation_id.slice(0, 8)}</code>
                                {inv.pending_device_fingerprint && (
                                  <span className="dc-muted">
                                    {t.close === '关闭' ? '设备指纹' : 'Device'}: <code>{inv.pending_device_fingerprint}</code>
                                  </span>
                                )}
                              </div>
                              {inv.pending_comparison_code && (
                                <strong style={{ fontFamily: 'var(--dc-font-mono)', fontSize: '1.1rem', letterSpacing: '0.16em' }}>
                                  {inv.pending_comparison_code}
                                </strong>
                              )}
                            </div>
                            <div className="inline-actions" style={{ flexWrap: 'wrap', gap: 8 }}>
                              {inv.status === 'pending_approval' && writable && (
                                <>
                                  <input
                                    type="text"
                                    maxLength={6}
                                    placeholder={inv.pending_comparison_code ?? '000000'}
                                    value={pilotApproveCode[inv.invitation_id] ?? inv.pending_comparison_code ?? ''}
                                    onChange={e =>
                                      setPilotApproveCode(prev => ({ ...prev, [inv.invitation_id]: e.target.value.replace(/\D/g, '').slice(0, 6) }))
                                    }
                                    style={{ width: 104, fontFamily: 'var(--dc-font-mono)' }}
                                    data-testid={`pilot-approve-code-${inv.invitation_id}`}
                                  />
                                  <button
                                    type="button"
                                    className="btn small primary"
                                    data-testid={`pilot-approve-btn-${inv.invitation_id}`}
                                    onClick={() =>
                                      onPlan({
                                        alias: instance.alias,
                                        action: 'pilot.pairing.approve',
                                        resourceId: inv.invitation_id,
                                        ifRevision: revision || undefined,
                                        payload: {
                                          comparison_code: pilotApproveCode[inv.invitation_id] ?? inv.pending_comparison_code ?? '',
                                        },
                                        title: t.close === '关闭' ? '核对一致并批准 Pilot 配对' : 'Approve Pilot Pairing',
                                      })
                                    }
                                  >
                                    {t.close === '关闭' ? '核对一致并批准' : 'Verify & Approve'}
                                  </button>
                                </>
                              )}
                              {writable && (
                                <button
                                  type="button"
                                  className="btn small"
                                  onClick={() =>
                                    onPlan({
                                      alias: instance.alias,
                                      action: 'pilot.pairing.cancel',
                                      resourceId: inv.invitation_id,
                                      ifRevision: revision || undefined,
                                      payload: {},
                                      title: t.close === '关闭' ? '取消 Pilot 配对邀请' : 'Cancel Pilot Pairing Invitation',
                                    })
                                  }
                                >
                                  {t.cancel}
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                    </div>
                  )}

                  {pilotPairing && pilotPairing.devices.filter(d => d.subscription_id === String(deliverSub.id)).length > 0 && (
                    <div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
                      <strong style={{ fontSize: '0.85rem' }}>
                        {t.close === '关闭' ? '已配对 Pilot 客户端设备' : 'Paired Pilot Devices'}
                      </strong>
                      {pilotPairing.devices
                        .filter(d => d.subscription_id === String(deliverSub.id))
                        .map(dev => (
                          <div key={dev.device_id} className="panel" style={{ padding: '10px 12px', display: 'grid', gap: 6 }}>
                            <div className="inline-actions" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
                              <div className="inline-actions">
                                <StatusBadge
                                  status={dev.revoked ? 'critical' : dev.needs_reapproval ? 'warning' : 'healthy'}
                                  label={
                                    dev.revoked
                                      ? t.close === '关闭' ? '已撤销' : 'Revoked'
                                      : dev.needs_reapproval
                                        ? t.close === '关闭' ? '待重新批准' : 'Needs Re-approval'
                                        : t.close === '关闭' ? '已授权' : 'Authorized'
                                  }
                                />
                                <code>{dev.device_key_fingerprint}</code>
                                <span className="dc-muted">rev #{dev.revision}</span>
                                {dev.fleet_observe_active && (
                                  <StatusBadge
                                    status="info"
                                    label={t.close === '关闭' ? '舰队观测 (L1 只读)' : 'Fleet Observe (L1 RO)'}
                                  />
                                )}
                                {dev.fleet_operate_active && (
                                  <StatusBadge
                                    status="warning"
                                    label={t.close === '关闭' ? '舰队管控 (L2 审计写)' : 'Fleet Operate (L2 RW)'}
                                  />
                                )}
                              </div>
                              <div className="inline-actions">
                                {!dev.revoked && writable && (
                                  <button
                                    type="button"
                                    className={dev.fleet_observe_active ? 'btn small' : 'btn small primary'}
                                    onClick={() =>
                                      onPlan({
                                        alias: instance.alias,
                                        action: 'pilot.device.set_capabilities',
                                        resourceId: dev.device_id,
                                        ifRevision: revision || undefined,
                                        payload: {
                                          fleet_observe: !dev.fleet_observe_active,
                                          ttl_secs: 7 * 86400,
                                        },
                                        title: dev.fleet_observe_active
                                          ? t.close === '关闭'
                                            ? '撤销 Pilot 舰队只读观测权限'
                                            : 'Revoke Pilot Fleet Observe'
                                          : t.close === '关闭'
                                            ? '授予 Pilot 舰队只读观测权限 (7天)'
                                            : 'Grant Pilot Fleet Observe (7d)',
                                      })
                                    }
                                  >
                                    {dev.fleet_observe_active
                                      ? t.close === '关闭' ? '撤销舰队观测' : 'Revoke L1 Observe'
                                      : t.close === '关闭' ? '授予舰队观测' : 'Grant L1 Observe'}
                                  </button>
                                )}
                                {!dev.revoked && writable && (
                                  <button
                                    type="button"
                                    className={dev.fleet_operate_active ? 'btn small danger' : 'btn small'}
                                    onClick={() =>
                                      onPlan({
                                        alias: instance.alias,
                                        action: 'pilot.device.set_capabilities',
                                        resourceId: dev.device_id,
                                        ifRevision: revision || undefined,
                                        payload: {
                                          fleet_observe: dev.fleet_operate_active ? dev.fleet_observe_active : true,
                                          fleet_operate: !dev.fleet_operate_active,
                                          operate_ttl_secs: 86400,
                                        },
                                        title: dev.fleet_operate_active
                                          ? t.close === '关闭'
                                            ? '撤销 Pilot 舰队指令管控 (L2)'
                                            : 'Revoke Pilot Fleet Operate (L2)'
                                          : t.close === '关闭'
                                            ? '授予 Pilot 舰队指令管控 (L2 · 24h)'
                                            : 'Grant Pilot Fleet Operate (L2 · 24h)',
                                      })
                                    }
                                  >
                                    {dev.fleet_operate_active
                                      ? t.close === '关闭' ? '撤销舰队管控 (L2)' : 'Revoke L2 Operate'
                                      : t.close === '关闭' ? '授予舰队管控 (L2)' : 'Grant L2 Operate'}
                                  </button>
                                )}
                                {!dev.revoked && writable && (
                                  <button
                                    type="button"
                                    className="btn small"
                                    onClick={() =>
                                      onPlan({
                                        alias: instance.alias,
                                        action: 'pilot.device.reapprove',
                                        resourceId: dev.device_id,
                                        ifRevision: revision || undefined,
                                        payload: {},
                                        title: t.close === '关闭' ? '重新批准 Pilot 设备 (24h)' : 'Re-approve Pilot Device (24h)',
                                      })
                                    }
                                  >
                                    <RefreshCw size={12} /> {t.close === '关闭' ? '重新批准 24h' : 'Re-approve 24h'}
                                  </button>
                                )}
                                {!dev.revoked && writable && (
                                  <button
                                    type="button"
                                    className="btn small danger"
                                    onClick={() =>
                                      onPlan({
                                        alias: instance.alias,
                                        action: 'pilot.device.revoke',
                                        resourceId: dev.device_id,
                                        ifRevision: revision || undefined,
                                        payload: {},
                                        title: t.close === '关闭' ? '撤销 Pilot 设备授权' : 'Revoke Pilot Device',
                                      })
                                    }
                                  >
                                    <ShieldOff size={12} /> {t.close === '关闭' ? '撤销' : 'Revoke'}
                                  </button>
                                )}
                              </div>
                            </div>
                          </div>
                        ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="pilot-frozen-card" data-testid="delivery-pilot-panel" role="region" aria-label={t.deliveryClientPilotTab}>
                  <div className="inline-actions">
                    <ShieldAlert size={16} aria-hidden="true" />
                    <StatusBadge status="unsupported" label={t.deliveryClientPilotBadge} />
                  </div>
                  <p>{t.deliveryClientPilotSummary}</p>
                  <p className="dc-muted">
                    <code>
                      {deliveryCaps?.pilot_pairing
                        ? `${deliveryCaps.pilot_pairing.status} · v${deliveryCaps.pilot_pairing.spec_version} · ${deliveryCaps.pilot_pairing.uri_scheme} · <= ${deliveryCaps.pilot_pairing.max_bytes} B · ${deliveryCaps.pilot_pairing.ttl_secs}s TTL`
                        : t.deliveryClientPilotSpecLine}
                    </code>
                  </p>
                  <button
                    type="button"
                    className="btn"
                    disabled={true}
                    data-testid="delivery-pilot-disabled-btn"
                  >
                    {t.deliveryClientPilotDisabledBtn}
                  </button>
                </div>
              )
            ) : (
              <>
                <p className="dc-muted">{t.deliveryClientClashHint}</p>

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
                      scopeKey={`${instance.instance_id}:${String(deliverSub.id)}:${deliveryClientTab}`}
                      autoClearSec={60}
                      clearOnBlur={true}
                      loading={revealLoading}
                      onReveal={() => void handleRevealSubscription(deliverSub, deliverSub.publication_status === 'ready')}
                      onClear={clearRevealedSecret}
                      onAbortPending={clearRevealedSecret}
                      revealLabel={t.deliveryRevealNow}
                      hideLabel={t.deliveryHideClear}
                      copyLabel={t.copy}
                      copiedLabel={t.copied}
                      warningNotice={t.deliveryBearerWarning}
                      remainingLabel={sec => formatSecretCountdown(sec, t)}
                    />

                    {revealedUrl && (
                      <QRDisplay
                        value={revealedUrl}
                        quietZone={4}
                        sizePx={220}
                        label={t.localQrAlt}
                        downloadLabel={t.deliverySavePng}
                        downloadFilename={`ftlnav-qr-${instance.alias}-${String(deliverSub.id).slice(0, 8)}.png`}
                        errorLabel={t.deliveryQrOverflowError}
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
              </>
            )}
          </div>
        )}
      </Drawer>
    </section>
  )
}
