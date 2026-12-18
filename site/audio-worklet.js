// The VTX's sound on the speakers: pieces of 48 kHz mono come in through the port and play out with about 60 ms in
// hand. It fills up to 50 ms before it starts, skips ahead when more than 150 ms piles up (the radio's clock running
// ahead of the sound card's), and starts filling again when it runs dry.
class FpvSound extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(48000 * 2);
    this.r = 0;
    this.w = 0;
    this.playing = false;
    this.port.onmessage = ({ data }) => {
      if (data === 'flush') {
        this.r = this.w = 0;
        this.playing = false;
        return;
      }
      const a = data;  // Float32Array
      const n = this.buf.length;
      for (let i = 0; i < a.length; i++) this.buf[(this.w + i) % n] = a[i];
      this.w += a.length;
      if (this.w - this.r > n) this.r = this.w - n;  // (overrun: the oldest is lost)
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    const frames = out[0].length;
    const have = this.w - this.r;
    const rate = sampleRate;  // (the context runs at 48 kHz)
    if (!this.playing) {
      if (have < 0.05 * rate) {
        for (const ch of out) ch.fill(0);
        return true;
      }
      this.playing = true;
    }
    if (have > 0.15 * rate) this.r = this.w - Math.round(0.06 * rate);
    const n = this.buf.length;
    const m = Math.min(frames, this.w - this.r);
    for (let i = 0; i < frames; i++) {
      const v = i < m ? this.buf[(this.r + i) % n] : 0;
      for (const ch of out) ch[i] = v;
    }
    this.r += m;
    if (m < frames) this.playing = false;
    return true;
  }
}
registerProcessor('fpv-sound', FpvSound);
