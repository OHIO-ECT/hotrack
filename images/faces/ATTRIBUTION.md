# Device panel-art attribution

The `*-front.png` and `*-rear.png` files in this folder are the front- and
rear-panel artwork of the named products, **distilled from each vendor's
official Visio stencil** (rasterized, trimmed, downscaled) by
`tools/extract-faces/`. They are used here for **educational identification**
of equipment in a teaching rack simulator (Hotrack, J. Warren McClure School of
Emerging Communication Technologies, Ohio University). Each image is the
trademark / property of its respective vendor; no affiliation or endorsement is
implied.

The source stencil binaries are NOT redistributed (they stay gitignored under
`reference/stencils/`); only these derived, reduced panel renderings ship.

| File | Product | Source stencil | Vendor |
| --- | --- | --- | --- |
| dell-poweredge-r650-front.png | PowerEdge R650 | Dell-PowerEdge-RackServers | Dell |
| dell-poweredge-r660-front.png | PowerEdge R660 | Dell-PowerEdge-RackServers | Dell |
| dell-poweredge-r750-front.png | PowerEdge R750 | Dell-PowerEdge-RackServers | Dell |
| dell-poweredge-r760xa-front.png | PowerEdge R760xa | Dell-PowerEdge-RackServers | Dell |
| dell-xe9680-front.png | PowerEdge XE9680 | Dell-PowerEdge-RackServers | Dell |
| lenovo-thinksystem-sr630-v3-front.png | ThinkSystem SR630 V3 | Lenovo-ThinkSystem-Servers | Lenovo |
| cisco-n9k-c93180yc-fx3-front.png | Nexus 93180YC-FX | Cisco-Nexus-9000 | Cisco |
| juniper-qfx5120-48y-front.png | QFX5120-48Y | Juniper-QFX-Series | Juniper |
| netapp-aff-c250-front.png | AFF C250 | NetApp-AFF-Series | NetApp |
| qnap-ts-h2490fu-front.png | TS-h2490FU (24-bay chassis) | QNAP-Visio-Stencils | QNAP |
| dell-poweredge-r650-rear.png | PowerEdge R650 (rear) | Dell-PowerEdge-RackServers | Dell |
| dell-poweredge-r660-rear.png | PowerEdge R660 (rear) | Dell-PowerEdge-RackServers | Dell |
| dell-poweredge-r750-rear.png | PowerEdge R750 (rear) | Dell-PowerEdge-RackServers | Dell |
| dell-poweredge-r760xa-rear.png | PowerEdge R760xa (rear) | Dell-PowerEdge-RackServers | Dell |
| dell-xe9680-rear.png | PowerEdge XE9680 (rear) | Dell-PowerEdge-RackServers | Dell |
| lenovo-thinksystem-sr630-v3-rear.png | ThinkSystem SR630 V3 (rear) | Lenovo-ThinkSystem-Servers | Lenovo |
| cisco-n9k-c93180yc-fx3-rear.png | Nexus 93180YC-FX (rear) | Cisco-Nexus-9000 | Cisco |
| juniper-qfx5120-48y-rear.png | QFX5120-48Y (rear) | Juniper-QFX-Series | Juniper |

Rear art (`*-rear.png`, UI17 + F8). Single-layer masters extract directly;
multi-layer rears (Dell R660 / R760xa / XE9680) are rebuilt by the extractor's
`-Composite` pass (overlay every stencil layer). NetApp AFF C250 has no full
rear master (its rear master is a single controller I/O module) and QNAP has no
rear master, so both keep the procedural rear face. See `src/faces.js`
`REAR_ART`.

Source URLs for every stencil are in
[../../reference/stencils/README.md](../../reference/stencils/README.md).
To regenerate or extend, see [../../tools/extract-faces/README.md](../../tools/extract-faces/README.md).
