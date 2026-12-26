/*
    Device Manager - the four views

    Each view turns the list of devices into nodes:

        {key, name, icon, note, device, children, dim, warn, open, card}

    device is what the panel on the right shows for it, note is the grey text
    at the end of the row, warn marks a problem, open is whether it starts
    out opened, and card is a disk to be drawn with its volumes.
*/

DM.views = {};

(function () {
    var V = DM.views;

    // Index makes looking around in the tree of devices cheap
    DM.Index = function (devices) {
        var self = this;
        this.byID = new Map();
        this.kids = new Map();
        //Every device once, whatever the server sends: a loop would never end
        devices = devices.filter(function (d) {
            var known = self.byID.has(d.id) || d.parent === d.id;
            if (!known) {
                self.byID.set(d.id, d);
            }
            return !known;
        });
        this.devices = devices;
        devices.forEach(function (d) {
            if (!d.parent) {
                self.root = d;
                return;
            }
            var parent = self.byID.has(d.parent) ? d.parent : "computer";
            if (!self.kids.has(parent)) {
                self.kids.set(parent, []);
            }
            self.kids.get(parent).push(d);
        });
        this.kids.forEach(function (list) { list.sort(byName); });
    };

    DM.Index.prototype.children = function (device) {
        return this.kids.get(device.id) || [];
    };

    // path lists the devices from the computer down to a device
    DM.Index.prototype.path = function (device) {
        var out = [];
        for (var d = device; d && out.length < 64; d = this.byID.get(d.parent)) {
            out.unshift(d);
        }
        return out;
    };

    // above finds the nearest device over this one that passes a test
    DM.Index.prototype.above = function (device, test) {
        for (var d = this.byID.get(device.parent), n = 0; d && n < 64; d = this.byID.get(d.parent), n++) {
            if (test(d)) {
                return d;
            }
        }
        return null;
    };

    // below lists every device under this one that passes a test
    DM.Index.prototype.below = function (device, test) {
        var self = this, out = [];
        (function walk(d) {
            self.children(d).forEach(function (c) {
                if (test(c)) {
                    out.push(c);
                }
                walk(c);
            });
        })(device);
        return out;
    };

    function byName(a, b) {
        return DM.collator.compare(DM.deviceName(a), DM.deviceName(b)) || (a.id < b.id ? -1 : 1);
    }

    // noteOf is the short text behind the name of a device
    function noteOf(d) {
        if (d.disk) {
            return [DM.diskTitle(d.disk), DM.bytes(d.disk.size)].join("  ");
        }
        if (d.usb && d.usb.mbps && !d.usb.rootHub) {
            return DM.mbps(d.usb.mbps);
        }
        if (d.class === "memory") {
            var size = (d.details || []).find(function (x) { return x.key === "capacity"; });
            return size ? DM.bytes(size.value) : "";
        }
        return "";
    }

    function node(d, children) {
        return {
            key: "d:" + d.id, name: DM.deviceName(d), icon: d.class, note: noteOf(d), device: d, children: children || [],
            dim: d.hidden || d.status === "disabled", warn: DM.hasProblem(d)
        };
    }

    function rootNode(index, children) {
        var root = index.root;
        return [{ key: "d:" + root.id, name: DM.deviceName(root), icon: "computer", note: "", device: root, children: children, open: true }];
    }

    // type lists devices by their class, as the Windows Device Manager does
    V.type = function (index, options) {
        var classes = new Map();
        index.devices.forEach(function (d) {
            if (d === index.root || (d.hidden && !options.hidden)) {
                return;
            }
            var name = DM.className(d);
            if (!classes.has(name)) {
                classes.set(name, { key: "c:" + d.class + ":" + name, name: name, icon: d.class, note: "", children: [] });
            }
            classes.get(name).children.push(node(d));
        });
        var list = Array.from(classes.values());
        list.sort(function (a, b) { return DM.collator.compare(a.name, b.name); });
        list.forEach(function (c) {
            c.children.sort(function (a, b) { return byName(a.device, b.device); });
            //A long list would push the other classes away, so it only gets a mark
            c.warn = c.children.some(function (n) { return n.warn; });
            c.open = c.warn && c.children.length <= 12;
            c.note = String(c.children.length);
        });
        return rootNode(index, list);
    };

    // connection shows which device hangs on which. A hidden device stays
    // when something visible is connected through it.
    V.connection = function (index, options) {
        function walk(d, depth) {
            var out = [];
            index.children(d).forEach(function (c) {
                var below = walk(c, depth + 1);
                if (c.hidden && !options.hidden && !below.length) {
                    return;
                }
                var n = node(c, below);
                n.open = depth < 2 || below.some(function (b) { return b.warn || b.open === true && depth > 2; });
                out.push(n);
            });
            return out;
        }
        return rootNode(index, walk(index.root, 0));
    };

    /*
        Storage: controllers, the disks on them, and their volumes
    */

    function linkNote(d) {
        return [d.bus, d.pci ? DM.pciLink(d.pci.gen, d.pci.lanes) : "", d.usb && d.usb.mbps ? DM.mbps(d.usb.mbps) : ""].filter(Boolean)
            .filter(function (x, i, all) { return !(x === "PCI" && all[1] && all[1].indexOf("PCIe") === 0); }).join("  ");
    }

    function diskNode(d) {
        var n = node(d);
        n.key = "disk:" + d.id;
        n.card = d.disk || { name: "", bus: d.bus, size: 0 }; //an optical drive
        n.icon = d.class === "optical" ? "optical" : d.class === "raid" ? "raid" : "disk";
        n.note = "";
        return n;
    }

    V.storage = function (index, options) {
        var isController = function (d) { return d.class === "storage" || d.class === "raid"; };
        var groups = new Map(), arrays = [], idle = [];
        var group = function (owner) {
            if (!groups.has(owner.id)) {
                var n = node(owner, []);
                n.key = "s:" + owner.id;
                n.note = linkNote(owner);
                n.open = true;
                n.dim = false;
                groups.set(owner.id, n);
            }
            return groups.get(owner.id);
        };
        index.devices.forEach(function (d) {
            if (d.class === "raid" && d.disk) {
                arrays.push(diskNode(d));
            } else if (d.class === "disk" || d.class === "optical") {
                //The bridge in a USB case is what the disk is plugged in with
                var owner = index.above(d, function (x) { return isController(x) || (x.usb && !x.usb.hub); }) || index.byID.get(d.parent) || index.root;
                var usb = owner.usb ? null : index.above(owner, function (x) { return x.usb && !x.usb.hub; });
                group(usb || owner).children.push(diskNode(d));
            }
        });
        index.devices.forEach(function (d) {
            if (d.class === "storage" && !groups.has(d.id) && (!d.hidden || options.hidden)) {
                var n = node(d);
                n.key = "s:" + d.id;
                n.note = DM.T("storage/no_disks", "No disks");
                n.dim = true;
                idle.push(n);
            }
        });
        var list = Array.from(groups.values());
        list.forEach(function (n) {
            n.children.sort(function (a, b) { return DM.collator.compare(a.card.name || "~", b.card.name || "~"); });
        });
        var first = function (n) { return n.children[0].card.name || "~"; };
        list.sort(function (a, b) { return DM.collator.compare(first(a), first(b)); });
        if (arrays.length) {
            arrays.sort(function (a, b) { return DM.collator.compare(a.name, b.name); });
            list.unshift({ key: "s:arrays", name: DM.T("class/raid", "Disk arrays"), icon: "raid", note: "", children: arrays, open: true });
        }
        idle.sort(function (a, b) { return DM.collator.compare(a.name, b.name); });
        return list.concat(idle);
    };

    /*
        USB: controllers, hubs with their ports, and what is plugged in
    */

    V.usb = function (index, options) {
        function functions(d) {
            //What a plugged in device does: a mouse with extra keys is a
            //mouse and a keyboard to the system
            return index.children(d).filter(function (c) { return !c.hidden || options.hidden; }).map(function (c) {
                var n = c.usb ? usbNode(c) : node(c, functions(c));
                n.open = c.usb ? n.open : false;
                return n;
            });
        }
        function usbNode(d) {
            var n = node(d, d.usb.hub ? ports(d) : functions(d));
            n.open = !!d.usb.hub;
            if (d.usb.product && d.usb.product !== n.name) {
                n.name = d.usb.product;
                n.sub = DM.deviceName(d);
            }
            if (d.usb.port) {
                n.port = d.usb.port;
            }
            if (d.usb.hub && !d.usb.mbps) {
                n.note = "";
            }
            return n;
        }
        function ports(hub) {
            var kids = index.children(hub).filter(function (c) { return c.usb; }).map(usbNode);
            kids.sort(function (a, b) { return (a.port || 0) - (b.port || 0); });
            var free = (hub.usb.ports || []).filter(function (p) {
                return !p.device && !kids.some(function (k) { return k.port === p.number; });
            });
            if (free.length) {
                kids.push({
                    key: "free:" + hub.id, icon: "empty", device: hub, children: [], dim: true, note: portList(free),
                    name: free.length === 1 ? DM.T("usb/free_one", "1 free port") : DM.T("usb/free", "{n} free ports", { n: free.length })
                });
            }
            return kids;
        }
        var top = index.devices.filter(function (d) {
            return d.usb && !index.above(d, function (x) { return !!x.usb; });
        });
        var controllers = new Map(), out = [];
        top.forEach(function (d) {
            var parent = index.byID.get(d.parent);
            if (parent && parent.class === "usb" && !parent.usb) {
                if (!controllers.has(parent.id)) {
                    var n = node(parent);
                    n.note = parent.pci ? DM.pciLink(parent.pci.gen, parent.pci.lanes) : "";
                    n.open = true;
                    controllers.set(parent.id, n);
                    out.push(n);
                }
                controllers.get(parent.id).children.push(usbNode(d));
            } else {
                out.push(usbNode(d));
            }
        });
        return out.sort(function (a, b) { return DM.collator.compare(a.name, b.name) || (a.key < b.key ? -1 : 1); });
    };

    // portList writes 1, 2, 3, 7 as "1-3, 7"
    function portList(list) {
        var numbers = list.map(function (p) { return p.number; }).sort(function (a, b) { return a - b; }), out = [];
        for (var i = 0; i < numbers.length; i++) {
            var from = numbers[i];
            while (numbers[i + 1] === numbers[i] + 1) {
                i++;
            }
            out.push(numbers[i] > from ? from + "–" + numbers[i] : String(from));
        }
        return out.join(", ");
    }
    DM.portList = portList;

    /*
        Searching keeps what matches, and the way to it
    */

    V.search = function (nodes, test) {
        var out = [];
        nodes.forEach(function (n) {
            var children = V.search(n.children, test);
            if (children.length || test(n)) {
                var kept = Object.assign({}, n, { children: children, open: true, forced: true });
                if (!n.device && n.note) {
                    kept.note = String(children.length); //how many of a class were found
                }
                out.push(kept);
            }
        });
        return out;
    };

    V.text = function (n) {
        var d = n.device, parts = [n.name, n.sub, n.note];
        if (d) {
            parts.push(d.name, d.manufacturer, d.id, d.location, (d.hardwareIDs || []).join(" "), d.driver ? d.driver.name : "");
            (d.disk ? d.disk.volumes : []).forEach(function (v) { parts.push(v.name, v.label, v.mount); });
            parts.push(d.disk ? d.disk.serial : "", d.usb ? d.usb.vendorID + ":" + d.usb.productID : "");
            (d.details || []).forEach(function (x) { parts.push(x.value); });
        }
        return parts.filter(Boolean).join("\n").toLowerCase();
    };
})();
