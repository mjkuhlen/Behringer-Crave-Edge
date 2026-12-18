/* Digital MODEL of a CEM3340-style VCO (the oscillator family used in the Behringer Crave).
 *
 * This is an approximation built from the published behaviour of the chip class
 * (exponential 1V/oct control, ramp core, triangle/pulse derived waveforms, PWM,
 * linear FM, hard sync). It is NOT a circuit-level emulation and makes no claim of
 * exact analog behaviour.
 *
 * Pure DSP, no Web Audio dependency: runs in an AudioWorklet and in Node (tests).
 * Band-limiting: 2-sample polyBLEP (saw / pulse / sync steps) and polyBLAMP (triangle corners).
 */

export const C2_HZ = 65.40639; // model assumption: 0 V = MIDI note 36 (C2)
export const REF_NOTE = 36;

export const noteToVolts = (note) => (note - REF_NOTE) / 12;
export const voltsToHz = (v) => C2_HZ * Math.pow(2, v);

export const DEFAULTS = Object.freeze({
  volts: 1,          // pitch CV, 1 V/oct
  coarse: 0,         // semitones
  fine: 0,           // cents
  glide: 0,          // ms, 1-pole portamento on the pitch CV
  wSaw: 1, wTri: 0, wPulse: 0, // output mix levels 0..1
  pw: 0.5,           // pulse width 0..1 (clamped)
  pwmDepth: 0,       // 0..1, internal sine LFO around pw
  pwmRate: 0.8,      // Hz
  fmDepth: 0,        // linear FM depth: peak deviation as fraction of frequency
  fmRatio: 1,        // modulator frequency as a ratio of the pitch
  sync: false,       // hard sync: internal master resets the slave
  syncRatio: 2,      // slave freq / master freq (master sits on the played pitch)
  analog: false,     // enable drift + tracking error
  driftCents: 3,     // RMS slow drift
  trackError: 0.002, // fractional pitch-CV scale error (0.002 = 2.4 cents/oct)
  gain: 0.5,
});

// step(s): 2-sample polyBLEP correction for a unit step at s=0, s in samples (-1..1)
const step = (s) => (s < 0 ? 0.5 * (s + 1) * (s + 1) : -0.5 * (1 - s) * (1 - s));
// ramp(s): polyBLAMP correction for a unit slope change (integral of step)
const ramp = (s) => (s < 0 ? (s + 1) ** 3 / 6 : (1 - s) ** 3 / 6);

// signed phase distance of p from a corner, wrapped to [-0.5, 0.5)
const wrapD = (d) => d - Math.floor(d + 0.5);

/** Gate -> attack/release amplitude envelope. Exact silence when the gate is off and the tail has decayed. */
export class GateEnvelope {
  constructor(sampleRate = 48000) {
    this.sr = sampleRate;
    this.attack = 0.003; this.release = 0.15; this.level = 0.25;
    this.gate = 0; this.vel = 1; this.env = 0;
  }
  setGate(on, vel = 1) { this.gate = on ? 1 : 0; if (on) this.vel = vel; }
  kill() { this.gate = 0; this.env = 0; }
  process(buf, n) {
    const aK = 1 - Math.exp(-1 / (Math.max(0.0005, this.attack) * this.sr));
    const rK = 1 - Math.exp(-1 / (Math.max(0.003, this.release) * this.sr));
    const target = this.gate * this.vel * this.level;
    for (let i = 0; i < n; i++) {
      this.env += (target - this.env) * (target > this.env ? aK : rK);
      if (!this.gate && this.env < 1e-4) this.env = 0;
      buf[i] *= this.env;
    }
  }
}

export class Cem3340Model {
  constructor(sampleRate = 48000, { seed = 1 } = {}) {
    this.sr = sampleRate;
    this.p = { ...DEFAULTS };
    this.phase = 0;      // slave (audible) phase
    this.mphase = 0;     // sync master phase
    this.fmPhase = 0;
    this.pwmPhase = 0;
    this.curVolts = this.p.volts;
    this.rng = (seed >>> 0) || 1;
    this.drift = 0;
    this.held = 0;       // one-sample delay so corrections can touch the previous sample
    this.primed = false;
    this.lastFreq = 0;
  }

  setParams(q) { Object.assign(this.p, q); }

  _rand() { // xorshift32 -> [-1, 1)
    let x = this.rng;
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
    this.rng = x;
    return x / 2147483648 - 1;
  }

  _naive(p, pw, wSaw, wTri, wPulse) {
    const saw = 2 * p - 1;
    const tri = 1 - 4 * Math.abs(p - 0.5);
    const pulse = p < pw ? 1 : -1;
    return wSaw * saw + wTri * tri + wPulse * pulse;
  }

  /** Render n samples into out (Float32Array/Array). Optional per-sample external linear-FM input. */
  process(out, n, fmIn = null) {
    const P = this.p, sr = this.sr, inv = 1 / sr;
    const wSaw = P.wSaw, wTri = P.wTri, wPulse = P.wPulse;
    const norm = P.gain / Math.max(1, wSaw + wTri + wPulse);
    const glideK = P.glide > 0 ? 1 - Math.exp(-1000 / (P.glide * sr)) : 1;
    const driftA = 1 - Math.exp(-2 * Math.PI * 0.7 * inv);
    const driftGain = 1 / (0.577 * Math.sqrt(driftA / (2 - driftA)));

    for (let i = 0; i < n; i++) {
      this.curVolts += (P.volts - this.curVolts) * glideK;
      let v = this.curVolts + P.coarse / 12 + P.fine / 1200;
      if (P.analog) {
        this.drift += (this._rand() - this.drift) * driftA;
        v = v * (1 + P.trackError) + (this.drift * driftGain * P.driftCents) / 1200;
      }
      const f = voltsToHz(v);
      this.lastFreq = f;

      // modulators
      this.pwmPhase += P.pwmRate * inv; this.pwmPhase -= Math.floor(this.pwmPhase);
      const pwEff = Math.min(0.97, Math.max(0.03,
        P.pw + P.pwmDepth * 0.47 * Math.sin(2 * Math.PI * this.pwmPhase)));
      let mod = 0;
      if (P.fmDepth > 0) {
        this.fmPhase += f * P.fmRatio * inv; this.fmPhase -= Math.floor(this.fmPhase);
        mod = Math.sin(2 * Math.PI * this.fmPhase) * P.fmDepth;
      }
      if (fmIn) mod += fmIn[i];

      const fSlave = (P.sync ? f * P.syncRatio : f) * Math.max(0, 1 + mod);
      const dt = Math.min(0.45, fSlave * inv);

      const pPrev = this.phase;
      let p = pPrev + dt;
      let syncEvent = false, xs = 0;
      if (P.sync) {
        const dm = Math.min(0.45, f * inv);
        this.mphase += dm;
        if (this.mphase >= 1) {
          this.mphase -= 1;
          syncEvent = true;
          xs = dm > 0 ? this.mphase / dm : 0; // fraction of this sample elapsed since the event
        }
      }
      let corrPrev = 0, extraCur = 0;
      if (syncEvent) {
        const pe = (pPrev + dt * (1 - xs)) % 1; // slave phase at the instant of reset
        const stepActual = (wSaw * -1 + wPulse * 1 - (wSaw * (2 * pe - 1) + wPulse * (pe < pwEff ? 1 : -1))) +
          wTri * (-1 - (1 - 4 * Math.abs(pe - 0.5)));
        const slopePe = pe < 0.5 ? 4 : -4;
        const rampActual = wTri * (4 - slopePe);
        // the natural wrap correction applied below already assumes these:
        const stepNat = -2 * wSaw + 2 * wPulse;
        const rampNat = wTri * 8;
        corrPrev = stepActual * step(xs - 1) + rampActual * dt * ramp(xs - 1);
        p = xs * dt;
        extraCur = (stepActual - stepNat) * step(xs) + (rampActual - rampNat) * dt * ramp(xs);
      } else if (p >= 1) p -= 1;
      this.phase = p;

      // naive shapes
      let y = this._naive(p, pwEff, wSaw, wTri, wPulse);

      // band-limiting corrections around phase 0 (saw fall, pulse rise, tri min), pw (pulse fall), 0.5 (tri max)
      let s = wrapD(p) / dt;
      if (s > -1 && s < 1) {
        y += (-2 * wSaw + 2 * wPulse) * step(s) + wTri * 8 * dt * ramp(s);
      }
      if (wPulse) {
        s = wrapD(p - pwEff) / dt;
        if (s > -1 && s < 1) y += -2 * wPulse * step(s);
      }
      if (wTri) {
        s = wrapD(p - 0.5) / dt;
        if (s > -1 && s < 1) y -= wTri * 8 * dt * ramp(s);
      }
      y += extraCur;

      // analog-flavoured ramp curvature is intentionally omitted: kept honest and simple.
      if (!this.primed) { this.held = y * norm; this.primed = true; }
      out[i] = this.held;
      this.held = y * norm;
      if (corrPrev) out[i] += corrPrev * norm; // i.e. the previous sample (now being emitted)
    }
  }
}
