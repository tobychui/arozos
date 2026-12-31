/*
    Terminal shell applets: media

    ffmpeg   convert video, sound and pictures through the AGI ffmpeg library

    This is a stripped down ffmpeg: it reads the command line of the real
    one, but only does what the library offers.  Every option it has no use
    for is named in one warning and left out, so command lines copied from
    elsewhere still convert.  The output's file extension picks the format
    and the codecs.  What is understood, by kind of output:

        sound      -ar RATE, -b:a RATE (one of them), -vn
        video      -crf N, -vf scale=W:H or -s WxH (by height, the
                   proportions are kept)
        pictures   -q:v N (JPEG, WebP), -vf scale=W:-1 or scale=iw/2:-1
        GIF        -vf scale= as for video and pictures

    A conversion is one call on the server, so Ctrl+C only stops what comes
    after it.

    Include after shell.js and applets.js (uses TermShell.util).
*/

(function (TS) {
    var U = TS.util, P = TS.paths, applet = U.applet;

    function fail(msg, status) { throw new TS.ShellError(msg, status); }

    function set(words) {
        var o = {}, list = words.split(" ");
        for (var i = 0; i < list.length; i++) o[list[i]] = true;
        return o;
    }
    function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }

    var AUDIO = set("mp3 wav aac ogg oga flac m4a opus wma aif aiff ac3 mka");
    var VIDEO = set("mp4 m4v mkv avi mov flv webm wmv mpg mpeg ts m2ts 3gp ogv");
    var IMAGE = set("jpg jpeg png bmp tif tiff webp");

    // What ffmpeg.convert() accepts, the only function that takes a bitrate,
    // a width or any height.  It compares the extension as it is written
    // (isVideo, isAudio and isImage in mod/agi/static/ffmpegutil).
    var CONVERT_VIDEO = set("mp4 mkv avi mov flv webm");
    var CONVERT_AUDIO = set("mp3 wav aac ogg flac");
    var CONVERT_IMAGE = set("jpg png gif bmp tiff webp");

    // The heights ffmpeg.videoConvert() has a name for
    var RESOLUTIONS = {144: "144p", 240: "240p", 360: "360p", 480: "480p", 576: "576p", 720: "720p",
        1080: "1080p", 1440: "1440p", 2160: "2160p", 4320: "8k"};
    var SIZES = {hd480: "852x480", hd720: "1280x720", hd1080: "1920x1080", uhd2160: "3840x2160", uhd4320: "7680x4320"};

    // Options of ffmpeg without a value; every other one is followed by its value
    var FLAGS = set("-y -n -vn -an -sn -dn -hide_banner -nostdin -stdin -stats -nostats -re -shortest -copyts " +
        "-start_at_zero -accurate_seek -noaccurate_seek -autorotate -noautorotate -ignore_unknown -copy_unknown " +
        "-benchmark -benchmark_all -report -xerror -copyinkf -bitexact -dump -hex -psnr -vstats -intra -deinterlace");
    // Options about messages: nothing is lost without them
    var SILENT = set("-y -n -hide_banner -nostdin -stdin -stats -nostats -loglevel -v");

    var HELP = "usage: ffmpeg [-y|-n] -i INPUT [OPTION]... OUTPUT\n" +
        "A stripped down ffmpeg. The extension of OUTPUT picks the format; other\n" +
        "options than these are ignored with a warning.\n" +
        "  -y, -n                  overwrite OUTPUT, or never do\n" +
        "  -ar RATE                sample rate of sound (44100)\n" +
        "  -b:a RATE               bitrate of sound (128k), not together with -ar\n" +
        "  -crf N                  quality of video, 1 (best) to 51\n" +
        "  -vf scale=-2:720        height of video, -s 1280x720 works too\n" +
        "  -vf scale=800:-1        width of a picture or GIF\n" +
        "  -vf scale=iw/2:-1       size of a picture or GIF as a part of the original\n" +
        "  -q:v N                  quality of JPEG, 2 (best) to 31, or WebP, 100 (best) to 0\n";

    // The extension as written, without the dot
    function extension(path) {
        var name = P.base(path), dot = name.lastIndexOf(".");
        return dot < 0 ? "" : name.substring(dot + 1);
    }

    // "44100", "128k" or "0.5M" as a number, NaN for anything else
    function number(text) {
        var m = /^([0-9]+(?:\.[0-9]*)?|\.[0-9]+)([kKmM]?)$/.exec(text);
        if (!m) return NaN;
        return parseFloat(m[1]) * (m[2] === "" ? 1 : (/k/i.test(m[2]) ? 1000 : 1000000));
    }

    // ── The command line ────────────────────────────────────────────────────

    // {inputs, outputs: [{file, opts}], overwrite, ask, quiet, help, version,
    //  ignored}; an option is {name, value, text} and belongs to the file
    // that follows it, like in ffmpeg.
    function parse(args) {
        var r = {inputs: [], outputs: [], overwrite: null, ask: true, quiet: false, ignored: []};
        var opts = [], k = 0;

        function drop(list) { for (var i = 0; i < list.length; i++) r.ignored.push(list[i].text); }

        while (k < args.length) {
            var a = args[k++];
            if (a === "--") continue;
            if (a.charAt(0) !== "-" || a === "-") {
                r.outputs.push({file: a, opts: opts});
                opts = [];
                continue;
            }
            var name = a.replace(/^--/, "-");
            if (name === "-h" || name === "-help" || name === "-?") { r.help = true; continue; }
            if (name === "-version") { r.version = true; continue; }
            if (name === "-i") {
                if (k >= args.length) fail("missing argument for option 'i'", 1);
                r.inputs.push(args[k++]);
                drop(opts);     // -ss 10 -i FILE: about reading the input
                opts = [];
                continue;
            }
            var o = {name: name, value: null, text: a};
            if (!has(FLAGS, name) && k < args.length && takesNext(name, args[k], k === args.length - 1)) {
                o.value = args[k++];
                o.text += " " + o.value;
            }
            if (name === "-y") r.overwrite = true;
            if (name === "-n") r.overwrite = false;
            if (name === "-nostdin") r.ask = false;
            if (name === "-v" || name === "-loglevel") {
                r.quiet = /(^|\+)(quiet|panic|fatal|error|warning|-8|0|8|16|24)$/.test(String(o.value));
            }
            if (!has(SILENT, name)) opts.push(o);
        }
        drop(opts);     // after the last output
        for (k = 1; k < r.inputs.length; k++) r.ignored.push("-i " + r.inputs[k]);
        return r;
    }

    // Is the next word the value of this option?  Always for those used here.
    // Others may be flags this file has not heard of, which must not swallow
    // the next option or the output file.
    function takesNext(name, next, last) {
        if (understood(name) || name === "-v" || name === "-loglevel") return true;
        if (/^-[A-Za-z]/.test(next)) return false;
        return !(last && /\.[A-Za-z][A-Za-z0-9]{1,4}$/.test(next));
    }

    // What an option sets, null for one there is no use for
    function understood(name) {
        if (/^-(vf|filter:v(:[0-9]+)?)$/.test(name)) return "filter";
        if (/^-s(:v(:[0-9]+)?)?$/.test(name)) return "size";
        if (/^-ar(:a(:[0-9]+)?)?$/.test(name)) return "rate";
        if (/^-(ab|b:a(:[0-9]+)?)$/.test(name)) return "bitrate";
        if (/^-crf(:v(:[0-9]+)?)?$/.test(name)) return "crf";
        if (/^-(q|qscale)(:v(:[0-9]+)?)?$/.test(name)) return "quality";
        return null;
    }

    // One side of a scale: {n: 720}, {factor: 0.5}, {auto: true} or null
    function side(text, letter) {
        if (/^-[0-9]+$/.test(text)) return {auto: true};
        if (/^[0-9]+$/.test(text)) return Number(text) > 0 ? {n: Number(text)} : {auto: true};
        var m = new RegExp("^(?:in_" + letter + "|i" + letter + ")(?:([*/])([0-9]*\\.?[0-9]+))?$").exec(text);
        if (!m) return null;
        var f = m[1] === undefined ? 1 : (m[1] === "*" ? Number(m[2]) : 1 / Number(m[2]));
        return f > 0 && isFinite(f) ? {factor: f} : null;
    }

    // Width and height as {width, height} or {factor}; null when they cannot
    // be told without the size of the input
    function dimensions(w, h) {
        w = side(w, "w");
        h = side(h, "h");
        if (!w || !h) return null;
        if (w.factor || h.factor) {
            if (w.n || h.n) return null;
            if (w.factor && h.factor && Math.abs(w.factor - h.factor) > 1e-6) return null;
            return {factor: w.factor || h.factor};
        }
        if (w.auto && h.auto) return null;
        return {width: w.n || 0, height: h.n || 0};
    }

    // Reads -vf: the scale filter goes to found.scale, the names of all
    // others into ignored
    function readFilters(o, found, ignored) {
        var chain = String(o.value).split(",");
        for (var i = 0; i < chain.length; i++) {
            var m = /^\s*scale=(.*)$/.exec(chain[i]), dims = null, rest = [];
            if (m) {
                var parts = m[1].replace(/['"\s]/g, "").split(":"), pos = [];
                for (var j = 0; j < parts.length; j++) {
                    var kv = /^(w|width|h|height)=(.*)$/.exec(parts[j]);
                    if (kv) pos[kv[1].charAt(0) === "w" ? 0 : 1] = kv[2];
                    else if (parts[j].indexOf("=") >= 0) rest.push(parts[j]);
                    else pos[j] = parts[j];
                }
                dims = dimensions(pos[0] === undefined ? "-1" : pos[0], pos[1] === undefined ? "-1" : pos[1]);
            }
            if (dims) {
                dims.text = o.name + " scale=" + m[1];
                found.scale = dims;
                for (j = 0; j < rest.length; j++) ignored.push(rest[j]);
            } else ignored.push(o.name + " " + chain[i]);
        }
    }

    // ── Choosing the library function ───────────────────────────────────────

    // How to make one output: {run: function (lib), ignored: [], notes: []}
    function plan(input, output, opts) {
        var inExt = extension(input), outExt = extension(output), kind = outExt.toLowerCase();
        var found = {}, ignored = [], notes = [], i, v;

        for (i = 0; i < opts.length; i++) {
            var o = opts[i], what = understood(o.name);
            if (o.name === "-vn" && has(AUDIO, kind)) continue;             // sound files hold no video
            if (o.name === "-f" && o.value === kind) continue;              // what it does anyway
            if (!what || o.value === null) { ignored.push(o.text); continue; }
            if (what === "filter") { readFilters(o, found, ignored); continue; }
            if (what === "size") {
                var wh = /^([0-9]+)x([0-9]+)$/.exec(has(SIZES, o.value) ? SIZES[o.value] : o.value);
                var d = wh ? dimensions(wh[1], wh[2]) : null;
                if (d) { d.text = o.text; found.scale = d; } else ignored.push(o.text);
                continue;
            }
            v = number(o.value);
            if (isNaN(v)) ignored.push(o.text);
            else found[what] = {n: v, text: o.text};
        }

        // Hands out what was asked for; whatever is left at the end is ignored
        function use(key) { var f = found[key]; delete found[key]; return f; }
        function done(run) {
            var keys = ["scale", "crf", "quality", "bitrate", "rate"];
            for (var j = 0; j < keys.length; j++) if (found[keys[j]]) ignored.push(found[keys[j]].text);
            return {run: run, ignored: ignored, notes: notes};
        }
        function useSide(which) {
            var s = use("scale");
            if (s.width && s.height) notes.push("only the " + which + " of '" + s.text + "' is used, the proportions are kept");
            return s[which];
        }
        function convert(value) { return done(function (lib) { lib.convert(input, output, value); }); }

        var scale = found.scale, fromVideo = has(CONVERT_VIDEO, inExt);

        if (has(AUDIO, kind)) {
            var kbps = found.bitrate ? Math.round(found.bitrate.n / 1000) : 0;
            if (kbps > 0 && has(CONVERT_AUDIO, outExt) && (fromVideo || has(CONVERT_AUDIO, inExt))) {
                use("bitrate");
                return convert(kbps);
            }
            var rate = found.rate && found.rate.n >= 1 ? Math.round(use("rate").n) : 0;
            return done(function (lib) { lib.audioConvert(input, output, rate); });
        }

        var picture = has(IMAGE, kind) || (kind === "gif" && (inExt.toLowerCase() === "gif" || has(IMAGE, inExt.toLowerCase())));
        if (picture || kind === "gif") {
            if (scale && scale.width && (has(CONVERT_IMAGE, outExt) && has(CONVERT_IMAGE, inExt) || outExt === "gif" && fromVideo)) {
                return convert(useSide("width"));
            }
            if (picture || (scale && scale.factor)) {
                var factor = scale && scale.factor ? use("scale").factor : 1, loss = 0;
                // the library counts from 0 (its default) to 100 (smallest)
                if (found.quality && (kind === "jpg" || kind === "jpeg")) {
                    loss = Math.ceil((Math.min(31, use("quality").n) - 2) * 100 / 29);
                    if (loss < 1) loss = 1;
                } else if (found.quality && kind === "webp") {
                    loss = Math.max(1, 100 - Math.round(Math.min(100, use("quality").n)));
                }
                return done(function (lib) { lib.imageConvert(input, output, factor, loss); });
            }
        }

        if (has(VIDEO, kind) || kind === "gif") {
            var named = scale && scale.height && has(RESOLUTIONS, scale.height);
            if (scale && scale.height && !named && has(CONVERT_VIDEO, outExt) && has(CONVERT_VIDEO, inExt)) {
                return convert(useSide("height"));
            }
            var resolution = named ? RESOLUTIONS[useSide("height")] : "", squeeze = 0;
            // 1 to 100 become CRF 1 to 51 in the library
            if (found.crf && kind !== "gif") squeeze = Math.max(1, Math.min(100, (Math.round(use("crf").n) - 1) * 2));
            return done(function (lib) { lib.videoConvert(input, output, resolution, squeeze); });
        }

        return done(function (lib) { lib.convertWithProgress(input, output); });
    }

    // ── ffmpeg ──────────────────────────────────────────────────────────────

    // May this output be written?  Asks like ffmpeg when it is there already.
    function mayWrite(c, r, job) {
        if (!c.fileExists(job.path) || r.overwrite === true) return true;
        var question = "File '" + job.file + "' already exists.";
        if (r.overwrite === null && r.ask && c.stdin && c.stdin.isTerminal) {
            var answer = c.stdin.readLine({prompt: question + " Overwrite? [y/N] "});
            c.checkInterrupt();
            if (/^\s*y/i.test(answer || "")) return true;
            c.warn("not overwriting - exiting");
            return false;
        }
        c.warn(question + " Use -y to overwrite it.");
        return false;
    }

    applet("ffmpeg", "[-y|-n] -i INPUT [-ar RATE] [-b:a RATE] [-crf N] [-q:v N] [-s WxH] [-vf scale=W:H] OUTPUT",
        "convert video, sound and pictures (stripped down)", function (c) {
        var r = parse(c.args), jobs = [], ignored = r.ignored, notes = [], i;
        if (r.help) { c.out(HELP); return 0; }
        if (r.version) { c.out("ffmpeg for the ArozOS terminal, a stripped down version on the AGI ffmpeg library\n"); return 0; }
        if (!c.args.length) { c.err(HELP); return 1; }
        if (!r.inputs.length) fail("at least one input file must be specified (-i FILE)", 1);
        if (r.inputs[0] === "-" || /^pipe:/.test(r.inputs[0])) fail("reading from a pipe is not supported", 1);

        var input = c.resolve(r.inputs[0]);
        if (c.isDir(input)) fail(r.inputs[0] + ": Is a directory", 1);
        if (!c.fileExists(input)) fail(r.inputs[0] + ": No such file or directory", 1);
        if (!r.outputs.length) fail("at least one output file must be specified", 1);

        for (i = 0; i < r.outputs.length; i++) {
            var file = r.outputs[i].file;
            if (file === "-" || /^pipe:/.test(file)) fail("writing to a pipe is not supported", 1);
            var path = c.resolve(file);
            if (c.isDir(path)) fail(file + ": Is a directory", 1);
            if (!c.isDir(P.parent(path))) fail(file + ": No such file or directory", 1);
            if (path === input) fail("output " + file + " is the same as the input", 1);
            if (extension(path) === "") fail(file + ": the output needs a file extension, which picks the format", 1);
            var job = plan(input, path, r.outputs[i].opts);
            job.file = file;
            job.path = path;
            jobs.push(job);
            ignored = ignored.concat(job.ignored);
            notes = notes.concat(job.notes);
        }

        var lib;
        try { lib = U.lib("ffmpeg"); }
        catch (e) { fail("ffmpeg is not installed on this server", 1); }

        if (ignored.length) c.warn("warning: this is a stripped down version of ffmpeg, ignoring: " + ignored.join(", "));
        for (i = 0; i < notes.length; i++) c.warn("warning: " + notes[i]);

        for (i = 0; i < jobs.length; i++) {
            c.checkInterrupt();
            if (!mayWrite(c, r, jobs[i])) return 1;
            if (!r.quiet) c.err("Converting '" + r.inputs[0] + "' to '" + jobs[i].file + "'...\n");
            c.flush();      // nothing else is sent until the conversion is over
            try { jobs[i].run(lib); }
            catch (e2) { fail(jobs[i].file + ": " + U.errText(e2), 1); }
            if (!r.quiet) c.err("'" + jobs[i].file + "' saved [" + U.humanSize(Number(c.fs.filesize(jobs[i].path))) + "]\n");
        }
        return 0;
    });

})(TermShell);
