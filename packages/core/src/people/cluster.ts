/** One face found in a photo, as the pipeline keeps it before identities are known. */
export interface FaceObservation {
  /** The service's id for the face (Rekognition FaceId). */
  faceId: string;
  photoId: string;
  /** Box as fractions of the photo (0–1): left, top, width, height. */
  box: [number, number, number, number];
  /** Detector confidence, 0–100. */
  confidence: number;
}

/** "Face a looks like face b", as a face-search service reports it. */
export interface FaceMatchEdge {
  a: string;
  b: string;
  /** 0–100. */
  similarity: number;
}

export interface FaceCluster {
  /** Face ids, in the order given. */
  faceIds: string[];
  /** Photos this person appears in. */
  photoIds: string[];
}

export interface ClusterOptions {
  /** Matches below this similarity are ignored (default 85). */
  threshold?: number;
  /** Faces narrower than this fraction of the photo are too small to identify and are left out (default 0.03). */
  minFaceWidth?: number;
  /** Detector confidence below which a face is left out (default 90). */
  minConfidence?: number;
}

/**
 * Groups faces into people from pairwise matches (union–find): every match at or above the threshold joins two faces into
 * the same person, so a person photographed from many angles across the day comes together through chains of matches.
 * People come back most photographed first.
 */
export function clusterMatches(faces: readonly FaceObservation[], matches: readonly FaceMatchEdge[], opts: ClusterOptions = {}): FaceCluster[] {
  const threshold = opts.threshold ?? 85;
  const minWidth = opts.minFaceWidth ?? 0.03;
  const minConfidence = opts.minConfidence ?? 90;
  const usable = faces.filter((f) => f.confidence >= minConfidence && f.box[2] >= minWidth);
  const index = new Map(usable.map((f, i) => [f.faceId, i]));
  const parent = usable.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  for (const m of matches) {
    if (m.similarity < threshold) continue;
    const a = index.get(m.a);
    const b = index.get(m.b);
    if (a === undefined || b === undefined) continue;
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  }
  const groups = new Map<number, FaceObservation[]>();
  usable.forEach((f, i) => {
    const root = find(i);
    groups.set(root, [...(groups.get(root) ?? []), f]);
  });
  return [...groups.values()]
    .map((members) => ({ faceIds: members.map((f) => f.faceId), photoIds: [...new Set(members.map((f) => f.photoId))] }))
    .sort((a, b) => b.photoIds.length - a.photoIds.length || b.faceIds.length - a.faceIds.length);
}
