/*
    Agents: searching the web with DuckDuckGo

    AgentSearch.create({request, now, wait}) returns
        definition   the tool web_search for the chat API
        check(args)  what is wrong with the call, "" when nothing is
        call(args)   {text, ok, extra: {results: [{title, url}]}}

    DuckDuckGo has no API that lists web pages: its official one, the Instant
    Answer API, only knows what an encyclopedia knows.  So the results come
    from the page it offers to browsers without JavaScript.  When it asks
    there whether a person is searching, that is respected: the tool says so,
    uses the Instant Answer API and leaves the page alone for a while.

    agent.js lets web_fetch open the results without a question, see there.
*/

var AgentSearch = (function () {
    var PAGE = "https://html.duckduckgo.com/html/", API = "https://api.duckduckgo.com/";
    var MAX_RESULTS = 10, PAUSE = 5 * 60 * 1000;
    var PERIODS = {day: "d", week: "w", month: "m", year: "y"};

    var DEFINITION = {type: "function", "function": {
        name: "web_search",
        description: "Search the web with DuckDuckGo: titles, addresses and short excerpts. Then read the pages that matter with web_fetch.",
        parameters: {type: "object", properties: {
            query: {type: "string", description: "A few words, as for any search engine. Never private data."},
            recent: {type: "string", "enum": ["day", "week", "month", "year"], description: "Only pages from this last period"}
        }, required: ["query"]}
    }};

    var ENTITIES = {amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " "};

    function text(html) {
        return String(html).replace(/<[^>]*>/g, "").replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, function (all, e) {
            if (e.charAt(0) !== "#") return Object.prototype.hasOwnProperty.call(ENTITIES, e) ? ENTITIES[e] : all;
            var code = /^#x/i.test(e) ? parseInt(e.substring(2), 16) : parseInt(e.substring(1), 10);
            return code > 31 && code < 65536 ? String.fromCharCode(code) : " ";
        }).replace(/\s+/g, " ").trim();
    }

    function attribute(tag, name) {
        var m = new RegExp("\\s" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')", "i").exec(tag);
        return m ? text(m[1] || m[2] || "") : "";
    }

    // The page behind a link of the result list; "" for advertisements
    function target(href) {
        var m = /^(?:https?:)?\/\/duckduckgo\.com\/l\/\?(?:.*&)?uddg=([^&]+)/.exec(href);
        if (m) { try { href = decodeURIComponent(m[1]); } catch (e) { return ""; } }
        return /^https?:\/\//i.test(href) && !/^https?:\/\/(www\.)?duckduckgo\.com\/y\.js/i.test(href) ? href : "";
    }

    // [{title, url, excerpt}] of the result page
    function parse(html) {
        var links = /<a\b([^>]*)>([\s\S]*?)<\/a>/g, m, out = [], last = null;
        while ((m = links.exec(html)) !== null) {
            var cls = " " + attribute(m[1], "class") + " ";
            if (cls.indexOf(" result__a ") >= 0) {
                var url = target(attribute(m[1], "href"));
                last = url ? {title: text(m[2]), url: url, excerpt: ""} : null;
                if (last) out.push(last);
            } else if (last && cls.indexOf(" result__snippet ") >= 0) {
                last.excerpt = text(m[2]);
            }
        }
        return out;
    }

    function create(env) {
        var askedAt = 0, quietUntil = 0, kept = {};

        function get(address, params) {
            var q = Object.keys(params).map(function (k) { return k + "=" + encodeURIComponent(params[k]); }).join("&");
            return env.request({url: address + "?" + q, timeout: 20});
        }

        // The results, or null when DuckDuckGo wants to see a person
        function results(query, recent) {
            if (env.now() < quietUntil) return null;
            var wait = askedAt + 1500 - env.now();
            if (wait > 0) env.wait(wait);
            var params = {q: query};
            if (recent) params.df = PERIODS[recent];
            var r = get(PAGE, params);
            askedAt = env.now();
            var found = r.status === 200 ? parse(r.body) : [];
            if (found.length || (r.status === 200 && /no-results|No\s+results/.test(r.body))) return found;
            if (r.status === 202 || r.status === 403 || r.status === 429 || /anomaly|challenge/i.test(r.body)) {
                quietUntil = env.now() + PAUSE;
                return null;
            }
            throw new Error(r.status === 200 ? "the result page of DuckDuckGo could not be read" : "DuckDuckGo answered with status " + r.status);
        }

        // What the official API knows: a summary and related subjects
        function instant(query) {
            var r = get(API, {q: query, format: "json", no_html: 1, skip_disambig: 1, t: "arozos"}), d, out = [];
            try { d = JSON.parse(r.body); } catch (e) { return out; }
            function add(title, url, excerpt) {
                if (excerpt && /^https?:\/\//.test(url || "")) out.push({title: text(title), url: url, excerpt: text(excerpt)});
            }
            if (d.Answer && typeof d.Answer === "string") add("Answer", "https://duckduckgo.com/?q=" + encodeURIComponent(query), d.Answer);
            add(d.Heading, d.AbstractURL, d.AbstractText);
            add(d.Heading, d.DefinitionURL, d.Definition);
            (d.Results || []).concat(d.RelatedTopics || []).forEach(function (t) {
                (t.Topics || [t]).forEach(function (x) { add(String(x.Text || "").split(" - ")[0], x.FirstURL, x.Text); });
            });
            return out;
        }

        function check(args) {
            var q = typeof args.query === "string" ? args.query.trim() : "";
            if (!q) return "query is missing";
            if (q.length > 400) return "query is too long for a search engine; use a few words";
            if (args.recent && !Object.prototype.hasOwnProperty.call(PERIODS, args.recent)) return "recent has to be day, week, month or year";
            return "";
        }

        function call(args) {
            var query = args.query.trim(), key = query + "\n" + (args.recent || ""), found, note = "";
            try {
                found = kept[key] || results(query, args.recent);
                if (!found) {
                    found = instant(query);
                    note = "DuckDuckGo wants to check that a person is searching, so it gave no web results. ";
                    if (!found.length) {
                        return {text: "Error: " + note + "Do not repeat the search now. Go on with addresses you know, or tell the user to try again in a few minutes.", ok: false, extra: null};
                    }
                    note += "This is only what its encyclopedia knows:";
                } else {
                    kept[key] = found;
                }
            } catch (e) {
                return {text: "Error: the search did not work: " + AgentStore.errText(e), ok: false, extra: null};
            }
            if (!found.length) return {text: "Nothing was found. Try other words.", ok: true, extra: {results: []}};
            found = found.slice(0, MAX_RESULTS);
            var lines = found.map(function (r, i) { return (i + 1) + ". " + r.title + "\n   " + r.url + (r.excerpt ? "\n   " + r.excerpt : ""); });
            if (note) lines.unshift(note);
            return {text: lines.join("\n"), ok: true, extra: {results: found.map(function (r) { return {title: r.title, url: r.url}; })}};
        }

        return {definition: DEFINITION, check: check, call: call};
    }

    return {create: create, parse: parse};
})();
