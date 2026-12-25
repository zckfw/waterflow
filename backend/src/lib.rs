pub mod domain;
mod handlers;
pub mod infra;

pub use crate::infra::queue_do::RelayQueueObject;
pub use crate::infra::room_do::RoomObject;

use worker::{event, Context, Env, Request, Response, Result};

#[event(fetch)]
async fn fetch(req: Request, env: Env, _ctx: Context) -> Result<Response> {
    let url = req.url()?;
    let path = url.path();

    if path == "/api" || path.starts_with("/api/") {
        return handlers::handle_api(req, env, &url).await;
    }

    env.assets("ASSETS")?.fetch_request(req).await
}

#[cfg(test)]
mod tests {
    use crate::domain::protocol::{PosePacket, PACKET_TYPE_POSE, PROTOCOL_VERSION};
    use crate::domain::queue::{EnqueueOutcome, QueueConfig, RelayQueueState};
    use crate::domain::room::{PairVerifyResult, PeerRole, RoomError, RoomState};

    #[test]
    fn pairing_single_invite_requires_confirmation_and_blocks_reuse() {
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

        // Primeiro celular consome o convite e aguarda confirmação visual.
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

        // Antes da confirmação, nenhum pacote de orientação é aceito.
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

        // Reutilizar o mesmo convite nunca autoriza um segundo celular.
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

        // Código incorreto não confirma o par; reenvio atualiza o código e código válido autoriza.
        assert_eq!(
            room.verify_pair_code("host-1", "000000", now + 800),
            Ok(PairVerifyResult::InvalidCode {
                remaining_attempts: 4
            })
        );
        assert!(room
            .resend_pair_code("host-1", "789 012".to_string(), now + 900, 90_000)
            .is_ok());
        assert_eq!(
            room.verify_pair_code("host-1", "789012", now + 1_000),
            Ok(PairVerifyResult::Confirmed { route_gen: 1 })
        );
        assert_eq!(
            room.authenticate_controller(
                "ctrl-3".to_string(),
                "invite_secret_1234567890",
                "999 000".to_string(),
                "ctrl_secret_third_1234567890".to_string(),
                now + 1_500,
                90_000,
            ),
            Err(RoomError::InviteConsumed)
        );
    }

    #[test]
    fn isolation_room_a_pose_relays_only_to_authorized_room_a_host() {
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
        assert!(room_a.verify_pair_code("host-A", "111222", now + 200).is_ok());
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
        assert!(room_b.verify_pair_code("host-B", "333444", now + 200).is_ok());
        assert!(room_b
            .activate_relay("grant-B".to_string(), now + 300)
            .is_ok());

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

        // Uma pose da sala A é rejeitada pela sala B mesmo com troca de identificador.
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
    fn queue_releasing_a_promotes_b_once_and_moves_c_to_first() {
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

        // Liberar A novamente não promove B uma segunda vez nem altera C.
        let duplicate_release = queue.release("room-A", now + 150, &cfg);
        assert!(!duplicate_release.released);
        assert!(duplicate_release.promoted.is_none());
        assert!(duplicate_release.position_updates.is_empty());
        assert!(queue.is_active("room-B"));
        assert_eq!(queue.waiting_position("room-C"), Some(1));
    }
}
