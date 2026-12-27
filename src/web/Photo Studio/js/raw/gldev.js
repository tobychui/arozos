/*
    Photo Studio - the raw window on the graphics card

    Only the part that is shown goes to the card, from the reduced copy that
    fits the zoom. The same steps make the final picture, tile by tile:

      take    colours of the camera at the right place -> balanced linear sRGB
      calm    noise, four rounds with growing reach
      soft    a blurred copy of the brightness, for sharpening and texture
      tone    everything else, up to the values of the screen
*/

import { tones, SIZE } from "./look.js";

const H = "#version 300 es\nprecision highp float; precision highp int; precision highp usampler2D; precision highp sampler3D; out vec4 O;\n";
const VS = "#version 300 es\nvoid main() { vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }";
// where a place of the finished picture comes from, in pixels of the level
const WHERE = `
uniform vec2 at, mid, half0, full; uniform vec4 rot; uniform float dist, zoom0;
vec2 from(vec2 o) { vec2 d = o - half0; return mid + vec2(d.x * rot.x + d.y * rot.y, d.x * rot.z + d.y * rot.w); }
vec2 bend(vec2 p, float ca) { vec2 c = full * 0.5, q = (p - c); float r = dot(q, q) / dot(c, c); return c + q * (1.0 + dist * r) * zoom0 * ca; }
`;
const FS = {
    take: H + WHERE + `
uniform usampler2D uS; uniform ivec2 so, sz; uniform vec3 mul, gain; uniform mat3 M; uniform bool raw, plainly; uniform vec4 ca; uniform vec2 vig;
vec3 tex(ivec2 p) { return vec3(texelFetch(uS, clamp(p - so, ivec2(0), sz - 1), 0).rgb) / 65535.0; }
vec4 cub(float t) { float a = t * t, b = a * t; return vec4(-0.5 * b + a - 0.5 * t, 1.5 * b - 2.5 * a + 1.0, -1.5 * b + 2.0 * a + 0.5 * t, 0.5 * b - 0.5 * a); }
vec3 smp(vec2 p) { p -= 0.5; ivec2 i = ivec2(floor(p)); vec2 f = p - vec2(i); vec4 wx = cub(f.x), wy = cub(f.y); vec3 s = vec3(0.0); for (int y = 0; y < 4; y++) { vec3 r = vec3(0.0); for (int x = 0; x < 4; x++) { r += tex(i + ivec2(x - 1, y - 1)) * wx[x]; } s += r * wy[y]; } return clamp(s, 0.0, 1.0); }
vec3 lin(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), c)); }
void main() {
    vec2 o = gl_FragCoord.xy + at, p = from(o); vec3 c;
    vec2 q = bend(p, 1.0);
    if (plainly) { c = tex(ivec2(floor(q))); } else if (ca.x != 1.0 || ca.y != 1.0) { c = vec3(smp(bend(p, ca.x)).r, smp(q).g, smp(bend(p, ca.y)).b); } else { c = smp(q); }
    float in0 = p.x < 0.0 || p.y < 0.0 || p.x > full.x || p.y > full.y ? 0.0 : 1.0;
    if (raw) {
        // where the sensor was full, the colours that were not say how bright it is
        vec3 f = smoothstep(vec3(0.92), vec3(0.99), c); c *= mul; float w = dot(1.0 - f, vec3(1.0)), top = max(c.r, max(c.g, c.b)), e = w > 0.01 ? dot(c, 1.0 - f) / w : top; e = mix(e, top, smoothstep(2.0, 3.0, dot(f, vec3(1.0)))); c = mix(c, max(c, vec3(e)), f);
    } else { c = lin(c) * mul; }
    c = M * c * gain;
    vec2 v = (q - full * 0.5) / (length(full) * 0.5); float r = dot(v, v); c *= exp2(vig.x * 2.0 * pow(r, vig.y));
    O = vec4(c, in0);
}`,
    // brightness and two colour differences, evenly visible steps
    split: H + "uniform sampler2D uS; vec3 g(vec3 c) { return sign(c) * pow(abs(c), vec3(1.0 / 2.2)); } void main() { vec4 t = texelFetch(uS, ivec2(gl_FragCoord.xy), 0); vec3 c = g(t.rgb); float y = dot(c, vec3(0.25, 0.6, 0.15)); O = vec4(y, c.r - y, c.b - y, t.a); }",
    calm: H + `
uniform sampler2D uS; uniform int step0; uniform vec2 sig, keep;
void main() {
    ivec2 p = ivec2(gl_FragCoord.xy), n = textureSize(uS, 0) - 1; vec4 c = texelFetch(uS, p, 0), s = vec4(0.0); float wl = 0.0, wc = 0.0; const float K[3] = float[3](0.375, 0.25, 0.0625);
    for (int y = -2; y <= 2; y++) { for (int x = -2; x <= 2; x++) { vec4 t = texelFetch(uS, clamp(p + ivec2(x, y) * step0, ivec2(0), n), 0); float k = K[abs(x)] * K[abs(y)], dy = (t.x - c.x), dc = dot(t.yz - c.yz, t.yz - c.yz);
        float a = k * exp(-dy * dy / (sig.x * sig.x + 1e-9) - dc / (sig.y * sig.y * 16.0 + 1e-4)), b = k * exp(-dc / (sig.y * sig.y + 1e-9) - dy * dy / (sig.y * sig.y * 9.0 + 2e-4)); s.x += t.x * a; wl += a; s.yz += t.yz * b; wc += b; } }
    O = vec4(sig.x > 0.0 ? mix(s.x / wl, c.x, keep.x) : c.x, sig.y > 0.0 ? mix(s.yz / wc, c.yz, keep.y) : c.yz, c.a);
}`,
    soft: H + "uniform sampler2D uS; uniform ivec2 dir; uniform float r; uniform int n; void main() { ivec2 p = ivec2(gl_FragCoord.xy), m = textureSize(uS, 0) - 1; float s = 0.0, w = 0.0; for (int i = -n; i <= n; i++) { float k = exp(-float(i * i) / (2.0 * r * r)); s += texelFetch(uS, clamp(p + dir * i, ivec2(0), m), 0).x * k; w += k; } O = vec4(s / w, 0.0, 0.0, 1.0); }",
    tone: H + WHERE + `
uniform sampler2D uS, uF, uT, uG, uC; uniform sampler3D uL;
uniform bool raw; uniform float ev, shoulder; uniform vec4 loc; // highlights, shadows, clarity, dehaze
uniform vec4 shp; // amount, detail, mask, texture
uniform vec2 vs; uniform vec3 hsl[8]; uniform float mixg[8]; uniform bool gray, bands; uniform vec4 split; uniform float bal;
uniform vec4 fxv, fxg; uniform vec2 osz; uniform float unit; uniform vec4 lut; uniform int clip;
const vec3 LU = vec3(0.2126, 0.7152, 0.0722);
vec3 g(vec3 c) { return sign(c) * pow(abs(c), vec3(1.0 / 2.2)); }
vec3 enc(vec3 c) { c = max(c, vec3(0.0)); return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c)); }
vec3 roll(vec3 x) { float t = mix(1.0, 0.62, clamp((shoulder - 1.0) * 1.2, 0.0, 1.0)); if (t >= 0.999) { return x; } vec3 y = t + (1.0 - t) * (1.0 - exp(-max(x - t, vec3(0.0)) / (1.0 - t))) / (1.0 - exp(-(shoulder - t) / (1.0 - t))); return mix(x, y, step(vec3(t), x)); }
vec4 tab(float v) { float f = clamp(v, 0.0, 1.0) * ${SIZE - 1}.0; int i = int(f); return mix(texelFetch(uT, ivec2(i, 0), 0), texelFetch(uT, ivec2(min(i + 1, ${SIZE - 1}), 0), 0), f - float(i)); }
float h21(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float noise(vec2 p) { vec2 i = floor(p), f = p - i; f = f * f * (3.0 - 2.0 * f); return mix(mix(h21(i), h21(i + vec2(1, 0)), f.x), mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), f.x), f.y); }
vec3 hue(float h) { return clamp(abs(fract(h + vec3(0.0, 2.0, 1.0) / 3.0) * 6.0 - 3.0) - 1.0, 0.0, 1.0); }
vec3 lf(vec3 i) { return texelFetch(uL, ivec3(i), 0).rgb; }
vec3 tetra(vec3 c) { vec3 p = clamp(c, 0.0, 1.0) * (lut.y - 1.0), b = min(floor(p), vec3(lut.y - 2.0)), f = p - b; vec3 A = lf(b), Z = lf(b + 1.0);
    if (f.r > f.g) { if (f.g > f.b) { return (1.0 - f.r) * A + (f.r - f.g) * lf(b + vec3(1, 0, 0)) + (f.g - f.b) * lf(b + vec3(1, 1, 0)) + f.b * Z; } if (f.r > f.b) { return (1.0 - f.r) * A + (f.r - f.b) * lf(b + vec3(1, 0, 0)) + (f.b - f.g) * lf(b + vec3(1, 0, 1)) + f.g * Z; } return (1.0 - f.b) * A + (f.b - f.r) * lf(b + vec3(0, 0, 1)) + (f.r - f.g) * lf(b + vec3(1, 0, 1)) + f.g * Z; }
    if (f.b > f.g) { return (1.0 - f.b) * A + (f.b - f.g) * lf(b + vec3(0, 0, 1)) + (f.g - f.r) * lf(b + vec3(0, 1, 1)) + f.r * Z; } if (f.b > f.r) { return (1.0 - f.g) * A + (f.g - f.b) * lf(b + vec3(0, 1, 0)) + (f.b - f.r) * lf(b + vec3(0, 1, 1)) + f.r * Z; } return (1.0 - f.g) * A + (f.g - f.r) * lf(b + vec3(0, 1, 0)) + (f.r - f.b) * lf(b + vec3(1, 1, 0)) + f.b * Z; }
void main() {
    ivec2 px = ivec2(gl_FragCoord.xy); vec4 t = texelFetch(uS, px, 0); vec2 o = gl_FragCoord.xy + at; float y = t.x;
    vec2 F = texelFetch(uF, px, 0).xy;
    if (shp.x > 0.0) { float d = y - F.x, e = 1.0; if (shp.z > 0.0) { float gx = texelFetch(uF, min(px + ivec2(1, 0), textureSize(uF, 0) - 1), 0).x - texelFetch(uF, max(px - ivec2(1, 0), ivec2(0)), 0).x, gy = texelFetch(uF, min(px + ivec2(0, 1), textureSize(uF, 0) - 1), 0).x - texelFetch(uF, max(px - ivec2(0, 1), ivec2(0)), 0).x; e = smoothstep(shp.z * 0.02, shp.z * 0.09 + 0.001, length(vec2(gx, gy))); } float lim = mix(0.03, 0.35, shp.y); d = d * shp.x; d = d / (1.0 + abs(d) / lim); y += d * e; }
    if (shp.w != 0.0) { float d = t.x - texelFetch(uC, px, 0).x; y += d * shp.w * 1.1 * exp(-abs(d) * 9.0); }
    vec3 c = vec3(y + t.y, 0.0, y + t.z); c.g = (y - 0.25 * c.r - 0.15 * c.b) / 0.6; c = sign(c) * pow(abs(c), vec3(2.2));
    // light and shadow of the area
    float L = max(dot(c, LU), 1e-6), l = log2(L), l0 = l - ev; vec2 ab = texture(uG, bend(from(o), 1.0) / full).rg; float a = ab.x * l0 + ab.y + ev, b = a + 2.5, d = l - a, n = 0.0;
    if (loc.x != 0.0) { n += loc.x * (loc.x < 0.0 ? 1.9 : 1.1) * smoothstep(-0.6, 3.0, b); }
    if (loc.y != 0.0) { n += loc.y * (loc.y > 0.0 ? 2.1 : 1.6) * (1.0 - smoothstep(-4.6, 0.4, b)) * smoothstep(-11.0, -5.5, b); }
    if (loc.z != 0.0) { float w = exp(-b * b / 9.0); n += loc.z * 0.6 * w * d / (1.0 + abs(d) * 0.35); }
    c *= exp2(n);
    if (loc.w != 0.0) { float k = loc.w, haze = 0.11 * k; float m = min(c.r, min(c.g, c.b)); if (k > 0.0) { c = (c - haze * exp2(a + n) * 0.9 - haze * 0.25) / (1.0 - haze * 1.15); c *= exp2(k * 0.25); } else { c = mix(c, vec3(0.62), -k * 0.42); } }
    int hot = c.r > 1.0 || c.g > 1.0 || c.b > 1.0 ? 1 : 0;
    c = enc(clamp(roll(max(c, vec3(0.0))), 0.0, 1.0));
    c = vec3(tab(c.r).r, tab(c.g).g, tab(c.b).b);
    float Y = dot(c, LU), mx = max(c.r, max(c.g, c.b)), mn = min(c.r, min(c.g, c.b)), sat = mx - mn;
    if (bands && sat > 1e-4) {
        float h = mx == c.r ? (c.g - c.b) / sat : mx == c.g ? 2.0 + (c.b - c.r) / sat : 4.0 + (c.r - c.g) / sat; h = fract(h / 6.0) * 360.0;
        const float C[9] = float[9](0.0, 30.0, 60.0, 120.0, 180.0, 230.0, 275.0, 315.0, 360.0); int i = 0; for (int k = 1; k < 8; k++) { if (h >= C[k]) { i = k; } } int j = (i + 1) % 8; float f = smoothstep(0.0, 1.0, (h - C[i]) / (C[i + 1] - C[i]));
        vec3 q = mix(hsl[i], hsl[j], f); float sw = smoothstep(0.0, 0.12, sat / max(mx, 0.02));
        if (gray) { Y = clamp(Y * exp2(mix(mixg[i], mixg[j], f) * 1.6 * sw * min(1.0, sat / max(mx, 0.02) * 1.5)), 0.0, 1.0); } else {
            float nh = fract((h + q.x * 30.0) / 360.0); vec3 e = hue(nh); float s1 = sat * (q.y > 0.0 ? 1.0 + q.y * (1.0 - sat * 0.6) : 1.0 + q.y); vec3 u = mn + e * sat; u += Y - dot(u, LU); c = Y + (u - dot(u, LU)) * (s1 / sat); c *= exp2(q.z * 1.1 * sw); Y = dot(c, LU);
        }
    }
    if (gray) { c = vec3(Y); } else {
        if (vs.x != 0.0) { float s1 = (max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b))); float skin = smoothstep(0.0, 0.05, c.r - c.g) * smoothstep(0.0, 0.05, c.g - c.b); c = Y + (c - Y) * (1.0 + vs.x * (vs.x > 0.0 ? (1.0 - smoothstep(0.1, 0.85, s1)) * (1.0 - 0.5 * skin) * 0.9 : (1.0 - s1 * 0.5) * 0.9)); }
        c = Y + (c - Y) * (1.0 + vs.y * (vs.y > 0.0 ? 1.1 : 1.0));
    }
    c = clamp(c, 0.0, 1.0);
    if (split.y > 0.0 || split.w > 0.0) { float z = dot(c, LU), k = clamp(z + bal * 0.5, 0.0, 1.0), wh = smoothstep(0.25, 1.0, k) * split.y, wl = (1.0 - smoothstep(0.0, 0.75, k)) * split.w; vec3 e = hue(split.x), f = hue(split.z); c += ((e - dot(e, LU)) * wh + (f - dot(f, LU)) * wl) * 0.42 * (4.0 * z * (1.0 - z) * 0.8 + 0.2); c = clamp(c, 0.0, 1.0); }
    if (lut.x > 0.0) { vec3 i = c; if (lut.z > 0.0) { vec3 li = mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), c)); i = log2(1.0 + li * 63.0) / 6.0; } c = clamp(mix(c, tetra(i), lut.x), 0.0, 1.0); }
    if (fxv.x != 0.0) { vec2 q = (o / osz - 0.5) * 2.0; float asp = osz.x / osz.y, rd = fxv.z; vec2 e = q; if (rd > 0.0) { e = mix(q, asp > 1.0 ? q * vec2(asp, 1.0) / mix(1.0, sqrt((asp * asp + 1.0) * 0.5), 1.0) : q * vec2(1.0, 1.0 / asp) / sqrt((1.0 / (asp * asp) + 1.0) * 0.5), rd); } float pw = rd < 0.0 ? 2.0 - rd * 6.0 : 2.0, r = pow(pow(abs(e.x), pw) + pow(abs(e.y), pw), 1.0 / pw) / pow(2.0, 1.0 / pw), m = mix(0.15, 1.05, fxv.y), w = max(0.01, fxv.w * 0.9), k = smoothstep(m - w * 0.5, m + w * 0.5, r); if (fxv.x < 0.0) { c *= exp2(fxv.x * 3.0 * k); c = mix(c, c * (1.0 - k), max(0.0, -fxv.x - 0.6) * 1.2); } else { c = mix(c, vec3(1.0), fxv.x * k); } }
    if (fxg.x > 0.0) { vec2 q = o * unit / mix(0.9, 3.6, fxg.y); float z = noise(q) + (noise(q * 2.1 + 17.0) - 0.5) * fxg.z * 1.4 + (noise(q * 0.37 + 5.0) - 0.5) * fxg.z * 0.9 - 0.5, k = dot(c, LU); c = clamp(c + z * fxg.x * 0.5 * (0.35 + 2.6 * k * (1.0 - k)) * fxg.w, 0.0, 1.0); }
    if (clip != 0) { if ((clip & 1) != 0 && min(c.r, min(c.g, c.b)) <= 0.0015) { c = vec3(0.1, 0.25, 1.0); } if ((clip & 2) != 0 && max(c.r, max(c.g, c.b)) >= 0.9985) { c = vec3(1.0, 0.1, 0.1); } }
    O = vec4(c, t.a);
}`,
    show: H + "uniform sampler2D uS; uniform vec4 box; uniform vec2 dims; uniform vec3 back; uniform bool near; void main() { vec2 p = vec2(gl_FragCoord.x, dims.y - gl_FragCoord.y), q = (p - box.xy) / box.zw; if (q.x < 0.0 || q.y < 0.0 || q.x >= 1.0 || q.y >= 1.0) { O = vec4(back, 1.0); return; } vec2 n = vec2(textureSize(uS, 0)); vec4 c = near ? texelFetch(uS, ivec2(q * n), 0) : texture(uS, q); O = vec4(mix(back, c.rgb, c.a), 1.0); }"
};

export class Developer {
    constructor(canvas) {
        const gl = this.gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: "high-performance" });
        if (!gl || !(gl.getExtension("EXT_color_buffer_float") || gl.getExtension("EXT_color_buffer_half_float"))) { throw new Error("no-webgl"); }
        this.canvas = canvas; this.prog = {}; this.tex = {}; this.fine = !!gl.getExtension("EXT_color_buffer_float"); this.max = gl.getParameter(gl.MAX_TEXTURE_SIZE); this.lost = false;
        const me = this;
        canvas.addEventListener("webglcontextlost", function (e) { e.preventDefault(); me.lost = true; });
        canvas.addEventListener("webglcontextrestored", function () { me.lost = false; me.prog = {}; me.tex = {}; me.tkey = null; me.setup(); if (me.onrestore) { me.onrestore(); } });
        this.setup();
    }
    setup() { const gl = this.gl; gl.bindVertexArray(gl.createVertexArray()); gl.disable(gl.DITHER); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1); this.fb = gl.createFramebuffer(); this.none = this.table3(new Float32Array(24).map(function (v, i) { return [(i / 3 | 0) & 1, (i / 3 >> 1) & 1, (i / 3 >> 2) & 1][i % 3]; }), 2); this.lut = null; this.keys = {}; }
    dispose() { const e = this.gl.getExtension("WEBGL_lose_context"); if (e) { e.loseContext(); } }
    program(n) {
        if (this.prog[n]) { return this.prog[n]; }
        const gl = this.gl, id = gl.createProgram(), add = function (t, s) { const h = gl.createShader(t); gl.shaderSource(h, s); gl.compileShader(h); if (!gl.getShaderParameter(h, gl.COMPILE_STATUS) && !gl.isContextLost()) { throw new Error(n + ": " + gl.getShaderInfoLog(h)); } gl.attachShader(id, h); };
        add(gl.VERTEX_SHADER, VS); add(gl.FRAGMENT_SHADER, FS[n]); gl.linkProgram(id);
        if (!gl.getProgramParameter(id, gl.LINK_STATUS) && !gl.isContextLost()) { throw new Error(n + ": " + gl.getProgramInfoLog(id)); }
        const u = {}, k = gl.getProgramParameter(id, gl.ACTIVE_UNIFORMS) || 0;
        for (let i = 0; i < k; i++) { const a = gl.getActiveUniform(id, i), name = a.name.replace(/\[0\]$/, ""); u[name] = [gl.getUniformLocation(id, a.name), a.type, a.size]; }
        return this.prog[n] = { id: id, u: u };
    }
    table3(d, n) { const gl = this.gl, t = gl.createTexture(), q = new Float32Array(n * n * n * 4); for (let i = 0; i < n * n * n; i++) { q[i * 4] = d[i * 3]; q[i * 4 + 1] = d[i * 3 + 1]; q[i * 4 + 2] = d[i * 3 + 2]; q[i * 4 + 3] = 1; } gl.bindTexture(gl.TEXTURE_3D, t); gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA16F, n, n, n, 0, gl.RGBA, gl.FLOAT, q); this.how(gl.TEXTURE_3D, gl.NEAREST); return { t: t, three: true }; }
    how(t, f) { const gl = this.gl; gl.texParameteri(t, gl.TEXTURE_MIN_FILTER, f); gl.texParameteri(t, gl.TEXTURE_MAG_FILTER, f); gl.texParameteri(t, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(t, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE); if (t === gl.TEXTURE_3D) { gl.texParameteri(t, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE); } }
    // a target of the given size, kept under its name
    target(name, w, h, fine) {
        const gl = this.gl, f = fine && this.fine ? gl.RGBA32F : gl.RGBA16F, o = this.tex[name];
        if (o && o.w === w && o.h === h && o.f === f) { return o; }
        if (o) { gl.deleteTexture(o.t); }
        const t = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, t); gl.texStorage2D(gl.TEXTURE_2D, 1, f, w, h); this.how(gl.TEXTURE_2D, f === gl.RGBA32F ? gl.NEAREST : gl.LINEAR);
        return this.tex[name] = { t: t, w: w, h: h, f: f };
    }
    flat(name, w, h, fmt, from, type, d, f) { const gl = this.gl, o = this.tex[name]; if (o) { gl.deleteTexture(o.t); } const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texImage2D(gl.TEXTURE_2D, 0, fmt, w, h, 0, from, type, d); this.how(gl.TEXTURE_2D, f); return this.tex[name] = { t: t, w: w, h: h }; }
    run(n, out, u) {
        const gl = this.gl, p = this.program(n);
        gl.useProgram(p.id);
        if (out) { gl.bindFramebuffer(gl.FRAMEBUFFER, this.fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, out.t, 0); gl.viewport(0, 0, out.w, out.h); } else { gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, this.canvas.width, this.canvas.height); }
        let unit = 0;
        Object.keys(p.u).forEach(function (k) {
            const [at, type, size] = p.u[k], v = u[k];
            if (v === undefined) { throw new Error(n + " needs " + k); }
            if (v && v.t) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(v.three ? gl.TEXTURE_3D : gl.TEXTURE_2D, v.t); gl.uniform1i(at, unit++); return; }
            switch (type) {
            case gl.FLOAT: if (size > 1) { gl.uniform1fv(at, v); } else { gl.uniform1f(at, v); } break;
            case gl.FLOAT_VEC2: gl.uniform2fv(at, v); break;
            case gl.FLOAT_VEC3: gl.uniform3fv(at, v); break;
            case gl.FLOAT_VEC4: gl.uniform4fv(at, v); break;
            case gl.UNSIGNED_INT_SAMPLER_2D: break;
            case gl.INT_VEC2: gl.uniform2iv(at, v); break;
            case gl.FLOAT_MAT3: gl.uniformMatrix3fv(at, true, v); break;
            default: gl.uniform1i(at, v ? (v === true ? 1 : v) : 0);
            }
        });
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    setLut(l) { const gl = this.gl; if (this.lut) { gl.deleteTexture(this.lut.t); } this.lut = l ? this.table3(l.data, l.size) : null; if (this.lut) { this.lut.n = l.size; } }
    setGuide(d, w, h) { const gl = this.gl, q = new Float32Array(w * h * 4); for (let i = 0; i < w * h; i++) { q[i * 4] = d[i * 2]; q[i * 4 + 1] = d[i * 2 + 1]; } this.flat("guide", w, h, gl.RGBA16F, gl.RGBA, gl.FLOAT, q, gl.LINEAR); }

    /* One part of the finished picture. pic: { raw, w, h, levels[{w,h,d}], cam { matrix }, noise },
       p: settings, c: { mul, gain[3], ev, top, geo {cx, cy, w, h, m[4]} }, in full pixels:
       a place d from the middle of the result is at c + m * d of the source.
       level, r: the rectangle in pixels of the level. Returns the name of the target. */
    part(pic, p, c, level, r, o) {
        o = o || {};
        const gl = this.gl, lv = pic.levels[level], k = 1 / (1 << level), geo = c.geo, name = o.name || "view", m = o.margin === undefined ? 12 : o.margin;
        // some more on every side, for the steps that look at the neighbours
        const x = Math.floor(r.x) - m, y = Math.floor(r.y) - m, w = Math.ceil(r.w) + 2 * m, h = Math.ceil(r.h) + 2 * m, d = -p.lens.dist / 100 * 0.32, zoom = (d > 0 ? 1 / (1 + d) : 1) * 100 / p.lens.scale;
        const sx = lv.w / pic.w, sy = lv.h / pic.h, where = { at: [x, y], mid: [geo.cx * sx, geo.cy * sy], half0: [geo.w * sx / 2, geo.h * sy / 2], full: [lv.w, lv.h], rot: geo.m, dist: d, zoom0: zoom };
        const ca = [1 + p.lens.rc / 100 * 0.003, 1 + p.lens.by / 100 * 0.003], straight = !d && zoom === 1 && ca[0] === 1 && ca[1] === 1 && geo.m.every(function (v) { return Math.abs(v - Math.round(v)) < 1e-9; });
        // pixel on pixel: nothing has to be smoothed
        const u0 = 0.5 - where.half0[0], v0 = 0.5 - where.half0[1], ex = where.mid[0] + u0 * geo.m[0] + v0 * geo.m[1] - 0.5, ey = where.mid[1] + u0 * geo.m[2] + v0 * geo.m[3] - 0.5, plainly = straight && Math.abs(ex - Math.round(ex)) < 0.02 && Math.abs(ey - Math.round(ey)) < 0.02;
        // which part of the copy is needed
        let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
        const see = function (u, v) { const a = u - where.half0[0], b = v - where.half0[1], px = where.mid[0] + a * geo.m[0] + b * geo.m[1], py = where.mid[1] + a * geo.m[2] + b * geo.m[3], cx = lv.w / 2, cy = lv.h / 2, q = ((px - cx) * (px - cx) + (py - cy) * (py - cy)) / (cx * cx + cy * cy), f = (1 + d * q) * zoom, X = cx + (px - cx) * f, Y = cy + (py - cy) * f; x0 = Math.min(x0, X); x1 = Math.max(x1, X); y0 = Math.min(y0, Y); y1 = Math.max(y1, Y); };
        for (let i = 0; i <= 8; i++) { for (let j = 0; j <= 8; j++) { see(x + w * i / 8, y + h * j / 8); } }
        const pad = d ? 12 : 5;
        x0 = Math.max(0, Math.min(lv.w - 1, Math.floor(x0) - pad)); y0 = Math.max(0, Math.min(lv.h - 1, Math.floor(y0) - pad)); x1 = Math.max(x0 + 1, Math.min(lv.w, Math.ceil(x1) + pad)); y1 = Math.max(y0 + 1, Math.min(lv.h, Math.ceil(y1) + pad));
        const key = [level, x0, y0, x1, y1].join(), was = this.keys[name];
        if (!was || was.key !== key || was.d !== lv.d) {
            this.keys[name] = { key: key, d: lv.d };
            gl.pixelStorei(gl.UNPACK_ROW_LENGTH, lv.w); gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, x0); gl.pixelStorei(gl.UNPACK_SKIP_ROWS, y0);
            this.flat("src" + name, x1 - x0, y1 - y0, gl.RGB16UI, gl.RGB_INTEGER, gl.UNSIGNED_SHORT, lv.d, gl.NEAREST);
            gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0); gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0); gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
        }
        const tk = JSON.stringify([p.contrast, p.whites, p.blacks, p.pc, p.curve, p.pts, pic.raw]);
        if (this.tkey !== tk) { this.tkey = tk; this.flat("tone", SIZE, 1, gl.RGBA32F, gl.RGBA, gl.FLOAT, tones(p, pic.raw), gl.NEAREST); }
        const a = this.target("a" + name, w, h), b = this.target("b" + name, w, h);
        this.run("take", a, Object.assign({ uS: this.tex["src" + name], so: [x0, y0], sz: [x1 - x0, y1 - y0], mul: c.mul, gain: c.gain, M: [].concat.apply([], pic.cam.matrix), raw: pic.raw, plainly: plainly, ca: [ca[0], ca[1], 0, 0], vig: [p.lens.vig / 100, 0.6 + p.lens.mid / 100 * 2] }, where));
        this.run("split", b, { uS: a });
        let cur = b, other = a;
        const swap = function () { const t = cur; cur = other; other = t; }, nl = p.nl / 100, nc = p.nc / 100, bright = Math.pow(Math.max(0.05, c.ev), 1 / 2.2);
        if (nl > 0 || nc > 0) {
            for (let i = 0; i < 4; i++) { const s = (1 << i) * k; if (s < 0.5) { continue; } const f = 1 / Math.pow(2, i); this.run("calm", other, { uS: cur, step0: Math.round(s), sig: [nl > 0 ? (0.004 + pic.noise[0] * 3.2) * nl * bright * f : 0, nc > 0 ? (0.008 + pic.noise[1] * 5) * Math.min(2, nc * 2.4) * bright * Math.max(0.35, f) : 0], keep: [p.nlDetail / 100 * 0.3, p.ncDetail / 100 * 0.2] }); swap(); }
        }
        const blur = function (id, rad) { const q = this.target(id + "0" + name, w, h), z = this.target(id + name, w, h), n = Math.min(m, Math.ceil(rad * 3)); this.run("soft", q, { uS: cur, dir: [1, 0], r: rad, n: n }); this.run("soft", z, { uS: q, dir: [0, 1], r: rad, n: n }); return z; }.bind(this);
        const rs = p.radius * 0.85 * k, sharp = p.sharp > 0 && rs > 0.25 ? blur("f", rs) : null, rt = Math.max(0.7, 3 * k), tex = p.texture ? blur("c", rt) : null, L = this.lut && p.lut.name ? this.lut : null;
        const out = this.target("out" + name, w, h, o.fine), bands = p.gray || [p.hue, p.sat, p.lum].some(function (l) { return l.some(Boolean); }), hsl = [];
        for (let i = 0; i < 8; i++) { hsl.push(p.hue[i] / 100, p.sat[i] / 100, p.lum[i] / 100); }
        this.run("tone", out, Object.assign({
            uS: cur, uF: sharp || cur, uC: tex || cur, uT: this.tex.tone, uG: this.tex.guide, uL: L || this.none, raw: pic.raw, ev: Math.log2(c.ev), shoulder: Math.max(1, c.top),
            loc: [p.highlights / 100, p.shadows / 100, p.clarity / 100, p.dehaze / 100], shp: [sharp ? p.sharp / 100 * 2.2 : 0, p.detail / 100, p.mask / 100, tex ? p.texture / 100 : 0], vs: [p.vibrance / 100, p.saturation / 100],
            hsl: hsl, mixg: p.mix.map(function (v) { return v / 100; }), gray: p.gray, bands: bands, split: [p.split.hh / 360, p.split.hs / 100, p.split.sh / 360, p.split.ss / 100], bal: p.split.bal / 100,
            fxv: [p.fx.vig / 100, p.fx.mid / 100, p.fx.round / 100, p.fx.soft / 100], fxg: [p.fx.grain / 100, p.fx.size / 100, p.fx.rough / 100, Math.min(1, k * 1.6 + 0.2)], osz: [geo.w * sx, geo.h * sy], unit: 1 / k,
            lut: [L ? p.lut.amount / 100 : 0, L ? L.n : 2, p.lut.log ? 1 : 0, 0], clip: o.clip || 0
        }, where));
        return { t: out, m: m, w: w, h: h, x: x, y: y };
    }
    // the values of the last part without its margin, 0..1 RGBA floats
    read(q, w, h) { const gl = this.gl, d = new Float32Array(w * h * 4); gl.bindFramebuffer(gl.FRAMEBUFFER, this.fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, q.t.t, 0); gl.readPixels(q.m, q.m, w, h, gl.RGBA, gl.FLOAT, d); return d; }
    show(q, box, back, near) { this.run("show", null, { uS: q, box: box, dims: [this.canvas.width, this.canvas.height], back: back, near: near }); }
}
