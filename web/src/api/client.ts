export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly requestId?: string
  readonly revision?: string
  readonly notSent: boolean

  constructor(
    status: number,
    code: string,
    message: string,
    requestId?: string,
    revision?: string,
    notSent = false,
  ) {
    super(message || code)
    this.status = status
    this.code = code
    this.requestId = requestId
    this.revision = revision
    this.notSent = notSent
  }
}

export interface SessionInfo {
  authenticated: boolean
  session_id: string
  actor_id: string
  role: 'admin' | 'read_only'
  can_write: boolean
  csrf_token: string
  expires_in_secs: number
  console_version: string
}

export interface InstanceSummary {
  alias: string
  product: 'hub' | 'outpost'
  instance_id: string
  state: 'online' | 'online_v1_readonly' | 'stopped' | 'not_supported' | 'wrong_instance' | 'permission_denied' | 'unreachable'
  api_version: number | null
  write_supported: boolean
  revision?: string
  observed_at?: string
  name?: string
  product_version?: string
  health?: string
  error?: string
  capabilities?: {
    api_versions: number[]
    product: 'hub' | 'outpost'
    instance_id: string
    name: string
    product_version: string
    read_methods: string[]
    write_actions: string[]
    controlled_cli_only?: string[]
    permissions: string[]
  }
}

export interface InstancesResponse {
  deployment_mode: 'hub_only' | 'outpost_only' | 'combined' | 'empty'
  instances: InstanceSummary[]
  registration_cli_hint: string
}

export interface SkinManifest {
  schema: 'ftlnav.console.skin.v1'
  id: string
  version: number
  localizedName: { en: string; 'zh-CN': string }
  shell: 'topbar' | 'sidebar' | 'flight-hud' | 'minimal'
  navStyle: 'tabs' | 'rail-grouped' | 'hud-rail' | 'list-vertical'
  overviewLayout: 'collection-grid' | 'telemetry-split' | 'hud-cockpit' | 'linear-stack'
  cardStyle: 'bordered' | 'framed-compact' | 'hud-segmented' | 'flat'
  tableDensity: 'comfortable' | 'compact' | 'dense'
  iconSet: 'lucide-standard' | 'lucide-technical' | 'lucide-minimal'
  appearancePreset: string
  widgetSlots: string[]
}

export interface ConsolePreferences {
  schema_version: 1
  locale: 'zh-CN' | 'en' | 'system'
  skin: string
  theme_id: string
  theme_version: 1
  mode: 'light' | 'dark' | 'oled' | 'system'
  density: 'comfortable' | 'compact' | 'dense'
  reduced_motion: boolean
  motion?: 'system' | 'off' | 'standard'
  sidebar_collapsed?: boolean
  typography: 'system' | 'editorial' | 'mono'
  chart_palette: 'scientific' | 'pastel' | 'vivid' | 'monochrome'
  accent?: string | null
  time_zone: string
  widget_order: string[]
  hidden_widgets: string[]
  custom_skins: SkinManifest[]
  appearance_presets: Record<string, unknown>[]
}

export interface PlanImpact {
  summary: string
  affected_objects: string[]
  affects_connections: boolean
  requires_restart: boolean
  diff: Record<string, unknown>
  warnings: string[]
}

export interface OperationPlan {
  plan_id: string
  action: string
  resource_id?: string | null
  expected_revision: string
  expected_digest?: string | null
  payload_digest?: string
  expires_at?: string
  confirmation_required: boolean
  high_risk: boolean
  impact: PlanImpact
}

export interface OperationRecord {
  operation_id: string
  plan_id: string
  idempotency_key?: string
  actor_id?: string
  action: string
  resource_id?: string | null
  state: 'planned' | 'running' | 'succeeded' | 'failed' | 'conflict' | 'pending' | 'outcome_unknown'
  created_at?: string
  updated_at?: string
  revision_before?: string
  revision_after?: string
  has_delivery: boolean
  summary?: Record<string, unknown> | null
  error?: { code: string; message: string } | null
}

export interface DeliveryPayload {
  kind: 'subscription_url' | 'subscription_yaml' | 'federation_invitation' | string
  content: Record<string, unknown>
  notice: string
  expires_at: string
  one_time: boolean
}

let csrfToken = ''
let onUnauthorized: (() => void) | undefined

export function setCsrfToken(token: string) {
  csrfToken = token
}

export function setUnauthorizedHandler(handler: () => void) {
  onUnauthorized = handler
}

async function request<T>(
  path: string,
  options: { method?: string; body?: unknown; signal?: AbortSignal; skipAuthCallback?: boolean } = {},
): Promise<T> {
  const method = options.method ?? 'GET'
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
  }
  if (method !== 'GET' && method !== 'HEAD' && csrfToken) {
    headers['X-FTLNav-CSRF'] = csrfToken
  }
  const resp = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  })
  const text = await resp.text()
  let parsed: Record<string, unknown> = {}
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>
    } catch {
      parsed = { error: 'invalid_response', message: 'Invalid JSON from Console BFF' }
    }
  }
  if (!resp.ok) {
    if (resp.status === 401 && !options.skipAuthCallback) {
      csrfToken = ''
      onUnauthorized?.()
    }
    throw new ApiError(
      resp.status,
      String(parsed.error ?? 'request_failed'),
      String(parsed.message ?? parsed.error ?? `HTTP ${resp.status}`),
      typeof parsed.request_id === 'string' ? parsed.request_id : undefined,
      typeof parsed.revision === 'string' ? parsed.revision : undefined,
      parsed.not_sent === true,
    )
  }
  return parsed as T
}

export const api = {
  getSession: (signal?: AbortSignal) =>
    request<SessionInfo>('/api/v1/session', { signal, skipAuthCallback: true }),
  login: (code: string) =>
    request<SessionInfo>('/api/v1/session', { method: 'POST', body: { code }, skipAuthCallback: true }),
  logout: () => request<{ authenticated: boolean }>('/api/v1/session', { method: 'DELETE' }),

  getPreferences: (signal?: AbortSignal) =>
    request<{ preferences: ConsolePreferences }>('/api/v1/preferences', { signal }),
  putPreferences: (prefs: ConsolePreferences) =>
    request<{ preferences: ConsolePreferences }>('/api/v1/preferences', { method: 'PUT', body: prefs }),
  getSkins: (signal?: AbortSignal) =>
    request<{
      schema: string
      builtin: SkinManifest[]
      custom: SkinManifest[]
      allowed_widget_slots: string[]
      allowed_starter_themes: string[]
    }>('/api/v1/skins', { signal }),
  validateSkin: (skin: unknown) =>
    request<{ valid: boolean; skin: SkinManifest }>('/api/v1/skins/validate', { method: 'POST', body: skin }),

  getInstances: (signal?: AbortSignal) => request<InstancesResponse>('/api/v1/instances', { signal }),
  getCapabilities: (alias: string, signal?: AbortSignal) =>
    request<InstanceSummary>(`/api/v1/instances/${encodeURIComponent(alias)}/capabilities`, { signal }),
  getStatus: (alias: string, signal?: AbortSignal) =>
    request<{ revision: string; observed_at: string; data: Record<string, unknown> }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/status`,
      { signal },
    ),
  getSnapshot: (alias: string, signal?: AbortSignal) =>
    request<{ snapshot: Record<string, unknown> }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/snapshot`,
      { signal },
    ),

  getUsers: (alias: string, search?: string, signal?: AbortSignal) =>
    request<{ revision: string; observed_at: string; data: { items: Record<string, unknown>[]; total: number } }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/users${search ? `?search=${encodeURIComponent(search)}` : ''}`,
      { signal },
    ),
  getDevices: (alias: string, search?: string, signal?: AbortSignal) =>
    request<{ revision: string; observed_at: string; data: { items: Record<string, unknown>[]; total: number } }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/devices${search ? `?search=${encodeURIComponent(search)}` : ''}`,
      { signal },
    ),
  getSubscriptions: (alias: string, search?: string, signal?: AbortSignal) =>
    request<{ revision: string; observed_at: string; data: { items: Record<string, unknown>[]; total: number } }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/subscriptions${search ? `?search=${encodeURIComponent(search)}` : ''}`,
      { signal },
    ),
  getRouting: (alias: string, signal?: AbortSignal) =>
    request<{ revision: string; observed_at: string; data: Record<string, unknown> }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/routing`,
      { signal },
    ),
  getRulesCatalog: (alias: string, signal?: AbortSignal) =>
    request<{ revision: string; observed_at: string; data: Record<string, unknown> }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/rules/catalog`,
      { signal },
    ),
  searchRules: (alias: string, body: { set: string; query?: string; offset?: number; limit?: number }) =>
    request<{ revision: string; observed_at: string; data: Record<string, unknown> }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/rules/search`,
      { method: 'POST', body },
    ),
  explainRule: (alias: string, body: { target: string; policy?: string; subscription_id?: string }) =>
    request<{ revision: string; observed_at: string; data: Record<string, unknown> }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/rules/explain`,
      { method: 'POST', body },
    ),

  getFederationPairs: (alias: string, signal?: AbortSignal) =>
    request<{
      revision: string
      observed_at: string
      data: { items: Record<string, unknown>[]; total: number; invitations?: Record<string, unknown>[] }
    }>(`/api/v1/instances/${encodeURIComponent(alias)}/federation/pairs`, { signal }),
  getFederationGrants: (alias: string, signal?: AbortSignal) =>
    request<{ revision: string; observed_at: string; data: { items: Record<string, unknown>[]; total: number } }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/federation/grants`,
      { signal },
    ),

  getEndpoints: (alias: string, signal?: AbortSignal) =>
    request<{
      revision: string
      observed_at: string
      data: { items: Record<string, unknown>[]; total: number; config_digest?: string }
    }>(`/api/v1/instances/${encodeURIComponent(alias)}/endpoints`, { signal }),
  getCores: (alias: string, signal?: AbortSignal) =>
    request<{ revision: string; observed_at: string; data: Record<string, unknown> }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/cores`,
      { signal },
    ),
  getCertificates: (alias: string, signal?: AbortSignal) =>
    request<{ revision: string; observed_at: string; data: Record<string, unknown> }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/certificates`,
      { signal },
    ),
  getBeacon: (alias: string, signal?: AbortSignal) =>
    request<{ revision: string; observed_at: string; data: Record<string, unknown> }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/beacon`,
      { signal },
    ),
  getLifecycle: (alias: string, signal?: AbortSignal) =>
    request<Record<string, unknown>>(`/api/v1/instances/${encodeURIComponent(alias)}/lifecycle`, { signal }),
  getDiagnostics: (alias: string, signal?: AbortSignal) =>
    request<{ revision: string; observed_at: string; data: Record<string, unknown> }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/diagnostics`,
      { signal },
    ),
  getAudit: (alias: string, signal?: AbortSignal) =>
    request<{
      alias: string
      observed_at: string
      console_audit: Record<string, unknown>[]
      product_operations?: { items: OperationRecord[]; total: number } | null
    }>(`/api/v1/instances/${encodeURIComponent(alias)}/audit`, { signal }),

  planOperation: (
    alias: string,
    body: {
      action: string
      resource_id?: string
      if_revision?: string
      if_digest?: string
      idempotency_key?: string
      payload?: Record<string, unknown>
    },
  ) =>
    request<{ idempotency_key: string; revision?: string; observed_at?: string; plan: OperationPlan }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/operations/plan`,
      { method: 'POST', body },
    ),
  commitOperation: (
    alias: string,
    planId: string,
    body: {
      idempotency_key: string
      expected_revision?: string
      expected_digest?: string | null
      confirm: boolean
    },
  ) =>
    request<{ revision?: string; observed_at?: string; operation: OperationRecord }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/operations/${encodeURIComponent(planId)}/commit`,
      { method: 'POST', body },
    ),
  consumeDelivery: (alias: string, operationId: string) =>
    request<{ delivery: DeliveryPayload }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/operations/${encodeURIComponent(operationId)}/delivery`,
      { method: 'POST' },
    ),
}
