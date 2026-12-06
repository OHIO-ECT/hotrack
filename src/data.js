/*
 * Hotrack catalog: device categories and the equipment list.
 *
 * Architecture: `files/catalog.csv` is the SINGLE source of truth. The
 * runtime fetches it at boot over HTTP (the only supported deployment is
 * https://www.its.ohio.edu/tools/hotrack). The parsed CSV fills
 * BUILTIN_CATALOG (default tier) and EXTENDED_CATALOG (vendor tier) in
 * place before the UI mounts. There is no embedded JS fallback - if the
 * fetch fails, app.js shows a boot error instead of mounting (a blank
 * catalog is never a useful state).
 *
 * A catalog entry shape:
 *   { id, name, category, u, cost, watts, btu?, bwUpBps, bwDownBps,
 *     abilities[], vmCapacity?, gpuCount?, storageTB?,
 *     plugStyle?, runtimeMinAtLoad?, vendor?, model? }
 *
 * btu defaults to watts * 3.412 when not explicit (engine.js handles this).
 */
(function (NS) {
  'use strict';

  var CATEGORIES = [
    'server', 'switch', 'firewall', 'nas', 'gpu', 'ups', 'pdu', 'cablemgmt', 'cooling', 'raceway', 'isp', 'site', 'other'
  ];

  // The catalog is loaded at boot from files/catalog.csv (the single
  // source of truth). These arrays start empty and are filled in place by
  // loadCsvCatalog() before the UI mounts; if the fetch fails, app.js
  // shows a boot error rather than running with no equipment.
  var BUILTIN_CATALOG = [];

  // Extended tier: populated by the CSV at boot, empty otherwise.
  var EXTENDED_CATALOG = [];

  function indexCatalog(list) {
    var byId = Object.create(null);
    for (var i = 0; i < list.length; i++) byId[list[i].id] = list[i];
    return byId;
  }

  var BUILTIN_INDEX = indexCatalog(BUILTIN_CATALOG);

  function isBuiltin(id) { return !!BUILTIN_INDEX[id]; }

  // ── CSV loader ───────────────────────────────────────────────────

  // Minimal CSV parser tuned for our `files/catalog.csv` shape: no
  // quoted commas in the data, one row per line, blank lines tolerated.
  // The `abilities` column uses `|` as the in-cell separator so we
  // never need to handle commas inside quotes.
  function parseCsv(text) {
    var lines = String(text || '').split(/\r?\n/);
    var rows = [];
    if (!lines.length) return rows;
    var headers = lines[0].split(',').map(function (h) { return h.trim(); });
    for (var i = 1; i < lines.length; i++) {
      var line = lines[i];
      if (!line || !line.trim()) continue;
      var cells = line.split(',');
      var row = {};
      for (var j = 0; j < headers.length; j++) {
        row[headers[j]] = (cells[j] != null ? cells[j] : '').trim();
      }
      rows.push(row);
    }
    return rows;
  }

  function num(s) {
    if (s == null || s === '') return 0;
    var n = Number(s);
    return isFinite(n) ? n : 0;
  }

  function rowToEntry(row) {
    var entry = {
      id: row.id,
      name: row.name,
      category: row.category,
      u: num(row.u),
      cost: num(row.cost_usd),
      watts: num(row.watts),
      bwUpBps: num(row.bw_up_bps),
      bwDownBps: num(row.bw_down_bps),
      abilities: row.abilities ? row.abilities.split('|').filter(Boolean) : [],
      layers: row.layers ? row.layers.split('|').filter(Boolean) : ['rack']
    };
    if (row.vm_capacity)         entry.vmCapacity       = num(row.vm_capacity);
    if (row.gpu_count)           entry.gpuCount         = num(row.gpu_count);
    if (row.storage_tb)          entry.storageTB        = num(row.storage_tb);
    if (row.plug_style)          entry.plugStyle        = row.plug_style;
    if (row.runtime_min_at_load) entry.runtimeMinAtLoad = num(row.runtime_min_at_load);
    if (row.vendor)              entry.vendor           = row.vendor;
    if (row.model)               entry.model            = row.model;
    if (row.cfm)                 entry.cfm              = num(row.cfm);
    if (row.supply_temp_f)       entry.supplyTempF      = num(row.supply_temp_f);
    // E16: cooling entries split into supply diffusers (default) and hot-aisle
    // returns. Only meaningful for category `cooling`; everything else omits it.
    if (row.category === 'cooling') entry.role = (row.role === 'return') ? 'return' : 'supply';
    if (row.rent_usd_mo)         entry.rentUsdMo        = num(row.rent_usd_mo);   // E12: monthly lease rate
    // CFG3: a rack frame's or in-row cooler's footprint in inches.
    if (row.width_in)            entry.widthIn          = num(row.width_in);
    if (row.depth_in)            entry.depthIn          = num(row.depth_in);
    return entry;
  }

  // CFG3: the floor is a grid of 1 inch tiles, so every position and size
  // below is in inches. A rack or in-row cooler takes its catalog entry's
  // `widthIn` by `depthIn` (the defaults when the entry has none), plus
  // REAR_CLEAR_IN behind it as part of its footprint, kept clear for its
  // exhaust; a floor or ceiling cooling unit and an ISP box are 2 ft
  // squares; a door is 36 in wide. The heat field runs on a coarser grid of
  // HEAT_CELL_IN tiles (engine.coarseRoom).
  var GEOM = {
    TILE_IN: 1,
    REAR_CLEAR_IN: 12,
    RACK_W_IN: 24, RACK_D_IN: 36,
    INROW_W_IN: 12, INROW_D_IN: 36,
    COOL_IN: 24,
    UPLINK_IN: 24,
    SITE_IN: 8,
    DOOR_IN: 36,
    HEAT_CELL_IN: 12
  };
  // A rack frame's (or, with `inrow`, an in-row cooler's) size from its
  // catalog entry: { w, d } in inches.
  function sizeOf(entry, inrow) {
    var w = inrow ? GEOM.INROW_W_IN : GEOM.RACK_W_IN, d = inrow ? GEOM.INROW_D_IN : GEOM.RACK_D_IN;
    if (entry && entry.widthIn > 0) w = Math.round(entry.widthIn);
    if (entry && entry.depthIn > 0) d = Math.round(entry.depthIn);
    return { w: w, d: d };
  }
  // A rack frame model's size by id. A copy in the custom catalog made
  // before CFG3 has no size, so the shipped entry's is used then.
  function rackSizeOf(cid, customCatalog) {
    var e = getEntry(cid, customCatalog);
    if (e && !(e.widthIn > 0)) { var b = getEntry(cid); if (b && b.widthIn > 0) e = b; }
    return sizeOf(e, false);
  }

  function replaceArray(target, src) {
    target.length = 0;
    for (var i = 0; i < src.length; i++) target.push(src[i]);
  }

  var loadListeners = [];
  function onCatalogLoad(fn) { if (typeof fn === 'function') loadListeners.push(fn); }
  function fireLoad(info) {
    for (var i = 0; i < loadListeners.length; i++) {
      try { loadListeners[i](info); } catch (e) { /* swallow */ }
    }
  }

  // Fetch files/catalog.csv and fill BUILTIN + EXTENDED in place.
  // Returns a promise resolving to `{defaults, extended}` counts, or
  // `null` on failure. app.js treats a null result as fatal (boot error)
  // since there is no embedded catalog to fall back to.
  function loadCsvCatalog() {
    if (typeof fetch !== 'function') return Promise.resolve(null);
    return fetch('files/catalog.csv', { cache: 'no-cache' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      })
      .then(function (text) {
        var rows = parseCsv(text);
        var defaults = [], extended = [];
        for (var i = 0; i < rows.length; i++) {
          var row = rows[i];
          if (!row.id) continue;
          var entry = rowToEntry(row);
          if (row.tier === 'extended') extended.push(entry);
          else defaults.push(entry);
        }
        if (defaults.length) {
          replaceArray(BUILTIN_CATALOG, defaults);
          BUILTIN_INDEX = indexCatalog(BUILTIN_CATALOG);
        }
        replaceArray(EXTENDED_CATALOG, extended);
        var info = { defaults: defaults.length, extended: extended.length };
        fireLoad(info);
        return info;
      })
      .catch(function (err) {
        // Offline / missing CSV / server error. No fallback - app.js will
        // render a boot error.
        if (typeof console !== 'undefined' && console.warn) {
          console.warn('[hotrack] catalog.csv load failed (' +
            (err && err.message ? err.message : 'unknown') + ').');
        }
        return null;
      });
  }

  // ── catalog API ──────────────────────────────────────────────────

  // Merges built-in + extended (optional) + custom into a single list.
  // Custom wins on id collision; extended sits between custom and built-in.
  // `opts.includeExtended` (default false) gates whether the vendor
  // catalog shows up in the palette; even when false, `getEntry` still
  // resolves extended ids so shared codes that reference them still work.
  function mergeCatalog(builtin, custom, opts) {
    var includeExtended = !!(opts && opts.includeExtended);
    var out = [];
    var seen = Object.create(null);
    var i;
    if (custom) {
      for (i = 0; i < custom.length; i++) {
        if (!custom[i] || !custom[i].id) continue;
        if (seen[custom[i].id]) continue;
        out.push(custom[i]); seen[custom[i].id] = true;
      }
    }
    if (includeExtended) {
      for (i = 0; i < EXTENDED_CATALOG.length; i++) {
        if (seen[EXTENDED_CATALOG[i].id]) continue;
        out.push(EXTENDED_CATALOG[i]); seen[EXTENDED_CATALOG[i].id] = true;
      }
    }
    for (i = 0; i < builtin.length; i++) {
      if (seen[builtin[i].id]) continue;
      out.push(builtin[i]); seen[builtin[i].id] = true;
    }
    return out;
  }

  // Look up by id. customCatalog is the per-build custom list (optional).
  // Falls through to the extended catalog so placed devices from
  // shared codes resolve regardless of the user's "Extended Catalog" toggle.
  function getEntry(id, customCatalog) {
    if (!id) return null;
    if (customCatalog) {
      for (var i = 0; i < customCatalog.length; i++) {
        if (customCatalog[i] && customCatalog[i].id === id) {
          return customCatalog[i];
        }
      }
    }
    var bi = BUILTIN_INDEX[id];
    if (bi) return bi;
    for (var j = 0; j < EXTENDED_CATALOG.length; j++) {
      if (EXTENDED_CATALOG[j].id === id) return EXTENDED_CATALOG[j];
    }
    // Back-compat: the ISP-connection entries were renamed uplink-* -> isp-*
    // (N8). A share code saved before the rename can still carry uplink-10g
    // etc.; resolve it to the new id so old links/devices don't go blank.
    var m = /^uplink-(\d+g)$/.exec(id);
    if (m) return getEntry('isp-' + m[1], customCatalog);
    return null;
  }

  // ── UI9/3D5 device-face spec (distilled from reference/device-faces.md S5) ──
  //
  // Per-entry FRONT-face geometry - the real port / drive-bay / outlet
  // counts a renderer lays out, instead of guessing. Pure + DOM-free so the
  // 2D (ui.renderDeviceFace) and 3D (threed.pushDeviceFace) faces draw to the
  // SAME numbers. A small per-id override map pins the vendor models the
  // generic rules would miss (the catalog is the source of truth, so these
  // ids are stable); everything else derives from category + U + name + bw.
  // Returns { kind, ... } keyed by category.

  var SWITCH_FACE = {            // host port count + uplink bank (reference S5)
    'cisco-c9300-48p':        { ports: 48, uplink: 4,  portType: 'rj45' },
    'cisco-n9k-c93180yc-fx3': { ports: 48, uplink: 6,  portType: 'sfp28' },
    'arista-7050sx3-48yc12':  { ports: 48, uplink: 12, portType: 'sfp+' },
    'juniper-qfx5120-48y':    { ports: 48, uplink: 8,  portType: 'sfp28' },
    'arista-7060cx-32s':      { ports: 32, uplink: 0,  portType: 'qsfp28' },
    // SC13: the UniFi switches in ECT's controller, and the Netgate 8200
    // firewall (4 x 2.5 GbE and 2 x 1 GbE combo, 2 x 10G SFP+).
    'ui-ecs-48-poe':          { ports: 48, uplink: 4,  portType: 'rj45' },
    'ui-usw-pro-48':          { ports: 48, uplink: 4,  portType: 'rj45' },
    'ui-usw-pro-24':          { ports: 24, uplink: 2,  portType: 'rj45' },
    'ui-usw-pro-xg-10-poe':   { ports: 10, uplink: 2,  portType: 'rj45' },
    'ui-usw-pro-max-16':      { ports: 16, uplink: 2,  portType: 'rj45' },
    'ui-usw-pro-max-16-poe':  { ports: 16, uplink: 2,  portType: 'rj45' },
    'netgate-8200-max':       { ports: 6,  uplink: 2,  portType: 'rj45' }
  };
  var SERVER_BAYS = {            // SFF front drive bays
    'dell-poweredge-r650': 10, 'dell-poweredge-r660': 10,
    'hpe-proliant-dl360-gen11': 8, 'lenovo-thinksystem-sr630-v3': 10,
    'supermicro-1029u-tn10rt': 10, 'dell-poweredge-r750': 24,
    'hpe-proliant-dl380-gen11': 24, 'dell-poweredge-r760xa': 8
  };
  var NAS_BAYS = {               // all-flash front bays (SFF/NVMe)
    'netapp-aff-c250': 24, 'pure-flasharray-x20-r3': 20,
    'dell-powerstore-500t': 25, 'qnap-ts-h2490fu': 24
  };

  function switchFaceSpec(e) {
    var ov = SWITCH_FACE[e.id];
    if (ov) return { ports: ov.ports, uplink: ov.uplink, portType: ov.portType };
    var m = (e.name || '').match(/(\d+)\s*-?\s*port/i);
    var bw = e.bwUpBps || 0;
    var ports = m ? parseInt(m[1], 10) : (bw >= 1e12 ? 32 : 48);
    // 1G access (rj45) / 10G (sfp+) / 100G spine (qsfp28) by aggregate bw
    var portType = (bw >= 1e12) ? 'qsfp28' : (bw >= 4e11 ? 'sfp+' : 'rj45');
    // a spine (uniform QSFP) has no separate uplink bank; access has a few
    var uplink = (portType === 'qsfp28') ? 0 : 4;
    return { ports: ports, uplink: uplink, portType: portType };
  }

  function faceSpec(e) {
    if (!e || !e.category) return { kind: 'bar' };
    var u = Math.max(1, e.u || 1);
    switch (e.category) {
      case 'switch':
      case 'firewall':          // SC13: a firewall's front is a row of ports too
        var s = switchFaceSpec(e);
        return { kind: 'switch', ports: s.ports, uplink: s.uplink, portType: s.portType };
      case 'server':
        return { kind: 'server', bays: SERVER_BAYS[e.id] || (u <= 1 ? 8 : 12) };
      case 'gpu':
        return { kind: 'gpu', gpu: e.gpuCount || 2,
                 nvme: ((e.gpuCount || 0) >= 8 || u >= 6) ? 8 : 4, intake: true };
      case 'nas':
        var nb = NAS_BAYS[e.id];
        return { kind: 'nas',
                 bays: (nb != null) ? nb : (u >= 4 ? 24 : (u === 3 ? 16 : 12)) };
      case 'ups': return { kind: 'ups' };
      case 'pdu': return { kind: 'pdu', outlets: 12 };
      case 'cablemgmt': return { kind: 'cablemgmt', vertical: (e.abilities || []).indexOf('vertical') >= 0 };
      default:    return { kind: 'bar' };
    }
  }

  // ── UI13/UI17 rear-face spec (the power side) ─────────────────────────
  // Distilled from reference/device-faces.md S4-5: per-class PSU-inlet counts +
  // UPS/PDU output-receptacle banks. Pure + DOM-free so the 2D
  // (ui.renderDeviceRearFace) and 3D rear faces draw to the SAME numbers.
  // `kind` selects the renderer; counts are the receptacle/inlet glyphs to lay.
  function rearSpec(e) {
    if (!e || !e.category) return { kind: 'blank' };
    var u = Math.max(1, e.u || 1);
    switch (e.category) {
      // `data` (UI17) is the rear DATA side the renderers draw alongside the
      // PSU inlets: embedded NICs (count + media), an OCP slot, a dedicated
      // BMC/mgmt port (iDRAC/iLO/XCC), HA controllers, an SNMP card. Counts
      // follow device-faces.md S3+S5's dominant per-class pattern.
      case 'server': return { kind: 'psu', psus: 2, form: 'c14',
                              data: { nics: (u >= 2 ? 4 : 2), nicType: 'rj45', ocp: u >= 2, mgmt: true } };
      case 'switch': return { kind: 'psu', psus: 2, form: 'c14', fans: 3 };   // ToR: rear is power + airflow only
      case 'firewall': return { kind: 'psu', psus: 1, form: 'c14', fans: 1 };
      case 'gpu':    return { kind: 'psu', psus: ((e.gpuCount || 0) >= 8 || u >= 6) ? 6 : (u >= 4 ? 4 : 2), form: 'c20',
                              data: { nics: (u >= 4 ? 8 : 4), nicType: 'qsfp', mgmt: true } };
      case 'nas':    return { kind: 'psu', psus: 2, form: 'c14', ctrls: 2,
                              data: { nics: 2, nicType: 'sfp28', host: 2, mgmt: true, perCtrl: true } };
      case 'ups':    return { kind: 'ups', c13: (u >= 6 ? 10 : (u >= 3 ? 8 : 6)), c19: (u >= 6 ? 4 : (u >= 3 ? 2 : 1)), input: e.plugStyle || '',
                              data: { mgmt: true } };   // SNMP / network card slot
      case 'pdu':    return pduRearSpec(e, u);
      default:       return { kind: 'blank' };
    }
  }
  function pduRearSpec(e, u) {
    var n = (e.name || '') + ' ' + (e.model || '');
    // metered / switched / intelligent models carry an LCD + per-outlet relays.
    var lcd = /meter|switch|intellig|managed|px3|ap89|epdu/i.test(n);
    if (u >= 1) return { kind: 'pdu', c13: 12, c19: 0, input: e.plugStyle || '', horiz: true, lcd: lcd };
    var c13 = 21, c19 = 3;                                 // default 0U 30A strip
    if (/raritan|px3|5470/i.test(n)) { c13 = 36; c19 = 6; }
    else if (/eaton|epdu|60309/i.test(n)) { c13 = 20; c19 = 4; }
    return { kind: 'pdu', c13: c13, c19: c19, input: e.plugStyle || '', horiz: false, lcd: lcd };
  }

  // R7: a PDU's rated input, read from its name ("30A 208V") or, failing
  // that, its plug: NEMA L6-30 is 30 A at 208 V, 5-20 or L5-20 is 20 A at
  // 120 V, IEC 60309 32A is 32 A at 230 V. Three-phase plugs (L15, L21, L22)
  // carry the square root of 3 more. `watts` is the continuous load the
  // electrical code allows on the circuit: 80% of amps x volts. null when
  // neither the name nor the plug gives a rating.
  var NEMA_VOLTS = { 5: 120, 6: 208, 14: 240, 15: 208, 21: 208, 22: 400 };
  var NEMA_3PH = { 15: 1, 21: 1, 22: 1 };
  function pduRating(e) {
    if (!e || e.category !== 'pdu') return null;
    var n = (e.name || '') + ' ' + (e.model || '');
    var plug = String(e.plugStyle || '').toUpperCase();
    var amps = 0, volts = 0, phase3 = false, m;
    if ((m = /60309\D*?(\d+)\s*A/.exec(plug))) { amps = +m[1]; volts = 230; }
    else if ((m = /(?:NEMA\s*)?\b(L?)(\d{1,2})-(\d{2})/.exec(plug))) {
      var cfg = +m[2];
      amps = +m[3];
      volts = NEMA_VOLTS[cfg] || 0;
      phase3 = !!NEMA_3PH[cfg];
    }
    if ((m = /\b(\d+(?:\.\d+)?)\s*A\b/.exec(n))) amps = +m[1];
    if ((m = /\b(\d{3})\s*V\b/i.exec(n))) volts = +m[1];
    if (!(amps > 0) || !(volts > 0)) return null;
    var va = amps * volts * (phase3 ? Math.sqrt(3) : 1);
    return { amps: amps, volts: volts, phase3: phase3, va: Math.round(va), watts: Math.round(va * 0.8) };
  }

  // Pretty BTU = watts * 3.412 unless overridden.
  function btuOf(entry) {
    if (!entry) return 0;
    if (typeof entry.btu === 'number') return entry.btu;
    return (entry.watts || 0) * 3.412;
  }

  // E12: monthly lease rate for a device. An explicit `rentUsdMo` (from the
  // catalog or a per-device edit) wins; otherwise derive it from the purchase
  // price as a ~36-month operating lease with light financing. This is only a
  // fallback - the catalog ships an explicit rent_usd_mo for every row.
  function rentOf(entry) {
    if (!entry) return 0;
    if (typeof entry.rentUsdMo === 'number') return entry.rentUsdMo;
    return Math.round((entry.cost || 0) * 1.05 / 36);
  }

  // E12: the marginal price of adding ONE more of an option (a GPU or a TB of
  // storage) - both its one-time purchase $ and its monthly lease $. Explicit
  // per-device overrides (gpuUnitUsd/gpuUnitRentMo/storageTbUsd/storageTbRentMo)
  // win; otherwise a sensible flat default (lease derived as a ~36-mo lease).
  // Editing the count by N applies N x this to the device's cost + rentUsdMo;
  // a unit price of 0 = a free/donated option.
  var OPTION_UNIT_USD = { gpu: 7500, storage: 125 };
  function optionUnit(entry, kind) {
    entry = entry || {};
    var usd, rent;
    if (kind === 'gpu') {
      usd  = (entry.gpuUnitUsd    != null) ? entry.gpuUnitUsd    : OPTION_UNIT_USD.gpu;
      rent = (entry.gpuUnitRentMo != null) ? entry.gpuUnitRentMo : Math.round(usd * 1.05 / 36);
    } else {
      usd  = (entry.storageTbUsd     != null) ? entry.storageTbUsd     : OPTION_UNIT_USD.storage;
      rent = (entry.storageTbRentMo  != null) ? entry.storageTbRentMo  : Math.round(usd * 1.05 / 36);
    }
    return { usd: usd, rentMo: rent };
  }

  // W2: wall types. Interior walls (W1) and the four outer walls each have
  // one. `costPerFt` is the build price per linear foot of wall, about 10 ft
  // tall. The room's own outer drywall is already there, so it's free; any
  // other outer type, and every interior wall, is priced. The heat field
  // reads the last three:
  //   pass  share of the air on the far side that mixes through (0 solid, 1 open)
  //   leak  share of the heat against an OUTER wall that escapes the room
  //   trap  how much the wall holds heat in the tiles beside it (1 = drywall)
  var WALL_TYPES = {
    drywall: { id: 'drywall', name: 'Drywall', costPerFt: 60,  pass: 0,   leak: 0,   trap: 1,
               blurb: 'Stops air. The cheap default.' },
    block:   { id: 'block',   name: 'Block',   costPerFt: 120, pass: 0,   leak: 0,   trap: 1,
               blurb: 'Concrete block. Stops air like drywall, costs twice as much, and holds up to fire and forced entry.' },
    glass:   { id: 'glass',   name: 'Glass',   costPerFt: 300, pass: 0.1, leak: 0.1, trap: 0.5,
               blurb: 'Lets people see in. Stops air, but passes some heat through.' },
    cage:    { id: 'cage',    name: 'Cage',    costPerFt: 50,  pass: 1,   leak: 0.5, trap: 0,
               blurb: 'Wire mesh. Locks people out but lets air straight through.' }
  };
  var WALL_TYPE_IDS = ['drywall', 'block', 'glass', 'cage'];

  NS.data = {
    CATEGORIES: CATEGORIES,
    WALL_TYPES: WALL_TYPES,
    WALL_TYPE_IDS: WALL_TYPE_IDS,
    GEOM: GEOM,                 // CFG3: inch sizes
    sizeOf: sizeOf,
    rackSizeOf: rackSizeOf,
    BUILTIN_CATALOG: BUILTIN_CATALOG,
    EXTENDED_CATALOG: EXTENDED_CATALOG,
    mergeCatalog: mergeCatalog,
    getEntry: getEntry,
    faceSpec: faceSpec,
    rearSpec: rearSpec,
    pduRating: pduRating,            // R7: a PDU's amps, volts and 80% continuous watts
    btuOf: btuOf,
    rentOf: rentOf,
    optionUnit: optionUnit,
    isBuiltin: isBuiltin,
    loadCsvCatalog: loadCsvCatalog,
    onCatalogLoad: onCatalogLoad
  };
})(window.Hotrack = window.Hotrack || {});
