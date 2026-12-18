# FPV Receiver (web)

Analog FPV video in the browser from a cheap **RTL8812BU USB Wi-Fi adapter**, with the VTX's **sound**, a **DVR**
(MP4), **instant-replay clips** (Space) and a **spectrum** of Lowband and the 5.8 GHz bands. Chrome or Edge on a
computer (WebUSB).

It is [fpvDROID](https://github.com/Auburn/fpvDROID)'s receiver (its web version: the decoder compiled to WebAssembly,
the adapter reached over WebUSB) with this project's page and additions, the same as the
FPV Receiver Mac app.

## Features

- All analog bands, 8 channels each: **R**, **F**, **A**, **B**, **E** and **L** (Lowband, 5362–5621 MHz). Click a
  channel, or **Scan** all bands and watch the strongest.
- **Spectrum**: one continuous sweep, 5340–5955 MHz. Pick a band to mark its channels. It lists what is on the air and
  recognises DJI, HDZero and Wi-Fi networks. Click a channel to watch it.
- **Sound** from analog VTXs with a microphone (their FM audio subcarrier: Auto finds 5.5, 6.0, 6.5 or 6.8 MHz), with a
  squelch, played in the page and recorded with the picture.
- **DVR**: H.264 MP4 with the sound (AAC, or Opus where the browser has no AAC encoder), at 4:3 for analog.
  **Record automatically** (off by default) starts when a picture comes in and stops 3 s after it is gone. Files go to a
  folder you choose (remembered), else to your downloads.
- **Clips**: **Space** saves the last N seconds (1–300, typed in or with the slider; 30 by default) as an MP4.
- **Install as an app** (Chrome/Edge: the install icon in the address bar, or Settings → App). Once opened it works
  without the internet; a new version is fetched in the background and starts when no adapter is open.
- **Latency test**: point the FPV camera at the screen; the page flashes a square and times it coming back (**L**).
- Picture and signal settings: comb filter, smooth lines, two-antenna diversity, gain. Aspect 4:3 / 16:9 / stretch,
  full screen (**F** or double-click). Keys: **Space** clip, **R** record, **←/→** previous and next channel.

**Not on the web: HDZero.** HDZero needs 40 MS/s from the adapter, more than WebUSB can carry (the page watches at
20 MS/s). Use the Mac app or fpvDROID on Android for HDZero.

## Using it

- **Browser:** Chrome or Edge on a computer. Firefox and Safari have no WebUSB.
- **Adapter:** an RTL8812BU on **USB 3** (`0bda:b812`, TP-Link Archer T4U v3; T3U / T3U Plus untested).
- **macOS:** nothing to set up.
- **Windows:** once, swap the adapter's driver for WinUSB with [Zadig](https://zadig.akeo.ie/) (Options → List All
  Devices → the adapter → WinUSB → Replace Driver). The adapter then no longer works as a normal Wi-Fi card on that PC.
- **Linux:** keep the kernel driver off it (`sudo modprobe -r rtw88_8822bu`, or blacklist it) and let your user open
  it (a udev rule for its USB ID).

## Hosting it (GitHub + Cloudflare Pages)

The page needs **HTTPS** (WebUSB) and **cross-origin isolation** headers (its WebAssembly threads). Cloudflare Pages
sends those from `site/_headers`; on GitHub Pages the page's service worker (`sw.js`) adds them (the first visit reloads once).
GitHub Actions builds the site and publishes it.

1. **Put this folder in a GitHub repository:**
   ```sh
   cd FPVReceiverWeb
   git init -b main && git add . && git commit -m "FPV Receiver web"
   git remote add origin https://github.com/YOUR-NAME/fpv-receiver.git
   git push -u origin main
   ```
2. **Cloudflare:**
   - **API token:** My Profile → API Tokens → Create Token → Custom token, with the permission
     *Account → Cloudflare Pages → Edit*.
   - **Account ID:** on the Workers & Pages overview page.
3. **GitHub, in the repository's Settings → Secrets and variables → Actions:**
   - *Secrets:* `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
   - *Variables:* `CLOUDFLARE_PROJECT` = a name for the site, e.g. `fpv-receiver`.
4. **Push** (or Actions → Build and deploy → Run workflow). The site appears at `https://fpv-receiver.pages.dev`. You
   can add your own domain under the Pages project → Custom domains.

**GitHub Pages as well or instead:** set the variable `GITHUB_PAGES` = `true` and choose Settings → Pages → Source:
*GitHub Actions*. The site is then at `https://YOUR-NAME.github.io/fpv-receiver/`.

The page links to its source (Settings, at the bottom), as the GPL asks.

## Building it yourself

```sh
brew install cmake ninja pkg-config
git clone https://github.com/emscripten-core/emsdk && emsdk/emsdk install 4.0.12 && emsdk/emsdk activate 4.0.12
source emsdk/emsdk_env.sh                          # Emscripten 4.0.12: libusb's WebUSB backend does not build with newer
./scripts/build.sh                                 # fetches fpvDROID, builds into dist/
node scripts/serve.mjs                             # http://localhost:8080 (with the isolation headers)
```

`scripts/bootstrap.sh` fetches fpvDROID at the commit this was written against (`296ef71`) with wifi-sdr, devourer and
libusb, and applies `patches/`. One patch adds a tap on the analog discriminator's output, which the sound uses. The
on-chip programs come prebuilt (`native/fw-prebuilt`), so no MIPS tools are needed.

## Status

- **Tested:**
  - The sound decoder and the receiver, natively on fpvDROID's simulated adapter: the tone recovered, 44 dB SINAD.
  - The DVR's and the clips' MP4 muxing, in Node: video and sound tracks, clip length and key-frame start.
  - The page's flow against a simulated worker: connect, the commands sent, channels, spectrum, settings.
- **Not tested yet:**
  - The WebAssembly build itself. The environment this was written in has no Emscripten, so the first GitHub Actions
    run is the first build: if it fails, its log says where.
  - The page in a real browser with an adapter.
  - Over WebUSB, fpvDROID has run analog watches and scans. The continuous spectrum sweep uses the same short captures
    as a scan, but it is new on the web.

## Layout

```
native/fpv_web.cpp        the module's commands: open, watch, scan, sweep, settings, sound (from fpvDROID's web/)
native/audio_sc.*         the VTX's audio subcarrier: mixer, filters, FM discriminator, squelch
native/CMakeLists.txt     fpvDROID's dsp + radio + wifi-sdr + devourer + this, for Emscripten
site/                     the page: app.js (UI), media.js (DVR + clips: WebCodecs + mp4-muxer), audio-worklet.js,
                          worker.js (hosts the module), channels.js, latency.js (latency test), sw.js (offline + isolation),
                          manifest.webmanifest (install as an app), _headers (Cloudflare)
scripts/                  bootstrap, build, serve
.github/workflows/        build + deploy
```

## License

GPL-2.0, like fpvDROID and wifi-sdr (see LICENSE). Included under its own license (MIT): mp4-muxer
(`site/vendor`).
