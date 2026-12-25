use std::time::Duration;

use crate::domain::protocol::{
    QueueEnqueueResponse, QueueRoomRequest, RoomInternalNotice, RoomNoticeAck,
};
use worker::{
    durable_object, wasm_bindgen, DurableObject, Env, Method, Request, Response, Result, State,
};

use crate::domain::queue::{
    EnqueueOutcome, PositionUpdate, PromotedGrant, QueueConfig, RelayQueueState,
    DEFAULT_MAX_ACTIVE_RELAYS, DEFAULT_MAX_GRANT_TTL_MS, DEFAULT_MAX_WAITING_ROOMS,
    DEFAULT_RELAY_TURN_LIMIT_MS, DEFAULT_RELAY_TURN_WARN_MS,
};
use crate::infra::env::{now_ms, var_u64, var_usize};
use crate::infra::http::{error_json, json_response, post_json_to_stub};

const STORAGE_QUEUE_KEY: &str = "relay_queue_v1";
const INTERNAL_ROOM_NOTICE_URL: &str = "https://waterflow.internal/internal/notice";

#[durable_object]
pub struct RelayQueueObject {
    state: State,
    env: Env,
}

impl DurableObject for RelayQueueObject {
    fn new(state: State, env: Env) -> Self {
        Self { state, env }
    }

    async fn fetch(&self, mut req: Request) -> Result<Response> {
        let path = req.path();
        match (req.method(), path.as_str()) {
            (Method::Post, "/enqueue") => {
                let body: QueueRoomRequest = match req.json().await {
                    Ok(b) => b,
                    Err(_) => return error_json("invalid_request", "invalid payload", 400),
                };
                let cfg = self.queue_config();
                let now = now_ms();
                let mut queue = self.load_queue().await?;
                let outcome = queue.enqueue(body.room_id, now, &cfg);
                self.save_queue(&queue).await?;
                self.sync_alarm(&queue, now, &cfg).await?;

                let resp = match outcome {
                    EnqueueOutcome::Granted {
                        grant_id,
                        turn_expires_at_ms,
                    }
                    | EnqueueOutcome::AlreadyGranted {
                        grant_id,
                        turn_expires_at_ms,
                    } => QueueEnqueueResponse::Granted {
                        grant_id,
                        turn_expires_at_ms,
                    },
                    EnqueueOutcome::Queued { position }
                    | EnqueueOutcome::AlreadyQueued { position } => {
                        QueueEnqueueResponse::Queued { position }
                    }
                    EnqueueOutcome::Full => QueueEnqueueResponse::Full,
                };
                json_response(&resp, 200)
            }

            (Method::Post, "/release") => {
                let body: QueueRoomRequest = match req.json().await {
                    Ok(b) => b,
                    Err(_) => return error_json("invalid_request", "invalid payload", 400),
                };
                let cfg = self.queue_config();
                let now = now_ms();
                let mut queue = self.load_queue().await?;
                let outcome = queue.release(&body.room_id, now, &cfg);
                self.save_queue(&queue).await?;

                let mut updates = outcome.position_updates;
                if let Some(promoted) = outcome.promoted {
                    self.deliver_promotion_chain(&mut queue, promoted, &mut updates, now, &cfg)
                        .await?;
                }
                self.notify_positions(&updates).await;
                self.sync_alarm(&queue, now, &cfg).await?;

                json_response(&serde_json::json!({ "released": outcome.released }), 200)
            }

            _ => error_json("not_found", "not found", 404),
        }
    }

    async fn alarm(&self) -> Result<Response> {
        let cfg = self.queue_config();
        let now = now_ms();
        let mut queue = self.load_queue().await?;
        let tick = queue.process_timers(now, &cfg);
        self.save_queue(&queue).await?;

        for warn in tick.warnings {
            let _ = self
                .notify_room(
                    &warn.room_id,
                    &RoomInternalNotice::RelayTurnWarning {
                        grant_id: warn.grant_id,
                        remaining_ms: warn.remaining_ms,
                    },
                )
                .await;
        }

        for ended in tick.ended {
            let _ = self
                .notify_room(
                    &ended.room_id,
                    &RoomInternalNotice::RelayTurnEnded {
                        grant_id: ended.grant_id,
                    },
                )
                .await;
        }

        let mut updates = tick.position_updates;
        for promoted in tick.promoted {
            self.deliver_promotion_chain(&mut queue, promoted, &mut updates, now, &cfg)
                .await?;
        }
        self.notify_positions(&updates).await;
        self.sync_alarm(&queue, now, &cfg).await?;

        Response::ok("ok")
    }
}

impl RelayQueueObject {
    fn queue_config(&self) -> QueueConfig {
        QueueConfig {
            max_active: var_usize(&self.env, "MAX_ACTIVE_RELAYS", DEFAULT_MAX_ACTIVE_RELAYS),
            max_waiting: var_usize(&self.env, "MAX_WAITING_ROOMS", DEFAULT_MAX_WAITING_ROOMS),
            turn_limit_ms: var_u64(
                &self.env,
                "RELAY_TURN_LIMIT_MS",
                DEFAULT_RELAY_TURN_LIMIT_MS,
            ),
            turn_warn_lead_ms: var_u64(
                &self.env,
                "RELAY_TURN_WARN_MS",
                DEFAULT_RELAY_TURN_WARN_MS,
            ),
            max_grant_ttl_ms: DEFAULT_MAX_GRANT_TTL_MS,
        }
    }

    async fn deliver_promotion_chain(
        &self,
        queue: &mut RelayQueueState,
        initial: PromotedGrant,
        updates: &mut Vec<PositionUpdate>,
        now: u64,
        cfg: &QueueConfig,
    ) -> Result<()> {
        let mut current = Some(initial);
        let mut guard = 0usize;

        while let Some(promoted) = current.take() {
            guard += 1;
            if guard > cfg.max_waiting.saturating_add(2) {
                break;
            }
            let accepted = self
                .notify_room(
                    &promoted.room_id,
                    &RoomInternalNotice::RelayGranted {
                        grant_id: promoted.grant_id,
                        turn_expires_at_ms: promoted.turn_expires_at_ms,
                    },
                )
                .await;

            if !accepted {
                // Promoted room disconnected before accepting; release once and advance to next.
                let next_outcome = queue.release(&promoted.room_id, now, cfg);
                self.save_queue(queue).await?;
                if !next_outcome.position_updates.is_empty() {
                    *updates = next_outcome.position_updates;
                }
                current = next_outcome.promoted;
            }
        }
        Ok(())
    }

    async fn notify_positions(&self, updates: &[PositionUpdate]) {
        for update in updates {
            let _ = self
                .notify_room(
                    &update.room_id,
                    &RoomInternalNotice::RelayQueuePosition {
                        position: update.position,
                    },
                )
                .await;
        }
    }

    async fn notify_room(&self, room_id: &str, notice: &RoomInternalNotice) -> bool {
        let Ok(ns) = self.env.durable_object("ROOMS") else {
            return false;
        };
        let Ok(id) = ns.id_from_name(room_id) else {
            return false;
        };
        let Ok(stub) = id.get_stub() else {
            return false;
        };
        let Ok(mut resp) = post_json_to_stub(&stub, INTERNAL_ROOM_NOTICE_URL, notice).await else {
            return false;
        };
        resp.json::<RoomNoticeAck>()
            .await
            .map(|ack| ack.accepted)
            .unwrap_or(false)
    }

    async fn load_queue(&self) -> Result<RelayQueueState> {
        let raw: Option<String> = self.state.storage().get(STORAGE_QUEUE_KEY).await?;
        let state = raw
            .and_then(|json| serde_json::from_str::<RelayQueueState>(&json).ok())
            .unwrap_or_default();
        Ok(state)
    }

    async fn save_queue(&self, queue: &RelayQueueState) -> Result<()> {
        let json = serde_json::to_string(queue)
            .map_err(|_| worker::Error::RustError("serialize queue failed".to_string()))?;
        self.state.storage().put(STORAGE_QUEUE_KEY, json).await
    }

    async fn sync_alarm(&self, queue: &RelayQueueState, now: u64, cfg: &QueueConfig) -> Result<()> {
        if let Some(target_ms) = queue.next_alarm_ms(cfg) {
            let delay_ms = target_ms.saturating_sub(now).max(100);
            self.state
                .storage()
                .set_alarm(Duration::from_millis(delay_ms))
                .await?;
        } else {
            let _ = self.state.storage().delete_alarm().await;
        }
        Ok(())
    }
}
