#pragma once

#include <Arduino.h>

typedef void (*UsbPrinterStateCallback)(bool connected, const String& printerName);

void usbPrinterBegin(UsbPrinterStateCallback cb);
bool usbPrinterIsConnected();
String usbPrinterGetName();
uint16_t usbPrinterGetVid();
uint16_t usbPrinterGetPid();
bool usbPrinterWrite(const uint8_t* data, size_t len, uint32_t timeoutMs = 15000);
bool usbPrinterPrintSelfTest(
    const String& ipAddr,
    const String& formatMode,
    bool brokerOnline,
    const String& escposMode = "gap",
    const String& claimCode = "");
