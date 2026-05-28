/*
 * Hotrack constraint engine: pure functions over a room state.
 *
 * Inputs are read-only; outputs are fresh objects. No DOM, no globals.
 *
 *   summarizeRack(rack, catalog) ........... per-rack totals
 *   summarizeRoom(room, catalog) ........... whole-room totals + per-rack
 *   validateBuild(room, catalog) ........... [{severity, code, location, msg}]
 *   getSourceCells(rack) ................... heat sources for a rack
 *   computeHeatField(room, catalog, opts) .. Float32Array(W*H) heat map
 */
(function (NS) {
  'use strict';

  var data = NS.data;

  // ---- per-rack summary ------------------------------------------------

  function summarizeRack(rack, catalog) {
    var uUsed = 0, watts = 0, btu = 0;
    var bwUp = 0, bwDn = 0;
    var abilities = Object.create(null);
    var vmCapacity = 0, gpuCount = 0, storageTB = 0, cost = 0;
    var deviceCount = 0;
    var slots = rack && rack.slots ? rack.slots : [];
    var uMax = (rack && rack.rackUnits) || 48;
    var maxW = (rack && rack.maxWatts) || 10000;

    for (var i = 0; i < slots.length; i++) {
      var s = slots[i];
      if (!s || !s.cid) continue;
      var e = data.getEntry(s.cid, catalog && catalog.customCatalog);
      if (!e) continue;
      uUsed   += e.u || 0;
      watts   += e.watts || 0;
      btu     += data.btuOf(e);
      bwUp    += e.bwUpBps || 0;
      bwDn    += e.bwDownBps || 0;
      vmCapacity += e.vmCapacity || 0;
      gpuCount   += e.gpuCount || 0;
      storageTB  += e.storageTB || 0;
      cost       += e.cost || 0;
      deviceCount++;
      if (e.abilities) {
        for (var a = 0; a < e.abilities.length; a++) {
          abilities[e.abilities[a]] = (abilities[e.abilities[a]] || 0) + 1;
        }
      }
    }
    return {
      uUsed: uUsed, uMax: uMax,
      watts: watts, maxWatts: maxW, btu: btu,
      bwUpBps: bwUp, bwDownBps: bwDn,
      abilities: abilities,
      vmCapacity: vmCapacity, gpuCount: gpuCount, storageTB: storageTB,
      cost: cost, deviceCount: deviceCount,
      overU: uUsed > uMax, overWatts: watts > maxW
    };
  }

  // ---- whole-room summary ---------------------------------------------

  function summarizeRoom(room, catalog) {
    var perRack = [];
    var watts = 0, btu = 0, bwUp = 0, bwDn = 0;
    var vm = 0, gpu = 0, storage = 0, cost = 0, devices = 0;
    var abilities = Object.create(null);

    for (var i = 0; i < room.racks.length; i++) {
      var r = room.racks[i];
      var s = summarizeRack(r, catalog);
      perRack.push({ rackId: r.id, summary: s });
      watts += s.watts; btu += s.btu;
      bwUp += s.bwUpBps; bwDn += s.bwDownBps;
      vm   += s.vmCapacity; gpu += s.gpuCount; storage += s.storageTB;
      cost += s.cost; devices += s.deviceCount;
      for (var k in s.abilities) {
        abilities[k] = (abilities[k] || 0) + s.abilities[k];
      }
    }
    return {
      watts: watts, btu: btu,
      bwUpBps: bwUp, bwDownBps: bwDn,
      vmCapacity: vm, gpuCount: gpu, storageTB: storage,
      cost: cost, deviceCount: devices,
      rackCount: room.racks.length,
      abilities: abilities,
      powerCap: room.powerWatts || 0,
      coolingCap: room.coolingBtu || 0,
      powerHeadroom: (room.powerWatts || 0) - watts,
      coolingHeadroom: (room.coolingBtu || 0) - btu,
      perRack: perRack
    };
  }

  // ---- validation ------------------------------------------------------

  function findings(room, catalog) {
    var out = [];
    var cat = catalog || {};
    var i, j, r, s;
    for (i = 0; i < room.racks.length; i++) {
      r = room.racks[i];
      s = summarizeRack(r, cat);
      if (s.overU) {
        out.push({ severity: 'error', code: 'RACK_OVER_U',
          location: { kind: 'rack', rackId: r.id },
          message: r.label + ' exceeds ' + s.uMax + 'U (using ' + s.uUsed + ').' });
      }
      if (s.overWatts) {
        out.push({ severity: 'error', code: 'RACK_OVER_WATTS',
          location: { kind: 'rack', rackId: r.id },
          message: r.label + ' draws ' + Math.round(s.watts) +
            ' W (max ' + s.maxWatts + ').' });
      }
      // slot overlap check
      var occ = new Array(r.rackUnits || 48);
      for (j = 0; j < r.slots.length; j++) {
        var sl = r.slots[j];
        if (!sl || !sl.cid) continue;
        var e = data.getEntry(sl.cid, cat.customCatalog);
        if (!e) {
          out.push({ severity: 'error', code: 'MISSING_DEVICE_DEF',
            location: { kind: 'slot', rackId: r.id, uStart: sl.u },
            message: 'Unknown device "' + sl.cid + '" in ' + r.label + '.' });
          continue;
        }
        for (var k = sl.u; k < sl.u + (e.u || 1); k++) {
          if (occ[k]) {
            out.push({ severity: 'error', code: 'SLOT_OVERLAP',
              location: { kind: 'slot', rackId: r.id, uStart: sl.u },
              message: 'Devices overlap at U' + (k + 1) + ' in ' + r.label + '.' });
          } else {
            occ[k] = true;
          }
        }
      }
    }
    var rs = summarizeRoom(room, cat);
    if (rs.powerCap && rs.watts > rs.powerCap) {
      out.push({ severity: 'error', code: 'ROOM_OVER_POWER',
        location: { kind: 'room' },
        message: 'Room draws ' + Math.round(rs.watts) + ' W (cap ' + rs.powerCap + ').' });
    }
    if (rs.coolingCap && rs.btu > rs.coolingCap) {
      out.push({ severity: 'error', code: 'ROOM_OVER_COOLING',
        location: { kind: 'room' },
        message: 'Heat output ' + Math.round(rs.btu) + ' BTU/hr exceeds cooling ' +
          rs.coolingCap + '.' });
    }
    var budget = room.scenario && room.scenario.locked && room.scenario.locked.budgetUsd;
    if (budget != null && rs.cost > budget) {
      out.push({ severity: 'error', code: 'ROOM_OVER_BUDGET',
        location: { kind: 'room' },
        message: 'Build costs $' + Math.round(rs.cost).toLocaleString() +
          ' (budget $' + budget.toLocaleString() + ').' });
    }
    if (rs.bwUpBps < 0 || rs.bwDownBps < 0) {
      out.push({ severity: 'warn', code: 'BW_NEG',
        location: { kind: 'room' },
        message: 'Negative bandwidth aggregate (data error).' });
    }
    return out;
  }

  // ---- heat map --------------------------------------------------------

  // Hot side per orientation. Cold side is opposite.
  // Rack lives at (gridCell[0], gridCell[1]) on the W*H grid.
  function hotNeighbor(rack) {
    var x = rack.gridCell[0], y = rack.gridCell[1];
    switch (rack.orientation) {
      case 'N': return { x: x,     y: y - 1 };  // hot points north
      case 'S': return { x: x,     y: y + 1 };
      case 'E': return { x: x + 1, y: y };
      case 'W': return { x: x - 1, y: y };
      default:  return { x: x,     y: y - 1 };
    }
  }

  function clampCell(c, W, H, fallback) {
    if (c.x < 0 || c.x >= W || c.y < 0 || c.y >= H) {
      return { x: fallback.x, y: fallback.y };
    }
    return c;
  }

  function getSourceCells(rack, W, H, catalog) {
    var btu = summarizeRack(rack, catalog).btu;
    var body = { x: rack.gridCell[0], y: rack.gridCell[1] };
    var hot = hotNeighbor(rack);
    hot = clampCell(hot, W, H, body);
    return [{ x: hot.x, y: hot.y, btu: btu }];
  }

  function computeHeatField(room, catalog, opts) {
    var W = room.widthTiles | 0;
    var H = room.heightTiles | 0;
    if (W <= 0 || H <= 0) return { field: new Float32Array(0), max: 0, W: 0, H: 0 };

    var iters = (opts && opts.iterations) || 12;
    if (W * H > 4000) iters = Math.min(iters, 6);

    var N = W * H;
    var S = new Float32Array(N);
    for (var i = 0; i < room.racks.length; i++) {
      var srcs = getSourceCells(room.racks[i], W, H, catalog);
      for (var k = 0; k < srcs.length; k++) {
        var idx = srcs[k].y * W + srcs[k].x;
        S[idx] += srcs[k].btu;
      }
    }
    var F = new Float32Array(S);
    var Fp = new Float32Array(N);
    var loss = 0.92, src = 0.08;
    for (var it = 0; it < iters; it++) {
      for (var y = 0; y < H; y++) {
        for (var x = 0; x < W; x++) {
          var p = y * W + x;
          var c = F[p];
          var n = (y > 0)     ? F[p - W] : c;
          var s = (y < H - 1) ? F[p + W] : c;
          var w = (x > 0)     ? F[p - 1] : c;
          var e = (x < W - 1) ? F[p + 1] : c;
          Fp[p] = ((n + s + w + e + c) * 0.2) * loss + S[p] * src;
        }
      }
      // swap F and Fp
      var tmp = F; F = Fp; Fp = tmp;
    }
    var max = 0;
    for (var m = 0; m < N; m++) if (F[m] > max) max = F[m];
    return { field: F, max: max, W: W, H: H };
  }

  // ---- color stop interpolation (for ui.js) ---------------------------
  //
  // E7: 9-stop HSL palette (deep-blue → blue → cyan → green → lime →
  // yellow → orange → red → dark-red). The previous 3-segment ramp
  // collapsed most of the mid range into one big yellow band; the
  // finer stops give adjacent temperatures distinct shades so the
  // overhead heat overlay reads as a continuous gradient (paired with
  // ui.renderHeat's offscreen-canvas bilinear interpolation).

  var HEAT_STOPS = [
    // [t, hueDeg, sat%, lum%]
    [0.000, 240, 70, 22],   // deep blue / navy
    [0.125, 220, 70, 35],   // blue
    [0.250, 195, 80, 45],   // cyan
    [0.375, 160, 65, 45],   // green
    [0.500,  85, 75, 50],   // lime
    [0.625,  55, 90, 55],   // yellow
    [0.750,  30, 95, 50],   // orange
    [0.875,  10, 90, 50],   // red
    [1.000,   0, 85, 38]    // dark red
  ];

  function lerp(a, b, t) { return a + (b - a) * t; }

  function heatColorHSL(t) {
    if (t <= 0) {
      var s0 = HEAT_STOPS[0];
      return { h: s0[1], s: s0[2], l: s0[3] };
    }
    if (t >= 1) {
      var sN = HEAT_STOPS[HEAT_STOPS.length - 1];
      return { h: sN[1], s: sN[2], l: sN[3] };
    }
    for (var i = 0; i < HEAT_STOPS.length - 1; i++) {
      var a = HEAT_STOPS[i], b = HEAT_STOPS[i + 1];
      if (t >= a[0] && t < b[0]) {
        var u = (t - a[0]) / (b[0] - a[0]);
        return { h: lerp(a[1], b[1], u), s: lerp(a[2], b[2], u), l: lerp(a[3], b[3], u) };
      }
    }
    var sF = HEAT_STOPS[HEAT_STOPS.length - 1];
    return { h: sF[1], s: sF[2], l: sF[3] };
  }

  function heatColor(t) {
    var c = heatColorHSL(t);
    return 'hsl(' + c.h.toFixed(0) + ',' + c.s.toFixed(0) + '%,' + c.l.toFixed(0) + '%)';
  }

  // HSL → RGB. h ∈ [0,360], s/l ∈ [0,1]. Returns { r, g, b } ∈ [0,255].
  // Used by ui.renderHeat to write pixel-level ImageData on the small
  // offscreen heat canvas before drawImage upscales with smoothing.
  function hslToRgb(h, s, l) {
    var c = (1 - Math.abs(2 * l - 1)) * s;
    var hp = h / 60;
    var x = c * (1 - Math.abs((hp % 2) - 1));
    var r1, g1, b1;
    if      (hp < 1) { r1 = c; g1 = x; b1 = 0; }
    else if (hp < 2) { r1 = x; g1 = c; b1 = 0; }
    else if (hp < 3) { r1 = 0; g1 = c; b1 = x; }
    else if (hp < 4) { r1 = 0; g1 = x; b1 = c; }
    else if (hp < 5) { r1 = x; g1 = 0; b1 = c; }
    else             { r1 = c; g1 = 0; b1 = x; }
    var m = l - c / 2;
    return {
      r: Math.round((r1 + m) * 255),
      g: Math.round((g1 + m) * 255),
      b: Math.round((b1 + m) * 255)
    };
  }

  function heatColorRGB(t) {
    var c = heatColorHSL(t);
    return hslToRgb(c.h, c.s / 100, c.l / 100);
  }

  NS.engine = {
    summarizeRack: summarizeRack,
    summarizeRoom: summarizeRoom,
    validateBuild: findings,
    getSourceCells: getSourceCells,
    computeHeatField: computeHeatField,
    heatColor: heatColor,
    heatColorRGB: heatColorRGB
  };
})(window.Hotrack = window.Hotrack || {});
