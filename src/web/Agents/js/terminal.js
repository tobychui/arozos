/*
    Agents: the terminal panel

    Shows the shell of the open conversation: what the agent runs, and a line
    to type in. Both use the same shell, so a "cd" of one counts for the other.
*/

var TerminalPanel = (function () {
    var conv = null, node, out, input, prompt, form, note, history = [], at = 0, typed = "";

    function build(onClose) {
        out = el("pre.term-out", {"aria-live": "off"});
        prompt = el("span.prompt");
        input = el("input", {type: "text", spellcheck: "false", autocomplete: "off", autocapitalize: "off", "aria-label": T("Command")});
        form = el("form.term-in", {onsubmit: function (e) { e.preventDefault(); enter(); }}, [prompt, input]);
        note = el("div.term-note");
        node = el("section.terminal", {hidden: true, "aria-label": T("Terminal")}, [
            el("header", null, [icon("terminal"), el("strong", null, T("Terminal")), el("span.grow"),
                el("button.quiet", {type: "button", title: T("Clear"), "aria-label": T("Clear the terminal"), onclick: wipe}, icon("trash")),
                el("button.quiet", {type: "button", title: T("Close"), "aria-label": T("Close the terminal"), onclick: onClose}, icon("cross"))]),
            el("div.term-body", {onclick: function () { if (!String(getSelection())) input.focus(); }}, [out, form, note])
        ]);
        input.addEventListener("keydown", key);
        return node;
    }

    function wipe() {
        if (conv) conv.lines = [];
        clear(out);
        input.focus();
    }

    function enter() {
        if (!conv || busy()) return;
        var line = input.value;
        input.value = "";
        typed = "";
        if (line.trim() && history[history.length - 1] !== line) history.push(line);
        at = history.length;
        if (line.trim() === "clear") { wipe(); return; }
        conv.shell(line);
    }

    function key(e) {
        if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            if (at === history.length) typed = input.value;
            at = Math.max(0, Math.min(history.length, at + (e.key === "ArrowUp" ? -1 : 1)));
            input.value = at === history.length ? typed : history[at];
            e.preventDefault();
        } else if (e.key === "Tab" && !e.shiftKey && input.value) {
            e.preventDefault();
            if (conv && !busy()) conv.link.send({type: "complete", line: input.value.substring(0, input.selectionStart)});
        } else if (e.key === "c" && e.ctrlKey && !String(getSelection())) {
            e.preventDefault();
            stop();
        } else if (e.key === "l" && e.ctrlKey) {
            e.preventDefault();
            wipe();
        }
    }

    function stop() {
        if (conv && conv.shellBusy) conv.link.send({type: "stop"});
        else input.value = "";
    }

    function busy() { return !conv || conv.running || conv.shellBusy; }

    function state() {
        var none = conv && conv.hasTerminal === false;
        prompt.textContent = conv ? conv.prompt + " $" : "$";
        form.hidden = none || busy();
        note.textContent = none ? T("Your account has no access to the terminal.") :
            conv && conv.shellBusy ? T("Running. Ctrl+C or this button stops it.") : conv && conv.running ? T("The agent is working. You can type here when it is done.") : "";
        if (conv && conv.shellBusy) note.appendChild(el("button.button", {type: "button", onclick: stop}, T("Stop")));
    }

    function bottom() { var b = out.parentNode; b.scrollTop = b.scrollHeight; }

    return {
        build: build,
        show: function (c) {
            conv = c;
            clear(out);
            if (c) appendChunks(out, c.lines, 200000);
            state();
            bottom();
        },
        // new output, or something about the conversation changed
        update: function (c, chunks) {
            if (c !== conv) return;
            var had = document.activeElement === input || document.activeElement === document.body;
            if (chunks) appendChunks(out, chunks, 200000);
            state();
            bottom();
            if (had && !node.hidden && !form.hidden) input.focus({preventScroll: true});
        },
        completed: function (c, m) {
            if (c !== conv || !m.candidates.length) return;
            var before = input.value.substring(0, input.selectionStart), after = input.value.substring(input.selectionStart);
            var common = m.candidates.reduce(function (a, b) {
                var i = 0;
                while (i < a.length && a.charAt(i) === b.charAt(i)) i++;
                return a.substring(0, i);
            });
            if (common.length > m.partial.length) {
                before = before.substring(0, before.length - m.partial.length) + common;
                if (m.candidates.length === 1 && !/\/$/.test(common)) before += " ";
                input.value = before + after;
                input.setSelectionRange(before.length, before.length);
            } else if (m.candidates.length > 1) {
                c.print([{s: "out", t: m.candidates.slice(0, 200).join("  ") + "\n"}]);
            }
        },
        focus: function () { input.focus(); }
    };
})();
