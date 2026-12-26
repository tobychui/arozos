/*
    On Screen Keyboard - typing into the focused field

    The desktop keeps the last focused text field in window.ime.focus. A
    browser does not let a page produce real key presses, so each key is
    sent as keydown / keypress / keyup events, and what the browser would
    have done by itself (typing, deleting, moving the caret) is done here
    unless the app cancels the event.

    author: tobychui
*/

var OskInput = (function () {
    var overwrite = false;  //Toggled by the Insert key

    function host() {
        if (ao_module_virtualDesktop && parent.window.ime) {
            return parent.window.ime;
        }
        return null;
    }

    //Register as the desktop's input method. Returns false if there is none.
    function connect() {
        if (host() == null) {
            return false;
        }
        //Physical key presses need no handling, their default action applies
        host().handler = handleKeydownInput;
        //Clicks on this window must not clear the focused field
        ao_module_ime = true;
        return true;
    }

    function disconnect() {
        if (host() != null && host().handler == handleKeydownInput) {
            host().handler = null;
        }
    }

    function handleKeydownInput() { }

    function target() {
        var element = null;
        if (host() != null) {
            element = host().focus;
        } else if (!ao_module_virtualDesktop) {
            element = document.getElementById("oskPreview");
        }
        //The window or page that owned the field may be gone by now
        if (!element || !element.isConnected || !element.ownerDocument.defaultView || element.disabled) {
            return null;
        }
        return element;
    }

    function fire(element, type, stroke) {
        var view = element.ownerDocument.defaultView;
        var event = new view.KeyboardEvent(type, {
            key: stroke.key,
            code: stroke.code,
            shiftKey: stroke.shift,
            ctrlKey: stroke.ctrl,
            altKey: stroke.alt,
            bubbles: true,
            cancelable: true
        });
        //Older handlers read the numeric codes, which the constructor leaves at 0
        var charCode = type == "keypress" ? (stroke.key == "Enter" ? 13 : stroke.key.charCodeAt(0)) : 0;
        var number = charCode || stroke.keyCode;
        Object.defineProperty(event, "keyCode", { get: function () { return number; } });
        Object.defineProperty(event, "which", { get: function () { return number; } });
        Object.defineProperty(event, "charCode", { get: function () { return charCode; } });
        return element.dispatchEvent(event);
    }

    //Send one key. Returns false if there is no field to send it to.
    function send(stroke) {
        if (stroke.key == "Insert" && !stroke.ctrl && !stroke.shift) {
            overwrite = !overwrite;
        }
        var element = target();
        if (element == null) {
            return false;
        }
        element.focus();
        if (fire(element, "keydown", stroke)) {
            var proceed = true;
            if (stroke.text || stroke.key == "Enter") {
                proceed = fire(element, "keypress", stroke);
            }
            if (proceed && element.isConnected) {
                defaultAction(element, stroke);
            }
        }
        if (element.isConnected) {
            fire(element, "keyup", stroke);
        }
        return true;
    }

    /* Editing */

    //execCommand keeps the field's undo history and fires its input events
    function command(element, name, value) {
        var doc = element.ownerDocument;
        if (doc.activeElement !== element) {
            return false;
        }
        try {
            return doc.execCommand(name, false, value);
        } catch (e) {
            return false;
        }
    }

    function replaceRange(element, text, start, end) {
        element.setRangeText(text, start, end, "end");
        var view = element.ownerDocument.defaultView;
        element.dispatchEvent(new view.Event("input", { bubbles: true }));
    }

    function insertText(element, text) {
        if (element.readOnly) {
            return;
        }
        var start = element.selectionStart;
        var end = element.selectionEnd;
        if (start == null) {
            //Fields such as type="number" have no caret
            if (!command(element, "insertText", text)) {
                element.value += text;
            }
            return;
        }
        var next = element.value.charAt(start);
        if (overwrite && start == end && text != "\n" && next != "" && next != "\n") {
            element.setSelectionRange(start, start + 1);
            end = start + 1;
        }
        if (!command(element, "insertText", text)) {
            replaceRange(element, text, start, end);
        }
    }

    function wordBoundary(value, position, step) {
        var space = /\s/;
        var next = function () {
            return value.charAt(step < 0 ? position - 1 : position);
        };
        while (next() != "" && space.test(next())) {
            position += step;
        }
        while (next() != "" && !space.test(next())) {
            position += step;
        }
        return position;
    }

    //Backspace (step -1) and Delete (step 1), by word with Ctrl
    function erase(element, step, byWord) {
        if (element.readOnly) {
            return;
        }
        var start = element.selectionStart;
        var end = element.selectionEnd;
        if (start == null) {
            command(element, step < 0 ? "delete" : "forwardDelete");
            return;
        }
        if (start == end) {
            var to = byWord ? wordBoundary(element.value, start, step) :
                Math.max(0, Math.min(element.value.length, start + step));
            if (to == start) {
                return;
            }
            start = Math.min(start, to);
            end = Math.max(end, to);
            element.setSelectionRange(start, end);
        }
        if (!command(element, step < 0 ? "delete" : "forwardDelete")) {
            replaceRange(element, "", start, end);
        }
    }

    /* Caret movement */

    function caretOf(element) {
        return element.selectionDirection == "backward" ? element.selectionStart : element.selectionEnd;
    }

    function lineHeightOf(element) {
        var style = element.ownerDocument.defaultView.getComputedStyle(element);
        return parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2 || 16;
    }

    function scrollToCaret(element, position) {
        if (element.tagName != "TEXTAREA") {
            return;
        }
        var height = lineHeightOf(element);
        var top = (element.value.slice(0, position).split("\n").length - 1) * height;
        if (top < element.scrollTop) {
            element.scrollTop = top;
        } else if (top + height * 2 > element.scrollTop + element.clientHeight) {
            element.scrollTop = top + height * 2 - element.clientHeight;
        }
    }

    function moveCaret(element, position, extend) {
        position = Math.max(0, Math.min(element.value.length, position));
        if (extend) {
            var anchor = element.selectionDirection == "backward" ? element.selectionEnd : element.selectionStart;
            element.setSelectionRange(Math.min(anchor, position), Math.max(anchor, position),
                position < anchor ? "backward" : "forward");
        } else {
            element.setSelectionRange(position, position);
        }
        scrollToCaret(element, position);
    }

    //The position `count` lines above (negative) or below the caret
    function verticalPosition(value, position, count) {
        var lines = value.split("\n");
        var line = 0;
        var column = position;
        while (column > lines[line].length) {
            column -= lines[line].length + 1;
            line++;
        }
        var wanted = line + count;
        if (wanted < 0) {
            return 0;
        }
        if (wanted >= lines.length) {
            return value.length;
        }
        var start = 0;
        for (var i = 0; i < wanted; i++) {
            start += lines[i].length + 1;
        }
        return start + Math.min(column, lines[wanted].length);
    }

    function navigate(element, stroke) {
        if (element.selectionStart == null) {
            return;
        }
        var value = element.value;
        var caret = caretOf(element);
        var selected = element.selectionStart != element.selectionEnd;
        var lineStart = value.slice(0, caret).lastIndexOf("\n") + 1;
        var lineEnd = value.indexOf("\n", caret);
        if (lineEnd < 0) {
            lineEnd = value.length;
        }
        var page = Math.max(1, Math.floor(element.clientHeight / lineHeightOf(element)) - 1);
        var position = caret;

        switch (stroke.key) {
            case "ArrowLeft":
                if (selected && !stroke.shift) {
                    position = element.selectionStart;
                } else {
                    position = stroke.ctrl ? wordBoundary(value, caret, -1) : caret - 1;
                }
                break;
            case "ArrowRight":
                if (selected && !stroke.shift) {
                    position = element.selectionEnd;
                } else {
                    position = stroke.ctrl ? wordBoundary(value, caret, 1) : caret + 1;
                }
                break;
            case "ArrowUp":
                position = verticalPosition(value, caret, -1);
                break;
            case "ArrowDown":
                position = verticalPosition(value, caret, 1);
                break;
            case "PageUp":
                position = verticalPosition(value, caret, -page);
                break;
            case "PageDown":
                position = verticalPosition(value, caret, page);
                break;
            case "Home":
                position = stroke.ctrl ? 0 : lineStart;
                break;
            case "End":
                position = stroke.ctrl ? value.length : lineEnd;
                break;
        }
        moveCaret(element, position, stroke.shift);
    }

    /* Shortcuts and focus */

    function paste(element) {
        var clipboard = element.ownerDocument.defaultView.navigator.clipboard;
        if (!clipboard || !clipboard.readText) {
            command(element, "paste");
            return;
        }
        clipboard.readText().then(function (text) {
            if (element.isConnected && text) {
                element.focus();
                insertText(element, text);
            }
        }).catch(function () { });
    }

    function shortcut(element, stroke) {
        switch (stroke.key.toLowerCase()) {
            case "a":
                element.select();
                break;
            case "c":
                command(element, "copy");
                break;
            case "x":
                command(element, "cut");
                break;
            case "v":
                paste(element);
                break;
            case "z":
                command(element, stroke.shift ? "redo" : "undo");
                break;
            case "y":
                command(element, "redo");
                break;
        }
    }

    function focusNextField(element, step) {
        var doc = element.ownerDocument;
        var fields = Array.prototype.filter.call(
            doc.querySelectorAll("input, textarea, select, button, a[href]"),
            function (field) {
                return !field.disabled && field.tabIndex >= 0 && field.getClientRects().length > 0;
            });
        var index = fields.indexOf(element);
        if (index < 0 || fields.length == 0) {
            return;
        }
        var next = fields[(index + step + fields.length) % fields.length];
        next.focus();
        if (host() != null && (next.tagName == "INPUT" || next.tagName == "TEXTAREA")) {
            host().focus = next;
        }
    }

    function submitForm(element) {
        if (!element.form) {
            return;
        }
        var button = element.form.querySelector("input[type=submit], button[type=submit], button:not([type])");
        if (button) {
            button.click();
        }
    }

    //What a physical key would have done if the app did not cancel it
    function defaultAction(element, stroke) {
        if (stroke.ctrl && stroke.key.length == 1) {
            shortcut(element, stroke);
            return;
        }
        if (stroke.text) {
            insertText(element, stroke.text);
            return;
        }
        switch (stroke.key) {
            case "Backspace":
                erase(element, -1, stroke.ctrl);
                break;
            case "Delete":
                erase(element, 1, stroke.ctrl);
                break;
            case "Enter":
                if (element.tagName == "TEXTAREA") {
                    insertText(element, "\n");
                } else {
                    submitForm(element);
                }
                break;
            case "Tab":
                if (element.tagName == "TEXTAREA" && !stroke.shift) {
                    insertText(element, "\t");
                } else {
                    focusNextField(element, stroke.shift ? -1 : 1);
                }
                break;
            case "ArrowLeft":
            case "ArrowRight":
            case "ArrowUp":
            case "ArrowDown":
            case "PageUp":
            case "PageDown":
            case "Home":
            case "End":
                navigate(element, stroke);
                break;
        }
    }

    return {
        connect: connect,
        disconnect: disconnect,
        send: send,
        isOverwrite: function () { return overwrite; }
    };
})();

//Overwrite the ao_module close handler
function ao_module_close() {
    //Deregister this IME from the desktop
    OskInput.disconnect();
    if (!ao_module_virtualDesktop) {
        window.close('', '_parent', '');
        window.location.href = ao_root + "SystemAO/closeTabInsturction.html";
        return;
    }
    parent.closeFwProcess(ao_module_windowID);
}
