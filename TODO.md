# Hotrack TODO

Ranked feature backlog — ideas that build on the v1 mechanics (room +
rack + device model, ENE-style share code, three-pane UI, gradient
heat diffusion, scenario library). Status legend: **DONE** = landed
in main; **QUEUED** = scoped, not yet built; **DEFERRED** = explicitly
skipped (reason noted).

Items in **Remaining** are **QUEUED** (not yet built); shipped work
moves to **Done**. Tier is rough build cost (**S** small / **M**
medium / **L** large). Grouped by tier **S → L**; within each tier
rows are ordered best-pick-first (highest teaching value per unit of
effort, least risk to the hard constraints in the plan).

## Remaining

One list, ranked best-pick-first; tiers run **S → L**.

| # | ID | Feature | Tier | Notes |
| --- | --- | --- | --- | --- |
| 1 | U1 | Faculty read-only viewer toggle | S | Hamburger toggle that opens a code-bearing URL in a non-editing mode (drag/drop disabled, palette hidden, all mutators no-op). Used by faculty grading student build codes without accidentally changing them. **Hook**: a `state.viewOnly` flag set on load, gated in `room.placeDevice`/`moveDevice`/`addRack` and in `ui.mount`. No share-code schema change (flag stays UI-local). |
| 2 | UI2 | Budget readout vs. scenario budget | S | When the loaded scenario has `lockedConstraints.budgetUsd`, show a budget chip in the top readout (green under, red over) plus a Findings entry on the room view. Hostbound's score chips are the pattern. **Hook**: extend `engine.validateBuild` with a `ROOM_OVER_BUDGET` code. |
| 3 | UI3 | Power/cooling/budget headroom bars | S | Three thin horizontal bars under the top readout: power used / cap, BTU / cooling, $ / budget. Color flips through green→amber→red as headroom drops. Pure styling work on top of `engine.summarizeRoom`. |
| 4 | A1 | Findings panel filter | S | The Issues list in the details pane gets per-code filter chips (rack-over-U, rack-over-watts, room-over-power, room-over-cooling, slot-overlap). Helps students triage which constraint to address first. |
| 5 | E1 | Per-rack heat-source intensity tunable | S | The diffusion source can already over-saturate; expose `loss` and `srcRate` as room-level tunables (advanced submenu) so faculty can calibrate the visualization to match the teaching point. Default values stay; tunables only persist when changed (stripped on encode at default). |
| 6 | UI4 | Drag preview footprint span across rows | S | Today only the top row of a multi-U device preview gets `hr-slot-hi`; covered rows are hidden by `isCovered`. Render lightweight ghost rows during drag so the full footprint is visible in `hr-rack-elev`. |
| 7 | D1 | Documentation site in `docs/` (ENE style) | M | Mirror ENE's `docs/` shape: `index.html`, `student.html`, `faculty.html`, `maintainer.html`, `docs.css`. Linked to from the hamburger "About" or a new "Docs" entry. Student page walks the three-pane UI, scenario load, share-code flow, opportunity-cost lesson. Faculty page covers scenario authoring, lockedConstraints, the [[MCP1]] server when it ships, custom catalog round-trip caveats. Maintainer page documents module boundaries (`data` / `engine` / `room` / `encoding` / `scenarios` / `ui` / `menu`), the share-code schema with version notes, and the heat-diffusion algorithm. Reuses `docs.css` lifted from ENE so the visual style matches. |
| 8 | E2 | PDU plug-style and power-feed validation | M | Surface `plugStyle` on PDU catalog entries and add a per-rack `feedPlug`. `validateBuild` flags `PDU_PLUG_MISMATCH` when a PDU's style doesn't match the rack feed. Lays groundwork for [[MCP1]] scenario authoring of receptacle-constrained labs. |
| 9 | E3 | UPS runtime curve + load-aware estimate | M | UPS entries already reserve `runtimeMinAtLoad`. Use that plus the rack's downstream watts to compute per-rack runtime, surfaced in the rack details pane. Adds a `RACK_NO_UPS` warning when a rack has compute but no UPS coverage. |
| 10 | E4 | Generator coverage + transfer time model | M | A room-level "generator" record with kW capacity and a transfer-time-to-online (seconds). Combined with [[E3]], compute room runtime tiers: "on UPS only", "on generator", "off". Surfaces in the room readout. |
| 11 | UI5 | Faculty grade rubric overlay | M | When a scenario defines an `acceptance` block (e.g. `{minVms:30, maxBudget:50000, mustHaveUps:true}`), display a checklist in the details pane that flips green as each criterion is met. Code only. |
| 12 | UI6 | Multi-select drag from palette | M | Shift-click in the palette to queue multiple devices; the next click in a rack drops the queue starting at the chosen U. Useful for repetitive 1U-server placements. |
| 13 | C1 | Built-in catalog expansion (sample vendor data) | M | A second tier of higher-fidelity catalog entries with realistic vendor names and specs. Ships as `data/catalog-extended.js` loaded lazily from a hamburger toggle so the default catalog stays small. |
| 14 | E5 | Cost-over-time / TCO mode | M | Add `kwhUsdPerYear` to room state; surface annual energy cost, 3-year TCO including capex. Teaches the opportunity-cost lesson that the lowest-capex build often loses on opex. |
| 15 | UI7 | Hot-aisle / cold-aisle layout helper | M | When two racks face each other across an aisle, halve the effective hot-side heat contribution (rough proxy for containment). Visualize with a translucent aisle highlight between facing racks. No change to share-code schema. |
| 16 | MCP1 | **MCP server for faculty to create assignments** | L | A Model Context Protocol server (`mcp/hotrack-assign/`) that exposes tools for faculty agents: `make_scenario(constraints, prompt)` → returns a scenario JSON + share-code; `validate_scenario(code)` → runs `engine.validateBuild` server-side to confirm the assignment is solvable; `list_solutions(code, count)` → enumerates a small set of legal builds for a rubric. Implementation: thin Node wrapper around `src/engine.js`, `src/room.js`, `src/encoding.js` (the modules are already DOM-free and importable via a CommonJS shim — add it). Stdio transport per MCP spec; configured in faculty's Claude Desktop / Code via `mcp.json`. Reuses [[UI5]] acceptance schema. Reference: hostbound has no MCP yet; this is a new pattern for the Izzy tools. |
| 17 | E6 | IPv6 / VLAN tagging on devices and switches | L | Layer the network side onto the build: switches advertise port speed and VLAN trunking; devices declare VLAN membership and uplink count. Aggregate uplink becomes per-VLAN. Borrows IPv4/IPv6 math from ENE's `Util` module. |
| 18 | L1 | Multi-room data centers | L | Allow a build to contain N rooms with inter-room links (fiber, distance). Heat field is per-room; share-code becomes a `rooms[]` array. Doubles surface area; defer until v1 sees real classroom use. |

## Deferred

| ID | Feature | Reason |
| --- | --- | --- |
| X1 | HTML5 native drag-and-drop API | Pointer events match hostbound and avoid the long tail of Firefox dragstart quirks. |
| X2 | ES modules (`<script type="module">`) | Breaks `file://` deployment, which is the primary path for student/faculty use. |
| X3 | Server-side persistence | Out of scope for a static client-side teaching tool; share codes cover the "send-it-around" case. The [[MCP1]] server is a faculty-side helper, not a per-student backing store. |

## Done

| ID | Feature | Tier | Notes |
| --- | --- | --- | --- |
| V1 | Three-pane Wireshark-style layout | M | Top: overhead room with grid + heat canvas + rack tiles + toolbar (`+ Rack`, `Rotate`, `Remove`). Lower-left: front/back rack elevation with U-strip and colored device bars sized by U. Lower-right: details for the selected rack/device/room, plus scenario goal and Findings list. CSS grid with `grid-template-rows: 1fr 1fr; grid-template-columns: auto 1fr;` and a fade-in left-edge palette. |
| V2 | ENE-style share code (LZ-String compressed JSON) | M | `encoding.encodePayload` strips factory defaults + transient UI state before `LZString.compressToEncodedURIComponent`. `cleanupInput` mirrors ENE's discipline (trim whitespace, strip `<>`, drop trailing punctuation). `decodeUrlOrCode` accepts a bare code or full URL with `#fragment`. A `selfCheck` runs at boot and warns on roundtrip mismatch. Heat-Wave scenario roundtrips to 305 chars. |
| V3 | URL-fragment hash load (faculty hands out a link) | S | `applyHashIfPresent()` decodes `location.hash` and returns a rehydrated state, called from `app.js` AFTER the Firefox-prefs reset (so URL loads survive the reset). `setHash` / `clearHash` exposed for the Generate Code modal. |
| V4 | Gradient heat-diffusion overlay across room tiles | M | `engine.computeHeatField` deposits per-rack BTU on the hot-side neighbor cell and runs 12 iterations of a 5-point Laplacian smoothing with loss/source coefficients. Renders to a canvas underlay with `pointer-events:none` (so clicks pass through to racks). HSL color stops: blue → green → yellow → red. Adaptive iteration count for rooms larger than 4000 cells. |
| V5 | Drag/drop state machine (pointer events) | M | `ui.startPaletteDrag` / `startDeviceDrag` / `startRackDrag` share a single pointermove listener at `document` level. Drop targets resolved via `document.elementFromPoint`; ghost element has `pointer-events:none`. Escape cancels mid-drag. 4-px click threshold separates select-vs-drag for racks and devices. |
| V6 | Built-in scenario library | M | `src/scenarios.js` ships three v1 entries (`budget-lab`, `heat-wave`, `gpu-crunch`). Each carries `lockedConstraints` (budget, cooling, power, allowed categories) applied on load AND snapshotted into the share code so reload is stable. Pre-placed racks + devices supported. Heat-Wave verified end-to-end in headless Edge. |
| V7 | Built-in equipment catalog + custom additions | M | `data.BUILTIN_CATALOG` covers 1U/2U servers, switches (1G/10G/100G), NAS (24 TB / 72 TB / 144 TB), GPU boxes (2x/4x/8x), UPS (3/6/10 kVA), PDU (zero-U/1U metered). Custom-device modal (Add Custom Device…) writes to `state.customCatalog`, which rides inside the share code so collaborators see the same items. Collisions resolved by overwrite (most-recent wins). |
| V8 | Constraint engine — pure summarize + validate | M | `engine.summarizeRack` / `summarizeRoom` compute U/watts/BTU/bandwidth/abilities/cost/devices. `validateBuild` emits structured findings: `RACK_OVER_U`, `RACK_OVER_WATTS`, `ROOM_OVER_POWER`, `ROOM_OVER_COOLING`, `SLOT_OVERLAP`, `MISSING_DEVICE_DEF`, `BW_NEG`. UI maps these to red borders + the Findings list in the details pane. |
| V9 | Theme + Hi-Vis + Hide Header (persisted, Firefox-resets) | S | `html[data-theme=...]` (`auto` / `light` / `dark`) with a CSS-variable palette; `html.hr-hivis` boosts font size + weight + contrast. Persisted in `hotrack.theme`, `hotrack.hivis`, `hotrack.noheader`. Firefox boot clears those three keys only — never touches `location.hash`. Pattern mirrors `subatlas/src/menu.js`. |
| V10 | iz.css ECT header integration | S | `index.html` uses the shared `.ect-header` / `.ect-hamburger` / `.ect-nav-menu` classes from `../iz.css`. Logo at `../Ohio-Primary-Logo.png`. Submenu styling (Theme / Scenario library) is local in `styles.css`. App favicon is `images/ducky-small-canvas-clear-rack.png`. |
| V11 | Rack rotation (N/E/S/W) + click-to-place + drag-reposition | S | `room.rotateRack` cycles orientation; `R` keypress on a selected rack triggers it. `+ Rack` arms placement; clicking an empty grid cell drops a rack there with default 48U + 10000W. Existing racks drag-to-reposition with snap-to-grid; rejected drops show a toast. |
| V12 | Self-check + structured logging | S | `encoding.selfCheck(state)` runs encode → decode → shape compare at boot and on demand; mismatches `console.warn`. Helps catch default-elision regressions during future schema changes. |
