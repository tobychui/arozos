/*
    Agents: the tools of the agent

    The terminal comes from the Terminal's MCP server; the others are here:
    files, documents, AGI scripts, memories and skills.

    AgentTools.create({fs, store, readDocs, runScript, convert, openFile,
                       privateSession, guard, skills, canRun, terminal, useMemory, resolve}) returns
        definitions       for the chat API
        check(name, args) what is wrong with a call, before the user is asked
        call(name, args)  {text, ok, extra}

    fs is the guarded library in a private session, which also has no tools
    that write memories or skills and no run_agi.  It can run the scripts of
    skills the app brings: those only touch the paths they are given, and
    guard.check refuses the ones a private session must not see.
*/

var AgentTools = (function () {
    var MAX_READ = 24000;            // characters of a file per call
    var MAX_FILE = 4 * 1024 * 1024;  // larger files are for the shell

    function def(name, description, properties, required) {
        return {type: "function", "function": {name: name, description: description, parameters: {
            type: "object", properties: properties, required: required || []
        }}};
    }

    function str(description) { return {type: "string", description: description}; }

    var FILE_TOOLS = [
        def("read_file", "Read a text file. Long files come in parts: use offset to go on.", {
            path: str("Virtual path, for example user:/Desktop/notes.txt"),
            offset: {type: "integer", description: "First line to read, from 1"},
            limit: {type: "integer", description: "Number of lines"}
        }, ["path"]),
        def("write_file", "Create a text file or replace all of its content. Missing folders are created.", {
            path: str("Virtual path"),
            content: str("The whole content")
        }, ["path", "content"]),
        def("edit_file", "Replace a piece of text in a file. old_text must be in the file exactly once, unless replace_all is set.", {
            path: str("Virtual path"),
            old_text: str("Text to find, with its line breaks and indentation"),
            new_text: str("Text to put in its place"),
            replace_all: {type: "boolean", description: "Replace every occurrence"}
        }, ["path", "old_text", "new_text"]),
        def("convert_document", "Write a document in another format, looking the same. Word, OpenDocument, Markdown, HTML, text: to pdf, docx, odt, md, html, txt. PowerPoint: to pdf, pptx, odp. Excel, CSV: to pdf, xlsx, ods, csv. PDF: to docx, md, txt.", {
            path: str("The document"),
            output: str("The new file; its extension says the format"),
            overwrite: {type: "boolean", description: "Replace the output if it exists"}
        }, ["path", "output"]),
        def("open_file", "Open a file on the user's desktop, in their app for its type: play music or a video, show a picture, a document or a web page file. A folder opens in the File Manager. It is for the user to see or hear; to learn what is in a file, read it.", {
            path: str("The file or folder")
        }, ["path"])
    ];

    var SCRIPT_TOOLS = [
        def("agi_docs", "Look up the AGI API (the JavaScript functions run_agi scripts can use). Without arguments: the list of libraries.", {
            library: str("Show every function of this library, for example filelib"),
            search: str("Find functions by a word in their name or description")
        }),
        def("run_agi", "Run an AGI script: server-side JavaScript with ArozOS libraries, for what the terminal cannot do (images, office files, databases, downloads, sharing ...). " +
            "ECMAScript 5 only: no let, const, arrow functions, template strings or promises. Load libraries with requirelib(\"filelib\") and look functions up with agi_docs first. " +
            "Answer with sendResp(text) or console.log. Call provideOutputFile(path) to offer a file to the user; OUTPUT_DIR is a folder for such files.", {
            script: str("The complete script"),
            purpose: str("A few words saying what it does, shown to the user")
        }, ["script"])
    ];

    var MEMORY_TOOLS = [
        def("memory_save", "Remember something for later conversations: a preference, a fact about the user's setup, a decision. One topic per memory. Saving under an existing name replaces it, so read it first and keep what is still true. Never store passwords or keys.", {
            name: str("Short name, for example preferred-language"),
            description: str("One line that says what it is about; it is what you will see in later conversations"),
            content: str("The memory itself")
        }, ["name", "description", "content"]),
        def("memory_read", "Read a memory in full.", {name: str("Name of the memory")}, ["name"]),
        def("memory_delete", "Delete a memory that is wrong or no longer needed.", {name: str("Name of the memory")}, ["name"])
    ];

    var SKILL_READ = def("skill_read", "Read a skill: its instructions, or one of its files.", {
        name: str("Name of the skill"),
        file: str("A file of the skill, to read instead of its instructions")
    }, ["name"]);

    var SKILL_RUN = def("skill_run", "Run a script of a skill. Read the skill first: it says what the script takes.", {
        name: str("Name of the skill"),
        file: str("The script, for example convert.agi"),
        args: {type: "object", description: "What the script takes, as the skill says"}
    }, ["name", "args"]);

    var SKILL_SAVE = def("skill_save", "Save a way of doing something as a skill for later conversations: step by step instructions, plus scripts (AGI, their input is the global ARGS) or templates as files. Do it when the user asks, or offer it after working out something worth repeating. Saving under an existing name replaces its instructions and the given files.", {
        name: str("Short name, for example resize-photos"),
        description: str("One line: what it does and when to use it"),
        instructions: str("The instructions, in Markdown"),
        files: {type: "array", description: "Files to keep with the skill", items: {type: "object", properties: {
            name: str("File name, for example resize.agi"),
            content: str("The content")
        }, required: ["name", "content"]}}
    }, ["name", "description", "instructions"]);

    function create(env) {
        var store = env.store, fs = env.fs, docs = null;
        var definitions = FILE_TOOLS.slice();
        if (env.canRun) definitions = definitions.concat(SCRIPT_TOOLS);
        if (env.useMemory) definitions = definitions.concat(MEMORY_TOOLS);
        if (env.skills.length || !env.privateSession) definitions.push(SKILL_READ);
        if (env.terminal && env.skills.length) definitions.push(SKILL_RUN);
        if (!env.privateSession) definitions.push(SKILL_SAVE);

        function need(args, name) {
            if (typeof args[name] !== "string") throw new Error("the argument \"" + name + "\" is missing");
            return args[name];
        }

        function path(args) {
            var p = need(args, "path");
            if (!p.trim()) throw new Error("the argument \"path\" is empty");
            return env.resolve(p.trim());
        }

        function readText(p) {
            if (fs.isDir(p)) throw new Error(p + " is a folder");
            if (!fs.fileExists(p)) throw new Error(p + " does not exist");
            if (fs.filesize(p) > MAX_FILE) throw new Error(p + " is too large to read here; use head, tail or grep in the terminal");
            var t = fs.readFile(p);
            if (t.substring(0, 8000).indexOf("\u0000") >= 0) throw new Error(p + " is not a text file");
            return t;
        }

        function makeParent(p) {
            var dir = p.substring(0, p.lastIndexOf("/"));
            if (!/:$/.test(dir) && !fs.isDir(dir)) fs.mkdir(dir);
        }

        var run = {
            read_file: function (a) {
                var p = path(a), lines = readText(p).replace(/\r\n/g, "\n").split("\n");
                var from = Math.max(1, parseInt(a.offset, 10) || 1), count = parseInt(a.limit, 10) || lines.length;
                if (from > lines.length) return {text: p + " has only " + lines.length + " lines", ok: false};
                var out = [], size = 0, i;
                for (i = from - 1; i < lines.length && i < from - 1 + count; i++) {
                    if (size + lines[i].length > MAX_READ) {
                        if (!out.length) { out.push(lines[i].substring(0, MAX_READ)); i++; }
                        break;
                    }
                    out.push(lines[i]);
                    size += lines[i].length + 1;
                }
                var text = out.join("\n");
                if (from > 1 || i < lines.length) text += "\n[lines " + from + " to " + i + " of " + lines.length + "]";
                return {text: text === "" ? "[the file is empty]" : text};
            },

            write_file: function (a) {
                var p = path(a), content = need(a, "content");
                if (fs.isDir(p)) throw new Error(p + " is a folder");
                var existed = fs.fileExists(p);
                makeParent(p);
                fs.writeFile(p, content);
                return {text: (existed ? "Replaced " : "Created ") + p, extra: {files: [file(p)]}};
            },

            edit_file: function (a) {
                var p = path(a), text = readText(p), from = need(a, "old_text"), to = need(a, "new_text");
                if (from === "") throw new Error("old_text is empty");
                // models write \n, the file may have Windows line ends
                if (text.indexOf(from) < 0 && text.indexOf("\r\n") >= 0) {
                    from = from.replace(/\r?\n/g, "\r\n");
                    to = to.replace(/\r?\n/g, "\r\n");
                }
                var parts = text.split(from), found = parts.length - 1;
                if (!found) throw new Error("old_text was not found in " + p + "; read the file and copy the text exactly");
                if (found > 1 && !a.replace_all) throw new Error("old_text is " + found + " times in " + p + "; add more of the text around it, or set replace_all");
                fs.writeFile(p, parts.join(to));
                return {text: "Edited " + p + (found > 1 ? " (" + found + " places)" : ""), extra: {files: [file(p)]}};
            },

            convert_document: function (a) {
                var p = path(a), out = output(a), existed = fs.fileExists(out);
                makeParent(out);
                var r = env.convert({app: AgentConvert.app(p), path: p, output: out}) || {};
                if (r.error) throw new Error(r.error);
                if (!fs.fileExists(out)) throw new Error("the file was not written");
                return {text: (existed ? "Replaced " : "Created ") + out + ((r.notes || []).length ? "\nLeft out: " + r.notes.join("; ") : ""), extra: {files: [file(out)]}};
            },

            open_file: function (a) {
                var p = path(a);
                if (fs.isDir(p)) p = p.replace(/\/*$/, "/");
                else if (!fs.fileExists(p)) throw new Error(p + " does not exist");
                var r = env.openFile(p), extra = {open: p};
                if (r.error === "blocked") return {text: "The browser did not allow a new window. The user sees a button that opens " + p, ok: false, extra: extra};
                if (r.error) throw new Error("the user's browser could not open " + p);
                return {text: r.app ? "Opened " + p + " in " + r.app : "No app is set for this type of file, so the user is asked which one opens " + p, extra: extra};
            },

            agi_docs: function (a) {
                if (!docs) docs = JSON.parse(env.readDocs());
                return {text: lookUp(docs, a.library, a.search)};
            },

            run_agi: function (a) {
                return scriptAnswer(env.runScript(need(a, "script"), a.purpose));
            },

            memory_save: function (a) {
                var m = store.saveMemory({name: need(a, "name"), description: a.description, content: need(a, "content")});
                return {text: (m.replaced ? "Updated" : "Saved") + " the memory " + m.id};
            },
            memory_read: function (a) {
                return {text: store.readMemory(need(a, "name")).content};
            },
            memory_delete: function (a) {
                return {text: "Deleted the memory " + store.deleteMemory(need(a, "name"))};
            },

            skill_read: function (a) {
                var id = skill(a);
                if (a.file && !/^skill\.md$/i.test(a.file)) return {text: store.readSkillFile(id, a.file)};
                var k = store.readSkill(id);
                return {text: k.content + (k.files.length ? "\n\n[files" + (k.path ? " in " + k.path : "") + ": " + k.files.join(", ") + "]" : "")};
            },
            skill_run: function (a) {
                var id = skill(a);
                return scriptAnswer(env.runScript(store.readSkillFile(id, script(a)), id, scriptArgs(a)));
            },
            skill_save: function (a) {
                var k = store.saveSkill({name: need(a, "name"), description: need(a, "description"), content: need(a, "instructions"),
                    files: Array.isArray(a.files) ? a.files : []});
                savedNow[k.id] = true;
                return {text: (k.replaced ? "Updated" : "Saved") + " the skill " + k.id + " in " + k.path};
            }
        };
        var savedNow = {};

        // The skill of a call, when this conversation may use it
        function skill(a) {
            var id = AgentStore.slug(need(a, "name"));
            if (!env.skills.some(function (s) { return s.id === id; }) && !savedNow[id]) {
                throw new Error("There is no skill named \"" + a.name + "\" in this conversation");
            }
            return id;
        }

        function script(a) {
            var scripts = store.readSkill(skill(a)).files.filter(AgentStore.isScript);
            if (!scripts.length) throw new Error("this skill has no scripts, only instructions");
            if (!a.file && scripts.length === 1) return scripts[0];
            if (scripts.indexOf(a.file) < 0) throw new Error("file has to be one of " + scripts.join(", "));
            return a.file;
        }

        function scriptArgs(a) {
            var v = a.args;
            if (typeof v === "string") { try { v = JSON.parse(v); } catch (e) { v = null; } }       // some models write it as text
            if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("args has to be an object with what the script takes");
            // the shell knows ~, a script does not
            return JSON.parse(JSON.stringify(v), function (k, x) { return typeof x === "string" && /^~\//.test(x) ? env.resolve(x) : x; });
        }

        function scriptAnswer(r) {
            var text = [];
            if (r.output) text.push(String(r.output));
            if (r.logs && r.logs.length) text.push("[log]\n" + r.logs.join("\n"));
            if (r.error) text.push("[the script failed: " + (r.errorMsg || "unknown error") + "]");
            (r.files || []).forEach(function (f) {
                text.push("[file " + (f.exists ? "offered to the user" : "missing") + ": " + f.path + "]");
            });
            return {text: text.join("\n\n") || "[no output]", ok: !r.error, extra: {files: r.files || []}};
        }

        function output(a) {
            var o = need(a, "output").trim();
            if (!o) throw new Error("the argument \"output\" is empty");
            return env.resolve(o);
        }

        // Calls the user would be asked about for nothing
        var checks = {
            convert_document: function (a) {
                var p = path(a), out = output(a), wrong = AgentConvert.problem(p, out);
                if (wrong) throw new Error(wrong);
                if (!fs.fileExists(p) || fs.isDir(p)) throw new Error(p + " does not exist");
                if (env.guard) env.guard.check(out);
                if (fs.fileExists(out) && a.overwrite !== true) throw new Error(out + " exists already; choose another name, or set overwrite if the user wants it replaced");
            },
            skill_run: function (a) {
                script(a);
                var args = scriptArgs(a);
                if (!env.guard) return;
                if (!store.isBuiltin(skill(a))) throw new Error("a private session only runs scripts of the skills that come with the app");
                env.guard.checkAll(args);
            }
        };

        function file(p) { return {path: p, name: p.split("/").pop(), exists: true, size: fs.filesize(p)}; }

        return {
            definitions: definitions,
            has: function (name) { return definitions.some(function (d) { return d["function"].name === name; }); },
            check: function (name, args) {
                if (!Object.prototype.hasOwnProperty.call(checks, name)) return "";
                try { checks[name](args); return ""; } catch (e) { return AgentStore.errText(e); }
            },
            call: function (name, args) {
                try {
                    var r = run[name](args);
                    return {text: r.text, ok: r.ok !== false, extra: r.extra || null};
                } catch (e) {
                    if (e && e.agentStop) throw e;
                    return {text: "Error: " + AgentStore.errText(e), ok: false, extra: null};
                }
            }
        };
    }

    // ── AGI reference, from the Terminal's api.json

    function lookUp(docs, library, search) {
        var sections = docs.sections || [], out = [], i;
        if (library) {
            var want = String(library).toLowerCase();
            for (i = 0; i < sections.length; i++) {
                var s = sections[i];
                if (s.id.toLowerCase() === want || s.name.toLowerCase() === want) {
                    out.push(s.name + (s.load ? "  -  load with " + s.load : ""));
                    (s.functions || []).forEach(function (f) { out.push(entry(f, true)); });
                    return clip(out.join("\n"));
                }
            }
            return "There is no library \"" + library + "\".\n" + overview(sections);
        }
        if (search) {
            var words = String(search).toLowerCase().split(/\s+/).filter(function (w) { return w; });
            sections.forEach(function (s) {
                (s.functions || []).forEach(function (f) {
                    var hay = (f.name + " " + f.sig + " " + f.desc).toLowerCase();
                    if (words.every(function (w) { return hay.indexOf(w) >= 0; })) out.push("[" + s.id + "] " + entry(f, true));
                });
            });
            return out.length ? clip(out.slice(0, 25).join("\n")) : "Nothing found for \"" + search + "\".\n" + overview(sections);
        }
        return overview(sections);
    }

    function entry(f, example) {
        return (f.sig || f.name) + (f.ret && f.ret !== "void" ? " -> " + f.ret : "") + "\n    " + String(f.desc || "") +
            (example && f.example ? "\n    e.g. " + String(f.example).replace(/\n/g, "\n    ") : "");
    }

    function overview(sections) {
        return "Libraries (call agi_docs with library to see the functions):\n" + sections.map(function (s) {
            var names = (s.functions || []).slice(0, 8).map(function (f) { return f.name.replace(/^.*\./, ""); }).join(", ");
            return "- " + s.id + ": " + names + ((s.functions || []).length > 8 ? ", ..." : "");
        }).join("\n");
    }

    function clip(t) { return t.length > MAX_READ ? t.substring(0, MAX_READ) + "\n[cut short; search for a function instead]" : t; }

    return {create: create, lookUp: lookUp};
})();
