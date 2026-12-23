#include "display_ui.h"
#include "config.h"

#if ALO_HAS_DISPLAY
#include <TFT_eSPI.h>

static TFT_eSPI tft = TFT_eSPI();
static UiState lastState;
static bool hasRendered = false;

// Theme palette (RGB565 dark SaaS console aesthetic)
static constexpr uint16_t COL_BG      = 0x0861; // Deep slate #0a0f1c
static constexpr uint16_t COL_HEADER  = 0x10C4; // Slate bar
static constexpr uint16_t COL_CARD    = 0x10E5; // Card surface
static constexpr uint16_t COL_BORDER  = 0x29A9; // Subtle border
static constexpr uint16_t COL_TEXT    = 0xFFFF; // White
static constexpr uint16_t COL_MUTED   = 0x9CD3; // Muted gray-blue
static constexpr uint16_t COL_GREEN   = 0x2629; // Online green
static constexpr uint16_t COL_GREEN_BG= 0x09E3; // Dark green pill
static constexpr uint16_t COL_AMBER   = 0xFD20; // Amber warning
static constexpr uint16_t COL_AMBER_BG= 0x3180; // Dark amber pill
static constexpr uint16_t COL_BLUE    = 0x3DDF; // Accent cyan-blue
static constexpr uint16_t COL_RED     = 0xF9A6; // Error coral-red

static bool sameState(const UiState& a, const UiState& b) {
  return a.view == b.view &&
         a.wifiConnected == b.wifiConnected &&
         a.usbConnected == b.usbConnected &&
         a.wifiIp == b.wifiIp &&
         a.usbPrinterName == b.usbPrinterName &&
         a.formatLabel == b.formatLabel &&
         a.pairingCode == b.pairingCode &&
         a.stationLabel == b.stationLabel &&
         a.statusLine == b.statusLine &&
         a.errorText == b.errorText &&
         a.activeJobShort == b.activeJobShort &&
         a.activeJobBytes == b.activeJobBytes &&
         a.printedCount == b.printedCount;
}

static void drawPill(int x, int y, int w, int h, uint16_t bg, uint16_t fg, const String& text) {
  tft.fillRoundRect(x, y, w, h, 4, bg);
  tft.setTextColor(fg, bg);
  tft.setTextDatum(MC_DATUM);
  tft.drawString(text, x + w / 2, y + h / 2, 1);
}

static void drawHeader(const UiState& s) {
  tft.fillRect(0, 0, 320, 26, COL_HEADER);
  tft.drawFastHLine(0, 26, 320, COL_BORDER);

  tft.setTextColor(COL_TEXT, COL_HEADER);
  tft.setTextDatum(ML_DATUM);
  tft.drawString("ALO PRINTER", 10, 13, 2);

  // Wi-Fi badge
  if (s.wifiConnected) {
    drawPill(182, 5, 58, 16, COL_GREEN_BG, COL_GREEN, "WIFI OK");
  } else {
    drawPill(182, 5, 58, 16, COL_AMBER_BG, COL_AMBER, "NO WIFI");
  }

  // USB badge
  if (s.usbConnected) {
    drawPill(246, 5, 64, 16, COL_GREEN_BG, COL_GREEN, "USB OK");
  } else {
    drawPill(246, 5, 64, 16, COL_AMBER_BG, COL_AMBER, "SEM USB");
  }
}

static void drawFooter(const String& leftHint, const String& rightHint) {
  tft.fillRect(0, 148, 320, 22, COL_HEADER);
  tft.drawFastHLine(0, 148, 320, COL_BORDER);
  tft.setTextColor(COL_MUTED, COL_HEADER);
  tft.setTextDatum(ML_DATUM);
  tft.drawString(leftHint, 10, 159, 1);
  tft.setTextDatum(MR_DATUM);
  tft.drawString(rightHint, 310, 159, 1);
}

static String truncate(const String& s, size_t maxLen) {
  if (s.length() <= maxLen) return s;
  return s.substring(0, maxLen - 2) + "..";
}

void displayUiBegin() {
  // LilyGO T-Display-S3 requires GPIO 15 HIGH to power the LCD module
  pinMode(PIN_LCD_POWER, OUTPUT);
  digitalWrite(PIN_LCD_POWER, HIGH);

  pinMode(PIN_LCD_BL, OUTPUT);
  digitalWrite(PIN_LCD_BL, HIGH);

  tft.init();
  tft.setRotation(1); // Landscape 320x170
  tft.fillScreen(COL_BG);
}

void displayUiUpdate(const UiState& state, bool force) {
  if (!force && hasRendered && sameState(state, lastState)) {
    return;
  }
  lastState = state;
  hasRendered = true;

  tft.fillScreen(COL_BG);
  drawHeader(state);

  switch (state.view) {
    case UiView::BOOT: {
      tft.setTextDatum(MC_DATUM);
      tft.setTextColor(COL_TEXT, COL_BG);
      tft.drawString("Iniciando Alo Printer...", 160, 82, 4);
      tft.setTextColor(COL_MUTED, COL_BG);
      tft.drawString(ALO_FW_VERSION, 160, 114, 2);
      drawFooter("ESP32-S3 USB Host", "Iniciando...");
      break;
    }

    case UiView::SETUP_PORTAL: {
      tft.fillRoundRect(14, 38, 292, 98, 8, COL_CARD);
      tft.drawRoundRect(14, 38, 292, 98, 8, COL_BLUE);

      tft.setTextDatum(TC_DATUM);
      tft.setTextColor(COL_BLUE, COL_CARD);
      tft.drawString("CONFIGURAR WI-FI", 160, 46, 2);

      tft.setTextColor(COL_MUTED, COL_CARD);
      tft.drawString("Wi-Fi: " ALO_SETUP_AP_SSID "  |  192.168.4.1", 160, 68, 1);

      if (state.pairingCode.length() > 0) {
        tft.setTextColor(COL_MUTED, COL_CARD);
        tft.drawString("CODIGO:", 160, 86, 1);
        tft.setTextColor(COL_GREEN, COL_CARD);
        tft.drawString(state.pairingCode, 160, 98, 4);
      } else {
        tft.setTextColor(COL_GREEN, COL_CARD);
        tft.drawString("http://192.168.4.1", 160, 102, 2);
      }

      drawFooter("Sem senha", "[B1] Teste USB");
      break;
    }

    case UiView::CONNECTING: {
      tft.fillRoundRect(18, 44, 284, 86, 8, COL_CARD);
      tft.drawRoundRect(18, 44, 284, 86, 8, COL_BORDER);

      tft.setTextDatum(MC_DATUM);
      tft.setTextColor(COL_BLUE, COL_CARD);
      tft.drawString("CONECTANDO", 160, 68, 2);

      tft.setTextColor(COL_TEXT, COL_CARD);
      tft.drawString(truncate(state.statusLine, 34), 160, 96, 2);

      if (state.wifiIp.length() > 0) {
        tft.setTextColor(COL_MUTED, COL_CARD);
        tft.drawString("IP: " + state.wifiIp, 160, 118, 1);
      }

      drawFooter("[B1] Teste USB", "Segure [B2] Config");
      break;
    }

    case UiView::PAIRING: {
      tft.fillRoundRect(18, 36, 284, 102, 8, COL_CARD);
      tft.drawRoundRect(18, 36, 284, 102, 8, COL_BLUE);

      tft.setTextDatum(TC_DATUM);
      tft.setTextColor(COL_MUTED, COL_CARD);
      tft.drawString("DIGITE NO PAINEL ALO PRINTER", 160, 46, 1);

      tft.setTextDatum(MC_DATUM);
      tft.setTextColor(COL_GREEN, COL_CARD);
      String code = state.pairingCode.length() > 0 ? state.pairingCode : "---";
      tft.drawString(code, 160, 84, 4);

      tft.setTextDatum(BC_DATUM);
      tft.setTextColor(COL_TEXT, COL_CARD);
      tft.drawString(truncate(state.statusLine, 38), 160, 128, 1);

      drawFooter("[B1] Teste USB", "Segure [B2] Wi-Fi");
      break;
    }

    case UiView::ONLINE: {
      drawPill(14, 36, 108, 22, COL_GREEN_BG, COL_GREEN, "CONECTADO");

      tft.setTextDatum(MR_DATUM);
      tft.setTextColor(COL_MUTED, COL_BG);
      tft.drawString("Modo: " + state.formatLabel, 306, 47, 2);

      tft.fillRoundRect(14, 66, 292, 72, 8, COL_CARD);
      tft.drawRoundRect(14, 66, 292, 72, 8, COL_BORDER);

      tft.setTextDatum(ML_DATUM);
      tft.setTextColor(COL_TEXT, COL_CARD);
      String label = state.stationLabel.length() > 0 ? state.stationLabel : "ESP32-S3";
      tft.drawString(truncate(label, 24), 26, 84, 2);

      tft.setTextColor(state.usbConnected ? COL_GREEN : COL_AMBER, COL_CARD);
      String printerText = state.usbConnected ? state.usbPrinterName : "Plugue a impressora USB";
      tft.drawString(truncate(printerText, 36), 26, 106, 1);

      tft.setTextColor(COL_MUTED, COL_CARD);
      String ipInfo = state.wifiIp.length() > 0 ? ("IP " + state.wifiIp) : "Sem IP";
      tft.drawString(ipInfo, 26, 124, 1);

      // Counter badge on right side of card
      tft.setTextDatum(MR_DATUM);
      tft.setTextColor(COL_BLUE, COL_CARD);
      tft.drawString(String(state.printedCount), 292, 92, 4);
      tft.setTextColor(COL_MUTED, COL_CARD);
      tft.drawString("etiquetas", 292, 120, 1);

      drawFooter("[B1] Teste USB", "Segure [B2] Wi-Fi");
      break;
    }

    case UiView::PRINTING: {
      tft.fillRoundRect(14, 38, 292, 98, 8, COL_GREEN_BG);
      tft.drawRoundRect(14, 38, 292, 98, 8, COL_GREEN);

      tft.setTextDatum(MC_DATUM);
      tft.setTextColor(COL_GREEN, COL_GREEN_BG);
      tft.drawString("IMPRIMINDO...", 160, 68, 4);

      tft.setTextColor(COL_TEXT, COL_GREEN_BG);
      String detail = "Job #" + state.activeJobShort;
      if (state.activeJobBytes > 0) {
        detail += "  (" + String(state.activeJobBytes) + " B)";
      }
      tft.drawString(detail, 160, 104, 2);

      drawFooter("Aguarde finalizar...", "SHA-256 OK");
      break;
    }

    case UiView::ERROR: {
      tft.fillRoundRect(14, 38, 292, 98, 8, COL_CARD);
      tft.drawRoundRect(14, 38, 292, 98, 8, COL_RED);

      tft.setTextDatum(TC_DATUM);
      tft.setTextColor(COL_RED, COL_CARD);
      tft.drawString("ATENCAO", 160, 50, 2);

      tft.setTextDatum(MC_DATUM);
      tft.setTextColor(COL_TEXT, COL_CARD);
      tft.drawString(truncate(state.errorText, 38), 160, 88, 2);

      tft.setTextDatum(BC_DATUM);
      tft.setTextColor(COL_MUTED, COL_CARD);
      tft.drawString(truncate(state.statusLine, 42), 160, 126, 1);

      drawFooter("[B1] Teste USB", "Segure [B2] Wi-Fi");
      break;
    }
  }
}

#else

void displayUiBegin() {
  Serial.println("[UI] Modo headless (sem tela) ativo.");
}

void displayUiUpdate(const UiState& state, bool /*force*/) {
  static UiView lastView = UiView::BOOT;
  static String lastStatus;
  static String lastCode;
  if (state.view == lastView &&
      state.statusLine == lastStatus &&
      state.pairingCode == lastCode) {
    return;
  }
  lastView = state.view;
  lastStatus = state.statusLine;
  lastCode = state.pairingCode;

  if (state.view == UiView::PAIRING && state.pairingCode.length() > 0) {
    Serial.printf("[UI] PAREAMENTO: codigo=%s (%s)\n",
                  state.pairingCode.c_str(), state.statusLine.c_str());
  } else if (state.statusLine.length() > 0) {
    Serial.printf("[UI] %s\n", state.statusLine.c_str());
  }
}

#endif
