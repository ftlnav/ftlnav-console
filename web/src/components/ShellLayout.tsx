import {
  Activity,
  Compass,
  Globe,
  Layers,
  LogOut,
  Menu,
  Network,
  RefreshCw,
  Server,
  Settings,
  Shield,
  Users,
  X,
} from 'lucide-react'
import { useState, type CSSProperties, type ReactNode } from 'react'
import type { InstanceSummary, SkinManifest } from '../api/client.ts'
import type { ConsoleMessages } from '../i18n/messages.ts'
import { BUILTIN_SKINS } from '../skins/registry.ts'

export type NavTab =
  | 'overview'
  | 'federation'
  | 'devices'
  | 'routing'
  | 'endpoints'
  | 'operations'
  | 'settings'

export interface NavItem {
  id: NavTab
  label: string
  group: 'core' | 'hub' | 'outpost' | 'system'
}

interface Props {
  skin: SkinManifest
  themeStyle: CSSProperties
  appearanceMode: string
  density: string
  reducedMotion: boolean
  locale: 'zh-CN' | 'en'
  deploymentMode: 'hub_only' | 'outpost_only' | 'combined' | 'empty'
  instances: InstanceSummary[]
  activeAlias: string
  activeInstance?: InstanceSummary
  activeTab: NavTab
  navItems: NavItem[]
  stale: boolean
  canWrite: boolean
  refreshing: boolean
  t: ConsoleMessages
  onSelectInstance: (alias: string) => void
  onSelectTab: (tab: NavTab) => void
  onQuickLocale: (locale: 'zh-CN' | 'en') => void
  onQuickSkin: (skinId: string) => void
  onRefresh: () => void
  onSignOut: () => void
  children: ReactNode
}

function tabIcon(id: NavTab) {
  switch (id) {
    case 'overview':
      return <Activity size={16} aria-hidden="true" />
    case 'federation':
      return <Network size={16} aria-hidden="true" />
    case 'devices':
      return <Users size={16} aria-hidden="true" />
    case 'routing':
      return <Compass size={16} aria-hidden="true" />
    case 'endpoints':
      return <Server size={16} aria-hidden="true" />
    case 'operations':
      return <Shield size={16} aria-hidden="true" />
    case 'settings':
      return <Settings size={16} aria-hidden="true" />
  }
}

export function stateBadgeLabel(state: InstanceSummary['state'] | undefined, t: ConsoleMessages) {
  switch (state) {
    case 'online':
      return t.stateOnline
    case 'online_v1_readonly':
      return t.stateV1ReadOnly
    case 'stopped':
      return t.stateStopped
    case 'not_supported':
      return t.stateNotSupported
    case 'wrong_instance':
      return t.stateWrongInstance
    case 'permission_denied':
      return t.statePermissionDenied
    default:
      return t.stateUnreachable
  }
}

export function ShellLayout({
  skin,
  themeStyle,
  appearanceMode,
  density,
  reducedMotion,
  locale,
  deploymentMode,
  instances,
  activeAlias,
  activeInstance,
  activeTab,
  navItems,
  stale,
  canWrite,
  refreshing,
  t,
  onSelectInstance,
  onSelectTab,
  onQuickLocale,
  onQuickSkin,
  onRefresh,
  onSignOut,
  children,
}: Props) {
  const [drawerOpen, setDrawerOpen] = useState(false)

  const deploymentLabel =
    deploymentMode === 'hub_only'
      ? t.modeHubOnly
      : deploymentMode === 'outpost_only'
        ? t.modeOutpostOnly
        : deploymentMode === 'combined'
          ? t.modeCombined
          : t.modeEmpty

  const controls = (
    <div className="shell-controls">
      {instances.length > 0 && (
        <label className="compact-select">
          <span className="sr-only">{t.instanceSelector}</span>
          <select
            aria-label={t.instanceSelector}
            data-testid="instance-switcher"
            value={activeAlias}
            onChange={e => onSelectInstance(e.target.value)}
          >
            {instances.map(inst => (
              <option key={inst.alias} value={inst.alias}>
                {inst.alias} ({inst.product})
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="compact-select">
        <span className="sr-only">{t.settingsSkinSection}</span>
        <select
          aria-label={t.settingsSkinSection}
          data-testid="skin-switcher"
          value={skin.id}
          onChange={e => onQuickSkin(e.target.value)}
        >
          {BUILTIN_SKINS.map(item => (
            <option key={item.id} value={item.id}>
              {locale === 'zh-CN' ? item.localizedName['zh-CN'] : item.localizedName.en}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="btn ghost"
        data-testid="locale-toggle"
        aria-label={t.languageLabel}
        onClick={() => onQuickLocale(locale === 'zh-CN' ? 'en' : 'zh-CN')}
      >
        <Globe size={15} aria-hidden="true" /> {locale === 'zh-CN' ? 'EN' : '中文'}
      </button>
      <button
        type="button"
        className="btn ghost"
        aria-label={t.refresh}
        onClick={onRefresh}
        disabled={refreshing}
      >
        <RefreshCw size={15} className={refreshing ? 'spin' : ''} aria-hidden="true" />
      </button>
      <button type="button" className="btn ghost" aria-label={t.signOut} onClick={onSignOut}>
        <LogOut size={15} aria-hidden="true" />
      </button>
    </div>
  )

  const statusBanners = (
    <>
      {stale && (
        <div className="banner warn" role="status" data-testid="stale-banner">
          {t.staleBanner}
        </div>
      )}
      {activeInstance?.state === 'online_v1_readonly' && (
        <div className="banner info" role="status" data-testid="v1-readonly-banner">
          {t.v1ReadOnlyBanner}
        </div>
      )}
      {!canWrite && (
        <div className="banner info" role="status">
          {t.readOnlySessionBanner}
        </div>
      )}
    </>
  )

  return (
    <div
      className="console-app"
      style={themeStyle}
      data-skin={skin.id}
      data-shell={skin.shell}
      data-card-style={skin.cardStyle}
      data-density={density}
      data-appearance-mode={appearanceMode}
      data-motion={reducedMotion ? 'reduced' : 'normal'}
    >
      {skin.shell === 'topbar' && (
        <>
          <header className="topbar" data-testid="shell-topbar">
            <div className="brand">
              <span className="brand-mark" aria-hidden="true">
                <i />
                <i />
                <i />
                <i />
              </span>
              <span>{t.brand}</span>
              <span className="pill subtle">{deploymentLabel}</span>
            </div>
            <nav className="primary-tabs" aria-label={t.navPrimaryAria}>
              {navItems.map(item => (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`nav-${item.id}`}
                  aria-current={activeTab === item.id ? 'page' : undefined}
                  onClick={() => onSelectTab(item.id)}
                >
                  {tabIcon(item.id)}
                  <span>{item.label}</span>
                </button>
              ))}
            </nav>
            <div className="spacer" />
            {controls}
          </header>
          <main className="main-workspace">
            {statusBanners}
            {children}
          </main>
        </>
      )}

      {skin.shell === 'sidebar' && (
        <div className="command-deck-layout" data-testid="shell-command-deck">
          <aside className={`deck-sidebar ${drawerOpen ? 'open' : ''}`} aria-label={t.navCommandDeckAria}>
            <div className="deck-brand">
              <Layers size={18} aria-hidden="true" />
              <div>
                <strong>{t.brand}</strong>
                <small>{deploymentLabel}</small>
              </div>
              <button
                type="button"
                className="icon-btn mobile-only"
                aria-label={t.close}
                onClick={() => setDrawerOpen(false)}
              >
                <X size={16} />
              </button>
            </div>
            {activeInstance && (
              <div className="deck-telemetry-strip">
                <span className="pill">{activeInstance.product.toUpperCase()}</span>
                <span className={`pill state-${activeInstance.state}`}>
                  {stateBadgeLabel(activeInstance.state, t)}
                </span>
              </div>
            )}
            <nav className="deck-nav">
              {navItems.map(item => (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`nav-${item.id}`}
                  aria-current={activeTab === item.id ? 'page' : undefined}
                  onClick={() => {
                    onSelectTab(item.id)
                    setDrawerOpen(false)
                  }}
                >
                  {tabIcon(item.id)}
                  <span>{item.label}</span>
                </button>
              ))}
            </nav>
          </aside>
          <div className="deck-content">
            <header className="deck-header">
              <button
                type="button"
                className="icon-btn mobile-only"
                aria-label={t.menuLabel}
                onClick={() => setDrawerOpen(true)}
              >
                <Menu size={18} />
              </button>
              <div className="deck-context">
                <strong>{activeInstance?.alias ?? t.modeEmpty}</strong>
                {activeInstance?.product_version && (
                  <span className="muted-text">v{activeInstance.product_version}</span>
                )}
              </div>
              <div className="spacer" />
              {controls}
            </header>
            <main className="main-workspace">
              {statusBanners}
              {children}
            </main>
          </div>
        </div>
      )}

      {skin.shell === 'minimal' && (
        <div className="minimal-layout" data-testid="shell-minimal">
          <header className="minimal-header">
            <div className="brand">
              <strong>{t.brand}</strong>
              <span className="muted-text">· {deploymentLabel}</span>
            </div>
            {controls}
          </header>
          <div className="minimal-body">
            <nav className="minimal-nav" aria-label={t.navMinimalAria}>
              {navItems.map(item => (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`nav-${item.id}`}
                  aria-current={activeTab === item.id ? 'page' : undefined}
                  onClick={() => onSelectTab(item.id)}
                >
                  <span>{item.label}</span>
                </button>
              ))}
            </nav>
            <main className="main-workspace minimal-main">
              {statusBanners}
              {children}
            </main>
          </div>
        </div>
      )}
    </div>
  )
}
