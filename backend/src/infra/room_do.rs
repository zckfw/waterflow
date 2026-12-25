use std::cell::RefCell;
use std::time::Duration;

use worker::{
    durable_object, wasm_bindgen, DurableObject, Env, Method, Request, Response, Result, State,
    WebSocket, WebSocketIncomingMessage, WebSocketPair, WebSocketRequestResponsePair,
};

use crate::domain::protocol::{
    ClientMessage, InternalInitRoomRequest, InternalRenewRoomRequest, QueueEnqueueResponse,
    QueueRoomRequest, RoomInternalNotice, RoomNoticeAck, RouteMode, ServerMessage, MAX_ICE_BYTES,
    MAX_SDP_BYTES, MAX_TEXT_MESSAGE_BYTES,
};
use crate::domain::room::{
    DirectActivateOutcome, DisconnectOutcome, PairVerifyResult, PeerRole, RateDecision, RoomError,
    RoomPhase, RoomState, WsAttachment,
};
use crate::infra::env::{
    generate_pair_code, generate_token, now_ms, relay_queue_stub, room_config,
};
use crate::infra::http::{error_json, json_response, post_json_to_stub};
use crate::infra::sockets::{self, SocketRateRegistry};

const STORAGE_ROOM_KEY: &str = "room_state_v1";
const MAX_PENDING_SOCKETS: usize = 6;
const INTERNAL_QUEUE_URL_ENQUEUE: &str = "https://ballninja.internal/enqueue";
const INTERNAL_QUEUE_URL_RELEASE: &str = "https://ballninja.internal/release";

#[durable_object]
pub struct RoomObject {
    state: State,
    env: Env,
    cached_room: RefCell<Option<RoomState>>,
    rates: SocketRateRegistry,
}

impl DurableObject for RoomObject {
    fn new(state: State, env: Env) -> Self {
        // Auto-response responde ping/pong sem despertar o Durable Object da hibernação.
        if let Ok(pair) = WebSocketRequestResponsePair::new("ping", "pong") {
            state.set_websocket_auto_response(&pair);
        }
        Self {
            state,
            env,
            cached_room: RefCell::new(None),
            rates: SocketRateRegistry::new(),
        }
    }

    async fn fetch(&self, req: Request) -> Result<Response> {
        let path = req.path();
        match (req.method(), path.as_str()) {
            (Method::Post, "/internal/init") => self.init_room(req).await,
            (Method::Post, "/internal/renew") => self.renew_room(req).await,
            (Method::Post, "/internal/notice") => self.receive_queue_notice(req).await,
            (Method::Get, "/ws") => self.upgrade_socket().await,
            _ => error_json("not_found", "not found", 404),
        }
    }

    async fn websocket_message(
        &self,
        ws: WebSocket,
        message: WebSocketIncomingMessage,
    ) -> Result<()> {
        let Some(att) = sockets::read_attachment(&ws) else {
            let _ = ws.close(Some(1008), Some("missing attachment"));
            return Ok(());
        };

        let now = now_ms();
        match message {
            WebSocketIncomingMessage::Binary(bytes) => {
                self.handle_binary_message(&ws, &att, &bytes, now).await
            }
            WebSocketIncomingMessage::String(text) => {
                self.handle_text_message(&ws, &att, &text, now).await
            }
        }
    }

    async fn websocket_close(
        &self,
        ws: WebSocket,
        code: usize,
        _reason: String,
        _was_clean: bool,
    ) -> Result<()> {
        let Some(att) = sockets::read_attachment(&ws) else {
            return Ok(());
        };
        self.rates.remove(&att.conn_id);
        self.handle_socket_closed(&att, code).await
    }

    async fn websocket_error(&self, ws: WebSocket, _error: worker::Error) -> Result<()> {
        let Some(att) = sockets::read_attachment(&ws) else {
            return Ok(());
        };
        self.rates.remove(&att.conn_id);
        self.handle_socket_closed(&att, 1006).await
    }

    async fn alarm(&self) -> Result<Response> {
        let cfg = room_config(&self.env);
        let now = now_ms();
        sockets::sweep_unauthenticated(&self.state, now, cfg.ws_auth_ttl_ms);

        let Some(mut room) = self.load_room().await? else {
            let _ = self.state.storage().delete_alarm().await;
            return Response::ok("ok");
        };

        let open_sockets = self.state.get_websockets();
        let outcome = room.evaluate_alarm(now, open_sockets.len());

        if let Some(hc) = outcome.notify_invite_expired_host.as_deref() {
            sockets::send_json_to(&self.state, hc, &ServerMessage::InviteExpired);
        }

        if outcome.confirm_expired_host.is_some() || outcome.confirm_expired_controller.is_some() {
            let msg = ServerMessage::PairRejected {
                reason: "expired".to_string(),
            };
            if let Some(hc) = outcome.confirm_expired_host.as_deref() {
                sockets::send_json_to(&self.state, hc, &msg);
            }
            if let Some(cc) = outcome.confirm_expired_controller.as_deref() {
                sockets::send_json_to(&self.state, cc, &msg);
                sockets::close_conn(&self.state, cc, 4002, "confirm expired");
            }
        }

        if outcome.peer_timeout_host.is_some() || outcome.peer_timeout_controller.is_some() {
            let msg = ServerMessage::SessionEnded {
                reason: "peer_disconnected".to_string(),
            };
            if let Some(hc) = outcome.peer_timeout_host.as_deref() {
                sockets::send_json_to(&self.state, hc, &msg);
            }
            if let Some(cc) = outcome.peer_timeout_controller.as_deref() {
                sockets::send_json_to(&self.state, cc, &msg);
                sockets::close_conn(&self.state, cc, 1000, "peer timeout");
            }
        }

        if outcome.release_relay {
            let _ = self.release_relay_slot(&room.room_id, None, None).await;
        }

        if outcome.destroy_room {
            for ws in open_sockets {
                let _ = ws.close(Some(1000), Some("room expired"));
            }
            self.cached_room.borrow_mut().take();
            self.rates.clear();
            let _ = self.state.storage().delete_all().await;
            let _ = self.state.storage().delete_alarm().await;
            return Response::ok("cleaned");
        }

        if outcome.modified {
            self.save_room(&room).await?;
        }
        self.reschedule_alarm(&room, now).await?;
        Response::ok("ok")
    }
}

impl RoomObject {
    async fn init_room(&self, mut req: Request) -> Result<Response> {
        let payload: InternalInitRoomRequest = match req.json().await {
            Ok(p) => p,
            Err(_) => return error_json("invalid_request", "invalid payload", 400),
        };
        let now = now_ms();
        let room = RoomState::new(
            payload.room_id,
            payload.host_secret,
            payload.invite_secret,
            now,
            payload.invite_ttl_ms,
        );
        self.save_room(&room).await?;
        self.reschedule_alarm(&room, now).await?;
        json_response(&serde_json::json!({ "ok": true }), 201)
    }

    async fn renew_room(&self, mut req: Request) -> Result<Response> {
        let payload: InternalRenewRoomRequest = match req.json().await {
            Ok(p) => p,
            Err(_) => return error_json("invalid_request", "invalid payload", 400),
        };
        let Some(mut room) = self.load_room().await? else {
            return error_json("room_not_found", "room expired", 410);
        };
        let now = now_ms();
        let old_grant_id = room.relay_grant_id.clone();
        let old_req_id = room.pending_relay_req_id.clone();
        let (old_controller, had_relay) = match room.renew_invite(
            &payload.host_secret,
            payload.new_invite_secret,
            now,
            payload.invite_ttl_ms,
        ) {
            Ok(res) => res,
            Err(RoomError::Unauthorized) => {
                return error_json("unauthorized", "invalid credentials", 403);
            }
            Err(_) => return error_json("invalid_state", "cannot renew", 409),
        };

        self.save_room(&room).await?;
        if let Some(conn_id) = old_controller {
            sockets::send_json_to(
                &self.state,
                &conn_id,
                &ServerMessage::SessionEnded {
                    reason: "renewed".to_string(),
                },
            );
            sockets::close_conn(&self.state, &conn_id, 4000, "renewed");
        }
        if had_relay {
            let _ = self
                .release_relay_slot(
                    &room.room_id,
                    old_grant_id.as_deref(),
                    old_req_id.as_deref(),
                )
                .await;
        }
        self.reschedule_alarm(&room, now).await?;
        json_response(&serde_json::json!({ "ok": true }), 200)
    }

    async fn receive_queue_notice(&self, mut req: Request) -> Result<Response> {
        let notice: RoomInternalNotice = match req.json().await {
            Ok(n) => n,
            Err(_) => return error_json("invalid_request", "invalid notice", 400),
        };
        let accepted = self.apply_queue_notice(notice).await?;
        json_response(&RoomNoticeAck { accepted }, 200)
    }

    async fn upgrade_socket(&self) -> Result<Response> {
        let Some(room) = self.load_room().await? else {
            return error_json("room_not_found", "room not found", 404);
        };

        let pending_count = self
            .state
            .get_websockets()
            .into_iter()
            .filter(|ws| sockets::read_attachment(ws).is_none_or(|att| !att.authenticated))
            .count();
        if pending_count >= MAX_PENDING_SOCKETS {
            return error_json("too_many_pending", "too many pending connections", 429);
        }

        let now = now_ms();
        let conn_id = generate_token(12)?;
        let pair = WebSocketPair::new()?;
        let server = pair.server;
        self.state.accept_web_socket(&server);

        let att = WsAttachment {
            room_id: room.room_id.clone(),
            conn_id,
            role: PeerRole::Pending,
            authenticated: false,
            connected_at_ms: now,
        };
        if sockets::write_attachment(&server, &att).is_err() {
            let _ = server.close(Some(1011), Some("attachment error"));
            return error_json("internal_error", "attachment failed", 500);
        }

        self.reschedule_alarm(&room, now).await?;
        Response::from_websocket(pair.client)
    }

    async fn handle_binary_message(
        &self,
        ws: &WebSocket,
        att: &WsAttachment,
        bytes: &[u8],
        now: u64,
    ) -> Result<()> {
        if !att.authenticated || att.role != PeerRole::Controller {
            let _ = ws.close(Some(1008), Some("unauthorized binary"));
            return Ok(());
        }

        let cfg = room_config(&self.env);
        match self
            .rates
            .check_pose(&att.conn_id, now, cfg.pose_rate_hz, cfg.pose_burst)
        {
            RateDecision::Allow => {}
            RateDecision::Drop => return Ok(()),
            RateDecision::CloseAbuse => {
                sockets::close_with_error(ws, 1008, "rate_limited", "pose rate exceeded");
                return Ok(());
            }
        }

        let Some(room) = self.load_room().await? else {
            let _ = ws.close(Some(4004), Some("room missing"));
            return Ok(());
        };

        // Orientações nunca são gravadas em disco; validação ocorre integralmente em memória.
        let relay_result = self.rates.with_last_seq(
            &att.conn_id,
            now,
            cfg.pose_rate_hz,
            cfg.pose_burst,
            |last_seq| {
                room.authorize_relay_pose(&att.room_id, att.role, &att.conn_id, bytes, last_seq)
            },
        );

        if let Ok(target) = relay_result {
            sockets::send_bytes_to_host(&self.state, &target.room_id, &target.host_conn_id, bytes);
        }
        Ok(())
    }

    async fn handle_text_message(
        &self,
        ws: &WebSocket,
        att: &WsAttachment,
        text: &str,
        now: u64,
    ) -> Result<()> {
        if text.len() > MAX_TEXT_MESSAGE_BYTES {
            let _ = ws.close(Some(1009), Some("message too large"));
            return Ok(());
        }

        let cfg = room_config(&self.env);
        match self
            .rates
            .check_control(&att.conn_id, now, cfg.pose_rate_hz, cfg.pose_burst)
        {
            RateDecision::Allow => {}
            RateDecision::Drop => return Ok(()),
            RateDecision::CloseAbuse => {
                let _ = ws.close(Some(1008), Some("rate limit exceeded"));
                return Ok(());
            }
        }

        let msg: ClientMessage = match serde_json::from_str(text) {
            Ok(m) => m,
            Err(_) => {
                let _ = ws.close(Some(1008), Some("invalid message"));
                return Ok(());
            }
        };

        let Some(mut room) = self.load_room().await? else {
            let _ = ws.close(Some(4004), Some("room not found"));
            return Ok(());
        };

        if !att.authenticated {
            return self.authenticate_socket(ws, att, msg, &mut room, now).await;
        }

        match msg {
            ClientMessage::AuthHost { .. }
            | ClientMessage::AuthController { .. }
            | ClientMessage::AuthControllerResume { .. } => {
                let _ = ws.close(Some(1008), Some("already authenticated"));
            }
            ClientMessage::PairVerify { code } => {
                self.handle_pair_verify(ws, att, &code, &mut room, now)
                    .await?;
            }
            ClientMessage::PairResend => {
                self.handle_pair_resend(ws, att, &mut room, now).await?;
            }
            ClientMessage::PairCancel => {
                self.handle_pair_cancel(ws, att, &mut room, now).await?;
            }
            ClientMessage::SignalOffer { sdp } => {
                self.forward_sdp(ws, att, &room, PeerRole::Host, sdp, true);
            }
            ClientMessage::SignalAnswer { sdp } => {
                self.forward_sdp(ws, att, &room, PeerRole::Controller, sdp, false);
            }
            ClientMessage::SignalIce {
                candidate,
                sdp_mid,
                sdp_m_line_index,
            } => {
                self.forward_ice(ws, att, &room, candidate, sdp_mid, sdp_m_line_index);
            }
            ClientMessage::RelayRequest => {
                self.handle_relay_request(ws, &mut room, now).await?;
            }
            ClientMessage::RelayLeave => {
                self.handle_relay_leave(&mut room, now).await?;
            }
            ClientMessage::DirectReady => {
                self.handle_direct_ready(&mut room, now).await?;
            }
            ClientMessage::RouteAck { .. } => {}
            ClientMessage::Trigger { pressed } => {
                self.forward_trigger(ws, att, &room, pressed);
            }
            ClientMessage::Disconnect => {
                self.handle_disconnect(ws, att, &mut room, now).await?;
            }
        }
        Ok(())
    }

    async fn authenticate_socket(
        &self,
        ws: &WebSocket,
        att: &WsAttachment,
        msg: ClientMessage,
        room: &mut RoomState,
        now: u64,
    ) -> Result<()> {
        let cfg = room_config(&self.env);
        if now > att.connected_at_ms.saturating_add(cfg.ws_auth_ttl_ms) {
            sockets::close_with_error(ws, 4001, "auth_timeout", "authentication timeout");
            return Ok(());
        }

        match msg {
            ClientMessage::AuthHost { host_secret } => {
                match room.authenticate_host(att.conn_id.clone(), &host_secret, now) {
                    Ok(prev_conn) => {
                        if !self.promote_socket_role(ws, att, PeerRole::Host, room, now).await? {
                            return Ok(());
                        }
                        self.close_superseded(prev_conn.as_deref(), &att.conn_id);
                        sockets::send_json(
                            ws,
                            &ServerMessage::HostReady {
                                invite_expires_in_ms: room.invite_remaining_ms(now),
                                paired: room.phase == RoomPhase::Paired,
                                route: room.route,
                                route_gen: room.route_gen,
                            },
                        );
                        if room.phase == RoomPhase::PendingConfirmation {
                            sockets::send_json(ws, &ServerMessage::PairRequest);
                        }
                    }
                    Err(_) => {
                        sockets::close_with_error(ws, 4003, "unauthorized", "invalid host secret");
                    }
                }
            }

            ClientMessage::AuthController { invite_secret } => {
                let pair_code = generate_pair_code()?;
                let controller_secret = generate_token(24)?;
                match room.authenticate_controller(
                    att.conn_id.clone(),
                    &invite_secret,
                    pair_code.clone(),
                    controller_secret.clone(),
                    now,
                    cfg.confirm_ttl_ms,
                ) {
                    Ok(()) => {
                        if !self
                            .promote_socket_role(ws, att, PeerRole::Controller, room, now)
                            .await?
                        {
                            return Ok(());
                        }
                        sockets::send_json(
                            ws,
                            &ServerMessage::PairPending {
                                code: pair_code,
                                controller_secret,
                            },
                        );
                        if let Some(hc) = room.active_host_conn.as_deref() {
                            sockets::send_json_to(&self.state, hc, &ServerMessage::PairRequest);
                        }
                    }
                    Err(err) => {
                        let (code, message) = match err {
                            RoomError::InviteExpired | RoomError::InviteConsumed => {
                                ("invite_expired", "invite expired or already used")
                            }
                            RoomError::RoomFull => ("room_full", "room already occupied"),
                            _ => ("unauthorized", "invalid invite"),
                        };
                        sockets::close_with_error(ws, 4003, code, message);
                    }
                }
            }

            ClientMessage::AuthControllerResume { controller_secret } => {
                match room.authenticate_controller_resume(
                    att.conn_id.clone(),
                    &controller_secret,
                    now,
                ) {
                    Ok(prev_conn) => {
                        if !self
                            .promote_socket_role(ws, att, PeerRole::Controller, room, now)
                            .await?
                        {
                            return Ok(());
                        }
                        self.close_superseded(prev_conn.as_deref(), &att.conn_id);
                        sockets::send_json(
                            ws,
                            &ServerMessage::RouteChange {
                                route: room.route,
                                route_gen: room.route_gen,
                            },
                        );
                    }
                    Err(_) => {
                        sockets::close_with_error(
                            ws,
                            4003,
                            "unauthorized",
                            "session no longer active",
                        );
                    }
                }
            }

            _ => {
                let _ = ws.close(Some(1008), Some("must authenticate first"));
            }
        }
        Ok(())
    }

    async fn promote_socket_role(
        &self,
        ws: &WebSocket,
        att: &WsAttachment,
        role: PeerRole,
        room: &RoomState,
        now: u64,
    ) -> Result<bool> {
        let updated = WsAttachment {
            room_id: att.room_id.clone(),
            conn_id: att.conn_id.clone(),
            role,
            authenticated: true,
            connected_at_ms: att.connected_at_ms,
        };
        if sockets::write_attachment(ws, &updated).is_err() {
            let _ = ws.close(Some(1011), Some("attachment error"));
            return Ok(false);
        }
        self.save_room(room).await?;
        self.reschedule_alarm(room, now).await?;
        Ok(true)
    }

    fn close_superseded(&self, prev: Option<&str>, current: &str) {
        if let Some(prev_id) = prev {
            if prev_id != current {
                sockets::close_conn(&self.state, prev_id, 4009, "superseded");
            }
        }
    }

    async fn handle_pair_verify(
        &self,
        ws: &WebSocket,
        att: &WsAttachment,
        code: &str,
        room: &mut RoomState,
        now: u64,
    ) -> Result<()> {
        if att.role != PeerRole::Host {
            let _ = ws.close(Some(1008), Some("forbidden"));
            return Ok(());
        }
        match room.verify_pair_code(&att.conn_id, code, now) {
            Ok(PairVerifyResult::Confirmed { route_gen }) => {
                self.save_room(room).await?;
                self.reschedule_alarm(room, now).await?;
                self.broadcast_pair(
                    room,
                    &ServerMessage::PairConfirmed {
                        route: RouteMode::Direct,
                        route_gen,
                    },
                );
            }
            Ok(PairVerifyResult::InvalidCode { remaining_attempts }) => {
                self.save_room(room).await?;
                sockets::send_json(ws, &ServerMessage::PairCodeInvalid { remaining_attempts });
            }
            Ok(PairVerifyResult::TooManyAttempts { controller_conn }) => {
                self.save_room(room).await?;
                self.reschedule_alarm(room, now).await?;
                let rejected = ServerMessage::PairRejected {
                    reason: "too_many_attempts".to_string(),
                };
                sockets::send_json(ws, &rejected);
                if let Some(cc) = controller_conn.as_deref() {
                    sockets::send_json_to(&self.state, cc, &rejected);
                    sockets::close_conn(&self.state, cc, 4003, "too many attempts");
                }
            }
            Err(RoomError::ConfirmExpired) => {
                let (host_conn, controller_conn, had_relay) = room.end_session(now);
                self.save_room(room).await?;
                self.reschedule_alarm(room, now).await?;
                if had_relay {
                    let _ = self.release_relay_slot(&room.room_id, None, None).await;
                }
                let rejected = ServerMessage::PairRejected {
                    reason: "expired".to_string(),
                };
                if let Some(hc) = host_conn.as_deref() {
                    sockets::send_json_to(&self.state, hc, &rejected);
                }
                if let Some(cc) = controller_conn.as_deref() {
                    sockets::send_json_to(&self.state, cc, &rejected);
                    sockets::close_conn(&self.state, cc, 4002, "confirm expired");
                }
            }
            Err(_) => {
                sockets::send_json(
                    ws,
                    &ServerMessage::Error {
                        code: "invalid_phase".to_string(),
                        message: "pairing not pending".to_string(),
                    },
                );
            }
        }
        Ok(())
    }

    async fn handle_pair_resend(
        &self,
        ws: &WebSocket,
        att: &WsAttachment,
        room: &mut RoomState,
        now: u64,
    ) -> Result<()> {
        if att.role != PeerRole::Host {
            let _ = ws.close(Some(1008), Some("forbidden"));
            return Ok(());
        }
        let cfg = room_config(&self.env);
        let new_code = generate_pair_code()?;
        match room.resend_pair_code(&att.conn_id, new_code.clone(), now, cfg.confirm_ttl_ms) {
            Ok(controller_conn) => {
                self.save_room(room).await?;
                self.reschedule_alarm(room, now).await?;
                if let Some(cc) = controller_conn.as_deref() {
                    sockets::send_json_to(
                        &self.state,
                        cc,
                        &ServerMessage::PairCodeRefreshed { code: new_code },
                    );
                }
                sockets::send_json(ws, &ServerMessage::PairCodeResent);
            }
            Err(RoomError::ResendLimitReached) => {
                sockets::send_json(
                    ws,
                    &ServerMessage::Error {
                        code: "resend_limit".to_string(),
                        message: "resend limit reached".to_string(),
                    },
                );
            }
            Err(RoomError::ConfirmExpired) => {
                let (host_conn, controller_conn, had_relay) = room.end_session(now);
                self.save_room(room).await?;
                self.reschedule_alarm(room, now).await?;
                if had_relay {
                    let _ = self.release_relay_slot(&room.room_id, None, None).await;
                }
                let rejected = ServerMessage::PairRejected {
                    reason: "expired".to_string(),
                };
                if let Some(hc) = host_conn.as_deref() {
                    sockets::send_json_to(&self.state, hc, &rejected);
                }
                if let Some(cc) = controller_conn.as_deref() {
                    sockets::send_json_to(&self.state, cc, &rejected);
                    sockets::close_conn(&self.state, cc, 4002, "confirm expired");
                }
            }
            Err(_) => {
                sockets::send_json(
                    ws,
                    &ServerMessage::Error {
                        code: "invalid_phase".to_string(),
                        message: "pairing not pending".to_string(),
                    },
                );
            }
        }
        Ok(())
    }

    async fn handle_pair_cancel(
        &self,
        ws: &WebSocket,
        att: &WsAttachment,
        room: &mut RoomState,
        now: u64,
    ) -> Result<()> {
        match room.cancel_pair(att.role, &att.conn_id, now) {
            Ok((host_conn, controller_conn)) => {
                self.save_room(room).await?;
                self.reschedule_alarm(room, now).await?;
                let rejected = ServerMessage::PairRejected {
                    reason: "declined".to_string(),
                };
                if let Some(hc) = host_conn.as_deref() {
                    sockets::send_json_to(&self.state, hc, &rejected);
                }
                if let Some(cc) = controller_conn.as_deref() {
                    sockets::send_json_to(&self.state, cc, &rejected);
                    sockets::close_conn(&self.state, cc, 4003, "declined");
                }
            }
            Err(_) => {
                sockets::send_json(
                    ws,
                    &ServerMessage::Error {
                        code: "invalid_phase".to_string(),
                        message: "pairing not pending".to_string(),
                    },
                );
            }
        }
        Ok(())
    }

    fn forward_sdp(
        &self,
        ws: &WebSocket,
        att: &WsAttachment,
        room: &RoomState,
        expected_role: PeerRole,
        sdp: String,
        is_offer: bool,
    ) {
        if att.role != expected_role || sdp.len() > MAX_SDP_BYTES {
            let _ = ws.close(Some(1008), Some("invalid sdp"));
            return;
        }
        if let Ok((_, target_conn)) = room.authorize_signal(&att.room_id, att.role, &att.conn_id) {
            let msg = if is_offer {
                ServerMessage::SignalOffer { sdp }
            } else {
                ServerMessage::SignalAnswer { sdp }
            };
            sockets::send_json_to(&self.state, &target_conn, &msg);
        }
    }

    fn forward_trigger(
        &self,
        ws: &WebSocket,
        att: &WsAttachment,
        room: &RoomState,
        pressed: bool,
    ) {
        if att.role != PeerRole::Controller {
            let _ = ws.close(Some(1008), Some("invalid trigger"));
            return;
        }
        if let Ok((_, target_conn)) = room.authorize_signal(&att.room_id, att.role, &att.conn_id) {
            sockets::send_json_to(
                &self.state,
                &target_conn,
                &ServerMessage::Trigger { pressed },
            );
        }
    }

    fn forward_ice(
        &self,
        ws: &WebSocket,
        att: &WsAttachment,
        room: &RoomState,
        candidate: String,
        sdp_mid: Option<String>,
        sdp_m_line_index: Option<u16>,
    ) {
        if candidate.len() > MAX_ICE_BYTES || sdp_mid.as_ref().is_some_and(|m| m.len() > 64) {
            let _ = ws.close(Some(1008), Some("invalid ice"));
            return;
        }
        if let Ok((_, target_conn)) = room.authorize_signal(&att.room_id, att.role, &att.conn_id) {
            sockets::send_json_to(
                &self.state,
                &target_conn,
                &ServerMessage::SignalIce {
                    candidate,
                    sdp_mid,
                    sdp_m_line_index,
                },
            );
        }
    }

    async fn handle_relay_request(
        &self,
        ws: &WebSocket,
        room: &mut RoomState,
        now: u64,
    ) -> Result<()> {
        if room.phase != RoomPhase::Paired {
            sockets::send_json(
                ws,
                &ServerMessage::Error {
                    code: "not_paired".to_string(),
                    message: "pair not authorized".to_string(),
                },
            );
            return Ok(());
        }

        // Durante a tolerância de 8 s no direto, aguarda reconexão do par em vez de encerrar.
        if !self.both_peers_online(room) {
            if room.peer_offline_since_ms.is_some()
                && (room.active_host_conn.is_some() || room.active_controller_conn.is_some())
            {
                return Ok(());
            }
            let old_grant_id = room.relay_grant_id.clone();
            let old_req_id = room.pending_relay_req_id.clone();
            let (host_conn, controller_conn, had_relay) = room.end_session(now);
            self.save_room(room).await?;
            self.reschedule_alarm(room, now).await?;
            if had_relay {
                let _ = self
                    .release_relay_slot(
                        &room.room_id,
                        old_grant_id.as_deref(),
                        old_req_id.as_deref(),
                    )
                    .await;
            }
            let ended = ServerMessage::SessionEnded {
                reason: "peer_offline".to_string(),
            };
            if let Some(hc) = host_conn.as_deref() {
                sockets::send_json_to(&self.state, hc, &ended);
            }
            if let Some(cc) = controller_conn.as_deref() {
                sockets::send_json_to(&self.state, cc, &ended);
                sockets::close_conn(&self.state, cc, 1000, "peer offline");
            }
            return Ok(());
        }

        if room.route == RouteMode::Relay && room.relay_grant_id.is_some() {
            self.broadcast_pair(
                room,
                &ServerMessage::RouteChange {
                    route: RouteMode::Relay,
                    route_gen: room.route_gen,
                },
            );
            return Ok(());
        }

        // Persiste a intenção com request_id antes do RPC externo e revalida na volta.
        let room_id = room.room_id.clone();
        let saved_session_seq = room.session_seq;
        let request_id = match room.pending_relay_req_id.clone() {
            Some(existing) => existing,
            None => {
                let generated = generate_token(8)?;
                room.pending_relay_req_id = Some(generated.clone());
                room.last_activity_ms = now;
                self.save_room(room).await?;
                generated
            }
        };

        let enqueue_res = self.enqueue_relay_slot(&room_id, &request_id).await;

        let Some(mut fresh) = self.load_room().await? else {
            if let Ok(QueueEnqueueResponse::Granted { grant_id, .. }) = enqueue_res {
                let _ = self
                    .release_relay_slot(&room_id, Some(&grant_id), Some(&request_id))
                    .await;
            } else if matches!(enqueue_res, Ok(QueueEnqueueResponse::Queued { .. })) {
                let _ = self
                    .release_relay_slot(&room_id, None, Some(&request_id))
                    .await;
            }
            return Ok(());
        };

        let still_valid = fresh.phase == RoomPhase::Paired
            && fresh.session_seq == saved_session_seq
            && fresh.pending_relay_req_id.as_deref() == Some(request_id.as_str())
            && self.both_peers_online(&fresh);

        if !still_valid {
            match enqueue_res {
                Ok(QueueEnqueueResponse::Granted { grant_id, .. }) => {
                    let _ = self
                        .release_relay_slot(&room_id, Some(&grant_id), Some(&request_id))
                        .await;
                }
                Ok(QueueEnqueueResponse::Queued { .. }) => {
                    let _ = self
                        .release_relay_slot(&room_id, None, Some(&request_id))
                        .await;
                }
                _ => {}
            }
            return Ok(());
        }

        let after_now = now_ms();
        match enqueue_res {
            Ok(QueueEnqueueResponse::Granted { grant_id, .. }) => {
                if let Ok(route_gen) = fresh.activate_relay(grant_id, after_now) {
                    self.rates.reset_sequences();
                    self.save_room(&fresh).await?;
                    self.reschedule_alarm(&fresh, after_now).await?;
                    self.broadcast_pair(
                        &fresh,
                        &ServerMessage::RouteChange {
                            route: RouteMode::Relay,
                            route_gen,
                        },
                    );
                }
            }
            Ok(QueueEnqueueResponse::Queued { position }) => {
                fresh.relay_queued = true;
                fresh.last_activity_ms = after_now;
                self.save_room(&fresh).await?;
                self.broadcast_pair(&fresh, &ServerMessage::RelayQueued { position });
            }
            Ok(QueueEnqueueResponse::Full) => {
                fresh.pending_relay_req_id = None;
                fresh.last_activity_ms = after_now;
                self.save_room(&fresh).await?;
                self.broadcast_pair(&fresh, &ServerMessage::RelayFull);
            }
            Err(_) => {
                fresh.pending_relay_req_id = None;
                self.save_room(&fresh).await?;
                self.broadcast_pair(
                    &fresh,
                    &ServerMessage::Error {
                        code: "relay_unavailable".to_string(),
                        message: "relay queue unavailable".to_string(),
                    },
                );
            }
        }
        Ok(())
    }

    async fn handle_relay_leave(&self, room: &mut RoomState, now: u64) -> Result<()> {
        if room.phase != RoomPhase::Paired {
            return Ok(());
        }
        let old_grant_id = room.relay_grant_id.clone();
        let old_req_id = room.pending_relay_req_id.clone();
        // Sair da fila encerra explicitamente a sessão nos dois clientes.
        let (host_conn, controller_conn, had_relay) = room.end_session(now);
        self.save_room(room).await?;
        self.reschedule_alarm(room, now).await?;
        if had_relay {
            let _ = self
                .release_relay_slot(
                    &room.room_id,
                    old_grant_id.as_deref(),
                    old_req_id.as_deref(),
                )
                .await;
        }
        let ended = ServerMessage::SessionEnded {
            reason: "left_queue".to_string(),
        };
        if let Some(hc) = host_conn.as_deref() {
            sockets::send_json_to(&self.state, hc, &ended);
        }
        if let Some(cc) = controller_conn.as_deref() {
            sockets::send_json_to(&self.state, cc, &ended);
            sockets::close_conn(&self.state, cc, 1000, "left queue");
        }
        Ok(())
    }

    async fn handle_direct_ready(&self, room: &mut RoomState, now: u64) -> Result<()> {
        match room.activate_direct(now) {
            Ok(DirectActivateOutcome::IgnoredRelayCommitted) => {}
            Ok(DirectActivateOutcome::Activated {
                route_gen,
                had_relay,
                route_changed,
                cancelled_request_id,
            }) => {
                if !route_changed && !had_relay {
                    return Ok(());
                }
                self.save_room(room).await?;
                self.reschedule_alarm(room, now).await?;
                if had_relay {
                    let _ = self
                        .release_relay_slot(&room.room_id, None, cancelled_request_id.as_deref())
                        .await;
                }
                // Sempre confirma saída da fila mesmo quando a rota já era direta.
                self.broadcast_pair(
                    room,
                    &ServerMessage::RouteChange {
                        route: RouteMode::Direct,
                        route_gen,
                    },
                );
            }
            Err(_) => {}
        }
        Ok(())
    }

    async fn handle_disconnect(
        &self,
        ws: &WebSocket,
        att: &WsAttachment,
        room: &mut RoomState,
        now: u64,
    ) -> Result<()> {
        let old_grant_id = room.relay_grant_id.clone();
        let old_req_id = room.pending_relay_req_id.clone();
        let (host_conn, controller_conn, had_relay) = room.end_session(now);
        self.save_room(room).await?;
        self.reschedule_alarm(room, now).await?;
        if had_relay {
            let _ = self
                .release_relay_slot(
                    &room.room_id,
                    old_grant_id.as_deref(),
                    old_req_id.as_deref(),
                )
                .await;
        }
        let ended = ServerMessage::SessionEnded {
            reason: "peer_disconnected".to_string(),
        };
        if let Some(hc) = host_conn.as_deref() {
            if hc != att.conn_id {
                sockets::send_json_to(&self.state, hc, &ended);
            }
        }
        if let Some(cc) = controller_conn.as_deref() {
            if cc != att.conn_id {
                sockets::send_json_to(&self.state, cc, &ended);
                sockets::close_conn(&self.state, cc, 1000, "session ended");
            }
        }
        if att.role == PeerRole::Controller {
            let _ = ws.close(Some(1000), Some("disconnected"));
        }
        Ok(())
    }

    async fn handle_socket_closed(&self, att: &WsAttachment, code: usize) -> Result<()> {
        if !att.authenticated {
            return Ok(());
        }
        let Some(mut room) = self.load_room().await? else {
            return Ok(());
        };

        let now = now_ms();
        let old_grant_id = room.relay_grant_id.clone();
        let old_req_id = room.pending_relay_req_id.clone();
        match room.evaluate_disconnect(att.role, &att.conn_id, code, now) {
            DisconnectOutcome::Ignore => return Ok(()),
            DisconnectOutcome::PreserveDirectSession => {
                self.save_room(&room).await?;
            }
            DisconnectOutcome::EndSession {
                notify_host,
                notify_controller,
                close_controller,
                reason,
                release_relay,
                pair_rejected,
            } => {
                self.save_room(&room).await?;
                if release_relay {
                    let _ = self
                        .release_relay_slot(
                            &room.room_id,
                            old_grant_id.as_deref(),
                            old_req_id.as_deref(),
                        )
                        .await;
                }
                let notice = if pair_rejected {
                    ServerMessage::PairRejected {
                        reason: reason.to_string(),
                    }
                } else {
                    ServerMessage::SessionEnded {
                        reason: reason.to_string(),
                    }
                };
                if let Some(hc) = notify_host.as_deref() {
                    sockets::send_json_to(&self.state, hc, &notice);
                }
                if let Some(cc) = notify_controller.as_deref() {
                    sockets::send_json_to(&self.state, cc, &notice);
                    if close_controller {
                        sockets::close_conn(&self.state, cc, 1000, reason);
                    }
                }
            }
        }

        self.reschedule_alarm(&room, now).await?;
        Ok(())
    }

    async fn apply_queue_notice(&self, notice: RoomInternalNotice) -> Result<bool> {
        let Some(mut room) = self.load_room().await? else {
            return Ok(false);
        };
        let now = now_ms();

        match notice {
            RoomInternalNotice::RelayGranted { grant_id, .. } => {
                if room.phase == RoomPhase::Paired
                    && room.relay_grant_id.as_deref() == Some(grant_id.as_str())
                {
                    return Ok(true);
                }
                if room.phase != RoomPhase::Paired
                    || !room.relay_queued
                    || !self.both_peers_online(&room)
                {
                    room.relay_queued = false;
                    room.pending_relay_req_id = None;
                    self.save_room(&room).await?;
                    return Ok(false);
                }

                let Ok(route_gen) = room.activate_relay(grant_id, now) else {
                    return Ok(false);
                };
                self.rates.reset_sequences();
                self.save_room(&room).await?;
                self.reschedule_alarm(&room, now).await?;
                self.broadcast_pair(
                    &room,
                    &ServerMessage::RouteChange {
                        route: RouteMode::Relay,
                        route_gen,
                    },
                );
                Ok(true)
            }

            RoomInternalNotice::RelayQueuePosition { position } => {
                if room.phase != RoomPhase::Paired || !room.relay_queued {
                    return Ok(false);
                }
                self.broadcast_pair(&room, &ServerMessage::RelayQueued { position });
                Ok(true)
            }

            RoomInternalNotice::RelayTurnWarning {
                grant_id,
                remaining_ms,
            } => {
                if room.relay_grant_id.as_deref() != Some(grant_id.as_str()) {
                    return Ok(false);
                }
                self.broadcast_pair(&room, &ServerMessage::RelayTurnWarning { remaining_ms });
                Ok(true)
            }

            RoomInternalNotice::RelayTurnWarningCleared { grant_id } => {
                if room.relay_grant_id.as_deref() != Some(grant_id.as_str()) {
                    return Ok(false);
                }
                self.broadcast_pair(&room, &ServerMessage::RelayTurnWarning { remaining_ms: 0 });
                Ok(true)
            }

            RoomInternalNotice::RelayTurnEnded { grant_id, reason } => {
                if room.relay_grant_id.as_deref() != Some(grant_id.as_str()) {
                    return Ok(false);
                }
                room.relay_grant_id = None;
                room.pending_relay_req_id = None;
                room.route = RouteMode::None;
                room.route_gen = room.route_gen.wrapping_add(1).max(1);
                room.last_activity_ms = now;
                self.save_room(&room).await?;
                self.reschedule_alarm(&room, now).await?;
                self.broadcast_pair(&room, &ServerMessage::RelayTurnEnded { reason });
                Ok(true)
            }
        }
    }

    fn both_peers_online(&self, room: &RoomState) -> bool {
        let host_ok = room
            .active_host_conn
            .as_deref()
            .is_some_and(|id| sockets::is_conn_open(&self.state, id));
        let ctrl_ok = room
            .active_controller_conn
            .as_deref()
            .is_some_and(|id| sockets::is_conn_open(&self.state, id));
        host_ok && ctrl_ok
    }

    async fn enqueue_relay_slot(
        &self,
        room_id: &str,
        request_id: &str,
    ) -> Result<QueueEnqueueResponse> {
        let stub = relay_queue_stub(&self.env)?;
        let mut resp = post_json_to_stub(
            &stub,
            INTERNAL_QUEUE_URL_ENQUEUE,
            &QueueRoomRequest {
                room_id: room_id.to_string(),
                grant_id: None,
                request_id: Some(request_id.to_string()),
            },
        )
        .await?;
        resp.json().await
    }

    async fn release_relay_slot(
        &self,
        room_id: &str,
        grant_id: Option<&str>,
        request_id: Option<&str>,
    ) -> Result<()> {
        let stub = relay_queue_stub(&self.env)?;
        let _ = post_json_to_stub(
            &stub,
            INTERNAL_QUEUE_URL_RELEASE,
            &QueueRoomRequest {
                room_id: room_id.to_string(),
                grant_id: grant_id.map(str::to_string),
                request_id: request_id.map(str::to_string),
            },
        )
        .await?;
        Ok(())
    }

    async fn load_room(&self) -> Result<Option<RoomState>> {
        if let Some(cached) = self.cached_room.borrow().clone() {
            return Ok(Some(cached));
        }
        let raw: Option<String> = self.state.storage().get(STORAGE_ROOM_KEY).await?;
        let parsed = match raw {
            None => None,
            Some(json) => Some(
                serde_json::from_str::<RoomState>(&json)
                    .map_err(|_| worker::Error::RustError("corrupt room state".to_string()))?,
            ),
        };
        *self.cached_room.borrow_mut() = parsed.clone();
        Ok(parsed)
    }

    async fn save_room(&self, room: &RoomState) -> Result<()> {
        let json = serde_json::to_string(room)
            .map_err(|_| worker::Error::RustError("serialize room failed".to_string()))?;
        self.state.storage().put(STORAGE_ROOM_KEY, json).await?;
        *self.cached_room.borrow_mut() = Some(room.clone());
        Ok(())
    }

    async fn reschedule_alarm(&self, room: &RoomState, now: u64) -> Result<()> {
        let cfg = room_config(&self.env);
        let open_count = self.state.get_websockets().len();
        let pending = sockets::pending_auth_deadlines(&self.state, cfg.ws_auth_ttl_ms);
        if let Some(target_ms) = room.next_alarm_ms(&pending, open_count) {
            let delay_ms = target_ms.saturating_sub(now).max(100);
            self.state
                .storage()
                .set_alarm(Duration::from_millis(delay_ms))
                .await?;
        } else {
            let _ = self.state.storage().delete_alarm().await;
        }
        Ok(())
    }

    fn broadcast_pair(&self, room: &RoomState, msg: &ServerMessage) {
        if let Some(hc) = room.active_host_conn.as_deref() {
            sockets::send_json_to(&self.state, hc, msg);
        }
        if let Some(cc) = room.active_controller_conn.as_deref() {
            sockets::send_json_to(&self.state, cc, msg);
        }
    }
}
