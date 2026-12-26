/*
    Agents: requests of the settings tools

    The agent names an action of backend/lib/settings.js; what it takes is
    asked for here, with the session of the user, so the server decides what
    this user may do. New passwords stay on this side of the connection.

    settingRequest(request, showSecret)   a promise of {text} or {error}
*/

function settingRequest(o, showSecret) {
    if (o.local) return Promise.resolve(localSetting(o));
    if (!/^system\/[A-Za-z0-9_\/]+$/.test(o.path || "")) return Promise.resolve({error: "not a settings address"});
    var url = "../" + o.path, form = Object.assign({}, o.form || {}), password = "", options = {method: o.method === "POST" ? "POST" : "GET", credentials: "same-origin"};
    if (o.query && Object.keys(o.query).length) url += "?" + new URLSearchParams(o.query).toString();
    if (o.newPassword) form[o.newPassword] = password = newPassword();
    if (options.method === "POST") options.body = new URLSearchParams(form);
    return fetch(url, options).then(function (r) {
        return r.text().then(function (text) {
            if (r.redirected && /login/.test(r.url)) return {error: "the user is signed out"};
            if (r.status === 404) return {error: "this server does not have that feature, it is not installed or switched off (for example Docker or UPnP)"};
            if (r.status >= 400) return {error: "the server answered " + r.status + (text && text.length < 200 ? ": " + text : "")};
            if (o.tail) return {text: lastLines(text, o.tail, o.search)};
            var refused = /^\s*\{\s*"error"/.test(text) || /^Error\. /.test(text);
            if (/^Error\. /.test(text)) return {error: text};
            if (!refused && password) showSecret(password);
            if (!refused && o.secret) {
                try { text = JSON.parse(text); } catch (e) { /* plain text */ }
                showSecret(String(text));
                return {text: "\"shown to the user\""};
            }
            if (!refused && o.applied) applySetting(o.applied, o.value);
            return text.length > 1000000 ? {error: "the answer is too long"} : {text: text};
        });
    }).catch(function (e) { return {error: e.message}; });
}

function localSetting(o) {
    if (o.local !== "language") return {error: "unknown setting"};
    if (o.value === undefined) return {text: localStorage.getItem("global_language") || "default"};
    localStorage.setItem("global_language", o.value);
    return {text: ""};
}

// Without the letters and digits that are easy to mix up
function newPassword() {
    var letters = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789", out = "", box = new Uint8Array(1);
    while (out.length < 16) {
        crypto.getRandomValues(box);
        if (box[0] < letters.length * 4) out += letters.charAt(box[0] % letters.length);
    }
    return out;
}

function lastLines(text, count, search) {
    var lines = text.replace(/\r/g, "").split("\n").filter(function (l) { return l; });
    if (search) {
        search = search.toLowerCase();
        lines = lines.filter(function (l) { return l.toLowerCase().indexOf(search) >= 0; });
    }
    return lines.slice(-count).join("\n");
}

// The desktop draws these only when told to
function applySetting(what, value) {
    try {
        var desk = ao_module_virtualDesktop ? parent : null;
        if (what === "theme") {
            if (desk && desk.initTheme) desk.initTheme(value);
            else if (window.desktopThemeChanged) window.desktopThemeChanged(value === "darkTheme" ? "dark" : "light");
        } else if (desk && what === "wallpaper") {
            desk.changeDesktopTheme(value);
        } else if (desk && what === "color") {
            if (value) desk.setThemeColor(value); else desk.resetThemeColor();
        }
    } catch (e) { /* it shows after a reload */ }
}
