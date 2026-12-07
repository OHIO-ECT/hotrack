/*
 * Hotrack UI: three-pane DOM, palette, selection, drag/drop.
 *
 * Layout:
 *   top half          = overhead room (grid + heat canvas + rack svg + toolbar)
 *   lower-left        = rack elevation (front/back) for the selected rack
 *   lower-right       = details for selection (room/rack/device) or catalog filter
 *   left edge         = device palette (fades when not hovered)
 */
(function (NS) {
  'use strict';

  function $(id) { return document.getElementById(id); }

  // ── module state ──────────────────────────────────────────────────────

  var state = null;          // room state
  var ui = {
    selection: { kind: 'none' },          // {kind, rackId?, uStart?}
    rackView: 'front',                     // 'front' | 'back'
    armed: null,                           // 'add-rack' | null
    drag: null,                            // see startDrag()
    recomputeTimer: null,
    heatCache: null,
    lastFindings: [],
    lastSummary: null,
    zoom: 1,             // overhead room zoom (1 = fit-to-pane)
    cellPx: 3,           // pixels per inch (CFG3), updated by sizeHeatCanvas
    rackZoom: 1,         // rack elevation zoom (1 = fit-to-pane height)
    paletteQueue: [],    // UI6: shift-click queue [{cid, entry}, …]
    findingFilters: {},  // A1: { code: true } means "hide this code in the Issues list"
    connTool: null,      // N1: 'uplink' when the + Uplink placement tool is armed
    placeEntry: null,    // catalog id of the cooling/uplink variant armed for stamping
    wallType: 'drywall', // W2: the type the Draw Walls and Add Doors tools build
    viewOnly: false      // U1: faculty read-only viewer - palette hidden, drag/edit blocked
  };

  // CFG3: the floor's tile is 1 inch, so these are pixels per inch.
  var MIN_PX_IN = 0.5;
  var MAX_PX_IN = 10;
  var SCAN_IN = 6;           // CFG3: free-spot searches step this many inches
  // Per-U row height floor/ceiling for the rack elevation. Raised from
  // 6/32 so device name + watts text is legible at fit-zoom; the pane
  // scrolls (V18) when the taller rows overflow.
  var MIN_ROW_PX = 16;
  var MAX_ROW_PX = 48;

  // Equipment palette: pin + width persistence (sticky on every browser, UI37).
  var PAL_PIN_KEY   = 'hotrack.palettePinned';
  var PAL_WIDTH_KEY = 'hotrack.paletteW';
  var PAL_FILT_KEY  = 'hotrack.palFilter';
  var PAL_MIN_W = 160;
  var PAL_MAX_W = 800;
  var PAL_DEF_W = 280;

  // Search / sort / type filter (UI-local; not part of share-code state).
  var palFilter = { q: '', sort: null, sortDir: 'asc', type: null };

  var changeListeners = [];
  var deps = null;             // { room, engine, encoding, scenarios, data, faces }

  // ── element cache (populated on mount) ────────────────────────────────

  var els = {};

  // ── public API ────────────────────────────────────────────────────────

  function mount(root, initialState, depObj) {
    deps = depObj;
    state = initialState;

    buildSkeleton(root);
    cacheEls();
    wireEvents();
    renderAll();
    resetUndo();                                     // seed history with initial state

    // When the CSV catalog finishes loading (HTTP), re-render the palette
    // so newly-available vendor entries appear. On file:// the fetch fails
    // and this never fires; the embedded fallback stays in effect.
    if (deps.data && deps.data.onCatalogLoad) {
      deps.data.onCatalogLoad(function () { renderPalette(); });
    }
  }

  function applyState(newState) {
    var prevSel = ui.selection;
    state = newState;
    air.dirty = true;                 // E24: the Airflow layer's model is for the old build
    // Preserve the prior selection across undo/redo (and other restores)
    // when the target still exists. Without this, undoing a device move
    // strips the selection ring and the details pane snaps back to room
    // info, which reads as the focus jumping to the other lower pane.
    ui.selection = { kind: 'none' };
    // The floor always exists, so the Data Center Floor pane stays open (F26).
    if (prevSel && prevSel.kind === 'floor') ui.selection = { kind: 'floor' };
    if (prevSel && prevSel.rackId) {
      var keep = deps.room.findRack(newState, prevSel.rackId);
      if (keep) {
        if (prevSel.kind === 'device') {
          var sl = deps.room.slotAt(keep, prevSel.uStart);   // R6: or a side rail
          if (sl && sl.cid) {
            ui.selection = { kind: 'device', rackId: keep.id, uStart: prevSel.uStart };
          } else {
            ui.selection = { kind: 'rack', rackId: keep.id };
          }
        } else if (prevSel.kind === 'rack') {
          ui.selection = { kind: 'rack', rackId: keep.id };
        }
      }
    }
    ui.armed = null;
    renderAll();
    fireChange();
  }

  // External setState (scenario load, paste code, new build, edit room,
  // add custom device) resets the undo history - that path is "load a
  // fresh state", not an undoable mutation.
  function setState(newState) {
    applyState(newState);
    resetUndo();
    // Loading a fresh build (scenario switch / new build / pasted code) should
    // drop any remembered 3D camera so 3D re-frames the new layout from the
    // default vantage instead of a stale 3D11 view. (The 3D overlay blocks the
    // 2D UI, so the edit-room / add-device setState calls can't fire while 3D
    // is open - this only ever clears lastView for the next open.)
    if (NS.threed && NS.threed.resetView) NS.threed.resetView();
  }

  function getState() { return state; }
  function onChange(fn) { changeListeners.push(fn); }
  function fireChange() {
    for (var i = 0; i < changeListeners.length; i++) {
      try { changeListeners[i](state); } catch (e) { /* swallow */ }
    }
  }

  function scheduleRecompute() {
    if (ui.recomputeTimer) clearTimeout(ui.recomputeTimer);
    ui.recomputeTimer = setTimeout(function () {
      ui.recomputeTimer = null;
      air.dirty = true;               // E24: rebuild the air model with the heat
      ui.heatCache = deps.engine.computeHeatField(state, state);
      ui.lastSummary = deps.engine.summarizeRoom(state, state);
      ui.lastFindings = deps.engine.validateBuild(state, state);
      renderRoom();
      renderDetails();
      renderRack();
      renderTopReadout();
      renderScenarioTitle();
    }, 80);
  }

  // mutate-and-rerender helpers (so callers don't have to remember)
  function mutated() {
    scheduleRecompute();
    fireChange();
    pushUndoSnapshot();
  }

  // ── undo / redo (UI13) ───────────────────────────────────────────────

  var undoStack = [];                                // history of state snapshots, newest on top
  var redoStack = [];                                // states popped by undo, newest on top
  var UNDO_DEPTH = 50;                               // cap memory by trimming the oldest entries

  function snapshotState() {
    // JSON clone is enough - state is a plain tree with no functions or
    // circular refs (encoding.stripState relies on the same property).
    return JSON.parse(JSON.stringify(state));
  }

  function pushUndoSnapshot() {
    undoStack.push(snapshotState());
    if (undoStack.length > UNDO_DEPTH + 1) undoStack.shift();
    redoStack.length = 0;                            // any fresh mutation invalidates the redo branch
    refreshUndoButtons();
  }

  function resetUndo() {
    undoStack.length = 0;
    redoStack.length = 0;
    undoStack.push(snapshotState());                 // seed: top-of-stack always mirrors current state
    refreshUndoButtons();
  }

  function undo() {
    if (ui.viewOnly) return false;                   // U1: the read-only viewer never mutates the build
    if (ui.drag) return false;                       // never yank state out from under an in-flight drag
    if (undoStack.length < 2) return false;          // only the seed left - nothing to undo
    redoStack.push(undoStack.pop());                 // current state becomes the redo target
    var keepTool = isFloorTool(ui.armed) ? ui.armed : null;  // F26/W1: undoing a stroke keeps the tool in hand
    applyState(snapshotOf(undoStack[undoStack.length - 1]));
    if (keepTool) { ui.armed = keepTool; renderArmed(); }
    refreshUndoButtons();
    toast('Undo');
    return true;
  }

  function redo() {
    if (ui.viewOnly) return false;                   // U1: the read-only viewer never mutates the build
    if (ui.drag) return false;
    if (!redoStack.length) return false;
    var target = redoStack.pop();
    undoStack.push(target);
    var keepTool = isFloorTool(ui.armed) ? ui.armed : null;  // F26/W1: as in undo()
    applyState(snapshotOf(target));                  // clone so further mutations don't alias the stack
    if (keepTool) { ui.armed = keepTool; renderArmed(); }
    refreshUndoButtons();
    toast('Redo');
    return true;
  }

  function snapshotOf(s) { return JSON.parse(JSON.stringify(s)); }

  // UI24: history availability for the menu's Undo/Redo flyout rows. Undo is
  // live once there's more than the seed snapshot; redo once something has been
  // undone (both blocked in the [[U1]] read-only viewer). The rows live in the
  // hamburger menu (menu.js), which calls these on open to grey out a
  // not-yet-available action; keyboard Ctrl+Z / Ctrl+Y drive the same
  // undo()/redo(). Called from every stack-mutating op so the next menu open
  // reflects the latest state without a render dependency.
  function canUndo() { return !ui.viewOnly && undoStack.length >= 2; }
  function canRedo() { return !ui.viewOnly && redoStack.length > 0; }
  function refreshUndoButtons() {
    // The Undo/Redo rows only exist while the menu is built; toggle a disabled
    // class + aria-disabled (an <a> has no `disabled` property) when present.
    syncMenuRow('[data-act="undo"]', canUndo());
    syncMenuRow('[data-act="redo"]', canRedo());
  }
  function syncMenuRow(sel, enabled) {
    var el = document.querySelector(sel);
    if (!el) return;
    el.classList.toggle('hr-menu-disabled', !enabled);
    el.setAttribute('aria-disabled', enabled ? 'false' : 'true');
  }

  // ── skeleton ──────────────────────────────────────────────────────────

  function buildSkeleton(root) {
    root.innerHTML = '' +
      '<aside id="hr-palette" class="hr-palette" aria-label="Device palette">' +
        '<div class="hr-palette-tab" title="Equipment palette">Equipment ›</div>' +
        '<div class="hr-palette-inner">' +
          '<div class="hr-palette-header">' +
            '<button type="button" class="hr-pal-pin" data-act="toggle-palette-pin" ' +
                    'title="Pin palette open" aria-pressed="false" aria-label="Pin palette open">' +
              '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">' +
                '<path d="M9.5 1 L14.5 6 L11.7 7.4 L11 11.5 L8.5 9 L4 13.5 L3 12.5 L7.5 8 L5 5.5 L9.1 4.8 Z" ' +
                  'fill="currentColor"/>' +
              '</svg>' +
            '</button>' +
            '<span class="hr-palette-title">Equipment</span>' +
            '<button type="button" class="hr-addcustom-badge" data-act="add-custom" ' +
                    'title="Add a custom device to the catalog">Add</button>' +
            '<button type="button" class="hr-extcat-badge" data-act="toggle-extended-cat" ' +
                    'title="Show the vendor catalog (Dell, HPE, Cisco, NVIDIA, APC and more)" ' +
                    'aria-pressed="false">Extended</button>' +
          '</div>' +
          '<div class="hr-palette-filter">' +
            '<input type="search" class="hr-pal-search" placeholder="Search name / vendor / model…" ' +
                   'aria-label="Search equipment">' +
            '<div class="hr-pal-chips">' +
              '<button type="button" class="hr-pal-chip" data-sort="cost"  title="Sort by cost">$</button>' +
              '<button type="button" class="hr-pal-chip" data-sort="power" title="Sort by power">W</button>' +
              '<button type="button" class="hr-pal-chip" data-sort="btu"   title="Sort by heat output (BTU/hr)">B</button>' +
              '<button type="button" class="hr-pal-chip" data-sort="u"     title="Sort by U-height">U</button>' +
              '<select class="hr-pal-type" aria-label="Filter by type" title="Show one type of equipment">' +
                '<option value="">All types</option></select>' +
              '<button type="button" class="hr-pal-clear" data-act="palfilter-clear" title="Clear filters">×</button>' +
            '</div>' +
          '</div>' +
          '<div id="hr-pal-queue" class="hr-pal-queue" hidden></div>' +
          '<div class="hr-palette-groups"></div>' +
        '</div>' +
        '<div class="hr-palette-resize" role="separator" aria-orientation="vertical" ' +
             'title="Drag to resize palette"></div>' +
      '</aside>' +
      '<section id="hr-top" class="hr-pane hr-pane-top" aria-label="Room overhead view">' +
        '<div id="hr-top-toolbar" class="hr-toolbar">' +
          '<div class="hr-toolbar-actions">' +
            '<span class="hr-vo-badge" aria-hidden="true">👁 View-Only</span>' +
            '<button data-act="add-rack">+ Rack</button>' +
            '<button data-act="rotate-rack" title="R">Rotate</button>' +
            '<button data-act="remove-rack">Remove</button>' +
            '<button data-act="add-uplink-tool" title="Place an ISP connection" style="display:none">+ ISP</button>' +
            '<button data-act="zoom-fit" title="Fit to pane (0)">Fit</button>' +
          '</div>' +
          '<div id="hr-toolbar-bars" class="hr-toolbar-bars" aria-hidden="true"></div>' +
          '<span id="hr-room-readout" class="hr-readout"></span>' +
          '<span id="hr-room-armed" class="hr-armed"></span>' +
        '</div>' +
        '<div id="hr-headroom-bars" class="hr-headroom-bars" aria-hidden="true"></div>' +
        '<div id="hr-room-view" class="hr-room-view">' +
          '<div id="hr-room" class="hr-room">' +
            '<canvas id="hr-heat" class="hr-heat"></canvas>' +
            '<div id="hr-room-grid" class="hr-room-grid"></div>' +
            '<div id="hr-room-aisle" class="hr-room-aisle" aria-hidden="true"></div>' +
            '<div id="hr-room-cool-floor" class="hr-room-cool hr-room-cool-floor" aria-hidden="true"></div>' +
            '<div id="hr-room-racks" class="hr-room-racks"></div>' +
            '<div id="hr-room-walls" class="hr-room-walls" aria-hidden="true"></div>' +
            '<div id="hr-room-rw" class="hr-room-rw" aria-hidden="true"></div>' +   // N10: raceways
            '<div id="hr-room-cool-overhead" class="hr-room-cool hr-room-cool-overhead" aria-hidden="true"></div>' +
            '<div id="hr-room-conn" class="hr-room-conn" aria-hidden="true"></div>' +
            '<div id="hr-room-demarc" class="hr-room-demarc" aria-hidden="true"></div>' +
            '<canvas id="hr-air" class="hr-air" aria-hidden="true"></canvas>' +
          '</div>' +
        '</div>' +
        '<div id="hr-toasts" class="hr-toasts" aria-live="polite"></div>' +
      '</section>' +
      '<div id="hr-divider-h" class="hr-divider hr-divider-h" role="separator" aria-orientation="horizontal" title="Drag to resize"></div>' +
      // UI34: #hr-bot is display: contents, so its panes sit in #hr-app's
      // grid: the Detail pane (the rack elevation and the edit forms) right
      // of the room, and the details pane across the whole bottom. Each
      // folds away with a Preen-style arrow (data-fold).
      '<section id="hr-bot" class="hr-pane-row">' +
        '<div id="hr-divider-v" class="hr-divider hr-divider-v" role="separator" aria-orientation="vertical" title="Drag to resize"></div>' +
        '<div id="hr-rack" class="hr-pane hr-pane-rack" aria-label="Detail">' +
          '<div class="hr-toolbar">' +
            '<span id="hr-rack-label" class="hr-rack-label">No rack selected</span>' +
            '<span class="hr-spacer"></span>' +
            '<button data-act="rack-front" class="hr-on">Front</button>' +
            '<button data-act="rack-back">Back</button>' +
            '<button data-act="rack-zoom-fit" title="Fit rack width to pane">Fit</button>' +
            '<span id="hr-rack-readout" class="hr-readout"></span>' +
            '<button type="button" class="hr-pane-toggle" data-fold="detail" title="Hide the Detail pane" aria-label="Hide the Detail pane" aria-expanded="true">&#9656;</button>' +
          '</div>' +
          '<div id="hr-rack-elev" class="hr-rack-elev"></div>' +
        '</div>' +
        '<div id="hr-bottom" class="hr-pane hr-pane-bottom">' +
          '<button type="button" class="hr-pane-toggle" data-fold="bottom" title="Hide the bottom pane" aria-label="Hide the bottom pane" aria-expanded="true">&#9662;</button>' +
          '<div id="hr-details" class="hr-pane-details" aria-label="Selection details"></div>' +
        '</div>' +
      '</section>';
  }

  function cacheEls() {
    els.palette       = $('hr-palette');
    els.paletteInner  = els.palette.querySelector('.hr-palette-inner');
    els.paletteGroups = els.palette.querySelector('.hr-palette-groups');
    els.palettePin    = els.palette.querySelector('.hr-pal-pin');
    els.paletteResize = els.palette.querySelector('.hr-palette-resize');
    els.palSearch     = els.palette.querySelector('.hr-pal-search');
    els.palChips      = els.palette.querySelectorAll('.hr-pal-chip');
    els.palType       = els.palette.querySelector('.hr-pal-type');
    els.palClear      = els.palette.querySelector('.hr-pal-clear');
    els.palQueue      = els.palette.querySelector('#hr-pal-queue');
    // The Extended badge lives in the palette but its persisted state is
    // applied by menu.init() before ui.mount() builds this DOM. Sync the
    // class now so the toggle (on by default, UI30) isn't stuck rendering grey.
    var extBtn = els.palette.querySelector('.hr-extcat-badge');
    if (extBtn && NS.menu && NS.menu.extendedEnabled && NS.menu.extendedEnabled()) {
      extBtn.classList.add('on');
      extBtn.setAttribute('aria-pressed', 'true');
      if (NS.menu.extendedTitle) extBtn.title = NS.menu.extendedTitle(true);   // UI33
    }
    els.top           = $('hr-top');
    els.heat          = $('hr-heat');
    els.air           = $('hr-air');           // E24: the Airflow layer's streaks
    els.roomView      = $('hr-room-view');
    els.room          = $('hr-room');
    els.roomGrid      = $('hr-room-grid');
    els.roomWalls     = $('hr-room-walls');
    els.roomAisle     = $('hr-room-aisle');
    els.roomCoolFloor = $('hr-room-cool-floor');
    els.roomCoolOver  = $('hr-room-cool-overhead');
    els.roomRw        = $('hr-room-rw');               // N10
    els.roomConn      = $('hr-room-conn');
    els.roomDemarc    = $('hr-room-demarc');
    els.roomRacks     = $('hr-room-racks');
    els.roomReadout   = $('hr-room-readout');
    els.roomArmed     = $('hr-room-armed');
    els.headroomBars  = $('hr-headroom-bars');
    els.toolbarBars   = $('hr-toolbar-bars');
    els.toasts        = $('hr-toasts');
    els.dividerH      = $('hr-divider-h');
    els.dividerV      = $('hr-divider-v');
    els.app           = els.top.parentNode;     // #hr-app
    els.botRow        = $('hr-bot');
    els.rackPane      = $('hr-rack');
    els.rackLabel     = $('hr-rack-label');
    els.rackReadout   = $('hr-rack-readout');
    els.rackElev      = $('hr-rack-elev');
    els.details       = $('hr-details');
  }

  // ── events ────────────────────────────────────────────────────────────

  function wireEvents() {
    // top toolbar
    // Delegated click handler scoped to the whole top section so both
    // the toolbar buttons AND the floating Notes button inside the
    // room view dispatch through the same path.
    els.top.addEventListener('click', function (ev) {
      var b = ev.target.closest('[data-act]');
      if (!b) return;
      var act = b.dataset.act;
      // U1: read-only viewer - the build-mutating toolbar tools are inert
      // (and hidden via CSS); zoom/fit + notes stay live.
      if (ui.viewOnly && (act === 'add-rack' || act === 'rotate-rack' || act === 'remove-rack' ||
          act === 'add-uplink-tool' || act === 'add-diffuser' || act === 'add-floor')) return;
      if (act === 'add-rack') {
        // R5: + Rack always places the standard rack, so it also puts down a
        // rack model armed from the palette (switching to the standard one).
        var hadModel = !!armedPlaceModel();
        if (hadModel) ui.placeEntry = null;
        ui.armed = (ui.armed === 'add-rack' && !hadModel) ? null : 'add-rack';
        ui.connTool = null; renderArmed();
        if (hadModel) renderPalette();
        return;
      }
      if (act === 'add-diffuser') { ui.armed = (ui.armed === 'add-diffuser') ? null : 'add-diffuser'; renderArmed(); renderPalette(); return; }
      if (act === 'add-floor')    { ui.armed = (ui.armed === 'add-floor')    ? null : 'add-floor';    renderArmed(); renderPalette(); return; }
      if (act === 'add-uplink-tool') { ui.connTool = (ui.connTool === 'uplink') ? null : 'uplink'; ui.placeEntry = null; renderArmed(); renderPalette(); return; }
      if (act === 'rotate-rack') { rotateSelectedRack(); return; }
      if (act === 'remove-rack') { removeSelectedRack(); return; }
      if (act === 'zoom-fit')  { setZoom(1); return; }
      if (act === 'show-notes' && NS.menu && NS.menu.reopenNotes) { NS.menu.reopenNotes(); return; }
    });

    // rack pane toolbar
    els.rackPane.querySelector('.hr-toolbar').addEventListener('click', function (ev) {
      var b = ev.target.closest('[data-act]');
      if (!b) return;
      var act = b.dataset.act;
      if (act === 'rack-front') { ui.rackView = 'front'; renderRack(); markRackViewButton(); return; }
      if (act === 'rack-back')  { ui.rackView = 'back';  renderRack(); markRackViewButton(); return; }
      if (act === 'rack-zoom-fit') { setRackZoom(rackFitWidthZoom()); return; }
    });

    // top-pane: click empty room to place rack (when armed); click rack to select
    els.room.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0) return;
      // N1: the Connections layer takes over all left-click interaction.
      if (ui.armed === 'connections') { handleConnPointerDown(ev); return; }
      // F26: the Block Tiles tool (armed from the Data Center Floor pane)
      // takes every left-click: click or drag across tiles to block/unblock.
      if (ui.armed === 'block-tiles') { startBlockPaint(ev); return; }
      // W1/W3: Draw Walls and Add Doors, armed from the same pane.
      if (ui.armed === 'draw-walls') { startWallDraw(ev); return; }
      if (ui.armed === 'add-doors')  { toggleDoorAt(ev); return; }
      // E24: the Airflow layer only shows the air; a click does nothing.
      if (ui.armed === 'airflow') { startFloorPan(ev, function () { select({ kind: 'none' }); }); return; }   // UI35
      var layer = currentLayer();
      // N7: the ISP demarc box is visible + draggable on every non-conn
      // layer. Left-click selects (Gbps + monthly cost edit in the right
      // pane - the SAME record the Connections layer wires up); a drag moves
      // it tile-to-tile via startUplinkDrag.
      var demEl = ev.target.closest('[data-demarc-id]');
      if (demEl) { startUplinkDrag(demEl.dataset.demarcId, ev); return; }
      // N7: a click-armed ISP stamp drops an uplink on the clicked tile on
      // any non-conn layer (parity with the cooling stamp + the drag path).
      // The stamp stays armed so several can be dropped in a row.
      var armedUp = ui.placeEntry ? deps.data.getEntry(ui.placeEntry, state.customCatalog) : null;
      if (isUplinkEntry(armedUp)) {
        var upcell = pointToBlock(ev.clientX, ev.clientY, upSizeOf(armedUp));
        if (upcell) {
          var upres = deps.room.addUplink(state, [upcell.x, upcell.y], upOptsOf(armedUp));
          if (upres.ok) { select({ kind: 'uplink', upId: upres.uplink.id }); mutated(); }
          else toast(upres.reason === 'occupied' ? 'An ISP or site is already here.' : 'Out of bounds.');
        }
        return;
      }
      // Each layer only interacts with its own objects (racks + the door
      // belong to the Rack layer; cool sources to their cooling layer).
      if (layer === 'rack') {
        var doorEl = ev.target.closest('[data-role="door"]');
        if (doorEl) {
          startDoorDrag(ev, (doorEl.getAttribute('data-door-idx') | 0));
          return;
        }
        // E22: an in-row cooler stands in the row, so it is picked and
        // dragged on the Racks layer like a rack.
        var inEl = ev.target.closest('.hr-inrow');
        if (inEl) {
          select({ kind: 'coolSource', csId: inEl.dataset.coolId });
          startCoolSourceDrag(inEl.dataset.coolId, ev);
          return;
        }
        var rackEl = ev.target.closest('.hr-rack-tile');
        if (rackEl) {
          var id = rackEl.dataset.rackId;
          // Ctrl/Cmd-click toggles this rack in/out of the selection (no drag).
          if (ev.ctrlKey || ev.metaKey) { toggleRackInSelection(id); return; }
          // Grabbing a rack that is NOT already part of the selection selects
          // it alone; grabbing one that IS keeps the whole group so the drag
          // moves them all together.
          if (!isRackSelected(id)) select({ kind: 'rack', rackId: id });
          // start drag (3px threshold inside startRackDrag move)
          startRackDrag(id, ev);
          return;
        }
      } else if (layer === 'overhead' || layer === 'floor') {
        // E8: click an existing cool source of THIS layer starts a move-drag.
        var coolEl = ev.target.closest('[data-cool-id]');
        if (coolEl) {
          var existing = deps.room.findCoolSource(state, coolEl.dataset.coolId);
          var wantKind = (layer === 'floor') ? 'floor' : 'overhead';
          if (existing && existing.kind === wantKind) {
            startCoolSourceDrag(coolEl.dataset.coolId, ev);
            return;
          }
        }
        // N10: a raceway on the Overhead layer is picked and dragged, unless
        // one is armed: then a press starts a new run, even on top of one.
        if (layer === 'overhead' && !armedRacewayEntry()) {
          var rwEl = ev.target.closest('[data-rw-id]');
          if (rwEl) {
            select({ kind: 'raceway', rwId: rwEl.dataset.rwId });
            startRacewayDrag(rwEl.dataset.rwId, ev);
            return;
          }
        }
      }
      if (ui.armed === 'add-rack') {
        // CFG3: the new rack or cooler is centered on the pointer.
        var inE = armedInrowEntry(), model = armedRackModel();
        var cell = pointToStander(ev.clientX, ev.clientY, 'N',
          inE ? deps.data.sizeOf(inE, true) : deps.room.modelSize(model ? model.id : null, state));
        if (cell && inE) {
          placeInrowAt(inE, cell);      // E22: stays armed for the next one
        } else if (cell) {
          // R5: a rack model armed from the palette places that frame and
          // stays armed for the next spot; + Rack places one standard rack.
          var res = deps.room.addRack(state, [cell.x, cell.y], 'N', model ? model.id : null);
          if (res.ok) {
            select({ kind: 'rack', rackId: res.rack.id });
            if (!model) ui.armed = null;
            renderArmed();
            renderRoom();
            renderRack();
            mutated();
          } else {
            toast(rackFitMessage(res.reason, res));
          }
        }
      } else if (ui.armed === 'add-diffuser' || ui.armed === 'add-floor') {
        var ccell = pointToBlock(ev.clientX, ev.clientY);
        var kind = (ui.armed === 'add-floor') ? 'floor' : 'overhead';
        var cv = ui.placeEntry ? deps.data.getEntry(ui.placeEntry, state.customCatalog) : null;
        if (cv && cv.category === 'raceway' && kind === 'overhead') { startRacewayDraw(ev, cv); return; }   // N10
        if (!ccell) {
          // off the grid - ignore
        } else if (!cv || cv.category !== 'cooling') {
          // No default drop: the user must arm a specific cooling item from the
          // Equipment palette first (user request 2026-06-03). A bare click just
          // clears the selection and points them at the palette; UI35: a drag
          // pans the room instead.
          startFloorPan(ev, function () {
            select({ kind: 'none' });
            toast(kind === 'overhead'
              ? 'Pick a cooling item or a raceway from the Equipment palette: click a tile to place a unit, or drag to run a raceway.'
              : 'Pick a cooling item from the Equipment palette, then click a tile to place it.');
          });
        } else {
          var copts = { cfm: cv.cfm, supplyTempF: cv.supplyTempF, cost: cv.cost, watts: cv.watts,
                        role: (cv.role === 'return') ? 'return' : 'supply' };
          var cres = deps.room.addCoolSource(state, kind, [ccell.x, ccell.y], copts);
          if (cres.ok) {
            select({ kind: 'coolSource', csId: cres.source.id });   // select the new source (details + edit)
            renderCoolSources();
            mutated();                                  // armed mode stays on so the user can drop several in a row
          } else if (cres.reason === 'occupied') {
            var noun = (copts.role === 'return')
              ? (kind === 'floor' ? 'floor return' : 'return grille')
              : (kind === 'floor' ? 'floor diffuser' : 'diffuser');
            toast('A ' + noun + ' is already on that tile.');
          } else {
            toast('Out of bounds.');
          }
        }
      } else {
        // Rack layer (UI35): a left drag on empty floor pans the room and
        // Shift+drag rubber-band-selects racks (Ctrl+Shift adds to the
        // selection); a bare click (no drag) clears. Other layers just clear.
        if (layer === 'rack') {
          if (ev.shiftKey) startMarquee(ev);
          else startFloorPan(ev, function () { select({ kind: 'none' }); });
        } else select({ kind: 'none' });
      }
    });

    // Cool source / uplink right-click → context menu (Delete + Convert).
    // Right-click also selects the object so its editable form shows in
    // the right pane. Each object is only reachable on its own layer.
    els.room.addEventListener('contextmenu', function (ev) {
      var layer = currentLayer();
      if (layer === 'airflow') { ev.preventDefault(); return; }   // E24: look only
      // N7: ISP demarc box right-click → select + Delete, on any non-conn
      // layer (the Connections layer handles uplinks via its own branch).
      if (layer !== 'connections') {
        var dem = ev.target.closest('[data-demarc-id]');
        if (dem) {
          ev.preventDefault();
          select({ kind: 'uplink', upId: dem.dataset.demarcId });
          showUplinkContextMenu(ev.clientX, ev.clientY, dem.dataset.demarcId);
          return;
        }
      }
      if (layer === 'connections') {
        var up = ev.target.closest('[data-uplink-id]');
        if (up) {
          ev.preventDefault();
          select({ kind: 'uplink', upId: up.dataset.uplinkId });   // edit it in the right pane
          showUplinkContextMenu(ev.clientX, ev.clientY, up.dataset.uplinkId);
          return;
        }
        var ln = ev.target.closest('.hr-link');
        if (ln && !ln.classList.contains('hr-link-draft')) {
          ev.preventDefault();
          select({ kind: 'link', from: ln.dataset.linkFrom, to: ln.dataset.linkTo });
          showLinkContextMenu(ev.clientX, ev.clientY, ln.dataset.linkFrom, ln.dataset.linkTo);
          return;
        }
        // Empty connections tile: offer Paste Here when an uplink is copied.
        if (uplinkClipboard) {
          var upcell = pointToBlock(ev.clientX, ev.clientY, deps.room.uplinkSize(uplinkClipboard));
          if (upcell) {
            ev.preventDefault();
            showSimplePasteMenu(ev.clientX, ev.clientY, function () { pasteUplinkAt(upcell); });
          }
        }
        return;
      }
      if (layer === 'overhead' || layer === 'floor') {
        var rwT = (layer === 'overhead') ? ev.target.closest('[data-rw-id]') : null;   // N10
        if (rwT) {
          ev.preventDefault();
          select({ kind: 'raceway', rwId: rwT.dataset.rwId });
          showRacewayContextMenu(ev.clientX, ev.clientY, rwT.dataset.rwId);
          return;
        }
        var t = ev.target.closest('[data-cool-id]');
        if (!t) {
          // Empty cooling tile: offer Paste Here when a cooling source is copied.
          if (coolClipboard) {
            var ccell = pointToBlock(ev.clientX, ev.clientY);
            if (ccell) {
              ev.preventDefault();
              showSimplePasteMenu(ev.clientX, ev.clientY, function () { pasteCoolAt(ccell); });
            }
          }
          return;
        }
        var cs = deps.room.findCoolSource(state, t.dataset.coolId);
        var wantKind = (layer === 'floor') ? 'floor' : 'overhead';
        if (!cs || cs.kind !== wantKind) return;
        ev.preventDefault();
        select({ kind: 'coolSource', csId: t.dataset.coolId });   // edit it in the right pane
        showCoolSourceContextMenu(ev.clientX, ev.clientY, t.dataset.coolId);
      }
    });

    // rack-elev pane: start device drag from a placed device; click empty slot for drop target preview only
    els.rackElev.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0) return;
      var dev = ev.target.closest('.hr-dev');
      if (dev) {
        var rackId = dev.dataset.rackId;
        var u = +dev.dataset.uStart;
        select({ kind: 'device', rackId: rackId, uStart: u });
        startDeviceDrag(rackId, u, ev);
        return;
      }
      var slot = ev.target.closest('.hr-slot');
      if (slot) {
        // UI6: if a multi-select queue is staged, the next click in an
        // empty slot drops the whole queue starting at this U.
        if (ui.paletteQueue.length) {
          ev.preventDefault();
          if (deps.room.isRailU(+slot.dataset.u)) { toast('Drag one 0U device onto a side rail.'); return; }   // R6
          dropPaletteQueueAt(slot.dataset.rackId, +slot.dataset.u);
          return;
        }
        select({ kind: 'rack', rackId: ui.selection.rackId || slot.dataset.rackId });
      }
    });

    // Right-click on a device pops the Copy/Paste/Delete menu;
    // right-click on an empty slot pops "Paste Here" when the clipboard
    // has content. The browser's native menu is suppressed either way.
    els.rackElev.addEventListener('contextmenu', function (ev) {
      ev.preventDefault();
      var dev = ev.target.closest('.hr-dev');
      if (dev) {
        showDeviceContextMenu(ev.clientX, ev.clientY,
          dev.dataset.rackId, +dev.dataset.uStart);
        return;
      }
      var slot = ev.target.closest('.hr-slot');
      if (slot && deviceClipboard) {
        showEmptySlotContextMenu(ev.clientX, ev.clientY,
          slot.dataset.rackId, +slot.dataset.u);
      }
    });

    // palette drag-start (or Shift-click → queue, UI6)
    els.paletteInner.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0) return;
      var item = ev.target.closest('.hr-palette-item');
      if (!item) return;
      var cid = item.dataset.cid;
      // Room-stamp gear (cooling/uplink) drops onto the room layer, not a
      // rack slot. A plain click still arms it as a stamp; a drag drops
      // one directly on the tile under the cursor (parity with rack gear).
      if (isRoomStamp(cid)) {
        ev.preventDefault();
        startPlaceDrag(cid, ev);
        return;
      }
      if (ev.shiftKey) {
        ev.preventDefault();
        queuePaletteItem(cid);
        return;
      }
      startPaletteDrag(cid, ev);
    });

    // Palette banner: Clear button + per-item removal
    els.palQueue.addEventListener('click', function (ev) {
      var t = ev.target.closest('[data-act]');
      if (!t) return;
      ev.preventDefault();
      var act = t.dataset.act;
      if (act === 'palqueue-clear') clearPaletteQueue();
      else if (act === 'palqueue-remove') {
        var cid = t.dataset.cid;
        removeOneFromQueue(cid);
      }
    });

    // key handlers
    document.addEventListener('keydown', function (ev) {
      // skip if user is typing in a form
      var t = ev.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
      // U1: read-only viewer - rotate/delete keys are inert (Escape still works).
      if (ui.viewOnly && (ev.key === 'r' || ev.key === 'R' || ev.key === 'Delete' || ev.key === 'Backspace')) return;
      if (ev.key === 'r' || ev.key === 'R') { rotateSelectedRack(); return; }
      // The room's Fit button promises "(0)" in its tooltip.
      if (ev.key === '0' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) { setZoom(1); ev.preventDefault(); return; }
      if (ev.key === 'Delete' || ev.key === 'Backspace') {
        // N1: in the Connections layer, Delete removes the selected link.
        if (ui.armed === 'connections' && ui.selection.kind === 'link') {
          deps.room.removeLink(state, ui.selection.from, ui.selection.to);
          select({ kind: 'none' });
          mutated();
          ev.preventDefault();
          return;
        }
        removeSelected(); ev.preventDefault(); return;
      }
      if (ev.key === 'Escape') {
        // A modal/dialog owns Escape (it closes itself); don't also cancel
        // the active layer or placement sitting underneath it.
        var modal = document.getElementById('hr-modal');
        if (modal && !modal.hidden) return;
        cancelDrag();
        // ui.armed doubles as the active layer (add-diffuser=overhead,
        // add-floor, connections). Only the rack-placement sub-mode is
        // cancelled by Escape - never flip the user off a non-rack layer.
        if (ui.armed === 'add-rack') ui.armed = null;
        if (isFloorTool(ui.armed)) ui.armed = null;   // F26/W1/W3: put the tool down
        ui.placeEntry = null;   // drop any armed cooling/uplink stamp
        ui.connTool = null;     // disarm the uplink sub-tool (stay on the layer)
        renderArmed();
        renderPalette();
        if (ui.paletteQueue.length) clearPaletteQueue();
        return;
      }
      // Ctrl/Cmd+Z = undo; Ctrl/Cmd+Y or Ctrl/Cmd+Shift+Z = redo.
      var mod = ev.ctrlKey || ev.metaKey;
      if (mod && (ev.key === 'z' || ev.key === 'Z')) {
        if ((ev.shiftKey ? redo() : undo())) ev.preventDefault();
        return;
      }
      if (mod && (ev.key === 'y' || ev.key === 'Y')) {
        if (redo()) ev.preventDefault();
        return;
      }
      // Ctrl/Cmd+C = copy current selection (rack or device).
      if (mod && (ev.key === 'c' || ev.key === 'C') && !ev.shiftKey) {
        if (copySelection()) ev.preventDefault();
        return;
      }
      // Ctrl/Cmd+V (standard paste) and Ctrl/Cmd+P (user request -
      // overrides browser print) both paste the most-recent clipboard.
      if (mod && (ev.key === 'v' || ev.key === 'V' || ev.key === 'p' || ev.key === 'P')) {
        if (pasteFromClipboard()) ev.preventDefault();
        return;
      }
    });

    // Track cursor position over the room so keyboard paste can target
    // the tile under the cursor.
    document.addEventListener('mousemove', function (ev) {
      lastMouseX = ev.clientX;
      lastMouseY = ev.clientY;
    }, { passive: true });

    // window resize: refit
    window.addEventListener('resize', function () { renderRoom(); });

    // Wheel anywhere over the room view zooms (no Ctrl required).
    els.roomView.addEventListener('wheel', function (ev) {
      ev.preventDefault();
      setZoom(ui.zoom * (ev.deltaY < 0 ? 1.1 : 1 / 1.1));
    }, { passive: false });

    // Right-click and middle-click drag pan the overhead view. Useful
    // when the user has zoomed past fit and the room overflows the pane.
    // Left-click is reserved for selection / placement / drag.
    wireRoomPan();

    // Wheel on the rack-elevation pane: plain wheel scrolls up/down the
    // rack; Ctrl+wheel and Shift+wheel scroll side-to-side. (Zoom is on
    // the toolbar +/-/Fit buttons.) Only preventDefault when the pane can
    // actually scroll in that axis, so a non-overflowing rack still lets
    // the page do its normal thing.
    els.rackElev.addEventListener('wheel', function (ev) {
      if (ev.ctrlKey || ev.shiftKey) {
        if (els.rackElev.scrollWidth > els.rackElev.clientWidth) {
          ev.preventDefault();
          els.rackElev.scrollLeft += ev.deltaY;
        }
        return;
      }
      if (els.rackElev.scrollHeight > els.rackElev.clientHeight) {
        ev.preventDefault();
        els.rackElev.scrollTop += ev.deltaY;
      }
    }, { passive: false });

    // Resizable dividers: the horizontal one sets the top row's height
    // (--hr-split-v), the vertical one the Detail pane's width (--hr-detail-w,
    // UI34), both on #hr-app.
    wireDivider(els.dividerH, 'v');
    wireDivider(els.dividerV, 'h');
    wireFolds();                                  // UI34

    initPalettePrefs();
    wirePalettePin();
    wirePaletteResize();
    wirePaletteFilter();
  }

  // ── UI34: fold the Detail and bottom panes ──────────────────────────
  // Preen's arrows: a small square button at the pane's top right, a right
  // arrow on the Detail pane (folding it to a strip at the right edge,
  // mirrored while folded) and a down arrow on the bottom pane (folding it
  // to a bar, turned over while folded). Sticky, like every pref.
  var FOLD_KEYS = { detail: 'hotrack.detailFolded', bottom: 'hotrack.bottomFolded' };
  var FOLD_NAMES = { detail: 'the Detail pane', bottom: 'the bottom pane' };
  function paneFolded(which) { return !!(els.app && els.app.classList.contains('hr-' + which + '-folded')); }
  function setFold(which, on, persist, quiet) {
    if (!els.app || !FOLD_KEYS[which]) return;
    els.app.classList.toggle('hr-' + which + '-folded', !!on);
    var btn = els.app.querySelector('[data-fold="' + which + '"]');
    if (btn) {
      btn.title = (on ? 'Show ' : 'Hide ') + FOLD_NAMES[which];
      btn.setAttribute('aria-label', btn.title);
      btn.setAttribute('aria-expanded', on ? 'false' : 'true');
    }
    if (persist !== false) {
      try { localStorage.setItem(FOLD_KEYS[which], on ? '1' : '0'); } catch (e) {}
    }
    if (!quiet) { renderRoom(); renderRack(); }
  }
  function wireFolds() {
    els.app.querySelectorAll('[data-fold]').forEach(function (b) {
      b.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        setFold(b.dataset.fold, !paneFolded(b.dataset.fold), true);
      });
      b.addEventListener('pointerdown', function (ev) { ev.stopPropagation(); });
    });
    Object.keys(FOLD_KEYS).forEach(function (w) {
      var on = false;
      try { on = localStorage.getItem(FOLD_KEYS[w]) === '1'; } catch (e) {}
      if (on) setFold(w, true, false, true);
    });
  }
  // Clear All Local Data: both panes open again.
  function resetPanes() { setFold('detail', false, false); setFold('bottom', false, false); }

  // ── palette: pin open + resize width (UI8, UI9) ───────────────────────

  function initPalettePrefs() {
    var pinned = false;
    var w = PAL_DEF_W;
    try {
      pinned = (localStorage.getItem(PAL_PIN_KEY) === '1');
      var stored = parseInt(localStorage.getItem(PAL_WIDTH_KEY), 10);
      if (stored && stored >= PAL_MIN_W && stored <= PAL_MAX_W) w = stored;
      var rawFilt = localStorage.getItem(PAL_FILT_KEY);
      if (rawFilt) {
        var parsed = JSON.parse(rawFilt);
        if (parsed && typeof parsed === 'object') {
          palFilter.q       = typeof parsed.q === 'string' ? parsed.q : '';
          palFilter.sort    = ['cost', 'power', 'btu', 'u'].indexOf(parsed.sort) >= 0 ? parsed.sort : null;
          palFilter.sortDir = parsed.sortDir === 'desc' ? 'desc' : 'asc';
          palFilter.type    = typeof parsed.type === 'string' ? parsed.type : null;
        }
      }
    } catch (e) {}
    setPaletteWidth(w, false);
    setPalettePinned(pinned, false);
  }

  function persistPalFilter() {
    try {
      var anyActive = !!(palFilter.q || palFilter.sort || palFilter.type);
      if (anyActive) localStorage.setItem(PAL_FILT_KEY, JSON.stringify(palFilter));
      else localStorage.removeItem(PAL_FILT_KEY);
    } catch (e) {}
  }

  function setPalettePinned(on, persist) {
    els.palette.classList.toggle('hr-palette-pinned', !!on);
    if (els.app) els.app.classList.toggle('hr-pal-pinned', !!on);   // UI34: the panes start right of it
    if (els.palettePin) {
      els.palettePin.classList.toggle('on', !!on);
      els.palettePin.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    if (persist !== false) {
      try { localStorage.setItem(PAL_PIN_KEY, on ? '1' : '0'); } catch (e) {}
    }
  }

  function setPaletteWidth(w, persist) {
    w = Math.max(PAL_MIN_W, Math.min(PAL_MAX_W, w | 0));
    // UI34: on #hr-app, so the pinned palette's gutter reads it too.
    (els.app || els.palette).style.setProperty('--hr-palette-w', w + 'px');
    if (persist !== false) {
      try { localStorage.setItem(PAL_WIDTH_KEY, String(w)); } catch (e) {}
    }
  }

  function wirePalettePin() {
    if (!els.palettePin) return;
    els.palettePin.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      var on = !els.palette.classList.contains('hr-palette-pinned');
      setPalettePinned(on, true);
      renderRoom(); renderRack();                 // UI34: the panes move over
    });

    // "Add" opens the Add Custom Device modal (handled by the menu dispatch). The
    // pointer then leaves the palette, which would collapse this hover-
    // flyout - so hold it open for the life of the modal without touching
    // the user's persisted pin preference.
    var addCustomBtn = els.palette.querySelector('.hr-addcustom-badge');
    if (addCustomBtn) {
      addCustomBtn.addEventListener('click', function () {
        els.palette.classList.add('hr-palette-keepopen');
        var modal = document.getElementById('hr-modal');
        if (!modal || typeof MutationObserver !== 'function') return;
        var obs = new MutationObserver(function () {
          if (modal.hidden) {
            els.palette.classList.remove('hr-palette-keepopen');
            obs.disconnect();
          }
        });
        obs.observe(modal, { attributes: true, attributeFilter: ['hidden'] });
      });
    }
  }

  function wirePaletteFilter() {
    if (els.palSearch) {
      els.palSearch.addEventListener('input', function () {
        palFilter.q = els.palSearch.value;
        persistPalFilter();
        renderPalette();
      });
      // Don't let the palette's pointerdown drag-handler grab text-selection clicks.
      els.palSearch.addEventListener('pointerdown', function (ev) { ev.stopPropagation(); });
    }
    if (els.palChips) {
      for (var i = 0; i < els.palChips.length; i++) {
        els.palChips[i].addEventListener('click', function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
          var key = this.dataset.sort;
          if (palFilter.sort !== key)       { palFilter.sort = key;  palFilter.sortDir = 'asc';  }
          else if (palFilter.sortDir === 'asc') { palFilter.sortDir = 'desc';                     }
          else                              { palFilter.sort = null; palFilter.sortDir = 'asc'; }
          persistPalFilter();
          renderPalette();
        });
        els.palChips[i].addEventListener('pointerdown', function (ev) { ev.stopPropagation(); });
      }
    }
    if (els.palType) {
      els.palType.addEventListener('change', function () {
        palFilter.type = els.palType.value || null;
        persistPalFilter();
        renderPalette();
      });
      els.palType.addEventListener('pointerdown', function (ev) { ev.stopPropagation(); });
    }
    if (els.palClear) {
      els.palClear.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        palFilter.q = ''; palFilter.sort = null; palFilter.sortDir = 'asc'; palFilter.type = null;
        if (els.palSearch) els.palSearch.value = '';
        if (els.palType) els.palType.value = '';
        persistPalFilter();
        renderPalette();
      });
      els.palClear.addEventListener('pointerdown', function (ev) { ev.stopPropagation(); });
    }
  }

  function wirePaletteResize() {
    if (!els.paletteResize) return;
    var dragging = false;
    els.paletteResize.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0) return;
      ev.preventDefault();
      dragging = true;
      els.paletteResize.setPointerCapture(ev.pointerId);
      els.paletteResize.classList.add('hr-divider-active');
      // Auto-pin while resizing so the new width is actually visible.
      if (!els.palette.classList.contains('hr-palette-pinned')) {
        setPalettePinned(true, true);
      }
    });
    els.paletteResize.addEventListener('pointermove', function (ev) {
      if (!dragging) return;
      var rect = els.palette.getBoundingClientRect();
      setPaletteWidth(ev.clientX - rect.left, false);
      renderRoom();
    });
    function release(ev) {
      if (!dragging) return;
      dragging = false;
      try { els.paletteResize.releasePointerCapture(ev.pointerId); } catch (e) {}
      els.paletteResize.classList.remove('hr-divider-active');
      // Persist final width.
      var w = parseInt(getComputedStyle(els.palette).getPropertyValue('--hr-palette-w'), 10);
      if (w) {
        try { localStorage.setItem(PAL_WIDTH_KEY, String(w)); } catch (e) {}
      }
      renderRoom();
    }
    els.paletteResize.addEventListener('pointerup', release);
    els.paletteResize.addEventListener('pointercancel', release);
  }

  // UI35: a left drag that starts on open floor pans the room view, the
  // hand closing while it moves (the open hand shows over pannable floor,
  // .hr-room-pannable). Past the 4px click threshold it scrolls the pane by
  // the pointer's travel; a release short of it is a click, and runs
  // `onClick` (clear the selection, and so on).
  function startFloorPan(ev, onClick) {
    var view = els.roomView;
    var st = { id: ev.pointerId, sx: ev.clientX, sy: ev.clientY,
               sl: view.scrollLeft, stp: view.scrollTop, moved: false };
    ev.preventDefault();                          // no text selection while dragging
    function move(e) {
      if (e.pointerId !== st.id) return;
      if (!st.moved && Math.abs(e.clientX - st.sx) <= 4 && Math.abs(e.clientY - st.sy) <= 4) return;
      if (!st.moved) { st.moved = true; view.classList.add('hr-room-panning'); }
      view.scrollLeft = st.sl - (e.clientX - st.sx);
      view.scrollTop  = st.stp - (e.clientY - st.sy);
    }
    function up(e) {
      if (e.pointerId !== st.id) return;
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
      view.classList.remove('hr-room-panning');
      if (!st.moved && e.type === 'pointerup' && onClick) onClick();
    }
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
  }
  // Whether a left drag on open floor pans (UI35): on the Racks, cooling and
  // Airflow layers when no tool or stamp is armed.
  function floorPannable() {
    if (ui.placeEntry) return false;
    return ui.armed == null || ui.armed === 'airflow' ||
           ui.armed === 'add-diffuser' || ui.armed === 'add-floor';
  }

  // Right-click (button 2) or middle-click (button 1) and drag inside the
  // overhead view scrolls the pane. Suppresses the native context menu
  // while the user is panning so the gesture doesn't pop up a menu on
  // release.
  function wireRoomPan() {
    var pan = null;                                 // { id, startX, startY, lastX, lastY, button, moved }
    els.roomView.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 1 && ev.button !== 2) return;
      // N5: right-click-hold on a connection port repositions it (instead
      // of panning). Linking stays on the left button.
      if (ev.button === 2 && ui.armed === 'connections') {
        var p = ev.target.closest('[data-port]');
        if (p && (p.dataset.port === 'in' || p.dataset.port === 'out') &&
            deps.room.findRack(state, p.dataset.portRack)) {           // N9: a site's port stays put
          ev.preventDefault();
          startPortDrag(p.dataset.portRack, p.dataset.port, 'move', ev);
          return;
        }
      }
      ev.preventDefault();
      pan = {
        id: ev.pointerId,
        startX: ev.clientX, startY: ev.clientY,
        lastX: ev.clientX,  lastY: ev.clientY,
        button: ev.button,  moved: false
      };
      try { els.roomView.setPointerCapture(ev.pointerId); } catch (e) {}
      els.roomView.classList.add('hr-room-panning');
    });
    els.roomView.addEventListener('pointermove', function (ev) {
      if (!pan || ev.pointerId !== pan.id) return;
      if (!pan.moved &&
          Math.abs(ev.clientX - pan.startX) <= 4 &&
          Math.abs(ev.clientY - pan.startY) <= 4) return;     // below click-vs-drag threshold
      pan.moved = true;
      els.roomView.scrollLeft -= (ev.clientX - pan.lastX);
      els.roomView.scrollTop  -= (ev.clientY - pan.lastY);
      pan.lastX = ev.clientX;
      pan.lastY = ev.clientY;
    });
    function endPan(ev) {
      if (!pan || ev.pointerId !== pan.id) return;
      var wasMoved = pan.moved;
      var button = pan.button;
      var clientX = ev.clientX, clientY = ev.clientY;
      try { els.roomView.releasePointerCapture(pan.id); } catch (e) {}
      pan = null;
      els.roomView.classList.remove('hr-room-panning');
      // Right-click without movement = context menu. On a rack tile, show
      // the full rack menu (Copy / Paste / Rotate / Delete). On an empty tile,
      // show Add Rack (+ Paste Here when the clipboard holds a rack). Both are
      // build edits, so the menu is suppressed in the read-only viewer ([[U1]]).
      if (!wasMoved && button === 2 && currentLayer() === 'rack') {
        var underEl = document.elementFromPoint(clientX, clientY);
        var rackEl = underEl && underEl.closest('.hr-rack-tile');
        var inrowEl = underEl && underEl.closest('.hr-inrow');      // E22
        // W4: an outer door's symbol takes the right-click first.
        var outerDoor = underEl && underEl.closest('[data-role="door"]');
        if (outerDoor && !ui.viewOnly) {
          showFloorContextMenu(clientX, clientY, null, { idx: outerDoor.getAttribute('data-door-idx') | 0 });
        } else if (inrowEl) {
          select({ kind: 'coolSource', csId: inrowEl.dataset.coolId });
          if (!ui.viewOnly) showCoolSourceContextMenu(clientX, clientY, inrowEl.dataset.coolId);
        } else if (rackEl) {
          showRackContextMenu(clientX, clientY, rackEl.dataset.rackId);
        } else if (!ui.viewOnly) {
          var cell = pointToCell(clientX, clientY);
          if (cell) { cell.cx = clientX; cell.cy = clientY; }   // CFG3: to center what is added here
          var inner = interiorDoorAt(clientX, clientY);
          if (cell && deps.room.inBounds(state, cell.x, cell.y) && !deps.room.cellOccupied(state, cell.x, cell.y)) {
            showFloorContextMenu(clientX, clientY, cell, inner ? { wall: inner } : null);
          } else if (inner) {
            showFloorContextMenu(clientX, clientY, null, { wall: inner });
          }
        }
      }
    }
    els.roomView.addEventListener('pointerup', endPan);
    els.roomView.addEventListener('pointercancel', endPan);
    // Always block the browser's native right-click menu over the room
    // view; our context menu replaces it.
    els.roomView.addEventListener('contextmenu', function (ev) {
      ev.preventDefault();
    });
  }

  // ── rack context menu (right-click) ──────────────────────────────────

  var rackClipboard = null;            // deep clone of a rack {orientation, rackUnits, maxWatts, slots:[...]}
  var ctxMenuEl = null;
  var ctxDocClose = null;
  var ctxEscClose = null;

  function showRackContextMenu(x, y, rackId) {
    closeRackContextMenu();
    var r = deps.room.findRack(state, rackId);
    if (!r) return;
    var menu = document.createElement('div');
    menu.className = 'hr-ctx-menu';
    var swatches = '';
    for (var ci = 0; ci < RACK_COLOR_SWATCHES.length; ci++) {
      var hx = RACK_COLOR_SWATCHES[ci];
      var sel = (r.color && r.color.toLowerCase() === hx) ? ' hr-rack-swatch-sel' : '';
      swatches += '<button class="hr-rack-swatch' + sel +
                  '" data-ctx="color:' + hx + '" style="background:' + hx +
                  '" title="' + hx + '" aria-label="Set color ' + hx + '"></button>';
    }
    menu.innerHTML =
      '<button data-ctx="copy">Copy</button>' +
      '<button data-ctx="paste"' + (rackClipboard ? '' : ' disabled') + '>Paste</button>' +
      '<button data-ctx="rotate">Rotate</button>' +
      '<button data-ctx="properties">Properties</button>' +
      '<div class="hr-ctx-color-row">' + swatches + '</div>' +
      '<button data-ctx="delete" class="hr-ctx-danger">Delete</button>';
    document.body.appendChild(menu);
    // Clamp to viewport.
    var vw = window.innerWidth, vh = window.innerHeight;
    var mw = menu.offsetWidth, mh = menu.offsetHeight;
    menu.style.left = Math.max(0, Math.min(vw - mw - 4, x)) + 'px';
    menu.style.top  = Math.max(0, Math.min(vh - mh - 4, y)) + 'px';
    menu.addEventListener('click', function (cev) {
      var b = cev.target.closest('[data-ctx]');
      if (!b || b.disabled) return;
      handleRackCtx(b.dataset.ctx, rackId);
      closeRackContextMenu();
    });
    // Defer the outside-click listener by a tick so the originating
    // event doesn't immediately close the freshly-opened menu.
    ctxDocClose = function (ev) {
      if (menu.contains(ev.target)) return;
      closeRackContextMenu();
    };
    setTimeout(function () {
      if (ctxDocClose) document.addEventListener('mousedown', ctxDocClose);
    }, 0);
    ctxEscClose = function (ev) { if (ev.key === 'Escape') closeRackContextMenu(); };
    document.addEventListener('keydown', ctxEscClose);
    ctxMenuEl = menu;
  }

  // Right-click on an empty cell pops this menu: Add Rack drops a fresh rack
  // on exactly the tile pointed at; Paste Here (enabled only with a rack on
  // the clipboard) pastes a copy there.
  // Right-click menu on the floor. An empty tile offers Add Rack, Paste Here
  // and Block Tile (a blocked one only Unblock Tile). A door (W4) puts Flip
  // Hinge and Remove Door first: `door` is { idx } for an outer door or
  // { wall } for a door in an interior wall, and `cell` is null when the
  // click was on an outer door's symbol rather than a floor tile.
  function showFloorContextMenu(x, y, cell, door) {
    closeRackContextMenu();
    var menu = document.createElement('div');
    menu.className = 'hr-ctx-menu';
    var html = '';
    if (door) {
      var lastDoor = !door.wall && deps.room.perimeterDoors(state).length < 2;
      html += '<button data-ctx="flip-door">Flip Hinge</button>' +
              '<button data-ctx="remove-door"' +
                (lastDoor ? ' disabled title="' + esc(wallRefusal('last-door')) + '"' : '') + '>Remove Door</button>';
      if (cell) html += '<div class="hr-ctx-sep" role="separator"></div>';
    }
    // F26: blocked floor is not floor, so it offers only Unblock Area.
    // CFG3: Block Square Foot blocks the foot square of the grid under the
    // pointer; Unblock Area clears the whole blocked area it touches.
    if (cell) {
      html += deps.room.isBlocked(state, cell.x, cell.y)
        ? '<button data-ctx="unblock-tile">Unblock Area</button>'
        : '<button data-ctx="add-rack-here">Add Rack</button>' +
          '<button data-ctx="paste-here"' + (rackClipboard ? '' : ' disabled') + '>Paste Here</button>' +
          '<button data-ctx="block-tile">Block Square Foot</button>';
    }
    menu.innerHTML = html;
    document.body.appendChild(menu);
    var vw = window.innerWidth, vh = window.innerHeight;
    var mw = menu.offsetWidth, mh = menu.offsetHeight;
    menu.style.left = Math.max(0, Math.min(vw - mw - 4, x)) + 'px';
    menu.style.top  = Math.max(0, Math.min(vh - mh - 4, y)) + 'px';
    menu.addEventListener('click', function (cev) {
      var b = cev.target.closest('[data-ctx]');
      if (!b || b.disabled) return;
      if (b.dataset.ctx === 'flip-door' || b.dataset.ctx === 'remove-door') {
        handleDoorCtx(b.dataset.ctx, door);
      } else if (b.dataset.ctx === 'add-rack-here') {
        var ac = (cell.cx != null && pointToStander(cell.cx, cell.cy, 'N', deps.room.modelSize(null, state))) || cell;
        var res = deps.room.addRack(state, [ac.x, ac.y], 'N');
        if (res.ok) { select({ kind: 'rack', rackId: res.rack.id }); renderRoom(); renderRack(); mutated(); }
        else toast(rackFitMessage(res.reason, res));
      } else if (b.dataset.ctx === 'paste-here' && rackClipboard) {
        // pasteRackAt calls mutated() (F11)
        pasteRackAt((cell.cx != null && pointToStander(cell.cx, cell.cy, pasteOrientation(), pasteSize())) || cell);
      } else if (b.dataset.ctx === 'block-tile' || b.dataset.ctx === 'unblock-tile') {
        var bfx = Math.floor(cell.x / 12) * 12, bfy = Math.floor(cell.y / 12) * 12;
        var bres = b.dataset.ctx === 'block-tile'
          ? deps.room.setBlockedRect(state, bfx, bfy, bfx + 12, bfy + 12, true)
          : deps.room.unblockAreaAt(state, cell.x, cell.y);
        if (bres.ok && bres.changed) { renderRoom(); renderRack(); renderDetails(); mutated(); }
        else if (!bres.ok) toast(blockRefusal(bres.reason));
      }
      closeRackContextMenu();
    });
    ctxDocClose = function (ev) {
      if (menu.contains(ev.target)) return;
      closeRackContextMenu();
    };
    setTimeout(function () {
      if (ctxDocClose) document.addEventListener('mousedown', ctxDocClose);
    }, 0);
    ctxEscClose = function (ev) { if (ev.key === 'Escape') closeRackContextMenu(); };
    document.addEventListener('keydown', ctxEscClose);
    ctxMenuEl = menu;
  }

  // W4: Flip Hinge / Remove Door from the floor's right-click menu.
  function handleDoorCtx(action, door) {
    var R = deps.room, w = door.wall, res;
    if (action === 'flip-door') {
      res = w ? R.flipWallDoor(state, w.o, w.x, w.y) : R.flipPerimeterDoor(state, door.idx);
    } else {
      res = w ? R.setWallDoor(state, w.o, w.x, w.y, false) : R.removePerimeterDoor(state, door.idx);
    }
    if (res.ok) { renderRoom(); renderRack(); renderDetails(); mutated(); }
    else toast(wallRefusal(res.reason));
  }

  function closeRackContextMenu() {
    if (ctxMenuEl && ctxMenuEl.parentNode) ctxMenuEl.parentNode.removeChild(ctxMenuEl);
    ctxMenuEl = null;
    if (ctxDocClose) { document.removeEventListener('mousedown', ctxDocClose); ctxDocClose = null; }
    if (ctxEscClose) { document.removeEventListener('keydown',   ctxEscClose); ctxEscClose = null; }
  }

  function handleRackCtx(action, rackId) {
    if (action === 'copy') {
      var r = deps.room.findRack(state, rackId);
      if (r) {
        rackClipboard = JSON.parse(JSON.stringify(r));
        lastClipboardKind = 'rack';
        toast('Rack copied.');
      }
      return;
    }
    if (action === 'paste') {
      if (!rackClipboard) return;
      var src = deps.room.findRack(state, rackId);
      var cell = src ? findEmptyAdjacentCell(src.gridCell) : null;
      if (!cell) { toast('No empty tile to paste into.'); return; }
      pasteRackAt(cell);                            // pasteRackAt calls mutated() (F11)
      return;
    }
    if (action === 'rotate') {
      deps.room.rotateRack(state, rackId);
      renderRoom(); renderRack(); mutated();
      return;
    }
    if (action && action.indexOf('color:') === 0) {
      var hex = action.slice('color:'.length);
      var newColor = (hex === 'reset') ? null : hex;
      deps.room.editRack(state, rackId, { color: newColor });
      renderRacks(); renderRack(); renderDetails(); mutated();
      return;
    }
    if (action === 'properties') {
      // Select the rack so the details pane (Edit section) surfaces the
      // Description textarea + Color picker. Then scroll the details pane
      // up so the Edit fields are visible.
      select({ kind: 'rack', rackId: rackId });
      var desc = els.details && els.details.querySelector('[data-edit-rack="description"]');
      if (desc) {
        desc.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        try { desc.focus(); } catch (e) { /* ignore */ }
      }
      return;
    }
    if (action === 'delete') {
      deps.room.removeRack(state, rackId);
      if (ui.selection.rackId === rackId) select({ kind: 'none' });
      renderRoom(); renderRack(); renderDetails(); mutated();
      return;
    }
  }

  // The orientation a pasted rack will have (the copied rack's), and its
  // frame model and size (CFG3: each model has its own).
  function pasteOrientation() { return (rackClipboard && rackClipboard.orientation) || 'N'; }
  function pasteModel() { return (rackClipboard && rackClipboard.modelCid) || null; }
  function pasteSize() { return deps.room.modelSize(pasteModel(), state); }
  function pasteFits(x, y) {
    return deps.room.footprintFits(state, [x, y], pasteOrientation(), null, pasteModel());
  }

  // A neighbor of `cell` where the pasted rack's whole footprint fits: in
  // bounds, on real floor (F26) and clear of other racks. CFG3: one
  // footprint over (its width along the row, its depth plus rear clearance
  // across it).
  function findEmptyAdjacentCell(cell) {
    var dx = [1, 0, -1, 0, 1, 1, -1, -1];
    var dy = [0, 1, 0, -1, 1, -1, 1, -1];
    var o = pasteOrientation(), sz = pasteSize(), ew = (o === 'E' || o === 'W');
    var deep = sz.d + gm().REAR_CLEAR_IN, sx = ew ? deep : sz.w, sy = ew ? sz.w : deep;
    for (var i = 0; i < dx.length; i++) {
      var x = cell[0] + dx[i] * sx, y = cell[1] + dy[i] * sy;
      if (pasteFits(x, y).ok) return { x: x, y: y };
    }
    return null;
  }

  function pasteRackAt(cell) {
    var src = rackClipboard;
    // Check the whole footprint before pasting (the back tile too), so a
    // paste can't overlap a rack, cross a wall or land on a blocked tile.
    var fit = pasteFits(cell.x, cell.y);
    if (!fit.ok) { toast(rackFitMessage(fit.reason, fit)); return; }
    // R5 + F28: the copy keeps the frame model, its price and lease, the
    // buy/lease choice, color and description (the label re-numbers).
    var newRack = deps.room.createRack({
      gridCell: [cell.x, cell.y],
      orientation: src.orientation,
      modelCid: src.modelCid,
      customCatalog: state.customCatalog,
      rackUnits: src.rackUnits,
      maxWatts: src.maxWatts,
      capFromPdus: !!src.capFromPdus,   // R7
      traffic: src.traffic || null,     // N13: createRack copies it
      cost: src.cost,
      rentUsdMo: src.rentUsdMo,
      rent: src.rent,
      color: src.color,
      description: src.description
    });
    // Replay each device slot with a fresh deviceId so it's distinct
    // from the source rack's instances.
    for (var i = 0; i < src.slots.length && i < newRack.slots.length; i++) {
      var s = src.slots[i];
      if (s && s.cid) {
        var rec = { u: s.u, deviceId: deps.room.nextId('d'), cid: s.cid };
        if (s.locked) rec.locked = true;
        if (s.rent) rec.rent = true;       // F28: a leased device stays leased
        newRack.slots[i] = rec;
      }
    }
    (src.rails || []).forEach(function (s, ri) {       // R6: and its side rails
      if (!s || !s.cid) return;
      var rec = { u: s.u, deviceId: deps.room.nextId('d'), cid: s.cid };
      if (s.locked) rec.locked = true;
      if (s.rent) rec.rent = true;
      newRack.rails[ri] = rec;
    });
    state.racks.push(newRack);
    select({ kind: 'rack', rackId: newRack.id });
    renderRoom(); renderRack(); renderDetails();
    // F11: route the paste through the mutate chokepoint so it recomputes AND
    // pushes an undo snapshot. Centralized here (not at each caller) so no
    // paste path can forget it - the pasted rack is now undoable.
    mutated();
    toast('Rack pasted.');
  }

  // ── device (in-rack) context menu ────────────────────────────────────

  var deviceClipboard = null;          // { cid, locked }

  function showDeviceContextMenu(x, y, rackId, uStart) {
    closeRackContextMenu();
    var r = deps.room.findRack(state, rackId);
    if (!r) return;
    var sl = deps.room.slotAt(r, uStart);
    if (!sl || !sl.cid) return;
    var locked = !!sl.locked;
    var menu = document.createElement('div');
    menu.className = 'hr-ctx-menu';
    menu.innerHTML =
      '<button data-ctx="edit-dev-props"' + (locked ? ' disabled title="Unlock first"' : '') + '>Edit Properties</button>' +
      '<button data-ctx="copy-dev">Copy</button>' +
      '<button data-ctx="paste-dev"' + (deviceClipboard ? '' : ' disabled') + '>Paste</button>' +
      '<button data-ctx="delete-dev" class="hr-ctx-danger"' +
        (locked ? ' disabled title="Unlock first"' : '') + '>Delete</button>';
    document.body.appendChild(menu);
    var vw = window.innerWidth, vh = window.innerHeight;
    menu.style.left = Math.max(0, Math.min(vw - menu.offsetWidth - 4, x)) + 'px';
    menu.style.top  = Math.max(0, Math.min(vh - menu.offsetHeight - 4, y)) + 'px';
    menu.addEventListener('click', function (cev) {
      var b = cev.target.closest('[data-ctx]');
      if (!b || b.disabled) return;
      handleDeviceCtx(b.dataset.ctx, rackId, uStart);
      closeRackContextMenu();
    });
    wireCtxClose(menu);
    ctxMenuEl = menu;
  }

  function showEmptySlotContextMenu(x, y, rackId, u) {
    closeRackContextMenu();
    var menu = document.createElement('div');
    menu.className = 'hr-ctx-menu';
    menu.innerHTML = '<button data-ctx="paste-here-dev">Paste Here</button>';
    document.body.appendChild(menu);
    var vw = window.innerWidth, vh = window.innerHeight;
    menu.style.left = Math.max(0, Math.min(vw - menu.offsetWidth - 4, x)) + 'px';
    menu.style.top  = Math.max(0, Math.min(vh - menu.offsetHeight - 4, y)) + 'px';
    menu.addEventListener('click', function (cev) {
      var b = cev.target.closest('[data-ctx]');
      if (!b) return;
      if (b.dataset.ctx === 'paste-here-dev' && deviceClipboard) {
        pasteDeviceAt(rackId, u);
      }
      closeRackContextMenu();
    });
    wireCtxClose(menu);
    ctxMenuEl = menu;
  }

  // Shared close-on-outside-click + Escape wiring for any context menu.
  function wireCtxClose(menu) {
    ctxDocClose = function (ev) {
      if (menu.contains(ev.target)) return;
      closeRackContextMenu();
    };
    setTimeout(function () {
      if (ctxDocClose) document.addEventListener('mousedown', ctxDocClose);
    }, 0);
    ctxEscClose = function (ev) { if (ev.key === 'Escape') closeRackContextMenu(); };
    document.addEventListener('keydown', ctxEscClose);
  }

  function handleDeviceCtx(action, rackId, uStart) {
    var r = deps.room.findRack(state, rackId);
    var sl = r && deps.room.slotAt(r, uStart);
    if (!r || !sl || !sl.cid) return;
    if (action === 'edit-dev-props') {
      showEditPropertiesModal(rackId, uStart);
      return;
    }
    if (action === 'copy-dev') {
      deviceClipboard = { cid: sl.cid, locked: !!sl.locked };
      lastClipboardKind = 'device';
      toast('Device copied.');
      return;
    }
    if (action === 'paste-dev') {
      if (!deviceClipboard) return;
      var entry = deps.data.getEntry(deviceClipboard.cid, state.customCatalog);
      if (!entry) { toast('Catalog entry missing for paste.'); return; }
      var span = entry.u || 1;
      var u = findEmptyContiguousSlot(r, span);
      if (u == null) { toast('No free space for this device.'); return; }
      var res = deps.room.placeDevice(state, rackId, u, entry,
        { locked: deviceClipboard.locked });
      if (res.ok) {
        select({ kind: 'device', rackId: rackId, uStart: u });
        renderRack(); renderDetails(); mutated();
      } else if (res.reason === 'overlap') {
        toast('Slot collision.');
      }
      return;
    }
    if (action === 'delete-dev') {
      var rem = deps.room.removeDevice(state, rackId, uStart);
      if (rem.ok) {
        if (ui.selection.kind === 'device' &&
            ui.selection.rackId === rackId &&
            ui.selection.uStart === uStart) {
          select({ kind: 'rack', rackId: rackId });
        }
        renderRack(); renderDetails(); mutated();
      } else if (rem.reason === 'locked') {
        toast('Device is locked; unlock first.');
      }
    }
  }

  function pasteDeviceAt(rackId, u) {
    if (!deviceClipboard) return;
    var entry = deps.data.getEntry(deviceClipboard.cid, state.customCatalog);
    if (!entry) { toast('Catalog entry missing for paste.'); return; }
    var res = deps.room.placeDevice(state, rackId, u, entry,
      { locked: deviceClipboard.locked });
    if (res.ok) {
      select({ kind: 'device', rackId: rackId, uStart: u });
      renderRack(); renderDetails(); mutated();
    } else if (res.reason === 'overlap') {
      toast('Not enough room here.');
    } else if (railRefusal(res.reason)) {
      toast(railRefusal(res.reason));                                  // R6
    }
  }

  function findEmptyContiguousSlot(rack, span) {
    for (var u = 0; u + span <= rack.slots.length; u++) {
      if (deps.room.slotsFree(rack, u, span)) return u;
    }
    return null;
  }

  // ── UI10: Edit Properties modal ──────────────────────────────────────
  //
  // Opens a modal pre-filled with every catalog spec for the device at
  // (rackId, uStart). Applying the form calls
  // `room.editDeviceProperties`, which forks builtin entries into the
  // build's customCatalog under a fresh `<base>-cN` id (rewriting the
  // slot's cid) or mutates an already-custom entry in place. Locked
  // devices refuse the edit; u-height changes that wouldn't fit at the
  // current slot refuse with a toast. The modal HTML lives in ui.js so
  // it can reach `deps` directly without expanding the menu.js dispatch.

  function showEditPropertiesModal(rackId, uStart) {
    if (!NS.menu || !NS.menu.showModal) return;
    var r = deps.room.findRack(state, rackId);
    var sl = r ? deps.room.slotAt(r, uStart) : null;
    if (!sl || !sl.cid) return;
    if (sl.locked) { toast('Device is locked: unlock it first.'); return; }
    var entry = deps.data.getEntry(sl.cid, state.customCatalog);
    if (!entry) { toast('Catalog entry missing.'); return; }

    var willFork = !customCatalogHas(entry.id);
    var rackLabel = deps.room.labelFor(state, r);
    NS.menu.showModal(buildEditPropsHtml(entry, rackLabel, uStart, willFork));

    var apply = document.querySelector('#hr-modal [data-act-prop="apply"]');
    if (apply) {
      apply.addEventListener('click', function () {
        applyEditProps(rackId, uStart);
      });
    }
    // Show/hide the VMs/GPUs/Storage fields live as the category changes -
    // a switch is a network device and never has them.
    var catSel = document.getElementById('hr-ep-cat');
    var compute = document.getElementById('hr-ep-compute');
    if (catSel && compute) {
      catSel.addEventListener('change', function () {
        compute.style.display = (this.value === 'switch') ? 'none' : '';
      });
    }
  }

  // UI41: how many devices in the build use a catalog id, and in how many
  // racks (side rails included).
  function copiesOf(cid) {
    var n = 0, racks = 0;
    (state.racks || []).forEach(function (r) {
      var here = 0;
      (r.slots || []).concat(r.rails || []).forEach(function (s) { if (s && s.cid === cid) here++; });
      if (here) { n += here; racks++; }
    });
    return { n: n, racks: racks };
  }
  // UI41: the inline editor's note when its fields change more than this device.
  function sharedNoteHtml(e) {
    if (!e || !customCatalogHas(e.id)) return '';
    var c = copiesOf(e.id);
    if (c.n < 2) return '';
    return '<p class="hr-field-note hr-shared-note"><b>Shared:</b> these fields change all ' + c.n +
           ' copies of this device in the build' + (c.racks > 1 ? ' (in ' + c.racks + ' racks)' : '') + ', not just this one.</p>';
  }

  function customCatalogHas(id) {
    if (!state.customCatalog) return false;
    for (var i = 0; i < state.customCatalog.length; i++) {
      if (state.customCatalog[i] && state.customCatalog[i].id === id) return true;
    }
    return false;
  }

  function buildEditPropsHtml(e, rackLabel, uStart, willFork) {
    var abilities = (e.abilities || []).join(', ');
    var cp = copiesOf(e.id);   // UI41
    var srcNote = willFork
      ? 'Editing forks <b>' + esc(e.id) + '</b> into this build\'s custom catalog so the change rides inside the share code without disturbing other instances of the original.'
      : (cp.n > 1
        ? '<b>Shared:</b> ' + cp.n + ' devices in this build' + (cp.racks > 1 ? ', in ' + cp.racks + ' racks,' : '') +
          ' use <b>' + esc(e.id) + '</b>, so editing it changes all of them, not just this one.'
        : 'Editing <b>' + esc(e.id) + '</b> in place; a copy placed later shares the change.');
    var bwUp   = (e.bwUpBps   || 0) / 1e9;
    var bwDown = (e.bwDownBps || 0) / 1e9;
    var catOpts = deps.data.CATEGORIES.map(function (c) {
      return '<option value="' + c + '"' + (c === e.category ? ' selected' : '') + '>' + c + '</option>';
    }).join('');
    return [
      '<h2>Edit Properties</h2>',
      '<p class="hr-muted">' + esc(rackTitle(rackLabel)) + ' &middot; ' +
        (deps.room.isRailU(uStart) ? railName(uStart) : 'U' + (uStart + 1)) + '</p>',
      '<p class="hr-muted">' + srcNote + '</p>',
      '<label class="hr-field"><b>Name</b>     <input id="hr-ep-name"  value="' + esc(e.name || '') + '"></label>',
      '<label class="hr-field"><b>Category</b> <select id="hr-ep-cat">' + catOpts + '</select></label>',
      // A 0U device keeps 0 (it used to save as 1U); one on a side rail (R6) can't change.
      '<label class="hr-field"><b>U size</b>   <input type="number" min="0" max="20" id="hr-ep-u" value="' + (e.u != null ? e.u : 1) + '"' +
        (deps.room.isRailU(uStart) ? ' disabled title="A device on a side rail stays 0U"' : '') + '></label>',
      '<label class="hr-field"><b>Cost ($)</b> <input type="number" min="0" id="hr-ep-cost"  value="' + (e.cost  || 0) + '"></label>',
      '<label class="hr-field"><b>Watts</b>    <input type="number" min="0" id="hr-ep-watts" value="' + (e.watts || 0) + '"></label>',
      '<label class="hr-field"><b>Uplink Gbps</b>   <input type="number" min="0" step="0.1" id="hr-ep-up"   value="' + bwUp   + '"></label>',
      '<label class="hr-field"><b>Downlink Gbps</b> <input type="number" min="0" step="0.1" id="hr-ep-down" value="' + bwDown + '"></label>',
      // VMs/GPUs/Storage hidden for switches (network device); the wrapper
      // is toggled live by the Category select (see showEditPropertiesModal).
      '<div id="hr-ep-compute"' + (e.category === 'switch' ? ' style="display:none"' : '') + '>',
      '<label class="hr-field"><b>VMs</b>      <input type="number" min="0" id="hr-ep-vm"  value="' + (e.vmCapacity || 0) + '"></label>',
      '<label class="hr-field"><b>GPUs</b>     <input type="number" min="0" id="hr-ep-gpu" value="' + (e.gpuCount   || 0) + '"></label>',
      '<label class="hr-field"><b>Storage TB</b><input type="number" min="0" id="hr-ep-stg" value="' + (e.storageTB || 0) + '"></label>',
      '</div>',
      '<label class="hr-field"><b>Plug style</b><input id="hr-ep-plug" value="' + esc(e.plugStyle || '') + '" placeholder="e.g. NEMA L6-30"></label>',
      '<label class="hr-field"><b>UPS runtime (min)</b><input type="number" min="0" id="hr-ep-rt" value="' + (e.runtimeMinAtLoad || 0) + '"></label>',
      '<label class="hr-field"><b>Vendor</b>   <input id="hr-ep-vendor" value="' + esc(e.vendor || '') + '"></label>',
      '<label class="hr-field"><b>Model</b>    <input id="hr-ep-model"  value="' + esc(e.model  || '') + '"></label>',
      '<label class="hr-field hr-field-block"><b>Abilities</b><input id="hr-ep-abilities" value="' + esc(abilities) + '" placeholder="compute, vm, db (comma-separated)"></label>',
      '<div class="hr-modal-actions">',
        '<button data-act-prop="apply">Apply</button>',
        '<button data-act="modal-close">Cancel</button>',
      '</div>'
    ].join('');
  }

  function applyEditProps(rackId, uStart) {
    var f = function (id) {
      var el = document.getElementById(id);
      return el ? el.value : '';
    };
    var nameVal = String(f('hr-ep-name')).trim();
    var patch = {
      name:        nameVal,                              // empty falls through to the existing name (required field)
      category:    f('hr-ep-cat'),
      u:           Math.max(0, parseInt(f('hr-ep-u'), 10) || 0),
      cost:        Math.max(0, +f('hr-ep-cost')  || 0),
      watts:       Math.max(0, +f('hr-ep-watts') || 0),
      bwUpBps:     Math.max(0, +f('hr-ep-up')    || 0) * 1e9,
      bwDownBps:   Math.max(0, +f('hr-ep-down')  || 0) * 1e9,
      vmCapacity:  Math.max(0, +f('hr-ep-vm')    || 0),
      gpuCount:    Math.max(0, +f('hr-ep-gpu')   || 0),
      storageTB:   Math.max(0, +f('hr-ep-stg')   || 0),
      plugStyle:   String(f('hr-ep-plug')).trim(),
      runtimeMinAtLoad: Math.max(0, +f('hr-ep-rt') || 0),
      vendor:      String(f('hr-ep-vendor')).trim(),
      model:       String(f('hr-ep-model')).trim(),
      abilities:   String(f('hr-ep-abilities')).split(',')
                     .map(function (s) { return s.trim(); })
                     .filter(Boolean)
    };
    var res = deps.room.editDeviceProperties(state, rackId, uStart, patch);
    if (!res.ok) {
      if (res.reason === 'locked')      toast('Device is locked: unlock it first.');
      else if (res.reason === 'overlap') toast('New U-height does not fit at this position.');
      else                              toast('Edit failed: ' + (res.reason || 'unknown'));
      return;
    }
    NS.menu.closeModal();
    toast(res.forked ? ('Forked to ' + res.id) : 'Properties updated.');
    renderRoom(); renderRack(); renderDetails(); renderPalette(); mutated();
  }

  // ── keyboard copy / paste ────────────────────────────────────────────
  //
  // Ctrl+C copies the current selection (rack or device). Ctrl+V (and
  // Ctrl+P, per user spec) pastes whichever clipboard was filled most
  // recently. Sets `lastClipboardKind` so the paste path knows which
  // payload to use - both `rackClipboard` and `deviceClipboard` can
  // hold content simultaneously without either kind shadowing the
  // other.

  var lastClipboardKind = null;        // 'rack' | 'device' | 'coolSource' | 'uplink'
  var coolClipboard = null;            // { kind, role, cfm, supplyTempF, cost, watts }
  var uplinkClipboard = null;          // { maxBps, cost, watts, costMo }
  var lastMouseX = 0, lastMouseY = 0;  // tracked from document mousemove for cursor-targeted paste

  function copySelection() {
    if (ui.selection.kind === 'rack') {
      var r = selectedRack();
      if (!r) return false;
      rackClipboard = JSON.parse(JSON.stringify(r));
      lastClipboardKind = 'rack';
      toast('Rack copied.');
      return true;
    }
    if (ui.selection.kind === 'device') {
      var rk = selectedRack();
      var sl = rk && deps.room.slotAt(rk, ui.selection.uStart);
      if (!sl || !sl.cid) return false;
      deviceClipboard = { cid: sl.cid, locked: !!sl.locked };
      lastClipboardKind = 'device';
      toast('Device copied.');
      return true;
    }
    if (ui.selection.kind === 'coolSource') {
      var cs = deps.room.findCoolSource(state, ui.selection.csId);
      if (!cs) return false;
      coolClipboard = { kind: cs.kind, role: cs.role || 'supply', cfm: cs.cfm,
                        supplyTempF: cs.supplyTempF, cost: cs.cost, watts: cs.watts,
                        orientation: cs.orientation, widthIn: cs.widthIn, depthIn: cs.depthIn };
      lastClipboardKind = 'coolSource';
      toast('Cooling source copied.');
      return true;
    }
    if (ui.selection.kind === 'uplink') {
      var up = deps.room.findUplink(state, ui.selection.upId);
      if (!up) return false;
      uplinkClipboard = { maxBps: up.maxBps, cost: up.cost, watts: up.watts, costMo: up.costMo,
                          kind: up.kind, name: up.name, media: up.media, demandBps: up.demandBps };   // N9
      lastClipboardKind = 'uplink';
      toast(up.kind === 'site' ? 'Site copied.' : 'Uplink copied.');
      return true;
    }
    return false;
  }

  function pasteFromClipboard() {
    if (lastClipboardKind === 'rack' && rackClipboard) return pasteRackFromKeyboard();
    if (lastClipboardKind === 'device' && deviceClipboard) return pasteDeviceFromKeyboard();
    if (lastClipboardKind === 'coolSource' && coolClipboard) return pasteCoolAuto(null);
    if (lastClipboardKind === 'uplink' && uplinkClipboard) return pasteUplinkAuto(null);
    // Fall back: try whichever clipboard has content.
    if (rackClipboard) return pasteRackFromKeyboard();
    if (deviceClipboard) return pasteDeviceFromKeyboard();
    if (coolClipboard) return pasteCoolAuto(null);
    if (uplinkClipboard) return pasteUplinkAuto(null);
    toast('Nothing to paste.');
    return false;
  }

  // ── cooling-source / uplink paste (parity with rack/device) ──────────
  // addXFromClipboard re-adds the copied spec at a tile (room.add* generates a
  // fresh id); placeXResult selects + renders + snapshots on success. pasteXAt
  // targets an explicit tile (empty-tile menu); pasteXAuto prefers the tile
  // under the cursor, then the origin's neighbors, then the first free tile
  // (keyboard / object-menu paste). Cool sources only collide same-kind +
  // same-role + same-tile; uplinks collide on any same-tile uplink.

  function addCoolFromClipboard(x, y) {
    return deps.room.addCoolSource(state, coolClipboard.kind, [x, y], {
      role: coolClipboard.role, cfm: coolClipboard.cfm, supplyTempF: coolClipboard.supplyTempF,
      cost: coolClipboard.cost, watts: coolClipboard.watts, orientation: coolClipboard.orientation,
      widthIn: coolClipboard.widthIn, depthIn: coolClipboard.depthIn });
  }
  function placeCoolResult(res) {
    if (!res.ok) return false;
    select({ kind: 'coolSource', csId: res.source.id });
    renderCoolSources(); mutated();
    toast('Cooling source pasted.');
    return true;
  }
  function pasteCoolAt(cell) {
    if (!coolClipboard || !cell) return false;
    var res = addCoolFromClipboard(cell.x, cell.y);
    if (placeCoolResult(res)) return true;
    toast(res.reason === 'occupied' ? 'A matching cooling source is already on that tile.' : 'Out of bounds.');
    return false;
  }
  function pasteCoolAuto(origin) {
    if (!coolClipboard) return false;
    var inrow = coolClipboard.kind === 'inrow';
    var cell = inrow ? standerUnderCursor(coolClipboard.orientation, deps.room.inrowSize(coolClipboard))
                     : blockUnderCursor(gm().COOL_IN);
    if (cell && placeCoolResult(addCoolFromClipboard(cell.x, cell.y))) return true;
    var nbrs = origin ? neighborTiles(origin.gridCell, inrow ? deps.room.inrowSize(coolClipboard).w : gm().COOL_IN) : [];
    for (var i = 0; i < nbrs.length; i++) {
      if (placeCoolResult(addCoolFromClipboard(nbrs[i][0], nbrs[i][1]))) return true;
    }
    for (var y = 0; y < state.heightTiles; y += SCAN_IN) {
      for (var x = 0; x < state.widthTiles; x += SCAN_IN) {
        if (placeCoolResult(addCoolFromClipboard(x, y))) return true;
      }
    }
    toast('No free tile to paste the cooling source.');
    return true;
  }

  function addUplinkFromClipboard(x, y) {
    return deps.room.addUplink(state, [x, y], {
      maxBps: uplinkClipboard.maxBps, cost: uplinkClipboard.cost,
      watts: uplinkClipboard.watts, costMo: uplinkClipboard.costMo,
      kind: uplinkClipboard.kind, name: uplinkClipboard.name, media: uplinkClipboard.media,
      demandBps: uplinkClipboard.demandBps });
  }
  function placeUplinkResult(res) {
    if (!res.ok) return false;
    select({ kind: 'uplink', upId: res.uplink.id });
    renderConnections(); mutated();
    toast('Uplink pasted.');
    return true;
  }
  function pasteUplinkAt(cell) {
    if (!uplinkClipboard || !cell) return false;
    var res = addUplinkFromClipboard(cell.x, cell.y);
    if (placeUplinkResult(res)) return true;
    toast(res.reason === 'occupied' ? 'An uplink is already on that tile.' : 'Out of bounds.');
    return false;
  }
  function pasteUplinkAuto(origin) {
    if (!uplinkClipboard) return false;
    var usz = deps.room.uplinkSize(uplinkClipboard);
    var cell = blockUnderCursor(usz);
    if (cell && placeUplinkResult(addUplinkFromClipboard(cell.x, cell.y))) return true;
    var nbrs = origin ? neighborTiles(origin.gridCell, usz) : [];
    for (var i = 0; i < nbrs.length; i++) {
      if (placeUplinkResult(addUplinkFromClipboard(nbrs[i][0], nbrs[i][1]))) return true;
    }
    for (var y = 0; y < state.heightTiles; y += SCAN_IN) {
      for (var x = 0; x < state.widthTiles; x += SCAN_IN) {
        if (placeUplinkResult(addUplinkFromClipboard(x, y))) return true;
      }
    }
    toast('No free tile to paste the uplink.');
    return true;
  }

  // In-bounds 4-neighbors of a [x,y] tile, `step` inches away (paste-near
  // preference). CFG3: the step is the item's size, 24 in by default.
  function neighborTiles(cell, step) {
    var x = cell[0] | 0, y = cell[1] | 0, out = [], k = step || gm().COOL_IN;
    var cand = [[x + k, y], [x, y + k], [x - k, y], [x, y - k]];
    for (var i = 0; i < cand.length; i++) {
      var nx = cand[i][0], ny = cand[i][1];
      if (nx >= 0 && ny >= 0 && nx < state.widthTiles && ny < state.heightTiles) out.push([nx, ny]);
    }
    return out;
  }

  function pasteRackFromKeyboard() {
    // Prefer the tile under the cursor when the cursor is over the
    // room. If that tile is occupied (or the cursor is elsewhere),
    // fall back to nearest-empty adjacent to whatever's anchoring
    // the user's attention (selected rack → first rack → first empty).
    var cell = standerUnderCursor(pasteOrientation(), pasteSize());   // CFG3: centered on the pointer
    if (cell && !pasteFits(cell.x, cell.y).ok) {
      cell = findEmptyAdjacentCell([cell.x, cell.y]);
    }
    if (!cell) {
      var anchor = null;
      if (ui.selection.kind === 'rack' || ui.selection.kind === 'device') {
        anchor = deps.room.findRack(state, ui.selection.rackId);
      }
      if (!anchor && state.racks.length) anchor = state.racks[0];
      cell = anchor ? findEmptyAdjacentCell(anchor.gridCell) : null;
      // F33: a rack boxed in by its row (racks and in-row coolers on every
      // side) still pastes, on the first free spot.
      if (!cell) cell = findFirstEmptyCell();
    }
    if (!cell) { toast('No empty tile to paste into.'); return true; }
    pasteRackAt(cell);                              // pasteRackAt calls mutated() (F11)
    return true;
  }

  // Returns the room cell under the current mouse cursor, or null if
  // the cursor isn't currently over the room view.
  function cellUnderCursor() {
    if (!els.roomView) return null;
    var rect = els.roomView.getBoundingClientRect();
    if (lastMouseX < rect.left || lastMouseX > rect.right ||
        lastMouseY < rect.top  || lastMouseY > rect.bottom) return null;
    return pointToCell(lastMouseX, lastMouseY);
  }
  // CFG3: the same, as the gridCell that centers a rack or in-row cooler of
  // size `sz` facing `o` on the cursor, or the top-left of a `size` square.
  function standerUnderCursor(o, sz) {
    return cellUnderCursor() ? pointToStander(lastMouseX, lastMouseY, o, sz) : null;
  }
  function blockUnderCursor(size) {
    return cellUnderCursor() ? pointToBlock(lastMouseX, lastMouseY, size) : null;
  }

  function pasteDeviceFromKeyboard() {
    // Need a target rack. Use the currently-selected rack/device's
    // rack, or fall back to the first rack in the room.
    var rackId = null;
    if (ui.selection.kind === 'rack' || ui.selection.kind === 'device') {
      rackId = ui.selection.rackId;
    } else if (state.racks.length) {
      rackId = state.racks[0].id;
    }
    if (!rackId) { toast('No rack to paste into.'); return true; }
    var r = deps.room.findRack(state, rackId);
    if (!r) return true;
    var entry = deps.data.getEntry(deviceClipboard.cid, state.customCatalog);
    if (!entry) { toast('Catalog entry missing for paste.'); return true; }
    var span = entry.u || 1;
    var u = findEmptyContiguousSlot(r, span);
    if (u == null) { toast('No free space for this device.'); return true; }
    var res = deps.room.placeDevice(state, rackId, u, entry,
      { locked: deviceClipboard.locked });
    if (res.ok) {
      select({ kind: 'device', rackId: rackId, uStart: u });
      renderRack(); renderDetails(); mutated();
    }
    return true;
  }

  // First spot (row by row, SCAN_IN apart) where the pasted rack fits: its
  // whole footprint on real floor (not blocked, F26) and clear of others.
  function findFirstEmptyCell() {
    for (var y = 0; y < state.heightTiles; y += SCAN_IN) {
      for (var x = 0; x < state.widthTiles; x += SCAN_IN) {
        if (pasteFits(x, y).ok) return { x: x, y: y };
      }
    }
    return null;
  }

  // ── blocked tiles (F26) ──────────────────────────────────────────────

  function blockRefusal(reason) {
    if (reason === 'occupied') return 'Something stands there. Move it first.';
    if (reason === 'door')     return 'A door opens onto that floor. Move the door first.';
    if (reason === 'view-only') return 'View-only: the build cannot be changed.';
    return 'Out of bounds.';
  }

  // F26/W1/W3: the tools armed from the Data Center Floor pane. Each takes
  // every left-click on the room until Esc or its button puts it down.
  function isFloorTool(a) { return a === 'block-tiles' || a === 'draw-walls' || a === 'add-doors'; }

  // Why a rack can't go where it was dropped. UX2: `res` is the refusal,
  // whose `blocked` flag tells blocked floor from past the room's edge.
  function rackFitMessage(reason, res) {
    if (reason === 'occupied') return 'A rack already sits here.';
    if (reason === 'wall')     return "A rack can't straddle a wall.";
    if (res && res.blocked)    return "A rack can't stand on blocked floor.";
    return 'Out of bounds.';
  }

  // The Block Tiles tool: the first foot square pressed decides the stroke
  // (block open floor, unblock blocked floor) and every foot square of the
  // grid the pointer then drags across gets the same change. Shift+drag
  // fills the rectangle between the first inch and the last instead (W1),
  // to the inch. One undo step per stroke.
  function startBlockPaint(ev) {
    var cell = pointToCell(ev.clientX, ev.clientY);
    if (!cell) return;
    ev.preventDefault();
    if (ev.shiftKey) { startBlockRect(cell); return; }
    var stroke = { on: !deps.room.isBlocked(state, cell.x, cell.y), changed: 0, refused: null, last: null };
    function paint(c) {
      if (!c) return;
      var fx = Math.floor(c.x / 12) * 12, fy = Math.floor(c.y / 12) * 12, key = fx + ',' + fy;
      if (key === stroke.last) return;
      stroke.last = key;
      var res = deps.room.setBlockedRect(state, fx, fy, fx + 12, fy + 12, stroke.on);
      if (res.ok && res.changed) { stroke.changed++; renderWalls(); }
      else if (!res.ok && !stroke.refused) stroke.refused = res.reason;
    }
    function move(e) { paint(pointToCell(e.clientX, e.clientY)); }
    function up() {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
      if (stroke.changed) { renderRoom(); renderRack(); renderDetails(); mutated(); }
      if (stroke.refused) toast(blockRefusal(stroke.refused));
    }
    paint(cell);
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
  }

  // W1: Shift+drag with Block Tiles fills a rectangle, to the inch. The
  // first inch still decides block or unblock; a dashed box previews the
  // area. CFG3: all or nothing, so a rectangle over a rack changes nothing.
  function startBlockRect(cell) {
    var on = !deps.room.isBlocked(state, cell.x, cell.y);
    var end = cell, px = ui.cellPx;
    var box = document.createElement('div');
    box.className = 'hr-block-rect' + (on ? '' : ' hr-block-rect-clear');
    els.roomWalls.appendChild(box);
    function place() {
      var x0 = Math.min(cell.x, end.x), y0 = Math.min(cell.y, end.y);
      var x1 = Math.max(cell.x, end.x), y1 = Math.max(cell.y, end.y);
      box.style.left = (x0 * px) + 'px'; box.style.top = (y0 * px) + 'px';
      box.style.width = ((x1 - x0 + 1) * px) + 'px'; box.style.height = ((y1 - y0 + 1) * px) + 'px';
    }
    function move(e) {
      var c = pointToCell(e.clientX, e.clientY);
      if (c) { end = c; place(); }
    }
    function up() {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
      if (box.parentNode) box.parentNode.removeChild(box);
      var res = deps.room.setBlockedRect(state, Math.min(cell.x, end.x), Math.min(cell.y, end.y),
                                         Math.max(cell.x, end.x) + 1, Math.max(cell.y, end.y) + 1, on);
      if (res.ok && res.changed) { renderRoom(); renderRack(); renderDetails(); mutated(); }
      else renderWalls();
      if (!res.ok) toast(blockRefusal(res.reason));
    }
    place();
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
  }

  // ── interior walls and doors (W1, W3) ────────────────────────────────

  // A screen point in tile units, measured from the room's top-left corner.
  function pointToTileUnits(clientX, clientY) {
    var rect = els.room.getBoundingClientRect();
    var px = ui.cellPx || 3;
    return { fx: (clientX - rect.left) / px, fy: (clientY - rect.top) / px };
  }

  // The tile edge nearest a point: { o:'h'|'v', x, y } in room.walls terms,
  // or, on the room's outline, { wall:'n'|'s'|'e'|'w', pos } as for doors.
  // null when the point is well outside the room.
  // CFG3: on the 1 in grid every point is within half an inch of both a
  // row line and a column line, so rounding alone can't tell the outline
  // from the floor just inside it, or say which way an interior edge runs.
  // The outline wins within EDGE_TOL_PX of the room's edge (or outside it);
  // else the nearest interior wall run, at the pointer's inch along it;
  // else the nearer grid line.
  var EDGE_TOL_PX = 8;
  function nearestEdge(clientX, clientY) {
    var W = state.widthTiles, H = state.heightTiles;
    var t = pointToTileUnits(clientX, clientY), fx = t.fx, fy = t.fy;
    if (fx < -6 || fy < -6 || fx > W + 6 || fy > H + 6) return null;   // CFG3: inches
    var gx = Math.round(fx), gy = Math.round(fy);
    var cx = Math.max(0, Math.min(W - 1, Math.floor(fx)));
    var cy = Math.max(0, Math.min(H - 1, Math.floor(fy)));
    var tol = Math.max(2, EDGE_TOL_PX / (ui.cellPx || 3));
    var dn = Math.max(0, fy), ds = Math.max(0, H - fy), dw = Math.max(0, fx), de = Math.max(0, W - fx);
    var dm = Math.min(dn, ds, dw, de);
    if (dm <= tol) {
      if (dm === dn) return { wall: 'n', pos: cx };
      if (dm === ds) return { wall: 's', pos: cx };
      if (dm === dw) return { wall: 'w', pos: cy };
      return { wall: 'e', pos: cy };
    }
    var run = wallRunNear(clientX, clientY);
    if (run) {
      return run.o === 'h'
        ? { o: 'h', x: Math.max(run.x, Math.min(run.x + run.len - 1, cx)), y: run.y }
        : { o: 'v', x: run.x, y: Math.max(run.y, Math.min(run.y + run.len - 1, cy)) };
    }
    if (Math.abs(fy - gy) <= Math.abs(fx - gx)) {
      if (gy <= 0) return { wall: 'n', pos: cx };
      if (gy >= H) return { wall: 's', pos: cx };
      return { o: 'h', x: cx, y: gy };
    }
    if (gx <= 0) return { wall: 'w', pos: cy };
    if (gx >= W) return { wall: 'e', pos: cy };
    return { o: 'v', x: gx, y: cy };
  }

  // W4: the interior door under a point: the one in the nearest edge, or
  // else the one whose swing fills the tile (the tile below an 'h' door or
  // east of a 'v' door). null when there's none.
  function interiorDoorAt(clientX, clientY) {
    // CFG3: the door whose line passes within a few pixels of the pointer.
    var t = pointToTileUnits(clientX, clientY), k = gm().DOOR_IN, h = null, v = null;
    var tol = Math.max(1, 6 / (ui.cellPx || 3)), near = null, bd = tol;
    (state.walls || []).forEach(function (w) {
      if (!w.door) return;
      var d = w.o === 'h'
        ? ((t.fx >= w.x - tol && t.fx <= w.x + k + tol) ? Math.abs(t.fy - w.y) : Infinity)
        : ((t.fy >= w.y - tol && t.fy <= w.y + k + tol) ? Math.abs(t.fx - w.x) : Infinity);
      if (d <= bd) { bd = d; near = w; }
    });
    if (near) return near;
    // Else the door whose swing square (36 in) holds the pointer.
    (state.walls || []).forEach(function (w) {
      if (!w.door || t.fx < w.x || t.fx >= w.x + k || t.fy < w.y || t.fy >= w.y + k) return;
      if (w.o === 'h') h = h || w; else v = v || w;
    });
    if (h && v) return (t.fy - h.y) <= (t.fx - v.x) ? h : v;
    return h || v;
  }

  function wallRefusal(reason) {
    if (reason === 'occupied')  return 'A rack sits across that edge. Move it first.';
    if (reason === 'blocked')   return 'A door has to open onto floor on both sides.';
    if (reason === 'duplicate') return 'There is already a door there.';
    if (reason === 'last-door') return 'A room needs at least one outer door.';
    if (reason === 'no-door')   return 'There is no door there.';
    if (reason === 'view-only') return 'View-only: the build cannot be changed.';
    return 'That is past the room.';
  }

  // CFG3: the straight run between two grid points, snapped to whichever
  // axis the pointer moved further along: { o, x, y, len } or null.
  // W5: a run along an outer wall is a part of that wall: it also carries
  // `side` and `a`, the tile it starts at along the wall.
  function runAlong(g0, g1) {
    var W = state.widthTiles, H = state.heightTiles;
    if (Math.abs(g1.x - g0.x) >= Math.abs(g1.y - g0.y)) {
      if (g1.x === g0.x) return null;
      var hx = Math.min(g0.x, g1.x), hl = Math.abs(g1.x - g0.x);
      if (g0.y <= 0) return { side: 'n', a: hx, o: 'h', x: hx, y: 0, len: hl };
      if (g0.y >= H) return { side: 's', a: hx, o: 'h', x: hx, y: H, len: hl };
      return { o: 'h', x: hx, y: g0.y, len: hl };
    }
    var vy = Math.min(g0.y, g1.y), vl = Math.abs(g1.y - g0.y);
    if (g0.x <= 0) return { side: 'w', a: vy, o: 'v', x: 0, y: vy, len: vl };
    if (g0.x >= W) return { side: 'e', a: vy, o: 'v', x: W, y: vy, len: vl };
    return { o: 'v', x: g0.x, y: vy, len: vl };
  }

  // CFG3: the interior wall run (room.wallRuns) within a few pixels of a
  // point, or null.
  function wallRunNear(clientX, clientY) {
    var t = pointToTileUnits(clientX, clientY), tol = Math.max(1, 6 / (ui.cellPx || 3)), best = null, bd = tol;
    deps.room.wallRuns(state).forEach(function (r) {
      var d = r.o === 'h'
        ? ((t.fx >= r.x - tol && t.fx <= r.x + r.len + tol) ? Math.abs(t.fy - r.y) : Infinity)
        : ((t.fy >= r.y - tol && t.fy <= r.y + r.len + tol) ? Math.abs(t.fx - r.x) : Infinity);
      if (d <= bd) { bd = d; best = r; }
    });
    return best;
  }

  // The Draw Walls tool. Dragging from a grid point draws a straight wall
  // along it, to the inch (the first inch decides build or take down, like
  // Block Tiles); a click without a drag takes down the wall under the
  // pointer, or changes it to the Draw Walls type when it is another type.
  function startWallDraw(ev) {
    var t0 = pointToTileUnits(ev.clientX, ev.clientY);
    var W = state.widthTiles, H = state.heightTiles;
    if (t0.fx < -6 || t0.fy < -6 || t0.fx > W + 6 || t0.fy > H + 6) return;
    ev.preventDefault();
    var g0 = { x: Math.max(0, Math.min(W, Math.round(t0.fx))), y: Math.max(0, Math.min(H, Math.round(t0.fy))) };
    // W5: a drag that starts on an outer wall runs along it.
    var onEdge = nearestEdge(ev.clientX, ev.clientY);
    if (onEdge && onEdge.wall === 'n') g0.y = 0;
    else if (onEdge && onEdge.wall === 's') g0.y = H;
    else if (onEdge && onEdge.wall === 'w') g0.x = 0;
    else if (onEdge && onEdge.wall === 'e') g0.x = W;
    var startX = ev.clientX, startY = ev.clientY, dragging = false, run = null;
    var type = ui.wallType || 'drywall';
    function preview() {
      renderWalls();
      if (!run) return;
      var px = ui.cellPx, th = 6;
      els.roomWalls.insertAdjacentHTML('beforeend', run.o === 'h'
        ? '<div class="hr-iwall-preview" style="left:' + (run.x * px - th / 2) + 'px;top:' + (run.y * px - th / 2) +
          'px;width:' + (run.len * px + th) + 'px;height:' + th + 'px"></div>'
        : '<div class="hr-iwall-preview" style="left:' + (run.x * px - th / 2) + 'px;top:' + (run.y * px - th / 2) +
          'px;width:' + th + 'px;height:' + (run.len * px + th) + 'px"></div>');
    }
    function move(e) {
      if (!dragging && Math.abs(e.clientX - startX) < 4 && Math.abs(e.clientY - startY) < 4) return;
      dragging = true;
      var t = pointToTileUnits(e.clientX, e.clientY);
      var g1 = { x: Math.max(0, Math.min(W, Math.round(t.fx))), y: Math.max(0, Math.min(H, Math.round(t.fy))) };
      run = runAlong(g0, g1);
      preview();
    }
    function up() {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
      var R = deps.room, res, typeName = ((deps.data.WALL_TYPES || {})[type] || {}).name || type;
      if (!dragging || !run) {
        var ed = nearestEdge(startX, startY);
        if (ed && ed.wall) {
          // W5: a click on a part of an outer wall changes it to this type,
          // or back to the wall's own type when it already is this type.
          var base = R.perimeterType(state, ed.wall), part = null;
          R.perimeterRuns(state, ed.wall).forEach(function (r) { if (ed.pos >= r.a && ed.pos < r.a + r.len) part = r; });
          if (!part || part.type === base) {
            renderWalls();
            toast('Drag along an outer wall to make part of it ' + typeName.toLowerCase() + ', or set a whole wall under Outer Walls.');
            return;
          }
          res = R.setPerimeterRun(state, ed.wall, part.a, part.len, part.type === type ? base : type);
        } else {
          var hit = wallRunNear(startX, startY);
          if (!hit) { renderWalls(); if (ed) toast('Drag along the floor to draw a wall.'); return; }
          res = R.setWallRun(state, hit.o, hit.x, hit.y, hit.len, hit.type !== type, type);
        }
      } else if (run.side) {
        // W5: along an outer wall: the first inch decides, as with a wall:
        // already this type takes the part back to the wall's own type.
        var own = R.perimeterType(state, run.side);
        var back = R.perimeterTypeAt(state, run.side, run.a) === type && type !== own;
        res = R.setPerimeterRun(state, run.side, run.a, run.len, back ? own : type);
        if (res.ok && !res.changed) toast('That part of the wall is already ' + typeName.toLowerCase() + '.');
      } else {
        var first = R.findWall(state, run.o, run.x, run.y);
        res = R.setWallRun(state, run.o, run.x, run.y, run.len, !(first && first.type === type), type);
      }
      if (res.ok && res.changed) { renderRoom(); renderRack(); renderDetails(); mutated(); }
      else renderWalls();
      if (!res.ok) toast(wallRefusal(res.reason));
    }
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
  }

  // The Add Doors tool: a click on the room's outline adds an outer door
  // there or removes the one already there; a click on an interior wall puts
  // a door in it (building a wall of the Draw Walls type past a run's end) or
  // takes out the door already there.
  // CFG3: a new door is 36 in, centered on the pointer.
  function toggleDoorAt(ev) {
    var ed = nearestEdge(ev.clientX, ev.clientY);
    if (!ed) return;
    ev.preventDefault();
    var R = deps.room, res, DI = gm().DOOR_IN, W = state.widthTiles, H = state.heightTiles;
    function done() { renderRoom(); renderRack(); renderDetails(); mutated(); }
    if (ed.wall) {
      var ds = R.perimeterDoors(state), at = -1;
      for (var i = 0; i < ds.length; i++) {
        if (ds[i].wall === ed.wall && ed.pos >= ds[i].pos && ed.pos < ds[i].pos + DI) { at = i; break; }
      }
      res = at >= 0 ? R.removePerimeterDoor(state, at) : R.addPerimeterDoor(state, ed.wall, Math.round(ed.pos - DI / 2));
      if (res.ok) done();
      else toast(wallRefusal(res.reason));
      return;
    }
    var door = interiorDoorAt(ev.clientX, ev.clientY);
    if (door) {
      res = R.setWallDoor(state, door.o, door.x, door.y, false);
    } else {
      // CFG3: a door goes in a wall. Open floor gives no wall to aim at on
      // the inch grid (nor which way it would run), so it says so instead.
      var run = wallRunNear(ev.clientX, ev.clientY);
      if (!run) { toast('Click a wall or the outline of the room to add a door. Draw Walls builds an interior wall.'); return; }
      var o = run.o, t = pointToTileUnits(ev.clientX, ev.clientY), x, y;
      if (o === 'h') {
        y = run.y;
        x = Math.max(0, Math.min(W - DI, Math.round(t.fx - DI / 2)));
      } else {
        x = run.x;
        y = Math.max(0, Math.min(H - DI, Math.round(t.fy - DI / 2)));
      }
      res = R.setWallDoor(state, o, x, y, true, ui.wallType || 'drywall');
    }
    if (res.ok && res.changed) done();
    else if (!res.ok) toast(wallRefusal(res.reason));
  }

  function wireDivider(el, axis) {
    if (!el) return;
    var dragging = false;
    el.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0) return;
      ev.preventDefault();
      dragging = true;
      el.setPointerCapture(ev.pointerId);
      el.classList.add('hr-divider-active');
    });
    el.addEventListener('pointermove', function (ev) {
      if (!dragging) return;
      if (axis === 'v') {
        // vertical split: drag changes the height of the top pane
        var rect = els.app.getBoundingClientRect();
        var pct = ((ev.clientY - rect.top) / rect.height) * 100;
        pct = Math.max(15, Math.min(85, pct));
        els.app.style.setProperty('--hr-split-v', pct.toFixed(2) + '%');
      } else {
        // UI34: the vertical divider sets the Detail pane's width, from the
        // pointer to the app's right edge.
        var rect2 = els.app.getBoundingClientRect();
        var pct2 = ((rect2.right - 4 - ev.clientX - 3) / rect2.width) * 100;
        pct2 = Math.max(15, Math.min(70, pct2));
        els.app.style.setProperty('--hr-detail-w', pct2.toFixed(2) + '%');
      }
      renderRoom();
      renderRack();
    });
    function release(ev) {
      if (!dragging) return;
      dragging = false;
      try { el.releasePointerCapture(ev.pointerId); } catch (e) {}
      el.classList.remove('hr-divider-active');
      renderRoom();
      renderRack();
    }
    el.addEventListener('pointerup', release);
    el.addEventListener('pointercancel', release);
  }

  // ── rendering: master ─────────────────────────────────────────────────

  function renderAll() {
    renderPalette();
    renderRoom();
    renderRack();
    renderDetails();
    renderArmed();
    renderScenarioTitle();
    scheduleRecompute();
  }

  // The header shows the loaded scenario's title, and the browser tab
  // carries it after the app's name; with no scenario both are plain.
  function renderScenarioTitle() {
    var sc = state && state.scenario;
    var t = sc ? String(sc.title || sc.id || '') : '';
    var el = document.getElementById('hr-header-scenario');
    if (el) {
      if (el.textContent !== t) el.textContent = t;
      el.title = t ? 'Scenario: ' + t : '';
    }
    var doc = t ? 'ECT Hotrack: ' + t : 'ECT Hotrack';
    if (document.title !== doc) document.title = doc;
  }

  // ── palette ───────────────────────────────────────────────────────────

  // The layer the palette should filter against, derived from the armed
  // placement mode. Devices carry a `layers` tag list (default ['rack']);
  // the palette shows only gear tagged for the active layer.
  function currentLayer() {
    if (ui.armed === 'add-diffuser') return 'overhead';
    if (ui.armed === 'add-floor')    return 'floor';
    if (ui.armed === 'connections')  return 'connections';
    if (ui.armed === 'airflow')      return 'airflow';     // E24
    return 'rack';
  }

  function entryLayers(e) {
    return (e && e.layers && e.layers.length) ? e.layers : ['rack'];
  }

  // True when an entry is a room-STAMP object (cooling diffuser or ISP
  // connection): it drops onto a room tile, not into a rack slot. This is keyed
  // off CATEGORY, not the `layers` tags - an ISP is now also tagged
  // `rack` so it shows in the rack-view palette (N7), but it must still
  // stamp onto the floor, so the stamp-vs-slot decision can't use layers.
  // R5: a rack frame model (category `rack`) also stamps onto the floor.
  function isRoomStampEntry(e) {
    return !!e && (isUplinkEntry(e) || e.category === 'cooling' || e.category === 'rack' || e.category === 'raceway');
  }
  // N9: an ISP or a remote site, both placed as room.uplinks records.
  function isUplinkEntry(e) { return !!e && (e.category === 'isp' || e.category === 'site'); }
  function upSizeOf(e) { return (e && e.category === 'site') ? gm().SITE_IN : gm().UPLINK_IN; }
  function upOptsOf(e) {
    var o = { maxBps: e.bwUpBps, cost: e.cost, watts: e.watts };
    if (e.category === 'site') {
      o.kind = 'site';
      o.media = ((e.abilities || []).indexOf('fiber') >= 0) ? 'fiber' : 'copper';
    }
    return o;
  }
  function isRoomStamp(cid) {
    return isRoomStampEntry(deps.data.getEntry(cid, state.customCatalog));
  }

  // R5: the rack model armed from the palette, or null (+ Rack, or nothing).
  function armedRackModel() {
    if (ui.armed !== 'add-rack' || !ui.placeEntry) return null;
    return deps.room.rackModelEntry(ui.placeEntry, state.customCatalog);
  }

  // E22: an in-row cooler entry is cooling gear tagged for the Racks layer:
  // it stands in the row like a rack instead of sitting on the floor or
  // ceiling. Armed from the palette it places with + Rack's click.
  function isInrowEntry(e) { return !!e && e.category === 'cooling' && entryLayers(e).indexOf('rack') >= 0; }
  function armedInrowEntry() {
    if (ui.armed !== 'add-rack' || !ui.placeEntry) return null;
    var e = deps.data.getEntry(ui.placeEntry, state.customCatalog);
    return isInrowEntry(e) ? e : null;
  }
  // The rack model or in-row cooler armed from the palette, or null.
  function armedPlaceModel() { return armedRackModel() || armedInrowEntry(); }
  // Drop an in-row cooler of catalog entry `e` with its front row on `cell`,
  // hot side north (R turns it).
  function placeInrowAt(e, cell) {
    var sz = deps.data.sizeOf(e, true);              // CFG3: the model's own width and depth
    var res = deps.room.addCoolSource(state, 'inrow', [cell.x, cell.y],
      { orientation: 'N', cfm: e.cfm, supplyTempF: e.supplyTempF, cost: e.cost, watts: e.watts,
        widthIn: sz.w, depthIn: sz.d });
    if (res.ok) { select({ kind: 'coolSource', csId: res.source.id }); mutated(); }
    else toast(inrowFitMessage(res.reason, res));
    return res.ok;
  }
  function inrowFitMessage(reason, res) {
    if (reason === 'occupied') return 'A rack or cooler already sits here.';
    if (reason === 'wall')     return "A cooler can't straddle a wall.";
    if (res && res.blocked)    return "A cooler can't stand on blocked floor.";   // UX2
    return 'Out of bounds.';
  }
  // "C1", "C2", ... in the order the in-row coolers were placed.
  function inrowLabel(c) {
    var n = 0, cs = state.coolSources || [];
    for (var i = 0; i < cs.length; i++) {
      if (cs[i].kind !== 'inrow') continue;
      n++;
      if (cs[i] === c) break;
    }
    return 'C' + n;
  }

  // R5: <option>s for the rack details pane's Model dropdown: every rack
  // frame the palette would list (the extended ones only with Extended
  // Catalog on), plus the rack's own model so it always shows.
  function rackModelOptionsHtml(currentCid) {
    currentCid = currentCid || deps.room.DEFAULT_RACK_CID;
    var includeExtended = !!(NS.menu && NS.menu.extendedEnabled && NS.menu.extendedEnabled());
    var cat = deps.data.mergeCatalog(deps.data.BUILTIN_CATALOG, state.customCatalog,
                                     { includeExtended: includeExtended });
    var models = cat.filter(function (e) { return e.category === 'rack'; });
    if (!models.some(function (e) { return e.id === currentCid; })) {
      var cur = deps.room.rackModelEntry(currentCid, state.customCatalog);
      models.unshift(cur || { id: currentCid, name: currentCid, u: 0 });
    }
    return models.map(function (e) {
      return '<option value="' + esc(e.id) + '"' + (e.id === currentCid ? ' selected' : '') + '>' +
             esc(e.name) + '</option>';
    }).join('');
  }

  // Arm a cooling/uplink catalog variant as the active stamp. The room
  // layer is already armed (the palette only shows variants for it); for
  // uplinks we also flip on the placement sub-tool so clicks drop one.
  function selectPlaceEntry(cid) {
    var e = deps.data.getEntry(cid, state.customCatalog);
    if (!e) return;
    ui.placeEntry = (ui.placeEntry === cid) ? null : cid;   // click again to disarm
    if (ui.placeEntry && isUplinkEntry(e)) ui.connTool = 'uplink';
    // R5: a rack model arms rack placement; disarming it puts the tool down.
    if (e.category === 'rack' || isInrowEntry(e)) ui.armed = ui.placeEntry ? 'add-rack' : null;
    renderArmed();
    renderPalette();
    if (ui.placeEntry && e.category === 'raceway') {
      toast('Drag across the room to run the ' + e.name + '.');   // N10
    } else if (ui.placeEntry) {
      var where = isUplinkEntry(e) ? 'Click the room to place '
                : (e.category === 'rack' || isInrowEntry(e)) ? 'Click tiles to place the '
                : 'Click a tile to place ';
      toast(where + e.name + '.');
    }
  }

  function renderPalette() {
    var includeExtended = !!(NS.menu && NS.menu.extendedEnabled && NS.menu.extendedEnabled());
    var cat = deps.data.mergeCatalog(
      deps.data.BUILTIN_CATALOG,
      state.customCatalog,
      { includeExtended: includeExtended }
    );
    var locked = state.scenario && state.scenario.locked &&
                 state.scenario.locked.allowedCategories;
    // Pre-flatten with scenario-allowed-category + active-layer filters.
    var layer = currentLayer();
    var pool = [];
    for (var i = 0; i < cat.length; i++) {
      var e = cat[i];
      // R5: rack frame models list on the rack layer (click to arm, then
      // click tiles; or drag one onto the floor). A scenario's allowed
      // categories limit devices, not frames, so they don't hide racks.
      if (locked && e.category !== 'rack' && locked.indexOf(e.category) < 0) continue;
      var eLayers = (e.layers && e.layers.length) ? e.layers : ['rack'];
      if (eLayers.indexOf(layer) < 0) continue;
      pool.push(e);
    }
    // mark custom group separately so users see them
    var customIds = {};
    if (state.customCatalog) {
      for (var c = 0; c < state.customCatalog.length; c++) customIds[state.customCatalog[c].id] = true;
    }

    // Populate the type dropdown from the live (allowed) pool; a saved type
    // this layer doesn't offer applies nowhere here.
    var typeF = populateTypeOptions(pool, layer);

    // Apply UI filters: search query + type + sort. The search is
    // case-insensitive across name, vendor, model.
    var q = (palFilter.q || '').trim().toLowerCase();
    var matches = pool.filter(function (e) {
      if (typeF && e.category !== typeF) return false;
      if (!q) return true;
      var hay = (e.name || '') + ' ' + (e.vendor || '') + ' ' + (e.model || '');
      return hay.toLowerCase().indexOf(q) >= 0;
    });

    var sorted = palFilter.sort ? sortPool(matches, palFilter.sort, palFilter.sortDir) : matches;
    refreshChipState();
    // A search or a sort flattens the list; a type filter alone keeps its
    // group title (and hint).
    var filtersActive = !!(q || palFilter.sort);

    var html = '';
    if (filtersActive) {
      // Flat list when any filter is active - groupings no longer help.
      html += '<div class="hr-palette-group">';
      for (var f = 0; f < sorted.length; f++) html += renderPaletteItem(sorted[f], customIds);
      html += '</div>';
    } else {
      // Default view: original by-category grouping in catalog order.
      var groups = {};
      for (var g = 0; g < sorted.length; g++) {
        var eg = sorted[g];
        (groups[eg.category] = groups[eg.category] || []).push(eg);
      }
      // R5: rack frames lead (they aren't a device category, so they're not
      // in data.CATEGORIES).
      var order = ['rack'].concat(deps.data.CATEGORIES);
      for (var k = 0; k < order.length; k++) {
        var cname = order[k];
        var entries = groups[cname];
        if (!entries || !entries.length) continue;
        html += '<div class="hr-palette-group">';
        html += '<div class="hr-palette-group-title">' + labelCategory(cname, layer) + '</div>';
        var ghint = groupHint(cname, layer);
        if (ghint) html += '<div class="hr-palette-group-hint">' + esc(ghint) + '</div>';
        for (var j = 0; j < entries.length; j++) html += renderPaletteItem(entries[j], customIds);
        html += '</div>';
      }
    }
    if (!html) {
      var emptyMsg;
      if (filtersActive)        emptyMsg = 'No items match the current filter.';
      else if (layer === 'airflow') emptyMsg = 'The Airflow layer shows how the air moves and has no equipment of its own. Switch layers to add some.';
      else if (layer !== 'rack') emptyMsg = 'No equipment is tagged for the ' + layer + ' layer yet.';
      else                       emptyMsg = 'No items match this scenario filter.';
      html = '<div class="hr-palette-empty">' + emptyMsg + '</div>';
    }
    els.paletteGroups.innerHTML = html;
  }

  function renderPaletteItem(ee, customIds) {
    var tag = '';
    if (customIds[ee.id]) tag = ' <span class="hr-pal-cust">custom</span>';
    else if (ee.vendor)   tag = ' <span class="hr-pal-vendor">' + esc(ee.vendor) + '</span>';
    // E16: flag hot-aisle returns so they read distinctly from blue supply
    // diffusers in the same cooling layer.
    var isReturn = (ee.role === 'return');
    if (isReturn) tag += ' <span class="hr-pal-return">return</span>';
    var qCount = paletteQueueCounts()[ee.id] || 0;
    var qBadge = qCount ? '<span class="hr-pal-qbadge" title="Queued ×' + qCount +
                          '">×' + qCount + '</span>' : '';
    var activeCls = (ui.placeEntry === ee.id) ? ' hr-palette-item-active' : '';
    // U-height only applies to rack-mounted gear; cooling/uplink items have
    // no U, so drop the "0U" badge for them even though an uplink is now
    // tagged `rack` (N7) so it appears in the rack-view palette.
    var uSpan = (entryLayers(ee).indexOf('rack') >= 0 && (!isRoomStampEntry(ee) || ee.category === 'rack')) ?
      '<span class="hr-pal-u">' + ee.u + 'U</span>' : '';
    // Cooling items carry their nameplate BTU/hr right in the name so the
    // student can size delivery without opening the tooltip.
    var btuLabel = coolBtuLabel(ee);
    var btuSpan = btuLabel ? ' <span class="hr-pal-btu">' + esc(btuLabel) + '</span>' : '';
    return '<div class="hr-palette-item' + (qCount ? ' hr-palette-item-queued' : '') + activeCls +
           (isReturn ? ' hr-palette-item-return' : '') +
           '" data-cid="' + esc(ee.id) + '" title="' + esc(describeEntry(ee)) + '">' +
             uSpan +
             '<span class="hr-pal-name">' + esc(ee.name) + btuSpan + tag + '</span>' +
             '<span class="hr-pal-watts">' + (ee.category === 'raceway'
               ? '$' + (ee.cost || 0).toLocaleString() + '/ft'                    // N10: priced by the foot
               : (ee.watts || 0) + 'W / $' + (ee.cost || 0).toLocaleString()) + '</span>' +
             qBadge +
           '</div>';
  }

  // ── UI6: shift-click palette queue ──────────────────────────────────
  //
  // Shift-click on a palette item appends to `ui.paletteQueue`. Repeated
  // shift-clicks (same or different items) keep growing the queue. The
  // next plain click on an empty rack slot drops the queue starting at
  // that U, stacking upward (each device occupies the next contiguous
  // U range). Partial fits drain only what landed; the rest stays
  // queued for a subsequent drop. Escape clears the queue.

  function paletteQueueCounts() {
    var out = {};
    if (!ui.paletteQueue) return out;
    for (var i = 0; i < ui.paletteQueue.length; i++) {
      var c = ui.paletteQueue[i].cid;
      out[c] = (out[c] || 0) + 1;
    }
    return out;
  }

  function queuePaletteItem(cid) {
    var entry = deps.data.getEntry(cid, state.customCatalog);
    if (!entry) return;
    ui.paletteQueue.push({ cid: cid, entry: entry });
    renderPaletteQueue();
    refreshQueueBadges();
    toast('Queued ' + entry.name + ' (' + ui.paletteQueue.length +
          ' in queue). Click a rack slot to drop.');
  }

  function clearPaletteQueue() {
    if (!ui.paletteQueue.length) return;
    ui.paletteQueue = [];
    renderPaletteQueue();
    refreshQueueBadges();
  }

  function removeOneFromQueue(cid) {
    for (var i = ui.paletteQueue.length - 1; i >= 0; i--) {
      if (ui.paletteQueue[i].cid === cid) {
        ui.paletteQueue.splice(i, 1);
        break;
      }
    }
    renderPaletteQueue();
    refreshQueueBadges();
  }

  function dropPaletteQueueAt(rackId, uStart) {
    if (!ui.paletteQueue.length) return false;
    var u = uStart;
    var placed = 0;
    var lastU = uStart;
    while (placed < ui.paletteQueue.length) {
      var q = ui.paletteQueue[placed];
      var span = q.entry.u || 1;
      var res = deps.room.placeDevice(state, rackId, u, q.entry);
      if (!res.ok) break;
      lastU = u;
      u += span;
      placed++;
    }
    var remaining = ui.paletteQueue.length - placed;
    ui.paletteQueue = ui.paletteQueue.slice(placed);
    if (placed > 0) {
      select({ kind: 'device', rackId: rackId, uStart: lastU });
      renderRack(); renderDetails(); mutated();
    }
    renderPaletteQueue();
    refreshQueueBadges();
    if (remaining > 0) {
      toast('Placed ' + placed + '; ' + remaining + ' did not fit.');
    } else {
      toast('Placed ' + placed + ' from queue.');
    }
    return true;
  }

  function renderPaletteQueue() {
    if (!els.palQueue) return;
    var q = ui.paletteQueue;
    if (!q.length) {
      els.palQueue.hidden = true;
      els.palQueue.innerHTML = '';
      els.palette.classList.remove('hr-palette-queued');
      return;
    }
    els.palQueue.hidden = false;
    els.palette.classList.add('hr-palette-queued');
    var counts = paletteQueueCounts();
    var rows = '';
    for (var cid in counts) {
      if (!Object.prototype.hasOwnProperty.call(counts, cid)) continue;
      var entry = deps.data.getEntry(cid, state.customCatalog);
      var name = entry ? entry.name : cid;
      var n = counts[cid];
      rows += '<li class="hr-pal-queue-row">' +
                '<span class="hr-pal-queue-name">' + esc(name) +
                  (n > 1 ? ' ×' + n : '') + '</span>' +
                '<button type="button" class="hr-pal-queue-remove" ' +
                  'data-act="palqueue-remove" data-cid="' + esc(cid) +
                  '" title="Remove one">−</button>' +
              '</li>';
    }
    els.palQueue.innerHTML =
      '<div class="hr-pal-queue-hd">' +
        '<span class="hr-pal-queue-title">Queued ×' + q.length + '</span>' +
        '<button type="button" class="hr-pal-queue-clear" ' +
          'data-act="palqueue-clear" title="Clear queue (Esc)">Clear</button>' +
      '</div>' +
      '<div class="hr-pal-queue-hint">Click an empty rack slot to drop.</div>' +
      '<ul class="hr-pal-queue-list">' + rows + '</ul>';
  }

  // Refresh just the per-item ×N badges without re-rendering the entire
  // palette grid (preserves scroll position when queueing rapidly).
  function refreshQueueBadges() {
    if (!els.paletteGroups) return;
    var counts = paletteQueueCounts();
    var items = els.paletteGroups.querySelectorAll('.hr-palette-item');
    for (var i = 0; i < items.length; i++) {
      var cid = items[i].dataset.cid;
      var n = counts[cid] || 0;
      items[i].classList.toggle('hr-palette-item-queued', n > 0);
      var badge = items[i].querySelector('.hr-pal-qbadge');
      if (n > 0) {
        if (badge) badge.textContent = '×' + n;
        else {
          badge = document.createElement('span');
          badge.className = 'hr-pal-qbadge';
          badge.title = 'Queued ×' + n;
          badge.textContent = '×' + n;
          items[i].appendChild(badge);
        }
      } else if (badge) {
        badge.parentNode.removeChild(badge);
      }
    }
  }

  function sortPool(arr, key, dir) {
    var mul = (dir === 'desc') ? -1 : 1;
    var pluck = {
      cost:  function (e) { return e.cost  || 0; },
      power: function (e) { return e.watts || 0; },
      btu:   function (e) { return (e.btu != null) ? e.btu : (e.watts || 0) * 3.412; },
      u:     function (e) { return e.u     || 0; }
    }[key] || function () { return 0; };
    return arr.slice().sort(function (a, b) {
      var d = pluck(a) - pluck(b);
      if (d !== 0) return d * mul;
      return (a.name || '').localeCompare(b.name || '');
    });
  }

  // UI29: the type dropdown lists the categories in the live (allowed)
  // pool, in the palette's group order and under its group names. Returns
  // the type to filter by: the saved one when this pool has it, else none.
  function populateTypeOptions(pool, layer) {
    var seen = {};
    for (var i = 0; i < pool.length; i++) seen[pool[i].category] = true;
    var types = ['rack'].concat(deps.data.CATEGORIES).filter(function (c) { return seen[c]; });
    var current = (palFilter.type && seen[palFilter.type]) ? palFilter.type : '';
    if (!els.palType) return current;
    var html = '<option value="">All types</option>';
    for (var k = 0; k < types.length; k++) {
      html += '<option value="' + esc(types[k]) + '"' +
              (types[k] === current ? ' selected' : '') + '>' + esc(labelCategory(types[k], layer)) + '</option>';
    }
    // Only rewrite if the option set changed (avoid blowing away the
    // dropdown's focus while a user is interacting with it).
    if (els.palType.innerHTML !== html) els.palType.innerHTML = html;
    // Hide it when there is nothing to choose between (one type or none).
    els.palType.style.display = types.length > 1 ? '' : 'none';
    return current;
  }

  function refreshChipState() {
    if (!els.palChips) return;
    for (var i = 0; i < els.palChips.length; i++) {
      var b = els.palChips[i];
      var active = (b.dataset.sort === palFilter.sort);
      b.classList.toggle('on', active);
      b.classList.toggle('desc', active && palFilter.sortDir === 'desc');
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    if (els.palSearch && document.activeElement !== els.palSearch) {
      els.palSearch.value = palFilter.q || '';
    }
    var filtersActive = !!(palFilter.q || palFilter.type || palFilter.sort);
    if (els.palClear) els.palClear.classList.toggle('on', filtersActive);
  }

  function labelCategory(c, layer) {
    switch (c) {
      case 'rack':   return 'Racks';
      case 'server': return 'Servers';
      case 'switch': return 'Switches';
      case 'nas':    return 'Storage';
      case 'gpu':    return 'GPU';
      case 'ups':    return 'UPS';
      case 'pdu':    return 'PDU';
      case 'cablemgmt': return 'Cable Management';
      case 'cooling':
        // Cooling only appears on the floor + overhead layers; name the group
        // for the real-world delivery system so "Perforated Floor Tile" reads
        // as what it is - the raised-floor air supply.
        if (layer === 'floor')    return 'Raised Floor (Cooling)';
        if (layer === 'overhead') return 'Ceiling (Cooling)';
        if (layer === 'rack')     return 'In-Row Cooling';      // E22
        return 'Cooling';
      case 'isp':    return 'ISP';
      case 'firewall': return 'Firewalls';      // SC13
      case 'site':   return 'Remote Sites';     // N9
      case 'raceway': return 'Raceways';        // N10
      default:       return 'Other';
    }
  }

  // Clarity: a one-line explainer under a palette group title. Floor + ceiling
  // cooling ARE the raised-floor / overhead air-delivery systems; spell that
  // out so students know the perforated tiles are part of a plenum, and that
  // the warm "return" items drain the hot aisle rather than supply cold air.
  function groupHint(c, layer) {
    if (c === 'raceway')
      return 'Overhead cable pathways, priced by the foot. Pick one, then drag across the room to run it; runs can meet in a T.';
    if (c !== 'cooling') return '';
    if (layer === 'floor')
      return 'Raised-floor delivery: cold air rises from the underfloor plenum into the cold aisle. Warm "return" tiles instead drain the hot aisle.';
    if (layer === 'overhead')
      return 'Overhead delivery: cold air drops from ceiling diffusers into the cold aisle. Warm "return" units instead drain the hot aisle.';
    if (layer === 'rack')
      return 'In-row coolers stand in the row like narrow racks: cold air out the front into the cold aisle, hot air drawn in from the hot aisle behind. Face each one the same way as its row.';
    return '';
  }

  // Clarity: a cooling entry's nameplate cooling capacity as a short label, so
  // the palette name itself shows how much heat each tile/diffuser moves.
  // Supplies chill (1.08 × CFM × ΔT); returns drain the hot aisle (proxy ΔT).
  // COMPUTED from CFM/supply-temp - the catalog CSV stays the single source of
  // truth, so editing CFM updates this label automatically.
  function coolBtuLabel(e) {
    if (!e || e.category !== 'cooling' || !e.cfm) return '';
    var btu = (e.role === 'return')
      ? deps.engine.returnDrainBtu(e)
      : deps.engine.coolSourceBtu(e);
    return Math.round(btu).toLocaleString() + ' BTU/hr' +
           (e.role === 'return' ? ' drain' : '');
  }

  function describeEntry(e) {
    if (e.category === 'raceway') {   // N10
      return e.name + ': $' + (e.cost || 0).toLocaleString() + ' a foot, ' + racewayWidthOf(e) + ' in wide, overhead';
    }
    var isCooling = (e.category === 'cooling');
    var parts = [
      e.u + 'U',
      '$' + (e.cost || 0).toLocaleString(),
      (e.watts || 0) + ' W'
    ];
    // For a cooling device the heat-it-generates BTU is misleading (a passive
    // tile reads "0 BTU/hr"); its capacity is shown via the CFM clause below.
    if (!isCooling) {
      parts.push(Math.round((e.btu != null ? e.btu : (e.watts || 0) * 3.412)) + ' BTU/hr');
    }
    if (e.vmCapacity) parts.push(e.vmCapacity + ' VM');
    if (e.gpuCount)   parts.push(e.gpuCount + ' GPU');
    if (e.storageTB)  parts.push(e.storageTB + ' TB');
    if (e.cfm) {
      // E16: a return is a hot-aisle drain (no chilled supply temp); a supply
      // diffuser advertises its CFM @ supply temp. Both carry the nameplate
      // cooling capacity so the tooltip matches the name.
      var cap = coolBtuLabel(e);
      parts.push(e.role === 'return'
        ? (e.cfm + ' CFM return (hot aisle), ' + cap)
        : (e.cfm + ' CFM @ ' + e.supplyTempF + '°F, ' + cap));
    }
    if (e.bwUpBps)    parts.push(prettyBps(e.bwUpBps));
    return e.name + ' - ' + parts.join(', ');
  }

  function prettyBps(b) {
    if (!b) return '0 bps';
    if (b >= 1e12) return (b / 1e12).toFixed(1).replace(/\.0$/, '') + ' Tbps';
    if (b >= 1e9)  return (b / 1e9).toFixed(1).replace(/\.0$/, '')  + ' Gbps';
    if (b >= 1e6)  return (b / 1e6).toFixed(0) + ' Mbps';
    if (b >= 1e3)  return (b / 1e3).toFixed(0) + ' kbps';
    return b + ' bps';
  }

  // E3: UPS backup runtime as a compact label (e.g. "12 min", "1h 5m", "∞").
  function fmtRuntime(min) {
    if (!isFinite(min)) return '∞';
    if (min >= 90) return Math.floor(min / 60) + 'h ' + Math.round(min % 60) + 'm';
    return (min >= 10 ? Math.round(min) : Math.round(min * 10) / 10) + ' min';
  }

  // ── overhead room view ────────────────────────────────────────────────

  // Returns the cell-pixel size that fits the room into the available
  // scroll-view area, multiplied by the current zoom.
  function computeCellPx() {
    var W = state.widthTiles, H = state.heightTiles;
    if (!W || !H) return 3;
    var rect = els.roomView ? els.roomView.getBoundingClientRect() : { width: 0, height: 0 };
    var availW = Math.max(60, rect.width  - 4);     // 2 px breathing room each side
    var availH = Math.max(60, rect.height - 4);
    // CFG3: pixels per inch, kept to a whole number of pixels per foot so
    // the foot grid lines stay crisp.
    var fit = Math.min(availW / W, availH / H);
    var px = Math.floor(fit * ui.zoom * 12) / 12;
    if (px < MIN_PX_IN) px = MIN_PX_IN;
    if (px > MAX_PX_IN) px = MAX_PX_IN;
    return px;
  }

  function setZoom(z) {
    ui.zoom = Math.max(0.4, Math.min(4.0, z));
    renderRoom();
  }

  function setRackZoom(z) {
    ui.rackZoom = Math.max(0.5, Math.min(4.0, z));
    renderRack();
  }

  // "Fit" on the rack pane zooms the strip so its WIDTH fills the pane
  // (the rack scrolls vertically via the wheel when it's taller than the
  // pane). The natural strip width is capped at 520 px (see renderRack),
  // so on a wide pane this returns >1 to fill the extra width; on a narrow
  // pane baseW === paneW and this returns 1.
  function rackFitWidthZoom() {
    var paneW = Math.max(120, els.rackElev.clientWidth - 22);
    var baseW = Math.min(520, paneW);
    return paneW / baseW;
  }

  function sizeHeatCanvas() {
    var W = state.widthTiles, H = state.heightTiles;
    var px = computeCellPx();
    ui.cellPx = px;
    els.room.style.width  = (W * px) + 'px';
    els.room.style.height = (H * px) + 'px';
    els.heat.width  = Math.round(W * px);
    els.heat.height = Math.round(H * px);
    els.roomGrid.style.width  = (W * px) + 'px';
    els.roomGrid.style.height = (H * px) + 'px';
    els.roomWalls.style.width  = (W * px) + 'px';
    els.roomWalls.style.height = (H * px) + 'px';
    els.roomAisle.style.width  = (W * px) + 'px';
    els.roomAisle.style.height = (H * px) + 'px';
    els.roomCoolFloor.style.width  = (W * px) + 'px';
    els.roomCoolFloor.style.height = (H * px) + 'px';
    els.roomCoolOver.style.width   = (W * px) + 'px';
    els.roomCoolOver.style.height  = (H * px) + 'px';
    els.roomRw.style.width   = (W * px) + 'px';      // N10
    els.roomRw.style.height  = (H * px) + 'px';
    els.roomConn.style.width   = (W * px) + 'px';
    els.roomConn.style.height  = (H * px) + 'px';
    els.roomRacks.style.width  = (W * px) + 'px';
    els.roomRacks.style.height = (H * px) + 'px';
  }

  // F26: blocked floor renders as solid hatched fill, with a wall along
  // every edge it shares with real floor (on the blocked side, so the floor
  // keeps its full width) and a small square where two such walls meet at a
  // corner, so an L-shaped room reads as one continuous outline. CFG3: one
  // box per blocked rectangle, and each wall is a whole run.
  function blockedTilesHtml(W, H, px) {
    if (!state.blocked || !state.blocked.length) return '';
    var mask = deps.engine.blockedMask ? deps.engine.blockedMask(state, W, H) : null;
    if (!mask) return '';
    var t = 4;                                       // matches .hr-wall-* thickness
    function blk(x, y) { return x >= 0 && y >= 0 && x < W && y < H && !!mask[y * W + x]; }
    function open(x, y) { return x >= 0 && y >= 0 && x < W && y < H && !mask[y * W + x]; }
    function box(cls, l, tp, w, h) {
      return '<div class="' + cls + '" style="left:' + l + 'px;top:' + tp + 'px;width:' + w +
             'px;height:' + h + 'px"></div>';
    }
    var html = '', x, y, s0;
    // CFG3: every box paints one room-sized hatch, shifted to its place, so
    // the stripes run on unbroken where two blocked rectangles meet.
    deps.room.blockedRects(state).forEach(function (b) {
      var l = b[0] * px, tp = b[1] * px;
      html += '<div class="hr-blocked" style="left:' + l + 'px;top:' + tp + 'px;width:' + (b[2] - b[0]) * px +
              'px;height:' + (b[3] - b[1]) * px + 'px;background-size:' + W * px + 'px ' + H * px +
              'px;background-position:' + (-l) + 'px ' + (-tp) + 'px"></div>';
    });
    // A wall along the top (dy -1) or bottom (dy +1) of each run of blocked
    // tiles with floor on that side, then the same down the columns.
    [-1, 1].forEach(function (dy) {
      for (y = 0; y < H; y++) {
        for (x = 0; x < W; x++) {
          if (!(blk(x, y) && open(x, y + dy))) continue;
          for (s0 = x; x < W && blk(x, y) && open(x, y + dy); x++) { /* extend the run */ }
          html += box('hr-wall', s0 * px, dy < 0 ? y * px : (y + 1) * px - t, (x - s0) * px, t);
        }
      }
    });
    [-1, 1].forEach(function (dx) {
      for (x = 0; x < W; x++) {
        for (y = 0; y < H; y++) {
          if (!(blk(x, y) && open(x + dx, y))) continue;
          for (s0 = y; y < H && blk(x, y) && open(x + dx, y); y++) { /* extend the run */ }
          html += box('hr-wall', dx < 0 ? x * px : (x + 1) * px - t, s0 * px, t, (y - s0) * px);
        }
      }
    });
    // Corner squares where floor touches a blocked tile only diagonally.
    for (y = 0; y < H; y++) {
      for (x = 0; x < W; x++) {
        if (!blk(x, y)) continue;
        var l = x * px, tp = y * px, r = (x + 1) * px - t, bt = (y + 1) * px - t;
        if (open(x - 1, y - 1) && !open(x - 1, y) && !open(x, y - 1)) html += box('hr-wall', l, tp, t, t);
        if (open(x + 1, y - 1) && !open(x + 1, y) && !open(x, y - 1)) html += box('hr-wall', r, tp, t, t);
        if (open(x - 1, y + 1) && !open(x - 1, y) && !open(x, y + 1)) html += box('hr-wall', l, bt, t, t);
        if (open(x + 1, y + 1) && !open(x + 1, y) && !open(x, y + 1)) html += box('hr-wall', r, bt, t, t);
      }
    }
    return html;
  }

  // One architectural door symbol: an r x r SVG with its hinge on the wall
  // and the leaf swung 90 degrees into the tile it opens onto, plus a dashed
  // swing arc. `side` is the wall the door sits in, seen from that tile.
  // The hinge is on the west jamb of a north or south door and the north
  // jamb of an east or west one; `flip` (W4) mirrors the symbol across the
  // opening, so the hinge moves to the other jamb and the leaf still swings in.
  function doorSvgHtml(side, left, top, r, cls, attrs, flip) {
    var slab = Math.max(2, Math.floor(r * 0.10));   // door-slab thickness
    var hingeR = Math.max(1.5, slab * 0.8);
    var arcPath, slabRect, hingeCx, hingeCy;
    if (side === 's') {
      // Hinge at (0, r); slab up the left edge; arc (r,r) -> (0,0) CW.
      arcPath  = 'M ' + r + ' ' + r + ' A ' + r + ' ' + r + ' 0 0 1 0 0';
      slabRect = 'x="0" y="0" width="' + slab + '" height="' + r + '"';
      hingeCx = slab / 2; hingeCy = r;
    } else if (side === 'n') {
      // Hinge at (0, 0); slab down the left edge; arc (0, r) -> (r, 0) CW.
      arcPath  = 'M 0 ' + r + ' A ' + r + ' ' + r + ' 0 0 1 ' + r + ' 0';
      slabRect = 'x="0" y="0" width="' + slab + '" height="' + r + '"';
      hingeCx = slab / 2; hingeCy = 0;
    } else if (side === 'w') {
      // Hinge at (0, 0); slab along the top edge; arc (r, 0) -> (0, r) CW.
      arcPath  = 'M ' + r + ' 0 A ' + r + ' ' + r + ' 0 0 1 0 ' + r;
      slabRect = 'x="0" y="0" width="' + r + '" height="' + slab + '"';
      hingeCx = 0; hingeCy = slab / 2;
    } else {                                            // side === 'e'
      // Hinge at (r, 0); slab along the top edge; arc (0, 0) -> (r, r) CW.
      arcPath  = 'M 0 0 A ' + r + ' ' + r + ' 0 0 1 ' + r + ' ' + r;
      slabRect = 'x="0" y="0" width="' + r + '" height="' + slab + '"';
      hingeCx = r; hingeCy = slab / 2;
    }
    var mirror = !flip ? '' : (side === 'n' || side === 's')
      ? ' transform="matrix(-1 0 0 1 ' + r + ' 0)"'
      : ' transform="matrix(1 0 0 -1 0 ' + r + ')"';
    return '<svg class="hr-door-svg' + (cls ? ' ' + cls : '') + (flip ? ' hr-door-flip' : '') + '" ' + (attrs || '') +
      ' style="left:' + left + 'px;top:' + top + 'px;width:' + r + 'px;height:' + r + 'px" ' +
      'viewBox="0 0 ' + r + ' ' + r + '"><g' + mirror + '>' +
        '<path d="' + arcPath + '" fill="none" stroke="currentColor" ' +
        'stroke-width="1.2" stroke-dasharray="4 3" opacity="0.7"/>' +
        '<rect ' + slabRect + ' fill="currentColor"/>' +
        '<circle cx="' + hingeCx + '" cy="' + hingeCy + '" r="' + hingeR + '" fill="currentColor"/>' +
      '</g></svg>';
  }

  // Draw the four outer walls, each split around every door in it and
  // styled by its type (W2), then the interior walls (W1) and every door
  // (W3). Wall strips are decorative (pointer-events:none in CSS); an outer
  // door's SVG re-enables pointer events so it can be dragged to another
  // spot. Interior doors are toggled with the Add Doors tool instead.
  function renderWalls() {
    var W = state.widthTiles, H = state.heightTiles, px = ui.cellPx;
    var R = deps.room;
    var totalW = W * px, totalH = H * px;
    var doors = R.perimeterDoors(state);
    var DI = gm().DOOR_IN, dpx = DI * px;          // CFG3: a door is 36 in

    // F26: blocked (non-floor) tiles first, so the walls draw over them.
    var html = blockedTilesHtml(W, H, px);
    ['n', 's', 'e', 'w'].forEach(function (side) {
      var horiz = side === 'n' || side === 's';
      var gaps = doors.filter(function (d) { return d.wall === side; })
                      .map(function (d) { return d.pos; })
                      .sort(function (a, b) { return a - b; });
      function seg(a, b, type) {                    // tiles [a, b) of this wall
        if (b <= a) return;
        var st = horiz
          ? (side === 'n' ? 'top:0' : 'bottom:0') + ';left:' + (a * px) + 'px;width:' + ((b - a) * px) + 'px'
          : (side === 'w' ? 'left:0' : 'right:0') + ';top:' + (a * px) + 'px;height:' + ((b - a) * px) + 'px';
        html += '<div class="hr-wall hr-wall-' + side + ' hr-wt-' + type + '" style="' + st + '"></div>';
      }
      // W5: each run of one type (a glass part, say), cut at the doors.
      R.perimeterRuns(state, side).forEach(function (r) {
        var start = r.a, end = r.a + r.len;
        gaps.forEach(function (g) {
          if (g + DI <= start || g >= end) return;
          seg(start, Math.min(g, end), r.type);
          start = Math.max(start, g + DI);
        });
        seg(start, end, r.type);
      });
    });

    // W1: interior walls, centered on their tile edge and long enough to
    // meet at the corners. A wall with a door leaves its edge open for the
    // door symbol.
    var th = 4, innerDoors = '';
    (state.walls || []).forEach(function (w) {
      if (!w.door || !R.edgeValid(state, w.o, w.x, w.y)) return;
      // Opens into the tiles below ('h') or to the right ('v') of the edge.
      innerDoors += doorSvgHtml(w.o === 'h' ? 'n' : 'w', w.x * px, w.y * px, dpx, 'hr-door-inner',
                                'data-role="iwall-door" aria-hidden="true"', w.doorFlip);
    });
    // CFG3: each straight run of one type is one strip; a door's edges are
    // left open for its symbol.
    R.wallRuns(state).forEach(function (r) {
      var box = r.o === 'h'
        ? 'left:' + (r.x * px - th / 2) + 'px;top:' + (r.y * px - th / 2) + 'px;width:' + (r.len * px + th) + 'px;height:' + th + 'px'
        : 'left:' + (r.x * px - th / 2) + 'px;top:' + (r.y * px - th / 2) + 'px;width:' + th + 'px;height:' + (r.len * px + th) + 'px';
      html += '<div class="hr-iwall hr-iwall-' + r.o + ' hr-wt-' + (r.type || 'drywall') + '" style="' + box + '"></div>';
    });
    html += innerDoors;

    // Outer doors: r x r, one edge ON the wall, the opening INTO the room.
    doors.forEach(function (d, i) {
      var left = (d.wall === 'e') ? totalW - dpx : (d.wall === 'w') ? 0 : d.pos * px;
      var top  = (d.wall === 's') ? totalH - dpx : (d.wall === 'n') ? 0 : d.pos * px;
      html += doorSvgHtml(d.wall, left, top, dpx, '',
        'data-role="door" data-door-idx="' + i + '" tabindex="0" role="button" ' +
        'title="Drag to move this door along the walls; right-click to flip its hinge"', d.flip);
    });
    els.roomWalls.innerHTML = html;
  }

  function renderRoom() {
    sizeHeatCanvas();
    renderGrid();
    renderHeat();
    renderAisles();
    renderWalls();
    renderRaceways();                 // N10
    renderCoolSources();
    renderRacks();
    renderConnections();
    renderTopReadout();
    syncAir();                        // E24
  }

  // ── E24: the Airflow layer ───────────────────────────────────────────
  // airflow.model is rebuilt when the build changes while the layer is up
  // (air.dirty, set with the heat recompute and on a new build), and its
  // particles run on a requestAnimationFrame loop that stops when the layer
  // goes away (and idles while the 3D view covers the page). With reduced
  // motion asked for, still arrows stand in for the moving streaks.
  var air = { field: null, sim: null, raf: 0, last: 0, dirty: true, scale: 1 };
  function airOn() { return ui.armed === 'airflow' && !!NS.airflow; }
  function reducedMotion() {
    try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { return false; }
  }
  function syncAir() {
    if (!els.air || !state) return;
    if (!airOn()) { stopAir(); return; }
    // The canvas covers the room; its backing store is capped so a deep
    // zoom doesn't fade millions of pixels a frame.
    var px = ui.cellPx || 3, cw = state.widthTiles * px, ch = state.heightTiles * px;
    var sc = Math.min(1, Math.sqrt(2.4e6 / Math.max(1, cw * ch)));
    var bw = Math.max(1, Math.round(cw * sc)), bh = Math.max(1, Math.round(ch * sc));
    els.air.style.width = cw + 'px';
    els.air.style.height = ch + 'px';
    if (els.air.width !== bw || els.air.height !== bh) { els.air.width = bw; els.air.height = bh; }
    air.scale = px * sc;              // canvas pixels an inch
    if (air.dirty || !air.field) {
      air.dirty = false;
      air.field = NS.airflow.model(state, state);
      if (air.sim) air.sim.setField(air.field); else air.sim = NS.airflow.createSim(air.field);
    }
    if (reducedMotion()) {
      if (air.raf) { cancelAnimationFrame(air.raf); air.raf = 0; }
      NS.airflow.drawArrows(els.air.getContext('2d'), air.field, air.scale);
      return;
    }
    if (!air.raf) { air.last = 0; air.raf = requestAnimationFrame(airFrame); }
  }
  function airFrame(ts) {
    air.raf = 0;
    if (!airOn() || !air.sim) return;
    if (!document.documentElement.classList.contains('hr-3d-active')) {
      var dt = air.last ? Math.min(0.05, Math.max(0, (ts - air.last) / 1000)) : 1 / 60;
      air.sim.step(dt);
      NS.airflow.draw2D(els.air.getContext('2d'), air.sim, air.scale);
    }
    air.last = ts;
    air.raf = requestAnimationFrame(airFrame);
  }
  function stopAir() {
    if (air.raf) { cancelAnimationFrame(air.raf); air.raf = 0; }
    if (els.air && els.air.width > 1) els.air.getContext('2d').clearRect(0, 0, els.air.width, els.air.height);
  }
  // The Airflow layer's panel: what the streaks mean, a colour key, and the
  // air each part of the build moves.
  function airflowHelp() {
    var AF = NS.airflow, f = air.field, s = f && f.stats;
    function cfm(v) { return Math.round(v).toLocaleString() + ' CFM'; }
    var html = 'The streaks show where the air goes and how warm it is. Cold air leaves the cooling, each rack pulls it in its front and pushes it out its back about ' +
      (AF ? AF.RACK_RISE_F : 20) + ' &deg;F warmer, and the returns and in-row coolers take that warm air away. ' +
      'Moving air is how the heat leaves the room, so a well cooled room shows no heat on the heat map even with hot air behind every rack.';
    if (!s) return html;
    // The colour key runs over this room's own air, coldest to warmest.
    html += '<span class="hr-air-legend"><span class="hr-air-bar" style="background:' + AF.legendGradient() + '"></span>' +
            '<span class="hr-air-ticks"><span>' + f.tLo + ' &deg;F</span><span>' + Math.round((f.tLo + f.tHi) / 2) +
            ' &deg;F</span><span>' + f.tHi + ' &deg;F</span></span></span>';
    var rows = [];
    if (s.rackCfm > 0) rows.push(['Racks', cfm(s.rackCfm) + ' through ' + s.movingRacks + ' of ' + s.racks + (s.racks === 1 ? ' rack' : ' racks')]);
    if (s.coolerCfm > 0) rows.push(['In-row coolers', cfm(s.coolerCfm)]);
    if (s.supplyCfm > 0) rows.push(['Supplies', cfm(s.supplyCfm)]);
    if (s.returnCfm > 0) rows.push(['Returns', cfm(s.returnCfm)]);
    if (s.plantCfm > 0) rows.push(['Base cooling', 'about ' + cfm(s.plantCfm) + ', mixed in evenly']);
    // E25: what crosses the outer cage walls.
    if (s.cageOutCfm >= 1) rows.push(['Cage walls', cfm(s.cageOutCfm) + ' out']);
    if (s.cageInCfm >= 1) rows.push(['Cage walls', cfm(s.cageInCfm) + ' in']);
    var bpa = deps.engine.bypassAir(state, state), bpPct = Math.round(bpa.frac * 100);   // E23
    if (bpa.bypassCfm >= 1) rows.push(['Bypass', cfm(bpa.bypassCfm) + ', ' + bpPct + '% of the placed supply']);
    if (rows.length) {
      html += '<span class="hr-air-stats">' + rows.map(function (r) {
        return '<span class="hr-air-row"><b>' + esc(r[0]) + '</b> ' + esc(r[1]) + '</span>';
      }).join('') + '</span>';
    }
    var placed = s.coolerCfm + s.supplyCfm, say;
    if (!(s.rackCfm > 0)) say = 'No rack moves any air yet: a rack with no equipment makes no heat and draws none.';
    else if (placed >= s.rackCfm) say = 'The cooling sends out more air than the racks draw, so the extra goes past them (bypass air)' +
      (bpPct > 0 ? ': about ' + bpPct + '% of it.' : '.');
    else if (placed > 0) {
      say = 'The racks draw more air than the cooling sends out, so some of their warm exhaust curls back around to their fronts.';
      if (bpPct >= 10) say += ' Even so, about ' + bpPct + '% of the cooling\'s air goes past racks that draw less than it sends (bypass air).';
    }
    else say = 'No cooling unit stands on this floor, so the racks breathe the room’s mixed air, some of it their own exhaust.';
    if (s.plantCfm > 0) say += ' The base cooling (Data Center Floor) has no place on the floor, so Hotrack mixes its air in everywhere.';
    if (s.cageOutCfm >= 1 || s.cageInCfm >= 1) say += ' Air the cooling leaves unbalanced passes through the outer cage walls: ' +
      (s.cageOutCfm >= 1 ? 'out where the supplies send more than the returns take' : 'in where the returns take more than the supplies send') + '.';
    return html + '<span class="hr-air-say">' + esc(say) + '</span>';
  }

  // UI7: paint a translucent highlight over the tiles of each detected
  // hot aisle (racks placed back-to-back across a narrow aisle), as a
  // hint that the pairing earned the containment heat discount.
  function renderAisles() {
    if (!els.roomAisle) return;
    var info = deps.engine.hotAisleInfo ? deps.engine.hotAisleInfo(state) : { aisles: [] };
    var px = ui.cellPx;
    // CFG3: the aisles come from the heat model's 1 ft cells, stretched over
    // the room like the heat map.
    var sx = info.W ? state.widthTiles / info.W : (info.cell || 1);
    var sy = info.H ? state.heightTiles / info.H : (info.cell || 1);
    var html = '';
    for (var i = 0; i < info.aisles.length; i++) {
      var cells = info.aisles[i].cells || [];
      for (var c = 0; c < cells.length; c++) {
        html += '<div class="hr-aisle-cell" style="left:' + (cells[c].x * sx * px) +
                'px;top:' + (cells[c].y * sy * px) + 'px;width:' + (sx * px) + 'px;height:' + (sy * px) + 'px"></div>';
      }
    }
    els.roomAisle.innerHTML = html;
  }

  function renderGrid() {
    var W = state.widthTiles, H = state.heightTiles, px = ui.cellPx;
    // simple css grid lines using background-image; CFG3: one every foot
    els.roomGrid.style.backgroundSize = (12 * px) + 'px ' + (12 * px) + 'px';
  }

  // E7: paint the heat field into a small offscreen canvas at one pixel
  // per simulation tile, then upscale with imageSmoothingEnabled so the
  // browser bilinearly interpolates between tiles. Kills the visible
  // tile-boundary banding the old per-tile fillRect produced. Pairs
  // with engine.heatColorRGB's 9-stop palette so the interpolated mid
  // values still resolve to distinct shades, not collapsed yellow.
  function renderHeat() {
    var ctx = els.heat.getContext('2d');
    ctx.clearRect(0, 0, els.heat.width, els.heat.height);
    if (!ui.heatCache || !ui.heatCache.max) return;
    var f = ui.heatCache.field;
    // CFG3: the field is on the heat model's 1 ft cells (its own W x H),
    // stretched over the room.
    var W = ui.heatCache.W || state.widthTiles, H = ui.heatCache.H || state.heightTiles;
    // B2: normalize against a fixed absolute reference (not the field's own
    // max) so the plume scales with the rack's real heat.
    var ref = deps.engine.HEAT_REF || 3000;
    if (!ui.heatScratch || ui.heatScratch.width !== W || ui.heatScratch.height !== H) {
      ui.heatScratch = document.createElement('canvas');
      ui.heatScratch.width = W;
      ui.heatScratch.height = H;
    }
    var sctx = ui.heatScratch.getContext('2d');
    var img = sctx.createImageData(W, H);
    var data = img.data;
    for (var y = 0; y < H; y++) {
      for (var x = 0; x < W; x++) {
        var t = Math.max(0, Math.min(1, f[y * W + x] / ref));
        var i = (y * W + x) * 4;
        if (t < 0.02) {
          data[i + 3] = 0;                            // transparent below cutoff
          continue;
        }
        var rgb = deps.engine.heatColorRGB(t);
        data[i]     = rgb.r;
        data[i + 1] = rgb.g;
        data[i + 2] = rgb.b;
        data[i + 3] = 255;
      }
    }
    sctx.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.globalAlpha = 0.55;
    ctx.drawImage(ui.heatScratch, 0, 0, els.heat.width, els.heat.height);
    ctx.globalAlpha = 1;
  }

  // N6: a rack is in error when its non-switch gear needs more switching
  // than its switches supply (Σ demand > Σ switch capacity) - surfaced the
  // same way as over-U / over-watts so the rack itself reads red.
  function rackSwitchOver(r) {
    var nb = deps.engine.rackNetBw(r, state);
    return nb.demandRaw > nb.cap;
  }

  // The pixel rectangle of a rack's body in the overhead view (its rear
  // clearance is not drawn), the cold face flush with gridCell's front edge.
  // Shared by renderRacks, the drag ghosts and the marquee hit-test. CFG3:
  // `size` ({ w, d } in inches) defaults to the rack's model; pass it for an
  // in-row cooler or a stand-in object.
  function rackPixelRect(r, px, size) {
    var s = size || deps.room.rackSize(r, state);
    var b = deps.room.orientRect(r.gridCell, r.orientation, s.w, s.d);
    return { x: b[0] * px, y: b[1] * px, w: (b[2] - b[0]) * px, h: (b[3] - b[1]) * px };
  }

  function renderRacks() {
    var W = state.widthTiles, H = state.heightTiles, px = ui.cellPx;
    var html = '';
    // Highlight every selected rack (single 'rack'/'device' or multi 'racks').
    var selIds = {}, sel = selectedRackIds();
    for (var si = 0; si < sel.length; si++) selIds[sel[si]] = 1;
    for (var i = 0; i < state.racks.length; i++) {
      var r = state.racks[i];
      var s = deps.engine.summarizeRack(r, state);
      var hasErr = s.overU || s.overWatts || rackSwitchOver(r);
      var label = deps.room.labelFor(state, r);
      var coldSide = oppositeOf(r.orientation);
      var cls = 'hr-rack-tile' +
                (selIds[r.id] ? ' hr-rack-sel' : '') +
                (hasErr ? ' hr-rack-err' : '');
      var bg = r.color ? ('background:' + r.color + ';') : '';
      var tip = r.description ? (esc(label) + ': ' + esc(r.description)) : esc(label);
      // CFG3: the body at its model's own width and depth.
      var pr = rackPixelRect(r, px);
      html += '<div class="' + cls + '" data-rack-id="' + r.id +
              '" title="' + tip + '"' +
              ' style="' + bg + 'left:' + pr.x + 'px;top:' + pr.y +
              'px;width:' + pr.w + 'px;height:' + pr.h + 'px">' +
                '<span class="hr-rack-label-overlay">' + esc(label) + '</span>' +
                '<span class="hr-cold hr-cold-' + coldSide + '"></span>' +
                '<span class="hr-hot hr-hot-' + r.orientation + '"></span>' +
              '</div>';
    }
    // E22: in-row coolers stand in the rows with the racks: a narrow cabinet
    // (CFG3: its own width and depth), with the cold strip on its front and
    // the hot strip on its back.
    var ics = state.coolSources || [];
    var ibp = ics.some(function (q) { return q.kind === 'inrow'; }) ? deps.engine.bypassAir(state, state) : null;   // E23
    for (var ii = 0; ii < ics.length; ii++) {
      var ic = ics[ii];
      if (ic.kind !== 'inrow') continue;
      var ipr = rackPixelRect(ic, px, deps.room.inrowSize(ic)), ilab = inrowLabel(ic);
      var isel = (ui.selection.kind === 'coolSource' && ui.selection.csId === ic.id);
      var itip = 'In-row cooler ' + ilab + ' · ' + ic.cfm + ' CFM @ ' + ic.supplyTempF + '°F · ' +
                 Math.round(deps.engine.coolSourceBtu(ic)).toLocaleString() + ' BTU/hr · $' +
                 (ic.cost || 0).toLocaleString() + ' · ' + (ic.watts || 0) + ' W';
      var ifr = ibp ? (ibp.bySource[ic.id] || 0) : 0, iOn = !!(ibp && ibp.flagged[ic.id]);
      if (ifr > 0) itip += ' · ' + Math.round(ifr * 100) + '% of the air here bypasses the racks';
      html += '<div class="hr-inrow' + (isel ? ' hr-rack-sel' : '') + (iOn ? ' hr-cool-bypass' : '') + '" data-cool-id="' + esc(ic.id) + '"' +
              ' title="' + esc(itip) + '"' +
              ' style="left:' + ipr.x + 'px;top:' + ipr.y + 'px;width:' + ipr.w + 'px;height:' + ipr.h + 'px' +
                (iOn ? ';--byp:' + ifr.toFixed(2) : '') + '">' +
                '<span class="hr-rack-label-overlay">' + esc(ilab) + '</span>' +
                '<span class="hr-cold hr-cold-' + oppositeOf(ic.orientation) + '"></span>' +
                '<span class="hr-hot hr-hot-' + ic.orientation + '"></span>' +
              '</div>';
    }
    els.roomRacks.innerHTML = html;
  }

  // E16: louver slats overlaid on a return grille so it reads "air pulled in"
  // (warm drain) vs a supply diffuser's solid fill (cold push). Three
  // horizontal lines, inset more for the round overhead grille.
  function coolReturnLouvers(size, isFloor) {
    var pad = isFloor ? size * 0.22 : size * 0.30;
    var x1 = pad.toFixed(1), x2 = (size - pad).toFixed(1);
    var ys = [size * 0.35, size * 0.5, size * 0.65];
    var g = '<g class="hr-cool-louver">';
    for (var i = 0; i < ys.length; i++) {
      g += '<line x1="' + x1 + '" y1="' + ys[i].toFixed(1) +
           '" x2="' + x2 + '" y2="' + ys[i].toFixed(1) + '"/>';
    }
    return g + '</g>';
  }

  // E8: cool sources live on two layers, stacked architecturally.
  // Floor tiles (under-floor plenum) sit BELOW the racks - z-index 2
  // means they read as "below the floor," and a rack moved on top
  // visually covers them. Overhead diffusers (ceiling) sit ABOVE the
  // walls - z-index 5 means they read as "hanging from the ceiling"
  // and stay visible over racks. Inline-SVG shapes, sized to one tile,
  // with a tooltip carrying capacity in BTU/hr (supply = CFM × ΔT chilling;
  // return = CFM × proxy ΔT drain).
  function renderCoolSources() {
    var px = ui.cellPx;
    if (!els.roomCoolFloor || !els.roomCoolOver) return;
    if (!state.coolSources) {
      els.roomCoolFloor.innerHTML = '';
      els.roomCoolOver.innerHTML  = '';
      return;
    }
    var floorHtml = '', overHtml = '';
    // Floor tile is 2×2 ft = one full grid tile. Overhead diffuser is
    // 2 ft Ø, inscribed in the same one-tile box. Leave a 1 px hairline
    // gap so the symbol doesn't paint over the grid lines.
    var inset = 1;
    var size = Math.max(4, gm().COOL_IN * px - inset * 2);   // CFG3: a 24 in square
    var hasInrow = false;
    var bpa = deps.engine.bypassAir(state, state);            // E23
    for (var i = 0; i < state.coolSources.length; i++) {
      var c = state.coolSources[i];
      if (c.kind === 'inrow') { hasInrow = true; continue; }   // E22: drawn with the racks
      var x = c.gridCell[0] * px + inset;
      var y = c.gridCell[1] * px + inset;
      var isReturn = (c.role === 'return');
      // Returns are drains (warm grilles) - label by how much heat they pull
      // off the hot aisle, not by the supply chilling formula.
      var label;
      if (isReturn) {
        label = (c.kind === 'floor' ? 'Floor return (below)' : 'Return grille (above)') +
                ' · ' + c.cfm + ' CFM · removes up to ' +
                Math.round(deps.engine.returnDrainBtu(c)) + ' BTU/hr on the hot aisle · $' +
                (c.cost || 0).toLocaleString() + ' · ' + (c.watts || 0) + ' W';
      } else {
        label = (c.kind === 'floor' ? 'Floor diffuser (below)' : 'Overhead diffuser (above)') +
                ' · ' + c.cfm + ' CFM @ ' + c.supplyTempF + '°F · ' +
                Math.round(deps.engine.coolSourceBtu(c)) + ' BTU/hr · $' +
                (c.cost || 0).toLocaleString() + ' · ' + (c.watts || 0) + ' W';
        if (bpa.bySource[c.id] > 0) label += ' · ' + Math.round(bpa.bySource[c.id] * 100) + '% of the air here bypasses the racks';
      }
      // Floor sources render as 2×2 ft squares (one full tile); overhead as
      // round 2 ft Ø circles. Returns get louver lines (air pulled in) over
      // the base shape so they read distinctly from the solid-fill supplies.
      var shape;
      if (c.kind === 'floor') {
        shape = '<rect x="0.5" y="0.5" width="' + (size - 1) + '" height="' + (size - 1) +
                '" rx="1.5" ry="1.5"/>';
      } else {
        var r = (size - 1) / 2;
        shape = '<circle cx="' + (size / 2) + '" cy="' + (size / 2) + '" r="' + r + '"/>';
      }
      if (isReturn) shape += coolReturnLouvers(size, c.kind === 'floor');
      var cls = isReturn ? ('hr-cool hr-cool-return-' + c.kind)
                         : ('hr-cool hr-cool-' + c.kind);
      var csSel = (ui.selection.kind === 'coolSource' && ui.selection.csId === c.id) ? ' hr-cool-sel' : '';
      var bpOn = !isReturn && bpa.flagged[c.id];               // E23: tinted on the cooling layers
      var svg = '<svg class="' + cls + csSel + (bpOn ? ' hr-cool-bypass' : '') + '" ' +
                'data-cool-id="' + esc(c.id) + '" ' +
                'role="button" tabindex="0" title="' + esc(label) + '" ' +
                'style="left:' + x + 'px;top:' + y + 'px;width:' + size + 'px;height:' + size + 'px' +
                  (bpOn ? ';--byp:' + bpa.bySource[c.id].toFixed(2) : '') + '" ' +
                'viewBox="0 0 ' + size + ' ' + size + '">' +
                  shape +
                '</svg>';
      if (c.kind === 'floor') floorHtml += svg;
      else                    overHtml  += svg;
    }
    els.roomCoolFloor.innerHTML = floorHtml;
    els.roomCoolOver.innerHTML  = overHtml;
    // E22: in-row coolers are drawn by renderRacks; redraw them after an
    // edit (and once more after the last one goes).
    if (hasInrow || (els.roomRacks && els.roomRacks.querySelector('.hr-inrow'))) renderRacks();
  }

  // ── N10: overhead raceways ───────────────────────────────────────────
  // Ladder rack, wire basket tray and fiber raceway, drawn on the Overhead
  // layer (and faded under the Connections layer's links) the way the floor
  // plans draw them: a dashed outline over a light fill, a ladder with a rung
  // every 9 in. Arm one in the palette, then drag across the room to run it.
  function racewayLook(cid) {
    var e = cid ? deps.data.getEntry(cid, state.customCatalog) : null, ab = (e && e.abilities) || [];
    return ab.indexOf('fiber') >= 0 ? 'fiber' : ab.indexOf('basket') >= 0 ? 'basket' : 'ladder';
  }
  function racewayName(r) {
    var e = (r && r.cid) ? deps.data.getEntry(r.cid, state.customCatalog) : null;
    return e ? e.name : 'Raceway';
  }
  function racewayWidthOf(e) { return (e && e.widthIn > 0) ? e.widthIn : deps.room.RACEWAY_DEFAULTS.widthIn; }
  function armedRacewayEntry() {
    if (ui.armed !== 'add-diffuser' || !ui.placeEntry) return null;
    var e = deps.data.getEntry(ui.placeEntry, state.customCatalog);
    return (e && e.category === 'raceway') ? e : null;
  }
  function racewayDivHtml(r, cls, extra) {
    var px = ui.cellPx, rc = deps.room.racewayRect(r), look = racewayLook(r.cid);
    var css = 'left:' + (rc[0] * px) + 'px;top:' + (rc[1] * px) + 'px;width:' + ((rc[2] - rc[0]) * px) +
              'px;height:' + ((rc[3] - rc[1]) * px) + 'px';
    if (look === 'ladder') {
      var step = Math.max(3, 9 * px), bar = Math.max(1, Math.min(2, px));
      css += ';background-image:repeating-linear-gradient(' + (r.o === 'v' ? '180deg' : '90deg') +
             ',transparent 0 ' + (step - bar) + 'px,var(--hr-rw-rung) ' + (step - bar) + 'px ' + step + 'px)';
    }
    return '<div class="hr-rw hr-rw-' + look + (cls ? ' ' + cls : '') + '" style="' + css + '"' + (extra || '') + '></div>';
  }
  function racewayTip(r) {
    var cost = Math.round(deps.room.racewayCost(r));
    return racewayName(r) + ' · ' + ftIn(r.len) + ' ' + (r.o === 'v' ? 'north-south' : 'east-west') + ' · ' +
           (r.costFt ? '$' + cost.toLocaleString() + ' ($' + r.costFt + '/ft)' : 'no cost (already there)');
  }
  function renderRaceways() {
    if (!els.roomRw) return;
    var rs = state.raceways || [], html = '';
    for (var i = 0; i < rs.length; i++) {
      var sel = (ui.selection.kind === 'raceway' && ui.selection.rwId === rs[i].id) ? 'hr-rw-sel' : '';
      html += racewayDivHtml(rs[i], sel, ' data-rw-id="' + esc(rs[i].id) + '" title="' + esc(racewayTip(rs[i])) + '"');
    }
    els.roomRw.innerHTML = html;
  }
  // The run a drag from t0 to t makes: it goes the way the drag mostly goes,
  // from where it started to where it ends, centered across on the start.
  function racewayRunFor(e, t0, t) {
    var W = state.widthTiles, H = state.heightTiles, wd = racewayWidthOf(e);
    var o = Math.abs(t.fx - t0.fx) >= Math.abs(t.fy - t0.fy) ? 'h' : 'v';
    var span = o === 'h' ? W : H, across = o === 'h' ? H : W;
    var a0 = o === 'h' ? t0.fx : t0.fy, a1 = o === 'h' ? t.fx : t.fy;
    var lo = Math.max(0, Math.round(Math.min(a0, a1))), hi = Math.min(span, Math.round(Math.max(a0, a1)));
    var c = Math.max(0, Math.min(across - wd, Math.round((o === 'h' ? t0.fy : t0.fx) - wd / 2)));
    return { cid: e.id, o: o, gridCell: o === 'h' ? [lo, c] : [c, lo], len: Math.max(0, hi - lo), widthIn: wd };
  }
  // A press with a raceway armed: a drag runs a new one; a click without a
  // drag picks the raceway under the pointer, if there is one.
  function startRacewayDraw(ev, e) {
    var t0 = pointToTileUnits(ev.clientX, ev.clientY);
    if (t0.fx < 0 || t0.fy < 0 || t0.fx > state.widthTiles || t0.fy > state.heightTiles) return;
    ev.preventDefault();
    var startX = ev.clientX, startY = ev.clientY, dragging = false, run = null;
    function move(m) {
      if (!dragging && Math.abs(m.clientX - startX) < 4 && Math.abs(m.clientY - startY) < 4) return;
      dragging = true;
      run = racewayRunFor(e, t0, pointToTileUnits(m.clientX, m.clientY));
      renderRaceways();
      if (run.len > 0) els.roomRw.insertAdjacentHTML('beforeend', racewayDivHtml(run, 'hr-rw-preview'));
    }
    function up() {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
      if (!dragging || !run) {
        renderRaceways();
        var hit = racewayAt(startX, startY);
        if (hit) select({ kind: 'raceway', rwId: hit });
        else toast('Drag across the room to run the ' + e.name + '.');
        return;
      }
      var res = deps.room.addRaceway(state, { cid: e.id, gridCell: run.gridCell, o: run.o, len: run.len,
                                               widthIn: run.widthIn, costFt: e.cost });
      if (res.ok) { select({ kind: 'raceway', rwId: res.raceway.id }); mutated(); }
      else { renderRaceways(); toast(racewayRefusal(res.reason)); }
    }
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
  }
  // The raceway under a point (the one drawn last, so the top one), or null.
  function racewayAt(clientX, clientY) {
    var t = pointToTileUnits(clientX, clientY), rs = state.raceways || [];
    for (var i = rs.length - 1; i >= 0; i--) {
      var rc = deps.room.racewayRect(rs[i]);
      if (t.fx >= rc[0] && t.fx < rc[2] && t.fy >= rc[1] && t.fy < rc[3]) return rs[i].id;
    }
    return null;
  }
  function racewayRefusal(reason) {
    if (reason === 'short')     return 'Drag farther: a raceway is at least 6 in long.';
    if (reason === 'occupied')  return 'That raceway is already there.';
    if (reason === 'view-only') return 'This build is read only.';
    return 'A raceway has to stay inside the room.';
  }
  // Drag a placed raceway: it moves by the pointer's travel in whole inches.
  function startRacewayDrag(id, ev) {
    if (ui.viewOnly) return;
    var r = deps.room.findRaceway(state, id);
    if (!r) return;
    ev.preventDefault();
    var d = { startX: ev.clientX, startY: ev.clientY }, moved = false, g0 = [r.gridCell[0], r.gridCell[1]];
    var el = els.roomRw.querySelector('[data-rw-id="' + id + '"]');
    function move(m) {
      if (!moved && Math.abs(m.clientX - d.startX) < 4 && Math.abs(m.clientY - d.startY) < 4) return;
      moved = true;
      var dd = dragDelta(d, m), px = ui.cellPx;
      if (el) {
        el.style.left = ((g0[0] + dd.dx) * px) + 'px';
        el.style.top  = ((g0[1] + dd.dy) * px) + 'px';
        el.classList.add('hr-rw-preview');
      }
    }
    function up(u) {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
      if (!moved) return;
      var dd = dragDelta(d, u);
      var res = deps.room.moveRaceway(state, id, [g0[0] + dd.dx, g0[1] + dd.dy]);
      renderRaceways();
      if (res.ok) { renderDetails(); renderRack(); mutated(); }
      else toast(racewayRefusal(res.reason));
    }
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
  }
  // A drag from the palette drops a 4 ft east-west run centered on the
  // pointer, to lengthen, turn or move from there.
  function racewayDropRun(e, clientX, clientY) {
    if (!pointToCell(clientX, clientY)) return null;
    var t = pointToTileUnits(clientX, clientY), wd = racewayWidthOf(e), L = Math.min(48, state.widthTiles);
    var x = Math.max(0, Math.min(state.widthTiles - L, Math.round(t.fx - L / 2)));
    var y = Math.max(0, Math.min(state.heightTiles - wd, Math.round(t.fy - wd / 2)));
    return { cid: e.id, o: 'h', gridCell: [x, y], len: L, widthIn: wd };
  }
  function dropRacewayAt(e, clientX, clientY) {
    var run = racewayDropRun(e, clientX, clientY);
    if (!run) { toast('Out of bounds.'); return; }
    var res = deps.room.addRaceway(state, { cid: e.id, gridCell: run.gridCell, o: run.o, len: run.len,
                                             widthIn: run.widthIn, costFt: e.cost });
    if (res.ok) { select({ kind: 'raceway', rwId: res.raceway.id }); mutated(); }
    else toast(racewayRefusal(res.reason));
  }
  // The right pane's form for a selected raceway.
  function renderRacewayEditPane() {
    var r = deps.room.findRaceway(state, ui.selection.rwId);
    if (!r) { ui.selection = { kind: 'none' }; renderRack(); return; }
    els.rackLabel.style.borderLeft = '';
    els.rackLabel.style.paddingLeft = '';
    els.rackLabel.textContent = racewayName(r);
    els.rackReadout.textContent = '';
    els.rackReadout.className = 'hr-readout';
    var cost = Math.round(deps.room.racewayCost(r));
    els.rackElev.innerHTML =
      '<div class="hr-edit-pane">' +
        '<label class="hr-field"><b>Runs</b><select data-edit-rw="o">' +
          '<option value="h"' + (r.o === 'h' ? ' selected' : '') + '>East-west</option>' +
          '<option value="v"' + (r.o === 'v' ? ' selected' : '') + '>North-south</option>' +
        '</select></label>' +
        '<label class="hr-field"><b>Length (in)</b><input type="number" min="6" step="1" data-edit-rw="len" value="' + r.len + '"></label>' +
        '<label class="hr-field"><b>Cost $/ft</b><input type="number" min="0" step="1" data-edit-rw="costFt" value="' + (r.costFt || 0) + '"></label>' +
        '<p class="hr-note-dim">' + esc(ftIn(r.len)) + ' long and ' + r.widthIn + ' in wide: ' +
          (cost ? '$' + cost.toLocaleString() + '.' : 'no cost (tray that is already there).') +
          ' It hangs overhead, so it passes over racks, walls and blocked floor. Drag it to move it; turning it keeps its start corner.</p>' +
        '<div class="hr-edit-actions"><button type="button" class="hr-ctx-danger" data-edit-rw-del="1">Delete</button></div>' +
      '</div>';
    els.rackElev.querySelectorAll('[data-edit-rw]').forEach(function (inp) {
      inp.addEventListener('change', function () {
        var k = inp.dataset.editRw, patch = {};
        patch[k] = (k === 'o') ? inp.value : (+inp.value || 0);
        var res = deps.room.editRaceway(state, ui.selection.rwId, patch);
        if (!res.ok) toast(racewayRefusal(res.reason));
        renderRaceways(); renderDetails(); renderRack();
        if (res.ok) mutated();
      });
    });
    var del = els.rackElev.querySelector('[data-edit-rw-del]');
    if (del) del.addEventListener('click', removeSelectedRaceway);
  }
  function removeSelectedRaceway() {
    deps.room.removeRaceway(state, ui.selection.rwId);
    select({ kind: 'none' });
    mutated();
  }
  function showRacewayContextMenu(x, y, id) {
    closeRackContextMenu();
    var menu = document.createElement('div');
    menu.className = 'hr-ctx-menu';
    menu.innerHTML = '<button data-ctx="rw-delete" class="hr-ctx-danger">Delete</button>';
    document.body.appendChild(menu);
    var vw = window.innerWidth, vh = window.innerHeight;
    menu.style.left = Math.max(0, Math.min(vw - menu.offsetWidth - 4, x)) + 'px';
    menu.style.top  = Math.max(0, Math.min(vh - menu.offsetHeight - 4, y)) + 'px';
    menu.addEventListener('click', function (cev) {
      var b = cev.target.closest('[data-ctx]');
      if (!b || b.disabled) return;
      if (b.dataset.ctx === 'rw-delete') { deps.room.removeRaceway(state, id); select({ kind: 'none' }); mutated(); }
      closeRackContextMenu();
    });
    wireCtxClose(menu);
    ctxMenuEl = menu;
  }

  // Drag a placed cool source to a new tile. Snap-to-grid; reject onto
  // a rack tile or another cool source.
  function startCoolSourceDrag(csId, ev) {
    var c = deps.room.findCoolSource(state, csId);
    if (!c) return;
    ui.drag = {
      kind: 'coolSource',
      csId: csId,
      origCell: [c.gridCell[0], c.gridCell[1]],     // CFG3: moves by the drag's offset
      startX: ev.clientX, startY: ev.clientY,
      moved: false
    };
    document.addEventListener('pointermove', onDragMove);
    document.addEventListener('pointerup',   onDragEnd, { once: true });
    document.addEventListener('pointercancel', cancelDrag, { once: true });
  }

  // N7: left-click drag to MOVE an ISP. Used by both the demarc box (rack /
  // cooling layers) and the connections-layer uplink glyph. Selects on
  // pointerdown (so a no-move click still selects + opens the edit pane);
  // each move tile-snaps via room.moveUplink (which rejects out-of-bounds
  // and tiles already holding another uplink, so the box never previews an
  // illegal spot) and re-renders both overlays so any links follow live.
  // origCell lets a pointercancel snap the box back.
  function startUplinkDrag(upId, ev) {
    var u = deps.room.findUplink(state, upId);
    if (!u) return;
    clearTextSelection();
    select({ kind: 'uplink', upId: upId });
    ui.drag = {
      kind: 'uplink',
      upId: upId,
      origCell: [u.gridCell[0], u.gridCell[1]],
      startX: ev.clientX, startY: ev.clientY,
      moved: false
    };
    if (els.roomView) els.roomView.classList.add('hr-uplink-dragging');   // closed grab hand
    document.addEventListener('pointermove', onDragMove);
    document.addEventListener('pointerup',   onDragEnd, { once: true });
    document.addEventListener('pointercancel', cancelDrag, { once: true });
  }

  // Context menu for an existing cool source: Convert, Delete. (Full
  // properties are edited in the right pane when the source is selected.)
  // A bare "Paste Here" popup for empty tiles on the cooling / connections
  // layers (the rack layer has its own Add Rack + Paste Here menu). Shown only
  // when the matching clipboard holds something; runs `onPaste` on click.
  function showSimplePasteMenu(x, y, onPaste) {
    closeRackContextMenu();
    var menu = document.createElement('div');
    menu.className = 'hr-ctx-menu';
    menu.innerHTML = '<button data-ctx="paste-here">Paste Here</button>';
    document.body.appendChild(menu);
    var vw = window.innerWidth, vh = window.innerHeight;
    menu.style.left = Math.max(0, Math.min(vw - menu.offsetWidth - 4, x)) + 'px';
    menu.style.top  = Math.max(0, Math.min(vh - menu.offsetHeight - 4, y)) + 'px';
    menu.addEventListener('click', function (cev) {
      var b = cev.target.closest('[data-ctx]');
      if (!b) return;
      onPaste();
      closeRackContextMenu();
    });
    wireCtxClose(menu);
    ctxMenuEl = menu;
  }

  function showCoolSourceContextMenu(x, y, csId) {
    closeRackContextMenu();
    var c = deps.room.findCoolSource(state, csId);
    if (!c) return;
    var menu = document.createElement('div');
    menu.className = 'hr-ctx-menu';
    menu.innerHTML =
      '<button data-ctx="cool-copy">Copy</button>' +
      '<button data-ctx="cool-paste"' + (coolClipboard ? '' : ' disabled') + '>Paste</button>' +
      (c.kind === 'inrow' ? '<button data-ctx="cool-rotate">Rotate</button>'
        : '<button data-ctx="cool-flip">' + (c.kind === 'floor' ? 'Convert to overhead' : 'Convert to floor') + '</button>') +
      '<button data-ctx="cool-delete" class="hr-ctx-danger">Delete</button>';
    document.body.appendChild(menu);
    var vw = window.innerWidth, vh = window.innerHeight;
    menu.style.left = Math.max(0, Math.min(vw - menu.offsetWidth - 4, x)) + 'px';
    menu.style.top  = Math.max(0, Math.min(vh - menu.offsetHeight - 4, y)) + 'px';
    menu.addEventListener('click', function (cev) {
      var b = cev.target.closest('[data-ctx]');
      if (!b || b.disabled) return;
      var act = b.dataset.ctx;
      if (act === 'cool-copy') {
        copySelection();                            // the right-click already selected this source
      } else if (act === 'cool-paste') {
        pasteCoolAuto(c);                           // drop a copy on a free tile near this one
      } else if (act === 'cool-delete') {
        deps.room.removeCoolSource(state, csId);
        select({ kind: 'none' });
        renderCoolSources(); mutated();
      } else if (act === 'cool-rotate') {
        rotateSelectedCooler(csId);
      } else if (act === 'cool-flip') {
        deps.room.editCoolSource(state, csId, { kind: c.kind === 'floor' ? 'overhead' : 'floor' });
        renderCoolSources(); mutated();
      }
      closeRackContextMenu();
    });
    wireCtxClose(menu);
    ctxMenuEl = menu;
  }

  // ── N4: connections layer (directed IN/OUT ports + ISP) ─────────────

  function portRadius() { return Math.max(4, Math.round(ui.cellPx * 24 * 0.16)); }

  // CFG3: where a rack's ports sit by default, in inches from the room's
  // corner: OUT 9 in behind the middle of its cold (front) face, so it
  // clears the centered label, and IN on the middle of its back face.
  function rackPortSpots(r) {
    var R = deps.room, s = R.rackSize(r, state), h = R.hotDir(r.orientation);
    var b = R.orientRect(r.gridCell, r.orientation, s.w, s.d);
    var cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
    return { out: { x: cx - h[0] * (s.d / 2 - 9), y: cy - h[1] * (s.d / 2 - 9) },
             back: { x: cx + h[0] * s.d / 2, y: cy + h[1] * s.d / 2 } };
  }

  // Pixel position of a connection port. Defaults: OUT (purple) near the
  // rack's COLD (front) face, IN (orange) on its back, so the OUT clears the
  // centered rack label. A moved port stores an explicit [fx,fy] offset in
  // inches from gridCell that overrides the default. ISP has one port at
  // its center.
  function portPoint(id, which) {
    var px = ui.cellPx, r = deps.room.findRack(state, id);
    if (r) {
      var stored = (which === 'in') ? r.portIn : r.portOut;
      if (stored) return { x: (r.gridCell[0] + stored[0]) * px, y: (r.gridCell[1] + stored[1]) * px };
      var sp = rackPortSpots(r)[which === 'in' ? 'back' : 'out'];
      return { x: sp.x * px, y: sp.y * px };
    }
    var u = deps.room.findUplink(state, id), half = u ? deps.room.uplinkSize(u) / 2 : 0;
    if (u) return { x: (u.gridCell[0] + half) * px, y: (u.gridCell[1] + half) * px };
    return null;
  }

  // Compact bandwidth string for on-canvas labels (e.g. "30G", "1.5G").
  function bpsShort(b) {
    b = b || 0;
    if (b >= 1e9) return (Math.round(b / 1e8) / 10).toString().replace(/\.0$/, '') + 'G';
    if (b >= 1e6) return Math.round(b / 1e6) + 'M';
    if (b > 0)    return Math.round(b / 1e3) + 'k';
    return '0';
  }

  // Render the connections overlay: directed link lines (arrowheads +
  // traffic labels), ISP glyphs, and each rack's IN (orange) / OUT
  // (purple) ports.
  function renderConnections() {
    if (!els.roomConn) return;
    var px = ui.cellPx;
    var W = state.widthTiles * px, H = state.heightTiles * px;
    var cinfo = deps.engine.connInfo ? deps.engine.connInfo(state, state)
                                     : { racks: {}, uplinks: [], links: [] };
    var upOver = {};
    for (var oi = 0; oi < cinfo.uplinks.length; oi++) upOver[cinfo.uplinks[oi].id] = cinfo.uplinks[oi];

    var rr = portRadius();
    // A 'port' drag either repositions a port (mode 'move') or, from an
    // OUT port over another endpoint, draws a link (mode 'link').
    var dp = (ui.drag && ui.drag.kind === 'port') ? ui.drag : null;
    var selId = (ui.selection.kind === 'rack')   ? ui.selection.rackId
              : (ui.selection.kind === 'uplink') ? ui.selection.upId : null;
    var selLink = (ui.selection.kind === 'link') ? ui.selection : null;
    var selPort = (ui.selection.kind === 'port') ? ui.selection : null;
    var links = state.links || [];

    // Live position for a port mid-move (right-click-hold; drawn at cursor).
    function livePort(rackId, which) {
      if (dp && dp.gesture === 'move' && dp.rackId === rackId && dp.which === which && dp.toX != null) {
        return { x: dp.toX, y: dp.toY };
      }
      return portPoint(rackId, which);
    }

    var svg = '<svg class="hr-conn-svg" width="' + W + '" height="' + H +
              '" viewBox="0 0 ' + W + ' ' + H + '">' +
      '<defs>' +
        '<marker id="hr-arrow" markerWidth="7" markerHeight="7" refX="5.4" refY="3" orient="auto" markerUnits="userSpaceOnUse">' +
          '<path d="M0,0 L6,3 L0,6 Z" class="hr-arrow-ok"/></marker>' +
        '<marker id="hr-arrow-over" markerWidth="7" markerHeight="7" refX="5.4" refY="3" orient="auto" markerUnits="userSpaceOnUse">' +
          '<path d="M0,0 L6,3 L0,6 Z" class="hr-arrow-over"/></marker>' +
      '</defs>';

    // Directed links: OUT → IN / ISP, arrowhead + a traffic label
    // ("+added / aggregate") at the midpoint.
    var labels = '';
    for (var i = 0; i < links.length; i++) {
      var a = livePort(links[i].from, 'out');
      var b = deps.room.findRack(state, links[i].to) ? livePort(links[i].to, 'in') : portPoint(links[i].to);
      if (!a || !b) continue;
      var over = false;
      for (var li = 0; li < cinfo.links.length; li++) {
        if (cinfo.links[li].from === links[i].from && cinfo.links[li].to === links[i].to) { over = cinfo.links[li].over; break; }
      }
      var incident = selId && (links[i].from === selId || links[i].to === selId);
      var isSel = selLink && selLink.from === links[i].from && selLink.to === links[i].to;
      var dx = b.x - a.x, dy = b.y - a.y, len = Math.sqrt(dx * dx + dy * dy) || 1;
      var bx = b.x - dx / len * (rr + 1), by = b.y - dy / len * (rr + 1);
      svg += '<line class="hr-link' + (over ? ' hr-link-over' : '') + (incident ? ' hr-link-incident' : '') +
             (isSel ? ' hr-link-sel' : '') +
             '" data-link-from="' + esc(links[i].from) + '" data-link-to="' + esc(links[i].to) +
             '" x1="' + a.x.toFixed(1) + '" y1="' + a.y.toFixed(1) +
             '" x2="' + bx.toFixed(1) + '" y2="' + by.toFixed(1) +
             '" marker-end="url(#' + (over ? 'hr-arrow-over' : 'hr-arrow') + ')"/>';
      var rf = cinfo.racks[links[i].from], sf = cinfo.sites ? cinfo.sites[links[i].from] : null;
      if (rf || sf) {
        var mx = (a.x + bx) / 2, my = (a.y + by) / 2;
        labels += '<text class="hr-link-label' + (over ? ' hr-link-label-over' : '') +
                  '" x="' + mx.toFixed(1) + '" y="' + (my - 3).toFixed(1) + '">' +
                  (rf ? '+' + bpsShort(rf.demand) + ' / ' + bpsShort(rf.flow) : esc(siteLinkText(links[i].from, sf))) + '</text>';
      }
    }

    // Rubber-band line while drawing a new link (OUT port → cursor).
    if (dp && dp.gesture === 'link' && dp.toX != null) {
      var ps = portPoint(dp.fromId, 'out');
      if (ps) svg += '<line class="hr-link hr-link-draft" x1="' + ps.x.toFixed(1) + '" y1="' + ps.y.toFixed(1) +
                     '" x2="' + dp.toX.toFixed(1) + '" y2="' + dp.toY.toFixed(1) + '"/>';
    }

    // ISP glyphs (single upload port marked with a ring).
    var ups = state.uplinks || [];
    var upIn = gm().UPLINK_IN, sz = Math.max(10, upIn * px - 4);   // CFG3: a 24 in box
    for (var k = 0; k < ups.length; k++) {
      var up = ups[k];
      if (up.kind === 'site') { var sg = siteGlyph(up, px, rr, dp, W); svg += sg.svg; labels += sg.label; continue; }   // N9
      var cx = (up.gridCell[0] + upIn / 2) * px, cy = (up.gridCell[1] + upIn / 2) * px, half = sz / 2;
      var over2 = upOver[up.id] && upOver[up.id].over;
      var upSel = (ui.selection.kind === 'uplink' && ui.selection.upId === up.id) ? ' hr-uplink-sel' : '';
      var upTgt = (dp && dp.targetId === up.id) ? ' hr-uplink-linkend' : '';
      svg += '<g class="hr-uplink' + (over2 ? ' hr-uplink-over' : '') + upSel + upTgt + '" data-uplink-id="' + esc(up.id) +
             '" transform="translate(' + (cx - half).toFixed(1) + ',' + (cy - half).toFixed(1) + ')">' +
               '<rect x="0" y="0" width="' + sz + '" height="' + sz + '" rx="3" />' +
               '<path d="M ' + (sz * 0.32) + ' ' + (sz * 0.68) + ' L ' + (sz * 0.32) + ' ' + (sz * 0.32) +
                 ' M ' + (sz * 0.22) + ' ' + (sz * 0.42) + ' L ' + (sz * 0.32) + ' ' + (sz * 0.30) +
                 ' L ' + (sz * 0.42) + ' ' + (sz * 0.42) +
                 ' M ' + (sz * 0.68) + ' ' + (sz * 0.32) + ' L ' + (sz * 0.68) + ' ' + (sz * 0.68) +
                 ' M ' + (sz * 0.58) + ' ' + (sz * 0.58) + ' L ' + (sz * 0.68) + ' ' + (sz * 0.70) +
                 ' L ' + (sz * 0.78) + ' ' + (sz * 0.58) + '" class="hr-uplink-glyph" fill="none"/>' +
             '</g>' +
             '<circle class="hr-port hr-port-isp" data-uplink-id="' + esc(up.id) + '" data-port="isp" ' +
               'cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="' + (half + 2).toFixed(1) + '"/>';
    }

    // Rack ports: IN (orange) + OUT (purple). Source OUT, prospective
    // target, and the selected port get highlight classes.
    var racks = state.racks || [];
    for (var ri = 0; ri < racks.length; ri++) {
      var rk = racks[ri];
      var pin = livePort(rk.id, 'in'), pout = livePort(rk.id, 'out');
      var tgt = dp && dp.targetId === rk.id ? ' hr-port-target' : '';
      var src = dp && dp.fromId === rk.id && dp.which === 'out' ? ' hr-port-active' : '';
      var inSel  = selPort && selPort.rackId === rk.id && selPort.portWhich === 'in'  ? ' hr-port-sel' : '';
      var outSel = selPort && selPort.rackId === rk.id && selPort.portWhich === 'out' ? ' hr-port-sel' : '';
      svg += '<circle class="hr-port hr-port-in' + tgt + inSel + '" data-port-rack="' + esc(rk.id) + '" data-port="in" ' +
               'cx="' + pin.x.toFixed(1) + '" cy="' + pin.y.toFixed(1) + '" r="' + rr + '"/>';
      svg += '<circle class="hr-port hr-port-out' + src + outSel + '" data-port-rack="' + esc(rk.id) + '" data-port="out" ' +
               'cx="' + pout.x.toFixed(1) + '" cy="' + pout.y.toFixed(1) + '" r="' + rr + '"/>';
    }

    svg += labels + '</svg>';     // labels last so they sit above lines/ports
    els.roomConn.innerHTML = svg;
    renderDemarcs();              // N7: keep the plan-view demarc boxes in sync
  }

  // N7: ISP "demarc" boxes - a small box per uplink in the room plan view,
  // mirroring the 3D demarcation box. Lives in a persistent overlay that
  // shows on every layer EXCEPT Connections (where renderConnections draws
  // the richer uplink glyph + ports + links). Selectable on the rack /
  // cooling layers so its Gbps + monthly cost can be edited from anywhere;
  // the box always reflects the SAME room.uplinks record the Connections
  // layer edits. Rendered from renderConnections so every uplink mutation
  // refreshes both overlays.
  function renderDemarcs() {
    if (!els.roomDemarc) return;
    var ups = state.uplinks || [];
    var px = ui.cellPx;
    var bpx = gm().UPLINK_IN * px;                   // CFG3: a 24 in box
    var inset = Math.max(2, Math.floor(bpx * 0.18));
    var g = Math.max(8, bpx - inset * 2);
    var html = '';
    for (var i = 0; i < ups.length; i++) {
      var u = ups[i];
      var site = u.kind === 'site';                    // N9: a remote site's smaller box
      if (site) {
        var sbpx = deps.room.uplinkSize(u) * px;
        inset = Math.max(1, Math.floor(sbpx * 0.12));
        g = Math.max(6, sbpx - inset * 2);
      } else {
        inset = Math.max(2, Math.floor(bpx * 0.18));
        g = Math.max(8, bpx - inset * 2);
      }
      var x = u.gridCell[0] * px + inset, y = u.gridCell[1] * px + inset;
      var sel = (ui.selection.kind === 'uplink' && ui.selection.upId === u.id) ? ' hr-demarc-sel' : '';
      var gb = (u.maxBps || 0) / 1e9;
      var gbTxt = gb > 0 ? ((Math.round(gb * 10) / 10).toString().replace(/\.0$/, '') + ' Gbps') : '0';
      var title = site ? uplinkLabel(u.id) + ' (remote site): ' + gbTxt + ' ' + (u.media === 'fiber' ? 'fiber' : 'copper')
                       : uplinkLabel(u.id) + ' (ISP demarc): ' + gbTxt +
                         (u.costMo ? ', $' + (u.costMo | 0).toLocaleString() + '/mo' : '');
      if (site) {
        html += '<svg class="hr-demarc hr-demarc-site hr-site-' + (u.media === 'fiber' ? 'fiber' : 'copper') + sel +
                '" data-demarc-id="' + esc(u.id) + '" role="button" tabindex="0" title="' + esc(title) + '" ' +
                'style="left:' + x + 'px;top:' + y + 'px;width:' + g + 'px;height:' + g + 'px" ' +
                'viewBox="0 0 ' + g + ' ' + g + '">' +
                  '<rect x="0.5" y="0.5" width="' + (g - 1) + '" height="' + (g - 1) + '" rx="2"/>' +
                  '<circle class="hr-demarc-glyph" cx="' + (g / 2) + '" cy="' + (g / 2) + '" r="' + Math.max(1.5, g * 0.2).toFixed(1) + '"/>' +
                '</svg>';
        continue;
      }
      html += '<svg class="hr-demarc' + sel + '" data-demarc-id="' + esc(u.id) +
              '" role="button" tabindex="0" title="' + esc(title) + '" ' +
              'style="left:' + x + 'px;top:' + y + 'px;width:' + g + 'px;height:' + g + 'px" ' +
              'viewBox="0 0 ' + g + ' ' + g + '">' +
                '<rect x="0.5" y="0.5" width="' + (g - 1) + '" height="' + (g - 1) + '" rx="2"/>' +
                '<path d="M ' + (g * 0.32) + ' ' + (g * 0.68) + ' L ' + (g * 0.32) + ' ' + (g * 0.32) +
                  ' M ' + (g * 0.22) + ' ' + (g * 0.42) + ' L ' + (g * 0.32) + ' ' + (g * 0.30) + ' L ' + (g * 0.42) + ' ' + (g * 0.42) +
                  ' M ' + (g * 0.68) + ' ' + (g * 0.32) + ' L ' + (g * 0.68) + ' ' + (g * 0.68) +
                  ' M ' + (g * 0.58) + ' ' + (g * 0.58) + ' L ' + (g * 0.68) + ' ' + (g * 0.70) + ' L ' + (g * 0.78) + ' ' + (g * 0.58) +
                  '" class="hr-demarc-glyph" fill="none"/>' +
              '</svg>';
    }
    els.roomDemarc.innerHTML = html;
  }

  function handleConnPointerDown(ev) {
    var portEl = ev.target.closest('[data-port]');
    var upEl = ev.target.closest('[data-uplink-id]');
    var rackEl = ev.target.closest('.hr-rack-tile');
    var linkEl = ev.target.closest('.hr-link');
    // Place-uplink tool: click empty floor (not a port/glyph/rack) to drop one.
    if (ui.connTool === 'uplink' && !upEl && !rackEl && !portEl) {
      var uv = ui.placeEntry ? deps.data.getEntry(ui.placeEntry, state.customCatalog) : null;
      var cell = pointToBlock(ev.clientX, ev.clientY, isUplinkEntry(uv) ? upSizeOf(uv) : gm().UPLINK_IN);
      if (cell) {
        var uopts = isUplinkEntry(uv) ? upOptsOf(uv) : undefined;
        var res = deps.room.addUplink(state, [cell.x, cell.y], uopts);
        if (res.ok) {
          if (!ui.placeEntry) ui.connTool = null;   // bare tool is one-shot; a variant stamp stays armed
          select({ kind: 'uplink', upId: res.uplink.id });   // select the new uplink (details + edit)
          renderArmed();
          mutated();
        }
        else toast(res.reason === 'occupied' ? 'An ISP or site is already here.' : 'Out of bounds.');
      }
      return;
    }
    // LEFT-click a port to use it: drag an OUT port onto another rack/ISP
    // to draw a link; a click without movement selects the port (its info
    // shows in the lower panes). Moving a port is right-click-hold instead
    // (wired in wireRoomPan), so a missed left-drag just cancels - it never
    // accidentally repositions the port.
    if (portEl && portEl.dataset.port === 'out') { startPortDrag(portEl.dataset.portRack, 'out', 'link', ev); return; }
    if (portEl && portEl.dataset.port === 'in')  { startPortDrag(portEl.dataset.portRack, 'in', 'select', ev); return; }
    // N7: left-click an ISP (box or its upload ring) → select, or drag to
    // move it; the linked rack lines follow live. Receiving a link is
    // unaffected (that gesture starts on a rack's OUT port, not the ISP).
    if (upEl)   { startUplinkDrag(upEl.dataset.uplinkId, ev); return; }
    if (rackEl) { select({ kind: 'rack', rackId: rackEl.dataset.rackId }); return; }
    // Click a link line → select it (info shows in both lower panes).
    if (linkEl) {
      select({ kind: 'link', from: linkEl.dataset.linkFrom, to: linkEl.dataset.linkTo });
      return;
    }
    select({ kind: 'none' });
  }

  // gesture: 'link' (left-drag OUT → link, no-move selects),
  //          'select' (left IN → no-move selects, drag cancels),
  //          'move' (right-click-hold → reposition the port).
  // A drag across the room can leave a stray text selection behind. If the
  // next drag starts inside it, the browser begins a native drag and sends
  // pointercancel, which snapped a moved ISP or site back to where it was.
  // Clearing it (not preventDefault) keeps the blur that commits an edit field.
  function clearTextSelection() {
    var s = window.getSelection && window.getSelection();
    if (s && s.rangeCount && !s.isCollapsed) s.removeAllRanges();
  }

  function startPortDrag(rackId, which, gesture, ev) {
    clearTextSelection();
    ui.drag = { kind: 'port', rackId: rackId, which: which, gesture: gesture, fromId: rackId,
                targetId: null, startX: ev.clientX, startY: ev.clientY, toX: null, toY: null, moved: false };
    document.addEventListener('pointermove', onDragMove);
    document.addEventListener('pointerup',   onDragEnd, { once: true });
    document.addEventListener('pointercancel', cancelDrag, { once: true });
  }

  function linkFailMsg(reason) {
    switch (reason) {
      case 'dup':          return 'Those are already linked.';
      case 'out-occupied': return 'This already has an outbound link: one OUT per rack or site.';
      case 'to-site':      return 'A remote site only sends: drag its OUT port onto a rack.';
      case 'cycle':        return 'That would loop the path back on itself.';
      case 'self':         return 'A rack cannot link to itself.';
      default:             return 'Could not connect those.';
    }
  }

  // Link right-click → Delete. Mirrors the uplink menu; the line stays
  // highlighted (hr-link-sel) while the menu is open so it's clear which
  // run will be removed.
  function showLinkContextMenu(x, y, a, b) {
    closeRackContextMenu();
    var menu = document.createElement('div');
    menu.className = 'hr-ctx-menu';
    menu.innerHTML =
      '<button data-ctx="link-delete" class="hr-ctx-danger">Delete</button>';
    document.body.appendChild(menu);
    var vw = window.innerWidth, vh = window.innerHeight;
    menu.style.left = Math.max(0, Math.min(vw - menu.offsetWidth - 4, x)) + 'px';
    menu.style.top  = Math.max(0, Math.min(vh - menu.offsetHeight - 4, y)) + 'px';
    menu.addEventListener('click', function (cev) {
      var btn = cev.target.closest('[data-ctx]');
      if (!btn) return;
      if (btn.dataset.ctx === 'link-delete') {
        deps.room.removeLink(state, a, b);
        if (ui.selection.kind === 'link') select({ kind: 'none' });
        else renderConnections();
        mutated();
      }
      closeRackContextMenu();
    });
    wireCtxClose(menu);
    ctxMenuEl = menu;
  }

  // Uplink right-click → Delete. (Full properties are edited in the right
  // pane when the uplink is selected.)
  function showUplinkContextMenu(x, y, upId) {
    closeRackContextMenu();
    var u = deps.room.findUplink(state, upId);
    if (!u) return;
    var menu = document.createElement('div');
    menu.className = 'hr-ctx-menu';
    menu.innerHTML =
      '<button data-ctx="up-copy">Copy</button>' +
      '<button data-ctx="up-paste"' + (uplinkClipboard ? '' : ' disabled') + '>Paste</button>' +
      '<button data-ctx="up-delete" class="hr-ctx-danger">Delete</button>';
    document.body.appendChild(menu);
    var vw = window.innerWidth, vh = window.innerHeight;
    menu.style.left = Math.max(0, Math.min(vw - menu.offsetWidth - 4, x)) + 'px';
    menu.style.top  = Math.max(0, Math.min(vh - menu.offsetHeight - 4, y)) + 'px';
    menu.addEventListener('click', function (cev) {
      var b = cev.target.closest('[data-ctx]');
      if (!b || b.disabled) return;
      var act = b.dataset.ctx;
      if (act === 'up-copy')       copySelection();        // right-click already selected this uplink
      else if (act === 'up-paste') pasteUplinkAuto(u);     // drop a copy on a free tile near this one
      else if (act === 'up-delete') { deps.room.removeUplink(state, upId); renderConnections(); mutated(); }
      closeRackContextMenu();
    });
    wireCtxClose(menu);
    ctxMenuEl = menu;
  }

  // Right-click a connection port → menu to reset it to its default
  // position. (Right-click-and-drag still repositions it.)
  function showPortContextMenu(x, y, rackId, which) {
    closeRackContextMenu();
    var r = deps.room.findRack(state, rackId);
    if (!r) return;
    var atDefault = !(which === 'in' ? r.portIn : r.portOut);
    var menu = document.createElement('div');
    menu.className = 'hr-ctx-menu';
    menu.innerHTML =
      '<button data-ctx="port-reset"' + (atDefault ? ' disabled title="Already at the default position"' : '') +
        '>Default Position</button>';
    document.body.appendChild(menu);
    var vw = window.innerWidth, vh = window.innerHeight;
    menu.style.left = Math.max(0, Math.min(vw - menu.offsetWidth - 4, x)) + 'px';
    menu.style.top  = Math.max(0, Math.min(vh - menu.offsetHeight - 4, y)) + 'px';
    menu.addEventListener('click', function (cev) {
      var b = cev.target.closest('[data-ctx]');
      if (!b || b.disabled) return;
      if (b.dataset.ctx === 'port-reset') {
        deps.room.setRackPort(state, rackId, which, null);
        renderConnections(); renderRack(); renderDetails(); mutated();
      }
      closeRackContextMenu();
    });
    wireCtxClose(menu);
    ctxMenuEl = menu;
  }

  // F12: data-center-floor power reads in kW (the underlying powerWatts state
  // stays in watts; we divide at render). Up to one decimal, trailing .0
  // dropped. Per-device / per-rack power keeps its native watts.
  function kwNum(watts) {
    return (Math.round((watts || 0) / 100) / 10).toLocaleString();
  }

  function renderTopReadout() {
    if (!ui.lastSummary) return;
    var s = ui.lastSummary;
    var budget = state.scenario && state.scenario.locked && state.scenario.locked.budgetUsd;
    // Two-line readout: Racks/Cost/Power on line 1, BTU/VM/GPU/TB/uplink
    // on line 2. The armed-message span sits on a third line beneath.
    var line1 = [];
    line1.push('Racks: ' + s.rackCount);
    line1.push(costToken(s, budget));
    line1.push(kwNum(s.watts) + ' / ' + kwNum(s.powerCap) + ' kW');
    var line2 = [];
    line2.push(Math.round(s.btu) + ' / ' + s.coolingCap + ' BTU');
    if (s.vmCapacity) line2.push(s.vmCapacity + ' VM');
    if (s.gpuCount)   line2.push(s.gpuCount + ' GPU');
    if (s.storageTB)  line2.push(s.storageTB + ' TB');
    // "Show KPIs" (Settings, default OFF): the operational/derived tokens -
    // power $/mo, ISP $/mo, power-cut resilience, 3yr TCO, PUE - only render
    // when the pref is on, keeping the bar short by default. Core build facts
    // (racks, cost, power, heat, VM/GPU/TB, temp) always show.
    var kpisOn = !(NS.menu && NS.menu.kpisEnabled) || NS.menu.kpisEnabled();
    // E9: recurring electricity opex at a progressive rate (climbs - and
    // accelerates - as draw crosses tier breakpoints). Separate from the
    // capex cost token; tooltip shows the marginal rate + yearly figure.
    if (kpisOn && s.powerCost && s.powerCost.usdPerMonth > 0) {
      var pc = s.powerCost;
      line2.push('<span class="hr-power-cost" title="Electricity at a progressive rate: the marginal ' +
        '$' + pc.marginalUsdPerKwh.toFixed(2) + '/kWh climbs as you draw more power. ' +
        '≈ $' + Math.round(pc.usdPerYear).toLocaleString() + '/yr">' +
        '⚡ $' + Math.round(pc.usdPerMonth).toLocaleString() + '/mo</span>');
    }
    // N7 + E10: recurring ISP opex = a flat monthly fee (N7) PLUS usage-based
    // transit at a progressive rate that climbs with link utilisation (E10).
    // Surfaced as one monthly figure beside the power opex; ⚠ when any uplink
    // is bursting past its committed cap (the pricey top band).
    var ispUse = (s.ispUsage && s.ispUsage.usdPerMonth) || 0;
    var ispTotal = (s.ispCostMo || 0) + ispUse;
    if (kpisOn && ispTotal > 0) {
      var ispOver = !!(s.ispUsage && s.ispUsage.overCap);
      var ispTip = 'ISP opex per month: $' + Math.round(s.ispCostMo || 0).toLocaleString() + ' flat fee + $' +
        Math.round(ispUse).toLocaleString() + ' usage (progressive transit: the $/Gbps climbs as a link is pushed harder' +
        (ispOver ? '; you are bursting PAST a committed cap into the top band' : '') + '). ≈ $' +
        Math.round(ispTotal * 12).toLocaleString() + '/yr';
      line2.push('<span class="hr-isp-cost' + (ispOver ? ' hr-isp-over' : '') + '" title="' + ispTip + '">' +
        '🌐 $' + Math.round(ispTotal).toLocaleString() + '/mo' + (ispOver ? ' ⚠' : '') + '</span>');
    }
    // E4: power-cut resilience posture - generator (rides indefinitely), UPS
    // only (finite battery runtime), or off (no backup). Red when on UPS-only
    // with a problem (gen can't help / unprotected load) or fully unprotected.
    var rez = s.resilience;
    if (kpisOn && rez && rez.tier !== 'none') {
      var rtxt, rcls, rtip;
      // E17: room-UPS coverage; E18: PDUs drawing from UPSs in other racks.
      var poolNote = '';
      if (rez.hasDcUps && rez.poolCoveredW > 0) poolNote += ' Room UPS covers ' + Math.round(rez.poolCoveredW) + ' W.';
      if (rez.feedCount > 0) poolNote += ' ' + rez.feedCount + ' PDU feed' + (rez.feedCount > 1 ? 's' : '') + ' draw from a UPS in another rack.';
      if (rez.tier === 'generator') {
        rtxt = '🔌 Generator'; rcls = 'hr-resil-ok';
        rtip = 'Rides a power cut indefinitely (fuel permitting): the UPS bridges the ' + rez.transferSec +
          ' s transfer and the ' + Math.round(rez.genCapW / 1000) + ' kW generator carries the ' +
          Math.round(rez.totalEquipW) + ' W load.' + poolNote;
      } else if (rez.tier === 'ups') {
        var bad = rez.genTransferGap || rez.genUndersized || rez.unprotectedW > 0;
        rtxt = '🔋 ' + fmtRuntime(rez.runtimeMin) + (bad ? ' ⚠' : '');
        rcls = bad ? 'hr-resil-bad' : 'hr-resil';
        rtip = 'On UPS battery only: about ' + fmtRuntime(rez.runtimeMin) + ' on a power cut, then dark. ' +
          (!rez.hasGen ? 'No generator.'
            : rez.genUndersized ? 'The generator is too small to carry the load.'
            : rez.genTransferGap ? 'The generator transfer is longer than the UPS runtime, so load drops before it starts.'
            : '') +
          (rez.unprotectedW > 0 ? ' ' + Math.round(rez.unprotectedW) + ' W is unprotected (no UPS).' : '') +
          poolNote;
      } else {   // off
        rtxt = '⚠ No backup'; rcls = 'hr-resil-bad';
        rtip = 'Powered equipment with no UPS: it all drops on a power cut.';
      }
      line2.push('<span class="' + rcls + '" title="' + rtip + '">' + rtxt + '</span>');
    }
    // E5: 3-year total cost of ownership = capex + 3 x annual opex (electricity
    // E9 + ISP E10). Computed inline from the summary so it costs nothing extra;
    // the menu's TCO Report has the full charts. Tooltip breaks it down.
    var tcoCapex = s.cost || 0;
    var tcoPowerYr = (s.powerCost && s.powerCost.usdPerYear) || 0;
    var tcoIspYr = ((s.ispCostMo || 0) * 12) + ((s.ispUsage && s.ispUsage.usdPerYear) || 0);
    var tcoLeaseYr = (s.rentCostMo || 0) * 12;   // E12: leased equipment opex
    var tcoOpexYr = tcoPowerYr + tcoIspYr + tcoLeaseYr;
    var tco3 = tcoCapex + 3 * tcoOpexYr;
    if (kpisOn && tco3 > 0) {
      var tcoTip = '3-year TCO: $' + Math.round(tco3).toLocaleString() + ' = capex $' +
        Math.round(tcoCapex).toLocaleString() + ' + 3 x annual opex $' + Math.round(tcoOpexYr).toLocaleString() +
        ' (power $' + Math.round(tcoPowerYr).toLocaleString() + ' + ISP $' + Math.round(tcoIspYr).toLocaleString() +
        (tcoLeaseYr > 0 ? ' + lease $' + Math.round(tcoLeaseYr).toLocaleString() : '') +
        ' / yr). TCO Report in the menu has charts.';
      line2.push('<span class="hr-tco-token" title="' + tcoTip + '">💰 3yr $' + Math.round(tco3).toLocaleString() + '</span>');
    }
    // Room temperature estimate replaces the uplink readout. Always
    // shown; F / C.
    var temp = deps.engine.estimateRoomTemp(state, state);
    line2.push('~' + Math.round(temp.f) + '°F / ' + Math.round(temp.c) + '°C');
    // E15: Power Usage Effectiveness = total facility power / IT power. Shown
    // only with an IT load to measure; green < 1.5 (efficient), marigold
    // 1.5-2.0 (fair), red >= 2.0 (cooling overhead dominates). Over-cooling
    // (piling on diffuser fans the load doesn't need) raises it like under-
    // cooling does - the teaching point that cooling is not free.
    var pueInfo = deps.engine.pue(state, state);
    if (kpisOn && pueInfo.itW > 0 && pueInfo.pue > 0) {
      var pv = pueInfo.pue;
      var pueCls = pv < 1.5 ? 'hr-pue-ok' : (pv < 2.0 ? 'hr-pue' : 'hr-pue-bad');
      var pueTip = 'Power Usage Effectiveness = total facility power / IT power ' +
        '(1.00 = no overhead; lower is better). IT ' + Math.round(pueInfo.itW) +
        ' W + cooling ' + Math.round(pueInfo.coolingW) + ' W (chiller ' +
        Math.round(pueInfo.chillerW) + ' W at COP ' + pueInfo.cop + ' + fans ' +
        Math.round(pueInfo.fanW) + ' W). Over-cooling raises PUE just like under-cooling.';
      var bpPue = deps.engine.bypassAir(state, state);
      if (bpPue.fanW >= 1) pueTip += ' Bypass air takes ' + Math.round(bpPue.fanW) + ' W of the fans.';
      line2.push('<span class="' + pueCls + '" title="' + pueTip + '">PUE ' + pv.toFixed(2) + '</span>');
    }
    // E23: bypass air, the placed cooling's air that goes past the racks.
    var bpTok = kpisOn ? deps.engine.bypassAir(state, state) : null;
    if (bpTok && bpTok.supplyCfm > 0 && bpTok.bypassCfm >= 1) {
      line2.push('<span class="hr-bypass-token' + (bpTok.frac >= deps.engine.BYPASS_WARN ? ' hr-bypass-bad' : '') +
        '" title="' + esc(bypassTip(bpTok)) + '">Bypass ' + Math.round(bpTok.frac * 100) + '%</span>');
    }
    var classes = '';
    if (s.powerHeadroom < 0 || s.coolingHeadroom < 0) classes = ' hr-readout-bad';
    els.roomReadout.className = 'hr-readout' + classes;
    // Stack the readout into TWO width-balanced lines (not the old lopsided
    // <br> split, not one greedy line). The readout box is content-sized (CSS
    // flex 0 1 auto), so keeping it to two short stacked lines lets the
    // Power/Cooling/Budget bars (greedy flex) expand to fill the rest of the
    // toolbar - in a blank build the bars now stretch the full width instead of
    // stopping short. The split minimises the width difference between the two
    // lines so neither is long-and-short.
    var lines = balanceReadout(line1.concat(line2));
    els.roomReadout.innerHTML =
      '<span class="hr-readout-line">' + roJoin(lines[0]) + '</span>' +
      '<span class="hr-readout-line">' + roJoin(lines[1]) + '</span>';
    renderHeadroomBars();
  }

  // Re-render just the top readout (used by the Show-KPIs toggle so its tokens
  // appear/disappear immediately without a full recompute). Safe to call before
  // the first summary exists - renderTopReadout no-ops then.
  function refreshReadout() { renderTopReadout(); }

  // Join readout pieces with a `·`, each piece an atomic non-breaking unit so a
  // value never breaks mid-token (only at a separator if a line must wrap).
  function roJoin(parts) {
    return parts.map(function (p) { return '<span class="hr-ro-item">' + p + '</span>'; }).join(' · ');
  }

  // Split the readout pieces into two lines with the most even width. Weight is
  // the visible text length (tags stripped; wide glyphs / emoji count double),
  // and we cut where the running width is closest to half the total - so the two
  // stacked lines come out roughly equal instead of long-then-short.
  function balanceReadout(parts) {
    if (parts.length < 2) return [parts, []];
    function weight(html) {
      var t = String(html).replace(/<[^>]*>/g, '').replace(/&[a-z]+;/gi, ' ');
      var w = 0;
      for (var i = 0; i < t.length; i++) w += (t.charCodeAt(i) > 0x2000) ? 2 : 1;
      return w;
    }
    var ws = parts.map(weight);
    var total = 0, i;
    for (i = 0; i < ws.length; i++) total += ws[i];
    var run = 0, best = 1, bestDiff = Infinity;
    for (i = 0; i < parts.length - 1; i++) {       // cut after item i (1..n-1 on line 1)
      run += ws[i];
      var diff = Math.abs(run - (total - run));
      if (diff < bestDiff) { bestDiff = diff; best = i + 1; }
    }
    return [parts.slice(0, best), parts.slice(best)];
  }

  // Cost token for the top readout, color-coded by the elements that
  // make it up: equipment (green) + cooling (cyan). When the scenario
  // locks a budget the under/over budget chip wraps the total, then the
  // colored breakdown follows in parens; otherwise the breakdown is the
  // token. With no cool sources the breakdown collapses to a plain total.
  function costToken(s, budget) {
    var equip = Math.round(s.equipCost || 0);
    var cool  = Math.round(s.coolCost  || 0);
    var walls = Math.round(s.wallCost  || 0);   // W1/W2: interior and non-drywall outer walls
    var rwc   = Math.round(s.racewayCost || 0); // N10: overhead raceways
    var total = Math.round(s.cost || 0);
    var split = cool > 0 || walls > 0 || rwc > 0;
    var breakdown = '';
    if (split) {
      breakdown = '<span class="hr-cost-equip" title="Equipment cost">$' +
                    equip.toLocaleString() + '</span>';
      if (cool > 0) {
        breakdown += ' + <span class="hr-cost-cool" title="Cooling cost">$' +
                       cool.toLocaleString() + '</span>';
      }
      if (walls > 0) {
        breakdown += ' + <span class="hr-cost-walls" title="Wall cost">$' +
                       walls.toLocaleString() + '</span>';
      }
      if (rwc > 0) {
        breakdown += ' + <span class="hr-cost-rw" title="Raceway cost">$' +
                       rwc.toLocaleString() + '</span>';
      }
    }
    if (budget != null) {
      var over = total > budget;
      var chipCls = 'hr-budget-chip ' + (over ? 'hr-budget-over' : 'hr-budget-under');
      var chip = '<span class="' + chipCls + '">$' + total.toLocaleString() +
                 ' / $' + budget.toLocaleString() + '</span>';
      return split ? (chip + ' (' + breakdown + ')') : chip;
    }
    return split ? breakdown : ('$' + total.toLocaleString());
  }

  // Headroom bars (UI3). Power, Cooling, and (when locked by the
  // scenario) Budget render as full label / track / value rows
  // stacked vertically inside the top toolbar between the Notes
  // button and the Racks readout. Each bar fills used / cap and
  // steps through green -> amber -> red as headroom drops.
  function renderHeadroomBars() {
    if (!ui.lastSummary || !els.toolbarBars) return;
    var s = ui.lastSummary;
    var fmtInt    = function (n) { return Math.round(n).toLocaleString(); };
    var fmtDollar = function (n) { return '$' + Math.round(n).toLocaleString(); };
    // All three bars always render. Budget falls back to a "no cap"
    // bar (`$X` only, muted fill) when the loaded state has no
    // scenario-locked budget.
    var budget = state.scenario && state.scenario.locked && state.scenario.locked.budgetUsd;
    // Power + Budget bars split their fill proportionally: equipment
    // (green) + cooling (cyan), matching the cost readout's color
    // scheme. The Cooling/BTU bar isn't split - cool sources remove
    // heat, they don't add to the BTU load.
    var rows = [
      barRow('Power',   s.watts, s.powerCap,   'kW',  kwNum,  false, s.coolWatts),
      barRow('Cooling', s.btu,   s.coolingCap, 'BTU', fmtInt),
      barRow('Budget',  s.cost,  budget != null ? budget : 0, '', fmtDollar, true, s.coolCost)
    ];
    // UI12: a Network bar appears only on the Connections layer - aggregate
    // bandwidth routed to the ISPs vs the total capacity of every ISP uplink
    // in the room. Both come from engine.connInfo's per-uplink load/cap (bps,
    // shown as Gbps; muted "no cap" fallback when there are no uplinks).
    if (currentLayer() === 'connections' && deps.engine.connInfo) {
      var ci = deps.engine.connInfo(state, state);
      var netLoad = 0, netCap = 0;
      for (var ni = 0; ni < ci.uplinks.length; ni++) { netLoad += ci.uplinks[ni].load; netCap += ci.uplinks[ni].cap; }
      var fmtGbps = function (n) { return (n >= 10 ? Math.round(n) : Math.round(n * 10) / 10).toLocaleString(); };
      rows.push(barRow('Network', netLoad / 1e9, netCap / 1e9, 'Gbps', fmtGbps, false));
    }
    els.toolbarBars.innerHTML = rows.join('');
    // The legacy below-toolbar strip is no longer used; clear it so it
    // collapses via the `:empty { display: none }` rule.
    if (els.headroomBars) els.headroomBars.innerHTML = '';
  }

  // Map used/cap to a level class once - reused by both row + chip.
  function headroomLevel(used, cap) {
    if (cap <= 0)         return 'muted';
    if (used > cap)       return 'over';
    var r = used / cap;
    if (r >= 0.85)        return 'high';
    if (r >= 0.70)        return 'mid';
    return 'ok';
  }

  // Compact inline bar chip for the toolbar: short label + fill track,
  // no inline value text (the readout already shows used / cap). The
  // tooltip shows the raw values with an optional `prefix` (e.g. "$"
  // for the budget chip).
  function barChip(label, used, cap, prefix) {
    var pct = (cap > 0) ? Math.min(100, (used / cap) * 100) : 0;
    var level = headroomLevel(used, cap);
    var pfx = prefix || '';
    return '<div class="hr-bar-chip hr-headroom-' + level + '" ' +
           'title="' + pfx + Math.round(used).toLocaleString() + ' / ' +
                       pfx + Math.round(cap).toLocaleString() + '">' +
             '<span class="hr-bar-chip-label">' + label + '</span>' +
             '<div class="hr-headroom-track">' +
               '<div class="hr-headroom-fill" style="width:' + pct.toFixed(1) + '%"></div>' +
             '</div>' +
           '</div>';
  }

  // Full-width row for the strip under the toolbar: label, fill track,
  // used / cap text. `pctOnly`=true omits the unit suffix (used for
  // the budget row which already prefixes "$"). `coolPart` (optional)
  // is the portion of `used` contributed by cool sources; when set,
  // the fill splits into an equipment segment (green) + a cooling
  // segment (cyan), proportional to each share of the cap - matching
  // the cost readout's color scheme.
  function barRow(label, used, cap, unit, fmt, pctOnly, coolPart) {
    var pct = (cap > 0) ? Math.min(100, (used / cap) * 100) : 0;
    var level = headroomLevel(used, cap);
    var rightTxt;
    if (cap > 0) {
      rightTxt = fmt(used) + ' / ' + fmt(cap) + (pctOnly ? '' : (unit ? ' ' + unit : ''));
    } else {
      // No cap set - just show the running value (muted fill).
      rightTxt = fmt(used) + (pctOnly ? '' : (unit ? ' ' + unit : ''));
    }
    var fillHtml;
    if (coolPart && coolPart > 0 && cap > 0) {
      var equipUsed = Math.max(0, used - coolPart);
      var equipPct = (equipUsed / cap) * 100;
      var coolPct  = (coolPart  / cap) * 100;
      // When the total busts the cap, rescale the two segments to fill
      // the bar (100%) while preserving their ratio, so the cooling
      // portion stays visible even when equipment alone is over.
      var sum = equipPct + coolPct;
      if (sum > 100) { equipPct = equipPct / sum * 100; coolPct = coolPct / sum * 100; }
      fillHtml = '<div class="hr-headroom-fill-equip" style="width:' + equipPct.toFixed(1) + '%"></div>' +
                 '<div class="hr-headroom-fill-cool" style="width:' + coolPct.toFixed(1) + '%"></div>';
    } else {
      fillHtml = '<div class="hr-headroom-fill" style="width:' + pct.toFixed(1) + '%"></div>';
    }
    return '<div class="hr-headroom-row hr-headroom-' + level + '">' +
             '<span class="hr-headroom-label">' + label + '</span>' +
             '<div class="hr-headroom-track">' + fillHtml + '</div>' +
             '<span class="hr-headroom-value">' + rightTxt + '</span>' +
           '</div>';
  }

  function renderArmed() {
    // Only the Racks layer's "+ Rack" prompt stays in the top toolbar;
    // every non-Rack layer's instructions move to the details pane.
    var armedModel = (ui.armed === 'add-rack') ? armedPlaceModel() : null;
    var msg = armedModel ? 'Click tiles to place the ' + armedModel.name + '. Esc when done.'
            : (ui.armed === 'add-rack') ? 'Click a tile to place a rack.'
            : (ui.armed === 'block-tiles') ? 'Click or drag across tiles to block or unblock them. Shift+drag fills a rectangle. Esc when done.'
            : (ui.armed === 'draw-walls') ? 'Drag along the grid lines to draw a wall, or along an outer wall to change part of it. Click a wall to take it down. Esc when done.'
            : (ui.armed === 'add-doors') ? 'Click a wall to add a door, or a door to remove it. Esc when done.'
            : '';
    els.roomArmed.textContent = msg;
    els.roomView.classList.toggle('hr-room-armed', ui.armed === 'add-rack' || isFloorTool(ui.armed) ||
                                                   ui.connTool === 'uplink');
    els.roomView.classList.toggle('hr-room-pannable', floorPannable());   // UI35
    // Header Layer pill (UI39, UI40): its name half reads "Layer: <name>"
    // for the layer showing (a click steps to the next one) and its arrow
    // opens the pull-down. The default (and the transient + Rack arm) is
    // the Racks layer.
    var coolOn = ui.armed === 'add-diffuser' || ui.armed === 'add-floor';
    var connOn = ui.armed === 'connections';
    var airOnNow = ui.armed === 'airflow';   // E24
    var coolBadge = document.getElementById('hr-cool-badge');
    if (coolBadge) {
      coolBadge.classList.toggle('on', coolOn || connOn || airOnNow);
      // Each layer gets its own badge color (see styles.css [data-layer]).
      var layerName = currentLayer();   // rack | connections | overhead | floor | airflow
      coolBadge.setAttribute('data-layer', layerName);
      var curBtn = document.getElementById('hr-layer-cur');
      if (curBtn) curBtn.textContent = 'Layer: ' + layerByKey(layerName).name;
    }
    if (els.app) {
      els.app.classList.toggle('hr-cool-mode',          coolOn);
      els.app.classList.toggle('hr-cool-mode-floor',    ui.armed === 'add-floor');
      els.app.classList.toggle('hr-cool-mode-overhead', ui.armed === 'add-diffuser');
      els.app.classList.toggle('hr-conn-mode',          connOn);
      els.app.classList.toggle('hr-air-mode',           airOnNow);
    }
    // + Rack and Rotate are Racks-layer-only; the "+ Uplink" tool only
    // appears inside the Connections layer.
    var racksLayer = !(coolOn || connOn || airOnNow);
    var addRackBtn = document.querySelector('[data-act="add-rack"]');
    var rotateBtn  = document.querySelector('[data-act="rotate-rack"]');
    if (addRackBtn) addRackBtn.style.display = racksLayer ? '' : 'none';
    if (rotateBtn)  rotateBtn.style.display  = racksLayer ? '' : 'none';
    var upBtn = document.querySelector('[data-act="add-uplink-tool"]');
    if (upBtn) {
      upBtn.style.display = connOn ? '' : 'none';
      upBtn.classList.toggle('hr-on', connOn && ui.connTool === 'uplink');
    }
    if (!connOn) ui.connTool = null;
    // F26: the floor pane's Block Tiles button and note follow the tool, so
    // + Rack, a layer switch or Esc that puts it down re-render that pane.
    [['block-tool', 'block-tiles'], ['wall-tool', 'draw-walls'], ['door-tool', 'add-doors']].forEach(function (pr) {
      var tb = els.rackElev && els.rackElev.querySelector('[data-floor-act="' + pr[0] + '"]');
      if (tb && tb.classList.contains('hr-on') !== (ui.armed === pr[1])) renderRack();
    });
    renderConnections();
    syncAir();            // E24: start or stop the streaks (before the pane reads its numbers)
    renderRack();         // the rack-elevation (lower-right) pane shows the layer's instructions
    renderHeadroomBars(); // UI12: show/hide the Network bar with the layer
  }

  // For a non-Rack layer, the (inert) rack-elevation pane shows the
  // layer's name + how-to instead of the rack strip. null on Racks.
  function activeLayerInfo() {
    if (ui.armed === 'airflow') return { title: 'Airflow layer', body: airflowHelp() };   // E24
    if (ui.armed === 'add-diffuser') {
      return { title: 'Overhead layer',
        body: 'Click a tile to place an overhead supply diffuser or return grille, or pick a raceway (ladder rack, wire basket tray or fiber raceway) and drag across the room to run it. Click a placed unit or raceway to edit it in the right pane; right-click to delete.' };
    }
    if (ui.armed === 'add-floor') {
      return { title: 'Raised Floor layer',
        body: 'Click a tile to place a raised-floor supply diffuser or return grille. Click a placed unit to edit it in the right pane; right-click to delete.' };
    }
    if (ui.armed === 'connections') {
      return { title: 'Connections layer',
        body: (ui.connTool === 'uplink')
          ? 'Click a tile to place an ISP connection or a remote site.'
          : 'Each rack has a purple OUT port and an orange IN port. Left-drag a rack&#39;s OUT onto another rack or the ISP to link them; right-click and hold a port to move it. Traffic adds up along the chain: a link into a rack carries the traffic bound for other racks and the internet, a link into the ISP the internet traffic only. Every link is capped by its source rack&#39;s switch bandwidth, the ISP by its Network Gbps; select the ISP to set the average load and the traffic split. A remote site (another room or building, from the palette) has an OUT port only: drag it onto a rack; its link runs at its Link Gbps. Click a link or a port for details. Use + ISP to add the ISP.' };
    }
    return null;
  }

  // The layers, in the header pull-down's order (UI39): Racks,
  // Connections, Overhead (ceiling), Raised Floor (under-floor plenum)
  // and Airflow (E24). `armed` is the ui.armed value each one sets.
  var LAYERS = [
    { key: 'rack',        armed: null,           name: 'Racks',        desc: 'Racks and the equipment in them' },
    { key: 'connections', armed: 'connections',  name: 'Connections',  desc: 'Links between racks, the ISP and remote sites' },
    { key: 'overhead',    armed: 'add-diffuser', name: 'Overhead',     desc: 'Ceiling diffusers, return grilles and raceways' },
    { key: 'floor',       armed: 'add-floor',    name: 'Raised Floor', desc: 'Floor diffusers and return grilles' },
    { key: 'airflow',     armed: 'airflow',      name: 'Airflow',      desc: 'Where the air goes, and how warm it is' }
  ];
  function layerByKey(key) {
    for (var i = 0; i < LAYERS.length; i++) if (LAYERS[i].key === key) return LAYERS[i];
    return null;
  }
  // The pull-down's rows, the current layer marked.
  function layerList() {
    var cur = currentLayer(), out = [];
    for (var i = 0; i < LAYERS.length; i++) {
      out.push({ key: LAYERS[i].key, name: LAYERS[i].name, desc: LAYERS[i].desc, current: LAYERS[i].key === cur });
    }
    return out;
  }
  // The next layer in that order, back to Racks after Airflow.
  function cycleCoolMode() {
    var cur = currentLayer();
    for (var i = 0; i < LAYERS.length; i++) {
      if (LAYERS[i].key === cur) { setLayer(LAYERS[(i + 1) % LAYERS.length].key); return; }
    }
  }
  // Show a layer (`key` as currentLayer() names them). Choosing the one
  // showing changes nothing. Leaving connections clears the uplink sub-tool.
  function setLayer(key) {
    var L = layerByKey(key);
    if (!L) return false;
    if (key === currentLayer()) return true;
    ui.armed = L.armed;
    ui.connTool = null;
    ui.placeEntry = null;                 // the armed variant belongs to the old layer
    ui.selection = { kind: 'none' };      // a selection belongs to one layer; reset on switch
    renderArmed();                        // badge + rack pane + connections
    renderRacks();                        // clear any overhead selection ring
    renderDetails();                      // reset the bottom pane
    renderPalette();                      // re-filter equipment to the new layer
    return true;
  }

  function pointToCell(clientX, clientY) {
    var rect = els.room.getBoundingClientRect();
    var px = ui.cellPx || 3;
    var x = Math.floor((clientX - rect.left) / px);
    var y = Math.floor((clientY - rect.top) / px);
    if (x < 0 || y < 0 || x >= state.widthTiles || y >= state.heightTiles) return null;
    return { x: x, y: y };
  }

  // CFG3: the floor's sizes in inches (room.GEOM).
  function gm() { return deps.room.GEOM; }
  // The top-left tile of a `size` square (a cooling unit or ISP box, 24 in
  // by default) centered under the pointer and kept inside the room.
  function pointToBlock(clientX, clientY, size) {
    if (!pointToCell(clientX, clientY)) return null;
    var t = pointToTileUnits(clientX, clientY), n = size || gm().COOL_IN;
    return blockCellAt(Math.round(t.fx - n / 2), Math.round(t.fy - n / 2), n);
  }
  // A `size` square's top-left tile kept inside the room.
  function blockCellAt(x, y, size) {
    return { x: Math.max(0, Math.min(state.widthTiles - size, x)),
             y: Math.max(0, Math.min(state.heightTiles - size, y)) };
  }
  // CFG3: the front-row tile (gridCell) that centers the body of a rack or
  // in-row cooler of size `s` ({ w, d } in inches) facing `o` on the point
  // (fx, fy), in inches.
  function standerCellAt(fx, fy, o, s) {
    var hw = s.w / 2, hd = s.d / 2;
    switch (o) {
      case 'S': return { x: Math.round(fx - hw), y: Math.round(fy - hd) };
      case 'E': return { x: Math.round(fx - hd), y: Math.round(fy - hw) };
      case 'W': return { x: Math.round(fx + hd) - 1, y: Math.round(fy - hw) };
      default:  return { x: Math.round(fx - hw), y: Math.round(fy + hd) - 1 };
    }
  }
  function pointToStander(clientX, clientY, o, s) {
    if (!pointToCell(clientX, clientY)) return null;
    var t = pointToTileUnits(clientX, clientY);
    return standerCellAt(t.fx, t.fy, o || 'N', s);
  }
  // A drag's offset in whole inches since it began.
  function dragDelta(d, ev) {
    var px = ui.cellPx || 3;
    return { dx: Math.round((ev.clientX - d.startX) / px), dy: Math.round((ev.clientY - d.startY) / px) };
  }

  function oppositeOf(o) {
    switch (o) {
      case 'N': return 'S';
      case 'S': return 'N';
      case 'E': return 'W';
      case 'W': return 'E';
    }
    return 'S';
  }

  // ── rack elevation ────────────────────────────────────────────────────

  function selectedRack() {
    if (ui.selection.kind === 'none') return null;
    var id = ui.selection.rackId;
    return deps.room.findRack(state, id);
  }

  function renderRack() {
    // Selected cool source / uplink / floor → editable form in this (right) pane.
    if (ui.selection.kind === 'coolSource') { renderCoolEditPane(); return; }
    if (ui.selection.kind === 'uplink')     { renderUplinkEditPane(); return; }
    if (ui.selection.kind === 'raceway')    { renderRacewayEditPane(); return; }   // N10
    if (ui.selection.kind === 'floor')      { renderRoomEditPane(); return; }
    if (ui.selection.kind === 'racks')      { renderMultiRackPane(); return; }
    // Selected link / connection port (Connections layer). A selected rack
    // in conn mode shows its connections in the LEFT details pane; the
    // right pane falls through to the layer instructions below.
    if (ui.selection.kind === 'link') { renderLinkPane(); return; }
    if (ui.selection.kind === 'port') { renderPortPane(); return; }
    // Non-Rack layer with nothing selected: show the active layer's
    // instructions (styled panel) instead of a rack strip.
    var layer = activeLayerInfo();
    if (layer) {
      els.rackLabel.textContent = '';
      els.rackReadout.textContent = '';
      els.rackReadout.className = 'hr-readout';
      els.rackElev.innerHTML =
        '<div class="hr-layer-panel">' +
          '<h4 class="hr-h2">' + esc(layer.title) + '</h4>' +
          '<p class="hr-layer-help">' + layer.body + '</p>' +
        '</div>';
      return;
    }
    var r = selectedRack();
    if (!r) {
      // Racks layer, nothing selected → the Data Center Floor editor is the
      // default here (always visible, no click needed); a hint inside it covers
      // adding/selecting racks.
      renderRoomEditPane();
      return;
    }
    els.rackLabel.style.borderLeft = '';
    els.rackLabel.style.paddingLeft = '';
    var label = deps.room.labelFor(state, r);
    els.rackLabel.textContent = label + '  (' + r.gridCell[0] + ',' + r.gridCell[1] + ', ' + r.orientation + ')';
    els.rackLabel.style.borderLeft = r.color ? ('6px solid ' + r.color) : '';
    els.rackLabel.style.paddingLeft = r.color ? '8px' : '';
    var s = deps.engine.summarizeRack(r, state);
    els.rackReadout.textContent =
      s.uUsed + '/' + s.uMax + 'U  ·  ' +
      Math.round(s.watts) + '/' + s.maxWatts + ' W  ·  ' +
      Math.round(s.btu) + ' BTU  ·  $' + Math.round(s.cost).toLocaleString();
    els.rackReadout.className = 'hr-readout' + ((s.overU || s.overWatts || rackSwitchOver(r)) ? ' hr-readout-bad' : '');

    var n = r.rackUnits || 48;
    // At zoom=1 the strip fits the pane width so it never scrolls side
    // to side. Reserve ~22 px for a vertical scrollbar (the taller U
    // rows usually overflow vertically) plus margin, and cap the
    // natural width at 520 px so a wide pane doesn't blow the rack up.
    // Zoom scales BOTH row height AND strip width from there.
    var paneH = Math.max(120, els.rackElev.clientHeight - 16);
    var paneW = Math.max(120, els.rackElev.clientWidth  - 22);
    var fitRowH = Math.max(MIN_ROW_PX, Math.floor(paneH / n));
    var z = ui.rackZoom;
    var railW = Math.max(16, Math.min(60, Math.round(22 * z)));   // R6: a side rail's width
    var baseW   = Math.min(520, paneW - 2 * (railW + 4));          // natural strip width
    var rowH   = Math.round(fitRowH * z);
    var stripW = Math.round(baseW   * z);
    if (rowH < MIN_ROW_PX) rowH = MIN_ROW_PX;
    if (rowH > MAX_ROW_PX) rowH = MAX_ROW_PX;
    if (stripW < 120) stripW = 120;
    var html = '<div class="hr-rack-strip" style="--n:' + n + ';width:' + stripW + 'px">';
    // Render U from top: highest U at top (front view: U48 at top).
    // For 'back' view we mirror left-right but keep U order same.
    var reverse = (ui.rackView === 'back');
    html += '<div class="hr-rack-strip-inner' + (reverse ? ' hr-rack-back' : '') +
            '" style="grid-template-rows: repeat(' + n + ', ' + rowH + 'px)">';
    // Build rows in display order (top to bottom = high U to low U)
    for (var disp = 0; disp < n; disp++) {
      var u = n - 1 - disp;  // U index, 0-based (so user-facing U is u+1)
      var sl = r.slots[u];
      if (sl && sl.cid) {
        var e = deps.data.getEntry(sl.cid, state.customCatalog);
        if (e) {
          var span = e.u || 1;
          var color = categoryColor(e.category);
          var lockedCls = sl.locked ? ' hr-dev-locked' : '';
          var selCls = (ui.selection.kind === 'device' && ui.selection.rackId === r.id && ui.selection.uStart === u) ? ' hr-dev-sel' : '';
          var lockedBadge = sl.locked ? '<span class="hr-dev-lock" title="Locked">🔒</span>' : '';
          html += '<div class="hr-dev' + lockedCls + selCls + '" data-rack-id="' + r.id +
                  '" data-u-start="' + u + '" data-u-span="' + span + '"' +
                  ' style="--span:' + span + ';background:' + color + ';' +
                  'grid-row: span ' + span + '"' +
                  ' title="' + esc(describeEntry(e)) + (sl.locked ? ' (locked)' : '') + '">' +
                  (reverse ? renderDeviceRearFace(e) : renderDeviceFace(e)) +
                  lockedBadge +
                  '<span class="hr-dev-u">U' + (u + 1) + (span > 1 ? '-U' + (u + span) : '') + '</span>' +
                  '<span class="hr-dev-name">' + esc(e.name) + '</span>' +
                  '<span class="hr-dev-watts">' + e.watts + 'W</span>' +
                  '</div>';
          continue;
        }
      }
      // empty slot (only if not covered by a previous device's span)
      if (!isCovered(r, u)) {
        html += '<div class="hr-slot" data-rack-id="' + r.id +
                '" data-u="' + u + '"><span class="hr-slot-u">U' + (u + 1) + '</span></div>';
      }
    }
    html += '</div>';
    html += rackCableOverlay(r, n, rowH, stripW, reverse);   // UI14
    html += '</div>';
    // R6: the two side rails flank the strip, left and right as seen from
    // the front; the Back view is mirrored, so they swap sides there.
    var railH = n * rowH + 2;                                // the strip's rows and border
    var ends = reverse ? [deps.room.RAIL_R, deps.room.RAIL_L] : [deps.room.RAIL_L, deps.room.RAIL_R];
    els.rackElev.innerHTML = '<div class="hr-rack-row">' + railHtml(r, ends[0], railW, railH) + html +
                             railHtml(r, ends[1], railW, railH) + '</div>';
  }

  // R6: one side rail beside the rack strip, with its 0U device (a .hr-dev,
  // so it selects, drags and right-clicks like one) or an empty drop target
  // (a .hr-slot whose data-u is the rail's RAIL_L / RAIL_R).
  function railName(u) { return u === deps.room.RAIL_L ? 'Left rail' : 'Right rail'; }

  // E23: what the bypass figures mean, for the floor pair and the readout.
  function bypassTip(b) {
    var thru = Math.max(0, b.supplyCfm - b.bypassCfm);
    return 'Bypass air: the placed cooling sends ' + Math.round(b.supplyCfm).toLocaleString() + ' CFM, ' +
      Math.round(thru).toLocaleString() + ' CFM goes through the racks it feeds, and ' +
      Math.round(b.bypassCfm).toLocaleString() + ' CFM goes past them back to the cooling without carrying their heat' +
      (b.fanW >= 1 ? ', on about ' + Math.round(b.fanW).toLocaleString() + ' W of fan power' : '') +
      '. Racks draw about 1 CFM for each 21.6 BTU/hr they make; more supply than that in front of them is bypass.';
  }

  // R7: the line under a rack's Max W: what its PDUs carry, and which cap
  // is in force.
  function pduCapNote(s, capPdu) {
    var p = s.pdu || { watts: 0, count: 0, list: [], unrated: 0 };
    var t;
    if (!p.count) {
      t = p.unrated ? 'Its PDU names and plugs give no amp or volt rating' : 'No PDU in this rack yet';
      t += capPdu ? ', so the typed Max W applies.' : '.';
    } else {
      var w = p.watts.toLocaleString() + ' W';
      if (p.count === 1) {
        var one = p.list[0];
        t = 'Its PDU carries ' + w + ': 80% of ' + one.amps + ' A at ' + one.volts + ' V' + (one.phase3 ? ' three-phase' : '') + '.';
      } else {
        t = 'Its ' + p.count + ' PDUs carry ' + w + ' together: 80% of each one\'s amps times volts.';
      }
      if (p.unrated) t += ' ' + p.unrated + ' more ' + (p.unrated === 1 ? 'has' : 'have') + ' no rating in name or plug.';
      if (!capPdu) t += ' Choose PDU rating to cap the rack there.';
    }
    return t;
  }
  function railHtml(r, u, w, h) {
    var dim = 'width:' + w + 'px;height:' + h + 'px';
    var sl = deps.room.slotAt(r, u);
    var e = (sl && sl.cid) ? deps.data.getEntry(sl.cid, state.customCatalog) : null;
    if (e) {
      var sel = (ui.selection.kind === 'device' && ui.selection.rackId === r.id && ui.selection.uStart === u) ? ' hr-dev-sel' : '';
      return '<div class="hr-dev hr-rail hr-rail-dev' + (sl.locked ? ' hr-dev-locked' : '') + sel + '" data-rack-id="' + r.id +
             '" data-u-start="' + u + '" data-u-span="0" style="' + dim + ';background:' + categoryColor(e.category) + '"' +
             ' title="' + esc(describeEntry(e) + ' (' + railName(u) + ')' + (sl.locked ? ' (locked)' : '')) + '">' +
             (sl.locked ? '<span class="hr-dev-lock" title="Locked">🔒</span>' : '') +
             '<span class="hr-rail-name">' + esc(e.model || e.name) + '</span></div>';
    }
    return '<div class="hr-slot hr-rail hr-rail-slot" data-rack-id="' + r.id + '" data-u="' + u + '" style="' + dim + '"' +
           ' title="' + railName(u) + ': drop a 0U PDU or vertical cable manager here"><span class="hr-rail-name">0U</span></div>';
  }
  // R6: why a device can't go on a side rail.
  function railRefusal(reason) {
    if (reason === 'rail-taken') return 'That rail already holds a device.';
    if (reason === 'not-0u') return 'Only a 0U PDU or vertical cable manager fits on a side rail.';
    return null;
  }

  // ── UI14: rack-elevation cabling (back-of-rack / power side only) ─────
  // Cables show ONLY in the Back view, and every cable runs from a device to
  // the rack PDU - start AND end on a real piece of equipment (user rule). No
  // PDU in the rack, or no equipment at all -> no cables. Each device feeds one
  // cable per PSU, fanned to stable-random PDU-outlet x positions through a
  // left-edge raceway, so it reads as managed power cabling. Drawn as an SVG
  // overlay OUTSIDE the .hr-rack-back mirror so it isn't flipped.
  // (Front/network cabling is intentionally not drawn, per user direction.)
  function rackCableOverlay(r, n, rowH, stripW, back) {
    if (!back) return '';                       // cables are a back-of-rack feature only
    var devs = [], pdu = null;
    for (var u = 0; u < r.slots.length && u < n; u++) {
      var sl = r.slots[u];
      if (sl && sl.cid) {
        var e = deps.data.getEntry(sl.cid, state.customCatalog);
        if (e) { var d = { u: u, span: e.u || 1, cat: e.category, e: e, cid: sl.cid }; devs.push(d); if (e.category === 'pdu' && !pdu) pdu = d; }
      }
    }
    // R6: with no PDU in a U slot, a PDU on a side rail is the hub. The Back
    // view is mirrored, so the left rail stands at the right edge there.
    var railPdu = null;
    if (!pdu) {
      [deps.room.RAIL_L, deps.room.RAIL_R].forEach(function (ru) {
        var rs = deps.room.slotAt(r, ru), re = (rs && rs.cid) ? deps.data.getEntry(rs.cid, state.customCatalog) : null;
        if (re && re.category === 'pdu' && railPdu == null) railPdu = ru;
      });
    }
    if (!devs.length || (!pdu && railPdu == null)) return '';   // need equipment AND a PDU to cable to
    var H = n * rowH;
    if (railPdu != null) return railCableOverlay(devs, railPdu, n, rowH, stripW);
    function cy(d) { return (n - d.u - d.span / 2) * rowH; }   // device vertical center (px)
    // Stable pseudo-random in [0,1) from a seed - cables look hand-routed to
    // individual outlets but DON'T jump on re-render (zoom/select re-runs this).
    function rnd(seed) {
      var h = 2166136261;
      for (var i = 0; i < seed.length; i++) { h ^= seed.charCodeAt(i); h = Math.imul(h, 16777619); }
      return ((h >>> 0) % 100000) / 100000;
    }
    function cable(ox, oy, lx, ly, raceX, op) {
      return '<path d="M ' + ox.toFixed(1) + ' ' + oy.toFixed(1) + ' C ' + raceX.toFixed(1) + ' ' + oy.toFixed(1) +
             ' ' + raceX.toFixed(1) + ' ' + ly.toFixed(1) + ' ' + lx.toFixed(1) + ' ' + ly.toFixed(1) +
             '" fill="none" stroke="#d39a3a" stroke-width="0.8" opacity="' + op.toFixed(2) + '" stroke-linecap="round"/>';
    }
    // UI18: cable-management hardware tidies the run. With a manager in the
    // rack the cables bundle into ONE raceway lane and land in a neat column at
    // the PDU (instead of fanning to random outlets), and a duct connector at
    // each manager row shows the cables gathered into it.
    var mgrYs = devs.filter(function (d) { return d.cat === 'cablemgmt'; }).map(cy);
    var tidy = mgrYs.length > 0, bundleX = stripW * 0.12;
    var paths = '', lane = 0, tgtY = cy(pdu);
    devs.forEach(function (d) {
      if (d === pdu || d.cat === 'cablemgmt') return;   // PDU is the hub; managers carry no power
      var spec = deps.data.rearSpec(d.e);
      var cnt = spec.kind === 'psu' ? Math.min(spec.psus || 2, 4) : 1;   // one feed per PSU (UPS = 1)
      var y = cy(d);
      for (var c = 0; c < cnt; c++) {
        if (tidy) {
          var oxT = stripW * (0.06 + rnd(d.cid + 'pa' + c) * 0.10);   // PSU side, tight
          var rxT = bundleX + ((lane % 3) - 1) * 1.0;                 // one bundled raceway lane
          var lxT = bundleX + (lane % 4) * 1.4;                       // tidy column at the PDU
          paths += cable(oxT, y, lxT, tgtY, rxT, 0.8);
        } else {
          var ox = stripW * (0.06 + rnd(d.cid + 'pa' + c) * 0.40);    // PSU side (left)
          var lx = stripW * (0.05 + rnd(d.cid + 'pb' + c) * 0.88);    // a PDU outlet
          paths += cable(ox, y, lx, tgtY, 4 + (lane % 8) * 1.5, 0.5 + rnd(d.cid + 'pc' + c) * 0.32);
        }
        lane++;
      }
    });
    if (tidy && paths) {                          // cables gather into each manager's duct
      mgrYs.forEach(function (my) {
        paths += '<path d="M ' + bundleX.toFixed(1) + ' ' + my.toFixed(1) + ' L ' + (stripW * 0.5).toFixed(1) + ' ' + my.toFixed(1) +
                 '" fill="none" stroke="#d39a3a" stroke-width="1.6" opacity="0.55" stroke-linecap="round"/>';
      });
    }
    if (!paths) return '';
    return '<svg class="hr-rack-cables" viewBox="0 0 ' + stripW + ' ' + H + '" width="' + stripW +
           '" height="' + H + '" preserveAspectRatio="none" aria-hidden="true">' + paths + '</svg>';
  }

  // R6: Back-view power cables when the PDU stands on a side rail: each
  // PSU's cable runs across to the rail at its device's height.
  function railCableOverlay(devs, railU, n, rowH, stripW) {
    var H = n * rowH, rx = (railU === deps.room.RAIL_L) ? stripW : 0, paths = '';
    function rnd(seed) {
      var h = 2166136261;
      for (var i = 0; i < seed.length; i++) { h ^= seed.charCodeAt(i); h = Math.imul(h, 16777619); }
      return ((h >>> 0) % 100000) / 100000;
    }
    devs.forEach(function (d) {
      if (d.cat === 'cablemgmt' || d.cat === 'pdu') return;   // managers carry no power
      var spec = deps.data.rearSpec(d.e);
      var cnt = spec.kind === 'psu' ? Math.min(spec.psus || 2, 4) : 1;
      var yc = (n - d.u - d.span / 2) * rowH;
      for (var c = 0; c < cnt; c++) {
        var y = yc + (c - (cnt - 1) / 2) * Math.min(4, rowH * 0.25);
        var ox = stripW * (0.15 + rnd(d.cid + 'pa' + c) * 0.7), mid = (ox + rx) / 2;
        paths += '<path d="M ' + ox.toFixed(1) + ' ' + y.toFixed(1) + ' C ' + mid.toFixed(1) + ' ' + (y + 3).toFixed(1) +
                 ' ' + mid.toFixed(1) + ' ' + (y + 3).toFixed(1) + ' ' + rx.toFixed(1) + ' ' + y.toFixed(1) +
                 '" fill="none" stroke="#d39a3a" stroke-width="0.8" opacity="0.75" stroke-linecap="round"/>';
      }
    });
    if (!paths) return '';
    return '<svg class="hr-rack-cables" viewBox="0 0 ' + stripW + ' ' + H + '" width="' + stripW +
           '" height="' + H + '" preserveAspectRatio="none" aria-hidden="true">' + paths + '</svg>';
  }

  // Right-pane editable form for a selected cool source. Edits apply
  // live (change event); Delete removes the source + clears selection.
  function renderCoolEditPane() {
    var c = deps.room.findCoolSource(state, ui.selection.csId);
    if (!c) { ui.selection = { kind: 'none' }; renderRack(); return; }
    var isRet = (c.role === 'return'), isIn = (c.kind === 'inrow');
    els.rackLabel.style.borderLeft = '';
    els.rackLabel.style.paddingLeft = '';
    els.rackLabel.textContent = isIn ? ('In-Row Cooler ' + inrowLabel(c))
      : isRet
      ? (c.kind === 'floor' ? 'Floor Return' : 'Return Grille')
      : (c.kind === 'floor' ? 'Floor Diffuser' : 'Overhead Diffuser');
    els.rackReadout.textContent = '';
    els.rackReadout.className = 'hr-readout';
    // E16: returns drain the hot aisle (proxy-ΔT removal); supplies chill the
    // cold aisle (CFM × ΔT). Show the matching capacity + placement hint.
    var capNote = isIn
      ? ('Cooling: ' + Math.round(deps.engine.coolSourceBtu(c)).toLocaleString() +
         ' BTU/hr. It blows cold air out its front into the cold aisle and pulls hot air back in ' +
         'from the hot aisle behind, so it cools the racks beside it. Face it the same way as its row ' +
         '(R turns it).')
      : isRet
      ? ('Drains up to ' + Math.round(deps.engine.returnDrainBtu(c)).toLocaleString() +
         ' BTU/hr; place on the HOT (exhaust) aisle.')
      : ('Cooling: ' + Math.round(deps.engine.coolSourceBtu(c)).toLocaleString() +
         ' BTU/hr; place on the COLD (intake) aisle' +
         (c.kind === 'floor'
           ? ', or directly under a rack (open-bottom cabinets feed cold air straight up).'
           : '.'));
    els.rackElev.innerHTML =
      '<div class="hr-edit-pane">' +
        (isIn
          ? '<div class="hr-field"><b>Hot side</b><span>' + esc(c.orientation) + '</span>' +
            '<button type="button" data-edit-cs-rot="1">Rotate</button></div>'
          : '<label class="hr-field"><b>Kind</b><select data-edit-cs="kind">' +
          '<option value="overhead"' + (c.kind === 'overhead' ? ' selected' : '') + '>' + (isRet ? 'Overhead return' : 'Overhead diffuser') + '</option>' +
          '<option value="floor"' + (c.kind === 'floor' ? ' selected' : '') + '>' + (isRet ? 'Floor return' : 'Floor diffuser') + '</option>' +
        '</select></label>') +
        '<label class="hr-field"><b>CFM</b><input type="number" min="0" step="50" data-edit-cs="cfm" value="' + c.cfm + '"></label>' +
        '<label class="hr-field"><b>' + (isRet ? 'Return °F' : 'Supply °F') + '</b><input type="number" min="32" max="100" data-edit-cs="supplyTempF" value="' + c.supplyTempF + '"></label>' +
        '<label class="hr-field"><b>Cost $</b><input type="number" min="0" step="100" data-edit-cs="cost" value="' + (c.cost || 0) + '"></label>' +
        '<label class="hr-field"><b>Watts</b><input type="number" min="0" step="10" data-edit-cs="watts" value="' + (c.watts || 0) + '"></label>' +
        '<p class="hr-note-dim">' + capNote + '</p>' +
        '<div class="hr-edit-actions"><button type="button" class="hr-ctx-danger" data-edit-cs-del="1">Delete</button></div>' +
      '</div>';
    els.rackElev.querySelectorAll('[data-edit-cs]').forEach(function (inp) {
      inp.addEventListener('change', function () {
        var patch = {};
        var k = inp.dataset.editCs;
        if (k === 'kind') patch.kind = inp.value;
        else patch[k] = +inp.value || 0;
        deps.room.editCoolSource(state, ui.selection.csId, patch);
        renderCoolSources(); renderDetails(); renderRack(); mutated();
      });
    });
    var crot = els.rackElev.querySelector('[data-edit-cs-rot]');
    if (crot) crot.addEventListener('click', function () { rotateSelectedCooler(ui.selection.csId); });
    var cdel = els.rackElev.querySelector('[data-edit-cs-del]');
    if (cdel) cdel.addEventListener('click', function () {
      deps.room.removeCoolSource(state, ui.selection.csId);
      select({ kind: 'none' });
      renderCoolSources(); mutated();
    });
  }

  // Right-pane editable form for the Data Center Floor (selected via the floor
  // header pencil). Replaces the old Edit-Room modal: same room fields, edited
  // live in place. Scenario-locked power/cooling caps stay read-only.
  function renderRoomEditPane() {
    var st = state;
    var locked = (st.scenario && st.scenario.locked) || {};
    // A scenario can lock cooling/power as its core constraint; the field then
    // renders disabled. Carry a title that says WHY and how to work within it,
    // so a greyed field doesn't read as a bug (user question 2026-06-03).
    function dis(key) {
      if (locked[key] == null) return '';
      var tip;
      if (key === 'coolingBtu') {
        tip = 'Locked by this scenario at ' + Number(locked[key]).toLocaleString() +
              ' BTU/hr. Raise effective cooling by placing supply diffusers ' +
              'on the Overhead or Raised Floor layer. Each adds its BTU/hr on top of this base, ' +
              'as long as return vents can take its air back.';
      } else if (key === 'powerWatts') {
        tip = 'Locked by this scenario at ' + (Number(locked[key]) / 1000) + ' kW.';
      } else {
        tip = 'Locked by this scenario.';
      }
      return ' disabled title="' + esc(tip) + '"';
    }
    // F22: visibly mark a scenario-locked field - grey the row + a "Scenario
    // Locked" tag to the right of the value, so it reads as deliberately fixed.
    function lockCls(key) { return (locked[key] != null) ? ' hr-field-locked' : ''; }
    function lockTag(key) {
      return (locked[key] != null) ? '<span class="hr-field-lock-tag">Scenario Locked</span>' : '';
    }
    var gen = st.generator || {};
    var du = st.dcUps || {};   // E17: room-level UPS
    // CFG3: the room's size in feet and inches; the floor is 1 inch tiles.
    function ftInField(label, key, inches) {
      return '<label class="hr-field hr-field-ftin"><b>' + label + '</b><span class="hr-ftin">' +
        '<input type="number" min="2" max="160" step="1" data-edit-floor="' + key + 'Ft" value="' + Math.floor(inches / 12) +
          '" aria-label="' + label + ' in feet"> ft ' +
        '<input type="number" min="0" max="11" step="1" data-edit-floor="' + key + 'In" value="' + (inches % 12) +
          '" aria-label="' + label + ', inches past the foot"> in</span></label>';
    }
    // F26: blocked (non-floor) tiles, for L-shaped and merged rooms. CFG3:
    // counted in square inches, shown in square feet.
    var nBlocked = deps.room.blockedCount(st);
    var blockOn = ui.armed === 'block-tiles';
    var blockNote = blockOn
      ? 'Click or drag across the floor to block or unblock it a square foot at a time; Shift+drag does a rectangle, to the inch. Press Esc or Block Tiles again when done.'
      : nBlocked
        ? (Math.round(nBlocked / 144 * 10) / 10).toLocaleString() + ' sq ft blocked. Floor area ' +
          Math.round(deps.engine.roomAreaSqFt(st)).toLocaleString() + ' sq ft.'
        : 'None. Block the tiles that are not floor to shape an L-shaped or merged room.';
    var blockedHtml =
      '<div class="hr-field hr-field-block hr-blocked-field"><b>Blocked Tiles</b>' +
        '<span class="hr-edit-actions hr-blocked-actions">' +
          '<button type="button" data-floor-act="block-tool" class="' + (blockOn ? 'hr-on' : '') +
            '" aria-pressed="' + blockOn + '" title="Mark tiles that are not part of the room">Block Tiles</button>' +
          '<button type="button" data-floor-act="clear-blocked"' + (nBlocked ? '' : ' disabled') +
            ' title="Make every tile floor again">Clear Blocked Tiles</button>' +
        '</span>' +
        '<span class="hr-field-note hr-note-dim">' + esc(blockNote) + '</span>' +
      '</div>';
    // W1/W2: interior walls, drawn along the grid lines, and their type.
    var WT = (NS.data && NS.data.WALL_TYPES) || {};
    var WTI = (NS.data && NS.data.WALL_TYPE_IDS) || ['drywall'];
    function typeOptions(cur) {
      return WTI.map(function (id) {
        var t = WT[id] || { name: id, costPerFt: 0 };
        return '<option value="' + id + '"' + (id === cur ? ' selected' : '') + '>' + esc(t.name) +
               ' ($' + t.costPerFt + '/ft)</option>';
      }).join('');
    }
    var nWalls = (st.walls || []).length, nRuns = deps.room.wallRuns(st).length;
    var wallOn = ui.armed === 'draw-walls', doorOn = ui.armed === 'add-doors';
    var wallFeet = deps.room.interiorWallFeet(st);
    var wallCostNow = deps.engine.wallCost ? deps.engine.wallCost(st) : 0;
    var curType = WT[ui.wallType] || WT.drywall || {};
    var wallNote = wallOn
      ? 'Drag in the room to draw a straight wall, to the inch; click a wall to take it down or change it to this type. Drag along an outer wall to make that part of it this type. Press Esc or Draw Walls again when done.'
      : nWalls
        ? nRuns + ' wall' + (nRuns === 1 ? '' : 's') + ', ' + (Math.round(wallFeet * 10) / 10).toLocaleString() + ' ft. Walls cost $' +
          wallCostNow.toLocaleString() + ' in all.'
        : 'None. Draw walls to split the room or give it a shape that is not a rectangle.';
    var wallsHtml =
      '<div class="hr-field hr-field-block hr-walls-field"><b>Interior Walls</b>' +
        '<span class="hr-edit-actions hr-blocked-actions">' +
          '<button type="button" data-floor-act="wall-tool" class="' + (wallOn ? 'hr-on' : '') +
            '" aria-pressed="' + wallOn + '" title="Draw walls along the grid lines">Draw Walls</button>' +
          '<select data-floor-walltype title="The type of wall Draw Walls and Add Doors build">' +
            typeOptions(ui.wallType || 'drywall') + '</select>' +
          '<button type="button" data-floor-act="clear-walls"' + (nWalls ? '' : ' disabled') +
            ' title="Take down every interior wall">Clear Interior Walls</button>' +
        '</span>' +
        '<span class="hr-field-note hr-note-dim">' + esc(curType.name || 'Drywall') + ': ' + esc(curType.blurb || '') + '</span>' +
        '<span class="hr-field-note hr-note-dim">' + esc(wallNote) + '</span>' +
      '</div>';
    // W2: the four outer walls' types.
    var sideNames = { n: 'North', s: 'South', e: 'East', w: 'West' };
    // W5: and the parts of them of another type, as "North: glass 2 ft to 9 ft 10 in".
    var perimParts = (st.perimSegs || []).map(function (sg) {
      return sideNames[sg.side] + ': ' + ((WT[sg.type] || {}).name || sg.type).toLowerCase() + ' ' +
             ftIn(sg.a) + ' to ' + ftIn(sg.a + sg.len);
    });
    var outerHtml =
      '<div class="hr-field hr-field-block hr-outer-walls-field"><b>Outer Walls</b>' +
        '<span class="hr-outer-walls">' +
          ['n', 's', 'e', 'w'].map(function (sd) {
            return '<label>' + sideNames[sd] + ' <select data-floor-perim="' + sd + '">' +
                   typeOptions(deps.room.perimeterType(st, sd)) + '</select></label>';
          }).join('') +
        '</span>' +
        (perimParts.length ? '<span class="hr-field-note">' + esc(perimParts.join('; ')) + '.</span>' : '') +
        '<span class="hr-field-note hr-note-dim">The room\'s own drywall is already built and free. Any other outer wall, or part of one, is priced along its length. Draw Walls along an outer wall to make part of it another type.</span>' +
      '</div>';
    // W3: doors on the outline and in interior walls.
    var pDoors = deps.room.perimeterDoors(st);
    var nInner = (st.walls || []).filter(function (w) { return w.door; }).length;
    var doorList = pDoors.map(function (d) { return sideNames[d.wall] + ' at ' + ftIn(d.pos); }).join(', ');
    var doorNote = doorOn
      ? 'Click the outline or an interior wall to add a door; click a door to remove it. Press Esc or Add Doors again when done.'
      : pDoors.length + ' outer door' + (pDoors.length === 1 ? '' : 's') + ' (' + doorList + ')' +
        (nInner ? ', ' + nInner + ' interior door' + (nInner === 1 ? '' : 's') : '') +
        '. Drag an outer door to move it; right-click a door to flip its hinge.';
    var doorsHtml =
      '<div class="hr-field hr-field-block hr-doors-field"><b>Doors</b>' +
        '<span class="hr-edit-actions hr-blocked-actions">' +
          '<button type="button" data-floor-act="door-tool" class="' + (doorOn ? 'hr-on' : '') +
            '" aria-pressed="' + doorOn + '" title="Add or remove doors in the outer and interior walls">Add Doors</button>' +
        '</span>' +
        '<span class="hr-field-note hr-note-dim">' + esc(doorNote) + '</span>' +
      '</div>';
    els.rackLabel.style.borderLeft = '';
    els.rackLabel.style.paddingLeft = '';
    els.rackLabel.textContent = 'Data Center Floor';
    els.rackReadout.textContent = '';
    els.rackReadout.className = 'hr-readout';
    els.rackElev.innerHTML =
      '<div class="hr-edit-pane">' +
        ftInField('Width', 'width', st.widthTiles) +
        ftInField('Height', 'height', st.heightTiles) +
        blockedHtml +
        wallsHtml +
        outerHtml +
        doorsHtml +
        '<label class="hr-field' + lockCls('coolingBtu') + '"><b>Cooling (BTU/hr)</b><input type="number" min="0" step="1000" data-edit-floor="coolingBtu" value="' + st.coolingBtu + '"' + dis('coolingBtu') + '>' + lockTag('coolingBtu') + '</label>' +
        '<label class="hr-field' + lockCls('powerWatts') + '"><b>Power (kW)</b><input type="number" min="0" step="0.5" data-edit-floor="powerWatts" value="' + (st.powerWatts / 1000) + '"' + dis('powerWatts') + '>' + lockTag('powerWatts') + '</label>' +
        '<label class="hr-field"><b>Desired temp (°F)</b><input type="number" min="55" max="90" data-edit-floor="desiredTempF" value="' + ((st.desiredTempF != null) ? st.desiredTempF : 65) + '"></label>' +
        '<label class="hr-field"><b>Generator (kW)</b><input type="number" min="0" step="5" data-edit-floor="genKw" value="' + (gen.capKw || 0) + '" title="Standby generator capacity; 0 = none."></label>' +
        '<label class="hr-field"><b>Generator transfer (s)</b><input type="number" min="0" max="600" step="1" data-edit-floor="genTs" value="' + ((gen.transferSec != null) ? gen.transferSec : 10) + '" title="Seconds to come online after a cut; the UPS must bridge this gap."></label>' +
        '<label class="hr-field"><b>DC UPS (kW)</b><input type="number" min="0" step="1" data-edit-floor="duKw" value="' + (du.capKw || 0) + '" title="E17: room-level UPS capacity. Backs any rack the per-rack UPSs don\'t. 0 = none."></label>' +
        '<label class="hr-field"><b>DC UPS runtime (min)</b><input type="number" min="0" step="1" data-edit-floor="duRt" value="' + ((du.runtimeMin != null) ? du.runtimeMin : 10) + '" title="Minutes the room UPS holds its rated load (battery energy = kW x minutes)."></label>' +
        '<p class="hr-note-dim">Baseline cooling cost: $' + Math.round(deps.engine.baseCoolCost(st)).toLocaleString() +
          (st.scenario ? '. Scenario-locked fields are read-only.' : '.') + '</p>' +
      '</div>';
    els.rackElev.querySelectorAll('[data-edit-floor]').forEach(function (inp) {
      inp.addEventListener('change', function () {
        var k = inp.dataset.editFloor, v = +inp.value || 0, patch = {};
        if (k === 'genKw' || k === 'genTs') {
          var g = state.generator || {};
          patch.generator = { capKw: (k === 'genKw') ? v : (g.capKw || 0),
                              transferSec: (k === 'genTs') ? v : (g.transferSec || 0) };
        } else if (k === 'duKw' || k === 'duRt') {
          // E17: room-level UPS. Seed price/draw from defaults the first time
          // it's turned on; capKw 0 clears it (editRoom handles that).
          var d = state.dcUps || {};
          var def = deps.room.DC_UPS_DEFAULTS || {};
          var capKw = (k === 'duKw') ? v : (d.capKw || 0);
          patch.dcUps = { capKw: capKw,
                          runtimeMin: (k === 'duRt') ? v : ((d.runtimeMin != null) ? d.runtimeMin : def.runtimeMin),
                          cost:  (d.cost  != null) ? d.cost  : def.cost,
                          watts: (d.watts != null) ? d.watts : def.watts };
        } else if ((k === 'coolingBtu' || k === 'powerWatts') && locked[k] != null) {
          return;                                  // scenario-locked: ignore
        } else if (k === 'powerWatts') {
          patch[k] = Math.max(0, Math.round(v * 1000));   // F12: field is kW, state is W
        } else if (/^(width|height)(Ft|In)$/.test(k)) {
          // CFG3: feet and inches, stored as inches.
          var dim = k.indexOf('width') === 0 ? 'width' : 'height';
          var ftEl = els.rackElev.querySelector('[data-edit-floor="' + dim + 'Ft"]');
          var inEl = els.rackElev.querySelector('[data-edit-floor="' + dim + 'In"]');
          patch[dim + 'Tiles'] = Math.max(0, Math.round(+ftEl.value || 0)) * 12 + Math.max(0, Math.round(+inEl.value || 0));
        } else {
          patch[k] = v;
        }
        var er = deps.room.editRoom(state, patch);
        if (er && er.ok === false) {
          toast(er.reason === 'view-only' ? 'View-only: the build cannot be changed.' : "Can't change the floor.");
          renderRack();                             // put the field back
          return;
        }
        renderRoom(); renderRack(); renderDetails(); mutated();
      });
    });
    // F26: Block Tiles arms the paint tool on the room view (a second click,
    // or Esc, puts it down); Clear Blocked Tiles makes every tile floor.
    els.rackElev.querySelectorAll('[data-floor-act]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (ui.viewOnly) return;
        var tools = { 'block-tool': 'block-tiles', 'wall-tool': 'draw-walls', 'door-tool': 'add-doors' };
        var tool = tools[btn.dataset.floorAct];
        if (tool) {
          ui.armed = (ui.armed === tool) ? null : tool;
          ui.connTool = null; ui.placeEntry = null;
          renderArmed(); renderPalette();         // renderArmed re-renders this pane (F26)
        } else if (btn.dataset.floorAct === 'clear-blocked') {
          var res = deps.room.clearBlocked(state);
          if (res.ok && res.changed) { renderRoom(); renderRack(); renderDetails(); mutated(); }
        } else if (btn.dataset.floorAct === 'clear-walls') {
          var cw = deps.room.clearWalls(state);
          if (cw.ok && cw.changed) { renderRoom(); renderRack(); renderDetails(); mutated(); }
        }
      });
    });
    // W2: the type Draw Walls builds, and the outer walls' types.
    var wtSel = els.rackElev.querySelector('[data-floor-walltype]');
    if (wtSel) wtSel.addEventListener('change', function () {
      ui.wallType = wtSel.value;
      renderRack();
    });
    els.rackElev.querySelectorAll('[data-floor-perim]').forEach(function (sel) {
      sel.addEventListener('change', function () {
        if (ui.viewOnly) return;
        var res = deps.room.setPerimeterType(state, sel.dataset.floorPerim, sel.value);
        if (res.ok && res.changed) { renderRoom(); renderRack(); renderDetails(); mutated(); }
      });
    });
  }

  // N12: the room's traffic settings, shown in the ISP's pane: the average
  // load, and the in rack / between racks / internet split, which always
  // adds up to 100. Changing one share moves the internet share (or, when
  // the internet share is the one changed, the between racks share); if
  // that would go below 0, the other share gives way.
  function trafficPcts(rack) {
    var mix = deps.engine.trafficMix(state, rack);
    var inr = Math.round(mix.inRack * 100), btw = Math.round(mix.between * 100);
    return { load: Math.round(mix.load * 100), inRack: inr, between: btw, internet: Math.max(0, 100 - inr - btw) };
  }
  // One share changed to v (whole percent): the in rack and between racks
  // shares after the rule above.
  function splitShares(p, key, v) {
    var a = p.inRack, b = p.between, c;
    if (key === 'inRack') { a = v; c = 100 - a - b; if (c < 0) { b = 100 - a; } }
    else if (key === 'between') { b = v; c = 100 - a - b; if (c < 0) { a = 100 - b; } }
    else { c = v; b = 100 - a - c; if (b < 0) { b = 0; a = 100 - c; } }
    return { inRack: a, between: b };
  }
  // N13: a rack's own traffic settings, in its Connections block (bottom
  // pane). Set to Room, it follows the room's settings on the ISP.
  function rackTrafficHtml(rack) {
    var own = !!rack.traffic, p = trafficPcts(rack);
    var h = '<h4 class="hr-h2">Traffic</h4>' +
            '<div class="hr-field hr-field-row">' +
              '<span class="hr-field-label">Settings</span>' +
              '<div class="hr-acq-toggle">' +
                '<button type="button" class="hr-acq-btn' + (own ? '' : ' hr-on') + '" data-act-det="traffic-room" title="Use the room&#39;s traffic settings, set on the ISP.">Room</button>' +
                '<button type="button" class="hr-acq-btn' + (own ? ' hr-on' : '') + '" data-act-det="traffic-own" title="Give this rack its own load and split, such as a storage rack that talks to other racks more.">This Rack</button>' +
              '</div>' +
            '</div>';
    if (!own) {
      return h + '<p class="hr-layer-help">Follows the room&#39;s settings: ' + p.load + '% load, ' + p.inRack + '% in rack, ' +
             p.between + '% between racks and ' + p.internet + '% internet (set on the ISP).</p>';
    }
    function field(label, key, v) {
      return '<label class="hr-field"><b>' + label + '</b><input type="number" min="0" max="100" step="1" ' +
             'data-edit-rtraffic="' + key + '" value="' + v + '"></label>';
    }
    return h + field('Average load %', 'load', p.load) + field('In rack %', 'inRack', p.inRack) +
           field('Between racks %', 'between', p.between) + field('Internet %', 'internet', p.internet);
  }
  function trafficFieldsHtml() {
    var p = trafficPcts();
    function field(label, key, v) {
      return '<label class="hr-field"><b>' + label + '</b><input type="number" min="0" max="100" step="1" ' +
             'data-edit-traffic="' + key + '" value="' + v + '"></label>';
    }
    return field('Average load % (all gear)', 'load', p.load) +
           field('In rack %', 'inRack', p.inRack) +
           field('Between racks %', 'between', p.between) +
           field('Internet %', 'internet', p.internet) +
           '<p class="hr-layer-help">Each device sends its network speed times the average load. ' +
           'In rack traffic stays on the rack&#39;s own switch, between racks traffic rides the links to the core rack ' +
           '(the one linked to the ISP), and only internet traffic reaches the ISP. The three shares add up to 100%. ' +
           'A rack can have its own: select it on this layer and set its Traffic to This Rack.</p>';
  }
  function wireTrafficFields() {
    els.rackElev.querySelectorAll('[data-edit-traffic]').forEach(function (inp) {
      inp.addEventListener('change', function () {
        if (ui.viewOnly) return;
        var key = inp.dataset.editTraffic;
        var v = Math.max(0, Math.min(100, Math.round(+inp.value || 0)));
        var p = trafficPcts();
        if (key === 'load') {
          deps.room.editRoom(state, { netLoadPct: v / 100 });
        } else {
          var sp = splitShares(p, key, v);
          deps.room.editRoom(state, { intraRackPct: sp.inRack / 100, betweenRackPct: sp.between / 100 });
        }
        renderConnections(); renderDetails(); renderRack(); mutated();
      });
    });
  }

  // Right-pane editable form for a selected uplink.
  function renderUplinkEditPane() {
    var u = deps.room.findUplink(state, ui.selection.upId);
    if (!u) { ui.selection = { kind: 'none' }; renderRack(); return; }
    els.rackLabel.style.borderLeft = '';
    els.rackLabel.style.paddingLeft = '';
    els.rackLabel.textContent = uplinkLabel(u.id);
    els.rackReadout.textContent = '';
    els.rackReadout.className = 'hr-readout';
    if (u.kind === 'site') { renderSiteEditPane(u); return; }   // N9
    // E10: this uplink's current usage-based transit cost, from its live load.
    var upLoad = 0, upCap = u.maxBps || 0, upInfo = deps.engine.connInfo(state, state);
    for (var qi = 0; qi < upInfo.uplinks.length; qi++) { if (upInfo.uplinks[qi].id === u.id) { upLoad = upInfo.uplinks[qi].load; upCap = upInfo.uplinks[qi].cap; } }
    var usage = deps.engine.ispCost(upLoad, upCap);
    var utilPct = upCap > 0 ? Math.round(upLoad / upCap * 100) : (upLoad > 0 ? 999 : 0);
    var usageLine =
      '<div class="hr-field-note' + (usage.overCap && upLoad > 0 ? ' hr-isp-over' : '') + '">' +
        '<b>ISP usage:</b> $' + Math.round(usage.usdPerMonth).toLocaleString() + '/mo' +
        ' (' + prettyBps(upLoad) + ' of ' + prettyBps(upCap) + ', ' + utilPct + '% util' +
        (usage.overCap && upLoad > 0 ? ', bursting past its cap' : '') + ')' +
        '<br><span class="hr-note-dim">progressive transit: next Gbps @ $' + usage.marginalUsdPerGbps + '/mo; wire more racks in to raise it, or right-size the link to lower it.</span>' +
      '</div>';
    els.rackElev.innerHTML =
      '<div class="hr-edit-pane">' +
        '<label class="hr-field"><b>Network Gbps</b><input type="number" min="0" step="1" data-edit-up="maxGbps" value="' + ((u.maxBps || 0) / 1e9) + '"></label>' +
        '<label class="hr-field"><b>Cost (per month) $</b><input type="number" min="0" step="50" data-edit-up="costMo" value="' + (u.costMo || 0) + '"></label>' +
        '<label class="hr-field"><b>Cost (one-time) $</b><input type="number" min="0" step="100" data-edit-up="cost" value="' + (u.cost || 0) + '"></label>' +
        '<label class="hr-field"><b>Watts</b><input type="number" min="0" step="10" data-edit-up="watts" value="' + (u.watts || 0) + '"></label>' +
        trafficFieldsHtml() +
        usageLine +
        '<div class="hr-edit-actions"><button type="button" class="hr-ctx-danger" data-edit-up-del="1">Delete</button></div>' +
      '</div>';
    els.rackElev.querySelectorAll('[data-edit-up]').forEach(function (inp) {
      inp.addEventListener('change', function () {
        var k = inp.dataset.editUp;
        var patch;
        if (k === 'maxGbps') patch = { maxBps: (+inp.value || 0) * 1e9 };
        else                 patch = (function(){ var p = {}; p[k] = +inp.value || 0; return p; })();
        deps.room.editUplink(state, ui.selection.upId, patch);
        renderConnections(); renderDetails(); renderRack(); mutated();
      });
    });
    wireTrafficFields();
    var udel = els.rackElev.querySelector('[data-edit-up-del]');
    if (udel) udel.addEventListener('click', function () {
      deps.room.removeUplink(state, ui.selection.upId);
      select({ kind: 'none' });
      renderConnections(); mutated();
    });
    // Read-only ISP load / link list lives in the left details pane.
  }

  // N9: right-pane form for a selected remote site: its name, media, link
  // speed and own traffic. The left pane lists its link.
  function renderSiteEditPane(u) {
    var ci = deps.engine.connInfo(state, state);
    var sr = (ci.sites && ci.sites[u.id]) || { flow: 0, cap: u.maxBps || 0 };
    var utilPct = sr.cap > 0 ? Math.round(sr.flow / sr.cap * 100) : 0;
    els.rackElev.innerHTML =
      '<div class="hr-edit-pane">' +
        '<label class="hr-field"><b>Name</b><input type="text" maxlength="40" data-edit-site="name" value="' + esc(u.name || '') + '"></label>' +
        '<label class="hr-field"><b>Media</b><select data-edit-site="media">' +
          '<option value="copper"' + (u.media !== 'fiber' ? ' selected' : '') + '>Copper</option>' +
          '<option value="fiber"' + (u.media === 'fiber' ? ' selected' : '') + '>Fiber</option>' +
        '</select></label>' +
        '<label class="hr-field"><b>Link Gbps</b><input type="number" min="0" step="1" data-edit-site="maxGbps" value="' + ((u.maxBps || 0) / 1e9) + '"></label>' +
        '<label class="hr-field"><b>Traffic Gbps</b><input type="number" min="0" step="0.1" data-edit-site="demandGbps" value="' + ((u.demandBps || 0) / 1e9) + '"></label>' +
        '<label class="hr-field"><b>Cost (one-time) $</b><input type="number" min="0" step="100" data-edit-site="cost" value="' + (u.cost || 0) + '"></label>' +
        '<div class="hr-field-note">A remote site is another room or building on this network. Its traffic runs over its link into the rack it feeds, then on toward the ISP. ' +
          'The link carries ' + prettyBps(sr.flow) + ' of ' + prettyBps(sr.cap) + ' (' + utilPct + '%).</div>' +
        '<div class="hr-edit-actions"><button type="button" class="hr-ctx-danger" data-edit-up-del="1">Delete</button></div>' +
      '</div>';
    els.rackElev.querySelectorAll('[data-edit-site]').forEach(function (inp) {
      inp.addEventListener('change', function () {
        var k = inp.dataset.editSite, patch = {};
        if (k === 'name' || k === 'media') patch[k] = inp.value;
        else if (k === 'maxGbps')          patch.maxBps = Math.max(0, +inp.value || 0) * 1e9;
        else if (k === 'demandGbps')       patch.demandBps = Math.max(0, +inp.value || 0) * 1e9;
        else                               patch[k] = +inp.value || 0;
        deps.room.editUplink(state, u.id, patch);
        renderConnections(); renderDetails(); renderRack(); mutated();
      });
    });
    var sdel = els.rackElev.querySelector('[data-edit-up-del]');
    if (sdel) sdel.addEventListener('click', function () {
      deps.room.removeUplink(state, u.id);
      select({ kind: 'none' });
      renderConnections(); mutated();
    });
  }

  // A human label for an uplink: an ISP's 1-based index among the ISPs in
  // placement order; a remote site's name (N9), or "Site N" without one.
  function uplinkLabel(id) {
    var ups = state.uplinks || [], n = 0, sn = 0;
    for (var i = 0; i < ups.length; i++) {
      var site = ups[i].kind === 'site';
      if (site) sn++; else n++;
      if (ups[i].id === id) return site ? (ups[i].name || ('Site ' + sn)) : ('ISP ' + n);
    }
    return 'ISP';
  }

  // N9: a site link's on-canvas label: its media and speed, then what it
  // carries when it carries anything.
  function siteLinkText(id, sf) {
    var u = deps.room.findUplink(state, id);
    var t = ((u && u.media === 'fiber') ? 'fiber ' : 'copper ') + bpsShort(u ? u.maxBps : 0);
    return (sf && sf.flow > 0) ? t + ', ' + bpsShort(sf.flow) : t;
  }

  // N9: a remote site on the Connections layer: its SITE_IN box (left-drag
  // moves it), a purple OUT port in the middle (left-drag links it to a
  // rack), and its name beside the box, on the side away from the nearer
  // wall. Returns { svg, label } so the label sits above the lines.
  function siteGlyph(up, px, rr, dp, W) {
    var n = deps.room.uplinkSize(up), sz = Math.max(6, n * px - 2), half = sz / 2;
    var cx = (up.gridCell[0] + n / 2) * px, cy = (up.gridCell[1] + n / 2) * px;
    var sel = (ui.selection.kind === 'uplink' && ui.selection.upId === up.id) ? ' hr-uplink-sel' : '';
    var media = up.media === 'fiber' ? 'fiber' : 'copper';
    var pr = Math.max(3, Math.min(rr, sz * 0.3));
    var src = (dp && dp.fromId === up.id && dp.which === 'out') ? ' hr-port-active' : '';
    var svg = '<g class="hr-uplink hr-site hr-site-' + media + sel + '" data-uplink-id="' + esc(up.id) +
                '" transform="translate(' + (cx - half).toFixed(1) + ',' + (cy - half).toFixed(1) + ')">' +
                '<rect x="0" y="0" width="' + sz + '" height="' + sz + '" rx="2" />' +
              '</g>' +
              '<circle class="hr-port hr-port-out hr-port-site' + src + '" data-port-rack="' + esc(up.id) +
                '" data-uplink-id="' + esc(up.id) + '" data-port="out" cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) +
                '" r="' + pr.toFixed(1) + '"/>';
    var left = cx > W / 2, lx = left ? cx - half - 3 : cx + half + 3;
    var label = '<text class="hr-site-label" text-anchor="' + (left ? 'end' : 'start') + '" x="' + lx.toFixed(1) +
                '" y="' + (cy + 3.5).toFixed(1) + '">' + esc(uplinkLabel(up.id)) + '</text>';
    return { svg: svg, label: label };
  }

  // The endpoints linked to a rack/uplink, with direction relative to it:
  // dir 'out' = this endpoint feeds the other (its OUT → other IN); dir
  // 'in' = the other feeds this one.
  function linkEndpointsFor(id) {
    var out = [], links = state.links || [];
    for (var i = 0; i < links.length; i++) {
      var l = links[i], other = null, dir = null;
      if (l.from === id)    { other = l.to;   dir = 'out'; }
      else if (l.to === id) { other = l.from; dir = 'in'; }
      else continue;
      var r = deps.room.findRack(state, other);
      if (r) { out.push({ id: other, kind: 'rack', label: deps.room.labelFor(state, r), dir: dir }); continue; }
      if (deps.room.findUplink(state, other)) {
        out.push({ id: other, kind: deps.room.isSiteId(state, other) ? 'site' : 'uplink', label: uplinkLabel(other), dir: dir });
      }
    }
    return out;
  }

  // Human label for any link endpoint (rack label or "Uplink N").
  function endpointLabel(id) {
    var r = deps.room.findRack(state, id);
    if (r) return deps.room.labelFor(state, r);
    if (deps.room.findUplink(state, id)) return uplinkLabel(id);
    return id;
  }

  // The switches in a rack that supply its uplink capacity (#1/#3).
  function switchesIn(rack) {
    var out = [];
    var slots = rack && rack.slots ? rack.slots : [];
    for (var i = 0; i < slots.length; i++) {
      var s = slots[i];
      if (!s || !s.cid) continue;
      var e = deps.data.getEntry(s.cid, state.customCatalog);
      if (e && e.category === 'switch') out.push({ name: e.name, bw: e.bwUpBps || 0 });
    }
    return out;
  }

  // Shared info block for a selected LINK (both lower panes, #2/#6): the
  // traffic the source rack adds + the aggregate crossing the link, vs the
  // source rack's switch capacity.
  function linkInfoHtml(from, to) {
    var ci = deps.engine.connInfo(state, state);
    var fromSite = !!(ci.sites && ci.sites[from]);
    var rf = ci.racks[from] || (ci.sites && ci.sites[from]) || { demand: 0, flow: 0, cap: 0, over: false };
    var pairs = [
      ['From', esc(endpointLabel(from)) + (fromSite ? ' (site OUT)' : ' (OUT)')],
      ['To', esc(endpointLabel(to)) + (deps.room.findUplink(state, to) ? ' (ISP)' : ' (IN)')],
      ['Adds here', prettyBps(deps.room.findUplink(state, to) ? rf.internet : rf.demand)],
      ['Across link', prettyBps(rf.flow)],
      [fromSite ? 'Link speed' : 'Source capacity', prettyBps(rf.cap)]
    ];
    var h = '<div class="hr-kv-pairs">';
    for (var i = 0; i < pairs.length; i++) h += '<span class="hr-kv-pair"><b>' + pairs[i][0] + '</b> ' + pairs[i][1] + '</span>';
    h += '</div>';
    if (rf.over) h += '<p class="hr-conn-warn">' + (fromSite ? 'Over the site link&#39;s speed.' : 'Over the source rack&#39;s switch capacity.') + '</p>';
    return h;
  }

  // Shared info block for a selected PORT (#3). OUT lists the switch gear
  // that provides the rack's uplink capacity; IN shows inbound aggregate.
  function portInfoHtml(rackId, which) {
    var ci = deps.engine.connInfo(state, state);
    var rec = ci.racks[rackId] || { demand: 0, flow: 0, cap: 0, inbound: 0 };
    var rack = deps.room.findRack(state, rackId);
    var label = rack ? deps.room.labelFor(state, rack) : rackId;
    if (which === 'out') {
      var sw = rack ? switchesIn(rack) : [];
      var h = '<div class="hr-kv-pairs">' +
                '<span class="hr-kv-pair"><b>Port</b> OUT (uplink)</span>' +
                '<span class="hr-kv-pair"><b>Rack</b> ' + esc(label) + '</span>' +
                '<span class="hr-kv-pair"><b>Capacity</b> ' + prettyBps(rec.cap) + '</span>' +
                '<span class="hr-kv-pair"><b>Carrying</b> ' + prettyBps(rec.flow) + '</span>' +
              '</div>';
      h += '<h4 class="hr-h2">Switch gear providing capacity</h4>';
      if (sw.length) {
        h += '<ul class="hr-conn-list">';
        for (var i = 0; i < sw.length; i++) {
          h += '<li class="hr-conn-row"><span class="hr-conn-name">' + esc(sw[i].name) + '</span>' +
               '<span class="hr-conn-dir">' + prettyBps(sw[i].bw) + '</span></li>';
        }
        h += '</ul>';
      } else {
        h += '<p class="hr-conn-warn">No switch in this rack, so it has no uplink capacity. Add a switch.</p>';
      }
      return h;
    }
    var inbound = rec.inbound || 0;
    return '<div class="hr-kv-pairs">' +
             '<span class="hr-kv-pair"><b>Port</b> IN (downlink)</span>' +
             '<span class="hr-kv-pair"><b>Rack</b> ' + esc(label) + '</span>' +
             '<span class="hr-kv-pair"><b>Inbound</b> ' + prettyBps(inbound) + '</span>' +
             '<span class="hr-kv-pair"><b>This rack adds</b> ' + prettyBps(rec.demand) + '</span>' +
           '</div>';
  }

  // Right-pane (rack-elevation) view for a selected link: editable action
  // only (Delete). The read-only info lives in the left details pane.
  function renderLinkPane() {
    var sel = ui.selection;
    els.rackLabel.style.borderLeft = ''; els.rackLabel.style.paddingLeft = '';
    els.rackLabel.textContent = endpointLabel(sel.from) + ' → ' + endpointLabel(sel.to);
    els.rackReadout.textContent = ''; els.rackReadout.className = 'hr-readout';
    els.rackElev.innerHTML =
      '<div class="hr-layer-panel">' +
        '<h4 class="hr-h2">Link</h4>' +
        '<p class="hr-layer-help">Details are in the bottom pane.</p>' +
        '<div class="hr-edit-actions"><button type="button" class="hr-ctx-danger" data-link-del="1">Delete Link</button></div>' +
      '</div>';
    var del = els.rackElev.querySelector('[data-link-del]');
    if (del) del.addEventListener('click', function () {
      deps.room.removeLink(state, sel.from, sel.to);
      select({ kind: 'none' });
      mutated();
    });
  }

  // Right-pane view for a selected connection port: gesture hints only
  // (ports have no editable fields). The read-only info is in the left pane.
  function renderPortPane() {
    var sel = ui.selection;
    var rack = deps.room.findRack(state, sel.rackId);
    els.rackLabel.style.borderLeft = ''; els.rackLabel.style.paddingLeft = '';
    els.rackLabel.textContent = (rack ? deps.room.labelFor(state, rack) : '') +
      ' · ' + (sel.portWhich === 'out' ? 'OUT port' : 'IN port');
    els.rackReadout.textContent = ''; els.rackReadout.className = 'hr-readout';
    els.rackElev.innerHTML =
      '<div class="hr-layer-panel">' +
        '<h4 class="hr-h2">' + (sel.portWhich === 'out' ? 'OUT (uplink) port' : 'IN (downlink) port') + '</h4>' +
        '<p class="hr-layer-help">Details are in the bottom pane. Right-click and hold to move this port.' +
          (sel.portWhich === 'out' ? ' Left-drag it onto another rack or the ISP to link.' : '') + '</p>' +
      '</div>';
  }

  // Shared connections doc for the rack pane + the ISP edit pane: a
  // capacity/flow readout (from connInfo) above a directional list of
  // links (OUT to … / IN from …), each removable via ×.
  function connListHtml(selfId, selfLabel) {
    var conns = linkEndpointsFor(selfId);
    var ci = deps.engine.connInfo(state, state);
    var meta = '', rinfo = ci.racks[selfId];
    if (rinfo) {
      meta = '<div class="hr-conn-stats' + (rinfo.over ? ' hr-conn-over' : '') + '">' +
               '<div>Switch (uplink) capacity: <b>' + prettyBps(rinfo.cap) + '</b></div>' +
               '<div>Leaves this rack: <b>' + prettyBps(rinfo.demand) + '</b> (' + prettyBps(rinfo.between) +
                 ' to other racks, ' + prettyBps(rinfo.internet) + ' to the internet)</div>' +
               '<div>OUT link carries: <b>' + prettyBps(rinfo.flow) + '</b></div>' +
               (rinfo.over ? '<div class="hr-conn-warn">Over capacity: add switch bandwidth or split the load.</div>' : '') +
               (rinfo.outTo == null && rinfo.demand > 0 ? '<div class="hr-conn-warn">Not routed to an ISP yet.</div>' : '') +
             '</div>';
      var trk = deps.room.findRack(state, selfId);   // N13: its own traffic settings
      if (trk) meta += rackTrafficHtml(trk);
    } else if (ci.sites && ci.sites[selfId]) {
      // N9: a remote site's link and its own traffic.
      var sr = ci.sites[selfId], su = deps.room.findUplink(state, selfId);
      meta = '<div class="hr-conn-stats' + (sr.over ? ' hr-conn-over' : '') + '">' +
               '<div>Link: <b>' + prettyBps(sr.cap) + ' ' + (su && su.media === 'fiber' ? 'fiber' : 'copper') + '</b></div>' +
               '<div>This site sends: <b>' + prettyBps(sr.demand) + '</b> to the internet</div>' +
               (sr.over ? '<div class="hr-conn-warn">Over the link&#39;s speed: raise Link Gbps or send less.</div>' : '') +
               (sr.outTo == null ? '<div class="hr-conn-warn">Not linked to a rack yet.</div>' : '') +
             '</div>';
    } else {
      for (var u = 0; u < ci.uplinks.length; u++) if (ci.uplinks[u].id === selfId) {
        var uu = ci.uplinks[u];
        meta = '<div class="hr-conn-stats' + (uu.over ? ' hr-conn-over' : '') + '">' +
                 '<div>ISP load: <b>' + prettyBps(uu.load) + '</b> / ' + prettyBps(uu.cap) + '</div>' +
                 (uu.over ? '<div class="hr-conn-warn">Over the ISP&#39;s capacity: raise its Network Gbps or reduce the demand.</div>' : '') +
               '</div>';
      }
    }
    if (!conns.length) {
      return meta + '<p class="hr-conn-count">' + esc(selfLabel) + ' has no links yet.</p>' +
             '<p class="hr-layer-help">' + (deps.room.isSiteId(state, selfId)
               ? 'Drag the site&#39;s purple OUT port onto a rack&#39;s orange IN port.'
               : 'Drag the purple OUT port onto another rack&#39;s orange IN port, or onto the ISP.') + '</p>';
    }
    var h = meta + '<p class="hr-conn-count">' + esc(selfLabel) + ' links:</p><ul class="hr-conn-list">';
    for (var i = 0; i < conns.length; i++) {
      var dirLabel = conns[i].dir === 'out' ? 'OUT to' : 'IN from';
      h += '<li class="hr-conn-row" data-conn-other="' + esc(conns[i].id) + '">' +
             '<span class="hr-conn-kdot hr-conn-kdot-' + conns[i].kind + '"></span>' +
             '<span class="hr-conn-name"><span class="hr-conn-dir">' + dirLabel + '</span> ' + esc(conns[i].label) + '</span>' +
             '<button type="button" class="hr-conn-del" data-conn-del="' + esc(conns[i].id) +
               '" title="Remove this link" aria-label="Remove link to ' + esc(conns[i].label) + '">×</button>' +
           '</li>';
    }
    h += '</ul><p class="hr-layer-help">Click a row to jump to that endpoint; × removes the link.</p>';
    return h;
  }

  function wireConnList(container, selfId) {
    container.querySelectorAll('[data-conn-del]').forEach(function (btn) {
      btn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        deps.room.removeLink(state, selfId, btn.dataset.connDel);
        renderConnections(); renderRack(); renderDetails(); mutated();
      });
    });
    container.querySelectorAll('[data-conn-other]').forEach(function (row) {
      row.addEventListener('click', function () {
        var oid = row.dataset.connOther;
        if (deps.room.findUplink(state, oid)) select({ kind: 'uplink', upId: oid });
        else                                  select({ kind: 'rack', rackId: oid });
      });
    });
  }

  // True if a device occupies u via an earlier uStart (span > 1).
  function isCovered(r, u) {
    for (var i = 0; i < r.slots.length; i++) {
      var s = r.slots[i];
      if (!s || !s.cid) continue;
      if (s.u === u) return false;            // own start
      var e = deps.data.getEntry(s.cid, state.customCatalog);
      if (!e) continue;
      if (s.u < u && (s.u + (e.u || 1) > u)) return true;
    }
    return false;
  }

  function categoryColor(c) {
    switch (c) {
      case 'server': return '#3a7c69';
      case 'switch': return '#2d6082';
      case 'nas':    return '#7a5928';
      case 'gpu':    return '#7d2f5c';
      case 'ups':    return '#594f24';
      case 'pdu':    return '#3d4654';
      case 'cablemgmt': return '#44504a';
      case 'firewall': return '#7a3a2a';       // SC13
      default:       return '#506060';
    }
  }

  // ── UI9: device-face SVG renderers ──────────────────────────────────
  //
  // Each face is a procedural inline SVG that fills the .hr-dev box
  // (position:absolute inset:0, preserveAspectRatio="none"). The viewBox
  // is normalized to 200 × (24*u) so each renderer can lay out fixed
  // coordinates without worrying about the live row height or strip
  // width - the SVG scales with the rack-pane zoom (V17). Faces are
  // intentionally simple silhouettes: a teaching tool needs at-a-glance
  // recognition, not photorealism. Vendor accent (when available)
  // tints LEDs / outlines so Dell/HPE/Cisco/etc. read distinct at a
  // glance once the extended catalog (V26) is toggled on.
  //
  // No static assets - per CLAUDE.md, every visual is procedural SVG.
  //
  // `entry.face` is an optional override; without it we derive the face
  // from `entry.category` + `entry.u`. Categories with no known
  // renderer fall through to the plain colored bar.

  var VENDOR_ACCENTS = {
    'Dell':       '#007DB8',
    'HPE':        '#01A982',
    'Cisco':      '#1BA0D7',
    'Arista':     '#2D5BAA',
    'Juniper':    '#84B135',
    'NetApp':     '#0067C5',
    'Pure':       '#FE5000',
    'NVIDIA':     '#76B900',
    'APC':        '#E51F1F',
    'Eaton':      '#D31F26',
    'Supermicro': '#1E9D2A',
    'Lenovo':     '#E2231A',
    'QNAP':       '#FAA61A',
    'Raritan':    '#1C76C5',
    'Ubiquiti':   '#006FFF',          // SC13
    'Netgate':    '#E8762D'
  };

  function vendorAccent(entry) {
    if (entry && entry.vendor && VENDOR_ACCENTS[entry.vendor]) {
      return VENDOR_ACCENTS[entry.vendor];
    }
    return '#cfd5d8';                                  // neutral chrome
  }

  function defaultFaceFor(e) {
    if (!e || !e.category) return null;
    switch (e.category) {
      case 'server': return (e.u <= 1) ? 'server-1u' : 'server-2u';
      case 'gpu':    return 'gpu';
      case 'switch': return 'switch';
      case 'firewall': return 'switch';         // SC13: a row of ports
      case 'nas':    return 'nas';
      case 'ups':    return 'ups';
      case 'pdu':    return 'pdu';
      case 'cablemgmt': return 'cablemgmt';
      default:       return null;                      // fall back to colored bar
    }
  }

  function renderDeviceFace(entry) {
    if (!entry) return '';
    // Real vendor art (allow-listed in Hotrack.faces) wins over the
    // procedural face; everything else falls through to the SVG below.
    var art = deps.faces && deps.faces.frontArt(entry.id);
    if (art) return artFace(art);
    var face = entry.face || defaultFaceFor(entry);
    if (!face) return '';
    var accent = vendorAccent(entry);
    var u = Math.max(1, entry.u || 1);
    if (face === 'server-1u') return svgWrap(200, 24 * u, serverFace(entry, accent));
    if (face === 'server-2u') return svgWrap(200, 24 * u, serverFace(entry, accent));
    if (face === 'gpu')       return svgWrap(200, 24 * u, gpuFace(entry, accent));
    if (face === 'switch')    return svgWrap(200, 24 * u, switchFace(entry, accent));
    if (face === 'nas')       return svgWrap(200, 24 * u, nasFace(entry, accent));
    if (face === 'ups')       return svgWrap(200, 24 * u, upsFace(u, accent));
    if (face === 'pdu')       return svgWrap(200, 24 * Math.max(1, u), pduFace(entry, accent));
    if (face === 'cablemgmt') return svgWrap(200, 24 * Math.max(1, u), cablemgmtFace(entry, accent));
    return '';
  }

  function svgWrap(w, h, inner) {
    return '<svg class="hr-dev-face" viewBox="0 0 ' + w + ' ' + h +
           '" preserveAspectRatio="none" aria-hidden="true">' + inner + '</svg>';
  }

  // Real stencil-derived front art. `src` comes from the FRONT_ART allow-list
  // (a fixed set of safe catalog ids), so no escaping is needed. Shares the
  // .hr-dev-face box; CSS object-fit:fill mirrors the SVG's
  // preserveAspectRatio="none" so it stretches to the rack row and tracks zoom.
  function artFace(src) {
    return '<img class="hr-dev-face hr-dev-art" src="' + src +
           '" alt="" aria-hidden="true" draggable="false" loading="lazy">';
  }

  function serverFace(entry, accent) {
    var u = Math.max(1, entry.u || 1), H = 24 * u;
    var bays = deps.data.faceSpec(entry).bays || (u <= 1 ? 8 : 12);
    var bezelW = 38;
    var out = '<rect x="0" y="0" width="' + bezelW + '" height="' + H +
              '" fill="rgba(0,0,0,0.22)"/>';
    // bezel grille slats
    for (var i = 0; i < 6; i++) {
      var sx = 4 + i * 5;
      out += '<line x1="' + sx + '" y1="3" x2="' + sx + '" y2="' + (H - 3) +
             '" stroke="rgba(0,0,0,0.35)" stroke-width="1"/>';
    }
    // status LEDs (top-right of bezel)
    var ledX = bezelW - 4;
    var ledColors = [accent, '#5fff5f', '#ffd24a'];
    for (var k = 0; k < ledColors.length; k++) {
      out += '<rect x="' + (ledX - 1) + '" y="' + (3 + k * 5) +
             '" width="2.4" height="2.4" fill="' + ledColors[k] + '"/>';
    }
    // SFF drive-bay grid filling the area right of the bezel. One row;
    // a 2U+ chassis whose count won't read in one row splits into two.
    var rows = (u >= 2 && bays > 12) ? 2 : 1;
    var cols = Math.ceil(bays / rows);
    var areaX = bezelW + 4, areaW = 200 - areaX - 4, gap = 1.5;
    var bw = Math.max(2, (areaW - (cols - 1) * gap) / cols);
    var bh = Math.max(3, ((H - 4) / rows) - gap);
    var drawn = 0;
    for (var rr = 0; rr < rows && drawn < bays; rr++) {
      for (var c = 0; c < cols && drawn < bays; c++) {
        var bx = areaX + c * (bw + gap), by = 2 + rr * (bh + gap);
        out += '<rect x="' + bx.toFixed(1) + '" y="' + by.toFixed(1) + '" width="' + bw.toFixed(1) +
               '" height="' + bh.toFixed(1) +
               '" fill="rgba(0,0,0,0.25)" stroke="rgba(255,255,255,0.18)" stroke-width="0.4" rx="1"/>';
        out += '<rect x="' + (bx + 1).toFixed(1) + '" y="' + (by + bh / 2 - 0.7).toFixed(1) +
               '" width="' + Math.max(1, bw - 2).toFixed(1) + '" height="1.4" fill="rgba(255,255,255,0.10)"/>';
        drawn++;
      }
    }
    return out;
  }

  // Port-cage color by media/speed (echoes reference/device-faces.md S3).
  function portColorFor(type) {
    if (type === 'qsfp28' || type === 'qsfp') return '#a070d0';   // 40/100G purple
    if (type === 'sfp28')                     return '#46b39d';   // 25G teal
    if (type === 'sfp+')                      return '#ff9d3f';   // 10G orange
    return '#3aa6e3';                                             // 1G rj45 blue
  }

  function switchFace(entry, accent) {
    var spec = deps.data.faceSpec(entry);
    var H = 24 * (entry.u || 1);
    var host = spec.ports || 24, uplink = spec.uplink || 0;
    var portColor = portColorFor(spec.portType);
    var labelW = 42;
    var out = '<rect x="0" y="0" width="' + labelW + '" height="' + H +
              '" fill="rgba(0,0,0,0.22)"/>';
    // status LEDs
    for (var k = 0; k < 2; k++) {
      out += '<rect x="4" y="' + (4 + k * 5) +
             '" width="2.4" height="2.4" fill="' + (k === 0 ? accent : '#5fff5f') + '"/>';
    }
    // reserve a right-edge uplink bank (wider QSFP cages, distinct color)
    var upBankW = uplink ? Math.min(46, uplink * 5 + 4) : 0;
    var portsX = labelW + 3;
    var portsRight = 200 - 4 - (upBankW ? upBankW + 4 : 0);
    var portsW = portsRight - portsX;
    var rows = (host > 24) ? 2 : 1;
    var cols = Math.ceil(host / rows);
    var pw = Math.max(2, (portsW - (cols - 1)) / cols);
    var ph = Math.max(2, ((H - 4) / rows) - 1);
    var rendered = 0;
    for (var rr = 0; rr < rows && rendered < host; rr++) {
      for (var c = 0; c < cols && rendered < host; c++) {
        var x = portsX + c * (pw + 1), y = 2 + rr * (ph + 1);
        out += '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + pw.toFixed(1) +
               '" height="' + ph.toFixed(1) + '" fill="' + portColor + '" opacity="0.9"/>';
        rendered++;
      }
    }
    // uplink bank: a few high-speed (QSFP) cages at the far right
    if (uplink) {
      var ux0 = 200 - 4 - upBankW;
      var uw = Math.max(3, (upBankW - (uplink - 1)) / uplink);
      var uh = Math.max(3, H - 6);
      out += '<line x1="' + (ux0 - 2).toFixed(1) + '" y1="2" x2="' + (ux0 - 2).toFixed(1) +
             '" y2="' + (H - 2) + '" stroke="rgba(255,255,255,0.25)" stroke-width="0.5"/>';
      for (var ub = 0; ub < uplink; ub++) {
        var ux = ux0 + ub * (uw + 1);
        out += '<rect x="' + ux.toFixed(1) + '" y="3" width="' + uw.toFixed(1) + '" height="' + uh.toFixed(1) +
               '" fill="#a070d0" opacity="0.95"/>';
      }
    }
    return out;
  }

  function nasFace(entry, accent) {
    var H = 24 * (entry.u || 2);
    var bays = deps.data.faceSpec(entry).bays || 12;
    // one row up to 12 bays; denser arrays split into two rows.
    var cols = (bays > 12) ? Math.ceil(bays / 2) : bays;
    var rows = Math.ceil(bays / cols);
    var marginX = 4, gap = 1.2;
    var avail = 200 - marginX * 2;
    var bw = (avail - (cols - 1) * gap) / cols;
    var bh = ((H - 4) / rows) - gap;
    var out = '', drawn = 0;
    for (var rr = 0; rr < rows && drawn < bays; rr++) {
      for (var c = 0; c < cols && drawn < bays; c++) {
        var x = marginX + c * (bw + gap);
        var y = 2 + rr * (bh + gap);
        out += '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + bw.toFixed(1) +
               '" height="' + bh.toFixed(1) +
               '" fill="rgba(0,0,0,0.32)" stroke="' + accent + '" stroke-width="0.4" rx="0.8"/>';
        out += '<rect x="' + (x + 1.2).toFixed(1) + '" y="' + (y + bh / 2 - 0.6).toFixed(1) +
               '" width="' + Math.max(1, bw - 3).toFixed(1) + '" height="1.2" fill="rgba(255,255,255,0.12)"/>';
        // drive activity LED on the left edge of each bay
        out += '<rect x="' + (x + 0.6).toFixed(1) + '" y="' + (y + bh - 1.6).toFixed(1) +
               '" width="1" height="1" fill="' + accent + '"/>';
        drawn++;
      }
    }
    return out;
  }

  function upsFace(u, accent) {
    var H = 24 * u;
    var out = '';
    // chassis face on the left: monitor pane + small "smiley" status indicator
    var paneX = 4, paneY = 3, paneW = 22, paneH = H - 6;
    out += '<rect x="' + paneX + '" y="' + paneY + '" width="' + paneW + '" height="' + paneH +
           '" fill="rgba(0,0,0,0.30)" stroke="' + accent + '" stroke-width="0.6" rx="1"/>';
    out += '<rect x="' + (paneX + 2) + '" y="' + (paneY + 2) +
           '" width="' + (paneW - 4) + '" height="' + (paneH - 4) + '" fill="rgba(0,0,0,0.20)"/>';
    out += '<rect x="' + (paneX + 4) + '" y="' + (paneY + 3) +
           '" width="2" height="2" fill="' + accent + '"/>';
    out += '<rect x="' + (paneX + 4) + '" y="' + (paneY + 6) +
           '" width="14" height="0.8" fill="rgba(255,255,255,0.25)"/>';
    out += '<rect x="' + (paneX + 4) + '" y="' + (paneY + 8) +
           '" width="10" height="0.8" fill="rgba(255,255,255,0.20)"/>';
    // battery level bar
    var barX = 34, barY = 4, barW = 100, barH = 7;
    var fillPct = 0.85;
    out += '<rect x="' + barX + '" y="' + barY + '" width="' + barW + '" height="' + barH +
           '" fill="rgba(0,0,0,0.30)" stroke="rgba(255,255,255,0.30)" stroke-width="0.4" rx="1"/>';
    out += '<rect x="' + (barX + 1) + '" y="' + (barY + 1) +
           '" width="' + ((barW - 2) * fillPct) + '" height="' + (barH - 2) + '" fill="#5fff5f"/>';
    out += '<rect x="' + (barX + barW) + '" y="' + (barY + 2) +
           '" width="2" height="' + (barH - 4) + '" fill="rgba(255,255,255,0.30)"/>';
    // outlets row beneath the bar
    var oRow = H - 5;
    for (var k = 0; k < 6; k++) {
      var ox = barX + 6 + k * 18;
      out += '<rect x="' + (ox - 2) + '" y="' + (oRow - 2) +
             '" width="4" height="4" fill="rgba(0,0,0,0.40)" stroke="' + accent +
             '" stroke-width="0.4" rx="0.4"/>';
    }
    // right-edge plug/IEC inlet
    out += '<rect x="178" y="' + (H / 2 - 3) + '" width="14" height="6" ' +
           'fill="rgba(0,0,0,0.40)" stroke="' + accent + '" stroke-width="0.4" rx="0.6"/>';
    return out;
  }

  function pduFace(entry, accent) {
    var u = Math.max(1, entry.u || 1);
    var H = 24 * u;
    var outlets = 12;
    if (entry && entry.name) {
      if (/metered/i.test(entry.name)) outlets = 20;
      if (/30A/i.test(entry.name))      outlets = 8;
    }
    var startX = 8, endX = 192;
    var gap = (endX - startX) / outlets;
    var out = '';
    // header LED + label strip on the left
    out += '<rect x="2" y="' + (H / 2 - 3) + '" width="4" height="6" fill="rgba(0,0,0,0.40)" rx="0.6"/>';
    out += '<rect x="2.8" y="' + (H / 2 - 1.5) +
           '" width="2.4" height="1.4" fill="' + accent + '"/>';
    for (var i = 0; i < outlets; i++) {
      var cx = startX + i * gap + gap / 2;
      var cy = H / 2;
      out += '<rect x="' + (cx - 2.4) + '" y="' + (cy - 2.4) +
             '" width="4.8" height="4.8" fill="rgba(0,0,0,0.40)" stroke="' + accent +
             '" stroke-width="0.4" rx="0.8"/>';
      // two outlet slots
      out += '<rect x="' + (cx - 1.2) + '" y="' + (cy - 1.2) +
             '" width="0.6" height="2.4" fill="' + accent + '"/>';
      out += '<rect x="' + (cx + 0.6) + '" y="' + (cy - 1.2) +
             '" width="0.6" height="2.4" fill="' + accent + '"/>';
    }
    return out;
  }

  // UI18: cable-management hardware. Finger duct = a horizontal channel with
  // rounded finger tabs; brush panel = a slotted brush strip; 0U vertical
  // manager = a central column with D-ring tabs. Same look front + rear (it's
  // passthrough). No LEDs/ports - it carries cables, not power or data.
  function cablemgmtFace(entry, accent) {
    var u = Math.max(1, entry.u || 1), H = 24 * u;
    var vert = (entry.abilities || []).indexOf('vertical') >= 0;
    var brush = /brush/i.test(entry.name || '');
    var out = '<rect x="0" y="0" width="200" height="' + H + '" fill="rgba(0,0,0,0.18)"/>';
    if (vert) {
      out += '<rect x="92" y="2" width="16" height="' + (H - 4) + '" fill="rgba(0,0,0,0.32)" stroke="rgba(255,255,255,0.18)" stroke-width="0.5" rx="2"/>';
      var rings = Math.max(3, Math.floor(H / 6));
      for (var i = 0; i < rings; i++) { var yy = 4 + i * (H - 8) / (rings - 1 || 1); out += '<rect x="84" y="' + yy.toFixed(1) + '" width="32" height="2.4" fill="rgba(255,255,255,0.12)" rx="1"/>'; }
    } else if (brush) {
      out += '<rect x="6" y="' + (H / 2 - 5) + '" width="188" height="10" fill="rgba(0,0,0,0.34)" stroke="rgba(255,255,255,0.16)" stroke-width="0.4" rx="1.5"/>';
      for (var b = 0; b < 60; b++) { var bx = 9 + b * 3.1; out += '<line x1="' + bx.toFixed(1) + '" y1="' + (H / 2 - 4) + '" x2="' + bx.toFixed(1) + '" y2="' + (H / 2 + 4) + '" stroke="rgba(255,255,255,0.13)" stroke-width="0.6"/>'; }
    } else {
      out += '<rect x="6" y="' + (H / 2 - 6) + '" width="188" height="12" fill="rgba(0,0,0,0.30)" stroke="rgba(255,255,255,0.16)" stroke-width="0.4" rx="1.5"/>';
      for (var f = 0; f < 18; f++) { var fx = 10 + f * 10.4; out += '<rect x="' + fx.toFixed(1) + '" y="' + (H / 2 - 5) + '" width="6" height="10" fill="none" stroke="' + accent + '" stroke-width="0.6" rx="2.5" opacity="0.8"/>'; }
    }
    return out;
  }

  // GPU box FRONT = a perforated air intake (the GPUs sit internally and
  // are NOT visible from the front, per reference/device-faces.md S3): a
  // control panel, a dense intake grille, a small NVMe bay row, and a
  // bottom strip of GPU-count pips (conveys "Nx GPU" without faking slabs).
  function gpuFace(entry, accent) {
    var u = Math.max(1, entry.u || 1), H = 24 * u;
    var spec = deps.data.faceSpec(entry);
    var gpu = spec.gpu || 2, nvme = spec.nvme || 4;
    var panelW = 28;
    var out = '<rect x="0" y="0" width="' + panelW + '" height="' + H + '" fill="rgba(0,0,0,0.28)"/>';
    out += '<rect x="3" y="3" width="2.6" height="2.6" fill="' + accent + '"/>';
    out += '<rect x="3" y="7" width="2.6" height="2.6" fill="#5fff5f"/>';
    var inX = panelW + 3, inW = 200 - inX - 4;
    // intake grille: dense vertical slats across the body
    var slats = Math.max(8, Math.floor(inW / 2.6));
    for (var i = 0; i < slats; i++) {
      var lx = inX + (i + 0.5) * (inW / slats);
      out += '<line x1="' + lx.toFixed(1) + '" y1="3" x2="' + lx.toFixed(1) + '" y2="' + (H - 3) +
             '" stroke="rgba(0,0,0,0.32)" stroke-width="0.8"/>';
    }
    // NVMe bay row across the top of the intake
    var nbw = (inW - (nvme - 1) * 1.5) / nvme, nbh = Math.min(7, H * 0.28);
    for (var b = 0; b < nvme; b++) {
      var nx = inX + b * (nbw + 1.5);
      out += '<rect x="' + nx.toFixed(1) + '" y="2.5" width="' + Math.max(2, nbw).toFixed(1) +
             '" height="' + nbh.toFixed(1) +
             '" fill="rgba(0,0,0,0.34)" stroke="rgba(255,255,255,0.18)" stroke-width="0.4" rx="0.6"/>';
    }
    // GPU-count pips along the bottom
    for (var g = 0; g < gpu; g++) {
      var px = inX + 1 + g * 4;
      if (px > 196) break;
      out += '<rect x="' + px.toFixed(1) + '" y="' + (H - 3.5) +
             '" width="2.6" height="2" fill="' + accent + '" opacity="0.9"/>';
    }
    return out;
  }

  // ── UI13: rear (power-side) faces ─────────────────────────────────────
  // The Back view reads as the POWER side: each device shows its PSU inlets
  // (IEC receptacles), UPS/PDU show their output-receptacle bank/strip. Full
  // rear DATA detail (NICs / BMC / controllers / rear stencil art) is UI17.
  // An IEC outlet/inlet glyph (C13 ~1.1:1, C19 ~1.4:1 - device-faces.md S4).
  function iecRec(x, y, w, h, color) {
    return '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + w.toFixed(1) +
           '" height="' + h.toFixed(1) + '" fill="rgba(0,0,0,0.5)" stroke="' + color +
           '" stroke-width="0.4" rx="0.8"/>' +
           '<rect x="' + (x + w * 0.28).toFixed(1) + '" y="' + (y + h * 0.55).toFixed(1) +
           '" width="' + (w * 0.44).toFixed(1) + '" height="' + Math.max(0.8, h * 0.22).toFixed(1) +
           '" fill="' + color + '" opacity="0.5"/>';
  }
  function renderDeviceRearFace(entry) {
    if (!entry) return '';
    var art = deps.faces && deps.faces.rearArt && deps.faces.rearArt(entry.id);
    if (art) return artFace(art);                      // UI17: real rear stencil art
    var u = Math.max(1, entry.u || 1), H = 24 * u;
    var accent = vendorAccent(entry);
    // UI18: cable managers are passthrough - same face front and back.
    if (entry.category === 'cablemgmt') return svgWrap(200, H, cablemgmtFace(entry, accent));
    var spec = deps.data.rearSpec(entry);
    return svgWrap(200, H, rearFace(spec, accent, H));   // procedural rear fallback
  }
  function rearFace(spec, accent, H) {
    var out = '<rect x="0" y="0" width="200" height="' + H + '" fill="rgba(0,0,0,0.20)"/>';   // darker "back" base
    if (spec.kind === 'pdu') return out + pduRearStrip(spec, accent, H);
    if (spec.kind === 'ups') return out + upsRearFace(spec, accent, H);
    if (spec.kind === 'blank') return out;
    return out + psuRearFace(spec, accent, H);          // server / switch / gpu / nas
  }
  // Server/switch/gpu/nas rear: PSU modules (each with an IEC inlet) on the
  // left + fan grilles (switch) / a controller seam (NAS) hint.
  function psuRearFace(spec, accent, H) {
    var n = spec.psus || 2, big = (spec.form === 'c20' || spec.form === 'c19');
    var pw = big ? 30 : 22, ph = Math.min(H - 6, big ? 18 : 13);
    var cols = Math.max(1, Math.min(n, Math.floor(120 / (pw + 5))));
    var rows = Math.ceil(n / cols), out = '', drawn = 0;
    for (var r = 0; r < rows && drawn < n; r++) {
      for (var c = 0; c < cols && drawn < n; c++) {
        var x = 6 + c * (pw + 5), y = 3 + r * (ph + 4);
        out += '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + pw + '" height="' + ph.toFixed(1) +
               '" fill="rgba(0,0,0,0.34)" stroke="rgba(255,255,255,0.16)" stroke-width="0.4" rx="1"/>';
        out += iecRec(x + pw / 2 - 4, y + ph / 2 - 3.5, 8, 7, accent);
        drawn++;
      }
    }
    if (spec.fans) {                                    // switch: fan grilles on the right
      var fr = Math.min(8, H / 2 - 3);
      for (var f = 0; f < spec.fans; f++) {
        var fx = 138 + f * 22;
        out += '<circle cx="' + fx + '" cy="' + (H / 2).toFixed(1) + '" r="' + fr.toFixed(1) +
               '" fill="rgba(0,0,0,0.25)" stroke="rgba(255,255,255,0.22)" stroke-width="0.6"/>';
      }
    }
    if (spec.ctrls) {                                   // NAS: HA controller seam
      out += '<line x1="100" y1="2" x2="100" y2="' + (H - 2) +
             '" stroke="rgba(255,255,255,0.20)" stroke-width="0.5" stroke-dasharray="2 2"/>';
      // UI17: a data block (NICs + mgmt) per controller, one each side of the seam.
      if (spec.data) {
        out += rearDataBlock(spec.data, accent, H, 56, 98);
        out += rearDataBlock(spec.data, accent, H, 102, 194);
      }
    } else if (spec.data) {                             // server / gpu: NICs + OCP + BMC right of the PSUs
      out += rearDataBlock(spec.data, accent, H, 62, 196);
    }
    return out;
  }
  // UI17: the rear DATA side - a row of embedded NIC cages (coloured by media),
  // an optional wider OCP slot, and a dedicated BMC/mgmt port that reads as the
  // management jack (distinct green link LED). Drawn in x range [x0,x1].
  function rearDataBlock(data, accent, H, x0, x1) {
    var out = '', cy = H / 2, ph = Math.min(7, H - 6);
    var nics = data.host ? data.host : (data.nics || 0);   // NAS uses host-port count per controller
    var x = x0;
    var col = portColorFor(data.nicType);
    for (var i = 0; i < nics && x < x1 - 6; i++) {
      out += '<rect x="' + x.toFixed(1) + '" y="' + (cy - ph / 2).toFixed(1) + '" width="6" height="' + ph.toFixed(1) +
             '" fill="' + col + '" opacity="0.85" stroke="rgba(0,0,0,0.4)" stroke-width="0.3" rx="0.6"/>';
      x += 8;
    }
    if (data.ocp && x < x1 - 14) {                         // OCP mezzanine slot (wider)
      out += '<rect x="' + x.toFixed(1) + '" y="' + (cy - ph / 2).toFixed(1) + '" width="13" height="' + ph.toFixed(1) +
             '" fill="rgba(0,0,0,0.45)" stroke="' + col + '" stroke-width="0.5" stroke-dasharray="2 1.5" rx="0.6"/>';
      x += 16;
    }
    if (data.mgmt && x < x1 - 5) {                         // dedicated BMC / mgmt port + link LED
      out += '<rect x="' + x.toFixed(1) + '" y="' + (cy - ph / 2).toFixed(1) + '" width="5.5" height="' + ph.toFixed(1) +
             '" fill="rgba(0,0,0,0.55)" stroke="#5fff5f" stroke-width="0.6" rx="0.6"/>';
      out += '<rect x="' + (x + 0.8).toFixed(1) + '" y="' + (cy - ph / 2 + 0.8).toFixed(1) +
             '" width="1.4" height="1.4" fill="#5fff5f"/>';
    }
    return out;
  }
  // UPS rear: input plug (round) at far left + output receptacle bank (C13 then
  // C19) + (UI17) an SNMP / network management card slot at the right edge.
  function upsRearFace(spec, accent, H) {
    var out = '<circle cx="12" cy="' + (H / 2).toFixed(1) + '" r="6" fill="rgba(0,0,0,0.5)" stroke="' +
              accent + '" stroke-width="0.7"/>';
    var mgmt = spec.data && spec.data.mgmt, x1 = mgmt ? 178 : 196;
    out += recBank(spec, accent, H, 26, x1);
    if (mgmt) {                                         // SNMP / network mgmt card
      out += '<rect x="182" y="' + (H / 2 - 4).toFixed(1) + '" width="14" height="8" fill="rgba(0,0,0,0.55)" stroke="#5fff5f" stroke-width="0.6" rx="0.8"/>';
      out += '<rect x="184" y="' + (H / 2 - 1).toFixed(1) + '" width="4" height="2.4" fill="#5fff5f" opacity="0.8"/>';
    }
    return out;
  }
  // PDU rear: 0U = a dense receptacle strip across the band; 1U = a single row.
  // Metered / intelligent models (UI17) get an LCD glyph at the left.
  function pduRearStrip(spec, accent, H) {
    var x0 = spec.lcd ? 22 : 8;
    var lcd = spec.lcd ? lcdGlyph(3, H / 2 - 4, 16, 8, accent) : '';
    if (spec.horiz) {
      var total = (spec.c13 || 0) + (spec.c19 || 0), gap = (192 - x0) / total, out = lcd;
      for (var i = 0; i < total; i++) out += iecRec(x0 + i * gap + gap / 2 - 3, H / 2 - 3, 6, 6, accent);
      return out;
    }
    return lcd + recBank(spec, accent, H, x0, 196);
  }
  // A small metered/intelligent LCD readout glyph (UI17).
  function lcdGlyph(x, y, w, h, accent) {
    return '<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" fill="rgba(0,0,0,0.6)" stroke="' +
           accent + '" stroke-width="0.6" rx="1"/>' +
           '<rect x="' + (x + 1.5) + '" y="' + (y + 1.5) + '" width="' + (w - 3) + '" height="1.2" fill="#5fff5f" opacity="0.7"/>' +
           '<rect x="' + (x + 1.5) + '" y="' + (y + 4) + '" width="' + ((w - 3) * 0.6).toFixed(1) + '" height="1.2" fill="#5fff5f" opacity="0.5"/>';
  }
  // A wrapped grid of receptacles (C13 then wider C19), x in [x0,x1].
  function recBank(spec, accent, H, x0, x1) {
    var total = (spec.c13 || 0) + (spec.c19 || 0);
    var perRow = Math.max(1, Math.floor((x1 - x0) / 9));
    var rows = Math.ceil(total / perRow), rh = Math.min((H - 4) / rows, 8), out = '';
    for (var k = 0; k < total; k++) {
      var col = k % perRow, row = Math.floor(k / perRow), c19 = k >= (spec.c13 || 0);
      out += iecRec(x0 + col * 9, 2 + row * rh, c19 ? 9 : 6, rh - 1.6, c19 ? '#ffd24a' : accent);
    }
    return out;
  }

  function markRackViewButton() {
    var bF = els.rackPane.querySelector('[data-act="rack-front"]');
    var bB = els.rackPane.querySelector('[data-act="rack-back"]');
    if (bF) bF.classList.toggle('hr-on', ui.rackView === 'front');
    if (bB) bB.classList.toggle('hr-on', ui.rackView === 'back');
  }

  // ── details pane ──────────────────────────────────────────────────────

  // A1: short label for each finding code shown on the filter chips.
  // Anything not listed here falls back to the raw code so a future
  // engine code shows up legibly until it gets a proper label.
  var FINDING_LABELS = {
    RACK_OVER_U:        'Rack U',
    RACK_OVER_WATTS:    'Rack W',
    ROOM_OVER_POWER:    'Room W',
    ROOM_OVER_COOLING:  'Room BTU',
    ROOM_OVER_BUDGET:   'Budget',
    ROOM_HOTSPOT:       'Hotspot',
    UPLINK_OVER:        'Uplink',
    LINK_OVER:          'Link',
    COOL_RECIRC:        'Recirculation',
    COOL_BYPASS:        'Bypass air',       // E23
    RACK_NO_UPLINK:     'No uplink',
    RACK_SWITCH_OVER:   'Switch',
    RACK_NO_UPS:        'No UPS',
    RACK_UPS_OVER:      'UPS load',
    ROOM_GEN_UNDERSIZED:'Generator',
    ROOM_GEN_TRANSFER:  'Gen transfer',
    SLOT_OVERLAP:       'Overlap',
    MISSING_DEVICE_DEF: 'Missing',
    BW_NEG:             'BW'
  };

  function renderFindingsBlock(findings) {
    if (!findings.length) {
      // No findings at all, so a clean slate; drop any stale filters so a
      // future occurrence of a previously-hidden code reappears.
      ui.findingFilters = {};
      return '';
    }
    // Histogram by code, in first-occurrence order.
    var order = [];
    var counts = {};
    for (var i = 0; i < findings.length; i++) {
      var c = findings[i].code || 'UNKNOWN';
      if (counts[c] == null) { counts[c] = 0; order.push(c); }
      counts[c]++;
    }
    // Garbage-collect filter entries whose code no longer fires, so
    // dismissed-then-resolved-then-recurring problems don't stay hidden.
    for (var fk in ui.findingFilters) {
      if (Object.prototype.hasOwnProperty.call(ui.findingFilters, fk) &&
          counts[fk] == null) {
        delete ui.findingFilters[fk];
      }
    }
    var html = '<h4 class="hr-h2">Issues</h4>';
    html += '<div class="hr-findings-chips" role="group" aria-label="Filter findings by code">';
    for (var k = 0; k < order.length; k++) {
      var code = order[k];
      var hidden = !!ui.findingFilters[code];
      var label = FINDING_LABELS[code] || code;
      html += '<button type="button" class="hr-findings-chip' +
              (hidden ? ' hr-findings-chip-off' : '') +
              '" data-act-det="filter-code:' + esc(code) +
              '" aria-pressed="' + (hidden ? 'false' : 'true') +
              '" title="' + (hidden ? 'Show ' : 'Hide ') + esc(code) + '">' +
                esc(label) + ' ×' + counts[code] +
              '</button>';
    }
    // "Clear" chip, visible only when at least one filter is active.
    var anyHidden = false;
    for (var fc in ui.findingFilters) {
      if (ui.findingFilters[fc]) { anyHidden = true; break; }
    }
    if (anyHidden) {
      html += '<button type="button" class="hr-findings-chip hr-findings-chip-clear" ' +
              'data-act-det="filter-clear" title="Show all">×</button>';
    }
    html += '</div>';
    // Filtered list.
    html += '<ul class="hr-findings">';
    var shown = 0;
    for (var fi = 0; fi < findings.length; fi++) {
      var fcode = findings[fi].code || 'UNKNOWN';
      if (ui.findingFilters[fcode]) continue;
      html += '<li class="hr-f-' + findings[fi].severity + '">' +
              esc(findings[fi].message) + '</li>';
      shown++;
    }
    if (!shown) {
      html += '<li class="hr-findings-empty">All findings hidden by filter.</li>';
    }
    html += '</ul>';
    return html;
  }

  // UI5: faculty grade rubric. Renders the scenario's `acceptance` criteria as
  // a live checklist (✓ green when met, ✗ muted when not), with a header that
  // tallies met/total and turns green when every criterion passes. Returns ''
  // when the scenario has no acceptance block, so non-graded scenarios are
  // unaffected.
  function renderRubricBlock() {
    var rubric = deps.engine.evaluateAcceptance(state, state);
    if (!rubric || !rubric.total) return '';
    var html = '<div class="hr-rubric' + (rubric.passed ? ' hr-rubric-pass' : '') + '">';
    html += '<div class="hr-rubric-head">Acceptance ' +
            '<span class="hr-rubric-score">' + rubric.metCount + ' / ' + rubric.total + '</span>' +
            (rubric.passed ? '<span class="hr-rubric-badge">PASS</span>' : '') +
            '</div>';
    html += '<ul class="hr-rubric-list">';
    for (var i = 0; i < rubric.rows.length; i++) {
      var r = rubric.rows[i];
      html += '<li class="hr-rubric-row ' + (r.ok ? 'hr-rubric-ok' : 'hr-rubric-no') + '">' +
                '<span class="hr-rubric-mark" aria-hidden="true">' + (r.ok ? '✓' : '✗') + '</span>' +
                '<span class="hr-rubric-label">' + esc(r.label) + '</span>' +
                '<span class="hr-rubric-detail">' + esc(r.detail) + '</span>' +
              '</li>';
    }
    html += '</ul></div>';
    return html;
  }

  // E18: <option>s for a PDU's "Powered by UPS" feed - every UPS instance in
  // the room, labeled by its rack + name + backed-kW. value = the UPS deviceId.
  function upsFeedOptions(currentId) {
    var opts = '<option value="">- none (local only) -</option>';
    for (var i = 0; i < state.racks.length; i++) {
      var rk = state.racks[i], sl = rk.slots || [];
      for (var j = 0; j < sl.length; j++) {
        var s = sl[j];
        if (!s || !s.cid) continue;
        var e = deps.data.getEntry(s.cid, state.customCatalog);
        if (!e || e.category !== 'ups') continue;
        var kw = Math.round(deps.engine.upsCapacityW(e) / 100) / 10;
        var label = deps.room.labelFor(state, rk) + ' · ' + e.name + ' (' + kw + ' kW)';
        opts += '<option value="' + esc(s.deviceId) + '"' +
                (s.deviceId === currentId ? ' selected' : '') + '>' + esc(label) + '</option>';
      }
    }
    return opts;
  }

  function renderDetails() {
    var html = '';
    if (ui.selection.kind === 'device') {
      var r = selectedRack();
      var sl = r ? deps.room.slotAt(r, ui.selection.uStart) : null;
      var e  = sl ? deps.data.getEntry(sl.cid, state.customCatalog) : null;
      if (e) {
        var locked = !!(sl && sl.locked);
        var rent = !!(sl && sl.rent);                 // E12: leased vs bought
        var rentMo = deps.data.rentOf(e);
        html += '<div class="hr-detail-h-row">' +
                  '<h3 class="hr-h">' + esc(e.name) +
                  (locked ? ' <span class="hr-lock-badge" title="Locked">🔒</span>' : '') +
                  '</h3>' +
                  '<div class="hr-detail-actions">' +
                    '<button data-act-det="edit-device-properties"' + (locked ? ' disabled title="Unlock first"' : '') + '>Edit Properties</button>' +
                    '<button data-act-det="lock-device">' + (locked ? 'Unlock' : 'Lock in place') + '</button>' +
                    '<button data-act-det="remove-device"' + (locked ? ' disabled title="Unlock first"' : '') + '>Remove</button>' +
                  '</div>' +
                '</div>';
        // Read-only attributes only (the editable ones live in the Edit
        // section below - shown once, not duplicated as text). Heat is
        // derived from Power, so it stays read-only and tracks edits.
        html += '<div class="hr-kv"><b>Category</b> ' + e.category + '</div>';
        html += '<div class="hr-kv"><b>Size</b> ' + e.u + 'U</div>';
        if (deps.room.isRailU(ui.selection.uStart)) html += '<div class="hr-kv"><b>Mounted</b> ' + railName(ui.selection.uStart) + '</div>';   // R6
        html += '<div class="hr-kv"><b>Acquisition</b> ' +
                  (rent ? ('Lease: $' + Math.round(rentMo).toLocaleString() + '/mo <span class="hr-note-dim">(opex)</span>')
                        : ('Buy: $' + (e.cost || 0).toLocaleString() + ' <span class="hr-note-dim">(capex)</span>')) +
                '</div>';
        html += '<div class="hr-kv"><b>Heat</b> ' + Math.round((e.btu != null ? e.btu : (e.watts || 0) * 3.412)) + ' BTU/hr</div>';
        if (e.abilities && e.abilities.length) {
          html += '<div class="hr-kv"><b>Abilities</b> ' + e.abilities.join(', ') + '</div>';
        }
        // E18: a PDU can draw backup power from a UPS in ANY rack. The feed is
        // per-instance (this PDU), so it's set here (not in the catalog editor).
        if (e.category === 'pdu') {
          html += '<label class="hr-field"><b>Powered by UPS</b><select data-pdu-feed title="Draw backup from a UPS (in any rack). It backs its own rack first; this PDU taps the spare.">' +
                    upsFeedOptions(sl.feedUps) + '</select></label>';
        }
        // Inline editor for this specific device. Edits fork a builtin
        // entry into the custom catalog (room.editDeviceProperties); the
        // full editor (U-height, vendor, abilities) stays on the modal.
        var dis = locked ? ' disabled' : '';
        html += '<h4 class="hr-h2">Edit</h4>';
        html += sharedNoteHtml(e);   // UI41
        html += '<label class="hr-field">Name <input data-edit-dev="name" value="' + esc(e.name) + '"' + dis + '></label>';
        // E12: acquisition toggle - Buy (purchase price -> capex) vs Lease
        // (monthly rate -> opex). The active mode's price field is highlighted.
        html += '<div class="hr-field hr-field-row">' +
                  '<span class="hr-field-label">Acquisition</span>' +
                  '<div class="hr-acq-toggle">' +
                    '<button type="button" class="hr-acq-btn' + (rent ? '' : ' hr-on') + '" data-act-det="acq-buy"' + (locked ? ' disabled' : '') + '>Buy</button>' +
                    '<button type="button" class="hr-acq-btn' + (rent ? ' hr-on' : '') + '" data-act-det="acq-lease"' + (locked ? ' disabled' : '') + '>Lease</button>' +
                  '</div>' +
                '</div>';
        html += '<label class="hr-field' + (rent ? ' hr-field-dim' : '') + '">Purchase $ <input type="number" min="0" step="100" data-edit-dev="cost" value="' + (e.cost || 0) + '"' + dis + ' title="One-time purchase price (capex), used when this device is bought."></label>';
        html += '<label class="hr-field' + (rent ? '' : ' hr-field-dim') + '">Rental $/mo <input type="number" min="0" step="10" data-edit-dev="rentUsdMo" value="' + Math.round(rentMo) + '"' + dis + ' title="Monthly lease rate (opex), used when this device is leased. Set to 0 for a free/donated unit."></label>';
        html += '<label class="hr-field">Power W <input type="number" min="0" step="10" data-edit-dev="watts" value="' + (e.watts || 0) + '"' + dis + '></label>';
        // E3: a UPS backs power - its spec is backup capacity (kVA) + the rated
        // runtime at full load; runtime then scales inversely with the actual
        // rack load. (No VMs/GPUs/storage/network - those fields are hidden.)
        if (e.category === 'ups') {
          var kva = Math.round(deps.engine.upsCapacityVA(e) / 100) / 10;
          html += '<label class="hr-field">Backup kVA <input type="number" min="0" step="0.5" data-edit-dev="kva" value="' + kva + '"' + dis + ' title="Backup capacity. Watts backed = kVA x 1000 x 0.9 power factor."></label>';
          html += '<label class="hr-field">Runtime @ full load (min) <input type="number" min="0" step="1" data-edit-dev="runtimeMinAtLoad" value="' + (e.runtimeMinAtLoad || 0) + '"' + dis + ' title="Rated minutes at full load; runtime scales inversely with the actual load."></label>';
        }
        // A switch is a network device - no VMs/GPUs/storage; a UPS is power-
        // only (handled above). Compute fields show for everything else.
        if (e.category !== 'switch' && e.category !== 'ups') {
          html += '<label class="hr-field">VMs <input type="number" min="0" step="1" data-edit-dev="vmCapacity" value="' + (e.vmCapacity || 0) + '"' + dis + '></label>';
          html += '<label class="hr-field">GPUs <input type="number" min="0" step="1" data-edit-dev="gpuCount" value="' + (e.gpuCount || 0) + '"' + dis + ' title="Raising this adds the per-GPU price below to Purchase + Rental."></label>';
          // E12: per-GPU add-on price - raising the GPU count bumps cost + rent
          // by this; set to 0 for free/donated GPUs.
          if (e.category === 'gpu' || (e.gpuCount || 0) > 0) {
            var gu = deps.data.optionUnit(e, 'gpu');
            html += '<label class="hr-field hr-subfield">+ Per-GPU $ <input type="number" min="0" step="100" data-edit-dev="gpuUnitUsd" value="' + gu.usd + '"' + dis + ' title="Purchase cost added per GPU. 0 = free GPUs."></label>';
            html += '<label class="hr-field hr-subfield">+ Per-GPU $/mo <input type="number" min="0" step="5" data-edit-dev="gpuUnitRentMo" value="' + gu.rentMo + '"' + dis + ' title="Lease added per GPU. 0 = free GPUs."></label>';
          }
          html += '<label class="hr-field">Storage TB <input type="number" min="0" step="1" data-edit-dev="storageTB" value="' + (e.storageTB || 0) + '"' + dis + ' title="Raising this adds the per-TB price below to Purchase + Rental."></label>';
          if (e.category === 'nas' || (e.storageTB || 0) > 0) {
            var su = deps.data.optionUnit(e, 'storage');
            html += '<label class="hr-field hr-subfield">+ Per-TB $ <input type="number" min="0" step="10" data-edit-dev="storageTbUsd" value="' + su.usd + '"' + dis + ' title="Purchase cost added per TB. 0 = free storage."></label>';
            html += '<label class="hr-field hr-subfield">+ Per-TB $/mo <input type="number" min="0" step="1" data-edit-dev="storageTbRentMo" value="' + su.rentMo + '"' + dis + ' title="Lease added per TB. 0 = free storage."></label>';
          }
        }
        if (e.category !== 'ups') {
          html += '<label class="hr-field">Network Gbps <input type="number" min="0" step="1" data-edit-dev="netGbps" value="' + ((e.bwUpBps || 0) / 1e9) + '"' + dis + '></label>';
        }
      }
    } else if (ui.selection.kind === 'racks') {
      html += multiRackSummaryHtml(ui.selection.ids);
    } else if (ui.selection.kind === 'rack') {
      var r2 = selectedRack();
      if (r2 && ui.armed === 'connections') {
        // In the Connections layer the left pane documents this rack's
        // links (info); editing rack properties happens in the Racks layer.
        var rlabel = deps.room.labelFor(state, r2);
        html += '<h3 class="hr-h">' + esc(rackTitle(rlabel)) + ' connections</h3>';
        html += connListHtml(r2.id, rlabel);
      } else if (r2) {
        var s = deps.engine.summarizeRack(r2, state);
        var label = deps.room.labelFor(state, r2);
        html += '<div class="hr-detail-h-row">' +
                  '<h3 class="hr-h">' + esc(rackTitle(label)) + '</h3>' +
                  '<div class="hr-detail-actions">' +
                    '<button data-act-det="rotate-rack" title="R">Rotate</button>' +
                    '<button data-act-det="remove-rack">Remove</button>' +
                  '</div>' +
                '</div>';
        // R3: flat description field right under the rack name, with an
        // edit pencil on the right. The span and textarea coexist;
        // clicking the pencil hides the span and focuses the textarea,
        // and the textarea's `blur` event swaps the view back.
        var descText = r2.description || '';
        html += '<div class="hr-rack-desc" data-rack-id="' + r2.id + '">' +
                  '<span class="hr-rack-desc-text' + (descText ? '' : ' hr-rack-desc-empty') + '" data-role="view">' +
                    (descText ? esc(descText) : 'No description') +
                  '</span>' +
                  '<textarea class="hr-rack-desc-input" data-role="edit" data-edit-rack="description" ' +
                            'rows="2" placeholder="e.g. Storage row A, DMZ ingress…" hidden>' +
                    esc(descText) +
                  '</textarea>' +
                  '<button type="button" class="hr-rack-desc-pencil" data-act-det="rack-desc-edit" title="Edit description" aria-label="Edit description">✎</button>' +
                '</div>';
        var rackPairs = [];
        var rModel = deps.room.rackModelEntry(r2.modelCid || deps.room.DEFAULT_RACK_CID, state.customCatalog);
        if (rModel) rackPairs.push(['Model', esc(rModel.name)]);   // R5
        rackPairs.push(['Pos',  '(' + r2.gridCell[0] + ', ' + r2.gridCell[1] + ')']);
        rackPairs.push(['Face', r2.orientation + ' (cold ' + oppositeOf(r2.orientation) + ')']);
        rackPairs.push(['U',    s.uUsed + '/' + s.uMax]);
        rackPairs.push(['Power', Math.round(s.watts) + '/' + s.maxWatts + ' W']);
        rackPairs.push(['Heat', Math.round(s.btu) + ' BTU/hr']);
        rackPairs.push(['Devices', s.deviceCount]);
        if (s.vmCapacity) rackPairs.push(['VMs',     s.vmCapacity]);
        if (s.gpuCount)   rackPairs.push(['GPUs',    s.gpuCount]);
        if (s.storageTB)  rackPairs.push(['Storage', s.storageTB + ' TB']);
        if (s.bwUpBps)    rackPairs.push(['Up',      prettyBps(s.bwUpBps)]);
        // E3: UPS backup runtime (scales inversely with load), or a warning
        // when the rack has powered gear but no UPS / an undersized one.
        var up = s.ups || {};
        // E18: did this rack get backed by a remote UPS via its PDU feed?
        var rez0 = ui.lastSummary && ui.lastSummary.resilience;
        var br = rez0 && rez0.byRack && rez0.byRack[r2.id];
        if (up.count > 0) {
          rackPairs.push(['UPS', up.overload
            ? '<span class="hr-isp-over" title="Load ' + Math.round(up.protectedW) + ' W exceeds UPS capacity ' + Math.round(up.capW) + ' W">overloaded</span>'
            : (fmtRuntime(up.runtimeMin) + ' <span class="hr-note-dim">@ ' + Math.round(up.protectedW).toLocaleString() + ' W</span>')]);
        } else if (br && br.prot > 0 && br.prot >= br.load) {
          rackPairs.push(['UPS', '<span class="hr-note-dim" title="Backed by a UPS in another rack via this rack\'s PDU feed">remote feed</span>']);
        } else if (br && br.prot > 0) {
          rackPairs.push(['UPS', '<span class="hr-isp-over" title="Remote UPS feed covers only ' + Math.round(br.prot) + ' of ' + Math.round(br.load) + ' W">remote (partial)</span>']);
        } else if (up.hasCritical) {
          rackPairs.push(['UPS', '<span class="hr-isp-over">none</span>']);
        }
        // E12: the rack frame's own acquisition (Buy = capex / Lease = opex).
        rackPairs.push(['Acq', r2.rent
          ? ('Lease: $' + Math.round(r2.rentUsdMo || 0).toLocaleString() + '/mo')
          : ('Buy: $' + (r2.cost || 0).toLocaleString())]);
        html += '<div class="hr-kv-pairs">';
        for (var ri = 0; ri < rackPairs.length; ri++) {
          html += '<span class="hr-kv-pair"><b>' + rackPairs[ri][0] + '</b> ' + rackPairs[ri][1] + '</span>';
        }
        html += '</div>';
        html += '<h4 class="hr-h2">Edit</h4>';
        html += '<label class="hr-field">Model <select data-edit-rack="model" title="The rack frame. Changing it sets Rack U, Purchase $ and Rental $/mo from the catalog.">' +
                  rackModelOptionsHtml(r2.modelCid) + '</select></label>';
        html += '<label class="hr-field">Label <input data-edit-rack="label" value="' + esc(r2.label || label) + '"></label>';
        html += '<label class="hr-field">Rack U <input type="number" min="6" max="60" data-edit-rack="rackUnits" value="' + r2.rackUnits + '"></label>';
        // R7: the power cap is typed, or follows the rack's PDUs (80% of
        // their amps x volts). The typed Max W stays as the fallback.
        var capPdu = !!r2.capFromPdus;
        html += '<div class="hr-field hr-field-row">' +
                  '<span class="hr-field-label">Power cap</span>' +
                  '<div class="hr-acq-toggle">' +
                    '<button type="button" class="hr-acq-btn' + (capPdu ? '' : ' hr-on') + '" data-act-det="cap-typed" title="Cap the rack at the Max W typed below.">Typed</button>' +
                    '<button type="button" class="hr-acq-btn' + (capPdu ? ' hr-on' : '') + '" data-act-det="cap-pdus" title="Cap the rack at what its PDUs can carry: 80% of each one\'s amps x volts.">PDU rating</button>' +
                  '</div>' +
                '</div>';
        html += '<label class="hr-field' + (s.capFromPdus ? ' hr-field-dim' : '') + '">Max W <input type="number" min="500" step="100" data-edit-rack="maxWatts" value="' + r2.maxWatts + '"' +
                  (s.capFromPdus ? ' title="Not in use while the cap follows the PDUs."' : '') + '></label>';
        html += '<span class="hr-field-note hr-note-dim" data-role="cap-note">' + esc(pduCapNote(s, capPdu)) + '</span>';
        // E12: rack-frame acquisition (Buy / Lease) + its purchase + lease price.
        html += '<div class="hr-field hr-field-row">' +
                  '<span class="hr-field-label">Acquisition</span>' +
                  '<div class="hr-acq-toggle">' +
                    '<button type="button" class="hr-acq-btn' + (r2.rent ? '' : ' hr-on') + '" data-act-det="acq-buy-rack">Buy</button>' +
                    '<button type="button" class="hr-acq-btn' + (r2.rent ? ' hr-on' : '') + '" data-act-det="acq-lease-rack">Lease</button>' +
                  '</div>' +
                '</div>';
        html += '<label class="hr-field' + (r2.rent ? ' hr-field-dim' : '') + '">Purchase $ <input type="number" min="0" step="100" data-edit-rack="cost" value="' + (r2.cost || 0) + '" title="One-time rack-frame purchase price (capex)."></label>';
        html += '<label class="hr-field' + (r2.rent ? '' : ' hr-field-dim') + '">Rental $/mo <input type="number" min="0" step="5" data-edit-rack="rentUsdMo" value="' + (r2.rentUsdMo || 0) + '" title="Monthly rack-frame lease (opex)."></label>';
        html += '<div class="hr-field hr-field-row">' +
                  '<span class="hr-field-label">Color</span>' +
                  '<div class="hr-rack-swatches">' + renderColorSwatches(r2.color) + '</div>' +
                  '<input type="color" data-edit-rack="color" value="' + (r2.color || '#024230') + '" title="Custom color">' +
                  '<button type="button" data-act-det="rack-color-clear" title="Reset to default">Reset</button>' +
                '</div>';
      }
    } else if (ui.selection.kind === 'coolSource') {
      var cds = deps.room.findCoolSource(state, ui.selection.csId);
      if (cds) {
        var cbtu = deps.engine.coolSourceBtu(cds);
        var cdIn = (cds.kind === 'inrow');
        html += '<h3 class="hr-h">' + (cdIn ? 'In-Row Cooler ' + esc(inrowLabel(cds))
          : cds.kind === 'floor' ? 'Floor Diffuser' : 'Overhead Diffuser') + '</h3>';
        var cp = [
          [cdIn ? 'Front' : 'Tile', '(' + cds.gridCell[0] + ', ' + cds.gridCell[1] + ')' + (cdIn ? ', hot side ' + cds.orientation : '')],
          ['CFM', cds.cfm],
          ['Supply', cds.supplyTempF + '°F'],
          ['Cooling', Math.round(cbtu) + ' BTU/hr'],
          ['Cost', '$' + (cds.cost || 0).toLocaleString()],
          ['Power', (cds.watts || 0) + ' W']
        ];
        html += '<div class="hr-kv-pairs">';
        for (var cpi = 0; cpi < cp.length; cpi++) html += '<span class="hr-kv-pair"><b>' + cp[cpi][0] + '</b> ' + cp[cpi][1] + '</span>';
        html += '</div>';
      }
    } else if (ui.selection.kind === 'raceway') {   // N10
      var rwd = deps.room.findRaceway(state, ui.selection.rwId);
      if (rwd) {
        html += '<h3 class="hr-h">' + esc(racewayName(rwd)) + '</h3>';
        var rwp = [
          ['Start', '(' + rwd.gridCell[0] + ', ' + rwd.gridCell[1] + ')'],
          ['Runs', rwd.o === 'v' ? 'north-south' : 'east-west'],
          ['Length', ftIn(rwd.len)],
          ['Width', rwd.widthIn + ' in'],
          ['Price', '$' + (rwd.costFt || 0).toLocaleString() + '/ft'],
          ['Cost', '$' + Math.round(deps.room.racewayCost(rwd)).toLocaleString()]
        ];
        html += '<div class="hr-kv-pairs">';
        for (var rwi = 0; rwi < rwp.length; rwi++) html += '<span class="hr-kv-pair"><b>' + rwp[rwi][0] + '</b> ' + esc(String(rwp[rwi][1])) + '</span>';
        html += '</div>';
      }
    } else if (ui.selection.kind === 'uplink') {
      var udu = deps.room.findUplink(state, ui.selection.upId);
      if (udu) {
        html += '<h3 class="hr-h">' + esc(uplinkLabel(udu.id)) + (udu.kind === 'site' ? ' (Remote Site)' : ' (ISP)') + '</h3>';
        html += connListHtml(udu.id, uplinkLabel(udu.id));
      }
    } else if (ui.selection.kind === 'link') {
      html += '<h3 class="hr-h">Link</h3>' + linkInfoHtml(ui.selection.from, ui.selection.to);
    } else if (ui.selection.kind === 'port') {
      html += '<h3 class="hr-h">' + (ui.selection.portWhich === 'out' ? 'OUT (uplink) port' : 'IN (downlink) port') + '</h3>';
      html += portInfoHtml(ui.selection.rackId, ui.selection.portWhich);
    } else {
      // room overview
      var rs = ui.lastSummary || deps.engine.summarizeRoom(state, state);
      var roomMeta = state.scenario && deps.scenarios.getMeta(state.scenario.id);
      var hasNotes = !!(roomMeta && roomMeta.notes);
      // The title itself selects the floor and opens the inline editor in the
      // right pane (no separate pencil - editing is in-place now).
      html += '<div class="hr-detail-h-row">' +
                '<h3 class="hr-h hr-floor-title' + (ui.selection.kind === 'floor' ? ' hr-floor-title-on' : '') +
                    '" data-act-det="edit-room" role="button" tabindex="0" ' +
                    'title="Click to edit the floor (size, power, cooling, generator) in the right pane">' +
                  'Data Center Floor' +
                '</h3>' +
                (hasNotes ?
                  '<button type="button" class="hr-room-notes-btn" data-act-det="show-notes" ' +
                          'title="Re-open the scenario notes window">Notes</button>' : '') +
              '</div>';
      // Compact wrap-flow of label/value pairs. Headroom parentheticals
      // are dropped here because the top-toolbar headroom bars already
      // surface that info.
      var pairs = [];
      pairs.push(['Size',    ftIn(state.widthTiles) + ' × ' + ftIn(state.heightTiles)]);
      pairs.push(['Power',   kwNum(rs.watts) + ' / ' + kwNum(rs.powerCap) + ' kW']);
      pairs.push(['Cooling', Math.round(rs.btu) + ' / ' + rs.coolingCap + ' BTU/hr']);
      // F25: what the supply diffusers add on top of the room's own plant.
      if (rs.coolingAdded > 0) pairs.push(['Diffusers', '+' + rs.coolingAdded + ' BTU/hr']);
      // E23: the placed cooling's air that goes past the racks.
      var bpa = deps.engine.bypassAir(state, state);
      if (bpa.supplyCfm > 0) {
        pairs.push(['Bypass air', '<span class="hr-bypass-pair' + (bpa.frac >= deps.engine.BYPASS_WARN ? ' hr-bypass-bad' : '') +
          '" title="' + esc(bypassTip(bpa)) + '">' + Math.round(bpa.frac * 100) + '% (' +
          Math.round(bpa.bypassCfm).toLocaleString() + ' of ' + Math.round(bpa.supplyCfm).toLocaleString() + ' CFM)</span>']);
      }
      pairs.push(['Cost',    '$' + Math.round(rs.cost).toLocaleString()]);
      if (rs.racewayFeet > 0) pairs.push(['Raceways', ftIn(rs.racewayFeet * 12) + ', $' + Math.round(rs.racewayCost || 0).toLocaleString()]);   // N10
      pairs.push(['Racks',   rs.rackCount + ' (' + rs.deviceCount + ' dev)']);
      if (rs.vmCapacity) pairs.push(['VMs',     rs.vmCapacity]);
      if (rs.gpuCount)   pairs.push(['GPUs',    rs.gpuCount]);
      if (rs.storageTB)  pairs.push(['Storage', rs.storageTB + ' TB']);
      // F25: the device total is port speed, not the ISP; show the ISP the
      // racks are wired to beside it so the two aren't confused.
      if (rs.bwUpBps)    pairs.push(['Device ports', prettyBps(rs.bwUpBps)]);
      if (rs.ispCapBps)  pairs.push(['ISP',     prettyBps(rs.ispCapBps)]);
      // E5: TCO summary - recurring opex/yr + the 3-year total (capex is the
      // 'Cost' pair above). The full charts live in the TCO Report (button below).
      var dPowerYr = (rs.powerCost && rs.powerCost.usdPerYear) || 0;
      var dIspYr = ((rs.ispCostMo || 0) * 12) + ((rs.ispUsage && rs.ispUsage.usdPerYear) || 0);
      var dLeaseYr = (rs.rentCostMo || 0) * 12;   // E12: leased equipment opex
      var dOpexYr = dPowerYr + dIspYr + dLeaseYr;
      if (dLeaseYr > 0) pairs.push(['Lease/yr', '$' + Math.round(dLeaseYr).toLocaleString()]);
      if (dOpexYr > 0 || rs.cost > 0) {
        pairs.push(['Opex/yr', '$' + Math.round(dOpexYr).toLocaleString()]);
        pairs.push(['TCO 3yr', '$' + Math.round((rs.cost || 0) + 3 * dOpexYr).toLocaleString()]);
      }
      html += '<div class="hr-kv-pairs">';
      for (var pi = 0; pi < pairs.length; pi++) {
        html += '<span class="hr-kv-pair"><b>' + pairs[pi][0] + '</b> ' + pairs[pi][1] + '</span>';
      }
      html += '</div>';
      if (dOpexYr > 0 || rs.cost > 0) {
        html += '<div class="hr-detail-btn-row">' +
                  '<button type="button" class="hr-tco-report-btn" data-act-det="threed-view" ' +
                    'title="Open the 3D view of the room">🧊 3D View</button>' +
                  '<button type="button" class="hr-tco-report-btn" data-act-det="tco-report" ' +
                    'title="Open the full cost-of-ownership report with charts">📊 TCO Report</button>' +
                  '<button type="button" class="hr-tco-report-btn" data-act-det="power-runtime" ' +
                    'title="Open the power report: generator, UPS, and power-usage charts">⚡ Power Report</button>' +
                '</div>';
      }

      if (state.scenario) {
        var sc = state.scenario;
        var title = sc.title || sc.id;
        html += '<h4 class="hr-h2">Scenario: ' + esc(title) + '</h4>';
        if (sc.goalText) html += '<p class="hr-scenario-goal">' + esc(sc.goalText) + '</p>';
        var lk = sc.locked || {};
        var lockList = [];
        if (lk.budgetUsd  != null) lockList.push('budget $' + lk.budgetUsd.toLocaleString());
        if (lk.coolingBtu != null) lockList.push('cooling ' + lk.coolingBtu + ' BTU');
        if (lk.powerWatts != null) lockList.push('power ' + lk.powerWatts + ' W');
        if (lk.allowedCategories) lockList.push('categories: ' + lk.allowedCategories.join(', '));
        if (lockList.length) html += '<div class="hr-kv"><b>Locked</b> ' + lockList.join('  ·  ') + '</div>';
        // UI5: faculty grade rubric. When the scenario carries an `acceptance`
        // block, show a live checklist that flips green as each criterion is
        // met - the student's running scorecard against the assignment.
        html += renderRubricBlock();
        // Notes lives at the top of this pane next to the floor edit
        // icon (rendered above); no separate button needed here.
      }

      html += renderFindingsBlock(ui.lastFindings || []);
    }
    els.details.innerHTML = html;
    wireDetailsEvents();
  }

  function wireDetailsEvents() {
    // N13: a rack's own traffic settings (its Connections block).
    els.details.querySelectorAll('[data-edit-rtraffic]').forEach(function (inp) {
      inp.addEventListener('change', function () {
        if (ui.viewOnly || ui.selection.kind !== 'rack') return;
        var rk = selectedRack();
        if (!rk || !rk.traffic) return;
        var key = inp.dataset.editRtraffic;
        var v = Math.max(0, Math.min(100, Math.round(+inp.value || 0)));
        var p = trafficPcts(rk), t = { load: p.load / 100, inRack: p.inRack / 100, between: p.between / 100 };
        if (key === 'load') t.load = v / 100;
        else { var sp = splitShares(p, key, v); t.inRack = sp.inRack / 100; t.between = sp.between / 100; }
        deps.room.editRack(state, rk.id, { traffic: t });
        renderConnections(); renderRack(); renderDetails(); mutated();
      });
    });
    // Connections info lists (ISP / rack in conn mode) live in this pane
    // now; wire their row-jump + × removal.
    if (els.details.querySelector('[data-conn-del], [data-conn-other]')) {
      var selfId = (ui.selection.kind === 'uplink') ? ui.selection.upId
                 : (ui.selection.kind === 'rack')   ? ui.selection.rackId : null;
      if (selfId) wireConnList(els.details, selfId);
    }
    // Inline device editor: each change forks/edits the device's catalog
    // entry via room.editDeviceProperties and re-renders.
    els.details.querySelectorAll('[data-edit-dev]').forEach(function (inp) {
      inp.addEventListener('change', function () {
        if (ui.selection.kind !== 'device') return;
        var k = inp.dataset.editDev, patch = {};
        if (k === 'name')         patch.name = inp.value;
        else if (k === 'netGbps') { var bps = Math.max(0, +inp.value || 0) * 1e9; patch.bwUpBps = bps; patch.bwDownBps = bps; }
        else if (k === 'kva')     patch.vaCapacity = Math.max(0, +inp.value || 0) * 1000;   // E3: UPS backup capacity
        else if (k === 'gpuCount' || k === 'storageTB') {
          // E12: adding/removing an option bumps Purchase + Rental by
          // delta x the per-option unit price (which itself is editable, and
          // 0 for a free/donated option).
          var r0 = selectedRack(), sl0 = r0 && deps.room.slotAt(r0, ui.selection.uStart);
          var e0 = sl0 && deps.data.getEntry(sl0.cid, state.customCatalog);
          var newN = Math.max(0, Math.round(+inp.value || 0));
          var oldN = (e0 && e0[k]) || 0, dN = newN - oldN;
          var u = deps.data.optionUnit(e0 || {}, k === 'gpuCount' ? 'gpu' : 'storage');
          patch[k] = newN;
          patch.cost      = Math.max(0, ((e0 && e0.cost) || 0) + dN * u.usd);
          patch.rentUsdMo = Math.max(0, deps.data.rentOf(e0 || {}) + dN * u.rentMo);
        }
        else                      patch[k] = Math.max(0, +inp.value || 0);
        var res = deps.room.editDeviceProperties(state, ui.selection.rackId, ui.selection.uStart, patch);
        if (!res.ok) { if (res.reason === 'locked') toast('Device is locked: unlock it first.'); return; }
        renderRack(); renderDetails(); renderRoom(); mutated();
      });
    });
    // E18: a PDU's "Powered by UPS" feed (a per-instance slot field, not a
    // catalog property - so it routes through setPduFeed, not editDeviceProperties).
    els.details.querySelectorAll('[data-pdu-feed]').forEach(function (sel) {
      sel.addEventListener('change', function () {
        if (ui.selection.kind !== 'device') return;
        deps.room.setPduFeed(state, ui.selection.rackId, ui.selection.uStart, sel.value || null);
        renderRack(); renderDetails(); renderRoom(); mutated();
      });
    });
    var VIEW_ONLY_BLOCKED = {
      'rotate-rack': 1, 'remove-rack': 1, 'rotate-racks': 1, 'remove-racks': 1,
      'remove-device': 1, 'lock-device': 1, 'acq-buy': 1, 'acq-lease': 1,
      'acq-buy-rack': 1, 'acq-lease-rack': 1, 'cap-typed': 1, 'cap-pdus': 1,
      'traffic-room': 1, 'traffic-own': 1,
      'edit-device-properties': 1, 'rack-desc-edit': 1, 'rack-color-clear': 1
    };
    els.details.querySelectorAll('[data-act-det]').forEach(function (b) {
      b.addEventListener('click', function () {
        var a = b.dataset.actDet;
        // U1: read-only viewer - build-mutating detail actions are inert
        // (and hidden via CSS); 3D View / TCO Report / Notes / filters stay live.
        if (ui.viewOnly && VIEW_ONLY_BLOCKED[a]) return;
        if (a === 'remove-device') {
          if (ui.selection.kind !== 'device') return;
          var res = deps.room.removeDevice(state, ui.selection.rackId, ui.selection.uStart);
          if (!res.ok && res.reason === 'locked') { toast('Device is locked: unlock it first.'); return; }
          select({ kind: 'rack', rackId: ui.selection.rackId });
          renderRack(); renderDetails(); mutated();
        }
        if (a === 'lock-device') {
          if (ui.selection.kind !== 'device') return;
          deps.room.setDeviceLocked(state, ui.selection.rackId, ui.selection.uStart);
          renderRack(); renderDetails(); mutated();
        }
        if (a === 'acq-buy' || a === 'acq-lease') {
          if (ui.selection.kind !== 'device') return;
          deps.room.setDeviceAcq(state, ui.selection.rackId, ui.selection.uStart, a === 'acq-lease');
          renderRack(); renderDetails(); mutated();   // re-render: capex/opex shifts, field highlight flips
        }
        if (a === 'acq-buy-rack' || a === 'acq-lease-rack') {
          if (ui.selection.kind !== 'rack') return;
          deps.room.setRackAcq(state, ui.selection.rackId, a === 'acq-lease-rack');
          renderRack(); renderDetails(); mutated();
        }
        if (a === 'traffic-room' || a === 'traffic-own') {   // N13
          if (ui.selection.kind !== 'rack') return;
          var trk2 = selectedRack();
          if (!trk2 || (a === 'traffic-own') === !!trk2.traffic) return;
          var rm0 = deps.engine.trafficMix(state);
          deps.room.editRack(state, ui.selection.rackId,
            { traffic: a === 'traffic-own' ? { load: rm0.load, inRack: rm0.inRack, between: rm0.between } : null });
          renderConnections(); renderRack(); renderDetails(); mutated();
        }
        if (a === 'cap-typed' || a === 'cap-pdus') {   // R7
          if (ui.selection.kind !== 'rack') return;
          deps.room.editRack(state, ui.selection.rackId, { capFromPdus: a === 'cap-pdus' });
          renderRacks(); renderRack(); renderDetails(); mutated();
        }
        if (a === 'edit-device-properties') {
          if (ui.selection.kind !== 'device') return;
          showEditPropertiesModal(ui.selection.rackId, ui.selection.uStart);
        }
        if (a === 'rotate-rack') rotateSelectedRack();
        if (a === 'remove-rack') removeSelectedRack();
        if (a === 'rotate-racks') rotateSelectedRacks();
        if (a === 'remove-racks') removeSelectedRacks();
        if (a === 'show-notes' && NS.menu && NS.menu.reopenNotes) NS.menu.reopenNotes();
        if (a === 'tco-report' && NS.menu && NS.menu.showTcoModal) { NS.menu.showTcoModal(); return; }
        if (a === 'power-runtime' && NS.menu && NS.menu.showPowerRuntimeModal) { NS.menu.showPowerRuntimeModal(); return; }
        if (a === 'threed-view') { if (NS.threed) NS.threed.open(state); return; }
        if (a === 'edit-room') { select({ kind: 'floor' }); return; }
        if (a === 'rack-desc-edit' && ui.selection.kind === 'rack') {
          var box = els.details.querySelector('.hr-rack-desc');
          if (box) {
            var view = box.querySelector('[data-role="view"]');
            var ta = box.querySelector('[data-role="edit"]');
            if (view && ta) {
              view.hidden = true;
              ta.hidden = false;
              ta.focus();
              ta.setSelectionRange(ta.value.length, ta.value.length);
            }
          }
          return;
        }
        if (a === 'rack-color-clear' && ui.selection.kind === 'rack') {
          deps.room.editRack(state, ui.selection.rackId, { color: null });
          renderRacks(); renderRack(); renderDetails(); mutated();
        }
        if (a && a.indexOf('rack-color-swatch:') === 0 && ui.selection.kind === 'rack') {
          var hex = a.slice('rack-color-swatch:'.length);
          deps.room.editRack(state, ui.selection.rackId, { color: hex || null });
          renderRacks(); renderRack(); renderDetails(); mutated();
        }
        if (a && a.indexOf('filter-code:') === 0) {
          var code = a.slice('filter-code:'.length);
          ui.findingFilters[code] = !ui.findingFilters[code];
          if (!ui.findingFilters[code]) delete ui.findingFilters[code];
          renderDetails();
        }
        if (a === 'filter-clear') {
          ui.findingFilters = {};
          renderDetails();
        }
      });
    });
    els.details.querySelectorAll('[data-edit-rack]').forEach(function (input) {
      input.addEventListener('change', function () {
        if (ui.selection.kind !== 'rack') return;
        var patch = {};
        var key = input.dataset.editRack;
        if (key === 'model') {
          // R5: swap the frame; U count and prices follow the catalog entry.
          var mres = deps.room.setRackModel(state, ui.selection.rackId, input.value);
          if (!mres.ok) {
            if (mres.reason === 'devices-above') {
              toast('The new frame has ' + mres.rackUnits + 'U. Move or remove the ' +
                    (mres.count === 1 ? 'device' : mres.count + ' devices') + ' above U' + mres.rackUnits + ' first.');
            } else if (mres.reason === 'view-only') {
              toast('View-only: the build cannot be changed.');
            }
            renderDetails();                  // put the dropdown back
            return;
          }
          renderRacks(); renderRack(); renderDetails(); mutated();
          return;
        }
        if (key === 'label') patch.label = input.value.trim();
        else if (key === 'rackUnits') patch.rackUnits = parseInt(input.value, 10) || 48;
        else if (key === 'maxWatts')  patch.maxWatts  = parseInt(input.value, 10) || 10000;
        else if (key === 'description') patch.description = input.value;
        else if (key === 'color') patch.color = input.value;
        else if (key === 'cost') patch.cost = Math.max(0, parseInt(input.value, 10) || 0);          // E12: rack purchase
        else if (key === 'rentUsdMo') patch.rentUsdMo = Math.max(0, parseInt(input.value, 10) || 0); // E12: rack lease
        deps.room.editRack(state, ui.selection.rackId, patch);
        renderRacks(); renderRack(); renderDetails(); mutated();
      });
      // Description textarea (inline editor under the rack name):
      // Enter commits + closes, Escape cancels + closes. The change
      // event handler above does the save on blur.
      if (input.dataset.editRack === 'description') {
        input.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter' && !ev.shiftKey) {
            ev.preventDefault();
            input.blur();  // triggers change → save → renderDetails restores view
          } else if (ev.key === 'Escape') {
            ev.preventDefault();
            // Restore the original value so the change handler is a no-op,
            // then blur to close.
            var orig = selectedRack();
            input.value = (orig && orig.description) || '';
            input.blur();
          }
        });
      }
    });
  }

  // ── selection & actions ───────────────────────────────────────────────

  // ── multi-rack selection helpers ────────────────────────────────────────
  // A single rack stays kind:'rack' (keeps the rich device editor); two or
  // more become kind:'racks' with an `ids` array. Selection is transient UI
  // state and never enters the share code (invariant 1).
  function selectedRackIds() {
    if (ui.selection.kind === 'rack' || ui.selection.kind === 'device') {
      return ui.selection.rackId ? [ui.selection.rackId] : [];
    }
    if (ui.selection.kind === 'racks') return ui.selection.ids.slice();
    return [];
  }
  function isRackSelected(id) { return selectedRackIds().indexOf(id) >= 0; }
  function setRackSelection(ids) {
    var seen = {}, clean = [];
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      if (!seen[id] && deps.room.findRack(state, id)) { seen[id] = 1; clean.push(id); }
    }
    if (clean.length === 0)      select({ kind: 'none' });
    else if (clean.length === 1) select({ kind: 'rack', rackId: clean[0] });
    else                         select({ kind: 'racks', ids: clean });
  }
  function toggleRackInSelection(id) {
    var ids = selectedRackIds(), i = ids.indexOf(id);
    if (i >= 0) ids.splice(i, 1); else ids.push(id);
    setRackSelection(ids);
  }

  function select(sel) {
    ui.selection = sel || { kind: 'none' };
    renderRacks(); renderRack(); renderDetails();
    renderCoolSources(); renderConnections();   // refresh selected-symbol highlights
    renderRaceways();                           // N10
  }

  // U1: enter/leave the faculty read-only viewer. Hides the palette + toolbar
  // edit affordances (via the `hr-view-only` root class), clears any armed
  // placement/drag, mirrors the flag into room.js so its mutators no-op, and
  // re-renders so the edit panes collapse to read-only. Transient (per-session
  // / per-URL): not persisted, so a plain reload exits unless the ?view URL
  // param re-applies it.
  function setViewOnly(on) {
    ui.viewOnly = !!on;
    if (deps && deps.room && deps.room.setViewOnly) deps.room.setViewOnly(ui.viewOnly);
    if (els.app) els.app.classList.toggle('hr-view-only', ui.viewOnly);
    if (ui.viewOnly) { ui.armed = null; ui.connTool = null; ui.placeEntry = null; ui.drag = null; }
    var pill = document.querySelector('[data-role="hr-viewonly-state"]');
    if (pill) { pill.textContent = ui.viewOnly ? 'On' : 'Off'; pill.classList.toggle('is-off', !ui.viewOnly); }
    refreshUndoButtons();        // UI24: grey the menu Undo/Redo rows in the read-only viewer
    if (els.app) renderAll();
  }
  function isViewOnly() { return ui.viewOnly; }

  // E22: turn an in-row cooler a quarter turn (R, Rotate, its menu).
  function rotateSelectedCooler(csId) {
    var c = deps.room.findCoolSource(state, csId);
    if (!c || c.kind !== 'inrow') return;
    var res = deps.room.rotateCoolSource(state, csId);
    if (res.ok) { renderCoolSources(); renderDetails(); renderRack(); mutated(); }
    else toast('No room to turn this cooler here.');
  }

  function rotateSelectedRack() {
    if (ui.selection.kind === 'coolSource') { rotateSelectedCooler(ui.selection.csId); return; }
    if (ui.selection.kind === 'racks') { rotateSelectedRacks(); return; }
    if (ui.selection.kind === 'none') return;
    var id = ui.selection.rackId;
    if (!id) return;
    var res = deps.room.rotateRack(state, id);
    if (res.ok) { renderRacks(); renderDetails(); mutated(); }
  }

  function rotateSelectedRacks() {
    var ids = selectedRackIds();
    if (ids.length < 2) { if (ids.length) { deps.room.rotateRack(state, ids[0]); renderRacks(); renderDetails(); mutated(); } return; }
    var any = false;
    for (var i = 0; i < ids.length; i++) { if (deps.room.rotateRack(state, ids[i]).ok) any = true; }
    if (any) { renderRoom(); renderDetails(); mutated(); }
  }

  function removeSelectedRack() {
    if (ui.selection.kind === 'none' || !ui.selection.rackId) return;
    if (!window.confirm('Remove this rack and all its equipment?')) return;
    deps.room.removeRack(state, ui.selection.rackId);
    select({ kind: 'none' });
    renderRoom(); renderRack(); renderDetails(); mutated();
  }

  function removeSelectedRacks() {
    var ids = selectedRackIds();
    if (ids.length < 2) { removeSelectedRack(); return; }
    if (!window.confirm('Remove ' + ids.length + ' racks and all their equipment?')) return;
    for (var i = 0; i < ids.length; i++) deps.room.removeRack(state, ids[i]);
    select({ kind: 'none' });
    renderRoom(); renderRack(); renderDetails(); mutated();
  }

  function removeSelected() {
    if (ui.selection.kind === 'racks') { removeSelectedRacks(); return; }
    if (ui.selection.kind === 'raceway') { removeSelectedRaceway(); return; }   // N10
    if (ui.selection.kind === 'coolSource') {       // a selected cooling unit (E22, F32)
      deps.room.removeCoolSource(state, ui.selection.csId);
      select({ kind: 'none' });
      renderCoolSources(); mutated();
      return;
    }
    if (ui.selection.kind === 'device') {
      var res = deps.room.removeDevice(state, ui.selection.rackId, ui.selection.uStart);
      if (!res.ok && res.reason === 'locked') { toast('Device is locked: unlock it first.'); return; }
      select({ kind: 'rack', rackId: ui.selection.rackId });
      renderRack(); renderDetails(); mutated();
    } else if (ui.selection.kind === 'rack') {
      removeSelectedRack();
    }
  }

  // Lower-LEFT (details) pane content for a multi-rack selection: aggregate
  // totals across the selected racks + a per-rack list + group actions.
  function multiRackSummaryHtml(ids) {
    var n = ids.length;
    var agg = { uUsed: 0, uMax: 0, watts: 0, maxWatts: 0, btu: 0, devices: 0, cost: 0, vm: 0, gpu: 0, tb: 0, bw: 0 };
    var list = '';
    for (var i = 0; i < ids.length; i++) {
      var r = deps.room.findRack(state, ids[i]);
      if (!r) continue;
      var s = deps.engine.summarizeRack(r, state);
      agg.uUsed += s.uUsed; agg.uMax += s.uMax;
      agg.watts += s.watts; agg.maxWatts += s.maxWatts; agg.btu += s.btu;
      agg.devices += s.deviceCount; agg.cost += s.cost || 0;
      agg.vm += s.vmCapacity; agg.gpu += s.gpuCount; agg.tb += s.storageTB; agg.bw += s.bwUpBps;
      list += '<span class="hr-kv-pair">' + esc(deps.room.labelFor(state, r)) +
              ' <span class="hr-note-dim">(' + r.gridCell[0] + ',' + r.gridCell[1] + ')</span></span>';
    }
    var html = '<div class="hr-detail-h-row">' +
                 '<h3 class="hr-h">' + n + ' Racks Selected</h3>' +
                 '<div class="hr-detail-actions">' +
                   '<button data-act-det="rotate-racks" title="Rotate each (R)">Rotate</button>' +
                   '<button data-act-det="remove-racks">Remove All</button>' +
                 '</div>' +
               '</div>';
    var pairs = [
      ['U',       agg.uUsed + '/' + agg.uMax],
      ['Power',   Math.round(agg.watts) + '/' + agg.maxWatts + ' W'],
      ['Heat',    Math.round(agg.btu) + ' BTU/hr'],
      ['Devices', agg.devices],
      ['Cost',    '$' + Math.round(agg.cost).toLocaleString()]
    ];
    if (agg.vm)  pairs.push(['VMs', agg.vm]);
    if (agg.gpu) pairs.push(['GPUs', agg.gpu]);
    if (agg.tb)  pairs.push(['Storage', agg.tb + ' TB']);
    if (agg.bw)  pairs.push(['Up', prettyBps(agg.bw)]);
    html += '<div class="hr-kv-pairs">';
    for (var p = 0; p < pairs.length; p++) html += '<span class="hr-kv-pair"><b>' + pairs[p][0] + '</b> ' + pairs[p][1] + '</span>';
    html += '</div>';
    html += '<p class="hr-muted">Drag any selected rack to move them all together. Ctrl-click a rack to add or remove it; click a single rack to edit it.</p>';
    html += '<h4 class="hr-h2">Racks</h4><div class="hr-kv-pairs">' + list + '</div>';
    return html;
  }

  // Lower-RIGHT (rack elevation) pane for a multi-rack selection: there is no
  // single elevation to show, so explain the gesture instead.
  function renderMultiRackPane() {
    var n = selectedRackIds().length;
    els.rackLabel.style.borderLeft = ''; els.rackLabel.style.paddingLeft = '';
    els.rackLabel.textContent = n + ' racks selected';
    els.rackReadout.textContent = '';
    els.rackReadout.className = 'hr-readout';
    els.rackElev.innerHTML =
      '<div class="hr-multi-note">' +
        '<p><b>' + n + ' racks selected.</b></p>' +
        '<p class="hr-muted">Drag any selected rack in the room to move them all together, or use Rotate or Remove All in the bottom pane. Click a single rack to edit its devices here.</p>' +
      '</div>';
  }

  // ── drag/drop ─────────────────────────────────────────────────────────

  function startPaletteDrag(cid, ev) {
    var e = deps.data.getEntry(cid, state.customCatalog);
    if (!e) return;
    var ghost = makeGhost(e.name + ' (' + e.u + 'U)');
    ui.drag = { kind: 'palette', cid: cid, entry: e, ghost: ghost, startX: ev.clientX, startY: ev.clientY };
    document.addEventListener('pointermove', onDragMove);
    document.addEventListener('pointerup',   onDragEnd, { once: true });
    document.addEventListener('pointercancel', cancelDrag, { once: true });
    positionGhost(ev.clientX, ev.clientY);
  }

  // Drag-or-click for cooling/uplink palette items. The ghost stays
  // hidden until the pointer crosses the click threshold so a plain
  // click (which arms the stamp instead) shows no ghost flash.
  function startPlaceDrag(cid, ev) {
    var e = deps.data.getEntry(cid, state.customCatalog);
    if (!e) return;
    var ghost = makeGhost(e.name);
    ghost.style.display = 'none';
    ui.drag = { kind: 'place', cid: cid, entry: e, ghost: ghost,
                startX: ev.clientX, startY: ev.clientY, moved: false };
    document.addEventListener('pointermove', onDragMove);
    document.addEventListener('pointerup',   onDragEnd, { once: true });
    document.addEventListener('pointercancel', cancelDrag, { once: true });
  }

  function startDeviceDrag(rackId, uStart, ev) {
    var r = deps.room.findRack(state, rackId);
    if (!r) return;
    var sl = deps.room.slotAt(r, uStart);
    if (!sl || !sl.cid) return;
    if (sl.locked) { toast('Device is locked.'); return; }
    var e = deps.data.getEntry(sl.cid, state.customCatalog);
    if (!e) return;
    var ghost = makeGhost(e.name + ' (' + e.u + 'U)');
    ui.drag = { kind: 'device', fromRackId: rackId, fromU: uStart, deviceId: sl.deviceId,
                entry: e, ghost: ghost,
                startX: ev.clientX, startY: ev.clientY, moved: false };
    document.addEventListener('pointermove', onDragMove);
    document.addEventListener('pointerup',   onDragEnd, { once: true });
    document.addEventListener('pointercancel', cancelDrag, { once: true });
    positionGhost(ev.clientX, ev.clientY);
  }

  function startRackDrag(rackId, ev) {
    if (ui.viewOnly) return;                  // U1: read-only - click selects, never drags
    var r = deps.room.findRack(state, rackId);
    if (!r) return;
    // When the grabbed rack is part of a multi-selection, carry the whole
    // group so the drop moves them all by the same tile delta.
    var grp = (isRackSelected(rackId) && selectedRackIds().length > 1) ? selectedRackIds() : null;
    ui.drag = { kind: 'rack', rackId: rackId, groupIds: grp,
                origCell: [r.gridCell[0], r.gridCell[1]],
                startX: ev.clientX, startY: ev.clientY, moved: false };
    document.addEventListener('pointermove', onDragMove);
    document.addEventListener('pointerup',   onDragEnd, { once: true });
    document.addEventListener('pointercancel', cancelDrag, { once: true });
  }

  // ── rubber-band (marquee) rack selection ────────────────────────────────
  function ensureMarqueeEl() {
    var el = els.room.querySelector('.hr-marquee');
    if (!el) {
      el = document.createElement('div');
      el.className = 'hr-marquee';
      el.style.display = 'none';
      els.room.appendChild(el);
    }
    return el;
  }
  // Shift+drag on empty floor (UI35; a plain drag pans) draws a selection
  // rectangle and selects every rack it touches on release. Ctrl (or Cmd)
  // as well keeps the current selection and adds to it; a bare click (no
  // drag past the threshold) clears.
  function startMarquee(ev) {
    var box = ensureMarqueeEl();
    var base = (ev.ctrlKey || ev.metaKey) ? selectedRackIds() : [];
    var st = { sx: ev.clientX, sy: ev.clientY, moved: false, rect: null };
    function move(e) {
      if (!st.moved && Math.abs(e.clientX - st.sx) < 4 && Math.abs(e.clientY - st.sy) < 4) return;
      st.moved = true;
      var rr = els.room.getBoundingClientRect();
      var x0 = st.sx - rr.left, y0 = st.sy - rr.top, x1 = e.clientX - rr.left, y1 = e.clientY - rr.top;
      var L = Math.min(x0, x1), T = Math.min(y0, y1), Wd = Math.abs(x1 - x0), Hd = Math.abs(y1 - y0);
      st.rect = { L: L, T: T, R: L + Wd, B: T + Hd };
      box.style.cssText = 'left:' + L + 'px;top:' + T + 'px;width:' + Wd + 'px;height:' + Hd + 'px;display:block';
    }
    function up() {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      box.style.display = 'none';
      if (!st.moved || !st.rect) { select({ kind: 'none' }); return; }   // a click = clear
      var ids = base.slice(), hit = racksInRect(st.rect);
      for (var i = 0; i < hit.length; i++) if (ids.indexOf(hit[i]) < 0) ids.push(hit[i]);
      setRackSelection(ids);
    }
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
  }
  function racksInRect(rect) {
    var px = ui.cellPx, ids = [];
    for (var i = 0; i < state.racks.length; i++) {
      var r = state.racks[i], pr = rackPixelRect(r, px);
      if (pr.x < rect.R && pr.x + pr.w > rect.L && pr.y < rect.B && pr.y + pr.h > rect.T) ids.push(r.id);
    }
    return ids;
  }

  function startDoorDrag(ev, doorIdx) {
    ev.preventDefault();
    ui.drag = {
      kind: 'door',
      doorIdx: doorIdx | 0,                         // W3: 0 = the first door, then room.extraDoors
      ghost: null,                                  // door uses live preview, no ghost label
      startX: ev.clientX, startY: ev.clientY,
      moved: false,
      target: null                                  // { wall, pos } | null
    };
    document.addEventListener('pointermove', onDragMove);
    document.addEventListener('pointerup',   onDragEnd, { once: true });
    document.addEventListener('pointercancel', cancelDrag, { once: true });
  }

  // Convert a screen point to a {wall, pos} snap on the room perimeter.
  // Snaps to whichever wall is closest to the cursor; pos is clamped to a
  // valid tile offset along that wall.
  function pointToDoorSnap(clientX, clientY) {
    var rect = els.room.getBoundingClientRect();
    var px = ui.cellPx || 3;
    var W = state.widthTiles, H = state.heightTiles;
    var x = clientX - rect.left;
    var y = clientY - rect.top;
    var totalW = W * px, totalH = H * px;
    var dN = y, dS = totalH - y, dW = x, dE = totalW - x;
    var minD = Math.min(dN, dS, dW, dE);
    var wall, pos;
    var half = gm().DOOR_IN / 2;                     // CFG3: center the 36 in door on the pointer
    if (minD === dN)       { wall = 'n'; pos = Math.round(x / px - half); }
    else if (minD === dS)  { wall = 's'; pos = Math.round(x / px - half); }
    else if (minD === dW)  { wall = 'w'; pos = Math.round(y / px - half); }
    else                   { wall = 'e'; pos = Math.round(y / px - half); }
    pos = deps.room.clampDoorPos(state, wall, pos);
    return { wall: wall, pos: pos };
  }

  function makeGhost(text) {
    var g = document.createElement('div');
    g.className = 'hr-ghost';
    g.style.pointerEvents = 'none';
    g.textContent = text;
    document.body.appendChild(g);
    return g;
  }

  function positionGhost(x, y) {
    if (ui.drag && ui.drag.ghost) {
      ui.drag.ghost.style.transform = 'translate(' + (x + 8) + 'px,' + (y + 8) + 'px)';
    }
  }

  function onDragMove(ev) {
    if (!ui.drag) return;
    var dx = Math.abs(ev.clientX - ui.drag.startX);
    var dy = Math.abs(ev.clientY - ui.drag.startY);
    if (ui.drag.kind === 'rack' || ui.drag.kind === 'device' ||
        ui.drag.kind === 'door' || ui.drag.kind === 'coolSource' ||
        ui.drag.kind === 'port' || ui.drag.kind === 'place' ||
        ui.drag.kind === 'uplink') {
      if (!ui.drag.moved && dx < 4 && dy < 4) return;  // click threshold
      ui.drag.moved = true;
      if (ui.drag.kind === 'place' && ui.drag.ghost) ui.drag.ghost.style.display = '';
    }
    positionGhost(ev.clientX, ev.clientY);

    // Determine drop target
    var underEl = document.elementFromPoint(ev.clientX, ev.clientY);
    var slotEl = underEl ? underEl.closest('.hr-slot, .hr-dev') : null;
    var rackEl = underEl ? underEl.closest('.hr-rack-tile') : null;
    var roomHit = underEl ? underEl.closest('#hr-room') : null;

    // clear previous highlights
    clearHighlights();

    if (ui.drag.kind === 'palette' || ui.drag.kind === 'device') {
      if (slotEl) {
        var rackId = slotEl.dataset.rackId;
        var uStart;
        if (slotEl.classList.contains('hr-slot')) {
          uStart = +slotEl.dataset.u;
        } else {
          uStart = +slotEl.dataset.uStart;
        }
        // ensure the elevation pane reflects this rack
        if (ui.selection.rackId !== rackId) {
          ui.selection = { kind: 'rack', rackId: rackId };
          renderRack();
        }
        previewSlot(rackId, uStart, ui.drag.entry.u || 1);
      } else if (rackEl && roomHit) {
        // auto-switch elevation to hovered rack
        var rid = rackEl.dataset.rackId;
        if (ui.selection.rackId !== rid) {
          ui.selection = { kind: 'rack', rackId: rid };
          renderRack();
        }
      }
    } else if (ui.drag.kind === 'rack') {
      // Ghostly outline at the landing spot (one per rack for a group move),
      // accent when legal / red when it would collide or leave the floor.
      // CFG3: by the drag's offset in inches, so the grab point stays put.
      if (pointToCell(ev.clientX, ev.clientY)) {
        var gids = (ui.drag.groupIds && ui.drag.groupIds.length > 1) ? ui.drag.groupIds : [ui.drag.rackId];
        var rdd = dragDelta(ui.drag, ev);
        previewRackMove(gids, rdd.dx, rdd.dy);
      }
    } else if (ui.drag.kind === 'door') {
      ui.drag.moved = true;
      // Compute snap target and live-preview the door at that spot.
      var snap = pointToDoorSnap(ev.clientX, ev.clientY);
      ui.drag.target = snap;
      previewDoor(snap, ui.drag.doorIdx);
    } else if (ui.drag.kind === 'coolSource') {
      var dcs = deps.room.findCoolSource(state, ui.drag.csId);
      if (dcs && dcs.kind === 'inrow') {
        // E22: a landing outline like a rack drag's, red where it won't fit.
        if (pointToCell(ev.clientX, ev.clientY)) {
          clearRackGhosts();
          var idd = dragDelta(ui.drag, ev), isz = deps.room.inrowSize(dcs);
          var icl = [ui.drag.origCell[0] + idd.dx, ui.drag.origCell[1] + idd.dy];
          var ipr = rackPixelRect({ gridCell: icl, orientation: dcs.orientation }, ui.cellPx, isz);
          var iok = deps.room.inrowFits(state, icl, dcs.orientation, dcs.id, isz).ok;
          var ig = document.createElement('div');
          ig.className = 'hr-rack-ghost' + (iok ? '' : ' hr-rack-ghost-bad');
          ig.style.cssText = 'left:' + ipr.x + 'px;top:' + ipr.y + 'px;width:' + ipr.w + 'px;height:' + ipr.h + 'px';
          els.room.appendChild(ig);
        }
        return;
      }
      // Snap to tile; preview by repositioning the symbol in whichever
      // layer (floor / overhead) currently hosts it.
      if (!pointToCell(ev.clientX, ev.clientY)) return;
      var cdd = dragDelta(ui.drag, ev);
      var ccell = blockCellAt(ui.drag.origCell[0] + cdd.dx, ui.drag.origCell[1] + cdd.dy, gm().COOL_IN);
      var sel = '[data-cool-id="' + ui.drag.csId + '"]';
      var el = els.roomCoolFloor.querySelector(sel) ||
               els.roomCoolOver.querySelector(sel);
      if (el) {
        var px = ui.cellPx;
        var inset = Math.max(2, Math.floor(px * 0.15));
        el.style.left = (ccell.x * px + inset) + 'px';
        el.style.top  = (ccell.y * px + inset) + 'px';
      }
    } else if (ui.drag.kind === 'place') {
      // A drag from the palette: outline where it would land.
      var pspot = ui.drag.entry ? placeSpotAt(ui.drag.entry, ev.clientX, ev.clientY) : null;
      if (pspot) showPlacePreview(pspot.rect);
    } else if (ui.drag.kind === 'uplink') {
      // N7: move an existing ISP. room.moveUplink only commits to a valid
      // (in-bounds, unoccupied) tile, so the box snaps cleanly and never
      // previews an illegal spot; re-render so the demarc box + any linked
      // rack lines follow the cursor.
      if (pointToCell(ev.clientX, ev.clientY)) {
        var udd = dragDelta(ui.drag, ev);
        var ucell = blockCellAt(ui.drag.origCell[0] + udd.dx, ui.drag.origCell[1] + udd.dy,
                                deps.room.uplinkSize(deps.room.findUplink(state, ui.drag.upId)));
        var umv = deps.room.moveUplink(state, ui.drag.upId, [ucell.x, ucell.y]);
        if (umv.ok) renderConnections();
      }
    } else if (ui.drag.kind === 'port') {
      // N5: behavior depends on the gesture. 'link' (left-drag from OUT)
      // tracks a link target; 'move' (right-click-hold) repositions the
      // port; 'select' (left IN) does neither.
      var rect = els.room.getBoundingClientRect();
      ui.drag.toX = ev.clientX - rect.left;
      ui.drag.toY = ev.clientY - rect.top;
      ui.drag.moved = true;
      var tId = null;
      if (ui.drag.gesture === 'link') {
        var lh = underEl && underEl.closest('[data-port-rack], [data-uplink-id], .hr-rack-tile');
        var cand = lh ? (lh.dataset.portRack || lh.dataset.uplinkId || lh.dataset.rackId) : null;
        // A different endpoint = link target; a remote site never is one (N9).
        if (cand && cand !== ui.drag.fromId && !deps.room.isSiteId(state, cand)) tId = cand;
      }
      ui.drag.targetId = tId;
      renderConnections();
    }
  }

  // Re-render walls with a hypothetical door position (no state mutation).
  // Used during door drag for live feedback.
  function previewDoor(snap, idx) {
    idx = idx | 0;
    var ex = state.extraDoors || [];
    if (idx > 0 && ex[idx - 1]) {
      var savedX = ex[idx - 1];
      ex[idx - 1] = { wall: snap.wall, pos: snap.pos, flip: savedX.flip };
      renderWalls();
      ex[idx - 1] = savedX;
    } else {
      var saved = state.door;
      state.door = { wall: snap.wall, pos: snap.pos, flip: !!(saved && saved.flip) };
      renderWalls();
      state.door = saved;
    }
    var svg = els.roomWalls.querySelector('[data-role="door"][data-door-idx="' + idx + '"]');
    if (svg) svg.classList.add('hr-door-preview');
  }

  function clearHighlights() {
    var ghosts = document.querySelectorAll('.hr-preview-ghost, .hr-place-preview, .hr-rack-ghost');
    for (var k = 0; k < ghosts.length; k++) ghosts[k].parentNode.removeChild(ghosts[k]);
    var cells = document.querySelectorAll('.hr-cell-hi, .hr-cell-bad');
    for (var j = 0; j < cells.length; j++) cells[j].classList.remove('hr-cell-hi', 'hr-cell-bad');
    var rails = document.querySelectorAll('.hr-rail-ok, .hr-rail-bad');                 // R6
    for (var q = 0; q < rails.length; q++) rails[q].classList.remove('hr-rail-ok', 'hr-rail-bad');
  }

  // CFG3: where a palette entry would land under the pointer: { cell, rect }
  // with the rect in inches (a rack's or in-row cooler's body centered on
  // the pointer, facing north; a cooling unit's or ISP box's 24 in square).
  function placeSpotAt(e, clientX, clientY) {
    if (e.category === 'raceway') {                  // N10
      var rr = racewayDropRun(e, clientX, clientY);
      return rr ? { cell: { x: rr.gridCell[0], y: rr.gridCell[1] }, rect: deps.room.racewayRect(rr) } : null;
    }
    if (e.category === 'rack' || isInrowEntry(e)) {
      var sz = isInrowEntry(e) ? deps.data.sizeOf(e, true) : deps.room.modelSize(e.id, state);
      var c = pointToStander(clientX, clientY, 'N', sz);
      return c ? { cell: c, rect: deps.room.orientRect([c.x, c.y], 'N', sz.w, sz.d) } : null;
    }
    var n = isUplinkEntry(e) ? upSizeOf(e) : gm().COOL_IN, bc = pointToBlock(clientX, clientY, n);
    return bc ? { cell: bc, rect: [bc.x, bc.y, bc.x + n, bc.y + n] } : null;
  }

  // The outline shown while dragging an item from the palette (`rc` in
  // inches). Lives in #hr-room above the layer overlays; cleared by
  // clearHighlights().
  function showPlacePreview(rc) {
    var px = ui.cellPx;
    var el = els.room.querySelector('.hr-place-preview');
    if (!el) {
      el = document.createElement('div');
      el.className = 'hr-place-preview';
      els.room.appendChild(el);
    }
    el.style.left   = (rc[0] * px) + 'px';
    el.style.top    = (rc[1] * px) + 'px';
    el.style.width  = ((rc[2] - rc[0]) * px) + 'px';
    el.style.height = ((rc[3] - rc[1]) * px) + 'px';
  }

  // Drop a cooling diffuser / floor diffuser / uplink at the tile under
  // the cursor. The active layer decides the kind (the palette only
  // surfaces items for the current layer, so the entry always matches).
  function placePaletteEntryAt(e, clientX, clientY) {
    if (e.category === 'raceway') { dropRacewayAt(e, clientX, clientY); return; }   // N10
    var spot = placeSpotAt(e, clientX, clientY), cell = spot && spot.cell;
    if (!cell) { toast('Out of bounds.'); return; }
    if (isInrowEntry(e)) { placeInrowAt(e, cell); return; }   // E22
    if (e.category === 'rack') {
      // R5: drop a rack of this frame model on the tile under the cursor.
      var rres = deps.room.addRack(state, [cell.x, cell.y], 'N', e.id);
      if (rres.ok) { select({ kind: 'rack', rackId: rres.rack.id }); renderRoom(); renderRack(); mutated(); }
      else toast(rackFitMessage(rres.reason, rres));
      return;
    }
    if (isUplinkEntry(e)) {
      var ures = deps.room.addUplink(state, [cell.x, cell.y], upOptsOf(e));
      if (ures.ok) { select({ kind: 'uplink', upId: ures.uplink.id }); renderConnections(); mutated(); }
      else toast(ures.reason === 'occupied' ? 'An ISP or site is already here.' : 'Out of bounds.');
      return;
    }
    var kind = (currentLayer() === 'floor') ? 'floor' : 'overhead';
    var role = (e.role === 'return') ? 'return' : 'supply';
    var copts = { cfm: e.cfm, supplyTempF: e.supplyTempF, cost: e.cost, watts: e.watts, role: role };
    var cres = deps.room.addCoolSource(state, kind, [cell.x, cell.y], copts);
    if (cres.ok) { select({ kind: 'coolSource', csId: cres.source.id }); renderCoolSources(); mutated(); }
    else {
      var noun = (role === 'return')
        ? (kind === 'floor' ? 'floor return' : 'return grille')
        : (kind === 'floor' ? 'floor diffuser' : 'diffuser');
      toast(cres.reason === 'occupied'
        ? 'A ' + noun + ' is already on that tile.'
        : 'Out of bounds.');
    }
  }

  // Highlight the proposed drop footprint by overlaying a single
  // absolutely-positioned ghost on top of the rack strip. Computing top/
  // height from the actual rendered row geometry avoids two pitfalls of
  // per-row class-tagging: (1) rows covered by an existing multi-U
  // device have no .hr-slot of their own, so the highlight would have
  // holes; (2) appending the ghost as a grid child would bump auto-
  // placed slots into implicit rows and distort the layout.
  function previewSlot(rackId, uStart, span) {
    var r = deps.room.findRack(state, rackId);
    if (!r) return;
    var exceptId = null;
    if (ui.drag && ui.drag.kind === 'device' && ui.drag.fromRackId === rackId) {
      exceptId = ui.drag.deviceId;
    }
    NS._currentCustomCatalog = state.customCatalog;
    if (deps.room.isRailU(uStart)) {
      // R6: a side rail lights up whole, green if the dragged device fits.
      var rl = els.rackElev.querySelector('.hr-rail[data-rack-id="' + rackId + '"][data-u="' + uStart + '"], ' +
                                          '.hr-rail[data-rack-id="' + rackId + '"][data-u-start="' + uStart + '"]');
      var okR = deps.room.railFree(r, uStart, ui.drag && ui.drag.entry, exceptId).ok;
      if (rl) rl.classList.add(okR ? 'hr-rail-ok' : 'hr-rail-bad');
      return;
    }
    var free = deps.room.slotsFree(r, uStart, span, exceptId);
    var inner = els.rackElev.querySelector('.hr-rack-strip-inner');
    if (!inner) return;
    // Anchor against the topmost (uStart+span-1) and bottommost (uStart)
    // rows of the proposed range. Either may be a .hr-slot or a .hr-dev
    // (when the range overlaps an existing device).
    var topU = uStart + span - 1;
    var botU = uStart;
    var topEl = rowElementForU(inner, topU);
    var botEl = rowElementForU(inner, botU);
    if (!topEl || !botEl) return;
    // Use offsetTop/offsetHeight - they're relative to the offsetParent's
    // padding edge (inner is `position: relative`), so we sidestep the
    // 1-px border that getBoundingClientRect would include.
    var top    = topEl.offsetTop;
    var bottom = botEl.offsetTop + botEl.offsetHeight;
    var ghost = document.createElement('div');
    ghost.className = 'hr-preview-ghost ' + (free ? 'hr-preview-ok' : 'hr-preview-bad');
    ghost.style.top = top + 'px';
    ghost.style.height = (bottom - top) + 'px';
    inner.appendChild(ghost);
  }

  // Find the DOM row anchoring a given U index. Either an empty
  // .hr-slot[data-u=u] OR the .hr-dev that covers u (which may have a
  // start at uStart <= u and span N > 1).
  function rowElementForU(inner, u) {
    var el = inner.querySelector('.hr-slot[data-u="' + u + '"]');
    if (el) return el;
    var devs = inner.querySelectorAll('.hr-dev');
    for (var i = 0; i < devs.length; i++) {
      var ds = +devs[i].dataset.uStart;
      var sp = +devs[i].dataset.uSpan || 1;
      if (ds <= u && u < ds + sp) return devs[i];
    }
    return null;
  }

  function clearRackGhosts() {
    var g = els.room.querySelectorAll('.hr-rack-ghost');
    for (var i = 0; i < g.length; i++) g[i].parentNode.removeChild(g[i]);
  }
  // Ghostly landing outline for a rack drag: one dashed rectangle per moving
  // rack at its target footprint. Accent when the whole move is legal, red
  // when it would collide with another rack or run off the floor (the drop
  // is rejected in that case). Pointer-events:none so it never blocks the
  // drag hit-test.
  function previewRackMove(ids, dx, dy) {
    clearRackGhosts();
    var px = ui.cellPx;
    var ok = deps.room.checkMoveRacks(state, ids, dx, dy).ok;
    for (var i = 0; i < ids.length; i++) {
      var r = deps.room.findRack(state, ids[i]);
      if (!r) continue;
      var pr = rackPixelRect({ gridCell: [r.gridCell[0] + dx, r.gridCell[1] + dy], orientation: r.orientation }, px);
      var g = document.createElement('div');
      g.className = 'hr-rack-ghost' + (ok ? '' : ' hr-rack-ghost-bad');
      g.style.cssText = 'left:' + pr.x + 'px;top:' + pr.y + 'px;width:' + pr.w + 'px;height:' + pr.h + 'px';
      els.room.appendChild(g);
    }
  }

  function onDragEnd(ev) {
    if (!ui.drag) return;
    var d = ui.drag;
    document.removeEventListener('pointermove', onDragMove);

    var underEl = document.elementFromPoint(ev.clientX, ev.clientY);
    var slotEl = underEl ? underEl.closest('.hr-slot, .hr-dev') : null;

    if (d.kind === 'palette') {
      if (slotEl) {
        var rackId = slotEl.dataset.rackId;
        var u = slotEl.classList.contains('hr-slot') ? +slotEl.dataset.u : +slotEl.dataset.uStart;
        var res = deps.room.placeDevice(state, rackId, u, d.entry);
        if (res.ok) {
          select({ kind: 'device', rackId: rackId, uStart: u });
          renderRack(); renderDetails(); mutated();
        } else if (res.reason === 'overlap') {
          toast('No room here.');
        } else {
          toast(railRefusal(res.reason) || 'Could not place device.');   // R6
        }
      }
    } else if (d.kind === 'place') {
      // Cooling/uplink: a drag drops one on the tile under the cursor; a
      // bare click (no move) falls back to arming the stamp tool.
      if (d.moved) placePaletteEntryAt(d.entry, ev.clientX, ev.clientY);
      else         selectPlaceEntry(d.cid);
    } else if (d.kind === 'device') {
      if (d.moved && slotEl) {
        var rid2 = slotEl.dataset.rackId;
        var u2 = slotEl.classList.contains('hr-slot') ? +slotEl.dataset.u : +slotEl.dataset.uStart;
        var mres = deps.room.moveDevice(state, d.fromRackId, d.fromU, rid2, u2);
        if (mres.ok) {
          select({ kind: 'device', rackId: rid2, uStart: u2 });
          renderRack(); renderDetails(); mutated();
        } else if (mres.reason === 'overlap') {
          toast('No room here.');
        } else if (railRefusal(mres.reason)) {
          renderRack();
          toast(railRefusal(mres.reason));                             // R6
        }
      }
    } else if (d.kind === 'door') {
      if (d.moved && d.target) {
        var dres = deps.room.movePerimeterDoor(state, d.doorIdx | 0, d.target.wall, d.target.pos);
        renderWalls();
        if (dres.ok) { renderRack(); mutated(); }
        else if (dres.reason === 'blocked') toast('A door has to open onto floor, not a blocked tile.');
        else if (dres.reason === 'duplicate') toast('There is already a door there.');
      } else {
        renderWalls();                              // clear preview class
      }
    } else if (d.kind === 'rack') {
      if (d.moved) {
        if (pointToCell(ev.clientX, ev.clientY)) {
          var rdd = dragDelta(d, ev);                 // CFG3: the drag's offset in inches
          if (d.groupIds && d.groupIds.length > 1) {
            // Move the whole selected group by the same offset.
            var mg = deps.room.moveRacks(state, d.groupIds, rdd.dx, rdd.dy);
            if (mg.ok && mg.moved) { renderRoom(); mutated(); }
            else if (!mg.ok && mg.reason !== 'view-only') {
              // UX2: every refused group move says why, and snaps back.
              renderRoom();
              if (mg.reason === 'occupied') toast('Those racks would collide with others.');
              else if (mg.reason === 'wall') toast(rackFitMessage('wall'));
              else if (mg.blocked) toast('That move puts a rack on blocked floor.');
              else toast('That move runs off the floor.');
            }
          } else {
            var mr = deps.room.moveRack(state, d.rackId, [d.origCell[0] + rdd.dx, d.origCell[1] + rdd.dy]);
            if (mr.ok) { renderRoom(); mutated(); }
            else if (mr.reason !== 'view-only') { renderRoom(); toast(rackFitMessage(mr.reason, mr)); }
          }
        } else {
          // UX2: dropped off the floor altogether.
          renderRoom();
          toast(d.groupIds && d.groupIds.length > 1 ? 'That move runs off the floor.' : 'Out of bounds.');
        }
      } else if (d.groupIds) {
        // A click (no drag) on a rack that was part of a multi-selection
        // collapses the selection to just that rack (so its editor opens).
        select({ kind: 'rack', rackId: d.rackId });
      }
    } else if (d.kind === 'coolSource') {
      if (d.moved) {
        var dcs2 = deps.room.findCoolSource(state, d.csId);
        var dIn = !!(dcs2 && dcs2.kind === 'inrow');     // E22: moves like a rack
        var ccell = null;
        if (dcs2 && pointToCell(ev.clientX, ev.clientY)) {
          var cdd = dragDelta(d, ev);                    // CFG3: the drag's offset in inches
          ccell = dIn ? { x: d.origCell[0] + cdd.dx, y: d.origCell[1] + cdd.dy }
                      : blockCellAt(d.origCell[0] + cdd.dx, d.origCell[1] + cdd.dy, gm().COOL_IN);
        }
        if (ccell) {
          var cm = deps.room.moveCoolSource(state, d.csId, [ccell.x, ccell.y]);
          if (cm.ok) { renderCoolSources(); mutated(); }
          else {
            renderCoolSources();             // snap back
            if (dIn && cm.reason !== 'view-only') toast(inrowFitMessage(cm.reason, cm));
            else if (cm.reason === 'occupied') toast('Another same-kind cool source is there.');
            else if (cm.reason === 'out-of-bounds') toast(cm.blocked ? "A cooling unit can't sit on blocked floor." : 'Out of bounds.');   // UX2
          }
        } else {
          renderCoolSources();
          if (dcs2) toast('Out of bounds.');   // UX2: dropped off the floor
        }
      } else {
        // click (no move) → select the cool source.
        select({ kind: 'coolSource', csId: d.csId });
      }
    } else if (d.kind === 'uplink') {
      // The move was already committed tile-by-tile in onDragMove via
      // room.moveUplink; on drop just record it (undo + recompute). A bare
      // click selected the ISP in startUplinkDrag, so no extra work there.
      if (d.moved) mutated();
    } else if (d.kind === 'port') {
      if (!d.moved) {
        // No-move: select the port (info in both lower panes). A right-click
        // (gesture 'move') without dragging also pops the reset menu.
        if (deps.room.isSiteId(state, d.rackId)) select({ kind: 'uplink', upId: d.rackId });   // N9: the site itself
        else {
          select({ kind: 'port', rackId: d.rackId, portWhich: d.which });
          if (d.gesture === 'move') showPortContextMenu(ev.clientX, ev.clientY, d.rackId, d.which);
        }
      } else if (d.gesture === 'move') {
        // Right-click-hold reposition: offset from gridCell; room.setRackPort
        // clamps it and snaps it to a whole inch.
        var r = deps.room.findRack(state, d.rackId);
        if (r && d.toX != null) {
          deps.room.setRackPort(state, d.rackId, d.which,
            [d.toX / ui.cellPx - r.gridCell[0], d.toY / ui.cellPx - r.gridCell[1]]);
          renderConnections(); mutated();
        } else renderConnections();
      } else if (d.gesture === 'link' && d.targetId) {
        // Left-drag from OUT dropped on another endpoint → draw the link.
        var lr = deps.room.addLink(state, d.fromId, d.targetId);
        if (lr.ok) {
          select(deps.room.isSiteId(state, d.fromId) ? { kind: 'uplink', upId: d.fromId } : { kind: 'rack', rackId: d.fromId });
          renderConnections(); mutated();
        }
        else { renderConnections(); toast(linkFailMsg(lr.reason)); }
      } else {
        renderConnections();   // missed link / select-drag → just cancel
      }
    }
    finishDrag();
  }

  function cancelDrag() {
    // N7: a cancelled ISP move (pointercancel) snaps the box back to where
    // the drag began - moveUplink committed intermediate tiles live, so undo
    // out by restoring the captured origCell before the generic cleanup.
    if (ui.drag && ui.drag.kind === 'uplink' && ui.drag.moved && ui.drag.origCell) {
      var u = deps.room.findUplink(state, ui.drag.upId);
      if (u) u.gridCell = [ui.drag.origCell[0], ui.drag.origCell[1]];
    }
    var wasUplink = !!(ui.drag && ui.drag.kind === 'uplink');
    finishDrag();
    if (wasUplink) renderConnections();
  }

  function finishDrag() {
    var wasLink = !!(ui.drag && ui.drag.kind === 'port');
    if (ui.drag && ui.drag.ghost && ui.drag.ghost.parentNode) {
      ui.drag.ghost.parentNode.removeChild(ui.drag.ghost);
    }
    ui.drag = null;
    document.removeEventListener('pointermove', onDragMove);
    if (els.roomView) els.roomView.classList.remove('hr-uplink-dragging');   // restore grab/idle cursor
    clearHighlights();
    // Drop the in-flight draft line + port highlights.
    if (wasLink) renderConnections();
  }

  // ── toasts ────────────────────────────────────────────────────────────

  function toast(msg) {
    var d = document.createElement('div');
    d.className = 'hr-toast';
    d.textContent = msg;
    els.toasts.appendChild(d);
    setTimeout(function () { d.classList.add('hr-toast-show'); }, 10);
    setTimeout(function () {
      d.classList.remove('hr-toast-show');
      setTimeout(function () { if (d.parentNode) d.parentNode.removeChild(d); }, 350);
    }, 2400);
  }

  // ── helpers ──────────────────────────────────────────────────────────

  // CFG3: a length in inches as "11 ft 3 in" ("11 ft" when whole feet).
  function ftIn(n) {
    n = Math.round(n || 0);
    var f = Math.floor(n / 12), i = n - f * 12;
    return i ? f + ' ft ' + i + ' in' : f + ' ft';
  }

  // F46: racks are labeled "Rack 1" by default, so a heading that put "Rack "
  // in front read "Rack Rack 1". Add the word only when the label lacks it.
  function rackTitle(label) {
    label = String(label == null ? '' : label);
    return /^rack\b/i.test(label) ? label : 'Rack ' + label;
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // R4: preset swatches drawn from the ECT brand palette + a few neutrals.
  // Clicking a swatch dispatches `rack-color-swatch:<hex>`; the current
  // color (if any) gets a thick outline so it's visibly selected.
  var RACK_COLOR_SWATCHES = [
    '#024230',   // Under the Elms (default rack fill)
    '#00694e',   // Cutler Green
    '#aa8a00',   // Marigold
    '#756e65',   // Putnam grey
    '#7f5539',   // saddle brown
    '#c0392b',   // crimson
    '#2c5f8d',   // steel blue
    '#5a3478'    // royal purple
  ];
  function renderColorSwatches(current) {
    var out = '';
    for (var i = 0; i < RACK_COLOR_SWATCHES.length; i++) {
      var hex = RACK_COLOR_SWATCHES[i];
      var sel = (current && current.toLowerCase() === hex) ? ' hr-rack-swatch-sel' : '';
      out += '<button type="button" class="hr-rack-swatch' + sel +
             '" data-act-det="rack-color-swatch:' + hex +
             '" style="background:' + hex + '" title="' + hex + '" aria-label="Color ' + hex + '"></button>';
    }
    return out;
  }

  // External entry point for the header Cooling dropdown. Pass 'add-diffuser'
  // or 'add-floor' to arm the placement mode; toggle off when re-armed
  // with the same mode.
  function armPlace(mode) {
    ui.armed = (ui.armed === mode) ? null : mode;
    renderArmed();
    renderPalette();
  }

  NS.ui = {
    resetPanes: resetPanes,           // UI34: unfold the Detail and bottom panes
    paneFolded: paneFolded,
    mount: mount,
    setState: setState,
    getState: getState,
    onChange: onChange,
    scheduleRecompute: scheduleRecompute,
    toast: toast,
    armPlace: armPlace,
    cycleCoolMode: cycleCoolMode,
    setLayer: setLayer,                 // UI39
    layerList: layerList,
    currentLayer: currentLayer,  // E24: 3D shows the air when opened from the Airflow layer
    setViewOnly: setViewOnly,
    isViewOnly: isViewOnly,
    refreshReadout: refreshReadout,   // Show-KPIs toggle re-renders the top readout
    undo: undo,                  // UI24: driven by the menu Undo/Redo flyout + Ctrl+Z
    redo: redo,
    canUndo: canUndo,            // menu.js greys the rows when these are false
    canRedo: canRedo,
    refreshUndoButtons: refreshUndoButtons
  };
})(window.Hotrack = window.Hotrack || {});
