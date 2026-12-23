# Especificação Técnica & UX — Alô Printer (Guia de Implementação)

> **Público-alvo:** Pedrito / Time de Engenharia (Frontend, Backend, Desktop & Infra)  
> **Versão de referência:** `v0.4.0` (**Tauri v2 + Rust nativo — zero Electron**)  
> **Repositório funcional:** https://github.com/Lucasbrouck/alo-printer  
> **Demo ao vivo (Broker + Console):** https://broker-production-8b375b1c.up.railway.app  
> **Releases assinadas (Windows, macOS, Linux):** https://github.com/Lucasbrouck/alo-printer/releases/latest

---

## 1. Objetivo e Premissas do Produto

O **Alô Printer** permite que qualquer cliente do SaaS imprima etiquetas diretamente em sua impressora térmica genérica (Elgin, Zebra, Argox, 4Barcode, Brother, Xprinter, etc.) **com 1 clique a partir do navegador**, sem abrir o diálogo de impressão do Chrome, **sem extensão**, **sem abrir portas no roteador/PC do cliente** e funcionando tanto no **computador local** quanto a partir de **celulares, tablets e outros PCs** da mesma conta.

### Decisões de arquitetura já validadas
- **Agente desktop com conexão de saída (`wss://`)** em vez de servidor `localhost` (elimina bloqueios de CORS / *Private Network Access*, evita CSRF local e habilita impressão remota via celular/tablet).
- **PDF no tamanho exato da etiqueta** gerado no servidor como formato padrão universal (funciona com qualquer marca/driver genérico sem programar ZPL/TSPL por fabricante). O contrato é extensível para `type: "raw"` (ZPL/TSPL) no futuro.
- **Separar Plano de Controle do Plano de Dados:** o PDF **nunca** trafega dentro do WebSocket.

---

## 2. Requisitos Críticos de UX (Zero Atrito para Usuários Leigos)

> [!IMPORTANT]
> Nosso usuário final é **leigo** (operador de estoque, cozinha, caixa). Cada fricção vira chamado no suporte. Os 6 pontos abaixo **não são opcionais**.

### 2.1 Visual bonito, simples e zero terminal
- **Proibido exibir janela preta de terminal.** O app deve ser uma janela nativa clara, limpa, com ícone próprio na barra de tarefas e perto do relógio (System Tray).
- **Linguagem 100% humana:** em vez de *"Tenant"*, *"Agent"*, *"Socket"* ou *"Refresh Token"*, use:
  - *"Computadores conectados"* / *"Esta loja"*
  - *"Tudo pronto para imprimir!"*
  - *"Reconectando automaticamente..."*
  - *"Escolha a impressora de etiquetas:"*

### 2.2 Detecção automática do SO/arquitetura no download
Ao clicar em "Baixar Alô Printer" no SaaS, o site deve sugerir **1 botão principal grande** já com o instalador certo para aquele dispositivo:
1. Ler `navigator.userAgentData?.getHighEntropyValues(['platform', 'architecture', 'bitness'])` (Chromium).
2. Fallback por `navigator.userAgent`.
3. Heurística WebGL (`WEBGL_debug_renderer_info` → `UNMASKED_RENDERER_WEBGL`) no Safari/Firefox do macOS para diferenciar **Apple Silicon (M1–M4)** de **Intel**.
4. **Se abrir no celular/tablet (iOS/Android):** exibir aviso amigável explicando que o app é instalado no **computador ligado à impressora** e que depois o celular imprime daqui normalmente.
5. Manter um link discreto *"Outras plataformas (Windows, macOS Apple Silicon/Intel, Linux)"* com checksum `SHA-256` copiável.
6. **Nunca servir arquivo fake/placeholder:** se o build no GitHub Actions ainda estiver compilando, mostrar *"Compilando no GitHub Actions..."* e retornar `HTTP 503` no download.

### 2.3 Configuração fácil — parear 1 única vez "pro resto da vida"
O usuário **NUNCA** deve precisar digitar código toda vez que abrir o app ou reiniciar o PC/servidor:
1. Na **1ª abertura**, o app mostra um código de 6 dígitos gigante (`K7M-4P2`) com 2 botões: **"Copiar código"** e **"Abrir painel no site"**, mais um guia de 3 passos curtos.
2. O usuário cola o código no painel da loja no SaaS e dá um nome (*ex.: "PC Estoque"*).
3. **As 3 regras obrigatórias para não perder o pareamento nunca mais:**
   - **No Desktop:** salvar `accessToken`, `refreshToken`, `agentId` e `label` no **cofre nativo do SO** (**Windows DPAPI**, **macOS Keychain**, **Linux `secret-tool`/libsecret**). Sobrevive a reinicialização do PC e a atualizações do app.
   - **No Backend (OBRIGATÓRIO em produção):** persistir `print_agents` e `print_agent_refresh_tokens` no **PostgreSQL**. *(No protótipo de demo eles ficam em memória — por isso um restart/deploy no Railway zera para "0 dispositivos".)*
   - **Renovação silenciosa:** `accessToken` curto (**15 min**) + `refreshToken` rotativo de longa duração (ou sem expiração fixa enquanto o dispositivo estiver ativo). O app renova em segundo plano sem pedir ação humana.
4. O código só volta a ser pedido se o **admin clicar em "Revogar"** no painel, o **usuário clicar em "Desconectar este computador"** (com modal de confirmação) ou houver **reuso suspeito de refresh token**.

### 2.4 Escolha da impressora de etiquetas no próprio app + teste 1-clique
- Mostrar dropdown **"Escolha a impressora de etiquetas:"** com todas as impressoras instaladas no SO.
- Salvar localmente em `<dataDir>/settings.json` (`Salvo ✓`).
- Sincronizar imediatamente com o backend via WebSocket (`agent.preferences` → `defaultLabelPrinter`).
- No SaaS, pré-selecionar automaticamente essa impressora com destaque (`★`).
- **Botão "Imprimir etiqueta de teste":** imprime localmente uma etiqueta `60×40mm` (`scaleMode: "noscale"`) — funciona até offline. Resolve 80% dos chamados de margem/tamanho de etiqueta no driver.

### 2.5 Segundo plano + inicialização automática + sem Admin
- **Card em destaque na tela conectada:** *"Pode fechar esta janela! O Alô Printer continua rodando em segundo plano perto do relógio para imprimir suas etiquetas automaticamente."* + botão **"Minimizar para segundo plano"**.
- Clicar no **`X`** apenas esconde a janela (`event.preventDefault(); win.hide()`), exibindo uma notificação única na bandeja do Windows. Só encerra se o usuário clicar com o botão direito no ícone perto do relógio → *"Encerrar Alô Printer"*.
- **Inicialização automática LIGADA por padrão** (com toggle visível para o usuário desativar se quiser):
  - Windows / macOS: `app.setLoginItemSettings({ openAtLogin: true, args: ["--hidden"] })`.
  - Linux: `~/.config/autostart/alo-printer.desktop` com `Exec="<bin>" --hidden`.
  - Quando aberto com `--hidden`, cria a janela com `show: false` (não interrompe o usuário ao ligar o PC).
- **Instalador Windows sem exigir Administrador / UAC:** NSIS `perMachine: false` (instala em `%LOCALAPPDATA%`).

### 2.6 Atualização automática transparente
- Checa novas versões em segundo plano (logo após iniciar com *jitter* e depois a cada **6 horas**).
- Valida assinatura **Ed25519** do manifesto + **SHA-256** e tamanho do artefato **antes** de preparar qualquer arquivo.
- **Nunca interrompe uma impressão em andamento.**
- Exibe aviso discreto quando houver versão pronta: *"Nova versão pronta! Será instalada ao reiniciar"* + botão opcional **"Atualizar e reiniciar agora"**.
- Na próxima abertura/reinício do app, revalida Ed25519 + SHA-256, faz backup para rollback e aplica automaticamente.

---

## 3. Arquitetura do Sistema

```mermaid
flowchart TD
  Web["SaaS Web / Celular / Tablet"] -->|"HTTPS (Sessão / OIDC do SaaS)"| API["API Principal do SaaS"]
  API -->|"1. Gera PDF no servidor"| S3["Object Storage Privado (S3 / R2 / GCS)\nKMS + Lifecycle 1h"]
  API -->|"2. Salva job"| PG[("PostgreSQL\n(Agentes, Tokens, Jobs, Auditoria)")]
  API -->|"3. Publica evento JSON (sem PDF)"| Redis["Redis Pub/Sub ou Streams"]
  Redis --> GW["Print Gateway Isolado\n(print.seudominio.com)"]
  GW -->|"WSS TLS 1.3 (só JSON)"| Agent["App Desktop Alô Printer\n(Zero portas abertas)"]
  Agent -->|"4. Baixa PDF (URL pré-assinada 60s, uso único)"| S3
  Agent -->|"5. Valida %PDF- + SHA-256\nImprime silencioso & apaga temp"| Printer["Impressora de Etiquetas\n(USB / Rede / BT)"]
  GH["GitHub Actions + Releases\n(Win / Mac ARM+Intel / Linux + Ed25519)"] -->|"Manifesto assinado"| GW
```

### Sequência de uma impressão ponta a ponta

```mermaid
sequenceDiagram
  participant U as Usuário (Web/Mobile)
  participant B as Print Broker + API
  participant S as Object Storage (Privado)
  participant A as App Alô Printer (PC)
  participant P as Impressora

  U->>B: POST /api/print-jobs (agentId, printerName?, label)
  B->>B: Valida tenant_id, impressora no allowlist e rate limit
  B->>B: Gera PDF exato (mm → pt) + calcula SHA-256
  B->>S: PUT PDF criptografado (TTL 1h)
  B-->>A: WS print.job { jobId, printerName, signedUrl (60s), sha256, copies, scaleMode }
  A-->>B: WS job.status "downloading"
  A->>S: GET signedUrl (Bearer token + HMAC + uso único)
  S-->>A: bytes PDF (apagado/consumido imediatamente)
  A->>A: Valida %PDF-, max 10MB e SHA-256
  A-->>B: WS job.status "printing"
  A->>P: Impressão silenciosa (SumatraPDF / CUPS lp)
  A->>A: Deleta arquivo PDF temporário (finally)
  A-->>B: WS job.status "printed"
```

---

## 4. Especificação Técnica do Backend

### 4.1 Infraestrutura recomendada
- **Microsserviço/subdomínio isolado:** `print.seudominio.com` atrás de WAF / Load Balancer (uma reconexão em massa de agentes não pode afetar a API principal).
- **Escala horizontal:** múltiplos pods stateless do Print Gateway conectados via **Redis Pub/Sub** (canais `agent:{agentId}:job`, `agent:{agentId}:revoke`, `agent:{agentId}:check_update`, `agent:{agentId}:restart`). *(Alternativa gerenciada: AWS IoT Core / MQTT over TLS 443 com mTLS.)*
- **Object Storage privado:** S3 / Cloudflare R2 / GCS com criptografia KMS e regra de *lifecycle* apagando PDFs automaticamente após **1 hora**.
- **Banco relacional:** **PostgreSQL** obrigatório em produção (ver schema abaixo).

### 4.2 Schema PostgreSQL (DDL de Produção)

```sql
-- 1. Sessões temporárias de pareamento (OAuth Device Flow - RFC 8628)
CREATE TABLE print_pairing_sessions (
  device_code        TEXT PRIMARY KEY,               -- token opaco longo (64 bytes)
  user_code          VARCHAR(16) NOT NULL UNIQUE,    -- formato XXX-XXX (alfabeto sem 0/O/1/I)
  hostname           VARCHAR(120) NOT NULL,
  platform           VARCHAR(40) NOT NULL,
  version            VARCHAR(40) NOT NULL,
  status             VARCHAR(16) NOT NULL DEFAULT 'pending', -- pending | approved | consumed
  approved_tenant_id VARCHAR(100),
  approved_label     VARCHAR(120),
  approved_by        VARCHAR(200),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at         TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_pairing_expires ON print_pairing_sessions (expires_at);

-- 2. Dispositivos/computadores pareados (persiste para sempre até revogação)
CREATE TABLE print_agents (
  agent_id              UUID PRIMARY KEY,
  tenant_id             VARCHAR(100) NOT NULL,
  label                 VARCHAR(120) NOT NULL,
  hostname              VARCHAR(120) NOT NULL,
  platform              VARCHAR(40) NOT NULL,
  arch                  VARCHAR(40),
  version               VARCHAR(40) NOT NULL,
  printers              JSONB NOT NULL DEFAULT '[]'::jsonb,
  default_label_printer VARCHAR(200),
  update_status         JSONB,
  online                BOOLEAN NOT NULL DEFAULT FALSE,
  last_seen_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at            TIMESTAMPTZ,
  revoke_reason         VARCHAR(200),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_agents_tenant ON print_agents (tenant_id);

-- 3. Refresh tokens rotativos (guarda somente SHA-256; nunca token puro!)
CREATE TABLE print_agent_refresh_tokens (
  token_hash  CHAR(64) PRIMARY KEY,
  agent_id    UUID NOT NULL REFERENCES print_agents(agent_id) ON DELETE CASCADE,
  used_at     TIMESTAMPTZ,                 -- preenchido ao rotacionar; se reapresentado -> revoga agente!
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_refresh_agent ON print_agent_refresh_tokens (agent_id);

-- 4. Fila e histórico de jobs de impressão
CREATE TABLE print_jobs (
  job_id       UUID PRIMARY KEY,
  tenant_id    VARCHAR(100) NOT NULL,
  agent_id     UUID NOT NULL REFERENCES print_agents(agent_id),
  printer_name VARCHAR(200) NOT NULL,
  copies       INT NOT NULL CHECK (copies BETWEEN 1 AND 50),
  scale_mode   VARCHAR(16) NOT NULL DEFAULT 'noscale', -- noscale | fit
  sha256       CHAR(64) NOT NULL,
  status       VARCHAR(24) NOT NULL, -- queued | dispatched | downloading | printing | printed | failed | expired
  title        VARCHAR(120) NOT NULL,
  width_mm     NUMERIC(6,2) NOT NULL,
  height_mm    NUMERIC(6,2) NOT NULL,
  created_by   VARCHAR(200) NOT NULL,
  error        TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at   TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_jobs_tenant_created ON print_jobs (tenant_id, created_at DESC);

-- 5. Log de auditoria append-only (NUNCA armazenar bytes de PDF)
CREATE TABLE print_audit_logs (
  id         UUID PRIMARY KEY,
  tenant_id  VARCHAR(100) NOT NULL,
  actor      VARCHAR(200) NOT NULL,
  action     VARCHAR(80) NOT NULL,
  agent_id   UUID,
  job_id     UUID,
  meta       JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_audit_tenant_created ON print_audit_logs (tenant_id, created_at DESC);
```

### 4.3 Contratos REST API

> [!NOTE]
> No protótipo usa-se o header `X-Demo-Tenant-Token`. Em produção, substituir pela sessão/JWT/OIDC real do SaaS e derivar `tenant_id` **exclusivamente** do token autenticado (nunca confiar no payload do cliente).

#### Pareamento e Tokens (Agent — sem auth de usuário, com rate limit por IP)
| Método | Rota | Payload | Resposta |
|---|---|---|---|
| `POST` | `/api/agents/pair/init` | `{ hostname, platform, version }` | `201 { deviceCode, userCode, expiresInSec: 300, pollIntervalSec: 2 }` |
| `POST` | `/api/agents/pair/poll` | `{ deviceCode }` | `202 { status: "pending" }` · `410` expirado · `200 { status: "approved", agentId, tenantId, label, accessToken, accessTokenExpiresAt, refreshToken }` |
| `POST` | `/api/agents/token/refresh` | `{ refreshToken }` | `200` novo par rotativo · `401 REFRESH_REUSE_REVOKED` (se token já usado: **revoga o dispositivo e fecha o socket!**) · `403` revogado |

#### Operação & Gestão Multi-Tenant (Usuário autenticado no SaaS)
| Método | Rota | Descrição |
|---|---|---|
| `POST` | `/api/agents/pair/approve` | `{ userCode, label }` — aprova o código e vincula o PC ao `tenant_id` do usuário |
| `GET` | `/api/agents` | Lista somente os dispositivos do `tenant_id` (inclui `online`, `printers`, `defaultLabelPrinter`, `updateStatus`, `version`) |
| `POST` | `/api/agents/:agentId/check-update` | Publica `agent.check_update` para checagem imediata |
| `POST` | `/api/agents/:agentId/restart` | Publica `agent.restart` (agente aguarda jobs ativos antes de reiniciar) |
| `POST` | `/api/agents/:agentId/revoke` | **Kill-switch imediato:** grava `revoked_at` e publica `agent.revoked` (fecha WS com código `4001`) |
| `POST` | `/api/print-jobs` | `{ agentId, printerName?, copies: 1..50, scaleMode: "noscale"\|"fit", label }`. Se `printerName` omitido, usa `agent.default_label_printer`. Valida tenant (`403`), allowlist exato da impressora (`400`) e rate limit por impressora (`429`) |
| `POST` | `/api/print-jobs/preview-pdf` | **Fallback automático** quando nenhum agente estiver online: devolve `application/pdf` direto para download/abertura |
| `GET` | `/api/print-jobs` | Lista jobs do tenant |
| `GET` | `/api/audit-logs` | Lista auditoria do tenant |

#### Plano de Dados (Download do PDF pelo Agente)
| Método | Rota | Regras de Segurança |
|---|---|---|
| `GET` | `/api/blobs/:jobId?exp=...&sig=...` | Exige **HMAC válido + não expirado (60s) + header `Authorization: Bearer <agentAccessToken>`** pertencente ao mesmo `agentId` e `tenantId` do job. Consumo **atômico de uso único** (segunda tentativa retorna `410 Gone`). Retorna `X-Content-SHA256` e `Cache-Control: no-store`. |

#### Distribuição de Instaladores & Auto-Update (Público)
| Método | Rota | Descrição |
|---|---|---|
| `GET` | `/api/releases/latest?os=...&arch=...` | Retorna `{ status: "ready"\|"building", version, source, recommended, artifacts[], publicKeyPem }` |
| `GET` | `/api/releases/manifest.json` | Manifesto canônico raw (`Cache-Control: no-cache`) |
| `GET` | `/api/releases/manifest.json.sig` | Assinatura Ed25519 em Base64 (`text/plain`, `Cache-Control: no-cache`) |
| `GET` | `/api/releases/download/:platformKey` | `platformKey ∈ win32-x64 \| darwin-arm64 \| darwin-x64 \| linux-x64`. Em modo GitHub faz `302` para o asset oficial; se ainda estiver compilando retorna `503` |

### 4.4 Protocolo WebSocket (`/ws/agent`)

- **Auth obrigatória no HTTP Upgrade:** exclusivamente via header `Authorization: Bearer <accessToken>`. **Nunca** aceitar token em query string (vaza em logs de proxy/CDN).
- Rejeitar com `401 Unauthorized` / `403 Forbidden` antes de completar o upgrade.
- **Códigos de fechamento customizados:**
  - `4001`: dispositivo revogado (agente **para** de reconectar e limpa o cofre local).
  - `4002`: substituído por nova conexão do mesmo `agentId`.
  - `4003`: token expirado (agente rotaciona refresh token e reconecta).

**Mensagens Agent → Broker:**
| `type` | Campos |
|---|---|
| `agent.hello` | `version, hostname, platform, arch?, printers[], defaultLabelPrinter?, updateStatus?` |
| `agent.printers` | `printers[], defaultLabelPrinter?` |
| `agent.preferences` | `defaultLabelPrinter (string \| null)` |
| `job.status` | `jobId, status ("downloading" \| "printing" \| "printed" \| "failed"), error?` |
| `agent.update_status` | `updateStatus { state, currentVersion, stagedVersion?, lastCheckedAt?, error? }` |
| `ping` | `ts` (a cada 25s) |

**Mensagens Broker → Agent:**
| `type` | Campos |
|---|---|
| `broker.welcome` | `agentId, tenantId, label, serverTime` |
| `print.job` | `jobId, printerName, downloadUrl, sha256, copies, scaleMode, expiresAt` |
| `agent.revoked` | `reason` |
| `agent.check_update` | *(sem payload)* |
| `agent.restart` | `reason?` |
| `pong` | `ts` |

### 4.5 Geração de PDF Server-Side
- Converter milímetros para pontos PostScript: `pt = mm * 72 / 25.4`, **`margin: 0`**, página no tamanho exato da etiqueta (`60×40mm`, `100×50mm`, `50×30mm`, `100×150mm`).
- Layout monocromático de alto contraste (cabeças térmicas não reproduzem bem cinza/gradientes).
- **Segurança:** gerar PDF apenas no servidor a partir de campos estruturados validados (Zod) — jamais aceitar upload arbitrário de PDF do usuário.

---

## 5. Especificação Técnica do Frontend Web (Integração no SaaS)

1. **Card/Modal "Configurar Impressão Direta" (Download Inteligente)**
   - Detectar OS/arch no cliente e chamar `GET /api/releases/latest?os=...&arch=...`.
   - Mostrar 1 CTA principal grande (*"Baixar para Windows (64-bit) — v0.3.0"*).
   - Se `status === "building"`, mostrar botão *"Acompanhar build no GitHub"* e re-consultar a cada 15s.
   - Se `isMobile === true`, mostrar orientação clara de que a instalação é no PC da impressora.
2. **Pareamento (dentro de Configurações → Impressoras)**
   - Campo para código de 6 dígitos (`XXX-XXX`) + nome amigável da estação (*"Caixa 1"*, *"Estoque"*).
   - Lista de computadores da loja com: status Online/Offline, versão, `★ Impressora de etiquetas padrão`, badge de atualização pronta e botões **Checar Atualização**, **Reiniciar** e **Desconectar**.
3. **Botão "Imprimir Etiqueta" nas telas operacionais**
   - Checa se existe agente online com `defaultLabelPrinter`.
   - Se **sim**: envia `POST /api/print-jobs` em 1 clique e mostra toast com feedback (`Enviado → Imprimindo → Impressa`).
   - Se **não** (offline ou ainda não instalado): cai automaticamente no **fallback PDF** (`POST /api/print-jobs/preview-pdf`) sem travar a operação do cliente.
4. **Botão "Etiqueta de Teste (Alinhamento)"** disponível tanto no painel web quanto no app desktop.

---

## 6. Especificação Técnica do App Desktop (**Tauri v2 + Rust Nativo**)

### 6.1 Por que Tauri v2 (Rust) — já migrado na `v0.4.0`
- **Instalador ultra-leve:** ~8–12 MB (vs ~91 MB no Electron) e **~25 MB de RAM** em segundo plano.
- **Zero janela preta de terminal:** `#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]` + `CREATE_NO_WINDOW` (`0x08000000`) em comandos Windows.
- **Segurança máxima por padrão:**
  - Sem Node.js no desktop; comunicação UI ↔ Rust via `window.__TAURI__.core.invoke` + capability mínima (`tauri-app/src-tauri/capabilities/default.json`).
  - CSP restritivo: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'`.
  - `tauri-plugin-single-instance` (clicar no atalho novamente apenas foca a janela existente).
  - `tauri-plugin-autostart` com `["--hidden"]` (abre silenciosamente perto do relógio ao ligar o PC).
  - `tauri-plugin-opener` (abre links externos no navegador padrão do SO).

### 6.2 Armazenamento local
- **Sensíveis** (`agentId`, `tenantId`, `label`, `accessToken`, `refreshToken`): cofre nativo do SO via crate `keyring`:
  - Windows: **DPAPI / Windows Credential Manager** (`windows-native`).
  - macOS: **Keychain** (`apple-native`).
  - Linux: **`secret-tool`** (`libsecret` via `stdin`) com fallback `0600`.
- **Não sensíveis** (`selectedLabelPrinter`, `autoStartEnabled`): `<dataDir>/settings.json`.

### 6.3 Motor de impressão silenciosa cross-platform
- **Windows:** `SumatraPDF-3.4.6-32.exe` empacotado em `resources/SumatraPDF-3.4.6-32.exe` via `tauri.windows.conf.json`. Resolvido em `resource_dir`, invocado com `CREATE_NO_WINDOW`, `-print-to <printer> -silent -print-settings noscale,<copies>x`.
- **macOS / Linux:** CUPS nativo via `Command::new("lp").args(["-d", printer, "-n", &copies, "-o", "fit-to-page=false", pdf_path])`.
- **Defesas obrigatórias antes de imprimir:**
  1. Match exato de `printerName` contra a lista real retornada pelo SO (anti-*command/flag injection*).
  2. Nunca concatenar strings em shell — usar sempre array de argumentos (`execFile`).
  3. Validar magic header **`%PDF-`**, limite de tamanho (**10 MB**) e hash **`SHA-256`** exato.
  4. Gravar temp em `os.tmpdir()` com modo `0600` e **apagar no bloco `finally`**.

### 6.4 Auto-Updater em 2 fases (Ed25519 + SHA-256 + Rollback)
1. **Fase 1 — Em segundo plano:**
   - Busca `manifest.json` + `manifest.json.sig` (`Cache-Control: no-cache`).
   - Verifica assinatura **Ed25519** dos bytes raw **antes** de fazer `JSON.parse()`.
   - Compara SemVer; se for mais nova, baixa o instalador da plataforma atual, valida tamanho e **`SHA-256`**.
   - Grava em `<dataDir>/updates/staging/<versão>/` + `pending.json` de forma atômica (write `.tmp` → rename).
   - Emite `agent.update_status` = `staged_for_restart`.
2. **Fase 2 — Na inicialização / reinício:**
   - `applyPendingUpdateOnStartup()` **revalida Ed25519 + SHA-256 + tamanho** no disco.
   - Se qualquer byte tiver sido adulterado, apaga o staging e recusa aplicar.
   - Move `current/` → `previous/` (rollback seguro) e promove o novo arquivo.
   - No Windows empacotado, dispara o instalador NSIS em modo silencioso (`/S`, *detached*) e encerra o app para o instalador atualizar e reabrir.

---

## 7. Pipeline CI/CD, GitHub Releases & Code Signing

### 7.1 Workflow multiplataforma (`.github/workflows/release-agent.yml`)
Disparado por tag `git tag v0.5.0 && git push origin v0.5.0`:
1. **`verify` (gate obrigatório):** `npm ci` → `npm run build` → `npm test` (14 testes Node E2E) → `cargo test` (testes unitários Rust de Ed25519, SemVer e PDF).
2. **`build-installers` (matriz paralela):**
   - `windows-latest` → `alo-printer-setup-win32-x64.exe` (NSIS `currentUser` sem Admin + `SumatraPDF`)
   - `macos-15-intel` → `alo-printer-darwin-arm64.dmg` (`aarch64-apple-darwin`) e `alo-printer-darwin-x64.dmg` (`x86_64-apple-darwin`)
   - `ubuntu-latest` → `alo-printer-linux-x64.AppImage`
   - *Nota importante:* ícones nativos (incluindo `.icns` do macOS) são gerados no CI via `npx @tauri-apps/cli@2 icon tauri-app/src-tauri/icons/icon.png`.
   - *Nota importante do `Dockerfile`:* usar `npm ci --workspace=shared --workspace=broker --include-workspace-root` no stage `builder` e `npm ci --omit=dev --workspace=shared --workspace=broker` no stage `runner`.
3. **`publish-release`:** gera `manifest.json` com `SHA-256` e tamanho de cada artefato, assina com `${{ secrets.UPDATER_ED25519_PRIVATE_KEY }}` (`manifest.json.sig`) e publica no GitHub Releases.

### 7.2 Assinatura de código em produção (reduz atrito de instalação a zero)
- **Windows:** contratar **Azure Trusted Signing** (ou certificado EV) e configurar no passo do `electron-builder` — remove o alerta *"O Windows protegeu o computador"* (SmartScreen).
- **macOS:** configurar **Apple Developer ID** + **Notarization** (`APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`) — remove o bloqueio do Gatekeeper.
- **Chave Ed25519 do updater:** a chave **privada** nunca entra no repo nem em máquina de dev — vive exclusivamente em GitHub Actions Secret (ou KMS/HSM).

### 7.3 Variáveis de ambiente obrigatórias em produção (Broker)
| Variável | Obrigatória | Descrição |
|---|---|---|
| `PORT` | Sim | Porta HTTP/WS (ex.: `4000`) |
| `HOST` | Sim | `0.0.0.0` |
| `PUBLIC_BASE_URL` | Sim | URL pública HTTPS (ex.: `https://print.seudominio.com`) |
| `GITHUB_REPO` | Sim | `org/repo` dos instaladores oficiais |
| `GITHUB_TOKEN` | Se repo privado | Token read-only para consultar Releases |
| `UPDATER_ED25519_PUBLIC_KEY` | Sim | Chave pública Ed25519 (PEM com `\n`) |
| `JWT_SECRET` | Sim | Segredo HS256 (64 hex aleatório) |
| `BLOB_SIGNING_SECRET` | Sim | Segredo HMAC das URLs assinadas (64 hex aleatório) |
| `BLOB_ENCRYPTION_KEY` | Sim | Chave AES-256-GCM (64 hex aleatório) |
| `DATABASE_URL` | Sim (prod) | String de conexão PostgreSQL |
| `REDIS_URL` | Sim (multi-pod) | Redis Pub/Sub para escalar gateways |

---

## 8. Checklist de Segurança & 14 Testes Obrigatórios na CI

A suíte automatizada deve validar **todos** os cenários abaixo (em modo `dryRun: true`, sem gastar papel físico):

1. Criptografia real do cofre nativo (Windows DPAPI) — zero tokens em texto plano no disco.
2. Pareamento completo + descoberta real de impressoras + impressão E2E + exclusão do PDF temporário.
3. URL assinada de uso único rejeita replay com `410`.
4. Isolamento cross-tenant bloqueia impressão em agente de outra loja (`403`).
5. Bloqueio de *command injection* / impressora não registrada no Broker (`400`) e no Agent.
6. Reuso de refresh token revoga o dispositivo imediatamente e audita `SECURITY_REFRESH_REUSE`.
7. Kill-switch administrativo fecha WebSocket com código `4001` e bloqueia novos jobs (`409`).
8. Rate limit por impressora retorna `429`.
9. Detecção de SO/arch (Windows, macOS Apple Silicon, Linux, Mobile) + assinatura Ed25519 válida do manifesto.
10. Auto-updater faz staging silencioso (`v0.1.0` → `v0.2.0`) e aplica ao reiniciar com backup de rollback.
11. Auto-updater rejeita manifesto com assinatura Ed25519 adulterada.
12. Auto-updater rejeita artefato corrompido/adulterado no disco ao reiniciar (`sha256_mismatch`).
13. Comandos remotos `check-update` e `restart` respeitam isolamento cross-tenant (`403` vs `200`).
14. `defaultLabelPrinter` escolhido no app sincroniza com o Broker e permite imprimir omitindo `printerName`.

---

## 9. Mapa do Código de Referência (`Lucasbrouck/alo-printer`)

| Camada | Arquivo de Referência | Responsabilidade |
|---|---|---|
| Contrato compartilhado | `shared/src/protocol.ts` | Schemas Zod de REST e WebSocket + códigos `4001/4002/4003` |
| Releases & Crypto | `shared/src/releases.ts` | `detectRecommendedPlatform`, `compareSemver`, Ed25519 sign/verify |
| Servidor HTTP + API | `broker/src/server.ts` | Rotas REST, headers de segurança, isolation, rate limit, download |
| Gateway WebSocket | `broker/src/wsGateway.ts` | Upgrade auth via header, eventos `agent.*` / `job.status` |
| Estado & Tokens | `broker/src/store.ts` | Device flow, rotação/reuso de refresh token *(trocar por PostgreSQL)* |
| Armazenamento PDF | `broker/src/objectStore.ts` | AES-256-GCM uso único *(trocar por S3/R2/GCS + KMS)* |
| Barramento | `broker/src/eventBus.ts` | Pub/Sub desacoplado *(trocar por Redis/NATS)* |
| Gerador de Etiquetas | `broker/src/labelGenerator.ts` | PDF exato em mm monocromático (`pdfkit`) |
| Distribuição Releases | `broker/src/releases.ts` | Proxy/redirect GitHub Releases + estado `building` |
| Cliente Agente | `agent/src/client.ts` | Conexão outbound WS, backoff+jitter, jobs, preferências, hooks GUI |
| Cofre do SO | `agent/src/vault.ts` | Windows DPAPI (`stdin`), macOS Keychain, Linux `secret-tool` |
| Impressão Silenciosa | `agent/src/printers.ts` | Allowlist OS, `SumatraPDF` (`extraResources`), CUPS `lp` |
| Auto-Updater | `agent/src/updater.ts` | Staging + revalidação Ed25519/SHA-256 no boot + rollback |
| App Desktop (Tauri Main) | `tauri-app/src-tauri/src/main.rs` | Janela Tauri v2, System Tray, autostart `--hidden`, 12 comandos IPC |
| Core Agente (Rust) | `tauri-app/src-tauri/src/agent.rs` | Device Flow, WS outbound (`rustls`), backoff+jitter, jobs, preferências |
| Cofre do SO (Rust) | `tauri-app/src-tauri/src/vault.rs` | `keyring` (Windows DPAPI, macOS Keychain) + Linux `secret-tool` |
| Impressão & Etiqueta Teste | `tauri-app/src-tauri/src/printers.rs` | Allowlist OS, `SumatraPDF`, CUPS `lp`, PDF `60×40mm` zero-dep |
| Auto-Updater (Rust) | `tauri-app/src-tauri/src/updater.rs` | Ed25519 (`ed25519-dalek`) + SHA-256 + staging + rollback |
| Config & Settings | `tauri-app/src-tauri/src/config.rs` | URL/chave pública pinadas + `settings.json` |
| Interface Amigável | `tauri-app/ui/` | Telas de pareamento, impressora padrão, teste, segundo plano |
| Config Tauri & Windows | `tauri-app/src-tauri/tauri.conf.json` | CSP restrito, NSIS `currentUser` (`PortugueseBR`), `resources` |
| CI/CD Releases | `.github/workflows/release-agent.yml` | Verify (Node + `cargo test`) + Build 4 OS + Ed25519 + GitHub Release |
| Assinador de Manifesto | `scripts/sign-manifest.mjs` | Gera `manifest.json` + `manifest.json.sig` |
| Gerador de Ícones | `scripts/generate-icons.mjs` | Gera ícones Tauri (`icon.png` 512px, `128px`, `32px`, `icon.ico`) |
| Testes E2E & Segurança | `tests/e2e.test.ts` | 14 testes automatizados cobrindo todo o fluxo |
