# ECT Hotrack

<img src="images/ducky-small-canvas-clear-rack.png" alt="Hotrack ducky" width="120" align="right">

A single-page browser app that teaches **rack and data-center build
through opportunity cost**. Place racks on a room floor, drag equipment
into U slots, watch the heat map bloom, and balance the cost / power /
cooling / bandwidth budget. Every choice trades against another.

Built for university Network / Cloud students at the J. Warren McClure
School of Emerging Communication Technologies (ECT), Ohio University.

## Try it

Open <https://www.its.ohio.edu/tools/hotrack/> in any browser - that's
the live deploy.

Local copy: serve the directory over HTTP (any static server) and open it
in a browser - no build step or install. Hotrack fetches its catalog
(`files/catalog.csv`) at boot, so opening `index.html` straight from
`file://` shows a boot error; use the live URL above or a local static
server.

## What students do

1. **Place racks** on the overhead room view (`+ Rack`, click a tile).
   Rotate with `R`. Drag to reposition.
2. **Drag equipment** from the left-edge palette into U slots on the
   rack elevation in the Detail pane at the right (0U PDUs and cable
   managers can go on its side rails). Built-in default tier covers generic
   teaching items (1U server, 4U GPU pod, 2U NAS, …). Click the
   **Extended** badge at the top of the palette to fold in 53
   real-vendor items (Dell, HPE, Cisco, Arista, Juniper, NetApp,
   Pure Storage, NVIDIA, APC, Eaton, Raritan, Supermicro, Lenovo, QNAP,
   Ubiquiti, Netgate, Chatsworth, Cablofil, Panduit). On the Overhead
   layer, pick a raceway (ladder rack, wire basket tray or fiber
   raceway) and drag across the room to run it; it is priced by the foot.
3. **Read the readouts**: cost, watts vs. cap, BTU vs. cooling cap, VMs,
   GPUs, storage, aggregate uplink - top of the overhead pane.
   Red = over budget.
4. **Watch the heat map** - each rack pushes BTU out its hot side; the
   gradient diffuses across room tiles. Concentrate too much heat in
   one zone and the cooling cap goes red.
5. **Lock decisions** with the 🔒 toggle so they don't move while you
   keep iterating. **Copy/paste** any canvas object (rack, device,
   cooling unit, ISP or remote site) with Ctrl+C / Ctrl+V or the right-click menu.
6. **Share the build** via Generate code (or the `index.html#…` URL).
   Faculty hand out scenario codes; students hand back finished builds.

## Scenarios (in the hamburger menu)

- **Budget Lab** - stand up a serviceable lab on $5,000.
- **Heat Wave** - hot-aisle/cold-aisle airflow: supply diffusers on the
  cold aisles, return grilles on the hot aisle; sustain 30 VMs under a
  40 kBTU/hr cap.
- **GPU Crunch** - fit ≥ 4 GPUs and ≥ 256 VM-equivalent compute within
  18 kW.

Faculty can also distribute a custom starter state by exporting their
own share code (no library entry required).

## Documentation

Full docs live in [`docs/`](docs/index.html):

- **[docs/index.html](docs/index.html)** - landing page with role tiles.
- **[docs/student.html](docs/student.html)** - how to use the three
  panes, drag/drop, lock, the heat map, share codes, keyboard shortcuts.
- **[docs/faculty.html](docs/faculty.html)** - teaching uses, scenario
  authoring, locked constraints, allowed categories, starter equipment
  & locks, custom catalog, reviewing student builds.
- **[docs/maintainer.html](docs/maintainer.html)** - `file://` constraint
  vs. HTTP, module boundaries, share-code schema, heat-diffusion
  algorithm, the CSV-at-boot catalog loader, reload rules,
  verification harness.

## Project files

- [`CLAUDE.md`](CLAUDE.md) - non-obvious things a Claude agent needs to
  know before touching the code (invariants, UX decisions, theme
  specificity gotcha, verification harness).
- [`TODO.md`](TODO.md) - ranked feature backlog (Remaining / Deferred /
  Done). 110+ done · 2 remaining · 5 deferred.
- [`files/catalog.csv`](files/catalog.csv) - canonical equipment
  catalog. Fetched at boot under HTTP. Edit in Excel or any text editor.

## Architecture (one-paragraph)

Vanilla JS, no build, IIFE modules attached to `window.Hotrack`.
Classic `<script>` tags loaded in order (`data → engine → room →
encoding/scenarios → airflow → ui/threed/menu → app`). Catalog loads from
`files/catalog.csv` at boot via `fetch()`; the embedded default tier in
`src/data.js` is the offline fallback. Share codes are LZ-String
compressed JSON (ENE-style). A reload keeps the tab's build (saved in
`sessionStorage`) and every preference (`localStorage`) on every
browser, Firefox included. Drag/drop uses Pointer Events, not HTML5
dragstart.

## Author

Dr. Douglas R. Bowie · J. Warren McClure School of Emerging
Communication Technologies · Ohio University ·
[ohio.edu/scripps-college/mcclure](https://www.ohio.edu/scripps-college/mcclure)

© 2026 Douglas R. Bowie. All rights reserved.
