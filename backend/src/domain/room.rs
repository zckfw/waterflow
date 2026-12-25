use serde::{Deserialize, Serialize};
use crate::domain::protocol::{constant_time_eq, PoseError, PosePacket, RouteMode};

pub const DEFAULT_INVITE_TTL_MS: u64 = 120_000;
pub const DEFAULT_CONFIRM_TTL_MS: u64 = 45_000;
pub const DEFAULT_WS_AUTH_TTL_MS: u64 = 5_000;
pub const IDLE_ROOM_TTL_MS: u64 = 1_800_000;
pub const ENDED_ROOM_TTL_MS: u64 = 300_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoomPhase {
    AwaitingPair,
    PendingConfirmation,
    Paired,
    Ended,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerRole {
    Pending,
    Host,
    Controller,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WsAttachment {
    pub room_id: String,
    pub conn_id: String,
    pub role: PeerRole,
    pub authenticated: bool,
    pub connected_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoomState {
    pub room_id: String,
    pub host_secret: String,
    pub invite_secret: String,
    pub invite_expires_at_ms: u64,
    pub invite_consumed: bool,
    pub phase: RoomPhase,
    pub pair_code: Option<String>,
    pub confirm_expires_at_ms: Option<u64>,
    pub controller_secret: Option<String>,
    pub active_host_conn: Option<String>,
    pub active_controller_conn: Option<String>,
    pub route: RouteMode,
    pub route_gen: u16,
    pub relay_grant_id: Option<String>,
    pub relay_queued: bool,
    pub last_activity_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RoomError {
    Unauthorized,
    InviteExpired,
    InviteConsumed,
    RoomFull,
    NotPaired,
    InvalidPhase,
    ConfirmExpired,
    WrongRoom,
    RelayNotActive,
    NoAuthorizedHost,
    InvalidPose(PoseError),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PairDecisionResult {
    Confirmed { route_gen: u16 },
    Declined { controller_conn: Option<String> },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayTarget {
    pub room_id: String,
    pub host_conn_id: String,
    pub route_gen: u16,
    pub seq: u32,
}

impl RoomState {
    pub fn new(
        room_id: String,
        host_secret: String,
        invite_secret: String,
        now_ms: u64,
        invite_ttl_ms: u64,
    ) -> Self {
        Self {
            room_id,
            host_secret,
            invite_secret,
            invite_expires_at_ms: now_ms.saturating_add(invite_ttl_ms),
            invite_consumed: false,
            phase: RoomPhase::AwaitingPair,
            pair_code: None,
            confirm_expires_at_ms: None,
            controller_secret: None,
            active_host_conn: None,
            active_controller_conn: None,
            route: RouteMode::None,
            route_gen: 0,
            relay_grant_id: None,
            relay_queued: false,
            last_activity_ms: now_ms,
        }
    }

    pub fn renew_invite(
        &mut self,
        provided_host_secret: &str,
        new_invite_secret: String,
        now_ms: u64,
        invite_ttl_ms: u64,
    ) -> Result<(Option<String>, bool), RoomError> {
        if !constant_time_eq(self.host_secret.as_bytes(), provided_host_secret.as_bytes()) {
            return Err(RoomError::Unauthorized);
        }

        let old_controller = self.active_controller_conn.take();
        let had_relay = self.relay_grant_id.take().is_some() || self.relay_queued;
        self.relay_queued = false;
        self.invite_secret = new_invite_secret;
        self.invite_expires_at_ms = now_ms.saturating_add(invite_ttl_ms);
        self.invite_consumed = false;
        self.phase = RoomPhase::AwaitingPair;
        self.pair_code = None;
        self.confirm_expires_at_ms = None;
        self.controller_secret = None;
        self.route = RouteMode::None;
        self.last_activity_ms = now_ms;

        Ok((old_controller, had_relay))
    }

    pub fn authenticate_host(
        &mut self,
        conn_id: String,
        provided_host_secret: &str,
        now_ms: u64,
    ) -> Result<Option<String>, RoomError> {
        if !constant_time_eq(self.host_secret.as_bytes(), provided_host_secret.as_bytes()) {
            return Err(RoomError::Unauthorized);
        }

        let previous = self.active_host_conn.replace(conn_id);
        self.last_activity_ms = now_ms;
        Ok(previous)
    }

    pub fn authenticate_controller(
        &mut self,
        conn_id: String,
        provided_invite_secret: &str,
        pair_code: String,
        controller_secret: String,
        now_ms: u64,
        confirm_ttl_ms: u64,
    ) -> Result<(), RoomError> {
        if self.invite_consumed {
            return Err(RoomError::InviteConsumed);
        }
        if self.phase != RoomPhase::AwaitingPair {
            return Err(RoomError::RoomFull);
        }
        if self.active_controller_conn.is_some() {
            return Err(RoomError::RoomFull);
        }
        if now_ms > self.invite_expires_at_ms {
            return Err(RoomError::InviteExpired);
        }
        if !constant_time_eq(
            self.invite_secret.as_bytes(),
            provided_invite_secret.as_bytes(),
        ) {
            return Err(RoomError::Unauthorized);
        }

        // Consume invite atomically before exposing pairing code.
        self.invite_consumed = true;
        self.phase = RoomPhase::PendingConfirmation;
        self.pair_code = Some(pair_code);
        self.confirm_expires_at_ms = Some(now_ms.saturating_add(confirm_ttl_ms));
        self.controller_secret = Some(controller_secret);
        self.active_controller_conn = Some(conn_id);
        self.last_activity_ms = now_ms;
        Ok(())
    }

    pub fn authenticate_controller_resume(
        &mut self,
        conn_id: String,
        provided_controller_secret: &str,
        now_ms: u64,
    ) -> Result<Option<String>, RoomError> {
        if self.phase != RoomPhase::Paired {
            return Err(RoomError::NotPaired);
        }
        let Some(expected) = self.controller_secret.as_deref() else {
            return Err(RoomError::Unauthorized);
        };
        if !constant_time_eq(expected.as_bytes(), provided_controller_secret.as_bytes()) {
            return Err(RoomError::Unauthorized);
        }

        let previous = self.active_controller_conn.replace(conn_id);
        self.last_activity_ms = now_ms;
        Ok(previous)
    }

    pub fn decide_pair(
        &mut self,
        host_conn_id: &str,
        accept: bool,
        now_ms: u64,
    ) -> Result<PairDecisionResult, RoomError> {
        if self.active_host_conn.as_deref() != Some(host_conn_id) {
            return Err(RoomError::Unauthorized);
        }
        if self.phase != RoomPhase::PendingConfirmation {
            return Err(RoomError::InvalidPhase);
        }
        if let Some(deadline) = self.confirm_expires_at_ms {
            if now_ms > deadline {
                self.phase = RoomPhase::Ended;
                self.confirm_expires_at_ms = None;
                self.pair_code = None;
                self.controller_secret = None;
                return Err(RoomError::ConfirmExpired);
            }
        }

        self.confirm_expires_at_ms = None;
        self.last_activity_ms = now_ms;

        if accept {
            self.phase = RoomPhase::Paired;
            self.route = RouteMode::Direct;
            self.route_gen = self.route_gen.wrapping_add(1).max(1);
            Ok(PairDecisionResult::Confirmed {
                route_gen: self.route_gen,
            })
        } else {
            self.phase = RoomPhase::Ended;
            self.pair_code = None;
            self.controller_secret = None;
            let controller_conn = self.active_controller_conn.take();
            Ok(PairDecisionResult::Declined { controller_conn })
        }
    }

    pub fn authorize_signal(
        &self,
        sender_room_id: &str,
        sender_role: PeerRole,
        sender_conn_id: &str,
    ) -> Result<(PeerRole, String), RoomError> {
        if sender_room_id != self.room_id {
            return Err(RoomError::WrongRoom);
        }
        if self.phase != RoomPhase::Paired {
            return Err(RoomError::NotPaired);
        }
        match sender_role {
            PeerRole::Host => {
                if self.active_host_conn.as_deref() != Some(sender_conn_id) {
                    return Err(RoomError::Unauthorized);
                }
                let target = self
                    .active_controller_conn
                    .clone()
                    .ok_or(RoomError::NotPaired)?;
                Ok((PeerRole::Controller, target))
            }
            PeerRole::Controller => {
                if self.active_controller_conn.as_deref() != Some(sender_conn_id) {
                    return Err(RoomError::Unauthorized);
                }
                let target = self
                    .active_host_conn
                    .clone()
                    .ok_or(RoomError::NoAuthorizedHost)?;
                Ok((PeerRole::Host, target))
            }
            PeerRole::Pending => Err(RoomError::Unauthorized),
        }
    }

    pub fn activate_relay(&mut self, grant_id: String, now_ms: u64) -> Result<u16, RoomError> {
        if self.phase != RoomPhase::Paired {
            return Err(RoomError::NotPaired);
        }
        self.relay_grant_id = Some(grant_id);
        self.relay_queued = false;
        self.route = RouteMode::Relay;
        self.route_gen = self.route_gen.wrapping_add(1).max(1);
        self.last_activity_ms = now_ms;
        Ok(self.route_gen)
    }

    pub fn activate_direct(&mut self, now_ms: u64) -> Result<(u16, bool), RoomError> {
        if self.phase != RoomPhase::Paired {
            return Err(RoomError::NotPaired);
        }
        let had_relay = self.relay_grant_id.take().is_some() || self.relay_queued;
        self.relay_queued = false;
        if self.route != RouteMode::Direct {
            self.route = RouteMode::Direct;
            self.route_gen = self.route_gen.wrapping_add(1).max(1);
        }
        self.last_activity_ms = now_ms;
        Ok((self.route_gen, had_relay))
    }

    pub fn authorize_relay_pose(
        &self,
        sender_room_id: &str,
        sender_role: PeerRole,
        sender_conn_id: &str,
        raw_bytes: &[u8],
        last_seq: &mut Option<u32>,
    ) -> Result<RelayTarget, RoomError> {
        if sender_room_id != self.room_id {
            return Err(RoomError::WrongRoom);
        }
        if self.phase != RoomPhase::Paired {
            return Err(RoomError::NotPaired);
        }
        if self.route != RouteMode::Relay || self.relay_grant_id.is_none() {
            return Err(RoomError::RelayNotActive);
        }
        if sender_role != PeerRole::Controller
            || self.active_controller_conn.as_deref() != Some(sender_conn_id)
        {
            return Err(RoomError::Unauthorized);
        }
        let host_conn_id = self
            .active_host_conn
            .clone()
            .ok_or(RoomError::NoAuthorizedHost)?;

        let packet = PosePacket::decode(raw_bytes).map_err(RoomError::InvalidPose)?;
        if packet.route_gen != self.route_gen {
            return Err(RoomError::InvalidPose(PoseError::StaleRouteGen));
        }
        if !PosePacket::is_newer_seq(packet.seq, *last_seq) {
            return Err(RoomError::InvalidPose(PoseError::StaleSequence));
        }

        *last_seq = Some(packet.seq);
        Ok(RelayTarget {
            room_id: self.room_id.clone(),
            host_conn_id,
            route_gen: packet.route_gen,
            seq: packet.seq,
        })
    }

    pub fn end_session(&mut self, now_ms: u64) -> (Option<String>, Option<String>, bool) {
        self.phase = RoomPhase::Ended;
        self.route = RouteMode::None;
        self.pair_code = None;
        self.confirm_expires_at_ms = None;
        self.controller_secret = None;
        let had_relay = self.relay_grant_id.take().is_some() || self.relay_queued;
        self.relay_queued = false;
        let controller = self.active_controller_conn.take();
        let host = self.active_host_conn.clone();
        self.last_activity_ms = now_ms;
        (host, controller, had_relay)
    }

    pub fn invite_remaining_ms(&self, now_ms: u64) -> u64 {
        if self.phase == RoomPhase::AwaitingPair && !self.invite_consumed {
            self.invite_expires_at_ms.saturating_sub(now_ms)
        } else {
            0
        }
    }

    pub fn next_alarm_ms(&self, pending_auth_deadlines: &[u64]) -> Option<u64> {
        let mut earliest: Option<u64> = None;
        let mut push = |ts: u64| {
            earliest = Some(match earliest {
                Some(cur) => cur.min(ts),
                None => ts,
            });
        };

        for &ts in pending_auth_deadlines {
            push(ts);
        }

        match self.phase {
            RoomPhase::AwaitingPair => {
                if !self.invite_consumed {
                    push(self.invite_expires_at_ms);
                } else {
                    push(self.last_activity_ms.saturating_add(ENDED_ROOM_TTL_MS));
                }
            }
            RoomPhase::PendingConfirmation => {
                if let Some(deadline) = self.confirm_expires_at_ms {
                    push(deadline);
                }
            }
            RoomPhase::Paired => {
                push(self.last_activity_ms.saturating_add(IDLE_ROOM_TTL_MS));
            }
            RoomPhase::Ended => {
                push(self.last_activity_ms.saturating_add(ENDED_ROOM_TTL_MS));
            }
        }

        earliest
    }
}

#[derive(Debug, Clone)]
pub struct TokenBucket {
    capacity: f64,
    refill_per_ms: f64,
    tokens: f64,
    last_refill_ms: u64,
    violations: u32,
    max_violations: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RateDecision {
    Allow,
    Drop,
    CloseAbuse,
}

impl TokenBucket {
    pub fn new(rate_per_sec: f64, burst: f64, max_violations: u32, now_ms: u64) -> Self {
        Self {
            capacity: burst.max(1.0),
            refill_per_ms: (rate_per_sec.max(1.0)) / 1_000.0,
            tokens: burst.max(1.0),
            last_refill_ms: now_ms,
            violations: 0,
            max_violations,
        }
    }

    pub fn check(&mut self, now_ms: u64) -> RateDecision {
        if now_ms > self.last_refill_ms {
            let elapsed = (now_ms - self.last_refill_ms) as f64;
            self.tokens = (self.tokens + elapsed * self.refill_per_ms).min(self.capacity);
            self.last_refill_ms = now_ms;
            if elapsed >= 2_000.0 {
                self.violations = self.violations.saturating_sub(1);
            }
        }

        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            RateDecision::Allow
        } else {
            self.violations = self.violations.saturating_add(1);
            if self.violations >= self.max_violations {
                RateDecision::CloseAbuse
            } else {
                RateDecision::Drop
            }
        }
    }
}
