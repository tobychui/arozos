/*
    Task Manager - moving graphs

    Samples arrive once a second (twice at high speed) and the graph moves all
    the time: its right edge is a moment ago, just long enough that the next
    sample is there before the edge reaches it. TM.time is the clock of the
    server seen through that delay.
*/

TM.time = {
    offset: null,   //server time minus performance.now()
    delay: 1400,
    frozen: null,

    // sync takes the server time of an answer. The clock is moved slowly, or
    // every slow answer would make the graph jump.
    sync: function (serverNow) {
        var offset = serverNow - performance.now();
        if (this.offset === null || Math.abs(offset - this.offset) > 1500) {
            this.offset = offset;
        } else {
            this.offset += (offset - this.offset) * 0.08;
        }
    },

    // server is the present on the server
    server: function () {
        return performance.now() + (this.offset || 0);
    },

    // edge is the moment at the right edge of the graphs
    edge: function () {
        return this.frozen !== null ? this.frozen : this.server() - this.delay;
    },

    freeze: function (on) {
        this.frozen = on ? this.edge() : null;
    }
};

TM.SPAN = 60000; //what a graph shows, in milliseconds

/*
    new TM.Graph(canvas, {color, rows, grid})
    graph.draw(samples, series, max)

    series: [{value(sample), fill, dashed}]
*/
TM.Graph = function (canvas, options) {
    this.canvas = canvas;
    this.options = options;
    this.ctx = canvas.getContext("2d");
};

// fit gives the canvas as many pixels as it takes on the screen
TM.Graph.prototype.fit = function () {
    var ratio = window.devicePixelRatio || 1, w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (!w || !h) {
        return false;
    }
    if (this.canvas.width !== Math.round(w * ratio) || this.canvas.height !== Math.round(h * ratio)) {
        this.canvas.width = Math.round(w * ratio);
        this.canvas.height = Math.round(h * ratio);
    }
    this.ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    this.w = w;
    this.h = h;
    return true;
};

TM.Graph.prototype.draw = function (samples, series, max) {
    if (this.fit()) {
        this.ctx.clearRect(0, 0, this.w, this.h);
        this.area(0, 0, this.w, this.h, samples, series, max);
    }
};

// tiles draws one small graph per logical processor
TM.Graph.prototype.tiles = function (samples, count, value) {
    if (!this.fit() || !count) {
        return;
    }
    var gap = count > 64 ? 2 : 5, best = { cols: 1, score: -1 };
    for (var cols = 1; cols <= count; cols++) {
        var rows = Math.ceil(count / cols);
        var w = (this.w - gap * (cols - 1)) / cols, h = (this.h - gap * (rows - 1)) / rows;
        //Tiles somewhat wider than high, and few empty places
        var score = Math.min(w / 1.7, h) * (count / (cols * rows));
        if (w > 8 && h > 6 && score > best.score) {
            best = { cols: cols, rows: rows, w: w, h: h, score: score };
        }
    }
    this.ctx.clearRect(0, 0, this.w, this.h);
    if (best.score < 0) {
        return;
    }
    for (var i = 0; i < count; i++) {
        var x = Math.round((i % best.cols) * (best.w + gap)), y = Math.round(Math.floor(i / best.cols) * (best.h + gap));
        this.area(x, y, Math.floor(best.w), Math.floor(best.h), samples, [{ value: value(i), fill: true }], 100);
    }
};

TM.Graph.prototype.area = function (x, y, w, h, samples, series, max) {
    var ctx = this.ctx, o = this.options, edge = TM.time.edge(), color = o.color;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.lineWidth = 1;

    if (o.grid && w > 60 && h > 40) {
        ctx.strokeStyle = color;
        ctx.globalAlpha = 0.18;
        ctx.beginPath();
        var rows = h > 180 ? 10 : h > 90 ? 5 : 4;
        for (var r = 1; r < rows; r++) {
            var gy = Math.round(y + h * r / rows) + 0.5;
            ctx.moveTo(x, gy);
            ctx.lineTo(x + w, gy);
        }
        //The upright lines stand for moments, so they move along
        var step = w > 300 ? 3000 : w > 120 ? 6000 : 12000;
        for (var at = Math.floor(edge / step) * step; at > edge - TM.SPAN; at -= step) {
            var gx = x + w - (edge - at) / TM.SPAN * w;
            ctx.moveTo(gx, y);
            ctx.lineTo(gx, y + h);
        }
        ctx.stroke();
    }

    series.forEach(function (s) {
        var runs = [], run = null, last = null;
        for (var i = 0; i < samples.length; i++) {
            var t = samples[i].t;
            if (i + 1 < samples.length && samples[i + 1].t < edge - TM.SPAN) {
                continue; //left of the graph
            }
            var v = s.value(samples[i]);
            if (v === undefined || (last !== null && t - last > 5000)) {
                run = null; //nothing was measured in between
            }
            last = t;
            if (v === undefined) {
                continue;
            }
            if (!run) {
                runs.push(run = []);
            }
            run.push([x + w - (edge - t) / TM.SPAN * w, y + h - Math.min(Math.max(v / max, 0), 1) * (h - 1.5) - 0.75]);
        }
        runs.forEach(function (p) {
            ctx.beginPath();
            p.forEach(function (q, n) {
                if (n === 0) {
                    ctx.moveTo(q[0], q[1]);
                } else {
                    ctx.lineTo(q[0], q[1]);
                }
            });
            ctx.setLineDash(s.dashed ? [4, 3] : []);
            ctx.strokeStyle = color;
            ctx.globalAlpha = 1;
            ctx.stroke();
            if (s.fill) {
                ctx.lineTo(p[p.length - 1][0], y + h);
                ctx.lineTo(p[0][0], y + h);
                ctx.closePath();
                ctx.globalAlpha = 0.13;
                ctx.fillStyle = color;
                ctx.fill();
            }
        });
    });
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = color;
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    ctx.restore();
};

/*
    TM.Scale is the height of a graph without a natural maximum. It takes the
    next round number above the highest value and glides there.
*/
TM.Scale = function (round) {
    this.round = round;
    this.target = 0;
    this.shown = 0;
};

TM.Scale.prototype.update = function (highest) {
    this.target = this.round(highest);
    if (!this.shown) {
        this.shown = this.target;
    }
};

TM.Scale.prototype.value = function () {
    if (Math.abs(this.shown - this.target) < this.target * 0.005) {
        this.shown = this.target;
    } else {
        this.shown += (this.target - this.shown) * 0.12;
    }
    return this.shown;
};

// roundUp returns a function giving the first of 1, 2, 5, 10, 20, ... units
// that a value fits under
TM.roundUp = function (least, base) {
    return function (v) {
        var unit = least;
        while (unit * base < v) {
            unit *= base;
        }
        var steps = [1, 2, 5, 10, 20, 50, 100, 200, 500, base];
        for (var i = 0; i < steps.length; i++) {
            if (steps[i] * unit >= v) {
                return steps[i] * unit;
            }
        }
        return unit * base;
    };
};
