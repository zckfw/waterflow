# waterflow — protocolo de controle e orientação

## 1. Visão geral

Toda a comunicação usa a mesma origem HTTPS/WSS do Worker:

- `POST /api/rooms` — cria uma sala temporária (limite padrão: 5/min/IP).
- `POST /api/rooms/:roomId/renew` — renova explicitamente o convite da sala (limite padrão: 5/min/sala).
- `GET /api/ws?room=:roomId` — upgrade WebSocket para sinalização, pareamento e retransmissão condicional (limite padrão: 10/min/IP). Nenhum segredo vai na URL.

Todas as respostas `/api/*` retornam `Cache-Control: no-store` e nunca retornam HTML.

### Nota de privacidade de rede

- **Rota direta (WebRTC DataChannel + DTLS + STUN da Cloudflare)**: a troca de SDP e candidatos ICE pode revelar endereços de rede (locais/públicos) ao outro participante autorizado da sala. O servidor não vê as amostras de orientação após o canal direto abrir.
- **Rota de retransmissão (WSS)**: usada apenas se a rota direta falhar ou não abrir em 6 segundos. Nessa rota o servidor autenticado recebe e valida cada pacote binário de 24 bytes em memória antes de encaminhá-lo ao computador da mesma sala, sem gravar em disco nem registrar em logs.

---

## 2. Mensagens JSON de controle (Serde)

Formato: objetos JSON UTF-8 com tag `"type"` em `snake_case`, tamanho máximo de **16 384 bytes**.

### 2.1 Cliente -> Servidor (`ClientMessage`)

| `type` | Campos | Papel permitido | Descrição |
|---|---|---|---|
| `auth_host` | `host_secret: string` | Inicial -> `host` | Primeira mensagem obrigatória do computador (prazo: 5 s). |
| `auth_controller` | `invite_secret: string` | Inicial -> `controller` | Primeira mensagem obrigatória do iPhone. Consome o convite atomicamente. |
| `auth_controller_resume` | `controller_secret: string` | Inicial -> `controller` | Reconexão do iPhone já autorizado após queda transitória de WSS, sem reutilizar o convite. |
| `pair_verify` | `code: string` | `host` | Envia os 6 dígitos exibidos no iPhone para validar o pareamento (comparação em tempo constante, máx. 5 tentativas). |
| `pair_resend` | *(nenhum)* | `host` | Gera um novo código de 6 dígitos para o iPhone conectado durante a conferência (máx. 3 reenvios). |
| `pair_cancel` | *(nenhum)* | `host` / `controller` | Recusa ou cancela o pareamento pendente (ex.: `Do Not Allow` no iPhone ou `Cancel` no computador). |
| `signal_offer` | `sdp: string` | `host` (pareado) | Oferta WebRTC SDP encaminhada ao iPhone. |
| `signal_answer` | `sdp: string` | `controller` (pareado) | Resposta WebRTC SDP encaminhada ao computador. |
| `signal_ice` | `candidate: string`, `sdp_mid: string \| null`, `sdp_m_line_index: number \| null` | `host` / `controller` (pareado) | Candidato ICE encaminhado exclusivamente ao par autorizado da mesma sala. |
| `relay_request` | *(nenhum)* | `host` / `controller` (pareado) | Solicita vaga de retransmissão WSS ao coordenador FIFO. |
| `relay_leave` | *(nenhum)* | `host` / `controller` (pareado) | Sai da fila de retransmissão ou libera vaga ativa. |
| `direct_ready` | *(nenhum)* | `host` / `controller` (pareado) | Informa abertura do DataChannel direto, cancelando reserva/vaga de retransmissão. |
| `route_ack` | `route_gen: number` | `host` / `controller` (pareado) | Confirma troca de geração de rota. |
| `disconnect` | *(nenhum)* | `host` / `controller` (pareado) | Encerra a sessão de forma limpa nos dois dispositivos. |

Além do JSON, o Durable Object responde automaticamente a quadros de texto `"ping"` com `"pong"` via WebSocket Auto-Response (sem despertar de hibernação).

### 2.2 Servidor -> Cliente (`ServerMessage`)

| `type` | Campos | Destino | Descrição |
|---|---|---|---|
| `host_ready` | `invite_expires_in_ms: number`, `paired: boolean`, `route: "none" \| "direct" \| "relay"`, `route_gen: number` | `host` | Confirma autenticação do computador e sincroniza estado atual. |
| `pair_request` | *(nenhum)* | `host` | Convite consumido; oculta o QR e exibe os 6 campos para digitar o código exibido no iPhone. |
| `pair_pending` | `code: string`, `controller_secret: string` | `controller` | Convite aceito; envia o código de 6 dígitos exclusivamente ao iPhone. |
| `pair_code_invalid` | `remaining_attempts: number` | `host` | Código digitado incorreto; informa tentativas restantes antes do encerramento. |
| `pair_code_refreshed` | `code: string` | `controller` | Novo código de 6 dígitos gerado após solicitação de reenvio no computador. |
| `pair_code_resent` | *(nenhum)* | `host` | Confirma que um novo código foi enviado ao iPhone conectado. |
| `pair_confirmed` | `route: "direct"`, `route_gen: number` | `host` e `controller` | Par autorizado; computador inicia oferta WebRTC com `route_gen = 1`. |
| `pair_rejected` | `reason: "declined" \| "expired" \| "too_many_attempts"` | `host` e `controller` | Tentativa recusada, expirada (90 s) ou bloqueada por excesso de erros. |
| `invite_expired` | *(nenhum)* | `host` | Convite expirou após 120 s; computador oferece `gerar novo QR`. |
| `signal_offer` | `sdp: string` | `controller` | Oferta SDP encaminhada do computador. |
| `signal_answer` | `sdp: string` | `host` | Resposta SDP encaminhada do iPhone. |
| `signal_ice` | `candidate: string`, `sdp_mid: string \| null`, `sdp_m_line_index: number \| null` | par oposto | Candidato ICE encaminhado. |
| `route_change` | `route: "direct" \| "relay"`, `route_gen: number` | `host` e `controller` | Incrementa geração de rota; quadros de gerações anteriores são descartados. |
| `relay_queued` | `position: number` | `host` e `controller` | Posição 1-based na fila FIFO de retransmissão (sem envio de poses). |
| `relay_full` | *(nenhum)* | `host` e `controller` | Fila cheia (limite inicial: 5 ativos, 20 aguardando). |
| `relay_turn_warning` | `remaining_ms: number` | `host` e `controller` | Aviso antes do limite de 5 minutos (enviado apenas quando há salas esperando). |
| `relay_turn_ended` | *(nenhum)* | `host` e `controller` | Turno de retransmissão encerrado por haver fila; oferece voltar ao fim da fila. |
| `session_ended` | `reason: string` | `host` e `controller` | Sessão encerrada; computador remove o modelo 3D e iPhone para sensores. |
| `error` | `code: string`, `message: string` | solicitante | Erro de protocolo, autorização ou serviço indisponível. |

---

## 3. Pacote binário de orientação (24 bytes, little-endian)

Usado identicamente no WebRTC DataChannel (máx. 30 Hz, `ordered: false`, `maxRetransmits: 0`) e na rota de retransmissão WSS (máx. 20 Hz).

| Offset | Tamanho | Tipo (LE) | Campo | Validação |
|---:|---:|---|---|---|
| `0` | 1 B | `u8` | `version` | Deve ser `1`. |
| `1` | 1 B | `u8` | `packet_type` | Deve ser `1` (pose de orientação). |
| `2` | 2 B | `u16` | `route_gen` | Deve coincidir com a geração de rota ativa (`>= 1`). |
| `4` | 4 B | `u32` | `seq` | Sequência monotônica (descarta duplicados/atrasados com aritmética modular). |
| `8` | 4 B | `f32` | `qx` | Finito (`!NaN && !Inf`). |
| `12` | 4 B | `f32` | `qy` | Finito (`!NaN && !Inf`). |
| `16` | 4 B | `f32` | `qz` | Finito (`!NaN && !Inf`). |
| `20` | 4 B | `f32` | `qw` | Finito (`!NaN && !Inf`). |

**Total:** exatamente **24 bytes**.

### Validação obrigatória (servidor na retransmissão e computador receptor)

1. Tamanho exato de 24 bytes.
2. `version == 1` e `packet_type == 1`.
3. Sessão pareada/autorizada, origem = `controller` da sala correta e `route_gen == active_route_gen`.
4. `seq` estritamente mais recente que o último aceito naquela geração de rota.
5. `qx`, `qy`, `qz`, `qw` todos finitos e norma quadrática dentro de `[0.95, 1.05]` (`0.95 <= x² + y² + z² + w² <= 1.05`).
6. No receptor, renormaliza o quaternion antes de interpolar por SLERP em `requestAnimationFrame`.

### Quadros curtos auxiliares no WebRTC DataChannel

Além dos pacotes de orientação de 24 bytes, o DataChannel direto usa dois quadros curtos (rejeitados como pose pelo validador de 24 bytes):

- **1 byte (`0x00`):** keepalive periódico (a cada 3 s) para diferenciar iPhone imóvel de queda real do canal.
- **2 bytes (`0x01 0x02`):** sinal `BYE` enviado imediatamente ao tocar em **disconnect** no iPhone, encerrando a sessão no computador sem aguardar timeout de sinalização.
