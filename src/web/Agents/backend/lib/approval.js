/*
    Agents: which tool calls need the user's consent

    In "Ask first" mode the agent may look around freely but has to ask
    before it changes anything.  For the shell that means telling a harmless
    command line from any other.  The check knows the harmless ones and asks
    about everything it does not fully understand: redirection, variables,
    substitution, unknown commands and options that write.

        AgentApproval.reason(tool, args, shell)   "" when no consent is
                                                  needed, else why it is
*/

var AgentApproval = (function () {
    var PLAIN = words("ls cat head tail wc pwd echo printf cd grep cut tr nl rev paste diff cmp file stat du df tree " +
        "basename dirname realpath date cal true false test [ which type help uname whoami id groups free uptime ps " +
        "md5sum sha1sum sha256sum hexdump printenv neofetch open");

    var GIT = words("status log diff show");

    function words(s) {
        var out = {};
        s.split(" ").forEach(function (w) { out[w] = true; });
        return out;
    }

    function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }

    // Splits a command line into commands of words. null when it uses
    // anything but plain words, quotes, pipes and lists.
    function split(line) {
        var cmds = [[]], word = null, i = 0, n = line.length;
        function endWord() { if (word !== null) { cmds[cmds.length - 1].push(word); word = null; } }
        function endCmd() { endWord(); cmds.push([]); }
        while (i < n) {
            var c = line.charAt(i);
            if (c === " " || c === "\t") { endWord(); i++; }
            else if (c === "\n" || c === ";") { endCmd(); i++; }
            else if (c === "|") { endCmd(); i += line.charAt(i + 1) === "|" ? 2 : 1; }
            else if (c === "&") {
                if (line.charAt(i + 1) !== "&") return null;
                endCmd(); i += 2;
            }
            else if (c === "'") {
                var e = line.indexOf("'", i + 1);
                if (e < 0) return null;
                word = (word || "") + line.substring(i + 1, e);
                i = e + 1;
            }
            else if (c === "\"") {
                var j = i + 1, text = "";
                while (j < n && line.charAt(j) !== "\"") {
                    var d = line.charAt(j);
                    if (d === "$" || d === "`") return null;
                    if (d === "\\") { j++; d = "\\" + line.charAt(j); }
                    text += d;
                    j++;
                }
                if (j >= n) return null;
                word = (word || "") + text;
                i = j + 1;
            }
            else if (/[<>()`$\\#!{}\r]/.test(c)) return null;
            else {
                // file names could turn into options of find and the like
                if (c === "*" || c === "?" || c === "~") cmds[cmds.length - 1].pattern = true;
                word = (word || "") + c;
                i++;
            }
        }
        endWord();
        return cmds.filter(function (w) { return w.length > 0; });
    }

    // One command: "" when it only reads
    function commandReason(w, shell) {
        var name = w[0], args = w.slice(1), k;
        // the shell may have been taught another meaning for the name
        if (shell && ((has(shell.aliases, name) && !/^(ll|la|dir)$/.test(name)) || has(shell.funcs, name))) return name;
        if (/^(ll|la|dir)$/.test(name)) return "";
        if (has(PLAIN, name)) return "";
        if (w.pattern && /^(sort|uniq|sed|find|git)$/.test(name)) return name + " with a file name pattern";
        if (name === "sort") {
            for (k = 0; k < args.length; k++) if (/^-[a-zA-Z]*o/.test(args[k]) || /^--o/.test(args[k])) return "sort -o";
            return "";
        }
        if (name === "uniq") {
            // a second file is the output
            return args.filter(function (a) { return a.charAt(0) !== "-"; }).length > 1 ? "uniq" : "";
        }
        if (name === "sed") {
            // only the common "sed -n 10,20p file"
            return args[0] === "-n" && /^\d+(,(\d+|\$))?p$/.test(args[1] || "") &&
                args.slice(2).every(function (a) { return a.charAt(0) !== "-"; }) ? "" : "sed";
        }
        if (name === "find") {
            for (k = 0; k < args.length; k++) if (/^-(exec|ok|delete|fprint|fls)/.test(args[k])) return "find " + args[k];
            return "";
        }
        if (name === "git") {
            if (!has(GIT, args[0])) return "git " + (args[0] || "");
            for (k = 1; k < args.length; k++) if (/^(-o|--out)/.test(args[k])) return "git " + args[0] + " " + args[k];
            return "";
        }
        return name;
    }

    function bashReason(line, shell) {
        // text left over from an unfinished line would come in front
        if (shell && shell.pending) return "a command line";
        var cmds = split(String(line));
        if (!cmds) return "a command line";
        for (var i = 0; i < cmds.length; i++) {
            var r = commandReason(cmds[i], shell);
            if (r) return r;
        }
        return "";
    }

    var FREE = words("read_file web_search agi_docs memory_read memory_save skill_read settings_docs settings_read settings_open open_file");

    function reason(tool, args, shell) {
        if (has(FREE, tool)) return "";
        if (tool === "bash") return bashReason(args.command, shell);
        return tool;
    }

    return {reason: reason, bashReason: bashReason, split: split};
})();
