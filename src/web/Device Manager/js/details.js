/*
    Device Manager - the panel on the right
*/

(function () {
    // detailText translates what the backend tells in key and value pairs
    function detailText(x) {
        switch (x.key) {
            case "model": return [DM.T("detail/model", "Model"), x.value];
            case "board": return [DM.T("detail/board", "Mainboard"), x.value];
            case "bios": return [DM.T("detail/bios", "BIOS"), x.value];
            case "firmware": return [DM.T("disk/firmware", "Firmware"), x.value];
            case "biosDate": return [DM.T("detail/biosDate", "BIOS date"), x.value.replace(/^(\d\d)\/(\d\d)\/(\d{4})$/, "$3-$1-$2")];
            case "capacity": return [DM.T("detail/capacity", "Capacity"), DM.bytes(x.value)];
            case "memoryType": return [DM.T("detail/memoryType", "Type"), x.value];
            case "ratedSpeed": return [DM.T("detail/ratedSpeed", "Rated speed"), x.value];
            case "currentSpeed": return [DM.T("detail/currentSpeed", "Speed in use"), x.value];
            case "partNumber": return [DM.T("detail/partNumber", "Part number"), x.value];
            case "serial": return [DM.T("detail/serial", "Serial number"), x.value];
            case "resolution": return [DM.T("detail/resolution", "Resolution"), x.value];
            case "screenSize": return [DM.T("detail/screenSize", "Screen size"), x.value];
            case "year": return [DM.T("detail/year", "Year made"), x.value];
            case "driverName": return [DM.T("detail/driverName", "Name in the system"), x.value];
            case "videoMemory": return [DM.T("detail/videoMemory", "Video memory"), DM.bytes(x.value)];
            case "interface": return [DM.T("detail/interface", "Interface"), x.value];
            case "mac": return [DM.T("detail/mac", "MAC address"), x.value];
            case "linkState": return [DM.T("detail/linkState", "Link"), x.value === "up" ? DM.T("link/up", "Connected") : x.value === "down" ? DM.T("link/down", "Not connected") : x.value];
            case "linkSpeed": return [DM.T("detail/linkSpeed", "Link speed"), x.value];
            case "soundCard": return [DM.T("detail/soundCard", "Sound card"), x.value];
            case "videoDevice": return [DM.T("detail/videoDevice", "Video device"), x.value];
            case "technology": return [DM.T("detail/technology", "Technology"), x.value];
            case "charge": return [DM.T("detail/charge", "Charge"), x.value];
            case "batteryHealth": return [DM.T("detail/batteryHealth", "Battery health"), x.value];
            case "cycles": return [DM.T("detail/cycles", "Charge cycles"), x.value];
            case "cores": return [DM.T("detail/cores", "Cores"), x.value];
            case "threads": return [DM.T("detail/threads", "Threads"), x.value];
            case "missingDisks": return [DM.T("detail/missingDisks", "Missing disks"), x.value];
            case "arrayState": return [DM.T("detail/arrayState", "State of the array"), x.value];
        }
        return [x.key, x.value];
    }

    function section(title, rows) {
        rows = rows.filter(function (r) { return r && r[1]; });
        if (!rows.length) {
            return null;
        }
        var list = DM.make("dl");
        rows.forEach(function (r) {
            list.appendChild(DM.make("dt", { text: r[0] }));
            list.appendChild(DM.make("dd", { text: String(r[1]), class: r[2] || "" }));
        });
        return DM.make("section", {}, [DM.make("h3", { text: title }), list]);
    }

    // memberName adds the model of the disk to its name, e.g. "sda (WD Red)"
    function memberName(name, index) {
        var d = index.devices.find(function (x) { return x.disk && x.disk.name === name; });
        return d && DM.deviceName(d) !== name ? name + " (" + DM.deviceName(d) + ")" : name;
    }

    // volumeBar shows how full a volume is
    DM.volumeBar = function (v, total) {
        var used = v.known && v.size ? (v.size - v.free) / v.size : 0;
        var name = [v.name, v.label].filter(Boolean).join("  ");
        var fill = DM.make("i");
        fill.style.width = Math.round(used * 100) + "%";
        var info = v.known ? DM.T("volume/free", "{free} free of {size}", { free: DM.bytes(v.free), size: DM.bytes(v.size) }) : DM.bytes(v.size);
        var e = DM.make("div", { class: "volume" + (used > 0.9 ? " full" : "") + (v.known ? "" : " raw"), title: [name, v.mount, v.fileSystem, info].filter(Boolean).join("\n") }, [
            DM.make("b", { text: name || DM.T("volume/partition", "Partition") }), DM.make("div", { class: "fill" }, [fill]), DM.make("span", { text: info })
        ]);
        if (total) {
            e.style.flexGrow = Math.max(v.size / total * 100, 6);
        }
        return e;
    };

    function ports(hub, index, select) {
        var box = DM.make("div", { class: "ports" });
        hub.usb.ports.slice().sort(function (a, b) { return a.number - b.number; }).forEach(function (p) {
            var d = index.byID.get(p.device) || index.children(hub).find(function (c) { return c.usb && c.usb.port === p.number; });
            var title = DM.T("usb/port", "Port {n}", { n: p.number }) + (p.superSpeed ? " (USB 3)" : "") + "\n" +
                (d ? d.usb.product || DM.deviceName(d) : DM.T("usb/empty", "Nothing plugged in"));
            var b = DM.make("button", { type: "button", title: title, class: (d ? "used" : "") + (p.superSpeed ? " fast" : "") }, [DM.make("span", { text: String(p.number) })]);
            b.disabled = !d;
            if (d) {
                b.addEventListener("click", function () { select(d); });
            }
            box.appendChild(b);
        });
        return DM.make("section", {}, [DM.make("h3", { text: DM.T("section/ports", "Ports") }), box,
            DM.make("p", { class: "hint", text: DM.T("usb/ports_hint", "Blue ports are in use. A double border marks USB 3.") })]);
    }

    // showDetails fills the panel; select(device) goes to another device
    DM.showDetails = function (box, device, index, select) {
        box.textContent = "";
        if (!device) {
            box.appendChild(DM.make("p", { class: "nothing", text: DM.T("details/none", "Select a device to see its details") }));
            return;
        }
        var d = device, add = function (e) {
            if (e) {
                box.appendChild(e);
            }
        };
        add(DM.make("header", {}, [DM.icon(d.class), DM.make("div", {}, [DM.make("h2", { text: DM.deviceName(d) }), DM.make("p", { text: DM.className(d) })])]));
        if (d !== index.root) {
            add(DM.make("div", { class: "status " + (d.status === "ok" ? "ok" : "bad"), text: DM.statusText(d) }));
        }

        //The way from the computer to the device
        var path = index.path(d);
        if (path.length > 1) {
            var way = DM.make("ol", { class: "path" });
            path.forEach(function (x) {
                var here = x === d;
                var b = DM.make("button", { type: "button", title: DM.className(x) }, [DM.icon(x.class), DM.make("span", { text: DM.deviceName(x) })]);
                if (here) {
                    b.disabled = true;
                } else {
                    b.addEventListener("click", function () { select(x); });
                }
                way.appendChild(DM.make("li", { class: here ? "here" : "" }, [b]));
            });
            add(DM.make("section", {}, [DM.make("h3", { text: DM.T("section/path", "Connected through") }), way]));
        }

        if (d.disk) {
            var k = d.disk, volumes = null;
            add(section(DM.T("section/disk", "Disk"), [
                [DM.T("disk/name", "Name"), DM.diskTitle(k)],
                [DM.T("disk/capacity", "Capacity"), k.size ? DM.bytes(k.size) + " (" + k.size.toLocaleString() + " " + DM.T("disk/bytes", "bytes") + ")" : ""],
                [DM.T("disk/kind", "Type"), DM.diskKind(k) || (k.level ? k.level.toUpperCase() : "")],
                [DM.T("disk/connected", "Connected to"), k.bus === "RAID" ? "" : DM.diskPort(k)],
                [DM.T("detail/linkSpeed", "Link speed"), k.linkSpeed],
                [DM.T("disk/removable", "Removable"), k.removable ? DM.T("yes", "Yes") : ""],
                [DM.T("disk/members", "Made of"), (k.members || []).map(function (m) { return memberName(m, index); }).join(", ")],
                [DM.T("disk/firmware", "Firmware"), k.firmware, "mono"],
                [DM.T("detail/serial", "Serial number"), k.serial, "mono"]
            ]));
            if ((k.volumes || []).length) {
                volumes = DM.make("div", { class: "volumes list" });
                k.volumes.forEach(function (v) {
                    var e = DM.volumeBar(v);
                    var more = [v.fileSystem, v.mount !== v.name ? v.mount : ""].filter(Boolean).join("  ");
                    if (more) {
                        e.appendChild(DM.make("em", { text: more }));
                    }
                    volumes.appendChild(e);
                });
                add(DM.make("section", {}, [DM.make("h3", { text: DM.T("section/volumes", "Volumes") }), volumes]));
            }
        }
        if (d.usb) {
            var u = d.usb;
            add(section("USB", [
                [DM.T("usb/product", "Product"), u.product],
                [DM.T("usb/speed", "Speed"), u.mbps ? DM.usbSpeed(u.mbps) : ""],
                [DM.T("usb/version", "USB version"), u.version],
                [DM.T("usb/plugged", "Plugged into"), u.port ? DM.T("usb/port", "Port {n}", { n: u.port }) : ""],
                [DM.T("usb/power", "Power it may draw"), u.maxPower ? u.maxPower + " mA" : ""],
                [DM.T("usb/ids", "Vendor and product ID"), u.vendorID ? u.vendorID + ":" + (u.productID || "") : "", "mono"],
                [DM.T("detail/serial", "Serial number"), u.serial, "mono"]
            ]));
            if ((u.ports || []).length) {
                add(ports(d, index, select));
            }
        }
        if (d.pci) {
            var p = d.pci, link = DM.pciLink(p.gen, p.lanes), most = DM.pciLink(p.maxGen, p.maxLanes);
            add(section("PCI", [
                [DM.T("pci/link", "Link"), link],
                [DM.T("pci/max", "Device supports up to"), most && most !== link ? most : ""],
                [DM.T("pci/address", "Address"), p.address, "mono"],
                [DM.T("pci/ids", "Vendor and device ID"), p.vendorID ? p.vendorID + ":" + p.deviceID : "", "mono"],
                [DM.T("pci/subsystem", "Subsystem"), p.subsystem, "mono"],
                [DM.T("pci/revision", "Revision"), p.revision, "mono"]
            ]));
        }
        add(section(DM.T("section/general", "General"), [
            [DM.T("general/manufacturer", "Manufacturer"), d.manufacturer],
            [DM.T("general/bus", "Bus"), d.disk || !d.bus ? "" : d.bus],
            [DM.T("general/location", "Location"), d.location]
        ].concat((d.details || []).map(detailText))));
        if (d.driver) {
            add(section(DM.T("section/driver", "Driver"), [
                [DM.T("driver/name", "Name"), d.driver.name],
                [DM.T("driver/provider", "Provider"), d.driver.provider],
                [DM.T("driver/version", "Version"), d.driver.version],
                [DM.T("driver/date", "Date"), d.driver.date],
                [DM.T("driver/file", "File"), d.driver.file]
            ]));
        }
        if (d !== index.root) {
            var ids = DM.make("div", { class: "ids" });
            (d.hardwareIDs || []).concat(d.id).forEach(function (id) { ids.appendChild(DM.make("code", { text: id })); });
            var more = DM.make("details", {}, [DM.make("summary", { text: DM.T("section/ids", "Hardware IDs") }), ids]);
            more.open = DM.load("ids", false);
            more.addEventListener("toggle", function () { DM.save("ids", more.open); });
            add(DM.make("section", {}, [more]));
        }
        box.scrollTop = 0;
    };
})();
