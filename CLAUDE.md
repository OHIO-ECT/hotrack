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

- **Must work from `file://`.** Faculty and students double-click
  `index.html` from a USB stick / network share. This rules out:
  - `<script type="module">` and any ES-module syntax (CORS blocks them
    under `file://`). Use IIFEs attaching to `window.Hotrack` - same
    pattern as hostbound/subatlas.
  - Any build step. The source files ARE the deployed app.
  - HTTP fetches between scripts. Everything ships in the directory.
- **No image data in HTML/JS.** User explicitly asked. All image assets
  live in `images/`. Procedural SVG generated in JS is OK (the door
  symbol does this) because it scales with cell size and isn't an asset.
- Single static directory; copy/ship the whole folder.

## Module layout

Load order at end of `<body>` (each module IIFE attaches its slice to
`window.Hotrack`):

```text
lz-string.min.js                    # vendored from w:\ene
src/data.js        Hotrack.data     # catalog + CSV loader + getEntry/mergeCatalog
src/engine.js      Hotrack.engine   # pure: summarize, validate, heat field
src/room.js        Hotrack.room     # state model + mutators
src/encoding.js    Hotrack.encoding # LZ share-code (encode/decode/rehydrate)
src/scenarios.js   Hotrack.scenarios# built-in library, lockedConstraints
src/ui.js          Hotrack.ui       # three-pane DOM, drag/drop, zoom, resize
src/menu.js        Hotrack.menu     # hamburger, theme cycle, modals
src/app.js                          # boot wiring (also kicks off CSV fetch)
```

Dependency direction is strict: data → engine → room → encoding/scenarios
→ ui/menu → app. Never let a lower module reach up.

## Catalog - dual source (CSV + JS)

The equipment catalog has two synchronized representations:

- **`files/catalog.csv`** is the canonical human-editable source. Open it
  in Excel/Google Sheets/etc. Columns: `tier,id,name,layers,category,u,
  cost_usd,watts,bw_up_bps,bw_down_bps,abilities,vm_capacity,gpu_count,
  storage_tb,plug_style,runtime_min_at_load,vendor,model,cfm,
  supply_temp_f`. The `abilities` and `layers` columns use `|` as the
  separator (no quoting needed). `layers` lists which palette layers the
  device appears on (`rack`, `overhead`, `floor`, `connections`);
  empty/absent defaults to `rack`. `cfm` + `supply_temp_f` are the
  cooling-diffuser specs (category `cooling`, on the `floor`/`overhead`
  layers); uplinks (category `uplink`, `connections` layer) carry their
  rate in `bw_up_bps`/`bw_down_bps`. `parseCsv` is header-keyed, so
  column ORDER is not load-bearing - `rowToEntry` reads by header name,
  not index.
  Two tiers: `default` (~20 generic teaching entries) and `extended`
  (~30 vendor-specific entries - Dell, HPE, Cisco, Arista, Juniper,
  NetApp, Pure, NVIDIA, APC, Eaton, Raritan, Supermicro, Lenovo, QNAP).
- **`src/data.js`** (`BUILTIN_CATALOG`, default tier) and
  **`src/catalog-extended.js`** (`ENTRIES`, extended tier) are the
  runtime sources. They mirror the CSV. The runtime never reads the
  CSV because `fetch()` of a local file is blocked on `file://` in
  Chromium browsers - that would defeat the "double-click and run"
  deployment.

**When you add or edit entries, update BOTH the CSV and the matching JS
module.** No regen script exists yet; manual sync. The two are tested
against each other only by eyeball - there's room here for a future
`tools/csv-check.py` that diffs the two and fails CI if they drift.

`Hotrack.data.getEntry(id, customCatalog)` falls through to the
extended catalog even when the menu's "Extended Catalog" toggle is OFF,
so a faculty member loading a student's code that references a Dell
R650 still resolves the device. The toggle only gates palette display.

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

2. **Firefox reset rule.** `menu.resetFFDefaults` clears only
   `hotrack.theme` and `hotrack.hivis`. **It must never touch
   `location.hash`** - `encoding.applyHashIfPresent()` runs AFTER the
   reset so URL-fragment loads survive. Don't add `location.hash = ''`
   anywhere in boot.

3. **Drag/drop uses Pointer Events**, not HTML5 dragstart. Ghosts get
   `pointer-events: none`. Hit-test via `document.elementFromPoint`.
   Reason: Firefox HTML5-drag quirks bit us in hostbound.

4. **`ui.cellPx` is a computed value, not a constant.** Every renderer
   reads from `ui.cellPx`. `computeCellPx()` recomputes on resize, zoom,
   and pane-divider drag. If you grep for a hard-coded `36`, you've
   probably reintroduced a bug.

## UX decisions the user has explicitly made

Don't reverse these without asking:

- **Header is "ECT Hotrack" only.** Removed the Scripps College + McClure
  School text. Logo is the project ducky at 36 px (not the Ohio U primary
  logo). Subtitle is "Data Center Simulator" (no hyphen, no
  "opportunity cost" tagline).
- **Hide Header is gone** - not just the option, the entire feature.
  Don't reintroduce `hr-no-header`, the restore pill, or
  `hotrack.noheader` localStorage.
- **Dark Mode cycles ENE-style** (`Auto → Dark → Light → Auto`) on a
  single menu row with a state pill. Don't restore the inline submenu.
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
  including small ones: `New Build` (not `New build`), `Scenario Library`
  (not `Scenario library`), `Edit Room`, `Add Custom Device`,
  `Getting Started`, `Clear All Local Data`. Applies to the top-level
  hamburger rows, every flyout child, and labels inside Settings / More
  flyouts.
- **Clear All Local Data renders in red** (`.hr-menu-danger`).
- **Wheel = zoom** (no Ctrl modifier) on both the overhead room and the
  rack-elevation pane. Shift+wheel on the rack pane falls through to
  native scroll.
- **Default room is 30 × 14 tiles**, not 20 × 14. Bigger panes welcome.
- **Walls + south-wall door render around every room.** Door symbol is
  inline SVG (slab + swing arc + hinge dot), procedural per cellPx.

## Theme architecture

- `html[data-theme="auto|light|dark"]` + `html.hr-hivis`.
- CSS variables defined three times: `:root` (light), `html[data-theme="dark"]`
  (dark), and `@media (prefers-color-scheme: dark) html[data-theme="auto"]`
  (auto-when-OS-dark).
- **Specificity gotcha:** `html[data-theme="dark"] .ect-nav-menu a`
  (0,2,2) beats `.ect-nav-menu a.hr-menu-danger` (0,2,1). When adding
  themed overrides, spell them out per-theme or you'll get silent
  overrides. The danger rule in `styles.css` is the cautionary tale.
- localStorage keys: `hotrack.theme`, `hotrack.hivis`. **No others persist
  across reloads on Firefox** (per the reset rule).

## State shapes (canonical)

Room state:

```js
{
  v: 1,
  widthTiles, heightTiles, tileFeet,
  coolingBtu, powerWatts,
  racks: [
    {
      id, label, gridCell: [x, y], orientation, rackUnits, maxWatts,
      slots: [null | { u, deviceId, cid, locked? } ...]   // sparse
    }
  ],
  customCatalog: [],                  // rides inside the share code
  scenario: null | { id, locked: {...} }
}
```

Share-code payload (pre-compression):

```js
{ v, name, lab, ts, s: stripState(state) }
```

`stripState` elides defaults; `rehydrate` restores them.

## Verification harness (this session)

PowerShell + headless Edge via Chrome DevTools Protocol. The helper script
lives at `$env:TEMP\hotrack-smoke\cdp.ps1` (regenerate if missing - it's
not in the repo, it's a session-only artifact). Pattern:

```powershell
& msedge --headless=new --remote-debugging-port=9229 \
  --user-data-dir=$env:TEMP\hotrack-edge-cdp \
  file:///W:/tools/hotrack/index.html
. $env:TEMP\hotrack-smoke\cdp.ps1
$sock = Connect-Cdp 9229 'hotrack'    # filters tabs by URL substring
Invoke-CdpEval $sock "JSON.stringify({...})"
Save-CdpScreenshot $sock "$env:TEMP\hotrack-smoke\shot.png"
```

User explicitly asked for headless Edge (not Chrome). Filter by URL
substring because Edge spawns a `edge://sync-confirmation-dialog` tab on
first launch.

## Working style with this user

- **Auto mode = make the reasonable call and keep going.** Don't ask
  clarifying questions; the user will redirect.
- Bias toward small, focused edits with concrete file-path/line
  references in the response. The user reads diffs.
- After non-trivial UI changes, run the headless-Edge smoke test and
  include a screenshot. They scan images faster than text.
- `TodoWrite` reminders fire often. Use it for genuinely multi-step
  work; skip it for tightly-scoped single-feature edits.
- Don't bundle unrequested cleanups into a fix - they pile up and slow
  review.
- **Showing the TODO backlog** - when the user asks to "show todos" (or
  any equivalent), render the Remaining list from `TODO.md` as **one
  unified table ranked S → L**, not split into per-tier tables. Columns:
  ID, Feature, Tier. Best-pick-first order across tiers (S rows first,
  then M, then L).

## Outstanding big-ticket work (also in TODO.md)

- **D1** - Documentation site at `docs/` in ENE's shape (`index.html`,
  `student.html`, `faculty.html`, `maintainer.html`, `docs.css`).
- **MCP1** - Faculty assignment-authoring MCP server at
  `mcp/hotrack-assign/`. Thin Node wrapper around the already-DOM-free
  `engine.js` / `room.js` / `encoding.js` (add a CommonJS shim). Tools:
  `make_scenario`, `validate_scenario`, `list_solutions`. Stdio
  transport.

Everything else queued is Tier S or M; see [TODO.md](TODO.md) ranked
best-pick-first.
