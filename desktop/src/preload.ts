import { contextBridge, ipcRenderer } from "electron";

export interface DesktopStateSnapshot {
  phase: "connecting" | "pairing" | "connected" | "reconnecting" | "revoked" | "error";
  version: string;
  brokerUrl: string;
  hostname: string;
  label?: string;
  userCode?: string;
  pairExpiresAt?: number;
  printers: Array<{ name: string; driver?: string; status?: string }>;
  selectedLabelPrinter: string | null;
  autoStartEnabled: boolean;
  autoStartPlatformLabel: string;
  recentJobs: Array<{
    jobId: string;
    printerName: string;
    copies: number;
    status: "downloading" | "printing" | "printed" | "failed";
    error?: string;
    ts: number;
  }>;
  updateStatus?: {
    state: "up_to_date" | "checking" | "staged_for_restart" | "error";
    currentVersion: string;
    stagedVersion?: string;
    lastCheckedAt?: number;
    error?: string;
  };
  errorMessage?: string;
}

contextBridge.exposeInMainWorld("aloPrinter", {
  getState: (): Promise<DesktopStateSnapshot> => ipcRenderer.invoke("alo:get-state"),
  onStateChange: (cb: (state: DesktopStateSnapshot) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, nextState: DesktopStateSnapshot) => {
      cb(nextState);
    };
    ipcRenderer.on("alo:state", handler);
    return () => ipcRenderer.removeListener("alo:state", handler);
  },
  copyPairingCode: (): Promise<boolean> => ipcRenderer.invoke("alo:copy-code"),
  openDashboard: (): Promise<void> => ipcRenderer.invoke("alo:open-dashboard"),
  refreshPrinters: (): Promise<void> => ipcRenderer.invoke("alo:refresh-printers"),
  setLabelPrinter: (printerName: string | null): Promise<void> =>
    ipcRenderer.invoke("alo:set-label-printer", printerName),
  printTestLabel: (): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("alo:print-test-label"),
  setAutoStart: (enabled: boolean): Promise<boolean> =>
    ipcRenderer.invoke("alo:set-autostart", enabled),
  minimizeToTray: (): Promise<void> => ipcRenderer.invoke("alo:minimize-to-tray"),
  checkUpdate: (): Promise<void> => ipcRenderer.invoke("alo:check-update"),
  restartNow: (): Promise<void> => ipcRenderer.invoke("alo:restart-now"),
  unpairDevice: (): Promise<void> => ipcRenderer.invoke("alo:unpair"),
  requestNewCode: (): Promise<void> => ipcRenderer.invoke("alo:new-code"),
});
