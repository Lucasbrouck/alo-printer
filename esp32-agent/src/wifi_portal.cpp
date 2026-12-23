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

static uint32_t connectScheduledAtMs = 0;
static uint32_t connectStartMs = 0;
static uint32_t lastPollMs = 0;
static uint32_t lastInitRetryMs = 0;
static uint32_t doneAtMs = 0;

static constexpr uint32_t CONNECT_DELAY_MS = 1500;
static constexpr uint32_t DONE_GRACE_MS = 8000;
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

static String activeDisplayCode() {
  if (portalUserCode.length() > 0) return portalUserCode;
  return getFactoryClaimCode();
}

static void syncUiFromPortal() {
  if (!activeUi) return;
  activeUi->wifiConnected = (WiFi.status() == WL_CONNECTED);
  activeUi->wifiIp = portalWifiIp;
  activeUi->pairingCode = activeDisplayCode();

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
      activeUi->view = UiView::PAIRING;
      activeUi->statusLine = "Registrando codigo...";
      break;
    case PortalState::WAITING_PAIRING:
      activeUi->view = UiView::PAIRING;
      activeUi->statusLine = "Aguardando aprovacao no SaaS";
      break;
    case PortalState::DONE:
      activeUi->view = UiView::ONLINE;
      activeUi->stationLabel = portalStationLabel;
      activeUi->statusLine = "Configuracao concluida!";
      break;
    case PortalState::ERROR:
      activeUi->view = UiView::ERROR;
      activeUi->errorText = "Falha no Wi-Fi";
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

static void startWifiBeginNow() {
  if (!activeCfg || !activeCfg->hasWifi()) {
    portalState = PortalState::ERROR;
    portalMessage = "Informe o nome da rede Wi-Fi.";
    syncUiFromPortal();
    return;
  }

  portalUserCode = activeCfg->setupCode;
  portalDeviceCode = "";
  portalWifiIp = "";
  connectStartMs = millis();

  WiFi.disconnect(false, false);
  delay(80);
  WiFi.begin(activeCfg->wifiSsid.c_str(), activeCfg->wifiPass.c_str());
  Serial.printf("[PORTAL] Conectando STA em '%s' (codigo=%s)...\n",
                activeCfg->wifiSsid.c_str(), portalUserCode.c_str());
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
  String setupCode = escapeHtml(activeDisplayCode());

  String html = R"HTML(<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Alô Printer — Configurar</title>
<style>
*{box-sizing:border-box}
body{margin:0;padding:16px;font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#0a0f1c;color:#f1f5f9}
.card{max-width:420px;margin:0 auto;background:#111827;border:1px solid #1f2937;border-radius:16px;padding:22px;box-shadow:0 12px 32px rgba(0,0,0,.4)}
.brand{display:flex;align-items:center;gap:10px;margin-bottom:4px}
.logo{width:34px;height:34px;border-radius:9px;background:#22c55e;color:#052e16;font-weight:800;display:flex;align-items:center;justify-content:center;font-size:.9rem}
h1{font-size:1.2rem;margin:0}
.sub{color:#94a3b8;font-size:.84rem;margin:4px 0 14px;line-height:1.4}
.hidden{display:none!important}
.code-card{background:#052e16;border:2px solid #22c55e;border-radius:12px;padding:14px 12px;text-align:center;margin-bottom:16px}
.code-label{font-size:.76rem;text-transform:uppercase;letter-spacing:.08em;color:#86efac;margin:0 0 4px}
.code-val{font-size:2.05rem;font-weight:800;letter-spacing:.14em;color:#dcfce7;font-family:monospace;margin:2px 0 10px}
.copy-mini{border:1px solid #22c55e;background:#064e3b;color:#dcfce7;border-radius:8px;padding:7px 14px;font-size:.85rem;font-weight:600;cursor:pointer}
label{display:block;font-size:.8rem;color:#cbd5e1;margin:10px 0 4px}
input,select{width:100%;padding:12px;border-radius:10px;border:1px solid #334155;background:#0f172a;color:#f8fafc;font-size:1rem}
.btn{width:100%;margin-top:16px;padding:13px;border:0;border-radius:10px;background:#22c55e;color:#052e16;font-weight:700;font-size:1rem;cursor:pointer}
.btn.sec{background:#1e293b;color:#e2e8f0;border:1px solid #334155;margin-top:10px}
.nets{display:flex;flex-direction:column;gap:6px;margin-bottom:8px;max-height:150px;overflow-y:auto}
.net{display:flex;justify-content:space-between;align-items:center;background:#1e293b;border:1px solid #334155;color:#f8fafc;padding:9px 12px;border-radius:9px;font-size:.9rem;cursor:pointer;text-align:left}
.net small{color:#94a3b8}
details{margin-top:14px;border:1px solid #1f2937;border-radius:10px;padding:8px 12px;background:#0f172a}
summary{color:#94a3b8;font-size:.82rem;cursor:pointer}
.center{text-align:center;padding:8px 0}
.pulse{display:inline-block;width:8px;height:8px;border-radius:50%;background:#22c55e;margin-right:6px;animation:blink 1.2s infinite}
@keyframes blink{50%{opacity:.25}}
.check{width:56px;height:56px;border-radius:50%;background:#052e16;border:2px solid #22c55e;color:#4ade80;font-size:2rem;line-height:52px;margin:8px auto 14px}
.err-box{background:#450a0a;border:1px solid #ef4444;color:#fecaca;border-radius:10px;padding:12px;margin:12px 0;font-size:.9rem}
.steps{text-align:left;background:#0f172a;border:1px solid #1f2937;border-radius:10px;padding:12px 14px;font-size:.86rem;line-height:1.5;color:#cbd5e1;margin:12px 0}
.status-pill{display:inline-block;background:#1e293b;border:1px solid #334155;border-radius:999px;padding:6px 12px;font-size:.8rem;color:#93c5fd;margin-top:8px}
.hint{color:#94a3b8;font-size:.82rem;margin-top:10px;line-height:1.4}
</style></head><body><div class="card">
<div class="brand"><div class="logo">AP</div><h1>Alô Printer</h1></div>
<p class="sub">Impressora dedicada — configure uma única vez.</p>

<div id="stepWifi">
  <div class="code-card" id="topCodeCard">
    <p class="code-label">Código fixo desta impressora</p>
    <div class="code-val" id="initialCode">)HTML" + (setupCode.length() ? setupCode : "---") + R"HTML(</div>
    <button type="button" class="copy-mini" id="copyTopBtn">Copiar código</button>
  </div>

  <div class="nets" id="netList">)HTML";

  html += cachedNetworksHtml;
  html += R"HTML(</div>
  <form id="wifiForm">
    <label for="ssid">Nome do Wi-Fi da loja</label>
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
    <button type="submit" class="btn">Conectar impressora</button>
  </form>
</div>

<div id="stepCode" class="center hidden">
  <div class="code-card">
    <p class="code-label">Código para digitar no Alô Printer</p>
    <div class="code-val" id="pairCode">)HTML" + (setupCode.length() ? setupCode : "---") + R"HTML(</div>
    <button type="button" class="copy-mini" id="copyBtn">Copiar código</button>
  </div>
  <div class="steps">
    <strong>1.</strong> Copie o código acima (se o celular sair deste Wi-Fi, tudo bem — você já tem o código!).<br>
    <strong>2.</strong> Volte para sua internet, abra o <strong>Alô Printer</strong> e digite este código para vincular a impressora.
  </div>
  <div class="status-pill"><span class="pulse"></span><span id="liveStatus">Conectando ao Wi-Fi da loja...</span></div>
  <p class="hint">Você pode aprovar o código antes ou depois do aparelho terminar de conectar no Wi-Fi.</p>
</div>

<div id="stepDone" class="center hidden">
  <div class="check">✓</div>
  <h2 style="margin:0 0 8px;color:#4ade80">Tudo pronto!</h2>
  <p style="margin:0 0 6px" id="doneLabel">Impressora vinculada com sucesso.</p>
  <p class="hint">Você já pode fechar esta tela e voltar para o seu Wi-Fi normal. O aparelho vai reiniciar e ficar online automaticamente.</p>
</div>

<div id="stepErr" class="center hidden">
  <div class="err-box" id="errText">Não foi possível conectar no Wi-Fi.</div>
  <button type="button" class="btn" id="retryBtn">Tentar outro Wi-Fi</button>
</div>
</div>
<script>
const $=id=>document.getElementById(id);
const show=id=>{['stepWifi','stepCode','stepDone','stepErr'].forEach(k=>$(k).classList.toggle('hidden',k!==id));};
const hasCode=()=>$('initialCode').textContent.trim()!=='---'&&$('initialCode').textContent.trim()!=='';
if(!hasCode()){$('topCodeCard').classList.add('hidden');}
async function copyText(val,btn){
  const label=btn.textContent;
  try{await navigator.clipboard.writeText(val.trim());btn.textContent='Copiado!';}
  catch{btn.textContent='Selecione acima';}
  setTimeout(()=>btn.textContent=label,2000);
}
$('copyTopBtn').addEventListener('click',()=>copyText($('initialCode').textContent,$('copyTopBtn')));
$('copyBtn').addEventListener('click',()=>copyText($('pairCode').textContent,$('copyBtn')));
document.querySelectorAll('.net').forEach(b=>b.addEventListener('click',()=>{$('ssid').value=b.dataset.ssid;$('pass').focus();}));
$('retryBtn').addEventListener('click',async()=>{
  await fetch('/api/setup/reset',{method:'POST'}).catch(()=>{});
  show('stepWifi');
});
$('wifiForm').addEventListener('submit',async e=>{
  e.preventDefault();
  const body=new URLSearchParams(new FormData(e.target));
  try{
    const r=await fetch('/api/setup/connect',{method:'POST',body});
    const d=await r.json().catch(()=>({}));
    if(!r.ok){$('errText').textContent='Verifique o nome da rede Wi-Fi.';show('stepErr');return;}
    if(d.userCode){$('pairCode').textContent=d.userCode;$('initialCode').textContent=d.userCode;}
    $('liveStatus').textContent='Conectando ao Wi-Fi da loja...';
    show('stepCode');
  }catch{
    $('liveStatus').textContent='Conectando ao Wi-Fi da loja...';
    show('stepCode');
  }
});
let timer=null;
async function poll(){
  try{
    const r=await fetch('/api/setup/status',{cache:'no-store'});
    if(!r.ok) return;
    const d=await r.json();
    if(d.userCode){$('pairCode').textContent=d.userCode;$('initialCode').textContent=d.userCode;$('topCodeCard').classList.remove('hidden');}
    if(d.state==='idle'){show('stepWifi');}
    else if(d.state==='connecting_wifi'){show('stepCode');$('liveStatus').textContent=d.message||'Conectando ao Wi-Fi da loja...';}
    else if(d.state==='pairing_init'){show('stepCode');$('liveStatus').textContent='Wi-Fi OK! Registrando código...';}
    else if(d.state==='waiting_pairing'){show('stepCode');$('liveStatus').textContent='Wi-Fi OK! Aguardando aprovação no Alô Printer...';}
    else if(d.state==='done'){show('stepDone');$('doneLabel').textContent=d.stationLabel?('Estação: '+d.stationLabel):'Impressora vinculada com sucesso.';clearInterval(timer);}
    else if(d.state==='error'){show('stepErr');$('errText').textContent=d.message||'Erro na configuração.';}
  }catch{/* transient Wi-Fi channel switch — keep showing the pairing code safely */}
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

  portalState = PortalState::CONNECTING_WIFI;
  portalMessage = "Conectando em " + activeCfg->wifiSsid + "...";
  portalUserCode = activeCfg->setupCode;

  JsonDocument resp;
  resp["ok"] = true;
  resp["userCode"] = portalUserCode;
  String out;
  serializeJson(resp, out);
  webServer.sendHeader("Cache-Control", "no-store");
  webServer.send(200, "application/json", out);

  // Delay WiFi.begin() slightly so the phone finishes rendering the code screen
  // BEFORE the ESP32 radio shifts channels to join the store router.
  connectScheduledAtMs = millis() + CONNECT_DELAY_MS;
  syncUiFromPortal();
}

static void handleStatus() {
  JsonDocument doc;
  doc["state"] = portalStateName();
  doc["message"] = portalMessage;
  doc["userCode"] = activeDisplayCode();
  doc["wifiIp"] = portalWifiIp;
  doc["stationLabel"] = portalStationLabel;

  String out;
  serializeJson(doc, out);
  webServer.sendHeader("Cache-Control", "no-store");
  webServer.send(200, "application/json", out);
}

static void handleReset() {
  connectScheduledAtMs = 0;
  portalState = PortalState::IDLE;
  portalMessage = "";
  portalUserCode = activeCfg ? activeCfg->setupCode : "";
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
  portalUserCode = cfg.setupCode;
  portalDeviceCode = "";
  portalWifiIp = "";
  portalStationLabel = "";
  connectScheduledAtMs = 0;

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

  Serial.printf("[PORTAL] SoftAP '%s' ativo em http://%s (codigo=%s)\n",
                ALO_SETUP_AP_SSID, apIp.toString().c_str(), portalUserCode.c_str());

  if (autoConnectSavedWifi && cfg.hasWifi()) {
    portalState = PortalState::CONNECTING_WIFI;
    portalMessage = "Conectando em " + cfg.wifiSsid + "...";
    startWifiBeginNow();
  } else {
    syncUiFromPortal();
  }
}

void wifiPortalLoop() {
  if (!portalActive || !activeCfg) return;
  dnsServer.processNextRequest();
  webServer.handleClient();

  if (connectScheduledAtMs != 0 && static_cast<int32_t>(millis() - connectScheduledAtMs) >= 0) {
    connectScheduledAtMs = 0;
    startWifiBeginNow();
    return;
  }

  switch (portalState) {
    case PortalState::CONNECTING_WIFI: {
      if (WiFi.status() == WL_CONNECTED) {
        portalWifiIp = WiFi.localIP().toString();
        Serial.printf("[PORTAL] Wi-Fi conectado! IP=%s\n", portalWifiIp.c_str());
        if (activeCfg->isPaired()) {
          portalStationLabel = activeCfg->label;
          portalState = PortalState::DONE;
          doneAtMs = millis();
        } else {
          portalState = PortalState::PAIRING_INIT;
          portalMessage = "Wi-Fi OK! Registrando código...";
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
          portalMessage = "Wi-Fi OK! Aguardando aprovação no Alô Printer...";
          lastPollMs = 0; // Poll immediately in case the code was already pre-approved!
          syncUiFromPortal();
        } else {
          portalMessage = errMsg;
          Serial.printf("[PORTAL] %s\n", portalMessage.c_str());
          if (errMsg.indexOf("ja vinculado") >= 0) {
            portalState = PortalState::ERROR;
            syncUiFromPortal();
          }
        }
      }
      break;
    }

    case PortalState::WAITING_PAIRING: {
      if (lastPollMs == 0 || millis() - lastPollMs >= ALO_PAIR_POLL_INTERVAL_MS) {
        lastPollMs = millis();
        String status;
        if (!brokerPollPairingRequest(*activeCfg, portalDeviceCode, status)) {
          break;
        }
        if (status == "expired") {
          Serial.println("[PORTAL] Código expirado; re-registrando automaticamente.");
          portalState = PortalState::PAIRING_INIT;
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
