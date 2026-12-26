# ballninja

Jogo web inspirado em Fruit Ninja onde o corte na tela do computador ou tablet é controlado em tempo real pelo giroscópio do iphone (em android também funciona, mas os testes foram feitos no IOS). Você pode jogar em [ballninja.zckfw.workers.dev](https://ballninja.zckfw.workers.dev).

## Como usar

1. Abra o site no computador ou tablet e escaneie o QR Code com o iPhone.
2. Digite na tela o código de 6 dígitos que aparece no iPhone e toque em **Allow** para liberar os sensores de movimento.
3. Segure **Hold to Slice** enquanto move o aparelho para cortar os alvos e selecionar os botões na tela. Quando quiser sair, toque em **Disconnect**.

## Documentação

Os detalhes técnicos ficam em [docs/](docs/README.md):

- [Arquitetura](docs/architecture.md): estrutura em Rust/React, Durable Objects, mapeamento do giroscópio e transporte WebRTC/WSS.
- [Protocolo](docs/protocol.md): rotas HTTP, mensagens WebSocket, gatilho de corte e pacote binário de 24 bytes.
- [Segurança](docs/security.md): pareamento por código, limites de requisição, cabeçalhos e privacidade de rede.
- [Desenvolvimento e Operação](docs/development.md): ambiente local, variáveis de configuração, testes e deploy.
