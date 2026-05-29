# Device-face reference (UI15)

Build-to reference for the **procedural** device faces: the 2D rack
elevation ([src/ui.js](../src/ui.js) `renderDeviceFace`), the 3D cold-face
detail ([src/threed.js](../src/threed.js) `pushDeviceFace` / `faceSpec`),
and the planned rear / power-side view (UI13) plus cabling (UI14).

It distills the real port / drive-bay / LED / outlet layouts of the device
classes in [files/catalog.csv](../files/catalog.csv) into numbers a
renderer can lay out. It is **not** a place to ship vendor art.

> **Asset rule (UPDATED 2026-05-29 - faces are now hybrid).** Faces are no
> longer procedural-only. Catalog ids allow-listed in
> [src/faces.js](../src/faces.js) (`FRONT_ART`) ship **real front art**
> distilled from the Visio stencils into `images/faces/<id>-front.png` by
> [tools/extract-faces/](../tools/extract-faces/) (LibreOffice rasterizes the
> EMF/`.vssx` shapes). Everything else - the default tier and the vendors with
> no usable stencil - keeps the **procedural SVG (2D) / generated boxes (3D)**
> faces this doc specs. Art is referenced via `<img src>` from `images/`, so
> the "no image *data* in HTML/JS" rule still holds. 3D stays procedural
> (deferred). This doc remains the build-to reference for the procedural
> fallback and for the §3-5 numbers `data.faceSpec` uses.

---

## 1. The 19-inch rack standard (EIA-310)

| Quantity | Value | Notes |
| --- | --- | --- |
| 1U | 1.75 in (44.45 mm) | vertical pitch |
| Rack width | 19 in (482.6 mm) | front flange to flange |
| Usable device width | ~17.75 in (450 mm) | between the inner rails |
| Mounting holes / U | 3 | spaced 0.5 / 0.625 / 0.625 in (cosmetic for us) |
| Depth (rear channels) | varies | 0U PDUs live in the left/right rear channels |

**Our normalized canvases.** The 2D face SVG is a `viewBox="0 0 200 (24*u)"`
with `preserveAspectRatio="none"`, so:

- **width 200 units == ~17.75 in** of device face -> **1 rack-inch ~= 11.3 x-units**.
- **1U == 24 y-units** tall.

Encode every element as a fraction of those, never as a fixed pixel, so it
scales with the rack-pane zoom. The 3D face lays cells with `faceBox(u0, u1,
yMin, yMax)` where `u0/u1` are 0..1 along the cold face.

---

## 2. Face-spec shape (what a renderer consumes)

Today the renderers guess (`guessPortCount` regex-matches the name; `nasFace`
uses `bays = round(storageTB / 6)`; the 3D `faceSpec` hard-codes a coarse
cell count per category). The build-to goal is a small **per-class / per-entry
spec table** (section 5) that replaces the guessing. A spec entry reads:

```text
{
  front: {
    panel:   { side:'L'|'R', kind:'control'|'display'|'bezel', w:units },
    leds:    n,                       // status LED count, top of panel
    ports:   { count, rows, type:'rj45'|'sfp'|'sfp+'|'sfp28'|'qsfp'|'qsfp28' },
    uplinks: { count, type },         // separate high-speed bank (switches)
    bays:    { count, cols, rows, form:'sff-2.5'|'lff-3.5'|'u.2' },
    intake:  bool                     // perforated airflow front (GPU)
  },
  rear: {
    psus:        { count, form:'c14'|'c20'|'fixed' },
    receptacles: { c13, c19, other },  // PDU / UPS output strips
    dataPorts:   { count, type },      // embedded NIC / mgmt / SAS / FC
    mgmt:        bool                  // dedicated BMC port (iDRAC/iLO/XCC)
  }
}
```

Element glyph pitches (front, in rack-inches -> x-units):

| Element | Real width | x-units | Note |
| --- | --- | --- | --- |
| RJ45 | ~0.65 in | ~7.4 | 1G/PoE, 2 rows of 24 for 48-port |
| SFP / SFP+ / SFP28 | ~0.55 in | ~6.2 | 1/10/25G, single row of 48 in 4 banks of 12 |
| QSFP+ / QSFP28 | ~0.72 in | ~8.1 | 40/100G, spine uplinks |
| 2.5 in SFF bay | ~0.7 in | ~7.9 | servers / all-flash NAS |
| 3.5 in LFF bay | ~4.0 in | ~45 | capacity NAS / JBOD |
| IEC C13 outlet | ~0.55 in | ~6.2 | rear PDU strip |
| IEC C19 outlet | ~0.85 in | ~9.6 | rear PDU strip, high-draw |

---

## 3. Per-class layouts (front AND rear)

Counts below are the real-world layouts to draw to; the catalog's specific
entries are mapped in section 5.

### Switch (access / ToR and spine)

- **Front (the data face).** Access switch = a host-port field + a smaller
  high-speed **uplink** bank + a left **control** cluster (console RJ45, USB,
  mgmt RJ45) and 2-4 status LEDs. 48-port 1U: **2 rows of 24** RJ45, or a
  single row of 48 SFP grouped in **4 banks of 12**, then 4-8 QSFP uplinks at
  the right. Spine 1U/2U = a uniform field of QSFP (32 = 2 banks of 16; 64 =
  4 banks of 16). PoE access switches keep a single 48 row in 4 groups.
- **Rear.** Dual hot-swap **PSUs** (left + right) + 3-6 fan modules. Most DC
  ToR are port-side-front, so the rear is power + airflow only.
- **Fix the heuristic.** Replace `guessPortCount` with the explicit count from
  the name suffix (`-48`, `-32`) and split host ports vs uplink bank; colour
  by per-port speed (already: 1G blue / 10G orange / 100G purple).

### Server (1U / 2U, general compute)

- **Front.** Drive-bay field + a **control panel** at one end (power + ID
  button, status + NIC LEDs, sometimes a small LCD). 1U = **8-10x 2.5 in SFF**
  or **4x 3.5 in LFF**. 2U = **8-24x 2.5 in SFF** (often 2 rows) or **8-12x
  3.5 in LFF**. Sections without bays are a perforated bezel/grille.
- **Rear.** 2x **PSU** (one side), PCIe riser cards (low-profile 1U / full-
  height 2U), 2-4 embedded **NICs** (RJ45 or SFP) + an **OCP** slot, a
  dedicated **BMC** port (iDRAC / iLO / XCC), plus VGA + USB + serial.
- **Fix the heuristic.** Replace the fixed `bayCols = 4` with the real bay
  count by U + form factor (section 5).

### GPU server

- **Front.** Mostly a **perforated air-intake** plus a few NVMe bays and a
  control panel - the GPUs sit internally and are NOT visible from the front.
  DGX H100 front = 8x 2.5 in NVMe + intake. So draw a grille/intake field +
  small bay bank + optional "Nx GPU" badge, NOT N visible GPU slabs.
- **Rear.** Many **PSUs** (DGX H100 = 6x 3.3 kW in a 3+3 bank), a dense
  high-speed **NIC** field (8x OSFP/QSFP 400G ConnectX), storage + mgmt ports.
- **Fix the heuristic.** The 2D `gpuFace` drawing `gpuCount` front slabs and
  the 3D `faceSpec` "3 fan shrouds" both misread the front - it is intake.

### NAS / storage

- **Front.** Dense **drive-bay grid**. 2U all-flash = **24x 2.5 in** (single
  row of 24, or 2 rows of 12). 2U LFF = **12x 3.5 in** (2 rows of 6). 3U LFF =
  **16x 3.5 in**. 4U = **24-36x 3.5 in** (e.g., 24 = 6 cols x 4 rows). HA
  controller arrays (NetApp / Pure / PowerStore) carry the drives front and
  the **two controllers** in the rear of the same chassis.
- **Rear.** Dual **controllers** (HA), **PSUs**, SAS/NVMe expansion ports,
  host ports (Ethernet / FC), mgmt.
- **Fix the heuristic.** Replace `bays = round(storageTB / 6)` with the real
  bay count by U + drive form factor (section 5); 24 TB in a 2U LFF is **12
  bays**, not 4.

### UPS

- **Front.** A **display** (LCD / graphical status), control buttons, status
  LEDs, and a battery-level indicator. Modular (Symmetra) = a vertical stack
  of **battery modules** + **power modules** + a display module.
- **Rear.** One **input inlet** (cord with a plug, see `plug_style`) + an
  **output receptacle bank**: a row of IEC **C13** (6-10) plus a few **C19**
  (1-4), and a network/SNMP card slot. 2U 3 kVA ~= (6) C13 + (1) C19; bigger
  frames scale the bank up.

### PDU

- **0U (vertical).** Mounts in a rear channel as a tall **column of outlets** -
  this is the primary input for UI13. A 30A 208V 0U strip = roughly **(21)
  C13 + (3) C19** (24 outlets); intelligent/metered models add an LCD at the top
  and per-outlet relays; high-density models go to ~36 C13 + 6 C19. Input is a
  captive cord ending in the `plug_style` plug (L6-30P, IEC 60309 32A, etc.).
- **1U / horizontal.** A single **row of 8-12 outlets** (C13 or 5-20R) across
  the face, metered models with a small LCD at one end.

---

## 4. Rear / power-side reference (for UI13 + UI14)

The rack rear reads as the **power side**: the two rear channels carry 0U PDU
strips (section 3), each device shows its **PSU inlets**, and UI14 draws
cables between inlet and outlet.

**Receptacle glyphs** (draw procedurally, fractions of a tile):

| Receptacle | Aspect | Use |
| --- | --- | --- |
| IEC C13 | small rectangle, ~1.1:1 | most server/switch/NAS PSU + PDU |
| IEC C19 | larger rectangle, ~1.4:1 | GPU boxes, big UPS, high-draw |
| NEMA L6-30 / 5-20 | round twist-lock notch | PDU/UPS input cords |
| IEC 60309 | round pin-and-sleeve | 3-phase / international input |

**Per-class PSU inlet count** (what the rear face draws, and what UI14 cables
to a PDU outlet):

| Class | PSU inlets | Inlet type |
| --- | --- | --- |
| Server 1U/2U | 2 | C14 |
| Switch | 2 | C14 |
| GPU box | 4-6 | C20 (C14 on smaller) |
| NAS | 2 (per controller) | C14 |
| UPS | input 1 + output bank | input plug per `plug_style` |
| PDU | input cord only | plug per `plug_style`, outlets are the strip |

---

## 5. Catalog -> face-spec map

The directly-buildable artifact. `front` and `rear` give the counts a
renderer lays out; uplink bank is listed separately for switches.

### Default tier

| id | cat | U | Front | Rear |
| --- | --- | --- | --- | --- |
| srv-1u-eco / -std | server | 1 | 8x SFF + control panel | 2 PSU, 2x RJ45 NIC, BMC |
| srv-1u-hi | server | 1 | 10x SFF + control panel | 2 PSU, 4x NIC, BMC |
| srv-2u-bal / -db | server | 2 | 12x SFF (2 rows) + panel | 2 PSU, 4x NIC + OCP, BMC |
| gpu-2u-2x | gpu | 2 | intake + 4x SFF + panel | 2 PSU, 4x QSFP |
| gpu-4u-4x / -8x | gpu | 4 | full intake + panel + "Nx GPU" | 4 PSU, 8x QSFP |
| nas-2u-24t | nas | 2 | 12x LFF (2 rows of 6) | 2 ctrl, 2 PSU, SAS + host |
| nas-3u-72t | nas | 3 | 16x LFF (4 rows of 4) | 2 ctrl, 2 PSU, SAS + host |
| nas-4u-144t | nas | 4 | 24x LFF (6 cols x 4 rows) | 2 ctrl, 2 PSU, SAS + host |
| sw-1u-1g-48 | switch | 1 | 48x RJ45 (2 rows of 24) + 4 SFP uplink + console | 2 PSU, fans |
| sw-1u-10g-48 | switch | 1 | 48x SFP+ (4 banks of 12) + 4 QSFP uplink + console | 2 PSU, fans |
| sw-2u-100g-32 | switch | 2 | 32x QSFP28 (2 banks of 16) + console | 2 PSU, fans |
| ups-2u-3k | ups | 2 | display + battery bar | input L6-30 + (6) C13 + (1) C19 |
| ups-3u-6k | ups | 3 | display + battery bar | input + (8) C13 + (2) C19 |
| ups-6u-10k | ups | 6 | display + battery bar | input + (10) C13 + (4) C19 |
| pdu-0u-30a | pdu | 0 | (vertical) | (21) C13 + (3) C19, input L6-30 |
| pdu-1u-mtr | pdu | 1 | LCD + row of 8-12 C13 | (mirrors front) |

### Extended tier (vendor)

| id | cat | U | Front (real layout) | Rear |
| --- | --- | --- | --- | --- |
| dell-poweredge-r650 / r660 | server | 1 | 10x 2.5 in NVMe + LCD bezel + control panel | 2 PSU, 2-4 NIC + OCP, iDRAC |
| hpe-proliant-dl360-gen11 | server | 1 | 8x SFF + control panel | 2 PSU, NICs, iLO |
| lenovo-thinksystem-sr630-v3 | server | 1 | 10x SFF + panel | 2 PSU, NICs, XCC |
| supermicro-1029u-tn10rt | server | 1 | 10x SFF + panel | 2 PSU, 10x RJ45 (TN10RT), IPMI |
| dell-poweredge-r750 | server | 2 | 24x 2.5 in SFF (or 16x LFF) + LCD | 2 PSU, risers, iDRAC |
| hpe-proliant-dl380-gen11 | server | 2 | 24x SFF / 12x LFF + panel | 2 PSU, risers, iLO |
| dell-poweredge-r760xa | server | 2 | 8x SFF + intake (GPU-ready) | 2 PSU, GPU risers, iDRAC |
| nvidia-dgx-h100 | gpu | 8 | 8x U.2 NVMe + full intake | 6x 3.3kW PSU, 8x OSFP 400G, mgmt |
| supermicro-821ge-tnhr | gpu | 8 | intake + NVMe bank | 6 PSU, 8x QSFP/OSFP |
| hpe-apollo-6500-gen10p | gpu | 4 | full intake + panel | 4 PSU, QSFP bank |
| dell-xe9680 | gpu | 6 | intake + few NVMe | 6 PSU, dense NIC |
| cisco-c9300-48p | switch | 1 | 48x RJ45 PoE+ + modular uplink (4-8) + console | 2 PSU, StackWise, fans |
| cisco-n9k-c93180yc-fx3 | switch | 1 | 48x SFP28 (25G) + 6x QSFP28 (100G) + mgmt | 2 PSU, fans |
| arista-7050sx3-48yc12 | switch | 1 | 48x SFP+ + 12x QSFP (100G) + console | 2 PSU, fans |
| juniper-qfx5120-48y | switch | 1 | 48x SFP28 + 8x QSFP28 + console | 2 PSU, fans |
| arista-7060cx-32s | switch | 1 | 32x QSFP28 (100G) + console | 2 PSU, fans |
| netapp-aff-c250 | nas | 2 | 24x 2.5 in NVMe (single row) | 2 controllers, 2 PSU, host + mgmt |
| pure-flasharray-x20-r3 | nas | 3 | ~20 DFM blades + 2 controllers | 2 PSU, FC/Eth host, mgmt |
| dell-powerstore-500t | nas | 2 | 25x 2.5 in NVMe | 2 nodes, 2 PSU, 4-port mezz |
| qnap-ts-h2490fu | nas | 2 | 24x U.2 NVMe (2 rows of 12) | 2 PSU, PCIe NIC |
| apc-smart-ups-x-3000 | ups | 2 | LCD + status | input + (6) 5-20R + (1) L5-30R |
| eaton-9px-3000 | ups | 2 | LCD + status | input C20 + (8) C13 + (2) C19 |
| apc-symmetra-lx-16k | ups | 12 | stacked battery + power modules + display | distribution + SNMP |
| eaton-9px-11k | ups | 6 | LCD + status | hardwire/input + C13/C19 bank |
| apc-ap8959 | pdu | 0 | (vertical, switched) | (21) C13 + (3) C19, L6-30P, LCD |
| raritan-px3-5470v | pdu | 0 | (vertical, intelligent) | ~(36) C13 + (6) C19, L6-30P, LCD |
| eaton-epdu-mi-iec | pdu | 0 | (vertical, managed) | ~(20) C13 + (4) C19, IEC 60309 32A |
| apc-ap8941-1u | pdu | 1 | LCD + row of ~12 outlets | NEMA 5-20P input |

---

## 6. Where to get the real Visio stencils (collect, don't ship)

`.vss` / `.vssx` files, for **reference only** (distill the geometry; never
embed). Pull the front AND rear shapes where the vendor publishes both.

> **Already collected.** The catalog-matched sets for 9 vendors (Dell, HPE,
> Lenovo, NetApp, Pure, QNAP, Eaton, Cisco, Juniper) are downloaded under
> [stencils/](stencils/) with exact source URLs + the gated/unavailable
> vendors (Arista, Supermicro, NVIDIA DGX, APC, Raritan) documented in
> [stencils/README.md](stencils/README.md). That folder is **gitignored**
> (vendor binaries must not ride the public deploy).

| Source | Covers |
| --- | --- |
| **VisioCafe** (visiocafe.com) | community hub; hosts most of the vendor sets below + generic 19 in rack-unit templates |
| Cisco | Catalyst / Nexus product stencils + network topology icons |
| Dell / Dell EMC | PowerEdge, PowerStore, Networking (VisioCafe "dellemc") |
| HPE | ProLiant, Apollo, Aruba (VisioCafe "hpe") |
| APC / Schneider | Rack PDU, Smart-UPS, Symmetra, rack + data-center stencils |
| NetApp / Pure | AFF / FAS, FlashArray chassis |
| Arista / Juniper | switch front + rear port maps |
| NVIDIA / Supermicro / Lenovo / QNAP / Eaton / Raritan | DGX / HGX, ThinkSystem, NAS, ePDU / PX |

Also keep a **generic EIA-310 19 in rack-unit template** (front + rear hole
pattern) as the grid every face snaps to.

---

## 7. Build-to notes per consumer

The counts in sections 3-5 are now a live function, `Hotrack.data.faceSpec(entry)`
([src/data.js](../src/data.js)): a per-id override map for the vendor models +
generic category/U/bw rules. Both the 2D and 3D faces read it, so the spec and
the render stay in one place. To tune a face, edit the spec there.

- **UI9** (2D front, `renderDeviceFace`): **done.** `guessPortCount` and the
  `storageTB / 6` bay guess are gone; `switchFace`/`serverFace`/`nasFace`/
  `gpuFace` read `data.faceSpec`. Switches split host ports from a coloured
  uplink bank; the GPU front is an air intake (not slabs); the `200 x 24u`
  viewBox and speed-colour scheme are kept.
- **3D5** (`faceSpec` / `pushDeviceFace`): **done.** The cold-face cell count
  now derives from `data.faceSpec` (capped at 24 so the small 3D face stays
  legible) instead of the old coarse per-category constants.
- **UI13** (rear view): new from sections 3-4 - the 0U PDU receptacle strips
  in the rear channels + each device's PSU inlets. The `plug_style` column
  already carries the input plug type.
- **UI14** (cabling): front network cables land on the switch **port grid**
  (consuming ports); rear power cables land on the PDU **outlet strip** -
  both endpoint sets come from sections 3-5.

---

*UI15 deliverable. Companion to [TODO.md](../TODO.md) UI9 (done) and the
queued UI13 / UI14.*
