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
    if (r.orientation && r.orientation !== 'N') out.o = r.orientation;
    if (r.rackUnits && r.rackUnits !== D.rackUnits) out.u = r.rackUnits;
    if (r.maxWatts != null && r.maxWatts !== D.maxWatts) out.mw = r.maxWatts;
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
    if (slots.length) out.s = slots;
    return out;
  }

  function stripState(state) {
    var out = { v: 1 };
    if (state.widthTiles  !== D.widthTiles)  out.W  = state.widthTiles;
    if (state.heightTiles !== D.heightTiles) out.H  = state.heightTiles;
    if (state.tileFeet    !== D.tileFeet)    out.tf = state.tileFeet;
    if (state.coolingBtu  !== D.coolingBtu)  out.cb = state.coolingBtu;
    if (state.powerWatts  !== D.powerWatts)  out.pw = state.powerWatts;
    if (state.desiredTempF != null && state.desiredTempF !== D.desiredTempF) out.dt = state.desiredTempF;
    if (state.intraRackPct != null && state.intraRackPct !== D.intraRackPct) out.ir = state.intraRackPct;
    if (state.racks && state.racks.length) {
      out.r = state.racks.map(stripRack);
    }
    if (state.customCatalog && state.customCatalog.length) {
      out.cc = state.customCatalog;
    }
    if (state.coolSources && state.coolSources.length) {
      // Compact form: {k:'o'|'f', g:[x,y], cfm, t:supplyTempF}.
      out.cs = state.coolSources.map(function (c) {
        return {
          k: c.kind === 'floor' ? 'f' : 'o',
          g: [c.gridCell[0] | 0, c.gridCell[1] | 0],
          cfm: c.cfm | 0,
          t: c.supplyTempF | 0,
          co: c.cost | 0,
          w: c.watts | 0
        };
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
    // Door: encode only if user has moved it off the default
    // (south wall, centered on current width).
    if (state.door) {
      var defW = (state.widthTiles != null) ? state.widthTiles : D.widthTiles;
      var defPos = Math.max(0, Math.floor(defW / 2));
      if (state.door.wall !== 's' || (state.door.pos | 0) !== defPos) {
        out.d = { w: state.door.wall, p: state.door.pos | 0 };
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
    if (r.s) {
      for (var k = 0; k < r.s.length; k++) {
        var s = r.s[k];
        if (s && s.cid != null && s.u >= 0 && s.u < rackUnits) {
          var rec = { u: s.u, deviceId: room.nextId('d'), cid: s.cid };
          if (s.l) rec.locked = true;
          if (s.r) rec.rent = true;            // E12: leased
          slots[s.u] = rec;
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
      label: r.label || null,
      description: r.dsc || '',
      color: r.c || null,
      gridCell: r.gridCell ? [r.gridCell[0] | 0, r.gridCell[1] | 0] : [0, 0],
      orientation: r.o || 'N',
      rackUnits: rackUnits,
      maxWatts: (r.mw != null) ? r.mw : D.maxWatts,
      // E12: rack-frame pricing (catalog default when elided).
      cost: (r.cost != null) ? r.cost : D.rackCost,
      rentUsdMo: (r.rmo != null) ? r.rmo : D.rackRentUsdMo,
      rent: !!r.rent,
      portIn:  (r.pi && r.pi.length === 2) ? [+r.pi[0], +r.pi[1]] : null,
      portOut: (r.po && r.po.length === 2) ? [+r.po[0], +r.po[1]] : null,
      slots: slots
    };
  }

  function rehydrate(payload) {
    var s = payload && payload.s ? payload.s : {};
    var st = {
      v: 1,
      widthTiles:  (s.W  != null) ? s.W  : D.widthTiles,
      heightTiles: (s.H  != null) ? s.H  : D.heightTiles,
      tileFeet:    (s.tf != null) ? s.tf : D.tileFeet,
      coolingBtu:  (s.cb != null) ? s.cb : D.coolingBtu,
      powerWatts:  (s.pw != null) ? s.pw : D.powerWatts,
      desiredTempF: (s.dt != null) ? s.dt : D.desiredTempF,
      intraRackPct: (s.ir != null) ? s.ir : D.intraRackPct,
      racks: [],
      customCatalog: s.cc ? s.cc.slice() : [],
      scenario: s.sc || null,
      generator: s.gen ? { capKw: +s.gen.kw || 0, transferSec: s.gen.ts | 0 } : null,
      door: s.d ? { wall: s.d.w, pos: s.d.p | 0 } : null,
      coolSources: s.cs ? s.cs.map(function (c) {
        var kind = c.k === 'f' ? 'floor' : 'overhead';
        var d = (room.COOL_DEFAULTS && room.COOL_DEFAULTS[kind]) || {};
        return {
          id: room.nextId('cs'),
          kind: kind,
          gridCell: [c.g[0] | 0, c.g[1] | 0],
          cfm: c.cfm | 0,
          supplyTempF: c.t | 0,
          // Older codes (pre cost/watts) fall back to the kind default.
          cost:  (c.co != null) ? (c.co | 0) : (d.cost  || 0),
          watts: (c.w  != null) ? (c.w  | 0) : (d.watts || 0)
        };
      }) : [],
      uplinks: [],
      links: []
    };
    if (s.r && s.r.length) {
      for (var i = 0; i < s.r.length; i++) st.racks.push(rehydrateRack(s.r[i]));
    }
    // N1: rebuild uplinks (fresh ids, array order preserved) then resolve
    // link endpoints from their [type, index] pairs to those fresh ids.
    if (s.up && s.up.length) {
      for (var u = 0; u < s.up.length; u++) {
        var uo = s.up[u];
        st.uplinks.push({
          id: room.nextId('up'),
          gridCell: [uo.g[0] | 0, uo.g[1] | 0],
          maxBps: +uo.m,
          cost:  uo.co | 0,
          watts: uo.w  | 0,
          costMo: uo.cm | 0
        });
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
        // Source must be a rack (only racks have an OUT port).
        if (f && t2 && st.racks.some(function (r) { return r.id === f; })) {
          st.links.push({ from: f, to: t2 });
        }
      }
    }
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

  function setHash(code) {
    try { location.hash = code; } catch (e) {}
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
      if (re.widthTiles !== state.widthTiles || re.racks.length !== state.racks.length) {
        console.warn('[hotrack] selfCheck shape mismatch');
        return false;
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
    selfCheck: selfCheck
  };
})(window.Hotrack = window.Hotrack || {});
