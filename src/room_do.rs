use std::cell::RefCell;
use std::collections::HashMap;
use std::time::Duration;

use worker::{
    durable_object, wasm_bindgen, DurableObject, Env, Method, Request, Response, Result, State,
    WebSocket, WebSocketIncomingMessage, WebSocketPair, WebSocketRequestResponsePair,
};

use crate::platform::{
    env_u64, error_json, generate_pair_code, generate_token, json_response, now_ms,
    post_json_to_stub,
};
use crate::protocol::{
    ClientMessage, InternalInitRoomRequest, InternalRenewRoomRequest, QueueEnqueueResponse,
    QueueRoomRequest, RoomInternalNotice, RoomNoticeAck, RouteMode, ServerMessage, MAX_ICE_BYTES,
    MAX_SDP_BYTES, MAX_TEXT_MESSAGE_BYTES,
};
use crate::room_logic::{
    PairDecisionResult, PeerRole, RateDecision, RoomError, RoomPhase, RoomState, TokenBucket,
    WsAttachment, DEFAULT_CONFIRM_TTL_MS, DEFAULT_INVITE_TTL_MS, DEFAULT_WS_AUTH_TTL_MS,
    ENDED_ROOM_TTL_MS, IDLE_ROOM_TTL_MS,
};

const STORAGE_ROOM_KEY: &str = "room_state_v1";
const INTERNAL_QUEUE_URL_ENQUEUE: &str = "https://waterflow.internal/enqueue";
const INTERNAL_QUEUE_URL_RELEASE: &str = "https://waterflow.internal/release";

struct SocketRuntime {
    control_bucket: TokenBucket,
    pose_bucket: TokenBucket,
    last_seq: Option<u32>,
}

#[durable_object]
pub struct RoomObject {
    state: State,
    env: Env,
    cached_room: RefCell<Option<RoomState>>,
    runtime_sockets: RefCell<HashMap<String, SocketRuntime>>,
}

impl DurableObject for RoomObject {
    fn new(state: State, env: Env) -> Self {
        if let Ok(pair) = WebSocketRequestResponsePair::new("ping", "pong") {
            state.set_websocket_auto_response(&pair);
        }
        Self {
            state,
            env,
            cached_room: RefCell::new(None),
            runtime_sockets: RefCell::new(HashMap::new()),
        }
    }

    async fn fetch(&self, mut req: Request) -> Result<Response> {
        let path = req.path();
        match (req.method(), path.as_str()) {
            (Method::Post, "/internal/init") => {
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

            (Method::Post, "/internal/renew") => {
                let payload: InternalRenewRoomRequest = match req.json().await {
                    Ok(p) => p,
                    Err(_) => return error_json("invalid_request", "invalid payload", 400),
                };
                let Some(mut room) = self.load_room().await? else {
                    return error_json("room_not_found", "room expired", 410);
                };
                let now = now_ms();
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
                    self.send_to_conn(
                        &conn_id,
                        &ServerMessage::SessionEnded {
                            reason: "renewed".to_string(),
                        },
                    );
                    self.close_conn(&conn_id, 4000, "renewed");
                }
                if had_relay {
                    let _ = self.release_relay_slot(&room.room_id).await;
                }
                self.reschedule_alarm(&room, now).await?;
                json_response(&serde_json::json!({ "ok": true }), 200)
            }

            (Method::Post, "/internal/notice") => {
                let notice: RoomInternalNotice = match req.json().await {
                    Ok(n) => n,
                    Err(_) => return error_json("invalid_request", "invalid notice", 400),
                };
                let accepted = self.handle_queue_notice(notice).await?;
                json_response(&RoomNoticeAck { accepted }, 200)
            }

            (Method::Get, "/ws") => self.handle_ws_upgrade().await,

            _ => error_json("not_found", "not found", 404),
        }
    }

    async fn websocket_message(
        &self,
        ws: WebSocket,
        message: WebSocketIncomingMessage,
    ) -> Result<()> {
        let Some(att) = self.read_attachment(&ws) else {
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
        let Some(att) = self.read_attachment(&ws) else {
            return Ok(());
        };
        self.runtime_sockets.borrow_mut().remove(&att.conn_id);
        self.handle_socket_closed(&att, code).await
    }

    async fn websocket_error(&self, ws: WebSocket, _error: worker::Error) -> Result<()> {
        let Some(att) = self.read_attachment(&ws) else {
            return Ok(());
        };
        self.runtime_sockets.borrow_mut().remove(&att.conn_id);
        self.handle_socket_closed(&att, 1006).await
    }

    async fn alarm(&self) -> Result<Response> {
        let now = now_ms();
        let auth_ttl_ms = env_u64(&self.env, "WS_AUTH_TTL_MS", DEFAULT_WS_AUTH_TTL_MS);

        for ws in self.state.get_websockets() {
            if let Some(att) = self.read_attachment(&ws) {
                if !att.authenticated && now >= att.connected_at_ms.saturating_add(auth_ttl_ms) {
                    self.send_ws(
                        &ws,
                        &ServerMessage::Error {
                            code: "auth_timeout".to_string(),
                            message: "authentication timeout".to_string(),
                        },
                    );
                    let _ = ws.close(Some(4001), Some("auth timeout"));
                }
            } else {
                let _ = ws.close(Some(1008), Some("invalid attachment"));
            }
        }

        let Some(mut room) = self.load_room().await? else {
            let _ = self.state.storage().delete_alarm().await;
            return Response::ok("ok");
        };

        let mut modified = false;

        if room.phase == RoomPhase::AwaitingPair
            && !room.invite_consumed
            && now >= room.invite_expires_at_ms
        {
            room.invite_consumed = true;
            room.last_activity_ms = now;
            modified = true;
            if let Some(host_conn) = room.active_host_conn.as_deref() {
                self.send_to_conn(host_conn, &ServerMessage::InviteExpired);
            }
        }

        if room.phase == RoomPhase::PendingConfirmation
            && room
                .confirm_expires_at_ms
                .is_some_and(|deadline| now >= deadline)
        {
            let host_conn = room.active_host_conn.clone();
            let (_, controller_conn, had_relay) = room.end_session(now);
            modified = true;
            let msg = ServerMessage::PairRejected {
                reason: "expired".to_string(),
            };
            if let Some(hc) = host_conn.as_deref() {
                self.send_to_conn(hc, &msg);
            }
            if let Some(cc) = controller_conn.as_deref() {
                self.send_to_conn(cc, &msg);
                self.close_conn(cc, 4002, "confirm expired");
            }
            if had_relay {
                let _ = self.release_relay_slot(&room.room_id).await;
            }
        }

        let open_sockets = self.state.get_websockets();
        let should_destroy = match room.phase {
            RoomPhase::Ended => now >= room.last_activity_ms.saturating_add(ENDED_ROOM_TTL_MS),
            RoomPhase::AwaitingPair if room.invite_consumed => {
                now >= room.last_activity_ms.saturating_add(ENDED_ROOM_TTL_MS)
            }
            RoomPhase::Paired => {
                open_sockets.is_empty()
                    && now >= room.last_activity_ms.saturating_add(IDLE_ROOM_TTL_MS)
            }
            _ => false,
        };

        if should_destroy {
            if room.relay_grant_id.is_some() || room.relay_queued {
                let _ = self.release_relay_slot(&room.room_id).await;
            }
            for ws in open_sockets {
                let _ = ws.close(Some(1000), Some("room expired"));
            }
            self.cached_room.borrow_mut().take();
            self.runtime_sockets.borrow_mut().clear();
            let _ = self.state.storage().delete_all().await;
            let _ = self.state.storage().delete_alarm().await;
            return Response::ok("cleaned");
        }

        if modified {
            self.save_room(&room).await?;
        }
        self.reschedule_alarm(&room, now).await?;
        Response::ok("ok")
    }
}

impl RoomObject {
    async fn handle_ws_upgrade(&self) -> Result<Response> {
        let Some(room) = self.load_room().await? else {
            return error_json("room_not_found", "room not found", 404);
        };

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
        if self.write_attachment(&server, &att).is_err() {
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

        match self.check_pose_rate(&att.conn_id, now) {
            RateDecision::Allow => {}
            RateDecision::Drop => return Ok(()),
            RateDecision::CloseAbuse => {
                self.send_ws(
                    ws,
                    &ServerMessage::Error {
                        code: "rate_limited".to_string(),
                        message: "pose rate exceeded".to_string(),
                    },
                );
                let _ = ws.close(Some(1008), Some("rate limit exceeded"));
                return Ok(());
            }
        }

        let Some(room) = self.load_room().await? else {
            let _ = ws.close(Some(4004), Some("room missing"));
            return Ok(());
        };

        let relay_result = {
            let mut map = self.runtime_sockets.borrow_mut();
            let entry = map
                .entry(att.conn_id.clone())
                .or_insert_with(|| self.new_socket_runtime(now));
            room.authorize_relay_pose(
                &att.room_id,
                att.role,
                &att.conn_id,
                bytes,
                &mut entry.last_seq,
            )
        };

        let Ok(target) = relay_result else {
            return Ok(());
        };

        for candidate in self.state.get_websockets() {
            if let Some(cand_att) = self.read_attachment(&candidate) {
                if cand_att.authenticated
                    && cand_att.role == PeerRole::Host
                    && cand_att.room_id == target.room_id
                    && cand_att.conn_id == target.host_conn_id
                {
                    let _ = candidate.send_with_bytes(bytes);
                    break;
                }
            }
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

        match self.check_control_rate(&att.conn_id, now) {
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
            return self
                .handle_initial_auth(ws, att, msg, &mut room, now)
                .await;
        }

        match msg {
            ClientMessage::AuthHost { .. }
            | ClientMessage::AuthController { .. }
            | ClientMessage::AuthControllerResume { .. } => {
                let _ = ws.close(Some(1008), Some("already authenticated"));
                Ok(())
            }

            ClientMessage::PairDecision { accept } => {
                if att.role != PeerRole::Host {
                    let _ = ws.close(Some(1008), Some("forbidden"));
                    return Ok(());
                }
                match room.decide_pair(&att.conn_id, accept, now) {
                    Ok(PairDecisionResult::Confirmed { route_gen }) => {
                        self.save_room(&room).await?;
                        self.reschedule_alarm(&room, now).await?;
                        let confirmed = ServerMessage::PairConfirmed {
                            route: RouteMode::Direct,
                            route_gen,
                        };
                        self.broadcast_pair(&room, &confirmed);
                    }
                    Ok(PairDecisionResult::Declined { controller_conn }) => {
                        self.save_room(&room).await?;
                        self.reschedule_alarm(&room, now).await?;
                        let rejected = ServerMessage::PairRejected {
                            reason: "declined".to_string(),
                        };
                        self.send_ws(ws, &rejected);
                        if let Some(cc) = controller_conn.as_deref() {
                            self.send_to_conn(cc, &rejected);
                            self.close_conn(cc, 4003, "declined");
                        }
                    }
                    Err(RoomError::ConfirmExpired) => {
                        self.save_room(&room).await?;
                        self.reschedule_alarm(&room, now).await?;
                        let expired = ServerMessage::PairRejected {
                            reason: "expired".to_string(),
                        };
                        self.broadcast_pair(&room, &expired);
                        if let Some(cc) = room.active_controller_conn.as_deref() {
                            self.close_conn(cc, 4002, "confirm expired");
                        }
                    }
                    Err(_) => {
                        self.send_ws(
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

            ClientMessage::SignalOffer { sdp } => {
                if att.role != PeerRole::Host || sdp.len() > MAX_SDP_BYTES {
                    let _ = ws.close(Some(1008), Some("invalid offer"));
                    return Ok(());
                }
                if let Ok((_, target_conn)) =
                    room.authorize_signal(&att.room_id, att.role, &att.conn_id)
                {
                    self.send_to_conn(&target_conn, &ServerMessage::SignalOffer { sdp });
                }
                Ok(())
            }

            ClientMessage::SignalAnswer { sdp } => {
                if att.role != PeerRole::Controller || sdp.len() > MAX_SDP_BYTES {
                    let _ = ws.close(Some(1008), Some("invalid answer"));
                    return Ok(());
                }
                if let Ok((_, target_conn)) =
                    room.authorize_signal(&att.room_id, att.role, &att.conn_id)
                {
                    self.send_to_conn(&target_conn, &ServerMessage::SignalAnswer { sdp });
                }
                Ok(())
            }

            ClientMessage::SignalIce {
                candidate,
                sdp_mid,
                sdp_m_line_index,
            } => {
                if candidate.len() > MAX_ICE_BYTES
                    || sdp_mid.as_ref().is_some_and(|m| m.len() > 64)
                {
                    let _ = ws.close(Some(1008), Some("invalid ice"));
                    return Ok(());
                }
                if let Ok((_, target_conn)) =
                    room.authorize_signal(&att.room_id, att.role, &att.conn_id)
                {
                    self.send_to_conn(
                        &target_conn,
                        &ServerMessage::SignalIce {
                            candidate,
                            sdp_mid,
                            sdp_m_line_index,
                        },
                    );
                }
                Ok(())
            }

            ClientMessage::RelayRequest => {
                if room.phase != RoomPhase::Paired {
                    self.send_ws(
                        ws,
                        &ServerMessage::Error {
                            code: "not_paired".to_string(),
                            message: "pair not authorized".to_string(),
                        },
                    );
                    return Ok(());
                }
                if room.route == RouteMode::Relay && room.relay_grant_id.is_some() {
                    self.broadcast_pair(
                        &room,
                        &ServerMessage::RouteChange {
                            route: RouteMode::Relay,
                            route_gen: room.route_gen,
                        },
                    );
                    return Ok(());
                }
                match self.enqueue_relay_slot(&room.room_id).await {
                    Ok(QueueEnqueueResponse::Granted { grant_id, .. }) => {
                        if let Ok(route_gen) = room.activate_relay(grant_id, now) {
                            self.reset_pose_sequences();
                            self.save_room(&room).await?;
                            self.broadcast_pair(
                                &room,
                                &ServerMessage::RouteChange {
                                    route: RouteMode::Relay,
                                    route_gen,
                                },
                            );
                        }
                    }
                    Ok(QueueEnqueueResponse::Queued { position }) => {
                        room.relay_queued = true;
                        room.last_activity_ms = now;
                        self.save_room(&room).await?;
                        self.broadcast_pair(&room, &ServerMessage::RelayQueued { position });
                    }
                    Ok(QueueEnqueueResponse::Full) => {
                        self.broadcast_pair(&room, &ServerMessage::RelayFull);
                    }
                    Err(_) => {
                        self.broadcast_pair(
                            &room,
                            &ServerMessage::Error {
                                code: "relay_unavailable".to_string(),
                                message: "relay queue unavailable".to_string(),
                            },
                        );
                    }
                }
                Ok(())
            }

            ClientMessage::RelayLeave => {
                if room.phase != RoomPhase::Paired {
                    return Ok(());
                }
                let had_relay = room.relay_grant_id.take().is_some() || room.relay_queued;
                room.relay_queued = false;
                if room.route == RouteMode::Relay {
                    room.route = RouteMode::None;
                }
                room.last_activity_ms = now;
                self.save_room(&room).await?;
                if had_relay {
                    let _ = self.release_relay_slot(&room.room_id).await;
                }
                if room.route == RouteMode::None {
                    let (_, controller_conn, _) = room.end_session(now);
                    self.save_room(&room).await?;
                    self.broadcast_pair(
                        &room,
                        &ServerMessage::SessionEnded {
                            reason: "left_queue".to_string(),
                        },
                    );
                    if let Some(cc) = controller_conn.as_deref() {
                        self.close_conn(cc, 1000, "left queue");
                    }
                }
                Ok(())
            }

            ClientMessage::DirectReady => {
                if let Ok((route_gen, had_relay)) = room.activate_direct(now) {
                    self.save_room(&room).await?;
                    if had_relay {
                        let _ = self.release_relay_slot(&room.room_id).await;
                    }
                    self.broadcast_pair(
                        &room,
                        &ServerMessage::RouteChange {
                            route: RouteMode::Direct,
                            route_gen,
                        },
                    );
                }
                Ok(())
            }

            ClientMessage::RouteAck { route_gen: _ } => Ok(()),

            ClientMessage::Disconnect => {
                let (host_conn, controller_conn, had_relay) = room.end_session(now);
                self.save_room(&room).await?;
                self.reschedule_alarm(&room, now).await?;
                if had_relay {
                    let _ = self.release_relay_slot(&room.room_id).await;
                }
                let ended = ServerMessage::SessionEnded {
                    reason: "peer_disconnected".to_string(),
                };
                if let Some(hc) = host_conn.as_deref() {
                    if hc != att.conn_id {
                        self.send_to_conn(hc, &ended);
                    }
                }
                if let Some(cc) = controller_conn.as_deref() {
                    if cc != att.conn_id {
                        self.send_to_conn(cc, &ended);
                        self.close_conn(cc, 1000, "session ended");
                    }
                }
                if att.role == PeerRole::Controller {
                    let _ = ws.close(Some(1000), Some("disconnected"));
                }
                Ok(())
            }
        }
    }

    async fn handle_initial_auth(
        &self,
        ws: &WebSocket,
        att: &WsAttachment,
        msg: ClientMessage,
        room: &mut RoomState,
        now: u64,
    ) -> Result<()> {
        let auth_ttl_ms = env_u64(&self.env, "WS_AUTH_TTL_MS", DEFAULT_WS_AUTH_TTL_MS);
        if now > att.connected_at_ms.saturating_add(auth_ttl_ms) {
            self.send_ws(
                ws,
                &ServerMessage::Error {
                    code: "auth_timeout".to_string(),
                    message: "authentication timeout".to_string(),
                },
            );
            let _ = ws.close(Some(4001), Some("auth timeout"));
            return Ok(());
        }

        match msg {
            ClientMessage::AuthHost { host_secret } => {
                match room.authenticate_host(att.conn_id.clone(), &host_secret, now) {
                    Ok(prev_conn) => {
                        let new_att = WsAttachment {
                            room_id: att.room_id.clone(),
                            conn_id: att.conn_id.clone(),
                            role: PeerRole::Host,
                            authenticated: true,
                            connected_at_ms: att.connected_at_ms,
                        };
                        if self.write_attachment(ws, &new_att).is_err() {
                            let _ = ws.close(Some(1011), Some("attachment error"));
                            return Ok(());
                        }
                        self.save_room(room).await?;
                        self.reschedule_alarm(room, now).await?;
                        if let Some(prev) = prev_conn {
                            if prev != att.conn_id {
                                self.close_conn(&prev, 4009, "superseded");
                            }
                        }
                        self.send_ws(
                            ws,
                            &ServerMessage::HostReady {
                                invite_expires_in_ms: room.invite_remaining_ms(now),
                                paired: room.phase == RoomPhase::Paired,
                                route: room.route,
                                route_gen: room.route_gen,
                            },
                        );
                        if room.phase == RoomPhase::PendingConfirmation {
                            if let Some(code) = room.pair_code.clone() {
                                self.send_ws(ws, &ServerMessage::PairRequest { code });
                            }
                        }
                    }
                    Err(_) => {
                        self.send_ws(
                            ws,
                            &ServerMessage::Error {
                                code: "unauthorized".to_string(),
                                message: "invalid host secret".to_string(),
                            },
                        );
                        let _ = ws.close(Some(4003), Some("unauthorized"));
                    }
                }
            }

            ClientMessage::AuthController { invite_secret } => {
                let confirm_ttl_ms =
                    env_u64(&self.env, "PAIR_CONFIRM_TTL_MS", DEFAULT_CONFIRM_TTL_MS);
                let pair_code = generate_pair_code()?;
                let controller_secret = generate_token(24)?;

                match room.authenticate_controller(
                    att.conn_id.clone(),
                    &invite_secret,
                    pair_code.clone(),
                    controller_secret.clone(),
                    now,
                    confirm_ttl_ms,
                ) {
                    Ok(()) => {
                        let new_att = WsAttachment {
                            room_id: att.room_id.clone(),
                            conn_id: att.conn_id.clone(),
                            role: PeerRole::Controller,
                            authenticated: true,
                            connected_at_ms: att.connected_at_ms,
                        };
                        if self.write_attachment(ws, &new_att).is_err() {
                            let _ = ws.close(Some(1011), Some("attachment error"));
                            return Ok(());
                        }
                        self.save_room(room).await?;
                        self.reschedule_alarm(room, now).await?;

                        self.send_ws(
                            ws,
                            &ServerMessage::PairPending {
                                code: pair_code.clone(),
                                controller_secret,
                            },
                        );
                        if let Some(host_conn) = room.active_host_conn.as_deref() {
                            self.send_to_conn(
                                host_conn,
                                &ServerMessage::PairRequest { code: pair_code },
                            );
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
                        self.send_ws(
                            ws,
                            &ServerMessage::Error {
                                code: code.to_string(),
                                message: message.to_string(),
                            },
                        );
                        let _ = ws.close(Some(4003), Some(code));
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
                        let new_att = WsAttachment {
                            room_id: att.room_id.clone(),
                            conn_id: att.conn_id.clone(),
                            role: PeerRole::Controller,
                            authenticated: true,
                            connected_at_ms: att.connected_at_ms,
                        };
                        if self.write_attachment(ws, &new_att).is_err() {
                            let _ = ws.close(Some(1011), Some("attachment error"));
                            return Ok(());
                        }
                        self.save_room(room).await?;
                        self.reschedule_alarm(room, now).await?;
                        if let Some(prev) = prev_conn {
                            if prev != att.conn_id {
                                self.close_conn(&prev, 4009, "superseded");
                            }
                        }
                        self.send_ws(
                            ws,
                            &ServerMessage::RouteChange {
                                route: room.route,
                                route_gen: room.route_gen,
                            },
                        );
                    }
                    Err(_) => {
                        self.send_ws(
                            ws,
                            &ServerMessage::Error {
                                code: "unauthorized".to_string(),
                                message: "session no longer active".to_string(),
                            },
                        );
                        let _ = ws.close(Some(4003), Some("unauthorized"));
                    }
                }
            }

            _ => {
                let _ = ws.close(Some(1008), Some("must authenticate first"));
            }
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
        match att.role {
            PeerRole::Host => {
                if room.active_host_conn.as_deref() != Some(att.conn_id.as_str()) {
                    return Ok(());
                }
                room.active_host_conn = None;

                if room.phase == RoomPhase::PendingConfirmation {
                    let (_, controller_conn, had_relay) = room.end_session(now);
                    self.save_room(&room).await?;
                    if had_relay {
                        let _ = self.release_relay_slot(&room.room_id).await;
                    }
                    if let Some(cc) = controller_conn.as_deref() {
                        self.send_to_conn(
                            cc,
                            &ServerMessage::SessionEnded {
                                reason: "host_disconnected".to_string(),
                            },
                        );
                        self.close_conn(cc, 1000, "host disconnected");
                    }
                } else if room.phase == RoomPhase::Paired
                    && (code == 1000 || room.route == RouteMode::Relay || room.relay_queued)
                {
                    let (_, controller_conn, had_relay) = room.end_session(now);
                    self.save_room(&room).await?;
                    if had_relay {
                        let _ = self.release_relay_slot(&room.room_id).await;
                    }
                    if let Some(cc) = controller_conn.as_deref() {
                        self.send_to_conn(
                            cc,
                            &ServerMessage::SessionEnded {
                                reason: "host_disconnected".to_string(),
                            },
                        );
                        self.close_conn(cc, 1000, "host disconnected");
                    }
                } else {
                    // Direct WebRTC session stays alive if only signaling socket drops unexpectedly.
                    room.last_activity_ms = now;
                    self.save_room(&room).await?;
                }
                self.reschedule_alarm(&room, now).await?;
            }

            PeerRole::Controller => {
                if room.active_controller_conn.as_deref() != Some(att.conn_id.as_str()) {
                    return Ok(());
                }
                room.active_controller_conn = None;

                if room.phase == RoomPhase::PendingConfirmation {
                    let host_conn = room.active_host_conn.clone();
                    let (_, _, had_relay) = room.end_session(now);
                    self.save_room(&room).await?;
                    if had_relay {
                        let _ = self.release_relay_slot(&room.room_id).await;
                    }
                    if let Some(hc) = host_conn.as_deref() {
                        self.send_to_conn(
                            hc,
                            &ServerMessage::PairRejected {
                                reason: "disconnected".to_string(),
                            },
                        );
                    }
                } else if room.phase == RoomPhase::Paired
                    && (code == 1000 || room.relay_queued)
                {
                    let (host_conn, _, had_relay) = room.end_session(now);
                    self.save_room(&room).await?;
                    if had_relay {
                        let _ = self.release_relay_slot(&room.room_id).await;
                    }
                    if let Some(hc) = host_conn.as_deref() {
                        self.send_to_conn(
                            hc,
                            &ServerMessage::SessionEnded {
                                reason: "controller_disconnected".to_string(),
                            },
                        );
                    }
                } else {
                    // Preserve paired state briefly for transient signaling/relay reconnection.
                    room.last_activity_ms = now;
                    self.save_room(&room).await?;
                }
                self.reschedule_alarm(&room, now).await?;
            }

            PeerRole::Pending => {}
        }

        Ok(())
    }

    async fn handle_queue_notice(&self, notice: RoomInternalNotice) -> Result<bool> {
        let Some(mut room) = self.load_room().await? else {
            return Ok(false);
        };
        let now = now_ms();

        match notice {
            RoomInternalNotice::RelayGranted { grant_id, .. } => {
                let host_online = room
                    .active_host_conn
                    .as_deref()
                    .is_some_and(|id| self.is_conn_open(id));
                let ctrl_online = room
                    .active_controller_conn
                    .as_deref()
                    .is_some_and(|id| self.is_conn_open(id));
                if room.phase != RoomPhase::Paired || !room.relay_queued || !host_online || !ctrl_online
                {
                    room.relay_queued = false;
                    self.save_room(&room).await?;
                    return Ok(false);
                }

                let Ok(route_gen) = room.activate_relay(grant_id, now) else {
                    return Ok(false);
                };
                self.reset_pose_sequences();
                self.save_room(&room).await?;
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

            RoomInternalNotice::RelayTurnEnded { grant_id } => {
                if room.relay_grant_id.as_deref() != Some(grant_id.as_str()) {
                    return Ok(false);
                }
                room.relay_grant_id = None;
                room.route = RouteMode::None;
                room.route_gen = room.route_gen.wrapping_add(1).max(1);
                room.last_activity_ms = now;
                self.save_room(&room).await?;
                self.broadcast_pair(&room, &ServerMessage::RelayTurnEnded);
                Ok(true)
            }
        }
    }

    async fn enqueue_relay_slot(&self, room_id: &str) -> Result<QueueEnqueueResponse> {
        let ns = self.env.durable_object("RELAY_QUEUE")?;
        let stub = ns.id_from_name("global")?.get_stub()?;
        let mut resp = post_json_to_stub(
            &stub,
            INTERNAL_QUEUE_URL_ENQUEUE,
            &QueueRoomRequest {
                room_id: room_id.to_string(),
            },
        )
        .await?;
        resp.json().await
    }

    async fn release_relay_slot(&self, room_id: &str) -> Result<()> {
        let ns = self.env.durable_object("RELAY_QUEUE")?;
        let stub = ns.id_from_name("global")?.get_stub()?;
        let _ = post_json_to_stub(
            &stub,
            INTERNAL_QUEUE_URL_RELEASE,
            &QueueRoomRequest {
                room_id: room_id.to_string(),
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
            Some(json) => serde_json::from_str::<RoomState>(&json).ok(),
            None => None,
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
        let auth_ttl_ms = env_u64(&self.env, "WS_AUTH_TTL_MS", DEFAULT_WS_AUTH_TTL_MS);
        let mut pending_deadlines = Vec::new();
        for ws in self.state.get_websockets() {
            if let Some(att) = self.read_attachment(&ws) {
                if !att.authenticated {
                    pending_deadlines.push(att.connected_at_ms.saturating_add(auth_ttl_ms));
                }
            }
        }
        if let Some(target_ms) = room.next_alarm_ms(&pending_deadlines) {
            let delay_ms = target_ms.saturating_sub(now).max(100);
            self.state
                .storage()
                .set_alarm(Duration::from_millis(delay_ms))
                .await?;
        }
        Ok(())
    }

    fn read_attachment(&self, ws: &WebSocket) -> Option<WsAttachment> {
        let raw: Option<String> = ws.deserialize_attachment().ok().flatten();
        raw.and_then(|s| serde_json::from_str::<WsAttachment>(&s).ok())
    }

    fn write_attachment(&self, ws: &WebSocket, att: &WsAttachment) -> Result<()> {
        let json = serde_json::to_string(att)
            .map_err(|_| worker::Error::RustError("serialize attachment failed".to_string()))?;
        ws.serialize_attachment(json)
    }

    fn send_ws(&self, ws: &WebSocket, msg: &ServerMessage) {
        if let Ok(text) = serde_json::to_string(msg) {
            let _ = ws.send_with_str(text);
        }
    }

    fn send_to_conn(&self, conn_id: &str, msg: &ServerMessage) {
        let Ok(text) = serde_json::to_string(msg) else {
            return;
        };
        for ws in self.state.get_websockets() {
            if let Some(att) = self.read_attachment(&ws) {
                if att.conn_id == conn_id {
                    let _ = ws.send_with_str(text);
                    return;
                }
            }
        }
    }

    fn is_conn_open(&self, conn_id: &str) -> bool {
        self.state
            .get_websockets()
            .into_iter()
            .any(|ws| self.read_attachment(&ws).is_some_and(|a| a.conn_id == conn_id))
    }

    fn close_conn(&self, conn_id: &str, code: u16, reason: &str) {
        for ws in self.state.get_websockets() {
            if let Some(att) = self.read_attachment(&ws) {
                if att.conn_id == conn_id {
                    let _ = ws.close(Some(code), Some(reason));
                    return;
                }
            }
        }
    }

    fn broadcast_pair(&self, room: &RoomState, msg: &ServerMessage) {
        if let Some(hc) = room.active_host_conn.as_deref() {
            self.send_to_conn(hc, msg);
        }
        if let Some(cc) = room.active_controller_conn.as_deref() {
            self.send_to_conn(cc, msg);
        }
    }

    fn new_socket_runtime(&self, now: u64) -> SocketRuntime {
        let pose_hz = env_u64(&self.env, "RELAY_POSE_RATE_HZ", 20) as f64;
        let pose_burst = env_u64(&self.env, "RELAY_POSE_BURST", 15) as f64;
        SocketRuntime {
            control_bucket: TokenBucket::new(15.0, 30.0, 12, now),
            // Allow modest burst tolerance above steady 20 Hz for mobile jitter.
            pose_bucket: TokenBucket::new(pose_hz + 2.0, pose_burst, 60, now),
            last_seq: None,
        }
    }

    fn check_control_rate(&self, conn_id: &str, now: u64) -> RateDecision {
        let mut map = self.runtime_sockets.borrow_mut();
        let entry = map
            .entry(conn_id.to_string())
            .or_insert_with(|| self.new_socket_runtime(now));
        entry.control_bucket.check(now)
    }

    fn check_pose_rate(&self, conn_id: &str, now: u64) -> RateDecision {
        let mut map = self.runtime_sockets.borrow_mut();
        let entry = map
            .entry(conn_id.to_string())
            .or_insert_with(|| self.new_socket_runtime(now));
        entry.pose_bucket.check(now)
    }

    fn reset_pose_sequences(&self) {
        let mut map = self.runtime_sockets.borrow_mut();
        for rt in map.values_mut() {
            rt.last_seq = None;
        }
    }
}

pub fn default_invite_ttl_ms(env: &Env) -> u64 {
    env_u64(env, "INVITE_TTL_MS", DEFAULT_INVITE_TTL_MS)
}
