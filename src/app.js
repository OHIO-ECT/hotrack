/*
 * Hotrack boot (HTTP-only; file:// is no longer a supported target).
 *
 * The equipment catalog is the single source of truth in
 * files/catalog.csv, so it MUST load before the UI can render. Order:
 *   1. menu.init()  ── theme + hi-vis + Firefox pref reset + menu chrome.
 *                       Runs first so the loading/error screens are themed
 *                       and the scenario flyout re-renders via
 *                       onScenarioLoad once scenarios.csv arrives.
 *   2. Show a loading state in #hr-app.
 *   3. Fetch files/catalog.csv (required) + files/scenarios.csv (optional).
 *   4. On catalog success ── the build this tab saved before a reload
 *                       (when it grew from the same #fragment), else any
 *                       #fragment code, else an empty room; mount the UI,
 *                       run the encode/decode self-check.
 *      On catalog failure ── render a boot error (there is no embedded
 *                       catalog fallback).
 */
(function (NS) {
  'use strict';

  function setBootMessage(cls, html) {
    var app = document.getElementById('hr-app');
    if (app) app.innerHTML = '<div class="' + cls + '" role="status">' + html + '</div>';
  }

  // UI36: the build in this tab survives a reload, Ctrl+Shift+R included,
  // so new code loads under the same scenario. It is saved per tab in
  // sessionStorage as a share code, with the URL #fragment it grew from
  // (encoding.buildHash, not whatever the address bar says by then): a
  // reload of that same URL brings the saved build back, while a different
  // share code in the URL wins. A new tab starts as before.
  var SESSION_KEY = 'hotrack.session';

  function savedBuild() {
    try {
      var rec = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
      if (!rec || !rec.code || rec.hash !== (location.hash || '')) return null;
      var res = NS.encoding.decode(rec.code);
      return res.ok ? NS.encoding.rehydrate(res.payload) : null;
    } catch (e) { return null; }
  }

  function saveBuild() {
    try {
      var st = NS.ui.getState();
      if (st) sessionStorage.setItem(SESSION_KEY, JSON.stringify({
        hash: NS.encoding.buildHash(), code: NS.encoding.encodePayload({}, st) }));
    } catch (e) { /* storage full or blocked: a reload starts fresh */ }
  }

  function keepBuildAcrossReloads() {
    var timer = null;
    NS.ui.onChange(function () {
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () { timer = null; saveBuild(); }, 400);
    });
    // The last change before a reload may still be waiting on the timer.
    window.addEventListener('pagehide', function () {
      if (timer) { clearTimeout(timer); timer = null; }
      saveBuild();
    });
  }

  function mountApp() {
    // The saved build first: it only comes back when it grew from the URL's
    // own #fragment (or there is none), so it is that link's latest state.
    var initial = savedBuild() || NS.encoding.applyHashIfPresent() || NS.room.createRoom();

    NS.ui.mount(document.getElementById('hr-app'), initial, {
      room: NS.room,
      engine: NS.engine,
      encoding: NS.encoding,
      scenarios: NS.scenarios,
      data: NS.data,
      faces: NS.faces
    });

    // U1: ?view (or ?ro) in the URL opens the build in the faculty read-only
    // viewer - append it to a student's share-code URL to grade without
    // risking an accidental edit. The flag is UI-local (never in the code).
    if (/[?&](view|ro)\b/i.test(location.search) && NS.ui.setViewOnly) {
      NS.ui.setViewOnly(true);
    }

    // roundtrip self-check (dev aid; warns in console on mismatch)
    if (initial && initial.racks) NS.encoding.selfCheck(initial);

    keepBuildAcrossReloads();
    saveBuild();
  }

  // 1. menu chrome (also: theme + Firefox preference reset)
  NS.menu.init();

  // 2. loading state while the catalog fetches
  setBootMessage('hr-boot-loading', 'Loading equipment catalog…');

  // 3. fetch the canonical CSVs (catalog required, scenarios optional)
  var catalogP   = (NS.data && NS.data.loadCsvCatalog)
    ? NS.data.loadCsvCatalog() : Promise.resolve(null);
  var scenariosP = (NS.scenarios && NS.scenarios.loadCsvScenarios)
    ? NS.scenarios.loadCsvScenarios() : Promise.resolve(null);

  // 4. mount once the catalog is in hand, or show a boot error
  Promise.all([catalogP, scenariosP]).then(function (res) {
    var cat = res[0];
    if (!cat || (!cat.defaults && !cat.extended)) {
      setBootMessage('hr-boot-error',
        '<h2>Couldn’t load the equipment catalog</h2>' +
        '<p>Hotrack needs <code>files/catalog.csv</code> to start, and that ' +
        'request failed - usually a network or server problem.</p>' +
        '<p>Reload the page once the connection is back.</p>');
      return;
    }
    mountApp();
  });
})(window.Hotrack = window.Hotrack || {});
