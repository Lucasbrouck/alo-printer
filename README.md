# Alô Printer

Esqueleto funcional e seguro para **impressão direta e silenciosa de etiquetas** a partir de aplicações web SaaS (PC local, outro PC, tablet ou celular), compatível com impressoras térmicas genéricas em **Windows, macOS e Linux**.

## Estrutura do projeto

```text
Alô printer/
├── shared/          # Contrato tipado (Zod) compartilhado entre Broker e Agent
├── broker/          # Print Broker API + WebSocket Gateway + Gerador PDF + ObjectStore AES-GCM
├── agent/           # Agente desktop (pareamento Device Flow, cofre DPAPI/Keychain, impressão silenciosa)
├── web-demo/        # Console SaaS de teste (multi-tenant, pareamento, fila e auditoria em tempo real)
├── tests/           # Suite E2E funcional e de segurança (sem imprimir papel físico)
├── ARCHITECTURE.md  # Blueprint de produção/escala (WAF, Redis/IoT Core, S3/KMS, Tauri, Ed25519)
└── package.json     # Workspace npm (TypeScript)
```

## Como rodar localmente

### 1. Instalar e compilar

```powershell
npm install
npm run build
```

### 2. Subir o Print Broker + Console Web

```powershell
npm run dev:broker
```

Abra no navegador:
- PC: `http://localhost:4000`
- Celular/Tablet (mesmo Wi-Fi): use o endereço `LAN/Cell` exibido no terminal (ex.: `http://192.168.1.50:4000`).

### 3. Subir o Agente Desktop

**Modo seguro (dry-run — não gasta etiqueta):**
```powershell
$env:ALO_PRINTER_DRY_RUN="1"
npm run dev:agent
```

**Modo impressão real (envia para a impressora de etiquetas escolhida):**
```powershell
$env:ALO_PRINTER_DRY_RUN="0"
npm run dev:agent
```

Na primeira execução, o agente exibirá um código de 6 dígitos (ex.: `K7M-4P2`).
No console web (`http://localhost:4000`), vá em **1. Parear Computador**, digite o código e dê um nome ao posto (ex.: `PC Estoque`).

### 4. Testar impressão
1. O agente envia automaticamente a lista real de impressoras instaladas no SO.
2. Em **2. Imprimir Etiqueta**, escolha o agente, a impressora, o tamanho da etiqueta e clique em **Imprimir Direto**.
3. Para testar **isolamento multi-tenant**, troque o seletor no topo para `Alô Chefia — Filial Centro`: os agentes da Matriz somem e tentativas cruzadas são bloqueadas com `403`.
4. Para testar o **kill-switch**, clique em **Revogar (Kill-Switch)** no cartão do agente.

## Rodar testes E2E e de segurança

```powershell
npm test
```

Todos os testes rodam com `dryRun: true` (nenhum papel físico é impresso) e validam:
- Criptografia real com **Windows DPAPI** (sem token em texto plano no disco)
- Fluxo completo: pareamento → descoberta real de impressoras → WebSocket → download único → validação `%PDF-` + `SHA-256` → limpeza do PDF temporário
- Bloqueio de replay em URL pré-assinada de uso único (`410`)
- Isolamento cross-tenant (`403`)
- Bloqueio de command injection / impressora não registrada (`400` no Broker e rejeição no Agent)
- Detecção de reuso de refresh token com revogação imediata (`401` + `SECURITY_REFRESH_REUSE`)
- Kill-switch administrativo (close code `4001`)
- Rate limit por impressora (`429`)
- Detecção inteligente de SO/arquitetura e download assinado (`/api/releases/latest`, `/api/releases/download/:platformKey`)
- Auto-update em segundo plano (`v0.1.0` → `v0.2.0`) com validação **Ed25519 + SHA-256** e aplicação automática ao reiniciar + backup de rollback
- Bloqueio de manifesto com assinatura Ed25519 inválida e bloqueio de binário adulterado no disco antes da aplicação
- Isolamento multi-tenant nos comandos remotos de suporte (`check-update` e `restart`)

## Distribuição pelo GitHub Releases + Auto-Update Assinado

1. **Gerar par de chaves Ed25519 (1 vez):**
   ```powershell
   npm run keys:updater
   ```
   - Salve a chave **privada** no GitHub Secret `UPDATER_ED25519_PRIVATE_KEY`.
   - Configure a chave **pública** em `UPDATER_ED25519_PUBLIC_KEY` (Broker) e `ALO_PRINTER_UPDATE_PUBLIC_KEY` (Agent).
2. **Publicar uma nova versão:**
   ```powershell
   git tag v0.2.0
   git push origin v0.2.0
   ```
   O workflow [release-agent.yml](.github/workflows/release-agent.yml) roda `build` + `npm test`, compila instaladores para **Windows (`.exe` sem Admin via Inno Setup)**, **macOS Apple Silicon/Intel (`.tar.gz` + `LaunchAgent`)** e **Linux (`.tar.gz` + `systemd --user`)**, gera `manifest.json`, assina com Ed25519 (`manifest.json.sig`) e publica no GitHub Releases.
3. **Conectar o Broker ao GitHub:**
   Defina `GITHUB_REPO=sua-org/seu-repo` (e `GITHUB_TOKEN` se for privado). O site passa a sugerir automaticamente o instalador certo para cada cliente via `/api/releases/latest`.
4. **Empacotar o bundle local do agente:**
   ```powershell
   npm run bundle:agent
   ```

## Variáveis de ambiente

### Broker
| Variável | Padrão | Descrição |
|---|---|---|
| `PORT` | `4000` | Porta HTTP/WS |
| `HOST` | `0.0.0.0` | Interface de escuta |
| `PUBLIC_BASE_URL` | auto | URL pública usada nas URLs assinadas (ex.: `https://print.seudominio.com`) |
| `JWT_SECRET` | aleatório | Segredo HS256 (obrigatório fixo em produção) |
| `BLOB_SIGNING_SECRET` | aleatório | Segredo HMAC das URLs assinadas |
| `BLOB_ENCRYPTION_KEY` | aleatório | Chave hex de 64 chars (AES-256-GCM) |
| `ACCESS_TOKEN_TTL_SEC` | `900` | TTL do access token (15 min) |
| `SIGNED_URL_TTL_SEC` | `60` | TTL da URL de download do PDF |
| `RATE_LIMIT_MAX_JOBS` | `30` | Máx. de jobs por minuto por impressora |
| `GITHUB_REPO` | vazio | `org/repo` para distribuir releases reais do GitHub |
| `GITHUB_TOKEN` | vazio | Token opcional (se o repo de releases for privado) |
| `UPDATER_ED25519_PUBLIC_KEY` | auto | Chave pública Ed25519 (PEM) para manifesto |
| `UPDATER_ED25519_PRIVATE_KEY` | auto | Chave privada Ed25519 (PEM) apenas em modo demo local |

### Agent
| Variável | Padrão | Descrição |
|---|---|---|
| `ALO_PRINTER_BROKER_URL` | `http://127.0.0.1:4000` | URL base do broker |
| `ALO_PRINTER_DATA_DIR` | `~/.alo-printer` | Diretório para o blob DPAPI (Windows) e updates |
| `ALO_PRINTER_DRY_RUN` | `0` | `1` para simular sem imprimir papel |
| `ALO_PRINTER_HOSTNAME` | `os.hostname()` | Nome do host reportado |
| `ALO_PRINTER_AUTO_UPDATE` | `1` | `0` para desativar checagem automática de updates |
| `ALO_PRINTER_UPDATE_PUBLIC_KEY` | vazio | Chave pública Ed25519 para verificar updates |
