/*
    Agents: reading web pages

    AgentWeb.create({readPage, admin}) returns
        definition   the tool web_fetch for the chat API
        check(args)  what is wrong with the address, "" when nothing is
        call(args)   {text, ok, extra}

    readPage is http.readPage, which turns HTML into Markdown and keeps off
    the local network unless told otherwise.

    An address can carry data away: a page may tell the model to open another
    one with something it knows in the address.  So agent.js asks the user
    about each site they did not name themselves, and always about addresses
    in their own network, where opening a page may even do something.
*/

var AgentWeb = (function () {
    var MAX_TEXT = 16000;       // characters per call
    var KEEP = 4;               // pages kept for reading on

    var DEFINITION = {type: "function", "function": {
        name: "web_fetch",
        description: "Read a web page as text (HTML is turned into Markdown, with its links). Long pages come in parts: use offset to go on. " +
            "Scripts of the page do not run. For files such as PDF or zip, download them with curl -o in the terminal instead.",
        parameters: {type: "object", properties: {
            url: {type: "string", description: "The full address, for example https://example.com/page"},
            offset: {type: "integer", description: "Where to go on in a long page, as the part before said"}
        }, required: ["url"]}
    }};

    // {url, host, local} of an address, null when it is not one of the web
    function site(address) {
        var url = String(address === undefined || address === null ? "" : address).trim();
        if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url) && /^[^\s\/:@]+\.[^\s\/:@]+(:\d+)?([\/?#]|$)/.test(url)) url = "https://" + url;
        // what a browser would read differently is refused rather than guessed
        var m = /^(https?):\/\/([^\s\/?#\\@\[\]:]+|\[[0-9a-f:.]+\])(:\d{1,5})?([\/?#][^\s]*)?$/i.exec(url);
        if (!m || /[\\\u0000-\u0020]/.test(url)) return null;
        var host = m[2].toLowerCase().replace(/\.$/, "");
        return {url: url, host: host + (m[3] || ""), local: isLocal(host)};
    }

    // A guess for the question to the user. http.readPage has the last word:
    // it looks at the address a name really leads to.
    function isLocal(host) {
        if (host.charAt(0) === "[") return !/^\[[23][0-9a-f]{3}:/.test(host);
        if (host.indexOf(".") < 0 || /\.(localhost|local|lan|home|internal|intranet|corp|private|home\.arpa)$/.test(host)) return true;
        if (!/^(0x[0-9a-f]*|\d+)$/.test(host.split(".").pop())) return false;
        var p = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
        if (!p || /(^|\.)0\d/.test(host)) return true;
        var a = +p[1], b = +p[2];
        return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168);
    }

    // Did the user write this host in one of these texts?
    function named(host, texts) {
        var want = host.replace(/^www\./, "");
        return texts.some(function (text) {
            var t = String(text || "").toLowerCase(), at = -1;
            while ((at = t.indexOf(want, at + 1)) >= 0) {
                var before = t.substring(0, at).replace(/www\.$/, ""), after = t.substring(at + want.length);
                if (!/[a-z0-9_@-]$|[a-z0-9_-]\.$/.test(before) && !/^([a-z0-9_@-]|\.[a-z0-9]|:\d)/.test(after)) return true;
            }
            return false;
        });
    }

    function create(env) {
        var kept = [];

        function check(args) {
            var s = site(args.url);
            if (!s) return "url has to be a full address that starts with https:// or http://";
            if (s.local && !env.admin) return s.host + " is in the local network, which only administrators may reach";
            return "";
        }

        function load(s) {
            var i;
            for (i = 0; i < kept.length; i++) if (kept[i].asked === s.url) return kept[i].page;
            var page = env.readPage(s.url, {timeout: 20, local: s.local});
            kept.push({asked: s.url, page: page});
            if (kept.length > KEEP) kept.shift();
            return page;
        }

        function call(args) {
            var s = site(args.url), from = Math.max(0, parseInt(args.offset, 10) || 0), page;
            // from the start means as it is now
            if (!from) kept = kept.filter(function (k) { return k.asked !== s.url; });
            try { page = load(s); }
            catch (e) {
                var why = AgentStore.errText(e);
                if (e && e.name === "PermissionDenied") why = s.host + " leads into the local network, which this tool only opens when the address itself says so";
                else if (/Client\.Timeout|deadline exceeded/i.test(why)) why = s.host + " did not answer in time";
                return {text: "Error: " + why, ok: false, extra: null};
            }
            var extra = {url: page.url, title: page.title || ""};
            if (!page.ok) return {text: "Error: the server answered with status " + page.status + "\n" + page.text.substring(0, 1000), ok: false, extra: extra};
            if (page.format === "binary") {
                return {text: "Error: this is no page but a file (" + (page.contentType || "unknown type") + (page.size > 0 ? ", " + page.size + " bytes" : "") + "). Download it with curl -o in the terminal.", ok: false, extra: extra};
            }
            if (from && from >= page.text.length) return {text: "Error: the page has only " + page.text.length + " characters", ok: false, extra: extra};

            var to = Math.min(page.text.length, from + MAX_TEXT);
            if (to < page.text.length) {
                // end with a whole line when there is one near
                var cut = page.text.lastIndexOf("\n", to);
                if (cut > from + MAX_TEXT * 0.8) to = cut + 1;
            }
            var out = ["[" + page.url + "]"];
            if (page.title && !from) out.push("Title: " + page.title);
            if (page.description && !from && page.text.length < 500) out.push("Description: " + page.description);
            if (page.format === "markdown" && page.text.length < 200) out.push("[The page has hardly any text. It may need a browser, which this tool is not.]");
            out.push("", page.text.substring(from, to).replace(/\s+$/, ""));
            if (to < page.text.length) out.push("", "[characters " + from + " to " + to + " of " + page.text.length + "; go on with offset " + to + "]");
            else if (page.truncated) out.push("", "[the page is longer than what was read]");
            return {text: out.join("\n"), ok: true, extra: extra};
        }

        return {definition: DEFINITION, check: check, call: call};
    }

    return {create: create, site: site, named: named};
})();
