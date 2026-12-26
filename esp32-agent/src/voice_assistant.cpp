#include "voice_assistant.h"
#include "config.h"

#if ALO_HAS_VOICE

#include <Arduino.h>
#include <ArduinoJson.h>
#include <ESP_I2S.h>
#include <WebSocketsClient.h>
#include <WiFi.h>
#include <cmath>
#include <cstring>

#include "broker_client.h"
#include "cibele_wakeword.h"

static AgentConfig* voiceCfg = nullptr;
static UiState* voiceUi = nullptr;

static I2SClass i2sMic;
static I2SClass i2sSpk;
static WebSocketsClient voiceWs;

static bool voiceInitialized = false;
static bool srActive = false;
static volatile bool voiceEnabledCfg = true;
static volatile float gSpeakerGain = 1.0f;
static volatile bool voiceBusy = false;
static volatile bool wakeTriggered = false;
static volatile bool manualTriggered = false;
static volatile bool cancelLiveRequested = false;

static volatile bool liveWsConnected = false;
static volatile bool liveReady = false;
static volatile bool liveModelSpeaking = false;
static volatile bool liveClosing = false;
static volatile uint32_t lastSpkWriteMs = 0;
static uint32_t lastVoiceEndMs = 0;

static constexpr uint32_t LIVE_MAX_SESSION_MS = 120000;
static constexpr uint32_t LIVE_CONNECT_TIMEOUT_MS = 12000;
static constexpr uint32_t LIVE_ECHO_TAIL_MS = 280;
static constexpr size_t MIC_CHUNK_BYTES = 1600; // 50 ms @ 16kHz 16-bit mono

struct VoiceParsedUrl {
  bool useTls = false;
  String host;
  uint16_t port = 80;
  String basePath;
};

static VoiceParsedUrl parseVoiceBaseUrl(const String& rawUrl) {
  VoiceParsedUrl out;
  String u = rawUrl;
  u.trim();
  while (u.endsWith("/")) u.remove(u.length() - 1);

  if (u.startsWith("https://")) {
    out.useTls = true;
    out.port = 443;
    u = u.substring(8);
  } else if (u.startsWith("http://")) {
    out.useTls = false;
    out.port = 80;
    u = u.substring(7);
  }

  int slashIdx = u.indexOf('/');
  String hostPort = (slashIdx >= 0) ? u.substring(0, slashIdx) : u;
  out.basePath = (slashIdx >= 0) ? u.substring(slashIdx) : "";

  int colonIdx = hostPort.indexOf(':');
  if (colonIdx >= 0) {
    out.host = hostPort.substring(0, colonIdx);
    out.port = static_cast<uint16_t>(hostPort.substring(colonIdx + 1).toInt());
  } else {
    out.host = hostPort;
  }
  return out;
}

static void onCibeleWake() {
  wakeTriggered = true;
}

static void playSilenceMs(uint16_t ms) {
  static const int16_t zeros[160] = {0}; // 10ms @ 16kHz
  int chunks = max(1, static_cast<int>(ms / 10));
  for (int i = 0; i < chunks; i++) {
    i2sSpk.write(reinterpret_cast<const uint8_t*>(zeros), sizeof(zeros));
  }
}

static void playTone(uint16_t freqHz, uint16_t durationMs, float gain = 0.70f) {
  if (freqHz == 0 || durationMs == 0) return;
  const size_t totalSamples = (ALO_VOICE_SAMPLE_RATE * durationMs) / 1000;
  int16_t buf[256];
  size_t produced = 0;
  const float twoPiF = 2.0f * 3.14159265f * static_cast<float>(freqHz);
  const float invSr = 1.0f / static_cast<float>(ALO_VOICE_SAMPLE_RATE);

  while (produced < totalSamples) {
    size_t batch = min(sizeof(buf) / sizeof(buf[0]), totalSamples - produced);
    for (size_t i = 0; i < batch; i++) {
      size_t idx = produced + i;
      float env = 1.0f;
      if (idx < 80) env = static_cast<float>(idx) / 80.0f;
      else if (totalSamples - idx < 120) env = static_cast<float>(totalSamples - idx) / 120.0f;
      float sample = sinf(twoPiF * static_cast<float>(idx) * invSr) * env * gain * 32767.0f;
      buf[i] = static_cast<int16_t>(sample);
    }
    i2sSpk.write(reinterpret_cast<const uint8_t*>(buf), batch * sizeof(int16_t));
    produced += batch;
  }
}

static void playWakeChime() {
  playTone(587, 70, 0.70f); // D5
  playTone(880, 95, 0.75f); // A5
  playSilenceMs(30);
}

static void playEndChime() {
  playTone(659, 65, 0.65f); // E5
  playSilenceMs(20);
}

static void playErrorChime() {
  playTone(300, 90, 0.72f);
  playSilenceMs(40);
  playTone(220, 120, 0.72f);
  playSilenceMs(20);
}

static void handleVoiceWsEvent(WStype_t type, uint8_t* payload, size_t length) {
  switch (type) {
    case WStype_CONNECTED:
      liveWsConnected = true;
      Serial.println("[LIVE] WebSocket /ws/voice conectado!");
      break;

    case WStype_DISCONNECTED:
      liveWsConnected = false;
      liveReady = false;
      liveClosing = true;
      Serial.println("[LIVE] WebSocket /ws/voice desconectado.");
      break;

    case WStype_BIN: {
      if (!payload || length < 2) break;
      liveModelSpeaking = true;
      size_t alignedLen = length & ~static_cast<size_t>(1);
      float gain = gSpeakerGain;
      if (fabsf(gain - 1.0f) > 0.01f) {
        int16_t* samples = reinterpret_cast<int16_t*>(payload);
        size_t count = alignedLen / 2;
        for (size_t i = 0; i < count; ++i) {
          float scaled = static_cast<float>(samples[i]) * gain;
          if (scaled > 32767.0f) scaled = 32767.0f;
          else if (scaled < -32768.0f) scaled = -32768.0f;
          samples[i] = static_cast<int16_t>(scaled);
        }
      }
      i2sSpk.write(payload, alignedLen);
      lastSpkWriteMs = millis();
      break;
    }

    case WStype_TEXT: {
      JsonDocument doc;
      if (deserializeJson(doc, payload, length)) break;
      const char* msgType = doc["type"] | "";

      if (strcmp(msgType, "voice.ready") == 0) {
        liveReady = true;
        Serial.println("[LIVE] Sessao Gemini Live pronta! Fale normalmente.");
        if (voiceUi) {
          voiceUi->view = UiView::VOICE_LISTENING;
          voiceUi->voiceTranscript = "OUVINDO (AO VIVO)";
          voiceUi->voiceReply = "Pode falar | [B2] Encerrar";
          displayUiUpdate(*voiceUi, true);
        }
      } else if (strcmp(msgType, "voice.speaking") == 0) {
        bool active = doc["active"] | false;
        liveModelSpeaking = active;
        if (active) {
          lastSpkWriteMs = millis();
          if (voiceUi) {
            voiceUi->view = UiView::VOICE_SPEAKING;
            displayUiUpdate(*voiceUi, true);
          }
        } else {
          playSilenceMs(60);
          lastSpkWriteMs = millis();
          if (voiceUi && !liveClosing) {
            voiceUi->view = UiView::VOICE_LISTENING;
            displayUiUpdate(*voiceUi, true);
          }
        }
      } else if (strcmp(msgType, "voice.transcript") == 0) {
        const char* source = doc["source"] | "";
        String text = String(doc["text"] | "");
        if (voiceUi && text.length() > 0) {
          if (strcmp(source, "user") == 0) {
            voiceUi->voiceTranscript = text;
          } else {
            voiceUi->voiceReply = text;
          }
          displayUiUpdate(*voiceUi);
        }
      } else if (strcmp(msgType, "voice.tool") == 0) {
        String summary = String(doc["summary"] | "");
        Serial.printf("[LIVE TOOL] %s\n", summary.c_str());
        if (voiceUi && summary.length() > 0) {
          voiceUi->voiceReply = summary;
          voiceUi->view = UiView::VOICE_SPEAKING;
          displayUiUpdate(*voiceUi, true);
        }
      } else if (strcmp(msgType, "voice.error") == 0) {
        String err = String(doc["error"] | "Erro ao vivo");
        Serial.printf("[LIVE] Erro: %s\n", err.c_str());
        if (voiceUi) {
          voiceUi->view = UiView::ERROR;
          voiceUi->errorText = "Erro Gemini Live";
          voiceUi->statusLine = err;
          displayUiUpdate(*voiceUi, true);
        }
        playErrorChime();
        liveClosing = true;
      } else if (strcmp(msgType, "voice.end") == 0) {
        Serial.printf("[LIVE] Fim da sessao: %s\n", String(doc["reason"] | "ok").c_str());
        liveClosing = true;
      }
      break;
    }

    default:
      break;
  }
}

static void runRealtimeSession() {
  if (!voiceInitialized || voiceBusy || !voiceUi || !voiceCfg) return;

  String baseUrl = brokerClientGetBaseUrl();
  String accessToken = brokerClientGetAccessToken();
  if (!baseUrl.length() || !accessToken.length()) {
    Serial.println("[LIVE] Broker/Token indisponivel.");
    playErrorChime();
    return;
  }

  voiceBusy = true;
  cancelLiveRequested = false;
  liveWsConnected = false;
  liveReady = false;
  liveModelSpeaking = false;
  liveClosing = false;
  lastSpkWriteMs = 0;

  if (srActive) {
    cibeleWakeWordPause();
  }

  voiceUi->voiceTranscript = "Conectando ao vivo...";
  voiceUi->voiceReply = "Aguarde...";
  voiceUi->view = UiView::VOICE_LISTENING;
  displayUiUpdate(*voiceUi, true);
  playWakeChime();

  VoiceParsedUrl parsed = parseVoiceBaseUrl(baseUrl);
  String wsPath = parsed.basePath + "/ws/voice";
  String authHeader = "Authorization: Bearer " + accessToken;

  voiceWs.onEvent(handleVoiceWsEvent);
  voiceWs.setReconnectInterval(60000); // Single-shot session; do not auto-reconnect
  voiceWs.setExtraHeaders(authHeader.c_str());
  if (parsed.useTls) {
    voiceWs.beginSSL(parsed.host.c_str(), parsed.port, wsPath.c_str());
  } else {
    voiceWs.begin(parsed.host.c_str(), parsed.port, wsPath.c_str());
  }

  Serial.printf("[LIVE] Conectando %s://%s:%u%s\n",
                parsed.useTls ? "wss" : "ws",
                parsed.host.c_str(),
                parsed.port,
                wsPath.c_str());

  // Flush stale mic DMA bytes before starting loop
  uint8_t micBuf[MIC_CHUNK_BYTES];
  i2sMic.setTimeout(40);
  for (int i = 0; i < 3; i++) {
    i2sMic.readBytes(reinterpret_cast<char*>(micBuf), sizeof(micBuf));
  }
  i2sMic.setTimeout(60);

  uint32_t sessionStartMs = millis();
  bool sentEndFrame = false;

  while (true) {
    voiceWs.loop();
    brokerClientLoop(); // Keep print WebSocket alive so mid-call print jobs fire instantly!

    uint32_t elapsed = millis() - sessionStartMs;
    if (!liveReady && elapsed > LIVE_CONNECT_TIMEOUT_MS) {
      Serial.println("[LIVE] Timeout aguardando voice.ready.");
      playErrorChime();
      break;
    }
    if (elapsed > LIVE_MAX_SESSION_MS) {
      Serial.println("[LIVE] Limite de 120s atingido; encerrando.");
      break;
    }
    if (cancelLiveRequested && !sentEndFrame) {
      sentEndFrame = true;
      Serial.println("[LIVE] Encerramento solicitado pelo botao B2.");
      if (liveWsConnected) {
        voiceWs.sendTXT("{\"type\":\"voice.end\"}");
      }
      liveClosing = true;
    }
    if (liveClosing) {
      break;
    }

    // Half-duplex anti-echo guard: only stream mic when Gemini is NOT speaking
    if (liveReady && !liveModelSpeaking && (millis() - lastSpkWriteMs > LIVE_ECHO_TAIL_MS)) {
      size_t got = i2sMic.readBytes(reinterpret_cast<char*>(micBuf), sizeof(micBuf));
      got &= ~static_cast<size_t>(1);
      if (got >= 2 && liveWsConnected) {
        voiceWs.sendBIN(micBuf, got);
      }
    } else {
      delay(4);
    }
  }

  voiceWs.disconnect();
  playSilenceMs(80);
  playEndChime();

  if (srActive && voiceEnabledCfg) {
    cibeleWakeWordResume();
  }

  voiceUi->view = brokerClientIsOnline() ? UiView::ONLINE : UiView::CONNECTING;
  voiceUi->statusLine = brokerClientIsOnline() ? "Pronto para imprimir" : "Reconectando...";
  displayUiUpdate(*voiceUi, true);

  wakeTriggered = false;
  manualTriggered = false;
  cancelLiveRequested = false;
  lastVoiceEndMs = millis();
  voiceBusy = false;
}

void voiceAssistantBegin(AgentConfig& cfg, UiState& ui) {
  voiceCfg = &cfg;
  voiceUi = &ui;

  // 1. Initialize INMP441 microphone on I2S0 (RX only, 32-bit -> 16-bit mono @ 16kHz)
  i2sMic.setPins(PIN_I2S_MIC_SCK, PIN_I2S_MIC_WS, -1, PIN_I2S_MIC_SD);
  i2sMic.setTimeout(1000);
  if (!i2sMic.begin(
          I2S_MODE_STD,
          ALO_VOICE_SAMPLE_RATE,
          I2S_DATA_BIT_WIDTH_32BIT,
          I2S_SLOT_MODE_MONO,
          I2S_STD_SLOT_LEFT)) {
    Serial.println("[VOICE] Falha ao inicializar microfone INMP441 (I2S0).");
    return;
  }
  if (!i2sMic.configureRX(
          ALO_VOICE_SAMPLE_RATE,
          I2S_DATA_BIT_WIDTH_32BIT,
          I2S_SLOT_MODE_MONO,
          I2S_RX_TRANSFORM_32_TO_16)) {
    Serial.println("[VOICE] Falha ao configurar transformacao 32->16 bits no INMP441.");
    return;
  }

  // 2. Initialize MAX98357A speaker on I2S1 (TX only, 16-bit mono @ 16kHz)
  i2sSpk.setPins(PIN_I2S_SPK_BCLK, PIN_I2S_SPK_LRC, PIN_I2S_SPK_DIN, -1);
  if (!i2sSpk.begin(
          I2S_MODE_STD,
          ALO_VOICE_SAMPLE_RATE,
          I2S_DATA_BIT_WIDTH_16BIT,
          I2S_SLOT_MODE_MONO,
          I2S_STD_SLOT_LEFT)) {
    Serial.println("[VOICE] Falha ao inicializar amplificador MAX98357A (I2S1).");
    return;
  }

  voiceInitialized = true;
  ui.voiceReady = true;

  // 3. Start local microWakeWord ("Cibele") embedded in firmware
  srActive = cibeleWakeWordBegin(i2sMic, onCibeleWake);

  if (srActive) {
    ui.wakeWordActive = true;
    Serial.println("[VOICE] Alo Voice Realtime pronto! Diga 'Cibele' ou aperte [B2].");
  } else {
    ui.wakeWordActive = false;
    Serial.println("[VOICE] Wake word 'Cibele' indisponivel; modo botao B2 ativo!");
  }
  displayUiUpdate(ui, true);
}

void voiceAssistantTriggerManual() {
  if (!voiceInitialized || !voiceEnabledCfg) return;
  if (voiceBusy) {
    cancelLiveRequested = true;
    return;
  }
  manualTriggered = true;
}

bool voiceAssistantIsBusy() {
  return voiceBusy;
}

void voiceAssistantApplyConfig(bool enabled, float wakeCutoff, float spkGain) {
  if (spkGain < 0.2f) spkGain = 0.2f;
  if (spkGain > 1.5f) spkGain = 1.5f;
  gSpeakerGain = spkGain;

  if (wakeCutoff < 0.5f) wakeCutoff = 0.5f;
  if (wakeCutoff > 0.98f) wakeCutoff = 0.98f;
  cibeleWakeWordSetCutoff(static_cast<uint8_t>(roundf(wakeCutoff * 255.0f)));

  bool wasEnabled = voiceEnabledCfg;
  voiceEnabledCfg = enabled;
  if (voiceUi) {
    voiceUi->wakeWordActive = (srActive && enabled);
    displayUiUpdate(*voiceUi, true);
  }
  if (srActive && !voiceBusy) {
    if (wasEnabled && !enabled) {
      cibeleWakeWordPause();
      Serial.println("[VOICE] Voz desativada remotamente.");
    } else if (!wasEnabled && enabled) {
      cibeleWakeWordResume();
      Serial.println("[VOICE] Voz reativada remotamente.");
    }
  }
}

void voiceAssistantPauseForOta() {
  if (srActive && !voiceBusy) {
    cibeleWakeWordPause();
  }
}

void voiceAssistantResumeAfterOta() {
  if (srActive && voiceEnabledCfg && !voiceBusy) {
    cibeleWakeWordResume();
  }
}

void voiceAssistantLoop() {
  if (!voiceInitialized || voiceBusy || !voiceEnabledCfg) return;
  if (!wakeTriggered && !manualTriggered) return;

  if (millis() - lastVoiceEndMs < 700) {
    wakeTriggered = false;
    manualTriggered = false;
    return;
  }

  if (WiFi.status() != WL_CONNECTED || !brokerClientIsOnline()) {
    Serial.println("[VOICE] Broker offline; ignorando acionamento de voz.");
    wakeTriggered = false;
    manualTriggered = false;
    playErrorChime();
    return;
  }

  runRealtimeSession();
}

#else

void voiceAssistantBegin(AgentConfig& /*cfg*/, UiState& /*ui*/) {}
void voiceAssistantLoop() {}
void voiceAssistantTriggerManual() {}
bool voiceAssistantIsBusy() { return false; }
void voiceAssistantApplyConfig(bool /*enabled*/, float /*wakeCutoff*/, float /*spkGain*/) {}
void voiceAssistantPauseForOta() {}
void voiceAssistantResumeAfterOta() {}

#endif // ALO_HAS_VOICE
