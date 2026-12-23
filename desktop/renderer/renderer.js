const api = window.aloPrinter;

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
  stationLabel: document.getElementById("stationLabel"),
  updateReadyCard: document.getElementById("updateReadyCard"),
  updateReadyTitle: document.getElementById("updateReadyTitle"),
  restartNowBtn: document.getElementById("restartNowBtn"),
  printersList: document.getElementById("printersList"),
  refreshPrintersBtn: document.getElementById("refreshPrintersBtn"),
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

function renderPrinters(printers) {
  if (!printers || printers.length === 0) {
    els.printersList.innerHTML = `<li class="empty">Nenhuma impressora detectada neste computador ainda.</li>`;
    return;
  }
  els.printersList.innerHTML = printers
    .map(
      (p) => `
      <li class="item-row">
        <div class="item-main">
          <span class="item-name">🖨️ ${escapeText(p.name)}</span>
          <span class="item-sub">${escapeText(p.driver || "Impressora do sistema")}</span>
        </div>
        <span class="status-chip ok">Pronta</span>
      </li>
    `
    )
    .join("");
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
    els.updateStatusText.textContent = `Atualização baixada com segurança. Aplica ao reiniciar.`;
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
  els.versionPill.textContent = `v${state.version || "0.2.0"}`;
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
      ? `Conectado como <strong>${escapeText(state.label || state.hostname)}</strong>. Pode fechar esta janela — o app continua perto do relógio.`
      : `Sem internet ou servidor temporariamente indisponível. Tentando voltar sozinho...`;

    renderPrinters(state.printers);
    renderJobs(state.recentJobs);
    renderUpdate(state.updateStatus, state.version);
    setVisible("connected");
    return;
  }

  // revoked or error
  els.errorTitle.textContent =
    state.phase === "revoked"
      ? "Computador desconectado"
      : "Ops! Não conseguimos conectar";
  els.errorDesc.textContent =
    state.errorMessage || "Gere um novo código para conectar este computador.";
  setVisible("error");
}

els.copyCodeBtn.addEventListener("click", async () => {
  const ok = await api.copyPairingCode();
  if (ok) {
    els.copyCodeBtn.textContent = "Código copiado! ✓";
    setTimeout(() => {
      els.copyCodeBtn.textContent = "Copiar código";
    }, 2000);
  }
});

els.openSitePairBtn.addEventListener("click", () => api.openDashboard());
els.openSiteConnectedBtn.addEventListener("click", () => api.openDashboard());

els.refreshPrintersBtn.addEventListener("click", async () => {
  els.refreshPrintersBtn.textContent = "Atualizando...";
  await api.refreshPrinters();
  setTimeout(() => {
    els.refreshPrintersBtn.textContent = "Atualizar";
  }, 800);
});

els.checkUpdateBtn.addEventListener("click", () => api.checkUpdate());
els.restartNowBtn.addEventListener("click", () => api.restartNow());
els.newCodeBtn.addEventListener("click", () => api.requestNewCode());

els.unpairBtn.addEventListener("click", () => {
  els.unpairModal.classList.remove("hidden");
});
els.cancelUnpairBtn.addEventListener("click", () => {
  els.unpairModal.classList.add("hidden");
});
els.confirmUnpairBtn.addEventListener("click", async () => {
  els.unpairModal.classList.add("hidden");
  await api.unpairDevice();
});

api.onStateChange(render);
api.getState().then(render);
setInterval(formatPairCountdown, 1000);
