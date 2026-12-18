import test from "node:test";
import assert from "node:assert/strict";
import { Cem3340Model, GateEnvelope, noteToVolts, voltsToHz, C2_HZ } from "../web/vco3340.mjs";

const SR = 48000;
function render(params, seconds = 1, opts) {
  const m = new Cem3340Model(SR, opts);
  m.setParams({ glide: 0, ...params });
  m.curVolts = m.p.volts;
  const out = new Float32Array(Math.round(SR * seconds));
  for (let o = 0; o < out.length; o += 128) m.process(out.subarray(o, Math.min(o + 128, out.length)), Math.min(128, out.length - o));
  return out;
}
function risingCrossings(x) {
  let c = 0;
  for (let i = 1; i < x.length; i++) if (x[i - 1] < 0 && x[i] >= 0) c++;
  return c;
}
function fftPower(x) {
  const N = x.length, re = Float64Array.from(x, (v, i) => v * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N))), im = new Float64Array(N);
  for (let i = 1, j = 0; i < N; i++) { // bit reversal
    let bit = N >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; }
  }
  for (let len = 2; len <= N; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    for (let i = 0; i < N; i += len) for (let k = 0; k < len / 2; k++) {
      const wr = Math.cos(ang * k), wi = Math.sin(ang * k);
      const a = i + k, b = a + len / 2;
      const tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
      re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
    }
  }
  return Array.from({ length: N / 2 }, (_, k) => re[k] * re[k] + im[k] * im[k]);
}
// share of spectral power away from the harmonics of f0 (aliasing + noise)
function inharmonicRatio(x, f0) {
  const N = x.length, P = fftPower(x), binHz = SR / N;
  let tot = 0, bad = 0;
  for (let k = 3; k < P.length; k++) {
    tot += P[k];
    const h = Math.round((k * binHz) / f0), d = Math.abs(k * binHz - h * f0) / binHz;
    if (h < 1 || d > 4) bad += P[k];
  }
  return bad / tot;
}

test("1V/oct: note 36 is C2 and each octave doubles frequency", () => {
  assert.ok(Math.abs(voltsToHz(noteToVolts(36)) - C2_HZ) < 1e-9);
  assert.ok(Math.abs(voltsToHz(noteToVolts(69)) - 440) < 0.01 + 0 * 1, "A4 ~ 440 Hz");
  const a = risingCrossings(render({ volts: noteToVolts(57), wSaw: 0, wTri: 1 }));
  const b = risingCrossings(render({ volts: noteToVolts(69), wSaw: 0, wTri: 1 }));
  assert.ok(Math.abs(a - 220) <= 1 && Math.abs(b - 440) <= 1, `${a} ${b}`);
});

test("fine/coarse tune shift pitch", () => {
  const c = risingCrossings(render({ volts: noteToVolts(57), coarse: 12, wSaw: 0, wTri: 1 }));
  assert.ok(Math.abs(c - 440) <= 1);
});

test("band-limited saw/pulse alias far less than naive", () => {
  const f0 = voltsToHz(noteToVolts(96)); // ~2093 Hz
  const N = 16384;
  const naive = new Float32Array(N); let ph = 0;
  for (let i = 0; i < N; i++) { ph = (ph + f0 / SR) % 1; naive[i] = 0.5 * (2 * ph - 1); }
  const bl = render({ volts: noteToVolts(96), wSaw: 1 }, N / SR).subarray(0, N);
  const rNaive = inharmonicRatio(naive, f0), rBl = inharmonicRatio(bl, f0);
  assert.ok(rBl < rNaive / 10, `naive ${rNaive} bl ${rBl}`);
  const pulse = render({ volts: noteToVolts(96), wSaw: 0, wPulse: 1, pw: 0.3 }, N / SR).subarray(0, N);
  assert.ok(inharmonicRatio(pulse, f0) < rNaive / 10);
  const tri = render({ volts: noteToVolts(96), wSaw: 0, wTri: 1 }, N / SR).subarray(0, N);
  assert.ok(inharmonicRatio(tri, f0) < 1e-3);
});

test("triangle is bounded and matches amplitude of an ideal triangle", () => {
  const x = render({ volts: noteToVolts(48), wSaw: 0, wTri: 1, gain: 1 });
  const mx = Math.max(...x), mn = Math.min(...x);
  assert.ok(mx < 1.02 && mx > 0.95 && mn > -1.02 && mn < -0.95, `${mn} ${mx}`);
});

test("pulse width sets duty cycle; PWM sweeps it", () => {
  const x = render({ volts: noteToVolts(48), wSaw: 0, wPulse: 1, pw: 0.25, gain: 1 });
  const hi = x.filter((v) => v > 0).length / x.length;
  assert.ok(Math.abs(hi - 0.25) < 0.01, String(hi));
  const w = render({ volts: noteToVolts(48), wSaw: 0, wPulse: 1, pw: 0.5, pwmDepth: 1, pwmRate: 2, gain: 1 }, 1);
  const half = (a, b) => w.slice(a, b).filter((v) => v > 0).length / (b - a);
  const duties = [0, 12000, 24000, 36000].map((s) => half(s, s + 12000));
  assert.ok(Math.max(...duties) - Math.min(...duties) > 0.3, duties.join(","));
});

test("linear FM changes the spectrum but keeps the average pitch", () => {
  const plain = render({ volts: 1.5, wSaw: 0, wTri: 1 });
  const fm = render({ volts: 1.5, wSaw: 0, wTri: 1, fmDepth: 0.2, fmRatio: 2 });
  assert.ok(Math.abs(risingCrossings(plain) - risingCrossings(fm)) <= 3);
  let d = 0; for (let i = 0; i < 4000; i++) d += Math.abs(plain[i] - fm[i]);
  assert.ok(d > 10);
});

test("hard sync locks the waveform period to the master", () => {
  const f = voltsToHz(noteToVolts(48));
  const x = render({ volts: noteToVolts(48), wSaw: 1, sync: true, syncRatio: 2.37, gain: 1 });
  const period = Math.round(SR / f);
  let err = 0, n = 0;
  for (let i = period * 4; i < period * 40; i++, n++) err += Math.abs(x[i] - x[i + period]);
  assert.ok(err / n < 0.01, String(err / n));
  assert.ok(Math.max(...x) <= 1.1 && Math.min(...x) >= -1.1);
});

test("analog imperfections are optional, seeded and bounded", () => {
  const off1 = render({ volts: 1 }, 0.2), off2 = render({ volts: 1 }, 0.2);
  assert.deepEqual(Array.from(off1), Array.from(off2));
  const a1 = render({ volts: 1, analog: true }, 0.2, { seed: 5 }), a2 = render({ volts: 1, analog: true }, 0.2, { seed: 5 });
  assert.deepEqual(Array.from(a1), Array.from(a2));
  assert.notDeepEqual(Array.from(a1), Array.from(off1));
  // tracking error: 5 octaves up is sharp by ~ trackError*5*1200 cents
  const m = new Cem3340Model(SR); m.setParams({ analog: true, driftCents: 0, trackError: 0.002, volts: 5 }); m.curVolts = 5;
  m.process(new Float32Array(128), 128);
  const cents = 1200 * Math.log2(m.lastFreq / voltsToHz(5));
  assert.ok(Math.abs(cents - 12) < 0.01, String(cents));
});

test("glide smooths pitch changes", () => {
  const m = new Cem3340Model(SR); m.setParams({ glide: 100, volts: 0 }); m.curVolts = 0;
  m.setParams({ volts: 1 }); m.process(new Float32Array(256), 256);
  assert.ok(m.curVolts > 0 && m.curVolts < 0.5);
});

test("gate off means exact silence (no drone) and kill is immediate", () => {
  const m = new Cem3340Model(SR), env = new GateEnvelope(SR);
  const block = () => { const b = new Float32Array(128); m.process(b, 128); env.process(b, 128); return b; };
  // never gated: silent from the first sample
  assert.ok(block().every((v) => v === 0));
  env.setGate(true, 1);
  assert.ok(Array.from({ length: 20 }, block).some((b) => b.some((v) => Math.abs(v) > 0.01)), "audible while gated");
  env.setGate(false);
  let last; for (let i = 0; i < 1000; i++) last = block(); // ~2.7 s, well past the release tail
  assert.ok(last.every((v) => v === 0), "decays to exact zero after release");
  env.setGate(true, 1); block(); block(); env.kill();
  assert.ok(block().every((v) => v === 0), "kill is immediate");
  assert.ok(env.level <= 0.3, "safe default level");
});

test("output is finite across extreme settings", () => {
  const x = render({ volts: 6, wSaw: 1, wTri: 1, wPulse: 1, fmDepth: 1, sync: true, syncRatio: 8, analog: true, pwmDepth: 1 }, 0.5);
  assert.ok(x.every(Number.isFinite) && Math.max(...x.map(Math.abs)) < 3);
});
