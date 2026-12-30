import type { Candle } from "./types";

/**
 * Candle-derived volume profile.
 *
 * IMPORTANT: OHLCV candles do not contain trade-by-trade volume-at-price.
 * Volume is therefore distributed across each candle's price range using a
 * triangular weighting centred on its typical price (H + L + C) / 3. Results
 * are explicitly marked APPROXIMATE and must not be described as exact VAP.
 */
export interface ProfileBin {
  /** Price at the centre of this bin. */
  p: number;
  /** Lower and upper price boundaries (tick-aligned). */
  low: number;
  high: number;
  /** Allocated candle volume for this bin. */
  v: number;
}

export interface ProfileResult {
  mode: "APPROXIMATE" | "UNAVAILABLE";
  poc: number | null;
  vah: number | null;
  val: number | null;
  hvn: number[];
  lvn: number[];
  bins: ProfileBin[];
  totalVolume: number;
  binSize: number;
  note: string;
}

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

function unavailable(note: string, totalVolume = 0): ProfileResult {
  return {
    mode: "UNAVAILABLE", poc: null, vah: null, val: null,
    hvn: [], lvn: [], bins: [], totalVolume, binSize: 0, note,
  };
}

function alignDown(price: number, step: number): number {
  return Math.floor(price / step + 1e-9) * step;
}

function roundPrice(price: number): number {
  return Number(price.toFixed(8));
}

/**
 * Build an approximate volume-at-price profile from closed, volume-bearing
 * candles. Each candle's volume is conserved by normalising its weights over
 * all intersecting bins before allocation.
 */
export function computeProfile(candles: Candle[], tickSize: number): ProfileResult {
  if (!Array.isArray(candles) || candles.length === 0) {
    return unavailable("Volume profile unavailable: no candles supplied.");
  }
  if (!finite(tickSize) || tickSize <= 0) {
    return unavailable("Volume profile unavailable: invalid tick size.");
  }

  const valid = candles.filter((c) =>
    c && finite(c.t) && finite(c.o) && finite(c.h) && finite(c.l) && finite(c.c)
    && finite(c.v) && c.v > 0 && c.h >= c.l,
  );
  const totalVolume = valid.reduce((sum, c) => sum + c.v, 0);
  if (!(totalVolume > 0) || !Number.isFinite(totalVolume)) {
    return unavailable("Volume profile unavailable: no positive candle volume.", 0);
  }

  const minPrice = Math.min(...valid.map((c) => c.l));
  const maxPrice = Math.max(...valid.map((c) => c.h));
  if (!finite(minPrice) || !finite(maxPrice)) {
    return unavailable("Volume profile unavailable: invalid candle price range.", totalVolume);
  }

  // Aim for a useful profile resolution without creating thousands of bins.
  // The final step is always an integer multiple of the instrument tick size.
  const range = Math.max(maxPrice - minPrice, tickSize);
  const rawStep = range / 120;
  const step = Math.max(tickSize, Math.ceil(rawStep / tickSize - 1e-10) * tickSize);
  const firstLow = alignDown(minPrice, step);
  const lastIndex = Math.max(0, Math.ceil((maxPrice - firstLow) / step - 1e-10));
  const count = lastIndex + 1;
  if (!Number.isSafeInteger(count) || count < 1 || count > 5000) {
    return unavailable("Volume profile unavailable: price range creates an unsafe bin count.", totalVolume);
  }

  const volumes = new Array<number>(count).fill(0);
  const typical = (c: Candle) => (c.h + c.l + c.c) / 3;

  for (const candle of valid) {
    const lo = Math.max(0, Math.floor((candle.l - firstLow) / step + 1e-9));
    const hi = Math.min(count - 1, Math.floor((candle.h - firstLow) / step + 1e-9));
    if (hi < lo) continue;
    const centre = typical(candle);
    const weights: number[] = [];
    let weightSum = 0;
    for (let i = lo; i <= hi; i++) {
      const binCentre = firstLow + (i + 0.5) * step;
      const halfRange = Math.max((candle.h - candle.l) / 2, step / 2);
      // Triangular profile: highest weight near typical price, tapering to
      // candle extremes. A tiny floor keeps edge bins represented.
      const w = Math.max(0.02, 1 - Math.abs(binCentre - centre) / (halfRange + step / 2));
      weights.push(w);
      weightSum += w;
    }
    if (!(weightSum > 0)) continue;
    let allocated = 0;
    for (let i = lo; i <= hi; i++) {
      const offset = i - lo;
      const amount = offset === weights.length - 1
        ? candle.v - allocated
        : candle.v * weights[offset] / weightSum;
      volumes[i] += amount;
      allocated += amount;
    }
  }

  const bins: ProfileBin[] = volumes.map((v, i) => {
    const low = roundPrice(firstLow + i * step);
    const high = roundPrice(firstLow + (i + 1) * step);
    return { p: roundPrice((low + high) / 2), low, high, v };
  });
  const actualVolume = bins.reduce((sum, b) => sum + b.v, 0);
  if (!(actualVolume > 0) || !Number.isFinite(actualVolume)) {
    return unavailable("Volume profile unavailable: volume allocation failed.", totalVolume);
  }

  let pocIndex = 0;
  for (let i = 1; i < bins.length; i++) {
    if (bins[i].v > bins[pocIndex].v) pocIndex = i;
  }

  // Expand contiguously from POC, choosing the larger adjacent bin each step,
  // until at least 70% of profile volume is included.
  const target = actualVolume * 0.70;
  let left = pocIndex;
  let right = pocIndex;
  let valueVolume = bins[pocIndex].v;
  while (valueVolume < target && (left > 0 || right < bins.length - 1)) {
    const lv = left > 0 ? bins[left - 1].v : -1;
    const rv = right < bins.length - 1 ? bins[right + 1].v : -1;
    if (rv > lv) {
      right++;
      valueVolume += bins[right].v;
    } else {
      left--;
      valueVolume += bins[left].v;
    }
  }

  // Local nodes are returned strongest-first. Flat/zero neighbours are not
  // classified as nodes; this avoids inventing levels in empty price areas.
  const hvnCandidates: { p: number; v: number }[] = [];
  const lvnCandidates: { p: number; v: number }[] = [];
  for (let i = 1; i < bins.length - 1; i++) {
    const prev = bins[i - 1].v;
    const curr = bins[i].v;
    const next = bins[i + 1].v;
    if (curr > 0 && curr >= prev && curr >= next && (curr > prev || curr > next)) {
      hvnCandidates.push({ p: bins[i].p, v: curr });
    }
    if (curr > 0 && curr <= prev && curr <= next && (curr < prev || curr < next)) {
      lvnCandidates.push({ p: bins[i].p, v: curr });
    }
  }
  const hvn = hvnCandidates.sort((a, b) => b.v - a.v).slice(0, 8).map((x) => x.p);
  const lvn = lvnCandidates.sort((a, b) => a.v - b.v).slice(0, 8).map((x) => x.p);

  return {
    mode: "APPROXIMATE",
    poc: bins[pocIndex].p,
    vah: bins[right].high,
    val: bins[left].low,
    hvn,
    lvn,
    bins,
    totalVolume,
    binSize: step,
    note: "Approximate candle-based profile: each OHLCV candle's volume is distributed across its price range using triangular weighting around typical price (H+L+C)/3. Not trade-derived volume-at-price.",
  };
}

/** Translate a Futures profile into Spot coordinates using futures-minus-spot basis. */
export function mapProfileToSpot(profile: ProfileResult, futuresMinusSpotBasis: number): ProfileResult {
  if (!finite(futuresMinusSpotBasis)) {
    throw new Error("Cannot map volume profile: non-finite futures-minus-spot basis.");
  }
  if (!profile || profile.mode === "UNAVAILABLE") {
    return profile ? { ...profile, bins: [] } : unavailable("Volume profile unavailable: no source profile to map.");
  }
  const shift = (value: number | null): number | null => value === null ? null : roundPrice(value - futuresMinusSpotBasis);
  return {
    ...profile,
    poc: shift(profile.poc),
    vah: shift(profile.vah),
    val: shift(profile.val),
    hvn: profile.hvn.map((x) => roundPrice(x - futuresMinusSpotBasis)),
    lvn: profile.lvn.map((x) => roundPrice(x - futuresMinusSpotBasis)),
    // Preserve no futures-price bins on a spot-mapped profile: bin geometry
    // and volume remain in futures coordinates and could mislead chart users.
    bins: [],
    note: `${profile.note} Levels mapped to spot using futures-minus-spot basis ${futuresMinusSpotBasis.toFixed(2)}.`,
  };
}
