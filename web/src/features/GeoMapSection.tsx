import { useEffect, useMemo, useState } from 'react'
import { formatUnitValue } from '@dashboard-collections/framework/charts'
import {
  COMMON_GEO_CITIES,
  GeoFlowMap,
  type GeoFlowArc,
  type GeoFlowNode,
} from '@dashboard-collections/framework/geo'
import {
  api,
  type ConsolePreferences,
  type GeoLocationPref,
  type InstanceSummary,
  type LiveFlowEvent,
  type TelemetrySnapshot,
} from '../api/client.ts'

interface Props {
  instance: InstanceSummary
  allInstances: InstanceSummary[]
  telemetrySnapshot?: TelemetrySnapshot | null
  liveFlowEvents?: LiveFlowEvent[]
  preferences: ConsolePreferences
  effectiveMotion: 'off' | 'standard'
  locale: 'zh-CN' | 'en'
  canSavePrefs?: boolean
  onSavePreferences?: (next: ConsolePreferences) => Promise<void>
  title?: string
  height?: number
}

function defaultGeoForInstance(inst: InstanceSummary): GeoLocationPref {
  const cap = inst.capabilities?.geo_location
  if (cap && typeof cap.lat === 'number' && typeof cap.lon === 'number') {
    return { label: cap.label, lat: cap.lat, lon: cap.lon, country_code: cap.country_code ?? null }
  }
  const hay = `${inst.alias} ${inst.name ?? ''}`.toLowerCase()
  if (hay.includes('tokyo') || hay.includes('jp') || hay.includes('nrt')) {
    return { label: 'Tokyo, JP', lat: 35.68, lon: 139.69, country_code: 'JP' }
  }
  if (hay.includes('sg') || hay.includes('singapore')) {
    return { label: 'Singapore, SG', lat: 1.35, lon: 103.82, country_code: 'SG' }
  }
  if (hay.includes('hk') || hay.includes('hong')) {
    return { label: 'Hong Kong, HK', lat: 22.32, lon: 114.17, country_code: 'HK' }
  }
  if (hay.includes('fra') || hay.includes('de') || hay.includes('frankfurt')) {
    return { label: 'Frankfurt, DE', lat: 50.11, lon: 8.68, country_code: 'DE' }
  }
  if (hay.includes('lon') || hay.includes('uk') || hay.includes('gb')) {
    return { label: 'London, GB', lat: 51.51, lon: -0.13, country_code: 'GB' }
  }
  if (hay.includes('nyc') || hay.includes('new-york')) {
    return { label: 'New York, US', lat: 40.71, lon: -74.01, country_code: 'US' }
  }
  // Default US West (Los Angeles) for lax/lisa/bay-94/pad-327/mos-eisley/cloud-city
  return { label: 'Los Angeles, US', lat: 34.05, lon: -118.24, country_code: 'US' }
}

function findCityId(geo: GeoLocationPref): string {
  const hit = COMMON_GEO_CITIES.find(
    c => Math.abs(c.lat - geo.lat) < 0.15 && Math.abs(c.lon - geo.lon) < 0.15,
  )
  return hit?.id ?? 'custom'
}

export function GeoMapSection({
  instance,
  allInstances,
  telemetrySnapshot,
  liveFlowEvents,
  preferences,
  effectiveMotion,
  locale,
  canSavePrefs = true,
  onSavePreferences,
  title,
  height = 310,
}: Props) {
  const isZh = locale === 'zh-CN'
  const [fetchedFlows, setFetchedFlows] = useState<LiveFlowEvent[]>([])
  const [mmdbLoaded, setMmdbLoaded] = useState<boolean>(
    Boolean(instance.capabilities?.live_flows?.geoip_mmdb_loaded),
  )

  // If caller did not supply liveFlowEvents (e.g. TelemetryView or RoutingView), read buffered live flows
  // once (read-only, never starts capture or modifies leases!) from online Outpost(s) so Hop 2 overlays live.
  useEffect(() => {
    if (liveFlowEvents !== undefined) {
      setFetchedFlows([])
      return
    }
    const outposts = allInstances.filter(i => i.product === 'outpost' && i.state === 'online')
    if (outposts.length === 0) {
      setFetchedFlows([])
      return
    }
    setMmdbLoaded(outposts.some(o => Boolean(o.capabilities?.live_flows?.geoip_mmdb_loaded)))
    let cancelled = false
    const ctrl = new AbortController()
    void Promise.all(
      outposts.map(op =>
        api
          .getLiveFlows(op.alias, { limit: 120 }, ctrl.signal)
          .then(res => ({ alias: op.alias, items: res.data.items ?? [] }))
          .catch(() => ({ alias: op.alias, items: [] as LiveFlowEvent[] })),
      ),
    ).then(results => {
      if (cancelled) return
      const merged: LiveFlowEvent[] = []
      for (const r of results) {
        for (const ev of r.items) merged.push(ev)
      }
      setFetchedFlows(merged)
    })
    return () => {
      cancelled = true
      ctrl.abort()
    }
  }, [allInstances, liveFlowEvents, telemetrySnapshot?.telemetry_revision])

  const effectiveFlows = liveFlowEvents ?? fetchedFlows

  const clientGeo: GeoLocationPref = useMemo(
    () =>
      preferences.client_geo ?? {
        label: isZh ? '北京 (CN)' : 'Beijing, CN',
        lat: 39.9,
        lon: 116.4,
        country_code: 'CN',
      },
    [preferences.client_geo, isZh],
  )

  const resolveInstanceGeo = (inst: InstanceSummary): GeoLocationPref => {
    const ov = preferences.instance_geo_overrides?.[inst.alias]
    if (ov) return ov
    return defaultGeoForInstance(inst)
  }

  const { nodes, arcs, targetHopCount } = useMemo(() => {
    const outNodes: GeoFlowNode[] = []
    const outArcs: GeoFlowArc[] = []

    const liveUp = telemetrySnapshot?.rates_bps?.upload ?? 0
    const liveDown = telemetrySnapshot?.rates_bps?.download ?? 0
    const totalRate = liveUp + liveDown
    const isActiveRate = telemetrySnapshot?.quality === 'measured' && totalRate > 0

    // 1. Client approximate origin node (privacy-preserving city-level)
    outNodes.push({
      id: 'client-origin',
      label: isZh ? `客户端 · ${clientGeo.label}` : `Client · ${clientGeo.label}`,
      kind: 'client',
      lat: clientGeo.lat,
      lon: clientGeo.lon,
      regionLabel: isZh ? '近似出发地（可在设置或右上角切换）' : 'Approximate origin (configurable)',
      status: isActiveRate || effectiveFlows.length > 0 ? 'healthy' : 'unknown',
      active: isActiveRate || effectiveFlows.length > 0,
    })

    const outposts = allInstances.filter(i => i.product === 'outpost')
    const hubs = allInstances.filter(i => i.product === 'hub')
    const byOutpostMap = new Map(
      (telemetrySnapshot?.by_outpost ?? []).map(r => [r.outpost_instance_id, r]),
    )

    // 2. Outpost nodes + Hop 1 (Client -> Outpost)
    const primaryOutpostNodeId =
      outposts.length > 0 ? `outpost-${(instance.product === 'outpost' ? instance : outposts[0]).alias}` : null

    for (const op of outposts) {
      const geo = resolveInstanceGeo(op)
      const opMetrics = byOutpostMap.get(op.instance_id)
      const opRate =
        instance.instance_id === op.instance_id
          ? totalRate
          : opMetrics
            ? opMetrics.upload_bps + opMetrics.download_bps
            : 0
      const opActive = op.state === 'online' && opRate > 0
      const rateLbl =
        opRate > 0
          ? `↑ ${formatUnitValue(opMetrics?.upload_bps ?? liveUp, 'bytes/s')} · ↓ ${formatUnitValue(opMetrics?.download_bps ?? liveDown, 'bytes/s')}`
          : undefined
      outNodes.push({
        id: `outpost-${op.alias}`,
        label: op.name ?? op.alias,
        kind: 'outpost',
        lat: geo.lat,
        lon: geo.lon,
        regionLabel: geo.label,
        subtitle: `OUTPOST · ${op.alias}`,
        status: op.state === 'online' ? 'healthy' : 'warning',
        active: opActive,
      })
      outArcs.push({
        id: `hop1-${op.alias}`,
        fromId: 'client-origin',
        toId: `outpost-${op.alias}`,
        kind: 'data',
        status: opActive ? 'healthy' : 'unknown',
        rateBps: opRate,
        active: opActive,
        label: rateLbl,
      })
    }

    // 3. Hub control-plane nodes + dashed control links (NEVER drawn as proxy data!)
    for (const hub of hubs) {
      const geo = resolveInstanceGeo(hub)
      outNodes.push({
        id: `hub-${hub.alias}`,
        label: hub.name ?? hub.alias,
        kind: 'hub',
        lat: geo.lat,
        lon: geo.lon,
        regionLabel: geo.label,
        subtitle: isZh ? 'HUB 控制面（不中转代理数据）' : 'HUB Control Plane (no proxy relay)',
        status: hub.state === 'online' ? 'healthy' : 'warning',
      })
      for (const op of outposts) {
        outArcs.push({
          id: `ctrl-${hub.alias}-${op.alias}`,
          fromId: `hub-${hub.alias}`,
          toId: `outpost-${op.alias}`,
          kind: 'control',
          status: hub.state === 'online' && op.state === 'online' ? 'healthy' : 'warning',
          active: false,
        })
      }
    }

    // 4. Hop 2: Outpost -> Target Service Regions aggregated from live_flows target_geo (Step B)
    const targetBuckets = new Map<
      string,
      { label: string; region: string; lat: number; lon: number; count: number; protocols: Set<string>; source: string }
    >()
    for (const ev of effectiveFlows) {
      const tg = ev.target_geo
      if (!tg || typeof tg.lat !== 'number' || typeof tg.lon !== 'number') continue
      const key = `${tg.country_code}:${tg.city ?? ''}`
      const cur = targetBuckets.get(key)
      if (cur) {
        cur.count += 1
        cur.protocols.add(ev.protocol)
      } else {
        targetBuckets.set(key, {
          label: tg.city ? `${tg.city} (${tg.country_code})` : `${tg.country_name} (${tg.country_code})`,
          region: `${tg.country_name}${tg.city ? ` · ${tg.city}` : ''}`,
          lat: tg.lat,
          lon: tg.lon,
          count: 1,
          protocols: new Set([ev.protocol]),
          source: tg.source,
        })
      }
    }

    let hop2Count = 0
    if (primaryOutpostNodeId) {
      const sortedTargets = [...targetBuckets.entries()]
        .sort((a, b) => b[1].count - a[1].count)
        .slice(0, 12)
      for (const [key, b] of sortedTargets) {
        const tid = `target-${key}`
        hop2Count += b.count
        outNodes.push({
          id: tid,
          label: b.label,
          kind: 'target',
          lat: b.lat,
          lon: b.lon,
          regionLabel: b.region,
          subtitle: `${b.count} ${isZh ? '条代理连接' : 'proxy flows'} · ${[...b.protocols].join(', ')} (${b.source})`,
          status: 'healthy',
          active: true,
          count: b.count,
        })
        outArcs.push({
          id: `hop2-${key}`,
          fromId: primaryOutpostNodeId,
          toId: tid,
          kind: 'target_hop',
          status: 'healthy',
          count: b.count,
          active: true,
          label: `${b.count}`,
        })
      }
    }

    return { nodes: outNodes, arcs: outArcs, targetHopCount: hop2Count }
  }, [allInstances, instance, telemetrySnapshot, effectiveFlows, clientGeo, preferences.instance_geo_overrides, isZh])

  const activeOutpost =
    instance.product === 'outpost'
      ? instance
      : allInstances.find(i => i.product === 'outpost')

  const handleClientCityChange = (cityId: string) => {
    if (!onSavePreferences) return
    const c = COMMON_GEO_CITIES.find(item => item.id === cityId)
    if (!c) return
    void onSavePreferences({
      ...preferences,
      client_geo: {
        label: isZh ? c.labelZh : c.label,
        lat: c.lat,
        lon: c.lon,
        country_code: c.countryCode,
      },
    })
  }

  const handleOutpostCityChange = (cityId: string) => {
    if (!onSavePreferences || !activeOutpost) return
    const c = COMMON_GEO_CITIES.find(item => item.id === cityId)
    if (!c) return
    void onSavePreferences({
      ...preferences,
      instance_geo_overrides: {
        ...(preferences.instance_geo_overrides ?? {}),
        [activeOutpost.alias]: {
          label: c.label,
          lat: c.lat,
          lon: c.lon,
          country_code: c.countryCode,
        },
      },
    })
  }

  const headerActions =
    canSavePrefs && onSavePreferences ? (
      <div className="inline-actions">
        <label className="compact-select">
          <span>{isZh ? '出发地' : 'Origin'}</span>
          <select
            aria-label={isZh ? '客户端近似出发地' : 'Client approximate origin'}
            data-testid="geo-client-city-select"
            value={findCityId(clientGeo)}
            onChange={e => handleClientCityChange(e.target.value)}
          >
            {COMMON_GEO_CITIES.map(c => (
              <option key={c.id} value={c.id}>
                {isZh ? c.labelZh : c.label}
              </option>
            ))}
          </select>
        </label>
        {activeOutpost && (
          <label className="compact-select">
            <span>{activeOutpost.alias}</span>
            <select
              aria-label={isZh ? 'Outpost 节点位置' : 'Outpost location'}
              data-testid="geo-outpost-city-select"
              value={findCityId(resolveInstanceGeo(activeOutpost))}
              onChange={e => handleOutpostCityChange(e.target.value)}
            >
              {COMMON_GEO_CITIES.map(c => (
                <option key={c.id} value={c.id}>
                  {isZh ? c.labelZh : c.label}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
    ) : undefined

  const mapTitle = title ?? (isZh ? '全球代理流量跳转图' : 'Global Proxy Traffic Hop Map')
  const subtitle = isZh
    ? `离线矢量地图 · 第一跳（近似出发地 → Outpost 实时速率）${
        targetHopCount > 0
          ? ` + 第二跳（已捕获 ${targetHopCount} 条目标地区跳转${mmdbLoaded ? ' · MMDB' : ' · 离线前缀'}）`
          : ' · 开启 Outpost 实时流向采集后自动叠加第二跳目标地区弧线'
      }`
    : `Offline vector map · Hop 1 (approx origin → Outpost live rate)${
        targetHopCount > 0
          ? ` + Hop 2 (${targetHopCount} target region hops · ${mmdbLoaded ? 'MMDB' : 'offline prefix'})`
          : ' · Start Outpost live capture to overlay Hop 2 target region arcs'
      }`
  const notice = isZh
    ? '仅展示经由 Outpost 代理的流量与已配置节点位置；客户端本地直连 (DIRECT) 不可观测。无流量时静默展示，不伪造动画。'
    : 'Shows only proxy traffic traversing Outpost and configured node locations; client-local DIRECT traffic is unobservable. Static when idle (zero fabricated animation).'

  return (
    <GeoFlowMap
      title={mapTitle}
      subtitle={subtitle}
      notice={notice}
      nodes={nodes}
      arcs={arcs}
      motion={effectiveMotion}
      height={height}
      headerActions={headerActions}
      pacificLabel={isZh ? '太平洋视角' : 'Pacific'}
      globalLabel={isZh ? '全球标准' : 'Global'}
      listToggleLabel={isZh ? '列表视图' : 'Table view'}
      mapToggleLabel={isZh ? '地图视图' : 'Map view'}
      legend={[
        { label: isZh ? '第一跳：客户端 → Outpost 代理流量' : 'Hop 1: Client → Outpost Proxy', kind: 'solid', status: 'healthy' },
        { label: isZh ? '第二跳：Outpost → 目标服务地区' : 'Hop 2: Outpost → Target Region', kind: 'target', status: 'info' },
        { label: isZh ? 'Hub 控制面关系（非数据中转）' : 'Hub Control Plane (no relay)', kind: 'dashed', status: 'info' },
      ]}
    />
  )
}
