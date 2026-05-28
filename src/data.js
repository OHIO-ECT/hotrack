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
    'server', 'switch', 'nas', 'gpu', 'ups', 'pdu', 'cooling', 'uplink', 'other'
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
