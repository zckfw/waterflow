# ballninja

Jogo web de corte por movimento onde o iPhone atua como controle em tempo real na tela do computador ou tablet.

**Produção:** [https://ballninja.zckfw.workers.dev](https://ballninja.zckfw.workers.dev)

## Como usar

1. Abra [https://ballninja.zckfw.workers.dev](https://ballninja.zckfw.workers.dev) no computador ou tablet e leia o QR Code com o iPhone.
2. Digite na tela o código de 6 dígitos exibido no iPhone e toque em **Allow** no iPhone para liberar os sensores de movimento.
3. Segure **Hold to Slice** no iPhone enquanto move o aparelho para cortar os alvos e interagir com os botões na tela; use **Disconnect** no canto superior direito para encerrar.

## Documentação

A documentação técnica está organizada em [docs/](docs/README.md):

- [Arquitetura](docs/architecture.md) — camadas Rust/React, Durable Objects, Player Space e transporte WebRTC/WSS.
- [Protocolo](docs/protocol.md) — endpoints HTTP, mensagens JSON de controle, gatilho de corte e pacote binário de 24 bytes.
- [Segurança](docs/security.md) — modelo de ameaças, pareamento por código, rate limiting, cabeçalhos e privacidade de rede.
- [Desenvolvimento e Operação](docs/development.md) — setup local (`dev:iphone`), variáveis de configuração, testes e deploy.
