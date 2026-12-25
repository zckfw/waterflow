# Especificação do Protocolo

## 1. Visão Geral

Toda a comunicação acontece na mesma origem HTTPS/WSS do Worker. Nenhuma rota `/api/*` retorna HTML; todas incluem `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` e `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`.

---

## 2. Endpoints HTTP (`/api/*`)

| Método | Rota | Limite padrão | Corpo / Parâmetros | Respostas |
|---|---|---|---|---|
| `GET` | `/api/status` | — | — | `200` `{ "ok": true, "app": "ballninja" }` |
| `POST` | `/api/rooms` | `5 req/min/IP` | Requer `Origin` exato | `201` `CreateRoomResponse`, `403`, `429` (`Retry-After`), `503` |
| `POST` | `/api/rooms/:roomId/renew` | `5 req/min/sala` | Requer `Origin` exato; JSON `{ "host_secret": string }` | `200` `RenewInviteResponse`, `400`, `403`, `410`, `429`, `503` |
| `GET` | `/api/ws?room=:roomId` | `10 req/min/IP` | Requer `Origin` exato e `Upgrade: websocket` | `101 Switching Protocols`, `400`, `403`, `404`, `426`, `429` |

### Estruturas JSON HTTP

- **`CreateRoomResponse`**: `{ "room_id", "host_secret", "invite_secret", "invite_expires_in_ms" }`
- **`RenewInviteResponse`**: `{ "invite_secret", "invite_expires_in_ms" }`
- **Erro padrão**: `{ "error": string, "message": string }`

> **Regra de segurança:** segredos nunca trafegam em query strings nem em requisições `GET`. O convite do QR usa apenas o fragmento da URL (`/c#<roomId>.<inviteSecret>`), que não é enviado ao servidor HTTP.

---

## 3. Mensagens JSON de Controle (WebSocket)

Todas as mensagens de controle são objetos JSON UTF-8 serializados via Serde com tag `"type"` em `snake_case`.

### Limites de tamanho de quadro

| Elemento | Limite máximo |
|---|---:|
| Mensagem de texto WebSocket | `16 384 bytes` |
| SDP (`signal_offer` / `signal_answer`) | `12 288 bytes` |
| Candidato ICE (`signal_ice.candidate`) | `2 048 bytes` |
| `sdp_mid` | `64 bytes` |

Quadros de texto `"ping"` são respondidos com `"pong"` automaticamente pela infraestrutura de hibernação do Durable Object.

### 3.1 Cliente -> Servidor (`ClientMessage`)

| `type` | Campos | Papel permitido | Descrição |
|---|---|---|---|
| `auth_host` | `host_secret: string` | Inicial -> `host` | Primeira mensagem obrigatória do host (prazo: 5 s). |
| `auth_controller` | `invite_secret: string` | Inicial -> `controller` | Primeira mensagem obrigatória do controle; consome o convite atomicamente. |
| `auth_controller_resume` | `controller_secret: string` | Inicial -> `controller` | Retomada do controle já pareado após queda transitória de WSS, sem reutilizar convite. |
| `pair_verify` | `code: string` | `host` | Envia os 6 dígitos exibidos no iPhone (comparação em tempo constante, máx. 5 tentativas). |
| `pair_resend` | *(nenhum)* | `host` | Gera novo código de 6 dígitos para o controle conectado (máx. 3 reenvios). |
| `pair_cancel` | *(nenhum)* | `host` / `controller` | Recusa ou cancela o pareamento pendente. |
| `signal_offer` | `sdp: string` | `host` (pareado) | Encaminha oferta SDP WebRTC ao controle da mesma sala. |
| `signal_answer` | `sdp: string` | `controller` (pareado) | Encaminha resposta SDP WebRTC ao host da mesma sala. |
| `signal_ice` | `candidate: string`, `sdp_mid: string \| null`, `sdp_m_line_index: number \| null` | `host` / `controller` (pareado) | Encaminha candidato ICE exclusivamente ao par da mesma sala. |
| `relay_request` | *(nenhum)* | `host` / `controller` (pareado) | Solicita vaga de retransmissão WSS ao coordenador FIFO. |
| `relay_leave` | *(nenhum)* | `host` / `controller` (pareado) | Sai da fila de retransmissão ou libera vaga ativa. |
| `direct_ready` | *(nenhum)* | `host` / `controller` (pareado) | Informa abertura do DataChannel direto e cancela eventual reserva/vaga de retransmissão. |
| `route_ack` | `route_gen: number` | `host` / `controller` (pareado) | Confirma troca de geração de rota. |
| `trigger` | `pressed: boolean` | `controller` (pareado) | Estado confiável do botão **Hold to Slice** (backup de entrega garantida do quadro rápido de 2 bytes no DataChannel). |
| `disconnect` | *(nenhum)* | `host` / `controller` (pareado) | Encerra a sessão de forma limpa nos dois lados. |

### 3.2 Servidor -> Cliente (`ServerMessage`)

| `type` | Campos | Destino | Descrição |
|---|---|---|---|
| `host_ready` | `invite_expires_in_ms`, `paired`, `route`, `route_gen` | `host` | Confirma autenticação do host e sincroniza tempo restante do convite ou estado pareado. |
| `pair_request` | *(nenhum)* | `host` | Convite consumido; oculta o QR e abre o cartão de 6 dígitos (nunca envia o código ao host). |
| `pair_pending` | `code`, `controller_secret` | `controller` | Convite aceito; envia o código de 6 dígitos exclusivamente ao iPhone. |
| `pair_code_invalid` | `remaining_attempts: number` | `host` | Código incorreto; indica quantas tentativas restam antes do bloqueio. |
| `pair_code_refreshed` | `code: string` | `controller` | Novo código de 6 dígitos após `pair_resend`. |
| `pair_code_resent` | *(nenhum)* | `host` | Confirmação de envio de novo código ao iPhone. |
| `pair_confirmed` | `route: "direct"`, `route_gen: number` | ambos | Par autorizado; host inicia a oferta WebRTC com `route_gen = 1`. |
| `pair_rejected` | `reason: "declined" \| "expired" \| "too_many_attempts" \| "disconnected"` | ambos | Tentativa encerrada sem autorização. |
| `invite_expired` | *(nenhum)* | `host` | Convite expirou após 120 s. |
| `signal_offer` | `sdp: string` | `controller` | Oferta SDP encaminhada do host. |
| `signal_answer` | `sdp: string` | `host` | Resposta SDP encaminhada do controle. |
| `signal_ice` | `candidate`, `sdp_mid`, `sdp_m_line_index` | par oposto | Candidato ICE encaminhado. |
| `route_change` | `route: "none" \| "direct" \| "relay"`, `route_gen: number` | ambos | Troca efetiva de rota; pacotes de gerações anteriores são descartados. |
| `relay_queued` | `position: number` | ambos | Posição 1-based na fila FIFO de retransmissão (sem envio de poses). |
| `relay_full` | *(nenhum)* | ambos | Fila cheia (`5` ativos + `20` aguardando). |
| `relay_turn_warning` | `remaining_ms: number` | ambos | Aviso 30 s antes do fim do turno de 5 min (`remaining_ms = 0` limpa o aviso se a fila esvaziar). |
| `relay_turn_ended` | `reason?: "queue_turn" \| "session_limit"` | ambos | Fim do turno por fila ou pelo limite absoluto de 30 min; oferece retorno ao fim da fila. |
| `trigger` | `pressed: boolean` | `host` | Estado do gatilho **Hold to Slice** encaminhado do controle autenticado (deduplicado com o DataChannel no host). |
| `session_ended` | `reason: string` | ambos | Encerramento da sessão; fecha o palco do jogo e interrompe sensores. |
| `error` | `code: string`, `message: string` | solicitante | Erro de autorização, fase, limite de reenvio (`resend_limit`) ou fila indisponível. |

### 3.3 Códigos de fechamento WebSocket

| Código | Significado |
|---:|---|
| `1000` | Encerramento limpo (desconexão, saída da fila, expiração de sala). |
| `1008` | Violação de protocolo, papel não autorizado ou abuso persistente de taxa. |
| `1009` | Mensagem de texto acima de `16 384 bytes`. |
| `4000` | Convite renovado pelo host (sessão anterior encerrada). |
| `4001` | Prazo de 5 s para autenticação inicial excedido (`auth_timeout`). |
| `4002` | Janela de confirmação de pareamento expirada (90 s). |
| `4003` | Credencial/convite inválido, expirado, sala ocupada ou excesso de tentativas de código. |
| `4004` | Sala inexistente ou já removida. |
| `4009` | Conexão substituída por uma reconexão mais recente do mesmo papel. |

---

## 4. Pacote Binário de Orientação (24 bytes, little-endian)

Utilizado de forma idêntica no WebRTC DataChannel (`ordered: false`, `maxRetransmits: 0`, máx. **60 Hz** P2P) e na rota de retransmissão WSS (máx. **20 Hz**).

| Offset | Tamanho | Tipo (LE) | Campo | Regra de validação |
|---:|---:|---|---|---|
| `0` | 1 B | `u8` | `version` | Deve ser `1`. |
| `1` | 1 B | `u8` | `packet_type` | Deve ser `1` (pose de orientação). |
| `2` | 2 B | `u16` | `route_gen` | Deve coincidir com `active_route_gen` (`>= 1`). |
| `4` | 4 B | `u32` | `seq` | Sequência estritamente crescente (aritmética modular `u32`, descarta atrasados/duplicados). |
| `8` | 4 B | `f32` | `qx` | Finito (`!NaN && !Inf`). |
| `12` | 4 B | `f32` | `qy` | Finito (`!NaN && !Inf`). |
| `16` | 4 B | `f32` | `qz` | Finito (`!NaN && !Inf`). |
| `20` | 4 B | `f32` | `qw` | Finito (`!NaN && !Inf`). |

### Validação obrigatória (servidor na retransmissão e receptor)

1. Comprimento exato de **24 bytes**.
2. `version == 1`, `packet_type == 1` e `route_gen == active_route_gen`.
3. Sessão no estado `Paired`, remetente autenticado como `controller` da mesma `room_id`.
4. `seq` estritamente mais novo que o último aceito na geração de rota atual.
5. `qx, qy, qz, qw` finitos e norma quadrática dentro de `[0.95, 1.05]` (`0.95 <= x² + y² + z² + w² <= 1.05`).
6. No receptor, o quaternion é renormalizado antes de calcular os deltas incrementais Player Space.

### Quadros auxiliares no DataChannel direto

- **1 byte (`0x00`)**: keepalive a cada 3 s para diferenciar celular imóvel de queda silenciosa do canal.
- **2 bytes (`0x01 0x02`)**: quadro `BYE` enviado imediatamente no `Disconnect` para encerrar o jogo sem aguardar latência de fechamento de sinalização.
- **2 bytes (`0x03 0x01` / `0x03 0x00`)**: estado instantâneo (`< 2 ms`) do gatilho **Hold to Slice** (`0x01` pressionado, `0x00` solto), acompanhado da mensagem JSON `trigger` via WSS como garantia de entrega.
