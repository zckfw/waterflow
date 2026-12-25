use std::cell::RefCell;
use std::collections::HashMap;

use worker::{Result, State, WebSocket};

use crate::domain::protocol::ServerMessage;
use crate::domain::room::{PeerRole, RateDecision, TokenBucket, WsAttachment};

struct SocketRuntime {
    control_bucket: TokenBucket,
    pose_bucket: TokenBucket,
    last_seq: Option<u32>,
}

// Registro em memória do controle de taxa e sequência por conexão ativa.
#[derive(Default)]
pub struct SocketRateRegistry {
    sockets: RefCell<HashMap<String, SocketRuntime>>,
}

impl SocketRateRegistry {
    pub fn new() -> Self {
        Self {
            sockets: RefCell::new(HashMap::new()),
        }
    }

    pub fn remove(&self, conn_id: &str) {
        self.sockets.borrow_mut().remove(conn_id);
    }

    pub fn clear(&self) {
        self.sockets.borrow_mut().clear();
    }

    pub fn reset_sequences(&self) {
        let mut map = self.sockets.borrow_mut();
        for rt in map.values_mut() {
            rt.last_seq = None;
        }
    }

    pub fn check_control(&self, conn_id: &str, now_ms: u64, pose_hz: f64, pose_burst: f64) -> RateDecision {
        let mut map = self.sockets.borrow_mut();
        let entry = map
            .entry(conn_id.to_string())
            .or_insert_with(|| Self::new_runtime(now_ms, pose_hz, pose_burst));
        entry.control_bucket.check(now_ms)
    }

    pub fn check_pose(&self, conn_id: &str, now_ms: u64, pose_hz: f64, pose_burst: f64) -> RateDecision {
        let mut map = self.sockets.borrow_mut();
        let entry = map
            .entry(conn_id.to_string())
            .or_insert_with(|| Self::new_runtime(now_ms, pose_hz, pose_burst));
        entry.pose_bucket.check(now_ms)
    }

    pub fn with_last_seq<T>(
        &self,
        conn_id: &str,
        now_ms: u64,
        pose_hz: f64,
        pose_burst: f64,
        f: impl FnOnce(&mut Option<u32>) -> T,
    ) -> T {
        let mut map = self.sockets.borrow_mut();
        let entry = map
            .entry(conn_id.to_string())
            .or_insert_with(|| Self::new_runtime(now_ms, pose_hz, pose_burst));
        f(&mut entry.last_seq)
    }

    fn new_runtime(now_ms: u64, pose_hz: f64, pose_burst: f64) -> SocketRuntime {
        SocketRuntime {
            control_bucket: TokenBucket::new(15.0, 30.0, 12, now_ms),
            // Pequena margem acima da taxa nominal de 20 Hz para absorver jitter móvel.
            pose_bucket: TokenBucket::new(pose_hz + 2.0, pose_burst, 60, now_ms),
            last_seq: None,
        }
    }
}

pub fn read_attachment(ws: &WebSocket) -> Option<WsAttachment> {
    let raw: Option<String> = ws.deserialize_attachment().ok().flatten();
    raw.and_then(|json| serde_json::from_str::<WsAttachment>(&json).ok())
}

pub fn write_attachment(ws: &WebSocket, att: &WsAttachment) -> Result<()> {
    let json = serde_json::to_string(att)
        .map_err(|_| worker::Error::RustError("serialize attachment failed".to_string()))?;
    ws.serialize_attachment(json)
}

pub fn find_by_conn_id(state: &State, conn_id: &str) -> Option<WebSocket> {
    state
        .get_websockets()
        .into_iter()
        .find(|ws| read_attachment(ws).is_some_and(|att| att.conn_id == conn_id))
}

pub fn is_conn_open(state: &State, conn_id: &str) -> bool {
    find_by_conn_id(state, conn_id).is_some()
}

pub fn send_json(ws: &WebSocket, msg: &ServerMessage) {
    if let Ok(text) = serde_json::to_string(msg) {
        let _ = ws.send_with_str(text);
    }
}

pub fn send_json_to(state: &State, conn_id: &str, msg: &ServerMessage) {
    if let Some(ws) = find_by_conn_id(state, conn_id) {
        send_json(&ws, msg);
    }
}

pub fn send_bytes_to_host(state: &State, room_id: &str, host_conn_id: &str, bytes: &[u8]) {
    for ws in state.get_websockets() {
        if let Some(att) = read_attachment(&ws) {
            if att.authenticated
                && att.role == PeerRole::Host
                && att.room_id == room_id
                && att.conn_id == host_conn_id
            {
                let _ = ws.send_with_bytes(bytes);
                return;
            }
        }
    }
}

pub fn close_conn(state: &State, conn_id: &str, code: u16, reason: &str) {
    if let Some(ws) = find_by_conn_id(state, conn_id) {
        let _ = ws.close(Some(code), Some(reason));
    }
}

pub fn close_with_error(ws: &WebSocket, close_code: u16, err_code: &str, message: &str) {
    send_json(
        ws,
        &ServerMessage::Error {
            code: err_code.to_string(),
            message: message.to_string(),
        },
    );
    let _ = ws.close(Some(close_code), Some(err_code));
}

// Encerra conexões que ultrapassaram o prazo curto da primeira mensagem de autenticação.
pub fn sweep_unauthenticated(state: &State, now_ms: u64, auth_ttl_ms: u64) {
    for ws in state.get_websockets() {
        match read_attachment(&ws) {
            Some(att) if !att.authenticated => {
                if now_ms >= att.connected_at_ms.saturating_add(auth_ttl_ms) {
                    close_with_error(&ws, 4001, "auth_timeout", "authentication timeout");
                }
            }
            Some(_) => {}
            None => {
                let _ = ws.close(Some(1008), Some("invalid attachment"));
            }
        }
    }
}

pub fn pending_auth_deadlines(state: &State, auth_ttl_ms: u64) -> Vec<u64> {
    state
        .get_websockets()
        .into_iter()
        .filter_map(|ws| read_attachment(&ws))
        .filter(|att| !att.authenticated)
        .map(|att| att.connected_at_ms.saturating_add(auth_ttl_ms))
        .collect()
}
