/*
 * Hotrack 3D view (3D1): a full-window WebGL render of the current build
 * for walk-through / fly-through. Self-contained raw WebGL - no external
 * library, no build step (matches the IIFE-on-window.Hotrack pattern and
 * the "source files ARE the deployed app" rule). All geometry is
 * procedural (extruded boxes), so no image assets ship.
 *
 * It is a READ-ONLY projection of the DOM-free room model (racks, walls,
 * door, devices). It never mutates state. Launched from the hamburger
 * "3D View" item; takes over the whole window with an Exit control.
 *
 * First increment: floor + perimeter walls (with the door gap) + racks
 * (dark frames with category-colored device bands), orbit + walk + fly
 * camera. Cooling/connections/heat overlays are a follow-up.
 */
(function (NS) {
  'use strict';

  var UNIT_H = 0.05;            // world height per rack-U (48U -> 2.4 tiles tall)
  var WALL_T = 0.12;            // wall thickness; height (ceilH) is derived per-room
  var EYE_H = 1.7;              // walk-mode eye height (~chest-high beside a 48U rack)
  var WALK_R = 0.28;            // walk-mode collision radius (room walls + rack footprints)

  var CAT_RGB = {
    server: [0.227, 0.486, 0.412], switch: [0.176, 0.376, 0.510],
    nas:    [0.478, 0.349, 0.157], gpu:    [0.490, 0.184, 0.361],
    ups:    [0.349, 0.310, 0.141], pdu:    [0.239, 0.275, 0.329],
    cablemgmt: [0.267, 0.314, 0.290],
    other:  [0.314, 0.376, 0.376]
  };
  function catRgb(c) { return CAT_RGB[c] || CAT_RGB.other; }
  function hexRgb(h) {
    if (!h) return null;
    var m = /^#?([0-9a-f]{6})$/i.exec(String(h));
    if (!m) return null;
    var n = parseInt(m[1], 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }

  // 3D5: procedural per-device face detail. Vendor accents (echo the 2D
  // UI9 face palette) tint the status LEDs.
  var VENDOR_RGB = {
    Dell:[0.0,0.49,0.72], HPE:[0.004,0.663,0.51], Cisco:[0.106,0.627,0.843],
    Arista:[0.176,0.357,0.667], Juniper:[0.518,0.694,0.208], NetApp:[0.0,0.404,0.773],
    Pure:[0.996,0.314,0.0], NVIDIA:[0.463,0.725,0.0], APC:[0.898,0.122,0.122],
    Eaton:[0.827,0.122,0.149], Lenovo:[0.886,0.0,0.0], Supermicro:[0.118,0.616,0.165]
  };
  function speedCol(e) {
    var b = e.bwUpBps || 0;
    if (b >= 1e11) return [0.49,0.18,0.63];   // 100G+ purple
    if (b >= 1e10) return [0.85,0.45,0.10];    // 10G orange
    return [0.20,0.42,0.70];                   // 1G blue
  }
  // Cold-face cell count comes from the shared data.faceSpec (the same
  // per-model numbers the 2D faces draw, per reference/device-faces.md S5),
  // capped so the small 3D face stays legible rather than a smear.
  function faceCells(e) {
    var fs = (NS.data && NS.data.faceSpec) ? NS.data.faceSpec(e) : null;
    var n = 0;
    if (fs) {
      if (fs.kind === 'switch')      n = fs.ports;
      else if (fs.kind === 'server') n = fs.bays;
      else if (fs.kind === 'nas')    n = fs.bays;
      else if (fs.kind === 'gpu')    n = 10;            // intake slats
      else if (fs.kind === 'ups')    n = 3;
      else if (fs.kind === 'pdu')    n = fs.outlets || 6;
    }
    return Math.max(0, Math.min(24, n || 0));
  }
  function faceSpec(e) {
    var cells = faceCells(e);
    switch (e.category) {
      case 'switch':
      case 'firewall': return { cells: cells, cellCol: speedCol(e),    led: [0.30,0.72,1.0] };  // ports (SC13)
      case 'server': return { cells: cells, cellCol: [0.06,0.07,0.08], led: [0.35,1.0,0.45] };  // drive bays
      case 'nas':    return { cells: cells, cellCol: [0.05,0.06,0.07], led: [0.35,1.0,0.45] };
      case 'gpu':    return { cells: cells, cellCol: [0.04,0.04,0.05], led: [0.55,0.90,0.20] }; // intake
      case 'ups':    return { cells: cells, cellCol: [0.10,0.09,0.05], led: [0.35,1.0,0.45] };
      case 'pdu':    return { cells: cells, cellCol: [0.07,0.07,0.09], led: null };             // outlets
      default:       return { cells: 0,     cellCol: null,             led: null };
    }
  }
  // Lay detail boxes (a port/bay row + status LEDs) on a device's front
  // (cold) face. `band` is the device box bounds incl. its protrusion.
  function pushDeviceFace(P, N, C, orient, band, by0, by1, e) {
    var spec = faceSpec(e), h = by1 - by0, d = 0.012;
    function faceBox(u0, u1, yMin, yMax, col) {
      if (orient === 'N')      pushBox(P,N,C, band.x0+(band.x1-band.x0)*u0, yMin, band.z1,   band.x0+(band.x1-band.x0)*u1, yMax, band.z1+d, col);
      else if (orient === 'S') pushBox(P,N,C, band.x0+(band.x1-band.x0)*u0, yMin, band.z0-d, band.x0+(band.x1-band.x0)*u1, yMax, band.z0,   col);
      else if (orient === 'E') pushBox(P,N,C, band.x0-d, yMin, band.z0+(band.z1-band.z0)*u0, band.x0,   yMax, band.z0+(band.z1-band.z0)*u1, col);
      else                     pushBox(P,N,C, band.x1,   yMin, band.z0+(band.z1-band.z0)*u0, band.x1+d, yMax, band.z0+(band.z1-band.z0)*u1, col);
    }
    if (spec.cells > 0 && spec.cellCol) {
      var n = spec.cells, step = 0.86 / n, cw = step * 0.62, my0 = by0 + h*0.30, my1 = by1 - h*0.30;
      for (var i = 0; i < n; i++) { var u0 = 0.08 + i*step; faceBox(u0, u0+cw, my0, my1, spec.cellCol); }
    }
    var led = (e.vendor && VENDOR_RGB[e.vendor]) || spec.led;
    if (led) {
      var ly0 = by1 - h*0.26, ly1 = by1 - h*0.06;
      faceBox(0.02, 0.045, ly0, ly1, led);
      faceBox(0.05, 0.075, ly0, ly1, led);
    }
  }

  // 3D12: a flat textured quad on the device's cold (open) face, carrying real
  // stencil art. Sits FLUSH on the chassis box front (tiny d to avoid z-fight) -
  // art devices skip the procedural cells, so there's nothing to float above and
  // the art reads as part of the device body rather than a detached plane that
  // gaps at grazing angles. `data` accumulates pos/nrm/uv per id. UVs:
  // s left->right, t bottom->top (textures upload UNPACK_FLIP_Y, so image-top ->
  // t=1 -> the high-U top edge). Per-orientation corner order keeps the art
  // upright + non-mirrored when viewed from outside the open face.
  function pushArtQuad(data, orient, band, by0, by1) {
    var d = 0.004, P = data.P, Nn = data.N, UV = data.UV, c, nrm;
    if (orient === 'N')      { var zN = band.z1 + d; c = [[band.x0,by0,zN],[band.x1,by0,zN],[band.x1,by1,zN],[band.x0,by1,zN]]; nrm = [0,0,1]; }
    else if (orient === 'S') { var zS = band.z0 - d; c = [[band.x1,by0,zS],[band.x0,by0,zS],[band.x0,by1,zS],[band.x1,by1,zS]]; nrm = [0,0,-1]; }
    else if (orient === 'E') { var xE = band.x0 - d; c = [[xE,by0,band.z1],[xE,by0,band.z0],[xE,by1,band.z0],[xE,by1,band.z1]]; nrm = [-1,0,0]; }
    else                     { var xW = band.x1 + d; c = [[xW,by0,band.z0],[xW,by0,band.z1],[xW,by1,band.z1],[xW,by1,band.z0]]; nrm = [1,0,0]; }
    var uv = [[0,0],[1,0],[1,1],[0,1]];   // bl, br, tr, tl
    function v(i) { P.push(c[i][0],c[i][1],c[i][2]); Nn.push(nrm[0],nrm[1],nrm[2]); UV.push(uv[i][0],uv[i][1]); }
    v(0); v(1); v(2); v(0); v(2); v(3);
  }

  // UI13: rear (power-side) detail on the device's BACK face - the rack is open
  // front AND back (F7), so the back is visible. Lays PSU-inlet / receptacle
  // boxes per data.rearSpec. Full rear data faces + rear art are UI17.
  function pushDeviceRearFace(P, N, C, orient, band, by0, by1, e) {
    var spec = NS.data.rearSpec(e); if (!spec || spec.kind === 'blank') return;
    var h = by1 - by0, d = 0.012, rcol = [0.02, 0.02, 0.03];
    function rearBox(u0, u1, yMin, yMax, col) {   // draw on the face OPPOSITE the open side
      if (orient === 'N')      pushBox(P,N,C, band.x0+(band.x1-band.x0)*u0, yMin, band.z0-d, band.x0+(band.x1-band.x0)*u1, yMax, band.z0,   col);
      else if (orient === 'S') pushBox(P,N,C, band.x0+(band.x1-band.x0)*u0, yMin, band.z1,   band.x0+(band.x1-band.x0)*u1, yMax, band.z1+d, col);
      else if (orient === 'E') pushBox(P,N,C, band.x1,   yMin, band.z0+(band.z1-band.z0)*u0, band.x1+d, yMax, band.z0+(band.z1-band.z0)*u1, col);
      else                     pushBox(P,N,C, band.x0-d, yMin, band.z0+(band.z1-band.z0)*u0, band.x0,   yMax, band.z0+(band.z1-band.z0)*u1, col);
    }
    if (spec.kind === 'psu') {
      var n = Math.min(spec.psus || 2, 6), step = 0.8 / n, cw = step * 0.6;
      for (var i = 0; i < n; i++) { var u0 = 0.1 + i * step; rearBox(u0, u0 + cw, by0 + h*0.42, by1 - h*0.18, rcol); }
      // UI17: a thin DATA I/O row low on the face - a few NIC cages (media
      // colour) + a distinct green BMC/mgmt port. Keeps the 3D rear legible
      // when zoomed without faking per-port precision.
      if (spec.data) {
        var dd = spec.data, ncol = NIC_RGB[dd.nicType] || NIC_RGB.rj45;
        var dy0 = by0 + h*0.14, dy1 = by0 + h*0.34;
        var dn = Math.min(dd.host || dd.nics || 0, 6), ds = 0.58 / Math.max(dn, 1), dw = ds * 0.55;
        for (var di = 0; di < dn; di++) { var du = 0.12 + di * ds; rearBox(du, du + dw, dy0, dy1, ncol); }
        if (dd.mgmt) rearBox(0.80, 0.87, dy0, dy1, [0.37, 1.0, 0.37]);
      }
    } else {   // ups / pdu output receptacle bank
      var tot = Math.min((spec.c13 || 0) + (spec.c19 || 0), 18), st = 0.84 / tot, rw = st * 0.55;
      for (var k = 0; k < tot; k++) { var x0 = 0.08 + k * st; rearBox(x0, x0 + rw, by0 + h*0.3, by1 - h*0.3, rcol); }
    }
  }
  // Rear NIC cage colours by media (mirror ui.js portColorFor): 1G rj45 blue,
  // 25G sfp28 teal, 40/100G qsfp purple.
  var NIC_RGB = { rj45: [0.23, 0.65, 0.89], sfp28: [0.27, 0.70, 0.62], 'sfp+': [1.0, 0.62, 0.25], qsfp: [0.63, 0.44, 0.82], qsfp28: [0.63, 0.44, 0.82] };

  // UI14 (3D): rear power cabling - one amber run per device PSU, from the
  // device's rear PSU inlet down a side-edge raceway to the rack PDU. Mirrors
  // the 2D back-of-rack rule (src/ui.js `rackCableOverlay`): cables exist ONLY
  // when the rack has a PDU AND at least one other device; each starts AND ends
  // on real equipment (device PSU -> a PDU outlet); endpoints are rack-level
  // (the teaching point is "enough PDU outlets?", not per-receptacle precision).
  // Front/network cabling is intentionally NOT drawn (matches the 2D redesign).
  // Drawn on the rack's REAR plane (the face OPPOSITE the open/cold side, same
  // side as pushDeviceRearFace), nudged a hair outside it so it reads from the
  // back. Reuses pushPipe so runs look like round managed bundles, not flat bars.
  var POWER_CAB = [0.83, 0.60, 0.23];   // amber, matches the 2D #d39a3a
  function rearHash(seed) {             // stable [0,1) so a room resize doesn't reshuffle cables
    var hh = 2166136261;
    for (var i = 0; i < seed.length; i++) { hh ^= seed.charCodeAt(i); hh = Math.imul(hh, 16777619); }
    return ((hh >>> 0) % 100000) / 100000;
  }
  function pushRearCables(P, N, C, devs, pdu, o, x0, z0, x1, z1) {
    if (!devs.length || !pdu) return;             // need equipment AND a PDU to cable to
    var zAxis = (o === 'N' || o === 'S');         // access axis: width runs along X (N/S) or Z (E/W)
    var r = 0.008, seg = 5;
    var wlo = zAxis ? x0 : z0, whi = zAxis ? x1 : z1, wspan = whi - wlo;
    // rear plane = the face OPPOSITE the open side (see pushDeviceRearFace):
    //   N -> z0, S -> z1, E -> x1, W -> x0; outSign points behind the rack.
    var planeBase, outSign;
    if (o === 'N')      { planeBase = z0; outSign = -1; }
    else if (o === 'S') { planeBase = z1; outSign =  1; }
    else if (o === 'E') { planeBase = x1; outSign =  1; }
    else                { planeBase = x0; outSign = -1; }
    function yCenter(d) { return (d.u + d.span / 2) * UNIT_H; }
    // World point on the rear plane: t in [0,1] across the width; depth bundles
    // each cable a touch farther out so a stack reads as a raceway, not one bar.
    function pt(t, y, depth) {
      var w = wlo + t * wspan, plane = planeBase + outSign * depth;
      return zAxis ? [w, y, plane] : [plane, y, w];
    }
    // UI18: a cable manager in the rack tidies the run - the raceway collapses
    // to one tight lane and the PDU landings cluster, instead of fanning out.
    var tidy = devs.some(function (d) { return d.e && d.e.category === 'cablemgmt'; });
    if (pdu.rail) {
      // R6: a PDU on a side rail: each PSU's cable runs across the back to
      // the rail at its own device's height.
      var tRail = (pdu.w - wlo) / wspan, ln = 0;
      devs.forEach(function (d) {
        if (d.e && (d.e.category === 'cablemgmt' || d.e.category === 'pdu')) return;
        var spec = NS.data.rearSpec(d.e);
        var cnt = spec && spec.kind === 'psu' ? Math.min(spec.psus || 2, 4) : 1;
        for (var c = 0; c < cnt; c++) {
          var y = yCenter(d) + (c - (cnt - 1) / 2) * UNIT_H * 0.25;
          var depth = 0.025 + (ln++ % 6) * 0.004;
          var a = pt(0.25 + rearHash(d.cid + 'a' + c) * 0.5, y, depth), b = pt(tRail, y, depth);
          pushPipe(P,N,C, a[0],a[1],a[2], b[0],b[1],b[2], r, seg, POWER_CAB);
        }
      });
      return;
    }
    var yPdu = yCenter(pdu), lane = 0, off = 0.025, raceBase = 0.06;
    devs.forEach(function (d) {
      if (d === pdu || (d.e && d.e.category === 'cablemgmt')) return;   // PDU is the hub; managers carry no power
      var spec = NS.data.rearSpec(d.e);
      var cnt = spec && spec.kind === 'psu' ? Math.min(spec.psus || 2, 4) : 1;   // one feed per PSU (UPS = 1)
      var y = yCenter(d);
      for (var c = 0; c < cnt; c++) {
        var devT  = raceBase + 0.10 + rearHash(d.cid + 'a' + c) * (tidy ? 0.12 : 0.34);   // PSU inlet (left-ish)
        var pduT  = tidy ? (raceBase + 0.02 + (lane % 4) * 0.012)                          // tidy column at PDU
                         : (raceBase + rearHash(d.cid + 'b' + c) * (1 - 2 * raceBase));    // or a spread outlet
        var raceT = tidy ? (raceBase + ((lane % 3) - 1) * 0.006)                           // one bundled lane
                         : (raceBase + (lane % 5) * 0.012);
        var depth = off + (lane % 6) * 0.004;
        lane++;
        var pDev = pt(devT, y, depth), pR0 = pt(raceT, y, depth),
            pR1 = pt(raceT, yPdu, depth), pPdu = pt(pduT, yPdu, depth);
        pushPipe(P,N,C, pDev[0],pDev[1],pDev[2], pR0[0],pR0[1],pR0[2], r, seg, POWER_CAB);   // device -> raceway
        pushPipe(P,N,C, pR0[0],pR0[1],pR0[2], pR1[0],pR1[1],pR1[2], r, seg, POWER_CAB);      // raceway riser
        pushPipe(P,N,C, pR1[0],pR1[1],pR1[2], pPdu[0],pPdu[1],pPdu[2], r, seg, POWER_CAB);   // raceway -> PDU
      }
    });
  }

  // ── tiny mat4 (column-major) ──────────────────────────────────────────
  function perspective(fovy, aspect, near, far) {
    var f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
    return [f / aspect,0,0,0, 0,f,0,0, 0,0,(far+near)*nf,-1, 0,0,2*far*near*nf,0];
  }
  function lookAt(e, c, up) {
    var z0=e[0]-c[0], z1=e[1]-c[1], z2=e[2]-c[2];
    var zl=1/(Math.hypot(z0,z1,z2)||1); z0*=zl; z1*=zl; z2*=zl;
    var x0=up[1]*z2-up[2]*z1, x1=up[2]*z0-up[0]*z2, x2=up[0]*z1-up[1]*z0;
    var xl=Math.hypot(x0,x1,x2); xl = xl ? 1/xl : 0; x0*=xl; x1*=xl; x2*=xl;
    var y0=z1*x2-z2*x1, y1=z2*x0-z0*x2, y2=z0*x1-z1*x0;
    return [x0,y0,z0,0, x1,y1,z1,0, x2,y2,z2,0,
      -(x0*e[0]+x1*e[1]+x2*e[2]), -(y0*e[0]+y1*e[1]+y2*e[2]), -(z0*e[0]+z1*e[1]+z2*e[2]), 1];
  }
  function mul(a, b) {
    var o = new Array(16);
    for (var c = 0; c < 4; c++) for (var r = 0; r < 4; r++) {
      o[c*4+r] = a[r]*b[c*4] + a[4+r]*b[c*4+1] + a[8+r]*b[c*4+2] + a[12+r]*b[c*4+3];
    }
    return o;
  }

  // ── geometry: append an axis-aligned box (24 verts of flat-shaded tris) ─
  function pushBox(P, N, C, x0,y0,z0, x1,y1,z1, col) {
    var v = [[x0,y0,z0],[x1,y0,z0],[x1,y1,z0],[x0,y1,z0],[x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1]];
    var faces = [
      {i:[0,2,1,0,3,2], n:[0,0,-1]}, {i:[4,5,6,4,6,7], n:[0,0,1]},
      {i:[4,7,3,4,3,0], n:[-1,0,0]}, {i:[1,2,6,1,6,5], n:[1,0,0]},
      {i:[4,0,1,4,1,5], n:[0,-1,0]}, {i:[3,7,6,3,6,2], n:[0,1,0]}
    ];
    for (var f = 0; f < 6; f++) {
      var fa = faces[f];
      for (var k = 0; k < 6; k++) {
        var c = v[fa.i[k]];
        P.push(c[0],c[1],c[2]); N.push(fa.n[0],fa.n[1],fa.n[2]); C.push(col[0],col[1],col[2]);
      }
    }
  }

  // A horizontal cell quad (normal up) with a colour at each of its four
  // corners; the rasterizer interpolates between them, so a grid of these
  // reads as a smooth gradient instead of flat blocks. Corner order:
  // c0=(x,z) c1=(x+1,z) c2=(x+1,z+1) c3=(x,z+1).
  function pushHeatQuad(P, N, C, x, z, y, c0, c1, c2, c3, sz, sz2) {
    var d = sz || 1, e = (sz2 != null) ? sz2 : d;     // CFG3: a cell's width and depth in units
    function v(px, pz, c) { P.push(px, y, pz); N.push(0,1,0); C.push(c[0],c[1],c[2]); }
    v(x,z,c0); v(x+d,z,c1); v(x+d,z+e,c2);
    v(x,z,c0); v(x+d,z+e,c2); v(x,z+e,c3);
  }

  // A flat horizontal rectangle (normal up) at height y - used for floor
  // grid lines.
  function pushFlatRect(P, N, C, x0, z0, x1, z1, y, col) {
    function v(x, z) { P.push(x, y, z); N.push(0,1,0); C.push(col[0],col[1],col[2]); }
    v(x0,z0); v(x1,z0); v(x1,z1); v(x0,z0); v(x1,z1); v(x0,z1);
  }

  // A vertical low-poly cylinder (disc) centered at (cx,cz), y in
  // [yBot,yTop] - used for round ceiling diffusers. Flat-shaded; cull is
  // off so winding doesn't matter.
  function pushCylinder(P, N, C, cx, cz, yBot, yTop, r, segs, col) {
    function v(x, y, z, nx, ny, nz) { P.push(x,y,z); N.push(nx,ny,nz); C.push(col[0],col[1],col[2]); }
    for (var i = 0; i < segs; i++) {
      var a0 = i/segs*6.2831853, a1 = (i+1)/segs*6.2831853;
      var x0 = cx+r*Math.cos(a0), z0 = cz+r*Math.sin(a0), x1 = cx+r*Math.cos(a1), z1 = cz+r*Math.sin(a1);
      var nx = Math.cos((a0+a1)*0.5), nz = Math.sin((a0+a1)*0.5);
      v(x0,yBot,z0,nx,0,nz); v(x1,yBot,z1,nx,0,nz); v(x1,yTop,z1,nx,0,nz);   // side
      v(x0,yBot,z0,nx,0,nz); v(x1,yTop,z1,nx,0,nz); v(x0,yTop,z0,nx,0,nz);
      v(cx,yTop,cz,0,1,0);  v(x0,yTop,z0,0,1,0);  v(x1,yTop,z1,0,1,0);        // top cap
      v(cx,yBot,cz,0,-1,0); v(x1,yBot,z1,0,-1,0); v(x0,yBot,z0,0,-1,0);       // bottom cap
    }
  }

  // A hollow square outline (four thin bars) in the X/Z plane between
  // [x0,z0]..[x1,z1], spanning y0..y1, bar thickness t - used for the
  // concentric louver vanes of a ceiling diffuser.
  function pushSquareRing(P, N, C, x0, z0, x1, z1, y0, y1, t, col) {
    pushBox(P,N,C, x0,y0,z0,    x1,y1,z0+t, col);   // near edge
    pushBox(P,N,C, x0,y0,z1-t,  x1,y1,z1,   col);   // far edge
    pushBox(P,N,C, x0,y0,z0,    x0+t,y1,z1, col);   // left edge
    pushBox(P,N,C, x1-t,y0,z0,  x1,y1,z1,   col);   // right edge
  }

  // A round, capped pipe (cylinder) between two arbitrary points - used for
  // the connection cable runs so they read as round conduit, not square bars.
  // Cull is off, so winding doesn't matter; radial normals on the sides give
  // a rounded shade, flat caps close the ends (a small overlap at elbows hides
  // the joint).
  function pushPipe(P, N, C, x0, y0, z0, x1, y1, z1, r, segs, col) {
    var ax = x1 - x0, ay = y1 - y0, az = z1 - z0;
    var L = Math.hypot(ax, ay, az); if (L < 1e-6) return;
    var dx = ax / L, dy = ay / L, dz = az / L;
    // pick a reference not parallel to the axis, then build basis u,v
    var refx = (Math.abs(dy) < 0.99) ? 0 : 1, refy = (Math.abs(dy) < 0.99) ? 1 : 0;
    var ux = dy*0 - dz*refy, uy = dz*refx - dx*0, uz = dx*refy - dy*refx;
    var ul = Math.hypot(ux, uy, uz) || 1; ux /= ul; uy /= ul; uz /= ul;
    var vx = dy*uz - dz*uy, vy = dz*ux - dx*uz, vz = dx*uy - dy*ux;
    function dir(i) { var a = i / segs * 6.2831853, c = Math.cos(a), s = Math.sin(a);
      return [ux*c + vx*s, uy*c + vy*s, uz*c + vz*s]; }
    function vtx(px, py, pz, nx, ny, nz) { P.push(px,py,pz); N.push(nx,ny,nz); C.push(col[0],col[1],col[2]); }
    for (var i = 0; i < segs; i++) {
      var d0 = dir(i), d1 = dir(i+1);
      var a0x=x0+r*d0[0],a0y=y0+r*d0[1],a0z=z0+r*d0[2], a1x=x0+r*d1[0],a1y=y0+r*d1[1],a1z=z0+r*d1[2];
      var b0x=x1+r*d0[0],b0y=y1+r*d0[1],b0z=z1+r*d0[2], b1x=x1+r*d1[0],b1y=y1+r*d1[1],b1z=z1+r*d1[2];
      vtx(a0x,a0y,a0z, d0[0],d0[1],d0[2]); vtx(a1x,a1y,a1z, d1[0],d1[1],d1[2]); vtx(b1x,b1y,b1z, d1[0],d1[1],d1[2]);  // side
      vtx(a0x,a0y,a0z, d0[0],d0[1],d0[2]); vtx(b1x,b1y,b1z, d1[0],d1[1],d1[2]); vtx(b0x,b0y,b0z, d0[0],d0[1],d0[2]);
      vtx(x0,y0,z0, -dx,-dy,-dz); vtx(a1x,a1y,a1z, -dx,-dy,-dz); vtx(a0x,a0y,a0z, -dx,-dy,-dz);                       // cap p0
      vtx(x1,y1,z1,  dx, dy, dz); vtx(b0x,b0y,b0z,  dx, dy, dz); vtx(b1x,b1y,b1z,  dx, dy, dz);                       // cap p1
    }
  }

  // A low-poly UV sphere centered at (cx,cy,cz) - dropped at pipe junctions
  // so elbows / tees read as a rounded fitting instead of two flat-capped
  // cylinders clipping into each other.
  function pushSphere(P, N, C, cx, cy, cz, r, segs, col) {
    var lon = segs * 2;
    function nrm(th, ph) { var st = Math.sin(th); return [st * Math.cos(ph), Math.cos(th), st * Math.sin(ph)]; }
    function vtx(n) { P.push(cx + r*n[0], cy + r*n[1], cz + r*n[2]); N.push(n[0], n[1], n[2]); C.push(col[0], col[1], col[2]); }
    for (var i = 0; i < segs; i++) {
      var th0 = i / segs * Math.PI, th1 = (i + 1) / segs * Math.PI;
      for (var j = 0; j < lon; j++) {
        var ph0 = j / lon * 6.2831853, ph1 = (j + 1) / lon * 6.2831853;
        var p00 = nrm(th0, ph0), p01 = nrm(th0, ph1), p10 = nrm(th1, ph0), p11 = nrm(th1, ph1);
        vtx(p00); vtx(p10); vtx(p11);
        vtx(p00); vtx(p11); vtx(p01);
      }
    }
  }

  // A rack as an open-front shell: rack-colour top + bottom + three side
  // walls (the cold/front face is left open) wrapped around a dark recessed
  // interior, so EMPTY U slots read as an open bay rather than a solid face.
  // `open` is the side left open: '+z' | '-z' | '+x' | '-x'.
  function pushOpenRack(P, N, C, x0, z0, x1, z1, rh, open, frameCol) {
    var w = 0.04;
    // A real rack is a frame: top, bottom, and the two SIDE panels - the front
    // AND back are BOTH open. The open axis (z for N/S, x for E/W) is the
    // access axis, so both faces on it stay open; the panels are the two faces
    // on the other axis. No back wall and NO interior fill - equipment boxes
    // (inset a little from front and back) fill occupied U's, and empty U's are
    // open straight through, so a viewer can see through the rack.
    var zAxis = (open === '+z' || open === '-z');
    pushBox(P,N,C, x0,rh-w,z0, x1,rh,z1, frameCol);   // top
    pushBox(P,N,C, x0,0,z0,    x1,w,z1,   frameCol);   // bottom
    if (zAxis) {                                       // front+back open along z; side panels on x
      pushBox(P,N,C, x0,0,z0,   x0+w,rh,z1, frameCol);   // left side panel (-x)
      pushBox(P,N,C, x1-w,0,z0, x1,rh,z1,   frameCol);   // right side panel (+x)
    } else {                                           // front+back open along x; side panels on z
      pushBox(P,N,C, x0,0,z0,   x1,rh,z0+w, frameCol);   // side panel (-z)
      pushBox(P,N,C, x0,0,z1-w, x1,rh,z1,   frameCol);   // side panel (+z)
    }
  }

  // Hot-side direction for a rack orientation, in (dx,dz) tile units.
  function hotDir(o) {
    switch (o) { case 'S': return [0,1]; case 'E': return [1,0]; case 'W': return [-1,0]; default: return [0,-1]; }
  }

  // E22: an in-row cooler's box in world units (2 ft each). CFG3: its body
  // (its own width and depth) from room.inrowBodyRect, `ts` units an inch.
  // `c` is the real state's cooler, gridCell in inches.
  function inrowBox(c, ts) {
    var b = NS.room.inrowBodyRect(c);
    return { x0: b[0] * ts, x1: b[2] * ts, z0: b[1] * ts, z1: b[3] * ts };
  }
  // A rack's body box in world units: worldState's `_box` (CFG3, its
  // model's real size), else the anchor tile and half a tile into the hot
  // side (a state already in 2 ft units).
  function rackWorldBox(r) {
    if (r._box) return r._box;
    var gx = r.gridCell[0], gy = r.gridCell[1], hd = hotDir(r.orientation);
    return { x0: gx + (hd[0] < 0 ? -0.5 : 0), x1: gx + 1 + (hd[0] > 0 ? 0.5 : 0),
             z0: gy + (hd[1] < 0 ? -0.5 : 0), z1: gy + 1 + (hd[1] > 0 ? 0.5 : 0) };
  }
  // The real state's in-row coolers (worldState keeps them in `_src`).
  function inrowCoolers(st) {
    return ((st._src || st).coolSources || []).filter(function (c) { return c.kind === 'inrow'; });
  }

  // CFG2/CFG3: the scene is built in 2 ft units (the unit every height and
  // size here is tuned in), and the floor is 1 inch tiles, so this gives a
  // copy of the state laid out in those units (`_ts`, 1/24 of a unit an
  // inch): each rack carries its body box (`_box`, its model's real size),
  // each cooling unit and ISP box its corner (a 24 in square is one unit),
  // the outer doors are converted (`_doors`, `_dw` wide), the interior walls
  // become straight runs (`len`) plus one record per door, and the blocked
  // floor and the heat field are read from the real state (`_src`).
  function worldState(st) {
    if (!st || st._src || !NS.room) return st;
    var RM = NS.room, ts = 1 / 24;
    function copy(o) { var c = {}; for (var key in o) if (Object.prototype.hasOwnProperty.call(o, key)) c[key] = o[key]; return c; }
    function box(b) { return { x0: b[0] * ts, z0: b[1] * ts, x1: b[2] * ts, z1: b[3] * ts }; }
    var w = copy(st);
    w._src = st; w._ts = ts; w._dw = RM.GEOM.DOOR_IN * ts;
    w.widthTiles = st.widthTiles * ts; w.heightTiles = st.heightTiles * ts;
    w.racks = (st.racks || []).map(function (r) {
      var c = copy(r);
      c._box = box(RM.rackBodyRect(r, st));
      c.gridCell = [c._box.x0, c._box.z0];
      return c;
    });
    function onSquare(o) { var c = copy(o); c.gridCell = [o.gridCell[0] * ts, o.gridCell[1] * ts]; return c; }
    w.coolSources = (st.coolSources || []).map(onSquare);
    w.uplinks = (st.uplinks || []).map(onSquare);
    w.raceways = (st.raceways || []).map(function (r) {   // N10
      var c = copy(r);
      c._box = box(RM.racewayRect(r));
      return c;
    });
    w._doors = RM.perimeterDoors(st).map(function (d) { return { wall: d.wall, pos: d.pos * ts, flip: d.flip }; });
    // W5: each outer wall as runs of one type, in world units.
    w._perimRuns = {};
    if (RM.perimeterRuns) ['n', 's', 'e', 'w'].forEach(function (sd) {
      w._perimRuns[sd] = RM.perimeterRuns(st, sd).map(function (r) { return { a: r.a * ts, len: r.len * ts, type: r.type }; });
    });
    w.door = w._doors[0] || null; w.extraDoors = w._doors.slice(1);
    w.walls = RM.wallRuns(st).map(function (r) {
      return { o: r.o, x: r.x * ts, y: r.y * ts, len: r.len * ts, type: r.type };
    }).concat((st.walls || []).filter(function (wl) {
      return wl.door && RM.edgeValid(st, wl.o, wl.x, wl.y);
    }).map(function (wl) {
      return { o: wl.o, x: wl.x * ts, y: wl.y * ts, door: true, doorFlip: wl.doorFlip, type: wl.type };
    }));
    return w;
  }
  // CFG2: the blocked-tile mask of the real state, its size, and the world
  // size of one of its tiles.
  function blockedGrid(st) {
    var src = st._src || st, W = src.widthTiles, H = src.heightTiles;
    return { W: W, H: H, ts: st._ts || 1,
             blk: (NS.engine && NS.engine.blockedMask) ? NS.engine.blockedMask(src, W, H) : null };
  }

  // Ceiling sits above the tallest rack so the room encloses the racks and
  // overhead diffusers hang from a real ceiling height (not buried in the
  // racks). 48U rack = 2.4 tall -> ceiling ~3.0.
  function roomCeilH(st) {
    var m = 0, rk = st.racks || [];
    for (var i = 0; i < rk.length; i++) m = Math.max(m, (rk[i].rackUnits || 48) * UNIT_H);
    return Math.max(1.0, m + 0.6);
  }

  // N10: a raceway's look from its catalog row: 'ladder', 'basket' or 'fiber'.
  function racewayLookOf(rw, st) {
    var e = (rw.cid && NS.data) ? NS.data.getEntry(rw.cid, st.customCatalog) : null, ab = (e && e.abilities) || [];
    return ab.indexOf('fiber') >= 0 ? 'fiber' : ab.indexOf('basket') >= 0 ? 'basket' : 'ladder';
  }
  // N10: one raceway in world units, its rungs (or tray floor) topping out at
  // yTop. A ladder rack is two side rails with a rung every 9 in; a wire
  // basket tray is 2 in deep zinc wire, a cross wire every 4 in; a fiber
  // raceway is a yellow channel.
  function pushRaceway(P, N, C, rw, look, yTop) {
    var b = rw._box;
    if (!b) return;
    var alongX = rw.o !== 'v';
    var A0 = alongX ? b.x0 : b.z0, A1 = alongX ? b.x1 : b.z1;
    var C0 = alongX ? b.z0 : b.x0, C1 = alongX ? b.z1 : b.x1;
    function seg(a0, a1, c0, c1, y0, y1, col) {
      if (alongX) pushBox(P, N, C, a0, y0, c0, a1, y1, c1, col);
      else        pushBox(P, N, C, c0, y0, a0, c1, y1, a1, col);
    }
    var len = A1 - A0, k, s;
    if (look === 'fiber') {
      var yel = [0.96, 0.78, 0.12], ft = 0.012, fh = 0.125;
      seg(A0, A1, C0, C1, yTop - ft, yTop, yel);
      seg(A0, A1, C0, C0 + ft, yTop - ft, yTop + fh, yel);
      seg(A0, A1, C1 - ft, C1, yTop - ft, yTop + fh, yel);
    } else if (look === 'basket') {
      var zn = [0.74, 0.76, 0.78], wt = 0.009, hb = 2 / 24, bs = 4 / 24;
      for (k = 1; k <= 3; k++) {
        var cc = C0 + (C1 - C0) * k / 4;
        seg(A0, A1, cc - wt / 2, cc + wt / 2, yTop - wt, yTop, zn);
      }
      seg(A0, A1, C0, C0 + wt, yTop + hb - wt, yTop + hb, zn);
      seg(A0, A1, C1 - wt, C1, yTop + hb - wt, yTop + hb, zn);
      for (s = A0 + bs / 2; s < A1; s += bs) {
        seg(s - wt / 2, s + wt / 2, C0, C1, yTop - wt, yTop, zn);
        seg(s - wt / 2, s + wt / 2, C0, C0 + wt, yTop - wt, yTop + hb, zn);
        seg(s - wt / 2, s + wt / 2, C1 - wt, C1, yTop - wt, yTop + hb, zn);
      }
    } else {
      var rail = [0.40, 0.41, 0.43], rt = 0.02, rh = 1.5 / 24, rs = 9 / 24;
      seg(A0, A1, C0, C0 + rt, yTop - rh / 2, yTop + rh / 2, rail);
      seg(A0, A1, C1 - rt, C1, yTop - rh / 2, yTop + rh / 2, rail);
      var n = Math.max(1, Math.floor(len / rs)), off = (len - (n - 1) * rs) / 2;
      for (k = 0; k < n; k++) {
        s = A0 + off + k * rs;
        seg(s - 0.01, s + 0.01, C0 + rt, C1 - rt, yTop - 0.02, yTop, rail);
      }
    }
  }

  // Pack pushed arrays into a mesh-arrays object with one uniform alpha.
  function meshArrays(P, N, C, alphaVal) {
    var count = P.length / 3, A = new Float32Array(count);
    for (var i = 0; i < count; i++) A[i] = alphaVal;
    return { pos: new Float32Array(P), nrm: new Float32Array(N), col: new Float32Array(C), alpha: A, count: count };
  }

  // STATIC geometry, built once per open. Returns SEPARATE meshes so the
  // 3D9 camera-fade can drop occluding structure to 25% without rebuilding:
  //   content - racks (frame + device plates + faces) + the door leaf/arc
  //   floor   - dark base + tile grid
  //   walls   - the four perimeter walls, one mesh each (n/s/e/w)
  //   ceil    - overhead cable-tray beams
  // Layer overlays (heat/cooling/connections) are separate lazily-built
  // meshes so toggling a layer never rebuilds any of this.
  function buildStatic(st) {
    var P = [], N = [], C = [];   // content (racks + door)
    artQuadData = {};             // 3D12: per-id textured face-quad geometry
    var W = st.widthTiles, H = st.heightTiles, ceilH = roomCeilH(st);

    // floor (dark base) + tile grid (match the 2D overhead grid)
    var fP = [], fN = [], fC = [];
    pushBox(fP,fN,fC, 0,-0.06,0, W,0,H, [0.10, 0.12, 0.13]);
    var GL = [0.22, 0.26, 0.29], gt = 0.012, gyy = 0.003;
    var bg = blockedGrid(st), TS = bg.ts, GS = st._src ? 12 : 1;   // CFG3: a line every foot, as in 2D
    for (var gx2 = 0; gx2 <= bg.W; gx2 += GS) pushFlatRect(fP,fN,fC, gx2*TS-gt, 0, gx2*TS+gt, H, gyy, GL);
    for (var gz2 = 0; gz2 <= bg.H; gz2 += GS) pushFlatRect(fP,fN,fC, 0, gz2*TS-gt, W, gz2*TS+gt, gyy, GL);

    // Walls: the four outer walls split around every door (W3) and built in
    // their type (W2), plus the interior walls (W1). Each piece joins the
    // side group it faces, so the 3D9 camera fade treats it like that outer
    // wall; glass panes go in one translucent mesh drawn after the scene.
    var RM = NS.room;
    var doors = st._doors ? st._doors : RM.perimeterDoors ? RM.perimeterDoors(st)
              : [(RM.effectiveDoor ? RM.effectiveDoor(st) : (st.door || { wall:'s', pos:Math.floor(W/2) }))];
    // 3D15: painted drywall, concrete block, an aluminum glass frame, dark
    // cage posts with galvanized wire.
    var wcol = [0.74,0.72,0.68], bcol = [0.58,0.58,0.56], mcol = [0.66,0.68,0.70], ccol = [0.20,0.21,0.22];
    var MORTAR = [0.40,0.40,0.38], BASE = [0.20,0.20,0.21], BASE_H = 0.10, WIRE = [0.62,0.64,0.64];
    var SHINE = [0.95,0.98,1.0], JP = 0.01;
    var DW = st._dw || 1;                            // CFG3: a door's width in units (36 in)
    var grp = { n: { p: [], n: [], c: [] }, s: { p: [], n: [], c: [] },
                e: { p: [], n: [], c: [] }, w: { p: [], n: [], c: [] } };
    var gP = [], gN = [], gC = [], GLASS = [0.55, 0.78, 0.92];
    // F26: blocked (non-floor) tiles get a dark cap over the floor grid and a
    // wall along each edge they share with floor, named for the perimeter
    // wall that faces the same way (floor to its south = like the north
    // wall). F48: each fades on its own plane, only when the eye is on its
    // blocked side (see render), so seen from the floor it stays solid.
    var inner = { n: [], s: [], e: [], w: [] };
    // CFG2: tile indexes are the real state's; positions scale by TS.
    var blk = bg.blk, BW = bg.W, BH = bg.H;
    if (blk) {
      var floorAt = function (x, z) { return x >= 0 && z >= 0 && x < BW && z < BH && !blk[z * BW + x]; };
      var blkAt = function (x, z) { return x >= 0 && z >= 0 && x < BW && z < BH && !!blk[z * BW + x]; };
      // CFG3: one cap per blocked rectangle, one wall per straight run.
      RM.blockedRects(st._src || st).forEach(function (b) {
        pushFlatRect(fP,fN,fC, b[0] * TS, b[1] * TS, b[2] * TS, b[3] * TS, 0.006, [0.05, 0.05, 0.06]);
      });
      var qx, qz, qs;
      for (qz = 0; qz < BH; qz++) {
        for (qx = 0; qx < BW; qx++) {                       // floor to the south: like the north wall
          if (!(blkAt(qx, qz) && floorAt(qx, qz + 1))) continue;
          for (qs = qx; qx < BW && blkAt(qx, qz) && floorAt(qx, qz + 1); qx++) { /* extend */ }
          inner.n.push([qs * TS, (qz + 1) * TS - WALL_T, qx * TS, (qz + 1) * TS]);
        }
        for (qx = 0; qx < BW; qx++) {                       // floor to the north
          if (!(blkAt(qx, qz) && floorAt(qx, qz - 1))) continue;
          for (qs = qx; qx < BW && blkAt(qx, qz) && floorAt(qx, qz - 1); qx++) { /* extend */ }
          inner.s.push([qs * TS, qz * TS, qx * TS, qz * TS + WALL_T]);
        }
      }
      for (qx = 0; qx < BW; qx++) {
        for (qz = 0; qz < BH; qz++) {                       // floor to the east: like the west wall
          if (!(blkAt(qx, qz) && floorAt(qx + 1, qz))) continue;
          for (qs = qz; qz < BH && blkAt(qx, qz) && floorAt(qx + 1, qz); qz++) { /* extend */ }
          inner.w.push([(qx + 1) * TS - WALL_T, qs * TS, (qx + 1) * TS, qz * TS]);
        }
        for (qz = 0; qz < BH; qz++) {                       // floor to the west
          if (!(blkAt(qx, qz) && floorAt(qx - 1, qz))) continue;
          for (qs = qz; qz < BH && blkAt(qx, qz) && floorAt(qx - 1, qz); qz++) { /* extend */ }
          inner.e.push([qx * TS, qs * TS, qx * TS + WALL_T, qz * TS]);
        }
      }
    }
    // One straight, full-height wall piece from (x0, z0) to (x1, z1) on the
    // floor plan, of wall type `t`, into side group `g`. `alongX` says which
    // way it runs. 3D15: each type looks like its material. Drywall is
    // painted board with a dark cove base; block is concrete masonry with its
    // mortar joints in running bond; glass is a pane in an aluminum frame, a
    // mullion every 4 ft and two highlight streaks a pane; a cage is square
    // wire mesh on dark posts every 4 ft. Joints and trim stand JP off both
    // faces so they never fight the face for depth.
    function pushStrip(G, alongX, x0, z0, x1, z1, a0, a1, y0, y1, col) {
      if (alongX) pushBox(G.p,G.n,G.c, a0,y0,z0 - JP, a1,y1,z1 + JP, col);
      else        pushBox(G.p,G.n,G.c, x0 - JP,y0,a0, x1 + JP,y1,a1, col);
    }
    // A slanted highlight band on a glass pane, both faces: its foot runs
    // from a0 to a1 at height yb, and it leans `d` along the wall by yt.
    function pushStreak(alongX, mid, a0, a1, d, yb, yt) {
      [[mid + 0.012, 1], [mid - 0.012, -1]].forEach(function (f) {
        var q = [[a0, yb], [a1, yb], [a1 + d, yt], [a0, yb], [a1 + d, yt], [a0 + d, yt]];
        q.forEach(function (v) {
          if (alongX) { gP.push(v[0], v[1], f[0]); gN.push(0, 0, f[1]); }
          else        { gP.push(f[0], v[1], v[0]); gN.push(f[1], 0, 0); }
          gC.push(SHINE[0], SHINE[1], SHINE[2]);
        });
      });
    }
    function pushWallPiece(g, t, x0, z0, x1, z1, alongX) {
      var G = grp[g], s0 = alongX ? x0 : z0, s1 = alongX ? x1 : z1, len = s1 - s0;
      var mx = (x0 + x1) / 2, mz = (z0 + z1) / 2, mid = alongX ? mz : mx, i, a;
      if (t === 'block') {
        pushBox(G.p,G.n,G.c, x0,0,z0, x1,ceilH,z1, bcol);
        var nc = Math.max(4, Math.round(ceilH / 0.25)), ch = ceilH / nc, bl = 2 * ch, jt = 0.008;
        for (i = 1; i < nc; i++) pushStrip(G, alongX, x0, z0, x1, z1, s0, s1, i * ch - jt, i * ch + jt, MORTAR);
        for (i = 0; i < nc; i++) {                         // head joints, staggered a half block
          var off = (i % 2) ? bl / 2 : 0;
          for (a = Math.ceil((s0 - off) / bl) * bl + off; a < s1 - jt; a += bl) {
            if (a > s0 + jt) pushStrip(G, alongX, x0, z0, x1, z1, a - jt, a + jt, i * ch, (i + 1) * ch, MORTAR);
          }
        }
        return;
      }
      if (t !== 'glass' && t !== 'cage') {                 // drywall
        pushBox(G.p,G.n,G.c, x0,0,z0, x1,ceilH,z1, wcol);
        pushStrip(G, alongX, x0, z0, x1, z1, s0, s1, 0, BASE_H, BASE);
        return;
      }
      var panels = Math.max(1, Math.round(len / 2)), pw = len / panels, fr = 0.05;
      var fcol = (t === 'glass') ? mcol : ccol;
      for (i = 0; i <= panels; i++) {                      // a mullion or post every 4 ft
        a = s0 + pw * i;
        if (alongX) pushBox(G.p,G.n,G.c, a - fr / 2,0,z0, a + fr / 2,ceilH,z1, fcol);
        else        pushBox(G.p,G.n,G.c, x0,0,a - fr / 2, x1,ceilH,a + fr / 2, fcol);
      }
      var rails = (t === 'glass') ? [[0, 0.10], [ceilH - 0.06, ceilH]] : [[0, 0.05], [ceilH - 0.05, ceilH]];
      rails.forEach(function (rr) { pushBox(G.p,G.n,G.c, x0,rr[0],z0, x1,rr[1],z1, fcol); });
      if (t === 'glass') {
        var y0 = 0.10, y1 = ceilH - 0.06, hgt = y1 - y0;
        if (alongX) pushBox(gP,gN,gC, x0,y0,mz - 0.01, x1,y1,mz + 0.01, GLASS);
        else        pushBox(gP,gN,gC, mx - 0.01,y0,z0, mx + 0.01,y1,z1, GLASS);
        for (i = 0; i < panels; i++) {
          var q0 = s0 + pw * i + fr / 2, qw = pw - fr, d = qw * 0.25;
          pushStreak(alongX, mid, q0 + qw * 0.16, q0 + qw * 0.27, d, y0 + hgt * 0.2, y0 + hgt * 0.8);
          pushStreak(alongX, mid, q0 + qw * 0.33, q0 + qw * 0.37, d, y0 + hgt * 0.2, y0 + hgt * 0.8);
        }
        return;
      }
      var sp = 0.125, ww = 0.005, yb = 0.05, yt = ceilH - 0.05;   // cage: a 3 in square mesh
      for (a = Math.ceil(s0 / sp) * sp; a < s1; a += sp) {
        if (alongX) pushBox(G.p,G.n,G.c, a - ww,yb,mz - ww, a + ww,yt,mz + ww, WIRE);
        else        pushBox(G.p,G.n,G.c, mx - ww,yb,a - ww, mx + ww,yt,a + ww, WIRE);
      }
      for (var y = yb + sp; y < yt; y += sp) {
        if (alongX) pushBox(G.p,G.n,G.c, x0,y - ww,mz - ww, x1,y + ww,mz + ww, WIRE);
        else        pushBox(G.p,G.n,G.c, mx - ww,y - ww,z0, mx + ww,y + ww,z1, WIRE);
      }
    }
    // Outer walls, one run per stretch between doors.
    ['n', 's', 'e', 'w'].forEach(function (side) {
      var t = RM.perimeterType ? RM.perimeterType(st, side) : 'drywall';
      var alongX = side === 'n' || side === 's', len = alongX ? W : H, a0 = 0;
      // CFG3: cut at each door's opening (`DW`, 36 in); a door can start on
      // any inch, so walk the sorted openings.
      var cuts = doors.filter(function (d) { return d.wall === side; })
                      .map(function (d) { return d.pos; }).sort(function (a, b) { return a - b; });
      function piece(a, i, ty) {
        if (i <= a) return;
        if (side === 'n')      pushWallPiece('n', ty, a, 0, i, WALL_T, true);
        else if (side === 's') pushWallPiece('s', ty, a, H - WALL_T, i, H, true);
        else if (side === 'w') pushWallPiece('w', ty, 0, a, WALL_T, i, false);
        else                   pushWallPiece('e', ty, W - WALL_T, a, W, i, false);
      }
      // W5: run by run (a glass part, say), each cut at the doors.
      var runs = (st._perimRuns && st._perimRuns[side]) || [{ a: 0, len: len, type: t }];
      runs.forEach(function (r) {
        var s0 = Math.max(a0, r.a), e0 = r.a + r.len;
        cuts.forEach(function (g) {
          if (g + DW <= s0 || g >= e0) return;
          piece(s0, Math.min(g, e0), r.type);
          s0 = Math.max(s0, g + DW);
        });
        piece(s0, e0, r.type);
      });
    });
    // F26: the walls along blocked tiles, drywall. F48: one mesh per face
    // plane: `at` is the face toward the floor, the blocked side lies to the
    // north of an 'n' face, south of an 's', west of a 'w' and east of an 'e'.
    var innerFaces = {};
    ['n', 's', 'e', 'w'].forEach(function (side) {
      inner[side].forEach(function (b) {
        var at = side === 'n' ? b[3] : side === 's' ? b[1] : side === 'w' ? b[2] : b[0];
        var key = side + ':' + at.toFixed(5);
        var g = innerFaces[key] || (innerFaces[key] = { side: side, at: at, p: [], n: [], c: [] });
        pushBox(g.p,g.n,g.c, b[0],0,b[1], b[2],ceilH,b[3], wcol);
        pushStrip(g, side === 'n' || side === 's', b[0], b[1], b[2], b[3],   // 3D15: drywall's base
                  side === 'n' || side === 's' ? b[0] : b[1], side === 'n' || side === 's' ? b[2] : b[3], 0, BASE_H, BASE);
      });
    });
    var innerWalls = Object.keys(innerFaces).map(function (k) {
      var g = innerFaces[k];
      return { side: g.side, at: g.at, mesh: meshArrays(g.p, g.n, g.c, 1) };
    });

    // Door leaf swung 90 degrees into the tile it opens onto (hinged at one
    // edge of the opening) + a dotted quarter-circle swing arc on the floor.
    // `side` is the wall seen from that tile, `pos` the tile along the wall
    // and `line` the wall's grid line (0, W or H for the outer walls). The
    // hinge is on the low jamb (west or north) unless `flip` (W4) moves it
    // to the high one, as in the 2D view.
    var dThk = 0.07, doorH = Math.min(ceilH - 0.15, 2.2), dcol = [0.667,0.541,0.0];
    function pushDoor(side, pos, line, flip) {
      var dcfg, p0 = flip ? pos + DW - dThk : pos, p1 = p0 + dThk, hp = flip ? pos + DW : pos, sb = flip ? -1 : 1;
      if (side === 'n')      { pushBox(P,N,C, p0,0,line,       p1,doorH,line+DW, dcol); dcfg = { h:[hp,line], a:[0,1],  b:[sb,0] }; }
      else if (side === 's') { pushBox(P,N,C, p0,0,line-DW,    p1,doorH,line,    dcol); dcfg = { h:[hp,line], a:[0,-1], b:[sb,0] }; }
      else if (side === 'w') { pushBox(P,N,C, line,0,p0,       line+DW,doorH,p1, dcol); dcfg = { h:[line,hp], a:[1,0],  b:[0,sb] }; }
      else                   { pushBox(P,N,C, line-DW,0,p0,    line,doorH,p1,    dcol); dcfg = { h:[line,hp], a:[-1,0], b:[0,sb] }; }
      for (var sg = 0; sg <= 12; sg++) {
        var aa = sg/12 * 1.5707963;
        var adx = dcfg.a[0]*Math.cos(aa) + dcfg.b[0]*Math.sin(aa), adz = dcfg.a[1]*Math.cos(aa) + dcfg.b[1]*Math.sin(aa);
        var axx = dcfg.h[0] + adx * DW, azz = dcfg.h[1] + adz * DW;
        pushFlatRect(P,N,C, axx-0.035, azz-0.035, axx+0.035, azz+0.035, 0.005, dcol);
      }
    }
    doors.forEach(function (d) {
      pushDoor(d.wall, d.pos, d.wall === 's' ? H : d.wall === 'e' ? W : 0, d.flip);
    });

    // W1: interior walls, centered on their tile edge and long enough to
    // meet at the corners. A door in one opens into the tile below ('h') or
    // to the east ('v') of the edge, as in the 2D view.
    var half = WALL_T / 2;
    (st.walls || []).forEach(function (w) {
      // CFG2: worldState already dropped the invalid edges (its half-unit
      // positions would fail edgeValid's whole-tile test).
      if (!st._ts && RM.edgeValid && !RM.edgeValid(st, w.o, w.x, w.y)) return;
      var t = w.type || 'drywall', L = (w.len != null) ? w.len : TS;   // CFG3: a run is `len` long
      if (w.o === 'h') {
        if (w.door) { pushDoor('n', w.x, w.y, w.doorFlip); return; }
        pushWallPiece(w.y < H / 2 ? 'n' : 's', t, w.x - half, w.y - half, w.x + L + half, w.y + half, true);
      } else {
        if (w.door) { pushDoor('w', w.y, w.x, w.doorFlip); return; }
        pushWallPiece(w.x < W / 2 ? 'w' : 'e', t, w.x - half, w.y - half, w.x + half, w.y + L + half, false);
      }
    });
    var walls = {
      n: meshArrays(grp.n.p, grp.n.n, grp.n.c, 1),
      s: meshArrays(grp.s.p, grp.s.n, grp.s.c, 1),
      e: meshArrays(grp.e.p, grp.e.n, grp.e.c, 1),
      w: meshArrays(grp.w.p, grp.w.n, grp.w.c, 1),
      glass: meshArrays(gP, gN, gC, 0.35),       // W2: translucent panes
      inner: innerWalls                          // F48: walls along blocked floor
    };

    // racks
    var racks = st.racks || [];
    for (var i = 0; i < racks.length; i++) {
      var r = racks[i], hd = hotDir(r.orientation), rb = rackWorldBox(r);
      // CFG3: the body at its model's own width and depth
      var x0 = rb.x0, x1 = rb.x1, z0 = rb.z0, z1 = rb.z1;
      // Shrink each rack within its footprint so adjacent racks show a seam
      // and read as distinct units rather than one merged block.
      var rg = 0.06; x0 += rg; x1 -= rg; z0 += rg; z1 -= rg;
      // 3D13: frame is 1U taller than the usable U area so the top rail (and
      // the bezel top rail, both at rh-...) sit ABOVE the top device instead of
      // clipping it - the U48 device used to be covered by the top of the rack.
      // Device slot Y stays u*UNIT_H (U1 at the base), so only the top headroom
      // grows. Cooling/connection anchors key off rackUnits*UNIT_H, not rh.
      var ru = r.rackUnits || 48, rh = ru * UNIT_H + UNIT_H;
      var frame = hexRgb(r.color) || [0.11,0.17,0.15];
      // soft contact shadow: a dark plate fringing the rack base so it reads
      // as grounded rather than floating on the grid.
      pushFlatRect(P,N,C, x0-0.07, z0-0.07, x1+0.07, z1+0.07, 0.0018, [0.05,0.06,0.06]);
      var o = r.orientation;
      var openSide = (o === 'N') ? '+z' : (o === 'S') ? '-z' : (o === 'E') ? '-x' : '+x';
      pushOpenRack(P,N,C, x0,z0,x1,z1, rh, openSide, frame);
      // Device front plates sit INSIDE the open bay (recessed from the front
      // opening): occupied slots fill the bay, empty slots show the dark
      // recessed interior so they read as open.
      var sIns = 0.06, slots = r.slots || [];
      var rackDevs = [], rackPdu = null;   // UI14: collect for the rear power-cable pass
      for (var u = 0; u < slots.length; u++) {
        var sl = slots[u];
        if (!sl || !sl.cid) continue;
        var ent = NS.data.getEntry(sl.cid, st.customCatalog);
        if (!ent) continue;
        var span = ent.u || 1;
        var devRec = { u: u, span: span, e: ent, cid: sl.cid };
        rackDevs.push(devRec);
        if (ent.category === 'pdu' && !rackPdu) rackPdu = devRec;
        var by0 = u * UNIT_H + 0.004, by1 = (u + span) * UNIT_H - 0.004;
        // Devices fill the FULL rack depth (front opening -> back wall) so the
        // rack reads as a solid packed unit, not thin plates floating in a
        // hollow you can see into/through. Inset 0.04 off the frame on every
        // side; the front face (where the art/procedural face lands) is the
        // rack's open side per orientation (handled in pushArtQuad/faceBox).
        var band;
        if (o === 'N' || o === 'S') band = { x0: x0+sIns, x1: x1-sIns, z0: z0+0.04, z1: z1-0.04 };
        else                        band = { x0: x0+0.04, x1: x1-0.04, z0: z0+sIns, z1: z1-sIns };
        pushBox(P,N,C, band.x0,by0,band.z0, band.x1,by1,band.z1, catRgb(ent.category));
        if (NS.faces && NS.faces.frontArt(ent.id)) {     // 3D12: allow-listed art device -> textured face-quad, NO procedural cells
          if (!artQuadData[ent.id]) artQuadData[ent.id] = { P: [], N: [], UV: [] };
          pushArtQuad(artQuadData[ent.id], o, band, by0, by1);   // flush on the chassis front (covers it; brief flat chassis until the texture loads)
        } else {
          pushDeviceFace(P,N,C, o, band, by0, by1, ent);  // procedural face for everything else
        }
        pushDeviceRearFace(P,N,C, o, band, by0, by1, ent);  // UI13: power-side detail on the open back
      }
      // R6: side-rail gear stands upright in the rear corners, in the gap
      // between the devices and the side of the frame: a 0U PDU or cable
      // manager the height of the rack's U space. Left and right are as seen
      // from the front. A PDU there is the hub for the rear power cables
      // when no PDU sits in a U slot.
      var rls = r.rails || [];
      for (var ri = 0; ri < rls.length; ri++) {
        var rs = rls[ri];
        if (!rs || !rs.cid) continue;
        var rent = NS.data.getEntry(rs.cid, st.customCatalog);
        if (!rent) continue;
        var zAx = (o === 'N' || o === 'S');
        var wlo = zAx ? x0 : z0, whi = zAx ? x1 : z1;
        var lowSide = (ri === 0) === (o === 'N' || o === 'E');      // the front's left is the low side for N and E
        var wa = lowSide ? wlo + 0.008 : whi - 0.05, wb = wa + 0.042;
        var rear = (o === 'N') ? z0 : (o === 'S') ? z1 : (o === 'E') ? x1 : x0;
        var inw = (o === 'N' || o === 'W') ? 1 : -1;
        var da = Math.min(rear + inw * 0.03, rear + inw * 0.30), db = Math.max(rear + inw * 0.03, rear + inw * 0.30);
        var yTop = Math.min(rh - 0.03, (slots.length || 42) * UNIT_H);
        if (zAx) pushBox(P,N,C, wa, 0.04, da, wb, yTop, db, catRgb(rent.category));
        else     pushBox(P,N,C, da, 0.04, wa, db, yTop, wb, catRgb(rent.category));
        if (rent.category === 'pdu' && !rackPdu) rackPdu = { rail: true, w: (wa + wb) / 2, e: rent, cid: rs.cid };
      }
      // Front bezel: metallic mounting rails framing the open (cold) face,
      // so devices sit recessed inside a rack frame like real gear. Posts at
      // the two side edges + a top and bottom rail, straddling the front
      // plane; devices (inset 0.06, protruding 0.04) clear the side posts.
      var bw = 0.05, bzc = [0.17, 0.19, 0.21], dd = 0.024;
      if (o === 'N' || o === 'S') {
        var zf = (o === 'N') ? z1 : z0, zl = zf - dd, zh = zf + dd;
        pushBox(P,N,C, x0,0,zl,      x0+bw,rh,zh, bzc);   // left post
        pushBox(P,N,C, x1-bw,0,zl,   x1,rh,zh,    bzc);   // right post
        pushBox(P,N,C, x0,rh-bw,zl,  x1,rh,zh,    bzc);   // top rail
        pushBox(P,N,C, x0,0,zl,      x1,bw,zh,    bzc);   // bottom rail
      } else {
        var xf = (o === 'E') ? x0 : x1, xl = xf - dd, xh = xf + dd;
        pushBox(P,N,C, xl,0,z0,      xh,rh,z0+bw, bzc);
        pushBox(P,N,C, xl,0,z1-bw,   xh,rh,z1,    bzc);
        pushBox(P,N,C, xl,rh-bw,z0,  xh,rh,z1,    bzc);
        pushBox(P,N,C, xl,0,z0,      xh,bw,z1,    bzc);
      }
      pushRearCables(P,N,C, rackDevs, rackPdu, o, x0, z0, x1, z1);   // UI14: rear power runs
    }

    // E22: in-row coolers: a dark cabinet as tall as a 42U rack with a blue
    // perforated front (cold air out into the cold aisle), a small display
    // near its top, and an orange grille on its back (hot air in).
    var inr = inrowCoolers(st), its = st._ts || 1;
    for (var ii = 0; ii < inr.length; ii++) {
      var ib = inrowBox(inr[ii], its), ig = 0.04;
      ib = { x0: ib.x0 + ig, x1: ib.x1 - ig, z0: ib.z0 + ig, z1: ib.z1 - ig };
      var ih = 43 * UNIT_H, ihv = hotDir(inr[ii].orientation);
      pushFlatRect(P,N,C, ib.x0-0.07, ib.z0-0.07, ib.x1+0.07, ib.z1+0.07, 0.0018, [0.05,0.06,0.06]);
      pushBox(P,N,C, ib.x0,0,ib.z0, ib.x1,ih,ib.z1, [0.16,0.18,0.20]);
      var front = ihv[1] < 0 ? '+z' : ihv[1] > 0 ? '-z' : ihv[0] > 0 ? '-x' : '+x';
      var back  = ihv[1] < 0 ? '-z' : ihv[1] > 0 ? '+z' : ihv[0] > 0 ? '+x' : '-x';
      // A panel just proud of one face, inset `ins` from its sides.
      var slab = function (b, face, col, ya, yb, ins, dp) {
        if (face === '+z')      pushBox(P,N,C, b.x0+ins,ya,b.z1,    b.x1-ins,yb,b.z1+dp, col);
        else if (face === '-z') pushBox(P,N,C, b.x0+ins,ya,b.z0-dp, b.x1-ins,yb,b.z0,    col);
        else if (face === '+x') pushBox(P,N,C, b.x1,ya,b.z0+ins,    b.x1+dp,yb,b.z1-ins, col);
        else                    pushBox(P,N,C, b.x0-dp,ya,b.z0+ins, b.x0,yb,b.z1-ins,    col);
      };
      var py0 = 0.10, py1 = ih - 0.28, ins2 = 0.04;
      slab(ib, front, [0.20,0.52,0.70], py0, py1, ins2, 0.010);                 // cold front
      for (var sl = 0; sl < 16; sl++) {
        var sy = py0 + 0.05 + sl * (py1 - py0 - 0.10) / 15;
        slab(ib, front, [0.62,0.88,0.98], sy, sy + 0.018, ins2 + 0.02, 0.016);    // perforation rows
      }
      slab(ib, front, [0.80,0.90,0.94], ih - 0.22, ih - 0.12, ins2 + 0.03, 0.016); // display
      slab(ib, back, [0.70,0.40,0.18], py0, py1, ins2, 0.010);                   // hot-aisle grille
      for (var sb2 = 0; sb2 < 16; sb2++) {
        var by = py0 + 0.05 + sb2 * (py1 - py0 - 0.10) / 15;
        slab(ib, back, [0.95,0.66,0.38], by, by + 0.018, ins2 + 0.02, 0.016);
      }
    }

    // Overhead structure: thin cable-tray / ceiling-grid beams running the
    // length of the room near ceiling height - reads as data-hall structure
    // without occluding the orbit-from-above view (no solid ceiling plane).
    // N10: a room with raceways shows them instead, hung so the cables (at
    // the tallest rack's top + 0.5) lie on them. They are content, never
    // faded: open ladder and wire hide little from above.
    var cP = [], cN = [], cC = [];
    var rws = st.raceways || [];
    if (rws.length) {
      for (var rwi = 0; rwi < rws.length; rwi++) pushRaceway(P, N, C, rws[rwi], racewayLookOf(rws[rwi], st), ceilH - 0.16);
    } else {
      var beamCol = [0.19, 0.21, 0.23], byy = ceilH - 0.05, bt = 0.02;
      for (var bx = 3; bx <= W - 2; bx += 5) pushBox(cP,cN,cC, bx-bt, byy, 0.3, bx+bt, byy+bt, H-0.3, beamCol);
    }

    return {
      content: meshArrays(P,N,C, 1),
      floor: meshArrays(fP,fN,fC, 1),
      walls: walls,
      ceil: meshArrays(cP,cN,cC, 1)
    };
  }

  // HEAT overlay: a translucent smooth floor tint, built lazily on first
  // toggle. Per-CORNER colours (averaged from the up-to-4 adjacent cells,
  // with out-of-room treated as 0) interpolate across each cell quad for a
  // smooth gradient + a soft fade to the dark floor at the plume edge,
  // matching the 2D overlay's bilinear look.
  function buildHeat(st, heat) {
    var P = [], N = [], C = [];
    if (heat && heat.max > 0 && NS.engine && NS.engine.heatColorRGB) {
      // CFG3: the field is on the heat model's 1 ft cells (its own W x H),
      // each quad stretched so they cover the room.
      var W = heat.W, H = heat.H, FB = [0.10, 0.12, 0.13];
      var QX = st.widthTiles / Math.max(1, W), QZ = st.heightTiles / Math.max(1, H);
      // B2: normalize against a fixed absolute reference (not the field's own
      // max) so the plume scales with the rack's real heat.
      var ref = NS.engine.HEAT_REF || 3000;
      function tAt(x, z) { return (x < 0 || z < 0 || x >= W || z >= H) ? 0 : Math.min(1, heat.field[z*W+x] / ref); }
      var CW = W + 1, cc = new Array(CW * (H + 1)), chot = new Array(CW * (H + 1));
      for (var cz = 0; cz <= H; cz++) {
        for (var cx = 0; cx <= W; cx++) {
          var t = (tAt(cx-1,cz-1) + tAt(cx,cz-1) + tAt(cx-1,cz) + tAt(cx,cz)) / 4;
          var idx = cz*CW + cx;
          chot[idx] = t >= 0.012;
          // Saturation weight toward the pure heat colour. The old curve
          // (0.12 + 0.88*t) pre-darkened every corner toward the dark floor,
          // and combined with the 0.6 mesh alpha the plume contributed only
          // ~0.6*w of its colour - invisible on the dark 3D floor for any
          // build short of a saturating one. Ramp much harder so the body
          // reads like the 2D overlay's pure colour while the low-t edge
          // still fades softly into the floor.
          var w = (t < 0.02) ? 0 : Math.min(1, 0.2 + 1.8*t);
          var rgb = NS.engine.heatColorRGB(t);
          cc[idx] = [ FB[0] + (rgb.r/255 - FB[0])*w, FB[1] + (rgb.g/255 - FB[1])*w, FB[2] + (rgb.b/255 - FB[2])*w ];
        }
      }
      for (var z = 0; z < H; z++) {
        for (var x = 0; x < W; x++) {
          var i0 = z*CW+x, i1 = z*CW+(x+1), i2 = (z+1)*CW+(x+1), i3 = (z+1)*CW+x;
          if (!(chot[i0] || chot[i1] || chot[i2] || chot[i3])) continue;   // fully-cold cell -> bare floor
          pushHeatQuad(P,N,C, x * QX, z * QZ, 0.012, cc[i0], cc[i1], cc[i2], cc[i3], QX, QZ);   // above the grid
        }
      }
    }
    // 0.82 (was 0.6): the plume needs to be near-opaque over the dark floor
    // to read; the grid still ghosts through at the soft edges.
    return meshArrays(P,N,C, 0.82);
  }

  // COOLING overlay (3D8): floor sources render as a perforated raised-floor
  // grate (dark metal tile with a 4x4 grid of cyan airflow holes, set flush
  // in the floor); overhead sources render as a square ceiling diffuser. Its
  // TOP face (the angle the user actually looks from in orbit) is bright cyan
  // with raised concentric square ridges - the classic nested-square diffuser
  // read - so it's instantly identifiable looking straight down; downward
  // throw vanes hang beneath for the walk / from-below view. All procedural.
  function buildCooling(st) {
    var P = [], N = [], C = [], ceilH = roomCeilH(st), cs = st.coolSources || [];
    for (var ci = 0; ci < cs.length; ci++) {
      if (cs[ci].kind === 'inrow') continue;        // E22: drawn with the racks
      var cgx = cs[ci].gridCell[0], cgy = cs[ci].gridCell[1];
      // E16: supply diffusers are cyan (cold push); hot-aisle returns are
      // warm/orange (drain). Same geometry, role-keyed color so they read
      // apart in 3D the way they do in the 2D overhead view.
      var isRet = (cs[ci].role === 'return');
      var acc1 = isRet ? [0.88,0.48,0.22] : [0.12,0.74,0.82];
      var acc2 = isRet ? [0.96,0.68,0.40] : [0.66,0.92,0.97];
      var acc3 = isRet ? [0.62,0.34,0.16] : [0.20,0.55,0.66];
      if (cs[ci].kind === 'floor') {
        pushBox(P,N,C, cgx+0.08,0,cgy+0.08, cgx+0.92,0.05,cgy+0.92, [0.20,0.22,0.24]);   // grate body
        for (var hx = 0; hx < 4; hx++) for (var hz = 0; hz < 4; hz++) {
          var ox = cgx + 0.16 + hx * 0.18, oz = cgy + 0.16 + hz * 0.18;
          pushBox(P,N,C, ox,0.045,oz, ox+0.1,0.058,oz+0.1, acc1);                        // airflow hole
        }
      } else {
        var top = ceilH - 0.02;
        // top plate (identifiable from above) ...
        pushBox(P,N,C, cgx+0.10,top-0.05,cgy+0.10, cgx+0.90,top,cgy+0.90, acc1);
        // ... with raised concentric ridges on the top surface
        for (var tr = 0; tr < 3; tr++) {
          var ti = 0.16 + tr * 0.11;
          pushSquareRing(P,N,C, cgx+ti,cgy+ti, cgx+1-ti,cgy+1-ti, top, top+0.02, 0.03, acc2);
        }
        // downward throw vanes (seen from below / in walk mode)
        for (var rr = 0; rr < 3; rr++) {
          var ins = 0.16 + rr * 0.10, yy = top - 0.07 - rr * 0.03;
          pushSquareRing(P,N,C, cgx+ins,cgy+ins, cgx+1-ins,cgy+1-ins, yy-0.02,yy, 0.03, acc3);
        }
      }
    }
    return meshArrays(P,N,C, 1);
  }

  // CONNECTIONS overlay: ISP uplink blocks + orthogonal cable runs along an
  // overhead tray. Over-cap links (from engine.connInfo) turn red.
  // F48: where an ISP's or remote site's demarc box sits. It mounts halfway
  // up a wall when one stands within 1.6 units of the box's center, otherwise
  // it is a floor cabinet. The wall is the nearest one along the box's own row
  // or column among every wall the room has: the four outer walls, the walls
  // along blocked floor (F26) and the interior walls (W1). Measuring to the
  // outer walls alone put the boxes against the SCHN 011 lockers on the outer
  // wall behind them, with their cables through the lockers' wall. buildConn
  // and buildConnPaths both use it, so the beads ride the cables drawn.
  function wallContext(st) {
    var bg = blockedGrid(st);
    return { W: st.widthTiles, H: st.heightTiles, ts: bg.ts, mask: bg.blk, Wi: bg.W, Hi: bg.H,
             walls: (st.walls || []).filter(function (w) { return !w.door; }) };
  }
  // For each side, `d` is the distance from (cx, cz) to that side's nearest
  // wall line and `at` the face a box mounts on. A wall along blocked floor
  // stands on the blocked side of its line, so its face is the line itself.
  function wallFaces(ctx, cx, cz) {
    var T = WALL_T, half = WALL_T / 2;
    var f = { w: { d: cx, at: T }, e: { d: ctx.W - cx, at: ctx.W - T },
              n: { d: cz, at: T }, s: { d: ctx.H - cz, at: ctx.H - T } };
    function take(side, d, at) { if (d >= 0 && d < f[side].d) f[side] = { d: d, at: at }; }
    var m = ctx.mask, ts = ctx.ts, Wi = ctx.Wi, Hi = ctx.Hi, x, z;
    if (m) {
      var ix = Math.floor(cx / ts), iz = Math.floor(cz / ts);
      if (iz >= 0 && iz < Hi) {
        for (x = ix + 1; x < Wi; x++) if (m[iz * Wi + x]) { take('e', x * ts - cx, x * ts); break; }
        for (x = ix - 1; x >= 0; x--) if (m[iz * Wi + x]) { take('w', cx - (x + 1) * ts, (x + 1) * ts); break; }
      }
      if (ix >= 0 && ix < Wi) {
        for (z = iz + 1; z < Hi; z++) if (m[z * Wi + ix]) { take('s', z * ts - cz, z * ts); break; }
        for (z = iz - 1; z >= 0; z--) if (m[z * Wi + ix]) { take('n', cz - (z + 1) * ts, (z + 1) * ts); break; }
      }
    }
    ctx.walls.forEach(function (w) {
      var L = (w.len != null) ? w.len : ts;
      if (w.o === 'v' && cz >= w.y && cz <= w.y + L) {
        if (w.x > cx) take('e', w.x - cx, w.x - half); else take('w', cx - w.x, w.x + half);
      } else if (w.o === 'h' && cx >= w.x && cx <= w.x + L) {
        if (w.y > cz) take('s', w.y - cz, w.y - half); else take('n', cz - w.y, w.y + half);
      }
    });
    return f;
  }
  function uplinkAnchor(st, ctx, u) {
    var hf = ((NS.room && NS.room.uplinkSize) ? NS.room.uplinkSize(u) : 24) / 48;   // N9
    var cx = u.gridCell[0] + hf, cz = u.gridCell[1] + hf;
    var site = u.kind === 'site' ? (u.media === 'fiber' ? 'fiber' : 'copper') : null;
    var f = wallFaces(ctx, cx, cz), m = Math.min(f.w.d, f.e.d, f.n.d, f.s.d);
    if (m <= 1.6) {
      var y = roomCeilH(st) * 0.5;
      if (m === f.w.d) return { mounted: true, wall: 'w', x: f.w.at, y: y, z: cz, site: site };
      if (m === f.e.d) return { mounted: true, wall: 'e', x: f.e.at, y: y, z: cz, site: site };
      if (m === f.n.d) return { mounted: true, wall: 'n', x: cx, y: y, z: f.n.at, site: site };
      return            { mounted: true, wall: 's', x: cx, y: y, z: f.s.at, site: site };
    }
    return { mounted: false, wall: null, x: cx, y: 0.55, z: cz, site: site };
  }

  // N11: the raceways as a network for the cables. Each raceway is its center
  // line (`ax` the axis it runs along, `c` its fixed coordinate, lo..hi its
  // span), and runs are joined where they meet or cross: a run across another
  // within TOL of it (a T butts against the side of the other tray, so its
  // center line stops half a tray short) at the crossing of their center
  // lines, and two runs on one line, or side by side, across a gap of up to
  // GAP (a wall between them) or where they overlap. All in world units.
  function racewayNet(st) {
    var segs = [], nodes = [], extra = [], TOL = 8 / 24, GAP = 14 / 24, i, j;
    (st.raceways || []).forEach(function (r) {
      var b = r._box;
      if (!b) return;
      if (r.o === 'v') segs.push({ ax: 'z', c: (b.x0 + b.x1) / 2, lo: b.z0, hi: b.z1, pts: [] });
      else             segs.push({ ax: 'x', c: (b.z0 + b.z1) / 2, lo: b.x0, hi: b.x1, pts: [] });
    });
    function at(s, a) { return s.ax === 'x' ? [a, s.c] : [s.c, a]; }
    function put(s, a, x, z) { nodes.push([x, z]); s.pts.push({ at: a, id: nodes.length - 1 }); return nodes.length - 1; }
    segs.forEach(function (s) {
      var p0 = at(s, s.lo), p1 = at(s, s.hi);
      put(s, s.lo, p0[0], p0[1]); put(s, s.hi, p1[0], p1[1]);
    });
    for (i = 0; i < segs.length; i++) for (j = i + 1; j < segs.length; j++) {
      var p = segs[i], q = segs[j];
      if (p.ax !== q.ax) {
        var h = p.ax === 'x' ? p : q, v = p.ax === 'x' ? q : p;
        if (v.c >= h.lo - TOL && v.c <= h.hi + TOL && h.c >= v.lo - TOL && h.c <= v.hi + TOL) {
          var id = put(h, v.c, v.c, h.c);
          v.pts.push({ at: h.c, id: id });
        }
      } else if (Math.abs(p.c - q.c) <= TOL) {
        var lo = Math.max(p.lo, q.lo), hi = Math.min(p.hi, q.hi), a1, a2;
        if (lo > hi + GAP) continue;
        if (lo <= hi) a1 = a2 = (lo + hi) / 2;
        else if (p.hi < q.lo) { a1 = p.hi; a2 = q.lo; }
        else { a1 = p.lo; a2 = q.hi; }
        var n1 = at(p, a1), n2 = at(q, a2);
        var i1 = put(p, a1, n1[0], n1[1]), i2 = put(q, a2, n2[0], n2[1]);
        extra.push([i1, i2, Math.abs(n1[0] - n2[0]) + Math.abs(n1[1] - n2[1])]);
      }
    }
    return { segs: segs, nodes: nodes, extra: extra };
  }
  // N11: the cable's way over the raceways from a to b, as [x, z] points at
  // tray height, or null when going straight is better or no raceways join
  // them. Dijkstra over the network, entering each raceway at the point
  // nearest a and leaving at the one nearest b; a move off the trays costs
  // OFF times its length, so a cable takes them wherever they go (at 3 a
  // SCHN site cable crossed 56 in of open air to the row's tray rather than
  // ride the east leg). An end
  // beyond a raceway's end reaches it along its line, with a corner there.
  function racewayPath(net, a, b) {
    var OFF = 5, nodes = net.nodes.slice(), adj = [], k, corner = {};
    var S = nodes.length; nodes.push(null);
    var T = nodes.length; nodes.push(null);
    function link(i, j, w) { (adj[i] = adj[i] || []).push([j, w]); (adj[j] = adj[j] || []).push([i, w]); }
    net.extra.forEach(function (e) { link(e[0], e[1], e[2]); });
    link(S, T, (Math.abs(a.x - b.x) + Math.abs(a.z - b.z)) * OFF);
    net.segs.forEach(function (s) {
      var list = s.pts.slice();
      [[a, S], [b, T]].forEach(function (eb) {
        var e = eb[0], along = s.ax === 'x' ? e.x : e.z, t = Math.max(s.lo, Math.min(s.hi, along));
        var p = s.ax === 'x' ? [t, s.c] : [s.c, t], id = nodes.length;
        nodes.push(p);
        if (t !== along) corner[id] = s.ax === 'x' ? [e.x, s.c] : [s.c, e.z];
        link(eb[1], id, (Math.abs(e.x - p[0]) + Math.abs(e.z - p[1])) * OFF);
        list.push({ at: t, id: id });
      });
      list.sort(function (u, v) { return u.at - v.at; });
      for (k = 1; k < list.length; k++) link(list[k - 1].id, list[k].id, list[k].at - list[k - 1].at);
    });
    var n = nodes.length, dist = [], prev = [], done = [];
    for (k = 0; k < n; k++) dist[k] = Infinity;
    dist[S] = 0;
    for (;;) {
      var u = -1;
      for (k = 0; k < n; k++) if (!done[k] && dist[k] < Infinity && (u < 0 || dist[k] < dist[u])) u = k;
      if (u < 0 || u === T) break;
      done[u] = true;
      (adj[u] || []).forEach(function (e) {
        var nd = dist[u] + e[1];
        if (nd < dist[e[0]]) { dist[e[0]] = nd; prev[e[0]] = u; }
      });
    }
    if (!(dist[T] < Infinity) || prev[T] === S) return null;
    var out = [];
    for (k = prev[T]; k !== S && k != null; k = prev[k]) out.unshift(k);
    var pts = out.map(function (id) { return nodes[id]; });
    if (corner[out[0]]) pts.unshift(corner[out[0]]);
    if (corner[out[out.length - 1]]) pts.push(corner[out[out.length - 1]]);
    return pts;
  }
  // N11: a link's cable as 3D points: up from a to the tray height yT, along
  // the raceways (or the old X-run then Z-run when the room has none, or
  // they don't serve), and down to b. `lane` shifts a cable across the tray
  // so the cables sharing one lie side by side; at a wall-mounted end the
  // shift stays out of the wall. buildConn draws these points and
  // buildConnPaths runs the beads along them.
  function cableRoute(net, a, b, yT, cT, lane) {
    var ya = Math.min(a.y, yT) - cT, yb = Math.min(b.y, yT) - cT;
    var path = net && net.segs.length ? racewayPath(net, a, b) : null;
    if (!path) return [[a.x, ya, a.z], [a.x, yT, a.z], [b.x, yT, a.z], [b.x, yT, b.z], [b.x, yb, b.z]];
    var d = lane || 0, ad = Math.abs(d);
    function shift(e) {
      return e.wall === 'e' ? [-ad, d] : e.wall === 'w' ? [ad, d] : e.wall === 'n' ? [d, ad] : e.wall === 's' ? [d, -ad] : [d, d];
    }
    var sa = shift(a), sb = shift(b);
    var flat = [[a.x + sa[0], a.z + sa[1]]];
    path.forEach(function (p) { flat.push([p[0] + d, p[1] + d]); });
    flat.push([b.x + sb[0], b.z + sb[1]]);
    // Square every leg: the longer move leaves an end first and reaches the
    // other end last, so the short jog onto a lane happens on the tray.
    var sq = [flat[0]], E = 1e-6, k;
    for (k = 1; k < flat.length; k++) {
      var p = sq[sq.length - 1], q = flat[k], dx = Math.abs(q[0] - p[0]), dz = Math.abs(q[1] - p[1]);
      if (dx > E && dz > E) {
        var zFirst = (k === flat.length - 1) ? dz < dx : dz >= dx;
        sq.push(zFirst ? [p[0], q[1]] : [q[0], p[1]]);
      }
      if (dx > E || dz > E) sq.push(q);
    }
    // Merge legs along one line, a lane jog that doubles back included.
    for (k = sq.length - 2; k >= 1; k--) {
      var u = sq[k - 1], w = sq[k], v = sq[k + 1];
      if ((Math.abs(u[0] - w[0]) <= E && Math.abs(w[0] - v[0]) <= E) ||
          (Math.abs(u[1] - w[1]) <= E && Math.abs(w[1] - v[1]) <= E)) sq.splice(k, 1);
    }
    var pts = [[sq[0][0], ya, sq[0][1]]];
    sq.forEach(function (p) { pts.push([p[0], yT, p[1]]); });
    var last = sq[sq.length - 1];
    pts.push([last[0], yb, last[1]]);
    return pts;
  }
  // N11: the lane a link's cable takes across a tray, by its index: five
  // lanes 0.09 apart (about 2 in), inside a 12 in tray.
  function cableLane(li) { return ((li % 5) - 2) * 0.09; }

  function buildConn(st) {
    var P = [], N = [], C = [];
    var W = st.widthTiles, H = st.heightTiles, ceilH = roomCeilH(st);
    var ENC = [0.34,0.40,0.46], PANEL = [0.15,0.18,0.22], CONDUIT = [0.30,0.34,0.40];

    // Each ISP and site box sits where uplinkAnchor puts it, which is also
    // the cable attach point (so links connect to the box). N9: a remote
    // site is a smaller box (SITE_IN, not UPLINK_IN), and its panel shows
    // its media: blue copper, orange fiber.
    var wctx = wallContext(st);

    function drawDemarc(an) {
      var hw = an.site ? 0.20 : 0.28, hh = an.site ? 0.24 : 0.40, dp = 0.20, y0 = an.y - hh, y1 = an.y + hh;
      var pan = !an.site ? PANEL : (an.site === 'fiber') ? [0.85,0.45,0.10] : [0.20,0.42,0.70];
      drawDemarcBox(an, hw, dp, y0, y1, pan);
    }
    function drawDemarcBox(an, hw, dp, y0, y1, pan) {
      if (!an.mounted) {                                   // floor-standing cabinet
        var s = an.site ? 0.6 : 1;
        pushBox(P,N,C, an.x-0.22*s,0,an.z-0.16*s, an.x+0.22*s,1.05*s,an.z+0.16*s, ENC);
        pushBox(P,N,C, an.x-0.16*s,0.12*s,an.z+0.15*s, an.x+0.16*s,0.92*s,an.z+0.17*s, pan);
        return;
      }
      if (an.wall === 'w' || an.wall === 'e') {
        var ex0 = (an.wall === 'w') ? an.x : an.x - dp, ex1 = (an.wall === 'w') ? an.x + dp : an.x;
        pushBox(P,N,C, ex0,y0,an.z-hw, ex1,y1,an.z+hw, ENC);
        var pf = (an.wall === 'w') ? ex1 - 0.02 : ex0;     // room-facing panel
        pushBox(P,N,C, pf,y0+0.06,an.z-hw+0.06, pf+0.02,y1-0.06,an.z+hw-0.06, pan);
      } else {
        var ez0 = (an.wall === 'n') ? an.z : an.z - dp, ez1 = (an.wall === 'n') ? an.z + dp : an.z;
        pushBox(P,N,C, an.x-hw,y0,ez0, an.x+hw,y1,ez1, ENC);
        var pz = (an.wall === 'n') ? ez1 - 0.02 : ez0;
        pushBox(P,N,C, an.x-hw+0.06,y0+0.06,pz, an.x+hw-0.06,y1-0.06,pz+0.02, pan);
      }
      pushPipe(P,N,C, an.x,y0,an.z, an.x,0,an.z, 0.03,8, CONDUIT);   // conduit down to the floor
    }

    var ups = st.uplinks || [];
    for (var ui = 0; ui < ups.length; ui++) drawDemarc(uplinkAnchor(st, wctx, ups[ui]));
    var links = st.links || [];
    if (links.length) {
      var ci2 = (NS.engine && NS.engine.connInfo) ? NS.engine.connInfo(st._src || st, st._src || st) : { links: [] };
      var over = {};
      for (var k = 0; k < ci2.links.length; k++) over[ci2.links[k].from + '>' + ci2.links[k].to] = ci2.links[k].over;
      var maxTop = 0;
      for (var ri = 0; ri < (st.racks||[]).length; ri++) maxTop = Math.max(maxTop, (st.racks[ri].rackUnits||48) * UNIT_H);
      var yT = maxTop + 0.5, cT = 0.05;
      var net = racewayNet(st);   // N11
      var ep = function (id) {
        var r2 = NS.room.findRack(st, id);
        if (r2) { var rb2 = rackWorldBox(r2); return { x: (rb2.x0+rb2.x1)/2, z: (rb2.z0+rb2.z1)/2, y: (r2.rackUnits||48)*UNIT_H }; }
        var u2 = NS.room.findUplink(st, id);
        if (u2) { var an = uplinkAnchor(st, wctx, u2); return { x: an.x, z: an.z, y: an.y, wall: an.mounted ? an.wall : null }; }
        return null;
      };
      for (var li = 0; li < links.length; li++) {
        var a = ep(links[li].from), b = ep(links[li].to);
        if (!a || !b) continue;
        var col = over[links[li].from + '>' + links[li].to] ? [0.78,0.24,0.18] : [0.23,0.65,0.89];
        // round pipe run: riser up from a -> over at tray height (N11:
        // along the raceways, else X then Z) -> drop to b, with a sphere
        // fitting at each tray-level corner so the elbows / tees read as
        // rounded joints (not clipping flat caps).
        var pts = cableRoute(net, a, b, yT, cT, cableLane(li));
        for (var pk = 0; pk < pts.length - 1; pk++) {
          pushPipe(P,N,C, pts[pk][0],pts[pk][1],pts[pk][2], pts[pk+1][0],pts[pk+1][1],pts[pk+1][2], cT,8,col);
        }
        var jr = cT * 1.35;                                                            // joint fitting radius
        for (var pj = 1; pj < pts.length - 1; pj++) pushSphere(P,N,C, pts[pj][0],pts[pj][1],pts[pj][2], jr,8,col);
      }
    }
    return meshArrays(P,N,C, 1);
  }

  // 3D10: build the animated traffic-pulse paths from the SAME link geometry
  // buildConn draws (riser -> tray X-run -> Z-run -> drop), plus an arc-length
  // table so beads ride the cable at constant speed, and per-link cap/load/
  // over (from engine.connInfo). Each link gets two bead streams: one flowing
  // toward the ISP/uplink (upload) and one away (download).
  function buildConnPaths(st) {
    connPaths = []; connBeads = [];
    var links = st.links || [];
    if (!links.length) return;
    var W = st.widthTiles, H = st.heightTiles, ceilH = roomCeilH(st);
    var wctx = wallContext(st);   // F48: the same anchors buildConn draws
    function isUplink(id) { return !!(NS.room.findUplink && NS.room.findUplink(st, id)); }
    function ep(id) {
      var r2 = NS.room.findRack(st, id);
      if (r2) { var rb2 = rackWorldBox(r2); return { x: (rb2.x0+rb2.x1)/2, z: (rb2.z0+rb2.z1)/2, y: (r2.rackUnits||48)*UNIT_H }; }
      var u2 = NS.room.findUplink(st, id);
      if (u2) { var an = uplinkAnchor(st, wctx, u2); return { x: an.x, z: an.z, y: an.y, wall: an.mounted ? an.wall : null }; }
      return null;
    }
    var net = racewayNet(st);   // N11: the same raceway routes buildConn draws
    var ci2 = (NS.engine && NS.engine.connInfo) ? NS.engine.connInfo(st._src || st, st._src || st) : { links: [] };
    var info = {};
    for (var k = 0; k < ci2.links.length; k++) { var L = ci2.links[k]; info[L.from+'>'+L.to] = { cap:L.cap, load:L.load, over:L.over }; }
    var maxTop = 0;
    for (var ri = 0; ri < (st.racks||[]).length; ri++) maxTop = Math.max(maxTop, (st.racks[ri].rackUnits||48)*UNIT_H);
    var yT = maxTop + 0.5, cT = 0.05;
    // stable pseudo-random per seed (varies bead phase/speed without Math.random,
    // which would make beads jump every frame).
    function hash(s) { var x = Math.sin(s*127.1 + 0.7) * 43758.5453; return x - Math.floor(x); }
    // map a bps capacity to a 0..4 tier (~100M -> 0, ~1T -> 4) for pulse speed.
    function capTier(cap) { return Math.max(0, Math.min(4, Math.log(Math.max(cap,1)/1e8)/Math.LN10)); }

    for (var li = 0; li < links.length; li++) {
      var fr = links[li].from, to = links[li].to;
      var a = ep(fr), b = ep(to);
      if (!a || !b) continue;
      var pts = cableRoute(net, a, b, yT, cT, cableLane(li));
      var seg = [], total = 0;
      for (var p = 0; p < pts.length-1; p++) {
        var d = Math.hypot(pts[p+1][0]-pts[p][0], pts[p+1][1]-pts[p][1], pts[p+1][2]-pts[p][2]);
        seg.push(d); total += d;
      }
      var nfo = info[fr+'>'+to] || info[to+'>'+fr] || { cap:1e10, load:0, over:false };
      // s increases toward `to`; treat the uplink end as the ISP (so toward it
      // = upload). Rack-rack links fall back to from->to as the "up" direction.
      var ispAtB = isUplink(to) || !isUplink(fr);
      var loadFrac = nfo.cap > 0 ? Math.max(0, Math.min(1, nfo.load/nfo.cap)) : 0;
      var spd = 0.175 + 0.25 * capTier(nfo.cap);   // cycles/sec - MORE CAPACITY -> FASTER (tier 0..4 -> ~0.18..1.18)
      var pathIdx = connPaths.length;
      connPaths.push({ pts: pts, seg: seg, total: total, over: nfo.over });
      var perDir = 2 + Math.round(loadFrac * 4);   // denser where load is higher
      for (var dir = 0; dir < 2; dir++) {          // 0 = up (toward ISP), 1 = down
        var forward = (dir === 0) ? ispAtB : !ispAtB;
        for (var bd = 0; bd < perDir; bd++) {
          var seed = (li+1)*31 + dir*7 + bd*101;
          connBeads.push({
            path: pathIdx, forward: forward,
            offset: hash(seed),
            speed: spd * (0.85 + 0.30*hash(seed+13))   // +/-15% jitter for an organic, bursty look
          });
        }
      }
    }
  }

  // Position a parametric distance s in [0,1] along a path by arc length.
  function pathPointAt(path, s) {
    var pts = path.pts;
    if (path.total <= 0) return pts[0];
    var d = s * path.total, seg = path.seg;
    for (var i = 0; i < seg.length; i++) {
      if (d <= seg[i] || i === seg.length - 1) {
        var f = seg[i] > 0 ? d/seg[i] : 0, p0 = pts[i], p1 = pts[i+1];
        return [p0[0]+(p1[0]-p0[0])*f, p0[1]+(p1[1]-p0[1])*f, p0[2]+(p1[2]-p0[2])*f];
      }
      d -= seg[i];
    }
    return pts[pts.length-1];
  }

  // Packetball tints (bright; drawn emissive so they glow). Colour matches the
  // 2D connection PORT glyphs by the port each stream flows TOWARD: toward the
  // IN port = orange (#e08a1e), toward the OUT port = purple (#7d2f9e). Values
  // are scaled past 1 so the emissive draw reads as a bright glow but keeps the
  // hue. (Over-cap is still signalled by the cable turning red in buildConn, so
  // the packetballs stay port-coloured and don't all collapse to one colour.)
  var PULSE_IN = [1.5, 0.92, 0.22], PULSE_OUT = [1.08, 0.42, 1.45];

  // Rebuild the packetball geometry for time `tSec` and (re)upload it to the
  // single dynamic mesh. Packetballs are round (spheres, per user) - count is
  // constant frame-to-frame, and a full re-upload is cheap at these vertex
  // counts, so it keeps the code simple.
  function updateBeadMesh(tSec) {
    if (!connBeads || !connBeads.length) return;
    var P = [], N = [], C = [], r = 0.085;
    for (var i = 0; i < connBeads.length; i++) {
      var bd = connBeads[i], path = connPaths[bd.path];
      var ph = (bd.offset + bd.speed*tSec) % 1; if (ph < 0) ph += 1;
      var s = bd.forward ? ph : (1 - ph);
      var q = pathPointAt(path, s);
      var col = bd.forward ? PULSE_IN : PULSE_OUT;   // toward IN port = orange, toward OUT port = purple
      pushSphere(P,N,C, q[0],q[1],q[2], r, 6, col);   // round packetball
    }
    var arr = meshArrays(P,N,C, 1);
    if (!connBeadMesh) connBeadMesh = makeMesh(arr);
    else updateMesh(connBeadMesh, arr);
  }

  // One animation loop serves the 3D10 traffic pulses and the E24 airflow
  // particles. It runs while either has something to move and renders once
  // a frame; with both off it stops.
  function tickAnim(ts) {
    connAnim.raf = 0;
    var more = false;
    if (showConn && connBeads && connBeads.length) { updateBeadMesh((ts || 0) / 1000); more = true; }
    if (showAir && airSim && airSim.parts.length) {
      var dt = connAnim.last ? Math.min(0.05, Math.max(0, (ts - connAnim.last) / 1000)) : 1 / 60;
      airSim.step(dt);
      airRec += dt;
      if (airRec >= 0.03) { airRec = 0; airSim.record(); }    // trail points about 30 ms apart
      more = true;
    }
    connAnim.last = ts;
    if (!more) return;                // toggled off mid-flight
    render();
    connAnim.raf = requestAnimationFrame(tickAnim);
  }
  function startAnim() { if (!connAnim.raf) { connAnim.last = 0; connAnim.raf = requestAnimationFrame(tickAnim); } }
  function startConnAnim() {
    if (!connPaths) buildConnPaths(curState);
    if (!connBeads || !connBeads.length) return;          // nothing wired -> no loop
    startAnim();
  }
  function stopConnAnim() {
    if (showAir && airSim) return;    // the air still needs the loop
    if (connAnim.raf) { cancelAnimationFrame(connAnim.raf); connAnim.raf = 0; }
  }
  function stopAllAnim() { if (connAnim.raf) { cancelAnimationFrame(connAnim.raf); connAnim.raf = 0; } }

  // ── E24: airflow particles ───────────────────────────────────────────
  // NS.airflow's model and particles, from the real (inch) state, drawn as
  // round point sprites with short fading trails. A particle's height is a
  // share of the ceiling; racks reach `rackTop` of it.
  function startAir() {
    if (!NS.airflow) return;
    if (!airSim) {
      var src = curState._src || curState, ch = roomCeilH(curState), top = 0;
      (curState.racks || []).forEach(function (r) { top = Math.max(top, (r.rackUnits || 48) * UNIT_H); });
      airSim = NS.airflow.createSim(NS.airflow.model(src, src), { rackTop: Math.min(0.95, Math.max(0.3, (top || 2.4) / ch)),
                                                                  density: 3.5, max: 2200 });
      airRec = 0;
    }
    if (airSim.parts.length) startAnim();
  }
  // Pack every particle's trail (newest first) into one interleaved
  // buffer: position, colour, alpha, size (8 floats a point).
  function airPoints() {
    var f = airSim.field, ts = curState._ts || 1, ch = roomCeilH(curState), T = airSim.TRAIL;
    var n = 0, a, p;
    for (a = 0; a < airSim.parts.length; a++) { p = airSim.parts[a]; if (!(p.inside > 0)) n += p.n; }
    var out = (airPts && airPts.length >= n * 8) ? airPts : (airPts = new Float32Array(Math.max(64, n * 8 * 1.25) | 0));
    var o = 0;
    for (a = 0; a < airSim.parts.length; a++) {
      p = airSim.parts[a];
      if (p.inside > 0 || !p.n) continue;
      // Still air draws nothing, slow air faintly: how far its trail runs.
      var newest = ((p.hi - 1 + T) % T) * 3, oldest = ((p.hi - p.n + T) % T) * 3;
      var run = Math.hypot(p.hist[newest] - p.hist[oldest], p.hist[newest + 1] - p.hist[oldest + 1], (p.hist[newest + 2] - p.hist[oldest + 2]) * 100);
      if (p.n > 2 && run < 0.4) continue;
      var rgb = NS.airflow.colorRGB(NS.airflow.unitT(f, airSim.tempAt(p.x, p.y)));
      var fade = Math.min(1, (p.life - p.age) / 0.6, p.age / 0.3, p.n > 2 ? run / 2.5 : 1);
      for (var k = 0; k < p.n; k++) {
        var at = ((p.hi - 1 - k + T) % T) * 3, w = 1 - k / T;
        out[o++] = p.hist[at] * ts; out[o++] = p.hist[at + 2] * ch; out[o++] = p.hist[at + 1] * ts;
        out[o++] = rgb[0] / 255; out[o++] = rgb[1] / 255; out[o++] = rgb[2] / 255;
        out[o++] = 0.9 * w * Math.max(0, fade);
        out[o++] = 0.075 * (0.45 + 0.55 * w);
      }
    }
    return o / 8;
  }
  function drawAir(mvp) {
    if (!airSim || !ptProg) return;
    var count = airPoints();
    if (!count) return;
    gl.useProgram(ptProg);
    gl.uniformMatrix4fv(ptLoc.mvp, false, mvp);
    var canvas = overlay.querySelector('.hr-3d-canvas');
    gl.uniform1f(ptLoc.px, canvas.height / 2 / Math.tan(FOVY / 2));
    if (!airBuf) { airBuf = gl.createBuffer(); buffers.push(airBuf); }
    gl.bindBuffer(gl.ARRAY_BUFFER, airBuf);
    gl.bufferData(gl.ARRAY_BUFFER, airPts.subarray(0, count * 8), gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(ptLoc.pos);   gl.vertexAttribPointer(ptLoc.pos, 3, gl.FLOAT, false, 32, 0);
    gl.enableVertexAttribArray(ptLoc.col);   gl.vertexAttribPointer(ptLoc.col, 3, gl.FLOAT, false, 32, 12);
    gl.enableVertexAttribArray(ptLoc.alpha); gl.vertexAttribPointer(ptLoc.alpha, 1, gl.FLOAT, false, 32, 24);
    gl.enableVertexAttribArray(ptLoc.size);  gl.vertexAttribPointer(ptLoc.size, 1, gl.FLOAT, false, 32, 28);
    gl.depthMask(false);
    gl.drawArrays(gl.POINTS, 0, count);
    gl.depthMask(true);
    gl.disableVertexAttribArray(ptLoc.pos); gl.disableVertexAttribArray(ptLoc.col);
    gl.disableVertexAttribArray(ptLoc.alpha); gl.disableVertexAttribArray(ptLoc.size);
    gl.useProgram(prog);
  }

  // Turn an overlay layer (heat/cooling/conn) on or off: flip the flag, build
  // its cached mesh on first enable, run/stop the conn pulse loop, and sync the
  // matching toolbar button. Shared by the toggle click handler and the 3D11
  // view-restore so both stay in step.
  function setOverlay(k, on) {
    if (k === 'heat') {
      showHeat = on;
      if (on && !heatMesh) {
        var hsrc = curState._src || curState;       // CFG2: the field comes from the real state
        if (!heatField) heatField = (NS.engine && NS.engine.computeHeatField) ? NS.engine.computeHeatField(hsrc, hsrc) : null;
        heatMesh = makeMesh(buildHeat(curState, heatField));
      }
    } else if (k === 'cooling') {
      showCooling = on;
      if (on && !coolMesh) coolMesh = makeMesh(buildCooling(curState));
    } else if (k === 'air') {
      showAir = on;                                   // E24
      if (on) startAir(); else if (!(showConn && connBeads && connBeads.length)) stopAllAnim();
    } else {
      showConn = on;
      if (on && !connMesh) connMesh = makeMesh(buildConn(curState));
      if (on) startConnAnim(); else stopConnAnim();   // 3D10 pulse loop
    }
    var btn = overlay && overlay.querySelector('.hr-3d-toggle[data-3d="' + k + '"]');
    if (btn) { btn.classList.toggle('on', on); btn.setAttribute('aria-pressed', on ? 'true' : 'false'); }
  }

  // 3D11: capture the live camera + overlay toggles before teardown.
  function snapshotView() {
    if (!cam) return;
    lastView = {
      cam: { mode: cam.mode, az: cam.az, el: cam.el, dist: cam.dist,
             target: cam.target.slice(), eye: cam.eye.slice(), yaw: cam.yaw, pitch: cam.pitch },
      showHeat: showHeat, showCooling: showCooling, showConn: showConn, showAir: showAir
    };
  }

  // 3D11: reapply a saved snapshot to a freshly-opened view. The camera is
  // clamped into the (possibly resized) room so a stale vantage can't strand
  // the user off-scene; the overlays rebuild via setOverlay (which re-marks
  // the toolbar + restarts the pulse loop).
  function applyLastView(st) {
    if (!lastView) return;
    var v = lastView, W = st.widthTiles, H = st.heightTiles, ch = roomCeilH(st);
    if (v.cam && cam) {
      cam.mode = v.cam.mode;
      cam.az = v.cam.az; cam.el = v.cam.el; cam.yaw = v.cam.yaw; cam.pitch = v.cam.pitch;
      cam.dist = Math.max(0.6, Math.min(200, v.cam.dist));
      cam.target = [ Math.max(0, Math.min(W, v.cam.target[0])),
                     Math.max(0, Math.min(ch, v.cam.target[1])),
                     Math.max(0, Math.min(H, v.cam.target[2])) ];
      cam.eye = [ Math.max(-1, Math.min(W + 1, v.cam.eye[0])),
                  Math.max(0.1, Math.min(ch - 0.1, v.cam.eye[1])),
                  Math.max(-1, Math.min(H + 1, v.cam.eye[2])) ];
    }
    if (v.showCooling) setOverlay('cooling', true);
    if (v.showConn)    setOverlay('conn', true);
    if (v.showHeat)    setOverlay('heat', true);
    if (v.showAir)     setOverlay('air', true);
  }

  // ── GL plumbing ───────────────────────────────────────────────────────
  // World position rides through to the fragment shader so we can compute a
  // view-dependent specular sheen (uEye) for the data-hall lighting model.
  var VS = 'attribute vec3 aPos;attribute vec3 aNormal;attribute vec3 aColor;attribute float aAlpha;attribute vec2 aUV;' +
    'uniform mat4 uMVP;varying vec3 vN;varying vec3 vC;varying float vA;varying vec3 vW;varying vec2 vUV;' +
    'void main(){gl_Position=uMVP*vec4(aPos,1.0);vN=aNormal;vC=aColor;vA=aAlpha;vW=aPos;vUV=aUV;}';
  // Key directional + dimmer fill + a hemisphere ambient (cool sky from
  // above, warm-dark floor bounce from below), plus a Blinn-Phong sheen
  // applied only to up-facing surfaces - so the floor / device tops read as
  // a subtly reflective hard floor while the rack sides stay matte.
  var FS = 'precision mediump float;' +
    'varying vec3 vN;varying vec3 vC;varying float vA;varying vec3 vW;varying vec2 vUV;' +
    'uniform vec3 uLight;uniform vec3 uFill;uniform vec3 uEye;uniform float uAlpha;uniform float uEmissive;' +
    'uniform sampler2D uTex;uniform float uUseTex;' +
    'void main(){' +
      'vec3 N=normalize(vN);' +
      'float key=max(dot(N,uLight),0.0);' +
      'float fil=max(dot(N,uFill),0.0);' +
      'vec3 col;float outA;' +
      'if(uUseTex>0.5){' +
        // 3D12: real stencil art - keep it bright + readable (the 2D faces are
        // unshaded) with only a slight directional cue; texture alpha lets a
        // device's transparent corners show the chassis behind it.
        'vec4 t=texture2D(uTex,vUV);' +
        'col=t.rgb*(0.82+0.30*key+0.12*fil);' +
        'outA=t.a*uAlpha;' +
      '}else{' +
        'vec3 sky=vec3(0.52,0.57,0.63);vec3 grd=vec3(0.16,0.15,0.14);' +
        'vec3 amb=mix(grd,sky,N.y*0.5+0.5);' +
        'col=vC*(amb*0.62+0.60*key+0.20*fil);' +
        'vec3 V=normalize(uEye-vW);vec3 Hh=normalize(uLight+V);' +
        'float up=smoothstep(0.55,0.95,N.y);' +
        'float spec=pow(max(dot(N,Hh),0.0),48.0)*up*0.30;' +
        'col+=vec3(spec);' +
        // uEmissive=1 -> ignore lighting, emit the raw vertex colour (the 3D10
        // traffic-pulse beads glow regardless of which way their facets face).
        'col=mix(col,vC,uEmissive);' +
        'outA=vA*uAlpha;' +
      '}' +
      'gl_FragColor=vec4(col,outA);' +
    '}';

  // E24: round, soft point sprites for the airflow particles; aSize is a
  // world size, turned into pixels by the distance (uPx: pixels a unit at
  // distance one).
  var PVS = 'attribute vec3 aPos;attribute vec3 aColor;attribute float aAlpha;attribute float aSize;' +
    'uniform mat4 uMVP;uniform float uPx;varying vec3 vC;varying float vA;' +
    'void main(){gl_Position=uMVP*vec4(aPos,1.0);gl_PointSize=clamp(aSize*uPx/gl_Position.w,1.5,18.0);vC=aColor;vA=aAlpha;}';
  var PFS = 'precision mediump float;varying vec3 vC;varying float vA;' +
    'void main(){vec2 d=gl_PointCoord-vec2(0.5);float r2=dot(d,d);if(r2>0.25)discard;' +
    'gl_FragColor=vec4(vC,vA*(1.0-smoothstep(0.10,0.25,r2)));}';
  var FOVY = Math.PI / 3.4;

  function compile(gl, type, src) {
    var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  }

  // ── module state ──────────────────────────────────────────────────────
  var overlay = null, gl = null, prog = null, raf = 0;
  var listeners = [], buffers = [], loc = null;   // loc: cached attrib locations
  // cam.mode 'orbit' uses {az,el,dist,target}; 'walk'/'fly' use {eye,yaw,pitch}.
  var cam = null;
  var walkAabbs = [];   // rack footprint AABBs for walk-mode collision
  var locked = false;   // pointer-lock engaged (walk/fly mouse-look)
  // Static meshes built once (split for the 3D9 camera-fade: content +
  // floor + four walls + ceiling beams are uploaded separately so render()
  // can drop the occluding ones to 25% alpha). Overlay meshes build lazily
  // on first toggle and cache, so toggling a layer never rebuilds.
  var staticMesh = null, floorMesh = null, ceilMesh = null, wallMeshes = null;
  var heatMesh = null, coolMesh = null, connMesh = null;
  // 3D12: real Visio-stencil art textured onto device cold-faces (the same
  // images/faces/<id>-front.png the 2D rack view ships via UI16, gated by the
  // same Hotrack.faces allow-list). `artQuadData` collects per-id face-quad
  // geometry during buildStatic; `artMeshes` are the uploaded pos/nrm/uv meshes;
  // `faceTex` caches one GL texture per id (async-loaded, POT-resized, mipmapped).
  // Procedural faces stay drawn underneath as the fallback until/if a texture
  // loads. Per-session (the GL context is recreated each open), freed in close().
  var faceTex = {}, artMeshes = [], artQuadData = {};
  // 3D10: animated traffic pulses along the connection cable runs. `connPaths`
  // holds each link's polyline (+ arc-length table, cap/load/over); `connBeads`
  // is the precomputed per-bead phase/speed/tint; `connBeadMesh` is a single
  // dynamic mesh re-uploaded each animation frame. The rAF loop runs ONLY while
  // Connections is on (and a build actually has wired links).
  var connPaths = null, connBeads = null, connBeadMesh = null;
  var connAnim = { raf: 0, last: 0 };
  // 3D11: snapshot of the camera + overlay toggles from the previous 3D
  // session, restored on the next open() so switching 2D<->3D is seamless.
  // Session-scoped (survives close/open within the page; not persisted).
  var lastView = null;
  var curState = null, heatField = null, showHeat = false, showCooling = false, showConn = false;
  // E24: the airflow particles, their point program and dynamic buffer.
  var showAir = false, airSim = null, airPts = null, airBuf = null, airRec = 0, ptProg = null, ptLoc = null;

  function on(el, ev, fn, opts) { el.addEventListener(ev, fn, opts); listeners.push([el, ev, fn, opts]); }

  function open(st) {
    if (overlay) return;
    if (!st) st = NS.ui && NS.ui.getState && NS.ui.getState();
    if (!st) return;

    overlay = document.createElement('div');
    overlay.className = 'hr-3d';
    overlay.innerHTML =
      '<canvas class="hr-3d-canvas"></canvas>' +
      '<div class="hr-3d-bar">' +
        '<span class="hr-3d-title">3D View</span>' +
        '<span class="hr-3d-hint">Drag to pan · Right-drag to rotate · Wheel to zoom · Esc to exit</span>' +
        // Orbit / Walk / Fly selector is hidden for now (user request); the
        // mode machinery stays wired so it can be un-hidden later. The view
        // is locked to orbit.
        '<span class="hr-3d-modes" role="group" aria-label="Camera mode" style="display:none">' +
          '<button type="button" class="hr-3d-mode on" data-mode="orbit" aria-pressed="true" title="Orbit the room (drag + wheel)">Orbit</button>' +
          '<button type="button" class="hr-3d-mode" data-mode="walk" aria-pressed="false" title="Walk at eye height (WASD + mouse-look, collides with walls and racks)">Walk</button>' +
          '<button type="button" class="hr-3d-mode" data-mode="fly" aria-pressed="false" title="Free-fly (WASD + Q/E + mouse-look)">Fly</button>' +
        '</span>' +
        '<button type="button" class="hr-3d-toggle" data-3d="cooling" aria-pressed="false" title="Show cooling diffusers">Cooling</button>' +
        '<button type="button" class="hr-3d-toggle" data-3d="conn" aria-pressed="false" title="Show connections (ISP + cable runs)">Connections</button>' +
        '<button type="button" class="hr-3d-toggle" data-3d="heat" aria-pressed="false" title="Toggle the heat-field floor overlay">Heat</button>' +
        '<button type="button" class="hr-3d-toggle" data-3d="air" aria-pressed="false" title="Show how the air moves: cold blue, warm red">Airflow</button>' +
        '<button type="button" class="hr-3d-exit" aria-label="Exit 3D view">Exit 3D</button>' +
      '</div>';
    document.body.appendChild(overlay);
    document.documentElement.classList.add('hr-3d-active');

    var canvas = overlay.querySelector('.hr-3d-canvas');
    try { gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl'); } catch (e) { gl = null; }
    if (!gl) { showFallback(); return; }

    prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    gl.useProgram(prog);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0.04, 0.06, 0.07, 1);
    loc = { pos: gl.getAttribLocation(prog, 'aPos'), nrm: gl.getAttribLocation(prog, 'aNormal'),
            col: gl.getAttribLocation(prog, 'aColor'), alpha: gl.getAttribLocation(prog, 'aAlpha'),
            uv: gl.getAttribLocation(prog, 'aUV') };
    faceTex = {}; artMeshes = [];   // 3D12: fresh per session (GL context is new)
    ptProg = gl.createProgram();    // E24: airflow point sprites
    gl.attachShader(ptProg, compile(gl, gl.VERTEX_SHADER, PVS));
    gl.attachShader(ptProg, compile(gl, gl.FRAGMENT_SHADER, PFS));
    gl.linkProgram(ptProg);
    ptLoc = { pos: gl.getAttribLocation(ptProg, 'aPos'), col: gl.getAttribLocation(ptProg, 'aColor'),
              alpha: gl.getAttribLocation(ptProg, 'aAlpha'), size: gl.getAttribLocation(ptProg, 'aSize'),
              mvp: gl.getUniformLocation(ptProg, 'uMVP'), px: gl.getUniformLocation(ptProg, 'uPx') };
    gl.useProgram(prog);

    st = worldState(st);                 // CFG2/CFG3: 2 ft units, from the 1 inch grid
    curState = st;
    showHeat = showCooling = showConn = showAir = false;
    airSim = null; airPts = null; airBuf = null; airRec = 0;   // E24
    heatField = null;   // computed lazily when the heat layer is first shown
    heatMesh = coolMesh = connMesh = null;
    connPaths = connBeads = connBeadMesh = null;
    connAnim.raf = 0;

    var sb = buildStatic(st);   // built once, as separable structure meshes
    staticMesh = makeMesh(sb.content);
    floorMesh  = makeMesh(sb.floor);
    ceilMesh   = makeMesh(sb.ceil);
    wallMeshes = { n: makeMesh(sb.walls.n), s: makeMesh(sb.walls.s),
                   e: makeMesh(sb.walls.e), w: makeMesh(sb.walls.w),
                   glass: makeMesh(sb.walls.glass),     // W2: glass panes
                   inner: sb.walls.inner.map(function (iw) {   // F48
                     return { side: iw.side, at: iw.at, mesh: makeMesh(iw.mesh) };
                   }) };
    // 3D12: upload one textured face-mesh per art id + kick off its async
    // texture load (pops in over the procedural face when ready).
    for (var aid in artQuadData) {
      var ad = artQuadData[aid];
      artMeshes.push({ id: aid, mesh: makeTexMesh(ad.P, ad.N, ad.UV) });
      ensureFaceTexture(aid);
    }

    // camera framed on the room (orbit default; walk/fly fields seeded so a
    // mode switch has sensible state even before the first move).
    cam = defaultCam(st);
    walkAabbs = rackFootprints(st);

    wireInput(canvas);
    updateModeUI();
    var toggles = overlay.querySelectorAll('.hr-3d-toggle');
    for (var ti = 0; ti < toggles.length; ti++) {
      on(toggles[ti], 'click', function () {
        var k = this.getAttribute('data-3d');
        var cur = (k === 'heat') ? showHeat : (k === 'cooling') ? showCooling : (k === 'air') ? showAir : showConn;
        setOverlay(k, !cur);
        render();   // just draw/hide the cached overlay - no rebuild
      });
    }
    // 3D11: re-enter where we left off - restore the camera vantage + which
    // overlays were on, so 2D-edit / 3D-look round-trips don't reset the view.
    applyLastView(st);
    // E24: opened from the 2D Airflow layer, the air shows here too.
    if (!showAir && NS.ui && NS.ui.currentLayer && NS.ui.currentLayer() === 'airflow') setOverlay('air', true);
    resize();
    on(window, 'resize', resize);
    render();
  }

  // The default orbit vantage framed on the room (used by open() and by
  // resetView()). walk/fly fields are seeded so a mode switch has sane state.
  function defaultCam(st) {
    var W = st.widthTiles, H = st.heightTiles, span = Math.max(W, H);
    return { mode: 'orbit', az: -0.9, el: 0.75, dist: span * 1.25, target: [W / 2, 0.8, H / 2],
             eye: walkStart(st), yaw: 0, pitch: 0 };
  }

  // Where walk mode starts: the room's center, or (F26) the center of the
  // nearest floor tile when the center tile is blocked.
  function walkStart(st) {
    var W = st.widthTiles, H = st.heightTiles;
    var bg = blockedGrid(st), blk = bg.blk, BW = bg.W, BH = bg.H, TS = bg.ts;   // CFG2: real tiles
    var cx = Math.min(BW - 1, Math.floor(BW / 2)), cz = Math.min(BH - 1, Math.floor(BH / 2));
    if (!blk || !blk[cz * BW + cx]) return [W / 2, EYE_H, H / 2];
    var best = null, bestD = Infinity;
    for (var z = 0; z < BH; z++) {
      for (var x = 0; x < BW; x++) {
        if (blk[z * BW + x]) continue;
        var d = (x - cx) * (x - cx) + (z - cz) * (z - cz);
        if (d < bestD) { bestD = d; best = [(x + 0.5) * TS, EYE_H, (z + 0.5) * TS]; }
      }
    }
    return best || [W / 2, EYE_H, H / 2];
  }
  // Reset the camera to the default vantage. Called when the user switches
  // scenarios or starts a new build (via ui.setState) so 3D doesn't re-enter
  // a stale 3D11 lastView from a different layout. Clears lastView (so the NEXT
  // open() frames fresh) and, if 3D is currently open, snaps the live camera +
  // redraws.
  function resetView() {
    lastView = null;
    if (overlay && cam && curState) { cam = defaultCam(curState); render(); }
  }

  // Upload one mesh's four attribute arrays into GL buffers. Buffers are
  // tracked in `buffers` and freed wholesale by close().
  function makeMesh(a) {
    function buf(data) {
      var b = gl.createBuffer(); buffers.push(b);
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      return b;
    }
    return { count: a.count, pos: buf(a.pos), nrm: buf(a.nrm), col: buf(a.col), alpha: buf(a.alpha) };
  }

  // Re-upload new data into an existing mesh's buffers (3D10 animated beads).
  // Reuses the already-tracked buffer objects, so close() still frees them.
  function updateMesh(m, a) {
    m.count = a.count;
    gl.bindBuffer(gl.ARRAY_BUFFER, m.pos);   gl.bufferData(gl.ARRAY_BUFFER, a.pos,   gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, m.nrm);   gl.bufferData(gl.ARRAY_BUFFER, a.nrm,   gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, m.col);   gl.bufferData(gl.ARRAY_BUFFER, a.col,   gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, m.alpha); gl.bufferData(gl.ARRAY_BUFFER, a.alpha, gl.DYNAMIC_DRAW);
  }

  // 3D12: a textured face-mesh carries pos/nrm/UV (no per-vertex colour/alpha).
  function makeTexMesh(P, N, UV) {
    function buf(arr) { var b = gl.createBuffer(); buffers.push(b); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(arr), gl.STATIC_DRAW); return b; }
    return { count: P.length / 3, pos: buf(P), nrm: buf(N), uv: buf(UV) };
  }
  // Create the GL texture for an art id and async-load images/faces/<id>-front.png.
  // POT-resized (1024x512) so generateMipmap works -> clean minification from orbit.
  function ensureFaceTexture(id) {
    if (faceTex[id]) return;
    var src = NS.faces && NS.faces.frontArt(id);
    if (!src) return;
    var entry = { tex: gl.createTexture(), loaded: false };
    faceTex[id] = entry;
    var img = new Image();
    img.onload = function () {
      if (!gl || faceTex[id] !== entry) return;   // 3D view closed/reopened mid-load
      var cnv = document.createElement('canvas'); cnv.width = 1024; cnv.height = 512;
      cnv.getContext('2d').drawImage(img, 0, 0, 1024, 512);
      gl.bindTexture(gl.TEXTURE_2D, entry.tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cnv);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.generateMipmap(gl.TEXTURE_2D);
      entry.loaded = true;
      render();   // redraw so the art pops in over the procedural face
    };
    img.onerror = function () { entry.failed = true; };
    img.src = src;
  }
  function drawArtMesh(m, texId) {
    var te = faceTex[texId];
    if (!m || !m.count || !te || !te.loaded) return;   // until loaded, the procedural face shows
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, te.tex);
    gl.uniform1i(gl.getUniformLocation(prog, 'uTex'), 0);
    gl.uniform1f(gl.getUniformLocation(prog, 'uUseTex'), 1);
    gl.bindBuffer(gl.ARRAY_BUFFER, m.pos); gl.enableVertexAttribArray(loc.pos); gl.vertexAttribPointer(loc.pos, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, m.nrm); gl.enableVertexAttribArray(loc.nrm); gl.vertexAttribPointer(loc.nrm, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, m.uv);  gl.enableVertexAttribArray(loc.uv);  gl.vertexAttribPointer(loc.uv, 2, gl.FLOAT, false, 0, 0);
    // colour/alpha unused here (uUseTex=1) - disable the arrays + set safe generics.
    gl.disableVertexAttribArray(loc.col);   gl.vertexAttrib3f(loc.col, 0, 0, 0);
    gl.disableVertexAttribArray(loc.alpha); gl.vertexAttrib1f(loc.alpha, 1);
    gl.drawArrays(gl.TRIANGLES, 0, m.count);
    gl.disableVertexAttribArray(loc.uv);
    gl.uniform1f(gl.getUniformLocation(prog, 'uUseTex'), 0);
  }

  function drawMesh(m) {
    if (!m || !m.count) return;
    gl.disableVertexAttribArray(loc.uv);   // 3D12: procedural meshes carry no UV
    gl.bindBuffer(gl.ARRAY_BUFFER, m.pos);   gl.enableVertexAttribArray(loc.pos);   gl.vertexAttribPointer(loc.pos, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, m.nrm);   gl.enableVertexAttribArray(loc.nrm);   gl.vertexAttribPointer(loc.nrm, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, m.col);   gl.enableVertexAttribArray(loc.col);   gl.vertexAttribPointer(loc.col, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, m.alpha); gl.enableVertexAttribArray(loc.alpha); gl.vertexAttribPointer(loc.alpha, 1, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLES, 0, m.count);
  }

  // Orbit eye derived from az/el/dist around the target.
  function orbitEye() {
    var ce = Math.cos(cam.el), se = Math.sin(cam.el), ca = Math.cos(cam.az), sa = Math.sin(cam.az);
    return [ cam.target[0] + cam.dist * ce * sa,
             cam.target[1] + cam.dist * se,
             cam.target[2] + cam.dist * ce * ca ];
  }
  // Actual camera eye (orbit derives it; walk/fly store it directly).
  function eyePos() { return cam.mode === 'orbit' ? orbitEye() : [cam.eye[0], cam.eye[1], cam.eye[2]]; }
  // Unit forward direction from yaw (around Y) + pitch (up/down).
  function forwardVec() {
    var cp = Math.cos(cam.pitch);
    return [cp * Math.sin(cam.yaw), Math.sin(cam.pitch), cp * Math.cos(cam.yaw)];
  }
  // The point the camera looks at.
  function lookTarget() {
    if (cam.mode === 'orbit') return cam.target;
    var f = forwardVec(), e = cam.eye;
    return [e[0] + f[0], e[1] + f[1], e[2] + f[2]];
  }

  // Pan the orbit target across the view plane by a pixel delta. The eye is
  // derived from the target, so this slides the whole view; the step scales
  // with zoom (dist) so it feels consistent at any distance.
  function panOrbit(dx, dy) {
    var eye = orbitEye();
    var fx = cam.target[0]-eye[0], fy = cam.target[1]-eye[1], fz = cam.target[2]-eye[2];
    var fl = Math.hypot(fx, fy, fz) || 1; fx/=fl; fy/=fl; fz/=fl;
    // right = normalize(cross(fwd, worldUp)); up = cross(right, fwd)
    var rx = -fz, ry = 0, rz = fx, rl = Math.hypot(rx, ry, rz) || 1; rx/=rl; rz/=rl;
    var ux = ry*fz - rz*fy, uy = rz*fx - rx*fz, uz = rx*fy - ry*fx;
    var k = cam.dist * 0.0016;
    cam.target[0] += -dx*k*rx + dy*k*ux;
    cam.target[1] +=             dy*k*uy;
    cam.target[2] += -dx*k*rz + dy*k*uz;
  }

  // Rack body AABBs (matching buildStatic) used for walk-mode collision.
  function rackFootprints(st) {
    var out = [], racks = st.racks || [];
    for (var i = 0; i < racks.length; i++) out.push(rackWorldBox(racks[i]));
    // E22: nor through an in-row cooler.
    inrowCoolers(st).forEach(function (c) { out.push(inrowBox(c, st._ts || 1)); });
    // W1: interior walls are solid, except where a door is. CFG3: a run is
    // `len` long.
    var hw = WALL_T / 2, wl = st._ts || 1;
    (st.walls || []).forEach(function (w) {
      if (w.door) return;
      var L = (w.len != null) ? w.len : wl;
      if (w.o === 'h') out.push({ x0: w.x, x1: w.x + L, z0: w.y - hw, z1: w.y + hw });
      else             out.push({ x0: w.x - hw, x1: w.x + hw, z0: w.y, z1: w.y + L });
    });
    // F26: blocked floor is solid too, so walk mode stays on the floor.
    var bg = blockedGrid(st), TS = bg.ts;
    if (bg.blk && NS.room.blockedRects) {
      NS.room.blockedRects(st._src || st).forEach(function (b) {
        out.push({ x0: b[0] * TS, x1: b[2] * TS, z0: b[1] * TS, z1: b[3] * TS });
      });
    }
    return out;
  }

  // Walk collision: keep the eye inside the room (perimeter walls) and out of
  // rack footprints, sliding along whichever axis is clear.
  function resolveWalk(x, z, nx, nz) {
    var W = curState.widthTiles, H = curState.heightTiles, R = WALK_R;
    function blocked(px, pz) {
      if (px < WALL_T + R || px > W - WALL_T - R || pz < WALL_T + R || pz > H - WALL_T - R) return true;
      for (var i = 0; i < walkAabbs.length; i++) {
        var a = walkAabbs[i];
        if (px > a.x0 - R && px < a.x1 + R && pz > a.z0 - R && pz < a.z1 + R) return true;
      }
      return false;
    }
    if (!blocked(nx, nz)) return [nx, nz];
    if (!blocked(nx, z))  return [nx, z];   // slide along X
    if (!blocked(x, nz))  return [x, nz];   // slide along Z
    return [x, z];
  }

  // Move the walk/fly eye by a world delta. Walk stays at eye height + collides;
  // fly is free (clamped loosely to the room volume so you can't lose the scene).
  function moveEye(dx, dy, dz) {
    if (cam.mode === 'walk') {
      var r = resolveWalk(cam.eye[0], cam.eye[2], cam.eye[0] + dx, cam.eye[2] + dz);
      cam.eye[0] = r[0]; cam.eye[2] = r[1]; cam.eye[1] = EYE_H;
    } else {
      var W = curState.widthTiles, H = curState.heightTiles, ch = roomCeilH(curState);
      cam.eye[0] = Math.max(-1, Math.min(W + 1, cam.eye[0] + dx));
      cam.eye[1] = Math.max(0.1, Math.min(ch - 0.1, cam.eye[1] + dy));
      cam.eye[2] = Math.max(-1, Math.min(H + 1, cam.eye[2] + dz));
    }
  }

  var HINTS = {
    orbit: 'Drag to pan · Right-drag to rotate · Wheel to zoom · Esc to exit',
    walk:  'Click for mouse-look · Drag to look · WASD to walk · Esc to exit',
    fly:   'Drag to look · WASD + Q/E to fly · Wheel to dolly · Esc to exit'
  };

  function updateModeUI() {
    if (!overlay) return;
    var mb = overlay.querySelectorAll('.hr-3d-mode');
    for (var i = 0; i < mb.length; i++) {
      var act = mb[i].getAttribute('data-mode') === cam.mode;
      mb[i].classList.toggle('on', act);
      mb[i].setAttribute('aria-pressed', act ? 'true' : 'false');
    }
    var hint = overlay.querySelector('.hr-3d-hint');
    if (hint) hint.textContent = HINTS[cam.mode] || '';
  }

  // Switch camera mode, carrying the current view across so the transition is
  // continuous (orbit eye/target <-> walk/fly eye + yaw/pitch).
  function setMode(m) {
    if (!cam || m === cam.mode) return;
    if (m === 'orbit') {
      var f = forwardVec(), e = cam.eye, D = 6;
      cam.target = [e[0] + f[0] * D, e[1] + f[1] * D, e[2] + f[2] * D];
      cam.dist = D;
      var vy = Math.max(-1, Math.min(1, -f[1]));
      cam.el = Math.max(-1.5, Math.min(1.5, Math.asin(vy)));
      cam.az = Math.atan2(-f[0], -f[2]);
    } else {
      // Coming from ORBIT: seed eye from the orbit vantage looking at the
      // target. Coming from the OTHER first-person mode: keep eye + yaw/pitch
      // (just re-grounded below for walk) so walk<->fly is continuous.
      if (cam.mode === 'orbit') {
        var oe = orbitEye();
        cam.eye = [oe[0], oe[1], oe[2]];
        var d = [cam.target[0] - cam.eye[0], cam.target[1] - cam.eye[1], cam.target[2] - cam.eye[2]];
        var hyp = Math.hypot(d[0], d[2]) || 1e-3;
        cam.yaw = Math.atan2(d[0], d[2]);
        cam.pitch = Math.atan2(d[1], hyp);
      }
      if (m === 'walk') {
        cam.eye[1] = EYE_H;
        cam.eye[0] = Math.max(WALL_T + WALK_R, Math.min(cam.eye[0], curState.widthTiles - WALL_T - WALK_R));
        cam.eye[2] = Math.max(WALL_T + WALK_R, Math.min(cam.eye[2], curState.heightTiles - WALL_T - WALK_R));
        cam.pitch = Math.max(-0.6, Math.min(0.4, cam.pitch));
      }
    }
    cam.mode = m;
    updateModeUI();
    render();
  }

  function resize() {
    if (!overlay) return;
    var canvas = overlay.querySelector('.hr-3d-canvas');
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var w = overlay.clientWidth, h = overlay.clientHeight;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
    gl.viewport(0, 0, canvas.width, canvas.height);
    render();
  }

  function render() {
    if (!gl || !staticMesh) return;
    var canvas = overlay.querySelector('.hr-3d-canvas');
    var aspect = canvas.width / Math.max(1, canvas.height);
    var proj = perspective(FOVY, aspect, 0.05, 500);
    var view = lookAt(eyePos(), lookTarget(), [0, 1, 0]);
    var mvp = mul(proj, view);
    gl.uniformMatrix4fv(gl.getUniformLocation(prog, 'uMVP'), false, new Float32Array(mvp));
    var L = [0.45, 0.92, 0.35], ll = 1 / Math.hypot(L[0],L[1],L[2]);
    gl.uniform3f(gl.getUniformLocation(prog, 'uLight'), L[0]*ll, L[1]*ll, L[2]*ll);
    var F = [-0.5, 0.35, -0.6], lf = 1 / Math.hypot(F[0],F[1],F[2]);
    gl.uniform3f(gl.getUniformLocation(prog, 'uFill'), F[0]*lf, F[1]*lf, F[2]*lf);
    var e = eyePos();
    gl.uniform3f(gl.getUniformLocation(prog, 'uEye'), e[0], e[1], e[2]);
    var uAlphaLoc = gl.getUniformLocation(prog, 'uAlpha');
    function setA(a) { gl.uniform1f(uAlphaLoc, a); }
    var uEmisLoc = gl.getUniformLocation(prog, 'uEmissive');
    gl.uniform1f(uEmisLoc, 0);
    gl.uniform1f(gl.getUniformLocation(prog, 'uUseTex'), 0);   // 3D12: textured-face flag off by default

    // 3D9: fade structure that sits between the eye and the racks. A wall is
    // occluding when the eye is on its (outer) side of room centre; the floor
    // occludes when the eye drops below it; the ceiling beams occlude when the
    // eye rises above them. Faded pieces draw LAST (translucent over the
    // opaque scene) so the cutaway blends correctly.
    var ceilH = roomCeilH(curState), cxc = curState.widthTiles / 2, czc = curState.heightTiles / 2;
    var FADE = 0.25;
    var fW = e[0] < cxc, fE = e[0] > cxc, fN = e[2] < czc, fS = e[2] > czc;
    var fFloor = e[1] < 0.05, fCeil = e[1] > ceilH;
    // F48: a wall along blocked floor fades only when the eye is on its
    // blocked side; from the floor side it never stands in front of the room.
    function innerFaded(iw) {
      return iw.side === 'n' ? e[2] < iw.at : iw.side === 's' ? e[2] > iw.at
           : iw.side === 'w' ? e[0] < iw.at : e[0] > iw.at;
    }

    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // opaque pass: content always; structure only where NOT faded
    setA(1);
    drawMesh(staticMesh);
    // 3D12: real stencil art over the procedural device faces (opaque; texture
    // alpha lets transparent corners show the chassis). Never faded (content).
    for (var ai = 0; ai < artMeshes.length; ai++) drawArtMesh(artMeshes[ai].mesh, artMeshes[ai].id);
    if (!fFloor) drawMesh(floorMesh);
    if (!fCeil)  drawMesh(ceilMesh);
    if (!fN) drawMesh(wallMeshes.n);
    if (!fS) drawMesh(wallMeshes.s);
    if (!fE) drawMesh(wallMeshes.e);
    if (!fW) drawMesh(wallMeshes.w);
    wallMeshes.inner.forEach(function (iw) { if (!innerFaded(iw)) drawMesh(iw.mesh); });
    // overlays (cooling/conn opaque; heat carries its own 0.6 per-vertex alpha)
    if (showCooling) drawMesh(coolMesh);
    if (showConn) {
      drawMesh(connMesh);
      if (connBeadMesh) {   // 3D10: emissive traffic-pulse beads glow over the cables
        gl.uniform1f(uEmisLoc, 1);
        drawMesh(connBeadMesh);
        gl.uniform1f(uEmisLoc, 0);
      }
    }
    if (showHeat) drawMesh(heatMesh);
    if (showAir) drawAir(new Float32Array(mvp));   // E24: after the opaque scene, before the faded structure

    // translucent pass: the occluding structure at 25% (drawn last)
    setA(FADE);
    if (fFloor) drawMesh(floorMesh);
    if (fCeil)  drawMesh(ceilMesh);
    if (fN) drawMesh(wallMeshes.n);
    if (fS) drawMesh(wallMeshes.s);
    if (fE) drawMesh(wallMeshes.e);
    if (fW) drawMesh(wallMeshes.w);
    wallMeshes.inner.forEach(function (iw) { if (innerFaded(iw)) drawMesh(iw.mesh); });
    setA(1);
    // W2: glass panes last, translucent on their own, without writing depth
    // so whatever sits behind them still draws through.
    if (wallMeshes.glass && wallMeshes.glass.count) {
      gl.depthMask(false);
      drawMesh(wallMeshes.glass);
      gl.depthMask(true);
    }
  }

  function wireInput(canvas) {
    var drag = null;
    on(canvas, 'pointerdown', function (ev) {
      // walk/fly: a click engages pointer-lock mouse-look; drag-look is the
      // fallback until (or instead of) lock.
      if (cam.mode !== 'orbit' && canvas.requestPointerLock) {
        try { canvas.requestPointerLock(); } catch (e) {}
      }
      drag = { x: ev.clientX, y: ev.clientY, btn: ev.button };
      try { canvas.setPointerCapture(ev.pointerId); } catch (e) {}
    });
    // suppress the browser context menu so right-drag can rotate the orbit
    on(canvas, 'contextmenu', function (ev) { ev.preventDefault(); });
    on(canvas, 'pointermove', function (ev) {
      if (!drag || document.pointerLockElement === canvas) return;   // locked -> mouselook handler drives it
      var dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
      drag.x = ev.clientX; drag.y = ev.clientY;
      if (cam.mode === 'orbit') {
        // left-drag pans the target across the view; right-drag rotates.
        if (drag.btn === 2) {
          cam.az -= dx * 0.008;
          // 3D9: allow negative elevation so the camera can drop below the
          // data-center floor and look up into the racks (clamped just shy of
          // straight down/up to avoid the lookAt up-vector flipping).
          cam.el = Math.max(-1.5, Math.min(1.5, cam.el + dy * 0.006));
        } else {
          panOrbit(dx, dy);
        }
      } else {
        cam.yaw -= dx * 0.005;
        cam.pitch = Math.max(-1.4, Math.min(1.4, cam.pitch - dy * 0.005));
      }
      render();
    });
    on(canvas, 'pointerup', function () { drag = null; });
    on(canvas, 'pointercancel', function () { drag = null; });

    // Pointer-lock mouse-look (walk/fly).
    on(document, 'mousemove', function (ev) {
      if (document.pointerLockElement !== canvas) return;
      cam.yaw -= ev.movementX * 0.0022;
      cam.pitch = Math.max(-1.4, Math.min(1.4, cam.pitch - ev.movementY * 0.0022));
      render();
    });
    on(document, 'pointerlockchange', function () { locked = (document.pointerLockElement === canvas); });

    on(canvas, 'wheel', function (ev) {
      ev.preventDefault();
      if (cam.mode === 'orbit') {
        cam.dist = Math.max(0.6, Math.min(200, cam.dist * (ev.deltaY > 0 ? 1.12 : 1 / 1.12)));
      } else {
        var f = forwardVec(), s = (ev.deltaY > 0 ? -0.6 : 0.6);   // dolly along view
        moveEye(f[0] * s, cam.mode === 'fly' ? f[1] * s : 0, f[2] * s);
      }
      render();
    }, { passive: false });

    on(overlay.querySelector('.hr-3d-exit'), 'click', close);
    var mb = overlay.querySelectorAll('.hr-3d-mode');
    for (var i = 0; i < mb.length; i++) on(mb[i], 'click', function () { setMode(this.getAttribute('data-mode')); });

    on(document, 'keydown', function (ev) {
      if (ev.key === 'Escape') { escClose(ev); return; }
      if (cam.mode === 'orbit') return;   // orbit: drag + wheel only
      var step = 0.4, k = ev.key.toLowerCase(), moved = true;
      var right = [Math.cos(cam.yaw), 0, -Math.sin(cam.yaw)];   // strafe axis
      if (cam.mode === 'walk') {
        var fwd = [Math.sin(cam.yaw), 0, Math.cos(cam.yaw)];    // horizontal heading
        if (k === 'w')      moveEye(fwd[0]*step, 0, fwd[2]*step);
        else if (k === 's') moveEye(-fwd[0]*step, 0, -fwd[2]*step);
        else if (k === 'a') moveEye(-right[0]*step, 0, -right[2]*step);
        else if (k === 'd') moveEye(right[0]*step, 0, right[2]*step);
        else moved = false;
      } else {   // fly: full 3D heading + vertical
        var f = forwardVec();
        if (k === 'w')      moveEye(f[0]*step, f[1]*step, f[2]*step);
        else if (k === 's') moveEye(-f[0]*step, -f[1]*step, -f[2]*step);
        else if (k === 'a') moveEye(-right[0]*step, 0, -right[2]*step);
        else if (k === 'd') moveEye(right[0]*step, 0, right[2]*step);
        else if (k === 'q') moveEye(0, step, 0);
        else if (k === 'e') moveEye(0, -step, 0);
        else moved = false;
      }
      if (moved) { ev.preventDefault(); render(); }
    });
  }

  // Shown when WebGL can't be obtained: drop the (blank) canvas + hint and
  // present a centered explanation with a way back to the 2D app.
  function showFallback() {
    overlay.classList.add('hr-3d-nogl');
    var cv = overlay.querySelector('.hr-3d-canvas'); if (cv && cv.parentNode) cv.parentNode.removeChild(cv);
    var hint = overlay.querySelector('.hr-3d-hint'); if (hint && hint.parentNode) hint.parentNode.removeChild(hint);
    var panel = document.createElement('div');
    panel.className = 'hr-3d-fallback';
    panel.innerHTML =
      '<h2>3D View Unavailable</h2>' +
      '<p>This browser or device does not have WebGL available, so the data-center 3D view cannot render.</p>' +
      '<p class="hr-3d-fallback-tip">Try enabling hardware acceleration or updating your browser, or continue in the 2D view.</p>' +
      '<button type="button" class="hr-3d-fallback-btn">Return to 2D View</button>';
    overlay.appendChild(panel);
    on(panel.querySelector('.hr-3d-fallback-btn'), 'click', close);
    var barExit = overlay.querySelector('.hr-3d-bar .hr-3d-exit');
    if (barExit) on(barExit, 'click', close);
    on(document, 'keydown', escClose);
  }

  function escClose(ev) {
    if (ev && ev.key !== 'Escape') return;
    // While pointer-locked (walk/fly), Esc just releases the lock; the view
    // stays. A second Esc (unlocked) closes the 3D view.
    if (document.pointerLockElement) { try { document.exitPointerLock(); } catch (e) {} return; }
    close();
  }

  function close() {
    snapshotView();   // 3D11: remember camera + overlay toggles for the next open()
    if (document.pointerLockElement && document.exitPointerLock) { try { document.exitPointerLock(); } catch (e) {} }
    locked = false;
    stopAllAnim();    // 3D10/E24: kill the animation loop so it can't fire after teardown
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    for (var i = 0; i < listeners.length; i++) {
      var L = listeners[i];
      try { L[0].removeEventListener(L[1], L[2], L[3]); } catch (e) {}
    }
    listeners = [];
    if (gl) for (var b = 0; b < buffers.length; b++) gl.deleteBuffer(buffers[b]);
    if (gl) for (var ftk in faceTex) { if (faceTex[ftk] && faceTex[ftk].tex) gl.deleteTexture(faceTex[ftk].tex); }   // 3D12
    if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
    overlay = null; gl = null; prog = null; cam = null; loc = null;
    staticMesh = floorMesh = ceilMesh = wallMeshes = null;
    heatMesh = coolMesh = connMesh = null;
    faceTex = {}; artMeshes = []; artQuadData = {};   // 3D12
    connPaths = connBeads = connBeadMesh = null;
    walkAabbs = [];
    buffers = []; curState = null; heatField = null; showHeat = showCooling = showConn = showAir = false;
    airSim = null; airPts = null; airBuf = null; ptProg = null; ptLoc = null;   // E24
    document.documentElement.classList.remove('hr-3d-active');
  }

  NS.threed = { open: open, close: close, resetView: resetView };
})(window.Hotrack = window.Hotrack || {});
