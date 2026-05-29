# Device front-art attribution

The `*-front.png` files in this folder are the front-panel artwork of the named
products, **distilled from each vendor's official Visio stencil** (rasterized,
trimmed, downscaled) by `tools/extract-faces/`. They are used here for
**educational identification** of equipment in a teaching rack simulator
(Hotrack, J. Warren McClure School of Emerging Communication Technologies,
Ohio University). Each image is the trademark / property of its respective
vendor; no affiliation or endorsement is implied.

The source stencil binaries are NOT redistributed (they stay gitignored under
`reference/stencils/`); only these derived, reduced front-face renderings ship.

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

Source URLs for every stencil are in
[../../reference/stencils/README.md](../../reference/stencils/README.md).
To regenerate or extend, see [../../tools/extract-faces/README.md](../../tools/extract-faces/README.md).
