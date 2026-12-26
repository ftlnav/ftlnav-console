import { lazy, Suspense, useEffect, useState } from 'react'
import { AuthSecurityPanel } from '@dashboard-collections/framework/auth'
import { localeDetails, validTimeZone, type Locale } from '@dashboard-collections/framework/i18n'
import { starterPacks, type AppearancePreset } from '@dashboard-collections/framework/theme'
import type { StudioSelection } from '@dashboard-collections/framework/settings'
import { Download, Plus, RotateCcw, Star, Trash2, Upload } from 'lucide-react'
import {
  api,
  ApiError,
  type AuthUsersResponse,
  type ConsolePreferences,
  type InstanceSummary,
  type ServiceProbeEntry,
  type SessionInfo,
  type SkinManifest,
} from '../api/client.ts'
import type { PendingOperationRequest } from '../components/OperationModal.tsx'
import { translateWidgetId, type ConsoleMessages } from '../i18n/messages.ts'
import { stateBadgeLabel } from '../components/ShellLayout.tsx'
import { BUILTIN_SKINS } from '../skins/registry.ts'

const ThemeStudio = lazy(() =>
  import('@dashboard-collections/framework/settings').then(mod => ({ default: mod.ThemeStudio })),
)

interface Props {
  locale: Locale
  preferences: ConsolePreferences
  preset: AppearancePreset
  activeSkin: SkinManifest
  previewSkin: SkinManifest | null
  session: SessionInfo
  instances: InstanceSummary[]
  activeInstance?: InstanceSummary
  canWrite?: boolean
  refreshTick?: number
  t: ConsoleMessages
  onPlan?: (req: PendingOperationRequest) => void
  onSavePreferences: (next: ConsolePreferences) => Promise<void>
  onPreviewTheme: (selection?: StudioSelection) => void
  onPreviewSkin: (skin: SkinManifest | null) => void
  onSignOut: () => void
}

type SettingsTab = 'skins' | 'theme' | 'layout' | 'probes' | 'locale' | 'portability' | 'session'

const ALL_WIDGETS = [
  'instance-health',
  'federation-summary',
  'endpoint-status',
  'certificate-expiry',
  'routing-policy',
  'recent-events',
  'action-alerts',
  'resource-telemetry',
]

export function SettingsView({
  locale,
  preferences,
  preset,
  activeSkin,
  previewSkin,
  session,
  instances,
  activeInstance,
  canWrite = false,
  refreshTick = 0,
  t,
  onPlan,
  onSavePreferences,
  onPreviewTheme,
  onPreviewSkin,
  onSignOut,
}: Props) {
  const [section, setSection] = useState<SettingsTab>('skins')
  const [skinJson, setSkinJson] = useState('')
  const [importPrefsJson, setImportPrefsJson] = useState('')
  const [zone, setZone] = useState(preferences.time_zone)
  const [feedback, setFeedback] = useState<{ kind: 'good' | 'danger'; text: string } | null>(null)
  const [authInfo, setAuthInfo] = useState<AuthUsersResponse | null>(null)
  const [probesDraft, setProbesDraft] = useState<ServiceProbeEntry[]>([])
  const [probesRev, setProbesRev] = useState<string>('')
  const [probesCatalogRev, setProbesCatalogRev] = useState<number>(0)
  const [probesLoading, setProbesLoading] = useState(false)
  const [probesError, setProbesError] = useState<string | null>(null)
  const [newProbeName, setNewProbeName] = useState('')
  const [newProbeUrl, setNewProbeUrl] = useState('')
  const hubInstances = instances.filter(i => i.product === 'hub')
  const probeHub = activeInstance?.product === 'hub' ? activeInstance : hubInstances[0]

  useEffect(() => {
    if (section !== 'probes' || !probeHub) return
    const controller = new AbortController()
    setProbesLoading(true)
    setProbesError(null)
    void api
      .getServiceProbes(probeHub.alias, controller.signal)
      .then(res => {
        if (controller.signal.aborted) return
        setProbesDraft(res.data.service_probes ?? [])
        setProbesCatalogRev(res.data.service_probes_revision ?? 0)
        setProbesRev(res.revision ?? '')
      })
      .catch(err => {
        if (controller.signal.aborted) return
        setProbesError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
      })
      .finally(() => {
        if (!controller.signal.aborted) setProbesLoading(false)
      })
    return () => controller.abort()
  }, [section, probeHub?.alias, refreshTick])

  useEffect(() => {
    if (section !== 'session') return
    const controller = new AbortController()
    void api
      .getAuthUsers(controller.signal)
      .then(res => {
        if (!controller.signal.aborted) setAuthInfo(res)
      })
      .catch(() => undefined)
    return () => controller.abort()
  }, [section])

  const formatDuration = (secs: number): string => {
    const s = Math.max(0, Math.floor(secs))
    const days = Math.floor(s / 86400)
    const hours = Math.floor((s % 86400) / 3600)
    const mins = Math.floor((s % 3600) / 60)
    if (locale === 'zh-CN') {
      if (days > 0) return `${days} 天 ${hours} 小时`
      if (hours > 0) return `${hours} 小时 ${mins} 分钟`
      return `${mins} 分钟 ${s % 60} 秒`
    }
    if (days > 0) return `${days}d ${hours}h`
    if (hours > 0) return `${hours}h ${mins}m`
    return `${mins}m ${s % 60}s`
  }

  const authMethodText =
    session.auth_method === 'password'
      ? t.authMethodPassword
      : session.auth_method === 'oidc'
        ? t.authMethodOidc
        : t.authMethodCode

  const zoneValid = validTimeZone(zone)
  const allSkins = [...BUILTIN_SKINS, ...preferences.custom_skins]

  const save = async (next: ConsolePreferences) => {
    setFeedback(null)
    try {
      await onSavePreferences(next)
      setFeedback({ kind: 'good', text: t.prefsSaved })
    } catch (err) {
      setFeedback({
        kind: 'danger',
        text: err instanceof ApiError ? `${err.code}: ${err.message}` : String(err),
      })
    }
  }

  const handleThemeApply = (selection: StudioSelection) => {
    onPreviewTheme(undefined)
    const p = selection.preset
    void save({
      ...preferences,
      theme_id: p.theme.id,
      theme_version: 1,
      mode: p.mode,
      density: p.density,
      reduced_motion: p.motion === 'reduced',
      typography: p.typography,
      chart_palette: p.chartPalette.id,
      accent: p.accent ?? null,
    })
  }

  const handleValidateAndPreviewSkin = async (applyImmediately: boolean) => {
    setFeedback(null)
    try {
      const parsed = JSON.parse(skinJson) as unknown
      const res = await api.validateSkin(parsed)
      if (applyImmediately) {
        onPreviewSkin(null)
        const existingCustom = preferences.custom_skins.filter(s => s.id !== res.skin.id)
        const isBuiltin = BUILTIN_SKINS.some(s => s.id === res.skin.id)
        await save({
          ...preferences,
          skin: res.skin.id,
          custom_skins: isBuiltin ? existingCustom : [...existingCustom, res.skin],
        })
      } else {
        onPreviewSkin(res.skin)
        setFeedback({ kind: 'good', text: `${t.previewingSkinPrefix}: ${res.skin.id}` })
      }
    } catch (err) {
      onPreviewSkin(null)
      setFeedback({
        kind: 'danger',
        text: `${t.skinRejected} (${err instanceof ApiError ? err.message : String(err)})`,
      })
    }
  }

  const handleExportPreferences = () => {
    const blob = new Blob([JSON.stringify(preferences, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'ftlnav-console-preferences.json'
    a.click()
    URL.revokeObjectURL(url)
  }

  const handleImportPreferences = async () => {
    setFeedback(null)
    try {
      const parsed = JSON.parse(importPrefsJson) as ConsolePreferences
      await save(parsed)
      setImportPrefsJson('')
    } catch (err) {
      setFeedback({
        kind: 'danger',
        text: err instanceof ApiError ? `${err.code}: ${err.message}` : String(err),
      })
    }
  }

  return (
    <section className="page-section" aria-labelledby="settings-heading">
      <header className="workspace-header">
        <div>
          <h1 id="settings-heading">{t.settingsTitle}</h1>
          <p className="subheading">@dashboard-collections/framework 0.5.0-rc.6 (MIT)</p>
        </div>
        <div className="actions">
          <button
            type="button"
            className="btn"
            onClick={() => {
              onPreviewSkin(null)
              onPreviewTheme(undefined)
              void save({
                schema_version: 1,
                locale: preferences.locale,
                skin: 'classic',
                theme_id: 'graphite',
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
                widget_order: ALL_WIDGETS,
                hidden_widgets: [],
                custom_skins: [],
                appearance_presets: [],
              })
            }}
          >
            <RotateCcw size={14} /> {t.resetClassic}
          </button>
        </div>
      </header>

      {feedback && (
        <div className={`alert-box ${feedback.kind}`} role="status" data-testid="settings-feedback">
          {feedback.text}
        </div>
      )}

      <nav className="sub-tabs" aria-label={t.settingsTitle}>
        {(
          [
            ['skins', t.settingsSkinSection],
            ['theme', t.settingsThemeSection],
            ['layout', t.settingsLayoutSection],
            ['probes', locale === 'zh-CN' ? '服务状态监测 (多端同步)' : 'Service Probes (Synced)'],
            ['locale', t.settingsLocaleSection],
            ['portability', t.settingsPortabilitySection],
            ['session', t.settingsSessionSection],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            data-testid={`settings-tab-${id}`}
            aria-current={section === id ? 'page' : undefined}
            onClick={() => {
              setSection(id)
              onPreviewTheme(undefined)
            }}
          >
            {label}
          </button>
        ))}
      </nav>

      {section === 'skins' && (
        <div className="panel">
          <h2>{t.settingsSkinSection}</h2>
          <div className="inline-actions" style={{ marginBottom: 12 }}>
            <label className="compact-select">
              <span>{t.motionLabel}</span>
              <select
                data-testid="motion-mode-select"
                aria-label={t.motionLabel}
                value={preferences.motion ?? (preferences.reduced_motion ? 'off' : 'system')}
                onChange={e => {
                  const m = e.target.value as 'system' | 'off' | 'standard'
                  void save({ ...preferences, motion: m, reduced_motion: m === 'off' })
                }}
              >
                <option value="system">{t.motionSystem}</option>
                <option value="off">{t.motionOff}</option>
                <option value="standard">{t.motionStandard}</option>
              </select>
            </label>
          </div>
          <div className="skin-cards">
            {allSkins.map(skin => {
              const selected = (previewSkin?.id ?? preferences.skin) === skin.id
              return (
                <article
                  key={skin.id}
                  className={`skin-card ${selected ? 'selected' : ''}`}
                  data-testid={`skin-card-${skin.id}`}
                >
                  <h3>{locale === 'zh-CN' ? skin.localizedName['zh-CN'] : skin.localizedName.en}</h3>
                  <p className="muted-text">
                    {t.skinMetaShell}: <code>{skin.shell}</code> · {t.skinMetaNav}: <code>{skin.navStyle}</code> · {t.skinMetaLayout}:{' '}
                    <code>{skin.overviewLayout}</code>
                  </p>
                  <div className="inline-actions">
                    <button type="button" className="btn small" onClick={() => onPreviewSkin(skin)}>
                      {t.previewSkin}
                    </button>
                    <button
                      type="button"
                      className={`btn small ${preferences.skin === skin.id && !previewSkin ? 'ghost' : 'primary'}`}
                      disabled={preferences.skin === skin.id && !previewSkin}
                      data-testid={`apply-skin-${skin.id}`}
                      onClick={() => {
                        onPreviewSkin(null)
                        void save({ ...preferences, skin: skin.id })
                      }}
                    >
                      {preferences.skin === skin.id && !previewSkin
                        ? locale === 'zh-CN'
                          ? '当前已应用'
                          : 'Active'
                        : t.applySkin}
                    </button>
                  </div>
                </article>
              )
            })}
          </div>
          {previewSkin && (
            <div className="inline-actions">
              <button type="button" className="btn" onClick={() => onPreviewSkin(null)}>
                {t.cancelPreview}
              </button>
            </div>
          )}

          <div className="sub-panel">
            <h3>{t.skinManifestImport}</h3>
            <textarea
              rows={5}
              placeholder='{"schema":"ftlnav.console.skin.v1","id":"ops-compact","version":1,...}'
              value={skinJson}
              onChange={e => setSkinJson(e.target.value)}
              data-testid="skin-manifest-input"
            />
            <div className="inline-actions">
              <button
                type="button"
                className="btn"
                data-testid="preview-custom-skin-btn"
                onClick={() => void handleValidateAndPreviewSkin(false)}
              >
                {t.previewSkin}
              </button>
              <button
                type="button"
                className="btn primary"
                data-testid="apply-custom-skin-btn"
                onClick={() => void handleValidateAndPreviewSkin(true)}
              >
                {t.applySkin}
              </button>
            </div>
          </div>
        </div>
      )}

      {section === 'theme' && (
        <div className="panel" data-testid="dc-theme-studio-panel">
          <div className="starter-pack-bar">
            {starterPacks.map(pack => {
              const packMode =
                pack.id === 'porcelain' || pack.id === 'warm-paper'
                  ? 'light'
                  : pack.id === 'oled-black'
                    ? 'oled'
                    : 'dark'
              return (
                <button
                  key={pack.id}
                  type="button"
                  className={`btn small ${preferences.theme_id === pack.id ? 'primary' : ''}`}
                  data-testid={`starter-theme-${pack.id}`}
                  onClick={() =>
                    void save({
                      ...preferences,
                      theme_id: pack.id,
                      theme_version: 1,
                      mode: packMode,
                    })
                  }
                >
                  {locale === 'zh-CN' ? pack.name['zh-CN'] ?? pack.name.en : pack.name.en}
                </button>
              )
            })}
          </div>
          <Suspense fallback={<p role="status">{t.loading}</p>}>
            <ThemeStudio
              preset={preset}
              locale={locale}
              onApply={handleThemeApply}
              onPreview={onPreviewTheme}
            />
          </Suspense>
        </div>
      )}

      {section === 'layout' && (
        <div className="panel stack-form">
          <h2>{t.settingsLayoutSection}</h2>
          <label>
            <span>{t.densityLabel}</span>
            <select
              value={preferences.density}
              onChange={e =>
                void save({
                  ...preferences,
                  density: e.target.value as ConsolePreferences['density'],
                })
              }
            >
              <option value="comfortable">{t.densityComfortable}</option>
              <option value="compact">{t.densityCompact}</option>
              <option value="dense">{t.densityDense}</option>
            </select>
          </label>
          <label className="confirm-check">
            <input
              type="checkbox"
              checked={preferences.reduced_motion}
              onChange={e => void save({ ...preferences, reduced_motion: e.target.checked })}
            />
            <span>{t.reducedMotionLabel}</span>
          </label>
          <fieldset>
            <legend>{t.overviewWidgetsLegend}</legend>
            <div className="checkbox-chips">
              {ALL_WIDGETS.map(rawId => {
                const id = activeInstance?.product === 'outpost' && rawId === 'routing-policy' ? 'live-flows-summary' : rawId
                const visible = !preferences.hidden_widgets.includes(id)
                return (
                  <label key={id} className="chip-check">
                    <input
                      type="checkbox"
                      checked={visible}
                      onChange={() => {
                        const hidden = visible
                          ? [...preferences.hidden_widgets, id]
                          : preferences.hidden_widgets.filter(w => w !== id)
                        void save({ ...preferences, hidden_widgets: hidden })
                      }}
                    />
                    <span>{translateWidgetId(id, t)}</span>
                  </label>
                )
              })}
            </div>
          </fieldset>
        </div>
      )}

      {section === 'probes' && (
        <div className="panel stack-form" data-testid="service-probes-settings-panel">
          <div className="inline-actions" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
            <div>
              <h2>{locale === 'zh-CN' ? '服务状态监测网址列表（多端同步）' : 'Synced Service Probe Catalog'}</h2>
              <p className="muted-text">
                {probeHub
                  ? locale === 'zh-CN'
                    ? `权威 Hub: ${probeHub.alias} · 同步修订 rev #${probesCatalogRev} · 修改后将自动同步至所有已配对的 Pilot 桌面端与移动端。`
                    : `Authoritative Hub: ${probeHub.alias} · Sync rev #${probesCatalogRev} · Changes sync automatically to all paired Pilot Desktop & Android devices.`
                  : locale === 'zh-CN'
                    ? '当前控制台未注册 Hub 实例，无法编辑多端同步探测目录。'
                    : 'No Hub instance registered on this Console.'}
              </p>
            </div>
            {probeHub && onPlan && (
              <div className="inline-actions">
                <button
                  type="button"
                  className="btn small"
                  disabled={!canWrite || probesLoading}
                  data-testid="service-probes-reset-btn"
                  onClick={() =>
                    onPlan({
                      alias: probeHub.alias,
                      action: 'service_probes.set',
                      ifRevision: probesRev || undefined,
                      payload: { service_probes: [] },
                      title: locale === 'zh-CN' ? '恢复默认 13 项服务探测列表' : 'Reset Default 13 Service Probes',
                    })
                  }
                >
                  <RotateCcw size={14} /> {locale === 'zh-CN' ? '恢复默认 13 项' : 'Reset 13 Defaults'}
                </button>
                <button
                  type="button"
                  className="btn small primary"
                  disabled={!canWrite || probesLoading || probesDraft.length === 0}
                  data-testid="service-probes-save-btn"
                  onClick={() =>
                    onPlan({
                      alias: probeHub.alias,
                      action: 'service_probes.set',
                      ifRevision: probesRev || undefined,
                      payload: { service_probes: probesDraft },
                      title: locale === 'zh-CN' ? '保存并同步服务探测目录' : 'Save & Sync Service Probe Catalog',
                    })
                  }
                >
                  {locale === 'zh-CN' ? '保存并同步至 Hub' : 'Save & Sync to Hub'}
                </button>
              </div>
            )}
          </div>

          {probesError && (
            <div className="alert-box danger" role="alert">
              {probesError}
            </div>
          )}

          {probesLoading ? (
            <p className="muted-text">{t.loading}</p>
          ) : probeHub ? (
            <>
              <div className="inline-actions" style={{ flexWrap: 'wrap', gap: 8 }}>
                <input
                  type="text"
                  placeholder={locale === 'zh-CN' ? '服务名称 (如 OpenAI API)' : 'Service Name (e.g. OpenAI API)'}
                  value={newProbeName}
                  onChange={e => setNewProbeName(e.target.value)}
                  data-testid="service-probe-new-name"
                  style={{ minWidth: 180 }}
                />
                <input
                  type="url"
                  placeholder="https://example.com/generate_204"
                  value={newProbeUrl}
                  onChange={e => setNewProbeUrl(e.target.value)}
                  data-testid="service-probe-new-url"
                  style={{ minWidth: 280, flex: 1 }}
                />
                <button
                  type="button"
                  className="btn small"
                  disabled={!canWrite || !newProbeName.trim() || !newProbeUrl.trim().startsWith('https://')}
                  data-testid="service-probe-add-btn"
                  onClick={() => {
                    const name = newProbeName.trim()
                    const url = newProbeUrl.trim()
                    const slug = name
                      .toLowerCase()
                      .replace(/[^a-z0-9]+/g, '-')
                      .replace(/^-|-$/g, '') || `probe-${Date.now()}`
                    const id = probesDraft.some(p => p.id === slug) ? `${slug}-${Date.now().toString(36)}` : slug
                    setProbesDraft(prev => [
                      ...prev,
                      { id, name, url, icon_key: slug, pinned: false, enabled: true },
                    ])
                    setNewProbeName('')
                    setNewProbeUrl('')
                  }}
                >
                  <Plus size={14} /> {locale === 'zh-CN' ? '新增网址' : 'Add URL'}
                </button>
              </div>

              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>{locale === 'zh-CN' ? '启用' : 'On'}</th>
                      <th>{locale === 'zh-CN' ? '首页置顶' : 'Pin'}</th>
                      <th>{locale === 'zh-CN' ? '名称' : 'Name'}</th>
                      <th>URL</th>
                      <th>{locale === 'zh-CN' ? '操作' : 'Action'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {probesDraft.map((item, idx) => (
                      <tr key={item.id} data-testid={`service-probe-row-${item.id}`}>
                        <td>
                          <input
                            type="checkbox"
                            checked={item.enabled}
                            disabled={!canWrite}
                            onChange={e =>
                              setProbesDraft(prev =>
                                prev.map((p, i) => (i === idx ? { ...p, enabled: e.target.checked } : p)),
                              )
                            }
                          />
                        </td>
                        <td>
                          <button
                            type="button"
                            className={`btn small ${item.pinned ? 'primary' : 'ghost'}`}
                            disabled={!canWrite}
                            title={locale === 'zh-CN' ? '置顶至仪表盘卡片' : 'Pin to dashboard card'}
                            onClick={() =>
                              setProbesDraft(prev =>
                                prev.map((p, i) => (i === idx ? { ...p, pinned: !p.pinned } : p)),
                              )
                            }
                          >
                            <Star size={12} />
                          </button>
                        </td>
                        <td>
                          <input
                            type="text"
                            value={item.name}
                            disabled={!canWrite}
                            onChange={e =>
                              setProbesDraft(prev =>
                                prev.map((p, i) => (i === idx ? { ...p, name: e.target.value } : p)),
                              )
                            }
                            style={{ width: '100%', minWidth: 120 }}
                          />
                        </td>
                        <td>
                          <input
                            type="url"
                            value={item.url}
                            disabled={!canWrite}
                            onChange={e =>
                              setProbesDraft(prev =>
                                prev.map((p, i) => (i === idx ? { ...p, url: e.target.value } : p)),
                              )
                            }
                            style={{ width: '100%', minWidth: 260 }}
                          />
                        </td>
                        <td>
                          <button
                            type="button"
                            className="btn small danger"
                            disabled={!canWrite}
                            onClick={() => setProbesDraft(prev => prev.filter((_, i) => i !== idx))}
                          >
                            <Trash2 size={12} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : null}
        </div>
      )}

      {section === 'locale' && (
        <div className="panel stack-form">
          <h2>{t.settingsLocaleSection}</h2>
          <label>
            <span>{t.languageLabel}</span>
            <select
              value={preferences.locale}
              data-testid="settings-locale-select"
              onChange={e =>
                void save({
                  ...preferences,
                  locale: e.target.value as ConsolePreferences['locale'],
                })
              }
            >
              <option value="zh-CN">{localeDetails['zh-CN'].name}</option>
              <option value="en">{localeDetails.en.name}</option>
              <option value="system">{t.localeSystemOption}</option>
            </select>
          </label>
          <label>
            <span>{t.timezoneLabel}</span>
            <input
              type="text"
              value={zone}
              aria-invalid={!zoneValid}
              onChange={e => setZone(e.target.value)}
              onBlur={() => {
                if (zoneValid && zone !== preferences.time_zone) {
                  void save({ ...preferences, time_zone: zone })
                }
              }}
            />
          </label>
        </div>
      )}

      {section === 'portability' && (
        <div className="panel stack-form">
          <h2>{t.settingsPortabilitySection}</h2>
          <div className="inline-actions">
            <button type="button" className="btn" onClick={handleExportPreferences}>
              <Download size={14} /> {t.exportPrefs}
            </button>
          </div>
          <label>
            <span>{t.importPrefs}</span>
            <textarea
              rows={5}
              value={importPrefsJson}
              onChange={e => setImportPrefsJson(e.target.value)}
              data-testid="import-prefs-input"
            />
          </label>
          <button
            type="button"
            className="btn primary"
            data-testid="import-prefs-btn"
            onClick={() => void handleImportPreferences()}
          >
            <Upload size={14} /> {t.importPrefs}
          </button>
        </div>
      )}

      {section === 'session' && (
        <div className="stack-form">
          <div className="panel stack-form">
            <h2>{t.settingsSessionSection}</h2>
            <dl className="kv-list">
              <div><dt>{t.consoleVersionLabel}</dt><dd><code>{session.console_version}</code></dd></div>
              <div><dt>{t.actorLabel}</dt><dd><code>{session.actor_id}</code> ({session.role})</dd></div>
              <div><dt>{t.authMethodLabel}</dt><dd>{authMethodText}</dd></div>
              <div>
                <dt>{t.authSessionTypeLabel}</dt>
                <dd>{session.persistent ? t.authSessionPersistent : t.authSessionEphemeral}</dd>
              </div>
              <div><dt>{t.writeAuthorizedLabel}</dt><dd>{session.can_write ? t.yes : t.no}</dd></div>
              <div><dt>{t.sessionRemainingLabel}</dt><dd>{formatDuration(session.expires_in_secs)}</dd></div>
              {typeof session.active_sessions === 'number' && (
                <div><dt>{t.authActiveSessionsLabel}</dt><dd>{session.active_sessions}</dd></div>
              )}
            </dl>
            <h3>{t.registeredInstancesHeading} ({instances.length})</h3>
            <ul className="plain-list mono-list">
              {instances.map(inst => (
                <li key={inst.alias}>
                  <code>{inst.alias}</code> · {inst.product} · <code>{inst.instance_id}</code> · {stateBadgeLabel(inst.state, t)}
                </li>
              ))}
            </ul>
            <div className="inline-actions">
              <button type="button" className="btn danger" onClick={onSignOut}>
                {t.signOut}
              </button>
            </div>
          </div>

          <AuthSecurityPanel
            canManage={session.can_write}
            currentAuthMethod={session.auth_method}
            currentUsername={session.username}
            users={authInfo?.users ?? []}
            oidc={
              authInfo?.oidc
                ? {
                    enabled: authInfo.oidc.enabled,
                    configured: authInfo.oidc.configured,
                    providerName: authInfo.oidc.provider_name,
                    issuer: authInfo.oidc.issuer,
                    clientId: authInfo.oidc.client_id,
                    hasClientSecret: authInfo.oidc.has_client_secret,
                    redirectUri: authInfo.oidc.redirect_uri,
                    scopes: authInfo.oidc.scopes,
                    allowedSubjects: authInfo.oidc.allowed_subjects,
                    allowedUsers: authInfo.oidc.allowed_users,
                    allowedRoles: authInfo.oidc.allowed_roles,
                    readonlyRoles: authInfo.oidc.readonly_roles,
                    status: authInfo.oidc.status,
                    protocol: authInfo.oidc.protocol,
                    loginUrl: authInfo.oidc.login_url,
                    callbackUrl: authInfo.oidc.callback_url,
                    trustedPublicOrigin: authInfo.oidc.trusted_public_origin,
                    breakGlassGuaranteed: authInfo.oidc.break_glass_guaranteed,
                  }
                : {
                    enabled: false,
                    configured: false,
                    providerName: 'Casdoor',
                    status: 'reserved_not_configured',
                    protocol: 'oidc_authorization_code_pkce',
                    callbackUrl: '/api/v1/auth/oidc/callback',
                    breakGlassGuaranteed: true,
                  }
            }
            configPathHint={authInfo?.config_path}
            labels={{
              passwordCardTitle: t.authPasswordCardTitle,
              passwordCardDesc: t.authPasswordCardDesc,
              configuredUsersLabel: t.authConfiguredUsersLabel,
              noUsersText: t.authNoUsersText,
              usernameLabel: t.authUsernameLabel,
              currentPasswordLabel: t.authCurrentPasswordLabel,
              newPasswordLabel: t.authNewPasswordLabel,
              confirmPasswordLabel: t.authConfirmPasswordLabel,
              savePasswordBtn: t.authSavePasswordBtn,
              savingLabel: t.loading,
              passwordMismatchError: t.authPasswordMismatch,
              passwordMinLenError: t.authPasswordMinLen,
              passwordSavedSuccess: t.authPasswordSaved,
              oidcCardTitle: t.authOidcCardTitle,
              oidcStatusLabel: t.authOidcStatusLabel,
              oidcReservedBadge: t.authOidcReservedBadge,
              oidcEnabledBadge: t.authOidcEnabledBadge,
              oidcProtocolLabel: t.authOidcProtocolLabel,
              oidcCallbackLabel: t.authOidcCallbackLabel,
              oidcConfigPathLabel: t.authOidcConfigPathLabel,
              oidcTrustedOriginLabel: t.authOidcTrustedOriginLabel,
              oidcBreakGlassLabel: t.authOidcBreakGlassLabel,
              oidcBreakGlassValue: t.authOidcBreakGlassValue,
              oidcNotes: t.authOidcNotes,
              oidcEnableLabel: t.authOidcEnableLabel,
              oidcProviderNameLabel: t.authOidcProviderNameLabel,
              oidcIssuerLabel: t.authOidcIssuerLabel,
              oidcClientIdLabel: t.authOidcClientIdLabel,
              oidcClientSecretLabel: t.authOidcClientSecretLabel,
              oidcClientSecretSavedPlaceholder: t.authOidcClientSecretSavedPlaceholder,
              oidcRedirectUriLabel: t.authOidcRedirectUriLabel,
              oidcAllowedUsersLabel: t.authOidcAllowedUsersLabel,
              oidcAllowedSubjectsLabel: t.authOidcAllowedSubjectsLabel,
              oidcAllowedRolesLabel: t.authOidcAllowedRolesLabel,
              oidcReadonlyRolesLabel: t.authOidcReadonlyRolesLabel,
              oidcSaveBtn: t.authOidcSaveBtn,
              oidcSavedSuccess: t.authOidcSavedSuccess,
              oidcAllowlistRequiredError: t.authOidcAllowlistRequiredError,
              oidcIssuerRequiredError: t.authOidcIssuerRequiredError,
              revokeOthersBtn: t.authRevokeOthersBtn,
              revokeOthersSuccess: t.authRevokeOthersSuccess,
            }}
            onSavePassword={async ({ username, password, currentPassword }) => {
              const res = await api.setLocalPassword({
                username,
                password,
                current_password: currentPassword,
              })
              setAuthInfo(prev =>
                prev
                  ? { ...prev, users: res.users }
                  : {
                      users: res.users,
                      config_path: 'auth.json',
                      oidc: {
                        enabled: false,
                        configured: false,
                        provider_name: 'Casdoor',
                        status: 'reserved_not_configured',
                        callback_url: '/api/v1/auth/oidc/callback',
                        break_glass_guaranteed: true,
                      },
                    },
              )
            }}
            onSaveOidcConfig={async payload => {
              const res = await api.configureOidc({
                enabled: payload.enabled,
                provider_name: payload.providerName,
                issuer: payload.issuer,
                client_id: payload.clientId,
                client_secret: payload.clientSecret,
                clear_client_secret: payload.clearClientSecret,
                redirect_uri: payload.redirectUri,
                scopes: payload.scopes,
                allowed_subjects: payload.allowedSubjects,
                allowed_users: payload.allowedUsers,
                allowed_roles: payload.allowedRoles,
                readonly_roles: payload.readonlyRoles,
              })
              setAuthInfo(prev =>
                prev
                  ? { ...prev, oidc: res.oidc }
                  : {
                      users: [],
                      config_path: 'auth.json',
                      oidc: res.oidc,
                    },
              )
            }}
            onRevokeOtherSessions={async () => {
              const res = await api.revokeOtherSessions()
              return res.revoked_count
            }}
          />
        </div>
      )}
    </section>
  )
}
