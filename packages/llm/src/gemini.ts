import { VivahError } from "@vivahlens/core";

/**
 * Google's Gemini API, used for judgement calls on small thumbnails: which frame of a burst to keep, what part of the day
 * a photo belongs to, what develop settings a reference look suggests. Every call asks for JSON against a schema.
 */
export interface GeminiOptions {
  apiKey: string;
  /** Default `gemini-3.5-flash-lite`; `GEMINI_MODEL` overrides. */
  model?: string;
  /** Tried in order when the model is unavailable (404) or overloaded (503) after retries. */
  fallbackModels?: string[];
  baseUrl?: string;
  fetch?: typeof fetch;
  sleep?(ms: number): Promise<void>;
  /** Per-call time limit (default 90 s). */
  timeoutMs?: number;
}

export interface ImagePart {
  mimeType: string;
  dataBase64: string;
}

/** A Gemini response schema (an OpenAPI subset with upper-case type names). */
export type JsonSchema = {
  type: "OBJECT" | "ARRAY" | "STRING" | "NUMBER" | "INTEGER" | "BOOLEAN";
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: string[];
  nullable?: boolean;
  propertyOrdering?: string[];
};

export interface JsonRequest<T> {
  system?: string;
  /** Text and images in the order they should be read; a string is text. */
  parts: (string | ImagePart)[];
  schema: JsonSchema;
  /** Checks and shapes the parsed JSON (zod `parse`, say). Throws to reject the reply. */
  validate(value: unknown): T;
  temperature?: number;
  maxOutputTokens?: number;
}

export interface GeminiUsage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  imageTokens: number;
  /** Answers that ran into the output limit (a runaway number, usually) and were retried. */
  cutOffs: number;
}

export const DEFAULT_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_FALLBACKS = ["gemini-3.1-flash-lite", "gemini-flash-lite-latest", "gemini-flash-latest"];
const BASE = "https://generativelanguage.googleapis.com/v1beta";
const MAX_ATTEMPTS = 5;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface GeminiReply {
  candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; promptTokensDetails?: { modality?: string; tokenCount?: number }[] };
  error?: { code?: number; message?: string; status?: string; details?: { reason?: string }[] };
}

export class GeminiClient {
  readonly usage: GeminiUsage = { calls: 0, inputTokens: 0, outputTokens: 0, imageTokens: 0, cutOffs: 0 };
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly base: string;
  private models: string[];
  /** Thinking is turned down for speed; a model that rejects the setting gets requests without it. */
  private thinking = true;

  constructor(private readonly opts: GeminiOptions) {
    this.fetchImpl = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? wait;
    this.base = (opts.baseUrl ?? BASE).replace(/\/$/, "");
    this.models = [opts.model ?? DEFAULT_MODEL, ...(opts.fallbackModels ?? DEFAULT_FALLBACKS)].filter((m, i, all) => all.indexOf(m) === i);
  }

  /** A client from `GEMINI_API_KEY` (and `GEMINI_MODEL`), or undefined when the key is not set. */
  static fromEnv(env: NodeJS.ProcessEnv, extra: Partial<GeminiOptions> = {}): GeminiClient | undefined {
    const apiKey = env.GEMINI_API_KEY?.trim();
    if (!apiKey) return undefined;
    return new GeminiClient({ apiKey, ...(env.GEMINI_MODEL?.trim() && { model: env.GEMINI_MODEL.trim() }), ...extra });
  }

  /** The model requests go to now. */
  get model(): string {
    return this.models[0]!;
  }

  /** Checks the key with a tiny request. */
  async check(): Promise<{ model: string }> {
    await this.json({ parts: ["Reply with ok."], schema: { type: "OBJECT", properties: { ok: { type: "BOOLEAN" } }, required: ["ok"] }, validate: (v) => v, maxOutputTokens: 256 });
    return { model: this.model };
  }

  /** One JSON answer. Retries rate limits and overload, falls back to the next model when one is unavailable. */
  async json<T>(req: JsonRequest<T>): Promise<T> {
    let lastError: VivahError | undefined;
    let nudged = false;
    for (let m = 0; m < this.models.length; m++) {
      const model = this.models[m]!;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const outcome = await this.once(model, req);
        if (outcome.kind === "ok") {
          if (m > 0) this.models = [...this.models.slice(m), ...this.models.slice(0, m)];
          return outcome.value;
        }
        lastError = outcome.error;
        if (outcome.kind === "cut-off") {
          // Schema-bound decoding at temperature 0 can lock into a runaway number ("10.000000000000002E-15000…") that
          // only ends at the output limit. A little randomness usually breaks the loop; if not, another model gets a go.
          this.usage.cutOffs++;
          if (!nudged) {
            nudged = true;
            req = { ...req, temperature: Math.max(0.5, req.temperature ?? 0), maxOutputTokens: (req.maxOutputTokens ?? 4096) * 2 };
            continue;
          }
          break;
        }
        if (outcome.kind === "retry" && attempt < MAX_ATTEMPTS) {
          await this.sleep(outcome.afterMs ?? Math.min(20_000, 1000 * 2 ** attempt));
          continue;
        }
        if (outcome.kind === "next-model" || outcome.kind === "retry") break;
        throw outcome.error;
      }
    }
    throw lastError ?? new VivahError("LLM_REQUEST_FAILED", "The model did not answer.");
  }

  private async once<T>(model: string, req: JsonRequest<T>): Promise<{ kind: "ok"; value: T } | { kind: "retry"; error: VivahError; afterMs?: number } | { kind: "next-model"; error: VivahError } | { kind: "cut-off"; error: VivahError } | { kind: "fail"; error: VivahError }> {
    const body = {
      ...(req.system && { systemInstruction: { parts: [{ text: req.system }] } }),
      contents: [{ role: "user", parts: req.parts.map((p) => (typeof p === "string" ? { text: p } : { inlineData: { mimeType: p.mimeType, data: p.dataBase64 } })) }],
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: req.schema,
        temperature: req.temperature ?? 0,
        maxOutputTokens: req.maxOutputTokens ?? 4096,
        ...(this.thinking && { thinkingConfig: { thinkingLevel: "minimal" } }),
      },
    };
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}/models/${model}:generateContent`, {
        method: "POST",
        headers: { "x-goog-api-key": this.opts.apiKey, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 90_000),
      });
    } catch (err) {
      return { kind: "retry", error: new VivahError("LLM_REQUEST_FAILED", `Could not reach the Gemini API: ${err instanceof Error ? err.message : String(err)}`, true) };
    }
    this.usage.calls++;
    const text = await res.text();
    let reply: GeminiReply = {};
    try {
      reply = JSON.parse(text) as GeminiReply;
    } catch {
      reply = {};
    }
    if (!res.ok) {
      const message = reply.error?.message ?? text.slice(0, 200);
      const reason = reply.error?.details?.find((d) => d.reason)?.reason ?? "";
      if (res.status === 429) {
        const retryAfter = Number(res.headers.get("retry-after"));
        return { kind: "retry", error: new VivahError("LLM_RATE_LIMIT", `The Gemini API is rate-limiting requests: ${message}`, true), ...(retryAfter > 0 && { afterMs: retryAfter * 1000 }) };
      }
      if (res.status === 503 || res.status >= 500) return { kind: "retry", error: new VivahError("LLM_REQUEST_FAILED", `The Gemini API is unavailable (${res.status}): ${message}`, true) };
      if (res.status === 404) return { kind: "next-model", error: new VivahError("LLM_REQUEST_FAILED", `Gemini model ${model} is not available: ${message}`) };
      if (res.status === 400 && this.thinking && /thinking|argument/i.test(message) && !/API key/i.test(message)) {
        this.thinking = false;
        return { kind: "retry", error: new VivahError("LLM_REQUEST_FAILED", message), afterMs: 0 };
      }
      if (res.status === 401 || res.status === 403 || /API key|API_KEY/i.test(`${message} ${reason}`)) return { kind: "fail", error: new VivahError("LLM_AUTH", `The Gemini API refused the key: ${message}. Check GEMINI_API_KEY.`) };
      return { kind: "fail", error: new VivahError("LLM_REQUEST_FAILED", `Gemini ${model} returned ${res.status}: ${message}`) };
    }

    const usage = reply.usageMetadata;
    this.usage.inputTokens += usage?.promptTokenCount ?? 0;
    this.usage.outputTokens += usage?.candidatesTokenCount ?? 0;
    this.usage.imageTokens += usage?.promptTokensDetails?.find((d) => d.modality === "IMAGE")?.tokenCount ?? 0;

    if (reply.promptFeedback?.blockReason) return { kind: "fail", error: new VivahError("LLM_BAD_REPLY", `Gemini declined the request (${reply.promptFeedback.blockReason}).`) };
    const candidate = reply.candidates?.[0];
    const answer = (candidate?.content?.parts ?? []).map((p) => p.text ?? "").join("");
    if (!answer) return { kind: "fail", error: new VivahError("LLM_BAD_REPLY", `Gemini gave no answer${candidate?.finishReason ? ` (${candidate.finishReason})` : ""}.`) };
    if (candidate?.finishReason === "MAX_TOKENS") return { kind: "cut-off", error: new VivahError("LLM_BAD_REPLY", "Gemini's answer was cut off at the output limit.") };
    try {
      return { kind: "ok", value: req.validate(JSON.parse(answer)) };
    } catch (err) {
      return { kind: "fail", error: new VivahError("LLM_BAD_REPLY", `Gemini's answer did not fit: ${err instanceof Error ? err.message : String(err)}`) };
    }
  }
}
