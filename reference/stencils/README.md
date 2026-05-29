# Vendor Visio stencils (UI15 collection)

Reference material for drawing the procedural device faces - see
[../device-faces.md](../device-faces.md). Open the `.vss`/`.vssx` shapes in
Visio (or a free viewer such as the Visio web app / LibreOffice Draw import)
to read the real port / drive-bay / LED / outlet geometry, then encode it
procedurally. **Do not** trace the bitmaps into the app.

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

The distilled numbers (not these binaries) live in
[../device-faces.md](../device-faces.md) §5 (catalog -> face-spec). That doc
is what [src/ui.js](../../src/ui.js) `renderDeviceFace`,
[src/threed.js](../../src/threed.js) `pushDeviceFace`, and the queued UI13 /
UI14 build to.
