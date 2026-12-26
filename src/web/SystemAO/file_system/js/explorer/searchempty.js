/*
    searchempty.js

    What a search without results shows: a line of text at the top and, in the
    bottom right corner, a small pixel art cat asleep under a tree that
    sways in the wind.

    Part of the ArozOS File Manager. Loaded as a plain script from
    file_explorer.html - see the <script> block at the end of that file.

    The scene is one inline SVG where one unit is one pixel of the drawing. All
    movement is CSS (the .fmCat* rules in file_explorer.css), so it needs no
    timer, ends when the listing replaces it and stands still for users who ask
    for reduced motion. It is inline rather than an image file because its
    colours follow the theme class of the page.
*/

/*
    The drawing, one character per pixel. A dot is empty, every other letter is
    the .fmCat-<letter> colour in file_explorer.css.
*/
const FM_CAT_TREE = [
    "..........lllllll.........",
    "........lllllaaaaaa.......",
    ".......lllaaaaaaaaaa......",
    ".......llaaaaaaaaaaa......",
    "....lllllaaaaaaaaaaaaaa...",
    "...lllaaaaaaaaaaaaaaaaaa..",
    "..lllaaaaaaaaaaaaaaaaaaaa.",
    "..llaaaaaaaaaaaaaaaaaaaaa.",
    "..laaaaaaaaaaaaaaaaaaaaaa.",
    "..aaaaaaaaaaaaaaaaaaaaaaa.",
    "...aaaaaaaaaaaaaaaaaaaaa..",
    "....aaaaaaa.aaaaaaaaaaa...",
    "......aaa...ttt.taaaaa....",
    "............ttttt.........",
    "............tttt..........",
    "............ttt...........",
    "............ttt...........",
    "............ttt...........",
    "............ttt...........",
    "............ttt...........",
    "............ttt...........",
    "............ttt...........",
    "............ttt...........",
    "............ttt...........",
    "...........ttttt.........."
];
const FM_CAT_HEAD = [
    ".g.......g.",
    "ggg.....ggg",
    "ggggggggggg",
    "ggggggggggg",
    "gdggdgdggdg",
    "ggddgggddgg",
    "gggggdggggg",
    ".ggggggggg."
];
const FM_CAT_BODY = [
    "...bbbbbbb...",
    "..bbbbbbbbb..",
    "bbbbbbbbbbbb.",
    "bbbbbbbbbbbbb",
    "bbbbbbbbbbbbb",
    "bbbbbbbbbbbbb",
    "bggggggggggbb",
    ".gggggggggggb"
];
const FM_CAT_Z = [
    "zzzz",
    "..z.",
    ".z..",
    "zzzz"
];

/*
    One row of a sprite as SVG: neighbouring pixels of one colour become a bar.

    Edges that only touch let the background shine through as a thin line when
    a pixel of the drawing is not a whole number of screen pixels. So a bar also
    reaches half a pixel under whatever is painted after it: the next colour to
    its right, the row below, and the ground for a sprite that stands on it.
*/
function fmCatPixelRow(rows, index, x, y, standing){
    let row = rows[index];
    let below = index + 1 < rows.length ? rows[index + 1] : (standing ? "s".repeat(row.length) : "");
    let bar = (color, from, width, height) =>
        `<rect class="fmCat-${color}" x="${x + from}" y="${y + index}" width="${width}" height="${height}"/>`;

    let html = "";
    for (let run of row.matchAll(/([a-z])\1*/g)){
        let end = run.index + run[0].length;
        html += bar(run[1], run.index, run[0].length + (/[a-z]/.test(row.charAt(end)) ? 0.5 : 0), 1);
        for (let covered of below.slice(run.index, end).matchAll(/[a-z]+/g)){
            html += bar(run[1], run.index + covered.index, covered[0].length, 1.5);
        }
    }
    return html;
}

function fmCatSprite(rows, x, y, standing){
    return rows.map((row, i) => fmCatPixelRow(rows, i, x, y, standing)).join("");
}

/*
    Every row of the tree slides sideways on its own: further the higher it is,
    and a moment after the row below, which bends the tree instead of tilting it.
*/
function fmCatTree(x, y){
    return FM_CAT_TREE.map((row, i) => {
        let height = 1 - i / (FM_CAT_TREE.length - 1);
        let reach = (1.3 * Math.pow(height, 1.4)).toFixed(3);
        let delay = (-1.1 * (1 - height)).toFixed(2);
        return `<g class="fmCatSway" style="--fmcat-reach:${reach}px;animation-delay:${delay}s">${fmCatPixelRow(FM_CAT_TREE, i, x, y, true)}</g>`;
    }).join("");
}

function fmCatSceneSVG(){
    return `<svg class="fmCatScene" viewBox="0 0 42 27" preserveAspectRatio="xMaxYMax meet" aria-hidden="true" focusable="false">
        ${fmCatTree(13, 1)}
        <g class="fmCatBreath">${fmCatSprite(FM_CAT_BODY, 14, 18, true)}</g>
        ${fmCatSprite(FM_CAT_HEAD, 5, 18, true)}
        <rect class="fmCat-s" x="2" y="26" width="40" height="1"/>
        <g class="fmCatSleep">${fmCatSprite(FM_CAT_Z, 4, 11, false)}</g>
    </svg>`;
}

//Fill the file area with the message and the scene behind it
function renderSearchEmpty(keyword){
    let title = applocale.getString("message/noMatchResults", "No Matching Results");
    let details = applocale.getString("message/noMatchResultsDesc", "The host return no matching results for your keyword") +
        ' "' + keyword + '"\n' +
        applocale.getString("message/noMatchResultsInst", "Check your spelling and your wildcard characters.");

    $("#folderList").html(`<div class="fmSearchEmpty">
        ${fmCatSceneSVG()}
        <div class="fmSearchEmptyTitle" title="${escapeHTML(details)}">${escapeHTML(title)}</div>
    </div>`);
    $("#folderList").show();
    //The details view would leave its column titles standing over the scene
    $("#fmListHeader").hide();
}
