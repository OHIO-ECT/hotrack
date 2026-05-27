/*
 * Hotrack room model + mutators. No DOM. No engine coupling.
 *
 * State shape:
 *   {
 *     v: 1,
 *     widthTiles, heightTiles, tileFeet,
 *     coolingBtu, powerWatts,
 *     racks: [ { id, label, gridCell:[x,y], orientation, rackUnits, maxWatts,
 *                slots: [ {u, deviceId, cid} | null ] } ],
 *     customCatalog: [...],
 *     scenario: null | { id, locked:{...} }
 *   }
 */
(function (NS) {
  'use strict';

  var DEFAULTS = {
    widthTiles: 30,
    heightTiles: 14,
    tileFeet: 2,
    coolingBtu: 60000,
    powerWatts: 30000,
    rackUnits: 48,
    maxWatts: 10000
  };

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
      racks: [],
      customCatalog: [],
      scenario: null,
      door: opts.door || null              // null = default (south wall, center)
    };
  }

  // Default door = south wall, centered. Returned as a fresh object so
  // callers can mutate without disturbing other rooms.
  function defaultDoor(room) {
    return { wall: 's', pos: Math.max(0, Math.floor(room.widthTiles / 2)) };
  }

  function effectiveDoor(room) {
    return room.door ? room.door : defaultDoor(room);
  }

  // Clamp a door position to a valid offset along its wall.
  function clampDoorPos(room, wall, pos) {
    var span = (wall === 'n' || wall === 's') ? room.widthTiles : room.heightTiles;
    if (span < 1) return 0;
    return Math.max(0, Math.min(span - 1, pos | 0));
  }

  function setDoor(room, wall, pos) {
    if (['n', 's', 'e', 'w'].indexOf(wall) < 0) return { ok: false };
    var clamped = clampDoorPos(room, wall, pos);
    var def = defaultDoor(room);
    if (wall === def.wall && clamped === def.pos) {
      room.door = null;                    // collapse back to default
    } else {
      room.door = { wall: wall, pos: clamped };
    }
    return { ok: true, door: effectiveDoor(room) };
  }

  function createRack(opts) {
    opts = opts || {};
    var u = opts.rackUnits || DEFAULTS.rackUnits;
    var slots = new Array(u);
    for (var i = 0; i < u; i++) slots[i] = null;
    return {
      id: opts.id || nextId('r'),
      label: opts.label || null,           // null = auto-label based on order
      gridCell: opts.gridCell ? [opts.gridCell[0]|0, opts.gridCell[1]|0] : [0, 0],
      orientation: opts.orientation || 'N',
      rackUnits: u,
      maxWatts: (opts.maxWatts != null) ? opts.maxWatts : DEFAULTS.maxWatts,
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

  function cellOccupied(room, x, y, exceptRackId) {
    for (var i = 0; i < room.racks.length; i++) {
      var r = room.racks[i];
      if (exceptRackId && r.id === exceptRackId) continue;
      if (r.gridCell[0] === x && r.gridCell[1] === y) return true;
    }
    return false;
  }

  function inBounds(room, x, y) {
    return x >= 0 && y >= 0 && x < room.widthTiles && y < room.heightTiles;
  }

  function addRack(room, gridCell, orientation) {
    var x = gridCell[0] | 0, y = gridCell[1] | 0;
    if (!inBounds(room, x, y)) return { ok: false, reason: 'out-of-bounds' };
    if (cellOccupied(room, x, y)) return { ok: false, reason: 'occupied' };
    var r = createRack({ gridCell: [x, y], orientation: orientation || 'N' });
    room.racks.push(r);
    return { ok: true, rack: r };
  }

  function removeRack(room, rackId) {
    var idx = -1;
    for (var i = 0; i < room.racks.length; i++) {
      if (room.racks[i].id === rackId) { idx = i; break; }
    }
    if (idx < 0) return { ok: false };
    room.racks.splice(idx, 1);
    return { ok: true };
  }

  function moveRack(room, rackId, gridCell) {
    var r = findRack(room, rackId);
    if (!r) return { ok: false };
    var x = gridCell[0] | 0, y = gridCell[1] | 0;
    if (!inBounds(room, x, y)) return { ok: false, reason: 'out-of-bounds' };
    if (cellOccupied(room, x, y, rackId)) return { ok: false, reason: 'occupied' };
    r.gridCell = [x, y];
    return { ok: true };
  }

  function rotateRack(room, rackId) {
    var r = findRack(room, rackId);
    if (!r) return { ok: false };
    var seq = ['N', 'E', 'S', 'W'];
    var i = seq.indexOf(r.orientation);
    r.orientation = seq[(i + 1) % seq.length];
    return { ok: true, orientation: r.orientation };
  }

  function findRack(room, rackId) {
    for (var i = 0; i < room.racks.length; i++) {
      if (room.racks[i].id === rackId) return room.racks[i];
    }
    return null;
  }

  function editRack(room, rackId, patch) {
    var r = findRack(room, rackId);
    if (!r) return { ok: false };
    if (patch.label != null) r.label = patch.label;
    if (patch.maxWatts != null) r.maxWatts = patch.maxWatts | 0;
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
    var r = findRack(room, rackId);
    if (!r) return { ok: false };
    var sl = r.slots[uStart];
    if (!sl || !sl.cid) return { ok: false, reason: 'no-slot' };
    if (on == null) on = !sl.locked;
    if (on) sl.locked = true; else delete sl.locked;
    return { ok: true, locked: !!sl.locked };
  }

  function findSlot(rack, deviceId) {
    for (var i = 0; i < rack.slots.length; i++) {
      var s = rack.slots[i];
      if (s && s.deviceId === deviceId) return s;
    }
    return null;
  }

  function moveDevice(room, fromRackId, fromU, toRackId, toU) {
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
    tr.slots[toU] = rec;
    return { ok: true };
  }

  function removeDevice(room, rackId, uStart) {
    var r = findRack(room, rackId);
    if (!r) return { ok: false };
    var sl = r.slots[uStart];
    if (sl && sl.locked) return { ok: false, reason: 'locked' };
    r.slots[uStart] = null;
    return { ok: true };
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
    if (patch.widthTiles  != null) room.widthTiles  = Math.max(2, patch.widthTiles | 0);
    if (patch.heightTiles != null) room.heightTiles = Math.max(2, patch.heightTiles | 0);
    if (patch.tileFeet    != null) room.tileFeet    = +patch.tileFeet || 2;
    if (patch.coolingBtu  != null) room.coolingBtu  = Math.max(0, patch.coolingBtu | 0);
    if (patch.powerWatts  != null) room.powerWatts  = Math.max(0, patch.powerWatts | 0);

    // Drop any rack whose cell is now outside the room.
    room.racks = room.racks.filter(function (r) {
      return inBounds(room, r.gridCell[0], r.gridCell[1]);
    });
    // Re-clamp the door so a resize doesn't leave it past the wall end.
    if (room.door) {
      room.door.pos = clampDoorPos(room, room.door.wall, room.door.pos);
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
    labelFor: labelFor,
    addRack: addRack,
    removeRack: removeRack,
    moveRack: moveRack,
    rotateRack: rotateRack,
    editRack: editRack,
    findRack: findRack,
    placeDevice: placeDevice,
    moveDevice: moveDevice,
    removeDevice: removeDevice,
    setDeviceLocked: setDeviceLocked,
    findSlot: findSlot,
    slotsFree: slotsFree,
    addCustomCatalog: addCustomCatalog,
    removeCustomCatalog: removeCustomCatalog,
    editRoom: editRoom,
    inBounds: inBounds,
    cellOccupied: cellOccupied,
    nextId: nextId,
    resetIds: resetIds
  };
})(window.Hotrack = window.Hotrack || {});
