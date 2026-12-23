/*
    Task Manager - the table of the Processes, Users and Details tabs

    new TM.Table(box, {
        name: "details",                    //its settings are kept under this
        columns: [{id, label, width, number, text(row), heat(row), total()}],
        sort: {id: "name", down: false},
        onSelect(key), onOpen(row), onMenu(row, x, y), onChange()
    })
    table.show(rows)

    show takes the rows to be seen, already sorted. A row is {key, name, icon,
    level, group (a heading), hint (a heading that is a remark), children (it can be opened), open, dim}. Rows are
    kept by their key and only what changed is written, so the selection and
    the scroll position survive an update every second.
*/

TM.Table = function (box, options) {
    var self = this;
    this.box = box;
    this.options = options;
    this.columns = options.columns;
    this.sort = TM.load(options.name + "/sort", options.sort);
    this.widths = TM.load(options.name + "/widths", {});
    this.selected = null;
    this.rows = [];
    this.known = new Map();
    if (!this.columns.some(function (c) { return c.id === self.sort.id; })) {
        this.sort = options.sort;
    }

    this.table = TM.make("table");
    this.group = TM.make("colgroup");
    this.head = TM.make("tr");
    this.body = TM.make("tbody");
    this.table.appendChild(this.group);
    this.table.appendChild(TM.make("thead", {}, [this.head]));
    this.table.appendChild(this.body);
    this.empty = TM.make("div", { class: "empty" });
    this.empty.hidden = true;
    box.appendChild(this.table);
    box.appendChild(this.empty);
    this.buildHead();

    this.body.addEventListener("mousedown", function (e) {
        var row = self.rowOf(e.target);
        if (!row) {
            return;
        }
        if (e.target.closest(".arrow") && row.children) {
            options.onOpen(row);
            return;
        }
        if (!row.group) {
            self.select(row.key);
        }
    });
    this.body.addEventListener("dblclick", function (e) {
        var row = self.rowOf(e.target);
        if (row && row.children && !e.target.closest(".arrow")) {
            options.onOpen(row);
        }
    });
    box.addEventListener("contextmenu", function (e) {
        e.preventDefault();
        var row = self.rowOf(e.target);
        if (row && !row.group) {
            self.select(row.key);
            options.onMenu(row, e.clientX, e.clientY);
        }
    });
    box.addEventListener("keydown", function (e) {
        self.key(e);
    });
    //A click below the last row selects nothing
    box.addEventListener("mousedown", function (e) {
        if (e.target === box) {
            self.select(null);
        }
    });
};

TM.Table.prototype.rowOf = function (target) {
    var tr = target.closest ? target.closest("tbody tr") : null;
    var known = tr && this.known.get(tr.dataset.key);
    return known ? known.row : null;
};

TM.Table.prototype.width = function (c) {
    return this.widths[c.id] || c.width;
};

TM.Table.prototype.buildHead = function () {
    var self = this, sum = 0;
    this.columns.forEach(function (c) {
        c.col = TM.make("col");
        c.col.style.width = self.width(c) + "px";
        sum += self.width(c);
        self.group.appendChild(c.col);
        c.th = TM.make("th", { class: c.number ? "number" : "", scope: "col" }, [
            TM.make("i", { class: "mark" }),
            c.total ? TM.make("b") : null,
            TM.make("span", { text: c.label }),
            TM.make("i", { class: "grip" })
        ]);
        c.th.title = c.label;
        c.th.addEventListener("click", function (e) {
            if (e.target.className === "grip") {
                return;
            }
            if (self.sort.id === c.id) {
                self.sort = { id: c.id, down: !self.sort.down };
            } else {
                self.sort = { id: c.id, down: !!c.number };
            }
            TM.save(self.options.name + "/sort", self.sort);
            self.options.onChange();
        });
        c.th.querySelector(".grip").addEventListener("pointerdown", function (e) {
            self.resize(c, e);
        });
        self.head.appendChild(c.th);
    });
    //What is left over goes into a column of its own, so the others keep the
    //width they were given
    this.group.appendChild(TM.make("col"));
    this.head.appendChild(TM.make("th", { class: "rest" }));
    this.table.style.minWidth = sum + "px";
};

TM.Table.prototype.resize = function (c, e) {
    var self = this, from = e.clientX, width = this.width(c), grip = e.target;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    grip.onpointermove = function (m) {
        self.widths[c.id] = Math.max(44, Math.round(width + m.clientX - from));
        c.col.style.width = self.widths[c.id] + "px";
        self.table.style.minWidth = self.columns.reduce(function (sum, x) { return sum + self.width(x); }, 0) + "px";
    };
    grip.onpointerup = grip.onpointercancel = function () {
        grip.onpointermove = grip.onpointerup = grip.onpointercancel = null;
        TM.save(self.options.name + "/widths", self.widths);
    };
};

// compare orders two rows by the sorted column; ties go by name, then by key,
// so rows with the same value do not jump around
TM.Table.prototype.compare = function (a, b) {
    var id = this.sort.id, c = this.columns.find(function (x) { return x.id === id; });
    var x = c.value ? c.value(a) : c.text(a), y = c.value ? c.value(b) : c.text(b), order;
    if (typeof x === "number" && typeof y === "number") {
        order = x - y;
    } else {
        order = TM.collator.compare(String(x), String(y));
    }
    if (order !== 0) {
        return this.sort.down ? -order : order;
    }
    return TM.collator.compare(a.name, b.name) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
};

TM.collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

TM.Table.prototype.select = function (key) {
    var old = this.known.get(this.selected), next = this.known.get(key);
    if (old) {
        old.tr.classList.remove("selected");
        old.tr.removeAttribute("aria-selected");
    }
    this.selected = next ? key : null;
    if (next) {
        next.tr.classList.add("selected");
        next.tr.setAttribute("aria-selected", "true");
    }
    this.options.onSelect(this.selected);
};

TM.Table.prototype.current = function () {
    var known = this.known.get(this.selected);
    return known ? known.row : null;
};

TM.Table.prototype.reveal = function (key) {
    this.select(key);
    var known = this.known.get(key);
    if (known) {
        known.tr.scrollIntoView({ block: "center" });
    }
    this.box.focus({ preventScroll: true });
};

TM.Table.prototype.key = function (e) {
    var rows = this.rows.filter(function (r) { return !r.group; }), selected = this.selected;
    var at = rows.findIndex(function (r) { return r.key === selected; }), row = rows[at], to = -1;
    var page = Math.max(1, Math.floor(this.box.clientHeight / 24) - 2);
    switch (e.key) {
        case "ArrowDown": to = at + 1; break;
        case "ArrowUp": to = at < 0 ? 0 : at - 1; break;
        case "PageDown": to = Math.min(rows.length - 1, at + page); break;
        case "PageUp": to = Math.max(0, at - page); break;
        case "Home": to = 0; break;
        case "End": to = rows.length - 1; break;
        case "ArrowRight":
        case "ArrowLeft":
            if (row && row.children && row.open !== (e.key === "ArrowRight")) {
                this.options.onOpen(row);
                e.preventDefault();
            }
            return;
        default: return;
    }
    e.preventDefault();
    if (rows[to]) {
        this.select(rows[to].key);
        this.known.get(rows[to].key).tr.scrollIntoView({ block: "nearest" });
    }
};

// make builds the DOM of a row; the first cell holds the arrow and the icon
TM.Table.prototype.make = function (row) {
    var tr = TM.make("tr"), cells = [];
    tr.dataset.key = row.key;
    if (row.group) {
        var td = TM.make("td", { colspan: String(this.columns.length + 1) });
        tr.className = row.hint ? "group hint" : "group";
        tr.appendChild(td);
        return { tr: tr, cells: [td], last: [] };
    }
    var arrow = TM.make("i", { class: "arrow" }), icon = TM.make("img", { alt: "" }), name = TM.make("span");
    icon.addEventListener("error", function () {
        if (icon.dataset.fallback !== "1") {
            icon.dataset.fallback = "1";
            icon.src = "img/script.svg";
        }
    });
    this.columns.forEach(function (c, i) {
        var td = TM.make("td", { class: c.number ? "number" : "" });
        if (i === 0) {
            td.className = "name";
            td.appendChild(TM.make("div", {}, [arrow, icon, name]));
            cells.push(name);
        } else {
            cells.push(td);
        }
        tr.appendChild(td);
    });
    tr.appendChild(TM.make("td"));
    return { tr: tr, cells: cells, last: [], icon: icon, arrow: arrow };
};

TM.Table.prototype.fill = function (known, row) {
    known.row = row;
    if (row.group) {
        TM.setText(known.cells[0], row.name);
        return;
    }
    var state = (row.level ? "child " : "") + (row.dim ? "dim " : "") + (row.children ? "parent " : "") + (row.open ? "open " : "");
    if (known.state !== state) {
        known.state = state;
        known.tr.className = state + (row.key === this.selected ? "selected" : "");
    }
    if (known.src !== row.icon) {
        known.src = row.icon;
        known.icon.dataset.fallback = "";
        known.icon.src = row.icon;
    }
    this.columns.forEach(function (c, i) {
        var text = c.text(row), last = known.last[i];
        if (last !== text) {
            known.last[i] = text;
            known.cells[i].textContent = text;
            var cell = i === 0 ? known.cells[0].parentNode.parentNode : known.cells[i];
            cell.title = c.title ? c.title(row) : text;
        }
        if (c.heat) {
            var heat = c.heat(row);
            if (known.cells[i].dataset.heat !== String(heat)) {
                known.cells[i].dataset.heat = heat;
            }
        }
    });
};

TM.Table.prototype.show = function (rows, emptyText) {
    var self = this, keep = new Set(), before = this.body.firstChild;
    this.rows = rows;
    this.columns.forEach(function (c) {
        c.th.classList.toggle("up", self.sort.id === c.id && !self.sort.down);
        c.th.classList.toggle("down", self.sort.id === c.id && self.sort.down);
        if (c.total) {
            var total = c.total();
            TM.setText(c.th.querySelector("b"), total.text);
            c.th.dataset.heat = total.heat;
        }
    });
    rows.forEach(function (row) {
        keep.add(row.key);
    });
    //Gone rows first, so that the others can stay where they are
    this.known.forEach(function (known, key) {
        if (!keep.has(key)) {
            if (known.tr === before) {
                before = before.nextSibling;
            }
            known.tr.remove();
            self.known.delete(key);
        }
    });
    rows.forEach(function (row) {
        var known = self.known.get(row.key);
        if (!known) {
            known = self.make(row);
            self.known.set(row.key, known);
        }
        self.fill(known, row);
        if (known.tr === before) {
            before = before.nextSibling;
        } else {
            self.body.insertBefore(known.tr, before);
        }
    });
    this.empty.hidden = !emptyText || rows.some(function (r) { return !r.group; });
    TM.setText(this.empty, emptyText || "");
    if (this.selected !== null && !this.known.has(this.selected)) {
        this.selected = null;
        this.options.onSelect(null);
    }
};
