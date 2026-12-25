// display.js - puts the emulated picture on the screen canvas. The machine's picture (text or graphics, at the mode's
// own size: 320×200, 720×400, ...) is drawn into `frame`, a 2D canvas that isn't on the page; the visible canvas
// shows it at any size with WebGL2:
//
//   scaling 'sharp'    (default) sharp bilinear: each picture pixel becomes the same size, its inside a whole number of
//                      device pixels wide and only its edge blended over one device pixel. No uneven pixel columns
//                      at factors like 2.7×, no blur.
//           'integer'  whole factors only (pixel-perfect), a black border around it; the 4:3 shape as close as whole
//                      factors allow.
//           'smooth'   plain bilinear filtering.
//   effect  'none', 'scanlines' (the dark gaps between a CRT's lines: one beam line per picture line, the look of a
//           15 kHz monitor; a VGA double-scans 200-line modes, but its gaps are too fine to show on most screens),
//           'crt' (scanlines, a slightly curved tube, an aperture grille, a little glow).
//
// The canvas is sized in device pixels, so the browser doesn't scale it again. Without WebGL2 the visible canvas
// falls back to 2D: the picture at its own size, scaled by CSS (pixelated, smooth below 2×).

const VERT = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = vec2(p.x, 1.0 - p.y); // row 0 of the picture at the top
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTex;
uniform vec2 uSrc;   // picture size in pixels
uniform vec2 uOut;   // the drawn rectangle in device pixels
uniform int uScale;  // 0 sharp, 1 integer, 2 smooth
uniform int uEffect; // 0 none, 1 scanlines, 2 crt
const float PI = 3.14159265;

vec3 fetch(vec2 uv) {
  if (uScale == 2) return texture(uTex, uv).rgb;
  // sharp bilinear: blend only across the last device pixel of each picture pixel
  vec2 texel = uv * uSrc;
  vec2 scale = max(uOut / uSrc, vec2(1.0));
  vec2 base = floor(texel), f = texel - base - 0.5;
  vec2 range = 0.5 - 0.5 / scale;
  vec2 g = (f - clamp(f, -range, range)) * scale + 0.5;
  return texture(uTex, (base + g) / uSrc).rgb;
}

// the beam's brightness across one picture line (w = 0..1); fades out when a line is under ~3 device pixels high
float beam(float w, float strength) {
  float px = uOut.y / uSrc.y;
  strength *= clamp((px - 1.5) / 2.0, 0.0, 1.0);
  float b = pow(sin(PI * w), 0.6);
  return mix(1.0 - strength, 1.0, b) * (1.0 + 0.35 * strength);
}
float lineAt(float y) { return fract(y * uSrc.y); }

void main() {
  vec2 uv = vUv;
  if (uEffect == 2) {
    // a slightly curved tube
    vec2 c = uv * 2.0 - 1.0;
    c *= 1.0 + vec2(0.025, 0.035) * c.yx * c.yx;
    uv = c * 0.5 + 0.5;
    if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) { outColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
  }
  vec3 col = fetch(uv);
  if (uEffect >= 1) col *= beam(lineAt(uv.y), uEffect == 2 ? 0.55 : 0.45);
  if (uEffect == 2) {
    // glow: a little of the neighbourhood, an aperture grille, darker corners
    vec2 o = 1.5 / uSrc;
    vec3 glow = (texture(uTex, uv + vec2(o.x, 0.0)).rgb + texture(uTex, uv - vec2(o.x, 0.0)).rgb
               + texture(uTex, uv + vec2(0.0, o.y)).rgb + texture(uTex, uv - vec2(0.0, o.y)).rgb) * 0.25;
    col += glow * 0.12;
    float m = mod(gl_FragCoord.x, 3.0);
    vec3 mask = m < 1.0 ? vec3(1.0, 0.8, 0.8) : m < 2.0 ? vec3(0.8, 1.0, 0.8) : vec3(0.8, 0.8, 1.0);
    if (uOut.x / uSrc.x >= 2.0) col *= mask * 1.1;
    vec2 v = uv * (1.0 - uv);
    col *= clamp(pow(v.x * v.y * 16.0, 0.12), 0.0, 1.0);
  }
  outColor = vec4(col, 1.0);
}`;

export const SCALINGS = ['sharp', 'integer', 'smooth'];
export const EFFECTS = ['none', 'scanlines', 'crt'];

/**
 * Whole factors (kx, ky) for a w×h picture shown 4:3 inside an W×H device-pixel box: the biggest picture whose shape
 * is close to 4:3 (each axis its own factor; text mode's 720×400 can't be exactly 4:3 with whole factors).
 * Returns null when not even 1×1 fits.
 */
export function integerFactors(w, h, W, H) {
  const ideal = (4 / 3) * (h / w); // pixel width / pixel height for a 4:3 picture
  let best = null, bestScore = 0;
  for (let kx = Math.floor(W / w); kx >= 1; kx--) {
    for (let ky = Math.max(1, Math.floor(kx / ideal) - 1); ky <= Math.ceil(kx / ideal) + 1; ky++) {
      if (ky * h > H) break;
      const err = Math.abs(Math.log((kx / ky) / ideal));
      const score = (kx * ky) / (1 + 8 * err);
      if (score > bestScore) { bestScore = score; best = [kx, ky]; }
    }
  }
  return best;
}

export class Display {
  /** canvas: the visible <canvas>. */
  constructor(canvas) {
    this.canvas = canvas;
    this.frame = document.createElement('canvas');
    this.frame.width = 720; this.frame.height = 400;
    this.fctx = this.frame.getContext('2d', { alpha: false, willReadFrequently: true });
    this.scaling = 'sharp'; this.effect = 'none';
    this.dirty = true; this.devW = 0; this.devH = 0;
    this.gl = null;
    try { this.initGl(); } catch { this.gl = null; }
    if (!this.gl) { this.ctx = canvas.getContext('2d', { alpha: false }); canvas.classList.add('fallback2d'); }
    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.lost = true; });
    canvas.addEventListener('webglcontextrestored', () => { this.lost = false; try { this.initGl(); } catch { /* stays black */ } this.dirty = true; this.draw(); });
    this.ro = null;
    this.observe(window);
  }

  get webgl() { return !!this.gl; }

  initGl() {
    const gl = this.canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: false, preserveDrawingBuffer: false });
    if (!gl) return;
    const shader = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, shader(gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, shader(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(p));
    gl.useProgram(p);
    this.u = Object.fromEntries(['uTex', 'uSrc', 'uOut', 'uScale', 'uEffect'].map((n) => [n, gl.getUniformLocation(p, n)]));
    gl.uniform1i(this.u.uTex, 0);
    this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    this.texW = 0; this.texH = 0;
    this.gl = gl;
  }

  /** Follow the canvas's size in `win` (the main window, or the screen window it moved to). */
  observe(win) {
    this.ro?.disconnect();
    this.win = win;
    this.ro = new win.ResizeObserver((entries) => {
      const e = entries[entries.length - 1];
      const dp = e.devicePixelContentBoxSize?.[0];
      const dpr = win.devicePixelRatio || 1;
      const w = dp ? dp.inlineSize : Math.round(e.contentRect.width * dpr), h = dp ? dp.blockSize : Math.round(e.contentRect.height * dpr);
      this.resized(w, h);
    });
    try { this.ro.observe(this.canvas, { box: 'device-pixel-content-box' }); } catch { this.ro.observe(this.canvas); }
  }

  resized(w, h) {
    if (!this.gl) { this.canvas.classList.toggle('smooth', this.scaling === 'smooth' || (this.canvas.clientWidth > 0 && this.canvas.clientWidth < this.frame.width * 2)); return; }
    if (w === this.devW && h === this.devH) return;
    this.devW = w; this.devH = h;
    this.draw();
  }

  /** The picture's size (the mode's size): resizes the frame. */
  setSize(width, height) {
    if (this.frame.width === width && this.frame.height === height) return;
    this.frame.width = width; this.frame.height = height;
    if (!this.gl) { this.canvas.width = width; this.canvas.height = height; this.resized(); }
  }
  get width() { return this.frame.width; }
  get height() { return this.frame.height; }
  createImageData(w, h) { return this.fctx.createImageData(w, h); }

  /** A new picture (ImageData at the frame's size). */
  present(img) {
    this.fctx.putImageData(img, 0, 0);
    if (!this.gl) { this.ctx.drawImage(this.frame, 0, 0); return; }
    this.img = img; this.dirty = true;
    this.draw();
  }

  setOptions({ scaling, effect }) {
    if (SCALINGS.includes(scaling)) this.scaling = scaling;
    if (EFFECTS.includes(effect)) this.effect = effect;
    if (this.gl) this.draw(); else this.resized();
  }

  draw() {
    const gl = this.gl;
    if (!gl || this.lost || !this.devW || !this.devH) return;
    const c = this.canvas;
    if (c.width !== this.devW || c.height !== this.devH) { c.width = this.devW; c.height = this.devH; }
    const w = this.frame.width, h = this.frame.height;
    if (this.dirty && this.img) {
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      if (this.texW !== w || this.texH !== h) { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.img.data); this.texW = w; this.texH = h; }
      else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, this.img.data);
      this.dirty = false;
    }
    // the drawn rectangle: all of the (4:3) canvas, or whole factors centred in it
    let rw = this.devW, rh = this.devH;
    const k = this.scaling === 'integer' && integerFactors(w, h, this.devW, this.devH);
    if (k) { rw = k[0] * w; rh = k[1] * h; }
    const x = (this.devW - rw) >> 1, y = (this.devH - rh) >> 1;
    gl.disable(gl.SCISSOR_TEST);
    gl.viewport(0, 0, this.devW, this.devH);
    gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.viewport(x, y, rw, rh);
    gl.uniform2f(this.u.uSrc, w, h);
    gl.uniform2f(this.u.uOut, rw, rh);
    gl.uniform1i(this.u.uScale, SCALINGS.indexOf(this.scaling));
    gl.uniform1i(this.u.uEffect, EFFECTS.indexOf(this.effect));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
