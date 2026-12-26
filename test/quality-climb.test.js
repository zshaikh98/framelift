import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { QualityClimber, SegmentRate, levelBelow } from '../public/engine/quality-climb.js';

const bitrates = [2000, 1000, 500];
function climber({ ceiling = 'auto', kbps = 50000, connection } = {}) {
  let time = 0;
  const state = { kbps, measured: 0 };
  const it = new QualityClimber({
    ceiling, now: () => time,
    measure: async () => { state.measured += 1; return connection !== undefined ? connection : { kbps: state.kbps, bitrates }; },
  });
  const report = { state: 'playing', audioAvailableSeconds: 12 };
  // Seconds of smooth playback until it wants to measure, or null.
  const wait = (current, limit = 3600, stats = report) => {
    for (let s = 0; s <= limit; s++) { if (it.due(stats, current)) return s; time += 1000; }
    return null;
  };
  return { it, state, wait, pass: seconds => { time += seconds * 1000; } };
}

test('after a minute of smooth playback it goes straight to the level the connection carries', async () => {
  const { it, wait } = climber();
  assert.equal(wait('low'), 60);
  assert.equal(await it.pick('low'), 'high');
});

test('it never measures at the best level, and never climbs past the viewer\'s own setting or to Ultra', async () => {
  const auto = climber();
  assert.equal(auto.wait('high'), null);
  const medium = climber({ ceiling: 'medium' });
  assert.equal(medium.wait('medium'), null);
  assert.equal(await medium.it.pick('low'), 'medium');
  const ultra = climber({ ceiling: 'ultra' });
  assert.equal(ultra.wait('high'), null);
  assert.equal(await ultra.it.pick('low'), 'high');
});

test('a connection without twice the room is left alone, and measured less and less often', async () => {
  const { it, state, wait } = climber({ kbps: 2400 }); // Medium needs (1000 + 256) x 2
  const waits = [];
  for (let i = 0; i < 4; i++) { waits.push(wait('low')); assert.equal(await it.pick('low'), null); }
  assert.deepEqual(waits, [60, 120, 240, 240]);
  state.kbps = 2600;
  assert.equal(await it.pick('low'), 'medium');
});

test('an interruption starts the minute again, and a thin buffer or a pause is no time to measure', () => {
  const { it, wait } = climber();
  assert.equal(wait('low', 50), null);
  assert.equal(it.due({ state: 'buffering', audioAvailableSeconds: 0 }, 'low'), false);
  assert.equal(wait('low'), 60);
  assert.equal(climber().wait('low', 600, { state: 'playing', audioAvailableSeconds: 3 }), null);
  assert.equal(climber().wait('low', 600, { state: 'paused', audioAvailableSeconds: 12 }), null);
});

test('going up and straight back down doubles the wait; a climb that held does not', async () => {
  const { it, wait, pass } = climber();
  const climbThenDrop = async (heldFor) => { const s = wait('low'); await it.pick('low'); it.climbed(); pass(heldFor); it.lowered('low'); return s; };
  assert.equal(await climbThenDrop(30), 60);
  assert.equal(await climbThenDrop(30), 120);
  assert.equal(await climbThenDrop(30), 240);
  assert.equal(await climbThenDrop(600), 240);
  assert.equal(wait('low'), 60);
});

test('a level this device could not decode is not tried again', () => {
  const { it, wait } = climber();
  it.lowered('medium', { device: true });
  assert.equal(wait('low'), 60);
  assert.equal(wait('medium'), null);
});

test('a measurement that failed, or a server that wants the lowest quality, changes nothing', async () => {
  assert.equal(await climber({ connection: null }).it.pick('low'), null);
  assert.equal(await climber({ connection: { capped: true } }).it.pick('low'), null);
});

test('the speed of the film counts segments that download together over the same time, and only recent ones', () => {
  const rate = new SegmentRate();
  assert.equal(rate.kbps(0), null);
  rate.add(0, 1000, 5_000_000); // before the connection got worse
  rate.add(30000, 40000, 500_000);
  rate.add(30000, 40000, 625_000);
  assert.equal(rate.kbps(41000), 900);
  assert.equal(rate.kbps(90000), 0);
});

test('it goes down to a level the connection carries, one step at least', () => {
  assert.equal(levelBelow('high', 900), 'low');
  assert.equal(levelBelow('high', 1600), 'medium');
  assert.equal(levelBelow('high', 9000), 'medium');
  assert.equal(levelBelow('high', 0), 'low');
  assert.equal(levelBelow('ultra', 9000), 'high');
  assert.equal(levelBelow('ultra', 1600), 'medium');
  assert.equal(levelBelow('high'), 'medium');
  assert.equal(levelBelow('low', 0), null);
});

// The change of quality in canvas2.html, with the page's helpers replaced.
function page({ load = async () => {}, wantsPlayback = true } = {}) {
  const html = readFileSync(new URL('../public/canvas2.html', import.meta.url), 'utf8');
  const start = html.indexOf('      let filmStart = null;');
  const end = html.indexOf('      // An on-demand stream that fails after it started', start);
  assert.ok(start > 0 && end > start);
  const calls = { loads: [], seeks: [], plays: 0, reloads: [], paused: [], climbed: 0 };
  const player = {
    state: 'playing', duration: 6000, clock: { currentTime: 1234.5 }, wantsPlayback,
    load: async (...args) => { calls.loads.push(args); await load(context); },
    play: async () => { calls.plays += 1; }, seek: async (to) => { calls.seeks.push(to); },
  };
  const context = {
    player, selection: { mode: 'canvas' }, isLive: false, isMusic: false, leaving: false, syncLocked: false,
    streamLimitHandled: false, quotaExceededHandled: false, downgrading: false, reloadingPlayback: false, vodLoading: false,
    currentQuality: 'low', playbackId: 'old', playbackStarted: true, lastProgressAt: 0, strugglingSince: 1, audioBufferingMs: 1,
    performance: { now: () => 5000 }, newPlaybackId: () => 'new', log() {}, showBanner() {}, hideBanner() {}, describeMode() {},
    setHeartbeatsPaused: value => calls.paused.push(value),
    reloadPlayback: (...args) => calls.reloads.push(args),
    climber: { due: () => true, pick: async () => 'high', climbed: () => { calls.climbed += 1; } },
  };
  vm.runInNewContext(`${html.slice(start, end)}
    globalThis.setStart = fn => { filmStart = fn; }; globalThis.seekTo = s => { seekAfterSwitch = s; };
    globalThis.change = switchQuality; globalThis.climb = climbQuality;`, context);
  context.setStart((quality, id) => ({ url: `/api/start?quality=${quality}&playbackId=${id}`, options: { readAheadSeconds: 10 } }));
  return { context, calls, player };
}

test('a change of quality starts a new stream from the same place, in the page', async () => {
  const { context, calls } = page();
  assert.equal(await context.change('medium'), true);
  assert.equal(calls.loads[0][0], '/api/start?quality=medium&playbackId=new');
  assert.equal(JSON.stringify(calls.loads[0][1]), JSON.stringify({ readAheadSeconds: 10, startTime: 1234.5, quality: 'medium', keepPicture: true, slow: false }));
  await context.change('low', { slow: true });
  assert.equal(JSON.stringify(calls.loads[1][1]), JSON.stringify({ readAheadSeconds: 10, readAheadParallelism: 1, startTime: 1234.5, quality: 'low', keepPicture: true, slow: true }));
  await context.change('medium');
  assert.deepEqual([context.currentQuality, context.playbackId, context.playbackStarted, context.vodLoading], ['medium', 'new', false, false]);
  assert.deepEqual(calls.paused.slice(0, 2), [true, false]);
  assert.equal(calls.plays, 3);
});

test('what the viewer did during the change is kept: a pause, a move', async () => {
  const { context, calls } = page({ load: async (c) => { c.player.wantsPlayback = false; c.seekTo(3000); } });
  await context.change('medium');
  assert.equal(calls.plays, 0);
  assert.deepEqual(calls.seeks, [3000]);
});

test('a stream that will not start leaves the change to a page reload', async () => {
  const { context, calls } = page({ load: async () => { throw new Error('503'); } });
  assert.equal(await context.change('medium'), false);
  assert.deepEqual([context.currentQuality, context.playbackId, context.vodLoading], ['low', 'old', false]);
  await context.climb({ mediaTime: 1234.5 });
  assert.equal(JSON.stringify(calls.reloads), JSON.stringify([['low', { recovery: true }]]), 'back at the level that worked');
  assert.equal(calls.climbed, 0);
});

test('it climbs in the page, but not near the end, on live TV, music or a linked screen', async () => {
  const works = page();
  await works.context.climb({ mediaTime: 1234.5 });
  assert.equal(works.context.currentQuality, 'high');
  assert.equal(works.calls.climbed, 1);
  assert.equal(works.context.reloadingPlayback, false);
  assert.equal(works.context.downgrading, false);
  for (const [set, mediaTime] of [[{}, 5800], [{ isLive: true }, 10], [{ isMusic: true }, 10], [{ syncLocked: true }, 10], [{ downgrading: true }, 10], [{ selection: { mode: 'standard' } }, 10]]) {
    const no = page();
    Object.assign(no.context, set);
    await no.context.climb({ mediaTime });
    assert.equal(no.calls.loads.length, 0, JSON.stringify(set));
  }
});
