import {
  Activity,
  BarChart3,
  Compass,
  Globe,
  LogOut,
  Network,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Server,
  Settings,
  Shield,
  Users,
} from 'lucide-react'
import type { CSSProperties, ReactNode } from 'react'
import { AppShell, WorkspaceSwitcher, type ShellNavItem, type WorkspaceSwitcherItem } from '@dashboard-collections/framework/shell'
import { StatusBadge, type SemanticStatus } from '@dashboard-collections/framework/overlays'
import type { LiveConnectionState } from '@dashboard-collections/framework/observability'
import { HudReticle } from '@dashboard-collections/framework/hud'
import type { SkinShellKind } from '@dashboard-collections/framework/motion'
import type { InstanceSummary, SkinManifest } from '../api/client.ts'
import type { ConsoleMessages } from '../i18n/messages.ts'

export type NavTab =
  | 'overview'
  | 'telemetry'
  | 'live-flows'
  | 'federation'
  | 'devices'
  | 'routing'
  | 'endpoints'
  | 'operations'
  | 'settings'

export interface NavItem {
  id: NavTab
  label: string
  group: 'observability' | 'access' | 'network' | 'system'
}

interface Props {
  skin: SkinManifest
  themeStyle: CSSProperties
  appearanceMode: 'light' | 'dark' | 'oled'
  density: 'comfortable' | 'compact' | 'dense'
  effectiveMotion: 'off' | 'standard'
  sidebarCollapsed: boolean
  onSidebarCollapsedChange: (collapsed: boolean) => void
  locale: 'zh-CN' | 'en'
  deploymentMode: 'hub_only' | 'outpost_only' | 'combined' | 'empty'
  instances: InstanceSummary[]
  activeAlias: string
  activeInstance?: InstanceSummary
  activeTab: NavTab
  navItems: NavItem[]
  stale: boolean
  sseState?: LiveConnectionState
  sseCursor?: string | null
  onToggleSsePause?: () => void
  onReconnectSse?: () => void
  journalLocked: boolean
  journalLockReason?: string
  canWrite: boolean
  refreshing: boolean
  t: ConsoleMessages
  onSelectInstance: (alias: string) => void
  onSelectTab: (tab: NavTab) => void
  onQuickLocale: (locale: 'zh-CN' | 'en') => void
  onInspectOutpostFlows?: (alias: string) => void
  onRefresh: () => void
  onSignOut: () => void
  children: ReactNode
}

function tabIcon(id: NavTab) {
  switch (id) {
    case 'overview':
      return <Activity size={16} aria-hidden="true" />
    case 'telemetry':
      return <BarChart3 size={16} aria-hidden="true" />
    case 'live-flows':
      return <Radio size={16} aria-hidden="true" />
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

export function instanceSemanticStatus(state: InstanceSummary['state'] | undefined): SemanticStatus {
  switch (state) {
    case 'online':
      return 'healthy'
    case 'online_v1_readonly':
      return 'warning'
    case 'stopped':
    case 'unreachable':
      return 'unavailable'
    case 'not_supported':
      return 'unsupported'
    case 'permission_denied':
    case 'wrong_instance':
      return 'permission-denied'
    default:
      return 'unknown'
  }
}

function mapSkinShell(shell: SkinManifest['shell']): SkinShellKind {
  if (shell === 'flight-hud') return 'hud'
  if (shell === 'sidebar') return 'sidebar'
  if (shell === 'minimal') return 'minimal'
  return 'topbar'
}

export function ShellLayout({
  skin,
  themeStyle,
  appearanceMode,
  density,
  effectiveMotion,
  sidebarCollapsed,
  onSidebarCollapsedChange,
  locale,
  deploymentMode,
  instances,
  activeAlias,
  activeInstance,
  activeTab,
  navItems,
  stale,
  sseState,
  sseCursor,
  onToggleSsePause,
  onReconnectSse,
  journalLocked,
  journalLockReason,
  canWrite,
  refreshing,
  t,
  onSelectInstance,
  onSelectTab,
  onQuickLocale,
  onInspectOutpostFlows,
  onRefresh,
  onSignOut,
  children,
}: Props) {
  const deploymentLabel =
    deploymentMode === 'hub_only'
      ? t.modeHubOnly
      : deploymentMode === 'outpost_only'
        ? t.modeOutpostOnly
        : deploymentMode === 'combined'
          ? t.modeCombined
          : t.modeEmpty

  const shellNavItems: ShellNavItem[] = navItems.map(item => ({
    id: item.id,
    label: item.label,
    group: item.group,
    icon: tabIcon(item.id),
  }))

  const navGroupLabels =
    locale === 'zh-CN'
      ? {
          observability: '态势与观测',
          access: '接入与分流',
          network: '联邦与节点',
          system: '运维与偏好',
        }
      : {
          observability: 'Observability',
          access: 'Access & Routing',
          network: 'Federation & Nodes',
          system: 'Ops & Preferences',
        }

  const brand = (
    <div className="brand" data-testid="console-brand">
      <span className="brand-mark" aria-hidden="true">
        <i />
        <i />
        <i />
        <i />
      </span>
      <span className="brand-text">{t.brand}</span>
      {skin.shell === 'flight-hud' && (
        <HudReticle label="HUD" value={activeInstance?.alias ?? deploymentMode} />
      )}
    </div>
  )

  const statusBadges = (
    <div className="topbar-status-cluster" data-testid="topbar-status-cluster">
      <span className="status-chip topbar-deploy-chip">{deploymentLabel}</span>
      {activeInstance && (
        <StatusBadge
          status={instanceSemanticStatus(activeInstance.state)}
          label={`${stateBadgeLabel(activeInstance.state, t)}${activeInstance.product_version ? ` · v${activeInstance.product_version}` : ''}`}
        />
      )}
      {!canWrite && <StatusBadge status="permission-denied" label={t.readOnlySessionBanner} />}
      {sseState && sseState !== 'idle' && (
        <span
          className="sse-status-inline"
          data-testid="sse-status-chip"
          data-sse-state={sseState}
          title={sseCursor ? `SSE cursor: ${sseCursor}` : undefined}
        >
          <StatusBadge
            status={
              sseState === 'live'
                ? 'healthy'
                : sseState === 'paused' || sseState === 'connecting' || sseState === 'reconnecting'
                  ? 'warning'
                  : sseState === 'stale'
                    ? 'stale'
                    : 'critical'
            }
            label={
              sseState === 'live'
                ? t.sseLive
                : sseState === 'connecting'
                  ? t.sseConnecting
                  : sseState === 'reconnecting'
                    ? t.sseReconnecting
                    : sseState === 'stale'
                      ? t.sseStale
                      : sseState === 'paused'
                        ? t.ssePaused
                        : sseState === 'unauthorized'
                          ? t.sseUnauthorized
                          : t.sseClosed
            }
          />
          {onToggleSsePause && (sseState === 'live' || sseState === 'paused' || sseState === 'stale') && (
            <button
              type="button"
              className="btn ghost xs"
              data-testid="sse-pause-toggle"
              onClick={onToggleSsePause}
              title={sseState === 'paused' ? t.sseResumeBtn : t.ssePauseBtn}
              aria-label={sseState === 'paused' ? t.sseResumeBtn : t.ssePauseBtn}
            >
              {sseState === 'paused' ? <Play size={12} aria-hidden="true" /> : <Pause size={12} aria-hidden="true" />}
              <span className="topbar-sse-btn-label">{sseState === 'paused' ? t.sseResumeBtn : t.ssePauseBtn}</span>
            </button>
          )}
          {onReconnectSse && (sseState === 'stale' || sseState === 'reconnecting' || sseState === 'error' || sseState === 'closed') && (
            <button
              type="button"
              className="btn ghost xs"
              data-testid="sse-reconnect-btn"
              onClick={onReconnectSse}
            >
              {t.sseReconnectBtn}
            </button>
          )}
        </span>
      )}
      {stale && <StatusBadge status="stale" label={t.statusStale} />}
      {journalLocked && <StatusBadge status="critical" label={t.journalLockedTitle} />}
    </div>
  )

  // Unified Hub-first workspace dropdown items (merges former Red Box inventory + Blue Box selector)
  const sortedInstances = [...instances].sort(
    (a, b) => (a.product === 'hub' ? 0 : 1) - (b.product === 'hub' ? 0 : 1) || a.alias.localeCompare(b.alias),
  )
  const switcherItems: WorkspaceSwitcherItem[] = sortedInstances.map(inst => ({
    id: inst.alias,
    label: inst.alias,
    roleBadge: inst.product.toUpperCase(),
    status: instanceSemanticStatus(inst.state),
    statusLabel: stateBadgeLabel(inst.state, t),
    meta: `${inst.name ? `${inst.name} · ` : ''}${inst.product_version ? `v${inst.product_version} · ` : ''}${inst.instance_id.slice(0, 6)}`,
    inlineAction:
      inst.product === 'outpost' && inst.state === 'online' && onInspectOutpostFlows ? (
        <button
          type="button"
          className="btn ghost xs"
          data-testid={`overview-inspect-flows-${inst.alias}`}
          aria-label={`${t.liveFlowsInspectDrawerBtn} (${inst.alias})`}
          title={t.liveFlowsInspectDrawerBtn}
          onClick={() => onInspectOutpostFlows(inst.alias)}
        >
          <Radio size={13} aria-hidden="true" />
        </button>
      ) : undefined,
  }))

  const headerActions = (
    <div className="shell-controls">
      {statusBadges}
      <span className="topbar-divider" aria-hidden="true" />
      {switcherItems.length > 0 && (
        <WorkspaceSwitcher
          items={switcherItems}
          activeId={activeAlias}
          onSelect={onSelectInstance}
          summaryTitle={`${t.workspaceGlobal} (${switcherItems.length})`}
          summaryMeta={deploymentLabel}
          ariaLabel={t.instanceSelector}
          testId="instance-switcher"
        />
      )}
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
        data-testid="refresh-btn"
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

  return (
    <AppShell
      layout={mapSkinShell(skin.shell)}
      skinId={skin.id}
      motion={effectiveMotion}
      density={density}
      themeMode={appearanceMode}
      style={themeStyle}
      brand={brand}
      headerActions={headerActions}
      navItems={shellNavItems}
      activeNavId={activeTab}
      onSelectNav={id => onSelectTab(id as NavTab)}
      navGroupLabels={navGroupLabels}
      sidebarCollapsed={sidebarCollapsed}
      onSidebarCollapsedChange={onSidebarCollapsedChange}
      collapseSidebarLabel={t.sidebarCollapse}
      expandSidebarLabel={t.sidebarExpand}
      menuLabel={t.menuLabel}
      closeMenuLabel={t.close}
    >
      <div className={`console-skin-body skin-${skin.id}`} data-skin-id={skin.id} data-card-style={skin.cardStyle}>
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
        {journalLocked && (
          <div className="banner danger" role="alert" data-testid="journal-locked-banner">
            <strong>{t.journalLockedTitle}</strong> — {t.journalLockedBody}
            {journalLockReason && (
              <details className="dc-raw-disclosure">
                <summary>{t.rawDiagnosticsLabel}</summary>
                <code>{journalLockReason}</code>
              </details>
            )}
          </div>
        )}
        {children}
      </div>
    </AppShell>
  )
}
