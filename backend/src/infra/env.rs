use crate::domain::protocol::{base64url_encode, format_pair_code};
use worker::wasm_bindgen::{JsCast, JsValue};
use worker::{js_sys, Date, Env, Result};

use crate::domain::room::DEFAULT_INVITE_TTL_MS;

pub fn now_ms() -> u64 {
    Date::now().as_millis()
}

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
    let mut bytes = [0u8; 4];
    fill_random_bytes(&mut bytes)?;
    Ok(format_pair_code(&bytes))
}

pub fn var_u64(env: &Env, name: &str, default_val: u64) -> u64 {
    env.var(name)
        .ok()
        .and_then(|v| v.to_string().parse::<u64>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(default_val)
}

pub fn var_usize(env: &Env, name: &str, default_val: usize) -> usize {
    env.var(name)
        .ok()
        .and_then(|v| v.to_string().parse::<usize>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(default_val)
}

pub fn invite_ttl_ms(env: &Env) -> u64 {
    var_u64(env, "INVITE_TTL_MS", DEFAULT_INVITE_TTL_MS)
}

pub async fn check_rate_limit(env: &Env, binding: &str, key: &str) -> Result<bool> {
    let limiter = env.rate_limiter(binding)?;
    let outcome = limiter.limit(key.to_string()).await?;
    Ok(outcome.success)
}
