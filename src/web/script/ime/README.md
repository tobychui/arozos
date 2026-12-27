# Input methods

Typing Chinese, Japanese and more in every text field of the web desktop and
Drive, without installing anything on the computer. Everything runs in the
browser; the server only stores what each user picked.

- **What the user sees:** System Settings > Desktop & Themes > Input Methods
  turns input methods on and sets the hotkey (Ctrl+Space at first). English is
  always there. Once one more is on, the desktop tray and Drive's top bar show
  the label of the one in use, which opens the switcher. The hotkey goes to
  the next one.
- **An input method is a WebApp** of the group `IME` with an `ime.json` in its
  folder: [`ZhuyinIME`](../../ZhuyinIME/) (Taiwan),
  [`JyutpingIME`](../../JyutpingIME/) (Hong Kong),
  [`CangjieIME`](../../CangjieIME/) (Cangjie and Quick, two web apps of one
  folder), [`JapaneseIME`](../../JapaneseIME/) (romaji or kana typing) and
  [`KoreanIME`](../../KoreanIME/) (two set layout, Hanja and symbols). Its page
  explains the keys and has a field to try them. *Try out* on the settings page
  opens it, and nothing else does: `HideInLauncher` keeps it out of the launchers of the
  desktop and the mobile home. The On-Screen Keyboard is in the group too, but
  has no `ime.json` and stays in the desktop's launcher.
- **While only English is on, nothing listens** to the keyboard and no
  dictionary is loaded. An input method is loaded when first switched to.

## Files

| File | What it does |
|---|---|
| `core.js` | what has nothing to do with the page, so it also runs in node: keys, candidate list, learned words, hotkeys |
| `host.js` | `ArozIME.Host`: hooks the page and the frames in it, finds the text field, inserts text, draws the popup, loads input methods |
| `ime.css` | the popup, light and dark; `host.js` links it. Every rule starts with `#arozIme`, to win over the style sheet of the page |
| `guide.js`, `guide.css` | the page of an input method |
| `tests/harness.js` | helpers for the tests of the input methods |

Who uses it: [`script/desktop/ime.js`](../desktop/ime.js) (tray),
[`Drive/js/ime.js`](../../Drive/js/ime.js) (top bar) and
[`settings/ime.html`](../../SystemAO/desktop/settings/ime.html). On the server
[`src/ime.go`](../../../ime.go) and [`src/mod/ime/`](../../../mod/ime/) read
the manifests and keep the choices, at `/system/ime/config` and
`/system/ime/learned`.

## The host

```js
var host = new ArozIME.Host({
    theme: function () { return "dark"; },        // or "light"
    text: function (key) { return ""; },          // "" keeps the English
    onchange: function (host) { },                // label, state or list changed
    onpress: function () { }                      // a press inside an app's frame
});
host.reload();                                    // reads the user's choices
```

Texts: `english`, `englishLabel`, `loading`, `failed`, `suggest`, `previous`,
`next`, `more`. Then `host.methods()`, `host.select(id)` (`""` is English),
`host.next()`, `host.label()` and `host.active()` are all a switcher needs. A
switcher must not take the focus out of the text field: prevent the default of
its `mousedown` and `pointerdown`.

The settings page calls `ArozIME.settingsChanged()` after saving; every open
page hears of it through `localStorage` and reads the choices again.

Elements can opt out:

| Attribute | Effect |
|---|---|
| `data-ime="off"` | no input method in this element, for games and shortcut fields |
| `data-ime="own"` | the page has a host of its own; hosts of other pages stay out |
| `data-ime="record"` | keys go to the element untouched, the hotkey too |

Password, number, e-mail and similar fields never get an input method. Apps
do not have to do anything, but note:

- Only frames of the same origin can be reached. Container Apps on their own
  hostname cannot.
- Text goes in through `execCommand("insertText")` where possible, so undo and
  the `input` event of the app work as with real typing.
- An editor that opens a field on the first key, as the cells of Sheets do, has
  that key taken back and typed again through the input method (`expect` and
  `adopt`).
- An input method of the operating system comes first: its keys
  (`isComposing`, key code 229) are left alone.

## Adding an input method

1. Make a folder `src/web/<Name>IME/` with an `init.agi` that registers a
   module of the group `IME` with `OpenToAll: true` and
   `HideInLauncher: true`, and an `ime.json`:

   ```json
   {
       "id": "zhuyin",
       "name": "Zhuyin IME", "nativeName": "注音輸入法",
       "language": "zh-TW", "languageName": "繁體中文（台灣）",
       "label": "ㄅ", "altLabel": "英",
       "scripts": ["js/engine.js", "js/ime.js"],
       "options": [
           {"id": "fullWidth", "type": "bool", "default": true, "label": {"en-us": "Full width punctuation"}}
       ]
   }
   ```

   `label` is what the switcher shows, `altLabel` the same while the input
   method lets English through. A folder that registers several input methods
   has a list of them in its `ime.json`; the `name` of each must be the one of
   its module. Options (`bool` or `select` with `choices`)
   appear on the settings page by themselves. A manifest the server does not
   accept is skipped, with the reason in the system log.
2. The last script calls `ArozIME.register(id, module)`:

   ```js
   module.load(folder)                              // -> Promise of the engine, called once
   module.createSession(engine, options, learned)   // -> session
   ```

   `folder.fetchBytes(file)` and `folder.fetchText(file)` read a `.gz` file of
   the app unpacked, and `folder.slice(generator)` runs a long job in pieces.
   A dictionary that few people need can be loaded later, as the Hanja of
   Korean are: `folder.refresh()` then draws the popup again.
   `learned` is an `ArozIME.Learned`; the host loads and saves it.
3. The session knows nothing about the page:

   | Member | What it does |
   |---|---|
   | `key(k)` | takes a key of `ArozIME.normalizeKey` and returns `{eat, commit, replay, mode}`: keep the key from the page, text to insert, let the page have the key after the text, the label changed |
   | `view()` | what the popup shows, or null: `preedit` (`{text, kind}` parts, kind `text`, `raw` or `active`), `caret`, `inline` (drawn over the field instead of in the popup), `numbered`, `suggestions` and what `list.view()` returns |
   | `pick(i)` | the user clicked a candidate; returns text to insert, or an action like `key` does |
   | `flush()` | ends the composition and returns its text, as when the focus moves |
   | `reset()` | drops everything, also what it knew of the text before |
   | `composing()` | whether there is something not inserted yet |
   | `setOptions(o)` | the user changed the options |
   | `toggleDirect()`, `direct` | English inside the input method (a tap on Shift) |
   | `list` | an `ArozIME.CandidateList` |
   | `taps` | optional, `{AltRight: true}`: pressing one of these keys alone calls `key` with the kind `tap`. Mode changes work without a text field too |

   To change text that is in the field already, `k.before()` tells up to 40
   characters in front of the caret, and an action with `replace` puts its
   `commit` in the place of that text, if it is still there. Insert what
   is being typed when the list opens, not together with the replacement, or
   undo loses it. Editors that keep their text elsewhere (Code Studio, the
   Terminal) cannot be read: `k.before()` is null there.

4. Add `tests/ime.test.js` with the harness (`field(session)` stands in for a
   text field), a `locale/ime.json`, an `index.html` for the guide (copy one),
   and the source of the dictionary to its `dict/NOTICE.txt`, [`scripts/imedict/`](../../../../scripts/imedict/)
   and [`scripts/licensegen/`](../../../../scripts/licensegen/).

## Testing

```
cd src
node "web/JyutpingIME/tests/ime.test.js"
node "web/ZhuyinIME/tests/ime.test.js"
node "web/JapaneseIME/tests/ime.test.js"
node "web/CangjieIME/tests/ime.test.js"
node "web/KoreanIME/tests/ime.test.js"
go test ./mod/ime
```

The Jyutping tests compare the engine with results of the Go port it was made
from (`tests/reference.json`). `host.js` has no automatic tests. After changing
it, type in the desktop's launcher search, Docs, Sheets, Code Studio, Notes and
System Settings, in Drive's search and in an app opened in Drive, and use the
On-Screen Keyboard. With Korean, also turn a word into Hanja (F9) in a plain
field and in Docs, and undo it.
