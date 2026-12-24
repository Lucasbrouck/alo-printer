import { GoogleGenAI } from "@google/genai";
import { z } from "zod";
import type { BrokerConfig } from "./config.js";

export interface VoicePrintCommand {
  title: string;
  subtitle?: string;
  batch?: string;
  expiry?: string;
  copies: number;
  widthMm: number;
  heightMm: number;
}

export interface VoiceAssistantResult {
  transcript: string;
  intent: "print_label" | "chat";
  replyText: string;
  print?: VoicePrintCommand;
  audioPcm16k: Buffer; // 16kHz, 16-bit signed LE, mono headerless PCM
}

const VoiceDecisionSchema = z.object({
  transcript: z.string().trim().min(1).max(400),
  intent: z.enum(["print_label", "chat"]),
  replyText: z.string().trim().min(1).max(300),
  print: z
    .object({
      title: z.string().trim().min(1).max(80),
      subtitle: z.string().trim().max(80).optional(),
      batch: z.string().trim().max(40).optional(),
      expiry: z.string().trim().max(30).optional(),
      copies: z.number().int().min(1).max(20).default(1),
      widthMm: z.number().min(20).max(108).default(60),
      heightMm: z.number().min(15).max(150).default(40),
    })
    .optional(),
});

function formatBrazilNow(): string {
  const now = new Date();
  const dateStr = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    weekday: "long",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(now);
  return dateStr;
}

function normalizePrintCommand(
  raw: z.infer<typeof VoiceDecisionSchema>["print"]
): VoicePrintCommand | undefined {
  if (!raw) return undefined;
  return {
    title: raw.title.toUpperCase().slice(0, 36),
    subtitle: raw.subtitle ? raw.subtitle.slice(0, 60) : undefined,
    batch: raw.batch ? raw.batch.slice(0, 30) : undefined,
    expiry: raw.expiry ? raw.expiry.slice(0, 20) : undefined,
    copies: Math.max(1, Math.min(20, Math.round(raw.copies || 1))),
    widthMm: Math.max(20, Math.min(108, Number(raw.widthMm || 60))),
    heightMm: Math.max(15, Math.min(150, Number(raw.heightMm || 40))),
  };
}

function resamplePcm24kTo16kAndNormalize(pcm24k: Buffer): Buffer {
  const inSamples = Math.floor(pcm24k.length / 2);
  if (inSamples < 2) return Buffer.alloc(0);

  const outSamples = Math.floor((inSamples * 2) / 3);
  const floatOut = new Float32Array(outSamples);
  let maxAbs = 0;

  for (let i = 0; i < outSamples; i++) {
    const srcPos = i * 1.5;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const s0 = pcm24k.readInt16LE(idx * 2);
    const s1 =
      idx + 1 < inSamples ? pcm24k.readInt16LE((idx + 1) * 2) : s0;
    const val = s0 + (s1 - s0) * frac;
    floatOut[i] = val;
    const abs = Math.abs(val);
    if (abs > maxAbs) maxAbs = abs;
  }

  const normScale =
    maxAbs > 100 ? Math.min(4.0, 32767 / maxAbs) / 32767 : 1 / 32767;
  const drive = 2.4;
  const denom = Math.tanh(drive);
  const out = Buffer.allocUnsafe(outSamples * 2);
  for (let i = 0; i < outSamples; i++) {
    const compressed = Math.tanh(floatOut[i]! * normScale * drive) / denom;
    const scaled = Math.max(
      -32768,
      Math.min(32767, Math.round(compressed * 31800))
    );
    out.writeInt16LE(scaled, i * 2);
  }
  return out;
}

export async function processVoiceCommand(params: {
  wavAudio: Buffer;
  tenantName: string;
  config: BrokerConfig;
}): Promise<VoiceAssistantResult> {
  const { wavAudio, tenantName, config } = params;
  if (!config.geminiApiKey) {
    throw new Error("GEMINI_API_KEY não configurada");
  }

  const nowBr = formatBrazilNow();
  const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });

  const prompt = [
    `Você é a assistente de voz da Alô Chefia na cozinha do restaurante "${tenantName}".`,
    `Data e hora atuais (Brasília): ${nowBr}.`,
    `Escute o áudio em português brasileiro e responda SOMENTE em JSON válido no schema fornecido.`,
    `Regras:`,
    `1. "transcript": transcreva exatamente o que a pessoa disse (se estiver muito baixo ou inaudível, diga "Áudio incompreensível").`,
    `2. "intent": use "print_label" se a pessoa pedir para imprimir etiqueta(s) de produto, manipulação, validade, lote ou porção. Caso contrário use "chat".`,
    `3. Quando intent for "print_label", preencha "print":`,
    `   - "title": nome curto do alimento/item em MAIÚSCULAS (máx 36 chars).`,
    `   - "subtitle": observação curta (ex.: "REFRIGERADO", "CONGELADO"), SOMENTE se mencionada.`,
    `   - "batch": omita (não invente lote) a menos que o operador mencione.`,
    `   - "expiry": calcule a data de validade relativa a hoje no formato DD/MM/YYYY. Se o operador não informar validade, use SEMPRE +5 dias a partir de hoje.`,
    `   - "copies": número inteiro EXATO de etiquetas pedidas de 1 a 20 (padrão 1).`,
    `   - "widthMm": padrão 60.`,
    `   - "heightMm": padrão 40.`,
    `4. "replyText": resposta curta, simpática e natural em português falado (máximo 22 palavras, sem emojis e sem markdown).`,
    `   Exemplo: "Pronto! Imprimindo 3 etiquetas de frango desfiado com validade até sexta, dia 26."`,
  ].join("\n");

  const interaction = await ai.interactions.create({
    model: config.geminiModel,
    store: false,
    input: [
      { type: "text", text: prompt },
      {
        type: "audio",
        data: wavAudio.toString("base64"),
        mime_type: "audio/wav",
      },
    ],
    response_format: {
      type: "text",
      mime_type: "application/json",
      schema: {
        type: "object",
        properties: {
          transcript: { type: "string" },
          intent: { type: "string", enum: ["print_label", "chat"] },
          replyText: { type: "string" },
          print: {
            type: "object",
            properties: {
              title: { type: "string" },
              subtitle: { type: "string" },
              batch: { type: "string" },
              expiry: { type: "string" },
              copies: { type: "integer" },
              widthMm: { type: "number" },
              heightMm: { type: "number" },
            },
            required: ["title", "copies"],
          },
        },
        required: ["transcript", "intent", "replyText"],
      },
    },
  });

  const rawText = interaction.output_text?.trim();
  if (!rawText) {
    throw new Error("Gemini não retornou resposta textual");
  }

  const parsedJson = JSON.parse(rawText) as unknown;
  const parsed = VoiceDecisionSchema.parse(parsedJson);
  const printCmd =
    parsed.intent === "print_label" ? normalizePrintCommand(parsed.print) : undefined;

  let audioPcm16k: Buffer = Buffer.alloc(0);
  try {
    const ttsAi = new GoogleGenAI({
      apiKey: config.geminiApiKey,
      httpOptions: { apiVersion: "v1beta" },
    });

    const ttsInteraction = (await ttsAi.interactions.create({
      model: config.geminiTtsModel,
      store: false,
      stream: false,
      input: [
        {
          type: "user_input",
          content: [
            {
              type: "text",
              text: parsed.replyText,
              annotations: [
                {
                  type: "speech_metadata",
                  style: "cheerful, warm, clear Brazilian Portuguese kitchen assistant",
                },
              ],
            },
          ],
        },
      ],
      response_format: {
        type: "audio",
        mime_type: "audio/l16",
        sample_rate: 24000,
      },
      generation_config: {
        speech_config: [{ voice: config.geminiTtsVoice }],
      },
    } as Parameters<typeof ttsAi.interactions.create>[0])) as {
      output_audio?: { data?: string | null } | null;
    };

    const b64 = ttsInteraction.output_audio?.data;
    if (b64) {
      const raw24k = Buffer.from(b64, "base64");
      audioPcm16k = resamplePcm24kTo16kAndNormalize(raw24k);
    }
  } catch (err) {
    console.warn(
      "[VOICE] Falha no TTS (mantendo fluxo de impressão):",
      err instanceof Error ? err.message : err
    );
  }

  console.log(
    `[VOICE] "${parsed.transcript}" -> intent=${printCmd ? "print_label" : "chat"} | reply="${parsed.replyText}" | tts=${audioPcm16k.length}B`
  );

  return {
    transcript: parsed.transcript,
    intent: printCmd ? "print_label" : "chat",
    replyText: parsed.replyText,
    print: printCmd,
    audioPcm16k,
  };
}
