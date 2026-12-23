#include "storage.h"
#include "config.h"
#include <Preferences.h>
#include <mbedtls/sha256.h>
#include <mbedtls/version.h>
#include <cstdio>
#include <cstring>

static const char* NVS_NAMESPACE = "aloprinter";
static const char SETUP_CODE_ALPHABET[] = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

static String getFactoryMacHex() {
  uint64_t mac = ESP.getEfuseMac();
  char buf[13];
  snprintf(buf, sizeof(buf), "%012llx",
           static_cast<unsigned long long>(mac & 0xFFFFFFFFFFFFULL));
  return String(buf);
}

String getFactoryHardwareId() {
  return "esp32s3-" + getFactoryMacHex();
}

String getFactoryClaimCode() {
  String input = "ALO-PRINTER-HW-V1:" + getFactoryMacHex();
  uint8_t digest[32];

  mbedtls_sha256_context ctx;
  mbedtls_sha256_init(&ctx);
#if defined(MBEDTLS_VERSION_NUMBER) && MBEDTLS_VERSION_NUMBER >= 0x03000000
  mbedtls_sha256_starts(&ctx, 0);
  mbedtls_sha256_update(&ctx, reinterpret_cast<const unsigned char*>(input.c_str()), input.length());
  mbedtls_sha256_finish(&ctx, digest);
#else
  mbedtls_sha256_starts_ret(&ctx, 0);
  mbedtls_sha256_update_ret(&ctx, reinterpret_cast<const unsigned char*>(input.c_str()), input.length());
  mbedtls_sha256_finish_ret(&ctx, digest);
#endif
  mbedtls_sha256_free(&ctx);

  char out[8];
  out[0] = SETUP_CODE_ALPHABET[digest[0] % 32];
  out[1] = SETUP_CODE_ALPHABET[digest[1] % 32];
  out[2] = SETUP_CODE_ALPHABET[digest[2] % 32];
  out[3] = '-';
  out[4] = SETUP_CODE_ALPHABET[digest[3] % 32];
  out[5] = SETUP_CODE_ALPHABET[digest[4] % 32];
  out[6] = SETUP_CODE_ALPHABET[digest[5] % 32];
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

  cfg.agentId = prefs.getString("agentId", "");
  cfg.tenantId = prefs.getString("tenantId", "");
  cfg.label = prefs.getString("label", "");
  cfg.accessToken = prefs.getString("accTok", "");
  cfg.refreshToken = prefs.getString("refTok", "");
  cfg.accessTokenExpiresAt = prefs.getLong64("accExp", 0);

  prefs.end();

  // Always deterministic from hardware eFuse (never lost on erase/reset)
  cfg.setupCode = getFactoryClaimCode();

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
  cfg.setupCode = getFactoryClaimCode();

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
