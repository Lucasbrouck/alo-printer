#pragma once

#include <Arduino.h>
#include "storage.h"
#include "display_ui.h"

typedef void (*OtaStatusCallback)(const char* state, const String& stagedVersion, const String& error);

// Marks the currently running OTA partition valid once per boot so the bootloader
// will NOT roll back after a healthy firmware boot.
void otaMarkBootValidOnce();

// Checks the Broker for a newer ESP32 firmware binary for ALO_FW_TARGET + cfg.otaChannel.
// Streams the binary into the inactive OTA slot while verifying SHA-256.
// Reboots automatically on success; returns false if up-to-date or on failure.
bool otaCheckAndApply(const AgentConfig& cfg, UiState& ui, OtaStatusCallback statusCb);
