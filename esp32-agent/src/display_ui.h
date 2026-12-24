#pragma once

#include <Arduino.h>

enum class UiView {
  BOOT,
  SETUP_PORTAL,
  CONNECTING,
  PAIRING,
  ONLINE,
  PRINTING,
  VOICE_LISTENING,
  VOICE_THINKING,
  VOICE_SPEAKING,
  ERROR
};

struct UiState {
  UiView view = UiView::BOOT;
  bool wifiConnected = false;
  bool usbConnected = false;
  bool voiceReady = false;
  bool wakeWordActive = false;
  String wifiIp;
  String usbPrinterName;
  String formatLabel = "ESC/POS";
  String pairingCode;
  String stationLabel;
  String statusLine;
  String errorText;
  String activeJobShort;
  String voiceTranscript;
  String voiceReply;
  size_t activeJobBytes = 0;
  uint32_t printedCount = 0;
};

void displayUiBegin();
void displayUiUpdate(const UiState& state, bool force = false);
