// FPV Receiver (web): the page. The radio and decoder run in worker.js (fpvreceiver.wasm: fpvDROID's receiver); this
// is the side panel (Receive, Spectrum, Settings), the picture, the spectrum graph, the sound, the DVR and the clips.
// The connection steps (WebUSB permission, the USB 3 switch) follow fpvDROID's web/site/app.js (GPL-2.0).
import { BUILD, SOURCE } from './build.js';
import { BANDS, channels, byName, nearest, SPECTRUM } from './channels.js';
import { Media } from './media.js';
import { LatencyTest } from './latency.js';

const $ = (id) => document.getElementById(id);
const DEBUG = new URLSearchParams(location.search).has('debug');
const ADAPTERS = [0x0115, 0x012d, 0x0138].map((productId) => ({ vendorId: 0x2357, productId })) // T4U v3, T3U, T3U Plus
  .concat({ vendorId: 0x0bda, productId: 0xb812 }); // RTL8812BU
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- settings, remembered on this machine ----
const store = {
  get(k, d) {
    try {
      const v = localStorage.getItem(`fpvrx.${k}`);
      return v == null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(`fpvrx.${k}`, JSON.stringify(v));
    } catch {}
  },
};
const S = {
  channel: store.get('channel', 'R4'), band: store.get('band', 'R'), marks: store.get('marks', 'R'),
  aspect: store.get('aspect', '4:3'), info: store.get('info', true),
  comb: store.get('comb', true), smooth: store.get('smooth', true), lowLat: store.get('lowLat', true),
  diversity: store.get('diversity', 1), gainAuto: store.get('gainAuto', true), gain: store.get('gain', 30),
  sndOn: store.get('sndOn', true), sndPlay: store.get('sndPlay', true), sndVol: store.get('sndVol', 0.8),
  sndSc: store.get('sndSc', 0), sndRec: store.get('sndRec', true),
  clipOn: store.get('clipOn', true), clipSecs: store.get('clipSecs', 30),
  autoRec: store.get('autoRec', false), quality: store.get('quality', 'standard'),
};
const save = (k) => store.set(k, S[k]);
let channel = byName(S.channel) ?? byName('R4');

// ---- the worker ----
const worker = new Worker('./worker.js', { type: 'module' });
let moduleReady = false;
const waiting = new Map(); // command name -> resolve(reply)
function cmd(text) {
  const op = text.split(' ')[0];
  log(`> ${text}`);
  return new Promise((resolve) => {
    waiting.set(op, resolve);
    worker.postMessage({ t: 'cmd', text });
  });
}
worker.onmessage = ({ data: m }) => {
  if (m.t === 'frame') onFrame(m);
  else if (m.t === 'audio') onAudio(m);
  else if (m.t === 'ev') {
    const e = JSON.parse(m.json);
    if (e.ev === 'status') onStatus(e);
    else if (e.ev === 'reply') {
      log(`< ${e.cmd}: ${e.text}`);
      waiting.get(e.cmd)?.(e);
      waiting.delete(e.cmd);
    }
  } else if (m.t === 'log') log(m.text);
  else if (m.t === 'ready') moduleReady = true;
  else if (m.t === 'fatal') linkFailed(`The receiver could not start in this browser (${m.msg}).`);
};
async function untilReady() {
  for (let i = 0; i < 300 && !moduleReady; i++) await sleep(100);
  if (!moduleReady) throw new Error('the receiver did not start');
}

// ---- state ----
let link = 'closed'; // closed | opening | open
let switching = false;
let last = null;     // the latest status (st)
let tab = 'receive';
let hasPicture = false;
let lastFrameAt = 0;
let lostSince = null;

// ---- media: DVR and clips ----
let dvr = { recording: false };
const media = new Media({ onStatus: (s) => { dvr = s; renderDvr(); renderInfo(); }, onToast: toast });
media.clipsEnabled = S.clipOn;
media.clipSeconds = S.clipSecs;
media.quality = S.quality;
media.withAudio = S.sndOn && S.sndRec;
media.aspect = aspectRatio();

// ---- sound ----
let actx = null, soundNode = null, soundGain = null;
async function startSound() {
  if (actx) return;
  try {
    actx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    await actx.audioWorklet.addModule('audio-worklet.js');
    soundNode = new AudioWorkletNode(actx, 'fpv-sound', { outputChannelCount: [2] });
    soundGain = actx.createGain();
    soundGain.gain.value = S.sndVol;
    soundNode.connect(soundGain).connect(actx.destination);
  } catch (e) {
    log(`sound: ${e.message}`);
    actx = null;
  }
}
function onAudio(m) {
  const f32 = new Float32Array(m.buf);
  media.audio(f32, m.ts);
  if (soundNode && S.sndOn && S.sndPlay && actx?.state === 'running') soundNode.port.postMessage(f32, [f32.buffer]);
}
function applySound() {
  if (soundGain) soundGain.gain.value = S.sndVol;
  media.withAudio = S.sndOn && S.sndRec;
  if (link === 'open') cmd(`audio ${S.sndOn ? 1 : 0} ${S.sndSc} 25`);
}

// ---- the picture ----
const stage = $('stage');
const canvas = $('video');
const vctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
// The picture comes in strips (low latency) or whole: each message is the lines y0..y1 that changed. They are painted
// as they come (the canvas is desynchronized: no wait for the next display refresh), and a whole picture (fin) goes
// to the DVR and the clips.
let pic = null, picImage = null, latencies = [];
function onFrame(m) {
  try {
    if (!pic || canvas.width !== m.w || canvas.height !== m.h) {
      canvas.width = m.w;
      canvas.height = m.h;
      pic = new Uint8ClampedArray(m.w * m.h * 4);
      picImage = new ImageData(pic, m.w, m.h);
      layout();
    }
    pic.set(new Uint8Array(m.buf), m.y0 * m.w * 4);
    vctx.putImageData(picImage, 0, 0, 0, m.y0, m.w, m.y1 - m.y0);
  } finally {
    worker.postMessage({ t: 'ack' });
  }
  latencies.push(Date.now() - m.ts);
  if (latencies.length > 240) latencies.shift();
  lastFrameAt = performance.now();
  latTest?.onPicture(pic, m.w, m.h);
  if (m.fin) media.frame(pic, m.w, m.h, m.ts);
  if (!hasPicture) {
    hasPicture = true;
    renderIdle();
    renderInfo();
  }
}
let latTest = null;
function startLatencyTest() {
  latTest ??= new LatencyTest({ preview: canvas, receiverPart: paintLatency });
  latTest.start();
}
function paintLatency() {
  if (!latencies.length) return null;
  const a = latencies.slice().sort((x, y) => x - y);
  return a[a.length >> 1];
}
setInterval(() => {
  if (hasPicture && performance.now() - lastFrameAt > 700) {
    hasPicture = false;
    renderIdle();
    renderInfo();
  }
}, 100);
function aspectRatio() {
  return S.aspect === '16:9' ? 16 / 9 : 4 / 3;
}
function layout() {
  const W = stage.clientWidth, H = stage.clientHeight;
  let w, h;
  if (S.aspect === 'stretch') {
    w = W;
    h = H;
  } else {
    const r = aspectRatio();
    w = W;
    h = W / r;
    if (h > H) {
      h = H;
      w = H * r;
    }
  }
  Object.assign(canvas.style, { width: `${w}px`, height: `${h}px`, left: `${(W - w) / 2}px`, top: `${(H - h) / 2}px` });
  if (tab === 'spectrum') drawSpectrum();
}
new ResizeObserver(layout).observe(stage);
function renderIdle() {
  const show = !hasPicture && tab !== 'spectrum';
  $('idle').hidden = !show;
  canvas.style.visibility = hasPicture ? 'visible' : 'hidden';
  if (!show) return;
  const mode = last?.mode;
  $('idle-ch').textContent = link === 'open' ? channel.name : 'NO SIGNAL';
  $('idle-note').textContent = link === 'closed' ? 'Connect the adapter'
    : link === 'opening' ? 'Starting the adapter…'
    : mode === 'scan' ? 'Scanning…' : `${channel.mhz} MHz · no picture`;
}

// ---- the info bar ----
function renderInfo() {
  const bar = $('infobar');
  if (!S.info || tab === 'spectrum') {
    bar.innerHTML = '';
    return;
  }
  const chips = [`<span class="chip blue">${channel.name}  ${channel.mhz} MHz</span>`];
  const v = last?.video;
  if (hasPicture && v) {
    if (v.std) chips.push(`<span class="chip">${v.std}</span>`);
    if (v.fps) chips.push(`<span class="chip">${Math.round(v.fps)} fps</span>`);
    if (last.snr_db != null) {
      const c = last.snr_db > 20 ? 'green' : last.snr_db > 10 ? 'orange' : 'red';
      chips.push(`<span class="chip ${c}">${signalBars(last.snr_db)} SNR ${Math.round(last.snr_db)} dB</span>`);
    }
    const ant = antennaText(last.antennas);
    if (ant) chips.push(`<span class="chip">${ant}</span>`);
    if (audioStatus?.active) chips.push(`<span class="chip">🔊 ${audioStatus.subcarrier_mhz.toFixed(1)} MHz</span>`);
  } else if (link === 'open') {
    chips.push(`<span class="chip orange">${last?.mode === 'scan' ? 'scanning' : 'no picture'}</span>`);
  }
  chips.push('<span class="chip spacer"></span>');
  if (dvr.recording && dvr.started) {
    const t = Math.max(0, Math.floor((Date.now() - dvr.started) / 1000));
    const mm = String(Math.floor(t / 60)).padStart(2, '0'), ss = String(t % 60).padStart(2, '0');
    chips.push(`<span class="chip red">● REC ${mm}:${ss}${dvr.auto ? '  auto' : ''}</span>`);
  }
  bar.innerHTML = chips.join('');
}
setInterval(() => dvr.recording && renderInfo(), 1000);

// The signal as bars (like a phone's): 1 under 10 dB (a picture full of noise), 2 to 15 dB, 3 to 20 dB, 4 from 20 dB.
function signalBars(snr) {
  const n = snr >= 20 ? 4 : snr >= 15 ? 3 : snr >= 10 ? 2 : 1;
  let r = '';
  for (let i = 0; i < 4; i++) {
    const h = 3 + i * 3;
    r += `<rect x="${i * 4}" y="${12 - h}" width="3" height="${h}" rx="0.5" fill="currentColor" opacity="${i < n ? 1 : 0.3}"/>`;
  }
  return `<svg class="bars" viewBox="0 0 15 12" width="15" height="12">${r}</svg>`;
}

// Each antenna's signal (its own signal-to-noise) and how much of the picture it gives: with Combine its part of the
// combined signal, with Best the time on it (and the one in use now); with A only, A. (Analog: the radio's
// "antennas".)
function antennaText(a) {
  if (!a) return '';
  const db = (v) => (v == null || v <= -90 ? '–' : `${Math.round(v)} dB`);
  const b = Math.min(1, Math.max(0, a.b_share ?? 0));
  const pa = Math.round(100 * (1 - b)), pb = 100 - pa;
  if (a.diversity === 'combine') return `A ${db(a.snr_a)} ${pa}%&nbsp;&nbsp; B ${db(a.snr_b)} ${pb}%`;
  if (a.diversity === 'best')
    return `A ${db(a.snr_a)} ${pa}%&nbsp;&nbsp; B ${db(a.snr_b)} ${pb}%&nbsp;&nbsp; on ${a.active === 1 ? 'B' : 'A'}`;
  return `A ${db(a.snr_a)}`;
}

// ---- toast ----
let toastTimer;
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3000);
}

// ---- tabs ----
for (const b of document.querySelectorAll('.tabs button')) b.onclick = () => setTab(b.dataset.tab);
function setTab(t) {
  const was = tab;
  tab = t;
  for (const b of document.querySelectorAll('.tabs button')) b.classList.toggle('on', b.dataset.tab === t);
  for (const p of ['receive', 'spectrum', 'settings']) $(`pane-${p}`).hidden = p !== t;
  $('spectrum').hidden = t !== 'spectrum';
  if (link === 'open') {
    if (t === 'spectrum' && was !== 'spectrum') {
      S.marks = channel.band;
      renderSpectrumPane();
      cmd(`sweep ${SPECTRUM.lo} ${SPECTRUM.hi}`);
    } else if (was === 'spectrum' && t !== 'spectrum') {
      spectrum = null;
      watch();
    }
  }
  renderIdle();
  renderInfo();
  layout();
}

// ---- Receive: bands and channels ----
function segButtons(el, items, current, pick) {
  el.innerHTML = items.map((b) => `<button data-v="${b.letter}" title="${b.name}" class="${b.letter === current ? 'on' : ''}">${b.letter}</button>`).join('');
  el.onclick = (e) => {
    const v = e.target.closest('button')?.dataset.v;
    if (v) pick(v);
  };
}
function gridButtons(el, list, selected, lit, pick) {
  el.innerHTML = list.map((c) => {
    const isLit = lit.some((m) => Math.abs(m - c.mhz) <= 4);
    return `<button data-n="${c.name}" class="${c.name === selected ? 'on' : ''} ${isLit ? 'lit' : ''}"><b>${c.name}</b><span>${c.mhz}</span></button>`;
  }).join('');
  el.onclick = (e) => {
    const n = e.target.closest('button')?.dataset.n;
    if (n) pick(byName(n));
  };
}
function renderReceive() {
  segButtons($('bands'), BANDS, S.band, (v) => {
    S.band = v;
    save('band');
    renderReceive();
  });
  $('band-name').textContent = BANDS.find((b) => b.letter === S.band).name;
  const found = (last?.pilots ?? []).map((p) => p.mhz);
  gridButtons($('grid'), channels(S.band), channel.name, found, tune);
}
function tune(c) {
  channel = c;
  S.channel = c.name;
  save('channel');
  S.band = c.band;
  save('band');
  if (tab === 'spectrum') setTab('receive');
  else watch();
  renderReceive();
  renderIdle();
  renderInfo();
}
function watch(mhz = channel.mhz) {
  if (link === 'open') cmd(`watch ${mhz}`);
}
function step(by) {
  const list = channels(S.band);
  const i = list.findIndex((c) => c.name === channel.name);
  tune(list[(i + by + list.length) % list.length]);
}

// ---- Receive: scan ----
$('scan').onclick = () => scan();
$('t-scan').onclick = () => scan();
function scan() {
  if (link !== 'open') return;
  if (tab !== 'receive') setTab('receive');
  cmd(`scan ${channel.mhz}`);
}
function renderPilots() {
  const s = last;
  const list = $('pilots');
  const rows = (s?.pilots ?? []).map((p) => {
    const on = s.mode === 'watch' && Math.abs(p.mhz * 1e6 - s.watch_hz) < 2e6;
    const name = p.name || nearest(p.mhz)?.name || '?';
    return `<div class="item${on ? ' on' : ''}" data-mhz="${p.mhz}"><b>${name}</b><span class="grow">${p.mhz.toFixed(1)} MHz <span class="dim">· ${p.std || 'analog'}</span></span><span>${Math.round(p.snr)} dB</span></div>`;
  }).join('');
  if (list.dataset.html !== rows) {
    list.innerHTML = rows;
    list.dataset.html = rows;
  }
}
$('pilots').onclick = (e) => {
  const row = e.target.closest('.item');
  if (!row) return;
  const mhz = +row.dataset.mhz;
  const c = nearest(mhz, channel.band);
  if (c) {
    channel = c;
    S.channel = c.name;
    save('channel');
  }
  watch(mhz);
};

// ---- Spectrum ----
let spectrum = null;
const scv = $('spectrum');
function renderSpectrumPane() {
  segButtons($('sp-bands'), BANDS, S.marks, (v) => {
    S.marks = v;
    save('marks');
    renderSpectrumPane();
    drawSpectrum();
  });
  $('sp-band-name').textContent = `${BANDS.find((b) => b.letter === S.marks).name}: its channels are marked on the graph`;
  const lit = (spectrum?.carriers ?? []).map((c) => c.mhz);
  gridButtons($('sp-grid'), channels(S.marks), null, lit, tune);
  const kinds = { hdzero: 'HDZero', hdzero_narrow: 'HDZero', dji: 'DJI', wifi: 'Wi-Fi', digital: 'digital' };
  const cs = [...(spectrum?.carriers ?? [])].sort((a, b) => (b.snr ?? 0) - (a.snr ?? 0));
  $('sp-carriers').innerHTML = cs.length ? cs.map((c) => {
    const ch = nearest(c.mhz, S.marks);
    return `<div class="item" data-n="${ch?.name ?? ''}"><b>${ch?.name ?? '–'}</b><span class="grow">${c.mhz.toFixed(1)} MHz ${c.kind ? `<span class="dim">${kinds[c.kind] ?? c.kind}</span>` : ''}</span><span>${Math.round(c.snr ?? 0)} dB</span></div>`;
  }).join('') : `<p class="dim small">${spectrum?.sweeps ? 'Nothing found' : 'Sweeping…'}</p>`;
  const sig = spectrum?.signals ?? [];
  $('sp-signals').innerHTML = sig.length ? sig.map((s) => `<div class="item"><b style="width:auto">${s.label}</b><span class="grow">${Math.round(s.lo_mhz)}–${Math.round(s.hi_mhz)} MHz</span>${s.kind === 'wifi' ? `<span class="dim">${s.active ? 'in use' : 'idle'}</span>` : ''}</div>`).join('')
    : '<p class="dim small">Nothing recognised (DJI, HDZero, Wi-Fi networks show here)</p>';
}
$('sp-carriers').onclick = (e) => {
  const n = e.target.closest('.item')?.dataset.n;
  if (n) tune(byName(n));
};
function drawSpectrum() {
  if (tab !== 'spectrum') return;
  const dpr = window.devicePixelRatio || 1;
  const W = scv.clientWidth, H = scv.clientHeight;
  if (scv.width !== Math.round(W * dpr) || scv.height !== Math.round(H * dpr)) {
    scv.width = Math.round(W * dpr);
    scv.height = Math.round(H * dpr);
  }
  const g = scv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const left = 40, top = 44, plotW = W - left - 16, plotH = H - top - 56, TOP_DB = 40;
  const x = (mhz) => left + ((mhz - SPECTRUM.lo) / (SPECTRUM.hi - SPECTRUM.lo)) * plotW;
  const y = (db) => top + plotH - (Math.max(0, Math.min(TOP_DB, db)) / TOP_DB) * plotH;
  g.font = '12px -apple-system, Segoe UI, sans-serif';
  g.fillStyle = '#e8ebf1';
  g.fillText(`Spectrum ${SPECTRUM.lo}–${SPECTRUM.hi} MHz`, left, 22);
  g.fillStyle = '#8a93a6';
  const at = spectrum?.at_mhz ? `at ${Math.round(spectrum.at_mhz)} MHz · ` : '';
  g.textAlign = 'right';
  g.fillText(link === 'open' ? `${at}passes ${spectrum?.sweeps ?? 0}` : 'Connect the adapter to see the band', W - 16, 22);
  g.textAlign = 'left';
  // dB grid
  for (let db = 0; db <= TOP_DB; db += 10) {
    g.strokeStyle = 'rgba(138,147,166,.22)';
    g.beginPath();
    g.moveTo(left, y(db));
    g.lineTo(left + plotW, y(db));
    g.stroke();
    g.fillStyle = '#8a93a6';
    g.textAlign = 'right';
    g.fillText(String(db), left - 6, y(db) + 4);
  }
  g.textAlign = 'center';
  // where Lowband ends and the 5.8 GHz bands begin
  g.strokeStyle = 'rgba(138,147,166,.5)';
  g.setLineDash([4, 4]);
  g.beginPath();
  g.moveTo(x(5633), top);
  g.lineTo(x(5633), top + plotH);
  g.stroke();
  g.setLineDash([]);
  g.fillStyle = '#8a93a6';
  g.fillText('Lowband', x(5633) - 40, top + 12);
  g.fillText('5.8 GHz', x(5633) + 36, top + 12);
  // recognised signals
  for (const s of spectrum?.signals ?? []) {
    const c = s.kind === 'wifi' ? '175,82,222' : '255,159,10';
    g.fillStyle = `rgba(${c},.18)`;
    g.fillRect(x(s.lo_mhz), top, Math.max(1, x(s.hi_mhz) - x(s.lo_mhz)), plotH);
    g.fillStyle = `rgb(${c})`;
    g.fillText(s.label, (x(s.lo_mhz) + x(s.hi_mhz)) / 2, top + 28);
  }
  // the band picture
  if (spectrum?.db) {
    const grad = g.createLinearGradient(0, top, 0, top + plotH);
    grad.addColorStop(0, 'rgba(53,196,106,1)');
    grad.addColorStop(1, 'rgba(53,196,106,.25)');
    g.fillStyle = grad;
    let open = false, lastX = 0;
    g.beginPath();
    spectrum.db.forEach((db, i) => {
      const mhz = spectrum.first_mhz + i * spectrum.bin_mhz;
      if (db == null || mhz < SPECTRUM.lo || mhz > SPECTRUM.hi) {
        if (open) {
          g.lineTo(lastX, top + plotH);
          g.closePath();
          open = false;
        }
        return;
      }
      if (!open) {
        g.moveTo(x(mhz), top + plotH);
        open = true;
      }
      g.lineTo(x(mhz), y(db));
      lastX = x(mhz);
    });
    if (open) {
      g.lineTo(lastX, top + plotH);
      g.closePath();
    }
    g.fill();
    if (spectrum.at_mhz) {
      const w = spectrum.at_width_mhz || 33;
      g.fillStyle = 'rgba(255,214,10,.75)';
      g.fillRect(x(spectrum.at_mhz - w / 2), top + plotH - 3, x(spectrum.at_mhz + w / 2) - x(spectrum.at_mhz - w / 2), 3);
    }
  }
  // the marked band's channels
  const found = (spectrum?.carriers ?? []).map((c) => c.mhz);
  for (const c of channels(S.marks)) {
    const lit = found.some((m) => Math.abs(m - c.mhz) <= 4);
    g.strokeStyle = g.fillStyle = lit ? '#35c46a' : '#8a93a6';
    g.lineWidth = 1.5;
    g.beginPath();
    g.moveTo(x(c.mhz), top + plotH);
    g.lineTo(x(c.mhz), top + plotH + 6);
    g.stroke();
    g.font = `${lit ? 'bold ' : ''}12px -apple-system, Segoe UI, sans-serif`;
    g.fillText(c.name, x(c.mhz), top + plotH + 20);
  }
  g.lineWidth = 1;
  g.font = '11px ui-monospace, Menlo, monospace';
  g.fillStyle = 'rgba(138,147,166,.85)';
  for (let f = Math.ceil(SPECTRUM.lo / 50) * 50; f <= SPECTRUM.hi; f += 50) g.fillText(String(f), x(f), top + plotH + 40);
  scv.onclick = (e) => {
    const r = scv.getBoundingClientRect();
    const mhz = SPECTRUM.lo + ((e.clientX - r.left - left) / plotW) * (SPECTRUM.hi - SPECTRUM.lo);
    const c = channels(S.marks).reduce((a, b) => (Math.abs(b.mhz - mhz) < Math.abs(a.mhz - mhz) ? b : a));
    if (Math.abs(c.mhz - mhz) < 12) tune(c);
  };
}

// ---- status (2 Hz) ----
let audioStatus = null, prevMode = null;
function onStatus(e) {
  const s = e.st;
  last = { ...s, t: e.t, sent: e.sent, skipped: e.skipped };
  audioStatus = e.audio ?? null;
  if (e.spectrum) {
    spectrum = e.spectrum;
    drawSpectrum();
    renderSpectrumPane();
  }
  renderDebug(e);
  if (link !== 'open') return;
  if (s.rx_state === 'lost' || s.rx_state === 'error') {
    closeLink();
    return linkFailed(s.rx_state === 'lost' ? 'The adapter was unplugged. Plug it back in and click Connect.'
      : `The adapter stopped: ${s.rx_error}. Click Connect to start again.`);
  }
  // scan progress, and the channel a scan ends on
  const sp = $('scan-progress');
  if (s.mode === 'scan') {
    sp.hidden = false;
    sp.firstElementChild.style.width = `${Math.round(100 * (s.scan_steps ? s.scan_step / s.scan_steps : 0))}%`;
  } else sp.hidden = true;
  if (prevMode === 'scan' && s.mode !== 'scan') {
    $('pilots-note').textContent = s.pilots.length ? `Found ${s.pilots.length}. Click one to watch it.`
      : 'No analog video found. Check that the VTX is on, then scan again.';
  }
  if (s.mode === 'watch' && s.watch_hz > 0 && tab !== 'spectrum') {
    const mhz = s.watch_hz / 1e6;
    if (Math.abs(mhz - channel.mhz) > 4) {
      const c = nearest(mhz, channel.band);
      if (c) {
        channel = c;
        S.channel = c.name;
        S.band = c.band;
        save('channel');
        save('band');
        renderReceive();
      }
    }
  }
  prevMode = s.mode;
  renderPilots();
  renderSignal();
  renderSoundNote();
  renderIdle();
  renderInfo();
  autoRecordStep();
}
function renderSignal() {
  const s = last;
  $('signal-group').hidden = link !== 'open' || !s;
  if (!s) return;
  const v = s.video || {};
  const rows = [['Mode', s.mode]];
  if (s.watch_hz > 0) rows.push(['Tuned', `${(s.watch_hz / 1e6).toFixed(1)} MHz`]);
  rows.push(['Picture', v.locked ? `${v.std} ${v.colour ? 'colour' : 'grey'}` : 'none']);
  if (v.fps) rows.push(['Frames', `${v.fps.toFixed(1)} /s`]);
  if (v.lock != null) rows.push(['Line lock', `${Math.round(v.lock * 100)} %`]);
  if (s.snr_db != null) rows.push(['SNR', `${s.snr_db.toFixed(1)} dB`]);
  rows.push(['Gain', `${Math.round(s.gain_db)} dB${s.gain_auto ? ' (auto)' : ''}`]);
  rows.push(['Lost blocks', `${s.stream_dropped} stream, ${s.decode_dropped} decode`]);
  $('signal').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
}
function renderSoundNote() {
  const a = audioStatus;
  $('snd-note').textContent = !S.sndOn ? 'Off.'
    : link !== 'open' ? 'Sound comes with an analog channel whose VTX has a microphone.'
    : !a ? '' : a.active ? `Sound on the ${a.subcarrier_mhz.toFixed(1)} MHz subcarrier (${Math.round(a.snr_db)} dB over the noise).`
    : a.auto ? 'No sound subcarrier found: the VTX has no microphone, or the signal is too weak.'
    : `No sound on ${a.subcarrier_mhz.toFixed(1)} MHz (try Auto).`;
}

// ---- DVR ----
function recName(prefix) {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `${prefix} ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())} ${channel.name}`;
}
async function toggleRecording() {
  if (dvr.recording) return media.stopRecording();
  if (link !== 'open') return toast('Connect the receiver first');
  await media.startRecording(recName('FPV'), false);
}
function autoRecordStep() {
  const locked = last?.mode === 'watch' && last?.video?.locked;
  if (locked) {
    lostSince = null;
    if (S.autoRec && !dvr.recording && hasPicture) media.startRecording(recName('FPV'), true);
  } else if (dvr.recording && dvr.auto) {
    lostSince ??= Date.now();
    if (Date.now() - lostSince >= 3000) {
      lostSince = null;
      media.stopRecording();
    }
  }
}
function renderDvr() {
  const rec = $('t-rec');
  rec.textContent = dvr.recording ? '■ Stop' : '● Record';
  rec.classList.toggle('rec', dvr.recording);
  $('rec-now').textContent = dvr.recording ? 'Stop recording' : 'Record now';
  $('folder-text').textContent = dvr.folder
    ? (dvr.folderState === 'granted' ? `Files go to the folder “${dvr.folder}”.` : `Folder “${dvr.folder}”: allow it again for this visit.`)
    : 'Files go to your downloads.';
  $('folder-allow').hidden = dvr.folderState !== 'prompt';
}
$('t-rec').onclick = toggleRecording;
$('rec-now').onclick = toggleRecording;
$('folder-choose').onclick = async () => {
  try {
    await media.chooseFolder();
  } catch (e) {
    if (e.name !== 'AbortError') toast(e.message);
  }
};
$('folder-allow').onclick = () => media.allowFolder();

// ---- clips ----
async function saveClip() {
  if (link !== 'open') return toast('Connect the receiver first');
  if (!S.clipOn) return toast('Clips are off (Settings: Clips)');
  toast(await media.saveClip(recName('FPV Clip')));
}
$('t-clip').onclick = saveClip;

// ---- Settings ----
function bindCheck(id, key, after) {
  const el = $(id);
  el.checked = !!S[key];
  el.onchange = () => {
    S[key] = el.checked;
    save(key);
    after?.();
  };
}
function bindSeg(id, key, after) {
  const el = $(id);
  const paint = () => { for (const b of el.querySelectorAll('button')) b.classList.toggle('on', b.dataset.v === S[key]); };
  paint();
  el.onclick = (e) => {
    const v = e.target.closest('button')?.dataset.v;
    if (!v) return;
    S[key] = v;
    save(key);
    paint();
    after?.();
  };
}
bindCheck('clip-on', 'clipOn', () => { media.clipsEnabled = S.clipOn; if (!S.clipOn) media.reset(); });
function setClipSecs(v) {
  const s = Math.max(1, Math.min(300, Math.round(+v || 30)));
  S.clipSecs = s;
  save('clipSecs');
  media.clipSeconds = s;
  $('clip-range').value = s;
  $('clip-secs').value = s;
  $('t-clip').title = `Save the last ${s} s (Space)`;
}
$('clip-range').oninput = (e) => setClipSecs(e.target.value);
$('clip-secs').onchange = (e) => setClipSecs(e.target.value);
setClipSecs(S.clipSecs);
bindCheck('auto-rec', 'autoRec');
bindSeg('quality', 'quality', () => (media.quality = S.quality));
bindCheck('snd-on', 'sndOn', applySound);
bindCheck('snd-play', 'sndPlay', applySound);
bindCheck('snd-rec', 'sndRec', applySound);
$('snd-vol').value = S.sndVol;
$('snd-vol').oninput = (e) => {
  S.sndVol = +e.target.value;
  save('sndVol');
  applySound();
};
$('snd-sc').value = String(S.sndSc);
$('snd-sc').onchange = (e) => {
  S.sndSc = +e.target.value;
  save('sndSc');
  applySound();
};
bindSeg('aspect', 'aspect', () => {
  media.aspect = aspectRatio();
  layout();
});
bindCheck('info-on', 'info', renderInfo);
const pictureCmd = () => `picture ${S.comb ? 1 : 0} ${S.smooth ? 1 : 0} ${S.lowLat ? 1 : 0}`;
const applyPicture = () => link === 'open' && cmd(pictureCmd());
bindCheck('comb', 'comb', applyPicture);
bindCheck('smooth', 'smooth', applyPicture);
bindCheck('lowlat', 'lowLat', applyPicture);
$('diversity').value = String(S.diversity);
$('diversity').onchange = (e) => {
  S.diversity = +e.target.value;
  save('diversity');
  if (link === 'open') cmd(`diversity ${S.diversity}`);
};
async function applyGain() {
  $('gain-row').hidden = S.gainAuto;
  $('gain').value = S.gain;
  $('gain-text').textContent = `${S.gain} dB`;
  if (link !== 'open') return;
  const r = await cmd(`gain ${S.gainAuto ? -1 : S.gain}`);
  if (r.text === 'rewatch' && last?.mode === 'watch') watch();
}
bindCheck('gain-auto', 'gainAuto', applyGain);
$('gain').oninput = (e) => {
  S.gain = +e.target.value;
  save('gain');
  $('gain-text').textContent = `${S.gain} dB`;
};
$('gain').onchange = applyGain;
applyGain();
$('build').textContent = BUILD;
$('source-link').href = SOURCE;

// ---- connecting ----
function setLink(state, text) {
  link = state;
  if (state === 'closed' && updateReady) applyUpdate();
  $('link-text').textContent = text;
  $('connect').hidden = state === 'open';
  $('connect').disabled = state === 'opening';
  $('disconnect').hidden = state !== 'open';
  $('link-progress').hidden = state !== 'opening';
  for (const id of ['scan', 't-scan', 't-clip', 't-rec']) $(id).disabled = state !== 'open' && !(id === 't-rec' && dvr.recording);
  renderIdle();
  renderInfo();
}
function progress(frac) {
  $('link-progress').firstElementChild.style.width = `${Math.round(frac * 100)}%`;
}
function linkFailed(text) {
  setLink('closed', text);
  $('link-detail').textContent = '';
}
async function pairedAdapters() {
  const ds = navigator.usb ? await navigator.usb.getDevices() : [];
  return ds.filter((d) => ADAPTERS.some((a) => a.vendorId === d.vendorId && a.productId === d.productId));
}
function waitForAdapter(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(() => done(false), ms);
    const on = (e) => ADAPTERS.some((a) => a.productId === e.device.productId) && done(true);
    function done(v) {
      clearTimeout(t);
      navigator.usb.removeEventListener('connect', on);
      resolve(v);
    }
    navigator.usb.addEventListener('connect', on);
  });
}
async function connect(fromClick) {
  if (link !== 'closed') return;
  if (fromClick) startSound();  // (a click is what lets a page start sound)
  try {
    if (!(await pairedAdapters()).length) {
      if (!fromClick) return;
      try {
        await navigator.usb.requestDevice({ filters: ADAPTERS });
      } catch (e) {
        if (e.name === 'NotFoundError') return linkFailed('No adapter chosen. Plug in the adapter and click Connect.');
        throw e;
      }
    }
    setLink('opening', 'Starting the receiver…');
    progress(0.1);
    await untilReady();
    switching = true;
    const sw = await cmd('usb3');
    if (sw.text.startsWith('Requested')) {
      setLink('opening', 'Switching the adapter to USB 3…');
      progress(0.3);
      const back = await waitForAdapter(8000);
      if (!back || !(await pairedAdapters()).length) {
        switching = false;
        return linkFailed('The adapter restarted in USB 3 mode. Click Connect and choose it again.');
      }
      await sleep(300);
    }
    switching = false;
    setLink('opening', 'Starting the radio (about 3 s)…');
    progress(0.5);
    const op = await cmd('open');
    if (!op.ok) {
      const access = /access|claim|busy|LIBUSB_ERROR|permission|denied/i.test(op.text);
      return linkFailed(access
        ? 'Could not open the adapter. Close other programs or tabs using it. On Windows, set up the driver first (Settings).'
        : `Could not start the adapter: ${op.text}`);
    }
    if (op.text === 'USB 2') {
      await cmd('close');
      return linkFailed('The adapter is running at USB 2, which is too slow. Plug it straight into a USB 3 port (5 Gbps) and replug it.');
    }
    setLink('open', 'Connected.');
    $('link-detail').textContent = op.text;
    await cmd(pictureCmd());
    await cmd(`diversity ${S.diversity}`);
    await cmd(`gain ${S.gainAuto ? -1 : S.gain}`);
    await cmd(`audio ${S.sndOn ? 1 : 0} ${S.sndSc} 25`);
    if (tab === 'spectrum') cmd(`sweep ${SPECTRUM.lo} ${SPECTRUM.hi}`);
    else watch();
  } catch (e) {
    switching = false;
    linkFailed(`Could not connect: ${e.message ?? e}`);
  }
}
function closeLink() {
  if (dvr.recording) media.stopRecording();
  cmd('close');
  hasPicture = false;
  soundNode?.port.postMessage('flush');
}
$('connect').onclick = () => connect(true);
$('disconnect').onclick = () => {
  closeLink();
  setLink('closed', 'Disconnected.');
};
navigator.usb?.addEventListener('disconnect', (e) => {
  if (switching || link === 'closed' || !ADAPTERS.some((a) => a.productId === e.device.productId)) return;
  closeLink();
  linkFailed('The adapter was unplugged. Plug it back in and click Connect.');
});

// ---- keys, full screen, the side panel ----
const toggleFullscreen = () => (document.fullscreenElement ? document.exitFullscreen() : stage.requestFullscreen());
$('t-fs').onclick = toggleFullscreen;
$('t-lat').onclick = startLatencyTest;
$('lat-start').onclick = startLatencyTest;
stage.addEventListener('dblclick', (e) => e.target === canvas && toggleFullscreen());
$('t-side').onclick = () => {
  $('app').classList.toggle('noside');
  layout();
};
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest?.('input, textarea, select')) return;
  if (e.code === 'Space') {
    e.preventDefault();
    if (!e.repeat) saveClip();
  } else if (e.key === 'f' || e.key === 'F') toggleFullscreen();
  else if (e.key === 'r' || e.key === 'R') toggleRecording();
  else if (e.key === 'l' || e.key === 'L') startLatencyTest();
  else if (e.key === 'ArrowRight' && link === 'open') step(1);
  else if (e.key === 'ArrowLeft' && link === 'open') step(-1);
});
document.addEventListener('keyup', (e) => {
  if (e.code === 'Space' && !e.target.closest?.('input, textarea, select')) e.preventDefault();
});
// Space is the clip key: a clicked button or box must not keep the focus (Space would press it again)
document.addEventListener('click', (e) => {
  const el = e.target.closest?.('button, input[type=checkbox]');
  if (el) setTimeout(() => el.blur(), 0);
});
// the first click anywhere lets the page start sound (browsers allow it only after one)
document.addEventListener('pointerdown', () => startSound(), { once: true });
let idleTimer;
stage.addEventListener('pointermove', () => {
  stage.classList.remove('idle-ui');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => stage.classList.add('idle-ui'), 2500);
});
window.addEventListener('beforeunload', (e) => {
  if (dvr.recording) {
    e.preventDefault();
    e.returnValue = '';
  }
});

// ---- ?debug ----
const logLines = [];
function log(text) {
  if (!DEBUG) return;
  logLines.push(`${new Date().toLocaleTimeString()} ${text}`);
  if (logLines.length > 300) logLines.shift();
}
function renderDebug(e) {
  if (!DEBUG || !last) return;
  const s = last, v = s.video || {};
  $('debug').textContent =
    `build ${BUILD}  isolated ${crossOriginIsolated}\nopen ${s.open} usb3 ${s.usb3} chip ${s.chip} rx ${s.rx_state} ${s.rx_error}\n` +
    `mode ${s.mode} fs ${(s.fs / 1e6).toFixed(0)} MS/s banks ${s.banks} dropped ${s.dropped} decode_dropped ${s.decode_dropped} restarts ${s.restarts}\n` +
    `video lock ${(100 * (v.lock || 0)).toFixed(1)} % ${v.std} ${(v.fps || 0).toFixed(0)} fps  frames sent ${s.sent} skipped ${s.skipped}  decode→paint ${paintLatency() ?? '-'} ms\n` +
    `audio ${JSON.stringify(e.audio)}\n\n${logLines.slice(-40).reverse().join('\n')}`;
}
if (DEBUG) $('debug').hidden = false;

// ---- the app: install, offline, updates (sw.js) ----
let installPrompt = null, updateReady = null, reloading = false;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  $('install').hidden = false;
});
$('install').onclick = async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice.catch(() => {});
  installPrompt = null;
  $('install').hidden = true;
};
window.addEventListener('appinstalled', () => {
  $('install').hidden = true;
  toast('Installed: open FPV Receiver from your apps');
});
// a new build, fetched whole in the background: used straight away while no adapter is open, else after it closes
function applyUpdate() {
  if (!updateReady) return;
  reloading = true;
  updateReady.postMessage('skip-waiting');
}
async function watchApp() {
  if (!navigator.serviceWorker) return;
  const reg = await navigator.serviceWorker.getRegistration().catch(() => null);
  if (!reg) return;
  const offer = (w) => {
    if (!navigator.serviceWorker.controller) return;  // (the first install: nothing to replace)
    updateReady = w;
    if (link === 'closed') applyUpdate();
    else toast('A new version is ready: it starts when you disconnect');
  };
  if (reg.waiting) offer(reg.waiting);
  reg.addEventListener('updatefound', () => {
    const w = reg.installing;
    w?.addEventListener('statechange', () => w.state === 'installed' && offer(w));
  });
  navigator.serviceWorker.addEventListener('controllerchange', () => reloading && location.reload());
  const ready = () => ($('offline').textContent = navigator.serviceWorker.controller ? '✓ Works without the internet' : '');
  ready();
  navigator.serviceWorker.addEventListener('controllerchange', ready);
  setInterval(() => reg.update().catch(() => {}), 30 * 60 * 1000);
}
watchApp();

// ---- start ----
renderReceive();
renderSpectrumPane();
renderDvr();
setLink('closed', 'Plug in an RTL8812BU adapter (USB 3), then Connect.');
if (!navigator.usb) $('nousb').hidden = false;
else pairedAdapters().then((ds) => ds.length === 1 && connect(false)); // one paired adapter plugged in: connect
