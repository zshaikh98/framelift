// The viewer's GPU upscaling setting for this browser: off, or the size of stream to ask for and enlarge
// (auto: whatever size the connection carries).
// The sizes are quality tiers the media servers are already asked for (see quality-tiers.js).
export const UPSCALE_STORAGE_KEY = 'framelift.upscale';
export const UPSCALE_SOURCES = ['auto', 'medium', 'high']; // by connection, 540p, 720p

export const normalizeUpscale = value => (UPSCALE_SOURCES.includes(value) ? value : 'off');
export function readUpscale(storage) {
  try { return normalizeUpscale(storage.getItem(UPSCALE_STORAGE_KEY)); } catch { return 'off'; }
}

// Whether an item's genres say it is drawn, which is what Anime4K was trained on.
export const isAnimation = genres => Array.isArray(genres) && genres.some(genre => /\b(?:anime|animation|animated)\b/i.test(String(genre)));

const METHODS = { anime4k: 'Anime4K', bicubic: 'Bicubic' };
const REASONS = {
  loading: 'Anime4K is still loading.',
  slow: 'Anime4K was too slow for this GPU.',
  unsupported: 'This GPU cannot run Anime4K.',
  'not-animation': 'Anime4K is only for animation.',
};
const OFF = {
  failed: 'Not upscaling: this browser or GPU could not do it.',
  skipped: 'Not upscaling: this picture is already full size, or is not a shape that can be enlarged this way.',
};
// Timings from the GPU's own timer are exact; the others include waiting for the GPU to answer.
const time = ({ gpuMs, exact }) => (gpuMs === null ? 'measuring GPU' : `${exact ? '' : '~'}${gpuMs.toFixed(gpuMs < 10 ? 2 : 1)} ms GPU`);

// One short line for the top bar.
export function upscaleLabel(status) {
  if (!status || status.method === 'off') return '';
  return `${METHODS[status.method]} ${status.from}p to ${status.to}p · ${time(status)}`;
}
// The same for the settings, with why it is not Anime4K.
export function describeUpscale(status) {
  if (!status) return '';
  if (status.method === 'off') return OFF[status.reason] || 'Waiting for the first frame.';
  return [`${upscaleLabel(status)} per frame.`, REASONS[status.reason]].filter(Boolean).join(' ');
}
