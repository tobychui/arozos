/*
    Agents: sessions, memories, skills and settings

    Everything is kept as plain files in the user's own drive, so it is
    backed up with it and can be read and edited by hand:

        user:/.appdata/Agents/
            settings.json
            sessions/<id>.json      line 1: the entry shown in the list,
                                    line 2: the conversation
            memory/<slug>.md        name and description on top, then text
            skills/<slug>/SKILL.md  the same, plus any files next to it

    The list of sessions reads only the first line of every file.

    The app brings skills of its own in web/Agents/skills, in the same form.
    A skill of the user with the same name takes the place of one of those.
*/

var AgentStore = (function () {
    var ROOT = "user:/.appdata/Agents/";
    var MAX_TITLE = 120, MAX_DESCRIPTION = 400;

    var DEFAULTS = {
        instructions: "",       // added to the system prompt by the user
        model: "",              // "" = the default model of the server
        effort: "",             // "" = the model's own default
        mode: "ask",            // ask | auto | chat
        useMemory: true,
        webSearch: true,        // offer web_search, which tells DuckDuckGo the words
        disabledSkills: [],
        temperature: null,      // null = not sent
        maxSteps: 40,
        autoCompact: true,      // sum up the older messages of long chats
        compactAt: null,        // at this many tokens; null = 80% of what the model takes in
        contextSizes: {}        // model -> tokens, where the server and the list are wrong
    };

    function errText(e) { return e && e.message !== undefined ? String(e.message) : String(e); }

    // One line, without control characters, at most max characters
    function line(s, max) {
        s = String(s === undefined || s === null ? "" : s).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
        return s.length > max ? s.substring(0, max - 3) + "..." : s;
    }

    // A file name for a memory or skill. Letters of every script are kept.
    function slug(name) {
        var s = String(name || "").toLowerCase()
            .replace(/[\u0000-\u002c\u002e\u002f\u003a-\u0040\u005b-\u0060\u007b-\u00bf\u2000-\u206f\u3000-\u303f\uff00-\uff0f\uff1a-\uff20]+/g, "-")
            .replace(/-+/g, "-").replace(/^-|-$/g, "");
        if (s.length > 60) s = s.substring(0, 60).replace(/-$/, "");
        // Windows does not allow these as file names
        if (/^(con|prn|aux|nul|com\d|lpt\d)$/.test(s)) s += "-1";
        return s;
    }

    function isSlug(s) { return typeof s === "string" && s !== "" && s.length <= 80 && slug(s) === s; }

    function isSessionId(id) { return typeof id === "string" && /^[a-z0-9]{8,40}$/.test(id); }

    // A file inside a skill folder: relative, no "..", no hidden names
    function skillFileName(name) {
        var parts = String(name || "").replace(/\\/g, "/").split("/");
        if (parts.length > 4) return "";
        for (var i = 0; i < parts.length; i++) {
            if (!/^[^\u0000-\u001f<>:"|?*]{1,80}$/.test(parts[i]) || /^\.|[. ]$/.test(parts[i])) return "";
        }
        return parts.join("/");
    }

    // ── Text with a header ("---" lines around "key: value")

    function parseHeader(text) {
        text = String(text).replace(/\r\n/g, "\n");
        var out = {name: "", description: "", content: text};
        if (text.indexOf("---\n") !== 0) return out;
        var end = text.indexOf("\n---", 3);
        if (end < 0) return out;
        var head = text.substring(4, end).split("\n");
        for (var i = 0; i < head.length; i++) {
            var m = /^(name|description):\s*(.*)$/.exec(head[i]);
            if (!m) continue;
            var v = m[2].trim();
            if (v.length > 1 && /^".*"$/.test(v)) { try { v = JSON.parse(v); } catch (e) { v = v.slice(1, -1); } }
            else if (v.length > 1 && /^'.*'$/.test(v)) v = v.slice(1, -1).replace(/''/g, "'");
            out[m[1]] = v;
        }
        var body = text.indexOf("\n", end + 1);
        out.content = body < 0 ? "" : text.substring(body + 1).replace(/^\n+/, "");
        return out;
    }

    function withHeader(name, description, content) {
        // quoted, because a value may hold ": " or "#"
        return "---\nname: " + JSON.stringify(name) + "\ndescription: " + JSON.stringify(description) + "\n---\n\n" +
            String(content).replace(/\r\n/g, "\n").replace(/\s+$/, "") + "\n";
    }

    // The skills of the app; appdata is the AGI library, which reads the web folder
    function shipped(appdata) {
        var AT = "Agents/skills";
        function names(path) { return JSON.parse(appdata.listDir(path)).map(function (p) { return String(p).split("/").pop(); }); }
        return {
            ids: function () { try { return names(AT).filter(isSlug); } catch (e) { return []; } },
            files: function (id) { return names(AT + "/" + id).filter(function (n) { return n !== "SKILL.md" && skillFileName(n) === n; }); },
            read: function (id, name) { return appdata.readFile(AT + "/" + id + "/" + name).replace(/\r\n/g, "\n"); }
        };
    }

    // own: the skills of the app, see shipped()
    function create(fs, own) {
        var S = {root: ROOT, defaults: DEFAULTS};

        function dir(name) {
            var d = ROOT + name;
            if (!fs.isDir(d)) fs.mkdir(d);
            return d + "/";
        }

        function entries(name) {
            var d = ROOT + name;
            try { if (!fs.isDir(d)) return []; } catch (e) { return []; }
            return fs.readdir(d + "/", "default", false);
        }

        // Deletes a folder: files first, then folders from the deepest up
        function removeTree(path) {
            var files = fs.walk(path, "file") || [], folders = fs.walk(path, "folder") || [], i;
            for (i = 0; i < files.length; i++) fs.deleteFile(files[i]);
            folders.sort(function (a, b) { return b.length - a.length; });
            for (i = 0; i < folders.length; i++) {
                try { if (fs.isDir(folders[i])) fs.deleteFile(folders[i]); } catch (e) { /* removed with its parent */ }
            }
            if (fs.isDir(path)) fs.deleteFile(path);
        }

        // ── Settings

        S.settings = function () {
            var out = {}, saved = {}, k;
            for (k in DEFAULTS) out[k] = DEFAULTS[k];
            out.disabledSkills = [];
            out.contextSizes = {};
            try {
                if (fs.fileExists(ROOT + "settings.json")) saved = JSON.parse(fs.readFile(ROOT + "settings.json")) || {};
            } catch (e) { saved = {}; }
            return cleanSettings(out, saved);
        };

        function tokens(n, least) { return Math.max(least, Math.min(20000000, Math.floor(n))); }

        function cleanSettings(out, v) {
            if (typeof v.instructions === "string") out.instructions = v.instructions.substring(0, 20000);
            if (typeof v.model === "string") out.model = line(v.model, 200);
            if (typeof v.effort === "string" && /^(|none|minimal|low|medium|high|xhigh|max)$/.test(v.effort)) out.effort = v.effort;
            if (v.mode === "ask" || v.mode === "auto" || v.mode === "chat") out.mode = v.mode;
            if (typeof v.useMemory === "boolean") out.useMemory = v.useMemory;
            if (typeof v.webSearch === "boolean") out.webSearch = v.webSearch;
            if (Array.isArray(v.disabledSkills)) out.disabledSkills = v.disabledSkills.filter(isSlug);
            if (v.temperature === null || (typeof v.temperature === "number" && v.temperature >= 0 && v.temperature <= 2)) out.temperature = v.temperature;
            if (typeof v.maxSteps === "number" && v.maxSteps >= 1) out.maxSteps = Math.min(200, Math.floor(v.maxSteps));
            if (typeof v.autoCompact === "boolean") out.autoCompact = v.autoCompact;
            if (v.compactAt === null) out.compactAt = null;
            else if (typeof v.compactAt === "number" && v.compactAt >= 1) out.compactAt = tokens(v.compactAt, 4000);
            if (v.contextSizes && typeof v.contextSizes === "object" && !Array.isArray(v.contextSizes)) {
                out.contextSizes = {};
                Object.keys(v.contextSizes).slice(0, 100).forEach(function (m) {
                    var n = v.contextSizes[m];
                    if (line(m, 200) && typeof n === "number" && n >= 1) out.contextSizes[line(m, 200)] = tokens(n, 1000);
                });
            }
            return out;
        }

        // Changes the given settings and leaves the others as they are
        S.saveSettings = function (changes) {
            var s = cleanSettings(S.settings(), changes || {});
            if (!fs.isDir(ROOT)) fs.mkdir(ROOT);
            fs.writeFile(ROOT + "settings.json", JSON.stringify(s, null, 2));
            return s;
        };

        // ── Sessions

        S.newSessionId = function () {
            var r = "";
            while (r.length < 8) r += Math.floor(Math.random() * 36).toString(36);
            return Date.now().toString(36) + r;
        };

        function sessionPath(id) {
            if (!isSessionId(id)) throw new Error("invalid session id");
            return ROOT + "sessions/" + id + ".json";
        }

        S.sessions = function () {
            var list = entries("sessions"), out = [];
            for (var i = 0; i < list.length; i++) {
                var m = /^([a-z0-9]+)\.json$/.exec(list[i].Filename);
                if (!m || !isSessionId(m[1]) || list[i].IsDir) continue;
                try {
                    var head = JSON.parse(fs.readRange(ROOT + "sessions/" + list[i].Filename, 0, 4096).split("\n")[0]);
                    head.id = m[1];
                    out.push(head);
                } catch (e) { /* not a session, or damaged: leave it out */ }
            }
            out.sort(function (a, b) { return (b.updated || 0) - (a.updated || 0); });
            return out;
        };

        // Only the list entry; null when the session is gone
        S.sessionMeta = function (id) {
            var path = sessionPath(id);
            if (!fs.fileExists(path)) return null;
            return JSON.parse(fs.readRange(path, 0, 4096).split("\n")[0]);
        };

        S.loadSession = function (id) {
            var path = sessionPath(id);
            if (!fs.fileExists(path)) throw new Error("This conversation does not exist any more");
            var text = fs.readFile(path), cut = text.indexOf("\n");
            var meta = JSON.parse(text.substring(0, cut)), body = JSON.parse(text.substring(cut + 1));
            meta.id = id;
            return {meta: meta, body: body};
        };

        S.saveSession = function (session) {
            var m = session.meta;
            dir("sessions");
            fs.writeFile(sessionPath(m.id), JSON.stringify({
                title: line(m.title, MAX_TITLE), created: m.created, updated: m.updated,
                model: line(m.model, 200), count: session.body.messages.length, pinned: !!m.pinned, renamed: !!m.renamed
            }) + "\n" + JSON.stringify(session.body) + "\n");
        };

        S.updateSession = function (id, changes) {
            var s = S.loadSession(id);
            if (typeof changes.title === "string" && line(changes.title, MAX_TITLE)) { s.meta.title = line(changes.title, MAX_TITLE); s.meta.renamed = true; }
            if (typeof changes.pinned === "boolean") s.meta.pinned = changes.pinned;
            S.saveSession(s);
            return s.meta;
        };

        // Deletes a session with the files that were uploaded for it
        S.deleteSession = function (id) {
            var path = sessionPath(id);
            if (!fs.fileExists(path)) return;
            try {
                S.loadSession(id).body.messages.forEach(function (m) {
                    (m.files || []).forEach(function (f) {
                        var p = String(f.path), folder = p.substring(0, p.lastIndexOf("/"));
                        if (!/^user:\/\.appdata\/Agents\/uploads\/[a-z0-9]+\/[^\/]+$/.test(p)) return;
                        if (fs.fileExists(p)) fs.deleteFile(p);
                        if (fs.isDir(folder) && !fs.readdir(folder + "/", "default", true).length) fs.deleteFile(folder);
                    });
                });
            } catch (e) { /* a damaged session can still be deleted */ }
            fs.deleteFile(path);
        };

        // A new folder for the files of one message
        S.uploadFolder = function (priv) {
            var d = (priv ? "tmp:/Agents/" : ROOT + "uploads/") + S.newSessionId() + "/";
            fs.mkdir(d);
            return d;
        };

        // ── Memories

        S.memories = function () {
            var list = entries("memory"), out = [];
            for (var i = 0; i < list.length; i++) {
                var id = list[i].Filename.replace(/\.md$/, "");
                if (list[i].IsDir || id === list[i].Filename || !isSlug(id)) continue;
                try {
                    var h = parseHeader(fs.readRange(ROOT + "memory/" + list[i].Filename, 0, 4096));
                    out.push({id: id, name: line(h.name || id, 80), description: line(h.description, MAX_DESCRIPTION), updated: list[i].Modtime});
                } catch (e) { /* unreadable */ }
            }
            out.sort(function (a, b) { return a.id < b.id ? -1 : 1; });
            return out;
        };

        S.readMemory = function (id) {
            id = slug(id);
            var path = ROOT + "memory/" + id + ".md";
            if (!isSlug(id) || !fs.fileExists(path)) throw new Error("There is no memory named \"" + id + "\"");
            var h = parseHeader(fs.readFile(path));
            return {id: id, name: h.name || id, description: h.description, content: h.content};
        };

        S.saveMemory = function (m) {
            var id = slug(m.id || m.name);
            if (!isSlug(id)) throw new Error("A memory needs a name");
            if (!String(m.content || "").trim()) throw new Error("A memory needs some content");
            var name = line(m.name || id, 80);
            var description = line(m.description || String(m.content).split("\n")[0], MAX_DESCRIPTION);
            var path = dir("memory") + id + ".md", existed = fs.fileExists(path);
            fs.writeFile(path, withHeader(name, description, m.content));
            return {id: id, name: name, description: description, replaced: existed};
        };

        S.deleteMemory = function (id) {
            id = slug(id);
            var path = ROOT + "memory/" + id + ".md";
            if (!isSlug(id) || !fs.fileExists(path)) throw new Error("There is no memory named \"" + id + "\"");
            fs.deleteFile(path);
            return id;
        };

        // ── Skills

        S.skills = function () {
            var list = entries("skills"), out = [], off = S.settings().disabledSkills;
            for (var i = 0; i < list.length; i++) {
                var id = list[i].Filename;
                if (!list[i].IsDir || !isSlug(id)) continue;
                try {
                    var h = parseHeader(fs.readRange(ROOT + "skills/" + id + "/SKILL.md", 0, 4096));
                    out.push({id: id, name: line(h.name || id, 80), description: line(h.description, MAX_DESCRIPTION), enabled: off.indexOf(id) < 0, builtin: false});
                } catch (e) { /* no SKILL.md */ }
            }
            // scripts: it needs them, so it is of no use without the Terminal
            ownSkills().forEach(function (id) {
                if (out.some(function (s) { return s.id === id; })) return;
                var h = parseHeader(own.read(id, "SKILL.md"));
                out.push({id: id, name: line(h.name || id, 80), description: line(h.description, MAX_DESCRIPTION), enabled: off.indexOf(id) < 0,
                    builtin: true, scripts: own.files(id).some(isScript)});
            });
            out.sort(function (a, b) { return a.id < b.id ? -1 : 1; });
            return out;
        };

        function ownSkills() { return own ? own.ids() : []; }

        function hasSkill(id) { return isSlug(id) && fs.fileExists(ROOT + "skills/" + id + "/SKILL.md"); }

        // Is this a skill of the app, with none of the user in its place?
        S.isBuiltin = function (id) {
            id = slug(id);
            return !hasSkill(id) && ownSkills().indexOf(id) >= 0;
        };

        function skillDir(id) {
            if (!hasSkill(id)) throw new Error("There is no skill named \"" + id + "\"");
            return ROOT + "skills/" + id + "/";
        }

        S.readSkill = function (id) {
            if (S.isBuiltin(id)) {
                var o = parseHeader(own.read(slug(id), "SKILL.md"));
                return {id: slug(id), name: o.name || slug(id), description: o.description, content: o.content, files: own.files(slug(id)).sort(), path: "", builtin: true};
            }
            var d = skillDir(slug(id)), h = parseHeader(fs.readFile(d + "SKILL.md")), files = [];
            var all = fs.walk(d, "file") || [];
            for (var i = 0; i < all.length; i++) {
                var rel = String(all[i]).substring(d.length);
                if (rel !== "SKILL.md" && skillFileName(rel) === rel) files.push(rel);
            }
            files.sort();
            return {id: slug(id), name: h.name || slug(id), description: h.description, content: h.content, files: files, path: d, builtin: false,
                replaces: ownSkills().indexOf(slug(id)) >= 0};      // the app has one of this name
        };

        S.readSkillFile = function (id, name) {
            if (S.isBuiltin(id)) {
                if (own.files(slug(id)).indexOf(name) < 0) throw new Error("The skill has no file \"" + name + "\"");
                return own.read(slug(id), name);
            }
            var d = skillDir(slug(id)), f = skillFileName(name);
            if (!f || !fs.fileExists(d + f)) throw new Error("The skill has no file \"" + name + "\"");
            return fs.readFile(d + f);
        };

        // files: [{name, content}]; content null removes the file
        S.saveSkill = function (k) {
            var id = slug(k.id || k.name), i;
            if (!isSlug(id)) throw new Error("A skill needs a name");
            if (!String(k.content || "").trim()) throw new Error("A skill needs instructions");
            var files = k.files || [];
            for (i = 0; i < files.length; i++) {
                if (!skillFileName(files[i].name) || /^skill\.md$/i.test(files[i].name)) throw new Error("\"" + files[i].name + "\" is not a usable file name");
            }
            var d = dir("skills") + id + "/", existed = fs.fileExists(d + "SKILL.md");
            var shippedFiles = S.isBuiltin(id) ? own.files(id) : [];     // the user's version needs them too
            if (!fs.isDir(d)) fs.mkdir(d);
            shippedFiles.forEach(function (n) { fs.writeFile(d + n, own.read(id, n)); });
            fs.writeFile(d + "SKILL.md", withHeader(line(k.name || id, 80), line(k.description, MAX_DESCRIPTION), k.content));
            for (i = 0; i < files.length; i++) {
                var f = skillFileName(files[i].name);
                if (files[i].content === null) {
                    if (fs.fileExists(d + f)) fs.deleteFile(d + f);
                    continue;
                }
                var parent = d + f.substring(0, f.lastIndexOf("/") + 1);
                if (!fs.isDir(parent)) fs.mkdir(parent);
                fs.writeFile(d + f, String(files[i].content));
            }
            return {id: id, name: line(k.name || id, 80), path: d, replaced: existed};
        };

        S.deleteSkill = function (id) {
            id = slug(id);
            if (S.isBuiltin(id)) throw new Error("This skill comes with the app and can only be switched off");
            removeTree(skillDir(id));
            var s = S.settings();
            if (s.disabledSkills.indexOf(id) >= 0) S.saveSettings({disabledSkills: s.disabledSkills.filter(function (x) { return x !== id; })});
            return id;
        };

        S.enableSkill = function (id, on) {
            if (!isSlug(id)) throw new Error("invalid skill");
            var off = S.settings().disabledSkills.filter(function (x) { return x !== id; });
            if (!on) off.push(id);
            S.saveSettings({disabledSkills: off});
        };

        return S;
    }

    function isScript(name) { return /\.(agi|js)$/i.test(name); }

    return {create: create, shipped: shipped, isScript: isScript, slug: slug, isSlug: isSlug, isSessionId: isSessionId, line: line, errText: errText, parseHeader: parseHeader, root: ROOT};
})();
