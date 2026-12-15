// Identical reads that arrive while one is already running share its result instead of starting their own. The
// window often asks for the same diff from several places at once (the Git pane, the comparison, a focus refresh),
// and each would otherwise run its own git processes over the same worktree.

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
        let (slot, leader) = {
            let mut running = self.running.lock().unwrap();
            match running.get(&key) {
                Some(slot) => (slot.clone(), false),
                None => {
                    let slot: Slot<T> = Arc::new(OnceCell::new());
                    running.insert(key.clone(), slot.clone());
                    (slot, true)
                }
            }
        };
        if !leader {
            // The leader may be dropped (its window request cancelled) before it finishes: then this one does the work
            return slot.get_or_init(work).await.clone();
        }
        let result = slot.get_or_init(work).await.clone();
        let mut running = self.running.lock().unwrap();
        if running.get(&key).is_some_and(|current| Arc::ptr_eq(current, &slot)) {
            running.remove(&key);
        }
        result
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
}
