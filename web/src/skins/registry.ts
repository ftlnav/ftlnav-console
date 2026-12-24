import { localeDetails, supportedLocales, type Locale, type LocalePreference } from '@dashboard-collections/framework/i18n'
import {
  defaultAppearance,
  parseAppearanceOverride,
  starterPacks,
  type AppearancePreset,
} from '@dashboard-collections/framework/theme'
import type { ConsolePreferences, SkinManifest } from '../api/client.ts'

export const SKIN_SCHEMA = 'ftlnav.console.skin.v1' as const

export const BUILTIN_SKINS: readonly SkinManifest[] = [
  {
    schema: SKIN_SCHEMA,
    id: 'classic',
    version: 1,
    localizedName: { en: 'Classic', 'zh-CN': '经典看板' },
    shell: 'topbar',
    navStyle: 'tabs',
    overviewLayout: 'collection-grid',
    cardStyle: 'bordered',
    tableDensity: 'comfortable',
    iconSet: 'lucide-standard',
    appearancePreset: 'graphite',
    widgetSlots: [
      'instance-health',
      'federation-summary',
      'endpoint-status',
      'certificate-expiry',
      'routing-policy',
      'recent-events',
      'action-alerts',
      'resource-telemetry',
    ],
  },
  {
    schema: SKIN_SCHEMA,
    id: 'command-deck',
    version: 1,
    localizedName: { en: 'Command Deck', 'zh-CN': '航行控制台' },
    shell: 'sidebar',
    navStyle: 'rail-grouped',
    overviewLayout: 'telemetry-split',
    cardStyle: 'framed-compact',
    tableDensity: 'compact',
    iconSet: 'lucide-technical',
    appearancePreset: 'slate-blue',
    widgetSlots: [
      'action-alerts',
      'federation-summary',
      'instance-health',
      'endpoint-status',
      'certificate-expiry',
      'routing-policy',
      'resource-telemetry',
      'recent-events',
    ],
  },
  {
    schema: SKIN_SCHEMA,
    id: 'flight-hud',
    version: 1,
    localizedName: { en: 'Flight HUD', 'zh-CN': '飞行平视仪' },
    shell: 'flight-hud',
    navStyle: 'hud-rail',
    overviewLayout: 'hud-cockpit',
    cardStyle: 'hud-segmented',
    tableDensity: 'compact',
    iconSet: 'lucide-technical',
    appearancePreset: 'oled-black',
    widgetSlots: [
      'federation-summary',
      'instance-health',
      'action-alerts',
      'endpoint-status',
      'certificate-expiry',
      'routing-policy',
      'resource-telemetry',
      'recent-events',
    ],
  },
  {
    schema: SKIN_SCHEMA,
    id: 'minimal',
    version: 1,
    localizedName: { en: 'Minimal', 'zh-CN': '极简清单' },
    shell: 'minimal',
    navStyle: 'list-vertical',
    overviewLayout: 'linear-stack',
    cardStyle: 'flat',
    tableDensity: 'compact',
    iconSet: 'lucide-minimal',
    appearancePreset: 'porcelain',
    widgetSlots: [
      'instance-health',
      'action-alerts',
      'endpoint-status',
      'federation-summary',
      'certificate-expiry',
      'recent-events',
    ],
  },
]

const PAINT_CACHE_KEY = 'ftlnav-console-presentation.v1'

export function earlyPresentation(): { locale: LocalePreference; preset: AppearancePreset; skin: string } {
  try {
    const raw = localStorage.getItem(PAINT_CACHE_KEY)
    if (!raw || raw.length > 512) throw new TypeError('cache miss')
    const data = JSON.parse(raw) as Record<string, unknown>
    const override = parseAppearanceOverride({ theme: data.theme, mode: data.mode })
    const validTheme = starterPacks.some(
      pack => pack.id === override.theme?.id && pack.version === override.theme?.version,
    )
    const locale = supportedLocales.includes(data.locale as (typeof supportedLocales)[number])
      ? (data.locale as LocalePreference)
      : 'zh-CN'
    const skin = typeof data.skin === 'string' && BUILTIN_SKINS.some(s => s.id === data.skin)
      ? data.skin
      : 'command-deck'
    return {
      locale,
      skin,
      preset: {
        ...defaultAppearance,
        ...(validTheme && override.theme ? { theme: override.theme } : {}),
        ...(override.mode ? { mode: override.mode } : {}),
      },
    }
  } catch {
    return { locale: 'zh-CN', skin: 'command-deck', preset: { ...defaultAppearance } }
  }
}

export function rememberPresentation(prefs: ConsolePreferences) {
  try {
    const validTheme = starterPacks.some(p => p.id === prefs.theme_id && p.version === prefs.theme_version)
      ? { id: prefs.theme_id, version: prefs.theme_version }
      : defaultAppearance.theme
    localStorage.setItem(
      PAINT_CACHE_KEY,
      JSON.stringify({
        locale: prefs.locale,
        skin: prefs.skin,
        theme: validTheme,
        mode: prefs.mode,
      }),
    )
  } catch {
    // Non-secret paint cache is optional.
  }
}

export function applyDocumentLocale(locale: Locale) {
  document.documentElement.lang = locale
  document.documentElement.dir = localeDetails[locale].direction
}

export function preferencesToAppearance(prefs: ConsolePreferences): AppearancePreset {
  const hasTheme = starterPacks.some(p => p.id === prefs.theme_id && p.version === prefs.theme_version)
  return {
    ...defaultAppearance,
    id: 'console-active',
    name: 'Console Active',
    theme: hasTheme ? { id: prefs.theme_id, version: prefs.theme_version } : defaultAppearance.theme,
    mode: prefs.mode,
    density: prefs.density,
    motion: prefs.motion === 'off' || prefs.reduced_motion ? 'reduced' : 'system',
    typography: prefs.typography,
    chartPalette: { id: prefs.chart_palette, version: 1 },
    ...(prefs.accent ? { accent: prefs.accent } : {}),
  }
}

export function resolveSkin(skinId: string, customSkins: readonly SkinManifest[]): SkinManifest {
  return (
    BUILTIN_SKINS.find(s => s.id === skinId) ??
    customSkins.find(s => s.id === skinId) ??
    BUILTIN_SKINS.find(s => s.id === 'command-deck') ??
    BUILTIN_SKINS[0]
  )
}
