/*
 * Hotrack catalog: device categories and the equipment list.
 *
 * Architecture: `files/catalog.csv` is the canonical source. The runtime
 * fetches it at boot (HTTP - the primary deployment is
 * https://www.its.ohio.edu/tools/hotrack). On success the parsed CSV
 * replaces both BUILTIN_CATALOG (default tier) and EXTENDED_CATALOG
 * (vendor tier) in place. Subscribers registered via onCatalogLoad get
 * a callback so they can re-render.
 *
 * If the fetch fails (file:// CORS, offline, missing CSV) the embedded
 * default-tier BUILTIN_CATALOG below stays in effect and EXTENDED_CATALOG
 * remains empty. Default-tier-only is the graceful-degradation mode.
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
    'server', 'switch', 'nas', 'gpu', 'ups', 'pdu', 'cooling', 'uplink', 'other'
  ];

  // Default-tier embedded fallback (also overwritten by CSV at boot).
  // Numbers are educationally plausible, not vendor-exact.
  var BUILTIN_CATALOG = [
    // ── 1U servers ───────────────────────────────────────────────
    { id:'srv-1u-eco', name:'1U Eco Server', category:'server', u:1,
      cost:1800, watts:220, bwUpBps:1e10, bwDownBps:1e10,
      abilities:['compute','vm'], vmCapacity:8 },
    { id:'srv-1u-std', name:'1U Standard Server', category:'server', u:1,
      cost:3200, watts:350, bwUpBps:1e10, bwDownBps:1e10,
      abilities:['compute','vm','db'], vmCapacity:16 },
    { id:'srv-1u-hi',  name:'1U High-Density Server', category:'server', u:1,
      cost:5400, watts:550, bwUpBps:2.5e10, bwDownBps:2.5e10,
      abilities:['compute','vm','db'], vmCapacity:32 },

    // ── 2U servers ───────────────────────────────────────────────
    { id:'srv-2u-bal', name:'2U Balanced Server', category:'server', u:2,
      cost:4800, watts:480, bwUpBps:2.5e10, bwDownBps:2.5e10,
      abilities:['compute','vm','db'], vmCapacity:28 },
    { id:'srv-2u-db',  name:'2U DB Server', category:'server', u:2,
      cost:7200, watts:620, bwUpBps:2.5e10, bwDownBps:2.5e10,
      abilities:['compute','db'], vmCapacity:0 },

    // ── GPU boxes ────────────────────────────────────────────────
    { id:'gpu-2u-2x', name:'2U GPU Box (2x)', category:'gpu', u:2,
      cost:14000, watts:1100, bwUpBps:2.5e10, bwDownBps:2.5e10,
      abilities:['gpu','compute'], gpuCount:2 },
    { id:'gpu-4u-4x', name:'4U GPU Pod (4x)', category:'gpu', u:4,
      cost:32000, watts:2400, bwUpBps:1e11, bwDownBps:1e11,
      abilities:['gpu','compute'], gpuCount:4 },
    { id:'gpu-4u-8x', name:'4U GPU Pod (8x)', category:'gpu', u:4,
      cost:62000, watts:4200, bwUpBps:1e11, bwDownBps:1e11,
      abilities:['gpu','compute'], gpuCount:8 },

    // ── NAS / storage ────────────────────────────────────────────
    { id:'nas-2u-24t', name:'2U NAS 24 TB', category:'nas', u:2,
      cost:3600, watts:280, bwUpBps:1e10, bwDownBps:1e10,
      abilities:['nas'], storageTB:24 },
    { id:'nas-3u-72t', name:'3U NAS 72 TB', category:'nas', u:3,
      cost:7800, watts:420, bwUpBps:2.5e10, bwDownBps:2.5e10,
      abilities:['nas'], storageTB:72 },
    { id:'nas-4u-144t',name:'4U NAS 144 TB', category:'nas', u:4,
      cost:14400, watts:620, bwUpBps:2.5e10, bwDownBps:2.5e10,
      abilities:['nas'], storageTB:144 },

    // ── Switches / network ───────────────────────────────────────
    { id:'sw-1u-1g-48', name:'1U Switch 48-port 1G', category:'switch', u:1,
      cost:1600, watts:120, bwUpBps:4.8e10, bwDownBps:4.8e10,
      abilities:['network','switch'] },
    { id:'sw-1u-10g-48',name:'1U Switch 48-port 10G', category:'switch', u:1,
      cost:6400, watts:260, bwUpBps:4.8e11, bwDownBps:4.8e11,
      abilities:['network','switch'] },
    { id:'sw-2u-100g-32',name:'2U Spine 32-port 100G', category:'switch', u:2,
      cost:24000, watts:520, bwUpBps:3.2e12, bwDownBps:3.2e12,
      abilities:['network','switch'] },

    // ── UPS ──────────────────────────────────────────────────────
    { id:'ups-2u-3k',  name:'2U UPS 3 kVA', category:'ups', u:2,
      cost:1800, watts:40, bwUpBps:0, bwDownBps:0,
      abilities:['ups'], runtimeMinAtLoad:8 },
    { id:'ups-3u-6k',  name:'3U UPS 6 kVA', category:'ups', u:3,
      cost:3400, watts:60, bwUpBps:0, bwDownBps:0,
      abilities:['ups'], runtimeMinAtLoad:10 },
    { id:'ups-6u-10k', name:'6U UPS 10 kVA', category:'ups', u:6,
      cost:6200, watts:90, bwUpBps:0, bwDownBps:0,
      abilities:['ups'], runtimeMinAtLoad:15 },

    // ── PDU ──────────────────────────────────────────────────────
    { id:'pdu-0u-30a', name:'Zero-U PDU 30A', category:'pdu', u:0,
      cost:480, watts:10, bwUpBps:0, bwDownBps:0,
      abilities:[], plugStyle:'NEMA L6-30' },
    { id:'pdu-1u-mtr', name:'1U Metered PDU', category:'pdu', u:1,
      cost:720, watts:15, bwUpBps:0, bwDownBps:0,
      abilities:[], plugStyle:'NEMA L6-30' },

    // ── Floor diffusers (floor layer) ────────────────────────────
    { id:'cool-floor-perf25', name:'Perforated Floor Tile (25% open)', category:'cooling', u:0,
      cost:350, watts:0, bwUpBps:0, bwDownBps:0,
      abilities:['cooling'], cfm:250, supplyTempF:65, layers:['floor'] },
    { id:'cool-floor-perf56', name:'Perforated Floor Tile (56% open)', category:'cooling', u:0,
      cost:600, watts:0, bwUpBps:0, bwDownBps:0,
      abilities:['cooling'], cfm:500, supplyTempF:65, layers:['floor'] },
    { id:'cool-floor-grate', name:'High-Flow Floor Grate', category:'cooling', u:0,
      cost:900, watts:0, bwUpBps:0, bwDownBps:0,
      abilities:['cooling'], cfm:900, supplyTempF:65, layers:['floor'] },
    { id:'cool-floor-fan', name:'Active Fan Floor Tile', category:'cooling', u:0,
      cost:2800, watts:180, bwUpBps:0, bwDownBps:0,
      abilities:['cooling'], cfm:1500, supplyTempF:64, layers:['floor'] },

    // ── Overhead diffusers (overhead layer) ──────────────────────
    { id:'cool-oh-compact', name:'Compact Ceiling Diffuser', category:'cooling', u:0,
      cost:1800, watts:200, bwUpBps:0, bwDownBps:0,
      abilities:['cooling'], cfm:400, supplyTempF:65, layers:['overhead'] },
    { id:'cool-oh-std', name:'Standard Ceiling Diffuser', category:'cooling', u:0,
      cost:3000, watts:300, bwUpBps:0, bwDownBps:0,
      abilities:['cooling'], cfm:600, supplyTempF:65, layers:['overhead'] },
    { id:'cool-oh-hicap', name:'High-Capacity Ceiling Diffuser', category:'cooling', u:0,
      cost:4800, watts:450, bwUpBps:0, bwDownBps:0,
      abilities:['cooling'], cfm:1000, supplyTempF:64, layers:['overhead'] },
    { id:'cool-oh-inrow', name:'In-Row Overhead Cooler', category:'cooling', u:0,
      cost:8500, watts:700, bwUpBps:0, bwDownBps:0,
      abilities:['cooling'], cfm:1600, supplyTempF:62, layers:['overhead'] },

    // ── Uplinks (connections layer) ──────────────────────────────
    { id:'uplink-10g', name:'10G Uplink', category:'uplink', u:0,
      cost:1200, watts:30, bwUpBps:1e10, bwDownBps:1e10,
      abilities:['network','uplink'], layers:['connections'] },
    { id:'uplink-40g', name:'40G Uplink', category:'uplink', u:0,
      cost:3500, watts:60, bwUpBps:4e10, bwDownBps:4e10,
      abilities:['network','uplink'], layers:['connections'] },
    { id:'uplink-100g', name:'100G Uplink', category:'uplink', u:0,
      cost:7500, watts:90, bwUpBps:1e11, bwDownBps:1e11,
      abilities:['network','uplink'], layers:['connections'] },
    { id:'uplink-400g', name:'400G Uplink', category:'uplink', u:0,
      cost:22000, watts:160, bwUpBps:4e11, bwDownBps:4e11,
      abilities:['network','uplink'], layers:['connections'] }
  ];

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
    return entry;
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

  // Fetch files/catalog.csv and replace BUILTIN + EXTENDED in place.
  // Returns a promise resolving to `{defaults, extended}` counts, or
  // `null` on failure (the embedded fallback remains in effect).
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
        // file:// CORS, offline, missing CSV - keep the embedded fallback.
        if (typeof console !== 'undefined' && console.warn) {
          console.warn('[hotrack] catalog.csv load failed (' +
            (err && err.message ? err.message : 'unknown') +
            ') - using embedded default-tier fallback.');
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
    return null;
  }

  // Pretty BTU = watts * 3.412 unless overridden.
  function btuOf(entry) {
    if (!entry) return 0;
    if (typeof entry.btu === 'number') return entry.btu;
    return (entry.watts || 0) * 3.412;
  }

  NS.data = {
    CATEGORIES: CATEGORIES,
    BUILTIN_CATALOG: BUILTIN_CATALOG,
    EXTENDED_CATALOG: EXTENDED_CATALOG,
    mergeCatalog: mergeCatalog,
    getEntry: getEntry,
    btuOf: btuOf,
    isBuiltin: isBuiltin,
    loadCsvCatalog: loadCsvCatalog,
    onCatalogLoad: onCatalogLoad
  };
})(window.Hotrack = window.Hotrack || {});
