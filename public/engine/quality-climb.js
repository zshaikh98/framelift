import { AUTO_QUALITY_LEVELS, QUALITY_LEVELS, qualityTiers } from './quality-tiers.js';
import { measureConnection, qualityFor } from './startup-quality.js';

// When to go back up after playback had to step down. Stepping down is the page's own
// job (it sees the stalls); this only decides when the connection has room again.
// Every change of quality starts a new stream, a short pause for the viewer, so it goes
// up only with room to spare, and waits longer each time that turns out to be wrong.
const STEADY_MS = 60000; // smooth playback before the connection is measured
const MAX_MEASURE_WAIT_MS = 240000; // a measurement downloads up to 1 MB
const MIN_AUDIO_SECONDS = 6; // measuring takes bandwidth from the film, so only with this much buffered
const HELD_MS = 180000; // a step down sooner than this after going up means going up was wrong
const MAX_BACK_OFF = 2; // doublings of the wait after going up was wrong
const HEADROOM = 2; // more than at the start of playback (1.5), so it does not go up and straight back down

const rank = level => AUTO_QUALITY_LEVELS.indexOf(level); // 0 is the best

// How fast the film itself has been arriving, from the segments that finished lately. While playback is short of
// video, downloads run back to back, so this is what the connection carries.
const RATE_WINDOW_MS = 20000;
export class SegmentRate {
  constructor() { this.segments = []; }
  add(start, end, bytes) {
    this.segments.push({ start, end, bytes });
    if (this.segments.length > 50) this.segments.shift();
  }
  // Null before any segment has arrived; 0 when none has lately.
  kbps(now) {
    if (!this.segments.length) return null;
    const recent = this.segments.filter(({ end }) => now - end <= RATE_WINDOW_MS);
    if (!recent.length) return 0;
    // Two may download at once, so the bytes are counted over the time all of them took together.
    const took = Math.max(...recent.map(({ end }) => end)) - Math.min(...recent.map(({ start }) => start));
    return recent.reduce((sum, { bytes }) => sum + bytes, 0) * 8 / Math.max(1, took);
  }
}

// The next level down, or further if the connection does not carry that one either: each step starts a new stream,
// which on a slow connection takes many seconds. Null at the lowest level.
const DOWN_HEADROOM = 1.2;
export function levelBelow(current, kbps = null) {
  const next = QUALITY_LEVELS[QUALITY_LEVELS.indexOf(current) + 1] ?? null;
  if (!next || kbps === null) return next;
  const tiers = qualityTiers();
  const fits = qualityFor({ kbps, bitrates: AUTO_QUALITY_LEVELS.map(level => tiers[level].videoBitrate) }, DOWN_HEADROOM);
  return QUALITY_LEVELS.indexOf(fits) > QUALITY_LEVELS.indexOf(next) ? fits : next;
}

export class QualityClimber {
  // `ceiling` is the best level wanted. Ultra is never climbed to, as Auto never picks it.
  constructor({ ceiling, measure = () => measureConnection({ timeoutMs: 3000 }), now = () => performance.now() }) {
    this.ceiling = rank(ceiling) < 0 ? AUTO_QUALITY_LEVELS[0] : ceiling;
    this.measure = measure;
    this.now = now;
    this.steadySince = null;
    this.climbedAt = null;
    this.misses = 0; // measurements in a row that found no room
    this.failedClimbs = 0;
    this.measuring = false;
  }

  get waitMs() {
    return Math.min(STEADY_MS * 2 ** this.misses, MAX_MEASURE_WAIT_MS) * 2 ** Math.min(this.failedClimbs, MAX_BACK_OFF);
  }

  // Told of every progress report; true when it is time to measure.
  due({ state, audioAvailableSeconds }, current) {
    if (state !== 'playing') { this.steadySince = null; return false; }
    this.steadySince ??= this.now();
    return !this.measuring && rank(current) > rank(this.ceiling)
      && audioAvailableSeconds >= MIN_AUDIO_SECONDS && this.now() - this.steadySince >= this.waitMs;
  }

  // The best level the connection has room for, straight away rather than one step at a time, or null.
  async pick(current) {
    this.measuring = true;
    try {
      const connection = await this.measure();
      this.steadySince = this.now();
      const fits = connection && !connection.capped ? qualityFor(connection, HEADROOM) : null;
      const level = fits && rank(fits) < rank(this.ceiling) ? this.ceiling : fits;
      if (level && rank(level) < rank(current)) return level;
      this.misses += 1;
      return null;
    } finally { this.measuring = false; }
  }

  climbed() {
    this.climbedAt = this.now();
    this.misses = 0;
    this.steadySince = null;
  }

  // `device`: this device could not decode fast enough, which a better connection does not change.
  lowered(to, { device = false } = {}) {
    if (device && rank(to) > rank(this.ceiling)) this.ceiling = to;
    const tooSoon = this.climbedAt !== null && this.now() - this.climbedAt < HELD_MS;
    this.failedClimbs = tooSoon ? this.failedClimbs + 1 : 0;
    this.climbedAt = null;
    this.misses = 0;
    this.steadySince = null;
  }
}
