// WebGL2 frame synthesizer: warps frame A and B along the flow field to time t,
// with occlusion weighting, "Nearest" hard selection, letterbox/fill fitting,
// and additive accumulation for motion blur.

const VS = `#version 300 es
in vec2 p; out vec2 vUv;
uniform vec2 uScale, uOff;
void main(){ vec2 uv = vec2(p.x*.5+.5, .5-p.y*.5); vUv = (uv - .5) * uScale + .5 + uOff; gl_Position = vec4(p,0.,1.); }`;

const FS = `#version 300 es
precision highp float;
uniform sampler2D uA, uB, uF, uC;
uniform float uT, uBeta, uGain;
uniform int uMode, uHard, uViz;
in vec2 vUv; out vec4 o;
vec3 hsv(float h, float s, float v){ vec3 k = clamp(abs(mod(h*6.+vec3(0.,4.,2.),6.)-3.)-1.,0.,1.); return v*mix(vec3(1.),k,s); }
void main(){
  if (vUv.x < 0. || vUv.y < 0. || vUv.x > 1. || vUv.y > 1.) { o = vec4(0.,0.,0.,1.); return; }
  vec3 col; vec4 f = vec4(0.);
  if (uMode == 0) col = texture(uA, vUv).rgb;
  else if (uMode == 1) col = mix(texture(uA, vUv).rgb, texture(uB, vUv).rgb, uHard == 1 ? step(.5, uT) : uT);
  else {
    f = texture(uF, vUv);
    vec2 pa = vUv + f.xy, pb = vUv + f.zw;
    vec3 a = texture(uA, pa).rgb, b = texture(uB, pb).rgb;
    float c0 = texture(uC, pa).x, c1 = texture(uC, pb).y;
    float w0 = (1.-uT)*(1.+uBeta*c0), w1 = uT*(1.+uBeta*c1);
    if (uHard == 1) { float k = step(w0, w1); w0 = 1.-k; w1 = k; }
    col = (a*w0 + b*w1)/max(w0+w1, 1e-5);
  }
  if (uViz == 1) {
    vec2 m = (f.zw - f.xy) * vec2(48., 27.);
    float mag = length(m);
    col = mix(col*.45, hsv(atan(m.y, m.x)/6.2831853+.5, clamp(mag*1.2,0.,1.), 1.), clamp(mag*1.5,0.,.85));
  }
  o = vec4(col * uGain, 1.);
}`;

export class Renderer {
  constructor(canvas) {
    this.c = canvas;
    const gl = this.gl = canvas.getContext('webgl2', { preserveDrawingBuffer: true, alpha: false, antialias: false, premultipliedAlpha: false });
    if (!gl) throw new Error('WebGL2 tidak tersedia di perangkat ini.');
    const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o)); return o; };
    const pr = gl.createProgram();
    gl.attachShader(pr, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(pr));
    gl.useProgram(pr);
    const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(pr, 'p'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const mk = () => {
      const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    };
    this.tex = [mk(), mk()]; this.texF = mk(); this.texC = mk();
    gl.bindTexture(gl.TEXTURE_2D, this.texF); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, 1, 1, 0, gl.RGBA, gl.FLOAT, new Float32Array(4));
    gl.bindTexture(gl.TEXTURE_2D, this.texC); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG16F, 1, 1, 0, gl.RG, gl.FLOAT, new Float32Array(2));
    this.u = {};
    for (const n of ['uA', 'uB', 'uF', 'uC', 'uT', 'uBeta', 'uGain', 'uMode', 'uHard', 'uViz', 'uScale', 'uOff']) this.u[n] = gl.getUniformLocation(pr, n);
    gl.uniform1i(this.u.uA, 0); gl.uniform1i(this.u.uB, 1); gl.uniform1i(this.u.uF, 2); gl.uniform1i(this.u.uC, 3);
    gl.uniform2f(this.u.uScale, 1, 1); gl.uniform2f(this.u.uOff, 0, 0);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    this.slot = [null, null];
    this.flowKey = null;
  }
  size(w, h) { if (this.c.width !== w) this.c.width = w; if (this.c.height !== h) this.c.height = h; }
  /** fit: 'contain' (letterbox) or 'cover' (fill & crop). */
  fit(srcW, srcH, mode) {
    const ca = this.c.width / this.c.height, sa = srcW / srcH;
    let sx = 1, sy = 1;
    if (mode === 'cover') { if (sa > ca) sx = ca / sa; else sy = sa / ca; }
    else { if (sa > ca) sy = sa / ca; else sx = ca / sa; }
    this.gl.uniform2f(this.u.uScale, sx, sy);
  }
  upload(slot, src, key) {
    const gl = this.gl; gl.bindTexture(gl.TEXTURE_2D, this.tex[slot]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
    this.slot[slot] = key;
  }
  setFlow(key, fl, t, gw, gh) {
    if (this.flowKey === key) return;
    this.flowKey = key;
    const n = fl.bw * fl.bh, g = new Float32Array(n * 4), c = new Float32Array(n * 2), u = 1 - t;
    for (let i = 0; i < n; i++) {
      const ax = fl.f01x[i], ay = fl.f01y[i], bx = fl.f10x[i], by = fl.f10y[i];
      g[i * 4] = (-u * t * ax + t * t * bx) / gw;
      g[i * 4 + 1] = (-u * t * ay + t * t * by) / gh;
      g[i * 4 + 2] = (u * u * ax - t * u * bx) / gw;
      g[i * 4 + 3] = (u * u * ay - t * u * by) / gh;
      c[i * 2] = fl.c0[i]; c[i * 2 + 1] = fl.c1[i];
    }
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.texF); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, fl.bw, fl.bh, 0, gl.RGBA, gl.FLOAT, g);
    gl.bindTexture(gl.TEXTURE_2D, this.texC); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG16F, fl.bw, fl.bh, 0, gl.RG, gl.FLOAT, c);
  }
  _bind(a, b) {
    const gl = this.gl;
    gl.viewport(0, 0, this.c.width, this.c.height);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.tex[a]);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.tex[b]);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this.texF);
    gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, this.texC);
  }
  /** mode: 0 copy A, 1 blend, 2 flow */
  draw(a, b, mode, t, { hard = false, viz = false, gain = 1 } = {}) {
    const gl = this.gl;
    this._bind(a, b);
    gl.uniform1f(this.u.uT, t); gl.uniform1f(this.u.uBeta, 0.8); gl.uniform1f(this.u.uGain, gain);
    gl.uniform1i(this.u.uMode, mode); gl.uniform1i(this.u.uHard, hard ? 1 : 0); gl.uniform1i(this.u.uViz, viz ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  beginAccum() { const gl = this.gl; gl.viewport(0, 0, this.c.width, this.c.height); gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT); gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE); }
  endAccum() { this.gl.disable(this.gl.BLEND); }
}
