import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { AdobeAuth } from "./auth.js";
import { LightroomClient, parseGuardedJson } from "./lightroom.js";

const dir = mkdtempSync(path.join(tmpdir(), "vivah-adobe-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Call = { method: string; url: string; headers: Record<string, string>; body?: Uint8Array | string };

/** A fake Adobe: records every request and answers from a script keyed by method + path. */
function fakeAdobe(script: Record<string, (call: Call, n: number) => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const seen = new Map<string, number>();
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const body = init?.body instanceof Uint8Array ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : (init?.body as string | undefined);
    const call: Call = { method: init?.method ?? "GET", url, headers, ...(body !== undefined && { body }) };
    calls.push(call);
    const key = `${call.method} ${new URL(url).pathname}`;
    const handler = script[key] ?? script[`${call.method} *`];
    if (!handler) return new Response("not scripted: " + key, { status: 500 });
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    return handler(call, n);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

/** Lightroom answers with the anti-hijack prefix; the IMS token service answers plain JSON. */
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(`while (1) {}\n${JSON.stringify(body)}`, { status, headers: { "content-type": "application/json", ...headers } });
const plain = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function signedInAuth(fetchImpl: typeof fetch): Promise<AdobeAuth> {
  const auth = new AdobeAuth({ clientId: "cid", redirectUri: "http://localhost:1/cb", tokenFile: path.join(dir, `${Math.random()}.json`), fetch: fetchImpl, imsBase: "https://ims.test" });
  const pending = auth.beginSignIn();
  await auth.complete("the-code", pending.state);
  return auth;
}

describe("parseGuardedJson", () => {
  it("strips Lightroom's anti-hijack prefix", () => {
    expect(parseGuardedJson('while (1) {}\n{"id":"x"}')).toEqual({ id: "x" });
    expect(parseGuardedJson('{"id":"y"}')).toEqual({ id: "y" });
    expect(parseGuardedJson("")).toEqual({});
  });
});

describe("AdobeAuth", () => {
  it("signs in with PKCE, keeps tokens on disk, refreshes early and signs out", async () => {
    const { fetchImpl, calls } = fakeAdobe({
      "POST /ims/token/v3": (call, n) => {
        const body = new URLSearchParams(call.body as string);
        if (n === 1) {
          expect(body.get("grant_type")).toBe("authorization_code");
          expect(body.get("code")).toBe("the-code");
          expect(body.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{40,}$/);
          return plain({ access_token: "a1", refresh_token: "r1", expires_in: 60 });
        }
        expect(body.get("grant_type")).toBe("refresh_token");
        expect(body.get("refresh_token")).toBe("r1");
        return plain({ access_token: "a2", expires_in: 3600 });
      },
    });
    const tokenFile = path.join(dir, "tokens.json");
    const auth = new AdobeAuth({ clientId: "cid", redirectUri: "http://localhost:1/cb", tokenFile, fetch: fetchImpl, imsBase: "https://ims.test" });
    expect((await auth.status()).signedIn).toBe(false);
    const pending = auth.beginSignIn();
    const url = new URL(pending.url);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toContain("lr_partner_apis");
    await expect(auth.complete("the-code", "wrong-state")).rejects.toThrow(/did not match/);
    await auth.complete("the-code", pending.state);
    expect((await auth.status()).signedIn).toBe(true);

    // 60 s is inside the early-refresh window, so the first use refreshes; the new token has no refresh token and keeps the old one.
    expect(await auth.accessToken()).toBe("a2");
    expect(calls.filter((c) => c.url.endsWith("/ims/token/v3"))).toHaveLength(2);
    expect(await auth.accessToken()).toBe("a2");

    const again = new AdobeAuth({ clientId: "cid", redirectUri: "http://localhost:1/cb", tokenFile, fetch: fetchImpl, imsBase: "https://ims.test" });
    expect(await again.accessToken()).toBe("a2");
    await again.signOut();
    await expect(again.accessToken()).rejects.toThrow(/Sign in/);
  });
});

describe("LightroomClient.editPhoto", () => {
  it("creates the asset, uploads the original, applies the XMP, starts the export and collects the JPEG when it is ready", async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const { fetchImpl, calls } = fakeAdobe({
      "POST /ims/token/v3": () => plain({ access_token: "tok", refresh_token: "r", expires_in: 3600 }),
      "GET /v2/account": () => json({ id: "acct", entitlement: { status: "subscriber" } }),
      "GET /v2/catalog": () => json({ id: "cat1" }),
      "PUT *": (call) => {
        if (call.url.endsWith("/master")) {
          expect(call.headers["content-type"]).toBe("application/octet-stream");
          expect(call.body).toEqual(new Uint8Array([1, 2, 3]));
        } else if (call.url.endsWith("/xmp/develop")) {
          expect(call.headers["content-type"]).toBe("application/rdf+xml");
          expect(call.body).toContain("crs:Exposure2012");
        } else {
          const body = JSON.parse(call.body as string) as { subtype: string; payload: { importSource: { fileName: string; importedBy: string } } };
          expect(body.subtype).toBe("image");
          expect(body.payload.importSource).toMatchObject({ fileName: "IMG_1.CR2", importedBy: "acct" });
        }
        return new Response("", { status: 201 });
      },
      "POST *": (call) => {
        expect(call.url).toMatch(/\/exports$/);
        expect(JSON.parse(call.body as string)).toEqual({ output_settings: { long_side: "fullsize", mime_type: "image/jpeg" } });
        const assetPath = new URL(call.url).pathname.replace(/\/exports$/, "");
        return json({ base: "https://lr.test/v2/catalogs/cat1/", links: { "/rels/export": { href: `${assetPath.replace("/v2/catalogs/cat1/", "")}/exports/exp1` } } }, 202);
      },
      "GET *": (call, n) => {
        expect(call.url).toMatch(/\/exports\/exp1$/);
        if (n === 1) return new Response("", { status: 202, headers: { "retry-after": "0" } });
        return new Response(jpeg, { status: 200, headers: { "content-type": "image/jpeg" } });
      },
    });
    const auth = await signedInAuth(fetchImpl);
    const client = new LightroomClient({ auth, base: "https://lr.test", fetch: fetchImpl, sleep: async () => undefined });
    const out = await client.editPhoto({ bytes: new Uint8Array([1, 2, 3]), fileName: "IMG_1.CR2", contentType: "application/octet-stream", xmp: '<x:xmpmeta crs:Exposure2012="+0.50"/>', captureDate: "2024-01-01T10:00:00" });
    expect([...out]).toEqual([...jpeg]);
    const apiCalls = calls.filter((c) => c.url.startsWith("https://lr.test"));
    expect(apiCalls.map((c) => `${c.method} ${new URL(c.url).pathname.replace(/[0-9a-f]{32}/, "{id}")}`)).toEqual([
      "GET /v2/account",
      "GET /v2/catalog",
      "PUT /v2/catalogs/cat1/assets/{id}",
      "PUT /v2/catalogs/cat1/assets/{id}/master",
      "PUT /v2/catalogs/cat1/assets/{id}/xmp/develop",
      "POST /v2/catalogs/cat1/assets/{id}/exports",
      "GET /v2/catalogs/cat1/assets/{id}/exports/exp1",
      "GET /v2/catalogs/cat1/assets/{id}/exports/exp1",
    ]);
    for (const c of apiCalls) {
      expect(c.headers.authorization).toBe("Bearer tok");
      expect(c.headers["x-api-key"]).toBe("cid");
    }
  });

  it("explains a refused sign-in and an account without a catalog", async () => {
    const { fetchImpl } = fakeAdobe({
      "POST /ims/token/v3": () => plain({ access_token: "tok", refresh_token: "r", expires_in: 3600 }),
      "GET /v2/account": (_c, n) => (n === 1 ? json({ code: 4300, description: "Access Forbidden" }, 403) : json({ id: "acct" })),
      "GET /v2/catalog": () => json({ code: 1000, description: "Resource not found" }, 404),
    });
    const client = new LightroomClient({ auth: await signedInAuth(fetchImpl), base: "https://lr.test", fetch: fetchImpl, sleep: async () => undefined });
    await expect(client.catalog()).rejects.toThrow(/Access Forbidden/);
    await expect(client.catalog()).rejects.toThrow(/Resource not found/);
  });

  it("waits and retries when Lightroom rate-limits", async () => {
    const { fetchImpl, calls } = fakeAdobe({
      "POST /ims/token/v3": () => plain({ access_token: "tok", refresh_token: "r", expires_in: 3600 }),
      "GET /v2/account": (_c, n) => (n < 3 ? json({ code: 429, description: "Too Many Requests" }, 429, { "retry-after": "1" }) : json({ id: "acct" })),
      "GET /v2/catalog": () => json({ id: "cat" }),
    });
    const waits: number[] = [];
    const client = new LightroomClient({ auth: await signedInAuth(fetchImpl), base: "https://lr.test", fetch: fetchImpl, sleep: async (ms) => void waits.push(ms) });
    expect(await client.catalog()).toEqual({ catalogId: "cat", accountId: "acct" });
    expect(waits).toEqual([1000, 1000]);
    expect(calls.filter((c) => c.url.endsWith("/v2/account"))).toHaveLength(3);
  });
});
