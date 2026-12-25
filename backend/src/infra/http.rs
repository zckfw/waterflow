use serde::Serialize;
use worker::wasm_bindgen::JsValue;
use worker::{Headers, Method, Request, RequestInit, Response, Result, Stub, Url};

pub fn apply_api_headers(resp: Response) -> Result<Response> {
    let headers = Headers::new();
    for (k, v) in resp.headers().entries() {
        headers.set(&k, &v)?;
    }
    // Respostas de sessão nunca devem ser armazenadas em cache ou embutidas em frames.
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

pub fn has_exact_origin(req: &Request, url: &Url) -> bool {
    let Some(origin) = req.headers().get("Origin").ok().flatten() else {
        return false;
    };
    if origin == url.origin().ascii_serialization() {
        return true;
    }
    // Permite túnel temporário HTTPS -> wrangler dev HTTP local sem relaxar a origem em produção.
    if url.scheme() == "http" {
        if let Some(host) = url.host_str() {
            if host.ends_with(".trycloudflare.com") && origin == format!("https://{host}") {
                return true;
            }
        }
    }
    false
}

pub fn client_ip_key(req: &Request) -> String {
    req.headers()
        .get("CF-Connecting-IP")
        .ok()
        .flatten()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "local".to_string())
}
