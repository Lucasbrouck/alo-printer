const state = {
  tenants: [],
  activeToken: "",
  agents: [],
  pollTimer: null,
};

const els = {
  tenantSelect: document.getElementById("tenantSelect"),
  toast: document.getElementById("toast"),
  pairForm: document.getElementById("pairForm"),
  userCode: document.getElementById("userCode"),
  agentLabel: document.getElementById("agentLabel"),
  printForm: document.getElementById("printForm"),
  printAgent: document.getElementById("printAgent"),
  printPrinter: document.getElementById("printPrinter"),
  sizePreset: document.getElementById("sizePreset"),
  copies: document.getElementById("copies"),
  scaleMode: document.getElementById("scaleMode"),
  printFormat: document.getElementById("printFormat"),
  tsplDensity: document.getElementById("tsplDensity"),
  tsplSpeed: document.getElementById("tsplSpeed"),
  tsplGapMm: document.getElementById("tsplGapMm"),
  tsplTear: document.getElementById("tsplTear"),
  tsplMode: document.getElementById("tsplMode"),
  labelTitle: document.getElementById("labelTitle"),
  labelSubtitle: document.getElementById("labelSubtitle"),
  labelSku: document.getElementById("labelSku"),
  labelBatch: document.getElementById("labelBatch"),
  labelExpiry: document.getElementById("labelExpiry"),
  calibrationBtn: document.getElementById("calibrationBtn"),
  calibrateGapBtn: document.getElementById("calibrateGapBtn"),
  previewPdfBtn: document.getElementById("previewPdfBtn"),
  releaseVersionPill: document.getElementById("releaseVersionPill"),
  detectedOsText: document.getElementById("detectedOsText"),
  primaryDownloadBtn: document.getElementById("primaryDownloadBtn"),
  primaryDownloadMeta: document.getElementById("primaryDownloadMeta"),
  mobileNotice: document.getElementById("mobileNotice"),
  otherPlatformsGrid: document.getElementById("otherPlatformsGrid"),
  agentCount: document.getElementById("agentCount"),
  agentsContainer: document.getElementById("agentsContainer"),
  jobsBody: document.getElementById("jobsBody"),
  auditList: document.getElementById("auditList"),
  otaUploadForm: document.getElementById("otaUploadForm"),
  otaTarget: document.getElementById("otaTarget"),
  otaVersion: document.getElementById("otaVersion"),
  otaChannel: document.getElementById("otaChannel"),
  otaFile: document.getElementById("otaFile"),
  otaRollout: document.getElementById("otaRollout"),
  esp32FirmwareList: document.getElementById("esp32FirmwareList"),
};

let toastTimer = null;
function showToast(message, type = "info") {
  els.toast.textContent = message;
  els.toast.className = `toast ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.classList.add("hidden");
  }, 4200);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function apiFetch(path, options = {}) {
  const headers = {
    "Content-Type": "application/json",
    ...(options.headers || {}),
  };
  if (state.activeToken) {
    headers["X-Demo-Tenant-Token"] = state.activeToken;
  }
  const res = await fetch(path, { ...options, headers });
  return res;
}

function readTsplOptions() {
  return {
    gapMm: els.tsplGapMm ? Number(els.tsplGapMm.value) : 3,
    density: els.tsplDensity ? Number(els.tsplDensity.value) : 6,
    speed: els.tsplSpeed ? Number(els.tsplSpeed.value) : 4,
    tear: els.tsplTear ? els.tsplTear.value === "on" : true,
    tsplMode: els.tsplMode ? els.tsplMode.value : "bitmap",
  };
}

function readLabelPayload() {
  const [w, h] = els.sizePreset.value.split("x").map(Number);
  return {
    title: els.labelTitle.value.trim(),
    subtitle: els.labelSubtitle.value.trim() || undefined,
    sku: els.labelSku.value.trim() || undefined,
    batch: els.labelBatch.value.trim() || undefined,
    expiry: els.labelExpiry.value.trim() || undefined,
    widthMm: w,
    heightMm: h,
  };
}

function syncPrintSelectors(agents) {
  const prevAgent = els.printAgent.value;
  const activeAgents = agents.filter((a) => !a.revokedAt);

  if (activeAgents.length === 0) {
    els.printAgent.innerHTML = `<option value="">Nenhum agente ativo</option>`;
    els.printPrinter.innerHTML = `<option value="">Use o fallback PDF</option>`;
    return;
  }

  els.printAgent.innerHTML = activeAgents
    .map(
      (a) =>
        `<option value="${escapeHtml(a.agentId)}">${escapeHtml(a.label)} (${a.online ? "Online" : "Offline"})</option>`
    )
    .join("");

  if (activeAgents.some((a) => a.agentId === prevAgent)) {
    els.printAgent.value = prevAgent;
  }
  syncPrinterDropdown();
}

function syncPrinterDropdown() {
  const prevPrinter = els.printPrinter.value;
  const agent = state.agents.find((a) => a.agentId === els.printAgent.value);
  if (!agent || !agent.printers || agent.printers.length === 0) {
    els.printPrinter.innerHTML = `<option value="">Sem impressoras reportadas</option>`;
    return;
  }

  els.printPrinter.innerHTML = agent.printers
    .map((p) => {
      const isDefault = agent.defaultLabelPrinter && p.name === agent.defaultLabelPrinter;
      return `<option value="${escapeHtml(p.name)}">${isDefault ? "★ " : ""}${escapeHtml(p.name)}${isDefault ? " (Etiquetas padrão)" : ""}</option>`;
    })
    .join("");

  if (agent.printers.some((p) => p.name === prevPrinter)) {
    els.printPrinter.value = prevPrinter;
  } else if (
    agent.defaultLabelPrinter &&
    agent.printers.some((p) => p.name === agent.defaultLabelPrinter)
  ) {
    els.printPrinter.value = agent.defaultLabelPrinter;
  }
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function detectClientOsAndArch() {
  let os = "";
  let arch = "";
  const ua = navigator.userAgent || "";

  if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
    try {
      const hints = await navigator.userAgentData.getHighEntropyValues([
        "platform",
        "architecture",
        "bitness",
      ]);
      os = hints.platform || "";
      arch = hints.architecture || "";
    } catch {
      // Ignore permission/browser restriction
    }
  }

  if (!os) {
    if (/android/i.test(ua)) os = "android";
    else if (/iphone|ipad|ipod/i.test(ua)) os = "ios";
    else if (/win/i.test(ua)) os = "windows";
    else if (/mac/i.test(ua)) os = "macos";
    else if (/linux/i.test(ua)) os = "linux";
  }

  // Heuristic for Apple Silicon vs Intel on Safari/Firefox
  if (os.toLowerCase().includes("mac") && !arch) {
    try {
      const canvas = document.createElement("canvas");
      const gl = canvas.getContext("webgl");
      const debugInfo = gl && gl.getExtension("WEBGL_debug_renderer_info");
      if (debugInfo) {
        const renderer = String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) || "");
        if (/apple/i.test(renderer) && !/intel/i.test(renderer)) {
          arch = "arm64";
        } else if (/intel/i.test(renderer)) {
          arch = "x64";
        }
      }
    } catch {
      // Ignore WebGL unavailability
    }
  }

  return { os, arch };
}

async function loadLatestRelease() {
  try {
    const { os, arch } = await detectClientOsAndArch();
    const params = new URLSearchParams();
    if (os) params.set("os", os);
    if (arch) params.set("arch", arch);

    const res = await fetch(`/api/releases/latest?${params.toString()}`);
    if (!res.ok) return;
    const data = await res.json();

    if (data.status === "building") {
      els.releaseVersionPill.textContent = "Compilando no GitHub Actions...";
      els.detectedOsText.textContent = data.notes || "Compilando instaladores oficiais...";
      els.primaryDownloadBtn.href = data.githubReleasesUrl || "https://github.com/Lucasbrouck/alo-printer/releases";
      els.primaryDownloadBtn.target = "_blank";
      els.primaryDownloadBtn.rel = "noopener noreferrer";
      els.primaryDownloadBtn.textContent = "Acompanhar build no GitHub";
      els.primaryDownloadMeta.textContent = "A página atualiza automaticamente a cada 15s quando o instalador estiver pronto.";
      els.otherPlatformsGrid.innerHTML = `<p class="empty">Instaladores reais para Windows, macOS e Linux serão exibidos aqui assim que a release for publicada.</p>`;
      setTimeout(loadLatestRelease, 15000);
      return;
    }

    els.primaryDownloadBtn.removeAttribute("target");
    els.primaryDownloadBtn.removeAttribute("rel");
    els.releaseVersionPill.textContent = `v${data.version} · ${data.source === "github" ? "GitHub Release" : "Demo assinada"}`;
    const rec = data.recommended;
    if (rec) {
      els.detectedOsText.textContent = `${rec.detectedOsLabel} — ${rec.reason}`;
      if (rec.isMobile) {
        els.mobileNotice.classList.remove("hidden");
      } else {
        els.mobileNotice.classList.add("hidden");
      }
      if (rec.artifact) {
        els.primaryDownloadBtn.href = rec.downloadUrl;
        els.primaryDownloadBtn.textContent = `Baixar para ${rec.artifact.label} — v${data.version}`;
        els.primaryDownloadMeta.textContent = `${rec.artifact.filename} · ${formatBytes(rec.artifact.size)} · Ed25519 verificado`;
      }
    }

    const artifacts = data.artifacts || [];
    els.otherPlatformsGrid.innerHTML = artifacts
      .map(
        (art) => `
          <div class="platform-item">
            <strong>${escapeHtml(art.label)}</strong>
            <span class="audit-meta">${escapeHtml(art.filename)} · ${formatBytes(art.size)}</span>
            <div class="platform-actions">
              <a class="btn ghost mini" href="${escapeHtml(art.downloadUrl)}">Baixar (.${escapeHtml(art.installerType)})</a>
              <button type="button" class="btn ghost mini" data-copy-sha="${escapeHtml(art.sha256)}">Copiar SHA-256</button>
            </div>
          </div>
        `
      )
      .join("");

    for (const btn of els.otherPlatformsGrid.querySelectorAll("[data-copy-sha]")) {
      btn.addEventListener("click", async () => {
        const sha = btn.getAttribute("data-copy-sha");
        try {
          await navigator.clipboard.writeText(sha);
          showToast("SHA-256 copiado para a área de transferência.", "success");
        } catch {
          showToast(`SHA-256: ${sha.slice(0, 16)}…`, "info");
        }
      });
    }
  } catch {
    els.releaseVersionPill.textContent = "release indisponível";
  }
}

function renderUpdateBadge(updateStatus) {
  if (!updateStatus) return "";
  if (updateStatus.state === "staged_for_restart") {
    return `<span class="badge staged_for_restart">v${escapeHtml(updateStatus.stagedVersion)} pronta — aplica ao reiniciar</span>`;
  }
  if (updateStatus.state === "checking") {
    return `<span class="badge checking">Verificando atualização...</span>`;
  }
  if (updateStatus.state === "error") {
    return `<span class="badge error" title="${escapeHtml(updateStatus.error || "")}">Erro no update</span>`;
  }
  return `<span class="badge up_to_date">Atualizado</span>`;
}

function defaultDeviceConfig(cfg) {
  return {
    printFormat: cfg?.printFormat || "tspl",
    escposMode: cfg?.escposMode || "gap",
    labelWidthMm: cfg?.labelWidthMm ?? 60,
    labelHeightMm: cfg?.labelHeightMm ?? 40,
    gapMm: cfg?.gapMm ?? 3,
    density: cfg?.density ?? 6,
    speed: cfg?.speed ?? 4,
    tear: cfg?.tear ?? true,
    tsplMode: cfg?.tsplMode || "bitmap",
    defaultExpiryDays: cfg?.defaultExpiryDays ?? 5,
    voiceEnabled: cfg?.voiceEnabled ?? true,
    wakeWordCutoff: cfg?.wakeWordCutoff ?? 0.85,
    speakerGain: cfg?.speakerGain ?? 1.0,
    voiceIdleTimeoutSec: cfg?.voiceIdleTimeoutSec ?? 15,
    otaAutoUpdate: cfg?.otaAutoUpdate ?? true,
    otaChannel: cfg?.otaChannel || "stable",
  };
}

function renderEsp32Firmwares(firmwares) {
  if (!els.esp32FirmwareList) return;
  if (!firmwares || firmwares.length === 0) {
    els.esp32FirmwareList.innerHTML = `<p class="empty">Nenhum firmware ESP32 publicado ainda.</p>`;
    return;
  }
  els.esp32FirmwareList.innerHTML = firmwares
    .map(
      (f) => `
      <div class="audit-item">
        <div>
          <strong>${escapeHtml(f.target)}</strong> · <code>v${escapeHtml(f.version)}</code> · <span class="badge online">${escapeHtml(f.channel)}</span>
          <div class="audit-meta">${formatBytes(f.size)} · SHA-256: <code>${escapeHtml(f.sha256.slice(0, 12))}...</code>${f.notes ? ` · ${escapeHtml(f.notes)}` : ""}</div>
        </div>
        <span class="audit-meta">${new Date(f.uploadedAt).toLocaleString("pt-BR")}</span>
      </div>`
    )
    .join("");
}

function renderAgents(agents) {
  if (state.openConfigAgentId) return;
  els.agentCount.textContent = `${agents.length} dispositivo${agents.length === 1 ? "" : "s"}`;

  if (agents.length === 0) {
    els.agentsContainer.innerHTML = `<p class="empty">Nenhum computador pareado neste tenant ainda.</p>`;
    return;
  }

  els.agentsContainer.innerHTML = agents
    .map((a) => {
      const badgeClass = a.revokedAt ? "revoked" : a.online ? "online" : "offline";
      const badgeText = a.revokedAt ? "Revogado" : a.online ? "Online" : "Offline";
      const printers = (a.printers || [])
        .map((p) => {
          const isDefault = a.defaultLabelPrinter && p.name === a.defaultLabelPrinter;
          return `<span class="printer-tag"${isDefault ? ' style="border-color:rgba(34,197,94,0.6);color:#86efac"' : ""}>${isDefault ? "★ " : ""}${escapeHtml(p.name)}</span>`;
        })
        .join("");

      return `
        <div class="agent-card">
          <div class="agent-top">
            <strong>${escapeHtml(a.label)}</strong>
            <span class="badge ${badgeClass}">${badgeText}</span>
          </div>
          <div class="muted" style="margin:0;font-size:0.76rem">
            ${escapeHtml(a.hostname)} · ${escapeHtml(a.platform)} · v${escapeHtml(a.version)}${a.fwTarget ? ` · ${escapeHtml(a.fwTarget)}` : ""}${a.supportedFormats ? ` · ${escapeHtml(a.supportedFormats.join("/").toUpperCase())}` : ""}${a.claimCode ? ` · Código: <code>${escapeHtml(a.claimCode)}</code>` : ""}
          </div>
          <div>${renderUpdateBadge(a.updateStatus)}</div>
          <div class="printer-tags">${printers || `<span class="empty">Aguardando lista...</span>`}</div>
          ${
            a.revokedAt
              ? `<div class="audit-meta">Motivo: ${escapeHtml(a.revokeReason || "revoked")}</div>`
              : `<div class="agent-actions">
                  <button class="btn ghost mini" data-config-id="${escapeHtml(a.agentId)}">Configurar</button>
                  <button class="btn ghost mini" data-check-update-id="${escapeHtml(a.agentId)}">Checar Atualização</button>
                  <button class="btn ghost mini" data-restart-id="${escapeHtml(a.agentId)}">Reiniciar Agente</button>
                  <button class="btn danger" data-revoke-id="${escapeHtml(a.agentId)}">Desvincular (Liberar)</button>
                </div>
                <div class="hidden" data-config-panel="${escapeHtml(a.agentId)}" style="margin-top:10px;padding:10px;border:1px solid rgba(255,255,255,0.12);border-radius:8px"></div>`
          }
        </div>
      `;
    })
    .join("");

  for (const btn of els.agentsContainer.querySelectorAll("[data-config-id]")) {
    btn.addEventListener("click", () => {
      const agentId = btn.getAttribute("data-config-id");
      const panel = els.agentsContainer.querySelector(`[data-config-panel="${agentId}"]`);
      if (!panel) return;
      if (!panel.classList.contains("hidden")) {
        panel.classList.add("hidden");
        state.openConfigAgentId = null;
        return;
      }
      const agent = state.agents.find((x) => x.agentId === agentId);
      const dc = defaultDeviceConfig(agent?.deviceConfig);
      state.openConfigAgentId = agentId;
      panel.classList.remove("hidden");
      panel.innerHTML = `
        <form class="stack" data-config-form="${escapeHtml(agentId)}">
          <div class="row">
            <div class="field">
              <label>Formato</label>
              <select name="printFormat">
                <option value="tspl"${dc.printFormat === "tspl" ? " selected" : ""}>TSPL (Etiqueta)</option>
                <option value="escpos"${dc.printFormat === "escpos" ? " selected" : ""}>ESC/POS</option>
              </select>
            </div>
            <div class="field small"><label>Larg. (mm)</label><input name="labelWidthMm" type="number" min="20" max="210" value="${dc.labelWidthMm}" /></div>
            <div class="field small"><label>Alt. (mm)</label><input name="labelHeightMm" type="number" min="15" max="297" value="${dc.labelHeightMm}" /></div>
            <div class="field small"><label>Gap (mm)</label><input name="gapMm" type="number" step="0.5" min="0" max="20" value="${dc.gapMm}" /></div>
            <div class="field small"><label>Calor (1-15)</label><input name="density" type="number" min="1" max="15" value="${dc.density}" /></div>
            <div class="field small"><label>Veloc. (1-8)</label><input name="speed" type="number" min="1" max="8" value="${dc.speed}" /></div>
          </div>
          <div class="row">
            <div class="field small"><label>Val. padrão (d)</label><input name="defaultExpiryDays" type="number" min="1" max="365" value="${dc.defaultExpiryDays}" /></div>
            <div class="field small"><label>Timeout Cibele (s)</label><input name="voiceIdleTimeoutSec" type="number" min="5" max="120" value="${dc.voiceIdleTimeoutSec}" /></div>
            <div class="field small"><label>Sensib. Cibele</label><input name="wakeWordCutoff" type="number" step="0.01" min="0.5" max="0.98" value="${dc.wakeWordCutoff}" /></div>
            <div class="field small"><label>Volume (0.2-1.5)</label><input name="speakerGain" type="number" step="0.1" min="0.2" max="1.5" value="${dc.speakerGain}" /></div>
            <div class="field">
              <label>Canal OTA</label>
              <select name="otaChannel">
                <option value="stable"${dc.otaChannel === "stable" ? " selected" : ""}>stable</option>
                <option value="beta"${dc.otaChannel === "beta" ? " selected" : ""}>beta</option>
              </select>
            </div>
          </div>
          <div class="row" style="align-items:center;gap:14px">
            <label style="display:flex;align-items:center;gap:6px;font-size:0.8rem"><input name="tear" type="checkbox"${dc.tear ? " checked" : ""} /> Tear ON</label>
            <label style="display:flex;align-items:center;gap:6px;font-size:0.8rem"><input name="voiceEnabled" type="checkbox"${dc.voiceEnabled ? " checked" : ""} /> Voz Cibele ativa</label>
            <label style="display:flex;align-items:center;gap:6px;font-size:0.8rem"><input name="otaAutoUpdate" type="checkbox"${dc.otaAutoUpdate ? " checked" : ""} /> Auto-OTA</label>
            <button type="submit" class="btn primary mini">Salvar na Nuvem</button>
            <button type="button" class="btn ghost mini" data-config-cancel>Cancelar</button>
          </div>
        </form>
      `;
      panel.querySelector("[data-config-cancel]").addEventListener("click", () => {
        state.openConfigAgentId = null;
        renderAgents(state.agents);
      });
      panel.querySelector("form").addEventListener("submit", async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const payload = {
          printFormat: fd.get("printFormat"),
          labelWidthMm: Number(fd.get("labelWidthMm")),
          labelHeightMm: Number(fd.get("labelHeightMm")),
          gapMm: Number(fd.get("gapMm")),
          density: Number(fd.get("density")),
          speed: Number(fd.get("speed")),
          defaultExpiryDays: Number(fd.get("defaultExpiryDays")),
          voiceIdleTimeoutSec: Number(fd.get("voiceIdleTimeoutSec")),
          wakeWordCutoff: Number(fd.get("wakeWordCutoff")),
          speakerGain: Number(fd.get("speakerGain")),
          otaChannel: fd.get("otaChannel"),
          tear: fd.get("tear") === "on",
          voiceEnabled: fd.get("voiceEnabled") === "on",
          otaAutoUpdate: fd.get("otaAutoUpdate") === "on",
        };
        const res = await apiFetch(`/api/agents/${agentId}/config`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        const body = await res.json().catch(() => ({}));
        if (res.ok) {
          state.openConfigAgentId = null;
          showToast(
            body.online
              ? "Configuração salva e enviada ao vivo para o aparelho!"
              : "Configuração salva na nuvem (será aplicada ao reconectar).",
            "success"
          );
          await refreshDashboard();
        } else {
          showToast(body.error || "Erro ao salvar configuração.", "error");
        }
      });
    });
  }

  for (const btn of els.agentsContainer.querySelectorAll("[data-check-update-id]")) {
    btn.addEventListener("click", async () => {
      const agentId = btn.getAttribute("data-check-update-id");
      const res = await apiFetch(`/api/agents/${agentId}/check-update`, { method: "POST" });
      if (res.ok) {
        showToast("Solicitação de checagem de atualização enviada ao agente.", "success");
        await refreshDashboard();
      } else {
        const err = await res.json().catch(() => ({}));
        showToast(err.error || "Erro ao checar atualização.", "error");
      }
    });
  }

  for (const btn of els.agentsContainer.querySelectorAll("[data-restart-id]")) {
    btn.addEventListener("click", async () => {
      const agentId = btn.getAttribute("data-restart-id");
      const res = await apiFetch(`/api/agents/${agentId}/restart`, {
        method: "POST",
        body: JSON.stringify({ reason: "admin_support_restart" }),
      });
      if (res.ok) {
        showToast("Comando de reinício gracioso enviado ao agente.", "success");
        await refreshDashboard();
      } else {
        const err = await res.json().catch(() => ({}));
        showToast(err.error || "Erro ao reiniciar agente.", "error");
      }
    });
  }

  for (const btn of els.agentsContainer.querySelectorAll("[data-revoke-id]")) {
    btn.addEventListener("click", async () => {
      const agentId = btn.getAttribute("data-revoke-id");
      const res = await apiFetch(`/api/agents/${agentId}/revoke`, {
        method: "POST",
        body: JSON.stringify({ reason: "revoked_via_console" }),
      });
      if (res.ok) {
        showToast("Dispositivo revogado imediatamente.", "success");
        await refreshDashboard();
      } else {
        const err = await res.json().catch(() => ({}));
        showToast(err.error || "Erro ao revogar.", "error");
      }
    });
  }
}

function renderJobs(jobs) {
  if (jobs.length === 0) {
    els.jobsBody.innerHTML = `<tr><td colspan="4" class="empty">Nenhuma impressão enviada ainda.</td></tr>`;
    return;
  }

  els.jobsBody.innerHTML = jobs
    .map(
      (j) => `
      <tr>
        <td><code>#${escapeHtml(j.jobId.slice(0, 8))}</code><br><span class="audit-meta">${j.copies}x · ${j.widthMm}×${j.heightMm}mm</span></td>
        <td><strong>${escapeHtml(j.title)}</strong><br><span class="audit-meta">${escapeHtml(j.printerName)}</span></td>
        <td><code>${escapeHtml(j.sha256.slice(0, 10))}…</code></td>
        <td>
          <span class="badge ${escapeHtml(j.status)}">${escapeHtml(j.status)}</span>
          ${j.error ? `<div class="audit-meta" style="color:#fca5a5">${escapeHtml(j.error)}</div>` : ""}
        </td>
      </tr>
    `
    )
    .join("");
}

function renderAudit(logs) {
  if (logs.length === 0) {
    els.auditList.innerHTML = `<p class="empty">Sem eventos registrados.</p>`;
    return;
  }

  els.auditList.innerHTML = logs
    .map((l) => {
      const isSec = l.action.startsWith("SECURITY_") || l.action === "AGENT_REVOKED";
      const time = new Date(l.ts).toLocaleTimeString("pt-BR");
      const metaStr = l.meta
        ? Object.entries(l.meta)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => `${k}=${v}`)
            .join(" · ")
        : "";
      return `
        <div class="audit-item ${isSec ? "security" : ""}">
          <strong>${escapeHtml(l.action)}</strong> <span class="audit-meta">(${time})</span>
          <div class="audit-meta">${escapeHtml(l.actor)}${metaStr ? " · " + escapeHtml(metaStr) : ""}</div>
        </div>
      `;
    })
    .join("");
}

async function refreshDashboard() {
  if (!state.activeToken) return;
  try {
    const [agentsRes, jobsRes, logsRes, fwRes] = await Promise.all([
      apiFetch("/api/agents"),
      apiFetch("/api/print-jobs"),
      apiFetch("/api/audit-logs"),
      apiFetch("/api/firmware/esp32/list"),
    ]);
    if (fwRes.ok) {
      const fwData = await fwRes.json();
      renderEsp32Firmwares(fwData.firmwares || []);
    }
    if (agentsRes.ok) {
      const data = await agentsRes.json();
      state.agents = data.agents || [];
      renderAgents(state.agents);
      syncPrintSelectors(state.agents);
    }
    if (jobsRes.ok) {
      const data = await jobsRes.json();
      renderJobs(data.jobs || []);
    }
    if (logsRes.ok) {
      const data = await logsRes.json();
      renderAudit(data.logs || []);
    }
  } catch {
    // Transient network error during polling
  }
}

async function init() {
  const res = await fetch("/api/demo/tenants");
  const data = await res.json();
  state.tenants = data.tenants || [];

  els.tenantSelect.innerHTML = state.tenants
    .map((t) => `<option value="${escapeHtml(t.demoToken)}">${escapeHtml(t.name)}</option>`)
    .join("");

  state.activeToken = state.tenants[0]?.demoToken || "";

  els.tenantSelect.addEventListener("change", () => {
    state.activeToken = els.tenantSelect.value;
    showToast(`Tenant alternado para ${els.tenantSelect.selectedOptions[0].textContent}`);
    refreshDashboard();
  });

  els.printAgent.addEventListener("change", syncPrinterDropdown);

  els.pairForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const res = await apiFetch("/api/agents/pair/approve", {
      method: "POST",
      body: JSON.stringify({
        userCode: els.userCode.value.trim(),
        label: els.agentLabel.value.trim(),
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok) {
      showToast(`Pareamento aprovado: ${body.label} (${body.hostname})`, "success");
      els.userCode.value = "";
      els.agentLabel.value = "";
      await refreshDashboard();
    } else {
      showToast(body.error || "Não foi possível aprovar o código.", "error");
    }
  });

  els.printForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!els.printAgent.value || !els.printPrinter.value) {
      showToast("Selecione um agente e uma impressora válidos (ou use Baixar PDF).", "error");
      return;
    }

    const formatSelection = els.printFormat ? els.printFormat.value : "";
    const formatFields =
      formatSelection === "escpos-gap"
        ? { format: "escpos", escposMode: "gap" }
        : formatSelection === "escpos-continuous"
          ? { format: "escpos", escposMode: "continuous" }
          : formatSelection === "tspl" || formatSelection === "pdf"
            ? { format: formatSelection }
            : {};

    const res = await apiFetch("/api/print-jobs", {
      method: "POST",
      body: JSON.stringify({
        agentId: els.printAgent.value,
        printerName: els.printPrinter.value,
        copies: Number(els.copies.value || 1),
        scaleMode: els.scaleMode.value,
        ...formatFields,
        ...readTsplOptions(),
        label: readLabelPayload(),
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok) {
      showToast(
        body.agentOnline
          ? `Job #${body.job.jobId.slice(0, 8)} enviado para ${body.job.printerName}!`
          : "Job enfileirado (agente offline).",
        body.agentOnline ? "success" : "info"
      );
      await refreshDashboard();
    } else {
      showToast(body.error || "Falha ao criar job de impressão.", "error");
    }
  });

  els.calibrationBtn.addEventListener("click", async () => {
    if (!els.printAgent.value || !els.printPrinter.value) {
      showToast("Selecione um agente e uma impressora para imprimir o teste.", "error");
      return;
    }
    const [w, h] = els.sizePreset.value.split("x").map(Number);
    const formatSelection = els.printFormat ? els.printFormat.value : "";
    const formatFields =
      formatSelection === "escpos-gap"
        ? { format: "escpos", escposMode: "gap" }
        : formatSelection === "escpos-continuous"
          ? { format: "escpos", escposMode: "continuous" }
          : formatSelection === "tspl" || formatSelection === "pdf"
            ? { format: formatSelection }
            : {};
    const res = await apiFetch("/api/print-jobs", {
      method: "POST",
      body: JSON.stringify({
        agentId: els.printAgent.value,
        printerName: els.printPrinter.value,
        copies: 1,
        scaleMode: "noscale",
        ...formatFields,
        ...readTsplOptions(),
        label: {
          title: `TESTE ALINHAMENTO ${w}x${h}mm`,
          subtitle: "Confira se as bordas cabem na etiqueta",
          sku: `CAL-${w}X${h}`,
          batch: "CALIBRACAO",
          widthMm: w,
          heightMm: h,
        },
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok) {
      showToast(`Etiqueta de alinhamento enviada (#${body.job.jobId.slice(0, 8)}).`, "success");
      await refreshDashboard();
    } else {
      showToast(body.error || "Falha ao enviar etiqueta de teste.", "error");
    }
  });

  if (els.calibrateGapBtn) {
    els.calibrateGapBtn.addEventListener("click", async () => {
      if (!els.printAgent.value) {
        showToast("Selecione um agente conectado para calibrar o gap.", "error");
        return;
      }
      const [w, h] = els.sizePreset.value.split("x").map(Number);
      const { gapMm } = readTsplOptions();
      const res = await apiFetch(`/api/agents/${els.printAgent.value}/calibrate-gap`, {
        method: "POST",
        body: JSON.stringify({ widthMm: w, heightMm: h, gapMm }),
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        showToast(`Comando GAPDETECT enviado (#${body.job.jobId.slice(0, 8)}).`, "success");
        await refreshDashboard();
      } else {
        showToast(body.error || "Falha ao enviar calibração de gap.", "error");
      }
    });
  }

  els.previewPdfBtn.addEventListener("click", async () => {
    const res = await apiFetch("/api/print-jobs/preview-pdf", {
      method: "POST",
      body: JSON.stringify({ label: readLabelPayload() }),
    });
    if (!res.ok) {
      showToast("Erro ao gerar PDF fallback.", "error");
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "etiqueta-alo-printer.pdf";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    showToast("PDF gerado no tamanho exato (fallback).", "success");
  });

  if (els.otaUploadForm) {
    els.otaUploadForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const file = els.otaFile?.files?.[0];
      if (!file) {
        showToast("Selecione um arquivo firmware.bin.", "error");
        return;
      }
      const qs = new URLSearchParams({
        target: els.otaTarget.value,
        version: els.otaVersion.value.trim(),
        channel: els.otaChannel.value,
        rollout: els.otaRollout.checked ? "true" : "false",
      });
      const res = await fetch(`/api/firmware/esp32/upload?${qs.toString()}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Demo-Tenant-Token": state.activeToken,
        },
        body: file,
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        showToast(
          `Firmware v${body.firmware.version} publicado! (${body.notifiedAgents} placa(s) notificada(s))`,
          "success"
        );
        els.otaUploadForm.reset();
        await refreshDashboard();
      } else {
        showToast(body.error || "Erro ao publicar firmware OTA.", "error");
      }
    });
  }

  await Promise.all([loadLatestRelease(), refreshDashboard()]);
  state.pollTimer = setInterval(refreshDashboard, 2000);
}

init();
