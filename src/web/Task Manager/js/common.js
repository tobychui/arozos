/*
    Task Manager - shared helpers

    Translations, the backend calls and the formats of numbers. Everything
    hangs off the TM object.
*/

var TM = window.TM || {};
window.TM = TM;

// T returns a string of locale/taskmgr.json, English fallback, with {name}
// placeholders
TM.T = function (key, fallback, vars) {
    var s = fallback;
    if (typeof applocale !== "undefined" && applocale && applocale.localData) {
        try {
            s = applocale.getString(key, fallback);
        } catch (e) {
            s = fallback;
        }
    }
    Object.keys(vars || {}).forEach(function (k) {
        s = s.split("{" + k + "}").join(vars[k]);
    });
    return s;
};

/*
    Backend
*/

// get resolves with the answer; an {error} answer rejects with its text
TM.get = function (path, params) {
    return new Promise(function (resolve, reject) {
        $.ajax({ url: "../system/taskmgr/" + path, method: "GET", data: params || {}, dataType: "json", timeout: 15000 })
            .done(function (data) {
                if (data && data.error !== undefined) {
                    reject(new Error(data.error));
                } else {
                    resolve(data);
                }
            })
            .fail(function () {
                reject(new Error(TM.T("error/offline", "The server cannot be reached")));
            });
    });
};

// stop ends scripts by their IDs, with a fresh CSRF token as the server asks
TM.stop = function (ids) {
    return new Promise(function (resolve, reject) {
        var failed = function () {
            reject(new Error(TM.T("error/offline", "The server cannot be reached")));
        };
        $.ajax({ url: "../system/csrf/new", method: "GET", cache: false }).fail(failed).done(function (token) {
            $.ajax({
                url: "../system/taskmgr/stop", method: "POST", dataType: "json",
                data: { execids: JSON.stringify(ids), csrft: String(token).replace(/"/g, "").trim() }
            }).fail(failed).done(function (data) {
                if (data && data.error !== undefined) {
                    reject(new Error(data.error));
                } else {
                    resolve(data);
                }
            });
        });
    });
};

/*
    Settings kept in this browser
*/

TM.load = function (key, fallback) {
    try {
        var v = JSON.parse(localStorage.getItem("taskmgr/" + key));
        return v === null || v === undefined ? fallback : v;
    } catch (e) {
        return fallback;
    }
};

TM.save = function (key, value) {
    try {
        localStorage.setItem("taskmgr/" + key, JSON.stringify(value));
    } catch (e) { /* private browsing: it is forgotten */ }
};

/*
    Formats
*/

TM.lang = function () {
    return (typeof applocale !== "undefined" && applocale && applocale.lang) || navigator.language || "en-US";
};

TM.number = function (n, digits) {
    try {
        return n.toLocaleString(TM.lang(), { minimumFractionDigits: digits || 0, maximumFractionDigits: digits || 0 });
    } catch (e) {
        return n.toFixed(digits || 0);
    }
};

// scaled splits a value into a number with three digits and its unit
function scaled(value, step, units) {
    var i = unitOf(value, step, units);
    return digits(value, step, i) + " " + units[i];
}

function unitOf(value, step, units) {
    var i = 0;
    while (value >= step * 0.9995 && i < units.length - 1) {
        value /= step;
        i++;
    }
    return i;
}

function digits(value, step, i) {
    value /= Math.pow(step, i);
    return TM.number(value, i === 0 || value >= 99.95 ? 0 : 1);
}

TM.bytes = function (n) {
    return scaled(n, 1024, ["B", "KB", "MB", "GB", "TB", "PB"]);
};

TM.byteRate = function (n) {
    return scaled(n / 1024, 1024, ["KB/s", "MB/s", "GB/s"]);
};

var BITS = ["Kbps", "Mbps", "Gbps"];

// bitRate takes bytes per second, as network counters are in bytes
TM.bitRate = function (n) {
    return scaled(n * 8 / 1000, 1000, BITS);
};

// bitRates gives two rates in the unit of the higher one, named only once
TM.bitRates = function (a, b) {
    var i = unitOf(Math.max(a, b) * 8 / 1000, 1000, BITS);
    return [digits(a * 8 / 1000, 1000, i), digits(b * 8 / 1000, 1000, i) + " " + BITS[i]];
};

TM.gb = function (n) {
    return TM.number(n / 1073741824, 1);
};

TM.percent = function (n) {
    return Math.round(n) + "%";
};

function two(n) {
    return n < 10 ? "0" + n : String(n);
}

// clock shows seconds as h:mm:ss, or d:hh:mm:ss from a day on
TM.clock = function (seconds) {
    var s = Math.max(0, Math.floor(seconds));
    var d = Math.floor(s / 86400), h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60;
    return d > 0 ? d + ":" + two(h) + ":" + two(m) + ":" + two(s % 60) : h + ":" + two(m) + ":" + two(s % 60);
};

/*
    DOM
*/

// make creates an element: make("div", {class: "x", text: "y"}, [children])
TM.make = function (tag, options, children) {
    var e = document.createElement(tag);
    Object.keys(options || {}).forEach(function (k) {
        if (k === "text") {
            e.textContent = options[k];
        } else if (k === "class") {
            e.className = options[k];
        } else {
            e.setAttribute(k, options[k]);
        }
    });
    (children || []).forEach(function (c) {
        if (c) {
            e.appendChild(c);
        }
    });
    return e;
};

TM.setText = function (e, text) {
    if (e.textContent !== text) {
        e.textContent = text;
    }
};
