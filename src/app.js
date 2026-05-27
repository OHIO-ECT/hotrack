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
})(window.Hotrack = window.Hotrack || {});
