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
  username?: string | null
  auth_method?: 'password' | 'login_code' | 'oidc' | string
  persistent?: boolean
  active_sessions?: number
  role: 'admin' | 'read_only'
  can_write: boolean
  csrf_token: string
  expires_in_secs: number
  console_version: string
}

export interface AuthOidcStatus {
  enabled: boolean
  configured: boolean
  provider_name: string
  issuer?: string | null
  client_id?: string | null
  has_client_secret?: boolean
  redirect_uri?: string | null
  scopes?: string[]
  allowed_subjects?: string[]
  allowed_users?: string[]
  allowed_roles?: string[]
  readonly_roles?: string[]
  status: string
  protocol?: string
  login_url?: string
  callback_url?: string
  trusted_public_origin?: string | null
  break_glass_guaranteed?: boolean
}

export interface AuthProvidersInfo {
  password_configured: boolean
  local_code_enabled: boolean
  session_persistence: boolean
  default_persistent_days: number
  via_trusted_https?: boolean
  trusted_public_origin?: string | null
  oidc: AuthOidcStatus
  console_version: string
}

export interface LocalAuthUserSummary {
  username: string
  role: string
  updated_at: string
}

export interface AuthUsersResponse {
  users: LocalAuthUserSummary[]
  oidc: AuthOidcStatus
  config_path: string
}

export interface GeoLocationPref {
  label: string
  lat: number
  lon: number
  country_code?: string | null
}

export interface LiveFlowTargetGeo {
  country_code: string
  country_name: string
  city?: string | null
  lat: number
  lon: number
  source: string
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
    live_flows?: LiveFlowCapabilities | null
    client_routing?: ClientRoutingCapabilities | null
    geo_location?: GeoLocationPref | null
  }
}

export type LiveFlowMode = 'off' | 'on_demand' | 'always_on'

export interface LiveFlowCapabilities {
  supported: boolean
  mode: LiveFlowMode
  default_grace_secs: number
  min_grace_secs: number
  max_grace_secs: number
  clear_on_idle: boolean
  ring_capacity: number
  max_ring_bytes: number
  in_memory_only: boolean
  persisted_to_disk: boolean
  direct_traffic_observable: boolean
  geoip_mmdb_loaded?: boolean
}

export interface LiveFlowEvent {
  seq: number
  observed_at: string
  protocol: 'hysteria2' | 'vless_reality' | string
  endpoint_id: string
  authorization_id?: string | null
  target_host: string
  target_port: number
  network: 'tcp' | 'udp' | string
  status: 'accepted' | 'closed' | 'error' | 'rejected' | string
  detail?: string | null
  target_geo?: LiveFlowTargetGeo | null
}

export interface LiveFlowAuthOnline {
  authorization_id: string
  protocol: string
  endpoint_id: string
  online_count: number
}

export interface LiveFlowSnapshot {
  mode: LiveFlowMode
  capturing: boolean
  grace_secs: number
  clear_on_idle: boolean
  lease_expires_at?: string | null
  lease_remaining_secs?: number | null
  latest_seq: number
  dropped_events: number
  buffered_events: number
  max_buffer_events: number
  includes_direct_traffic: boolean
  online_by_auth: LiveFlowAuthOnline[]
  items: LiveFlowEvent[]
}

export type RoutingMode = 'client_managed' | 'hub_locked'
export type GroupNamingPreset = 'minimal_en' | 'professional' | 'bilingual_emoji' | 'star_wars'

export interface ClientRoutingCapabilities {
  default_routing_mode: RoutingMode
  supported_routing_modes: RoutingMode[]
  default_group_naming_preset: GroupNamingPreset
  supported_group_naming_presets: GroupNamingPreset[]
  explain_group_simulation: boolean
}

export interface ExplainGroupSelection {
  final?: 'PROXY' | 'DIRECT'
  gfw?: 'PROXY' | 'DIRECT'
  cn?: 'PROXY' | 'DIRECT'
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
  client_geo?: GeoLocationPref | null
  instance_geo_overrides?: Record<string, GeoLocationPref>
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

export interface TelemetryStorageStats {
  db_path: string
  total_bytes: number
  max_storage_bytes: number
  watermark_exceeded: boolean
  dropped_samples: number
  telemetry_revision: number
  last_sample_ts?: number | null
  raw_series_count: number
  minute_rows: number
  hour_rows: number
  day_rows: number
  event_rows: number
}

export interface ServiceProbeEntry {
  id: string
  name: string
  url: string
  icon_key?: string | null
  pinned: boolean
  enabled: boolean
}

export interface ServiceProbesData {
  service_probes: ServiceProbeEntry[]
  service_probes_revision: number
  is_default: boolean
}

export interface TelemetryCapabilities {
  schema_version: number
  supported: boolean
  role: 'hub' | 'outpost'
  authority: string
  sample_interval_secs: number
  resolutions: Array<'raw_5s' | 'minute' | 'hour' | 'day'>
  retention: Record<string, number>
  attribution_dimensions?: string[]
  attribution_label?: string
  direct_traffic_observable: boolean
  storage: TelemetryStorageStats
}

export interface TelemetryWindowTotals {
  upload: number
  download: number
  total: number
}

export interface TelemetryOutpostRow {
  outpost_instance_id: string
  upload_bps: number
  download_bps: number
  upload_bytes_24h: number
  download_bytes_24h: number
  last_bucket_at?: string | null
}

export interface PilotPairingCapabilities {
  status: string
  spec_version: number
  uri_scheme: string
  max_bytes: number
  ttl_secs: number
  hub_id?: string | null
  hub_origin?: string | null
  hub_verify_key?: string | null
  hub_key_fingerprint?: string | null
}

export interface PilotInvitationRow {
  invitation_id: string
  account_id: string
  logical_device_id: string
  subscription_id: string
  device_label: string
  scope_count: number
  scope_sha256: string
  issued_at: string | null
  expires_at: string | null
  status: 'issued' | 'pending_approval' | 'approved' | 'consumed' | 'cancelled' | 'expired'
  pending_request_id?: string | null
  pending_device_fingerprint?: string | null
  pending_comparison_code?: string | null
  pending_challenge_expires_at?: string | null
  approved_at?: string | null
}

export interface PilotPairedDeviceRow {
  device_id: string
  account_id: string
  logical_device_id: string
  subscription_id: string
  device_label: string
  device_key_fingerprint: string
  scope_count: number
  scope_sha256: string
  paired_at: string | null
  approved_at: string | null
  reapprove_at: string | null
  needs_reapproval: boolean
  revoked: boolean
  revoked_at?: string | null
  revision: number
  last_applied_revision?: number | null
  last_report_outcome?: string | null
  last_report_at?: string | null
  active_sessions: number
  fleet_observe_enabled?: boolean
  fleet_observe_active?: boolean
  fleet_observe_expires_at?: string | null
  fleet_operate_enabled?: boolean
  fleet_operate_active?: boolean
  fleet_operate_expires_at?: string | null
}

export interface PilotPairingListData {
  hub_id: string
  hub_origin: string
  hub_verify_key: string
  hub_key_fingerprint: string
  invitations: PilotInvitationRow[]
  devices: PilotPairedDeviceRow[]
}

export interface DeliveryCapabilities {
  api_version: number
  supported_modes: string[]
  default_mode: string
  vault_status: 'not_initialized' | 'ready' | 'unavailable'
  vault_error?: string | null
  supports_reveal: boolean
  supports_import: boolean
  supports_mode_change: boolean
  supports_managed_export: boolean
  supported_clients?: string[]
  pilot_pairing?: PilotPairingCapabilities | null
}

export interface DeliveryRevealTicket {
  delivery_id: string
  subscription_id: string
  url_generation: number
  expires_at: string
  one_time: boolean
  publication_status: 'ready' | 'pending' | 'inactive'
  published: number
  expected: number
  ready: boolean
  yaml_included?: boolean
}

export interface ResolvedGeoInfo {
  country_code: string
  country_name: string
  city?: string | null
  lat: number
  lon: number
  time_zone?: string | null
  source: string
}

export interface ObservedClientOrigin {
  region_key: string
  label: string
  country_code: string
  country_name: string
  city?: string | null
  lat: number
  lon: number
  time_zone?: string | null
  source: string
  endpoint_id: string
  protocol: string
  authorization_id?: string | null
  outpost_instance_id?: string
  outpost_name?: string
  device_id?: string
  device_name?: string
  user_name?: string
  active_connections: number
  last_seen_ts: number
}

export interface OutpostDirectoryEntry {
  outpost_instance_id: string
  pair_id: string
  name: string
  status: string
  advertise_host?: string | null
  geo?: ResolvedGeoInfo | null
}

export interface KnownDeviceSummary {
  device_id: string
  device_name: string
  user_id: string
  user_name: string
  enabled: boolean
}

export interface DeviceOutpostLinkRow {
  device_id: string
  device_name: string
  user_id: string
  user_name: string
  outpost_instance_id: string
  pair_id: string
  upload_bps: number
  download_bps: number
  upload_bytes_24h: number
  download_bytes_24h: number
}

export interface TelemetryBreakdownRow {
  endpoint_id?: string
  outpost_instance_id?: string
  protocol?: string
  authorization_id?: string
  user_id?: string
  user_name?: string
  device_id?: string
  device_name?: string
  subscription_id?: string
  attribution_scope?: string
  upload_bps: number
  download_bps: number
  upload_bytes_24h: number
  download_bytes_24h: number
}

export interface TelemetrySnapshot {
  schema_version: number
  telemetry_revision: number
  observed_at: string
  last_sample_at?: string | null
  freshness_secs?: number | null
  quality: 'measured' | 'partial' | 'missing' | 'stale' | 'unsupported'
  has_live_rate: boolean
  role?: 'hub' | 'outpost'
  authority?: string
  attribution_label?: string
  direct_traffic_observable?: boolean
  rates_bps: {
    upload: number | null
    download: number | null
  }
  totals_bytes: {
    '1h': TelemetryWindowTotals
    '24h': TelemetryWindowTotals
    '30d': TelemetryWindowTotals
    '365d': TelemetryWindowTotals
  }
  by_outpost?: TelemetryOutpostRow[]
  by_endpoint: TelemetryBreakdownRow[]
  by_protocol: TelemetryBreakdownRow[]
  by_authorization?: TelemetryBreakdownRow[]
  by_user?: TelemetryBreakdownRow[]
  by_device?: TelemetryBreakdownRow[]
  by_device_outpost?: DeviceOutpostLinkRow[]
  by_subscription?: TelemetryBreakdownRow[]
  known_devices?: KnownDeviceSummary[]
  outpost_directory?: OutpostDirectoryEntry[]
  outpost_geo?: ResolvedGeoInfo | null
  client_origins?: ObservedClientOrigin[]
  online_by_auth?: LiveFlowAuthOnline[]
  unattributed_bytes_24h?: TelemetryWindowTotals
  federation_push?: Array<{
    pair_id: string
    status: string
    last_pushed_seq: number
    last_ack_at?: string | null
    accepted_total: number
    duplicate_total: number
    rejected_total: number
    last_error?: string | null
  }>
  storage: TelemetryStorageStats
}

export interface TelemetrySeriesPoint {
  ts: number
  at?: string
  observed_at?: string
  upload_bytes: number | null
  download_bytes: number | null
  upload_bps: number | null
  download_bps: number | null
  peak_upload_bps?: number | null
  peak_download_bps?: number | null
  gap: boolean
  quality: string
  observed_fraction?: number
}

export interface TelemetryMissingInterval {
  from_ts: number
  to_ts: number
  from_at?: string
  to_at?: string
  missing_buckets: number
}

export interface TelemetrySeriesResponse {
  resolution: 'raw_5s' | 'minute' | 'hour' | 'day'
  from_ts: number
  to_ts: number
  source_bucket_secs?: number
  bucket_secs: number
  downsampled?: boolean
  points_before_downsample?: number
  points_returned?: number
  measured_buckets?: number
  expected_buckets?: number
  missing_buckets?: number
  missing_intervals_count?: number
  missing_intervals?: TelemetryMissingInterval[]
  first_point_ts?: number | null
  last_point_ts?: number | null
  coverage?: number
  points: TelemetrySeriesPoint[]
}

export interface TelemetryEventItem {
  id: string
  ts: number
  severity: 'info' | 'warning' | 'critical' | string
  category: string
  source: string
  title: string
  detail?: string | null
  endpoint_id?: string | null
  pair_id?: string | null
}

export interface SseLiveBundle {
  alias: string
  product: 'hub' | 'outpost'
  instance_id: string
  online: boolean
  health: string
  revision: string
  observed_at: string
  status: Record<string, unknown> | null
  telemetry: TelemetrySnapshot | null
  telemetry_error?: string | null
  telemetry_events?: TelemetryEventItem[] | null
  certificates?: Record<string, unknown>[] | null
  pairs?: Record<string, unknown>[] | null
  endpoints?: Record<string, unknown>[] | null
  sseAlerts?: Array<{ id: string; severity: 'info' | 'warning' | 'critical'; title: string; observed_at: string }>
  lastOperationEvent?: { operation_id?: string; action?: string; state?: string; observed_at?: string } | null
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
  getAuthProviders: (signal?: AbortSignal) =>
    request<AuthProvidersInfo>('/api/v1/auth/providers', { signal, skipAuthCallback: true }),
  getAuthUsers: (signal?: AbortSignal) =>
    request<AuthUsersResponse>('/api/v1/auth/users', { signal }),
  setLocalPassword: (payload: {
    username: string
    password: string
    current_password?: string
    role?: string
  }) =>
    request<{ user: LocalAuthUserSummary; users: LocalAuthUserSummary[] }>('/api/v1/auth/password', {
      method: 'POST',
      body: payload,
    }),
  configureOidc: (payload: {
    enabled: boolean
    provider_name: string
    issuer?: string
    client_id?: string
    client_secret?: string
    clear_client_secret?: boolean
    redirect_uri?: string
    scopes: string[]
    allowed_subjects: string[]
    allowed_users: string[]
    allowed_roles: string[]
    readonly_roles: string[]
  }) =>
    request<{ oidc: AuthOidcStatus }>('/api/v1/auth/oidc', {
      method: 'PUT',
      body: payload,
    }),
  getSession: (signal?: AbortSignal) =>
    request<SessionInfo>('/api/v1/session', { signal, skipAuthCallback: true }),
  login: (code: string, rememberMe = false) =>
    request<SessionInfo>('/api/v1/session', {
      method: 'POST',
      body: { code, remember_me: rememberMe },
      skipAuthCallback: true,
    }),
  loginPassword: (username: string, password: string, rememberMe = true) =>
    request<SessionInfo>('/api/v1/session', {
      method: 'POST',
      body: { username, password, remember_me: rememberMe },
      skipAuthCallback: true,
    }),
  logout: () => request<{ authenticated: boolean }>('/api/v1/session', { method: 'DELETE' }),
  revokeOtherSessions: () =>
    request<{ revoked_count: number }>('/api/v1/session/revoke-all', { method: 'POST', body: {} }),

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
  explainRule: (
    alias: string,
    body: {
      target: string
      policy?: string
      subscription_id?: string
      overrides?: string[]
      group_selection?: ExplainGroupSelection
    },
  ) =>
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
  getPilotPairing: (alias: string, signal?: AbortSignal) =>
    request<{ revision: string; observed_at: string; data: PilotPairingListData }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/pilot/pairing`,
      { signal },
    ),
  getServiceProbes: (alias: string, signal?: AbortSignal) =>
    request<{ revision: string; observed_at: string; data: ServiceProbesData }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/service-probes`,
      { signal },
    ),
  getTelemetryCapabilities: (alias: string, signal?: AbortSignal) =>
    request<{ revision: string; observed_at: string; data: TelemetryCapabilities }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/telemetry/capabilities`,
      { signal },
    ),
  getTelemetrySnapshot: (alias: string, signal?: AbortSignal) =>
    request<{ revision: string; observed_at: string; data: TelemetrySnapshot }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/telemetry/snapshot`,
      { signal },
    ),
  getTelemetrySeries: (
    alias: string,
    params: {
      resolution?: 'raw_5s' | 'minute' | 'hour' | 'day'
      from_ts?: number
      to_ts?: number
      outpost_instance_id?: string
      endpoint_id?: string
      protocol?: string
      user_id?: string
      device_id?: string
      subscription_id?: string
      max_points?: number
    },
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams()
    if (params.resolution) qs.set('resolution', params.resolution)
    if (params.from_ts !== undefined) qs.set('from_ts', String(params.from_ts))
    if (params.to_ts !== undefined) qs.set('to_ts', String(params.to_ts))
    if (params.outpost_instance_id) qs.set('outpost_instance_id', params.outpost_instance_id)
    if (params.endpoint_id) qs.set('endpoint_id', params.endpoint_id)
    if (params.protocol) qs.set('protocol', params.protocol)
    if (params.user_id) qs.set('user_id', params.user_id)
    if (params.device_id) qs.set('device_id', params.device_id)
    if (params.subscription_id) qs.set('subscription_id', params.subscription_id)
    if (params.max_points !== undefined) qs.set('max_points', String(params.max_points))
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    return request<{ revision: string; observed_at: string; data: TelemetrySeriesResponse }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/telemetry/series${suffix}`,
      { signal },
    )
  },
  getTelemetryEvents: (alias: string, limit = 50, signal?: AbortSignal) =>
    request<{ revision: string; observed_at: string; data: { items: TelemetryEventItem[]; total: number } }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/telemetry/events?limit=${limit}`,
      { signal },
    ),
  getLiveFlows: (
    alias: string,
    params: {
      since_seq?: number
      limit?: number
      protocol?: string
      endpoint_id?: string
      authorization_id?: string
      network?: string
      query?: string
    } = {},
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams()
    if (params.since_seq !== undefined) qs.set('since_seq', String(params.since_seq))
    if (params.limit !== undefined) qs.set('limit', String(params.limit))
    if (params.protocol) qs.set('protocol', params.protocol)
    if (params.endpoint_id) qs.set('endpoint_id', params.endpoint_id)
    if (params.authorization_id) qs.set('authorization_id', params.authorization_id)
    if (params.network) qs.set('network', params.network)
    if (params.query) qs.set('query', params.query)
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    return request<{ revision: string; observed_at: string; data: LiveFlowSnapshot }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/live-flows${suffix}`,
      { signal },
    )
  },
  touchLiveFlowsLease: (alias: string, ttl_secs?: number) =>
    request<{ revision: string; observed_at: string; data: LiveFlowSnapshot }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/live-flows/lease`,
      { method: 'POST', body: { action: 'touch', ...(ttl_secs !== undefined ? { ttl_secs } : {}) } },
    ),
  stopLiveFlowsLease: (alias: string, clear = true) =>
    request<{ revision: string; observed_at: string; data: LiveFlowSnapshot }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/live-flows/lease`,
      { method: 'POST', body: { action: 'stop', clear } },
    ),
  clearLiveFlows: (alias: string) =>
    request<{ revision: string; observed_at: string; data: LiveFlowSnapshot }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/live-flows/clear`,
      { method: 'POST' },
    ),
  configureLiveFlows: (
    alias: string,
    body: { mode: LiveFlowMode; grace_secs?: number; clear_on_idle?: boolean },
  ) =>
    request<{ revision: string; observed_at: string; data: LiveFlowSnapshot }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/live-flows/config`,
      { method: 'PUT', body },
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
  consumeDelivery: (alias: string, operationId: string, signal?: AbortSignal) =>
    request<{ delivery: DeliveryPayload }>(
      `/api/v1/instances/${encodeURIComponent(alias)}/operations/${encodeURIComponent(operationId)}/delivery`,
      { method: 'POST', signal },
    ),
  revealDelivery: (
    alias: string,
    body: {
      subscription_id: string
      expected_url_generation?: number
      include_yaml?: boolean
      confirm: boolean
    },
    signal?: AbortSignal,
  ) =>
    request<DeliveryRevealTicket>(
      `/api/v1/instances/${encodeURIComponent(alias)}/delivery/reveal`,
      { method: 'POST', body, signal },
    ),
  exportDelivery: (
    alias: string,
    body: {
      subscription_id: string
      format: 'url' | 'yaml'
      url?: string
      expected_url_generation?: number
      confirm: boolean
    },
  ) =>
    request<DeliveryRevealTicket>(
      `/api/v1/instances/${encodeURIComponent(alias)}/delivery/export`,
      { method: 'POST', body },
    ),
}
