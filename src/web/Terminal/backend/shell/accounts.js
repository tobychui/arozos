/*
    Terminal shell applets: accounts

    passwd chpasswd adduser deluser

    passwd changes your own password (asking for the current one) or, for
    an administrator, anyone's.  The others are for administrators.  They
    call the AGI account functions, which check the caller's rights
    themselves: changeUserPassword, createUser, userExists, removeUser.

    Passwords are read on the hidden prompt when standard input is the
    terminal.  adduser and passwd take them from a pipe too (one line, or
    two for passwd: current and new), and chpasswd reads "user:password"
    lines, so scripts can make accounts.

    Include after shell.js and applets.js (uses TermShell.util).
*/

(function (TS) {
    var U = TS.util, applet = U.applet, getopt = U.getopt;
    var GLOBAL = (function () { return this; })();

    function fail(msg, status) { throw new TS.ShellError(msg, status); }
    function message(e) { return e && e.message !== undefined ? String(e.message) : String(e); }
    function isAdmin() { return typeof GLOBAL.userIsAdmin === "function" && !!GLOBAL.userIsAdmin(); }

    function need(fn) {
        if (typeof GLOBAL[fn] !== "function") fail("accounts cannot be changed here", 1);
        return GLOBAL[fn];
    }

    function requireAdmin() {
        if (!isAdmin()) fail("only an administrator can do that", 1);
    }

    // reads one password: hidden on the terminal, a line from a pipe;
    // null when the user gives up (Ctrl+D, Ctrl+C) or the input ends
    function askPassword(c, prompt) {
        if (c.stdin && c.stdin.isTerminal) {
            // the hidden line does not echo its Enter (read -s); passwd ends the line itself
            var typed = c.stdin.readLine({prompt: prompt, secret: true});
            if (typed !== null && typed !== undefined) c.out("\n");
            return typed;
        }
        if (!c.stdin || c.stdin.unattached) fail("a password needs the terminal or a pipe", 1);
        var line = c.stdin.readLine();
        return line === null || line === undefined ? null : String(line).replace(/\r$/, "");
    }

    // asks for a new password twice on the terminal, once from a pipe
    function askNewPassword(c) {
        var pw = askPassword(c, "New password: ");
        if (pw === null) return null;
        if (pw === "") fail("the password cannot be empty", 1);
        if (c.stdin && c.stdin.isTerminal) {
            var again = askPassword(c, "Retype new password: ");
            if (again === null) return null;
            if (again !== pw) fail("passwords don't match", 1);
        }
        return pw;
    }

    function userExists(name) {
        try { return !!need("userExists")(name); } catch (e) { fail(message(e), 1); }
        return false;
    }

    // ── passwd ──────────────────────────────────────────────────────────────

    applet("passwd", "[USER]", "change a password", function (c) {
        var o = getopt(c.args, "");
        if (o.args.length > 1) fail("too many arguments", 2);
        var me = c.sh.user, target = o.args.length ? o.args[0] : me;
        var change = need("changeUserPassword");
        var own = target === me;
        if (!own) {
            requireAdmin();
            if (!userExists(target)) fail("unknown user " + target, 1);
        }
        if (c.stdin && c.stdin.isTerminal) c.out("Changing password for " + target + "\n");
        var current = "";
        if (own) {
            current = askPassword(c, "Current password: ");
            if (current === null) fail("password for " + target + " is unchanged", 1);
        }
        var pw = askNewPassword(c);
        if (pw === null) fail("password for " + target + " is unchanged", 1);
        try { change(target, pw, current); } catch (e) { fail(message(e), 1); }
        c.out("passwd: password for " + target + " changed" + (own ? "" : " by " + me) + "\n");
        return 0;
    });

    // ── chpasswd ────────────────────────────────────────────────────────────

    applet("chpasswd", "", "set passwords from user:password lines (administrators)", function (c) {
        getopt(c.args, "");
        requireAdmin();
        var change = need("changeUserPassword");
        if (!c.stdin || c.stdin.unattached) fail("reads user:password lines from standard input", 1);
        var status = 0, line, n = 0;
        while ((line = c.stdin.isTerminal ? c.stdin.readLine({prompt: ""}) : c.stdin.readLine()) !== null && line !== undefined) {
            n++;
            line = String(line).replace(/\r$/, "");
            if (line === "") continue;
            var colon = line.indexOf(":");
            if (colon <= 0) { c.warn("line " + n + ": missing ':'"); status = 1; continue; }
            var name = line.substring(0, colon), pw = line.substring(colon + 1);
            if (name === c.sh.user) { c.warn("line " + n + ": use passwd for your own password"); status = 1; continue; }
            try { change(name, pw); } catch (e) { c.warn("line " + n + ": " + message(e)); status = 1; }
        }
        return status;
    });

    // ── adduser / deluser ───────────────────────────────────────────────────

    applet("adduser", "[-G GROUP] USER", "create an account (administrators)", function (c) {
        var o = getopt(c.args, "DHSG:g:h:s:u:k:");
        if (o.args.length !== 1) fail(o.args.length ? "too many arguments" : "missing user name", 2);
        if (o.f.D) fail("every account needs a password: leave out -D", 2);
        requireAdmin();
        var name = o.args[0], create = need("createUser");
        if (userExists(name)) fail("user '" + name + "' already exists", 1);
        if (c.stdin && c.stdin.isTerminal) c.out("Changing password for " + name + "\n");
        var pw = askNewPassword(c);
        if (pw === null) fail("no password given, " + name + " was not created", 1);
        var group = o.v.G || o.v.g;
        try {
            if (group) create(name, pw, group);
            else create(name, pw);
        } catch (e) { fail(message(e), 1); }
        return 0;
    });

    applet("deluser", "USER", "remove an account (administrators)", function (c) {
        var o = getopt(c.args, "");
        if (o.args.length !== 1) fail(o.args.length ? "too many arguments" : "missing user name", 2);
        requireAdmin();
        var name = o.args[0];
        if (name === c.sh.user) fail("you cannot remove your own account", 1);
        if (!userExists(name)) fail("unknown user " + name, 1);
        try { need("removeUser")(name); } catch (e) { fail(message(e), 1); }
        return 0;
    });

})(TermShell);
