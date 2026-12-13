/*
    ArozOS Desktop - Widgets

    Weather and calendar widgets in the top right corner of the desktop,
    both off unless the user turns them on in System Settings > Desktop >
    Widgets (SystemAO/desktop/settings/widgets.html). Each is a desktop
    preference ("widget-weather", "widget-calendar": "true" when on,
    removed when off). The settings page calls setDesktopWidget directly
    when it runs inside this desktop and announces every change on
    localStorage (desktop/widgetsChanged) for a desktop in another tab.

    Weather: the first place of the Weather app (its "My Location" when the
    app last knew it), read through the Weather app's backend, which
    caches every forecast on the server. Weather/js/weathercore.js and
    Weather/locale/weather.json are loaded on first use, so the desktop
    pays nothing while the widget is off. Needs the Weather module.

    Calendar: today's date (with the lunar day in Chinese), today's events
    and the coming week from the Calendar app (Calendar/backend/
    listEvents.agi, read only). Needs the Calendar module for the events.

    Look: solid while the desktop has the focus (no window open, or only
    minimized ones), glass while a window is open (#desktopWidgets.glass,
    widgets.css). Windows are watched with MutationObservers, only while a
    widget is on.

    Part of desktop.html, see README.md in this folder for the load order.
*/

const DESKTOP_WIDGETS = ["weather", "calendar"];
const DESKTOP_WIDGET_PREF = {weather: "widget-weather", calendar: "widget-calendar"};
const WIDGET_WEATHER_RELOAD = 15 * 60 * 1000;
const WIDGET_CALENDAR_RELOAD = 5 * 60 * 1000;

var desktopWidgetState = {
    enabled: {weather: false, calendar: false},
    weatherReady: null,         //Promise: weathercore.js and its locale loaded
    weatherFetched: 0,
    calendarFetched: 0,
    timers: {},
    focused: true,
    watching: false,
    dayKey: ""
};

function widgetStr(key, fallback){
    return (typeof applocale != "undefined" && applocale.getString) ? applocale.getString("widget/" + key, fallback) : fallback;
}

function widgetEsc(text){
    return $("<div></div>").text(text == null ? "" : String(text)).html();
}

function initDesktopWidgets(){
    var pending = DESKTOP_WIDGETS.length;
    DESKTOP_WIDGETS.forEach(function(name){
        $.ajax({
            url: "system/desktop/preference",
            method: "POST",
            data: {preference: DESKTOP_WIDGET_PREF[name]},
            success: function(data){
                desktopWidgetState.enabled[name] = (data === "true");
            },
            complete: function(){
                pending--;
                if (pending == 0){
                    desktopWidgetsApply();
                }
            }
        });
    });

    window.addEventListener("storage", function(e){
        if (e.key !== "desktop/widgetsChanged" || !e.newValue){
            return;
        }
        try {
            var change = JSON.parse(e.newValue);
            if (DESKTOP_WIDGETS.indexOf(change.widget) >= 0){
                setDesktopWidget(change.widget, change.enabled === true);
            }
        } catch (err) {}
    });

    //The calendar moves on at midnight
    setInterval(function(){
        if (!desktopWidgetState.enabled.calendar){
            return;
        }
        var key = ncDateKey(new Date());
        if (key !== desktopWidgetState.dayKey){
            widgetCalendarLoad();
        }
    }, 60 * 1000);
}

//Called by System Settings > Desktop > Widgets
function setDesktopWidget(name, enabled){
    if (DESKTOP_WIDGETS.indexOf(name) < 0){
        return;
    }
    desktopWidgetState.enabled[name] = (enabled === true);
    desktopWidgetsApply();
}

function desktopWidgetsApply(){
    var box = $("#desktopWidgets");
    var any = false;
    DESKTOP_WIDGETS.forEach(function(name){
        var el = box.children('.dtWidget[data-widget="' + name + '"]');
        if (desktopWidgetState.enabled[name]){
            any = true;
            if (el.length == 0){
                widgetCreate(name);
            }
        } else if (el.length > 0){
            el.remove();
            clearInterval(desktopWidgetState.timers[name]);
            delete desktopWidgetState.timers[name];
        }
    });
    box.toggleClass("active", any);
    if (any){
        widgetsWatchWindows();
        widgetsUpdateFocus();
    }
}

function widgetCreate(name){
    var box = $("#desktopWidgets");
    var el = $('<div class="dtWidget" role="button" tabindex="-1"></div>').attr("data-widget", name);
    if (name == "weather"){
        el.addClass("wgWeather").append('<div class="wgSky wsky-none"></div><div class="wgMsg">' + widgetEsc(widgetStr("loading", "Loading...")) + '</div>');
        //Weather comes first
        box.prepend(el);
        widgetWeatherLoad();
        desktopWidgetState.timers.weather = setInterval(widgetWeatherLoad, WIDGET_WEATHER_RELOAD);
    } else {
        el.addClass("wgCalendar");
        box.append(el);
        widgetCalendarRender([], false);
        widgetCalendarLoad();
        desktopWidgetState.timers.calendar = setInterval(widgetCalendarLoad, WIDGET_CALENDAR_RELOAD);
    }
}

/*
    Focus: solid while no window is shown, glass while one is
*/
function widgetsWatchWindows(){
    if (desktopWidgetState.watching){
        return;
    }
    desktopWidgetState.watching = true;
    var scheduled = false;
    var schedule = function(){
        if (!scheduled){
            scheduled = true;
            requestAnimationFrame(function(){
                scheduled = false;
                widgetsUpdateFocus();
            });
        }
    };
    //Shown / hidden (minimize fades out to display:none)
    var windowObserver = new MutationObserver(schedule);
    var watch = function(node){
        if (node.nodeType == 1 && node.classList.contains("floatWindow")){
            windowObserver.observe(node, {attributes: true, attributeFilter: ["style"]});
        }
    };
    document.querySelectorAll("body > .floatWindow").forEach(watch);
    //Opened / closed
    new MutationObserver(function(records){
        records.forEach(function(r){
            r.addedNodes.forEach(watch);
        });
        schedule();
    }).observe(document.body, {childList: true});
}

function widgetsUpdateFocus(){
    var anyShown = false;
    document.querySelectorAll("body > .floatWindow").forEach(function(fw){
        if (fw.style.display !== "none" && getComputedStyle(fw).display !== "none"){
            anyShown = true;
        }
    });
    var focused = !anyShown;
    $("#desktopWidgets").toggleClass("glass", !focused);
    if (focused && !desktopWidgetState.focused){
        //Back on the desktop: catch up with what changed meanwhile
        var now = Date.now();
        if (desktopWidgetState.enabled.calendar && now - desktopWidgetState.calendarFetched > 30 * 1000){
            widgetCalendarLoad();
        }
        if (desktopWidgetState.enabled.weather && now - desktopWidgetState.weatherFetched > 10 * 60 * 1000){
            widgetWeatherLoad();
        }
    }
    desktopWidgetState.focused = focused;
}

/*
    Weather
*/
function widgetWeatherEnsureCore(){
    if (desktopWidgetState.weatherReady){
        return desktopWidgetState.weatherReady;
    }
    desktopWidgetState.weatherReady = new Promise(function(resolve, reject){
        if (typeof WeatherCore != "undefined"){
            resolve();
            return;
        }
        $.ajax({url: "Weather/js/weathercore.js", dataType: "script", cache: true, success: function(){ resolve(); }, error: reject});
    }).then(function(){
        //The strings only: init() would also retitle and restyle the page it runs in
        return new Promise(function(resolve){
            var loc = (typeof NewAppLocale == "function") ? NewAppLocale() : null;
            if (!loc){
                resolve();
                return;
            }
            WeatherCore.setLocale(loc);
            $.ajax({url: "Weather/locale/weather.json", dataType: "json", success: function(data){
                loc.localData = data || {};
            }, complete: function(){ resolve(); }});
        });
    }).then(function(){
        WeatherCore.ensureSprite();
    });
    desktopWidgetState.weatherReady.catch(function(){
        desktopWidgetState.weatherReady = null;
    });
    return desktopWidgetState.weatherReady;
}

function widgetWeatherMessage(text){
    var el = $('#desktopWidgets .dtWidget[data-widget="weather"]');
    el.html('<div class="wgSky wsky-none"></div><div class="wgMsg">' + widgetEsc(text) + '</div>');
}

//The place the widget shows: "My Location" when the app last knew it, else its first place
function widgetWeatherPlace(prefs){
    if (prefs.useLocation !== false && prefs.lastLocation){
        return {current: true, lat: prefs.lastLocation.lat, lon: prefs.lastLocation.lon};
    }
    if (prefs.places && prefs.places.length > 0){
        return prefs.places[0];
    }
    //Never opened the app: the city of the browser's time zone
    var city = WeatherCore.timeZoneCity();
    if (!city){
        return Promise.resolve(null);
    }
    return WeatherCore.search(city).then(function(reply){
        return (reply.results || [])[0] || null;
    }).catch(function(){ return null; });
}

function widgetWeatherLoad(){
    if (!desktopWidgetState.enabled.weather){
        return;
    }
    if (typeof getModuleInfoFromName == "function" && moduleInstalled.length > 0 && getModuleInfoFromName("Weather") == false){
        widgetWeatherMessage(widgetStr("weatherUnavailable", "The Weather app is not available to your account."));
        return;
    }
    var place = null;
    widgetWeatherEnsureCore().then(function(){
        return WeatherCore.loadPrefs();
    }).then(function(prefs){
        WeatherCore.setUnits(prefs.units || {});
        return widgetWeatherPlace(prefs);
    }).then(function(p){
        place = p;
        if (!place){
            throw new Error(widgetStr("weatherNoPlace", "Open Weather to pick a place."));
        }
        return WeatherCore.fetchForecast(place, false);
    }).then(function(env){
        desktopWidgetState.weatherFetched = Date.now();
        widgetWeatherRender(WeatherCore.buildModel(env), place);
    }).catch(function(err){
        var el = $('#desktopWidgets .dtWidget[data-widget="weather"]');
        //Keep the last forecast on screen when a reload fails
        if (el.find(".wgTop").length == 0){
            widgetWeatherMessage((err && err.message) ? err.message : widgetStr("weatherFailed", "Weather is unavailable right now."));
        }
    });
}

function widgetWeatherRender(m, place){
    var C = WeatherCore;
    var el = $('#desktopWidgets .dtWidget[data-widget="weather"]');
    if (el.length == 0){
        return;
    }
    var now = C.nowAt(m);
    var today = m.days[C.dayIndex(m, now)];
    var cur = m.current;
    var arrow = '<svg viewBox="0 0 12 12" fill="currentColor"><path d="M11 1 1 5.3l4.4 1.3L6.7 11z"/></svg>';
    var name = place.current ? C.tr("loc/my", "My Location") : place.name;
    var cjk = /^(zh|ja)/i.test(C.lang());

    //The next hours, with sunrise / sunset where they fall
    var hi = C.hourIndex(m, now);
    var items = [];
    for (var i = hi + 1; i <= hi + 6 && i < m.hours.length; i++){
        var h = m.hours[i];
        items.push({t: h.t, label: C.fmtHour(h.t), icon: C.icon(h.code, h.isDay), temp: C.temp(h.temp)});
    }
    var end = items.length ? items[items.length - 1].t : now;
    m.days.forEach(function(d){
        [["sunrise", d.sunrise], ["sunset", d.sunset]].forEach(function(ev){
            if (ev[1] > now && ev[1] < end){
                var at = m.hours[C.hourIndex(m, ev[1])];
                items.push({t: ev[1], label: C.fmtTime(ev[1]), icon: C.iconSVG(ev[0]), temp: at ? C.temp(at.temp) : ""});
            }
        });
    });
    items.sort(function(a, b){ return a.t - b.t; });
    items = items.slice(0, 6);

    var hl = '<span class="hl"><span class="hl-lab">' + widgetEsc(C.tr("hl/high", "H:")) + '</span>' + C.temp(today.max) + '</span>' +
        '<span class="hl"><span class="hl-lab">' + widgetEsc(C.tr("hl/low", "L:")) + '</span>' + C.temp(today.min) + '</span>';
    var html = '<div class="wgSky wsky-' + C.skyKey(cur.code, cur.isDay) + '"></div>' +
        '<div class="wgTop"><div class="wgLeft">' +
            '<div class="wgPlace">' + widgetEsc(name) + (place.current ? arrow : "") + '</div>' +
            '<div class="wgTemp">' + C.temp(cur.temp) + '</div>' +
        '</div><div class="wgRight">' +
            C.icon(cur.code, cur.isDay) +
            '<div class="wgCond">' + widgetEsc(C.conditionName(cur.code, cur.isDay)) + '</div>' +
            '<div class="wgHL' + (cjk ? " cjk" : "") + '">' + hl + '</div>' +
        '</div></div>' +
        '<div class="wgHours">' + items.map(function(it){
            return '<div class="wgHour"><div class="t">' + widgetEsc(it.label) + '</div>' + it.icon + '<div class="v">' + it.temp + '</div></div>';
        }).join("") + '</div>';
    el.html(html).attr("title", name + " " + C.temp(cur.temp) + " " + C.conditionName(cur.code, cur.isDay));
}

function widgetOpenWeather(){
    if (getModuleInfoFromName("Weather") != false){
        openModule("Weather");
    }
}

/*
    Calendar
*/
const WIDGET_EVENT_COLORS = {
    blue: "#0a84ff", red: "#ff3b30", orange: "#ff9500", green: "#28cd41", purple: "#af52de", teal: "#30b0c7"
};

//初一 ... 三十, the day of the Chinese lunar month
function widgetLunarDay(date){
    try {
        var parts = new Intl.DateTimeFormat("zh-TW-u-ca-chinese", {day: "numeric"}).formatToParts(date);
        var day = parseInt((parts.find(function(p){ return p.type == "day"; }) || {}).value, 10);
        if (!(day >= 1 && day <= 30)){
            return "";
        }
        var digits = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
        if (day <= 10){
            return "初" + digits[day];
        }
        if (day < 20){
            return "十" + digits[day - 10];
        }
        if (day == 20){
            return "二十";
        }
        if (day < 30){
            return "廿" + digits[day - 20];
        }
        return "三十";
    } catch (e) {
        return "";
    }
}

function widgetCalendarLoad(){
    if (!desktopWidgetState.enabled.calendar){
        return;
    }
    var today = new Date();
    desktopWidgetState.dayKey = ncDateKey(today);
    var start = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
    var hasCalendar = (typeof getModuleInfoFromName != "function") || moduleInstalled.length == 0 || getModuleInfoFromName("Calendar") != false;
    if (!hasCalendar){
        widgetCalendarRender([], false);
        return;
    }
    ao_module_agirun("Calendar/backend/listEvents.agi", {from: start, to: start + 8 * 86400000}, function(data){
        if (typeof data == "string"){
            try { data = JSON.parse(data); } catch (e) { data = {}; }
        }
        desktopWidgetState.calendarFetched = Date.now();
        widgetCalendarRender((data && Array.isArray(data.events)) ? data.events : [], true);
    }, function(){
        widgetCalendarRender([], false);
    }, 20000);
}

function widgetEventHTML(ev, withTime){
    var color = WIDGET_EVENT_COLORS[ev.color] || WIDGET_EVENT_COLORS.blue;
    var time = "";
    if (withTime){
        time = ev.allDay ? widgetStr("allDay", "All day") : new Date(ev.start).toLocaleTimeString(ncLanguage(), {hour: "numeric", minute: "2-digit"});
    }
    var day = ncDateKey(new Date(Math.max(ev.start, new Date().setHours(0, 0, 0, 0))));
    return '<div class="wgEvent" data-day="' + day + '" style="--ev-color:' + color + ';--ev-bg:' + color + '1f;--ev-text:' + color + '">' +
        '<span class="dot"><svg viewBox="0 0 10 10" fill="none" stroke="#fff" stroke-width="1.3"><rect x="1.5" y="2" width="7" height="6.5" rx="1.2"/><path d="M1.5 4.2h7M3.5 1v2M6.5 1v2" stroke-linecap="round"/></svg></span>' +
        '<span class="name">' + widgetEsc(ev.title || widgetStr("untitled", "(No title)")) + '</span>' +
        (time ? '<span class="time">' + widgetEsc(time) + '</span>' : "") + '</div>';
}

function widgetCalendarRender(events, available){
    var el = $('#desktopWidgets .dtWidget[data-widget="calendar"]');
    if (el.length == 0){
        return;
    }
    var lang = ncLanguage();
    var now = new Date();
    var format = function(date, options){
        try {
            return date.toLocaleDateString(lang, options);
        } catch (e) {
            return date.toLocaleDateString(undefined, options);
        }
    };
    var dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    var dayMs = 86400000;
    var chinese = /^zh/i.test(lang);

    //Date block: 13 | 初五 | 週日 (Chinese), 13 | SUN DEC elsewhere
    var dateBlock = '<div class="wgDate"><div class="wgDay">' + now.getDate() + '</div>';
    if (chinese){
        var lunar = widgetLunarDay(now);
        if (lunar){
            dateBlock += '<div class="wgStack">' + widgetEsc(lunar) + '</div>';
        }
        dateBlock += '<div class="wgStack weekday">' + widgetEsc(format(now, {weekday: "short"})) + '</div>';
    } else {
        dateBlock += '<div class="wgStack latin weekday">' + widgetEsc(format(now, {weekday: "short"})) +
            '<br><span style="color:inherit;opacity:.7">' + widgetEsc(format(now, {month: "short"})) + '</span></div>';
    }
    dateBlock += '</div>';

    //Today
    var todays = events.filter(function(ev){ return ev.start < dayStart + dayMs && Math.max(ev.end, ev.start) >= dayStart; });
    todays.sort(function(a, b){ return (b.allDay - a.allDay) || (a.start - b.start); });
    var todayHTML = "";
    if (!available && events.length == 0){
        todayHTML = '<div class="wgNone">' + widgetEsc(widgetStr("noEvents", "No events today")) + '</div>';
    } else if (todays.length == 0){
        todayHTML = '<div class="wgNone">' + widgetEsc(widgetStr("noEvents", "No events today")) + '</div>';
    } else {
        todayHTML = todays.slice(0, 2).map(function(ev){ return widgetEventHTML(ev, true); }).join("");
        if (todays.length > 2){
            todayHTML += '<div class="wgMore">' + widgetEsc(widgetStr("more", "+{n} more").replace("{n}", todays.length - 2)) + '</div>';
        }
    }

    //The coming week, grouped by day: what fits the card, two days and three events
    var upcoming = "";
    if (!available){
        upcoming = '<div class="wgNone" style="margin:auto 0">' + widgetEsc(widgetStr("calendarUnavailable", "Calendar is not available")) + '</div>';
    } else {
        var shown = 0, groups = 0, hidden = 0;
        for (var d = 1; d <= 7; d++){
            var from = dayStart + d * dayMs;
            var list = events.filter(function(ev){ return ev.start >= from && ev.start < from + dayMs; });
            if (list.length == 0){
                continue;
            }
            if (groups >= 2 || shown >= 3){
                hidden += list.length;
                continue;
            }
            groups++;
            //"12月16日 星期三" fits the column, "Wednesday, December 16" does not
            var dateStyle = /^(zh|ja|ko)/i.test(lang) ? {month: "long", day: "numeric", weekday: "long"} : {weekday: "short", month: "short", day: "numeric"};
            var label = d == 1 ? widgetStr("tomorrow", "Tomorrow") : format(new Date(from), dateStyle);
            upcoming += '<div class="wgGroup">' + widgetEsc(label) + '</div>';
            list.forEach(function(ev){
                if (shown < 3){
                    upcoming += widgetEventHTML(ev, false);
                    shown++;
                } else {
                    hidden++;
                }
            });
        }
        if (hidden > 0){
            upcoming += '<div class="wgMore">' + widgetEsc(widgetStr("more", "+{n} more").replace("{n}", hidden)) + '</div>';
        }
        if (upcoming == ""){
            upcoming = '<div class="wgNone" style="margin:auto 0">' + widgetEsc(widgetStr("noUpcoming", "No events in the coming week")) + '</div>';
        }
    }

    el.html('<div class="wgCol">' + dateBlock + '<div class="wgToday">' + todayHTML + '</div></div>' +
        '<div class="wgCol">' + upcoming + '</div>');
    el.attr("title", format(now, {year: "numeric", month: "long", day: "numeric", weekday: "long"}));
}

/*
    Clicks and the right click menu
*/
$("#desktopWidgets").on("click", ".dtWidget", function(e){
    var name = $(this).attr("data-widget");
    if (name == "weather"){
        widgetOpenWeather();
        return;
    }
    var pill = $(e.target).closest(".wgEvent");
    ncOpenCalendar(pill.length ? pill.attr("data-day") : ncDateKey(new Date()));
});

//Rows for contextmenu.js; returns true when there is a menu to show
function widgetBuildContextMenu(widget){
    var name = $(widget).attr("data-widget");
    var menu = $("#contextmenu");
    if (name == "weather"){
        if (getModuleInfoFromName("Weather") != false){
            addContextMenuItem(menu, widgetStr("openWeather", "Open Weather"), undefined, "widgetMenuOpen", false, {payload: name});
        }
        addContextMenuItem(menu, widgetStr("refresh", "Refresh"), undefined, "widgetMenuRefresh", false, {payload: name});
    } else {
        if (getModuleInfoFromName("Calendar") != false){
            addContextMenuItem(menu, widgetStr("openCalendar", "Open Calendar"), undefined, "widgetMenuOpen", false, {payload: name});
        }
        addContextMenuItem(menu, widgetStr("refresh", "Refresh"), undefined, "widgetMenuRefresh", false, {payload: name});
    }
    addContextMenuSeperator(menu);
    addContextMenuItem(menu, widgetStr("settings", "Widget Settings"), undefined, "widgetMenuSettings", false);
    addContextMenuItem(menu, widgetStr("remove", "Remove Widget"), undefined, "widgetMenuRemove", false, {payload: name, danger: true});
    return true;
}

function widgetMenuOpen(target, event){
    hideAllContextMenus();
    if (getContextMenuPayload(target) == "weather"){
        widgetOpenWeather();
    } else {
        ncOpenCalendar(ncDateKey(new Date()));
    }
}

function widgetMenuRefresh(target, event){
    hideAllContextMenus();
    if (getContextMenuPayload(target) == "weather"){
        widgetWeatherLoad();
    } else {
        widgetCalendarLoad();
    }
}

function widgetMenuSettings(target, event){
    hideAllContextMenus();
    newFloatWindow({
        url: "SystemAO/system_setting/index.html#" + encodeURIComponent(JSON.stringify({group: "Desktop", name: "Widgets"})),
        appicon: "SystemAO/desktop/img/personalization.png",
        width: 1200,
        height: 580,
        title: "System Settings"
    });
}

function widgetMenuRemove(target, event){
    hideAllContextMenus();
    var name = getContextMenuPayload(target);
    if (DESKTOP_WIDGETS.indexOf(name) < 0){
        return;
    }
    $.ajax({
        url: "system/desktop/preference",
        method: "POST",
        data: {preference: DESKTOP_WIDGET_PREF[name], remove: "true"},
        success: function(){
            setDesktopWidget(name, false);
            try {
                localStorage.setItem("desktop/widgetsChanged", JSON.stringify({widget: name, enabled: false, ts: Date.now()}));
            } catch (e) {}
        }
    });
}
