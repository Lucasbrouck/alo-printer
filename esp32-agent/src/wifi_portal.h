#pragma once

#include "storage.h"
#include "display_ui.h"

// Starts the SoftAP captive portal (AloPrinter-Setup / http://192.168.4.1).
// When autoConnectSavedWifi is true and Wi-Fi credentials exist in NVS,
// the portal immediately connects in WIFI_AP_STA mode and generates a live
// pairing code visible on both the phone browser and the TFT display.
void wifiPortalBegin(AgentConfig& cfg, UiState& ui, bool autoConnectSavedWifi = false);
void wifiPortalLoop();
bool wifiPortalIsActive();
