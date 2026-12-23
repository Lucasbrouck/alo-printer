#include <Arduino.h>
#include <WiFi.h>

#include "config.h"
#include "storage.h"
#include "display_ui.h"
#include "usb_printer.h"
#include "wifi_portal.h"
#include "broker_client.h"

static AgentConfig agentCfg;
static UiState uiState;

static bool btnLeftPrev = true;
static uint32_t btnRightDownMs = 0;
static bool btnRightActive = false;

static void onUsbPrinterChanged(bool connected, const String& printerName) {
  brokerClientNotifyPrinterChanged(connected, printerName);
}

static bool connectWifi() {
  if (!agentCfg.hasWifi()) return false;

  WiFi.mode(WIFI_STA);
  WiFi.begin(agentCfg.wifiSsid.c_str(), agentCfg.wifiPass.c_str());

  uiState.view = UiView::CONNECTING;
  uiState.statusLine = "Wi-Fi: " + agentCfg.wifiSsid;
  displayUiUpdate(uiState, true);

  Serial.printf("[WIFI] Conectando em '%s'...\n", agentCfg.wifiSsid.c_str());
  uint32_t startMs = millis();
  while (WiFi.status() != WL_CONNECTED && (millis() - startMs) < ALO_WIFI_CONNECT_TIMEOUT_MS) {
    delay(250);
    // Allow user to hold Button 2 to jump into setup portal
    if (digitalRead(PIN_BTN_RIGHT) == LOW) {
      return false;
    }
  }

  if (WiFi.status() == WL_CONNECTED) {
    uiState.wifiConnected = true;
    uiState.wifiIp = WiFi.localIP().toString();
    Serial.printf("[WIFI] Conectado! IP=%s\n", uiState.wifiIp.c_str());
    displayUiUpdate(uiState, true);
    return true;
  }

  Serial.println("[WIFI] Falha ao conectar no Wi-Fi.");
  return false;
}

static void handleButtons() {
  // Button 1 (GPIO 0 / BOOT): short press prints local USB self-test label
  bool btnLeftNow = digitalRead(PIN_BTN_LEFT);
  if (btnLeftPrev && !btnLeftNow) {
    delay(30);
    if (digitalRead(PIN_BTN_LEFT) == LOW) {
      Serial.println("[BTN1] Disparando etiqueta de teste USB...");
      bool ok = usbPrinterPrintSelfTest(
          uiState.wifiIp.length() ? uiState.wifiIp : "Sem Wi-Fi",
          agentCfg.preferredFormat,
          brokerClientIsOnline());
      if (ok) {
        uiState.printedCount++;
        displayUiUpdate(uiState, true);
      } else {
        uiState.view = UiView::ERROR;
        uiState.errorText = "Teste USB falhou";
        uiState.statusLine = "Plugue a impressora no OTG";
        displayUiUpdate(uiState, true);
      }
    }
  }
  btnLeftPrev = btnLeftNow;

  // Button 2 (GPIO 14): hold 3s -> Wi-Fi setup portal, hold 8s -> factory reset
  bool btnRightNow = digitalRead(PIN_BTN_RIGHT);
  if (btnRightNow == LOW) {
    if (!btnRightActive) {
      btnRightActive = true;
      btnRightDownMs = millis();
    } else {
      uint32_t held = millis() - btnRightDownMs;
      if (held > 8000) {
        Serial.println("[BTN2] Factory reset!");
        storageFactoryReset(agentCfg);
        uiState.view = UiView::ERROR;
        uiState.errorText = "Reset de fabrica";
        uiState.statusLine = "Reiniciando...";
        displayUiUpdate(uiState, true);
        delay(800);
        ESP.restart();
      } else if (held > 3000 && !wifiPortalIsActive()) {
        Serial.println("[BTN2] Abrindo portal Wi-Fi...");
        uiState.view = UiView::SETUP_PORTAL;
        displayUiUpdate(uiState, true);
        wifiPortalBegin(agentCfg);
      }
    }
  } else {
    btnRightActive = false;
  }
}

void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.println("\n=== Alo Printer ESP32-S3 (" ALO_FW_VERSION ") ===");

  pinMode(PIN_BTN_LEFT, INPUT_PULLUP);
  pinMode(PIN_BTN_RIGHT, INPUT_PULLUP);

  displayUiBegin();
  storageLoad(agentCfg);

  uiState.formatLabel = (agentCfg.preferredFormat == "tspl") ? "TSPL" : "ESC/POS";
  uiState.stationLabel = agentCfg.label;
  uiState.view = UiView::BOOT;
  displayUiUpdate(uiState, true);

  // Start native ESP32-S3 USB Host driver for direct USB ESC/POS / TSPL printing
  usbPrinterBegin(onUsbPrinterChanged);

  bool forcePortal = (digitalRead(PIN_BTN_RIGHT) == LOW);
  if (forcePortal || !agentCfg.hasWifi()) {
    uiState.view = UiView::SETUP_PORTAL;
    displayUiUpdate(uiState, true);
    wifiPortalBegin(agentCfg);
    return;
  }

  if (!connectWifi()) {
    uiState.view = UiView::SETUP_PORTAL;
    displayUiUpdate(uiState, true);
    wifiPortalBegin(agentCfg);
    return;
  }

  brokerClientBegin(agentCfg, uiState);
}

void loop() {
  handleButtons();

  if (wifiPortalIsActive()) {
    wifiPortalLoop();
    delay(5);
    return;
  }

  bool wifiOk = (WiFi.status() == WL_CONNECTED);
  if (wifiOk != uiState.wifiConnected) {
    uiState.wifiConnected = wifiOk;
    uiState.wifiIp = wifiOk ? WiFi.localIP().toString() : "";
    displayUiUpdate(uiState);
  }

  if (wifiOk) {
    brokerClientLoop();
  }

  delay(5);
}
