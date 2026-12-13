/*
    Weather - sun and moon

    Open-Meteo gives sunrise and sunset but nothing about the moon, so the
    moon tile and the sun details are computed here with the usual low
    precision formulas (good to a few minutes, which is all a weather app
    needs). One global, WxAstro. Times in and out are real epoch
    milliseconds unless a name says "wall" (the wall clock time of the
    place, see weathercore.js).
*/
var WxAstro = (function(){
    "use strict";

    var RAD = Math.PI / 180;
    var DAY_MS = 86400000;
    var J2000 = 2451545;
    var OBLIQUITY = 23.4397 * RAD;
    var SYNODIC = 29.530588853;
    //A new moon: 2000-01-06 18:14 UTC
    var NEW_MOON_EPOCH = Date.UTC(2000, 0, 6, 18, 14);

    function daysSinceJ2000(ms){
        return ms / DAY_MS + 2440587.5 - J2000;
    }

    function rightAscension(l, b){
        return Math.atan2(Math.sin(l) * Math.cos(OBLIQUITY) - Math.tan(b) * Math.sin(OBLIQUITY), Math.cos(l));
    }

    function declination(l, b){
        return Math.asin(Math.sin(b) * Math.cos(OBLIQUITY) + Math.cos(b) * Math.sin(OBLIQUITY) * Math.sin(l));
    }

    function altitude(hourAngle, lat, dec){
        return Math.asin(Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(hourAngle));
    }

    function siderealTime(d, lon){
        return (280.16 + 360.9856235 * d) * RAD + lon;
    }

    function sunCoords(d){
        var m = (357.5291 + 0.98560028 * d) * RAD;
        var c = (1.9148 * Math.sin(m) + 0.02 * Math.sin(2 * m) + 0.0003 * Math.sin(3 * m)) * RAD;
        var l = m + c + 102.9372 * RAD + Math.PI;
        return {ra: rightAscension(l, 0), dec: declination(l, 0)};
    }

    function moonCoords(d){
        var L = (218.316 + 13.176396 * d) * RAD;
        var M = (134.963 + 13.064993 * d) * RAD;
        var F = (93.272 + 13.229350 * d) * RAD;
        var l = L + 6.289 * RAD * Math.sin(M);
        var b = 5.128 * RAD * Math.sin(F);
        return {ra: rightAscension(l, b), dec: declination(l, b)};
    }

    //Altitude of the sun in degrees at epoch ms
    function sunAltitude(ms, lat, lon){
        var d = daysSinceJ2000(ms);
        var c = sunCoords(d);
        var h = siderealTime(d, lon * RAD) - c.ra;
        return altitude(h, lat * RAD, c.dec) / RAD;
    }

    function moonAltitude(ms, lat, lon){
        var d = daysSinceJ2000(ms);
        var c = moonCoords(d);
        var h = siderealTime(d, lon * RAD) - c.ra;
        return altitude(h, lat * RAD, c.dec) / RAD;
    }

    /*
        Times in [startMs, startMs + 24 h) when fn(ms) crosses the given
        altitude, found in 10 minute steps and interpolated.
        {up: ms|null, down: ms|null}
    */
    function crossings(fn, startMs, threshold){
        var step = 10 * 60000;
        var out = {up: null, down: null};
        var prev = fn(startMs) - threshold;
        for (var t = startMs + step; t <= startMs + DAY_MS; t += step){
            var cur = fn(t) - threshold;
            if ((prev < 0) !== (cur < 0)){
                var at = t - step + step * (prev / (prev - cur));
                if (cur > 0 && out.up === null){
                    out.up = at;
                } else if (cur < 0 && out.down === null){
                    out.down = at;
                }
            }
            prev = cur;
        }
        return out;
    }

    /*
        Moon rise and set on the wall clock day starting at dayWall, as
        wall clock times (null when it does not happen that day).
    */
    function moonTimes(dayWall, offset, lat, lon){
        var start = dayWall - offset;
        var c = crossings(function(ms){ return moonAltitude(ms, lat, lon); }, start, 0.133);
        return {
            rise: c.up === null ? null : c.up + offset,
            set: c.down === null ? null : c.down + offset
        };
    }

    //Civil twilight (sun 6 degrees below the horizon) as wall clock times
    function twilight(dayWall, offset, lat, lon){
        var start = dayWall - offset;
        var c = crossings(function(ms){ return sunAltitude(ms, lat, lon); }, start, -6);
        return {
            dawn: c.up === null ? null : c.up + offset,
            dusk: c.down === null ? null : c.down + offset
        };
    }

    /*
        Moon phase at epoch ms:
            phase         0 new, 0.25 first quarter, 0.5 full, 0.75 last quarter
            illumination  lit fraction of the disc, 0 to 1
            age           days since the last new moon
            key           one of the eight phase names below
    */
    var PHASE_KEYS = ["new", "waxingCrescent", "firstQuarter", "waxingGibbous", "full", "waningGibbous", "lastQuarter", "waningCrescent"];

    function moonPhase(ms){
        var age = ((ms - NEW_MOON_EPOCH) / DAY_MS) % SYNODIC;
        if (age < 0){
            age += SYNODIC;
        }
        var phase = age / SYNODIC;
        var illumination = (1 - Math.cos(2 * Math.PI * phase)) / 2;
        var key;
        if (age < 1 || age > SYNODIC - 1){
            key = "new";
        } else if (Math.abs(age - SYNODIC / 4) < 1){
            key = "firstQuarter";
        } else if (Math.abs(age - SYNODIC / 2) < 1){
            key = "full";
        } else if (Math.abs(age - SYNODIC * 3 / 4) < 1){
            key = "lastQuarter";
        } else if (phase < 0.25){
            key = "waxingCrescent";
        } else if (phase < 0.5){
            key = "waxingGibbous";
        } else if (phase < 0.75){
            key = "waningGibbous";
        } else {
            key = "waningCrescent";
        }
        return {phase: phase, illumination: illumination, age: age, key: key};
    }

    //The next time (epoch ms, after ms) the moon reaches the given phase
    function nextPhase(ms, target){
        var p = moonPhase(ms).phase;
        var delta = target - p;
        if (delta <= 0.01){
            delta += 1;
        }
        return ms + delta * SYNODIC * DAY_MS;
    }

    /*
        The moon drawn at a phase: a dark disc and the lit part, lit on the
        right while waxing (north of the equator; mirrored south of it).
    */
    function moonSVG(phase, size, southern, cls){
        var r = 50, cx = 50, cy = 50;
        var p = phase % 1;
        var waxing = p < 0.5;
        var rx = Math.abs(Math.cos(2 * Math.PI * p)) * r;
        var crescent = (p < 0.25 || p > 0.75);
        var outerSweep = waxing ? 1 : 0;
        var termSweep = waxing ? (crescent ? 0 : 1) : (crescent ? 1 : 0);
        var lit = "";
        if (p > 0.01 && p < 0.99){
            lit = '<path class="moon-lit" d="M' + cx + ' ' + (cy - r) + ' A' + r + ' ' + r + ' 0 0 ' + outerSweep + ' ' + cx + ' ' + (cy + r) +
                ' A' + rx.toFixed(2) + ' ' + r + ' 0 0 ' + termSweep + ' ' + cx + ' ' + (cy - r) + 'Z"/>';
        }
        var flip = southern ? ' transform="translate(100 0) scale(-1 1)"' : "";
        return '<svg class="moon-svg ' + (cls || "") + '" viewBox="0 0 100 100" width="' + size + '" height="' + size + '" aria-hidden="true">' +
            '<defs><radialGradient id="moonShade' + size + '" cx="40%" cy="38%" r="70%"><stop offset="0" stop-color="#f4f4f6"/><stop offset="1" stop-color="#b9bcc4"/></radialGradient></defs>' +
            '<circle class="moon-dark" cx="50" cy="50" r="50"/>' +
            '<g' + flip + ' fill="url(#moonShade' + size + ')">' + lit + '</g>' +
            '<g class="moon-craters" fill="#000" opacity=".07"><circle cx="34" cy="38" r="9"/><circle cx="62" cy="30" r="6"/><circle cx="58" cy="64" r="11"/><circle cx="30" cy="68" r="5"/></g>' +
            '</svg>';
    }

    return {
        sunAltitude: sunAltitude,
        moonAltitude: moonAltitude,
        moonTimes: moonTimes,
        twilight: twilight,
        moonPhase: moonPhase,
        nextPhase: nextPhase,
        moonSVG: moonSVG,
        PHASE_KEYS: PHASE_KEYS
    };
})();
