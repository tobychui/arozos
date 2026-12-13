/*
    Weather - backend helpers, loaded with includes("common.js")

    Storage: the system database table "weather" (created by init.agi).
        cache/<lat>,<lon>   forecast of a place, shared by every user
        geo/<lang>/<query>  geocoding search results
        user/<username>     a user's places and units
        index               {key: expiry} of the cache and geo entries,
                            used to delete entries nobody asked for again

    Only defines functions and constants: running it on its own does
    nothing.
*/

var WX_TABLE = "weather";
var WX_INDEX_KEY = "index";
var WX_INDEX_MAX = 400;          //Most cache + geo entries kept at once

function wxEnsureTable(){
    if (!DBTableExists(WX_TABLE)){
        newDBTableIfNotExists(WX_TABLE);
    }
}

//A POST parameter as a string, or the fallback when it was not sent
function wxParam(value, fallback){
    if (typeof value === "undefined" || value === null){
        return fallback;
    }
    return String(value);
}

function wxRead(key){
    var raw = readDBItem(WX_TABLE, key);
    if (raw === false || raw === "" || raw === undefined){
        return null;
    }
    try {
        return JSON.parse(raw);
    } catch (e) {
        return null;
    }
}

function wxWrite(key, value){
    writeDBItem(WX_TABLE, key, JSON.stringify(value));
}

function wxDelete(key){
    try {
        deleteDBItem(WX_TABLE, key);
    } catch (e) {}
}

/*
    Remember when a cache entry may be deleted, and delete the ones whose
    time has passed (and the oldest, past WX_INDEX_MAX entries). Two scripts
    writing at once may lose one index update; the entry is then only kept
    until it is written again, which is harmless.
*/
function wxIndexTouch(key, expiresAt){
    var index = wxRead(WX_INDEX_KEY) || {};
    var now = Date.now();
    index[key] = expiresAt;
    var keys = Object.keys(index);
    keys.forEach(function(k){
        if (index[k] < now && k !== key){
            wxDelete(k);
            delete index[k];
        }
    });
    keys = Object.keys(index);
    if (keys.length > WX_INDEX_MAX){
        keys.sort(function(a, b){ return index[a] - index[b]; });
        keys.slice(0, keys.length - WX_INDEX_MAX).forEach(function(k){
            if (k !== key){
                wxDelete(k);
                delete index[k];
            }
        });
    }
    wxWrite(WX_INDEX_KEY, index);
}

//Coordinates rounded to two decimals (about 1 km), the key of a place
function wxRound(value){
    return (Math.round(value * 100) / 100).toFixed(2);
}

function wxValidCoordinates(lat, lon){
    return isFinite(lat) && isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

//GET a JSON document; throws with a short reason when it cannot be had
function wxFetchJSON(url){
    var resp = http.request({
        url: url,
        method: "GET",
        headers: {"Accept": "application/json"},
        timeout: 20
    });
    if (!resp.ok){
        var reason = "HTTP " + resp.status;
        try {
            var body = JSON.parse(resp.body);
            if (body && body.reason){
                reason += ": " + body.reason;
            }
        } catch (e) {}
        throw new Error(reason);
    }
    return JSON.parse(resp.body);
}

//The short language codes Open-Meteo's geocoding accepts
function wxLanguage(value){
    var lang = String(value || "en").toLowerCase().split("-")[0];
    if (!/^[a-z]{2}$/.test(lang)){
        return "en";
    }
    return lang;
}
