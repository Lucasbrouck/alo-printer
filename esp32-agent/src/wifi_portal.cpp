#include "wifi_portal.h"
#include "broker_client.h"
#include "config.h"

#include <ArduinoJson.h>
#include <DNSServer.h>
#include <WebServer.h>
#include <WiFi.h>

enum class PortalState {
  IDLE,
  CONNECTING_WIFI,
  PAIRING_INIT,
  WAITING_PAIRING,
  DONE,
  ERROR
};

static DNSServer dnsServer;
static WebServer webServer(80);
static AgentConfig* activeCfg = nullptr;
static UiState* activeUi = nullptr;
static bool portalActive = false;

static PortalState portalState = PortalState::IDLE;
static String portalMessage;
static String portalUserCode;
static String portalDeviceCode;
static String portalWifiIp;
static String portalStationLabel;
static String cachedNetworksHtml;

static uint32_t connectStartMs = 0;
static uint32_t lastPollMs = 0;
static uint32_t lastInitRetryMs = 0;
static uint32_t doneAtMs = 0;

static constexpr uint32_t DONE_GRACE_MS = 15000;
static constexpr uint32_t PAIR_RETRY_MS = 4000;

static String escapeHtml(const String& s) {
  String out;
  out.reserve(s.length() + 16);
  for (size_t i = 0; i < s.length(); i++) {
    char c = s[i];
    if (c == '&') out += "&amp;";
    else if (c == '<') out += "&lt;";
    else if (c == '>') out += "&gt;";
    else if (c == '"') out += "&quot;";
    else if (c == '\'') out += "&#39;";
    else out += c;
  }
  return out;
}

static const char* portalStateName() {
  switch (portalState) {
    case PortalState::IDLE:            return "idle";
    case PortalState::CONNECTING_WIFI: return "connecting_wifi";
    case PortalState::PAIRING_INIT:    return "pairing_init";
    case PortalState::WAITING_PAIRING: return "waiting_pairing";
    case PortalState::DONE:            return "done";
    case PortalState::ERROR:           return "error";
  }
  return "idle";
}

static void syncUiFromPortal() {
  if (!activeUi) return;
  activeUi->wifiConnected = (WiFi.status() == WL_CONNECTED);
  activeUi->wifiIp = portalWifiIp;

  switch (portalState) {
    case PortalState::IDLE:
      activeUi->view = UiView::SETUP_PORTAL;
      activeUi->statusLine = "Abra 192.168.4.1 no celular";
      break;
    case PortalState::CONNECTING_WIFI:
      activeUi->view = UiView::CONNECTING;
      activeUi->statusLine = portalMessage.length() ? portalMessage : "Conectando Wi-Fi...";
      break;
    case PortalState::PAIRING_INIT:
      activeUi->view = UiView::CONNECTING;
      activeUi->statusLine = "Gerando codigo...";
      break;
    case PortalState::WAITING_PAIRING:
      activeUi->view = UiView::PAIRING;
      activeUi->pairingCode = portalUserCode;
      activeUi->statusLine = "Aguardando aprovacao no SaaS";
      break;
    case PortalState::DONE:
      activeUi->view = UiView::ONLINE;
      activeUi->stationLabel = portalStationLabel;
      activeUi->statusLine = "Configuracao concluida!";
      break;
    case PortalState::ERROR:
      activeUi->view = UiView::ERROR;
      activeUi->errorText = "Falha na configuracao";
      activeUi->statusLine = portalMessage;
      break;
  }
  displayUiUpdate(*activeUi, true);
}

static void scanNetworksCache() {
  int n = WiFi.scanNetworks();
  String items;
  for (int i = 0; i < n && i < 12; i++) {
    String ssid = WiFi.SSID(i);
    if (!ssid.length()) continue;
    int rssi = WiFi.RSSI(i);
    String esc = escapeHtml(ssid);
    items += "<button type='button' class='net' data-ssid='" + esc +
             "'><span>" + esc + "</span><small>" + String(rssi) + " dBm</small></button>";
  }
  WiFi.scanDelete();
  cachedNetworksHtml = items;
}

static void beginWifiConnect() {
  if (!activeCfg || !activeCfg->hasWifi()) {
    portalState = PortalState::ERROR;
    portalMessage = "Informe o nome da rede Wi-Fi.";
    syncUiFromPortal();
    return;
  }

  portalState = PortalState::CONNECTING_WIFI;
  portalMessage = "Conectando em " + activeCfg->wifiSsid + "...";
  portalUserCode = "";
  portalDeviceCode = "";
  portalWifiIp = "";
  connectStartMs = millis();

  WiFi.disconnect(false, false);
  delay(80);
  WiFi.begin(activeCfg->wifiSsid.c_str(), activeCfg->wifiPass.c_str());
  Serial.printf("[PORTAL] Conectando STA em '%s'...\n", activeCfg->wifiSsid.c_str());
  syncUiFromPortal();
}

static void handleRoot() {
  if (portalState == PortalState::IDLE && cachedNetworksHtml.length() == 0) {
    scanNetworksCache();
  }

  String selEscpos = (activeCfg && activeCfg->preferredFormat == "escpos") ? "selected" : "";
  String selTspl = (activeCfg && activeCfg->preferredFormat == "tspl") ? "selected" : "";
  String selGap = (activeCfg && activeCfg->escposMode == "gap") ? "selected" : "";
  String selCont = (activeCfg && activeCfg->escposMode == "continuous") ? "selected" : "";
  String curSsid = activeCfg ? escapeHtml(activeCfg->wifiSsid) : "";
  String curBroker = activeCfg ? escapeHtml(activeCfg->brokerUrl) : ALO_DEFAULT_BROKER_URL;

  String html = R"HTML(<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Alô Printer — Configurar</title>
<style>
*{box-sizing:border-box}
body{margin:0;padding:16px;font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#0a0f1c;color:#f1f5f9}
.card{max-width:420px;margin:0 auto;background:#111827;border:1px solid #1f2937;border-radius:16px;padding:22px;box-shadow:0 12px 32px rgba(0,0,0,.4)}
.brand{display:flex;align-items:center;gap:10px;margin-bottom:6px}
.logo{width:34px;height:34px;border-radius:9px;background:#22c55e;color:#052e16;font-weight:800;display:flex;align-items:center;justify-content:center;font-size:.9rem}
h1{font-size:1.2rem;margin:0}
.sub{color:#94a3b8;font-size:.86rem;margin:4px 0 18px;line-height:1.4}
.hidden{display:none!important}
label{display:block;font-size:.8rem;color:#cbd5e1;margin:12px 0 5px}
input,select{width:100%;padding:12px;border-radius:10px;border:1px solid #334155;background:#0f172a;color:#f8fafc;font-size:1rem}
.btn{width:100%;margin-top:16px;padding:13px;border:0;border-radius:10px;background:#22c55e;color:#052e16;font-weight:700;font-size:1rem;cursor:pointer}
.btn.sec{background:#1e293b;color:#e2e8f0;border:1px solid #334155;margin-top:10px}
.nets{display:flex;flex-direction:column;gap:6px;margin-bottom:10px;max-height:170px;overflow-y:auto}
.net{display:flex;justify-content:space-between;align-items:center;background:#1e293b;border:1px solid #334155;color:#f8fafc;padding:10px 12px;border-radius:9px;font-size:.9rem;cursor:pointer;text-align:left}
.net small{color:#94a3b8}
details{margin-top:14px;border:1px solid #1f2937;border-radius:10px;padding:8px 12px;background:#0f172a}
summary{color:#94a3b8;font-size:.82rem;cursor:pointer}
.center{text-align:center;padding:10px 0}
.spinner{width:40px;height:40px;border:4px solid #1e293b;border-top-color:#22c55e;border-radius:50%;margin:16px auto;animation:spin .9s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.code-box{background:#052e16;border:2px solid #22c55e;border-radius:12px;padding:18px 10px;margin:14px 0;font-size:2.1rem;font-weight:800;letter-spacing:.14em;color:#86efac;font-family:monospace}
.pulse{display:inline-block;width:8px;height:8px;border-radius:50%;background:#22c55e;margin-right:6px;animation:blink 1.2s infinite}
@keyframes blink{50%{opacity:.25}}
.check{width:56px;height:56px;border-radius:50%;background:#052e16;border:2px solid #22c55e;color:#4ade80;font-size:2rem;line-height:52px;margin:8px auto 14px}
.err-box{background:#450a0a;border:1px solid #ef4444;color:#fecaca;border-radius:10px;padding:12px;margin:12px 0;font-size:.9rem}
.hint{color:#94a3b8;font-size:.82rem;margin-top:10px;line-height:1.4}
</style></head><body><div class="card">
<div class="brand"><div class="logo">AP</div><h1>Alô Printer</h1></div>
<p class="sub">Configuração rápida — impressora dedicada de etiquetas.</p>

<div id="stepWifi">
  <div class="nets" id="netList">)HTML";

  html += cachedNetworksHtml;
  html += R"HTML(</div>
  <form id="wifiForm">
    <label for="ssid">Nome do Wi-Fi</label>
    <input id="ssid" name="ssid" required autocomplete="off" value=")HTML" + curSsid + R"HTML(">
    <label for="pass">Senha do Wi-Fi</label>
    <input id="pass" name="pass" type="password" placeholder="Digite a senha do Wi-Fi">
    <details>
      <summary>Opções avançadas (opcional)</summary>
      <label for="broker">URL do Broker</label>
      <input id="broker" name="broker" value=")HTML" + curBroker + R"HTML(">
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
    </details>
    <button type="submit" class="btn">Conectar e Gerar Código</button>
  </form>
</div>

<div id="stepBusy" class="center hidden">
  <div class="spinner"></div>
  <strong id="busyText">Conectando ao Wi-Fi da loja...</strong>
  <p class="hint">Não feche esta tela. A conexão leva poucos segundos.</p>
</div>

<div id="stepCode" class="center hidden">
  <p class="hint" style="margin-top:0">Digite este código no painel do <strong>Alô Printer</strong> (PC ou celular) para vincular esta impressora:</p>
  <div class="code-box" id="pairCode">---</div>
  <button type="button" class="btn sec" id="copyBtn">Copiar código</button>
  <p class="hint"><span class="pulse"></span>Aguardando aprovação no sistema...</p>
  <p class="hint">Pode abrir o Alô Printer no navegador (ou em outro aparelho). Assim que aprovar, esta tela conclui sozinha.</p>
</div>

<div id="stepDone" class="center hidden">
  <div class="check">✓</div>
  <h2 style="margin:0 0 8px;color:#4ade80">Tudo pronto!</h2>
  <p style="margin:0 0 6px" id="doneLabel">Impressora vinculada com sucesso.</p>
  <p class="hint">Você já pode fechar esta tela e voltar para o seu Wi-Fi normal. O aparelho vai reiniciar e entrar online automaticamente.</p>
</div>

<div id="stepErr" class="center hidden">
  <div class="err-box" id="errText">Não foi possível conectar.</div>
  <button type="button" class="btn" id="retryBtn">Tentar novamente</button>
</div>
</div>
<script>
const $=id=>document.getElementById(id);
const show=id=>{['stepWifi','stepBusy','stepCode','stepDone','stepErr'].forEach(k=>$(k).classList.toggle('hidden',k!==id));};
document.querySelectorAll('.net').forEach(b=>b.addEventListener('click',()=>{$('ssid').value=b.dataset.ssid;$('pass').focus();}));
$('copyBtn').addEventListener('click',async()=>{
  const c=$('pairCode').textContent.trim();
  try{await navigator.clipboard.writeText(c);$('copyBtn').textContent='Código copiado!';}
  catch{$('copyBtn').textContent='Selecione o código acima';}
  setTimeout(()=>$('copyBtn').textContent='Copiar código',2000);
});
$('retryBtn').addEventListener('click',async()=>{
  await fetch('/api/setup/reset',{method:'POST'}).catch(()=>{});
  show('stepWifi');
});
$('wifiForm').addEventListener('submit',async e=>{
  e.preventDefault();
  show('stepBusy');
  $('busyText').textContent='Conectando ao Wi-Fi da loja...';
  const body=new URLSearchParams(new FormData(e.target));
  try{
    const r=await fetch('/api/setup/connect',{method:'POST',body});
    if(!r.ok){$('errText').textContent='Verifique o nome da rede Wi-Fi.';show('stepErr');}
  }catch{}
});
let timer=null;
async function poll(){
  try{
    const r=await fetch('/api/setup/status',{cache:'no-store'});
    if(!r.ok) return;
    const d=await r.json();
    if(d.state==='idle'){show('stepWifi');}
    else if(d.state==='connecting_wifi'){show('stepBusy');$('busyText').textContent=d.message||'Conectando ao Wi-Fi...';}
    else if(d.state==='pairing_init'){show('stepBusy');$('busyText').textContent='Gerando código no Alô Printer...';}
    else if(d.state==='waiting_pairing'){show('stepCode');$('pairCode').textContent=d.userCode||'---';}
    else if(d.state==='done'){show('stepDone');$('doneLabel').textContent=d.stationLabel?('Estação: '+d.stationLabel):'Impressora vinculada com sucesso.';clearInterval(timer);}
    else if(d.state==='error'){show('stepErr');$('errText').textContent=d.message||'Erro na configuração.';}
  }catch{/* transient Wi-Fi channel switch — keep retrying silently */}
}
poll();
timer=setInterval(poll,1500);
</script></body></html>)HTML";

  webServer.send(200, "text/html; charset=utf-8", html);
}

static void handleConnect() {
  if (!activeCfg) {
    webServer.send(500, "application/json", "{\"error\":\"config_unavailable\"}");
    return;
  }

  String ssid = webServer.arg("ssid");
  ssid.trim();
  if (!ssid.length()) {
    webServer.send(400, "application/json", "{\"error\":\"missing_ssid\"}");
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
  if (fmt == "tspl" || fmt == "escpos") {
    activeCfg->preferredFormat = fmt;
  }

  String emode = webServer.arg("emode");
  if (emode == "continuous" || emode == "gap") {
    activeCfg->escposMode = emode;
  }

  storageSaveWifi(*activeCfg);
  webServer.send(200, "application/json", "{\"ok\":true}");

  // Start non-blocking Wi-Fi connection after sending response
  beginWifiConnect();
}

static void handleStatus() {
  JsonDocument doc;
  doc["state"] = portalStateName();
  doc["message"] = portalMessage;
  doc["userCode"] = portalUserCode;
  doc["wifiIp"] = portalWifiIp;
  doc["stationLabel"] = portalStationLabel;

  String out;
  serializeJson(doc, out);
  webServer.sendHeader("Cache-Control", "no-store");
  webServer.send(200, "application/json", out);
}

static void handleReset() {
  portalState = PortalState::IDLE;
  portalMessage = "";
  portalUserCode = "";
  portalDeviceCode = "";
  syncUiFromPortal();
  webServer.send(200, "application/json", "{\"ok\":true}");
}

void wifiPortalBegin(AgentConfig& cfg, UiState& ui, bool autoConnectSavedWifi) {
  activeCfg = &cfg;
  activeUi = &ui;
  portalActive = true;
  portalState = PortalState::IDLE;
  portalMessage = "";
  portalUserCode = "";
  portalDeviceCode = "";
  portalWifiIp = "";
  portalStationLabel = "";

  WiFi.mode(WIFI_AP_STA);
  // Pre-scan nearby networks once before SoftAP starts so the phone UI loads instantly
  scanNetworksCache();

  WiFi.softAP(ALO_SETUP_AP_SSID);
  delay(200);

  IPAddress apIp = WiFi.softAPIP();
  dnsServer.start(53, "*", apIp);

  webServer.on("/", HTTP_GET, handleRoot);
  webServer.on("/api/setup/connect", HTTP_POST, handleConnect);
  webServer.on("/api/setup/status", HTTP_GET, handleStatus);
  webServer.on("/api/setup/reset", HTTP_POST, handleReset);
  webServer.onNotFound([]() {
    webServer.sendHeader("Location", "http://192.168.4.1/", true);
    webServer.send(302, "text/plain", "");
  });
  webServer.begin();

  Serial.printf("[PORTAL] SoftAP '%s' ativo em http://%s\n",
                ALO_SETUP_AP_SSID, apIp.toString().c_str());

  if (autoConnectSavedWifi && cfg.hasWifi()) {
    beginWifiConnect();
  } else {
    syncUiFromPortal();
  }
}

void wifiPortalLoop() {
  if (!portalActive || !activeCfg) return;
  dnsServer.processNextRequest();
  webServer.handleClient();

  switch (portalState) {
    case PortalState::CONNECTING_WIFI: {
      if (WiFi.status() == WL_CONNECTED) {
        portalWifiIp = WiFi.localIP().toString();
        Serial.printf("[PORTAL] Wi-Fi conectado! IP=%s\n", portalWifiIp.c_str());
        if (activeCfg->isPaired()) {
          // Already paired (user only updated Wi-Fi / protocol)
          portalStationLabel = activeCfg->label;
          portalState = PortalState::DONE;
          doneAtMs = millis();
        } else {
          portalState = PortalState::PAIRING_INIT;
          portalMessage = "Gerando código no Alô Printer...";
          lastInitRetryMs = 0;
        }
        syncUiFromPortal();
      } else if (millis() - connectStartMs > ALO_WIFI_CONNECT_TIMEOUT_MS) {
        portalState = PortalState::ERROR;
        portalMessage = "Não foi possível conectar no Wi-Fi. Verifique a senha.";
        Serial.println("[PORTAL] Timeout ao conectar no Wi-Fi.");
        syncUiFromPortal();
      }
      break;
    }

    case PortalState::PAIRING_INIT: {
      if (lastInitRetryMs == 0 || millis() - lastInitRetryMs >= PAIR_RETRY_MS) {
        lastInitRetryMs = millis();
        String errMsg;
        if (brokerInitPairingRequest(*activeCfg, portalDeviceCode, portalUserCode, errMsg)) {
          portalState = PortalState::WAITING_PAIRING;
          portalMessage = "Aguardando aprovação no Alô Printer...";
          lastPollMs = millis();
          syncUiFromPortal();
        } else {
          portalMessage = "Erro ao gerar código: " + errMsg;
          Serial.printf("[PORTAL] %s\n", portalMessage.c_str());
        }
      }
      break;
    }

    case PortalState::WAITING_PAIRING: {
      if (millis() - lastPollMs >= ALO_PAIR_POLL_INTERVAL_MS) {
        lastPollMs = millis();
        String status;
        if (!brokerPollPairingRequest(*activeCfg, portalDeviceCode, status)) {
          break;
        }
        if (status == "expired") {
          Serial.println("[PORTAL] Código expirado; gerando novo automaticamente.");
          portalState = PortalState::PAIRING_INIT;
          portalUserCode = "";
          portalDeviceCode = "";
          lastInitRetryMs = 0;
          syncUiFromPortal();
        } else if (status == "approved") {
          portalStationLabel = activeCfg->label;
          portalState = PortalState::DONE;
          doneAtMs = millis();
          Serial.printf("[PORTAL] Pareamento concluído! station=%s\n",
                        portalStationLabel.c_str());
          syncUiFromPortal();
        }
      }
      break;
    }

    case PortalState::DONE: {
      if (millis() - doneAtMs >= DONE_GRACE_MS) {
        Serial.println("[PORTAL] Reiniciando em modo operacional STA...");
        ESP.restart();
      }
      break;
    }

    case PortalState::IDLE:
    case PortalState::ERROR:
      break;
  }
}

bool wifiPortalIsActive() {
  return portalActive;
}
