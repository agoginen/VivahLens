import { describe, expect, it } from "vitest";
import { GeminiClient } from "./gemini.js";
import { judgeFrames, labelSegments, proposeFrameSettings, proposeStyle, qualityVerdict, sanitizeAdjustments } from "./prompts.js";

type Sent = { model: string; body: { contents: { parts: unknown[] }[]; generationConfig: Record<string, unknown> } };

/** A fake Gemini: records requests and answers from a script; `answer` becomes the JSON text of the reply. */
function fakeGemini(script: (sent: Sent, n: number) => { status?: number; answer?: unknown; finish?: string; error?: { message: string; status?: string }; headers?: Record<string, string> }) {
  const sent: Sent[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const model = /models\/([^:]+):generateContent/.exec(String(url))![1]!;
    const s: Sent = { model, body: JSON.parse(init?.body as string) };
    sent.push(s);
    const reply = script(s, sent.length);
    if (reply.error) return new Response(JSON.stringify({ error: { code: reply.status ?? 400, ...reply.error } }), { status: reply.status ?? 400, headers: reply.headers });
    const text = typeof reply.answer === "string" ? reply.answer : JSON.stringify(reply.answer);
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: reply.finish ?? "STOP" }], usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 40, promptTokensDetails: [{ modality: "IMAGE", tokenCount: 1107 }] } }), { status: 200 });
  }) as typeof fetch;
  return { fetchImpl, sent };
}

const img = (n = 1) => ({ mimeType: "image/jpeg", dataBase64: Buffer.from(`img${n}`).toString("base64") });
const client = (fetchImpl: typeof fetch, extra = {}) => new GeminiClient({ apiKey: "k", fetch: fetchImpl, sleep: async () => undefined, ...extra });

describe("GeminiClient", () => {
  it("sends schema-bound requests with the key in a header and counts tokens", async () => {
    const { fetchImpl, sent } = fakeGemini(() => ({ answer: { ok: true } }));
    const c = client(fetchImpl);
    expect(await c.check()).toEqual({ model: "gemini-3.5-flash-lite" });
    expect(sent[0]!.body.generationConfig).toMatchObject({ responseMimeType: "application/json", temperature: 0, thinkingConfig: { thinkingLevel: "minimal" } });
    expect(c.usage).toEqual({ calls: 1, inputTokens: 1200, outputTokens: 40, imageTokens: 1107, cutOffs: 0 });
  });

  it("retries rate limits and overload, then falls back to the next model and stays on it", async () => {
    const { fetchImpl, sent } = fakeGemini((s, n) => {
      if (s.model === "gemini-3.5-flash-lite") return n === 1 ? { status: 429, error: { message: "quota" }, headers: { "retry-after": "1" } } : { status: 503, error: { message: "high demand" } };
      return { answer: { ok: true } };
    });
    const c = client(fetchImpl);
    await c.check();
    expect(sent.filter((s) => s.model === "gemini-3.5-flash-lite")).toHaveLength(5);
    expect(sent.at(-1)!.model).toBe("gemini-3.1-flash-lite");
    expect(c.model).toBe("gemini-3.1-flash-lite");
    await c.check();
    expect(sent.at(-1)!.model).toBe("gemini-3.1-flash-lite");
    expect(sent).toHaveLength(7);
  });

  it("drops the thinking setting when a model rejects it, and explains a bad key", async () => {
    const { fetchImpl, sent } = fakeGemini((s) => (s.body.generationConfig.thinkingConfig ? { status: 400, error: { message: "Request contains an invalid argument." } } : { answer: { ok: true } }));
    const c = client(fetchImpl);
    await c.check();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body.generationConfig.thinkingConfig).toBeUndefined();

    const bad = client(fakeGemini(() => ({ status: 400, error: { message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" } })).fetchImpl);
    await expect(bad.check()).rejects.toThrow(/refused the key/);
  });

  it("rejects an answer that does not fit the schema", async () => {
    const c = client(fakeGemini(() => ({ answer: { frames: "nope" } })).fetchImpl);
    await expect(judgeFrames(c, { eventType: "wedding", frames: [{ id: "p1", image: img() }], groups: [] })).rejects.toThrow(/did not fit/);
  });

  it("breaks a runaway answer by retrying once with some temperature, then moves to the next model", async () => {
    const runaway = '{"ok": 10.000000000000002E-15000000000000000000000';
    const { fetchImpl, sent } = fakeGemini((_s, n) => (n === 1 ? { answer: runaway, finish: "MAX_TOKENS" } : { answer: { ok: true } }));
    const c = client(fetchImpl);
    await c.check();
    expect(sent).toHaveLength(2);
    expect(sent[0]!.body.generationConfig).toMatchObject({ temperature: 0, maxOutputTokens: 256 });
    expect(sent[1]!.body.generationConfig).toMatchObject({ temperature: 0.5, maxOutputTokens: 512 });
    expect(c.usage.cutOffs).toBe(1);

    // Model A runs away twice; model B answers: the answer comes from B and the client stays on B.
    const twice = fakeGemini((s) => (s.model === "gemini-3.5-flash-lite" ? { answer: runaway, finish: "MAX_TOKENS" } : { answer: { ok: true } }));
    const d = client(twice.fetchImpl);
    await d.check();
    expect(twice.sent.map((s) => s.model)).toEqual(["gemini-3.5-flash-lite", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]);
    expect(d.usage.cutOffs).toBe(2);
    expect(d.model).toBe("gemini-3.1-flash-lite");

    const stuck = fakeGemini(() => ({ answer: runaway, finish: "MAX_TOKENS" }));
    await expect(client(stuck.fetchImpl).check()).rejects.toThrow(/cut off/);
    expect(stuck.sent).toHaveLength(2 + 3);
  });
});

describe("prompts", () => {
  it("judgeFrames asks for whole-number scores and the subject, labels every frame, lists the groups and keeps only answers about frames it asked for", async () => {
    const { fetchImpl, sent } = fakeGemini(() => ({
      answer: {
        frames: [
          { id: "p1", subject: "people", sharpSubject: 90, eyesOpen: 100, expression: 80, composition: 70, technicalIssue: null, unusable: false },
          { id: "p2", subject: "detail", sharpSubject: 20, eyesOpen: 10, expression: 30, composition: 70, technicalIssue: "motion blur", unusable: true },
          { id: "p9", sharpSubject: 100, eyesOpen: 100, expression: 100, composition: 100, unusable: false },
        ],
        keep: [{ group: "g1", frame: "p1" }, { group: "g1", frame: "p9" }, { group: "zz", frame: "p1" }],
      },
    }));
    const out = await judgeFrames(client(fetchImpl), { eventType: "wedding", frames: [{ id: "p1", image: img(1) }, { id: "p2", image: img(2) }], groups: [{ id: "g1", frames: ["p1", "p2"] }] });
    const parts = sent[0]!.body.contents[0]!.parts as ({ text?: string } | { inlineData?: unknown })[];
    expect(parts.filter((p) => "inlineData" in p)).toHaveLength(2);
    expect(parts.map((p) => ("text" in p ? p.text : "")).join("\n")).toMatch(/Group g1: p1, p2/);
    const schema = sent[0]!.body.generationConfig.responseSchema as { properties: { frames: { items: { properties: Record<string, { type: string; enum?: string[] }> } } } };
    expect(schema.properties.frames.items.properties.sharpSubject.type).toBe("INTEGER");
    expect(schema.properties.frames.items.properties.subject.enum).toContain("detail");
    expect(out.frames.map((f) => f.id)).toEqual(["p1", "p2"]);
    expect(out.frames[0]).toEqual({ id: "p1", subject: "people", sharpSubject: 0.9, eyesOpen: 1, expression: 0.8, composition: 0.7, unusable: false });
    expect(out.frames[1]).toMatchObject({ subject: "detail", sharpSubject: 0.2, technicalIssue: "motion blur", unusable: true });
    expect([...out.keep]).toEqual([["g1", "p1"]]);
  });

  it("labelSegments only accepts the allowed labels", async () => {
    const c = client(fakeGemini(() => ({ answer: { parts: [{ index: 0, label: "Haldi" }, { index: 1, label: "Lunch" }, { index: 2, label: "Other" }] } })).fetchImpl);
    const out = await labelSegments(c, { eventType: "wedding", labels: ["Haldi", "Pheras"], segments: [0, 1, 2].map((i) => ({ index: i, when: "10:00–11:00", samples: [img(i)] })) });
    expect([...out]).toEqual([[0, "Haldi"], [2, "Other"]]);
  });

  it("sanitizeAdjustments clamps, rounds and drops what should not be there", () => {
    expect(sanitizeAdjustments({ exposure: 7.123, contrast: -250, shadows: 0, whiteBalance: { tempK: 100, tint: 4.6 }, hsl: { orange: { luminance: 12.4, hue: 0 }, pink: { hue: 5 } }, grain: { amount: 0 }, vignette: { amount: -20, midpoint: 150 }, nonsense: 1 })).toEqual({
      exposure: 5,
      contrast: -100,
      whiteBalance: { tint: 5 },
      hsl: { orange: { luminance: 12 } },
      vignette: { amount: -20, midpoint: 100 },
    });
    expect(sanitizeAdjustments(null)).toEqual({});
  });

  it("proposeStyle keeps the look but never a frame's exposure or white balance; proposeFrameSettings layers onto the base", async () => {
    const { fetchImpl } = fakeGemini((s) => {
      const text = JSON.stringify(s.body.contents[0]!.parts);
      if (text.includes("colourist")) return { answer: { description: "Warm, soft film.", settings: { exposure: 0.5, whiteBalance: { tempK: 6000 }, contrast: -10, shadows: 20, grain: { amount: 15, size: 25, roughness: 50 } } } };
      if (text.includes("fixed balance")) return { answer: { exposure: 0.1, whiteBalanceShift: { kelvin: -200, tint: 0 } } };
      if (text.includes("leave it")) return { answer: { exposure: 0.1, whiteBalanceShift: { kelvin: 0, tint: 0 }, highlights: -10 } };
      return { answer: { exposure: 0.35, whiteBalanceShift: { kelvin: 300, tint: 3 }, highlights: -30, contrast: 99, notes: "lift" } };
    });
    const c = client(fetchImpl);
    const style = await proposeStyle(c, { references: [img(1), img(2)] });
    expect(style).toEqual({ description: "Warm, soft film.", adjustments: { contrast: -10, shadows: 20, grain: { amount: 15, size: 25, roughness: 50 } } });
    // The model answers with a move from the camera's balance, which the recipe keeps as a shift: no invented Kelvin.
    const frame = await proposeFrameSettings(c, { frame: img(3), references: [img(1)], base: style.adjustments, description: style.description });
    expect(frame).toEqual({ contrast: 99, shadows: 20, grain: { amount: 15, size: 25, roughness: 50 }, exposure: 0.35, whiteBalance: { shiftK: 300, shiftTint: 3 }, highlights: -30 });
    // A photographer's fixed custom balance in the base stays, with the frame's shift beside it.
    const fixed = await proposeFrameSettings(c, { frame: img(3), references: [img(1)], base: { whiteBalance: { tempK: 5200, tint: 10 } }, description: "fixed balance" });
    expect(fixed.whiteBalance).toEqual({ tempK: 5200, tint: 10, shiftK: -200 });
    // No move wanted: no white balance in the recipe at all, which the sidecar writes as "As Shot".
    const kept = await proposeFrameSettings(c, { frame: img(3), references: [img(1)], base: {}, description: "leave it" });
    expect(kept).toEqual({ exposure: 0.1, highlights: -10 });
  });

  it("asks for a crop only when the photographer crops, and passes a sane one back for fitting", async () => {
    const { fetchImpl, sent } = fakeGemini((s) => {
      const schema = s.body.generationConfig.responseSchema as { properties: Record<string, unknown> };
      return { answer: { exposure: 0.2, whiteBalanceShift: { kelvin: 0, tint: 0 }, ...("crop" in schema.properties && { crop: { left: 0.1, top: 0.05, width: 0.7, height: 0.9 } }) } };
    });
    const c = client(fetchImpl);
    const plain = await proposeFrameSettings(c, { frame: img(3), references: [], base: {}, description: "x" });
    expect(plain.cropWanted).toBeUndefined();
    expect((sent[0]!.body.generationConfig.responseSchema as { properties: Record<string, unknown> }).properties.crop).toBeUndefined();
    const cropped = await proposeFrameSettings(c, { frame: img(3), references: [], base: {}, description: "x", crop: { name: "4:5" } });
    expect(cropped.cropWanted).toEqual({ x: 0.1, y: 0.05, width: 0.7, height: 0.9 });
    expect(JSON.stringify(sent[1]!.body.contents[0]!.parts)).toMatch(/usually crops to 4:5/);
  });

  it("qualityVerdict returns a bounded score and known issues", async () => {
    const c = client(fakeGemini(() => ({ answer: { styleMatch: 140, issues: ["skin", "bogus"], retouch: true, note: "soften" } })).fetchImpl);
    expect(await qualityVerdict(c, { after: img(), references: [img(2)] })).toEqual({ styleMatch: 100, issues: ["skin"], retouch: true, note: "soften" });
  });
});
