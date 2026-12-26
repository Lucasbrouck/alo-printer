#pragma once

#include <Arduino.h>
#include "config.h"

#if ALO_HAS_VOICE
#include <ESP_I2S.h>

typedef void (*CibeleWakeCallback)();

bool cibeleWakeWordBegin(I2SClass& mic, CibeleWakeCallback cb);
void cibeleWakeWordPause();
void cibeleWakeWordResume();
void cibeleWakeWordSetCutoff(uint8_t cutoff);
#endif
