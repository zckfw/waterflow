use serde::{Deserialize, Serialize};

pub const MAX_TEXT_MESSAGE_BYTES: usize = 16_384;
pub const MAX_SDP_BYTES: usize = 12_288;
pub const MAX_ICE_BYTES: usize = 2_048;

// Layout fixo do pacote binário de orientação (24 bytes em little-endian).
pub const POSE_PACKET_LEN: usize = 24;
pub const PROTOCOL_VERSION: u8 = 1;
pub const PACKET_TYPE_POSE: u8 = 1;
pub const NORM_SQ_MIN: f32 = 0.95;
pub const NORM_SQ_MAX: f32 = 1.05;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RouteMode {
    None,
    Direct,
    Relay,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMessage {
    AuthHost {
        host_secret: String,
    },
    AuthController {
        invite_secret: String,
    },
    AuthControllerResume {
        controller_secret: String,
    },
    PairVerify {
        code: String,
    },
    PairResend,
    PairCancel,
    SignalOffer {
        sdp: String,
    },
    SignalAnswer {
        sdp: String,
    },
    SignalIce {
        candidate: String,
        #[serde(default)]
        sdp_mid: Option<String>,
        #[serde(default)]
        sdp_m_line_index: Option<u16>,
    },
    RelayRequest,
    RelayLeave,
    DirectReady,
    RouteAck {
        route_gen: u16,
    },
    Trigger {
        pressed: bool,
    },
    Disconnect,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMessage {
    HostReady {
        invite_expires_in_ms: u64,
        paired: bool,
        route: RouteMode,
        route_gen: u16,
    },
    PairRequest,
    PairPending {
        code: String,
        controller_secret: String,
    },
    PairCodeInvalid {
        remaining_attempts: u8,
    },
    PairCodeRefreshed {
        code: String,
    },
    PairCodeResent,
    PairConfirmed {
        route: RouteMode,
        route_gen: u16,
    },
    PairRejected {
        reason: String,
    },
    InviteExpired,
    SignalOffer {
        sdp: String,
    },
    SignalAnswer {
        sdp: String,
    },
    SignalIce {
        candidate: String,
        sdp_mid: Option<String>,
        sdp_m_line_index: Option<u16>,
    },
    RouteChange {
        route: RouteMode,
        route_gen: u16,
    },
    RelayQueued {
        position: usize,
    },
    RelayFull,
    RelayTurnWarning {
        remaining_ms: u64,
    },
    RelayTurnEnded {
        #[serde(default)]
        reason: String,
    },
    SessionEnded {
        reason: String,
    },
    Trigger {
        pressed: bool,
    },
    Error {
        code: String,
        message: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateRoomResponse {
    pub room_id: String,
    pub host_secret: String,
    pub invite_secret: String,
    pub invite_expires_in_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RenewInviteRequest {
    pub host_secret: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RenewInviteResponse {
    pub invite_secret: String,
    pub invite_expires_in_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InternalInitRoomRequest {
    pub room_id: String,
    pub host_secret: String,
    pub invite_secret: String,
    pub invite_ttl_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InternalRenewRoomRequest {
    pub host_secret: String,
    pub new_invite_secret: String,
    pub invite_ttl_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QueueRoomRequest {
    pub room_id: String,
    #[serde(default)]
    pub grant_id: Option<String>,
    #[serde(default)]
    pub request_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum QueueEnqueueResponse {
    Granted {
        grant_id: String,
        turn_expires_at_ms: Option<u64>,
    },
    Queued {
        position: usize,
    },
    Full,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RoomInternalNotice {
    RelayGranted {
        grant_id: String,
        turn_expires_at_ms: Option<u64>,
    },
    RelayQueuePosition {
        position: usize,
    },
    RelayTurnWarning {
        grant_id: String,
        remaining_ms: u64,
    },
    RelayTurnEnded {
        grant_id: String,
        #[serde(default)]
        reason: String,
    },
    RelayTurnWarningCleared {
        grant_id: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoomNoticeAck {
    pub accepted: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PosePacket {
    pub version: u8,
    pub packet_type: u8,
    pub route_gen: u16,
    pub seq: u32,
    pub qx: f32,
    pub qy: f32,
    pub qz: f32,
    pub qw: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PoseError {
    InvalidLength,
    UnsupportedVersion,
    UnsupportedType,
    NonFiniteQuaternion,
    InvalidNorm,
    StaleRouteGen,
    StaleSequence,
}

impl PosePacket {
    pub fn encode(&self) -> [u8; POSE_PACKET_LEN] {
        let mut out = [0u8; POSE_PACKET_LEN];
        out[0] = self.version;
        out[1] = self.packet_type;
        out[2..4].copy_from_slice(&self.route_gen.to_le_bytes());
        out[4..8].copy_from_slice(&self.seq.to_le_bytes());
        out[8..12].copy_from_slice(&self.qx.to_le_bytes());
        out[12..16].copy_from_slice(&self.qy.to_le_bytes());
        out[16..20].copy_from_slice(&self.qz.to_le_bytes());
        out[20..24].copy_from_slice(&self.qw.to_le_bytes());
        out
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, PoseError> {
        if bytes.len() != POSE_PACKET_LEN {
            return Err(PoseError::InvalidLength);
        }

        let version = bytes[0];
        if version != PROTOCOL_VERSION {
            return Err(PoseError::UnsupportedVersion);
        }

        let packet_type = bytes[1];
        if packet_type != PACKET_TYPE_POSE {
            return Err(PoseError::UnsupportedType);
        }

        let route_gen = u16::from_le_bytes([bytes[2], bytes[3]]);
        let seq = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
        let qx = f32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
        let qy = f32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]);
        let qz = f32::from_le_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let qw = f32::from_le_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);

        if !(qx.is_finite() && qy.is_finite() && qz.is_finite() && qw.is_finite()) {
            return Err(PoseError::NonFiniteQuaternion);
        }

        // Aceita apenas quaternions unitários com pequena margem para arredondamento f32.
        let norm_sq = qx * qx + qy * qy + qz * qz + qw * qw;
        if !(NORM_SQ_MIN..=NORM_SQ_MAX).contains(&norm_sq) {
            return Err(PoseError::InvalidNorm);
        }

        Ok(Self {
            version,
            packet_type,
            route_gen,
            seq,
            qx,
            qy,
            qz,
            qw,
        })
    }

    // Compara sequências com aritmética modular para descartar pacotes atrasados ou duplicados.
    pub fn is_newer_seq(seq: u32, last_seq: Option<u32>) -> bool {
        match last_seq {
            None => true,
            Some(prev) => {
                let diff = seq.wrapping_sub(prev);
                diff > 0 && diff < 0x8000_0000
            }
        }
    }
}

pub fn is_valid_token(value: &str) -> bool {
    let len = value.len();
    (16..=64).contains(&len)
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

// Comparação em tempo constante para evitar vazamento por tempo em segredos.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn base64url_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity((input.len() * 4).div_ceil(3));

    let mut i = 0;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | (input[i + 2] as u32);
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
        out.push(TABLE[(n & 0x3F) as usize] as char);
        i += 3;
    }

    let rem = input.len() - i;
    if rem == 1 {
        let n = (input[i] as u32) << 16;
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
    } else if rem == 2 {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
    }

    out
}

pub fn format_pair_code(entropy: &[u8; 4]) -> String {
    let raw = u32::from_le_bytes(*entropy) % 1_000_000;
    let hi = raw / 1_000;
    let lo = raw % 1_000;
    format!("{hi:03} {lo:03}")
}

// Normaliza um código de 6 dígitos removendo espaços e exigindo apenas algarismos ASCII.
pub fn normalize_pair_code(raw: &str) -> Option<[u8; 6]> {
    let mut digits = [0u8; 6];
    let mut count = 0usize;
    for b in raw.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if !b.is_ascii_digit() || count >= 6 {
            return None;
        }
        digits[count] = b;
        count += 1;
    }
    if count == 6 {
        Some(digits)
    } else {
        None
    }
}
