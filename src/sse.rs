//! Bounded same-origin Server-Sent Events (SSE) hub for Console live telemetry & operations.
//!
//! Security & boundedness invariants (008C P1-13 / C23):
//! - Read-only same-origin `GET /api/v1/events/stream` authenticated strictly via session cookie.
//! - Shared per-immutable-`instance_id` read-only collector: multiple tabs watching the same
//!   instance share ONE background Unix-socket poller (stopping automatically when subscriber
//!   count drops to 0).
//! - Supports single-tab aggregate stream (`alias=all` or omitted) streaming all registered
//!   instances over one same-origin SSE connection, as well as single-instance streams.
//! - Max 4 concurrent SSE streams per operator session (429 on 5th; RAII drop guard releases slot).
//! - Immediately terminates every stream for a session on logout, revocation, or expiry.
//! - Per-immutable-`instance_id` bounded replay ring (`<= 256` events / `<= 1 MiB`) keyed by
//!   `source_epoch:seq` where `source_epoch` binds both server epoch and immutable `instance_id`,
//!   so alias recreation with a new `instance_id` automatically rejects stale cursors.
//! - Per-connection bounded queue (`<= 256` events / `<= 1 MiB`): emits `resync_required` and
//!   closes cleanly on slow-consumer overflow so Console RSS remains strictly bounded.
//! - Zero secrets or write operations ever carried on SSE.

use crate::{
    adapter::call_v2,
    audit::utc_now,
    registry::Instance,
    session::{SessionRecord, random_hex},
};
use axum::{
    body::Body,
    http::{HeaderValue, StatusCode, header},
    response::Response,
};
use bytes::Bytes;
use futures_core::Stream;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, VecDeque},
    convert::Infallible,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    task::{Context as TaskContext, Poll},
    time::{Duration, Instant},
};
use tokio::sync::{Mutex, broadcast, mpsc};

pub const MAX_STREAMS_PER_SESSION: usize = 4;
pub const DEFAULT_RING_MAX_EVENTS: usize = 256;
pub const MAX_RING_BYTES: usize = 1_048_576;
pub const DEFAULT_CONN_QUEUE_EVENTS: usize = 256;
pub const MAX_CONN_QUEUE_BYTES: usize = 1_048_576;

pub fn poll_interval() -> Duration {
    let ms = std::env::var("FTLNAV_SSE_POLL_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(5_000)
        .clamp(200, 60_000);
    Duration::from_millis(ms)
}

pub fn keepalive_interval() -> Duration {
    let secs = std::env::var("FTLNAV_SSE_KEEPALIVE_SECS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(15)
        .clamp(2, 60);
    Duration::from_secs(secs)
}

pub fn conn_queue_capacity() -> usize {
    std::env::var("FTLNAV_SSE_QUEUE_CAP")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(DEFAULT_CONN_QUEUE_EVENTS)
        .clamp(2, DEFAULT_CONN_QUEUE_EVENTS)
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StoredSseEvent {
    pub seq: u64,
    pub event: String,
    pub wire_frame: Bytes,
}

#[derive(Debug)]
pub struct SseRingBuffer {
    pub epoch: String,
    next_seq: u64,
    max_events: usize,
    max_bytes: usize,
    total_bytes: usize,
    events: VecDeque<StoredSseEvent>,
}

#[derive(Debug, Eq, PartialEq)]
pub enum ReplayOutcome {
    Replayed(Vec<StoredSseEvent>),
    ResyncRequired(&'static str),
}

impl SseRingBuffer {
    pub fn new(epoch: String, max_events: usize, max_bytes: usize) -> Self {
        Self {
            epoch,
            next_seq: 1,
            max_events: max_events.max(1),
            max_bytes: max_bytes.max(1024),
            total_bytes: 0,
            events: VecDeque::new(),
        }
    }

    pub fn push(&mut self, event: &str, data: &Value) -> StoredSseEvent {
        let seq = self.next_seq;
        self.next_seq += 1;
        let id = format!("{}:{seq}", self.epoch);
        let wire = format_sse_frame(Some(&id), event, data);
        let len = wire.len();
        let stored = StoredSseEvent {
            seq,
            event: event.to_owned(),
            wire_frame: wire,
        };
        self.events.push_back(stored.clone());
        self.total_bytes += len;
        while self.events.len() > self.max_events || self.total_bytes > self.max_bytes {
            if let Some(old) = self.events.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(old.wire_frame.len());
            } else {
                break;
            }
        }
        stored
    }

    pub fn replay_after(&self, last_event_id: &str) -> ReplayOutcome {
        let Some((epoch, seq_str)) = last_event_id.rsplit_once(':') else {
            return ReplayOutcome::ResyncRequired("invalid_cursor");
        };
        if epoch != self.epoch {
            return ReplayOutcome::ResyncRequired("epoch_changed");
        }
        let Ok(last_seq) = seq_str.parse::<u64>() else {
            return ReplayOutcome::ResyncRequired("invalid_cursor");
        };
        let latest = self.next_seq.saturating_sub(1);
        if last_seq > latest {
            return ReplayOutcome::ResyncRequired("cursor_ahead");
        }
        if last_seq == latest {
            return ReplayOutcome::Replayed(Vec::new());
        }
        let Some(oldest) = self.events.front() else {
            return ReplayOutcome::ResyncRequired("cursor_expired");
        };
        if last_seq + 1 < oldest.seq {
            return ReplayOutcome::ResyncRequired("cursor_expired");
        }
        let out = self
            .events
            .iter()
            .filter(|e| e.seq > last_seq)
            .cloned()
            .collect();
        ReplayOutcome::Replayed(out)
    }
}

pub fn format_sse_frame(id: Option<&str>, event: &str, data: &Value) -> Bytes {
    let json_text = serde_json::to_string(data).unwrap_or_else(|_| "{}".into());
    let mut out = String::with_capacity(json_text.len() + 64);
    if let Some(id) = id {
        out.push_str("id: ");
        out.push_str(id);
        out.push('\n');
    }
    out.push_str("event: ");
    out.push_str(event);
    out.push('\n');
    for line in json_text.lines() {
        out.push_str("data: ");
        out.push_str(line);
        out.push('\n');
    }
    out.push('\n');
    Bytes::from(out)
}

pub fn resync_frame(reason: &str, epoch: &str, dropped: usize) -> Bytes {
    format_sse_frame(
        None,
        "resync_required",
        &json!({
            "reason": reason,
            "epoch": epoch,
            "dropped": dropped,
            "observed_at": utc_now(),
        }),
    )
}

struct SharedCollector {
    tx: broadcast::Sender<StoredSseEvent>,
    latest_snapshot: Arc<Mutex<Option<StoredSseEvent>>>,
}

pub struct SseManager {
    pub epoch: String,
    active_per_session: Mutex<BTreeMap<String, usize>>,
    /// Replay rings keyed by immutable `instance_id` (or `scope_key`).
    rings: Mutex<BTreeMap<String, SseRingBuffer>>,
    /// Shared per-immutable-`instance_id` collectors so N tabs poll each Unix socket only ONCE.
    collectors: Mutex<BTreeMap<String, SharedCollector>>,
    revoke_tx: broadcast::Sender<String>,
    op_tx: broadcast::Sender<(String, Value)>,
}

impl SseManager {
    pub fn new() -> Self {
        let epoch = random_hex(6).unwrap_or_else(|_| "ep0001".into());
        let (revoke_tx, _) = broadcast::channel(64);
        let (op_tx, _) = broadcast::channel(128);
        Self {
            epoch,
            active_per_session: Mutex::new(BTreeMap::new()),
            rings: Mutex::new(BTreeMap::new()),
            collectors: Mutex::new(BTreeMap::new()),
            revoke_tx,
            op_tx,
        }
    }

    pub fn scope_epoch(&self, scope_key: &str) -> String {
        let short: String = scope_key.chars().take(8).collect();
        format!("{}-{}", self.epoch, short)
    }

    pub async fn try_acquire_stream(
        self: &Arc<Self>,
        session_id: &str,
    ) -> Option<SessionStreamGuard> {
        let mut counts = self.active_per_session.lock().await;
        let current = counts.get(session_id).copied().unwrap_or(0);
        if current >= MAX_STREAMS_PER_SESSION {
            return None;
        }
        counts.insert(session_id.to_owned(), current + 1);
        Some(SessionStreamGuard {
            manager: Arc::clone(self),
            session_id: session_id.to_owned(),
        })
    }

    pub fn revoke_session(&self, session_id: &str) {
        let _ = self.revoke_tx.send(session_id.to_owned());
    }

    pub fn subscribe_revocations(&self) -> broadcast::Receiver<String> {
        self.revoke_tx.subscribe()
    }

    pub fn publish_operation_status(&self, scope_key: &str, payload: Value) {
        let _ = self.op_tx.send((scope_key.to_owned(), payload));
    }

    pub fn subscribe_operations(&self) -> broadcast::Receiver<(String, Value)> {
        self.op_tx.subscribe()
    }

    pub async fn record_event(&self, scope_key: &str, event: &str, data: &Value) -> StoredSseEvent {
        let mut rings = self.rings.lock().await;
        let ep = self.scope_epoch(scope_key);
        let ring = rings
            .entry(scope_key.to_owned())
            .or_insert_with(|| SseRingBuffer::new(ep, DEFAULT_RING_MAX_EVENTS, MAX_RING_BYTES));
        ring.push(event, data)
    }

    pub async fn replay_for_scope(&self, scope_key: &str, last_event_id: &str) -> ReplayOutcome {
        let rings = self.rings.lock().await;
        let ep = self.scope_epoch(scope_key);
        match rings.get(scope_key) {
            Some(ring) => ring.replay_after(last_event_id),
            None => {
                if last_event_id.starts_with(&format!("{ep}:")) {
                    ReplayOutcome::ResyncRequired("cursor_expired")
                } else {
                    ReplayOutcome::ResyncRequired("epoch_changed")
                }
            }
        }
    }

    /// Subscribe to (or start) the shared read-only collector for one immutable `instance_id`.
    /// Returns `(broadcast_rx, cached_initial_snapshot)`. Collector stops cleanly when all
    /// receivers drop.
    pub async fn subscribe_instance(
        self: &Arc<Self>,
        instance: Instance,
    ) -> (broadcast::Receiver<StoredSseEvent>, Option<StoredSseEvent>) {
        let key = instance.instance_id.to_string();
        let mut map = self.collectors.lock().await;
        if let Some(existing) = map.get(&key) {
            let rx = existing.tx.subscribe();
            let snap = existing.latest_snapshot.lock().await.clone();
            return (rx, snap);
        }

        let (tx, rx) = broadcast::channel(64);
        let latest_snapshot = Arc::new(Mutex::new(None));
        map.insert(
            key.clone(),
            SharedCollector {
                tx: tx.clone(),
                latest_snapshot: Arc::clone(&latest_snapshot),
            },
        );
        drop(map);

        let manager = Arc::clone(self);
        tokio::spawn(async move {
            let mut op_rx = manager.subscribe_operations();
            // Immediate initial poll for first subscriber
            let initial_snap = poll_instance_bundle(&instance).await;
            let mut last_health = initial_snap["health"]
                .as_str()
                .unwrap_or("unknown")
                .to_owned();
            let mut last_rev = initial_snap["revision"].as_str().unwrap_or("").to_owned();
            let mut last_telem_rev = initial_snap
                .get("telemetry")
                .and_then(|t| t.get("telemetry_revision"))
                .and_then(Value::as_u64);
            let stored_init = manager.record_event(&key, "snapshot", &initial_snap).await;
            *latest_snapshot.lock().await = Some(stored_init.clone());
            let _ = tx.send(stored_init);

            let mut poll_tick = tokio::time::interval(poll_interval());
            poll_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            poll_tick.tick().await;

            loop {
                if tx.receiver_count() == 0 {
                    break;
                }
                tokio::select! {
                    op_ev = op_rx.recv() => {
                        if let Ok((ev_key, payload)) = op_ev
                            && (ev_key == key || ev_key == instance.alias)
                        {
                            let stored = manager.record_event(&key, "operation_status", &payload).await;
                            let _ = tx.send(stored);
                        }
                    }
                    _ = poll_tick.tick() => {
                        if tx.receiver_count() == 0 {
                            break;
                        }
                        let snap = poll_instance_bundle(&instance).await;
                        let cur_health = snap["health"].as_str().unwrap_or("unknown").to_owned();
                        let cur_rev = snap["revision"].as_str().unwrap_or("").to_owned();
                        let cur_telem_rev = snap
                            .get("telemetry")
                            .and_then(|t| t.get("telemetry_revision"))
                            .and_then(Value::as_u64);

                        if cur_health != last_health {
                            last_health = cur_health.clone();
                            let h_payload = json!({
                                "alias": instance.alias,
                                "instance_id": key,
                                "product": instance.product,
                                "health": cur_health,
                                "online": snap["online"],
                                "observed_at": snap["observed_at"],
                            });
                            let stored = manager.record_event(&key, "health", &h_payload).await;
                            let _ = tx.send(stored);
                            if cur_health == "degraded" || cur_health == "unavailable" {
                                let a_payload = json!({
                                    "alias": instance.alias,
                                    "instance_id": key,
                                    "product": instance.product,
                                    "severity": if cur_health == "unavailable" { "critical" } else { "warning" },
                                    "title": format!("Instance {} health is {cur_health}", instance.alias),
                                    "observed_at": snap["observed_at"],
                                });
                                let stored_a = manager.record_event(&key, "alert", &a_payload).await;
                                let _ = tx.send(stored_a);
                            }
                        }

                        if cur_rev != last_rev || cur_telem_rev != last_telem_rev || cur_telem_rev.is_some() {
                            last_rev = cur_rev;
                            last_telem_rev = cur_telem_rev;
                            let stored = manager.record_event(&key, "delta", &snap).await;
                            *latest_snapshot.lock().await = Some(stored.clone());
                            let _ = tx.send(stored);
                        }
                    }
                }
            }

            // Remove collector once no subscribers remain
            let mut map = manager.collectors.lock().await;
            if let Some(c) = map.get(&key)
                && c.tx.receiver_count() == 0
            {
                map.remove(&key);
            }
        });

        (rx, None)
    }

    #[cfg(test)]
    pub async fn active_collector_count(&self) -> usize {
        self.collectors.lock().await.len()
    }
}

pub struct SessionStreamGuard {
    manager: Arc<SseManager>,
    session_id: String,
}

impl Drop for SessionStreamGuard {
    fn drop(&mut self) {
        let manager = Arc::clone(&self.manager);
        let session_id = self.session_id.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let mut counts = manager.active_per_session.lock().await;
                if let Some(c) = counts.get_mut(&session_id) {
                    if *c <= 1 {
                        counts.remove(&session_id);
                    } else {
                        *c -= 1;
                    }
                }
            });
        }
    }
}

/// Bounded sender for one SSE client connection. Tracks both event count (mpsc capacity)
/// and queued byte volume (`<= MAX_CONN_QUEUE_BYTES`). On overflow, latches `resync_required`
/// and drops the sender so the client receives one clean `resync_required` frame and EOF.
pub struct BoundedConnSender {
    tx: mpsc::Sender<Bytes>,
    queued_bytes: Arc<AtomicUsize>,
    max_bytes: usize,
    overflowed: Arc<AtomicBool>,
    dropped_count: Arc<AtomicUsize>,
}

impl BoundedConnSender {
    pub fn try_push(&self, frame: Bytes) -> bool {
        if self.overflowed.load(Ordering::Acquire) {
            return false;
        }
        let len = frame.len();
        let prev = self.queued_bytes.fetch_add(len, Ordering::AcqRel);
        if prev + len > self.max_bytes {
            self.queued_bytes.fetch_sub(len, Ordering::AcqRel);
            self.dropped_count.fetch_add(1, Ordering::AcqRel);
            self.overflowed.store(true, Ordering::Release);
            return false;
        }
        match self.tx.try_send(frame) {
            Ok(()) => true,
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.queued_bytes.fetch_sub(len, Ordering::AcqRel);
                self.dropped_count.fetch_add(1, Ordering::AcqRel);
                self.overflowed.store(true, Ordering::Release);
                false
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                self.queued_bytes.fetch_sub(len, Ordering::AcqRel);
                false
            }
        }
    }

    pub fn is_closed(&self) -> bool {
        self.tx.is_closed() || self.overflowed.load(Ordering::Acquire)
    }
}

pub struct SseByteStream {
    rx: mpsc::Receiver<Bytes>,
    queued_bytes: Arc<AtomicUsize>,
    overflowed: Arc<AtomicBool>,
    dropped_count: Arc<AtomicUsize>,
    epoch: String,
    resync_emitted: bool,
    _guard: Option<SessionStreamGuard>,
}

impl Stream for SseByteStream {
    type Item = Result<Bytes, Infallible>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<Option<Self::Item>> {
        if self.overflowed.load(Ordering::Acquire) {
            if !self.resync_emitted {
                self.resync_emitted = true;
                let dropped = self.dropped_count.load(Ordering::Acquire).max(1);
                return Poll::Ready(Some(Ok(resync_frame(
                    "slow_consumer_overflow",
                    &self.epoch,
                    dropped,
                ))));
            }
            return Poll::Ready(None);
        }
        match Pin::new(&mut self.rx).poll_recv(cx) {
            Poll::Ready(Some(chunk)) => {
                self.queued_bytes.fetch_sub(chunk.len(), Ordering::AcqRel);
                Poll::Ready(Some(Ok(chunk)))
            }
            Poll::Ready(None) => {
                if self.overflowed.load(Ordering::Acquire) && !self.resync_emitted {
                    self.resync_emitted = true;
                    let dropped = self.dropped_count.load(Ordering::Acquire).max(1);
                    Poll::Ready(Some(Ok(resync_frame(
                        "slow_consumer_overflow",
                        &self.epoch,
                        dropped,
                    ))))
                } else {
                    Poll::Ready(None)
                }
            }
            Poll::Pending => Poll::Pending,
        }
    }
}

pub fn create_bounded_stream(
    queue_events: usize,
    max_bytes: usize,
    epoch: String,
    guard: Option<SessionStreamGuard>,
) -> (BoundedConnSender, SseByteStream) {
    let (tx, rx) = mpsc::channel(queue_events.max(2));
    let queued_bytes = Arc::new(AtomicUsize::new(0));
    let overflowed = Arc::new(AtomicBool::new(false));
    let dropped_count = Arc::new(AtomicUsize::new(0));
    let sender = BoundedConnSender {
        tx,
        queued_bytes: Arc::clone(&queued_bytes),
        max_bytes: max_bytes.max(512),
        overflowed: Arc::clone(&overflowed),
        dropped_count: Arc::clone(&dropped_count),
    };
    let stream = SseByteStream {
        rx,
        queued_bytes,
        overflowed,
        dropped_count,
        epoch,
        resync_emitted: false,
        _guard: guard,
    };
    (sender, stream)
}

pub fn sse_response(stream: SseByteStream) -> Response {
    let mut resp = Response::new(Body::from_stream(stream));
    *resp.status_mut() = StatusCode::OK;
    let headers = resp.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/event-stream; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::HeaderName::from_static("x-accel-buffering"),
        HeaderValue::from_static("no"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    resp
}

/// Poll an instance's live status, telemetry snapshot, telemetry events, certificates, pairs, and endpoints.
async fn poll_instance_bundle(instance: &Instance) -> Value {
    let req_id = random_hex(6).unwrap_or_else(|_| "sse".into());
    let timeout = Duration::from_secs(3);
    let (status_res, telem_res, events_res, certs_res, pairs_res, endpoints_res) = tokio::join!(
        call_v2(instance, &req_id, "status", json!({}), timeout),
        call_v2(instance, &req_id, "telemetry.snapshot", json!({}), timeout),
        call_v2(
            instance,
            &req_id,
            "telemetry.events",
            json!({"limit": 30}),
            timeout
        ),
        call_v2(instance, &req_id, "certificates.status", json!({}), timeout),
        call_v2(instance, &req_id, "federation.pairs", json!({}), timeout),
        call_v2(instance, &req_id, "endpoints.list", json!({}), timeout),
    );

    let (online, revision, observed_at, status_data) = match status_res {
        Ok(ok) => (true, ok.revision, ok.observed_at, Some(ok.result)),
        Err(err) => (
            false,
            err.revision.unwrap_or_default(),
            err.observed_at.unwrap_or_else(utc_now),
            None,
        ),
    };
    let (telemetry, telemetry_error) = match telem_res {
        Ok(ok) => (Some(ok.result), None),
        Err(err) => (None, Some(err.code)),
    };
    let telemetry_events = events_res
        .ok()
        .and_then(|ok| ok.result.get("items").cloned());
    let certificates = certs_res
        .ok()
        .and_then(|ok| ok.result.get("certificates").cloned());
    let pairs = pairs_res
        .ok()
        .and_then(|ok| ok.result.get("items").cloned());
    let endpoints = endpoints_res
        .ok()
        .and_then(|ok| ok.result.get("items").cloned());

    let health = status_data
        .as_ref()
        .and_then(|s| s.get("health").and_then(Value::as_str))
        .unwrap_or(if online { "ready" } else { "unavailable" });

    json!({
        "alias": instance.alias,
        "product": instance.product,
        "instance_id": instance.instance_id.to_string(),
        "online": online,
        "health": health,
        "revision": revision,
        "observed_at": observed_at,
        "status": status_data,
        "telemetry": telemetry,
        "telemetry_error": telemetry_error,
        "telemetry_events": telemetry_events,
        "certificates": certificates,
        "pairs": pairs,
        "endpoints": endpoints,
    })
}

/// Forward events from one or more shared per-`instance_id` collectors onto a single
/// authenticated, bounded SSE client stream.
pub fn spawn_sse_session_task(
    manager: Arc<SseManager>,
    sessions: Arc<Mutex<BTreeMap<String, SessionRecord>>>,
    session_token: String,
    session_id: String,
    instances: Vec<Instance>,
    last_event_id: Option<String>,
    sender: BoundedConnSender,
) {
    tokio::spawn(async move {
        if instances.is_empty() {
            return;
        }
        let mut revoke_rx = manager.subscribe_revocations();
        let single_scope_key = if instances.len() == 1 {
            Some(instances[0].instance_id.to_string())
        } else {
            None
        };

        // 1. Handle Last-Event-ID replay for single-instance streams (or reject stale epoch).
        let mut replayed = false;
        if let Some(cursor) = last_event_id.as_deref()
            && !cursor.trim().is_empty()
        {
            if let Some(scope_key) = single_scope_key.as_deref() {
                match manager.replay_for_scope(scope_key, cursor.trim()).await {
                    ReplayOutcome::Replayed(events) => {
                        replayed = true;
                        for ev in events {
                            if !sender.try_push(ev.wire_frame) {
                                return;
                            }
                        }
                    }
                    ReplayOutcome::ResyncRequired(reason) => {
                        let ep = manager.scope_epoch(scope_key);
                        let _ = sender.try_push(resync_frame(reason, &ep, 0));
                        return;
                    }
                }
            } else {
                // Aggregate stream cursor check: require matching server epoch prefix
                if !cursor.trim().starts_with(&manager.epoch) {
                    let _ = sender.try_push(resync_frame("epoch_changed", &manager.epoch, 0));
                    return;
                }
            }
        }

        // 2. Subscribe to shared per-instance collectors and merge via one bounded mpsc fan-in.
        let (fan_tx, mut fan_rx) = mpsc::channel::<StoredSseEvent>(128);
        let mut forwarders = Vec::with_capacity(instances.len());
        for inst in instances {
            let (mut rx, cached_snap) = manager.subscribe_instance(inst).await;
            if !replayed
                && let Some(snap) = cached_snap
                && !sender.try_push(snap.wire_frame)
            {
                return;
            }
            let ftx = fan_tx.clone();
            forwarders.push(tokio::spawn(async move {
                loop {
                    match rx.recv().await {
                        Ok(ev) => {
                            if ftx.send(ev).await.is_err() {
                                break;
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            // Slow broadcast consumer: break so outer loop emits resync_required
                            break;
                        }
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }));
        }
        drop(fan_tx);

        let mut keepalive_tick = tokio::time::interval(keepalive_interval());
        keepalive_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        keepalive_tick.tick().await;

        loop {
            if sender.is_closed() {
                break;
            }
            tokio::select! {
                revoked = revoke_rx.recv() => {
                    if let Ok(revoked_sid) = revoked
                        && revoked_sid == session_id
                    {
                        break;
                    }
                }
                _ = keepalive_tick.tick() => {
                    let valid = {
                        let map = sessions.lock().await;
                        map.get(&session_token)
                            .is_some_and(|rec| rec.expires_at > Instant::now())
                    };
                    if !valid {
                        break;
                    }
                    if !sender.try_push(Bytes::from_static(b": keepalive\n\n")) {
                        break;
                    }
                }
                maybe_ev = fan_rx.recv() => {
                    let valid = {
                        let map = sessions.lock().await;
                        map.get(&session_token)
                            .is_some_and(|rec| rec.expires_at > Instant::now())
                    };
                    if !valid {
                        break;
                    }
                    match maybe_ev {
                        Some(ev) => {
                            if !sender.try_push(ev.wire_frame) {
                                break;
                            }
                        }
                        None => break,
                    }
                }
            }
        }

        for h in forwarders {
            h.abort();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::poll_fn;

    #[test]
    fn sse_ring_replays_after_cursor_and_detects_expired_epoch_or_gap() {
        let mut ring = SseRingBuffer::new("ep42".into(), 3, 64_000);
        let e1 = ring.push("snapshot", &json!({"n": 1}));
        let e2 = ring.push("delta", &json!({"n": 2}));
        let e3 = ring.push("delta", &json!({"n": 3}));
        assert_eq!(e1.seq, 1);
        assert_eq!(e3.seq, 3);

        assert_eq!(
            ring.replay_after("ep42:1"),
            ReplayOutcome::Replayed(vec![e2.clone(), e3.clone()])
        );
        assert_eq!(ring.replay_after("ep42:3"), ReplayOutcome::Replayed(vec![]));
        assert_eq!(
            ring.replay_after("old:1"),
            ReplayOutcome::ResyncRequired("epoch_changed")
        );
        assert_eq!(
            ring.replay_after("ep42:99"),
            ReplayOutcome::ResyncRequired("cursor_ahead")
        );

        let _e4 = ring.push("delta", &json!({"n": 4}));
        let _e5 = ring.push("delta", &json!({"n": 5}));
        assert_eq!(
            ring.replay_after("ep42:1"),
            ReplayOutcome::ResyncRequired("cursor_expired")
        );
    }

    #[tokio::test]
    async fn sse_stream_backpressure_emits_resync_required_and_closes() {
        let (sender, mut stream) = create_bounded_stream(2, 1024, "ep99".into(), None);
        assert!(sender.try_push(format_sse_frame(Some("ep99:1"), "delta", &json!({"a": 1}))));
        assert!(sender.try_push(format_sse_frame(Some("ep99:2"), "delta", &json!({"a": 2}))));
        assert!(!sender.try_push(format_sse_frame(Some("ep99:3"), "delta", &json!({"a": 3}))));
        drop(sender);

        let first = poll_fn(|cx| Pin::new(&mut stream).poll_next(cx)).await;
        let text = String::from_utf8(first.unwrap().unwrap().to_vec()).unwrap();
        assert!(text.contains("event: resync_required"));
        assert!(text.contains("slow_consumer_overflow"));

        let eof = poll_fn(|cx| Pin::new(&mut stream).poll_next(cx)).await;
        assert!(eof.is_none());
    }

    #[tokio::test]
    async fn sse_session_concurrency_limit_rejects_fifth_stream() {
        let mgr = Arc::new(SseManager::new());
        let g1 = mgr.try_acquire_stream("sess-1").await.unwrap();
        let g2 = mgr.try_acquire_stream("sess-1").await.unwrap();
        let g3 = mgr.try_acquire_stream("sess-1").await.unwrap();
        let g4 = mgr.try_acquire_stream("sess-1").await.unwrap();
        assert!(mgr.try_acquire_stream("sess-1").await.is_none());
        let g_other = mgr.try_acquire_stream("sess-2").await;
        assert!(g_other.is_some());
        drop(g1);
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(mgr.try_acquire_stream("sess-1").await.is_some());
        drop((g2, g3, g4, g_other));
    }

    #[tokio::test]
    async fn sse_stream_terminates_immediately_on_session_logout() {
        let mgr = Arc::new(SseManager::new());
        let mut rx = mgr.subscribe_revocations();
        mgr.revoke_session("sess-logout");
        let got = rx.recv().await.unwrap();
        assert_eq!(got, "sess-logout");
    }

    #[tokio::test]
    async fn sse_scope_epoch_isolates_alias_recreation_with_new_instance_id() {
        let mgr = Arc::new(SseManager::new());
        let old_id = "11111111-1111-4111-8111-111111111111";
        let new_id = "22222222-2222-4222-8222-222222222222";
        let ev = mgr
            .record_event(old_id, "snapshot", &json!({"ok": true}))
            .await;
        let old_cursor = format!("{}:{}", mgr.scope_epoch(old_id), ev.seq);
        assert_eq!(mgr.active_collector_count().await, 0);
        // Replaying old instance's cursor against recreated instance with new UUID MUST require resync!
        assert_eq!(
            mgr.replay_for_scope(new_id, &old_cursor).await,
            ReplayOutcome::ResyncRequired("epoch_changed")
        );
    }
}
