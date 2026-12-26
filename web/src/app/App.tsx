import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { AuthLoginCard } from '@dashboard-collections/framework/auth'
import { useLocaleMessages, usePreferredLocale } from '@dashboard-collections/framework/i18n-react'
import { useReducedMotion } from '@dashboard-collections/framework/motion'
import { ToastProvider, Drawer, type SemanticStatus } from '@dashboard-collections/framework/overlays'
import {
  DecisionFlow,
  type DecisionFlowEdge,
  type DecisionFlowStep,
  type DecisionFlowTerminal,
  type DecisionStepStatus,
} from '@dashboard-collections/framework/flow'
import { createSseLiveDataSource, useLiveDataSource } from '@dashboard-collections/framework/observability'
import { useResolvedTheme } from '@dashboard-collections/framework/theme-react'
import type { StudioSelection } from '@dashboard-collections/framework/settings'
import {
  api,
  ApiError,
  setCsrfToken,
  setUnauthorizedHandler,
  type AuthProvidersInfo,
  type ConsolePreferences,
  type InstanceSummary,
  type SessionInfo,
  type SkinManifest,
  type SseLiveBundle,
} from '../api/client.ts'
import { OperationModal, type PendingOperationRequest } from '../components/OperationModal.tsx'
import { ShellLayout, type NavItem, type NavTab } from '../components/ShellLayout.tsx'
import { DevicesSubscriptionsView } from '../features/DevicesSubscriptionsView.tsx'
import { EndpointsView } from '../features/EndpointsView.tsx'
import { FederationView } from '../features/FederationView.tsx'
import { LiveFlowsView } from '../features/LiveFlowsView.tsx'
import { OperationsView } from '../features/OperationsView.tsx'
import { OverviewView, type OverviewSectionHealth } from '../features/OverviewView.tsx'
import { RoutingView } from '../features/RoutingView.tsx'
import { SettingsView } from '../features/SettingsView.tsx'
import { TelemetryView } from '../features/TelemetryView.tsx'
import { consoleExtMessages, consoleMessages, type ConsoleMessages } from '../i18n/messages.ts'
import {
  applyDocumentLocale,
  earlyPresentation,
  preferencesToAppearance,
  rememberPresentation,
  resolveSkin,
} from '../skins/registry.ts'

const DEFAULT_PREFS: ConsolePreferences = {
  schema_version: 1,
  locale: 'zh-CN',
  skin: 'command-deck',
  theme_id: 'slate-blue',
  theme_version: 1,
  mode: 'dark',
  density: 'comfortable',
  reduced_motion: false,
  motion: 'system',
  sidebar_collapsed: false,
  typography: 'system',
  chart_palette: 'scientific',
  accent: null,
  time_zone: 'UTC',
  widget_order: [
    'instance-health',
    'federation-summary',
    'endpoint-status',
    'certificate-expiry',
    'routing-policy',
    'recent-events',
    'action-alerts',
    'resource-telemetry',
  ],
  hidden_widgets: [],
  custom_skins: [],
  appearance_presets: [],
}

function errorToSemanticStatus(err: unknown): SemanticStatus {
  if (err instanceof ApiError) {
    if (err.code === 'not_supported') return 'unsupported'
    if (err.code === 'forbidden' || err.code === 'permission_denied' || err.status === 403) {
      return 'permission-denied'
    }
    return 'unavailable'
  }
  return 'unavailable'
}

export function App() {
  const [early] = useState(earlyPresentation)
  const [session, setSession] = useState<SessionInfo | null>(null)
  const [authChecked, setAuthChecked] = useState(false)
  const [authProviders, setAuthProviders] = useState<AuthProvidersInfo | null>(null)
  const [oidcCallbackCode, setOidcCallbackCode] = useState<string>(() => {
    if (typeof window === 'undefined') return ''
    const params = new URLSearchParams(window.location.search)
    return params.get('oidc_error') ?? ''
  })
  const [loginError, setLoginError] = useState('')
  const [loggingIn, setLoggingIn] = useState(false)

  const [preferences, setPreferences] = useState<ConsolePreferences>(DEFAULT_PREFS)
  const [previewTheme, setPreviewTheme] = useState<StudioSelection | undefined>()
  const [previewSkin, setPreviewSkin] = useState<SkinManifest | null>(null)

  const [deploymentMode, setDeploymentMode] = useState<'hub_only' | 'outpost_only' | 'combined' | 'empty'>('empty')
  const [instances, setInstances] = useState<InstanceSummary[]>([])
  const [registrationHint, setRegistrationHint] = useState('')
  const [activeAlias, setActiveAlias] = useState('')
  const [activeTab, setActiveTab] = useState<NavTab>('overview')

  // Live overview state with explicit per-section truth (never coerce failure -> 0 or [])
  const [statusData, setStatusData] = useState<Record<string, unknown> | null>(null)
  const [snapshotData, setSnapshotData] = useState<Record<string, unknown> | null>(null)
  const [certificates, setCertificates] = useState<Record<string, unknown>[] | null>(null)
  const [pairs, setPairs] = useState<Record<string, unknown>[] | null>(null)
  const [endpoints, setEndpoints] = useState<Record<string, unknown>[] | null>(null)
  const [auditItems, setAuditItems] = useState<Record<string, unknown>[] | null>(null)
  const [sectionHealth, setSectionHealth] = useState<OverviewSectionHealth>({
    status: 'loading',
    certificates: 'loading',
    pairs: 'loading',
    endpoints: 'loading',
    audit: 'loading',
  })
  const [observedAt, setObservedAt] = useState('')
  const [revision, setRevision] = useState('')
  const [lastSuccessMs, setLastSuccessMs] = useState<number>(0)
  const [stale, setStale] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshTick, setRefreshTick] = useState(0)

  const [pendingOp, setPendingOp] = useState<PendingOperationRequest | null>(null)
  const [inspectFlowsAlias, setInspectFlowsAlias] = useState<string | null>(null)
  const [explainDrawer, setExplainDrawer] = useState<{
    hubAlias: string
    targetHost: string
    finalSel: 'PROXY' | 'DIRECT'
    gfwSel: 'PROXY' | 'DIRECT'
    cnSel: 'PROXY' | 'DIRECT'
    loading: boolean
    error: string
    result: Record<string, unknown> | null
  } | null>(null)

  // Monotonic generation & AbortController refs preventing stale/out-of-order overwrites across switches
  const registryGenRef = useRef(0)
  const overviewGenRef = useRef(0)
  const overviewAbortRef = useRef<AbortController | null>(null)
  const activeAliasRef = useRef(activeAlias)
  activeAliasRef.current = activeAlias

  const resolvedLocale = usePreferredLocale(session ? preferences.locale : early.locale)
  const uiLocale: 'zh-CN' | 'en' = resolvedLocale === 'zh-CN' ? 'zh-CN' : 'en'
  const { messages: tCore } = useLocaleMessages(consoleMessages, uiLocale)
  const { messages: tExt } = useLocaleMessages(consoleExtMessages, uiLocale)
  const t: ConsoleMessages = useMemo(() => ({ ...tCore, ...tExt }), [tCore, tExt])
  const motionPref = preferences.motion ?? (preferences.reduced_motion ? 'off' : 'system')
  const motionState = useReducedMotion(motionPref)

  useEffect(() => {
    applyDocumentLocale(uiLocale)
  }, [uiLocale])

  const baseAppearance = useMemo(
    () => (session ? preferencesToAppearance(preferences) : early.preset),
    [session, preferences, early.preset],
  )
  const effectiveAppearance = previewTheme?.preset ?? baseAppearance
  const resolvedTheme = useResolvedTheme(effectiveAppearance, previewTheme?.pack ? [previewTheme.pack] : [])

  // Sync resolved theme CSS custom properties to documentElement so full viewport background matches every theme/mode seamlessly
  useEffect(() => {
    const root = document.documentElement
    root.dataset.themeMode = resolvedTheme.mode
    const entries = Object.entries(resolvedTheme.css)
    for (const [k, v] of entries) {
      if (k.startsWith('--') && typeof v === 'string') {
        root.style.setProperty(k, v)
      }
    }
    return () => {
      for (const [k] of entries) {
        if (k.startsWith('--')) root.style.removeProperty(k)
      }
    }
  }, [resolvedTheme])
  const activeSkin = useMemo(
    () => previewSkin ?? resolveSkin(session ? preferences.skin : early.skin, preferences.custom_skins),
    [previewSkin, session, preferences.skin, preferences.custom_skins, early.skin],
  )

  const handleSignOut = useCallback(() => {
    overviewAbortRef.current?.abort()
    void api.logout().catch(() => undefined)
    setCsrfToken('')
    setSession(null)
    setInstances([])
    setActiveAlias('')
    setStatusData(null)
    setSnapshotData(null)
    setCertificates(null)
    setPairs(null)
    setEndpoints(null)
    setAuditItems(null)
    setPendingOp(null)
    setPreviewTheme(undefined)
    setPreviewSkin(null)
  }, [])

  useEffect(() => {
    if (!oidcCallbackCode || typeof window === 'undefined') return
    const url = new URL(window.location.href)
    if (url.searchParams.has('oidc_error')) {
      url.searchParams.delete('oidc_error')
      window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`)
    }
  }, [oidcCallbackCode])

  useEffect(() => {
    setUnauthorizedHandler(() => {
      overviewAbortRef.current?.abort()
      setSession(null)
      setPendingOp(null)
    })
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void Promise.allSettled([
      api.getSession(controller.signal),
      api.getAuthProviders(controller.signal),
    ]).then(([sessRes, provRes]) => {
      if (controller.signal.aborted) return
      if (provRes.status === 'fulfilled') {
        setAuthProviders(provRes.value)
      }
      if (sessRes.status === 'fulfilled' && sessRes.value.authenticated && sessRes.value.csrf_token) {
        setCsrfToken(sessRes.value.csrf_token)
        setSession(sessRes.value)
      } else {
        setSession(null)
      }
      setAuthChecked(true)
    })
    return () => controller.abort()
  }, [])

  const loadRegistry = useCallback(async () => {
    const gen = ++registryGenRef.current
    setRefreshing(true)
    try {
      const [prefRes, instRes] = await Promise.all([api.getPreferences(), api.getInstances()])
      if (gen !== registryGenRef.current) return
      const orderedInstances = [...instRes.instances].sort(
        (a, b) => (a.product === 'hub' ? 0 : 1) - (b.product === 'hub' ? 0 : 1) || a.alias.localeCompare(b.alias),
      )
      setPreferences(prefRes.preferences)
      rememberPresentation(prefRes.preferences)
      setDeploymentMode(instRes.deployment_mode)
      setInstances(orderedInstances)
      setRegistrationHint(instRes.registration_cli_hint)
      setActiveAlias(prev => {
        if (prev && orderedInstances.some(i => i.alias === prev)) return prev
        return orderedInstances[0]?.alias ?? ''
      })
      setLastSuccessMs(Date.now())
      setStale(false)
    } catch {
      if (gen === registryGenRef.current) setStale(true)
    } finally {
      if (gen === registryGenRef.current) setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    if (!session) return
    void loadRegistry()
  }, [session, loadRegistry])

  const activeInstance = useMemo(
    () => instances.find(i => i.alias === activeAlias),
    [instances, activeAlias],
  )

  const navItems: NavItem[] = useMemo(() => {
    const isZh = uiLocale === 'zh-CN'
    const list: NavItem[] = [{ id: 'overview', label: t.navOverview, group: 'observability' }]
    if (activeInstance) {
      list.push({ id: 'telemetry', label: t.navTelemetry, group: 'observability' })
      // Outpost Live Proxy Flows ONLY in Outpost workspace (NEVER in Hub-Only or Hub workspace!)
      if (activeInstance.product === 'outpost') {
        list.push({
          id: 'live-flows',
          label: isZh ? '实时代理连接' : 'Live Connections',
          group: 'observability',
        })
      }
      if (activeInstance.product === 'hub') {
        list.push(
          { id: 'devices', label: t.navDevices, group: 'access' },
          { id: 'routing', label: t.navRouting, group: 'access' },
        )
      }
      list.push({ id: 'federation', label: t.navFederation, group: 'network' })
      if (activeInstance.product === 'outpost' || deploymentMode === 'combined' || activeInstance.product === 'hub') {
        list.push({
          id: 'endpoints',
          label:
            activeInstance.product === 'hub'
              ? isZh
                ? '授权节点目录'
                : 'Authorized Nodes'
              : isZh
                ? '本机代理端点'
                : 'Local Endpoints',
          group: 'network',
        })
      }
      list.push({ id: 'operations', label: t.navOperations, group: 'system' })
    }
    list.push({ id: 'settings', label: t.navSettings, group: 'system' })
    return list
  }, [activeInstance, deploymentMode, uiLocale, t])

  // Auto-exit Outpost-only live-flows tab if operator switches to a Hub instance
  useEffect(() => {
    if (activeTab === 'live-flows' && activeInstance && activeInstance.product !== 'outpost') {
      setActiveTab('overview')
    }
  }, [activeTab, activeInstance])

  const openExplainFromFlow = useCallback(
    (
      hubAlias: string,
      targetHost: string,
      sel: { final: 'PROXY' | 'DIRECT'; gfw: 'PROXY' | 'DIRECT'; cn: 'PROXY' | 'DIRECT' } = {
        final: 'PROXY',
        gfw: 'PROXY',
        cn: 'DIRECT',
      },
    ) => {
      setExplainDrawer({
        hubAlias,
        targetHost,
        finalSel: sel.final,
        gfwSel: sel.gfw,
        cnSel: sel.cn,
        loading: true,
        error: '',
        result: null,
      })
      void api
        .explainRule(hubAlias, {
          target: targetHost,
          group_selection: { final: sel.final, gfw: sel.gfw, cn: sel.cn },
        })
        .then(res => {
          setExplainDrawer(prev =>
            prev && prev.hubAlias === hubAlias && prev.targetHost === targetHost
              ? { ...prev, loading: false, result: res.data, error: '' }
              : prev,
          )
        })
        .catch(err => {
          setExplainDrawer(prev =>
            prev && prev.hubAlias === hubAlias && prev.targetHost === targetHost
              ? {
                  ...prev,
                  loading: false,
                  error: err instanceof ApiError ? `${err.code}: ${err.message}` : String(err),
                }
              : prev,
          )
        })
    },
    [],
  )

  // Single aggregated same-origin SSE connection per tab via Framework createSseLiveDataSource
  const sseSource = useMemo(() => {
    if (!session || !activeInstance || activeInstance.state !== 'online') return null
    const alias = activeInstance.alias
    return createSseLiveDataSource<SseLiveBundle, Record<string, unknown>>({
      url: `/api/v1/events/stream?alias=${encodeURIComponent(alias)}`,
      baseRetryMs: 1000,
      maxRetryMs: 15000,
      staleAfterMs: 35000,
      onUnauthorized: () => {
        overviewAbortRef.current?.abort()
        setCsrfToken('')
        setSession(null)
        setPendingOp(null)
      },
      applyEvent: (current, eventType, payload) => {
        if (eventType === 'snapshot' || eventType === 'delta') {
          const next = payload as unknown as SseLiveBundle
          return {
            ...next,
            sseAlerts: current?.sseAlerts ?? [],
            lastOperationEvent: current?.lastOperationEvent ?? null,
          }
        }
        if (eventType === 'health' && current) {
          return {
            ...current,
            health: String(payload.health ?? current.health),
            online: typeof payload.online === 'boolean' ? payload.online : current.online,
            observed_at: String(payload.observed_at ?? current.observed_at),
          }
        }
        if (eventType === 'alert' && current) {
          const alertEntry = {
            id: `sse-alert-${String(payload.observed_at ?? Date.now())}-${String(payload.title ?? '')}`,
            severity: (payload.severity === 'critical' || payload.severity === 'warning' ? payload.severity : 'info') as
              | 'info'
              | 'warning'
              | 'critical',
            title: String(payload.title ?? 'Alert'),
            observed_at: String(payload.observed_at ?? new Date().toISOString()),
          }
          const prev = current.sseAlerts ?? []
          const deduped = [alertEntry, ...prev.filter(a => a.title !== alertEntry.title)].slice(0, 20)
          return { ...current, sseAlerts: deduped }
        }
        if (eventType === 'operation_status' && current) {
          return {
            ...current,
            lastOperationEvent: {
              operation_id: typeof payload.operation_id === 'string' ? payload.operation_id : undefined,
              action: typeof payload.action === 'string' ? payload.action : undefined,
              state: typeof payload.state === 'string' ? payload.state : undefined,
              observed_at: typeof payload.observed_at === 'string' ? payload.observed_at : undefined,
            },
          }
        }
        return current
      },
    })
  }, [session?.session_id, activeInstance?.alias, activeInstance?.state])

  const sseSnap = useLiveDataSource(sseSource, Boolean(sseSource))

  // Merge live SSE payloads into overview state without triggering redundant HTTP fetches (P0-03).
  const lastSuccessMsRef = useRef(0)
  const sseStateRef = useRef(sseSnap.connectionState)
  sseStateRef.current = sseSnap.connectionState

  useEffect(() => {
    const bundle = sseSnap.data
    if (!bundle || bundle.alias !== activeAliasRef.current) return
    if (activeInstance && bundle.instance_id && bundle.instance_id !== activeInstance.instance_id) return
    if (bundle.status) setStatusData(bundle.status)
    if (bundle.certificates) setCertificates(bundle.certificates)
    if (bundle.pairs) setPairs(bundle.pairs)
    if (bundle.endpoints) setEndpoints(bundle.endpoints)
    if (bundle.observed_at) setObservedAt(bundle.observed_at)
    if (bundle.revision) setRevision(bundle.revision)
    if (bundle.online) {
      lastSuccessMsRef.current = Date.now()
      setLastSuccessMs(lastSuccessMsRef.current)
      setStale(false)
    }
  }, [sseSnap.data, activeInstance])

  useEffect(() => {
    if (sseSnap.data?.lastOperationEvent?.operation_id) {
      setRefreshTick(v => v + 1)
    }
  }, [sseSnap.data?.lastOperationEvent?.operation_id])

  useEffect(() => {
    if (!navItems.some(n => n.id === activeTab)) {
      setActiveTab('overview')
    }
  }, [navItems, activeTab])

  // Race-safe overview loader with AbortController + generation key + per-section truth
  const loadOverview = useCallback(
    async (clearExisting = false) => {
      if (!session || !activeInstance) return
      overviewAbortRef.current?.abort()
      const controller = new AbortController()
      overviewAbortRef.current = controller
      const gen = ++overviewGenRef.current
      const targetAlias = activeInstance.alias
      setRefreshing(true)

      if (clearExisting) {
        setStatusData(null)
        setSnapshotData(null)
        setCertificates(null)
        setPairs(null)
        setEndpoints(null)
        setAuditItems(null)
        setObservedAt('')
        setRevision('')
        setSectionHealth({
          status: 'loading',
          certificates: 'loading',
          pairs: 'loading',
          endpoints: 'loading',
          audit: 'loading',
        })
      }

      const staleGuard = () =>
        controller.signal.aborted || gen !== overviewGenRef.current || activeAliasRef.current !== targetAlias

      try {
        if (activeInstance.state === 'online') {
          const [stRes, certRes, prRes, epRes, audRes] = await Promise.allSettled([
            api.getStatus(targetAlias, controller.signal),
            api.getCertificates(targetAlias, controller.signal),
            api.getFederationPairs(targetAlias, controller.signal),
            api.getEndpoints(targetAlias, controller.signal),
            api.getAudit(targetAlias, controller.signal),
          ])
          if (staleGuard()) return

          if (stRes.status === 'fulfilled') {
            setStatusData(stRes.value.data)
            setSnapshotData(null)
            setObservedAt(stRes.value.observed_at)
            setRevision(stRes.value.revision)
          } else {
            setStatusData(null)
          }

          const certItems = certRes.status === 'fulfilled'
            ? ((certRes.value.data.certificates as Record<string, unknown>[]) ?? [])
            : null
          const pairItems = prRes.status === 'fulfilled' ? (prRes.value.data.items ?? []) : null
          const epItems = epRes.status === 'fulfilled' ? (epRes.value.data.items ?? []) : null
          const audList = audRes.status === 'fulfilled' ? (audRes.value.console_audit ?? []) : null

          setCertificates(certItems)
          setPairs(pairItems)
          setEndpoints(epItems)
          setAuditItems(audList)

          const nextHealth: OverviewSectionHealth = {
            status: stRes.status === 'fulfilled' ? 'healthy' : errorToSemanticStatus(stRes.reason),
            certificates:
              certRes.status === 'fulfilled'
                ? certItems && certItems.length === 0 ? 'empty' : 'healthy'
                : errorToSemanticStatus(certRes.reason),
            pairs:
              prRes.status === 'fulfilled'
                ? pairItems && pairItems.length === 0 ? 'empty' : 'healthy'
                : errorToSemanticStatus(prRes.reason),
            endpoints:
              epRes.status === 'fulfilled'
                ? epItems && epItems.length === 0 ? 'empty' : 'healthy'
                : errorToSemanticStatus(epRes.reason),
            audit:
              audRes.status === 'fulfilled'
                ? audList && audList.length === 0 ? 'empty' : 'healthy'
                : errorToSemanticStatus(audRes.reason),
          }
          setSectionHealth(nextHealth)

          if (stRes.status === 'fulfilled') {
            lastSuccessMsRef.current = Date.now()
            setLastSuccessMs(lastSuccessMsRef.current)
            setStale(false)
          } else {
            setStale(true)
          }
        } else if (activeInstance.state === 'online_v1_readonly') {
          const snap = await api.getSnapshot(targetAlias, controller.signal)
          if (staleGuard()) return
          const s = snap.snapshot
          setSnapshotData(s)
          setStatusData(null)
          setObservedAt(String(s.observed_at ?? ''))
          setRevision('')
          setCertificates((s.certificates as Record<string, unknown>[]) ?? [])
          setPairs((s.pairs as Record<string, unknown>[]) ?? [])
          setEndpoints((s.endpoints as Record<string, unknown>[]) ?? [])
          setAuditItems(null)
          setSectionHealth({
            status: 'partial',
            certificates: 'healthy',
            pairs: 'healthy',
            endpoints: 'healthy',
            audit: 'unsupported',
          })
          lastSuccessMsRef.current = Date.now()
          setLastSuccessMs(lastSuccessMsRef.current)
          setStale(false)
        } else {
          const st: SemanticStatus =
            activeInstance.state === 'permission_denied' || activeInstance.state === 'wrong_instance'
              ? 'permission-denied'
              : activeInstance.state === 'not_supported'
                ? 'unsupported'
                : 'unavailable'
          setStatusData(null)
          setSnapshotData(null)
          setCertificates(null)
          setPairs(null)
          setEndpoints(null)
          setAuditItems(null)
          setObservedAt(activeInstance.observed_at ?? '')
          setRevision('')
          setSectionHealth({
            status: st,
            certificates: st,
            pairs: st,
            endpoints: st,
            audit: st,
          })
          setStale(false)
        }
      } catch {
        if (!staleGuard()) {
          setStale(true)
          setSectionHealth(prev => ({ ...prev, status: 'unavailable' }))
        }
      } finally {
        if (!staleGuard()) setRefreshing(false)
      }
    },
    [session, activeInstance],
  )

  // P0-03 + P0-06 fix: NEVER include lastSuccessMs in effect dependencies (breaks self-exciting loop!),
  // scope by immutable instance_id, and skip periodic HTTP polling whenever SSE is live!
  const prevInstanceIdRef = useRef(activeInstance?.instance_id ?? '')
  useEffect(() => {
    if (!session || !activeInstance) return
    const switched = prevInstanceIdRef.current !== activeInstance.instance_id
    prevInstanceIdRef.current = activeInstance.instance_id
    void loadOverview(switched)
    const tick = () => {
      if (document.hidden) return
      // Healthy live SSE already pushes snapshots & deltas; zero redundant HTTP polling!
      if (sseStateRef.current === 'live' || sseStateRef.current === 'paused') return
      void loadOverview(false)
    }
    const interval = window.setInterval(tick, 30_000)
    const staleCheck = window.setInterval(() => {
      if (sseStateRef.current === 'paused') return
      if (lastSuccessMsRef.current > 0 && Date.now() - lastSuccessMsRef.current > 45_000) {
        setStale(true)
      }
    }, 5_000)
    return () => {
      window.clearInterval(interval)
      window.clearInterval(staleCheck)
      overviewAbortRef.current?.abort()
    }
  }, [session, activeInstance?.instance_id, loadOverview, refreshTick])

  const savePreferences = async (next: ConsolePreferences) => {
    const res = await api.putPreferences(next)
    setPreferences(res.preferences)
    rememberPresentation(res.preferences)
  }

  const handleLoginCode = async ({ code, rememberMe }: { code: string; rememberMe: boolean }) => {
    if (!code.trim() || loggingIn) return
    setLoggingIn(true)
    setLoginError('')
    try {
      const info = await api.login(code.trim(), rememberMe)
      setCsrfToken(info.csrf_token)
      setSession(info)
    } catch (err) {
      setLoginError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
    } finally {
      setLoggingIn(false)
    }
  }

  const handleLoginPassword = async ({
    username,
    password,
    rememberMe,
  }: {
    username: string
    password: string
    rememberMe: boolean
  }) => {
    if (!username.trim() || !password || loggingIn) return
    setLoggingIn(true)
    setLoginError('')
    try {
      const info = await api.loginPassword(username.trim(), password, rememberMe)
      setCsrfToken(info.csrf_token)
      setSession(info)
    } catch (err) {
      setLoginError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
    } finally {
      setLoggingIn(false)
    }
  }

  const themeStyle = resolvedTheme.css as CSSProperties
  const opJournal = statusData?.operation_journal as
    | { locked?: boolean; reason?: string; message?: string }
    | undefined
  const journalLocked = opJournal?.locked === true

  if (!authChecked) {
    return (
      <div className="login-screen" style={themeStyle}>
        <p role="status">{t.loading}</p>
      </div>
    )
  }

  if (!session) {
    const oidcErrorMsg = oidcCallbackCode
      ? oidcCallbackCode === 'oidc_access_denied'
        ? t.authOidcErrAccessDenied
        : oidcCallbackCode === 'oidc_invalid_state' || oidcCallbackCode === 'oidc_csrf_mismatch'
          ? t.authOidcErrState
          : `${t.authOidcErrGeneric} (${oidcCallbackCode})`
      : undefined
    return (
      <AuthLoginCard
        themeStyle={themeStyle}
        appearanceMode={resolvedTheme.mode}
        brand={
          <div className="brand">
            <span className="brand-mark" aria-hidden="true">
              <i />
              <i />
              <i />
              <i />
            </span>
            <span>{t.brand}</span>
          </div>
        }
        trustedOriginBadge={authProviders?.via_trusted_https ? t.authTrustedHttpsBadge : undefined}
        oidcError={oidcErrorMsg}
        passwordConfigured={Boolean(authProviders?.password_configured)}
        localCodeEnabled={authProviders?.local_code_enabled ?? true}
        defaultPersistentDays={authProviders?.default_persistent_days ?? 14}
        oidc={
          authProviders?.oidc
            ? {
                enabled: authProviders.oidc.enabled,
                configured: authProviders.oidc.configured,
                providerName: authProviders.oidc.provider_name,
                issuer: authProviders.oidc.issuer,
                clientId: authProviders.oidc.client_id,
                hasClientSecret: authProviders.oidc.has_client_secret,
                status: authProviders.oidc.status,
                protocol: authProviders.oidc.protocol,
                loginUrl: authProviders.oidc.login_url,
                callbackUrl: authProviders.oidc.callback_url,
                trustedPublicOrigin: authProviders.oidc.trusted_public_origin,
                breakGlassGuaranteed: authProviders.oidc.break_glass_guaranteed,
              }
            : {
                enabled: false,
                configured: false,
                providerName: 'Casdoor',
                status: 'reserved_not_configured',
                callbackUrl: '/api/v1/auth/oidc/callback',
                breakGlassGuaranteed: true,
              }
        }
        loading={loggingIn}
        error={loginError}
        labels={{
          title: t.loginTitle,
          subtitle: t.loginHint,
          passwordTab: t.authPasswordTab,
          codeTab: t.authCodeTab,
          usernameLabel: t.authUsernameLabel,
          usernamePlaceholder: t.authUsernamePlaceholder,
          passwordLabel: t.authPasswordLabel,
          codeLabel: t.loginCodeLabel,
          rememberMeLabel: t.authRememberLabel,
          rememberMeHint: t.authRememberHint,
          submitLabel: t.loginSubmit,
          submittingLabel: t.signingIn,
          noPasswordConfiguredHint: t.authBootstrapNote,
          oidcHeading: t.authOidcHeading,
          oidcReservedBadge: t.authOidcReservedBadge,
          oidcEnabledBadge: t.authOidcEnabledBadge,
          oidcActionLabel: `${t.authOidcActionLabel} (${authProviders?.oidc?.provider_name || 'Casdoor'})`,
          oidcReservedHint: t.authOidcReservedHint,
          oidcEnabledHint: t.authOidcEnabledHint,
          oidcCallbackLabel: t.authOidcCallbackLabel,
          oidcBreakGlassHint: t.authOidcBreakGlassHint,
        }}
        onSubmitPassword={handleLoginPassword}
        onSubmitCode={handleLoginCode}
        onStartOidc={
          authProviders?.oidc?.enabled
            ? () => {
                window.location.assign(authProviders.oidc.login_url || '/api/v1/auth/oidc/login')
              }
            : undefined
        }
      />
    )
  }

  return (
    <ToastProvider>
      <ShellLayout
        skin={activeSkin}
        themeStyle={themeStyle}
        appearanceMode={resolvedTheme.mode}
        density={preferences.density}
        effectiveMotion={motionState.effective}
        sidebarCollapsed={Boolean(preferences.sidebar_collapsed)}
        onSidebarCollapsedChange={collapsed => {
          void savePreferences({ ...preferences, sidebar_collapsed: collapsed })
        }}
        locale={uiLocale}
        deploymentMode={deploymentMode}
        instances={instances}
        activeAlias={activeAlias}
        activeInstance={activeInstance}
        activeTab={activeTab}
        navItems={navItems}
        stale={stale || sseSnap.connectionState === 'stale'}
        sseState={sseSnap.connectionState}
        sseCursor={sseSnap.cursor}
        onToggleSsePause={
          sseSource
            ? () => {
                if (sseSnap.connectionState === 'paused') sseSource.resume()
                else sseSource.pause()
              }
            : undefined
        }
        onReconnectSse={sseSource ? () => sseSource.reconnect() : undefined}
        journalLocked={journalLocked}
        journalLockReason={opJournal?.reason}
        canWrite={session.can_write}
        refreshing={refreshing}
        t={t}
        onSelectInstance={alias => {
          overviewAbortRef.current?.abort()
          setActiveAlias(alias)
          setRefreshTick(v => v + 1)
        }}
        onSelectTab={setActiveTab}
        onQuickLocale={loc => void savePreferences({ ...preferences, locale: loc })}
        onInspectOutpostFlows={alias => setInspectFlowsAlias(alias)}
        onRefresh={() => {
          void loadRegistry()
          setRefreshTick(v => v + 1)
        }}
        onSignOut={handleSignOut}
      >
        {instances.length === 0 && activeTab !== 'settings' ? (
          <section className="panel empty-state" data-testid="empty-instances-panel">
            <h1>{t.emptyInstancesTitle}</h1>
            <p>{t.emptyInstancesBody}</p>
            <pre className="code-block">{registrationHint}</pre>
          </section>
        ) : (
          <>
            {activeTab === 'overview' && (
              <OverviewView
                key={activeInstance?.instance_id ?? 'empty'}
                instance={activeInstance}
                allInstances={instances}
                onSelectInstance={alias => {
                  setActiveAlias(alias)
                  setRefreshTick(v => v + 1)
                }}
                deploymentMode={deploymentMode}
                statusData={statusData}
                snapshotData={snapshotData}
                telemetrySnapshot={sseSnap.data?.telemetry ?? null}
                sseState={sseSnap.connectionState}
                sseAlerts={sseSnap.data?.sseAlerts ?? []}
                certificates={certificates}
                pairs={pairs}
                endpoints={endpoints}
                auditItems={auditItems}
                sectionHealth={sectionHealth}
                observedAt={observedAt}
                revision={revision}
                skin={activeSkin}
                appearance={effectiveAppearance}
                effectiveMotion={motionState.effective}
                locale={uiLocale}
                timeZone={preferences.time_zone}
                widgetOrder={preferences.widget_order}
                hiddenWidgets={preferences.hidden_widgets}
                t={t}
                onNavigate={setActiveTab}
                onInspectOutpostFlows={alias => setInspectFlowsAlias(alias)}
                onUpdateWidgets={(order, hidden) =>
                  void savePreferences({ ...preferences, widget_order: order, hidden_widgets: hidden })
                }
              />
            )}

            {activeTab === 'live-flows' && activeInstance?.product === 'outpost' && (
              <LiveFlowsView
                key={activeInstance.instance_id}
                instance={activeInstance}
                allInstances={instances}
                telemetrySnapshot={sseSnap.data?.telemetry ?? null}
                preferences={preferences}
                effectiveMotion={motionState.effective}
                locale={uiLocale}
                onSavePreferences={session.can_write ? savePreferences : undefined}
                canWrite={session.can_write && !journalLocked}
                refreshTick={refreshTick}
                t={t}
                onExplainInHub={(hubAlias, targetHost) => openExplainFromFlow(hubAlias, targetHost)}
              />
            )}

            {activeTab === 'telemetry' && activeInstance && (
              <TelemetryView
                key={activeInstance.instance_id}
                instance={activeInstance}
                allInstances={instances}
                deploymentMode={deploymentMode}
                skin={activeSkin}
                preferences={preferences}
                effectiveMotion={motionState.effective}
                onSavePreferences={session.can_write ? savePreferences : undefined}
                liveSnapshot={sseSnap.data?.telemetry ?? null}
                liveEvents={sseSnap.data?.telemetry_events ?? null}
                liveError={sseSnap.data?.telemetry_error ?? null}
                sseState={sseSnap.connectionState}
                refreshTick={refreshTick}
                locale={uiLocale}
                t={t}
              />
            )}

            {activeTab === 'federation' && activeInstance && (
              <FederationView
                key={activeInstance.instance_id}
                instance={activeInstance}
                allInstances={instances}
                telemetrySnapshot={sseSnap.data?.telemetry ?? null}
                canWrite={session.can_write && !journalLocked}
                effectiveMotion={motionState.effective}
                refreshTick={refreshTick}
                t={t}
                onPlan={setPendingOp}
                onInspectOutpostFlows={alias => setInspectFlowsAlias(alias)}
              />
            )}

            {activeTab === 'devices' && activeInstance?.product === 'hub' && (
              <DevicesSubscriptionsView
                key={activeInstance.instance_id}
                instance={activeInstance}
                canWrite={session.can_write && !journalLocked}
                refreshTick={refreshTick}
                t={t}
                onPlan={setPendingOp}
              />
            )}

            {activeTab === 'routing' && activeInstance?.product === 'hub' && (
              <RoutingView
                key={activeInstance.instance_id}
                instance={activeInstance}
                allInstances={instances}
                telemetrySnapshot={sseSnap.data?.telemetry ?? null}
                preferences={preferences}
                effectiveMotion={motionState.effective}
                locale={uiLocale}
                onSavePreferences={session.can_write ? savePreferences : undefined}
                canWrite={session.can_write && !journalLocked}
                refreshTick={refreshTick}
                t={t}
                onPlan={setPendingOp}
              />
            )}

            {activeTab === 'endpoints' && activeInstance && (
              <EndpointsView
                key={activeInstance.instance_id}
                instance={activeInstance}
                canWrite={session.can_write && !journalLocked}
                refreshTick={refreshTick}
                t={t}
                onPlan={setPendingOp}
                onInspectOutpostFlows={alias => setInspectFlowsAlias(alias)}
              />
            )}

            {activeTab === 'operations' && activeInstance && (
              <OperationsView
                key={activeInstance.instance_id}
                instance={activeInstance}
                canWrite={session.can_write && !journalLocked}
                refreshTick={refreshTick}
                t={t}
                onPlan={setPendingOp}
              />
            )}

            {activeTab === 'settings' && (
              <SettingsView
                locale={uiLocale}
                preferences={preferences}
                preset={effectiveAppearance}
                activeSkin={activeSkin}
                previewSkin={previewSkin}
                session={session}
                instances={instances}
                activeInstance={activeInstance}
                canWrite={session.can_write && !journalLocked}
                refreshTick={refreshTick}
                t={t}
                onPlan={setPendingOp}
                onSavePreferences={savePreferences}
                onPreviewTheme={setPreviewTheme}
                onPreviewSkin={setPreviewSkin}
                onSignOut={handleSignOut}
              />
            )}
          </>
        )}

        <OperationModal
          request={pendingOp}
          t={t}
          onClose={() => setPendingOp(null)}
          onCommitted={() => {
            void loadRegistry()
            setRefreshTick(v => v + 1)
          }}
          onRefreshState={() => {
            void loadRegistry()
            setRefreshTick(v => v + 1)
          }}
        />

        {/* Expandable Outpost Live Flows Quick Drawer (accessible from Overview / Federation / Endpoints Outpost cards) */}
        <Drawer
          open={Boolean(inspectFlowsAlias)}
          size="lg"
          title={inspectFlowsAlias ? `${t.liveFlowsTitle} · ${inspectFlowsAlias}` : t.liveFlowsTitle}
          onClose={() => setInspectFlowsAlias(null)}
          closeLabel={t.close}
        >
          {(() => {
            const targetOutpost = instances.find(i => i.alias === inspectFlowsAlias && i.product === 'outpost')
            if (!targetOutpost) return null
            return (
              <LiveFlowsView
                key={`drawer-${targetOutpost.instance_id}`}
                instance={targetOutpost}
                allInstances={instances}
                canWrite={session.can_write && !journalLocked}
                refreshTick={refreshTick}
                compactDrawer={true}
                t={t}
                onExplainInHub={(hubAlias, targetHost) => openExplainFromFlow(hubAlias, targetHost)}
              />
            )
          })()}
        </Drawer>

        {/* Combined-mode Hub Policy Explain Verification Drawer triggered from Outpost Live Flows */}
        <Drawer
          open={Boolean(explainDrawer)}
          size="lg"
          title={
            explainDrawer
              ? `${t.liveFlowsExplainDrawerTitle} · ${explainDrawer.targetHost}`
              : t.liveFlowsExplainDrawerTitle
          }
          onClose={() => setExplainDrawer(null)}
          closeLabel={t.close}
        >
          {explainDrawer && (
            <div className="live-flows-drawer-body" data-testid="hub-explain-drawer">
              <p className="muted-text">
                {t.liveFlowsExplainRunHint} <code>{explainDrawer.hubAlias}</code> →{' '}
                <code>{explainDrawer.targetHost}</code>
              </p>
              <div className="routing-sim-bar">
                <div className="inline-actions">
                  <div className="btn-group" role="group">
                    <span className="muted-text" style={{ alignSelf: 'center', marginRight: 4 }}>{t.routingSimFinal}:</span>
                    {(['PROXY', 'DIRECT'] as const).map(v => (
                      <button
                        key={v}
                        type="button"
                        className={`btn small ${explainDrawer.finalSel === v ? 'primary' : 'ghost'}`}
                        onClick={() =>
                          openExplainFromFlow(explainDrawer.hubAlias, explainDrawer.targetHost, {
                            final: v,
                            gfw: explainDrawer.gfwSel,
                            cn: explainDrawer.cnSel,
                          })
                        }
                      >
                        {v}
                      </button>
                    ))}
                  </div>
                  <div className="btn-group" role="group">
                    <span className="muted-text" style={{ alignSelf: 'center', marginRight: 4 }}>{t.routingSimGfw}:</span>
                    {(['PROXY', 'DIRECT'] as const).map(v => (
                      <button
                        key={v}
                        type="button"
                        className={`btn small ${explainDrawer.gfwSel === v ? 'primary' : 'ghost'}`}
                        onClick={() =>
                          openExplainFromFlow(explainDrawer.hubAlias, explainDrawer.targetHost, {
                            final: explainDrawer.finalSel,
                            gfw: v,
                            cn: explainDrawer.cnSel,
                          })
                        }
                      >
                        {v}
                      </button>
                    ))}
                  </div>
                  <div className="btn-group" role="group">
                    <span className="muted-text" style={{ alignSelf: 'center', marginRight: 4 }}>{t.routingSimCn}:</span>
                    {(['DIRECT', 'PROXY'] as const).map(v => (
                      <button
                        key={v}
                        type="button"
                        className={`btn small ${explainDrawer.cnSel === v ? 'primary' : 'ghost'}`}
                        onClick={() =>
                          openExplainFromFlow(explainDrawer.hubAlias, explainDrawer.targetHost, {
                            final: explainDrawer.finalSel,
                            gfw: explainDrawer.gfwSel,
                            cn: v,
                          })
                        }
                      >
                        {v}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              {explainDrawer.loading && <p role="status">{t.loading}</p>}
              {explainDrawer.error && (
                <div className="alert-box danger" role="alert">
                  {explainDrawer.error}
                </div>
              )}
              {explainDrawer.result && (() => {
                const trace = explainDrawer.result.trace as Record<string, unknown> | undefined
                const rawSteps = Array.isArray(trace?.steps) ? (trace.steps as Array<Record<string, unknown>>) : []
                const rawEdges = Array.isArray(trace?.edges) ? (trace.edges as Array<Record<string, unknown>>) : []
                const rawTerm = trace?.terminal as Record<string, unknown> | undefined
                const steps: DecisionFlowStep[] = rawSteps.map((s, idx) => ({
                  id: String(s.step_id ?? `step-${idx + 1}`),
                  order: typeof s.order === 'number' ? s.order : idx + 1,
                  stage: String(s.stage ?? 'rule'),
                  kind: String(s.kind ?? 'rule'),
                  label: String(s.label ?? s.step_id ?? 'step'),
                  status: (String(s.status ?? 'unknown') as DecisionStepStatus),
                  outcome: typeof s.target_action === 'string' ? s.target_action : undefined,
                  reasonCode: typeof s.reason_code === 'string' ? s.reason_code : undefined,
                }))
                const edges: DecisionFlowEdge[] = rawEdges.map((e, idx) => ({
                  id: String(e.edge_id ?? `edge-${idx}`),
                  from: String(e.from_step ?? ''),
                  to: String(e.to_step ?? ''),
                  branch: (e.branch as DecisionFlowEdge['branch']) ?? 'next',
                  active: Boolean(e.active),
                }))
                const terminal: DecisionFlowTerminal = {
                  outcome: typeof rawTerm?.outcome === 'string' ? rawTerm.outcome : String(explainDrawer.result.decision ?? ''),
                  label: t.explainMatchChain,
                  completeness: rawTerm?.completeness === 'partial' ? 'partial' : 'complete',
                  detail: typeof rawTerm?.rule === 'string' ? rawTerm.rule : String(explainDrawer.result.rule ?? ''),
                }
                return (
                  <DecisionFlow
                    title={`${explainDrawer.hubAlias} · ${explainDrawer.targetHost}`}
                    mode="trace"
                    modeLabel={t.routingFlowModeTrace}
                    steps={steps}
                    edges={edges}
                    terminal={terminal}
                    statusLabels={{
                      evaluated: t.stepStatusEvaluated,
                      matched: t.stepStatusMatched,
                      not_matched: t.stepStatusNotMatched,
                      skipped: t.stepStatusSkipped,
                      disabled: t.stepStatusDisabled,
                      not_evaluated: t.stepStatusNotEvaluated,
                      unknown: t.stepStatusUnknown,
                      partial: t.stepStatusPartial,
                    }}
                    listToggleLabel={t.routingFlowListToggle}
                    diagramToggleLabel={t.routingFlowDiagramToggle}
                    inspectorTitle={t.routingFlowInspectorTitle}
                  />
                )
              })()}
            </div>
          )}
        </Drawer>
      </ShellLayout>
    </ToastProvider>
  )
}
