/*
 * Hotrack share code: LZ-String compressed JSON of the build.
 *
 * Mirrors the ENE encoder discipline (strip transient + factory defaults
 * before compression; rehydrate on decode).
 *
 *   encodePayload({name, lab}, state)  -> compressed string
 *   decode(rawInput)                   -> {ok, payload} | {ok:false, error}
 *   decodeUrlOrCode(rawInput)          -> same, accepts full URL with #frag
 *   cleanupInput(s)                    -> trimmed, punctuation-stripped
 *   rehydrate(payload)                 -> fully-populated state
 *   applyHashIfPresent()               -> state | null
 *   setHash(code) / clearHash()
 */
(function (NS) {
  'use strict';

  var SUPPORTED_VERSION = 1;
  var room = NS.room;
  var D = room.DEFAULTS;

  function nowIso() { return new Date().toISOString(); }

  // ── strip ────────────────────────────────────────────────────────────

  function stripRack(r) {
    var out = { id: r.id, gridCell: [r.gridCell[0] | 0, r.gridCell[1] | 0] };
    // R5: the frame model, elided for the standard rack. U count, cost and
    // lease still ride on their own (below), so a code doesn't reprice when
    // the catalog changes.
    if (r.modelCid && r.modelCid !== room.DEFAULT_RACK_CID) out.m = r.modelCid;
    if (r.orientation && r.orientation !== 'N') out.o = r.orientation;
    if (r.rackUnits && r.rackUnits !== D.rackUnits) out.u = r.rackUnits;
    if (r.maxWatts != null && r.maxWatts !== D.maxWatts) out.mw = r.maxWatts;
    if (r.capFromPdus) out.cp = 1;                          // R7: cap follows the PDUs
    if (r.traffic) out.nt = [r.traffic.load, r.traffic.inRack, r.traffic.between];   // N13
    if (r.label) out.label = r.label;
    if (r.description) out.dsc = r.description;
    if (r.color) out.c = r.color;
    // E12: rack-frame pricing (default-elided against the catalog default).
    if (r.cost != null && r.cost !== D.rackCost) out.cost = r.cost;
    if (r.rentUsdMo != null && r.rentUsdMo !== D.rackRentUsdMo) out.rmo = r.rentUsdMo;
    if (r.rent) out.rent = 1;
    if (r.portIn)  out.pi = [r.portIn[0],  r.portIn[1]];    // N4: moved ports
    if (r.portOut) out.po = [r.portOut[0], r.portOut[1]];
    var slots = [];
    for (var i = 0; i < r.slots.length; i++) {
      var s = r.slots[i];
      if (s && s.cid) {
        var entry = { u: s.u, cid: s.cid };   // deviceId omitted (regenerated on rehydrate)
        if (s.locked) entry.l = 1;
        if (s.rent) entry.r = 1;               // E12: leased (default buy = omitted)
        slots.push(entry);
      }
    }
    // R6: a side rail's device rides in the same list with u -1 (left) or -2 (right).
    (r.rails || []).forEach(function (s, ri) {
      if (!s || !s.cid) return;
      var entry = { u: -1 - ri, cid: s.cid };
      if (s.locked) entry.l = 1;
      if (s.rent) entry.r = 1;
      slots.push(entry);
    });
    if (slots.length) out.s = slots;
    return out;
  }

  // W1/W2/W3: wall type ids as one-letter codes in the share code.
  var WALL_CODE = { drywall: 'd', block: 'b', glass: 'g', cage: 'c' };
  var WALL_FROM_CODE = { d: 'drywall', b: 'block', g: 'glass', c: 'cage' };

  // Interior walls as runs: [o, x, y, len] with o 0 = 'h' (runs along x) and
  // 1 = 'v' (runs along y), plus a fifth type code when it isn't drywall.
  // Walls past the room's edges are dropped.
  function stripWalls(state) {
    var W = state.widthTiles, H = state.heightTiles;
    var ws = (state.walls || []).filter(function (w) {
      return w.o === 'h' ? (w.x >= 0 && w.x < W && w.y >= 1 && w.y <= H - 1)
                         : (w.y >= 0 && w.y < H && w.x >= 1 && w.x <= W - 1);
    });
    var hs = ws.filter(function (w) { return w.o === 'h'; })
               .sort(function (a, b) { return (a.y - b.y) || (a.x - b.x); });
    var vs = ws.filter(function (w) { return w.o === 'v'; })
               .sort(function (a, b) { return (a.x - b.x) || (a.y - b.y); });
    var runs = [], doors = [], flips = [];
    function emit(list, o) {
      var cur = null;
      list.forEach(function (w) {
        var t = w.type || 'drywall';
        var along = o === 0 ? w.x : w.y, across = o === 0 ? w.y : w.x;
        if (cur && cur.t === t && cur.across === across && cur.start + cur.len === along) {
          cur.len++;
        } else {
          if (cur) runs.push(cur);
          cur = { o: o, x: w.x, y: w.y, len: 1, t: t, across: across, start: along };
        }
        if (w.door) doors.push(o, w.x, w.y);
        if (w.door && w.doorFlip) flips.push(o, w.x, w.y);     // W4
      });
      if (cur) runs.push(cur);
    }
    emit(hs, 0);
    emit(vs, 1);
    var wl = runs.map(function (r) {
      var a = [r.o, r.x, r.y, r.len];
      if (r.t !== 'drywall') a.push(WALL_CODE[r.t] || 'd');
      return a;
    });
    return { wl: wl, wd: doors, wf: flips };
  }

  function rehydrateWalls(wl, wd, wf) {
    var out = [], byKey = {};
    (wl || []).forEach(function (r) {
      var o = r[0] === 1 ? 'v' : 'h', len = Math.max(1, r[3] | 0);
      var type = WALL_FROM_CODE[r[4]] || 'drywall';
      for (var i = 0; i < len; i++) {
        var w = { o: o, x: (r[1] | 0) + (o === 'h' ? i : 0), y: (r[2] | 0) + (o === 'v' ? i : 0), type: type };
        var key = w.o + w.x + ',' + w.y;
        if (byKey[key]) continue;
        byKey[key] = w;
        out.push(w);
      }
    });
    var d = wd || [];
    for (var j = 0; j + 2 < d.length; j += 3) {
      var hit = byKey[(d[j] === 1 ? 'v' : 'h') + (d[j + 1] | 0) + ',' + (d[j + 2] | 0)];
      if (hit) hit.door = true;
    }
    // W4: interior doors hinged on the other jamb.
    var f = wf || [];
    for (var k = 0; k + 2 < f.length; k += 3) {
      var fh = byKey[(f[k] === 1 ? 'v' : 'h') + (f[k + 1] | 0) + ',' + (f[k + 2] | 0)];
      if (fh && fh.door) fh.doorFlip = true;
    }
    // The order room.sortWalls keeps.
    out.sort(function (a, b) {
      return (a.o === b.o ? 0 : (a.o < b.o ? -1 : 1)) || (a.y - b.y) || (a.x - b.x);
    });
    return out;
  }

  function stripState(state) {
    // CFG3: gi 1 marks a code laid out in inches. A code without it is from
    // before the 1 inch grid, and rehydrate converts it (room.fromLegacy).
    // An inch code always carries the room's size, cooling and power, so a
    // later change to the default room can't change a saved build (that is
    // how Thermal-Crunch lost its back row when the default room shrank).
    var out = { v: 1, gi: 1 };
    out.W  = state.widthTiles;
    out.H  = state.heightTiles;
    out.cb = state.coolingBtu;
    out.pw = state.powerWatts;
    if (state.desiredTempF != null && state.desiredTempF !== D.desiredTempF) out.dt = state.desiredTempF;
    // N12: nm 1 marks a code from the average-load network model; without
    // it, rehydrate reads the old model (full NIC speed, 50% in rack,
    // nothing between racks), so an old code's numbers never change.
    out.nm = 1;
    if (state.netLoadPct != null && state.netLoadPct !== D.netLoadPct) out.al = state.netLoadPct;
    if (state.intraRackPct != null && state.intraRackPct !== D.intraRackPct) out.ir = state.intraRackPct;
    if (state.betweenRackPct != null && state.betweenRackPct !== D.betweenRackPct) out.br = state.betweenRackPct;
    if (state.racks && state.racks.length) {
      out.r = state.racks.map(stripRack);
      // E18: a PDU's power feed points at a UPS deviceId, which regenerates on
      // rehydrate - so encode it as a positional [rackIndex, slotU] ref. Done
      // here (not in stripRack) because it needs to index every rack at once.
      var devLoc = Object.create(null);
      var recsOf = function (rk) { return (rk.slots || []).concat(rk.rails || []); };   // R6
      state.racks.forEach(function (rk, ri) {
        recsOf(rk).forEach(function (sl) {
          if (sl && sl.deviceId) devLoc[sl.deviceId] = [ri, sl.u | 0];
        });
      });
      state.racks.forEach(function (rk, ri) {
        recsOf(rk).forEach(function (sl) {
          if (!sl || !sl.cid || !sl.feedUps) return;
          var ref = devLoc[sl.feedUps];
          if (!ref) return;                                  // stale feed -> dropped
          var encSlots = out.r[ri].s || [];
          for (var k = 0; k < encSlots.length; k++) {
            if (encSlots[k].u === (sl.u | 0)) { encSlots[k].fu = ref; break; }
          }
        });
      });
    }
    if (state.customCatalog && state.customCatalog.length) {
      out.cc = state.customCatalog;
    }
    if (state.coolSources && state.coolSources.length) {
      // Compact form: {k:'o'|'f'|'i', g:[x,y], cfm, t:supplyTempF}. E16: hot-aisle
      // returns ride as rl:'r'; supply is the default and stays elided. E22:
      // an in-row cooler is k:'i' with its facing in `or`.
      out.cs = state.coolSources.map(function (c) {
        var o = {
          k: c.kind === 'floor' ? 'f' : (c.kind === 'inrow' ? 'i' : 'o'),
          g: [c.gridCell[0] | 0, c.gridCell[1] | 0],
          cfm: c.cfm | 0,
          t: c.supplyTempF | 0,
          co: c.cost | 0,
          w: c.watts | 0
        };
        if (c.role === 'return') o.rl = 'r';
        if (c.kind === 'inrow') {
          o.or = c.orientation || 'N';
          // CFG3: its size in inches, when it isn't the default.
          var sz = room.inrowSize(c);
          if (sz.w !== room.GEOM.INROW_W_IN || sz.d !== room.GEOM.INROW_D_IN) o.sz = [sz.w, sz.d];
        }
        return o;
      });
    }
    // N4: ISP uplink objects + directed links. Uplinks keep array order
    // so links can reference them by index. A link encodes as an ordered
    // pair [fromRef, toRef] of [type, index] endpoints (type 'r' →
    // state.racks, 'u' → state.uplinks); rack/uplink ids regenerate on
    // rehydrate, so positional refs survive.
    if (state.uplinks && state.uplinks.length) {
      out.up = state.uplinks.map(function (u) {
        var o = { g: [u.gridCell[0] | 0, u.gridCell[1] | 0], m: u.maxBps };
        if (u.cost)   o.co = u.cost | 0;     // omit free (default-tool) uplinks
        if (u.watts)  o.w  = u.watts | 0;
        if (u.costMo) o.cm = u.costMo | 0;   // N7: monthly ISP fee (opex)
        // N9: a remote site: k 's', its name, fiber as md 'f' (copper is
        // the default), and its own traffic.
        if (u.kind === 'site') {
          o.k = 's';
          if (u.name) o.n = u.name;
          if (u.media === 'fiber') o.md = 'f';
          if (u.demandBps) o.d = u.demandBps;
        }
        return o;
      });
    }
    // N10: overhead raceways as { c: catalog id, g: [x, y], l: length, o: 'v'
    // (east-west elided), w: width (12 elided), f: dollars a foot (0 elided) }.
    if (state.raceways && state.raceways.length) {
      out.rw = state.raceways.map(function (r) {
        var o = { g: [r.gridCell[0] | 0, r.gridCell[1] | 0], l: r.len | 0 };
        if (r.cid) o.c = r.cid;
        if (r.o === 'v') o.o = 'v';
        if ((r.widthIn | 0) !== room.RACEWAY_DEFAULTS.widthIn) o.w = r.widthIn | 0;
        if (+r.costFt) o.f = +r.costFt;
        return o;
      });
    }
    if (state.links && state.links.length) {
      var rIdx = {}; (state.racks || []).forEach(function (r, i) { rIdx[r.id] = i; });
      var uIdx = {}; (state.uplinks || []).forEach(function (u, i) { uIdx[u.id] = i; });
      var encEnd = function (id) {
        if (rIdx[id] != null) return ['r', rIdx[id]];
        if (uIdx[id] != null) return ['u', uIdx[id]];
        return null;
      };
      var ln = [];
      state.links.forEach(function (l) {
        var f = encEnd(l.from), t = encEnd(l.to);
        if (f && t) ln.push([f, t]);
      });
      if (ln.length) out.ln = ln;
    }
    if (state.scenario) out.sc = state.scenario;
    // E4: standby generator (only when present).
    if (state.generator && state.generator.capKw > 0) {
      out.gen = { kw: state.generator.capKw, ts: state.generator.transferSec | 0 };
    }
    // E17: room-level UPS (only when present).
    if (state.dcUps && state.dcUps.capKw > 0) {
      out.du = { kw: state.dcUps.capKw, rt: state.dcUps.runtimeMin | 0,
                 co: state.dcUps.cost | 0, w: state.dcUps.watts | 0 };
    }
    // F26/CFG3: blocked floor as canonical rectangles, flattened to
    // [x, y, w, h, ...] and omitted when there are none. Anything past the
    // walls is dropped.
    if (state.blocked && state.blocked.length) {
      var bk = [];
      room.normBlocked(state.blocked, state.widthTiles, state.heightTiles).forEach(function (b) {
        bk.push(b[0], b[1], b[2], b[3]);
      });
      if (bk.length) out.bk = bk;
    }
    // W1/W3: interior walls (runs) and the doors in them.
    if (state.walls && state.walls.length) {
      var sw = stripWalls(state);
      if (sw.wl.length) out.wl = sw.wl;
      if (sw.wd.length) out.wd = sw.wd;
      if (sw.wf.length) out.wf = sw.wf;
    }
    // W2: outer wall types as four codes in n, s, e, w order, omitted when
    // all four are drywall.
    if (state.wallTypes) {
      var wtc = ['n', 's', 'e', 'w'].map(function (k) {
        return WALL_CODE[state.wallTypes[k]] || 'd';
      }).join('');
      if (wtc !== 'dddd') out.wt = wtc;
    }
    // W5: parts of the outer walls of another type, as [[side, a, len, type
    // code], ...], canonical and omitted when there are none.
    if (state.perimSegs && state.perimSegs.length) {
      var ws = room.normPerimSegs(state.perimSegs, state.widthTiles, state.heightTiles, state.wallTypes)
        .map(function (sg) { return [sg.side, sg.a, sg.len, WALL_CODE[sg.type] || 'd']; });
      if (ws.length) out.ws = ws;
    }
    // W3: outer doors past the first, as [[wall, pos], ...], with a third
    // element 1 when the hinge is flipped (W4).
    if (state.extraDoors && state.extraDoors.length) {
      out.xd = state.extraDoors.map(function (d) {
        return d.flip ? [d.wall, d.pos | 0, 1] : [d.wall, d.pos | 0];
      });
    }
    // Door: encode only if user has moved it off the default
    // (south wall, centered on current width) or flipped its hinge (W4, f).
    if (state.door) {
      var defPos = room.defaultDoor(state).pos;
      if (state.door.wall !== 's' || (state.door.pos | 0) !== defPos || state.door.flip) {
        out.d = { w: state.door.wall, p: state.door.pos | 0 };
        if (state.door.flip) out.d.f = 1;
      }
    }
    return out;
  }

  function encodePayload(meta, state) {
    var payload = {
      v: SUPPORTED_VERSION,
      name: (meta && meta.name) || '',
      lab:  (meta && meta.lab)  || '',
      ts:   nowIso(),
      s:    stripState(state)
    };
    var json = JSON.stringify(payload);
    return LZString.compressToEncodedURIComponent(json);
  }

  // ── cleanup + decode ─────────────────────────────────────────────────

  function cleanupInput(s) {
    if (!s) return '';
    var t = String(s).trim();
    // Strip surrounding angle brackets common in pasted URLs.
    if (t.length && t.charAt(0) === '<') t = t.slice(1);
    if (t.length && t.charAt(t.length - 1) === '>') t = t.slice(0, -1);
    // Strip trailing punctuation often pasted from prose.
    while (t.length && '.,;:'.indexOf(t.charAt(t.length - 1)) >= 0) {
      t = t.slice(0, -1);
    }
    return t.trim();
  }

  function decode(raw) {
    var input = cleanupInput(raw);
    if (!input) return { ok: false, error: 'empty', message: 'No code provided.' };
    var json;
    try {
      json = LZString.decompressFromEncodedURIComponent(input);
    } catch (e) {
      return { ok: false, error: 'decompress', message: 'Could not decompress.' };
    }
    if (!json) return { ok: false, error: 'decompress', message: 'Code is empty or corrupt.' };
    var p;
    try { p = JSON.parse(json); } catch (e2) {
      return { ok: false, error: 'json', message: 'Code is not valid JSON.' };
    }
    if (!p || typeof p !== 'object') {
      return { ok: false, error: 'shape', message: 'Code is not a Hotrack payload.' };
    }
    if (p.v !== SUPPORTED_VERSION) {
      return { ok: false, error: 'version',
        message: 'Code version ' + p.v + ' not supported (need ' + SUPPORTED_VERSION + ').' };
    }
    return { ok: true, payload: p };
  }

  function decodeUrlOrCode(raw) {
    if (!raw) return decode('');
    var input = String(raw);
    var hashIdx = input.indexOf('#');
    if (hashIdx >= 0) input = input.slice(hashIdx + 1);
    return decode(input);
  }

  // ── rehydrate ────────────────────────────────────────────────────────

  function rehydrateRack(r) {
    var rackUnits = r.u || D.rackUnits;
    var slots = new Array(rackUnits);
    for (var i = 0; i < rackUnits; i++) slots[i] = null;
    var rails = [null, null];                  // R6: u -1 is the left rail, -2 the right
    if (r.s) {
      for (var k = 0; k < r.s.length; k++) {
        var s = r.s[k];
        if (s && s.cid != null && ((s.u >= 0 && s.u < rackUnits) || s.u === -1 || s.u === -2)) {
          var rec = { u: s.u, deviceId: room.nextId('d'), cid: s.cid };
          if (s.l) rec.locked = true;
          if (s.r) rec.rent = true;            // E12: leased
          if (s.fu && s.fu.length === 2) rec._feedRef = [s.fu[0] | 0, s.fu[1] | 0];  // E18: resolved post-build
          if (s.u < 0) rails[-s.u - 1] = rec; else slots[s.u] = rec;
        }
      }
    }
    return {
      // Always allocate a fresh id at rehydrate time so the live
      // counter stays ahead of every rack in state. Honoring the
      // encoded id let it collide with a later `nextId('r')` call
      // (e.g. when the user pasted a rack right after loading a
      // scenario), and the colliding rack masked the original in
      // `findRack` lookups. Encoded ids are session-local handles -
      // nothing outside the session needs the same value back.
      id: room.nextId('r'),
      modelCid: r.m || room.DEFAULT_RACK_CID,   // R5: older codes have no `m`: standard rack
      label: r.label || null,
      description: r.dsc || '',
      color: r.c || null,
      gridCell: r.gridCell ? [r.gridCell[0] | 0, r.gridCell[1] | 0] : [0, 0],
      orientation: r.o || 'N',
      rackUnits: rackUnits,
      maxWatts: (r.mw != null) ? r.mw : D.maxWatts,
      capFromPdus: !!r.cp,                      // R7
      traffic: (r.nt && r.nt.length === 3) ? { load: +r.nt[0] || 0, inRack: +r.nt[1] || 0, between: +r.nt[2] || 0 } : null,   // N13
      // E12: rack-frame pricing (catalog default when elided).
      cost: (r.cost != null) ? r.cost : D.rackCost,
      rentUsdMo: (r.rmo != null) ? r.rmo : D.rackRentUsdMo,
      rent: !!r.rent,
      portIn:  (r.pi && r.pi.length === 2) ? [+r.pi[0], +r.pi[1]] : null,
      portOut: (r.po && r.po.length === 2) ? [+r.po[0], +r.po[1]] : null,
      slots: slots,
      rails: rails
    };
  }

  // F26: an old code's [x0, y0, x1, y1, ...] tiles back to [[x, y], ...]
  // (room.fromLegacy makes them rectangles); CFG3: an inch code's
  // [x, y, w, h, ...] back to [[x, y, w, h], ...]. No `bk`: no blocks.
  function rehydrateBlocked(bk, inches) {
    var out = [], i;
    if (!bk || !bk.length) return out;
    if (inches) {
      for (i = 0; i + 3 < bk.length; i += 4) out.push([bk[i] | 0, bk[i + 1] | 0, bk[i + 2] | 0, bk[i + 3] | 0]);
      return out;
    }
    for (i = 0; i + 1 < bk.length; i += 2) out.push([bk[i] | 0, bk[i + 1] | 0]);
    out.sort(function (a, b) { return (a[1] - b[1]) || (a[0] - b[0]); });
    return out;
  }

  function rehydrate(payload) {
    var s = payload && payload.s ? payload.s : {};
    // CFG3: a code without `gi` is laid out in old tiles: 2 ft, or 1 ft with
    // gf 1 (an older `tf`, the Tile size field before CFG2, only changed
    // labels). Its old default size is 9 x 8 tiles.
    var inches = s.gi === 1;
    var st = {
      v: 1,
      widthTiles:  (s.W  != null) ? s.W  : (inches ? D.widthTiles : 9),
      heightTiles: (s.H  != null) ? s.H  : (inches ? D.heightTiles : 8),
      coolingBtu:  (s.cb != null) ? s.cb : D.coolingBtu,
      powerWatts:  (s.pw != null) ? s.pw : D.powerWatts,
      desiredTempF: (s.dt != null) ? s.dt : D.desiredTempF,
      netLoadPct:     (s.al != null) ? s.al : (s.nm ? D.netLoadPct : 1),          // N12
      intraRackPct:   (s.ir != null) ? s.ir : (s.nm ? D.intraRackPct : 0.5),
      betweenRackPct: (s.br != null) ? s.br : (s.nm ? D.betweenRackPct : 0),
      racks: [],
      customCatalog: s.cc ? s.cc.slice() : [],
      scenario: s.sc || null,
      generator: s.gen ? { capKw: +s.gen.kw || 0, transferSec: s.gen.ts | 0 } : null,
      dcUps: s.du ? { capKw: +s.du.kw || 0, runtimeMin: s.du.rt | 0, cost: s.du.co | 0, watts: s.du.w | 0 } : null,
      door: s.d ? (s.d.f ? { wall: s.d.w, pos: s.d.p | 0, flip: true } : { wall: s.d.w, pos: s.d.p | 0 }) : null,
      blocked: rehydrateBlocked(s.bk, inches),
      walls: rehydrateWalls(s.wl, s.wd, s.wf),
      wallTypes: (s.wt && s.wt !== 'dddd') ? {
        n: WALL_FROM_CODE[s.wt.charAt(0)] || 'drywall', s: WALL_FROM_CODE[s.wt.charAt(1)] || 'drywall',
        e: WALL_FROM_CODE[s.wt.charAt(2)] || 'drywall', w: WALL_FROM_CODE[s.wt.charAt(3)] || 'drywall'
      } : null,
      extraDoors: s.xd ? s.xd.map(function (d) {
        return d[2] ? { wall: d[0], pos: d[1] | 0, flip: true } : { wall: d[0], pos: d[1] | 0 };
      }) : [],
      perimSegs: s.ws ? s.ws.map(function (r) {           // W5
        return { side: r[0], a: r[1] | 0, len: r[2] | 0, type: WALL_FROM_CODE[r[3]] || 'drywall' };
      }) : [],
      coolSources: s.cs ? s.cs.map(function (c) {
        var kind = c.k === 'f' ? 'floor' : (c.k === 'i' ? 'inrow' : 'overhead');
        var role = (c.rl === 'r' && kind !== 'inrow') ? 'return' : 'supply';
        var defs = (role === 'return' ? room.RETURN_DEFAULTS : room.COOL_DEFAULTS) || {};
        var d = defs[kind] || {};
        var rec = {
          id: room.nextId('cs'),
          kind: kind,
          role: role,
          gridCell: [c.g[0] | 0, c.g[1] | 0],
          cfm: c.cfm | 0,
          supplyTempF: c.t | 0,
          // Older codes (pre cost/watts) fall back to the kind default.
          cost:  (c.co != null) ? (c.co | 0) : (d.cost  || 0),
          watts: (c.w  != null) ? (c.w  | 0) : (d.watts || 0)
        };
        if (kind === 'inrow') {
          rec.orientation = (c.or === 'E' || c.or === 'S' || c.or === 'W') ? c.or : 'N';
          rec.widthIn = (c.sz && c.sz[0] > 0) ? c.sz[0] | 0 : room.GEOM.INROW_W_IN;   // CFG3
          rec.depthIn = (c.sz && c.sz[1] > 0) ? c.sz[1] | 0 : room.GEOM.INROW_D_IN;
        }
        return rec;
      }) : [],
      uplinks: [],
      links: [],
      // N10: overhead raceways (fresh ids; none in older codes).
      raceways: s.rw ? s.rw.map(function (r) {
        return { id: room.nextId('rw'), cid: (typeof r.c === 'string') ? r.c : null,
                 gridCell: [r.g[0] | 0, r.g[1] | 0], o: r.o === 'v' ? 'v' : 'h',
                 len: Math.max(1, r.l | 0), widthIn: (r.w > 0) ? r.w | 0 : room.RACEWAY_DEFAULTS.widthIn,
                 costFt: Math.max(0, +r.f || 0) };
      }) : []
    };
    if (s.r && s.r.length) {
      for (var i = 0; i < s.r.length; i++) st.racks.push(rehydrateRack(s.r[i]));
    }
    // E18: resolve each PDU's positional power-feed ref to the (fresh) UPS
    // deviceId now sitting at [rackIndex, slotU]. Done after every rack exists.
    for (var ri = 0; ri < st.racks.length; ri++) {
      var rslots = (st.racks[ri].slots || []).concat(st.racks[ri].rails || []);   // R6
      for (var su = 0; su < rslots.length; su++) {
        var rec2 = rslots[su];
        if (!rec2 || !rec2._feedRef) continue;
        var tr = st.racks[rec2._feedRef[0]];
        var fi = rec2._feedRef[1];
        var tgt = tr && (fi < 0 ? (tr.rails || [])[-fi - 1] : tr.slots[fi]);
        if (tgt && tgt.deviceId) rec2.feedUps = tgt.deviceId;
        delete rec2._feedRef;
      }
    }
    // N1: rebuild uplinks (fresh ids, array order preserved) then resolve
    // link endpoints from their [type, index] pairs to those fresh ids.
    if (s.up && s.up.length) {
      for (var u = 0; u < s.up.length; u++) {
        var uo = s.up[u];
        var urec = {
          id: room.nextId('up'),
          gridCell: [uo.g[0] | 0, uo.g[1] | 0],
          maxBps: +uo.m,
          cost:  uo.co | 0,
          watts: uo.w  | 0,
          costMo: uo.cm | 0
        };
        if (uo.k === 's') {                  // N9: a remote site
          urec.kind = 'site';
          urec.name = (typeof uo.n === 'string') ? uo.n.replace(/[<>]/g, '').slice(0, 40) : '';
          urec.media = (uo.md === 'f') ? 'fiber' : 'copper';
          urec.demandBps = Math.max(0, +uo.d || 0);
        }
        st.uplinks.push(urec);
      }
    }
    if (s.ln && s.ln.length) {
      var resolveEnd = function (e) {
        if (!e) return null;
        var t = e[0], idx = e[1] | 0;
        if (t === 'r' && st.racks[idx])   return st.racks[idx].id;
        if (t === 'u' && st.uplinks[idx]) return st.uplinks[idx].id;
        return null;
      };
      for (var k = 0; k < s.ln.length; k++) {
        var f = resolveEnd(s.ln[k][0]), t2 = resolveEnd(s.ln[k][1]);
        // Source must be a rack or (N9) a remote site: only they have an
        // OUT port. A site is never a target.
        var isSiteRef = function (id) { return st.uplinks.some(function (u) { return u.id === id && u.kind === 'site'; }); };
        if (f && t2 && !isSiteRef(t2) && (isSiteRef(f) || st.racks.some(function (r) { return r.id === f; }))) {
          st.links.push({ from: f, to: t2 });
        }
      }
    }
    // CFG3: an old code's room, laid out in old tiles, into inches. A door
    // left at the old default spot is the new default too.
    if (!inches) room.fromLegacy(st, s.gf === 1 ? 1 : 2);
    if (st.perimSegs.length) st.perimSegs = room.normPerimSegs(st.perimSegs, st.widthTiles, st.heightTiles, st.wallTypes);
    return st;
  }

  // ── hash helpers ─────────────────────────────────────────────────────

  function applyHashIfPresent() {
    var h = (location.hash || '').replace(/^#/, '');
    if (!h) return null;
    var res = decode(h);
    if (!res.ok) {
      console.warn('[hotrack] hash decode failed:', res.message);
      return null;
    }
    return rehydrate(res.payload);
  }

  // UI36: the #fragment the build on screen grew from: the page's own at
  // load, then whatever setHash / clearHash write. A share code pasted into
  // the address bar of an open tab changes location.hash without loading
  // it, so it is not this one; app.js saves the build against this one.
  var ownHash = '';
  try { ownHash = location.hash || ''; } catch (e) {}
  function buildHash() { return ownHash; }

  function setHash(code) {
    try { location.hash = code; ownHash = location.hash || ''; } catch (e) {}
  }
  function clearHash() {
    try {
      // Avoid scrolling: replace via history if possible.
      if (history && history.replaceState) {
        history.replaceState(null, '', location.pathname + location.search);
      } else {
        location.hash = '';
      }
    } catch (e) {}
    ownHash = '';
  }

  // ── self-check helper (encode + decode roundtrip) ────────────────────

  function selfCheck(state) {
    try {
      var code = encodePayload({}, state);
      var d = decode(code);
      if (!d.ok) {
        console.warn('[hotrack] selfCheck decode failed:', d.message);
        return false;
      }
      var re = rehydrate(d.payload);
      if (re.widthTiles !== state.widthTiles || re.heightTiles !== state.heightTiles ||
          re.racks.length !== state.racks.length) {
        console.warn('[hotrack] selfCheck shape mismatch');
        return false;
      }
      // E16: guard the cool-source role round-trip - a missed default would
      // silently demote returns to supplies on reload.
      var srcCs = state.coolSources || [], reCs = re.coolSources || [];
      if (reCs.length !== srcCs.length) {
        console.warn('[hotrack] selfCheck coolSources count mismatch');
        return false;
      }
      for (var ci = 0; ci < srcCs.length; ci++) {
        if ((reCs[ci].role || 'supply') !== (srcCs[ci].role || 'supply')) {
          console.warn('[hotrack] selfCheck coolSource role mismatch');
          return false;
        }
        // E22: an in-row cooler comes back as one, facing the same way.
        if (reCs[ci].kind !== srcCs[ci].kind ||
            (srcCs[ci].kind === 'inrow' && (reCs[ci].orientation !== srcCs[ci].orientation ||
              room.inrowSize(reCs[ci]).w !== room.inrowSize(srcCs[ci]).w ||
              room.inrowSize(reCs[ci]).d !== room.inrowSize(srcCs[ci]).d))) {
          console.warn('[hotrack] selfCheck coolSource kind mismatch');
          return false;
        }
      }
      // F26: the blocked floor must come back the same (CFG3: compared in
      // canonical rectangles).
      var blockKey = function (list, W, H) {
        return room.normBlocked(list || [], W, H).map(function (b) { return b.join(','); }).join(' ');
      };
      if (blockKey(re.blocked, re.widthTiles, re.heightTiles) !==
          blockKey(state.blocked, state.widthTiles, state.heightTiles)) {
        console.warn('[hotrack] selfCheck blocked tiles mismatch');
        return false;
      }
      // W1/W3: the interior walls, their types and doors come back the same.
      var wallKey = function (st) {
        var W = st.widthTiles, H = st.heightTiles;
        return (st.walls || []).filter(function (w) {
          return w.o === 'h' ? (w.x >= 0 && w.x < W && w.y >= 1 && w.y <= H - 1)
                             : (w.y >= 0 && w.y < H && w.x >= 1 && w.x <= W - 1);
        }).map(function (w) {
          return w.o + w.x + ',' + w.y + ':' + (w.type || 'drywall') + (w.door ? '+' : '') +
                 (w.door && w.doorFlip ? 'f' : '');
        }).sort().join(' ');
      };
      if (wallKey(re) !== wallKey(state)) {
        console.warn('[hotrack] selfCheck walls mismatch');
        return false;
      }
      // N10: the raceways come back in the same places, kinds and prices.
      var rwKey = function (st) {
        return (st.raceways || []).map(function (r) {
          return (r.cid || '') + '@' + room.racewayRect(r).join(',') + '$' + (r.costFt || 0);
        }).join(' ');
      };
      if (rwKey(re) !== rwKey(state)) {
        console.warn('[hotrack] selfCheck raceways mismatch');
        return false;
      }
      // W2: outer wall types.
      var typesKey = function (t) {
        return ['n', 's', 'e', 'w'].map(function (k) { return (t && t[k]) || 'drywall'; }).join();
      };
      if (typesKey(re.wallTypes) !== typesKey(state.wallTypes)) {
        console.warn('[hotrack] selfCheck wall types mismatch');
        return false;
      }
      // W5: the parts of the outer walls, compared run by run.
      var partsKey = function (st) {
        return ['n', 's', 'e', 'w'].map(function (k) {
          return room.perimeterRuns(st, k).map(function (r) { return r.a + '+' + r.len + r.type; }).join(' ');
        }).join('|');
      };
      if (partsKey(re) !== partsKey(state)) {
        console.warn('[hotrack] selfCheck outer wall parts mismatch');
        return false;
      }
      // W3: the extra outer doors.
      var doorsKey = function (list) {
        return (list || []).map(function (d) { return d.wall + (d.pos | 0) + (d.flip ? 'f' : ''); }).join();
      };
      if (doorsKey(re.extraDoors) !== doorsKey(state.extraDoors)) {
        console.warn('[hotrack] selfCheck extra doors mismatch');
        return false;
      }
      // The first door, its hinge included (W4).
      if (doorsKey([room.effectiveDoor(re)]) !== doorsKey([room.effectiveDoor(state)])) {
        console.warn('[hotrack] selfCheck first door mismatch');
        return false;
      }
      // N9: ISPs and remote sites, and the links between everything.
      var upKey = function (st) {
        var ids = {};
        (st.racks || []).forEach(function (r, i) { ids[r.id] = 'r' + i; });
        (st.uplinks || []).forEach(function (u, i) { ids[u.id] = 'u' + i; });
        return (st.uplinks || []).map(function (u) {
          return [u.gridCell[0], u.gridCell[1], u.maxBps, u.kind || 'isp', u.name || '', u.media || '', u.demandBps || 0].join(',');
        }).join(' ') + ' | ' + (st.links || []).map(function (l) { return ids[l.from] + '>' + ids[l.to]; }).join(' ');
      };
      if (upKey(re) !== upKey(state)) {
        console.warn('[hotrack] selfCheck uplinks or links mismatch');
        return false;
      }
      // R5: every rack keeps its frame model, U count and price.
      var D0 = room.DEFAULT_RACK_CID;
      for (var ri = 0; ri < state.racks.length; ri++) {
        var a = state.racks[ri], b = re.racks[ri];
        if ((a.modelCid || D0) !== (b.modelCid || D0) || a.rackUnits !== b.rackUnits ||
            (a.cost | 0) !== (b.cost | 0) || (a.rentUsdMo | 0) !== (b.rentUsdMo | 0)) {
          console.warn('[hotrack] selfCheck rack model mismatch');
          return false;
        }
      }
      return true;
    } catch (e) {
      console.warn('[hotrack] selfCheck threw', e);
      return false;
    }
  }

  NS.encoding = {
    SUPPORTED_VERSION: SUPPORTED_VERSION,
    encodePayload: encodePayload,
    decode: decode,
    decodeUrlOrCode: decodeUrlOrCode,
    cleanupInput: cleanupInput,
    rehydrate: rehydrate,
    applyHashIfPresent: applyHashIfPresent,
    setHash: setHash,
    clearHash: clearHash,
    buildHash: buildHash,          // UI36
    selfCheck: selfCheck
  };
})(window.Hotrack = window.Hotrack || {});
