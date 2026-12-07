import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";
import { AdobeAuth, LightroomClient, type AdobeStatus } from "@vivahlens/adobe";
import { ImagenClient } from "@vivahlens/imagen";
import { GeminiClient } from "@vivahlens/llm";
import { RekognitionClient } from "@vivahlens/rekognition";
import type { Engine } from "./job.js";

/** The paid services the pipeline leans on. Any of them may be absent; the page says what is missing and what to add. */
export interface Services {
  /** Faces, eyes, sharpness and who-is-who. */
  rekognition?: RekognitionClient;
  /** Judgement on thumbnails: culling, parts of the day, style settings, quality check. */
  llm?: GeminiClient;
  /** Editing in the photographer's own Imagen profile. */
  imagen?: ImagenClient;
  /** Adobe sign-in and the Lightroom cloud API. */
  adobe?: { auth: AdobeAuth; lightroom: LightroomClient };
}

export type ServiceName = "aws" | "llm" | "imagen" | "adobe";

export interface ServiceStatus {
  /** Keys are present. */
  configured: boolean;
  /** The last live check passed (undefined: not checked yet). */
  ok?: boolean;
  detail?: string;
  /** What to put in .env when not configured. */
  hint: string;
  checkedAt?: number;
}

const HINTS: Record<ServiceName, string> = {
  aws: "Set AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and AWS_REGION in .env (an IAM user with AmazonRekognitionFullAccess).",
  llm: "Set GEMINI_API_KEY in .env (Google AI Studio key).",
  imagen: "Set IMAGEN_API_KEY in .env (Imagen AI account with API access).",
  adobe: "Set ADOBE_CLIENT_ID in .env and sign in from the page header.",
};

/** Routes the app's `fetch` through HTTPS_PROXY / HTTP_PROXY when they are set (corporate networks). */
export function configureProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!(env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy)) return false;
  setGlobalDispatcher(new EnvHttpProxyAgent());
  return true;
}

export function buildServices(env: NodeJS.ProcessEnv, adobe: { redirectUri: string; tokenFile: string }): Services {
  const auth = AdobeAuth.fromEnv(env, adobe);
  return {
    ...(RekognitionClient.fromEnv(env) && { rekognition: RekognitionClient.fromEnv(env) }),
    ...(GeminiClient.fromEnv(env) && { llm: GeminiClient.fromEnv(env) }),
    ...(ImagenClient.fromEnv(env) && { imagen: ImagenClient.fromEnv(env) }),
    ...(auth && { adobe: { auth, lightroom: new LightroomClient({ auth }) } }),
  };
}

/** Every job's faces live in a collection named like this; a job deletes its own when it ends, unless the process is killed first. */
export const COLLECTION_PREFIX = "vivahlens-";

/** Deletes this app's face collections except `keep` (the live job's). Returns how many went; never throws. */
export async function sweepCollections(rekognition: Pick<RekognitionClient, "listCollections" | "deleteCollection">, keep?: string): Promise<number> {
  try {
    const stale = (await rekognition.listCollections()).filter((id) => id.startsWith(COLLECTION_PREFIX) && id !== keep);
    let removed = 0;
    for (const id of stale) await rekognition.deleteCollection(id).then(() => removed++, () => undefined);
    return removed;
  } catch {
    return 0;
  }
}

/** Keeps the latest live check of each service, for the header pills. */
export class ServiceMonitor {
  private status: Record<ServiceName, ServiceStatus>;
  private checking: Promise<void> | undefined;

  constructor(private readonly services: Services) {
    this.status = {
      aws: { configured: !!services.rekognition, hint: HINTS.aws },
      llm: { configured: !!services.llm, hint: HINTS.llm },
      imagen: { configured: !!services.imagen, hint: HINTS.imagen },
      adobe: { configured: !!services.adobe, hint: HINTS.adobe },
    };
  }

  async snapshot(): Promise<Record<ServiceName, ServiceStatus & { adobe?: AdobeStatus }>> {
    const adobe = this.services.adobe ? await this.services.adobe.auth.status() : undefined;
    return { ...this.status, adobe: { ...this.status.adobe, ...(adobe && { ok: adobe.signedIn, detail: adobe.signedIn ? "Signed in" : "Not signed in", adobe }) } };
  }

  /** Runs one cheap call against every configured service; results show in the page. Safe to call again. */
  check(): Promise<void> {
    if (this.checking) return this.checking;
    const run = async (name: ServiceName, work: () => Promise<string>) => {
      const current = this.status[name];
      if (!current.configured) return;
      try {
        this.status[name] = { ...current, ok: true, detail: await work(), checkedAt: Date.now() };
      } catch (err) {
        this.status[name] = { ...current, ok: false, detail: err instanceof Error ? err.message : String(err), checkedAt: Date.now() };
      }
    };
    this.checking = Promise.all([
      run("aws", async () => {
        await this.services.rekognition!.check();
        return "Rekognition reachable";
      }),
      run("llm", async () => `Gemini ${(await this.services.llm!.check()).model}`),
      run("imagen", async () => {
        const profiles = await this.services.imagen!.profiles();
        return `${profiles.length} profile(s)`;
      }),
    ]).then(() => undefined);
    this.checking.finally(() => (this.checking = undefined));
    return this.checking;
  }
}

/** Rough list prices, so the page can show what a run will cost before Start. */
export const PRICES = {
  /** Per Rekognition call (IndexFaces or SearchFaces). */
  rekognitionCall: 0.001,
  /** Gemini Flash-Lite class, per million tokens. */
  llmInputPerM: 0.1,
  llmOutputPerM: 0.4,
  /** Tokens a 512 px thumbnail costs. */
  imageTokens: 1107,
  /** Imagen, per edited photo (plan-dependent). */
  imagenPhoto: 0.08,
};

export interface Estimate {
  usd: number;
  lines: { what: string; usd: number }[];
}

/** What a run over `selected` frames out of `raw` will roughly cost with the given engine and services. */
export function estimateRun(args: { raw: number; selected: number; engine: Engine; services: Services; scanned: boolean }): Estimate {
  const lines: { what: string; usd: number }[] = [];
  const { raw, selected, services } = args;
  if (services.rekognition && !args.scanned) lines.push({ what: `Faces: ~${raw * 4} Rekognition calls`, usd: raw * 4 * PRICES.rekognitionCall });
  if (services.llm) {
    const cullTokens = raw * (PRICES.imageTokens + 150);
    const editTokens = args.engine === "imagen" ? 0 : selected * (3 * PRICES.imageTokens + 400);
    const qcTokens = args.engine === "sidecar" ? 0 : selected * (3 * PRICES.imageTokens + 200);
    const input = cullTokens + editTokens + qcTokens;
    const output = raw * 80 + selected * 120;
    lines.push({ what: `Gemini: ~${Math.round(input / 1000)}k tokens`, usd: (input / 1e6) * PRICES.llmInputPerM + (output / 1e6) * PRICES.llmOutputPerM });
  }
  if (args.engine === "imagen") lines.push({ what: `Imagen: ${selected} photos`, usd: selected * PRICES.imagenPhoto });
  if (args.engine === "adobe") lines.push({ what: "Adobe Lightroom: included in the subscription", usd: 0 });
  return { usd: Math.round(lines.reduce((s, l) => s + l.usd, 0) * 100) / 100, lines };
}
