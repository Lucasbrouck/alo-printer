#include "display_ui.h"
#include "config.h"

#if ALO_HAS_DISPLAY
#include <TFT_eSPI.h>

static TFT_eSPI tft = TFT_eSPI();
static UiState lastState;
static bool hasRendered = false;

// Official Alô Chefia Brand Kit palette (RGB565 converted from studio-video-alochefia/src/theme.ts)
static constexpr uint16_t COL_BG          = 0xFFBA; // creamHero    #fff7d7
static constexpr uint16_t COL_HEADER      = 0xFF51; // yellowHeader #ffe88e
static constexpr uint16_t COL_CARD        = 0xFFFF; // white card
static constexpr uint16_t COL_INK         = 0x0841; // ink          #0a0a0a
static constexpr uint16_t COL_MUTED       = 0x528A; // inkMuted     #525252
static constexpr uint16_t COL_GREEN_CTA   = 0x7687; // greenCta     #71d03e
static constexpr uint16_t COL_ESTOQUE_BG  = 0xDFFA; // estoqueBg    #d9fdd3
static constexpr uint16_t COL_ESTOQUE_INK = 0x0222; // estoqueInk   #004517
static constexpr uint16_t COL_AMBER       = 0xFDC3; // resultsBg    #ffb81f
static constexpr uint16_t COL_RED         = 0xD9A6; // dangerRed    #d93636

static bool sameState(const UiState& a, const UiState& b) {
  return a.view == b.view &&
         a.wifiConnected == b.wifiConnected &&
         a.usbConnected == b.usbConnected &&
         a.voiceReady == b.voiceReady &&
         a.wakeWordActive == b.wakeWordActive &&
         a.wifiIp == b.wifiIp &&
         a.usbPrinterName == b.usbPrinterName &&
         a.formatLabel == b.formatLabel &&
         a.pairingCode == b.pairingCode &&
         a.stationLabel == b.stationLabel &&
         a.statusLine == b.statusLine &&
         a.errorText == b.errorText &&
         a.activeJobShort == b.activeJobShort &&
         a.voiceTranscript == b.voiceTranscript &&
         a.voiceReply == b.voiceReply &&
         a.activeJobBytes == b.activeJobBytes &&
         a.printedCount == b.printedCount;
}

static void drawBrutalCard(int x, int y, int w, int h, uint16_t bg, uint16_t border = COL_INK) {
  tft.fillRoundRect(x + 3, y + 3, w, h, 8, COL_INK);
  tft.fillRoundRect(x, y, w, h, 8, bg);
  tft.drawRoundRect(x, y, w, h, 8, border);
  tft.drawRoundRect(x + 1, y + 1, w - 2, h - 2, 7, border);
}

static void drawPill(int x, int y, int w, int h, uint16_t bg, uint16_t fg, const String& text) {
  tft.fillRoundRect(x, y, w, h, 5, bg);
  tft.drawRoundRect(x, y, w, h, 5, COL_INK);
  tft.setTextColor(fg, bg);
  tft.setTextDatum(MC_DATUM);
  tft.drawString(text, x + w / 2, y + h / 2, 1);
}

static void drawHeader(const UiState& s) {
  tft.fillRect(0, 0, 320, 28, COL_HEADER);
  tft.fillRect(0, 26, 320, 2, COL_INK);

  tft.setTextColor(COL_INK, COL_HEADER);
  tft.setTextDatum(ML_DATUM);
  tft.drawString("Alo Chefia", 10, 13, 2);

  // Small dark tag badge next to wordmark
  tft.fillRoundRect(94, 6, 48, 15, 4, COL_INK);
  tft.setTextColor(COL_HEADER, COL_INK);
  tft.setTextDatum(MC_DATUM);
  tft.drawString("PRINTER", 118, 13, 1);

  // Wi-Fi badge
  if (s.wifiConnected) {
    drawPill(182, 5, 58, 17, COL_GREEN_CTA, COL_INK, "WIFI OK");
  } else {
    drawPill(182, 5, 58, 17, COL_AMBER, COL_INK, "NO WIFI");
  }

  // USB badge
  if (s.usbConnected) {
    drawPill(246, 5, 64, 17, COL_GREEN_CTA, COL_INK, "USB OK");
  } else {
    drawPill(246, 5, 64, 17, COL_AMBER, COL_INK, "SEM USB");
  }
}

static void drawFooter(const String& leftHint, const String& rightHint) {
  tft.fillRect(0, 148, 320, 22, COL_HEADER);
  tft.fillRect(0, 148, 320, 2, COL_INK);
  tft.setTextColor(COL_INK, COL_HEADER);
  tft.setTextDatum(ML_DATUM);
  tft.drawString(leftHint, 10, 160, 1);
  tft.setTextDatum(MR_DATUM);
  tft.drawString(rightHint, 310, 160, 1);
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
      drawBrutalCard(24, 42, 268, 86, COL_CARD);
      tft.setTextDatum(MC_DATUM);
      tft.setTextColor(COL_INK, COL_CARD);
      tft.drawString("Alo Printer", 158, 76, 4);
      tft.setTextColor(COL_MUTED, COL_CARD);
      tft.drawString(ALO_FW_VERSION, 158, 106, 2);
      drawFooter("ESP32-S3 USB Host", "Iniciando...");
      break;
    }

    case UiView::SETUP_PORTAL: {
      drawBrutalCard(14, 36, 288, 102, COL_ESTOQUE_BG);

      tft.setTextDatum(TC_DATUM);
      tft.setTextColor(COL_ESTOQUE_INK, COL_ESTOQUE_BG);
      tft.drawString("CONFIGURAR WI-FI", 158, 46, 2);

      tft.setTextColor(COL_INK, COL_ESTOQUE_BG);
      tft.drawString(ALO_SETUP_AP_SSID "  |  192.168.4.1", 158, 68, 1);

      if (state.pairingCode.length() > 0) {
        tft.setTextColor(COL_MUTED, COL_ESTOQUE_BG);
        tft.drawString("CODIGO FIXO:", 158, 86, 1);
        tft.setTextColor(COL_ESTOQUE_INK, COL_ESTOQUE_BG);
        tft.drawString(state.pairingCode, 158, 100, 4);
      } else {
        tft.setTextColor(COL_ESTOQUE_INK, COL_ESTOQUE_BG);
        tft.drawString("http://192.168.4.1", 158, 104, 2);
      }

      drawFooter("Wi-Fi sem senha", "[B1] Teste USB");
      break;
    }

    case UiView::CONNECTING: {
      drawBrutalCard(18, 42, 280, 90, COL_CARD);

      tft.setTextDatum(MC_DATUM);
      tft.setTextColor(COL_ESTOQUE_INK, COL_CARD);
      tft.drawString("CONECTANDO", 158, 66, 2);

      tft.setTextColor(COL_INK, COL_CARD);
      tft.drawString(truncate(state.statusLine, 32), 158, 94, 2);

      if (state.wifiIp.length() > 0) {
        tft.setTextColor(COL_MUTED, COL_CARD);
        tft.drawString("IP: " + state.wifiIp, 158, 116, 1);
      }

      drawFooter("[B1] Teste USB", "Segure [B2] Config");
      break;
    }

    case UiView::PAIRING: {
      drawBrutalCard(18, 36, 280, 102, COL_ESTOQUE_BG);

      tft.setTextDatum(TC_DATUM);
      tft.setTextColor(COL_ESTOQUE_INK, COL_ESTOQUE_BG);
      tft.drawString("DIGITE NO ALO CHEFIA", 158, 46, 1);

      tft.setTextDatum(MC_DATUM);
      tft.setTextColor(COL_ESTOQUE_INK, COL_ESTOQUE_BG);
      String code = state.pairingCode.length() > 0 ? state.pairingCode : "---";
      tft.drawString(code, 158, 84, 4);

      tft.setTextDatum(BC_DATUM);
      tft.setTextColor(COL_INK, COL_ESTOQUE_BG);
      tft.drawString(truncate(state.statusLine, 36), 158, 128, 1);

      drawFooter("[B1] Teste USB", "Segure [B2] Wi-Fi");
      break;
    }

    case UiView::ONLINE: {
      drawPill(14, 36, 108, 22, COL_GREEN_CTA, COL_INK, "CONECTADO");

      tft.setTextDatum(MR_DATUM);
      tft.setTextColor(COL_INK, COL_BG);
      tft.drawString("Modo: " + state.formatLabel, 304, 47, 2);

      drawBrutalCard(14, 65, 288, 72, COL_CARD);

      tft.setTextDatum(ML_DATUM);
      tft.setTextColor(COL_INK, COL_CARD);
      String label = state.stationLabel.length() > 0 ? state.stationLabel : "ESP32-S3";
      tft.drawString(truncate(label, 22), 26, 84, 2);

      tft.setTextColor(state.usbConnected ? COL_ESTOQUE_INK : COL_RED, COL_CARD);
      String printerText = state.usbConnected ? state.usbPrinterName : "Plugue a impressora USB";
      tft.drawString(truncate(printerText, 34), 26, 106, 1);

      tft.setTextColor(COL_MUTED, COL_CARD);
      String ipInfo = state.wifiIp.length() > 0 ? ("IP " + state.wifiIp) : "Sem IP";
      tft.drawString(ipInfo, 26, 124, 1);

      // Counter badge on right side of card
      tft.setTextDatum(MR_DATUM);
      tft.setTextColor(COL_ESTOQUE_INK, COL_CARD);
      tft.drawString(String(state.printedCount), 290, 92, 4);
      tft.setTextColor(COL_MUTED, COL_CARD);
      tft.drawString("etiquetas", 290, 120, 1);

      if (state.wakeWordActive) {
        drawFooter("Diga 'Cibele' | [B2] Falar", "[B1] Teste USB");
      } else if (state.voiceReady) {
        drawFooter("[B1] Teste USB", "[B2] Falar");
      } else {
        drawFooter("[B1] Teste USB", "Segure [B2] Wi-Fi");
      }
      break;
    }

    case UiView::PRINTING: {
      drawBrutalCard(14, 38, 288, 98, COL_GREEN_CTA);

      tft.setTextDatum(MC_DATUM);
      tft.setTextColor(COL_INK, COL_GREEN_CTA);
      tft.drawString("IMPRIMINDO...", 158, 68, 4);

      tft.setTextColor(COL_ESTOQUE_INK, COL_GREEN_CTA);
      String detail = "Job #" + state.activeJobShort;
      if (state.activeJobBytes > 0) {
        detail += "  (" + String(state.activeJobBytes) + " B)";
      }
      tft.drawString(detail, 158, 104, 2);

      drawFooter("Aguarde finalizar...", "SHA-256 OK");
      break;
    }

    case UiView::VOICE_LISTENING: {
      drawBrutalCard(14, 38, 288, 98, COL_GREEN_CTA);

      tft.setTextDatum(MC_DATUM);
      tft.setTextColor(COL_INK, COL_GREEN_CTA);
      tft.drawString("OUVINDO...", 158, 72, 4);

      tft.setTextColor(COL_ESTOQUE_INK, COL_GREEN_CTA);
      tft.drawString("Fale o comando da etiqueta", 158, 108, 2);

      drawFooter(state.wakeWordActive ? "Wake: Cibele | [B2] Encerrar" : "Gravando audio 16kHz", "Alo Voice");
      break;
    }

    case UiView::VOICE_THINKING: {
      drawBrutalCard(14, 38, 288, 98, COL_AMBER);

      tft.setTextDatum(MC_DATUM);
      tft.setTextColor(COL_INK, COL_AMBER);
      tft.drawString("PENSANDO...", 158, 72, 4);

      tft.setTextColor(COL_INK, COL_AMBER);
      tft.drawString("Consultando Gemini Alo Chefia", 158, 108, 2);

      drawFooter("Processando comando...", "Alo Voice");
      break;
    }

    case UiView::VOICE_SPEAKING: {
      drawBrutalCard(14, 36, 288, 102, COL_ESTOQUE_BG);

      tft.setTextDatum(TC_DATUM);
      tft.setTextColor(COL_ESTOQUE_INK, COL_ESTOQUE_BG);
      tft.drawString("ALO CHEFIA", 158, 44, 2);

      if (state.voiceTranscript.length() > 0) {
        tft.setTextDatum(TC_DATUM);
        tft.setTextColor(COL_MUTED, COL_ESTOQUE_BG);
        tft.drawString(truncate("\"" + state.voiceTranscript + "\"", 42), 158, 66, 1);
      }

      // Simple 2-line wrap for spoken reply on 320px TFT
      String reply = state.voiceReply.length() > 0 ? state.voiceReply : "Comando concluido!";
      String line1 = reply;
      String line2 = "";
      if (reply.length() > 34) {
        int split = reply.lastIndexOf(' ', 34);
        if (split <= 0) split = 34;
        line1 = reply.substring(0, split);
        line2 = truncate(reply.substring(split + 1), 36);
      }

      tft.setTextDatum(MC_DATUM);
      tft.setTextColor(COL_INK, COL_ESTOQUE_BG);
      if (line2.length() > 0) {
        tft.drawString(line1, 158, 94, 2);
        tft.drawString(line2, 158, 114, 2);
      } else {
        tft.drawString(line1, 158, 102, 2);
      }

      drawFooter("Respondendo...", "Alo Voice");
      break;
    }

    case UiView::ERROR: {
      drawBrutalCard(14, 38, 288, 98, COL_CARD, COL_RED);

      tft.setTextDatum(TC_DATUM);
      tft.setTextColor(COL_RED, COL_CARD);
      tft.drawString("ATENCAO", 158, 50, 2);

      tft.setTextDatum(MC_DATUM);
      tft.setTextColor(COL_INK, COL_CARD);
      tft.drawString(truncate(state.errorText, 36), 158, 86, 2);

      tft.setTextDatum(BC_DATUM);
      tft.setTextColor(COL_MUTED, COL_CARD);
      tft.drawString(truncate(state.statusLine, 40), 158, 124, 1);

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
