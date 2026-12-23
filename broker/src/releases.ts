import {
  detectRecommendedPlatform,
  ReleaseManifestSchema,
  signManifestBytes,
  type PlatformKey,
  type ReleaseArtifact,
  type ReleaseManifest,
} from "@alo-printer/shared";
import type { BrokerConfig } from "./config.js";
import { sha256Hex } from "./crypto.js";

export interface SignedReleaseBundle {
  manifest: ReleaseManifest;
  manifestJson: string;
  signatureBase64: string;
  localPayloads?: Partial<Record<PlatformKey, Buffer>>;
  source: "github" | "demo";
}

interface DemoPlatformMeta {
  platform: PlatformKey;
  label: string;
  filename: string;
  installerType: "exe" | "dmg" | "tar.gz";
}

const DEMO_PLATFORMS: DemoPlatformMeta[] = [
  {
    platform: "win32-x64",
    label: "Windows (64-bit)",
    filename: "alo-printer-setup-win32-x64.exe",
    installerType: "exe",
  },
  {
    platform: "darwin-arm64",
    label: "macOS (Apple Silicon M1–M4)",
    filename: "alo-printer-darwin-arm64.tar.gz",
    installerType: "tar.gz",
  },
  {
    platform: "darwin-x64",
    label: "macOS (Intel)",
    filename: "alo-printer-darwin-x64.tar.gz",
    installerType: "tar.gz",
  },
  {
    platform: "linux-x64",
    label: "Linux (x64)",
    filename: "alo-printer-linux-x64.tar.gz",
    installerType: "tar.gz",
  },
];

export class ReleaseUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReleaseUnavailableError";
  }
}

export class ReleaseService {
  private cached: { bundle: SignedReleaseBundle; expiresAt: number } | null = null;
  private demoVersion: string;
  private demoNotes: string;
  private demoSignatureOverride: string | null = null;
  private demoManifestOverride: string | null = null;

  constructor(private readonly config: BrokerConfig) {
    this.demoVersion = config.demoReleaseVersion;
    this.demoNotes =
      "Alô Printer — Build de demonstração assinado localmente com Ed25519. Configure GITHUB_REPO para distribuir releases reais do GitHub.";
  }

  getPublicKeyPem(): string {
    return this.config.updaterPublicKeyPem;
  }

  /**
   * Allows updating the demo/local release version (useful for testing auto-updates).
   */
  setDemoRelease(options: {
    version: string;
    notes?: string;
    manifestOverride?: string | null;
    signatureOverride?: string | null;
  }): void {
    this.demoVersion = options.version.replace(/^v/i, "");
    if (options.notes !== undefined) {
      this.demoNotes = options.notes;
    }
    this.demoManifestOverride = options.manifestOverride ?? null;
    this.demoSignatureOverride = options.signatureOverride ?? null;
    this.cached = null;
  }

  private buildDemoBundle(): SignedReleaseBundle {
    const localPayloads: Partial<Record<PlatformKey, Buffer>> = {};
    const artifacts = {} as Record<PlatformKey, ReleaseArtifact>;

    for (const meta of DEMO_PLATFORMS) {
      const payload = Buffer.from(
        `ALO-PRINTER-DEMO-INSTALLER\nversion=${this.demoVersion}\nplatform=${meta.platform}\nfilename=${meta.filename}\n`,
        "utf8"
      );
      localPayloads[meta.platform] = payload;
      artifacts[meta.platform] = {
        platform: meta.platform,
        label: meta.label,
        filename: meta.filename,
        installerType: meta.installerType,
        url: `/api/releases/download/${meta.platform}`,
        sha256: sha256Hex(payload),
        size: payload.length,
      };
    }

    const manifest: ReleaseManifest = {
      version: this.demoVersion,
      releasedAt: new Date().toISOString(),
      notes: this.demoNotes,
      artifacts,
    };

    const manifestJson = this.demoManifestOverride ?? JSON.stringify(manifest, null, 2);
    const signatureBase64 =
      this.demoSignatureOverride ??
      signManifestBytes(manifestJson, this.config.updaterPrivateKeyPem);

    return {
      manifest,
      manifestJson,
      signatureBase64,
      localPayloads,
      source: "demo",
    };
  }

  private async fetchGitHubBundle(): Promise<SignedReleaseBundle> {
    const repo = this.config.githubRepo!;
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "alo-printer-broker",
    };
    if (this.config.githubToken) {
      headers.Authorization = `Bearer ${this.config.githubToken}`;
    }

    const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers,
    });
    if (!res.ok) {
      throw new Error(`GitHub Releases API returned HTTP ${res.status}`);
    }

    const release = (await res.json()) as {
      assets?: Array<{ name: string; browser_download_url: string }>;
    };
    const assets = release.assets ?? [];
    const manifestAsset = assets.find((a) => a.name === "manifest.json");
    const sigAsset = assets.find((a) => a.name === "manifest.json.sig");
    if (!manifestAsset || !sigAsset) {
      throw new Error("GitHub latest release is missing manifest.json or manifest.json.sig");
    }

    const [manifestRes, sigRes] = await Promise.all([
      fetch(manifestAsset.browser_download_url, { headers: { "User-Agent": "alo-printer-broker" } }),
      fetch(sigAsset.browser_download_url, { headers: { "User-Agent": "alo-printer-broker" } }),
    ]);
    if (!manifestRes.ok || !sigRes.ok) {
      throw new Error("Failed to download manifest.json or manifest.json.sig from GitHub");
    }

    const manifestJson = await manifestRes.text();
    const signatureBase64 = (await sigRes.text()).trim();
    const manifest = ReleaseManifestSchema.parse(JSON.parse(manifestJson));

    return {
      manifest,
      manifestJson,
      signatureBase64,
      source: "github",
    };
  }

  async getSignedManifest(): Promise<SignedReleaseBundle> {
    if (this.cached && Date.now() < this.cached.expiresAt) {
      return this.cached.bundle;
    }

    let bundle: SignedReleaseBundle;
    if (this.config.githubRepo) {
      // Never serve a fake demo .exe when GITHUB_REPO is configured in production.
      try {
        bundle = await this.fetchGitHubBundle();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new ReleaseUnavailableError(
          `Official GitHub release for "${this.config.githubRepo}" is not available yet (${msg}).`
        );
      }
    } else {
      bundle = this.buildDemoBundle();
    }

    this.cached = {
      bundle,
      expiresAt: Date.now() + this.config.releaseCacheTtlMs,
    };
    return bundle;
  }

  async getLatestWithRecommendation(clientInfo: {
    os?: string;
    arch?: string;
    userAgent?: string;
  }) {
    const recommendation = detectRecommendedPlatform(clientInfo);
    try {
      const bundle = await this.getSignedManifest();
      const recommendedArtifact =
        bundle.manifest.artifacts[recommendation.platformKey] ??
        Object.values(bundle.manifest.artifacts)[0];

      return {
        status: "ready" as const,
        version: bundle.manifest.version,
        releasedAt: bundle.manifest.releasedAt,
        notes: bundle.manifest.notes,
        source: bundle.source,
        githubReleasesUrl: this.config.githubRepo
          ? `https://github.com/${this.config.githubRepo}/releases/latest`
          : undefined,
        recommended: {
          ...recommendation,
          artifact: recommendedArtifact,
          downloadUrl: `/api/releases/download/${recommendedArtifact.platform}`,
        },
        artifacts: Object.values(bundle.manifest.artifacts).map((artifact) => ({
          ...artifact,
          downloadUrl: `/api/releases/download/${artifact.platform}`,
        })),
        publicKeyPem: this.config.updaterPublicKeyPem,
      };
    } catch (err) {
      if (err instanceof ReleaseUnavailableError && this.config.githubRepo) {
        return {
          status: "building" as const,
          version: null,
          releasedAt: null,
          notes:
            "Os instaladores oficiais estão sendo compilados e assinados no GitHub Actions. Esta página atualiza automaticamente assim que o build terminar.",
          source: "github" as const,
          githubReleasesUrl: `https://github.com/${this.config.githubRepo}/releases`,
          recommended: {
            ...recommendation,
            artifact: null,
            downloadUrl: null,
          },
          artifacts: [],
          publicKeyPem: this.config.updaterPublicKeyPem,
        };
      }
      throw err;
    }
  }

  async getDownloadTarget(
    platformKey: PlatformKey
  ): Promise<
    | { type: "redirect"; url: string }
    | { type: "buffer"; data: Buffer; filename: string; sha256: string }
    | null
  > {
    const bundle = await this.getSignedManifest();
    const artifact = bundle.manifest.artifacts[platformKey];
    if (!artifact) {
      return null;
    }

    if (bundle.source === "github") {
      return { type: "redirect", url: artifact.url };
    }

    const data = bundle.localPayloads?.[platformKey];
    if (!data) {
      return null;
    }
    return {
      type: "buffer",
      data,
      filename: artifact.filename,
      sha256: artifact.sha256,
    };
  }
}
