/*
    ArozOS Mobile - Home screen (mobile.html, first section)

    Draws the apps, widgets and dock of the preference "mobile-home" (see
    homelayout.js, edited in System Settings > Desktop > Mobile UX) and the
    long press menu. What does not fit on the screen goes to further pages,
    swiped sideways, with a dot for each page. Widgets other than the clock are the desktop widgets:
    this file creates their boxes and calls the loaders and renderers of
    script/desktop/widgets.js, which finds them through
    desktopWidgetState.root.

    Needs openModule, newFloatWindow, pref, setPref, openFolder and escA of
    mobile.html, and the global applocale.
*/

var mobileHomeState = {
    saved: null,         //Stored layout, null while the account has none
    oldShortcuts: [],    //The four shortcuts of the earlier mobile desktop
    loaded: false,       //The preference has been read
    modules: null,       //Module list, once loaded
    timers: {},
    clockTimer: null,
    page: 0,             //Page of the grid in view, kept over redraws
    rows: 0,             //Rows that fitted at the last draw
    press: {timer: null, x: 0, y: 0, fired: false},
    menuAt: 0
};

function mhStr(key, fallback){
    return (typeof applocale != "undefined" && applocale.getString) ? applocale.getString(key, fallback) : fallback;
}

/* ── What widgets.js expects from the desktop ── */

function getModuleInfoFromName(name){
    var list = mobileHomeState.modules || [];
    for (var i = 0; i < list.length; i++){
        if (list[i].Name === name){
            return list[i];
        }
    }
    return false;
}

function ncLanguage(){
    return (typeof applocale != "undefined" && applocale.lang) ? applocale.lang : (navigator.language || "en");
}

function ncDateKey(date){
    var two = function(n){ return (n < 10 ? "0" : "") + n; };
    return date.getFullYear() + "-" + two(date.getMonth() + 1) + "-" + two(date.getDate());
}

function ncOpenCalendar(dateKey){
    var mod = getModuleInfoFromName("Calendar");
    if (!mod){
        return;
    }
    var url = (mod.SupportFW && mod.LaunchFWDir) ? mod.LaunchFWDir : mod.StartDir;
    if (dateKey){
        url += "#" + encodeURIComponent(JSON.stringify({date: dateKey, view: "day"}));
    }
    newFloatWindow({url: url, appicon: mod.IconPath, title: mod.Name});
}

function formatBytes(bytes, decimals){
    if (!(bytes > 0)){
        return "0 Bytes";
    }
    var units = ["Bytes", "KB", "MB", "GB", "TB", "PB"];
    var i = Math.max(0, Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024))));
    return parseFloat((bytes / Math.pow(1024, i)).toFixed(decimals === undefined ? 2 : decimals)) + " " + units[i];
}

/* ── Start and reload ── */

function mobileHomeInit(){
    desktopWidgetState.root = "#mobileHome";
    mobileHomeReload();
    mobileHomeState.clockTimer = setInterval(mhClockUpdate, 2000);
    mhAnalogTick();

    //Phones also resize as their toolbar hides: redraw only if the grid changes
    var resizeTimer = null, width = window.innerWidth;
    window.addEventListener("resize", function(){
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(function(){
            var metrics = mobileHomeMetrics(window.innerWidth);
            if (window.innerWidth !== width || mhRowsInView(metrics) !== mobileHomeState.rows){
                width = window.innerWidth;
                mobileHomeRender();
            }
        }, 150);
    });
    window.addEventListener("storage", function(e){
        if (e.key === "mobile/homeChanged"){
            mobileHomeReload();
        }
    });
    document.addEventListener("visibilitychange", function(){
        if (!document.hidden){
            mhClockUpdate();
            mhAnalogUpdate();
            mobileHomeCatchUp();
        }
    });
    mhBindPress();
}

//Also called by the settings page after it saved, with the layout it saved
function mobileHomeReload(layout){
    var state = mobileHomeState;
    if (layout){
        state.saved = mobileHomeNormalize(layout);
        state.loaded = true;
        mobileHomeRender();
        return;
    }
    var done = function(){
        state.loaded = true;
        mobileHomeRender();
    };
    pref(MOBILE_HOME_PREF, function(value){
        state.saved = mobileHomeNormalize(typeof value === "string" ? value : "");
        if (state.saved){
            done();
            return;
        }
        var pending = 4;
        [1, 2, 3, 4].forEach(function(i){
            $.ajax({
                url: "system/desktop/preference",
                method: "POST",
                data: {preference: "ao/mobile/shorcut/" + i},
                success: function(name){
                    state.oldShortcuts[i - 1] = typeof name === "string" ? name : "";
                },
                complete: function(){
                    pending--;
                    if (pending === 0){
                        done();
                    }
                }
            });
        });
    });
}

function mobileHomeSetModules(list){
    mobileHomeState.modules = Array.isArray(list) ? list : [];
    mobileHomeRender();
}

//The layout shown: the saved one, else the default
function mobileHomeLayout(){
    if (mobileHomeState.saved){
        return mobileHomeState.saved;
    }
    var installed = mobileHomeState.modules.map(function(m){ return m.Name; });
    return mobileHomeDefault(mobileHomeState.oldShortcuts, installed);
}

function mobileHomeSave(layout){
    mobileHomeState.saved = layout;
    mobileHomeRender();
    setPref(MOBILE_HOME_PREF, JSON.stringify(layout), function(){
        try {
            localStorage.setItem("mobile/homeChanged", String(Date.now()));
        } catch (e) {}
    });
}

/* ── Drawing ── */

//An app that is installed and can be launched, or false
function mhApp(name){
    var mod = getModuleInfoFromName(name);
    return mobileHomeIsApp(mod) ? mod : false;
}

function mobileHomeRender(){
    var state = mobileHomeState;
    if (!state.loaded || !state.modules){
        return;
    }
    var layout = mobileHomeLayout();
    var metrics = mobileHomeMetrics(window.innerWidth);
    var items = layout.home.filter(function(item){
        return item.type === "widget" || mhApp(item.name);
    });

    //Widgets no longer on the screen stop reloading
    Object.keys(state.timers).forEach(function(name){
        clearInterval(state.timers[name]);
        delete state.timers[name];
    });
    DESKTOP_WIDGETS.forEach(function(name){
        desktopWidgetState.enabled[name] = false;
    });

    //The dock and the page dots take height from the grid: draw them first
    mhDrawDock(layout);
    var scroller = document.getElementById("home-scroll");
    $(scroller).attr("data-lead", mobileHomeLeadsWithClock(items, metrics.cols) ? "clock" : null);
    var dots = $("#mh-dots").empty().removeClass("on");
    state.rows = mhRowsInView(metrics);
    var paged = mobileHomePaginate(items, metrics.cols, state.rows);
    if (paged.pages.length > 1){
        dots.addClass("on");
        state.rows = mhRowsInView(metrics);
        paged = mobileHomePaginate(items, metrics.cols, state.rows);
    }

    var step = metrics.rowH + metrics.gap;
    var grid = $("#mobileHome").empty().attr("data-align", layout.align).css({
        width: metrics.width + "px",
        height: (paged.rows > 0 ? paged.rows * step - metrics.gap : 0) + "px"
    });
    //x, y: where the box of the grid's corner is inside the parent
    var draw = function(parent, item, place, x, y){
        var box = mobileHomeBox(place, metrics);
        var cell = $('<div class="mh-cell"></div>')
            .attr({"data-type": item.type, "data-name": item.name})
            .css({left: (box.x + x) + "px", top: (box.y + y) + "px", width: box.w + "px", height: box.h + "px"});
        parent.append(cell);
        if (item.type === "widget"){
            mhDrawWidget(cell, item, box, metrics);
        } else {
            mhDrawApp(cell, item, metrics);
        }
    };

    if (paged.pages.length === 1){
        state.page = 0;
        paged.pages[0].items.forEach(function(item, i){
            draw(grid, item, paged.pages[0].boxes[i], 0, 0);
        });
        return;
    }

    if (paged.pinned){
        var first = items[0];
        if (paged.compact){
            first = {type: "widget", name: first.name, size: first.size, compact: true};
        }
        draw(grid, first, {x: 0, y: 0, w: metrics.cols, h: paged.pinRows}, 0, 0);
    }
    //The pages reach the screen edges, with a margin for the widget shadows
    var side = Math.max(0, (scroller.clientWidth - metrics.width) / 2);
    var edge = 8;
    var top = paged.pinRows * step;
    var pager = $('<div class="mh-pager"></div>').css({
        left: -side + "px",
        top: (top - edge) + "px",
        width: (metrics.width + side * 2) + "px",
        height: ((paged.rows - paged.pinRows) * step - metrics.gap + edge * 2) + "px"
    }).appendTo(grid);
    paged.pages.forEach(function(page){
        var el = $('<div class="mh-page"></div>').appendTo(pager);
        page.items.forEach(function(item, i){
            draw(el, item, page.boxes[i], side, edge - top);
        });
    });
    mhDrawDots(dots, pager, paged.pages.length);
}

//Rows of the grid that fit on the home screen without scrolling
function mhRowsInView(metrics){
    var scroller = document.getElementById("home-scroll");
    var style = window.getComputedStyle(scroller);
    return mobileHomeRows(scroller.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom), metrics);
}

function mhDrawDots(dots, pager, count){
    var state = mobileHomeState;
    var el = pager[0];
    var mark = function(){
        dots.children().removeClass("on").eq(state.page).addClass("on");
    };
    for (var i = 0; i < count; i++){
        $('<button type="button" class="mh-dot"></button>')
            .attr("aria-label", (i + 1) + " / " + count)
            .on("click", {page: i}, function(e){
                el.scrollTo({left: e.data.page * el.clientWidth, behavior: "smooth"});
            })
            .appendTo(dots);
    }
    state.page = Math.min(state.page, count - 1);
    el.scrollLeft = state.page * el.clientWidth;
    mark();
    pager.on("scroll", function(){
        if (el.clientWidth > 0){
            state.page = Math.max(0, Math.min(count - 1, Math.round(el.scrollLeft / el.clientWidth)));
            mark();
        }
    });
}

function mhDrawApp(cell, item, metrics){
    var mod = mhApp(item.name);
    cell.addClass("mh-app")
        .append($('<img alt="">').attr("src", mod.IconPath || "img/system/service.png")
            .css({width: metrics.icon + "px", height: metrics.icon + "px"})
            .on("error", function(){ this.onerror = null; this.src = "img/system/service.png"; }))
        .append($("<span></span>").text(mod.Name))
        .on("click", function(){ openModule(mod.Name); });
}

function mhDrawDock(layout){
    var apps = layout.dock.map(mhApp).filter(function(mod){ return mod; });
    var dock = $("#dock").empty();
    if (apps.length === 0){
        return;
    }
    var inner = $('<div id="dock-inner"></div>').appendTo(dock);
    apps.forEach(function(mod){
        var item = $('<div class="dock-item"></div>').attr("data-name", mod.Name)
            .append($('<img alt="">').attr("src", mod.IconPath || "img/system/service.png"))
            .append($('<span class="dock-label"></span>').text(mod.Name))
            .on("click", function(){ openModule(mod.Name); });
        inner.append(item);
    });
}

function mhDrawWidget(cell, item, box, metrics){
    var name = item.name;
    var small = item.size === "small" || !!item.compact;
    var el = $('<div class="dtWidget" role="button" tabindex="-1"></div>')
        .attr("data-widget", name)
        .toggleClass("small", small)
        .css({width: (box.w / metrics.scale) + "px", height: (box.h / metrics.scale) + "px", transform: "scale(" + metrics.scale + ")"});
    el.on("click", function(e){
        if (name === "clockclassic"){
            widgetOpenModule("Clock");
        } else {
            widgetActivate(el, $(e.target));
        }
    });
    cell.append(el);

    if (name === "clock"){
        el.addClass("mwClock").append('<div class="time"></div><div class="date"></div>');
        mhClockUpdate();
        return;
    }
    if (name === "clockclassic"){
        //The dial nearly fills the card's height, the date stands beside it
        var dial = Math.floor(Math.min(box.h, box.w) / metrics.scale * 0.87);
        el.addClass("mwAnalog").toggleClass("compact", !!item.compact).append(mhAnalogDial(dial));
        if (item.size !== "small"){
            el.append('<div class="day"><div class="weekday"></div><div class="number"></div><div class="month"></div></div>');
        }
        mhAnalogUpdate();
        return;
    }
    var def = WIDGET_DEFS[name];
    el.addClass(def.cls);
    desktopWidgetState.enabled[name] = true;
    desktopWidgetState.size[name] = item.size;
    widgetRender(name);
    if (Date.now() - (desktopWidgetState.fetched[name] || 0) > def.stale){
        def.load();
    }
    if (def.reload > 0){
        //The system widget asks less often than on the desktop: battery and data
        mobileHomeState.timers[name] = setInterval(function(){
            if (mhHomeInView()){
                def.load();
            }
        }, name === "system" ? 10000 : def.reload);
    }
}

//Nothing is fetched behind a window or in a hidden tab
function mhHomeInView(){
    return !document.hidden && !$("#fw-layer").hasClass("on");
}

//Called when the home screen shows again
function mobileHomeCatchUp(){
    Object.keys(mobileHomeState.timers).forEach(function(name){
        var def = WIDGET_DEFS[name];
        if (Date.now() - (desktopWidgetState.fetched[name] || 0) > def.stale){
            def.load();
        }
    });
}

function mhClockUpdate(){
    var el = $("#mobileHome .mwClock");
    if (el.length === 0){
        return;
    }
    var now = new Date();
    var two = function(n){ return (n < 10 ? "0" : "") + n; };
    var options = el.hasClass("small") ? {weekday: "short", month: "short", day: "numeric"} : {weekday: "long", month: "long", day: "numeric"};
    var date;
    try {
        date = now.toLocaleDateString(ncLanguage(), options);
    } catch (e) {
        date = now.toLocaleDateString(undefined, options);
    }
    el.find(".time").text(two(now.getHours()) + ":" + two(now.getMinutes()));
    el.find(".date").text(date);
}

/* ── The analog clock ── */

//A dial of size px: the numbers, then the hands
function mhAnalogDial(size){
    var svg = '<svg class="dial" viewBox="0 0 100 100" width="' + size + '" height="' + size + '" aria-hidden="true">' +
        '<circle class="face" cx="50" cy="50" r="49"/>';
    for (var n = 1; n <= 12; n++){
        var a = n * Math.PI / 6;
        svg += '<text class="numeral" x="' + (50 + 39 * Math.sin(a)).toFixed(2) + '" y="' + (50 - 39 * Math.cos(a)).toFixed(2) + '" dy="0.36em">' + n + '</text>';
    }
    //The hour and minute hands are thin at the root and broad beyond it
    var hand = function(name, tip){
        return '<g class="hand ' + name + '"><line class="stem" x1="50" y1="50" x2="50" y2="42"/>' +
            '<line class="blade" x1="50" y1="42" x2="50" y2="' + tip + '"/></g>';
    };
    return svg + hand("hour", 26) + hand("minute", 8) +
        '<circle class="hub" cx="50" cy="50" r="2.8"/>' +
        '<line class="hand second" x1="50" y1="57" x2="50" y2="4"/>' +
        '<circle class="pin" cx="50" cy="50" r="1.7"/><circle class="face" cx="50" cy="50" r="0.7"/></svg>';
}

function mhAnalogUpdate(){
    var el = $("#mobileHome .mwAnalog");
    if (el.length === 0){
        return;
    }
    var now = new Date();
    var angles = mobileHomeClockAngles(now);
    ["hour", "minute", "second"].forEach(function(hand){
        el.find(".hand." + hand).attr("transform", "rotate(" + angles[hand] + " 50 50)");
    });
    var day = el.find(".day");
    if (day.length === 0 || day.attr("data-day") === ncDateKey(now)){
        return;
    }
    var part = function(options){
        try {
            return now.toLocaleDateString(ncLanguage(), options);
        } catch (e) {
            return now.toLocaleDateString(undefined, options);
        }
    };
    day.attr("data-day", ncDateKey(now));
    day.find(".weekday").text(part({weekday: "long"}));
    day.find(".number").text(now.getDate());
    day.find(".month").text(part({month: "long"}));
}

//Moves the hands as each second starts, while the home screen is in view
function mhAnalogTick(){
    if (mhHomeInView()){
        mhAnalogUpdate();
    }
    setTimeout(mhAnalogTick, 1000 - (Date.now() % 1000) + 5);
}

/* ── Long press menu ── */

function mhBindPress(){
    var home = document.getElementById("sec-home");
    var press = mobileHomeState.press;
    var cancel = function(){
        clearTimeout(press.timer);
        press.timer = null;
    };
    home.addEventListener("touchstart", function(e){
        cancel();
        press.fired = false;
        if (e.touches.length !== 1){
            return;
        }
        var target = e.target;
        press.x = e.touches[0].clientX;
        press.y = e.touches[0].clientY;
        press.timer = setTimeout(function(){
            press.timer = null;
            press.fired = true;
            if (navigator.vibrate){
                navigator.vibrate(35);
            }
            mhMenuShow(target, press.x, press.y);
        }, 500);
    }, {passive: true});
    home.addEventListener("touchmove", function(e){
        var t = e.touches[0];
        if (press.timer && (Math.abs(t.clientX - press.x) > 10 || Math.abs(t.clientY - press.y) > 10)){
            cancel();
        }
    }, {passive: true});
    home.addEventListener("touchend", cancel, {passive: true});
    home.addEventListener("touchcancel", cancel, {passive: true});
    //The tap that ends a long press does nothing
    home.addEventListener("click", function(e){
        if (press.fired){
            press.fired = false;
            e.stopPropagation();
            e.preventDefault();
        }
    }, true);
    //Right click with a mouse; Android also sends this for a long press
    home.addEventListener("contextmenu", function(e){
        e.preventDefault();
        if (!press.fired){
            cancel();
            if (e.pointerType === "touch"){
                press.fired = true;
            }
            mhMenuShow(e.target, e.clientX, e.clientY);
        }
    });
    document.getElementById("mh-menu-overlay").addEventListener("click", function(){
        //The click of the finger that opened the menu lands here on some phones
        if (Date.now() - mobileHomeState.menuAt > 350){
            mhMenuClose();
        }
    });
}

const MH_CHECK = '<svg class="mh-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5 6.5 12 13 4.5"/></svg>';

function mhMenuShow(target, x, y){
    if (!mobileHomeState.modules){
        return;
    }
    var rows = [];
    var cell = $(target).closest(".mh-cell");
    var dockItem = $(target).closest(".dock-item");
    var name = cell.length ? cell.attr("data-name") : dockItem.attr("data-name");
    var copy = function(){ return JSON.parse(JSON.stringify(mobileHomeLayout())); };
    var index = function(layout, type){
        for (var i = 0; i < layout.home.length; i++){
            if (layout.home[i].type === type && layout.home[i].name === name){
                return i;
            }
        }
        return -1;
    };
    var remove = function(type){
        var layout = copy();
        var i = index(layout, type);
        if (i >= 0){
            layout.home.splice(i, 1);
            mobileHomeSave(layout);
        }
    };

    if (cell.length && cell.attr("data-type") === "widget"){
        var layout = copy();
        var item = layout.home[index(layout, "widget")];
        ["small", "default"].forEach(function(size){
            rows.push({
                text: mhStr("widget/size/" + size, size === "small" ? "Small" : "Default"),
                checked: item && item.size === size,
                run: function(){
                    if (item && item.size !== size){
                        item.size = size;
                        mobileHomeSave(layout);
                    }
                }
            });
        });
        if (!mobileHomeIsClock({type: "widget", name: name})){
            rows.push({text: mhStr("widget/refresh", "Refresh"), run: function(){
                if (name === "system" && desktopWidgetState.data.system){
                    desktopWidgetState.data.system.historyAt = 0;
                }
                WIDGET_DEFS[name].load(true);
            }});
        }
        rows.push({text: mhStr("widget/remove", "Remove Widget"), danger: true, run: function(){ remove("widget"); }});
    } else if (cell.length){
        rows.push({text: mhStr("mobile/open", "Open"), run: function(){ openModule(name); }});
        rows.push({text: mhStr("mobile/removeHome", "Remove from Home Screen"), danger: true, run: function(){ remove("app"); }});
    } else if (dockItem.length){
        rows.push({text: mhStr("mobile/open", "Open"), run: function(){ openModule(name); }});
        rows.push({text: mhStr("mobile/removeDock", "Remove from Dock"), danger: true, run: function(){
            var layout = copy();
            layout.dock = layout.dock.filter(function(n){ return n !== name; });
            mobileHomeSave(layout);
        }});
    }
    rows.push({text: mhStr("mobile/editHome", "Edit Home Screen"), run: openHomeSettings});

    var menu = $("#mh-menu").empty();
    rows.forEach(function(row){
        var button = $('<button type="button" class="fw-ctx-item"></button>')
            .toggleClass("red", !!row.danger)
            .toggleClass("checked", !!row.checked)
            .append(MH_CHECK)
            .append($("<span></span>").text(row.text))
            .on("click", function(){
                mhMenuClose();
                row.run();
            });
        menu.append(button);
    });
    $("#mh-menu-overlay").show();
    menu.show();
    menu.css({
        left: Math.max(10, Math.min(x, window.innerWidth - menu.outerWidth() - 10)) + "px",
        top: Math.max(10, Math.min(y, window.innerHeight - menu.outerHeight() - 10)) + "px"
    });
    mobileHomeState.menuAt = Date.now();
}

function mhMenuClose(){
    mobileHomeState.press.fired = false;
    $("#mh-menu-overlay, #mh-menu").hide();
}

function openHomeSettings(){
    newFloatWindow({
        url: "SystemAO/system_setting/index.html#" + encodeURIComponent(JSON.stringify({group: "Desktop", name: "Mobile UX"})),
        appicon: "SystemAO/desktop/img/personalization.png",
        title: "System Settings"
    });
}
