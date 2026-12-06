import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { VivahError } from "@vivahlens/core";

/**
 * Signing in to Adobe for the Lightroom cloud API. The API acts on a Lightroom customer's own catalog, so it uses the
 * Authorization Code flow with PKCE: the browser goes to Adobe, the person signs in, Adobe sends a code back to this
 * program's local redirect page, and the code is exchanged for tokens. A client secret is used when configured (Adobe
 * "Web App" credentials) and not needed otherwise ("Single Page App" credentials).
 */
export interface AdobeConfig {
  clientId: string;
  clientSecret?: string;
  /** Must match a redirect URI registered on the Adobe credential, e.g. http://localhost:8787/adobe/callback. */
  redirectUri: string;
  scopes?: string;
  /** Where tokens are kept between runs. */
  tokenFile: string;
  /** Replaces fetch (tests). */
  fetch?: typeof fetch;
  imsBase?: string;
}

export interface Tokens {
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms. */
  expiresAt: number;
}

export interface AdobeStatus {
  configured: boolean;
  signedIn: boolean;
  /** Epoch ms when the current access token ends, when signed in. */
  expiresAt?: number;
  clientId?: string;
  redirectUri?: string;
}

export const DEFAULT_SCOPES = "openid,AdobeID,lr_partner_apis,lr_partner_rendition_apis,offline_access";
const IMS = "https://ims-na1.adobelogin.com";
/** Refresh this long before the token ends, so a long export never hits an expired token half-way. */
const EARLY_MS = 120_000;

const base64url = (b: Buffer): string => b.toString("base64url");

export interface PendingSignIn {
  state: string;
  verifier: string;
  url: string;
}

export class AdobeAuth {
  private tokens: Tokens | undefined;
  private loaded = false;
  private pending: PendingSignIn | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly ims: string;

  constructor(private readonly config: AdobeConfig) {
    this.fetchImpl = config.fetch ?? fetch;
    this.ims = config.imsBase ?? IMS;
  }

  /** An auth object from the environment: ADOBE_CLIENT_ID, ADOBE_CLIENT_SECRET (optional), ADOBE_SCOPES (optional). Undefined when no client id is set. */
  static fromEnv(env: NodeJS.ProcessEnv, opts: { redirectUri: string; tokenFile: string }): AdobeAuth | undefined {
    const clientId = env.ADOBE_CLIENT_ID?.trim();
    if (!clientId) return undefined;
    return new AdobeAuth({
      clientId,
      ...(env.ADOBE_CLIENT_SECRET?.trim() && { clientSecret: env.ADOBE_CLIENT_SECRET.trim() }),
      ...(env.ADOBE_SCOPES?.trim() && { scopes: env.ADOBE_SCOPES.trim() }),
      redirectUri: opts.redirectUri,
      tokenFile: opts.tokenFile,
    });
  }

  get clientId(): string {
    return this.config.clientId;
  }

  async status(): Promise<AdobeStatus> {
    await this.load();
    const t = this.tokens;
    const signedIn = t !== undefined && (t.expiresAt > Date.now() || t.refreshToken !== undefined);
    return { configured: true, signedIn, ...(signedIn && { expiresAt: t.expiresAt }), clientId: this.config.clientId, redirectUri: this.config.redirectUri };
  }

  /** Starts a sign-in: the URL to open in the browser. The state and PKCE verifier are kept until `complete` is called. */
  beginSignIn(): PendingSignIn {
    const verifier = base64url(randomBytes(48));
    const challenge = base64url(createHash("sha256").update(verifier).digest());
    const state = base64url(randomBytes(18));
    const params = new URLSearchParams({
      client_id: this.config.clientId,
      scope: this.config.scopes ?? DEFAULT_SCOPES,
      response_type: "code",
      redirect_uri: this.config.redirectUri,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    this.pending = { state, verifier, url: `${this.ims}/ims/authorize/v2?${params}` };
    return this.pending;
  }

  /** Finishes a sign-in with the code Adobe sent to the redirect page. */
  async complete(code: string, state: string): Promise<void> {
    const pending = this.pending;
    if (!pending || pending.state !== state) throw new VivahError("ADOBE_AUTH", "The sign-in reply did not match the sign-in that was started. Try signing in again.");
    this.pending = undefined;
    const body = new URLSearchParams({ grant_type: "authorization_code", client_id: this.config.clientId, code, code_verifier: pending.verifier, redirect_uri: this.config.redirectUri });
    if (this.config.clientSecret) body.set("client_secret", this.config.clientSecret);
    this.tokens = await this.tokenRequest(body);
    await this.save();
  }

  /** A valid access token, refreshed when it is about to end. */
  async accessToken(): Promise<string> {
    await this.load();
    const t = this.tokens;
    if (!t) throw new VivahError("ADOBE_NOT_SIGNED_IN", "Sign in to Adobe first.");
    if (t.expiresAt - EARLY_MS > Date.now()) return t.accessToken;
    if (!t.refreshToken) {
      this.tokens = undefined;
      await this.save();
      throw new VivahError("ADOBE_NOT_SIGNED_IN", "The Adobe sign-in has expired. Sign in again.");
    }
    const body = new URLSearchParams({ grant_type: "refresh_token", client_id: this.config.clientId, refresh_token: t.refreshToken });
    if (this.config.clientSecret) body.set("client_secret", this.config.clientSecret);
    try {
      this.tokens = { ...(await this.tokenRequest(body)) };
      this.tokens.refreshToken ??= t.refreshToken;
    } catch (err) {
      this.tokens = undefined;
      await this.save();
      throw err instanceof VivahError ? new VivahError("ADOBE_NOT_SIGNED_IN", `The Adobe sign-in could not be renewed (${err.message}). Sign in again.`) : err;
    }
    await this.save();
    return this.tokens.accessToken;
  }

  async signOut(): Promise<void> {
    this.tokens = undefined;
    this.pending = undefined;
    await this.save();
  }

  private async tokenRequest(body: URLSearchParams): Promise<Tokens> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.ims}/ims/token/v3`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
    } catch (err) {
      throw new VivahError("ADOBE_AUTH", `Could not reach Adobe sign-in: ${err instanceof Error ? err.message : String(err)}`, true);
    }
    const text = await res.text();
    let json: { access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string } = {};
    try {
      json = JSON.parse(text);
    } catch {
      json = {};
    }
    if (!res.ok || !json.access_token) {
      throw new VivahError("ADOBE_AUTH", `Adobe sign-in failed (${res.status}): ${json.error_description ?? json.error ?? text.slice(0, 200)}`);
    }
    return { accessToken: json.access_token, ...(json.refresh_token && { refreshToken: json.refresh_token }), expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000 };
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const parsed = JSON.parse(await fs.readFile(this.config.tokenFile, "utf8")) as Partial<Tokens> & { clientId?: string };
      if (parsed.clientId === this.config.clientId && typeof parsed.accessToken === "string" && typeof parsed.expiresAt === "number") {
        this.tokens = { accessToken: parsed.accessToken, expiresAt: parsed.expiresAt, ...(parsed.refreshToken && { refreshToken: parsed.refreshToken }) };
      }
    } catch {
      this.tokens = undefined;
    }
  }

  private async save(): Promise<void> {
    await fs.mkdir(path.dirname(this.config.tokenFile), { recursive: true });
    if (!this.tokens) {
      await fs.rm(this.config.tokenFile, { force: true });
      return;
    }
    await fs.writeFile(this.config.tokenFile, JSON.stringify({ clientId: this.config.clientId, ...this.tokens }), { mode: 0o600 });
  }
}
