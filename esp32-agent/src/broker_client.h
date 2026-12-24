#pragma once

#include "storage.h"
#include "display_ui.h"

typedef void (*VoiceHttpCallback)(const uint8_t* pcmChunk, size_t len);

void brokerClientBegin(AgentConfig& cfg, UiState& ui);
void brokerClientLoop();
void brokerClientNotifyPrinterChanged(bool connected, const String& printerName);
bool brokerClientIsOnline();
String brokerClientGetBaseUrl();
String brokerClientGetAccessToken();

// Upload recorded 16kHz WAV audio to Broker Gemini endpoint and stream back 16kHz PCM TTS
bool brokerClientUploadVoiceWav(
    const uint8_t* wavData,
    size_t wavLen,
    VoiceHttpCallback onPcmChunk,
    void (*onHeadersReady)(const String& transcript, const String& reply),
    String& outTranscript,
    String& outReply,
    String& outError);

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
