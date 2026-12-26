#include "ota_updater.h"
#include "config.h"
#include "voice_assistant.h"

#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <Update.h>
#include <WiFi.h>
#include <WiFiClient.h>
#include <WiFiClientSecure.h>
#include <esp_ota_ops.h>
#include <mbedtls/sha256.h>
#include <mbedtls/version.h>

static bool bootMarkedValid = false;

static String bytesToHex32(const uint8_t digest[32]) {
  static const char hex[] = "0123456789abcdef";
  char out[65];
  for (int i = 0; i < 32; i++) {
    out[i * 2] = hex[(digest[i] >> 4) & 0x0F];
    out[i * 2 + 1] = hex[digest[i] & 0x0F];
  }
  out[64] = '\0';
  return String(out);
}

void otaMarkBootValidOnce() {
  if (bootMarkedValid) return;
  bootMarkedValid = true;
  const esp_partition_t* running = esp_ota_get_running_partition();
  esp_err_t err = esp_ota_mark_app_valid_cancel_rollback();
  Serial.printf("[OTA] Particao ativa: %s | rollback cancelado: %s\n",
                running ? running->label : "?",
                (err == ESP_OK) ? "OK" : esp_err_to_name(err));
}

bool otaCheckAndApply(const AgentConfig& cfg, UiState& ui, OtaStatusCallback statusCb) {
  if (WiFi.status() != WL_CONNECTED || cfg.accessToken.length() == 0) {
    return false;
  }

  String base = cfg.brokerUrl;
  base.trim();
  while (base.endsWith("/")) base.remove(base.length() - 1);
  String channel = cfg.otaChannel.length() > 0 ? cfg.otaChannel : "stable";
  String metaUrl = base + "/api/agents/firmware/latest?target=" + ALO_FW_TARGET + "&channel=" + channel;

  if (statusCb) {
    statusCb("checking", "", "");
  }

  Serial.printf("[OTA] Verificando %s\n", metaUrl.c_str());

  HTTPClient http;
  http.setTimeout(15000);
  bool useTls = metaUrl.startsWith("https://");
  WiFiClient plainClient;
  WiFiClientSecure tlsClient;

  bool began = false;
  if (useTls) {
    tlsClient.setInsecure();
    began = http.begin(tlsClient, metaUrl);
  } else {
    began = http.begin(plainClient, metaUrl);
  }
  if (!began) {
    if (statusCb) statusCb("error", "", "Falha HTTP ao checar OTA");
    return false;
  }

  http.addHeader("Authorization", "Bearer " + cfg.accessToken);
  int code = http.GET();
  if (code != 200) {
    http.end();
    Serial.printf("[OTA] Falha ao consultar manifest (HTTP %d)\n", code);
    if (statusCb) statusCb("error", "", "HTTP " + String(code) + " ao checar OTA");
    return false;
  }

  String body = http.getString();
  http.end();

  JsonDocument doc;
  if (deserializeJson(doc, body)) {
    if (statusCb) statusCb("error", "", "Manifest OTA invalido");
    return false;
  }

  bool available = doc["available"] | false;
  if (!available) {
    Serial.println("[OTA] Nenhum firmware publicado para este modelo/canal.");
    if (statusCb) statusCb("up_to_date", "", "");
    return false;
  }

  String remoteVersion = String(doc["version"] | "");
  String expectedSha = String(doc["sha256"] | "");
  String downloadUrl = String(doc["downloadUrl"] | "");
  size_t expectedSize = static_cast<size_t>(doc["size"] | 0);

  if (remoteVersion.length() == 0 || remoteVersion == ALO_FW_VERSION) {
    Serial.printf("[OTA] Firmware ja esta atualizado (v%s).\n", ALO_FW_VERSION);
    if (statusCb) statusCb("up_to_date", "", "");
    return false;
  }
  if (expectedSha.length() != 64 || downloadUrl.length() == 0) {
    if (statusCb) statusCb("error", remoteVersion, "SHA-256 ou URL ausente");
    return false;
  }

  Serial.printf("[OTA] Nova versao disponivel: v%s -> v%s (%u B)\n",
                ALO_FW_VERSION, remoteVersion.c_str(), static_cast<unsigned>(expectedSize));

  voiceAssistantPauseForOta();

  UiView prevView = ui.view;
  String prevStatus = ui.statusLine;
  ui.view = UiView::CONNECTING;
  ui.statusLine = "Atualizando v" + remoteVersion;
  displayUiUpdate(ui, true);

  HTTPClient dl;
  dl.setTimeout(30000);
  bool dlTls = downloadUrl.startsWith("https://");
  WiFiClient dlPlain;
  WiFiClientSecure dlSecure;
  bool dlBegan = false;
  if (dlTls) {
    dlSecure.setInsecure();
    dlBegan = dl.begin(dlSecure, downloadUrl);
  } else {
    dlBegan = dl.begin(dlPlain, downloadUrl);
  }
  if (!dlBegan) {
    ui.view = prevView;
    ui.statusLine = prevStatus;
    displayUiUpdate(ui, true);
    voiceAssistantResumeAfterOta();
    if (statusCb) statusCb("error", remoteVersion, "Falha ao abrir download OTA");
    return false;
  }

  dl.addHeader("Authorization", "Bearer " + cfg.accessToken);
  int dlCode = dl.GET();
  int contentLen = dl.getSize();
  if (dlCode != 200 || contentLen <= 1024) {
    dl.end();
    ui.view = prevView;
    ui.statusLine = prevStatus;
    displayUiUpdate(ui, true);
    voiceAssistantResumeAfterOta();
    String err = "HTTP " + String(dlCode) + " no download OTA";
    Serial.printf("[OTA] %s (len=%d)\n", err.c_str(), contentLen);
    if (statusCb) statusCb("error", remoteVersion, err);
    return false;
  }

  if (!Update.begin(static_cast<size_t>(contentLen))) {
    dl.end();
    ui.view = prevView;
    ui.statusLine = prevStatus;
    displayUiUpdate(ui, true);
    voiceAssistantResumeAfterOta();
    Serial.printf("[OTA] Update.begin falhou: %s\n", Update.errorString());
    if (statusCb) statusCb("error", remoteVersion, String("Update.begin: ") + Update.errorString());
    return false;
  }

  mbedtls_sha256_context ctx;
  mbedtls_sha256_init(&ctx);
#if defined(MBEDTLS_VERSION_NUMBER) && MBEDTLS_VERSION_NUMBER >= 0x03000000
  mbedtls_sha256_starts(&ctx, 0);
#else
  mbedtls_sha256_starts_ret(&ctx, 0);
#endif

  WiFiClient* stream = dl.getStreamPtr();
  uint8_t buf[2048];
  size_t totalWritten = 0;
  int lastPct = -1;
  uint32_t lastByteMs = millis();
  bool writeError = false;

  while (totalWritten < static_cast<size_t>(contentLen)) {
    size_t avail = stream->available();
    if (avail == 0) {
      if (!dl.connected() || (millis() - lastByteMs > 15000)) {
        break;
      }
      delay(5);
      continue;
    }

    size_t toRead = min(avail, sizeof(buf));
    int got = stream->readBytes(buf, toRead);
    if (got <= 0) continue;
    lastByteMs = millis();

    size_t written = Update.write(buf, static_cast<size_t>(got));
    if (written != static_cast<size_t>(got)) {
      writeError = true;
      break;
    }

#if defined(MBEDTLS_VERSION_NUMBER) && MBEDTLS_VERSION_NUMBER >= 0x03000000
    mbedtls_sha256_update(&ctx, buf, static_cast<size_t>(got));
#else
    mbedtls_sha256_update_ret(&ctx, buf, static_cast<size_t>(got));
#endif

    totalWritten += written;
    int pct = static_cast<int>((totalWritten * 100) / static_cast<size_t>(contentLen));
    if (pct >= lastPct + 10 || pct == 100) {
      lastPct = pct;
      ui.statusLine = "OTA v" + remoteVersion + " (" + String(pct) + "%)";
      displayUiUpdate(ui, true);
      Serial.printf("[OTA] Progresso: %d%% (%u/%d B)\n",
                    pct, static_cast<unsigned>(totalWritten), contentLen);
    }
  }

  uint8_t digest[32];
#if defined(MBEDTLS_VERSION_NUMBER) && MBEDTLS_VERSION_NUMBER >= 0x03000000
  mbedtls_sha256_finish(&ctx, digest);
#else
  mbedtls_sha256_finish_ret(&ctx, digest);
#endif
  mbedtls_sha256_free(&ctx);
  dl.end();

  String actualSha = bytesToHex32(digest);
  if (writeError || totalWritten != static_cast<size_t>(contentLen) || !actualSha.equalsIgnoreCase(expectedSha)) {
    Update.abort();
    ui.view = prevView;
    ui.statusLine = prevStatus;
    displayUiUpdate(ui, true);
    voiceAssistantResumeAfterOta();
    String err = writeError
                     ? (String("Erro escrita: ") + Update.errorString())
                     : (totalWritten != static_cast<size_t>(contentLen)
                            ? "Download OTA incompleto"
                            : "SHA-256 OTA invalido");
    Serial.printf("[OTA] Abortado! %s (esperado=%s obtido=%s)\n",
                  err.c_str(), expectedSha.c_str(), actualSha.c_str());
    if (statusCb) statusCb("error", remoteVersion, err);
    return false;
  }

  if (!Update.end(true)) {
    ui.view = prevView;
    ui.statusLine = prevStatus;
    displayUiUpdate(ui, true);
    voiceAssistantResumeAfterOta();
    String err = String("Update.end: ") + Update.errorString();
    Serial.printf("[OTA] Falha ao finalizar: %s\n", err.c_str());
    if (statusCb) statusCb("error", remoteVersion, err);
    return false;
  }

  Serial.printf("[OTA] Sucesso! v%s gravado e verificado. Reiniciando...\n", remoteVersion.c_str());
  if (statusCb) statusCb("staged_for_restart", remoteVersion, "");
  ui.statusLine = "Reiniciando v" + remoteVersion;
  displayUiUpdate(ui, true);
  delay(600);
  ESP.restart();
  return true;
}
