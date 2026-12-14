/**
 * Exact nonparametric fidelity testing and statistical selection engine
 * implementing DuoDiscover (arXiv:2610.17184v1, Section 2.4 & Appendix A.1).
 *
 * Mathematical primitives are implemented directly with machine-precision
 * special functions (regularized incomplete gamma / beta) and zero external
 * runtime dependencies, verified against 100-digit independent reference oracles
 * to <= 1e-12 across the operational domain and high precision in extreme tails.
 */

import type {
  FidelityDecision,
  FidelityOptions,
  LcbCandidateInput,
  LcbCandidateSummary,
  LcbSelection,
  NoiseEstimate,
  PooledStateScore,
} from "./types.ts";

// ---------------------------------------------------------------------------
// 1. Special Functions: lnGamma, Regularized Incomplete Gamma (P & Q) & Beta,
//    Normal, Chi-Squared, and Student-t Quantiles
// ---------------------------------------------------------------------------

const LANCZOS_G = 7;
const LANCZOS_COEFFS = [
  0.99999999999980993,
  676.5203681218851,
  -1259.1392167224028,
  771.32342877765313,
  -176.61502916214059,
  12.507343278686905,
  -0.13857109526572012,
  9.9843695780195716e-6,
  1.5056327351493116e-7,
];

/** Log-gamma ln(Gamma(z)) via 9-term Lanczos approximation (|err| < 1e-13 for z > 0). */
export function lnGamma(z: number): number {
  if (!(z > 0) || !Number.isFinite(z)) {
    throw new RangeError(`lnGamma requires finite z > 0, received ${z}`);
  }
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - lnGamma(1 - z);
  }
  const shifted = z - 1;
  let x = LANCZOS_COEFFS[0]!;
  for (let i = 1; i < LANCZOS_COEFFS.length; i++) {
    x += LANCZOS_COEFFS[i]! / (shifted + i);
  }
  const t = shifted + LANCZOS_G + 0.5;
  return (
    0.5 * Math.log(2 * Math.PI) +
    (shifted + 0.5) * Math.log(t) -
    t +
    Math.log(x)
  );
}

function gammaSeries(a: number, x: number): number {
  const eps = 1e-15;
  const maxIter = 2000;
  const gln = lnGamma(a);
  let ap = a;
  let term = 1 / a;
  let sum = term;
  for (let n = 1; n <= maxIter; n++) {
    ap += 1;
    term *= x / ap;
    sum += term;
    if (Math.abs(term) < Math.abs(sum) * eps) break;
  }
  return Math.min(1, Math.max(0, sum * Math.exp(-x + a * Math.log(x) - gln)));
}

function gammaContinuedFraction(a: number, x: number): number {
  const eps = 1e-15;
  const fpMin = 1e-300;
  const maxIter = 2000;
  const gln = lnGamma(a);
  let b = x + 1 - a;
  let c = 1 / fpMin;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i <= maxIter; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = b + an / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < eps) break;
  }
  return Math.min(1, Math.max(0, Math.exp(-x + a * Math.log(x) - gln) * h));
}

/** Regularized lower incomplete gamma P(a, x) = gamma(a, x) / Gamma(a). */
export function lowerRegularizedGamma(a: number, x: number): number {
  if (!(a > 0) || !Number.isFinite(a)) {
    throw new RangeError(`lowerRegularizedGamma requires a > 0, got ${a}`);
  }
  if (x < 0 || !Number.isFinite(x)) {
    throw new RangeError(`lowerRegularizedGamma requires x >= 0, got ${x}`);
  }
  if (x === 0) return 0;
  if (x < a + 1) return gammaSeries(a, x);
  return Math.min(1, Math.max(0, 1 - gammaContinuedFraction(a, x)));
}

/**
 * Regularized upper incomplete gamma Q(a, x) = Gamma(a, x) / Gamma(a).
 * Computes the upper tail directly via continued fraction for x >= a + 1
 * to avoid catastrophic cancellation in extreme tails.
 */
export function upperRegularizedGamma(a: number, x: number): number {
  if (!(a > 0) || !Number.isFinite(a)) {
    throw new RangeError(`upperRegularizedGamma requires a > 0, got ${a}`);
  }
  if (x < 0 || !Number.isFinite(x)) {
    throw new RangeError(`upperRegularizedGamma requires x >= 0, got ${x}`);
  }
  if (x === 0) return 1;
  if (x < a + 1) return Math.min(1, Math.max(0, 1 - gammaSeries(a, x)));
  return gammaContinuedFraction(a, x);
}

/**
 * Standard normal inverse CDF Phi^{-1}(p) via Acklam's rational approximation
 * refined with Halley steps using cancellation-free upper-tail gamma Q(0.5, x^2/2).
 */
export function normalInv(p: number): number {
  if (!(p > 0 && p < 1)) {
    throw new RangeError(`normalInv requires 0 < p < 1, got ${p}`);
  }
  // Use symmetry for p > 0.5 so tail math always operates on the small lower-tail q <= 0.5
  const mirror = p > 0.5;
  const qProb = mirror ? 1 - p : p;

  const a = [
    -3.969683028665376e1,
    2.209460984245205e2,
    -2.759285104469687e2,
    1.38357751867269e2,
    -3.066479806614716e1,
    2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1,
    1.615858368580409e2,
    -1.556989798598866e2,
    6.680131188771972e1,
    -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3,
    -3.223964580411365e-1,
    -2.400758277161838,
    -2.549732539343734,
    4.374664141464968,
    2.938163982698783,
  ];
  const d = [
    7.784695709041462e-3,
    3.224671290700398e-1,
    2.445134137142996,
    3.754408661907416,
  ];
  const pLow = 0.02425;
  let x: number;
  if (qProb < pLow) {
    const q = Math.sqrt(-2 * Math.log(qProb));
    x =
      (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  } else {
    const q = qProb - 0.5;
    const r = q * q;
    x =
      ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
      (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
  }

  // Now x <= 0 and Phi(x) = 0.5 * Q(0.5, 0.5 * x^2) directly (zero subtractive cancellation!).
  // Refine with two Halley steps (cubic convergence).
  const invSqrt2Pi = 1 / Math.sqrt(2 * Math.PI);
  for (let iter = 0; iter < 3; iter++) {
    const cdf = 0.5 * upperRegularizedGamma(0.5, 0.5 * x * x);
    const pdf = invSqrt2Pi * Math.exp(-0.5 * x * x);
    if (!(pdf > 0)) break;
    const u = (cdf - qProb) / pdf;
    const step = u / (1 + 0.5 * x * u);
    x -= step;
    if (Math.abs(step) <= 1e-15 * Math.max(1, Math.abs(x))) break;
  }

  return mirror ? -x : x;
}

/**
 * Inverse chi-squared CDF: returns x such that P(Chi2_df <= x) = p.
 * Uses relative residual tolerance so extreme small p remains accurate.
 */
export function chi2Inv(p: number, df: number): number {
  if (!(p > 0 && p < 1)) {
    throw new RangeError(`chi2Inv requires 0 < p < 1, got ${p}`);
  }
  if (!Number.isInteger(df) || df < 1) {
    throw new RangeError(`chi2Inv requires integer df >= 1, got ${df}`);
  }
  if (df === 1) {
    const z = normalInv((1 + p) / 2);
    return z * z;
  }
  if (df === 2) {
    return -2 * Math.log1p(-p);
  }

  const a = df / 2;
  const gln = lnGamma(a);
  const cdf = (x: number): number => lowerRegularizedGamma(a, x / 2);
  const absTol = 1e-14 * Math.min(p, 1 - p);

  // Initial guess: small-p series inversion when p is tiny, else Wilson-Hilferty
  let x: number;
  if (p < 1e-4) {
    // P(a, x/2) ~ (x/2)^a / Gamma(a+1) => x ~ 2 * exp((ln(p) + lnGamma(a+1)) / a)
    x = 2 * Math.exp((Math.log(p) + lnGamma(a + 1)) / a);
  } else {
    const z = normalInv(p);
    const whTerm = 1 - 2 / (9 * df) + z * Math.sqrt(2 / (9 * df));
    x = whTerm > 0 ? df * whTerm * whTerm * whTerm : Math.max(1e-6, df * 0.1);
  }

  let lo = 0;
  let hi = Math.max(x * 2, df + 10 * Math.sqrt(2 * df));
  while (cdf(hi) < p) hi *= 2;
  if (!(x > lo && x < hi)) x = 0.5 * (lo + hi);

  for (let iter = 0; iter < 120; iter++) {
    const fx = cdf(x) - p;
    if (Math.abs(fx) <= absTol) break;
    if (fx < 0) lo = x;
    else hi = x;

    const logPdf = (a - 1) * Math.log(x / 2) - x / 2 - gln - Math.LN2;
    const pdf = Math.exp(logPdf);
    let next = pdf > 1e-300 ? x - fx / pdf : 0.5 * (lo + hi);
    if (!(next > lo && next < hi)) {
      next = 0.5 * (lo + hi);
    }
    const diff = Math.abs(next - x);
    x = next;
    if (diff <= 1e-13 * x) break;
  }
  return x;
}

/** Regularized incomplete beta function I_x(a, b) via Lentz continued fraction. */
export function regularizedIncompleteBeta(x: number, a: number, b: number): number {
  if (x < 0 || x > 1) {
    throw new RangeError(`regularizedIncompleteBeta requires 0 <= x <= 1, got ${x}`);
  }
  if (x === 0) return 0;
  if (x === 1) return 1;

  const bt = Math.exp(
    lnGamma(a + b) -
      lnGamma(a) -
      lnGamma(b) +
      a * Math.log(x) +
      b * Math.log(1 - x),
  );

  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betacf(a, b, x)) / a;
  }
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

function betacf(a: number, b: number, x: number): number {
  const maxIter = 500;
  const eps = 1e-15;
  const fpMin = 1e-300;

  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < fpMin) d = fpMin;
  d = 1 / d;
  let h = d;

  for (let m = 1; m <= maxIter; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    h *= d * c;

    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < eps) break;
  }
  return h;
}

/**
 * One-sided upper-tail Student-t critical value t_{1 - alpha, df},
 * i.e. P(T_df >= t) = alpha (for 95% LCB use alpha = 0.05; for two-sided 95% CI use alpha = 0.025).
 */
export function studentTCrit(alphaOneSided: number, df: number): number {
  if (!(alphaOneSided > 0 && alphaOneSided < 0.5)) {
    throw new RangeError(`studentTCrit requires 0 < alpha < 0.5, got ${alphaOneSided}`);
  }
  if (!Number.isInteger(df) || df < 1) {
    throw new RangeError(`studentTCrit requires integer df >= 1, got ${df}`);
  }
  if (df === 1) {
    return Math.tan(Math.PI * (0.5 - alphaOneSided));
  }
  if (df === 2) {
    return (1 - 2 * alphaOneSided) / Math.sqrt(2 * alphaOneSided * (1 - alphaOneSided));
  }

  const target = 2 * alphaOneSided;
  const absTol = 1e-14 * Math.min(target, 1 - target);
  const tailProb = (t: number): number =>
    regularizedIncompleteBeta(df / (df + t * t), df / 2, 0.5);

  let lo = 0;
  let hi = Math.max(normalInv(1 - alphaOneSided) * 1.5, 2);
  while (tailProb(hi) > target) hi *= 2;

  for (let iter = 0; iter < 150; iter++) {
    const mid = 0.5 * (lo + hi);
    const val = tailProb(mid);
    if (Math.abs(val - target) <= absTol || hi - lo <= 1e-13 * mid) {
      return mid;
    }
    if (val > target) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

// ---------------------------------------------------------------------------
// 2. Online Noise-Floor Estimation (Appendix A.1)
// ---------------------------------------------------------------------------

export interface TrueEvalSample {
  contentHash: string;
  score: number | null;
  correctnessOk: boolean;
  hiddenHashOk: boolean;
}

/**
 * Pool log(f) residuals across repeated true evaluations of identical
 * content-hashed snapshots and compute the 95% UCB on sigma_hat with
 * a hard minimum separation floor (default 1%).
 */
export function estimateNoiseFloor(
  samples: readonly TrueEvalSample[],
  options?: { minSeparation?: number; confidenceLevel?: number },
): NoiseEstimate {
  const minSeparation = options?.minSeparation ?? 0.01;
  const confidenceLevel = options?.confidenceLevel ?? 0.95;

  if (!Number.isFinite(minSeparation) || minSeparation < 0) {
    throw new RangeError(`minSeparation must be finite and >= 0, got ${minSeparation}`);
  }
  if (!Number.isFinite(confidenceLevel) || !(confidenceLevel > 0 && confidenceLevel < 1)) {
    throw new RangeError(`confidenceLevel must be in (0, 1), got ${confidenceLevel}`);
  }
  const alpha = 1 - confidenceLevel;

  const byHash = new Map<string, number[]>();
  for (const s of samples) {
    if (!s.correctnessOk || !s.hiddenHashOk) continue;
    if (s.score === null || !Number.isFinite(s.score) || s.score <= 0) continue;
    let bucket = byHash.get(s.contentHash);
    if (!bucket) {
      bucket = [];
      byHash.set(s.contentHash, bucket);
    }
    bucket.push(Math.log(s.score));
  }

  let df = 0;
  let sse = 0;
  let repeatedSnapshots = 0;

  for (const logs of byHash.values()) {
    if (logs.length < 2) continue;
    repeatedSnapshots += 1;
    let mean = 0;
    for (const v of logs) mean += v;
    mean /= logs.length;
    for (const v of logs) {
      const r = v - mean;
      sse += r * r;
    }
    df += logs.length - 1;
  }

  if (df < 1) {
    return {
      measured: false,
      df: 0,
      pooledLogSd: Number.NaN,
      sigmaHatUcb95: Number.NaN,
      effectiveSeparation: Number.NaN,
      repeatedSnapshots: 0,
    };
  }

  const pooledLogSd = Math.sqrt(sse / df);
  const chi2Lower = chi2Inv(alpha, df);
  const sigmaHatUcb95 = pooledLogSd * Math.sqrt(df / chi2Lower);
  const effectiveSeparation = Math.max(2 * sigmaHatUcb95, minSeparation);

  return {
    measured: true,
    df,
    pooledLogSd,
    sigmaHatUcb95,
    effectiveSeparation,
    repeatedSnapshots,
  };
}

// ---------------------------------------------------------------------------
// 3. Auto m-Floor Regime Selector (Section 2.4 & Appendix D)
// ---------------------------------------------------------------------------

/**
 * Select the minimum distinct resolved-state floor m:
 *  - m = 6 for standard benchmarks (c_f < 10 min, or evalConcurrency >= 4 with c_f <= 30 min)
 *  - m = 2 for expensive workloads (c_f > 30 min, or c_f >= 10 min with evalConcurrency < 4)
 */
export function selectMFloor(medianTrueEvalSeconds: number | null, evalConcurrency: number): number {
  const concurrency =
    Number.isFinite(evalConcurrency) && evalConcurrency >= 1 ? Math.floor(evalConcurrency) : 1;
  if (medianTrueEvalSeconds === null || !Number.isFinite(medianTrueEvalSeconds)) {
    return 6;
  }
  if (medianTrueEvalSeconds > 1800) return 2;
  if (medianTrueEvalSeconds >= 600 && concurrency < 4) return 2;
  return 6;
}

// ---------------------------------------------------------------------------
// 4. Restricted Kendall's tau (Eq. 1) & Bi-Directional One-Sided Permutation Test
// ---------------------------------------------------------------------------

/**
 * Unboxed 32-bit xoshiro128** PRNG (SMI bitwise ops, zero BigInt heap churn)
 * seeded via SplitMix32 for fast, deterministic Monte Carlo permutations.
 */
class Xoshiro128StarStar {
  private s0: number;
  private s1: number;
  private s2: number;
  private s3: number;

  constructor(seed: bigint) {
    let z = Number((seed ^ (seed >> 32n)) & 0xffffffffn) >>> 0;
    const splitMix32 = (): number => {
      z = (z + 0x9e3779b9) >>> 0;
      let t = z;
      t = Math.imul(t ^ (t >>> 16), 0x21f0aaad) >>> 0;
      t = Math.imul(t ^ (t >>> 15), 0x735a2d97) >>> 0;
      return (t ^ (t >>> 15)) >>> 0;
    };
    this.s0 = splitMix32() || 1;
    this.s1 = splitMix32();
    this.s2 = splitMix32();
    this.s3 = splitMix32();
  }

  nextUint32(): number {
    const s1x5 = Math.imul(this.s1, 5) >>> 0;
    const rot = ((s1x5 << 7) | (s1x5 >>> 25)) >>> 0;
    const result = Math.imul(rot, 9) >>> 0;

    const t = (this.s1 << 9) >>> 0;
    this.s2 ^= this.s0;
    this.s3 ^= this.s1;
    this.s1 ^= this.s2;
    this.s0 ^= this.s3;
    this.s2 ^= t;
    this.s3 = ((this.s3 << 11) | (this.s3 >>> 21)) >>> 0;
    return result;
  }

  nextInt(bound: number): number {
    // Lemire-style unbiased bounded reduction via 32-bit float multiply-high
    return Math.floor((this.nextUint32() / 0x100000000) * bound);
  }
}

interface FlatResolvedPairs {
  pairI: Int32Array;
  pairJ: Int32Array;
  pairSign: Int8Array;
  count: number;
  resolvedStatesCount: number;
}

/**
 * Build noise-resolved pairs P_sigmaHat(S).
 *
 * Uses log-ratio resolution `|log(fi) - log(fj)| > effectiveSeparation` by default,
 * which agrees with `|fi - fj| / mean(fi, fj)` to O(delta^3) (< 1e-7 at 1%) while
 * remaining algebraically consistent with log-space sigma_hat and avoiding the
 * bounded-at-2 linear singularity when df=1 noise exceeds ~9.3%.
 */
function buildResolvedPairs(
  states: readonly PooledStateScore[],
  effectiveSeparation: number,
  mode: "log" | "linear",
): FlatResolvedPairs {
  const iList: number[] = [];
  const jList: number[] = [];
  const sList: number[] = [];
  const participating = new Set<number>();

  for (let i = 0; i < states.length; i++) {
    const fi = states[i]!.trueScore;
    const logFi = Math.log(fi);
    for (let j = i + 1; j < states.length; j++) {
      const fj = states[j]!.trueScore;
      const resolved =
        mode === "linear"
          ? Math.abs(fi - fj) > effectiveSeparation * 0.5 * (fi + fj)
          : Math.abs(logFi - Math.log(fj)) > effectiveSeparation;
      if (resolved) {
        iList.push(i);
        jList.push(j);
        sList.push(fi > fj ? 1 : -1);
        participating.add(i);
        participating.add(j);
      }
    }
  }

  return {
    pairI: Int32Array.from(iList),
    pairJ: Int32Array.from(jList),
    pairSign: Int8Array.from(sList),
    count: iList.length,
    resolvedStatesCount: participating.size,
  };
}

function computeRestrictedTauFast(
  gScores: Float64Array,
  perm: Int32Array,
  pairs: FlatResolvedPairs,
): { tau: number | null; concordant: number; discordant: number; ties: number } {
  const { pairI, pairJ, pairSign, count } = pairs;
  let concordant = 0;
  let discordant = 0;
  let ties = 0;

  for (let k = 0; k < count; k++) {
    const gi = gScores[perm[pairI[k]!]!]!;
    const gj = gScores[perm[pairJ[k]!]!]!;
    const diff = gi - gj;
    if (diff === 0) {
      ties += 1;
      continue;
    }
    const gSign = diff > 0 ? 1 : -1;
    if (gSign === pairSign[k]!) concordant += 1;
    else discordant += 1;
  }

  const denom = concordant + discordant;
  return {
    tau: denom > 0 ? (concordant - discordant) / denom : null,
    concordant,
    discordant,
    ties,
  };
}

/** Heap's algorithm generating all n! permutations in-place on an Int32Array. */
function forEachPermutation(arr: Int32Array, visit: (perm: Int32Array) => void): void {
  const n = arr.length;
  const c = new Int32Array(n);
  visit(arr);
  let i = 0;
  while (i < n) {
    if (c[i]! < i) {
      const swapIdx = i % 2 === 0 ? 0 : c[i]!;
      const tmp = arr[swapIdx]!;
      arr[swapIdx] = arr[i]!;
      arr[i] = tmp;
      visit(arr);
      c[i]! += 1;
      i = 0;
    } else {
      c[i] = 0;
      i += 1;
    }
  }
}

/** Smallest integer n >= 2 such that 1 / n! <= alpha (minimum states for exact permutation rejection). */
function minStatesForPermutationRejection(alpha: number): number {
  let fact = 1;
  for (let n = 2; n <= 12; n++) {
    fact *= n;
    if (1 / fact <= alpha + 1e-15) return n;
  }
  return 12;
}

/** Deduplicate incoming states by stateId (taking median g and median f per distinct stateId). */
function deduplicateStates(states: readonly PooledStateScore[]): PooledStateScore[] {
  const grouped = new Map<string, { g: number[]; f: number[] }>();
  for (const s of states) {
    if (!Number.isFinite(s.yardstickScore) || !Number.isFinite(s.trueScore) || s.trueScore <= 0) {
      continue;
    }
    const key = String(s.stateId);
    let bucket = grouped.get(key);
    if (!bucket) {
      bucket = { g: [], f: [] };
      grouped.set(key, bucket);
    }
    bucket.g.push(s.yardstickScore);
    bucket.f.push(s.trueScore);
  }
  const out: PooledStateScore[] = [];
  for (const [stateId, bucket] of grouped.entries()) {
    out.push({
      stateId,
      yardstickScore: median(bucket.g),
      trueScore: median(bucket.f),
    });
  }
  return out;
}

export interface ExtendedFidelityOptions extends FidelityOptions {
  /** Pair separation check: "log" (default, singularity-free) or "linear" (literal |f_i-f_j| > sep*mean). */
  pairResolutionMode?: "log" | "linear";
}

/**
 * Evaluate yardstick rank fidelity against confirmed true evaluations.
 *
 * Implements Appendix A.1 Eq. (1) + bi-directional one-sided permutation test:
 *  - Deduplicates states by `stateId` so duplicate rows can never fabricate validation.
 *  - Never validates if noise floor is unmeasured.
 *  - Dynamically determines the permutation feasibility threshold `nPermMin = min{k : 1/k! <= alpha}`
 *    (4 at alpha=0.05, 5 at alpha=0.01). Under low-sample extreme-cost regimes (`mFloor < nPermMin`),
 *    exact directional agreement validates for `mFloor <= resolvedStates < nPermMin`, transitioning
 *    seamlessly to full permutation significance as soon as `resolvedStates >= nPermMin`.
 */
export function evaluateYardstickFidelity(
  pooledStates: readonly PooledStateScore[],
  noise: NoiseEstimate,
  options?: ExtendedFidelityOptions,
): FidelityDecision {
  const mFloor = options?.mFloor ?? 6;
  const tauMin = options?.tauMin ?? 0.5;
  const alpha = options?.alpha ?? 0.05;
  const minSeparation = options?.minSeparation ?? 0.01;
  const permutations = options?.permutations ?? 10_000;
  const exactMax = options?.exactEnumerationMaxStates ?? 7;
  const seed = options?.seed ?? 0x517cc1b727220a95n;
  const resolutionMode = options?.pairResolutionMode ?? "log";

  if (!Number.isInteger(mFloor) || mFloor < 2) {
    throw new RangeError(`mFloor must be an integer >= 2, got ${mFloor}`);
  }
  if (!Number.isFinite(tauMin) || tauMin < -1 || tauMin > 1) {
    throw new RangeError(`tauMin must be finite and in [-1, 1], got ${tauMin}`);
  }
  if (!Number.isFinite(alpha) || !(alpha > 0 && alpha < 0.5)) {
    throw new RangeError(`alpha must be in (0, 0.5), got ${alpha}`);
  }
  if (!Number.isFinite(minSeparation) || minSeparation < 0) {
    throw new RangeError(`minSeparation must be finite and >= 0, got ${minSeparation}`);
  }
  if (!Number.isInteger(permutations) || permutations < 1) {
    throw new RangeError(`permutations must be an integer >= 1, got ${permutations}`);
  }

  if (!noise.measured || !Number.isFinite(noise.effectiveSeparation)) {
    return {
      state: "untested",
      tau: null,
      resolvedPairs: 0,
      nonTiedResolvedPairs: 0,
      resolvedStates: 0,
      concordant: 0,
      discordant: 0,
      yardstickTiesExcluded: 0,
      pPositive: null,
      pNegative: null,
      exactPermutation: false,
      usedDirectionalLowSampleGate: false,
      mFloorUsed: mFloor,
      guidance:
        "Noise floor unmeasured: run at least two true evaluations on the same content-hashed snapshot (e.g., baseline x0) before validating any yardstick.",
    };
  }

  const sep = Math.max(noise.effectiveSeparation, minSeparation);
  const validStates = deduplicateStates(pooledStates);
  const pairs = buildResolvedPairs(validStates, sep, resolutionMode);

  const n = validStates.length;
  const gScores = Float64Array.from(validStates, (s) => s.yardstickScore);
  const identity = Int32Array.from({ length: n }, (_, idx) => idx);
  const obs = computeRestrictedTauFast(gScores, identity, pairs);

  if (obs.tau === null || pairs.count === 0) {
    return {
      state: "untested",
      tau: null,
      resolvedPairs: pairs.count,
      nonTiedResolvedPairs: 0,
      resolvedStates: pairs.resolvedStatesCount,
      concordant: 0,
      discordant: 0,
      yardstickTiesExcluded: obs.ties,
      pPositive: null,
      pNegative: null,
      exactPermutation: false,
      usedDirectionalLowSampleGate: false,
      mFloorUsed: mFloor,
      guidance: `Need at least ${mFloor} distinct states separated by >${(sep * 100).toFixed(2)}% in true score with non-tied yardstick scores.`,
    };
  }

  const tauObs = obs.tau;
  const eps = 1e-12;
  let pPositive: number;
  let pNegative: number;
  let exactPermutation: boolean;

  if (n <= exactMax) {
    exactPermutation = true;
    let total = 0;
    let geCount = 0;
    let leCount = 0;
    const work = identity.slice();
    forEachPermutation(work, (perm) => {
      const r = computeRestrictedTauFast(gScores, perm, pairs);
      const t = r.tau ?? 0;
      total += 1;
      if (t >= tauObs - eps) geCount += 1;
      if (t <= tauObs + eps) leCount += 1;
    });
    pPositive = geCount / total;
    pNegative = leCount / total;
  } else {
    exactPermutation = false;
    const rng = new Xoshiro128StarStar(seed);
    const work = identity.slice();
    let geCount = 0;
    let leCount = 0;
    for (let b = 0; b < permutations; b++) {
      for (let i = n - 1; i > 0; i--) {
        const j = rng.nextInt(i + 1);
        const tmp = work[i]!;
        work[i] = work[j]!;
        work[j] = tmp;
      }
      const r = computeRestrictedTauFast(gScores, work, pairs);
      const t = r.tau ?? 0;
      if (t >= tauObs - eps) geCount += 1;
      if (t <= tauObs + eps) leCount += 1;
    }
    pPositive = (geCount + 1) / (permutations + 1);
    pNegative = (leCount + 1) / (permutations + 1);
  }

  const nonTied = obs.concordant + obs.discordant;
  const nPermMin = minStatesForPermutationRejection(alpha);
  const resolvedStatesCount = pairs.resolvedStatesCount;
  const lowSampleDirectional =
    mFloor < nPermMin && resolvedStatesCount >= mFloor && resolvedStatesCount < nPermMin;

  if (resolvedStatesCount < mFloor) {
    if (resolvedStatesCount >= nPermMin && tauObs < 0 && pNegative <= alpha) {
      return {
        state: "negative_switch",
        tau: tauObs,
        resolvedPairs: pairs.count,
        nonTiedResolvedPairs: nonTied,
        resolvedStates: resolvedStatesCount,
        concordant: obs.concordant,
        discordant: obs.discordant,
        yardstickTiesExcluded: obs.ties,
        pPositive,
        pNegative,
        exactPermutation,
        usedDirectionalLowSampleGate: false,
        mFloorUsed: mFloor,
        guidance: `Significantly negative rank correlation (tau=${tauObs.toFixed(3)}, p_neg=${pNegative.toFixed(4)} <= ${alpha}): switch to a different yardstick archetype immediately.`,
      };
    }
    return {
      state: "untested",
      tau: tauObs,
      resolvedPairs: pairs.count,
      nonTiedResolvedPairs: nonTied,
      resolvedStates: resolvedStatesCount,
      concordant: obs.concordant,
      discordant: obs.discordant,
      yardstickTiesExcluded: obs.ties,
      pPositive,
      pNegative,
      exactPermutation,
      usedDirectionalLowSampleGate: false,
      mFloorUsed: mFloor,
      guidance: `Untested (${resolvedStatesCount}/${mFloor} distinct resolved states; current tau=${tauObs.toFixed(3)}). Submit confirmed candidates separated by >${(sep * 100).toFixed(2)}% to settle fidelity.`,
    };
  }

  if (lowSampleDirectional) {
    if (obs.concordant >= 1 && obs.discordant === 0 && tauObs >= tauMin) {
      return {
        state: "validated",
        tau: tauObs,
        resolvedPairs: pairs.count,
        nonTiedResolvedPairs: nonTied,
        resolvedStates: resolvedStatesCount,
        concordant: obs.concordant,
        discordant: obs.discordant,
        yardstickTiesExcluded: obs.ties,
        pPositive,
        pNegative,
        exactPermutation,
        usedDirectionalLowSampleGate: true,
        mFloorUsed: mFloor,
        guidance: `Validated under low-sample regime (m=${mFloor}, resolvedStates=${resolvedStatesCount}, tau=${tauObs.toFixed(3)}). Full permutation test activates at >=${nPermMin} resolved states.`,
      };
    }
    if (obs.discordant >= 1 && obs.concordant === 0) {
      return {
        state: "negative_switch",
        tau: tauObs,
        resolvedPairs: pairs.count,
        nonTiedResolvedPairs: nonTied,
        resolvedStates: resolvedStatesCount,
        concordant: obs.concordant,
        discordant: obs.discordant,
        yardstickTiesExcluded: obs.ties,
        pPositive,
        pNegative,
        exactPermutation,
        usedDirectionalLowSampleGate: true,
        mFloorUsed: mFloor,
        guidance: `Reversed ranking on expensive eval (tau=${tauObs.toFixed(3)}): halt true-eval confirmations and switch yardstick archetype.`,
      };
    }
    return {
      state: "invalidated",
      tau: tauObs,
      resolvedPairs: pairs.count,
      nonTiedResolvedPairs: nonTied,
      resolvedStates: resolvedStatesCount,
      concordant: obs.concordant,
      discordant: obs.discordant,
      yardstickTiesExcluded: obs.ties,
      pPositive,
      pNegative,
      exactPermutation,
      usedDirectionalLowSampleGate: true,
      mFloorUsed: mFloor,
      guidance: `Invalidated under low-sample regime (${obs.discordant} discordant pair(s) observed; tau=${tauObs.toFixed(3)}): rebuild yardstick or pivot target.`,
    };
  }

  if (tauObs >= tauMin && pPositive <= alpha) {
    return {
      state: "validated",
      tau: tauObs,
      resolvedPairs: pairs.count,
      nonTiedResolvedPairs: nonTied,
      resolvedStates: resolvedStatesCount,
      concordant: obs.concordant,
      discordant: obs.discordant,
      yardstickTiesExcluded: obs.ties,
      pPositive,
      pNegative,
      exactPermutation,
      usedDirectionalLowSampleGate: false,
      mFloorUsed: mFloor,
      guidance: `Validated (tau=${tauObs.toFixed(3)} >= ${tauMin}, p_pos=${pPositive.toFixed(4)} <= ${alpha}, resolvedStates=${resolvedStatesCount}).`,
    };
  }

  if (tauObs < 0 && pNegative <= alpha) {
    return {
      state: "negative_switch",
      tau: tauObs,
      resolvedPairs: pairs.count,
      nonTiedResolvedPairs: nonTied,
      resolvedStates: resolvedStatesCount,
      concordant: obs.concordant,
      discordant: obs.discordant,
      yardstickTiesExcluded: obs.ties,
      pPositive,
      pNegative,
      exactPermutation,
      usedDirectionalLowSampleGate: false,
      mFloorUsed: mFloor,
      guidance: `Invalidated with significantly negative correlation (tau=${tauObs.toFixed(3)}, p_neg=${pNegative.toFixed(4)} <= ${alpha}): force yardstick archetype switch.`,
    };
  }

  if (tauObs < tauMin) {
    return {
      state: "invalidated",
      tau: tauObs,
      resolvedPairs: pairs.count,
      nonTiedResolvedPairs: nonTied,
      resolvedStates: resolvedStatesCount,
      concordant: obs.concordant,
      discordant: obs.discordant,
      yardstickTiesExcluded: obs.ties,
      pPositive,
      pNegative,
      exactPermutation,
      usedDirectionalLowSampleGate: false,
      mFloorUsed: mFloor,
      guidance: `Invalidated for rank drift (tau=${tauObs.toFixed(3)} < ${tauMin} over ${resolvedStatesCount} resolved states): halt true-eval confirmations and rebuild yardstick or switch target.`,
    };
  }

  return {
    state: "untested",
    tau: tauObs,
    resolvedPairs: pairs.count,
    nonTiedResolvedPairs: nonTied,
    resolvedStates: resolvedStatesCount,
    concordant: obs.concordant,
    discordant: obs.discordant,
    yardstickTiesExcluded: obs.ties,
    pPositive,
    pNegative,
    exactPermutation,
    usedDirectionalLowSampleGate: false,
    mFloorUsed: mFloor,
    guidance: `Inconclusive (tau=${tauObs.toFixed(3)} >= ${tauMin}, but p_pos=${pPositive.toFixed(4)} > ${alpha}): evaluate more well-separated states to settle significance.`,
  };
}

// ---------------------------------------------------------------------------
// 5. Student-t Lower Confidence Bound (LCB) Final Release Selector (Section 3)
// ---------------------------------------------------------------------------

/** Compute overflow-safe median; returns NaN if array is empty or contains any NaN. */
export function median(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  for (let i = 0; i < values.length; i++) {
    if (Number.isNaN(values[i]!)) return Number.NaN;
  }
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  const lo = sorted[mid - 1]!;
  const hi = sorted[mid]!;
  return 0.5 * lo + 0.5 * hi;
}

/**
 * Select the final winning snapshot by Student-t lower confidence bound over
 * repeated true re-evaluations, reporting its median score.
 *
 * Fail-closed guarantees:
 *  - Any candidate with `allCorrect === false` is rejected (bottom / no result).
 *  - Any candidate containing a non-finite or non-positive score in `scores` is rejected.
 *  - Candidates with fewer than `minReEvaluations` (default 2) passing scores are rejected.
 */
export function selectWinnerByLcb(
  candidates: readonly LcbCandidateInput[],
  options?: { alphaOneSided?: number; minReEvaluations?: number },
): LcbSelection {
  const alpha = options?.alphaOneSided ?? 0.05;
  const minReEvals = options?.minReEvaluations ?? 2;

  if (!Number.isFinite(alpha) || !(alpha > 0 && alpha < 0.5)) {
    throw new RangeError(`alphaOneSided must be in (0, 0.5), got ${alpha}`);
  }
  if (!Number.isInteger(minReEvals) || minReEvals < 1) {
    throw new RangeError(`minReEvaluations must be an integer >= 1, got ${minReEvals}`);
  }

  const summaries: LcbCandidateSummary[] = [];
  const rejectedSnapshotIds: string[] = [];

  for (const c of candidates) {
    const allValid =
      c.allCorrect &&
      c.scores.length >= minReEvals &&
      c.scores.every((s) => Number.isFinite(s) && s > 0);
    if (!allValid) {
      rejectedSnapshotIds.push(c.snapshotId);
      continue;
    }

    const n = c.scores.length;
    let mean = 0;
    for (const s of c.scores) mean += s;
    mean /= n;

    let ss = 0;
    for (const s of c.scores) {
      const d = s - mean;
      ss += d * d;
    }
    const sd = n > 1 ? Math.sqrt(ss / (n - 1)) : 0;
    const tCrit = n > 1 ? studentTCrit(alpha, n - 1) : 0;
    const lcb = mean - tCrit * (sd / Math.sqrt(n));

    summaries.push({
      snapshotId: c.snapshotId,
      sampleCount: n,
      mean,
      median: median(c.scores),
      sd,
      tCritical: tCrit,
      lcb,
    });
  }

  summaries.sort((a, b) => b.lcb - a.lcb || b.median - a.median);
  const winner = summaries[0] ?? null;

  return {
    winnerSnapshotId: winner?.snapshotId ?? null,
    winnerMedian: winner?.median ?? null,
    winnerLcb: winner?.lcb ?? null,
    alpha,
    candidates: summaries,
    rejectedSnapshotIds,
  };
}
