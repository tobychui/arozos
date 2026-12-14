# Roofora

A calm rooftop garden city game for ArozOS. The city has grown upward into
grey blocks of flats; residents start gardens on the roofs and the player,
as the quiet planner, decides who tends what. Farm, gather, build, learn new
ideas and watch the skyline turn from concrete grey to green.

It is a peaceful colony sim: no raids, no deaths, no timers and no
"decide now" prompts. The garden keeps growing while the game is closed and
the time is caught up on the next visit.

Everything is drawn in code on a 2D canvas (isometric, flat pastel colours,
no outlines) and every sound is synthesized with Web Audio, so the folder
ships no image or audio assets apart from the module icon. It is an original
game: keep its names, art and text original, and do not name or imitate a
specific commercial game anywhere in the code or comments.

## Files

| File | What it holds |
|---|---|
| `init.agi` | Registers the module (group `Games`). |
| `backend/save.agi` | Load, save and reset of `user:/.appdata/Roofora/city.json`. |
| `index.html`, `css/roofora.css` | Page shell and every style. Phones get a bottom nav and bottom sheet, wide screens (`body.wide`, 860 px and up) a floating nav and a side panel. |
| `js/main.js` | Boot, the game loop, offline catch-up, saving, input to actions. The UI calls methods here and never changes the state itself. |
| `js/ui.js` | All DOM: top bar, ticker, nav, sheets (Build, People, Work, Garden, Ideas, Journal, Friends), the selection card, build and visit bars, modals and toasts. |
| `js/data.js` | Every static table: time scale, items, clutter, floors, crops, goods, roof tiers, tech tree, traits, jobs, policies, names, friend cities. Balance changes go here. |
| `js/city.js` | City generation, placing and removing, joining buildings, unlocks, costs and the derived tables in `state.d`. |
| `js/sim.js` | `step(state, minutes)`: weather and events, water, crops, wear, residents, midnight journal; `catchUpSteps` and `summarize` for the away summary. |
| `js/residents.js` | Residents: traits, needs, mood, the work finders (`FIND`) and the task table (`TASKS`), paths, leisure. |
| `js/social.js` | Friendships, rivalries and romances, the note log and the journal entry. |
| `js/events.js` | Daily weather and the one or two events a day. |
| `js/friends.js` | Friend cities: gifts, return gifts, trades, generated cities to visit. |
| `js/render.js`, `js/iso.js`, `js/models.js` | The canvas renderer, the isometric projection and painter, and the models of every item, crop, person and animal. |
| `js/input.js` | Pointer, touch, wheel and keyboard: pan, pinch zoom, rotate, tap. |
| `js/audio.js`, `js/icons.js`, `js/storage.js`, `js/rng.js` | Generated music and sound, the SVG icon set, saving, seeded random numbers. |

## How time works

- One game minute is 500 ms of real time at 1x (a game day is 12 real
  minutes). The speed buttons give 1x, 2x and 4x; Space pauses.
- The simulation is one function, `step(state, dt)`, used with half-minute
  steps while playing and two-minute steps while catching up. Every task
  consumes time in a loop, so both step sizes give the same results.
- When the page opens, or comes back from being hidden for more than five
  seconds, the elapsed real time is replayed at 1x, capped at three game days
  (`TIME.CATCHUP_CAP`). Longer than two game hours shows the "while you were
  away" summary; a small daily gift (skippable) is offered once per real day.
- All randomness that changes the state goes through `nextRand(state)` so a
  city replays the same way; `Math.random` is only used for visual effects.

## Mechanics at a glance

- **Jobs**: repair, water, harvest, plant, build, cook, gather, study. Each
  resident has a priority per job (off, on, top) set in the Work sheet.
  Residents also eat, sleep, chat, sit, admire the garden, pet the cat.
- **Policies** (Work sheet) decide how mild the setbacks are: water reserve,
  upkeep, pest care, plus work hours, watering, meals, spare fruit, evenings.
- **Mood** comes from traits, thoughts, needs, the beauty around them, home
  roof greenness, friends and weather; mood scales work speed and quality.
- **Events**: one or two a day, mostly good (rain, new neighbour, seed gift,
  festival, visitor, market day, cat). Setbacks (aphids, heatwave, leaky pipe,
  wind, chilly snap) never destroy anything; policies and shade soften them.
- **Greenness** is twice the sum of every owned roof tile's green value
  (floors, items, crops by growth). It opens the tech tiers (30, 120, 300)
  and each building's roof tier (bare concrete, planters, gardens, orchards,
  sky park) follows its green value per tile.
- **Joining buildings**: neighbouring buildings join for supplies once the
  garden shows one greenness per roof tile already owned (hatches not
  counted, minimum 10), so greening what you have always opens the next one. One-tile roofs never join. New
  residents move in when there is room (one per floor, 18 at most).
- **Friends** (NPC cities): visit, leave one gift a day, trade daily offers
  (more on market day). Friendship levels send decor, a floor and a crop.

## Saving

`storage.js` always writes a copy to `localStorage` (key `roofora.city.v1`,
suffixed with the ArozOS username in server mode) and, inside ArozOS, queues
a save through `backend/save.agi`. On load the newer of the two wins when
both are the same city. The backend writes `city.tmp.json`, moves the current
save to `city.prev.json` and renames the temporary file into place; a load
falls back to `city.prev.json`. "Start over" moves the old city to
`city.reset.json`, which is never loaded again.

Transient keys start with `_` and the derived tables live in `state.d`; both
are dropped by the save replacer in `main.js` (`serialize`).

## Testing

- **In the browser without ArozOS**: serve `src/web` statically (the
  `webroot-static` launch configuration on port 8123) and open
  `/Roofora/index.html`. The save request fails with 501 and the game falls
  back to `localStorage`, which is expected there. `window.roofora` is the
  game object for poking at the state from the console.
- **The simulation in Node**: copy `js/*.js` into a folder with a
  `package.json` of `{"type":"module"}` and import `city.js` and `sim.js`;
  `newCity(seed)`, `prepare(state)` and a loop of `step(state, 2)` run
  without a DOM. A few game weeks take well under a second, which is the
  quickest way to check balance after editing `data.js`.
