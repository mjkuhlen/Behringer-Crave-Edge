import { Cem3340Model } from "./vco3340.mjs";

// AudioWorklet wrapper: model + a simple gate/attack/release amplitude envelope.
class Cem3340Processor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.model = new Cem3340Model(sampleRate);
    this.model.setParams({ volts: 1 });
    this.gate = 0; this.env = 0; this.vel = 1;
    this.attack = 0.003; this.release = 0.15; this.level = 0.7;
    this.frames = 0;
    this.port.onmessage = ({ data }) => {
      if (data.type === "params") {
        const { attack, release, level, ...rest } = data.params;
        if (attack !== undefined) this.attack = attack;
        if (release !== undefined) this.release = release;
        if (level !== undefined) this.level = level;
        this.model.setParams(rest);
      } else if (data.type === "gate") {
        this.gate = data.on ? 1 : 0;
        if (data.on) { this.vel = data.vel ?? 1; if (data.volts !== undefined) this.model.setParams({ volts: data.volts }); }
      }
    };
  }
  process(_inputs, outputs) {
    const out = outputs[0][0];
    const n = out.length;
    this.model.process(out, n);
    const aK = 1 - Math.exp(-1 / (Math.max(0.0005, this.attack) * sampleRate));
    const rK = 1 - Math.exp(-1 / (Math.max(0.003, this.release) * sampleRate));
    const target = this.gate * this.vel * this.level;
    for (let i = 0; i < n; i++) {
      this.env += (target - this.env) * (target > this.env ? aK : rK);
      out[i] *= this.env;
    }
    for (let c = 1; c < outputs[0].length; c++) outputs[0][c].set(out);
    this.frames += n;
    if (this.frames >= 2048) { this.frames = 0; this.port.postMessage({ type: "level", env: this.env }); }
    return true;
  }
}
registerProcessor("cem3340", Cem3340Processor);
