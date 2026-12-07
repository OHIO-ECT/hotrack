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

  // E3: a UPS's backup capacity. `vaCapacity` (VA) is an editable per-device
  // field; when absent it falls back to the VA rating parsed from the name
  // (e.g. "3 kVA", "3000VA", "16kVA"). Watts = VA x ~0.9 power factor
  // (VA != W, a teaching point). Returns 0 if neither source yields a rating.
  var UPS_POWER_FACTOR = 0.9;
  function upsCapacityVA(e) {
    if (e && e.vaCapacity > 0) return e.vaCapacity;
    var m = /(\d+(?:\.\d+)?)\s*(k?)\s*VA/i.exec((e && e.name) || '');
    if (!m) return 0;
    return parseFloat(m[1]) * (m[2] ? 1000 : 1);
  }
  function upsCapacityW(e) { return Math.round(upsCapacityVA(e) * UPS_POWER_FACTOR); }

  // ---- per-rack summary ------------------------------------------------

  // R6: every device record in a rack, its U slots then its two side rails.
  function rackRecords(rack) {
    var out = [];
    if (!rack) return out;
    var sl = rack.slots || [], rl = rack.rails || [];
    for (var i = 0; i < sl.length; i++) if (sl[i] && sl[i].cid) out.push(sl[i]);
    for (var j = 0; j < rl.length; j++) if (rl[j] && rl[j].cid) out.push(rl[j]);
    return out;
  }

  // R7: what the rack's PDUs can carry: the sum of their continuous ratings
  // (80% of amps x volts, data.pduRating), slots and side rails alike.
  // `list` is each rated PDU's rating; `unrated` counts PDUs whose name and
  // plug give none.
  function rackPduCap(rack, catalog) {
    var recs = rackRecords(rack), w = 0, list = [], unrated = 0;
    for (var i = 0; i < recs.length; i++) {
      var e = recs[i] && recs[i].cid && data.getEntry(recs[i].cid, catalog && catalog.customCatalog);
      if (!e || e.category !== 'pdu') continue;
      var rt = data.pduRating(e);
      if (rt) { w += rt.watts; list.push(rt); } else unrated++;
    }
    return { watts: w, count: list.length, list: list, unrated: unrated };
  }

  function summarizeRack(rack, catalog) {
    var uUsed = 0, watts = 0, btu = 0;
    var bwUp = 0, bwDn = 0;
    var abilities = Object.create(null);
    var vmCapacity = 0, gpuCount = 0, storageTB = 0, cost = 0, rentMo = 0;
    var deviceCount = 0;
    // E3: UPS runtime accumulators (this rack's own UPS units).
    var upsCount = 0, upsCapW = 0, upsEnergyWmin = 0, protectedW = 0, criticalCount = 0;
    var slots = rackRecords(rack);                 // R6: the side rails count too
    var uMax = (rack && rack.rackUnits) || 48;
    // R7: a rack set to follow its PDUs is capped at their rating; with no
    // rated PDU (or set to Typed) the typed Max W applies.
    var pduCap = rackPduCap(rack, catalog);
    var capFromPdus = !!(rack && rack.capFromPdus) && pduCap.watts > 0;
    var maxW = capFromPdus ? pduCap.watts : ((rack && rack.maxWatts) || 10000);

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
      // A switch is a network device - it never contributes VMs/GPUs/storage,
      // even if stale data (or an old share code) carries those fields.
      var isSwitch = e.category === 'switch';
      vmCapacity += isSwitch ? 0 : (e.vmCapacity || 0);
      gpuCount   += isSwitch ? 0 : (e.gpuCount || 0);
      storageTB  += isSwitch ? 0 : (e.storageTB || 0);
      // E12: a leased device's purchase price stays out of capex; its monthly
      // rate joins opex instead. A bought device contributes its purchase price.
      if (s.rent) rentMo += data.rentOf(e);
      else        cost   += e.cost || 0;
      deviceCount++;
      // E3: UPS supplies; everything else is load the UPS must back.
      if (e.category === 'ups') {
        var cw = upsCapacityW(e);
        upsCount++; upsCapW += cw; upsEnergyWmin += cw * (e.runtimeMinAtLoad || 0);
      } else {
        protectedW += e.watts || 0;
        if (isSwitch || e.category === 'firewall' || e.category === 'server' || e.category === 'gpu' || e.category === 'nas') criticalCount++;
      }
      if (e.abilities) {
        for (var a = 0; a < e.abilities.length; a++) {
          abilities[e.abilities[a]] = (abilities[e.abilities[a]] || 0) + 1;
        }
      }
    }
    // Runtime scales inversely with load: battery energy (W*min) is fixed, so
    // runtime = energy / load (half the load ~ double the runtime). Overload =
    // load exceeds combined UPS capacity (the UPS can't even carry it).
    var upsOverload = upsCount > 0 && upsCapW > 0 && protectedW > upsCapW;
    var runtimeMin = (upsCount > 0 && upsEnergyWmin > 0)
      ? (protectedW > 0 ? upsEnergyWmin / protectedW : Infinity)
      : 0;
    return {
      uUsed: uUsed, uMax: uMax,
      watts: watts, maxWatts: maxW, btu: btu,
      pdu: pduCap, capFromPdus: capFromPdus,          // R7
      bwUpBps: bwUp, bwDownBps: bwDn,
      abilities: abilities,
      vmCapacity: vmCapacity, gpuCount: gpuCount, storageTB: storageTB,
      cost: cost, rentMo: rentMo, deviceCount: deviceCount,
      overU: uUsed > uMax, overWatts: watts > maxW,
      ups: { count: upsCount, capW: upsCapW, protectedW: protectedW,
             runtimeMin: runtimeMin, overload: upsOverload, hasCritical: criticalCount > 0 }
    };
  }

  // ---- whole-room summary ---------------------------------------------

  function summarizeRoom(room, catalog) {
    var perRack = [];
    var watts = 0, btu = 0, bwUp = 0, bwDn = 0;
    var vm = 0, gpu = 0, storage = 0, cost = 0, rentMo = 0, devices = 0;
    var abilities = Object.create(null);

    for (var i = 0; i < room.racks.length; i++) {
      var r = room.racks[i];
      var s = summarizeRack(r, catalog);
      perRack.push({ rackId: r.id, summary: s });
      watts += s.watts; btu += s.btu;
      bwUp += s.bwUpBps; bwDn += s.bwDownBps;
      vm   += s.vmCapacity; gpu += s.gpuCount; storage += s.storageTB;
      cost += s.cost; rentMo += s.rentMo || 0; devices += s.deviceCount;
      // E12: the rack FRAME itself is priced - bought adds to capex, leased to opex.
      if (r.rent) rentMo += (r.rentUsdMo || 0);
      else        cost   += (r.cost || 0);
      for (var k in s.abilities) {
        abilities[k] = (abilities[k] || 0) + s.abilities[k];
      }
    }
    // E8: cool sources carry capex (cost) + opex (watts). Fan power
    // counts against the room power budget; the BTU they remove is
    // modeled separately in computeHeatField, so it isn't added to
    // `btu` here.
    var coolCost = baseCoolCost(room);     // baseline cost to cool the empty room to desiredTempF
    var coolWatts = 0;
    if (room.coolSources) {
      for (var ci = 0; ci < room.coolSources.length; ci++) {
        coolCost  += room.coolSources[ci].cost  || 0;
        coolWatts += room.coolSources[ci].watts || 0;
      }
    }
    // N1: uplinks are network gear - their capex/opex join the equipment
    // bucket (a default-tool uplink is free; catalog uplinks carry a price).
    // N7: the per-uplink monthly ISP fee is recurring opex, accumulated
    // separately (NOT into capex `cost`) and surfaced like E9's powerCost.
    var ispCostMo = 0;
    if (room.uplinks) {
      for (var ui = 0; ui < room.uplinks.length; ui++) {
        cost  += room.uplinks[ui].cost  || 0;
        watts += room.uplinks[ui].watts || 0;
        ispCostMo += room.uplinks[ui].costMo || 0;
      }
    }
    // E17: the room-level UPS is priced infrastructure - its purchase joins
    // capex and its conversion/standby draw joins the room power budget (it is
    // NOT backed load; it's the thing doing the backing).
    if (room.dcUps && (room.dcUps.capKw || 0) > 0) {
      cost  += room.dcUps.cost  || 0;
      watts += room.dcUps.watts || 0;
    }
    var equipCost = cost;             // racks/devices/uplinks, before cooling
    var wallsCost = wallCost(room);   // W1/W2: interior walls + non-drywall outer walls
    var rwCost = racewaysCost(room);  // N10: overhead raceways, priced by the foot
    cost  += coolCost + wallsCost + rwCost;
    watts += coolWatts;
    var isp = ispUsage(room, catalog);
    var cc  = coolingCapacity(room);
    return {
      watts: watts, btu: btu,
      powerCost: powerCost(watts),    // E9: escalating electricity opex (recurring; not in capex budget)
      ispCostMo: ispCostMo,           // N7: recurring flat monthly ISP fee (opex; not in capex budget)
      rentCostMo: rentMo,             // E12: monthly lease cost of leased equipment (opex; excluded from capex)
      ispUsage: isp,                  // E10: usage-based ISP opex at a progressive rate (recurring)
      ispCapBps: isp.connectedCapBps, // F25: capacity of the ISPs at least one rack is wired to
      resilience: powerResilience(room, catalog),   // E4: power-cut posture (generator / UPS-only / off)
      bwUpBps: bwUp, bwDownBps: bwDn,
      vmCapacity: vm, gpuCount: gpu, storageTB: storage,
      cost: cost, equipCost: equipCost, coolCost: coolCost, wallCost: wallsCost,
      racewayCost: rwCost,            // N10
      racewayFeet: racewaysFeet(room),
      coolWatts: coolWatts,
      deviceCount: devices,
      rackCount: room.racks.length,
      abilities: abilities,
      powerCap: room.powerWatts || 0,
      // F25: the cooling cap is the room's own plant plus the supply
      // diffusers' BTU/hr the returns take back (see coolingCapacity).
      coolingBase: cc.base,
      coolingAdded: Math.round(cc.added),
      coolingCap: Math.round(cc.total),
      powerHeadroom: (room.powerWatts || 0) - watts,
      coolingHeadroom: Math.round(cc.total) - btu,
      perRack: perRack
    };
  }

  // ---- validation ------------------------------------------------------

  function findings(room, catalog) {
    var out = [];
    var cat = catalog || {};
    // E4/E18: per-rack backing (local UPS + cross-rack PDU feed + room UPS) so
    // the UPS warning reflects whether a rack is ACTUALLY backed, not just
    // whether it has a UPS of its own.
    var rez = powerResilience(room, cat);
    var i, j, r, s;
    for (i = 0; i < room.racks.length; i++) {
      r = room.racks[i];
      s = summarizeRack(r, cat);
      // Display label (matches room.labelFor's "R<n>" auto-label; engine can't
      // reach up to room.js, so mirror the convention here).
      var label = r.label || ('R' + (i + 1));
      if (s.overU) {
        out.push({ severity: 'error', code: 'RACK_OVER_U',
          location: { kind: 'rack', rackId: r.id },
          message: label + ' exceeds ' + s.uMax + 'U (using ' + s.uUsed + ').' });
      }
      if (s.overWatts) {
        out.push({ severity: 'error', code: 'RACK_OVER_WATTS',
          location: { kind: 'rack', rackId: r.id },
          message: label + ' draws ' + Math.round(s.watts) +
            ' W (max ' + s.maxWatts + (s.capFromPdus ? ', its PDUs\' rating' : '') + ').' });
      }
      // E3/E18: UPS coverage. A rack is "backed" if its critical load is carried
      // by its own UPS, by a PDU feed from a UPS in another rack, or by the room
      // UPS. Warn only when it's actually under-protected.
      var rb = rez.byRack && rez.byRack[r.id];
      if (s.ups && s.ups.hasCritical) {
        var load    = rb ? rb.load : (s.ups.protectedW || 0);
        var backedW = rb ? rb.prot : 0;
        if (backedW < load - 0.5) {
          if (backedW <= 0.5 && s.ups.count === 0) {
            out.push({ severity: 'warn', code: 'RACK_NO_UPS',
              location: { kind: 'rack', rackId: r.id },
              message: label + ' has powered equipment but no UPS, so it drops on a power cut.' });
          } else {
            out.push({ severity: 'warn', code: 'RACK_UPS_OVER',
              location: { kind: 'rack', rackId: r.id },
              message: label + ' is only partly backed (' + Math.round(backedW) + ' of ' +
                Math.round(load) + ' W); the rest drops on a power cut.' });
          }
        }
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
            message: 'Unknown device "' + sl.cid + '" in ' + label + '.' });
          continue;
        }
        for (var k = sl.u; k < sl.u + (e.u || 1); k++) {
          if (occ[k]) {
            out.push({ severity: 'error', code: 'SLOT_OVERLAP',
              location: { kind: 'slot', rackId: r.id, uStart: sl.u },
              message: 'Devices overlap at U' + (k + 1) + ' in ' + label + '.' });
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
    // A room with no plant of its own (cooling 0) has no cap to break, as before.
    if (rs.coolingBase && rs.btu > rs.coolingCap) {
      out.push({ severity: 'error', code: 'ROOM_OVER_COOLING',
        location: { kind: 'room' },
        message: 'Heat output ' + Math.round(rs.btu) + ' BTU/hr exceeds cooling ' +
          rs.coolingCap + (rs.coolingAdded > 0
            ? ' (' + rs.coolingBase + ' room + ' + rs.coolingAdded + ' from cooling units)' : '') + '.' });
    }
    // E20: cold supply needs a return path. If the supplies push more air than
    // the return vents (plus the base plant's diffuse room return) can pull
    // back, the surplus recirculates and that cold air does no cooling.
    var ccap = coolingCapacity(room);
    if (ccap.supCfm > 0 && ccap.returnedFrac < 0.85) {
      out.push({ severity: 'warn', code: 'COOL_RECIRC',
        location: { kind: 'room' },
        message: 'Cold supply exceeds return capacity: about ' +
          Math.round((1 - ccap.returnedFrac) * 100) +
          '% of the cold air recirculates (no cooling). Add or enlarge return vents.' });
    }
    // E23: supply air that goes past the racks it serves (bypass air).
    var bpa = bypassAir(room, cat), loose = { n: 0, cfm: 0 };
    for (var bpi = 0; bpi < bpa.pools.length; bpi++) {
      var bp = bpa.pools[bpi];
      if (!bp.racks.length) { loose.n++; loose.cfm += bp.supplyCfm; continue; }
      if (bp.frac < BYPASS_WARN || bp.bypassCfm < BYPASS_MIN_CFM) continue;
      out.push({ severity: 'warn', code: 'COOL_BYPASS',
        location: { kind: 'rack', rackId: bp.racks[0] },
        message: Math.round(bp.frac * 100) + '% of ' + (bp.row ? bp.label + '\'s supply air' : 'the supply air at ' + bp.label) +
          ' bypasses the equipment: the cooling there sends ' + Math.round(bp.supplyCfm).toLocaleString() +
          ' CFM and ' + (bp.racks.length === 1 ? 'the rack draws ' : 'the racks draw ') +
          (bp.rackCfm >= 0.5 ? Math.round(bp.rackCfm).toLocaleString() + '.' : 'none.') });
    }
    if (loose.n && loose.cfm >= BYPASS_MIN_CFM) {
      out.push({ severity: 'warn', code: 'COOL_BYPASS',
        location: { kind: 'room' },
        message: (loose.n === 1 ? 'A supply feeds no rack\'s front, so all ' : loose.n + ' supplies feed no rack\'s front, so all ') +
          Math.round(loose.cfm).toLocaleString() + ' CFM of ' + (loose.n === 1 ? 'its' : 'their') +
          ' air bypasses the equipment. Supply belongs on the cold aisle, in front of the racks.' });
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
    // E4: standby-generator coverage. An undersized generator can't carry the
    // load; a transfer time longer than the UPS runtime means the load goes
    // dark before the generator comes online (the UPS can't bridge the gap).
    var rez = rs.resilience;
    if (rez && rez.genUndersized) {
      out.push({ severity: 'warn', code: 'ROOM_GEN_UNDERSIZED',
        location: { kind: 'room' },
        message: 'Generator ' + Math.round(rez.genCapW) + ' W can\'t carry the ' +
          Math.round(rez.totalEquipW) + ' W load.' });
    } else if (rez && rez.genTransferGap) {
      out.push({ severity: 'warn', code: 'ROOM_GEN_TRANSFER',
        location: { kind: 'room' },
        message: 'UPS runtime (' + (Math.round(rez.runtimeMin * 10) / 10) +
          ' min) is shorter than the ' + rez.transferSec +
          ' s generator transfer, so load drops before the generator starts.' });
    }
    // N6: intra-rack switching capacity. Every non-switch device's traffic
    // must land on the rack's switch ports (east-west included, so the full
    // demand, NOT the intra-discounted figure). If a rack's gear needs more
    // Gbps than its switches provide, flag it - independent of any uplink.
    for (var sri = 0; sri < room.racks.length; sri++) {
      var srk = room.racks[sri];
      var nb = rackNetBw(srk, cat);
      if (nb.demandRaw > nb.cap) {
        var slbl = srk.label || ('R' + (sri + 1));
        out.push({ severity: 'error', code: 'RACK_SWITCH_OVER',
          location: { kind: 'rack', rackId: srk.id },
          message: nb.cap > 0
            ? (slbl + ' gear needs ' + fmtBps(nb.demandRaw) + ' of switching but its switches provide ' + fmtBps(nb.cap) + '.')
            : (slbl + ' gear needs ' + fmtBps(nb.demandRaw) + ' of switching but the rack has no switch.') });
      }
    }
    // N4: directed uplink tree. Each rack's OUT link must carry its
    // subtree's traffic (N12: between racks and internet) within the rack's own
    // switch (uplink) capacity; the ISP within its max Gbps; racks with
    // demand whose path never reaches an ISP get flagged.
    if ((room.uplinks && room.uplinks.length) || (room.links && room.links.length)) {
      var cinfo = connInfo(room, cat);
      for (var ri = 0; ri < room.racks.length; ri++) {
        var rk = room.racks[ri];
        var ric = cinfo.racks[rk.id];
        if (ric && ric.over) {
          var rlabel = rk.label || ('R' + (ri + 1));
          out.push({ severity: 'error', code: 'LINK_OVER',
            location: { kind: 'rack', rackId: rk.id },
            message: rlabel + ' uplink carries ' + fmtBps(ric.flow) +
              ' but its switches supply only ' + fmtBps(ric.cap) + '.' });
        }
      }
      // N9: a remote site's link runs at its own speed.
      var sn = 0;
      for (var si = 0; si < (room.uplinks || []).length; si++) {
        var su = room.uplinks[si];
        if (su.kind !== 'site') continue;
        sn++;
        var sic = cinfo.sites[su.id];
        if (sic && sic.over) {
          out.push({ severity: 'error', code: 'LINK_OVER',
            location: { kind: 'room' },
            message: (su.name || ('Site ' + sn)) + ' link carries ' + fmtBps(sic.flow) +
              ' but runs at only ' + fmtBps(sic.cap) + '.' });
        }
      }
      for (var ui = 0; ui < cinfo.uplinks.length; ui++) {
        var up = cinfo.uplinks[ui];
        if (up.over) {
          out.push({ severity: 'error', code: 'UPLINK_OVER',
            location: { kind: 'room' },
            message: 'ISP uplink carries ' + fmtBps(up.load) + ' (cap ' + fmtBps(up.cap) + ').' });
        }
      }
      var orphans = 0;
      for (var oi = 0; oi < room.racks.length; oi++) {
        var ork = room.racks[oi];
        var orc = cinfo.racks[ork.id];
        if (orc && orc.demand > 0 && !orc.reachesIsp) orphans++;
      }
      if (orphans > 0) {
        out.push({ severity: 'warn', code: 'RACK_NO_UPLINK',
          location: { kind: 'room' },
          message: orphans + ' rack' + (orphans > 1 ? 's' : '') +
            ' with uplink traffic not routed to an ISP.' });
      }
    }
    // E8: spatial-cooling teaching warning. Even when aggregate cooling
    // (the same cap ROOM_OVER_COOLING uses) is sufficient, a tile far from
    // any diffuser can still run hot. Flag the highest such tile so the
    // student gets pointed at placement, not capacity.
    if (room.coolSources && room.coolSources.length) {
      if (rs.coolingCap >= rs.btu && rs.btu > 0) {
        var hf = computeHeatField(room, room);
        var HOTSPOT_BTU = 1500;          // tile heat over this is "noticeable" after diffusion
        if (hf.peak > HOTSPOT_BTU) {      // CFG2: the hottest 2 ft square
          out.push({ severity: 'warn', code: 'ROOM_HOTSPOT',
            location: { kind: 'room' },
            message: 'Aggregate cooling sufficient, but a tile peaks at ' +
              Math.round(hf.peak) + ' BTU/hr; place a diffuser closer to the hot zone.' });
        }
      }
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

  function fmtBps(b) {
    if (!b) return '0 bps';
    if (b >= 1e12) return (b / 1e12).toFixed(1).replace(/\.0$/, '') + ' Tbps';
    if (b >= 1e9)  return (b / 1e9).toFixed(1).replace(/\.0$/, '')  + ' Gbps';
    if (b >= 1e6)  return (b / 1e6).toFixed(0) + ' Mbps';
    return Math.round(b) + ' bps';
  }

  // N4: a rack's network role splits by equipment - SWITCHES provide
  // uplink capacity (their bwUpBps), everything else (servers, GPU, NAS)
  // generates north-south demand (their bwUpBps). Returns raw bps for
  // both; the caller applies the intra-rack discount to demand.
  function rackNetBw(rack, catalog) {
    var cat = catalog || rack;
    var cap = 0, demandRaw = 0;
    var slots = rackRecords(rack);                 // R6
    for (var i = 0; i < slots.length; i++) {
      var s = slots[i];
      if (!s || !s.cid) continue;
      var e = data.getEntry(s.cid, cat && cat.customCatalog);
      if (!e || !e.bwUpBps) continue;
      if (e.category === 'switch') cap += e.bwUpBps;
      else                         demandRaw += e.bwUpBps;
    }
    return { cap: cap, demandRaw: demandRaw };
  }

  // N12: how the room's traffic splits. A device sends its NIC speed
  // (bwUpBps) times the average load (netLoadPct); of that, the in rack
  // share (intraRackPct) stays on the rack's own switch, the between racks
  // share (betweenRackPct) rides the links to the core rack, and the rest is
  // internet traffic. A room without netLoadPct (an older state) reads as
  // before N12: full NIC speed, 50% in rack, nothing between racks, the
  // rest to the internet. N13: a rack with its own `traffic`
  // ({ load, inRack, between }) uses that instead of the room's.
  function trafficMix(room, rack) {
    var c01 = function (v) { v = +v; return v > 0 ? (v < 1 ? v : 1) : 0; };
    var t = rack && rack.traffic;
    if (t) {
      var ti = c01(t.inRack), tb = Math.min(c01(t.between), 1 - ti);
      return { load: c01(t.load), inRack: ti, between: tb, internet: Math.max(0, 1 - ti - tb), own: true };
    }
    var legacy = !room || room.netLoadPct == null;
    var load = legacy ? 1 : c01(room.netLoadPct);
    var inr = (room && room.intraRackPct != null) ? c01(room.intraRackPct) : 0.5;
    var btw = (!legacy && room.betweenRackPct != null) ? Math.min(c01(room.betweenRackPct), 1 - inr) : 0;
    return { load: load, inRack: inr, between: btw, internet: Math.max(0, 1 - inr - btw) };
  }

  // N4/N12: flow each rack's traffic up the directed link tree, summing at
  // every hop. The rack whose OUT goes to the ISP (or the top of a chain
  // with no ISP) is the core: between-rack traffic travels up to it and
  // stops there, internet traffic goes on to the ISP. So a link into a rack
  // carries its subtree's between-rack plus internet traffic, and a link
  // into the ISP the internet traffic only. A rack's OUT link is capped by
  // that rack's switch capacity; the ISP by its own Network Gbps. A remote
  // site's measured traffic is all internet traffic. Returns:
  //   racks[id]    = { cap, line, own, demand, between, internet, inbound,
  //                    flow, outTo, over, reachesIsp }
  //                  line: its gear's NIC speed in all; demand: what leaves
  //                  the rack (between + internet); inbound: what its IN
  //                  port takes; flow: what its OUT link carries
  //   sites[id]    = the same for each remote site (N9): cap is its link's
  //                  speed, demand its own traffic
  //   uplinks[]    = { id, load, cap, over, feeders }   (ISPs only)
  //   links[]      = { from, to, load, cap, over }
  //   connectedRackIds = set of racks whose path reaches an ISP
  //   mix          = trafficMix(room)
  function connInfo(room, catalog) {
    var cat = catalog || room;
    var racks = (room && room.racks) || [];
    var uplinks = (room && room.uplinks) || [];
    var links = (room && room.links) || [];
    var mix = trafficMix(room);
    var out = { racks: Object.create(null), sites: Object.create(null), uplinks: [], links: [],
                connectedRackIds: Object.create(null), mix: mix };

    var rackById = Object.create(null);
    for (var i = 0; i < racks.length; i++) rackById[racks[i].id] = racks[i];
    // N9: uplink records with kind 'site' are remote sites, sources like a
    // rack; the rest are ISPs, the sinks.
    var upById = Object.create(null), siteById = Object.create(null), sites = [];
    for (var j = 0; j < uplinks.length; j++) {
      if (uplinks[j].kind === 'site') { siteById[uplinks[j].id] = uplinks[j]; sites.push(uplinks[j]); }
      else upById[uplinks[j].id] = uplinks[j];
    }

    // outTo[rackId] = destination endpoint id; children[id] = [rackIds feeding it].
    var outTo = Object.create(null), children = Object.create(null);
    for (var l = 0; l < links.length; l++) {
      var f = links[l].from, t = links[l].to;
      if ((rackById[f] || siteById[f]) && outTo[f] == null) {
        outTo[f] = t;
        (children[t] = children[t] || []).push(f);
      }
    }

    // Per-rack capacity + own traffic.
    for (var r = 0; r < racks.length; r++) {
      var bw = rackNetBw(racks[r], cat), rm = trafficMix(room, racks[r]), avg = bw.demandRaw * rm.load;
      out.racks[racks[r].id] = {
        cap: bw.cap, line: bw.demandRaw, own: !!rm.own,          // N13: own = its own traffic settings
        between: avg * rm.between, internet: avg * rm.internet,
        demand: avg * (rm.between + rm.internet), inbound: 0,
        flow: 0, outTo: outTo[racks[r].id] || null, over: false, reachesIsp: false
      };
    }
    for (var s = 0; s < sites.length; s++) {
      var sd = sites[s].demandBps || 0;
      out.sites[sites[s].id] = {
        cap: sites[s].maxBps || 0, line: sd,
        between: 0, internet: sd, demand: sd, inbound: 0,
        flow: 0, outTo: outTo[sites[s].id] || null, over: false, reachesIsp: false
      };
    }

    // Subtree sums (memoized; the graph is acyclic by construction): every
    // byte leaving the subtree (flowAll), and its internet traffic (flowNet).
    var memoAll = Object.create(null), memoNet = Object.create(null);
    function subtree(id, key, memo) {
      if (memo[id] != null) return memo[id];
      memo[id] = 0;                                  // guard against any stray cycle
      var rec = out.racks[id] || out.sites[id];
      var sum = rec ? rec[key] : 0;
      var kids = children[id] || [];
      for (var c = 0; c < kids.length; c++) sum += subtree(kids[c], key, memo);
      memo[id] = sum;
      return sum;
    }
    function flowAll(id) { return subtree(id, 'demand', memoAll); }
    function flowNet(id) { return subtree(id, 'internet', memoNet); }

    // reachesIsp: follow OUT links; true if the chain ends at an uplink.
    function reachesIsp(id) {
      var cur = id, guard = 0;
      while (cur != null && guard++ < 9999) {
        if (upById[cur]) return true;
        cur = outTo[cur] != null ? outTo[cur] : null;
      }
      return false;
    }

    for (var k = 0; k < racks.length; k++) {
      var id = racks[k].id, rec = out.racks[id];
      rec.flow = (rec.outTo != null && upById[rec.outTo]) ? flowNet(id) : flowAll(id);
      var feeds = children[id] || [];
      for (var fi = 0; fi < feeds.length; fi++) rec.inbound += flowAll(feeds[fi]);
      rec.reachesIsp = reachesIsp(id);
      if (rec.reachesIsp) out.connectedRackIds[id] = true;
      // Over when this rack has an OUT link it can't carry on its own
      // switch capacity (cap 0 with any flow is also over).
      if (rec.outTo != null) {
        rec.over = (rec.flow > rec.cap);
        out.links.push({ from: id, to: rec.outTo, load: rec.flow, cap: rec.cap, over: rec.over });
      }
    }
    // N9: each site's own link, capped by its speed.
    for (var sk = 0; sk < sites.length; sk++) {
      var sid = sites[sk].id, srec = out.sites[sid];
      srec.flow = flowAll(sid);
      srec.reachesIsp = reachesIsp(sid);
      if (srec.outTo != null) {
        srec.over = (srec.flow > srec.cap);
        out.links.push({ from: sid, to: srec.outTo, load: srec.flow, cap: srec.cap, over: srec.over, site: true });
      }
    }

    // ISP load = the internet traffic on the links that end at each ISP.
    for (var u = 0; u < uplinks.length; u++) {
      if (uplinks[u].kind === 'site') continue;      // N9: not an ISP
      var up = uplinks[u], load = 0;
      var feeders = children[up.id] || [];
      for (var ff = 0; ff < feeders.length; ff++) load += flowNet(feeders[ff]);
      out.uplinks.push({
        id: up.id, load: load, cap: up.maxBps || 0,
        over: (up.maxBps > 0 && load > up.maxBps),
        feeders: feeders.length                    // racks whose OUT link lands here
      });
    }
    return out;
  }

  // CFG2: tiles per 2 ft run, 1 on the 2 ft grid and 2 on the 1 ft grid
  // (room.gridScale's rule, kept here so the engine needs no room module).
  // A rack is k tiles wide and 2k deep. Each tile of its width is a lane,
  // and each lane has three k-tile bands, so a 2 ft square keeps its zone on
  // all four of its 1 ft tiles:
  //   intake   the k tiles in front (b = -1 .. -k), the cold aisle it draws on
  //   under    the front half of the rack (b = 0 .. k-1), where a floor
  //            supply feeds it from below
  //   exhaust  the back half (b = k .. 2k-1), where its heat lands
  // On the 2 ft grid each band is one tile: coldNeighbor, gridCell and
  // hotNeighbor, exactly as before. intake[j] is served by exhaust[k-1-j]
  // and under[j] by exhaust[j], one tile each, so drains spread evenly.
  function gridK(room) { return (room && room.tileFeet === 1) ? 2 : 1; }
  function rackLanes(rack, k) {
    k = k || 1;
    var h = hotDirVec(rack.orientation);
    var wd = (rack.orientation === 'E' || rack.orientation === 'W') ? [0, 1] : [1, 0];
    var x0 = rack.gridCell[0] | 0, y0 = rack.gridCell[1] | 0, out = [];
    for (var a = 0; a < k; a++) {
      var bx = x0 + a * wd[0], by = y0 + a * wd[1];
      var lane = { intake: [], under: [], exhaust: [] };
      for (var j = 0; j < k; j++) {
        lane.intake.push({ x: bx - (j + 1) * h[0], y: by - (j + 1) * h[1] });
        lane.under.push({ x: bx + j * h[0], y: by + j * h[1] });
        lane.exhaust.push({ x: bx + (k + j) * h[0], y: by + (k + j) * h[1] });
      }
      out.push(lane);
    }
    return out;
  }

  function clampCell(c, W, H, fallback) {
    if (c.x < 0 || c.x >= W || c.y < 0 || c.y >= H) {
      return { x: fallback.x, y: fallback.y };
    }
    return c;
  }

  // CFG2: a rack's heat lands on its exhaust band, split evenly across its
  // k x k tiles (the one hot tile, all of it, on the 2 ft grid). `k`
  // defaults to 1.
  function getSourceCells(rack, W, H, catalog, k) {
    var btu = summarizeRack(rack, catalog).btu;
    k = k || 1;
    if (k === 1) {
      var body = { x: rack.gridCell[0], y: rack.gridCell[1] };
      var hot = clampCell(hotNeighbor(rack), W, H, body);
      return [{ x: hot.x, y: hot.y, btu: btu }];
    }
    var lanes = rackLanes(rack, k), out = [];
    for (var i = 0; i < lanes.length; i++) {
      for (var j = 0; j < k; j++) {
        var hx = clampCell(lanes[i].exhaust[j], W, H, lanes[i].under[0]);
        out.push({ x: hx.x, y: hx.y, btu: btu / (k * k) });
      }
    }
    return out;
  }

  // UI7: hot-aisle / cold-aisle helper. Two racks placed back-to-back
  // (hot faces pointing toward each other across a narrow aisle) model
  // containment - their exhaust is managed, so each rack's hot-side
  // heat contribution is halved. Returns the set of "contained" rack
  // ids (heat deposit ×0.5) plus the aisle cells (for the UI highlight).
  function hotDirVec(o) {
    switch (o) {
      case 'N': return [0, -1];
      case 'S': return [0,  1];
      case 'E': return [1,  0];
      case 'W': return [-1, 0];
      default:  return [0, -1];
    }
  }
  function sgn(n) { return n > 0 ? 1 : (n < 0 ? -1 : 0); }

  function hotAisleInfo(room) {
    var contained = Object.create(null);
    var aisles = [];
    var racks = (room && room.racks) || [];
    // CFG2: spacings scale with the grid. Back to back is 4k - 1 tiles
    // between front rows; an aisle up to 3k tiles (6 ft) wider still counts.
    var k = gridK(room), sepLo = 4 * k - 1, sepHi = 4 * k - 1 + 3 * k;
    for (var i = 0; i < racks.length; i++) {
      for (var j = i + 1; j < racks.length; j++) {
        var A = racks[i], B = racks[j];
        var da = hotDirVec(A.orientation), db = hotDirVec(B.orientation);
        // Opposing orientations (N↔S or E↔W).
        if (da[0] !== -db[0] || da[1] !== -db[1]) continue;
        var dx = B.gridCell[0] - A.gridCell[0];
        var dy = B.gridCell[1] - A.gridCell[1];
        // The exhaust tile of each (CFG2: the row of its exhaust band nearest
        // its body, so the aisle covers both racks' whole back halves).
        var ha = rackLanes(A, k)[0].exhaust[0], hb = rackLanes(B, k)[0].exhaust[0];
        var cells, ln;
        if (da[1] !== 0) {                       // vertical facing (N/S)
          if (dx !== 0) continue;                // same column
          if (sgn(dy) !== da[1]) continue;       // B sits on A's HOT side (hot-aisle, not cold)
          var sepV = Math.abs(dy);
          if (sepV < sepLo || sepV > sepHi) continue;    // back-to-back (3) .. ~2-tile aisle (6) on 2 ft
          cells = [];
          for (ln = 0; ln < k; ln++) {
            for (var yy = Math.min(ha.y, hb.y); yy <= Math.max(ha.y, hb.y); yy++) {
              cells.push({ x: A.gridCell[0] + ln, y: yy });
            }
          }
        } else {                                  // horizontal facing (E/W)
          if (dy !== 0) continue;                // same row
          if (sgn(dx) !== da[0]) continue;
          var sepH = Math.abs(dx);
          if (sepH < sepLo || sepH > sepHi) continue;
          cells = [];
          for (ln = 0; ln < k; ln++) {
            for (var xx = Math.min(ha.x, hb.x); xx <= Math.max(ha.x, hb.x); xx++) {
              cells.push({ x: xx, y: A.gridCell[1] + ln });
            }
          }
        }
        contained[A.id] = true;
        contained[B.id] = true;
        aisles.push({ aId: A.id, bId: B.id, cells: cells });
      }
    }
    return { contained: contained, aisles: aisles };
  }

  // E16: cold-aisle / hot-aisle classification for cool sources. A tile is
  // HOT if it is a rack's exhaust (hotNeighbor) tile or a cell inside any
  // contained hot aisle; COLD if it is a rack's intake (front) tile. When a
  // tile is both, HOT wins - a supply dropped there is still partly dumping
  // into an exhaust. Sets are keyed by p = y*W + x.
  function coldNeighbor(rack) {
    var d = hotDirVec(rack.orientation);
    return { x: rack.gridCell[0] - d[0], y: rack.gridCell[1] - d[1] };
  }

  function buildAisleSets(room, W, H, aisleInfo) {
    var hot = Object.create(null), cold = Object.create(null);
    // coldToHot maps a cold-aisle tile to the exhaust tile of the rack it
    // fronts. Cold supply air passes THROUGH that rack and carries heat off
    // its exhaust, so a cold-aisle supply's cooling is credited mostly to the
    // served hot tile - which is why correct placement actually cools the
    // peak, and bypass (supply dumped on the hot aisle) does not.
    var coldToHot = Object.create(null);
    // underToHot maps a rack's OWN tile to its exhaust tile. Most cabinets are
    // open/perforated-bottom, so a FLOOR supply placed directly under a rack
    // feeds cold air straight up into it and cools it like a cold-aisle supply
    // (user decision 2026-06-03). Keyed the same way as coldToHot.
    var underToHot = Object.create(null);
    var racks = (room && room.racks) || [];
    function inb(x, y) { return x >= 0 && x < W && y >= 0 && y < H; }
    function add(set, x, y) { if (inb(x, y)) set[y * W + x] = true; }
    var gk = gridK(room);
    for (var i = 0; i < racks.length; i++) {
      // CFG2: one lane per tile of the rack's width, each with k-tile bands
      // (one lane of one-tile bands on the 2 ft grid).
      var lanes = rackLanes(racks[i], gk);
      for (var ln = 0; ln < lanes.length; ln++) {
        var L = lanes[ln];
        for (var j = 0; j < gk; j++) {
          var h = L.exhaust[j], c = L.intake[j], u = L.under[j], hc = L.exhaust[gk - 1 - j];
          add(hot, h.x, h.y);
          add(cold, c.x, c.y);
          if (inb(c.x, c.y) && inb(hc.x, hc.y)) coldToHot[c.y * W + c.x] = hc.y * W + hc.x;
          if (inb(u.x, u.y) && inb(h.x, h.y)) underToHot[u.y * W + u.x] = h.y * W + h.x;
        }
      }
    }
    var aisles = (aisleInfo && aisleInfo.aisles) || [];
    for (var a = 0; a < aisles.length; a++) {
      var cells = aisles[a].cells || [];
      for (var k = 0; k < cells.length; k++) add(hot, cells[k].x, cells[k].y);
    }
    return { hot: hot, cold: cold, coldToHot: coldToHot, underToHot: underToHot };
  }

  function zoneFor(p, sets) {
    if (sets.hot[p])  return 'hot';
    if (sets.cold[p]) return 'cold';
    return 'neutral';
  }

  // E8: a SUPPLY cool source's nameplate capacity.
  //   BTU/hr removed = 1.08 × CFM × ΔT, ΔT = ROOM_RETURN_F − supplyTempF.
  // (getCoolSourceCells scales this by placement and spreads it: overhead
  // diffusers deposit on their own tile only; floor tiles spread across a
  // 5-cell stencil - own=40 %, each cardinal=15 % - so the under-floor
  // plenum's broader coupling is visible in the heat field even before
  // diffusion runs. Out-of-bounds shares are dropped - less cooling against
  // a wall, physically reasonable.) Returns use a different basis (see below).
  var ROOM_RETURN_F = 75;

  // E16: cool-source effectiveness depends on placement relative to the
  // aisles. A SUPPLY diffuser (cold air) wins on the COLD aisle and
  // short-circuits as bypass air if dumped on the HOT aisle; a RETURN grille
  // wins on the HOT aisle and short-circuits cold supply if dropped on the
  // COLD aisle. A return adds little cold BTU of its own (its supplyTempF sits
  // near ROOM_RETURN_F); instead it DRAINS the hot plume - removing up to
  // ~1.08 × CFM × HOT_AISLE_PROXY_F of the heat actually present on its tile.
  // Cold supply only cools if its air reaches a RETURN (see getCoolSourceCells's
  // spatial pairing). The old global "any hot-aisle return?" coupling bonus is
  // replaced by that per-supply routing.
  var SUPPLY_FACTOR     = { cold: 1.0, hot: 0.15, neutral: 0.5 };
  var RETURN_FACTOR     = { hot: 1.0, cold: 0.2,  neutral: 0.5 };
  var HOT_AISLE_PROXY_F = 20;
  var SUPPLY_REACH_HOT  = 0.6;   // share of a cold-aisle supply's cooling credited to the served exhaust tile
  var UNDER_REACH_OWN   = 0.7;   // open-bottom rack: a floor supply under it drains its OWN exhaust harder than a cold-aisle supply
  var UNDER_REACH_ADJ   = 0.075; // ... and only a little reaches each cardinally-adjacent rack's exhaust
  // E20 (option C): spatial supply<->return pairing. A supply's cooling is gated
  // by the fraction of its CFM that finds return capacity, attenuated by the
  // distance to that return. The base cooling plant (room.coolingBtu) also
  // provides a diffuse room return (the CRAC's own intake), so a lone supply in
  // a plant-cooled room still does a little; placed return vents add targeted,
  // near-field pull. No returns AND no plant -> supplies remove nothing (the
  // heated air stays trapped).
  var RETURN_REACH_DECAY = 0.06; // gate falloff per tile of Manhattan distance to a return
  var RETURN_REACH_FLOOR = 0.3;  // a far return still captures this much (room-wide circulation)
  var BASELINE_RETURN_FF = 0.5;  // the plant's diffuse room return is weaker than a placed vent
  // E22: how far (in 2 ft runs) an in-row cooler's air reaches along its
  // aisles: racks whose fronts sit this close to its front share its supply,
  // racks whose backs sit this close to its back share its return.
  var INROW_REACH = 3;

  // B2: the heat overlay normalizes the post-diffusion field against this
  // FIXED reference (BTU/hr per tile) instead of the field's own max, so the
  // plume's size/intensity tracks the rack's ABSOLUTE heat - a hotter rack
  // gets a bigger, brighter plume; a cool one a small dim one. (Per-max
  // normalization made every build's plume look identical regardless of
  // wattage.) Calibrated so a loaded ~18 kW rack peaks near full-scale and a
  // dense 40 kW+ rack saturates; renderers clamp field/HEAT_REF to [0,1].
  var HEAT_REF = 3000;

  function coolSourceBtu(c) {
    var dT = Math.max(0, ROOM_RETURN_F - (c.supplyTempF | 0));
    return 1.08 * (c.cfm | 0) * dT;
  }

  // E16: a RETURN grille's nameplate heat-removal (achieved on the hot aisle).
  // Placement scaling + the drain-to-zero clamp are applied in the field pass.
  function returnDrainBtu(c) {
    return 1.08 * (c.cfm | 0) * HOT_AISLE_PROXY_F;
  }

  function getCoolSourceCells(room, W, H, sets) {
    var out = [];
    if (!room.coolSources) return out;
    sets = sets || { hot: Object.create(null), cold: Object.create(null) };

    // ── E20 (option C): spatial supply <-> return pairing ────────────────
    // Air mass (CFM) is conserved: the cold air a supply pushes has to reach a
    // RETURN to carry its heat out of the room, or it just recirculates (no
    // cooling). Pass 1 collects supplies + returns with their effective CFM.
    // Pass 2 routes each supply's CFM to the nearest returns (distance-
    // attenuated) plus a diffuse "room return" backed by the base plant. Pass 3
    // emits the supply drains scaled by the matched fraction, and each return
    // drains its own hot tile with whatever capacity it had left over.
    var supplies = [], returns = [];
    var i, c, x, y, zone;
    // CFG2: on the 1 ft grid a 2 ft source covers k x k tiles; each tile is
    // a sub-source carrying 1/k^2 of its air and cooling. Distances count in
    // 2 ft runs (d / k) and the floor stencil reaches k tiles, so a room
    // converted to 1 ft cools the way it did on 2 ft.
    var k = gridK(room), share = 1 / (k * k), subs = [];
    var racks = room.racks || [];
    // E22: an in-row cooler blows its air out the front into the cold aisle,
    // where the racks beside it draw it in, and pulls the same air back from
    // the hot aisle behind it. Its supply is split across the intake tiles of
    // the racks whose fronts sit within INROW_REACH of its front, and its
    // return across the exhaust tiles of the racks whose backs sit within
    // reach of its back, a nearer rack taking more (1 / (1 + d), d in 2 ft
    // runs). With no rack in reach its air leaves from the tiles in front of
    // it and comes back into its own back half. Each piece is a sub-source
    // carrying fraction `f` of the cooler; `ret` marks the return pieces.
    function inrowSubs(c) {
      var lane = rackLanes({ gridCell: c.gridCell, orientation: c.orientation }, k)[0];
      function spread(ref, band, own, isRet) {
        var picks = [], tot = 0;
        for (var r = 0; r < racks.length; r++) {
          var lanes = rackLanes(racks[r], k), tiles = [], d = 1e9;
          for (var a = 0; a < lanes.length; a++) {
            for (var j = 0; j < k; j++) {
              var t = lanes[a][band][j];
              tiles.push(t);
              d = Math.min(d, Math.abs(t.x - ref.x) + Math.abs(t.y - ref.y));
            }
          }
          d = d / k;
          if (d > INROW_REACH) continue;
          picks.push({ tiles: tiles, w: 1 / (1 + d) });
          tot += 1 / (1 + d);
        }
        if (!picks.length) { picks.push({ tiles: own, w: 1 }); tot = 1; }
        for (var p = 0; p < picks.length; p++) {
          var pt = picks[p].tiles, f = picks[p].w / tot / pt.length;
          for (var q = 0; q < pt.length; q++) subs.push({ c: c, x: pt[q].x, y: pt[q].y, f: f, ret: isRet });
        }
      }
      spread(lane.intake[0], 'intake', lane.intake, false);
      spread(lane.exhaust[k - 1], 'exhaust', lane.exhaust, true);
    }
    for (i = 0; i < room.coolSources.length; i++) {
      c = room.coolSources[i];
      if (c.kind === 'inrow') { inrowSubs(c); continue; }
      for (var sb = 0; sb < k * k; sb++) {
        subs.push({ c: c, x: (c.gridCell[0] | 0) + (sb % k), y: (c.gridCell[1] | 0) + ((sb / k) | 0) });
      }
    }
    for (i = 0; i < subs.length; i++) {
      c = subs[i].c;
      x = subs[i].x; y = subs[i].y;
      var fr = (subs[i].f != null) ? subs[i].f : share;
      if (x < 0 || x >= W || y < 0 || y >= H) continue;
      zone = zoneFor(y * W + x, sets);
      if (c.role === 'return' || subs[i].ret) {
        var capCfm = (c.cfm | 0) * fr * RETURN_FACTOR[zone];   // effective airflow it can pull (cold-aisle returns pull poorly)
        if (capCfm <= 0) continue;
        returns.push({ x: x, y: y, remCfm: capCfm });
        continue;
      }
      var coolBtu = coolSourceBtu(c) * fr;
      if (coolBtu <= 0) continue;
      // Open-bottom rack: a FLOOR supply under a rack (not on a hot tile) feeds
      // it from below and earns full cold-aisle credit; a cold-aisle supply
      // serves its rack's exhaust. Hot-aisle / open-floor supplies have no
      // served rack (bypass / diffuse). `eff` is placement effectiveness.
      var underHot = (c.kind === 'floor' && zone !== 'hot' && sets.underToHot)
        ? sets.underToHot[y * W + x] : null;
      var feedsRack = (zone === 'cold' || underHot != null);
      var eff = feedsRack ? SUPPLY_FACTOR.cold : SUPPLY_FACTOR[zone];
      var servedHot = (underHot != null) ? underHot
        : (zone === 'cold' && sets.coldToHot) ? sets.coldToHot[y * W + x] : null;
      supplies.push({ x: x, y: y, cfm: (c.cfm | 0) * fr, coolBtu: coolBtu * eff,
                      kind: c.kind, underHot: underHot, servedHot: servedHot,
                      weighted: 0, need: 0, gate: 0 });
    }

    // Pass 2: route each supply's CFM to placed returns (nearest first,
    // distance-attenuated), tracking how much air is still unmatched.
    var totalNeed = 0;
    for (i = 0; i < supplies.length; i++) {
      var s = supplies[i];
      if (s.cfm <= 0) continue;
      var refIdx = (s.servedHot != null) ? s.servedHot : (s.y * W + s.x);
      var rfx = refIdx % W, rfy = (refIdx / W) | 0;
      var order = [];
      for (var ri = 0; ri < returns.length; ri++) {
        order.push({ ri: ri, d: (Math.abs(returns[ri].x - rfx) + Math.abs(returns[ri].y - rfy)) / k });
      }
      order.sort(function (a, b) { return a.d - b.d; });
      var need = s.cfm, weighted = 0;
      for (var oi = 0; oi < order.length && need > 0; oi++) {
        var R = returns[order[oi].ri];
        if (R.remCfm <= 0) continue;
        var alloc = Math.min(need, R.remCfm);
        var ff = Math.max(RETURN_REACH_FLOOR, 1 - order[oi].d * RETURN_REACH_DECAY);
        weighted += alloc * ff;
        R.remCfm -= alloc;
        need -= alloc;
      }
      s.weighted = weighted; s.need = need; totalNeed += need;
    }

    // Diffuse room return from the base cooling plant (the CRAC's own intake),
    // shared across all still-unmatched supply air in proportion to need.
    var baseReturnCfm = (room.coolingBtu || 0) / (1.08 * HOT_AISLE_PROXY_F);
    for (i = 0; i < supplies.length; i++) {
      var sg = supplies[i];
      if (sg.cfm <= 0) { sg.gate = 0; continue; }
      if (sg.need > 0 && baseReturnCfm > 0 && totalNeed > 0) {
        var share = Math.min(sg.need, baseReturnCfm * (sg.need / totalNeed));
        sg.weighted += share * BASELINE_RETURN_FF;
      }
      sg.gate = sg.weighted / sg.cfm;                // 0 (no return at all) .. ~1 (matched + close)
    }

    // Pass 3a: emit supply drains, scaled by the share of air that found a return.
    for (i = 0; i < supplies.length; i++) {
      var sp = supplies[i];
      var q = sp.coolBtu * sp.gate;
      if (q <= 0) continue;
      if (sp.underHot != null) {
        var uy = (sp.underHot / W) | 0, ux = sp.underHot - uy * W;
        out.push({ x: ux, y: uy, btu: -q * UNDER_REACH_OWN, drain: true });
        var nb = [[sp.x + k, sp.y], [sp.x - k, sp.y], [sp.x, sp.y + k], [sp.x, sp.y - k]];
        for (var ni = 0; ni < nb.length; ni++) {
          var nx = nb[ni][0], ny = nb[ni][1];
          if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
          var ah = sets.underToHot[ny * W + nx];
          if (ah == null) continue;
          var ahy = (ah / W) | 0, ahx = ah - ahy * W;
          out.push({ x: ahx, y: ahy, btu: -q * UNDER_REACH_ADJ, drain: true });
        }
      } else if (sp.servedHot != null) {
        var hy = (sp.servedHot / W) | 0, hx = sp.servedHot - hy * W;
        out.push({ x: hx, y: hy, btu: -q * SUPPLY_REACH_HOT, drain: true });
        out.push({ x: sp.x, y: sp.y, btu: -q * (1 - SUPPLY_REACH_HOT) });
      } else if (sp.kind === 'floor') {
        out.push({ x: sp.x, y: sp.y, btu: -q * 0.40 });
        if (sp.y > k - 1) out.push({ x: sp.x,     y: sp.y - k, btu: -q * 0.15 });
        if (sp.y < H - k) out.push({ x: sp.x,     y: sp.y + k, btu: -q * 0.15 });
        if (sp.x > k - 1) out.push({ x: sp.x - k, y: sp.y,     btu: -q * 0.15 });
        if (sp.x < W - k) out.push({ x: sp.x + k, y: sp.y,     btu: -q * 0.15 });
      } else {
        out.push({ x: sp.x, y: sp.y, btu: -q });
      }
    }

    // Pass 3b: a return drains its own hot tile with leftover capacity (a vent
    // with no supply routed to it still pulls the local plume - unchanged from
    // before for return-only builds).
    for (i = 0; i < returns.length; i++) {
      var rr = returns[i];
      if (rr.remCfm <= 0) continue;
      out.push({ x: rr.x, y: rr.y, btu: -(1.08 * rr.remCfm * HOT_AISLE_PROXY_F), drain: true });
    }
    return out;
  }

  function totalCoolBtu(room) {
    if (!room.coolSources) return 0;
    var sum = 0;
    for (var i = 0; i < room.coolSources.length; i++) {
      sum += coolSourceBtu(room.coolSources[i]);
    }
    return sum;
  }

  // F25: the cooling the room can count against its heat. The base plant
  // (room.coolingBtu, the Data Center Floor field or a scenario lock) plus
  // each supply diffuser's nameplate BTU/hr, scaled down when the returns
  // (placed vents plus the plant's diffuse room return) can't take all the
  // supply air back. That is the same balance COOL_RECIRC warns about, so
  // recirculating air adds nothing. Placement (cold vs hot aisle) is left
  // to the heat field and ROOM_HOTSPOT: this is capacity, not distribution.
  function coolingCapacity(room) {
    var base = room.coolingBtu || 0;
    var supBtu = 0, supCfm = 0, retCfm = 0;
    var cs = room.coolSources || [];
    for (var i = 0; i < cs.length; i++) {
      if (cs[i].role === 'return') {
        retCfm += (cs[i].cfm | 0);
      } else {
        supCfm += (cs[i].cfm | 0);
        supBtu += coolSourceBtu(cs[i]);
        if (cs[i].kind === 'inrow') retCfm += (cs[i].cfm | 0);   // E22: it takes its own air back
      }
    }
    retCfm += base / (1.08 * HOT_AISLE_PROXY_F);    // diffuse plant room return
    var frac = supCfm > 0 ? Math.min(1, retCfm / supCfm) : 1;
    var added = supBtu * frac;
    return { base: base, added: added, total: base + added,
             supCfm: supCfm, retCfm: retCfm, returnedFrac: frac };
  }

  // E23: bypass air. Each placed supply feeds the racks whose fronts it
  // reaches: a floor tile or ceiling diffuser on a rack's intake tiles feeds
  // that rack, a floor tile under an open-bottom rack feeds it (F24), and an
  // in-row cooler feeds the racks whose fronts sit within INROW_REACH of its
  // own (E22). A supply on a hot tile feeds none, as in getCoolSourceCells.
  // Supplies that feed a common rack pool together, as a cold aisle does,
  // and a pool's air beyond what its racks draw (btu / (1.08 x 20) CFM each,
  // as the Airflow layer moves them) goes past them: bypass. A supply that
  // feeds no rack is all bypass. The base plant has no place on the floor,
  // so it is left out. Work is on the coarse room, like the heat model.
  //   { supplyCfm, rackCfm, bypassCfm, frac, fanW, pools: [{ supplies,
  //     racks, label, row, supplyCfm, rackCfm, bypassCfm, frac, fanW }],
  //     bySource: { coolSourceId: the share of its pool's air that bypasses },
  //     flagged: { coolSourceId: true when its pool raises the finding } }
  // `rackCfm` is every rack's draw; `fanW` the supply fan power spent on the
  // bypass air (each pool's fans times its bypass share).
  var BYPASS_WARN = 0.3;          // a pool that sends this share past its racks gets a finding
  var BYPASS_MIN_CFM = 100;       // ... when that is at least this much air
  function bypassAir(room, catalog) {
    catalog = catalog || room;
    var c = coarseRoom(room), k = gridK(c);
    var racks = c.racks || [], srcRacks = room.racks || [];
    var rackCfm = [], intake = Object.create(null), under = Object.create(null), hot = Object.create(null);
    var i, a, j, t, totRack = 0;
    var lanesOf = [];
    for (i = 0; i < racks.length; i++) {
      var rc = summarizeRack(srcRacks[i], catalog).btu / (1.08 * HOT_AISLE_PROXY_F);
      rackCfm.push(rc); totRack += rc;
      var lanes = rackLanes(racks[i], k);
      lanesOf.push(lanes);
      for (a = 0; a < lanes.length; a++) {
        for (j = 0; j < k; j++) {
          t = lanes[a].intake[j]; (intake[t.x + ',' + t.y] = intake[t.x + ',' + t.y] || []).push(i);
          t = lanes[a].under[j];  under[t.x + ',' + t.y] = i;
          t = lanes[a].exhaust[j]; hot[t.x + ',' + t.y] = true;
        }
      }
    }
    var cs = c.coolSources || [], sup = [];
    for (i = 0; i < cs.length; i++) {
      var s = cs[i];
      if (s.role === 'return' || !((s.cfm | 0) > 0)) continue;
      var fed = Object.create(null);
      if (s.kind === 'inrow') {
        var ref = rackLanes({ gridCell: s.gridCell, orientation: s.orientation }, k)[0].intake[0];
        for (var r = 0; r < racks.length; r++) {
          var d = 1e9;
          for (a = 0; a < lanesOf[r].length; a++) {
            for (j = 0; j < k; j++) {
              t = lanesOf[r][a].intake[j];
              d = Math.min(d, Math.abs(t.x - ref.x) + Math.abs(t.y - ref.y));
            }
          }
          if (d / k <= INROW_REACH) fed[r] = true;
        }
      } else {
        // On a rack's intake (or under it), a supply's air also spreads
        // along the cold aisle to the racks beside: any rack whose intake
        // lies within one 2 ft run of it.
        var tiles = [], onFront = false;
        for (var sb = 0; sb < k * k; sb++) {
          var tx = (s.gridCell[0] | 0) + (sb % k), ty = (s.gridCell[1] | 0) + ((sb / k) | 0), key = tx + ',' + ty;
          if (hot[key]) continue;
          tiles.push([tx, ty]);
          if (intake[key]) onFront = true;
          if (s.kind === 'floor' && under[key] != null) { fed[under[key]] = true; onFront = true; }
        }
        for (var r2 = 0; onFront && r2 < racks.length; r2++) {
          for (a = 0; a < lanesOf[r2].length && !fed[r2]; a++) {
            for (j = 0; j < k && !fed[r2]; j++) {
              t = lanesOf[r2][a].intake[j];
              for (var tq = 0; tq < tiles.length; tq++) {
                if (Math.abs(t.x - tiles[tq][0]) + Math.abs(t.y - tiles[tq][1]) <= k) { fed[r2] = true; break; }
              }
            }
          }
        }
      }
      sup.push({ id: s.id, cfm: s.cfm | 0, watts: s.watts || 0,
                 racks: Object.keys(fed).map(Number) });
    }
    // Pool the supplies that share a rack.
    var parent = [], owner = Object.create(null);
    function find(x) { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; }
    for (i = 0; i < sup.length; i++) parent.push(i);
    for (i = 0; i < sup.length; i++) {
      for (a = 0; a < sup[i].racks.length; a++) {
        var ri = sup[i].racks[a];
        if (owner[ri] == null) owner[ri] = i;
        else parent[find(i)] = find(owner[ri]);
      }
    }
    var byRoot = Object.create(null), pools = [];
    for (i = 0; i < sup.length; i++) {
      var root = find(i), p = byRoot[root];
      if (!p) { p = byRoot[root] = { supplies: [], idx: Object.create(null), supplyCfm: 0, fanW0: 0 }; pools.push(p); }
      p.supplies.push(sup[i].id); p.supplyCfm += sup[i].cfm; p.fanW0 += sup[i].watts;
      for (a = 0; a < sup[i].racks.length; a++) p.idx[sup[i].racks[a]] = true;
    }
    var out = { supplyCfm: 0, rackCfm: totRack, bypassCfm: 0, frac: 0, fanW: 0, pools: [],
                bySource: Object.create(null), flagged: Object.create(null) };
    for (i = 0; i < pools.length; i++) {
      p = pools[i];
      var idx = Object.keys(p.idx).map(Number).sort(function (x, y) { return x - y; });
      var drawn = 0;
      for (a = 0; a < idx.length; a++) drawn += rackCfm[idx[a]];
      var byp = Math.max(0, p.supplyCfm - drawn), fr = p.supplyCfm > 0 ? byp / p.supplyCfm : 0;
      var nm = poolName(idx.map(function (n) { return srcRacks[n]; }), idx);
      var pool = { supplies: p.supplies, racks: idx.map(function (n) { return srcRacks[n].id; }),
                   label: nm.label, row: nm.row, supplyCfm: p.supplyCfm, rackCfm: drawn,
                   bypassCfm: byp, frac: fr, fanW: p.fanW0 * fr };
      out.pools.push(pool);
      out.supplyCfm += p.supplyCfm; out.bypassCfm += byp; out.fanW += pool.fanW;
      // `flagged`: the supplies of a pool that raises a COOL_BYPASS finding.
      var warn = fr >= BYPASS_WARN && byp >= BYPASS_MIN_CFM;
      for (a = 0; a < p.supplies.length; a++) {
        out.bySource[p.supplies[a]] = fr;
        if (warn) out.flagged[p.supplies[a]] = true;
      }
    }
    out.frac = out.supplyCfm > 0 ? out.bypassCfm / out.supplyCfm : 0;
    return out;
  }
  // E23: what to call a pool's racks. Racks labeled with the same one or
  // two letters and a number (A1, A2, A3) are "Row A"; otherwise their
  // labels (or R1, R2 by position, as the findings name them), up to four,
  // or the first three and a count.
  function poolName(rs, idx) {
    var labels = rs.map(function (r, n) { return r.label || ('R' + (idx[n] + 1)); });
    var pre = null, row = rs.length > 1;
    for (var n = 0; n < rs.length && row; n++) {
      var m = rs[n].label && /^([A-Za-z]{1,2})[- ]?\d+$/.exec(String(rs[n].label).trim());
      if (!m || (pre != null && m[1].toUpperCase() !== pre)) row = false;
      else pre = m[1].toUpperCase();
    }
    if (row) return { label: 'Row ' + pre, row: true };
    if (labels.length > 4) return { label: labels.slice(0, 3).join(', ') + ' and ' + (labels.length - 3) + ' more', row: false };
    if (labels.length > 1) return { label: labels.slice(0, -1).join(', ') + ' and ' + labels[labels.length - 1], row: false };
    return { label: labels[0] || '', row: false };
  }

  // Baseline cost of cooling the (empty) room to its desired temp.
  // Scales with floor area and how far below the uncooled-ambient
  // baseline (90°F) the target sits - colder + bigger ⇒ pricier. At
  // the 65°F reference (ΔT 25) it's COOL_REF_PER_SQFT $/sqft. This is
  // the "cost of the room before any equipment" and counts toward the
  // budget's cooling portion.
  var COOL_AMBIENT_F     = 90;
  var COOL_REF_DELTA_F   = 25;     // 90 − 65
  var COOL_REF_PER_SQFT  = 3;      // $/sqft to hold the 65°F reference

  // F26: blocked floor (room.blocked) is not floor. A per-tile mask of the
  // blocked tiles inside the W x H rectangle, or null when there are none.
  // CFG3: each entry is a rectangle [x, y, w, h] (an old [x, y] is one
  // tile). Built here from the state rather than through room.js, which
  // sits above the engine.
  function blockedMask(room, W, H) {
    var b = room.blocked;
    if (!b || !b.length) return null;
    var mask = null;
    for (var i = 0; i < b.length; i++) {
      var r = b[i], w = r.length > 2 ? r[2] | 0 : 1, h = r.length > 2 ? r[3] | 0 : 1;
      var x0 = Math.max(0, r[0] | 0), y0 = Math.max(0, r[1] | 0);
      var x1 = Math.min(W, (r[0] | 0) + w), y1 = Math.min(H, (r[1] | 0) + h);
      for (var y = y0; y < y1; y++) {
        for (var x = x0; x < x1; x++) {
          if (!mask) mask = new Uint8Array(W * H);
          mask[y * W + x] = 1;
        }
      }
    }
    return mask;
  }

  // CFG3: feet per tile: an inch on the room, a foot on its coarseRoom.
  function feetPerTile(room) { return (room && room._coarse) ? 1 : 1 / 12; }

  // Floor area: the rectangle less its blocked floor (F26).
  function roomAreaSqFt(room) {
    var f = feetPerTile(room);
    var W = room.widthTiles || 0, H = room.heightTiles || 0;
    var mask = blockedMask(room, W, H), open = W * H;
    if (mask) for (var i = 0; i < mask.length; i++) open -= mask[i];
    return Math.round(open * f * f * 100) / 100;
  }

  // W1/W2: what the walls cost to build. Every interior wall is priced by its
  // type; an outer wall is priced only when it isn't drywall (the room's own
  // drywall is already there), and only along floor tiles, not blocked ones.
  function wallTypeOf(id) {
    var T = (data && data.WALL_TYPES) || null;
    if (!T) return null;
    return T[id] || T.drywall;
  }
  // W5: an outer wall's type tile by tile, `len` tiles from the west end of
  // 'n' and 's' or the north end of 'e' and 'w': the wall's own type
  // (`wallTypes`) under the parts in `room.perimSegs`.
  function perimeterTypes(room, side, len) {
    var L = (len != null) ? len : ((side === 'n' || side === 's') ? (room.widthTiles | 0) : (room.heightTiles | 0));
    var base = (room.wallTypes && room.wallTypes[side]) || 'drywall', at = new Array(L), j;
    for (j = 0; j < L; j++) at[j] = base;
    (room.perimSegs || []).forEach(function (sg) {
      if (!sg || sg.side !== side) return;
      for (j = Math.max(0, sg.a | 0); j < Math.min(L, (sg.a | 0) + (sg.len | 0)); j++) at[j] = sg.type || base;
    });
    return at;
  }
  // N10: the overhead raceways' price: each run's feet times its dollars a
  // foot (tray that is already there costs nothing), and their total feet.
  function racewaysCost(room) {
    var rs = room.raceways || [], total = 0;
    for (var i = 0; i < rs.length; i++) total += ((rs[i].len || 0) / 12) * Math.max(0, +rs[i].costFt || 0);
    return Math.round(total);
  }
  function racewaysFeet(room) {
    var rs = room.raceways || [], total = 0;
    for (var i = 0; i < rs.length; i++) total += (rs[i].len || 0) / 12;
    return total;
  }

  function wallCost(room) {
    var T = (data && data.WALL_TYPES) || null;
    if (!T) return 0;
    var tf = feetPerTile(room), total = 0;
    var ws = room.walls || [];
    for (var i = 0; i < ws.length; i++) total += wallTypeOf(ws[i].type).costPerFt * tf;
    // W2/W5: each outer wall that isn't drywall, by the tile, along the
    // floor (not along blocked tiles); a part of another type (W5) is priced
    // as its own type.
    if (room.wallTypes || (room.perimSegs && room.perimSegs.length)) {
      var W = room.widthTiles | 0, H = room.heightTiles | 0;
      var mask = blockedMask(room, W, H);
      var sides = ['n', 's', 'e', 'w'];
      for (var k = 0; k < sides.length; k++) {
        var side = sides[k], types = perimeterTypes(room, side), tiles = {}, order = [];
        for (var j = 0; j < types.length; j++) {
          var t = types[j];
          if (!t || t === 'drywall') continue;
          var x = side === 'w' ? 0 : side === 'e' ? W - 1 : j;
          var y = side === 'n' ? 0 : side === 's' ? H - 1 : j;
          if (mask && mask[y * W + x]) continue;
          if (!tiles[t]) { tiles[t] = 0; order.push(t); }
          tiles[t]++;
        }
        for (var o = 0; o < order.length; o++) total += wallTypeOf(order[o]).costPerFt * tiles[order[o]] * tf;
      }
    }
    return Math.round(total);
  }

  // W1/W2: how each side of each tile meets the heat field. Per tile, sides
  // in the order N, S, W, E:
  //   mode 0  open floor: the neighbor's value
  //   mode 1  solid: reflects the tile's own value (outer drywall or block, a
  //           blocked tile, a solid interior wall)
  //   mode 2  partial interior wall: k * neighbor + (1 - k) * self (glass)
  //   mode 3  leaky outer wall: k * self, the rest escapes the room
  // and a per-tile trap sum (1 for each drywall side) for the wall trap. The
  // default room (drywall outside, no interior walls) gives exactly the
  // field the engine gave before walls had types.
  function wallCoefficients(room, W, H, blk) {
    var N = W * H;
    // CFG2: on the 1 ft grid a wall edge is half as long and the field runs
    // k^2 times as many passes, so a leak or a pass-through per pass is 1/k
    // of the 2 ft figure to move the same heat per foot of wall.
    var gk = gridK(room);
    var mode = new Uint8Array(N * 4), k = new Float64Array(N * 4), trap = new Float64Array(N);
    var drywall = wallTypeOf('drywall') || { pass: 0, leak: 0, trap: 1 };
    // W5: each outer wall's type tile by tile along it.
    var outer = {};
    ['n', 's', 'w', 'e'].forEach(function (sd) {
      outer[sd] = perimeterTypes(room, sd, (sd === 'n' || sd === 's') ? W : H).map(function (t) {
        return wallTypeOf(t) || drywall;
      });
    });
    // Interior walls by edge: 'h' between (x, y-1) and (x, y); 'v' between (x-1, y) and (x, y).
    var hW = null, vW = null;
    var ws = room.walls || [];
    for (var i = 0; i < ws.length; i++) {
      var w = ws[i], x = w.x | 0, y = w.y | 0;
      if (w.o === 'h' && x >= 0 && x < W && y >= 1 && y < H) {
        if (!hW) hW = {};
        hW[y * W + x] = wallTypeOf(w.type) || drywall;
      } else if (w.o === 'v' && y >= 0 && y < H && x >= 1 && x < W) {
        if (!vW) vW = {};
        vW[y * W + x] = wallTypeOf(w.type) || drywall;
      }
    }
    function setSide(b, T, isOuter) {
      if (isOuter) {
        if (T.leak > 0) { mode[b] = 3; k[b] = 1 - T.leak / gk; } else mode[b] = 1;
      } else if (T.pass >= 1) {
        mode[b] = 0;
      } else if (T.pass > 0) {
        mode[b] = 2; k[b] = T.pass / gk;
      } else {
        mode[b] = 1;
      }
      return T.trap;
    }
    for (var yy = 0; yy < H; yy++) {
      for (var xx = 0; xx < W; xx++) {
        var p = yy * W + xx, b4 = p * 4, t = 0;
        // North
        if (yy === 0) t += setSide(b4, outer.n[xx], true);
        else if (blk && blk[p - W]) { mode[b4] = 1; t += 1; }
        else if (hW && hW[p]) t += setSide(b4, hW[p], false);
        // South
        if (yy === H - 1) t += setSide(b4 + 1, outer.s[xx], true);
        else if (blk && blk[p + W]) { mode[b4 + 1] = 1; t += 1; }
        else if (hW && hW[p + W]) t += setSide(b4 + 1, hW[p + W], false);
        // West
        if (xx === 0) t += setSide(b4 + 2, outer.w[yy], true);
        else if (blk && blk[p - 1]) { mode[b4 + 2] = 1; t += 1; }
        else if (vW && vW[p]) t += setSide(b4 + 2, vW[p], false);
        // East
        if (xx === W - 1) t += setSide(b4 + 3, outer.e[yy], true);
        else if (blk && blk[p + 1]) { mode[b4 + 3] = 1; t += 1; }
        else if (vW && vW[p + 1]) t += setSide(b4 + 3, vW[p + 1], false);
        trap[p] = t;
      }
    }
    return { mode: mode, k: k, trap: trap };
  }

  function baseCoolCost(room) {
    var desired = (room.desiredTempF != null) ? room.desiredTempF : 65;
    var dT = Math.max(0, COOL_AMBIENT_F - desired);
    return roomAreaSqFt(room) * COOL_REF_PER_SQFT * (dT / COOL_REF_DELTA_F);
  }

  // E9: progressive electricity pricing. The marginal $/kWh RISES in bands of
  // power draw, so heavier builds pay more for each additional kW - the
  // teaching point that over-provisioning power isn't linear (the last racks
  // cost the most to run). Energy = power x hours; this is opex (recurring),
  // kept separate from the capex budget. `totalWatts` should be the whole-room
  // draw (equipment + cooling fans), i.e. summarizeRoom().watts.
  var POWER_HOURS_PER_MO = 730;        // ~hours in an average month (24 x 365 / 12)
  var POWER_TIERS = [                  // marginal $/kWh per band of room draw
    { uptoKw: 5,        usdPerKwh: 0.10 },
    { uptoKw: 15,       usdPerKwh: 0.14 },
    { uptoKw: 30,       usdPerKwh: 0.19 },
    { uptoKw: Infinity, usdPerKwh: 0.25 }
  ];
  function powerCost(totalWatts) {
    var kw = Math.max(0, (totalWatts || 0) / 1000);
    var prevTop = 0, monthlyKwhCost = 0, marginal = POWER_TIERS[0].usdPerKwh;
    for (var i = 0; i < POWER_TIERS.length; i++) {
      var t = POWER_TIERS[i];
      var bandKw = Math.min(kw, t.uptoKw) - prevTop;
      if (bandKw > 0) { monthlyKwhCost += bandKw * POWER_HOURS_PER_MO * t.usdPerKwh; marginal = t.usdPerKwh; }
      prevTop = t.uptoKw;
      if (kw <= t.uptoKw) break;
    }
    return {
      kw: kw,
      usdPerMonth: monthlyKwhCost,
      usdPerYear: monthlyKwhCost * 12,
      marginalUsdPerKwh: marginal,                         // rate the NEXT kW pays
      blendedUsdPerKwh: kw > 0 ? monthlyKwhCost / (kw * POWER_HOURS_PER_MO) : 0
    };
  }

  // E10: usage-based ISP transit cost. The marginal $/Gbps-month RISES as a
  // link is pushed harder (mirrors burstable / 95th-percentile transit billing:
  // the cheap, small uplink run hot lands in pricey bands and bursting past the
  // committed cap is penalised), so a cheap-uplink build can cost MORE per month
  // than a right-sized one carrying the same traffic. Keyed off connInfo's
  // per-uplink load/cap. Opex (recurring), separate from capex; folds into TCO.
  var ISP_TIERS = [                    // marginal $/Gbps-month per band of link UTILISATION
    { uptoUtil: 0.5,      usdPerGbps: 50 },
    { uptoUtil: 0.8,      usdPerGbps: 90 },
    { uptoUtil: 1.0,      usdPerGbps: 160 },
    { uptoUtil: Infinity, usdPerGbps: 400 }    // burst beyond the committed cap
  ];
  function ispCost(usedBps, capBps) {
    var usedG = Math.max(0, (usedBps || 0) / 1e9), capG = Math.max(0, (capBps || 0) / 1e9);
    var top = ISP_TIERS[ISP_TIERS.length - 1].usdPerGbps;
    if (usedG <= 0) return { usedGbps: 0, capGbps: capG, usdPerMonth: 0, usdPerYear: 0, marginalUsdPerGbps: ISP_TIERS[0].usdPerGbps, util: 0, overCap: false };
    if (capG <= 0) { var c = usedG * top;   // no committed cap -> everything is burst-rate
      return { usedGbps: usedG, capGbps: 0, usdPerMonth: c, usdPerYear: c * 12, marginalUsdPerGbps: top, util: Infinity, overCap: true }; }
    var prevTopG = 0, mo = 0, marginal = ISP_TIERS[0].usdPerGbps;
    for (var i = 0; i < ISP_TIERS.length; i++) {
      var t = ISP_TIERS[i];
      var bandTopG = (t.uptoUtil === Infinity) ? Infinity : t.uptoUtil * capG;
      var bandG = Math.min(usedG, bandTopG) - prevTopG;
      if (bandG > 0) { mo += bandG * t.usdPerGbps; marginal = t.usdPerGbps; }
      prevTopG = bandTopG;
      if (usedG <= bandTopG) break;
    }
    return { usedGbps: usedG, capGbps: capG, usdPerMonth: mo, usdPerYear: mo * 12,
             marginalUsdPerGbps: marginal, util: usedG / capG, overCap: usedG > capG };
  }
  // Total usage-based ISP opex across every uplink (uses connInfo's loads).
  // F25: also totals the capacity of the ISPs at least one rack is wired to
  // (connectedCapBps), which is what minUplinkGbps grades.
  function ispUsage(room, catalog) {
    var ci = connInfo(room, catalog || room);
    var mo = 0, over = false, connCap = 0;
    for (var i = 0; i < ci.uplinks.length; i++) {
      var c = ispCost(ci.uplinks[i].load, ci.uplinks[i].cap);
      mo += c.usdPerMonth;
      if (c.overCap && ci.uplinks[i].load > 0) over = true;
      if (ci.uplinks[i].feeders > 0) connCap += ci.uplinks[i].cap;
    }
    return { usdPerMonth: mo, usdPerYear: mo * 12, overCap: over, connectedCapBps: connCap };
  }

  // E4: room power resilience. Rolls the UPS picture ([[E3]]) together with the
  // standby generator into one posture for a utility power cut:
  //   'generator' - the UPS bridges the transfer gap AND the generator can carry
  //                 the whole equipment load -> rides through indefinitely (fuel).
  //   'ups'       - battery-only: protected load runs for a finite runtime, then
  //                 dark (no generator, or one that can't carry / can't be reached
  //                 before the UPS dies).
  //   'off'       - powered load with no UPS to ride a cut at all.
  // Blended room UPS runtime = total battery energy / total protected load.
  //
  // E18 (cross-rack feeds): a UPS backs its OWN rack first; its SPARE capacity
  // is then available to other racks whose PDU draws from it (`slot.feedUps` =
  // that UPS's deviceId). E17: a room-level UPS covers whatever's still unbacked,
  // globally. Allocation is a deterministic greedy (own-rack first, then PDU
  // feeds in encounter order, then the room pool) - no LP, easy to explain.
  function powerResilience(room, catalog) {
    var cat = catalog || room, racks = (room && room.racks) || [];
    var ups = [];                 // UPS instances: {id, rackIdx, capW, energyWmin, remaining}
    var byId = Object.create(null);
    var rackLoad = [], rackCrit = [], pduFeeds = [];   // pduFeeds: {rackIdx, upsId}
    for (var i = 0; i < racks.length; i++) {
      var slots = rackRecords(racks[i]);           // R6: a rail PDU's feed counts
      var load = 0, crit = false;
      for (var j = 0; j < slots.length; j++) {
        var sl = slots[j];
        if (!sl || !sl.cid) continue;
        var e = data.getEntry(sl.cid, cat && cat.customCatalog);
        if (!e) continue;
        if (e.category === 'ups') {
          var cw = upsCapacityW(e);
          var unit = { id: sl.deviceId, rackIdx: i, capW: cw,
                       energyWmin: cw * (e.runtimeMinAtLoad || 0), remaining: cw };
          ups.push(unit); byId[sl.deviceId] = unit;
        } else {
          load += e.watts || 0;
          if (e.category === 'switch' || e.category === 'firewall' || e.category === 'server' ||
              e.category === 'gpu' || e.category === 'nas') crit = true;
          if (e.category === 'pdu' && sl.feedUps) pduFeeds.push({ rackIdx: i, upsId: sl.feedUps });
        }
      }
      rackLoad.push(load); rackCrit.push(crit);
    }
    var totalEquipW = 0;
    for (var t = 0; t < rackLoad.length; t++) totalEquipW += rackLoad[t];

    var rackProt = new Array(racks.length);
    for (var z = 0; z < rackProt.length; z++) rackProt[z] = 0;
    var protectedW = 0, upsEnergyWmin = 0;
    var energyCounted = Object.create(null);
    function drawFrom(unit, want) {
      var take = Math.min(unit.remaining, want);
      if (take <= 0) return 0;
      unit.remaining -= take;
      if (!energyCounted[unit.id]) { upsEnergyWmin += unit.energyWmin; energyCounted[unit.id] = true; }
      return take;
    }
    // 1. Local: each UPS backs its own rack's load first.
    for (var r1 = 0; r1 < racks.length; r1++) {
      var need = rackLoad[r1] - rackProt[r1];
      for (var a = 0; a < ups.length && need > 0; a++) {
        if (ups[a].rackIdx !== r1) continue;
        var got = drawFrom(ups[a], need);
        rackProt[r1] += got; protectedW += got; need -= got;
      }
    }
    // 2. E18 cross-rack: a PDU draws its rack's still-unbacked load from the
    //    spare capacity of the UPS it points to (own rack already reserved).
    for (var p = 0; p < pduFeeds.length; p++) {
      var rf = pduFeeds[p].rackIdx, unit2 = byId[pduFeeds[p].upsId];
      if (!unit2) continue;
      var deficit = rackLoad[rf] - rackProt[rf];
      if (deficit <= 0) continue;
      var got2 = drawFrom(unit2, deficit);
      rackProt[rf] += got2; protectedW += got2;
    }
    // 3. E17 room UPS: covers whatever's still unbacked, distributed across the
    //    racks that still have a deficit (greedy, rack order) so per-rack
    //    backing stays exact.
    var du = room && room.dcUps;
    var dcUpsCapW = du ? (du.capKw || 0) * 1000 : 0;
    var poolEnergyWmin = dcUpsCapW * (du ? (du.runtimeMin || 0) : 0);
    var poolRemaining = dcUpsCapW, poolCoveredW = 0;
    for (var r3 = 0; r3 < racks.length && poolRemaining > 0; r3++) {
      var def3 = rackLoad[r3] - rackProt[r3];
      if (def3 <= 0) continue;
      var take3 = Math.min(poolRemaining, def3);
      rackProt[r3] += take3; protectedW += take3; poolRemaining -= take3; poolCoveredW += take3;
    }
    if (poolCoveredW > 0) upsEnergyWmin += poolEnergyWmin;

    // Critical load still unbacked after local + cross-rack feeds + room pool.
    var unprotectedW = 0;
    for (var r2 = 0; r2 < racks.length; r2++) {
      if (rackCrit[r2]) unprotectedW += Math.max(0, rackLoad[r2] - rackProt[r2]);
    }
    // Per-rack backing (local UPS + cross-rack PDU feed + room pool). Drives the
    // rack readout AND the RACK_NO_UPS warning, so a rack backed remotely or by
    // the room UPS is NOT falsely flagged "no UPS".
    var byRack = Object.create(null);
    for (var b = 0; b < racks.length; b++) {
      byRack[racks[b].id] = { load: rackLoad[b], prot: rackProt[b] };
    }
    var runtimeMin = protectedW > 0 ? upsEnergyWmin / protectedW : 0;
    var gen = room && room.generator;
    var genCapW = gen ? (gen.capKw || 0) * 1000 : 0;
    var transferSec = gen ? (gen.transferSec || 0) : 0;
    var genAdequate = !!gen && totalEquipW > 0 && genCapW >= totalEquipW;
    var transferBridged = runtimeMin * 60 >= transferSec;
    var tier;
    if (totalEquipW <= 0)                             tier = 'none';
    else if (protectedW <= 0)                         tier = 'off';
    else if (genAdequate && transferBridged)          tier = 'generator';
    else                                              tier = 'ups';
    return {
      tier: tier, runtimeMin: runtimeMin,
      totalEquipW: totalEquipW, protectedW: protectedW, unprotectedW: unprotectedW,
      hasGen: !!gen, genCapW: genCapW, transferSec: transferSec,
      genUndersized: !!gen && totalEquipW > 0 && genCapW < totalEquipW,
      genTransferGap: !!gen && genAdequate && !transferBridged,
      // E17/E18: room UPS + cross-rack PDU feeds.
      dcUpsCapW: dcUpsCapW, hasDcUps: dcUpsCapW > 0,
      poolCoveredW: poolCoveredW, feedCount: pduFeeds.length, byRack: byRack
    };
  }

  // E5: total cost of ownership. Capex = the one-time build cost (equipment +
  // cooling hardware + baseline room cooling = summarizeRoom().cost). Annual
  // opex = recurring electricity ([[E9]] powerCost) + ISP flat fee ([[N7]]) +
  // ISP usage ([[E10]]). TCO over `years` = capex + years*opex. The cumulative
  // series + the capex/opex crossover year drive the readout token, the details
  // pane, and the TCO report. Teaches that the lowest-capex build often loses
  // on opex once it runs (the lines cross).
  function tco(room, catalog, years) {
    years = years > 0 ? years : 3;
    var s = summarizeRoom(room, catalog);
    var capex = s.cost || 0;
    var powerYr = (s.powerCost && s.powerCost.usdPerYear) || 0;
    var ispYr = ((s.ispCostMo || 0) * 12) + ((s.ispUsage && s.ispUsage.usdPerYear) || 0);
    var leaseYr = (s.rentCostMo || 0) * 12;   // E12: leased equipment recurs as opex
    var opexYr = powerYr + ispYr + leaseYr;
    var series = [];
    for (var y = 0; y <= years; y++) series.push({ year: y, cumulative: capex + y * opexYr });
    return {
      years: years, capex: capex, opexPerYear: opexYr,
      opex: { power: powerYr, isp: ispYr, lease: leaseYr },
      total: capex + years * opexYr, series: series,
      crossoverYears: opexYr > 0 ? (capex / opexYr) : Infinity   // year when accumulated opex == capex
    };
  }

  // E15: Power Usage Effectiveness - the canonical data-center efficiency KPI.
  //   PUE = total facility power / IT power.
  // IT power is the electrical draw of the compute/network gear (everything
  // EXCEPT cooling). Total facility power adds the energy spent rejecting that
  // gear's heat: the cooling COMPRESSOR (chiller/CRAC) plus the diffuser FANS.
  // The compressor draw is modeled as heat-removed / COP - a coefficient of
  // performance of ~3.5 means it takes 1 W of electricity to move 3.5 W of heat.
  // PUE 1.0 is the unreachable ideal (no overhead); a tight modern hall runs
  // ~1.2-1.4, an average room ~1.8-2.0, a poorly-cooled one 2.0+. The teaching
  // point: cooling is not free, and OVER-cooling (piling on diffuser fans the
  // load doesn't need) pushes PUE up just like under-cooling does.
  var BTU_PER_W = 3.412;          // 1 watt of heat = 3.412 BTU/hr
  var COOLING_COP = 3.5;          // chiller coefficient of performance (teaching value)
  function pue(room, catalog) {
    var s = summarizeRoom(room, catalog || room);
    var fanW  = s.coolWatts || 0;                       // diffuser / CRAC fan electrical draw
    var itW   = Math.max(0, (s.watts || 0) - fanW);     // everything that isn't cooling = IT load
    var heatW = (s.btu || 0) / BTU_PER_W;               // equipment heat to reject (W-equivalent)
    var chillerW = heatW / COOLING_COP;                 // compressor electrical to reject it
    var coolingW = fanW + chillerW;
    var totalW = itW + coolingW;
    return {
      pue: itW > 0 ? totalW / itW : 0,
      itW: itW, coolingW: coolingW, fanW: fanW, chillerW: chillerW,
      totalW: totalW, cop: COOLING_COP
    };
  }

  // UI5: faculty grade rubric. A scenario may carry an `acceptance` block in
  // state.scenario (rides inside the share code like `locked`); each key is a
  // pass/fail criterion checked against the LIVE build. evaluateAcceptance
  // returns one row per criterion - { key, label, ok, detail } - plus an
  // overall `passed`/`metCount`/`total`. The details pane renders these as a
  // checklist that flips green as the student's build satisfies each one.
  //
  // Supported keys (all optional; unknown keys are ignored):
  //   minVms / maxVms              VM-equivalent compute
  //   minGpus / maxGpus            GPU count
  //   minStorageTb / maxStorageTb  storage (TB)
  //   minRacks / maxRacks          rack count
  //   maxBudget                    total cost (capex) <= $N
  //   maxWatts                     room draw <= N W
  //   maxBtu                       heat output <= N BTU/hr
  //   maxPue                       PUE <= N (cooling efficiency)
  //   minUplinkGbps                capacity of the ISPs the racks are wired to >= N Gbps
  //   mustHaveUps  (true)          no rack with critical gear left unprotected
  //   mustHaveGenerator (true)     room rides a cut on a generator
  //   noErrors    (true)           validateBuild emits no error-severity findings
  var ACCEPTANCE_SPEC = {
    minVms:       { label: function (v) { return '≥ ' + v + ' VMs'; },          get: function (s) { return s.vmCapacity || 0; },           ok: function (a, v) { return a >= v; }, fmt: function (s) { return (s.vmCapacity || 0) + ' VM'; } },
    maxVms:       { label: function (v) { return '≤ ' + v + ' VMs'; },          get: function (s) { return s.vmCapacity || 0; },           ok: function (a, v) { return a <= v; }, fmt: function (s) { return (s.vmCapacity || 0) + ' VM'; } },
    minGpus:      { label: function (v) { return '≥ ' + v + ' GPUs'; },         get: function (s) { return s.gpuCount || 0; },             ok: function (a, v) { return a >= v; }, fmt: function (s) { return (s.gpuCount || 0) + ' GPU'; } },
    maxGpus:      { label: function (v) { return '≤ ' + v + ' GPUs'; },         get: function (s) { return s.gpuCount || 0; },             ok: function (a, v) { return a <= v; }, fmt: function (s) { return (s.gpuCount || 0) + ' GPU'; } },
    minStorageTb: { label: function (v) { return '≥ ' + v + ' TB'; },           get: function (s) { return s.storageTB || 0; },            ok: function (a, v) { return a >= v; }, fmt: function (s) { return (s.storageTB || 0) + ' TB'; } },
    maxStorageTb: { label: function (v) { return '≤ ' + v + ' TB'; },           get: function (s) { return s.storageTB || 0; },            ok: function (a, v) { return a <= v; }, fmt: function (s) { return (s.storageTB || 0) + ' TB'; } },
    minRacks:     { label: function (v) { return '≥ ' + v + ' racks'; },        get: function (s) { return s.rackCount || 0; },            ok: function (a, v) { return a >= v; }, fmt: function (s) { return (s.rackCount || 0) + ' racks'; } },
    maxRacks:     { label: function (v) { return '≤ ' + v + ' racks'; },        get: function (s) { return s.rackCount || 0; },            ok: function (a, v) { return a <= v; }, fmt: function (s) { return (s.rackCount || 0) + ' racks'; } },
    maxBudget:    { label: function (v) { return '≤ $' + Number(v).toLocaleString(); }, get: function (s) { return s.cost || 0; },        ok: function (a, v) { return a <= v; }, fmt: function (s) { return '$' + Math.round(s.cost || 0).toLocaleString(); } },
    maxWatts:     { label: function (v) { return '≤ ' + Number(v).toLocaleString() + ' W'; }, get: function (s) { return s.watts || 0; },  ok: function (a, v) { return a <= v; }, fmt: function (s) { return Math.round(s.watts || 0).toLocaleString() + ' W'; } },
    maxBtu:       { label: function (v) { return '≤ ' + Number(v).toLocaleString() + ' BTU'; }, get: function (s) { return s.btu || 0; },  ok: function (a, v) { return a <= v; }, fmt: function (s) { return Math.round(s.btu || 0).toLocaleString() + ' BTU'; } },
    minUplinkGbps:{ label: function (v) { return '≥ ' + v + ' Gbps ISP uplink'; }, get: function (s) { return (s.ispCapBps || 0) / 1e9; },  ok: function (a, v) { return a >= v; }, fmt: function (s) { return Math.round((s.ispCapBps || 0) / 1e9) + ' Gbps'; } }
  };

  function evaluateAcceptance(room, catalog) {
    var acc = room && room.scenario && room.scenario.acceptance;
    if (!acc || typeof acc !== 'object') return null;
    var s = summarizeRoom(room, catalog || room);
    var rows = [];
    // Numeric / threshold criteria from the spec table.
    for (var key in ACCEPTANCE_SPEC) {
      if (!Object.prototype.hasOwnProperty.call(acc, key)) continue;
      var v = acc[key];
      if (v == null) continue;
      var spec = ACCEPTANCE_SPEC[key];
      var actual = spec.get(s);
      rows.push({ key: key, label: spec.label(v), ok: !!spec.ok(actual, v), detail: spec.fmt(s) });
    }
    // maxPue (needs the pue() helper, not a plain summary field).
    if (acc.maxPue != null) {
      var p = pue(room, catalog || room);
      rows.push({ key: 'maxPue', label: '≤ PUE ' + acc.maxPue,
        ok: p.itW > 0 && p.pue > 0 && p.pue <= acc.maxPue,
        detail: p.itW > 0 ? ('PUE ' + p.pue.toFixed(2)) : 'no load' });
    }
    // mustHaveUps: every rack with critical gear is UPS-protected (resilience
    // isn't 'off', and nothing is left unprotected).
    if (acc.mustHaveUps) {
      var rez = s.resilience || {};
      var upsOk = rez.tier !== 'off' && (rez.unprotectedW || 0) <= 0 && rez.totalEquipW > 0;
      rows.push({ key: 'mustHaveUps', label: 'All critical gear on UPS', ok: !!upsOk,
        detail: rez.totalEquipW > 0 ? (upsOk ? 'protected' : 'unprotected load') : 'no load' });
    }
    // mustHaveGenerator: rides a cut indefinitely on a generator.
    if (acc.mustHaveGenerator) {
      var rz = s.resilience || {};
      rows.push({ key: 'mustHaveGenerator', label: 'Generator-backed', ok: rz.tier === 'generator',
        detail: rz.tier === 'generator' ? 'generator' : (rz.tier === 'ups' ? 'UPS only' : 'no backup') });
    }
    // noErrors: validateBuild reports no error-severity findings.
    if (acc.noErrors) {
      var errs = findings(room, catalog || room).filter(function (f) { return f.severity === 'error'; });
      rows.push({ key: 'noErrors', label: 'No build errors', ok: errs.length === 0,
        detail: errs.length ? (errs.length + ' error' + (errs.length > 1 ? 's' : '')) : 'clean' });
    }
    var met = 0;
    for (var i = 0; i < rows.length; i++) if (rows[i].ok) met++;
    return { rows: rows, metCount: met, total: rows.length, passed: rows.length > 0 && met === rows.length };
  }

  // Teaching estimate of average room temperature. Baseline is the
  // room's desired temp (what the baseline cooling is paid to hold);
  // the room rises 10°F for every 1.0 ratio of equipment heat to
  // available cooling (the same cap ROOM_OVER_COOLING uses: the room's
  // plant plus the diffuser cooling the returns take back). At ratio 1
  // (heat == cooling) it sits one design-span above target; beyond
  // that it climbs. An uncooled room with any load pegs hot.
  var TEMP_SPAN_F   = 10;     // °F gained per 1.0 heat/cooling ratio
  var TEMP_MAX_F    = 140;    // clamp so the readout stays sane

  function estimateRoomTemp(room, catalog) {
    var heat    = summarizeRoom(room, catalog || room).btu;
    var cooling = coolingCapacity(room).total;
    var baseF   = (room.desiredTempF != null) ? room.desiredTempF : 65;
    var ratio;
    if (cooling <= 0) ratio = heat > 0 ? 6 : 0;     // no cooling + load → very hot
    else              ratio = heat / cooling;
    if (ratio < 0) ratio = 0;
    var f = baseF + ratio * TEMP_SPAN_F;
    if (f > TEMP_MAX_F) f = TEMP_MAX_F;
    return { f: f, c: (f - 32) * 5 / 9 };
  }

  // CFG3: the heat field of a room on the 1 inch grid runs on its
  // coarseRoom, one value per HEAT_CELL_IN cell; the result says so with
  // `cell` (inches per value) and its own W and H.
  function computeHeatField(room, catalog, opts) {
    if (room && !room._coarse) {
      var cr = coarseRoom(room);
      var res = computeHeatFieldCoarse(cr, (!catalog || catalog === room) ? cr : catalog, opts);
      res.cell = CELL_IN;
      return res;
    }
    return computeHeatFieldCoarse(room, catalog, opts);
  }
  function computeHeatFieldCoarse(room, catalog, opts) {
    var W = room.widthTiles | 0;
    var H = room.heightTiles | 0;
    if (W <= 0 || H <= 0) return { field: new Float32Array(0), max: 0, peak: 0, W: 0, H: 0 };

    // CFG2: the field is tuned per 2 ft tile. On the 1 ft grid each 2 ft pass
    // is k^2 diffusion sub-passes (the same spread per foot), each keeping
    // the k^2-th root of the pass's loss, and the source lands once at the
    // end of the pass as it does on the 2 ft grid. Adding it every sub-pass
    // instead spreads the fresh heat early and leaves a lone rack's peak at
    // 75% of its 2 ft reading; this way it is 103%, with the same total. The
    // result is scaled by k^2 so a tile reads as heat per 2 ft square, the
    // unit ROOM_HOTSPOT and the color ramp expect.
    var gk = gridK(room), gk2 = gk * gk;
    var iters = ((opts && opts.iterations) || 12) * gk2;
    if (W * H > 4000 * gk2) iters = Math.min(iters, 6 * gk2);

    var N = W * H;
    var S = new Float32Array(N);
    // UI7: racks in a back-to-back hot aisle get a containment discount -
    // their hot-side deposit is halved. E16: reuse the same aisle info to
    // classify cold/hot tiles for cool-source effectiveness.
    var aisleInfo = hotAisleInfo(room);
    var contained = aisleInfo.contained;
    for (var i = 0; i < room.racks.length; i++) {
      var rk = room.racks[i];
      var factor = contained[rk.id] ? 0.5 : 1;
      var srcs = getSourceCells(rk, W, H, catalog, gk);
      for (var k = 0; k < srcs.length; k++) {
        var idx = srcs[k].y * W + srcs[k].x;
        S[idx] += srcs[k].btu * factor;
      }
    }
    // E8/E16: cool sources subtract from S before diffusion runs. Supply
    // diffusers add negative heat (scaled by placement); returns DRAIN the hot
    // plume and clamp at 0 so they never carve a cold hole below ambient.
    var sets = buildAisleSets(room, W, H, aisleInfo);
    var sinks = getCoolSourceCells(room, W, H, sets);
    for (var si = 0; si < sinks.length; si++) {
      var sp = sinks[si].y * W + sinks[si].x;
      if (sinks[si].drain) S[sp] = Math.max(0, S[sp] + sinks[si].btu);
      else                 S[sp] += sinks[si].btu;
    }
    // F26: blocked tiles are solid. Nothing can be placed on one, but zero
    // any stray deposit so heat never starts inside a wall.
    var blk = blockedMask(room, W, H);
    if (blk) for (var bz = 0; bz < N; bz++) if (blk[bz]) S[bz] = 0;
    var F = new Float32Array(S);
    var Fp = new Float32Array(N);
    var loss = 0.92, src = 0.08;
    // E11: the room walls are INSULATING, not open. Two effects:
    //  (1) Reflecting (no-flux) boundary - a neighbor past the perimeter
    //      mirrors back the cell's own value, so heat never diffuses OUT
    //      through a wall; it concentrates against it. A rack pushed against
    //      a wall therefore runs hotter than the same rack in open floor.
    //  (2) Wall TRAP - a wall also retards dissipation, so the more walls
    //      bounding a cell (edge = 1, corner = 2) the less heat it sheds
    //      (effective loss closer to 1). This turns "don't crowd the walls /
    //      corners" into a visible teaching signal. WALL_TRAP is the per-wall
    //      retention bonus (capped below 1 so the field still converges).
    var WALL_TRAP = 0.02;
    // W1/W2: interior walls and wall types change what each side of a tile
    // sees. See wallCoefficients.
    var wc = wallCoefficients(room, W, H, blk);
    var wMode = wc.mode, wK = wc.k, wTrap = wc.trap;
    // CFG2: a sub-pass's loss per tile. Only the 1 ft row against a wall
    // traps, so it takes the trap of the whole 2 ft edge tile (k times as
    // much), which keeps the edge square's mean near the 2 ft 0.94.
    var subLoss = null;
    if (gk2 !== 1) {
      subLoss = new Float64Array(N);
      for (var sl = 0; sl < N; sl++) subLoss[sl] = Math.pow(loss + wTrap[sl] * WALL_TRAP * gk, 1 / gk2);
    }

    // E21: ADVECTION - heat drifts toward the return vents (their suction
    // biases airflow), not just isotropic diffusion. Build a per-tile drift
    // vector pointing at the CFM-weighted resultant of the PLACED returns, with
    // strength set by distance to the nearest return. The diffusion stencil
    // then weights the UPWIND neighbor more and the DOWNWIND neighbor less
    // (weights still sum to 1, so the pass stays stable + bounded). No placed
    // returns -> no drift -> isotropic (the old behavior, unchanged).
    var ADV_MAX = 0.6 / gk;   // max neighbor-weight asymmetry (keep < 1 so weights stay >= 0)
    var DRIFT_DECAY = 0.12 / gk;   // drift strength falls off per tile from the nearest return
    var gx = null, gy = null, rets = [];
    if (room.coolSources) {
      for (var rci = 0; rci < room.coolSources.length; rci++) {
        var rcc = room.coolSources[rci], rrx, rry;
        if (rcc.kind === 'inrow') {
          // E22: an in-row cooler pulls the hot aisle into the middle of its
          // back half.
          var il = rackLanes({ gridCell: rcc.gridCell, orientation: rcc.orientation }, gk)[0];
          rrx = (il.exhaust[0].x + il.exhaust[gk - 1].x) / 2;
          rry = (il.exhaust[0].y + il.exhaust[gk - 1].y) / 2;
        } else if (rcc.role !== 'return') {
          continue;
        } else {
          // CFG2: a 2 ft return pulls from the middle of its k x k tiles.
          rrx = (rcc.gridCell[0] | 0) + (gk - 1) / 2; rry = (rcc.gridCell[1] | 0) + (gk - 1) / 2;
        }
        if (rrx < 0 || rrx >= W || rry < 0 || rry >= H) continue;
        rets.push({ x: rrx, y: rry, cfm: (rcc.cfm | 0) || 1 });
      }
    }
    if (rets.length) {
      gx = new Float32Array(N); gy = new Float32Array(N);
      for (var dy0 = 0; dy0 < H; dy0++) {
        for (var dx0 = 0; dx0 < W; dx0++) {
          var dp = dy0 * W + dx0, ax = 0, ay = 0, dmin = 1e9;
          for (var rj = 0; rj < rets.length; rj++) {
            var ddx = rets[rj].x - dx0, ddy = rets[rj].y - dy0;
            var dd = Math.sqrt(ddx * ddx + ddy * ddy);
            if (dd < dmin) dmin = dd;
            var dn = dd < 0.5 ? 0.5 : dd;
            var pull = rets[rj].cfm / (dn * dn);
            ax += pull * (ddx / dn);
            ay += pull * (ddy / dn);
          }
          var mag = Math.sqrt(ax * ax + ay * ay);
          if (mag > 1e-6) {
            var strength = 1 - dmin * DRIFT_DECAY;
            if (strength < 0) strength = 0; else if (strength > 1) strength = 1;
            gx[dp] = (ax / mag) * strength;
            gy[dp] = (ay / mag) * strength;
          }
        }
      }
    }

    for (var it = 0; it < iters; it++) {
      var srcNow = ((it + 1) % gk2 === 0) ? src : 0;    // every pass on the 2 ft grid
      for (var y = 0; y < H; y++) {
        for (var x = 0; x < W; x++) {
          var p = y * W + x;
          if (blk && blk[p]) { Fp[p] = 0; continue; }   // F26: a blocked tile holds no heat
          var c = F[p];
          // A blocked neighbor counts as wall (F26): reflecting + wall trap,
          // exactly like the room's own perimeter. W1/W2: interior walls and
          // the wall types set each side's mode (see wallCoefficients).
          var b4 = p * 4, m;
          m = wMode[b4];                        // reflecting: missing neighbor = self
          var n = m === 0 ? F[p - W] : m === 1 ? c : m === 2 ? wK[b4] * F[p - W] + (1 - wK[b4]) * c : wK[b4] * c;
          m = wMode[b4 + 1];
          var s = m === 0 ? F[p + W] : m === 1 ? c : m === 2 ? wK[b4 + 1] * F[p + W] + (1 - wK[b4 + 1]) * c : wK[b4 + 1] * c;
          m = wMode[b4 + 2];
          var w = m === 0 ? F[p - 1] : m === 1 ? c : m === 2 ? wK[b4 + 2] * F[p - 1] + (1 - wK[b4 + 2]) * c : wK[b4 + 2] * c;
          m = wMode[b4 + 3];
          var e = m === 0 ? F[p + 1] : m === 1 ? c : m === 2 ? wK[b4 + 3] * F[p + 1] + (1 - wK[b4 + 3]) * c : wK[b4 + 3] * c;
          var cellLoss = subLoss ? subLoss[p] : loss + wTrap[p] * WALL_TRAP;   // edge 0.94, corner 0.96 (vs 0.92 interior)
          // Drift-biased weights: a return to the EAST (gx>0) means heat flows
          // east, so p draws MORE from its WEST (upwind) neighbor and less from
          // the EAST (downwind) one. Symmetric so the five weights sum to 1.
          var wN = 0.2, wS = 0.2, wW = 0.2, wE = 0.2;
          if (gx) {
            var ix = ADV_MAX * gx[p], iy = ADV_MAX * gy[p];
            wW = 0.2 * (1 + ix); wE = 0.2 * (1 - ix);
            wN = 0.2 * (1 + iy); wS = 0.2 * (1 - iy);
          }
          Fp[p] = (wN * n + wS * s + wW * w + wE * e + 0.2 * c) * cellLoss + S[p] * srcNow;
        }
      }
      // swap F and Fp
      var tmp = F; F = Fp; Fp = tmp;
    }
    if (gk2 !== 1) for (var sc = 0; sc < N; sc++) F[sc] *= gk2;
    var max = 0;
    for (var m = 0; m < N; m++) if (F[m] > max) max = F[m];
    // CFG2: `peak` is the hottest 2 ft square, the unit ROOM_HOTSPOT's
    // threshold is set in: the tile max on the 2 ft grid, the best k x k
    // window mean on the 1 ft grid (a single 1 ft tile can poke a little
    // above its square's mean).
    var peak = max;
    if (gk2 !== 1) {
      peak = 0;
      for (var py = 0; py + gk <= H; py++) {
        for (var px = 0; px + gk <= W; px++) {
          var ws = 0;
          for (var qy = 0; qy < gk; qy++) for (var qx = 0; qx < gk; qx++) ws += F[(py + qy) * W + px + qx];
          if (ws / gk2 > peak) peak = ws / gk2;
        }
      }
    }
    return { field: F, max: max, peak: peak, W: W, H: H };
  }

  // ---- CFG3: the heat field's coarse room ------------------------------
  //
  // The floor is a grid of 1 inch tiles, but the heat field, the aisles and
  // the cooling cells keep the model tuned on the 1 ft grid (CFG2's k = 2: a
  // rack 2 cells wide and 4 deep from its front row, an in-row cooler 1 cell
  // wide, a cooling unit 2 x 2). coarseRoom(room) is a copy of the room laid
  // out on CELL_IN (12 in) cells in that form:
  //   size            the room's width and height in feet, rounded
  //   rack            2 cells wide, centered on its real width, with its
  //                   3 ft drawn back on its real back, so the hot aisle
  //                   between two rows keeps its real width
  //   in-row cooler   1 cell wide, centered, its back on its real back
  //   cooling unit    the 2 x 2 cells nearest its 2 ft square
  //   wall            a 1 ft edge holds a wall when 6 or more of its 12
  //                   inch edges do (the most common type among them)
  //   blocked         a cell is blocked when half or more of it is
  // Devices, the catalog and the cooling plant are the room's own. The
  // engine's spatial entry points (computeHeatField, hotAisleInfo) take an
  // inch room and work on its coarseRoom.
  var CELL_IN = 12;
  function coarseRoom(room) {
    if (!room || room._coarse) return room;
    var G = (data && data.GEOM) || { REAR_CLEAR_IN: 12, INROW_W_IN: 12, INROW_D_IN: 36, COOL_IN: 24 };
    var Wi = room.widthTiles | 0, Hi = room.heightTiles | 0;
    var W = Math.max(1, Math.round(Wi / CELL_IN)), H = Math.max(1, Math.round(Hi / CELL_IN));
    var out = {};
    for (var key in room) if (Object.prototype.hasOwnProperty.call(room, key)) out[key] = room[key];
    out._coarse = true; out._src = room; out.tileFeet = 1; out.widthTiles = W; out.heightTiles = H;
    function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
    // The coarse front row of something `w` by `d` inches whose real front
    // row is gridCell, `cells` wide; its drawn back (36 in behind its front
    // face) on its real back.
    function place(gridCell, o, w, d, cells) {
      var x = gridCell[0] | 0, y = gridCell[1] | 0, fx, fy;
      var along = (o === 'E' || o === 'W') ? y : x;
      var c0 = Math.round((along + w / 2) / CELL_IN - cells / 2);
      if (o === 'S') { fy = Math.round((y + d - 36) / CELL_IN); return [clamp(c0, 0, W - cells), clamp(fy, 0, H - 1)]; }
      if (o === 'E') { fx = Math.round((x + d - 36) / CELL_IN); return [clamp(fx, 0, W - 1), clamp(c0, 0, H - cells)]; }
      if (o === 'W') { fx = Math.round((x + 1 - d + 36) / CELL_IN) - 1; return [clamp(fx, 0, W - 1), clamp(c0, 0, H - cells)]; }
      fy = Math.round((y + 1 - d + 36) / CELL_IN) - 1;                                     // 'N'
      return [clamp(c0, 0, W - cells), clamp(fy, 0, H - 1)];
    }
    out.racks = (room.racks || []).map(function (r) {
      var s = data.rackSizeOf ? data.rackSizeOf(r.modelCid, room.customCatalog) : { w: 24, d: 36 };
      var c = {};
      for (var k in r) if (Object.prototype.hasOwnProperty.call(r, k)) c[k] = r[k];
      c.gridCell = place(r.gridCell, r.orientation, s.w, s.d, 2);
      return c;
    });
    out.coolSources = (room.coolSources || []).map(function (cs) {
      var c = {};
      for (var k in cs) if (Object.prototype.hasOwnProperty.call(cs, k)) c[k] = cs[k];
      if (cs.kind === 'inrow') {
        c.gridCell = place(cs.gridCell, cs.orientation, cs.widthIn > 0 ? cs.widthIn : G.INROW_W_IN,
                           cs.depthIn > 0 ? cs.depthIn : G.INROW_D_IN, 1);
      } else {
        c.gridCell = [clamp(Math.round(cs.gridCell[0] / CELL_IN), 0, Math.max(0, W - 2)),
                      clamp(Math.round(cs.gridCell[1] / CELL_IN), 0, Math.max(0, H - 2))];
      }
      return c;
    });
    out.uplinks = (room.uplinks || []).map(function (u) {
      var c = {};
      for (var k in u) if (Object.prototype.hasOwnProperty.call(u, k)) c[k] = u[k];
      c.gridCell = [clamp(Math.round(u.gridCell[0] / CELL_IN), 0, Math.max(0, W - 2)),
                    clamp(Math.round(u.gridCell[1] / CELL_IN), 0, Math.max(0, H - 2))];
      return c;
    });
    // Walls: count each 1 ft edge's inch edges by type.
    var tally = {};
    (room.walls || []).forEach(function (w) {
      var key2 = w.o === 'h' ? 'h' + Math.floor(w.x / CELL_IN) + ',' + Math.round(w.y / CELL_IN)
                             : 'v' + Math.round(w.x / CELL_IN) + ',' + Math.floor(w.y / CELL_IN);
      var t = tally[key2] || (tally[key2] = { n: 0, types: {} });
      t.n++; t.types[w.type || 'drywall'] = (t.types[w.type || 'drywall'] || 0) + 1;
    });
    out.walls = [];
    Object.keys(tally).sort().forEach(function (key3) {
      var t = tally[key3];
      if (t.n < CELL_IN / 2) return;
      var best = null;
      for (var ty in t.types) if (!best || t.types[ty] > t.types[best]) best = ty;
      var xy = key3.slice(1).split(',');
      out.walls.push({ o: key3.charAt(0), x: +xy[0], y: +xy[1], type: best });
    });
    // Blocked: half or more of a cell's inches.
    var mask = blockedMask(room, Wi, Hi);
    out.blocked = [];
    if (mask) {
      for (var cy = 0; cy < H; cy++) {
        for (var cx = 0; cx < W; cx++) {
          var n = 0, tot = 0;
          for (var yy = cy * CELL_IN; yy < Math.min(Hi, (cy + 1) * CELL_IN); yy++) {
            for (var xx = cx * CELL_IN; xx < Math.min(Wi, (cx + 1) * CELL_IN); xx++) { tot++; n += mask[yy * Wi + xx]; }
          }
          if (tot && n * 2 >= tot) out.blocked.push([cx, cy, 1, 1]);
        }
      }
    }
    // W5: each 1 ft cell of an outer wall takes the type of most of its
    // inches (the wall's own type on a tie), like the interior walls above.
    out.perimSegs = [];
    if (room.perimSegs && room.perimSegs.length) {
      ['n', 's', 'e', 'w'].forEach(function (side) {
        var horiz = side === 'n' || side === 's', Li = horiz ? Wi : Hi, Lc = horiz ? W : H;
        var inch = perimeterTypes(room, side, Li), base = (room.wallTypes && room.wallTypes[side]) || 'drywall';
        for (var c = 0; c < Lc; c++) {
          var cnt = {}, best = base, bestN = 0;
          for (var q = c * CELL_IN; q < Math.min(Li, (c + 1) * CELL_IN); q++) cnt[inch[q]] = (cnt[inch[q]] || 0) + 1;
          for (var ty in cnt) if (cnt[ty] > bestN || (cnt[ty] === bestN && ty === base)) { best = ty; bestN = cnt[ty]; }
          if (best !== base) out.perimSegs.push({ side: side, a: c, len: 1, type: best });
        }
      });
    }
    function cdoor(d) { return d ? { wall: d.wall, pos: Math.round(d.pos / CELL_IN), flip: d.flip } : d; }
    out.door = cdoor(room.door);
    out.extraDoors = (room.extraDoors || []).map(cdoor);
    return out;
  }
  // hotAisleInfo for either room; on an inch room the aisle cells are its
  // coarseRoom's, `cell` inches each.
  function hotAisleInfoAny(room) {
    if (room && !room._coarse) {
      var cr = coarseRoom(room), info = hotAisleInfo(cr);
      info.cell = CELL_IN; info.W = cr.widthTiles; info.H = cr.heightTiles;
      return info;
    }
    return hotAisleInfo(room);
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
    rackRecords: rackRecords,          // R6: a rack's slot and side-rail records
    rackPduCap: rackPduCap,            // R7: what a rack's PDUs can carry
    bypassAir: bypassAir,              // E23: supply air that goes past the racks
    BYPASS_WARN: BYPASS_WARN,
    summarizeRack: summarizeRack,
    summarizeRoom: summarizeRoom,
    validateBuild: findings,
    getSourceCells: getSourceCells,
    hotAisleInfo: hotAisleInfoAny,     // CFG3: on an inch room, coarse cells (`cell` inches each)
    coarseRoom: coarseRoom,            // CFG3: the room on the heat field's 1 ft cells
    connInfo: connInfo,
    trafficMix: trafficMix,               // N12
    rackNetBw: rackNetBw,
    getCoolSourceCells: getCoolSourceCells,
    coolSourceBtu: coolSourceBtu,
    returnDrainBtu: returnDrainBtu,
    totalCoolBtu: totalCoolBtu,
    coolingCapacity: coolingCapacity,  // F25: room plant + returned diffuser cooling (the cooling cap)
    baseCoolCost: baseCoolCost,
    powerCost: powerCost,
    upsCapacityVA: upsCapacityVA,     // E3: UPS backup VA (editable field or name-parse)
    upsCapacityW: upsCapacityW,
    ispCost: ispCost,                // E10: usage-based ISP transit rate
    ispUsage: ispUsage,
    powerResilience: powerResilience,  // E4: generator + UPS power-cut posture
    upsCapacityW: upsCapacityW,        // E3/E18: a UPS entry's backed watts (VA x PF)
    tco: tco,                          // E5: capex + multi-year opex (cost of ownership)
    pue: pue,                          // E15: Power Usage Effectiveness (cooling overhead)
    evaluateAcceptance: evaluateAcceptance,   // UI5: faculty grade rubric (live pass/fail)
    roomAreaSqFt: roomAreaSqFt,
    blockedMask: blockedMask,
    wallCost: wallCost,                // W1/W2: build price of the walls
    perimeterTypes: perimeterTypes,    // W5: an outer wall's type tile by tile
    racewaysCost: racewaysCost,        // N10: the overhead raceways' price
    wallCoefficients: wallCoefficients,          // F26: per-tile mask of the blocked (non-floor) tiles
    estimateRoomTemp: estimateRoomTemp,
    ROOM_RETURN_F: ROOM_RETURN_F,
    HEAT_REF: HEAT_REF,
    computeHeatField: computeHeatField,
    gridK: gridK,
    rackLanes: rackLanes,
    heatColor: heatColor,
    heatColorRGB: heatColorRGB
  };
})(window.Hotrack = window.Hotrack || {});
