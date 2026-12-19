import { useCallback, useEffect, useMemo, useState, type CSSProperties, type FormEvent } from 'react'
import { useLocaleMessages, usePreferredLocale } from '@dashboard-collections/framework/i18n-react'
import { useResolvedTheme } from '@dashboard-collections/framework/theme-react'
import type { StudioSelection } from '@dashboard-collections/framework/settings'
import {
  api,
  ApiError,
  setCsrfToken,
  setUnauthorizedHandler,
  type ConsolePreferences,
  type InstanceSummary,
  type SessionInfo,
  type SkinManifest,
} from '../api/client.ts'
import { OperationModal, type PendingOperationRequest } from '../components/OperationModal.tsx'
import { ShellLayout, type NavItem, type NavTab } from '../components/ShellLayout.tsx'
import { DevicesSubscriptionsView } from '../features/DevicesSubscriptionsView.tsx'
import { EndpointsView } from '../features/EndpointsView.tsx'
import { FederationView } from '../features/FederationView.tsx'
import { OperationsView } from '../features/OperationsView.tsx'
import { OverviewView } from '../features/OverviewView.tsx'
import { RoutingView } from '../features/RoutingView.tsx'
import { SettingsView } from '../features/SettingsView.tsx'
import { consoleMessages } from '../i18n/messages.ts'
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
  skin: 'classic',
  theme_id: 'graphite',
  theme_version: 1,
  mode: 'dark',
  density: 'comfortable',
  reduced_motion: false,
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

export function App() {
  const [early] = useState(earlyPresentation)
  const [session, setSession] = useState<SessionInfo | null>(null)
  const [authChecked, setAuthChecked] = useState(false)
  const [loginCode, setLoginCode] = useState('')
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

  // Live overview telemetry state
  const [statusData, setStatusData] = useState<Record<string, unknown> | null>(null)
  const [snapshotData, setSnapshotData] = useState<Record<string, unknown> | null>(null)
  const [certificates, setCertificates] = useState<Record<string, unknown>[]>([])
  const [pairs, setPairs] = useState<Record<string, unknown>[]>([])
  const [endpoints, setEndpoints] = useState<Record<string, unknown>[]>([])
  const [auditItems, setAuditItems] = useState<Record<string, unknown>[]>([])
  const [observedAt, setObservedAt] = useState('')
  const [revision, setRevision] = useState('')
  const [lastSuccessMs, setLastSuccessMs] = useState<number>(0)
  const [stale, setStale] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshTick, setRefreshTick] = useState(0)

  const [pendingOp, setPendingOp] = useState<PendingOperationRequest | null>(null)

  const resolvedLocale = usePreferredLocale(session ? preferences.locale : early.locale)
  const uiLocale: 'zh-CN' | 'en' = resolvedLocale === 'zh-CN' ? 'zh-CN' : 'en'
  const { messages: t } = useLocaleMessages(consoleMessages, uiLocale)

  useEffect(() => {
    applyDocumentLocale(uiLocale)
  }, [uiLocale])

  const baseAppearance = useMemo(
    () => (session ? preferencesToAppearance(preferences) : early.preset),
    [session, preferences, early.preset],
  )
  const effectiveAppearance = previewTheme?.preset ?? baseAppearance
  const resolvedTheme = useResolvedTheme(effectiveAppearance, previewTheme?.pack ? [previewTheme.pack] : [])
  const activeSkin = useMemo(
    () => previewSkin ?? resolveSkin(session ? preferences.skin : early.skin, preferences.custom_skins),
    [previewSkin, session, preferences.skin, preferences.custom_skins, early.skin],
  )

  const handleSignOut = useCallback(() => {
    void api.logout().catch(() => undefined)
    setCsrfToken('')
    setSession(null)
    setInstances([])
    setActiveAlias('')
    setStatusData(null)
    setSnapshotData(null)
    setPendingOp(null)
    setPreviewTheme(undefined)
    setPreviewSkin(null)
  }, [])

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setSession(null)
      setPendingOp(null)
    })
  }, [])

  // Bootstrap session on mount
  useEffect(() => {
    const controller = new AbortController()
    void api
      .getSession(controller.signal)
      .then(info => {
        if (controller.signal.aborted) return
        if (info.authenticated && info.csrf_token) {
          setCsrfToken(info.csrf_token)
          setSession(info)
        } else {
          setSession(null)
        }
        setAuthChecked(true)
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setSession(null)
          setAuthChecked(true)
        }
      })
    return () => controller.abort()
  }, [])

  // Load preferences & instances after authentication
  const loadRegistry = useCallback(async () => {
    setRefreshing(true)
    try {
      const [prefRes, instRes] = await Promise.all([api.getPreferences(), api.getInstances()])
      setPreferences(prefRes.preferences)
      rememberPresentation(prefRes.preferences)
      setDeploymentMode(instRes.deployment_mode)
      setInstances(instRes.instances)
      setRegistrationHint(instRes.registration_cli_hint)
      setActiveAlias(prev => {
        if (prev && instRes.instances.some(i => i.alias === prev)) return prev
        return instRes.instances[0]?.alias ?? ''
      })
      setLastSuccessMs(Date.now())
      setStale(false)
    } catch {
      setStale(true)
    } finally {
      setRefreshing(false)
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

  // Compute capability-gated navigation based on active instance role & deployment mode
  const navItems: NavItem[] = useMemo(() => {
    const list: NavItem[] = [{ id: 'overview', label: t.navOverview, group: 'core' }]
    if (activeInstance) {
      list.push({ id: 'federation', label: t.navFederation, group: 'core' })
      if (activeInstance.product === 'hub') {
        list.push(
          { id: 'devices', label: t.navDevices, group: 'hub' },
          { id: 'routing', label: t.navRouting, group: 'hub' },
        )
      }
      if (activeInstance.product === 'outpost' || deploymentMode === 'combined') {
        list.push({ id: 'endpoints', label: t.navEndpoints, group: 'outpost' })
      }
      list.push({ id: 'operations', label: t.navOperations, group: 'core' })
    }
    list.push({ id: 'settings', label: t.navSettings, group: 'system' })
    return list
  }, [activeInstance, deploymentMode, t])

  // Ensure activeTab stays valid when switching between Hub and Outpost instances
  useEffect(() => {
    if (!navItems.some(n => n.id === activeTab)) {
      setActiveTab('overview')
    }
  }, [navItems, activeTab])

  // Poll active instance overview telemetry independently every 15s (60s when backgrounded)
  const loadOverview = useCallback(async () => {
    if (!session || !activeInstance) return
    setRefreshing(true)
    try {
      if (activeInstance.state === 'online') {
        const [st, cert, pr, ep, aud] = await Promise.all([
          api.getStatus(activeInstance.alias),
          api.getCertificates(activeInstance.alias).catch(() => null),
          api.getFederationPairs(activeInstance.alias).catch(() => null),
          api.getEndpoints(activeInstance.alias).catch(() => null),
          api.getAudit(activeInstance.alias).catch(() => null),
        ])
        setStatusData(st.data)
        setSnapshotData(null)
        setObservedAt(st.observed_at)
        setRevision(st.revision)
        setCertificates((cert?.data.certificates as Record<string, unknown>[]) ?? [])
        setPairs(pr?.data.items ?? [])
        setEndpoints(ep?.data.items ?? [])
        setAuditItems(aud?.console_audit ?? [])
        setLastSuccessMs(Date.now())
        setStale(false)
      } else if (activeInstance.state === 'online_v1_readonly') {
        const snap = await api.getSnapshot(activeInstance.alias)
        const s = snap.snapshot
        setSnapshotData(s)
        setStatusData(null)
        setObservedAt(String(s.observed_at ?? ''))
        setRevision('')
        setCertificates((s.certificates as Record<string, unknown>[]) ?? [])
        setPairs((s.pairs as Record<string, unknown>[]) ?? [])
        setEndpoints((s.endpoints as Record<string, unknown>[]) ?? [])
        setAuditItems([])
        setLastSuccessMs(Date.now())
        setStale(false)
      } else {
        setStatusData(null)
        setSnapshotData(null)
        setCertificates([])
        setPairs([])
        setEndpoints([])
      }
    } catch {
      setStale(true)
    } finally {
      setRefreshing(false)
    }
  }, [session, activeInstance])

  useEffect(() => {
    if (!session || !activeInstance) return
    void loadOverview()
    const tick = () => {
      if (document.hidden) return
      void loadOverview()
    }
    const interval = window.setInterval(tick, 15_000)
    const staleCheck = window.setInterval(() => {
      if (lastSuccessMs > 0 && Date.now() - lastSuccessMs > 45_000) {
        setStale(true)
      }
    }, 5_000)
    return () => {
      window.clearInterval(interval)
      window.clearInterval(staleCheck)
    }
  }, [session, activeInstance, loadOverview, lastSuccessMs, refreshTick])

  const savePreferences = async (next: ConsolePreferences) => {
    const res = await api.putPreferences(next)
    setPreferences(res.preferences)
    rememberPresentation(res.preferences)
  }

  const handleLogin = async (e: FormEvent) => {
    e.preventDefault()
    if (!loginCode.trim() || loggingIn) return
    setLoggingIn(true)
    setLoginError('')
    try {
      const info = await api.login(loginCode.trim())
      setCsrfToken(info.csrf_token)
      setSession(info)
      setLoginCode('')
    } catch (err) {
      setLoginError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
    } finally {
      setLoggingIn(false)
    }
  }

  const themeStyle = resolvedTheme.css as CSSProperties

  if (!authChecked) {
    return (
      <div className="login-screen" style={themeStyle}>
        <p role="status">{t.loading}</p>
      </div>
    )
  }

  if (!session) {
    return (
      <div className="login-screen" style={themeStyle} data-appearance-mode={resolvedTheme.mode}>
        <main className="login-card">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true">
              <i />
              <i />
              <i />
              <i />
            </span>
            <span>{t.brand}</span>
          </div>
          <h1>{t.loginTitle}</h1>
          <p className="muted-text">{t.loginHint}</p>
          {loginError && (
            <div className="alert-box danger" role="alert" data-testid="login-error">
              {loginError}
            </div>
          )}
          <form onSubmit={e => void handleLogin(e)} className="stack-form">
            <label>
              <span>{t.loginCodeLabel}</span>
              <input
                type="password"
                autoComplete="one-time-code"
                value={loginCode}
                onChange={e => setLoginCode(e.target.value)}
                data-testid="login-code-input"
              />
            </label>
            <button type="submit" className="btn primary" disabled={loggingIn} data-testid="login-submit-btn">
              {loggingIn ? t.signingIn : t.loginSubmit}
            </button>
          </form>
        </main>
      </div>
    )
  }

  return (
    <ShellLayout
      skin={activeSkin}
      themeStyle={themeStyle}
      appearanceMode={resolvedTheme.mode}
      density={preferences.density}
      reducedMotion={preferences.reduced_motion}
      locale={uiLocale}
      deploymentMode={deploymentMode}
      instances={instances}
      activeAlias={activeAlias}
      activeInstance={activeInstance}
      activeTab={activeTab}
      navItems={navItems}
      stale={stale}
      canWrite={session.can_write}
      refreshing={refreshing}
      t={t}
      onSelectInstance={alias => {
        setActiveAlias(alias)
        setRefreshTick(v => v + 1)
      }}
      onSelectTab={setActiveTab}
      onQuickLocale={loc => void savePreferences({ ...preferences, locale: loc })}
      onQuickSkin={skinId => {
        setPreviewSkin(null)
        void savePreferences({ ...preferences, skin: skinId })
      }}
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
              instance={activeInstance}
              statusData={statusData}
              snapshotData={snapshotData}
              certificates={certificates}
              pairs={pairs}
              endpoints={endpoints}
              auditItems={auditItems}
              observedAt={observedAt}
              revision={revision}
              skin={activeSkin}
              appearance={effectiveAppearance}
              locale={uiLocale}
              timeZone={preferences.time_zone}
              widgetOrder={preferences.widget_order}
              hiddenWidgets={preferences.hidden_widgets}
              t={t}
              onUpdateWidgets={(order, hidden) =>
                void savePreferences({ ...preferences, widget_order: order, hidden_widgets: hidden })
              }
            />
          )}

          {activeTab === 'federation' && activeInstance && (
            <FederationView
              instance={activeInstance}
              canWrite={session.can_write}
              refreshTick={refreshTick}
              t={t}
              onPlan={setPendingOp}
            />
          )}

          {activeTab === 'devices' && activeInstance?.product === 'hub' && (
            <DevicesSubscriptionsView
              instance={activeInstance}
              canWrite={session.can_write}
              refreshTick={refreshTick}
              t={t}
              onPlan={setPendingOp}
            />
          )}

          {activeTab === 'routing' && activeInstance?.product === 'hub' && (
            <RoutingView
              instance={activeInstance}
              canWrite={session.can_write}
              refreshTick={refreshTick}
              t={t}
              onPlan={setPendingOp}
            />
          )}

          {activeTab === 'endpoints' && activeInstance && (
            <EndpointsView
              instance={activeInstance}
              canWrite={session.can_write}
              refreshTick={refreshTick}
              t={t}
              onPlan={setPendingOp}
            />
          )}

          {activeTab === 'operations' && activeInstance && (
            <OperationsView
              instance={activeInstance}
              canWrite={session.can_write}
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
              t={t}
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
    </ShellLayout>
  )
}
