# ECT Hotrack

<img src="images/ducky-small-canvas-clear-rack.png" alt="Hotrack ducky" width="120" align="right">

A single-page browser app that teaches **data-center design through
opportunity cost**. Place racks on a room's floor plan, fill them with
equipment, cool the room, wire the network, and balance cost, space,
power, cooling and bandwidth. Every choice trades against another.

Built for university network and cloud students at the J. Warren McClure
School of Emerging Communication Technologies (ECT), Ohio University.

## Try it

The live copy is <https://www.its.ohio.edu/tools/hotrack/>.

To run it locally, serve this directory over HTTP and open it in a
browser; there is no build step and nothing to install:

```text
python -m http.server 8000
```

then browse to <http://localhost:8000/>. Hotrack reads
`files/catalog.csv` and `files/scenarios.csv` at boot, so opening
`index.html` straight from disk shows a boot error instead of the app.

To deploy, copy the whole directory to the web server. The page loads
the shared ECT stylesheet from `../iz.css`, one folder above the app (on
the tools site, `tools/iz.css`). When this directory is itself the server
root, that path resolves to the copy of `iz.css` kept here.

## At a glance

1. **Pick a layer** with the header's **Layer** button: Racks,
   Connections, Overhead, Raised Floor or Airflow.
2. **Place racks** with **+ Rack** (rotate with **R**), then drag
   equipment from the **Equipment** palette on the left edge into U slots
   on the rack elevation in the Detail pane at the right. 0U PDUs and
   cable managers go on its side rails. The palette has 54 generic
   teaching items, plus 53 real-vendor items from 21 vendors under the
   **Extended** button, on by default.
3. **Cool and connect** the room: diffusers, returns and raceways on the
   Overhead layer, floor tiles on the Raised Floor layer, rack links,
   the ISP connection and remote sites on the Connections layer.
4. **Read the readout and headroom bars** above the room (cost, kW,
   BTU, VMs, GPUs, storage, room temperature) and the **Issues** list in
   the bottom pane; red means over a limit. The heat map and the Airflow
   layer show where the heat and the air go.
5. **Weigh the long run** with **Buy** or **Lease** on each device, the
   **TCO Report** and the **Power Report**, and look around in the
   **3D View**.
6. **Share the build** from **Generate URL/Load State**, as a code or a
   URL. Add `?view` before the `#` to open a build read-only for grading.

## Scenarios

The library holds 25 scenarios, read from `files/scenarios.csv`, in six
categories: Templates, Introductory, Basic, Advanced, Complex, and seven
layouts of the real room SCHN 011. Open them from the header's
**Scenarios** button. Faculty can build their own with the Scenario
Builder or hand out any build's share code.

## Documentation

Full docs live in [`docs/`](docs/index.html):

- **[docs/index.html](docs/index.html)**: the overview, with a tile for
  each guide.
- **[docs/student.html](docs/student.html)**: how to use the app.
- **[docs/faculty.html](docs/faculty.html)**: teaching uses, the layers,
  the scenario library, authoring scenarios, rubrics, and reviewing
  student builds.
- **[docs/maintainer.html](docs/maintainer.html)**: modules, the catalog,
  the share-code schema, the heat and airflow models, verification and
  deployment.

## Project files

- [`CLAUDE.md`](CLAUDE.md): what an agent needs to know before touching
  the code (invariants, UX decisions, the verification harness).
- [`TODO.md`](TODO.md): the backlog (Remaining, Deferred, Fixes, Done):
  160 done, 46 fixes, 5 remaining, 5 deferred.
- [`files/catalog.csv`](files/catalog.csv): the equipment catalog, the
  only one (54 default and 53 extended items). Edit it in Excel or any
  text editor.
- [`files/scenarios.csv`](files/scenarios.csv): the scenario library.

## Architecture

Vanilla JS with no build step: IIFE modules attached to
`window.Hotrack`, loaded by classic `<script>` tags in this order:
`lz-string.min.js`, then `data`, `faces`, `engine`, `room`, `encoding`,
`scenarios`, `airflow`, `ui`, `threed`, `iz-about`, `menu` and `app`
from `src/`. The catalog and scenarios load from their CSVs
at boot with `fetch()`; if the catalog can't load, the app shows a boot
error. Share codes are LZ-String compressed JSON. A reload keeps the
tab's build (in `sessionStorage`) and every preference (in
`localStorage`) on every browser, Firefox included. Drag and drop uses
Pointer Events, not HTML5 `dragstart`.

## Authors

Dr. Douglas R. Bowie and Professor Brandon A. Saunders · J. Warren
McClure School of Emerging Communication Technologies · Ohio University ·
[ohio.edu/scripps-college/mcclure](https://www.ohio.edu/scripps-college/mcclure)

© 2026 Douglas R. Bowie. All rights reserved.
