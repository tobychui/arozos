/*
    Agents: talking to the server

    api(action, data)      one call of backend/api.agi, a promise
    AgentLink              the WebSocket of a conversation
    runAgi(script, args)   runs a script in a VM of its own (backend/run.agi)
*/

var API_URL = "../system/ajgi/interface?script=Agents/backend/";

function postJSON(script, data) {
    return fetch(API_URL + script, {
        method: "POST", credentials: "same-origin",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify(data)
    }).then(function (r) {
        if (r.status === 401 || r.redirected && /login/.test(r.url)) throw new Error(T("You are signed out. Reload the page to sign in again."));
        return r.text();
    }).then(function (text) {
        try { return JSON.parse(text); }
        catch (e) { throw new Error(text ? T("The server answered: %1", text.substring(0, 200)) : T("The server did not answer")); }
    });
}

function api(action, data) {
    return postJSON("api.agi", Object.assign({}, data || {}, {action: action})).then(function (r) {
        if (!r.ok) throw new Error(r.error || T("Something went wrong"));
        return r;
    });
}

// {promise, stop()}. The server lists running scripts with their start time;
// the one to stop is found there, since its answer only comes at its end.
// onProgress(percent) hears about the conversions ffmpeg makes for a script.
function runAgi(script, args, onProgress) {
    var began = Date.now() / 1000, done = false, timer = 0;
    var id = Date.now().toString(36) + Math.random().toString(36).substring(2, 10) + "x0";
    function look() {
        api("progress", {id: id}).then(function (r) {
            if (done) return;
            if (r.percent !== null) onProgress(r.percent);
            timer = setTimeout(look, 3000);
        }).catch(function () { /* it goes on without */ });
    }
    if (onProgress) timer = setTimeout(look, 2500);
    var promise = postJSON("run.agi", {script: script, args: args || {}, id: id}).then(function (r) {
        done = true;
        clearTimeout(timer);
        return r;
    }, function (e) {
        done = true;
        clearTimeout(timer);
        return {error: true, errorMsg: e.message, output: "", logs: [], files: []};
    });
    return {
        promise: promise,
        stop: function () {
            if (done) return;
            // ffmpeg is a program of its own that would go on without the script
            if (onProgress) api("stop-conversion", {id: id}).catch(function () { /* none is running */ });
            fetch("../system/ajgi/runtime/list", {credentials: "same-origin"}).then(function (r) { return r.json(); }).then(function (list) {
                var mine = (list || []).filter(function (v) { return /Agents\/backend\/run\.agi$/.test(v.scriptFile); });
                mine.sort(function (a, b) { return Math.abs(a.startTime - began) - Math.abs(b.startTime - began); });
                if (!mine.length || done) return;
                return fetch("../system/ajgi/runtime/stop", {
                    method: "POST", credentials: "same-origin",
                    headers: {"Content-Type": "application/x-www-form-urlencoded"},
                    body: "execid=" + encodeURIComponent(mine[0].execID)
                });
            }).catch(function () { /* it ends on its own */ });
        }
    };
}

/*
    link = new AgentLink(start, onMessage, onClose)
    start is a function giving the first message (see backend/agent.agi).
    send() connects when needed and keeps messages until the server is ready.
*/
function AgentLink(start, onMessage, onClose) {
    this.start = start;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.ws = null;
    this.ready = false;
    this.waiting = [];
    var self = this;
    this.timer = setInterval(function () { if (self.ready && self.keep && self.keep()) self.ws.send("{\"type\":\"ping\"}"); }, 50000);
}

AgentLink.prototype.send = function (msg) {
    if (this.ready) { this.ws.send(JSON.stringify(msg)); return; }
    this.waiting.push(msg);
    this.connect();
};

AgentLink.prototype.connect = function () {
    if (this.ws || this.connecting) return;
    var self = this;
    this.connecting = true;
    api("ticket").then(function (r) {
        var base = new URL(API_URL + "agent.agi", location.href);
        base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
        var ws = new WebSocket(base.href);
        self.ws = ws;
        self.connecting = false;
        ws.onopen = function () { ws.send(JSON.stringify(Object.assign(self.start(), {type: "start", ticket: r.ticket}))); };
        ws.onmessage = function (e) {
            var msg;
            try { msg = JSON.parse(e.data); } catch (err) { return; }
            if (msg.type === "pong") return;
            if (msg.type === "ready") {
                self.ready = true;
                self.onMessage(msg);
                self.waiting.splice(0).forEach(function (m) { ws.send(JSON.stringify(m)); });
                return;
            }
            self.onMessage(msg);
        };
        ws.onclose = function () { self.lost(T("The connection to the server was lost")); };
    }).catch(function (e) {
        self.connecting = false;
        self.lost(e.message);
    });
};

AgentLink.prototype.lost = function (reason) {
    this.ws = null;
    this.ready = false;
    this.waiting = [];
    this.onClose(reason);
};

AgentLink.prototype.close = function () {
    clearInterval(this.timer);
    this.onClose = function () { };
    if (this.ws) this.ws.close();
};
