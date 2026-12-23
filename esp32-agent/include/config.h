#pragma once

#include <Arduino.h>

#if __has_include("secrets.h")
#include "secrets.h"
#endif

// Firmware identity reported to the Alô Printer Broker
#define ALO_FW_VERSION "0.7.0-esp32"
#define ALO_PLATFORM_NAME "esp32-s3"

// Fixed dedicated printer name so the user NEVER needs to pick a printer in the SaaS
#define ALO_DEDICATED_PRINTER_NAME "Impressora Dedicada (ESP32)"

#ifndef ALO_HAS_DISPLAY
#define ALO_HAS_DISPLAY 1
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
#define ALO_DEFAULT_BROKER_URL "https://broker-production-8b375b1c.up.railway.app"
#endif

#ifndef ALO_DEFAULT_WIFI_SSID
#define ALO_DEFAULT_WIFI_SSID ""
#endif

#ifndef ALO_DEFAULT_WIFI_PASS
#define ALO_DEFAULT_WIFI_PASS ""
#endif

#ifndef ALO_DEFAULT_FORMAT
#define ALO_DEFAULT_FORMAT "escpos"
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
#define ALO_WIFI_CONNECT_TIMEOUT_MS 20000
#define ALO_TOKEN_REFRESH_MARGIN_MS 60000
#define ALO_USB_WRITE_TIMEOUT_MS 15000
#define ALO_USB_CHUNK_BYTES 2048

// Placeholder printer name shown before a real USB printer is enumerated
#define ALO_PRINTER_PLACEHOLDER "USB Thermal (Aguardando cabo)"
