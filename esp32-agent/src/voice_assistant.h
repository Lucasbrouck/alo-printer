#pragma once

#include "storage.h"
#include "display_ui.h"

void voiceAssistantBegin(AgentConfig& cfg, UiState& ui);
void voiceAssistantLoop();
void voiceAssistantTriggerManual();
bool voiceAssistantIsBusy();
void voiceAssistantApplyConfig(bool enabled, float wakeCutoff, float spkGain);
void voiceAssistantPauseForOta();
void voiceAssistantResumeAfterOta();
