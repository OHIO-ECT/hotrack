/*
 * Hotrack room model + mutators. No DOM. No engine coupling.
 *
 * State shape:
 *   {
 *     v: 1,
 *     widthTiles, heightTiles,     // CFG3: a tile is 1 inch, so these are inches
 *     coolingBtu, powerWatts,
 *     racks: [ { id, modelCid, label, gridCell:[x,y], orientation, rackUnits, maxWatts,
 *                slots: [ {u, deviceId, cid} | null ],        // R5: modelCid = frame model
 *                rails: [ {u, deviceId, cid} | null ] x 2 } ],  // R6: left, right side rails
 *     customCatalog: [...],
 *     scenario: null | { id, locked:{...} },
 *     blocked: [ [x, y, w, h], ... ]  // F26/CFG3: non-floor rectangles inside the room
 *     walls: [ {o:'h'|'v', x, y, type, door?, doorFlip?} ],   // W1: interior walls on tile edges
 *     wallTypes: null | {n, s, e, w},              // W2: outer wall types (null = drywall)
 *     perimSegs: [ {side, a, len, type} ],         // W5: part of an outer wall of another type
 *     door: null | {wall, pos, flip?},             // the first outer door (null = south, centered)
 *     extraDoors: [ {wall, pos, flip?} ]           // W3: outer doors past the first
 *   }
 */
(function (NS) {
  'use strict';

  // U1: read-only viewer mode. When on, every build-mutating function no-ops
  // (returns {ok:false, reason:'view-only'}). This is the engine-side backstop
  // for the faculty viewer - the UI also hides the palette + blocks drag/edit,
  // but a no-op here guarantees a stray programmatic call can't change a
  // student's build. The flag is UI-local (set via setViewOnly) and never
  // enters the share code.
  var viewOnly = false;
  function setViewOnly(on) { viewOnly = !!on; }
  function isViewOnly() { return viewOnly; }

  var DEFAULTS = {
    widthTiles: 216,          // CFG3: inches (18 ft by 16 ft, the old 9 x 8 2 ft tiles)
    heightTiles: 192,
    coolingBtu: 6000,
    powerWatts: 3000,
    rackUnits: 48,
    maxWatts: 10000,
    desiredTempF: 65,         // target room temperature; drives baseline cooling cost
    // N12: the network traffic. A device sends its NIC speed times netLoadPct;
    // of that, intraRackPct stays in its rack, betweenRackPct goes to other
    // racks, and the rest (20%) to the internet. (Before N12: full speed and
    // 50% in rack, the rest to the internet; encoding reads old codes so.)
    netLoadPct: 0.1,
    intraRackPct: 0.4,
    betweenRackPct: 0.4,
    // The rack FRAME itself is priced equipment (catalog `rack-std-48u`).
    // These mirror that entry and are the encoding default-elision baseline +
    // the fallback when the catalog hasn't loaded.
    rackCost: 1200,
    rackRentUsdMo: 35
  };
  var DEFAULT_RACK_CID = 'rack-std-48u';

  // CFG3: the floor is a grid of 1 inch tiles, so every position and size is
  // in inches (data.GEOM). Every object is a rectangle of tiles, held as
  // [x0, y0, x1, y1] with x1 and y1 one past its last tile:
  //   a rack or in-row cooler   its own width by its depth plus REAR_CLEAR_IN,
  //                             from its front row at gridCell toward its hot side
  //   a floor or ceiling unit   COOL_IN square from gridCell (its top-left tile)
  //   an ISP box                UPLINK_IN square from gridCell
  //   a remote site (N9)        SITE_IN square from gridCell
  //   a door                    DOOR_IN along its wall from `pos`
  // Blocked floor is a list of [x, y, w, h] rectangles; walls stay one record
  // per tile edge.
  var G = (NS.data && NS.data.GEOM) || { TILE_IN: 1, REAR_CLEAR_IN: 12, RACK_W_IN: 24, RACK_D_IN: 36,
    INROW_W_IN: 12, INROW_D_IN: 36, COOL_IN: 24, UPLINK_IN: 24, SITE_IN: 8, DOOR_IN: 36, HEAT_CELL_IN: 12 };
  function rectOf(x, y, w, h) { return [x, y, x + w, y + h]; }
  function rectsOverlap(a, b) { return a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]; }
  function rectHas(r, x, y) { return x >= r[0] && x < r[2] && y >= r[1] && y < r[3]; }
  // A footprint `w` wide and `depth` deep from its front row at gridCell back
  // toward its hot side. The width runs east for a north or south facing
  // object and south for an east or west one.
  function orientRect(gridCell, orientation, w, depth) {
    var x = gridCell[0] | 0, y = gridCell[1] | 0;
    switch (orientation) {
      case 'S': return [x, y, x + w, y + depth];
      case 'E': return [x, y, x + depth, y + w];
      case 'W': return [x - depth + 1, y, x + 1, y + w];
      default:  return [x, y - depth + 1, x + w, y + 1];        // 'N'
    }
  }
  // A floor or ceiling cooling unit's square, or an ISP box's.
  function blockRect(gridCell, size) { return rectOf(gridCell[0] | 0, gridCell[1] | 0, size, size); }

  // ── id factory (per-document monotonic; not stable across imports) ───

  var idCounters = Object.create(null);
  function nextId(prefix) {
    idCounters[prefix] = (idCounters[prefix] || 0) + 1;
    return prefix + idCounters[prefix];
  }
  function resetIds() { idCounters = Object.create(null); }

  // ── factories ─────────────────────────────────────────────────────────

  function createRoom(opts) {
    opts = opts || {};
    return {
      v: 1,
      widthTiles: opts.widthTiles  || DEFAULTS.widthTiles,
      heightTiles: opts.heightTiles || DEFAULTS.heightTiles,
      coolingBtu:  (opts.coolingBtu != null) ? opts.coolingBtu : DEFAULTS.coolingBtu,
      powerWatts:  (opts.powerWatts != null) ? opts.powerWatts : DEFAULTS.powerWatts,
      desiredTempF: (opts.desiredTempF != null) ? opts.desiredTempF : DEFAULTS.desiredTempF,
      netLoadPct: (opts.netLoadPct != null) ? opts.netLoadPct : DEFAULTS.netLoadPct,
      intraRackPct: (opts.intraRackPct != null) ? opts.intraRackPct : DEFAULTS.intraRackPct,
      betweenRackPct: (opts.betweenRackPct != null) ? opts.betweenRackPct : DEFAULTS.betweenRackPct,
      racks: [],
      customCatalog: [],
      scenario: null,
      door: opts.door || null,             // null = default (south wall, center)
      coolSources: [],                      // E8: per-tile cool-air sources
      uplinks: [],                          // N1: ISP uplink objects (single upload port)
      raceways: [],                         // N10: overhead cable pathways (straight runs)
      links: [],                            // N4: directed edges {from, to} (rack OUT → rack IN / ISP)
      generator: opts.generator || null,    // E4: standby generator {capKw, transferSec} | null
      dcUps: opts.dcUps || null,            // E17: room-level UPS {capKw, runtimeMin, cost, watts} | null
      // F26: rectangles inside the room that are NOT floor ([[x, y, w, h], ...]),
      // so an L-shaped or merged room can be modelled. See setBlockedRect.
      blocked: opts.blocked ? normBlocked(opts.blocked, opts.widthTiles || DEFAULTS.widthTiles,
                                          opts.heightTiles || DEFAULTS.heightTiles) : [],
      // W1/W2/W3: interior walls, outer wall types and the extra outer doors.
      walls: opts.walls ? opts.walls.map(normWall) : [],
      wallTypes: opts.wallTypes ? normWallTypes(opts.wallTypes) : null,
      perimSegs: opts.perimSegs ? normPerimSegs(opts.perimSegs, opts.widthTiles || DEFAULTS.widthTiles,
                                                opts.heightTiles || DEFAULTS.heightTiles, opts.wallTypes) : [],
      extraDoors: opts.extraDoors ? opts.extraDoors.map(function (d) { return doorRecord(d.wall, d.pos | 0, d.flip); }) : []
    };
  }

  // E17: a data-center-level UPS backs the whole floor (vs the per-rack E3
  // units). It's pricier per kW but covers any rack's load from one central
  // bank. Seeded by the floor inspector when the user turns it on.
  var DC_UPS_DEFAULTS = { capKw: 20, runtimeMin: 10, cost: 25000, watts: 250 };

  // Default door = south wall, centered. Returned as a fresh object so
  // callers can mutate without disturbing other rooms.
  function defaultDoor(room) {
    return { wall: 's', pos: Math.max(0, Math.floor((room.widthTiles - G.DOOR_IN) / 2)) };
  }

  function effectiveDoor(room) {
    return room.door ? room.door : defaultDoor(room);
  }

  // W4: a door record. `flip` moves the hinge to the other jamb (east for a
  // north or south door, south for an east or west one); it is left off the
  // record when false. The swing still goes into the room.
  function doorRecord(wall, pos, flip) {
    var d = { wall: wall, pos: pos };
    if (flip) d.flip = true;
    return d;
  }

  // Clamp a door position to a valid offset along its wall. CFG3: a door is
  // DOOR_IN wide from `pos`.
  function clampDoorPos(room, wall, pos) {
    var span = (wall === 'n' || wall === 's') ? room.widthTiles : room.heightTiles;
    if (span < G.DOOR_IN) return 0;
    return Math.max(0, Math.min(span - G.DOOR_IN, pos | 0));
  }

  // The floor tile a door on `wall` at `pos` opens onto (its first tile).
  function doorTile(room, wall, pos) {
    switch (wall) {
      case 'n': return [pos, 0];
      case 's': return [pos, room.heightTiles - 1];
      case 'w': return [0, pos];
      default:  return [room.widthTiles - 1, pos];
    }
  }
  // CFG3: the row of floor tiles an outer door opens onto, DOOR_IN long.
  function doorRectAt(room, wall, pos) {
    var t = doorTile(room, wall, pos);
    return (wall === 'n' || wall === 's') ? rectOf(t[0], t[1], G.DOOR_IN, 1) : rectOf(t[0], t[1], 1, G.DOOR_IN);
  }
  function doorOnBlocked(room, wall, pos) {
    return rectOnBlocked(room, doorRectAt(room, wall, pos));
  }

  // `flip` (W4) sets the hinge; left undefined, the door keeps the one it has.
  function setDoor(room, wall, pos, flip) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    if (flip === undefined) flip = !!effectiveDoor(room).flip;
    if (['n', 's', 'e', 'w'].indexOf(wall) < 0) return { ok: false };
    var clamped = clampDoorPos(room, wall, pos);
    // F26: a door has to open onto floor, not onto a blocked tile.
    if (doorOnBlocked(room, wall, clamped)) return { ok: false, reason: 'blocked' };
    // W3: two doors can't share one spot.
    if (perimeterDoorAt(room, wall, clamped, 0) >= 0) return { ok: false, reason: 'duplicate' };
    var def = defaultDoor(room);
    if (wall === def.wall && clamped === def.pos && !flip) {
      room.door = null;                    // collapse back to default
    } else {
      room.door = doorRecord(wall, clamped, flip);
    }
    return { ok: true, door: effectiveDoor(room) };
  }

  // R5: the catalog entry for a rack frame model, or null when `cid` isn't a
  // rack (or the catalog hasn't loaded).
  function rackModelEntry(cid, customCatalog) {
    if (!cid || !NS.data || !NS.data.getEntry) return null;
    var e = NS.data.getEntry(cid, customCatalog);
    return (e && e.category === 'rack') ? e : null;
  }

  function createRack(opts) {
    opts = opts || {};
    // R5: the frame model (a `rack` catalog entry) seeds the U count, cost
    // and monthly lease, so editing the CSV reprices new racks. Explicit opts
    // win; DEFAULTS cover a catalog that hasn't loaded yet.
    var modelCid = opts.modelCid || DEFAULT_RACK_CID;
    var re = rackModelEntry(modelCid, opts.customCatalog);
    var u = opts.rackUnits || (re && re.u) || DEFAULTS.rackUnits;
    var slots = new Array(u);
    for (var i = 0; i < u; i++) slots[i] = null;
    var rackCost = (opts.cost != null) ? (opts.cost | 0) : (re ? (re.cost | 0) : DEFAULTS.rackCost);
    var rackRent = (opts.rentUsdMo != null) ? (opts.rentUsdMo | 0)
                 : (re && NS.data.rentOf ? NS.data.rentOf(re) : DEFAULTS.rackRentUsdMo);
    return {
      id: opts.id || nextId('r'),
      modelCid: modelCid,                  // R5: catalog id of the frame model
      label: opts.label || null,           // null = auto-label based on order
      description: opts.description || '', // free-text annotation (R3)
      color: opts.color || null,           // hex string or null (R4: null = default)
      gridCell: opts.gridCell ? [opts.gridCell[0]|0, opts.gridCell[1]|0] : [0, 0],
      orientation: opts.orientation || 'N',
      rackUnits: u,
      maxWatts: (opts.maxWatts != null) ? opts.maxWatts : DEFAULTS.maxWatts,
      capFromPdus: !!opts.capFromPdus,     // R7: cap at the PDUs' rating instead of maxWatts
      // N13: its own traffic settings { load, inRack, between } (fractions),
      // or null to follow the room's.
      traffic: opts.traffic ? cleanTraffic(opts.traffic) : null,
      // E12-style acquisition for the rack frame: cost = purchase (capex),
      // rentUsdMo = monthly lease (opex), rent = leased when true (default buy).
      cost: rackCost,
      rentUsdMo: rackRent,
      rent: !!opts.rent,
      // N4: per-rack connection-port offsets (tile units from gridCell).
      // null = use the orientation-derived default position.
      portIn: opts.portIn || null,
      portOut: opts.portOut || null,
      slots: slots,
      rails: [null, null]                  // R6: left and right side rails (0U gear)
    };
  }

  function labelFor(room, rack) {
    if (rack.label) return rack.label;
    // index in room.racks + 1 → "R1", "R2", …
    var idx = room.racks.indexOf(rack);
    return 'R' + (idx >= 0 ? (idx + 1) : (room.racks.length + 1));
  }

  // ── rack-level operations ─────────────────────────────────────────────

  // R2/CFG3: a rack stands on its own model's width by depth (data.sizeOf),
  // from its front row at gridCell back toward its hot side, and keeps
  // REAR_CLEAR_IN behind it clear for its exhaust, so its footprint (what
  // collides) is the body plus that strip. The 2D and 3D views draw only the
  // body.
  function hotDir(orientation) {
    switch (orientation) {
      case 'N': return [ 0, -1];
      case 'S': return [ 0,  1];
      case 'E': return [ 1,  0];
      case 'W': return [-1,  0];
      default:  return [ 0, -1];
    }
  }
  // CFG2: a rack's width runs east for a north or south facing rack and
  // south for an east or west one.
  function widthDir(orientation) {
    return (orientation === 'E' || orientation === 'W') ? [0, 1] : [1, 0];
  }
  // A rack's size in inches, { w, d }, from its frame model.
  function rackSize(rack, room) {
    return NS.data && NS.data.rackSizeOf ? NS.data.rackSizeOf(rack.modelCid || DEFAULT_RACK_CID, room && room.customCatalog)
                                         : { w: G.RACK_W_IN, d: G.RACK_D_IN };
  }
  function modelSize(modelCid, room) {
    return rackSize({ modelCid: modelCid || DEFAULT_RACK_CID }, room);
  }
  // A rack's footprint (body and rear clearance) and its body alone.
  function rackRect(rack, room) {
    var s = rackSize(rack, room);
    return orientRect(rack.gridCell, rack.orientation, s.w, s.d + G.REAR_CLEAR_IN);
  }
  function rackBodyRect(rack, room) {
    var s = rackSize(rack, room);
    return orientRect(rack.gridCell, rack.orientation, s.w, s.d);
  }
  // E22/CFG3: an in-row cooler (a cool source of kind 'inrow') stands in a
  // rack row like a rack: its own width (`widthIn`) by its depth (`depthIn`),
  // from its front row at gridCell back toward its hot side, with the same
  // rear clearance.
  function isInrow(c) { return !!c && c.kind === 'inrow'; }
  function inrowSize(c) {
    return { w: (c && c.widthIn > 0) ? c.widthIn | 0 : G.INROW_W_IN,
             d: (c && c.depthIn > 0) ? c.depthIn | 0 : G.INROW_D_IN };
  }
  function inrowRectAt(gridCell, orientation, size) {
    return orientRect(gridCell, orientation, size.w, size.d + G.REAR_CLEAR_IN);
  }
  function inrowBodyRect(c) {
    var s = inrowSize(c);
    return orientRect(c.gridCell, c.orientation, s.w, s.d);
  }
  // The rectangle a cool source covers: an in-row cooler's footprint, or the
  // COOL_IN square of a floor tile or ceiling diffuser.
  function coolRect(c) {
    return isInrow(c) ? inrowRectAt(c.gridCell, c.orientation, inrowSize(c)) : blockRect(c.gridCell, G.COOL_IN);
  }
  // N9: an ISP box is UPLINK_IN square, a remote site SITE_IN.
  function uplinkSize(u) { return (u && u.kind === 'site') ? (G.SITE_IN || 8) : G.UPLINK_IN; }
  function uplinkRect(u) { return blockRect(u.gridCell, uplinkSize(u)); }
  // The in-row cooler standing on (x, y), or null.
  function inrowAt(room, x, y, exceptId) {
    var cs = room.coolSources || [];
    for (var i = 0; i < cs.length; i++) {
      var c = cs[i];
      if (!isInrow(c) || (exceptId && c.id === exceptId)) continue;
      if (rectHas(coolRect(c), x, y)) return c;
    }
    return null;
  }
  // Everything that stands on the floor (racks and in-row coolers), as
  // { id, rect }. `except` is an id, or an object whose keys are ids, to skip.
  function standers(room, except) {
    function skip(id) { return except && (typeof except === 'object' ? !!except[id] : id === except); }
    var out = [], i;
    for (i = 0; i < room.racks.length; i++) {
      if (!skip(room.racks[i].id)) out.push({ id: room.racks[i].id, rect: rackRect(room.racks[i], room) });
    }
    var cs = room.coolSources || [];
    for (i = 0; i < cs.length; i++) {
      if (isInrow(cs[i]) && !skip(cs[i].id)) out.push({ id: cs[i].id, rect: coolRect(cs[i]) });
    }
    return out;
  }
  // An interior wall between two tiles that are both inside `rc`.
  function wallThrough(room, rc) {
    var ws = room.walls;
    if (!ws || !ws.length) return false;
    for (var i = 0; i < ws.length; i++) {
      var w = ws[i];
      if (w.o === 'h') { if (w.x >= rc[0] && w.x < rc[2] && w.y > rc[1] && w.y < rc[3]) return true; }
      else if (w.y >= rc[1] && w.y < rc[3] && w.x > rc[0] && w.x < rc[2]) return true;
    }
    return false;
  }

  // A rack or an in-row cooler (E22) stands on (x, y). `exceptRackId` skips
  // the rack or cooler with that id (the one being moved).
  function cellOccupied(room, x, y, exceptRackId) {
    var st = standers(room, exceptRackId);
    for (var i = 0; i < st.length; i++) if (rectHas(st[i].rect, x, y)) return true;
    return false;
  }
  // Whether a footprint `rc` stands clear: on floor inside the room, off
  // every other rack and in-row cooler (`except` skips ids), and not across
  // an interior wall.
  function rectFits(room, rc, except) {
    // UX2: `blocked` says the footprint is inside the room but on blocked
    // floor, so the UI can say which (the reason stays 'out-of-bounds').
    if (!rectPlaceable(room, rc)) return { ok: false, reason: 'out-of-bounds', blocked: rectInRoom(room, rc) };
    var st = standers(room, except);
    for (var i = 0; i < st.length; i++) if (rectsOverlap(st[i].rect, rc)) return { ok: false, reason: 'occupied' };
    if (wallThrough(room, rc)) return { ok: false, reason: 'wall' };
    return { ok: true };
  }

  // Inside the room's rectangle. Geometry only: a blocked tile is still in
  // bounds. Placement checks use placeable() instead.
  function inBounds(room, x, y) {
    return x >= 0 && y >= 0 && x < room.widthTiles && y < room.heightTiles;
  }
  function rectInRoom(room, rc) {
    return rc[0] >= 0 && rc[1] >= 0 && rc[2] <= room.widthTiles && rc[3] <= room.heightTiles && rc[2] > rc[0] && rc[3] > rc[1];
  }

  // ── blocked floor (F26, CFG3) ─────────────────────────────────────────
  //
  // Hotrack rooms are rectangles. `room.blocked` marks rectangles inside it
  // that are not floor (the missing corner of an L-shaped room, or the space
  // beside a merged room), as [x, y, w, h]. Nothing can be placed, moved or
  // pasted onto one; the engine treats it as wall in the heat field and
  // leaves it out of the floor area. A placement that lands on one fails
  // with the same 'out-of-bounds' reason as a tile past the walls. The list
  // is kept in one canonical form (maskToRects) so equal rooms encode to the
  // same share code.

  function blockedRects(room) {
    var b = room.blocked || [], out = [];
    for (var i = 0; i < b.length; i++) out.push(rectOf(b[i][0] | 0, b[i][1] | 0, b[i][2] | 0, b[i][3] | 0));
    return out;
  }
  function isBlocked(room, x, y) {
    var b = room.blocked;
    if (!b || !b.length) return false;
    for (var i = 0; i < b.length; i++) {
      if (x >= b[i][0] && y >= b[i][1] && x < b[i][0] + b[i][2] && y < b[i][1] + b[i][3]) return true;
    }
    return false;
  }
  function rectOnBlocked(room, rc) {
    var b = room.blocked;
    if (!b || !b.length) return false;
    for (var i = 0; i < b.length; i++) {
      if (rectsOverlap(rc, rectOf(b[i][0], b[i][1], b[i][2], b[i][3]))) return true;
    }
    return false;
  }
  // In bounds AND real floor: the test every placement uses.
  function placeable(room, x, y) {
    return inBounds(room, x, y) && !isBlocked(room, x, y);
  }
  function rectPlaceable(room, rc) {
    return rectInRoom(room, rc) && !rectOnBlocked(room, rc);
  }

  // A W x H mask of the blocked tiles, or null when there are none.
  function maskOf(list, W, H) {
    if (!list || !list.length) return null;
    var m = new Uint8Array(W * H), any = false;
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      var x0 = Math.max(0, r[0] | 0), y0 = Math.max(0, r[1] | 0);
      var x1 = Math.min(W, (r[0] | 0) + (r.length > 2 ? r[2] | 0 : 1)), y1 = Math.min(H, (r[1] | 0) + (r.length > 2 ? r[3] | 0 : 1));
      for (var y = y0; y < y1; y++) for (var x = x0; x < x1; x++) { m[y * W + x] = 1; any = true; }
    }
    return any ? m : null;
  }
  // The canonical rectangles of a mask: each row's runs, a run joining the
  // rectangle above it when that one has the same columns and ends on the
  // row before. Sorted by row, then column.
  function maskToRects(m, W, H) {
    if (!m) return [];
    var open = {}, out = [];
    for (var y = 0; y <= H; y++) {
      var runs = {};
      if (y < H) {
        for (var x = 0; x < W; x++) {
          if (!m[y * W + x]) continue;
          var x0 = x;
          while (x < W && m[y * W + x]) x++;
          runs[x0 + ',' + x] = [x0, x];
        }
      }
      for (var key in open) {
        if (!runs[key]) { out.push(open[key]); delete open[key]; }
        else { open[key][3]++; delete runs[key]; }
      }
      for (var nk in runs) open[nk] = [runs[nk][0], y, runs[nk][1] - runs[nk][0], 1];
    }
    out.sort(function (a, b) { return (a[1] - b[1]) || (a[0] - b[0]); });
    return out;
  }
  // Any list of rectangles (or old [x, y] tiles), clipped to the room and
  // put in canonical form.
  function normBlocked(list, W, H) {
    return maskToRects(maskOf(list, W, H), W, H);
  }
  function blockedMaskOf(room) {
    return maskOf(room.blocked, room.widthTiles, room.heightTiles);
  }

  // Blocked area inside the room, in tiles (square inches).
  function blockedCount(room) {
    var m = blockedMaskOf(room), n = 0;
    if (m) for (var i = 0; i < m.length; i++) n += m[i];
    return n;
  }

  // What sits in a rectangle that blocking it would bury: a rack's
  // footprint, a cool source on either layer, or an ISP uplink.
  function rectInUse(room, rc) {
    var st = standers(room), i;
    for (i = 0; i < st.length; i++) if (rectsOverlap(st[i].rect, rc)) return true;
    var cs = room.coolSources || [];
    for (i = 0; i < cs.length; i++) if (rectsOverlap(coolRect(cs[i]), rc)) return true;
    var up = room.uplinks || [];
    for (i = 0; i < up.length; i++) if (rectsOverlap(uplinkRect(up[i]), rc)) return true;
    return false;
  }
  function tileInUse(room, x, y) { return rectInUse(room, rectOf(x, y, 1, 1)); }

  // Block (on = true) or unblock a rectangle [x0, y0] to [x1, y1) (clipped to
  // the room). Blocking refuses, changing nothing, when something stands in
  // it ('occupied') or a door opens onto it ('door').
  function setBlockedRect(room, x0, y0, x1, y1, on) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var W = room.widthTiles, H = room.heightTiles;
    var rc = [Math.max(0, Math.min(x0, x1) | 0), Math.max(0, Math.min(y0, y1) | 0),
              Math.min(W, Math.max(x0, x1) | 0), Math.min(H, Math.max(y0, y1) | 0)];
    if (rc[2] <= rc[0] || rc[3] <= rc[1]) return { ok: false, reason: 'out-of-bounds' };
    if (on) {
      if (rectInUse(room, rc)) return { ok: false, reason: 'occupied' };
      var dr = doorRects(room);
      for (var d = 0; d < dr.length; d++) if (rectsOverlap(dr[d], rc)) return { ok: false, reason: 'door' };   // W3: any door
    }
    var m = blockedMaskOf(room) || new Uint8Array(W * H), changed = false, v = on ? 1 : 0;
    for (var y = rc[1]; y < rc[3]; y++) {
      for (var x = rc[0]; x < rc[2]; x++) {
        if (m[y * W + x] !== v) { m[y * W + x] = v; changed = true; }
      }
    }
    if (!changed) return { ok: true, changed: false };
    room.blocked = maskToRects(m, W, H);
    return { ok: true, changed: true };
  }
  // CFG3: unblock the whole connected blocked area holding (x, y).
  function unblockAreaAt(room, x, y) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var W = room.widthTiles, H = room.heightTiles, m = blockedMaskOf(room);
    x = x | 0; y = y | 0;
    if (!m || !inBounds(room, x, y) || !m[y * W + x]) return { ok: true, changed: false };
    var stack = [y * W + x];
    m[y * W + x] = 0;
    while (stack.length) {
      var i = stack.pop(), cx = i % W;
      if (cx > 0 && m[i - 1]) { m[i - 1] = 0; stack.push(i - 1); }
      if (cx < W - 1 && m[i + 1]) { m[i + 1] = 0; stack.push(i + 1); }
      if (i >= W && m[i - W]) { m[i - W] = 0; stack.push(i - W); }
      if (i + W < W * H && m[i + W]) { m[i + W] = 0; stack.push(i + W); }
    }
    room.blocked = maskToRects(m, W, H);
    return { ok: true, changed: true };
  }
  // One tile, the F26 call.
  function setBlocked(room, x, y, on) {
    x = x | 0; y = y | 0;
    if (!inBounds(room, x, y)) return { ok: false, reason: 'out-of-bounds' };
    return setBlockedRect(room, x, y, x + 1, y + 1, on);
  }

  function clearBlocked(room) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var had = !!(room.blocked && room.blocked.length);
    room.blocked = [];
    return { ok: true, changed: had };
  }
  // ── walls and doors (W1, W2, W3) ──────────────────────────────────────
  //
  // Interior walls run along the edges between tiles, so a room can be cut
  // into smaller rooms or given a shape that isn't a rectangle. A wall is
  // { o, x, y, type, door }:
  //   o 'h'  the edge between tile (x, y-1) and tile (x, y), 1 <= y <= H-1
  //   o 'v'  the edge between tile (x-1, y) and tile (x, y), 1 <= x <= W-1
  // `type` is a wall type id (data.WALL_TYPE_IDS); `door` true puts a door
  // in that edge. `room.wallTypes` is null (all drywall) or {n, s, e, w} for
  // the four outer walls. `room.door` stays the first outer door (null =
  // south, centered) and `room.extraDoors` holds the rest, so codes made
  // before W3 load unchanged.

  var DEFAULT_WALL_TYPE = 'drywall';
  function wallTypeIds() {
    return (NS.data && NS.data.WALL_TYPE_IDS) || ['drywall', 'block', 'glass', 'cage'];
  }
  function normWallType(t) {
    return wallTypeIds().indexOf(t) >= 0 ? t : DEFAULT_WALL_TYPE;
  }
  function normWall(w) {
    var out = { o: w.o === 'v' ? 'v' : 'h', x: w.x | 0, y: w.y | 0, type: normWallType(w.type) };
    if (w.door) out.door = true;
    if (w.door && w.doorFlip) out.doorFlip = true;     // W4: hinge on the other jamb
    return out;
  }
  function normWallTypes(t) {
    var out = { n: normWallType(t.n), s: normWallType(t.s), e: normWallType(t.e), w: normWallType(t.w) };
    var plain = true;
    for (var k in out) if (out[k] !== DEFAULT_WALL_TYPE) plain = false;
    return plain ? null : out;
  }

  function edgeValid(room, o, x, y) {
    if (o === 'h') return x >= 0 && x < room.widthTiles && y >= 1 && y <= room.heightTiles - 1;
    if (o === 'v') return y >= 0 && y < room.heightTiles && x >= 1 && x <= room.widthTiles - 1;
    return false;
  }
  // The two tiles an edge separates.
  function edgeTiles(o, x, y) {
    return o === 'h' ? [[x, y - 1], [x, y]] : [[x - 1, y], [x, y]];
  }
  // The edge between two side-by-side tiles, or null when they don't touch.
  function edgeBetween(ax, ay, bx, by) {
    if (ay === by && Math.abs(ax - bx) === 1) return { o: 'v', x: Math.max(ax, bx), y: ay };
    if (ax === bx && Math.abs(ay - by) === 1) return { o: 'h', x: ax, y: Math.max(ay, by) };
    return null;
  }
  function findWall(room, o, x, y) {
    var ws = room.walls;
    if (!ws) return null;
    for (var i = 0; i < ws.length; i++) {
      if (ws[i].o === o && ws[i].x === x && ws[i].y === y) return ws[i];
    }
    return null;
  }
  // The interior wall between two side-by-side tiles, or null.
  function wallBetween(room, ax, ay, bx, by) {
    var e = edgeBetween(ax, ay, bx, by);
    return e ? findWall(room, e.o, e.x, e.y) : null;
  }
  // CFG3: the edges an interior door at (o, x, y) covers: DOOR_IN of them
  // from its own edge along the wall (east for 'h', south for 'v'); the
  // door sits on the first.
  function doorEdgesAt(room, o, x, y) {
    var out = [];
    for (var i = 0; i < G.DOOR_IN; i++) out.push({ o: o, x: x + (o === 'h' ? i : 0), y: y + (o === 'v' ? i : 0) });
    return out;
  }
  function wallDoorEdges(room, w) { return doorEdgesAt(room, w.o, w.x, w.y); }
  // The wall holding the door that covers edge (o, x, y), or null.
  function wallDoorOwner(room, o, x, y) {
    var ws = room.walls || [];
    for (var i = 0; i < ws.length; i++) {
      var w = ws[i];
      if (!w.door || w.o !== o) continue;
      if (o === 'h' ? (w.y === y && x >= w.x && x < w.x + G.DOOR_IN)
                    : (w.x === x && y >= w.y && y < w.y + G.DOOR_IN)) return w;
    }
    return null;
  }
  // Rows first, then columns, so equal rooms encode to the same share code.
  function sortWalls(room) {
    room.walls.sort(function (a, b) {
      return (a.o === b.o ? 0 : (a.o < b.o ? -1 : 1)) || (a.y - b.y) || (a.x - b.x);
    });
  }
  // A rack, or an in-row cooler (E22), with tiles on both sides of the edge.
  function rackAcrossEdge(room, o, x, y) {
    var t = edgeTiles(o, x, y), st = standers(room);
    for (var i = 0; i < st.length; i++) {
      if (rectHas(st[i].rect, t[0][0], t[0][1]) && rectHas(st[i].rect, t[1][0], t[1][1])) {
        return findRack(room, st[i].id) || findCoolSource(room, st[i].id);
      }
    }
    return null;
  }

  // Build (on = true) or take down one interior wall. Building over an
  // existing wall changes its type. Refuses an edge a rack straddles
  // ('occupied') and one past the room's edge ('out-of-bounds').
  function setWall(room, o, x, y, on, type) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    x = x | 0; y = y | 0;
    if (!edgeValid(room, o, x, y)) return { ok: false, reason: 'out-of-bounds' };
    if (!room.walls) room.walls = [];
    var w = findWall(room, o, x, y);
    if (on) {
      var t = normWallType(type);
      if (w) {
        if (w.type === t) return { ok: true, changed: false };
        w.type = t;
        return { ok: true, changed: true };
      }
      if (rackAcrossEdge(room, o, x, y)) return { ok: false, reason: 'occupied' };
      room.walls.push({ o: o, x: x, y: y, type: t });
      sortWalls(room);
      return { ok: true, changed: true };
    }
    if (!w) return { ok: true, changed: false };
    // CFG2: taking down an edge a 1 ft grid door covers takes the door out.
    var owner = wallDoorOwner(room, o, x, y);
    if (owner && owner !== w) { delete owner.door; delete owner.doorFlip; }
    room.walls = room.walls.filter(function (v) { return v !== w; });
    return { ok: true, changed: true };
  }

  // CFG3: build (on = true) or take down a straight run of `len` edges from
  // (o, x, y): east along an 'h' line, south along a 'v' one. All or
  // nothing: a refused edge ('occupied', 'out-of-bounds') changes nothing.
  // Taking down an edge a door covers takes the door out.
  function setWallRun(room, o, x, y, len, on, type) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    x = x | 0; y = y | 0; len = Math.max(1, len | 0);
    if (!room.walls) room.walls = [];
    var idx = {}, i, w, key, t = normWallType(type), es = [];
    for (i = 0; i < room.walls.length; i++) idx[room.walls[i].o + room.walls[i].x + ',' + room.walls[i].y] = room.walls[i];
    for (i = 0; i < len; i++) es.push({ o: o, x: x + (o === 'h' ? i : 0), y: y + (o === 'v' ? i : 0) });
    for (i = 0; i < es.length; i++) {
      if (!edgeValid(room, es[i].o, es[i].x, es[i].y)) return { ok: false, reason: 'out-of-bounds' };
      if (on && !idx[es[i].o + es[i].x + ',' + es[i].y] && rackAcrossEdge(room, es[i].o, es[i].x, es[i].y)) {
        return { ok: false, reason: 'occupied' };
      }
    }
    var changed = false, drop = [];
    for (i = 0; i < es.length; i++) {
      key = es[i].o + es[i].x + ',' + es[i].y;
      w = idx[key];
      if (on) {
        if (w) { if (w.type !== t) { w.type = t; changed = true; } continue; }
        w = { o: es[i].o, x: es[i].x, y: es[i].y, type: t };
        room.walls.push(w); idx[key] = w; changed = true;
      } else if (w) {
        var owner = wallDoorOwner(room, w.o, w.x, w.y);
        if (owner) { delete owner.door; delete owner.doorFlip; }
        drop.push(w); changed = true;
      }
    }
    if (drop.length) room.walls = room.walls.filter(function (v) { return drop.indexOf(v) < 0; });
    if (changed) sortWalls(room);
    return { ok: true, changed: changed };
  }

  function clearWalls(room) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var had = !!(room.walls && room.walls.length);
    room.walls = [];
    return { ok: true, changed: had };
  }

  // Interior wall length in feet, for the parts list and the docs.
  function interiorWallFeet(room) {
    return (room.walls ? room.walls.length : 0) / 12;
  }

  // CFG3: the interior walls as straight runs for drawing: { o, x, y, len,
  // type } with no door edge inside a run.
  function wallRuns(room) {
    var doors = (room.walls || []).filter(function (w) { return w.door; });
    function inDoor(w) {
      for (var i = 0; i < doors.length; i++) {
        var d = doors[i];
        if (d.o === w.o && (w.o === 'h' ? (d.y === w.y && w.x >= d.x && w.x < d.x + G.DOOR_IN)
                                        : (d.x === w.x && w.y >= d.y && w.y < d.y + G.DOOR_IN))) return true;
      }
      return false;
    }
    var ws = (room.walls || []).filter(function (w) { return edgeValid(room, w.o, w.x, w.y) && !inDoor(w); });
    var hs = ws.filter(function (w) { return w.o === 'h'; }).sort(function (a, b) { return (a.y - b.y) || (a.x - b.x); });
    var vs = ws.filter(function (w) { return w.o === 'v'; }).sort(function (a, b) { return (a.x - b.x) || (a.y - b.y); });
    var out = [];
    function emit(list, o) {
      var cur = null;
      list.forEach(function (w) {
        var t = w.type || DEFAULT_WALL_TYPE, along = o === 'h' ? w.x : w.y, across = o === 'h' ? w.y : w.x;
        if (cur && cur.type === t && cur.across === across && cur.start + cur.len === along) { cur.len++; return; }
        if (cur) out.push(cur);
        cur = { o: o, x: w.x, y: w.y, len: 1, type: t, across: across, start: along };
      });
      if (cur) out.push(cur);
    }
    emit(hs, 'h'); emit(vs, 'v');
    return out.map(function (r) { return { o: r.o, x: r.x, y: r.y, len: r.len, type: r.type }; });
  }

  // W2: the type of one outer wall ('n', 's', 'e' or 'w').
  function perimeterType(room, side) {
    return (room.wallTypes && room.wallTypes[side]) || DEFAULT_WALL_TYPE;
  }
  function setPerimeterType(room, side, type) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    if (['n', 's', 'e', 'w'].indexOf(side) < 0) return { ok: false };
    var cur = room.wallTypes || { n: DEFAULT_WALL_TYPE, s: DEFAULT_WALL_TYPE,
                                  e: DEFAULT_WALL_TYPE, w: DEFAULT_WALL_TYPE };
    var next = { n: cur.n, s: cur.s, e: cur.e, w: cur.w };
    next[side] = normWallType(type);
    var before = perimeterType(room, side);
    room.wallTypes = normWallTypes(next);
    // W5: a part that now matches the wall's own type is no longer a part.
    if (room.perimSegs && room.perimSegs.length) {
      room.perimSegs = normPerimSegs(room.perimSegs, room.widthTiles, room.heightTiles, room.wallTypes);
    }
    return { ok: true, changed: before !== next[side] };
  }

  // W5: part of an outer wall can be another type (a run of glass beside a
  // door, say). `room.perimSegs` holds those parts, [{ side, a, len, type }],
  // `a` and `len` in tiles along the side: from the west end of the north
  // and south walls, from the north end of the east and west walls. The
  // canonical form is sorted n, s, e, w then by `a`, merged where two of a
  // type touch, clipped to the wall, and keeps only parts whose type differs
  // from the wall's own (`wallTypes`), so a room without parts reads exactly
  // as before.
  var SIDES = ['n', 's', 'e', 'w'];
  function perimeterLength(room, side) {
    return (side === 'n' || side === 's') ? (room.widthTiles | 0) : (room.heightTiles | 0);
  }
  function normPerimSegs(segs, W, H, wallTypes) {
    var out = [];
    SIDES.forEach(function (side) {
      var L = (side === 'n' || side === 's') ? (W | 0) : (H | 0);
      var base = (wallTypes && wallTypes[side] && normWallType(wallTypes[side])) || DEFAULT_WALL_TYPE;
      var at = new Array(L), j;
      for (j = 0; j < L; j++) at[j] = base;
      (segs || []).forEach(function (sg) {
        if (!sg || sg.side !== side) return;
        var a = Math.max(0, sg.a | 0), b = Math.min(L, (sg.a | 0) + Math.max(0, sg.len | 0)), t = normWallType(sg.type);
        for (j = a; j < b; j++) at[j] = t;
      });
      var cur = null;
      for (j = 0; j <= L; j++) {
        var t2 = j < L ? at[j] : null;
        if (cur && t2 === cur.type) { cur.len++; continue; }
        if (cur && cur.type !== base) out.push(cur);
        cur = t2 ? { side: side, a: j, len: 1, type: t2 } : null;
      }
    });
    return out;
  }
  // The type at tile `along` of an outer wall.
  function perimeterTypeAt(room, side, along) {
    var ss = room.perimSegs || [];
    for (var i = 0; i < ss.length; i++) {
      if (ss[i].side === side && along >= ss[i].a && along < ss[i].a + ss[i].len) return ss[i].type;
    }
    return perimeterType(room, side);
  }
  // An outer wall as runs of one type each, end to end: [{ a, len, type }].
  function perimeterRuns(room, side) {
    var L = perimeterLength(room, side), base = perimeterType(room, side), out = [], at = 0;
    (room.perimSegs || []).filter(function (sg) { return sg.side === side; })
      .sort(function (p, q) { return p.a - q.a; })
      .forEach(function (sg) {
        var a = Math.max(at, sg.a), b = Math.min(L, sg.a + sg.len);
        if (b <= a) return;
        if (a > at) out.push({ a: at, len: a - at, type: base });
        out.push({ a: a, len: b - a, type: sg.type });
        at = b;
      });
    if (at < L) out.push({ a: at, len: L - at, type: base });
    return out;
  }
  // Give tiles [a, a + len) of an outer wall `type`; the wall's own type
  // takes a part back out.
  function setPerimeterRun(room, side, a, len, type) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    if (SIDES.indexOf(side) < 0) return { ok: false, reason: 'out-of-bounds' };
    var L = perimeterLength(room, side);
    a = a | 0; len = len | 0;
    var b = Math.min(L, a + len);
    a = Math.max(0, a);
    if (b <= a) return { ok: false, reason: 'out-of-bounds' };
    var before = JSON.stringify(room.perimSegs || []);
    room.perimSegs = normPerimSegs((room.perimSegs || []).concat([{ side: side, a: a, len: b - a, type: normWallType(type) }]),
                                   room.widthTiles, room.heightTiles, room.wallTypes);
    return { ok: true, changed: JSON.stringify(room.perimSegs) !== before };
  }

  // W3: a door in an interior wall. Turning one on builds a wall of `type`
  // (drywall when omitted) if the edge has none. Both tiles have to be floor.
  // CFG3: the door covers DOOR_IN edges along the wall from (o, x, y); each
  // needs to be valid, floor on each side and free of another door, and the
  // wall is built along them where missing.
  function setWallDoor(room, o, x, y, on, type) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    x = x | 0; y = y | 0;
    if (!edgeValid(room, o, x, y)) return { ok: false, reason: 'out-of-bounds' };
    if (on) {
      var cur = wallDoorOwner(room, o, x, y);
      if (cur && cur.x === x && cur.y === y) return { ok: true, changed: false };
      var es = doorEdgesAt(room, o, x, y), e, t;
      for (e = 0; e < es.length; e++) {
        if (!edgeValid(room, es[e].o, es[e].x, es[e].y)) return { ok: false, reason: 'out-of-bounds' };
        t = edgeTiles(es[e].o, es[e].x, es[e].y);
        if (isBlocked(room, t[0][0], t[0][1]) || isBlocked(room, t[1][0], t[1][1])) {
          return { ok: false, reason: 'blocked' };
        }
        if (wallDoorOwner(room, es[e].o, es[e].x, es[e].y)) return { ok: false, reason: 'duplicate' };
      }
      // Build the wall where it's missing, keeping any existing edge's type.
      var missing = es.filter(function (ed) { return !findWall(room, ed.o, ed.x, ed.y); });
      for (e = 0; e < missing.length; e++) {
        if (rackAcrossEdge(room, missing[e].o, missing[e].x, missing[e].y)) return { ok: false, reason: 'occupied' };
      }
      if (!room.walls) room.walls = [];
      missing.forEach(function (ed) { room.walls.push({ o: ed.o, x: ed.x, y: ed.y, type: normWallType(type) }); });
      if (missing.length) sortWalls(room);
      findWall(room, o, x, y).door = true;
      return { ok: true, changed: true };
    }
    var w = wallDoorOwner(room, o, x, y);
    if (!w) return { ok: true, changed: false };
    delete w.door;
    delete w.doorFlip;
    return { ok: true, changed: true };
  }

  // W4: move an interior door's hinge to the other jamb. An 'h' door is
  // hinged on its west jamb until flipped (then east), a 'v' door on its
  // north jamb (then south); either way it swings into the tile below or
  // east of the edge.
  function flipWallDoor(room, o, x, y) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var w = wallDoorOwner(room, o, x | 0, y | 0);     // CFG2: any edge the door covers
    if (!w) return { ok: false, reason: 'no-door' };
    if (w.doorFlip) delete w.doorFlip;
    else w.doorFlip = true;
    return { ok: true, flip: !!w.doorFlip };
  }

  // W3: every outer door, the first (room.door) at index 0.
  function perimeterDoors(room) {
    var first = effectiveDoor(room);
    var out = [doorRecord(first.wall, clampDoorPos(room, first.wall, first.pos), first.flip)];
    var ex = room.extraDoors || [];
    for (var i = 0; i < ex.length; i++) {
      out.push(doorRecord(ex[i].wall, clampDoorPos(room, ex[i].wall, ex[i].pos), ex[i].flip));
    }
    return out;
  }
  // Index of the outer door at wall/pos, skipping index `except`, or -1.
  // CFG3: a door is DOOR_IN wide, so this finds any door that would overlap
  // one placed at `pos`.
  function perimeterDoorAt(room, wall, pos, except) {
    var ds = perimeterDoors(room);
    for (var i = 0; i < ds.length; i++) {
      if (i !== except && ds[i].wall === wall && Math.abs(ds[i].pos - pos) < G.DOOR_IN) return i;
    }
    return -1;
  }
  function addPerimeterDoor(room, wall, pos) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    if (['n', 's', 'e', 'w'].indexOf(wall) < 0) return { ok: false };
    var p = clampDoorPos(room, wall, pos);
    if (doorOnBlocked(room, wall, p)) return { ok: false, reason: 'blocked' };
    if (perimeterDoorAt(room, wall, p, -1) >= 0) return { ok: false, reason: 'duplicate' };
    if (!room.extraDoors) room.extraDoors = [];
    room.extraDoors.push({ wall: wall, pos: p });
    return { ok: true, index: room.extraDoors.length };
  }
  // Move outer door `idx` (0 = the first door). Same rules as setDoor.
  function movePerimeterDoor(room, idx, wall, pos) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    idx = idx | 0;
    if (idx === 0) return setDoor(room, wall, pos);
    var ex = room.extraDoors || [];
    if (idx < 1 || idx > ex.length) return { ok: false };
    if (['n', 's', 'e', 'w'].indexOf(wall) < 0) return { ok: false };
    var p = clampDoorPos(room, wall, pos);
    if (doorOnBlocked(room, wall, p)) return { ok: false, reason: 'blocked' };
    if (perimeterDoorAt(room, wall, p, idx) >= 0) return { ok: false, reason: 'duplicate' };
    ex[idx - 1] = doorRecord(wall, p, ex[idx - 1].flip);
    return { ok: true };
  }
  // W4: move outer door `idx`'s hinge to the other jamb.
  function flipPerimeterDoor(room, idx) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    idx = idx | 0;
    if (idx === 0) {
      var d = effectiveDoor(room);
      return setDoor(room, d.wall, d.pos, !d.flip);
    }
    var ex = room.extraDoors || [];
    if (idx < 1 || idx > ex.length) return { ok: false };
    var cur = ex[idx - 1];
    ex[idx - 1] = doorRecord(cur.wall, cur.pos, !cur.flip);
    return { ok: true };
  }
  // Remove outer door `idx`. The room keeps at least one: removing the first
  // promotes the next one, and the last door can't go ('last-door').
  function removePerimeterDoor(room, idx) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    idx = idx | 0;
    var ex = room.extraDoors || [];
    if (idx < 0 || idx > ex.length) return { ok: false };
    if (!ex.length) return { ok: false, reason: 'last-door' };
    if (idx === 0) {
      var next = ex.shift();
      var def = defaultDoor(room);
      room.door = (next.wall === def.wall && next.pos === def.pos && !next.flip) ? null
                : doorRecord(next.wall, next.pos, next.flip);
    } else {
      ex.splice(idx - 1, 1);
    }
    room.extraDoors = ex;
    return { ok: true };
  }

  // CFG3: every rectangle of tiles a door opens onto: the inside row of each
  // outer door and the tiles on both sides of each interior door. None of
  // them can be blocked.
  function doorRects(room) {
    var out = [];
    var ds = perimeterDoors(room);
    for (var i = 0; i < ds.length; i++) out.push(doorRectAt(room, ds[i].wall, ds[i].pos));
    var ws = room.walls || [];
    for (var k = 0; k < ws.length; k++) {
      if (!ws[k].door) continue;
      var w = ws[k];
      out.push(w.o === 'h' ? [w.x, w.y - 1, w.x + G.DOOR_IN, w.y + 1] : [w.x - 1, w.y, w.x + 1, w.y + G.DOOR_IN]);
    }
    return out;
  }
  function isDoorTile(room, x, y) {
    var rs = doorRects(room);
    for (var i = 0; i < rs.length; i++) if (rectHas(rs[i], x, y)) return true;
    return false;
  }

  // Whether a rack of model `modelCid` (or, with `exceptRackId`, that rack's
  // own model) fits at gridCell facing `orientation`.
  function footprintFits(room, gridCell, orientation, exceptRackId, modelCid) {
    var self = exceptRackId ? findRack(room, exceptRackId) : null;
    var s = self ? rackSize(self, room) : modelSize(modelCid, room);
    return rectFits(room, orientRect(gridCell, orientation, s.w, s.d + G.REAR_CLEAR_IN), exceptRackId);
  }

  // `modelCid` (R5) picks the frame model; omitted = the standard 48U rack.
  function addRack(room, gridCell, orientation, modelCid) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    if (modelCid && !rackModelEntry(modelCid, room.customCatalog)) return { ok: false, reason: 'not-a-rack' };
    var x = gridCell[0] | 0, y = gridCell[1] | 0;
    var fit = footprintFits(room, [x, y], orientation || 'N', null, modelCid);
    if (!fit.ok) return { ok: false, reason: fit.reason, blocked: !!fit.blocked };
    var r = createRack({ gridCell: [x, y], orientation: orientation || 'N',
                         modelCid: modelCid || null, customCatalog: room.customCatalog });
    room.racks.push(r);
    return { ok: true, rack: r };
  }

  // R5: swap a rack's frame model. The U count, purchase price and monthly
  // lease follow the new model's catalog entry; label, color, power cap and
  // devices stay. Refuses (`devices-above`, with `count`) when the new frame
  // is shorter than a device it holds, rather than dropping gear silently.
  function setRackModel(room, rackId, modelCid) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var r = findRack(room, rackId);
    if (!r) return { ok: false };
    var e = rackModelEntry(modelCid, room.customCatalog);
    if (!e) return { ok: false, reason: 'not-a-rack' };
    var u = (e.u | 0) || DEFAULTS.rackUnits;
    var lost = 0;
    for (var i = 0; i < r.slots.length; i++) {
      var sl = r.slots[i];
      if (!sl || !sl.cid) continue;
      var de = NS.data.getEntry(sl.cid, room.customCatalog);
      if (sl.u + ((de && de.u) || 1) > u) lost++;
    }
    if (lost) return { ok: false, reason: 'devices-above', count: lost, rackUnits: u };
    // CFG3: the new frame has its own size, which has to fit where the rack stands.
    var ns = modelSize(modelCid, room);
    var fit = rectFits(room, orientRect(r.gridCell, r.orientation, ns.w, ns.d + G.REAR_CLEAR_IN), rackId);
    if (!fit.ok) return { ok: false, reason: 'no-fit', why: fit.reason };
    r.modelCid = modelCid;
    editRack(room, rackId, { rackUnits: u, cost: e.cost | 0,
                             rentUsdMo: NS.data.rentOf ? NS.data.rentOf(e) : DEFAULTS.rackRentUsdMo });
    return { ok: true, rack: r };
  }

  function removeRack(room, rackId) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var idx = -1;
    for (var i = 0; i < room.racks.length; i++) {
      if (room.racks[i].id === rackId) { idx = i; break; }
    }
    if (idx < 0) return { ok: false };
    room.racks.splice(idx, 1);
    return { ok: true };
  }

  function moveRack(room, rackId, gridCell) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var r = findRack(room, rackId);
    if (!r) return { ok: false };
    var x = gridCell[0] | 0, y = gridCell[1] | 0;
    var fit = footprintFits(room, [x, y], r.orientation, rackId);
    if (!fit.ok) return { ok: false, reason: fit.reason, blocked: !!fit.blocked };
    r.gridCell = [x, y];
    return { ok: true };
  }

  // Validate (WITHOUT committing) moving a group of racks by the same tile
  // delta: every rack's new footprint must be in bounds + clear of all
  // NON-moving racks. Returns { ok, reason, moved, targets:[{r,cell}] }. The
  // moving racks keep their relative positions, so they never self-collide.
  // Used both for the drag-preview ghost (read-only) and the commit below.
  function checkMoveRacks(room, ids, dx, dy) {
    dx = dx | 0; dy = dy | 0;
    if (!ids || !ids.length) return { ok: false, reason: 'empty' };
    var moving = {};
    for (var a = 0; a < ids.length; a++) moving[ids[a]] = true;
    var targets = [];
    for (var i = 0; i < ids.length; i++) {
      var r = findRack(room, ids[i]);
      if (!r) return { ok: false, reason: 'missing' };
      var nx = (r.gridCell[0] | 0) + dx, ny = (r.gridCell[1] | 0) + dy;
      var s = rackSize(r, room);
      // Clear of every rack not moving with us and every in-row cooler (E22);
      // W1: not across an interior wall.
      var fit = rectFits(room, orientRect([nx, ny], r.orientation, s.w, s.d + G.REAR_CLEAR_IN), moving);
      if (!fit.ok) return { ok: false, reason: fit.reason, blocked: !!fit.blocked };
      targets.push({ r: r, cell: [nx, ny] });
    }
    return { ok: true, moved: !(dx === 0 && dy === 0), targets: targets };
  }

  // Move a GROUP of racks by the same tile delta (multi-select drag). Atomic:
  // the whole group is validated via checkMoveRacks BEFORE any commit, so a
  // partial move never leaves the group split.
  function moveRacks(room, ids, dx, dy) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var v = checkMoveRacks(room, ids, dx, dy);
    if (!v.ok) return v;
    if (!v.moved) return { ok: true, moved: false };
    for (var p = 0; p < v.targets.length; p++) v.targets[p].r.gridCell = v.targets[p].cell;
    return { ok: true, moved: true };
  }

  function rotateRack(room, rackId) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var r = findRack(room, rackId);
    if (!r) return { ok: false };
    var seq = ['N', 'E', 'S', 'W'];
    var i = seq.indexOf(r.orientation);
    // Try rotations in order; skip orientations whose footprint would
    // collide or fall outside the room. If none fit, leave unchanged.
    for (var step = 1; step < seq.length; step++) {
      var cand = seq[(i + step) % seq.length];
      var fit = footprintFits(room, r.gridCell, cand, rackId);
      if (fit.ok) {
        r.orientation = cand;
        // Custom port positions are orientation-relative; reset them so
        // the defaults recompute for the new front/back.
        r.portIn = null; r.portOut = null;
        return { ok: true, orientation: r.orientation };
      }
    }
    return { ok: false, reason: 'no-fit' };
  }

  // N4: move a rack's IN/OUT connection port. Offset is [fx, fy] in tiles
  // (inches, CFG3) from gridCell, snapped to a whole inch and clamped to a
  // region just around the rack so a port can't wander off. null clears
  // (back to default).
  function setRackPort(room, rackId, which, offset) {
    var r = findRack(room, rackId);
    if (!r) return { ok: false };
    var key = (which === 'in') ? 'portIn' : 'portOut';
    if (offset == null) { r[key] = null; return { ok: true }; }
    var s = rackSize(r, room), lim = Math.max(s.w, s.d + G.REAR_CLEAR_IN);
    var snap = function (v) { return Math.max(-lim + 1, Math.min(lim - 1, Math.round(v))); };
    r[key] = [snap(offset[0]), snap(offset[1])];
    return { ok: true };
  }

  function findRack(room, rackId) {
    for (var i = 0; i < room.racks.length; i++) {
      if (room.racks[i].id === rackId) return room.racks[i];
    }
    return null;
  }

  // N13: a rack's traffic settings, each 0 to 1, in rack plus between racks
  // at most 1 (the internet share is what they leave).
  function cleanTraffic(t) {
    var c = function (v) { v = +v || 0; return v < 0 ? 0 : (v > 1 ? 1 : v); };
    var inr = c(t.inRack);
    return { load: c(t.load), inRack: inr, between: Math.min(c(t.between), 1 - inr) };
  }

  function editRack(room, rackId, patch) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var r = findRack(room, rackId);
    if (!r) return { ok: false };
    if (patch.label != null) r.label = patch.label;
    if (patch.description != null) r.description = String(patch.description);
    if (patch.color !== undefined) r.color = patch.color || null;
    if (patch.maxWatts != null) r.maxWatts = patch.maxWatts | 0;
    if (patch.capFromPdus != null) r.capFromPdus = !!patch.capFromPdus;   // R7
    if (patch.traffic !== undefined) r.traffic = patch.traffic ? cleanTraffic(patch.traffic) : null;   // N13
    if (patch.cost != null) r.cost = Math.max(0, patch.cost | 0);              // E12: rack purchase price
    if (patch.rentUsdMo != null) r.rentUsdMo = Math.max(0, patch.rentUsdMo | 0); // E12: rack monthly lease
    if (patch.rackUnits != null) {
      var u = patch.rackUnits | 0;
      if (u > 0 && u !== r.rackUnits) {
        // shrink: drop slot records that fall outside; grow: pad with null.
        var slots = new Array(u);
        for (var k = 0; k < u; k++) slots[k] = (k < r.slots.length) ? r.slots[k] : null;
        // also need to drop any device whose footprint extends past u
        for (var j = 0; j < slots.length; j++) {
          if (slots[j] && slots[j].cid) {
            var e = NS.data.getEntry(slots[j].cid, room.customCatalog);
            if (e && (slots[j].u + (e.u || 1) > u)) slots[j] = null;
          }
        }
        r.slots = slots;
        r.rackUnits = u;
      }
    }
    return { ok: true };
  }

  // ── slot operations ───────────────────────────────────────────────────

  function slotsFree(rack, uStart, uHeight, exceptInstanceId) {
    if (uStart < 0) return false;
    if (uStart + uHeight > rack.slots.length) return false;
    for (var i = 0; i < rack.slots.length; i++) {
      var sl = rack.slots[i];
      if (!sl || !sl.cid) continue;
      if (exceptInstanceId && sl.deviceId === exceptInstanceId) continue;
      // sl occupies [sl.u .. sl.u + entry.u - 1]
      var e = NS.data.getEntry(sl.cid, NS._currentCustomCatalog || []);
      var span = e ? (e.u || 1) : 1;
      var slEnd = sl.u + span - 1;
      var newEnd = uStart + uHeight - 1;
      if (sl.u <= newEnd && slEnd >= uStart) return false;
    }
    return true;
  }

  // R6: a rack has two side rails (index 0 left, 1 right, seen from the
  // front), each holding one 0U PDU or 0U vertical cable manager without
  // taking a U. A rail is addressed where a U would be, as RAIL_L (-1) or
  // RAIL_R (-2), and its record carries that as `u`, like a slot's. Its
  // device still draws power, costs, leases, locks and (a PDU) takes a UPS
  // feed exactly as in a U slot. A 0U device may still sit in a U slot.
  var RAIL_L = -1, RAIL_R = -2;
  function isRailU(u) { return u === RAIL_L || u === RAIL_R; }
  function railable(entry) {
    return !!entry && (entry.u | 0) === 0 && (entry.category === 'pdu' || entry.category === 'cablemgmt');
  }
  // The record at U `u` (a slot) or on rail RAIL_L / RAIL_R, or null.
  function slotAt(rack, u) {
    if (!rack) return null;
    if (isRailU(u)) return (rack.rails && rack.rails[-u - 1]) || null;
    return (rack.slots && rack.slots[u]) || null;
  }
  function setSlotAt(rack, u, rec) {
    if (isRailU(u)) {
      if (!rack.rails) rack.rails = [null, null];
      rack.rails[-u - 1] = rec;
    } else {
      rack.slots[u] = rec;
    }
  }
  // Whether `entry` can go on rail u: a 0U PDU or cable manager, and the
  // rail empty or holding `exceptId` (the device being moved).
  function railFree(rack, u, entry, exceptId) {
    if (!railable(entry)) return { ok: false, reason: 'not-0u' };
    var cur = slotAt(rack, u);
    if (cur && cur.cid && cur.deviceId !== exceptId) return { ok: false, reason: 'rail-taken' };
    return { ok: true };
  }

  // Place a fresh device. Caller must look up the catalog entry.
  // `opts.locked` (default false) marks the device as pinned in place;
  // moveDevice and removeDevice both refuse to act on a locked slot.
  //
  // Side effect: if the entry is NOT in the built-in catalog (i.e. it's
  // from the extended/vendor tier or a custom user entry) and isn't
  // already in `room.customCatalog`, we copy it there. That way the
  // device is reproducible in shared codes even when the recipient
  // hasn't loaded the extended catalog (e.g., file:// fallback, or a
  // future CSV revision that drops the id).
  function placeDevice(room, rackId, uStart, entry, opts) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var r = findRack(room, rackId);
    if (!r) return { ok: false, reason: 'no-rack' };
    if (!entry) return { ok: false, reason: 'no-entry' };
    NS._currentCustomCatalog = room.customCatalog;
    if (isRailU(uStart)) {                               // R6: a side rail
      var rf = railFree(r, uStart, entry);
      if (!rf.ok) return rf;
    } else if (!slotsFree(r, uStart, entry.u || 1)) {
      return { ok: false, reason: 'overlap' };
    }
    if (NS.data && NS.data.isBuiltin && !NS.data.isBuiltin(entry.id)) {
      var inCustom = false;
      for (var i = 0; i < room.customCatalog.length; i++) {
        if (room.customCatalog[i] && room.customCatalog[i].id === entry.id) {
          inCustom = true; break;
        }
      }
      if (!inCustom) room.customCatalog.push(entry);
    }
    var rec = { u: uStart, deviceId: nextId('d'), cid: entry.id };
    if (opts && opts.locked) rec.locked = true;
    setSlotAt(r, uStart, rec);
    return { ok: true, deviceId: rec.deviceId };
  }

  // Toggle (or set) the locked flag on a device record. Returns the new state.
  function setDeviceLocked(room, rackId, uStart, on) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var r = findRack(room, rackId);
    if (!r) return { ok: false };
    var sl = slotAt(r, uStart);
    if (!sl || !sl.cid) return { ok: false, reason: 'no-slot' };
    if (on == null) on = !sl.locked;
    if (on) sl.locked = true; else delete sl.locked;
    return { ok: true, locked: !!sl.locked };
  }

  // E12: set (or toggle) a placed device's acquisition mode. rent=true LEASES
  // it - its purchase price drops out of capex and its monthly rate joins opex;
  // rent=false (default, flag absent) BUYS it. Mirrors setDeviceLocked's
  // slot-flag pattern; rides the share code as `r:1` (default-elided).
  function setDeviceAcq(room, rackId, uStart, rent) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var r = findRack(room, rackId);
    if (!r) return { ok: false };
    var sl = slotAt(r, uStart);
    if (!sl || !sl.cid) return { ok: false, reason: 'no-slot' };
    if (rent == null) rent = !sl.rent;
    if (rent) sl.rent = true; else delete sl.rent;
    return { ok: true, rent: !!sl.rent };
  }

  // E18: point a PDU at a UPS (in any rack) it should draw backup power from.
  // `upsDeviceId` = the target UPS's deviceId, or null/'' to clear (local only).
  // Slot-flag pattern like setDeviceLocked; rides the share code as a positional
  // ref so it survives deviceId regeneration on rehydrate.
  function setPduFeed(room, rackId, uStart, upsDeviceId) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var r = findRack(room, rackId);
    if (!r) return { ok: false };
    var sl = slotAt(r, uStart);
    if (!sl || !sl.cid) return { ok: false, reason: 'no-slot' };
    if (upsDeviceId) sl.feedUps = upsDeviceId; else delete sl.feedUps;
    return { ok: true, feedUps: sl.feedUps || null };
  }

  // E12: same Buy/Lease toggle for the rack FRAME itself (rent=true leases the
  // rack: its purchase price leaves capex, its monthly rate joins opex).
  function setRackAcq(room, rackId, rent) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var r = findRack(room, rackId);
    if (!r) return { ok: false };
    if (rent == null) rent = !r.rent;
    r.rent = !!rent;
    return { ok: true, rent: r.rent };
  }

  // UI10: edit a placed device's per-instance specs. Refuses on locked
  // slots; refuses u-height changes whose new span doesn't fit at the
  // current uStart. Builtin entries (still resolving to BUILTIN_INDEX)
  // fork into customCatalog under a fresh `<base>-cN` id and the slot's
  // cid is rewritten to point at the fork. Entries already in
  // customCatalog mutate in place (which intentionally affects every
  // slot pointing at that id).
  var EDITABLE_FIELDS = [
    'name', 'category', 'u', 'cost', 'watts', 'btu',
    'bwUpBps', 'bwDownBps',
    'vmCapacity', 'gpuCount', 'storageTB',
    'plugStyle', 'runtimeMinAtLoad', 'vaCapacity', 'vendor', 'model', 'abilities',
    // E12: per-device lease rate + per-option unit prices (purchase + lease).
    'rentUsdMo', 'gpuUnitUsd', 'gpuUnitRentMo', 'storageTbUsd', 'storageTbRentMo'
  ];
  var REQUIRED_FIELDS = { name: true, category: true, u: true };

  function editDeviceProperties(room, rackId, uStart, patch) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var r = findRack(room, rackId);
    if (!r) return { ok: false, reason: 'no-rack' };
    var sl = slotAt(r, uStart);
    if (!sl || !sl.cid) return { ok: false, reason: 'no-slot' };
    if (sl.locked) return { ok: false, reason: 'locked' };
    var entry = NS.data.getEntry(sl.cid, room.customCatalog);
    if (!entry) return { ok: false, reason: 'no-entry' };
    if (isRailU(uStart) && patch) {
      // R6: a device on a side rail stays a 0U PDU or cable manager.
      if (patch.category != null && patch.category !== 'pdu' && patch.category !== 'cablemgmt') {
        return { ok: false, reason: 'rail' };
      }
      if (patch.u != null) {
        var p2 = {};
        for (var pk in patch) if (pk !== 'u') p2[pk] = patch[pk];
        patch = p2;
      }
    }

    var newU = (patch && patch.u != null) ? Math.max(1, patch.u | 0) : (entry.u || 1);
    if (newU !== (entry.u || 1)) {
      NS._currentCustomCatalog = room.customCatalog;
      if (!slotsFree(r, uStart, newU, sl.deviceId)) {
        // A taller device anchored near the top would run off the rack even
        // when slots BELOW it are free - so slide it down to consume that
        // free space before rejecting (e.g. a 1U at U48 grown to 4U lands at
        // U45-U48). Only a genuine overlap with another device fails.
        var altStart = Math.min(uStart, r.slots.length - newU);
        if (altStart >= 0 && altStart !== uStart && slotsFree(r, altStart, newU, sl.deviceId)) {
          r.slots[uStart] = null;
          sl.u = altStart;
          r.slots[altStart] = sl;
          uStart = altStart;
        } else {
          return { ok: false, reason: 'overlap' };
        }
      }
    }

    var inCustomIdx = -1;
    for (var i = 0; i < room.customCatalog.length; i++) {
      if (room.customCatalog[i] && room.customCatalog[i].id === entry.id) {
        inCustomIdx = i; break;
      }
    }

    if (inCustomIdx >= 0) {
      applyEntryPatch(room.customCatalog[inCustomIdx], patch);
      return { ok: true, mutated: true, id: room.customCatalog[inCustomIdx].id };
    }

    var newId = deriveForkId(room, entry.id);
    var clone = JSON.parse(JSON.stringify(entry));
    clone.id = newId;
    applyEntryPatch(clone, patch);
    room.customCatalog.push(clone);
    sl.cid = newId;
    return { ok: true, forked: true, id: newId };
  }

  function applyEntryPatch(target, patch) {
    if (!patch) return target;
    for (var i = 0; i < EDITABLE_FIELDS.length; i++) {
      var key = EDITABLE_FIELDS[i];
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      var v = patch[key];
      var empty = (v == null) || v === '' || (Array.isArray(v) && v.length === 0);
      if (empty) {
        if (!REQUIRED_FIELDS[key]) delete target[key];
      } else {
        target[key] = v;
      }
    }
    // A switch is a network device - it never carries VMs/GPUs/storage, no
    // matter what the edit form (or a category change) tried to set.
    if (target.category === 'switch') {
      delete target.vmCapacity; delete target.gpuCount; delete target.storageTB;
    }
    return target;
  }

  function deriveForkId(room, baseId) {
    for (var n = 1; n < 10000; n++) {
      var cand = baseId + '-c' + n;
      if (!NS.data.getEntry(cand, room.customCatalog)) return cand;
    }
    return baseId + '-c' + Date.now();
  }

  function findSlot(rack, deviceId) {
    for (var i = 0; i < rack.slots.length; i++) {
      var s = rack.slots[i];
      if (s && s.deviceId === deviceId) return s;
    }
    var rl = rack.rails || [];                            // R6
    for (var j = 0; j < rl.length; j++) if (rl[j] && rl[j].deviceId === deviceId) return rl[j];
    return null;
  }

  function moveDevice(room, fromRackId, fromU, toRackId, toU) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var fr = findRack(room, fromRackId);
    var tr = findRack(room, toRackId);
    if (!fr || !tr) return { ok: false, reason: 'no-rack' };
    var slot = slotAt(fr, fromU);
    if (!slot || !slot.cid) return { ok: false, reason: 'no-slot' };
    if (slot.locked) return { ok: false, reason: 'locked' };
    var entry = NS.data.getEntry(slot.cid, room.customCatalog);
    if (!entry) return { ok: false, reason: 'no-entry' };
    NS._currentCustomCatalog = room.customCatalog;
    if (fromRackId === toRackId && fromU === toU) return { ok: true, noop: true };
    if (isRailU(toU)) {                                   // R6: onto a side rail
      var rf = railFree(tr, toU, entry, slot.deviceId);
      if (!rf.ok) return rf;
    } else if (!slotsFree(tr, toU, entry.u || 1, slot.deviceId)) {
      return { ok: false, reason: 'overlap' };
    }
    setSlotAt(fr, fromU, null);
    var rec = { u: toU, deviceId: slot.deviceId, cid: slot.cid };
    if (slot.locked) rec.locked = true;        // preserve lock across moves
    if (slot.rent) rec.rent = true;            // preserve lease across moves
    if (slot.feedUps) rec.feedUps = slot.feedUps;   // E18: preserve PDU power feed
    setSlotAt(tr, toU, rec);
    return { ok: true };
  }

  function removeDevice(room, rackId, uStart) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var r = findRack(room, rackId);
    if (!r) return { ok: false };
    var sl = slotAt(r, uStart);
    if (sl && sl.locked) return { ok: false, reason: 'locked' };
    setSlotAt(r, uStart, null);
    return { ok: true };
  }

  // ── cool sources (E8) ─────────────────────────────────────────────────
  //
  // Cool sources are per-tile sinks in the heat-diffusion field. Two
  // kinds: `overhead` (ceiling diffuser, deposits on its own tile) and
  // `floor` (raised-floor tile, deposits across a 5-cell stencil for
  // higher coupling with neighbors per the under-floor plenum model).
  // BTU/hr removed = 1.08 × CFM × ΔT(°F), where ΔT = room return temp
  // (default 75 °F) − source supplyTempF. The engine treats them as
  // negative contributions to the heat field.

  // E16: cool sources carry a `role` - `supply` (cold-aisle diffusers, the
  // default) or `return` (hot-aisle grilles that pull the exhaust plume). The
  // `kind` (floor/overhead) axis is orthogonal. Return defaults sit near the
  // room return temp (75 °F) on purpose: a return adds little cold BTU on its
  // own; its value is removing the hot plume (see engine getCoolSourceCells).
  // E22: `inrow` is the in-row cooler, a supply that draws its own return
  // from the hot aisle behind it (it has no separate return kind).
  var COOL_DEFAULTS = {
    overhead: { cfm: 600, supplyTempF: 65, cost: 3000, watts: 300 },
    floor:    { cfm: 300, supplyTempF: 65, cost: 1500, watts: 150 },
    inrow:    { cfm: 2800, supplyTempF: 58, cost: 12000, watts: 600 }
  };
  var RETURN_DEFAULTS = {
    overhead: { cfm: 800, supplyTempF: 75, cost: 1400, watts: 150 },
    floor:    { cfm: 500, supplyTempF: 75, cost: 700,  watts: 90  }
  };

  function createCoolSource(opts) {
    opts = opts || {};
    var kind = (opts.kind === 'floor' || opts.kind === 'inrow') ? opts.kind : 'overhead';
    var role = (opts.role === 'return' && kind !== 'inrow') ? 'return' : 'supply';
    var d = (role === 'return' ? RETURN_DEFAULTS : COOL_DEFAULTS)[kind];
    var cs = {
      id:    opts.id || nextId('cs'),
      kind:  kind,
      role:  role,
      gridCell: opts.gridCell ? [opts.gridCell[0]|0, opts.gridCell[1]|0] : [0, 0],
      cfm:         (opts.cfm != null) ? (opts.cfm | 0) : d.cfm,
      supplyTempF: (opts.supplyTempF != null) ? (opts.supplyTempF | 0) : d.supplyTempF,
      cost:        (opts.cost  != null) ? (opts.cost  | 0) : d.cost,
      watts:       (opts.watts != null) ? (opts.watts | 0) : d.watts
    };
    // E22: an in-row cooler faces like a rack: its hot side (where it draws
    // the hot aisle in) is `orientation`, its front blows into the cold aisle.
    // CFG3: and it has its own width and depth in inches.
    if (kind === 'inrow') {
      cs.orientation = normOrientation(opts.orientation);
      cs.widthIn = (opts.widthIn > 0) ? opts.widthIn | 0 : G.INROW_W_IN;
      cs.depthIn = (opts.depthIn > 0) ? opts.depthIn | 0 : G.INROW_D_IN;
    }
    return cs;
  }
  function normOrientation(o) { return (o === 'E' || o === 'S' || o === 'W') ? o : 'N'; }

  function findCoolSource(room, csId) {
    if (!room.coolSources) return null;
    for (var i = 0; i < room.coolSources.length; i++) {
      if (room.coolSources[i].id === csId) return room.coolSources[i];
    }
    return null;
  }

  // Same-spot collision check. If a `kind` is passed, only return true
  // when a source of THAT kind already covers (x, y) (floor and overhead may
  // coexist on the same spot because they live on architecturally separate
  // layers). If a `role` is passed too, a supply and a return may also
  // coexist on the same spot/kind (a cold-aisle supply next to a hot-aisle
  // return in a tight room) - only a same-kind AND same-role duplicate is
  // rejected.
  function coolCellOccupied(room, x, y, kind, role, exceptId) {
    return coolRectTaken(room, rectOf(x, y, 1, 1), kind, role, exceptId);
  }
  // CFG3: the same test for a whole rectangle.
  function coolRectTaken(room, rc, kind, role, exceptId) {
    if (!room.coolSources) return false;
    for (var i = 0; i < room.coolSources.length; i++) {
      var c = room.coolSources[i];
      if (exceptId && c.id === exceptId) continue;
      if (!rectsOverlap(coolRect(c), rc)) continue;
      if (kind && c.kind !== kind) continue;
      if (role && (c.role || 'supply') !== role) continue;
      return true;
    }
    return false;
  }

  // Whether a COOL_IN (or `size`) square fits at gridCell: all of it floor,
  // and `taken(rc)` false.
  function blockFits(room, gridCell, taken, size) {
    var rc = blockRect(gridCell, size || G.COOL_IN);
    if (!rectPlaceable(room, rc)) return { ok: false, reason: 'out-of-bounds', blocked: rectInRoom(room, rc) };   // UX2
    if (taken(rc)) return { ok: false, reason: 'occupied' };
    return { ok: true };
  }

  // E22: whether an in-row cooler of `size` ({ w, d }) fits at gridCell
  // facing `orientation`: all floor, clear of racks and other in-row coolers
  // (exceptId skips the one being moved), and no interior wall through it.
  function inrowFits(room, gridCell, orientation, exceptId, size) {
    var self = exceptId ? findCoolSource(room, exceptId) : null;
    var s = size || (self ? inrowSize(self) : inrowSize(null));
    return rectFits(room, inrowRectAt(gridCell, orientation, s), exceptId);
  }

  function addCoolSource(room, kind, gridCell, opts) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var x = gridCell[0] | 0, y = gridCell[1] | 0;
    if (kind === 'inrow') {
      // E22: it stands on the floor in the row, so it needs the tiles a rack
      // would: clear of racks and other in-row coolers.
      var size = inrowSize({ widthIn: opts && opts.widthIn, depthIn: opts && opts.depthIn });
      var ofit = inrowFits(room, [x, y], normOrientation(opts && opts.orientation), null, size);
      if (!ofit.ok) return ofit;
      var ic = createCoolSource({ kind: 'inrow', gridCell: [x, y], orientation: opts && opts.orientation,
        cfm: opts && opts.cfm, supplyTempF: opts && opts.supplyTempF,
        cost: opts && opts.cost, watts: opts && opts.watts, widthIn: size.w, depthIn: size.d });
      if (!room.coolSources) room.coolSources = [];
      room.coolSources.push(ic);
      return { ok: true, source: ic };
    }
    // No rack-tile rejection: cool sources live on physically separate
    // layers (under-floor / ceiling) and may sit on the same tile as
    // a rack. Same-kind same-role overlap is still rejected to prevent
    // silent duplicate placements (anywhere in the square).
    var role = (opts && opts.role === 'return') ? 'return' : 'supply';
    var fit = blockFits(room, [x, y], function (rc) { return coolRectTaken(room, rc, kind, role); });
    if (!fit.ok) return fit;
    var cs = createCoolSource({
      kind: kind,
      role: role,
      gridCell: [x, y],
      cfm: opts && opts.cfm,
      supplyTempF: opts && opts.supplyTempF,
      cost: opts && opts.cost,
      watts: opts && opts.watts
    });
    if (!room.coolSources) room.coolSources = [];
    room.coolSources.push(cs);
    return { ok: true, source: cs };
  }

  function removeCoolSource(room, csId) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    if (!room.coolSources) return { ok: false };
    for (var i = 0; i < room.coolSources.length; i++) {
      if (room.coolSources[i].id === csId) {
        room.coolSources.splice(i, 1);
        return { ok: true };
      }
    }
    return { ok: false };
  }

  function moveCoolSource(room, csId, gridCell) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var c = findCoolSource(room, csId);
    if (!c) return { ok: false };
    var x = gridCell[0] | 0, y = gridCell[1] | 0;
    if (isInrow(c)) {                                     // E22: moves like a rack
      var ofit = inrowFits(room, [x, y], c.orientation, csId);
      if (!ofit.ok) return ofit;
      c.gridCell = [x, y];
      return { ok: true };
    }
    // Sources may sit on rack tiles (separate layer); reject only a
    // same-kind same-role collision on the destination.
    var fit = blockFits(room, [x, y], function (rc) {
      return coolRectTaken(room, rc, c.kind, c.role || 'supply', csId);
    });
    if (!fit.ok) return fit;
    c.gridCell = [x, y];
    return { ok: true };
  }
  function editCoolSource(room, csId, patch) {
    var c = findCoolSource(room, csId);
    if (!c) return { ok: false };
    if (patch.cfm != null)         c.cfm = Math.max(0, patch.cfm | 0);
    if (patch.supplyTempF != null) c.supplyTempF = patch.supplyTempF | 0;
    if (patch.cost != null)        c.cost = Math.max(0, patch.cost | 0);
    if (patch.watts != null)       c.watts = Math.max(0, patch.watts | 0);
    // E22: an in-row cooler stays one (it has no overhead or floor form).
    if ((patch.kind === 'overhead' || patch.kind === 'floor') && !isInrow(c)) c.kind = patch.kind;
    return { ok: true };
  }

  // E22: turn an in-row cooler a quarter turn, skipping facings whose
  // footprint would collide or leave the floor (rotateRack's rule).
  function rotateCoolSource(room, csId) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var c = findCoolSource(room, csId);
    if (!c || !isInrow(c)) return { ok: false };
    var seq = ['N', 'E', 'S', 'W'], i = seq.indexOf(c.orientation);
    for (var step = 1; step < seq.length; step++) {
      var cand = seq[(i + step) % seq.length];
      if (inrowFits(room, c.gridCell, cand, csId).ok) { c.orientation = cand; return { ok: true, orientation: cand }; }
    }
    return { ok: false, reason: 'no-fit' };
  }

  // ── raceways (N10) ────────────────────────────────────────────────────
  //
  // Overhead cable pathways: ladder rack, wire basket tray and fiber
  // raceway, placed on the Overhead layer. Each record is one straight run
  // from its top-left corner `gridCell`, `len` inches long, running east
  // ('h') or south ('v'), `widthIn` wide, priced at `costFt` dollars a foot
  // (0 for tray that is already there). It hangs overhead, so it passes over
  // racks, walls and blocked floor: the only rule is that it stays inside
  // the room. Runs may cross and meet (a T or a cross is two runs). `cid`
  // is its catalog row, which gives its look in 2D and 3D.
  var RACEWAY_DEFAULTS = { widthIn: 12, costFt: 0, minLen: 6 };
  function racewayRect(r) {
    var x = r.gridCell[0], y = r.gridCell[1];
    var w = (r.widthIn > 0) ? r.widthIn : RACEWAY_DEFAULTS.widthIn;
    return r.o === 'v' ? [x, y, x + w, y + r.len] : [x, y, x + r.len, y + w];
  }
  function racewayFeet(r) { return (r && r.len > 0) ? r.len / 12 : 0; }
  function racewayCost(r) { return racewayFeet(r) * Math.max(0, +r.costFt || 0); }
  function createRaceway(opts) {
    opts = opts || {};
    return {
      id: opts.id || nextId('rw'),
      cid: opts.cid || null,
      gridCell: opts.gridCell ? [opts.gridCell[0] | 0, opts.gridCell[1] | 0] : [0, 0],
      o: opts.o === 'v' ? 'v' : 'h',
      len: Math.max(1, opts.len | 0),
      widthIn: (opts.widthIn > 0) ? opts.widthIn | 0 : RACEWAY_DEFAULTS.widthIn,
      costFt: Math.max(0, Math.round((+opts.costFt || 0) * 100) / 100)
    };
  }
  function findRaceway(room, id) {
    var rs = room.raceways || [];
    for (var i = 0; i < rs.length; i++) if (rs[i].id === id) return rs[i];
    return null;
  }
  // The same run already there: the same rectangle, so a second one would
  // only double the price.
  function racewayDuplicate(room, r, exceptId) {
    var rc = racewayRect(r), rs = room.raceways || [];
    for (var i = 0; i < rs.length; i++) {
      if (exceptId && rs[i].id === exceptId) continue;
      var q = racewayRect(rs[i]);
      if (q[0] === rc[0] && q[1] === rc[1] && q[2] === rc[2] && q[3] === rc[3]) return true;
    }
    return false;
  }
  function racewayFits(room, r, exceptId) {
    if (r.len < RACEWAY_DEFAULTS.minLen) return { ok: false, reason: 'short' };
    if (!rectInRoom(room, racewayRect(r))) return { ok: false, reason: 'out-of-bounds' };
    if (racewayDuplicate(room, r, exceptId)) return { ok: false, reason: 'occupied' };
    return { ok: true };
  }
  function addRaceway(room, opts) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var r = createRaceway(opts);
    var fit = racewayFits(room, r);
    if (!fit.ok) return fit;
    if (!room.raceways) room.raceways = [];
    room.raceways.push(r);
    return { ok: true, raceway: r };
  }
  function removeRaceway(room, id) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var rs = room.raceways || [];
    for (var i = 0; i < rs.length; i++) {
      if (rs[i].id === id) { rs.splice(i, 1); return { ok: true }; }
    }
    return { ok: false };
  }
  function moveRaceway(room, id, gridCell) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var r = findRaceway(room, id);
    if (!r) return { ok: false };
    var nx = createRaceway({ id: r.id, cid: r.cid, gridCell: gridCell, o: r.o, len: r.len, widthIn: r.widthIn, costFt: r.costFt });
    var fit = racewayFits(room, nx, id);
    if (!fit.ok) return fit;
    r.gridCell = nx.gridCell;
    return { ok: true };
  }
  // Length, direction (turned about its start corner) and price a foot.
  function editRaceway(room, id, patch) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var r = findRaceway(room, id);
    if (!r || !patch) return { ok: false };
    var nx = createRaceway({ id: r.id, cid: r.cid, gridCell: r.gridCell,
      o: patch.o != null ? patch.o : r.o, len: patch.len != null ? patch.len : r.len,
      widthIn: r.widthIn, costFt: patch.costFt != null ? patch.costFt : r.costFt });
    var fit = racewayFits(room, nx, id);
    if (!fit.ok) return fit;
    r.o = nx.o; r.len = nx.len; r.costFt = nx.costFt;
    return { ok: true };
  }

  // ── connections layer (N2) ────────────────────────────────────────────
  //
  // ISP "Uplink" objects (single upload port) + DIRECTED links. A link
  // runs from a rack's OUT port to another rack's IN port or to the ISP.
  // Each rack has at most one OUT (one upstream path); an IN / the ISP
  // accept many. The graph is therefore a forest of in-trees rooted at
  // the ISP. The engine flows each rack's between-rack and internet traffic
  // up the tree (N12), summing at every hop; a rack's OUT link is capped by that
  // rack's switch (uplink) capacity, the ISP by its own max Gbps.

  // costMo = recurring monthly ISP service fee (opex). Kept separate from
  // `cost` (one-time capex) so the engine can surface it without polluting
  // the capex budget (mirrors E9's electricity opex).
  var UPLINK_DEFAULTS = { maxBps: 1e11, cost: 0, watts: 0, costMo: 0 };   // 100 Gbps ISP

  // N9: a remote site is an uplink record with kind 'site': a place the
  // network reaches beyond this room (another room or building), drawn as a
  // SITE_IN box. It is not an ISP: it has one OUT link, like a rack, into a
  // rack's IN port, and sends `demandBps` up that link, which runs at
  // `maxBps` over copper or fiber. ISP records carry no kind.
  var SITE_DEFAULTS = { maxBps: 1e10, media: 'copper', demandBps: 0 };   // a 10 Gbps copper run
  function isSite(u) { return !!(u && u.kind === 'site'); }
  function siteName(v) { return String(v == null ? '' : v).replace(/[<>]/g, '').trim().slice(0, 40); }

  function createUplink(opts) {
    opts = opts || {};
    var site = opts.kind === 'site';
    var u = {
      id: opts.id || nextId('up'),
      gridCell: opts.gridCell ? [opts.gridCell[0] | 0, opts.gridCell[1] | 0] : [0, 0],
      maxBps:       (opts.maxBps != null)       ? +opts.maxBps       : (site ? SITE_DEFAULTS.maxBps : UPLINK_DEFAULTS.maxBps),
      cost:         (opts.cost  != null)        ? (opts.cost  | 0)   : UPLINK_DEFAULTS.cost,
      watts:        (opts.watts != null)        ? (opts.watts | 0)   : UPLINK_DEFAULTS.watts,
      costMo:       (opts.costMo != null)       ? (opts.costMo | 0)  : UPLINK_DEFAULTS.costMo
    };
    if (site) {
      u.kind = 'site';
      u.name = siteName(opts.name);
      u.media = (opts.media === 'fiber') ? 'fiber' : 'copper';
      u.demandBps = Math.max(0, +opts.demandBps || 0);
    }
    return u;
  }

  function findUplink(room, id) {
    if (!room.uplinks) return null;
    for (var i = 0; i < room.uplinks.length; i++) {
      if (room.uplinks[i].id === id) return room.uplinks[i];
    }
    return null;
  }

  // CFG3: an ISP uplink covers an UPLINK_IN square.
  function uplinkCellOccupied(room, x, y, exceptId) {
    return uplinkRectTaken(room, rectOf(x, y, 1, 1), exceptId);
  }
  function uplinkRectTaken(room, rc, exceptId) {
    if (!room.uplinks) return false;
    for (var i = 0; i < room.uplinks.length; i++) {
      if (exceptId && room.uplinks[i].id === exceptId) continue;
      if (rectsOverlap(uplinkRect(room.uplinks[i]), rc)) return true;
    }
    return false;
  }

  function addUplink(room, gridCell, opts) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var x = gridCell[0] | 0, y = gridCell[1] | 0;
    var fit = blockFits(room, [x, y], function (rc) { return uplinkRectTaken(room, rc); }, uplinkSize(opts));
    if (!fit.ok) return fit;
    opts = opts || {};
    var u = createUplink({ gridCell: [x, y], maxBps: opts.maxBps, cost: opts.cost, watts: opts.watts, costMo: opts.costMo,
                           kind: opts.kind, name: opts.name, media: opts.media, demandBps: opts.demandBps });
    if (!room.uplinks) room.uplinks = [];
    room.uplinks.push(u);
    return { ok: true, uplink: u };
  }

  function removeUplink(room, id) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    if (!room.uplinks) return { ok: false };
    var idx = -1;
    for (var i = 0; i < room.uplinks.length; i++) {
      if (room.uplinks[i].id === id) { idx = i; break; }
    }
    if (idx < 0) return { ok: false };
    room.uplinks.splice(idx, 1);
    pruneLinksTouching(room, id);
    return { ok: true };
  }

  function moveUplink(room, id, gridCell) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var u = findUplink(room, id);
    if (!u) return { ok: false };
    var x = gridCell[0] | 0, y = gridCell[1] | 0;
    var fit = blockFits(room, [x, y], function (rc) { return uplinkRectTaken(room, rc, id); }, uplinkSize(u));
    if (!fit.ok) return fit;
    u.gridCell = [x, y];
    return { ok: true };
  }

  function editUplink(room, id, patch) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var u = findUplink(room, id);
    if (!u) return { ok: false };
    if (patch.maxBps != null) u.maxBps = Math.max(0, +patch.maxBps);
    if (patch.cost != null)   u.cost = Math.max(0, patch.cost | 0);
    if (patch.watts != null)  u.watts = Math.max(0, patch.watts | 0);
    if (patch.costMo != null) u.costMo = Math.max(0, patch.costMo | 0);
    if (isSite(u)) {                       // N9
      if (patch.name != null)      u.name = siteName(patch.name);
      if (patch.media != null)     u.media = (patch.media === 'fiber') ? 'fiber' : 'copper';
      if (patch.demandBps != null) u.demandBps = Math.max(0, +patch.demandBps || 0);
    }
    return { ok: true };
  }

  // N9: whether `id` names a remote site.
  function isSiteId(room, id) { return isSite(findUplink(room, id)); }

  // A link endpoint id is valid if it names a rack or an uplink.
  function endpointExists(room, id) {
    return !!(findRack(room, id) || findUplink(room, id));
  }

  // The single outgoing link from a rack's OUT port (or null). Only racks
  // have an OUT; the ISP is a sink.
  function rackOutLink(room, rackId) {
    if (!room.links) return null;
    for (var i = 0; i < room.links.length; i++) {
      if (room.links[i].from === rackId) return room.links[i];
    }
    return null;
  }

  // True when following OUT links from `start` reaches `target` (used to
  // reject cycles before adding from → to).
  function reaches(room, start, target) {
    var cur = start, guard = 0;
    while (cur != null && guard++ < 9999) {
      if (cur === target) return true;
      var l = rackOutLink(room, cur);
      cur = l ? l.to : null;            // uplinks have no OUT → chain ends
    }
    return false;
  }

  function hasLink(room, from, to) {
    if (!room.links) return false;
    for (var i = 0; i < room.links.length; i++) {
      if (room.links[i].from === from && room.links[i].to === to) return true;
    }
    return false;
  }

  // Add a DIRECTED link: from a rack's (or N9 a remote site's) OUT port →
  // a rack's IN port or the ISP. Enforces: source is a rack or a site, one
  // OUT each, a site is never a target, no self-loop, no cycle (keeps the
  // graph a tree flowing toward the ISP).
  function addLink(room, from, to) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    if (from === to) return { ok: false, reason: 'self' };
    if (!findRack(room, from) && !isSiteId(room, from)) return { ok: false, reason: 'from-not-rack' };
    if (!endpointExists(room, to)) return { ok: false, reason: 'no-endpoint' };
    if (isSiteId(room, to)) return { ok: false, reason: 'to-site' };
    if (hasLink(room, from, to)) return { ok: false, reason: 'dup' };
    if (rackOutLink(room, from)) return { ok: false, reason: 'out-occupied' };
    if (reaches(room, to, from)) return { ok: false, reason: 'cycle' };
    if (!room.links) room.links = [];
    room.links.push({ from: from, to: to });
    return { ok: true };
  }

  // Remove a link between two endpoints regardless of direction (the conn
  // UI passes the selected endpoint + the other end without tracking which
  // is source).
  function removeLink(room, a, b) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    if (!room.links) return { ok: false };
    for (var i = 0; i < room.links.length; i++) {
      var l = room.links[i];
      if ((l.from === a && l.to === b) || (l.from === b && l.to === a)) {
        room.links.splice(i, 1);
        return { ok: true };
      }
    }
    return { ok: false };
  }

  function pruneLinksTouching(room, id) {
    if (!room.links) return;
    room.links = room.links.filter(function (l) { return l.from !== id && l.to !== id; });
  }

  // ── custom catalog ────────────────────────────────────────────────────

  function addCustomCatalog(room, entry) {
    if (!entry || !entry.id) return { ok: false };
    // Overwrite on id collision (per plan).
    for (var i = 0; i < room.customCatalog.length; i++) {
      if (room.customCatalog[i].id === entry.id) {
        room.customCatalog[i] = entry;
        return { ok: true, replaced: true };
      }
    }
    room.customCatalog.push(entry);
    return { ok: true };
  }

  function removeCustomCatalog(room, id) {
    for (var i = 0; i < room.customCatalog.length; i++) {
      if (room.customCatalog[i].id === id) {
        room.customCatalog.splice(i, 1);
        return { ok: true };
      }
    }
    return { ok: false };
  }

  // ── CFG3: rooms from before the 1 inch grid ────────────────────────────
  //
  // fromLegacy(room, tileFeet) turns a room laid out on the old 2 ft or 1 ft
  // grid (as encoding.rehydrate reads an old share code) into inches, in
  // place. Each old tile becomes t inches (24 or 12). A rack keeps its front
  // face and its side edge, so a standard rack (24 x 36 in, the size every
  // rack was drawn) lands exactly where it was drawn; a deeper model now
  // reaches further back. An in-row cooler keeps its front face and sits
  // centered on the 1 tile it covered, now 12 in wide. Cooling units and
  // ISP boxes keep their corner (they were 2 ft squares already); blocked
  // tiles become rectangles; each wall edge becomes t inch edges. A door is
  // now 36 in, centered on the 2 ft it covered, or moved along the wall the
  // least that fits. Returns { ok, notes: [...] } naming anything that
  // didn't fit as it was (a rack or cooler that now overlaps another).
  function fromLegacy(room, tileFeet) {
    var t = (tileFeet === 1) ? 12 : 24, notes = [];
    function frontIn(g, hv) { return hv < 0 ? (g + 1) * t - 1 : g * t; }
    function front(g, o) {
      var h = hotDir(o);
      return [h[0] !== 0 ? frontIn(g[0], h[0]) : g[0] * t, h[1] !== 0 ? frontIn(g[1], h[1]) : g[1] * t];
    }
    (room.racks || []).forEach(function (r) {
      var g0 = r.gridCell, g1 = front(g0, r.orientation);
      ['portIn', 'portOut'].forEach(function (key) {
        var o = r[key];
        if (o) r[key] = [Math.round((g0[0] + o[0]) * t) - g1[0], Math.round((g0[1] + o[1]) * t) - g1[1]];
      });
      r.gridCell = g1;
    });
    (room.coolSources || []).forEach(function (c) {
      if (isInrow(c)) {
        var g1 = front(c.gridCell, c.orientation), wd = widthDir(c.orientation), pad = (t - G.INROW_W_IN) / 2;
        c.gridCell = [g1[0] + wd[0] * pad, g1[1] + wd[1] * pad];
        if (!(c.widthIn > 0)) c.widthIn = G.INROW_W_IN;
        if (!(c.depthIn > 0)) c.depthIn = G.INROW_D_IN;
        return;
      }
      c.gridCell = [c.gridCell[0] * t, c.gridCell[1] * t];
    });
    (room.uplinks || []).forEach(function (u) { u.gridCell = [u.gridCell[0] * t, u.gridCell[1] * t]; });
    var W = room.widthTiles * t, H = room.heightTiles * t;
    room.blocked = normBlocked((room.blocked || []).map(function (b) { return [b[0] * t, b[1] * t, t, t]; }), W, H);
    var walls = [], doorsOld = [];
    (room.walls || []).forEach(function (w) {
      for (var i = 0; i < t; i++) {
        walls.push({ o: w.o, x: w.x * t + (w.o === 'h' ? i : 0), y: w.y * t + (w.o === 'v' ? i : 0), type: w.type });
      }
      if (w.door) doorsOld.push({ o: w.o, x: w.x * t, y: w.y * t, flip: !!w.doorFlip, type: w.type });
    });
    var first = room.door, extra = room.extraDoors || [];
    room.widthTiles = W; room.heightTiles = H;
    delete room.tileFeet;
    room.walls = walls;
    sortWalls(room);
    // Interior doors: 36 in, centered on the old 2 ft door if that fits.
    doorsOld.forEach(function (d) {
      var c = (d.o === 'h' ? d.x : d.y), span = (d.o === 'h' ? W : H);
      var tries = [c - 6, c, c - 12, c + 12 - G.DOOR_IN], placed = false;
      for (var i = 0; i < tries.length && !placed; i++) {
        var p = Math.max(0, Math.min(span - G.DOOR_IN, tries[i]));
        var x = d.o === 'h' ? p : d.x, y = d.o === 'h' ? d.y : p;
        if (setWallDoor(room, d.o, x, y, true, d.type).ok) {
          if (d.flip) findWall(room, d.o, x, y).doorFlip = true;
          placed = true;
        }
      }
      if (!placed) notes.push('interior door at ' + d.o + ' ' + d.x + ',' + d.y);
    });
    // Outer doors, the same way, each clear of the blocked floor and the
    // doors placed before it.
    function placeOuter(d, idx) {
      var c = d.pos * t, tries = [c - 6, c, c - 12, c + 12 - G.DOOR_IN];
      for (var i = 0; i < tries.length; i++) {
        var p = clampDoorPos(room, d.wall, tries[i]);
        if (doorOnBlocked(room, d.wall, p) || perimeterDoorAt(room, d.wall, p, idx) >= 0) continue;
        return doorRecord(d.wall, p, d.flip);
      }
      notes.push('door on wall ' + d.wall + ' at ' + d.pos);
      return doorRecord(d.wall, clampDoorPos(room, d.wall, c - 6), d.flip);
    }
    room.extraDoors = [];
    if (first) room.door = placeOuter(first, 0);
    var placedExtra = [];
    extra.forEach(function (d, i) {
      room.extraDoors = placedExtra;
      placedExtra.push(placeOuter(d, i + 1));
    });
    room.extraDoors = placedExtra;
    if (room.door) {
      var def = defaultDoor(room);
      if (room.door.wall === def.wall && room.door.pos === def.pos && !room.door.flip) room.door = null;
    }
    // Anything that now overlaps something else (a deeper rack model).
    var st = standers(room);
    for (var a = 0; a < st.length; a++) {
      if (!rectPlaceable(room, st[a].rect)) notes.push(st[a].id + ' off the floor');
      for (var b = a + 1; b < st.length; b++) {
        if (rectsOverlap(st[a].rect, st[b].rect)) notes.push(st[a].id + ' overlaps ' + st[b].id);
      }
    }
    return { ok: true, notes: notes };
  }

  // ── room-level edits ──────────────────────────────────────────────────

  function editRoom(room, patch) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    // CFG3: the room is at least 2 ft each way.
    if (patch.widthTiles  != null) room.widthTiles  = Math.max(24, patch.widthTiles | 0);
    if (patch.heightTiles != null) room.heightTiles = Math.max(24, patch.heightTiles | 0);
    if (patch.coolingBtu  != null) room.coolingBtu  = Math.max(0, patch.coolingBtu | 0);
    if (patch.powerWatts  != null) room.powerWatts  = Math.max(0, patch.powerWatts | 0);
    if (patch.desiredTempF != null) room.desiredTempF = patch.desiredTempF | 0;
    if (patch.netLoadPct != null) room.netLoadPct = Math.max(0, Math.min(1, +patch.netLoadPct || 0));
    if (patch.intraRackPct != null) room.intraRackPct = Math.max(0, Math.min(1, +patch.intraRackPct || 0));
    // N12: in rack and between racks never pass 100% together; the
    // internet share is what they leave.
    if (patch.betweenRackPct != null) room.betweenRackPct = Math.max(0, Math.min(1, +patch.betweenRackPct || 0));
    if (patch.intraRackPct != null || patch.betweenRackPct != null) {
      var inr = room.intraRackPct != null ? room.intraRackPct : DEFAULTS.intraRackPct;
      if ((room.betweenRackPct || 0) > 1 - inr) room.betweenRackPct = Math.max(0, 1 - inr);
    }
    // E4: standby generator. A capacity of 0 (or absent) clears it.
    if (patch.generator !== undefined) {
      var g = patch.generator;
      room.generator = (g && (+g.capKw || 0) > 0)
        ? { capKw: Math.max(0, +g.capKw || 0), transferSec: Math.max(0, +g.transferSec || 0) }
        : null;
    }
    // E17: room-level UPS. A capacity of 0 (or absent) clears it.
    if (patch.dcUps !== undefined) {
      var du = patch.dcUps;
      room.dcUps = (du && (+du.capKw || 0) > 0)
        ? { capKw: Math.max(0, +du.capKw || 0), runtimeMin: Math.max(0, +du.runtimeMin || 0),
            cost: Math.max(0, du.cost | 0), watts: Math.max(0, du.watts | 0) }
        : null;
    }

    // Drop any rack, cool source or uplink that a shrink left even partly
    // outside the room, so nothing hangs past a wall.
    room.racks = room.racks.filter(function (r) { return rectInRoom(room, rackRect(r, room)); });
    if (room.coolSources && room.coolSources.length) {
      room.coolSources = room.coolSources.filter(function (c) { return rectInRoom(room, coolRect(c)); });
    }
    // N10: and any raceway a shrink left past a wall.
    if (room.raceways && room.raceways.length) {
      room.raceways = room.raceways.filter(function (r) { return rectInRoom(room, racewayRect(r)); });
    }
    // Drop uplinks now out of bounds, plus any links touching dropped
    // uplinks or dropped racks.
    if (room.uplinks && room.uplinks.length) {
      var keptUp = [], droppedUp = [];
      room.uplinks.forEach(function (u) {
        if (rectInRoom(room, uplinkRect(u))) keptUp.push(u);
        else droppedUp.push(u.id);
      });
      room.uplinks = keptUp;
      droppedUp.forEach(function (id) { pruneLinksTouching(room, id); });
    }
    if (room.links && room.links.length) {
      room.links = room.links.filter(function (l) {
        return endpointExists(room, l.from) && endpointExists(room, l.to);
      });
    }
    // F26: forget blocked floor a shrink left outside the rectangle.
    if (room.blocked && room.blocked.length) room.blocked = normBlocked(room.blocked, room.widthTiles, room.heightTiles);
    // W1: forget interior walls a shrink left on or past the outer walls.
    if (room.walls && room.walls.length) {
      room.walls = room.walls.filter(function (w) { return edgeValid(room, w.o, w.x, w.y); });
    }
    // W5: and clip the outer walls' parts to the new lengths.
    if (room.perimSegs && room.perimSegs.length) {
      room.perimSegs = normPerimSegs(room.perimSegs, room.widthTiles, room.heightTiles, room.wallTypes);
    }
    // Re-clamp the door so a resize doesn't leave it past the wall end.
    if (room.door) {
      room.door.pos = clampDoorPos(room, room.door.wall, room.door.pos);
    }
    // W3: re-clamp the extra doors too, dropping any that land on another.
    if (room.extraDoors && room.extraDoors.length) {
      var kept = [];
      room.extraDoors.forEach(function (d) {
        d.pos = clampDoorPos(room, d.wall, d.pos);
        var hit = false, all = [effectiveDoor(room)].concat(kept);
        for (var i = 0; i < all.length; i++) {
          if (all[i].wall === d.wall && Math.abs(clampDoorPos(room, all[i].wall, all[i].pos) - d.pos) < G.DOOR_IN) hit = true;
        }
        if (!hit) kept.push(d);
      });
      room.extraDoors = kept;
    }
    return { ok: true };
  }
  NS.room = {
    DEFAULTS: DEFAULTS,
    createRoom: createRoom,
    defaultDoor: defaultDoor,
    effectiveDoor: effectiveDoor,
    clampDoorPos: clampDoorPos,
    setDoor: setDoor,
    createRack: createRack,
    DEFAULT_RACK_CID: DEFAULT_RACK_CID,
    rackModelEntry: rackModelEntry,
    setRackModel: setRackModel,
    labelFor: labelFor,
    addRack: addRack,
    removeRack: removeRack,
    moveRack: moveRack,
    moveRacks: moveRacks,
    checkMoveRacks: checkMoveRacks,
    rotateRack: rotateRack,
    setRackPort: setRackPort,
    editRack: editRack,
    findRack: findRack,
    placeDevice: placeDevice,
    moveDevice: moveDevice,
    removeDevice: removeDevice,
    setViewOnly: setViewOnly,
    isViewOnly: isViewOnly,
    setDeviceLocked: setDeviceLocked,
    setDeviceAcq: setDeviceAcq,
    setRackAcq: setRackAcq,
    setPduFeed: setPduFeed,
    editDeviceProperties: editDeviceProperties,
    findSlot: findSlot,
    slotAt: slotAt,                    // R6: a U slot's record, or a side rail's
    railFree: railFree,
    railable: railable,
    isRailU: isRailU,
    RAIL_L: RAIL_L,
    RAIL_R: RAIL_R,
    slotsFree: slotsFree,
    addCustomCatalog: addCustomCatalog,
    removeCustomCatalog: removeCustomCatalog,
    addCoolSource: addCoolSource,
    removeCoolSource: removeCoolSource,
    moveCoolSource: moveCoolSource,
    editCoolSource: editCoolSource,
    findCoolSource: findCoolSource,
    coolCellOccupied: coolCellOccupied,
    coolRectTaken: coolRectTaken,
    inrowFits: inrowFits,
    inrowAt: inrowAt,
    rotateCoolSource: rotateCoolSource,
    COOL_DEFAULTS: COOL_DEFAULTS,
    RETURN_DEFAULTS: RETURN_DEFAULTS,
    DC_UPS_DEFAULTS: DC_UPS_DEFAULTS,
    // N10: overhead raceways
    addRaceway: addRaceway,
    removeRaceway: removeRaceway,
    moveRaceway: moveRaceway,
    editRaceway: editRaceway,
    findRaceway: findRaceway,
    racewayRect: racewayRect,
    racewayFeet: racewayFeet,
    racewayCost: racewayCost,
    RACEWAY_DEFAULTS: RACEWAY_DEFAULTS,
    addUplink: addUplink,
    removeUplink: removeUplink,
    moveUplink: moveUplink,
    editUplink: editUplink,
    findUplink: findUplink,
    uplinkSize: uplinkSize,        // N9: UPLINK_IN, or SITE_IN for a remote site
    isSite: isSite, isSiteId: isSiteId,
    SITE_DEFAULTS: SITE_DEFAULTS,
    addLink: addLink,
    removeLink: removeLink,
    hasLink: hasLink,
    rackOutLink: rackOutLink,
    UPLINK_DEFAULTS: UPLINK_DEFAULTS,
    editRoom: editRoom,
    inBounds: inBounds,
    isBlocked: isBlocked,          // F26: blocked (non-floor) floor
    placeable: placeable,
    blockedCount: blockedCount,
    setBlocked: setBlocked,
    setBlockedRect: setBlockedRect, unblockAreaAt: unblockAreaAt,   // CFG3
    blockedRects: blockedRects,    // CFG3: blocked floor as [x0, y0, x1, y1] rects
    clearBlocked: clearBlocked,
    tileInUse: tileInUse,
    rectInUse: rectInUse,
    normBlocked: normBlocked,
    maskToRects: maskToRects,
    blockedMaskOf: blockedMaskOf,
    doorTile: doorTile,
    // W1/W2/W3: interior walls, wall types, doors
    DEFAULT_WALL_TYPE: DEFAULT_WALL_TYPE,
    edgeValid: edgeValid,
    edgeTiles: edgeTiles,
    edgeBetween: edgeBetween,
    findWall: findWall,
    wallBetween: wallBetween,
    setWall: setWall,
    setWallRun: setWallRun,        // CFG3
    wallRuns: wallRuns,
    clearWalls: clearWalls,
    interiorWallFeet: interiorWallFeet,
    perimeterType: perimeterType,
    setPerimeterType: setPerimeterType,
    perimeterLength: perimeterLength,           // W5
    normPerimSegs: normPerimSegs,
    perimeterTypeAt: perimeterTypeAt,
    perimeterRuns: perimeterRuns,
    setPerimeterRun: setPerimeterRun,
    setWallDoor: setWallDoor,
    flipWallDoor: flipWallDoor,
    perimeterDoors: perimeterDoors,
    perimeterDoorAt: perimeterDoorAt,
    addPerimeterDoor: addPerimeterDoor,
    movePerimeterDoor: movePerimeterDoor,
    removePerimeterDoor: removePerimeterDoor,
    flipPerimeterDoor: flipPerimeterDoor,
    doorRects: doorRects,
    doorRectAt: doorRectAt,
    isDoorTile: isDoorTile,
    footprintFits: footprintFits,
    cellOccupied: cellOccupied,
    // CFG3: the 1 inch grid, objects as rectangles [x0, y0, x1, y1)
    GEOM: G,
    rectOf: rectOf,
    rectsOverlap: rectsOverlap,
    rectHas: rectHas,
    orientRect: orientRect,
    blockRect: blockRect,
    rectInRoom: rectInRoom,
    rectPlaceable: rectPlaceable,
    rectFits: rectFits,
    standers: standers,
    hotDir: hotDir,
    widthDir: widthDir,
    rackSize: rackSize,
    modelSize: modelSize,
    rackRect: rackRect,
    rackBodyRect: rackBodyRect,
    inrowSize: inrowSize,
    inrowRectAt: inrowRectAt,
    inrowBodyRect: inrowBodyRect,
    coolRect: coolRect,
    uplinkRect: uplinkRect,
    doorEdgesAt: doorEdgesAt,
    wallDoorOwner: wallDoorOwner,
    uplinkCellOccupied: uplinkCellOccupied,
    uplinkRectTaken: uplinkRectTaken,
    fromLegacy: fromLegacy,
    nextId: nextId,
    resetIds: resetIds
  };
})(window.Hotrack = window.Hotrack || {});
