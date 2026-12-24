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

---

## Modo Voz (Alô Voice — "Alexa da Alô" na LilyGO T-Display-S3)

Protótipo isolado no environment **`lilygo-t-display-s3-voice`** (`pioarduino` / Arduino-ESP32 v3.x + **microWakeWord `"Cibele"`** via TFLite Micro + `ESPMicroSpeechFeatures` + **Gemini Live Realtime `/ws/voice`**). Os targets de produção (`lilygo-t-display-s3` e `esp32-s3-devkitc-1`) continuam inalterados.

### Pinagem I2S (100% livre na LilyGO T-Display-S3)

| Módulo | Pino do Módulo | Pino LilyGO | Alimentação |
| :--- | :--- | :--- | :--- |
| **Microfone `INMP441`** (I2S0) | `SCK` / `WS` / `SD` | **GPIO 10** / **GPIO 11** / **GPIO 12** | `VDD` → **3V3**, `L/R` → **GND**, `GND` → **GND** |
| **Amplificador `MAX98357A`** (I2S1) | `BCLK` / `LRC` / `DIN` | **GPIO 16** / **GPIO 17** / **GPIO 18** | `VIN` → **5V**, `GND` → **GND** *(alto-falante 4Ω 3W nos bornes +/-)* |

> **Dica elétrica:** alimente a LilyGO e o `MAX98357A` na mesma fonte **5V ≥ 2A** e adicione um capacitor eletrolítico de **470µF–1000µF** nos 5V para o pico do alto-falante não derrubar o USB Host da impressora.

### 1. Subir o Broker com Gemini API

```powershell
# No diretório raiz do projeto:
$env:GEMINI_API_KEY = "SUA_CHAVE_AQUI"
$ip = (Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.InterfaceAlias -notmatch "Loopback" } | Select-Object -First 1).IPAddress
$env:PUBLIC_BASE_URL = "http://${ip}:4000"
npm run dev:broker
```

*(Variáveis opcionais: `GEMINI_MODEL`, `GEMINI_TTS_MODEL`, `GEMINI_TTS_VOICE`, `GEMINI_LIVE_MODEL`, `GEMINI_LIVE_VOICE`.)*

### 2. Compilar e gravar o firmware de voz (com Wake-Word `"Cibele"` embutido)

O modelo **`cibele.tflite`** (~61 KB, treinado localmente em PT-BR via `wakeword-trainer/`) já vai embutido diretamente em [`include/wakeword_model.h`](include/wakeword_model.h) — **não é mais necessário gravar `srmodels.bin`**.

```powershell
cd "c:\Users\lucas\Downloads\Alô printer\esp32-agent"
pio run -e lilygo-t-display-s3-voice
pio run -e lilygo-t-display-s3-voice -t upload --upload-port COM11
```

> **Acionamento:** diga **`"Cibele"`** ou dê um **toque curto no botão B2 (GPIO 14)** para iniciar a sessão **Realtime `gemini-live-1`** (`/ws/voice`). Um novo toque curto em B2 encerra a sessão (*segurar 3s continua abrindo o portal Wi-Fi e segurar 8s faz factory reset*). A partição `esp_sr_16.csv` foi mantida apenas para preservar o offset da NVS (`0x9000`) e manter o Wi-Fi/Broker já salvos na placa.
