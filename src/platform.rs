use serde::Serialize;
use worker::wasm_bindgen::{JsCast, JsValue};
use worker::{js_sys, Date, Env, Headers, Method, Request, RequestInit, Response, Result, Stub};

use crate::protocol::{base64url_encode, format_pair_code};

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

pub fn env_u64(env: &Env, name: &str, default_val: u64) -> u64 {
    env.var(name)
        .ok()
        .and_then(|v| v.to_string().parse::<u64>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(default_val)
}

pub fn env_usize(env: &Env, name: &str, default_val: usize) -> usize {
    env.var(name)
        .ok()
        .and_then(|v| v.to_string().parse::<usize>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(default_val)
}

pub fn apply_api_headers(resp: Response) -> Result<Response> {
    let headers = Headers::new();
    for (k, v) in resp.headers().entries() {
        headers.set(&k, &v)?;
    }
    headers.set("Cache-Control", "no-store")?;
    headers.set("X-Content-Type-Options", "nosniff")?;
    headers.set("Referrer-Policy", "no-referrer")?;
    headers.set(
        "Content-Security-Policy",
        "default-src 'none'; frame-ancestors 'none'",
    )?;
    Ok(resp.with_headers(headers))
}

pub fn json_response<T: Serialize>(value: &T, status: u16) -> Result<Response> {
    let resp = Response::from_json(value)?.with_status(status);
    apply_api_headers(resp)
}

pub fn error_json(code: &str, message: &str, status: u16) -> Result<Response> {
    json_response(
        &serde_json::json!({
            "error": code,
            "message": message
        }),
        status,
    )
}

pub fn rate_limited_response(retry_after_secs: u64) -> Result<Response> {
    let resp = error_json("rate_limited", "too many requests", 429)?;
    let headers = Headers::new();
    for (k, v) in resp.headers().entries() {
        headers.set(&k, &v)?;
    }
    headers.set("Retry-After", &retry_after_secs.to_string())?;
    Ok(resp.with_headers(headers))
}

pub async fn post_json_to_stub<T: Serialize>(
    stub: &Stub,
    url: &str,
    body: &T,
) -> Result<Response> {
    let payload = serde_json::to_string(body)
        .map_err(|_| worker::Error::RustError("serialize internal payload failed".to_string()))?;
    let headers = Headers::new();
    headers.set("Content-Type", "application/json")?;
    let mut init = RequestInit::new();
    init.with_method(Method::Post)
        .with_headers(headers)
        .with_body(Some(JsValue::from_str(&payload)));
    let req = Request::new_with_init(url, &init)?;
    stub.fetch_with_request(req).await
}
