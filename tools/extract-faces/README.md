# extract-faces - distill panel art from vendor Visio stencils

Maintainer-side tool. **NOT shipped, NOT run at deploy.** It turns the
gitignored vendor stencils in [../../reference/stencils/](../../reference/stencils/)
into `images/faces/<catalogId>-front.png` (and, with `-Side rear`,
`-rear.png`) - the real panel art the 2D rack view draws for allow-listed
devices (see [../../src/faces.js](../../src/faces.js) `FRONT_ART` / `REAR_ART`).

The committed PNGs are the artifact; the source `.zip`/`.vssx`/`.vss` binaries
stay gitignored.

## How it works

Each `reference/stencils/*.zip` holds one or more nested stencils:

- **`.vssx`** (modern OOXML, a zip of XML) - scriptable. The tool opens the
  outer zip, then the nested `.vssx`, reads `visio/masters/masters.xml` to find
  the master named in `mapping.json`, follows the rel chain
  (`masters.xml.rels` -> `master<N>.xml.rels`) to the embedded media, and
  rasterizes it. A master can reference several image layers (chassis + a
  status-icon / blue-LCD / faint model-watermark overlay); by default the tool
  picks the **widest** layer, which is the full chassis (Dell/Lenovo bake the
  drives into it, so no compositing is needed for fronts). Some **rear** masters
  instead split the chassis across layers (frame + PSU bank + I/O), so the
  widest single layer is only a partial sub-component - run `-Composite` to
  overlay every layer. Each layer's EMF rasterizes to the same master-sized
  canvas, so a white-keyed (0,0) overlay rebuilds the whole face.
- **embedded `PNG`** (QNAP) - used directly.
- **embedded `EMF`** (Dell, NetApp, Lenovo, Cisco Nexus, Juniper) - vector;
  rasterized to PNG by **LibreOffice headless** (`soffice --convert-to png`).
- **legacy binary `.vss`** (HPE, Cisco Catalyst, Pure, Eaton) - OLE compound
  files with no XML to walk. Marked `"manual": true`. Hand-export the shape from
  LibreOffice Draw, then feed it through `-NormalizeOnly`.

Every PNG is trimmed (whitespace removed) and downscaled to <=1000 px wide.

## Requirements

- Windows PowerShell 7+ (uses `System.IO.Compression` + `System.Drawing`, both
  built in - no npm/modules).
- **LibreOffice** at `C:\Program Files\LibreOffice\program\soffice.exe`
  (rasterizes EMF). Edit `$Soffice` in the script if installed elsewhere.

## Usage

```powershell
# list every master NameU in a stencil (curation aid for mapping.json)
./extract-faces.ps1 -List Dell-PowerEdge-RackServers.zip -Filter R650

# extract every scriptable mapping.json entry -> images/faces/
./extract-faces.ps1

# just one id
./extract-faces.ps1 -Only dell-poweredge-r650

# REAR faces (uses each entry's `masterRear`) -> images/faces/<id>-rear.png
# -Composite overlays ALL stencil layers (needed for multi-layer rears - F8);
# harmless on single-layer masters.
./extract-faces.ps1 -Side rear -Composite

# normalize a hand-exported image (the legacy-.vss / manual path)
./extract-faces.ps1 -NormalizeOnly C:\tmp\dl360-front.png -Id hpe-proliant-dl360-gen11
```

The default run prints the list of written ids to paste into
`src/faces.js` `FRONT_ART` (`-Side rear` prints them for `REAR_ART`). Only add
an id once its PNG exists, so the renderer never 404s - **and eyeball each rear
PNG first**: a multi-layer rear master can distil to a partial sub-component
(see the caveat below), in which case leave it out and keep the procedural rear.

## mapping.json

`catalogId -> { zip, vssx, master }` for scriptable entries, or
`{ zip, manual:true, note }` for the legacy-`.vss` ones. Run `-List` to discover
the exact master `NameU`. Master naming varies by vendor (Dell is model-rich,
QNAP is generic templates like `24 bay`).

## Currently covered

**Front** scripted OK (10): Dell R650/R660/R750/R760xa/XE9680, Lenovo SR630 V3,
Cisco Nexus 93180YC-FX, Juniper QFX5120-48Y, NetApp AFF C250, QNAP TS-h2490FU.

**Rear** scripted OK (8): single-layer = Dell R650/R750, Lenovo SR630 V3, Cisco
Nexus 93180YC-FX, Juniper QFX5120-48Y; multi-layer rebuilt by `-Composite` (F8)
= Dell R660 (3 layers), R760xa (3), XE9680 (2). **No usable rear master:** NetApp
AFF C250 (its `AFF C250 Rear` master is only a single controller I/O module, not
the full 2U dual-controller+PSU rear) and QNAP (front "N bay" masters only) -
both keep the procedural rear face.

Pending manual export (legacy `.vss`): HPE DL360/DL380/Apollo 6500,
Cisco Catalyst 9300-48P, Pure FlashArray //X20, Eaton 9PX 3000/11k, Eaton ePDU MI.

No source stencil (stays procedural): Dell PowerStore 500T (the `Dell-EMC.zip`
stencil is a legacy CX4/Data-Domain/NX4 set with no PowerStore shape); Arista,
Supermicro, NVIDIA DGX, APC, Raritan (never collected - see
[../../reference/stencils/gated-unpublished.md](../../reference/stencils/gated-unpublished.md)).
