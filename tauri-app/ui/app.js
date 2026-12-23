const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const els = {
  hostText: document.getElementById("hostText"),
  versionPill: document.getElementById("versionPill"),
  connectingView: document.getElementById("connectingView"),
  pairingView: document.getElementById("pairingView"),
  connectedView: document.getElementById("connectedView"),
  errorView: document.getElementById("errorView"),
  pairCode: document.getElementById("pairCode"),
  pairTimer: document.getElementById("pairTimer"),
  copyCodeBtn: document.getElementById("copyCodeBtn"),
  openSitePairBtn: document.getElementById("openSitePairBtn"),
  statusBanner: document.getElementById("statusBanner"),
  statusEmoji: document.getElementById("statusEmoji"),
  statusTitle: document.getElementById("statusTitle"),
  statusDesc: document.getElementById("statusDesc"),
  minimizeTrayBtn: document.getElementById("minimizeTrayBtn"),
  updateReadyCard: document.getElementById("updateReadyCard"),
  updateReadyTitle: document.getElementById("updateReadyTitle"),
  restartNowBtn: document.getElementById("restartNowBtn"),
  labelPrinterSelect: document.getElementById("labelPrinterSelect"),
  printerSavedPill: document.getElementById("printerSavedPill"),
  testPrintMsg: document.getElementById("testPrintMsg"),
  printTestBtn: document.getElementById("printTestBtn"),
  refreshPrintersBtn: document.getElementById("refreshPrintersBtn"),
  autoStartToggle: document.getElementById("autoStartToggle"),
  autoStartDesc: document.getElementById("autoStartDesc"),
  jobsList: document.getElementById("jobsList"),
  updateStatusText: document.getElementById("updateStatusText"),
  checkUpdateBtn: document.getElementById("checkUpdateBtn"),
  openSiteConnectedBtn: document.getElementById("openSiteConnectedBtn"),
  unpairBtn: document.getElementById("unpairBtn"),
  errorTitle: document.getElementById("errorTitle"),
  errorDesc: document.getElementById("errorDesc"),
  newCodeBtn: document.getElementById("newCodeBtn"),
  unpairModal: document.getElementById("unpairModal"),
  cancelUnpairBtn: document.getElementById("cancelUnpairBtn"),
  confirmUnpairBtn: document.getElementById("confirmUnpairBtn"),
};

let currentPairExpiresAt = null;
let savedPillTimer = null;

function setVisible(targetView) {
  els.connectingView.classList.toggle("hidden", targetView !== "connecting");
  els.pairingView.classList.toggle("hidden", targetView !== "pairing");
  els.connectedView.classList.toggle("hidden", targetView !== "connected");
  els.errorView.classList.toggle("hidden", targetView !== "error");
}

function escapeText(value) {
  const div = document.createElement("div");
  div.textContent = String(value ?? "");
  return div.innerHTML;
}

function flashSavedPill() {
  els.printerSavedPill.classList.remove("hidden");
  clearTimeout(savedPillTimer);
  savedPillTimer = setTimeout(() => {
    els.printerSavedPill.classList.add("hidden");
  }, 2500);
}

function formatPairCountdown() {
  if (!currentPairExpiresAt) {
    els.pairTimer.textContent = "";
    return;
  }
  const remainingSec = Math.max(0, Math.floor((currentPairExpiresAt - Date.now()) / 1000));
  const min = Math.floor(remainingSec / 60);
  const sec = String(remainingSec % 60).padStart(2, "0");
  els.pairTimer.textContent =
    remainingSec > 0 ? `Expira em ${min}:${sec}` : "Código expirado";
}

function renderPrinterSelector(printers, selectedLabelPrinter) {
  if (!printers || printers.length === 0) {
    els.labelPrinterSelect.innerHTML = `<option value="">Nenhuma impressora encontrada</option>`;
    els.labelPrinterSelect.disabled = true;
    els.printTestBtn.disabled = true;
    return;
  }

  els.labelPrinterSelect.disabled = false;
  const options = [
    `<option value="">Selecione sua impressora de etiquetas...</option>`,
    ...printers.map(
      (p) =>
        `<option value="${escapeText(p.name)}"${p.name === selectedLabelPrinter ? " selected" : ""}>${escapeText(p.name)}</option>`
    ),
  ];

  if (
    selectedLabelPrinter &&
    !printers.some((p) => p.name === selectedLabelPrinter)
  ) {
    options.push(
      `<option value="${escapeText(selectedLabelPrinter)}" selected>${escapeText(selectedLabelPrinter)} (não detectada)</option>`
    );
  }

  els.labelPrinterSelect.innerHTML = options.join("");
  els.printTestBtn.disabled = !selectedLabelPrinter;
}

function statusChipForJob(status) {
  if (status === "printed") return `<span class="status-chip ok">Impressa</span>`;
  if (status === "failed") return `<span class="status-chip err">Falhou</span>`;
  if (status === "printing") return `<span class="status-chip busy">Imprimindo...</span>`;
  return `<span class="status-chip busy">Baixando...</span>`;
}

function renderJobs(jobs) {
  if (!jobs || jobs.length === 0) {
    els.jobsList.innerHTML = `<li class="empty">Nenhuma etiqueta impressa ainda nesta sessão.</li>`;
    return;
  }
  els.jobsList.innerHTML = jobs
    .map((j) => {
      const time = new Date(j.ts).toLocaleTimeString("pt-BR", {
        hour: "2-digit",
        minute: "2-digit",
      });
      return `
        <li class="item-row">
          <div class="item-main">
            <span class="item-name">${escapeText(j.printerName)}</span>
            <span class="item-sub">${j.copies} ${j.copies === 1 ? "cópia" : "cópias"} · ${time}${j.error ? " · " + escapeText(j.error) : ""}</span>
          </div>
          ${statusChipForJob(j.status)}
        </li>
      `;
    })
    .join("");
}

function renderUpdate(updateStatus, version) {
  if (!updateStatus) {
    els.updateReadyCard.classList.add("hidden");
    els.updateStatusText.textContent = `Versão ${version} em execução.`;
    return;
  }

  if (updateStatus.state === "staged_for_restart") {
    els.updateReadyCard.classList.remove("hidden");
    els.updateReadyTitle.textContent = `Nova versão (${updateStatus.stagedVersion}) pronta!`;
    els.updateStatusText.textContent = "Atualização baixada com segurança. Aplica ao reiniciar.";
    return;
  }

  els.updateReadyCard.classList.add("hidden");
  if (updateStatus.state === "checking") {
    els.updateStatusText.textContent = "Verificando se há novidades...";
  } else if (updateStatus.state === "error") {
    els.updateStatusText.textContent = "Não foi possível verificar agora.";
  } else {
    els.updateStatusText.textContent = `Você está na versão mais recente (v${version}).`;
  }
}

function render(state) {
  els.hostText.textContent = state.hostname || "Este computador";
  els.versionPill.textContent = `v${state.version || "0.4.0"}`;
  currentPairExpiresAt = state.pairExpiresAt || null;

  if (state.phase === "connecting") {
    setVisible("connecting");
    return;
  }

  if (state.phase === "pairing") {
    els.pairCode.textContent = state.userCode || "--- ---";
    formatPairCountdown();
    setVisible("pairing");
    return;
  }

  if (state.phase === "connected" || state.phase === "reconnecting") {
    const isOnline = state.phase === "connected";
    els.statusBanner.classList.toggle("reconnecting", !isOnline);
    els.statusEmoji.textContent = isOnline ? "✅" : "⏳";
    els.statusTitle.textContent = isOnline
      ? "Tudo pronto para imprimir!"
      : "Reconectando automaticamente...";
    els.statusDesc.innerHTML = isOnline
      ? `Conectado como <strong>${escapeText(state.label || state.hostname)}</strong>.`
      : "Sem internet ou servidor temporariamente indisponível. Tentando voltar sozinho...";

    renderPrinterSelector(state.printers, state.selectedLabelPrinter);
    els.autoStartToggle.checked = Boolean(state.autoStartEnabled);
    els.autoStartDesc.textContent = state.autoStartEnabled
      ? `Ativado: abre silenciosamente perto do relógio ao ligar o ${state.autoStartPlatformLabel || "computador"}.`
      : `Desativado: você precisará abrir o Alô Printer manualmente ao ligar o ${state.autoStartPlatformLabel || "computador"}.`;

    renderJobs(state.recentJobs);
    renderUpdate(state.updateStatus, state.version);
    setVisible("connected");
    return;
  }

  els.errorTitle.textContent =
    state.phase === "revoked"
      ? "Computador desconectado"
      : "Ops! Não conseguimos conectar";
  els.errorDesc.textContent =
    state.errorMessage || "Gere um novo código para conectar este computador.";
  setVisible("error");
}

els.copyCodeBtn.addEventListener("click", async () => {
  const ok = await invoke("copy_code");
  if (ok) {
    els.copyCodeBtn.textContent = "Código copiado! ✓";
    setTimeout(() => {
      els.copyCodeBtn.textContent = "Copiar código";
    }, 2000);
  }
});

els.minimizeTrayBtn.addEventListener("click", () => invoke("minimize_to_tray"));
els.openSitePairBtn.addEventListener("click", () => invoke("open_dashboard"));
els.openSiteConnectedBtn.addEventListener("click", () => invoke("open_dashboard"));

els.labelPrinterSelect.addEventListener("change", async () => {
  const chosen = els.labelPrinterSelect.value || null;
  await invoke("set_label_printer", { printerName: chosen });
  flashSavedPill();
  els.testPrintMsg.textContent = chosen
    ? `Impressora padrão definida: ${chosen}. Clique em "Imprimir etiqueta de teste" para confirmar.`
    : "Selecione a impressora onde suas etiquetas saem.";
});

els.printTestBtn.addEventListener("click", async () => {
  els.printTestBtn.disabled = true;
  els.printTestBtn.textContent = "Imprimindo...";
  const res = await invoke("print_test_label");
  if (res.ok) {
    els.testPrintMsg.textContent = "✅ Etiqueta de teste enviada! Confira se saiu certinha.";
  } else {
    els.testPrintMsg.textContent = `⚠️ ${res.error || "Não foi possível imprimir o teste."}`;
  }
  els.printTestBtn.textContent = "Imprimir etiqueta de teste";
  els.printTestBtn.disabled = !els.labelPrinterSelect.value;
});

els.refreshPrintersBtn.addEventListener("click", async () => {
  els.refreshPrintersBtn.textContent = "Atualizando...";
  await invoke("refresh_printers");
  setTimeout(() => {
    els.refreshPrintersBtn.textContent = "Atualizar lista";
  }, 800);
});

els.autoStartToggle.addEventListener("change", async () => {
  await invoke("set_auto_start", { enabled: els.autoStartToggle.checked });
});

els.checkUpdateBtn.addEventListener("click", () => invoke("check_update"));
els.restartNowBtn.addEventListener("click", () => invoke("restart_now"));
els.newCodeBtn.addEventListener("click", () => invoke("request_new_code"));

els.unpairBtn.addEventListener("click", () => {
  els.unpairModal.classList.remove("hidden");
});
els.cancelUnpairBtn.addEventListener("click", () => {
  els.unpairModal.classList.add("hidden");
});
els.confirmUnpairBtn.addEventListener("click", async () => {
  els.unpairModal.classList.add("hidden");
  await invoke("unpair_device");
});

listen("alo:state", (event) => {
  render(event.payload);
});
invoke("get_state").then(render);
setInterval(formatPairCountdown, 1000);
