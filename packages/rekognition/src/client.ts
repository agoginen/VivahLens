import { VivahError } from "@vivahlens/core";
import { signRequest, type AwsCredentials } from "./sigv4.js";

/**
 * Amazon Rekognition over its JSON API: faces in a picture with their attributes, and face identity across a job's
 * pictures through a collection. Only the small thumbnails ever go to AWS, never the originals.
 */
export interface RekognitionOptions {
  region: string;
  credentials: AwsCredentials;
  fetch?: typeof fetch;
  endpoint?: string;
  /** Replaces the wait between retries (tests). */
  sleep?(ms: number): Promise<void>;
  now?(): Date;
}

export interface BoundingBox {
  Width: number;
  Height: number;
  Left: number;
  Top: number;
}

/** The parts of Rekognition's FaceDetail the pipeline uses. */
export interface FaceDetail {
  BoundingBox: BoundingBox;
  Confidence?: number;
  EyesOpen?: { Value: boolean; Confidence: number };
  Smile?: { Value: boolean; Confidence: number };
  Sunglasses?: { Value: boolean; Confidence: number };
  FaceOccluded?: { Value: boolean; Confidence: number };
  Pose?: { Roll?: number; Yaw?: number; Pitch?: number };
  Quality?: { Brightness?: number; Sharpness?: number };
  Emotions?: { Type: string; Confidence: number }[];
  AgeRange?: { Low: number; High: number };
  Gender?: { Value: "Male" | "Female"; Confidence: number };
}

export interface IndexedFace {
  /** Rekognition's id for this face in the collection. */
  faceId: string;
  detail: FaceDetail;
}

export interface FaceMatch {
  faceId: string;
  externalImageId?: string;
  similarity: number;
}

export interface Usage {
  /** Billable API calls so far, by operation. */
  calls: Record<string, number>;
}

const RETRYABLE = new Set(["ThrottlingException", "ProvisionedThroughputExceededException", "InternalServerError", "ServiceUnavailableException", "LimitExceededException"]);
const AUTH = new Set(["UnrecognizedClientException", "InvalidSignatureException", "AccessDeniedException", "ExpiredTokenException", "IncompleteSignatureException", "MissingAuthenticationTokenException", "InvalidClientTokenId"]);
const MAX_ATTEMPTS = 5;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class RekognitionClient {
  readonly usage: Usage = { calls: {} };
  private readonly fetchImpl: typeof fetch;
  private readonly endpoint: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => Date;

  constructor(private readonly opts: RekognitionOptions) {
    this.fetchImpl = opts.fetch ?? fetch;
    this.endpoint = opts.endpoint ?? `https://rekognition.${opts.region}.amazonaws.com/`;
    this.sleep = opts.sleep ?? wait;
    this.now = opts.now ?? (() => new Date());
  }

  /** A client from the standard AWS environment variables, or undefined when they are not set. */
  static fromEnv(env: NodeJS.ProcessEnv, extra: Partial<RekognitionOptions> = {}): RekognitionClient | undefined {
    const accessKeyId = env.AWS_ACCESS_KEY_ID?.trim();
    const secretAccessKey = env.AWS_SECRET_ACCESS_KEY?.trim();
    if (!accessKeyId || !secretAccessKey) return undefined;
    return new RekognitionClient({
      region: env.AWS_REGION?.trim() || env.AWS_DEFAULT_REGION?.trim() || "us-east-1",
      credentials: { accessKeyId, secretAccessKey, ...(env.AWS_SESSION_TOKEN?.trim() && { sessionToken: env.AWS_SESSION_TOKEN.trim() }) },
      ...extra,
    });
  }

  /** Checks that the credentials work, cheaply: lists collections (free of charge). */
  async check(): Promise<void> {
    await this.call("ListCollections", { MaxResults: 1 });
  }

  /** Every collection on the account, page by page (free of charge). */
  async listCollections(): Promise<string[]> {
    const ids: string[] = [];
    let token: string | undefined;
    do {
      const reply = (await this.call("ListCollections", { MaxResults: 1000, ...(token && { NextToken: token }) })) as { CollectionIds?: string[]; NextToken?: string };
      ids.push(...(reply.CollectionIds ?? []));
      token = reply.NextToken;
    } while (token);
    return ids;
  }

  async createCollection(collectionId: string): Promise<void> {
    try {
      await this.call("CreateCollection", { CollectionId: collectionId });
    } catch (err) {
      if (err instanceof VivahError && err.message.includes("ResourceAlreadyExistsException")) return;
      throw err;
    }
  }

  async deleteCollection(collectionId: string): Promise<void> {
    try {
      await this.call("DeleteCollection", { CollectionId: collectionId });
    } catch (err) {
      if (err instanceof VivahError && err.message.includes("ResourceNotFoundException")) return;
      throw err;
    }
  }

  /**
   * Finds the faces in a picture, with every attribute (eyes open, smile, pose, sharpness, brightness…), and adds them
   * to the collection under `externalImageId` so identities can be matched across the job. One billable call.
   */
  async indexFaces(args: { collectionId: string; bytes: Uint8Array; externalImageId: string; maxFaces?: number }): Promise<IndexedFace[]> {
    const reply = (await this.call("IndexFaces", {
      CollectionId: args.collectionId,
      Image: { Bytes: Buffer.from(args.bytes).toString("base64") },
      ExternalImageId: args.externalImageId,
      DetectionAttributes: ["ALL"],
      MaxFaces: args.maxFaces ?? 20,
      QualityFilter: "AUTO",
    })) as { FaceRecords?: { Face?: { FaceId?: string }; FaceDetail?: FaceDetail }[] };
    return (reply.FaceRecords ?? []).flatMap((r) => (r.Face?.FaceId && r.FaceDetail ? [{ faceId: r.Face.FaceId, detail: r.FaceDetail }] : []));
  }

  /** Faces in the collection that look like `faceId`, most similar first. One billable call. */
  async searchFaces(args: { collectionId: string; faceId: string; threshold?: number; maxFaces?: number }): Promise<FaceMatch[]> {
    const reply = (await this.call("SearchFaces", {
      CollectionId: args.collectionId,
      FaceId: args.faceId,
      FaceMatchThreshold: args.threshold ?? 85,
      MaxFaces: args.maxFaces ?? 200,
    })) as { FaceMatches?: { Similarity?: number; Face?: { FaceId?: string; ExternalImageId?: string } }[] };
    return (reply.FaceMatches ?? []).flatMap((m) => (m.Face?.FaceId ? [{ faceId: m.Face.FaceId, similarity: m.Similarity ?? 0, ...(m.Face.ExternalImageId && { externalImageId: m.Face.ExternalImageId }) }] : []));
  }

  /** Faces in the collection that look like the largest face in a picture (a photo the client sent of someone who matters). One billable call. */
  async searchFacesByImage(args: { collectionId: string; bytes: Uint8Array; threshold?: number; maxFaces?: number }): Promise<FaceMatch[]> {
    const reply = (await this.call("SearchFacesByImage", {
      CollectionId: args.collectionId,
      Image: { Bytes: Buffer.from(args.bytes).toString("base64") },
      FaceMatchThreshold: args.threshold ?? 85,
      MaxFaces: args.maxFaces ?? 200,
      QualityFilter: "AUTO",
    })) as { FaceMatches?: { Similarity?: number; Face?: { FaceId?: string; ExternalImageId?: string } }[] };
    return (reply.FaceMatches ?? []).flatMap((m) => (m.Face?.FaceId ? [{ faceId: m.Face.FaceId, similarity: m.Similarity ?? 0, ...(m.Face.ExternalImageId && { externalImageId: m.Face.ExternalImageId }) }] : []));
  }

  private async call(operation: string, payload: unknown): Promise<unknown> {
    const body = JSON.stringify(payload);
    for (let attempt = 1; ; attempt++) {
      const headers = signRequest({
        method: "POST",
        url: this.endpoint,
        headers: { "content-type": "application/x-amz-json-1.1", "x-amz-target": `RekognitionService.${operation}` },
        body,
        region: this.opts.region,
        service: "rekognition",
        credentials: this.opts.credentials,
        now: this.now(),
      });
      let res: Response;
      try {
        res = await this.fetchImpl(this.endpoint, { method: "POST", headers, body });
      } catch (err) {
        if (attempt < MAX_ATTEMPTS) {
          await this.sleep(500 * 2 ** attempt);
          continue;
        }
        throw new VivahError("AWS_REQUEST_FAILED", `Could not reach Amazon Rekognition: ${err instanceof Error ? err.message : String(err)}`, true);
      }
      this.usage.calls[operation] = (this.usage.calls[operation] ?? 0) + 1;
      const text = await res.text();
      if (res.ok) return text ? JSON.parse(text) : {};

      const type = errorType(res, text);
      const message = errorMessage(text);
      if ((RETRYABLE.has(type) || res.status >= 500) && attempt < MAX_ATTEMPTS) {
        await this.sleep(500 * 2 ** attempt);
        continue;
      }
      if (AUTH.has(type) || res.status === 403) throw new VivahError("AWS_AUTH", `Amazon Rekognition refused the credentials (${type}${message ? `: ${message}` : ""}). Check AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY and that the IAM user has AmazonRekognitionFullAccess.`);
      if (RETRYABLE.has(type)) throw new VivahError("AWS_RATE_LIMIT", `Amazon Rekognition is rate-limiting requests (${type}).`, true);
      throw new VivahError("AWS_REQUEST_FAILED", `Amazon Rekognition ${operation} failed: ${type}${message ? `: ${message}` : ""}`, res.status >= 500);
    }
  }
}

/** The error type from the `x-amzn-ErrorType` header or the JSON body's `__type`, without the namespace prefix. */
function errorType(res: Response, text: string): string {
  const header = res.headers.get("x-amzn-errortype");
  let type = header ? header.split(":")[0]! : "";
  if (!type) {
    try {
      type = String((JSON.parse(text) as { __type?: string }).__type ?? "");
    } catch {
      type = "";
    }
  }
  return type.split("#").pop() || `HTTP ${res.status}`;
}

function errorMessage(text: string): string {
  try {
    const parsed = JSON.parse(text) as { message?: string; Message?: string };
    return parsed.message ?? parsed.Message ?? "";
  } catch {
    return text.slice(0, 200);
  }
}
