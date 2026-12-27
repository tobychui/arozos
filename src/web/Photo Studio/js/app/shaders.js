/*
    Photo Studio - programs of the graphics card

    Buffers hold colours that are not multiplied with their alpha. Every
    pass reads whole texels: a sampler s comes with an offset oS that turns
    the pixel being drawn into the texel of that buffer.
*/

import { MODE_IDS } from "../core/blend.js";

export const VS = `#version 300 es
void main() { vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`;

const MIXED = `// text in documents with a colour profile mixes its edges at a gamma of 1.45, like the format's own program does
uniform bool gam;
vec3 up(vec3 c) { return pow(mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)), vec3(1.0 / 1.45)); }
vec3 dn(vec3 c) { c = pow(max(c, 0.0), vec3(1.45)); return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }
vec3 mixed(vec3 a, vec3 b, float t) { return gam && t > 0.0 && t < 1.0 ? dn(mix(up(a), up(b), t)) : mix(a, b, t); }
`;
const H = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D; precision highp sampler3D; precision highp usampler2D;
#define AT(s, o) texelFetch(s, ivec2(gl_FragCoord.xy) + o, 0)
out vec4 O;
float lum(vec3 c) { return dot(c, vec3(0.3, 0.59, 0.11)); }
float rnd(ivec2 p) { uint h = uint(p.x + 40000) * 0x9e3779b9u ^ uint(p.y + 40000) * 0x85ebca6bu; h ^= h >> 13; h *= 0xc2b2ae35u; h ^= h >> 16; h *= 0x27d4eb2fu; h ^= h >> 15; return float(h >> 8) / 16777216.0; }
`;

const id = function (k) { return MODE_IDS.indexOf(k); };
export function modeId(k) { const i = MODE_IDS.indexOf(k); return i < 0 ? 0 : i; }
const chan = function (body) { return "for (int i = 0; i < 3; i++) { float x = b[i], y = s[i]; r[i] = " + body + "; } return r;"; };
const BLEND = `
float burn(float b, float s) { return b >= 1.0 ? 1.0 : s <= 0.0 ? 0.0 : 1.0 - min(1.0, (1.0 - b) / s); }
float dodge(float b, float s) { return b <= 0.0 ? 0.0 : s >= 1.0 ? 1.0 : min(1.0, b / (1.0 - s)); }
float hard(float b, float s) { return s <= 0.5 ? 2.0 * b * s : 1.0 - 2.0 * (1.0 - b) * (1.0 - s); }
float soft(float b, float s) { return s <= 0.5 ? b - (1.0 - 2.0 * s) * b * (1.0 - b) : b + (2.0 * s - 1.0) * ((b <= 0.25 ? ((16.0 * b - 12.0) * b + 4.0) * b : sqrt(b)) - b); }
vec3 setL(vec3 c, float l) { c += l - lum(c); float n = min(c.r, min(c.g, c.b)), x = max(c.r, max(c.g, c.b)); if (n < 0.0) { c = l + (c - l) * l / max(l - n, 1e-6); } if (x > 1.0) { c = l + (c - l) * (1.0 - l) / max(x - l, 1e-6); } return c; }
float S(vec3 c) { return max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b)); }
vec3 setS(vec3 c, float s) { float n = min(c.r, min(c.g, c.b)), d = S(c); return d > 1e-6 ? (c - n) * s / d : vec3(0.0); }
vec3 blend(int m, vec3 b, vec3 s) {
    vec3 r = s;
    switch (m) {
        case ${id("dark")}: return min(b, s);
        case ${id("lite")}: return max(b, s);
        case ${id("mul ")}: return b * s;
        case ${id("scrn")}: return b + s - b * s;
        case ${id("idiv")}: ${chan("burn(x, y)")}
        case ${id("div ")}: ${chan("dodge(x, y)")}
        case ${id("lbrn")}: return max(vec3(0.0), b + s - 1.0);
        case ${id("lddg")}: return min(vec3(1.0), b + s);
        case ${id("over")}: ${chan("hard(y, x)")}
        case ${id("hLit")}: ${chan("hard(x, y)")}
        case ${id("sLit")}: ${chan("soft(x, y)")}
        case ${id("vLit")}: ${chan("y <= 0.5 ? burn(x, 2.0 * y) : dodge(x, 2.0 * y - 1.0)")}
        case ${id("lLit")}: return clamp(b + 2.0 * s - 1.0, 0.0, 1.0);
        case ${id("pLit")}: ${chan("y <= 0.5 ? min(x, 2.0 * y) : max(x, 2.0 * y - 1.0)")}
        case ${id("hMix")}: ${chan("x + y >= 0.99999 ? 1.0 : 0.0")}
        case ${id("diff")}: return abs(b - s);
        case ${id("smud")}: return b + s - 2.0 * b * s;
        case ${id("fsub")}: return max(vec3(0.0), b - s);
        case ${id("fdiv")}: ${chan("y <= 0.0 ? (x <= 0.0 ? 0.0 : 1.0) : min(1.0, x / y)")}
        case ${id("hue ")}: return setL(setS(s, S(b)), lum(b));
        case ${id("sat ")}: return setL(setS(b, S(s)), lum(b));
        case ${id("colr")}: return setL(s, lum(b));
        case ${id("lum ")}: return setL(b, lum(s));
        case ${id("dkCl")}: return lum(s) < lum(b) ? s : b;
        case ${id("lgCl")}: return lum(s) > lum(b) ? s : b;
    }
    return s;
}
// for some modes the fill opacity changes the colour, not the cover
vec3 thin(int m, vec3 s, inout float a, float fo) {
    if (fo >= 1.0) { return s; }
    if (m == ${id("idiv")} || m == ${id("lbrn")}) { return mix(vec3(1.0), s, fo); }
    if (m == ${id("div ")} || m == ${id("lddg")} || m == ${id("diff")}) { return s * fo; }
    if (m == ${id("vLit")} || m == ${id("lLit")} || m == ${id("hMix")}) { return mix(vec3(0.5), s, fo); }
    a *= fo; return s;
}
${MIXED}vec4 lay(int m, vec4 b, vec3 s, float a, ivec2 p) {
    if (m == ${id("diss")}) { a = rnd(p) < a ? 1.0 : 0.0; }
    float ar = a + b.a - a * b.a;
    if (ar <= 0.0) { return vec4(0.0); }
    vec3 c = b.a > 0.0 ? mix(s, blend(m, b.rgb, s), b.a) : s;
    return vec4(mixed(b.rgb, c, a / ar), ar);
}
float ramp(float v, vec4 e) { return v < e.x || v > e.w ? 0.0 : min(e.y > e.x ? clamp((v - e.x) / (e.y - e.x), 0.0, 1.0) : 1.0, e.w > e.z ? clamp((e.w - v) / (e.w - e.z), 0.0, 1.0) : 1.0); }
`;

export const FS = {
    // one tile of a layer, one texel for one pixel
    tile: H + "uniform sampler2D uS; uniform ivec2 oS; void main() { O = AT(uS, oS); }",
    tileU: H + "uniform usampler2D uS; uniform ivec2 oS; void main() { O = vec4(AT(uS, oS)) / 65535.0; }",
    // a tile made smaller, colours weighted with alpha
    less: H + "uniform sampler2D uS; uniform int n; uniform bool one; void main() { ivec2 p = ivec2(gl_FragCoord.xy) * n; vec4 s = vec4(0.0); for (int y = 0; y < n; y++) { for (int x = 0; x < n; x++) { vec4 c = texelFetch(uS, p + ivec2(x, y), 0); if (!one) { c.rgb *= c.a; } s += c; } } s /= float(n * n); O = one ? s : s.a > 0.0 ? vec4(s.rgb / s.a, s.a) : vec4(0.0); }",
    lessU: H + "uniform usampler2D uS; uniform int n; uniform bool one; void main() { ivec2 p = ivec2(gl_FragCoord.xy) * n; vec4 s = vec4(0.0); for (int y = 0; y < n; y++) { for (int x = 0; x < n; x++) { vec4 c = vec4(texelFetch(uS, p + ivec2(x, y), 0)) / 65535.0; if (!one) { c.rgb *= c.a; } s += c; } } s /= float(n * n); O = one ? s : s.a > 0.0 ? vec4(s.rgb / s.a, s.a) : vec4(0.0); }",
    copy: H + "uniform sampler2D uS; uniform ivec2 oS; void main() { O = AT(uS, oS); }",
    // clipped layers are laid on the solid colours of their base, whose alpha is put back after
    solid: H + "uniform sampler2D uS; uniform ivec2 oS; void main() { O = vec4(AT(uS, oS).rgb, 1.0); }",
    back: H + "uniform sampler2D uB, uS; uniform ivec2 oB, oS; void main() { O = vec4(AT(uS, oS).rgb, AT(uB, oB).a); }",
    // alpha times masks
    mask: H + "uniform sampler2D uS, uM, uV; uniform ivec2 oS, oM, oV; uniform bool hasM, hasV; uniform float den; void main() { O = AT(uS, oS); if (hasM) { O.a *= 1.0 - (1.0 - AT(uM, oM).r) * den; } if (hasV) { O.a *= AT(uV, oV).r; } }",
    // the main blend: source over backdrop. solid: the source covers everything
    blend: H + BLEND + `
uniform sampler2D uB, uS; uniform ivec2 oB, oS, org; uniform int mode; uniform float op, fo; uniform bool solid, hasIf; uniform vec4 bif[8];
void main() {
    vec4 b = AT(uB, oB), s = AT(uS, oS); float a = solid ? 1.0 : s.a; vec3 c = thin(mode, s.rgb, a, fo); a *= op;
    if (hasIf) { a *= ramp(lum(s.rgb), bif[0]) * ramp(s.r, bif[2]) * ramp(s.g, bif[4]) * ramp(s.b, bif[6]); if (b.a > 0.0) { a *= ramp(lum(b.rgb), bif[1]) * ramp(b.r, bif[3]) * ramp(b.g, bif[5]) * ramp(b.b, bif[7]); } }
    O = lay(mode, b, c, a, ivec2(gl_FragCoord.xy) + org);
}`,
    // from one picture to another, as far as the shape says
    lerp: H + MIXED + "uniform sampler2D uB, uS, uA; uniform ivec2 oB, oS, oA; uniform float op; uniform bool hasA; void main() { vec4 b = AT(uB, oB), s = AT(uS, oS); float t = op * (hasA ? AT(uA, oA).a : 1.0), a = mix(b.a, s.a, t); O = a > 0.0 ? vec4(mixed(b.rgb, s.rgb, s.a * t / a), a) : vec4(0.0); }",
    adjust: H + BLEND + `
uniform sampler2D uB, uM, uT; uniform sampler3D uC; uniform ivec2 oB, oM, org; uniform int kind, mode, n; uniform float op; uniform bool stepped;
vec3 cube(vec3 c) {
    vec3 p = clamp(c, 0.0, 1.0) * float(n - 1); ivec3 i = min(ivec3(p), ivec3(n - 2)); vec3 f = p - vec3(i); ivec3 u, v; vec3 w;
    if (f.r > f.g) { if (f.g > f.b) { u = ivec3(1, 0, 0); v = ivec3(1, 1, 0); w = f.rgb; } else if (f.r > f.b) { u = ivec3(1, 0, 0); v = ivec3(1, 0, 1); w = f.rbg; } else { u = ivec3(0, 0, 1); v = ivec3(1, 0, 1); w = f.brg; } }
    else if (f.b > f.g) { u = ivec3(0, 0, 1); v = ivec3(0, 1, 1); w = f.bgr; } else if (f.b > f.r) { u = ivec3(0, 1, 0); v = ivec3(0, 1, 1); w = f.gbr; } else { u = ivec3(0, 1, 0); v = ivec3(1, 1, 0); w = f.grb; }
    return (1.0 - w.x) * texelFetch(uC, i, 0).rgb + (w.x - w.y) * texelFetch(uC, i + u, 0).rgb + (w.y - w.z) * texelFetch(uC, i + v, 0).rgb + w.z * texelFetch(uC, i + 1, 0).rgb;
}
vec3 look(float v) { float x = clamp(v, 0.0, 1.0) * float(n - 1); int i = int(x); vec3 a = texelFetch(uT, ivec2(stepped ? int(x + 0.5) : i, 0), 0).rgb; return stepped ? a : mix(a, texelFetch(uT, ivec2(min(i + 1, n - 1), 0), 0).rgb, x - float(i)); }
void main() {
    vec4 b = AT(uB, oB); vec3 c = kind == 0 ? vec3(look(b.r).r, look(b.g).g, look(b.b).b) : kind == 1 ? look(lum(b.rgb)) : cube(b.rgb);
    float a = op * AT(uM, oM).a; if (mode == 1) { a = rnd(ivec2(gl_FragCoord.xy) + org) < a ? 1.0 : 0.0; }
    O = vec4(mix(b.rgb, blend(mode, b.rgb, c), a), b.a);
}`,
    // plain colour, gradient or pattern; q turns pixels into document places
    fill: H + `
uniform int kind, type; uniform vec4 col, ends; uniform vec3 q; uniform sampler2D uT; uniform vec4 pat; uniform bool dith;
void main() {
    vec2 p = gl_FragCoord.xy * q.z + q.xy;
    if (kind == 0) { O = col; return; }
    if (kind == 2) { vec2 u = (p - pat.xy) / pat.z, s = vec2(textureSize(uT, 0)); if (q.z / pat.z > 1.01 || pat.z != 1.0) { vec4 c = textureLod(uT, u / s, max(0.0, log2(q.z / pat.z))); O = c.a > 0.0 ? vec4(c.rgb / c.a, c.a) : vec4(0.0); } else { ivec2 i = ivec2(floor(u)), n = textureSize(uT, 0); i = ((i % n) + n) % n; vec4 c = texelFetch(uT, i, 0); O = c.a > 0.0 ? vec4(c.rgb / c.a, c.a) : vec4(0.0); } return; }
    vec2 d = ends.zw - ends.xy, r = p - ends.xy; float n = max(dot(d, d), 1e-9), t = dot(r, d) / n;
    if (type == 1) { t = length(r) / sqrt(n); } else if (type == 2) { t = fract((atan(r.y, r.x) - atan(d.y, d.x)) / 6.283185307); } else if (type == 3) { t = abs(t); } else if (type == 4) { t = abs(t) + abs(dot(vec2(r.y, -r.x), d) / n); }
    float x = clamp(t, 0.0, 1.0) * 1023.0; int i = int(x); O = mix(texelFetch(uT, ivec2(i, 0), 0), texelFetch(uT, ivec2(min(1023, i + 1), 0), 0), x - float(i));
    if (dith) { O.rgb = clamp(O.rgb + (rnd(ivec2(floor(p)))- 0.5) / 255.0, 0.0, 1.0); }
}`,
    // the shape of a layer: its alpha, in the red channel, moved and turned around when asked
    shape: H + "uniform sampler2D uS; uniform ivec2 oS; uniform bool inv; void main() { ivec2 p = ivec2(gl_FragCoord.xy) + oS, n = textureSize(uS, 0); float a = p.x < 0 || p.y < 0 || p.x >= n.x || p.y >= n.y ? 0.0 : texelFetch(uS, p, 0).a; O = vec4(inv ? 1.0 - a : a); }",
    blur: H + "uniform sampler2D uS; uniform vec2 d, sz; uniform float sigma; uniform int r; uniform float tri; float wt(float i) { return tri > 0.0 ? max(0.0, 1.0 - i / tri) : exp(-i * i / (2.0 * sigma * sigma)); } void main() { vec2 p = gl_FragCoord.xy / sz; float w = 1.0; vec4 s = texture(uS, p); for (int i = 1; i <= r; i += 2) { float a = wt(float(i)), b = wt(float(i + 1)), k = a + b; if (k <= 0.0) { break; } float x = float(i) + b / k; s += k * (texture(uS, p + d * x) + texture(uS, p - d * x)); w += 2.0 * k; } O = s / w; }",
    size: H + "uniform sampler2D uS; uniform vec2 k; void main() { O = texture(uS, gl_FragCoord.xy * k); }",
    // distances: nearest place inside (xy) and outside (zw) the shape
    seed: H + "uniform sampler2D uS; void main() { ivec2 p = ivec2(gl_FragCoord.xy); float a = texelFetch(uS, p, 0).r; O = vec4(a > 0.02 ? vec2(p) : vec2(-9999.0), a < 0.98 ? vec2(p) : vec2(-9999.0)); }",
    jump: H + `
uniform sampler2D uS, uA; uniform int k;
void main() {
    ivec2 p = ivec2(gl_FragCoord.xy), n = textureSize(uS, 0); vec4 b = vec4(-9999.0); float d = 1e9, e = 1e9;
    for (int y = -1; y <= 1; y++) { for (int x = -1; x <= 1; x++) {
        ivec2 q = p + ivec2(x, y) * k; if (q.x < 0 || q.y < 0 || q.x >= n.x || q.y >= n.y) { continue; }
        vec4 s = texelFetch(uS, q, 0);
        if (s.x > -9000.0) { float v = distance(s.xy, vec2(p)) + 0.5 - texelFetch(uA, ivec2(s.xy), 0).r; if (v < d) { d = v; b.xy = s.xy; } }
        if (s.z > -9000.0) { float v = distance(s.zw, vec2(p)) + texelFetch(uA, ivec2(s.zw), 0).r - 0.5; if (v < e) { e = v; b.zw = s.zw; } }
    } }
    O = b;
}`,
    dist: H + "uniform sampler2D uS, uA; void main() { ivec2 p = ivec2(gl_FragCoord.xy); vec4 s = texelFetch(uS, p, 0); float a = texelFetch(uA, p, 0).r; O = vec4(a >= 0.5 ? (s.z < -9000.0 ? -9999.0 : -(distance(s.zw, vec2(p)) + texelFetch(uA, ivec2(s.zw), 0).r - 0.5)) : (s.x < -9000.0 ? 9999.0 : distance(s.xy, vec2(p)) + 0.5 - texelFetch(uA, ivec2(s.xy), 0).r)); }",
    // cover from a distance: 1 where it is below lo or above hi
    band: H + "uniform sampler2D uS; uniform ivec2 oS; uniform float at; uniform bool above; void main() { float d = AT(uS, oS).r; O = vec4(clamp(above ? d - at + 0.5 : at - d + 0.5, 0.0, 1.0)); }",
    // cover -> colour: through range, contour and noise, painted with a colour or a gradient, or over a filled buffer
    paint: H + `
uniform sampler2D uS, uK, uG, uP; uniform ivec2 oS, oP, org; uniform bool inv, hasK, hasG, hasP; uniform float range, op, noise; uniform vec4 col;
void main() {
    float a = AT(uS, oS).r; if (inv) { a = 1.0 - a; } a = clamp(a / range, 0.0, 1.0);
    if (hasK) { a = texture(uK, vec2((a * 255.0 + 0.5) / 256.0, 0.5)).r; }
    vec4 c = col; if (hasG) { c = texelFetch(uG, ivec2(int((1.0 - a) * 1023.0), 0), 0); a = a > 0.0 ? 1.0 : 0.0; } if (hasP) { c = AT(uP, oP); }
    if (noise > 0.0) { a = mix(a, a * 2.0 * rnd(ivec2(gl_FragCoord.xy) + org), noise); }
    O = vec4(c.rgb, clamp(a, 0.0, 1.0) * c.a * op);
}`,
    satin: H + "uniform sampler2D uS; uniform vec2 sz, d; uniform vec4 col; uniform bool inv, hasK; uniform sampler2D uK; uniform ivec2 oS; void main() { vec2 p = (gl_FragCoord.xy + vec2(oS)); float v = abs(texture(uS, (p + d) / sz).r - texture(uS, (p - d) / sz).r); if (hasK) { v = texture(uK, vec2(v, 0.5)).r; } O = vec4(col.rgb, col.a * (inv ? 1.0 - v : v)); }",
    // light on a relief; part 1: bright side, 2: dark side
    bevel: H + `
uniform sampler2D uS, uK; uniform ivec2 oS; uniform vec3 light; uniform float depth; uniform int part; uniform vec4 col; uniform bool hasK;
float h(int x, int y) { return AT(uS, oS + ivec2(x, y)).r; }
void main() {
    float dx = (h(1, -1) + 2.0 * h(1, 0) + h(1, 1) - h(-1, -1) - 2.0 * h(-1, 0) - h(-1, 1)) / 8.0, dy = (h(-1, 1) + 2.0 * h(0, 1) + h(1, 1) - h(-1, -1) - 2.0 * h(0, -1) - h(1, -1)) / 8.0;
    float l = dot(normalize(vec3(-dx * depth, -dy * depth, 1.0)), light), v = part == 1 ? (l - light.z) / max(1.0 - light.z, 1e-3) : (light.z - l) / max(light.z, 0.2);
    v = clamp(v, 0.0, 1.0); if (hasK) { v = texture(uK, vec2(v, 0.5)).r; } O = vec4(col.rgb, col.a * v);
}`,
    relief: H + "uniform sampler2D uS; uniform ivec2 oS; uniform float size; uniform int kind; void main() { float d = AT(uS, oS).r; float v = kind == 0 ? clamp(-d / size, 0.0, 1.0) : kind == 1 ? clamp(1.0 - d / size, 0.0, 1.0) : kind == 2 ? clamp(0.5 - d / size, 0.0, 1.0) : 1.0 - abs(clamp(d / size * 2.0, -1.0, 1.0)); if (kind == 3) { v = 1.0 - v; } O = vec4(v); }",
    // what goes on the screen: channels, masks shown as a colour, a single mask in grey
    veil: H + "uniform sampler2D uB, uM; uniform ivec2 oB, oM; uniform vec4 col; uniform bool inv; void main() { vec4 b = AT(uB, oB); float m = AT(uM, oM).r; if (inv) { m = 1.0 - m; } m *= col.a; float a = b.a + m - b.a * m; O = a > 0.0 ? vec4((b.rgb * b.a * (1.0 - m) + col.rgb * m) / a, a) : vec4(0.0); }",
    show: H + "uniform sampler2D uB; uniform ivec2 oB; uniform ivec3 ch; uniform bool grey, cms; uniform mat3 pm; uniform sampler2D uC; vec3 at(float x) { x = clamp(x, 0.0, 1.0) * 1023.0; int i = min(int(x), 1022); return mix(texelFetch(uC, ivec2(i, 0), 0).rgb, texelFetch(uC, ivec2(i + 1, 0), 0).rgb, x - float(i)); } void main() { vec4 b = AT(uB, oB); if (grey) { O = vec4(b.rrr, 1.0); return; } if (cms) { vec3 l = clamp(pm * vec3(at(b.r).r, at(b.g).g, at(b.b).b), 0.0, 1.0); b.rgb = mix(1.055 * pow(l, vec3(1.0 / 2.4)) - 0.055, l * 12.92, lessThanEqual(l, vec3(0.0031308))); } int n = ch.r + ch.g + ch.b; O = n == 3 ? b : n == 1 ? vec4(vec3(dot(b.rgb, vec3(ch))), b.a) : vec4(b.rgb * vec3(ch), b.a); }",
    // the picture of a layer that is being transformed; m takes document places to the picture
    bend: H + "uniform sampler2D uS; uniform mat3 m; uniform vec3 q; uniform vec2 sz; uniform bool near; void main() { vec3 p = m * vec3(gl_FragCoord.xy * q.z + q.xy, 1.0); vec2 u = p.xy / p.z; if (p.z <= 0.0) { O = vec4(0.0); return; } vec2 e = near ? step(vec2(0.0), u) * step(u, sz) : clamp(u + 0.5, 0.0, 1.0) * clamp(sz - u + 0.5, 0.0, 1.0); vec4 c = near ? texelFetch(uS, ivec2(clamp(u, vec2(0.0), sz - 1.0)), 0) : texture(uS, clamp(u, vec2(0.5), sz - 0.5) / sz); c *= e.x * e.y; O = c.a > 0.0 ? vec4(c.rgb / c.a, c.a) : vec4(0.0); }",
    mesh: H + "uniform sampler2D uS; in vec2 uv; void main() { vec4 c = texture(uS, uv); O = c.a > 0.0 ? vec4(c.rgb / c.a, c.a) : vec4(0.0); }",
    premul: H + "uniform sampler2D uS; void main() { vec4 c = texelFetch(uS, ivec2(gl_FragCoord.xy), 0); O = vec4(c.rgb * c.a, c.a); }",
    // tiles of the finished picture on the screen
    screen: H + `
uniform sampler2D uS; uniform vec2 sz; uniform vec3 ca, cb; uniform float ck; uniform vec2 co; uniform bool near, grid; in vec2 uv; in vec2 dp; in vec2 sp;
void main() {
    vec4 c;
    // enlarged: square pixels whose borders are as soft as one pixel of the screen
    if (near) { vec2 u = uv - 0.5, f0 = floor(u), f = clamp((u - f0 - 0.5) / max(fwidth(uv), vec2(1e-5)) + 0.5, 0.0, 1.0); ivec2 i = ivec2(f0), n = ivec2(sz) - 1; vec4 s = vec4(0.0); for (int k = 0; k < 4; k++) { ivec2 e = ivec2(k & 1, k >> 1); vec4 t = texelFetch(uS, clamp(i + e, ivec2(0), n), 0); float w = (e.x == 1 ? f.x : 1.0 - f.x) * (e.y == 1 ? f.y : 1.0 - f.y); s += vec4(t.rgb * t.a, t.a) * w; } c = s.a > 0.0 ? vec4(s.rgb / s.a, s.a) : vec4(0.0); } else { c = texture(uS, uv / sz); if (c.a > 0.0 && c.a < 1.0) { vec2 u = uv - 0.5; ivec2 i = ivec2(floor(u)), n = ivec2(sz) - 1; vec2 f = u - vec2(i); vec4 s = vec4(0.0); for (int k = 0; k < 4; k++) { ivec2 e = ivec2(k & 1, k >> 1); vec4 t = texelFetch(uS, clamp(i + e, ivec2(0), n), 0); float w = (e.x == 1 ? f.x : 1.0 - f.x) * (e.y == 1 ? f.y : 1.0 - f.y); s += vec4(t.rgb * t.a, t.a) * w; } c = s.a > 0.0 ? vec4(s.rgb / s.a, s.a) : vec4(0.0); } }
    vec2 k = floor((sp - co) / ck); vec3 b = mod(k.x + k.y, 2.0) < 0.5 ? ca : cb; vec3 r = mix(b, c.rgb, c.a);
    if (grid) { vec2 g = fract(dp), w = fwidth(dp); if (g.x < w.x || g.y < w.y) { r = mix(r, vec3(lum(r) > 0.5 ? 0.25 : 0.75), 0.28); } }
    O = vec4(r, 1.0);
}`
};
export const VS_MESH = `#version 300 es
in vec2 p; in vec2 t; uniform vec4 q; out vec2 uv; void main() { uv = t; gl_Position = vec4(p * q.xy + q.zw, 0.0, 1.0); }`;
// corners of a tile in document places, then the view
export const VS_SCREEN = `#version 300 es
uniform vec4 box; uniform vec4 tex; uniform mat3 view; uniform vec2 scr; out vec2 uv; out vec2 dp; out vec2 sp;
void main() { vec2 c = vec2(gl_VertexID & 1, gl_VertexID >> 1); dp = box.xy + box.zw * c; uv = tex.xy + tex.zw * c; vec3 s = view * vec3(dp, 1.0); sp = s.xy; gl_Position = vec4(s.x / scr.x * 2.0 - 1.0, 1.0 - s.y / scr.y * 2.0, 0.0, 1.0); }`;
