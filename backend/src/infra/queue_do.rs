use std::time::Duration;

use worker::{
    durable_object, wasm_bindgen, DurableObject, Env, Method, Request, Response, Result, State,
};

use crate::domain::protocol::{
    QueueEnqueueResponse, QueueRoomRequest, RoomInternalNotice, RoomNoticeAck,
};
use crate::domain::queue::{
    EnqueueOutcome, PromotedGrant, QueueConfig, RelayQueueState, TurnWarningClearedNotice,
};
use crate::infra::env::{now_ms, queue_config, room_stub};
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

    async fn fetch(&self, req: Request) -> Result<Response> {
        let path = req.path();
        match (req.method(), path.as_str()) {
            (Method::Post, "/enqueue") => self.handle_enqueue(req).await,
            (Method::Post, "/release") => self.handle_release(req).await,
            _ => error_json("not_found", "not found", 404),
        }
    }

    async fn alarm(&self) -> Result<Response> {
        let cfg = queue_config(&self.env);
        let now = now_ms();
        let mut queue = self.load_queue().await?;
        let tick = queue.process_timers(now, &cfg);
        if tick.modified {
            self.save_queue(&queue).await?;
        }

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

        self.notify_warnings_cleared(&tick.warning_cleared).await;

        for ended in tick.ended {
            let _ = self
                .notify_room(
                    &ended.room_id,
                    &RoomInternalNotice::RelayTurnEnded {
                        grant_id: ended.grant_id,
                        reason: ended.reason.to_string(),
                    },
                )
                .await;
        }

        let mut promoted_any = !tick.promoted.is_empty();
        for promoted in tick.promoted {
            if self.deliver_promotion_chain(promoted, &cfg).await? {
                promoted_any = true;
            }
        }

        // Releitura após notificações externas evita perder entradas concorrentes na fila.
        let latest = self.load_queue().await?;
        if promoted_any || !tick.position_updates.is_empty() {
            let positions = latest.all_waiting_positions();
            self.notify_positions(&positions).await;
        }
        self.sync_alarm(&latest, now_ms(), &cfg).await?;

        Response::ok("ok")
    }
}

impl RelayQueueObject {
    async fn handle_enqueue(&self, mut req: Request) -> Result<Response> {
        let body: QueueRoomRequest = match req.json().await {
            Ok(b) => b,
            Err(_) => return error_json("invalid_request", "invalid payload", 400),
        };
        let cfg = queue_config(&self.env);
        let now = now_ms();
        let mut queue = self.load_queue().await?;
        let (outcome, mutated) =
            queue.enqueue_with_request(body.room_id, body.request_id, now, &cfg);
        if mutated {
            self.save_queue(&queue).await?;
            self.sync_alarm(&queue, now, &cfg).await?;
        }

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
            EnqueueOutcome::Queued { position } | EnqueueOutcome::AlreadyQueued { position } => {
                QueueEnqueueResponse::Queued { position }
            }
            EnqueueOutcome::Full => QueueEnqueueResponse::Full,
        };
        json_response(&resp, 200)
    }

    async fn handle_release(&self, mut req: Request) -> Result<Response> {
        let body: QueueRoomRequest = match req.json().await {
            Ok(b) => b,
            Err(_) => return error_json("invalid_request", "invalid payload", 400),
        };
        let cfg = queue_config(&self.env);
        let now = now_ms();
        let mut queue = self.load_queue().await?;
        let outcome = queue.release_matching(
            &body.room_id,
            body.grant_id.as_deref(),
            body.request_id.as_deref(),
            now,
            &cfg,
        );
        if !outcome.released {
            return json_response(&serde_json::json!({ "released": false }), 200);
        }

        self.save_queue(&queue).await?;
        self.notify_warnings_cleared(&outcome.warning_cleared).await;

        let mut chain_mutated = false;
        if let Some(promoted) = outcome.promoted {
            chain_mutated = self.deliver_promotion_chain(promoted, &cfg).await?;
        }

        let latest = self.load_queue().await?;
        if chain_mutated || !outcome.position_updates.is_empty() {
            let positions = latest.all_waiting_positions();
            self.notify_positions(&positions).await;
        }
        self.sync_alarm(&latest, now_ms(), &cfg).await?;

        json_response(&serde_json::json!({ "released": true }), 200)
    }

    // Releitura do storage após cada RPC externo garante preservação de entradas concorrentes.
    async fn deliver_promotion_chain(
        &self,
        initial: PromotedGrant,
        cfg: &QueueConfig,
    ) -> Result<bool> {
        let mut current = Some(initial);
        let mut guard = 0usize;
        let mut mutated_in_chain = false;

        while let Some(promoted) = current.take() {
            guard += 1;
            if guard > cfg.max_waiting.saturating_add(2) {
                break;
            }
            let accepted = self
                .notify_room(
                    &promoted.room_id,
                    &RoomInternalNotice::RelayGranted {
                        grant_id: promoted.grant_id.clone(),
                        turn_expires_at_ms: promoted.turn_expires_at_ms,
                    },
                )
                .await;

            if !accepted {
                let mut fresh_queue = self.load_queue().await?;
                let next_outcome = fresh_queue.release_matching(
                    &promoted.room_id,
                    Some(&promoted.grant_id),
                    None,
                    now_ms(),
                    cfg,
                );
                if next_outcome.released {
                    self.save_queue(&fresh_queue).await?;
                    mutated_in_chain = true;
                    self.notify_warnings_cleared(&next_outcome.warning_cleared)
                        .await;
                    current = next_outcome.promoted;
                }
            }
        }
        Ok(mutated_in_chain)
    }

    async fn notify_warnings_cleared(&self, cleared: &[TurnWarningClearedNotice]) {
        for item in cleared {
            let _ = self
                .notify_room(
                    &item.room_id,
                    &RoomInternalNotice::RelayTurnWarningCleared {
                        grant_id: item.grant_id.clone(),
                    },
                )
                .await;
        }
    }

    async fn notify_positions(&self, updates: &[crate::domain::queue::PositionUpdate]) {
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
        let Ok(stub) = room_stub(&self.env, room_id) else {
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
        match raw {
            None => Ok(RelayQueueState::default()),
            Some(json) => serde_json::from_str::<RelayQueueState>(&json)
                .map_err(|_| worker::Error::RustError("corrupt queue state".to_string())),
        }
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
