/*
 * Hotrack hamburger menu: theme, hi-vis, the header's Scenarios dropdown and
 * Layer pull-down, modals, dispatch.
 *
 * Patterned on subatlas/src/menu.js. User UI prefs (theme, hi-vis,
 * hide-notes, Extended, the palette layout) persist to localStorage and
 * are sticky across reloads on every browser, a Firefox ctrl+shift+r
 * included (UI37: Firefox no longer resets any of them), so only
 * "Clear All Local Data" removes them. location.hash is never touched.
 */
(function (NS) {
  'use strict';

  function $(id) { return document.getElementById(id); }

  // ── theme (light / dark / auto) ──────────────────────────────────────

  var TH_KEY = 'hotrack.theme';
  var HV_KEY = 'hotrack.hivis';
  var XC_KEY = 'hotrack.catalogExt';
  var THEMES = ['auto', 'light', 'dark'];
  var LABELS = { auto: 'Auto', dark: 'Dark', light: 'Light' };
  // ENE-style three-state cycle: Auto → Dark → Light → Auto.
  var NEXT   = { auto: 'dark', dark: 'light', light: 'auto' };
  // Light is the default (user 2026-10-09); a stored choice still wins.
  var DEFAULT_THEME = 'light';
  var currentTheme = DEFAULT_THEME;

  function refreshDarkBadge() {
    var el = document.querySelector('[data-role="hr-dark-state"]');
    if (el) el.textContent = LABELS[currentTheme] || LABELS[DEFAULT_THEME];
  }
  function applyTheme(mode) {
    if (THEMES.indexOf(mode) < 0) mode = DEFAULT_THEME;
    currentTheme = mode;
    document.documentElement.dataset.theme = mode;
    refreshDarkBadge();
  }
  function initTheme() {
    var p = null;
    try { p = localStorage.getItem(TH_KEY); } catch (e) {}
    applyTheme(THEMES.indexOf(p) >= 0 ? p : DEFAULT_THEME);
  }
  function setTheme(mode) {
    applyTheme(mode);
    try { localStorage.setItem(TH_KEY, mode); } catch (e) {}
  }
  function cycleTheme() { setTheme(NEXT[currentTheme] || DEFAULT_THEME); }

  function applyHiVis(on) {
    document.documentElement.classList.toggle('hr-hivis', on);
    var st = document.querySelector('[data-role="hr-hivis-state"]');
    if (st) { st.textContent = on ? 'On' : 'Off'; st.classList.toggle('is-off', !on); }
  }
  function initHiVis() {
    var v = null;
    try { v = localStorage.getItem(HV_KEY); } catch (e) {}
    applyHiVis(v === '1');
  }
  function toggleHiVis() {
    var on = !document.documentElement.classList.contains('hr-hivis');
    applyHiVis(on);
    try { localStorage.setItem(HV_KEY, on ? '1' : '0'); } catch (e) {}
  }

  // ── Hide Notes (suppress the scenario notes auto-popup) ──────────────
  // Sticky across ALL reloads, including a Firefox ctrl+shift+r, so only
  // "Clear All Local Data" removes it.

  var HN_KEY = 'hotrack.hideNotes';
  var hideNotesOn = false;
  function hideNotesEnabled() { return hideNotesOn; }
  function applyHideNotes(on) {
    hideNotesOn = !!on;
    var st = document.querySelector('[data-role="hr-hidenotes-state"]');
    if (st) { st.textContent = hideNotesOn ? 'On' : 'Off'; st.classList.toggle('is-off', !hideNotesOn); }
  }
  function initHideNotes() {
    var v = null;
    try { v = localStorage.getItem(HN_KEY); } catch (e) {}
    applyHideNotes(v === '1');
  }
  function toggleHideNotes() {
    applyHideNotes(!hideNotesOn);
    try { localStorage.setItem(HN_KEY, hideNotesOn ? '1' : '0'); } catch (e) {}
  }

  // ── Show KPIs (operational/derived readout tokens) ───────────────────
  // The top-bar readout's KPI tokens - power $/mo, ISP $/mo, power-cut
  // resilience, 3yr TCO, PUE - are OFF by default to keep the bar short;
  // turning this on adds them back. Sticky like hideNotes: survives a
  // Firefox ctrl+shift+r, removed only by "Clear All Local Data". The UI
  // reads kpisEnabled() in renderTopReadout.
  var KP_KEY = 'hotrack.showKpis';
  var showKpisOn = false;
  function kpisEnabled() { return showKpisOn; }
  function applyShowKpis(on) {
    showKpisOn = !!on;
    var st = document.querySelector('[data-role="hr-showkpis-state"]');
    if (st) { st.textContent = showKpisOn ? 'On' : 'Off'; st.classList.toggle('is-off', !showKpisOn); }
    // Re-render the readout so tokens appear/disappear immediately.
    if (NS.ui && NS.ui.refreshReadout) NS.ui.refreshReadout();
  }
  function initShowKpis() {
    var v = null;
    try { v = localStorage.getItem(KP_KEY); } catch (e) {}
    applyShowKpis(v === '1');
  }
  function toggleShowKpis() {
    applyShowKpis(!showKpisOn);
    try { localStorage.setItem(KP_KEY, showKpisOn ? '1' : '0'); } catch (e) {}
  }

  // ── Extended Catalog (vendor-specific entries) ───────────────────────
  // UI30: on by default; only a saved '0' (the user turned it off) starts
  // it off, so clearing the key (Clear All Local Data) turns it back on.
  // Sticky across reloads on every browser (UI37).

  var extendedOn = true;
  function extendedEnabled() { return extendedOn; }
  // UI33: the tooltip says what a click will do, so it follows the state.
  function extendedTitle(on) {
    return on ? 'Hide the vendor catalog (Dell, HPE, Cisco, NVIDIA, APC and more)'
              : 'Show the vendor catalog (Dell, HPE, Cisco, NVIDIA, APC and more)';
  }
  function refreshExtendedBadge() {
    // The toggle now lives in the palette header. Both the badge text
    // and the parent's on-class are updated so CSS can style "on" state.
    var el = document.querySelector('[data-role="hr-extcat-state"]');
    if (el) el.textContent = extendedOn ? 'On' : 'Off';
    var b = document.querySelector('[data-act="toggle-extended-cat"]');
    if (b) {
      b.classList.toggle('on', extendedOn);
      b.setAttribute('aria-pressed', extendedOn ? 'true' : 'false');
      b.title = extendedTitle(extendedOn);
    }
  }
  function applyExtended(on) {
    extendedOn = !!on;
    refreshExtendedBadge();
    // Re-render the palette so newly-visible or newly-hidden items
    // appear/disappear immediately.
    if (NS.ui && NS.ui.scheduleRecompute) {
      // setState would clobber selection; just trigger a redraw via a
      // no-op state swap.
      var s = NS.ui.getState();
      if (s) NS.ui.setState(s);
    }
  }
  function initExtended() {
    var v = null;
    try { v = localStorage.getItem(XC_KEY); } catch (e) {}
    applyExtended(v !== '0');
  }
  function toggleExtended() {
    applyExtended(!extendedOn);
    try { localStorage.setItem(XC_KEY, extendedOn ? '1' : '0'); } catch (e) {}
  }

  // ── menu open/close ──────────────────────────────────────────────────

  function menuOpen(on) {
    var m = $('hr-menu');
    var b = $('hr-menu-btn');
    if (!m) return;
    if (on) { closeScenLibPopup(); closeLayerPopup(); }   // one header menu open at a time
    m.classList.toggle('open', on);
    b.setAttribute('aria-expanded', on ? 'true' : 'false');
    if (!on) {
      // Close any open flyouts so they don't flash open on next show.
      var fl = m.querySelectorAll('.hr-flyout.open');
      for (var i = 0; i < fl.length; i++) fl[i].classList.remove('open');
      restoreLibraryToGroup();
    }
    fitMenu();
  }

  // When the user picks "Library" inside the Scenarios group,
  // we hide the Scenarios group flyout entirely and re-anchor the
  // Library category flyout to the SAME slot the group occupied (one
  // level up in the DOM) so only one flyout is visible at a time.
  // The External flyout body rides alongside Library (same DOM level)
  // so it can later swap places via class toggles with no extra moves.
  // Toggling Library off, clicking Scenarios ▸ again, or closing the
  // menu restores the group view.
  var libraryDetached = false;
  var externalActive  = false;          // External pane shown instead of Library

  function detachLibraryFromGroup() {
    if (libraryDetached) return;
    var grp = $('hr-scenariosgroup');
    var sub = $('hr-scenariossub');
    var ext = $('hr-scenariossub-external');
    if (!grp || !sub || !grp.parentNode) return;
    grp.parentNode.appendChild(sub);                  // move Library out to the outer host
    if (ext) grp.parentNode.appendChild(ext);         // External rides alongside, shares the anchor
    grp.classList.add('hr-flyout-replaced');          // hide the group via CSS
    libraryDetached = true;
  }
  function restoreLibraryToGroup() {
    if (!libraryDetached) return;
    deactivateExternal();                             // collapse External if it was on top
    var grp = $('hr-scenariosgroup');
    var sub = $('hr-scenariossub');
    var ext = $('hr-scenariossub-external');
    if (!grp || !sub) { libraryDetached = false; return; }
    var innerHost = grp.querySelector('.hr-menu-flyout-host');
    if (innerHost) {
      innerHost.appendChild(sub);
      if (ext) innerHost.appendChild(ext);
    }
    sub.classList.remove('open');
    grp.classList.remove('hr-flyout-replaced');
    libraryDetached = false;
  }

  // External pane swap: same anchor as Library, just toggle which one
  // is `.open` and which is `.hr-flyout-replaced`.
  function activateExternal() {
    if (externalActive) return;
    var sub = $('hr-scenariossub');
    var ext = $('hr-scenariossub-external');
    if (!sub || !ext) return;
    sub.classList.remove('open');
    sub.classList.add('hr-flyout-replaced');
    ext.classList.remove('hr-flyout-replaced');
    ext.classList.add('open');
    externalActive = true;
  }
  function deactivateExternal() {
    if (!externalActive) return;
    var sub = $('hr-scenariossub');
    var ext = $('hr-scenariossub-external');
    if (ext) {
      ext.classList.remove('open');
      ext.classList.remove('hr-flyout-replaced');
    }
    if (sub) {
      sub.classList.remove('hr-flyout-replaced');
      sub.classList.add('open');
    }
    externalActive = false;
  }
  function menuToggle() { menuOpen(!$('hr-menu').classList.contains('open')); }

  // Generic flyout-body builder: takes a filtered scenario list and a
  // suffix used to namespace the per-category sub-flyout ids + actions.
  // Suffix '' produces the built-in Library hosts (`scenariocat-Foo` /
  // `hr-scenariossub-Foo`); suffix 'ext-' produces the External pane
  // (`scenariocat-ext-Foo` / `hr-scenariossub-ext-Foo`).
  function buildScenarioFlyoutBody(scenarios, suffix) {
    var order = (NS.scenarios && NS.scenarios.CATEGORY_ORDER) ||
                ['Templates', 'Introductory', 'Basic', 'Advanced', 'Complex'];
    var groups = {};
    for (var i = 0; i < scenarios.length; i++) {
      var s = scenarios[i];
      var c = s.category || 'Other';
      (groups[c] = groups[c] || []).push(s);
    }
    var cats = order.slice();
    for (var k in groups) {
      if (Object.prototype.hasOwnProperty.call(groups, k) && cats.indexOf(k) < 0) {
        cats.push(k);
      }
    }
    var html = '';
    for (var j = 0; j < cats.length; j++) {
      var cat = cats[j];
      var list = groups[cat] || [];
      var empty = list.length === 0;
      html += '<div class="hr-menu-flyout-host hr-scenario-cat-host">';
      html += '<a href="#" data-act="scenariocat-' + suffix + esc(cat) + '"' +
              (empty ? ' aria-disabled="true"' : '') + '>' +
              esc(cat) + '</a>';
      html += '<div id="hr-scenariossub-' + suffix + esc(cat) + '" ' +
              'class="hr-flyout hr-scenario-cat-sub" role="menu">';
      if (empty) {
        html += '<div class="hr-scenario-empty">No scenarios yet.</div>';
      } else {
        for (var n = 0; n < list.length; n++) {
          var meta = list[n];
          html += '<a href="#" class="hr-scenario-item" ' +
                  'data-act="scenario-' + meta.name + '" ' +
                  'title="' + esc(meta.notes || '') + '">' +
                  '<div class="hr-scenario-title">' +
                  esc(NS.scenarios.titleFor(meta)) + '</div>' +
                  '<div class="hr-scenario-desc">' +
                  esc(meta.description || '') + '</div>' +
                  '</a>';
        }
      }
      html += '</div></div>';
    }
    return html;
  }

  // Library flyout = an "External ▸" entry at the top (only when
  // external scenarios are present) followed by the built-in scenarios
  // in their 5 categories. Clicking External swaps the Library body
  // out for the External body (same anchor; the External flyout is a
  // sibling DOM node).
  function buildScenarioFlyoutHtml() {
    var lib = NS.scenarios && NS.scenarios.LIBRARY ? NS.scenarios.LIBRARY : [];
    var builtin  = lib.filter(function (s) { return !s.external; });
    var external = lib.filter(function (s) { return s.external; });
    var html = '';
    if (external.length) {
      html += '<a href="#" class="hr-scenario-external-link" data-act="external-library">' +
              'External ▸</a>';
    }
    html += buildScenarioFlyoutBody(builtin, '');
    return html;
  }

  // External flyout body: same 5-category structure as Library, with
  // a header label at the top so users see where they are after the
  // pane swap. Populated from externally loaded entries only.
  function buildExternalFlyoutHtml() {
    var lib = NS.scenarios && NS.scenarios.LIBRARY ? NS.scenarios.LIBRARY : [];
    var external = lib.filter(function (s) { return s.external; });
    if (!external.length) return '';
    return '<div class="hr-external-header">External</div>' +
           buildScenarioFlyoutBody(external, 'ext-');
  }

  // Close every per-category sub-flyout. Called when the top-level
  // Scenario library flyout closes or when the user picks a scenario.
  function closeScenarioSubFlyouts() {
    var subs = document.querySelectorAll('.hr-scenario-cat-sub');
    for (var i = 0; i < subs.length; i++) subs[i].classList.remove('open');
    var hosts = document.querySelectorAll('.hr-scenario-cat-host > a');
    for (var k = 0; k < hosts.length; k++) hosts[k].setAttribute('aria-expanded', 'false');
  }

  function refreshScenarioFlyout() {
    var el = $('hr-scenariossub');
    if (el) el.innerHTML = buildScenarioFlyoutHtml();
    var ext = $('hr-scenariossub-external');
    if (ext) ext.innerHTML = buildExternalFlyoutHtml();
    refreshScenLibPopup();
  }

  // Header "Scenarios" dropdown: one row per (non-empty) category;
  // hovering a category opens a flyout (to the left, since the button
  // hugs the header's right edge) listing that category's scenarios.
  // Each scenario loads via the same scenario-<name> action the main
  // menu uses. Rebuilt whenever the library changes (e.g. a CSV loads).
  function buildScenLibPopupHtml() {
    var lib = NS.scenarios && NS.scenarios.LIBRARY ? NS.scenarios.LIBRARY : [];
    var order = (NS.scenarios && NS.scenarios.CATEGORY_ORDER) ||
                ['Templates', 'Introductory', 'Basic', 'Advanced', 'Complex'];
    var groups = {};
    for (var i = 0; i < lib.length; i++) {
      var c = lib[i].category || 'Other';
      (groups[c] = groups[c] || []).push(lib[i]);
    }
    var cats = order.slice();
    for (var k in groups) {
      if (Object.prototype.hasOwnProperty.call(groups, k) && cats.indexOf(k) < 0) cats.push(k);
    }
    var html = '';
    for (var j = 0; j < cats.length; j++) {
      var cat = cats[j];
      var list = groups[cat] || [];
      if (!list.length) continue;
      html += '<div class="hr-scenlib-cat-host">' +
                '<a href="#" class="hr-scenlib-cat-row" aria-haspopup="true">' + esc(cat) + '</a>' +
                '<div class="hr-scenlib-flyout" role="menu">';
      for (var n = 0; n < list.length; n++) {
        var meta = list[n];
        html += '<a href="#" class="hr-scenlib-item" data-act="scenario-' + meta.name + '" ' +
                'title="' + esc(meta.notes || '') + '">' +
                  '<div class="hr-scenlib-title">' + esc(NS.scenarios.titleFor(meta)) + '</div>' +
                  '<div class="hr-scenlib-desc">' + esc(meta.description || '') + '</div>' +
                '</a>';
      }
      html += '</div></div>';
    }
    if (!html) html = '<div class="hr-scenlib-empty">No scenarios yet.</div>';
    return html;
  }

  function refreshScenLibPopup() {
    var pop = $('hr-scenlib-popup');
    if (pop) pop.innerHTML = buildScenLibPopupHtml();
  }

  function closeScenLibPopup() {
    var pop = $('hr-scenlib-popup');
    var btn = $('hr-scenlib-btn');
    if (pop) pop.hidden = true;
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  // UI39: the header's Layer pull-down, built fresh on each open so the
  // layer showing is the one checked. Each row carries its layer's badge
  // color.
  function buildLayerPopupHtml() {
    var list = (NS.ui && NS.ui.layerList) ? NS.ui.layerList() : [];
    var html = '';
    for (var i = 0; i < list.length; i++) {
      var L = list[i];
      html += '<a href="#" class="hr-layer-item' + (L.current ? ' hr-layer-item-on' : '') + '" ' +
              'role="menuitemradio" aria-checked="' + (L.current ? 'true' : 'false') + '" ' +
              'data-act="setlayer-' + L.key + '">' +
                '<span class="hr-layer-swatch" data-layer="' + L.key + '"></span>' +
                '<span class="hr-layer-text"><span class="hr-layer-name">' + esc(L.name) + '</span>' +
                '<span class="hr-layer-desc">' + esc(L.desc) + '</span></span>' +
                '<span class="hr-layer-check">' + (L.current ? '&#10003;' : '') + '</span>' +
              '</a>';
    }
    return html;
  }

  function closeLayerPopup() {
    var pop = $('hr-layer-popup');
    var btn = $('hr-layer-arrow');
    if (pop) pop.hidden = true;
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  // UI31: keep a menu flyout inside the window. A flyout opens level with
  // its row, so a long list from a low row (SCHN 011) ran off the bottom of
  // the screen. A flyout with no flyouts inside it is capped at the
  // window's height (it scrolls past that; capping one that holds flyouts
  // would clip them); then any flyout is lifted until its bottom clears the
  // window, but never above the window's top.
  var FLY_MARGIN = 8;
  function fitFlyout(fly) {
    if (!fly) return;
    fly.style.top = '';
    fly.style.maxHeight = '';
    fly.style.overflowY = '';
    fly.style.position = '';
    fly.style.right = '';
    // UI32: while the menu itself scrolls, its overflow would clip a flyout
    // placed beside it, so the flyout is fixed to the window instead, in
    // the same spot: 6px left of its row, its top 6px above the row's.
    var menu = $('hr-menu');
    var host = fly.parentElement;
    if (menu && menu.classList.contains('hr-menu-scroll') && host && menu.contains(fly)) {
      var hr = host.getBoundingClientRect();
      fly.style.position = 'fixed';
      fly.style.right = (document.documentElement.clientWidth - hr.left + 6) + 'px';
      fly.style.top = (hr.top - 6) + 'px';
    }
    var r = fly.getBoundingClientRect();
    if (!r.height) return;                                   // not showing
    var avail = window.innerHeight - 2 * FLY_MARGIN;
    var leaf = !fly.querySelector('.hr-flyout, .hr-scenlib-flyout');
    if (leaf && r.height > avail) {
      var cs = getComputedStyle(fly);
      var chrome = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth) +
                   parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
      fly.style.maxHeight = Math.max(80, avail - (cs.boxSizing === 'border-box' ? 0 : chrome)) + 'px';
      fly.style.overflowY = 'auto';
      r = fly.getBoundingClientRect();
    }
    var lift = Math.min(r.bottom - (window.innerHeight - FLY_MARGIN), r.top - FLY_MARGIN);
    if (lift > 0) fly.style.top = ((parseFloat(getComputedStyle(fly).top) || 0) - lift) + 'px';
  }

  // UI32: in a short window the menu's own list ran off the bottom. Cap it
  // at the window less FLY_MARGIN and let it scroll; fitFlyout then fixes
  // its flyouts to the window so the scrolling box doesn't clip them, and
  // a scroll or a resize moves any open flyout along with its row.
  function fitMenu() {
    var m = $('hr-menu');
    if (!m) return;
    m.style.maxHeight = '';
    m.style.overflowY = '';
    m.classList.remove('hr-menu-scroll');
    if (m.classList.contains('open')) {
      var r = m.getBoundingClientRect();
      var avail = window.innerHeight - FLY_MARGIN - r.top;
      if (r.height > avail) {
        var cs = getComputedStyle(m);
        var chrome = cs.boxSizing === 'border-box' ? 0 :
          parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth) +
          parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
        m.style.maxHeight = Math.max(120, avail - chrome) + 'px';
        m.style.overflowY = 'auto';
        m.classList.add('hr-menu-scroll');
      }
    }
    refitOpenFlyouts();
  }
  function refitOpenFlyouts() {
    var m = $('hr-menu');
    if (!m) return;
    var fl = m.querySelectorAll('.hr-flyout.open');
    for (var i = 0; i < fl.length; i++) fitFlyout(fl[i]);
  }

  function buildMenu() {
    var m = $('hr-menu');
    if (!m) return;
    var scenarioItems = buildScenarioFlyoutHtml();
    m.innerHTML = '' +
      '<a href="#" data-act="new">New Build</a>' +
      '<a href="#" data-act="gen-code">Generate URL/Load State</a>' +
      '<div class="hr-menu-flyout-host">' +
        '<a href="#" data-act="scenariosgroup">Scenarios ▸</a>' +
        '<div id="hr-scenariosgroup" class="hr-flyout" role="menu">' +
          '<a href="#" data-act="load-scenario">Load Scenario</a>' +
          '<a href="#" data-act="scenario-builder">Scenario Builder</a>' +
          '<div class="hr-menu-flyout-host">' +
            '<a href="#" data-act="scenariosmenu">Library ▸</a>' +
            '<div id="hr-scenariossub" class="hr-flyout" role="menu">' + scenarioItems + '</div>' +
            '<div id="hr-scenariossub-external" class="hr-flyout" role="menu">' +
              buildExternalFlyoutHtml() +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<a href="#" data-act="threed-view">3D View</a>' +
      '<a href="#" data-act="tco-report">TCO Report</a>' +
      '<a href="#" data-act="power-runtime">Power Report</a>' +
      '<a href="#" data-act="cycle-dark-mode" title="Light / Dark / Auto (follow OS)">' +
        '<span>Dark Mode</span>' +
        '<span class="hr-menu-state" data-role="hr-dark-state">Light</span>' +
      '</a>' +
      '<div class="hr-menu-flyout-host">' +
        '<a href="#" data-act="settingsmenu">Settings ▸</a>' +
        '<div id="hr-settingssub" class="hr-flyout" role="menu">' +
          '<a href="#" data-act="hivis">' +
            '<span>High-Visibility Mode</span>' +
            '<span class="hr-menu-state" data-role="hr-hivis-state">Off</span>' +
          '</a>' +
          '<a href="#" data-act="hide-notes">' +
            '<span>Hide Notes</span>' +
            '<span class="hr-menu-state" data-role="hr-hidenotes-state">Off</span>' +
          '</a>' +
          '<a href="#" data-act="show-kpis" title="Add the operational KPI tokens (power $/mo, ISP $/mo, power-cut resilience, 3-year TCO, PUE) to the top-bar readout. Off keeps the bar short.">' +
            '<span>Show KPIs</span>' +
            '<span class="hr-menu-state is-off" data-role="hr-showkpis-state">Off</span>' +
          '</a>' +
          '<a href="#" data-act="view-only" title="Read-only mode for grading: drag/drop disabled, palette hidden, no edits. Add ?view to a share URL to open it read-only.">' +
            '<span>View-Only Mode</span>' +
            '<span class="hr-menu-state is-off" data-role="hr-viewonly-state">Off</span>' +
          '</a>' +
          '<a href="#" class="hr-menu-danger" data-act="clear-local">Clear All Local Data</a>' +
        '</div>' +
      '</div>' +
      '<div class="hr-menu-flyout-host">' +
        '<a href="#" data-act="editmenu">Undo/Redo ▸</a>' +
        '<div id="hr-editsub" class="hr-flyout" role="menu">' +
          '<a href="#" data-act="undo" title="Undo (Ctrl+Z)">' +
            '<span>Undo</span><span class="hr-menu-key">Ctrl+Z</span>' +
          '</a>' +
          '<a href="#" data-act="redo" title="Redo (Ctrl+Y)">' +
            '<span>Redo</span><span class="hr-menu-key">Ctrl+Y</span>' +
          '</a>' +
        '</div>' +
      '</div>' +
      '<a href="#" data-act="getting-started">Getting Started</a>' +
      '<div class="hr-menu-flyout-host">' +
        '<a href="#" data-act="moremenu">More ▸</a>' +
        '<div id="hr-moresub" class="hr-flyout" role="menu">' +
          '<a href="docs/index.html" target="_blank" rel="noopener">Docs</a>' +
          '<a href="#" data-act="about">About</a>' +
        '</div>' +
      '</div>';
  }

  // ── modal ────────────────────────────────────────────────────────────

  function showModal(html, fullscreen) {
    var m = $('hr-modal');
    var body = $('hr-modal-body');
    body.innerHTML = html;
    m.classList.toggle('hr-modal-full', !!fullscreen);   // full-screen overlay (e.g. TCO report)
    m.hidden = false;
  }
  function closeModal() {
    var m = $('hr-modal');
    if (m) { m.hidden = true; m.classList.remove('hr-modal-full'); }
  }

  // ── E5: TCO report modal (capex + multi-year opex, with charts) ──────────
  function showTcoModal(years) {
    menuOpen(false);
    var st = NS.ui.getState();
    showModal(tcoModalHtml(NS.engine.tco(st, st, years > 0 ? years : 3), st), true);   // full-screen
  }
  function tcoUsd(n) { return '$' + Math.round(n || 0).toLocaleString(); }

  // Cumulative cost-over-time chart: a flat capex band + a growing opex wedge
  // (top edge = the running total), with the capex/opex crossover year marked.
  function tcoCumChart(t) {
    var W = 540, H = 240, padL = 70, padR = 18, padT = 18, padB = 30;
    var plotW = W - padL - padR, plotH = H - padT - padB, maxY = Math.max(t.total, 1), yrs = t.years;
    function xOf(y) { return padL + (yrs > 0 ? y / yrs : 0) * plotW; }
    function yOf(v) { return padT + plotH - (v / maxY) * plotH; }
    var capexY = yOf(t.capex), baseY = yOf(0), totalY = yOf(t.total), rightX = xOf(yrs);
    var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" class="hr-tco-chart" role="img" aria-label="Cumulative cost over ' + yrs + ' years">';
    for (var g = 0; g <= 4; g++) {
      var gv = maxY * g / 4, gy = yOf(gv);
      s += '<line x1="' + padL + '" y1="' + gy.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + gy.toFixed(1) + '" class="hr-tco-gridline"/>';
      s += '<text x="' + (padL - 6) + '" y="' + (gy + 3).toFixed(1) + '" class="hr-tco-axlbl" text-anchor="end">' + tcoUsd(gv) + '</text>';
    }
    s += '<rect x="' + padL + '" y="' + capexY.toFixed(1) + '" width="' + plotW + '" height="' + (baseY - capexY).toFixed(1) + '" class="hr-tco-capex-area"/>';
    s += '<polygon points="' + padL + ',' + capexY.toFixed(1) + ' ' + rightX.toFixed(1) + ',' + totalY.toFixed(1) + ' ' + rightX.toFixed(1) + ',' + capexY.toFixed(1) + '" class="hr-tco-opex-area"/>';
    s += '<line x1="' + padL + '" y1="' + capexY.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + capexY.toFixed(1) + '" class="hr-tco-capex-line"/>';
    s += '<line x1="' + padL + '" y1="' + capexY.toFixed(1) + '" x2="' + rightX.toFixed(1) + '" y2="' + totalY.toFixed(1) + '" class="hr-tco-total-line"/>';
    for (var y = 0; y <= yrs; y++) {
      var px = xOf(y), py = yOf(t.capex + y * t.opexPerYear);
      s += '<circle cx="' + px.toFixed(1) + '" cy="' + py.toFixed(1) + '" r="2.6" class="hr-tco-dot"/>';
      s += '<text x="' + px.toFixed(1) + '" y="' + (H - 11) + '" class="hr-tco-axlbl" text-anchor="middle">' + y + '</text>';
    }
    s += '<text x="' + (padL + plotW / 2) + '" y="' + (H - 1) + '" class="hr-tco-axttl" text-anchor="middle">Years</text>';
    if (isFinite(t.crossoverYears) && t.crossoverYears > 0 && t.crossoverYears <= yrs) {
      var cx = xOf(t.crossoverYears);
      s += '<line x1="' + cx.toFixed(1) + '" y1="' + padT + '" x2="' + cx.toFixed(1) + '" y2="' + baseY.toFixed(1) + '" class="hr-tco-cross"/>';
      s += '<text x="' + (cx + 4).toFixed(1) + '" y="' + (padT + 11) + '" class="hr-tco-crosslbl">opex = capex</text>';
    }
    return s + '</svg>';
  }

  // Horizontal stacked bar (capex + N-year power + N-year ISP) + a legend.
  function tcoCompBar(t) {
    var total = Math.max(t.total, 1);
    function seg(cls, val) { var f = val / total; return f > 0 ? '<div class="' + cls + '" style="width:' + (f * 100).toFixed(2) + '%"></div>' : ''; }
    function lg(cls, label, val) { return '<span class="hr-tco-legend"><i class="' + cls + '"></i>' + label + ' ' + tcoUsd(val) + ' (' + Math.round(val / total * 100) + '%)</span>'; }
    var leaseN = (t.opex.lease || 0) * t.years;   // E12: leased equipment over the horizon
    return '<div class="hr-tco-bar">' + seg('hr-tco-seg-capex', t.capex) + seg('hr-tco-seg-lease', leaseN) + seg('hr-tco-seg-power', t.opex.power * t.years) + seg('hr-tco-seg-isp', t.opex.isp * t.years) + '</div>' +
      '<div class="hr-tco-legends">' + lg('hr-tco-seg-capex', 'Capex', t.capex) +
      (leaseN > 0 ? lg('hr-tco-seg-lease', 'Lease ' + t.years + 'yr', leaseN) : '') +
      lg('hr-tco-seg-power', 'Power ' + t.years + 'yr', t.opex.power * t.years) +
      lg('hr-tco-seg-isp', 'ISP ' + t.years + 'yr', t.opex.isp * t.years) + '</div>';
  }

  function tcoTable(t) {
    var rows = '';
    for (var y = 0; y <= t.years; y++) {
      rows += '<tr><td>' + y + '</td><td>' + (y === 0 ? 'build' : tcoUsd(t.opexPerYear)) + '</td><td>' + tcoUsd(t.capex + y * t.opexPerYear) + '</td></tr>';
    }
    return '<table class="hr-tco-table"><thead><tr><th>Year</th><th>Opex</th><th>Cumulative</th></tr></thead><tbody>' + rows + '</tbody></table>';
  }

  // E23: the yearly power bill for the fans pushing bypass air, at the
  // build's marginal electricity rate. 0 with no bypass or no power cost.
  function bypassUsdYr(st) {
    if (!st || !NS.engine.bypassAir) return { fanW: 0, usd: 0, frac: 0 };
    var b = NS.engine.bypassAir(st, st), sum = NS.engine.summarizeRoom(st, st);
    var rate = (sum.powerCost && sum.powerCost.marginalUsdPerKwh) || 0;
    return { fanW: b.fanW, usd: b.fanW * 8.76 * rate, frac: b.frac, supplyCfm: b.supplyCfm, bypassCfm: b.bypassCfm };
  }
  function tcoModalHtml(t, st) {
    var bpu = bypassUsdYr(st);
    function hbtn(n) { return '<button type="button" class="hr-tco-hbtn' + (t.years === n ? ' hr-on' : '') + '" data-act="tco-horizon:' + n + '">' + n + ' yr</button>'; }
    var figs = '<div class="hr-tco-figs">' +
        '<span><b>Capex</b> ' + tcoUsd(t.capex) + '</span>' +
        '<span><b>Opex / yr</b> ' + tcoUsd(t.opexPerYear) + '</span>' +
        '<span><b>' + t.years + '-yr TCO</b> ' + tcoUsd(t.total) + '</span>' +
        (isFinite(t.crossoverYears) ? '<span><b>Opex = capex at</b> yr ' + (Math.round(t.crossoverYears * 10) / 10) + '</span>' : '') +
        (bpu.usd >= 1 ? '<span title="The fans of the placed cooling spend about ' + Math.round(bpu.fanW).toLocaleString() +
          ' W pushing air that goes past the racks (bypass air), at the build\'s marginal electricity rate."><b>Bypass fans / yr</b> ' +
          tcoUsd(bpu.usd) + '</span>' : '') +
      '</div>';
    var body = t.total > 0
      ? '<div class="hr-tco-grid">' +
          '<div class="hr-tco-col">' + tcoCumChart(t) + tcoCompBar(t) + '</div>' +
          '<div class="hr-tco-col">' + tcoTable(t) + '</div>' +
        '</div>'
      : '<p class="hr-muted">Add equipment to see a cost projection.</p>';
    return [
      '<button type="button" class="hr-tco-close" data-act="modal-close" aria-label="Close" title="Close">&times;</button>',
      '<div class="hr-tco-report">',
        '<h2>Total Cost of Ownership</h2>',
        '<p class="hr-muted">Capex is the one-time build cost; opex recurs every year (electricity + ISP). The lowest-capex build often loses once it runs - watch where the lines cross.</p>',
        '<div class="hr-tco-horizon"><span class="hr-muted">Horizon:</span> ' + hbtn(1) + hbtn(3) + hbtn(5) + '</div>',
        figs,
        body,
      '</div>'
    ].join('');
  }

  // ── E19: Power & Runtime report (generator / UPS / power-usage, charts) ──
  // Reuses the engine's resilience ([[E4]]) + per-rack UPS ([[E3]]) math and the
  // hr-tco-* report styling. No new state.
  function showPowerRuntimeModal() {
    menuOpen(false);
    showModal(powerModalHtml(NS.ui.getState()), true);   // full-screen
  }
  function pwrW(n)  { return Math.round(n || 0).toLocaleString() + ' W'; }
  function pwrKw(n) { return (Math.round((n || 0) / 100) / 10).toLocaleString() + ' kW'; }
  function pwrMin(m) {
    if (!isFinite(m)) return '∞';
    if (m <= 0) return '0 min';
    if (m < 60) return Math.round(m) + ' min';
    var h = Math.floor(m / 60);
    return h + 'h ' + Math.round(m - h * 60) + 'm';
  }

  // UPS runtime-vs-load curve (runtime = battery energy / load, the [[E3]]
  // inverse relationship), with the current operating point marked.
  function pwrRuntimeChart(rez) {
    var W = 540, H = 240, padL = 64, padR = 18, padT = 18, padB = 34;
    var plotW = W - padL - padR, plotH = H - padT - padB;
    var prot = rez.protectedW, rt = rez.runtimeMin, energy = prot * rt;   // W*min
    if (!(prot > 0 && rt > 0) || !isFinite(rt)) {
      return '<svg viewBox="0 0 ' + W + ' ' + H + '" class="hr-tco-chart" role="img">' +
        '<text x="' + (W / 2) + '" y="' + (H / 2) + '" text-anchor="middle" class="hr-tco-axlbl">' +
        'No battery-backed load to chart.</text></svg>';
    }
    var Lmin = prot * 0.5, Lmax = prot * 2, rtMax = rt * 2;
    function xOf(L) { return padL + (L - Lmin) / (Lmax - Lmin) * plotW; }
    function yOf(v) { return padT + plotH - Math.min(v, rtMax) / rtMax * plotH; }
    var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" class="hr-tco-chart" role="img" aria-label="UPS runtime vs load">';
    for (var g = 0; g <= 4; g++) {
      var gv = rtMax * g / 4, gy = yOf(gv);
      s += '<line x1="' + padL + '" y1="' + gy.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + gy.toFixed(1) + '" class="hr-tco-gridline"/>';
      s += '<text x="' + (padL - 6) + '" y="' + (gy + 3).toFixed(1) + '" class="hr-tco-axlbl" text-anchor="end">' + pwrMin(gv) + '</text>';
    }
    var pts = [];
    for (var k = 0; k <= 40; k++) {
      var L = Lmin + (Lmax - Lmin) * k / 40;
      pts.push(xOf(L).toFixed(1) + ',' + yOf(energy / L).toFixed(1));
    }
    s += '<polyline points="' + pts.join(' ') + '" class="hr-pwr-line" fill="none"/>';
    // X axis ticks (load in kW) at a few loads.
    for (var xi = 0; xi <= 3; xi++) {
      var Lx = Lmin + (Lmax - Lmin) * xi / 3, xx = xOf(Lx);
      s += '<text x="' + xx.toFixed(1) + '" y="' + (H - 11) + '" class="hr-tco-axlbl" text-anchor="middle">' + pwrKw(Lx) + '</text>';
    }
    s += '<text x="' + (padL + plotW / 2) + '" y="' + (H - 1) + '" class="hr-tco-axttl" text-anchor="middle">Protected load</text>';
    // Generator transfer threshold (UPS must outlast it).
    if (rez.hasGen && rez.transferSec > 0) {
      var ty = yOf(rez.transferSec / 60);
      s += '<line x1="' + padL + '" y1="' + ty.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + ty.toFixed(1) + '" class="hr-tco-cross"/>';
      s += '<text x="' + (padL + 4) + '" y="' + (ty - 3).toFixed(1) + '" class="hr-tco-crosslbl">gen transfer ' + rez.transferSec + 's</text>';
    }
    // Current operating point.
    var cxp = xOf(prot), cyp = yOf(rt);
    s += '<line x1="' + cxp.toFixed(1) + '" y1="' + padT + '" x2="' + cxp.toFixed(1) + '" y2="' + (padT + plotH).toFixed(1) + '" class="hr-pwr-now"/>';
    s += '<circle cx="' + cxp.toFixed(1) + '" cy="' + cyp.toFixed(1) + '" r="3.2" class="hr-pwr-dot"/>';
    s += '<text x="' + (cxp + 5).toFixed(1) + '" y="' + (padT + 11) + '" class="hr-pwr-nowlbl">now: ' + pwrMin(rt) + ' @ ' + pwrKw(prot) + '</text>';
    return s + '</svg>';
  }

  // Power-draw breakdown: equipment + cooling against the power cap.
  function pwrDrawBar(sum) {
    var cap = Math.max(sum.powerCap || 0, sum.watts, 1);
    var cool = sum.coolWatts || 0;
    var equip = Math.max(0, sum.watts - cool);
    var head = Math.max(0, (sum.powerCap || 0) - sum.watts);
    var over = (sum.powerCap || 0) > 0 && sum.watts > sum.powerCap;
    function seg(cls, val) { var f = val / cap; return f > 0 ? '<div class="' + cls + '" style="width:' + (f * 100).toFixed(2) + '%"></div>' : ''; }
    function lg(cls, label, val) { return '<span class="hr-tco-legend"><i class="' + cls + '"></i>' + label + ' ' + pwrW(val) + '</span>'; }
    return '<div class="hr-tco-bar">' + seg('hr-pwr-seg-equip', equip) + seg('hr-pwr-seg-cool', cool) + seg('hr-pwr-seg-head', head) + '</div>' +
      '<div class="hr-tco-legends">' + lg('hr-pwr-seg-equip', 'Equipment', equip) + lg('hr-pwr-seg-cool', 'Cooling', cool) +
        (over ? '<span class="hr-tco-legend" style="color:#c0392b">Over cap by ' + pwrW(sum.watts - sum.powerCap) + '</span>'
              : lg('hr-pwr-seg-head', 'Headroom', head)) +
        '<span class="hr-tco-legend">Cap ' + pwrKw(sum.powerCap) + '</span></div>';
  }

  function pwrRackTable(st, rez) {
    var rows = '';
    for (var i = 0; i < st.racks.length; i++) {
      var rack = st.racks[i], s = NS.engine.summarizeRack(rack, st), up = s.ups || {};
      var br = rez.byRack && rez.byRack[rack.id];
      var backup;
      if (up.count > 0 && up.overload)            backup = '<span class="hr-isp-over">UPS overloaded</span>';
      else if (up.count > 0)                      backup = 'UPS ' + pwrMin(up.runtimeMin);
      else if (br && br.prot > 0 && br.prot >= br.load) backup = 'remote feed';
      else if (br && br.prot > 0)                 backup = '<span class="hr-isp-over">remote (partial)</span>';
      else if (rez.hasDcUps && rez.poolCoveredW > 0) backup = 'room UPS';
      else if (up.hasCritical)                    backup = '<span class="hr-isp-over">none</span>';
      else                                        backup = 'not needed';
      rows += '<tr><td>' + esc(NS.room.labelFor(st, rack)) + '</td><td>' + pwrW(up.protectedW || 0) + '</td><td>' + backup + '</td></tr>';
    }
    if (!rows) rows = '<tr><td colspan="3" class="hr-muted">No racks.</td></tr>';
    return '<table class="hr-tco-table"><thead><tr><th>Rack</th><th>Load</th><th>Backup</th></tr></thead><tbody>' + rows + '</tbody></table>';
  }

  function powerModalHtml(st) {
    var sum = NS.engine.summarizeRoom(st, st), rez = sum.resilience;
    var tierTxt = rez.tier === 'generator' ? 'Generator (rides indefinitely)'
                : rez.tier === 'ups' ? ('UPS only · ' + pwrMin(rez.runtimeMin))
                : rez.tier === 'off' ? 'No backup'
                : 'No powered load';
    var genTxt = rez.hasGen
      ? (pwrKw(rez.genCapW) + ' · ' + rez.transferSec + 's transfer' +
         (rez.genUndersized ? ' ⚠ too small' : rez.genTransferGap ? ' ⚠ transfer gap' : ''))
      : 'none';
    var dcTxt = rez.hasDcUps ? pwrKw(rez.dcUpsCapW) : 'none';
    var bpw = bypassUsdYr(st);   // E23
    var figs = '<div class="hr-tco-figs">' +
        '<span><b>Backup</b> ' + tierTxt + '</span>' +
        '<span><b>Protected</b> ' + pwrW(rez.protectedW) + ' / ' + pwrW(rez.totalEquipW) + '</span>' +
        (rez.unprotectedW > 0 ? '<span><b>Unprotected</b> <span class="hr-isp-over">' + pwrW(rez.unprotectedW) + '</span></span>' : '') +
        '<span><b>Generator</b> ' + genTxt + '</span>' +
        '<span><b>Room UPS</b> ' + dcTxt + '</span>' +
        (rez.feedCount > 0 ? '<span><b>PDU feeds</b> ' + rez.feedCount + '</span>' : '') +
        (bpw.supplyCfm > 0 ? '<span title="The placed cooling\'s air that goes past the racks instead of through them, and the fan power spent on it."><b>Bypass air</b> ' +
          Math.round(bpw.frac * 100) + '% · ' + pwrW(bpw.fanW) + ' of fans</span>' : '') +
      '</div>';
    var body = rez.totalEquipW > 0
      ? '<div class="hr-tco-grid">' +
          '<div class="hr-tco-col">' + pwrRuntimeChart(rez) + pwrDrawBar(sum) + '</div>' +
          '<div class="hr-tco-col">' + pwrRackTable(st, rez) + '</div>' +
        '</div>'
      : '<p class="hr-muted">Add powered equipment to see a power &amp; runtime report.</p>';
    return [
      '<button type="button" class="hr-tco-close" data-act="modal-close" aria-label="Close" title="Close">&times;</button>',
      '<div class="hr-tco-report">',
        '<h2>Power Report</h2>',
        '<p class="hr-muted">On a utility cut the UPS carries the protected load (runtime drops as load rises), and a big-enough generator that starts before the UPS dies rides it out indefinitely. A PDU can draw from a UPS in another rack; a room-level UPS backs the remainder.</p>',
        figs,
        body,
      '</div>'
    ].join('');
  }

  function closeOtherFlyouts(keepId) {
    var ids = ['hr-editsub', 'hr-scenariosgroup', 'hr-settingssub', 'hr-moresub'];
    for (var i = 0; i < ids.length; i++) {
      if (ids[i] === keepId) continue;
      var el = $(ids[i]);
      if (el) el.classList.remove('open');
    }
    // If Library was replacing the group, opening Settings / More
    // collapses everything Scenarios-related back to its parked state.
    if (keepId !== 'hr-scenariosgroup' && libraryDetached) {
      closeScenarioSubFlyouts();
      restoreLibraryToGroup();
    }
  }

  function gettingStartedHtml() {
    return [
      '<h2>Getting Started</h2>',
      '<p>Hotrack is a sandbox for designing a small data center room: place racks, fill them with equipment, ',
      'and keep power, cooling, network and budget within their limits.</p>',
      '<h3>The screen</h3>',
      '<ul>',
        '<li><b>Room</b>, top left: the room from above, with its racks, walls and doors, and a heat map that reacts to load.</li>',
        '<li><b>Detail</b>, on the right: the selected rack&#39;s elevation, with its U slots and side rails, ',
        'or the edit form for whatever else you selected.</li>',
        '<li><b>The bottom pane</b>, across the bottom: the totals and specs of what you selected, ',
        'or the room overview and its issues when nothing is selected.</li>',
      '</ul>',
      '<h3>Layers</h3>',
      '<p>The <b>Layer</b> button at the top left names the layer you are working on: Racks, Connections, ',
      'Overhead, Raised Floor or Airflow. Click its name to step to the next layer, or its &#9662; for a menu of all five.</p>',
      '<h3>Try it</h3>',
      '<ol>',
        '<li>Click <b>+ Rack</b> in the room&#39;s toolbar, then click an empty spot on the floor to place a rack.</li>',
        '<li>Hover the <b>Equipment</b> palette on the left edge (or click its pin to keep it open).</li>',
        '<li>Drag a server onto an empty slot in the rack&#39;s elevation in the Detail pane.</li>',
        '<li>Watch the bars at the top of the room: power, cooling, budget and network against their limits.</li>',
        '<li>Drag across open floor to move the room around, and turn the mouse wheel to zoom.</li>',
        '<li>Grab the door and drop it on any wall to move the entrance; right-click it to flip its hinge.</li>',
        '<li>With nothing selected, the Data Center Floor editor in the Detail pane sizes the room, ',
        'draws interior walls, sets what the walls are made of and adds doors.</li>',
      '</ol>',
      '<h3>Saving and sharing</h3>',
      '<p>Your build stays when you reload the page. <b>Generate URL/Load State</b> in the &#9776; menu packages it ',
      'into a code or a link, and the same window takes a pasted code or link to restore one. ',
      'Faculty hand out links with a scenario in them.</p>',
      '<h3>Scenarios</h3>',
      '<p>Pick one from <b>Scenarios</b> in the header to load a room with the budget, power and cooling ',
      'limits your instructor set. Your job is to meet the goal within them.</p>',
      '<p class="hr-muted">More detail in the <a href="docs/index.html" target="_blank" rel="noopener">Docs</a> (Student / Faculty / Maintainer pages).</p>',
      '<div class="hr-modal-actions">',
        '<button data-act="modal-close">Got it</button>',
      '</div>'
    ].join('');
  }

  // ── Scenario notes popup ─────────────────────────────────────────────
  //
  // Mirrors ENE's demo-notes feature: when a scenario carrying a `notes`
  // string is loaded, a floating draggable window opens with the title +
  // short description + the long-form notes. The window is non-modal -
  // students can interact with the room while it's open. Close with the
  // × button or Escape; re-open later from the details pane's Notes
  // button (rendered by ui.js when state.scenario has notes). The
  // window is UI-only - notes never round-trip through the share code.

  var notesState = null;            // { win, onKey, last:{title,description,notes} }

  function showNotesPopup(title, description, notes) {
    closeNotesPopup();
    var bodyText = (description ? description + '\n\n' : '') + (notes || '');

    var titleSpan = document.createElement('span');
    titleSpan.className = 'hr-notes-name';
    titleSpan.textContent = title || 'Notes';

    var copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'hr-notes-btn hr-notes-copy';
    copyBtn.title = 'Copy to clipboard';
    copyBtn.textContent = '⧉';

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'hr-notes-btn hr-notes-close';
    closeBtn.title = 'Close';
    closeBtn.textContent = '×';

    var titleBar = document.createElement('div');
    titleBar.className = 'hr-notes-titlebar';
    titleBar.appendChild(titleSpan);
    titleBar.appendChild(copyBtn);
    titleBar.appendChild(closeBtn);

    var bodyEl = document.createElement('div');
    bodyEl.className = 'hr-notes-body';
    bodyEl.textContent = bodyText;

    var win = document.createElement('div');
    win.className = 'hr-notes-window';
    win.appendChild(titleBar);
    win.appendChild(bodyEl);
    document.body.appendChild(win);

    closeBtn.addEventListener('click', closeNotesPopup);
    copyBtn.addEventListener('click', function () { copyNotesText(copyBtn, bodyText); });
    setupNotesDrag(win, titleBar);

    function onKey(ev) { if (ev.key === 'Escape') closeNotesPopup(); }
    document.addEventListener('keydown', onKey);

    notesState = {
      win: win,
      onKey: onKey,
      last: { title: title, description: description || '', notes: notes || '' }
    };
  }

  function closeNotesPopup() {
    if (!notesState) return;
    if (notesState.onKey) document.removeEventListener('keydown', notesState.onKey);
    if (notesState.win && notesState.win.parentNode) {
      notesState.win.parentNode.removeChild(notesState.win);
    }
    notesState.win = null;
    notesState.onKey = null;
    // Note: `last` is preserved on notesState so reopenNotes can find it.
  }

  function reopenNotes() {
    // Prefer the notes for the currently-loaded scenario if it still has
    // an entry in the LIBRARY; fall back to the last popup we showed.
    var st = NS.ui && NS.ui.getState ? NS.ui.getState() : null;
    if (st && st.scenario && NS.scenarios) {
      var meta = NS.scenarios.getMeta(st.scenario.id);
      if (meta && meta.notes) {
        var title = (st.scenario.title) || meta.name;
        showNotesPopup(title, meta.description || '', meta.notes);
        return true;
      }
    }
    if (notesState && notesState.last && notesState.last.notes) {
      var l = notesState.last;
      showNotesPopup(l.title, l.description, l.notes);
      return true;
    }
    return false;
  }

  // Best-effort clipboard copy. Falls back to a hidden textarea +
  // execCommand('copy') for file:// where async clipboard is blocked.
  function copyNotesText(btn, text) {
    var done = false;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        navigator.clipboard.writeText(text).then(function () { flashCopied(btn); });
        done = true;
      } catch (e) { /* fall through */ }
    }
    if (!done) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); flashCopied(btn); } catch (e) {}
      ta.parentNode.removeChild(ta);
    }
  }
  function flashCopied(btn) {
    if (!btn) return;
    var old = btn.textContent;
    btn.textContent = '✓';
    setTimeout(function () { btn.textContent = old; }, 900);
  }

  // Drag the notes window by its title bar. Pointer events keep this
  // consistent with the rest of the app's drag handling.
  function setupNotesDrag(win, handle) {
    var drag = null;                                  // { dx, dy, id }
    handle.addEventListener('pointerdown', function (ev) {
      // Ignore drags that start on a button so clicks still work.
      if (ev.target.closest('button')) return;
      ev.preventDefault();
      var r = win.getBoundingClientRect();
      drag = { dx: ev.clientX - r.left, dy: ev.clientY - r.top, id: ev.pointerId };
      try { handle.setPointerCapture(ev.pointerId); } catch (e) {}
      handle.classList.add('hr-notes-dragging');
    });
    handle.addEventListener('pointermove', function (ev) {
      if (!drag || ev.pointerId !== drag.id) return;
      var maxX = window.innerWidth  - 40;
      var maxY = window.innerHeight - 40;
      win.style.left = Math.max(0, Math.min(maxX, ev.clientX - drag.dx)) + 'px';
      win.style.top  = Math.max(0, Math.min(maxY, ev.clientY - drag.dy)) + 'px';
    });
    function end(ev) {
      if (!drag) return;
      try { handle.releasePointerCapture(drag.id); } catch (e) {}
      drag = null;
      handle.classList.remove('hr-notes-dragging');
    }
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }

  // ── Scenario Builder (SC2) ───────────────────────────────────────────
  //
  // Floating, non-modal window: faculty wraps the current live build
  // into a scenario row. Mirrors V40's notes-window pattern (drag,
  // close, Escape) but the body is a form, not a static text block.
  //
  // Two flows in one window:
  //   - Create new:     "(new scenario)" in the source dropdown leaves
  //                     fields blank; the user fills them and exports.
  //   - Edit existing:  picking a LIBRARY entry calls loadScenario so
  //                     the room becomes that scenario, then prefills
  //                     the metadata fields. The user tweaks the build
  //                     (the room stays interactive while the window
  //                     is open) and the fields, then re-exports.
  //
  // Output is a CSV row + the state_code; both update live in a
  // readonly preview area whenever any field changes OR the live
  // state mutates (subscribed via NS.ui.onChange). Adding to the
  // in-memory LIBRARY refreshes the scenario flyout so the new entry
  // shows up without a reload.

  var builderState = null;          // { win, onKey, fields, preview, sourceSel, onChange }

  function showScenarioBuilder() {
    closeScenarioBuilder();
    var win = el('div', 'hr-builder-window');

    // Title bar
    var titleBar = el('div', 'hr-builder-titlebar');
    titleBar.appendChild(el('span', 'hr-builder-name', 'Scenario Builder'));
    var closeBtn = elBtn('hr-builder-close', '×', 'Close');
    titleBar.appendChild(closeBtn);
    win.appendChild(titleBar);

    // Body
    var body = el('div', 'hr-builder-body');

    // Source picker
    var srcRow = el('div', 'hr-builder-row');
    srcRow.appendChild(el('label', 'hr-builder-label', 'Source:'));
    var srcSel = document.createElement('select');
    srcSel.className = 'hr-builder-input';
    srcSel.id = 'hr-build-src';
    var optNew = document.createElement('option');
    optNew.value = '';
    optNew.textContent = '(new scenario)';
    srcSel.appendChild(optNew);
    var lib = NS.scenarios && NS.scenarios.LIBRARY ? NS.scenarios.LIBRARY : [];
    for (var li = 0; li < lib.length; li++) {
      var opt = document.createElement('option');
      opt.value = lib[li].name;
      opt.textContent = '[' + lib[li].category + '] ' + lib[li].name;
      srcSel.appendChild(opt);
    }
    srcRow.appendChild(srcSel);
    body.appendChild(srcRow);

    // Scenario metadata fields
    body.appendChild(el('h3', 'hr-builder-h', 'Scenario metadata'));
    var fields = {};
    // F49: every category the library uses (SCHN 011 too), so editing a
    // scenario never moves it out of its own.
    var catOpts = (NS.scenarios.CATEGORY_ORDER || ['Templates', 'Introductory', 'Basic', 'Advanced', 'Complex']).slice();
    var libCats = NS.scenarios.LIBRARY || [];
    for (var lc = 0; lc < libCats.length; lc++) {
      if (libCats[lc].category && catOpts.indexOf(libCats[lc].category) < 0) catOpts.push(libCats[lc].category);
    }
    fields.category = builderSelect(body, 'Category', 'hr-build-cat', catOpts);
    fields.title       = builderInput(body, 'Title',       'hr-build-title', 'Bold name shown in the flyout card');
    fields.description = builderInput(body, 'Description',  'hr-build-desc', 'Short tagline shown in the scenario flyout');
    fields.notes       = builderTextarea(body, 'Notes',     'hr-build-notes', 'Long-form student-facing instructions (the auto-popup body)', 4);
    // Name (slug) lives in Administrative Tools (CSV identifier; a dev
    // concern). It auto-derives from Title - see the drawer below.

    // Goal (rides inside the encoded state) - directly below Notes.
    // The section header is the only label; the field-level label is
    // omitted to avoid the duplicate "Goal" text.
    body.appendChild(el('h3', 'hr-builder-h', 'Goal Text'));
    fields.goalText = builderTextarea(body, '',   'hr-build-goal',  'What the student is trying to achieve', 2);

    // Locked constraints.
    body.appendChild(el('h3', 'hr-builder-h', 'Locked constraints'));
    fields.budget  = builderNumber(body, 'Budget ($)',       'hr-build-budget',  '');
    fields.cooling = builderNumber(body, 'Cooling (BTU/hr)', 'hr-build-cooling', '');
    fields.power   = builderNumber(body, 'Power (kW)',       'hr-build-power',   '');
    fields.power.step = '0.5';                               // kW field (F12 parity; state stays watts)

    // Administrative Tools - collapsed drawer holding the dev-only
    // exports (Output preview + Copy CSV row / Copy state code). Only a
    // dev building rows for files/scenarios.csv needs these; faculty
    // use the bottom action row (Save Scenario / Cancel / OK).
    var admin = document.createElement('details');
    admin.className = 'hr-builder-admin';
    var adminSummary = document.createElement('summary');
    adminSummary.className = 'hr-builder-admin-summary';
    adminSummary.textContent = 'Administrative Tools';
    admin.appendChild(adminSummary);

    // CSV Name (the scenario slug / library key). Auto-derived from
    // Title; a dev can override it here.
    fields.name = builderInput(admin, 'CSV Name', 'hr-build-name', 'auto-filled from Title; edit to override');

    admin.appendChild(el('h4', 'hr-builder-subh', 'Output preview'));
    var preview = document.createElement('textarea');
    preview.className = 'hr-builder-preview';
    preview.id = 'hr-build-preview';
    preview.readOnly = true;
    preview.rows = 4;
    admin.appendChild(preview);

    var adminActions = el('div', 'hr-builder-actions');
    var copyRowBtn  = elBtn('hr-builder-action', 'Copy CSV row', 'Copy a properly-quoted line ready to paste into files/scenarios.csv');
    var copyCodeBtn = elBtn('hr-builder-action', 'Copy state code', 'Copy just the LZ-compressed state code');
    adminActions.appendChild(copyRowBtn);
    adminActions.appendChild(copyCodeBtn);
    admin.appendChild(adminActions);
    body.appendChild(admin);

    // Main action row (right-justified): Save Scenario · Cancel · OK.
    var actions = el('div', 'hr-builder-actions');
    var saveBtn   = elBtn('hr-builder-action', 'Save Scenario', 'Download a CSV file containing this scenario so it can be emailed / shared');
    var cancelBtn = elBtn('hr-builder-action', 'Cancel', 'Close without applying changes');
    var okBtn     = elBtn('hr-builder-action hr-builder-primary', 'OK', 'Apply these changes to the loaded scenario (updates the in-memory library entry and the live room)');
    actions.appendChild(saveBtn);
    actions.appendChild(cancelBtn);
    actions.appendChild(okBtn);
    body.appendChild(actions);

    win.appendChild(body);
    document.body.appendChild(win);
    setupBuilderDrag(win, titleBar);

    // Wire close
    closeBtn.addEventListener('click', closeScenarioBuilder);
    function onKey(ev) { if (ev.key === 'Escape') closeScenarioBuilder(); }
    document.addEventListener('keydown', onKey);

    builderState = {
      win: win,
      onKey: onKey,
      sourceSel: srcSel,
      fields: fields,
      preview: preview,
      currentName: null,
      onChange: null,
      nameEdited: false,        // becomes true once the user types the slug directly
      titleEdited: false        // ditto for the display title
    };

    // Wire field listeners
    function refresh() { refreshBuilderPreview(); }
    srcSel.addEventListener('change', onSourcePick);
    for (var fk in fields) {
      if (Object.prototype.hasOwnProperty.call(fields, fk)) {
        fields[fk].addEventListener('input', refresh);
      }
    }
    // Auto-derive Name ↔ Title: typing one fills the other until the
    // user manually edits the target field. Programmatic `.value` sets
    // (here + on prefill) don't fire 'input', so they don't trip the
    // edited flags.
    fields.name.addEventListener('input', function () {
      builderState.nameEdited = true;
      if (!builderState.titleEdited) {
        fields.title.value = titleizeSlug(fields.name.value);
        refreshBuilderPreview();
      }
    });
    fields.title.addEventListener('input', function () {
      builderState.titleEdited = true;
      if (!builderState.nameEdited) {
        fields.name.value = slugifyName(fields.title.value);
        refreshBuilderPreview();
      }
    });
    // Live state edits also trigger a re-encode.
    builderState.onChange = function () { refreshBuilderPreview(); };
    if (NS.ui && NS.ui.onChange) NS.ui.onChange(builderState.onChange);

    // Action wiring
    copyRowBtn.addEventListener('click', function () {
      copyTextWithFlash(copyRowBtn, 'Copy CSV row', buildCsvRow());
    });
    copyCodeBtn.addEventListener('click', function () {
      copyTextWithFlash(copyCodeBtn, 'Copy state code', encodeBuilderState());
    });
    saveBtn.addEventListener('click', function () {
      saveScenarioFile(saveBtn);
    });
    cancelBtn.addEventListener('click', function () {
      closeScenarioBuilder();
    });
    okBtn.addEventListener('click', function () {
      applyScenarioChanges();
    });

    // Prefill from the current live state if it already has a scenario.
    prefillFromLiveScenario();
    refreshBuilderPreview();
  }

  // OK button: commit the builder's field edits + the live room edits
  // to the currently-loaded scenario. Updates the in-memory LIBRARY
  // entry (matched case-insensitively by name; inserted if new) and
  // applies the scenario overlay (title / goal / locked constraints)
  // to the live room so the readout reflects it immediately. Closes
  // the builder when done.
  function applyScenarioChanges() {
    if (!builderState) return;
    var f = builderState.fields;
    var name = (f.name.value || '').trim();
    if (!name) { NS.ui.toast('Name is required.'); return; }

    var live = NS.ui.getState();
    if (!live) return;
    var prevScenario = live.scenario || {};
    var prevLocked = prevScenario.locked || {};
    var locked = {};
    if (f.budget.value  !== '') locked.budgetUsd  = +f.budget.value  || 0;
    if (f.cooling.value !== '') locked.coolingBtu = +f.cooling.value || 0;
    if (f.power.value   !== '') locked.powerWatts = Math.round((+f.power.value || 0) * 1000);   // field is kW
    // Preserve a category allow-list if the loaded scenario had one
    // (the builder has no field for it).
    if (prevLocked.allowedCategories) locked.allowedCategories = prevLocked.allowedCategories;
    // F21: a locked cooling/power value IS the room's cap (its field renders
    // read-only), so mirror it onto the live room. Otherwise the lock (e.g. 10
    // kW shown in "Locked") and the actual cap the bars + engine read
    // (room.powerWatts, still 3 kW) diverge and validation uses the stale cap.
    if (locked.coolingBtu != null) live.coolingBtu = locked.coolingBtu;
    if (locked.powerWatts != null) live.powerWatts = locked.powerWatts;
    live.scenario = {
      id: name,
      title: f.title.value || name,
      goalText: f.goalText.value || '',
      locked: locked
    };
    // UI5: carry forward a loaded scenario's grade rubric (the builder has no
    // field for it - it's CSV/code-authored - so don't silently drop it).
    if (prevScenario.acceptance) live.scenario.acceptance = prevScenario.acceptance;
    // Encode the now-updated live state for the library row, then apply
    // it to the room so the two stay in lock-step.
    var code = NS.encoding.encodePayload({}, live);
    NS.ui.setState(live);

    var entry = {
      category:    f.category.value || 'Other',
      name:        name,
      description: f.description.value || '',
      notes:       f.notes.value || '',
      state_code:  code
    };
    var lib = NS.scenarios.LIBRARY;
    var idx = -1;
    for (var i = 0; i < lib.length; i++) {
      if (String(lib[i].name).toLowerCase() === name.toLowerCase()) { idx = i; break; }
    }
    if (idx >= 0) {
      if (lib[idx].external) entry.external = true;   // keep the external flag
      lib[idx] = entry;
    } else {
      lib.push(entry);
    }
    refreshScenarioFlyout();

    NS.ui.toast((idx >= 0 ? 'Applied changes to ' : 'Added ') + name + '.');
    closeScenarioBuilder();
  }

  function closeScenarioBuilder() {
    if (!builderState) return;
    if (builderState.onKey) document.removeEventListener('keydown', builderState.onKey);
    // No unsubscribe API on NS.ui.onChange; the callback is a no-op once
    // builderState is null, so it stays attached but doesn't render.
    var stale = builderState.onChange;
    if (builderState.win && builderState.win.parentNode) {
      builderState.win.parentNode.removeChild(builderState.win);
    }
    builderState = null;
    // The previously-registered onChange checks `builderState` before
    // running, so leaving it attached costs nothing.
    void stale;
  }

  function onSourcePick(ev) {
    if (!builderState) return;
    var name = ev.target.value;
    if (!name) {
      // "(new scenario)" - blank slate, so re-enable Name ↔ Title
      // auto-derive for the fresh entry.
      builderState.currentName = null;
      builderState.nameEdited = false;
      builderState.titleEdited = false;
      return;
    }
    var meta = NS.scenarios.getMeta(name);
    if (!meta) return;
    var st = NS.scenarios.loadScenario(name);
    if (!st) return;
    NS.ui.setState(st);                            // room becomes the loaded scenario
    builderState.currentName = name;
    prefillFromMeta(meta, st);
    refreshBuilderPreview();
  }

  function prefillFromLiveScenario() {
    if (!builderState) return;
    var st = NS.ui.getState();
    if (!st || !st.scenario) return;
    var meta = NS.scenarios.getMeta(st.scenario.id);
    if (meta) {
      // Reflect this in the source dropdown so the user sees they're editing it.
      builderState.sourceSel.value = meta.name;
      builderState.currentName = meta.name;
      prefillFromMeta(meta, st);
    } else {
      // Live state has a scenario.id that isn't in LIBRARY (e.g. a
      // pasted code or a partial in-progress edit). Fall back to
      // whatever state.scenario carries.
      prefillFromMeta({
        category: 'Introductory',
        name: st.scenario.id || '',
        description: st.scenario.brief || '',
        notes: ''
      }, st);
    }
  }

  function prefillFromMeta(meta, st) {
    if (!builderState) return;
    var f = builderState.fields;
    var sc = (st && st.scenario) || {};
    var lk = sc.locked || {};
    f.category.value    = meta.category || 'Introductory';
    f.name.value        = meta.name || '';
    f.description.value = meta.description || '';
    f.notes.value       = meta.notes || '';
    f.title.value       = sc.title || meta.name || '';
    f.goalText.value    = sc.goalText || '';
    f.budget.value      = lk.budgetUsd  != null ? lk.budgetUsd  : '';
    f.cooling.value     = lk.coolingBtu != null ? lk.coolingBtu : '';
    f.power.value       = lk.powerWatts != null ? lk.powerWatts / 1000 : '';
    // Loaded values are deliberate - treat both as already-edited so
    // the auto-derive doesn't overwrite them on the next keystroke.
    builderState.nameEdited = true;
    builderState.titleEdited = true;
  }

  // Encode the current live state with the builder's `state.scenario`
  // overlay applied. Operates on a deep clone so the live editor isn't
  // disturbed.
  function encodeBuilderState() {
    if (!builderState) return '';
    var live = NS.ui.getState();
    if (!live) return '';
    var clone = JSON.parse(JSON.stringify(live));
    var prevScenario = clone.scenario || {};
    var prevLocked = prevScenario.locked || {};
    var f = builderState.fields;
    var locked = {};
    if (f.budget.value  !== '') locked.budgetUsd  = +f.budget.value  || 0;
    if (f.cooling.value !== '') locked.coolingBtu = +f.cooling.value || 0;
    if (f.power.value   !== '') locked.powerWatts = Math.round((+f.power.value || 0) * 1000);   // field is kW
    if (prevLocked.allowedCategories) locked.allowedCategories = prevLocked.allowedCategories;
    // F21: keep the encoded room cap in lock-step with the locked value (see
    // applyScenarioChanges) so a generated state_code isn't self-contradictory.
    if (locked.coolingBtu != null) clone.coolingBtu = locked.coolingBtu;
    if (locked.powerWatts != null) clone.powerWatts = locked.powerWatts;
    clone.scenario = {
      id: f.name.value || 'unnamed',
      title: f.title.value || f.name.value || 'Unnamed',
      goalText: f.goalText.value || '',
      locked: locked
    };
    // UI5: preserve a loaded scenario's acceptance rubric through the encode.
    if (prevScenario.acceptance) clone.scenario.acceptance = prevScenario.acceptance;
    return NS.encoding.encodePayload({}, clone);
  }

  // CSV row: one line of category, name, description, notes, state_code.
  // Cells with commas, quotes, or newlines get double-quoted; embedded
  // quotes are doubled per the parser's contract.
  function buildCsvRow() {
    if (!builderState) return '';
    var f = builderState.fields;
    var code = encodeBuilderState();
    return [
      csvCell(f.category.value || ''),
      csvCell(f.name.value || ''),
      csvCell(f.description.value || ''),
      csvCell(f.notes.value || ''),
      csvCell(code)
    ].join(',');
  }

  function csvCell(s) {
    s = String(s == null ? '' : s);
    if (s.indexOf(',') < 0 && s.indexOf('"') < 0 && s.indexOf('\n') < 0 && s.indexOf('\r') < 0) {
      return s;
    }
    return '"' + s.replace(/"/g, '""') + '"';
  }

  function refreshBuilderPreview() {
    if (!builderState) return;
    builderState.preview.value = buildCsvRow();
  }

  // Open a hidden <input type="file"> picker, read the CSV the user
  // picks, parse it with the same `parseCsv` the runtime uses for
  // files/scenarios.csv, and merge every valid row into LIBRARY by
  // case-insensitive name (replace on collision). Refresh the scenario
  // flyout so the new entries appear immediately. In-memory only - a
  // page reload restores the on-disk CSV.
  function loadScenarioFile() {
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = '.csv,text/csv';
    input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener('change', function (ev) {
      var file = ev.target.files && ev.target.files[0];
      if (!file) { input.parentNode.removeChild(input); return; }
      var reader = new FileReader();
      reader.onload = function () {
        try {
          var rows = NS.scenarios.parseCsv(String(reader.result || ''));
          var added = 0, replaced = 0;
          var primary = null;                    // first valid row drives the immediate load
          var lib = NS.scenarios.LIBRARY;
          for (var i = 0; i < rows.length; i++) {
            var row = rows[i];
            if (!row.name || !row.state_code) continue;
            var entry = {
              category:    row.category || 'Other',
              name:        row.name,
              description: row.description || '',
              notes:       row.notes || '',
              state_code:  String(row.state_code).trim(),
              external:    true               // distinguishes from built-in LIBRARY rows
            };
            var idx = -1;
            for (var k = 0; k < lib.length; k++) {
              if (String(lib[k].name).toLowerCase() === entry.name.toLowerCase()) { idx = k; break; }
            }
            if (idx >= 0) { lib[idx] = entry; replaced++; }
            else { lib.push(entry); added++; }
            if (!primary) primary = entry;
          }
          refreshScenarioFlyout();
          if (added + replaced === 0) {
            NS.ui.toast('No scenarios found in that CSV.');
          } else if (primary) {
            // Load the first scenario from the file into the live room so
            // the user is dropped straight into it. Matches the in-app
            // Library click - including the notes popup.
            var st = NS.scenarios.loadScenario(primary.name);
            if (st) {
              NS.encoding.clearHash();
              NS.ui.setState(st);
              if (primary.notes && !hideNotesOn) {
                var title = (st.scenario && st.scenario.title) || primary.name;
                showNotesPopup(title, primary.description || '', primary.notes);
              }
            }
            NS.ui.toast('Loaded ' + primary.name +
              (added + replaced > 1 ? ' (+' + (added + replaced - 1) + ' more in library)' : ''));
          }
        } catch (e) {
          NS.ui.toast('Failed to load CSV: ' + (e && e.message ? e.message : 'parse error'));
        }
        if (input.parentNode) input.parentNode.removeChild(input);
      };
      reader.readAsText(file);
    });
    input.click();
  }

  // Download a one-scenario CSV (header + one data row) for sharing.
  // Filename is `<sanitized name>.csv` so two saves don't auto-overwrite
  // each other and the recipient can see which scenario the file is
  // for. They drop the data row into their own `files/scenarios.csv`.
  function saveScenarioFile(btn) {
    if (!builderState) return;
    var f = builderState.fields;
    if (!f.name.value) { NS.ui.toast('Name is required.'); return; }
    var content = 'category,name,description,notes,state_code\n' +
                  buildCsvRow() + '\n';
    var blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = sanitizeFilename(f.name.value) + '.csv';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      URL.revokeObjectURL(url);
      if (a.parentNode) a.parentNode.removeChild(a);
    }, 100);
    NS.ui.toast('Saved ' + a.download + '.');
    closeScenarioBuilder();
  }

  function sanitizeFilename(s) {
    var t = String(s || 'scenario').replace(/[^A-Za-z0-9._-]+/g, '_');
    return t || 'scenario';
  }

  // Slug ⇄ Title helpers for the builder's auto-derive (Name ↔ Title).
  function slugifyName(s) {
    return String(s || '').trim().toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }
  function titleizeSlug(s) {
    return String(s || '').trim()
      .replace(/[-_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/\b\w/g, function (m) { return m.toUpperCase(); })
      .trim();
  }


  // ── Builder DOM helpers ──────────────────────────────────────────────

  function el(tag, cls, txt) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (txt != null) n.textContent = txt;
    return n;
  }
  function elBtn(cls, txt, title) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = txt;
    if (title) b.title = title;
    return b;
  }
  function builderInput(parent, label, id, placeholder) {
    var row = el('div', 'hr-builder-row');
    row.appendChild(el('label', 'hr-builder-label', label));
    var inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'hr-builder-input';
    inp.id = id;
    if (placeholder) inp.placeholder = placeholder;
    row.appendChild(inp);
    parent.appendChild(row);
    return inp;
  }
  function builderNumber(parent, label, id, placeholder) {
    var inp = builderInput(parent, label, id, placeholder);
    inp.type = 'number';
    inp.min = '0';
    return inp;
  }
  function builderTextarea(parent, label, id, placeholder, rows) {
    var row = el('div', 'hr-builder-row hr-builder-row-block');
    if (label) row.appendChild(el('label', 'hr-builder-label', label));
    var ta = document.createElement('textarea');
    ta.className = 'hr-builder-input';
    ta.id = id;
    ta.rows = rows || 3;
    if (placeholder) ta.placeholder = placeholder;
    row.appendChild(ta);
    parent.appendChild(row);
    return ta;
  }
  function builderSelect(parent, label, id, options) {
    var row = el('div', 'hr-builder-row');
    row.appendChild(el('label', 'hr-builder-label', label));
    var sel = document.createElement('select');
    sel.className = 'hr-builder-input';
    sel.id = id;
    for (var i = 0; i < options.length; i++) {
      var o = document.createElement('option');
      o.value = options[i]; o.textContent = options[i];
      sel.appendChild(o);
    }
    row.appendChild(sel);
    parent.appendChild(row);
    return sel;
  }
  function setupBuilderDrag(win, handle) {
    var drag = null;
    handle.addEventListener('pointerdown', function (ev) {
      if (ev.target.closest('button')) return;
      ev.preventDefault();
      var r = win.getBoundingClientRect();
      drag = { dx: ev.clientX - r.left, dy: ev.clientY - r.top, id: ev.pointerId };
      try { handle.setPointerCapture(ev.pointerId); } catch (e) {}
    });
    handle.addEventListener('pointermove', function (ev) {
      if (!drag || ev.pointerId !== drag.id) return;
      var maxX = window.innerWidth  - 40;
      var maxY = window.innerHeight - 40;
      win.style.left = Math.max(0, Math.min(maxX, ev.clientX - drag.dx)) + 'px';
      win.style.top  = Math.max(0, Math.min(maxY, ev.clientY - drag.dy)) + 'px';
    });
    function end() { drag = null; }
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }
  function copyTextWithFlash(btn, originalLabel, text) {
    var done = false;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        navigator.clipboard.writeText(text).then(function () { flashLabel(btn, originalLabel, 'Copied ✓'); });
        done = true;
      } catch (e) {}
    }
    if (!done) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed'; ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); flashLabel(btn, originalLabel, 'Copied ✓'); } catch (e) {}
      ta.parentNode.removeChild(ta);
    }
  }
  function flashLabel(btn, originalLabel, transient) {
    btn.textContent = transient;
    setTimeout(function () { btn.textContent = originalLabel; }, 900);
  }

  // About: the standard ECT About box (src/iz-about.js, canonical copy in
  // Nightshift; never edit the copy here). The description and both authors
  // are the old modal's. No line under the name: "Data Center Simulator"
  // left the header and this box on 2026-12-05.
  var ABOUT = {
    name: 'Hotrack',
    about: 'A data center sandbox for teaching opportunity cost in rack and room design.',
    logo: 'images/ducky-small-canvas-clear-rack.png',
    ohioLogo: '../Ohio-Primary-Logo.png',
    authors: ['Dr. Douglas R. Bowie', 'Professor Brandon A. Saunders'],
    // data-theme is auto / light / dark here, and auto follows the OS.
    dark: function () {
      var t = document.documentElement.getAttribute('data-theme');
      return t === 'dark' || (t === 'auto' && !!window.matchMedia &&
        window.matchMedia('(prefers-color-scheme: dark)').matches);
    },
    hiVis: function () { return document.documentElement.classList.contains('hr-hivis'); },
    // High Visibility raises the root font from 16px to 17px; scale the box with it.
    fontSize: function () {
      return (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16) * 13 / 16;
    }
  };

  // A page cached from before the iz-about.js tag still opens the box.
  function showAbout() {
    if (window.IzAbout) { window.IzAbout.show(ABOUT); return; }
    var s = document.createElement('script');
    s.src = 'src/iz-about.js';
    s.onload = function () { if (window.IzAbout) window.IzAbout.show(ABOUT); };
    document.head.appendChild(s);
  }

  function genCodeHtml(code, url) {
    return [
      '<h2>Generate URL/Load State</h2>',
      '<p class="hr-muted">Hand this code to a student or paste the URL into a chat. ',
      'Long codes (over ~8000 chars) may break in some tools; paste the bare code there instead.</p>',
      '<label class="hr-field"><b>Name</b> <input id="hr-meta-name" placeholder="e.g. Doug B."></label>',
      '<label class="hr-field"><b>Lab</b>  <input id="hr-meta-lab"  placeholder="e.g. ITS-3450-W1"></label>',
      '<label class="hr-field hr-field-block"><b>URL</b><textarea id="hr-url" readonly rows="3">' + esc(url) + '</textarea></label>',
      '<div class="hr-modal-actions">',
        '<button data-act="copy-url">Copy URL</button>',
      '</div>',
      '<label class="hr-field hr-field-block"><b>State Code</b><textarea id="hr-code" readonly rows="5">' + esc(code) + '</textarea></label>',
      '<div class="hr-modal-actions">',
        '<button data-act="copy-state-code">Copy State Code</button>',
      '</div>',
      // Load section - mirrors ENE's gen-import block: pasted code or URL
      // gets decoded + rehydrated + applied, replacing the current build.
      '<hr class="hr-modal-rule">',
      '<h3>Load state from code or URL</h3>',
      '<p class="hr-muted">Paste a Hotrack code, or a URL with one in the <code>#</code> fragment.</p>',
      '<label class="hr-field hr-field-block"><textarea id="hr-load-input" rows="4" placeholder="Paste code or URL here…"></textarea></label>',
      '<div id="hr-load-err" class="hr-err"></div>',
      '<div class="hr-modal-actions">',
        '<button data-act="do-load">Load</button>',
        '<button data-act="modal-close">Close</button>',
      '</div>'
    ].join('');
  }

  function addCustomHtml() {
    return [
      '<h2>Add Custom Device</h2>',
      '<p class="hr-muted">Custom devices ride inside the share code, so collaborators see them too.</p>',
      '<label class="hr-field"><b>Id</b>       <input id="hr-cd-id" placeholder="e.g. acme-r1"></label>',
      '<label class="hr-field"><b>Name</b>     <input id="hr-cd-name" placeholder="e.g. Acme R1"></label>',
      '<label class="hr-field"><b>Category</b> <select id="hr-cd-cat">' +
        NS.data.CATEGORIES.map(function (c) {
          return '<option value="' + c + '">' + c + '</option>';
        }).join('') + '</select></label>',
      '<label class="hr-field"><b>U size</b>   <input type="number" min="0" max="20" id="hr-cd-u" value="1"></label>',
      '<label class="hr-field"><b>Cost ($)</b> <input type="number" min="0" id="hr-cd-cost" value="0"></label>',
      '<label class="hr-field"><b>Watts</b>    <input type="number" min="0" id="hr-cd-watts" value="0"></label>',
      '<label class="hr-field"><b>Uplink Gbps</b>   <input type="number" min="0" id="hr-cd-up"   value="0"></label>',
      '<label class="hr-field"><b>Downlink Gbps</b> <input type="number" min="0" id="hr-cd-down" value="0"></label>',
      '<label class="hr-field"><b>VMs</b>      <input type="number" min="0" id="hr-cd-vm"  value="0"></label>',
      '<label class="hr-field"><b>GPUs</b>     <input type="number" min="0" id="hr-cd-gpu" value="0"></label>',
      '<label class="hr-field"><b>Storage TB</b><input type="number" min="0" id="hr-cd-stg" value="0"></label>',
      '<div class="hr-modal-actions">',
        '<button data-act="apply-custom">Add</button>',
        '<button data-act="modal-close">Cancel</button>',
      '</div>'
    ].join('');
  }

  // ── action handlers ──────────────────────────────────────────────────

  function handleAct(act, target) {
    if (act === 'new') {
      menuOpen(false);
      NS.encoding.clearHash();
      NS.ui.setState(NS.room.createRoom());
      return;
    }
    if (act === 'threed-view') {
      menuOpen(false);
      if (NS.threed) NS.threed.open(NS.ui.getState());
      return;
    }
    if (act === 'gen-code') {
      menuOpen(false);
      var st = NS.ui.getState();
      var code = NS.encoding.encodePayload({}, st);
      var url = location.origin + location.pathname + location.search + '#' + code;
      showModal(genCodeHtml(code, url));
      // wire live name/lab regeneration
      var rn = function () {
        var name = $('hr-meta-name').value;
        var lab  = $('hr-meta-lab').value;
        var c2 = NS.encoding.encodePayload({ name: name, lab: lab }, st);
        $('hr-code').value = c2;
        $('hr-url').value  = location.origin + location.pathname + location.search + '#' + c2;
      };
      $('hr-meta-name').addEventListener('input', debounce(rn, 200));
      $('hr-meta-lab').addEventListener('input',  debounce(rn, 200));
      return;
    }
    if (act === 'do-load') {
      var raw = $('hr-load-input').value;
      var res = NS.encoding.decodeUrlOrCode(raw);
      if (!res.ok) { $('hr-load-err').textContent = res.message; return; }
      var newState = NS.encoding.rehydrate(res.payload);
      NS.ui.setState(newState);
      closeModal();
      return;
    }
    if (act === 'copy-state-code') { copyTextarea('hr-code'); return; }
    if (act === 'copy-url')  { copyTextarea('hr-url');  return; }
    if (act === 'scenariosgroup') {
      var grp = $('hr-scenariosgroup');
      // If Library is currently replacing the group, treat this click
      // as a "back" - restore the group view instead of toggling.
      if (libraryDetached) {
        closeScenarioSubFlyouts();
        restoreLibraryToGroup();
        grp.classList.add('open');
        closeOtherFlyouts('hr-scenariosgroup');
        return;
      }
      grp.classList.toggle('open');
      // When the parent Scenarios flyout closes, collapse every nested
      // flyout inside it so they don't flash open on next show.
      if (!grp.classList.contains('open')) {
        var inner = grp.querySelectorAll('.hr-flyout.open');
        for (var z = 0; z < inner.length; z++) inner[z].classList.remove('open');
        closeScenarioSubFlyouts();
      }
      closeOtherFlyouts('hr-scenariosgroup');
      return;
    }
    if (act === 'scenariosmenu') {
      // Replace-the-parent UX: opening Library hides the
      // Scenarios group flyout and re-anchors the Library categories
      // to the same slot. Toggling Library off restores the group.
      var sub = $('hr-scenariossub');
      if (sub.classList.contains('open')) {
        sub.classList.remove('open');
        closeScenarioSubFlyouts();
        restoreLibraryToGroup();
      } else {
        detachLibraryFromGroup();
        sub.classList.add('open');
      }
      return;
    }
    if (act === 'load-scenario') {
      loadScenarioFile();
      menuOpen(false);
      return;
    }
    if (act === 'external-library') {
      // Show the External pane in place of Library. Library must
      // already be detached (the link is inside the Library body, which
      // only renders when Library is the active flyout).
      closeScenarioSubFlyouts();
      if (externalActive) deactivateExternal();
      else                activateExternal();
      return;
    }
    if (/^scenariocat-/.test(act)) {
      var cat = act.slice('scenariocat-'.length);
      var catSub = $('hr-scenariossub-' + cat);
      if (!catSub) return;
      var wasOpen = catSub.classList.contains('open');
      closeScenarioSubFlyouts();
      if (!wasOpen) {
        catSub.classList.add('open');
        if (target) target.setAttribute('aria-expanded', 'true');
      }
      return;
    }
    if (act === 'editmenu') {
      // UI24: Undo / Redo flyout. Refresh the rows' enabled state on open so a
      // not-yet-available action shows greyed (ui.refreshUndoButtons toggles
      // .hr-menu-disabled + aria-disabled on the [data-act=undo|redo] rows).
      var esub = $('hr-editsub');
      esub.classList.toggle('open');
      if (esub.classList.contains('open') && NS.ui.refreshUndoButtons) NS.ui.refreshUndoButtons();
      closeOtherFlyouts('hr-editsub');
      return;
    }
    if (act === 'undo') {
      if (NS.ui.canUndo && !NS.ui.canUndo()) return;   // greyed row - ignore
      NS.ui.undo();
      if (NS.ui.refreshUndoButtons) NS.ui.refreshUndoButtons();
      return;
    }
    if (act === 'redo') {
      if (NS.ui.canRedo && !NS.ui.canRedo()) return;
      NS.ui.redo();
      if (NS.ui.refreshUndoButtons) NS.ui.refreshUndoButtons();
      return;
    }
    if (act === 'settingsmenu') {
      $('hr-settingssub').classList.toggle('open');
      closeOtherFlyouts('hr-settingssub');
      return;
    }
    if (act === 'moremenu') {
      $('hr-moresub').classList.toggle('open');
      closeOtherFlyouts('hr-moresub');
      return;
    }
    if (act === 'getting-started') {
      menuOpen(false);
      showModal(gettingStartedHtml());
      return;
    }
    // scenario-builder must be checked BEFORE the generic /^scenario-/
    // pattern below or the load-by-name handler swallows it and tries
    // to find a scenario named "builder".
    if (act === 'scenario-builder') {
      menuOpen(false);
      showScenarioBuilder();
      return;
    }
    if (/^scenario-/.test(act)) {
      var name = act.slice('scenario-'.length);
      menuOpen(false);
      closeScenLibPopup();                 // also close the header dropdown if that's where the pick came from
      var s = NS.scenarios.loadScenario(name);
      if (s) {
        NS.encoding.clearHash();
        NS.ui.setState(s);
        // ENE-parity: auto-open the notes popup once on load when the
        // CSV row has a non-empty notes field. Title comes from the
        // state code's display title; description + notes from the
        // CSV row.
        var meta = NS.scenarios.getMeta(name);
        if (meta && meta.notes && !hideNotesOn) {
          var title = (s.scenario && s.scenario.title) || meta.name;
          showNotesPopup(title, meta.description || '', meta.notes);
        }
      }
      return;
    }
    if (act === 'show-notes') {
      reopenNotes();
      return;
    }
    if (act === 'cycle-dark-mode') { cycleTheme(); return; }
    if (act === 'hivis') { toggleHiVis(); return; }
    if (act === 'hide-notes') { toggleHideNotes(); return; }
    if (act === 'show-kpis')  { toggleShowKpis(); return; }
    if (act === 'view-only') { if (NS.ui && NS.ui.setViewOnly) NS.ui.setViewOnly(!NS.ui.isViewOnly()); return; }
    if (act === 'toggle-extended-cat') { toggleExtended(); return; }
    if (act === 'tco-report') { showTcoModal(); return; }              // E5
    if (act.indexOf('tco-horizon:') === 0) { showTcoModal(+act.slice(12)); return; }
    if (act === 'power-runtime') { showPowerRuntimeModal(); return; }   // E19
    if (act === 'add-custom') { menuOpen(false); showModal(addCustomHtml()); return; }
    if (act === 'apply-custom') {
      var st3 = NS.ui.getState();
      var entry = {
        id:    $('hr-cd-id').value.trim(),
        name:  $('hr-cd-name').value.trim() || $('hr-cd-id').value.trim(),
        category: $('hr-cd-cat').value,
        u: Math.max(0, +$('hr-cd-u').value | 0),
        cost: +$('hr-cd-cost').value || 0,
        watts: +$('hr-cd-watts').value || 0,
        bwUpBps:   ( +$('hr-cd-up').value   || 0) * 1e9,
        bwDownBps: ( +$('hr-cd-down').value || 0) * 1e9,
        abilities: [],
        vmCapacity: +$('hr-cd-vm').value || 0,
        gpuCount:   +$('hr-cd-gpu').value || 0,
        storageTB:  +$('hr-cd-stg').value || 0
      };
      if (!entry.id) { NS.ui.toast('Custom device needs an id.'); return; }
      NS.room.addCustomCatalog(st3, entry);
      closeModal();
      NS.ui.setState(st3);
      return;
    }
    if (act === 'clear-local') {
      try {
        localStorage.removeItem(TH_KEY);
        localStorage.removeItem(HV_KEY);
        localStorage.removeItem(XC_KEY);
        localStorage.removeItem(HN_KEY);
        localStorage.removeItem(KP_KEY);
        localStorage.removeItem('hotrack.palettePinned');
        localStorage.removeItem('hotrack.paletteW');
        localStorage.removeItem('hotrack.palFilter');
        localStorage.removeItem('hotrack.detailFolded');   // UI34
        localStorage.removeItem('hotrack.bottomFolded');
      } catch (e) {}
      if (NS.ui && NS.ui.resetPanes) NS.ui.resetPanes();
      applyHideNotes(false);   // reflect the cleared toggle in the open menu
      applyShowKpis(false);    // KPIs default OFF
      applyExtended(true);     // UI30: Extended defaults ON
      menuOpen(false);
      NS.ui.toast('Cleared local preferences.');
      return;
    }
    if (act === 'about')      { menuOpen(false); showAbout(); return; }
    if (act === 'modal-close'){ closeModal(); return; }
    // UI40: the Layer pill's name half steps to the next layer.
    if (act === 'cool-cycle') {
      closeLayerPopup();
      if (NS.ui && NS.ui.cycleCoolMode) NS.ui.cycleCoolMode();
      return;
    }
    // UI39: the Layer pull-down: the pill's arrow opens or closes it, and
    // a row shows its layer.
    if (act === 'layer-menu') {
      var lpop = $('hr-layer-popup');
      var lbtn = $('hr-layer-arrow');
      if (!lpop) return;
      var lopen = lpop.hidden;
      if (lopen) { menuOpen(false); closeScenLibPopup(); lpop.innerHTML = buildLayerPopupHtml(); }
      lpop.hidden = !lopen;
      if (lbtn) lbtn.setAttribute('aria-expanded', lopen ? 'true' : 'false');
      return;
    }
    if (act.indexOf('setlayer-') === 0) {
      closeLayerPopup();
      if (NS.ui && NS.ui.setLayer) NS.ui.setLayer(act.slice('setlayer-'.length));
      return;
    }
    // Header "Scenarios" dropdown: toggle (rebuild content fresh).
    if (act === 'scenlib-menu') {
      var pop = $('hr-scenlib-popup');
      var btn = $('hr-scenlib-btn');
      if (!pop) return;
      var open = pop.hidden;
      if (open) { menuOpen(false); closeLayerPopup(); refreshScenLibPopup(); }   // close the other menus first
      pop.hidden = !open;
      if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      return;
    }
  }

  function copyTextarea(id) {
    var ta = $(id);
    if (!ta) return;
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) {}
    if (!ok && navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(ta.value).then(function () {
        NS.ui.toast('Copied.');
      });
    } else if (ok) {
      NS.ui.toast('Copied.');
    }
  }

  function debounce(fn, ms) {
    var t = null;
    return function () {
      var args = arguments, self = this;
      clearTimeout(t);
      t = setTimeout(function () { fn.apply(self, args); }, ms);
    };
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // UI37 (user 2026-12-06, "q3 - 2"): Firefox used to clear the Extended
  // toggle and the palette layout on every boot. It no longer does; every
  // browser remembers them until "Clear All Local Data".

  function init() {
    buildMenu();
    initTheme();
    initHiVis();
    initExtended();
    initHideNotes();
    initShowKpis();
    // Re-render the scenario flyout when files/scenarios.csv finishes
    // loading (HTTP only; file:// keeps the embedded fallback).
    if (NS.scenarios && NS.scenarios.onScenarioLoad) {
      NS.scenarios.onScenarioLoad(refreshScenarioFlyout);
    }

    $('hr-menu-btn').addEventListener('click', function (ev) {
      ev.stopPropagation();
      menuToggle();
    });

    // UI31: fit each hamburger flyout as it opens (every opener adds the
    // 'open' class), and each Scenarios dropdown category as the pointer
    // enters it (those open on :hover).
    var menuEl = $('hr-menu');
    if (menuEl) {                                   // UI32
      menuEl.addEventListener('scroll', refitOpenFlyouts);
      window.addEventListener('resize', function () { if (menuEl.classList.contains('open')) fitMenu(); });
    }
    if (menuEl && typeof MutationObserver === 'function') {
      new MutationObserver(function (muts) {
        for (var i = 0; i < muts.length; i++) {
          var t = muts[i].target;
          if (t.classList && t.classList.contains('hr-flyout') && t.classList.contains('open')) fitFlyout(t);
        }
      }).observe(menuEl, { subtree: true, attributes: true, attributeFilter: ['class'] });
    }
    var scenPop = $('hr-scenlib-popup');
    if (scenPop) {
      scenPop.addEventListener('mouseover', function (ev) {
        var host = ev.target.closest && ev.target.closest('.hr-scenlib-cat-host');
        if (!host || (ev.relatedTarget && host.contains(ev.relatedTarget))) return;
        fitFlyout(host.querySelector('.hr-scenlib-flyout'));
      });
    }

    // UI39: a press anywhere outside the Layer pull-down and its arrow
    // closes it, before the press does anything else (a rack drag, a
    // toolbar button, the pill's name half).
    document.addEventListener('pointerdown', function (ev) {
      var lpop = $('hr-layer-popup');
      var lbtn = $('hr-layer-arrow');
      if (lpop && !lpop.hidden && !lpop.contains(ev.target) && !(lbtn && lbtn.contains(ev.target))) {
        closeLayerPopup();
      }
    }, true);

    document.addEventListener('click', function (ev) {
      // Walk up; route data-act if found, then close menu when click is outside.
      var t = ev.target;
      var handled = false;
      while (t && t !== document) {
        if (t.dataset && t.dataset.act) {
          ev.preventDefault();
          handleAct(t.dataset.act, t);
          handled = true;
          break;
        }
        t = t.parentNode;
      }
      if (!handled) {
        var menu = $('hr-menu');
        var mbtn = $('hr-menu-btn');
        if (menu && menu.classList.contains('open') &&
            !menu.contains(ev.target) && ev.target !== mbtn) {
          menuOpen(false);
        }
        // Close the header Scenarios dropdown on an outside click.
        var pop = $('hr-scenlib-popup');
        var sbtn = $('hr-scenlib-btn');
        if (pop && !pop.hidden && !pop.contains(ev.target) && ev.target !== sbtn) {
          closeScenLibPopup();
        }
      }
    });

    // Click on modal backdrop closes; click on its card does not.
    $('hr-modal').addEventListener('click', function (ev) {
      if (ev.target === this) closeModal();
    });

    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        menuOpen(false);
        closeModal();
        closeScenLibPopup();
        closeLayerPopup();
      }
    });
  }

  NS.menu = {
    setTheme: setTheme,
    toggleHiVis: toggleHiVis,
    extendedEnabled: extendedEnabled,
    extendedTitle: extendedTitle,        // UI33
    toggleExtended: toggleExtended,
    showModal: showModal,
    closeModal: closeModal,
    showNotesPopup: showNotesPopup,
    closeNotesPopup: closeNotesPopup,
    reopenNotes: reopenNotes,
    showScenarioBuilder: showScenarioBuilder,
    closeScenarioBuilder: closeScenarioBuilder,
    showTcoModal: showTcoModal,          // E5: TCO report (also from the details-pane button)
    showPowerRuntimeModal: showPowerRuntimeModal,   // E19: power & runtime report
    kpisEnabled: kpisEnabled,            // top-bar "Show KPIs" pref (read by ui.renderTopReadout)
    init: init
  };
})(window.Hotrack = window.Hotrack || {});
