/* VCO Model tab: Web Audio glue for the CEM3340-style oscillator model (web/vco3340.mjs).
 * Runs entirely in the browser; the daemon needs no audio device. */
(function () {
  const $ = (id) => document.getElementById(id);
  const V = { ctx: null, node: null, ready: false, held: [], follow: true, params: {} };
  const SLIDERS = ["wSaw", "wTri", "wPulse", "pw", "pwmDepth", "pwmRate", "fmDepth", "fmRatio", "syncRatio",
    "coarse", "fine", "glide", "driftCents", "attack", "release", "level"];
  const CHECKS = ["sync", "analog"];

  function collect() {
    const p = {};
    for (const k of SLIDERS) {
      const el = $("vco-" + k); if (!el) continue;
      p[k] = +el.value;
      const o = $("vco-" + k + "-val"); if (o) o.textContent = el.value;
    }
    for (const k of CHECKS) p[k] = $("vco-" + k).checked;
    p.attack /= 1000; p.release /= 1000; // ms -> s
    p.trackError = p.analog ? 0.002 : 0;
    p.gain = 0.5;
    return p;
  }
  function push() {
    V.params = collect();
    if (V.node) V.node.port.postMessage({ type: "params", params: V.params });
  }

  async function start() {
    if (V.ready) return;
    V.ctx = new (window.AudioContext || window.webkitAudioContext)();
    await V.ctx.audioWorklet.addModule("vco-worklet.js");
    V.node = new AudioWorkletNode(V.ctx, "cem3340", { outputChannelCount: [1] });
    V.analyser = V.ctx.createAnalyser(); V.analyser.fftSize = 2048;
    V.node.connect(V.analyser); V.analyser.connect(V.ctx.destination);
    V.ready = true;
    push();
    scope();
  }
  async function toggle() {
    const b = $("vco-power");
    try {
      if (!V.ready) { await start(); b.textContent = "■ Audio off"; b.classList.add("active"); }
      else if (V.ctx.state === "running") { await V.ctx.suspend(); b.textContent = "▶ Audio on"; b.classList.remove("active"); }
      else { await V.ctx.resume(); b.textContent = "■ Audio off"; b.classList.add("active"); }
      $("vco-status").textContent = V.ctx.state === "running" ? "audio running" : "audio suspended";
    } catch (e) { $("vco-status").textContent = "audio failed: " + e.message; }
  }

  function noteOn(n, vel) {
    if (!V.ready) return;
    if (V.ctx.state === "suspended") return;
    V.held = V.held.filter((h) => h.n !== n); V.held.push({ n, vel });
    V.node.port.postMessage({ type: "gate", on: true, vel: Math.max(0.1, (vel || 100) / 127), volts: (n - 36) / 12 });
    $("vco-note").textContent = "note " + n;
  }
  function noteOff(n) {
    if (!V.ready) return;
    V.held = V.held.filter((h) => h.n !== n);
    const last = V.held[V.held.length - 1];
    if (last) V.node.port.postMessage({ type: "gate", on: true, vel: Math.max(0.1, last.vel / 127), volts: (last.n - 36) / 12 });
    else V.node.port.postMessage({ type: "gate", on: false });
  }

  // Hard stop: release every note, silence the worklet, suspend the audio context.
  function panic(reason) {
    V.held = [];
    if (V.node) V.node.port.postMessage({ type: "kill" });
    if (V.ctx && V.ctx.state === "running") V.ctx.suspend().catch(() => {});
    const b = $("vco-power");
    if (b) { b.textContent = "▶ Audio on"; b.classList.remove("active"); }
    const s = $("vco-status"); if (s) s.textContent = reason || "audio off";
    const n = $("vco-note"); if (n) n.textContent = "";
  }

  // Called by app.js
  window.VCO = {
    panic,
    release() { V.held = []; if (V.node) V.node.port.postMessage({ type: "gate", on: false }); },
    // on-screen / computer keys: only sound locally when the device path isn't feeding us
    key(on, n, vel) {
      if (V.follow && S.connected) return; // the midi_out echo will drive it
      on ? noteOn(n, vel) : noteOff(n);
    },
    midiOut(device, hex) {
      if (!V.follow || device !== S.connected) return;
      const b = hex.split(" ").map((h) => parseInt(h, 16));
      if (b.length < 3) return;
      const st = b[0] & 0xF0;
      if (st === 0x90 && b[2] > 0) noteOn(b[1], b[2]);
      else if (st === 0x80 || (st === 0x90 && b[2] === 0)) noteOff(b[1]);
      else if (st === 0xB0 && (b[1] === 123 || b[1] === 120)) { V.held = []; noteOff(-1); }
    },
  };

  function scope() {
    const cv = $("vco-scope"), g = cv.getContext("2d"), buf = new Float32Array(V.analyser.fftSize);
    function frame() {
      requestAnimationFrame(frame);
      if (document.getElementById("tab-vco").classList.contains("active") === false) return;
      V.analyser.getFloatTimeDomainData(buf);
      let s = 0; for (let i = 1; i < buf.length / 2; i++) if (buf[i - 1] < 0 && buf[i] >= 0) { s = i; break; }
      g.clearRect(0, 0, cv.width, cv.height);
      g.strokeStyle = getComputedStyle(document.body).getPropertyValue("--accent") || "#f90";
      g.beginPath();
      for (let x = 0; x < cv.width; x++) {
        const v = buf[s + Math.floor(x * (buf.length / 2 / cv.width))] || 0;
        const y = cv.height / 2 - v * cv.height * 0.8;
        x ? g.lineTo(x, y) : g.moveTo(x, y);
      }
      g.stroke();
    }
    frame();
  }

  document.addEventListener("DOMContentLoaded", () => {
    $("vco-power").addEventListener("click", toggle);
    $("vco-mute").addEventListener("click", () => panic("muted — audio off"));
    // never leave sound running when the user leaves
    document.addEventListener("visibilitychange", () => { if (document.hidden) panic("audio off (page hidden)"); });
    window.addEventListener("pagehide", () => panic());
    window.addEventListener("beforeunload", () => panic());
    window.addEventListener("blur", () => { V.held = []; if (V.node) V.node.port.postMessage({ type: "gate", on: false }); });
    window.addEventListener("mouseup", () => { if (V.testDown) { V.testDown = false; noteOff(48); } });
    document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => {
      if (t.dataset.tab !== "vco") panic("audio off (left VCO tab)");
    }));
    for (const k of SLIDERS) $("vco-" + k).addEventListener("input", push);
    for (const k of CHECKS) $("vco-" + k).addEventListener("change", push);
    $("vco-follow").addEventListener("change", () => { V.follow = $("vco-follow").checked; });
    $("vco-test").addEventListener("mousedown", () => { V.testDown = true; noteOn(48, 100); });
    $("vco-test").addEventListener("mouseup", () => noteOff(48));
    $("vco-test").addEventListener("mouseleave", () => noteOff(48));
    push();
  });
})();
