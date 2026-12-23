# Alô Printer — Agente ESP32-S3 (ESC/POS & TSPL USB Host)

Firmware nativo em **C++ / PlatformIO** para transformar um **ESP32-S3** em uma "caixinha" dedicada de impressão direta plug-and-play para impressoras térmicas USB (**ESC/POS** genéricas ou **TSPL** como 4Barcode / Elgin L42 / Xprinter).

Suporta **dois targets**:
- **`lilygo-t-display-s3`** (com tela TFT 1.9" 170×320 — bancada/testes)
- **`esp32-s3-devkitc-1`** (sem tela / headless, duplo USB-C — produção barata!)

> **Branch local:** mantido exclusivamente na branch local `esp32-s3-local` (não enviado para o GitHub).

---

## Onboarding 100% pelo celular (sem precisar de tela!)

1. Ligue a plaquinha (na tomada / impressora). Ela cria o Wi-Fi **`AloPrinter-Setup`** (sem senha).
2. Conecte seu celular nesse Wi-Fi e abra **`http://192.168.4.1`** (ou aguarde o portal abrir sozinho).
3. Escolha o **Wi-Fi da loja**, digite a senha e toque em **"Conectar e Gerar Código"**.
   - *(Em "Opções avançadas", opcional, dá para ajustar a URL do Broker e escolher ESC/POS ou TSPL / Gap ou Contínuo.)*
4. O ESP32 conecta no Wi-Fi da loja **mantendo o portal aberto**, gera o código de 6 caracteres (**`K7M-4P2`**) no Alô Printer e mostra gigante no celular (com botão **"Copiar código"**).
5. Digite o código no painel do Alô Printer (PC ou celular). Assim que aprovar, a tela muda para **"Tudo pronto!"**, o ESP32 reinicia em modo normal e passa a imprimir **automaticamente na impressora dedicada** (`Impressora Dedicada (ESP32)`) — sem precisar escolher impressora em lugar nenhum.

---

## Como compilar e gravar

Pré-requisito: PlatformIO (`pio`) já está instalado nesta máquina.

```powershell
cd "c:\Users\lucas\Downloads\Alô printer\esp32-agent"

# Placa com tela (LilyGO T-Display-S3)
pio run -e lilygo-t-display-s3
pio run -e lilygo-t-display-s3 -t upload --upload-port COM11

# Placa barata sem tela (ESP32-S3-DevKitC-1 Dual USB-C)
pio run -e esp32-s3-devkitc-1
pio run -e esp32-s3-devkitc-1 -t upload
```

> **Dica (LilyGO T-Display-S3):** como o USB Host desativa o `USB_CDC_ON_BOOT` (`ARDUINO_USB_MODE=0`), para regravar na LilyGO segure **BOOT (GPIO 0)**, dê um toque em **RST**, solte o **BOOT** e rode o upload. Já no **ESP32-S3-DevKitC-1 Dual USB-C**, uma porta é dedicada a UART/gravação e a outra é USB OTG nativa direto na impressora — grava sem precisar apertar botão!

---

## Botões físicos

| Placa | Ação |
| :--- | :--- |
| **LilyGO T-Display-S3** — B1 (GPIO 0 / BOOT) toque curto | Imprime etiqueta de auto-teste USB |
| **LilyGO T-Display-S3** — B2 (GPIO 14) segurar 3s / 8s | Abre portal Wi-Fi / Factory reset |
| **Headless (DevKitC-1)** — BOOT (GPIO 0) toque curto | Imprime etiqueta de auto-teste USB |
| **Headless (DevKitC-1)** — BOOT (GPIO 0) segurar 5s / 10s | Abre portal Wi-Fi / Factory reset |

---

## Testando com o Broker local (no seu PC)

```powershell
# No diretório raiz do projeto:
$ip = (Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.InterfaceAlias -notmatch "Loopback" } | Select-Object -First 1).IPAddress
$env:PUBLIC_BASE_URL = "http://${ip}:4000"
npm run dev:broker
```

Depois, em "Opções avançadas" no portal do celular (ou em `include/secrets.h`), aponte a URL do Broker para `http://<IP_DO_PC>:4000`.
