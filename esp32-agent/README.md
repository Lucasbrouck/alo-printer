# Alô Printer — Agente ESP32-S3 (LilyGO T-Display-S3)

Firmware nativo em **C++ / PlatformIO** para transformar uma **LilyGO T-Display-S3** em uma "caixinha" de impressão direta plug-and-play para impressoras térmicas USB (**ESC/POS** genéricas ou **TSPL** como 4Barcode / Elgin L42 / Xprinter).

> **Branch local:** este projeto está mantido exclusivamente na branch local `esp32-s3-local` (não enviado para o GitHub).

---

## Como funciona (Arquitetura)

1. O **Broker** renderiza a etiqueta em **bitmap P&B 1-bit (203 DPI)** com acentos em português perfeitos e código de barras nítido, embrulhado em:
   - **ESC/POS (`GS v 0`)** — com modo `gap` (`GS FF`) para etiquetas pré-cortadas ou `continuous` (`ESC d 3` + corte) para rolo contínuo/cupom.
   - **TSPL (`BITMAP`)** — ideal para etiquetas com sensor de gap em 4Barcode / Elgin L42 / Xprinter.
2. O **ESP32-S3** mantém **zero portas abertas**: conecta apenas de saída via `wss://` (ou `ws://` na LAN local), autentica com **OAuth Device Flow (`XXX-XXX`)** + rotação de refresh token em NVS, baixa o blob assinado de uso único, valida **SHA-256** (`mbedtls`) e envia os bytes direto para a impressora via **ESP-IDF USB OTG Host (`usb/usb_host.h`)**.

---

## Atenção importante: Alimentação USB OTG na LilyGO T-Display-S3

A LilyGO T-Display-S3 possui **apenas 1 porta USB-C**. Quando ela funciona como **USB Host** ligada na impressora:

- **Para gravar o firmware:** ligue o USB-C normalmente no PC.
- **Para testar com a impressora USB:** use um adaptador/cabo **USB-C OTG com alimentação externa (cabo Y)** OU alimente a placa via **bateria LiPo (conector JST)** / **pino `5V` + `GND`** enquanto o USB-C vai no adaptador OTG para a impressora.
- A maioria das impressoras térmicas tem fonte própria (24V), então o ESP32-S3 não precisa alimentar o motor de impressão — apenas a lógica USB.

---

## Como compilar e gravar

Pré-requisito: PlatformIO (`pio`) já está instalado nesta máquina.

```powershell
cd "c:\Users\lucas\Downloads\Alô printer\esp32-agent"

# Compilar
pio run

# Gravar na placa (plugada na USB-C do PC)
pio run -t upload
```

> **Dica:** como o modo USB Host desativa o `USB_CDC_ON_BOOT` (`ARDUINO_USB_MODE=0`), para gravar novamente na placa pode ser necessário segurar o botão **BOOT (GPIO 0)**, dar um toque em **RST**, soltar o **BOOT** e rodar `pio run -t upload`.

---

## Configuração inicial (1ª vez)

### Opção A — Portal Wi-Fi no celular (sem recompilar)
1. Ao ligar sem Wi-Fi salvo (ou segurando o **Botão 2 / GPIO 14** por 3 segundos), a placa cria a rede **`AloPrinter-Setup`**.
2. Conecte pelo celular e abra `http://192.168.4.1`.
3. Escolha o Wi-Fi, digite a senha, ajuste a URL do Broker (se for local) e selecione **ESC/POS** ou **TSPL**.
4. Salve — fica gravado para sempre na memória NVS.

### Opção B — Pré-configurar para bancada (`secrets.h`)
Copie `include/secrets.example.h` para `include/secrets.h` (já ignorado no `.gitignore`) e descomente seu Wi-Fi e IP local do Broker.

---

## Testando com o Broker local (no seu PC)

Como o suporte a RAW (`escpos`/`tspl`) está apenas nesta branch local (não foi subido para o Railway/GitHub):

```powershell
# No diretório raiz do projeto:
$ip = (Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.InterfaceAlias -notmatch "Loopback" } | Select-Object -First 1).IPAddress
$env:PUBLIC_BASE_URL = "http://${ip}:4000"
npm run dev:broker
```

Depois, no portal do ESP32 (ou em `include/secrets.h`), aponte a URL do Broker para `http://<IP_DO_PC>:4000`, abra `http://localhost:4000` no navegador, digite o código **`XXX-XXX`** exibido na tela da LilyGO e mande imprimir!

---

## Botões físicos da LilyGO T-Display-S3

| Botão | Ação |
| :--- | :--- |
| **Botão 1 (GPIO 0 / BOOT)** — toque curto | Imprime etiqueta de **auto-teste USB** (offline ou online) |
| **Botão 2 (GPIO 14)** — segurar 3s | Abre o **Portal Wi-Fi** (`AloPrinter-Setup`) |
| **Botão 2 (GPIO 14)** — segurar 8s | **Factory Reset** (apaga Wi-Fi e pareamento) |
