import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { StyleProfileSchema, type StyleProfile } from "@vivahlens/core";

/** Where VivahLens keeps what belongs to the studio rather than to one job: saved styles, the last folders, Adobe tokens. */
export function studioDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.VIVAHLENS_HOME) return env.VIVAHLENS_HOME;
  if (platform === "win32") return path.join(env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "VivahLens");
  if (platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "VivahLens");
  return path.join(env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "vivahlens");
}

export interface Settings {
  lastInput?: string;
  lastOutput?: string;
  lastReferences?: string;
  lastStyleId?: string;
  /** Jobs opened lately, newest first (at most ten). */
  recentJobs?: { output: string; input: string; eventType: string; openedAt: number }[];
  /** The client gallery: studio name, watermark, web size. */
  gallery?: { studioName?: string; watermark?: { file: string; position?: "bottom-right" | "bottom-left" | "top-right" | "top-left" | "center"; opacity?: number }; webEdgePx?: number; fullSizeLinks?: boolean };
  /** Service keys entered on the settings page (`AWS_ACCESS_KEY_ID`…). `.env` and the process environment win when set. */
  keys?: Record<string, string>;
}

/** The environment variables the settings page can hold, with what each is for. */
export const KEY_FIELDS: readonly { name: string; label: string; secret: boolean; hint: string }[] = [
  { name: "AWS_ACCESS_KEY_ID", label: "AWS access key id", secret: false, hint: "An IAM user with AmazonRekognitionFullAccess." },
  { name: "AWS_SECRET_ACCESS_KEY", label: "AWS secret access key", secret: true, hint: "" },
  { name: "AWS_REGION", label: "AWS region", secret: false, hint: "For example ap-south-1 or us-east-1." },
  { name: "GEMINI_API_KEY", label: "Gemini API key", secret: true, hint: "From Google AI Studio." },
  { name: "IMAGEN_API_KEY", label: "Imagen API key", secret: true, hint: "An Imagen AI account with API access." },
  { name: "ADOBE_CLIENT_ID", label: "Adobe client id", secret: false, hint: "A Developer Console project with the Lightroom Services API." },
  { name: "ADOBE_CLIENT_SECRET", label: "Adobe client secret", secret: true, hint: "Only for a Web App credential." },
  { name: "HTTPS_PROXY", label: "HTTPS proxy", secret: false, hint: "Only on a network that needs one, e.g. http://proxy.example.com:912." },
];

/** The environment the services are built from: the settings page's keys, with anything set in `.env` or the process winning. */
export function envWithKeys(env: NodeJS.ProcessEnv, keys: Record<string, string> | undefined): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const { name } of KEY_FIELDS) {
    const fromSettings = keys?.[name]?.trim();
    if (fromSettings && !env[name]?.trim()) out[name] = fromSettings;
  }
  return out;
}

/** The settings as the page may see them: which keys are set, never their values. */
export function settingsView(settings: Settings, env: NodeJS.ProcessEnv): Omit<Settings, "keys"> & { keys: Record<string, "settings" | "env" | "none"> } {
  const { keys, ...rest } = settings;
  const view: Record<string, "settings" | "env" | "none"> = {};
  for (const { name } of KEY_FIELDS) view[name] = env[name]?.trim() ? "env" : keys?.[name]?.trim() ? "settings" : "none";
  return { ...rest, keys: view };
}

export interface SavedStyle {
  id: string;
  name: string;
  summary: string;
  references: number;
  savedAt: number;
}

const slug = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "style";

export class Studio {
  constructor(readonly dir: string) {}

  get tokenFile(): string {
    return path.join(this.dir, "adobe-tokens.json");
  }

  async settings(): Promise<Settings> {
    try {
      return JSON.parse(await fs.readFile(path.join(this.dir, "settings.json"), "utf8")) as Settings;
    } catch {
      return {};
    }
  }

  async remember(patch: Settings): Promise<void> {
    const next = { ...(await this.settings()), ...patch };
    await fs.mkdir(this.dir, { recursive: true });
    await fs.writeFile(path.join(this.dir, "settings.json"), JSON.stringify(next, null, 2));
  }

  /** Puts a job at the top of the recent list (one entry per output folder, ten at most) and remembers its folders. */
  async rememberJob(job: { output: string; input: string; eventType: string }): Promise<void> {
    const current = await this.settings();
    const rest = (current.recentJobs ?? []).filter((j) => j.output !== job.output);
    await this.remember({ lastInput: job.input, lastOutput: job.output, recentJobs: [{ ...job, openedAt: Date.now() }, ...rest].slice(0, 10) });
  }

  async styles(): Promise<SavedStyle[]> {
    const dir = path.join(this.dir, "styles");
    let names: string[];
    try {
      names = (await fs.readdir(dir)).filter((n) => n.endsWith(".json"));
    } catch {
      return [];
    }
    const out: SavedStyle[] = [];
    for (const name of names) {
      try {
        const stat = await fs.stat(path.join(dir, name));
        const parsed = StyleProfileSchema.parse(JSON.parse(await fs.readFile(path.join(dir, name), "utf8")));
        out.push({ id: parsed.id, name: parsed.name, summary: parsed.summary, references: parsed.references ?? 0, savedAt: stat.mtimeMs });
      } catch {
        // not a style
      }
    }
    return out.sort((a, b) => b.savedAt - a.savedAt);
  }

  async style(id: string): Promise<StyleProfile | undefined> {
    try {
      return StyleProfileSchema.parse(JSON.parse(await fs.readFile(path.join(this.dir, "styles", `${slug(id)}.json`), "utf8")));
    } catch {
      return undefined;
    }
  }

  /** Keeps a learned style for future jobs. The id comes from the name, so saving the same name again replaces it. */
  async saveStyle(profile: StyleProfile): Promise<StyleProfile> {
    const saved = { ...profile, id: slug(profile.name) };
    const dir = path.join(this.dir, "styles");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${saved.id}.json`), JSON.stringify(saved, null, 2));
    return saved;
  }
}
