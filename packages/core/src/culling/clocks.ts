/**
 * Camera clocks at an event rarely agree: a second body is often minutes, sometimes an hour, off. Bursts are found per
 * body so that does not matter there, but the parts of the day and the gallery order mix bodies. The same people appear
 * on both bodies at about the same moments, so the offset that lines those appearances up is the clock difference.
 */
export interface ClockFrame {
  /** The body (see `CullMetrics.camera`). */
  camera: string;
  /** Capture time by the body's own clock, epoch ms. */
  time: number;
  /** People (card ids) in the frame. */
  persons: readonly string[];
}

export interface ClockSuggestion {
  camera: string;
  /** Add this to the body's times to line them up with the main body. */
  offsetMs: number;
  /** People whose appearances were used. */
  persons: number;
  /** Share of those people whose appearances agree with the offset within the tolerance. */
  agreement: number;
}

/** Appearances of one person on one body must be at least this many to count. */
const MIN_APPEARANCES = 3;
const MIN_PERSONS = 2;
/** The bin width of the offset histogram, and how close a person's best pairing must be to agree. */
const BIN_MS = 2 * 60_000;

/**
 * Suggests a clock offset for every body other than the main one (the body with the most frames). For each person seen
 * enough on both bodies, every pairing of a main-body appearance with a secondary-body appearance votes for its time
 * difference; the fullest two-minute bin wins, and the median of the votes near it is the offset.
 */
export function suggestClockOffsets(frames: readonly ClockFrame[]): ClockSuggestion[] {
  const byCamera = new Map<string, ClockFrame[]>();
  for (const f of frames) byCamera.set(f.camera, [...(byCamera.get(f.camera) ?? []), f]);
  if (byCamera.size < 2) return [];
  const main = [...byCamera.entries()].sort((a, b) => b[1].length - a[1].length)[0]![0];
  const appearances = (list: ClockFrame[]): Map<string, number[]> => {
    const out = new Map<string, number[]>();
    for (const f of list) for (const id of f.persons) out.set(id, [...(out.get(id) ?? []), f.time]);
    return out;
  };
  const onMain = appearances(byCamera.get(main)!);
  const out: ClockSuggestion[] = [];
  for (const [camera, list] of byCamera) {
    if (camera === main) continue;
    const onThis = appearances(list);
    const shared = [...onThis.keys()].filter((id) => (onMain.get(id)?.length ?? 0) >= MIN_APPEARANCES && onThis.get(id)!.length >= MIN_APPEARANCES);
    if (shared.length < MIN_PERSONS) continue;
    const votes: { delta: number; person: string }[] = [];
    for (const id of shared) for (const a of onMain.get(id)!) for (const b of onThis.get(id)!) votes.push({ delta: a - b, person: id });
    const bins = new Map<number, number>();
    for (const v of votes) {
      const bin = Math.round(v.delta / BIN_MS);
      bins.set(bin, (bins.get(bin) ?? 0) + 1);
    }
    const best = [...bins.entries()].sort((a, b) => b[1] - a[1])[0]![0];
    const near = votes.filter((v) => Math.abs(v.delta - best * BIN_MS) <= BIN_MS).map((v) => v.delta).sort((a, b) => a - b);
    const offsetMs = Math.round(near[near.length >> 1]!);
    const agreeing = new Set(votes.filter((v) => Math.abs(v.delta - offsetMs) <= BIN_MS).map((v) => v.person)).size;
    out.push({ camera, offsetMs, persons: shared.length, agreement: agreeing / shared.length });
  }
  return out;
}
