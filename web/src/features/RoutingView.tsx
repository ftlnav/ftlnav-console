import { useEffect, useState } from 'react'
import { RefreshCw, RotateCcw, Search, ShieldCheck } from 'lucide-react'
import { api, ApiError, type InstanceSummary } from '../api/client.ts'
import type { PendingOperationRequest } from '../components/OperationModal.tsx'
import type { ConsoleMessages } from '../i18n/messages.ts'

interface Props {
  instance: InstanceSummary
  canWrite: boolean
  refreshTick: number
  t: ConsoleMessages
  onPlan: (req: PendingOperationRequest) => void
}

const RULE_SETS = ['private-domain', 'private-ip', 'cn-domain', 'cn-ip', 'gfw-domain'] as const

export function RoutingView({ instance, canWrite, refreshTick, t, onPlan }: Props) {
  const [routing, setRouting] = useState<Record<string, unknown> | null>(null)
  const [catalog, setCatalog] = useState<Record<string, unknown> | null>(null)
  const [revision, setRevision] = useState('')
  const [nextDefault, setNextDefault] = useState('cn-whitelist-v1')
  const [selectedSet, setSelectedSet] = useState<string>('cn-domain')
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResult, setSearchResult] = useState<Record<string, unknown> | null>(null)
  const [explainTarget, setExplainTarget] = useState('example.com')
  const [explainPolicy, setExplainPolicy] = useState('cn-whitelist-v1')
  const [explainResult, setExplainResult] = useState<Record<string, unknown> | null>(null)
  const [stageDir, setStageDir] = useState('')
  const [stageManifest, setStageManifest] = useState('')
  const [activateId, setActivateId] = useState('')
  const [error, setError] = useState('')

  const writable = canWrite && instance.write_supported

  const [policyDirty, setPolicyDirty] = useState(false)

  useEffect(() => {
    setPolicyDirty(false)
  }, [instance.instance_id])

  useEffect(() => {
    if (instance.state !== 'online') return
    let cancelled = false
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
      })
      .catch(err => {
        if (!cancelled) setError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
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

  const runExplain = async () => {
    if (!explainTarget.trim()) return
    setError('')
    try {
      const res = await api.explainRule(instance.alias, {
        target: explainTarget.trim(),
        policy: explainPolicy,
      })
      setExplainResult(res.data)
    } catch (err) {
      setError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err))
    }
  }

  const policies = (routing?.policies as Array<Record<string, unknown>> | undefined) ?? []
  const order = (routing?.canonical_priority_order as string[] | undefined) ?? []
  const activeRelease = catalog?.active as Record<string, unknown> | undefined
  const activeFiles = (activeRelease?.files as Array<Record<string, unknown>> | undefined) ?? []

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

      <div className="two-col-grid">
        <article className="panel">
          <h2>{t.defaultPolicyCard}</h2>
          <p>
            {t.currentPolicyLabel}: <code>{String(routing?.default_policy ?? '—')}</code>
          </p>
          {writable && (
            <form
              className="inline-form"
              onSubmit={e => {
                e.preventDefault()
                onPlan({
                  alias: instance.alias,
                  action: 'routing.set_default',
                  ifRevision: revision || undefined,
                  payload: { policy: nextDefault },
                  title: t.changeDefaultPolicy,
                })
              }}
            >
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
              <button type="submit" className="btn primary" data-testid="save-default-policy-btn">
                {t.changeDefaultPolicy}
              </button>
            </form>
          )}
          <h3>{t.canonicalOrderTitle}</h3>
          <ol className="plain-ordered">
            {order.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </ol>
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

      {/* Browse & Search + Offline Explain */}
      <div className="two-col-grid">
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

        <article className="panel">
          <h2>{t.ruleExplainTitle}</h2>
          <p className="muted-text">{t.offlineDisclaimer}</p>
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
            <select value={explainPolicy} onChange={e => setExplainPolicy(e.target.value)}>
              {policies.map(p => (
                <option key={String(p.id)} value={String(p.id)}>
                  {String(p.id)}
                </option>
              ))}
            </select>
            <button type="submit" className="btn primary" data-testid="explain-run-btn">
              <ShieldCheck size={14} /> {t.explainRun}
            </button>
          </form>
          {explainResult && (
            <div className="result-box" data-testid="explain-result">
              <div className="explain-chain">
                <div className="explain-step">
                  <strong>{t.explainMatchChain}</strong>
                  <span className="pill good">
                    {String(explainResult.decision ?? explainResult.action ?? explainResult.match_target ?? '—')}
                  </span>
                </div>
                <div className="explain-step">
                  <span>
                    {String(explainResult.target ?? explainTarget)} ({String(explainResult.kind ?? 'domain')}) ·{' '}
                    {String(explainResult.policy ?? '—')}
                  </span>
                  <code>
                    {String(explainResult.source ?? 'rules')} · {String(explainResult.version ?? '—')}
                  </code>
                </div>
                {Array.isArray(explainResult.matches) &&
                  (explainResult.matches as Array<Record<string, unknown>>).map((m, idx) => (
                    <div key={`m-${idx}`} className="explain-step">
                      <span>
                        #{idx + 1} · {String(m.set ?? 'rule-set')} ({m.enabled ? t.enabled : t.disabled})
                      </span>
                      <code>
                        {typeof m.entry === 'string'
                          ? m.entry
                          : m.entry && typeof m.entry === 'object'
                            ? Object.entries(m.entry as Record<string, unknown>)
                                .map(([k, v]) => `${k}: ${String(v)}`)
                                .join(', ')
                            : '—'}{' '}
                        · {String(m.coverage ?? 'full')}
                      </code>
                    </div>
                  ))}
                {Array.isArray(explainResult.steps ?? explainResult.matched_rules ?? explainResult.trace) &&
                  ((explainResult.steps ?? explainResult.matched_rules ?? explainResult.trace) as Array<Record<string, unknown>>).map(
                    (step, idx) => (
                      <div key={`s-${idx}`} className="explain-step">
                        <span>
                          #{idx + 1} · {String(step.rule ?? step.set ?? step.source ?? 'rule')}
                        </span>
                        <code>{String(step.action ?? step.target ?? step.matched ?? '—')}</code>
                      </div>
                    ),
                  )}
                {(explainResult.rule !== undefined || explainResult.matched_rule !== undefined) && (
                  <div className="explain-step">
                    <span>
                      {t.sourceLabel}: {String(explainResult.source ?? explainResult.rule_set ?? 'policy')} ·{' '}
                      {String(explainResult.coverage ?? 'full')}
                    </span>
                    <code>{String(explainResult.rule ?? explainResult.matched_rule)}</code>
                  </div>
                )}
              </div>
              <p className="dc-muted">{t.explainLimitationNote}</p>
              <details className="dc-raw-disclosure">
                <summary>{t.rawDiagnosticsLabel}</summary>
                <pre className="code-block">{JSON.stringify(explainResult, null, 2)}</pre>
              </details>
            </div>
          )}
        </article>
      </div>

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
