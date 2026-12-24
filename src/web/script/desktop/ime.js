/*
    ArozOS Desktop - Input method switcher

    Typing with input methods in every window is the work of script/ime/
    (ArozIME.Host). Here is its button in the tray, with the label of the one
    in use, and the panel to pick another. Both are only there when the user
    turned on an input method besides English, in System Settings > Desktop &
    Themes > Input Methods.

    The host hears of changes made there by itself.

    Part of desktop.html, see README.md in this folder for the load order.
*/

var desktopIME = null;

function initInputMethods(){
    if (typeof ArozIME == "undefined"){
        return;
    }
    desktopIME = new ArozIME.Host({
        theme: function(){
            return document.body.classList.contains("darkTheme") ? "dark" : "light";
        },
        text: function(key){
            return applocale.getString("ime/" + key, "");
        },
        onchange: updateInputMethodTray,
        onpress: function(){
            //The panel leaves the focus in the window below, so a press there
            //is no blur of the desktop, which closes the other panels
            $("#imePanel").fadeOut(120);
        }
    });
    //The press must not take the focus out of the text field
    $("#trayIME, #imePanel").on("mousedown pointerdown", function(event){
        event.preventDefault();
    });
    desktopIME.reload();
}

function imeLabelElement(className, label){
    return $("<span></span>").addClass(className).toggleClass("symbol", label.length < 3).toggleClass("word", label.length >= 3).text(label);
}

function updateInputMethodTray(host){
    var button = $("#trayIME").toggle(host.active());
    button.empty().append(imeLabelElement("imeLabel", host.label()));
    button.attr("title", applocale.getString("ime/title", "Input method"));
    if (!host.active()){
        $("#imePanel").hide();
    }else if ($("#imePanel").is(":visible")){
        renderInputMethodPanel();
    }
}

function toggleInputMethodPanel(){
    if (!trayToggleAllowed("#imePanel")){
        return;
    }
    if ($("#imePanel").is(":visible")){
        $("#imePanel").fadeOut(120);
        return;
    }
    trayClosePanels("#imePanel");
    renderInputMethodPanel();
    $("#imePanel").stop(true, true).fadeIn(120);
}

function renderInputMethodPanel(){
    var panel = $("#imePanel").empty();
    desktopIME.methods().forEach(function(method){
        var row = $('<button type="button" class="imeRow" tabindex="-1" role="menuitemradio"></button>');
        var text = $('<div class="imeRowText"></div>');
        text.append($('<div class="imeRowName"></div>').text(method.name));
        if (method.detail != ""){
            text.append($('<div class="imeRowDetail"></div>').text(method.detail));
        }
        row.append(imeLabelElement("imeRowLabel", method.label), text);
        row.toggleClass("active", method.active).attr("aria-checked", method.active ? "true" : "false");
        row.on("click", function(){
            $("#imePanel").fadeOut(120);
            desktopIME.select(method.id);
        });
        panel.append(row);
    });
    var settings = $('<button type="button" class="imeRow" tabindex="-1"></button>');
    settings.text(applocale.getString("ime/preferences", "Input method settings"));
    settings.on("click", function(){
        $("#imePanel").fadeOut(120);
        widgetOpenSettings("Desktop", "Input Methods");
    });
    var mac = /Mac|iP(hone|ad)/.test(navigator.platform);
    var hotkey = $('<span class="imeHotkey"></span>').text(ArozIME.hotkeyLabel(desktopIME.preference.hotkey, mac));
    panel.append('<div class="imeDivider"></div>', $('<div class="imeFoot"></div>').append(settings, hotkey));
}
