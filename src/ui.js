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
    cellPx: 36,          // updated by sizeHeatCanvas
    rackZoom: 1          // rack elevation zoom (1 = fit-to-pane height)
  };

  var MIN_CELL_PX = 12;
  var MAX_CELL_PX = 96;
  var MIN_ROW_PX = 6;
  var MAX_ROW_PX = 32;

  var changeListeners = [];
  var deps = null;             // { room, engine, encoding, scenarios, data }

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

    // When the CSV catalog finishes loading (HTTP), re-render the palette
    // so newly-available vendor entries appear. On file:// the fetch fails
    // and this never fires; the embedded fallback stays in effect.
    if (deps.data && deps.data.onCatalogLoad) {
      deps.data.onCatalogLoad(function () { renderPalette(); });
    }
  }

  function setState(newState) {
    state = newState;
    ui.selection = { kind: 'none' };
    ui.armed = null;
    renderAll();
    fireChange();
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
      ui.heatCache = deps.engine.computeHeatField(state, state);
      ui.lastSummary = deps.engine.summarizeRoom(state, state);
      ui.lastFindings = deps.engine.validateBuild(state, state);
      renderRoom();
      renderDetails();
      renderRack();
      renderTopReadout();
    }, 80);
  }

  // mutate-and-rerender helpers (so callers don't have to remember)
  function mutated() {
    scheduleRecompute();
    fireChange();
  }

  // ── skeleton ──────────────────────────────────────────────────────────

  function buildSkeleton(root) {
    root.innerHTML = '' +
      '<aside id="hr-palette" class="hr-palette" aria-label="Device palette">' +
        '<div class="hr-palette-tab" title="Equipment palette">Equipment ›</div>' +
        '<div class="hr-palette-inner">' +
          '<div class="hr-palette-header">' +
            '<span class="hr-palette-title">Equipment</span>' +
            '<button type="button" class="hr-extcat-badge" data-act="toggle-extended-cat" ' +
                    'title="Show vendor-specific catalog (Dell, HPE, Cisco, NVIDIA, APC, …)" ' +
                    'aria-pressed="false">Extended</button>' +
          '</div>' +
          '<div class="hr-palette-groups"></div>' +
        '</div>' +
      '</aside>' +
      '<section id="hr-top" class="hr-pane hr-pane-top" aria-label="Room overhead view">' +
        '<div id="hr-top-toolbar" class="hr-toolbar">' +
          '<button data-act="add-rack">+ Rack</button>' +
          '<button data-act="rotate-rack" title="R">Rotate</button>' +
          '<button data-act="remove-rack">Remove</button>' +
          '<span class="hr-toolbar-sep"></span>' +
          '<button data-act="zoom-out" title="Zoom out (-)">−</button>' +
          '<button data-act="zoom-fit" title="Fit to pane (0)">Fit</button>' +
          '<button data-act="zoom-in"  title="Zoom in (+)">+</button>' +
          '<span id="hr-room-readout" class="hr-readout"></span>' +
          '<span id="hr-room-armed" class="hr-armed"></span>' +
        '</div>' +
        '<div id="hr-room-view" class="hr-room-view">' +
          '<div id="hr-room" class="hr-room">' +
            '<canvas id="hr-heat" class="hr-heat"></canvas>' +
            '<div id="hr-room-grid" class="hr-room-grid"></div>' +
            '<div id="hr-room-walls" class="hr-room-walls" aria-hidden="true"></div>' +
            '<div id="hr-room-racks" class="hr-room-racks"></div>' +
          '</div>' +
        '</div>' +
        '<div id="hr-toasts" class="hr-toasts" aria-live="polite"></div>' +
      '</section>' +
      '<div id="hr-divider-h" class="hr-divider hr-divider-h" role="separator" aria-orientation="horizontal" title="Drag to resize"></div>' +
      '<section id="hr-bot" class="hr-pane-row">' +
        '<div id="hr-rack" class="hr-pane hr-pane-rack" aria-label="Rack elevation">' +
          '<div class="hr-toolbar">' +
            '<span id="hr-rack-label" class="hr-rack-label">No rack selected</span>' +
            '<span class="hr-spacer"></span>' +
            '<button data-act="rack-front" class="hr-on">Front</button>' +
            '<button data-act="rack-back">Back</button>' +
            '<span class="hr-toolbar-sep"></span>' +
            '<button data-act="rack-zoom-out" title="Zoom out">−</button>' +
            '<button data-act="rack-zoom-fit" title="Fit to pane">Fit</button>' +
            '<button data-act="rack-zoom-in"  title="Zoom in">+</button>' +
            '<span id="hr-rack-readout" class="hr-readout"></span>' +
          '</div>' +
          '<div id="hr-rack-elev" class="hr-rack-elev"></div>' +
        '</div>' +
        '<div id="hr-divider-v" class="hr-divider hr-divider-v" role="separator" aria-orientation="vertical" title="Drag to resize"></div>' +
        '<div id="hr-details" class="hr-pane hr-pane-details" aria-label="Selection details"></div>' +
      '</section>';
  }

  function cacheEls() {
    els.palette       = $('hr-palette');
    els.paletteInner  = els.palette.querySelector('.hr-palette-inner');
    els.paletteGroups = els.palette.querySelector('.hr-palette-groups');
    els.top           = $('hr-top');
    els.heat          = $('hr-heat');
    els.roomView      = $('hr-room-view');
    els.room          = $('hr-room');
    els.roomGrid      = $('hr-room-grid');
    els.roomWalls     = $('hr-room-walls');
    els.roomRacks     = $('hr-room-racks');
    els.roomReadout   = $('hr-room-readout');
    els.roomArmed     = $('hr-room-armed');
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
    els.top.querySelector('#hr-top-toolbar').addEventListener('click', function (ev) {
      var b = ev.target.closest('[data-act]');
      if (!b) return;
      var act = b.dataset.act;
      if (act === 'add-rack') { ui.armed = (ui.armed === 'add-rack') ? null : 'add-rack'; renderArmed(); return; }
      if (act === 'rotate-rack') { rotateSelectedRack(); return; }
      if (act === 'remove-rack') { removeSelectedRack(); return; }
      if (act === 'zoom-in')   { setZoom(ui.zoom * 1.25); return; }
      if (act === 'zoom-out')  { setZoom(ui.zoom / 1.25); return; }
      if (act === 'zoom-fit')  { setZoom(1); return; }
    });

    // rack pane toolbar
    els.rackPane.querySelector('.hr-toolbar').addEventListener('click', function (ev) {
      var b = ev.target.closest('[data-act]');
      if (!b) return;
      var act = b.dataset.act;
      if (act === 'rack-front') { ui.rackView = 'front'; renderRack(); markRackViewButton(); return; }
      if (act === 'rack-back')  { ui.rackView = 'back';  renderRack(); markRackViewButton(); return; }
      if (act === 'rack-zoom-in')  { setRackZoom(ui.rackZoom * 1.25); return; }
      if (act === 'rack-zoom-out') { setRackZoom(ui.rackZoom / 1.25); return; }
      if (act === 'rack-zoom-fit') { setRackZoom(1); return; }
    });

    // top-pane: click empty room to place rack (when armed); click rack to select
    els.room.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0) return;
      var rackEl = ev.target.closest('.hr-rack-tile');
      if (rackEl) {
        var id = rackEl.dataset.rackId;
        select({ kind: 'rack', rackId: id });
        // start drag (3px threshold inside startRackDrag move)
        startRackDrag(id, ev);
        return;
      }
      if (ui.armed === 'add-rack') {
        var cell = pointToCell(ev.clientX, ev.clientY);
        if (cell) {
          var res = deps.room.addRack(state, [cell.x, cell.y], 'N');
          if (res.ok) {
            select({ kind: 'rack', rackId: res.rack.id });
            ui.armed = null;
            renderArmed();
            renderRoom();
            renderRack();
            mutated();
          } else {
            toast(res.reason === 'occupied' ? 'A rack already sits here.' : 'Out of bounds.');
          }
        }
      } else {
        // click empty space clears selection
        select({ kind: 'none' });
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
        select({ kind: 'rack', rackId: ui.selection.rackId || slot.dataset.rackId });
      }
    });

    // palette drag-start
    els.paletteInner.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0) return;
      var item = ev.target.closest('.hr-palette-item');
      if (!item) return;
      startPaletteDrag(item.dataset.cid, ev);
    });

    // key handlers
    document.addEventListener('keydown', function (ev) {
      // skip if user is typing in a form
      var t = ev.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
      if (ev.key === 'r' || ev.key === 'R') { rotateSelectedRack(); return; }
      if (ev.key === 'Delete' || ev.key === 'Backspace') { removeSelected(); ev.preventDefault(); return; }
      if (ev.key === 'Escape') { cancelDrag(); ui.armed = null; renderArmed(); return; }
    });

    // window resize: refit
    window.addEventListener('resize', function () { renderRoom(); });

    // Wheel anywhere over the room view zooms (no Ctrl required).
    els.roomView.addEventListener('wheel', function (ev) {
      ev.preventDefault();
      setZoom(ui.zoom * (ev.deltaY < 0 ? 1.1 : 1 / 1.1));
    }, { passive: false });

    // Wheel on the rack-elevation pane zooms the elevation strip.
    els.rackElev.addEventListener('wheel', function (ev) {
      if (ev.shiftKey) return;   // shift+wheel falls through to normal scroll
      ev.preventDefault();
      setRackZoom(ui.rackZoom * (ev.deltaY < 0 ? 1.1 : 1 / 1.1));
    }, { passive: false });

    // Resizable dividers (horizontal split between top/bottom, vertical
    // split between rack/details). CSS reads --hr-split-v and --hr-split-h
    // from #hr-app and #hr-bot respectively.
    wireDivider(els.dividerH, 'v');
    wireDivider(els.dividerV, 'h');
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
        // horizontal split: drag changes the width of the rack pane
        var rect2 = els.botRow.getBoundingClientRect();
        var pct2 = ((ev.clientX - rect2.left) / rect2.width) * 100;
        pct2 = Math.max(15, Math.min(85, pct2));
        els.botRow.style.setProperty('--hr-split-h', pct2.toFixed(2) + '%');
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
    scheduleRecompute();
  }

  // ── palette ───────────────────────────────────────────────────────────

  function renderPalette() {
    var includeExtended = !!(NS.menu && NS.menu.extendedEnabled && NS.menu.extendedEnabled());
    var cat = deps.data.mergeCatalog(
      deps.data.BUILTIN_CATALOG,
      state.customCatalog,
      { includeExtended: includeExtended }
    );
    var groups = {};
    var locked = state.scenario && state.scenario.locked &&
                 state.scenario.locked.allowedCategories;
    for (var i = 0; i < cat.length; i++) {
      var e = cat[i];
      if (locked && locked.indexOf(e.category) < 0) continue;
      (groups[e.category] = groups[e.category] || []).push(e);
    }
    // mark custom group separately so users see them
    var customIds = {};
    if (state.customCatalog) {
      for (var c = 0; c < state.customCatalog.length; c++) customIds[state.customCatalog[c].id] = true;
    }

    var order = deps.data.CATEGORIES;
    var html = '';
    for (var k = 0; k < order.length; k++) {
      var cname = order[k];
      var entries = groups[cname];
      if (!entries || !entries.length) continue;
      html += '<div class="hr-palette-group">';
      html += '<div class="hr-palette-group-title">' + labelCategory(cname) + '</div>';
      for (var j = 0; j < entries.length; j++) {
        var ee = entries[j];
        var tag = '';
        if (customIds[ee.id]) tag = ' <span class="hr-pal-cust">custom</span>';
        else if (ee.vendor)   tag = ' <span class="hr-pal-vendor">' + esc(ee.vendor) + '</span>';
        html += '<div class="hr-palette-item" data-cid="' + esc(ee.id) + '" title="' +
                esc(describeEntry(ee)) + '">' +
                '<span class="hr-pal-u">' + ee.u + 'U</span>' +
                '<span class="hr-pal-name">' + esc(ee.name) + tag + '</span>' +
                '<span class="hr-pal-watts">' + ee.watts + 'W</span>' +
                '</div>';
      }
      html += '</div>';
    }
    if (!html) html = '<div class="hr-palette-empty">No items match this scenario filter.</div>';
    els.paletteGroups.innerHTML = html;
  }

  function labelCategory(c) {
    switch (c) {
      case 'server': return 'Servers';
      case 'switch': return 'Switches';
      case 'nas':    return 'Storage';
      case 'gpu':    return 'GPU';
      case 'ups':    return 'UPS';
      case 'pdu':    return 'PDU';
      default:       return 'Other';
    }
  }

  function describeEntry(e) {
    var parts = [
      e.u + 'U',
      '$' + (e.cost || 0).toLocaleString(),
      (e.watts || 0) + ' W',
      Math.round((e.btu != null ? e.btu : (e.watts || 0) * 3.412)) + ' BTU/hr'
    ];
    if (e.vmCapacity) parts.push(e.vmCapacity + ' VM');
    if (e.gpuCount)   parts.push(e.gpuCount + ' GPU');
    if (e.storageTB)  parts.push(e.storageTB + ' TB');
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

  // ── overhead room view ────────────────────────────────────────────────

  // Returns the cell-pixel size that fits the room into the available
  // scroll-view area, multiplied by the current zoom.
  function computeCellPx() {
    var W = state.widthTiles, H = state.heightTiles;
    if (!W || !H) return 36;
    var rect = els.roomView ? els.roomView.getBoundingClientRect() : { width: 0, height: 0 };
    var availW = Math.max(60, rect.width  - 4);     // 2 px breathing room each side
    var availH = Math.max(60, rect.height - 4);
    var fit = Math.max(1, Math.floor(Math.min(availW / W, availH / H)));
    var px = Math.round(fit * ui.zoom);
    if (px < MIN_CELL_PX) px = MIN_CELL_PX;
    if (px > MAX_CELL_PX) px = MAX_CELL_PX;
    return px;
  }

  function setZoom(z) {
    ui.zoom = Math.max(0.4, Math.min(3.0, z));
    renderRoom();
  }

  function setRackZoom(z) {
    ui.rackZoom = Math.max(0.5, Math.min(4.0, z));
    renderRack();
  }

  function sizeHeatCanvas() {
    var W = state.widthTiles, H = state.heightTiles;
    var px = computeCellPx();
    ui.cellPx = px;
    els.room.style.width  = (W * px) + 'px';
    els.room.style.height = (H * px) + 'px';
    els.heat.width  = W * px;
    els.heat.height = H * px;
    els.roomGrid.style.width  = (W * px) + 'px';
    els.roomGrid.style.height = (H * px) + 'px';
    els.roomWalls.style.width  = (W * px) + 'px';
    els.roomWalls.style.height = (H * px) + 'px';
    els.roomRacks.style.width  = (W * px) + 'px';
    els.roomRacks.style.height = (H * px) + 'px';
  }

  // Draw four walls around the room edge, with an architectural door
  // symbol cut into the south wall at center. Walls are decorative
  // (pointer-events:none); doors do not yet affect routing or constraints.
  //
  // Door symbol = door slab line opening 90° into the room (hinge at the
  // west side of the opening) + a quarter-circle swing arc.
  function renderWalls() {
    var W = state.widthTiles, H = state.heightTiles, px = ui.cellPx;
    var doorTiles = 1;                              // door is 1 tile wide
    var doorPos = Math.max(0, Math.floor(W / 2) - Math.floor(doorTiles / 2));
    var doorPxStart = doorPos * px;
    var doorPxEnd = (doorPos + doorTiles) * px;
    var doorW = doorPxEnd - doorPxStart;            // door swing radius (px)
    var totalW = W * px, totalH = H * px;

    var html = '';
    // North wall (full)
    html += '<div class="hr-wall hr-wall-n" style="left:0;top:0;width:' + totalW + 'px"></div>';
    // East wall (full)
    html += '<div class="hr-wall hr-wall-e" style="right:0;top:0;height:' + totalH + 'px"></div>';
    // West wall (full)
    html += '<div class="hr-wall hr-wall-w" style="left:0;top:0;height:' + totalH + 'px"></div>';
    // South wall split into two segments around the door opening
    if (doorPxStart > 0) {
      html += '<div class="hr-wall hr-wall-s" style="left:0;bottom:0;width:' + doorPxStart + 'px"></div>';
    }
    if (doorPxEnd < totalW) {
      html += '<div class="hr-wall hr-wall-s" style="left:' + doorPxEnd + 'px;bottom:0;width:' + (totalW - doorPxEnd) + 'px"></div>';
    }
    // Architectural door symbol: SVG sized doorW × doorW, sitting just
    // inside the room above the south-wall opening. Local coords:
    //   hinge = (0, doorW)   bottom-left
    //   door slab = vertical line from hinge up to (0, 0)
    //   swing arc = quarter circle from (0,0) to (doorW, doorW) clockwise
    var svgX = doorPxStart;
    var svgY = totalH - doorW;
    var r = doorW;
    var slab = Math.max(2, Math.floor(r * 0.10));   // door-slab thickness
    html +=
      '<svg class="hr-door-svg" title="Door" ' +
      'style="left:' + svgX + 'px;top:' + svgY + 'px;width:' + r + 'px;height:' + r + 'px" ' +
      'viewBox="0 0 ' + r + ' ' + r + '">' +
        // swing arc
        '<path d="M ' + r + ' ' + r + ' A ' + r + ' ' + r + ' 0 0 1 0 0" ' +
        'fill="none" stroke="currentColor" stroke-width="1.2" stroke-dasharray="4 3" opacity="0.7"/>' +
        // door slab (open 90° into room)
        '<rect x="0" y="0" width="' + slab + '" height="' + r + '" fill="currentColor"/>' +
        // hinge marker
        '<circle cx="' + (slab / 2) + '" cy="' + r + '" r="' + Math.max(1.5, slab * 0.8) + '" fill="currentColor"/>' +
      '</svg>';
    els.roomWalls.innerHTML = html;
  }

  function renderRoom() {
    sizeHeatCanvas();
    renderGrid();
    renderHeat();
    renderWalls();
    renderRacks();
    renderTopReadout();
  }

  function renderGrid() {
    var W = state.widthTiles, H = state.heightTiles, px = ui.cellPx;
    // simple css grid lines using background-image
    els.roomGrid.style.backgroundSize = px + 'px ' + px + 'px';
  }

  function renderHeat() {
    var ctx = els.heat.getContext('2d');
    var W = state.widthTiles, H = state.heightTiles, px = ui.cellPx;
    ctx.clearRect(0, 0, els.heat.width, els.heat.height);
    if (!ui.heatCache || !ui.heatCache.max) return;
    var f = ui.heatCache.field;
    var max = ui.heatCache.max;
    ctx.globalAlpha = 0.55;
    for (var y = 0; y < H; y++) {
      for (var x = 0; x < W; x++) {
        var t = f[y * W + x] / max;
        if (t < 0.02) continue;
        ctx.fillStyle = deps.engine.heatColor(t);
        ctx.fillRect(x * px, y * px, px, px);
      }
    }
    ctx.globalAlpha = 1;
  }

  function renderRacks() {
    var W = state.widthTiles, H = state.heightTiles, px = ui.cellPx;
    var html = '';
    var selRack = (ui.selection.kind === 'rack' || ui.selection.kind === 'device')
                  ? ui.selection.rackId : null;
    for (var i = 0; i < state.racks.length; i++) {
      var r = state.racks[i];
      var s = deps.engine.summarizeRack(r, state);
      var hasErr = s.overU || s.overWatts;
      var label = deps.room.labelFor(state, r);
      var coldSide = oppositeOf(r.orientation);
      var cls = 'hr-rack-tile' +
                (selRack === r.id ? ' hr-rack-sel' : '') +
                (hasErr ? ' hr-rack-err' : '');
      html += '<div class="' + cls + '" data-rack-id="' + r.id +
              '" style="left:' + (r.gridCell[0] * px) + 'px;top:' + (r.gridCell[1] * px) +
              'px;width:' + px + 'px;height:' + px + 'px">' +
                '<span class="hr-rack-label-overlay">' + esc(label) + '</span>' +
                '<span class="hr-cold hr-cold-' + coldSide + '"></span>' +
              '</div>';
    }
    els.roomRacks.innerHTML = html;
  }

  function renderTopReadout() {
    if (!ui.lastSummary) return;
    var s = ui.lastSummary;
    var parts = [];
    parts.push('Racks: ' + s.rackCount);
    parts.push('$ ' + Math.round(s.cost).toLocaleString());
    parts.push(Math.round(s.watts) + ' / ' + s.powerCap + ' W');
    parts.push(Math.round(s.btu) + ' / ' + s.coolingCap + ' BTU');
    if (s.vmCapacity) parts.push(s.vmCapacity + ' VM');
    if (s.gpuCount)   parts.push(s.gpuCount + ' GPU');
    if (s.storageTB)  parts.push(s.storageTB + ' TB');
    if (s.bwUpBps)    parts.push(prettyBps(s.bwUpBps) + ' uplink');
    var classes = '';
    if (s.powerHeadroom < 0 || s.coolingHeadroom < 0) classes = ' hr-readout-bad';
    els.roomReadout.className = 'hr-readout' + classes;
    els.roomReadout.textContent = parts.join('  ·  ');
  }

  function renderArmed() {
    els.roomArmed.textContent = ui.armed === 'add-rack' ? 'Click a tile to place a rack…' : '';
    els.roomView.classList.toggle('hr-room-armed', ui.armed === 'add-rack');
  }

  function pointToCell(clientX, clientY) {
    var rect = els.room.getBoundingClientRect();
    var px = ui.cellPx || 36;
    var x = Math.floor((clientX - rect.left) / px);
    var y = Math.floor((clientY - rect.top) / px);
    if (x < 0 || y < 0 || x >= state.widthTiles || y >= state.heightTiles) return null;
    return { x: x, y: y };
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
    var r = selectedRack();
    if (!r) {
      els.rackLabel.textContent = 'No rack selected';
      els.rackReadout.textContent = '';
      els.rackElev.innerHTML = '<div class="hr-rack-empty">Click a rack in the room (or use “+ Rack”) to begin.</div>';
      return;
    }
    var label = deps.room.labelFor(state, r);
    els.rackLabel.textContent = label + '  (' + r.gridCell[0] + ',' + r.gridCell[1] + ', ' + r.orientation + ')';
    var s = deps.engine.summarizeRack(r, state);
    els.rackReadout.textContent =
      s.uUsed + '/' + s.uMax + 'U  ·  ' +
      Math.round(s.watts) + '/' + s.maxWatts + ' W  ·  ' +
      Math.round(s.btu) + ' BTU  ·  $' + Math.round(s.cost).toLocaleString();
    els.rackReadout.className = 'hr-readout' + ((s.overU || s.overWatts) ? ' hr-readout-bad' : '');

    var n = r.rackUnits || 48;
    // At zoom=1 the strip fits the pane (height-wise) and uses the natural
    // ~360 px width. Zoom scales BOTH row height AND strip width so the
    // rack visibly grows/shrinks; the pane scrolls (X and/or Y) past fit.
    var paneH = Math.max(120, els.rackElev.clientHeight - 16);
    var paneW = Math.max(120, els.rackElev.clientWidth  - 16);
    var fitRowH = Math.max(MIN_ROW_PX, Math.floor(paneH / n));
    var baseW   = Math.min(360, paneW);                       // natural strip width
    var z = ui.rackZoom;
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
          var lockedBadge = sl.locked ? '<span class="hr-dev-lock" title="Locked">🔒</span>' : '';
          html += '<div class="hr-dev' + lockedCls + '" data-rack-id="' + r.id +
                  '" data-u-start="' + u + '" data-u-span="' + span + '"' +
                  ' style="--span:' + span + ';background:' + color + ';' +
                  'grid-row: span ' + span + '"' +
                  ' title="' + esc(describeEntry(e)) + (sl.locked ? ' (locked)' : '') + '">' +
                  lockedBadge +
                  '<span class="hr-dev-u">U' + (u + 1) + '-U' + (u + span) + '</span>' +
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
    html += '</div></div>';
    els.rackElev.innerHTML = html;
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
      default:       return '#506060';
    }
  }

  function markRackViewButton() {
    var bF = els.rackPane.querySelector('[data-act="rack-front"]');
    var bB = els.rackPane.querySelector('[data-act="rack-back"]');
    if (bF) bF.classList.toggle('hr-on', ui.rackView === 'front');
    if (bB) bB.classList.toggle('hr-on', ui.rackView === 'back');
  }

  // ── details pane ──────────────────────────────────────────────────────

  function renderDetails() {
    var html = '';
    if (ui.selection.kind === 'device') {
      var r = selectedRack();
      var sl = r ? r.slots[ui.selection.uStart] : null;
      var e  = sl ? deps.data.getEntry(sl.cid, state.customCatalog) : null;
      if (e) {
        var locked = !!(sl && sl.locked);
        html += '<h3 class="hr-h">' + esc(e.name) +
                (locked ? ' <span class="hr-lock-badge" title="Locked">🔒</span>' : '') +
                '</h3>';
        html += '<div class="hr-kv"><b>Category</b> ' + e.category + '</div>';
        html += '<div class="hr-kv"><b>Size</b> ' + e.u + 'U</div>';
        html += '<div class="hr-kv"><b>Cost</b> $' + (e.cost || 0).toLocaleString() + '</div>';
        html += '<div class="hr-kv"><b>Power</b> ' + (e.watts || 0) + ' W</div>';
        html += '<div class="hr-kv"><b>Heat</b> ' + Math.round((e.btu != null ? e.btu : (e.watts || 0) * 3.412)) + ' BTU/hr</div>';
        if (e.bwUpBps)    html += '<div class="hr-kv"><b>Up</b> ' + prettyBps(e.bwUpBps) + '</div>';
        if (e.bwDownBps)  html += '<div class="hr-kv"><b>Down</b> ' + prettyBps(e.bwDownBps) + '</div>';
        if (e.vmCapacity) html += '<div class="hr-kv"><b>VMs</b> ' + e.vmCapacity + '</div>';
        if (e.gpuCount)   html += '<div class="hr-kv"><b>GPUs</b> ' + e.gpuCount + '</div>';
        if (e.storageTB)  html += '<div class="hr-kv"><b>Storage</b> ' + e.storageTB + ' TB</div>';
        if (e.abilities && e.abilities.length) {
          html += '<div class="hr-kv"><b>Abilities</b> ' + e.abilities.join(', ') + '</div>';
        }
        html += '<div class="hr-actions">' +
                  '<button data-act-det="lock-device">' + (locked ? 'Unlock' : 'Lock in place') + '</button>' +
                  '<button data-act-det="remove-device"' + (locked ? ' disabled title="Unlock first"' : '') + '>Remove device</button>' +
                '</div>';
      }
    } else if (ui.selection.kind === 'rack') {
      var r2 = selectedRack();
      if (r2) {
        var s = deps.engine.summarizeRack(r2, state);
        var label = deps.room.labelFor(state, r2);
        html += '<h3 class="hr-h">Rack ' + esc(label) + '</h3>';
        html += '<div class="hr-kv"><b>Position</b> (' + r2.gridCell[0] + ', ' + r2.gridCell[1] + ')</div>';
        html += '<div class="hr-kv"><b>Orientation</b> ' + r2.orientation + ' (cold side: ' + oppositeOf(r2.orientation) + ')</div>';
        html += '<div class="hr-kv"><b>Capacity</b> ' + s.uUsed + '/' + s.uMax + 'U · ' + Math.round(s.watts) + '/' + s.maxWatts + ' W</div>';
        html += '<div class="hr-kv"><b>Heat</b> ' + Math.round(s.btu) + ' BTU/hr</div>';
        html += '<div class="hr-kv"><b>Devices</b> ' + s.deviceCount + '</div>';
        if (s.vmCapacity) html += '<div class="hr-kv"><b>VMs</b> ' + s.vmCapacity + '</div>';
        if (s.gpuCount)   html += '<div class="hr-kv"><b>GPUs</b> ' + s.gpuCount + '</div>';
        if (s.storageTB)  html += '<div class="hr-kv"><b>Storage</b> ' + s.storageTB + ' TB</div>';
        if (s.bwUpBps)    html += '<div class="hr-kv"><b>Up</b> ' + prettyBps(s.bwUpBps) + '</div>';
        html += '<h4 class="hr-h2">Edit</h4>';
        html += '<label class="hr-field">Label <input data-edit-rack="label" value="' + esc(r2.label || label) + '"></label>';
        html += '<label class="hr-field">Rack U <input type="number" min="6" max="60" data-edit-rack="rackUnits" value="' + r2.rackUnits + '"></label>';
        html += '<label class="hr-field">Max W <input type="number" min="500" step="100" data-edit-rack="maxWatts" value="' + r2.maxWatts + '"></label>';
        html += '<div class="hr-actions">' +
                '<button data-act-det="rotate-rack">Rotate (R)</button>' +
                '<button data-act-det="remove-rack">Remove rack</button>' +
                '</div>';
      }
    } else {
      // room overview
      var rs = ui.lastSummary || deps.engine.summarizeRoom(state, state);
      html += '<h3 class="hr-h">Room</h3>';
      html += '<div class="hr-kv"><b>Size</b> ' + state.widthTiles + '×' + state.heightTiles + ' tiles (' + state.tileFeet + ' ft each)</div>';
      html += '<div class="hr-kv"><b>Power</b> ' + Math.round(rs.watts) + ' / ' + rs.powerCap + ' W' +
              ' (headroom ' + Math.round(rs.powerHeadroom) + ' W)</div>';
      html += '<div class="hr-kv"><b>Cooling</b> ' + Math.round(rs.btu) + ' / ' + rs.coolingCap + ' BTU/hr' +
              ' (headroom ' + Math.round(rs.coolingHeadroom) + ')</div>';
      html += '<div class="hr-kv"><b>Cost</b> $' + Math.round(rs.cost).toLocaleString() + '</div>';
      html += '<div class="hr-kv"><b>Racks</b> ' + rs.rackCount + ' (devices: ' + rs.deviceCount + ')</div>';
      if (rs.vmCapacity) html += '<div class="hr-kv"><b>VMs</b> ' + rs.vmCapacity + '</div>';
      if (rs.gpuCount)   html += '<div class="hr-kv"><b>GPUs</b> ' + rs.gpuCount + '</div>';
      if (rs.storageTB)  html += '<div class="hr-kv"><b>Storage</b> ' + rs.storageTB + ' TB</div>';
      if (rs.bwUpBps)    html += '<div class="hr-kv"><b>Aggregate uplink</b> ' + prettyBps(rs.bwUpBps) + '</div>';

      if (state.scenario) {
        var meta = deps.scenarios.getMeta(state.scenario.id);
        if (meta) {
          html += '<h4 class="hr-h2">Scenario: ' + esc(meta.title) + '</h4>';
          html += '<p class="hr-scenario-goal">' + esc(meta.goalText) + '</p>';
          var lk = state.scenario.locked || {};
          var lockList = [];
          if (lk.budgetUsd  != null) lockList.push('budget $' + lk.budgetUsd.toLocaleString());
          if (lk.coolingBtu != null) lockList.push('cooling ' + lk.coolingBtu + ' BTU');
          if (lk.powerWatts != null) lockList.push('power ' + lk.powerWatts + ' W');
          if (lk.allowedCategories) lockList.push('categories: ' + lk.allowedCategories.join(', '));
          if (lockList.length) html += '<div class="hr-kv"><b>Locked</b> ' + lockList.join('  ·  ') + '</div>';
        }
      }

      var f = ui.lastFindings || [];
      if (f.length) {
        html += '<h4 class="hr-h2">Issues</h4>';
        html += '<ul class="hr-findings">';
        for (var fi = 0; fi < f.length; fi++) {
          html += '<li class="hr-f-' + f[fi].severity + '">' + esc(f[fi].message) + '</li>';
        }
        html += '</ul>';
      }
    }
    els.details.innerHTML = html;
    wireDetailsEvents();
  }

  function wireDetailsEvents() {
    els.details.querySelectorAll('[data-act-det]').forEach(function (b) {
      b.addEventListener('click', function () {
        var a = b.dataset.actDet;
        if (a === 'remove-device') {
          if (ui.selection.kind !== 'device') return;
          var res = deps.room.removeDevice(state, ui.selection.rackId, ui.selection.uStart);
          if (!res.ok && res.reason === 'locked') { toast('Device is locked - unlock first.'); return; }
          select({ kind: 'rack', rackId: ui.selection.rackId });
          renderRack(); renderDetails(); mutated();
        }
        if (a === 'lock-device') {
          if (ui.selection.kind !== 'device') return;
          deps.room.setDeviceLocked(state, ui.selection.rackId, ui.selection.uStart);
          renderRack(); renderDetails(); mutated();
        }
        if (a === 'rotate-rack') rotateSelectedRack();
        if (a === 'remove-rack') removeSelectedRack();
      });
    });
    els.details.querySelectorAll('[data-edit-rack]').forEach(function (input) {
      input.addEventListener('change', function () {
        if (ui.selection.kind !== 'rack') return;
        var patch = {};
        var key = input.dataset.editRack;
        if (key === 'label') patch.label = input.value.trim();
        else if (key === 'rackUnits') patch.rackUnits = parseInt(input.value, 10) || 48;
        else if (key === 'maxWatts')  patch.maxWatts  = parseInt(input.value, 10) || 10000;
        deps.room.editRack(state, ui.selection.rackId, patch);
        renderRacks(); renderRack(); renderDetails(); mutated();
      });
    });
  }

  // ── selection & actions ───────────────────────────────────────────────

  function select(sel) {
    ui.selection = sel || { kind: 'none' };
    renderRacks(); renderRack(); renderDetails();
  }

  function rotateSelectedRack() {
    if (ui.selection.kind === 'none') return;
    var id = ui.selection.rackId;
    if (!id) return;
    var res = deps.room.rotateRack(state, id);
    if (res.ok) { renderRacks(); renderDetails(); mutated(); }
  }

  function removeSelectedRack() {
    if (ui.selection.kind === 'none' || !ui.selection.rackId) return;
    if (!window.confirm('Remove this rack and all its equipment?')) return;
    deps.room.removeRack(state, ui.selection.rackId);
    select({ kind: 'none' });
    renderRoom(); renderRack(); renderDetails(); mutated();
  }

  function removeSelected() {
    if (ui.selection.kind === 'device') {
      var res = deps.room.removeDevice(state, ui.selection.rackId, ui.selection.uStart);
      if (!res.ok && res.reason === 'locked') { toast('Device is locked - unlock first.'); return; }
      select({ kind: 'rack', rackId: ui.selection.rackId });
      renderRack(); renderDetails(); mutated();
    } else if (ui.selection.kind === 'rack') {
      removeSelectedRack();
    }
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

  function startDeviceDrag(rackId, uStart, ev) {
    var r = deps.room.findRack(state, rackId);
    if (!r) return;
    var sl = r.slots[uStart];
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
    var r = deps.room.findRack(state, rackId);
    if (!r) return;
    ui.drag = { kind: 'rack', rackId: rackId, startX: ev.clientX, startY: ev.clientY, moved: false };
    document.addEventListener('pointermove', onDragMove);
    document.addEventListener('pointerup',   onDragEnd, { once: true });
    document.addEventListener('pointercancel', cancelDrag, { once: true });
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
    if (ui.drag.kind === 'rack' || ui.drag.kind === 'device') {
      if (!ui.drag.moved && dx < 4 && dy < 4) return;  // click threshold
      ui.drag.moved = true;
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
      // top-pane drag: highlight target cell
      var cell = pointToCell(ev.clientX, ev.clientY);
      if (cell) previewRackCell(cell.x, cell.y);
    }
  }

  function clearHighlights() {
    var slots = document.querySelectorAll('.hr-slot.hr-slot-hi, .hr-slot.hr-slot-bad, .hr-dev.hr-dev-hi');
    for (var i = 0; i < slots.length; i++) slots[i].classList.remove('hr-slot-hi', 'hr-slot-bad', 'hr-dev-hi');
    var cells = document.querySelectorAll('.hr-cell-hi, .hr-cell-bad');
    for (var j = 0; j < cells.length; j++) cells[j].classList.remove('hr-cell-hi', 'hr-cell-bad');
  }

  function previewSlot(rackId, uStart, span) {
    var r = deps.room.findRack(state, rackId);
    if (!r) return;
    // Ignore the source device itself when checking overlap, but only when
    // dragging within the same rack - across racks, the source slot is not
    // even in `r.slots`, so this is harmless when null.
    var exceptId = null;
    if (ui.drag && ui.drag.kind === 'device' && ui.drag.fromRackId === rackId) {
      exceptId = ui.drag.deviceId;
    }
    NS._currentCustomCatalog = state.customCatalog;
    var free = deps.room.slotsFree(r, uStart, span, exceptId);
    for (var i = uStart; i < uStart + span; i++) {
      var sl = els.rackElev.querySelector('.hr-slot[data-u="' + i + '"], .hr-dev[data-u-start="' + i + '"]');
      if (sl) sl.classList.add(free ? 'hr-slot-hi' : 'hr-slot-bad');
    }
  }

  function previewRackCell(x, y) {
    // Indicate via a transient outline on the racks layer
    var ghost = document.createElement('div');
    // not used currently; we just rely on the live drag visual.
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
          toast('Could not place device.');
        }
      }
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
        }
      }
    } else if (d.kind === 'rack') {
      if (d.moved) {
        var cell = pointToCell(ev.clientX, ev.clientY);
        if (cell) {
          var mr = deps.room.moveRack(state, d.rackId, [cell.x, cell.y]);
          if (mr.ok) { renderRoom(); mutated(); }
          else if (mr.reason === 'occupied') toast('That tile is taken.');
        }
      }
    }
    finishDrag();
  }

  function cancelDrag() { finishDrag(); }

  function finishDrag() {
    if (ui.drag && ui.drag.ghost && ui.drag.ghost.parentNode) {
      ui.drag.ghost.parentNode.removeChild(ui.drag.ghost);
    }
    ui.drag = null;
    document.removeEventListener('pointermove', onDragMove);
    clearHighlights();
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

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  NS.ui = {
    mount: mount,
    setState: setState,
    getState: getState,
    onChange: onChange,
    scheduleRecompute: scheduleRecompute,
    toast: toast
  };
})(window.Hotrack = window.Hotrack || {});
