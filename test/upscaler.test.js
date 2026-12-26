import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ANIME4K_BUDGET_MS, Upscaler, outputSize, parsePasses, sizeOf } from '../public/engine/upscaler.js';
import { UPSCALE_SOURCES, UPSCALE_STORAGE_KEY, describeUpscale, isAnimation, readUpscale, upscaleLabel } from '../public/engine/upscale-preference.js';
import { QUALITY_TIERS } from '../public/engine/quality-tiers.js';
import { Player } from '../public/engine/player.js';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const SHADER = 'public/vendor/anime4k/Anime4K_Upscale_CNN_x2_S.glsl';

// A stand-in for WebGL2: every call works and returns something, and what is drawn is counted.
function fakeGl({ timer = true, floats = true, gpuNs = 1e6, linkOk = () => true } = {}) {
  const calls = { draws: 0, deletedTextures: 0, deletedPrograms: 0, reads: 0 };
  const sources = new Map();
  const extensions = {
    EXT_color_buffer_float: floats ? {} : null,
    EXT_disjoint_timer_query_webgl2: timer ? { TIME_ELAPSED_EXT: 'elapsed', GPU_DISJOINT_EXT: 'disjoint' } : null,
    WEBGL_lose_context: { loseContext() { calls.lost = true; } },
  };
  const own = {
    calls, gpuNs, lost: false,
    getExtension: name => extensions[name],
    createShader: () => ({}), createProgram: () => ({ shaders: [] }), createTexture: () => ({}), createFramebuffer: () => ({}), createQuery: () => ({}),
    shaderSource: (shader, code) => sources.set(shader, code),
    attachShader: (program, shader) => program.shaders.push(sources.get(shader)),
    getProgramParameter: program => linkOk(program.shaders.join('\n')),
    getProgramInfoLog: () => 'no',
    getUniformLocation: (_program, name) => name,
    checkFramebufferStatus: () => 'FRAMEBUFFER_COMPLETE',
    getParameter: () => false,
    getQueryParameter: (_query, what) => (what === 'QUERY_RESULT_AVAILABLE' ? true : own.gpuNs),
    getError: () => 0,
    isContextLost: () => own.lost,
    drawArrays: () => { calls.draws += 1; },
    readPixels: () => { calls.reads += 1; },
    deleteTexture: () => { calls.deletedTextures += 1; },
    deleteProgram: () => { calls.deletedPrograms += 1; },
  };
  return new Proxy(own, { get: (target, name) => (name in target ? target[name] : /^[A-Z0-9_]+$/.test(name) ? name : () => {}) });
}
function setUp(options = {}) {
  const gl = options.gl === null ? null : fakeGl(options);
  const listeners = {};
  const canvas = { width: 0, height: 0, getContext: () => gl, addEventListener: (name, listener) => { listeners[name] = listener; } };
  const upscaler = new Upscaler({ canvas, fetchFn: async () => ({ ok: true, text: async () => read(SHADER) }) });
  const context = { painted: [], drawImage(...args) { this.painted.push(args); } };
  return { gl, canvas, listeners, upscaler, context };
}
function sample(width = 960, height = 540, extra = {}) {
  return {
    displayWidth: width, displayHeight: height, codedWidth: width, codedHeight: height, rotation: 0, closedFrames: 0,
    toVideoFrame() { return { visibleRect: { width: this.codedWidth, height: this.codedHeight }, close: () => { this.closedFrames += 1; } }; }, ...extra,
  };
}
const quietly = async (work) => { const warn = console.warn; console.warn = () => {}; try { return await work(); } finally { console.warn = warn; } };

test('the picture grows to fit 1080p in its own shape, and never shrinks', () => {
  assert.deepEqual(outputSize(960, 540), { width: 1920, height: 1080 });
  assert.deepEqual(outputSize(1280, 720), { width: 1920, height: 1080 });
  assert.deepEqual(outputSize(960, 400), { width: 1920, height: 800 });
  assert.deepEqual(outputSize(720, 540), { width: 1440, height: 1080 });
  assert.deepEqual(outputSize(1920, 1080), { width: 1920, height: 1080 });
  assert.deepEqual(outputSize(3840, 1600), { width: 3840, height: 1600 });
});

test('the Anime4K file is the reviewed copy, and its passes add up to twice the size', () => {
  const text = read(SHADER);
  assert.equal(createHash('sha256').update(text).digest('hex'), '4c53ec2e287908f7ee7bcb266b0170421626d663576468b7d7dafc62962649a4');
  const passes = parsePasses(text);
  assert.equal(passes.length, 5);
  assert.deepEqual(passes[0].bind, ['MAIN']);
  assert.deepEqual(passes.at(-1).bind, ['MAIN', 'conv2d_last_tf']);
  assert.equal(passes.at(-1).save, 'MAIN');
  assert.equal(sizeOf(passes.at(-1).width, { conv2d_last_tf: { w: 960, h: 540 } }), 1920);
  assert.equal(sizeOf('MAIN.h', { MAIN: { w: 960, h: 540 } }), 540);
});

test('live action gets the bicubic stretch, and each frame is released', () => {
  const { upscaler, context, canvas } = setUp();
  const frame = sample();
  assert.equal(upscaler.draw(frame, context, 1920, 1080), true);
  assert.deepEqual(context.painted, [[canvas, 0, 0, 1920, 1080]]);
  assert.equal(frame.closedFrames, 1);
  assert.deepEqual(upscaler.status(), { method: 'bicubic', from: 540, to: 1080, gpuMs: 1, exact: true, reason: 'not-animation' });
});

test('animation goes through Anime4K once its shader is there', async () => {
  const { upscaler, context, gl } = setUp();
  const loading = upscaler.setAnimation(true);
  upscaler.draw(sample(), context, 1920, 1080);
  assert.equal(upscaler.status().reason, 'loading');
  await loading;
  gl.calls.draws = 0;
  upscaler.draw(sample(), context, 1920, 1080);
  assert.equal(upscaler.status().method, 'anime4k');
  assert.equal(gl.calls.draws, 6, 'five passes and the one that draws the result');
});

test('a GPU too slow for Anime4K goes back to bicubic for good', async () => {
  const { upscaler, context, gl } = setUp({ gpuNs: (ANIME4K_BUDGET_MS + 5) * 1e6 });
  await upscaler.setAnimation(true);
  for (let i = 0; i < 12; i++) upscaler.draw(sample(), context, 1920, 1080);
  assert.equal(upscaler.status().method, 'bicubic');
  assert.equal(upscaler.status().reason, 'slow');
  assert.equal(gl.calls.deletedPrograms, 5, 'what Anime4K held on the GPU is given back');
  await upscaler.setAnimation(true);
  upscaler.draw(sample(), context, 1920, 1080);
  assert.equal(upscaler.status().method, 'bicubic');
});

test('a GPU that cannot run Anime4K gets bicubic: no float textures, or a shader it refuses', async () => {
  await quietly(async () => {
    for (const options of [{ floats: false }, { linkOk: code => !code.includes('hook()') }]) {
      const { upscaler, context } = setUp(options);
      await upscaler.setAnimation(true);
      assert.equal(upscaler.draw(sample(), context, 1920, 1080), true);
      assert.equal(upscaler.status().method, 'bicubic');
      assert.equal(upscaler.status().reason, 'unsupported');
    }
  });
});

test('without a GPU timer only some frames are waited for', () => {
  const { upscaler, context, gl } = setUp({ timer: false });
  for (let i = 0; i < 30; i++) upscaler.draw(sample(), context, 1920, 1080);
  assert.equal(gl.calls.reads, 4, 'two frames, before and after each');
  assert.equal(upscaler.status().exact, false);
  assert.ok(upscaler.status().gpuMs >= 0);
});

test('the player draws the frame itself when the upscaler cannot', async () => {
  await quietly(() => {
    const context = { drawImage() { assert.fail('nothing to paint'); } };
    const none = setUp({ gl: null }).upscaler;
    assert.equal(none.draw(sample(), context, 1920, 1080), false);
    assert.deepEqual(none.outputSize(960, 540), { width: 960, height: 540 }, 'and the canvas stays the size of the stream');
    assert.equal(none.status().reason, 'failed');

    const { upscaler, gl, listeners } = setUp();
    assert.equal(upscaler.draw(sample(1920, 1080), context, 1920, 1080), false, 'already full size');
    assert.equal(upscaler.draw(sample(960, 540, { rotation: 90 }), context, 1920, 1080), false, 'turned on its side');
    assert.equal(upscaler.status().reason, 'skipped');
    gl.lost = true;
    assert.equal(upscaler.draw(sample(), context, 1920, 1080), false);
    listeners.webglcontextlost({ preventDefault() {} });
    assert.equal(upscaler.status().method, 'bicubic');
    assert.equal(upscaler.draw(sample(), context, 1920, 1080), false);
    assert.equal(upscaler.status().reason, 'failed');
  });
});

test('a frame whose pixels are not quite square is uploaded at its real size and still enlarged', () => {
  const { upscaler } = setUp();
  // Plex sends 720x404 to be shown as 720x405. Chrome refuses an upload whose size is not the frame's own.
  assert.equal(upscaler.draw(sample(720, 405, { codedHeight: 404 }), { drawImage() {} }, 1920, 1080), true);
  assert.deepEqual([upscaler.source.w, upscaler.source.h], [720, 404]);
});

test('a GPU that comes back is used again', () => {
  const { upscaler, context, listeners } = setUp();
  listeners.webglcontextlost({ preventDefault() {} });
  assert.equal(upscaler.draw(sample(), context, 1920, 1080), false);
  listeners.webglcontextrestored();
  assert.equal(upscaler.draw(sample(), context, 1920, 1080), true);
});

test('the player paints through the upscaler, falls back to the frame, and buffers for the size of the stream', () => {
  const draws = [];
  const frame = timestamp => ({ timestamp, duration: 1 / 30, draw: (...args) => draws.push(args), close() {} });
  const player = Object.create(Player.prototype);
  let works = true;
  const upscaler = { draw: () => works, outputSize };
  Object.assign(player, { upscaler, quality: 'medium', videoTrack: {}, videoQueue: [frame(0), frame(1)], canvas: {}, context: {}, videoDropCount: 0, videoRenderCount: 0, firstVideoRendered: false });
  player.setVideoSize(960, 540);
  assert.deepEqual(player.canvas, { width: 1920, height: 1080 });
  assert.equal(player.videoQueueCapacity, 6, 'six frames of 540p, not the two that 1080p has room for');
  player.renderVideo(0);
  assert.equal(draws.length, 0);
  works = false;
  player.renderVideo(1);
  assert.deepEqual(draws, [[player.context, 0, 0, 1920, 1080]]);
  assert.equal(player.videoRenderCount, 2);
});

test('the setting is off unless this browser chose a stream size the servers have', () => {
  const storage = value => ({ getItem: key => (key === UPSCALE_STORAGE_KEY ? value : null) });
  assert.equal(readUpscale(storage(null)), 'off');
  assert.equal(readUpscale(storage('ultra')), 'off');
  assert.equal(readUpscale(storage('medium')), 'medium');
  assert.equal(readUpscale(null), 'off');
  assert.equal(readUpscale(storage('auto')), 'auto');
  assert.deepEqual(UPSCALE_SOURCES.filter(tier => tier !== 'auto').map(tier => QUALITY_TIERS[tier].height), [540, 720]);
});

test('animation is known by its genres', () => {
  for (const genres of [['Animation'], ['Comedy', 'Anime'], ['animated short']]) assert.equal(isAnimation(genres), true);
  for (const genres of [[], undefined, ['Drama', 'Action']]) assert.equal(isAnimation(genres), false);
});

test('the time for each frame is written out, with why it is not Anime4K', () => {
  const status = { method: 'anime4k', from: 540, to: 1080, gpuMs: 0.274, exact: true, reason: null };
  assert.equal(upscaleLabel(status), 'Anime4K 540p to 1080p · 0.27 ms GPU');
  assert.equal(describeUpscale({ ...status, method: 'bicubic', gpuMs: 12.34, exact: false, reason: 'slow' }), 'Bicubic 540p to 1080p · ~12.3 ms GPU per frame. Anime4K was too slow for this GPU.');
  assert.equal(upscaleLabel({ ...status, gpuMs: null }), 'Anime4K 540p to 1080p · measuring GPU');
  assert.equal(upscaleLabel({ method: 'off' }), '');
  assert.equal(describeUpscale(null), '');
});

test('the settings offer the toggle, and it sets the stream asked for', () => {
  const page = read('public/canvas2.html');
  assert.match(page, /<select id="gpuUpscale"[\s\S]*?value="off"[\s\S]*?value="medium">On, from a 540p[\s\S]*?value="high">On, from a 720p/);
  assert.match(page, /const chosenQuality = upscaleFrom === 'off' \? preferredQuality : upscaleFrom;/);
  assert.match(page, /upscaler = upscaleFrom !== 'off' && selection\.mode === 'canvas' && !musicPage \? new Upscaler\(\) : null/);
});
