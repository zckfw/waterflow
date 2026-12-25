# waterflow — plano técnico

## Objetivo

Site único em `waterflow` onde um iPhone controla a orientação relativa de um celular 3D simples exibido na tela do computador. O pareamento começa exclusivamente por um QR provisório gerado localmente para cada convite, sem código manual, controle alternativo ou modo de demonstração.

## Arquitetura

- **Frontend (`web/`)**: React + Vite + TypeScript estrito.
  - React gerencia apenas telas e estados discretos (`awaiting_pair`, `confirming_pair`, `paired_waiting_pose`, `active`, `invite_expired`, `session_ended`, `unavailable`).
  - Módulos isolados fora dos componentes: geração local de QR em SVG (`qr.ts`), captura e calibração de sensores (`sensors.ts`, `quaternion.ts`), transporte WebRTC/WSS com fallback e controle de congestionamento (`transport.ts`), protocolo binário/JSON (`protocol.ts`), e cena CSS 3D por `ref` em `requestAnimationFrame` com SLERP (`phone3d.ts`).
- **Backend (Rust + `workers-rs`)**:
  - Núcleo puro independente de Wasm: `protocol.rs`, `room_logic.rs`, `queue_logic.rs`, sem `unwrap()`/`expect()` em erros externos.
  - Adaptadores Wasm para Cloudflare Workers (`worker` `0.10.0`, `worker-build --release`, `cdylib` -> `build/worker/shim.mjs`):
    - Entrypoint HTTP/WS reservando `/api/*` (inclusive `/api/ws`), aplicando `ratelimits` antes de acionar Durable Objects e devolvendo `Cache-Control: no-store`.
    - `RoomObject` (um Durable Object por sala, SQLite `new_sqlite_classes`, WebSocket Hibernation API com anexos persistidos e alarmes de expiração).
    - `RelayQueueObject` (coordenador singleton exclusivo de vagas de retransmissão WSS, SQLite `new_sqlite_classes`, fila FIFO condicional com até 5 retransmissões simultâneas e 20 salas em espera).
- **Static Assets + Mesma Origem**:
  - `wrangler.jsonc` serve `web/dist` com `run_worker_first: ["/api/*"]`, `not_found_handling: "single-page-application"`, cabeçalhos restritivos via `web/public/_headers` (CSP estrita, `Permissions-Policy` bloqueando câmera/microfone/localização, `Referrer-Policy: no-referrer`).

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
