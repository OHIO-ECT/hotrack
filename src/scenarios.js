/*
 * Hotrack scenario library.
 *
 * A scenario applies lockedConstraints onto a fresh room and seeds it with
 * any pre-placed racks/devices from startingRoom. The locked snapshot is
 * carried in the share code so reloads stay stable.
 *
 * Two sources, mirrored:
 *   - files/scenarios.csv          canonical, Excel-editable (HTTP only)
 *   - LIBRARY below                file:// fallback, kept byte-equivalent
 *
 * The CSV's tier column groups items in the scenario flyout. Tier vocabulary
 * copies ENE's files/demos.csv: Templates / Introductory / Basic / Advanced
 * / Complex.
 */
(function (NS) {
  'use strict';

  var room = NS.room;

  var LIBRARY = [
    {
      tier: 'Introductory',
      id: 'budget-lab',
      title: 'Budget Lab',
      brief: 'Stand up a lab on $5,000.',
      goalText: 'Fit 16 VMs + 20 TB storage + 10 Gbps uplink under $5,000.',
      lockedConstraints: {
        budgetUsd: 5000,
        allowedCategories: ['server', 'switch', 'nas', 'pdu']
      },
      startingRoom: {
        widthTiles: 14, heightTiles: 10, tileFeet: 2,
        coolingBtu: 30000, powerWatts: 12000,
        racks: []
      }
    },
    {
      tier: 'Basic',
      id: 'heat-wave',
      title: 'Heat Wave',
      brief: 'Cooling degraded to 40 kBTU/hr.',
      goalText: 'Sustain 30 VMs without tripping cooling headroom red.',
      lockedConstraints: { coolingBtu: 40000 },
      startingRoom: {
        widthTiles: 20, heightTiles: 14, tileFeet: 2,
        coolingBtu: 40000, powerWatts: 30000,
        racks: [{
          gridCell: [6, 6], orientation: 'N',
          devices: [
            { uStart: 0, cid: 'srv-1u-std' },
            { uStart: 1, cid: 'srv-1u-std' },
            { uStart: 2, cid: 'srv-1u-std' },
            { uStart: 3, cid: 'srv-1u-std' },
            { uStart: 4, cid: 'sw-1u-10g-48' }
          ]
        }]
      }
    },
    {
      tier: 'Advanced',
      id: 'gpu-crunch',
      title: 'GPU Crunch',
      brief: '4-GPU pod inside 18 kW.',
      goalText: 'Fit at least 4 GPUs and 256 VM-equivalent compute within 18 kW.',
      lockedConstraints: { powerWatts: 18000 },
      startingRoom: {
        widthTiles: 16, heightTiles: 12, tileFeet: 2,
        coolingBtu: 80000, powerWatts: 18000,
        racks: []
      },
      customCatalog: [
        { id:'cust-gpu-4u', name:'Training GPU 4U', category:'gpu', u:4,
          cost:38000, watts:2800, bwUpBps:1e11, bwDownBps:1e11,
          abilities:['gpu','compute'], gpuCount:4 }
      ]
    }
  ];

  // Tier order for the scenario flyout. Anything outside this list falls
  // into a trailing "Other" bucket so authors who invent a tier still see
  // their entries.
  var TIER_ORDER = ['Templates', 'Introductory', 'Basic', 'Advanced', 'Complex'];

  function getMeta(id) {
    for (var i = 0; i < LIBRARY.length; i++) {
      if (LIBRARY[i].id === id) return LIBRARY[i];
    }
    return null;
  }

  function loadScenario(id) {
    var meta = getMeta(id);
    if (!meta) return null;
    var sr = meta.startingRoom;
    var st = room.createRoom({
      widthTiles: sr.widthTiles,
      heightTiles: sr.heightTiles,
      tileFeet: sr.tileFeet,
      coolingBtu: sr.coolingBtu,
      powerWatts: sr.powerWatts
    });

    // apply lockedConstraints on top of startingRoom
    var lc = meta.lockedConstraints || {};
    if (lc.coolingBtu != null) st.coolingBtu = lc.coolingBtu;
    if (lc.powerWatts != null) st.powerWatts = lc.powerWatts;

    // custom catalog (if any)
    if (meta.customCatalog) {
      for (var i = 0; i < meta.customCatalog.length; i++) {
        room.addCustomCatalog(st, meta.customCatalog[i]);
      }
    }

    // pre-placed racks + devices
    if (sr.racks) {
      for (var r = 0; r < sr.racks.length; r++) {
        var spec = sr.racks[r];
        var addRes = room.addRack(st, spec.gridCell, spec.orientation || 'N');
        if (!addRes.ok) continue;
        var rack = addRes.rack;
        if (spec.devices) {
          for (var d = 0; d < spec.devices.length; d++) {
            var dv = spec.devices[d];
            var entry = NS.data.getEntry(dv.cid, st.customCatalog);
            if (entry) {
              room.placeDevice(st, rack.id, dv.uStart, entry);
            }
          }
        }
      }
    }

    st.scenario = { id: meta.id, locked: cloneShallow(lc) };
    return st;
  }

  function cloneShallow(o) {
    var out = {};
    for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) out[k] = o[k];
    return out;
  }

  // ── CSV loader ─────────────────────────────────────────────────────

  // Quote-aware CSV parser. Cells may be wrapped in double-quotes to
  // protect commas and newlines; inside a quoted cell, `""` escapes a
  // single double-quote. Mirrors ENE's demos.csv conventions so the
  // lockedConstraints / startingRoom JSON blobs ride in one cell each.
  function parseCsv(text) {
    var rows = [];
    var row = [];
    var cell = '';
    var inQ = false;
    var s = String(text || '');
    for (var i = 0; i < s.length; i++) {
      var c = s.charAt(i);
      if (inQ) {
        if (c === '"') {
          if (s.charAt(i + 1) === '"') { cell += '"'; i++; }
          else inQ = false;
        } else {
          cell += c;
        }
      } else {
        if (c === '"') inQ = true;
        else if (c === ',') { row.push(cell); cell = ''; }
        else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
        else if (c === '\r') { /* swallow CR; LF closes row */ }
        else cell += c;
      }
    }
    // Tail
    if (cell.length || row.length) { row.push(cell); rows.push(row); }
    // Drop trailing blank rows.
    while (rows.length && rows[rows.length - 1].length === 1 && !rows[rows.length - 1][0]) {
      rows.pop();
    }
    if (!rows.length) return [];
    var headers = rows[0].map(function (h) { return String(h || '').trim(); });
    var out = [];
    for (var k = 1; k < rows.length; k++) {
      var r = rows[k];
      var obj = {};
      for (var j = 0; j < headers.length; j++) {
        obj[headers[j]] = (r[j] != null ? r[j] : '');
      }
      out.push(obj);
    }
    return out;
  }

  function safeJson(s, label) {
    if (!s) return null;
    try { return JSON.parse(s); }
    catch (e) {
      if (typeof console !== 'undefined' && console.warn) {
        console.warn('[hotrack] scenarios.csv: bad JSON in', label, '-', e.message);
      }
      return null;
    }
  }

  function rowToScenario(row) {
    if (!row.id || !row.title) return null;
    var lc = safeJson(row.lockedConstraints, row.id + '.lockedConstraints') || {};
    var sr = safeJson(row.startingRoom,      row.id + '.startingRoom')      || {};
    var cc = row.customCatalog ? safeJson(row.customCatalog, row.id + '.customCatalog') : null;
    var s = {
      tier: row.tier || 'Other',
      id: row.id,
      title: row.title,
      brief: row.brief || '',
      goalText: row.goalText || '',
      lockedConstraints: lc,
      startingRoom: sr
    };
    if (cc && cc.length) s.customCatalog = cc;
    return s;
  }

  function replaceArray(target, src) {
    target.length = 0;
    for (var i = 0; i < src.length; i++) target.push(src[i]);
  }

  var loadListeners = [];
  function onScenarioLoad(fn) { if (typeof fn === 'function') loadListeners.push(fn); }
  function fireLoad(info) {
    for (var i = 0; i < loadListeners.length; i++) {
      try { loadListeners[i](info); } catch (e) { /* swallow */ }
    }
  }

  // Fetch files/scenarios.csv and replace LIBRARY in place. On failure
  // (file:// CORS, no network, missing file) the embedded fallback above
  // stays in effect. Resolves to `{ count }` on success, `null` otherwise.
  function loadCsvScenarios() {
    if (typeof fetch !== 'function') return Promise.resolve(null);
    return fetch('files/scenarios.csv', { cache: 'no-cache' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      })
      .then(function (text) {
        var rows = parseCsv(text);
        var loaded = [];
        for (var i = 0; i < rows.length; i++) {
          var s = rowToScenario(rows[i]);
          if (s) loaded.push(s);
        }
        if (loaded.length) {
          replaceArray(LIBRARY, loaded);
          fireLoad({ count: loaded.length });
        }
        return { count: loaded.length };
      })
      .catch(function (err) {
        if (typeof console !== 'undefined' && console.warn) {
          console.warn('[hotrack] scenarios.csv load failed (' +
            (err && err.message ? err.message : 'unknown') +
            ') - using embedded fallback library.');
        }
        return null;
      });
  }

  NS.scenarios = {
    LIBRARY: LIBRARY,
    TIER_ORDER: TIER_ORDER,
    getMeta: getMeta,
    loadScenario: loadScenario,
    loadCsvScenarios: loadCsvScenarios,
    onScenarioLoad: onScenarioLoad,
    parseCsv: parseCsv                       // exported for tests
  };
})(window.Hotrack = window.Hotrack || {});
