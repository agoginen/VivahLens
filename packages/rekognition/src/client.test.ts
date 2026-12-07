import { describe, expect, it } from "vitest";
import { RekognitionClient } from "./client.js";
import { signRequest } from "./sigv4.js";

describe("signRequest", () => {
  it("reproduces the signature from AWS's Signature Version 4 documentation example", () => {
    // "Examples of the complete Signature Version 4 signing process" (IAM ListUsers, 2015-08-30).
    const headers = signRequest({
      method: "GET",
      url: "https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08",
      headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
      body: "",
      region: "us-east-1",
      service: "iam",
      credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" },
      now: new Date("2015-08-30T12:36:00Z"),
    });
    expect(headers["x-amz-date"]).toBe("20150830T123600Z");
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7",
    );
    expect(headers.host).toBeUndefined();
  });

  it("signs the session token when there is one", () => {
    const headers = signRequest({ method: "POST", url: "https://rekognition.us-east-1.amazonaws.com/", headers: {}, body: "{}", region: "us-east-1", service: "rekognition", credentials: { accessKeyId: "a", secretAccessKey: "b", sessionToken: "tok" } });
    expect(headers["x-amz-security-token"]).toBe("tok");
    expect(headers.authorization).toContain("SignedHeaders=host;x-amz-date;x-amz-security-token");
  });
});

type Call = { target: string; body: Record<string, unknown>; headers: Record<string, string> };

function fakeAws(script: (call: Call, n: number) => { status?: number; body?: unknown; type?: string }) {
  const calls: Call[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string>;
    const call: Call = { target: headers["x-amz-target"]!.replace("RekognitionService.", ""), body: JSON.parse(init?.body as string), headers };
    calls.push(call);
    const reply = script(call, calls.filter((c) => c.target === call.target).length);
    const status = reply.status ?? 200;
    return new Response(JSON.stringify(reply.type ? { __type: `com.amazon#${reply.type}`, message: "nope" } : (reply.body ?? {})), { status, headers: { "content-type": "application/x-amz-json-1.1", ...(reply.type && { "x-amzn-errortype": `${reply.type}:` }) } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const client = (fetchImpl: typeof fetch) => new RekognitionClient({ region: "us-east-1", credentials: { accessKeyId: "AKIA", secretAccessKey: "s" }, fetch: fetchImpl, sleep: async () => undefined });

describe("RekognitionClient", () => {
  it("indexes faces with every attribute and reads them back, then searches by face id", async () => {
    const { fetchImpl, calls } = fakeAws((call) => {
      if (call.target === "CreateCollection") return { body: { StatusCode: 200 } };
      if (call.target === "IndexFaces") {
        expect(call.body).toMatchObject({ CollectionId: "vivahlens-job1", ExternalImageId: "p01", DetectionAttributes: ["ALL"], QualityFilter: "AUTO" });
        expect(typeof (call.body.Image as { Bytes: string }).Bytes).toBe("string");
        return {
          body: {
            FaceRecords: [
              { Face: { FaceId: "f1", ExternalImageId: "p01", Confidence: 99.9 }, FaceDetail: { BoundingBox: { Width: 0.2, Height: 0.3, Left: 0.1, Top: 0.1 }, EyesOpen: { Value: true, Confidence: 97 }, Quality: { Brightness: 60, Sharpness: 80 }, Pose: { Yaw: 5 } } },
              { Face: {}, FaceDetail: { BoundingBox: { Width: 0.01, Height: 0.01, Left: 0, Top: 0 } } },
            ],
            UnindexedFaces: [],
          },
        };
      }
      if (call.target === "SearchFaces") {
        expect(call.body).toEqual({ CollectionId: "vivahlens-job1", FaceId: "f1", FaceMatchThreshold: 85, MaxFaces: 200 });
        return { body: { SearchedFaceId: "f1", FaceMatches: [{ Similarity: 98.2, Face: { FaceId: "f7", ExternalImageId: "p09" } }, { Similarity: 91.0, Face: { FaceId: "f3" } }] } };
      }
      return { status: 400, type: "InvalidParameterException" };
    });
    const c = client(fetchImpl);
    await c.createCollection("vivahlens-job1");
    const faces = await c.indexFaces({ collectionId: "vivahlens-job1", bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), externalImageId: "p01" });
    expect(faces).toEqual([{ faceId: "f1", detail: expect.objectContaining({ EyesOpen: { Value: true, Confidence: 97 } }) }]);
    expect(await c.searchFaces({ collectionId: "vivahlens-job1", faceId: "f1" })).toEqual([
      { faceId: "f7", similarity: 98.2, externalImageId: "p09" },
      { faceId: "f3", similarity: 91.0 },
    ]);
    expect(calls.every((call) => call.headers.authorization?.startsWith("AWS4-HMAC-SHA256 Credential=AKIA/") && call.headers["content-type"] === "application/x-amz-json-1.1")).toBe(true);
    expect(c.usage.calls).toEqual({ CreateCollection: 1, IndexFaces: 1, SearchFaces: 1 });
  });

  it("retries throttling and explains bad credentials", async () => {
    const { fetchImpl, calls } = fakeAws((call, n) => {
      if (call.target === "ListCollections") return n < 3 ? { status: 400, type: "ThrottlingException" } : { body: { CollectionIds: [] } };
      return { status: 403, type: "UnrecognizedClientException" };
    });
    const c = client(fetchImpl);
    await c.check();
    expect(calls.filter((x) => x.target === "ListCollections")).toHaveLength(3);
    await expect(c.indexFaces({ collectionId: "x", bytes: new Uint8Array([1]), externalImageId: "p" })).rejects.toThrow(/refused the credentials \(UnrecognizedClientException/);
  });

  it("treats an existing collection and a missing one on delete as success", async () => {
    const { fetchImpl } = fakeAws((call) => (call.target === "CreateCollection" ? { status: 400, type: "ResourceAlreadyExistsException" } : { status: 400, type: "ResourceNotFoundException" }));
    const c = client(fetchImpl);
    await expect(c.createCollection("a")).resolves.toBeUndefined();
    await expect(c.deleteCollection("a")).resolves.toBeUndefined();
  });

  it("lists every collection across pages", async () => {
    const { fetchImpl, calls } = fakeAws((call) => (call.body.NextToken ? { body: { CollectionIds: ["vivahlens-b"] } } : { body: { CollectionIds: ["vivahlens-a", "other"], NextToken: "t1" } }));
    await expect(client(fetchImpl).listCollections()).resolves.toEqual(["vivahlens-a", "other", "vivahlens-b"]);
    expect(calls.map((c) => c.body.NextToken)).toEqual([undefined, "t1"]);
  });

  it("searches the collection with a picture of someone", async () => {
    const { fetchImpl, calls } = fakeAws(() => ({ body: { FaceMatches: [{ Similarity: 96.5, Face: { FaceId: "f9", ExternalImageId: "p12" } }, { Similarity: 88, Face: {} }] } }));
    await expect(client(fetchImpl).searchFacesByImage({ collectionId: "c", bytes: new Uint8Array([1, 2, 3]) })).resolves.toEqual([{ faceId: "f9", similarity: 96.5, externalImageId: "p12" }]);
    expect(calls[0]!.target).toBe("SearchFacesByImage");
    expect(calls[0]!.body).toMatchObject({ CollectionId: "c", FaceMatchThreshold: 85, Image: { Bytes: Buffer.from([1, 2, 3]).toString("base64") } });
  });

  it("is absent without credentials in the environment", () => {
    expect(RekognitionClient.fromEnv({})).toBeUndefined();
    expect(RekognitionClient.fromEnv({ AWS_ACCESS_KEY_ID: "a", AWS_SECRET_ACCESS_KEY: "b" })).toBeInstanceOf(RekognitionClient);
  });
});
