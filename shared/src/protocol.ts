import { z } from "zod";

export const PrinterInfoSchema = z.object({
  name: z.string().min(1).max(200),
  driver: z.string().max(200).optional(),
  isDefault: z.boolean().optional(),
  status: z.string().max(100).optional(),
});
export type PrinterInfo = z.infer<typeof PrinterInfoSchema>;

export const PlatformKeySchema = z.enum([
  "win32-x64",
  "darwin-arm64",
  "darwin-x64",
  "linux-x64",
]);
export type PlatformKey = z.infer<typeof PlatformKeySchema>;

export const ReleaseArtifactSchema = z.object({
  platform: PlatformKeySchema,
  label: z.string().min(1).max(80),
  filename: z.string().min(1).max(160),
  installerType: z.enum(["exe", "dmg", "tar.gz", "AppImage"]),
  url: z.string().min(1).max(1000),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().nonnegative(),
});
export type ReleaseArtifact = z.infer<typeof ReleaseArtifactSchema>;

export const ReleaseManifestSchema = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  releasedAt: z.string().min(1).max(64),
  notes: z.string().max(4000),
  minSupportedVersion: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),
  artifacts: z.record(PlatformKeySchema, ReleaseArtifactSchema),
});
export type ReleaseManifest = z.infer<typeof ReleaseManifestSchema>;

export const AgentUpdateStatusSchema = z.object({
  state: z.enum(["up_to_date", "checking", "staged_for_restart", "error"]),
  currentVersion: z.string().min(1).max(40),
  stagedVersion: z.string().min(1).max(40).optional(),
  lastCheckedAt: z.number().int().nonnegative().optional(),
  error: z.string().max(300).optional(),
});
export type AgentUpdateStatus = z.infer<typeof AgentUpdateStatusSchema>;

export const JobStatusValueSchema = z.enum([
  "queued",
  "dispatched",
  "downloading",
  "printing",
  "printed",
  "failed",
  "expired",
]);
export type JobStatusValue = z.infer<typeof JobStatusValueSchema>;

export const AgentReportedJobStatusSchema = z.enum([
  "downloading",
  "printing",
  "printed",
  "failed",
]);
export type AgentReportedJobStatus = z.infer<typeof AgentReportedJobStatusSchema>;

export const ScaleModeSchema = z.enum(["noscale", "fit"]);
export type ScaleMode = z.infer<typeof ScaleModeSchema>;

export const PrintFormatSchema = z.enum(["pdf", "escpos", "tspl"]);
export type PrintFormat = z.infer<typeof PrintFormatSchema>;

export const EscposFeedModeSchema = z.enum(["gap", "continuous"]);
export type EscposFeedMode = z.infer<typeof EscposFeedModeSchema>;

export const TsplModeSchema = z.enum(["bitmap", "text"]);
export type TsplMode = z.infer<typeof TsplModeSchema>;

export const OtaChannelSchema = z.enum(["stable", "beta"]);
export type OtaChannel = z.infer<typeof OtaChannelSchema>;

export const DeviceConfigSchema = z.object({
  printFormat: PrintFormatSchema.default("tspl"),
  escposMode: EscposFeedModeSchema.default("gap"),
  labelWidthMm: z.number().min(20).max(210).default(60),
  labelHeightMm: z.number().min(15).max(297).default(40),
  gapMm: z.number().min(0).max(20).default(3),
  density: z.number().int().min(1).max(15).default(6),
  speed: z.number().int().min(1).max(8).default(4),
  tear: z.boolean().default(true),
  tsplMode: TsplModeSchema.default("bitmap"),
  defaultExpiryDays: z.number().int().min(1).max(365).default(5),
  voiceEnabled: z.boolean().default(true),
  wakeWordCutoff: z.number().min(0.5).max(0.98).default(0.85),
  speakerGain: z.number().min(0.2).max(1.5).default(1.0),
  voiceIdleTimeoutSec: z.number().int().min(5).max(120).default(15),
  otaAutoUpdate: z.boolean().default(true),
  otaChannel: OtaChannelSchema.default("stable"),
});
export type DeviceConfig = z.infer<typeof DeviceConfigSchema>;
export const DeviceConfigPatchSchema = DeviceConfigSchema.partial();
export type DeviceConfigPatch = z.infer<typeof DeviceConfigPatchSchema>;

export const AgentHelloMessageSchema = z.object({
  type: z.literal("agent.hello"),
  version: z.string().min(1).max(40),
  hostname: z.string().min(1).max(120),
  platform: z.string().min(1).max(40),
  arch: z.string().max(40).optional(),
  printers: z.array(PrinterInfoSchema).max(200),
  defaultLabelPrinter: z.string().min(1).max(200).nullable().optional(),
  supportedFormats: z.array(PrintFormatSchema).min(1).max(10).optional(),
  fwTarget: z.string().min(1).max(64).optional(),
  updateStatus: AgentUpdateStatusSchema.optional(),
});

export const AgentPreferencesMessageSchema = z.object({
  type: z.literal("agent.preferences"),
  defaultLabelPrinter: z.string().min(1).max(200).nullable(),
});

export const AgentUpdateStatusMessageSchema = z.object({
  type: z.literal("agent.update_status"),
  updateStatus: AgentUpdateStatusSchema,
});

export const AgentPrintersMessageSchema = z.object({
  type: z.literal("agent.printers"),
  printers: z.array(PrinterInfoSchema).max(200),
  defaultLabelPrinter: z.string().min(1).max(200).nullable().optional(),
});

export const AgentJobStatusMessageSchema = z.object({
  type: z.literal("job.status"),
  jobId: z.string().uuid(),
  status: AgentReportedJobStatusSchema,
  error: z.string().max(500).optional(),
});

export const PingMessageSchema = z.object({
  type: z.literal("ping"),
  ts: z.number().int().nonnegative(),
});

export const AgentToBrokerMessageSchema = z.discriminatedUnion("type", [
  AgentHelloMessageSchema,
  AgentPrintersMessageSchema,
  AgentPreferencesMessageSchema,
  AgentJobStatusMessageSchema,
  AgentUpdateStatusMessageSchema,
  PingMessageSchema,
]);
export type AgentToBrokerMessage = z.infer<typeof AgentToBrokerMessageSchema>;

export const BrokerWelcomeMessageSchema = z.object({
  type: z.literal("broker.welcome"),
  agentId: z.string().uuid(),
  tenantId: z.string().min(1).max(100),
  label: z.string().min(1).max(120),
  serverTime: z.number().int().nonnegative(),
  deviceConfig: DeviceConfigSchema.optional(),
});

export const BrokerAgentConfigMessageSchema = z.object({
  type: z.literal("agent.config"),
  config: DeviceConfigSchema,
});

export const BrokerPrintJobMessageSchema = z.object({
  type: z.literal("print.job"),
  jobId: z.string().uuid(),
  printerName: z.string().min(1).max(200),
  downloadUrl: z.string().url(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  copies: z.number().int().min(1).max(50),
  scaleMode: ScaleModeSchema,
  format: PrintFormatSchema.optional(),
  expiresAt: z.number().int().positive(),
});
export type BrokerPrintJobMessage = z.infer<typeof BrokerPrintJobMessageSchema>;

export const BrokerAgentRevokedMessageSchema = z.object({
  type: z.literal("agent.revoked"),
  reason: z.string().min(1).max(200),
});

export const BrokerCheckUpdateMessageSchema = z.object({
  type: z.literal("agent.check_update"),
});

export const BrokerRestartAgentMessageSchema = z.object({
  type: z.literal("agent.restart"),
  reason: z.string().max(200).optional(),
});

export const PongMessageSchema = z.object({
  type: z.literal("pong"),
  ts: z.number().int().nonnegative(),
});

export const BrokerToAgentMessageSchema = z.discriminatedUnion("type", [
  BrokerWelcomeMessageSchema,
  BrokerPrintJobMessageSchema,
  BrokerAgentConfigMessageSchema,
  BrokerAgentRevokedMessageSchema,
  BrokerCheckUpdateMessageSchema,
  BrokerRestartAgentMessageSchema,
  PongMessageSchema,
]);
export type BrokerToAgentMessage = z.infer<typeof BrokerToAgentMessageSchema>;

export const LabelPayloadSchema = z.object({
  title: z.string().trim().min(1).max(80),
  subtitle: z.string().trim().max(80).optional(),
  sku: z.string().trim().max(40).optional(),
  batch: z.string().trim().max(40).optional(),
  manipulatedAt: z.string().trim().max(30).optional(),
  expiry: z.string().trim().max(30).optional(),
  widthMm: z.number().min(20).max(210),
  heightMm: z.number().min(15).max(297),
});
export type LabelPayload = z.infer<typeof LabelPayloadSchema>;

export const CreatePrintJobRequestSchema = z.object({
  agentId: z.string().uuid(),
  printerName: z.string().min(1).max(200).optional(),
  copies: z.number().int().min(1).max(50).default(1),
  scaleMode: ScaleModeSchema.default("noscale"),
  format: PrintFormatSchema.optional(),
  escposMode: EscposFeedModeSchema.default("gap").optional(),
  gapMm: z.number().min(0).max(20).optional(),
  density: z.number().int().min(1).max(15).optional(),
  speed: z.number().int().min(1).max(8).optional(),
  tear: z.boolean().optional(),
  tsplMode: TsplModeSchema.optional(),
  label: LabelPayloadSchema,
});
export type CreatePrintJobRequest = z.infer<typeof CreatePrintJobRequestSchema>;

export const PairInitRequestSchema = z.object({
  hostname: z.string().min(1).max(120),
  platform: z.string().min(1).max(40),
  version: z.string().min(1).max(40).default("0.1.0"),
  preferredUserCode: z.string().trim().min(6).max(12).optional(),
  hardwareId: z.string().trim().min(4).max(80).optional(),
});

export const PairApproveRequestSchema = z.object({
  userCode: z.string().trim().min(6).max(12),
  label: z.string().trim().min(1).max(100),
});

export const PairPollRequestSchema = z.object({
  deviceCode: z.string().min(16).max(200),
});

export const TokenRefreshRequestSchema = z.object({
  refreshToken: z.string().min(16).max(300),
});

export const WS_CLOSE_REVOKED = 4001;
export const WS_CLOSE_REPLACED = 4002;
export const WS_CLOSE_AUTH_EXPIRED = 4003;
