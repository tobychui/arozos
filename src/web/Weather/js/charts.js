/*
    Weather - hourly charts of the detail view

    WxChart.render(element, options) draws one SVG chart sized to the
    element (drawn again when the element changes size) and returns
    {destroy()}. One day of hourly values is plotted from midnight to
    midnight. Options:

        values      number[]             the main series (one per hour, null = gap)
        values2     number[]             a second series, dashed and lighter
        color       css colour | fn(v)   line colour, fn gives a vertical gradient
        area        bool                 fill under the main series
        bars        bool                 draw the main series as bars
        yMin, yMax  numbers              fixed range (else from the data)
        yTicks      number[]             grid lines and labels
        yFmt        fn(v) -> text        label of a tick
        yMap        fn(v) -> number      scale (e.g. Math.sqrt), applied to values and ticks
        nowIndex    number               fractional hour of "now": earlier hours are dimmed
        marks       [{i, v, text}]       labelled points (high / low)
        top         [{i, svg}]           icons or arrows above the plot
        height      px                   default 190
        yLabelWidth px                   room for the tick labels on the right, default 44
        scrub       fn(i | null)         pointer moved to hour i (null when it leaves)
*/
var WxChart = (function(){
    "use strict";

    var uid = 0;
    var NS = "http://www.w3.org/2000/svg";

    //Monotone cubic interpolation, so the line never overshoots the values
    function monotonePath(pts){
        var n = pts.length;
        if (n === 0){ return ""; }
        if (n === 1){ return "M" + pts[0][0] + " " + pts[0][1]; }
        var dx = [], dy = [], m = [], t = [];
        for (var i = 0; i < n - 1; i++){
            dx[i] = pts[i + 1][0] - pts[i][0];
            dy[i] = pts[i + 1][1] - pts[i][1];
            m[i] = dy[i] / dx[i];
        }
        t[0] = m[0];
        t[n - 1] = m[n - 2];
        for (i = 1; i < n - 1; i++){
            t[i] = (m[i - 1] * m[i] <= 0) ? 0 : (m[i - 1] + m[i]) / 2;
        }
        for (i = 0; i < n - 1; i++){
            if (m[i] === 0){
                t[i] = 0;
                t[i + 1] = 0;
                continue;
            }
            var a = t[i] / m[i], b = t[i + 1] / m[i], s = a * a + b * b;
            if (s > 9){
                var k = 3 / Math.sqrt(s);
                t[i] = k * a * m[i];
                t[i + 1] = k * b * m[i];
            }
        }
        var d = "M" + pts[0][0].toFixed(1) + " " + pts[0][1].toFixed(1);
        for (i = 0; i < n - 1; i++){
            var h = dx[i] / 3;
            d += " C" + (pts[i][0] + h).toFixed(1) + " " + (pts[i][1] + t[i] * h).toFixed(1) + " " +
                (pts[i + 1][0] - h).toFixed(1) + " " + (pts[i + 1][1] - t[i + 1] * h).toFixed(1) + " " +
                pts[i + 1][0].toFixed(1) + " " + pts[i + 1][1].toFixed(1);
        }
        return d;
    }

    //Runs of consecutive non-null points
    function segments(values, xOf, yOf){
        var out = [], cur = [];
        values.forEach(function(v, i){
            if (v === null || v === undefined || isNaN(v)){
                if (cur.length){ out.push(cur); cur = []; }
                return;
            }
            cur.push([xOf(i), yOf(v)]);
        });
        if (cur.length){ out.push(cur); }
        return out;
    }

    function hourLabel(i){
        return WeatherCore.format(Date.UTC(2020, 0, 1, i), {hour: "numeric"});
    }

    function draw(el, o, state){
        var W = Math.max(240, el.clientWidth);
        var H = o.height || 190;
        var topPad = (o.top && o.top.length) ? 34 : 12;
        var left = 4, right = W - (o.yLabelWidth || 44), top = topPad, bottom = H - 24;
        var plotW = right - left, plotH = bottom - top;
        var n = 24;
        var map = o.yMap || function(v){ return v; };
        var all = (o.values || []).concat(o.values2 || []).filter(function(v){ return v !== null && v !== undefined && !isNaN(v); });
        var yMin = (o.yMin !== undefined) ? o.yMin : Math.min.apply(null, all.length ? all : [0]);
        var yMax = (o.yMax !== undefined) ? o.yMax : Math.max.apply(null, all.length ? all : [1]);
        if (o.yTicks && o.yTicks.length){
            yMin = Math.min(yMin, o.yTicks[0]);
            yMax = Math.max(yMax, o.yTicks[o.yTicks.length - 1]);
        }
        if (yMax - yMin < 1e-6){ yMax = yMin + 1; }
        var mMin = map(yMin), mMax = map(yMax);
        //A value belongs to the start of its hour; bars fill the hour
        var xOf = function(i){ return left + i * plotW / n; };
        var yOf = function(v){ return bottom - (map(v) - mMin) / (mMax - mMin) * plotH; };
        var id = "wxc" + (++uid);

        var s = '<svg xmlns="' + NS + '" class="wxchart" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '">';
        var defs = '<defs><clipPath id="' + id + 'clip"><rect x="' + left + '" y="0" width="' + plotW + '" height="' + bottom + '"/></clipPath>';

        //Line colour: plain, or a vertical gradient over the value range
        var stroke = o.color || "#fff";
        var fillTop = stroke;
        if (typeof o.color === "function"){
            defs += '<linearGradient id="' + id + 'g" gradientUnits="userSpaceOnUse" x1="0" y1="' + bottom + '" x2="0" y2="' + top + '">';
            for (var k = 0; k <= 8; k++){
                var v = yMin + (yMax - yMin) * k / 8;
                defs += '<stop offset="' + (k / 8) + '" stop-color="' + o.color(v) + '"/>';
            }
            defs += '</linearGradient>';
            stroke = "url(#" + id + "g)";
            fillTop = o.color(yMax);
        }
        defs += '<linearGradient id="' + id + 'a" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="' + fillTop + '" stop-opacity=".45"/><stop offset="1" stop-color="' + fillTop + '" stop-opacity=".02"/></linearGradient>';
        defs += '</defs>';
        s += defs;

        //Grid
        s += '<g class="grid">';
        (o.yTicks || []).forEach(function(t){
            var y = yOf(t).toFixed(1);
            s += '<line x1="' + left + '" x2="' + right + '" y1="' + y + '" y2="' + y + '"/>';
            s += '<text class="ylab" x="' + (right + 8) + '" y="' + y + '" dy="4">' + (o.yFmt ? o.yFmt(t) : t) + '</text>';
        });
        for (var hx = 0; hx <= 24; hx += 6){
            var x = left + hx * plotW / n;
            s += '<line class="vline" x1="' + x + '" x2="' + x + '" y1="' + top + '" y2="' + bottom + '"/>';
            if (hx < 24){
                s += '<text class="xlab" x="' + (x + 3) + '" y="' + (H - 6) + '">' + hourLabel(hx) + '</text>';
            }
        }
        s += '</g>';

        //Series
        s += '<g clip-path="url(#' + id + 'clip)">';
        if (o.bars){
            var bw = Math.max(2, plotW / n * 0.55);
            (o.values || []).forEach(function(v, i){
                if (v === null || v === undefined || v <= 0){ return; }
                var y = yOf(v);
                s += '<rect class="bar" x="' + (xOf(i + 0.5) - bw / 2).toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(1, bottom - y).toFixed(1) + '" rx="' + Math.min(3, bw / 2) + '" fill="' + stroke + '"/>';
            });
        } else {
            if (o.values2){
                segments(o.values2, xOf, yOf).forEach(function(pts){
                    s += '<path class="line2" d="' + monotonePath(pts) + '"/>';
                });
            }
            segments(o.values || [], xOf, yOf).forEach(function(pts){
                var d = monotonePath(pts);
                if (o.area){
                    s += '<path d="' + d + ' L' + pts[pts.length - 1][0].toFixed(1) + ' ' + bottom + ' L' + pts[0][0].toFixed(1) + ' ' + bottom + 'Z" fill="url(#' + id + 'a)"/>';
                }
                s += '<path class="line" d="' + d + '" stroke="' + stroke + '"/>';
            });
        }
        //Hours already past
        if (o.nowIndex !== undefined && o.nowIndex !== null && o.nowIndex > 0){
            var nx = Math.min(right, xOf(o.nowIndex));
            s += '<rect class="past" x="' + left + '" y="0" width="' + (nx - left).toFixed(1) + '" height="' + bottom + '"/>';
            var nowV = valueAt(o.values, o.nowIndex);
            if (nowV !== null && !o.bars){
                s += '<circle class="nowdot" cx="' + nx.toFixed(1) + '" cy="' + yOf(nowV).toFixed(1) + '" r="5"/>';
            }
        }
        s += '</g>';

        //High / low marks
        (o.marks || []).forEach(function(mk){
            if (mk.v === null || mk.v === undefined){ return; }
            var x = xOf(mk.i), y = yOf(mk.v);
            s += '<circle class="mark" cx="' + x.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="4"/>';
            var ty = mk.below ? y + 18 : y - 10;
            if (ty < 10){ ty = y + 18; }
            s += '<text class="marklab" x="' + x.toFixed(1) + '" y="' + ty.toFixed(1) + '" text-anchor="middle">' + mk.text + '</text>';
        });

        //Icons or arrows above the plot
        (o.top || []).forEach(function(tp){
            s += '<g transform="translate(' + (xOf(tp.i) - 10).toFixed(1) + ' 4)">' + tp.svg + '</g>';
        });

        //Scrub cursor
        s += '<g class="cursor" style="display:none"><line class="cline" y1="' + top + '" y2="' + bottom + '"/><circle class="cdot" r="5"/></g>';
        s += '<rect class="hit" x="' + left + '" y="0" width="' + plotW + '" height="' + H + '" fill="transparent"/>';
        s += '</svg>';
        el.innerHTML = s;

        var svg = el.firstChild;
        var cursor = svg.querySelector(".cursor");
        var hit = svg.querySelector(".hit");
        function moveTo(clientX){
            var r = svg.getBoundingClientRect();
            var i = Math.round((clientX - r.left - left) / plotW * n - (o.bars ? 0.5 : 0));
            i = Math.max(0, Math.min((o.values || []).length - 1, i));
            var v = (o.values || [])[i];
            if (v === null || v === undefined){
                return;
            }
            var x = o.bars ? xOf(i + 0.5) : xOf(i);
            cursor.style.display = "";
            cursor.querySelector(".cline").setAttribute("x1", x);
            cursor.querySelector(".cline").setAttribute("x2", x);
            var dot = cursor.querySelector(".cdot");
            dot.setAttribute("cx", x);
            dot.setAttribute("cy", yOf(v));
            dot.style.display = o.bars ? "none" : "";
            if (o.scrub){ o.scrub(i); }
        }
        function leave(){
            cursor.style.display = "none";
            if (o.scrub){ o.scrub(null); }
        }
        hit.addEventListener("pointermove", function(e){ moveTo(e.clientX); });
        hit.addEventListener("pointerdown", function(e){ moveTo(e.clientX); });
        hit.addEventListener("pointerleave", leave);
        hit.addEventListener("pointercancel", leave);
        state.width = W;
    }

    //Linear value between two hours
    function valueAt(values, fi){
        if (!values){ return null; }
        var a = Math.floor(fi), b = Math.min(values.length - 1, a + 1);
        var va = values[a], vb = values[b];
        if (va === null || va === undefined){ return null; }
        if (vb === null || vb === undefined){ return va; }
        return va + (vb - va) * (fi - a);
    }

    function render(el, options){
        var state = {width: 0};
        draw(el, options, state);
        var ro = null;
        if (typeof ResizeObserver !== "undefined"){
            ro = new ResizeObserver(function(){
                if (Math.abs(el.clientWidth - state.width) > 2 && el.clientWidth > 0){
                    draw(el, options, state);
                }
            });
            ro.observe(el);
        }
        return {
            destroy: function(){
                if (ro){ ro.disconnect(); }
                el.innerHTML = "";
            }
        };
    }

    //Round tick values between lo and hi, about count of them
    function niceTicks(lo, hi, count){
        if (hi - lo < 1e-9){ hi = lo + 1; }
        var raw = (hi - lo) / (count || 4);
        var mag = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
        var step = [1, 2, 2.5, 5, 10].map(function(f){ return f * mag; }).filter(function(st){ return st >= raw; })[0] || mag * 10;
        var start = Math.floor(lo / step) * step;
        var end = Math.ceil(hi / step) * step;
        var out = [];
        for (var v = start; v <= end + step / 2; v += step){
            out.push(Math.round(v * 1000) / 1000);
        }
        return out;
    }

    return {render: render, niceTicks: niceTicks, valueAt: valueAt};
})();
