/*
    Agents: the guard of private sessions

    A private session must not reach what other sessions left behind: their
    conversations, the memories and the skills the user did not pick.  Those
    are files in the user's drive and the agent has a shell on that drive, so
    a private session gets a file library that does not show them.

    guard = AgentGuard.create(filelib, ["user:/.appdata/Agents/skills/x/"])
    guard.fs            filelib without the folder ".appdata/Agents"
    guard.wrap(lib)     the same for ziplib, git, sqlite, ...
    guard.requirelib    a requirelib() that hands out wrapped libraries

    A path is refused when it names the folder on any drive, because the same
    files can be reachable through more than one (an administrator may have
    added a drive that holds the users' folders).  Folders above it can be
    listed, without it.  Operations that take a folder with everything in it
    (copy, zip, git) are refused when it is inside.

    The folders given to create() (the skills the user picked) can be read,
    but not changed.

    This guards what the shell and the file tools do.  It cannot guard
    JavaScript of the agent, which could call the native functions, so
    private sessions have no run_agi tool.
*/

var AgentGuard = (function () {
    var HIDDEN = [".appdata", "agents"];

    // Folds a name the way a case insensitive file system does. Windows also
    // ignores dots and spaces at the end.
    function fold(name) {
        var s = String(name).toUpperCase().toLowerCase();
        return s.replace(/[. ]+$/, "") || s;
    }

    function segments(path) {
        var parts = String(path).replace(/\\/g, "/").replace(/^[^\/:]*:/, "").split("/"), out = [];
        for (var i = 0; i < parts.length; i++) {
            if (parts[i] === "" || parts[i] === ".") continue;
            if (parts[i] === "..") out.pop();
            else out.push(parts[i]);
        }
        return out;
    }

    // Is this path the hidden folder or something in it?
    function hidden(path) {
        var s = segments(path);
        for (var i = 0; i < s.length; i++) {
            // "AGENTS~1" is the short name Windows gives a folder and
            // "Agents::$DATA" another way to write it
            if (/^[^.]{1,6}~\d+(\.[^.]{0,3})?$/.test(s[i]) || s[i].indexOf(":") >= 0) return true;
            if (fold(s[i]) === HIDDEN[1] && i > 0 && fold(s[i - 1]) === HIDDEN[0]) return true;
        }
        return false;
    }

    var READS = ["readFile", "readRange", "readBinaryFile", "fileExists", "isDir", "filesize", "mtime",
        "md5", "sha256", "rootName", "readdir", "walk", "glob", "aglob"];

    function create(fs, readable) {
        readable = readable || [];

        // Inside one of the folders that may be read
        function allowed(path) {
            var drive = /^([^\/\\:]+):/.exec(path);
            if (!drive) return false;
            var full = drive[1] + ":/" + segments(path).join("/") + "/";
            return readable.some(function (r) { return full.indexOf(r) === 0; });
        }

        function deny(path) {
            throw new Error("Permission denied: a private session cannot use " + path);
        }

        function check(path) { if (hidden(path)) deny(path); }
        function checkRead(path) { if (hidden(path) && !allowed(path)) deny(path); }

        // Is the hidden folder somewhere below this folder?
        function holds(path) {
            var dir;
            try { dir = fs.isDir(path); } catch (e) { return false; }
            if (!dir) return false;
            var below = fs.walk(path, "folder") || [];
            return below.some(hidden);
        }

        // Is this argument of a library function a path? Those take other
        // texts too: web addresses, SQL, messages.
        var drives = null;
        function isPath(s) {
            var m = /^(?:\.\/)?([^\/\\:\s]+):(.?)/.exec(s);
            if (!m || /^(https?|ftp|sftp|ssh|git|data|magnet)$/i.test(m[1])) return false;
            if (m[2] === "/" || m[2] === "\\") return true;
            if (!drives) {
                drives = {};
                (fs.glob("/") || []).forEach(function (root) { drives[String(root).split(":")[0]] = true; });
            }
            return drives[m[1]] === true;
        }

        // Every path among the arguments of a call, options included
        function checkAll(v, depth) {
            if (typeof v === "string") {
                if (!isPath(v)) return;
                check(v);
                if (holds(v)) deny(v);
            } else if (v && typeof v === "object" && depth < 4) {
                for (var k in v) if (Object.prototype.hasOwnProperty.call(v, k)) checkAll(v[k], depth + 1);
            }
        }

        function shown(path) { return !hidden(path) || allowed(path); }

        // A library whose functions refuse hidden paths anywhere in their
        // arguments, and folders that hold the hidden one
        function wrap(lib) {
            var out = {};
            Object.keys(lib).forEach(function (name) {
                var f = lib[name];
                if (typeof f !== "function") { out[name] = f; return; }
                out[name] = function () {
                    for (var i = 0; i < arguments.length; i++) checkAll(arguments[i], 0);
                    return f.apply(lib, arguments);
                };
            });
            return out;
        }

        // filelib: the path is always the first argument
        var g = {};
        Object.keys(fs).forEach(function (name) {
            g[name] = function () {
                (READS.indexOf(name) >= 0 ? checkRead : check)(String(arguments[0]));
                return fs[name].apply(fs, arguments);
            };
        });
        ["walk", "glob", "aglob"].forEach(function (name) {
            if (!fs[name]) return;
            g[name] = function (path, a, b) {
                checkRead(path);
                var list = b !== undefined ? fs[name](path, a, b) : a !== undefined ? fs[name](path, a) : fs[name](path);
                return Array.isArray(list) ? list.filter(shown) : list;
            };
        });
        g.readdir = function (path, sort, showHidden) {
            checkRead(path);
            return fs.readdir(path, sort, showHidden).filter(function (e) { return shown(e.Filepath); });
        };
        ["copy", "rename"].forEach(function (name) {
            g[name] = function (from, to) {
                (name === "copy" ? checkRead : check)(String(from));
                check(String(to));
                if (!allowed(String(from)) && holds(String(from))) deny(from);
                return fs[name].apply(fs, arguments);
            };
        });

        var wrapped = {filelib: g};

        return {
            fs: g,
            hidden: hidden,
            check: check,
            // what is handed to a script: no text in it may name the folder
            checkAll: function (v) {
                (function look(x, depth) {
                    if (typeof x === "string") check(x);
                    else if (x && typeof x === "object" && depth < 6) Object.keys(x).forEach(function (k) { look(x[k], depth + 1); });
                })(v, 0);
                checkAll(v, 0);
            },
            wrap: wrap,
            // load(name) makes the library a global; the global is replaced
            requirelib: function (load, scope) {
                return function (name) {
                    if (wrapped[name]) { scope[name] = wrapped[name]; return true; }
                    if (!load(name)) return false;
                    if (scope[name] && typeof scope[name] === "object") {
                        wrapped[name] = wrap(scope[name]);
                        scope[name] = wrapped[name];
                    }
                    return true;
                };
            }
        };
    }

    return {create: create, hidden: hidden};
})();
