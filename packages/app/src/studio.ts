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
