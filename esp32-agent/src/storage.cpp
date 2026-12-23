#include "storage.h"
#include "config.h"
#include <Preferences.h>

static const char* NVS_NAMESPACE = "aloprinter";

void storageLoad(AgentConfig& cfg) {
  Preferences prefs;
  prefs.begin(NVS_NAMESPACE, true);

  cfg.wifiSsid = prefs.getString("ssid", ALO_DEFAULT_WIFI_SSID);
  cfg.wifiPass = prefs.getString("pass", ALO_DEFAULT_WIFI_PASS);
  cfg.brokerUrl = prefs.getString("broker", ALO_DEFAULT_BROKER_URL);
  cfg.preferredFormat = prefs.getString("fmt", ALO_DEFAULT_FORMAT);
  cfg.escposMode = prefs.getString("emode", ALO_DEFAULT_ESCPOS_MODE);

  cfg.agentId = prefs.getString("agentId", "");
  cfg.tenantId = prefs.getString("tenantId", "");
  cfg.label = prefs.getString("label", "");
  cfg.accessToken = prefs.getString("accTok", "");
  cfg.refreshToken = prefs.getString("refTok", "");
  cfg.accessTokenExpiresAt = prefs.getLong64("accExp", 0);

  prefs.end();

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

  Preferences prefs;
  prefs.begin(NVS_NAMESPACE, false);
  prefs.remove("agentId");
  prefs.remove("tenantId");
  prefs.remove("label");
  prefs.remove("accTok");
  prefs.remove("refTok");
  prefs.remove("accExp");
  prefs.end();
}

void storageFactoryReset(AgentConfig& cfg) {
  Preferences prefs;
  prefs.begin(NVS_NAMESPACE, false);
  prefs.clear();
  prefs.end();
  storageLoad(cfg);
}
