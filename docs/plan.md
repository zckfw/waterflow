# waterflow — plano técnico

## Objetivo

Site único em `waterflow` onde um iPhone controla a orientação relativa de um celular 3D simples exibido na tela do computador. O pareamento começa exclusivamente por um QR provisório gerado localmente para cada convite, seguido por verificação em dois fatores no padrão Apple (aprovação + código de 6 dígitos no iPhone, digitação do código no computador), sem entrada manual de sala, controle alternativo ou modo de demonstração.

A interface do site e todo o código-fonte são escritos em inglês; comentários de código e documentação ficam em português.

## Arquitetura

- **Frontend (`frontend/`)**: React 19 + Vite 8 + TypeScript estrito, validado com Biome (`@biomejs/biome`), tipografia nativa `SF Pro` (iPhone/Mac) com fallback local self-hosted `@fontsource/inter` (Windows/Android, sem CDN externo) e leitor de QR local sob demanda via `jsqr`:
  - `src/core/`: protocolo binário/JSON (`protocol.ts`), matemática de quaternions (`quaternion.ts`) e geração local de QR em SVG (`qr.ts`).
  - `src/services/`: captura e calibração de sensores (`sensors.ts`), cena CSS 3D por `ref` em `requestAnimationFrame` com SLERP (`phone3d.ts`), transporte WebRTC/WSS com fallback, controle de congestionamento e encerramento imediato (`transport.ts`, `hostSession.ts`, `controllerSession.ts`).
  - `src/ui/`: telas e componentes discretos padronizados (`ComputerView.tsx`, `ControllerView.tsx`, `QrCodeCard.tsx`, `CodeInput6.tsx`, `QrCameraScanner.tsx`, `CountdownRing.tsx`, `PhoneBox3D.tsx`).
- **Backend (`backend/`)**: Rust + `workers-rs` (`0.10.0`, `worker-build --release backend` → `backend/build/index.js`) em arquitetura em camadas:
  - `src/domain/`: núcleo puro independente de Wasm (`protocol.rs`, `room.rs`, `queue.rs`), contendo todas as regras de pareamento em dois fatores (`pair_verify`, `pair_resend`, `pair_cancel`), isolamento, desconexão, alarme e fila sem `unwrap()`/`expect()` em erros externos.
  - `src/infra/`: adaptadores Cloudflare Workers/Wasm (`env.rs` com configuração tipada, CSPRNG e stubs DO; `http.rs` com cabeçalhos e respostas JSON/429; `sockets.rs` com helpers de WebSockets hibernáveis e rate limit por socket; `room_do.rs` com `RoomObject` e `queue_do.rs` com `RelayQueueObject`, ambos SQLite `new_sqlite_classes` com alarmes).
  - `src/handlers.rs`: rotas HTTP/WS de `/api/*` (inclusive `/api/ws`), validação de `Origin`, `ratelimits` antes dos Durable Objects e `Cache-Control: no-store`.
  - `src/lib.rs`: entrypoint mínimo `#[event(fetch)]`, exportação das classes Durable Object e os 3 testes nativos de backend.
- **Static Assets + Mesma Origem**:
  - `wrangler.jsonc` serve `frontend/dist` com `run_worker_first: ["/api/*"]`, `not_found_handling: "single-page-application"`, cabeçalhos restritivos via `frontend/public/_headers` (CSP estrita com `font-src 'self'`, `Permissions-Policy: camera=(self), microphone=(), geolocation=()` para o leitor mascarado embutido no iPhone, `Referrer-Policy: no-referrer`).

## Segurança, limites e saúde da conexão

- Segredos gerados via CSPRNG da plataforma (`crypto.getRandomValues`, >= 128 bits) e comparados em tempo constante.
- Convite único (120 s) trafega apenas no fragmento da URL (`#<roomId>.<inviteSecret>`), limpo via `history.replaceState` e mantido somente em memória; nunca consumido por GET.
- Validação exata de `Origin`, autenticação na primeira mensagem WSS em prazo curto (5 s), consumo atômico do convite, geração do código de 6 dígitos enviado exclusivamente ao iPhone (`pair_pending`), verificação em tempo constante no servidor com limite de 5 tentativas (`pair_verify`) e até 3 reenvios (`pair_resend`).
- Rate limiting na borda (`5` salas/min/IP, `10` conexões/min/IP, `5` renovações/min/sala) retornando `429` + `Retry-After`, além de controle de taxa por socket aberto.
- Health check de conexão: `disconnect` envia quadro `BYE` de 2 bytes pelo DataChannel e `disconnect` pelo WSS com janela de flush de 80 ms; no servidor, `relay_request` só concede vaga se ambos os participantes estiverem online, e quedas abruptas (`1001`/`1005`/`1006`) disparam alarme de 8 s para encerrar a sessão e liberar o computador sem precisar recarregar a página.
- WebRTC usa STUN da Cloudflare (`stun:stun.cloudflare.com:3478`, sem TURN pago): a negociação ICE pode revelar endereços de rede ao outro participante. Na rota de retransmissão WSS, o servidor vê as amostras de orientação em trânsito (nunca gravadas em disco ou logs).
- Logs não registram QR, convites, códigos, credenciais, IPs, SDP, candidatos ICE ou sensores.

## Próxima etapa (fora deste escopo)

- Simulação de água interativa e integrações futuras.
