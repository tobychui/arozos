/*
    Agents: icons

    Line icons on a 24 x 24 grid, drawn for this app.
        icon("plus")            an <svg> element
*/
var ICONS = {
    plus: "M12 5v14M5 12h14",
    search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l4.5 4.5",
    sidebar: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM9 4v16",
    terminal: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM7 9l3 3-3 3M13 15h4",
    lock: "M7 11h10a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2zM8 11V8a4 4 0 0 1 8 0v3",
    memory: "M6 4h12v16l-6-4-6 4z",
    skill: "M13 3L5 13h6l-1 8 8-11h-6z",
    settings: "M4 7h9M17 7h3M4 17h3M11 17h9M15 4.5a2.500 2.500 0 1 0 0 5 2.500 2.500 0 0 0 0-5zM9 14.500a2.500 2.500 0 1 0 0 5 2.500 2.500 0 0 0 0-5z",
    send: "M12 19V6M6 11.500L12 5.500l6 6",
    stop: "M8 8h8v8H8z",
    attach: "M20 11.500l-8.200 8a5 5 0 0 1-7-7l8.500-8.300a3.300 3.300 0 0 1 4.700 4.700l-8.300 8a1.700 1.700 0 0 1-2.400-2.400l7.600-7.300",
    upload: "M12 15V4M8 8l4-4 4 4M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3",
    folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
    file: "M7 3h7l5 5v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM14 3v5h5",
    edit: "M4 20l1-4L16 5l3 3L8 19zM14 7l3 3",
    code: "M8 7l-5 5 5 5M16 7l5 5-5 5M13.500 5l-3 14",
    globe: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c2.5 2.5 3.8 5.6 3.8 9s-1.3 6.5-3.8 9c-2.5-2.5-3.8-5.6-3.8-9S9.5 5.5 12 3z",
    book: "M5 4h12a2 2 0 0 1 2 2v14H7a2 2 0 0 1-2-2zM5 18a2 2 0 0 1 2-2h12",
    chevron: "M9 6l6 6-6 6",
    compact: "M4 12h16M12 3v5.500M9 6l3 3 3-3M12 21v-5.500M9 18l3-3 3 3",
    down: "M6 9l6 6 6-6",
    check: "M5 12.500l4.500 4.500L19 7.500",
    cross: "M6 6l12 12M18 6L6 18",
    copy: "M9 9h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1",
    retry: "M20 12a8 8 0 1 1-2.500-5.800M20 4v4.500h-4.500",
    trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5",
    more: "M6 12h.01M12 12h.01M18 12h.01",
    pin: "M9 4h6l-1 6 3 3H7l3-3zM12 13v7",
    download: "M12 4v11M8 11l4 4 4-4M4 19h16",
    play: "M8 5l11 7-11 7z",
    model: "M12 3l8 4.500v9L12 21l-8-4.500v-9zM12 12l8-4.500M12 12v9M12 12L4 7.500",
    plug: "M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4",
    think: "M9 18h6M10 21h4M8.500 14.500A6 6 0 1 1 15.500 14.500c-.6.600-1 1.200-1 2v1h-5v-1c0-.8-.4-1.400-1-2z",
    shield: "M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6z",
    chat: "M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8l-5 4v-4H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z",
    warning: "M12 4l9 16H3zM12 10v4M12 17h.01",
    sun: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2.500v2M12 19.500v2M2.500 12h2M19.500 12h2M5.300 5.300l1.400 1.400M17.300 17.300l1.400 1.400M5.300 18.700l1.400-1.400M17.300 6.700l1.400-1.400",
    moon: "M20 14.500A8.500 8.500 0 0 1 9.500 4 8.500 8.500 0 1 0 20 14.500z",
    arrow: "M12 5v13M6 12.500l6 6 6-6"
};

function icon(name) {
    var svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", "icon");
    svg.setAttribute("aria-hidden", "true");
    var path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", ICONS[name] || "");
    svg.appendChild(path);
    return svg;
}

/*
    el("button.quiet", {title: T("Copy"), onclick: f}, [icon("copy"), T("Copy")])
    Text children become text nodes, so nothing is ever read as HTML.
*/
function el(spec, props, children) {
    var parts = spec.split("."), node = document.createElement(parts[0]);
    if (parts.length > 1) node.className = parts.slice(1).join(" ");
    if (props && (Array.isArray(props) || typeof props === "string" || props.nodeType)) { children = props; props = null; }
    for (var k in props || {}) {
        var v = props[k];
        if (v === undefined || v === null || v === false) continue;
        if (/^on/.test(k)) node.addEventListener(k.substring(2), v);
        else if (k === "value" || k === "checked" || k === "disabled" || k === "hidden") node[k] = v;
        else node.setAttribute(k, v === true ? "" : v);
    }
    if (children !== undefined && children !== null) {
        (Array.isArray(children) ? children : [children]).forEach(function (c) {
            if (c === null || c === undefined || c === false) return;
            node.appendChild(c.nodeType ? c : document.createTextNode(String(c)));
        });
    }
    return node;
}

function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); return node; }
