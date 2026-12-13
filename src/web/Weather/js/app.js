/*
    Weather - app

    State lives in `state` below; every change ends in one of the render
    functions, which draw from it:

        renderList()     the place cards of the sidebar (list sheet on phones)
        renderMain()     sky, hero, hourly card, 10 day card and tiles of the
                         place on screen
        renderDetail()   the detail view of a card, inside this window: a pane
                         beside the cards when there is room (#main.wide),
                         otherwise a sheet over them

    Places: the user's saved places (backend/places.agi) and, when the
    browser can tell (secure pages only), "My Location" first. A place
    picked in the search is previewed first and only saved with Add.
    Forecasts come from backend/forecast.agi, which caches them on the
    server; the refresh button asks it to fetch a new copy.
*/
(function(){
    "use strict";

    var C = WeatherCore;
    var AUTO_RELOAD = 10 * 60 * 1000;   //Ask the backend again (it answers from its cache until the copy expires)

    function $id(id){ return document.getElementById(id); }
    function tr(key, fallback){ return C.tr(key, fallback); }
    function fmt(key, fallback, values){ return C.fmt(tr(key, fallback), values); }

    function esc(text){
        return String(text === undefined || text === null ? "" : text)
            .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    }

    var state = {
        prefs: {places: [], units: {}, useLocation: true, lastLocation: null, saved: false},
        current: null,          //"My Location"
        selected: 0,            //Index into places()
        preview: null,          //A search result on screen, not saved yet
        data: {},               //place id -> {model, loading, error}
        editing: false,
        detail: null,           //{type, day}
        detailFeels: false,     //Conditions detail shows "feels like"
        charts: [],
        skyKey: "",
        searchSeq: 0,
        searchResults: [],
        searchActive: -1
    };

    var LOCATION_ARROW = '<svg viewBox="0 0 12 12" fill="currentColor"><path d="M11 1 1 5.3l4.4 1.3L6.7 11z"/></svg>';

    //Small icons in the card headers
    var HEAD = {
        hourly: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="6"/><path d="M8 4.5V8l2.5 1.5"/></svg>',
        daily: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="3" width="12" height="11" rx="2"/><path d="M2 6.5h12M5.5 1.5v3M10.5 1.5v3" stroke-linecap="round"/></svg>',
        uv: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1"/></svg>',
        sun: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M1.5 12.5h13M4.5 12.5a3.5 3.5 0 0 1 7 0M8 3v3M6 5l2-2 2 2"/></svg>',
        wind: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M1.5 6H10a2 2 0 1 0-2-2M1.5 9.5h11a2 2 0 1 1-2 2M1.5 12.5H6"/></svg>',
        precip: '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M8 1.5C6 4.5 3.8 7 3.8 9.8a4.2 4.2 0 0 0 8.4 0C12.2 7 10 4.5 8 1.5z"/></svg>',
        feels: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M6.5 9.5V3a1.5 1.5 0 0 1 3 0v6.5a3 3 0 1 1-3 0z"/><path d="M8 7v4"/></svg>',
        moon: '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zm0 1.6v9.8a4.9 4.9 0 0 1 0-9.8z"/></svg>',
        visibility: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/></svg>',
        humidity: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2 6c1.5-1 3-1 4.5 0s3 1 4.5 0 2.5-.8 3-.4M2 10c1.5-1 3-1 4.5 0s3 1 4.5 0 2.5-.8 3-.4"/></svg>',
        pressure: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="6.2"/><path d="M8 8l2.8-2.8M8 3.5v1M3.5 8h1M12.5 8h-1"/></svg>',
        aqi: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2 5h7.5a2 2 0 1 0-2-2M2 8h11M2 11h6.5a2 2 0 1 1-2 2"/></svg>',
        conditions: '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M4.5 13h7a3 3 0 0 0 .4-6A4 4 0 0 0 4.3 6.4 3.3 3.3 0 0 0 4.5 13z"/></svg>'
    };

    var DETAIL_TYPES = ["conditions", "uv", "wind", "precip", "feels", "humidity", "visibility", "pressure", "sun", "moon", "aqi"];
    var DETAIL_NAMES = {
        conditions: "Conditions", uv: "UV Index", wind: "Wind", precip: "Precipitation", feels: "Feels Like",
        humidity: "Humidity", visibility: "Visibility", pressure: "Pressure", sun: "Sunrise & Sunset",
        moon: "Moon", aqi: "Air Quality"
    };

    function detailName(type){
        return tr("detail/" + type, DETAIL_NAMES[type]);
    }

    /* ===============================================================
        Places
    =============================================================== */
    function places(){
        return (state.current ? [state.current] : []).concat(state.prefs.places);
    }

    function placeId(p){
        return p.current ? "current" : p.id;
    }

    function onScreen(){
        if (state.preview){
            return state.preview;
        }
        var list = places();
        if (!list.length){
            return null;
        }
        if (state.selected >= list.length){
            state.selected = list.length - 1;
        }
        return list[Math.max(0, state.selected)];
    }

    function sameSpot(a, b){
        return Math.abs(a.lat - b.lat) < 0.02 && Math.abs(a.lon - b.lon) < 0.02;
    }

    function placeSubtitle(p){
        return [p.admin1, p.country].filter(function(s){ return s && s !== p.name; }).join(", ");
    }

    function savePrefs(){
        var out = {
            places: state.prefs.places,
            units: state.prefs.units,
            useLocation: state.prefs.useLocation
        };
        if (state.current){
            out.lastLocation = {lat: state.current.lat, lon: state.current.lon};
        }
        return C.savePrefs(out).then(function(){
            state.prefs.saved = true;
        }).catch(function(e){
            toast(tr("msg/saveFailed", "Could not save your places") + " (" + e.message + ")");
        });
    }

    function loadPlace(p, force){
        var id = placeId(p);
        var entry = state.data[id] || {};
        entry.loading = true;
        state.data[id] = entry;
        return C.fetchForecast(p, force).then(function(env){
            state.data[id] = {model: C.buildModel(env), loading: false, error: null};
        }).catch(function(e){
            state.data[id] = {model: entry.model || null, loading: false, error: e.message || String(e)};
        }).then(function(){
            renderList();
            var shown = onScreen();
            if (shown && placeId(shown) === id){
                renderMain();
            }
        });
    }

    function loadAll(force){
        var list = places();
        if (state.preview){
            list = list.concat([state.preview]);
        }
        return Promise.all(list.map(function(p){ return loadPlace(p, force); }));
    }

    function locate(){
        if (!state.prefs.useLocation || !navigator.geolocation || !window.isSecureContext){
            return Promise.resolve(null);
        }
        return new Promise(function(resolve){
            var done = false;
            var timer = setTimeout(function(){
                if (!done){ done = true; resolve(null); }
            }, 12000);
            navigator.geolocation.getCurrentPosition(function(pos){
                if (done){ return; }
                done = true;
                clearTimeout(timer);
                resolve({lat: pos.coords.latitude, lon: pos.coords.longitude});
            }, function(){
                if (done){ return; }
                done = true;
                clearTimeout(timer);
                resolve(null);
            }, {timeout: 10000, maximumAge: 30 * 60 * 1000});
        });
    }

    function setCurrent(pos){
        if (!pos){
            if (state.current){
                state.current = null;
                state.selected = Math.max(0, state.selected - 1);
            }
            return false;
        }
        var moved = !state.current || !sameSpot(state.current, pos);
        state.current = {id: "current", current: true, name: tr("loc/my", "My Location"), lat: pos.lat, lon: pos.lon};
        return moved;
    }

    //A first place for a new user: the city of the browser's time zone
    function firstRunPlace(){
        var city = C.timeZoneCity();
        if (!city){
            return Promise.resolve(null);
        }
        return C.search(city).then(function(reply){
            var r = (reply.results || [])[0];
            if (!r){
                return null;
            }
            return {id: r.id, name: r.name, admin1: r.admin1, country: r.country, lat: r.lat, lon: r.lon, timezone: r.timezone};
        }).catch(function(){ return null; });
    }

    /* ===============================================================
        Sidebar: the place list
    =============================================================== */
    function renderList(){
        var list = places();
        var box = $id("placeList");
        if (!list.length){
            box.innerHTML = '<div class="sb-empty">' + esc(tr("list/empty", "Search for a city to follow its weather.")) + '</div>';
            return;
        }
        var html = "";
        list.forEach(function(p, i){
            var d = state.data[placeId(p)] || {};
            var m = d.model;
            var cls = "pcard";
            var sky = "sky-none";
            var temp = "", cond = "", hl = "", sub = "";
            if (m){
                sky = "sky-" + C.skyKey(m.current.code, m.current.isDay);
                var today = m.days[C.dayIndex(m, C.nowAt(m))];
                temp = C.temp(m.current.temp);
                cond = C.conditionName(m.current.code, m.current.isDay);
                hl = hlHTML(today.max, today.min);
            } else if (d.error){
                cond = tr("msg/unavailable", "Unavailable");
            } else {
                cond = '<span class="pc-loading">' + esc(tr("msg/loading", "Loading...")) + '</span>';
            }
            if (p.current){
                cls += " current";
                sub = m ? C.fmtTime(C.nowAt(m)) : "";
            } else {
                sub = m ? C.fmtTime(C.nowAt(m)) : esc(placeSubtitle(p));
            }
            if (!state.preview && i === state.selected){
                cls += " selected";
            }
            var name = p.current ? tr("loc/my", "My Location") : p.name;
            var subLine = p.current ? (LOCATION_ARROW + " " + esc(sub)) : esc(sub);
            html += '<div class="' + cls + ' ' + sky + '" data-index="' + i + '"' + (p.current ? "" : ' draggable="true"') + '>' +
                '<div class="pc-name">' + esc(name) + '</div>' +
                '<div class="pc-temp">' + temp + '</div>' +
                '<div class="pc-sub">' + subLine + '</div>' +
                '<div class="pc-cond">' + (m ? esc(cond) : cond) + '</div>' +
                '<div class="pc-hl">' + hl + '</div>' +
                (p.current ? "" : '<button class="pc-remove" data-remove="' + i + '" title="' + esc(tr("list/remove", "Remove")) + '"><svg viewBox="0 0 14 14" stroke="#fff" stroke-width="2.2" stroke-linecap="round"><path d="M3 7h8"/></svg></button>') +
                '</div>';
        });
        box.innerHTML = html;
    }

    function hlHTML(max, min){
        return '<span class="hl"><span class="hl-lab">' + esc(tr("hl/high", "H:")) + '</span>' + C.temp(max) + '</span> ' +
            '<span class="hl"><span class="hl-lab">' + esc(tr("hl/low", "L:")) + '</span>' + C.temp(min) + '</span>';
    }

    function selectPlace(i, direction){
        var list = places();
        if (i < 0 || i >= list.length){
            return;
        }
        state.preview = null;
        state.selected = i;
        $id("main").classList.remove("previewing");
        $id("app").classList.remove("list-open");
        closeDetail();
        renderList();
        renderMain(direction);
        $id("scroller").scrollTop = 0;
        var d = state.data[placeId(list[i])];
        if (!d || (!d.model && !d.loading)){
            loadPlace(list[i]);
        }
    }

    function removePlace(i){
        var list = places();
        var p = list[i];
        if (!p || p.current){
            return;
        }
        state.prefs.places = state.prefs.places.filter(function(q){ return q !== p; });
        delete state.data[placeId(p)];
        if (state.selected >= i && state.selected > 0){
            state.selected--;
        }
        if (!state.prefs.places.length && !state.current){
            setEditing(false);
        }
        savePrefs();
        renderList();
        renderMain();
    }

    function setEditing(on){
        state.editing = on;
        $id("sidebar").classList.toggle("editing", on);
        $id("editBtn").textContent = on ? tr("list/done", "Done") : tr("list/edit", "Edit");
    }

    //Drag and drop to reorder saved places
    var dragIndex = -1;
    function bindListEvents(){
        var box = $id("placeList");
        box.addEventListener("click", function(e){
            var rm = e.target.closest("[data-remove]");
            if (rm){
                e.stopPropagation();
                removePlace(parseInt(rm.getAttribute("data-remove"), 10));
                return;
            }
            var card = e.target.closest(".pcard");
            if (card && !state.editing){
                selectPlace(parseInt(card.getAttribute("data-index"), 10));
            }
        });
        box.addEventListener("dragstart", function(e){
            var card = e.target.closest(".pcard");
            if (!card){ return; }
            dragIndex = parseInt(card.getAttribute("data-index"), 10);
            card.classList.add("dragging");
            e.dataTransfer.effectAllowed = "move";
            try { e.dataTransfer.setData("text/plain", String(dragIndex)); } catch (err) {}
        });
        box.addEventListener("dragover", function(e){
            if (dragIndex < 0){ return; }
            e.preventDefault();
            box.querySelectorAll(".drop-before").forEach(function(el){ el.classList.remove("drop-before"); });
            var card = e.target.closest(".pcard:not(.current)");
            if (card){ card.classList.add("drop-before"); }
        });
        box.addEventListener("drop", function(e){
            e.preventDefault();
            var card = e.target.closest(".pcard:not(.current)");
            var list = places();
            if (dragIndex < 0 || !card){ return; }
            var to = parseInt(card.getAttribute("data-index"), 10);
            var moving = list[dragIndex];
            var target = list[to];
            if (!moving || moving.current || moving === target){ return; }
            var shown = onScreen();
            var saved = state.prefs.places.filter(function(p){ return p !== moving; });
            saved.splice(saved.indexOf(target), 0, moving);
            state.prefs.places = saved;
            state.selected = Math.max(0, places().indexOf(shown));
            savePrefs();
            renderList();
            renderDots();
        });
        box.addEventListener("dragend", function(){
            dragIndex = -1;
            box.querySelectorAll(".dragging, .drop-before").forEach(function(el){ el.classList.remove("dragging", "drop-before"); });
        });
    }

    /* ===============================================================
        Search
    =============================================================== */
    var searchTimer = null;

    function bindSearch(){
        var input = $id("searchInput");
        input.addEventListener("input", function(){
            var q = input.value.trim();
            $id("searchBox").classList.toggle("has-text", input.value.length > 0);
            $id("sidebar").classList.toggle("searching", q.length > 0);
            clearTimeout(searchTimer);
            if (q.length < 2){
                $id("searchResults").innerHTML = q.length ? '<div class="sr-empty">' + esc(tr("search/more", "Keep typing...")) + '</div>' : "";
                return;
            }
            $id("searchResults").innerHTML = '<div class="sr-empty">' + esc(tr("search/searching", "Searching...")) + '</div>';
            searchTimer = setTimeout(function(){ runSearch(q); }, 350);
        });
        input.addEventListener("keydown", function(e){
            var n = state.searchResults.length;
            if (e.key === "ArrowDown" && n){
                e.preventDefault();
                state.searchActive = (state.searchActive + 1) % n;
                markActiveResult();
            } else if (e.key === "ArrowUp" && n){
                e.preventDefault();
                state.searchActive = (state.searchActive - 1 + n) % n;
                markActiveResult();
            } else if (e.key === "Enter" && n){
                e.preventDefault();
                choose(state.searchResults[Math.max(0, state.searchActive)]);
            } else if (e.key === "Escape"){
                clearSearch();
            }
        });
        $id("searchClear").addEventListener("click", function(){
            clearSearch();
            input.focus();
        });
        $id("searchResults").addEventListener("click", function(e){
            var row = e.target.closest(".sr[data-i]");
            if (row){
                choose(state.searchResults[parseInt(row.getAttribute("data-i"), 10)]);
            }
        });
    }

    function runSearch(q){
        var seq = ++state.searchSeq;
        C.search(q).then(function(reply){
            if (seq !== state.searchSeq){ return; }
            state.searchResults = reply.results || [];
            state.searchActive = state.searchResults.length ? 0 : -1;
            if (!state.searchResults.length){
                $id("searchResults").innerHTML = '<div class="sr-empty">' + esc(tr("search/none", "No results found.")) + '</div>';
                return;
            }
            $id("searchResults").innerHTML = state.searchResults.map(function(r, i){
                var sub = [r.admin1, r.country].filter(function(s){ return s && s !== r.name; }).join(", ");
                return '<div class="sr" data-i="' + i + '"><div>' + esc(r.name) + '</div><div class="sr-sub">' + esc(sub) + '</div></div>';
            }).join("");
            markActiveResult();
        }).catch(function(e){
            if (seq !== state.searchSeq){ return; }
            state.searchResults = [];
            $id("searchResults").innerHTML = '<div class="sr-empty">' + esc(tr("search/failed", "Search is unavailable right now.")) + '</div>';
        });
    }

    function markActiveResult(){
        $id("searchResults").querySelectorAll(".sr").forEach(function(el, i){
            el.classList.toggle("active", i === state.searchActive);
        });
    }

    function clearSearch(){
        var input = $id("searchInput");
        input.value = "";
        state.searchResults = [];
        state.searchActive = -1;
        $id("searchBox").classList.remove("has-text");
        $id("sidebar").classList.remove("searching");
        $id("searchResults").innerHTML = "";
    }

    function choose(r){
        if (!r){ return; }
        clearSearch();
        var place = {id: r.id, name: r.name, admin1: r.admin1, country: r.country, lat: r.lat, lon: r.lon, timezone: r.timezone};
        var list = places();
        for (var i = 0; i < list.length; i++){
            if (!list[i].current && (list[i].id === place.id || sameSpot(list[i], place))){
                selectPlace(i);
                return;
            }
        }
        state.preview = place;
        $id("main").classList.add("previewing");
        $id("app").classList.remove("list-open");
        closeDetail();
        renderList();
        renderMain();
        $id("scroller").scrollTop = 0;
        loadPlace(place);
    }

    function addPreview(){
        var p = state.preview;
        if (!p){ return; }
        state.prefs.places.push(p);
        state.preview = null;
        $id("main").classList.remove("previewing");
        state.selected = places().length - 1;
        savePrefs();
        renderList();
        renderMain();
        toast(fmt("msg/added", "{name} added", {name: p.name}));
    }

    function cancelPreview(){
        if (!state.preview){ return; }
        delete state.data[placeId(state.preview)];
        state.preview = null;
        $id("main").classList.remove("previewing");
        renderList();
        renderMain();
    }

    /* ===============================================================
        Main view
    =============================================================== */
    function renderMain(direction){
        var p = onScreen();
        var main = $id("main");
        var hero = $id("hero");
        var cards = $id("cards");
        destroyCharts();
        renderDots();

        if (!p){
            applySky("partly");
            hero.innerHTML = '<div class="hero-name">' + esc(tr("app/title", "Weather")) + '</div>' +
                '<div class="hero-msg">' + esc(tr("list/empty", "Search for a city to follow its weather.")) + '</div>';
            cards.innerHTML = "";
            setTitle("", "");
            $id("updated").textContent = "";
            $id("footUpdated").textContent = "";
            return;
        }

        var d = state.data[placeId(p)] || {};
        var m = d.model;
        var name = p.current ? tr("loc/my", "My Location") : p.name;
        var subLabel = p.current ? "" : (state.preview ? esc(placeSubtitle(p)) : "");

        if (!m){
            applySky("partly");
            hero.innerHTML = '<div class="hero-sub">' + subLabel + '</div><h1 class="hero-name">' + esc(name) + '</h1>' +
                '<div class="hero-msg">' + esc(d.error ? (tr("msg/failed", "The forecast could not be loaded.") + " " + d.error) : tr("msg/loading", "Loading...")) + '</div>';
            cards.innerHTML = "";
            setTitle(name, "");
            $id("updated").textContent = "";
            return;
        }

        var now = C.nowAt(m);
        var ti = C.dayIndex(m, now);
        var today = m.days[ti];
        var cur = m.current;
        applySky(C.skyKey(cur.code, cur.isDay));

        if (p.current){
            subLabel = LOCATION_ARROW;
        }
        hero.innerHTML =
            '<div class="hero-sub">' + subLabel + '</div>' +
            '<h1 class="hero-name">' + esc(name) + '</h1>' +
            '<div class="hero-temp">' + C.temp(cur.temp) + '</div>' +
            '<div class="hero-hl">' + hlHTML(today.max, today.min) + '</div>' +
            '<div class="hero-cond">' + esc(C.conditionName(cur.code, cur.isDay)) + '</div>';
        setTitle(name, C.temp(cur.temp) + " | " + C.conditionName(cur.code, cur.isDay));

        var html = hourlyHTML(m, now) + '<div class="grid" id="grid">' + dailyHTML(m, now, ti) +
            uvTile(m, now, ti) + sunTile(m, now, ti) + windTile(m) + precipTile(m, ti) + feelsTile(m) +
            moonTile(m, now, ti) + visibilityTile(m) + humidityTile(m) + pressureTile(m, now) + aqiTile(m) +
            '</div>';
        cards.innerHTML = html;
        layoutGrid();
        bindHourlyScroll();
        markActiveCard();

        var fetched = new Date(m.fetched);
        var at = fetched.toLocaleTimeString(C.lang(), {hour: "numeric", minute: "2-digit"});
        var upd = $id("updated");
        if (d.error || m.stale){
            upd.textContent = fmt("msg/offline", "Offline, showing {time}", {time: at});
            upd.classList.add("stale");
        } else {
            upd.textContent = fmt("msg/updated", "Updated {time}", {time: at});
            upd.classList.remove("stale");
        }
        $id("footUpdated").textContent = upd.textContent;

        if (direction){
            var sc = $id("scroller");
            sc.classList.remove("slide-left", "slide-right");
            void sc.offsetWidth;
            sc.classList.add(direction > 0 ? "slide-left" : "slide-right");
        }
        if (state.detail){
            renderDetail();
        }
    }

    function setTitle(name, line){
        var t = $id("topTitle");
        t.querySelector(".tt-name").textContent = name;
        t.querySelector(".tt-line").textContent = line;
    }

    function renderDots(){
        var list = places();
        var box = $id("dots");
        var html = "";
        list.forEach(function(p, i){
            var on = (!state.preview && i === state.selected) ? " on" : "";
            html += p.current ? '<i class="loc' + on + '">' + LOCATION_ARROW.replace("<svg", '<svg class="locsvg"') + '</i>' : '<i class="' + on.trim() + '"></i>';
        });
        box.innerHTML = state.preview ? "" : html;
    }

    /* Animated sky ------------------------------------------------- */
    function applySky(key){
        var main = $id("main");
        main.className = main.className.replace(/\bsky-[a-z\-]+/g, "").replace(/\s+/g, " ").trim() + " sky-" + key;
        setSky(key);
    }

    function setSky(key){
        if (key === state.skyKey){ return; }
        state.skyKey = key;
        var layer = $id("skyLayer");
        var night = /night/.test(key);
        var html = "";
        var rnd = mulberry(key.length * 977);
        var clouds = {clear: 0, partly: 4, cloudy: 7, fog: 6, rain: 6, thunder: 6, snow: 6}[key.replace("-night", "")] || 0;
        if (key === "clear"){
            html += '<div class="glow"></div>';
        }
        if (night && (key === "clear-night" || key === "partly-night")){
            for (var s = 0; s < 70; s++){
                html += '<div class="star" style="left:' + (rnd() * 100).toFixed(1) + '%;top:' + (rnd() * 60).toFixed(1) + '%;animation-delay:' + (rnd() * 3).toFixed(2) + 's"></div>';
            }
        }
        for (var c = 0; c < clouds; c++){
            var w = 260 + rnd() * 380;
            html += '<div class="cloudblob" style="width:' + w.toFixed(0) + 'px;height:' + (w * 0.42).toFixed(0) + 'px;left:' + (rnd() * 100 - 20).toFixed(1) + '%;top:' + (rnd() * 45 - 8).toFixed(1) + '%;animation-duration:' + (50 + rnd() * 60).toFixed(0) + 's;animation-direction:' + (c % 2 ? "alternate-reverse" : "alternate") + '"></div>';
        }
        if (/rain|thunder/.test(key)){
            for (var r = 0; r < 70; r++){
                html += '<div class="drop" style="left:' + (rnd() * 100).toFixed(1) + '%;animation-duration:' + (0.55 + rnd() * 0.5).toFixed(2) + 's;animation-delay:' + (-rnd() * 2).toFixed(2) + 's"></div>';
            }
        }
        if (/snow/.test(key)){
            for (var f = 0; f < 60; f++){
                var size = 3 + rnd() * 4;
                html += '<div class="flake" style="left:' + (rnd() * 100).toFixed(1) + '%;width:' + size.toFixed(1) + 'px;height:' + size.toFixed(1) + 'px;animation-duration:' + (6 + rnd() * 8).toFixed(1) + 's;animation-delay:' + (-rnd() * 12).toFixed(1) + 's"></div>';
            }
        }
        layer.className = "sky-layer" + (night ? " night" : "") + (/cloudy|fog|rain|thunder|snow/.test(key) ? " dim" : "");
        layer.innerHTML = html;
    }

    //Small seeded random, so a sky looks the same every time
    function mulberry(seed){
        return function(){
            seed |= 0; seed = seed + 0x6D2B79F5 | 0;
            var t = Math.imul(seed ^ seed >>> 15, 1 | seed);
            t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
            return ((t ^ t >>> 14) >>> 0) / 4294967296;
        };
    }

    /* Hourly -------------------------------------------------------- */
    function hourlyHTML(m, now){
        var hi = C.hourIndex(m, now);
        var items = [];
        var curHour = m.hours[hi] || {};
        items.push({t: now, label: tr("hour/now", "Now"), icon: C.icon(m.current.code, m.current.isDay), temp: C.temp(m.current.temp), pop: popText(curHour)});
        for (var i = hi + 1; i <= hi + 24 && i < m.hours.length; i++){
            var h = m.hours[i];
            items.push({t: h.t, label: C.fmtHour(h.t), icon: C.icon(h.code, h.isDay), temp: C.temp(h.temp), pop: popText(h)});
        }
        var end = now + 24 * 3600000;
        m.days.forEach(function(d){
            [["sunrise", d.sunrise, tr("hour/sunrise", "Sunrise")], ["sunset", d.sunset, tr("hour/sunset", "Sunset")]].forEach(function(ev){
                if (ev[1] > now && ev[1] < end){
                    items.push({t: ev[1], label: C.fmtTime(ev[1]), icon: C.iconSVG(ev[0]), temp: esc(ev[2]), event: true});
                }
            });
        });
        items.sort(function(a, b){ return a.t - b.t; });
        var hours = items.map(function(it){
            return '<div class="hr"><div class="h-time">' + esc(it.label) + '</div><div class="h-icon">' + it.icon +
                (it.pop ? '<div class="h-pop">' + it.pop + '</div>' : "") + '</div><div class="h-temp"' + (it.event ? ' style="font-size:14px"' : "") + '>' + it.temp + '</div></div>';
        }).join("");
        var arrow = function(dir){
            return '<button class="hscroll ' + dir + '" data-dir="' + dir + '"><svg viewBox="0 0 12 12" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round"><path d="' + (dir === "left" ? "M7.5 2.5 4 6l3.5 3.5" : "M4.5 2.5 8 6 4.5 9.5") + '"/></svg></button>';
        };
        return '<div class="card hourly clickable" data-detail="conditions">' +
            '<div class="summary">' + esc(hourlySummary(m, hi)) + '</div>' +
            arrow("left") + '<div class="hours" id="hours">' + hours + '</div>' + arrow("right") + '</div>';
    }

    function popText(h){
        if (h && h.pop !== null && h.pop >= 20 && C.isWet(h.code)){
            return Math.round(h.pop / 10) * 10 + "%";
        }
        return "";
    }

    function bindHourlyScroll(){
        document.querySelectorAll(".hourly .hscroll").forEach(function(b){
            b.addEventListener("click", function(e){
                e.stopPropagation();
                var hrs = $id("hours");
                hrs.scrollLeft += (b.getAttribute("data-dir") === "left" ? -1 : 1) * hrs.clientWidth * 0.8;
            });
        });
    }

    function hourlySummary(m, hi){
        var parts = [];
        var cur = m.hours[hi];
        var wetNow = cur && C.isWet(cur.code) && (cur.precip > 0 || cur.pop >= 50);
        var found = null;
        for (var i = hi + 1; i < hi + 24 && i < m.hours.length; i++){
            var h = m.hours[i];
            var wet = C.isWet(h.code) && (h.pop >= 50 || h.precip >= 0.3);
            if (!wetNow && wet){ found = {h: h, type: "start"}; break; }
            if (wetNow && !wet){ found = {h: h, type: "end"}; break; }
        }
        if (found && found.type === "start"){
            var key = found.h.code >= 95 ? "sum/stormAt" : (C.isSnowy(found.h.code) ? "sum/snowAt" : "sum/rainAt");
            var fb = found.h.code >= 95 ? "Thunderstorms expected around {time}." : (C.isSnowy(found.h.code) ? "Snow expected around {time}." : "Rain expected around {time}.");
            parts.push(fmt(key, fb, {time: C.fmtHour(found.h.t)}));
        } else if (found && found.type === "end"){
            parts.push(fmt("sum/endAt", "Precipitation ending around {time}.", {time: C.fmtHour(found.h.t)}));
        } else {
            parts.push(fmt("sum/continue", "{cond} conditions will continue for the rest of the day.", {cond: C.conditionName(m.current.code, m.current.isDay)}));
        }
        var maxGust = 0;
        for (var j = hi; j < hi + 12 && j < m.hours.length; j++){
            maxGust = Math.max(maxGust, m.hours[j].gust || 0);
        }
        if (maxGust >= 15){
            parts.push(fmt("sum/gusts", "Wind gusts are up to {speed}.", {speed: C.gust(maxGust)}));
        }
        return parts.join(" ");
    }

    /* 10 day -------------------------------------------------------- */
    function dailyHTML(m, now, ti){
        var days = m.days.slice(ti, ti + 10);
        var lo = Math.min.apply(null, days.map(function(d){ return d.min; }));
        var hi = Math.max.apply(null, days.map(function(d){ return d.max; }));
        var span = Math.max(1, hi - lo);
        var rows = days.map(function(d, k){
            var i = ti + k;
            var name = k === 0 ? tr("day/today", "Today") : C.fmtWeekday(d.t, "short");
            var left = (d.min - lo) / span * 100, width = Math.max(4, (d.max - d.min) / span * 100);
            var seg = '<div class="seg" style="left:' + left.toFixed(1) + '%;width:' + width.toFixed(1) + '%;background:linear-gradient(90deg,' + C.tempColor(d.min) + ',' + C.tempColor(d.max) + ')"></div>';
            var dot = "";
            if (k === 0 && m.current.temp !== null){
                var pos = (Math.min(hi, Math.max(lo, m.current.temp)) - lo) / span * 100;
                dot = '<div class="now" style="left:' + pos.toFixed(1) + '%"></div>';
            }
            var pop = (d.popMax !== null && d.popMax >= 20 && C.isWet(d.code)) ? '<div class="d-pop">' + Math.round(d.popMax / 10) * 10 + '%</div>' : "";
            return '<div class="day" data-day="' + i + '">' +
                '<div class="d-name">' + esc(name) + '</div>' +
                '<div class="d-icon">' + C.icon(d.code, true, "", d.windy) + pop + '</div>' +
                '<div class="d-min">' + C.temp(d.min) + '</div>' +
                '<div class="range">' + seg + dot + '</div>' +
                '<div class="d-max">' + C.temp(d.max) + '</div></div>';
        }).join("");
        return '<div class="card daily">' +
            '<div class="card-head">' + HEAD.daily + esc(fmt("card/daily", "{n}-Day Forecast", {n: days.length})) + '</div>' +
            '<div class="days">' + rows + '</div></div>';
    }

    /* Tiles --------------------------------------------------------- */
    function tile(type, headIcon, title, body){
        return '<div class="card tile clickable" data-detail="' + type + '">' +
            '<div class="card-head">' + headIcon + '<span>' + esc(title) + '</span></div>' +
            '<div class="t-body">' + body + '</div></div>';
    }

    function uvLevel(uv){
        if (uv < 3){ return tr("uv/low", "Low"); }
        if (uv < 6){ return tr("uv/moderate", "Moderate"); }
        if (uv < 8){ return tr("uv/high", "High"); }
        if (uv < 11){ return tr("uv/veryHigh", "Very High"); }
        return tr("uv/extreme", "Extreme");
    }

    function uvColor(uv){
        if (uv < 3){ return "#30d158"; }
        if (uv < 6){ return "#ffd60a"; }
        if (uv < 8){ return "#ff9f0a"; }
        if (uv < 11){ return "#ff453a"; }
        return "#bf5af2";
    }

    //Hours of a day when the UV index is 3 or more: {from, to} wall clock ms, or null
    function uvWindow(m, dayMs){
        var hrs = C.hoursOfDay(m, dayMs).filter(function(h){ return h.uv !== null && h.uv >= 3; });
        if (!hrs.length){ return null; }
        return {from: hrs[0].t, to: hrs[hrs.length - 1].t + 3600000};
    }

    function uvTile(m, now, ti){
        var uv = m.current.uv || 0;
        var win = uvWindow(m, m.days[ti].t);
        var foot;
        if (win && now < win.from){
            foot = fmt("uv/window", "Use sun protection {from} to {to}.", {from: C.fmtHour(win.from), to: C.fmtHour(win.to)});
        } else if (win && now < win.to){
            foot = fmt("uv/until", "Use sun protection until {time}.", {time: C.fmtHour(win.to)});
        } else {
            foot = tr("uv/lowRest", "Low for the rest of the day.");
        }
        var pos = Math.min(100, uv / 11 * 100);
        return tile("uv", HEAD.uv, detailName("uv"),
            '<div><div class="t-value">' + Math.round(uv) + '</div><div class="t-label">' + esc(uvLevel(uv)) + '</div></div>' +
            '<div class="bar uvbar"><span class="dot" style="left:' + pos.toFixed(1) + '%"></span></div>' +
            '<div class="t-foot">' + esc(foot) + '</div>');
    }

    function sunCurve(m, dayMs, now){
        var W = 160, H = 64, hz = 40;
        var pts = [];
        var peak = 1;
        var alts = [];
        for (var k = 0; k <= 48; k++){
            var wall = dayMs + k * 1800000;
            var a = WxAstro.sunAltitude(wall - m.offset, m.lat, m.lon);
            alts.push(a);
            peak = Math.max(peak, Math.abs(a));
        }
        alts.forEach(function(a, k){
            pts.push([(k / 48 * W).toFixed(1), (hz - a / peak * 28).toFixed(1)]);
        });
        var d = "M" + pts.map(function(p){ return p.join(" "); }).join(" L");
        var nowK = (now - dayMs) / 1800000;
        var nowAlt = WxAstro.sunAltitude(now - m.offset, m.lat, m.lon);
        var nx = (nowK / 48 * W).toFixed(1), ny = (hz - nowAlt / peak * 28).toFixed(1);
        var id = "sc" + Math.floor(Math.random() * 1e6);
        return '<svg class="curve" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">' +
            '<defs><clipPath id="' + id + 'a"><rect x="0" y="0" width="' + W + '" height="' + hz + '"/></clipPath>' +
            '<clipPath id="' + id + 'b"><rect x="0" y="' + hz + '" width="' + W + '" height="' + (H - hz) + '"/></clipPath></defs>' +
            '<path d="' + d + '" fill="none" stroke="rgba(255,255,255,.85)" stroke-width="2.2" clip-path="url(#' + id + 'a)" vector-effect="non-scaling-stroke"/>' +
            '<path d="' + d + '" fill="none" stroke="rgba(255,255,255,.3)" stroke-width="2.2" clip-path="url(#' + id + 'b)" vector-effect="non-scaling-stroke"/>' +
            '<line class="horizon" x1="0" x2="' + W + '" y1="' + hz + '" y2="' + hz + '" vector-effect="non-scaling-stroke"/>' +
            '<ellipse cx="' + nx + '" cy="' + ny + '" rx="4.5" ry="4.5" fill="#fff" ' + (nowAlt < 0 ? 'opacity=".5"' : 'style="filter:drop-shadow(0 0 4px #fff)"') + '/>' +
            '</svg>';
    }

    function sunTile(m, now, ti){
        var day = m.days[ti], next = m.days[ti + 1];
        var title, value, foot;
        if (now < day.sunrise){
            title = tr("hour/sunrise", "Sunrise"); value = day.sunrise;
            foot = fmt("sun/sunsetAt", "Sunset: {time}", {time: C.fmtTime(day.sunset)});
        } else if (now < day.sunset){
            title = tr("hour/sunset", "Sunset"); value = day.sunset;
            foot = fmt("sun/sunriseAt", "Sunrise: {time}", {time: C.fmtTime(next ? next.sunrise : day.sunrise)});
        } else {
            title = tr("hour/sunrise", "Sunrise"); value = next ? next.sunrise : day.sunrise;
            foot = fmt("sun/sunsetAt", "Sunset: {time}", {time: C.fmtTime(next ? next.sunset : day.sunset)});
        }
        return tile("sun", HEAD.sun, title,
            '<div class="t-value">' + esc(C.fmtTime(value)) + '</div>' + sunCurve(m, day.t, now) +
            '<div class="t-foot">' + esc(foot) + '</div>');
    }

    var DIRS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
    function dirName(deg){
        var k = DIRS[Math.round(((deg % 360) + 360) % 360 / 45) % 8];
        return tr("dir/" + k, k);
    }

    function windDial(kmh, deg){
        var p = C.windParts(kmh);
        var ticks = "";
        for (var a = 0; a < 360; a += 5){
            var r1 = (a % 30 === 0) ? 41 : 43.5, r2 = 47;
            var rad = (a - 90) * Math.PI / 180;
            ticks += '<line x1="' + (60 + Math.cos(rad) * r1).toFixed(1) + '" y1="' + (60 + Math.sin(rad) * r1).toFixed(1) + '" x2="' + (60 + Math.cos(rad) * r2).toFixed(1) + '" y2="' + (60 + Math.sin(rad) * r2).toFixed(1) + '" stroke="rgba(255,255,255,' + (a % 30 === 0 ? ".55" : ".22") + ')" stroke-width="1.2"/>';
        }
        var lab = function(text, x, y){
            return '<text x="' + x + '" y="' + y + '" text-anchor="middle" font-size="10" font-weight="700" dominant-baseline="central">' + esc(text) + '</text>';
        };
        var arrow = "";
        if (deg !== null && deg !== undefined){
            //Wind comes from deg: the tail sits there, the head points downwind
            arrow = '<g transform="rotate(' + deg + ' 60 60)" stroke="#fff" stroke-width="2.4" stroke-linecap="round" fill="#fff">' +
                '<line x1="60" y1="16" x2="60" y2="38"/><circle cx="60" cy="16" r="3.2" stroke="none"/>' +
                '<line x1="60" y1="82" x2="60" y2="100"/><path d="M54 95 L60 104 L66 95 Z" stroke="none"/></g>';
        }
        return '<svg class="dial" viewBox="0 0 120 120">' + ticks +
            lab(tr("dir/N", "N"), 60, 26) + lab(tr("dir/E", "E"), 94, 60) + lab(tr("dir/S", "S"), 60, 94) + lab(tr("dir/W", "W"), 26, 60) +
            arrow +
            '<text x="60" y="56" text-anchor="middle" font-size="20" font-weight="600">' + esc(p.value) + '</text>' +
            '<text x="60" y="71" text-anchor="middle" font-size="9.5" font-weight="700" opacity=".8">' + esc(p.unit) + '</text></svg>';
    }

    function windTile(m){
        var c = m.current;
        return tile("wind", HEAD.wind, detailName("wind"),
            windDial(c.wind, c.windDir) +
            '<div class="t-foot">' + esc(fmt("wind/gusts", "Gusts: {speed}", {speed: C.gust(c.gust || 0)})) + '</div>');
    }

    function precipTile(m, ti){
        var today = m.days[ti];
        var p = C.precip(today.precipSum || 0);
        var foot;
        var tomorrow = m.days[ti + 1];
        if (tomorrow && tomorrow.precipSum >= 0.1){
            var pt = C.precip(tomorrow.precipSum);
            foot = fmt("precip/tomorrow", "{amount} expected tomorrow.", {amount: pt.value + " " + pt.unit});
        } else {
            var next = null;
            for (var i = ti + 2; i < m.days.length; i++){
                if (m.days[i].precipSum >= 0.1){ next = m.days[i]; break; }
            }
            if (next){
                var pn = C.precip(next.precipSum);
                foot = fmt("precip/next", "Next expected is {amount} on {day}.", {amount: pn.value + " " + pn.unit, day: C.fmtWeekday(next.t, "long")});
            } else {
                foot = tr("precip/none", "None expected in the next days.");
            }
        }
        return tile("precip", HEAD.precip, detailName("precip"),
            '<div><div class="t-value">' + esc(p.value) + '<small>' + esc(p.unit) + '</small></div><div class="t-label">' + esc(tr("day/today", "Today")) + '</div></div>' +
            '<div class="t-foot">' + esc(foot) + '</div>');
    }

    function feelsText(c){
        var diff = (c.feels || 0) - (c.temp || 0);
        if (diff >= 2){
            return (c.hum >= 60) ? tr("feels/humid", "Humidity is making it feel warmer.") : tr("feels/warmer", "It feels warmer than the actual temperature.");
        }
        if (diff <= -2){
            return (c.wind >= 12) ? tr("feels/wind", "Wind is making it feel cooler.") : tr("feels/cooler", "It feels cooler than the actual temperature.");
        }
        return tr("feels/similar", "Similar to the actual temperature.");
    }

    function feelsTile(m){
        var c = m.current;
        return tile("feels", HEAD.feels, detailName("feels"),
            '<div class="t-value">' + C.temp(c.feels) + '</div>' +
            '<div class="t-foot">' + esc(feelsText(c)) + '</div>');
    }

    function phaseName(key){
        var names = {
            "new": "New Moon", waxingCrescent: "Waxing Crescent", firstQuarter: "First Quarter", waxingGibbous: "Waxing Gibbous",
            full: "Full Moon", waningGibbous: "Waning Gibbous", lastQuarter: "Last Quarter", waningCrescent: "Waning Crescent"
        };
        return tr("moon/" + key, names[key]);
    }

    function moonTile(m, now, ti){
        var ph = WxAstro.moonPhase(now - m.offset);
        var day = m.days[ti];
        var times = WxAstro.moonTimes(day.t, m.offset, m.lat, m.lon);
        var foot;
        var events = [];
        if (times.rise){ events.push(["rise", times.rise]); }
        if (times.set){ events.push(["set", times.set]); }
        var upcoming = events.filter(function(e){ return e[1] > now; }).sort(function(a, b){ return a[1] - b[1]; })[0];
        if (!upcoming && m.days[ti + 1]){
            var nt = WxAstro.moonTimes(m.days[ti + 1].t, m.offset, m.lat, m.lon);
            var ne = [];
            if (nt.rise){ ne.push(["rise", nt.rise]); }
            if (nt.set){ ne.push(["set", nt.set]); }
            upcoming = ne.sort(function(a, b){ return a[1] - b[1]; })[0];
        }
        if (upcoming){
            foot = upcoming[0] === "rise" ? fmt("moon/riseAt", "Moonrise: {time}", {time: C.fmtTime(upcoming[1])}) : fmt("moon/setAt", "Moonset: {time}", {time: C.fmtTime(upcoming[1])});
        } else {
            foot = fmt("moon/illum", "Illumination: {pct}%", {pct: Math.round(ph.illumination * 100)});
        }
        return tile("moon", HEAD.moon, phaseName(ph.key),
            '<div class="moonbox">' + WxAstro.moonSVG(ph.phase, 92, m.lat < 0) + '</div>' +
            '<div class="t-foot">' + esc(foot) + '</div>');
    }

    function visibilityText(meters){
        var km = meters / 1000;
        if (km >= 20){ return tr("vis/perfect", "Perfectly clear view."); }
        if (km >= 10){ return tr("vis/clear", "Clear view."); }
        if (km >= 4){ return tr("vis/lightHaze", "Light haze is affecting visibility."); }
        if (km >= 1){ return tr("vis/haze", "Haze is affecting visibility."); }
        return tr("vis/fog", "Fog is affecting visibility.");
    }

    function visibilityTile(m){
        var v = m.current.vis;
        if (v === null || v === undefined){
            var hv = m.hours[C.hourIndex(m, C.nowAt(m))];
            v = hv ? hv.vis : 0;
        }
        var d = C.distance(v || 0);
        return tile("visibility", HEAD.visibility, detailName("visibility"),
            '<div class="t-value">' + esc(d.value) + '<small>' + esc(d.unit) + '</small></div>' +
            '<div class="t-foot">' + esc(visibilityText(v || 0)) + '</div>');
    }

    function humidityTile(m){
        var c = m.current;
        return tile("humidity", HEAD.humidity, detailName("humidity"),
            '<div class="t-value">' + Math.round(c.hum || 0) + '%</div>' +
            '<div class="t-foot">' + esc(fmt("hum/dew", "The dew point is {dew} right now.", {dew: C.temp(c.dew)})) + '</div>');
    }

    function pressureTrend(m, now){
        var hi = C.hourIndex(m, now);
        var a = m.hours[hi], b = m.hours[Math.min(m.hours.length - 1, hi + 3)];
        if (!a || !b || a.pressure === null || b.pressure === null){ return 0; }
        var diff = b.pressure - a.pressure;
        return diff > 0.8 ? 1 : (diff < -0.8 ? -1 : 0);
    }

    function pressureGauge(hpa, trend){
        var lo = 970, hi = 1050, start = -135, end = 135;
        var frac = Math.max(0, Math.min(1, ((hpa || 1013) - lo) / (hi - lo)));
        var ticks = "";
        for (var k = 0; k <= 54; k++){
            var a = start + (end - start) * k / 54;
            var rad = (a - 90) * Math.PI / 180;
            var near = Math.abs(k / 54 - frac) < 0.012;
            var r1 = near ? 34 : 39, r2 = 47;
            ticks += '<line x1="' + (60 + Math.cos(rad) * r1).toFixed(1) + '" y1="' + (58 + Math.sin(rad) * r1).toFixed(1) + '" x2="' + (60 + Math.cos(rad) * r2).toFixed(1) + '" y2="' + (58 + Math.sin(rad) * r2).toFixed(1) + '" stroke="' + (near ? "#fff" : "rgba(255,255,255,.3)") + '" stroke-width="' + (near ? 3 : 1.2) + '" stroke-linecap="round"/>';
        }
        var p = C.pressure(hpa || 0);
        var arrow = trend > 0 ? "M60 31 V45 M54 37 L60 31 L66 37" : (trend < 0 ? "M60 31 V45 M54 39 L60 45 L66 39" : "M53 38 H67");
        return '<svg class="gauge" viewBox="0 0 120 108">' + ticks +
            '<path d="' + arrow + '" stroke="#fff" stroke-width="2.4" fill="none" stroke-linecap="round" stroke-linejoin="round"/>' +
            '<text x="60" y="64" text-anchor="middle" font-size="16" font-weight="600">' + esc(p.value) + '</text>' +
            '<text x="60" y="77" text-anchor="middle" font-size="9" font-weight="700" opacity=".8">' + esc(p.unit) + '</text>' +
            '<text x="33" y="103" text-anchor="middle" font-size="9" font-weight="700" opacity=".7">' + esc(tr("pressure/low", "Low")) + '</text>' +
            '<text x="87" y="103" text-anchor="middle" font-size="9" font-weight="700" opacity=".7">' + esc(tr("pressure/high", "High")) + '</text></svg>';
    }

    function pressureTile(m, now){
        return tile("pressure", HEAD.pressure, detailName("pressure"), pressureGauge(m.current.pressure, pressureTrend(m, now)));
    }

    function aqiInfo(aqi){
        var cats = [
            [50, "good", "Good", "#30d158"], [100, "moderate", "Moderate", "#ffd60a"],
            [150, "sensitive", "Unhealthy for Sensitive Groups", "#ff9f0a"], [200, "unhealthy", "Unhealthy", "#ff453a"],
            [300, "veryUnhealthy", "Very Unhealthy", "#bf5af2"], [Infinity, "hazardous", "Hazardous", "#a3484a"]
        ];
        for (var i = 0; i < cats.length; i++){
            if (aqi <= cats[i][0]){
                return {key: cats[i][1], name: tr("aqi/" + cats[i][1], cats[i][2]), color: cats[i][3]};
            }
        }
        return {key: "good", name: "", color: "#30d158"};
    }

    function aqiTile(m){
        if (!m.air || m.air.aqi === null || m.air.aqi === undefined){
            return "";
        }
        var a = m.air.aqi;
        var info = aqiInfo(a);
        var pos = Math.min(100, a / 300 * 100);
        return tile("aqi", HEAD.aqi, detailName("aqi"),
            '<div><div class="t-value">' + Math.round(a) + '</div><div class="t-label">' + esc(info.name) + '</div></div>' +
            '<div class="bar aqibar"><span class="dot" style="left:' + pos.toFixed(1) + '%"></span></div>' +
            '<div class="t-foot muted">' + esc(fmt("aqi/pm", "PM2.5: {v} µg/m³", {v: Math.round(m.air.pm25 || 0)})) + '</div>');
    }

    /* Grid layout ---------------------------------------------------- */
    function layoutGrid(){
        var grid = $id("grid");
        if (!grid){ return; }
        var w = grid.clientWidth || $id("scroller").clientWidth - 44;
        var gap = 14;
        var cols = w >= 700 ? 4 : (w >= 500 ? 3 : 2);
        var tileW = (w - gap * (cols - 1)) / cols;
        var row = Math.max(148, Math.min(200, tileW));
        grid.style.setProperty("--cols", cols);
        grid.style.setProperty("--row", row.toFixed(0) + "px");
    }

    function updateLayout(){
        var narrow = window.innerWidth < 700;
        document.body.classList.toggle("narrow", narrow);
        var main = $id("main");
        main.classList.toggle("wide", !narrow && main.clientWidth >= 1000);
        if (narrow){
            $id("app").classList.remove("sb-hidden");
        }
        layoutGrid();
    }

    /* ===============================================================
        Detail view
    =============================================================== */
    function openDetail(type, day){
        var p = onScreen();
        var m = p && state.data[placeId(p)] && state.data[placeId(p)].model;
        if (!m){ return; }
        if (type === "aqi" && !m.air){ type = "conditions"; }
        var ti = C.dayIndex(m, C.nowAt(m));
        state.detail = {type: type, day: (day === undefined || day === null) ? ti : day};
        $id("main").classList.add("detail-open");
        $id("detail").setAttribute("aria-hidden", "false");
        renderDetail();
        markActiveCard();
        $id("dtBody").scrollTop = 0;
    }

    function closeDetail(){
        if (!state.detail){ return; }
        state.detail = null;
        destroyCharts();
        $id("main").classList.remove("detail-open");
        $id("detail").setAttribute("aria-hidden", "true");
        markActiveCard();
        setTimeout(layoutGrid, 300);
    }

    function markActiveCard(){
        document.querySelectorAll("#cards .card.active, #cards .day.active").forEach(function(el){ el.classList.remove("active"); });
        if (!state.detail){ return; }
        var t = state.detail.type;
        var el = document.querySelector('#cards .tile[data-detail="' + t + '"]');
        if (el){ el.classList.add("active"); }
        if (t === "conditions"){
            var row = document.querySelector('#cards .day[data-day="' + state.detail.day + '"]');
            if (row){ row.classList.add("active"); }
        }
    }

    function destroyCharts(){
        state.charts.forEach(function(c){ c.destroy(); });
        state.charts = [];
    }

    function chart(el, options){
        state.charts.push(WxChart.render(el, options));
    }

    function renderDetail(){
        var p = onScreen();
        var m = p && state.data[placeId(p)] && state.data[placeId(p)].model;
        if (!state.detail || !m){
            closeDetail();
            return;
        }
        destroyCharts();
        var now = C.nowAt(m);
        var ti = C.dayIndex(m, now);
        var di = Math.max(ti, Math.min(m.days.length - 1, state.detail.day));
        state.detail.day = di;
        var type = state.detail.type;

        //Type picker
        var sel = $id("dtType");
        sel.innerHTML = DETAIL_TYPES.filter(function(t){ return t !== "aqi" || m.air; }).map(function(t){
            return '<option value="' + t + '"' + (t === type ? " selected" : "") + '>' + esc(detailName(t)) + '</option>';
        }).join("");

        //Day strip
        $id("dtDays").innerHTML = m.days.slice(ti, ti + 10).map(function(d, k){
            var i = ti + k;
            return '<div class="dd' + (i === di ? " sel" : "") + (k === 0 ? " today" : "") + '" data-day="' + i + '">' +
                '<div class="dd-w">' + esc(C.fmtWeekday(d.t, "narrow")) + '</div>' +
                '<div class="dd-n">' + esc(C.format(d.t, {day: "numeric"}).replace(/\D+$/, "")) + '</div></div>';
        }).join("");
        $id("dtDate").textContent = C.fmtDate(m.days[di].t);
        $id("dtPrev").disabled = di <= ti;
        $id("dtNext").disabled = di >= Math.min(m.days.length, ti + 10) - 1;

        var body = $id("dtBody");
        var ctx = {m: m, now: now, ti: ti, di: di, day: m.days[di], hrs: C.hoursOfDay(m, m.days[di].t), isToday: di === ti};
        ctx.nowIndex = ctx.isToday ? (now - ctx.day.t) / 3600000 : null;
        var builder = DETAIL_BUILDERS[type] || DETAIL_BUILDERS.conditions;
        builder(body, ctx);
    }

    //Header line of a detail ({big} value markup, {sub} text), replaced while scrubbing
    function bigHTML(value, sub, iconSvg){
        return '<div class="v">' + value + '</div>' + (iconSvg || "") + (sub ? '<div class="s">' + esc(sub) + '</div>' : "");
    }

    function scrubber(bigEl, defaultHTML, ctx, fn){
        return function(i){
            if (i === null || !ctx.hrs[i]){
                bigEl.innerHTML = defaultHTML;
                return;
            }
            bigEl.innerHTML = fn(ctx.hrs[i]);
        };
    }

    function minMax(values){
        var v = values.filter(function(x){ return x !== null && x !== undefined && !isNaN(x); });
        if (!v.length){ return [0, 1]; }
        return [Math.min.apply(null, v), Math.max.apply(null, v)];
    }

    function indexOfExtreme(values, max){
        var best = -1;
        values.forEach(function(v, i){
            if (v === null || v === undefined){ return; }
            if (best < 0 || (max ? v > values[best] : v < values[best])){ best = i; }
        });
        return best;
    }

    //Colour of a displayed temperature (in the user's unit)
    function tempColorOf(v){
        return C.tempColor(C.getUnits().temp === "f" ? (v - 32) * 5 / 9 : v);
    }

    //"today" or "on Tuesday" versions of a sentence
    function dayText(ctx, todayKey, todayFallback, dayKey, dayFallback, values){
        if (ctx.isToday){
            return fmt(todayKey, todayFallback, values);
        }
        values.day = C.fmtWeekday(ctx.day.t, "long");
        return fmt(dayKey, dayFallback, values);
    }

    function popChart(body, ctx){
        var wrap = document.createElement("div");
        wrap.innerHTML = '<div class="dt-sub">' + esc(tr("dt/popTitle", "Chance of Precipitation")) + '</div>' +
            '<div class="dt-text">' + esc(dayText(ctx, "dt/popToday", "Chance of precipitation today: {pct}%", "dt/popOn", "Chance of precipitation on {day}: {pct}%", {pct: Math.round(ctx.day.popMax || 0)})) + '</div>' +
            '<div class="dt-chart"></div>' +
            '<div class="dt-note">' + esc(tr("dt/popNote", "The daily chance is usually higher than the chance in any single hour.")) + '</div>';
        body.appendChild(wrap);
        chart(wrap.querySelector(".dt-chart"), {
            values: ctx.hrs.map(function(h){ return h.pop; }),
            color: "#64d2ff", area: true, yMin: 0, yMax: 100, yTicks: [0, 20, 40, 60, 80, 100],
            yFmt: function(v){ return v + "%"; }, nowIndex: ctx.nowIndex, height: 160
        });
    }

    function topIcons(ctx){
        var out = [];
        for (var i = 0; i < ctx.hrs.length; i += 2){
            var h = ctx.hrs[i];
            //Sized by attributes: CSS sizes do not reach an svg nested in the chart's svg
            out.push({i: i + 1, svg: C.icon(h.code, h.isDay).replace("<svg ", '<svg width="20" height="20" ')});
        }
        return out;
    }

    var DETAIL_BUILDERS = {
        conditions: function(body, ctx){
            var m = ctx.m, day = ctx.day;
            var feels = state.detailFeels;
            var vals = ctx.hrs.map(function(h){ return C.tempValue(feels ? h.feels : h.temp); });
            var other = ctx.hrs.map(function(h){ return C.tempValue(feels ? h.temp : h.feels); });
            var mm = minMax(vals.concat(feels ? other : []));
            var big = ctx.isToday ?
                bigHTML(C.temp(feels ? m.current.feels : m.current.temp), fmt("dt/hl", "H:{max} L:{min}", {max: C.temp(feels ? day.feelsMax : day.max), min: C.temp(feels ? day.feelsMin : day.min)}), C.icon(m.current.code, m.current.isDay)) :
                bigHTML(C.temp(feels ? day.feelsMax : day.max) + ' <small style="opacity:.6">' + C.temp(feels ? day.feelsMin : day.min) + '</small>', C.conditionName(day.code, true), C.icon(day.code, true));
            body.innerHTML = '<div class="dt-big" id="dtBig">' + big + '</div><div class="dt-chart" id="dtChart"></div>' +
                '<div class="dt-seg"><button data-feels="0" class="' + (feels ? "" : "on") + '">' + esc(tr("dt/actual", "Actual")) + '</button>' +
                '<button data-feels="1" class="' + (feels ? "on" : "") + '">' + esc(detailName("feels")) + '</button></div>' +
                '<div class="dt-text">' + esc(dayStory(ctx)) + '</div>';
            var hiI = indexOfExtreme(vals, true), loI = indexOfExtreme(vals, false);
            var bigEl = $id("dtBig");
            chart($id("dtChart"), {
                values: vals, values2: feels ? other : null,
                color: tempColorOf, area: true,
                yTicks: WxChart.niceTicks(mm[0] - 1, mm[1] + 1, 4), yFmt: function(v){ return v + "°"; },
                nowIndex: ctx.nowIndex,
                marks: [{i: hiI, v: vals[hiI], text: tr("chart/high", "H")}, {i: loI, v: vals[loI], text: tr("chart/low", "L"), below: true}],
                top: topIcons(ctx), height: 210,
                scrub: scrubber(bigEl, big, ctx, function(h){
                    return bigHTML(C.temp(feels ? h.feels : h.temp), C.fmtHour(h.t) + " · " + C.conditionName(h.code, h.isDay), C.icon(h.code, h.isDay));
                })
            });
            body.querySelectorAll(".dt-seg button").forEach(function(b){
                b.addEventListener("click", function(){
                    state.detailFeels = b.getAttribute("data-feels") === "1";
                    renderDetail();
                });
            });
            popChart(body, ctx);
        },

        precip: function(body, ctx){
            var day = ctx.day;
            var total = C.precip(day.precipSum || 0);
            var big = bigHTML(esc(total.value) + "<small>" + esc(total.unit) + "</small>", tr("dt/precipTotal", "Total for the day"));
            var vals = ctx.hrs.map(function(h){ return h.precip || 0; });
            var max = Math.max(8, Math.max.apply(null, vals));
            body.innerHTML = '<div class="dt-big" id="dtBig">' + big + '</div><div class="dt-chart" id="dtChart"></div>' +
                '<div class="dt-text">' + esc(day.precipSum >= 0.1 ? fmt("dt/precipStory", "{amount} of precipitation is expected.", {amount: total.value + " " + total.unit}) : tr("dt/precipNone", "No precipitation is expected.")) + '</div>';
            chart($id("dtChart"), {
                values: vals, bars: true, color: "#64d2ff", yMin: 0, yMax: max, yMap: Math.sqrt,
                yTicks: [0, 1, 4, 8], yFmt: function(v){
                    return esc(v === 0 ? "" : (v <= 1 ? tr("dt/light", "Light") : (v <= 4 ? tr("dt/moderate", "Moderate") : tr("dt/heavy", "Heavy"))));
                },
                nowIndex: ctx.nowIndex, height: 190, yLabelWidth: 64,
                scrub: scrubber($id("dtBig"), big, ctx, function(h){
                    var p = C.precip(h.precip || 0);
                    return bigHTML(esc(p.value) + "<small>" + esc(p.unit) + "</small>", C.fmtHour(h.t));
                })
            });
            popChart(body, ctx);
        },

        uv: function(body, ctx){
            var vals = ctx.hrs.map(function(h){ return h.uv; });
            var peakI = indexOfExtreme(vals, true);
            var peak = ctx.day.uvMax !== null ? ctx.day.uvMax : (vals[peakI] || 0);
            var cur = ctx.isToday ? (ctx.m.current.uv || 0) : peak;
            var big = bigHTML(String(Math.round(cur)), uvLevel(cur));
            var win = uvWindow(ctx.m, ctx.day.t);
            var story = fmt("dt/uvPeak", "Peaks at {uv} ({level}) around {time}.", {uv: Math.round(peak), level: uvLevel(peak), time: peakI >= 0 ? C.fmtHour(ctx.hrs[peakI].t) : "--"}) + " " +
                (win ? fmt("uv/window", "Use sun protection {from} to {to}.", {from: C.fmtHour(win.from), to: C.fmtHour(win.to)}) : tr("dt/uvNone", "No sun protection is needed."));
            body.innerHTML = '<div class="dt-big" id="dtBig">' + big + '</div><div class="dt-chart" id="dtChart"></div>' +
                '<div class="dt-text">' + esc(story) + '</div>' +
                '<div class="dt-note">' + esc(tr("dt/uvNote", "The UV index measures the strength of the sun's ultraviolet light. From 3 upwards, protect your skin.")) + '</div>';
            chart($id("dtChart"), {
                values: vals, color: uvColor, area: true, yMin: 0, yMax: Math.max(11, peak + 1), yTicks: [0, 2, 4, 6, 8, 10],
                nowIndex: ctx.nowIndex, height: 190,
                scrub: scrubber($id("dtBig"), big, ctx, function(h){
                    return bigHTML(String(Math.round(h.uv || 0)), C.fmtHour(h.t) + " · " + uvLevel(h.uv || 0));
                })
            });
        },

        wind: function(body, ctx){
            var conv = function(kmh){ var v = C.windValue(kmh); return v === null ? null : Math.round(v * 10) / 10; };
            var vals = ctx.hrs.map(function(h){ return conv(h.wind); });
            var gusts = ctx.hrs.map(function(h){ return conv(h.gust); });
            var cur = ctx.isToday ? ctx.m.current.wind : ctx.day.windMax;
            var p = C.windParts(cur);
            var big = bigHTML(esc(p.value) + "<small>" + esc(p.unit) + "</small>", fmt("wind/gusts", "Gusts: {speed}", {speed: C.gust(ctx.isToday ? ctx.m.current.gust : ctx.day.gustMax)}));
            var mm = minMax(vals.concat(gusts));
            var arrows = [];
            for (var i = 0; i < ctx.hrs.length; i += 2){
                var dir = ctx.hrs[i].windDir;
                arrows.push({i: i + 1, svg: '<svg width="20" height="20" viewBox="0 0 20 20"><g transform="rotate(' + (dir + 180) + ' 10 10)"><path d="M10 3 L14 12 L10 10 L6 12 Z" fill="#fff"/></g></svg>'});
            }
            body.innerHTML = '<div class="dt-big" id="dtBig">' + big + '</div><div class="dt-chart" id="dtChart"></div>' +
                '<div class="dt-text">' + esc(fmt("dt/windStory", "Wind up to {wind}, gusts up to {gust}. Mostly from the {dir}.", {wind: C.wind(ctx.day.windMax), gust: C.gust(ctx.day.gustMax), dir: dirName(ctx.day.windDir || 0)})) + '</div>' +
                '<div class="dt-note">' + esc(tr("dt/windNote", "The dashed line shows gusts, the arrows the direction the wind blows to.")) + '</div>';
            chart($id("dtChart"), {
                values: vals, values2: gusts, color: "#8fd3ff", area: true, yMin: 0, yTicks: WxChart.niceTicks(0, mm[1] + 1, 4),
                nowIndex: ctx.nowIndex, top: arrows, height: 200,
                scrub: scrubber($id("dtBig"), big, ctx, function(h){
                    var hp = C.windParts(h.wind);
                    return bigHTML(esc(hp.value) + "<small>" + esc(hp.unit) + "</small>", C.fmtHour(h.t) + " · " + dirName(h.windDir || 0) + " · " + fmt("wind/gusts", "Gusts: {speed}", {speed: C.gust(h.gust || 0)}));
                })
            });
        },

        feels: function(body, ctx){
            var vals = ctx.hrs.map(function(h){ return C.tempValue(h.feels); });
            var actual = ctx.hrs.map(function(h){ return C.tempValue(h.temp); });
            var mm = minMax(vals.concat(actual));
            var big = bigHTML(C.temp(ctx.isToday ? ctx.m.current.feels : ctx.day.feelsMax), fmt("dt/actualIs", "Actual: {temp}", {temp: C.temp(ctx.isToday ? ctx.m.current.temp : ctx.day.max)}));
            body.innerHTML = '<div class="dt-big" id="dtBig">' + big + '</div><div class="dt-chart" id="dtChart"></div>' +
                '<div class="dt-text">' + esc(fmt("dt/feelsStory", "Feels like {min} at the coolest and {max} at the warmest.", {min: C.temp(ctx.day.feelsMin), max: C.temp(ctx.day.feelsMax)})) + '</div>' +
                '<div class="dt-note">' + esc(tr("dt/feelsNote", "Feels like takes humidity and wind into account. The dashed line is the actual temperature.")) + '</div>';
            chart($id("dtChart"), {
                values: vals, values2: actual, color: tempColorOf, area: true,
                yTicks: WxChart.niceTicks(mm[0] - 1, mm[1] + 1, 4), yFmt: function(v){ return v + "°"; },
                nowIndex: ctx.nowIndex, top: topIcons(ctx), height: 210,
                scrub: scrubber($id("dtBig"), big, ctx, function(h){
                    return bigHTML(C.temp(h.feels), C.fmtHour(h.t) + " · " + fmt("dt/actualIs", "Actual: {temp}", {temp: C.temp(h.temp)}));
                })
            });
        },

        humidity: function(body, ctx){
            var vals = ctx.hrs.map(function(h){ return h.hum; });
            var avg = Math.round(vals.reduce(function(a, b){ return a + (b || 0); }, 0) / Math.max(1, vals.length));
            var dews = minMax(ctx.hrs.map(function(h){ return h.dew; }));
            var big = bigHTML((ctx.isToday ? Math.round(ctx.m.current.hum || 0) : avg) + "%", ctx.isToday ? fmt("hum/dew", "The dew point is {dew} right now.", {dew: C.temp(ctx.m.current.dew)}) : fmt("dt/humAvg", "Average {pct}%", {pct: avg}));
            body.innerHTML = '<div class="dt-big" id="dtBig">' + big + '</div><div class="dt-chart" id="dtChart"></div>' +
                '<div class="dt-text">' + esc(fmt("dt/humStory", "Average humidity is {pct}%. The dew point ranges from {min} to {max}.", {pct: avg, min: C.temp(dews[0]), max: C.temp(dews[1])})) + '</div>' +
                '<div class="dt-note">' + esc(tr("dt/humNote", "Relative humidity is the amount of moisture in the air compared to the most it could hold. The dew point tells how humid it feels.")) + '</div>';
            chart($id("dtChart"), {
                values: vals, color: "#5ac8fa", area: true, yMin: 0, yMax: 100, yTicks: [0, 25, 50, 75, 100], yFmt: function(v){ return v + "%"; },
                nowIndex: ctx.nowIndex, height: 190,
                scrub: scrubber($id("dtBig"), big, ctx, function(h){
                    return bigHTML(Math.round(h.hum || 0) + "%", C.fmtHour(h.t) + " · " + fmt("dt/dewIs", "Dew point {dew}", {dew: C.temp(h.dew)}));
                })
            });
        },

        visibility: function(body, ctx){
            var vals = ctx.hrs.map(function(h){ return h.vis === null ? null : Math.round(C.distanceValue(h.vis) * 10) / 10; });
            var mm = minMax(vals);
            var cur = ctx.isToday ? (ctx.m.current.vis || (ctx.hrs[Math.floor(ctx.nowIndex)] || {}).vis || 0) : ctx.hrs.reduce(function(a, h){ return Math.max(a, h.vis || 0); }, 0);
            var d = C.distance(cur);
            var big = bigHTML(esc(d.value) + "<small>" + esc(d.unit) + "</small>", visibilityText(cur));
            var unit = C.unitLabel(C.getUnits().distance);
            body.innerHTML = '<div class="dt-big" id="dtBig">' + big + '</div><div class="dt-chart" id="dtChart"></div>' +
                '<div class="dt-text">' + esc(fmt("dt/visStory", "Visibility ranges from {min} to {max}.", {min: mm[0] + " " + unit, max: mm[1] + " " + unit})) + '</div>';
            chart($id("dtChart"), {
                values: vals, color: "#9ad0ff", area: true, yMin: 0, yTicks: WxChart.niceTicks(0, mm[1], 4),
                nowIndex: ctx.nowIndex, height: 190,
                scrub: scrubber($id("dtBig"), big, ctx, function(h){
                    var hd = C.distance(h.vis || 0);
                    return bigHTML(esc(hd.value) + "<small>" + esc(hd.unit) + "</small>", C.fmtHour(h.t));
                })
            });
        },

        pressure: function(body, ctx){
            var conv = function(v){ return v === null ? null : Math.round(C.pressureValue(v) * 100) / 100; };
            var vals = ctx.hrs.map(function(h){ return conv(h.pressure); });
            var mm = minMax(vals);
            var cur = ctx.isToday ? ctx.m.current.pressure : (ctx.hrs[12] || ctx.hrs[0] || {}).pressure;
            var p = C.pressure(cur || 0);
            var trend = ctx.isToday ? pressureTrend(ctx.m, ctx.now) : 0;
            var trendText = trend > 0 ? tr("dt/rising", "Rising") : (trend < 0 ? tr("dt/falling", "Falling") : tr("dt/steady", "Steady"));
            var big = bigHTML(esc(p.value) + "<small>" + esc(p.unit) + "</small>", ctx.isToday ? trendText : "");
            var lo = C.pressure(Math.min.apply(null, ctx.hrs.map(function(h){ return h.pressure || 9999; })));
            var hi = C.pressure(Math.max.apply(null, ctx.hrs.map(function(h){ return h.pressure || 0; })));
            body.innerHTML = '<div class="dt-big" id="dtBig">' + big + '</div><div class="dt-chart" id="dtChart"></div>' +
                '<div class="dt-text">' + esc(fmt("dt/pressStory", "Pressure ranges from {min} to {max}.", {min: lo.value + " " + lo.unit, max: hi.value + " " + hi.unit})) + '</div>' +
                '<div class="dt-note">' + esc(tr("dt/pressNote", "Falling pressure often brings clouds and rain, rising pressure clearer weather.")) + '</div>';
            var span = Math.max(mm[1] - mm[0], C.getUnits().pressure === "inhg" ? 0.1 : 4);
            chart($id("dtChart"), {
                values: vals, color: "#c9b8ff", area: true,
                yTicks: WxChart.niceTicks(mm[0] - span * 0.2, mm[1] + span * 0.2, 4), nowIndex: ctx.nowIndex, height: 190, yLabelWidth: 52,
                scrub: scrubber($id("dtBig"), big, ctx, function(h){
                    var hp = C.pressure(h.pressure || 0);
                    return bigHTML(esc(hp.value) + "<small>" + esc(hp.unit) + "</small>", C.fmtHour(h.t));
                })
            });
        },

        sun: function(body, ctx){
            var m = ctx.m, day = ctx.day;
            var tw = WxAstro.twilight(day.t, m.offset, m.lat, m.lon);
            var length = day.sunset - day.sunrise;
            var prev = m.days[ctx.di - 1];
            var alts = [];
            for (var i = 0; i < 24; i++){
                alts.push(Math.round(WxAstro.sunAltitude(day.t + i * 3600000 - m.offset, m.lat, m.lon) * 10) / 10);
            }
            var hm = function(ms){
                var mins = Math.round(ms / 60000);
                return fmt("dt/hm", "{h} h {m} min", {h: Math.floor(mins / 60), m: mins % 60});
            };
            var change = "";
            if (prev && !isNaN(prev.sunset)){
                var diff = Math.round((length - (prev.sunset - prev.sunrise)) / 60000);
                change = diff === 0 ? tr("dt/sameLength", "About as long as the day before.") :
                    fmt(diff > 0 ? "dt/longer" : "dt/shorter", diff > 0 ? "{n} min longer than the day before." : "{n} min shorter than the day before.", {n: Math.abs(diff)});
            }
            var big = bigHTML(esc(C.fmtTime(day.sunrise)) + ' <small style="opacity:.6">' + esc(C.fmtTime(day.sunset)) + '</small>', fmt("dt/daylight", "Daylight: {len}", {len: hm(length)}));
            var row = function(label, value){ return '<div class="row"><span>' + esc(label) + '</span><span>' + esc(value) + '</span></div>'; };
            body.innerHTML = '<div class="dt-big" id="dtBig">' + big + '</div><div class="dt-chart" id="dtChart"></div>' +
                '<div class="dt-rows">' +
                row(tr("dt/firstLight", "First light"), tw.dawn ? C.fmtTime(tw.dawn) : "--") +
                row(tr("hour/sunrise", "Sunrise"), C.fmtTime(day.sunrise)) +
                row(tr("hour/sunset", "Sunset"), C.fmtTime(day.sunset)) +
                row(tr("dt/lastLight", "Last light"), tw.dusk ? C.fmtTime(tw.dusk) : "--") +
                row(tr("dt/totalDaylight", "Total daylight"), hm(length)) +
                '</div>' + (change ? '<div class="dt-text">' + esc(change) + '</div>' : "") +
                '<div class="dt-note">' + esc(tr("dt/sunNote", "The curve shows the height of the sun over the horizon through the day.")) + '</div>';
            var mm = minMax(alts);
            chart($id("dtChart"), {
                values: alts, color: function(v){ return v >= 0 ? "#ffd60a" : "#5b6f99"; }, area: false,
                yTicks: [Math.floor(mm[0] / 30) * 30, 0, Math.ceil(Math.max(1, mm[1]) / 30) * 30], yFmt: function(v){ return v + "°"; },
                nowIndex: ctx.nowIndex, height: 170
            });
        },

        moon: function(body, ctx){
            var m = ctx.m, day = ctx.day;
            var noon = day.t + 12 * 3600000 - m.offset;
            var ph = WxAstro.moonPhase(ctx.isToday ? ctx.now - m.offset : noon);
            var times = WxAstro.moonTimes(day.t, m.offset, m.lat, m.lon);
            var nextFull = WxAstro.nextPhase(noon, 0.5), nextNew = WxAstro.nextPhase(noon, 0);
            var dateOf = function(ms){ return C.format(ms + m.offset, {month: "short", day: "numeric", weekday: "short"}); };
            var row = function(label, value){ return '<div class="row"><span>' + esc(label) + '</span><span>' + esc(value) + '</span></div>'; };
            var strip = "";
            for (var k = 0; k < 8; k++){
                var t = day.t + k * 86400000;
                strip += '<div>' + WxAstro.moonSVG(WxAstro.moonPhase(t + 12 * 3600000 - m.offset).phase, 30, m.lat < 0) + esc(C.format(t, {day: "numeric"}).replace(/\D+$/, "")) + '</div>';
            }
            body.innerHTML = '<div class="dt-big">' + bigHTML(esc(phaseName(ph.key)), fmt("moon/illum", "Illumination: {pct}%", {pct: Math.round(ph.illumination * 100)})) + '</div>' +
                '<div class="dt-moon">' + WxAstro.moonSVG(ph.phase, 150, m.lat < 0) + '</div>' +
                '<div class="dt-rows">' +
                row(tr("moon/rise", "Moonrise"), times.rise ? C.fmtTime(times.rise) : "--") +
                row(tr("moon/set", "Moonset"), times.set ? C.fmtTime(times.set) : "--") +
                row(tr("moon/age", "Moon age"), fmt("moon/days", "{n} days", {n: ph.age.toFixed(1)})) +
                row(tr("moon/nextFull", "Next full moon"), dateOf(nextFull)) +
                row(tr("moon/nextNew", "Next new moon"), dateOf(nextNew)) +
                '</div><div class="dt-moonstrip">' + strip + '</div>';
        },

        aqi: function(body, ctx){
            var hrs = (ctx.m.air ? ctx.m.air.hours : []).filter(function(h){ return h.t >= ctx.day.t && h.t < ctx.day.t + 86400000; });
            if (!hrs.length){
                body.innerHTML = '<div class="dt-text">' + esc(tr("dt/aqiNone", "The air quality forecast covers the next five days.")) + '</div>';
                return;
            }
            var vals = hrs.map(function(h){ return h.aqi; });
            var mm = minMax(vals);
            var cur = ctx.isToday ? ctx.m.air.aqi : mm[1];
            var info = aqiInfo(cur);
            var big = bigHTML(String(Math.round(cur)), info.name);
            var fake = {hrs: hrs};
            body.innerHTML = '<div class="dt-big" id="dtBig">' + big + '</div><div class="dt-chart" id="dtChart"></div>' +
                '<div class="dt-text">' + esc(dayText(ctx, "dt/aqiToday", "Highest today: {aqi} ({cat}).", "dt/aqiOn", "Highest on {day}: {aqi} ({cat}).", {aqi: Math.round(mm[1]), cat: aqiInfo(mm[1]).name})) + '</div>' +
                '<div class="dt-note">' + esc(tr("aqi/note/" + info.key, aqiNote(info.key))) + '</div>' +
                (ctx.isToday ? '<div class="dt-rows"><div class="row"><span>PM2.5</span><span>' + Math.round(ctx.m.air.pm25 || 0) + ' µg/m³</span></div><div class="row"><span>PM10</span><span>' + Math.round(ctx.m.air.pm10 || 0) + ' µg/m³</span></div></div>' : "");
            chart($id("dtChart"), {
                values: vals, color: function(v){ return aqiInfo(v).color; }, area: true, yMin: 0,
                yTicks: WxChart.niceTicks(0, Math.max(100, mm[1]), 4), nowIndex: ctx.nowIndex, height: 190,
                scrub: scrubber($id("dtBig"), big, fake, function(h){
                    return bigHTML(String(Math.round(h.aqi || 0)), C.fmtHour(h.t) + " · " + aqiInfo(h.aqi || 0).name);
                })
            });
        }
    };

    function aqiNote(key){
        return {
            good: "Air quality is satisfactory and poses little or no risk.",
            moderate: "Air quality is acceptable. Unusually sensitive people should consider limiting long outdoor exertion.",
            sensitive: "Sensitive groups may feel effects. Most people are unlikely to be affected.",
            unhealthy: "Everyone may begin to feel effects. Limit long outdoor exertion.",
            veryUnhealthy: "Health alert: everyone may feel more serious effects.",
            hazardous: "Health warning of emergency conditions. Avoid going outside."
        }[key];
    }

    //One sentence about a day for the conditions detail
    function dayStory(ctx){
        var day = ctx.day;
        var s = fmt("dt/story", "{cond}. High {max}, low {min}.", {cond: C.conditionName(day.code, true), max: C.temp(day.max), min: C.temp(day.min)});
        if (day.popMax >= 30 && C.isWet(day.code)){
            s += " " + fmt("dt/storyPop", "Chance of precipitation {pct}%.", {pct: Math.round(day.popMax)});
        }
        return s;
    }

    function bindDetail(){
        $id("cards").addEventListener("click", function(e){
            var row = e.target.closest(".day[data-day]");
            if (row){
                openDetail("conditions", parseInt(row.getAttribute("data-day"), 10));
                return;
            }
            if (e.target.closest(".hscroll")){ return; }
            var card = e.target.closest("[data-detail]");
            if (card){
                openDetail(card.getAttribute("data-detail"));
            }
        });
        $id("dtClose").addEventListener("click", closeDetail);
        $id("dtType").addEventListener("change", function(){
            if (state.detail){
                state.detail.type = this.value;
                renderDetail();
                markActiveCard();
            }
        });
        $id("dtDays").addEventListener("click", function(e){
            var dd = e.target.closest(".dd[data-day]");
            if (dd && state.detail){
                state.detail.day = parseInt(dd.getAttribute("data-day"), 10);
                renderDetail();
                markActiveCard();
            }
        });
        $id("dtPrev").addEventListener("click", function(){ shiftDetailDay(-1); });
        $id("dtNext").addEventListener("click", function(){ shiftDetailDay(1); });
    }

    function shiftDetailDay(delta){
        if (!state.detail){ return; }
        state.detail.day += delta;
        renderDetail();
        markActiveCard();
    }

    /* ===============================================================
        Units menu
    =============================================================== */
    function renderMenu(){
        var u = C.getUnits();
        var seg = function(kind, options){
            return '<div class="m-seg">' + options.map(function(o){
                return '<button data-kind="' + kind + '" data-v="' + o + '" class="' + (u[kind] === o ? "on" : "") + '">' + esc(o === "c" ? "°C" : (o === "f" ? "°F" : C.unitLabel(o))) + '</button>';
            }).join("") + '</div>';
        };
        var html = '<div class="m-title">' + esc(tr("menu/units", "Units")) + '</div>' +
            '<div class="m-row"><span>' + esc(tr("menu/temp", "Temperature")) + '</span>' + seg("temp", ["c", "f"]) + '</div>' +
            '<div class="m-row"><span>' + esc(tr("menu/wind", "Wind")) + '</span>' + seg("wind", ["kmh", "mph", "ms", "kn", "bft"]) + '</div>' +
            '<div class="m-row"><span>' + esc(tr("menu/precip", "Precipitation")) + '</span>' + seg("precip", ["mm", "in"]) + '</div>' +
            '<div class="m-row"><span>' + esc(tr("menu/pressure", "Pressure")) + '</span>' + seg("pressure", ["hpa", "inhg", "mmhg"]) + '</div>' +
            '<div class="m-row"><span>' + esc(tr("menu/distance", "Distance")) + '</span>' + seg("distance", ["km", "mi"]) + '</div>';
        if (navigator.geolocation && window.isSecureContext){
            html += '<div class="m-sep"></div><label class="m-row"><span>' + esc(tr("menu/location", "Show my location")) + '</span><input type="checkbox" id="useLoc"' + (state.prefs.useLocation ? " checked" : "") + '></label>';
        }
        html += '<div class="m-sep"></div><div class="m-row" style="color:var(--text2);font-size:12px;line-height:1.4">' + esc(tr("menu/cache", "Forecasts are kept on the server for 30 minutes. Refresh fetches a new copy.")) + '</div>';
        $id("menu").innerHTML = html;
    }

    function toggleMenu(show){
        var menu = $id("menu");
        var open = (show === undefined) ? !menu.classList.contains("open") : show;
        if (open){ renderMenu(); }
        menu.classList.toggle("open", open);
    }

    function bindMenu(){
        $id("moreBtn").addEventListener("click", function(e){ e.stopPropagation(); toggleMenu(); });
        $id("mobMore").addEventListener("click", function(e){ e.stopPropagation(); toggleMenu(); });
        $id("menu").addEventListener("click", function(e){
            e.stopPropagation();
            var b = e.target.closest("button[data-kind]");
            if (!b){ return; }
            state.prefs.units[b.getAttribute("data-kind")] = b.getAttribute("data-v");
            C.setUnits(state.prefs.units);
            savePrefs();
            renderMenu();
            renderList();
            renderMain();
        });
        $id("menu").addEventListener("change", function(e){
            if (e.target.id !== "useLoc"){ return; }
            state.prefs.useLocation = e.target.checked;
            if (!state.prefs.useLocation){
                setCurrent(null);
                savePrefs();
                renderList();
                renderMain();
            } else {
                locate().then(function(pos){
                    setCurrent(pos);
                    savePrefs();
                    renderList();
                    if (state.current){
                        state.selected = 0;
                        loadPlace(state.current);
                    }
                    renderMain();
                });
            }
        });
        document.addEventListener("click", function(){ toggleMenu(false); });
    }

    /* ===============================================================
        Misc
    =============================================================== */
    var toastTimer = null;
    function toast(text){
        var t = $id("toast");
        t.textContent = text;
        t.classList.add("show");
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function(){ t.classList.remove("show"); }, 2600);
    }

    function refresh(){
        var p = onScreen();
        if (!p){ return; }
        var btn = $id("refreshBtn");
        btn.classList.add("spinning");
        loadPlace(p, true).then(function(){
            btn.classList.remove("spinning");
            var d = state.data[placeId(p)];
            if (d && d.error){
                toast(tr("msg/refreshFailed", "Could not refresh the forecast"));
            }
        });
    }

    function bindSwipe(){
        var sc = $id("scroller");
        var sx = 0, sy = 0, tracking = false;
        sc.addEventListener("touchstart", function(e){
            if (!document.body.classList.contains("narrow") || e.touches.length !== 1){ return; }
            sx = e.touches[0].clientX;
            sy = e.touches[0].clientY;
            tracking = true;
        }, {passive: true});
        sc.addEventListener("touchend", function(e){
            if (!tracking){ return; }
            tracking = false;
            var t = e.changedTouches[0];
            var dx = t.clientX - sx, dy = t.clientY - sy;
            if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 2 && !state.preview){
                if (e.target.closest(".hours, .dt-chart")){ return; }
                selectPlace(state.selected + (dx < 0 ? 1 : -1), dx < 0 ? 1 : -1);
            }
        }, {passive: true});
    }

    function bindScroll(){
        var sc = $id("scroller");
        sc.addEventListener("scroll", function(){
            var y = sc.scrollTop;
            $id("hero").style.opacity = Math.max(0, 1 - y / 160).toFixed(2);
            $id("topTitle").classList.toggle("show", y > 150);
        }, {passive: true});
    }

    function bindKeys(){
        document.addEventListener("keydown", function(e){
            if (e.key !== "Escape"){ return; }
            if ($id("menu").classList.contains("open")){
                toggleMenu(false);
            } else if (state.detail){
                closeDetail();
            } else if ($id("app").classList.contains("list-open") && places().length){
                $id("app").classList.remove("list-open");
            }
        });
    }

    function bindChrome(){
        $id("sbClose").addEventListener("click", function(){
            $id("app").classList.add("sb-hidden");
            setTimeout(updateLayout, 280);
        });
        $id("sbOpen").addEventListener("click", function(){
            $id("app").classList.remove("sb-hidden");
            setTimeout(updateLayout, 280);
        });
        $id("editBtn").addEventListener("click", function(){ setEditing(!state.editing); });
        $id("refreshBtn").addEventListener("click", refresh);
        $id("previewAdd").addEventListener("click", addPreview);
        $id("previewCancel").addEventListener("click", cancelPreview);
        $id("mobList").addEventListener("click", function(){
            $id("app").classList.add("list-open");
        });
        window.addEventListener("resize", updateLayout);
        if (typeof ResizeObserver !== "undefined"){
            new ResizeObserver(function(){ updateLayout(); }).observe($id("main"));
        }
    }

    /* ===============================================================
        Start
    =============================================================== */
    function start(){
        C.ensureSprite();
        document.body.classList.toggle("cjk", /^(zh|ja)/i.test(C.lang()));
        if (typeof ao_module_setWindowTitle === "function"){
            try { ao_module_setWindowTitle(tr("app/title", "Weather")); } catch (e) {}
        }
        $id("searchInput").setAttribute("placeholder", tr("search/placeholder", "Search for a city"));
        updateLayout();
        bindChrome();
        bindListEvents();
        bindSearch();
        bindDetail();
        bindMenu();
        bindSwipe();
        bindScroll();
        bindKeys();
        renderList();
        renderMain();

        C.loadPrefs().then(function(prefs){
            state.prefs = prefs;
            state.prefs.units = prefs.units || {};
            C.setUnits(state.prefs.units);
        }).catch(function(e){
            toast(tr("msg/prefsFailed", "Could not load your places") + " (" + e.message + ")");
        }).then(function(){
            renderList();
            return locate();
        }).then(function(pos){
            var moved = setCurrent(pos);
            if (state.current && moved){
                //Remembered (rounded) for the desktop widget
                savePrefs();
            }
            if (!state.prefs.saved && !state.prefs.places.length && !state.current){
                return firstRunPlace().then(function(p){
                    if (p){
                        state.prefs.places.push(p);
                        savePrefs();
                    }
                });
            }
        }).then(function(){
            if (!places().length && document.body.classList.contains("narrow")){
                $id("app").classList.add("list-open");
            }
            renderList();
            renderMain();
            return loadAll(false);
        });

        setInterval(function(){ loadAll(false); }, AUTO_RELOAD);
        //Local times on the place cards
        setInterval(renderList, 30000);
    }

    if (typeof applocale !== "undefined" && applocale){
        C.setLocale(applocale);
        applocale.init("locale/weather.json", function(){
            applocale.translate();
            start();
        }, start);
    } else {
        start();
    }
})();
