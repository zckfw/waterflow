use worker::{Env, Method, Request, RequestInit, Response, Result, Url};

use crate::domain::protocol::{
    is_valid_token, CreateRoomResponse, InternalInitRoomRequest, InternalRenewRoomRequest,
    RenewInviteRequest, RenewInviteResponse,
};
use crate::infra::env::{
    check_rate_limit, generate_token, room_config, room_stub, LIMITER_CONNECT, LIMITER_RENEW,
    LIMITER_ROOM_CREATE,
};
use crate::infra::http::{
    client_ip_key, error_json, has_exact_origin, json_response, post_json_to_stub,
    rate_limited_response,
};

const MAX_RENEW_BODY_BYTES: usize = 1_024;
const INTERNAL_ROOM_INIT_URL: &str = "https://waterflow.internal/internal/init";
const INTERNAL_ROOM_RENEW_URL: &str = "https://waterflow.internal/internal/renew";
const INTERNAL_ROOM_WS_URL: &str = "https://waterflow.internal/ws";

// Roteamento estrito de /api/* sem nunca devolver HTML em respostas de API.
pub async fn handle_api(req: Request, env: Env, url: &Url) -> Result<Response> {
    let path = url.path();
    let method = req.method();

    if method == Method::Get && path == "/api/status" {
        return json_response(&serde_json::json!({ "ok": true, "app": "waterflow" }), 200);
    }

    if method == Method::Post && path == "/api/rooms" {
        return create_room(req, env, url).await;
    }

    if method == Method::Post && path.starts_with("/api/rooms/") && path.ends_with("/renew") {
        let room_id = path
            .trim_start_matches("/api/rooms/")
            .trim_end_matches("/renew");
        return renew_invite(req, env, url, room_id).await;
    }

    if method == Method::Get && path == "/api/ws" {
        return upgrade_websocket(req, env, url).await;
    }

    error_json("not_found", "api route not found", 404)
}

async fn create_room(req: Request, env: Env, url: &Url) -> Result<Response> {
    if !has_exact_origin(&req, url) {
        return error_json("forbidden_origin", "origin mismatch", 403);
    }

    let client_ip = client_ip_key(&req);
    if !check_rate_limit(&env, LIMITER_ROOM_CREATE, &client_ip).await? {
        return rate_limited_response(60);
    }

    let room_id = generate_token(16)?;
    let host_secret = generate_token(24)?;
    let invite_secret = generate_token(16)?;
    let ttl_ms = room_config(&env).invite_ttl_ms;

    let stub = room_stub(&env, &room_id)?;
    let init_resp = post_json_to_stub(
        &stub,
        INTERNAL_ROOM_INIT_URL,
        &InternalInitRoomRequest {
            room_id: room_id.clone(),
            host_secret: host_secret.clone(),
            invite_secret: invite_secret.clone(),
            invite_ttl_ms: ttl_ms,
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
            invite_expires_in_ms: ttl_ms,
        },
        201,
    )
}

async fn renew_invite(mut req: Request, env: Env, url: &Url, room_id: &str) -> Result<Response> {
    if !has_exact_origin(&req, url) {
        return error_json("forbidden_origin", "origin mismatch", 403);
    }
    if !is_valid_token(room_id) {
        return error_json("invalid_room", "invalid room id", 400);
    }

    if !check_rate_limit(&env, LIMITER_RENEW, room_id).await? {
        return rate_limited_response(60);
    }

    let raw_body = match req.text().await {
        Ok(text) if text.len() <= MAX_RENEW_BODY_BYTES => text,
        Ok(_) => return error_json("payload_too_large", "body too large", 413),
        Err(_) => return error_json("invalid_request", "invalid body", 400),
    };
    let body: RenewInviteRequest = match serde_json::from_str(&raw_body) {
        Ok(b) => b,
        Err(_) => return error_json("invalid_request", "invalid body", 400),
    };
    if !is_valid_token(&body.host_secret) {
        return error_json("unauthorized", "invalid credentials", 403);
    }

    let new_invite_secret = generate_token(16)?;
    let ttl_ms = room_config(&env).invite_ttl_ms;

    let stub = room_stub(&env, room_id)?;
    let resp = post_json_to_stub(
        &stub,
        INTERNAL_ROOM_RENEW_URL,
        &InternalRenewRoomRequest {
            host_secret: body.host_secret,
            new_invite_secret: new_invite_secret.clone(),
            invite_ttl_ms: ttl_ms,
        },
    )
    .await?;

    match resp.status_code() {
        200 => json_response(
            &RenewInviteResponse {
                invite_secret: new_invite_secret,
                invite_expires_in_ms: ttl_ms,
            },
            200,
        ),
        403 => error_json("unauthorized", "invalid credentials", 403),
        410 => error_json("room_expired", "room expired", 410),
        _ => error_json("service_unavailable", "cannot renew invite", 503),
    }
}

async fn upgrade_websocket(req: Request, env: Env, url: &Url) -> Result<Response> {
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
    if !check_rate_limit(&env, LIMITER_CONNECT, &client_ip).await? {
        return rate_limited_response(60);
    }

    let stub = room_stub(&env, &room_id)?;
    let mut init = RequestInit::new();
    init.with_method(Method::Get)
        .with_headers(req.headers().clone());
    let forward = Request::new_with_init(INTERNAL_ROOM_WS_URL, &init)?;
    stub.fetch_with_request(forward).await
}
