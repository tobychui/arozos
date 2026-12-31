/*
    state.js

    All module-level state for the File Manager.

    Part of the ArozOS File Manager. Loaded as a plain script from
    file_explorer.html - see the <script> block at the end of that file.
*/

let directorySidebarWidth = 250; //Width of the sidebar

//Which special view the sidebar context menu was opened on, if any
let contextMenuSpecialView = "";

/*
    Trash bin layout thresholds, measured on the file area rather than on the
    window: both panes beside it are draggable, so the viewport says little
    about how much room the table actually has.
*/
const FM_TRASH_ORIGIN_MIN_WIDTH = 900;  //Below this the original path column goes
const FM_TRASH_CARD_MAX_WIDTH = 560;    //Below this the table becomes cards

/*
    Pane splitter limits (see js/explorer/splitter.js)

    The quick access sidebar opens at its widest and is only ever dragged
    narrower, so its default and its maximum are the same number. Its floor is
    expressed as a fraction of that maximum rather than as its own pixel value,
    so changing the maximum keeps the two in proportion.

    The properties pane is free to go either way between its own two bounds.
    FM_MAIN_MIN_WIDTH is what stops either drag from squeezing the file list
    itself down to nothing on a narrow window.
*/
const FM_SIDEBAR_MAX_WIDTH = 250;   //also the default width
const FM_SIDEBAR_MIN_RATIO = 1 / 3; //narrowest the sidebar may be dragged
const FM_PROPS_DEFAULT_WIDTH = 300;
const FM_PROPS_MIN_WIDTH = 220;
const FM_PROPS_MAX_WIDTH = 620;
const FM_MAIN_MIN_WIDTH = 320;      //the file list never shrinks past this
let sideBarShown = true; //Indicate if sidebar is shown
let currentTheme = "whiteTheme"; //Default theme
let viewMode = "list"; //Viewmode, support {list, grid, detail}
/*
    How the view mode is picked when the File Manager opens (System Settings >
    File Manager, stored as file_explorer/startView):
        last    - the view used last (file_explorer/listmode), the default
        grid / list / details - always that view
        folder  - every folder in the view last used in it (fs-viewpref)
*/
const FM_VIEW_MODES = ["grid", "list", "details"];
const FM_START_VIEW_MODES = ["last", "grid", "list", "details", "folder"];
let startViewMode = "last";
let lastUsedViewMode = "list";       //Last view picked anywhere; what a folder without its own falls back to
let viewModeFolder = null;           //Folder whose own view mode is on screen, in "folder" start mode
let sortMode = "default"; //Sortmode, support {default, reverse, smallToLarge, largeToSmall, mostRecent, leastRecent}
let currentPath = "user:/"
let showOprBar = true;               //Classic file operation toolbar, persisted server side
let showHiddenFiles = false;         //Dotfiles and .metadata folders, persisted server side
let gridZoom = 170;                  //Grid tile width in px (100-170), driven by the status bar slider
let viewHistory = [];
let forwardHistory = [];             //Paths popped by Back, replayed by Forward. Cleared on any other navigation. //View history
let currentFilelist = []; //The current file list in the currentPath
let currentPathHash = "";   //The folder content hash
let enableAutoRefresh = true; //Enable directory updates on file change
let filesIconTheme = "default";

let terminalModule = null;           //Launch info of the Terminal WebApp, null when this user cannot open it

//File operations
let clipboard = []; //System clipboard
let cutMode = false; //If set to true, this is cut mode. Else copy mode
let useLocalstorage = lscheck();
let overwriteMode = "keep"; //Overwrite mode, support {skip, overwrite, keep}
let thumbLoader = null;              //Handle from FileThumb.loadThumbnails, cancelled on navigation
let pathInputMode = false;
let renameMode = false;

//Searching related
let searchCaseSensitive = false;
let viewModeBeforeSearch = "list";
let searchMode = false;
let hotSearchBuffer = "";
let hotSearchTimer = null;
let hotSearchOffsetIndex = 0;
let propertiesView = false; //Enable viewing properties on the right sidebar

//Keypress listeners
let stickyMultiSelect = false;      //Mobile multi-select stays on until the user turns it off
let ctrlHold = false;
let shiftHold = false;
let lastClickedElement = undefined;

/*
    Mobile double tap tracking.

    Touch browsers do not fire a reliable dblclick on these rows, so the gesture
    is timed here instead. Kept per file id so two quick taps on different items
    are never mistaken for a double tap on one.
*/
let lastTapFileID = null;
let lastTapTime = 0;
const MOBILE_DOUBLE_TAP_MS = 350;

//Upload related
let uploadingFileCount = 0;
let maxConcurrentUpload = 2; //Maxmium number of oncurrent upload
const UPLOAD_AUTO_RETRY_LIMIT = 1; //Silent retries of a large-file upload after a dropped connection
const UPLOAD_AUTO_RETRY_DELAY_MS = 2000; //Pause before that retry, so a flaky network can recover
let uploadPendingList = []; //Upload pending queue for mass upoad
let uploadRetryMap = new Map(); //taskUUID -> {file, targetDir} for WebSocket upload retry
let lowMemoryMode = true;   //Upload with low memory mode channel
let largeFileCutoffSize = 8192 * 1024 * 1024; //Any file larger than this size is consider "large file", default to 8GB
let uploadFileChunkSize = 1024 * 1024 * 1; //1MB, 4MB not working quite well on slow network
let uploadWindowSize = 8 * 1024 * 1024; //Bytes of chunks kept in flight per upload connection (see script/chunkupload.js)
let postUploadModeCutoff = 25 * 1048576; //25MB, files smaller than this will upload using POST Mode
const CHUNK_TIMEOUT_MS = 30000; //30s without any server "next" ack (once everything queued has been sent) before resending the oldest chunk

/*
    Heartbeat interval while an upload is paused. Comfortably under the 60s idle
    timeout most reverse proxies default to, so a pause left running overnight
    does not quietly lose its connection.

    The matching server side limits are uploadPauseTimeout and
    uploadPauseCloseCode in src/file_system.go - a pause left longer than the
    server's timeout is cancelled there and closed with that code.
*/
const UPLOAD_PAUSE_PING_MS = 20000;
const UPLOAD_PAUSE_TIMEOUT_CLOSE_CODE = 4001;
const MAX_CHUNK_RETRIES = 3;    //Maximum retries without any progress before failing the upload

/*
    Transfer panel state (see js/explorer/uploadui.js)

    uploadTaskInfo holds everything the panel needs to draw a row that the DOM
    cannot cheaply answer for us - byte counts, the running speed estimate the
    "time left" label is derived from, and the task state. Keyed by task UUID.

    uploadTransferMap holds the live transfer handles so the per-row button and
    "Cancel all" can actually stop a transfer: {abort, pause, resume, pausable}.
    Only tasks currently in flight have an entry.
*/
let uploadTaskInfo = new Map();
let uploadTransferMap = new Map();
/*
    uploadTaskRows holds the row element of every task that has one. A folder
    with thousands of files would make the browser crawl with a row for each, so
    only the first unfinished tasks up to uploadRowLimit are drawn. The rest is
    one "more items" line, which draws UPLOAD_ROWS_PER_EXPAND more when clicked.
*/
let uploadTaskRows = new Map();
const UPLOAD_ROW_LIMIT = 100;
const UPLOAD_ROWS_PER_EXPAND = 1000;
let uploadRowLimit = UPLOAD_ROW_LIMIT;
//Completed tasks past MAX_FINISHED_UPLOAD_ROWS: gone from the list, not from the totals
let uploadTrimmed = {count: 0, bytes: 0, unknownSize: false};
//Every change asks for a refresh of the panel, and one refresh answers all of them
const UPLOAD_REFRESH_MS = 80;
let uploadRefreshTimer = null;
let uploadRefreshList = false; //The list changed, not only the progress
let uploadBatch = 0; //Counts "Cancel all", which also stops folders still being read
//Panel collapsed to the #fmUploadListBtn in the status bar; a new task expands it
let uploadPanelCollapsed = false;
//Panel minimized to the compact card (ring + total only) in the same corner
let uploadPanelCompact = false;
const MAX_FINISHED_UPLOAD_ROWS = 60; //Trim completed rows past this to keep mass uploads responsive
//Clear the panel once every task has finished (file_explorer/uploadAutoClose)
let uploadAutoClose = false;
let uploadAutoCloseTimer = null;
const UPLOAD_AUTOCLOSE_DELAY_MS = 2000; //Long enough to see the last task turn green

/*
    The task list follows the transfer that is currently in flight, so a long
    queue does not leave the user staring at finished rows. Scrolling by hand
    wins for a while - yanking the list back under someone who is reading it is
    worse than letting the active row drift off screen.
*/
let uploadListUserScrolledAt = 0;
/*
    The scroll offset this code last set itself, so the scroll handler can tell
    its own scrolling from the user's. Deliberately a position rather than a
    "the next event is mine" flag: scrollTop can be assigned without producing
    any movement (it is already clamped at the end of the list), which fires no
    event and would leave such a flag stuck - swallowing the user's next scroll.
*/
let uploadListAutoScrollTop = -1;
const UPLOAD_FOLLOW_PAUSE_MS = 5000; //How long a manual scroll suspends following

//Pending auto-dismiss for the toast, so a new message replaces the old timer
let msgboxTimer = null;

//Deferred second layout pass after a resize / rotation (see applyResponsiveLayout)
let responsiveLayoutTimer = null;

//Module-registered extension icons (ext without dot → web-root-relative path)
var extIconRegistry = {};

//System Information

//Browser detection
let isMobile = window.mobilecheck();
let isChromium = window.chrome;
let isChrome = /Chrome/.test(navigator.userAgent) && /Google Inc/.test(navigator.vendor);
let isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);
let isFirefox = navigator.userAgent.toLowerCase().indexOf('firefox') > -1;
//iPadOS with a keyboard also reports itself as a Mac and uses Cmd the same way
let isMacOS = /Mac/i.test(navigator.platform || navigator.userAgent);

/*
    The "primary" modifier is Ctrl everywhere except macOS, where it is Cmd.
    Ctrl + click on a Mac is a right click, so Ctrl must not select there.

    isPrimaryModifierKey answers "is this keydown / keyup the modifier itself"
    (event.key first; the codes cover Cmd's per-browser keyCodes: 91 / 93 in
    Chrome and Safari, 224 in Firefox). hasPrimaryModifier reads the modifier
    state carried by any key or mouse event, which stays correct even when the
    keydown landed in another frame or the keyup was lost to Cmd + Tab.
*/
function isPrimaryModifierKey(event){
    if (isMacOS){
        return event.key == "Meta" || event.which == 91 || event.which == 93 || event.which == 224;
    }
    //The Windows key has always doubled as Ctrl here
    return event.key == "Control" || event.which == 17 || event.which == 91;
}

function hasPrimaryModifier(event){
    if (event == undefined){
        return false;
    }
    return isMacOS ? !!event.metaKey : !!event.ctrlKey;
}

//Bind onclicke events for fileObjects
var lastClickedFileID = 0;
