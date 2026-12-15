// Identical reads that arrive while one is already running share its result instead of starting their own. The
// window often asks for the same diff from several places at once (the Git pane, the comparison, a focus refresh),
// and each would otherwise run its own git processes over the same worktree. The window puts what it knows has
// changed (a commit it made, the session's status) in the key, so a read after such a change never joins one that
// started before it.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};

use tokio::sync::OnceCell;

type Slot<T> = Arc<OnceCell<Result<T, String>>>;

pub struct SingleFlight<T> {
    running: Mutex<HashMap<String, Slot<T>>>,
}

impl<T: Clone> SingleFlight<T> {
    pub fn new() -> Self {
        Self { running: Mutex::new(HashMap::new()) }
    }

    /// Run `work` for `key`, or wait for the run of it already going and take its result. Only runs in flight are
    /// shared: once one finishes, the next request for the key starts afresh (so a later change is always seen)
    pub async fn run<F, Fut>(&self, key: String, work: F) -> Result<T, String>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, String>>,
    {
        let slot = {
            let mut running = self.running.lock().unwrap();
            running.entry(key.clone()).or_insert_with(|| Arc::new(OnceCell::new())).clone()
        };
        // Whoever gets here drops the entry when done, finished or cancelled, if it is still this run's: a run left
        // behind would hand its result to every later request
        struct Leave<'a, T> {
            running: &'a Mutex<HashMap<String, Slot<T>>>,
            key: String,
            slot: Slot<T>,
        }
        impl<T> Drop for Leave<'_, T> {
            fn drop(&mut self) {
                let mut running = self.running.lock().unwrap();
                if running.get(&self.key).is_some_and(|current| Arc::ptr_eq(current, &self.slot)) {
                    running.remove(&self.key);
                }
            }
        }
        let _leave = Leave { running: &self.running, key, slot: slot.clone() };
        // A request whose first runner was dropped before finishing does the work itself
        slot.get_or_init(work).await.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    #[tokio::test]
    async fn requests_in_flight_share_one_run_and_later_ones_run_again() {
        let flight = Arc::new(SingleFlight::<usize>::new());
        let runs = Arc::new(AtomicUsize::new(0));
        let work = |runs: Arc<AtomicUsize>| async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            Ok(runs.fetch_add(1, Ordering::SeqCst) + 1)
        };
        let (a, b, c) = tokio::join!(
            flight.run("diff:s1".into(), || work(runs.clone())),
            flight.run("diff:s1".into(), || work(runs.clone())),
            flight.run("diff:s2".into(), || work(runs.clone())),
        );
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert_eq!(runs.load(Ordering::SeqCst), 2);
        let again = flight.run("diff:s1".into(), || work(runs.clone())).await;
        assert_eq!(again, Ok(3));
    }

    #[tokio::test]
    async fn a_cancelled_run_leaves_nothing_behind() {
        let flight = SingleFlight::<usize>::new();
        let slow = flight.run("k".into(), || async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            Ok(1)
        });
        assert!(tokio::time::timeout(Duration::from_millis(10), slow).await.is_err());
        assert_eq!(flight.run("k".into(), || async { Ok(2) }).await, Ok(2));
        assert_eq!(flight.run("k".into(), || async { Ok(3) }).await, Ok(3));
    }
}
