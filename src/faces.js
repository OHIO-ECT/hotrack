/* Hotrack.faces - which catalog devices ship a real (Visio-stencil-derived)
   front-panel image, and how to reach it.

   HYBRID RULE: ids listed in FRONT_ART render images/faces/<id>-front.png in
   the 2D rack view (src/ui.js renderDeviceFace short-circuits to an <img>);
   every other device keeps its procedural SVG face. This list is the SINGLE
   source of truth for "what art ships" - add an id ONLY after its PNG exists
   under images/faces/, so there are never any 404s (the renderer trusts the
   list rather than probing the filesystem).

   The PNGs are distilled from the gitignored vendor Visio stencils by the
   maintainer-side tool tools/extract-faces/ (NOT shipped, NOT run at deploy).
   Front art only this pass; rear (-rear.png) is reserved for the queued UI13
   rear view. See reference/device-faces.md and images/faces/ATTRIBUTION.md. */
(function (NS) {
  'use strict';

  // catalog id -> 1. Vendors with no usable stencil (Arista, Supermicro,
  // NVIDIA DGX, APC, Raritan) and all default-tier generics are deliberately
  // absent and keep their procedural faces.
  var FRONT_ART = {
    // Dell PowerEdge / XE (Dell-PowerEdge-RackServers stencil)
    'dell-poweredge-r650': 1,
    'dell-poweredge-r660': 1,
    'dell-poweredge-r750': 1,
    'dell-poweredge-r760xa': 1,
    'dell-xe9680': 1,
    // Lenovo ThinkSystem
    'lenovo-thinksystem-sr630-v3': 1,
    // switches
    'cisco-n9k-c93180yc-fx3': 1,
    'juniper-qfx5120-48y': 1,
    // storage
    'netapp-aff-c250': 1,
    'qnap-ts-h2490fu': 1
    // PENDING (legacy .vss - hand-export via tools/extract-faces -NormalizeOnly):
    //   hpe-proliant-dl360-gen11, hpe-proliant-dl380-gen11, hpe-apollo-6500-gen10p,
    //   cisco-c9300-48p, pure-flasharray-x20-r3, eaton-9px-3000, eaton-9px-11k,
    //   eaton-epdu-mi-iec
    // NO SOURCE: dell-powerstore-500t (Dell-EMC stencil is legacy CX4/DD/NX4)
  };

  function frontArt(id) {
    return (id && FRONT_ART[id]) ? ('images/faces/' + id + '-front.png') : null;
  }

  NS.faces = { FRONT_ART: FRONT_ART, frontArt: frontArt };
})(window.Hotrack = window.Hotrack || {});
