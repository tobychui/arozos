/*
    Terminal shell applets: network and system

    wget curl date cal uname id groups free

    Include after shell.js and applets.js (uses TermShell.util).  Web
    requests go through the AGI http library, which keeps non-admin users
    off the local network.
*/

(function (TS) {
    var U = TS.util, P = TS.paths, applet = U.applet, getopt = U.getopt;
    var GLOBAL = (function () { return this; })();

    function fail(msg, status) { throw new TS.ShellError(msg, status); }

    // ── wget ────────────────────────────────────────────────────────────────

    function urlFileName(url) {
        var path = String(url).replace(/[?#].*$/, "").replace(/^[a-z][a-z0-9+.-]*:\/\/[^\/]*/i, "");
        var name = path.substring(path.lastIndexOf("/") + 1);
        try { name = decodeURIComponent(name); } catch (e) { /* keep it encoded */ }
        name = name.replace(/[\\\/:*?"<>|]/g, "_");
        return name === "" || name === "." || name === ".." ? "index.html" : name;
    }

    function checkUrl(url) {
        if (!/^https?:\/\//i.test(url)) fail("unsupported URL '" + url + "' (only http and https)", 1);
    }

    applet("wget", "[-q] [-O FILE] [-P DIR] URL...", "download files from the web", function (c) {
        var o = getopt(c.args, "qncO:P:"), http = U.lib("http"), st = 0;
        if (!o.args.length) fail("missing URL", 1);
        for (var i = 0; i < o.args.length; i++) {
            var url = o.args[i];
            try {
                checkUrl(url);
                if (o.v.O === "-") { c.out(String(http.get(url))); continue; }
                var dir, name;
                if (o.v.O !== undefined) {
                    var target = c.resolve(o.v.O);
                    dir = P.parent(target);
                    name = P.base(target);
                    if (c.isDir(target)) fail(o.v.O + ": Is a directory");
                } else {
                    dir = c.resolve(o.v.P !== undefined ? o.v.P : ".");
                    name = urlFileName(url);
                    if (c.exists(P.join(dir, name))) {
                        if (o.f.n) { if (!o.f.q) c.err("File '" + name + "' already there; not retrieving.\n"); continue; }
                        // like wget: keep the old file, number the new one
                        var n = 1;
                        while (c.exists(P.join(dir, name + "." + n))) n++;
                        name = name + "." + n;
                    }
                }
                if (!c.isDir(dir)) fail(P.dirSlash(dir) + ": No such directory");
                if (!o.f.q) c.err("--" + new Date().toISOString().replace("T", " ").substring(0, 19) + "--  " + url + "\nSaving to: '" + name + "'\n");
                http.download(url, P.dirSlash(dir), name);
                if (!o.f.q) {
                    var size = 0;
                    try { size = Number(c.fs.filesize(P.join(dir, name))); } catch (e) { size = 0; }
                    c.err("'" + name + "' saved [" + size + "]\n");
                }
            } catch (e) {
                if (e && e.interrupted) throw e;
                c.warn(U.errText(e));
                st = e && e.shellError ? e.status || 1 : 4;
            }
        }
        return st;
    });

    // ── curl ────────────────────────────────────────────────────────────────

    var CURL_VALUE = {
        "-o": "output", "--output": "output", "-X": "method", "--request": "method", "-H": "header", "--header": "header",
        "-d": "data", "--data": "data", "--data-raw": "dataRaw", "--data-binary": "dataRaw", "--data-urlencode": "dataEnc",
        "-u": "user", "--user": "user", "-A": "agent", "--user-agent": "agent", "-m": "maxTime", "--max-time": "maxTime",
        "--json": "json", "-e": "referer", "--referer": "referer", "-w": "writeOut", "--write-out": "writeOut",
        "--connect-timeout": "connectTimeout", "-b": "cookie", "--cookie": "cookie"
    };
    var CURL_FLAG = {
        "-O": "remoteName", "--remote-name": "remoteName", "-L": "location", "--location": "location", "-i": "include",
        "--include": "include", "-I": "head", "--head": "head", "-f": "fail", "--fail": "fail", "-s": "silent",
        "--silent": "silent", "-S": "showError", "--show-error": "showError", "-k": "insecure", "--insecure": "insecure",
        "-v": "verbose", "--verbose": "verbose", "-G": "get", "--get": "get", "--compressed": "compressed", "-#": "bar"
    };

    function parseCurl(args) {
        var opt = {headers: [], data: [], urls: []}, k = 0;
        function add(key, v) {
            if (key === "header") opt.headers.push(v);
            else if (key === "data") opt.data.push(v);
            else if (key === "dataRaw") opt.data.push({raw: v});
            else if (key === "dataEnc") opt.data.push({enc: v});
            else opt[key] = v;
        }
        while (k < args.length) {
            var a = args[k++];
            if (a.charAt(0) !== "-" || a === "-") { opt.urls.push(a); continue; }
            var eq = a.indexOf("=");
            if (a.substring(0, 2) === "--" && eq > 0 && CURL_VALUE[a.substring(0, eq)]) { add(CURL_VALUE[a.substring(0, eq)], a.substring(eq + 1)); continue; }
            if (CURL_VALUE[a]) {
                if (k >= args.length) fail("option " + a + ": requires parameter", 2);
                add(CURL_VALUE[a], args[k++]);
                continue;
            }
            if (CURL_FLAG[a]) { opt[CURL_FLAG[a]] = true; continue; }
            if (a.substring(0, 2) === "--") fail("option " + a + ": is unknown", 2);
            // bundled short options: -sSL, -so file, -XPOST
            for (var j = 1; j < a.length; j++) {
                var sh = "-" + a.charAt(j);
                if (CURL_FLAG[sh]) { opt[CURL_FLAG[sh]] = true; continue; }
                if (CURL_VALUE[sh]) {
                    var v = a.substring(j + 1);
                    if (v === "") {
                        if (k >= args.length) fail("option " + sh + ": requires parameter", 2);
                        v = args[k++];
                    }
                    add(CURL_VALUE[sh], v);
                    break;
                }
                fail("option " + sh + ": is unknown", 2);
            }
        }
        return opt;
    }

    applet("curl", "[-sSLfiIO] [-o FILE] [-X METHOD] [-H HEADER] [-d DATA] [-u USER:PASS] URL...", "transfer data from or to a web server", function (c) {
        var opt = parseCurl(c.args), http = U.lib("http"), st = 0;
        if (!opt.urls.length) fail("no URL specified", 2);
        function report(code, msg) {
            if (!opt.silent || opt.showError) c.err("curl: (" + code + ") " + msg + "\n");
            return code;
        }
        // request body: -d values joined with &, from @file when asked
        var body = null, i;
        if (opt.data.length) {
            var parts = [];
            for (i = 0; i < opt.data.length; i++) {
                var d = opt.data[i];
                if (typeof d === "object" && d.raw !== undefined) parts.push(d.raw);
                else if (typeof d === "object") {
                    var m = /^([^=]*)=([\s\S]*)$/.exec(d.enc);
                    parts.push(m ? m[1] + "=" + encodeURIComponent(m[2]) : encodeURIComponent(d.enc));
                } else if (d.charAt(0) === "@") parts.push(U.readInput(c, d.substring(1)).replace(/[\r\n]/g, ""));
                else parts.push(d);
            }
            body = parts.join("&");
        }
        if (opt.json !== undefined) {
            var js = opt.json.charAt(0) === "@" ? U.readInput(c, opt.json.substring(1)) : opt.json;
            body = body === null ? js : body + js;
            opt.headers.push("Content-Type: application/json", "Accept: application/json");
        }
        var headers = {};
        for (i = 0; i < opt.headers.length; i++) {
            var hm = /^([^:]+):\s*([\s\S]*)$/.exec(opt.headers[i]);
            if (hm) headers[hm[1]] = hm[2];
        }
        if (opt.agent !== undefined) headers["User-Agent"] = opt.agent;
        if (opt.referer !== undefined) headers.Referer = opt.referer;
        if (opt.cookie !== undefined) headers.Cookie = opt.cookie;
        for (var u = 0; u < opt.urls.length; u++) {
            c.checkInterrupt();
            var url = opt.urls[u];
            if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = "http://" + url;
            if (!/^https?:\/\//i.test(url)) { st = report(1, "Protocol \"" + url.split(":")[0] + "\" not supported"); continue; }
            var method = opt.method || (opt.head ? "HEAD" : (body !== null && !opt.get ? "POST" : "GET"));
            var req = {url: url, method: method, headers: headers, followRedirect: !!opt.location};
            if (body !== null) {
                if (opt.get) req.url = url + (url.indexOf("?") < 0 ? "?" : "&") + body;
                else {
                    req.body = body;
                    var hasType = false;
                    for (var hk in headers) if (/^content-type$/i.test(hk)) hasType = true;
                    if (!hasType) req.contentType = "application/x-www-form-urlencoded";
                }
            }
            if (opt.user !== undefined) {
                var colon = opt.user.indexOf(":");
                if (colon < 0) { st = report(2, "a password is needed: -u user:password"); continue; }
                req.username = opt.user.substring(0, colon);
                req.password = opt.user.substring(colon + 1);
            }
            if (opt.maxTime !== undefined) req.timeout = Math.max(1, Math.ceil(parseFloat(opt.maxTime) || 0));
            var outFile = opt.output !== undefined ? opt.output : (opt.remoteName ? urlFileName(url) : null);
            if (outFile === "-") outFile = null;
            if (outFile !== null) req.responseType = "base64";
            var resp;
            try { resp = http.request(req); }
            catch (e) {
                if (e && e.interrupted) throw e;
                st = report(/PermissionDenied/.test(String(e && (e.name || e.message))) ? 7 : 6, U.errText(e));
                continue;
            }
            if (opt.fail && resp.status >= 400) { st = report(22, "The requested URL returned error: " + resp.status); continue; }
            var head = "";
            if (opt.include || opt.head) {
                var lines = ["HTTP/1.1 " + resp.statusText], names = Object.keys(resp.headers || {}).sort();
                for (var n = 0; n < names.length; n++) {
                    var vals = resp.headers[names[n]];
                    if (!(vals instanceof Array)) vals = [vals];
                    for (var x = 0; x < vals.length; x++) lines.push(names[n] + ": " + vals[x]);
                }
                head = lines.join("\r\n") + "\r\n\r\n";
            }
            if (outFile !== null) {
                var path = c.resolve(outFile);
                if (c.isDir(path)) { st = report(23, "Failed writing body: " + outFile + " is a directory"); continue; }
                if (!c.isDir(P.parent(path))) { st = report(23, "Failed writing body: no such directory for " + outFile); continue; }
                if (head) c.out(head);
                c.fs.writeBinaryFile(path, opt.head ? "" : resp.body, "base64");
            } else {
                c.out(head + (opt.head ? "" : String(resp.body)));
            }
            if (opt.writeOut !== undefined) {
                c.out(TS.interpretEscapes(opt.writeOut.replace(/%\{(http_code|response_code|url_effective|content_type)\}/g, function (m, k) {
                    if (k === "url_effective") return url;
                    if (k === "content_type") {
                        for (var hn in resp.headers) if (/^content-type$/i.test(hn)) return String(resp.headers[hn]);
                        return "";
                    }
                    return String(resp.status);
                })).text);
            }
        }
        return st;
    });

    // ── date / cal ──────────────────────────────────────────────────────────

    var DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    var MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September",
        "October", "November", "December"];

    // Calendar fields of a moment, in UTC or local time.
    function parts(d, utc) {
        var off = utc ? 0 : -d.getTimezoneOffset();
        var s = new Date(d.getTime() + off * 60000);
        return {
            Y: s.getUTCFullYear(), m: s.getUTCMonth(), d: s.getUTCDate(), H: s.getUTCHours(), M: s.getUTCMinutes(),
            S: s.getUTCSeconds(), ms: s.getUTCMilliseconds(), w: s.getUTCDay(), off: off,
            yday: Math.floor((Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate()) - Date.UTC(s.getUTCFullYear(), 0, 1)) / 86400000) + 1
        };
    }
    function zone(off, colon) {
        var sign = off < 0 ? "-" : "+", a = Math.abs(off);
        return sign + U.two(Math.floor(a / 60)) + (colon ? ":" : "") + U.two(a % 60);
    }
    function pad3(n) { return n < 10 ? "00" + n : (n < 100 ? "0" + n : String(n)); }

    function formatDate(fmt, d, utc) {
        var t = parts(d, utc);
        return fmt.replace(/%([-_0]?)([a-zA-Z%+])/g, function (m, flag, k) {
            var v;
            switch (k) {
                case "Y": return String(t.Y);
                case "C": return U.two(Math.floor(t.Y / 100));
                case "y": return U.two(t.Y % 100);
                case "m": v = t.m + 1; break;
                case "d": v = t.d; break;
                case "e": return flag === "-" ? String(t.d) : U.pad(t.d, 2);
                case "H": v = t.H; break;
                case "k": return U.pad(t.H, 2);
                case "I": v = t.H % 12 === 0 ? 12 : t.H % 12; break;
                case "l": return U.pad(t.H % 12 === 0 ? 12 : t.H % 12, 2);
                case "M": v = t.M; break;
                case "S": v = t.S; break;
                case "N": return pad3(t.ms) + "000000";
                case "p": return t.H < 12 ? "AM" : "PM";
                case "P": return t.H < 12 ? "am" : "pm";
                case "a": return DAYS[t.w].substring(0, 3);
                case "A": return DAYS[t.w];
                case "b": case "h": return MONTH_NAMES[t.m].substring(0, 3);
                case "B": return MONTH_NAMES[t.m];
                case "j": return flag === "-" ? String(t.yday) : pad3(t.yday);
                case "u": return String(t.w === 0 ? 7 : t.w);
                case "w": return String(t.w);
                case "s": return String(Math.floor(d.getTime() / 1000));
                case "z": return zone(t.off, false);
                case "Z": return utc ? "UTC" : "UTC" + zone(t.off, true);
                case "F": return t.Y + "-" + U.two(t.m + 1) + "-" + U.two(t.d);
                case "T": return U.two(t.H) + ":" + U.two(t.M) + ":" + U.two(t.S);
                case "R": return U.two(t.H) + ":" + U.two(t.M);
                case "D": return U.two(t.m + 1) + "/" + U.two(t.d) + "/" + U.two(t.Y % 100);
                case "c": return formatDate("%a %b %e %H:%M:%S %Y", d, utc);
                case "x": return formatDate("%m/%d/%y", d, utc);
                case "X": return formatDate("%H:%M:%S", d, utc);
                case "n": return "\n";
                case "t": return "\t";
                case "%": return "%";
                default: return m;
            }
            return flag === "-" ? String(v) : (flag === "_" ? U.pad(v, 2) : U.two(v));
        });
    }

    function parseDate(text, utc) {
        var s = String(text).replace(/^\s+|\s+$/g, ""), now = new Date(), m;
        if (s === "" || s === "now") return now;
        if ((m = /^@(-?[0-9]+(?:\.[0-9]+)?)$/.exec(s))) return new Date(parseFloat(m[1]) * 1000);
        if (s === "today") return now;
        if (s === "yesterday") return new Date(now.getTime() - 86400000);
        if (s === "tomorrow") return new Date(now.getTime() + 86400000);
        if ((m = /^([-+]?[0-9]+) *(second|sec|minute|min|hour|day|week|month|year)s?( ago)?$/.exec(s))) {
            var n = parseInt(m[1], 10) * (m[3] ? -1 : 1), d = new Date(now.getTime());
            var mult = {second: 1000, sec: 1000, minute: 60000, min: 60000, hour: 3600000, day: 86400000, week: 604800000};
            if (has(mult, m[2])) return new Date(now.getTime() + n * mult[m[2]]);
            if (m[2] === "month") d.setMonth(d.getMonth() + n);
            else d.setFullYear(d.getFullYear() + n);
            return d;
        }
        // 2024-01-05, 2024-01-05 10:20[:30], with T and an optional zone
        if ((m = /^([0-9]{4})-([0-9]{1,2})-([0-9]{1,2})(?:[ T]([0-9]{1,2}):([0-9]{2})(?::([0-9]{2}))?)?\s*(Z|UTC|[-+][0-9]{2}:?[0-9]{2})?$/i.exec(s))) {
            var f = [parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10), parseInt(m[4] || "0", 10),
                parseInt(m[5] || "0", 10), parseInt(m[6] || "0", 10)];
            if (m[7] || utc) {
                var t = Date.UTC(f[0], f[1], f[2], f[3], f[4], f[5]);
                if (m[7] && !/^(Z|UTC)$/i.test(m[7])) {
                    var z = /([-+])([0-9]{2}):?([0-9]{2})/.exec(m[7]);
                    t -= (z[1] === "-" ? -1 : 1) * (parseInt(z[2], 10) * 60 + parseInt(z[3], 10)) * 60000;
                }
                return new Date(t);
            }
            return new Date(f[0], f[1], f[2], f[3], f[4], f[5]);
        }
        var p = Date.parse(s);
        if (isNaN(p)) fail("invalid date '" + text + "'");
        return new Date(p);
    }
    function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }

    applet("date", "[-u] [-d DATE] [+FORMAT]", "print the date and time (-d: @SECONDS, 2024-01-05 10:00, '3 days ago')", function (c) {
        var o = getopt(c.args, "uRId:r:"), utc = !!o.f.u, fmt = null, i;
        for (i = 0; i < o.args.length; i++) {
            if (o.args[i].charAt(0) === "+") fmt = o.args[i].substring(1);
            else fail("setting the time is not supported", 1);
        }
        var d = new Date();
        if (o.v.d !== undefined) d = parseDate(o.v.d, utc);
        if (o.v.r !== undefined) {
            var p = c.resolve(o.v.r);
            if (!c.exists(p)) fail(o.v.r + ": No such file or directory");
            d = new Date(Number(c.fs.mtime(p, true)) * 1000);
        }
        if (fmt === null) {
            if (o.f.R) fmt = "%a, %d %b %Y %H:%M:%S %z";
            else if (o.f.I) fmt = "%F";
            else fmt = "%a %b %e %H:%M:%S %Z %Y";
        }
        c.out(formatDate(fmt, d, utc) + "\n");
        return 0;
    });

    function monthLines(year, month, today) {
        var title = MONTH_NAMES[month] + " " + year, lines = [];
        var left = Math.floor((20 - title.length) / 2);
        lines.push(new Array(left + 1).join(" ") + title);
        lines.push("Su Mo Tu We Th Fr Sa");
        var first = new Date(Date.UTC(year, month, 1)).getUTCDay();
        var days = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
        var row = [], k;
        for (k = 0; k < first; k++) row.push("  ");
        for (var day = 1; day <= days; day++) {
            var cell = U.pad(day, 2);
            if (today && today.y === year && today.m === month && today.d === day) cell = "[" + day + "]";
            row.push(cell);
            if (row.length === 7) { lines.push(row.join(" ").replace(/\s+$/, "")); row = []; }
        }
        if (row.length) lines.push(row.join(" ").replace(/\s+$/, ""));
        return lines;
    }

    applet("cal", "[[MONTH] YEAR]", "show a calendar", function (c) {
        var o = getopt(c.args, "y"), now = new Date(), year = now.getFullYear(), month = now.getMonth();
        var today = c.tty ? {y: year, m: month, d: now.getDate()} : null;
        function num(s, lo, hi, what) {
            if (!/^[0-9]+$/.test(s) || parseInt(s, 10) < lo || parseInt(s, 10) > hi) fail("invalid " + what + " '" + s + "'");
            return parseInt(s, 10);
        }
        var months = [];
        if (o.args.length === 2) months.push([num(o.args[1], 1, 9999, "year"), num(o.args[0], 1, 12, "month") - 1]);
        else if (o.args.length === 1 || o.f.y) {
            var y = o.args.length ? num(o.args[0], 1, 9999, "year") : year;
            for (var m = 0; m < 12; m++) months.push([y, m]);
        } else if (o.args.length === 0) months.push([year, month]);
        else fail("usage: cal [[MONTH] YEAR]");
        var out = [];
        for (var i = 0; i < months.length; i++) {
            if (i) out.push("");
            out = out.concat(monthLines(months[i][0], months[i][1], today));
        }
        c.out(out.join("\n") + "\n");
        return 0;
    });

    // ── uname / id / groups / free ──────────────────────────────────────────

    applet("uname", "[-asnrvm]", "print system information", function (c) {
        var o = getopt(c.args, "asnrvmpio"), f = o.f;
        var host = c.sh.vars.HOSTNAME || "arozos";
        var release = typeof GLOBAL.BUILD_VERSION !== "undefined" ? String(GLOBAL.BUILD_VERSION) : "unknown";
        var version = typeof GLOBAL.INTERNAL_VERSION !== "undefined" ? String(GLOBAL.INTERNAL_VERSION) : "unknown";
        var out = [];
        if (f.a || f.s || (!f.n && !f.r && !f.v && !f.m && !f.o)) out.push("ArozOS");
        if (f.a || f.n) out.push(host);
        if (f.a || f.r) out.push(release);
        if (f.a || f.v) out.push(version);
        if (f.a || f.m) {
            var hostInfo = null;
            try { hostInfo = U.lib("sysinfo").getHostInfo(); } catch (e) { hostInfo = null; }
            out.push(hostInfo && hostInfo.arch ? String(hostInfo.arch) : "unknown");
        }
        if (f.a || f.o) out.push("AGI");
        c.out(out.join(" ") + "\n");
        return 0;
    });

    function groupNames() {
        if (typeof GLOBAL.getUserPermissionGroup !== "function") return [];
        var list;
        try { list = JSON.parse(GLOBAL.getUserPermissionGroup()); } catch (e) { return []; }
        var out = [];
        for (var i = 0; list && i < list.length; i++) if (list[i] && list[i].Name) out.push(String(list[i].Name));
        return out;
    }

    applet("id", "[-Gnu]", "print the user and the permission groups", function (c) {
        var o = getopt(c.args, "Gnug"), groups = groupNames(), user = c.sh.user;
        if (o.f.u) { c.out(user + "\n"); return 0; }
        if (o.f.G || o.f.g) { c.out((o.f.g ? groups.slice(0, 1) : groups).join(" ") + "\n"); return 0; }
        var admin = typeof GLOBAL.userIsAdmin === "function" && GLOBAL.userIsAdmin();
        c.out("user=" + user + " groups=" + (groups.length ? groups.join(",") : "(none)") + (admin ? " admin=yes" : "") + "\n");
        return 0;
    });

    applet("groups", "", "print the permission groups of the user", function (c) {
        c.out(groupNames().join(" ") + "\n");
        return 0;
    });

    applet("free", "[-bkmgh]", "show the server's memory use", function (c) {
        var o = getopt(c.args, "bkmght"), ram;
        try { ram = U.lib("sysinfo").getRAMUsage(); } catch (e) { ram = null; }
        if (!ram || !(ram.total > 0)) fail("memory information is not available");
        var div = o.f.b ? 1 : (o.f.m ? 1048576 : (o.f.g ? 1073741824 : 1024));
        function show(n) { return o.f.h ? U.humanSize(n) : String(Math.round(n / div)); }
        var rows = [["", "total", "used", "free"], ["Mem:", show(ram.total), show(ram.used), show(ram.total - ram.used)]];
        var lines = [];
        for (var r = 0; r < rows.length; r++) {
            lines.push(U.pad(rows[r][0], 5, true) + U.pad(rows[r][1], 12) + U.pad(rows[r][2], 12) + U.pad(rows[r][3], 12));
        }
        c.out(lines.join("\n") + "\n");
        return 0;
    });

    TS.util.formatDate = formatDate;
    TS.util.parseDate = parseDate;

})(TermShell);
