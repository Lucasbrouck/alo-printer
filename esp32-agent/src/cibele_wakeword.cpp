#include "cibele_wakeword.h"

#if ALO_HAS_VOICE

#include <Arduino.h>
#include <ESP_I2S.h>
#include <esp_heap_caps.h>
#include <esp_memory_utils.h>
#include <freertos/FreeRTOS.h>
#include <freertos/event_groups.h>
#include <freertos/task.h>
#include <cstring>

#include <frontend.h>
#include <frontend_util.h>

#include "tensorflow/lite/micro/micro_allocator.h"
#include "tensorflow/lite/micro/micro_interpreter.h"
#include "tensorflow/lite/micro/micro_mutable_op_resolver.h"
#include "tensorflow/lite/micro/micro_resource_variable.h"
#include "tensorflow/lite/schema/schema_generated.h"

#include "wakeword_model.h"

namespace {

constexpr size_t kFeatureSize = 40;
constexpr size_t kChunkSamples = 160; // 10 ms @ 16 kHz mono

constexpr EventBits_t BIT_PAUSE_REQ  = (1 << 0);
constexpr EventBits_t BIT_PAUSED     = (1 << 1);
constexpr EventBits_t BIT_RESUME_REQ = (1 << 2);

I2SClass* gMic = nullptr;
CibeleWakeCallback gCallback = nullptr;
EventGroupHandle_t gEventGroup = nullptr;
TaskHandle_t gWakeTask = nullptr;

FrontendConfig gFrontendConfig;
FrontendState gFrontendState;
bool gFrontendReady = false;

const tflite::Model* gModel = nullptr;
tflite::MicroMutableOpResolver<16> gResolver;
uint8_t* gVarArena = nullptr;
uint8_t* gTensorArena = nullptr;
tflite::MicroAllocator* gVarAllocator = nullptr;
tflite::MicroResourceVariables* gResourceVars = nullptr;
tflite::MicroInterpreter* gInterpreter = nullptr;
TfLiteTensor* gInput = nullptr;
TfLiteTensor* gOutput = nullptr;
uint8_t gStride = 3;

uint8_t gProbWindow[ALO_WAKEWORD_WINDOW_SIZE] = {0};
size_t gWindowIdx = 0;
uint8_t gStrideStep = 0;
int32_t gIgnoreWindows = -60;
uint32_t gLastDebugMs = 0;
volatile uint8_t gWakeCutoff = ALO_WAKEWORD_CUTOFF_U8;

void resetDetectorState(int32_t ignoreCount) {
  if (gFrontendReady) {
    FrontendReset(&gFrontendState);
  }
  if (gResourceVars) {
    gResourceVars->ResetAll();
  }
  std::memset(gProbWindow, 0, sizeof(gProbWindow));
  gWindowIdx = 0;
  gStrideStep = 0;
  gIgnoreWindows = ignoreCount;
}

void quantizeFeatures(const uint16_t* src, int8_t* dst) {
  // Exact ESPHome micro_wake_word scaling: (((feature / 25.6) / 26.0) * 256) - 128
  constexpr int32_t kValueScale = 256;
  constexpr int32_t kValueDiv = 666;
  for (size_t i = 0; i < kFeatureSize; ++i) {
    int32_t val = ((static_cast<int32_t>(src[i]) * kValueScale) + (kValueDiv / 2)) / kValueDiv;
    val += INT8_MIN;
    if (val < INT8_MIN) val = INT8_MIN;
    if (val > INT8_MAX) val = INT8_MAX;
    dst[i] = static_cast<int8_t>(val);
  }
}

void wakeWordTask(void* /*params*/) {
  int16_t pcm[kChunkSamples];
  int8_t features[kFeatureSize];

  while (true) {
    EventBits_t bits = xEventGroupGetBits(gEventGroup);
    if (bits & BIT_PAUSE_REQ) {
      xEventGroupSetBits(gEventGroup, BIT_PAUSED);
      xEventGroupWaitBits(gEventGroup, BIT_RESUME_REQ, pdTRUE, pdTRUE, portMAX_DELAY);

      resetDetectorState(-40);
      if (gMic) {
        gMic->setTimeout(20);
        for (int i = 0; i < 3; ++i) {
          gMic->readBytes(reinterpret_cast<char*>(pcm), sizeof(pcm));
        }
        gMic->setTimeout(30);
      }
      xEventGroupClearBits(gEventGroup, BIT_PAUSED | BIT_PAUSE_REQ);
      continue;
    }

    if (!gMic) {
      vTaskDelay(pdMS_TO_TICKS(20));
      continue;
    }

    gMic->setTimeout(30);
    size_t bytesRead = gMic->readBytes(reinterpret_cast<char*>(pcm), sizeof(pcm));
    size_t samplesRead = bytesRead / sizeof(int16_t);
    if (samplesRead == 0) {
      vTaskDelay(pdMS_TO_TICKS(2));
      continue;
    }

    size_t offset = 0;
    while (offset < samplesRead) {
      size_t consumed = 0;
      FrontendOutput out = FrontendProcessSamples(
          &gFrontendState, pcm + offset, samplesRead - offset, &consumed);
      if (consumed == 0) {
        break;
      }
      offset += consumed;

      if (out.size != kFeatureSize) {
        continue;
      }

      quantizeFeatures(out.values, features);
      int8_t* inputData = gInput->data.int8;
      std::memcpy(inputData + (static_cast<size_t>(gStrideStep) * kFeatureSize), features, kFeatureSize);
      ++gStrideStep;

      if (gStrideStep < gStride) {
        continue;
      }
      gStrideStep = 0;

      if (gInterpreter->Invoke() != kTfLiteOk) {
        Serial.println("[WAKE] Erro no Invoke() do TFLite Micro.");
        continue;
      }

      uint8_t prob = gOutput->data.uint8[0];
      gProbWindow[gWindowIdx] = prob;
      gWindowIdx = (gWindowIdx + 1) % ALO_WAKEWORD_WINDOW_SIZE;

      uint8_t cutoff = gWakeCutoff;
      if (prob < cutoff && gIgnoreWindows < 0) {
        ++gIgnoreWindows;
      }

      uint32_t sum = 0;
      uint8_t maxProb = 0;
      for (size_t i = 0; i < ALO_WAKEWORD_WINDOW_SIZE; ++i) {
        sum += gProbWindow[i];
        if (gProbWindow[i] > maxProb) {
          maxProb = gProbWindow[i];
        }
      }
      float avgF = static_cast<float>(sum) / (ALO_WAKEWORD_WINDOW_SIZE * 255.0f);
      float probF = static_cast<float>(prob) / 255.0f;
      float cutoffF = static_cast<float>(cutoff) / 255.0f;

      if (prob >= 100 && (millis() - gLastDebugMs) >= 250) {
        gLastDebugMs = millis();
        Serial.printf("[WAKE] %s score=%.2f avg=%.2f (cutoff=%.2f)\n",
                      ALO_WAKEWORD_NAME, probF, avgF, cutoffF);
      }

      if (gIgnoreWindows >= 0 &&
          sum > static_cast<uint32_t>(cutoff) * ALO_WAKEWORD_WINDOW_SIZE) {
        float maxF = static_cast<float>(maxProb) / 255.0f;
        Serial.printf("[WAKE] '%s' DETECTADA! avg=%.2f max=%.2f\n",
                      ALO_WAKEWORD_NAME, avgF, maxF);
        std::memset(gProbWindow, 0, sizeof(gProbWindow));
        gWindowIdx = 0;
        gIgnoreWindows = -50;
        if (gCallback) {
          gCallback();
        }
      }
    }
  }
}

bool registerStreamingOps() {
  if (gResolver.AddCallOnce() != kTfLiteOk) return false;
  if (gResolver.AddVarHandle() != kTfLiteOk) return false;
  if (gResolver.AddReadVariable() != kTfLiteOk) return false;
  if (gResolver.AddAssignVariable() != kTfLiteOk) return false;
  if (gResolver.AddConv2D() != kTfLiteOk) return false;
  if (gResolver.AddDepthwiseConv2D() != kTfLiteOk) return false;
  if (gResolver.AddFullyConnected() != kTfLiteOk) return false;
  if (gResolver.AddLogistic() != kTfLiteOk) return false;
  if (gResolver.AddQuantize() != kTfLiteOk) return false;
  if (gResolver.AddReshape() != kTfLiteOk) return false;
  if (gResolver.AddConcatenation() != kTfLiteOk) return false;
  if (gResolver.AddStridedSlice() != kTfLiteOk) return false;
  if (gResolver.AddSplitV() != kTfLiteOk) return false;
  return true;
}

}  // namespace

bool cibeleWakeWordBegin(I2SClass& mic, CibeleWakeCallback cb) {
  if (gWakeTask != nullptr) {
    return true;
  }

  gMic = &mic;
  gCallback = cb;

  // 1. Configure exact micro_frontend parameters matching pymicro-features / ESPHome
  FrontendFillConfigWithDefaults(&gFrontendConfig);
  gFrontendConfig.window.size_ms = 30;
  gFrontendConfig.window.step_size_ms = 10;
  gFrontendConfig.filterbank.num_channels = kFeatureSize;
  gFrontendConfig.filterbank.lower_band_limit = 125.0f;
  gFrontendConfig.filterbank.upper_band_limit = 7500.0f;
  gFrontendConfig.noise_reduction.smoothing_bits = 10;
  gFrontendConfig.noise_reduction.even_smoothing = 0.025f;
  gFrontendConfig.noise_reduction.odd_smoothing = 0.06f;
  gFrontendConfig.noise_reduction.min_signal_remaining = 0.05f;
  gFrontendConfig.pcan_gain_control.enable_pcan = true;
  gFrontendConfig.pcan_gain_control.strength = 0.95f;
  gFrontendConfig.pcan_gain_control.offset = 80.0f;
  gFrontendConfig.pcan_gain_control.gain_bits = 21;
  gFrontendConfig.log_scale.enable_log = true;
  gFrontendConfig.log_scale.scale_shift = 6;

  if (!FrontendPopulateState(&gFrontendConfig, &gFrontendState, ALO_VOICE_SAMPLE_RATE)) {
    Serial.println("[WAKE] Falha ao inicializar FrontendState (ESPMicroSpeechFeatures).");
    return false;
  }
  gFrontendReady = true;

  // 2. Load TFLite model flatbuffer
  gModel = tflite::GetModel(g_wakeword_model_data);
  if (!gModel || gModel->version() != TFLITE_SCHEMA_VERSION) {
    Serial.println("[WAKE] Schema TFLite invalido em wakeword_model.h.");
    return false;
  }

  if (!registerStreamingOps()) {
    Serial.println("[WAKE] Falha ao registrar operadores TFLite Micro.");
    return false;
  }

  // 3. Allocate aligned variable arena and tensor arena
  gVarArena = static_cast<uint8_t*>(
      heap_caps_aligned_alloc(16, ALO_WAKEWORD_VAR_ARENA, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
  if (!gVarArena) {
    gVarArena = static_cast<uint8_t*>(
        heap_caps_aligned_alloc(16, ALO_WAKEWORD_VAR_ARENA, MALLOC_CAP_8BIT));
  }
  if (!gVarArena) {
    Serial.println("[WAKE] Sem RAM para var_arena.");
    return false;
  }

  gTensorArena = static_cast<uint8_t*>(
      heap_caps_aligned_alloc(16, ALO_WAKEWORD_TENSOR_ARENA, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
  bool arenaInInternal = (gTensorArena != nullptr);
  if (!gTensorArena) {
    gTensorArena = static_cast<uint8_t*>(
        heap_caps_aligned_alloc(16, ALO_WAKEWORD_TENSOR_ARENA, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  }
  if (!gTensorArena) {
    Serial.println("[WAKE] Sem RAM/PSRAM para tensor_arena.");
    return false;
  }

  gVarAllocator = tflite::MicroAllocator::Create(gVarArena, ALO_WAKEWORD_VAR_ARENA);
  if (!gVarAllocator) {
    Serial.println("[WAKE] Falha em MicroAllocator::Create.");
    return false;
  }
  gResourceVars = tflite::MicroResourceVariables::Create(gVarAllocator, 20);
  if (!gResourceVars) {
    Serial.println("[WAKE] Falha em MicroResourceVariables::Create.");
    return false;
  }

  gInterpreter = new tflite::MicroInterpreter(
      gModel, gResolver, gTensorArena, ALO_WAKEWORD_TENSOR_ARENA, gResourceVars);
  if (!gInterpreter || gInterpreter->AllocateTensors() != kTfLiteOk) {
    Serial.println("[WAKE] Falha em AllocateTensors() para o modelo Cibele.");
    return false;
  }

  gInput = gInterpreter->input(0);
  gOutput = gInterpreter->output(0);
  if (!gInput || !gInput->dims || gInput->dims->size != 3 ||
      gInput->dims->data[0] != 1 || gInput->dims->data[2] != static_cast<int>(kFeatureSize) ||
      gInput->type != kTfLiteInt8) {
    Serial.println("[WAKE] Dimensoes/tipo de entrada inesperados no modelo.");
    return false;
  }
  if (!gOutput || !gOutput->dims || gOutput->dims->size != 2 ||
      gOutput->dims->data[0] != 1 || gOutput->dims->data[1] != 1 ||
      gOutput->type != kTfLiteUInt8) {
    Serial.println("[WAKE] Dimensoes/tipo de saida inesperados no modelo.");
    return false;
  }

  gStride = static_cast<uint8_t>(gInput->dims->data[1]);
  resetDetectorState(-60);

  Serial.printf("[WAKE] Modelo '%s' carregado (%u B) | arena=%u/%u B (%s) | stride=%u | cutoff=%u (%.2f)\n",
                ALO_WAKEWORD_NAME,
                g_wakeword_model_len,
                static_cast<unsigned>(gInterpreter->arena_used_bytes()),
                static_cast<unsigned>(ALO_WAKEWORD_TENSOR_ARENA),
                arenaInInternal ? "DRAM" : "PSRAM",
                static_cast<unsigned>(gStride),
                static_cast<unsigned>(ALO_WAKEWORD_CUTOFF_U8),
                static_cast<float>(ALO_WAKEWORD_CUTOFF_U8) / 255.0f);

  gEventGroup = xEventGroupCreate();
  if (!gEventGroup) {
    Serial.println("[WAKE] Falha ao criar EventGroup.");
    return false;
  }

  BaseType_t ok = xTaskCreatePinnedToCore(
      wakeWordTask,
      "cibele_wake",
      6144,
      nullptr,
      2,
      &gWakeTask,
      0);
  if (ok != pdPASS) {
    Serial.println("[WAKE] Falha ao criar task cibele_wake.");
    return false;
  }

  return true;
}

void cibeleWakeWordPause() {
  if (!gEventGroup || !gWakeTask) return;
  xEventGroupClearBits(gEventGroup, BIT_RESUME_REQ);
  xEventGroupSetBits(gEventGroup, BIT_PAUSE_REQ);
  EventBits_t bits = xEventGroupWaitBits(
      gEventGroup, BIT_PAUSED, pdFALSE, pdTRUE, pdMS_TO_TICKS(300));
  if (!(bits & BIT_PAUSED)) {
    Serial.println("[WAKE] Aviso: timeout aguardando pausa da task de wake word.");
  }
}

void cibeleWakeWordResume() {
  if (!gEventGroup || !gWakeTask) return;
  xEventGroupClearBits(gEventGroup, BIT_PAUSE_REQ);
  xEventGroupSetBits(gEventGroup, BIT_RESUME_REQ);
}

void cibeleWakeWordSetCutoff(uint8_t cutoff) {
  if (cutoff < 128) cutoff = 128;
  if (cutoff > 250) cutoff = 250;
  gWakeCutoff = cutoff;
  Serial.printf("[WAKE] Cutoff atualizado remotamente para %u (%.2f)\n",
                static_cast<unsigned>(cutoff),
                static_cast<float>(cutoff) / 255.0f);
}

#endif  // ALO_HAS_VOICE
