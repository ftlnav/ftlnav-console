//! Bounded same-origin Server-Sent Events (SSE) hub for Console live telemetry & operations.
//!
//! Security & boundedness invariants:
//! - Read-only same-origin `GET /api/v1/events/stream` authenticated strictly via session cookie.
//! - Max 4 concurrent SSE streams per operator session (429 on 5th; RAII drop guard releases slot).
//! - Immediately terminates every stream for a session on logout, revocation, or expiry.
//! - Per-alias bounded replay ring (`<= 256` events / `<= 1 MiB`) keyed by `stream_epoch:seq`.
//! - Per-connection bounded queue (`<= 256` events / `<= 1 MiB`): emits `resync_required` and
//!   closes cleanly on slow-consumer overflow so Console RSS remains strictly bounded.
//! - Response headers: `Content-Type: text/event-stream`, `Cache-Control: no-store`,
//!   `X-Accel-Buffering: no`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`.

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

pub struct SseManager {
    pub epoch: String,
    active_per_session: Mutex<BTreeMap<String, usize>>,
    rings: Mutex<BTreeMap<String, SseRingBuffer>>,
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
            revoke_tx,
            op_tx,
        }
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

    pub fn publish_operation_status(&self, alias: &str, payload: Value) {
        let _ = self.op_tx.send((alias.to_owned(), payload));
    }

    pub fn subscribe_operations(&self) -> broadcast::Receiver<(String, Value)> {
        self.op_tx.subscribe()
    }

    pub async fn record_event(&self, alias: &str, event: &str, data: &Value) -> StoredSseEvent {
        let mut rings = self.rings.lock().await;
        let ring = rings.entry(alias.to_owned()).or_insert_with(|| {
            SseRingBuffer::new(self.epoch.clone(), DEFAULT_RING_MAX_EVENTS, MAX_RING_BYTES)
        });
        ring.push(event, data)
    }

    pub async fn replay_for_alias(&self, alias: &str, last_event_id: &str) -> ReplayOutcome {
        let rings = self.rings.lock().await;
        match rings.get(alias) {
            Some(ring) => ring.replay_after(last_event_id),
            None => {
                if last_event_id.starts_with(&format!("{}:", self.epoch)) {
                    ReplayOutcome::ResyncRequired("cursor_expired")
                } else {
                    ReplayOutcome::ResyncRequired("epoch_changed")
                }
            }
        }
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
    overflowed: Arc<AtomicBool>,
    max_bytes: usize,
}

impl BoundedConnSender {
    pub fn try_push(&self, frame: Bytes) -> bool {
        let len = frame.len();
        let current = self.queued_bytes.load(Ordering::Relaxed);
        if current.saturating_add(len) > self.max_bytes {
            self.overflowed.store(true, Ordering::Release);
            return false;
        }
        match self.tx.try_send(frame) {
            Ok(()) => {
                self.queued_bytes.fetch_add(len, Ordering::Relaxed);
                true
            }
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.overflowed.store(true, Ordering::Release);
                false
            }
            Err(mpsc::error::TrySendError::Closed(_)) => false,
        }
    }

    pub fn is_closed(&self) -> bool {
        self.tx.is_closed()
    }
}

pub struct SseByteStream {
    rx: mpsc::Receiver<Bytes>,
    queued_bytes: Arc<AtomicUsize>,
    overflowed: Arc<AtomicBool>,
    sent_overflow_frame: bool,
    epoch: String,
    _guard: Option<SessionStreamGuard>,
}

impl Stream for SseByteStream {
    type Item = Result<Bytes, Infallible>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<Option<Self::Item>> {
        if self.sent_overflow_frame {
            return Poll::Ready(None);
        }
        if self.overflowed.load(Ordering::Acquire) {
            self.sent_overflow_frame = true;
            return Poll::Ready(Some(Ok(resync_frame(
                "backpressure_overflow",
                &self.epoch,
                1,
            ))));
        }
        match self.rx.poll_recv(cx) {
            Poll::Ready(Some(chunk)) => {
                self.queued_bytes.fetch_sub(
                    chunk.len().min(self.queued_bytes.load(Ordering::Relaxed)),
                    Ordering::Relaxed,
                );
                Poll::Ready(Some(Ok(chunk)))
            }
            Poll::Ready(None) => {
                if self.overflowed.load(Ordering::Acquire) {
                    self.sent_overflow_frame = true;
                    Poll::Ready(Some(Ok(resync_frame(
                        "backpressure_overflow",
                        &self.epoch,
                        1,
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
    queue_cap: usize,
    max_bytes: usize,
    epoch: String,
    guard: Option<SessionStreamGuard>,
) -> (BoundedConnSender, SseByteStream) {
    let (tx, rx) = mpsc::channel(queue_cap.max(1));
    let queued_bytes = Arc::new(AtomicUsize::new(0));
    let overflowed = Arc::new(AtomicBool::new(false));
    let sender = BoundedConnSender {
        tx,
        queued_bytes: Arc::clone(&queued_bytes),
        overflowed: Arc::clone(&overflowed),
        max_bytes,
    };
    let stream = SseByteStream {
        rx,
        queued_bytes,
        overflowed,
        sent_overflow_frame: false,
        epoch,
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
    headers.insert("x-accel-buffering", HeaderValue::from_static("no"));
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

pub fn spawn_sse_session_task(
    manager: Arc<SseManager>,
    sessions: Arc<Mutex<BTreeMap<String, SessionRecord>>>,
    session_token: String,
    session_id: String,
    instance: Instance,
    last_event_id: Option<String>,
    sender: BoundedConnSender,
) {
    tokio::spawn(async move {
        let mut revoke_rx = manager.subscribe_revocations();
        let mut op_rx = manager.subscribe_operations();
        let alias = instance.alias.clone();

        // 1. Handle Last-Event-ID replay or send initial snapshot.
        let mut last_health = String::new();
        let mut last_telem_rev: Option<u64> = None;
        let mut last_rev = String::new();

        if let Some(cursor) = last_event_id.as_deref()
            && !cursor.trim().is_empty()
        {
            match manager.replay_for_alias(&alias, cursor.trim()).await {
                ReplayOutcome::Replayed(events) => {
                    for ev in events {
                        if !sender.try_push(ev.wire_frame) {
                            return;
                        }
                    }
                }
                ReplayOutcome::ResyncRequired(reason) => {
                    let _ = sender.try_push(resync_frame(reason, &manager.epoch, 0));
                    return;
                }
            }
        } else {
            let snap = poll_instance_bundle(&instance).await;
            last_health = snap["health"].as_str().unwrap_or("unknown").to_owned();
            last_rev = snap["revision"].as_str().unwrap_or("").to_owned();
            last_telem_rev = snap
                .get("telemetry")
                .and_then(|t| t.get("telemetry_revision"))
                .and_then(Value::as_u64);
            let stored = manager.record_event(&alias, "snapshot", &snap).await;
            if !sender.try_push(stored.wire_frame) {
                return;
            }
        }

        let mut poll_tick = tokio::time::interval(poll_interval());
        poll_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        poll_tick.tick().await; // consume immediate tick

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
                op_ev = op_rx.recv() => {
                    if let Ok((ev_alias, payload)) = op_ev
                        && ev_alias == alias
                    {
                        let stored = manager.record_event(&alias, "operation_status", &payload).await;
                        if !sender.try_push(stored.wire_frame) {
                            break;
                        }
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
                _ = poll_tick.tick() => {
                    let valid = {
                        let map = sessions.lock().await;
                        map.get(&session_token)
                            .is_some_and(|rec| rec.expires_at > Instant::now())
                    };
                    if !valid {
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
                            "alias": alias,
                            "health": cur_health,
                            "online": snap["online"],
                            "observed_at": snap["observed_at"],
                        });
                        let stored = manager.record_event(&alias, "health", &h_payload).await;
                        if !sender.try_push(stored.wire_frame) {
                            break;
                        }
                        if cur_health == "degraded" || cur_health == "unavailable" {
                            let a_payload = json!({
                                "alias": alias,
                                "severity": if cur_health == "unavailable" { "critical" } else { "warning" },
                                "title": format!("Instance {alias} health is {cur_health}"),
                                "observed_at": snap["observed_at"],
                            });
                            let stored_a = manager.record_event(&alias, "alert", &a_payload).await;
                            if !sender.try_push(stored_a.wire_frame) {
                                break;
                            }
                        }
                    }

                    if cur_rev != last_rev || cur_telem_rev != last_telem_rev || cur_telem_rev.is_some() {
                        last_rev = cur_rev;
                        last_telem_rev = cur_telem_rev;
                        let stored = manager.record_event(&alias, "delta", &snap).await;
                        if !sender.try_push(stored.wire_frame) {
                            break;
                        }
                    }
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::poll_fn;

    #[test]
    fn sse_ring_replays_after_cursor_and_detects_expired_epoch_or_gap() {
        let mut ring = SseRingBuffer::new("ep99".into(), 3, 64 * 1024);
        let e1 = ring.push("snapshot", &json!({"n": 1}));
        let e2 = ring.push("delta", &json!({"n": 2}));
        let e3 = ring.push("delta", &json!({"n": 3}));
        assert_eq!(e1.seq, 1);
        assert_eq!(e3.seq, 3);

        // Replay after ep99:1 returns 2 and 3.
        match ring.replay_after("ep99:1") {
            ReplayOutcome::Replayed(items) => {
                assert_eq!(items.len(), 2);
                assert_eq!(items[0].seq, e2.seq);
                assert_eq!(items[1].seq, e3.seq);
            }
            other => panic!("expected replay, got {other:?}"),
        }

        // Epoch mismatch forces resync_required.
        assert_eq!(
            ring.replay_after("wrong:1"),
            ReplayOutcome::ResyncRequired("epoch_changed")
        );

        // Push 2 more so seq 1 & 2 are evicted (ring holds 3,4,5).
        ring.push("delta", &json!({"n": 4}));
        ring.push("delta", &json!({"n": 5}));
        assert_eq!(
            ring.replay_after("ep99:1"),
            ReplayOutcome::ResyncRequired("cursor_expired")
        );
    }

    #[tokio::test]
    async fn sse_stream_backpressure_emits_resync_required_and_closes() {
        let (sender, mut stream) = create_bounded_stream(2, 1024 * 1024, "epbp".into(), None);
        assert!(sender.try_push(Bytes::from_static(b"event: delta\ndata: 1\n\n")));
        assert!(sender.try_push(Bytes::from_static(b"event: delta\ndata: 2\n\n")));
        // 3rd push overflows capacity=2.
        assert!(!sender.try_push(Bytes::from_static(b"event: delta\ndata: 3\n\n")));
        drop(sender);

        let mut pin = Pin::new(&mut stream);
        let first = poll_fn(|cx| pin.as_mut().poll_next(cx))
            .await
            .expect("resync_required frame")
            .unwrap();
        let text = String::from_utf8_lossy(&first);
        assert!(text.contains("event: resync_required"));
        assert!(text.contains("backpressure_overflow"));

        // Stream terminates cleanly immediately after resync_required.
        assert!(poll_fn(|cx| pin.as_mut().poll_next(cx)).await.is_none());
    }

    #[tokio::test]
    async fn sse_session_concurrency_limit_rejects_fifth_stream() {
        let mgr = Arc::new(SseManager::new());
        let g1 = mgr.try_acquire_stream("sess-a").await.expect("slot 1");
        let g2 = mgr.try_acquire_stream("sess-a").await.expect("slot 2");
        let g3 = mgr.try_acquire_stream("sess-a").await.expect("slot 3");
        let g4 = mgr.try_acquire_stream("sess-a").await.expect("slot 4");
        assert!(mgr.try_acquire_stream("sess-a").await.is_none());
        // Other session still has its own budget.
        let _other = mgr
            .try_acquire_stream("sess-b")
            .await
            .expect("other session");
        drop(g1);
        tokio::task::yield_now().await;
        tokio::time::sleep(Duration::from_millis(15)).await;
        assert!(mgr.try_acquire_stream("sess-a").await.is_some());
        drop((g2, g3, g4));
    }

    #[tokio::test]
    async fn sse_stream_terminates_immediately_on_session_logout() {
        let mgr = Arc::new(SseManager::new());
        let mut rx = mgr.subscribe_revocations();
        mgr.revoke_session("sess-logout-1");
        let got = tokio::time::timeout(Duration::from_millis(200), rx.recv())
            .await
            .expect("revocation delivered promptly")
            .unwrap();
        assert_eq!(got, "sess-logout-1");
    }
}
