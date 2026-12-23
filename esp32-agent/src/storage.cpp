#include "storage.h"
#include "config.h"
#include <Preferences.h>
#include <esp_system.h>

static const char* NVS_NAMESPACE = "aloprinter";
static const char SETUP_CODE_ALPHABET[] = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

static String generateSetupCode() {
  char raw[8];
  for (int i = 0; i < 6; i++) {
    raw[i] = SETUP_CODE_ALPHABET[esp_random() % 32];
  }
  char out[8];
  out[0] = raw[0];
  out[1] = raw[1];
  out[2] = raw[2];
  out[3] = '-';
  out[4] = raw[3];
  out[5] = raw[4];
  out[6] = raw[5];
  out[7] = '\0';
  return String(out);
}

void storageLoad(AgentConfig& cfg) {
  Preferences prefs;
  prefs.begin(NVS_NAMESPACE, true);

  cfg.wifiSsid = prefs.getString("ssid", ALO_DEFAULT_WIFI_SSID);
  cfg.wifiPass = prefs.getString("pass", ALO_DEFAULT_WIFI_PASS);
  cfg.brokerUrl = prefs.getString("broker", ALO_DEFAULT_BROKER_URL);
  cfg.preferredFormat = prefs.getString("fmt", ALO_DEFAULT_FORMAT);
  cfg.escposMode = prefs.getString("emode", ALO_DEFAULT_ESCPOS_MODE);

  cfg.setupCode = prefs.getString("setupCd", "");
  cfg.agentId = prefs.getString("agentId", "");
  cfg.tenantId = prefs.getString("tenantId", "");
  cfg.label = prefs.getString("label", "");
  cfg.accessToken = prefs.getString("accTok", "");
  cfg.refreshToken = prefs.getString("refTok", "");
  cfg.accessTokenExpiresAt = prefs.getLong64("accExp", 0);

  prefs.end();

  if (!cfg.isPaired() && cfg.setupCode.length() == 0) {
    cfg.setupCode = generateSetupCode();
    Preferences writePrefs;
    writePrefs.begin(NVS_NAMESPACE, false);
    writePrefs.putString("setupCd", cfg.setupCode);
    writePrefs.end();
    Serial.printf("[NVS] Novo codigo de configuracao gerado: %s\n", cfg.setupCode.c_str());
  }

  if (cfg.brokerUrl.length() == 0) {
    cfg.brokerUrl = ALO_DEFAULT_BROKER_URL;
  }
  while (cfg.brokerUrl.endsWith("/")) {
    cfg.brokerUrl.remove(cfg.brokerUrl.length() - 1);
  }
  if (cfg.preferredFormat != "escpos" && cfg.preferredFormat != "tspl") {
    cfg.preferredFormat = "escpos";
  }
  if (cfg.escposMode != "gap" && cfg.escposMode != "continuous") {
    cfg.escposMode = "gap";
  }
}

void storageSaveWifi(const AgentConfig& cfg) {
  Preferences prefs;
  prefs.begin(NVS_NAMESPACE, false);
  prefs.putString("ssid", cfg.wifiSsid);
  prefs.putString("pass", cfg.wifiPass);
  prefs.putString("broker", cfg.brokerUrl);
  prefs.putString("fmt", cfg.preferredFormat);
  prefs.putString("emode", cfg.escposMode);
  prefs.end();
}

void storageSaveCredentials(const AgentConfig& cfg) {
  Preferences prefs;
  prefs.begin(NVS_NAMESPACE, false);
  prefs.remove("setupCd");
  prefs.putString("agentId", cfg.agentId);
  prefs.putString("tenantId", cfg.tenantId);
  prefs.putString("label", cfg.label);
  prefs.putString("accTok", cfg.accessToken);
  prefs.putString("refTok", cfg.refreshToken);
  prefs.putLong64("accExp", cfg.accessTokenExpiresAt);
  prefs.end();
}

void storageClearPairing(AgentConfig& cfg) {
  cfg.agentId = "";
  cfg.tenantId = "";
  cfg.label = "";
  cfg.accessToken = "";
  cfg.refreshToken = "";
  cfg.accessTokenExpiresAt = 0;
  cfg.setupCode = generateSetupCode();

  Preferences prefs;
  prefs.begin(NVS_NAMESPACE, false);
  prefs.remove("agentId");
  prefs.remove("tenantId");
  prefs.remove("label");
  prefs.remove("accTok");
  prefs.remove("refTok");
  prefs.remove("accExp");
  prefs.putString("setupCd", cfg.setupCode);
  prefs.end();
}

void storageFactoryReset(AgentConfig& cfg) {
  Preferences prefs;
  prefs.begin(NVS_NAMESPACE, false);
  prefs.clear();
  prefs.end();
  storageLoad(cfg);
}
