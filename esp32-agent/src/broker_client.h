#pragma once

#include "storage.h"
#include "display_ui.h"

void brokerClientBegin(AgentConfig& cfg, UiState& ui);
void brokerClientLoop();
void brokerClientNotifyPrinterChanged(bool connected, const String& printerName);
bool brokerClientIsOnline();
