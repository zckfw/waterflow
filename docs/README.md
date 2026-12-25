# Documentação Técnica — `ballninja`

Este diretório contém a documentação formal do projeto `ballninja`, cobrindo arquitetura, especificação de protocolo, modelo de segurança e operação em ambiente local e produção.

## Índice

| Documento | Escopo |
|---|---|
| [architecture.md](architecture.md) | Arquitetura em camadas (Rust/Wasm + React/TS), Durable Objects SQLite, motor do jogo 2D, controle Player Space e transporte WebRTC/WSS. |
| [protocol.md](protocol.md) | Contrato formal das rotas `/api/*`, mensagens JSON WebSocket, gatilho `trigger`, códigos de fechamento e layout binário de 24 bytes da orientação. |
| [security.md](security.md) | Modelo de ameaças, geração de segredos CSPRNG, proteção anti-abuso, cabeçalhos HTTP e privacidade de rede. |
| [development.md](development.md) | Pré-requisitos, estrutura de pastas, fluxo HTTPS local (`npm run dev:iphone`), variáveis de ambiente e checklist de deploy no Cloudflare Workers Free. |

## Convenções do Repositório

- **Código e interface:** 100% em inglês (identificadores, tipos, rotas, protocolo e textos de UI).
- **Comentários e documentação:** em português, objetivos e alinhados à implementação real.
- **Mesma origem:** o Worker Rust e os arquivos estáticos compilados pelo Vite são servidos sob a mesma origem HTTPS, sem API externa nem CDN de terceiros.
