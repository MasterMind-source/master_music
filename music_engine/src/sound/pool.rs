use super::{auth::FileIdentity, sample::DecodedSample};
use crate::model::*;
use serde_json::json;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex, OnceLock,
    },
};

pub(super) const INSTRUMENT_BYTES: usize = 512 * 1024 * 1024;
const PROCESS_BYTES: usize = 1024 * 1024 * 1024;
const MAX_CACHED: usize = 256;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum Key {
    Sf2(FileIdentity),
    Sample(FileIdentity, u32),
}

pub(crate) enum Asset {
    Sf2(oxisynth::SoundFont),
    Sample(DecodedSample),
}

pub(crate) struct Resident {
    pub(crate) asset: Asset,
    _reservation: Reservation,
}

pub(super) fn exceeded(scope: &str, limit: usize, requested: usize) -> String {
    format!(
        "resource_budget_exceeded|{}",
        json!({
            "scope":scope, "limit_bytes":limit, "requested_bytes":requested
        })
    )
}

struct Reservation {
    live: Arc<AtomicUsize>,
    bytes: usize,
}

impl Reservation {
    fn shrink(&mut self, bytes: usize) {
        assert!(bytes <= self.bytes);
        self.live.fetch_sub(self.bytes - bytes, Ordering::Relaxed);
        self.bytes = bytes;
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        self.live.fetch_sub(self.bytes, Ordering::Relaxed);
    }
}

type Load = OnceLock<Res<Arc<Resident>>>;

#[derive(Default)]
struct State {
    ready: HashMap<Key, Arc<Resident>>,
    lru: VecDeque<Key>,
    loading: HashMap<Key, Arc<Load>>,
}

pub(super) struct SamplePool {
    state: Mutex<State>,
    live: Arc<AtomicUsize>,
    limit: usize,
}

impl SamplePool {
    pub fn global() -> &'static Self {
        static POOL: OnceLock<SamplePool> = OnceLock::new();
        POOL.get_or_init(|| Self::new(PROCESS_BYTES))
    }

    pub(super) fn new(limit: usize) -> Self {
        Self {
            state: Mutex::default(),
            live: Arc::default(),
            limit,
        }
    }

    fn reserve(&self, bytes: usize) -> Res<Reservation> {
        loop {
            let mut state = self.state.lock().unwrap();
            let live = self.live.load(Ordering::Relaxed);
            if live.saturating_add(bytes) <= self.limit {
                self.live.fetch_add(bytes, Ordering::Relaxed);
                return Ok(Reservation {
                    live: self.live.clone(),
                    bytes,
                });
            }
            // Active renders keep their own references. Evict only idle assets.
            let index = state
                .lru
                .iter()
                .position(|key| Arc::strong_count(&state.ready[key]) == 1)
                .ok_or_else(|| exceeded("process", self.limit, live.saturating_add(bytes)))?;
            let key = state.lru.remove(index).unwrap();
            let evicted = state.ready.remove(&key);
            drop(state);
            drop(evicted);
        }
    }

    pub fn load(
        &self,
        key: Key,
        load: impl FnOnce(&mut Admission<'_>) -> Res<(Asset, usize)>,
    ) -> Res<Arc<Resident>> {
        let gate = {
            let mut state = self.state.lock().unwrap();
            if let Some(asset) = state.ready.get(&key).cloned() {
                state.lru.retain(|k| *k != key);
                state.lru.push_back(key);
                return Ok(asset);
            }
            state.loading.entry(key).or_default().clone()
        };

        let result = gate
            .get_or_init(|| {
                let mut admission = Admission {
                    pool: self,
                    reservation: None,
                };
                let (asset, resident_bytes) = load(&mut admission)?;
                let mut reservation = admission.reservation.unwrap();
                reservation.shrink(resident_bytes);
                Ok(Arc::new(Resident {
                    asset,
                    _reservation: reservation,
                }))
            })
            .clone();

        let mut state = self.state.lock().unwrap();
        let mut evicted = None;
        if state
            .loading
            .get(&key)
            .is_some_and(|current| Arc::ptr_eq(current, &gate))
        {
            state.loading.remove(&key);
            if let Ok(asset) = &result {
                if state.ready.len() >= MAX_CACHED {
                    if let Some(index) = state
                        .lru
                        .iter()
                        .position(|key| Arc::strong_count(&state.ready[key]) == 1)
                    {
                        let oldest = state.lru.remove(index).unwrap();
                        evicted = state.ready.remove(&oldest);
                    }
                }
                state.ready.insert(key, asset.clone());
                state.lru.push_back(key);
            }
        }
        drop(state);
        drop(evicted);
        result
    }
}

pub(super) struct Admission<'a> {
    pool: &'a SamplePool,
    reservation: Option<Reservation>,
}

impl Admission<'_> {
    pub fn reserve(&mut self, bytes: usize, scratch: usize) -> Res<()> {
        if bytes > INSTRUMENT_BYTES {
            return Err(exceeded("instrument", INSTRUMENT_BYTES, bytes));
        }
        let reserved = self.reservation.as_ref().map_or(0, |r| r.bytes);
        let mut additional = self
            .pool
            .reserve(bytes.saturating_add(scratch).saturating_sub(reserved))?;
        if let Some(reservation) = &mut self.reservation {
            reservation.bytes += additional.bytes;
            additional.bytes = 0;
        } else {
            self.reservation = Some(additional);
        }
        Ok(())
    }
}

#[derive(Default)]
pub struct RenderBudget {
    keys: HashSet<Key>,
    bytes: usize,
}

impl RenderBudget {
    pub(super) fn pin(&mut self, key: Key, bytes: usize) -> Res<()> {
        if self.keys.contains(&key) {
            return Ok(());
        }
        let requested = self.bytes.saturating_add(bytes);
        if requested > INSTRUMENT_BYTES {
            return Err(exceeded("render", INSTRUMENT_BYTES, requested));
        }
        self.keys.insert(key);
        self.bytes = requested;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{atomic::AtomicUsize, Barrier};

    fn key(ino: u64) -> Key {
        Key::Sample(
            FileIdentity {
                dev: 0,
                ino,
                len: 0,
                mtime: (0, 0),
                ctime: (0, 0),
            },
            48000,
        )
    }

    fn load(pool: &SamplePool, ino: u64) -> Res<Arc<Resident>> {
        pool.load(key(ino), |admission| {
            admission.reserve(8, 0)?;
            Ok((
                Asset::Sample(DecodedSample {
                    samples: vec![[0.; 2]],
                    sample_rate: 48000,
                }),
                8,
            ))
        })
    }

    #[test]
    fn concurrent_loads_coalesce_and_pins_count_after_eviction() {
        let pool = SamplePool::new(8);
        let start = Barrier::new(2);
        let loads = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            let run = || {
                start.wait();
                pool.load(key(1), |admission| {
                    loads.fetch_add(1, Ordering::Relaxed);
                    admission.reserve(8, 0)?;
                    Ok((
                        Asset::Sample(DecodedSample {
                            samples: vec![[0.; 2]],
                            sample_rate: 48000,
                        }),
                        8,
                    ))
                })
                .unwrap()
            };
            let other = scope.spawn(run);
            let a = run();
            let b = other.join().unwrap();
            assert!(Arc::ptr_eq(&a, &b));
            assert_eq!(loads.load(Ordering::Relaxed), 1);
            pool.state.lock().unwrap().ready.clear();
            pool.state.lock().unwrap().lru.clear();
            assert!(load(&pool, 2).is_err());
            drop(a);
            assert!(load(&pool, 2).is_err());
            drop(b);
            assert!(load(&pool, 2).is_ok());
        });
    }
}
