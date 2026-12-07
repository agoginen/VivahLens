// Runs the pipeline headless on a folder and prints counts, timings and what the services cost, for trying a real dump
// without the page:  node scripts/smoke.mjs "D:\Shoots\Card dump" [--refs "D:\Styles\Warm"] [--event wedding|engagement|reception|anniversary|birthday|corporate|other] [--engine sidecar|adobe|imagen] [--out "D:\Shoots\out"]
import path from "node:path";
import { buildServices, configureProxy, counts, loadDotEnv, newJob, Pipeline, PRICES, studioDir, WorkerPool } from "@vivahlens/app";

const args = new Map();
const positional = [];
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a.startsWith("--")) args.set(a.slice(2), process.argv[++i]);
  else positional.push(a);
}
const input = positional[0];
if (!input) {
  console.error('Usage: node scripts/smoke.mjs "<dump folder>" [--refs <folder>] [--event wedding|engagement|reception|anniversary|birthday|corporate|other] [--engine sidecar|adobe|imagen] [--out <folder>]');
  process.exit(2);
}

await loadDotEnv();
configureProxy();
const services = buildServices(process.env, { redirectUri: "http://localhost:8787/adobe/callback", tokenFile: path.join(studioDir(), "adobe-tokens.json") });
const output = args.get("out") ?? `${input.replace(/[\\/]+$/, "")} - VivahLens smoke`;
const job = newJob({ eventType: args.get("event") ?? "wedding", input, output, engine: args.get("engine") ?? "sidecar" });
const pool = new WorkerPool();
const pipeline = new Pipeline(job, { pool, services });
const t0 = Date.now();
const mark = (what) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(7)} s  ${what}`);

console.log(`Services: faces=${services.rekognition ? "Rekognition" : "off"} judgement=${services.llm ? `Gemini ${services.llm.model}` : "off"} imagen=${services.imagen ? "on" : "off"} adobe=${services.adobe ? "configured" : "off"}`);
mark(`Reading ${input}`);
await pipeline.scan();
if (job.phase === "failed") throw new Error(job.failure);
mark(`Read ${job.photos.length} photos; ${job.faces.detected} faces; ${job.people.length} people: ${job.people.map((p) => `${p.label} (${p.count})`).join(", ") || "none"}`);

if (args.get("refs")) {
  await pipeline.learnFromFolder(args.get("refs"), "Smoke style");
  mark(`Style (${job.style.source}): ${job.style.summary}`);
} else {
  pipeline.useSampleStyle();
  mark("Style: built-in sample (pass --refs for a real one)");
}

await pipeline.run();
if (job.failure) throw new Error(job.failure);
const c = counts(job);
mark(`Run finished: ${c.cut} cut, ${c.edited} edited, ${c.awaiting} awaiting Lightroom, ${c.failed} failed`);
const reasons = {};
for (const p of job.photos) if (p.state === "cut") reasons[p.cutReason] = (reasons[p.cutReason] ?? 0) + 1;
console.log("Cut reasons:", reasons);
console.log("Parts of the day:", job.segments.map((s) => s.label));
for (const p of job.photos.slice(0, 12)) {
  const wb = p.recipe?.adjustments.whiteBalance;
  const wbText = wb ? `WB ${wb.shiftK !== undefined ? `${wb.shiftK >= 0 ? "+" : ""}${wb.shiftK} K` : wb.tempK !== undefined ? `${wb.tempK} K` : "as shot"}` : "";
  console.log(`  ${p.name.padEnd(28)} ${p.state.padEnd(16)} ${p.level ?? ""} ${p.cutNote ?? ""} ${p.recipe ? `exp ${p.recipe.adjustments.exposure ?? 0} ${wbText}` : ""} ${p.judge ? `sharp ${p.judge.sharpSubject} eyes ${p.judge.eyesOpen}` : ""}`);
}
const usd = job.costs.rekognitionCalls * PRICES.rekognitionCall + (job.costs.llmInputTokens / 1e6) * PRICES.llmInputPerM + (job.costs.llmOutputTokens / 1e6) * PRICES.llmOutputPerM + job.costs.imagenPhotos * PRICES.imagenPhoto;
console.log(`Spent: ${job.costs.rekognitionCalls} Rekognition calls, ${job.costs.llmCalls} Gemini calls (${job.costs.llmInputTokens} in / ${job.costs.llmOutputTokens} out tokens) ≈ $${usd.toFixed(3)}`);
console.log(`Output: ${output}`);
await pipeline.dispose();
await pool.close();
