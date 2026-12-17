import React, { useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './style.css'

type Product = 'hub' | 'outpost'
type Registry = { alias: string, product: Product, instance_id: string }
type User = { id: string, name: string, disabled: boolean, deleting: boolean }
type Device = { id: string, user_id: string, name: string, disabled: boolean, revoked: boolean }
type Subscription = { id: string, device_id: string, phase: string, expires_at: string | null, expired: boolean, policy: string, enabled: boolean, binding_count: number }
type Endpoint = { id: string, pair_id: string | null, label: string, protocol: string, host: string, port: number, health: string }
type Core = { endpoint_id: string, engine: string, pid: number | null, status: string }
type Certificate = { role: string, status: string, expires_at: string | null }
type Pair = { id: string, peer_id: string, status: string, desired_revision: number | null, acknowledged_revision: number | null, last_seen: string | null, revocation_confirmed: boolean, grant: { id: string, enabled: boolean, expires_at: string | null, max_authorizations: number, endpoint_count: number } | null }
type Snapshot = {
  version: number, product: Product, instance_id: string, name: string, product_version: string,
  observed_at: string, health: string, capabilities: string[], next_offset: number | null,
  resources: { source: string, rss_bytes: number | null, cpu_ticks: number | null, pid: number | null },
  users: User[], devices: Device[], subscriptions: Subscription[],
  policy: { default_policy: string, source: string | null, updated_at: string | null, status: string, rule_count: number } | null,
  endpoints: Endpoint[], cores: Core[], beacon: { mode: string, status: string, port: number | null, server_name: string | null } | null,
  certificates: Certificate[], pairs: Pair[]
}
type Result = { state: 'loading' | 'online' | 'offline' | 'api_unavailable' | 'api_error' | 'no_v1_reply' | 'not_supported' | 'wrong_instance', data?: Snapshot, error?: string }
type View = 'overview' | 'hub' | 'outpost' | 'federation' | 'diagnostics'
type Lang = 'zh' | 'en'

const words = {
  zh: {
    overview: '实例概览', hub: 'Hub 管理', outpost: 'Outpost 端点', federation: '联邦关系', diagnostics: '健康与诊断',
    subtitle: '本机只读控制台', refresh: '刷新状态', logout: '退出', updated: '最近观测', local: '本机', service: '服务',
    users: '用户', devices: '逻辑设备', subscriptions: '订阅', endpoints: '端点', pairs: '配对', cores: '代理核心',
    noInstances: '尚未声明实例', noInstancesBody: '请在启动 Console 时指定本机实例。', unavailable: '暂无可用数据',
    offline: '服务离线', apiUnavailable: '本机接口不可用', apiError: '本机接口响应异常', unsupported: '版本暂不支持', wrong: '实例身份不匹配', loading: '正在读取',
    login: '本机会话登录', code: '一次性登录码', signIn: '进入 Console', loginHelp: '从启动 Console 的终端读取一次性登录码。',
    loginError: '登录码无效或已过期。', version: '版本', status: '状态', name: '名称', expiry: '有效期', never: '无期限',
    policy: '策略', source: '来源', rules: '规则数', enabled: '启用', disabled: '停用', current: '当前',
    host: '地址', port: '端口', protocol: '协议', engine: '核心', pid: '进程 ID', beacon: 'Beacon 目标',
    certificates: '证书', grants: '授权', sync: '同步', desired: '期望修订', acknowledged: '已确认修订',
    lastSeen: '最近同步', resource: '资源观测', rss: '内存 RSS', cpu: 'CPU ticks', freshness: '观测时间',
    capabilities: '接口能力', noData: '该区域暂无记录', unknown: '未知', notSupported: '不支持',
    suspended: '暂停', revoked: '撤销', expired: '到期', active: '有效', health: '健康', pagination: '还有后续记录',
    readOnly: '只读视图', connect: '本机实例状态', syncNote: '以下状态来自各产品的本机管理接口',
  },
  en: {
    overview: 'Overview', hub: 'Hub', outpost: 'Outpost', federation: 'Federation', diagnostics: 'Health & diagnostics',
    subtitle: 'Local read-only console', refresh: 'Refresh state', logout: 'Log out', updated: 'Last observed', local: 'Local', service: 'Service',
    users: 'Users', devices: 'Logical devices', subscriptions: 'Subscriptions', endpoints: 'Endpoints', pairs: 'Pairings', cores: 'Proxy cores',
    noInstances: 'No instances declared', noInstancesBody: 'Declare local instances when starting Console.', unavailable: 'No available data',
    offline: 'Service offline', apiUnavailable: 'Local API unavailable', apiError: 'Local API response error', unsupported: 'Version unsupported', wrong: 'Instance identity mismatch', loading: 'Reading state',
    login: 'Local session sign in', code: 'One-time login code', signIn: 'Open Console', loginHelp: 'Read the one-time code from the terminal that started Console.',
    loginError: 'Invalid or expired code.', version: 'Version', status: 'Status', name: 'Name', expiry: 'Expires', never: 'Never expires',
    policy: 'Policy', source: 'Source', rules: 'Rule count', enabled: 'Enabled', disabled: 'Disabled', current: 'Current',
    host: 'Host', port: 'Port', protocol: 'Protocol', engine: 'Engine', pid: 'Process ID', beacon: 'Beacon target',
    certificates: 'Certificates', grants: 'Grants', sync: 'Sync', desired: 'Desired revision', acknowledged: 'Acknowledged revision',
    lastSeen: 'Last sync', resource: 'Resource observation', rss: 'Memory RSS', cpu: 'CPU ticks', freshness: 'Observed at',
    capabilities: 'API capabilities', noData: 'No records in this section', unknown: 'Unknown', notSupported: 'Not supported',
    suspended: 'Suspended', revoked: 'Revoked', expired: 'Expired', active: 'Active', health: 'Health', pagination: 'More records available',
    readOnly: 'Read-only view', connect: 'Local instance state', syncNote: 'Status comes from each product’s local management API',
  }
}

async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...options })
  const body = await response.json()
  if (!response.ok) {
    const silent = body.error === 'not_supported' && body.reason === 'no_v1_reply'
    throw Object.assign(new Error(silent ? 'no_v1_reply' : body.error || 'request_failed'), { status: response.status })
  }
  return body as T
}

function shortId(value: string) { return value.length > 15 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value }
function niceDate(value: string | null | undefined, lang: Lang, fallback: string) {
  if (!value) return fallback
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? fallback : new Intl.DateTimeFormat(lang === 'zh' ? 'zh-CN' : 'en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(date) + ' UTC'
}
function serviceHealth(snapshot: Snapshot) {
  const time = Date.parse(snapshot.observed_at)
  return Number.isFinite(time) && Date.now() - time > 60000 ? 'stale' : snapshot.health
}
function healthText(value: string, lang: Lang) {
  const map: Record<string, [string, string]> = { ready: ['正常', 'Ready'], degraded: ['降级', 'Degraded'], unknown: ['未知', 'Unknown'], active: ['有效', 'Active'], suspended: ['暂停', 'Suspended'], revoked: ['撤销', 'Revoked'], expired: ['到期', 'Expired'], unavailable: ['不可用', 'Unavailable'], stale: ['过期观测', 'Stale'], no_v1_reply: ['版本不支持或连接中断，未收到 v1 响应', 'Version unsupported or connection interrupted. No v1 reply.'], not_supported: ['不支持', 'Not supported'], api_unavailable: ['本机接口不可用', 'Local API unavailable'], api_error: ['本机接口响应异常', 'Local API response error'], offline: ['服务离线', 'Service offline'], wrong_instance: ['实例身份不匹配', 'Instance identity mismatch'], loading: ['正在读取', 'Reading state'] }
  return map[value]?.[lang === 'zh' ? 0 : 1] ?? value
}
function Pill({ value, lang }: { value: string, lang: Lang }) {
  return <span className={`pill ${value === 'ready' || value === 'active' ? 'good' : ['revoked', 'unavailable', 'offline', 'api_error'].includes(value) ? 'bad' : 'muted'}`}>{healthText(value, lang)}</span>
}
function Icon({ name }: { name: View }) {
  const paths: Record<View, React.ReactNode> = {
    overview: <><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></>,
    hub: <><circle cx="12" cy="5" r="2"/><circle cx="5" cy="19" r="2"/><circle cx="19" cy="19" r="2"/><path d="M12 7v6M6.8 17.4l5.2-4.4 5.2 4.4"/></>,
    outpost: <><path d="M12 2 4 6v6c0 5.1 3.2 8.5 8 10 4.8-1.5 8-4.9 8-10V6z"/><path d="M9 12h6M12 9v6"/></>,
    federation: <><circle cx="5" cy="12" r="2"/><circle cx="19" cy="6" r="2"/><circle cx="19" cy="18" r="2"/><path d="m7 11 10-4M7 13l10 4"/></>,
    diagnostics: <><path d="M2 12h4l3-6 4 12 3-6h6"/></>,
  }
  return <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>
}
function Empty({ title, detail }: { title: string, detail?: string }) { return <div className="empty"><div className="empty-mark">◇</div><strong>{title}</strong>{detail && <span>{detail}</span>}</div> }
function Section({ eyebrow, title, children, aside }: { eyebrow?: string, title: string, children: React.ReactNode, aside?: React.ReactNode }) { return <section className="panel"><div className="panel-heading"><div>{eyebrow && <div className="eyebrow">{eyebrow}</div>}<h2>{title}</h2></div>{aside}</div>{children}</section> }
function Row({ label, value }: { label: string, value: React.ReactNode }) { return <div className="field-row"><span>{label}</span><strong>{value}</strong></div> }
function ServiceCard({ instance, result, lang, onSelect }: { instance: Registry, result: Result | undefined, lang: Lang, onSelect: () => void }) {
  const w = words[lang]
  const state = result?.state || 'loading'
  const data = result?.data
  const label = state === 'no_v1_reply' ? healthText(state, lang) : state === 'offline' ? w.offline : state === 'api_unavailable' ? w.apiUnavailable : state === 'api_error' ? w.apiError : state === 'not_supported' ? w.unsupported : state === 'wrong_instance' ? w.wrong : state === 'loading' ? w.loading : healthText(data ? serviceHealth(data) : 'unknown', lang)
  return <button className="service-card" onClick={onSelect}><div className="service-top"><span className={`service-symbol ${instance.product}`}>{instance.product === 'hub' ? 'H' : 'O'}</span><span className={`state-dot ${state === 'online' && data ? serviceHealth(data) : state}`}/></div><h3>{data?.name || instance.alias}</h3><div className="mono subtle">{instance.alias} · {instance.product.toUpperCase()}</div><div className="service-bottom"><span>{label}</span><span>{data?.product_version || '—'}</span></div></button>
}
function App() {
  const [lang, setLang] = useState<Lang>(() => localStorage.getItem('ftlnav_lang') === 'en' ? 'en' : 'zh')
  const [view, setView] = useState<View>('overview')
  const [registry, setRegistry] = useState<Registry[]>([])
  const [results, setResults] = useState<Record<string, Result>>({})
  const [signed, setSigned] = useState(false)
  const [code, setCode] = useState('')
  const [loginError, setLoginError] = useState(false)
  const [selected, setSelected] = useState<string>('')
  const [refreshing, setRefreshing] = useState(false)
  const [tick, setTick] = useState(0)
  const w = words[lang]
  const online = useMemo(() => registry.filter(i => results[i.alias]?.state === 'online'), [registry, results])

  useEffect(() => { localStorage.setItem('ftlnav_lang', lang); document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en' }, [lang])
  useEffect(() => {
    let cancelled = false
    api<{instances: Registry[]}>('/api/instances').then(data => { if (!cancelled) { setRegistry(data.instances); setSigned(true) } }).catch(() => { if (!cancelled) setSigned(false) })
    return () => { cancelled = true }
  }, [])
  useEffect(() => {
    if (!signed) return
    let cancelled = false
    const read = async () => {
      setRefreshing(true)
      const entries = await Promise.all(registry.map(async instance => {
        try { const r = await api<{snapshot: Snapshot}>(`/api/instances/${encodeURIComponent(instance.alias)}/snapshot`); return [instance.alias, { state: 'online', data: r.snapshot }] as const }
        catch (error) { const code = (error as Error).message; if ((error as {status?:number}).status === 401) setSigned(false); const state = code === 'no_v1_reply' || code === 'not_supported' || code === 'wrong_instance' || code === 'api_unavailable' ? code : ['invalid_response','invalid_request','too_large','state_not_owned','socket_not_owned'].includes(code) ? 'api_error' : 'offline'; return [instance.alias, { state, error: code }] as const }
      }))
      if (!cancelled) { setResults(Object.fromEntries(entries)); setRefreshing(false) }
    }
    void read()
    const timer = window.setInterval(read, 15000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [signed, registry, tick])
  async function signIn(event: React.FormEvent) {
    event.preventDefault(); setLoginError(false)
    try { await api('/api/login', { method: 'POST', headers: { 'content-type': 'application/json', Origin: location.origin }, body: JSON.stringify({ code }) }); const r = await api<{instances: Registry[]}>('/api/instances'); setCode(''); setRegistry(r.instances); setSigned(true) }
    catch { setLoginError(true) }
  }
  async function logOut() { await api('/api/logout', { method: 'POST', headers: { Origin: location.origin } }).catch(() => {}); setSigned(false); setResults({}) }
  function status(i: Registry) { return results[i.alias]?.data }
  const chosen = registry.find(i => i.alias === selected) || registry[0]
  const selectedSnapshot = chosen && status(chosen)
  const hubs = online.filter(i => i.product === 'hub').map(i => ({ i, s: status(i)! }))
  const outposts = online.filter(i => i.product === 'outpost').map(i => ({ i, s: status(i)! }))
  const latestObservation = online.map(i => status(i)?.observed_at).filter((v): v is string => !!v).sort().at(-1)
  const allPairs = online.flatMap(i => (status(i)?.pairs || []).map(p => ({ instance: i, pair: p })))
  if (!signed) return <div className="login-page"><div className="login-aurora"/><div className="login-card"><div className="brand-mark">F<span>／</span>N</div><div className="eyebrow">FTL NAVIGATION · CONSOLE</div><h1>{w.login}</h1><p>{w.loginHelp}</p><form onSubmit={signIn}><label htmlFor="code">{w.code}</label><input id="code" type="password" value={code} onChange={e => setCode(e.target.value)} required autoComplete="one-time-code" spellCheck={false}/>{loginError && <div className="form-error">{w.loginError}</div>}<button type="submit" className="primary">{w.signIn} <span>↗</span></button></form><button className="language" onClick={() => setLang(lang === 'zh' ? 'en' : 'zh')}>{lang === 'zh' ? 'English' : '中文'}</button></div></div>
  return <div className="shell">
    <aside className="sidebar"><div className="brand"><div className="brand-mark small">F<span>／</span>N</div><div><strong>FTL NAV</strong><small>CONSOLE</small></div></div><div className="nav-caption">WORKSPACE</div><nav aria-label="Main navigation">{(['overview', 'hub', 'outpost', 'federation', 'diagnostics'] as View[]).map(name => <button key={name} className={`nav-item ${view === name ? 'selected' : ''}`} onClick={() => setView(name)}><Icon name={name}/><span>{w[name]}</span></button>)}</nav><div className="sidebar-bottom"><div className="sidebar-signal"><i/>{w.local} · {w.readOnly}</div><div className="sidebar-meta">ALPHA 01 / LOCAL ADMIN API V1</div></div></aside>
    <div className="main-area"><header className="topbar"><div className="breadcrumb">FTL NAV <span>/</span> {w[view]}</div><div className="top-actions"><button className="text-button" onClick={() => setLang(lang === 'zh' ? 'en' : 'zh')}>{lang === 'zh' ? 'EN' : '中文'}</button><button className="text-button" onClick={() => setTick(tick + 1)} disabled={refreshing}>{w.refresh} <span className={refreshing ? 'spin' : ''}>↻</span></button><button className="text-button" onClick={logOut}>{w.logout}</button></div></header><main className="content"><div className="page-title"><div><div className="eyebrow">FTL NAVIGATION / OPERATIONS</div><h1>{w[view]}</h1><p>{view === 'overview' ? w.subtitle : w.syncNote}</p></div><div className="page-badge"><span className="pulse"/>{w.readOnly}</div></div>
      {view === 'overview' && <><div className="overview-strip"><div><span>{w.service}</span><strong>{registry.length}</strong><small>{w.local}</small></div><div><span>HUB</span><strong>{registry.filter(i => i.product === 'hub').length}</strong><small>{online.filter(i => i.product === 'hub').length} {healthText('ready',lang)}</small></div><div><span>OUTPOST</span><strong>{registry.filter(i => i.product === 'outpost').length}</strong><small>{online.filter(i => i.product === 'outpost').length} {healthText('ready',lang)}</small></div><div><span>{w.pairs}</span><strong>{allPairs.length}</strong><small>{w.sync}</small></div></div><Section eyebrow="LOCAL INVENTORY" title={w.connect} aside={<span className="subtle">{w.updated} · {niceDate(latestObservation,lang,w.unknown)}</span>}>{registry.length ? <div className="service-grid">{registry.map(i => <ServiceCard key={i.alias} instance={i} result={results[i.alias]} lang={lang} onSelect={() => {setSelected(i.alias); setView(i.product)}} />)}</div> : <Empty title={w.noInstances} detail={w.noInstancesBody}/>}</Section></>}
      {view === 'hub' && <>{hubs.length ? hubs.map(({ i, s }) => <div key={i.alias} className="stack"><div className="instance-title"><span className="service-symbol hub">H</span><div><h2>{s.name}</h2><span>{i.alias} · {shortId(s.instance_id)}</span></div><Pill value={serviceHealth(s)} lang={lang}/></div><div className="two-column"><Section eyebrow="IDENTITIES" title={`${w.users} · ${s.users.length}`}><div className="entity-list">{s.users.length ? s.users.map(u => <div className="entity" key={u.id}><div className="avatar">{u.name.slice(0,1).toUpperCase()}</div><div><strong>{u.name}</strong><small className="mono">{shortId(u.id)}</small></div><Pill value={u.disabled ? 'suspended' : 'active'} lang={lang}/></div>) : <Empty title={w.noData}/>}</div></Section><Section eyebrow="ACCESS" title={`${w.devices} · ${s.devices.length}`}><div className="entity-list">{s.devices.length ? s.devices.map(d => <div className="entity" key={d.id}><span className="entity-icon">▣</span><div><strong>{d.name}</strong><small className="mono">{shortId(d.id)}</small></div><Pill value={d.revoked ? 'revoked' : d.disabled ? 'suspended' : 'active'} lang={lang}/></div>) : <Empty title={w.noData}/>}</div></Section></div><Section eyebrow="SUBSCRIPTION LIFECYCLE" title={`${w.subscriptions} · ${s.subscriptions.length}`}>{s.subscriptions.length ? <div className="table-wrap"><table><thead><tr><th>ID</th><th>{w.status}</th><th>{w.policy}</th><th>{w.expiry}</th><th>{w.enabled}</th></tr></thead><tbody>{s.subscriptions.map(sub => <tr key={sub.id}><td className="mono">{shortId(sub.id)}</td><td><Pill value={sub.expired ? 'expired' : sub.phase} lang={lang}/></td><td>{sub.policy}</td><td>{niceDate(sub.expires_at,lang,w.never)}</td><td>{sub.enabled ? w.enabled : w.disabled}</td></tr>)}</tbody></table></div> : <Empty title={w.noData}/>}</Section><Section eyebrow="ROUTING" title={w.policy}>{s.policy ? <div className="summary-grid"><Row label={w.current} value={s.policy.default_policy}/><Row label={w.status} value={<Pill value={s.policy.status} lang={lang}/>}/><Row label={w.rules} value={s.policy.rule_count}/><Row label={w.source} value={s.policy.source || w.unknown}/></div> : <Empty title={w.notSupported}/>}</Section></div>) : <Empty title={registry.some(i => i.product === 'hub') ? w.unavailable : w.noInstances}/>}</>}
      {view === 'outpost' && <>{outposts.length ? outposts.map(({ i,s }) => <div key={i.alias} className="stack"><div className="instance-title"><span className="service-symbol outpost">O</span><div><h2>{s.name}</h2><span>{i.alias} · {shortId(s.instance_id)}</span></div><Pill value={serviceHealth(s)} lang={lang}/></div><Section eyebrow="NETWORK EDGE" title={`${w.endpoints} · ${s.endpoints.length}`}>{s.endpoints.length ? <div className="endpoint-grid">{s.endpoints.map(e => <div className="endpoint" key={e.id}><div className="endpoint-top"><span>{e.protocol}</span><Pill value={e.health} lang={lang}/></div><h3>{e.label}</h3><div className="endpoint-route">{e.host}<span>:{e.port}</span></div><div className="mono subtle">{shortId(e.id)}</div></div>)}</div> : <Empty title={w.noData}/>}</Section><div className="two-column"><Section eyebrow="EXECUTION" title={w.cores}>{s.cores.length ? s.cores.map(c => <div className="field-row" key={c.endpoint_id}><span>{c.engine} · {shortId(c.endpoint_id)}</span><strong><Pill value={c.status} lang={lang}/> · PID {c.pid ?? w.unknown}</strong></div>) : <Empty title={w.noData}/>}</Section><Section eyebrow="TLS" title={w.beacon}>{s.beacon ? <div className="summary-grid"><Row label={w.status} value={<Pill value={s.beacon.status} lang={lang}/>}/><Row label="Mode" value={s.beacon.mode}/><Row label="SNI" value={s.beacon.server_name || w.unknown}/><Row label={w.port} value={s.beacon.port ?? w.unknown}/></div> : <Empty title={w.notSupported}/>}</Section></div><Section eyebrow="CERTIFICATE MATERIAL" title={w.certificates}>{s.certificates.length ? <div className="cert-grid">{s.certificates.map((c,k) => <div key={`${c.role}-${k}`} className="cert-card"><div className="cert-symbol">✳</div><div><strong>{c.role}</strong><small>{niceDate(c.expires_at, lang, w.unknown)}</small></div><Pill value={c.status} lang={lang}/></div>)}</div> : <Empty title={w.noData}/>}</Section></div>) : <Empty title={registry.some(i => i.product === 'outpost') ? w.unavailable : w.noInstances}/>}</>}
      {view === 'federation' && <><div className="section-intro"><strong>{allPairs.length} {w.pairs}</strong><span>{w.syncNote}</span></div>{allPairs.length ? <div className="pair-grid">{allPairs.map(({instance,pair}) => <div className="pair-card" key={`${instance.alias}-${pair.id}`}><div className="pair-head"><span className="mono">{instance.alias} / {instance.product.toUpperCase()}</span><Pill value={pair.status} lang={lang}/></div><h3>{shortId(pair.peer_id)}</h3><div className="mono subtle">{shortId(pair.id)}</div><div className="pair-line"><span>{w.desired}</span><strong>{pair.desired_revision ?? w.unknown}</strong></div><div className="pair-line"><span>{w.acknowledged}</span><strong>{pair.acknowledged_revision ?? w.unknown}</strong></div><div className="pair-line"><span>{w.lastSeen}</span><strong>{niceDate(pair.last_seen,lang,w.unknown)}</strong></div><div className="pair-grant"><div className="eyebrow">{w.grants}</div>{pair.grant ? <><strong>{shortId(pair.grant.id)}</strong><div className="subtle">{pair.grant.endpoint_count} {w.endpoints} · {niceDate(pair.grant.expires_at,lang,w.unknown)}</div></> : <span>{w.noData}</span>}</div></div>)}</div> : <Empty title={w.noData}/>}</>}
      {view === 'diagnostics' && <>{registry.length ? <div className="diagnostic-list">{registry.map(i => {const r=results[i.alias];const s=r?.data;return <Section key={i.alias} eyebrow={`${i.product.toUpperCase()} / ${i.alias}`} title={s?.name || i.alias} aside={<Pill value={s ? serviceHealth(s) : r?.state || 'loading'} lang={lang}/>}><div className="summary-grid"><Row label={w.version} value={s?.product_version || w.unknown}/><Row label={w.status} value={r?.state === 'not_supported' ? w.unsupported : healthText(s ? serviceHealth(s) : r?.state || 'loading', lang)}/><Row label={w.freshness} value={niceDate(s?.observed_at,lang,w.unknown)}/><Row label="PID" value={s?.resources?.pid ?? w.unknown}/><Row label={w.rss} value={s?.resources?.rss_bytes != null ? `${(s.resources.rss_bytes/1048576).toFixed(1)} MiB` : w.unknown}/><Row label={w.cpu} value={s?.resources?.cpu_ticks ?? w.unknown}/></div><div className="capabilities"><div className="eyebrow">{w.capabilities}</div><div>{s?.capabilities?.length ? s.capabilities.map(c => <span className="cap" key={c}>{c}</span>) : w.unknown}</div></div></Section>})}</div> : <Empty title={w.noInstances} detail={w.noInstancesBody}/>}</>}
    </main><footer>FTL NAV CONSOLE · {w.readOnly} · LOCAL ADMIN API V1</footer></div></div>
}

createRoot(document.getElementById('root')!).render(<App />)
