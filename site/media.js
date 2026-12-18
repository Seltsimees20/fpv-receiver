// The DVR and the clips (instant replay): the received picture (and the VTX's sound) to H.264 (+ AAC or Opus) MP4.
//
// One video encoder (WebCodecs) runs while there is a picture and the clips or the DVR want it; its output goes into
// a ring of the last moments (for a clip) and, while recording, into the DVR's file. The picture is scaled to square
// pixels on the way in (analog's 720 x 484 is a 4:3 picture: 646 x 484), so every player shows it right. Files go to
// a folder you choose (File System Access, remembered), else to the browser's downloads.
import { Muxer, ArrayBufferTarget, FileSystemWritableFileStreamTarget } from './vendor/mp4-muxer.mjs';

const RATE = 48000;

// ---- the folder, remembered in IndexedDB (a directory handle survives a reload; its permission may not) ----
const idb = {
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('fpv-receiver', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  },
  async get(k) {
    const db = await idb.open();
    return new Promise((res) => {
      const q = db.transaction('kv').objectStore('kv').get(k);
      q.onsuccess = () => res(q.result ?? null);
      q.onerror = () => res(null);
    });
  },
  async set(k, v) {
    const db = await idb.open();
    return new Promise((res) => {
      const t = db.transaction('kv', 'readwrite');
      t.objectStore('kv').put(v, k);
      t.oncomplete = () => res();
      t.onerror = () => res();
    });
  },
};

export class Media {
  constructor({ onStatus, onToast }) {
    this.onStatus = onStatus ?? (() => {});
    this.onToast = onToast ?? (() => {});
    this.clipsEnabled = true;
    this.clipSeconds = 30;
    this.quality = 'standard';  // 'standard' | 'high'
    this.withAudio = true;
    this.aspect = 4 / 3;        // the shape the picture is shown at
    this.folder = null;         // FileSystemDirectoryHandle
    this.folderState = 'none';  // 'none' | 'granted' | 'prompt'
    this.rec = null;            // the DVR's recording, while there is one
    this.ring = [];             // encoded video {type, ts, dur, data}, oldest first, the first a key frame
    this.aring = [];            // encoded audio {ts, dur, data}
    this.videoConfig = null;    // the encoder's decoderConfig (avcC), for the muxer
    this.audioConfig = null;
    this.audioCodec = null;     // 'aac' | 'opus' (what this browser encodes)
    this.venc = null;
    this.aenc = null;
    this.size = null;           // {w, h, W, H}: the picture and the size it is encoded at
    this.frames = 0;
    this.lastKeyAt = 0;
    this.wantKey = false;
    this.audioT = null;         // when the next audio sample was heard (µs)
    this.src = null;
    this.dst = null;
    this.restoreFolder();
  }

  get active() { return this.clipsEnabled || !!this.rec; }

  // ---------------------------------------------------------------- the folder
  async restoreFolder() {
    try {
      const h = await idb.get('folder');
      if (!h) return;
      this.folder = h;
      this.folderState = (await h.queryPermission({ mode: 'readwrite' })) === 'granted' ? 'granted' : 'prompt';
    } catch {
      this.folder = null;
      this.folderState = 'none';
    }
    this.publish();
  }
  async chooseFolder() {
    if (!window.showDirectoryPicker) throw new Error('this browser cannot save to a folder (downloads are used)');
    const h = await window.showDirectoryPicker({ id: 'fpv-receiver', mode: 'readwrite', startIn: 'videos' });
    this.folder = h;
    this.folderState = 'granted';
    await idb.set('folder', h);
    this.publish();
  }
  async allowFolder() {  // (after a reload: needs a click)
    if (!this.folder) return;
    this.folderState = (await this.folder.requestPermission({ mode: 'readwrite' })) === 'granted' ? 'granted' : 'prompt';
    this.publish();
  }
  get folderName() { return this.folder?.name ?? null; }

  publish() {
    const r = this.rec;
    this.onStatus({
      recording: !!r, auto: r?.auto ?? false, started: r?.started ?? null, file: r?.name ?? null,
      folder: this.folderName, folderState: this.folderState, audioCodec: this.audioCodec,
    });
  }

  // ---------------------------------------------------------------- input
  /** A received picture (RGBA), ts: when it was decoded (epoch ms). */
  frame(rgba, w, h, ts) {
    if (!this.active || typeof VideoEncoder === 'undefined') return;
    const H = h & ~1, W = Math.round((H * this.aspect) / 2) * 2;
    if (!this.size || this.size.w !== w || this.size.h !== h || this.size.W !== W) this.newSize(w, h, W, H);
    if (!this.venc || this.venc.state !== 'configured') return;
    if (this.venc.encodeQueueSize > 4) return;  // (the encoder is behind: this picture is dropped)
    this.sctx.putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, w * h * 4), w, h), 0, 0);
    this.dctx.drawImage(this.src, 0, 0, W, H);
    const us = Math.round(ts * 1000);
    const vf = new VideoFrame(this.dst, { timestamp: us, duration: Math.round(1e6 / 60) });
    const key = this.wantKey || us - this.lastKeyAt >= 1e6;  // a key frame a second, and on request
    if (key) {
      this.lastKeyAt = us;
      this.wantKey = false;
    }
    try {
      this.venc.encode(vf, { keyFrame: key });
    } finally {
      vf.close();
    }
  }

  /** Received sound: 48 kHz mono; ts when the piece reached the page (epoch ms). */
  audio(f32, ts) {
    if (!this.active || !this.withAudio || typeof AudioEncoder === 'undefined') return;
    const n = f32.length;
    // a steady 48 kHz clock that follows the page's unless it drifts 100 ms away
    const start = ts * 1000 - (n / RATE) * 1e6;
    if (this.audioT == null || Math.abs(this.audioT - start) > 1e5) this.audioT = start;
    if (!this.aenc) this.newAudioEncoder();
    if (this.aenc?.state === 'configured') {
      const ad = new AudioData({ format: 'f32', sampleRate: RATE, numberOfFrames: n, numberOfChannels: 1,
        timestamp: Math.round(this.audioT), data: f32 });
      try {
        this.aenc.encode(ad);
      } finally {
        ad.close();
      }
    }
    this.audioT += (n / RATE) * 1e6;
  }

  /** The picture stopped (another channel, the adapter closed): nothing changes but the clip ring may age out. */
  reset() {
    this.ring = [];
    this.aring = [];
  }

  // ---------------------------------------------------------------- encoders
  async newSize(w, h, W, H) {
    const was = this.size;
    this.size = { w, h, W, H };
    this.src = new OffscreenCanvas(w, h);
    this.sctx = this.src.getContext('2d');
    this.dst = new OffscreenCanvas(W, H);
    this.dctx = this.dst.getContext('2d');
    this.dctx.imageSmoothingQuality = 'high';
    try { this.venc?.close(); } catch {}
    this.venc = null;
    this.ring = [];
    this.videoConfig = null;
    // a recording carries on in a new file when the picture changes size
    if (was && this.rec) {
      const r = this.rec;
      await this.stopRecording();
      await this.startRecording(r.baseName, r.auto, (r.part ?? 1) + 1);
    }
    const bitrate = Math.round(W * H * 60 * (this.quality === 'high' ? 0.3 : 0.15));
    const base = { width: W, height: H, bitrate, framerate: 60, latencyMode: 'realtime', avc: { format: 'avc' } };
    // The software encoder first: it makes a key frame whenever asked (once a second here), which the clips are cut
    // at. Some hardware encoders don't, and a clip could then only start where the picture did.
    let config = null;
    search: for (const hw of ['prefer-software', 'no-preference']) {
      for (const codec of ['avc1.640028', 'avc1.4d0028', 'avc1.42e01f']) {
        try {
          const c = { ...base, codec, hardwareAcceleration: hw };
          if ((await VideoEncoder.isConfigSupported(c)).supported) {
            config = c;
            break search;
          }
        } catch {}
      }
    }
    if (!config) return this.onToast('This browser cannot encode H.264 video: no clips or DVR');
    const enc = new VideoEncoder({
      output: (chunk, meta) => this.videoOut(chunk, meta),
      error: (e) => this.onToast(`Video encoder: ${e.message}`),
    });
    enc.configure(config);
    this.venc = enc;
    this.wantKey = true;
  }

  async newAudioEncoder() {
    this.aenc = 'starting';
    for (const [codec, name] of [['mp4a.40.2', 'aac'], ['opus', 'opus']]) {
      const c = { codec, sampleRate: RATE, numberOfChannels: 1, bitrate: 96000 };
      try {
        if (!(await AudioEncoder.isConfigSupported(c)).supported) continue;
        const enc = new AudioEncoder({
          output: (chunk, meta) => this.audioOut(chunk, meta),
          error: (e) => this.onToast(`Audio encoder: ${e.message}`),
        });
        enc.configure(c);
        this.aenc = enc;
        this.audioCodec = name;
        this.publish();
        return;
      } catch {}
    }
    this.aenc = null;
    this.withAudio = false;  // (this browser encodes neither: no sound in files)
  }

  videoOut(chunk, meta) {
    if (meta?.decoderConfig) this.videoConfig = meta.decoderConfig;
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    const c = { type: chunk.type, ts: chunk.timestamp, dur: chunk.duration ?? Math.round(1e6 / 60), data };
    if (this.clipsEnabled) {
      this.ring.push(c);
      // keep the clip length and 2 s more, from a key frame on
      const horizon = c.ts - (this.clipSeconds + 2) * 1e6;
      let cut = 0;
      for (let i = 1; i < this.ring.length; i++) {
        if (this.ring[i].type === 'key') {
          if (this.ring[i].ts <= horizon) cut = i;
          else break;
        }
      }
      if (cut) this.ring.splice(0, cut);
      if (this.ring[0].type !== 'key') this.ring.shift();
    }
    const r = this.rec;
    if (r) {
      if (!r.began) {
        if (c.type !== 'key' || !this.videoConfig) return;
        r.began = c.ts;
      }
      try {
        r.muxer.addVideoChunkRaw(c.data, c.type, c.ts, c.dur, r.vmetaSent ? undefined : { decoderConfig: this.videoConfig });
        r.vmetaSent = true;
        r.lastTs = c.ts;
      } catch (e) {
        this.onToast(`DVR: ${e.message}`);
      }
    }
  }

  audioOut(chunk, meta) {
    if (meta?.decoderConfig) this.audioConfig = meta.decoderConfig;
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    const c = { ts: chunk.timestamp, dur: chunk.duration ?? 0, data };
    if (this.clipsEnabled) {
      this.aring.push(c);
      const horizon = c.ts - (this.clipSeconds + 3) * 1e6;
      while (this.aring.length && this.aring[0].ts < horizon) this.aring.shift();
    }
    const r = this.rec;
    if (r && r.audio && r.began != null && c.ts >= r.began && this.audioConfig) {
      try {
        r.muxer.addAudioChunkRaw(c.data, 'key', c.ts, c.dur, r.ametaSent ? undefined : { decoderConfig: this.audioConfig });
        r.ametaSent = true;
      } catch {}
    }
  }

  muxerOptions(target, fastStart) {
    const o = {
      target, fastStart, firstTimestampBehavior: 'cross-track-offset',
      video: { codec: 'avc', width: this.size.W, height: this.size.H, frameRate: 60 },
    };
    if (this.withAudio && this.audioCodec) o.audio = { codec: this.audioCodec, numberOfChannels: 1, sampleRate: RATE };
    return o;
  }

  // ---------------------------------------------------------------- the DVR
  async startRecording(baseName, auto = false, part = 1) {
    if (this.rec) return;
    if (!this.size) {
      this.onToast('No picture to record yet');
      return;
    }
    const name = `${baseName}${part > 1 ? ` part ${part}` : ''}.mp4`;
    let target, stream = null;
    if (this.folder && this.folderState === 'granted') {
      try {
        const fh = await this.folder.getFileHandle(name, { create: true });
        stream = await fh.createWritable();
        target = new FileSystemWritableFileStreamTarget(stream);
      } catch (e) {
        this.onToast(`Cannot write to the folder (${e.message}): recording to downloads`);
        stream = null;
      }
    }
    if (!stream) target = new ArrayBufferTarget();
    const audio = this.withAudio && !!this.audioCodec;
    const muxer = new Muxer(this.muxerOptions(target, stream ? false : 'in-memory'));
    this.rec = { muxer, target, stream, name, baseName, auto, part, audio, started: Date.now(), began: null,
      vmetaSent: false, ametaSent: false, lastTs: 0 };
    this.wantKey = true;
    this.publish();
  }

  async stopRecording() {
    const r = this.rec;
    if (!r) return;
    this.rec = null;
    this.publish();
    if (r.began == null) {  // nothing came in
      try { await r.stream?.abort(); } catch {}
      return;
    }
    try {
      r.muxer.finalize();
      if (r.stream) {
        await r.stream.close();
        this.onToast(`Saved ${r.name} in ${this.folderName}`);
      } else {
        download(new Blob([r.target.buffer], { type: 'video/mp4' }), r.name);
        this.onToast(`Saved ${r.name} (downloads)`);
      }
    } catch (e) {
      this.onToast(`DVR: could not finish ${r.name}: ${e.message}`);
    }
  }

  // ---------------------------------------------------------------- clips
  /** The last clipSeconds as an MP4. Resolves to a message for the toast. */
  async saveClip(baseName) {
    if (!this.clipsEnabled) return 'Clips are off';
    const ring = this.ring.slice(), aring = this.aring.slice();
    if (!ring.length || !this.videoConfig) return 'No picture to save yet';
    const last = ring[ring.length - 1];
    const end = last.ts + last.dur;
    if (end < Date.now() * 1000 - this.clipSeconds * 1e6) return `No picture in the last ${this.clipSeconds} s`;
    // the clip ends with the newest picture and starts at the key frame nearest clipSeconds before it
    const from = end - this.clipSeconds * 1e6;
    let start = -1;
    for (let i = 0; i < ring.length; i++) {
      if (ring[i].type !== 'key') continue;
      if (start < 0 || Math.abs(ring[i].ts - from) < Math.abs(ring[start].ts - from)) start = i;
    }
    if (start < 0) return 'No picture to save yet';
    const clip = ring.slice(start);
    const t0 = clip[0].ts, t1 = end;
    const sound = this.withAudio && this.audioCodec && this.audioConfig
      ? aring.filter((a) => a.ts >= t0 && a.ts <= t1) : [];
    const target = new ArrayBufferTarget();
    const o = this.muxerOptions(target, 'in-memory');
    if (!sound.length) delete o.audio;
    const muxer = new Muxer(o);
    clip.forEach((c, i) => muxer.addVideoChunkRaw(c.data, c.type, c.ts, c.dur, i ? undefined : { decoderConfig: this.videoConfig }));
    sound.forEach((a, i) => muxer.addAudioChunkRaw(a.data, 'key', a.ts, a.dur, i ? undefined : { decoderConfig: this.audioConfig }));
    muxer.finalize();
    const name = `${baseName}.mp4`;
    const blob = new Blob([target.buffer], { type: 'video/mp4' });
    const secs = Math.round((t1 - t0) / 1e6);
    if (this.folder && this.folderState === 'granted') {
      try {
        const fh = await this.folder.getFileHandle(name, { create: true });
        const w = await fh.createWritable();
        await w.write(blob);
        await w.close();
        return `Clip saved: ${secs} s (${this.folderName})`;
      } catch {}
    }
    download(blob, name);
    return `Clip saved: ${secs} s (downloads)`;
  }
}

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
