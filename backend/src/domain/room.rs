use serde::{Deserialize, Serialize};

use crate::domain::protocol::{
    constant_time_eq, normalize_pair_code, PoseError, PosePacket, RouteMode,
};

pub const DEFAULT_INVITE_TTL_MS: u64 = 120_000;
pub const DEFAULT_CONFIRM_TTL_MS: u64 = 90_000;
pub const DEFAULT_WS_AUTH_TTL_MS: u64 = 5_000;
pub const PEER_RECONNECT_TTL_MS: u64 = 8_000;
pub const IDLE_ROOM_TTL_MS: u64 = 1_800_000;
pub const ENDED_ROOM_TTL_MS: u64 = 300_000;
pub const MAX_PAIR_VERIFY_ATTEMPTS: u8 = 5;
pub const MAX_PAIR_RESENDS: u8 = 3;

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
    #[serde(default)]
    pub pair_verify_attempts: u8,
    #[serde(default)]
    pub pair_resend_count: u8,
    pub controller_secret: Option<String>,
    pub active_host_conn: Option<String>,
    pub active_controller_conn: Option<String>,
    #[serde(default)]
    pub peer_offline_since_ms: Option<u64>,
    #[serde(default)]
    pub session_seq: u64,
    #[serde(default)]
    pub pending_relay_req_id: Option<String>,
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
    ResendLimitReached,
    WrongRoom,
    RelayNotActive,
    NoAuthorizedHost,
    InvalidPose(PoseError),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PairVerifyResult {
    Confirmed { route_gen: u16 },
    InvalidCode { remaining_attempts: u8 },
    TooManyAttempts { controller_conn: Option<String> },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayTarget {
    pub room_id: String,
    pub host_conn_id: String,
    pub route_gen: u16,
    pub seq: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DirectActivateOutcome {
    Activated {
        route_gen: u16,
        had_relay: bool,
        route_changed: bool,
        cancelled_request_id: Option<String>,
    },
    IgnoredRelayCommitted,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DisconnectOutcome {
    Ignore,
    PreserveDirectSession,
    EndSession {
        notify_host: Option<String>,
        notify_controller: Option<String>,
        close_controller: bool,
        reason: &'static str,
        release_relay: bool,
        pair_rejected: bool,
    },
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AlarmOutcome {
    pub modified: bool,
    pub notify_invite_expired_host: Option<String>,
    pub confirm_expired_host: Option<String>,
    pub confirm_expired_controller: Option<String>,
    pub peer_timeout_host: Option<String>,
    pub peer_timeout_controller: Option<String>,
    pub release_relay: bool,
    pub destroy_room: bool,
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
            pair_verify_attempts: 0,
            pair_resend_count: 0,
            controller_secret: None,
            active_host_conn: None,
            active_controller_conn: None,
            peer_offline_since_ms: None,
            session_seq: 0,
            pending_relay_req_id: None,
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

        // Invalida o convite anterior e limpa qualquer controle ou reserva pendente.
        let old_controller = self.active_controller_conn.take();
        let old_grant_id = self.relay_grant_id.take();
        let old_req_id = self.pending_relay_req_id.take();
        let had_relay = old_grant_id.is_some() || self.relay_queued || old_req_id.is_some();
        self.relay_queued = false;
        self.invite_secret = new_invite_secret;
        self.invite_expires_at_ms = now_ms.saturating_add(invite_ttl_ms);
        self.invite_consumed = false;
        self.phase = RoomPhase::AwaitingPair;
        self.pair_code = None;
        self.confirm_expires_at_ms = None;
        self.pair_verify_attempts = 0;
        self.pair_resend_count = 0;
        self.controller_secret = None;
        self.peer_offline_since_ms = None;
        self.session_seq = self.session_seq.wrapping_add(1);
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
        if self.active_controller_conn.is_some() {
            self.peer_offline_since_ms = None;
        }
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
        if self.phase != RoomPhase::AwaitingPair || self.active_controller_conn.is_some() {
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

        // Consome o convite atomicamente antes de exibir o código de conferência.
        self.invite_consumed = true;
        self.phase = RoomPhase::PendingConfirmation;
        self.pair_code = Some(pair_code);
        self.confirm_expires_at_ms = Some(now_ms.saturating_add(confirm_ttl_ms));
        self.pair_verify_attempts = 0;
        self.pair_resend_count = 0;
        self.controller_secret = Some(controller_secret);
        self.active_controller_conn = Some(conn_id);
        self.peer_offline_since_ms = None;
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
        if self.active_host_conn.is_some() {
            self.peer_offline_since_ms = None;
        }
        self.last_activity_ms = now_ms;
        Ok(previous)
    }

    // Valida o código de 6 dígitos digitado no computador com limite contra força bruta.
    pub fn verify_pair_code(
        &mut self,
        host_conn_id: &str,
        provided_code: &str,
        now_ms: u64,
    ) -> Result<PairVerifyResult, RoomError> {
        if self.active_host_conn.as_deref() != Some(host_conn_id) {
            return Err(RoomError::Unauthorized);
        }
        if self.phase != RoomPhase::PendingConfirmation {
            return Err(RoomError::InvalidPhase);
        }
        if self
            .confirm_expires_at_ms
            .is_some_and(|deadline| now_ms > deadline)
        {
            self.phase = RoomPhase::Ended;
            self.confirm_expires_at_ms = None;
            self.pair_code = None;
            self.controller_secret = None;
            return Err(RoomError::ConfirmExpired);
        }

        let expected = self
            .pair_code
            .as_deref()
            .and_then(normalize_pair_code)
            .ok_or(RoomError::InvalidPhase)?;
        let provided = normalize_pair_code(provided_code);
        self.last_activity_ms = now_ms;

        if provided.is_some_and(|digits| constant_time_eq(&expected, &digits)) {
            self.confirm_expires_at_ms = None;
            self.pair_code = None;
            self.pair_verify_attempts = 0;
            self.phase = RoomPhase::Paired;
            self.session_seq = self.session_seq.wrapping_add(1);
            self.pending_relay_req_id = None;
            self.route = RouteMode::Direct;
            self.route_gen = self.route_gen.wrapping_add(1).max(1);
            return Ok(PairVerifyResult::Confirmed {
                route_gen: self.route_gen,
            });
        }

        self.pair_verify_attempts = self.pair_verify_attempts.saturating_add(1);
        if self.pair_verify_attempts >= MAX_PAIR_VERIFY_ATTEMPTS {
            self.phase = RoomPhase::Ended;
            self.confirm_expires_at_ms = None;
            self.pair_code = None;
            self.controller_secret = None;
            let controller_conn = self.active_controller_conn.take();
            return Ok(PairVerifyResult::TooManyAttempts { controller_conn });
        }

        Ok(PairVerifyResult::InvalidCode {
            remaining_attempts: MAX_PAIR_VERIFY_ATTEMPTS.saturating_sub(self.pair_verify_attempts),
        })
    }

    // Gera um novo código de verificação para o iPhone já conectado durante a conferência.
    pub fn resend_pair_code(
        &mut self,
        host_conn_id: &str,
        new_code: String,
        now_ms: u64,
        confirm_ttl_ms: u64,
    ) -> Result<Option<String>, RoomError> {
        if self.active_host_conn.as_deref() != Some(host_conn_id) {
            return Err(RoomError::Unauthorized);
        }
        if self.phase != RoomPhase::PendingConfirmation {
            return Err(RoomError::InvalidPhase);
        }
        if self
            .confirm_expires_at_ms
            .is_some_and(|deadline| now_ms > deadline)
        {
            self.phase = RoomPhase::Ended;
            self.confirm_expires_at_ms = None;
            self.pair_code = None;
            self.controller_secret = None;
            return Err(RoomError::ConfirmExpired);
        }
        if self.pair_resend_count >= MAX_PAIR_RESENDS {
            return Err(RoomError::ResendLimitReached);
        }

        self.pair_code = Some(new_code);
        self.confirm_expires_at_ms = Some(now_ms.saturating_add(confirm_ttl_ms));
        self.pair_verify_attempts = 0;
        self.pair_resend_count = self.pair_resend_count.saturating_add(1);
        self.last_activity_ms = now_ms;
        Ok(self.active_controller_conn.clone())
    }

    // Permite recusar ou cancelar o pareamento pendente tanto pelo iPhone quanto pelo PC.
    pub fn cancel_pair(
        &mut self,
        sender_role: PeerRole,
        sender_conn_id: &str,
        now_ms: u64,
    ) -> Result<(Option<String>, Option<String>), RoomError> {
        let authorized = match sender_role {
            PeerRole::Host => self.active_host_conn.as_deref() == Some(sender_conn_id),
            PeerRole::Controller => self.active_controller_conn.as_deref() == Some(sender_conn_id),
            PeerRole::Pending => false,
        };
        if !authorized {
            return Err(RoomError::Unauthorized);
        }
        if self.phase != RoomPhase::PendingConfirmation {
            return Err(RoomError::InvalidPhase);
        }

        let host_conn = self.active_host_conn.clone();
        let controller_conn = self.active_controller_conn.take();
        self.phase = RoomPhase::Ended;
        self.confirm_expires_at_ms = None;
        self.pair_code = None;
        self.pair_verify_attempts = 0;
        self.pair_resend_count = 0;
        self.controller_secret = None;
        self.last_activity_ms = now_ms;
        Ok((host_conn, controller_conn))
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
        self.pending_relay_req_id = None;
        self.relay_queued = false;
        self.route = RouteMode::Relay;
        self.route_gen = self.route_gen.wrapping_add(1).max(1);
        self.last_activity_ms = now_ms;
        Ok(self.route_gen)
    }

    pub fn activate_direct(&mut self, now_ms: u64) -> Result<DirectActivateOutcome, RoomError> {
        if self.phase != RoomPhase::Paired {
            return Err(RoomError::NotPaired);
        }
        // Concessão de relay é definitiva para a tentativa atual; ignora prontidão tardia.
        if self.route == RouteMode::Relay && self.relay_grant_id.is_some() {
            return Ok(DirectActivateOutcome::IgnoredRelayCommitted);
        }
        let cancelled_request_id = self.pending_relay_req_id.take();
        let had_relay = self.relay_grant_id.take().is_some()
            || self.relay_queued
            || cancelled_request_id.is_some();
        self.relay_queued = false;
        let route_changed = self.route != RouteMode::Direct;
        if route_changed {
            self.route = RouteMode::Direct;
            self.route_gen = self.route_gen.wrapping_add(1).max(1);
        }
        if route_changed || had_relay {
            self.last_activity_ms = now_ms;
        }
        Ok(DirectActivateOutcome::Activated {
            route_gen: self.route_gen,
            had_relay,
            route_changed,
            cancelled_request_id,
        })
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
        self.pair_verify_attempts = 0;
        self.pair_resend_count = 0;
        self.controller_secret = None;
        self.peer_offline_since_ms = None;
        self.session_seq = self.session_seq.wrapping_add(1);
        let had_relay = self.relay_grant_id.take().is_some()
            || self.relay_queued
            || self.pending_relay_req_id.take().is_some();
        self.relay_queued = false;
        let controller = self.active_controller_conn.take();
        let host = self.active_host_conn.clone();
        self.last_activity_ms = now_ms;
        (host, controller, had_relay)
    }

    // Decide o impacto da queda de um socket com prazo curto para evitar sala travada.
    pub fn evaluate_disconnect(
        &mut self,
        role: PeerRole,
        conn_id: &str,
        close_code: usize,
        now_ms: u64,
    ) -> DisconnectOutcome {
        match role {
            PeerRole::Host => {
                if self.active_host_conn.as_deref() != Some(conn_id) {
                    return DisconnectOutcome::Ignore;
                }
                self.active_host_conn = None;

                let must_end = self.phase == RoomPhase::PendingConfirmation
                    || (self.phase == RoomPhase::Paired
                        && (close_code == 1000
                            || self.route == RouteMode::Relay
                            || self.relay_queued));

                if must_end {
                    let (_, controller_conn, had_relay) = self.end_session(now_ms);
                    DisconnectOutcome::EndSession {
                        notify_host: None,
                        notify_controller: controller_conn,
                        close_controller: true,
                        reason: "host_disconnected",
                        release_relay: had_relay,
                        pair_rejected: false,
                    }
                } else {
                    // Queda abrupta preserva o instante inicial da tolerância de 8 s do par.
                    if self.phase == RoomPhase::Paired {
                        self.peer_offline_since_ms.get_or_insert(now_ms);
                    }
                    self.last_activity_ms = now_ms;
                    DisconnectOutcome::PreserveDirectSession
                }
            }

            PeerRole::Controller => {
                if self.active_controller_conn.as_deref() != Some(conn_id) {
                    return DisconnectOutcome::Ignore;
                }
                self.active_controller_conn = None;

                if self.phase == RoomPhase::PendingConfirmation {
                    let host_conn = self.active_host_conn.clone();
                    let (_, _, had_relay) = self.end_session(now_ms);
                    return DisconnectOutcome::EndSession {
                        notify_host: host_conn,
                        notify_controller: None,
                        close_controller: false,
                        reason: "disconnected",
                        release_relay: had_relay,
                        pair_rejected: true,
                    };
                }

                if self.phase == RoomPhase::Paired
                    && (close_code == 1000 || self.route == RouteMode::Relay || self.relay_queued)
                {
                    let (host_conn, _, had_relay) = self.end_session(now_ms);
                    return DisconnectOutcome::EndSession {
                        notify_host: host_conn,
                        notify_controller: None,
                        close_controller: false,
                        reason: "controller_disconnected",
                        release_relay: had_relay,
                        pair_rejected: false,
                    };
                }

                // Se a aba do iPhone fechou sem código 1000, preserva o primeiro instante de queda.
                if self.phase == RoomPhase::Paired {
                    self.peer_offline_since_ms.get_or_insert(now_ms);
                }
                self.last_activity_ms = now_ms;
                DisconnectOutcome::PreserveDirectSession
            }

            PeerRole::Pending => DisconnectOutcome::Ignore,
        }
    }

    // Avalia expiração de convite, prazo de confirmação, ausência de par e limpeza final.
    pub fn evaluate_alarm(&mut self, now_ms: u64, open_socket_count: usize) -> AlarmOutcome {
        let mut outcome = AlarmOutcome::default();

        if self.phase == RoomPhase::AwaitingPair
            && !self.invite_consumed
            && now_ms >= self.invite_expires_at_ms
        {
            self.invite_consumed = true;
            self.last_activity_ms = now_ms;
            outcome.modified = true;
            outcome.notify_invite_expired_host = self.active_host_conn.clone();
        }

        if self.phase == RoomPhase::PendingConfirmation
            && self
                .confirm_expires_at_ms
                .is_some_and(|deadline| now_ms >= deadline)
        {
            let host_conn = self.active_host_conn.clone();
            let (_, controller_conn, had_relay) = self.end_session(now_ms);
            outcome.modified = true;
            outcome.confirm_expired_host = host_conn;
            outcome.confirm_expired_controller = controller_conn;
            outcome.release_relay = had_relay;
        }

        if self.phase == RoomPhase::Paired
            && self
                .peer_offline_since_ms
                .is_some_and(|since| now_ms >= since.saturating_add(PEER_RECONNECT_TTL_MS))
        {
            let (host_conn, controller_conn, had_relay) = self.end_session(now_ms);
            outcome.modified = true;
            outcome.peer_timeout_host = host_conn;
            outcome.peer_timeout_controller = controller_conn;
            outcome.release_relay |= had_relay;
        }

        let should_destroy = match self.phase {
            RoomPhase::Ended => now_ms >= self.last_activity_ms.saturating_add(ENDED_ROOM_TTL_MS),
            RoomPhase::AwaitingPair if self.invite_consumed => {
                now_ms >= self.last_activity_ms.saturating_add(ENDED_ROOM_TTL_MS)
            }
            RoomPhase::Paired => {
                open_socket_count == 0
                    && now_ms >= self.last_activity_ms.saturating_add(IDLE_ROOM_TTL_MS)
            }
            _ => false,
        };

        if should_destroy {
            outcome.destroy_room = true;
            outcome.release_relay |= self.relay_grant_id.is_some() || self.relay_queued;
        }

        outcome
    }

    pub fn invite_remaining_ms(&self, now_ms: u64) -> u64 {
        if self.phase == RoomPhase::AwaitingPair && !self.invite_consumed {
            self.invite_expires_at_ms.saturating_sub(now_ms)
        } else {
            0
        }
    }

    pub fn next_alarm_ms(
        &self,
        pending_auth_deadlines: &[u64],
        open_socket_count: usize,
    ) -> Option<u64> {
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
                if let Some(since) = self.peer_offline_since_ms {
                    push(since.saturating_add(PEER_RECONNECT_TTL_MS));
                }
                // Prazo de ociosidade só existe sem sockets conectados, evitando loop de alarmes.
                if open_socket_count == 0 {
                    push(self.last_activity_ms.saturating_add(IDLE_ROOM_TTL_MS));
                }
            }
            RoomPhase::Ended => {
                push(self.last_activity_ms.saturating_add(ENDED_ROOM_TTL_MS));
            }
        }

        earliest
    }
}

// Balde de tokens para controle de taxa por socket com tolerância a pequenas rajadas.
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
            refill_per_ms: rate_per_sec.max(1.0) / 1_000.0,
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
