/*
    Roofora - icons.js

    The game's own small SVG icon set (24 x 24, drawn with round strokes),
    used for resources, tabs, weather and buttons.
*/

const P = {
    water: '<path d="M12 3c3.5 4.6 6 7.9 6 11a6 6 0 0 1-12 0c0-3.1 2.5-6.4 6-11z" fill="currentColor" stroke="none"/><path d="M9.5 14.5a2.6 2.6 0 0 0 2.4 2.6" stroke="#fff" opacity=".7"/>',
    supplies: '<path d="M4 8l8-4 8 4v8l-8 4-8-4z" fill="currentColor" stroke="none" opacity=".9"/><path d="M4 8l8 4 8-4M12 12v8" stroke="#fff" opacity=".6"/>',
    seeds: '<ellipse cx="9" cy="13" rx="3" ry="4.5" transform="rotate(-25 9 13)" fill="currentColor" stroke="none"/><ellipse cx="15.5" cy="10" rx="2.6" ry="4" transform="rotate(20 15.5 10)" fill="currentColor" stroke="none" opacity=".75"/>',
    compost: '<path d="M3 18c2-6 5-9 9-9s7 3 9 9z" fill="currentColor" stroke="none"/><path d="M12 9V5m0 0c-2 0-3 1-3 2m3-2c2 0 3 1 3 2" />',
    ideas: '<path d="M9 17h6M10 20h4M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z" fill="currentColor" fill-opacity=".25"/>',
    leaf: '<path d="M5 19C5 10 10 5 19 5c0 9-5 14-14 14z" fill="currentColor" stroke="none"/><path d="M5 19L13 11" stroke="#fff" opacity=".7"/>',
    meal: '<path d="M3 12h18a9 6 0 0 1-18 0z" fill="currentColor" stroke="none"/><path d="M8 9c0-2 1-2 1-4M12 9c0-2 1-2 1-4M16 9c0-2 1-2 1-4"/>',
    people: '<circle cx="9" cy="8" r="3"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0"/><circle cx="16.5" cy="9" r="2.4"/><path d="M15 14.2a4.5 4.5 0 0 1 6 4.8"/>',
    build: '<path d="M14 6l4 4-9 9H5v-4z"/><path d="M13 7l4 4"/><path d="M15 4l5 5"/>',
    work: '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V3h6v1M8.5 10l1.5 1.5L13 8.5M8.5 15.5l1.5 1.5 3-3"/>',
    grow: '<path d="M12 21v-9"/><path d="M12 12c0-4 3-6 7-6 0 4-3 6-7 6zM12 15c0-3-2.5-5-6-5 0 3 2.5 5 6 5z" fill="currentColor" fill-opacity=".25"/>',
    journal: '<path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z"/><path d="M5 17a3 3 0 0 1 3-3h11M9 8h6"/>',
    friends: '<path d="M3 20V11l5-4 5 4v9z"/><path d="M13 20v-6l4-3 4 3v6"/><path d="M7 20v-4h2v4"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2.8v2.6M12 18.6v2.6M4.2 7.5l2.2 1.3M17.6 15.2l2.2 1.3M4.2 16.5l2.2-1.3M17.6 8.8l2.2-1.3"/><circle cx="12" cy="12" r="6.3"/>',
    pause: '<rect x="7" y="5" width="3.4" height="14" rx="1" fill="currentColor" stroke="none"/><rect x="13.6" y="5" width="3.4" height="14" rx="1" fill="currentColor" stroke="none"/>',
    play: '<path d="M8 5l11 7-11 7z" fill="currentColor" stroke="none"/>',
    fast: '<path d="M4 6l8 6-8 6zM12 6l8 6-8 6z" fill="currentColor" stroke="none"/>',
    fastest: '<path d="M2 6l6.5 6L2 18zM8.5 6l6.5 6-6.5 6zM15 6l6.5 6-6.5 6z" fill="currentColor" stroke="none"/>',
    rotl: '<path d="M4 12a8 8 0 1 0 2.4-5.7"/><path d="M4 4v4h4"/>',
    rotr: '<path d="M20 12a8 8 0 1 1-2.4-5.7"/><path d="M20 4v4h-4"/>',
    zoomin: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5M8.5 11h5M11 8.5v5"/>',
    zoomout: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5M8.5 11h5"/>',
    center: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    back: '<path d="M15 5l-7 7 7 7"/>',
    sun: '<circle cx="12" cy="12" r="4.2" fill="currentColor" stroke="none"/><path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M5.3 18.7l1.8-1.8M16.9 7.1l1.8-1.8"/>',
    moon: '<path d="M19 15.5A8 8 0 0 1 8.5 5a8 8 0 1 0 10.5 10.5z" fill="currentColor" stroke="none"/>',
    cloud: '<path d="M7 18a4.5 4.5 0 0 1-.6-9 5.5 5.5 0 0 1 10.6 1.5A3.8 3.8 0 0 1 17 18z" fill="currentColor" stroke="none"/>',
    rain: '<path d="M7 14a4.5 4.5 0 0 1-.6-9 5.5 5.5 0 0 1 10.6 1.5A3.8 3.8 0 0 1 17 14z" fill="currentColor" stroke="none"/><path d="M8 17l-1 3M12 17l-1 3M16 17l-1 3"/>',
    heat: '<circle cx="12" cy="12" r="4.2" fill="currentColor" stroke="none"/><path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M5.3 18.7l1.8-1.8M16.9 7.1l1.8-1.8" stroke-width="2.6"/>',
    wind: '<path d="M3 9h11a3 3 0 1 0-3-3M3 14h15a3 3 0 1 1-3 3M3 19h7"/>',
    breezy: '<path d="M3 10h10a2.6 2.6 0 1 0-2.6-2.6M3 15h13a2.6 2.6 0 1 1-2.6 2.6"/>',
    cold: '<path d="M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9M9.5 4.5L12 7l2.5-2.5M9.5 19.5L12 17l2.5 2.5"/>',
    star: '<path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.8L12 16.8l-5.2 2.8 1-5.8-4.3-4.1 5.9-.8z" fill="currentColor" stroke="none"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
    home: '<path d="M3 11l9-7 9 7M5 9.5V20h14V9.5"/><path d="M10 20v-5h4v5"/>',
    gift: '<rect x="4" y="9" width="16" height="11" rx="1"/><path d="M3 9h18M12 9v11M12 9c-2-4-6-4-6-1.5S10 9 12 9zm0 0c2-4 6-4 6-1.5S14 9 12 9z"/>',
    trade: '<path d="M4 8h14l-3-3M20 16H6l3 3"/>',
    visit: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>',
    music: '<path d="M9 18V6l11-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>',
    heart: '<path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z" fill="currentColor" stroke="none"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3 2"/>',
    sparkle: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" fill="currentColor" stroke="none"/><path d="M18.5 16.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z" fill="currentColor" stroke="none"/>',
    expand: '<rect x="3" y="9" width="8" height="12"/><rect x="13" y="4" width="8" height="17" stroke-dasharray="2.4 2"/><path d="M17 10v6M14 13h6"/>',
    floor: '<path d="M12 4l9 5-9 5-9-5z"/><path d="M3 14l9 5 9-5"/>',
    egg: '<path d="M12 3c3.5 0 6 6 6 10a6 6 0 0 1-12 0c0-4 2.5-10 6-10z" fill="currentColor" stroke="none"/>',
    pot: '<path d="M6 12h12l-1.5 8h-9z" fill="currentColor" stroke="none"/><path d="M12 12V8m0 0c-3 0-4-2-4-4 3 0 4 2 4 4zm0 0c3 0 4-2 4-4-3 0-4 2-4 4z"/>',
    follow: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    chat: '<path d="M4 5h16v11H9l-5 4z"/>',
    book: '<path d="M4 5c3-1 6-1 8 1 2-2 5-2 8-1v14c-3-1-6-1-8 1-2-2-5-2-8-1z"/><path d="M12 6v14"/>'
};

export function icon(name, cls = "") {
    const body = P[name] || P.info;
    return '<svg class="ico ' + cls + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + "</svg>";
}

export function weatherIcon(kind, night) {
    if (kind === "clear") {
        return night ? "moon" : "sun";
    }
    return { cloudy: "cloud", rain: "rain", heat: "heat", wind: "wind", breezy: "breezy", cold: "cold" }[kind] || "sun";
}
