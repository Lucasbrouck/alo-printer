#pragma once

#include <Arduino.h>

struct AgentConfig {
  String wifiSsid;
  String wifiPass;
  String brokerUrl;
  String preferredFormat; // "escpos" or "tspl"
  String escposMode;      // "gap" or "continuous"

  // Cloud-synced runtime settings (pushed live from the Broker)
  bool voiceEnabled = true;
  float wakeWordCutoff = 0.85f;
  float speakerGain = 1.0f;
  bool otaAutoUpdate = true;
  String otaChannel = "stable";

  // Persistent pairing code generated locally before Wi-Fi connects (cleared once paired)
  String setupCode;

  // Pairing & rotating OAuth Device Flow credentials
  String agentId;
  String tenantId;
  String label;
  String accessToken;
  String refreshToken;
  int64_t accessTokenExpiresAt = 0;

  bool hasWifi() const { return wifiSsid.length() > 0; }
  bool isPaired() const { return agentId.length() > 0 && refreshToken.length() > 0; }
};

void storageLoad(AgentConfig& cfg);
void storageSaveWifi(const AgentConfig& cfg);
void storageSaveCredentials(const AgentConfig& cfg);
void storageClearPairing(AgentConfig& cfg);
void storageFactoryReset(AgentConfig& cfg);

// Deterministic factory-unique identity derived from the ESP32-S3 eFuse MAC
// (survives full flash erase / NVS wipe).
String getFactoryHardwareId();
String getFactoryClaimCode();
