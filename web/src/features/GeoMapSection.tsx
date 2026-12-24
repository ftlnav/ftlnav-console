import { useEffect, useMemo, useState } from 'react'
import { formatUnitValue } from '@dashboard-collections/framework/charts'
import {
  GeoFlowMap,
  type GeoFlowArc,
  type GeoFlowNode,
} from '@dashboard-collections/framework/geo'
import { StatusBadge } from '@dashboard-collections/framework/overlays'
import {
  api,
  type ConsolePreferences,
  type InstanceSummary,
  type LiveFlowEvent,
  type ResolvedGeoInfo,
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

function compactPlaceLabel(raw: string): string {
  const stripped = raw.replace(/\s*\([^)]*\)/g, '').trim()
  return stripped.length > 20 ? `${stripped.slice(0, 19)}…` : stripped
}

function inferTimeZone(cc: string | undefined | null, lon: number): string | undefined {
  switch ((cc ?? '').toUpperCase()) {
    case 'JP':
      return 'Asia/Tokyo'
    case 'CN':
      return 'Asia/Shanghai'
    case 'HK':
      return 'Asia/Hong_Kong'
    case 'TW':
      return 'Asia/Taipei'
    case 'SG':
      return 'Asia/Singapore'
    case 'KR':
      return 'Asia/Seoul'
    case 'GB':
      return 'Europe/London'
    case 'DE':
      return 'Europe/Berlin'
    case 'NL':
      return 'Europe/Amsterdam'
    case 'FR':
      return 'Europe/Paris'
    case 'AU':
      return lon < 130 ? 'Australia/Perth' : 'Australia/Sydney'
    case 'CA':
      return lon < -114 ? 'America/Vancouver' : 'America/Toronto'
    case 'US':
      if (lon < -140) return 'Pacific/Honolulu'
      if (lon < -114) return 'America/Los_Angeles'
      if (lon < -101) return 'America/Denver'
      if (lon < -85) return 'America/Chicago'
      return 'America/New_York'
    default:
      return undefined
  }
}

export function GeoMapSection({
  instance,
  allInstances,
  telemetrySnapshot,
  liveFlowEvents,
  preferences,
  effectiveMotion,
  locale,
  title,
  height = 350,
}: Props) {
  const isZh = locale === 'zh-CN'
  const [fetchedFlowsByOutpost, setFetchedFlowsByOutpost] = useState<
    Array<{ outpostId: string; items: LiveFlowEvent[] }>
  >([])
  const [localOutpostSnapshots, setLocalOutpostSnapshots] = useState<
    Map<string, TelemetrySnapshot>
  >(() => new Map())
  const [mmdbLoaded, setMmdbLoaded] = useState<boolean>(
    Boolean(instance.capabilities?.live_flows?.geoip_mmdb_loaded),
  )

  // Read-only probe of online local Outposts for buffered Hop-2 target_geo & real client_origins / outpost_geo
  useEffect(() => {
    const outposts = allInstances.filter(i => i.product === 'outpost' && i.state === 'online')
    if (outposts.length === 0) {
      setFetchedFlowsByOutpost([])
      setLocalOutpostSnapshots(new Map())
      return
    }
    setMmdbLoaded(outposts.some(o => Boolean(o.capabilities?.live_flows?.geoip_mmdb_loaded)))
    let cancelled = false
    const ctrl = new AbortController()
    void Promise.all(
      outposts.map(async op => {
        const [flowsRes, snapRes] = await Promise.all([
          liveFlowEvents !== undefined
            ? Promise.resolve({ items: [] as LiveFlowEvent[] })
            : api
                .getLiveFlows(op.alias, { limit: 120 }, ctrl.signal)
                .then(r => ({ items: r.data.items ?? [] }))
                .catch(() => ({ items: [] as LiveFlowEvent[] })),
          op.instance_id === instance.instance_id && telemetrySnapshot
            ? Promise.resolve(telemetrySnapshot)
            : api
                .getTelemetrySnapshot(op.alias, ctrl.signal)
                .then(r => r.data)
                .catch(() => null),
        ])
        return { outpostId: op.instance_id, items: flowsRes.items, snap: snapRes }
      }),
    ).then(results => {
      if (cancelled) return
      if (liveFlowEvents === undefined) {
        setFetchedFlowsByOutpost(results.map(r => ({ outpostId: r.outpostId, items: r.items })))
      }
      const nextSnaps = new Map<string, TelemetrySnapshot>()
      for (const r of results) {
        if (r.snap) nextSnaps.set(r.outpostId, r.snap)
      }
      setLocalOutpostSnapshots(nextSnaps)
    })
    return () => {
      cancelled = true
      ctrl.abort()
    }
  }, [allInstances, instance.instance_id, liveFlowEvents, telemetrySnapshot?.telemetry_revision])

  const { nodes, arcs, targetHopCount, realClientOriginCount, geoSourceBadge } = useMemo(() => {
    const outNodes: GeoFlowNode[] = []
    const outArcs: GeoFlowArc[] = []
    const nowSec = Math.floor(Date.now() / 1000)

    const byOutpostMap = new Map(
      (telemetrySnapshot?.by_outpost ?? []).map(r => [r.outpost_instance_id, r]),
    )
    const deviceOutpostRates = new Map<string, { up: number; down: number }>()
    for (const row of telemetrySnapshot?.by_device_outpost ?? []) {
      deviceOutpostRates.set(`${row.device_id}::${row.outpost_instance_id}`, {
        up: row.upload_bps,
        down: row.download_bps,
      })
    }

    // 1. Collect all real Outpost nodes (BOTH federated remote Outposts e.g. Pad 327 in Tokyo AND local Outposts e.g. Bay 94 in LAX!)
    interface ResolvedOutpostPin {
      outpostId: string
      nodeId: string
      name: string
      online: boolean
      geo: ResolvedGeoInfo
      upBps: number
      downBps: number
      bytes24h: number
    }
    const outpostPins = new Map<string, ResolvedOutpostPin>()

    // 1a. Federated Outpost directory from Hub telemetrySnapshot (covers remote servers!)
    for (const dir of telemetrySnapshot?.outpost_directory ?? []) {
      const localInst = allInstances.find(i => i.instance_id === dir.outpost_instance_id)
      const localSnap = localOutpostSnapshots.get(dir.outpost_instance_id)
      const ov = localInst ? preferences.instance_geo_overrides?.[localInst.alias] : undefined
      const rawGeo: ResolvedGeoInfo | null = ov
        ? {
            country_code: ov.country_code ?? 'US',
            country_name: ov.label,
            city: ov.label,
            lat: ov.lat,
            lon: ov.lon,
            time_zone: inferTimeZone(ov.country_code, ov.lon),
            source: 'override',
          }
        : dir.geo ?? localSnap?.outpost_geo ?? null
      if (!rawGeo) continue
      const opMetrics = byOutpostMap.get(dir.outpost_instance_id)
      outpostPins.set(dir.outpost_instance_id, {
        outpostId: dir.outpost_instance_id,
        nodeId: `outpost-${dir.outpost_instance_id}`,
        name: dir.name,
        online: dir.status === 'active',
        geo: {
          ...rawGeo,
          time_zone: rawGeo.time_zone ?? inferTimeZone(rawGeo.country_code, rawGeo.lon),
        },
        upBps: opMetrics?.upload_bps ?? localSnap?.rates_bps?.upload ?? 0,
        downBps: opMetrics?.download_bps ?? localSnap?.rates_bps?.download ?? 0,
        bytes24h: opMetrics ? opMetrics.upload_bytes_24h + opMetrics.download_bytes_24h : 0,
      })
    }

    // 1b. Local Outposts (when viewing Outpost workspace directly or standalone Outpost deployment)
    for (const op of allInstances.filter(i => i.product === 'outpost')) {
      if (outpostPins.has(op.instance_id)) continue
      const snap =
        op.instance_id === instance.instance_id
          ? telemetrySnapshot
          : localOutpostSnapshots.get(op.instance_id)
      const ov = preferences.instance_geo_overrides?.[op.alias]
      const capGeo = op.capabilities?.geo_location
      const rawGeo: ResolvedGeoInfo | null = ov
        ? {
            country_code: ov.country_code ?? 'US',
            country_name: ov.label,
            city: ov.label,
            lat: ov.lat,
            lon: ov.lon,
            time_zone: inferTimeZone(ov.country_code, ov.lon),
            source: 'override',
          }
        : snap?.outpost_geo ??
          (capGeo
            ? {
                country_code: capGeo.country_code ?? 'US',
                country_name: capGeo.label,
                city: capGeo.label,
                lat: capGeo.lat,
                lon: capGeo.lon,
                time_zone: inferTimeZone(capGeo.country_code, capGeo.lon),
                source: 'config',
              }
            : null)
      if (!rawGeo) continue
      const tot24 = snap?.totals_bytes?.['24h']?.total ?? 0
      outpostPins.set(op.instance_id, {
        outpostId: op.instance_id,
        nodeId: `outpost-${op.instance_id}`,
        name: op.name ?? op.alias,
        online: op.state === 'online',
        geo: {
          ...rawGeo,
          time_zone: rawGeo.time_zone ?? inferTimeZone(rawGeo.country_code, rawGeo.lon),
        },
        upBps: snap?.rates_bps?.upload ?? 0,
        downBps: snap?.rates_bps?.download ?? 0,
        bytes24h: tot24,
      })
    }

    let usedMmdb = mmdbLoaded
    for (const pin of outpostPins.values()) {
      if (pin.geo.source === 'mmdb') usedMmdb = true
      const rateTotal = pin.upBps + pin.downBps
      const regionStr = pin.geo.city
        ? `${pin.geo.city}, ${pin.geo.country_code}`
        : `${pin.geo.country_name} (${pin.geo.country_code})`
      outNodes.push({
        id: pin.nodeId,
        label: pin.name,
        kind: 'outpost',
        lat: pin.geo.lat,
        lon: pin.geo.lon,
        timeZone: pin.geo.time_zone ?? undefined,
        regionLabel: `${regionStr} (${pin.geo.source === 'mmdb' ? 'IP MMDB' : pin.geo.source})`,
        subtitle:
          rateTotal > 0
            ? `↑ ${formatUnitValue(pin.upBps, 'bytes/s')} · ↓ ${formatUnitValue(pin.downBps, 'bytes/s')}`
            : `OUTPOST · 24h ${formatUnitValue(pin.bytes24h, 'bytes')}`,
        status: pin.online ? 'healthy' : 'warning',
        active: pin.online && rateTotal > 0,
      })
    }

    // 2. Real Client IP Geolocation Origins (merged from Hub federated presence + local Outpost socket/core observation)
    const rawOrigins = [...(telemetrySnapshot?.client_origins ?? [])]
    for (const [oid, snap] of localOutpostSnapshots.entries()) {
      for (const co of snap.client_origins ?? []) {
        rawOrigins.push({ ...co, outpost_instance_id: co.outpost_instance_id ?? oid })
      }
    }

    interface AggClientRegion {
      regionKey: string
      label: string
      lat: number
      lon: number
      timeZone?: string
      source: string
      devices: Set<string>
      protocols: Set<string>
      outpostLinks: Map<string, { active: boolean; upBps: number; downBps: number; conns: number }>
    }
    const clientRegions = new Map<string, AggClientRegion>()
    for (const co of rawOrigins) {
      if (nowSec - co.last_seen_ts > 1_200) continue
      if (co.source === 'mmdb') usedMmdb = true
      const oid = co.outpost_instance_id ?? (instance.product === 'outpost' ? instance.instance_id : '')
      let entry = clientRegions.get(co.region_key)
      if (!entry) {
        entry = {
          regionKey: co.region_key,
          label: co.label,
          lat: co.lat,
          lon: co.lon,
          timeZone: co.time_zone ?? inferTimeZone(co.country_code, co.lon),
          source: co.source,
          devices: new Set<string>(),
          protocols: new Set<string>(),
          outpostLinks: new Map(),
        }
        clientRegions.set(co.region_key, entry)
      }
      if (co.device_name) {
        entry.devices.add(co.user_name ? `${co.user_name} / ${co.device_name}` : co.device_name)
      }
      entry.protocols.add(co.protocol)
      if (oid && outpostPins.has(oid)) {
        const pin = outpostPins.get(oid)!
        const doRate = co.device_id ? deviceOutpostRates.get(`${co.device_id}::${oid}`) : undefined
        const up = doRate?.up ?? pin.upBps
        const down = doRate?.down ?? pin.downBps
        const isFresh = nowSec - co.last_seen_ts <= 180 || up + down > 0
        const prev = entry.outpostLinks.get(oid)
        entry.outpostLinks.set(oid, {
          active: (prev?.active ?? false) || isFresh,
          upBps: Math.max(prev?.upBps ?? 0, up),
          downBps: Math.max(prev?.downBps ?? 0, down),
          conns: (prev?.conns ?? 0) + co.active_connections,
        })
      }
    }

    for (const [rKey, reg] of clientRegions.entries()) {
      const cNodeId = `client-ip-${rKey}`
      const anyActive = [...reg.outpostLinks.values()].some(l => l.active)
      const devList = [...reg.devices]
      const shortPlace = compactPlaceLabel(reg.label)
      const nodeTitle =
        devList.length === 1
          ? devList[0]!
          : `${isZh ? '客户端' : 'Client'} · ${shortPlace}`
      outNodes.push({
        id: cNodeId,
        label: nodeTitle,
        kind: 'client',
        lat: reg.lat,
        lon: reg.lon,
        timeZone: reg.timeZone,
        regionLabel: `${reg.label} · ${isZh ? '客户端实际出口 IP 定位' : 'Resolved from client IP'} (${reg.source})`,
        subtitle:
          devList.length > 1
            ? `${devList.join(', ')} · ${[...reg.protocols].join(', ')}`
            : [...reg.protocols].join(', '),
        status: anyActive ? 'healthy' : 'unknown',
        active: anyActive,
      })

      // Draw Hop 1 (Client -> Outpost) ONLY for active links!
      for (const [oid, lk] of reg.outpostLinks.entries()) {
        if (!lk.active) continue
        const pin = outpostPins.get(oid)
        if (!pin) continue
        const rTotal = lk.upBps + lk.downBps
        outArcs.push({
          id: `hop1-${rKey}-${oid}`,
          fromId: cNodeId,
          toId: pin.nodeId,
          kind: 'data',
          status: 'healthy',
          rateBps: Math.max(1, rTotal || 1),
          active: true,
          label:
            rTotal > 0
              ? `↑ ${formatUnitValue(lk.upBps, 'bytes/s')} · ↓ ${formatUnitValue(lk.downBps, 'bytes/s')}`
              : undefined,
        })
      }
    }

    // Optional explicit user override fallback ONLY if user saved preferences.client_geo AND zero real client IPs observed yet
    if (clientRegions.size === 0 && preferences.client_geo) {
      const cg = preferences.client_geo
      outNodes.push({
        id: 'client-configured-fallback',
        label: `${isZh ? '预设出发地' : 'Preset Origin'} · ${cg.label}`,
        kind: 'client',
        lat: cg.lat,
        lon: cg.lon,
        timeZone: inferTimeZone(cg.country_code, cg.lon),
        regionLabel: isZh ? '手动预设位置（尚无实时客户端连接）' : 'Preset location (no active client IP yet)',
        status: 'unknown',
        active: false,
      })
    }

    // 3. Hop 2: Outpost -> Target Service Regions aggregated per Outpost from live_flows target_geo
    const flowGroups: Array<{ outpostId: string; items: LiveFlowEvent[] }> =
      liveFlowEvents !== undefined
        ? [
            {
              outpostId:
                instance.product === 'outpost'
                  ? instance.instance_id
                  : [...outpostPins.keys()][0] ?? '',
              items: liveFlowEvents,
            },
          ]
        : fetchedFlowsByOutpost

    const targetNodesMap = new Map<
      string,
      {
        label: string
        region: string
        cc: string
        lat: number
        lon: number
        totalCount: number
        protocols: Set<string>
        source: string
        byOutpost: Map<string, number>
      }
    >()

    for (const fg of flowGroups) {
      if (!fg.outpostId || !outpostPins.has(fg.outpostId)) continue
      for (const ev of fg.items) {
        const tg = ev.target_geo
        if (!tg || typeof tg.lat !== 'number' || typeof tg.lon !== 'number') continue
        if (tg.source === 'mmdb') usedMmdb = true
        const key = `${tg.country_code}:${tg.city ?? ''}`
        let cur = targetNodesMap.get(key)
        if (!cur) {
          const shortCity = tg.city ? compactPlaceLabel(tg.city) : tg.country_name
          cur = {
            label: `${shortCity} (${tg.country_code})`,
            region: `${tg.country_name}${tg.city ? ` · ${tg.city}` : ''}`,
            cc: tg.country_code,
            lat: tg.lat,
            lon: tg.lon,
            totalCount: 0,
            protocols: new Set<string>(),
            source: tg.source,
            byOutpost: new Map<string, number>(),
          }
          targetNodesMap.set(key, cur)
        }
        cur.totalCount += 1
        cur.protocols.add(ev.protocol)
        cur.byOutpost.set(fg.outpostId, (cur.byOutpost.get(fg.outpostId) ?? 0) + 1)
      }
    }

    let hop2Count = 0
    const sortedTargets = [...targetNodesMap.entries()]
      .sort((a, b) => b[1].totalCount - a[1].totalCount)
      .slice(0, 12)
    for (const [key, b] of sortedTargets) {
      const tid = `target-${key}`
      hop2Count += b.totalCount
      outNodes.push({
        id: tid,
        label: b.label,
        kind: 'target',
        lat: b.lat,
        lon: b.lon,
        timeZone: inferTimeZone(b.cc, b.lon),
        regionLabel: b.region,
        subtitle: `${b.totalCount} ${isZh ? '条代理连接' : 'proxy flows'} · ${[...b.protocols].join(', ')} (${b.source})`,
        status: 'healthy',
        active: true,
        count: b.totalCount,
      })
      for (const [oid, cnt] of b.byOutpost.entries()) {
        const pin = outpostPins.get(oid)
        if (!pin) continue
        outArcs.push({
          id: `hop2-${oid}-${key}`,
          fromId: pin.nodeId,
          toId: tid,
          kind: 'target_hop',
          status: 'healthy',
          count: cnt,
          active: true,
          label: `${cnt}`,
        })
      }
    }

    const badge = usedMmdb
      ? isZh
        ? '真实 IP 离线定位 (MMDB)'
        : 'Real IP GeoIP (MMDB)'
      : isZh
        ? '真实 IP 离线前缀定位'
        : 'Real IP Offline Prefix'

    return {
      nodes: outNodes,
      arcs: outArcs,
      targetHopCount: hop2Count,
      realClientOriginCount: clientRegions.size,
      geoSourceBadge: badge,
    }
  }, [
    allInstances,
    instance,
    telemetrySnapshot,
    localOutpostSnapshots,
    liveFlowEvents,
    fetchedFlowsByOutpost,
    preferences.client_geo,
    preferences.instance_geo_overrides,
    mmdbLoaded,
    isZh,
  ])

  const headerActions = (
    <StatusBadge
      status={realClientOriginCount > 0 ? 'healthy' : 'info'}
      label={geoSourceBadge}
    />
  )

  const mapTitle = title ?? (isZh ? '全球代理链路与实时光照地图' : 'Global Proxy Hop & Solar Map')
  const subtitle = isZh
    ? `基于客户端与 Outpost 实际公网 IP 离线解析（原始客户端 IP 仅内存脱敏定位、绝不落盘）${
        realClientOriginCount > 0
          ? ` · 已定位 ${realClientOriginCount} 个活跃客户端出发区`
          : ' · 客户端建立代理连接后自动显示实际出发位置'
      }${targetHopCount > 0 ? ` · 已叠加 ${targetHopCount} 条第二跳目标地区弧线` : ''}`
    : `Resolved offline from actual Client & Outpost public IPs (raw client IPs discarded in memory)${
        realClientOriginCount > 0
          ? ` · ${realClientOriginCount} active client origin(s)`
          : ' · Client origin appears automatically upon proxy connection'
      }${targetHopCount > 0 ? ` · ${targetHopCount} Hop-2 target flows` : ''}`
  const notice = isZh
    ? '仅绘制实际存在活跃连接的代理链路与节点真实 IP 位置；支持 2D 限幅放大平移（<=2.4x）、3D 地球拖拽旋转、实时晨昏线光照与悬停当地时间提示。客户端直连 (DIRECT) 不可观测。'
    : 'Draws only active proxy links and real IP node locations; supports bounded 2D zoom/pan (<=2.4x), interactive 3D globe rotation, live solar terminator, and local-time HUD tooltips. Client DIRECT traffic is unobservable.'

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
      pacificLabel={isZh ? '2D 太平洋' : '2D Pacific'}
      globalLabel={isZh ? '2D 全球' : '2D Global'}
      globeLabel={isZh ? '3D 地球' : '3D Globe'}
      solarLabels={
        isZh
          ? { toggle: '实时光照', day: '白昼', twilight: '晨昏', night: '夜间', localTime: '当地时间' }
          : { toggle: 'Solar', day: 'DAY', twilight: 'TWILIGHT', night: 'NIGHT', localTime: 'LOCAL' }
      }
      listToggleLabel={isZh ? '列表视图' : 'Table view'}
      mapToggleLabel={isZh ? '地图视图' : 'Map view'}
      legend={[
        { label: isZh ? '第一跳：在线客户端实际 IP → Outpost 实时速率' : 'Hop 1: Real Client IP → Outpost Live Rate', kind: 'solid', status: 'healthy' },
        { label: isZh ? '第二跳：Outpost → 目标服务地区' : 'Hop 2: Outpost → Target Region', kind: 'target', status: 'info' },
      ]}
    />
  )
}
