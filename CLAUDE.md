# Hotrack - Project Notes for Claude

A client-side rack / data-center build simulator for university students.
Teaches **opportunity cost** through limited cost / space / power / cooling
/ bandwidth budgets. Sibling app to `w:\tools\hostbound` and
`w:\tools\subatlas`; inherits the ECT branding rules from
[w:\tools\CLAUDE.md](w:/tools/CLAUDE.md).

See [TODO.md](TODO.md) for the ranked feature backlog (Remaining / Deferred
/ Done). See [README.md](README.md) for end-user blurb. This file captures
**non-obvious things a future Claude needs to know** before touching the code.

## Deployment constraints (these are load-bearing)

- **HTTP-only.** The single deployment is
  <https://www.its.ohio.edu/tools/hotrack>. `file://` (double-click
  `index.html`) is **no longer a supported target** (user decision,
  2026-05-28), so `fetch()` is always available - the app fetches
  `files/catalog.csv` + `files/scenarios.csv` at boot (see the Catalog
  section). Just copy/ship the whole static directory to the docroot.
- **Keep the IIFE-on-`window.Hotrack` pattern and no build step** - these
  are NOT forced by anything anymore (modules/bundlers are possible over
  HTTP), but they match hostbound/subatlas and keep "the source files ARE
  the deployed app." Don't introduce ES modules or a bundler without a
  reason; it's churn for no user-visible gain. The source files ship as-is.
- **No image data in HTML/JS.** User explicitly asked. All image assets
  live in `images/`. Procedural SVG generated in JS is OK (the door
  symbol does this) because it scales with cell size and isn't an asset.
- **Device faces are now HYBRID, not procedural-only** (user decision,
  2026-05-29, reversing "faces stay procedural / no Visio bitmaps ship").
  Catalog ids allow-listed in `src/faces.js` (`FRONT_ART`) render real vendor
  front art `images/faces/<id>-front.png` in the 2D rack view; every other
  device keeps its procedural SVG face. The PNGs are distilled from the
  (committed) vendor Visio stencils by the maintainer-side tool
  `tools/extract-faces/` (LibreOffice rasterizes the EMF/`.vssx` shapes) - they
  are referenced via `<img src>`, so the "no image *data* in JS" rule still
  holds. See [images/faces/ATTRIBUTION.md](images/faces/ATTRIBUTION.md) and
  [tools/extract-faces/README.md](tools/extract-faces/README.md). The 3D view
  lays the same art on each allow-listed device's front (3D12,
  `pushArtQuad`, through a texture path in threed.js's shaders); every
  other device keeps its procedural face there too.

## Module layout

Load order at end of `<body>` (each module IIFE attaches its slice to
`window.Hotrack`):

```text
lz-string.min.js                    # vendored from w:\ene
src/data.js        Hotrack.data     # catalog + CSV loader + getEntry/mergeCatalog
src/faces.js       Hotrack.faces    # FRONT_ART allow-list: ids that ship real art
src/engine.js      Hotrack.engine   # pure: summarize, validate, heat field
src/room.js        Hotrack.room     # state model + mutators
src/encoding.js    Hotrack.encoding # LZ share-code (encode/decode/rehydrate)
src/scenarios.js   Hotrack.scenarios# built-in library, lockedConstraints
src/airflow.js     Hotrack.airflow  # E24: air model + particles (Airflow layer)
src/ui.js          Hotrack.ui       # panes (room, Detail, bottom), drag/drop, zoom, resize
src/threed.js      Hotrack.threed   # the 3D view (WebGL), opened from the room
src/iz-about.js    IzAbout          # the standard ECT About box: a byte-for-byte
                                    # copy of the canonical file in Nightshift
                                    # (OHIO-ECT/nightshift); never edit it here
src/menu.js        Hotrack.menu     # hamburger, theme cycle, modals, About content
src/app.js                          # boot: fetch CSVs, then mount (or boot error)
```

Dependency direction is strict: data → engine → room → encoding/scenarios
→ airflow → ui/threed/menu → app. Never let a lower module reach up.

## Catalog - single source of truth (`files/catalog.csv`)

**`files/catalog.csv` is the ONLY catalog source.** There is no embedded
JS mirror anymore (the old `BUILTIN_CATALOG` array and the
`src/catalog-extended.js` file are gone). Edit the CSV in
Excel/Google Sheets and that's it - nothing to hand-sync.

- Columns: `tier,id,name,layers,category,u,cost_usd,watts,bw_up_bps,
  bw_down_bps,abilities,vm_capacity,gpu_count,storage_tb,plug_style,
  runtime_min_at_load,vendor,model,cfm,supply_temp_f`. The `abilities`
  and `layers` columns use `|` as the separator (no quoting needed).
  `layers` lists which palette layers the device appears on (`rack`,
  `overhead`, `floor`, `connections`); empty/absent defaults to `rack`.
  `cfm` + `supply_temp_f` are the cooling-diffuser specs (category
  `cooling`, on the `floor`/`overhead` layers; a `cooling` row on the
  `rack` layer is an in-row cooler, E22); ISPs (category `isp`,
  `rack` and `connections` layers) and remote sites (category `site`,
  `connections` layer, N9) carry their rate in `bw_up_bps`/`bw_down_bps`.
  A remote site's media is its `fiber` or `copper` ability. Firewalls
  (category `firewall`, SC13) are rack gear: a port-row face like a
  switch, a C14 PSU at the back, and counted as critical load. `parseCsv` is header-keyed, so column ORDER
  is not load-bearing - `rowToEntry` reads by header name, not index.
- Two tiers: `default` (~20 generic teaching entries + cooling/uplink)
  and `extended` (~45 vendor-specific entries: Dell, HPE, Cisco, Arista,
  Juniper, NetApp, Pure, NVIDIA, APC, Eaton, Raritan, Supermicro, Lenovo,
  QNAP, Tripp Lite, Vertiv, Ubiquiti, Netgate, Chatsworth, Cablofil,
  Panduit). The Ubiquiti rows are the
  switches ECT's UniFi controller reports (SC13). Raceway rows (category
  `raceway`, layer `overhead`, N10) are priced by the foot: `cost_usd` is
  dollars a foot, `width_in` the tray width, and `abilities` holds
  `ladder`, `basket` or `fiber` for the look. Rows with no rack-unit job of their own
  (blanking panels, shelves, battery packs) are category `other`: they take
  space and cost but draw nothing. `cfm` belongs to cooling rows only, and
  `model` holds a real model name or nothing (F34). The default tier fills
  `BUILTIN_CATALOG`, extended fills `EXTENDED_CATALOG` (both start empty in
  `data.js`).

**Boot flow** (`app.js`): `data.loadCsvCatalog()` fetches the CSV, parses
it, and fills `BUILTIN_CATALOG` + `EXTENDED_CATALOG` in place **before**
`ui.mount()`. The catalog is **required** - if the fetch fails, app.js
renders a `.hr-boot-error` instead of mounting (there is no fallback, and
a blank palette is never useful). `scenarios.csv` loads the same way but
is **optional** (an empty library is fine; the flyout re-renders via
`onScenarioLoad`).

`Hotrack.data.getEntry(id, customCatalog)` falls through to the
extended catalog even when the menu's "Extended Catalog" toggle is OFF,
so a faculty member loading a student's code that references a Dell
R650 still resolves the device. The toggle only gates palette display.
It is ON by default (user 2026-12-05: "Extended should be on by
default"): only a saved `hotrack.catalogExt` of '0' starts it off, so
clearing the key (Clear All Local Data) turns it back on.

## Invariants (do not break)

1. **Share-code discipline** (mirrors ENE).
   - `encoding.stripState` drops factory defaults AND transient UI state.
     Defaults live in `room.DEFAULTS`; UI state (selection, drag, viewport,
     heat cache) never enters the payload.
   - `encoding.cleanupInput` runs before every decode (trim, strip `<>`,
     drop trailing punctuation). Single chokepoint.
   - `encoding.selfCheck(state)` runs at boot and warns on mismatch. Keep
     it; it's how default-elision regressions surface.
   - Locked devices ride as `l: 1` in slot records; omitted when unlocked.

2. **Reload rule: nothing resets.** Every `localStorage` pref is sticky
   on every browser, Firefox included: `hotrack.theme`, `hotrack.hivis`,
   `hotrack.hideNotes`, `hotrack.showKpis`, `hotrack.catalogExt`, the
   palette layout (`hotrack.palettePinned`, `hotrack.paletteW`,
   `hotrack.palFilter`) and the folded panes (`hotrack.detailFolded`,
   `hotrack.bottomFolded`, UI34). Only "Clear All Local Data" removes them
   (it also unfolds both panes, `ui.resetPanes`). Firefox used to clear
   the Extended toggle and the palette layout at boot (`menu.resetFFDefaults`, the Izzy
   umbrella's rule); the user dropped that on 2026-12-06 ("q3 - 2", UI37),
   so don't bring it back. Boot must never touch `location.hash`:
   `encoding.applyHashIfPresent()` reads it. Don't add
   `location.hash = ''` anywhere in boot.
   **The build survives a reload, Ctrl+Shift+R included, on every
   browser** (UI36, user 2026-12-06: "I don't want the entire app to reset
   when I press ctrl+shift+r. I want the current scenerio to stay loaded
   and the new code to load."). `app.js` saves it per tab to
   `sessionStorage` (`hotrack.session`: the share code plus
   `encoding.buildHash()`, the #fragment it grew from) after each change
   and on `pagehide`, and restores it at boot when that hash matches the
   URL's, so a different share code in the URL still wins. Don't reset
   the build on reload.

3. **Drag/drop uses Pointer Events**, not HTML5 dragstart. Ghosts get
   `pointer-events: none`. Hit-test via `document.elementFromPoint`.
   Reason: Firefox HTML5-drag quirks bit us in hostbound.

4. **`ui.cellPx` is a computed value, not a constant.** Every renderer
   reads from `ui.cellPx`. `computeCellPx()` recomputes on resize, zoom,
   and pane-divider drag. If you grep for a hard-coded `36`, you've
   probably reintroduced a bug.

## UX decisions the user has explicitly made

Don't reverse these without asking:

- **Rack fill order is top-down; switches at top, UPS at bottom.**
  Equipment populates a rack from the top U downward (not bottom-up), and
  the canonical vertical order is switches highest, UPS lowest, with the
  rest (servers / GPU / NAS) in between. Applies to auto-placement,
  default-slot pickers, and any "tidy / sort rack" behavior.

- **Header is "ECT Hotrack" only.** Removed the Scripps College + McClure
  School text. Logo is the project ducky at 36 px (not the Ohio U primary
  logo). No subtitle, in the header or the About box (user 2026-12-05:
  "Remove Data Center Simulator"): the header's slot (`#hr-header-scenario`)
  shows the loaded scenario's title, empty with none, and the browser tab
  reads "ECT Hotrack: <title>". The header's scenario button is "Scenarios"
  (was "Scenario Library"), and the hamburger's Scenarios group opens a
  "Library" flyout (was "Scenario Library").
- **The Layer button is a split pill** (UI39, user 2026-12-06: "Make the
  layers button a pull down instead"; UI40, 2026-12-07: "divide the
  button into two parts"). In the layer's color, the name half
  ("Layer: Airflow") steps to the next layer on a click, and the ▾ half,
  behind a faint divider, opens a menu of the five layers, the one
  showing checked.
- **Hide Header is gone** - not just the option, the entire feature.
  Don't reintroduce `hr-no-header`, the restore pill, or
  `hotrack.noheader` localStorage.
- **Dark Mode cycles ENE-style** (`Auto → Dark → Light → Auto`) on a
  single menu row with a state pill. Don't restore the inline submenu.
  **Light is the default** (user 2026-10-09): `menu.js` `DEFAULT_THEME`, the
  static `data-theme="light"` on index.html so the first paint is never dark,
  and the pill's `Light`. A stored choice of any of the three still wins.
- **Scenario library is a left-popout flyout**, not an inline expand.
  Lives in the same surface style as the parent menu.
- **Menu surface is ENE-light-theme** (white/dark-surface with green
  border + sycamore hover), not iz.css's solid dark-green dropdown.
- **Never use `…` (ellipsis) in menu entries.** Not on labels, not on
  buttons inside flyouts, not anywhere in the hamburger nav. Examples:
  `Scenario Builder`, not `Scenario Builder…`; `Load Code`, not
  `Load Code…`. Modal headings + body prose may use ellipsis if there's
  a real continuation; menu rows must not.
- **Title-case every word in a menu entry.** All words capitalized,
  including small ones: `New Build` (not `New build`), `Load Scenario`
  (not `Load scenario`), `Edit Room`, `Add Custom Device`,
  `Getting Started`, `Clear All Local Data`. Applies to the top-level
  hamburger rows, every flyout child, and labels inside Settings / More
  flyouts.
- **Clear All Local Data renders in red** (`.hr-menu-danger`).
- **Wheel = zoom** (no Ctrl modifier) on the overhead room pane.
- **Rack pane: wheel = scroll, not zoom.** Plain wheel scrolls the rack
  up/down; Ctrl+wheel or Shift+wheel scrolls side-to-side. The toolbar has
  Fit only (no +/- buttons). (Reversed the old wheel-zoom-on-rack rule,
  user request 2026-05-29.)
- **A left drag on open floor pans the room; Shift+drag draws the
  selection box** (UI35, user 2026-12-06: "a left mouse click and pull
  should make the mouse icon grip and let the user move the map canvas
  around"). Ctrl+Shift+drag adds to the selection. Open hand over
  pannable floor, closed while panning; a click under 4 px still clears.
- **Pane layout (UI34, user 2026-12-06, modeled on Preen):** the room top
  left, the **Detail pane** (`#hr-rack`: the rack elevation, the edit
  forms, the layer panels) on the right of the top row, and the details
  (`#hr-details`, inside `#hr-bottom`) across the whole bottom. Both fold
  with Preen's arrows (&#9656; and &#9662;) and stay folded across
  reloads. A pinned Equipment palette pushes all the panes right of it;
  otherwise Equipment is untouched (user: "Leave Equipment alone").
- **Rack "Fit" fits WIDTH, not height.** `rack-zoom-fit` calls
  `rackFitWidthZoom()` so the strip fills the pane width; a tall rack then
  scrolls vertically via the wheel. (Was `setRackZoom(1)` = fit-to-height.)
- **Default room is 18 × 16 ft (216 × 192 in), 6000 BTU/hr cooling,
  3000 W power** (user decision 2026-06-03, shrunk from 30 × 14 / 60000 /
  30000 2 ft tiles - a smaller starter room; the old 9 × 8 tiles, in inches
  since CFG3). Set in `room.DEFAULTS`.
- **Walls + south-wall door render around every room.** Door symbol is
  inline SVG (slab + swing arc + hinge dot), procedural per cellPx.
- **Cooling is DIRECTIONAL (hot-aisle/cold-aisle), not a point-sink**
  (E16, user decision 2026-06-03). Cool sources carry a `role`:
  `supply` (cold diffusers, default) belong on the COLD aisle (a rack's
  intake/front) and `return` (warm/orange grilles) belong on the HOT
  aisle (a rack's exhaust). `engine.getCoolSourceCells` scales each by
  placement (`SUPPLY_FACTOR`/`RETURN_FACTOR` via `buildAisleSets`/
  `zoneFor`): supply dumped on the hot aisle is bypass (×0.15); cold-aisle
  supply is credited to the served exhaust tile (`SUPPLY_REACH_HOT`);
  returns DRAIN the hot tile (`returnDrainBtu`, clamped at 0). `role`
  rides the share code as `rl:'r'` (supply elided). Don't revert cooling
  to a non-directional sink. See TODO Done E16.
  - **Open-bottom racks: a FLOOR supply directly under a rack feeds it**
    (user decision 2026-06-03). `buildAisleSets` also returns `underToHot`
    (a rack's OWN tile -> its exhaust). In `getCoolSourceCells`, a `floor`
    supply on a rack's body tile (and not on a hot tile) earns full
    cold-aisle credit and drains that rack's exhaust harder than a
    cold-aisle supply (`UNDER_REACH_OWN` 0.7 vs `SUPPLY_REACH_HOT` 0.6),
    plus a little to each cardinally-adjacent rack's exhaust
    (`UNDER_REACH_ADJ` 0.075). Most cabinets are open/perforated-bottom, so
    this is realistic; overhead supplies above a rack do NOT bottom-feed
    (floor-only). Don't remove `underToHot` or this branch.
  - **Supply<->return spatial pairing** (E20, user decision 2026-06-03,
    chose this over an aggregate balance). Cold supply only cools if its air
    reaches a RETURN; `getCoolSourceCells` now (1) collects supplies+returns
    with effective CFM, (2) routes each supply's CFM to the nearest returns
    (distance-attenuated: `RETURN_REACH_DECAY`/`_FLOOR`) PLUS a diffuse room
    return from the base plant (`room.coolingBtu`, `BASELINE_RETURN_FF`), and
    (3) emits supply drains scaled by the matched fraction `gate`; a return's
    LEFTOVER CFM drains its own hot tile (old behavior). No returns + no plant
    -> supplies remove nothing (heat trapped). Replaced the old global
    `hasHotReturn`/`COUPLED_SUPPLY` coupling bonus (both removed). New finding
    `COOL_RECIRC` warns when supply CFM > return capacity. Calibration choice:
    the base plant provides a baseline diffuse return so a lone supply still
    does a little and the diffuser-drop puzzles stay solvable; don't remove
    that baseline or supply-only rooms with a working CRAC read as fully
    trapped. Spatial pairing is O(supplies x returns) - fine at scenario
    scale.
  - **Advection: the heat plume drifts toward return vents** (E21, user
    decision 2026-06-03 - "wouldn't the plume sway toward the vents?"). The
    `computeHeatField` diffusion was isotropic (symmetric 5-point stencil), so
    return PLACEMENT never bent the plume. Now, before the iteration loop, it
    builds a per-tile drift field `gx`/`gy` pointing at the CFM-weighted
    resultant of the PLACED returns, strength = `1 - dmin*DRIFT_DECAY` (nearest
    return). The stencil then weights the UPWIND neighbor `0.2*(1+ADV_MAX*g)`
    and DOWNWIND `0.2*(1-ADV_MAX*g)` - the five weights still sum to 1, so the
    pass stays stable/bounded. No placed returns -> `gx/gy` null -> isotropic
    (unchanged). The base-plant return has no location, so it adds no drift.
    `ADV_MAX` 0.6, `DRIFT_DECAY` 0.12. Drift is recomputed each
    `computeHeatField` call (once, not per iteration). Verified: a return east
    of a rack bends its plume east (398 vs 185 at mirror tiles); green demos
    stay peak 0.

- **UPS backup is per-instance with cross-rack PDU feeds** (E18, user
  decision 2026-06-03 - chosen over an earlier `shared`-ability room pool,
  which was removed). A UPS backs its OWN rack first; its spare capacity then
  feeds racks whose PDU points at it via `slot.feedUps` (a UPS deviceId, set
  in the PDU inspector's "Powered by UPS" dropdown). `engine.powerResilience`
  allocates at the UPS-instance level (own-rack-first greedy). The room-level
  UPS (E17, `room.dcUps`) covers any global remainder. `feedUps` rides the
  share code as a positional `[rackIdx, slotU]` ref (`fu`) and re-resolves
  after rehydrate (deviceIds regenerate). Don't reintroduce the `shared`
  ability or a magic capacity pool. See TODO Done E17/E18.

## Theme architecture

- `html[data-theme="auto|light|dark"]` + `html.hr-hivis`.
- CSS variables defined three times: `:root` (light), `html[data-theme="dark"]`
  (dark), and `@media (prefers-color-scheme: dark) html[data-theme="auto"]`
  (auto-when-OS-dark).
- **Specificity gotcha:** `html[data-theme="dark"] .ect-nav-menu a`
  (0,2,2) beats `.ect-nav-menu a.hr-menu-danger` (0,2,1). When adding
  themed overrides, spell them out per-theme or you'll get silent
  overrides. The danger rule in `styles.css` is the cautionary tale.
- Every localStorage key is sticky (survives a ctrl+shift+r on every
  browser; cleared only by "Clear All Local Data"): `hotrack.theme`,
  `hotrack.hivis`, `hotrack.hideNotes`, `hotrack.showKpis`,
  `hotrack.catalogExt`, the palette-layout keys (UI37) and the pane
  folds (UI34).

## State shapes (canonical)

Room state:

```js
{
  v: 1,
  widthTiles, heightTiles,            // CFG3: inches (1 in tiles); share code "gi": 1, W/H/cb/pw always written
  coolingBtu, powerWatts,
  netLoadPct, intraRackPct, betweenRackPct,   // N12: 0.1, 0.4, 0.4; "al", "ir", "br", and "nm": 1 always
  racks: [
    {
      id, modelCid,                   // R5: frame model (a `rack` catalog id); share code "m"
      label, gridCell: [x, y], orientation, rackUnits, maxWatts,   // gridCell: its front row; size from its model
      capFromPdus?,                   // R7: cap at the PDUs' rating (80% of amps x volts) not maxWatts; "cp": 1
      traffic,                        // N13: null, or its own { load, inRack, between }; "nt": [l, i, b]
      cost, rentUsdMo, rent,          // seeded from the model, then editable
      slots: [null | { u, deviceId, cid, locked? } ...],  // sparse
      rails: [left | null, right | null]   // R6: 0U PDUs and cable managers, as seen from the front;
                                      //     addressed as U -1 (RAIL_L) / -2 (RAIL_R) via room.slotAt
    }
  ],
  customCatalog: [],                  // rides inside the share code
  blocked: [ [x, y, w, h], ... ],     // F26/CFG3: non-floor rectangles, canonical (maskToRects); share code "bk"
  walls: [ { o: 'h'|'v', x, y, type, door?, doorFlip? } ],   // W1: interior walls, one per inch edge; "wl" runs,
                                      //     "wd" doors, "wf" doors hinged on the other jamb (W4)
  wallTypes: null | { n, s, e, w },   // W2: outer wall types (null = all drywall); share code "wt"
  perimSegs: [ { side, a, len, type } ],  // W5: parts of outer walls of another type; share code "ws"
  door: null | { wall, pos, flip? },  // the first outer door (null = south, centered); "d", flip "f" (W4)
  extraDoors: [ { wall, pos, flip? } ],  // W3: the other outer doors; "xd" ([wall, pos, 1] when flipped)
  uplinks: [ { id, gridCell, maxBps, cost, watts, costMo,   // N4/N7: an ISP, UPLINK_IN (24 in) square; "up"
                kind?: 'site', name, media, demandBps } ],  // N9: a remote site, SITE_IN (8 in, SC14); k 's', n, md 'f', d
  links: [ { from, to } ],            // a rack's or site's OUT to a rack's IN or an ISP; one OUT each; "ln"
  raceways: [ { id, cid, gridCell, o: 'h'|'v', len, widthIn, costFt } ],   // N10: overhead runs, len in east
                                      //     ('h') or south ('v') from gridCell; $ a foot; "rw"
  coolSources: [ { id, kind: 'overhead'|'floor'|'inrow', role, gridCell, cfm, supplyTempF, cost, watts,
                   orientation?, widthIn?, depthIn? } ],   // E8/E16; E22: 'inrow' stands in the row facing
                                      //     `orientation`, widthIn x depthIn (CFG3, "sz"); "cs"
  scenario: null | { id, locked: {...} }
}
```

Blocked floor (F26) is walls, not floor: every placement path checks
`room.rectPlaceable` (or `placeable` per tile), the heat field treats it as
walls, and `roomAreaSqFt` leaves it out. Don't add a placement path that
only checks `inBounds`.

Interior walls (W1) sit on tile edges: `'h'` at (x, y) is between tiles
(x, y-1) and (x, y), `'v'` between (x-1, y) and (x, y). A rack can't
straddle one (`footprintFits` and `checkMoveRacks` say `'wall'`), and
`setBlocked` refuses every tile a door opens onto (`room.isDoorTile`). A
door hangs from its west jamb (north and south walls) or north jamb (east
and west walls) unless `flip` (`doorFlip` on an interior wall, W4) moves
it to the other one; both 2D and 3D mirror the leaf, and it always swings
into the room. The wall types (W2) live in `data.WALL_TYPES`; the engine
reads their `pass`,
`leak` and `trap` in `wallCoefficients`, and the default room (drywall
outside, no interior walls) must give exactly the field it gave before
walls had types. Part of an outer wall can be another type (W5, a stretch
of glass beside a door): `room.perimSegs` holds `{ side, a, len, type }`,
kept canonical by `room.normPerimSegs` (only where the type differs from
the wall's own, so a room without parts reads exactly as before). The
engine reads each outer wall tile by tile (`engine.perimeterTypes`, also
in `wallCost` and `coarseRoom`), airflow reads a cage part at each cell's
middle, and Draw Walls paints a part when a drag starts on an outer wall.
Before deploying an engine change, load the previous
`engine.js` into a second namespace and compare `computeHeatField` on every
scenario: the fields should match exactly.

**Floor grid (CFG3, 1 inch tiles).** Every position and size is in inches
(`data.GEOM`: rear clearance 12, default rack 24 x 36, in-row 12 x 36,
cooling unit and ISP box 24 square, door 36, heat cell 12). Racks and in-row
coolers take their catalog row's real `width_in` x `depth_in`
(`data.sizeOf`). Every object is a rectangle `[x0, y0, x1, y1)`
(`orientRect`, `rackRect` = body + rear clearance, `rackBodyRect`,
`inrowBodyRect`, `coolRect`, `uplinkRect`, `doorRects`); `standers`,
`rectsOverlap` and `rectPlaceable` do the checks. Blocked floor is
rectangles (`setBlockedRect`, `unblockAreaAt`, `blockedRects`); walls stay
one record per inch edge (`setWallRun`, `wallRuns`). **The engine's heat
field, aisles and cooling cells run on `engine.coarseRoom(room)`**, a copy on
12 in cells in CFG2's 1 ft form (k = 2), so the model's tuning holds;
`computeHeatField` returns `cell: 12` and its own W and H. Totals (power,
cooling, cost, area) read the inch room. Old share codes (no `gi`) are
converted by `room.fromLegacy` at rehydrate; an inch code always writes
W, H, cb and pw (Thermal-Crunch lost its back row when the default room
shrank, because its code left H out). `ui.cellPx` is pixels per inch,
fractional, with a whole number of pixels a foot; placement centers on the
pointer and drags move by the pointer's travel. The 3D view builds from
`worldState(st)` at 1/24 scale (1 unit = 2 ft). Details in the maintainer
docs' Floor grid section.

**In-row coolers (E22).** A cool source with `kind: 'inrow'` stands in a
rack row at its catalog size (12 x 36 in by default, `widthIn` x
`depthIn`), from its front row, with an `orientation` naming its hot side
like a rack's. Racks and in-row coolers share the floor through
`cellOccupied`, so neither lands on the other. The engine splits its supply
over the intake tiles of the racks whose fronts sit within `INROW_REACH`
(3 runs of 2 ft) of its front and its return over the exhaust tiles of the
racks whose backs sit within reach of its back, nearer racks taking more;
`coolingCapacity` counts its air as both supply and return. It is drawn
with the racks in 2D (`.hr-inrow`) and 3D, and placed, dragged, rotated,
copied and deleted on the Racks layer. The seven SCHN 011 layouts place
each Vertiv CRD30 as one (regenerated with the scratch `gen-schn.html`).
Since CFG3 every AR3150 (30 x 41 in) and CRD30 (12 x 43 in) stands where
the floor plans draw it, at its real size; since SC7 each rack holds the
DC-BOM budget's kit (UPS, battery pack, PDU, cable managers, shelf; since
R6 the AP8841 PDU on the left side rail and the AR7580A cable manager on
the right), and
since SC5 the user's load (a ToR, five 1 kW servers and a 3 kW AI server),
about 8.6 kW against the UPS and PDU's 4.8 kW, so every layout opens with
RACK_UPS_OVER warnings on purpose (the user kept the SRT5K so they stay,
2026-12-06). Since SC10 each rack's power cap and the room's power are 25%
over the draw (rounded up to 100 W). Since SC11 one 1 Gbps ISP connection
(`isp-1g`, the user's choice) stands on 011's east wall where the plans'
ladder rack leaves for the data center: at [[N12]]'s defaults the racks
send it about 18 Gbps (900 Gbps of ports, 10% load, 20% internet), so
UPLINK_OVER fires on purpose too (the user kept it over, 2026-12-07). Since SC12 they carry the
user's names, in the user's order (since SC18): Combined 009-011 (the
row fronts east), 011 Single Row, 011 Twin Rows, 011 Twin Rows, End
Cooler, 011 Twin Rows, Split Coolers, Combined 009-011, Facing West,
Combined 007-011. Since SC13 they follow
the real network (from the UniFi controller): the ISP links only to Rack 1,
whose Netgate 8200 MAX (pfSense) sits at U42 over the UniFi Enterprise
Campus 48 PoE core at U41, with its load one U lower; Racks 2 to 4 have an
ECS-48-PoE ToR and link into Rack 1, and so do seven remote sites (SCHN
002, 004, 006 and, since SC14, 009 on 10G copper; SCHN 362 (SC14) and
Scripps 230D on 10G fiber; RTVC 229 on 1G fiber), stacked in one column by
the east wall, which is why SITE_IN is 8 in. Since SC16 each site
carries its measured traffic: the 30-day 95th percentile of its busier
direction on the pfSense LAN link (GoldenEye's `heat.sqlite` on mirror,
each client placed at its site by the UniFi capture, on access ports
only), 0.1 to 23.5 Mbps. The UniFi capture lists pfSense's own MAC too
(last on a Scripps 230D uplink port), so leave it out of any per-site count.
Since SC17 each layout carries its plan's raceways on the Overhead layer
(whole inches, 12 in wide): the new ladder rack as the Chatsworth
10250-712 at $20 a foot, above the middle of each row's racks and on to
the east wall (in the 011-only layouts with a south leg to the wall
penetration into 009; in the Combined ones on over the lockers to the
room's east edge, where the plan's leg through the wall is one run), and
in the Combined layouts 009's and 007's existing wire-basket tray as
`raceway-basket-12` at no cost. Plan tray outside a layout's room is left
out. The ISP box's center sits on the east leg's center line.
Since SC20 each layout has the plans' glass as W5 parts: 011's north wall
on both sides of its door (x 24 to 118 and 158 to 194), and in the
Combined layouts 009's east wall beside its door (y 143 to 178) and, in
Combined 007-011, 007's (y 257 to 297). Hotrack prices it as new glass,
$3,250 to $5,125 a layout. `gen-schn.html` builds neither the raceways nor
the glass, so change a SCHN code by decoding the live one.

**Remote sites (N9).** A remote site is a `room.uplinks` record with
`kind: 'site'` (`room.isSite`): another room or building on the network.
It has an OUT port and no IN, so it links into a rack and is never a link
target (`addLink` says `'to-site'`). Its box is `G.SITE_IN` (8 in since SC14, 10 before), so
`room.uplinkSize(u)` gives the size wherever a box is placed, moved, hit or
drawn. `engine.connInfo` adds its `demandBps` at the rack it feeds and
returns it under `sites[id]`; `uplinks[]` lists ISPs only, and a site whose
traffic passes its `maxBps` raises LINK_OVER. The Connections layer draws
it as a small box colored by media with its name beside it; the other
layers and 3D draw a small demarc box.

**Network traffic (N12, user 2026-12-07).** A server, GPU box or NAS sends
its `bwUpBps` (port speed) times `room.netLoadPct` (default 10%), split
`intraRackPct` in rack (40%), `betweenRackPct` between racks (40%) and the
rest internet (20%); `engine.trafficMix` reads them. Between-rack traffic
rides the links up to the core rack (the one whose OUT goes to the ISP)
and stops; only internet traffic reaches the ISP and its bill. A site's
measured traffic is all internet. `RACK_SWITCH_OVER` keeps full port speed.
The settings sit in the ISP's pane and are never locked by a scenario
(user: "let students change them as needed"). A rack can have its own
(N13, `rack.traffic`, the Traffic section of its Connections block):
`trafficMix(room, rack)` uses it in place of the room's. A share code without
`nm` decodes as the old model (load 1, in rack 0.5, between 0), so old
codes never change; Uplink Squeeze and ISP Scale stay on it on purpose
(their link puzzles need full speed), every other library row moved to
the defaults ([[SC19]]).

**Airflow layer (E24).** The Layer pull-down lists Racks, Connections,
Overhead, Raised Floor, Airflow (UI39; `ui.armed` null, `'connections'`, `'add-diffuser'`,
`'add-floor'`, `'airflow'`). Airflow has no equipment: it draws the air
from `airflow.model` (6 in cells, a potential flow: racks move
`btu / (1.08 x 20)` CFM front to back, in-row coolers their `cfm` back to
front, supplies and returns over their 24 in squares, the base plant mixed
in evenly) as particles on `#hr-air`, colored on a per-room temperature
scale, with the CFM rows and one verdict (bypass, recirculation, no
cooling) in the Detail pane. 3D has an Airflow toggle, on when 3D opens
from this layer. A cage wall (`pass` 1) stops no air, and a part of the floor touching an
outer cage wall trades its unbalanced air through that wall instead of
evenly (E25, user 2026-12-07), matching the heat map's leak.
`airflow.js` is a picture only: it raises no findings,
and the heat map and totals don't read it. The bypass finding
(`COOL_BYPASS`, E23) and the bypass readouts and tint come from
`engine.bypassAir`, which pools each supply with the racks whose fronts
it feeds and counts its CFM past their draw. The plan can't show air over the rack tops, so an
overhead return draws around the row ends. Details in the maintainer docs.

Share-code payload (pre-compression):

```js
{ v, name, lab, ts, s: stripState(state) }
```

`stripState` elides defaults; `rehydrate` restores them.

## Verification harness

Headless Edge driven by Python Playwright (`C:\Python314\python.exe`,
`p.chromium.launch(channel="msedge", headless=True)`); the user asked for
Edge, not Chrome. The tests are scratch scripts, not in the repo (T1 would
add them). W: is live, so test a copy: serve it with
`python -m http.server <port> --bind 127.0.0.1 -d <copy>` and point the
page at it. It must be HTTP: the app fetches `files/catalog.csv` at boot,
and under `file://` it shows the `.hr-boot-error` screen (itself a way to
test that path).

The boot is async (the CSV fetches come before mount), so wait for
`!!(window.Hotrack && Hotrack.ui && Hotrack.ui.getState)` before
evaluating. Keep the `!!`: Playwright calls an expression that evaluates
to a function, so waiting on `Hotrack.ui.setLayer` alone calls it and
never resolves. A palette pick is a pointerdown and pointerup on the
flyout (pin it with `hr-palette-pinned` first), and Escape doesn't clear
a selection: click empty floor.

## Working style with this user

- **Auto mode = make the reasonable call and keep going.** Don't ask
  clarifying questions; the user will redirect.
- Bias toward small, focused edits with concrete file-path/line
  references in the response. The user reads diffs.
- After non-trivial UI changes, run the headless-Edge smoke test and
  include a screenshot. They scan images faster than text.
- `TodoWrite` reminders fire often. Use it for genuinely multi-step
  work; skip it for tightly-scoped single-feature edits.
- Bundle unrequested cleanups into a fix. Add them to TODO.md in a separate category of Fixes

- **Showing the TODO backlog** - when the user asks to "show todos" (or
  any equivalent), answer in three parts, in this order, the same form as
  every other app's backlog (user 2026-11-03, 2026-12-03 and 2026-12-05):
  1. **Completed**: a brief summary at the top, NO table ("Summarize
     completed (briefly) at the top no table", 2026-12-05): a sentence or
     two naming the last few rows that landed (Done and Fixes, picked by
     date or commit, not table order), with their codes and commits.
  2. **To do**: a numbered table of every **Remaining** row, ranked S → L,
     best-pick-first, columns #, Code, Task, Prereqs (the queued task codes
     it waits on, or "none"), Size (S, M, L or XL, matching the row's Tier;
     a size that differs means TODO.md gets updated).
  3. **Suggestions**: a numbered table, columns #, Suggestion, Prereqs,
     Size, Why.

  Deferred rows are not options: a one-line count at most. Never show the
  whole Done or Fixes table.

  **Superseded rules (history):** 2026-06-03 "when asking for todo show all
  todos" (Remaining, Deferred, Fixes, then a compact Done); 2026-10-24
  "Show Deferred before Remaining" and nothing else. Both replaced
  2026-12-05.

## Reference docs

- **Device faces** - before touching any procedural device-face renderer
  ([src/ui.js](src/ui.js) `renderDeviceFace`, [src/threed.js](src/threed.js)
  `pushDeviceFace`/`faceSpec`, or the queued UI13 rear / UI14 cabling), read
  [reference/device-faces.md](reference/device-faces.md). It maps every
  catalog entry to its real front/rear layout (port counts, drive bays, PDU
  receptacle strips, PSU inlets) so the procedural faces stop guessing
  (`guessPortCount`, `storageTB/6`). NOTE: faces are now hybrid - allow-listed
  ids in `src/faces.js` ship real stencil art `images/faces/<id>-front.png`
  (built by `tools/extract-faces/`); the doc + procedural faces remain the
  fallback for everything else.

## Outstanding big-ticket work (also in TODO.md)

- **MCP1** - Faculty assignment-authoring MCP server at
  `mcp/hotrack-assign/`. Thin Node wrapper around the already-DOM-free
  `engine.js` / `room.js` / `encoding.js` (add a CommonJS shim). Tools:
  `make_scenario`, `validate_scenario`, `list_solutions`. Stdio
  transport.

Everything else queued is Tier S or M; see [TODO.md](TODO.md) ranked
best-pick-first.
