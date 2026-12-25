# Segurança e Privacidade

## 1. Modelo de Ameaças e Superfície de Ataque

O `ballninja` não possui contas de usuário, banco de dados permanente ou login. A superfície crítica consiste em:

1. **Sequestro de sala / injeção de comandos** por terceiros que tentem adivinhar IDs ou reutilizar links de convite.
2. **Abuso de cota / flood** em criação de salas, upgrades WebSocket e rajadas de mensagens em sockets abertos.
3. **Vazamento acidental de segredos** em histórico do navegador, cabeçalhos `Referer`, caches intermediários ou logs de aplicação.
4. **Uso indevido de permissões sensíveis** (câmera e sensores de movimento).

---

## 2. Controles Criptográficos e de Pareamento

| Controle | Implementação |
|---|---|
| **Geração de entropia** | `crypto.getRandomValues` (Web Crypto CSPRNG nativo da plataforma). `room_id`: 128 bits (`16 B`), `invite_secret`: 128 bits (`16 B`), `host_secret` e `controller_secret`: 192 bits (`24 B`). |
| **Código de 6 dígitos** | Amostragem uniforme por rejeição (`u32 < 4_294_000_000`) sem viés de módulo, entregue **apenas** ao iPhone (`pair_pending`). |
| **Comparação constante** | `constant_time_eq` aplicado na verificação de `host_secret`, `invite_secret`, `controller_secret` e do código de 6 dígitos. |
| **Uso único atômico** | `invite_secret` expira em 120 s e é marcado como consumido atomicamente no primeiro `auth_controller`. Nunca é aceito por `GET` nem consumido por prévia de link. |
| **Isolamento de fragmento** | O QR codifica `/c#<roomId>.<inviteSecret>`. O fragmento `#` não é enviado em requisições HTTP; o cliente limpa a URL imediatamente com `history.replaceState(null, '', '/c')` e mantém segredos apenas em memória RAM. |
| **Confirmação por código** | Fluxo **Confirm Pairing** (QR único + código de 6 dígitos exibido no iPhone): máximo de **5 tentativas por código** (`MAX_PAIR_VERIFY_ATTEMPTS`), até **3 reenvios** (`MAX_PAIR_RESENDS`) e janela de **90 s** por código (`PAIR_CONFIRM_TTL_MS`). Excesso de erros encerra a tentativa e desconecta o controle. |
| **Memória e expiração** | O código verificado é descartado da memória no controle ao confirmar; ao expirar o convite, o host exibe uma superfície neutra em vez de redesenhar o QR vencido. |
| **Limites de borda e sala** | Corpo JSON de `/renew` limitado a `1 024 B`; máximo de `6` sockets pendentes não autenticados por sala (`429`); `parseInviteUrl` rejeita URLs com credenciais ou query strings. |
| **Isolamento entre salas** | Cada sala é um Durable Object independente (`id_from_name(room_id)`), e `authorize_signal` / `authorize_relay_pose` verificam `room_id`, papel, `conn_id`, fase `Paired` e `route_gen` antes de encaminhar qualquer quadro (incluindo `trigger`). |

---

## 3. Proteção Contra Abuso e Limites

### 3.1 Rate limiting na borda (Cloudflare Rate Limiting)

Aplicado no Worker **antes** de instanciar ou acionar Durable Objects:

- `ROOM_CREATE_LIMITER`: `5` criações de sala / 60 s por `CF-Connecting-IP`.
- `CONNECT_LIMITER`: `10` upgrades WebSocket / 60 s por `CF-Connecting-IP`.
- `RENEW_LIMITER`: `5` renovações / 60 s por `room_id`.

Ao exceder qualquer limite, a API responde com `429 Too Many Requests` e `Retry-After: 60`. O cliente respeita a contagem regressiva sem entrar em loop automático.

> **Limitação conhecida da plataforma:** os contadores de rate limiting do Cloudflare Workers são aproximados por data center e a invocação do Worker ocorre antes da recusa; eles mitigam abuso comum, mas não garantem imunidade absoluta contra esgotamento de cota diária em ataque distribuído.

### 3.2 Controle de frequência por socket aberto

Cada conexão WebSocket possui dois baldes de tokens (`TokenBucket`) em memória (`SocketRateRegistry`):

- **Mensagens de controle JSON:** 15 msg/s (rajada de 30), fechando com `1008` após 12 violações.
- **Pacotes binários de pose (relay):** 22 Hz nominais (margem para jitter de 20 Hz, rajada de 15), descartando excesso e fechando com `1008` após 60 violações persistentes.

---

## 4. Cabeçalhos HTTP e Permissões do Navegador

Definidos em `frontend/public/_headers` (ativos estáticos) e `backend/src/infra/http.rs` (respostas `/api/*`):

- **`Content-Security-Policy`:** `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self' wss://ballninja.zckfw.workers.dev ws://127.0.0.1:8787 ws://localhost:8787; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'`.
- **`Permissions-Policy`:** `camera=(self), microphone=(), geolocation=(), accelerometer=(self), gyroscope=(self)` — microfone e localização bloqueados; câmera liberada apenas na própria origem para o leitor mascarado de QR no iPhone, com encerramento imediato das faixas (`track.stop()`) ao ler, falhar, cancelar, ocultar a aba ou desmontar.
- **`X-Frame-Options: DENY`**, **`X-Content-Type-Options: nosniff`** e **`Referrer-Policy: no-referrer`**.
- **Validação de `Origin`:** `POST /api/rooms`, `POST /api/rooms/:id/renew` e `GET /api/ws` exigem correspondência exata com a origem do Worker (túnel temporário `.trycloudflare.com` é aceito apenas quando o Worker local roda sobre `http://127.0.0.1` em desenvolvimento, nunca em produção HTTPS).

---

## 5. Privacidade de Rede e Política de Logs

- **WebRTC direto (STUN Cloudflare, sem TURN pago):** o tráfego de poses e gatilhos usa DTLS ponta a ponta entre os dois navegadores sem passar pelo Worker, mas a negociação ICE/STUN pode expor endereços IP locais ou públicos ao outro participante autorizado da sala.
- **Retransmissão WSS (fallback):** quando WebRTC não abre em 6 s ou falha, o servidor recebe e valida os pacotes de 24 bytes em memória apenas para encaminhá-los ao host da mesma sala.
- **Logs e persistência:** o código não registra em log QR Codes, convites, códigos de 6 dígitos, segredos, endereços IP, SDP, candidatos ICE ou amostras de sensores. Poses nunca são gravadas no SQLite do Durable Object.
