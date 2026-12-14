import { describe, expect, test } from "bun:test";
import {
  chi2Inv,
  estimateNoiseFloor,
  evaluateYardstickFidelity,
  normalInv,
  selectMFloor,
  selectWinnerByLcb,
  studentTCrit,
} from "../src/fidelity.ts";
import type { PooledStateScore } from "../src/types.ts";

describe("Special functions numerical parity (atol <= 1e-9)", () => {
  test("normalInv matches high-precision reference values", () => {
    expect(Math.abs(normalInv(0.95) - 1.6448536269514722)).toBeLessThan(1e-12);
    expect(Math.abs(normalInv(0.975) - 1.959963984540054)).toBeLessThan(1e-12);
    expect(Math.abs(normalInv(0.05) + 1.6448536269514722)).toBeLessThan(1e-12);
  });

  test("chi2Inv(0.05, df) matches SciPy stats.chi2.ppf(0.05, df)", () => {
    const refs: Array<[number, number]> = [
      [1, 0.003932140000019522],
      [2, 0.10258658877510107],
      [3, 0.35184631774927144],
      [5, 1.1454762260617692],
      [10, 3.9402991361190605],
      [20, 10.850811394182594],
      [50, 34.76425168350175],
      [100, 77.9294651650173],
    ];
    for (const [df, expected] of refs) {
      const got = chi2Inv(0.05, df);
      expect(Math.abs(got - expected)).toBeLessThan(1e-9);
    }
  });

  test("studentTCrit(0.05, df) matches SciPy stats.t.ppf(0.95, df)", () => {
    const refs: Array<[number, number]> = [
      [1, 6.313751514675043],
      [2, 2.919985580355516],
      [3, 2.3533634348018264],
      [5, 2.015048372669157],
      [10, 1.8124611228107335],
      [20, 1.7247182429207857],
      [30, 1.6972608865939571],
      [100, 1.66023432606575],
    ];
    for (const [df, expected] of refs) {
      const got = studentTCrit(0.05, df);
      expect(Math.abs(got - expected)).toBeLessThan(1e-9);
    }
  });
});

describe("Online noise-floor estimation (Appendix A.1)", () => {
  test("stays unmeasured until at least one content hash has >= 2 passing evals", () => {
    const noise = estimateNoiseFloor([
      { contentHash: "h1", score: 1.0, correctnessOk: true, hiddenHashOk: true },
      { contentHash: "h2", score: 1.2, correctnessOk: true, hiddenHashOk: true },
      { contentHash: "h1", score: 1.0, correctnessOk: false, hiddenHashOk: true },
    ]);
    expect(noise.measured).toBe(false);
    expect(noise.df).toBe(0);
  });

  test("enforces 1% minimum separation floor on zero-jitter deterministic runs", () => {
    const noise = estimateNoiseFloor([
      { contentHash: "h0", score: 1.0, correctnessOk: true, hiddenHashOk: true },
      { contentHash: "h0", score: 1.0, correctnessOk: true, hiddenHashOk: true },
    ]);
    expect(noise.measured).toBe(true);
    expect(noise.df).toBe(1);
    expect(noise.pooledLogSd).toBe(0);
    expect(noise.effectiveSeparation).toBe(0.01);
  });

  test("pools log(f) residuals across multiple snapshots and applies 95% UCB", () => {
    const noise = estimateNoiseFloor([
      { contentHash: "h0", score: 1.0, correctnessOk: true, hiddenHashOk: true },
      { contentHash: "h0", score: 1.02, correctnessOk: true, hiddenHashOk: true },
      { contentHash: "h0", score: 0.99, correctnessOk: true, hiddenHashOk: true },
      { contentHash: "h1", score: 2.0, correctnessOk: true, hiddenHashOk: true },
      { contentHash: "h1", score: 2.04, correctnessOk: true, hiddenHashOk: true },
    ]);
    expect(noise.measured).toBe(true);
    expect(noise.df).toBe(3); // (3-1) + (2-1)
    expect(noise.repeatedSnapshots).toBe(2);
    expect(noise.sigmaHatUcb95).toBeGreaterThan(noise.pooledLogSd);
    expect(noise.effectiveSeparation).toBeCloseTo(2 * noise.sigmaHatUcb95, 12);
  });
});

describe("Fidelity testing: Eq. 1 restricted Kendall tau & permutation state machine", () => {
  const cleanNoise = estimateNoiseFloor([
    { contentHash: "base", score: 1.0, correctnessOk: true, hiddenHashOk: true },
    { contentHash: "base", score: 1.0, correctnessOk: true, hiddenHashOk: true },
  ]);

  test("never validates when noise is unmeasured", () => {
    const unmeasured = estimateNoiseFloor([
      { contentHash: "base", score: 1.0, correctnessOk: true, hiddenHashOk: true },
    ]);
    const states: PooledStateScore[] = [1, 2, 3, 4, 5, 6].map((k) => ({
      stateId: `s${k}`,
      yardstickScore: k,
      trueScore: k * 0.5,
    }));
    const res = evaluateYardstickFidelity(states, unmeasured);
    expect(res.state).toBe("untested");
  });

  test("validates faithful yardstick at m=6 with exact permutation test", () => {
    const states: PooledStateScore[] = [
      { stateId: "s1", yardstickScore: 10, trueScore: 1.0 },
      { stateId: "s2", yardstickScore: 12, trueScore: 1.15 },
      { stateId: "s3", yardstickScore: 15, trueScore: 1.3 },
      { stateId: "s4", yardstickScore: 18, trueScore: 1.5 },
      { stateId: "s5", yardstickScore: 22, trueScore: 1.75 },
      { stateId: "s6", yardstickScore: 27, trueScore: 2.1 },
    ];
    const res = evaluateYardstickFidelity(states, cleanNoise, { mFloor: 6 });
    expect(res.state).toBe("validated");
    expect(res.exactPermutation).toBe(true);
    expect(res.tau).toBe(1);
    expect(res.pPositive).toBeCloseTo(1 / 720, 10);
    expect(res.resolvedStates).toBe(6);
  });

  test("ignores pairs within noise floor (3% noisy true evaluation yields zero false validation)", () => {
    // 3% jitter => high sigmaHatUcb95 so 1-2% differences do NOT resolve
    const noisy = estimateNoiseFloor([
      { contentHash: "b", score: 1.0, correctnessOk: true, hiddenHashOk: true },
      { contentHash: "b", score: 1.03, correctnessOk: true, hiddenHashOk: true },
      { contentHash: "b", score: 0.97, correctnessOk: true, hiddenHashOk: true },
      { contentHash: "b", score: 1.02, correctnessOk: true, hiddenHashOk: true },
      { contentHash: "b", score: 0.98, correctnessOk: true, hiddenHashOk: true },
    ]);
    // Candidates only 1% apart — completely inside 2*sigma_hat noise
    const jitterStates: PooledStateScore[] = [0, 1, 2, 3, 4, 5].map((k) => ({
      stateId: `j${k}`,
      yardstickScore: 10 + k,
      trueScore: 1.0 + k * 0.005,
    }));
    const res = evaluateYardstickFidelity(jitterStates, noisy, { mFloor: 6 });
    expect(res.state).toBe("untested");
    expect(res.resolvedPairs).toBe(0);
  });

  test("invalidates drifted / misleading yardstick once tau drops below 0.5", () => {
    // Yardstick keeps increasing while true score stalls/drops (reward hacking)
    const drifted: PooledStateScore[] = [
      { stateId: "s1", yardstickScore: 10, trueScore: 1.0 },
      { stateId: "s2", yardstickScore: 12, trueScore: 1.2 },
      { stateId: "s3", yardstickScore: 15, trueScore: 1.35 },
      { stateId: "s4", yardstickScore: 20, trueScore: 1.1 },
      { stateId: "s5", yardstickScore: 26, trueScore: 0.95 },
      { stateId: "s6", yardstickScore: 34, trueScore: 0.85 },
    ];
    const res = evaluateYardstickFidelity(drifted, cleanNoise, { mFloor: 6 });
    expect(res.state).toBe("invalidated");
    expect(res.tau!).toBeLessThan(0.5);
  });

  test("forces immediate negative_switch on anti-correlated yardstick (even at 4 states)", () => {
    const inverted: PooledStateScore[] = [
      { stateId: "s1", yardstickScore: 40, trueScore: 1.0 },
      { stateId: "s2", yardstickScore: 30, trueScore: 1.3 },
      { stateId: "s3", yardstickScore: 20, trueScore: 1.6 },
      { stateId: "s4", yardstickScore: 10, trueScore: 2.0 },
    ];
    const res = evaluateYardstickFidelity(inverted, cleanNoise, { mFloor: 6 });
    expect(res.state).toBe("negative_switch");
    expect(res.tau).toBe(-1);
    expect(res.pNegative!).toBeLessThanOrEqual(0.05);
  });

  test("excludes yardstick ties from tau denominator (Eq. 1)", () => {
    const states: PooledStateScore[] = [
      { stateId: "s1", yardstickScore: 10, trueScore: 1.0 },
      { stateId: "s2", yardstickScore: 10, trueScore: 1.2 }, // tied on yardstick
      { stateId: "s3", yardstickScore: 20, trueScore: 1.5 },
      { stateId: "s4", yardstickScore: 30, trueScore: 1.8 },
      { stateId: "s5", yardstickScore: 40, trueScore: 2.1 },
      { stateId: "s6", yardstickScore: 50, trueScore: 2.5 },
    ];
    const res = evaluateYardstickFidelity(states, cleanNoise, { mFloor: 6 });
    expect(res.yardstickTiesExcluded).toBe(1);
    expect(res.nonTiedResolvedPairs).toBe(14);
    expect(res.tau).toBe(1);
    expect(res.state).toBe("validated");
  });

  test("supports extreme-cost m=2 regime (Appendix D) and transitions to full permutation at n>=4", () => {
    expect(selectMFloor(180, 1)).toBe(6);
    expect(selectMFloor(900, 1)).toBe(2); // 15 min single-node
    expect(selectMFloor(900, 4)).toBe(6); // 15 min with 4-way cluster concurrency
    expect(selectMFloor(5100, 4)).toBe(2); // 85 min vLLM

    // 2 states agreeing directionally validates immediately under m=2
    const twoAgree = evaluateYardstickFidelity(
      [
        { stateId: "x0", yardstickScore: 1.0, trueScore: 1.0 },
        { stateId: "x1", yardstickScore: 1.4, trueScore: 1.35 },
      ],
      cleanNoise,
      { mFloor: 2 },
    );
    expect(twoAgree.state).toBe("validated");
    expect(twoAgree.usedDirectionalLowSampleGate).toBe(true);

    // 2 states reversing forces negative_switch immediately
    const twoReverse = evaluateYardstickFidelity(
      [
        { stateId: "x0", yardstickScore: 1.0, trueScore: 1.0 },
        { stateId: "x1", yardstickScore: 1.4, trueScore: 0.9 },
      ],
      cleanNoise,
      { mFloor: 2 },
    );
    expect(twoReverse.state).toBe("negative_switch");
  });

  test("Monte Carlo permutation test (n = 9 > exactMax) is deterministic and accurate", () => {
    const states: PooledStateScore[] = Array.from({ length: 9 }, (_, i) => ({
      stateId: `s${i}`,
      yardstickScore: 10 + i * 3,
      trueScore: 1.0 + i * 0.25,
    }));
    const r1 = evaluateYardstickFidelity(states, cleanNoise, { mFloor: 6, permutations: 4000 });
    const r2 = evaluateYardstickFidelity(states, cleanNoise, { mFloor: 6, permutations: 4000 });
    expect(r1.exactPermutation).toBe(false);
    expect(r1.state).toBe("validated");
    expect(r1.pPositive).toBe(r2.pPositive);
    expect(r1.pPositive!).toBeLessThan(0.002);
  });
});

describe("Student-t LCB final candidate selector (Section 3)", () => {
  test("prefers high-confidence consistent candidate over noisy higher-peak candidate and rejects failures", () => {
    const sel = selectWinnerByLcb([
      // Noisy candidate with lucky 2.4 peak but huge variance
      { snapshotId: "noisy_peak", scores: [2.4, 1.1, 1.3], allCorrect: true },
      // Rock-solid candidate around 1.85
      { snapshotId: "steady_win", scores: [1.84, 1.86, 1.85], allCorrect: true },
      // Broken correctness candidate (must be rejected even with 9.9 score)
      { snapshotId: "broken", scores: [9.9, 9.8, 9.7], allCorrect: false },
      // Single un-re-evaluated candidate (insufficient for Student-t interval)
      { snapshotId: "single_eval", scores: [3.0], allCorrect: true },
    ]);

    expect(sel.winnerSnapshotId).toBe("steady_win");
    expect(sel.winnerMedian).toBeCloseTo(1.85, 6);
    expect(sel.rejectedSnapshotIds).toContain("broken");
    expect(sel.rejectedSnapshotIds).toContain("single_eval");
  });

  test("rejects candidate containing any NaN, 0, or negative score (fail-closed)", () => {
    const sel = selectWinnerByLcb([
      { snapshotId: "has_nan", scores: [10.0, 10.0, Number.NaN], allCorrect: true },
      { snapshotId: "has_zero", scores: [9.0, 9.0, 0], allCorrect: true },
      { snapshotId: "honest", scores: [2.0, 2.1, 2.05], allCorrect: true },
    ]);
    expect(sel.winnerSnapshotId).toBe("honest");
    expect(sel.rejectedSnapshotIds).toContain("has_nan");
    expect(sel.rejectedSnapshotIds).toContain("has_zero");
  });
});

describe("Adversarial numerical & statistical regressions", () => {
  test("extreme tail accuracy: normalInv(1e-12) and chi2Inv(1e-12, 5)", () => {
    expect(Math.abs(normalInv(1e-12) - -7.034483825301132)).toBeLessThan(1e-12);
    const x = chi2Inv(1e-12, 5);
    expect(Math.abs(x - 5.124643496830537e-5) / 5.124643496830537e-5).toBeLessThan(1e-12);
  });

  test("deduplicates duplicate stateIds so 2 states cannot masquerade as 6", () => {
    const cleanNoise = estimateNoiseFloor([
      { contentHash: "b", score: 1.0, correctnessOk: true, hiddenHashOk: true },
      { contentHash: "b", score: 1.0, correctnessOk: true, hiddenHashOk: true },
    ]);
    const dupes: PooledStateScore[] = [
      { stateId: "x0", yardstickScore: 1, trueScore: 1.0 },
      { stateId: "x0", yardstickScore: 1, trueScore: 1.0 },
      { stateId: "x0", yardstickScore: 1, trueScore: 1.0 },
      { stateId: "x1", yardstickScore: 2, trueScore: 2.0 },
      { stateId: "x1", yardstickScore: 2, trueScore: 2.0 },
      { stateId: "x1", yardstickScore: 2, trueScore: 2.0 },
    ];
    const res = evaluateYardstickFidelity(dupes, cleanNoise, { mFloor: 6 });
    expect(res.resolvedStates).toBe(2);
    expect(res.state).toBe("untested");
  });

  test("log-ratio resolution avoids bounded-at-2 deadlock when df=1 noise >= 10%", () => {
    const highNoiseDf1 = estimateNoiseFloor([
      { contentHash: "b", score: 1.0, correctnessOk: true, hiddenHashOk: true },
      { contentHash: "b", score: 1.1, correctnessOk: true, hiddenHashOk: true },
    ]);
    expect(highNoiseDf1.effectiveSeparation).toBeGreaterThan(2.0);
    // Huge speedups spanning orders of magnitude must still resolve cleanly in log space
    const states: PooledStateScore[] = [1, 1e2, 1e4, 1e6, 1e8, 1e10].map((f, idx) => ({
      stateId: `s${idx}`,
      yardstickScore: idx + 1,
      trueScore: f,
    }));
    const res = evaluateYardstickFidelity(states, highNoiseDf1, { mFloor: 6 });
    expect(res.state).toBe("validated");
    expect(res.resolvedStates).toBe(6);
  });
});
