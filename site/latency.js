// Latency test: glass to glass, with the FPV camera pointed at this screen.
//
// The page flashes a large square white and black, at random intervals, and watches the received picture: the time
// from drawing a flash to the received picture's middle crossing halfway between its dark and bright levels is the
// latency. That loop holds this screen's own lag once (the flash), then the camera, the VTX, the radio, the decoder
// and the page, so it comes out close to glass to glass: the time from something happening in front of the camera to
// it being on this screen.
//
// The flash is drawn on a desynchronized canvas, as the received picture is, so both reach the screen the same way.
// The first two flashes only learn the dark and bright levels; a flash with no crossing within its time is a miss.

const REGION = 0.3;          // the middle of the received picture that is watched: this share of its width and height
const MIN_SWING = 24;        // dark to bright, in luma steps (0-255), for the camera to be seeing the square
const PHASE_MS = [450, 800]; // how long each flash (white or black) stays: random in this range

export class LatencyTest {
  constructor({ preview, receiverPart }) {
    this.preview = preview;            // the canvas the received picture is painted on (shown small, for aiming)
    this.receiverPart = receiverPart;  // () => decode-to-screen ms (median), or null
    this.el = null;
  }

  get running() { return !!this.el; }

  start() {
    if (this.el) return;
    const el = (this.el = document.createElement('div'));
    el.id = 'lat';
    el.innerHTML = `
      <canvas class="lat-flash"></canvas>
      <div class="lat-panel">
        <div class="lat-title">Latency test</div>
        <div class="lat-help">Point the FPV camera at the square so it fills the middle of the picture. Keep the room dim
          and the camera steady.</div>
        <div class="lat-big"><span class="lat-med">–</span> ms</div>
        <div class="lat-stats"></div>
        <div class="lat-btns"><button class="lat-reset">Reset</button><button class="lat-stop">Stop (Esc)</button></div>
      </div>
      <canvas class="lat-preview"></canvas>`;
    document.body.appendChild(el);
    this.flashCanvas = el.querySelector('.lat-flash');
    this.fctx = this.flashCanvas.getContext('2d', { alpha: false, desynchronized: true });
    this.pv = el.querySelector('.lat-preview');
    this.pctx = this.pv.getContext('2d');
    el.querySelector('.lat-stop').onclick = () => this.stop();
    el.querySelector('.lat-reset').onclick = () => this.reset();
    this.onKey = (e) => {
      if (e.key === 'Escape') this.stop();
      e.stopPropagation();
    };
    document.addEventListener('keydown', this.onKey, true);
    el.requestFullscreen?.().catch(() => {});
    this.reset();
    this.white = false;
    this.draw();
    this.schedule();
    const loop = () => {
      if (!this.el) return;
      this.paintPreview();
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
    this.onResize = () => this.draw();
    window.addEventListener('resize', this.onResize);
  }

  stop() {
    if (!this.el) return;
    clearTimeout(this.timer);
    cancelAnimationFrame(this.raf);
    document.removeEventListener('keydown', this.onKey, true);
    window.removeEventListener('resize', this.onResize);
    if (document.fullscreenElement === this.el) document.exitFullscreen().catch(() => {});
    this.el.remove();
    this.el = null;
  }

  reset() {
    this.samples = [];
    this.missed = 0;
    this.lo = null;      // the middle's luma at the end of a black flash ...
    this.hi = null;      // ... and of a white one
    this.level = null;   // the middle's luma now
    this.pending = null; // {white, t}: the flash being waited for
    this.render();
  }

  // ---- the flashes
  schedule() {
    const ms = PHASE_MS[0] + Math.random() * (PHASE_MS[1] - PHASE_MS[0]);
    this.timer = setTimeout(() => this.toggle(), ms);
  }

  toggle() {
    if (!this.el) return;
    // the flash before: its level is learnt (where the picture has settled), or it was missed
    if (this.level != null) {
      if (this.white) this.hi = this.hi == null ? this.level : this.hi * 0.5 + this.level * 0.5;
      else this.lo = this.lo == null ? this.level : this.lo * 0.5 + this.level * 0.5;
    }
    if (this.pending && this.calibrated()) this.missed++;
    this.white = !this.white;
    this.draw();
    this.pending = { white: this.white, t: performance.now() };
    this.render();
    this.schedule();
  }

  draw() {
    const c = this.flashCanvas, r = c.getBoundingClientRect();
    const W = Math.round(r.width * devicePixelRatio), H = Math.round(r.height * devicePixelRatio);
    if (c.width !== W || c.height !== H) {
      c.width = W;
      c.height = H;
    }
    const g = this.fctx;
    g.fillStyle = '#000';
    g.fillRect(0, 0, W, H);
    const s = Math.min(W * 0.62, H * 0.8);
    g.fillStyle = this.white ? '#fff' : '#000';
    g.fillRect((W - s) / 2, (H - s) / 2, s, s);
    g.strokeStyle = '#444';
    g.lineWidth = Math.max(2, devicePixelRatio * 2);
    g.strokeRect((W - s) / 2, (H - s) / 2, s, s);
  }

  calibrated() { return this.lo != null && this.hi != null && this.hi - this.lo >= MIN_SWING; }

  // ---- the received picture: called with each part of it as it is painted (performance.now() is when)
  onPicture(rgba, w, h) {
    if (!this.el) return;
    const now = performance.now();
    const x0 = Math.round(w * (1 - REGION) / 2), x1 = Math.round(w * (1 + REGION) / 2);
    const y0 = Math.round(h * (1 - REGION) / 2), y1 = Math.round(h * (1 + REGION) / 2);
    let sum = 0, n = 0;
    for (let y = y0; y < y1; y += 2) {
      let o = (y * w + x0) * 4;
      for (let x = x0; x < x1; x += 4, o += 16) {
        sum += rgba[o] * 77 + rgba[o + 1] * 150 + rgba[o + 2] * 29;
        n++;
      }
    }
    this.level = n ? sum / n / 256 : null;
    const p = this.pending;
    if (!p || this.level == null || !this.calibrated()) return;
    const mid = (this.lo + this.hi) / 2;
    if (p.white ? this.level > mid : this.level < mid) {
      this.samples.push({ ms: now - p.t, white: p.white });
      if (this.samples.length > 200) this.samples.shift();
      this.pending = null;
      this.render();
    }
  }

  paintPreview() {
    const s = this.preview;
    if (!s.width) return;
    const W = 240, H = Math.round((W * s.height) / s.width);
    if (this.pv.width !== W || this.pv.height !== H) {
      this.pv.width = W;
      this.pv.height = H;
    }
    this.pctx.drawImage(s, 0, 0, W, H);
    // the watched middle
    const g = this.pctx;
    g.strokeStyle = this.calibrated() ? '#3c6' : '#fc3';
    g.lineWidth = 2;
    g.strokeRect(W * (1 - REGION) / 2, H * (1 - REGION) / 2, W * REGION, H * REGION);
  }

  render() {
    if (!this.el) return;
    const ms = this.samples.map((s) => s.ms).sort((a, b) => a - b);
    const med = (a) => (a.length ? a[a.length >> 1] : null);
    const f = (v) => (v == null ? '–' : Math.round(v));
    this.el.querySelector('.lat-med').textContent = f(med(ms));
    const up = med(this.samples.filter((s) => s.white).map((s) => s.ms).sort((a, b) => a - b));
    const down = med(this.samples.filter((s) => !s.white).map((s) => s.ms).sort((a, b) => a - b));
    const rx = this.receiverPart();
    let state;
    if (this.lo == null || this.hi == null) state = 'Learning the dark and bright levels…';
    else if (!this.calibrated()) state = 'The camera does not see the square change: point it at the square.';
    else state = `Measuring: ${ms.length} flashes`;
    this.el.querySelector('.lat-stats').innerHTML =
      `<div>${state}</div>` +
      (ms.length
        ? `<div>median <b>${f(med(ms))}</b> · min ${f(ms[0])} · max ${f(ms[ms.length - 1])} ms</div>` +
          `<div>to white ${f(up)} ms · to black ${f(down)} ms · last ${f(this.samples.at(-1).ms)} ms</div>`
        : '') +
      `<div>missed ${this.missed}${rx != null ? ` · of it, decoder to screen ~${Math.round(rx)} ms` : ''}</div>`;
  }
}
