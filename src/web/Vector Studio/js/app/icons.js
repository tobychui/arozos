/*
    Vector Studio - the icons, drawn for this app on a 20 x 20 grid.
    Lines take the text colour; "F" marks filled shapes, "D" thin ones and
    "H" half see-through ones.
*/

const I = {
    /* tools */
    select: "F M5 2.5V16l3.4-3.1 2.1 4.8 2.2-1-2.1-4.6h4.6z",
    direct: "M5.5 3.6v11.2l2.7-2.5 2.2 4.8 1.1-.5-2.1-4.7h3.7z",
    group: "M4.5 3.6v11.2l2.7-2.5 2.2 4.8 1.1-.5-2.1-4.7h3.7z|M15 12.5v5M12.5 15h5",
    wand: "M4 16.5l7.5-7.5|M13.5 2.5v3M13.5 9v2.5M9.5 7H12M15.5 7H18M10.8 4.2l1.3 1.3M16.3 4.2L15 5.5M16.3 9.8L15 8.5",
    lasso: "M6.5 13.5C3.5 12.6 2.5 10.6 2.5 8.6 2.5 5.4 5.9 3 10 3s7.5 2.4 7.5 5.4-3.2 5.3-7 5.3c-1 0-1.6 0-2.2-.1|M6.6 11.9a1.6 1.6 0 1 0 1.4 2.4c.4-.9-.5-2.3-1.4-2.4zM7.2 15c.2 1.2-.3 2.2-1.4 2.6",
    pen: "M10 2.5L6 9.8c.2 2.2.8 3.7 1.6 5.2h4.8c.8-1.5 1.4-3 1.6-5.2z|M10 2.5v7.3|M7.6 17.3h4.8|F M10 8.7a1.3 1.3 0 1 0 0 2.6 1.3 1.3 0 0 0 0-2.6z",
    penadd: "M8 2.5L4 9.8c.2 2.2.8 3.7 1.6 5.2h4.8c.8-1.5 1.4-3 1.6-5.2z|M8 2.5v7.3|M5.6 17.3h4.8|M16 3v5M13.5 5.5h5",
    pendel: "M8 2.5L4 9.8c.2 2.2.8 3.7 1.6 5.2h4.8c.8-1.5 1.4-3 1.6-5.2z|M8 2.5v7.3|M5.6 17.3h4.8|M13.5 5.5h5",
    penconv: "M4 16l6-11 6 11|M7.7 9.5L10 5l2.3 4.5",
    type: "F M4 3.5h12v3.6h-1.2c-.2-1.5-.8-2.1-2.3-2.1h-1.3v9.8c0 .9.4 1.1 1.8 1.2v1H7v-1c1.4-.1 1.8-.3 1.8-1.2V5H7.5C6 5 5.4 5.6 5.2 7.1H4z",
    areatype: "D M2.5 2.5h15v15h-15z|F M6 5.5h8v2.6h-.9c-.1-1-.6-1.4-1.5-1.4h-.8v6.4c0 .6.3.8 1.2.8v.7H8v-.7c.9 0 1.2-.2 1.2-.8V6.7h-.8c-.9 0-1.4.4-1.5 1.4H6z",
    pathtype: "M2.5 15.5c4-4.5 8 3 15-2|F M6 2.5h8v2.6h-.9c-.1-1-.6-1.4-1.5-1.4h-.8v5.4c0 .6.3.8 1.2.8v.7H8v-.7c.9 0 1.2-.2 1.2-.8V3.7h-.8c-.9 0-1.4.4-1.5 1.4H6z",
    line: "M3.5 16.5l13-13",
    arc: "M3.5 16.5c0-7.5 5.5-13 13-13",
    spiral: "M10.3 10.3c.6-.9-.4-1.7-1.3-1.4-1.6.5-1.9 2.6-.8 3.7 1.7 1.7 4.7.8 5.5-1.5 1-2.9-1.1-5.8-4-6.1-3.9-.4-7 3-6.7 6.8.3 3.5 3.3 6 6.7 5.7",
    grid: "M3 3h14v14H3zM3 7.7h14M3 12.3h14M7.7 3v14M12.3 3v14",
    polar: "M10 2.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15zM10 6a4 4 0 1 0 0 8 4 4 0 0 0 0-8z|D M10 2.5v15M2.5 10h15",
    rect: "M3 4.5h14v11H3z",
    round: "M6.5 4.5h7a3.5 3.5 0 0 1 3.5 3.5v4a3.5 3.5 0 0 1-3.5 3.5h-7A3.5 3.5 0 0 1 3 12V8a3.5 3.5 0 0 1 3.5-3.5z",
    ellipse: "M10 4.5c4 0 7.2 2.4 7.2 5.5s-3.2 5.5-7.2 5.5S2.8 13.1 2.8 10 6 4.5 10 4.5z",
    polygon: "M6.2 3.5h7.6l3.8 6.5-3.8 6.5H6.2L2.4 10z",
    star: "M10 2.5l2.3 5 5.4.6-4 3.7 1.1 5.4L10 14.5l-4.8 2.7 1.1-5.4-4-3.7 5.4-.6z",
    brush: "M16.8 3.2c-3 1.7-6.2 5-7.7 7.2l1.7 1.6c2.1-1.6 5-5.2 6-8.8z|F M8.2 11.2c-1.7-.1-2.7 1-2.9 2.3-.2 1.3-.8 2-2.1 2.3 1.9 1.6 6.2 1.2 6.7-2.2z",
    pencil: "M3.5 16.5l.9-3.7L13.6 3.6l2.8 2.8-9.2 9.2zM12 5.2L14.8 8M4.4 12.8l2.8 2.8",
    smooth: "M3.5 13.5l.7-2.9 6.2-6.2 2.2 2.2-6.2 6.2zM3 17c2-2.2 3.6-2.2 5.4-.6 2 1.7 4.2 1.6 8.6-2.4",
    patherase: "M3.5 12.5l.7-2.9 6.2-6.2 2.2 2.2-6.2 6.2zM10.5 16.5l5-5 2 2-3 3zM3 17h4",
    blob: "F M17 3c-2.6 1-5.2 3.8-6.6 5.8l1.5 1.4C13.8 8.8 16.2 6 17 3z|M3 12.5c0-2 2.3-3 4-2.3 1.4.6 1.3 2.1 3 2.5 2.1.5 3.5-.6 4.6.6 1.4 1.6-.7 3.7-4.6 3.7-4.5 0-7-2.2-7-4.5z",
    eraser: "M3 12.5L11 4.5l5.5 5.5-6.5 6.5H7zM7.2 8.3l5.5 5.5M10 16.5h7",
    scissors: "M4 3l8.5 10M16 3L7.5 13|M5.7 12.6a2.2 2.2 0 1 0 0 4.4 2.2 2.2 0 0 0 0-4.4zM14.3 12.6a2.2 2.2 0 1 0 0 4.4 2.2 2.2 0 0 0 0-4.4z",
    knife: "M16.5 3L6 13.5l-2.8.8 5.3 2.2c3-2.7 6.5-7.5 8-13.5z|M7 12.5l2.8 2.2",
    rotate: "M15.8 12.5a6.3 6.3 0 1 1 .4-4|M16.8 4.2l-.4 4.5-4.2-1.2",
    reflect: "M10 2.5v15|M7.5 5L2.5 15h5z|H M12.5 5l5 10h-5z",
    scale: "M3 9.5h7.5V17H3z|D M3 7V3h14v14h-4|M10.5 9.5L15 5M11.5 5H15v3.5",
    shear: "M6.5 4.5h11l-4 11h-11z|D M2.5 4.5h2M15.5 15.5h2",
    width: "M3 10c4 0 5-6 7-6s3 6 7 6c-4 0-5 6-7 6s-3-6-7-6z|M10 4v12",
    free: "D M4 4h12v12H4z|F M2.7 2.7h2.6v2.6H2.7zM14.7 2.7h2.6v2.6h-2.6zM2.7 14.7h2.6v2.6H2.7zM14.7 14.7h2.6v2.6h-2.6z",
    build: "M7.5 3.5a5 5 0 1 0 0 10 5 5 0 0 0 0-10z|M12.5 6.5a5 5 0 1 0 0 10 5 5 0 0 0 0-10z|H M10 4.2a5 5 0 0 1 0 8.6 5 5 0 0 1 0-8.6z",
    gradient: "M3 5h14v10H3z|H M3 5h4.5v10H3zM7.5 5H10v10H7.5z|F M3 5h3v10H3z",
    eyedrop: "M4 16l.5-2.5 6.6-6.6 2 2L6.5 15.5zM11 5.5l3.5 3.5|F M12.3 5.7c.8-1.4 1.7-2.6 2.8-2.7 1.2-.1 2 .7 1.9 1.9-.1 1.1-1.3 2-2.7 2.8z",
    measure: "M2.5 12.5l10-10 5 5-10 10z|M5 10l1.7 1.7M7.5 7.5l2.5 2.5M10 5l1.7 1.7",
    blend: "M2.5 11.5h6v6h-6z|D M6 8h6v6|M12.5 3.8a3 3 0 1 0 0 6 3 3 0 0 0 0-6z|D M4.5 9.8h6",
    artboard: "M5 5h10v10H5z|D M5 1.5V5H1.5M15 1.5V5h3.5M5 18.5V15H1.5M15 18.5V15h3.5",
    hand: "M6.3 11V5.2c0-1.5 2-1.5 2 0V9M8.3 9V3.7c0-1.5 2.1-1.5 2.1 0V9M10.4 9V4.5c0-1.5 2.1-1.5 2.1 0v5M12.5 9.5V6.2c0-1.4 2-1.4 2 0V12c0 3.5-1.8 5.5-4.8 5.5-2.7 0-3.7-1.3-4.8-3.4l-1.7-3.3c-.7-1.4.9-2.2 1.7-1.1L6.3 11",
    zoom: "M8.5 3a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM12.5 12.5L17 17",

    /* paint wells */
    swap: "M4 7.5c0-3 1.5-4 4.5-4h4M10 1l3 2.5L10 6M16 12.5c0 3-1.5 4-4.5 4h-4M10 14l-3 2.5L10 19",
    solidp: "F M4 4h12v12H4z",
    gradp: "D M4 4h12v12H4z|H M4 4h6v12H4z|F M4 4h3v12H4z",
    nonep: "D M4 4h12v12H4z|R M4 16L16 4",
    screen: "M3 4h14v10H3zM7 17h6",

    /* panels */
    pcolor: "M10 2.5c3 3.6 5 6 5 8.7a5 5 0 0 1-10 0c0-2.7 2-5.1 5-8.7z|H M10 2.5c3 3.6 5 6 5 8.7a5 5 0 0 1-5 5z",
    pguide: "M4 16.5V3.5h4.5v13zM8.5 9l4.3-4.3 3 3-7.3 7.3M8.5 16.5h8v-4.3h-3.7|F M5.6 13.6h1.3v1.3H5.6z",
    pswatch: "M3 3h6v6H3zM11 3h6v6h-6zM3 11h6v6H3z|H M11 11h6v6h-6z",
    pstroke: "D M3 4h14|M3 8.5h14|F M3 12h14v4H3z",
    popacity: "M7.5 4a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9z|H M12.5 7a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9z|D M12.5 7a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9z",
    plook: "M10 3a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z|M10 .8v1M10 11.2v1.3M4.8 6.5h-1M16.2 6.5h-1M6.3 2.8l-.7-.7M13.7 2.8l.7-.7|M4 15h12M4 18h12",
    palign: "M3 2.5v15|H M5 5h11v3.5H5zM5 11.5h7V15H5z|D M5 5h11v3.5H5zM5 11.5h7V15H5z",
    ptransform: "D M4.5 4.5h11v11h-11z|F M3 3h3v3H3zM14 3h3v3h-3zM3 14h3v3H3zM14 14h3v3h-3zM8.5 8.5h3v3h-3z",
    ppath: "M3 3h9v9H3z|H M8 8h9v9H8z|M8 8h9v9H8z",
    pchar: "F M8.7 3h2.3l5 14h-2.2l-1.3-3.9H7L5.7 17H3.7zM7.6 11.3h4.2L9.7 5z",
    ppara: "F M9 3h7v1.5h-1.5V17H13V4.5h-1.5V17H10v-6.5H9A3.7 3.7 0 0 1 9 3z",
    players: "M10 2.5l8 4.2-8 4.2-8-4.2z|M3.5 10.5L10 14l6.5-3.5M3.5 13.7L10 17.2l6.5-3.5",
    pboards: "M3 5.5h9v11H3z|M6 5.5V3h11v11h-5",
    pinfo: "M10 2.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15z|M10 9v5M10 5.8v1.4",
    phist: "M3.5 10a6.5 6.5 0 1 1 1.9 4.6M3.5 10l-1.7-2M3.5 10l2-1.8M10 6.2V10l2.7 1.7",
    pnav: "M3 3h14v14H3z|H M6 6h6v5H6z|D M6 6h6v5H6z",

    /* buttons */
    eye: "M2 10c2-3.3 4.8-5 8-5s6 1.7 8 5c-2 3.3-4.8 5-8 5s-6-1.7-8-5z|F M10 7.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z",
    lock: "M6.5 9V6.5a3.5 3.5 0 0 1 7 0V9|F M4.5 9h11v7.5h-11z",
    trash: "M4 5.5h12M8 5.5V3.5h4v2M5.5 5.5l.7 11.5h7.6l.7-11.5M8.5 8.5v5.5M11.5 8.5v5.5",
    plus: "M10 4v12M4 10h12",
    minus: "M4 10h12",
    dup: "M3 7h10v10H3zM7 7V3h10v10h-4",
    sub: "M3 3h11v11H3zM6 8.5h5M8.5 6v5|M17 7v10H7",
    clip: "M10 4a6 6 0 1 0 0 12 6 6 0 0 0 0-12z|D M3 3h14v14H3z",
    close: "M5 5l10 10M15 5L5 15",
    menu: "M4 5.5h12M4 10h12M4 14.5h12",
    down: "M5 8l5 5 5-5",
    right: "M8 5l5 5-5 5",
    left: "M12 5l-5 5 5 5",
    first: "M6 5v10M14 5l-5 5 5 5",
    last: "M14 5v10M6 5l5 5-5 5",
    up: "M10 16V4M5 9l5-5 5 5",
    downa: "M10 4v12M5 11l5 5 5-5",
    link: "M8 12l4-4M9 5.5l1.5-1.5a3.2 3.2 0 0 1 4.6 0 3.2 3.2 0 0 1 0 4.6L13.5 10M11 14.5L9.5 16a3.2 3.2 0 0 1-4.6 0 3.2 3.2 0 0 1 0-4.6L6.5 10",
    more: "F M4 8.6a1.4 1.4 0 1 0 0 2.8 1.4 1.4 0 0 0 0-2.8zM10 8.6a1.4 1.4 0 1 0 0 2.8 1.4 1.4 0 0 0 0-2.8zM16 8.6a1.4 1.4 0 1 0 0 2.8 1.4 1.4 0 0 0 0-2.8z",
    fxb: "F M8.5 3.5C7 3.5 6.3 4.5 6 6l-.3 1.5H4.2L4 8.8h1.5L4.3 15c-.2 1-.6 1.2-1.5 1l-.3 1.3c2 .4 3-.3 3.4-2.3L7.1 8.8h1.8l.2-1.3H7.3L7.6 6c.2-1 .6-1.3 1.4-1.1l.3-1.3z|M10.5 9l5 7M15.5 9l-5.5 7",
    turn: "M15.5 7A6.5 6.5 0 0 0 4 8M4 3.5V8h4.5|M4.5 13A6.5 6.5 0 0 0 16 12M16 16.5V12h-4.5",
    fit: "M3 7V3h4M13 3h4v4M17 13v4h-4M7 17H3v-4|D M6.5 6.5h7v7h-7z",
    folder: "M2.5 5h5l1.5 2h8.5v9h-15z",
    file: "M5 2.5h6.5L15.5 6.5v11h-10.5zM11.5 2.5v4h4",
    paste: "M5 4h10v13H5zM8 2.5h4v3H8z",

    /* align and distribute */
    al: "M3 2.5v15|F M5 4.5h11V8H5zM5 12h7v3.5H5z",
    ac: "D M10 2.5v15|F M4 4.5h12V8H4zM6 12h8v3.5H6z",
    ar: "M17 2.5v15|F M4 4.5h11V8H4zM8 12h7v3.5H8z",
    at: "M2.5 3h15|F M4.5 5H8v11H4.5zM12 5h3.5v7H12z",
    am: "D M2.5 10h15|F M4.5 4H8v12H4.5zM12 6h3.5v8H12z",
    ab: "M2.5 17h15|F M4.5 4H8v11H4.5zM12 8h3.5v7H12z",
    dt: "M3 3h14M3 11h14|F M7 4h6v3.5H7zM7 12h6v3.5H7z",
    dm: "D M3 5.7h14M3 14.3h14|F M6 4h8v3.5H6zM6 12.5h8V16H6z",
    db: "M3 8.5h14M3 16.5h14|F M7 4h6v3.5H7zM7 12h6v3.5H7z",
    dl: "M3 3v14M11 3v14|F M4 7h3.5v6H4zM12 7h3.5v6H12z",
    dc: "D M5.7 3v14M14.3 3v14|F M4 6h3.5v8H4zM12.5 6H16v8h-3.5z",
    dr: "M8.5 3v14M16.5 3v14|F M4 7h3.5v6H4zM12 7h3.5v6H12z",
    sv: "M3 3h14M3 17h14|F M5 8h10v4H5z",
    sh: "M3 3v14M17 3v14|F M8 5h4v10H8z",

    /* pathfinder */
    unite: "F M3 3h9v5h5v9H8v-5H3z",
    front: "F M3 3h9v5H8v4H3z|D M8 8h9v9H8z",
    inter: "D M3 3h9v9H3zM8 8h9v9H8z|F M8 8h4v4H8z",
    excl: "F M3 3h9v5H8v4H3zM12 8h5v9H8v-5h4z",
    divide: "M3 3h9v9H3zM8 8h9v9H8z|H M8 8h4v4H8z",
    trim: "H M3 3h9v5H8v4H3z|M3 3h9v5H8v4H3z|M8 8h9v9H8z",
    merge: "H M3 3h9v5H8v4H3z|F M8 8h9v9H8z",
    crop: "D M3 3h9v9H3z|H M8 8h4v4H8z|M8 8h4v4H8z|D M12 12h5v5H8v-5",
    outline: "D M3 3h9v9H3zM8 8h9v9H8z",
    back: "D M3 3h9v9H3z|F M12 8h5v9H8v-5h4z",

    /* strokes and text */
    capb: "M10 3v14|F M10 7h7v6h-7z",
    capr: "D M10 3v14|F M10 7h7v6h-7a3 3 0 0 1 0-6z",
    caps: "D M10 3v14|F M7 7h10v6H7z",
    joinm: "M16 6H6v10|D M16 11h-5v5",
    joinr: "M16 6h-6a4 4 0 0 0-4 4v6|D M16 11h-5v5",
    joinb: "M16 6h-7L6 9v7|D M16 11h-5v5",
    salc: "D M3 10h14|H M3 7h14v6H3z",
    sali: "M3 7h14|H M3 7h14v6H3z",
    salo: "M3 13h14|H M3 7h14v6H3z",
    tl: "M3 4.5h14M3 8.2h9M3 11.9h14M3 15.5h8",
    tc: "M3 4.5h14M5.5 8.2h9M3 11.9h14M6 15.5h8",
    tr: "M3 4.5h14M8 8.2h9M3 11.9h14M9 15.5h8",
    tj: "M3 4.5h14M3 8.2h14M3 11.9h14M3 15.5h9",
    flipx: "D M10 3v14|M8 5v10H2.5z|H M12 5v10h5.5z",
    flipy: "D M3 10h14|M5 8h10V2.5z|H M5 12h10v5.5z",
    convc: "M4 15l6-10 6 10|F M8.7 3.7h2.6v2.6H8.7z",
    convs: "M4 15c0-7 3-10 6-10s6 3 6 10|F M8.7 3.7h2.6v2.6H8.7z",
    cut: "M3 13c2-6 4-7 5.5-7M17 13c-2-6-4-7-5.5-7|M8.5 3.5v5M11.5 3.5v5",
    join: "M3 14c1-6 4-9 7-9s6 3 7 9|F M8.7 3.7h2.6v2.6H8.7z"
};

const SVG = "http://www.w3.org/2000/svg";
const LOOK = {
    F: { fill: "currentColor", stroke: "none" }, D: { fill: "none", stroke: "currentColor", "stroke-width": "0.8" },
    H: { fill: "currentColor", "fill-opacity": "0.4", stroke: "none" }, R: { fill: "none", stroke: "#ff4040", "stroke-width": "2" }
};

export function icon(name, size) {
    const s = document.createElementNS(SVG, "svg");
    s.setAttribute("viewBox", "0 0 20 20");
    s.setAttribute("class", "icon");
    s.setAttribute("aria-hidden", "true");
    if (size) { s.style.width = s.style.height = size + "px"; }
    (I[name] || "").split("|").forEach(function (part) {
        const p = document.createElementNS(SVG, "path"), k = /^([FDHR]) (.*)$/.exec(part), look = k ? LOOK[k[1]] : { fill: "none", stroke: "currentColor", "stroke-width": "1.3" };
        p.setAttribute("d", k ? k[2] : part);
        Object.keys(look).forEach(function (a) { p.setAttribute(a, look[a]); });
        s.appendChild(p);
    });
    return s;
}

// the same drawing as a mouse pointer; hot: the point that points
const cursors = new Map();
export function cursor(name, hx, hy, extra) {
    const key = name + hx + "," + hy + (extra || "");
    if (!cursors.has(key)) {
        const body = (I[name] || "").split("|").map(function (part) {
            const k = /^([FDHR]) (.*)$/.exec(part), d = k ? k[2] : part;
            return k && k[1] === "F" ? '<path d="' + d + '" fill="#000" stroke="#fff" stroke-width="1" paint-order="stroke"/>'
                : '<path d="' + d + '" fill="none" stroke="#fff" stroke-width="3"/><path d="' + d + '" fill="' + (name === "direct" || name === "group" ? "#fff" : "none") + '" stroke="#000" stroke-width="1.1"/>';
        }).join("");
        const more = extra ? '<path d="' + I[extra] + '" transform="translate(13 13) scale(.5)" fill="none" stroke="#fff" stroke-width="5"/><path d="' + I[extra] + '" transform="translate(13 13) scale(.5)" fill="none" stroke="#000" stroke-width="2.2"/>' : "";
        cursors.set(key, 'url("data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">' + body + more + "</svg>") + '") ' + hx + " " + hy + ", crosshair");
    }
    return cursors.get(key);
}
