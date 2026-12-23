/*
    Task Manager - the Performance tab

    The list of resources on the left with a small graph each, and the chosen
    one on the right. TM.perf keeps the samples of the last minute or so.
*/

TM.perf = {
    facts: null,
    samples: [],
    seq: 0,
    chosen: TM.load("resource", "cpu"),
    perCore: TM.load("percore", true),
    resources: [],
    still: false,      //draws only when something new is there

    last: function () {
        return this.samples[this.samples.length - 1] || null;
    }
};

(function () {
    var P = TM.perf;
    var COLORS = {
        light: { cpu: "#117dbb", memory: "#8b12ae", disk: "#4da60c", net: "#a74f01" },
        dark: { cpu: "#3aa9e0", memory: "#c86ee6", disk: "#74c93a", net: "#e08b3c" }
    };

    function color(kind) {
        return COLORS[document.body.classList.contains("dark") ? "dark" : "light"][kind];
    }

    /*
        What there is to choose from
    */

    function diskTitle(d) {
        var letters = d.volumes.filter(function (v) { return /^[A-Z]:/.test(v); }).map(function (v) { return v.slice(0, 2); });
        return TM.T("perf/disk", "Disk") + " " + d.name + (letters.length ? " (" + letters.join(" ") + ")" : "");
    }

    function diskKind(d) {
        switch (d.kind) {
            case "ssd": return "SSD";
            case "hdd": return "HDD";
            case "card": return TM.T("perf/card", "Memory card");
            case "removable": return TM.T("perf/removable", "Removable");
        }
        return "";
    }

    function netTitle(n) {
        return n.name;
    }

    function resourcesOf(facts) {
        var list = [
            { id: "cpu", kind: "cpu", title: "CPU" },
            { id: "memory", kind: "memory", title: TM.T("perf/memory", "Memory") }
        ];
        facts.disks.forEach(function (d) {
            list.push({ id: "disk:" + d.id, kind: "disk", title: diskTitle(d), fact: d, scale: new TM.Scale(TM.roundUp(102400, 1024)) });
        });
        facts.nets.forEach(function (n) {
            list.push({ id: "net:" + n.id, kind: "net", title: netTitle(n), fact: n, scale: new TM.Scale(TM.roundUp(12500, 1000)) });
        });
        return list;
    }

    function load(r, s) {
        return s ? (r.kind === "disk" ? s.disks[r.fact.id] : s.nets[r.fact.id]) : undefined;
    }

    // seriesOf lists the lines of the main graph of a resource
    function seriesOf(r) {
        switch (r.kind) {
            case "cpu": return [{ value: function (s) { return s.cpu; }, fill: true }];
            case "memory": return [{ value: function (s) { return s.memory.used / s.memory.total * 100; }, fill: true }];
            case "disk": return [{ value: function (s) { var d = load(r, s); return d && d.active; }, fill: true }];
        }
        return [
            { value: function (s) { var n = load(r, s); return n && n.rx; }, fill: true },
            { value: function (s) { var n = load(r, s); return n && n.tx; }, dashed: true }
        ];
    }

    function rateSeries(r) {
        return [
            { value: function (s) { var d = load(r, s); return d && d.read; }, fill: true },
            { value: function (s) { var d = load(r, s); return d && d.write; }, dashed: true }
        ];
    }

    function subtitle(r, s) {
        if (!s) {
            return ["", ""];
        }
        switch (r.kind) {
            case "cpu": return [TM.percent(s.cpu) + (s.mhz ? "  " + TM.number(s.mhz / 1000, 2) + " GHz" : ""), ""];
            case "memory": return [TM.gb(s.memory.used) + "/" + TM.gb(s.memory.total) + " GB (" + TM.percent(s.memory.used / s.memory.total * 100) + ")", ""];
            case "disk":
                var d = load(r, s);
                return [diskKind(r.fact), d ? TM.percent(d.active) : "–"];
        }
        var n = load(r, s);
        var rates = n && TM.bitRates(n.tx, n.rx);
        return [r.fact.description || "", n ? TM.T("perf/sr", "S: {s} R: {r}", { s: rates[0], r: rates[1] }) : "–"];
    }

    /*
        The list
    */

    P.setFacts = function (facts) {
        var old = P.resources.map(function (r) { return r.id + r.title; }).join("|");
        P.facts = facts;
        var next = resourcesOf(facts);
        if (next.map(function (r) { return r.id + r.title; }).join("|") === old) {
            return;
        }
        P.resources = next;
        var box = document.getElementById("resources");
        box.textContent = "";
        next.forEach(function (r) {
            var canvas = TM.make("canvas");
            r.lines = [TM.make("em"), TM.make("em")];
            r.button = TM.make("button", { type: "button" }, [canvas, TM.make("span", {}, [TM.make("b", { text: r.title })].concat(r.lines))]);
            r.button.title = r.title;
            r.button.addEventListener("click", function () { P.choose(r.id); });
            r.mini = new TM.Graph(canvas, { color: "" });
            box.appendChild(r.button);
        });
        box.onkeydown = function (e) {
            var at = next.findIndex(function (r) { return r.id === P.chosen; }) + (e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : NaN);
            if (next[at]) {
                e.preventDefault();
                P.choose(next[at].id);
                next[at].button.focus();
            }
        };
        P.choose(P.chosen);
    };

    P.choose = function (id) {
        var r = P.resources.find(function (x) { return x.id === id; }) || P.resources[0];
        P.chosen = r.id;
        TM.save("resource", r.id);
        P.resources.forEach(function (x) { x.button.classList.toggle("selected", x === r); });
        build(r);
        P.numbers();
        P.draw();
    };

    function current() {
        return P.resources.find(function (r) { return r.id === P.chosen; });
    }

    /*
        The chosen resource
    */

    var page = {}; //elements of the shown resource

    function graphBlock(left, cls) {
        var canvas = TM.make("canvas"), max = TM.make("span"), text = TM.make("span", { text: left });
        var box = TM.make("div", { class: "graph " + (cls || "") }, [
            TM.make("div", { class: "caption" }, [text, max]), canvas,
            TM.make("div", { class: "caption" }, [TM.make("span", { text: TM.T("perf/60s", "60 seconds") }), TM.make("span", { text: "0" })])
        ]);
        return { box: box, canvas: canvas, max: max, text: text };
    }

    function stat(label, mark) {
        var value = TM.make("b", { text: " " });
        return { box: TM.make("div", { class: "stat" }, [TM.make("span", { text: label, class: mark || "" }), value]), value: value };
    }

    function build(r) {
        var box = document.getElementById("resource"), f = P.facts, names = [], facts = [], header = "";
        box.textContent = "";
        page = { r: r, stats: {} };
        var perCore = r.kind === "cpu" && P.perCore;
        var addStat = function (id, label, mark) {
            page.stats[id] = stat(label, mark);
            names.push(page.stats[id].box);
        };
        var fact = function (label, value) {
            if (value) {
                facts.push([label, value]);
            }
        };

        if (r.kind === "cpu") {
            header = f.cpu.name;
            page.main = graphBlock("", "main");
            addStat("use", TM.T("perf/utilization", "Utilization"));
            addStat("speed", TM.T("perf/speed", "Speed"));
            names.push(TM.make("br"));
            addStat("processes", TM.T("perf/processes", "Processes"));
            addStat("threads", TM.T("perf/threads", "Threads"));
            addStat("handles", TM.T("perf/handles", "Handles"));
            names.push(TM.make("br"));
            addStat("uptime", TM.T("perf/uptime", "Up time"));
            fact(TM.T("perf/base_speed", "Base speed:"), f.cpu.baseMHz && TM.number(f.cpu.baseMHz / 1000, 2) + " GHz");
            fact(TM.T("perf/sockets", "Sockets:"), f.cpu.sockets && String(f.cpu.sockets));
            fact(TM.T("perf/cores", "Cores:"), f.cpu.cores && String(f.cpu.cores));
            fact(TM.T("perf/logical", "Logical processors:"), f.cpu.logical && String(f.cpu.logical));
            if (f.cpu.virtualMachine) {
                fact(TM.T("perf/virtual_machine", "Virtual machine:"), TM.T("yes", "Yes"));
            } else {
                fact(TM.T("perf/virtualization", "Virtualization:"), f.cpu.virtualization && TM.T("enabled", "Enabled"));
            }
            fact(TM.T("perf/l1", "L1 cache:"), f.cpu.l1 && TM.bytes(f.cpu.l1));
            fact(TM.T("perf/l2", "L2 cache:"), f.cpu.l2 && TM.bytes(f.cpu.l2));
            fact(TM.T("perf/l3", "L3 cache:"), f.cpu.l3 && TM.bytes(f.cpu.l3));
            page.main.canvas.title = perCore ? TM.T("perf/graph_logical", "Logical processors") : TM.T("perf/graph_overall", "Overall utilization");
        } else if (r.kind === "memory") {
            header = [f.memory.installed ? TM.bytes(f.memory.installed) : "", f.memory.type].filter(Boolean).join(" ");
            page.main = graphBlock(TM.T("perf/memory_usage", "Memory usage"), "main");
            page.parts = composition();
            addStat("used", TM.T("perf/in_use", "In use"));
            addStat("available", TM.T("perf/available", "Available"));
            names.push(TM.make("br"));
            addStat("committed", TM.T("perf/committed", "Committed"));
            addStat("cached", TM.T("perf/cached", "Cached"));
            names.push(TM.make("br"));
            var s = P.last();
            if (s && s.memory.paged) {
                addStat("paged", TM.T("perf/paged", "Paged pool"));
                addStat("nonPaged", TM.T("perf/nonpaged", "Non-paged pool"));
            } else if (s && s.memory.swapTotal) {
                addStat("swap", TM.T("perf/swap", "Swap"));
            }
            fact(TM.T("perf/memory_speed", "Speed:"), f.memory.speed && f.memory.speed + " MT/s");
            fact(TM.T("perf/slots", "Slots used:"), f.memory.slots && TM.T("perf/slots_of", "{used} of {all}", { used: f.memory.slotsUsed, all: f.memory.slots }));
            fact(TM.T("perf/form_factor", "Form factor:"), f.memory.formFactor);
            if (f.memory.installed && s && f.memory.installed > s.memory.total) {
                fact(TM.T("perf/reserved", "Hardware reserved:"), TM.bytes(f.memory.installed - s.memory.total));
            }
        } else if (r.kind === "disk") {
            header = r.fact.model;
            page.main = graphBlock(TM.T("perf/active_time", "Active time"), "main");
            page.rate = graphBlock(TM.T("perf/transfer_rate", "Disk transfer rate"), "second");
            addStat("active", TM.T("perf/active_time", "Active time"));
            addStat("response", TM.T("perf/response", "Average response time"));
            names.push(TM.make("br"));
            addStat("read", TM.T("perf/read", "Read speed"), "solid");
            addStat("write", TM.T("perf/write", "Write speed"), "dashed");
            fact(TM.T("perf/capacity", "Capacity:"), r.fact.size && TM.bytes(r.fact.size));
            fact(TM.T("perf/volumes", "Volumes:"), r.fact.volumes.join("  "));
            fact(TM.T("perf/system_disk", "System disk:"), r.fact.system ? TM.T("yes", "Yes") : TM.T("no", "No"));
            fact(TM.T("perf/type", "Type:"), [diskKind(r.fact), r.fact.bus].filter(Boolean).join(", "));
        } else {
            header = r.fact.description;
            page.main = graphBlock(TM.T("perf/throughput", "Throughput"), "main");
            addStat("tx", TM.T("perf/send", "Send"), "dashed");
            addStat("rx", TM.T("perf/receive", "Receive"), "solid");
            fact(TM.T("perf/adapter", "Adapter name:"), r.fact.name);
            fact(TM.T("perf/connection", "Connection type:"), r.fact.kind === "wifi" ? "Wi-Fi" : r.fact.kind === "ethernet" ? TM.T("perf/ethernet", "Ethernet") : "");
            fact(TM.T("perf/link_speed", "Link speed:"), r.fact.speed && TM.bitRate(r.fact.speed / 8));
            fact(TM.T("perf/ipv4", "IPv4 address:"), r.fact.addresses.filter(function (a) { return a.indexOf(":") < 0; }).join("\n"));
            fact(TM.T("perf/ipv6", "IPv6 address:"), r.fact.addresses.filter(function (a) { return a.indexOf(":") >= 0; }).join("\n"));
            fact(TM.T("perf/mac", "MAC address:"), r.fact.mac);
        }

        box.appendChild(TM.make("header", {}, [TM.make("h1", { text: r.title }), TM.make("p", { text: header, title: header })]));
        box.appendChild(page.main.box);
        if (page.rate) {
            box.appendChild(page.rate.box);
        }
        if (page.parts) {
            box.appendChild(page.parts.box);
        }
        var list = TM.make("dl");
        facts.forEach(function (x) {
            list.appendChild(TM.make("dt", { text: x[0] }));
            list.appendChild(TM.make("dd", { text: x[1] }));
        });
        box.appendChild(TM.make("div", { class: "numbers" }, [TM.make("div", { class: "stats" }, names), list]));

        page.graph = new TM.Graph(page.main.canvas, { grid: true });
        page.rateGraph = page.rate && new TM.Graph(page.rate.canvas, { grid: true });
        page.main.canvas.addEventListener("contextmenu", function (e) {
            e.preventDefault();
            menu(r, e.clientX, e.clientY);
        });
        page.main.canvas.addEventListener("dblclick", function () {
            if (r.kind === "cpu") {
                setPerCore(!P.perCore);
            }
        });
        if (r.kind === "cpu") {
            TM.setText(page.main.text, perCore ? TM.T("perf/percent_logical", "% Utilization of each logical processor over 60 seconds") : TM.T("perf/percent", "% Utilization over 60 seconds"));
        }
        TM.setText(page.main.max, r.kind === "memory" ? "" : "100%");
        paint();
    }

    function setPerCore(on) {
        P.perCore = on;
        TM.save("percore", on);
        P.choose("cpu");
    }

    function menu(r, x, y) {
        var items = [];
        if (r.kind === "cpu") {
            items.push({
                label: TM.T("perf/change_graph", "Change graph to"), items: [
                    { label: TM.T("perf/graph_overall", "Overall utilization"), radio: true, checked: !P.perCore, action: function () { setPerCore(false); } },
                    { label: TM.T("perf/graph_logical", "Logical processors"), radio: true, checked: P.perCore, action: function () { setPerCore(true); } }
                ]
            }, "-");
        }
        items.push({ label: TM.T("action/copy", "Copy"), action: copy });
        TM.menu(items, x, y);
    }

    // copy puts the numbers of the page on the clipboard, as Windows does
    function copy() {
        var box = document.getElementById("resource"), lines = [page.r.title, box.querySelector("header p").textContent, ""];
        box.querySelectorAll(".stat").forEach(function (s) {
            lines.push(s.firstChild.textContent + "\t" + s.lastChild.textContent);
        });
        lines.push("");
        box.querySelectorAll("dt").forEach(function (dt) {
            lines.push(dt.textContent + "\t" + dt.nextSibling.textContent.replace(/\n/g, ", "));
        });
        TM.app.copy(lines.join("\n"));
    }

    // composition is the bar that shows what the memory is used for
    function composition() {
        var out = { segments: {} }, bar = TM.make("div", { class: "bar" });
        [
            ["used", TM.T("perf/in_use", "In use"), TM.T("perf/in_use_tip", "Used by processes, drivers and the system")],
            ["modified", TM.T("perf/modified", "Modified"), TM.T("perf/modified_tip", "Has to be written to disk before it can be used again")],
            ["standby", TM.T("perf/standby", "Standby"), TM.T("perf/standby_tip", "Holds cached files that are given up when memory is needed")],
            ["free", TM.T("perf/free", "Free"), TM.T("perf/free_tip", "Not used at all")]
        ].forEach(function (x) {
            var e = TM.make("div", { class: x[0] });
            out.segments[x[0]] = { e: e, name: x[1], tip: x[2] };
            bar.appendChild(e);
        });
        out.box = TM.make("div", { class: "composition" }, [
            TM.make("div", { class: "caption" }, [TM.make("span", { text: TM.T("perf/composition", "Memory composition") })]), bar
        ]);
        return out;
    }

    /*
        Numbers, once per update
    */

    // since says how long ago the oldest sample of the graph is
    function highest(series) {
        var top = 0, from = TM.time.edge() - TM.SPAN;
        P.samples.forEach(function (s) {
            if (s.t >= from) {
                series.forEach(function (x) { top = Math.max(top, x.value(s) || 0); });
            }
        });
        return top;
    }

    P.numbers = function () {
        var s = P.last();
        if (!s || !page.r) {
            return;
        }
        P.resources.forEach(function (r) {
            var text = subtitle(r, s);
            TM.setText(r.lines[0], text[0]);
            TM.setText(r.lines[1], text[1]);
            if (r.scale) {
                r.scale.update(highest(r.kind === "disk" ? rateSeries(r) : seriesOf(r)));
            }
        });
        var set = function (id, text) {
            if (page.stats[id]) {
                TM.setText(page.stats[id].value, text);
            }
        };
        var r = page.r, x = load(r, r.fact ? s : null), m = s.memory;
        switch (r.kind) {
            case "cpu":
                set("use", TM.percent(s.cpu));
                set("speed", s.mhz ? TM.number(s.mhz / 1000, 2) + " GHz" : "–");
                set("processes", TM.number(s.processes));
                set("threads", TM.number(s.threads));
                set("handles", s.handles ? TM.number(s.handles) : "–");
                set("uptime", TM.clock(s.uptime));
                break;
            case "memory":
                TM.setText(page.main.max, TM.gb(m.total) + " GB");
                set("used", TM.gb(m.used) + " GB");
                set("available", TM.gb(m.available) + " GB");
                set("committed", m.commitLimit ? TM.gb(m.committed) + "/" + TM.gb(m.commitLimit) + " GB" : "–");
                set("cached", TM.gb(m.cached) + " GB");
                set("paged", TM.bytes(m.paged));
                set("nonPaged", TM.bytes(m.nonPaged));
                set("swap", TM.gb(m.swapUsed) + "/" + TM.gb(m.swapTotal) + " GB");
                Object.keys(page.parts.segments).forEach(function (k) {
                    var part = page.parts.segments[k];
                    part.e.style.flexGrow = Math.max(m[k], 0);
                    part.e.title = part.name + " (" + TM.bytes(m[k]) + ")\n" + part.tip;
                });
                break;
            case "disk":
                set("active", x ? TM.percent(x.active) : "–");
                set("response", x ? TM.number(x.response, 1) + " ms" : "–");
                set("read", x ? TM.byteRate(x.read) : "–");
                set("write", x ? TM.byteRate(x.write) : "–");
                TM.setText(page.rate.max, TM.byteRate(r.scale.target));
                break;
            default:
                set("tx", x ? TM.bitRate(x.tx) : "–");
                set("rx", x ? TM.bitRate(x.rx) : "–");
                TM.setText(page.main.max, TM.bitRate(r.scale.target));
        }
    };

    /*
        Drawing
    */

    // paint hands the colours of the theme to the graphs
    function paint() {
        P.resources.forEach(function (r) { r.mini.options.color = color(r.kind); });
        if (page.r) {
            document.getElementById("resource").style.setProperty("--resource", color(page.r.kind));
            page.graph.options.color = color(page.r.kind);
            if (page.rateGraph) {
                page.rateGraph.options.color = color(page.r.kind);
            }
        }
    }

    P.themeChanged = function () {
        paint();
        P.draw();
    };

    P.draw = function () {
        var r = current();
        if (!r || !page.r || !P.samples.length) {
            return;
        }
        P.resources.forEach(function (x) {
            x.mini.draw(P.samples, seriesOf(x), x.kind === "net" ? x.scale.value() : 100);
        });
        var cores = P.last().cores || [];
        if (r.kind === "cpu" && P.perCore && cores.length > 1) {
            page.graph.tiles(P.samples, cores.length, function (i) {
                return function (s) { return s.cores ? s.cores[i] : undefined; };
            });
        } else {
            page.graph.draw(P.samples, seriesOf(r), r.kind === "net" ? r.scale.shown : 100);
        }
        if (page.rateGraph) {
            page.rateGraph.draw(P.samples, rateSeries(r), r.scale.value());
        }
    };

    // receive takes over an answer of the server
    P.receive = function (data) {
        TM.time.sync(data.now);
        if (!data.samples.length) {
            return;
        }
        if (data.samples[0].seq <= P.seq) {
            P.samples = []; //the server was restarted and counts from the start
        }
        P.samples = P.samples.concat(data.samples);
        P.seq = P.last().seq;
        var from = P.last().t - TM.SPAN - 10000;
        while (P.samples.length > 2 && P.samples[1].t < from) {
            P.samples.shift();
        }
    };
})();
