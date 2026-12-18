import { Cem3340Model, GateEnvelope } from "./vco3340.mjs";

// AudioWorklet wrapper: model + gate envelope. Silent unless a note gate is held.
class Cem3340Processor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.model = new Cem3340Model(sampleRate);
    this.model.setParams({ volts: 1 });
    this.env = new GateEnvelope(sampleRate);
    this.frames = 0;
    this.port.onmessage = ({ data }) => {
      if (data.type === "params") {
        const { attack, release, level, ...rest } = data.params;
        if (attack !== undefined) this.env.attack = attack;
        if (release !== undefined) this.env.release = release;
        if (level !== undefined) this.env.level = level;
        this.model.setParams(rest);
      } else if (data.type === "gate") {
        this.env.setGate(data.on, data.vel ?? 1);
        if (data.on && data.volts !== undefined) this.model.setParams({ volts: data.volts });
      } else if (data.type === "kill") {
        this.env.kill();
      }
    };
  }
  process(_inputs, outputs) {
    const out = outputs[0][0];
    const n = out.length;
    if (!this.env.gate && this.env.env === 0) { out.fill(0); }
    else { this.model.process(out, n); this.env.process(out, n); }
    for (let c = 1; c < outputs[0].length; c++) outputs[0][c].set(out);
    return true;
  }
}
registerProcessor("cem3340", Cem3340Processor);
