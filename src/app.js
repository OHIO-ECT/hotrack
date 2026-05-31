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
 *   4. On catalog success ── decode any #fragment code (or empty room),
 *                       mount the UI, run the encode/decode self-check.
 *      On catalog failure ── render a boot error (there is no embedded
 *                       catalog fallback).
 */
(function (NS) {
  'use strict';

  function setBootMessage(cls, html) {
    var app = document.getElementById('hr-app');
    if (app) app.innerHTML = '<div class="' + cls + '" role="status">' + html + '</div>';
  }

  function mountApp() {
    var fromHash = NS.encoding.applyHashIfPresent();
    var initial  = fromHash || NS.room.createRoom();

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
