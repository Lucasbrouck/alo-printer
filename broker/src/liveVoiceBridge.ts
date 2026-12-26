import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { GoogleGenAI } from "@google/genai";
import { WebSocket, WebSocketServer } from "ws";
import type { BrokerConfig } from "./config.js";
import { verifyJwt } from "./crypto.js";
import type { AgentRecord, BrokerStore } from "./store.js";

export interface StockItem {
  id: string;
  nome: string;
  quantidade: number;
  unidade: string;
}

export interface VoicePrintToolInput {
  produto: string;
  observacao?: string;
  lote?: string;
  validade?: string;
  validadeDias?: number;
  copias?: number;
}

export type DispatchVoicePrintFn = (params: {
  agent: AgentRecord;
  tenantName: string;
  input: VoicePrintToolInput;
  reqHostHeader?: string;
  reqProto?: string;
}) => Promise<{
  jobId: string;
  copies: number;
  title: string;
  manipulatedAt: string;
  expiry: string;
}>;

function rejectUpgrade(socket: Duplex, statusLine: string): void {
  socket.write(
    `HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${statusLine.length}\r\n\r\n${statusLine}`
  );
  socket.destroy();
}

function normalizeText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function formatBrazilDateOffset(offsetDays = 0): string {
  const dt = new Date(Date.now() + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(dt);
}

function formatBrazilNow(): string {
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    weekday: "long",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date());
}

/**
 * Downsamples 24 kHz 16-bit LE mono PCM from Gemini Live to 16 kHz 16-bit LE mono PCM
 * with fixed-gain soft-knee tanh compression (avoids pumping volume between streaming chunks).
 */
function downsample24kTo16kSoftLimit(pcm24k: Buffer): Buffer {
  const inSamples = Math.floor(pcm24k.length / 2);
  if (inSamples < 2) return Buffer.alloc(0);

  const outSamples = Math.floor((inSamples * 2) / 3);
  const out = Buffer.allocUnsafe(outSamples * 2);
  const drive = 2.4;
  const denom = Math.tanh(drive);

  for (let i = 0; i < outSamples; i++) {
    const srcPos = i * 1.5;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const s0 = pcm24k.readInt16LE(idx * 2);
    const s1 = idx + 1 < inSamples ? pcm24k.readInt16LE((idx + 1) * 2) : s0;
    const val = (s0 + (s1 - s0) * frac) / 32768.0;
    const compressed = Math.tanh(val * drive) / denom;
    const scaled = Math.max(
      -32768,
      Math.min(32767, Math.round(compressed * 31500))
    );
    out.writeInt16LE(scaled, i * 2);
  }
  return out;
}

function seedDemoStock(): StockItem[] {
  return [
    { id: "frango-peito", nome: "Peito de Frango", quantidade: 18.5, unidade: "kg" },
    { id: "frango-desfiado", nome: "Frango Desfiado", quantidade: 6.0, unidade: "kg" },
    { id: "carne-file", nome: "Filé Mignon", quantidade: 12.0, unidade: "kg" },
    { id: "carne-moida", nome: "Carne Moída", quantidade: 9.5, unidade: "kg" },
    { id: "molho-verde", nome: "Molho Verde", quantidade: 4.0, unidade: "L" },
    { id: "tomate-italiano", nome: "Tomate Italiano", quantidade: 15.0, unidade: "kg" },
    { id: "queijo-mussarela", nome: "Queijo Mussarela", quantidade: 10.0, unidade: "kg" },
  ];
}

interface LiveEventLike {
  event_type?: string;
  data?: string;
  source?: string;
  text?: string;
  transcription_type?: string;
  status?: string;
  call_id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

export class LiveVoiceBridge {
  private readonly wss: WebSocketServer;
  private readonly server: Server;
  private readonly stockByTenant = new Map<string, StockItem[]>();
  private readonly activeSockets = new Set<WebSocket>();

  constructor(
    server: Server,
    private readonly store: BrokerStore,
    private readonly config: BrokerConfig,
    private readonly dispatchPrintJob: DispatchVoicePrintFn
  ) {
    this.server = server;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
    this.server.on("upgrade", this.handleUpgrade);
  }

  private getStockForTenant(tenantId: string): StockItem[] {
    let items = this.stockByTenant.get(tenantId);
    if (!items) {
      items = seedDemoStock();
      this.stockByTenant.set(tenantId, items);
    }
    return items;
  }

  private readonly handleUpgrade = (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer
  ): void => {
    const reqUrl = new URL(req.url ?? "/", "http://localhost");
    if (reqUrl.pathname !== "/ws/voice") {
      return;
    }

    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      rejectUpgrade(socket, "401 Unauthorized");
      return;
    }

    const token = authHeader.slice("Bearer ".length).trim();
    const claims = verifyJwt(token, this.config.jwtSecret);
    if (!claims) {
      rejectUpgrade(socket, "401 Unauthorized");
      return;
    }

    const agent = this.store.getAgent(claims.sub);
    if (!agent || agent.tenantId !== claims.tid || agent.revokedAt) {
      rejectUpgrade(socket, "403 Forbidden");
      return;
    }

    if (!this.config.geminiApiKey) {
      rejectUpgrade(socket, "503 Service Unavailable");
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      void this.onConnection(ws, agent, req);
    });
  };

  private sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  private async onConnection(
    ws: WebSocket,
    agent: AgentRecord,
    req: IncomingMessage
  ): Promise<void> {
    this.activeSockets.add(ws);

    const tenantName =
      this.store.listDemoTenants().find((t) => t.tenantId === agent.tenantId)?.name ??
      agent.label ??
      "Alô Chefia";

    let closed = false;
    let shouldEndAfterTurn = false;
    let modelSpeaking = false;
    let idleTimer: NodeJS.Timeout | undefined;
    let liveSession:
      | {
          send(event: Record<string, unknown>): Promise<void>;
          receive(): AsyncIterable<LiveEventLike>;
          complete(): Promise<void>;
        }
      | undefined;

    const cleanup = (reason: string, notify = false) => {
      if (closed) return;
      closed = true;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      this.activeSockets.delete(ws);
      if (notify) {
        this.sendJson(ws, { type: "voice.end", reason });
      }
      if (liveSession) {
        liveSession.complete().catch(() => {});
        liveSession = undefined;
      }
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, reason);
      }
    };

    const freshAgent = this.store.getAgent(agent.agentId) ?? agent;
    const idleTimeoutSec = freshAgent.deviceConfig?.voiceIdleTimeoutSec ?? 15;
    const defaultExpiryDays = freshAgent.deviceConfig?.defaultExpiryDays ?? 5;
    const IDLE_TIMEOUT_MS = idleTimeoutSec * 1000;
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (!closed && !modelSpeaking) {
          console.log(`[LIVE] Timeout de inatividade (${idleTimeoutSec}s) (${freshAgent.label}); encerrando sessao.`);
          cleanup("idle_timeout", true);
        } else if (!closed) {
          resetIdleTimer();
        }
      }, IDLE_TIMEOUT_MS);
    };

    ws.on("close", () => cleanup("client_closed", false));
    ws.on("error", () => cleanup("client_error", false));

    try {
      const ai = new GoogleGenAI({
        apiKey: this.config.geminiApiKey!,
        httpOptions: { apiVersion: "v1beta" },
      });

      const todayStr = formatBrazilDateOffset(0);
      const defaultExpiryStr = formatBrazilDateOffset(defaultExpiryDays);

      const systemInstruction = [
        `Você é a Cibele, assistente de voz da Alô Chefia na cozinha do restaurante "${tenantName}".`,
        `Data e hora atuais (Brasília): ${formatBrazilNow()}. Hoje: ${todayStr}. Validade padrão (+${defaultExpiryDays} dias): ${defaultExpiryStr}.`,
        `Fale SEMPRE em português brasileiro natural, rápida e objetiva (no máximo 1 frase curta por resposta).`,
        `Você pode:`,
        `- Imprimir etiquetas de validade/manipulação usando a ferramenta "imprimir_etiqueta".`,
        `- Consultar o estoque demo usando "consultar_estoque".`,
        `- Registrar entrada ou saída do estoque demo usando "movimentar_estoque".`,
        `REGRAS DE ETIQUETA (SIGA À RISCA):`,
        `1. A ÚNICA informação obrigatória que o operador precisa dizer é o NOME DO PRODUTO.`,
        `2. NUNCA peça lote, observação, data de manipulação ou validade. Só pergunte se o operador não informou o produto.`,
        `3. Data de manipulação é SEMPRE hoje (${todayStr}). Data de validade é SEMPRE +${defaultExpiryDays} dias (${defaultExpiryStr}) se o operador não informar outra.`,
        `4. ATENÇÃO À QUANTIDADE: se o operador pedir mais de uma etiqueta ("duas", "três", "cinco", etc.), passe EXATAMENTE esse número inteiro em "quantidade" ao chamar "imprimir_etiqueta". Só envie quantidade=1 se pedir uma ou não mencionar quantidade.`,
        `5. Assim que ouvir o pedido de etiqueta, chame "imprimir_etiqueta" IMEDIATAMENTE e confirme em uma frase curta dizendo a quantidade, o produto e a validade.`,
        `ESTOQUE: quando "movimentar_estoque" retornar status "ambiguo", NUNCA adivinhe — pergunte claramente qual das opções o operador quer antes de executar.`,
        `DESPEDIDA: quando o operador se despedir ("valeu", "obrigado", "tchau", "só isso", "encerrar"), dê uma despedida curtíssima e chame "encerrar_conversa".`,
      ].join("\n");

      const interaction = await ai.interactions.create({
        model: this.config.geminiLiveModel,
        store: false,
        system_instruction: systemInstruction,
        generation_config: {
          thinking_level: "minimal",
          speech_config: [{ voice: this.config.geminiLiveVoice, language: "pt-BR" }],
        },
        tools: [
          {
            type: "function",
            name: "imprimir_etiqueta",
            description: "Imprime imediatamente uma ou mais etiquetas de manipulação/validade. Manipulação é sempre hoje e validade padrão é +5 dias se omitida.",
            parameters: {
              type: "object",
              properties: {
                produto: {
                  type: "string",
                  description: "Nome curto do alimento ou preparo (ex.: PEITO DE FRANGO, MOLHO VERDE).",
                },
                quantidade: {
                  type: "integer",
                  description: "Número EXATO de etiquetas pedidas pelo operador (1 a 20). Se pediu 'duas' envie 2, 'três' envie 3; se não falou quantidade, envie 1.",
                },
                validade_dias: {
                  type: "integer",
                  description: "Validade em dias a partir de hoje, SOMENTE se o operador informar (ex.: '3 dias' -> 3). Se não falar, omita (padrão automático: 5 dias).",
                },
                validade_data: {
                  type: "string",
                  description: "Data fixa de validade no formato DD/MM/YYYY, SOMENTE se o operador informar uma data exata. Se não falar, omita.",
                },
                observacao: {
                  type: "string",
                  description: "Observação curta SOMENTE se o operador mencionar (ex.: CONGELADO, REFRIGERADO).",
                },
              },
              required: ["produto", "quantidade"],
            },
          },
          {
            type: "function",
            name: "consultar_estoque",
            description: "Consulta o saldo atual de produtos no estoque demo.",
            parameters: {
              type: "object",
              properties: {
                busca: { type: "string", description: "Parte do nome do produto (opcional)." },
              },
            },
          },
          {
            type: "function",
            name: "movimentar_estoque",
            description: "Registra entrada ou saída de um produto no estoque demo. Se houver mais de um produto parecido, retorna status='ambiguo' para você confirmar com o operador.",
            parameters: {
              type: "object",
              properties: {
                tipo: { type: "string", enum: ["entrada", "saida"] },
                produto: { type: "string", description: "Nome ou termo do produto." },
                quantidade: { type: "number", description: "Quantidade positiva." },
              },
              required: ["tipo", "produto", "quantidade"],
            },
          },
          {
            type: "function",
            name: "encerrar_conversa",
            description: "Encerra a sessão de voz ao vivo após o operador se despedir.",
            parameters: {
              type: "object",
              properties: {},
            },
          },
        ],
      } as Parameters<typeof ai.interactions.create>[0]) as { id: string };

      liveSession = (await ai.interactions.connect(interaction.id, {
        api_version: "v1beta",
      })) as unknown as NonNullable<typeof liveSession>;

      if (closed) {
        cleanup("client_closed_during_connect", false);
        return;
      }

      console.log(`[LIVE] Sessao aberta para "${agent.label}" (${interaction.id.slice(0, 14)}...)`);
      this.sendJson(ws, { type: "voice.ready" });
      resetIdleTimer();

      ws.on("message", (raw, isBinary) => {
        if (closed || !liveSession) return;
        if (isBinary) {
          const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
          if (buf.length < 2) return;
          liveSession
            .send({
              event_type: "input.audio.append",
              data: buf.toString("base64"),
            })
            .catch(() => {});
          return;
        }
        try {
          const msg = JSON.parse(raw.toString("utf8")) as { type?: string };
          if (msg.type === "voice.end") {
            cleanup("client_ended", true);
          }
        } catch {
          // Ignore malformed text frames
        }
      });

      const userTranscriptBuf: string[] = [];
      const modelTranscriptBuf: string[] = [];
      const reqHostHeader = req.headers.host;
      const reqProto =
        (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0]?.trim() ||
        "http";

      for await (const ev of liveSession.receive()) {
        if (closed) break;

        switch (ev.event_type) {
          case "output.audio.start": {
            modelSpeaking = true;
            this.sendJson(ws, { type: "voice.speaking", active: true });
            resetIdleTimer();
            break;
          }

          case "output.audio.append": {
            if (ev.data && ws.readyState === WebSocket.OPEN) {
              const pcm24k = Buffer.from(ev.data, "base64");
              const pcm16k = downsample24kTo16kSoftLimit(pcm24k);
              // Send in <= 2048-byte frames so ESP32 WebSocketsClient handles them effortlessly
              for (let off = 0; off < pcm16k.length; off += 2048) {
                if (ws.readyState !== WebSocket.OPEN) break;
                const slice = pcm16k.subarray(off, Math.min(off + 2048, pcm16k.length));
                ws.send(slice, { binary: true });
              }
            }
            resetIdleTimer();
            break;
          }

          case "output.audio.stop": {
            modelSpeaking = false;
            this.sendJson(ws, { type: "voice.speaking", active: false });
            resetIdleTimer();
            if (shouldEndAfterTurn) {
              setTimeout(() => cleanup("completed", true), 300);
            }
            break;
          }

          case "interaction.status_update": {
            if (ev.status === "idle") {
              modelSpeaking = false;
              this.sendJson(ws, { type: "voice.speaking", active: false });
              resetIdleTimer();
              if (shouldEndAfterTurn) {
                setTimeout(() => cleanup("completed", true), 300);
              }
            }
            break;
          }

          case "output.transcript.delta": {
            if (!ev.text) break;
            if (ev.text.trim().length > 0) resetIdleTimer();
            if (ev.source === "user") {
              userTranscriptBuf.push(ev.text);
              this.sendJson(ws, {
                type: "voice.transcript",
                source: "user",
                text: userTranscriptBuf.join("").slice(-140),
              });
            } else if (ev.source === "model") {
              modelTranscriptBuf.push(ev.text);
              this.sendJson(ws, {
                type: "voice.transcript",
                source: "model",
                text: modelTranscriptBuf.join("").slice(-180),
              });
            }
            break;
          }

          case "output.transcript.stop": {
            if (ev.source === "user") userTranscriptBuf.length = 0;
            if (ev.source === "model") modelTranscriptBuf.length = 0;
            break;
          }

          case "function_call": {
            if (!ev.call_id || !ev.name) break;
            resetIdleTimer();
            const args = ev.arguments ?? {};
            const result = await this.executeTool({
              name: ev.name,
              args,
              agent: freshAgent,
              tenantName,
              reqHostHeader,
              reqProto,
              ws,
              onEnd: () => {
                shouldEndAfterTurn = true;
              },
            });
            await liveSession.send({
              event_type: "function_result",
              call_id: ev.call_id,
              name: ev.name,
              is_error: false,
              result,
            });
            break;
          }

          default:
            break;
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Erro na sessao Gemini Live";
      console.error("[LIVE] Erro na sessao:", msg);
      this.sendJson(ws, { type: "voice.error", error: msg });
      cleanup("error", true);
    }
  }

  private async executeTool(params: {
    name: string;
    args: Record<string, unknown>;
    agent: AgentRecord;
    tenantName: string;
    reqHostHeader?: string;
    reqProto?: string;
    ws: WebSocket;
    onEnd: () => void;
  }): Promise<Record<string, unknown>> {
    const { name, args, agent, tenantName, reqHostHeader, reqProto, ws, onEnd } = params;
    const stock = this.getStockForTenant(agent.tenantId);

    if (name === "imprimir_etiqueta") {
      console.log(`[LIVE TOOL] imprimir_etiqueta args=${JSON.stringify(args)}`);
      const produto = String(args.produto ?? "ETIQUETA").trim();
      const rawQty = args.quantidade ?? args.copias ?? 1;
      const copias = Math.max(1, Math.min(20, Math.round(Number(rawQty) || 1)));
      const rawDays = Number(args.validade_dias ?? args.validadeDias);
      const validadeDias =
        Number.isFinite(rawDays) && rawDays >= 1 ? Math.round(rawDays) : undefined;
      const validade = args.validade_data
        ? String(args.validade_data)
        : args.validade
          ? String(args.validade)
          : undefined;
      const job = await this.dispatchPrintJob({
        agent,
        tenantName,
        reqHostHeader,
        reqProto,
        input: {
          produto,
          observacao: args.observacao ? String(args.observacao) : undefined,
          validade,
          validadeDias,
          copias,
        },
      });
      const summary = `Imprimindo ${job.copies}x ${job.title}`;
      console.log(
        `[LIVE TOOL] imprimir_etiqueta -> ${summary} (MANIP ${job.manipulatedAt} | VAL ${job.expiry}) (#${job.jobId.slice(0, 8)})`
      );
      this.sendJson(ws, { type: "voice.tool", name, summary });
      return {
        status: "ok",
        jobId: job.jobId,
        produto: job.title,
        quantidade: job.copies,
        manipulacao: job.manipulatedAt,
        validade: job.expiry,
      };
    }

    if (name === "consultar_estoque") {
      const busca = normalizeText(String(args.busca ?? ""));
      const matches = busca
        ? stock.filter((item) => normalizeText(item.nome).includes(busca))
        : stock;
      console.log(`[LIVE TOOL] consultar_estoque("${busca}") -> ${matches.length} itens`);
      return {
        status: "ok",
        itens: matches.map((i) => ({
          nome: i.nome,
          saldo: i.quantidade,
          unidade: i.unidade,
        })),
      };
    }

    if (name === "movimentar_estoque") {
      const tipo = args.tipo === "entrada" ? "entrada" : "saida";
      const termo = normalizeText(String(args.produto ?? ""));
      const quantidade = Math.max(0.01, Number(args.quantidade ?? 0) || 0);

      const exact = stock.filter((item) => normalizeText(item.nome) === termo);
      const matches =
        exact.length === 1
          ? exact
          : stock.filter((item) => normalizeText(item.nome).includes(termo));

      if (matches.length === 0) {
        return {
          status: "nao_encontrado",
          mensagem: "Produto não encontrado no estoque demo.",
          opcoes_disponiveis: stock.map((i) => i.nome),
        };
      }
      if (matches.length > 1) {
        console.log(
          `[LIVE TOOL] movimentar_estoque AMBIGUO ("${termo}") -> ${matches.map((m) => m.nome).join(", ")}`
        );
        return {
          status: "ambiguo",
          mensagem: "Mais de um produto encontrado. Pergunte ao operador qual deles.",
          opcoes: matches.map((i) => `${i.nome} (${i.quantidade} ${i.unidade})`),
        };
      }

      const item = matches[0]!;
      const anterior = item.quantidade;
      item.quantidade =
        tipo === "entrada"
          ? Math.round((item.quantidade + quantidade) * 100) / 100
          : Math.max(0, Math.round((item.quantidade - quantidade) * 100) / 100);

      const summary = `${tipo === "entrada" ? "+" : "-"}${quantidade}${item.unidade} ${item.nome} (${item.quantidade}${item.unidade})`;
      console.log(`[LIVE TOOL] movimentar_estoque -> ${summary}`);
      this.sendJson(ws, { type: "voice.tool", name, summary });
      return {
        status: "ok",
        tipo,
        produto: item.nome,
        quantidade,
        unidade: item.unidade,
        saldo_anterior: anterior,
        saldo_atual: item.quantidade,
      };
    }

    if (name === "encerrar_conversa") {
      onEnd();
      return { status: "ok", mensagem: "Encerrando sessão." };
    }

    return { status: "erro", mensagem: `Ferramenta desconhecida: ${name}` };
  }

  close(): void {
    for (const ws of this.activeSockets) {
      try {
        ws.close(1001, "Server shutting down");
      } catch {
        // Ignore close errors
      }
    }
    this.activeSockets.clear();
    this.wss.close();
  }
}
