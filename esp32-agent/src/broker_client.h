#pragma once

#include "storage.h"
#include "display_ui.h"

void brokerClientBegin(AgentConfig& cfg, UiState& ui);
void brokerClientLoop();
void brokerClientNotifyPrinterChanged(bool connected, const String& printerName);
bool brokerClientIsOnline();

// Reusable OAuth Device Flow helpers shared with the captive portal
bool brokerInitPairingRequest(
    const AgentConfig& cfg,
    String& outDeviceCode,
    String& outUserCode,
    String& outError);
bool brokerPollPairingRequest(
    AgentConfig& cfg,
    const String& deviceCode,
    String& outStatus);
