//! Writing events: the INSERT itself, and the background thread that commits streamed events in batches

use std::sync::Mutex;

use rusqlite::{Connection, params};

use crate::{EventKind, usage_kind};

/// Insert used when the caller does not know the session's profile: it is read from the session row
const INSERT_EVENT_SQL: &str = "INSERT INTO events (session_id, ts, kind, payload, profile, usage_kind)
     VALUES (?1, ?2, ?3, ?4, (SELECT profile FROM sessions WHERE id = ?1), ?5)";

/// Insert used when the caller already knows the profile, which skips the correlated subquery
const INSERT_EVENT_WITH_PROFILE_SQL: &str = "INSERT INTO events (session_id, ts, kind, payload, profile, usage_kind) VALUES (?1, ?2, ?3, ?4, ?5, ?6)";

/// Write one event and return its id. `profile` None attributes it to the session's current profile
pub(crate) fn insert_event(conn: &Connection, session_id: &str, profile: Option<&str>, ts: i64, kind: EventKind, payload: &str) -> rusqlite::Result<i64> {
    let uk = usage_kind(kind, payload);
    match profile {
        Some(profile) => conn.prepare_cached(INSERT_EVENT_WITH_PROFILE_SQL)?.execute(params![session_id, ts, kind.as_str(), payload, profile, uk])?,
        None => conn.prepare_cached(INSERT_EVENT_SQL)?.execute(params![session_id, ts, kind.as_str(), payload, uk])?,
    };
    Ok(conn.last_insert_rowid())
}

pub(crate) struct PendingEvent {
    pub(crate) session_id: String,
    pub(crate) profile: Option<String>,
    pub(crate) ts: i64,
    pub(crate) kind: EventKind,
    pub(crate) payload: String,
}

enum BatchCmd {
    Event(PendingEvent),
    Flush(std::sync::mpsc::Sender<()>),
    Shutdown,
}

const BATCH_CHANNEL_CAP: usize = 4096;

const BATCH_MAX_SIZE: usize = 128;

const BATCH_MAX_WAIT: std::time::Duration = std::time::Duration::from_millis(25);

pub(crate) struct EventBatcher {
    tx: std::sync::mpsc::SyncSender<BatchCmd>,
    pending: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl EventBatcher {
    pub(crate) fn spawn(conn: std::sync::Arc<Mutex<Connection>>) -> Self {
        let (tx, rx) = std::sync::mpsc::sync_channel::<BatchCmd>(BATCH_CHANNEL_CAP);
        let pending = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let pending_bg = std::sync::Arc::clone(&pending);
        let handle =
            std::thread::Builder::new().name("plyfold-store-writer".into()).spawn(move || Self::run(conn, rx, pending_bg)).expect("spawn plyfold-store-writer");
        Self { tx, pending, handle: Some(handle) }
    }

    fn flush_batch(
        conn: &Mutex<Connection>,
        buf: &mut Vec<PendingEvent>,
        pending: &std::sync::atomic::AtomicUsize,
        waiters: &mut Vec<std::sync::mpsc::Sender<()>>,
    ) {
        if !buf.is_empty() {
            let count = buf.len();
            let mut guard = conn.lock().unwrap();
            if let Ok(tx) = guard.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate) {
                for ev in buf.drain(..) {
                    // One bad row must not lose the rest of the batch
                    let _ = insert_event(&tx, &ev.session_id, ev.profile.as_deref(), ev.ts, ev.kind, &ev.payload);
                }
                let _ = tx.commit();
            } else {
                buf.clear();
            }
            pending.fetch_sub(count, std::sync::atomic::Ordering::Release);
        }
        for reply in waiters.drain(..) {
            let _ = reply.send(());
        }
    }

    fn run(conn: std::sync::Arc<Mutex<Connection>>, rx: std::sync::mpsc::Receiver<BatchCmd>, pending: std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        let mut buf: Vec<PendingEvent> = Vec::with_capacity(BATCH_MAX_SIZE);
        let mut waiters: Vec<std::sync::mpsc::Sender<()>> = Vec::new();
        while let Ok(cmd) = rx.recv() {
            match cmd {
                BatchCmd::Event(ev) => {
                    buf.push(ev);
                    let deadline = std::time::Instant::now() + BATCH_MAX_WAIT;
                    let mut shutdown = false;
                    while buf.len() < BATCH_MAX_SIZE {
                        let Some(remaining) = deadline.checked_duration_since(std::time::Instant::now()) else {
                            break;
                        };
                        match rx.recv_timeout(remaining) {
                            Ok(BatchCmd::Event(ev)) => buf.push(ev),
                            Ok(BatchCmd::Flush(reply)) => {
                                waiters.push(reply);
                                break;
                            }
                            Ok(BatchCmd::Shutdown) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                                shutdown = true;
                                break;
                            }
                            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => break,
                        }
                    }
                    Self::flush_batch(&conn, &mut buf, &pending, &mut waiters);
                    if shutdown {
                        break;
                    }
                }
                BatchCmd::Flush(reply) => {
                    waiters.push(reply);
                    Self::flush_batch(&conn, &mut buf, &pending, &mut waiters);
                }
                BatchCmd::Shutdown => {
                    Self::flush_batch(&conn, &mut buf, &pending, &mut waiters);
                    break;
                }
            }
        }
        Self::flush_batch(&conn, &mut buf, &pending, &mut waiters);
    }

    pub(crate) fn enqueue(&self, ev: PendingEvent) -> Result<(), PendingEvent> {
        self.pending.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        if let Err(std::sync::mpsc::SendError(BatchCmd::Event(ev))) = self.tx.send(BatchCmd::Event(ev)) {
            self.pending.fetch_sub(1, std::sync::atomic::Ordering::Release);
            return Err(ev);
        }
        Ok(())
    }

    pub(crate) fn flush(&self) {
        if self.pending.load(std::sync::atomic::Ordering::Acquire) == 0 {
            return;
        }
        let (tx, rx) = std::sync::mpsc::channel();
        if self.tx.send(BatchCmd::Flush(tx)).is_ok() {
            let _ = rx.recv();
        }
    }
}

impl Drop for EventBatcher {
    fn drop(&mut self) {
        let _ = self.tx.send(BatchCmd::Shutdown);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}
