# Arquitetura do Sistema

## 1. Visão Geral

O `ballninja` conecta dois navegadores sob a mesma origem HTTPS — uma tela receptora (**host**, computador ou tablet em `/`) e um dispositivo controlador (**controller**, iPhone em `/c`) — utilizando Cloudflare Workers em Rust (`workers-rs` compilado para WebAssembly), Static Assets e dois Durable Objects SQLite compatíveis com o plano Free.

```mermaid
flowchart LR
    Host["Tela Host (/)\nComputador ou Tablet"]
    Ctrl["Controle (/c)\niPhone (IMU + Camera QR)"]
    Worker["Cloudflare Worker (Rust/Wasm)\n/api/* + Static Assets"]
    RoomDO["Durable Object\nRoomObject (1 por sala)"]
    QueueDO["Durable Object\nRelayQueueObject (singleton)"]
    STUN["STUN Cloudflare\nstun.cloudflare.com:3478"]

    Host <-->|"HTTPS + WSS /api/*"| Worker
    Ctrl <-->|"HTTPS + WSS /api/*"| Worker
    Worker <--> RoomDO
    RoomDO <-->|"Fila condicional\n(somente fallback WSS)"| QueueDO
    Host <-->|"WebRTC DataChannel (DTLS, 60 Hz)"| Ctrl
    Host -.->|"ICE"| STUN
    Ctrl -.->|"ICE"| STUN
```

### Separação de papéis por rota

A atribuição de papel é determinada exclusivamente pela rota acessada, sem detecção de `User-Agent`:

- **`/` (Host):** cria uma sala efêmera, exibe o céu vivo do jogo ao fundo com o cartão Liquid Glass do QR Code de uso único, realiza a verificação pelo código de 6 dígitos e executa o motor do jogo 2D (`GameStage`) controlado pelo movimento e gatilho do iPhone. Funciona em desktops e tablets (iPadOS/Android).
- **`/c` (Controller):** consome o convite do fragmento `#<roomId>.<inviteSecret>` (ou lê um novo QR pelo leitor de câmera embutido), solicita permissão de sensores de orientação no gesto do usuário após a confirmação do par e oferece a área tátil **Hold to Slice** com transmissão de poses de 24 bytes e gatilho de corte/clique.

---

## 2. Estrutura de Camadas

### 2.1 Backend (`backend/src/`)

O backend em Rust segue separação estrita entre regras de domínio puras (testáveis nativamente com `cargo test`) e adaptadores Wasm/Workers:

| Módulo | Camada | Responsabilidade |
|---|---|---|
| `domain/protocol.rs` | Domínio | Tipos `ClientMessage`/`ServerMessage` (Serde, incluindo `Trigger`), codificação/decodificação do pacote binário de 24 bytes, `constant_time_eq`, `base64url` e normalização do código de 6 dígitos. |
| `domain/room.rs` | Domínio | Máquina de estados da sala (`RoomState`), validação de 6 dígitos com limite de tentativas/reenvios, autorização de sinalização/retransmissão, avaliação de desconexão, alarmes e `TokenBucket`. |
| `domain/queue.rs` | Domínio | Coordenador FIFO puro (`RelayQueueState`) para vagas de retransmissão WSS, promoção atômica, atualização de posições e turnos de 5 minutos sob disputa. |
| `infra/env.rs` | Infra | Leitura tipada de variáveis de ambiente, stubs de Durable Objects, CSPRNG (`crypto.getRandomValues`) com amostragem uniforme e binding de rate limiting. |
| `infra/http.rs` | Infra | Cabeçalhos de segurança de API (`Cache-Control: no-store`), respostas JSON/429, validação exata de `Origin` (com suporte estritamente local a túnel `trycloudflare.com` sobre HTTP interno) e chamadas entre stubs. |
| `infra/sockets.rs` | Infra | Anexos serializados de WebSockets hibernáveis (`WsAttachment`), registro de taxa por conexão (`SocketRateRegistry`) e varredura de sockets não autenticados. |
| `infra/room_do.rs` | Infra | Durable Object `RoomObject` (`new_sqlite_classes`) com WebSocket Hibernation API, auto-response `ping`/`pong`, encaminhamento de `trigger` autenticado e alarmes de expiração. |
| `infra/queue_do.rs` | Infra | Durable Object singleton `RelayQueueObject` (`new_sqlite_classes`) acionado apenas quando um par autenticado precisa de fallback WSS. |
| `handlers.rs` | Entrada | Roteamento estrito de `/api/*`, aplicação de rate limit na borda antes dos Durable Objects e upgrade WebSocket. |
| `lib.rs` | Entrada | Entrypoint `#[event(fetch)]`, reexportação das classes Durable Object e os 3 testes nativos de backend. |

### 2.2 Frontend (`frontend/src/`)

React controla apenas telas e estados discretos; toda lógica de sensores, matemática, transporte, física e renderização 2D fica isolada fora dos componentes:

| Módulo | Camada | Responsabilidade |
|---|---|---|
| `core/protocol.ts` | Núcleo | Contratos TypeScript espelhados do Rust, codec binário `DataView` de 24 bytes e validação de URLs/fragmentos de convite. |
| `core/quaternion.ts` | Núcleo | Conversão intrínseca W3C `Z-X'-Y''` para quaternion unitário físico e operações básicas (`conjugateQuaternion`, `multiplyQuaternions`, `normalizeQuaternion`). |
| `core/qr.ts` | Núcleo | Geração 100% local do QR Code em path SVG vetorial via `uqr` (sem serviço externo). |
| `game/input.ts` | Motor do Jogo | Rastreamento **Player Space** por deltas incrementais no corpo do aparelho (`q_prev^-1 * q_curr`) com projeção pela gravidade, suavização decrescente estilo JoyShockMapper, aceleração para cortes rápidos e travamento de corte pelo gatilho `Hold to Slice`. |
| `game/hitTest.ts` | Motor do Jogo | Colisão contínua segmento-círculo com margem de lâmina e amostragem de velocidade em janela móvel de 55 ms. |
| `game/simulation.ts` | Motor do Jogo | Ciclo completo da partida (`ready` -> contagem `3-2-1` -> `playing` 60 s / 3 vidas -> `paused` / `result`), gerador de ondas balanceado com distância de segurança, metades cortadas no ângulo real e partículas. |
| `game/render2d.ts` | Motor do Jogo | Renderização Canvas 2D com cache único de céu desfocado + nuvens, alvos brilhantes, perigos, metades separadas, rastro da lâmina e modo ambiente para o lobby. |
| `game/audio.ts` | Motor do Jogo | Síntese procedural Web Audio (desbloqueada no primeiro gesto do PC): corte de katana com filtro Doppler, impacto nítido com shimmer pentatônico de combo, ticks mecânicos `3-2-1`, erro grave e clique tátil de UI. |
| `lib/liquid-glass/` | UI óptica | Pacote drop-in autônomo (`GlassCard`, `GlassButton`, borda squircle WebGL 2 compartilhada, brilho radial de toque e degradação `full`/`lite`/`css` para máquinas antigas). |
| `services/sensors.ts` | Serviços | Solicitação de `DeviceOrientationEvent.requestPermission()` no gesto do usuário, leitura de orientação física contínua e watchdog de ausência de eventos. |
| `services/transport.ts` | Serviços | Configuração STUN, backoff exponencial com jitter, `PoseTransmitter` (60 Hz direto / 20 Hz WSS) com controle de congestionamento (`bufferedAmount`) e quadros curtos do DataChannel (`keepalive`, `BYE`, `trigger`). |
| `services/hostSession.ts` | Serviços | Máquina de sessão do host: criação/renovação de sala, timer de convite, verificação de 6 dígitos, oferta WebRTC, fallback WSS, entrega de pose/gatilho e watchdog do canal. |
| `services/controllerSession.ts` | Serviços | Máquina de sessão do controle: consumo de convite único, confirmação de código -> pedido de movimento (`Allow`), resposta WebRTC, envio redundante de gatilho e encerramento imediato (`BYE`). |
| `ui/*` | Interface | Telas padronizadas (`ComputerView`, `ControllerView`), arena e cursor remoto clicável (`GameStage`), fundo vivo do lobby (`AmbientSkyCanvas`) e componentes discretos (`QrCodeCard`, `CodeInput6`, `QrCameraScanner`, `CountdownRing`). |

---

## 3. Fluxo de Pareamento (QR + Código de Confirmação)

```mermaid
sequenceDiagram
    participant Host as Tela Host (/)
    participant Worker as Worker + RoomObject
    participant Ctrl as iPhone (/c)

    Host->>Worker: POST /api/rooms
    Worker-->>Host: room_id, host_secret, invite_secret (120s)
    Host->>Worker: WSS /api/ws + auth_host
    Worker-->>Host: host_ready

    Note over Host,Ctrl: iPhone lê o QR (#room_id.invite_secret) e limpa o fragmento
    Ctrl->>Worker: WSS /api/ws + auth_controller(invite_secret)
    Note over Worker: Consome convite atomicamente e gera código de 6 dígitos
    Worker-->>Ctrl: pair_pending(code, controller_secret)
    Worker-->>Host: pair_request (sem código)

    Note over Ctrl: Exibe código de 6 dígitos (+ OK opcional)
    Host->>Worker: pair_verify(code)
    Worker-->>Host: pair_confirmed(direct, route_gen=1)
    Worker-->>Ctrl: pair_confirmed(direct, route_gen=1)
    Note over Ctrl: Motion Control Requested: Allow pede permissão de movimento no gesto

    Host->>Ctrl: signal_offer / signal_answer / signal_ice (via WSS)
    Ctrl-->>Host: Pacotes de 24 bytes (60 Hz) + gatilho 2 B via DataChannel
```

---

## 4. Ciclo de Vida, Hibernação e Fila Condicional

### 4.1 Estados da sala (`RoomPhase`)

1. **`AwaitingPair`**: convite ativo por 120 s. Ao expirar, o alarme marca o convite como consumido e envia `invite_expired` ao host, permitindo gerar um novo QR no próprio cartão sem recarregar a página.
2. **`PendingConfirmation`**: convite consumido; janela de 90 s para verificação do código de 6 dígitos (máx. 5 erros e 3 reenvios). Qualquer recusa, expiração ou excesso de tentativas encerra a tentativa.
3. **`Paired`**: par autorizado. Inicia WebRTC direto (`route_gen = 1`). Se o canal direto não abrir em 6 s ou falhar após 3 s em `disconnected`, solicita retransmissão WSS ao `RelayQueueObject`.
4. **`Ended`**: fecha o palco do jogo no host (com retorno automático em 3 s ao novo QR), desliga sensores no iPhone e agenda remoção completa do estado SQLite em 5 minutos (`ENDED_ROOM_TTL_MS`).

### 4.2 Hibernação e saúde da conexão

- O `RoomObject` usa a **WebSocket Hibernation API** com auto-response `ping` -> `pong`, preservando `WsAttachment` (sala, `conn_id`, papel e estado de autenticação) sem manter o objeto acordado em ociosidade. Com sockets conectados em `Paired` e sem prazos pendentes, o alarme de ociosidade não é agendado.
- As chamadas entre `RoomObject` e `RelayQueueObject` usam identificadores (`request_id` / `grant_id`) com releitura do storage após cada RPC externo para evitar sobrescrita concorrente.
- Orientações nunca são persistidas em disco; o encaminhamento binário na rota de retransmissão ocorre inteiramente em memória.
- Ao desconectar explicitamente (confirmação em dois toques no iPhone: `Disconnect` -> `You sure?`), o controle envia um quadro `BYE` de 2 bytes pelo DataChannel e `disconnect` pelo WSS (janela de flush de 80 ms). Em quedas abruptas sem fechamento limpo (`1001`/`1005`/`1006`), o alarme de 8 s (`PEER_RECONNECT_TTL_MS`) encerra a sessão se o par não retornar.
- A fila FIFO (`RelayQueueObject`) é acionada **exclusivamente** para pares já autorizados em fallback WSS (`5` transmissões simultâneas, até `20` salas aguardando). O limite de turno de 5 minutos (com aviso 30 s antes) só ativa enquanto houver salas aguardando na fila.
