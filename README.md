# waterflow

Controle a orientação de um objeto 3D na tela do computador ou tablet usando os sensores de movimento do iPhone.

**Produção:** [https://waterflow.zckfw.workers.dev](https://waterflow.zckfw.workers.dev)

## Como usar

1. Abra [https://waterflow.zckfw.workers.dev](https://waterflow.zckfw.workers.dev) no computador ou tablet e leia o QR Code com o iPhone.
2. Digite no computador ou tablet o código de 6 dígitos exibido no iPhone e, em seguida, toque em **Allow** no iPhone para liberar os sensores de movimento.
3. Incline o iPhone para controlar a orientação em tempo real; use **Recalibrate** para recentralizar ou **Disconnect** para encerrar.

## Documentação

A documentação técnica está organizada em [docs/](docs/README.md):

- [Arquitetura](docs/architecture.md) — camadas Rust/React, Durable Objects, ciclo de vida e transporte WebRTC/WSS.
- [Protocolo](docs/protocol.md) — endpoints HTTP, mensagens JSON de controle e pacote binário de 24 bytes.
- [Segurança](docs/security.md) — modelo de ameaças, 2FA, rate limiting, cabeçalhos e privacidade de rede.
- [Desenvolvimento e Operação](docs/development.md) — setup local, variáveis de configuração, testes e deploy.
