#include "broker_client.h"
#include "config.h"
#include "ota_updater.h"
#include "usb_printer.h"
#include "voice_assistant.h"

#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <WebSocketsClient.h>
#include <WiFi.h>
#include <WiFiClient.h>
#include <WiFiClientSecure.h>
#include <mbedtls/sha256.h>
#include <mbedtls/version.h>
#include <esp_heap_caps.h>
#include <ctime>

struct ParsedUrl {
  bool useTls = true;
  String host;
  uint16_t port = 443;
  String basePath;
};

struct PendingPrintJob {
  bool active = false;
  String jobId;
  String printerName;
  String downloadUrl;
  String sha256;
  String format;
  int copies = 1;
};

static AgentConfig* cfgPtr = nullptr;
static UiState* uiPtr = nullptr;
static WebSocketsClient wsClient;
static ParsedUrl parsedBroker;

static String activeDeviceCode;
static String activeUserCode;
static uint32_t lastPairPollMs = 0;
static uint32_t lastReconnectMs = 0;
static uint32_t lastHeartbeatMs = 0;
static uint32_t lastRefreshAttemptMs = 0;
static bool wsStarted = false;
static bool wsConnected = false;
static bool printerUpdatePending = false;
static bool otaCheckPending = false;
static bool otaBootChecked = false;
static uint32_t wsConnectedAtMs = 0;
static uint32_t lastOtaCheckMs = 0;
static PendingPrintJob pendingJob;

static String getHostname() {
  uint64_t mac = ESP.getEfuseMac();
  char buf[32];
  snprintf(buf, sizeof(buf), "ESP32-S3-%04X", static_cast<unsigned>(mac & 0xFFFF));
  return String(buf);
}

static String currentPrinterDriverLabel() {
  String realName = usbPrinterGetName();
  if (realName.length() > 0) return realName;
  return (cfgPtr && cfgPtr->preferredFormat == "tspl") ? "TSPL USB Host" : "ESC/POS USB Host";
}

static ParsedUrl parseBaseUrl(const String& rawUrl) {
  ParsedUrl out;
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

static int64_t currentEpochMs() {
  time_t nowSec = time(nullptr);
  if (nowSec < 1700000000) return 0; // Clock not synced via NTP yet
  return static_cast<int64_t>(nowSec) * 1000LL;
}

static void syncClockIfNeeded() {
  if (currentEpochMs() > 0) return;
  configTime(0, 0, "pool.ntp.org", "time.google.com");
}

static bool httpPostJson(
    const String& url,
    const String& body,
    int& outStatus,
    String& outResponse) {
  HTTPClient http;
  bool useTls = url.startsWith("https://");
  http.setTimeout(12000);

  bool began = false;
  if (useTls) {
    WiFiClientSecure client;
    // Prototype mode: accept TLS cert without hardcoded CA bundle.
    // For production hardware appliances, pin the root CA via setCACert()/esp_crt_bundle_attach.
    client.setInsecure();
    began = http.begin(client, url);
    if (!began) return false;
    http.addHeader("Content-Type", "application/json");
    outStatus = http.POST(body);
    outResponse = http.getString();
    http.end();
    return outStatus > 0;
  } else {
    WiFiClient client;
    began = http.begin(client, url);
    if (!began) return false;
    http.addHeader("Content-Type", "application/json");
    outStatus = http.POST(body);
    outResponse = http.getString();
    http.end();
    return outStatus > 0;
  }
}

static void sendAgentHello() {
  if (!wsConnected || !cfgPtr) return;

  JsonDocument doc;
  doc["type"] = "agent.hello";
  doc["version"] = ALO_FW_VERSION;
  doc["hostname"] = getHostname();
  doc["platform"] = ALO_PLATFORM_NAME;
  doc["arch"] = "xtensa-lx7";
  doc["fwTarget"] = ALO_FW_TARGET;

  JsonArray formats = doc["supportedFormats"].to<JsonArray>();
  if (cfgPtr->preferredFormat == "tspl") {
    formats.add("tspl");
    formats.add("escpos");
  } else {
    formats.add("escpos");
    formats.add("tspl");
  }

  JsonArray printers = doc["printers"].to<JsonArray>();
  JsonObject p = printers.add<JsonObject>();
  p["name"] = ALO_DEDICATED_PRINTER_NAME;
  p["driver"] = currentPrinterDriverLabel();
  p["isDefault"] = true;
  p["status"] = usbPrinterIsConnected() ? "online" : "waiting_usb";

  doc["defaultLabelPrinter"] = ALO_DEDICATED_PRINTER_NAME;

  String out;
  serializeJson(doc, out);
  wsClient.sendTXT(out);
  Serial.printf("[WS] agent.hello enviado (%s)\n", ALO_DEDICATED_PRINTER_NAME);
}

static void sendPrintersUpdate() {
  if (!wsConnected || !cfgPtr) return;

  JsonDocument doc;
  doc["type"] = "agent.printers";
  JsonArray printers = doc["printers"].to<JsonArray>();
  JsonObject p = printers.add<JsonObject>();
  p["name"] = ALO_DEDICATED_PRINTER_NAME;
  p["driver"] = currentPrinterDriverLabel();
  p["isDefault"] = true;
  p["status"] = usbPrinterIsConnected() ? "online" : "waiting_usb";
  doc["defaultLabelPrinter"] = ALO_DEDICATED_PRINTER_NAME;

  String out;
  serializeJson(doc, out);
  wsClient.sendTXT(out);
  Serial.printf("[WS] agent.printers atualizado: %s (%s)\n",
                ALO_DEDICATED_PRINTER_NAME, currentPrinterDriverLabel().c_str());
}

static void sendJobStatus(const String& jobId, const char* status, const String& error = "") {
  if (!wsConnected) return;
  JsonDocument doc;
  doc["type"] = "job.status";
  doc["jobId"] = jobId;
  doc["status"] = status;
  if (error.length() > 0) {
    doc["error"] = error;
  }
  String out;
  serializeJson(doc, out);
  wsClient.sendTXT(out);
}

static void sendUpdateStatus(const char* state, const String& stagedVersion, const String& error) {
  if (!wsConnected) return;
  JsonDocument doc;
  doc["type"] = "agent.update_status";
  JsonObject st = doc["updateStatus"].to<JsonObject>();
  st["state"] = state;
  st["currentVersion"] = ALO_FW_VERSION;
  if (stagedVersion.length() > 0) {
    st["stagedVersion"] = stagedVersion;
  }
  if (error.length() > 0) {
    st["error"] = error;
  }
  int64_t nowMs = currentEpochMs();
  if (nowMs > 0) {
    st["lastCheckedAt"] = nowMs;
  }
  String out;
  serializeJson(doc, out);
  wsClient.sendTXT(out);
}

static void applyRemoteDeviceConfig(JsonVariantConst cfgObj) {
  if (!cfgPtr || !cfgObj.is<JsonObjectConst>()) return;
  bool nvsChanged = false;

  if (cfgObj["printFormat"].is<const char*>()) {
    String fmt = String(cfgObj["printFormat"].as<const char*>());
    if ((fmt == "tspl" || fmt == "escpos") && fmt != cfgPtr->preferredFormat) {
      cfgPtr->preferredFormat = fmt;
      nvsChanged = true;
    }
  }
  if (cfgObj["escposMode"].is<const char*>()) {
    String em = String(cfgObj["escposMode"].as<const char*>());
    if ((em == "gap" || em == "continuous") && em != cfgPtr->escposMode) {
      cfgPtr->escposMode = em;
      nvsChanged = true;
    }
  }
  if (cfgObj["voiceEnabled"].is<bool>()) {
    cfgPtr->voiceEnabled = cfgObj["voiceEnabled"].as<bool>();
  }
  if (cfgObj["wakeWordCutoff"].is<float>() || cfgObj["wakeWordCutoff"].is<double>()) {
    cfgPtr->wakeWordCutoff = cfgObj["wakeWordCutoff"].as<float>();
  }
  if (cfgObj["speakerGain"].is<float>() || cfgObj["speakerGain"].is<double>()) {
    cfgPtr->speakerGain = cfgObj["speakerGain"].as<float>();
  }
  if (cfgObj["otaAutoUpdate"].is<bool>()) {
    cfgPtr->otaAutoUpdate = cfgObj["otaAutoUpdate"].as<bool>();
  }
  if (cfgObj["otaChannel"].is<const char*>()) {
    String ch = String(cfgObj["otaChannel"].as<const char*>());
    if (ch == "stable" || ch == "beta") {
      cfgPtr->otaChannel = ch;
    }
  }

  if (nvsChanged) {
    storageSaveWifi(*cfgPtr);
    sendAgentHello();
  }
  if (uiPtr) {
    uiPtr->formatLabel = (cfgPtr->preferredFormat == "tspl") ? "TSPL" : "ESC/POS";
    displayUiUpdate(*uiPtr, true);
  }
  voiceAssistantApplyConfig(cfgPtr->voiceEnabled, cfgPtr->wakeWordCutoff, cfgPtr->speakerGain);
  Serial.printf("[CFG] Config remota aplicada: fmt=%s voz=%d cutoff=%.2f gain=%.2f ota=%d/%s\n",
                cfgPtr->preferredFormat.c_str(),
                cfgPtr->voiceEnabled ? 1 : 0,
                cfgPtr->wakeWordCutoff,
                cfgPtr->speakerGain,
                cfgPtr->otaAutoUpdate ? 1 : 0,
                cfgPtr->otaChannel.c_str());
}

static void handleIncomingWsMessage(const uint8_t* payload, size_t length) {
  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, payload, length);
  if (err) return;

  const char* type = doc["type"] | "";
  if (strcmp(type, "broker.welcome") == 0) {
    String label = doc["label"] | "";
    if (label.length() > 0 && cfgPtr) {
      cfgPtr->label = label;
    }
    if (uiPtr) {
      uiPtr->stationLabel = cfgPtr ? cfgPtr->label : "";
      uiPtr->view = UiView::ONLINE;
      uiPtr->statusLine = "Pronto para imprimir";
      displayUiUpdate(*uiPtr);
    }
    wsConnectedAtMs = millis();
    otaMarkBootValidOnce();
    sendAgentHello();
    if (doc["deviceConfig"].is<JsonObjectConst>()) {
      applyRemoteDeviceConfig(doc["deviceConfig"]);
    }
    return;
  }

  if (strcmp(type, "agent.config") == 0) {
    applyRemoteDeviceConfig(doc["config"]);
    return;
  }

  if (strcmp(type, "agent.check_update") == 0) {
    Serial.println("[OTA] Checagem remota solicitada pelo painel.");
    otaCheckPending = true;
    return;
  }

  if (strcmp(type, "agent.revoked") == 0) {
    String reason = doc["reason"] | "revogado";
    Serial.printf("[WS] Dispositivo revogado: %s\n", reason.c_str());
    wsClient.disconnect();
    wsStarted = false;
    wsConnected = false;
    if (cfgPtr) storageClearPairing(*cfgPtr);
    activeDeviceCode = "";
    activeUserCode = "";
    if (uiPtr) {
      uiPtr->view = UiView::ERROR;
      uiPtr->errorText = "Dispositivo revogado";
      uiPtr->statusLine = "Gerando novo codigo...";
      displayUiUpdate(*uiPtr, true);
    }
    delay(2000);
    return;
  }

  if (strcmp(type, "agent.restart") == 0) {
    Serial.println("[WS] Reinicio remoto solicitado.");
    delay(300);
    ESP.restart();
    return;
  }

  if (strcmp(type, "print.job") == 0) {
    if (pendingJob.active) {
      sendJobStatus(String(doc["jobId"] | ""), "failed", "Impressora ocupada");
      return;
    }
    pendingJob.active = true;
    pendingJob.jobId = String(doc["jobId"] | "");
    pendingJob.printerName = String(doc["printerName"] | "");
    pendingJob.downloadUrl = String(doc["downloadUrl"] | "");
    pendingJob.sha256 = String(doc["sha256"] | "");
    pendingJob.format = String(doc["format"] | "escpos");
    pendingJob.copies = doc["copies"] | 1;
    Serial.printf("[JOB] Enfileirado #%s formato=%s\n",
                  pendingJob.jobId.substring(0, 8).c_str(),
                  pendingJob.format.c_str());
    return;
  }
}

static void wsEvent(WStype_t type, uint8_t* payload, size_t length) {
  switch (type) {
    case WStype_CONNECTED:
      wsConnected = true;
      lastHeartbeatMs = millis();
      Serial.println("[WS] Conectado ao Broker!");
      break;

    case WStype_DISCONNECTED:
      wsConnected = false;
      Serial.println("[WS] Desconectado do Broker.");
      if (uiPtr && cfgPtr && cfgPtr->isPaired() && !pendingJob.active) {
        uiPtr->view = UiView::CONNECTING;
        uiPtr->statusLine = "Reconectando ao Broker...";
        displayUiUpdate(*uiPtr);
      }
      break;

    case WStype_TEXT:
      handleIncomingWsMessage(payload, length);
      break;

    default:
      break;
  }
}

bool brokerInitPairingRequest(
    const AgentConfig& cfg,
    String& outDeviceCode,
    String& outUserCode,
    String& outError) {
  JsonDocument reqDoc;
  reqDoc["hostname"] = getHostname();
  reqDoc["platform"] = ALO_PLATFORM_NAME;
  reqDoc["version"] = ALO_FW_VERSION;
  reqDoc["hardwareId"] = getFactoryHardwareId();
  reqDoc["preferredUserCode"] = getFactoryClaimCode();
  String reqBody;
  serializeJson(reqDoc, reqBody);

  int status = 0;
  String resp;
  String url = cfg.brokerUrl + "/api/agents/pair/init";
  if (!httpPostJson(url, reqBody, status, resp)) {
    outError = "Sem resposta do servidor";
    Serial.printf("[PAIR] Falha init (rede): %s\n", url.c_str());
    return false;
  }
  if (status == 409) {
    outError = "Aparelho ja vinculado em outra conta. Desvincule primeiro.";
    Serial.printf("[PAIR] Claim Once bloqueado (HTTP 409): %s\n", resp.c_str());
    return false;
  }
  if (status != 201) {
    outError = "Erro do servidor (HTTP " + String(status) + ")";
    Serial.printf("[PAIR] Falha init (HTTP %d): %s\n", status, resp.c_str());
    return false;
  }

  JsonDocument resDoc;
  if (deserializeJson(resDoc, resp)) {
    outError = "Resposta invalida do servidor";
    return false;
  }

  outDeviceCode = String(resDoc["deviceCode"] | "");
  outUserCode = String(resDoc["userCode"] | "");
  if (!outDeviceCode.length() || !outUserCode.length()) {
    outError = "Codigo de pareamento ausente";
    return false;
  }

  Serial.printf("[PAIR] Codigo gerado: %s\n", outUserCode.c_str());
  return true;
}

bool brokerPollPairingRequest(
    AgentConfig& cfg,
    const String& deviceCode,
    String& outStatus) {
  outStatus = "error";
  if (!deviceCode.length()) {
    outStatus = "expired";
    return false;
  }

  JsonDocument reqDoc;
  reqDoc["deviceCode"] = deviceCode;
  String reqBody;
  serializeJson(reqDoc, reqBody);

  int status = 0;
  String resp;
  String url = cfg.brokerUrl + "/api/agents/pair/poll";
  if (!httpPostJson(url, reqBody, status, resp)) {
    return false;
  }

  if (status == 202) {
    outStatus = "pending";
    return true;
  }
  if (status == 410) {
    outStatus = "expired";
    return true;
  }
  if (status != 200) {
    return false;
  }

  JsonDocument resDoc;
  if (deserializeJson(resDoc, resp)) {
    return false;
  }
  if (String(resDoc["status"] | "") != "approved") {
    outStatus = "pending";
    return true;
  }

  cfg.agentId = String(resDoc["agentId"] | "");
  cfg.tenantId = String(resDoc["tenantId"] | "");
  cfg.label = String(resDoc["label"] | "ESP32-S3");
  cfg.accessToken = String(resDoc["accessToken"] | "");
  cfg.refreshToken = String(resDoc["refreshToken"] | "");
  cfg.accessTokenExpiresAt = resDoc["accessTokenExpiresAt"] | 0LL;
  cfg.setupCode = getFactoryClaimCode();
  storageSaveCredentials(cfg);

  outStatus = "approved";
  Serial.printf("[PAIR] Pareado! station=%s agentId=%s\n",
                cfg.label.c_str(), cfg.agentId.c_str());
  return true;
}

static bool initPairing() {
  if (!cfgPtr) return false;
  String errMsg;
  if (!brokerInitPairingRequest(*cfgPtr, activeDeviceCode, activeUserCode, errMsg)) {
    return false;
  }
  lastPairPollMs = millis();
  if (uiPtr) {
    uiPtr->view = UiView::PAIRING;
    uiPtr->pairingCode = activeUserCode;
    uiPtr->statusLine = "Aguardando aprovacao...";
    displayUiUpdate(*uiPtr, true);
  }
  return true;
}

static void pollPairing() {
  if (!cfgPtr || !activeDeviceCode.length()) return;
  String status;
  if (!brokerPollPairingRequest(*cfgPtr, activeDeviceCode, status)) return;

  if (status == "expired") {
    Serial.println("[PAIR] Codigo expirado; gerando novo.");
    activeDeviceCode = "";
    activeUserCode = "";
    return;
  }
  if (status != "approved") return;

  activeDeviceCode = "";
  activeUserCode = "";
  if (uiPtr) {
    uiPtr->stationLabel = cfgPtr->label;
    uiPtr->view = UiView::CONNECTING;
    uiPtr->statusLine = "Conectando WebSocket...";
    displayUiUpdate(*uiPtr, true);
  }
}

static bool refreshTokens() {
  if (!cfgPtr || !cfgPtr->refreshToken.length()) return false;
  lastRefreshAttemptMs = millis();

  JsonDocument reqDoc;
  reqDoc["refreshToken"] = cfgPtr->refreshToken;
  String reqBody;
  serializeJson(reqDoc, reqBody);

  int status = 0;
  String resp;
  String url = cfgPtr->brokerUrl + "/api/agents/token/refresh";
  if (!httpPostJson(url, reqBody, status, resp)) {
    return false;
  }

  if (status == 401 || status == 403) {
    Serial.printf("[AUTH] Refresh rejeitado (HTTP %d); limpando pareamento.\n", status);
    storageClearPairing(*cfgPtr);
    wsStarted = false;
    wsConnected = false;
    return false;
  }
  if (status != 200) return false;

  JsonDocument resDoc;
  if (deserializeJson(resDoc, resp)) return false;

  cfgPtr->accessToken = String(resDoc["accessToken"] | "");
  cfgPtr->refreshToken = String(resDoc["refreshToken"] | "");
  cfgPtr->accessTokenExpiresAt = resDoc["accessTokenExpiresAt"] | 0LL;
  storageSaveCredentials(*cfgPtr);
  Serial.println("[AUTH] Token rotacionado e salvo em NVS.");
  return true;
}

static void startWebSocket() {
  if (!cfgPtr || !cfgPtr->accessToken.length()) return;
  parsedBroker = parseBaseUrl(cfgPtr->brokerUrl);
  String wsPath = parsedBroker.basePath + "/ws/agent";

  wsClient.onEvent(wsEvent);
  wsClient.setReconnectInterval(4000);
  String headers = "Authorization: Bearer " + cfgPtr->accessToken;
  wsClient.setExtraHeaders(headers.c_str());

  if (parsedBroker.useTls) {
    wsClient.beginSSL(parsedBroker.host.c_str(), parsedBroker.port, wsPath.c_str());
  } else {
    wsClient.begin(parsedBroker.host.c_str(), parsedBroker.port, wsPath.c_str());
  }
  wsStarted = true;
  lastReconnectMs = millis();
  Serial.printf("[WS] Iniciando %s://%s:%u%s\n",
                parsedBroker.useTls ? "wss" : "ws",
                parsedBroker.host.c_str(),
                parsedBroker.port,
                wsPath.c_str());
}

static String sha256ToHex(const uint8_t digest[32]) {
  static const char hex[] = "0123456789abcdef";
  char out[65];
  for (int i = 0; i < 32; i++) {
    out[i * 2] = hex[(digest[i] >> 4) & 0x0F];
    out[i * 2 + 1] = hex[digest[i] & 0x0F];
  }
  out[64] = '\0';
  return String(out);
}

static bool downloadWithSha256(
    const String& url,
    const String& bearerToken,
    uint8_t** outBuf,
    size_t& outLen,
    String& outHexSha,
    String& outError) {
  *outBuf = nullptr;
  outLen = 0;

  HTTPClient http;
  http.setTimeout(15000);
  bool useTls = url.startsWith("https://");

  WiFiClient plainClient;
  WiFiClientSecure secureClient;
  if (useTls) {
    secureClient.setInsecure();
    if (!http.begin(secureClient, url)) {
      outError = "Falha TLS ao abrir blob";
      return false;
    }
  } else {
    if (!http.begin(plainClient, url)) {
      outError = "Falha HTTP ao abrir blob";
      return false;
    }
  }

  http.addHeader("Authorization", "Bearer " + bearerToken);
  int code = http.GET();
  if (code != 200) {
    outError = "HTTP " + String(code) + " no download";
    http.end();
    return false;
  }

  int contentLen = http.getSize();
  if (contentLen > static_cast<int>(ALO_MAX_PAYLOAD_BYTES)) {
    outError = "Payload excede limite (512KB)";
    http.end();
    return false;
  }

  size_t capacity = (contentLen > 0) ? static_cast<size_t>(contentLen) : 65536;
  uint8_t* buf = static_cast<uint8_t*>(
      psramFound() ? ps_malloc(capacity) : malloc(capacity));
  if (!buf) {
    outError = "Sem memoria PSRAM/RAM";
    http.end();
    return false;
  }

  mbedtls_sha256_context ctx;
  mbedtls_sha256_init(&ctx);
#if defined(MBEDTLS_VERSION_NUMBER) && MBEDTLS_VERSION_NUMBER >= 0x03000000
  mbedtls_sha256_starts(&ctx, 0);
#else
  mbedtls_sha256_starts_ret(&ctx, 0);
#endif

  WiFiClient* stream = http.getStreamPtr();
  size_t total = 0;
  uint32_t lastByteMs = millis();

  while (http.connected() && (contentLen < 0 || total < static_cast<size_t>(contentLen))) {
    size_t avail = stream->available();
    if (avail == 0) {
      if (millis() - lastByteMs > 8000) break;
      delay(5);
      continue;
    }
    if (total + avail > capacity) {
      size_t newCap = min(static_cast<size_t>(ALO_MAX_PAYLOAD_BYTES), max(capacity * 2, total + avail));
      if (total + avail > newCap) {
        outError = "Payload excedeu 512KB";
        free(buf);
        mbedtls_sha256_free(&ctx);
        http.end();
        return false;
      }
      uint8_t* grown = static_cast<uint8_t*>(
          psramFound() ? ps_realloc(buf, newCap) : realloc(buf, newCap));
      if (!grown) {
        outError = "Falha realocar PSRAM";
        free(buf);
        mbedtls_sha256_free(&ctx);
        http.end();
        return false;
      }
      buf = grown;
      capacity = newCap;
    }

    int readBytes = stream->readBytes(buf + total, avail);
    if (readBytes > 0) {
#if defined(MBEDTLS_VERSION_NUMBER) && MBEDTLS_VERSION_NUMBER >= 0x03000000
      mbedtls_sha256_update(&ctx, buf + total, static_cast<size_t>(readBytes));
#else
      mbedtls_sha256_update_ret(&ctx, buf + total, static_cast<size_t>(readBytes));
#endif
      total += static_cast<size_t>(readBytes);
      lastByteMs = millis();
    }
  }

  uint8_t digest[32];
#if defined(MBEDTLS_VERSION_NUMBER) && MBEDTLS_VERSION_NUMBER >= 0x03000000
  mbedtls_sha256_finish(&ctx, digest);
#else
  mbedtls_sha256_finish_ret(&ctx, digest);
#endif
  mbedtls_sha256_free(&ctx);
  http.end();

  if (total == 0) {
    free(buf);
    outError = "Download vazio";
    return false;
  }

  *outBuf = buf;
  outLen = total;
  outHexSha = sha256ToHex(digest);
  return true;
}

static void processPendingJob() {
  if (!pendingJob.active || !cfgPtr) return;
  PendingPrintJob job = pendingJob;
  pendingJob.active = false;

  if (uiPtr) {
    uiPtr->view = UiView::PRINTING;
    uiPtr->activeJobShort = job.jobId.substring(0, 8);
    uiPtr->activeJobBytes = 0;
    displayUiUpdate(*uiPtr, true);
  }

  sendJobStatus(job.jobId, "downloading");
  wsClient.loop();

  uint8_t* rawBuf = nullptr;
  size_t rawLen = 0;
  String actualSha;
  String errMsg;

  bool dlOk = downloadWithSha256(
      job.downloadUrl, cfgPtr->accessToken, &rawBuf, rawLen, actualSha, errMsg);
  if (!dlOk) {
    Serial.printf("[JOB] Erro download: %s\n", errMsg.c_str());
    sendJobStatus(job.jobId, "failed", errMsg);
    if (uiPtr) {
      uiPtr->view = UiView::ERROR;
      uiPtr->errorText = "Falha no download";
      uiPtr->statusLine = errMsg;
      displayUiUpdate(*uiPtr, true);
    }
    return;
  }

  if (!actualSha.equalsIgnoreCase(job.sha256)) {
    free(rawBuf);
    Serial.printf("[JOB] SHA-256 invalido! esperado=%s obtido=%s\n",
                  job.sha256.c_str(), actualSha.c_str());
    sendJobStatus(job.jobId, "failed", "SHA-256 mismatch");
    if (uiPtr) {
      uiPtr->view = UiView::ERROR;
      uiPtr->errorText = "SHA-256 invalido";
      uiPtr->statusLine = "Etiqueta bloqueada por seguranca";
      displayUiUpdate(*uiPtr, true);
    }
    return;
  }

  if (job.format == "pdf" || (rawLen >= 5 && memcmp(rawBuf, "%PDF-", 5) == 0)) {
    free(rawBuf);
    Serial.println("[JOB] Rejeitado: payload PDF nao suportado no ESP32.");
    sendJobStatus(job.jobId, "failed", "Formato PDF nao suportado no ESP32 (use ESC/POS ou TSPL)");
    if (uiPtr) {
      uiPtr->view = UiView::ERROR;
      uiPtr->errorText = "PDF nao suportado";
      uiPtr->statusLine = "Use ESC/POS ou TSPL no Broker";
      displayUiUpdate(*uiPtr, true);
    }
    return;
  }

  if (uiPtr) {
    uiPtr->activeJobBytes = rawLen;
    displayUiUpdate(*uiPtr, true);
  }

  if (!usbPrinterIsConnected()) {
    free(rawBuf);
    sendJobStatus(job.jobId, "failed", "Impressora USB desconectada");
    if (uiPtr) {
      uiPtr->view = UiView::ERROR;
      uiPtr->errorText = "Impressora desconectada";
      uiPtr->statusLine = "Conecte o cabo USB OTG";
      displayUiUpdate(*uiPtr, true);
    }
    return;
  }

  sendJobStatus(job.jobId, "printing");
  wsClient.loop();

  bool printOk = usbPrinterWrite(rawBuf, rawLen, ALO_USB_WRITE_TIMEOUT_MS);
  free(rawBuf);

  if (printOk) {
    sendJobStatus(job.jobId, "printed");
    if (uiPtr) {
      uiPtr->printedCount += static_cast<uint32_t>(max(1, job.copies));
      uiPtr->view = UiView::ONLINE;
      uiPtr->statusLine = "Impresso!";
      displayUiUpdate(*uiPtr, true);
    }
    Serial.printf("[JOB] Impresso #%s (%u bytes)\n",
                  job.jobId.substring(0, 8).c_str(),
                  static_cast<unsigned>(rawLen));
  } else {
    sendJobStatus(job.jobId, "failed", "Erro na escrita USB");
    if (uiPtr) {
      uiPtr->view = UiView::ERROR;
      uiPtr->errorText = "Erro na impressora USB";
      uiPtr->statusLine = "Verifique papel/energia/cabo";
      displayUiUpdate(*uiPtr, true);
    }
  }
}

void brokerClientBegin(AgentConfig& cfg, UiState& ui) {
  cfgPtr = &cfg;
  uiPtr = &ui;
  parsedBroker = parseBaseUrl(cfg.brokerUrl);
  ui.usbConnected = usbPrinterIsConnected();
  ui.usbPrinterName = usbPrinterGetName();
  if (ui.usbConnected) {
    printerUpdatePending = true;
  }
  syncClockIfNeeded();
}

void brokerClientNotifyPrinterChanged(bool connected, const String& printerName) {
  if (uiPtr) {
    uiPtr->usbConnected = connected;
    uiPtr->usbPrinterName = printerName;
    displayUiUpdate(*uiPtr);
  }
  printerUpdatePending = true;
}

bool brokerClientIsOnline() {
  return wsConnected;
}

String brokerClientGetBaseUrl() {
  if (!cfgPtr) return "";
  String base = cfgPtr->brokerUrl;
  base.trim();
  while (base.endsWith("/")) base.remove(base.length() - 1);
  return base;
}

String brokerClientGetAccessToken() {
  if (!cfgPtr) return "";
  return cfgPtr->accessToken;
}

static int hexVal(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

static String urlDecodeSimple(const String& encoded) {
  String out;
  out.reserve(encoded.length());
  for (size_t i = 0; i < encoded.length(); i++) {
    char c = encoded[i];
    if (c == '%' && i + 2 < encoded.length()) {
      int h1 = hexVal(encoded[i + 1]);
      int h2 = hexVal(encoded[i + 2]);
      if (h1 >= 0 && h2 >= 0) {
        out += static_cast<char>((h1 << 4) | h2);
        i += 2;
        continue;
      }
    } else if (c == '+') {
      out += ' ';
      continue;
    }
    out += c;
  }
  return out;
}

bool brokerClientUploadVoiceWav(
    const uint8_t* wavData,
    size_t wavLen,
    VoiceHttpCallback onPcmChunk,
    void (*onHeadersReady)(const String& transcript, const String& reply),
    String& outTranscript,
    String& outReply,
    String& outError) {
  outTranscript = "";
  outReply = "";
  outError = "";

  if (!cfgPtr || cfgPtr->accessToken.length() == 0 || WiFi.status() != WL_CONNECTED) {
    outError = "Sem conexao com Broker";
    return false;
  }
  if (!wavData || wavLen < 44) {
    outError = "Audio invalido";
    return false;
  }

  String base = cfgPtr->brokerUrl;
  base.trim();
  while (base.endsWith("/")) base.remove(base.length() - 1);
  String url = base + "/api/agents/voice/command";

  bool useTls = url.startsWith("https://");
  HTTPClient http;
  http.setTimeout(25000);

  WiFiClient plainClient;
  WiFiClientSecure tlsClient;
  bool began = false;
  if (useTls) {
    tlsClient.setInsecure();
    began = http.begin(tlsClient, url);
  } else {
    began = http.begin(plainClient, url);
  }
  if (!began) {
    outError = "Falha HTTP ao conectar";
    return false;
  }

  const char* headerKeys[] = {
      "X-Alo-Intent",
      "X-Alo-Transcript",
      "X-Alo-Reply",
      "X-Alo-Job-Id",
      "X-Alo-Copies",
  };
  http.collectHeaders(headerKeys, 5);
  http.addHeader("Content-Type", "audio/wav");
  http.addHeader("Authorization", "Bearer " + cfgPtr->accessToken);

  Serial.printf("[VOICE] Enviando WAV (%u bytes) para %s\n",
                static_cast<unsigned>(wavLen), url.c_str());

  int code = http.POST(const_cast<uint8_t*>(wavData), wavLen);
  if (code != 200) {
    String errBody = http.getString();
    outError = "HTTP " + String(code);
    Serial.printf("[VOICE] Erro HTTP %d: %s\n", code, errBody.c_str());
    http.end();
    return false;
  }

  outTranscript = urlDecodeSimple(http.header("X-Alo-Transcript"));
  outReply = urlDecodeSimple(http.header("X-Alo-Reply"));
  String intent = http.header("X-Alo-Intent");
  String jobId = http.header("X-Alo-Job-Id");
  Serial.printf("[VOICE] Intent=%s Job=%s Transcript='%s' Reply='%s'\n",
                intent.c_str(), jobId.c_str(), outTranscript.c_str(), outReply.c_str());

  if (onHeadersReady) {
    onHeadersReady(outTranscript, outReply);
  }

  int contentLen = http.getSize();
  WiFiClient* stream = http.getStreamPtr();
  uint8_t chunkBuf[2048];
  size_t totalRead = 0;
  uint32_t lastByteMs = millis();

  while (http.connected() && (contentLen < 0 || totalRead < static_cast<size_t>(contentLen))) {
    size_t avail = stream->available();
    if (avail == 0) {
      if (millis() - lastByteMs > 4000) break;
      delay(2);
      continue;
    }
    size_t toRead = min(avail, sizeof(chunkBuf));
    int n = stream->readBytes(chunkBuf, toRead);
    if (n > 0) {
      totalRead += static_cast<size_t>(n);
      lastByteMs = millis();
      if (onPcmChunk) {
        onPcmChunk(chunkBuf, static_cast<size_t>(n));
      }
    }
  }

  http.end();
  Serial.printf("[VOICE] Audio TTS reproduzido (%u bytes PCM)\n", static_cast<unsigned>(totalRead));

  // Pump WebSocket immediately so any print.job dispatched by the broker is picked up fast
  if (wsStarted) {
    wsClient.loop();
  }
  return true;
}

void brokerClientLoop() {
  if (!cfgPtr || WiFi.status() != WL_CONNECTED) return;

  // Step 1: Pair via OAuth Device Flow if not paired yet
  if (!cfgPtr->isPaired()) {
    if (!activeDeviceCode.length()) {
      if (millis() - lastPairPollMs > 3000 || lastPairPollMs == 0) {
        if (!initPairing()) {
          lastPairPollMs = millis();
          if (uiPtr) {
            uiPtr->view = UiView::ERROR;
            uiPtr->errorText = "Broker indisponivel";
            uiPtr->statusLine = cfgPtr->brokerUrl;
            displayUiUpdate(*uiPtr);
          }
        }
      }
    } else if (millis() - lastPairPollMs >= ALO_PAIR_POLL_INTERVAL_MS) {
      lastPairPollMs = millis();
      pollPairing();
    }
    return;
  }

  // Step 2: Refresh JWT before expiry (or right after boot if clock isn't synced yet)
  int64_t nowMs = currentEpochMs();
  bool needsRefresh = !cfgPtr->accessToken.length() ||
                      (nowMs > 0 && cfgPtr->accessTokenExpiresAt > 0 &&
                       nowMs + ALO_TOKEN_REFRESH_MARGIN_MS >= cfgPtr->accessTokenExpiresAt);

  if (needsRefresh && (millis() - lastRefreshAttemptMs > 10000 || lastRefreshAttemptMs == 0)) {
    if (refreshTokens()) {
      if (wsStarted) {
        wsClient.disconnect();
        wsStarted = false;
        wsConnected = false;
      }
    }
    if (!cfgPtr->isPaired()) return;
  }

  // Step 3: Start / maintain outbound WebSocket
  if (!wsStarted && cfgPtr->accessToken.length()) {
    startWebSocket();
  }

  if (wsStarted) {
    wsClient.loop();
  }

  if (wsConnected) {
    if (printerUpdatePending) {
      printerUpdatePending = false;
      sendPrintersUpdate();
    }

    if (millis() - lastHeartbeatMs >= ALO_HEARTBEAT_INTERVAL_MS) {
      lastHeartbeatMs = millis();
      JsonDocument ping;
      ping["type"] = "ping";
      ping["ts"] = (nowMs > 0) ? nowMs : static_cast<int64_t>(millis());
      String out;
      serializeJson(ping, out);
      wsClient.sendTXT(out);
    }

    if (pendingJob.active) {
      processPendingJob();
    } else if (!voiceAssistantIsBusy() && uiPtr) {
      bool bootDue = cfgPtr->otaAutoUpdate && !otaBootChecked &&
                     wsConnectedAtMs > 0 &&
                     (millis() - wsConnectedAtMs) >= ALO_OTA_BOOT_CHECK_DELAY_MS;
      bool periodicDue = cfgPtr->otaAutoUpdate && otaBootChecked &&
                         (millis() - lastOtaCheckMs) >= ALO_OTA_CHECK_INTERVAL_MS;
      if (otaCheckPending || bootDue || periodicDue) {
        otaCheckPending = false;
        otaBootChecked = true;
        lastOtaCheckMs = millis();
        otaCheckAndApply(*cfgPtr, *uiPtr, sendUpdateStatus);
      }
    }
  } else if (wsStarted && millis() - lastReconnectMs > 25000) {
    // Rotate token once if repeated WS reconnects stall (e.g., expired JWT after reboot)
    lastReconnectMs = millis();
    if (millis() - lastRefreshAttemptMs > 15000) {
      if (refreshTokens()) {
        wsClient.disconnect();
        wsStarted = false;
      }
    }
  }
}
