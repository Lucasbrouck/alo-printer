#include "wifi_portal.h"
#include "broker_client.h"
#include "config.h"

#include <ArduinoJson.h>
#include <DNSServer.h>
#include <WebServer.h>
#include <WiFi.h>
#include <algorithm>
#include <vector>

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
static volatile uint8_t lastWifiDisconnectReason = 0;
static bool wifiEventsRegistered = false;

static constexpr uint32_t CONNECT_DELAY_MS = 1500;
static constexpr uint32_t DONE_GRACE_MS = 8000;
static constexpr uint32_t PAIR_RETRY_MS = 4000;

// Official Alô Chefia wordmark (from alochefia-brain/projetos/alo-wrapped-2026/assets-brand/logos/alo-chefia-preto.svg)
static const char ALO_LOGO_SVG[] = R"SVG(<svg xmlns="http://www.w3.org/2000/svg" width="125" height="21" fill="none" viewBox="0 0 143 24" aria-label="Alô Chefia"><path fill="#0a0a0a" d="M26.73 19.633V2.23c0-.91-.44-1.496-1.526-1.496-1.174 0-4.461.85-4.461 1.79 0 .587.381.675 1.057 1.174.44.323.704.704.704 1.584v14.351c0 1.174-1.468 1.233-1.468 2.143 0 .704.587.88 1.526.88h4.11c.938 0 1.555-.176 1.555-.88 0-.91-1.497-.969-1.497-2.143m-8.27-.528L13.148 4.021c-.41-1.262-.94-1.79-2.318-1.79-1.703 0-2.113.557-2.73 2.172L2.23 19.368C1.76 20.69 0 20.513 0 21.687c0 .617.44.97 1.32.97h3.61c.969 0 1.35-.294 1.35-.881 0-1.028-1.82-.91-1.82-1.937 0-.117.03-.235.059-.382l.997-2.553h7.572l.822 2.524c.498 1.437-1.321 1.027-1.321 2.26 0 .616.44.968 1.438.968h4.871c1.028 0 1.41-.44 1.41-.939 0-1.262-1.087-.587-1.85-2.612zM6.31 14.85l3.14-8.07c.059-.236.264-.206.352.029l2.612 8.041zm31.861-7.279c-4.55 0-8.247 3.229-8.276 8.012.03 4.578 3.405 7.513 8.012 7.513s8.217-3.257 8.217-8.012c0-4.754-3.522-7.513-7.953-7.513M38.7 21.13c-2.818 0-4.256-4.403-4.256-7.63 0-2.436.969-3.991 2.875-3.991 2.818 0 4.256 4.402 4.256 7.571 0 2.495-1.027 4.05-2.876 4.05M33.358 6.574c.499 0 .88-.294 1.291-.587l3.492-2.29 3.522 2.29c.382.293.793.587 1.291.587.529 0 .851-.382.851-.851 0-.44-.381-.85-.733-1.232l-2.524-2.847c-.85-.94-1.468-1.41-2.407-1.41s-1.555.47-2.406 1.41L33.211 4.49c-.323.381-.704.792-.704 1.232 0 .47.324.85.851.85M66.84 17.843c-.264 0-.499.117-.792.41-.94.97-1.937 1.585-3.61 1.585-2.758 0-4.724-2.612-4.724-6.222 0-2.201.968-4.196 2.905-4.196 1.38 0 1.878.762 2.377 1.643.645 1.086 1.174 2.377 2.7 2.377 1.174 0 1.79-.94 1.79-1.85 0-1.966-2.612-4.049-6.046-4.049-4.343 0-7.806 3.14-7.806 8.041 0 4.226 2.876 7.484 7.895 7.484 3.315 0 5.193-1.878 5.84-3.375.117-.324.235-.646.235-1.028 0-.44-.323-.822-.763-.822zm67.639 1.556v-5.37c-.03-4.168-1.702-6.487-6.251-6.487-4.255 0-6.545 2.113-6.545 3.757 0 1.115.793 1.73 1.703 1.73.997 0 1.584-.586 2.025-1.789.558-1.232 1.408-2.113 2.699-2.113 1.409 0 1.938.94 1.938 2.025 0 1.232-.529 1.908-2.495 2.729-3.17 1.438-6.427 2.406-6.427 5.429 0 1.966 1.438 3.785 4.167 3.785 2.583 0 4.109-.968 5.195-2.788h.147v.352c0 1.32 1.086 2.436 2.905 2.436 1.496 0 2.435-.587 2.435-1.32 0-1.203-1.496-.529-1.496-2.377m-4.138-2.847c0 2.583-1.526 3.785-3.111 3.785-1.144 0-1.966-.703-1.966-1.849 0-1.203.88-1.995 2.846-2.758l2.231-.88zm-29.095-3.404c0-3.022-2.2-5.546-6.221-5.546-4.55 0-7.63 3.345-7.63 7.953s3.11 7.513 7.865 7.513c2.905 0 4.988-1.585 5.78-3.463.118-.323.177-.616.177-.91 0-.528-.323-.85-.734-.85-.293 0-.528.116-.822.41-1.056 1.085-1.995 1.584-3.374 1.584-2.612 0-4.373-1.79-4.755-4.636h7.63c1.438 0 2.084-.617 2.084-2.055m-4.108.44h-5.694c.118-2.435 1.35-4.167 3.11-4.167 1.967 0 2.672 1.468 2.672 3.375 0 .235-.03.587-.088.793m20.839 6.045V9.039c0-.704-.44-1.057-1.291-1.057h-7.836a10.3 10.3 0 0 1-.205-2.143c0-3.169 1.35-4.079 2.847-4.079 1.731 0 2.201 1.086 2.406 2.377.205 1.056.616 1.85 1.937 1.85 1.115 0 1.937-.676 1.937-1.79 0-2.055-2.084-4.197-6.105-4.197-4.02 0-6.72 2.641-6.808 6.896v1.086h-.91c-.704 0-1.086.382-1.086.969 0 .528.323.997.999.997h.939v9.715c0 1.174-1.468 1.202-1.468 2.113 0 .704.616.88 1.526.88h4.138c.91 0 1.526-.176 1.526-.88 0-.91-1.467-.97-1.467-2.143V9.948h4.666v9.685c0 1.174-1.468 1.232-1.468 2.143 0 .704.617.88 1.556.88h4.109c.909 0 1.526-.176 1.526-.88 0-.91-1.468-.97-1.468-2.143m-33.581.03v-4.901c0-4.285-.909-7.19-5.047-7.19-2.23 0-3.785 1.144-4.725 2.73h-.146v-8.1c0-1.028-.264-1.468-1.291-1.468-1.204 0-4.373 1.086-4.373 1.936 0 .617.47.764 1.233 1.233.293.205.557.557.528 1.291v14.468c0 1.174-1.468 1.203-1.468 2.113 0 .704.587.88 1.526.88h4.11c.938 0 1.555-.176 1.555-.88 0-.91-1.497-.969-1.497-2.143l.03-5.048c0-2.2.909-3.874 2.817-3.874 1.702 0 2.494 1.497 2.494 4.403v4.549c0 1.174-1.467 1.203-1.467 2.113 0 .734.617.91 1.526.91h4.109c.939 0 1.555-.176 1.555-.91 0-.91-1.468-.94-1.468-2.113m56.388-15.005V4.64c0-.722-.53-1.075-1.332-1.075h-1.203v3.657h.593V5.731h.53l.978 1.491h.657l-1.043-1.587c.498-.113.82-.417.82-.98zm-1.942.625V4.03h.594c.496 0 .769.176.769.625v.016c0 .401-.256.61-.769.61z"/><path fill="#0a0a0a" d="M139.437 1.914a3.54 3.54 0 0 0-3.561 3.56c0 1.974 1.587 3.53 3.561 3.53s3.561-1.54 3.561-3.546-1.54-3.545-3.561-3.545m0 6.64c-1.717 0-3.065-1.266-3.065-3.08 0-1.812 1.316-3.127 3.065-3.127S142.5 3.662 142.5 5.46s-1.332 3.096-3.063 3.096"/></svg>)SVG";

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

static const char* signalLabel(int rssi) {
  if (rssi >= -60) return "Sinal ótimo";
  if (rssi >= -75) return "Sinal bom";
  return "Sinal fraco";
}

static const char* signalClass(int rssi) {
  if (rssi >= -60) return "sig-hi";
  if (rssi >= -75) return "sig-mid";
  return "sig-low";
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
  struct NetEntry {
    String ssid;
    int rssi;
  };
  std::vector<NetEntry> nets;

  int n = WiFi.scanNetworks();
  for (int i = 0; i < n; i++) {
    String ssid = WiFi.SSID(i);
    if (!ssid.length()) continue;
    int rssi = WiFi.RSSI(i);

    bool merged = false;
    for (auto& existing : nets) {
      if (existing.ssid == ssid) {
        if (rssi > existing.rssi) existing.rssi = rssi;
        merged = true;
        break;
      }
    }
    if (!merged) {
      nets.push_back({ssid, rssi});
    }
  }
  WiFi.scanDelete();

  std::sort(nets.begin(), nets.end(), [](const NetEntry& a, const NetEntry& b) {
    return a.rssi > b.rssi;
  });

  String items;
  size_t limit = min(nets.size(), static_cast<size_t>(10));
  for (size_t i = 0; i < limit; i++) {
    String esc = escapeHtml(nets[i].ssid);
    items += "<button type='button' class='net' data-ssid='" + esc +
             "'><span>" + esc + "</span><small class='" + signalClass(nets[i].rssi) +
             "'>" + signalLabel(nets[i].rssi) + "</small></button>";
  }
  cachedNetworksHtml = items;
}

static String formatWifiDisconnectMessage(uint8_t reason) {
  if (reason == 201) {
    return "Rede não encontrada (ESP32 usa apenas Wi-Fi 2.4 GHz).";
  }
  if (reason == 15 || reason == 202 || reason == 204) {
    return "Senha do Wi-Fi incorreta (código " + String(reason) + ").";
  }
  if (reason > 0) {
    return "Falha ao conectar no Wi-Fi (código " + String(reason) +
           "). Confira a senha e se a rede é 2.4 GHz.";
  }
  return "Não foi possível conectar no Wi-Fi. Confira a senha e se a rede é 2.4 GHz.";
}

static void startWifiBeginNow() {
  if (!activeCfg || !activeCfg->hasWifi()) {
    portalState = PortalState::ERROR;
    portalMessage = "Informe o nome da rede Wi-Fi.";
    syncUiFromPortal();
    return;
  }

  portalState = PortalState::CONNECTING_WIFI;
  portalMessage = "Conectando em " + activeCfg->wifiSsid + "...";
  portalUserCode = getFactoryClaimCode();
  portalDeviceCode = "";
  portalWifiIp = "";
  lastWifiDisconnectReason = 0;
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
<title>Alô Chefia Printer — Configurar</title>
<style>
:root{
  --cream:#fff7d7;--yellow:#ffe88e;--green:#71d03e;--est-bg:#d9fdd3;--est-ink:#004517;
  --ink:#0a0a0a;--muted:#525252;--red:#d93636;--amber:#ffb81f;
}
*{box-sizing:border-box}
body{margin:0;padding:16px;font-family:'DM Sans',system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;background:var(--cream);color:var(--ink)}
.shell{max-width:420px;margin:0 auto;background:#fff;border:2px solid var(--ink);border-radius:18px;box-shadow:4px 4px 0 var(--ink);overflow:hidden}
.topbar{background:var(--yellow);border-bottom:2px solid var(--ink);padding:14px 18px;display:flex;align-items:center;justify-content:space-between;gap:10px}
.tag{background:var(--ink);color:var(--yellow);font-size:.68rem;font-weight:800;letter-spacing:.1em;padding:4px 9px;border-radius:999px;text-transform:uppercase}
.body{padding:18px}
h2{font-family:Georgia,'Times New Roman',serif;font-size:1.35rem;margin:0 0 4px;line-height:1.15}
.sub{color:var(--muted);font-size:.86rem;margin:0 0 14px;line-height:1.4}
.hidden{display:none!important}
.code-card{background:var(--est-bg);border:2px solid var(--ink);border-radius:14px;box-shadow:3px 3px 0 var(--ink);padding:14px 12px;text-align:center;margin-bottom:16px}
.code-label{font-size:.72rem;font-weight:800;text-transform:uppercase;letter-spacing:.08em;color:var(--est-ink);margin:0 0 4px}
.code-val{font-size:2.1rem;font-weight:800;letter-spacing:.14em;color:var(--est-ink);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;margin:2px 0 10px}
.copy-btn{background:var(--yellow);color:var(--ink);border:2px solid var(--ink);border-radius:9px;box-shadow:2px 2px 0 var(--ink);padding:7px 14px;font-size:.84rem;font-weight:700;cursor:pointer}
.copy-btn:active{transform:translate(2px,2px);box-shadow:0 0 0 var(--ink)}
.net-head{display:flex;align-items:center;justify-content:space-between;margin:6px 0 6px}
.net-head span{font-size:.78rem;font-weight:700;color:var(--ink)}
.scan-btn{background:transparent;border:1.5px solid var(--ink);border-radius:7px;padding:3px 8px;font-size:.74rem;font-weight:700;color:var(--ink);cursor:pointer}
.nets{display:flex;flex-direction:column;gap:6px;margin-bottom:10px;max-height:155px;overflow-y:auto}
.net{display:flex;justify-content:space-between;align-items:center;background:var(--cream);border:1.5px solid var(--ink);color:var(--ink);padding:9px 12px;border-radius:10px;font-size:.88rem;font-weight:600;cursor:pointer;text-align:left}
.net:active{background:var(--yellow)}
.sig-hi{color:var(--est-ink);font-weight:700;font-size:.72rem}
.sig-mid{color:#665200;font-weight:700;font-size:.72rem}
.sig-low{color:var(--red);font-weight:700;font-size:.72rem}
label{display:block;font-size:.8rem;font-weight:700;color:var(--ink);margin:10px 0 4px}
input,select{width:100%;padding:11px 12px;border-radius:10px;border:2px solid var(--ink);background:#fff;color:var(--ink);font-size:.98rem}
input:focus,select:focus{outline:none;background:#fffdf2}
.pw-wrap{position:relative;display:flex;align-items:center}
.pw-wrap input{padding-right:76px}
.pw-toggle{position:absolute;right:8px;background:var(--yellow);border:1.5px solid var(--ink);border-radius:7px;padding:4px 9px;font-size:.74rem;font-weight:700;color:var(--ink);cursor:pointer}
.cta{width:100%;margin-top:16px;padding:13px;border:2px solid var(--ink);border-radius:12px;background:var(--green);color:var(--ink);font-weight:800;font-size:1rem;box-shadow:3px 3px 0 var(--ink);cursor:pointer}
.cta:active{transform:translate(3px,3px);box-shadow:0 0 0 var(--ink)}
details{margin-top:14px;border:1.5px solid var(--ink);border-radius:10px;padding:8px 12px;background:var(--cream)}
summary{color:var(--muted);font-size:.8rem;font-weight:700;cursor:pointer}
.center{text-align:center;padding:6px 0}
.steps{text-align:left;background:var(--cream);border:2px solid var(--ink);border-radius:12px;padding:12px 14px;font-size:.86rem;line-height:1.55;color:var(--ink);margin:12px 0}
.status-pill{display:inline-flex;align-items:center;gap:6px;background:var(--yellow);border:1.5px solid var(--ink);border-radius:999px;padding:6px 12px;font-size:.78rem;font-weight:700;color:var(--ink);margin-top:4px}
.pulse{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--est-ink);animation:blink 1.1s infinite}
@keyframes blink{50%{opacity:.2}}
.check{width:58px;height:58px;border-radius:50%;background:var(--green);border:2px solid var(--ink);box-shadow:3px 3px 0 var(--ink);color:var(--ink);font-size:2rem;line-height:52px;font-weight:800;margin:8px auto 14px}
.err-box{background:#fff1f2;border:2px solid var(--red);color:#991b1b;border-radius:12px;padding:12px;margin:12px 0;font-size:.9rem;font-weight:600}
.hint{color:var(--muted);font-size:.8rem;margin-top:10px;line-height:1.4}
.foot{border-top:1.5px solid #e5e5e5;padding:10px 18px;font-size:.72rem;color:var(--muted);text-align:center;background:#fffdf2}
</style></head><body><div class="shell">
<header class="topbar">)HTML";

  html += ALO_LOGO_SVG;
  html += R"HTML(<span class="tag">Printer</span></header>
<main class="body">
<h2>Conectar sua impressora</h2>
<p class="sub">Impressora dedicada — configure uma única vez e pronto.</p>

<div id="stepWifi">
  <div class="code-card" id="topCodeCard">
    <p class="code-label">Código fixo desta impressora</p>
    <div class="code-val" id="initialCode">)HTML" + (setupCode.length() ? setupCode : "---") + R"HTML(</div>
    <button type="button" class="copy-btn" id="copyTopBtn">Copiar código</button>
  </div>

  <div class="net-head">
    <span>Redes Wi-Fi próximas</span>
    <button type="button" class="scan-btn" id="scanBtn">Atualizar redes</button>
  </div>
  <div class="nets" id="netList">)HTML";

  html += cachedNetworksHtml;
  html += R"HTML(</div>
  <form id="wifiForm">
    <label for="ssid">Nome do Wi-Fi da loja</label>
    <input id="ssid" name="ssid" required autocomplete="off" placeholder="Toque em uma rede acima" value=")HTML" + curSsid + R"HTML(">
    <label for="pass">Senha do Wi-Fi</label>
    <div class="pw-wrap">
      <input id="pass" name="pass" type="password" placeholder="Digite a senha do Wi-Fi">
      <button type="button" class="pw-toggle" id="pwToggle">Mostrar</button>
    </div>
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
    <button type="submit" class="cta">Conectar impressora</button>
  </form>
</div>

<div id="stepCode" class="center hidden">
  <div class="code-card">
    <p class="code-label">Código para digitar no Alô Chefia</p>
    <div class="code-val" id="pairCode">)HTML" + (setupCode.length() ? setupCode : "---") + R"HTML(</div>
    <button type="button" class="copy-btn" id="copyBtn">Copiar código</button>
  </div>
  <div class="steps">
    <strong>1.</strong> Copie o código acima (se o celular voltar pro 4G, tudo bem — você já tem o código!).<br>
    <strong>2.</strong> Abra o <strong>Alô Chefia</strong> e digite este código para vincular a impressora.
  </div>
  <div class="status-pill"><span class="pulse"></span><span id="liveStatus">Conectando ao Wi-Fi da loja...</span></div>
  <p class="hint">Você pode aprovar o código antes ou depois do aparelho terminar de conectar no Wi-Fi.</p>
</div>

<div id="stepDone" class="center hidden">
  <div class="check">✓</div>
  <h2 style="color:var(--est-ink);margin-bottom:6px">Tudo pronto!</h2>
  <p style="margin:0 0 6px;font-weight:700" id="doneLabel">Impressora vinculada com sucesso.</p>
  <p class="hint">Pode fechar esta tela e voltar para o seu Wi-Fi normal. O aparelho vai reiniciar e ficar online automaticamente.</p>
</div>

<div id="stepErr" class="center hidden">
  <div class="err-box" id="errText">Não foi possível conectar no Wi-Fi.</div>
  <button type="button" class="cta" id="retryBtn">Tentar outro Wi-Fi</button>
</div>
</main>
<footer class="foot">Alô Chefia Printer · )HTML" ALO_FW_VERSION R"HTML(</footer>
</div>
<script>
const $=id=>document.getElementById(id);
const show=id=>{['stepWifi','stepCode','stepDone','stepErr'].forEach(k=>$(k).classList.toggle('hidden',k!==id));};
function bindNets(){document.querySelectorAll('.net').forEach(b=>b.addEventListener('click',()=>{$('ssid').value=b.dataset.ssid;$('pass').focus();}));}
bindNets();
$('pwToggle').addEventListener('click',()=>{
  const showPw=$('pass').type==='password';
  $('pass').type=showPw?'text':'password';
  $('pwToggle').textContent=showPw?'Ocultar':'Mostrar';
});
$('scanBtn').addEventListener('click',async()=>{
  $('scanBtn').textContent='Buscando...';
  try{
    const r=await fetch('/api/setup/scan',{cache:'no-store'});
    if(r.ok){$('netList').innerHTML=await r.text();bindNets();}
  }catch{}
  $('scanBtn').textContent='Atualizar redes';
});
async function copyText(val,btn){
  const label=btn.textContent;
  try{await navigator.clipboard.writeText(val.trim());btn.textContent='Copiado!';}
  catch{btn.textContent='Selecione acima';}
  setTimeout(()=>btn.textContent=label,2000);
}
$('copyTopBtn').addEventListener('click',()=>copyText($('initialCode').textContent,$('copyTopBtn')));
$('copyBtn').addEventListener('click',()=>copyText($('pairCode').textContent,$('copyBtn')));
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
    else if(d.state==='waiting_pairing'){show('stepCode');$('liveStatus').textContent='Wi-Fi OK! Aguardando aprovação no Alô Chefia...';}
    else if(d.state==='done'){show('stepDone');$('doneLabel').textContent=d.stationLabel?('Estação: '+d.stationLabel):'Impressora vinculada com sucesso.';clearInterval(timer);}
    else if(d.state==='error'){show('stepErr');$('errText').textContent=d.message||'Erro na configuração.';}
  }catch{/* transient Wi-Fi channel switch — keep showing the pairing code safely */}
}
poll();
timer=setInterval(poll,1500);
</script></body></html>)HTML";

  webServer.send(200, "text/html; charset=utf-8", html);
}

static void handleScan() {
  if (portalState == PortalState::IDLE) {
    scanNetworksCache();
  }
  webServer.sendHeader("Cache-Control", "no-store");
  webServer.send(200, "text/html; charset=utf-8", cachedNetworksHtml);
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

  String oldSsid = activeCfg->wifiSsid;
  activeCfg->wifiSsid = ssid;
  String pass = webServer.arg("pass");
  if (ssid != oldSsid || pass.length() > 0 || activeCfg->wifiPass.length() == 0) {
    activeCfg->wifiPass = pass;
  }

  String broker = webServer.arg("broker");
  broker.trim();
  while (broker.endsWith("/")) broker.remove(broker.length() - 1);
  if (broker.length() > 0 && broker != activeCfg->brokerUrl) {
    Serial.printf("[PORTAL] URL do Broker alterada (%s -> %s); limpando pareamento antigo.\n",
                  activeCfg->brokerUrl.c_str(), broker.c_str());
    activeCfg->brokerUrl = broker;
    storageClearPairing(*activeCfg);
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
  portalUserCode = getFactoryClaimCode();
  lastWifiDisconnectReason = 0;
  connectStartMs = millis();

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
  portalUserCode = getFactoryClaimCode();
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
  portalUserCode = getFactoryClaimCode();
  portalDeviceCode = "";
  portalWifiIp = "";
  portalStationLabel = "";
  connectScheduledAtMs = 0;

  WiFi.persistent(false);
  WiFi.mode(WIFI_AP_STA);
  WiFi.setSleep(false);
  WiFi.setAutoReconnect(true);
  if (!wifiEventsRegistered) {
    wifiEventsRegistered = true;
    WiFi.onEvent([](WiFiEvent_t /*event*/, WiFiEventInfo_t info) {
      lastWifiDisconnectReason = info.wifi_sta_disconnected.reason;
      Serial.printf("[PORTAL] STA desconectado (reason=%u)\n", lastWifiDisconnectReason);
    }, ARDUINO_EVENT_WIFI_STA_DISCONNECTED);
  }
  scanNetworksCache();

  WiFi.softAP(ALO_SETUP_AP_SSID);
  delay(200);

  IPAddress apIp = WiFi.softAPIP();
  dnsServer.start(53, "*", apIp);

  webServer.on("/", HTTP_GET, handleRoot);
  webServer.on("/api/setup/scan", HTTP_GET, handleScan);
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
      // Wait for the scheduled delay before checking Wi-Fi connection timeout
      if (connectScheduledAtMs != 0) {
        break;
      }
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
        portalMessage = formatWifiDisconnectMessage(lastWifiDisconnectReason);
        Serial.printf("[PORTAL] Timeout ao conectar no Wi-Fi (reason=%u).\n",
                      lastWifiDisconnectReason);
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
          portalMessage = "Wi-Fi OK! Aguardando aprovação no Alô Chefia...";
          lastPollMs = 0;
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
