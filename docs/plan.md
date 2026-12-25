# waterflow — plano técnico

## Objetivo

Site único em `waterflow` onde um iPhone controla a orientação relativa de um celular 3D simples exibido na tela do computador. O pareamento começa exclusivamente por um QR provisório gerado localmente para cada convite, sem código manual, controle alternativo ou modo de demonstração.

## Arquitetura

- **Frontend (`frontend/`)**: React + Vite + TypeScript estrito, organizado em camadas:
  - `src/core/`: protocolo binário/JSON (`protocol.ts`), matemática de quaternions (`quaternion.ts`) e geração local de QR em SVG (`qr.ts`).
  - `src/services/`: captura e calibração de sensores (`sensors.ts`), cena CSS 3D por `ref` em `requestAnimationFrame` com SLERP (`phone3d.ts`), transporte WebRTC/WSS com fallback e controle de congestionamento (`transport.ts`, `hostSession.ts`, `controllerSession.ts`).
  - `src/ui/`: telas e componentes discretos em React (`ComputerView.tsx`, `ControllerView.tsx`, `PhoneBox3D.tsx`, `QrCodeSvg.tsx`).
- **Backend (`backend/`)**: Rust + `workers-rs` (`0.10.0`, `worker-build --release backend` -> `backend/build/index.js`) em arquitetura em camadas:
  - `src/domain/`: núcleo puro independente de Wasm (`protocol.rs`, `room.rs`, `queue.rs`), sem `unwrap()`/`expect()` em erros externos.
  - `src/infra/`: adaptadores Cloudflare Workers/Wasm (`env.rs`, `http.rs`, `room_do.rs` com `RoomObject` e `queue_do.rs` com `RelayQueueObject`, ambos SQLite `new_sqlite_classes` com WebSocket Hibernation API e alarmes).
  - `src/handlers.rs`: rotas HTTP/WS de `/api/*` (inclusive `/api/ws`), validação de `Origin`, `ratelimits` antes dos Durable Objects e `Cache-Control: no-store`.
  - `src/lib.rs`: entrypoint mínimo `#[event(fetch)]`, exportação das classes Durable Object e os 3 testes nativos de backend.
- **Static Assets + Mesma Origem**:
  - `wrangler.jsonc` serve `frontend/dist` com `run_worker_first: ["/api/*"]`, `not_found_handling: "single-page-application"`, cabeçalhos restritivos via `frontend/public/_headers` (CSP estrita, `Permissions-Policy` bloqueando câmera/microfone/localização, `Referrer-Policy: no-referrer`).

## Segurança, limites e privacidade

- Segredos gerados via CSPRNG da plataforma (`crypto.getRandomValues`, >= 128 bits) e comparados em tempo constante.
- Convite único (120 s) trafega apenas no fragmento da URL (`#<roomId>.<inviteSecret>`), limpo via `history.replaceState` e mantido somente em memória; nunca consumido por GET.
- Validação exata de `Origin`, autenticação na primeira mensagem WSS em prazo curto (5 s), consumo atômico do convite, confirmação visual por código curto (6 dígitos) sem campo de digitação.
- Rate limiting na borda (`5` salas/min/IP, `10` conexões/min/IP, `5` renovações/min/sala) retornando `429` + `Retry-After`, além de controle de taxa por socket aberto.
- WebRTC usa STUN da Cloudflare (`stun:stun.cloudflare.com:3478`, sem TURN pago): a negociação ICE pode revelar endereços de rede ao outro participante. Na rota de retransmissão WSS, o servidor vê as amostras de orientação em trânsito (nunca gravadas em disco ou logs).
- Logs não registram QR, convites, códigos, credenciais, IPs, SDP, candidatos ICE ou sensores.

## Ordem de execução

1. **Ambiente e skills locais**: conferir ferramentas, baixar skills verificadas de `cloudflare/skills` em `.agents/skills/` (fora do Git) e criar `.agents/skills/publish-once/SKILL.md`.
2. **Backend Rust + testes nativos**: implementar `protocol`, `room_logic`, `queue_logic`, adaptadores `RoomObject` e `RelayQueueObject`, `wrangler.jsonc` e exatamente 3 testes nativos (`pareamento`, `isolamento`, `fila`). Validar com `cargo test --locked` e `wrangler dev`.
3. **Frontend React + QR + transporte + sensores + 3D**: implementar tela do computador (`/`), controle iPhone (`/c`), WebRTC DataChannel (`ordered: false, maxRetransmits: 0`, 30 Hz), fallback WSS (20 Hz) com fila condicional, orientação intrínseca Z–X′–Y″ normalizada e modelo CSS 3D.
4. **Verificação integrada**: executar `npm run check` (`tsc`, `vite build`, `cargo test --locked`, `wrangler deploy --dry-run`) e checar no `wrangler dev` o upgrade WebSocket, as duas classes DO e a compatibilidade com o plano Free.
5. **Publicação única**: conferir conta Cloudflare (plano Free), realizar um único deploy manual, verificar a URL HTTPS, escrever `README.md` curto, criar `zckfw/waterflow` (se disponível) e fazer um commit e um push para `main`.
