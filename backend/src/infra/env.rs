use worker::wasm_bindgen::{JsCast, JsValue};
use worker::{js_sys, Date, Env, Result, Stub};

use crate::domain::protocol::{base64url_encode, format_pair_code};
use crate::domain::queue::{
    QueueConfig, DEFAULT_MAX_ACTIVE_RELAYS, DEFAULT_MAX_GRANT_TTL_MS, DEFAULT_MAX_WAITING_ROOMS,
    DEFAULT_RELAY_TURN_LIMIT_MS, DEFAULT_RELAY_TURN_WARN_MS,
};
use crate::domain::room::{
    DEFAULT_CONFIRM_TTL_MS, DEFAULT_INVITE_TTL_MS, DEFAULT_WS_AUTH_TTL_MS,
};

const ROOMS_BINDING: &str = "ROOMS";
const RELAY_QUEUE_BINDING: &str = "RELAY_QUEUE";
const RELAY_QUEUE_SINGLETON: &str = "global";

pub const LIMITER_ROOM_CREATE: &str = "ROOM_CREATE_LIMITER";
pub const LIMITER_CONNECT: &str = "CONNECT_LIMITER";
pub const LIMITER_RENEW: &str = "RENEW_LIMITER";

#[derive(Debug, Clone, Copy)]
pub struct RoomConfig {
    pub invite_ttl_ms: u64,
    pub confirm_ttl_ms: u64,
    pub ws_auth_ttl_ms: u64,
    pub pose_rate_hz: f64,
    pub pose_burst: f64,
}

pub fn now_ms() -> u64 {
    Date::now().as_millis()
}

pub fn room_config(env: &Env) -> RoomConfig {
    RoomConfig {
        invite_ttl_ms: var_u64(env, "INVITE_TTL_MS", DEFAULT_INVITE_TTL_MS),
        confirm_ttl_ms: var_u64(env, "PAIR_CONFIRM_TTL_MS", DEFAULT_CONFIRM_TTL_MS),
        ws_auth_ttl_ms: var_u64(env, "WS_AUTH_TTL_MS", DEFAULT_WS_AUTH_TTL_MS),
        pose_rate_hz: var_u64(env, "RELAY_POSE_RATE_HZ", 20) as f64,
        pose_burst: var_u64(env, "RELAY_POSE_BURST", 15) as f64,
    }
}

pub fn queue_config(env: &Env) -> QueueConfig {
    QueueConfig {
        max_active: var_usize(env, "MAX_ACTIVE_RELAYS", DEFAULT_MAX_ACTIVE_RELAYS),
        max_waiting: var_usize(env, "MAX_WAITING_ROOMS", DEFAULT_MAX_WAITING_ROOMS),
        turn_limit_ms: var_u64(env, "RELAY_TURN_LIMIT_MS", DEFAULT_RELAY_TURN_LIMIT_MS),
        turn_warn_lead_ms: var_u64(env, "RELAY_TURN_WARN_MS", DEFAULT_RELAY_TURN_WARN_MS),
        max_grant_ttl_ms: DEFAULT_MAX_GRANT_TTL_MS,
    }
}

pub fn room_stub(env: &Env, room_id: &str) -> Result<Stub> {
    env.durable_object(ROOMS_BINDING)?
        .id_from_name(room_id)?
        .get_stub()
}

pub fn relay_queue_stub(env: &Env) -> Result<Stub> {
    env.durable_object(RELAY_QUEUE_BINDING)?
        .id_from_name(RELAY_QUEUE_SINGLETON)?
        .get_stub()
}

// Usa o gerador criptográfico nativo da plataforma (Web Crypto) sem unwrap/expect.
pub fn fill_random_bytes(dest: &mut [u8]) -> Result<()> {
    let global = js_sys::global();
    let crypto = js_sys::Reflect::get(&global, &JsValue::from_str("crypto"))
        .map_err(|_| worker::Error::RustError("platform crypto unavailable".to_string()))?;
    let get_random_values = js_sys::Reflect::get(&crypto, &JsValue::from_str("getRandomValues"))
        .map_err(|_| worker::Error::RustError("getRandomValues unavailable".to_string()))?;
    let func: js_sys::Function = get_random_values
        .dyn_into()
        .map_err(|_| worker::Error::RustError("getRandomValues not callable".to_string()))?;
    let buf = js_sys::Uint8Array::new_with_length(dest.len() as u32);
    func.call1(&crypto, &buf)
        .map_err(|_| worker::Error::RustError("getRandomValues call failed".to_string()))?;
    buf.copy_to(dest);
    Ok(())
}

pub fn generate_token(num_bytes: usize) -> Result<String> {
    let mut bytes = vec![0u8; num_bytes];
    fill_random_bytes(&mut bytes)?;
    Ok(base64url_encode(&bytes))
}

pub fn generate_pair_code() -> Result<String> {
    // Rejeição acima do maior múltiplo de 1_000_000 em u32 elimina viés de módulo.
    const UNIFORM_LIMIT: u32 = 4_294_000_000;
    let mut bytes = [0u8; 4];
    loop {
        fill_random_bytes(&mut bytes)?;
        if u32::from_le_bytes(bytes) < UNIFORM_LIMIT {
            return Ok(format_pair_code(&bytes));
        }
    }
}

pub async fn check_rate_limit(env: &Env, binding: &str, key: &str) -> Result<bool> {
    let limiter = env.rate_limiter(binding)?;
    let outcome = limiter.limit(key.to_string()).await?;
    Ok(outcome.success)
}

fn var_u64(env: &Env, name: &str, default_val: u64) -> u64 {
    env.var(name)
        .ok()
        .and_then(|v| v.to_string().parse::<u64>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(default_val)
}

fn var_usize(env: &Env, name: &str, default_val: usize) -> usize {
    env.var(name)
        .ok()
        .and_then(|v| v.to_string().parse::<usize>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(default_val)
}
