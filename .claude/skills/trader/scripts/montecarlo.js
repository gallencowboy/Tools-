#!/usr/bin/env node
// Monte Carlo price and portfolio simulator for the /trader skill.
// Same model as odds-map/index.html: monthly steps, one market factor plus
// stock-specific noise, fat tails, and five weighted market scenarios.
//
// Usage:
//   node montecarlo.js '{"ticker":"NVDA","price":156.67,"mu":15,"vol":50,"beta":1.8,"ai":1}'
// Optional keys:
//   "horizons":[1,6,24,120]   months to report price ranges for
//   "paths":5000              number of simulated futures
//   "plan":{"start":6000,"monthly":250,"goal":50000,"months":24}  Roth plan, 100% in this ticker
//   "scenarios":[{"n":"...","p":20,"M":0.22,"A":0.2,"v":0.9,"shock":false}, ...]  override defaults
//   "seed":12345
// mu = expected annual return %, vol = annual volatility %, beta vs S&P 500, ai = 0..1 AI-trade exposure.
'use strict';
const input = JSON.parse(process.argv[2] || '{}');
const need = ['price', 'mu', 'vol'];
for (const k of need) if (typeof input[k] !== 'number') { console.error(`Missing numeric "${k}"`); process.exit(1); }

const S = {
  ticker: input.ticker || 'TICKER', price: input.price, mu: input.mu / 100, vol: input.vol / 100,
  beta: input.beta ?? 1, ai: input.ai ?? 0,
  horizons: input.horizons || [1, 6, 24, 120], paths: Math.min(input.paths || 5000, 50000), seed: input.seed || 12345,
};
const SCEN = input.scenarios || [
  { n: 'AI boom keeps going', p: 20, M: 0.22, A: 0.20, v: 0.9 },
  { n: 'Normal growth', p: 40, M: 0.10, A: 0, v: 1 },
  { n: 'Sideways, high rates', p: 20, M: 0.02, A: -0.05, v: 1.1 },
  { n: 'Recession / bear market', p: 13, M: -0.15, A: -0.10, v: 1.5 },
  { n: 'AI bubble crash', p: 7, M: 0.08, A: 0, v: 1.4, shock: true },
];
const NORMAL = 1;
const T = Math.max(...S.horizons, input.plan ? input.plan.months : 0);

function rng(seed) { let a = seed >>> 0; return () => { a += 0x6D2B79F5; let t = a; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const R = rng(S.seed);
let spare = null;
const gauss = () => { if (spare !== null) { const v = spare; spare = null; return v; } const u = R() || 1e-9, v = R(), r = Math.sqrt(-2 * Math.log(u)); spare = r * Math.sin(2 * Math.PI * v); return r * Math.cos(2 * Math.PI * v); };
const z = () => gauss() * (R() < 0.1 ? 2 : 1) / Math.sqrt(1.3); // fat-tailed, unit variance

const tot = SCEN.reduce((s, r) => s + Math.max(0, r.p), 0) || 1;
const cum = []; let acc = 0; for (const r of SCEN) { acc += Math.max(0, r.p) / tot; cum.push(acc); }

const P = S.paths;
const ret = new Float64Array(P * T); // monthly simple returns
const reg = new Uint8Array(P);
for (let p = 0; p < P; p++) {
  const u = R(); let k = cum.findIndex(c => u <= c); if (k < 0) k = NORMAL; reg[p] = k;
  const dur = 12 + Math.floor(R() * 13), shockAt = Math.floor(R() * 12);
  for (let t = 0; t < T; t++) {
    const r = SCEN[t < dur ? k : NORMAL];
    const s = S.vol * r.v, sys = Math.min(S.beta * 0.16 * r.v, s), id = Math.sqrt(Math.max(s * s - sys * sys, 0));
    const drift = S.mu + S.beta * (r.M - 0.08) + S.ai * r.A;
    let lr = (drift - s * s / 2) / 12 + (sys * z() + id * z()) / Math.sqrt(12);
    if (r.shock && t === shockAt && t < dur) lr += Math.log(Math.max(0.15, 1 - 0.25 * S.beta - 0.35 * S.ai));
    ret[p * T + t] = Math.exp(lr) - 1;
  }
}
const q = (a, f) => a[Math.min(a.length - 1, Math.max(0, Math.floor(f * (a.length - 1))))];
const r2 = x => Math.round(x * 100) / 100;

const priceRanges = S.horizons.map(m => {
  const v = new Float64Array(P); let up = 0, dbl = 0, half = 0, sum = 0;
  for (let p = 0; p < P; p++) { let x = 1; for (let t = 0; t < m; t++) x *= 1 + ret[p * T + t]; v[p] = x; if (x > 1) up++; if (x >= 2) dbl++; if (x <= 0.5) half++; sum += x; }
  v.sort();
  return {
    months: m, p10: r2(q(v, 0.1) * S.price), p25: r2(q(v, 0.25) * S.price), median: r2(q(v, 0.5) * S.price),
    p75: r2(q(v, 0.75) * S.price), p90: r2(q(v, 0.9) * S.price), mean: r2(sum / P * S.price),
    probAboveToday: r2(up / P), probDouble: r2(dbl / P), probHalve: r2(half / P),
  };
});

const out = { ticker: S.ticker, price: S.price, assumptions: { mu: input.mu, vol: input.vol, beta: S.beta, ai: S.ai, paths: P }, priceRanges };

if (input.plan) {
  const { start = 0, monthly = 0, goal = 0, months } = input.plan, fin = new Float64Array(P), put = start + monthly * months;
  const byReg = SCEN.map(() => []);
  for (let p = 0; p < P; p++) { let v = start; for (let t = 0; t < months; t++) v = v * (1 + ret[p * T + t]) + monthly; fin[p] = v; byReg[reg[p]].push(v); }
  const stat = arr => { const s = Float64Array.from(arr).sort(); let g = 0, l = 0; for (const v of arr) { if (v >= goal) g++; if (v < put) l++; } return arr.length ? { share: r2(arr.length / P), p10: Math.round(q(s, 0.1)), median: Math.round(q(s, 0.5)), p90: Math.round(q(s, 0.9)), probGoal: r2(g / arr.length), probLoss: r2(l / arr.length) } : null; };
  out.plan = { start, monthly, goal, months, contributed: put, ...stat(fin), scenarios: SCEN.map((r, i) => ({ scenario: r.n, ...stat(byReg[i]) })) };
}
console.log(JSON.stringify(out, null, 2));
