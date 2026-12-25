/*
    Device Manager - shared helpers

    Translations, the backend call, formats and names. Everything hangs off
    the DM object.
*/

var DM = window.DM || {};
window.DM = DM;

// T returns a string of locale/devicemgr.json, English fallback, with {name}
// placeholders
DM.T = function (key, fallback, vars) {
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

// get resolves with the answer; an {error} answer rejects with its text
DM.get = function (path) {
    return new Promise(function (resolve, reject) {
        $.ajax({ url: "../system/devicemgr/" + path, method: "GET", dataType: "json", timeout: 30000 })
            .done(function (data) {
                if (data && data.error !== undefined) {
                    reject(new Error(data.error));
                } else {
                    resolve(data);
                }
            })
            .fail(function () {
                reject(new Error(DM.T("error/offline", "The server cannot be reached")));
            });
    });
};

DM.load = function (key, fallback) {
    try {
        var v = JSON.parse(localStorage.getItem("devicemgr/" + key));
        return v === null || v === undefined ? fallback : v;
    } catch (e) {
        return fallback;
    }
};

DM.save = function (key, value) {
    try {
        localStorage.setItem("devicemgr/" + key, JSON.stringify(value));
    } catch (e) { /* private browsing: it is forgotten */ }
};

DM.collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

// make creates an element: make("div", {class: "x", text: "y"}, [children])
DM.make = function (tag, options, children) {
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

/*
    Formats
*/

function scaled(value, step, units) {
    var i = 0;
    while (value >= step * 0.9995 && i < units.length - 1) {
        value /= step;
        i++;
    }
    return (i === 0 || value >= 99.95 ? Math.round(value) : Math.round(value * 10) / 10) + " " + units[i];
}

DM.bytes = function (n) {
    return scaled(Number(n), 1024, ["B", "KB", "MB", "GB", "TB", "PB"]);
};

DM.mbps = function (n) {
    return n >= 1000 ? Math.round(n / 100) / 10 + " Gbps" : n + " Mbps";
};

// usbSpeed adds what people call the speed
DM.usbSpeed = function (n) {
    var name = n >= 5000 ? "SuperSpeed" : n >= 480 ? "High Speed" : n >= 12 ? "Full Speed" : "Low Speed";
    return DM.mbps(n) + " (" + name + ")";
};

DM.pciLink = function (gen, lanes) {
    return gen && lanes ? "PCIe " + gen + ".0 x" + lanes : "";
};

/*
    Names
*/

DM.className = function (device) {
    if (device.className) {
        return device.className;
    }
    switch (device.class) {
        case "computer": return DM.T("class/computer", "Computer");
        case "processor": return DM.T("class/processor", "Processors");
        case "memory": return DM.T("class/memory", "Memory modules");
        case "storage": return DM.T("class/storage", "Storage controllers");
        case "disk": return DM.T("class/disk", "Disk drives");
        case "raid": return DM.T("class/raid", "Disk arrays");
        case "optical": return DM.T("class/optical", "DVD and CD drives");
        case "volume": return DM.T("class/volume", "Volumes");
        case "display": return DM.T("class/display", "Display adapters");
        case "monitor": return DM.T("class/monitor", "Monitors");
        case "network": return DM.T("class/network", "Network adapters");
        case "audio": return DM.T("class/audio", "Sound devices");
        case "usb": return DM.T("class/usb", "USB controllers and hubs");
        case "keyboard": return DM.T("class/keyboard", "Keyboards");
        case "mouse": return DM.T("class/mouse", "Mice and other pointing devices");
        case "hid": return DM.T("class/hid", "Input devices");
        case "camera": return DM.T("class/camera", "Cameras");
        case "bluetooth": return DM.T("class/bluetooth", "Bluetooth");
        case "printer": return DM.T("class/printer", "Printers");
        case "port": return DM.T("class/port", "Ports (COM and LPT)");
        case "portable": return DM.T("class/portable", "Portable devices");
        case "battery": return DM.T("class/battery", "Batteries");
        case "sensor": return DM.T("class/sensor", "Sensors");
        case "security": return DM.T("class/security", "Security devices");
        case "firmware": return DM.T("class/firmware", "Firmware");
        case "system": return DM.T("class/system", "System devices");
        case "software": return DM.T("class/software", "Software devices");
    }
    return DM.T("class/other", "Other devices");
};

DM.deviceName = function (device) {
    if (device.name && device.name !== device.id) {
        return device.name;
    }
    if (device.usb && device.usb.product) {
        return device.usb.product;
    }
    return DM.T("device/unknown", "Unknown device");
};

DM.diskKind = function (disk) {
    switch (disk.kind) {
        case "ssd": return "SSD";
        case "hdd": return "HDD";
        case "card": return DM.T("disk/card", "Memory card");
    }
    return "";
};

// diskPort tells where a disk is plugged in, e.g. "SATA port 1"
DM.diskPort = function (disk) {
    return disk.port && disk.bus !== "RAID" ? DM.T("disk/port", "{bus} port {port}", { bus: disk.bus, port: disk.port }) : disk.bus;
};

// diskTitle is what the system calls a disk: "Disk 0" on Windows, "sda" on Linux,
// "disk0" on macOS
DM.diskTitle = function (disk) {
    return /^\d+$/.test(disk.name) ? DM.T("disk/number", "Disk {n}", { n: disk.name }) : disk.name;
};

DM.statusText = function (device) {
    switch (device.status) {
        case "ok": return DM.T("status/ok", "This device is working properly");
        case "disabled": return DM.T("status/disabled", "This device is disabled");
        case "nodriver": return DM.T("status/nodriver", "No driver is installed for this device");
    }
    var text = DM.T("status/problem", "This device has a problem");
    switch (device.problem) {
        case 10: text = DM.T("problem/10", "This device cannot start"); break;
        case 12: text = DM.T("problem/12", "This device cannot find enough free resources"); break;
        case 14: text = DM.T("problem/14", "This device needs a restart of the host to work"); break;
        case 31: text = DM.T("problem/31", "The drivers of this device cannot be loaded"); break;
        case 37: text = DM.T("problem/37", "The driver of this device could not be initialized"); break;
        case 39: text = DM.T("problem/39", "The driver of this device is missing or damaged"); break;
        case 43: text = DM.T("problem/43", "This device was stopped because it reported problems"); break;
        case 45: text = DM.T("problem/45", "This device is not connected at the moment"); break;
        case 52: text = DM.T("problem/52", "The signature of the driver cannot be verified"); break;
    }
    return device.problem ? text + " (" + DM.T("problem/code", "Code {n}", { n: device.problem }) + ")" : text;
};

DM.hasProblem = function (device) {
    return device.status !== "ok";
};
