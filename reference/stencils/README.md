# Vendor Visio stencils (UI15 collection)

Source material for the device faces - see [../device-faces.md](../device-faces.md).
As of 2026-05-29 the faces are **hybrid**: the maintainer-side tool
[../../tools/extract-faces/](../../tools/extract-faces/) distills front-panel
art from these stencils into `images/faces/<id>-front.png` (which DO ship),
and devices with no usable stencil keep the procedural SVG faces.

**Format reality (drives how each stencil is processed):**

- **`.vssx` + embedded EMF (vector)** - Dell PowerEdge, NetApp, Lenovo,
  Cisco Nexus, Juniper, Dell-EMC. Scriptable: the tool walks the OOXML rel
  chain and LibreOffice rasterizes the EMF to PNG.
- **`.vssx` + embedded PNG** - QNAP. Used directly.
- **legacy binary `.vss` (OLE)** - HPE ProLiant + Scalable, Cisco Catalyst,
  Pure, Eaton UPS + PowerDist. No XML to walk; hand-export the shape from
  LibreOffice Draw, then run the tool's `-NormalizeOnly` mode.
- **Dell-EMC.zip is a legacy CX4 / Data-Domain / NX4 stencil** - it has NO
  PowerStore shape, so `dell-powerstore-500t` has no source and stays procedural.

> **Why the binaries are gitignored.** The repo deploys WHOLESALE to a
> public URL (see [../../CLAUDE.md](../../CLAUDE.md)), and these are vendor-
> licensed stencils distributed for *reference*, not for public re-hosting.
> The `.gitignore` here tracks only this README + itself, so the `.zip`/
> `.vss` files stay on the maintainer's machine and never ship. Re-fetch
> them with the URLs below if the folder is empty.

## Collected (9 vendors, fetched 2026-05-29 from VisioCafe + vendor sites)

| File | Source | Catalog models it covers |
| --- | --- | --- |
| `Dell-PowerEdge-RackServers.zip` | visiocafe.com/downloads/dell/ | R650, R660, R750, R760xa, XE9680 |
| `Dell-EMC.zip` | visiocafe.com/downloads/dell/ | PowerStore 500T |
| `HPE-ProLiant.zip` | visiocafe.com/downloads/hp/ | DL360 Gen11, DL380 Gen11 |
| `HPE-Scalable-Systems.zip` | visiocafe.com/downloads/hp/ | Apollo 6500 Gen10 Plus |
| `Lenovo-ThinkSystem-Servers.zip` | visiocafe.com/downloads/lenovo/ | ThinkSystem SR630 V3 |
| `NetApp-AFF-Series_2024-11-11.zip` | visiocafe.com/downloads/netapp/ | AFF C250 (`NetApp-AFF-C-Series.vssx` inside) |
| `Purestorage.zip` | visiocafe.com/downloads/purestorage/ | FlashArray //X20 R3 |
| `QNAP-Visio-Stencils.zip` | visiocafe.com/downloads/qnap/ | TS-h2490FU |
| `Eaton-UPS.zip` | visiocafe.com/downloads/eaton/ | 9PX 3000 / 11k |
| `Eaton-PowerDist.zip` | visiocafe.com/downloads/eaton/ | ePDU MI |
| `Cisco-Catalyst-9000.zip` | cisco.com `/c/dam/assets/prod/visio/visio/switches-catalyst-9000.zip` (send a Referer of the listing page or you get HTTP 403) | Catalyst 9300-48P |
| `Cisco-Nexus-9000.zip` | cisco.com `/c/dam/assets/prod/visio/visio/switches_cisco_nexus_9000.zip` | Nexus 93180YC-FX3 |
| `Juniper-QFX-Series.zip` | juniper.net `/content/dam/www/assets/images/us/en/company/image-library/juniper-qfx-series-icons.zip` | QFX5120-48Y |

VisioCafe relative paths resolve under `https://www.visiocafe.com/downloads/`.
The Cisco listing index is
<https://www.cisco.com/c/en/us/products/visio-stencil-listing.html>.

## Not collected (gated or not published) - fetch manually if needed

| Vendor | Catalog models | Why / where |
| --- | --- | --- |
| Arista | 7050SX3-48YC12, 7060CX-32S | Login-gated: arista.com/en/support -> Software Downloads -> Product Stencils |
| Supermicro | SYS-1029U-TN10RT, SYS-821GE-TNHR | Login-gated: supermicro.com/mysupermicro/visio/ |
| NVIDIA | DGX H100 | No official DGX *rack-face* stencil; NVIDIA only publishes networking/InfiniBand (developer.nvidia.com/networking/visio-stencils). Use the §3 GPU-class layout in device-faces.md instead |
| APC / Schneider | AP8959, Smart-UPS X 3000, Symmetra LX 16k | Schneider confirms NO Visio for Smart-UPS/Back-UPS; rack-PDU shapes only via third parties. Use §3-§4 generic PDU/UPS layouts |
| Raritan / Legrand | PX3-5470V | Per-product `.vss` files under raritan.com `/assets/ram/resources/visio_stencils/` (paginated listing at raritan.com/ap/resources/visio-stencils) |

For the **default-tier** generic devices (srv-*, sw-*, nas-*, ups-*, pdu-*),
a generic EIA-310 19-inch rack-unit template is enough; the measurements in
[../device-faces.md](../device-faces.md) §1-§3 already cover them.

## How this maps back to the code

Two outputs come from these stencils:

1. **Real front art** for allow-listed ids -> `images/faces/<id>-front.png`,
   produced by [../../tools/extract-faces/](../../tools/extract-faces/) and
   drawn by [src/ui.js](../../src/ui.js) `renderDeviceFace` (via the
   `Hotrack.faces` allow-list).
2. **Distilled numbers** (not these binaries) in
   [../device-faces.md](../device-faces.md) §5 (catalog -> face-spec), which
   [src/data.js](../../src/data.js) `faceSpec`, the procedural
   `renderDeviceFace` fallback, [src/threed.js](../../src/threed.js)
   `pushDeviceFace`, and the queued UI13 / UI14 build to.
