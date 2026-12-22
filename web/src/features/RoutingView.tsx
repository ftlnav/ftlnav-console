import { useEffect, useMemo, useState } from 'react'
import { RefreshCw, RotateCcw, Search, ShieldCheck, X } from 'lucide-react'
import {
  DecisionFlow,
  type DecisionFlowEdge,
  type DecisionFlowStep,
  type DecisionFlowTerminal,
  type DecisionStepStatus,
} from '@dashboard-collections/framework/flow'
import {
  api,
  ApiError,
  type ConsolePreferences,
  type ExplainGroupSelection,
  type GroupNamingPreset,
  type InstanceSummary,
  type RoutingMode,
  type TelemetrySnapshot,
} from '../api/client.ts'
import type { PendingOperationRequest } from '../components/OperationModal.tsx'
import { translateStatus, type ConsoleMessages } from '../i18n/messages.ts'
import { GeoMapSection } from './GeoMapSection.tsx'

interface Props {
  instance: InstanceSummary
  allInstances?: InstanceSummary[]
  telemetrySnapshot?: TelemetrySnapshot | null
  preferences?: ConsolePreferences
  effectiveMotion?: 'off' | 'standard'
  locale?: 'zh-CN' | 'en'
  onSavePreferences?: (next: ConsolePreferences) => Promise<void>
  canWrite: boolean
  refreshTick: number
  t: ConsoleMessages
  onPlan: (req: PendingOperationRequest) => void
}

const RULE_SETS = ['private-domain', 'private-ip', 'cn-domain', 'cn-ip', 'gfw-domain'] as const

const NAMING_PRESET_PREVIEW: Record<GroupNamingPreset, { proxy: string; final: string; gfw: string; cn: string; fallback: string }> = {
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

const RULE_SET_ACTIONS: Record<string, string> = {
  'private-domain': 'DIRECT',
  'private-ip': 'DIRECT',
  'cn-domain': 'DIRECT',
  'cn-ip': 'DIRECT',
  'gfw-domain': 'PROXY',
}

function coerceStepStatus(raw: unknown): DecisionStepStatus {
  switch (String(raw ?? '')) {
    case 'evaluated':
    case 'matched':
    case 'not_matched':
    case 'skipped':
    case 'disabled':
    case 'not_evaluated':
    case 'unknown':
    case 'partial':
      return String(raw) as DecisionStepStatus
    default:
      return 'unknown'
  }
}

export function RoutingView({
  instance,
  allInstances = [],
  telemetrySnapshot,
  preferences,
  effectiveMotion = 'standard',
  locale = 'zh-CN',
  onSavePreferences,
  canWrite,
  refreshTick,
  t,
  onPlan,
}: Props) {
  const [routing, setRouting] = useState<Record<string, unknown> | null>(null)
  const [catalog, setCatalog] = useState<Record<string, unknown> | null>(null)
  const [revision, setRevision] = useState('')
  const [nextDefault, setNextDefault] = useState('cn-whitelist-v1')
  const [nextRoutingMode, setNextRoutingMode] = useState<RoutingMode>('client_managed')
  const [nextNamingPreset, setNextNamingPreset] = useState<GroupNamingPreset>('minimal_en')
  const [selectedSet, setSelectedSet] = useState<string>('cn-domain')
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResult, setSearchResult] = useState<Record<string, unknown> | null>(null)
  const [explainTarget, setExplainTarget] = useState('example.com')
  const [explainPolicy, setExplainPolicy] = useState('cn-whitelist-v1')
  const [simEnabled, setSimEnabled] = useState(true)
  const [simFinal, setSimFinal] = useState<'PROXY' | 'DIRECT'>('PROXY')
  const [simGfw, setSimGfw] = useState<'PROXY' | 'DIRECT'>('PROXY')
  const [simCn, setSimCn] = useState<'PROXY' | 'DIRECT'>('DIRECT')
  const [explainOverrides, setExplainOverrides] = useState('')
  const [explainResult, setExplainResult] = useState<Record<string, unknown> | null>(null)
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null)
  const [stageDir, setStageDir] = useState('')
  const [stageManifest, setStageManifest] = useState('')
  const [activateId, setActivateId] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const writable = canWrite && instance.write_supported

  const [policyDirty, setPolicyDirty] = useState(false)

  useEffect(() => {
    setPolicyDirty(false)
    setExplainResult(null)
    setSelectedStepId(null)
  }, [instance.instance_id])

  useEffect(() => {
    if (instance.state !== 'online') {
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setError('')
    void Promise.all([api.getRouting(instance.alias), api.getRulesCatalog(instance.alias)])
      .then(([r, c]) => {
        if (cancelled) return
        setRouting(r.data)
        setCatalog(c.data)
        setRevision(r.revision)
        if (!policyDirty && typeof r.data.default_policy === 'string') {
          setNextDefault(r.data.default_policy)
          setExplainPolicy(r.data.default_policy)
        }
        if (!policyDirty && (r.data.default_routing_mode === 'client_managed' || r.data.default_routing_mode === 'hub_locked')) {
          setNextRoutingMode(r.data.default_routing_mode)
        }
        if (
          !policyDirty &&
          (r.data.default_group_naming_preset === 'minimal_en' ||
            r.data.default_group_naming_preset === 'professional' ||
            r.data.default_group_naming_preset === 'bilingual_emoji' ||
            r.data.default_group_naming_preset === 'star_wars')
        ) {
          setNextNamingPreset(r.data.default_group_naming_preset)
        }
      })
      .catch(err => {
        if (!cancelled) setError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [instance.instance_id, instance.alias, instance.state, refreshTick, policyDirty])

  const runSearch = async (offset = 0) => {
    setError('')
    try {
      const res = await api.searchRules(instance.alias, {
        set: selectedSet,
        query: searchQuery.trim() || undefined,
        offset,
        limit: 20,
      })
      setSearchResult(res.data)
    } catch (err) {
      setError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
    }
  }

  const runExplain = async (overrideSim?: { enabled?: boolean; final?: 'PROXY' | 'DIRECT'; gfw?: 'PROXY' | 'DIRECT'; cn?: 'PROXY' | 'DIRECT' }) => {
    if (!explainTarget.trim()) return
    setError('')
    try {
      const parsedOverrides = explainOverrides
        .split('\n')
        .map(s => s.trim())
        .filter(Boolean)
      const useSim = overrideSim?.enabled ?? simEnabled
      const group_selection: ExplainGroupSelection | undefined = useSim
        ? {
            final: overrideSim?.final ?? simFinal,
            gfw: overrideSim?.gfw ?? simGfw,
            cn: overrideSim?.cn ?? simCn,
          }
        : undefined
      const res = await api.explainRule(instance.alias, {
        target: explainTarget.trim(),
        policy: explainPolicy,
        ...(parsedOverrides.length > 0 ? { overrides: parsedOverrides } : {}),
        ...(group_selection ? { group_selection } : {}),
      })
      setExplainResult(res.data)
      const trace = res.data.trace as Record<string, unknown> | undefined
      setSelectedStepId(typeof trace?.winner_step_id === 'string' ? trace.winner_step_id : null)
    } catch (err) {
      setError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
    }
  }

  const policies = (routing?.policies as Array<Record<string, unknown>> | undefined) ?? []
  const order = (routing?.canonical_priority_order as string[] | undefined) ?? []
  const activeRelease = catalog?.active as Record<string, unknown> | undefined
  const activeFiles = (activeRelease?.files as Array<Record<string, unknown>> | undefined) ?? []

  const stepStatusLabels = useMemo(
    () => ({
      evaluated: t.stepStatusEvaluated,
      matched: t.stepStatusMatched,
      not_matched: t.stepStatusNotMatched,
      skipped: t.stepStatusSkipped,
      disabled: t.stepStatusDisabled,
      not_evaluated: t.stepStatusNotEvaluated,
      unknown: t.stepStatusUnknown,
      partial: t.stepStatusPartial,
    }),
    [t],
  )

  const traceObj = explainResult?.trace as Record<string, unknown> | undefined
  const hasStructuredTrace = Boolean(traceObj && Array.isArray(traceObj.steps))

  const flowData = useMemo<{
    mode: 'schema' | 'trace'
    steps: DecisionFlowStep[]
    edges: DecisionFlowEdge[]
    terminal: DecisionFlowTerminal | null
  }>(() => {
    if (hasStructuredTrace && traceObj) {
      const rawSteps = traceObj.steps as Array<Record<string, unknown>>
      const rawEdges = (traceObj.edges as Array<Record<string, unknown>> | undefined) ?? []
      const rawTerm = traceObj.terminal as Record<string, unknown> | undefined
      const steps: DecisionFlowStep[] = rawSteps.map((s, idx) => {
        const entry = s.matched_entry
        const entrySummary =
          entry && typeof entry === 'object'
            ? Object.entries(entry as Record<string, unknown>)
                .map(([k, v]) => `${k}: ${String(v)}`)
                .join(', ')
            : entry
              ? String(entry)
              : undefined
        return {
          id: String(s.step_id ?? `step-${idx + 1}`),
          order: typeof s.order === 'number' ? s.order : idx + 1,
          stage: String(s.stage ?? 'rule'),
          kind: String(s.kind ?? 'rule'),
          label: String(s.label ?? s.step_id ?? 'step'),
          status: coerceStepStatus(s.status),
          outcome: typeof s.target_action === 'string' ? s.target_action : undefined,
          matchedSummary: entrySummary,
          reasonCode: typeof s.reason_code === 'string' ? s.reason_code : undefined,
          coverage:
            s.coverage === 'full' || s.coverage === 'partial'
              ? (s.coverage as 'full' | 'partial')
              : undefined,
          metadata: {
            enabled: Boolean(s.enabled),
            policy: String(traceObj.policy_id ?? explainPolicy),
            ruleset_version: String(traceObj.ruleset_version ?? '—'),
          },
        }
      })
      const edges: DecisionFlowEdge[] = rawEdges.map((e, idx) => ({
        id: String(e.edge_id ?? `edge-${idx}`),
        from: String(e.from_step ?? ''),
        to: String(e.to_step ?? ''),
        branch: (e.branch as DecisionFlowEdge['branch']) ?? 'next',
        active: Boolean(e.active),
      }))
      const comp =
        rawTerm?.completeness === 'complete' || rawTerm?.completeness === 'partial'
          ? (rawTerm.completeness as 'complete' | 'partial')
          : 'unknown'
      const terminal: DecisionFlowTerminal = {
        outcome: typeof rawTerm?.outcome === 'string' ? rawTerm.outcome : null,
        label: t.explainMatchChain,
        completeness: comp,
        reasonCode: typeof rawTerm?.reason_code === 'string' ? rawTerm.reason_code : undefined,
        detail: typeof rawTerm?.rule === 'string' ? rawTerm.rule : undefined,
      }
      return { mode: 'trace', steps, edges, terminal }
    }

    // Default Schema mode: authoritative static evaluation chain for the currently selected policy
    const selectedPol =
      policies.find(p => String(p.id) === explainPolicy) ??
      policies[0] ?? {
        id: explainPolicy,
        match_target: explainPolicy.includes('direct') || explainPolicy.includes('blacklist') ? 'DIRECT' : 'PROXY',
        providers: ['private-domain', 'private-ip'],
      }
    const enabledProviders = Array.isArray(selectedPol.providers)
      ? (selectedPol.providers as unknown[]).map(String)
      : ['private-domain', 'private-ip']
    const matchTarget = String(selectedPol.match_target ?? 'PROXY')

    const steps: DecisionFlowStep[] = []
    let ord = 1
    steps.push({
      id: 'schema-overrides',
      order: ord++,
      stage: 'overrides',
      kind: 'override_group',
      label: 'Custom Overrides',
      status: 'evaluated',
      outcome: 'REJECT / DIRECT / PROXY',
      reasonCode: 'canonical_override_priority',
    })
    for (const set of enabledProviders) {
      steps.push({
        id: `schema-${set}`,
        order: ord++,
        stage: 'providers',
        kind: 'rule_set',
        label: set,
        status: 'evaluated',
        outcome: RULE_SET_ACTIONS[set] ?? 'DIRECT',
      })
    }
    for (const set of RULE_SETS) {
      if (enabledProviders.includes(set)) continue
      steps.push({
        id: `schema-disabled-${set}`,
        order: ord++,
        stage: 'providers',
        kind: 'rule_set',
        label: set,
        status: 'disabled',
        outcome: RULE_SET_ACTIONS[set] ?? 'DIRECT',
        reasonCode: 'disabled_in_policy',
      })
    }
    steps.push({
      id: 'schema-match',
      order: ord++,
      stage: 'fallback',
      kind: 'match',
      label: `MATCH,${matchTarget}`,
      status: 'evaluated',
      outcome: matchTarget,
      reasonCode: 'default_fallback',
    })
    const enabledIds = steps.filter(s => s.status !== 'disabled').map(s => s.id)
    const edges: DecisionFlowEdge[] = enabledIds.slice(0, -1).map((from, i) => ({
      id: `schema-edge-${i}`,
      from,
      to: enabledIds[i + 1]!,
      branch: 'next',
      active: false,
    }))
    edges.push({
      id: 'schema-edge-term',
      from: enabledIds[enabledIds.length - 1]!,
      to: '__terminal__',
      branch: 'fallback',
      active: false,
    })
    return {
      mode: 'schema',
      steps,
      edges,
      terminal: {
        outcome: matchTarget,
        label: `${String(selectedPol.id)} MATCH`,
        completeness: 'complete',
      },
    }
  }, [hasStructuredTrace, traceObj, policies, explainPolicy, t])

  return (
    <section className="page-section" aria-labelledby="routing-heading">
      <header className="workspace-header">
        <div>
          <h1 id="routing-heading">{t.routingTitle}</h1>
          <p className="subheading">{t.nonRetroactiveNote}</p>
        </div>
      </header>

      {error && (
        <div className="alert-box danger" role="alert">
          {error}
        </div>
      )}

      {/* Interactive Authoritative Routing Decision Flow & Offline Explain Tester (R15) */}
      <article className="panel" data-testid="routing-decision-flow-panel">
        <header className="panel-head">
          <h2>{t.routingFlowTitle}</h2>
          <span className="muted-text">{t.offlineDisclaimer}</span>
        </header>
        <form
          className="inline-form"
          onSubmit={e => {
            e.preventDefault()
            void runExplain()
          }}
        >
          <input
            type="text"
            placeholder={t.explainTarget}
            value={explainTarget}
            onChange={e => setExplainTarget(e.target.value)}
            data-testid="explain-target-input"
          />
          <select
            value={explainPolicy}
            onChange={e => {
              setExplainPolicy(e.target.value)
              setExplainResult(null)
              setSelectedStepId(null)
            }}
            data-testid="explain-policy-select"
          >
            {policies.length === 0 ? (
              <option value={explainPolicy}>{explainPolicy}</option>
            ) : (
              policies.map(p => (
                <option key={String(p.id)} value={String(p.id)}>
                  {String(p.id)}
                </option>
              ))
            )}
          </select>
          <button type="submit" className="btn primary" data-testid="explain-run-btn">
            <ShieldCheck size={14} /> {t.explainRun}
          </button>
          {explainResult && (
            <button
              type="button"
              className="btn"
              data-testid="explain-clear-btn"
              onClick={() => {
                setExplainResult(null)
                setSelectedStepId(null)
              }}
            >
              <X size={14} /> {t.routingFlowClearBtn}
            </button>
          )}
        </form>

        {/* 008D Interactive Client-Managed Group Simulation Bar (FINAL / GFW / CN) */}
        <div className="routing-sim-bar" data-testid="routing-sim-bar">
          <label className="chip-check">
            <input
              type="checkbox"
              checked={simEnabled}
              data-testid="routing-sim-enable"
              onChange={e => {
                const next = e.target.checked
                setSimEnabled(next)
                if (explainTarget.trim()) void runExplain({ enabled: next })
              }}
            />
            <span>{t.routingSimEnable}</span>
          </label>
          {simEnabled && (
            <div className="inline-actions">
              <div className="btn-group" role="group" aria-label={t.routingSimFinal}>
                <span className="muted-text" style={{ alignSelf: 'center', marginRight: 4 }}>{t.routingSimFinal}:</span>
                {(['PROXY', 'DIRECT'] as const).map(val => (
                  <button
                    key={val}
                    type="button"
                    className={`btn small ${simFinal === val ? 'primary' : 'ghost'}`}
                    data-testid={`sim-final-${val.toLowerCase()}`}
                    onClick={() => {
                      setSimFinal(val)
                      if (explainTarget.trim()) void runExplain({ enabled: true, final: val })
                    }}
                  >
                    {val}
                  </button>
                ))}
              </div>
              <div className="btn-group" role="group" aria-label={t.routingSimGfw}>
                <span className="muted-text" style={{ alignSelf: 'center', marginRight: 4 }}>{t.routingSimGfw}:</span>
                {(['PROXY', 'DIRECT'] as const).map(val => (
                  <button
                    key={val}
                    type="button"
                    className={`btn small ${simGfw === val ? 'primary' : 'ghost'}`}
                    data-testid={`sim-gfw-${val.toLowerCase()}`}
                    onClick={() => {
                      setSimGfw(val)
                      if (explainTarget.trim()) void runExplain({ enabled: true, gfw: val })
                    }}
                  >
                    {val}
                  </button>
                ))}
              </div>
              <div className="btn-group" role="group" aria-label={t.routingSimCn}>
                <span className="muted-text" style={{ alignSelf: 'center', marginRight: 4 }}>{t.routingSimCn}:</span>
                {(['DIRECT', 'PROXY'] as const).map(val => (
                  <button
                    key={val}
                    type="button"
                    className={`btn small ${simCn === val ? 'primary' : 'ghost'}`}
                    data-testid={`sim-cn-${val.toLowerCase()}`}
                    onClick={() => {
                      setSimCn(val)
                      if (explainTarget.trim()) void runExplain({ enabled: true, cn: val })
                    }}
                  >
                    {val}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
        <details className="dc-raw-disclosure">
          <summary>{t.overridesLabel}</summary>
          <textarea
            rows={2}
            style={{ width: '100%', marginTop: 6 }}
            placeholder={t.routingFlowOverridesPlaceholder}
            value={explainOverrides}
            onChange={e => setExplainOverrides(e.target.value)}
            data-testid="explain-overrides-input"
          />
        </details>

        {explainResult && !hasStructuredTrace && (
          <div className="banner info" role="status">
            {t.routingFlowLegacyNotice}
          </div>
        )}
        {explainResult && explainResult.coverage === 'partial' && (
          <div className="banner warn" role="status" data-testid="explain-partial-warning">
            {t.routingFlowPartialNotice}
          </div>
        )}

        <DecisionFlow
          title={`${t.routingFlowTitle} · ${explainPolicy}`}
          mode={flowData.mode}
          modeLabel={flowData.mode === 'trace' ? t.routingFlowModeTrace : t.routingFlowModeSchema}
          steps={flowData.steps}
          edges={flowData.edges}
          terminal={flowData.terminal}
          selectedStepId={selectedStepId}
          onSelectStep={step => setSelectedStepId(step?.id ?? null)}
          statusLabels={stepStatusLabels}
          listToggleLabel={t.routingFlowListToggle}
          diagramToggleLabel={t.routingFlowDiagramToggle}
          inspectorTitle={t.routingFlowInspectorTitle}
        />

        {explainResult && (
          <div className="result-box" data-testid="explain-result">
            <div className="explain-chain">
              <div className="explain-step">
                <strong>{t.explainMatchChain}</strong>
                <span className={`pill ${explainResult.decision ? 'good' : 'warn'}`}>
                  {String(explainResult.decision ?? 'null (partial/unknown)')}
                </span>
              </div>
              <div className="explain-step">
                <span>
                  {String(explainResult.target ?? explainTarget)} ({String(explainResult.kind ?? 'domain')}) ·{' '}
                  {String(explainResult.policy ?? '—')}
                </span>
                <code>
                  {String(explainResult.rule ?? '—')} · {String(explainResult.coverage ?? 'full')}
                </code>
              </div>
            </div>
            <p className="dc-muted">{t.explainLimitationNote}</p>
            <details className="dc-raw-disclosure">
              <summary>{t.rawDiagnosticsLabel}</summary>
              <pre className="code-block">{JSON.stringify(explainResult, null, 2)}</pre>
            </details>
          </div>
        )}
      </article>

      {preferences && (
        <GeoMapSection
          instance={instance}
          allInstances={allInstances.length > 0 ? allInstances : [instance]}
          telemetrySnapshot={telemetrySnapshot}
          preferences={preferences}
          effectiveMotion={effectiveMotion}
          locale={locale}
          canSavePrefs={Boolean(onSavePreferences)}
          onSavePreferences={onSavePreferences}
          title={locale === 'zh-CN' ? '全球路由出口与流量跳转图' : 'Global Routing Egress & Traffic Hop Map'}
          height={290}
        />
      )}

      <div className="two-col-grid">
        <article className="panel">
          <h2>{t.namingPresetDefaultCard}</h2>
          <p>
            {t.currentPolicyLabel}: <code>{String(routing?.default_policy ?? (loading ? t.loading : '—'))}</code> ·{' '}
            {t.routingModeLabel}: <strong>{translateStatus(String(routing?.default_routing_mode ?? 'client_managed'), t)}</strong> ·{' '}
            {t.namingPresetLabel}: <strong>{translateStatus(String(routing?.default_group_naming_preset ?? 'minimal_en'), t)}</strong>
          </p>
          {writable && (
            <form
              className="stack-form"
              onSubmit={e => {
                e.preventDefault()
                onPlan({
                  alias: instance.alias,
                  action: 'routing.set_default',
                  ifRevision: revision || undefined,
                  payload: {
                    policy: nextDefault,
                    routing_mode: nextRoutingMode,
                    group_naming_preset: nextNamingPreset,
                  },
                  title: t.changeDefaultPolicy,
                })
              }}
            >
              <div className="inline-form">
                <select
                  value={nextDefault}
                  onChange={e => {
                    setPolicyDirty(true)
                    setNextDefault(e.target.value)
                  }}
                  data-testid="default-policy-select"
                >
                  {policies.map(p => (
                    <option key={String(p.id)} value={String(p.id)}>
                      {String(p.id)} (MATCH → {String(p.match_target)})
                    </option>
                  ))}
                </select>
                <select
                  value={nextRoutingMode}
                  onChange={e => {
                    setPolicyDirty(true)
                    setNextRoutingMode(e.target.value as RoutingMode)
                  }}
                  data-testid="default-routing-mode-select"
                >
                  <option value="client_managed">{t.routingModeClientManaged}</option>
                  <option value="hub_locked">{t.routingModeHubLocked}</option>
                </select>
                <select
                  value={nextNamingPreset}
                  onChange={e => {
                    setPolicyDirty(true)
                    setNextNamingPreset(e.target.value as GroupNamingPreset)
                  }}
                  data-testid="default-naming-preset-select"
                >
                  <option value="minimal_en">{t.namingPresetMinimalEn}</option>
                  <option value="professional">{t.namingPresetProfessional}</option>
                  <option value="bilingual_emoji">{t.namingPresetBilingualEmoji}</option>
                  <option value="star_wars">{t.namingPresetStarWars}</option>
                </select>
                <button type="submit" className="btn primary" data-testid="save-default-policy-btn">
                  {t.changeDefaultPolicy}
                </button>
              </div>
              <div className="naming-preset-preview" data-testid="default-naming-preview">
                <span className="muted-text">{t.namingPresetPreviewLabel}:</span>{' '}
                <code>{NAMING_PRESET_PREVIEW[nextNamingPreset].proxy}</code> ·{' '}
                <code>{NAMING_PRESET_PREVIEW[nextNamingPreset].final}</code> ·{' '}
                <code>{NAMING_PRESET_PREVIEW[nextNamingPreset].gfw}</code> ·{' '}
                <code>{NAMING_PRESET_PREVIEW[nextNamingPreset].cn}</code> ·{' '}
                <code>{NAMING_PRESET_PREVIEW[nextNamingPreset].fallback}</code>
              </div>
            </form>
          )}
          {order.length > 0 && (
            <>
              <h3>{t.canonicalOrderTitle}</h3>
              <ol className="plain-ordered">
                {order.map((step, i) => (
                  <li key={i}>{step}</li>
                ))}
              </ol>
            </>
          )}
        </article>

        <article className="panel">
          <h2>{t.ruleCatalogTitle}</h2>
          <dl className="kv-list">
            <div><dt>{t.activeIdLabel}</dt><dd><code>{String(activeRelease?.id ?? '—')}</code></dd></div>
            <div><dt>{t.sourceLabel}</dt><dd><code>{String(activeRelease?.source ?? '—')}</code></dd></div>
            <div><dt>{t.version}</dt><dd><code>{String(activeRelease?.version ?? '—')}</code></dd></div>
            <div><dt>{t.stagedLabel}</dt><dd><code>{String((catalog?.staged as Record<string, unknown> | undefined)?.id ?? t.noneValue)}</code></dd></div>
            <div><dt>{t.previousRollbackLabel}</dt><dd><code>{String((catalog?.previous as Record<string, unknown> | undefined)?.id ?? t.noneValue)}</code></dd></div>
          </dl>
          {writable && (
            <div className="inline-actions">
              <button
                type="button"
                className="btn primary"
                onClick={() =>
                  onPlan({
                    alias: instance.alias,
                    action: 'rules.refresh',
                    ifRevision: revision || undefined,
                    payload: {},
                    title: t.refreshPinnedRules,
                  })
                }
              >
                <RefreshCw size={14} /> {t.refreshPinnedRules}
              </button>
              <button
                type="button"
                className="btn"
                onClick={() =>
                  onPlan({
                    alias: instance.alias,
                    action: 'rules.rollback',
                    ifRevision: revision || undefined,
                    payload: {},
                    title: t.rollbackRules,
                  })
                }
              >
                <RotateCcw size={14} /> {t.rollbackRules}
              </button>
            </div>
          )}
          {activeFiles.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>{t.colSet}</th>
                    <th>{t.colBytes}</th>
                    <th>SHA-256</th>
                  </tr>
                </thead>
                <tbody>
                  {activeFiles.map(f => (
                    <tr key={String(f.set)}>
                      <td><code>{String(f.set)}</code></td>
                      <td>{String(f.bytes)}</td>
                      <td><code className="mono-sub">{String(f.sha256).slice(0, 20)}…</code></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </article>
      </div>

      {/* Rule Browser (full-width clean panel; Explain integrated above with DecisionFlow) */}
      <article className="panel">
        <h2>{t.ruleBrowserTitle}</h2>
        <form
          className="inline-form"
          onSubmit={e => {
            e.preventDefault()
            void runSearch(0)
          }}
        >
          <select value={selectedSet} onChange={e => setSelectedSet(e.target.value)} data-testid="rule-set-select">
            {RULE_SETS.map(s => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
          <input
            type="text"
            placeholder={t.searchPlaceholder}
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            data-testid="rule-search-input"
          />
          <button type="submit" className="btn primary" data-testid="rule-search-btn">
            <Search size={14} /> {t.searchBtn}
          </button>
        </form>
        {searchResult && (
          <div className="result-box" data-testid="rule-search-results">
            <p className="muted-text">
              {t.totalMatchedLabel}: <strong>{String(searchResult.total)}</strong> · {t.setLabel}:{' '}
              <code>{String(searchResult.set)}</code>
            </p>
            <ul className="plain-list mono-list">
              {((searchResult.entries as Array<Record<string, unknown>>) ?? []).map((entry, idx) => (
                <li key={idx}>
                  <code>
                    {String(entry.kind)}:{' '}
                    {entry.value ? String(entry.value) : `${String(entry.from)} - ${String(entry.to)}`}
                  </code>
                </li>
              ))}
            </ul>
            {typeof searchResult.next_offset === 'number' && (
              <button
                type="button"
                className="btn small"
                onClick={() => void runSearch(searchResult.next_offset as number)}
              >
                {t.nextPageBtn}
              </button>
            )}
          </div>
        )}
      </article>

      {/* Stage & Activate operator manifest (collapsible to keep main policy/browser/explain above fold) */}
      {writable && (
        <details className="panel collapsible-panel">
          <summary>{t.stageRules} / {t.activateRules}</summary>
          <div className="two-col-grid">
            <form
              className="stack-form"
              onSubmit={e => {
                e.preventDefault()
                if (!stageDir.trim() || !stageManifest.trim()) return
                onPlan({
                  alias: instance.alias,
                  action: 'rules.stage',
                  ifRevision: revision || undefined,
                  payload: { directory: stageDir.trim(), manifest: stageManifest.trim() },
                  title: t.stageRules,
                })
              }}
            >
              <label>
                <span>{t.verifiedRulesDirLabel}</span>
                <input type="text" value={stageDir} onChange={e => setStageDir(e.target.value)} />
              </label>
              <label>
                <span>{t.operatorManifestLabel}</span>
                <input type="text" value={stageManifest} onChange={e => setStageManifest(e.target.value)} />
              </label>
              <button type="submit" className="btn" disabled={!stageDir.trim() || !stageManifest.trim()}>
                {t.stageRules}
              </button>
            </form>
            <form
              className="stack-form"
              onSubmit={e => {
                e.preventDefault()
                if (!activateId.trim()) return
                onPlan({
                  alias: instance.alias,
                  action: 'rules.activate',
                  ifRevision: revision || undefined,
                  payload: { id: activateId.trim() },
                  title: t.activateRules,
                })
              }}
            >
              <label>
                <span>{t.stagedCandidateIdLabel}</span>
                <input type="text" value={activateId} onChange={e => setActivateId(e.target.value)} />
              </label>
              <button type="submit" className="btn primary" disabled={!activateId.trim()}>
                {t.activateRules}
              </button>
            </form>
          </div>
        </details>
      )}
    </section>
  )
}
