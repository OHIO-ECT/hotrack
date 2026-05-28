/*
 * Hotrack scenario library.
 *
 * Each scenario carries three plain CSV columns of metadata (category,
 * name, description) plus an opaque LZ-compressed state_code - the same
 * format produced by the Generate URL/Load State modal. The code
 * carries everything the student sees: room dims, pre-placed racks /
 * devices, custom catalog, and `state.scenario = { id, title, brief,
 * goalText, locked }`. The description column is faculty-facing prose
 * about the scenario's teaching purpose and is NOT in the state code.
 *
 * Source of truth: files/scenarios.csv (Excel-editable, HTTP only). The
 * runtime fetches it at boot and fills LIBRARY in place. There is no
 * embedded fallback; if the fetch fails the scenario library is simply
 * empty (the app still works - scenarios are optional). Each row's
 * state_code is an LZ-compressed state produced by the Generate URL/Load
 * State modal and carries everything: room dims, pre-placed racks,
 * custom catalog, and state.scenario = { id, title, brief, goalText,
 * locked }.
 *
 * Column vocabulary mirrors `w:\ene\files\demos.csv`: Templates /
 * Introductory / Basic / Advanced / Complex.
 */
(function (NS) {
  'use strict';

  var LIBRARY = [];   // filled from files/scenarios.csv at boot

  var CATEGORY_ORDER = ['Templates', 'Introductory', 'Basic', 'Advanced', 'Complex'];

  function getMeta(name) {
    if (name == null) return null;
    var lc = String(name).toLowerCase();
    for (var i = 0; i < LIBRARY.length; i++) {
      // Case-insensitive: existing state codes carry `state.scenario.id`
      // as the lowercase slug ("budget-lab") while the CSV may store
      // names title-cased ("Budget-Lab"). Both resolve to the same row.
      if (String(LIBRARY[i].name).toLowerCase() === lc) return LIBRARY[i];
    }
    return null;
  }

  // The title shown in the scenario flyout. Decoding the state_code is
  // cheap (it's an LZ-string + JSON.parse), and the title rides inside
  // state.scenario, so we get the label without a second metadata column.
  function titleFor(meta) {
    if (!meta || !meta.state_code) return '(untitled)';
    var cached = meta._title;
    if (cached != null) return cached;
    try {
      var res = NS.encoding.decode(meta.state_code);
      if (res.ok && res.payload && res.payload.s && res.payload.s.sc) {
        cached = res.payload.s.sc.title || meta.name;
      } else {
        cached = meta.name;
      }
    } catch (e) {
      cached = meta.name;
    }
    meta._title = cached;
    return cached;
  }

  // Decode the scenario's state_code into a fresh room state. The
  // locked constraints, title, brief, goalText, and scenario.id all
  // ride inside the code, so the returned state is drop-in for
  // NS.ui.setState.
  function loadScenario(name) {
    var meta = getMeta(name);
    if (!meta || !meta.state_code) return null;
    var res = NS.encoding.decode(meta.state_code);
    if (!res.ok) {
      if (typeof console !== 'undefined' && console.warn) {
        console.warn('[hotrack] scenario "' + name + '" decode failed: ' + res.message);
      }
      return null;
    }
    return NS.encoding.rehydrate(res.payload);
  }

  // ── CSV loader ─────────────────────────────────────────────────────

  // Quote-aware CSV parser. Cells may be wrapped in double-quotes to
  // protect commas and newlines; inside a quoted cell, `""` escapes a
  // single double-quote. Mirrors ENE's demos.csv conventions.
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
    if (cell.length || row.length) { row.push(cell); rows.push(row); }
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

  function rowToScenario(row) {
    if (!row.name || !row.state_code) return null;
    return {
      category:    row.category || 'Other',
      name:        row.name,
      description: row.description || '',
      notes:       row.notes || '',
      state_code:  row.state_code.trim()
    };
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
    CATEGORY_ORDER: CATEGORY_ORDER,
    getMeta: getMeta,
    titleFor: titleFor,
    loadScenario: loadScenario,
    loadCsvScenarios: loadCsvScenarios,
    onScenarioLoad: onScenarioLoad,
    parseCsv: parseCsv
  };
})(window.Hotrack = window.Hotrack || {});
