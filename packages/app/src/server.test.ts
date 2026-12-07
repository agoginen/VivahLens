import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import jpeg from "jpeg-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findXmpPacket, insertXmpPacket } from "@vivahlens/ingest";
import { GeminiClient } from "@vivahlens/llm";
import { RekognitionClient } from "@vivahlens/rekognition";
import { loadJob, workingName } from "./job.js";
import { defaultOutput, startServer, type RunningServer } from "./server.js";

/** A JPEG with a brightness ramp (left to right, reversed, top to bottom, or split half and half so its hash differs) plus fine noise (sharp) or none (blurry), tinted by `tint`. */
function photo(opts: { noise: number; seed?: number; tint?: [number, number, number]; size?: number; reverse?: boolean; split?: boolean; vertical?: boolean }): Buffer {
  const size = opts.size ?? 256;
  let seed = opts.seed ?? 1;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 31 - 1);
  const [tr, tg, tb] = opts.tint ?? [1, 1, 1];
  const data = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const reversed = opts.split ? y >= size / 2 : opts.reverse;
      const along = opts.vertical ? y : x;
      const ramp = 40 + ((reversed ? size - 1 - along : along) / (size - 1)) * 170;
      const n = rand() * opts.noise;
      const i = (y * size + x) * 4;
      data[i] = Math.max(0, Math.min(255, (ramp + n) * tr));
      data[i + 1] = Math.max(0, Math.min(255, (ramp + n) * tg));
      data[i + 2] = Math.max(0, Math.min(255, (ramp + n) * tb));
      data[i + 3] = 255;
    }
  }
  return Buffer.from(jpeg.encode({ data, width: size, height: size }, 92).data);
}

/** A scripted Rekognition: one face per photo except the rings frame; CAM-A photos share one person, CAM-B photos another. */
function fakeRekognition() {
  const calls: string[] = [];
  const indexed = new Set<string>();
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const target = (init?.headers as Record<string, string>)["x-amz-target"]!.replace("RekognitionService.", "");
    const body = JSON.parse(init?.body as string) as Record<string, string>;
    calls.push(target);
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    if (target === "IndexFaces") {
      // p4 is the rings close-up: nobody in it.
      if (/p0?4$/.test(body.ExternalImageId!)) return json({ FaceRecords: [] });
      const faceId = `face-${body.ExternalImageId}`;
      indexed.add(faceId);
      return json({ FaceRecords: [{ Face: { FaceId: faceId, ExternalImageId: body.ExternalImageId }, FaceDetail: { BoundingBox: { Left: 0.3, Top: 0.2, Width: 0.2, Height: 0.3 }, Confidence: 99.9, EyesOpen: { Value: true, Confidence: 98 }, Quality: { Brightness: 60, Sharpness: 70 }, Pose: { Yaw: 3 }, AgeRange: { Low: 24, High: 32 }, Gender: { Value: /p0?[123]$/.test(body.ExternalImageId!) ? "Female" : "Male", Confidence: 99 } } }] });
    }
    if (target === "SearchFaces") {
      // The same camera group means the same person in this test dump (p1–p3 are CAM-A, p5–p6 CAM-B).
      const who = (faceId: string) => (/p0?[123]$/.test(faceId) ? "A" : "B");
      const matches = [...indexed].filter((f) => f !== body.FaceId && who(f) === who(body.FaceId!)).map((f) => ({ Similarity: 97, Face: { FaceId: f } }));
      return json({ FaceMatches: matches });
    }
    if (target === "SearchFacesByImage") {
      // Any picture handed in "shows" the CAM-A person.
      return json({ FaceMatches: [...indexed].filter((f) => /p0?[123]$/.test(f)).map((f) => ({ Similarity: 95, Face: { FaceId: f } })) });
    }
    return json({});
  }) as typeof fetch;
  return { client: new RekognitionClient({ region: "us-east-1", credentials: { accessKeyId: "a", secretAccessKey: "b" }, fetch: fetchImpl, sleep: async () => undefined }), calls };
}

/** A scripted Gemini: answers each kind of request plausibly from the prompt text; a tiny image means "blurry". */
function fakeGemini() {
  const kinds: string[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string) as { contents: { parts: ({ text?: string } | { inlineData?: { data: string } })[] }[] };
    const parts = body.contents[0]!.parts;
    const text = parts.map((p) => ("text" in p ? p.text : "")).join("\n");
    const images = parts.filter((p): p is { inlineData: { data: string } } => "inlineData" in p);
    let answer: unknown;
    if (text.includes("culling a shoot")) {
      kinds.push("judge");
      const ids = [...text.matchAll(/Frame (p\d+):/g)].map((m) => m[1]!);
      const groups = [...text.matchAll(/Group (g\d+): ([^\n]+)/g)].map((m) => ({ group: m[1]!, frame: m[2]!.split(", ")[0]! }));
      // A flat, noiseless frame compresses to a much smaller JPEG: that is the "blurry" one. The frame with no face is the rings.
      const frames = ids.map((id, i) => {
        const blurry = images[i]!.inlineData.data.length < 6000;
        return { id, subject: /p0?4$/.test(id) ? "detail" : "people", sharpSubject: blurry ? 10 : 90, eyesOpen: 100, expression: 80, composition: 70, technicalIssue: blurry ? "missed focus" : null, unusable: blurry };
      });
      answer = { frames, keep: groups };
    } else if (text.includes("Name each part")) {
      kinds.push("segments");
      answer = { parts: [...text.matchAll(/Part (\d+) \(/g)].map((m) => ({ index: Number(m[1]), label: "Pheras" })) };
    } else if (text.includes("Lightroom colourist")) {
      kinds.push("style");
      answer = { description: "Warm, soft, lifted shadows.", settings: { contrast: -8, shadows: 18, whiteBalance: { tempK: 9000 }, grain: { amount: 10, size: 25, roughness: 50 } } };
    } else if (text.includes("Photo to finish")) {
      kinds.push("frame");
      answer = { exposure: 0.3, whiteBalanceShift: { kelvin: 300, tint: 4 }, highlights: -20, shadows: 25, notes: "warm it up" };
    } else if (text.includes("just finished to match")) {
      kinds.push("qc");
      answer = { styleMatch: 82, issues: [], retouch: false, note: "fine" };
    } else {
      kinds.push("other");
      answer = { ok: true };
    }
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1000 * Math.max(1, images.length), candidatesTokenCount: 50 } }), { status: 200 });
  }) as typeof fetch;
  return { client: new GeminiClient({ apiKey: "k", fetch: fetchImpl, sleep: async () => undefined }), kinds };
}

const root = mkdtempSync(path.join(tmpdir(), "vivah-app-"));
const dump = path.join(root, "Card dump");
const refs = path.join(root, "refs");
const studio = path.join(root, "studio");
let server: RunningServer;
let base: string;
let token: string;
const rek = fakeRekognition();
const llm = fakeGemini();

const api = async (method: string, route: string, body?: unknown) => {
  // The first request to a freshly started server can be refused while the whole suite is loading the machine; try again.
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`${base}${route}${route.includes("?") ? "&" : "?"}t=${token}`, { method, ...(body !== undefined && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
      return { status: res.status, body: (await res.json()) as any };
    } catch (err) {
      if (attempt >= 3) throw err;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
};

const until = async (check: () => Promise<boolean>, what: string, ms = 60_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${what}`);
};

beforeAll(async () => {
  mkdirSync(path.join(dump, "CAM-A"), { recursive: true });
  mkdirSync(path.join(dump, "CAM-B"), { recursive: true });
  mkdirSync(refs, { recursive: true });
  writeFileSync(path.join(dump, "CAM-A", "a1.jpg"), photo({ noise: 50, seed: 1 }));
  writeFileSync(path.join(dump, "CAM-A", "a2.jpg"), photo({ noise: 50, seed: 2, reverse: true }));
  writeFileSync(path.join(dump, "CAM-A", "a3-blurry.jpg"), photo({ noise: 0 }));
  // A rings close-up: sharp, nobody in it. Must never be cut for "not being a VIP".
  writeFileSync(path.join(dump, "CAM-A", "rings.jpg"), photo({ noise: 70, seed: 7, vertical: true, tint: [1, 0.9, 0.8] }));
  writeFileSync(path.join(dump, "CAM-B", "b1.jpg"), photo({ noise: 90, seed: 3, tint: [0.8, 0.85, 1], split: true }));
  writeFileSync(path.join(dump, "CAM-B", "b1-burst.jpg"), photo({ noise: 60, seed: 4, tint: [0.8, 0.85, 1], split: true }));
  writeFileSync(path.join(dump, "notes.txt"), "ignored");
  for (let i = 0; i < 3; i++) writeFileSync(path.join(refs, `ref${i}.jpg`), photo({ noise: 40, seed: 10 + i, tint: [1.1, 1, 0.8] }));
  server = await startServer({ port: 0, env: { VIVAHLENS_HOME: studio }, studioDir: studio, services: { rekognition: rek.client, llm: llm.client }, skipChecks: true });
  const url = new URL(server.url);
  base = `${url.protocol}//${url.host}`;
  token = url.searchParams.get("t")!;
}, 60_000);

afterAll(async () => {
  await server?.close();
  rmSync(root, { recursive: true, force: true });
});

describe("the five steps through the server", () => {
  it("refuses requests without the token or from another host", async () => {
    expect((await fetch(`${base}/api/state`)).status).toBe(401);
    // fetch() will not send a foreign Host header, so this goes through http.request.
    const foreignHost = await new Promise<number>((resolve, reject) => {
      const url = new URL(`${base}/api/state?t=${token}`);
      http.get({ host: url.hostname, port: url.port, path: `${url.pathname}${url.search}`, headers: { host: "evil.example:80" } }, (res) => (res.resume(), resolve(res.statusCode ?? 0))).on("error", reject);
    });
    expect(foreignHost).toBe(403);
    expect((await fetch(`${base}/`)).status).toBe(401);
  });

  it("reads the dump and groups people, learns a style, culls with the model, hands off to Lightroom, takes the export back and delivers", async () => {
    const start = await api("GET", "/api/state");
    expect(start.body.job).toBeNull();
    expect(start.body.services.aws).toMatchObject({ configured: true });
    expect(start.body.services.imagen).toMatchObject({ configured: false });

    // Step 1
    const created = await api("POST", "/api/job", { eventType: "wedding", input: dump });
    expect(created.status).toBe(202);
    expect(created.body.job.output).toBe(defaultOutput(dump));
    await until(async () => (await api("GET", "/api/state")).body.job.phase === "scanned", "the scan", 90_000);
    let s = (await api("GET", "/api/state")).body;
    expect(s.job.counts.raw).toBe(6);
    expect(s.job.failure).toBeUndefined();
    expect(s.job.faces).toMatchObject({ available: true, detected: 5 });
    expect(rek.calls.filter((c) => c === "IndexFaces")).toHaveLength(6);
    expect(rek.calls.filter((c) => c === "SearchFaces")).toHaveLength(5);

    // Step 2: two people, most photographed first, neutral names with a suggested role from the faces (ages 24–32, one woman, one man).
    expect(s.job.people.map((p: any) => [p.label, p.level, p.count, p.suggestion, p.age, p.gender])).toEqual([
      ["Person 1", "L1", 3, { label: "Bride", level: "L1" }, 28, "female"],
      ["Person 2", "L1", 2, { label: "Groom", level: "L1" }, 28, "male"],
    ]);
    expect(existsSync(path.join(s.job.output, ".vivahlens", "faces", "person1.jpg"))).toBe(true);
    expect(s.job.people[0].samples.map((x: any) => x.photoId).sort()).toEqual(["p1", "p2", "p3"]);
    expect(existsSync(path.join(s.job.output, ".vivahlens", "faces", "person1-s2.jpg"))).toBe(true);
    // The dump has one body (the test photos carry no camera data), so there is nothing to line up.
    expect(s.job.cameras).toEqual([]);
    const photos = (await api("GET", "/api/photos")).body.photos as any[];
    expect(photos.find((p) => p.name === "CAM-B/b1.jpg").people).toEqual(["person2"]);
    expect((await api("POST", "/api/people", { people: [{ id: "person2", label: "Groom's mother", level: "L2" }] })).status).toBe(200);
    expect((await api("GET", "/api/state")).body.job.people[1]).toMatchObject({ label: "Groom's mother", level: "L2" });

    // Not the same person: one face leaves a card; merging puts it back.
    const split = await api("POST", "/api/people/split", { personId: "person1", photoId: "p3" });
    expect(split.body.job.people.map((p: any) => [p.id, p.count])).toEqual([["person1", 2], ["person2", 2], ["person3", 1]]);
    expect((await api("GET", "/api/photos")).body.photos.find((p: any) => p.id === "p3").people).toEqual(["person3"]);
    const merged = await api("POST", "/api/people/merge", { ids: ["person1", "person3"] });
    expect(merged.body.job.people.map((p: any) => [p.id, p.count])).toEqual([["person1", 3], ["person2", 2]]);
    // Finding someone from a photo: the fake matches the CAM-A faces, which are person1's; the card takes the name given.
    const found = await api("POST", "/api/people/find", { file: path.join(dump, "CAM-A", "a1.jpg"), label: "Priya" });
    expect(found.status).toBe(200);
    expect(found.body).toMatchObject({ id: "person1", count: 3 });
    expect(found.body.state.job.people[0]).toMatchObject({ label: "Priya", fromPhoto: true });
    expect(rek.calls).toContain("SearchFacesByImage");

    // How much to keep: the preview before the run, and a target that scales the shares.
    const before = (await api("GET", "/api/state")).body.keepPreview;
    expect(before).toMatchObject({ total: { details: 1 }, kept: { L1: before.total.L1, details: 1 } });
    const tooLow = await api("POST", "/api/keep", { target: 1 });
    expect(tooLow.body.preview.unmet).toMatch(/cannot be met/);
    expect(tooLow.body.preview.share).toEqual({ L2: 0, L3: 0, guest: 0 });
    const everything = await api("POST", "/api/keep", { target: 1000 });
    expect(everything.body.preview.share).toEqual({ L2: 1, L3: 1, guest: 1 });
    expect((await api("POST", "/api/keep", { share: { L2: 0.75, L3: 0.5, guest: 0.25 } })).body.preview.share).toEqual({ L2: 0.75, L3: 0.5, guest: 0.25 });

    // Step 3: the model reads the look from the references (they carry no Lightroom settings).
    const learned = await api("POST", "/api/style", { mode: "folder", folder: refs, name: "Warm test", save: true });
    expect(learned.status).toBe(200);
    expect(learned.body.job.style).toMatchObject({ name: "Warm test", source: "llm", summary: "Warm, soft, lifted shadows." });
    expect(learned.body.job.referenceCount).toBe(3);
    expect(learned.body.job.engine).toBe("sidecar");
    expect(learned.body.estimate.lines.map((l: any) => l.what)).toEqual([expect.stringMatching(/^Gemini/)]);

    // Step 4: cull with the model, then hand off to Lightroom through sidecars. A stale hand-off of the frame about to be
    // cut, left by an earlier run, must not survive.
    const cutSoonId = photos.find((p) => p.name === "CAM-A/a3-blurry.jpg").id as string;
    const staleHandoff = path.join(s.job.output, "for-lightroom", `${cutSoonId}-a3-blurry`);
    mkdirSync(path.dirname(staleHandoff), { recursive: true });
    writeFileSync(`${staleHandoff}.jpg`, "stale");
    writeFileSync(`${staleHandoff}.xmp`, "stale");
    expect((await api("POST", "/api/run", {})).status).toBe(202);
    await until(async () => ["done", "failed", "scanned"].includes((await api("GET", "/api/state")).body.job.phase), "the run", 120_000);
    s = (await api("GET", "/api/state")).body;
    expect(s.job.failure).toBeUndefined();
    expect(s.job.phase).toBe("done");
    expect(s.job.stages).toEqual({ ingest: "done", cull: "done", rank: "done", edit: "done", qc: "done", deliver: "done" });
    expect(existsSync(`${staleHandoff}.jpg`)).toBe(false);
    expect(existsSync(`${staleHandoff}.xmp`)).toBe(false);
    const after = (await api("GET", "/api/photos")).body.photos as any[];
    const byName = Object.fromEntries(after.map((p) => [p.name, p]));
    expect(byName["CAM-A/a3-blurry.jpg"]).toMatchObject({ state: "cut", cutReason: "quality", cutNote: "missed focus" });
    const burst = [byName["CAM-B/b1.jpg"], byName["CAM-B/b1-burst.jpg"]];
    expect(burst.map((p) => p.state).sort()).toEqual(["awaiting-export", "cut"]);
    expect(burst.find((p) => p.state === "cut")).toMatchObject({ cutReason: "duplicate", keptInstead: burst.find((p) => p.state === "awaiting-export").id });
    // Nobody is in the rings frame: it is a detail, kept whatever the VIP ratios say, never a "guest".
    expect(byName["CAM-A/rings.jpg"]).toMatchObject({ state: "awaiting-export", kind: "details" });
    expect(byName["CAM-A/a1.jpg"].kind).toBe("people");
    const waiting = after.filter((p) => p.state === "awaiting-export");
    expect(waiting).toHaveLength(4);
    expect(s.job.counts).toMatchObject({ raw: 6, cut: 2, awaiting: 4, edited: 0 });
    expect(s.job.segments[0].label).toMatch(/^Pheras · /);
    for (const p of waiting) {
      expect(p.recipeSource).toBe("llm");
      expect(p.recipe).toMatchObject({ exposure: 0.3, whiteBalance: { shiftK: 300, shiftTint: 4 }, highlights: -20, shadows: 25, contrast: -8 });
      expect(p.preview).toBe(true);
      expect(existsSync(p.sidecar)).toBe(true);
      const xmp = readFileSync(p.sidecar.replace(/\.jpg$/i, ".xmp"), "utf8");
      // The dump is JPEG: the balance shift is written relatively, and no RAW-only lens or camera profile settings appear.
      expect(xmp).toMatch(/crs:WhiteBalance="Custom"/);
      expect(xmp).toMatch(/crs:IncrementalTemperature="\+10"/);
      expect(xmp).toMatch(/crs:IncrementalTint="\+4"/);
      expect(xmp).not.toMatch(/LensProfileEnable|CameraProfile|crs:Temperature=/);
    }
    expect(byName["CAM-A/a1.jpg"].level).toBe("L1");
    expect(burst.find((p) => p.state === "awaiting-export").level).toBe("L2");
    expect(llm.kinds.filter((k) => k === "judge").length).toBeGreaterThan(0);
    expect(llm.kinds).toContain("segments");
    expect(llm.kinds.filter((k) => k === "frame")).toHaveLength(4);
    const preview = await fetch(`${base}/api/after/${waiting[0].id}?t=${token}`);
    expect(preview.headers.get("content-type")).toBe("image/jpeg");

    // The photographer exports from Lightroom into `edited`: here, the copies themselves stand in for the exports, except
    // one, which the photographer "brightened by a tenth of a stop" in Lightroom before exporting.
    const editedDir = path.join(s.job.output, "edited");
    mkdirSync(editedDir, { recursive: true });
    const handoffNames = readdirSync(path.join(s.job.output, "for-lightroom")).filter((n) => n.endsWith(".jpg"));
    for (const [i, name] of handoffNames.entries()) {
      const bytes = readFileSync(path.join(s.job.output, "for-lightroom", name));
      if (i === 0) {
        const xmp = findXmpPacket(bytes)!;
        expect(xmp).toMatch(/crs:Exposure2012="\+0\.30"/);
        writeFileSync(path.join(editedDir, name), insertXmpPacket(bytes, xmp.replace(/crs:Exposure2012="\+0\.30"/, 'crs:Exposure2012="+0.40"').replace(/crs:HasSettings="True"/, 'crs:HasSettings="True" crs:HasCrop="True" crs:CropLeft="0.1" crs:CropTop="0" crs:CropRight="0.9" crs:CropBottom="1"')));
      } else writeFileSync(path.join(editedDir, name), bytes);
    }
    writeFileSync(path.join(editedDir, "stray.jpg"), photo({ noise: 10, size: 64 }));
    const scanned = await api("POST", "/api/scan-edited", {});
    expect(scanned.body).toMatchObject({ matched: 4, unmatched: ["stray.jpg"] });
    s = scanned.body.state;
    expect(s.job.counts).toMatchObject({ edited: 4, awaiting: 0, details: 1, delivered: 0 });
    expect(s.job.counts.byLevel).toEqual({ L1: 2, L2: 1, L3: 0, guest: 0 });
    // The export's own settings say what the photographer changed; one frame is too few for a lesson.
    const corrected = (await api("GET", "/api/photos")).body.photos.filter((p: any) => p.correction) as any[];
    expect(corrected).toHaveLength(1);
    expect(corrected[0].correction).toEqual({ exposure: 0.1, cropped: true });
    expect(s.job.learning).toMatchObject({ frames: 4, corrected: 1, lessons: [], canUndo: false });
    expect(s.job.learning.summary.join(" ")).toMatch(/exposure moved on 1 of 4/);
    const delivered = (await api("GET", "/api/photos")).body.photos.filter((p: any) => p.state === "edited") as any[];
    for (const p of delivered) {
      expect(p.engine).toBe("sidecar");
      expect(p.qc).toMatchObject({ ok: true, styleMatch: 82 });
      expect(p.after).toBe(true);
    }
    expect(llm.kinds.filter((k) => k === "qc")).toHaveLength(4);
    expect(existsSync(path.join(s.job.output, "gallery", "index.html"))).toBe(true);
    const full = await fetch(`${base}/api/file/${delivered[0].id}?t=${token}`);
    expect(full.headers.get("content-type")).toBe("image/jpeg");

    // Step 5: the client gets only what is approved and not flagged; the gallery shows nothing internal.
    const galleryData = () => JSON.parse(/<script id="data"[^>]*>([\s\S]*?)<\/script>/.exec(readFileSync(path.join(s.job.output, "gallery", "index.html"), "utf8"))![1]!) as { items: { id: string }[] } & Record<string, unknown>;
    expect(galleryData().items).toHaveLength(0);
    expect((await api("POST", "/api/zip", {})).status).toBe(400);
    expect((await api("POST", "/api/approve", { ids: "all" })).status).toBe(200);
    expect((await api("POST", "/api/retouch", { ids: [delivered[0].id], on: true, note: "soften skin" })).status).toBe(200);
    const reviewed = (await api("GET", "/api/photos")).body.photos as any[];
    expect(reviewed.filter((p) => p.approved)).toHaveLength(4);
    expect(reviewed.find((p) => p.id === delivered[0].id)).toMatchObject({ retouch: true, retouchNote: "soften skin", approved: true, delivered: false });
    expect(reviewed.filter((p) => p.delivered)).toHaveLength(3);
    expect((await api("GET", "/api/state")).body.job.counts).toMatchObject({ approved: 4, flagged: 1, delivered: 3 });
    const gallery = galleryData();
    expect(gallery.items.map((i) => i.id).sort()).toEqual(reviewed.filter((p) => p.delivered).map((p) => p.id).sort());
    expect(JSON.stringify(gallery)).not.toMatch(/before|"level"|guest|raw|style/);
    for (const it of gallery.items) expect(existsSync(path.join(s.job.output, "gallery", "photos", `${it.id}.jpg`))).toBe(true);
    expect(existsSync(path.join(s.job.output, "gallery", "photos", `${delivered[0].id}.jpg`))).toBe(false);
    const zip = await api("POST", "/api/zip", {});
    expect(zip.body.entries).toBe(3);
    expect(existsSync(zip.body.archives[0])).toBe(true);

    // Rejecting in review sets the frame aside, out of the gallery, recoverable.
    const ringsId = byName["CAM-A/rings.jpg"].id as string;
    expect((await api("POST", "/api/reject", { ids: [ringsId] })).status).toBe(200);
    expect((await api("GET", "/api/photos")).body.photos.find((p: any) => p.id === ringsId)).toMatchObject({ state: "cut", cutReason: "rejected", approved: false });
    expect(galleryData().items.map((i) => i.id)).not.toContain(ringsId);
    expect(existsSync(path.join(s.job.output, "gallery", "photos", `${ringsId}.jpg`))).toBe(false);

    const blurryId = byName["CAM-A/a3-blurry.jpg"].id as string;
    expect(blurryId).toBe(cutSoonId);
    expect((await api("POST", "/api/restore", { ids: [blurryId] })).status).toBe(202);
    await until(async () => (await api("GET", "/api/photos")).body.photos.find((p: any) => p.id === blurryId).state === "awaiting-export", "the restore");
    const restored = (await api("GET", "/api/photos")).body.photos.find((p: any) => p.id === blurryId);
    expect(restored.restored).toBe(true);
    expect(existsSync(path.join(s.job.output, "for-lightroom", `${workingName(restored)}.xmp`))).toBe(true);

    const saved = await loadJob(s.job.output);
    expect(saved?.phase).toBe("done");
    expect(saved?.photos.filter((p) => p.state === "edited")).toHaveLength(3);
    expect(saved?.costs.rekognitionCalls).toBeGreaterThan(0);
    // Spend is the job's own: a second job in the same process starts at zero, and reopening keeps the saved figures.
    const spent = saved!.costs;
    expect((await api("POST", "/api/reset", {})).body.job).toBeNull();
    expect(rek.calls).toContain("DeleteCollection");
    const reopened = await api("POST", "/api/job/open", { output: s.job.output });
    expect(reopened.body.job.counts.edited).toBe(3);
    expect(reopened.body.job.costs).toEqual(spent);
    const second = await api("POST", "/api/job", { eventType: "wedding", input: dump, output: path.join(root, "second") });
    expect(second.body.job.costs).toEqual({ rekognitionCalls: 0, llmCalls: 0, llmInputTokens: 0, llmOutputTokens: 0, imagenPhotos: 0, adobePhotos: 0 });
    await until(async () => (await api("GET", "/api/state")).body.job.phase === "scanned", "the second scan", 90_000);
    const secondCosts = (await api("GET", "/api/state")).body.job.costs;
    // The same dump: one CreateCollection, six IndexFaces, five SearchFaces — and not the first job's calls on top.
    expect(secondCosts.rekognitionCalls).toBe(12);
    expect(spent.rekognitionCalls).toBe(13); // the first job also searched by image once
    expect(secondCosts.llmCalls).toBe(0);
    await api("POST", "/api/reset", {});
  }, 240_000);
});
