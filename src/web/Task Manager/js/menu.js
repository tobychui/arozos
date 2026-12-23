/*
    Task Manager - menus

    TM.menu(items, x, y) opens a menu at a place on the page. An item is
    {label, action, checked, radio, disabled, items (a submenu)} or "-".
*/

(function () {
    var open = [];      //the open menus, submenus last
    var closed = null;  //called when the first one goes away

    TM.closeMenu = function () {
        while (open.length) {
            open.pop().remove();
        }
        if (closed) {
            var f = closed;
            closed = null;
            f();
        }
    };

    TM.menuIsOpen = function () {
        return open.length > 0;
    };

    function closeAbove(level) {
        while (open.length > level) {
            open.pop().remove();
        }
    }

    function place(menu, x, y, flipX) {
        document.body.appendChild(menu);
        var w = menu.offsetWidth, h = menu.offsetHeight;
        if (x + w > window.innerWidth) {
            x = Math.max(0, (flipX === undefined ? x : flipX) - w);
        }
        if (y + h > window.innerHeight) {
            y = Math.max(0, window.innerHeight - h);
        }
        menu.style.left = x + "px";
        menu.style.top = y + "px";
    }

    function build(items, level) {
        var menu = TM.make("div", { class: "menu", role: "menu" });
        items.forEach(function (item) {
            if (item === "-") {
                menu.appendChild(TM.make("div", { class: "line" }));
                return;
            }
            var row = TM.make("button", { type: "button", role: "menuitem", class: item.checked ? (item.radio ? "radio" : "check") : "" }, [
                TM.make("span", { text: item.label }),
                item.items ? TM.make("i", { class: "sub" }) : (item.hint ? TM.make("em", { text: item.hint }) : null)
            ]);
            row.disabled = !!item.disabled;
            var enter = function () {
                closeAbove(level + 1);
                if (item.items && !item.disabled) {
                    var box = row.getBoundingClientRect(), sub = build(item.items, level + 1);
                    open.push(sub);
                    place(sub, box.right - 2, box.top - 3, box.left + 2);
                }
            };
            row.addEventListener("mouseenter", enter);
            row.addEventListener("click", function () {
                if (item.items) {
                    enter();
                    return;
                }
                TM.closeMenu();
                item.action();
            });
            menu.appendChild(row);
        });
        menu.addEventListener("contextmenu", function (e) {
            e.preventDefault();
        });
        return menu;
    }

    TM.menu = function (items, x, y, onClose) {
        TM.closeMenu();
        closed = onClose || null;
        var menu = build(items, 0);
        open.push(menu);
        place(menu, x, y);
    };

    //Keyboard: arrows move, right opens and left closes a submenu
    document.addEventListener("keydown", function (e) {
        if (!open.length) {
            return;
        }
        var menu = open[open.length - 1];
        var rows = Array.prototype.slice.call(menu.querySelectorAll("button:not(:disabled)"));
        var at = rows.indexOf(document.activeElement);
        if (e.key === "Escape") {
            TM.closeMenu();
        } else if (e.key === "ArrowDown") {
            (rows[at + 1] || rows[0]).focus();
        } else if (e.key === "ArrowUp") {
            (rows[at - 1] || rows[rows.length - 1]).focus();
        } else if (e.key === "ArrowRight" && at >= 0 && rows[at].querySelector(".sub")) {
            rows[at].click();
            open[open.length - 1].querySelector("button:not(:disabled)").focus();
        } else if (e.key === "ArrowLeft" && open.length > 1) {
            closeAbove(open.length - 1);
        } else {
            return;
        }
        e.preventDefault();
        e.stopPropagation();
    }, true);

    document.addEventListener("mousedown", function (e) {
        if (open.length && !e.target.closest(".menu") && !e.target.closest(".menubar")) {
            TM.closeMenu();
        }
    }, true);
    window.addEventListener("blur", TM.closeMenu);
    window.addEventListener("resize", TM.closeMenu);
})();
