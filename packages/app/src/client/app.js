// @ts-check
// The five steps: dump → people → style → run → gallery. The server holds the job; this page shows it and sends choices back.
import { $, h } from "./dom.js";
import { openFolderPicker } from "./picker.js";

const token = /** @type {HTMLMetaElement} */ (document.querySelector('meta[name="vivah-token"]')).content;
const withToken = (/** @type {string} */ path) => `${path}${path.includes("?") ? "&" : "?"}t=${encodeURIComponent(token)}`;
const get = (/** @type {string} */ path) => fetch(withToken(path), { cache: "no-store" });
const post = (/** @type {string} */ path, /** @type {unknown} */ body) =>
  fetch(withToken(path), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });

const STEPS = ["Upload dump", "Set VIP levels", "Your style", "Auto cull + edit", "Delivered"];
const LEVELS = [
  ["L1", "L1", "Every good frame kept and edited first."],
  ["L2", "L2", "Strong coverage: most good frames kept."],
  ["L3", "L3", "Best frames only."],
  ["guest", "Guest", "Kept only when the frame is strong."],
];
const STAGES = [
  ["ingest", "Ingest", "Merge every camera, line up their clocks, read metadata, find faces"],
  ["cull", "Cull", "Bursts, blur, eyes shut, unusable frames"],
  ["rank", "Rank by VIP level", "Who matters decides what is kept; details are always kept"],
  ["edit", "Edit to your style", "Every frame finished to the look you taught"],
  ["qc", "Quality check", "Skin, exposure, style match"],
  ["deliver", "Deliver", "Full-res export and client gallery of what you approve"],
];
const CUT_REASONS = { blurry: "Blurry", duplicate: "Duplicate burst", "closed-eyes": "Eyes shut", "not-selected": "Not selected for this VIP level", quality: "Unusable", rejected: "Rejected in review" };
const SERVICES = [
  ["aws", "Faces", "Amazon Rekognition: faces, eyes, who-is-who (thumbnails only)"],
  ["llm", "Judgement", "Gemini: culling, parts of the day, develop settings, quality check (thumbnails only)"],
  ["imagen", "Imagen", "Imagen AI: edit with your Imagen profile (selected originals are uploaded)"],
  ["adobe", "Adobe", "Adobe Lightroom cloud: develop and export (selected originals are uploaded)"],
];
const ENGINE_TEXT = {
  imagen: "Imagen uploads the selected originals, edits them with your Imagen profile and exports full-size JPEGs.",
  adobe: "Each selected original is uploaded to your Lightroom catalog, developed with the settings and exported at full size.",
  sidecar: "Nothing is uploaded. The selected originals are copied into for-lightroom with an .xmp beside each; you open that folder in Lightroom Classic and export to edited.",
};

/** @type {any} */
let state = { job: null, busy: false, services: {}, styles: [], settings: {} };
/** @type {any[]} */
let photos = [];
/** @type {any[] | undefined} */
let imagenProfiles;
let step = 1;
let stepChosen = false;
const EVENT_TYPES = [
  ["wedding", "Wedding"],
  ["engagement", "Engagement / pre-wedding"],
  ["reception", "Reception"],
  ["anniversary", "Anniversary"],
  ["birthday", "Birthday"],
  ["corporate", "Corporate event"],
  ["other", "Other"],
];
/** The step-1 form, kept between redraws. */
const form = { eventType: "wedding", input: "", output: "", outputTouched: false, parts: "" };
const styleForm = { folder: "", name: "My style" };
const view = { mode: "after", filter: "all", select: false, /** @type {Set<string>} */ selected: new Set(), showCut: false };
let lastPhotosKey = "";
let pollTimer = 0;

function status(/** @type {string} */ text, error = false) {
  const el = $("status");
  el.textContent = text;
  el.classList.toggle("error", error);
}

async function call(/** @type {string} */ path, /** @type {unknown} */ [body] = []) {
  try {
    const res = await post(path, body);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      status(data.error ?? `Request failed (${res.status})`, true);
      return undefined;
    }
    status("");
    const next = data && typeof data === "object" && "state" in data ? data.state : data;
    if (next && typeof next === "object" && "job" in next) {
      state = next;
      await refreshPhotos(true);
      draw();
    }
    return data;
  } catch (err) {
    status(err instanceof Error ? err.message : String(err), true);
    return undefined;
  }
}

async function refreshState() {
  try {
    const res = await get("/api/state");
    if (!res.ok) return;
    state = await res.json();
  } catch {
    status("The VivahLens server is not answering. Is it still running?", true);
  }
}

async function refreshPhotos(force = false) {
  const job = state.job;
  if (!job) {
    photos = [];
    lastPhotosKey = "";
    return;
  }
  const c = job.counts;
  const key = `${job.id}:${job.phase}:${job.progress.stage}:${job.progress.done}:${c.edited}:${c.awaiting}:${c.cut}:${c.flagged}:${c.approved}`;
  if (!force && key === lastPhotosKey) return;
  lastPhotosKey = key;
  try {
    const res = await get("/api/photos");
    if (res.ok) photos = (await res.json()).photos;
  } catch {
    // keep what we had
  }
}

function schedule() {
  clearTimeout(pollTimer);
  const quick = state.busy || state.job?.phase === "scanning" || state.job?.phase === "running";
  pollTimer = window.setTimeout(tick, quick ? 1500 : 6000);
}

let lastSignature = "";
const typing = () => {
  const el = document.activeElement;
  return el instanceof HTMLInputElement ? el.type === "text" : el instanceof HTMLTextAreaElement;
};

/** Polls, and redraws only when something changed and the person is not in the middle of typing. */
async function tick() {
  const phaseBefore = state.job?.phase;
  await refreshState();
  await refreshPhotos();
  const signature = JSON.stringify(state) + lastPhotosKey;
  const changed = signature !== lastSignature;
  if (changed && (!typing() || state.job?.phase !== phaseBefore)) {
    lastSignature = signature;
    draw();
  }
  schedule();
}

/** The furthest step the job allows. */
function maxStep() {
  const job = state.job;
  if (!job) return 1;
  if (job.phase === "scanning" || job.phase === "failed") return 1;
  if (job.phase === "done") return 5;
  return 4;
}

function autoStep() {
  const job = state.job;
  if (!job) return 1;
  if (job.phase === "scanning" || job.phase === "failed") return 1;
  if (job.phase === "running") return 4;
  if (job.phase === "done") return 5;
  if (!job.style) return 2;
  return 4;
}

function go(/** @type {number} */ to) {
  step = Math.max(1, Math.min(maxStep(), to));
  stepChosen = true;
  view.selected.clear();
  draw();
  window.scrollTo({ top: 0 });
}

function draw() {
  if (!stepChosen) step = autoStep();
  else step = Math.min(step, maxStep());
  if (state.job?.phase === "running" && step !== 4 && !stepChosen) step = 4;
  drawSteps();
  drawTools();
  const main = $("main");
  main.replaceChildren([drawStep1, drawStep2, drawStep3, drawStep4, drawStep5][step - 1]());
  drawFoot();
}

function drawSteps() {
  const limit = maxStep();
  $("steps").replaceChildren(
    ...STEPS.map((name, i) =>
      h("button", { type: "button", class: i + 1 < step ? "done" : "", "aria-current": i + 1 === step ? "step" : undefined, disabled: i + 1 > limit, title: name, onclick: () => go(i + 1) }, h("span", { class: "n" }, String(i + 1)), h("span", { class: "label" }, name)),
    ),
  );
}

/** One header pill per service: grey when not configured, green when its live check passed, red when it failed. */
function servicePill(/** @type {string} */ id, /** @type {string} */ label, /** @type {string} */ what) {
  const s = state.services?.[id] ?? { configured: false, hint: "" };
  const cls = !s.configured ? "pill off" : s.ok === undefined ? "pill" : s.ok ? "pill ok" : "pill bad";
  const text = !s.configured ? `${label}: off` : s.ok === undefined ? `${label}: checking…` : s.ok ? `${label}: on` : `${label}: error`;
  const title = `${what}\n${!s.configured ? s.hint : (s.detail ?? "")}`;
  if (id === "adobe" && s.configured && !s.adobe?.signedIn) return h("a", { class: "pill", href: withToken("/adobe/signin"), title }, "Sign in to Adobe");
  return h("button", { type: "button", class: cls, title, onclick: () => status(`${label}: ${!s.configured ? s.hint : (s.detail ?? "")}`, s.configured && s.ok === false) }, text);
}

function drawTools() {
  $("tools").replaceChildren(
    ...SERVICES.map(([id, label, what]) => servicePill(id, label, what)),
    h("button", { type: "button", class: "pill", title: "Run the service checks again", onclick: () => call("/api/services/check") }, "↻"),
    h("button", { type: "button", class: "pill", title: "Service keys and settings", onclick: openSettings }, "⚙ Keys"),
  );
}

/** The service keys, entered here instead of a .env file. Values are never shown back; the page only knows which are set. */
function openSettings() {
  const dialog = /** @type {HTMLDialogElement} */ ($("detail"));
  /** @type {Record<string, string>} */
  const entered = {};
  const fields = /** @type {{ name: string, label: string, secret: boolean, hint: string }[]} */ (state.keyFields ?? []);
  const where = state.settings.keys ?? {};
  const save = async () => {
    if (!Object.keys(entered).length) { dialog.close(); return; }
    status("Saving keys and checking the services…");
    const res = await call("/api/settings/keys", [{ keys: entered }]);
    if (res) { status("Keys saved; the header shows what each service says."); dialog.close(); }
  };
  dialog.replaceChildren(
    h("div", { class: "head" }, h("div", {}, h("h3", {}, "Service keys"), h("span", { class: "hint" }, "Stored in your VivahLens settings file on this computer, used only to call the services. A key set in .env or the environment wins over one entered here.")), h("div", { class: "row" }, h("button", { type: "button", class: "primary", onclick: save }, "Save and check"), h("button", { type: "button", onclick: () => dialog.close() }, "Close"))),
    h(
      "div",
      { class: "keys" },
      fields.map((f) =>
        h(
          "div",
          { class: "field" },
          h("label", {}, f.label, " ", h("span", { class: "hint" }, where[f.name] === "env" ? "(set in .env — overrides this)" : where[f.name] === "settings" ? "(set here)" : "(not set)")),
          h("input", { type: f.secret ? "password" : "text", placeholder: where[f.name] === "none" ? "" : "•••••••• (leave blank to keep; type to replace; a space clears)", spellcheck: "false", autocomplete: "off", oninput: (/** @type {Event} */ e) => { entered[f.name] = /** @type {HTMLInputElement} */ (e.target).value; } }),
          f.hint ? h("p", { class: "hint" }, f.hint) : null,
        ),
      ),
    ),
  );
  dialog.showModal();
}

function drawFoot() {
  const job = state.job;
  const back = h("button", { type: "button", disabled: step === 1, onclick: () => go(step - 1) }, "← Back");
  /** @type {HTMLElement[]} */
  const right = [];
  if (step < 5) {
    const canNext = step < maxStep() && !(step === 3 && !job?.style) && !(step === 4 && job?.phase !== "done");
    right.push(h("button", { type: "button", class: "primary", disabled: !canNext, onclick: () => go(step + 1) }, step === 4 ? "See the gallery →" : "Next →"));
  } else {
    right.push(h("button", { type: "button", onclick: startOver }, "Start over"));
  }
  $("foot").replaceChildren(back, h("span", { class: "spacer" }), h("span", { class: "pill" }, `Step ${step} of 5`), ...right);
}

async function startOver() {
  if (!confirm("Close this job and start a new one?\n\nEverything on disk stays (the job can be reopened from Recent jobs); only the job's face collection at Amazon is deleted, so reopening it later and reading the dump again would index the faces afresh.")) return;
  stepChosen = false;
  await call("/api/reset");
  step = 1;
  draw();
}

const money = (/** @type {number} */ usd) => (usd < 0.01 ? "under $0.01" : `about $${usd.toFixed(2)}`);

// ---------- Step 1: upload dump ----------

function folderField(/** @type {{ label: string, id?: string, value: string, hint?: string, placeholder?: string, canCreate?: boolean, onChange: (v: string) => void }} */ opts) {
  const input = /** @type {HTMLInputElement} */ (h("input", { type: "text", id: opts.id, value: opts.value, placeholder: opts.placeholder ?? "C:\\Photos\\…", spellcheck: "false", oninput: (/** @type {Event} */ e) => opts.onChange(/** @type {HTMLInputElement} */ (e.target).value) }));
  return h(
    "div",
    { class: "field" },
    h("label", {}, opts.label),
    h("div", { class: "row" }, input, h("button", { type: "button", onclick: () => openFolderPicker({ get, post, title: opts.label, start: opts.value || undefined, canCreate: opts.canCreate ?? false, onPick: (p) => { opts.onChange(p); draw(); } }) }, "Browse…")),
    opts.hint ? h("p", { class: "hint" }, opts.hint) : null,
  );
}

const defaultOutput = (/** @type {string} */ input) => {
  const clean = input.replace(/[\\/]+$/, "");
  return clean ? `${clean} - VivahLens` : "";
};

function drawStep1() {
  const job = state.job;
  if (!form.input && state.settings.lastInput && !job) form.input = state.settings.lastInput;
  if (!form.outputTouched) form.output = defaultOutput(form.input);
  const scanning = job?.phase === "scanning";
  const svc = state.services ?? {};

  const main = h(
    "section",
    { class: "card" },
    h("h2", {}, "Upload dump"),
    h("p", { class: "lead" }, "Point VivahLens at the full card dump: RAW or JPEG, every camera, no pre-sorting. Sub-folders are read too."),
    h("div", { class: "field" }, h("label", {}, "Event type"), h("select", { disabled: scanning, onchange: (/** @type {Event} */ e) => { form.eventType = /** @type {HTMLSelectElement} */ (e.target).value; draw(); } }, EVENT_TYPES.map(([id, label]) => h("option", { value: id, selected: form.eventType === id }, label)))),
    form.eventType === "other" ? h("div", { class: "field" }, h("label", {}, "Parts of the day (comma-separated, optional)"), h("input", { type: "text", value: form.parts, placeholder: "Arrivals, Ceremony, Speeches, Dance", oninput: (/** @type {Event} */ e) => { form.parts = /** @type {HTMLInputElement} */ (e.target).value; } }), h("p", { class: "hint" }, "The model names the parts of the day with these; Details is always one of them.")) : null,
    folderField({ label: "Dump folder", id: "input-folder", value: form.input, hint: "The folder with all the photos from the event.", onChange: (v) => { form.input = v; if (!form.outputTouched) form.output = defaultOutput(v); syncStep1(); } }),
    folderField({ label: "Deliver to", id: "output-folder", value: form.output, hint: "Edited photos, the gallery and the job's own files go here. Made for you if it does not exist.", canCreate: true, onChange: (v) => { form.output = v; form.outputTouched = true; } }),
    h("div", { class: form.input ? "drop ready" : "drop", id: "drop" }, h("strong", {}, form.input ? form.input : "No folder chosen yet"), form.input ? "Ready to read. Nothing is copied or changed in this folder." : "Choose the dump folder above."),
    job && job.phase !== "scanning" && job.phase !== "failed" ? h("p", { class: "notice ok" }, `Open job: ${job.counts.raw} files from ${job.input}. Reading a new folder replaces it on this page (its files stay on disk).`) : null,
    job?.failure ? h("p", { class: "notice bad" }, job.failure) : null,
    scanning ? progressBlock(job) : null,
    job && job.phase !== "scanning" && job.counts.failed ? h("p", { class: "notice warn" }, `${job.counts.failed} file(s) could not be read. `, h("button", { type: "button", class: "small", disabled: state.busy, onclick: rescanFailed }, "Read them again")) : null,
    job && job.phase !== "scanning" && job.cameras?.length ? camerasTable(job) : null,
    h(
      "div",
      { class: "row mt16" },
      h("button", { type: "button", class: "primary", id: "read-dump", disabled: !form.input || scanning || state.busy, onclick: readDump }, scanning ? "Reading…" : "Read the dump →"),
      scanning ? h("button", { type: "button", onclick: () => call("/api/cancel") }, "Stop") : null,
    ),
    !job && state.settings.recentJobs?.length ? recentJobs(state.settings.recentJobs) : null,
  );

  const aside = h(
    "aside",
    { class: "card aside" },
    h("h3", {}, "The whole job is three inputs"),
    h("ol", {}, h("li", {}, h("strong", {}, "The dump."), " Every file, as it came off the cards."), h("li", {}, h("strong", {}, "Who matters."), " VIP levels for the people the dump shows you."), h("li", {}, h("strong", {}, "Your style."), " Finished photos you are proud of; no sliders, no presets.")),
    h("p", {}, "Everything else is automatic: cull, rank, edit, check, deliver."),
    h("h3", { class: "mt14" }, "What leaves this computer"),
    h("ul", { class: "plain" },
      h("li", {}, svc.aws?.configured ? "Small thumbnails of every photo go to Amazon Rekognition to find faces and tell who is who." : "Faces are off (no AWS keys): nobody is grouped, every frame counts as L1."),
      h("li", {}, svc.llm?.configured ? "Small thumbnails go to Gemini to judge bursts, name the parts of the day and set develop values." : "Judgement is off (no Gemini key): culling falls back to sharpness and duplicate rules."),
      h("li", {}, "Originals leave only if you choose Imagen or Adobe as the engine in step 4, and only the selected frames."),
    ),
    h("h3", { class: "mt14" }, "Cost"),
    h("p", {}, "Faces about $4–5 per 1,000 photos (one call per photo plus one per clear face) and judgement well under $1 per 1,000; Imagen is priced per photo by your plan; Adobe is included in a Lightroom subscription. Step 4 shows the estimate before you start."),
  );
  return h("div", { class: "layout" }, main, aside);
}

/** Keeps the parts of step 1 that depend on the dump folder in step with it while the person types, without a redraw. */
function syncStep1() {
  const out = /** @type {HTMLInputElement | null} */ (document.getElementById("output-folder"));
  if (out && !form.outputTouched) out.value = form.output;
  const read = /** @type {HTMLButtonElement | null} */ (document.getElementById("read-dump"));
  if (read) read.disabled = !form.input || state.busy;
  const drop = document.getElementById("drop");
  if (drop) {
    drop.className = form.input ? "drop ready" : "drop";
    drop.replaceChildren(h("strong", {}, form.input ? form.input : "No folder chosen yet"), form.input ? "Ready to read. Nothing is copied or changed in this folder." : "Choose the dump folder above.");
  }
}

async function readDump() {
  stepChosen = false;
  const parts = form.eventType === "other" ? [...new Set([...form.parts.split(",").map((s) => s.trim()).filter(Boolean), "Details"])] : undefined;
  await call("/api/job", [{ eventType: form.eventType, input: form.input, ...(form.output && { output: form.output }), ...(parts && parts.length > 1 && { parts }) }]);
}

async function rescanFailed() {
  status("Reading the failed files again…");
  const res = await call("/api/rescan-failed");
  if (res) status(`${res.read} file(s) read on the second try.`);
}

/** Jobs opened lately, newest first: one click brings one back. */
function recentJobs(/** @type {{ output: string, input: string, eventType: string, openedAt: number }[]} */ jobs) {
  return h(
    "div",
    { class: "mt16" },
    h("h3", {}, "Recent jobs"),
    h(
      "div",
      { class: "saved" },
      jobs.map((j) =>
        h(
          "div",
          { class: "saved-item" },
          h("div", { class: "grow" }, h("div", { class: "name" }, j.output.split(/[\\/]/).pop() ?? j.output), h("div", { class: "sum" }, `${j.eventType} · ${j.input} · ${new Date(j.openedAt).toLocaleDateString()}`)),
          h("button", { type: "button", class: "small", disabled: state.busy, onclick: () => call("/api/job/open", [{ output: j.output }]) }, "Open"),
        ),
      ),
    ),
  );
}

const hhmm = (/** @type {number} */ ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const signedOffset = (/** @type {number} */ ms) => {
  const sign = ms < 0 ? "-" : "+";
  const s = Math.round(Math.abs(ms) / 1000);
  return `${sign}${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};
const parseOffset = (/** @type {string} */ text) => {
  const m = /^\s*([+-]?)\s*(?:(\d+):)?(\d{1,2}):(\d{2})\s*$/.exec(text) ?? /^\s*([+-]?)\s*(\d+)\s*(?:m|min)?\s*$/.exec(text);
  if (!m) return undefined;
  const sign = m[1] === "-" ? -1 : 1;
  const [h3, m3, s3] = m.length === 5 ? [Number(m[2] ?? 0), Number(m[3]), Number(m[4])] : [0, Number(m[2]), 0];
  return sign * ((h3 * 3600 + m3 * 60 + s3) * 1000);
};

/** The bodies that shot the dump, with their clocks: an offset per body, suggested from the same people appearing on both. */
function camerasTable(/** @type {any} */ job) {
  const cams = job.cameras;
  const main = cams[0];
  return h(
    "div",
    { class: "notice mt12" },
    h("strong", {}, `${cams.length} camera${cams.length === 1 ? "" : "s"} in this dump.`),
    cams.length > 1 ? h("p", { class: "hint m0" }, `Clocks rarely agree between bodies. ${main.name} is the main body; the offset you give another body is added to its times so the parts of the day and the gallery order line up.`) : null,
    h(
      "table",
      { class: "cameras" },
      h("thead", {}, h("tr", {}, h("th", {}, "Camera"), h("th", {}, "Frames"), h("th", {}, "Shot between"), cams.length > 1 ? h("th", {}, "Clock offset") : null)),
      h(
        "tbody",
        {},
        cams.map((/** @type {any} */ cam, /** @type {number} */ i) =>
          h(
            "tr",
            {},
            h("td", {}, cam.name),
            h("td", {}, String(cam.frames)),
            h("td", {}, cam.from && cam.to ? `${hhmm(cam.from)}–${hhmm(cam.to)}` : "—"),
            cams.length > 1
              ? h(
                  "td",
                  {},
                  i === 0
                    ? h("span", { class: "hint" }, "main body")
                    : h(
                        "div",
                        { class: "row" },
                        h("input", { type: "text", class: "offset", value: signedOffset(cam.offsetMs), "aria-label": `Clock offset for ${cam.name}`, title: "±hh:mm:ss, added to this body's times", onchange: (/** @type {Event} */ e) => { const ms = parseOffset(/** @type {HTMLInputElement} */ (e.target).value); if (ms === undefined) { status("Offsets look like +00:58:00 or -45:00.", true); return; } call("/api/cameras", [{ key: cam.key, offsetMs: ms }]); } }),
                        cam.suggestion ? h("button", { type: "button", class: "small", title: `${cam.suggestion.persons} shared people, ${Math.round(cam.suggestion.agreement * 100)}% agree`, disabled: cam.offsetMs === cam.suggestion.offsetMs || state.busy, onclick: () => call("/api/cameras", [{ key: cam.key, offsetMs: cam.suggestion.offsetMs }]) }, `Use ${signedOffset(cam.suggestion.offsetMs)}`) : h("span", { class: "hint" }, "no suggestion yet"),
                      ),
                )
              : null,
          ),
        ),
      ),
    ),
  );
}

function progressBlock(/** @type {any} */ job) {
  const p = job.progress;
  const finished = job.phase === "done" || job.phase === "scanned";
  const pct = finished ? 100 : p.total ? Math.round((100 * p.done) / p.total) : 0;
  const label = { scan: "Reading photos", faces: "Matching faces", style: "Learning the look", edit: "Editing", cull: "Culling", rank: "Ranking", deliver: "Delivering", ingest: "Reading", qc: "Checking", idle: "Working" }[/** @type {string} */ (p.stage)] ?? "Working";
  const seconds = p.startedAt && p.finishedAt ? Math.round((p.finishedAt - p.startedAt) / 1000) : 0;
  const log = h("pre", { class: "log" }, p.log.slice(-14).join("\n"));
  queueMicrotask(() => { log.scrollTop = log.scrollHeight; });
  return h(
    "div",
    {},
    h("p", { class: "hint" }, finished ? `Finished${seconds ? ` in ${seconds} s` : ""}.` : `${label}: ${p.done} of ${p.total || "…"} (${pct}%)`),
    h("div", { class: "progress", role: "progressbar", "aria-valuenow": pct }, h("span", { style: { width: `${pct}%` } })),
    log,
  );
}

// ---------- Step 2: VIP levels ----------

const peopleView = { showAll: false, merging: false, /** @type {Set<string>} */ picked: new Set(), findFile: "", findName: "" };

function drawStep2() {
  const job = state.job;
  const people = job.people;
  const shown = peopleView.showAll ? people : people.slice(0, 16);
  const cards = shown.map((/** @type {any} */ person) => {
    const facts = [person.age !== undefined ? `about ${person.age}` : "", person.gender === "female" ? "female" : person.gender === "male" ? "male" : ""].filter(Boolean).join(", ");
    const suggestion = person.suggestion && person.suggestion.label !== person.label ? person.suggestion : null;
    return h(
      "div",
      { class: peopleView.picked.has(person.id) ? "person picked" : "person" },
      h("img", { class: "face", src: withToken(`/api/face/${person.id}`), alt: "", onclick: () => { if (peopleView.merging) { togglePick(person.id); } } }),
      (person.samples ?? []).length > 1
        ? h(
            "div",
            { class: "samples" },
            person.samples.slice(1).map((/** @type {any} */ s, /** @type {number} */ k) =>
              h(
                "span",
                { class: "sample" },
                h("img", { src: withToken(`/api/face/${person.id}-s${k + 2}`), alt: "", title: `Also seen in ${s.photoId}` }),
                h("button", { type: "button", class: "split", title: "Not the same person: give this face its own card", disabled: state.busy, onclick: () => call("/api/people/split", [{ personId: person.id, photoId: s.photoId, ...(s.faceId && { faceId: s.faceId }) }]) }, "×"),
              ),
            ),
          )
        : null,
      h("input", { type: "text", value: person.label, "aria-label": "Name", maxlength: 60, oninput: (/** @type {Event} */ e) => { person.label = /** @type {HTMLInputElement} */ (e.target).value; savePeople(); } }),
      suggestion ? h("div", { class: "suggest" }, h("span", { class: "hint" }, `Looks like: ${suggestion.label}`), h("button", { type: "button", class: "small", onclick: () => { person.label = suggestion.label; person.level = suggestion.level; savePeople(true); draw(); } }, "Use")) : null,
      h("div", { class: "count" }, `${person.count} photo${person.count === 1 ? "" : "s"}${facts ? ` · ${facts}` : ""}`),
      h("div", { class: "levels" }, LEVELS.map(([id, label]) => h("button", { type: "button", "aria-pressed": String(person.level === id), onclick: () => { person.level = id; savePeople(true); draw(); } }, label))),
      peopleView.merging ? h("label", { class: "pick-row" }, h("input", { type: "checkbox", checked: peopleView.picked.has(person.id), onchange: () => togglePick(person.id) }), " same person") : null,
    );
  });
  const main = h(
    "section",
    { class: "card" },
    h("h2", {}, "Set VIP levels"),
    h("p", { class: "lead" }, "Faces grouped from the dump, most photographed first. Each card says what the faces suggest — age, gender, a likely role — and you decide: name anyone, set how much coverage they get. Two cards of one person? Merge them. A stranger's face on a card? Give it its own."),
    !job.faces.available ? h("p", { class: "notice warn" }, job.faces.reason ?? "Face grouping is off.", " Every frame will be treated as L1 (keep every good frame).") : null,
    job.faces.available && people.length === 0 ? h("p", { class: "notice" }, `${job.faces.detected} face(s) were found, but nobody appeared clearly in two or more photos, so there are no cards. Every frame is treated as L1.`) : null,
    people.length > 1
      ? h(
          "div",
          { class: "toolbar" },
          h("button", { type: "button", "aria-pressed": String(peopleView.merging), onclick: () => { peopleView.merging = !peopleView.merging; peopleView.picked.clear(); draw(); } }, peopleView.merging ? "Cancel merge" : "Merge cards…"),
          peopleView.merging ? h("button", { type: "button", class: "primary small", disabled: peopleView.picked.size < 2 || state.busy, onclick: mergePicked }, `Merge ${peopleView.picked.size} into one`) : null,
          h("span", { class: "spacer" }),
          people.length > 16 ? h("button", { type: "button", class: "small", onclick: () => { peopleView.showAll = !peopleView.showAll; draw(); } }, peopleView.showAll ? "Show fewer" : `Show all ${people.length}`) : null,
        )
      : null,
    h("div", { class: "people" }, cards),
    job.faces.available ? findPersonBox() : null,
  );
  const aside = h(
    "aside",
    { class: "card aside" },
    h("h3", {}, "What the levels mean"),
    h("div", { class: "legend" }, LEVELS.map(([id, label, text]) => h("div", {}, h("span", { class: "lv" }, label), text))),
    h("p", { class: "mt12" }, `Suggestions are pre-filled for a ${job.eventType} from how often each person appears and what the faces say about age and gender; nobody under 18 is called a parent. Eyes shut on L1 and L2 people is a reason to cut a frame; cut frames stay recoverable later.`),
    h("p", { class: "hint" }, "Frames with nobody in them — rings, décor, the venue, invitations — are kept as Details whatever the levels say."),
  );
  return h("div", { class: "layout" }, main, aside);
}

function togglePick(/** @type {string} */ id) {
  if (peopleView.picked.has(id)) peopleView.picked.delete(id);
  else peopleView.picked.add(id);
  draw();
}

async function mergePicked() {
  const ids = [...peopleView.picked];
  peopleView.merging = false;
  peopleView.picked.clear();
  await call("/api/people/merge", [{ ids }]);
}

/** The client's family list comes with pictures: find someone in the dump from one. */
function findPersonBox() {
  return h(
    "div",
    { class: "notice mt16" },
    h("strong", {}, "Find someone from a photo"),
    h("p", { class: "hint m0" }, "Point at a picture of a person who matters (from the client, or any photo). Their face is matched against every face in the dump; the cards it matches become one card with the name you give."),
    h("div", { class: "row wrap" },
      h("input", { type: "text", class: "grow", placeholder: "C:\\Clients\\Sharma\\bride-mother.jpg", value: peopleView.findFile, spellcheck: "false", "aria-label": "Photo of the person", oninput: (/** @type {Event} */ e) => { peopleView.findFile = /** @type {HTMLInputElement} */ (e.target).value; } }),
      h("input", { type: "text", placeholder: "Name (optional)", value: peopleView.findName, maxlength: 60, "aria-label": "Name", oninput: (/** @type {Event} */ e) => { peopleView.findName = /** @type {HTMLInputElement} */ (e.target).value; } }),
      h("button", { type: "button", class: "primary", disabled: state.busy || !peopleView.findFile.trim(), onclick: findPerson }, "Find"),
    ),
  );
}

async function findPerson() {
  status("Searching the dump for this person…");
  const res = await call("/api/people/find", [{ file: peopleView.findFile.trim(), ...(peopleView.findName.trim() && { label: peopleView.findName.trim() }) }]);
  if (res) {
    status(`Found in ${res.count} photo(s).`);
    peopleView.findName = "";
  }
}

let peopleSaveTimer = 0;
function savePeople(now = false) {
  clearTimeout(peopleSaveTimer);
  const send = () => post("/api/people", { people: state.job.people.map((/** @type {any} */ p) => ({ id: p.id, label: p.label, level: p.level })) }).then(() => status(now ? "Saved." : "")).catch(() => status("Could not save people.", true));
  if (now) send();
  else peopleSaveTimer = window.setTimeout(send, 600);
}

// ---------- Step 3: style ----------

/** What the references said about the photographer's Lightroom, and what it means for the sidecars. */
function lightroomHabits(/** @type {{cameraProfile?: string, processVersion?: string, lensCorrections?: boolean, asShot?: Record<string, {tempK: number, tint: number, frames: number}>, crop?: {share: number, ratio: number, name: string}, masks?: {share: number, names: string[]}}} */ lr) {
  const items = [];
  if (lr.cameraProfile) items.push(`${lr.cameraProfile} camera profile`);
  if (lr.processVersion) items.push(`process version ${lr.processVersion}`);
  if (lr.lensCorrections !== undefined) items.push(lr.lensCorrections ? "lens corrections on" : "lens corrections off");
  const anchors = Object.entries(lr.asShot ?? {});
  const wb = anchors.length
    ? `White balance: your edits leave it As Shot, and Lightroom reads ${anchors.map(([camera, a]) => `${camera} as ${a.tempK} K / tint ${a.tint > 0 ? "+" : ""}${a.tint}`).join(", ")}; so when a frame from that camera needs a warmer or cooler balance, the sidecar can say exactly how much.`
    : "White balance: sidecars keep the camera's own (As Shot). A frame that would need a different balance is noted for a nudge by hand, since only Lightroom knows the camera's balance in Kelvin.";
  const crop = lr.crop && lr.crop.share > 0 ? ` You crop ${Math.round(lr.crop.share * 100)}% of frames, to ${lr.crop.name}: step 4 can propose crops in that ratio.` : "";
  const masks = lr.masks && lr.masks.share > 0 ? ` Mask-based retouching (${lr.masks.names.join(", ")}) appears on ${Math.round(lr.masks.share * 100)}% of your edits; that stays hand work in Lightroom — use Flag for retouch and the retouch list.` : "";
  return h("p", { class: "hint" }, `Written into every sidecar from your Lightroom: ${items.join(", ") || "nothing beyond the sliders"}. ${wb}${crop}${masks}`);
}

function drawStep3() {
  const job = state.job;
  if (!styleForm.folder && state.settings.lastReferences) styleForm.folder = state.settings.lastReferences;
  const current = job.style;
  const learning = state.busy && job.progress.stage === "style";
  const imagenOn = state.services?.imagen?.configured;
  if (imagenOn && imagenProfiles === undefined) loadImagenProfiles();
  const main = h(
    "section",
    { class: "card" },
    h("h2", {}, "Your style"),
    h("p", { class: "lead" }, "Point at a folder of finished photos you are proud of — 30 to 50 is plenty. If they were exported from Lightroom with metadata, their exact develop settings become the style; otherwise the model reads the look from the pictures. Then every frame is finished to match."),
    current ? h("p", { class: "notice ok" }, h("strong", {}, current.name), ` — ${current.summary}`) : h("p", { class: "notice" }, "No style chosen yet."),
    current?.lightroom ? lightroomHabits(current.lightroom) : null,
    folderField({ label: "Folder of finished reference photos (JPEG)", id: "refs-folder", value: styleForm.folder, hint: "Only this folder is read, up to 80 photos. Tip: in Lightroom, export with Metadata → All so the settings travel with the files.", onChange: (v) => { styleForm.folder = v; syncStep3(); } }),
    h("div", { class: "field" }, h("label", {}, "Name this style"), h("input", { type: "text", value: styleForm.name, maxlength: 60, oninput: (/** @type {Event} */ e) => { styleForm.name = /** @type {HTMLInputElement} */ (e.target).value; syncStep3(); } })),
    h(
      "div",
      { class: "row" },
      h("button", { type: "button", class: "primary", id: "learn-style", disabled: !styleForm.folder || !styleForm.name.trim() || state.busy, onclick: learnStyle }, learning ? "Learning…" : "Learn this style"),
      h("button", { type: "button", disabled: state.busy, onclick: () => call("/api/style", [{ mode: "sample" }]) }, "Load sample style"),
    ),
    learning ? progressBlock(job) : null,
    imagenOn
      ? h(
          "div",
          { class: "mt20" },
          h("h3", {}, "Or edit with an Imagen profile"),
          h("p", { class: "hint" }, "Your Imagen account's profiles. A Personal profile is Imagen's reading of your previous Lightroom edits; a Talent profile is a named look. Choosing one also selects Imagen as the engine."),
          imagenProfiles === undefined ? h("p", { class: "hint" }, "Loading profiles…") : imagenProfiles.length === 0 ? h("p", { class: "hint" }, "No profiles on this account yet.") : null,
          h("div", { class: "styles" }, (imagenProfiles ?? []).map((p) => h("div", { class: current?.imagenProfile === String(p.key) ? "style-item current" : "style-item" }, h("div", { class: "grow" }, h("div", { class: "name" }, p.name), h("div", { class: "sum" }, `${p.type} profile · for ${p.imageType} files`)), h("button", { type: "button", class: "small", disabled: state.busy, onclick: () => call("/api/style", [{ mode: "imagen", key: p.key }]) }, "Use")))),
        )
      : null,
    state.styles.length ? h("h3", { class: "mt20" }, "Saved in your studio") : null,
    h(
      "div",
      { class: "styles" },
      state.styles.map((/** @type {any} */ s) =>
        h(
          "div",
          { class: current?.id === s.id ? "style-item current" : "style-item" },
          h("div", { class: "grow" }, h("div", { class: "name" }, s.name), h("div", { class: "sum" }, s.summary)),
          h("button", { type: "button", class: "small", disabled: state.busy, onclick: () => call("/api/style", [{ mode: "saved", id: s.id }]) }, "Use"),
        ),
      ),
    ),
  );
  const aside = h(
    "aside",
    { class: "card aside" },
    h("h3", {}, "No sliders. No presets."),
    h("p", {}, "The references define the look. For each frame the model looks at it beside the two references it most resembles and sets exposure, white balance and tone so the frame lands in your style; the rest of the look comes from the references."),
    h("p", {}, "Learned styles are saved to your studio and offered on future jobs."),
  );
  return h("div", { class: "layout" }, main, aside);
}

function syncStep3() {
  const learn = /** @type {HTMLButtonElement | null} */ (document.getElementById("learn-style"));
  if (learn) learn.disabled = !styleForm.folder || !styleForm.name.trim() || state.busy;
}

async function learnStyle() {
  await call("/api/style", [{ mode: "folder", folder: styleForm.folder, name: styleForm.name.trim(), save: true }]);
}

async function loadImagenProfiles() {
  imagenProfiles = [];
  try {
    const res = await get("/api/imagen/profiles");
    const body = await res.json();
    if (res.ok) imagenProfiles = body.profiles;
    else status(body.error ?? "Could not load Imagen profiles.", true);
  } catch {
    status("Could not load Imagen profiles.", true);
  }
  draw();
}

// ---------- Step 4: run ----------

function drawStep4() {
  const job = state.job;
  const running = job.phase === "running";
  const done = job.phase === "done";
  const c = job.counts;
  const svc = state.services ?? {};
  const edited = photos.filter((p) => p.state === "edited" || p.state === "awaiting-export").sort((a, b) => (a.capturedAt ?? 0) - (b.capturedAt ?? 0));
  const cut = photos.filter((p) => p.state === "cut");
  const canImagen = svc.imagen?.configured && job.style?.source === "imagen";
  const canAdobe = svc.adobe?.configured && svc.adobe?.adobe?.signedIn;
  const engines = [
    ["imagen", "Imagen", canImagen ? "" : svc.imagen?.configured ? "Choose an Imagen profile in step 3" : svc.imagen?.hint],
    ["adobe", "Adobe Lightroom (cloud)", canAdobe ? "" : svc.adobe?.configured ? "Sign in to Adobe from the header" : svc.adobe?.hint],
    ["sidecar", "Lightroom on this computer", ""],
  ];
  const estimate = state.estimate;
  const main = h(
    "section",
    { class: "card" },
    h("h2", {}, "Auto cull + edit"),
    h("p", { class: "lead" }, "Press start. Walk away."),
    !job.style ? h("p", { class: "notice warn" }, "Choose a style in step 3 first.") : null,
    h(
      "div",
      { class: "field" },
      h("label", {}, "Editing engine"),
      h("div", { class: "choices" }, engines.map(([id, label, why]) => h("button", { type: "button", "aria-pressed": String(job.engine === id), disabled: running || !!why, title: why || "", onclick: () => call("/api/engine", [{ engine: id }]) }, label))),
      h("p", { class: "hint" }, ENGINE_TEXT[/** @type {keyof ENGINE_TEXT} */ (job.engine)]),
    ),
    estimate ? h("p", { class: "hint" }, `Estimated cost of this run: ${money(estimate.usd)}${estimate.lines.length ? ` (${estimate.lines.map((l) => l.what).join("; ")})` : ""}.`) : null,
    state.keepPreview && !running ? keepBox(job, state.keepPreview) : null,
    !running ? runOptions(job) : null,
    h(
      "div",
      { class: "row" },
      h("button", { type: "button", class: "primary", disabled: running || state.busy || !job.style, onclick: () => { stepChosen = true; call("/api/run"); } }, done ? "Run again" : c.edited || c.awaiting ? "Continue" : "Start"),
      running ? h("button", { type: "button", onclick: () => call("/api/cancel") }, "Stop") : null,
      job.failure ? h("span", { class: "notice bad m0" }, job.failure) : null,
    ),
    h("div", { class: "counters" }, counter(c.raw, "Raw files"), counter(c.cut, "Cut automatically"), counter(c.edited + c.awaiting, running ? "Edited so far" : c.awaiting ? "Ready for Lightroom" : "Edited and delivering")),
    running || done ? progressBlock(job) : null,
    done && c.awaiting ? lightroomBox(job) : null,
    h("h3", { class: "mt16" }, running ? "Edited so far" : done ? (c.awaiting ? "Proposed edits (previews)" : "Edited") : "Nothing edited yet"),
    edited.length ? photoGrid(edited.slice(-120), { after: true }) : h("p", { class: "empty" }, "Edited photos appear here as they finish."),
    h(
      "div",
      { class: "row mt12" },
      h("p", { class: "hint grow" }, `Cut frames stay recoverable${cut.length ? ` — ${cut.length} set aside.` : "."}`),
      cut.length ? h("button", { type: "button", class: "small", onclick: () => { view.showCut = !view.showCut; draw(); } }, view.showCut ? "Hide cut frames" : "Show cut frames") : null,
    ),
    view.showCut && cut.length ? cutGrid(cut) : null,
  );
  const aside = h(
    "aside",
    { class: "card aside" },
    h("h3", {}, "What runs"),
    h(
      "div",
      { class: "stages" },
      STAGES.map(([id, name, what]) => {
        const st = job.stages[id];
        const icon = st === "done" ? "✓" : st === "failed" ? "!" : st === "running" ? "…" : String(STAGES.findIndex((s) => s[0] === id) + 1);
        return h("div", { class: `stage ${st}` }, h("span", { class: "dot" }, icon), h("div", {}, h("div", { class: "name" }, name), h("div", { class: "what" }, what)), h("span", { class: "what" }, st === "pending" ? "" : st));
      }),
    ),
    job.costs && (job.costs.rekognitionCalls || job.costs.llmCalls) ? h("p", { class: "hint mt12" }, `Spent so far: ${job.costs.rekognitionCalls} Rekognition calls, ${job.costs.llmCalls} Gemini calls (${Math.round(job.costs.llmInputTokens / 1000)}k tokens in).`) : null,
  );
  return h("div", { class: "layout" }, main, aside);
}

/** Choices for the run beyond the engine: crops, where sidecars go, Imagen's own retouching. */
function runOptions(/** @type {any} */ job) {
  const o = job.options ?? {};
  const habit = job.style?.lightroom?.crop;
  const cropsDefault = habit !== undefined && habit.share >= 0.5;
  const cropsOn = o.proposeCrops ?? cropsDefault;
  const toggle = (/** @type {string} */ label, /** @type {boolean} */ on, /** @type {(v: boolean) => unknown} */ set, /** @type {string} */ hint) =>
    h("label", { class: "toggle" }, h("input", { type: "checkbox", checked: on, disabled: state.busy, onchange: (/** @type {Event} */ e) => set(/** @type {HTMLInputElement} */ (e.target).checked) }), h("span", {}, h("strong", {}, label), " ", h("span", { class: "hint" }, hint)));
  const rows = [];
  if (job.engine !== "imagen") {
    rows.push(toggle("Propose crops", cropsOn, (v) => call("/api/options", [{ proposeCrops: v }]), habit && habit.share > 0 ? `Your references crop to ${habit.name} on ${Math.round(habit.share * 100)}% of frames; the model proposes a ${habit.name} crop where it helps, fitted so every face stays in. Nothing is cropped on disk: Lightroom applies it, and you can undo it there.` : "Your references do not crop, so no crops are proposed unless you ask."));
  }
  if (job.engine === "sidecar") {
    rows.push(toggle("Sidecars beside the originals", o.sidecarsInDump === true, (v) => { if (!v || confirm("This writes one small .xmp file next to each selected RAW in the dump folder itself. The photos are not touched. Continue?")) call("/api/options", [{ sidecarsInDump: v }]); }, "Instead of placing the originals in for-lightroom: Lightroom imports the dump folder and reads the settings there. Nothing but .xmp files is written into the dump. Off: for-lightroom holds hard links (same drive, no space) or copies."));
  }
  if (job.engine === "imagen") {
    const im = o.imagen ?? {};
    const portraits = /portrait|wedding|people/i.test(job.imagen?.profileType ?? "");
    rows.push(
      toggle("Smooth skin", im.smoothSkin ?? portraits, (v) => call("/api/options", [{ imagen: { smoothSkin: v } }]), "Imagen's skin retouch on every frame."),
      toggle("Straighten", im.straighten ?? true, (v) => call("/api/options", [{ imagen: { straighten: v } }]), "Level horizons and verticals."),
      toggle("Crop", im.crop ?? false, (v) => call("/api/options", [{ imagen: { crop: v } }]), "Imagen's own crop suggestions."),
      toggle("Subject mask", im.subjectMask ?? false, (v) => call("/api/options", [{ imagen: { subjectMask: v } }]), "Separate adjustments for the subject and the background."),
    );
  }
  if (!rows.length) return null;
  return h("div", { class: "field" }, h("label", {}, "Options"), h("div", { class: "toggles" }, rows));
}

const keepForm = { target: "" };

/** How much to keep: a target count, or the share of each level that survives. L1 and details are always kept. */
function keepBox(/** @type {any} */ job, /** @type {any} */ kp) {
  const share = kp.share;
  const pct = (/** @type {number} */ v) => Math.round(v * 100);
  const sendShare = (/** @type {string} */ level, /** @type {string} */ value) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return;
    call("/api/keep", [{ share: { [level]: Math.min(1, Math.max(0, n / 100)) } }]);
  };
  const levelRow = (/** @type {string} */ level, /** @type {string} */ label) =>
    h("div", { class: "keep-row" }, h("span", { class: "lv" }, label), h("span", { class: "grow" }, `${kp.kept[level]} of ${kp.total[level]}`), level === "L1" || level === "details" ? h("span", { class: "hint" }, "always kept") : h("label", {}, h("input", { type: "number", min: 0, max: 100, step: 5, value: pct(share[level]), "aria-label": `Share of ${label} kept`, onchange: (/** @type {Event} */ e) => sendShare(level, /** @type {HTMLInputElement} */ (e.target).value) }), " %"));
  return h(
    "div",
    { class: "notice" },
    h("div", { class: "row" }, h("strong", { class: "grow" }, `Will keep about ${kp.keep} of ${kp.frames} usable frames`), h("span", { class: "hint" }, `${kp.duplicates} burst duplicates and ${kp.unusable} unusable frames are already out`)),
    h("div", { class: "keep" }, levelRow("L1", "L1"), levelRow("L2", "L2"), levelRow("L3", "L3"), levelRow("guest", "Guests"), levelRow("details", "Details")),
    h(
      "div",
      { class: "row wrap" },
      h("label", { class: "row" }, "Or deliver about ", h("input", { type: "number", class: "target", min: 1, step: 10, value: keepForm.target || (job.keep?.target ?? ""), placeholder: String(kp.keep), "aria-label": "Target number of photos", oninput: (/** @type {Event} */ e) => { keepForm.target = /** @type {HTMLInputElement} */ (e.target).value; } }), " photos"),
      h("button", { type: "button", class: "small", disabled: !keepForm.target || state.busy, onclick: async () => { const res = await call("/api/keep", [{ target: Number(keepForm.target) }]); if (res?.preview?.unmet) status(res.preview.unmet, true); } }, "Set"),
      h("button", { type: "button", class: "small", disabled: state.busy, onclick: () => { keepForm.target = ""; call("/api/keep", [{ share: { L2: 0.75, L3: 0.5, guest: 0.25 } }]); } }, "Defaults"),
      h("span", { class: "hint" }, "Changing the shares scales L2, L3 and guests together; the model's judgement decides which frames of each are the strong ones."),
    ),
  );
}

/** The hand-off to Lightroom Classic when the sidecar engine is in use. */
function lightroomBox(/** @type {any} */ job) {
  return h(
    "div",
    { class: "notice" },
    h("strong", {}, `${job.counts.awaiting} photo(s) are waiting for Lightroom.`),
    h("ol", { class: "steps-list" },
      h("li", {}, "In Lightroom Classic: File → Import, choose ", h("code", {}, job.forLightroomDir), " (Add, not Copy). The settings beside each file are read in automatically."),
      h("li", {}, "If a photo shows no edit: select all, Metadata → Read Metadata from Files."),
      h("li", {}, "Select all, File → Export: JPEG, full size, file name as is, to ", h("code", {}, job.editedDir), "."),
      h("li", {}, "Come back here and press ", h("strong", {}, "Scan edited folder"), "."),
    ),
    h("div", { class: "row" }, h("button", { type: "button", class: "primary", disabled: state.busy, onclick: scanEdited }, "Scan edited folder"), h("span", { class: "hint" }, "Until then the thumbnails below are previews of the proposed settings, not Lightroom's render.")),
  );
}

async function scanEdited() {
  status("Reading the edited folder…");
  const res = await call("/api/scan-edited");
  if (res) status(`${res.matched} photo(s) taken in${res.unmatched?.length ? `; not recognised: ${res.unmatched.slice(0, 5).join(", ")}${res.unmatched.length > 5 ? "…" : ""}` : "."}`);
}

const counter = (/** @type {number} */ n, /** @type {string} */ label) => h("div", { class: "counter" }, h("div", { class: "big" }, n.toLocaleString()), h("div", { class: "lbl" }, label));

function cutGrid(/** @type {any[]} */ cut) {
  return h(
    "ul",
    { class: "grid" },
    cut.slice(0, 200).map((p) =>
      h(
        "li",
        { class: "tile" },
        h("img", { src: withToken(`/api/thumb/${p.id}`), alt: p.name, loading: "lazy", onclick: () => openDetail(p) }),
        h("div", { class: "reason" }, `${CUT_REASONS[/** @type {keyof CUT_REASONS} */ (p.cutReason)] ?? p.cutReason ?? ""}${p.cutNote ? ` — ${p.cutNote}` : ""}`),
        h("div", { class: "meta" }, h("span", { class: "name", title: p.name }, p.name.split("/").pop()), h("button", { type: "button", class: "small", disabled: state.busy, onclick: () => call("/api/restore", [{ ids: [p.id] }]) }, "Bring back")),
      ),
    ),
  );
}

/** @param {any[]} list @param {{ after: boolean, select?: boolean }} opts */
function photoGrid(list, opts) {
  const segments = state.job.segments ?? [];
  /** @type {HTMLElement[]} */
  const out = [];
  let lastSeg = -2;
  let ul = null;
  for (const p of list) {
    const seg = p.segment ?? -1;
    if (seg !== lastSeg || !ul) {
      lastSeg = seg;
      out.push(h("div", { class: "segment" }, segments[seg]?.label ?? (seg === -1 ? "Photos" : `Part ${seg + 1}`)));
      ul = h("ul", { class: "grid" });
      out.push(ul);
    }
    ul.append(tile(p, opts));
  }
  return h("div", {}, out);
}

/** @param {any} p @param {{ after: boolean, select?: boolean }} opts */
function tile(p, opts) {
  const hasAfter = p.after || p.preview;
  const src = opts.after && hasAfter ? `/api/after/${p.id}` : `/api/thumb/${p.id}`;
  const selected = view.selected.has(p.id);
  const level = p.level ?? "guest";
  const detail = p.kind === "details";
  return h(
    "li",
    { class: selected ? "tile selected" : "tile", "data-id": p.id },
    h("img", { src: withToken(src), alt: p.name, loading: "lazy", onclick: () => (opts.select ? toggleSelect(p.id) : openDetail(p)) }),
    h("span", { class: `badge ${detail ? "detail" : level}`, title: detail ? "Nobody in this frame: details, décor, venue or documents are always kept" : p.kind === "strangers" ? "Faces, but nobody you marked" : "" }, detail ? "Detail" : level === "guest" ? "Guest" : level),
    h(
      "span",
      { class: "flags" },
      p.delivered ? h("span", { class: "flag ok", title: "Approved and in the client gallery" }, "✓") : p.approved ? h("span", { class: "flag ok", title: p.state === "edited" ? "Approved, but flagged for retouch: not in the gallery until the flag is cleared" : "Approved: goes to the client once Lightroom's export is in" }, "✓") : null,
      p.retouch ? h("span", { class: "flag warn", title: (p.qc?.flags ?? []).join(", ") || p.retouchNote || "Flagged for retouch" }, "Retouch") : null,
      p.state === "awaiting-export" && opts.after ? h("span", { class: "flag", title: "A local preview of the proposed settings; Lightroom's export replaces it" }, "Preview") : null,
      p.restored ? h("span", { class: "flag", title: "Brought back after the cull" }, "Restored") : null,
    ),
    opts.select ? h("input", { type: "checkbox", class: "pick", checked: selected, "aria-label": `Select ${p.name}`, onchange: () => toggleSelect(p.id) }) : null,
    h("div", { class: "meta" }, h("span", { class: "name", title: p.name }, p.name.split("/").pop()), h("span", {}, p.engine === "adobe" ? "LR" : p.engine === "imagen" ? "Imagen" : "")),
  );
}

function toggleSelect(/** @type {string} */ id) {
  if (view.selected.has(id)) view.selected.delete(id);
  else view.selected.add(id);
  draw();
}

// ---------- Step 5: delivered ----------

const galleryForm = { open: false, studioName: "", watermark: "", position: "bottom-right", loaded: false };

function drawStep5() {
  const job = state.job;
  const c = job.counts;
  const edited = photos.filter((p) => p.state === "edited").sort((a, b) => (a.capturedAt ?? 0) - (b.capturedAt ?? 0));
  const awaiting = photos.filter((p) => p.state === "awaiting-export").sort((a, b) => (a.capturedAt ?? 0) - (b.capturedAt ?? 0));
  const cut = photos.filter((p) => p.state === "cut");
  const byLevel = (/** @type {string} */ level) => edited.filter((p) => p.kind !== "details" && (p.level ?? "guest") === level);
  const list =
    view.filter === "all" ? edited
    : view.filter === "flagged" ? edited.filter((p) => p.retouch)
    : view.filter === "unapproved" ? edited.filter((p) => !p.approved)
    : view.filter === "details" ? edited.filter((p) => p.kind === "details")
    : view.filter === "cut" ? cut
    : view.filter === "awaiting" ? awaiting
    : byLevel(view.filter);
  const filters = [
    ["all", `All finished · ${c.edited}`],
    ["L1", `L1 · ${c.byLevel.L1}`],
    ["L2", `L2 · ${c.byLevel.L2}`],
    ["L3", `L3 · ${c.byLevel.L3}`],
    ["guest", `Guests · ${c.byLevel.guest}`],
    ["details", `Details · ${c.details}`],
    ["unapproved", `Not yet approved · ${c.edited - c.approved}`],
    ["flagged", `Flagged · ${c.flagged}`],
    ...(c.awaiting ? [["awaiting", `Awaiting Lightroom · ${c.awaiting}`]] : []),
    ["cut", `Cut · ${c.cut}`],
  ];
  const ids = [...view.selected];
  const lead = c.awaiting && !c.edited
    ? "Proposed edits are ready; the gallery fills in as Lightroom exports arrive and you approve them."
    : c.edited
      ? `${c.delivered} of ${c.edited} finished photo${c.edited === 1 ? "" : "s"} approved for the client${c.awaiting ? `; ${c.awaiting} still waiting for Lightroom` : ""}.`
      : "Nothing finished yet.";
  const main = h(
    "section",
    { class: "card" },
    h("h2", {}, "Delivered"),
    h("p", { class: "lead" }, lead),
    c.awaiting ? lightroomBox(job) : null,
    job.learning ? learningBox(job.learning) : null,
    h("p", { class: "notice" }, h("strong", {}, "The client gets what you approve."), " The gallery and the archive hold approved photos that are not flagged for retouch; everything else stays here for you. Reject sets a frame aside (recoverable from Cut)."),
    h(
      "div",
      { class: "toolbar" },
      h("span", { class: "hint" }, "Show"),
      h("div", { class: "choices" }, ["before", "after"].map((m) => h("button", { type: "button", "aria-pressed": String(view.mode === m), onclick: () => { view.mode = m; draw(); } }, m === "before" ? "Before" : "After"))),
      h("span", { class: "spacer" }),
      h("button", { type: "button", onclick: () => { galleryForm.open = !galleryForm.open; draw(); } }, galleryForm.open ? "Hide gallery options" : "Gallery options"),
      h("button", { type: "button", disabled: !c.delivered, title: c.delivered ? "" : "Approve photos first", onclick: () => call("/api/reveal", [{ path: `${job.output}\\gallery` }]) }, "Open gallery folder"),
      h("button", { type: "button", class: "primary", disabled: state.busy || !c.delivered, title: c.delivered ? "" : "Approve photos first", onclick: downloadZip }, "Download approved (zip)"),
    ),
    galleryForm.open ? galleryOptions() : null,
    h("nav", { class: "filters" }, filters.map(([id, label]) => h("button", { type: "button", "aria-pressed": String(view.filter === id), onclick: () => { view.filter = id; view.selected.clear(); draw(); } }, label))),
    view.filter !== "cut"
      ? h(
          "div",
          { class: "toolbar" },
          h("button", { type: "button", "aria-pressed": String(view.select), onclick: () => { view.select = !view.select; if (!view.select) view.selected.clear(); draw(); } }, view.select ? "Done selecting" : "Select"),
          view.select ? h("button", { type: "button", class: "small", onclick: () => { for (const p of list) view.selected.add(p.id); draw(); } }, "Select all shown") : null,
          view.select ? h("button", { type: "button", class: "small", disabled: !ids.length, onclick: () => { view.selected.clear(); draw(); } }, "Clear") : null,
          h("span", { class: "spacer" }),
          view.select ? h("span", { class: "hint" }, `${ids.length} selected`) : null,
          h("button", { type: "button", class: "small", disabled: !ids.length || state.busy, onclick: () => act("/api/approve", { ids, on: true }) }, "Approve selected"),
          h("button", { type: "button", class: "small", disabled: !ids.length || state.busy, onclick: () => act("/api/approve", { ids, on: false }) }, "Unapprove"),
          h("button", { type: "button", class: "small danger", disabled: !ids.length || state.busy, onclick: rejectSelected }, "Reject"),
          h("button", { type: "button", class: "small", disabled: !ids.length || state.busy, onclick: flagSelected }, "Flag for retouch"),
          h("button", { type: "button", class: "small", disabled: !ids.length || state.busy, onclick: () => act("/api/retouch", { ids, on: false }) }, "Clear flag"),
          h("button", { type: "button", class: "small", disabled: !(c.edited || c.awaiting) || state.busy, onclick: () => act("/api/approve", { ids: "unflagged", on: true }) }, "Approve all unflagged"),
          h("button", { type: "button", class: "small", disabled: !(c.edited || c.awaiting) || state.busy, onclick: () => act("/api/approve", { ids: "all", on: true }) }, "Approve all"),
        )
      : null,
    job.zip?.length ? h("p", { class: "notice ok" }, `Archive: ${job.zip.join(", ")}`) : null,
    list.length ? (view.filter === "cut" ? cutGrid(list) : photoGrid(list, { after: view.mode === "after", select: view.select })) : h("p", { class: "empty" }, "Nothing here."),
  );
  const aside = h(
    "aside",
    { class: "card aside" },
    h("h3", {}, "Client gallery"),
    h("p", {}, h("strong", {}, `${c.delivered.toLocaleString()} delivered`), ` of ${c.edited.toLocaleString()} finished (${c.raw.toLocaleString()} shot)`, c.awaiting ? `; ${c.awaiting} awaiting Lightroom` : ""),
    h("p", { class: "hint" }, `${c.approved} approved · ${c.flagged} flagged for retouch · ${c.edited - c.approved} not yet approved · ${c.failed} failed`),
    h("h3", { class: "mt12" }, "Finished, by VIP level"),
    h("div", { class: "legend" }, [...LEVELS.map(([id, label]) => h("div", {}, h("span", { class: "lv" }, label), String(c.byLevel[id] ?? 0))), h("div", {}, h("span", { class: "lv" }, "Details"), String(c.details ?? 0))]),
    h("h3", { class: "mt12" }, "Files"),
    h("p", { class: "break" }, h("code", {}, job.output)),
    h("p", {}, "Full-size JPEGs are in ", h("code", {}, "edited\\"), "; the client gallery is ", h("code", {}, "gallery\\index.html"), " — upload or send that folder together with ", h("code", {}, "edited\\"), ". It shows only approved photos, with no levels, counts or unedited frames."),
  );
  return h("div", { class: "layout" }, main, aside);
}

/** What the last Lightroom export taught, and the lessons the style took from it. */
function learningBox(/** @type {any} */ learning) {
  if (!learning.corrected && !learning.lessons.length) return h("p", { class: "notice ok" }, `Your export matched the proposals on all ${learning.frames} frame${learning.frames === 1 ? "" : "s"}: nothing to learn this time.`);
  return h(
    "div",
    { class: "notice" },
    h("strong", {}, `What you changed in Lightroom (${learning.corrected} of ${learning.frames} frames)`),
    learning.summary.length ? h("ul", { class: "plain" }, learning.summary.map((/** @type {string} */ s) => h("li", {}, s))) : null,
    learning.lessons.length
      ? h("p", { class: "m0" }, h("strong", {}, "The style learned: "), learning.lessons.map((/** @type {any} */ l) => `${l.path} ${l.median > 0 ? "+" : ""}${l.median} on ${l.frames} frames → base moved ${l.nudgedBy > 0 ? "+" : ""}${l.nudgedBy}`).join("; "), learning.canUndo ? h("button", { type: "button", class: "small ml8", disabled: state.busy, onclick: () => call("/api/learning/undo") }, "Undo") : null)
      : null,
  );
}

/** Studio name, watermark and web size for the client gallery; saved for every job. */
function galleryOptions() {
  const g = state.settings.gallery ?? {};
  if (!galleryForm.loaded) {
    galleryForm.studioName = g.studioName ?? "";
    galleryForm.watermark = g.watermark?.file ?? "";
    galleryForm.position = g.watermark?.position ?? "bottom-right";
    galleryForm.loaded = true;
  }
  const save = async () => {
    const body = { studioName: galleryForm.studioName.trim(), watermark: galleryForm.watermark.trim() ? { file: galleryForm.watermark.trim(), position: galleryForm.position } : null };
    status("Saving gallery options and writing the gallery again…");
    const res = await call("/api/gallery/settings", [body]);
    if (res) status("Gallery options saved; the gallery has been written again.");
  };
  return h(
    "div",
    { class: "notice" },
    h("div", { class: "field" }, h("label", {}, "Studio name (gallery title)"), h("input", { type: "text", value: galleryForm.studioName, maxlength: 80, oninput: (/** @type {Event} */ e) => { galleryForm.studioName = /** @type {HTMLInputElement} */ (e.target).value; } })),
    h("div", { class: "field" }, h("label", {}, "Watermark PNG (optional; transparency is honoured)"), h("input", { type: "text", value: galleryForm.watermark, placeholder: "C:\\Studio\\logo.png", spellcheck: "false", oninput: (/** @type {Event} */ e) => { galleryForm.watermark = /** @type {HTMLInputElement} */ (e.target).value; } })),
    h("div", { class: "field" }, h("label", {}, "Watermark position"), h("div", { class: "choices" }, ["bottom-right", "bottom-left", "top-right", "top-left", "center"].map((pos) => h("button", { type: "button", "aria-pressed": String(galleryForm.position === pos), onclick: () => { galleryForm.position = pos; draw(); } }, pos.replace("-", " "))))),
    h("p", { class: "hint" }, "Gallery copies are 2048 px on the long edge with location data removed; the full-size files in edited\\ are untouched."),
    h("div", { class: "row" }, h("button", { type: "button", class: "primary", disabled: state.busy, onclick: save }, "Save and rewrite gallery")),
  );
}

async function act(/** @type {string} */ path, /** @type {unknown} */ body) {
  const res = await call(path, [body]);
  if (res) {
    view.selected.clear();
    await refreshState();
    await refreshPhotos(true);
    draw();
  }
}

async function rejectSelected() {
  const n = view.selected.size;
  if (!confirm(`Set ${n} photo${n === 1 ? "" : "s"} aside? They leave the gallery and the Lightroom hand-off, and can be brought back from Cut.`)) return;
  await act("/api/reject", { ids: [...view.selected] });
}

async function flagSelected() {
  const note = prompt("Note for the retoucher (optional):", "") ?? "";
  await act("/api/retouch", { ids: [...view.selected], on: true, ...(note && { note }) });
}

async function downloadZip() {
  status("Packing the archive of approved photos…");
  const res = await call("/api/zip");
  if (res?.archives) {
    status(`Archive written: ${res.archives.join(", ")}`);
    await refreshState();
    draw();
  }
}

// ---------- Detail dialog ----------

function openDetail(/** @type {any} */ p) {
  const dialog = /** @type {HTMLDialogElement} */ ($("detail"));
  const hasAfter = p.after || p.preview;
  let mode = hasAfter ? "after" : "before";
  const img = h("img", { alt: p.name });
  const draw2 = () => {
    img.setAttribute("src", withToken(mode === "after" ? `/api/after/${p.id}` : `/api/thumb/${p.id}`));
    for (const b of dialog.querySelectorAll(".choices button")) b.setAttribute("aria-pressed", String(b.textContent?.toLowerCase() === mode));
  };
  const adj = p.recipe ?? {};
  const rows = Object.entries(adj).flatMap(([k, v]) => (typeof v === "object" && v ? Object.entries(v).map(([k2, v2]) => [`${k}.${k2}`, typeof v2 === "object" ? JSON.stringify(v2) : String(v2)]) : [[k, String(v)]]));
  const j = p.judge;
  dialog.replaceChildren(
    h(
      "div",
      { class: "head" },
      h("div", {}, h("h3", {}, p.name), h("span", { class: "hint" }, [p.camera, p.capturedAt ? new Date(p.capturedAt).toLocaleString() : "", p.width && p.height ? `${p.width}×${p.height}` : "", p.faces ? `${p.faces} face${p.faces === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · "))),
      h("div", { class: "row" }, hasAfter ? h("div", { class: "choices" }, ["before", "after"].map((m) => h("button", { type: "button", class: "small", "aria-pressed": String(mode === m), onclick: () => { mode = m; draw2(); } }, m === "before" ? "Before" : m === "after" && p.preview && !p.after ? "Preview" : "After"))) : null, p.after ? h("a", { class: "pill", href: withToken(`/api/file/${p.id}`), download: "" }, "Full size") : null, h("button", { type: "button", onclick: () => dialog.close() }, "Close")),
    ),
    h(
      "div",
      { class: "body" },
      img,
      h(
        "div",
        {},
        h("h3", {}, "Edit"),
        rows.length ? h("dl", {}, rows.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])) : h("p", { class: "hint" }, "Not edited yet."),
        p.recipeSource ? h("p", { class: "hint" }, `Settings from ${p.recipeSource === "llm" ? "the model" : p.recipeSource === "imagen" ? "Imagen" : "measured statistics"}.`) : null,
        p.recipeNote ? h("p", { class: "notice warn" }, p.recipeNote) : null,
        p.correction ? h("p", { class: "hint" }, `You changed in Lightroom: ${Object.entries(p.correction).map(([k, v]) => (k === "cropped" ? "cropped" : `${k} ${typeof v === "number" && v > 0 ? "+" : ""}${v}`)).join(", ")}.`) : null,
        j ? h("p", { class: "hint" }, `Culling judgement — sharp ${Math.round(j.sharpSubject * 100)}%, eyes ${Math.round(j.eyesOpen * 100)}%, expression ${Math.round(j.expression * 100)}%, composition ${Math.round(j.composition * 100)}%${j.technicalIssue ? ` · ${j.technicalIssue}` : ""}`) : null,
        p.eyesShut ? h("p", { class: "notice warn" }, "Rekognition: eyes shut on someone who matters.") : null,
        p.qc ? h("p", { class: p.qc.ok ? "notice ok" : "notice warn" }, `Quality check: ${p.qc.ok ? "passed" : p.qc.flags.join(", ") || "needs a look"} · style match ${p.qc.styleMatch}%${p.qc.note ? ` · ${p.qc.note}` : ""}`) : null,
        p.cutReason ? h("p", { class: "notice" }, `Cut: ${CUT_REASONS[/** @type {keyof CUT_REASONS} */ (p.cutReason)] ?? p.cutReason}${p.cutNote ? ` — ${p.cutNote}` : ""}`) : null,
        p.sidecar ? h("p", { class: "hint break" }, `For Lightroom: ${p.sidecar}`) : null,
        p.error ? h("p", { class: "notice bad" }, p.error) : null,
        p.state === "edited"
          ? h(
              "div",
              { class: "row mt10 wrap" },
              h("button", { type: "button", class: "small", onclick: () => { dialog.close(); act("/api/approve", { ids: [p.id], on: !p.approved }); } }, p.approved ? "Un-approve" : "Approve"),
              h("button", { type: "button", class: "small", onclick: () => { dialog.close(); view.selected = new Set([p.id]); flagSelected(); } }, "Flag for retouch"),
              p.retouch ? h("button", { type: "button", class: "small", onclick: () => { dialog.close(); act("/api/retouch", { ids: [p.id], on: false }); } }, "Clear flag") : null,
            )
          : null,
        p.state === "cut" ? h("button", { type: "button", class: "small mt10", onclick: () => { dialog.close(); call("/api/restore", [{ ids: [p.id] }]); } }, "Bring back and edit") : null,
      ),
    ),
  );
  draw2();
  dialog.showModal();
}

// ---------- Boot ----------

(async () => {
  if (location.hash === "#adobe-ok") {
    history.replaceState(null, "", location.pathname + location.search);
    status("Signed in to Adobe.");
  }
  await refreshState();
  await refreshPhotos(true);
  lastSignature = JSON.stringify(state) + lastPhotosKey;
  draw();
  schedule();
})();
