import { randomBytes } from "node:crypto";
import { VivahError } from "@vivahlens/core";
import type { AdobeAuth } from "./auth.js";

/**
 * The Lightroom cloud API (lr.adobe.io): upload an original, give it develop settings, export a finished JPEG. Every
 * photo goes through Lightroom's real develop engine, RAW included, so the result is what Lightroom itself would make.
 */
export interface LightroomClientOptions {
  auth: AdobeAuth;
  base?: string;
  fetch?: typeof fetch;
  /** Device name recorded on each imported asset. */
  deviceName?: string;
  /** How long to wait for an export before giving up (default 3 minutes). */
  exportTimeoutMs?: number;
  /** Replaces the wait between polls (tests). */
  sleep?(ms: number): Promise<void>;
}

export interface EditInput {
  /** The original file (JPEG or camera RAW). */
  bytes: Uint8Array;
  fileName: string;
  /** "image/jpeg" for JPEGs; "application/octet-stream" for RAW files. */
  contentType: string;
  /** Develop settings as an XMP packet (see `recipeToXmp`). */
  xmp: string;
  /** Capture time in ISO-8601, when known. */
  captureDate?: string;
  signal?: AbortSignal;
}

export type ExportSize = "2048" | "4096" | "fullsize";

const BASE = "https://lr.adobe.io";
const JSON_GUARD = "while (1) {}";
const MAX_PART = 200 * 1024 * 1024;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Lightroom ids are 32 lowercase hex characters, made by the client. */
export const newAssetId = (): string => randomBytes(16).toString("hex");

export class LightroomClient {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private catalogId: string | undefined;
  private accountId: string | undefined;

  constructor(private readonly opts: LightroomClientOptions) {
    this.base = (opts.base ?? BASE).replace(/\/$/, "");
    this.fetchImpl = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? wait;
  }

  /** The signed-in account and its catalog; the first call checks that the account may use the API. */
  async catalog(): Promise<{ catalogId: string; accountId: string }> {
    if (this.catalogId && this.accountId) return { catalogId: this.catalogId, accountId: this.accountId };
    const account = (await this.json("GET", "/v2/account")) as { id?: string; entitlement?: { status?: string } };
    if (!account.id) throw new VivahError("ADOBE_REQUEST_FAILED", "Adobe did not return an account for this sign-in.");
    const catalog = (await this.json("GET", "/v2/catalog")) as { id?: string };
    if (!catalog.id) throw new VivahError("ADOBE_REQUEST_FAILED", "This Adobe account has no Lightroom catalog. Open Lightroom (the cloud version) once with this account, then try again.");
    this.accountId = account.id;
    this.catalogId = catalog.id;
    return { catalogId: catalog.id, accountId: account.id };
  }

  /** Creates an asset, uploads the original, applies the develop settings and returns the exported JPEG. */
  async editPhoto(input: EditInput, size: ExportSize = "fullsize"): Promise<Buffer> {
    const { catalogId, accountId } = await this.catalog();
    const assetId = newAssetId();
    const now = new Date().toISOString();
    const assets = `/v2/catalogs/${catalogId}/assets/${assetId}`;
    await this.json(
      "PUT",
      assets,
      {
        subtype: "image",
        payload: {
          userCreated: now,
          userUpdated: now,
          captureDate: input.captureDate ?? "0000-00-00T00:00:00",
          importSource: { fileName: input.fileName, importedOnDevice: this.opts.deviceName ?? "VivahLens", importedBy: accountId, importTimestamp: now },
        },
      },
      input.signal,
    );
    await this.uploadMaster(assets, input.bytes, input.contentType, input.signal);
    await this.raw("PUT", `${assets}/xmp/develop`, { body: input.xmp, contentType: "application/rdf+xml", signal: input.signal });

    const started = (await this.json("POST", `${assets}/exports`, { output_settings: { long_side: size, mime_type: "image/jpeg" } }, input.signal)) as { base?: string; links?: Record<string, { href?: string }> };
    const href = started.links?.["/rels/export"]?.href;
    if (!href) throw new VivahError("ADOBE_REQUEST_FAILED", "Lightroom accepted the export but gave no link to collect it from.");
    const url = new URL(href, `${this.base}/v2/catalogs/${catalogId}/`).toString();
    return this.collectExport(url, input.signal);
  }

  private async uploadMaster(assets: string, bytes: Uint8Array, contentType: string, signal?: AbortSignal): Promise<void> {
    if (bytes.length <= MAX_PART) {
      await this.raw("PUT", `${assets}/master`, { body: bytes, contentType, signal });
      return;
    }
    for (let start = 0; start < bytes.length; start += MAX_PART) {
      const end = Math.min(bytes.length, start + MAX_PART);
      await this.raw("PUT", `${assets}/master`, { body: bytes.subarray(start, end), contentType, signal, headers: { "content-range": `bytes ${start}-${end - 1}/${bytes.length}` } });
    }
  }

  private async collectExport(url: string, signal?: AbortSignal): Promise<Buffer> {
    const deadline = Date.now() + (this.opts.exportTimeoutMs ?? 180_000);
    let delay = 1500;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new VivahError("CANCELLED", "Stopped.");
      const res = await this.send("GET", url, { signal, accept: "image/jpeg, application/json" });
      if (res.status === 200 && (res.headers.get("content-type") ?? "").startsWith("image/")) return Buffer.from(await res.arrayBuffer());
      if (res.status === 200 || res.status === 202 || res.status === 404) {
        // Still rendering (a 404 can be the export not yet being there). Honour Retry-After when given.
        const retryAfter = Number(res.headers.get("retry-after"));
        await res.arrayBuffer().catch(() => undefined);
        await this.sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : delay);
        delay = Math.min(8000, delay * 1.5);
        continue;
      }
      throw await this.failure(res, "collecting the export");
    }
    throw new VivahError("ADOBE_REQUEST_FAILED", "Lightroom did not finish the export in time.", true);
  }

  private async json(method: string, pathOrUrl: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
    const res = await this.send(method, this.url(pathOrUrl), { signal, ...(body !== undefined && { body: JSON.stringify(body), contentType: "application/json" }) });
    const text = await res.text();
    if (!res.ok) throw this.failureFromText(res, text, `${method} ${pathOrUrl}`);
    return parseGuardedJson(text);
  }

  private async raw(method: string, pathOrUrl: string, opts: { body: BodyInit | Uint8Array; contentType: string; signal?: AbortSignal; headers?: Record<string, string> }): Promise<void> {
    const res = await this.send(method, this.url(pathOrUrl), opts);
    if (!res.ok) throw await this.failure(res, `${method} ${pathOrUrl}`);
    await res.arrayBuffer().catch(() => undefined);
  }

  private url(pathOrUrl: string): string {
    return pathOrUrl.startsWith("http") ? pathOrUrl : `${this.base}${pathOrUrl}`;
  }

  /** Sends one request, retrying on 429 and 503 with the wait Adobe asks for. */
  private async send(method: string, url: string, opts: { body?: BodyInit | Uint8Array; contentType?: string; signal?: AbortSignal; headers?: Record<string, string>; accept?: string }): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.opts.auth.accessToken();
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
        "x-api-key": this.opts.auth.clientId,
        accept: opts.accept ?? "application/json",
        ...(opts.contentType && { "content-type": opts.contentType }),
        ...opts.headers,
      };
      if (opts.body instanceof Uint8Array) headers["content-length"] = String(opts.body.byteLength);
      let res: Response;
      try {
        res = await this.fetchImpl(url, { method, headers, ...(opts.body !== undefined && { body: opts.body as BodyInit }), ...(opts.signal && { signal: opts.signal }), duplex: "half" } as RequestInit);
      } catch (err) {
        if (opts.signal?.aborted) throw new VivahError("CANCELLED", "Stopped.");
        throw new VivahError("ADOBE_REQUEST_FAILED", `Could not reach Lightroom: ${err instanceof Error ? err.message : String(err)}`, true);
      }
      if ((res.status === 429 || res.status === 503) && attempt < 4) {
        const retryAfter = Number(res.headers.get("retry-after"));
        await res.arrayBuffer().catch(() => undefined);
        await this.sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2000 * (attempt + 1));
        continue;
      }
      return res;
    }
  }

  private async failure(res: Response, doing: string): Promise<VivahError> {
    return this.failureFromText(res, await res.text().catch(() => ""), doing);
  }

  private failureFromText(res: Response, text: string, doing: string): VivahError {
    let detail = text.slice(0, 300);
    try {
      const parsed = parseGuardedJson(text) as { description?: string; code?: unknown; errors?: unknown };
      if (parsed && typeof parsed === "object" && parsed.description) detail = `${parsed.description}${parsed.errors ? ` ${JSON.stringify(parsed.errors)}` : ""}`;
    } catch {
      // not JSON
    }
    if (res.status === 401) return new VivahError("ADOBE_NOT_SIGNED_IN", `Adobe refused the sign-in while ${doing}. Sign in again.`);
    if (res.status === 403) return new VivahError("ADOBE_AUTH", `Adobe refused the request while ${doing} (${detail || "forbidden"}). Check that the credential has the Lightroom API enabled and the account has a Lightroom plan.`);
    if (res.status === 429) return new VivahError("ADOBE_RATE_LIMIT", `Lightroom is rate-limiting requests (${detail}).`, true);
    return new VivahError("ADOBE_REQUEST_FAILED", `Lightroom returned ${res.status} while ${doing}${detail ? `: ${detail}` : ""}`, res.status >= 500);
  }
}

/** Lightroom prefixes JSON bodies with `while (1) {}` against cross-site reads; strip it before parsing. */
export function parseGuardedJson(text: string): unknown {
  const trimmed = text.trimStart();
  const body = trimmed.startsWith(JSON_GUARD) ? trimmed.slice(JSON_GUARD.length) : trimmed;
  return body.trim() === "" ? {} : JSON.parse(body);
}
