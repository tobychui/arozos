/*
    Device Manager - icons

    One line drawing per kind of device on a 20 x 20 grid, drawn with the
    colour of the text around it.
*/

(function () {
    var PATHS = {
        computer: "M3 3.5h14v10H3zM7.5 16.5h5M10 13.5v3",
        processor: "M5.5 5.5h9v9h-9zM8 8h4v4H8zM8 5.5V3M12 5.5V3M8 17v-2.5M12 17v-2.5M5.5 8H3M5.5 12H3M17 8h-2.5M17 12h-2.5",
        memory: "M2.5 6h15v7h-15zM5.5 8.5v2M8.5 8.5v2M11.5 8.5v2M14.5 8.5v2M4.5 13v2M7.5 13v2M12.5 13v2M15.5 13v2",
        storage: "M3 4h14v5H3zM3 11h14v5H3zM5.5 6.5h.01M5.5 13.5h.01M8.5 6.5h6M8.5 13.5h6",
        disk: "M5 3h10l2.5 8v5.5h-15V11zM2.5 11h15M14 13.8h.01M5.5 13.8h4",
        raid: "M3.5 5c0-1.2 2.9-2 6.5-2s6.5.8 6.5 2-2.9 2-6.5 2-6.5-.8-6.5-2zM3.5 5v10c0 1.2 2.9 2 6.5 2s6.5-.8 6.5-2V5M3.5 10c0 1.2 2.9 2 6.5 2s6.5-.8 6.5-2",
        optical: "M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM10 8a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM13 6.5l1.5-1.2",
        volume: "M10 3v7l5.5 4.5M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14z",
        display: "M2.5 5.5h15v8h-15zM2.5 3v14M9 7.5a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM13 8h2M13 11h2M6 13.5V16M12 13.5V16",
        monitor: "M2.5 4h15v10h-15zM7 17h6M10 14v3",
        network: "M3 3.5h14v9.5h-3v3H6v-3H3zM7 6.5v2.5M10 6.5v2.5M13 6.5v2.5",
        audio: "M3 7.5v5h3l4 3.5V4L6 7.5zM13 7.5a3.5 3.5 0 0 1 0 5M15 5a7 7 0 0 1 0 10",
        usb: "M10 17V3M8 5l2-2.5L12 5M10 13.5l-4-3V8.5M10 11.5l4-3v-1.5M4.8 6.5h2.4v2H4.8zM14 5.5a.7.7 0 1 0 0 1.4.7.7 0 0 0 0-1.4zM10 15.5a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4z",
        keyboard: "M2 5.5h16v9H2zM5 8.5h.01M8 8.5h.01M11 8.5h.01M14 8.5h.01M6 11.8h8",
        mouse: "M10 2.5c-2.7 0-4.5 2-4.5 4.5v6c0 2.5 1.8 4.5 4.5 4.5s4.5-2 4.5-4.5V7c0-2.5-1.8-4.5-4.5-4.5zM10 5.5v3",
        hid: "M6.5 5.5h7a4 4 0 0 1 4 4c0 3-.8 5.5-2.3 5.5-1.3 0-1.7-2.5-2.7-2.5h-5c-1 0-1.4 2.5-2.7 2.5-1.5 0-2.3-2.5-2.3-5.5a4 4 0 0 1 4-4zM6.5 8v2.5M5.2 9.2h2.6M13.5 9.2h.01",
        camera: "M2.5 6h3.5l1.5-2h5L14 6h3.5v9.5h-15zM10 7.8a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
        bluetooth: "M6 6.5l8 7-4 3.5V3l4 3.5-8 7",
        printer: "M5.5 7.5V3h9v4.5M5.5 14H3V7.5h14V14h-2.5M5.5 11.5h9V17h-9z",
        port: "M2.5 6h15l-1.5 8H4zM6 8.7h.01M8.7 8.7h.01M11.3 8.7h.01M14 8.7h.01M7.3 11.3h.01M10 11.3h.01M12.7 11.3h.01",
        portable: "M6 2.5h8v15H6zM9 15h2",
        battery: "M2.5 6.5h13v7h-13zM17.5 9v2M5 9v2M8 9v2M11 9v2",
        sensor: "M8 11.5V4.5a2 2 0 0 1 4 0v7a3.5 3.5 0 1 1-4 0zM10 8v6",
        security: "M10 2.5l6 2.5v4.5c0 3.8-2.5 6.5-6 8-3.5-1.5-6-4.2-6-8V5zM7.5 9.8l2 2 3.2-3.6",
        firmware: "M4 6h12v8H4zM6.5 6V3.5M10 6V3.5M13.5 6V3.5M6.5 16.5V14M10 16.5V14M13.5 16.5V14M6.5 10h.01",
        system: "M3.5 3.5h13v13h-13zM7 3.5V8h3v4h3v4.5M13 3.5V6M7 16.5V14M6.5 11h.01M13.5 8.5h.01",
        software: "M3 4h14v12H3zM3 7.5h14M8 10l-1.8 1.8L8 13.6M12 10l1.8 1.8-1.8 1.8",
        other: "M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM8 8.2a2 2 0 1 1 2.8 1.8c-.5.3-.8.6-.8 1.2M10 13.5h.01",
        grid: "M3.5 3.5h5v5h-5zM11.5 3.5h5v5h-5zM3.5 11.5h5v5h-5zM11.5 11.5h5v5h-5z",
        tree: "M3 3.5h5v3H3zM12 8.5h5v3h-5zM12 14h5v3h-5zM5.5 6.5v9H12M5.5 10H12",
        expand: "M4 4h12v12H4zM10 7v6M7 10h6",
        collapse: "M4 4h12v12H4zM7 10h6",
        refresh: "M16 10a6 6 0 1 1-1.8-4.3M16.2 3v3.4h-3.4",
        empty: "M5.5 3.5h9v13h-9zM8 6.5h4"
    };
    var NS = "http://www.w3.org/2000/svg";

    DM.icon = function (kind) {
        var svg = document.createElementNS(NS, "svg"), path = document.createElementNS(NS, "path");
        svg.setAttribute("viewBox", "0 0 20 20");
        svg.setAttribute("class", "icon");
        svg.setAttribute("aria-hidden", "true");
        path.setAttribute("d", PATHS[kind] || PATHS.other);
        svg.appendChild(path);
        return svg;
    };
})();
