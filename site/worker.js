// Hosts fpvreceiver.wasm (native/fpv_web.cpp). Its main thread serves libusb's proxied WebUSB calls and the stream's
// bulk-IN reads; it never blocks. (From fpvDROID's web/site/worker.js, GPL-2.0.)
// Page -> worker: {t:'cmd', text}, {t:'ack'} (a frame was painted).
// Worker -> page: {t:'ready'}, {t:'fatal', msg}, {t:'ev', json}, {t:'frame', buf, w, h, y0, y1, fin, ts} (lines y0..y1; fin: the picture is whole), {t:'audio', buf, ts},
// {t:'log', text}.
import createFpvReceiver from './fpvreceiver.js';
import { wsdrBulkIn } from './wsdr_bulkin.js';

const queue = [];
let mod = null;
const handle = (m) => {
  if (m.t === 'cmd') {
    const p = mod.stringToNewUTF8(m.text);
    mod._kp_cmd(p);
    mod._free(p);
  } else if (m.t === 'ack') mod._kp_frame_ack();
};
self.onmessage = ({ data }) => (mod ? handle(data) : queue.push(data));

const log = (text) => self.postMessage({ t: 'log', text });

try {
  const m = await createFpvReceiver({
    // the stream's bulk-IN reader (wifi-sdr's web/site/wsdr_bulkin.js, copied beside this file by scripts/build.sh)
    ...wsdrBulkIn(() => m, log),
    onEvent: (json) => self.postMessage({ t: 'ev', json }),
    onFrame: (u8, w, h, y0, y1, fin, ts) =>
      self.postMessage({ t: 'frame', buf: u8.buffer, w, h, y0, y1, fin, ts }, [u8.buffer]),
    onAudio: (f32, ts) => self.postMessage({ t: 'audio', buf: f32.buffer, ts }, [f32.buffer]),
    print: log,
    printErr: log,
  });
  m._kp_init();
  mod = m;
  self.postMessage({ t: 'ready' });
  for (const q of queue.splice(0)) handle(q);
} catch (e) {
  self.postMessage({ t: 'fatal', msg: String(e?.message ?? e) });
}
