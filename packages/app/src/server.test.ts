import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import jpeg from "jpeg-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadJob } from "./job.js";
import { defaultOutput, startServer, type RunningServer } from "./server.js";

/** A JPEG with a brightness ramp (left to right, reversed, or split half and half so its hash differs) plus fine noise (sharp) or none (blurry), tinted by `tint`. */
function photo(opts: { noise: number; seed?: number; tint?: [number, number, number]; size?: number; reverse?: boolean; split?: boolean }): Buffer {
  const size = opts.size ?? 256;
  let seed = opts.seed ?? 1;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 31 - 1);
  const [tr, tg, tb] = opts.tint ?? [1, 1, 1];
  const data = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const reversed = opts.split ? y >= size / 2 : opts.reverse;
      const ramp = 40 + ((reversed ? size - 1 - x : x) / (size - 1)) * 170;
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

const root = mkdtempSync(path.join(tmpdir(), "vivah-app-"));
const dump = path.join(root, "Card dump");
const refs = path.join(root, "refs");
const studio = path.join(root, "studio");
let server: RunningServer;
let base: string;
let token: string;

const api = async (method: string, route: string, body?: unknown) => {
  const res = await fetch(`${base}${route}${route.includes("?") ? "&" : "?"}t=${token}`, { method, ...(body !== undefined && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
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
  writeFileSync(path.join(dump, "CAM-B", "b1.jpg"), photo({ noise: 90, seed: 3, tint: [0.8, 0.85, 1], split: true }));
  writeFileSync(path.join(dump, "CAM-B", "b1-burst.jpg"), photo({ noise: 60, seed: 4, tint: [0.8, 0.85, 1], split: true }));
  writeFileSync(path.join(dump, "notes.txt"), "ignored");
  for (let i = 0; i < 3; i++) writeFileSync(path.join(refs, `ref${i}.jpg`), photo({ noise: 40, seed: 10 + i, tint: [1.1, 1, 0.8] }));
  server = await startServer({ port: 0, env: { VIVAHLENS_HOME: studio }, studioDir: studio });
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

  it("reads the dump, offers people (or says why not), learns a style, runs and delivers", async () => {
    const start = await api("GET", "/api/state");
    expect(start.body.job).toBeNull();
    expect(start.body.adobe.configured).toBe(false);

    // Step 1
    const created = await api("POST", "/api/job", { eventType: "wedding", input: dump });
    expect(created.status).toBe(202);
    expect(created.body.job.output).toBe(defaultOutput(dump));
    await until(async () => (await api("GET", "/api/state")).body.job.phase === "scanned", "the scan", 90_000);
    let s = (await api("GET", "/api/state")).body;
    expect(s.job.counts.raw).toBe(5);
    expect(s.job.failure).toBeUndefined();
    const photos = (await api("GET", "/api/photos")).body.photos;
    expect(photos.map((p: any) => p.name).sort()).toEqual(["CAM-A/a1.jpg", "CAM-A/a2.jpg", "CAM-A/a3-blurry.jpg", "CAM-B/b1-burst.jpg", "CAM-B/b1.jpg"]);
    expect(existsSync(path.join(s.job.output, ".vivahlens", "thumbs", `${photos[0].id}.jpg`))).toBe(true);
    expect(typeof s.job.faces.available).toBe("boolean");

    // Step 2: naming people only matters when faces ran; the route must accept an empty list either way.
    expect((await api("POST", "/api/people", { people: s.job.people.map((p: any) => ({ id: p.id, label: "Bride", level: "L1" })) })).status).toBe(200);

    // Step 3: learn from the warm references, saved to the studio.
    const learned = await api("POST", "/api/style", { mode: "folder", folder: refs, name: "Warm test", save: true });
    expect(learned.status).toBe(200);
    expect(learned.body.job.style.name).toBe("Warm test");
    expect(learned.body.job.style.source).toBe("pixels");
    expect(learned.body.styles.map((x: any) => x.name)).toContain("Warm test");
    expect((await api("POST", "/api/run", {})).status).toBe(202);

    // Step 4
    await until(async () => ["done", "failed", "scanned"].includes((await api("GET", "/api/state")).body.job.phase), "the run", 120_000);
    s = (await api("GET", "/api/state")).body;
    expect(s.job.failure).toBeUndefined();
    expect(s.job.phase).toBe("done");
    expect(s.job.stages).toEqual({ ingest: "done", cull: "done", rank: "done", edit: "done", qc: "done", deliver: "done" });
    const after = (await api("GET", "/api/photos")).body.photos as any[];
    const byName = Object.fromEntries(after.map((p) => [p.name, p]));
    expect(byName["CAM-A/a3-blurry.jpg"].state).toBe("cut");
    expect(byName["CAM-A/a3-blurry.jpg"].cutReason).toBe("blurry");
    const burst = [byName["CAM-B/b1.jpg"], byName["CAM-B/b1-burst.jpg"]];
    expect(burst.map((p) => p.state).sort()).toEqual(["cut", "edited"]);
    expect(burst.find((p) => p.state === "cut").cutReason).toBe("duplicate");
    const edited = after.filter((p) => p.state === "edited");
    expect(edited.length).toBe(3);
    expect(s.job.counts).toMatchObject({ raw: 5, cut: 2, edited: 3 });
    for (const p of edited) {
      expect(p.level).toBe("L1");
      expect(p.engine).toBe("local");
      expect(p.recipe.whiteBalance.tempK).toBeGreaterThan(5500); // steered warm
      expect(p.qc).toBeDefined();
    }
    expect(byName["CAM-B/b1.jpg"].recipe.whiteBalance.tempK).toBeGreaterThan(byName["CAM-A/a1.jpg"].recipe.whiteBalance.tempK); // the cool frame is warmed more
    expect(existsSync(path.join(s.job.output, "gallery", "index.html"))).toBe(true);
    expect(existsSync(path.join(s.job.output, "edited"))).toBe(true);
    const full = await fetch(`${base}/api/file/${edited[0].id}?t=${token}`);
    expect(full.headers.get("content-type")).toBe("image/jpeg");
    expect(full.headers.get("content-disposition")).toContain("a1.jpg");

    // Step 5: review tools and the archive.
    expect((await api("POST", "/api/approve", { ids: "all" })).status).toBe(200);
    expect((await api("POST", "/api/retouch", { ids: [edited[0].id], on: true, note: "soften skin" })).status).toBe(200);
    const reviewed = (await api("GET", "/api/photos")).body.photos as any[];
    expect(reviewed.filter((p) => p.approved)).toHaveLength(3);
    expect(reviewed.find((p) => p.id === edited[0].id)).toMatchObject({ retouch: true, retouchNote: "soften skin" });
    const zip = await api("POST", "/api/zip", {});
    expect(zip.body.entries).toBe(3);
    expect(existsSync(zip.body.archives[0])).toBe(true);

    // A cut frame can be brought back; it is edited and delivered too.
    const blurryId = byName["CAM-A/a3-blurry.jpg"].id;
    expect((await api("POST", "/api/restore", { ids: [blurryId] })).status).toBe(202);
    await until(async () => (await api("GET", "/api/photos")).body.photos.find((p: any) => p.id === blurryId).state === "edited", "the restore");
    expect((await api("GET", "/api/state")).body.job.counts.edited).toBe(4);

    // The job survives a restart.
    const saved = await loadJob(s.job.output);
    expect(saved?.phase).toBe("done");
    expect(saved?.photos.filter((p) => p.state === "edited")).toHaveLength(4);
    expect((await api("POST", "/api/reset", {})).body.job).toBeNull();
    expect((await api("POST", "/api/job/open", { output: s.job.output })).body.job.counts.edited).toBe(4);
  }, 240_000);
});
