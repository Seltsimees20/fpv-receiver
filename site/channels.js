// The analog FPV band plan (fpvDROID's Settings.kt), Lowband included.
export const BANDS = [
  { letter: 'R', name: 'Raceband' }, { letter: 'F', name: 'Fatshark' }, { letter: 'A', name: 'Boscam A' },
  { letter: 'B', name: 'Boscam B' }, { letter: 'E', name: 'Boscam E' }, { letter: 'L', name: 'Lowband' },
];
const TABLE = {
  A: [5865, 5845, 5825, 5805, 5785, 5765, 5745, 5725], B: [5733, 5752, 5771, 5790, 5809, 5828, 5847, 5866],
  E: [5705, 5685, 5665, 5645, 5885, 5905, 5925, 5945], F: [5740, 5760, 5780, 5800, 5820, 5840, 5860, 5880],
  R: [5658, 5695, 5732, 5769, 5806, 5843, 5880, 5917], L: [5362, 5399, 5436, 5473, 5510, 5547, 5584, 5621],
};
export const channels = (band) => TABLE[band].map((mhz, i) => ({ band, number: i + 1, name: `${band}${i + 1}`, mhz }));
export const ALL = BANDS.flatMap((b) => channels(b.letter));
export const byName = (name) => ALL.find((c) => c.name === name);
/** The channel a frequency belongs to: the nearest within maxOff MHz (preferBand wins a tie: F8 and R7 share 5880). */
export function nearest(mhz, preferBand = null, maxOff = 6) {
  let best = null, bestOff = maxOff;
  for (const c of ALL) {
    const off = Math.abs(c.mhz - mhz);
    if (off < bestOff || (off === bestOff && c.band === preferBand)) {
      best = c;
      bestOff = off;
    }
  }
  return best;
}
/** The spectrum, as one continuous sweep: Lowband (L1 5362) to the top of the 5.8 GHz bands (E8 5945). */
export const SPECTRUM = { lo: 5340, hi: 5955 };
