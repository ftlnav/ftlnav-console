import { lazy, Suspense, useState } from 'react'
import { localeDetails, validTimeZone, type Locale } from '@dashboard-collections/framework/i18n'
import { starterPacks, type AppearancePreset } from '@dashboard-collections/framework/theme'
import type { StudioSelection } from '@dashboard-collections/framework/settings'
import { Download, RotateCcw, Upload } from 'lucide-react'
import {
  api,
  ApiError,
  type ConsolePreferences,
  type InstanceSummary,
  type SessionInfo,
  type SkinManifest,
} from '../api/client.ts'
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
  t: ConsoleMessages
  onSavePreferences: (next: ConsolePreferences) => Promise<void>
  onPreviewTheme: (selection?: StudioSelection) => void
  onPreviewSkin: (skin: SkinManifest | null) => void
  onSignOut: () => void
}

type SettingsTab = 'skins' | 'theme' | 'layout' | 'locale' | 'portability' | 'session'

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
  t,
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
        <div className="panel stack-form">
          <h2>{t.settingsSessionSection}</h2>
          <dl className="kv-list">
            <div><dt>{t.consoleVersionLabel}</dt><dd><code>{session.console_version}</code></dd></div>
            <div><dt>{t.actorLabel}</dt><dd><code>{session.actor_id}</code> ({session.role})</dd></div>
            <div><dt>{t.writeAuthorizedLabel}</dt><dd>{session.can_write ? t.yes : t.no}</dd></div>
            <div><dt>{t.sessionRemainingLabel}</dt><dd>{session.expires_in_secs}s</dd></div>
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
      )}
    </section>
  )
}
