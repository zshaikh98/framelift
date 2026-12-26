// Enlarges decoded video frames on the GPU before the player paints them.
//
// It draws on a WebGL canvas of its own and copies the result into the player's canvas. When it cannot draw a
// frame (no WebGL2, a lost context, an odd frame) it says so, and the player draws that frame the way it always did.
//
// Animation goes through Anime4K, a small neural network; everything else, and any GPU too slow for that network,
// gets a bicubic stretch, which is sharper than the browser's own.

export const OUTPUT_WIDTH = 1920;
export const OUTPUT_HEIGHT = 1080;
const ANIME4K_URL = '/vendor/anime4k/Anime4K_Upscale_CNN_x2_S.glsl';
// Half of a frame's time at 30 fps, which leaves the rest for decoding and for the car's own screen.
export const ANIME4K_BUDGET_MS = 16;
const SAMPLES = 60;
const SAMPLES_TO_JUDGE = 8;
// Without a GPU timer, waiting for the GPU is the only measure, and waiting on every frame would slow playback.
const FRAMES_BETWEEN_WAITS = 15;

const VERTEX = `#version 300 es
uniform float flip; out vec2 uv;
void main() { vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); uv = vec2(p.x, mix(p.y, 1. - p.y, flip)); gl_Position = vec4(p * 2. - 1., 0, 1); }`;
const COPY = `#version 300 es
precision highp float; in vec2 uv; out vec4 color; uniform sampler2D image;
void main() { color = vec4(texture(image, uv).rgb, 1); }`;
// Catmull-Rom: weighs the 4x4 source pixels around each point.
const BICUBIC = `#version 300 es
precision highp float; in vec2 uv; out vec4 color; uniform sampler2D image;
vec4 weights(float f) { return vec4(((-.5*f + 1.)*f - .5)*f, (1.5*f - 2.5)*f*f + 1., ((-1.5*f + 2.)*f + .5)*f, (.5*f - .5)*f*f); }
void main() {
  ivec2 size = textureSize(image, 0); vec2 p = uv * vec2(size) - .5, base = floor(p);
  vec4 x = weights(p.x - base.x), y = weights(p.y - base.y); vec3 sum = vec3(0);
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++)
    sum += x[i] * y[j] * texelFetch(image, clamp(ivec2(base) + ivec2(i - 1, j - 1), ivec2(0), size - 1), 0).rgb;
  color = vec4(sum, 1);
}`;

// The largest size inside 1080p with the same shape. A picture already that big is left alone.
export function outputSize(width, height) {
  const scale = Math.min(OUTPUT_WIDTH / width, OUTPUT_HEIGHT / height);
  if (!(scale > 1) || !Number.isFinite(scale)) return { width, height };
  return { width: Math.round(width * scale / 2) * 2, height: Math.round(height * scale / 2) * 2 };
}

// Anime4K is published as a file for the mpv player: a list of passes, each with "//!" lines that name the
// textures it reads (BIND), the one it writes (SAVE) and that one's size (WIDTH, HEIGHT).
export function parsePasses(text) {
  return text.split(/^(?=\/\/!DESC)/m).slice(1).map((block) => {
    const pass = { bind: [], code: block.replace(/^\/\/!.*$/gm, '') };
    for (const [, key, value] of block.matchAll(/^\/\/!(\w+) (.+)$/gm)) {
      if (key === 'BIND') pass.bind.push(value.trim());
      else pass[key.toLowerCase()] = value.trim();
    }
    return pass;
  });
}
// A size is written like "MAIN.w" or "conv2d_last_tf.w 2 *": numbers first, then what to do with them.
export function sizeOf(expression, textures) {
  const stack = [];
  for (const token of expression.split(/\s+/)) {
    if (token === '*') stack.push(stack.pop() * stack.pop());
    else if (/^[\d.]+$/.test(token)) stack.push(Number(token));
    else { const [name, side] = token.split('.'); stack.push(textures[name][side]); }
  }
  return stack[0];
}

export class Upscaler {
  constructor({ canvas = document.createElement('canvas'), fetchFn = (...args) => fetch(...args) } = {}) {
    this.canvas = canvas;
    this.fetchFn = fetchFn;
    this.animation = false;
    this.anime4kSource = null;
    this.anime4kProblem = null; // 'slow' or 'unsupported', once known
    this.failed = false;
    this.skipped = false; // the last frame needed no upscaling, or was turned or mirrored
    this.method = 'off';
    this.from = null;
    this.to = null;
    this.gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, powerPreference: 'high-performance' });
    if (!this.gl) { this.failed = true; return; }
    canvas.addEventListener('webglcontextlost', (event) => { event.preventDefault(); this.failed = true; });
    canvas.addEventListener('webglcontextrestored', () => this.start());
    this.start();
  }

  // Everything that lives on the GPU, made at the start and again if the browser takes the GPU away and gives it back.
  start() {
    this.source = null;
    this.network = null;
    this.queries = [];
    this.resetTimes();
    try {
      const { gl } = this;
      this.canTimeGpu = gl.getExtension('EXT_disjoint_timer_query_webgl2');
      this.canUseFloats = !!gl.getExtension('EXT_color_buffer_float');
      this.copy = this.program(COPY);
      this.bicubic = this.program(BICUBIC);
      this.failed = false;
    } catch (error) { this.fail(error); }
  }

  fail(error) {
    this.failed = true;
    this.method = 'off';
    console.warn('GPU upscaling is off:', error.message);
  }

  resetTimes() { this.times = []; this.frames = 0; }

  // Until this is said, frames get the bicubic stretch.
  setAnimation(animation) {
    this.animation = animation;
    if (!animation || this.anime4kSource || this.failed) return Promise.resolve();
    return this.fetchFn(ANIME4K_URL).then((response) => {
      if (!response.ok) throw new Error(`Anime4K: ${response.status}`);
      return response.text();
    }).then((text) => { this.anime4kSource = text; }).catch((error) => {
      this.anime4kProblem = 'unsupported';
      console.warn('Anime4K could not be loaded:', error.message);
    });
  }

  outputSize(width, height) { return this.failed ? { width, height } : outputSize(width, height); }

  // Paint one decoded frame into the player's canvas. False when the player has to draw it itself.
  draw(sample, context, width, height) {
    this.skipped = !(width > sample.displayWidth) || !!sample.rotation || !!sample.flip;
    if (this.failed || this.skipped) {
      this.method = 'off';
      return false;
    }
    let frame = null;
    try {
      frame = sample.toVideoFrame();
      // The GPU takes the pixels the frame has. That can differ from the size it is shown at: Plex sends 720x404 to be
      // shown as 720x405, and a DVD's pixels are not square. Enlarging to the output size sets the right shape.
      this.prepare(frame.visibleRect.width, frame.visibleRect.height, width, height);
      const network = this.chooseNetwork();
      const method = network ? 'anime4k' : 'bicubic';
      if (method !== this.method) { this.method = method; this.resetTimes(); }
      this.measure(method, () => this.render(frame, network));
      if (this.checkErrors) {
        this.checkErrors = false;
        const code = this.gl.getError();
        if (code && !this.gl.isContextLost()) throw new Error(`WebGL error ${code}`);
      }
      if (this.gl.isContextLost()) return false;
      context.drawImage(this.canvas, 0, 0, width, height);
      return true;
    } catch (error) {
      this.fail(error);
      return false;
    } finally { frame?.close(); }
  }

  prepare(fromWidth, fromHeight, toWidth, toHeight) {
    const { gl } = this;
    if (this.canvas.width !== toWidth) this.canvas.width = toWidth;
    if (this.canvas.height !== toHeight) this.canvas.height = toHeight;
    this.to = toHeight;
    this.from = fromHeight;
    if (this.source?.w === fromWidth && this.source.h === fromHeight) return;
    if (this.source) gl.deleteTexture(this.source.texture);
    this.dropNetwork();
    this.source = this.texture(fromWidth, fromHeight, gl.RGBA8, gl.LINEAR);
    this.checkErrors = true;
  }

  chooseNetwork() {
    if (!this.animation || this.anime4kProblem || !this.anime4kSource) return null;
    if (!this.canUseFloats) { this.anime4kProblem = 'unsupported'; return null; }
    if (!this.network) {
      try {
        this.network = this.buildNetwork(this.anime4kSource, this.source);
        this.checkErrors = true;
      } catch (error) {
        this.anime4kProblem = 'unsupported';
        console.warn('Anime4K does not run on this GPU:', error.message);
      }
    }
    return this.network;
  }

  render(frame, network) {
    const { gl, source } = this;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, source.texture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, source.w, source.h, gl.RGBA, gl.UNSIGNED_BYTE, frame);
    let picture = source;
    if (network) {
      for (const { program, bind, target } of network.passes) this.pass(program, bind.map(name => network.textures[name]), target);
      picture = network.textures.RESULT;
    }
    this.pass(picture.w < this.canvas.width ? this.bicubic : this.copy, [picture], null);
  }

  // Run one shader over the whole of its target; no target means the canvas.
  pass(program, inputs, target) {
    const { gl } = this;
    gl.useProgram(program.handle);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target?.framebuffer ?? null);
    gl.viewport(0, 0, target?.w ?? this.canvas.width, target?.h ?? this.canvas.height);
    inputs.forEach((input, unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, input.texture);
      gl.uniform1i(program.samplers[unit], unit);
    });
    gl.uniform1f(program.flip, target ? 0 : 1); // a canvas has its first row at the bottom
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  buildNetwork(text, main) {
    const { gl } = this;
    const network = { textures: { MAIN: main }, passes: [] };
    try {
      for (const { bind, code, save, width, height } of parsePasses(text)) {
        const helpers = bind.map((name) => {
          const { w, h } = network.textures[name];
          return `uniform sampler2D ${name};
#define ${name}_pos uv
#define ${name}_size vec2(${w}.0, ${h}.0)
#define ${name}_pt (1.0 / ${name}_size)
#define ${name}_tex(p) texture(${name}, p)
#define ${name}_texOff(d) texture(${name}, uv + ${name}_pt * (d))`;
        }).join('\n');
        const program = this.program(`#version 300 es\nprecision highp float; precision highp sampler2D; in vec2 uv; out vec4 color;\n${helpers}\n${code}\nvoid main() { color = hook(); }`, bind);
        const name = save === 'MAIN' ? 'RESULT' : save; // the last pass reads MAIN and replaces it
        const target = this.texture(sizeOf(width, network.textures), sizeOf(height, network.textures), gl.RGBA16F, name === 'RESULT' ? gl.LINEAR : gl.NEAREST);
        network.textures[name] = target;
        target.framebuffer = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target.texture, 0);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error(`no framebuffer for ${name}`);
        network.passes.push({ program, bind, target });
      }
      if (!network.textures.RESULT) throw new Error('the shader file has no final pass');
      return network;
    } catch (error) {
      this.network = network;
      this.dropNetwork();
      throw error;
    }
  }

  dropNetwork() {
    const { gl, network } = this;
    this.network = null;
    for (const { program, target } of network?.passes || []) {
      gl.deleteProgram(program.handle);
      gl.deleteFramebuffer(target.framebuffer);
      gl.deleteTexture(target.texture);
    }
  }

  program(fragment, samplers = ['image']) {
    const { gl } = this;
    const handle = gl.createProgram();
    for (const [type, code] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, code);
      gl.compileShader(shader);
      gl.attachShader(handle, shader);
      gl.deleteShader(shader); // goes when the program does
    }
    gl.linkProgram(handle);
    if (!gl.getProgramParameter(handle, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(handle) || 'a shader did not compile');
    return { handle, flip: gl.getUniformLocation(handle, 'flip'), samplers: samplers.map(name => gl.getUniformLocation(handle, name)) };
  }

  texture(w, h, format, filter) {
    const { gl } = this;
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return { texture, w, h };
  }

  // How long the GPU takes over a frame, from upload to finished picture. The GPU works after the calls return, so
  // the page's clock cannot see it: ask the GPU's timer, whose answers come a few frames later.
  measure(method, work) {
    const { gl, canTimeGpu: timer } = this;
    this.frames += 1;
    if (timer) {
      const query = gl.createQuery();
      gl.beginQuery(timer.TIME_ELAPSED_EXT, query);
      try { work(); } finally { gl.endQuery(timer.TIME_ELAPSED_EXT); }
      this.queries.push({ query, method });
      this.collect(timer);
      return;
    }
    const waited = this.frames % FRAMES_BETWEEN_WAITS === 0;
    if (waited) this.waitForGpu(); // so only this frame's work is timed
    const startedAt = performance.now();
    work();
    if (waited) { this.waitForGpu(); this.record(method, performance.now() - startedAt); }
  }

  // Reading a pixel back is the one call that returns only when the GPU is done.
  waitForGpu() { this.gl.readPixels(0, 0, 1, 1, this.gl.RGBA, this.gl.UNSIGNED_BYTE, new Uint8Array(4)); }

  collect(timer) {
    const { gl } = this;
    const disturbed = gl.getParameter(timer.GPU_DISJOINT_EXT);
    while (this.queries.length && gl.getQueryParameter(this.queries[0].query, gl.QUERY_RESULT_AVAILABLE)) {
      const { query, method } = this.queries.shift();
      if (!disturbed) this.record(method, gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6);
      gl.deleteQuery(query);
    }
  }

  record(method, ms) {
    if (method !== this.method) return; // from before a change of method
    this.times.push(ms);
    if (this.times.length > SAMPLES) this.times.shift();
    if (method === 'anime4k' && this.times.length >= SAMPLES_TO_JUDGE && this.gpuMs > ANIME4K_BUDGET_MS) {
      this.anime4kProblem = 'slow';
      this.dropNetwork();
    }
  }

  // The median, so that one slow frame does not move it.
  get gpuMs() {
    if (!this.times?.length) return null;
    return [...this.times].sort((a, b) => a - b)[Math.floor(this.times.length / 2)];
  }

  status() {
    const { method, from, to, gpuMs } = this;
    const reason = method === 'off' ? (this.failed ? 'failed' : this.skipped ? 'skipped' : null)
      : method === 'anime4k' ? null
        : !this.animation ? 'not-animation' : this.anime4kProblem || 'loading';
    return { method, from, to, gpuMs, exact: !!this.canTimeGpu, reason };
  }

  destroy() { this.failed = true; this.gl?.getExtension('WEBGL_lose_context')?.loseContext(); }
}
