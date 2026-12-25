use std::collections::VecDeque;

use serde::{Deserialize, Serialize};

pub const DEFAULT_MAX_ACTIVE_RELAYS: usize = 5;
pub const DEFAULT_MAX_WAITING_ROOMS: usize = 20;
pub const DEFAULT_RELAY_TURN_LIMIT_MS: u64 = 300_000;
pub const DEFAULT_RELAY_TURN_WARN_MS: u64 = 30_000;
pub const DEFAULT_MAX_GRANT_TTL_MS: u64 = 1_800_000;

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct QueueConfig {
    pub max_active: usize,
    pub max_waiting: usize,
    pub turn_limit_ms: u64,
    pub turn_warn_lead_ms: u64,
    pub max_grant_ttl_ms: u64,
}

impl Default for QueueConfig {
    fn default() -> Self {
        Self {
            max_active: DEFAULT_MAX_ACTIVE_RELAYS,
            max_waiting: DEFAULT_MAX_WAITING_ROOMS,
            turn_limit_ms: DEFAULT_RELAY_TURN_LIMIT_MS,
            turn_warn_lead_ms: DEFAULT_RELAY_TURN_WARN_MS,
            max_grant_ttl_ms: DEFAULT_MAX_GRANT_TTL_MS,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActiveRelay {
    pub room_id: String,
    pub grant_id: String,
    pub granted_at_ms: u64,
    pub turn_expires_at_ms: Option<u64>,
    pub warn_sent: bool,
    pub safety_expires_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WaitingRoom {
    pub room_id: String,
    pub enqueued_at_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RelayQueueState {
    pub active: Vec<ActiveRelay>,
    pub waiting: VecDeque<WaitingRoom>,
    pub next_grant_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EnqueueOutcome {
    Granted {
        grant_id: String,
        turn_expires_at_ms: Option<u64>,
    },
    AlreadyGranted {
        grant_id: String,
        turn_expires_at_ms: Option<u64>,
    },
    Queued {
        position: usize,
    },
    AlreadyQueued {
        position: usize,
    },
    Full,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromotedGrant {
    pub room_id: String,
    pub grant_id: String,
    pub turn_expires_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PositionUpdate {
    pub room_id: String,
    pub position: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseOutcome {
    pub released: bool,
    pub promoted: Option<PromotedGrant>,
    pub position_updates: Vec<PositionUpdate>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnWarningNotice {
    pub room_id: String,
    pub grant_id: String,
    pub remaining_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnEndedNotice {
    pub room_id: String,
    pub grant_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TimerTickOutcome {
    pub warnings: Vec<TurnWarningNotice>,
    pub ended: Vec<TurnEndedNotice>,
    pub promoted: Vec<PromotedGrant>,
    pub position_updates: Vec<PositionUpdate>,
}

impl RelayQueueState {
    pub fn enqueue(
        &mut self,
        room_id: String,
        now_ms: u64,
        cfg: &QueueConfig,
    ) -> EnqueueOutcome {
        if let Some(existing) = self.active.iter().find(|item| item.room_id == room_id) {
            return EnqueueOutcome::AlreadyGranted {
                grant_id: existing.grant_id.clone(),
                turn_expires_at_ms: existing.turn_expires_at_ms,
            };
        }

        if let Some(idx) = self.waiting.iter().position(|item| item.room_id == room_id) {
            return EnqueueOutcome::AlreadyQueued { position: idx + 1 };
        }

        if self.active.len() < cfg.max_active && self.waiting.is_empty() {
            let grant_id = self.allocate_grant_id();
            self.active.push(ActiveRelay {
                room_id,
                grant_id: grant_id.clone(),
                granted_at_ms: now_ms,
                turn_expires_at_ms: None,
                warn_sent: false,
                safety_expires_at_ms: now_ms.saturating_add(cfg.max_grant_ttl_ms),
            });
            return EnqueueOutcome::Granted {
                grant_id,
                turn_expires_at_ms: None,
            };
        }

        if self.waiting.len() >= cfg.max_waiting {
            return EnqueueOutcome::Full;
        }

        self.waiting.push_back(WaitingRoom {
            room_id,
            enqueued_at_ms: now_ms,
        });
        let position = self.waiting.len();

        // Turn limit activates only while rooms are waiting.
        for slot in &mut self.active {
            if slot.turn_expires_at_ms.is_none() {
                slot.turn_expires_at_ms = Some(now_ms.saturating_add(cfg.turn_limit_ms));
                slot.warn_sent = false;
            }
        }

        EnqueueOutcome::Queued { position }
    }

    pub fn release(&mut self, room_id: &str, now_ms: u64, cfg: &QueueConfig) -> ReleaseOutcome {
        if let Some(wait_idx) = self.waiting.iter().position(|item| item.room_id == room_id) {
            self.waiting.remove(wait_idx);
            let position_updates = self.collect_positions_from(wait_idx);
            if self.waiting.is_empty() {
                self.clear_turn_limits();
            }
            return ReleaseOutcome {
                released: true,
                promoted: None,
                position_updates,
            };
        }

        let Some(active_idx) = self.active.iter().position(|item| item.room_id == room_id) else {
            return ReleaseOutcome {
                released: false,
                promoted: None,
                position_updates: Vec::new(),
            };
        };

        self.active.remove(active_idx);

        let mut promoted = None;
        let mut position_updates = Vec::new();

        if self.active.len() < cfg.max_active {
            if let Some(next_room) = self.waiting.pop_front() {
                let grant_id = self.allocate_grant_id();
                let turn_expires_at_ms = if self.waiting.is_empty() {
                    self.clear_turn_limits();
                    None
                } else {
                    Some(now_ms.saturating_add(cfg.turn_limit_ms))
                };

                self.active.push(ActiveRelay {
                    room_id: next_room.room_id.clone(),
                    grant_id: grant_id.clone(),
                    granted_at_ms: now_ms,
                    turn_expires_at_ms,
                    warn_sent: false,
                    safety_expires_at_ms: now_ms.saturating_add(cfg.max_grant_ttl_ms),
                });

                promoted = Some(PromotedGrant {
                    room_id: next_room.room_id,
                    grant_id,
                    turn_expires_at_ms,
                });
                position_updates = self.collect_positions_from(0);
            }
        }

        ReleaseOutcome {
            released: true,
            promoted,
            position_updates,
        }
    }

    pub fn process_timers(&mut self, now_ms: u64, cfg: &QueueConfig) -> TimerTickOutcome {
        let mut outcome = TimerTickOutcome::default();
        let has_waiters = !self.waiting.is_empty();

        let mut remaining_active = Vec::with_capacity(self.active.len());
        for slot in self.active.drain(..) {
            let safety_expired = slot.safety_expires_at_ms <= now_ms;
            let turn_expired = has_waiters
                && slot
                    .turn_expires_at_ms
                    .is_some_and(|deadline| deadline <= now_ms);

            if safety_expired || turn_expired {
                outcome.ended.push(TurnEndedNotice {
                    room_id: slot.room_id,
                    grant_id: slot.grant_id,
                });
            } else {
                remaining_active.push(slot);
            }
        }
        self.active = remaining_active;

        let mut promoted_any = false;
        while self.active.len() < cfg.max_active {
            let Some(next_room) = self.waiting.pop_front() else {
                break;
            };
            promoted_any = true;
            let grant_id = self.allocate_grant_id();
            let turn_expires_at_ms = if self.waiting.is_empty() {
                None
            } else {
                Some(now_ms.saturating_add(cfg.turn_limit_ms))
            };
            self.active.push(ActiveRelay {
                room_id: next_room.room_id.clone(),
                grant_id: grant_id.clone(),
                granted_at_ms: now_ms,
                turn_expires_at_ms,
                warn_sent: false,
                safety_expires_at_ms: now_ms.saturating_add(cfg.max_grant_ttl_ms),
            });
            outcome.promoted.push(PromotedGrant {
                room_id: next_room.room_id,
                grant_id,
                turn_expires_at_ms,
            });
        }

        if self.waiting.is_empty() {
            self.clear_turn_limits();
        } else {
            if promoted_any {
                outcome.position_updates = self.collect_positions_from(0);
            }
            for slot in &mut self.active {
                if let Some(deadline) = slot.turn_expires_at_ms {
                    if !slot.warn_sent && now_ms.saturating_add(cfg.turn_warn_lead_ms) >= deadline {
                        slot.warn_sent = true;
                        outcome.warnings.push(TurnWarningNotice {
                            room_id: slot.room_id.clone(),
                            grant_id: slot.grant_id.clone(),
                            remaining_ms: deadline.saturating_sub(now_ms),
                        });
                    }
                }
            }
        }

        outcome
    }

    pub fn next_alarm_ms(&self, cfg: &QueueConfig) -> Option<u64> {
        let mut earliest: Option<u64> = None;
        let mut push = |ts: u64| {
            earliest = Some(match earliest {
                Some(cur) => cur.min(ts),
                None => ts,
            });
        };

        let has_waiters = !self.waiting.is_empty();
        for slot in &self.active {
            push(slot.safety_expires_at_ms);
            if has_waiters {
                if let Some(deadline) = slot.turn_expires_at_ms {
                    if !slot.warn_sent {
                        push(deadline.saturating_sub(cfg.turn_warn_lead_ms));
                    }
                    push(deadline);
                }
            }
        }

        earliest
    }

    pub fn waiting_position(&self, room_id: &str) -> Option<usize> {
        self.waiting
            .iter()
            .position(|item| item.room_id == room_id)
            .map(|idx| idx + 1)
    }

    pub fn is_active(&self, room_id: &str) -> bool {
        self.active.iter().any(|item| item.room_id == room_id)
    }

    fn allocate_grant_id(&mut self) -> String {
        self.next_grant_seq = self.next_grant_seq.wrapping_add(1).max(1);
        format!("g-{}", self.next_grant_seq)
    }

    fn clear_turn_limits(&mut self) {
        for slot in &mut self.active {
            slot.turn_expires_at_ms = None;
            slot.warn_sent = false;
        }
    }

    fn collect_positions_from(&self, start_idx: usize) -> Vec<PositionUpdate> {
        self.waiting
            .iter()
            .enumerate()
            .skip(start_idx)
            .map(|(idx, item)| PositionUpdate {
                room_id: item.room_id.clone(),
                position: idx + 1,
            })
            .collect()
    }
}
