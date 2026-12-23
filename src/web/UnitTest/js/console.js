/*
    Unit Tester - WebSocket console

    Talks to special/websocket.js by hand.
*/

UT.console = (function () {
    var T = UT.T, el = UT.el;
    var socket = null;
    var page, link, connect, log, input, send;

    function state(open) {
        link.className = "link" + (open ? " open" : "");
        link.textContent = open ? T("console/connected", "Connected") : T("console/closed", "Not connected");
        connect.textContent = open ? T("console/disconnect", "Disconnect") : T("console/connect", "Connect");
        connect.classList.toggle("primary", !open);
        input.disabled = send.disabled = !open;
        if (open) {
            input.focus();
        }
    }

    function write(kind, text) {
        var atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
        var icons = { sent: "up", received: "down", error: "cross" };
        log.appendChild(el("div", kind, el("time", "", new Date().toTimeString().slice(0, 8)),
            icons[kind] ? UT.icon(icons[kind]) : el("i"), el("span", "", text)));
        while (log.childNodes.length > 500) {
            log.removeChild(log.firstChild);
        }
        if (atEnd) {
            log.scrollTop = log.scrollHeight;
        }
    }

    function open() {
        socket = UT.runner.socket("UnitTest/special/websocket.js", true);
        socket.onopen = function () {
            state(true);
            write("note", T("console/opened", "Connection opened"));
        };
        socket.onmessage = function (e) { write("received", e.data); };
        socket.onerror = function () { write("error", T("console/error", "Connection error")); };
        socket.onclose = function (e) {
            socket = null;
            state(false);
            write("note", T("console/ended", "Connection closed (code {code})", { code: e.code }));
        };
    }

    function submit(e) {
        e.preventDefault();
        var text = input.value.trim();
        if (text && socket && socket.readyState === WebSocket.OPEN) {
            socket.send(text);
            write("sent", text);
            input.value = "";
        }
    }

    // commands turns "echo text" and the like in a sentence into code
    function commands(sentence) {
        var p = el("p", "intro");
        sentence.split("`").forEach(function (part, i) {
            p.appendChild(i % 2 ? el("code", "", part) : document.createTextNode(part));
        });
        return p;
    }

    return {
        show: function () {
            page = document.getElementById("consolePage");
            if (page.firstChild) {
                return;
            }
            link = el("span", "link");
            connect = UT.button("btn", "", null, function () {
                if (socket) {
                    socket.close();
                } else {
                    open();
                }
            });
            log = el("div", "messages");
            input = el("input");
            input.placeholder = T("console/placeholder", "Message");
            input.setAttribute("aria-label", input.placeholder);
            input.autocomplete = "off";
            send = el("button", "btn", T("console/send", "Send"));
            var form = el("form", "send", input, send);
            form.onsubmit = submit;
            page.appendChild(el("header", "bar", connect, UT.button("btn", T("action/clear", "Clear"), null, function () {
                log.textContent = "";
            }), el("span", "grow"), link));
            page.appendChild(commands(T("console/intro", "The script on the server knows `echo` and a text, `mode1`, `mode2` and `mode3` for its three ways of reading, and `stop`.")));
            page.appendChild(log);
            page.appendChild(form);
            state(false);
        }
    };
})();
