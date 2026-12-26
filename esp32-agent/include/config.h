#pragma once

#include <Arduino.h>

#if __has_include("secrets.h")
#include "secrets.h"
#endif

// Firmware identity reported to the Alô Printer Broker
#define ALO_FW_VERSION "1.0.0-esp32"
#define ALO_PLATFORM_NAME "esp32-s3"

#ifndef ALO_FW_TARGET
#define ALO_FW_TARGET "esp32-s3"
#endif

// OTA polling intervals (first check runs shortly after WS connects)
#define ALO_OTA_BOOT_CHECK_DELAY_MS 25000
#define ALO_OTA_CHECK_INTERVAL_MS   (6UL * 60UL * 60UL * 1000UL)

// Fixed dedicated printer name so the user NEVER needs to pick a printer in the SaaS
#define ALO_DEDICATED_PRINTER_NAME "Impressora Dedicada (ESP32)"

#ifndef ALO_HAS_DISPLAY
#define ALO_HAS_DISPLAY 1
#endif

#ifndef ALO_HAS_VOICE
#define ALO_HAS_VOICE 0
#endif

// I2S audio pins for LilyGO T-Display-S3 Voice (verified free GPIOs)
#if ALO_HAS_VOICE
#define PIN_I2S_MIC_SCK  10
#define PIN_I2S_MIC_WS   11
#define PIN_I2S_MIC_SD   12
#define PIN_I2S_SPK_BCLK 16
#define PIN_I2S_SPK_LRC  17
#define PIN_I2S_SPK_DIN  18

#define ALO_VOICE_SAMPLE_RATE        16000
#define ALO_VOICE_MAX_RECORD_MS      5500
#define ALO_VOICE_MIN_RECORD_MS      800
#define ALO_VOICE_SILENCE_STOP_MS    1200
#define ALO_VOICE_VAD_RMS_THRESHOLD  350

#define ALO_WAKEWORD_NAME            "Cibele"
#define ALO_WAKEWORD_CUTOFF_U8       217   // 0.85 * 255 (manifest default 0.90; 0.85 boosts PT-BR recall to ~90.7% at 98.7% AUC)
#define ALO_WAKEWORD_WINDOW_SIZE     5     // matches cibele.json sliding_window_size
#define ALO_WAKEWORD_TENSOR_ARENA    49152 // 48 KB (manifest 32768 + esp-nn safety margin)
#define ALO_WAKEWORD_VAR_ARENA       2048  // variable arena for 6 VAR_HANDLE ops (capacity 20)
#endif

// Hardware pins
#if ALO_HAS_DISPLAY
// LilyGO T-Display-S3
#define PIN_LCD_POWER 15
#define PIN_LCD_BL 38
#define PIN_BTN_LEFT 0   // BOOT button: short press prints USB ESC/POS self-test label
#define PIN_BTN_RIGHT 14 // IO14 button: hold 3s opens Wi-Fi setup portal (hold 8s factory reset)
#else
// Headless ESP32-S3 (e.g. DevKitC-1): single BOOT button on GPIO 0
// Short press = USB self-test, hold 5s = Wi-Fi portal, hold 10s = factory reset
#define PIN_BTN_LEFT 0
#define PIN_BTN_RIGHT 0
#endif

// Default Cloud Broker URL (can be changed via Wi-Fi portal or secrets.h)
#ifndef ALO_DEFAULT_BROKER_URL
#define ALO_DEFAULT_BROKER_URL "https://broker-esp32-production.up.railway.app"
#endif

#ifndef ALO_DEFAULT_WIFI_SSID
#define ALO_DEFAULT_WIFI_SSID ""
#endif

#ifndef ALO_DEFAULT_WIFI_PASS
#define ALO_DEFAULT_WIFI_PASS ""
#endif

#ifndef ALO_DEFAULT_FORMAT
#define ALO_DEFAULT_FORMAT "tspl"
#endif

#ifndef ALO_DEFAULT_ESCPOS_MODE
#define ALO_DEFAULT_ESCPOS_MODE "gap"
#endif

// Captive portal SoftAP settings
#define ALO_SETUP_AP_SSID "AloPrinter-Setup"

// Networking & security limits
#define ALO_MAX_PAYLOAD_BYTES (512 * 1024)
#define ALO_PAIR_POLL_INTERVAL_MS 2000
#define ALO_HEARTBEAT_INTERVAL_MS 25000
#define ALO_WIFI_CONNECT_TIMEOUT_MS 25000
#define ALO_TOKEN_REFRESH_MARGIN_MS 60000
#define ALO_USB_WRITE_TIMEOUT_MS 15000
#define ALO_USB_CHUNK_BYTES 512

// Placeholder printer name shown before a real USB printer is enumerated
#define ALO_PRINTER_PLACEHOLDER "USB Thermal (Aguardando cabo)"
