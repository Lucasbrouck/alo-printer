import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  Menu,
  nativeImage,
  shell,
  Tray,
} from "electron";
import { loadAgentConfig } from "../../agent/src/config.js";
import { AloPrinterAgent, type AgentJobUiEvent } from "../../agent/src/client.js";
import { initPairing, pollPairingOnce } from "../../agent/src/pairing.js";
import { listLocalPrinters, printPdfSilently } from "../../agent/src/printers.js";
import { AgentUpdater } from "../../agent/src/updater.js";
import { OsCredentialVault } from "../../agent/src/vault.js";
import type { DesktopStateSnapshot } from "./preload.js";
import { createTestLabelPdfBuffer } from "./testLabel.js";

interface DesktopSettings {
  selectedLabelPrinter: string | null;
  autoStartEnabled: boolean;
}

const config = loadAgentConfig();
const settingsPath = path.join(config.dataDir, "settings.json");
const vault = new OsCredentialVault(config.dataDir);
const updater = config.updatePublicKeyPem
  ? new AgentUpdater({
      brokerUrl: config.brokerUrl,
      dataDir: config.dataDir,
      currentVersion: config.version,
      publicKeyPem: config.updatePublicKeyPem,
    })
  : undefined;

const startHidden = process.argv.includes("--hidden");

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let agent: AloPrinterAgent | null = null;
let pairPollTimer: NodeJS.Timeout | null = null;
let isQuitting = false;
let hasShownTrayHint = false;

function getPlatformLabel(): string {
  if (process.platform === "win32") return "Windows";
  if (process.platform === "darwin") return "macOS";
  return "Linux";
}

const state: DesktopStateSnapshot = {
  phase: "connecting",
  version: config.version,
  brokerUrl: config.brokerUrl,
  hostname: config.hostname,
  printers: [],
  selectedLabelPrinter: null,
  autoStartEnabled: true,
  autoStartPlatformLabel: getPlatformLabel(),
  recentJobs: [],
  updateStatus: updater?.getStatus(),
};

async function loadSettings(): Promise<DesktopSettings> {
  try {
    const raw = await fs.readFile(settingsPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<DesktopSettings>;
    return {
      selectedLabelPrinter:
        typeof parsed.selectedLabelPrinter === "string" && parsed.selectedLabelPrinter.trim()
          ? parsed.selectedLabelPrinter.trim()
          : null,
      autoStartEnabled:
        typeof parsed.autoStartEnabled === "boolean" ? parsed.autoStartEnabled : true,
    };
  } catch {
    return {
      selectedLabelPrinter: null,
      autoStartEnabled: true,
    };
  }
}

async function saveSettings(next: DesktopSettings): Promise<void> {
  await fs.mkdir(config.dataDir, { recursive: true });
  await fs.writeFile(settingsPath, JSON.stringify(next, null, 2), "utf8");
}

async function applyAutoStartSetting(enabled: boolean): Promise<boolean> {
  if (process.platform === "win32" || process.platform === "darwin") {
    if (app.isPackaged) {
      try {
        app.setLoginItemSettings({
          openAtLogin: enabled,
          args: enabled ? ["--hidden"] : [],
        });
      } catch {
        return false;
      }
    }
    return true;
  }

  // Linux XDG autostart desktop entry
  try {
    const autostartDir = path.join(os.homedir(), ".config", "autostart");
    const desktopFile = path.join(autostartDir, "alo-printer.desktop");
    if (enabled) {
      await fs.mkdir(autostartDir, { recursive: true });
      const content = [
        "[Desktop Entry]",
        "Type=Application",
        "Name=Alô Printer",
        `Exec="${process.execPath}" --hidden`,
        "X-GNOME-Autostart-enabled=true",
        "Terminal=false",
        "",
      ].join("\n");
      await fs.writeFile(desktopFile, content, "utf8");
    } else {
      await fs.rm(desktopFile, { force: true });
    }
    return true;
  } catch {
    return false;
  }
}

function resolveAsset(filename: string): string {
  return path.join(__dirname, "../assets", filename);
}

function getTrayTooltip(): string {
  if (state.phase === "connected") {
    const printerSuffix = state.selectedLabelPrinter
      ? ` · ${state.selectedLabelPrinter}`
      : "";
    return `Alô Printer — Pronto (${state.label ?? state.hostname})${printerSuffix}`;
  }
  if (state.phase === "pairing") {
    return "Alô Printer — Aguardando conexão";
  }
  if (state.phase === "reconnecting") {
    return "Alô Printer — Reconectando...";
  }
  return "Alô Printer";
}

function updateTrayMenu(): void {
  if (!tray) return;
  tray.setToolTip(getTrayTooltip());
  const statusLabel =
    state.phase === "connected"
      ? `● Pronto${state.selectedLabelPrinter ? ` (${state.selectedLabelPrinter})` : ""}`
      : state.phase === "pairing"
        ? `○ Aguardando código ${state.userCode ?? ""}`
        : state.phase === "reconnecting"
          ? "◐ Reconectando..."
          : "○ Iniciando...";

  const menu = Menu.buildFromTemplate([
    { label: statusLabel, enabled: false },
    { type: "separator" },
    {
      label: "Abrir Alô Printer",
      click: () => showWindow(),
    },
    {
      label: "Atualizar impressoras",
      enabled: !!agent,
      click: () => {
        void agent?.refreshPrintersNow();
      },
    },
    {
      label: "Verificar atualizações",
      click: () => {
        void triggerUpdateCheck();
      },
    },
    {
      label: "Abrir painel no site",
      click: () => {
        void shell.openExternal(config.brokerUrl);
      },
    },
    { type: "separator" },
    {
      label: "Encerrar Alô Printer",
      click: () => {
        isQuitting = true;
        void agent?.stop().finally(() => app.quit());
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function broadcastState(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("alo:state", { ...state });
  }
  updateTrayMenu();
}

function patchState(partial: Partial<DesktopStateSnapshot>): void {
  Object.assign(state, partial);
  broadcastState();
}

function showWindow(): void {
  if (!mainWindow) {
    createWindow(true);
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

function stopPairingPoll(): void {
  if (pairPollTimer) {
    clearInterval(pairPollTimer);
    pairPollTimer = null;
  }
}

function addOrUpdateJobEvent(ev: AgentJobUiEvent): void {
  const next = [...state.recentJobs];
  const idx = next.findIndex((j) => j.jobId === ev.jobId);
  if (idx >= 0) {
    next[idx] = ev;
  } else {
    next.unshift(ev);
  }
  if (next.length > 10) {
    next.length = 10;
  }
  patchState({ recentJobs: next });
}

async function triggerUpdateCheck(): Promise<void> {
  if (agent) {
    await agent.triggerUpdateCheck();
    return;
  }
  if (!updater) return;
  patchState({
    updateStatus: {
      state: "checking",
      currentVersion: config.version,
      lastCheckedAt: Date.now(),
    },
  });
  const next = await updater.checkAndStageUpdate();
  patchState({ updateStatus: next });
}

async function startPairingFlow(): Promise<void> {
  stopPairingPoll();
  if (agent) {
    await agent.stop();
    agent = null;
  }

  patchState({
    phase: "connecting",
    errorMessage: undefined,
    userCode: undefined,
    pairExpiresAt: undefined,
  });

  try {
    const localPrinters = await listLocalPrinters().catch(() => []);
    const init = await initPairing(config.brokerUrl, {
      hostname: config.hostname,
      platform: `${process.platform}-${process.arch}`,
      version: config.version,
    });

    const expiresAt = Date.now() + init.expiresInSec * 1000;
    patchState({
      phase: "pairing",
      userCode: init.userCode,
      pairExpiresAt: expiresAt,
      printers: localPrinters,
    });

    const intervalMs = Math.max(1500, init.pollIntervalSec * 1000);
    pairPollTimer = setInterval(async () => {
      try {
        if (Date.now() > expiresAt) {
          stopPairingPoll();
          patchState({
            phase: "error",
            errorMessage:
              'O código expirou. Clique em "Gerar novo código" para tentar novamente.',
          });
          return;
        }
        const poll = await pollPairingOnce(config.brokerUrl, init.deviceCode);
        if (poll.status === "approved") {
          stopPairingPoll();
          await vault.save(poll.credentials);
          await startConnectedAgent();
        } else if (poll.status === "expired") {
          stopPairingPoll();
          patchState({
            phase: "error",
            errorMessage:
              "O código expirou. Gere um novo código para conectar este computador.",
          });
        }
      } catch {
        // Transient network issue — keep polling until deadline
      }
    }, intervalMs);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Sem conexão com o servidor";
    patchState({
      phase: "error",
      errorMessage: `Não foi possível falar com o servidor agora (${msg}).`,
    });
  }
}

async function startConnectedAgent(): Promise<void> {
  stopPairingPoll();
  const creds = await vault.load();
  if (!creds) {
    await startPairingFlow();
    return;
  }

  patchState({
    phase: "connecting",
    label: creds.label,
    userCode: undefined,
    pairExpiresAt: undefined,
    errorMessage: undefined,
  });

  const nextAgent = new AloPrinterAgent(
    config,
    vault,
    {
      onConnected: (connectedCreds) => {
        patchState({
          phase: "connected",
          label: connectedCreds.label,
          errorMessage: undefined,
        });
      },
      onDisconnected: () => {
        if (!isQuitting) {
          patchState({ phase: "reconnecting" });
        }
      },
      onPrintersChanged: (printers) => {
        patchState({ printers });
      },
      onUpdateStatusChanged: (updateStatus) => {
        patchState({ updateStatus });
      },
      onJobEvent: (ev) => {
        addOrUpdateJobEvent(ev);
      },
      onRevoked: () => {
        agent = null;
        patchState({
          phase: "revoked",
          errorMessage:
            "Este computador foi desconectado pelo painel administrativo. Você pode conectá-lo novamente quando quiser.",
        });
      },
      onRestartRequested: () => {
        isQuitting = true;
        app.relaunch();
        app.quit();
      },
    },
    updater,
    state.selectedLabelPrinter
  );

  agent = nextAgent;
  await nextAgent.start();
}

function createWindow(showOnCreate: boolean): void {
  const iconImg = nativeImage.createFromPath(resolveAsset("icon.png"));

  mainWindow = new BrowserWindow({
    width: 470,
    height: 760,
    minWidth: 410,
    minHeight: 580,
    title: "Alô Printer",
    icon: iconImg,
    autoHideMenuBar: true,
    show: showOnCreate,
    backgroundColor: "#f4f7fb",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  });

  // Strict security: prevent renderer from navigating away or spawning popup windows
  mainWindow.webContents.on("will-navigate", (event) => {
    event.preventDefault();
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

  mainWindow.on("close", (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
      if (!hasShownTrayHint && process.platform === "win32" && tray) {
        hasShownTrayHint = true;
        tray.displayBalloon({
          title: "Alô Printer continua rodando em segundo plano",
          content:
            "O aplicativo ficou minimizado perto do relógio para continuar imprimindo suas etiquetas automaticamente.",
        });
      }
    }
  });

  void mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"));
}

function createTray(): void {
  const trayIcon = nativeImage.createFromPath(resolveAsset("tray.png"));
  tray = new Tray(trayIcon.resize({ width: 16, height: 16 }));
  tray.on("click", () => showWindow());
  tray.on("double-click", () => showWindow());
  updateTrayMenu();
}

function registerIpc(): void {
  ipcMain.handle("alo:get-state", () => ({ ...state }));
  ipcMain.handle("alo:copy-code", () => {
    if (!state.userCode) return false;
    clipboard.writeText(state.userCode);
    return true;
  });
  ipcMain.handle("alo:open-dashboard", async () => {
    await shell.openExternal(config.brokerUrl);
  });
  ipcMain.handle("alo:refresh-printers", async () => {
    if (agent) {
      await agent.refreshPrintersNow();
    } else {
      const printers = await listLocalPrinters().catch(() => []);
      patchState({ printers });
    }
  });
  ipcMain.handle("alo:set-label-printer", async (_event, rawName: unknown) => {
    const cleaned =
      typeof rawName === "string" && rawName.trim().length > 0
        ? rawName.trim().slice(0, 200)
        : null;
    await saveSettings({
      selectedLabelPrinter: cleaned,
      autoStartEnabled: state.autoStartEnabled,
    });
    patchState({ selectedLabelPrinter: cleaned });
    agent?.setDefaultLabelPrinter(cleaned);
  });
  ipcMain.handle("alo:print-test-label", async () => {
    const targetPrinter = state.selectedLabelPrinter;
    if (!targetPrinter) {
      return {
        ok: false,
        error: "Escolha uma impressora de etiquetas na lista acima primeiro.",
      };
    }

    const jobId = crypto.randomUUID();
    const tempPdfPath = path.join(os.tmpdir(), `alo-test-${jobId}.pdf`);
    addOrUpdateJobEvent({
      jobId,
      printerName: targetPrinter,
      copies: 1,
      status: "printing",
      ts: Date.now(),
    });

    try {
      const pdfBytes = createTestLabelPdfBuffer(targetPrinter);
      await fs.writeFile(tempPdfPath, pdfBytes, { mode: 0o600 });
      await printPdfSilently({
        printerName: targetPrinter,
        pdfPath: tempPdfPath,
        copies: 1,
        scaleMode: "noscale",
        dryRun: config.dryRun,
      });
      addOrUpdateJobEvent({
        jobId,
        printerName: targetPrinter,
        copies: 1,
        status: "printed",
        ts: Date.now(),
      });
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Erro ao imprimir etiqueta de teste";
      addOrUpdateJobEvent({
        jobId,
        printerName: targetPrinter,
        copies: 1,
        status: "failed",
        error: message.slice(0, 200),
        ts: Date.now(),
      });
      return { ok: false, error: message };
    } finally {
      await fs.rm(tempPdfPath, { force: true }).catch(() => undefined);
    }
  });
  ipcMain.handle("alo:set-autostart", async (_event, enabled: unknown) => {
    const flag = Boolean(enabled);
    const ok = await applyAutoStartSetting(flag);
    await saveSettings({
      selectedLabelPrinter: state.selectedLabelPrinter,
      autoStartEnabled: flag,
    });
    patchState({ autoStartEnabled: flag });
    return ok;
  });
  ipcMain.handle("alo:minimize-to-tray", () => {
    mainWindow?.hide();
  });
  ipcMain.handle("alo:check-update", async () => {
    await triggerUpdateCheck();
  });
  ipcMain.handle("alo:restart-now", async () => {
    isQuitting = true;
    await agent?.stop();
    app.relaunch();
    app.quit();
  });
  ipcMain.handle("alo:unpair", async () => {
    if (agent) {
      await agent.stop();
      agent = null;
    }
    await vault.clear();
    patchState({ recentJobs: [], label: undefined });
    await startPairingFlow();
  });
  ipcMain.handle("alo:new-code", async () => {
    await startPairingFlow();
  });
}

// Single-instance lock: clicking shortcut again focuses the existing window
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    showWindow();
  });

  app.on("before-quit", () => {
    isQuitting = true;
    stopPairingPoll();
  });

  app.on("window-all-closed", () => {
    // Keep alive in system tray
  });

  app.whenReady().then(async () => {
    const savedSettings = await loadSettings();
    state.selectedLabelPrinter = savedSettings.selectedLabelPrinter;
    state.autoStartEnabled = savedSettings.autoStartEnabled;

    // Ensure OS auto-start matches saved preference (defaults to ON so printing works after reboot)
    await applyAutoStartSetting(savedSettings.autoStartEnabled);

    // Apply any verified staged update automatically on startup
    if (updater && config.autoUpdateEnabled) {
      const applied = await updater.applyPendingUpdateOnStartup();
      if (
        applied.applied &&
        app.isPackaged &&
        process.platform === "win32" &&
        applied.appliedArtifactPath?.endsWith(".exe")
      ) {
        isQuitting = true;
        spawn(applied.appliedArtifactPath, ["/S"], {
          detached: true,
          stdio: "ignore",
        }).unref();
        app.quit();
        return;
      }
      patchState({ updateStatus: updater.getStatus() });
    }

    registerIpc();
    createTray();
    createWindow(!startHidden);

    const existingCreds = await vault.load().catch(() => null);
    if (existingCreds) {
      await startConnectedAgent();
    } else {
      await startPairingFlow();
    }
  });
}
