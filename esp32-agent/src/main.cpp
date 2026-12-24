#include <Arduino.h>
#include <WiFi.h>

#include "config.h"
#include "storage.h"
#include "display_ui.h"
#include "usb_printer.h"
#include "wifi_portal.h"
#include "broker_client.h"
#include "voice_assistant.h"

static AgentConfig agentCfg;
static UiState uiState;

static bool btnLeftPrev = true;
static uint32_t btnRightDownMs = 0;
static bool btnRightActive = false;
static bool btnRightHeldActionFired = false;
static uint32_t lastWifiRetryMs = 0;
static volatile bool usbStateDirty = false;

static void onUsbPrinterChanged(bool /*connected*/, const String& /*printerName*/) {
  // Defer TFT/broker updates to Core 1 (loop) to avoid cross-core display races
  usbStateDirty = true;
}

static void syncUsbStateToUiAndBroker() {
  bool connected = usbPrinterIsConnected();
  String name = usbPrinterGetName();
  bool changed = usbStateDirty || (connected != uiState.usbConnected) || (name != uiState.usbPrinterName);
  usbStateDirty = false;
  if (!changed) return;
  uiState.usbConnected = connected;
  uiState.usbPrinterName = name;
  displayUiUpdate(uiState);
  brokerClientNotifyPrinterChanged(connected, name);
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
    // Allow user to hold config button to jump into setup portal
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

static void triggerSelfTest() {
  Serial.println("[BTN] Disparando etiqueta de teste USB...");
  bool ok = usbPrinterPrintSelfTest(
      uiState.wifiIp.length() ? uiState.wifiIp : "Sem Wi-Fi",
      agentCfg.preferredFormat,
      brokerClientIsOnline(),
      agentCfg.escposMode,
      getFactoryClaimCode());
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

static void handleButtons() {
#if ALO_HAS_DISPLAY
  // LilyGO T-Display-S3 (2 buttons):
  //   BTN1 (GPIO 0): short press = USB self-test label
  //   BTN2 (GPIO 14): hold 3s = Wi-Fi setup portal, hold 8s = factory reset
  bool btnLeftNow = digitalRead(PIN_BTN_LEFT);
  if (btnLeftPrev && !btnLeftNow) {
    delay(30);
    if (digitalRead(PIN_BTN_LEFT) == LOW) {
      triggerSelfTest();
    }
  }
  btnLeftPrev = btnLeftNow;

  bool btnRightNow = digitalRead(PIN_BTN_RIGHT);
  if (btnRightNow == LOW) {
    if (!btnRightActive) {
      btnRightActive = true;
      btnRightHeldActionFired = false;
      btnRightDownMs = millis();
    } else {
      uint32_t held = millis() - btnRightDownMs;
      if (held > 8000) {
        btnRightHeldActionFired = true;
        Serial.println("[BTN2] Factory reset!");
        storageFactoryReset(agentCfg);
        uiState.view = UiView::ERROR;
        uiState.errorText = "Reset de fabrica";
        uiState.statusLine = "Reiniciando...";
        displayUiUpdate(uiState, true);
        delay(800);
        ESP.restart();
      } else if (held > 3000 && !wifiPortalIsActive()) {
        btnRightHeldActionFired = true;
        Serial.println("[BTN2] Abrindo portal Wi-Fi...");
        wifiPortalBegin(agentCfg, uiState, false);
      }
    }
  } else if (btnRightActive) {
    uint32_t held = millis() - btnRightDownMs;
    bool fired = btnRightHeldActionFired;
    btnRightActive = false;
    btnRightHeldActionFired = false;
#if ALO_HAS_VOICE
    if (!fired && held > 40 && held < 2500 && !wifiPortalIsActive()) {
      voiceAssistantTriggerManual();
    }
#else
    (void)held;
    (void)fired;
#endif
  }
#else
  // Headless ESP32-S3 (single BOOT button on GPIO 0):
  //   Short press (< 3s): USB self-test label
  //   Hold 5s..9.9s: open Wi-Fi setup portal
  //   Hold >= 10s: factory reset
  bool btnNow = digitalRead(PIN_BTN_LEFT);
  if (btnNow == LOW) {
    if (!btnRightActive) {
      btnRightActive = true;
      btnRightDownMs = millis();
    } else {
      uint32_t held = millis() - btnRightDownMs;
      if (held >= 10000) {
        Serial.println("[BTN] Factory reset!");
        storageFactoryReset(agentCfg);
        delay(500);
        ESP.restart();
      } else if (held >= 5000 && !wifiPortalIsActive()) {
        Serial.println("[BTN] Abrindo portal Wi-Fi...");
        wifiPortalBegin(agentCfg, uiState, false);
      }
    }
  } else if (btnRightActive) {
    uint32_t held = millis() - btnRightDownMs;
    btnRightActive = false;
    if (held > 40 && held < 3000) {
      triggerSelfTest();
    }
  }
  (void)btnLeftPrev;
#endif
}

void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.println("\n=== Alo Printer ESP32-S3 (" ALO_FW_VERSION ") ===");

  pinMode(PIN_BTN_LEFT, INPUT_PULLUP);
#if PIN_BTN_RIGHT != PIN_BTN_LEFT
  pinMode(PIN_BTN_RIGHT, INPUT_PULLUP);
#endif

  displayUiBegin();
  storageLoad(agentCfg);

  uiState.formatLabel = (agentCfg.preferredFormat == "tspl") ? "TSPL" : "ESC/POS";
  uiState.stationLabel = agentCfg.label;
  uiState.view = UiView::BOOT;
  displayUiUpdate(uiState, true);

  // Start native ESP32-S3 USB Host driver for direct USB ESC/POS / TSPL printing
  usbPrinterBegin(onUsbPrinterChanged);

  bool forcePortal = (digitalRead(PIN_BTN_RIGHT) == LOW);
  // Open all-in-one Wi-Fi + Pairing portal if unconfigured OR not yet paired
  if (forcePortal || !agentCfg.hasWifi() || !agentCfg.isPaired()) {
    bool autoConnect = (!forcePortal && agentCfg.hasWifi());
    wifiPortalBegin(agentCfg, uiState, autoConnect);
    return;
  }

  if (!connectWifi()) {
    // Keep retrying saved Wi-Fi automatically instead of trapping a headless device in Captive Portal
    Serial.println("[WIFI] Roteador ainda indisponivel; tentando reconectar em segundo plano...");
    uiState.view = UiView::CONNECTING;
    uiState.statusLine = "Aguardando Wi-Fi...";
    displayUiUpdate(uiState, true);
    lastWifiRetryMs = millis();
  }

  brokerClientBegin(agentCfg, uiState);
  voiceAssistantBegin(agentCfg, uiState);
  syncUsbStateToUiAndBroker();
}

void loop() {
  handleButtons();
  syncUsbStateToUiAndBroker();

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
    voiceAssistantLoop();
  } else if (agentCfg.hasWifi() && agentCfg.isPaired() && millis() - lastWifiRetryMs >= 15000) {
    lastWifiRetryMs = millis();
    Serial.printf("[WIFI] Tentando reconectar em '%s'...\n", agentCfg.wifiSsid.c_str());
    WiFi.disconnect(false, false);
    WiFi.begin(agentCfg.wifiSsid.c_str(), agentCfg.wifiPass.c_str());
  }

  delay(5);
}
