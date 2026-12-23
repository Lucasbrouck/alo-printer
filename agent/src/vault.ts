import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface StoredCredentials {
  agentId: string;
  tenantId: string;
  label: string;
  accessToken: string;
  accessTokenExpiresAt: number;
  refreshToken: string;
}

export interface CredentialVault {
  load(): Promise<StoredCredentials | null>;
  save(credentials: StoredCredentials): Promise<void>;
  clear(): Promise<void>;
}

/**
 * Runs a PowerShell command sending input strictly via stdin (never CLI args
 * so secrets never appear in process command lines or shell logs).
 */
function runPowerShellWithStdin(script: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
    );

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];

    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(
          new Error(
            `DPAPI PowerShell failed (exit ${code}): ${Buffer.concat(stderr).toString("utf8").trim()}`
          )
        );
        return;
      }
      resolve(Buffer.concat(stdout).toString("utf8").trim());
    });

    child.stdin.write(input, "utf8");
    child.stdin.end();
  });
}

async function dpapiProtect(plaintext: string): Promise<string> {
  const script =
    "Add-Type -AssemblyName System.Security; " +
    "$raw = [Console]::In.ReadToEnd(); " +
    "$bytes = [System.Text.Encoding]::UTF8.GetBytes($raw); " +
    "$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); " +
    "[Console]::Out.Write([Convert]::ToBase64String($enc))";
  return runPowerShellWithStdin(script, plaintext);
}

async function dpapiUnprotect(base64Cipher: string): Promise<string> {
  const script =
    "Add-Type -AssemblyName System.Security; " +
    "$b64 = [Console]::In.ReadToEnd().Trim(); " +
    "$enc = [Convert]::FromBase64String($b64); " +
    "$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); " +
    "[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($dec))";
  return runPowerShellWithStdin(script, base64Cipher);
}

const KEYCHAIN_SERVICE = "alo-printer-agent";
const KEYCHAIN_ACCOUNT = "credentials";

/**
 * OS-native credential vault:
 * - Windows: DPAPI (CurrentUser scope) encrypted file `credentials.dpapi`
 * - macOS:   Keychain via `/usr/bin/security`
 * - Linux:   `secret-tool` (libsecret) when available; 0600 file fallback with warning
 */
export class OsCredentialVault implements CredentialVault {
  private readonly dpapiPath: string;
  private readonly fallbackPath: string;

  constructor(private readonly dataDir: string) {
    this.dpapiPath = path.join(dataDir, "credentials.dpapi");
    this.fallbackPath = path.join(dataDir, "credentials.json");
  }

  async load(): Promise<StoredCredentials | null> {
    if (process.platform === "win32") {
      try {
        const b64 = (await fs.readFile(this.dpapiPath, "utf8")).trim();
        if (!b64) return null;
        const raw = await dpapiUnprotect(b64);
        return JSON.parse(raw) as StoredCredentials;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return null;
        }
        throw err;
      }
    }

    if (process.platform === "darwin") {
      try {
        const { stdout } = await execFileAsync("/usr/bin/security", [
          "find-generic-password",
          "-s",
          KEYCHAIN_SERVICE,
          "-a",
          KEYCHAIN_ACCOUNT,
          "-w",
        ]);
        const raw = stdout.trim();
        return raw ? (JSON.parse(raw) as StoredCredentials) : null;
      } catch {
        return null;
      }
    }

    // Linux: prefer secret-tool
    try {
      const { stdout } = await execFileAsync("secret-tool", [
        "lookup",
        "service",
        KEYCHAIN_SERVICE,
        "account",
        KEYCHAIN_ACCOUNT,
      ]);
      const raw = stdout.trim();
      return raw ? (JSON.parse(raw) as StoredCredentials) : null;
    } catch {
      try {
        const raw = await fs.readFile(this.fallbackPath, "utf8");
        return JSON.parse(raw) as StoredCredentials;
      } catch {
        return null;
      }
    }
  }

  async save(credentials: StoredCredentials): Promise<void> {
    const serialized = JSON.stringify(credentials);
    await fs.mkdir(this.dataDir, { recursive: true });

    if (process.platform === "win32") {
      const b64 = await dpapiProtect(serialized);
      await fs.writeFile(this.dpapiPath, b64, { encoding: "utf8", mode: 0o600 });
      return;
    }

    if (process.platform === "darwin") {
      await execFileAsync("/usr/bin/security", [
        "add-generic-password",
        "-U",
        "-s",
        KEYCHAIN_SERVICE,
        "-a",
        KEYCHAIN_ACCOUNT,
        "-w",
        serialized,
      ]);
      return;
    }

    // Linux: try secret-tool first (stdin), else warn and write 0600 file
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(
          "secret-tool",
          [
            "store",
            "--label=Alo Printer Agent Credentials",
            "service",
            KEYCHAIN_SERVICE,
            "account",
            KEYCHAIN_ACCOUNT,
          ],
          { stdio: ["pipe", "ignore", "pipe"] }
        );
        child.on("error", reject);
        child.on("close", (code) =>
          code === 0 ? resolve() : reject(new Error(`secret-tool exit ${code}`))
        );
        child.stdin.write(serialized, "utf8");
        child.stdin.end();
      });
    } catch {
      console.warn(
        "[vault] secret-tool unavailable; saving credentials with mode 0600. Install libsecret-tools for OS keyring protection."
      );
      await fs.writeFile(this.fallbackPath, serialized, {
        encoding: "utf8",
        mode: 0o600,
      });
    }
  }

  async clear(): Promise<void> {
    if (process.platform === "win32") {
      await fs.rm(this.dpapiPath, { force: true });
      return;
    }
    if (process.platform === "darwin") {
      try {
        await execFileAsync("/usr/bin/security", [
          "delete-generic-password",
          "-s",
          KEYCHAIN_SERVICE,
          "-a",
          KEYCHAIN_ACCOUNT,
        ]);
      } catch {
        // Ignore if missing
      }
      return;
    }
    try {
      await execFileAsync("secret-tool", [
        "clear",
        "service",
        KEYCHAIN_SERVICE,
        "account",
        KEYCHAIN_ACCOUNT,
      ]);
    } catch {
      // Ignore
    }
    await fs.rm(this.fallbackPath, { force: true });
  }
}

export class MemoryCredentialVault implements CredentialVault {
  private current: StoredCredentials | null = null;

  async load(): Promise<StoredCredentials | null> {
    return this.current ? { ...this.current } : null;
  }

  async save(credentials: StoredCredentials): Promise<void> {
    this.current = { ...credentials };
  }

  async clear(): Promise<void> {
    this.current = null;
  }
}
