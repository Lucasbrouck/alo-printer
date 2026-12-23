#include "wifi_portal.h"
#include "config.h"

#include <WiFi.h>
#include <WebServer.h>
#include <DNSServer.h>

static DNSServer dnsServer;
static WebServer webServer(80);
static AgentConfig* activeCfg = nullptr;
static bool portalActive = false;

static String escapeHtml(const String& s) {
  String out;
  out.reserve(s.length() + 16);
  for (size_t i = 0; i < s.length(); i++) {
    char c = s[i];
    if (c == '&') out += "&amp;";
    else if (c == '<') out += "&lt;";
    else if (c == '>') out += "&gt;";
    else if (c == '"') out += "&quot;";
    else out += c;
  }
  return out;
}

static void handleRoot() {
  int n = WiFi.scanNetworks();
  String netItems;
  for (int i = 0; i < n && i < 12; i++) {
    String ssid = WiFi.SSID(i);
    if (!ssid.length()) continue;
    int rssi = WiFi.RSSI(i);
    String esc = escapeHtml(ssid);
    netItems += "<button type='button' class='net' onclick=\"document.getElementById('ssid').value='" +
                esc + "'\"><span>" + esc + "</span><small>" + String(rssi) + " dBm</small></button>";
  }
  WiFi.scanDelete();

  String selEscpos = (activeCfg && activeCfg->preferredFormat == "escpos") ? "selected" : "";
  String selTspl = (activeCfg && activeCfg->preferredFormat == "tspl") ? "selected" : "";
  String selGap = (activeCfg && activeCfg->escposMode == "gap") ? "selected" : "";
  String selCont = (activeCfg && activeCfg->escposMode == "continuous") ? "selected" : "";
  String curSsid = activeCfg ? escapeHtml(activeCfg->wifiSsid) : "";
  String curBroker = activeCfg ? escapeHtml(activeCfg->brokerUrl) : ALO_DEFAULT_BROKER_URL;

  String html = R"HTML(<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Alô Printer ESP32 — Configurar</title>
<style>
body{margin:0;padding:18px;font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#0a0f1c;color:#f1f5f9}
.card{max-width:420px;margin:0 auto;background:#111827;border:1px solid #1f2937;border-radius:14px;padding:20px}
h1{font-size:1.25rem;margin:0 0 6px}
p{color:#94a3b8;font-size:.86rem;margin:0 0 16px}
label{display:block;font-size:.8rem;color:#cbd5e1;margin:12px 0 4px}
input,select{width:100%;box-sizing:border-box;padding:11px 12px;border-radius:9px;border:1px solid #334155;background:#0f172a;color:#f8fafc;font-size:.95rem}
button[type=submit]{width:100%;margin-top:18px;padding:12px;border:0;border-radius:10px;background:#22c55e;color:#052e16;font-weight:700;font-size:1rem;cursor:pointer}
.nets{display:flex;flex-direction:column;gap:6px;margin-bottom:8px}
.net{display:flex;justify-content:space-between;align-items:center;background:#1e293b;border:1px solid #334155;color:#f8fafc;padding:9px 11px;border-radius:8px;font-size:.88rem;cursor:pointer}
.net small{color:#94a3b8}
</style></head><body><div class="card">
<h1>Alô Printer (ESP32-S3)</h1>
<p>Escolha o Wi-Fi da loja e o modo da sua impressora de etiquetas.</p>
<div class="nets">)HTML";

  html += netItems;
  html += R"HTML(</div><form method="POST" action="/save">
<label for="ssid">Nome do Wi-Fi (SSID)</label>
<input id="ssid" name="ssid" required value=")HTML" + curSsid + R"HTML(">
<label for="pass">Senha do Wi-Fi</label>
<input id="pass" name="pass" type="password" placeholder="Digite a senha">
<label for="broker">URL do Broker Alô Printer</label>
<input id="broker" name="broker" required value=")HTML" + curBroker + R"HTML(">
<label for="fmt">Protocolo da impressora</label>
<select id="fmt" name="fmt">
  <option value="escpos" )HTML" + selEscpos + R"HTML(>ESC/POS (Genérica / Cupom / Etiqueta)</option>
  <option value="tspl" )HTML" + selTspl + R"HTML(>TSPL (4Barcode / Elgin L42 / Xprinter)</option>
</select>
<label for="emode">Avanço de papel (ESC/POS)</label>
<select id="emode" name="emode">
  <option value="gap" )HTML" + selGap + R"HTML(>Etiqueta com GAP (GS FF)</option>
  <option value="continuous" )HTML" + selCont + R"HTML(>Rolo contínuo / Cupom (corte)</option>
</select>
<button type="submit">Salvar e Conectar</button>
</form></div></body></html>)HTML";

  webServer.send(200, "text/html; charset=utf-8", html);
}

static void handleSave() {
  if (!activeCfg) {
    webServer.send(500, "text/plain", "Config unavailable");
    return;
  }

  String ssid = webServer.arg("ssid");
  ssid.trim();
  if (!ssid.length()) {
    webServer.send(400, "text/plain; charset=utf-8", "Informe o nome da rede Wi-Fi.");
    return;
  }

  activeCfg->wifiSsid = ssid;
  String pass = webServer.arg("pass");
  if (pass.length() > 0 || activeCfg->wifiPass.length() == 0) {
    activeCfg->wifiPass = pass;
  }

  String broker = webServer.arg("broker");
  broker.trim();
  while (broker.endsWith("/")) broker.remove(broker.length() - 1);
  if (broker.length() > 0) {
    activeCfg->brokerUrl = broker;
  }

  String fmt = webServer.arg("fmt");
  activeCfg->preferredFormat = (fmt == "tspl") ? "tspl" : "escpos";

  String emode = webServer.arg("emode");
  activeCfg->escposMode = (emode == "continuous") ? "continuous" : "gap";

  storageSaveWifi(*activeCfg);

  webServer.send(
      200,
      "text/html; charset=utf-8",
      "<!doctype html><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>"
      "<body style='background:#0a0f1c;color:#f1f5f9;font-family:sans-serif;text-align:center;padding:40px'>"
      "<h2 style='color:#22c55e'>Configuração salva!</h2>"
      "<p>O Alô Printer está reiniciando para conectar no Wi-Fi.</p></body>");

  delay(1200);
  ESP.restart();
}

void wifiPortalBegin(AgentConfig& cfg) {
  activeCfg = &cfg;
  portalActive = true;

  WiFi.mode(WIFI_AP_STA);
  WiFi.softAP(ALO_SETUP_AP_SSID);
  delay(200);

  IPAddress apIp = WiFi.softAPIP();
  dnsServer.start(53, "*", apIp);

  webServer.on("/", HTTP_GET, handleRoot);
  webServer.on("/save", HTTP_POST, handleSave);
  webServer.onNotFound([]() {
    webServer.sendHeader("Location", "http://192.168.4.1/", true);
    webServer.send(302, "text/plain", "");
  });
  webServer.begin();

  Serial.printf("[PORTAL] SoftAP '%s' ativo em http://%s\n",
                ALO_SETUP_AP_SSID, apIp.toString().c_str());
}

void wifiPortalLoop() {
  if (!portalActive) return;
  dnsServer.processNextRequest();
  webServer.handleClient();
}

bool wifiPortalIsActive() {
  return portalActive;
}
