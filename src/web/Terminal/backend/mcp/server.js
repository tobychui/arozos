/*
    Terminal MCP server

    Offers the Terminal's shell (bash() mode, see ../shell) as a Model
    Context Protocol server, so an AI agent can run command lines through a
    standard "tools/call".  It is transport free: hand handle() a decoded
    JSON-RPC message and send back what it returns.  Two users:

        ../mcp.agi                   JSON-RPC over HTTP POST, a new shell
                                     for every request
        Agents/backend/agent.agi     in the same VM, one shell for the whole
                                     conversation

    Use:
        includes("<path to>/Terminal/backend/mcp/server.js");
        TermMCP.loadShell("<path to>/Terminal/backend/shell/");
        var server = TermMCP.create({fs: filelib, user: USERNAME});
        var answer = server.handle({jsonrpc: "2.0", id: 1,
            method: "tools/call",
            params: {name: "bash", arguments: {command: "ls -l"}}});

    create() options:
        fs            the file library the shell works on (filelib)
        user          user name shown by whoami
        cwd           folder to start in (default "user:/")
        onOutput      function (stream, text): output while a command runs
        interrupted   function () -> true to stop the running command
        open          function (path) that shows a file or folder on the user's
                      desktop for the command "open": "" or why it did not
        maxOutput     characters of output an answer may carry (default 30000)

    handle() returns null for a notification, which has no answer.  A command
    that fails is a normal result with isError set, as the protocol asks:
    JSON-RPC errors are for requests that are wrong themselves.
*/

var TermMCP = (function () {
    var PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
    var SHELL_FILES = ["shell.js", "applets.js", "text.js", "awk.js", "files.js",
        "archive.js", "system.js", "tools.js", "interactive.js", "procs.js", "accounts.js", "media.js"];
    var DEFAULT_TIMEOUT = 120, MAX_TIMEOUT = 600;    // seconds

    var BASH_TOOL = {
        name: "bash",
        title: "Terminal",
        description: "Run a command line in the ArozOS terminal and return its output. " +
            "The shell is POSIX-like (pipes, redirection, variables, loops, functions, here-documents) with the usual " +
            "commands built in: ls cat cp mv rm mkdir find grep sed awk sort uniq head tail wc cut tr diff tar zip unzip " +
            "curl wget git sqlite3 ffmpeg (stripped down) du df and more; `help` lists all of them. It works on the user's virtual drives, " +
            "not on the host: the home folder is user:/ (also ~) and other drives are written like tmp:/. " +
            "Programs such as python, node or apt do not exist. Nobody can answer prompts. " +
            "The working directory and variables are kept between calls of one session.",
        inputSchema: {
            type: "object",
            properties: {
                command: {type: "string", description: "The command line or script to run"},
                cwd: {type: "string", description: "Folder to change to first, for example user:/Desktop"},
                timeout: {type: "integer", description: "Seconds before the command is stopped (default " + DEFAULT_TIMEOUT + ", at most " + MAX_TIMEOUT + ")"}
            },
            required: ["command"]
        }
    };

    // Reads the shell into the VM.  includes() starts at the folder of the
    // running script, so the caller says where shell/ is from there.
    function loadShell(base) {
        if (typeof TermShell !== "undefined") return;
        for (var i = 0; i < SHELL_FILES.length; i++) includes(base + SHELL_FILES[i]);
    }

    function errText(e) { return e && e.message !== undefined ? String(e.message) : String(e); }

    // Keeps the start and the end of a long text: errors tend to come last.
    function clip(text, max) {
        if (text.length <= max) return text;
        var head = Math.floor(max * 0.6), tail = max - head;
        return text.substring(0, head) +
            "\n\n[... " + (text.length - max) + " characters left out; use head, tail, grep or a file to see less at a time ...]\n\n" +
            text.substring(text.length - tail);
    }

    function create(opts) {
        opts = opts || {};
        var maxOutput = opts.maxOutput > 0 ? opts.maxOutput : 30000;
        var sh = null, deadline = 0, timedOut = false;

        function interrupted() {
            if (deadline && Date.now() > deadline) { timedOut = true; return true; }
            return !!(opts.interrupted && opts.interrupted());
        }

        function shell() {
            if (sh) return sh;
            sh = TermShell.create({
                fs: opts.fs,
                user: opts.user,
                home: "user:/",
                hooks: {
                    interrupted: interrupted,
                    sleep: function (ms) { delay(ms); },
                    open: opts.open
                }
            });
            if (opts.cwd) sh.run("cd " + quote(opts.cwd), {out: noop, err: noop, tty: false});
            return sh;
        }

        function noop() { }

        function quote(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

        // Runs a command line: {output, status, cwd, interrupted, timedOut}
        function run(command, timeout) {
            var s = shell(), all = [], size = 0, cap = maxOutput * 4, dropped = 0, r;
            function take(stream) {
                return function (t) {
                    t = String(t);
                    // a command that prints without end must not fill the memory
                    if (size < cap) { all.push(t); size += t.length; } else dropped += t.length;
                    if (opts.onOutput) opts.onOutput(stream, t);
                };
            }
            timedOut = false;
            deadline = Date.now() + timeout * 1000;
            try {
                r = s.run(String(command), {out: take("out"), err: take("err"), tty: false});
                if (r.incomplete) {
                    s.cancelPending();
                    take("err")("sh: syntax error: unexpected end of input\n");
                    r = {status: 2};
                }
            } catch (e) {
                take("err")("sh: " + errText(e) + "\n");
                r = {status: 1};
            }
            deadline = 0;
            var text = all.join("");
            if (dropped) text += "\n[" + dropped + " more characters were not kept]\n";
            return {
                output: clip(text, maxOutput),
                status: r.status === undefined ? 0 : r.status,
                cwd: s.cwd,
                interrupted: !!r.interrupted,
                timedOut: timedOut
            };
        }

        function callBash(args) {
            if (!args || typeof args.command !== "string" || !/\S/.test(args.command)) {
                return fail("bash: the argument \"command\" is missing");
            }
            var timeout = parseInt(args.timeout, 10);
            if (!(timeout > 0)) timeout = DEFAULT_TIMEOUT;
            if (timeout > MAX_TIMEOUT) timeout = MAX_TIMEOUT;
            if (args.cwd) {
                var cd = run("cd " + quote(args.cwd), 10);
                if (cd.status !== 0) return result(cd);
            }
            var r = run(args.command, timeout);
            if (r.timedOut) r.note = "stopped after " + timeout + " seconds";
            else if (r.interrupted) r.note = "stopped by the user";
            return result(r);
        }

        function result(r) {
            var text = r.output, notes = [];
            if (r.note) notes.push(r.note);
            if (r.status !== 0) notes.push("exit status " + r.status);
            if (text === "" && !notes.length) notes.push("no output");
            if (notes.length) text += (text === "" || /\n$/.test(text) ? "" : "\n") + "[" + notes.join(", ") + "]";
            return {
                content: [{type: "text", text: text}],
                structuredContent: {output: r.output, exitCode: r.status, cwd: r.cwd, interrupted: r.interrupted},
                isError: r.status !== 0
            };
        }

        function fail(text) { return {content: [{type: "text", text: text}], isError: true}; }

        function rpcError(id, code, message) {
            return {jsonrpc: "2.0", id: id === undefined ? null : id, error: {code: code, message: message}};
        }

        function handle(msg) {
            if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
                return rpcError(msg && msg.id, -32600, "Invalid Request");
            }
            if (msg.id === undefined || msg.id === null) return null;    // a notification
            var params = msg.params || {}, answer;
            switch (msg.method) {
            case "initialize":
                answer = {
                    protocolVersion: PROTOCOLS.indexOf(params.protocolVersion) >= 0 ? params.protocolVersion : PROTOCOLS[0],
                    capabilities: {tools: {listChanged: false}},
                    serverInfo: {name: "arozos-terminal", title: "ArozOS Terminal", version: "1.0.0"},
                    instructions: "Runs command lines in the ArozOS shell, on the virtual drives of the signed in user."
                };
                break;
            case "ping":
                answer = {};
                break;
            case "tools/list":
                answer = {tools: [BASH_TOOL]};
                break;
            case "tools/call":
                if (params.name !== BASH_TOOL.name) return rpcError(msg.id, -32602, "Unknown tool: " + params.name);
                answer = callBash(params.arguments);
                break;
            default:
                return rpcError(msg.id, -32601, "Method not found: " + msg.method);
            }
            return {jsonrpc: "2.0", id: msg.id, result: answer};
        }

        return {
            handle: handle,
            shell: shell,
            cwd: function () { return shell().cwd; },
            displayCwd: function () { return shell().displayCwd(); }
        };
    }

    return {create: create, loadShell: loadShell, shellFiles: SHELL_FILES, clip: clip};
})();
