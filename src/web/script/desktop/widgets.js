/*
    ArozOS Desktop - Widgets

    Widgets on the desktop, in the corner the user picks, all off unless the user
    turns them on in System Settings > Desktop > Widgets (SystemAO/desktop/
    settings/widgets.html). Each is a desktop preference, "widget-<name>":
    "true" for the default size, "small" for the small one, removed when
    off. The settings page calls setDesktopWidget directly when it runs
    inside this desktop and announces every change on localStorage
    (desktop/widgetsChanged) for a desktop in another tab.

        weather     the first place of the Weather app (its "My Location"
                    when the app last knew it), read through the Weather
                    app's backend, which caches every forecast on the
                    server. Weather/js/weathercore.js and its locale file
                    are loaded on first use. Needs the Weather module.
        calendar    today's date (with the lunar day in Chinese), today's
                    events and the coming week (Calendar/backend/
                    listEvents.agi, read only). Events need the Calendar
                    module.
        clock       the time here and in the cities of the Clock app's
                    world clock (its "clock_wc" list in localStorage), with
                    the Clock app's city names.
        notes       the latest notes of the Notes app (Notes/backend/
                    recent.agi, read only). Needs the Notes module.
        notifications
                    the cards of the desktop's notification list
                    (notifications.js), followed with a MutationObserver;
                    a click on one does what a click in the list does.
        system      CPU, memory and network use of the server (system/info/
                    getUsageInfo and getUsageHistory, which need hardware
                    management and access to System Setting).
        storage     the user's quota and the free space of their local
                    drives (system/disk/quota/quotaInfo, system/disk/space/
                    resolve), one row per physical disk.
        raid        the health of the server's software RAID arrays
                    (system/disk/raid/list: administrators only, on Linux
                    with mdadm), with the state of every member disk and
                    the progress of a rebuild.
        files       the file operations and downloads that are running, as
                    in the tray's background task panel (backgroundtasks.js
                    calls widgetFilesUpdate after every listing), and
                    shortcuts to the user's folders while nothing runs.

    Sizes: small is a square half the width of the default widget.

    Arrangement: the preference "widget-layout" holds their order, the
    corner they start from, whether they fill columns or rows, the spacing
    and what they do while a window is open; the settings page arranges
    them on a preview and calls setDesktopWidgetLayout. widgetsLayout
    places them with widgetLayoutPlace (widgetlayout.js, shared with that
    preview) in the space above the dock.

    Look: solid while the desktop has the focus (no window open, or only
    minimized ones); while a window is open glass (#desktopWidgets.glass,
    widgets.css), unchanged, or hidden (.away), as the layout says. Windows
    are watched with MutationObservers, only while a widget is on. Nothing
    is fetched while the page is hidden.

    Part of desktop.html, see README.md in this folder for the load order.
    mobile.html loads it too, for the loaders and renderers only: its home
    screen (script/mobile/home.js) creates the widget elements itself.
*/

const DESKTOP_WIDGETS = ["weather", "calendar", "clock", "notes", "notifications", "system", "storage", "raid", "files"];

/*
    Per widget: its class, the module it needs (none when it needs no app),
    how often it reloads, after how long it reloads when the desktop comes
    back into focus, and its loader. Functions are declared further down.
*/
const WIDGET_DEFS = {
    weather:  {cls: "wgWeather",  module: "Weather",  reload: 15 * 60000, stale: 10 * 60000, load: widgetWeatherLoad},
    calendar: {cls: "wgCalendar", module: "",         reload: 5 * 60000,  stale: 30000,      load: widgetCalendarLoad},
    clock:    {cls: "wgClock",    module: "",         reload: 0,          stale: 0,          load: widgetClockLoad},
    notes:    {cls: "wgNotes",    module: "Notes",    reload: 2 * 60000,  stale: 20000,      load: widgetNotesLoad},
    //Follows the list as it changes; the timer only moves the relative times on
    notifications: {cls: "wgNotify", module: "",      reload: 60000,      stale: 0,          load: widgetNotifyLoad},
    system:   {cls: "wgSystem",   module: "",         reload: 5000,       stale: 0,          load: widgetSystemLoad},
    storage:  {cls: "wgStorage",  module: "",         reload: 10 * 60000, stale: 2 * 60000,  load: widgetStorageLoad},
    raid:     {cls: "wgRaid",     module: "",         reload: 60000,      stale: 30000,      load: widgetRaidLoad},
    files:    {cls: "wgFiles",    module: "",         reload: 20000,      stale: 0,          load: widgetFilesLoad}
};

var desktopWidgetState = {
    enabled: {},
    size: {},                   //"small" or "default"
    fetched: {},                //Time of the last good answer, per widget
    data: {},                   //Last answer, per widget, drawn again on a size change
    timers: {},
    weatherReady: null,         //Promise: weathercore.js and its locale loaded
    clockLocale: null,          //Promise: the Clock app's city names loaded
    clockCities: null,          //Its locale, once loaded
    focused: true,
    watching: false,
    dayKey: "",
    layout: widgetLayoutNormalize(null, DESKTOP_WIDGETS)
};

function widgetStr(key, fallback){
    return (typeof applocale != "undefined" && applocale.getString) ? applocale.getString("widget/" + key, fallback) : fallback;
}

function widgetEsc(text){
    return String(text == null ? "" : text)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

//The mobile home screen (script/mobile/home.js) draws the same widgets in its own box, state.root
function widgetEl(name){
    return $((desktopWidgetState.root || "#desktopWidgets") + ' .dtWidget[data-widget="' + name + '"]');
}

function widgetSmall(name){
    return desktopWidgetState.size[name] == "small";
}

//False when the module list is known and the account cannot open the module
function widgetHasModule(name){
    if (typeof getModuleInfoFromName != "function" || moduleInstalled.length == 0){
        return true;
    }
    return getModuleInfoFromName(name) != false;
}

//"true" or "default": the default size; "small": the small size
function widgetParsePref(value){
    if (value === "small"){
        return {enabled: true, size: "small"};
    }
    if (value === "true" || value === "default"){
        return {enabled: true, size: "default"};
    }
    return {enabled: false, size: "default"};
}

function initDesktopWidgets(){
    var pending = DESKTOP_WIDGETS.length + 1;
    var done = function(){
        pending--;
        if (pending == 0){
            desktopWidgetsApply();
        }
    };
    $.ajax({
        url: "system/desktop/preference",
        method: "POST",
        data: {preference: "widget-layout"},
        success: function(data){
            desktopWidgetState.layout = widgetLayoutNormalize(data, DESKTOP_WIDGETS);
        },
        complete: done
    });
    DESKTOP_WIDGETS.forEach(function(name){
        desktopWidgetState.enabled[name] = false;
        desktopWidgetState.size[name] = "default";
        $.ajax({
            url: "system/desktop/preference",
            method: "POST",
            data: {preference: "widget-" + name},
            success: function(data){
                var pref = widgetParsePref(data);
                desktopWidgetState.enabled[name] = pref.enabled;
                desktopWidgetState.size[name] = pref.size;
            },
            complete: done
        });
    });

    window.addEventListener("storage", function(e){
        if (e.key === "clock_wc"){
            //The Clock app changed its world clock
            if (desktopWidgetState.enabled.clock){
                widgetClockRender();
            }
            return;
        }
        if (e.key !== "desktop/widgetsChanged" || !e.newValue){
            return;
        }
        try {
            var change = JSON.parse(e.newValue);
            if (change.layout){
                setDesktopWidgetLayout(change.layout);
                return;
            }
            if (DESKTOP_WIDGETS.indexOf(change.widget) >= 0){
                setDesktopWidget(change.widget, change.enabled === true, change.size);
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

    var resizeTimer = null;
    $(window).on("resize", function(){
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(widgetsLayout, 150);
    });

    //Back from another tab: catch up with what changed meanwhile
    document.addEventListener("visibilitychange", function(){
        if (!document.hidden){
            widgetsCatchUp(true);
        }
    });
}

//Called by System Settings > Desktop > Widgets; size is "small" or "default", kept when left out
function setDesktopWidget(name, enabled, size){
    if (DESKTOP_WIDGETS.indexOf(name) < 0){
        return;
    }
    desktopWidgetState.enabled[name] = (enabled === true);
    if (size === "small" || size === "default"){
        if (desktopWidgetState.size[name] !== size){
            desktopWidgetState.size[name] = size;
            widgetRender(name);
        }
    }
    desktopWidgetsApply();
}

//Called by System Settings > Desktop > Widgets with a layout (see widgetlayout.js)
function setDesktopWidgetLayout(layout){
    desktopWidgetState.layout = widgetLayoutNormalize(layout, DESKTOP_WIDGETS);
    widgetsLayout();
    widgetsUpdateFocus();
}

//The screen the widgets live on, for the arrangement preview of the settings page
function getDesktopWidgetScreen(){
    var frame = document.querySelector("#bgwrapper .backgroundFrame.showBackground") || document.querySelector("#bgwrapper .backgroundFrame");
    var box = function(id){
        var el = document.getElementById(id);
        var r = el ? el.getBoundingClientRect() : null;
        return (r && r.width > 0) ? {x: r.left, y: r.top, w: r.width, h: r.height} : null;
    };
    return {
        width: window.innerWidth,
        height: window.innerHeight,
        bottom: widgetsFreeBottom(),
        dock: box("navimenu"),
        tray: box("dockTray"),
        //Computed, so the address is absolute for a page at another path
        wallpaper: frame ? getComputedStyle(frame).backgroundImage : "",
        dark: document.body.classList.contains("darkTheme")
    };
}

//Where the free space ends at the bottom: the top of the dock
function widgetsFreeBottom(){
    var dock = document.getElementById("navimenu");
    if (dock){
        var rect = dock.getBoundingClientRect();
        if (rect.height > 0 && rect.top > window.innerHeight / 2){
            return rect.top;
        }
    }
    return window.innerHeight - (typeof getReservedBottom == "function" ? getReservedBottom() : 0);
}

function desktopWidgetsApply(){
    var box = $("#desktopWidgets");
    var any = false;
    DESKTOP_WIDGETS.forEach(function(name){
        var el = widgetEl(name);
        if (desktopWidgetState.enabled[name]){
            any = true;
            if (el.length == 0){
                widgetCreate(name);
            }
        } else if (el.length > 0){
            el.remove();
            clearInterval(desktopWidgetState.timers[name]);
            delete desktopWidgetState.timers[name];
            delete desktopWidgetState.data[name];
        }
    });
    box.toggleClass("active", any);
    widgetsLayout();
    if (any){
        widgetsWatchWindows();
        widgetsUpdateFocus();
    }
}

function widgetCreate(name){
    var def = WIDGET_DEFS[name];
    var el = $('<div class="dtWidget" role="button" tabindex="-1"></div>').attr("data-widget", name).addClass(def.cls);
    el.toggleClass("small", widgetSmall(name));
    $("#desktopWidgets").append(el);
    widgetRender(name);
    def.load();
    if (def.reload > 0){
        desktopWidgetState.timers[name] = setInterval(function(){
            if (!document.hidden){
                def.load();
            }
        }, def.reload);
    }
}

//Draws a widget again from its last answer (a size change), or its loading text
function widgetRender(name){
    var el = widgetEl(name);
    if (el.length == 0){
        return;
    }
    el.toggleClass("small", widgetSmall(name));
    var data = desktopWidgetState.data[name];
    switch (name){
        case "weather":
            if (data){
                widgetWeatherRender(data.model, data.place);
            } else if (el.children().length == 0){
                widgetMessage(name, widgetStr("loading", "Loading..."));
            }
            break;
        case "calendar":
            //Until the events arrive: the date with no events, not "unavailable"
            widgetCalendarRender(data ? data.events : [], data ? data.available : true);
            break;
        case "clock":
            widgetClockRender();
            break;
        default:
            var renderers = {notes: widgetNotesRender, notifications: widgetNotifyRender, system: widgetSystemRender, storage: widgetStorageRender, raid: widgetRaidRender, files: widgetFilesRender};
            if (data){
                renderers[name](data);
            } else if (el.children().length == 0){
                widgetMessage(name, widgetStr("loading", "Loading..."));
            }
    }
}

function widgetMessage(name, text){
    var el = widgetEl(name);
    var sky = (name == "weather") ? '<div class="wgSky wsky-none"></div>' : "";
    el.html(sky + '<div class="wgMsg">' + widgetEsc(text) + '</div>').removeAttr("data-built");
}

/*
    Layout: the boxes of widgetLayoutPlace (widgetlayout.js), in the order
    and corner of the user's layout. Moves are animated once the widgets
    have been placed the first time.
*/
function widgetsLayout(){
    var box = $("#desktopWidgets");
    var layout = desktopWidgetState.layout;
    var items = [];
    layout.order.forEach(function(name){
        if (desktopWidgetState.enabled[name] && widgetEl(name).length > 0){
            items.push({name: name, small: widgetSmall(name)});
        }
    });
    box.attr("data-corner", layout.corner);
    if (items.length == 0){
        return;
    }
    var placed = widgetLayoutPlace(items, layout, {width: window.innerWidth, height: window.innerHeight, bottom: widgetsFreeBottom()});
    items.forEach(function(item){
        var b = placed.boxes[item.name];
        widgetEl(item.name).css({left: b.x + "px", top: b.y + "px", width: b.w + "px"});
    });
    if (!box.hasClass("placed")){
        requestAnimationFrame(function(){
            box.addClass("placed");
        });
    }
}

/*
    Focus: solid while no window is shown; while one is, what the layout
    says (glass, solid or hidden)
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
    var mode = desktopWidgetState.layout.windows;
    $("#desktopWidgets").toggleClass("glass", !focused && mode == "glass").toggleClass("away", !focused && mode == "hide");
    if (focused && !desktopWidgetState.focused){
        widgetsCatchUp(false);
    }
    desktopWidgetState.focused = focused;
}

//Reloads the widgets whose answer is older than they allow
function widgetsCatchUp(all){
    var now = Date.now();
    DESKTOP_WIDGETS.forEach(function(name){
        var def = WIDGET_DEFS[name];
        if (!desktopWidgetState.enabled[name]){
            return;
        }
        var limit = all ? Math.min(def.reload || Infinity, def.stale || Infinity) : def.stale;
        if (limit > 0 && limit < Infinity && now - (desktopWidgetState.fetched[name] || 0) > limit){
            def.load();
        }
    });
}

/*
    Shared pieces
*/
function widgetOpenModule(name, hash){
    var mod = (typeof getModuleInfoFromName == "function") ? getModuleInfoFromName(name) : false;
    if (!mod){
        return;
    }
    if (!hash){
        openModule(name);
        return;
    }
    var url = (mod.SupportFW && mod.LaunchFWDir) ? mod.LaunchFWDir : mod.StartDir;
    var size = (mod.SupportFW && Array.isArray(mod.InitFWSize)) ? mod.InitFWSize : [undefined, undefined];
    newFloatWindow({
        url: url + "#" + hash,
        width: size[0],
        height: size[1],
        appicon: mod.IconPath || "img/system/favicon.png",
        title: mod.Name
    });
}

function widgetOpenSettings(group, name){
    var mod = (typeof getModuleInfoFromName == "function") ? getModuleInfoFromName("System Setting") : false;
    newFloatWindow({
        url: "SystemAO/system_setting/index.html#" + encodeURIComponent(JSON.stringify({group: group, name: name})),
        appicon: (mod && mod.IconPath) ? mod.IconPath : "SystemAO/desktop/img/personalization.png",
        width: 1200,
        height: 580,
        title: "System Settings"
    });
}

//True for an answer that will not change by asking again: no such endpoint, or not allowed
function widgetRefused(err){
    var message = String((err && err.message) || "");
    return /^HTTP (401|403|404)$/.test(message) || /denied/i.test(message);
}

function widgetFetchJSON(url, data){
    var options = {credentials: "same-origin"};
    if (data){
        options.method = "POST";
        options.body = new URLSearchParams(data);
    }
    return fetch(url, options).then(function(r){
        if (!r.ok){
            throw new Error("HTTP " + r.status);
        }
        return r.json();
    }).then(function(json){
        if (json && typeof json == "object" && !Array.isArray(json) && json.error !== undefined){
            throw new Error(String(json.error));
        }
        return json;
    });
}

//A ring of pct percent; the label goes in its middle
function widgetRing(pct, size, cls, label){
    var r = 42;
    var length = 2 * Math.PI * r;
    var value = Math.max(0, Math.min(100, pct || 0));
    return '<div class="wgRing ' + (cls || "") + '" style="width:' + size + 'px;height:' + size + 'px">' +
        '<svg viewBox="0 0 100 100" width="' + size + '" height="' + size + '">' +
            '<circle class="bg" cx="50" cy="50" r="' + r + '"/>' +
            '<circle class="fg" cx="50" cy="50" r="' + r + '" transform="rotate(-90 50 50)" stroke-dasharray="' + length.toFixed(2) + '" stroke-dashoffset="' + (length * (1 - value / 100)).toFixed(2) + '"/>' +
        '</svg>' +
        '<div class="wgRingLabel">' + (label || "") + '</div>' +
    '</div>';
}

function widgetSetRing(ring, pct, label){
    var circle = $(ring).find("circle.fg");
    var length = parseFloat(circle.attr("stroke-dasharray")) || 0;
    var value = Math.max(0, Math.min(100, pct || 0));
    circle.attr("stroke-dashoffset", (length * (1 - value / 100)).toFixed(2));
    $(ring).find(".wgRingLabel").html(label || "");
}

function widgetHead(icon, title, aside){
    return '<div class="wgHead">' + icon + '<span class="title">' + widgetEsc(title) + '</span>' +
        (aside ? '<span class="aside">' + widgetEsc(aside) + '</span>' : "") + '</div>';
}

//"14:05" today, "Wed" this week, "Dec 3" otherwise
function widgetShortDate(timestamp){
    var lang = ncLanguage();
    var date = new Date(timestamp);
    var now = new Date();
    var opts;
    if (date.toDateString() == now.toDateString()){
        opts = {hour: "numeric", minute: "2-digit"};
        try { return date.toLocaleTimeString(lang, opts); } catch (e) { return date.toLocaleTimeString(undefined, opts); }
    }
    var dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    if (timestamp > dayStart - 6 * 86400000 && timestamp < dayStart){
        opts = {weekday: "short"};
    } else if (date.getFullYear() == now.getFullYear()){
        opts = {month: "short", day: "numeric"};
    } else {
        opts = {year: "numeric", month: "short", day: "numeric"};
    }
    try { return date.toLocaleDateString(lang, opts); } catch (e) { return date.toLocaleDateString(undefined, opts); }
}

const WIDGET_ICONS = {
    clock: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="8" cy="8" r="6.3"/><path d="M8 4.6V8l2.4 1.5"/></svg>',
    notes: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"><rect x="2.5" y="1.8" width="11" height="12.4" rx="2"/><path d="M5.3 5.5h5.4M5.3 8h5.4M5.3 10.5h3.2"/></svg>',
    system: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"><rect x="4" y="4" width="8" height="8" rx="1.4"/><path d="M6.5 1.8V4M9.5 1.8V4M6.5 12v2.2M9.5 12v2.2M1.8 6.5H4M1.8 9.5H4M12 6.5h2.2M12 9.5h2.2"/></svg>',
    storage: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"><rect x="1.8" y="3.2" width="12.4" height="9.6" rx="2"/><path d="M1.8 9h12.4"/><circle cx="11.4" cy="11" r=".4" fill="currentColor"/></svg>',
    files: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"><path d="M1.8 4.3c0-.8.6-1.4 1.4-1.4h3l1.5 1.6h5.1c.8 0 1.4.6 1.4 1.4v6.3c0 .8-.6 1.4-1.4 1.4H3.2c-.8 0-1.4-.6-1.4-1.4z"/><path d="m6.3 9.2 1.7 1.6 1.7-1.6M8 10.8V6.6"/></svg>',
    notifications: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"><path d="M3.6 11.4V7.3a4.4 4.4 0 0 1 8.8 0v4.1l1.2 1.3H2.4z"/><path d="M6.6 14.2a1.5 1.5 0 0 0 2.8 0"/></svg>',
    raid: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"><rect x="2" y="2" width="12" height="5.2" rx="1.4"/><rect x="2" y="8.8" width="12" height="5.2" rx="1.4"/><path d="M4.6 4.6h1.2M4.6 11.4h1.2"/><circle cx="11.2" cy="4.6" r=".5" fill="currentColor"/><circle cx="11.2" cy="11.4" r=".5" fill="currentColor"/></svg>'
};

//Large glyphs drawn in the middle of a widget
const WIDGET_GLYPHS = {
    bell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"><path d="M5.6 17V11a6.4 6.4 0 0 1 12.8 0v6l1.8 1.9H3.8z"/><path d="M10 21.2a2.2 2.2 0 0 0 4 0"/></svg>',
    healthy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linejoin="round" stroke-linecap="round"><path d="m6.8 12.6 3.4 3.4 7-7.4"/></svg>',
    degraded: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 6.6v7M12 17.4h.01"/></svg>',
    failed: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="m8 8 8 8M16 8l-8 8"/></svg>',
    none: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><rect x="4" y="4" width="16" height="7" rx="2"/><rect x="4" y="13" width="16" height="7" rx="2"/></svg>'
};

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
    if (!widgetHasModule("Weather")){
        delete desktopWidgetState.data.weather;
        widgetMessage("weather", widgetStr("weatherUnavailable", "The Weather app is not available to your account."));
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
        desktopWidgetState.fetched.weather = Date.now();
        var model = WeatherCore.buildModel(env);
        desktopWidgetState.data.weather = {model: model, place: place};
        widgetWeatherRender(model, place);
    }).catch(function(err){
        //Keep the last forecast on screen when a reload fails
        if (!desktopWidgetState.data.weather){
            widgetMessage("weather", (err && err.message) ? err.message : widgetStr("weatherFailed", "Weather is unavailable right now."));
        }
    });
}

function widgetWeatherRender(m, place){
    var C = WeatherCore;
    var el = widgetEl("weather");
    if (el.length == 0){
        return;
    }
    var now = C.nowAt(m);
    var today = m.days[C.dayIndex(m, now)];
    var cur = m.current;
    var arrow = '<svg viewBox="0 0 12 12" fill="currentColor"><path d="M11 1 1 5.3l4.4 1.3L6.7 11z"/></svg>';
    var name = place.current ? C.tr("loc/my", "My Location") : place.name;
    var cjk = /^(zh|ja)/i.test(C.lang());
    var hl = '<span class="hl"><span class="hl-lab">' + widgetEsc(C.tr("hl/high", "H:")) + '</span>' + C.temp(today.max) + '</span>' +
        '<span class="hl"><span class="hl-lab">' + widgetEsc(C.tr("hl/low", "L:")) + '</span>' + C.temp(today.min) + '</span>';
    var sky = '<div class="wgSky wsky-' + C.skyKey(cur.code, cur.isDay) + '"></div>';
    var title = name + " " + C.temp(cur.temp) + " " + C.conditionName(cur.code, cur.isDay);

    if (widgetSmall("weather")){
        el.html(sky +
            '<div class="wgPlace">' + widgetEsc(name) + (place.current ? arrow : "") + '</div>' +
            '<div class="wgTemp">' + C.temp(cur.temp) + '</div>' +
            '<div class="wgSmallBottom">' + C.icon(cur.code, cur.isDay) +
                '<div class="wgCond">' + widgetEsc(C.conditionName(cur.code, cur.isDay)) + '</div>' +
                '<div class="wgHL">' + hl + '</div>' +
            '</div>').attr("title", title);
        return;
    }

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

    var html = sky +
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
    el.html(html).attr("title", title);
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
    if (!widgetHasModule("Calendar")){
        desktopWidgetState.data.calendar = {events: [], available: false};
        widgetCalendarRender([], false);
        return;
    }
    ao_module_agirun("Calendar/backend/listEvents.agi", {from: start, to: start + 8 * 86400000}, function(data){
        if (typeof data == "string"){
            try { data = JSON.parse(data); } catch (e) { data = {}; }
        }
        desktopWidgetState.fetched.calendar = Date.now();
        var events = (data && Array.isArray(data.events)) ? data.events : [];
        desktopWidgetState.data.calendar = {events: events, available: true};
        widgetCalendarRender(events, true);
    }, function(){
        if (!desktopWidgetState.data.calendar){
            widgetCalendarRender([], false);
        }
    }, 20000);
}

function widgetEventHTML(ev, withTime){
    var color = WIDGET_EVENT_COLORS[ev.color] || WIDGET_EVENT_COLORS.blue;
    var time = "";
    var timeText = ev.allDay ? widgetStr("allDay", "All day") : new Date(ev.start).toLocaleTimeString(ncLanguage(), {hour: "numeric", minute: "2-digit"});
    if (withTime){
        time = timeText;
    }
    var title = ev.title || widgetStr("untitled", "(No title)");
    var day = ncDateKey(new Date(Math.max(ev.start, new Date().setHours(0, 0, 0, 0))));
    return '<div class="wgEvent" data-day="' + day + '" title="' + widgetEsc(title + " " + timeText) + '" style="--ev-color:' + color + ';--ev-bg:' + color + '1f;--ev-text:' + color + '">' +
        '<span class="dot"><svg viewBox="0 0 10 10" fill="none" stroke="#fff" stroke-width="1.3"><rect x="1.5" y="2" width="7" height="6.5" rx="1.2"/><path d="M1.5 4.2h7M3.5 1v2M6.5 1v2" stroke-linecap="round"/></svg></span>' +
        '<span class="name">' + widgetEsc(title) + '</span>' +
        (time ? '<span class="time">' + widgetEsc(time) + '</span>' : "") + '</div>';
}

function widgetCalendarRender(events, available){
    var el = widgetEl("calendar");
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
    var cjk = /^(zh|ja|ko)/i.test(lang);
    var lunar = chinese ? widgetLunarDay(now) : "";

    var todays = events.filter(function(ev){ return ev.start < dayStart + dayMs && Math.max(ev.end, ev.start) >= dayStart; });
    todays.sort(function(a, b){ return (b.allDay - a.allDay) || (a.start - b.start); });
    var upcomingLabel = function(d){
        //"12月16日 星期三" fits the column, "Wednesday, December 16" does not
        var dateStyle = cjk ? {month: "long", day: "numeric", weekday: "long"} : {weekday: "short", month: "short", day: "numeric"};
        return d == 1 ? widgetStr("tomorrow", "Tomorrow") : format(new Date(dayStart + d * dayMs), dateStyle);
    };
    var more = function(n){
        return '<div class="wgMore">' + widgetEsc(widgetStr("more", "+{n} more").replace("{n}", n)) + '</div>';
    };
    var noEvents = '<div class="wgNone">' + widgetEsc(widgetStr("noEvents", "No events today")) + '</div>';
    el.attr("title", format(now, {year: "numeric", month: "long", day: "numeric", weekday: "long"}));

    if (widgetSmall("calendar")){
        //SUNDAY | 13 | today's events, else the next one
        var head = '<div class="wgSmallHead"><span class="weekday">' + widgetEsc(format(now, {weekday: cjk ? "short" : "long"})) + '</span>' +
            (lunar ? '<span class="lunar">' + widgetEsc(lunar) + '</span>' : "") + '</div>';
        var list = "";
        if (todays.length > 0){
            list = todays.slice(0, 2).map(function(ev){ return widgetEventHTML(ev, false); }).join("");
            if (todays.length > 2){
                list += more(todays.length - 2);
            }
        } else if (available){
            for (var n = 1; n <= 7 && list == ""; n++){
                var from = dayStart + n * dayMs;
                var next = events.filter(function(ev){ return ev.start >= from && ev.start < from + dayMs; });
                if (next.length > 0){
                    list = '<div class="wgGroup">' + widgetEsc(upcomingLabel(n)) + '</div>' + widgetEventHTML(next[0], false);
                }
            }
            if (list == ""){
                list = noEvents;
            }
        } else {
            list = noEvents;
        }
        el.html('<div class="wgCol">' + head + '<div class="wgDay">' + now.getDate() + '</div><div class="wgToday">' + list + '</div></div>');
        return;
    }

    //Date block: 13 | 初五 | 週日 (Chinese), 13 | SUN DEC elsewhere
    var dateBlock = '<div class="wgDate"><div class="wgDay">' + now.getDate() + '</div>';
    if (chinese){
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
    var todayHTML = noEvents;
    if (todays.length > 0){
        todayHTML = todays.slice(0, 2).map(function(ev){ return widgetEventHTML(ev, true); }).join("");
        if (todays.length > 2){
            todayHTML += more(todays.length - 2);
        }
    }

    //The coming week, grouped by day: what fits the card, two days and three events
    var upcoming = "";
    if (!available){
        upcoming = '<div class="wgNone" style="margin:auto 0">' + widgetEsc(widgetStr("calendarUnavailable", "Calendar is not available")) + '</div>';
    } else {
        var shown = 0, groups = 0, hidden = 0;
        for (var d = 1; d <= 7; d++){
            var dayFrom = dayStart + d * dayMs;
            var dayList = events.filter(function(ev){ return ev.start >= dayFrom && ev.start < dayFrom + dayMs; });
            if (dayList.length == 0){
                continue;
            }
            if (groups >= 2 || shown >= 3){
                hidden += dayList.length;
                continue;
            }
            groups++;
            upcoming += '<div class="wgGroup">' + widgetEsc(upcomingLabel(d)) + '</div>';
            dayList.forEach(function(ev){
                if (shown < 3){
                    upcoming += widgetEventHTML(ev, false);
                    shown++;
                } else {
                    hidden++;
                }
            });
        }
        if (hidden > 0){
            upcoming += more(hidden);
        }
        if (upcoming == ""){
            upcoming = '<div class="wgNone" style="margin:auto 0">' + widgetEsc(widgetStr("noUpcoming", "No events in the coming week")) + '</div>';
        }
    }

    el.html('<div class="wgCol">' + dateBlock + '<div class="wgToday">' + todayHTML + '</div></div>' +
        '<div class="wgCol">' + upcoming + '</div>');
}

/*
    Clock: the time here, then the cities of the Clock app's world clock
*/
var widgetTimeFormats = {};

function widgetLocalZone(){
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    } catch (e) {
        return "";
    }
}

//The wall clock of a time zone: {y, mo, d, h, mi, s}
function widgetTimeIn(zone, date){
    if (!zone){
        return {y: date.getFullYear(), mo: date.getMonth() + 1, d: date.getDate(), h: date.getHours(), mi: date.getMinutes(), s: date.getSeconds()};
    }
    var f = widgetTimeFormats[zone];
    if (f === undefined){
        try {
            f = new Intl.DateTimeFormat("en-US", {timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric"});
        } catch (e) {
            f = null;
        }
        widgetTimeFormats[zone] = f;
    }
    if (!f){
        return widgetTimeIn("", date);
    }
    var p = {};
    f.formatToParts(date).forEach(function(part){ p[part.type] = part.value; });
    return {y: +p.year, mo: +p.month, d: +p.day, h: (+p.hour) % 24, mi: +p.minute, s: +p.second};
}

function widgetClockLoad(){
    if (!desktopWidgetState.clockLocale){
        //The Clock app's city names ("clock/city-<name>")
        desktopWidgetState.clockLocale = new Promise(function(resolve){
            var loc = (typeof NewAppLocale == "function") ? NewAppLocale() : null;
            if (!loc){
                resolve(null);
                return;
            }
            $.ajax({url: "Clock/locale/clock.json", dataType: "json", success: function(data){
                loc.localData = data || {};
                resolve(loc);
            }, error: function(){ resolve(null); }});
        });
        desktopWidgetState.clockLocale.then(function(loc){
            desktopWidgetState.clockCities = loc;
            if (desktopWidgetState.enabled.clock){
                widgetClockRender();
            }
        });
    }
    widgetClockRender();
    if (!desktopWidgetState.timers.clockTick){
        desktopWidgetState.timers.clockTick = setInterval(widgetClockTick, 1000);
    }
}

function widgetCityName(english){
    var name = String(english || "");
    var loc = desktopWidgetState.clockCities;
    if (loc && loc.getString){
        return loc.getString("clock/city-" + name.toLowerCase().replace(/ /g, "-"), name);
    }
    return name;
}

//The clocks to show: here first, then the world clock without a repeat of here
function widgetClockList(){
    var here = widgetLocalZone();
    var city = here.split("/").pop().replace(/_/g, " ");
    if (!city || /^(UTC|GMT|Etc)/i.test(here)){
        city = "";
    }
    var list = [{city: city, zone: here, local: true}];
    var world = [];
    try {
        world = JSON.parse(localStorage.getItem("clock_wc") || "[]");
    } catch (e) {}
    (Array.isArray(world) ? world : []).forEach(function(c){
        if (c && c.tz && c.tz !== here && list.length < 4){
            list.push({city: c.city || c.tz.split("/").pop().replace(/_/g, " "), zone: c.tz, local: false});
        }
    });
    return list;
}

function widgetClockFace(zone, label, numbers){
    var nums = "";
    if (numbers){
        for (var i = 1; i <= 12; i++){
            var a = i * Math.PI / 6;
            nums += '<text x="' + (50 + 37 * Math.sin(a)).toFixed(1) + '" y="' + (50 - 37 * Math.cos(a) + 4.6).toFixed(1) + '">' + i + '</text>';
        }
    } else {
        for (var j = 0; j < 12; j++){
            nums += '<line x1="50" y1="6" x2="50" y2="' + (j % 3 == 0 ? 13 : 10) + '" transform="rotate(' + (j * 30) + ' 50 50)"/>';
        }
    }
    return '<svg class="wgFace" viewBox="0 0 100 100" data-zone="' + widgetEsc(zone) + '">' +
        '<circle class="dial" cx="50" cy="50" r="48"/>' +
        '<g class="marks">' + nums + '</g>' +
        (label ? '<text class="lab" x="50" y="71">' + widgetEsc(label) + '</text>' : "") +
        '<line class="hh" x1="50" y1="50" x2="50" y2="29"/>' +
        '<line class="mh" x1="50" y1="50" x2="50" y2="15"/>' +
        '<line class="sh" x1="50" y1="59" x2="50" y2="11"/>' +
        '<circle class="hub" cx="50" cy="50" r="3"/><circle class="hub2" cx="50" cy="50" r="1.3"/>' +
    '</svg>';
}

function widgetClockRender(){
    var el = widgetEl("clock");
    if (el.length == 0){
        return;
    }
    var lang = ncLanguage();
    var now = new Date();
    var local = widgetTimeIn("", now);
    var list = widgetClockList();
    var here = list[0];
    var hereName = here.city ? widgetCityName(here.city) : "";
    var isNight = function(t){ return t.h < 6 || t.h >= 18; };

    if (widgetSmall("clock")){
        el.html(widgetClockFace(here.zone, hereName, true));
        el.find(".wgFace").toggleClass("night", isNight(local));
    } else if (list.length == 1){
        //No world clock: a large face, the digital time and the date
        var time, date;
        try {
            time = now.toLocaleTimeString(lang, {hour: "numeric", minute: "2-digit"});
            date = now.toLocaleDateString(lang, {weekday: "long", month: "long", day: "numeric"});
        } catch (e) {
            time = now.toLocaleTimeString();
            date = now.toLocaleDateString();
        }
        el.html('<div class="wgClockSolo">' + widgetClockFace(here.zone, "", true) +
            '<div class="wgClockText"><div class="wgClockTime">' + widgetEsc(time) + '</div>' +
            '<div class="wgClockDate">' + widgetEsc(date) + '</div>' +
            (hereName ? '<div class="wgClockCity">' + widgetEsc(hereName) + '</div>' : "") +
            '<div class="wgClockHint">' + widgetEsc(widgetStr("clock/hint", "Add cities in the Clock app")) + '</div></div></div>');
        el.find(".wgFace").toggleClass("night", isNight(local));
    } else {
        //Up to four faces with the city and how far ahead or behind it is
        var html = '<div class="wgClockRow">';
        list.forEach(function(c){
            var t = widgetTimeIn(c.zone, now);
            var minutes = Math.round((Date.UTC(t.y, t.mo - 1, t.d, t.h, t.mi) - Date.UTC(local.y, local.mo - 1, local.d, local.h, local.mi)) / 60000);
            var days = Math.round((Date.UTC(t.y, t.mo - 1, t.d) - Date.UTC(local.y, local.mo - 1, local.d)) / 86400000);
            var dayWord = days > 0 ? widgetStr("tomorrow", "Tomorrow") : (days < 0 ? widgetStr("clock/yesterday", "Yesterday") : widgetStr("clock/today", "Today"));
            var offset = "";
            if (minutes != 0){
                var abs = Math.abs(minutes);
                var amount = Math.floor(abs / 60) + (abs % 60 ? ":" + String(abs % 60).padStart(2, "0") : "");
                offset = (minutes > 0 ? widgetStr("clock/ahead", "+{n}h") : widgetStr("clock/behind", "-{n}h")).replace("{n}", amount);
            }
            var name = c.city ? widgetCityName(c.city) : c.zone;
            html += '<div class="wgClockCell' + (isNight(t) ? " night" : "") + '" title="' + widgetEsc(name) + '">' + widgetClockFace(c.zone, "", true) +
                '<div class="wgClockName">' + widgetEsc(name) + '</div>' +
                '<div class="wgClockOff"><span>' + widgetEsc(dayWord) + '</span>' + (offset ? ' <span>' + widgetEsc(offset) + '</span>' : "") + '</div></div>';
        });
        el.html(html + '</div>');
        el.find(".wgClockCell.night .wgFace").addClass("night");
    }
    el.attr("data-minute", local.h * 60 + local.mi);
    widgetClockHands(el, now);
}

function widgetClockHands(el, now){
    el.find(".wgFace").each(function(){
        var t = widgetTimeIn(this.getAttribute("data-zone") || "", now);
        var face = $(this);
        face.find(".hh").attr("transform", "rotate(" + ((t.h % 12) * 30 + t.mi * 0.5).toFixed(2) + " 50 50)");
        face.find(".mh").attr("transform", "rotate(" + (t.mi * 6 + t.s * 0.1).toFixed(2) + " 50 50)");
        face.find(".sh").attr("transform", "rotate(" + (t.s * 6) + " 50 50)");
    });
}

function widgetClockTick(){
    var el = widgetEl("clock");
    if (el.length == 0){
        clearInterval(desktopWidgetState.timers.clockTick);
        delete desktopWidgetState.timers.clockTick;
        return;
    }
    if (document.hidden){
        return;
    }
    var now = new Date();
    //A new minute redraws the labels (and day / night faces), else only the hands move
    if (String(now.getHours() * 60 + now.getMinutes()) !== el.attr("data-minute")){
        widgetClockRender();
        return;
    }
    widgetClockHands(el, now);
}

/*
    Notes
*/
function widgetNotesLoad(){
    if (!desktopWidgetState.enabled.notes){
        return;
    }
    if (!widgetHasModule("Notes")){
        desktopWidgetState.data.notes = {unavailable: true};
        widgetNotesRender(desktopWidgetState.data.notes);
        return;
    }
    ao_module_agirun("Notes/backend/recent.agi", {count: 3}, function(data){
        if (typeof data == "string"){
            try { data = JSON.parse(data); } catch (e) { data = null; }
        }
        if (!data || !Array.isArray(data.notes)){
            return;
        }
        desktopWidgetState.fetched.notes = Date.now();
        desktopWidgetState.data.notes = data;
        widgetNotesRender(data);
    }, function(){}, 20000);
}

function widgetNotesRender(data){
    var el = widgetEl("notes");
    if (el.length == 0){
        return;
    }
    var title = widgetStr("notes/title", "Notes");
    if (data.unavailable){
        el.html(widgetHead(WIDGET_ICONS.notes, title) + '<div class="wgEmpty">' + widgetEsc(widgetStr("notes/unavailable", "The Notes app is not available to your account.")) + '</div>');
        return;
    }
    var notes = data.notes || [];
    var count = data.total > 1 ? widgetStr("notes/count", "{n} notes").replace("{n}", data.total) : "";
    var untitled = function(n){ return n.title || widgetStr("untitled", "(No title)"); };
    if (notes.length == 0){
        el.html(widgetHead(WIDGET_ICONS.notes, title) + '<div class="wgEmpty">' + widgetEsc(widgetStr("notes/empty", "No notes yet")) + '</div>');
        return;
    }
    if (widgetSmall("notes")){
        var n = notes[0];
        el.html(widgetHead(WIDGET_ICONS.notes, title) +
            '<div class="wgNote" data-note="' + widgetEsc(n.id) + '">' +
                '<div class="wgNoteTitle">' + widgetEsc(untitled(n)) + '</div>' +
                '<div class="wgNoteDate">' + widgetEsc(widgetShortDate(n.updatedAt)) + '</div>' +
                '<div class="wgNoteText">' + widgetEsc(n.preview) + '</div>' +
            '</div>');
        return;
    }
    el.html(widgetHead(WIDGET_ICONS.notes, title, count) + '<div class="wgNoteList">' + notes.slice(0, 3).map(function(n){
        return '<div class="wgNoteRow" data-note="' + widgetEsc(n.id) + '" title="' + widgetEsc(untitled(n)) + '">' +
            '<div class="wgNoteTitle">' + widgetEsc(untitled(n)) + '</div>' +
            '<div class="wgNoteLine"><span class="date">' + widgetEsc(widgetShortDate(n.updatedAt)) + '</span>' + widgetEsc(n.preview) + '</div>' +
        '</div>';
    }).join("") + '</div>');
}

/*
    System: CPU and memory every few seconds, the last half hour and the
    network every half minute
*/
function widgetSystemLoad(force){
    if (!desktopWidgetState.enabled.system){
        return;
    }
    if (desktopWidgetState.data.system && desktopWidgetState.data.system.refused && force !== true){
        //The server said no; only Refresh asks again
        return;
    }
    var state = desktopWidgetState.data.system || {usage: null, history: null, historyAt: 0};
    if (state.unavailable){
        state = {usage: null, history: null, historyAt: 0};
    }
    var wantHistory = Date.now() - state.historyAt > 30000;
    Promise.all([
        widgetFetchJSON("system/info/getUsageInfo"),
        wantHistory ? widgetFetchJSON("system/info/getUsageHistory?range=1h").catch(function(){ return null; }) : Promise.resolve(state.history)
    ]).then(function(answers){
        if (!answers[0] || typeof answers[0].CPU != "number"){
            throw new Error("no usage");
        }
        state.usage = answers[0];
        if (wantHistory && answers[1] && Array.isArray(answers[1].Points)){
            state.history = answers[1];
            state.historyAt = Date.now();
        }
        desktopWidgetState.fetched.system = Date.now();
        desktopWidgetState.data.system = state;
        widgetSystemRender(state);
    }).catch(function(err){
        if (!desktopWidgetState.data.system || !desktopWidgetState.data.system.usage){
            desktopWidgetState.data.system = {unavailable: true, refused: widgetRefused(err), usage: null, history: null, historyAt: 0};
            widgetSystemRender(desktopWidgetState.data.system);
        }
    });
}

//Bits per second as "1.2 Mb/s"
function widgetRate(bits){
    var units = ["b/s", "Kb/s", "Mb/s", "Gb/s"];
    var i = 0;
    bits = Math.max(0, bits || 0);
    while (bits >= 1000 && i < units.length - 1){
        bits /= 1000;
        i++;
    }
    return (i == 0 ? Math.round(bits) : bits.toFixed(bits < 10 ? 1 : 0)) + " " + units[i];
}

//"38633MB" as "37.7 GB"
function widgetMemory(text){
    var mb = parseFloat(text);
    if (!isFinite(mb)){
        return String(text || "");
    }
    return mb >= 1024 ? (mb / 1024).toFixed(mb >= 10240 ? 0 : 1) + " GB" : Math.round(mb) + " MB";
}

function widgetSystemChart(history){
    var points = (history && Array.isArray(history.Points)) ? history.Points : [];
    var w = 150, h = 62;
    if (points.length < 2){
        return '<svg class="wgChart" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none"><line class="grid" x1="0" y1="' + (h - 0.5) + '" x2="' + w + '" y2="' + (h - 0.5) + '"/></svg>';
    }
    var end = points[points.length - 1].T;
    var span = 1800;
    var path = function(key){
        var d = "";
        points.forEach(function(p){
            if (p.T < end - span){
                return;
            }
            var x = w - (end - p.T) / span * w;
            var y = h - 2 - Math.max(0, Math.min(100, p[key])) / 100 * (h - 4);
            d += (d == "" ? "M" : "L") + x.toFixed(1) + " " + y.toFixed(1);
        });
        return d;
    };
    var cpu = path("CPU");
    var first = points.filter(function(p){ return p.T >= end - span; })[0];
    var startX = (w - (end - first.T) / span * w).toFixed(1);
    return '<svg class="wgChart" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none">' +
        '<line class="grid" x1="0" y1="' + (h / 2) + '" x2="' + w + '" y2="' + (h / 2) + '"/>' +
        '<path class="cpuArea" d="' + cpu + 'L' + w + ' ' + h + 'L' + startX + ' ' + h + 'Z"/>' +
        '<path class="ram" d="' + path("RAM") + '"/>' +
        '<path class="cpu" d="' + cpu + '"/>' +
    '</svg>';
}

function widgetSystemRender(state){
    var el = widgetEl("system");
    if (el.length == 0){
        return;
    }
    var title = widgetStr("system/title", "System");
    if (state.unavailable){
        el.html(widgetHead(WIDGET_ICONS.system, title) + '<div class="wgEmpty">' + widgetEsc(widgetStr("system/unavailable", "System status is not available to your account.")) + '</div>').removeAttr("data-built");
        return;
    }
    var u = state.usage;
    var small = widgetSmall("system");
    var cpu = Math.round(u.CPU);
    var ram = Math.round(u.RamUsage);
    var points = (state.history && state.history.Points) || [];
    var last = points.length ? points[points.length - 1] : null;
    var net = '<span class="down">&#8595; ' + widgetEsc(last ? widgetRate(last.RX) : "-") + '</span><span class="up">&#8593; ' + widgetEsc(last ? widgetRate(last.TX) : "-") + '</span>';
    var memory = widgetStr("system/memory", "{used} of {total}").replace("{used}", widgetMemory(u.UsedRAM)).replace("{total}", widgetMemory(u.TotalRam));
    var threads = u.Threads > 0 ? widgetStr("system/threads", "{n} threads").replace("{n}", u.Threads) : "";
    var built = small ? "small" : "default";
    el.attr("title", "CPU " + cpu + "%  RAM " + memory);

    //Built once per size, then only the values change (the rings animate)
    if (el.attr("data-built") !== built){
        var ringSize = small ? 54 : 62;
        var gauges = '<div class="wgGauges">' +
            '<div class="wgGauge">' + widgetRing(cpu, ringSize, "cpu", "") + '<div class="lab">' + widgetEsc(widgetStr("system/cpu", "CPU")) + '</div></div>' +
            '<div class="wgGauge">' + widgetRing(ram, ringSize, "ram", "") + '<div class="lab">' + widgetEsc(widgetStr("system/ram", "RAM")) + '</div></div>' +
        '</div>';
        if (small){
            el.html(widgetHead(WIDGET_ICONS.system, title) + gauges + '<div class="wgNet"></div>');
        } else {
            el.html(widgetHead(WIDGET_ICONS.system, title, threads) +
                '<div class="wgSysBody">' + gauges +
                    '<div class="wgSysSide"><div class="wgChartBox"></div><div class="wgNet"></div><div class="wgMem"></div></div>' +
                '</div>');
        }
        el.attr("data-built", built);
    }
    widgetSetRing(el.find(".wgRing.cpu"), cpu, cpu + '<span class="pct">%</span>');
    widgetSetRing(el.find(".wgRing.ram"), ram, ram + '<span class="pct">%</span>');
    el.find(".wgNet").html(net);
    if (!small){
        el.find(".wgHead .aside").text(threads);
        el.find(".wgMem").text(memory);
        if (el.find(".wgChartBox").attr("data-at") != String(state.historyAt)){
            el.find(".wgChartBox").html(widgetSystemChart(state.history)).attr("data-at", String(state.historyAt));
        }
    }
}

/*
    Storage: the quota, then one row per physical disk of the user's local drives
*/
function widgetStorageLoad(){
    if (!desktopWidgetState.enabled.storage){
        return;
    }
    Promise.all([
        widgetFetchJSON("system/disk/quota/quotaInfo").catch(function(){ return null; }),
        widgetFetchJSON("system/file_system/listRoots").catch(function(){ return []; })
    ]).then(function(answers){
        var quota = answers[0];
        var roots = (Array.isArray(answers[1]) ? answers[1] : []).filter(function(root){
            //Network drives are slow to ask and tmp:/ is the system's
            return root && root.RootPath && !root.BufferedFs && root.RootPath != "tmp:/";
        }).slice(0, 5);
        return Promise.all(roots.map(function(root){
            return widgetFetchJSON("system/disk/space/resolve", {path: root.RootPath}).then(function(cap){
                return {name: root.RootName || root.RootPath, path: root.RootPath, cap: cap};
            }).catch(function(){ return null; });
        })).then(function(drives){
            var seen = {};
            drives = drives.filter(function(d){
                if (!d || !d.cap || !(d.cap.Total > 0)){
                    return false;
                }
                var key = d.cap.PhysicalDevice || d.path;
                if (seen[key]){
                    return false;
                }
                seen[key] = true;
                return true;
            });
            var limited = quota && quota.Total > 0;
            if (!limited && drives.length == 0){
                throw new Error("nothing to show");
            }
            return {
                quota: limited ? {used: Math.max(0, quota.Used), total: quota.Total} : null,
                drives: drives.map(function(d){
                    return {name: d.name, path: d.path, used: d.cap.Used, free: d.cap.Available, total: d.cap.Total};
                })
            };
        });
    }).then(function(data){
        desktopWidgetState.fetched.storage = Date.now();
        desktopWidgetState.data.storage = data;
        widgetStorageRender(data);
    }).catch(function(){
        if (!desktopWidgetState.data.storage){
            desktopWidgetState.data.storage = {unavailable: true};
            widgetStorageRender(desktopWidgetState.data.storage);
        }
    });
}

function widgetStorageLevel(pct){
    return pct >= 90 ? "full" : (pct >= 75 ? "high" : "");
}

function widgetStorageRender(data){
    var el = widgetEl("storage");
    if (el.length == 0){
        return;
    }
    var title = widgetStr("storage/title", "Storage");
    if (data.unavailable){
        el.html(widgetHead(WIDGET_ICONS.storage, title) + '<div class="wgEmpty">' + widgetEsc(widgetStr("storage/unavailable", "Storage information is not available.")) + '</div>');
        return;
    }
    var rows = [];
    if (data.quota){
        rows.push({name: widgetStr("storage/quota", "Your quota"), path: "", used: data.quota.used, free: Math.max(0, data.quota.total - data.quota.used), total: data.quota.total});
    }
    data.drives.forEach(function(d){
        rows.push(d);
    });
    var size = function(bytes){ return formatBytes(Math.max(0, bytes), 1); };

    if (widgetSmall("storage")){
        var main = rows[0];
        var pct = main.total > 0 ? Math.round(main.used / main.total * 100) : 0;
        el.html(widgetHead(WIDGET_ICONS.storage, title) +
            '<div class="wgStoreMain"' + (main.path ? ' data-path="' + widgetEsc(main.path) + '"' : "") + '>' +
                widgetRing(pct, 68, "store " + widgetStorageLevel(pct), pct + '<span class="pct">%</span>') +
                '<div class="wgStoreText"><div class="free">' + widgetEsc(widgetStr("storage/free", "{n} free").replace("{n}", size(main.free))) + '</div>' +
                '<div class="of">' + widgetEsc(widgetStr("storage/of", "of {n}").replace("{n}", size(main.total))) + '</div></div>' +
            '</div>').attr("title", main.name + ": " + size(main.used) + " / " + size(main.total));
        return;
    }
    if (rows.length == 1){
        //One disk: its ring and the numbers, rather than a lone bar
        var one = rows[0];
        var onePct = one.total > 0 ? Math.round(one.used / one.total * 100) : 0;
        var fact = function(kind, key, text, bytes){
            return '<div class="fact"><span class="dot ' + kind + '"></span><span class="k">' + widgetEsc(widgetStr(key, text)) + '</span><span class="v">' + widgetEsc(size(bytes)) + '</span></div>';
        };
        el.html(widgetHead(WIDGET_ICONS.storage, title) +
            '<div class="wgStoreOne ' + widgetStorageLevel(onePct) + '"' + (one.path ? ' data-path="' + widgetEsc(one.path) + '"' : "") + '>' +
                widgetRing(onePct, 92, "store " + widgetStorageLevel(onePct), onePct + '<span class="pct">%</span>') +
                '<div class="wgStoreFacts"><div class="name">' + widgetEsc(one.name) + '</div>' +
                    fact("used", "storage/used", "Used", one.used) +
                    fact("free", "storage/available", "Free", one.free) +
                    fact("total", "storage/total", "Total", one.total) +
                '</div>' +
            '</div>').attr("title", one.name + ": " + size(one.used) + " / " + size(one.total));
        return;
    }
    el.html(widgetHead(WIDGET_ICONS.storage, title) + '<div class="wgStoreList">' + rows.slice(0, 3).map(function(r){
        var pct = r.total > 0 ? Math.min(100, r.used / r.total * 100) : 0;
        return '<div class="wgStoreRow"' + (r.path ? ' data-path="' + widgetEsc(r.path) + '"' : "") + ' title="' + widgetEsc(r.name + ": " + size(r.used) + " / " + size(r.total)) + '">' +
            '<div class="line"><span class="name">' + widgetEsc(r.name) + '</span><span class="value">' +
                widgetEsc(widgetStr("storage/freeOf", "{free} free of {total}").replace("{free}", size(r.free)).replace("{total}", size(r.total))) + '</span></div>' +
            '<div class="wgBar ' + widgetStorageLevel(pct) + '"><div class="fill" style="width:' + pct.toFixed(1) + '%"></div></div>' +
        '</div>';
    }).join("") + '</div>').removeAttr("title");
}

/*
    File operations: what the tray's background task panel lists
    (backgroundtasks.js), and folder shortcuts while nothing runs
*/
const WIDGET_FOLDERS = [
    {path: "user:/", icon: "home", key: "files/home", text: "Home", color: "#0a84ff"},
    {path: "user:/Desktop", icon: "desktop", key: "files/desktop", text: "Desktop", color: "#5e5ce6"},
    {path: "user:/Document", icon: "file alternate", key: "files/documents", text: "Documents", color: "#ff9f0a"},
    {path: "%trashbin%", icon: "trash alternate", key: "files/trash", text: "Trash", color: "#8e8e93"}
];

function widgetFilesLoad(){
    if (!desktopWidgetState.enabled.files){
        return;
    }
    if (typeof updateBackgroundgTaskList == "function"){
        //Answers through widgetFilesUpdate; polls every second while something runs
        updateBackgroundgTaskList();
    } else if (!desktopWidgetState.data.files){
        widgetFilesUpdate([], []);
    }
}

//Called by updateBackgroundgTaskList (backgroundtasks.js) with every listing
function widgetFilesUpdate(tasks, downloads){
    if (!desktopWidgetState.enabled.files){
        return;
    }
    desktopWidgetState.fetched.files = Date.now();
    desktopWidgetState.data.files = {tasks: tasks || [], downloads: downloads || []};
    widgetFilesRender(desktopWidgetState.data.files);
}

function widgetFilesItems(data){
    var t = function(key, fallback){
        return (typeof applocale != "undefined" && applocale.getString) ? applocale.getString(key, fallback) : fallback;
    };
    var items = [];
    data.tasks.forEach(function(task){
        var opr = String(task.Operation || "").toLowerCase();
        var verb = (typeof BACKGROUND_TASK_VERBS != "undefined") ? BACKGROUND_TASK_VERBS[opr] : null;
        var name = typeof backgroundTaskName == "function" ? backgroundTaskName(task.LatestFile || task.Src) : String(task.Src || "");
        var state = typeof backgroundTaskState == "function" ? backgroundTaskState(task) : "running";
        items.push({
            key: String(task.ID),
            download: false,
            icon: ((typeof BACKGROUND_TASK_ICONS != "undefined" && BACKGROUND_TASK_ICONS[opr]) || "tasks") + " icon",
            name: ((verb ? t(verb[0], verb[1]) : "") + " " + name).trim(),
            pct: Math.max(0, Math.min(100, Math.floor(parseFloat(task.Progress) || 0))),
            state: state == "paused" ? t("backgroundTasks/paused", "Paused") : (state == "stopping" ? t("backgroundTasks/stopping", "Stopping") : "")
        });
    });
    data.downloads.forEach(function(d){
        var pct = parseFloat(d.progress);
        var known = isFinite(pct) && pct >= 0;
        var state = String(d.state || "");
        items.push({
            key: "dl:" + d.id,
            download: true,
            icon: (d.kind == "torrent" ? "magnet" : "download") + " icon",
            name: (t("backgroundTasks/op/download", "Downloading") + " " + String(d.name || "")).trim(),
            pct: known ? Math.max(0, Math.min(100, Math.floor(pct))) : null,
            state: state == "paused" ? t("backgroundTasks/paused", "Paused") : (state == "queued" ? t("backgroundTasks/queued", "Queued") : "")
        });
    });
    return items;
}

function widgetFilesRender(data){
    var el = widgetEl("files");
    if (el.length == 0){
        return;
    }
    var small = widgetSmall("files");
    var items = widgetFilesItems(data);
    var title = small ? widgetStr("files/short", "Files") : widgetStr("files/title", "File Operations");

    if (items.length == 0){
        var tiles = WIDGET_FOLDERS.map(function(f){
            var label = widgetStr(f.key, f.text);
            return '<div class="wgFolder" data-path="' + widgetEsc(f.path) + '" title="' + widgetEsc(label) + '">' +
                '<div class="tile" style="--tile:' + f.color + '"><i class="' + f.icon + ' icon"></i></div>' +
                '<div class="name">' + widgetEsc(label) + '</div></div>';
        }).join("");
        el.html(widgetHead(WIDGET_ICONS.files, title, small ? "" : widgetStr("files/idle", "Nothing running")) +
            '<div class="wgFolders">' + tiles + '</div>').attr("data-state", "idle");
        return;
    }

    var aside = widgetStr("files/running", "{n} running").replace("{n}", items.length);
    var label = function(it){
        return it.state || (it.pct == null ? "" : it.pct + "%");
    };
    if (small){
        var first = items[0];
        el.html(widgetHead(WIDGET_ICONS.files, title, items.length > 1 ? "+" + (items.length - 1) : "") +
            '<div class="wgTaskMain" data-task="' + widgetEsc(first.key) + '">' +
                widgetRing(first.pct || 0, 64, "task", '<i class="' + first.icon + '"></i>') +
                '<div class="wgTaskText"><div class="name">' + widgetEsc(first.name) + '</div><div class="state">' + widgetEsc(label(first)) + '</div></div>' +
            '</div>').attr("data-state", "running");
        return;
    }
    el.html(widgetHead(WIDGET_ICONS.files, title, aside) + '<div class="wgTaskList">' + items.slice(0, 3).map(function(it){
        return '<div class="wgTask' + (it.pct == null ? " indeterminate" : "") + '" data-task="' + widgetEsc(it.key) + '" title="' + widgetEsc(it.name) + '">' +
            '<i class="' + it.icon + '"></i>' +
            '<div class="body"><div class="line"><span class="name">' + widgetEsc(it.name) + '</span><span class="value">' + widgetEsc(label(it)) + '</span></div>' +
            '<div class="wgBar"><div class="fill" style="width:' + (it.pct || 0) + '%"></div></div></div>' +
        '</div>';
    }).join("") + (items.length > 3 ? '<div class="wgMore">' + widgetEsc(widgetStr("more", "+{n} more").replace("{n}", items.length - 3)) + '</div>' : "") + '</div>').attr("data-state", "running");
}

function widgetOpenTask(key){
    if (String(key).indexOf("dl:") == 0){
        openModule(typeof BACKGROUND_DOWNLOADER_MODULE != "undefined" ? BACKGROUND_DOWNLOADER_MODULE : "Web Downloader");
        return;
    }
    if (typeof openFileOperationDialog == "function"){
        openFileOperationDialog();
    }
}

/*
    Notifications: the cards of the desktop's notification list
    (notifications.js), newest first. The list is followed as it changes;
    a click on one does what a click in the list does.
*/
var widgetNotifyObserver = null;
var widgetNotifySeq = 0;

function widgetNotifyLoad(){
    if (!desktopWidgetState.enabled.notifications){
        return;
    }
    var list = document.getElementById("notificationlist");
    if (list && !widgetNotifyObserver){
        var scheduled = false;
        widgetNotifyObserver = new MutationObserver(function(){
            if (scheduled){
                return;
            }
            scheduled = true;
            setTimeout(function(){
                scheduled = false;
                widgetNotifyLoad();
            }, 50);
        });
        widgetNotifyObserver.observe(list, {childList: true});
    }
    var items = [];
    $("#notificationlist .notification.object").each(function(){
        var card = $(this);
        if (!card.attr("data-wid")){
            card.attr("data-wid", "n" + (++widgetNotifySeq));
        }
        var icon = String(card.find(".notifyIcon i").attr("class") || "").replace(/\bicon\b/g, " ").replace(/\s+/g, " ").trim() || "bell";
        var link = false;
        try {
            link = JSON.parse(decodeURIComponent(card.attr("redirect") || "null")) != null;
        } catch (e) {}
        items.push({
            id: card.attr("data-wid"),
            title: card.find(".title").text().replace(/\s+/g, " ").trim(),
            text: card.attr("originalcontent") != null ? widgetNotifyText(card.attr("originalcontent")) : card.find(".notifycontent").text().replace(/\s+/g, " ").trim(),
            time: parseInt(card.attr("data-time")) || 0,
            icon: icon + " icon",
            level: /exclamation|warning|times/.test(icon) ? "high" : (/info/.test(icon) ? "info" : ""),
            link: link
        });
    });
    desktopWidgetState.fetched.notifications = Date.now();
    desktopWidgetState.data.notifications = {items: items};
    widgetNotifyRender(desktopWidgetState.data.notifications);
}

//The text of a card as given to sendNotification (HTML; server text arrives escaped),
//read in an inert document so nothing in it loads or runs
function widgetNotifyText(html){
    try {
        var doc = new DOMParser().parseFromString(String(html || ""), "text/html");
        return String(doc.body ? doc.body.textContent : "").replace(/\s+/g, " ").trim();
    } catch (e) {
        return String(html || "");
    }
}

function widgetNotifyRender(data){
    var el = widgetEl("notifications");
    if (el.length == 0){
        return;
    }
    var items = data.items || [];
    var small = widgetSmall("notifications");
    var title = widgetStr("notify/title", "Notifications");
    el.attr("data-count", String(items.length));
    if (items.length == 0){
        el.html(widgetHead(WIDGET_ICONS.notifications, title) +
            '<div class="wgNone"><div class="glyph">' + WIDGET_GLYPHS.bell + '</div>' +
            '<div class="text">' + widgetEsc(widgetStr("notify/none", "No new notifications")) + '</div></div>');
        return;
    }
    var chip = function(it){
        return '<div class="wgNotifyIcon ' + it.level + '"><i class="' + widgetEsc(it.icon) + '"></i></div>';
    };
    if (small){
        var first = items[0];
        el.html(widgetHead(WIDGET_ICONS.notifications, title, String(items.length)) +
            '<div class="wgNotifyMain" data-notify="' + widgetEsc(first.id) + '">' +
                '<div class="top">' + chip(first) + '<span class="time">' + widgetEsc(ncRelativeTime(first.time)) + '</span></div>' +
                '<div class="name">' + widgetEsc(first.title) + '</div>' +
                '<div class="text">' + widgetEsc(first.text) + '</div>' +
            '</div>');
        return;
    }
    var aside = items.length > 3 ? widgetStr("notify/count", "{n} notifications").replace("{n}", items.length) : "";
    el.html(widgetHead(WIDGET_ICONS.notifications, title, aside) + '<div class="wgNotifyList">' + items.slice(0, 3).map(function(it){
        var name = it.title;
        var text = it.text;
        return '<div class="wgNotifyRow" data-notify="' + widgetEsc(it.id) + '" title="' + widgetEsc(name + (text ? "\n" + text : "")) + '">' +
            chip(it) +
            '<div class="body"><div class="line"><span class="name">' + widgetEsc(name) + '</span><span class="time">' + widgetEsc(ncRelativeTime(it.time)) + '</span></div>' +
            '<div class="text">' + widgetEsc(text) + '</div></div>' +
            '<div class="x" role="button" title="' + widgetEsc(widgetStr("notify/dismiss", "Dismiss")) + '"><i class="close icon"></i></div>' +
        '</div>';
    }).join("") + '</div>');
}

function widgetNotifyCard(id){
    return $('#notificationlist .notification.object[data-wid="' + String(id).replace(/[^a-z0-9]/gi, "") + '"]');
}

//A notification with a window opens it (and goes, as in the list); one without shows the list
function widgetNotifyOpen(id){
    var card = widgetNotifyCard(id);
    var data = desktopWidgetState.data.notifications;
    var item = data ? data.items.filter(function(it){ return it.id == id; })[0] : null;
    if (card.length && item && item.link){
        openNotification(card[0]);
        return;
    }
    toggleNotification("show");
}

function widgetNotifyDismiss(id){
    var card = widgetNotifyCard(id);
    if (card.length){
        closeThisNotification(card.find(".closebtn"));
    }
}

/*
    RAID: the software RAID arrays of the server (system/disk/raid/list,
    administrators only, Linux with mdadm). One mdadm call per array, so
    it is asked once a minute.
*/
const WIDGET_RAID_SEVERITY = {healthy: 0, checking: 1, rebuilding: 2, degraded: 3, failed: 4};

function widgetRaidLoad(force){
    if (!desktopWidgetState.enabled.raid){
        return;
    }
    var last = desktopWidgetState.data.raid;
    if (last && (last.unavailable == "none" || last.unavailable == "admin") && force !== true){
        //The server said no; only Refresh asks again
        return;
    }
    widgetFetchJSON("system/disk/raid/list").then(function(list){
        if (!Array.isArray(list)){
            throw new Error("no list");
        }
        desktopWidgetState.fetched.raid = Date.now();
        desktopWidgetState.data.raid = {arrays: list.map(widgetRaidArray)};
        widgetRaidRender(desktopWidgetState.data.raid);
    }).catch(function(err){
        var message = String((err && err.message) || "");
        var reason = /^HTTP 404$/.test(message) ? "none" : (widgetRefused(err) ? "admin" : "error");
        last = desktopWidgetState.data.raid;
        if (reason == "error" && last && last.arrays){
            //A failed poll keeps the last answer on screen
            return;
        }
        desktopWidgetState.data.raid = {unavailable: reason};
        widgetRaidRender(desktopWidgetState.data.raid);
    });
}

//"raid10" as "RAID 10"
function widgetRaidLevel(level){
    var m = /^raid(\d+)$/i.exec(String(level || ""));
    if (m){
        return "RAID " + m[1];
    }
    level = String(level || "");
    return level.charAt(0).toUpperCase() + level.slice(1);
}

//One array of system/disk/raid/list (mdadm --detail) as the widget needs it
function widgetRaidArray(info){
    var state = String(info.State || "").toLowerCase();
    var disks = (Array.isArray(info.DeviceInfo) ? info.DeviceInfo : []).map(function(d){
        var s = (Array.isArray(d.State) ? d.State.join(" ") : String(d.State || "")).toLowerCase();
        var kind = /faulty/.test(s) ? "bad" : (/rebuild/.test(s) ? "sync" : (/removed/.test(s) ? "gone" : (/spare/.test(s) ? "spare" : "ok")));
        return {path: String(d.DevicePath || ""), kind: kind, state: s};
    });
    var total = info.RaidDevices > 0 ? info.RaidDevices : disks.length;
    var active = info.ActiveDevices >= 0 ? info.ActiveDevices : 0;
    if (disks.length == 0){
        //No member list: draw them from the counts
        for (var i = 0; i < total; i++){
            disks.push({path: "", kind: i < active ? "ok" : "gone", state: ""});
        }
    }
    var progress = /(\d+(?:\.\d+)?)\s*%/.exec(String(info.RebuildStatus || ""));
    var status = "healthy";
    if (/fail|inactive/.test(state)){
        status = "failed";
    } else if (/recover|resync|reshap|rebuild/.test(state) || (progress && !/check/.test(state))){
        status = "rebuilding";
    } else if (/degraded/.test(state) || info.FailedDevices > 0){
        status = "degraded";
    } else if (/check/.test(state)){
        status = "checking";
    }
    return {
        dev: String(info.DevicePath || "").replace(/^\/dev\//, "") || "md",
        level: widgetRaidLevel(info.RaidLevel),
        size: info.ArraySize > 0 ? info.ArraySize * 1024 : 0, //mdadm counts KiB
        total: total,
        active: active,
        disks: disks,
        status: status,
        progress: progress ? Math.max(0, Math.min(100, parseFloat(progress[1]))) : null,
        state: String(info.State || "")
    };
}

function widgetRaidStatusText(a){
    var text = widgetStr("raid/" + a.status, {healthy: "Healthy", checking: "Checking", rebuilding: "Rebuilding", degraded: "Degraded", failed: "Failed"}[a.status]);
    if ((a.status == "rebuilding" || a.status == "checking") && a.progress != null){
        text += " " + Math.floor(a.progress) + "%";
    }
    return text;
}

function widgetRaidAttention(n){
    return (n == 1 ? widgetStr("raid/attentionOne", "{n} needs attention") : widgetStr("raid/attention", "{n} need attention")).replace("{n}", n);
}

function widgetRaidMeta(a){
    return [a.level, a.size > 0 ? formatBytes(a.size, 1) : ""].filter(function(x){ return x; }).join(" · ");
}

function widgetRaidDisks(a){
    return '<span class="wgDisks">' + a.disks.map(function(d){
        return '<span class="wgDisk ' + d.kind + '" title="' + widgetEsc((d.path || "-") + (d.state ? ": " + d.state : "")) + '"></span>';
    }).join("") + '</span><span class="wgDiskCount">' + widgetEsc(widgetStr("raid/disks", "{n}/{total} disks").replace("{n}", a.active).replace("{total}", a.total)) + '</span>';
}

//A ring while a rebuild or check runs, else a badge of the state
function widgetRaidBadge(a, size){
    if ((a.status == "rebuilding" || a.status == "checking") && a.progress != null){
        return widgetRing(a.progress, size, "raid " + a.status, Math.floor(a.progress) + '<span class="pct">%</span>');
    }
    var glyph = a.status == "failed" ? "failed" : (a.status == "healthy" ? "healthy" : "degraded");
    return '<div class="wgRaidBadge ' + a.status + '" style="width:' + size + 'px;height:' + size + 'px">' + WIDGET_GLYPHS[glyph] + '</div>';
}

function widgetRaidRender(data){
    var el = widgetEl("raid");
    if (el.length == 0){
        return;
    }
    var title = widgetStr("raid/title", "RAID");
    if (data.unavailable){
        var reasons = {
            none: ["raid/unavailable", "RAID management is not available on this server."],
            admin: ["raid/admin", "Only administrators can see the RAID status."],
            error: ["raid/error", "Could not read the RAID status."]
        };
        var r = reasons[data.unavailable] || reasons.error;
        el.html(widgetHead(WIDGET_ICONS.raid, title) + '<div class="wgEmpty">' + widgetEsc(widgetStr(r[0], r[1])) + '</div>').removeAttr("data-status");
        return;
    }
    var arrays = data.arrays || [];
    if (arrays.length == 0){
        el.html(widgetHead(WIDGET_ICONS.raid, title) +
            '<div class="wgNone"><div class="glyph">' + WIDGET_GLYPHS.none + '</div>' +
            '<div class="text">' + widgetEsc(widgetStr("raid/noArrays", "No RAID arrays")) + '</div></div>').attr("data-status", "none");
        return;
    }
    var worst = arrays.slice().sort(function(a, b){ return WIDGET_RAID_SEVERITY[b.status] - WIDGET_RAID_SEVERITY[a.status]; })[0];
    var attention = arrays.filter(function(a){ return WIDGET_RAID_SEVERITY[a.status] >= 2; }).length;
    el.attr("data-status", worst.status).attr("title", arrays.map(function(a){ return a.dev + ": " + a.state; }).join("\n"));

    if (widgetSmall("raid")){
        var sub = arrays.length == 1 ? worst.dev + " · " + worst.level :
            (attention > 0 ? widgetRaidAttention(attention) : widgetStr("raid/arrays", "{n} arrays").replace("{n}", arrays.length));
        el.html(widgetHead(WIDGET_ICONS.raid, title) +
            '<div class="wgRaidMain">' + widgetRaidBadge(worst, 58) +
                '<div class="state ' + worst.status + '">' + widgetEsc(attention > 0 || arrays.length == 1 ? widgetRaidStatusText(worst) : widgetStr("raid/allHealthy", "All healthy")) + '</div>' +
                '<div class="sub">' + widgetEsc(sub) + '</div>' +
            '</div>');
        return;
    }
    if (arrays.length == 1){
        var a = arrays[0];
        el.html(widgetHead(WIDGET_ICONS.raid, title) +
            '<div class="wgRaidOne">' + widgetRaidBadge(a, 76) +
                '<div class="facts">' +
                    '<div class="name">' + widgetEsc(a.dev) + '</div>' +
                    '<div class="state ' + a.status + '">' + widgetEsc(widgetRaidStatusText(a)) + '</div>' +
                    '<div class="meta">' + widgetEsc(widgetRaidMeta(a)) + '</div>' +
                    '<div class="members">' + widgetRaidDisks(a) + '</div>' +
                '</div>' +
            '</div>');
        return;
    }
    var aside = attention > 0 ? widgetRaidAttention(attention) : widgetStr("raid/allHealthy", "All healthy");
    //Problems first; three rows fit, or two and a "+n more" line
    var shown = arrays.slice().sort(function(a, b){ return WIDGET_RAID_SEVERITY[b.status] - WIDGET_RAID_SEVERITY[a.status]; }).slice(0, arrays.length > 3 ? 2 : 3);
    el.html(widgetHead(WIDGET_ICONS.raid, title, aside) + '<div class="wgRaidList">' + shown.map(function(a){
        var busy = (a.status == "rebuilding" || a.status == "checking") && a.progress != null;
        return '<div class="wgRaidRow ' + a.status + '">' +
            '<div class="line"><span class="dot"></span><span class="name">' + widgetEsc(a.dev) + '</span><span class="meta">' + widgetEsc(widgetRaidMeta(a)) + '</span>' +
                '<span class="state">' + widgetEsc(widgetRaidStatusText(a)) + '</span></div>' +
            (busy ? '<div class="wgBar"><div class="fill" style="width:' + a.progress.toFixed(1) + '%"></div></div>' : '<div class="members">' + widgetRaidDisks(a) + '</div>') +
        '</div>';
    }).join("") + (arrays.length > shown.length ? '<div class="wgMore">' + widgetEsc(widgetStr("more", "+{n} more").replace("{n}", arrays.length - shown.length)) + '</div>' : "") + '</div>');
}

/*
    Clicks and the right click menu
*/
$("#desktopWidgets").on("click", ".dtWidget", function(e){
    widgetActivate($(this), $(e.target));
});

//What a click on a widget does; target is the element clicked inside it
function widgetActivate(el, target){
    switch (el.attr("data-widget")){
        case "weather":
            widgetOpenModule("Weather");
            break;
        case "calendar":
            var pill = target.closest(".wgEvent");
            ncOpenCalendar(pill.length ? pill.attr("data-day") : ncDateKey(new Date()));
            break;
        case "clock":
            widgetOpenModule("Clock");
            break;
        case "notes":
            var note = target.closest("[data-note]");
            widgetOpenModule("Notes", note.length ? "note=" + note.attr("data-note") : "");
            break;
        case "system":
            widgetOpenSettings("Info", "Performance");
            break;
        case "storage":
            var drive = target.closest("[data-path]");
            if (drive.length){
                openFolder(drive.attr("data-path"));
            } else {
                widgetOpenSettings("Disk", "Storage Quota");
            }
            break;
        case "notifications":
            var row = target.closest("[data-notify]");
            if (target.closest(".x").length && row.length){
                widgetNotifyDismiss(row.attr("data-notify"));
            } else if (row.length){
                widgetNotifyOpen(row.attr("data-notify"));
            } else {
                toggleNotification("show");
            }
            break;
        case "raid":
            widgetOpenSettings("Disk", "RAID");
            break;
        case "files":
            var task = target.closest("[data-task]");
            var folder = target.closest("[data-path]");
            if (task.length){
                widgetOpenTask(task.attr("data-task"));
            } else if (folder.length){
                openFolder(folder.attr("data-path"));
            } else if (el.attr("data-state") == "running"){
                widgetOpenTask("");
            } else {
                openFolder("user:/");
            }
            break;
    }
}

//The "Open ..." row of each widget: [label key, English, module needed or "" for none]
const WIDGET_OPEN_ROWS = {
    weather: ["openWeather", "Open Weather", "Weather"],
    calendar: ["openCalendar", "Open Calendar", "Calendar"],
    clock: ["openClock", "Open Clock", "Clock"],
    notes: ["openNotes", "Open Notes", "Notes"],
    notifications: ["openNotifications", "Show Notifications", ""],
    system: ["openPerformance", "Open Performance", ""],
    storage: ["openFileManager", "Open File Manager", ""],
    raid: ["openRaid", "Open RAID Settings", ""],
    files: ["openTasks", "Show File Operations", ""]
};

//Rows for contextmenu.js; returns true when there is a menu to show
function widgetBuildContextMenu(widget){
    var name = $(widget).attr("data-widget");
    if (DESKTOP_WIDGETS.indexOf(name) < 0){
        return false;
    }
    var menu = $("#contextmenu");
    var open = WIDGET_OPEN_ROWS[name];
    if (!open[2] || widgetHasModule(open[2])){
        addContextMenuItem(menu, widgetStr(open[0], open[1]), undefined, "widgetMenuOpen", false, {payload: name});
    }
    if (name == "storage"){
        addContextMenuItem(menu, widgetStr("openStorage", "Storage Quota"), undefined, "widgetMenuStorageSettings", false);
    }
    if (name == "notifications" && $("#notificationlist .notification.object").length > 0){
        addContextMenuItem(menu, widgetStr("notify/clear", "Clear All Notifications"), undefined, "widgetMenuClearNotifications", false);
    }
    //The clock and the notifications always show what is current
    if (name != "clock" && name != "notifications"){
        addContextMenuItem(menu, widgetStr("refresh", "Refresh"), undefined, "widgetMenuRefresh", false, {payload: name});
    }
    addContextMenuItem(menu, widgetStr("size", "Size"), undefined, "widgetMenuSizeSub", true, {payload: name});
    addContextMenuSeperator(menu);
    addContextMenuItem(menu, widgetStr("settings", "Widget Settings"), undefined, "widgetMenuSettings", false);
    addContextMenuItem(menu, widgetStr("remove", "Remove Widget"), undefined, "widgetMenuRemove", false, {payload: name, danger: true});
    return true;
}

function widgetMenuOpen(target, event){
    hideAllContextMenus();
    switch (getContextMenuPayload(target)){
        case "weather": widgetOpenModule("Weather"); break;
        case "calendar": ncOpenCalendar(ncDateKey(new Date())); break;
        case "clock": widgetOpenModule("Clock"); break;
        case "notes": widgetOpenModule("Notes"); break;
        case "notifications": toggleNotification("show"); break;
        case "system": widgetOpenSettings("Info", "Performance"); break;
        case "storage": openFolder("user:/"); break;
        case "raid": widgetOpenSettings("Disk", "RAID"); break;
        case "files": widgetOpenTask(""); break;
    }
}

function widgetMenuStorageSettings(target, event){
    hideAllContextMenus();
    widgetOpenSettings("Disk", "Storage Quota");
}

function widgetMenuClearNotifications(target, event){
    hideAllContextMenus();
    clearAllNotification();
}

function widgetMenuRefresh(target, event){
    hideAllContextMenus();
    var name = getContextMenuPayload(target);
    if (name == "system" && desktopWidgetState.data.system){
        desktopWidgetState.data.system.historyAt = 0;
    }
    if (WIDGET_DEFS[name]){
        WIDGET_DEFS[name].load(true);
    }
}

function widgetMenuSizeSub(target, event){
    var name = getContextMenuPayload(target);
    var sub = $("#subcontextmenu");
    sub.html("");
    ["small", "default"].forEach(function(size){
        addContextMenuItem(sub, widgetStr("size/" + size, size == "small" ? "Small" : "Default"), undefined, "widgetMenuSetSize", false, {
            payload: {widget: name, size: size},
            checked: desktopWidgetState.size[name] == size
        });
    });
    showSubContextMenu(target);
}

function widgetMenuSetSize(target, event){
    hideAllContextMenus();
    var payload = getContextMenuPayload(target) || {};
    var name = payload.widget;
    var size = payload.size == "small" ? "small" : "default";
    if (DESKTOP_WIDGETS.indexOf(name) < 0 || desktopWidgetState.size[name] == size){
        return;
    }
    $.ajax({
        url: "system/desktop/preference",
        method: "POST",
        data: {preference: "widget-" + name, value: size == "small" ? "small" : "true"},
        success: function(){
            setDesktopWidget(name, true, size);
            widgetAnnounce(name, true, size);
        }
    });
}

function widgetMenuSettings(target, event){
    hideAllContextMenus();
    widgetOpenSettings("Desktop", "Widgets");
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
        data: {preference: "widget-" + name, remove: "true"},
        success: function(){
            setDesktopWidget(name, false);
            widgetAnnounce(name, false, desktopWidgetState.size[name]);
        }
    });
}

//Tells a desktop (or the settings page) in another tab
function widgetAnnounce(name, enabled, size){
    try {
        localStorage.setItem("desktop/widgetsChanged", JSON.stringify({widget: name, enabled: enabled, size: size, ts: Date.now()}));
    } catch (e) {}
}
