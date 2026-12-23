#include "usb_printer.h"
#include "config.h"

#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/semphr.h>
#include <usb/usb_host.h>
#include <cstring>
#include <cstdio>

static SemaphoreHandle_t stateMutex = nullptr;
static SemaphoreHandle_t writeMutex = nullptr;
static SemaphoreHandle_t xferDoneSem = nullptr;
static SemaphoreHandle_t daemonReadySem = nullptr;
static SemaphoreHandle_t clientReadySem = nullptr;

static usb_host_client_handle_t clientHdl = nullptr;
static usb_device_handle_t activeDevHdl = nullptr;
static volatile bool devConnected = false;
static volatile uint8_t pendingDevAddr = 0;
static volatile bool pendingDevGone = false;

static uint8_t claimedIfaceNum = 0;
static uint8_t bulkOutEpAddr = 0;
static uint16_t bulkOutMps = 64;
static uint16_t activeVid = 0;
static uint16_t activePid = 0;
static uint8_t activeIfaceClass = 0;
static String activePrinterName;

static UsbPrinterStateCallback stateCb = nullptr;
static volatile usb_transfer_status_t lastXferStatus = USB_TRANSFER_STATUS_ERROR;
static volatile int lastXferActualBytes = 0;

static void notifyState(bool connected, const String& name) {
  if (stateCb) {
    stateCb(connected, name);
  }
}

static void transferCb(usb_transfer_t* transfer) {
  lastXferStatus = transfer->status;
  lastXferActualBytes = transfer->actual_num_bytes;
  if (xferDoneSem) {
    xSemaphoreGive(xferDoneSem);
  }
}

static bool sendControlTransfer(
    usb_device_handle_t dev,
    uint8_t bmRequestType,
    uint8_t bRequest,
    uint16_t wValue,
    uint16_t wIndex) {
  usb_transfer_t* xfer = nullptr;
  if (usb_host_transfer_alloc(8, 0, &xfer) != ESP_OK || !xfer) {
    return false;
  }

  usb_setup_packet_t* setup = reinterpret_cast<usb_setup_packet_t*>(xfer->data_buffer);
  setup->bmRequestType = bmRequestType;
  setup->bRequest = bRequest;
  setup->wValue = wValue;
  setup->wIndex = wIndex;
  setup->wLength = 0;

  xfer->device_handle = dev;
  xfer->bEndpointAddress = 0;
  xfer->callback = transferCb;
  xfer->context = nullptr;
  xfer->num_bytes = sizeof(usb_setup_packet_t);

  xSemaphoreTake(xferDoneSem, 0);
  esp_err_t err = usb_host_transfer_submit_control(clientHdl, xfer);
  bool ok = false;
  if (err == ESP_OK) {
    if (xSemaphoreTake(xferDoneSem, pdMS_TO_TICKS(1500)) == pdTRUE) {
      ok = (lastXferStatus == USB_TRANSFER_STATUS_COMPLETED);
    }
  }
  usb_host_transfer_free(xfer);
  return ok;
}

static void initCh340IfNeeded(usb_device_handle_t dev, uint16_t vid, uint16_t pid) {
  // Minimal CH340/CH341 9600-8N1 init for generic USB-to-serial thermal printers
  if (vid == 0x1A86 && (pid == 0x7523 || pid == 0x5523)) {
    Serial.println("[USB] Detectado conversor CH340; aplicando baud 9600 8N1...");
    sendControlTransfer(dev, 0x40, 0xA1, 0x0000, 0x0000);
    sendControlTransfer(dev, 0x40, 0x9A, 0x1312, 0xB202); // 9600 bps
    sendControlTransfer(dev, 0x40, 0x9A, 0x0F2C, 0x0008);
    sendControlTransfer(dev, 0x40, 0x9A, 0x2518, 0x00C3); // 8N1
    sendControlTransfer(dev, 0x40, 0xA4, 0x00FF, 0x0000);
  }
}

struct FoundInterface {
  bool found = false;
  uint8_t ifaceNum = 0;
  uint8_t altSetting = 0;
  uint8_t ifaceClass = 0;
  uint8_t epOutAddr = 0;
  uint16_t epOutMps = 64;
};

static FoundInterface findPrinterInterface(const usb_config_desc_t* cfg) {
  FoundInterface bestPrinter;
  FoundInterface bestFallback;

  const uint8_t* ptr = reinterpret_cast<const uint8_t*>(cfg);
  const int totalLen = cfg->wTotalLength;
  int offset = 0;

  bool inCandidate = false;
  uint8_t curIfaceNum = 0;
  uint8_t curAlt = 0;
  uint8_t curClass = 0;

  while (offset + 2 <= totalLen) {
    uint8_t bLen = ptr[offset];
    uint8_t bType = ptr[offset + 1];
    if (bLen == 0 || offset + bLen > totalLen) break;

    if (bType == 0x04 && bLen >= 9) { // Interface Descriptor
      curIfaceNum = ptr[offset + 2];
      curAlt = ptr[offset + 3];
      curClass = ptr[offset + 5];
      inCandidate = (curAlt == 0) &&
                    (curClass == 0x07 || curClass == 0xFF || curClass == 0x0A);
    } else if (bType == 0x05 && bLen >= 7 && inCandidate) { // Endpoint Descriptor
      uint8_t epAddr = ptr[offset + 2];
      uint8_t bmAttr = ptr[offset + 3];
      uint16_t mps = static_cast<uint16_t>(ptr[offset + 4]) |
                     (static_cast<uint16_t>(ptr[offset + 5]) << 8);
      bool isOut = (epAddr & 0x80) == 0;
      bool isBulk = (bmAttr & 0x03) == 0x02;

      if (isOut && isBulk) {
        uint16_t safeMps = mps > 0 ? mps : static_cast<uint16_t>(64);
        if (curClass == 0x07 && !bestPrinter.found) {
          bestPrinter.found = true;
          bestPrinter.ifaceNum = curIfaceNum;
          bestPrinter.altSetting = curAlt;
          bestPrinter.ifaceClass = curClass;
          bestPrinter.epOutAddr = epAddr;
          bestPrinter.epOutMps = safeMps;
        } else if (!bestFallback.found) {
          bestFallback.found = true;
          bestFallback.ifaceNum = curIfaceNum;
          bestFallback.altSetting = curAlt;
          bestFallback.ifaceClass = curClass;
          bestFallback.epOutAddr = epAddr;
          bestFallback.epOutMps = safeMps;
        }
      }
    }

    offset += bLen;
  }

  return bestPrinter.found ? bestPrinter : bestFallback;
}

static void closeActiveDevice() {
  xSemaphoreTake(writeMutex, portMAX_DELAY);
  if (activeDevHdl) {
    if (devConnected) {
      usb_host_interface_release(clientHdl, activeDevHdl, claimedIfaceNum);
    }
    usb_host_device_close(clientHdl, activeDevHdl);
    activeDevHdl = nullptr;
  }
  xSemaphoreTake(stateMutex, portMAX_DELAY);
  devConnected = false;
  activeVid = 0;
  activePid = 0;
  activeIfaceClass = 0;
  bulkOutEpAddr = 0;
  activePrinterName = "";
  xSemaphoreGive(stateMutex);
  xSemaphoreGive(writeMutex);

  Serial.println("[USB] Impressora desconectada.");
  notifyState(false, "");
}

static void openDeviceByAddress(uint8_t addr) {
  if (activeDevHdl) {
    closeActiveDevice();
  }

  usb_device_handle_t dev = nullptr;
  if (usb_host_device_open(clientHdl, addr, &dev) != ESP_OK || !dev) {
    Serial.printf("[USB] Falha ao abrir dispositivo addr=%u\n", addr);
    return;
  }

  const usb_device_desc_t* devDesc = nullptr;
  if (usb_host_get_device_descriptor(dev, &devDesc) != ESP_OK || !devDesc) {
    Serial.println("[USB] Falha ao ler device descriptor.");
    usb_host_device_close(clientHdl, dev);
    return;
  }

  const usb_config_desc_t* cfgDesc = nullptr;
  if (usb_host_get_active_config_descriptor(dev, &cfgDesc) != ESP_OK || !cfgDesc) {
    Serial.println("[USB] Falha ao ler config descriptor.");
    usb_host_device_close(clientHdl, dev);
    return;
  }

  FoundInterface found = findPrinterInterface(cfgDesc);
  if (!found.found) {
    Serial.printf("[USB] Dispositivo %04X:%04X sem endpoint Bulk OUT compativel.\n",
                  devDesc->idVendor, devDesc->idProduct);
    usb_host_device_close(clientHdl, dev);
    return;
  }

  esp_err_t claimErr = usb_host_interface_claim(clientHdl, dev, found.ifaceNum, found.altSetting);
  if (claimErr != ESP_OK) {
    Serial.printf("[USB] Falha ao assumir interface %u (err=%d)\n", found.ifaceNum, claimErr);
    usb_host_device_close(clientHdl, dev);
    return;
  }

  initCh340IfNeeded(dev, devDesc->idVendor, devDesc->idProduct);

  char nameBuf[64];
  const char* kind = (found.ifaceClass == 0x07) ? "USB ESC/POS" : "USB Serial";
  snprintf(nameBuf, sizeof(nameBuf), "%s (%04X:%04X)", kind, devDesc->idVendor, devDesc->idProduct);

  xSemaphoreTake(stateMutex, portMAX_DELAY);
  activeDevHdl = dev;
  claimedIfaceNum = found.ifaceNum;
  bulkOutEpAddr = found.epOutAddr;
  bulkOutMps = found.epOutMps;
  activeVid = devDesc->idVendor;
  activePid = devDesc->idProduct;
  activeIfaceClass = found.ifaceClass;
  activePrinterName = String(nameBuf);
  devConnected = true;
  xSemaphoreGive(stateMutex);

  Serial.printf("[USB] Impressora conectada: %s iface=%u epOut=0x%02X mps=%u\n",
                nameBuf, found.ifaceNum, found.epOutAddr, found.epOutMps);
  notifyState(true, String(nameBuf));
}

static void clientEventCb(const usb_host_client_event_msg_t* eventMsg, void* /*arg*/) {
  if (eventMsg->event == USB_HOST_CLIENT_EVENT_NEW_DEV) {
    pendingDevAddr = eventMsg->new_dev.address;
  } else if (eventMsg->event == USB_HOST_CLIENT_EVENT_DEV_GONE) {
    pendingDevGone = true;
  }
}

// Force a clean USB SE0 bus reset (D- = GPIO 19, D+ = GPIO 20 LOW for 40ms)
// before usb_host_install() so an already-powered printer resets cleanly and enumerates on cold boot.
static void pulseUsbBusReset() {
  pinMode(19, OUTPUT);
  pinMode(20, OUTPUT);
  digitalWrite(19, LOW);
  digitalWrite(20, LOW);
  vTaskDelay(pdMS_TO_TICKS(40));
  pinMode(19, INPUT);
  pinMode(20, INPUT);
  vTaskDelay(pdMS_TO_TICKS(20));
}

static void scanExistingDevices() {
  if (devConnected || !clientHdl) return;
  uint8_t addrList[8] = {0};
  int numDevs = 0;
  if (usb_host_device_addr_list_fill(8, addrList, &numDevs) == ESP_OK && numDevs > 0) {
    for (int i = 0; i < numDevs && !devConnected; i++) {
      if (addrList[i] != 0) {
        Serial.printf("[USB] Dispositivo ja conectado detectado no boot (addr=%u)\n", addrList[i]);
        openDeviceByAddress(addrList[i]);
      }
    }
  }
}

static void usbHostDaemonTask(void* /*arg*/) {
  pulseUsbBusReset();

  usb_host_config_t hostCfg = {
    .skip_phy_setup = false,
    .intr_flags = ESP_INTR_FLAG_LEVEL1,
  };
  esp_err_t err = usb_host_install(&hostCfg);
  if (err != ESP_OK) {
    Serial.printf("[USB] ERRO usb_host_install: %d\n", err);
    if (daemonReadySem) xSemaphoreGive(daemonReadySem);
    vTaskDelete(nullptr);
    return;
  }
  Serial.println("[USB] Host daemon iniciado.");

  if (daemonReadySem) {
    xSemaphoreGive(daemonReadySem);
  }
  // Wait for usbClientTask to register before pumping initial NEW_DEV events
  if (clientReadySem) {
    xSemaphoreTake(clientReadySem, pdMS_TO_TICKS(1000));
  }

  while (true) {
    uint32_t eventFlags = 0;
    usb_host_lib_handle_events(portMAX_DELAY, &eventFlags);
    if (eventFlags & USB_HOST_LIB_EVENT_FLAGS_NO_CLIENTS) {
      usb_host_device_free_all();
    }
  }
}

static void usbClientTask(void* /*arg*/) {
  // Wait until usb_host_install() completes in usbHostDaemonTask
  if (daemonReadySem) {
    xSemaphoreTake(daemonReadySem, pdMS_TO_TICKS(3000));
  }

  usb_host_client_config_t clientCfg = {
    .is_synchronous = false,
    .max_num_event_msg = 5,
    .async = {
      .client_event_callback = clientEventCb,
      .callback_arg = nullptr,
    },
  };

  esp_err_t err = usb_host_client_register(&clientCfg, &clientHdl);
  if (err != ESP_OK) {
    Serial.printf("[USB] ERRO usb_host_client_register: %d\n", err);
    if (clientReadySem) xSemaphoreGive(clientReadySem);
    vTaskDelete(nullptr);
    return;
  }
  Serial.println("[USB] Cliente USB Host registrado.");

  if (clientReadySem) {
    xSemaphoreGive(clientReadySem);
  }

  // Catch any printer already enumerated before/during client registration
  scanExistingDevices();

  uint32_t lastScanMs = millis();
  while (true) {
    usb_host_client_handle_events(clientHdl, pdMS_TO_TICKS(50));

    if (pendingDevGone) {
      pendingDevGone = false;
      closeActiveDevice();
    }
    if (pendingDevAddr != 0) {
      uint8_t addr = pendingDevAddr;
      pendingDevAddr = 0;
      openDeviceByAddress(addr);
    }
    if (!devConnected && (millis() - lastScanMs >= 1500)) {
      lastScanMs = millis();
      scanExistingDevices();
    }
  }
}

void usbPrinterBegin(UsbPrinterStateCallback cb) {
  stateCb = cb;
  stateMutex = xSemaphoreCreateMutex();
  writeMutex = xSemaphoreCreateMutex();
  xferDoneSem = xSemaphoreCreateBinary();
  daemonReadySem = xSemaphoreCreateBinary();
  clientReadySem = xSemaphoreCreateBinary();

  xTaskCreatePinnedToCore(usbHostDaemonTask, "usb_daemon", 4096, nullptr, 4, nullptr, 0);
  xTaskCreatePinnedToCore(usbClientTask, "usb_client", 4096, nullptr, 3, nullptr, 0);
}

bool usbPrinterIsConnected() {
  if (!stateMutex) return false;
  xSemaphoreTake(stateMutex, portMAX_DELAY);
  bool c = devConnected;
  xSemaphoreGive(stateMutex);
  return c;
}

String usbPrinterGetName() {
  if (!stateMutex) return "";
  xSemaphoreTake(stateMutex, portMAX_DELAY);
  String n = activePrinterName;
  xSemaphoreGive(stateMutex);
  return n;
}

uint16_t usbPrinterGetVid() {
  if (!stateMutex) return 0;
  xSemaphoreTake(stateMutex, portMAX_DELAY);
  uint16_t v = activeVid;
  xSemaphoreGive(stateMutex);
  return v;
}

uint16_t usbPrinterGetPid() {
  if (!stateMutex) return 0;
  xSemaphoreTake(stateMutex, portMAX_DELAY);
  uint16_t p = activePid;
  xSemaphoreGive(stateMutex);
  return p;
}

bool usbPrinterWrite(const uint8_t* data, size_t len, uint32_t timeoutMs) {
  if (!data || len == 0 || !writeMutex || !xferDoneSem) return false;

  if (xSemaphoreTake(writeMutex, pdMS_TO_TICKS(timeoutMs)) != pdTRUE) {
    return false;
  }

  if (!devConnected || !activeDevHdl || bulkOutEpAddr == 0) {
    xSemaphoreGive(writeMutex);
    return false;
  }

  const uint32_t deadline = millis() + timeoutMs;
  size_t sent = 0;
  bool allOk = true;

  while (sent < len) {
    size_t chunk = len - sent;
    if (chunk > ALO_USB_CHUNK_BYTES) chunk = ALO_USB_CHUNK_BYTES;

    usb_transfer_t* xfer = nullptr;
    if (usb_host_transfer_alloc(chunk, 0, &xfer) != ESP_OK || !xfer) {
      allOk = false;
      break;
    }

    memcpy(xfer->data_buffer, data + sent, chunk);
    xfer->device_handle = activeDevHdl;
    xfer->bEndpointAddress = bulkOutEpAddr;
    xfer->callback = transferCb;
    xfer->context = nullptr;
    xfer->num_bytes = static_cast<int>(chunk);

    // Clear stale semaphore state
    xSemaphoreTake(xferDoneSem, 0);

    esp_err_t err = usb_host_transfer_submit(xfer);
    if (err != ESP_OK) {
      Serial.printf("[USB] Erro ao enviar chunk (err=%d)\n", err);
      usb_host_transfer_free(xfer);
      allOk = false;
      break;
    }

    uint32_t now = millis();
    uint32_t remaining = (now < deadline) ? (deadline - now) : 0;
    if (remaining == 0 || xSemaphoreTake(xferDoneSem, pdMS_TO_TICKS(remaining)) != pdTRUE) {
      Serial.println("[USB] Timeout na transferencia Bulk OUT.");
      usb_host_transfer_free(xfer);
      allOk = false;
      break;
    }

    if (lastXferStatus != USB_TRANSFER_STATUS_COMPLETED) {
      Serial.printf("[USB] Transferencia incompleta (status=%d)\n", lastXferStatus);
      usb_host_transfer_free(xfer);
      allOk = false;
      break;
    }

    sent += (lastXferActualBytes > 0) ? static_cast<size_t>(lastXferActualBytes) : chunk;
    usb_host_transfer_free(xfer);
    if (sent < len) {
      vTaskDelay(pdMS_TO_TICKS(4));
    }
  }

  xSemaphoreGive(writeMutex);
  return allOk;
}

bool usbPrinterPrintSelfTest(
    const String& ipAddr,
    const String& formatMode,
    bool brokerOnline,
    const String& escposMode,
    const String& claimCode) {
  if (!usbPrinterIsConnected()) return false;

  String codeLine = claimCode.length() > 0 ? claimCode : "---";
  String body;
  if (formatMode == "tspl") {
    body = "SIZE 60 mm,40 mm\r\n";
    body += "GAP 3 mm,0 mm\r\n";
    body += "SPEED 4\r\n";
    body += "DENSITY 6\r\n";
    body += "REFERENCE 0,0\r\n";
    body += "OFFSET 0 mm\r\n";
    body += "SET TEAR ON\r\n";
    body += "DIRECTION 1\r\n";
    body += "CLS\r\n";
    body += "TEXT 28,24,\"3\",0,1,1,\"ALO PRINTER ESP32-S3\"\r\n";
    body += "TEXT 28,68,\"3\",0,1,1,\"CODIGO: " + codeLine + "\"\r\n";
    body += "TEXT 28,116,\"2\",0,1,1,\"IP: " + ipAddr + "\"\r\n";
    body += "TEXT 28,152,\"2\",0,1,1,\"Broker: " + String(brokerOnline ? "ONLINE" : "OFFLINE") + "\"\r\n";
    body += "TEXT 28,188,\"2\",0,1,1,\"FW: " ALO_FW_VERSION "\"\r\n";
    body += "PRINT 1,1\r\n";
  } else {
    // Compact ESC/POS self-test that fits 50x30mm / 60x40mm labels cleanly
    body = "\x1B@";           // ESC @ init
    body += "\x1B\x61\x01";  // center
    body += "\x1B\x45\x01";  // bold on
    body += "ALO PRINTER ESP32-S3\n";
    body += "CODIGO: " + codeLine + "\n";
    body += "\x1B\x45\x00";  // bold off
    body += "IP: " + ipAddr + " | " + String(brokerOnline ? "ONLINE" : "OFFLINE") + "\n";
    body += "USB: " + usbPrinterGetName() + "\n";
    body += "FW: " ALO_FW_VERSION "\n";
    body += "------------------------\n";
    if (escposMode == "continuous") {
      body += "\x1B\x64\x03"; // ESC d 3 (feed on continuous receipt roll)
    } else {
      body += "\x1D\x0C";     // GS FF (single gap advance, no double feed)
    }
  }

  return usbPrinterWrite(reinterpret_cast<const uint8_t*>(body.c_str()), body.length());
}
