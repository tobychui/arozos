/*
    Cine Studio - reads the flattened image a layered document carries.

    In:  {id, format: "psd" | "ora", buffer}
    Out: {id, ok: true, result: {width, height, data (RGBA, 8 bit)}} or
         {id, ok: false, error}

    .psd and .psb files end with the picture of all layers together, which is
    all a video needs; OpenRaster files are zip files with a mergedimage.png.
*/
"use strict";

var MAX_PIXELS = 268435456;

self.onmessage = function (e) {
    var msg = e.data;
    new Promise(function (resolve) {
        resolve(msg.format === "ora" ? readOra(msg.buffer) : readPsd(msg.buffer));
    }).then(function (img) {
        self.postMessage({ id: msg.id, ok: true, result: img }, [img.data.buffer]);
    }).catch(function (err) {
        self.postMessage({ id: msg.id, ok: false, error: String(err && err.message ? err.message : err) });
    });
};

/* ---------- .psd / .psb ---------- */

function readPsd(buffer) {
    var b = new Uint8Array(buffer), v = new DataView(buffer);
    if (b.length < 30 || v.getUint32(0) !== 0x38425053) { throw new Error("This is not a PSD file"); }
    var big = v.getUint16(4) === 2, channels = v.getUint16(12), h = v.getUint32(14), w = v.getUint32(18), depth = v.getUint16(22), mode = v.getUint16(24);
    if (!w || !h || w * h > MAX_PIXELS || !channels || channels > 56) { throw new Error("The size of the image is not supported"); }
    if ([8, 16, 32].indexOf(depth) < 0) { throw new Error("Images with " + depth + " bits per channel are not supported"); }
    var wanted = { 1: 1, 2: 1, 3: 3, 4: 4, 8: 1 }[mode];
    if (!wanted || channels < wanted) { throw new Error("The color mode of the file is not supported"); }

    //Color data, image resources, then layers, each with its length in front
    var p = 26, palette = null, size = v.getUint32(p);
    if (mode === 2 && size >= 768) { palette = b.subarray(p + 4, p + 4 + 768); }
    p += 4 + size;
    p += 4 + v.getUint32(p);
    size = big ? v.getUint32(p) * 4294967296 + v.getUint32(p + 4) : v.getUint32(p);
    p += big ? 8 : 4;
    //A negative number of layers says that the next channel is the transparency
    var clear = false;
    if (size > (big ? 10 : 6)) { clear = v.getInt16(p + (big ? 8 : 4)) < 0; }
    p += size;

    var packed = v.getUint16(p), bytes = depth / 8, row = w * bytes, use = wanted + (clear && channels > wanted ? 1 : 0), planes = [], c, y;
    p += 2;
    if (packed === 0) {
        for (c = 0; c < use; c++) { planes.push(b.subarray(p, p + row * h)); p += row * h; }
    } else if (packed === 1) {
        var counts = p, wide = big ? 4 : 2;
        p += h * channels * wide;
        for (c = 0; c < use; c++) {
            var out = new Uint8Array(row * h);
            for (y = 0; y < h; y++) {
                var at = counts + (c * h + y) * wide, n = big ? v.getUint32(at) : v.getUint16(at);
                unpack(b, p, Math.min(b.length, p + n), out, y * row, (y + 1) * row);
                p += n;
            }
            planes.push(out);
        }
    } else { throw new Error("The file has no flattened image"); }

    var data = new Uint8ClampedArray(w * h * 4), alpha = use > wanted ? sample(planes[wanted], depth) : null, s = planes.slice(0, wanted).map(function (q) { return sample(q, depth); });
    for (var i = 0, o = 0; i < w * h; i++, o += 4) {
        var r, g, l;
        if (mode === 3) { r = s[0](i); g = s[1](i); l = s[2](i); }
        else if (mode === 4) { var k = s[3](i) / 255; r = s[0](i) * k; g = s[1](i) * k; l = s[2](i) * k; }
        else if (palette) { var q = s[0](i); r = palette[q]; g = palette[q + 256]; l = palette[q + 512]; }
        else { r = g = l = s[0](i); }
        var a = alpha ? alpha(i) : 255;
        //See-through places are mixed with white in the file
        if (a > 0 && a < 255) { r = 255 - (255 - r) * 255 / a; g = 255 - (255 - g) * 255 / a; l = 255 - (255 - l) * 255 / a; }
        data[o] = r; data[o + 1] = g; data[o + 2] = l; data[o + 3] = a;
    }
    return { width: w, height: h, data: data };
}

//A function that gives value i of a channel as 0 to 255
function sample(d, depth) {
    if (depth === 8) { return function (i) { return d[i]; }; }
    if (depth === 16) { return function (i) { return d[i * 2]; }; }
    var v = new DataView(d.buffer, d.byteOffset, d.byteLength);
    //32 bit files hold linear light
    return function (i) { return i * 4 + 4 > d.length ? 0 : Math.pow(Math.max(0, Math.min(1, v.getFloat32(i * 4))), 1 / 2.2) * 255; };
}

function unpack(b, p, end, out, o, stop) {
    while (p < end && o < stop) {
        var n = b[p++];
        if (n < 128) { for (n++; n > 0 && p < end && o < stop; n--) { out[o++] = b[p++]; } }
        else if (n > 128) { var x = b[p++]; for (n = 257 - n; n > 0 && o < stop; n--) { out[o++] = x; } }
    }
}

/* ---------- .ora ---------- */

function readOra(buffer) {
    var b = new Uint8Array(buffer), v = new DataView(buffer), end = b.length - 22, found = {};
    while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) { end--; }
    if (end < 0) { throw new Error("This is not an OpenRaster file"); }
    var count = v.getUint16(end + 10, true), p = v.getUint32(end + 16, true);
    for (var i = 0; i < count && p + 46 <= b.length && v.getUint32(p, true) === 0x02014b50; i++) {
        var n = v.getUint16(p + 28, true), name = String.fromCharCode.apply(null, b.subarray(p + 46, p + 46 + n));
        found[name] = { how: v.getUint16(p + 10, true), size: v.getUint32(p + 20, true), at: v.getUint32(p + 42, true) };
        p += 46 + n + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
    }
    var f = found["mergedimage.png"] || found["Thumbnails/thumbnail.png"];
    if (!f || f.at + 30 > b.length) { throw new Error("The OpenRaster file has no merged image"); }
    var from = f.at + 30 + v.getUint16(f.at + 26, true) + v.getUint16(f.at + 28, true), part = new Blob([b.subarray(from, from + f.size)]);
    var png = f.how === 8 ? new Response(part.stream().pipeThrough(new DecompressionStream("deflate-raw"))).blob() : Promise.resolve(part);
    return png.then(function (blob) { return createImageBitmap(blob, { premultiplyAlpha: "none" }); }).then(function (img) {
        if (img.width * img.height > MAX_PIXELS) { throw new Error("The size of the image is not supported"); }
        var c = new OffscreenCanvas(img.width, img.height), g = c.getContext("2d");
        g.drawImage(img, 0, 0);
        return { width: img.width, height: img.height, data: g.getImageData(0, 0, img.width, img.height).data };
    });
}
