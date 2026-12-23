#pragma once

#include "storage.h"

void wifiPortalBegin(AgentConfig& cfg);
void wifiPortalLoop();
bool wifiPortalIsActive();
