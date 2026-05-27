/*
 * Hotrack boot.
 *
 * Order matters:
 *   1. menu.init()  ── Firefox-resets THEME/HIVIS keys only (never #hash),
 *                       applies theme + hi-vis from localStorage if present.
 *   2. encoding.applyHashIfPresent()  ── if the URL has a code in #fragment,
 *                       decode + rehydrate; otherwise start from an empty room.
 *   3. ui.mount()    ── paint the three-pane app and wire pointer handlers.
 *   4. Self-check    ── encode → decode → compare so default-elision bugs
 *                       surface in the console early.
 */
(function (NS) {
  'use strict';

  // 1. menu chrome (also: Firefox preference reset)
  NS.menu.init();

  // 2. initial state
  var fromHash = NS.encoding.applyHashIfPresent();
  var initial  = fromHash || NS.room.createRoom();

  // 3. mount UI
  NS.ui.mount(document.getElementById('hr-app'), initial, {
    room: NS.room,
    engine: NS.engine,
    encoding: NS.encoding,
    scenarios: NS.scenarios,
    data: NS.data
  });

  // 4. roundtrip self-check (dev aid; warns in console on mismatch)
  if (initial && initial.racks) NS.encoding.selfCheck(initial);

  // 5. Fetch the canonical catalog from files/catalog.csv (HTTP only).
  // On success the palette re-renders via the onCatalogLoad subscription
  // wired in ui.mount; on failure (file:// CORS, no network) we keep the
  // embedded default-tier fallback. Boot doesn't await this so first
  // paint stays fast.
  if (NS.data && NS.data.loadCsvCatalog) NS.data.loadCsvCatalog();

  // 6. Fetch files/scenarios.csv (HTTP only). On success the scenario
  // flyout re-renders via onScenarioLoad in menu.init; on failure the
  // embedded LIBRARY fallback stays in effect.
  if (NS.scenarios && NS.scenarios.loadCsvScenarios) NS.scenarios.loadCsvScenarios();
})(window.Hotrack = window.Hotrack || {});
