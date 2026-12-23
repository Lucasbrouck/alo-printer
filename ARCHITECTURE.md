# Arquitetura de Produção — Alô Printer (Escala SaaS)

Este documento mapeia cada componente implementado neste esqueleto para sua versão enterprise em produção.

## Visão geral

```text
[Web / Mobile / Tablet]
        │  HTTPS (OIDC / Session JWT do SaaS)
        ▼
[API Principal do SaaS] ──► [Fila/Broker: Redis Streams / NATS / SQS]
        │                                  │
        │ gera PDF no servidor             │ publica evento JSON (sem PDF)
        ▼                                  ▼
[S3 / GCS / R2 Privado]       [Print Gateway Isolado (print.seudominio.com)]
  KMS + Lifecycle 1h                 │   WSS (TLS 1.3) / SSE / MQTT+mTLS
                                     │   atrás de WAF + Load Balancer
                                     ▼
                              [Agente Desktop (Tauri / Rust)]
                                • zero portas abertas
                                • credencial no cofre do SO (DPAPI/Keychain)
                                • valida %PDF- + SHA-256
                                • apaga arquivo temporário imediatamente
                                     │
                                     ▼
                              [Impressora de Etiquetas USB / Rede / BT]
```

## Mapeamento MVP → Produção

| Camada | Neste repositório (MVP funcional) | Produção enterprise |
|---|---|---|
| **Identidade de usuário** | Header `X-Demo-Tenant-Token` | OIDC / JWT da sessão SaaS validando `tenant_id` e RBAC |
| **Identidade do agente** | OAuth Device Flow (`XXX-XXX`) + JWT 15m + Refresh rotativo com detecção de reuso | Mesmo fluxo + opção de **mTLS** (certificado X.509 por máquina) |
| **Armazenamento de credenciais** | Windows DPAPI / macOS Keychain / Linux `secret-tool` | Mesma camada (nativa no Tauri via `keyring`) |
| **Transporte** | WebSocket (`ws://`) com auth estrita no header `Authorization` do upgrade | `wss://` TLS 1.3 em subdomínio isolado (`print.seudominio.com`) — ou **AWS IoT Core (MQTT/TLS 443)** |
| **Plano de dados (PDF)** | `LocalEncryptedObjectStore` (AES-256-GCM em memória, URL HMAC 60s, uso único) | **S3 / GCS / R2 privado** + KMS + URL pré-assinada de 30–60s + Lifecycle 1h |
| **Barramento de eventos** | `InMemoryEventBus` | **Redis Pub/Sub / Streams** ou **NATS** para escalar múltiplos pods de gateway |
| **Banco de dados & auditoria** | `BrokerStore` em memória | **PostgreSQL** (dispositivos, jobs, log de auditoria append-only) |
| **Empacotamento Desktop** | Node.js/TypeScript CLI | **Tauri (Rust + UI leve, ~8 MB)** com System Tray, auto-start e **auto-update assinado (Ed25519)** |
| **Code Signing** | Não aplicável em dev | **Azure Trusted Signing** (Windows) + **Apple Developer ID / Notarization** (macOS) |

## Controles de segurança implementados já no esqueleto

1. **Zero portas abertas no cliente:** apenas conexão de saída para o Broker.
2. **Separação Plano de Controle × Plano de Dados:** o PDF nunca trafega dentro do WebSocket.
3. **Integridade ponta a ponta:** PDF gerado somente no servidor (zero upload arbitrário), assinado por `SHA-256` validado antes de enviar ao driver.
4. **Uso único e zero resíduo (LGPD):** URL de download é single-use (`410` em replay), o ciphertext é apagado imediatamente após leitura e o arquivo temporário no SO é removido no bloco `finally`.
5. **Anti-Command Injection:** nenhum comando monta string de shell; o nome da impressora deve dar match exato na lista enumerada pelo próprio SO (tanto no Broker quanto dentro do Agent).
6. **Defesa contra roubo de token:** `Authorization: Bearer` apenas no header (nunca query string), refresh token rotativo com detecção de reuso e revogação imediata da sessão (`SECURITY_REFRESH_REUSE`), e kill-switch em tempo real (close code `4001`).
7. **Isolamento Multi-Tenant:** todas as rotas de leitura, impressão e revogação validam `agent.tenantId === request.tenantId`.
8. **Proteção contra Thundering Herd & abuso:** reconexão com exponential backoff + jitter (±30%), TTL de jobs (5 min) e rate limit por impressora (`429`).

## Distribuição pelo GitHub & Ciclo de Auto-Update Seguro

1. **Build multi-OS automatizado (`.github/workflows/release-agent.yml`):**
   - Toda tag `v*.*.*` executa primeiro `build` + `npm test` (gate de qualidade/segurança).
   - Gera instaladores nativos em paralelo:
     - **Windows (`win32-x64`)**: bundle Node SEA + Inno Setup (`PrivilegesRequired=lowest`, zero UAC/Admin, auto-start em `HKCU\...\Run`, suporte a `/VERYSILENT /NORESTART /CLOSEAPPLICATIONS`).
     - **macOS (`darwin-arm64` / `darwin-x64`)**: bundle Node SEA + `LaunchAgent` plist (com suporte opcional a `APPLE_SIGNING_IDENTITY`).
     - **Linux (`linux-x64`)**: bundle Node SEA + unit `systemd --user`.
   - `scripts/sign-manifest.mjs` calcula o `SHA-256` e o tamanho de cada artefato e assina o `manifest.json` com a chave privada **Ed25519** guardada exclusivamente em GitHub Actions Secret (`UPDATER_ED25519_PRIVATE_KEY`).
2. **Download inteligente no SaaS:**
   - O frontend consulta `navigator.userAgentData` + `User-Agent` + heurística Apple Silicon (WebGL) e chama `GET /api/releases/latest?os=...&arch=...`.
   - Em dispositivos móveis/tablets, exibe orientação clara para instalar no PC ligado à impressora e imprimir remotamente.
3. **Auto-Update em 2 fases (zero interrupção durante impressão):**
   - **Fase 1 (em segundo plano):** o agente baixa `manifest.json` + `manifest.json.sig`, valida a assinatura **Ed25519** antes de confiar no JSON, baixa o artefato, valida tamanho e `SHA-256`, e prepara tudo em `<dataDir>/updates/staging/<versão>/` gravando `pending.json`.
   - **Fase 2 (na reinicialização):** `applyPendingUpdateOnStartup()` revalida **Ed25519 + SHA-256** no boot, move `current/` para `previous/` (rollback seguro) e promove a nova versão. Qualquer byte adulterado faz o agente descartar o pacote e recusar a atualização.

## Checklist para ir para produção

- [ ] Subir o Print Gateway em subdomínio isolado (`print.seudominio.com`) atrás de WAF/Cloudflare.
- [ ] Substituir `LocalEncryptedObjectStore` por bucket privado S3/R2/GCS com KMS e regra de lifecycle de 1 hora.
- [ ] Substituir `InMemoryEventBus` por Redis Pub/Sub ou NATS (ou adotar AWS IoT Core).
- [ ] Persistir dispositivos, jobs e auditoria no PostgreSQL.
- [ ] Trocar `X-Demo-Tenant-Token` pela autenticação real do seu SaaS.
- [ ] Empacotar o agente em Tauri (Rust) com instaladores `.msi`/`.dmg`/`.deb`, code signing e updater Ed25519 (chave privada em KMS/HSM no CI/CD).
- [ ] Adicionar telemetria Prometheus/OpenTelemetry: agentes online, latência job→printed, taxa de erro por driver/SO.
