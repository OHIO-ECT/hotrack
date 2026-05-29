# Stencils not collected (gated or unpublished)

Fetch-list for the catalog vendors whose Visio stencils could NOT be
auto-downloaded on 2026-05-29 (the other 9 vendors are in
[README.md](README.md)). Each is behind a login, available only from third
parties, or not published as a rack-face stencil at all. Grab manually if a
future face task (UI9 polish, UI13 rear, UI14 cabling) needs them; otherwise
the per-class layouts in [../device-faces.md](../device-faces.md) sections
3-5 are the fallback.

| Vendor | Catalog models | Status | Where to get it |
| --- | --- | --- | --- |
| Arista | 7050SX3-48YC12, 7060CX-32S | login-gated | Official: arista.com/en/support -> Software Downloads -> Product Stencils (needs an Arista account). Third-party: visiostencils.com "Arista Networks". |
| Supermicro | SYS-1029U-TN10RT, SYS-821GE-TNHR | login-gated | Official: supermicro.com/mysupermicro/visio/ (needs a MySupermicro sign-in). Third-party: visiostencils.com "Super Micro Computer". |
| NVIDIA | DGX H100 | not published (rack face) | NVIDIA only publishes networking/InfiniBand stencils (developer.nvidia.com/networking/visio-stencils), NOT DGX systems. Third-party rack-face shape: visiostencils.com "Nvidia" (DGX H100 = EQID NVID143). Otherwise use the device-faces.md section 3 GPU-class layout (front = perforated intake + NVMe bank; rear = 6 PSU + 8x OSFP). |
| APC / Schneider | AP8959 (0U PDU), Smart-UPS X 3000, Symmetra LX 16k | partly unpublished | Schneider confirms there are NO Visio files for Smart-UPS / Back-UPS (FAQ FA158609). NetShelter racks + CAD/curves are on each product's page at apc.com (Documentation tab), not Visio. Rack-PDU Visio only via third parties (visiostencils.com "APC"; stenciltown.omnigroup.com). Use device-faces.md sections 3-4 PDU/UPS layouts. |
| Raritan / Legrand | PX3-5470V | direct but paginated | Per-product `.vss` files live under `https://www.raritan.com/assets/ram/resources/visio_stencils/` (the PX3 file is on a deeper page of the paginated listing at raritan.com/ap/resources/visio-stencils). Third-party: visiostencils.com "Raritan Computer". |

## Notes

- **Reference only.** Same rule as the rest of this folder: distill the
  geometry into the procedural faces, never embed/ship the art.
- **Default-tier devices** (generic srv-/sw-/nas-/ups-/pdu-) do not need any
  of these; a generic EIA-310 19-inch rack template plus the measurements in
  [../device-faces.md](../device-faces.md) sections 1-3 cover them.
- If you do fetch one of these, drop the `.zip`/`.vss` in this folder and add
  a row to [README.md](README.md)'s "Collected" table.
