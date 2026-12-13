/*
    Weather - shared core

    Used by the Weather app (index.html) and by the desktop weather widget
    (script/desktop/widgets.js loads this file from Weather/js/). A classic
    script that defines one global, WeatherCore:

        conditions   WMO weather codes to condition keys, names and icons
        icons        one hidden SVG sprite per page (ensureSprite), icons are
                     <use> references coloured through CSS variables:
                     --wx-sun, --wx-moon, --wx-cloud, --wx-cloud2, --wx-rain,
                     --wx-snow, --wx-bolt, --wx-line
        units        metric values from the backend converted for display
        model        the backend reply turned into hours and days in the
                     wall clock time of the place
        backend      forecast / places / search calls (Weather/backend/)

    Times: Open-Meteo gives local times of the place without an offset
    ("2026-12-13T13:00"). They are kept as "wall clock" milliseconds (the
    local time read as if it were UTC) and always formatted with
    timeZone "UTC", so a place shows its own time whatever the browser's
    time zone is.
*/
var WeatherCore = (function(){
    "use strict";

    /* ---------------------------------------------------------------
        Locale
    --------------------------------------------------------------- */
    var localeObj = null;

    function setLocale(obj){
        localeObj = obj;
    }

    function tr(key, fallback){
        if (localeObj && typeof localeObj.getString === "function"){
            return localeObj.getString(key, fallback);
        }
        return fallback;
    }

    //Fill {name} placeholders
    function fmt(template, values){
        return String(template).replace(/\{(\w+)\}/g, function(m, k){
            return (values && values[k] !== undefined) ? values[k] : m;
        });
    }

    function lang(){
        var l = (localeObj && localeObj.lang) ? localeObj.lang : (navigator.language || "en-US");
        if (!l || l === "default"){
            l = navigator.language || "en-US";
        }
        try {
            Intl.DateTimeFormat(l);
            return l;
        } catch (e) {
            return "en-US";
        }
    }

    function isChinese(){
        return /^zh/i.test(lang());
    }

    /* ---------------------------------------------------------------
        Conditions (WMO weather interpretation codes)
        [condition key, day icon, night icon]
    --------------------------------------------------------------- */
    var CODES = {
        0: ["clear", "sun", "moon"],
        1: ["mostlyClear", "mostlyclear-day", "mostlyclear-night"],
        2: ["partlyCloudy", "partly-day", "partly-night"],
        3: ["cloudy", "cloud", "cloud"],
        45: ["fog", "fog", "fog"],
        48: ["freezingFog", "fog", "fog"],
        51: ["lightDrizzle", "drizzle", "drizzle"],
        53: ["drizzle", "drizzle", "drizzle"],
        55: ["heavyDrizzle", "drizzle", "drizzle"],
        56: ["freezingDrizzle", "sleet", "sleet"],
        57: ["freezingDrizzle", "sleet", "sleet"],
        61: ["lightRain", "rain", "rain"],
        63: ["rain", "rain", "rain"],
        65: ["heavyRain", "heavyrain", "heavyrain"],
        66: ["freezingRain", "sleet", "sleet"],
        67: ["freezingRain", "sleet", "sleet"],
        71: ["lightSnow", "snow", "snow"],
        73: ["snow", "snow", "snow"],
        75: ["heavySnow", "snow", "snow"],
        77: ["snowGrains", "snow", "snow"],
        80: ["showers", "showers-day", "showers-night"],
        81: ["showers", "showers-day", "showers-night"],
        82: ["heavyShowers", "heavyrain", "heavyrain"],
        85: ["snowShowers", "snow", "snow"],
        86: ["snowShowers", "snow", "snow"],
        95: ["thunderstorm", "thunder", "thunder"],
        96: ["thunderHail", "thunder", "thunder"],
        99: ["thunderHail", "thunder", "thunder"]
    };

    var CONDITION_NAMES = {
        clear: "Clear",
        mostlyClear: "Mostly Clear",
        partlyCloudy: "Partly Cloudy",
        cloudy: "Cloudy",
        fog: "Fog",
        freezingFog: "Freezing Fog",
        lightDrizzle: "Light Drizzle",
        drizzle: "Drizzle",
        heavyDrizzle: "Heavy Drizzle",
        freezingDrizzle: "Freezing Drizzle",
        lightRain: "Light Rain",
        rain: "Rain",
        heavyRain: "Heavy Rain",
        freezingRain: "Freezing Rain",
        lightSnow: "Light Snow",
        snow: "Snow",
        heavySnow: "Heavy Snow",
        snowGrains: "Snow Grains",
        showers: "Showers",
        heavyShowers: "Heavy Showers",
        snowShowers: "Snow Showers",
        thunderstorm: "Thunderstorms",
        thunderHail: "Thunderstorms with Hail",
        sunny: "Sunny",
        windy: "Windy"
    };

    function codeInfo(code){
        return CODES[code] || CODES[Math.floor(code / 10) * 10] || CODES[3];
    }

    function conditionKey(code, isDay){
        var key = codeInfo(code)[0];
        if (key === "clear" && isDay){
            return "sunny";
        }
        return key;
    }

    function conditionName(code, isDay){
        var key = conditionKey(code, isDay);
        return tr("cond/" + key, CONDITION_NAMES[key] || key);
    }

    //Rain, drizzle, snow, showers or thunder
    function isWet(code){
        return code >= 51;
    }

    function isSnowy(code){
        return (code >= 71 && code <= 77) || code === 85 || code === 86;
    }

    /* ---------------------------------------------------------------
        Icons: one SVG sprite per document
    --------------------------------------------------------------- */
    var SPRITE_ID = "wxIconSprite";

    //The building blocks, coloured by the style of the <use> that draws them
    var CLOUD = '<circle cx="20" cy="40" r="9"/><circle cx="33" cy="31" r="13"/><circle cx="45" cy="39" r="10"/><rect x="11" y="39" width="44" height="10" rx="5"/>';
    var RAYS = (function(){
        var out = "";
        for (var i = 0; i < 8; i++){
            var a = i * Math.PI / 4;
            var x1 = 32 + Math.cos(a) * 17, y1 = 32 + Math.sin(a) * 17;
            var x2 = 32 + Math.cos(a) * 23, y2 = 32 + Math.sin(a) * 23;
            out += '<line x1="' + x1.toFixed(2) + '" y1="' + y1.toFixed(2) + '" x2="' + x2.toFixed(2) + '" y2="' + y2.toFixed(2) + '"/>';
        }
        return out;
    })();

    var SUN_STYLE = 'style="fill:var(--wx-sun,#ffd60a);stroke:var(--wx-sun,#ffd60a)"';
    var MOON_STYLE = 'style="fill:var(--wx-moon,#f2f2f7)"';
    var CLOUD_STYLE = 'style="fill:var(--wx-cloud,#ffffff)"';
    var CLOUD2_STYLE = 'style="fill:var(--wx-cloud2,#d8dde6)"';
    var RAIN_STYLE = 'style="stroke:var(--wx-rain,#5ac8fa)" stroke-width="3.6" stroke-linecap="round" fill="none"';
    var SNOW_STYLE = 'style="stroke:var(--wx-snow,#ffffff)" stroke-width="2.4" stroke-linecap="round" fill="none"';
    var LINE_STYLE = 'style="stroke:var(--wx-line,#ffffff)" stroke-width="3.6" stroke-linecap="round" fill="none"';

    //A cloud used in front of something else, cut out of it with a gap
    function cutMask(id, transform){
        return '<mask id="' + id + '" maskUnits="userSpaceOnUse" x="-10" y="-10" width="84" height="84">' +
            '<rect x="-10" y="-10" width="84" height="84" fill="#fff"/>' +
            '<g transform="' + transform + '" style="fill:#000;stroke:#000" stroke-width="6">' + CLOUD + '</g></mask>';
    }

    function sun(transform){
        return '<g transform="' + transform + '" ' + SUN_STYLE + '><circle cx="32" cy="32" r="12" stroke="none"/><g stroke-width="4" stroke-linecap="round">' + RAYS + '</g></g>';
    }

    function moonShape(transform, maskId){
        return '<g transform="' + transform + '"><mask id="' + maskId + '"><rect width="64" height="64" fill="#fff"/><circle cx="43" cy="22" r="15" fill="#000"/></mask>' +
            '<circle cx="31" cy="33" r="18" ' + MOON_STYLE + ' mask="url(#' + maskId + ')"/></g>';
    }

    function cloud(transform, style){
        return '<g transform="' + transform + '" ' + (style || CLOUD_STYLE) + '>' + CLOUD + '</g>';
    }

    function drops(points, style){
        var out = "";
        points.forEach(function(p){
            out += '<line x1="' + p[0] + '" y1="' + p[1] + '" x2="' + (p[0] - 2.5) + '" y2="' + (p[1] + p[2]) + '"/>';
        });
        return '<g ' + (style || RAIN_STYLE) + '>' + out + '</g>';
    }

    function flakes(points){
        var out = "";
        points.forEach(function(p){
            var x = p[0], y = p[1], r = 3.6;
            for (var i = 0; i < 3; i++){
                var a = i * Math.PI / 3 + Math.PI / 2;
                out += '<line x1="' + (x + Math.cos(a) * r).toFixed(2) + '" y1="' + (y + Math.sin(a) * r).toFixed(2) +
                    '" x2="' + (x - Math.cos(a) * r).toFixed(2) + '" y2="' + (y - Math.sin(a) * r).toFixed(2) + '"/>';
            }
        });
        return '<g ' + SNOW_STYLE + '>' + out + '</g>';
    }

    var UP_CLOUD = "translate(0 -7)";           //Cloud lifted to leave room for rain below
    var PARTLY_CLOUD = "translate(-2 6) scale(.9)";
    var MOSTLY_CLOUD = "translate(22 30) scale(.6)";

    function spriteMarkup(){
        var s = {};
        s["sun"] = sun("translate(0 0)");
        s["moon"] = moonShape("translate(0 0)", "wxm-moon");
        s["cloud"] = cloud("translate(0 -1)");
        s["partly-day"] = cutMask("wxm-pd", PARTLY_CLOUD) +
            '<g mask="url(#wxm-pd)">' + sun("translate(41 20) scale(.55) translate(-32 -32)") + '</g>' + cloud(PARTLY_CLOUD);
        s["partly-night"] = cutMask("wxm-pn", PARTLY_CLOUD) +
            '<g mask="url(#wxm-pn)">' + moonShape("translate(41 19) scale(.55) translate(-32 -32)", "wxm-pnm") + '</g>' + cloud(PARTLY_CLOUD);
        s["mostlyclear-day"] = cutMask("wxm-md", MOSTLY_CLOUD) +
            '<g mask="url(#wxm-md)">' + sun("translate(28 27) scale(.78) translate(-32 -32)") + '</g>' + cloud(MOSTLY_CLOUD);
        s["mostlyclear-night"] = cutMask("wxm-mn", MOSTLY_CLOUD) +
            '<g mask="url(#wxm-mn)">' + moonShape("translate(28 27) scale(.78) translate(-32 -32)", "wxm-mnm") + '</g>' + cloud(MOSTLY_CLOUD);
        s["fog"] = cloud("translate(0 -9)") +
            '<g ' + LINE_STYLE + '><line x1="12" y1="48" x2="52" y2="48"/><line x1="18" y1="56" x2="46" y2="56"/></g>';
        s["drizzle"] = cloud(UP_CLOUD) + drops([[22, 49, 4], [32, 51, 4], [42, 49, 4]]);
        s["rain"] = cloud(UP_CLOUD) + drops([[22, 47, 8], [32, 50, 8], [42, 47, 8]]);
        s["heavyrain"] = cloud(UP_CLOUD, CLOUD2_STYLE) + drops([[17, 47, 9], [25, 50, 9], [33, 47, 9], [41, 50, 9], [49, 47, 9]]);
        s["showers-day"] = cutMask("wxm-sd", "translate(-2 -2) scale(.9)") +
            '<g mask="url(#wxm-sd)">' + sun("translate(42 14) scale(.5) translate(-32 -32)") + '</g>' +
            cloud("translate(-2 -2) scale(.9)") + drops([[20, 47, 7], [30, 50, 7], [40, 47, 7]]);
        s["showers-night"] = cutMask("wxm-sn", "translate(-2 -2) scale(.9)") +
            '<g mask="url(#wxm-sn)">' + moonShape("translate(42 13) scale(.5) translate(-32 -32)", "wxm-snm") + '</g>' +
            cloud("translate(-2 -2) scale(.9)") + drops([[20, 47, 7], [30, 50, 7], [40, 47, 7]]);
        s["sleet"] = cloud(UP_CLOUD) + drops([[23, 47, 8]]) + flakes([[33, 53]]) + drops([[44, 47, 8]]);
        s["snow"] = cloud(UP_CLOUD) + flakes([[21, 51], [32, 55], [43, 51]]);
        s["thunder"] = cloud(UP_CLOUD, CLOUD2_STYLE) +
            '<path d="M34 40 L25 52 H32 L28 62 L41 47 H34 L38 40 Z" style="fill:var(--wx-bolt,#ffd60a)"/>' +
            drops([[18, 47, 7], [48, 47, 7]]);
        s["wind"] = '<g ' + LINE_STYLE + '><path d="M8 26 H38 a6 6 0 1 0 -6 -6"/><path d="M8 36 H48 a6 6 0 1 1 -6 6"/><path d="M8 46 H28"/></g>';
        var horizon = '<line x1="8" y1="46" x2="56" y2="46" ' + LINE_STYLE + '/>';
        var halfSun = '<clipPath id="wxc-horizon"><rect x="0" y="0" width="64" height="43"/></clipPath>' +
            '<g clip-path="url(#wxc-horizon)">' + sun("translate(32 46) scale(.62) translate(-32 -32)") + '</g>';
        s["sunrise"] = halfSun + horizon + '<g ' + LINE_STYLE + ' stroke-width="3"><path d="M32 18 V4 M26 10 L32 4 L38 10"/></g>';
        s["sunset"] = halfSun.replace(/wxc-horizon/g, "wxc-horizon2") + horizon +
            '<g ' + LINE_STYLE + ' stroke-width="3"><path d="M32 4 V18 M26 12 L32 18 L38 12"/></g>';

        var out = '<svg xmlns="http://www.w3.org/2000/svg" id="' + SPRITE_ID + '" aria-hidden="true" ' +
            'style="position:absolute;width:0;height:0;overflow:hidden" focusable="false">';
        Object.keys(s).forEach(function(name){
            out += '<symbol id="wxi-' + name + '" viewBox="0 0 64 64" overflow="visible">' + s[name] + '</symbol>';
        });
        return out + '</svg>';
    }

    function ensureSprite(doc){
        doc = doc || document;
        if (doc.getElementById(SPRITE_ID)){
            return;
        }
        var holder = doc.createElement("div");
        holder.innerHTML = spriteMarkup();
        doc.body.insertBefore(holder.firstChild, doc.body.firstChild);
    }

    function iconName(code, isDay, windy){
        var info = codeInfo(code);
        if (windy && code <= 3){
            return "wind";
        }
        return isDay === false || isDay === 0 ? info[2] : info[1];
    }

    function iconSVG(name, cls){
        return '<svg class="wxi ' + (cls || "") + '" viewBox="0 0 64 64" aria-hidden="true"><use href="#wxi-' + name + '"></use></svg>';
    }

    function icon(code, isDay, cls, windy){
        return iconSVG(iconName(code, isDay, windy), cls);
    }

    /* ---------------------------------------------------------------
        Units
    --------------------------------------------------------------- */
    function defaultUnits(){
        var l = lang().toLowerCase();
        var imperial = (l === "en-us" || l === "en-lr" || l === "my-mm");
        return {
            temp: imperial ? "f" : "c",
            wind: imperial ? "mph" : "kmh",
            precip: imperial ? "in" : "mm",
            pressure: imperial ? "inhg" : "hpa",
            distance: imperial ? "mi" : "km"
        };
    }

    var units = defaultUnits();

    function setUnits(u){
        var d = defaultUnits();
        units = {};
        Object.keys(d).forEach(function(k){
            units[k] = (u && u[k]) ? u[k] : d[k];
        });
    }

    function getUnits(){
        return Object.assign({}, units);
    }

    var UNIT_LABELS = {
        kmh: "km/h", mph: "mph", ms: "m/s", kn: "kn", bft: "Bft",
        mm: "mm", in: "in", hpa: "hPa", inhg: "inHg", mmhg: "mmHg", km: "km", mi: "mi"
    };

    function unitLabel(u){
        return tr("unit/" + u, UNIT_LABELS[u] || u);
    }

    function tempValue(c){
        if (c === null || c === undefined || isNaN(c)){
            return null;
        }
        return units.temp === "f" ? c * 9 / 5 + 32 : c;
    }

    //"25°"
    function temp(c){
        var v = tempValue(c);
        return v === null ? "--" : Math.round(v) + "°";
    }

    var BEAUFORT = [1, 6, 12, 20, 29, 39, 50, 62, 75, 89, 103, 118];

    function beaufort(kmh){
        for (var i = 0; i < BEAUFORT.length; i++){
            if (kmh < BEAUFORT[i]){
                return i;
            }
        }
        return 12;
    }

    function windValue(kmh){
        if (kmh === null || kmh === undefined || isNaN(kmh)){
            return null;
        }
        switch (units.wind){
            case "mph": return kmh / 1.609344;
            case "ms": return kmh / 3.6;
            case "kn": return kmh / 1.852;
            case "bft": return beaufort(kmh);
        }
        return kmh;
    }

    //{value: "19", unit: "km/h"}
    function windParts(kmh){
        var v = windValue(kmh);
        return {value: v === null ? "--" : String(Math.round(v)), unit: unitLabel(units.wind)};
    }

    function wind(kmh){
        var p = windParts(kmh);
        return fmt(tr("unit/pattern", "{value} {unit}"), p);
    }

    //Gusts are always written in a speed, Beaufort is for the wind itself
    function gust(kmh){
        if (units.wind !== "bft"){
            return wind(kmh);
        }
        var u = defaultUnits().wind;
        var v = u === "mph" ? kmh / 1.609344 : kmh;
        return fmt(tr("unit/pattern", "{value} {unit}"), {value: Math.round(v), unit: unitLabel(u)});
    }

    function precipValue(mm){
        return units.precip === "in" ? mm / 25.4 : mm;
    }

    function precip(mm){
        var v = precipValue(mm || 0);
        var text = units.precip === "in" ? (v > 0 && v < 0.01 ? "<0.01" : v.toFixed(v >= 10 ? 1 : 2).replace(/\.?0+$/, "") || "0")
            : (v > 0 && v < 1 ? "<1" : String(Math.round(v)));
        return {value: text, unit: unitLabel(units.precip)};
    }

    function pressureValue(hpa){
        if (units.pressure === "inhg"){ return hpa * 0.0295300; }
        if (units.pressure === "mmhg"){ return hpa * 0.750062; }
        return hpa;
    }

    function pressure(hpa){
        var v = pressureValue(hpa);
        var text = units.pressure === "inhg" ? v.toFixed(2) : Math.round(v).toLocaleString(lang());
        return {value: text, unit: unitLabel(units.pressure)};
    }

    function distanceValue(m){
        return units.distance === "mi" ? m / 1609.344 : m / 1000;
    }

    function distance(m){
        var v = distanceValue(m);
        return {value: v < 10 ? String(Math.round(v * 10) / 10) : String(Math.round(v)), unit: unitLabel(units.distance)};
    }

    /* ---------------------------------------------------------------
        Time formatting (wall clock milliseconds, see the header)
    --------------------------------------------------------------- */
    function parseLocal(text){
        //"2026-12-13T13:00" or "2026-12-13"
        var m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(text || "");
        if (!m){
            return NaN;
        }
        return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0));
    }

    function format(ms, options){
        var o = Object.assign({timeZone: "UTC"}, options);
        try {
            return new Intl.DateTimeFormat(lang(), o).format(new Date(ms));
        } catch (e) {
            return new Intl.DateTimeFormat("en-US", o).format(new Date(ms));
        }
    }

    function fmtHour(ms){
        return format(ms, {hour: "numeric"});
    }

    function fmtTime(ms){
        return format(ms, {hour: "numeric", minute: "2-digit"});
    }

    function fmtWeekday(ms, style){
        return format(ms, {weekday: style || "short"});
    }

    function fmtDate(ms, options){
        return format(ms, options || {year: "numeric", month: "long", day: "numeric", weekday: "long"});
    }

    function dayStart(ms){
        return Math.floor(ms / 86400000) * 86400000;
    }

    /* ---------------------------------------------------------------
        Colours
    --------------------------------------------------------------- */
    var TEMP_STOPS = [
        [-15, [94, 92, 230]], [-5, [90, 140, 255]], [3, [100, 210, 255]], [10, [99, 230, 190]],
        [17, [170, 225, 90]], [22, [255, 214, 10]], [28, [255, 159, 10]], [35, [255, 69, 58]]
    ];

    function tempColor(c){
        if (c <= TEMP_STOPS[0][0]){ return "rgb(" + TEMP_STOPS[0][1].join(",") + ")"; }
        for (var i = 1; i < TEMP_STOPS.length; i++){
            if (c <= TEMP_STOPS[i][0]){
                var a = TEMP_STOPS[i - 1], b = TEMP_STOPS[i];
                var t = (c - a[0]) / (b[0] - a[0]);
                var rgb = a[1].map(function(v, j){ return Math.round(v + (b[1][j] - v) * t); });
                return "rgb(" + rgb.join(",") + ")";
            }
        }
        return "rgb(" + TEMP_STOPS[TEMP_STOPS.length - 1][1].join(",") + ")";
    }

    //Background family of a condition: the app and the widget style these
    function skyKey(code, isDay){
        var night = (isDay === false || isDay === 0);
        if (code >= 95){ return "thunder"; }
        if (isSnowy(code)){ return night ? "snow-night" : "snow"; }
        if (code >= 51){ return night ? "rain-night" : "rain"; }
        if (code === 45 || code === 48){ return night ? "fog-night" : "fog"; }
        if (code === 3){ return night ? "cloudy-night" : "cloudy"; }
        if (code === 2){ return night ? "partly-night" : "partly"; }
        return night ? "clear-night" : "clear";
    }

    /* ---------------------------------------------------------------
        Model
    --------------------------------------------------------------- */
    function pick(arr, i){
        return (arr && arr[i] !== undefined) ? arr[i] : null;
    }

    function buildModel(env){
        var f = env.forecast;
        var h = f.hourly, d = f.daily, c = f.current || {};
        var offset = (f.utc_offset_seconds || 0) * 1000;
        var hours = h.time.map(function(t, i){
            return {
                t: parseLocal(t),
                temp: pick(h.temperature_2m, i),
                feels: pick(h.apparent_temperature, i),
                hum: pick(h.relative_humidity_2m, i),
                dew: pick(h.dew_point_2m, i),
                pop: pick(h.precipitation_probability, i),
                precip: pick(h.precipitation, i),
                code: pick(h.weather_code, i),
                pressure: pick(h.pressure_msl, i),
                vis: pick(h.visibility, i),
                wind: pick(h.wind_speed_10m, i),
                windDir: pick(h.wind_direction_10m, i),
                gust: pick(h.wind_gusts_10m, i),
                uv: pick(h.uv_index, i),
                isDay: pick(h.is_day, i) === 1
            };
        });
        var days = d.time.map(function(t, i){
            return {
                t: parseLocal(t),
                code: pick(d.weather_code, i),
                max: pick(d.temperature_2m_max, i),
                min: pick(d.temperature_2m_min, i),
                feelsMax: pick(d.apparent_temperature_max, i),
                feelsMin: pick(d.apparent_temperature_min, i),
                sunrise: parseLocal(pick(d.sunrise, i)),
                sunset: parseLocal(pick(d.sunset, i)),
                uvMax: pick(d.uv_index_max, i),
                precipSum: pick(d.precipitation_sum, i),
                popMax: pick(d.precipitation_probability_max, i),
                windMax: pick(d.wind_speed_10m_max, i),
                gustMax: pick(d.wind_gusts_10m_max, i),
                windDir: pick(d.wind_direction_10m_dominant, i)
            };
        });
        days.forEach(function(day){
            day.windy = day.windMax !== null && day.windMax >= 40;
        });

        var air = null;
        if (env.air && env.air.current){
            var ah = env.air.hourly || {time: [], us_aqi: []};
            air = {
                aqi: env.air.current.us_aqi,
                pm25: env.air.current.pm2_5,
                pm10: env.air.current.pm10,
                hours: (ah.time || []).map(function(t, i){
                    return {t: parseLocal(t), aqi: pick(ah.us_aqi, i)};
                })
            };
        }

        var model = {
            offset: offset,
            timezone: f.timezone || "",
            elevation: f.elevation,
            lat: f.latitude,
            lon: f.longitude,
            fetched: env.fetched,
            stale: !!env.stale,
            hours: hours,
            days: days,
            air: air,
            current: {
                temp: c.temperature_2m,
                feels: c.apparent_temperature,
                hum: c.relative_humidity_2m,
                dew: c.dew_point_2m,
                code: c.weather_code,
                isDay: c.is_day === 1,
                precip: c.precipitation,
                pressure: c.pressure_msl,
                vis: c.visibility,
                wind: c.wind_speed_10m,
                windDir: c.wind_direction_10m,
                gust: c.wind_gusts_10m,
                uv: c.uv_index,
                cloud: c.cloud_cover
            }
        };
        return model;
    }

    //The wall clock time of the place right now
    function nowAt(model){
        return Date.now() + model.offset;
    }

    //Index of the hour holding the wall clock time ms
    function hourIndex(model, ms){
        var hrs = model.hours;
        for (var i = hrs.length - 1; i >= 0; i--){
            if (hrs[i].t <= ms){
                return i;
            }
        }
        return 0;
    }

    function dayIndex(model, ms){
        var start = dayStart(ms);
        for (var i = 0; i < model.days.length; i++){
            if (model.days[i].t === start){
                return i;
            }
        }
        return 0;
    }

    //The hours of one day (24 entries, or fewer at the end of the forecast)
    function hoursOfDay(model, dayMs){
        return model.hours.filter(function(h){
            return h.t >= dayMs && h.t < dayMs + 86400000;
        });
    }

    /* ---------------------------------------------------------------
        Backend
    --------------------------------------------------------------- */
    function agi(script, data){
        return new Promise(function(resolve, reject){
            ao_module_agirun("Weather/backend/" + script, data || {}, function(reply){
                if (typeof reply === "string"){
                    try {
                        reply = JSON.parse(reply);
                    } catch (e) {
                        reject(new Error("bad reply"));
                        return;
                    }
                }
                if (!reply || reply.ok === false){
                    reject(new Error(reply && reply.error ? reply.error : "request failed"));
                    return;
                }
                resolve(reply);
            }, function(xhr){
                reject(new Error("HTTP " + (xhr && xhr.status)));
            }, 45000);
        });
    }

    function fetchForecast(place, force){
        return agi("forecast.agi", {lat: place.lat, lon: place.lon, refresh: force ? "true" : "false"});
    }

    function loadPrefs(){
        return agi("places.agi", {op: "get"});
    }

    function savePrefs(prefs){
        return agi("places.agi", {op: "save", data: JSON.stringify(prefs)});
    }

    function search(query){
        return agi("search.agi", {q: query, lang: lang().split("-")[0]});
    }

    //A city name guessed from the browser's time zone, e.g. "Asia/Taipei" -> "Taipei"
    function timeZoneCity(){
        try {
            var tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
            var part = tz.split("/").pop();
            if (!part || /^(UTC|GMT|Etc)/i.test(tz)){
                return "";
            }
            return part.replace(/_/g, " ");
        } catch (e) {
            return "";
        }
    }

    return {
        setLocale: setLocale,
        tr: tr,
        fmt: fmt,
        lang: lang,
        isChinese: isChinese,
        codeInfo: codeInfo,
        conditionKey: conditionKey,
        conditionName: conditionName,
        isWet: isWet,
        isSnowy: isSnowy,
        ensureSprite: ensureSprite,
        iconName: iconName,
        iconSVG: iconSVG,
        icon: icon,
        defaultUnits: defaultUnits,
        setUnits: setUnits,
        getUnits: getUnits,
        unitLabel: unitLabel,
        tempValue: tempValue,
        temp: temp,
        beaufort: beaufort,
        windValue: windValue,
        windParts: windParts,
        wind: wind,
        gust: gust,
        precipValue: precipValue,
        precip: precip,
        pressureValue: pressureValue,
        pressure: pressure,
        distanceValue: distanceValue,
        distance: distance,
        parseLocal: parseLocal,
        format: format,
        fmtHour: fmtHour,
        fmtTime: fmtTime,
        fmtWeekday: fmtWeekday,
        fmtDate: fmtDate,
        dayStart: dayStart,
        tempColor: tempColor,
        skyKey: skyKey,
        buildModel: buildModel,
        nowAt: nowAt,
        hourIndex: hourIndex,
        dayIndex: dayIndex,
        hoursOfDay: hoursOfDay,
        fetchForecast: fetchForecast,
        loadPrefs: loadPrefs,
        savePrefs: savePrefs,
        search: search,
        timeZoneCity: timeZoneCity
    };
})();
