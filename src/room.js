/*
 * Hotrack room model + mutators. No DOM. No engine coupling.
 *
 * State shape:
 *   {
 *     v: 1,
 *     widthTiles, heightTiles, tileFeet,
 *     coolingBtu, powerWatts,
 *     racks: [ { id, modelCid, label, gridCell:[x,y], orientation, rackUnits, maxWatts,
 *                slots: [ {u, deviceId, cid} | null ] } ],   // R5: modelCid = frame model
 *     customCatalog: [...],
 *     scenario: null | { id, locked:{...} },
 *     blocked: [ [x, y], ... ]      // F26: non-floor tiles inside the rectangle
 *     walls: [ {o:'h'|'v', x, y, type, door?, doorFlip?} ],   // W1: interior walls on tile edges
 *     wallTypes: null | {n, s, e, w},              // W2: outer wall types (null = drywall)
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
    widthTiles: 9,
    heightTiles: 8,
    tileFeet: 2,
    coolingBtu: 6000,
    powerWatts: 3000,
    rackUnits: 48,
    maxWatts: 10000,
    desiredTempF: 65,         // target room temperature; drives baseline cooling cost
    intraRackPct: 0.5,        // N4: share of rack traffic that stays east-west (local)
    // The rack FRAME itself is priced equipment (catalog `rack-std-48u`).
    // These mirror that entry and are the encoding default-elision baseline +
    // the fallback when the catalog hasn't loaded.
    rackCost: 1200,
    rackRentUsdMo: 35
  };
  var DEFAULT_RACK_CID = 'rack-std-48u';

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
      tileFeet:    opts.tileFeet    || DEFAULTS.tileFeet,
      coolingBtu:  (opts.coolingBtu != null) ? opts.coolingBtu : DEFAULTS.coolingBtu,
      powerWatts:  (opts.powerWatts != null) ? opts.powerWatts : DEFAULTS.powerWatts,
      desiredTempF: (opts.desiredTempF != null) ? opts.desiredTempF : DEFAULTS.desiredTempF,
      intraRackPct: (opts.intraRackPct != null) ? opts.intraRackPct : DEFAULTS.intraRackPct,
      racks: [],
      customCatalog: [],
      scenario: null,
      door: opts.door || null,             // null = default (south wall, center)
      coolSources: [],                      // E8: per-tile cool-air sources
      uplinks: [],                          // N1: ISP uplink objects (single upload port)
      links: [],                            // N4: directed edges {from, to} (rack OUT → rack IN / ISP)
      generator: opts.generator || null,    // E4: standby generator {capKw, transferSec} | null
      dcUps: opts.dcUps || null,            // E17: room-level UPS {capKw, runtimeMin, cost, watts} | null
      // F26: tiles inside the rectangle that are NOT floor ([[x, y], ...]),
      // so an L-shaped or merged room can be modelled. See setBlocked.
      blocked: opts.blocked ? opts.blocked.map(function (t) { return [t[0] | 0, t[1] | 0]; }) : [],
      // W1/W2/W3: interior walls, outer wall types and the extra outer doors.
      walls: opts.walls ? opts.walls.map(normWall) : [],
      wallTypes: opts.wallTypes ? normWallTypes(opts.wallTypes) : null,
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
    return { wall: 's', pos: Math.max(0, Math.floor(room.widthTiles / 2)) };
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

  // Clamp a door position to a valid offset along its wall.
  function clampDoorPos(room, wall, pos) {
    var span = (wall === 'n' || wall === 's') ? room.widthTiles : room.heightTiles;
    if (span < 1) return 0;
    return Math.max(0, Math.min(span - 1, pos | 0));
  }

  // The floor tile a door on `wall` at `pos` opens onto.
  function doorTile(room, wall, pos) {
    switch (wall) {
      case 'n': return [pos, 0];
      case 's': return [pos, room.heightTiles - 1];
      case 'w': return [0, pos];
      default:  return [room.widthTiles - 1, pos];
    }
  }

  // `flip` (W4) sets the hinge; left undefined, the door keeps the one it has.
  function setDoor(room, wall, pos, flip) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    if (flip === undefined) flip = !!effectiveDoor(room).flip;
    if (['n', 's', 'e', 'w'].indexOf(wall) < 0) return { ok: false };
    var clamped = clampDoorPos(room, wall, pos);
    // F26: a door has to open onto floor, not onto a blocked tile.
    var dt = doorTile(room, wall, clamped);
    if (isBlocked(room, dt[0], dt[1])) return { ok: false, reason: 'blocked' };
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
      // E12-style acquisition for the rack frame: cost = purchase (capex),
      // rentUsdMo = monthly lease (opex), rent = leased when true (default buy).
      cost: rackCost,
      rentUsdMo: rackRent,
      rent: !!opts.rent,
      // N4: per-rack connection-port offsets (tile units from gridCell).
      // null = use the orientation-derived default position.
      portIn: opts.portIn || null,
      portOut: opts.portOut || null,
      slots: slots
    };
  }

  function labelFor(room, rack) {
    if (rack.label) return rack.label;
    // index in room.racks + 1 → "R1", "R2", …
    var idx = room.racks.indexOf(rack);
    return 'R' + (idx >= 0 ? (idx + 1) : (room.racks.length + 1));
  }

  // ── rack-level operations ─────────────────────────────────────────────

  // R2: a rack occupies 2 ft × 3 ft of floor (with tileFeet = 2, that's
  // a 1 × 1.5 tile rectangle). For collision and bounds purposes we
  // round the depth up to 2 integer tiles, anchored at gridCell and
  // extending one tile in the rack's hot-side direction. The extra
  // 0.5 tile is purely visual (renderRacks paints a 1.5-tile-deep
  // rectangle). Heat source still deposits at gridCell's hotNeighbor,
  // which lines up with the body's hot face under this rounding.
  function hotDir(orientation) {
    switch (orientation) {
      case 'N': return [ 0, -1];
      case 'S': return [ 0,  1];
      case 'E': return [ 1,  0];
      case 'W': return [-1,  0];
      default:  return [ 0, -1];
    }
  }
  function rackFootprintTiles(rack) {
    var x = rack.gridCell[0] | 0, y = rack.gridCell[1] | 0;
    var d = hotDir(rack.orientation);
    return [[x, y], [x + d[0], y + d[1]]];
  }

  function cellOccupied(room, x, y, exceptRackId) {
    for (var i = 0; i < room.racks.length; i++) {
      var r = room.racks[i];
      if (exceptRackId && r.id === exceptRackId) continue;
      var tiles = rackFootprintTiles(r);
      for (var k = 0; k < tiles.length; k++) {
        if (tiles[k][0] === x && tiles[k][1] === y) return true;
      }
    }
    return false;
  }

  // Inside the room's rectangle. Geometry only: a blocked tile is still in
  // bounds. Placement checks use placeable() instead.
  function inBounds(room, x, y) {
    return x >= 0 && y >= 0 && x < room.widthTiles && y < room.heightTiles;
  }

  // ── blocked tiles (F26) ───────────────────────────────────────────────
  //
  // Hotrack rooms are rectangles. `room.blocked` marks tiles inside the
  // rectangle that are not floor (the missing corner of an L-shaped room,
  // or the space beside a merged room). Nothing can be placed, moved or
  // pasted onto one; the engine treats it as wall in the heat field and
  // leaves it out of the floor area. A placement that lands on one fails
  // with the same 'out-of-bounds' reason as a tile past the walls.

  function isBlocked(room, x, y) {
    var b = room.blocked;
    if (!b || !b.length) return false;
    for (var i = 0; i < b.length; i++) {
      if (b[i][0] === x && b[i][1] === y) return true;
    }
    return false;
  }

  // In bounds AND real floor: the test every placement uses.
  function placeable(room, x, y) {
    return inBounds(room, x, y) && !isBlocked(room, x, y);
  }

  // Number of blocked tiles inside the rectangle.
  function blockedCount(room) {
    var b = room.blocked || [], n = 0;
    for (var i = 0; i < b.length; i++) if (inBounds(room, b[i][0], b[i][1])) n++;
    return n;
  }

  // What sits on a tile that blocking it would bury: a rack's footprint, a
  // cool source on either layer, or an ISP uplink.
  function tileInUse(room, x, y) {
    if (cellOccupied(room, x, y)) return true;
    if (coolCellOccupied(room, x, y)) return true;
    return uplinkCellOccupied(room, x, y);
  }

  // Block (on = true) or unblock one tile. Refuses a tile with something on
  // it ('occupied') and the tile a door opens onto ('door'). The list stays
  // sorted row by row so equal rooms encode to the same share code.
  function setBlocked(room, x, y, on) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    x = x | 0; y = y | 0;
    if (!inBounds(room, x, y)) return { ok: false, reason: 'out-of-bounds' };
    if (!room.blocked) room.blocked = [];
    var has = isBlocked(room, x, y);
    if (on) {
      if (has) return { ok: true, changed: false };
      if (tileInUse(room, x, y)) return { ok: false, reason: 'occupied' };
      if (isDoorTile(room, x, y)) return { ok: false, reason: 'door' };   // W3: any door
      room.blocked.push([x, y]);
      room.blocked.sort(function (a, b) { return (a[1] - b[1]) || (a[0] - b[0]); });
    } else {
      if (!has) return { ok: true, changed: false };
      room.blocked = room.blocked.filter(function (t) { return !(t[0] === x && t[1] === y); });
    }
    return { ok: true, changed: true };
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
  // Rows first, then columns, so equal rooms encode to the same share code.
  function sortWalls(room) {
    room.walls.sort(function (a, b) {
      return (a.o === b.o ? 0 : (a.o < b.o ? -1 : 1)) || (a.y - b.y) || (a.x - b.x);
    });
  }
  // A rack whose front and back tiles sit either side of the edge.
  function rackAcrossEdge(room, o, x, y) {
    var t = edgeTiles(o, x, y);
    for (var i = 0; i < room.racks.length; i++) {
      var f = rackFootprintTiles(room.racks[i]);
      var same = function (a, b) { return a[0] === b[0] && a[1] === b[1]; };
      if ((same(f[0], t[0]) && same(f[1], t[1])) || (same(f[0], t[1]) && same(f[1], t[0]))) {
        return room.racks[i];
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
    room.walls = room.walls.filter(function (v) { return v !== w; });
    return { ok: true, changed: true };
  }

  function clearWalls(room) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var had = !!(room.walls && room.walls.length);
    room.walls = [];
    return { ok: true, changed: had };
  }

  // Interior wall length in feet, for the parts list and the docs.
  function interiorWallFeet(room) {
    return (room.walls ? room.walls.length : 0) * (room.tileFeet || DEFAULTS.tileFeet);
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
    return { ok: true, changed: before !== next[side] };
  }

  // W3: a door in an interior wall. Turning one on builds a wall of `type`
  // (drywall when omitted) if the edge has none. Both tiles have to be floor.
  function setWallDoor(room, o, x, y, on, type) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    x = x | 0; y = y | 0;
    if (!edgeValid(room, o, x, y)) return { ok: false, reason: 'out-of-bounds' };
    var w = findWall(room, o, x, y);
    if (on) {
      var t = edgeTiles(o, x, y);
      if (isBlocked(room, t[0][0], t[0][1]) || isBlocked(room, t[1][0], t[1][1])) {
        return { ok: false, reason: 'blocked' };
      }
      if (!w) {
        var made = setWall(room, o, x, y, true, type);
        if (!made.ok) return made;
        w = findWall(room, o, x, y);
      }
      if (w.door) return { ok: true, changed: false };
      w.door = true;
      return { ok: true, changed: true };
    }
    if (!w || !w.door) return { ok: true, changed: false };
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
    var w = findWall(room, o, x | 0, y | 0);
    if (!w || !w.door) return { ok: false, reason: 'no-door' };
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
  function perimeterDoorAt(room, wall, pos, except) {
    var ds = perimeterDoors(room);
    for (var i = 0; i < ds.length; i++) {
      if (i !== except && ds[i].wall === wall && ds[i].pos === pos) return i;
    }
    return -1;
  }
  function addPerimeterDoor(room, wall, pos) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    if (['n', 's', 'e', 'w'].indexOf(wall) < 0) return { ok: false };
    var p = clampDoorPos(room, wall, pos);
    var dt = doorTile(room, wall, p);
    if (isBlocked(room, dt[0], dt[1])) return { ok: false, reason: 'blocked' };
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
    var dt = doorTile(room, wall, p);
    if (isBlocked(room, dt[0], dt[1])) return { ok: false, reason: 'blocked' };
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

  // Every tile a door opens onto: the inside tile of each outer door and
  // both tiles of each interior door. None of them can be blocked.
  function doorTiles(room) {
    var out = [];
    var ds = perimeterDoors(room);
    for (var i = 0; i < ds.length; i++) out.push(doorTile(room, ds[i].wall, ds[i].pos));
    var ws = room.walls || [];
    for (var k = 0; k < ws.length; k++) {
      if (!ws[k].door) continue;
      var t = edgeTiles(ws[k].o, ws[k].x, ws[k].y);
      out.push(t[0], t[1]);
    }
    return out;
  }
  function isDoorTile(room, x, y) {
    var ts = doorTiles(room);
    for (var i = 0; i < ts.length; i++) if (ts[i][0] === x && ts[i][1] === y) return true;
    return false;
  }

  function footprintFits(room, gridCell, orientation, exceptRackId) {
    var d = hotDir(orientation);
    var tiles = [[gridCell[0] | 0, gridCell[1] | 0],
                 [(gridCell[0] | 0) + d[0], (gridCell[1] | 0) + d[1]]];
    for (var i = 0; i < tiles.length; i++) {
      var t = tiles[i];
      if (!placeable(room, t[0], t[1])) return { ok: false, reason: 'out-of-bounds' };
      if (cellOccupied(room, t[0], t[1], exceptRackId)) return { ok: false, reason: 'occupied' };
    }
    // W1: a rack can't straddle an interior wall.
    if (wallBetween(room, tiles[0][0], tiles[0][1], tiles[1][0], tiles[1][1])) return { ok: false, reason: 'wall' };
    return { ok: true };
  }

  // `modelCid` (R5) picks the frame model; omitted = the standard 48U rack.
  function addRack(room, gridCell, orientation, modelCid) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    if (modelCid && !rackModelEntry(modelCid, room.customCatalog)) return { ok: false, reason: 'not-a-rack' };
    var x = gridCell[0] | 0, y = gridCell[1] | 0;
    var fit = footprintFits(room, [x, y], orientation || 'N', null);
    if (!fit.ok) return { ok: false, reason: fit.reason };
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
    if (!fit.ok) return { ok: false, reason: fit.reason };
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
      var d = hotDir(r.orientation);
      var tiles = [[nx, ny], [nx + d[0], ny + d[1]]];
      for (var k = 0; k < tiles.length; k++) {
        var t = tiles[k];
        if (!placeable(room, t[0], t[1])) return { ok: false, reason: 'out-of-bounds' };
        for (var m = 0; m < room.racks.length; m++) {
          var o = room.racks[m];
          if (moving[o.id]) continue;                 // ignore racks that are moving with us
          var ot = rackFootprintTiles(o);
          for (var n = 0; n < ot.length; n++) {
            if (ot[n][0] === t[0] && ot[n][1] === t[1]) return { ok: false, reason: 'occupied' };
          }
        }
      }
      // W1: a rack can't straddle an interior wall.
      if (wallBetween(room, tiles[0][0], tiles[0][1], tiles[1][0], tiles[1][1])) return { ok: false, reason: 'wall' };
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

  // N4: move a rack's IN/OUT connection port. Offset is [fx, fy] in tile
  // units from gridCell; clamped to a region just around the rack so a
  // port can't wander off, snapped to a quarter tile. null clears (back
  // to default).
  function setRackPort(room, rackId, which, offset) {
    var r = findRack(room, rackId);
    if (!r) return { ok: false };
    var key = (which === 'in') ? 'portIn' : 'portOut';
    if (offset == null) { r[key] = null; return { ok: true }; }
    var snap = function (v) {
      var s = Math.round(v * 4) / 4;            // quarter-tile grid
      return Math.max(-0.75, Math.min(1.75, s));
    };
    r[key] = [snap(offset[0]), snap(offset[1])];
    return { ok: true };
  }

  function findRack(room, rackId) {
    for (var i = 0; i < room.racks.length; i++) {
      if (room.racks[i].id === rackId) return room.racks[i];
    }
    return null;
  }

  function editRack(room, rackId, patch) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var r = findRack(room, rackId);
    if (!r) return { ok: false };
    if (patch.label != null) r.label = patch.label;
    if (patch.description != null) r.description = String(patch.description);
    if (patch.color !== undefined) r.color = patch.color || null;
    if (patch.maxWatts != null) r.maxWatts = patch.maxWatts | 0;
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
    if (!slotsFree(r, uStart, entry.u || 1)) {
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
    r.slots[uStart] = rec;
    return { ok: true, deviceId: rec.deviceId };
  }

  // Toggle (or set) the locked flag on a device record. Returns the new state.
  function setDeviceLocked(room, rackId, uStart, on) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var r = findRack(room, rackId);
    if (!r) return { ok: false };
    var sl = r.slots[uStart];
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
    var sl = r.slots[uStart];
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
    var sl = r.slots[uStart];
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
    var sl = r.slots[uStart];
    if (!sl || !sl.cid) return { ok: false, reason: 'no-slot' };
    if (sl.locked) return { ok: false, reason: 'locked' };
    var entry = NS.data.getEntry(sl.cid, room.customCatalog);
    if (!entry) return { ok: false, reason: 'no-entry' };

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
    return null;
  }

  function moveDevice(room, fromRackId, fromU, toRackId, toU) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var fr = findRack(room, fromRackId);
    var tr = findRack(room, toRackId);
    if (!fr || !tr) return { ok: false, reason: 'no-rack' };
    var slot = fr.slots[fromU];
    if (!slot || !slot.cid) return { ok: false, reason: 'no-slot' };
    if (slot.locked) return { ok: false, reason: 'locked' };
    var entry = NS.data.getEntry(slot.cid, room.customCatalog);
    if (!entry) return { ok: false, reason: 'no-entry' };
    NS._currentCustomCatalog = room.customCatalog;
    if (fromRackId === toRackId && fromU === toU) return { ok: true, noop: true };
    if (!slotsFree(tr, toU, entry.u || 1, slot.deviceId)) {
      return { ok: false, reason: 'overlap' };
    }
    fr.slots[fromU] = null;
    var rec = { u: toU, deviceId: slot.deviceId, cid: slot.cid };
    if (slot.locked) rec.locked = true;        // preserve lock across moves
    if (slot.rent) rec.rent = true;            // preserve lease across moves
    if (slot.feedUps) rec.feedUps = slot.feedUps;   // E18: preserve PDU power feed
    tr.slots[toU] = rec;
    return { ok: true };
  }

  function removeDevice(room, rackId, uStart) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var r = findRack(room, rackId);
    if (!r) return { ok: false };
    var sl = r.slots[uStart];
    if (sl && sl.locked) return { ok: false, reason: 'locked' };
    r.slots[uStart] = null;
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
  var COOL_DEFAULTS = {
    overhead: { cfm: 600, supplyTempF: 65, cost: 3000, watts: 300 },
    floor:    { cfm: 300, supplyTempF: 65, cost: 1500, watts: 150 }
  };
  var RETURN_DEFAULTS = {
    overhead: { cfm: 800, supplyTempF: 75, cost: 1400, watts: 150 },
    floor:    { cfm: 500, supplyTempF: 75, cost: 700,  watts: 90  }
  };

  function createCoolSource(opts) {
    opts = opts || {};
    var kind = (opts.kind === 'floor') ? 'floor' : 'overhead';
    var role = (opts.role === 'return') ? 'return' : 'supply';
    var d = (role === 'return' ? RETURN_DEFAULTS : COOL_DEFAULTS)[kind];
    return {
      id:    opts.id || nextId('cs'),
      kind:  kind,
      role:  role,
      gridCell: opts.gridCell ? [opts.gridCell[0]|0, opts.gridCell[1]|0] : [0, 0],
      cfm:         (opts.cfm != null) ? (opts.cfm | 0) : d.cfm,
      supplyTempF: (opts.supplyTempF != null) ? (opts.supplyTempF | 0) : d.supplyTempF,
      cost:        (opts.cost  != null) ? (opts.cost  | 0) : d.cost,
      watts:       (opts.watts != null) ? (opts.watts | 0) : d.watts
    };
  }

  function findCoolSource(room, csId) {
    if (!room.coolSources) return null;
    for (var i = 0; i < room.coolSources.length; i++) {
      if (room.coolSources[i].id === csId) return room.coolSources[i];
    }
    return null;
  }

  // Same-tile collision check. If a `kind` is passed, only return true
  // when a source of THAT kind already sits on the tile (floor and
  // overhead may coexist on the same tile because they live on
  // architecturally separate layers). If a `role` is passed too, a supply
  // and a return may also coexist on the same tile/kind (a cold-aisle
  // supply next to a hot-aisle return in a tight room) - only a same-kind
  // AND same-role duplicate is rejected.
  function coolCellOccupied(room, x, y, kind, role) {
    if (!room.coolSources) return false;
    for (var i = 0; i < room.coolSources.length; i++) {
      var c = room.coolSources[i];
      if (c.gridCell[0] !== x || c.gridCell[1] !== y) continue;
      if (kind && c.kind !== kind) continue;
      if (role && (c.role || 'supply') !== role) continue;
      return true;
    }
    return false;
  }

  function addCoolSource(room, kind, gridCell, opts) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var x = gridCell[0] | 0, y = gridCell[1] | 0;
    if (!placeable(room, x, y)) return { ok: false, reason: 'out-of-bounds' };
    // No rack-tile rejection: cool sources live on physically separate
    // layers (under-floor / ceiling) and may sit on the same tile as
    // a rack. Same-kind same-role same-tile is still rejected to prevent
    // silent duplicate placements.
    var role = (opts && opts.role === 'return') ? 'return' : 'supply';
    if (coolCellOccupied(room, x, y, kind, role)) return { ok: false, reason: 'occupied' };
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
    if (!placeable(room, x, y)) return { ok: false, reason: 'out-of-bounds' };
    // Sources may sit on rack tiles (separate layer); reject only a
    // same-kind same-role collision on the destination.
    for (var i = 0; i < room.coolSources.length; i++) {
      var other = room.coolSources[i];
      if (other.id !== csId && other.kind === c.kind &&
          (other.role || 'supply') === (c.role || 'supply') &&
          other.gridCell[0] === x && other.gridCell[1] === y) {
        return { ok: false, reason: 'occupied' };
      }
    }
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
    if (patch.kind === 'overhead' || patch.kind === 'floor') c.kind = patch.kind;
    return { ok: true };
  }

  // ── connections layer (N2) ────────────────────────────────────────────
  //
  // ISP "Uplink" objects (single upload port) + DIRECTED links. A link
  // runs from a rack's OUT port to another rack's IN port or to the ISP.
  // Each rack has at most one OUT (one upstream path); an IN / the ISP
  // accept many. The graph is therefore a forest of in-trees rooted at
  // the ISP. The engine flows each rack's non-intra-rack traffic up the
  // tree, summing at every hop; a rack's OUT link is capped by that
  // rack's switch (uplink) capacity, the ISP by its own max Gbps.

  // costMo = recurring monthly ISP service fee (opex). Kept separate from
  // `cost` (one-time capex) so the engine can surface it without polluting
  // the capex budget (mirrors E9's electricity opex).
  var UPLINK_DEFAULTS = { maxBps: 1e11, cost: 0, watts: 0, costMo: 0 };   // 100 Gbps ISP

  function createUplink(opts) {
    opts = opts || {};
    return {
      id: opts.id || nextId('up'),
      gridCell: opts.gridCell ? [opts.gridCell[0] | 0, opts.gridCell[1] | 0] : [0, 0],
      maxBps:       (opts.maxBps != null)       ? +opts.maxBps       : UPLINK_DEFAULTS.maxBps,
      cost:         (opts.cost  != null)        ? (opts.cost  | 0)   : UPLINK_DEFAULTS.cost,
      watts:        (opts.watts != null)        ? (opts.watts | 0)   : UPLINK_DEFAULTS.watts,
      costMo:       (opts.costMo != null)       ? (opts.costMo | 0)  : UPLINK_DEFAULTS.costMo
    };
  }

  function findUplink(room, id) {
    if (!room.uplinks) return null;
    for (var i = 0; i < room.uplinks.length; i++) {
      if (room.uplinks[i].id === id) return room.uplinks[i];
    }
    return null;
  }

  function uplinkCellOccupied(room, x, y) {
    if (!room.uplinks) return false;
    for (var i = 0; i < room.uplinks.length; i++) {
      if (room.uplinks[i].gridCell[0] === x && room.uplinks[i].gridCell[1] === y) return true;
    }
    return false;
  }

  function addUplink(room, gridCell, opts) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    var x = gridCell[0] | 0, y = gridCell[1] | 0;
    if (!placeable(room, x, y)) return { ok: false, reason: 'out-of-bounds' };
    if (uplinkCellOccupied(room, x, y)) return { ok: false, reason: 'occupied' };
    var u = createUplink({ gridCell: [x, y], maxBps: opts && opts.maxBps, cost: opts && opts.cost, watts: opts && opts.watts, costMo: opts && opts.costMo });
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
    if (!placeable(room, x, y)) return { ok: false, reason: 'out-of-bounds' };
    for (var i = 0; i < room.uplinks.length; i++) {
      var o = room.uplinks[i];
      if (o.id !== id && o.gridCell[0] === x && o.gridCell[1] === y) return { ok: false, reason: 'occupied' };
    }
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
    return { ok: true };
  }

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

  // Add a DIRECTED link: from a rack's OUT port → a rack's IN port or the
  // ISP. Enforces: source is a rack, one OUT per rack, no self-loop, no
  // cycle (keeps the graph a tree flowing toward the ISP).
  function addLink(room, from, to) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    if (from === to) return { ok: false, reason: 'self' };
    if (!findRack(room, from)) return { ok: false, reason: 'from-not-rack' };
    if (!endpointExists(room, to)) return { ok: false, reason: 'no-endpoint' };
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

  // ── room-level edits ──────────────────────────────────────────────────

  function editRoom(room, patch) {
    if (viewOnly) return { ok: false, reason: 'view-only' };
    if (patch.widthTiles  != null) room.widthTiles  = Math.max(2, patch.widthTiles | 0);
    if (patch.heightTiles != null) room.heightTiles = Math.max(2, patch.heightTiles | 0);
    if (patch.tileFeet    != null) room.tileFeet    = +patch.tileFeet || 2;
    if (patch.coolingBtu  != null) room.coolingBtu  = Math.max(0, patch.coolingBtu | 0);
    if (patch.powerWatts  != null) room.powerWatts  = Math.max(0, patch.powerWatts | 0);
    if (patch.desiredTempF != null) room.desiredTempF = patch.desiredTempF | 0;
    if (patch.intraRackPct != null) room.intraRackPct = Math.max(0, Math.min(1, +patch.intraRackPct));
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

    // Drop any rack whose cell is now outside the room.
    room.racks = room.racks.filter(function (r) {
      return inBounds(room, r.gridCell[0], r.gridCell[1]);
    });
    // Drop any cool source whose tile is now outside the room.
    if (room.coolSources && room.coolSources.length) {
      room.coolSources = room.coolSources.filter(function (c) {
        return inBounds(room, c.gridCell[0], c.gridCell[1]);
      });
    }
    // Drop uplinks now out of bounds, plus any links touching dropped
    // uplinks or dropped racks.
    if (room.uplinks && room.uplinks.length) {
      var keptUp = [], droppedUp = [];
      room.uplinks.forEach(function (u) {
        if (inBounds(room, u.gridCell[0], u.gridCell[1])) keptUp.push(u);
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
    // F26: forget blocked tiles a shrink left outside the rectangle.
    if (room.blocked && room.blocked.length) {
      room.blocked = room.blocked.filter(function (t) { return inBounds(room, t[0], t[1]); });
    }
    // W1: forget interior walls a shrink left on or past the outer walls.
    if (room.walls && room.walls.length) {
      room.walls = room.walls.filter(function (w) { return edgeValid(room, w.o, w.x, w.y); });
    }
    // Re-clamp the door so a resize doesn't leave it past the wall end.
    if (room.door) {
      room.door.pos = clampDoorPos(room, room.door.wall, room.door.pos);
    }
    // W3: re-clamp the extra doors too, dropping any that land on another.
    if (room.extraDoors && room.extraDoors.length) {
      var first = effectiveDoor(room), seen = {};
      seen[first.wall + clampDoorPos(room, first.wall, first.pos)] = true;
      room.extraDoors = room.extraDoors.filter(function (d) {
        d.pos = clampDoorPos(room, d.wall, d.pos);
        if (seen[d.wall + d.pos]) return false;
        seen[d.wall + d.pos] = true;
        return true;
      });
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
    slotsFree: slotsFree,
    addCustomCatalog: addCustomCatalog,
    removeCustomCatalog: removeCustomCatalog,
    addCoolSource: addCoolSource,
    removeCoolSource: removeCoolSource,
    moveCoolSource: moveCoolSource,
    editCoolSource: editCoolSource,
    findCoolSource: findCoolSource,
    coolCellOccupied: coolCellOccupied,
    COOL_DEFAULTS: COOL_DEFAULTS,
    RETURN_DEFAULTS: RETURN_DEFAULTS,
    DC_UPS_DEFAULTS: DC_UPS_DEFAULTS,
    addUplink: addUplink,
    removeUplink: removeUplink,
    moveUplink: moveUplink,
    editUplink: editUplink,
    findUplink: findUplink,
    addLink: addLink,
    removeLink: removeLink,
    hasLink: hasLink,
    rackOutLink: rackOutLink,
    UPLINK_DEFAULTS: UPLINK_DEFAULTS,
    editRoom: editRoom,
    inBounds: inBounds,
    isBlocked: isBlocked,          // F26: blocked (non-floor) tiles
    placeable: placeable,
    blockedCount: blockedCount,
    setBlocked: setBlocked,
    clearBlocked: clearBlocked,
    tileInUse: tileInUse,
    doorTile: doorTile,
    // W1/W2/W3: interior walls, wall types, doors
    DEFAULT_WALL_TYPE: DEFAULT_WALL_TYPE,
    edgeValid: edgeValid,
    edgeTiles: edgeTiles,
    edgeBetween: edgeBetween,
    findWall: findWall,
    wallBetween: wallBetween,
    setWall: setWall,
    clearWalls: clearWalls,
    interiorWallFeet: interiorWallFeet,
    perimeterType: perimeterType,
    setPerimeterType: setPerimeterType,
    setWallDoor: setWallDoor,
    flipWallDoor: flipWallDoor,
    perimeterDoors: perimeterDoors,
    perimeterDoorAt: perimeterDoorAt,
    addPerimeterDoor: addPerimeterDoor,
    movePerimeterDoor: movePerimeterDoor,
    removePerimeterDoor: removePerimeterDoor,
    flipPerimeterDoor: flipPerimeterDoor,
    doorTiles: doorTiles,
    isDoorTile: isDoorTile,
    footprintFits: footprintFits,
    cellOccupied: cellOccupied,
    nextId: nextId,
    resetIds: resetIds
  };
})(window.Hotrack = window.Hotrack || {});
