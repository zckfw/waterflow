pub mod platform;
pub mod protocol;
pub mod queue_do;
pub mod queue_logic;
pub mod room_do;
pub mod room_logic;

pub use crate::queue_do::RelayQueueObject;
pub use crate::room_do::RoomObject;

use worker::{event, Context, Env, Method, Request, Response, Result};

use crate::platform::{
    error_json, generate_token, json_response, post_json_to_stub, rate_limited_response,
};
use crate::protocol::{
    is_valid_token, CreateRoomResponse, InternalInitRoomRequest, InternalRenewRoomRequest,
    RenewInviteRequest, RenewInviteResponse,
};
use crate::room_do::default_invite_ttl_ms;

const INTERNAL_ROOM_INIT_URL: &str = "https://waterflow.internal/internal/init";
const INTERNAL_ROOM_RENEW_URL: &str = "https://waterflow.internal/internal/renew";
const INTERNAL_ROOM_WS_URL: &str = "https://waterflow.internal/ws";

#[event(fetch)]
async fn fetch(req: Request, env: Env, _ctx: Context) -> Result<Response> {
    let url = req.url()?;
    let path = url.path();

    if path == "/api" || path.starts_with("/api/") {
        return handle_api(req, env, &url).await;
    }

    env.assets("ASSETS")?.fetch_request(req).await
}

async fn handle_api(req: Request, env: Env, url: &worker::Url) -> Result<Response> {
    let path = url.path();
    let method = req.method();

    if method == Method::Get && path == "/api/status" {
        return json_response(&serde_json::json!({ "ok": true, "app": "waterflow" }), 200);
    }

    if method == Method::Post && path == "/api/rooms" {
        return handle_create_room(req, env, url).await;
    }

    if method == Method::Post && path.starts_with("/api/rooms/") && path.ends_with("/renew") {
        let room_id = path
            .trim_start_matches("/api/rooms/")
            .trim_end_matches("/renew");
        return handle_renew_invite(req, env, url, room_id).await;
    }

    if method == Method::Get && path == "/api/ws" {
        return handle_ws_route(req, env, url).await;
    }

    error_json("not_found", "api route not found", 404)
}

async fn handle_create_room(req: Request, env: Env, url: &worker::Url) -> Result<Response> {
    if !has_exact_origin(&req, url) {
        return error_json("forbidden_origin", "origin mismatch", 403);
    }

    let client_ip = client_ip_key(&req);
    if !check_rate_limit(&env, "ROOM_CREATE_LIMITER", &client_ip).await? {
        return rate_limited_response(60);
    }

    let room_id = generate_token(16)?;
    let host_secret = generate_token(24)?;
    let invite_secret = generate_token(16)?;
    let invite_ttl_ms = default_invite_ttl_ms(&env);

    let ns = env.durable_object("ROOMS")?;
    let stub = ns.id_from_name(&room_id)?.get_stub()?;
    let init_resp = post_json_to_stub(
        &stub,
        INTERNAL_ROOM_INIT_URL,
        &InternalInitRoomRequest {
            room_id: room_id.clone(),
            host_secret: host_secret.clone(),
            invite_secret: invite_secret.clone(),
            invite_ttl_ms,
        },
    )
    .await?;

    if init_resp.status_code() >= 400 {
        return error_json("service_unavailable", "failed to initialize room", 503);
    }

    json_response(
        &CreateRoomResponse {
            room_id,
            host_secret,
            invite_secret,
            invite_expires_in_ms: invite_ttl_ms,
        },
        201,
    )
}

async fn handle_renew_invite(
    mut req: Request,
    env: Env,
    url: &worker::Url,
    room_id: &str,
) -> Result<Response> {
    if !has_exact_origin(&req, url) {
        return error_json("forbidden_origin", "origin mismatch", 403);
    }
    if !is_valid_token(room_id) {
        return error_json("invalid_room", "invalid room id", 400);
    }

    if !check_rate_limit(&env, "RENEW_LIMITER", room_id).await? {
        return rate_limited_response(60);
    }

    let body: RenewInviteRequest = match req.json().await {
        Ok(b) => b,
        Err(_) => return error_json("invalid_request", "invalid body", 400),
    };
    if !is_valid_token(&body.host_secret) {
        return error_json("unauthorized", "invalid credentials", 403);
    }

    let new_invite_secret = generate_token(16)?;
    let invite_ttl_ms = default_invite_ttl_ms(&env);

    let ns = env.durable_object("ROOMS")?;
    let stub = ns.id_from_name(room_id)?.get_stub()?;
    let resp = post_json_to_stub(
        &stub,
        INTERNAL_ROOM_RENEW_URL,
        &InternalRenewRoomRequest {
            host_secret: body.host_secret,
            new_invite_secret: new_invite_secret.clone(),
            invite_ttl_ms,
        },
    )
    .await?;

    match resp.status_code() {
        200 => json_response(
            &RenewInviteResponse {
                invite_secret: new_invite_secret,
                invite_expires_in_ms: invite_ttl_ms,
            },
            200,
        ),
        403 => error_json("unauthorized", "invalid credentials", 403),
        410 => error_json("room_expired", "room expired", 410),
        _ => error_json("service_unavailable", "cannot renew invite", 503),
    }
}

async fn handle_ws_route(req: Request, env: Env, url: &worker::Url) -> Result<Response> {
    if !has_exact_origin(&req, url) {
        return error_json("forbidden_origin", "origin mismatch", 403);
    }

    let upgrade = req
        .headers()
        .get("Upgrade")
        .ok()
        .flatten()
        .unwrap_or_default();
    if !upgrade.eq_ignore_ascii_case("websocket") {
        return error_json("upgrade_required", "websocket upgrade required", 426);
    }

    let room_id = url
        .query_pairs()
        .find(|(k, _)| k == "room")
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default();
    if !is_valid_token(&room_id) {
        return error_json("invalid_room", "invalid room id", 400);
    }

    let client_ip = client_ip_key(&req);
    if !check_rate_limit(&env, "CONNECT_LIMITER", &client_ip).await? {
        return rate_limited_response(60);
    }

    let ns = env.durable_object("ROOMS")?;
    let stub = ns.id_from_name(&room_id)?.get_stub()?;
    let mut init = worker::RequestInit::new();
    init.with_method(Method::Get)
        .with_headers(req.headers().clone());
    let forward = Request::new_with_init(INTERNAL_ROOM_WS_URL, &init)?;
    stub.fetch_with_request(forward).await
}

fn has_exact_origin(req: &Request, url: &worker::Url) -> bool {
    let Some(origin) = req.headers().get("Origin").ok().flatten() else {
        return false;
    };
    let expected = url.origin().ascii_serialization();
    origin == expected
}

fn client_ip_key(req: &Request) -> String {
    req.headers()
        .get("CF-Connecting-IP")
        .ok()
        .flatten()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "local".to_string())
}

async fn check_rate_limit(env: &Env, binding: &str, key: &str) -> Result<bool> {
    let limiter = env.rate_limiter(binding)?;
    let outcome = limiter.limit(key.to_string()).await?;
    Ok(outcome.success)
}

#[cfg(test)]
mod tests {
    use crate::protocol::{PosePacket, PACKET_TYPE_POSE, PROTOCOL_VERSION};
    use crate::queue_logic::{EnqueueOutcome, QueueConfig, RelayQueueState};
    use crate::room_logic::{PairDecisionResult, PeerRole, RoomError, RoomState};

    #[test]
    fn pareamento_convite_unico_exige_confirmacao_e_bloqueia_reuso() {
        let now = 1_000_000u64;
        let mut room = RoomState::new(
            "room_alpha_1234567890".to_string(),
            "host_secret_1234567890123456".to_string(),
            "invite_secret_1234567890".to_string(),
            now,
            120_000,
        );

        assert!(room
            .authenticate_host("host-1".to_string(), "host_secret_1234567890123456", now)
            .is_ok());

        // First phone consumes the invite and enters pending confirmation.
        assert!(room
            .authenticate_controller(
                "ctrl-1".to_string(),
                "invite_secret_1234567890",
                "123 456".to_string(),
                "ctrl_secret_1234567890123456".to_string(),
                now + 500,
                45_000,
            )
            .is_ok());

        // Before confirmation, NO movement packet is accepted.
        let pose_bytes = PosePacket {
            version: PROTOCOL_VERSION,
            packet_type: PACKET_TYPE_POSE,
            route_gen: 1,
            seq: 1,
            qx: 0.0,
            qy: 0.0,
            qz: 0.0,
            qw: 1.0,
        }
        .encode();
        let mut last_seq = None;
        assert_eq!(
            room.authorize_relay_pose(
                "room_alpha_1234567890",
                PeerRole::Controller,
                "ctrl-1",
                &pose_bytes,
                &mut last_seq,
            ),
            Err(RoomError::NotPaired)
        );

        // Reusing the same invite NEVER authorizes a second phone.
        assert_eq!(
            room.authenticate_controller(
                "ctrl-2".to_string(),
                "invite_secret_1234567890",
                "654 321".to_string(),
                "ctrl_secret_other_1234567890".to_string(),
                now + 600,
                45_000,
            ),
            Err(RoomError::InviteConsumed)
        );

        // Host confirms the single pair; invite still cannot be reused afterward.
        assert_eq!(
            room.decide_pair("host-1", true, now + 1_000),
            Ok(PairDecisionResult::Confirmed { route_gen: 1 })
        );
        assert_eq!(
            room.authenticate_controller(
                "ctrl-3".to_string(),
                "invite_secret_1234567890",
                "999 000".to_string(),
                "ctrl_secret_third_1234567890".to_string(),
                now + 1_500,
                45_000,
            ),
            Err(RoomError::InviteConsumed)
        );
    }

    #[test]
    fn isolamento_pose_da_sala_a_so_vai_para_computador_autorizado_da_sala_a() {
        let now = 2_000_000u64;
        let mut room_a = RoomState::new(
            "room_A_123456789012345".to_string(),
            "host_A_secret_12345678901234".to_string(),
            "invite_A_12345678901234".to_string(),
            now,
            120_000,
        );
        let mut room_b = RoomState::new(
            "room_B_123456789012345".to_string(),
            "host_B_secret_12345678901234".to_string(),
            "invite_B_12345678901234".to_string(),
            now,
            120_000,
        );

        assert!(room_a
            .authenticate_host("host-A".to_string(), "host_A_secret_12345678901234", now)
            .is_ok());
        assert!(room_a
            .authenticate_controller(
                "ctrl-A".to_string(),
                "invite_A_12345678901234",
                "111 222".to_string(),
                "ctrl_A_secret_12345678901234".to_string(),
                now + 100,
                45_000,
            )
            .is_ok());
        assert!(room_a.decide_pair("host-A", true, now + 200).is_ok());
        let route_gen_a = room_a
            .activate_relay("grant-A".to_string(), now + 300)
            .unwrap_or(0);
        assert!(route_gen_a >= 2);

        assert!(room_b
            .authenticate_host("host-B".to_string(), "host_B_secret_12345678901234", now)
            .is_ok());
        assert!(room_b
            .authenticate_controller(
                "ctrl-B".to_string(),
                "invite_B_12345678901234",
                "333 444".to_string(),
                "ctrl_B_secret_12345678901234".to_string(),
                now + 100,
                45_000,
            )
            .is_ok());
        assert!(room_b.decide_pair("host-B", true, now + 200).is_ok());
        assert!(room_b.activate_relay("grant-B".to_string(), now + 300).is_ok());

        let pose_a = PosePacket {
            version: PROTOCOL_VERSION,
            packet_type: PACKET_TYPE_POSE,
            route_gen: route_gen_a,
            seq: 1,
            qx: 0.0,
            qy: 0.70710677,
            qz: 0.0,
            qw: 0.70710677,
        }
        .encode();

        let mut seq_a = None;
        let target = room_a.authorize_relay_pose(
            "room_A_123456789012345",
            PeerRole::Controller,
            "ctrl-A",
            &pose_a,
            &mut seq_a,
        );
        assert!(target.is_ok());
        if let Ok(t) = target {
            assert_eq!(t.room_id, "room_A_123456789012345");
            assert_eq!(t.host_conn_id, "host-A");
        }

        // The same pose from room A must be rejected by room B (even with room B's own room_id or room A's).
        let mut seq_b = None;
        assert_eq!(
            room_b.authorize_relay_pose(
                "room_A_123456789012345",
                PeerRole::Controller,
                "ctrl-A",
                &pose_a,
                &mut seq_b,
            ),
            Err(RoomError::WrongRoom)
        );
        assert_eq!(
            room_b.authorize_relay_pose(
                "room_B_123456789012345",
                PeerRole::Controller,
                "ctrl-A",
                &pose_a,
                &mut seq_b,
            ),
            Err(RoomError::Unauthorized)
        );
    }

    #[test]
    fn fila_liberar_a_promove_b_uma_vez_e_c_fica_em_primeiro() {
        let now = 3_000_000u64;
        let cfg = QueueConfig {
            max_active: 1,
            max_waiting: 20,
            turn_limit_ms: 300_000,
            turn_warn_lead_ms: 30_000,
            max_grant_ttl_ms: 1_800_000,
        };
        let mut queue = RelayQueueState::default();

        assert!(matches!(
            queue.enqueue("room-A".to_string(), now, &cfg),
            EnqueueOutcome::Granted { .. }
        ));
        assert_eq!(
            queue.enqueue("room-B".to_string(), now + 10, &cfg),
            EnqueueOutcome::Queued { position: 1 }
        );
        assert_eq!(
            queue.enqueue("room-C".to_string(), now + 20, &cfg),
            EnqueueOutcome::Queued { position: 2 }
        );

        let first_release = queue.release("room-A", now + 100, &cfg);
        assert!(first_release.released);
        assert_eq!(
            first_release
                .promoted
                .as_ref()
                .map(|p| p.room_id.as_str()),
            Some("room-B")
        );
        assert_eq!(first_release.position_updates.len(), 1);
        assert_eq!(first_release.position_updates[0].room_id, "room-C");
        assert_eq!(first_release.position_updates[0].position, 1);

        assert!(queue.is_active("room-B"));
        assert!(!queue.is_active("room-A"));
        assert_eq!(queue.waiting_position("room-C"), Some(1));

        // Releasing A a second time is a no-op and never re-promotes B or pops C.
        let duplicate_release = queue.release("room-A", now + 150, &cfg);
        assert!(!duplicate_release.released);
        assert!(duplicate_release.promoted.is_none());
        assert!(duplicate_release.position_updates.is_empty());
        assert!(queue.is_active("room-B"));
        assert_eq!(queue.waiting_position("room-C"), Some(1));
    }
}
