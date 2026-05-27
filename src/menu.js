/*
 * Hotrack hamburger menu: theme, hi-vis, hide-header, modals, dispatch.
 *
 * Patterned on subatlas/src/menu.js. Persists only theme + hi-vis to
 * localStorage. On Firefox boot, those two keys are cleared so the app
 * resets to defaults (per the Izzy umbrella requirement); location.hash
 * is never touched.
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
  var currentTheme = 'auto';

  function refreshDarkBadge() {
    var el = document.querySelector('[data-role="hr-dark-state"]');
    if (el) el.textContent = LABELS[currentTheme] || 'Auto';
  }
  function applyTheme(mode) {
    if (THEMES.indexOf(mode) < 0) mode = 'auto';
    currentTheme = mode;
    document.documentElement.dataset.theme = mode;
    refreshDarkBadge();
  }
  function initTheme() {
    var p = null;
    try { p = localStorage.getItem(TH_KEY); } catch (e) {}
    applyTheme(THEMES.indexOf(p) >= 0 ? p : 'auto');
  }
  function setTheme(mode) {
    applyTheme(mode);
    try { localStorage.setItem(TH_KEY, mode); } catch (e) {}
  }
  function cycleTheme() { setTheme(NEXT[currentTheme] || 'auto'); }

  function applyHiVis(on) {
    document.documentElement.classList.toggle('hr-hivis', on);
    var b = document.querySelector('#hr-menu [data-act="hivis"]');
    if (b) b.classList.toggle('on', on);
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

  // ── Extended Catalog (vendor-specific entries) ───────────────────────

  var extendedOn = false;
  function extendedEnabled() { return extendedOn; }
  function refreshExtendedBadge() {
    // The toggle now lives in the palette header. Both the badge text
    // and the parent's on-class are updated so CSS can style "on" state.
    var el = document.querySelector('[data-role="hr-extcat-state"]');
    if (el) el.textContent = extendedOn ? 'On' : 'Off';
    var b = document.querySelector('[data-act="toggle-extended-cat"]');
    if (b) b.classList.toggle('on', extendedOn);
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
    applyExtended(v === '1');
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
    m.classList.toggle('open', on);
    b.setAttribute('aria-expanded', on ? 'true' : 'false');
    if (!on) {
      // Close any open flyouts so they don't flash open on next show.
      var fl = m.querySelectorAll('.hr-flyout.open');
      for (var i = 0; i < fl.length; i++) fl[i].classList.remove('open');
    }
  }
  function menuToggle() { menuOpen(!$('hr-menu').classList.contains('open')); }

  // Build the scenario flyout's inner HTML, grouped by tier with a
  // small uppercase header above each group. Tier order follows
  // NS.scenarios.TIER_ORDER; anything outside that list falls into a
  // trailing "Other" group.
  function buildScenarioFlyoutHtml() {
    var lib = NS.scenarios && NS.scenarios.LIBRARY ? NS.scenarios.LIBRARY : [];
    var order = (NS.scenarios && NS.scenarios.TIER_ORDER) ||
                ['Templates', 'Introductory', 'Basic', 'Advanced', 'Complex'];
    var groups = {};
    for (var i = 0; i < lib.length; i++) {
      var s = lib[i];
      var t = s.tier || 'Other';
      (groups[t] = groups[t] || []).push(s);
    }
    var tiers = order.slice();
    for (var k in groups) {
      if (Object.prototype.hasOwnProperty.call(groups, k) && tiers.indexOf(k) < 0) {
        tiers.push(k);
      }
    }
    var html = '';
    for (var j = 0; j < tiers.length; j++) {
      var name = tiers[j];
      var list = groups[name];
      if (!list || !list.length) continue;
      html += '<div class="hr-menu-tier-head">' + esc(name) + '</div>';
      for (var n = 0; n < list.length; n++) {
        html += '<a href="#" data-act="scenario-' + list[n].id + '">' +
                esc(list[n].title) + '</a>';
      }
    }
    return html;
  }

  function refreshScenarioFlyout() {
    var el = $('hr-scenariossub');
    if (el) el.innerHTML = buildScenarioFlyoutHtml();
  }

  function buildMenu() {
    var m = $('hr-menu');
    if (!m) return;
    var scenarioItems = buildScenarioFlyoutHtml();
    m.innerHTML = '' +
      '<a href="#" data-act="new">New build</a>' +
      '<a href="#" data-act="load-code">Load code</a>' +
      '<a href="#" data-act="gen-code">Generate URL/State</a>' +
      '<div class="hr-menu-flyout-host">' +
        '<a href="#" data-act="scenariosmenu">Scenario library ▸</a>' +
        '<div id="hr-scenariossub" class="hr-flyout" role="menu">' + scenarioItems + '</div>' +
      '</div>' +
      '<a href="#" data-act="cycle-dark-mode" title="Light / Dark / Auto (follow OS)">' +
        '<span>Dark Mode</span>' +
        '<span class="hr-menu-state" data-role="hr-dark-state">Auto</span>' +
      '</a>' +
      '<div class="hr-menu-flyout-host">' +
        '<a href="#" data-act="settingsmenu">Settings ▸</a>' +
        '<div id="hr-settingssub" class="hr-flyout" role="menu">' +
          '<a href="#" data-act="add-custom">Add Custom Device</a>' +
          '<a href="#" data-act="edit-room">Edit Room</a>' +
          '<a href="#" data-act="hivis">High-Visibility Mode</a>' +
          '<a href="#" class="hr-menu-danger" data-act="clear-local">Clear All Local Data</a>' +
        '</div>' +
      '</div>' +
      '<div class="hr-menu-flyout-host">' +
        '<a href="#" data-act="moremenu">More ▸</a>' +
        '<div id="hr-moresub" class="hr-flyout" role="menu">' +
          '<a href="#" data-act="getting-started">Getting Started</a>' +
          '<a href="docs/index.html" target="_blank" rel="noopener">Docs</a>' +
          '<a href="#" data-act="about">About</a>' +
        '</div>' +
      '</div>';
  }

  // ── modal ────────────────────────────────────────────────────────────

  function showModal(html) {
    var m = $('hr-modal');
    var body = $('hr-modal-body');
    body.innerHTML = html;
    m.hidden = false;
  }
  function closeModal() {
    var m = $('hr-modal');
    if (m) m.hidden = true;
  }

  function closeOtherFlyouts(keepId) {
    var ids = ['hr-scenariossub', 'hr-settingssub', 'hr-moresub'];
    for (var i = 0; i < ids.length; i++) {
      if (ids[i] === keepId) continue;
      var el = $(ids[i]);
      if (el) el.classList.remove('open');
    }
  }

  function gettingStartedHtml() {
    return [
      '<h2>Getting Started</h2>',
      '<p>Hotrack is a sandbox for designing a small data-center room: pick equipment, ',
      'fit it into racks, watch your power / cooling / budget headroom.</p>',
      '<h3>The three panes</h3>',
      '<ul>',
        '<li><b>Top</b> - overhead view of the room. Walls + a door symbol around the perimeter, ',
        'tiles inside, racks placed on tiles. A heat-diffusion overlay reacts to load.</li>',
        '<li><b>Bottom-left</b> - elevation of the selected rack, with U slots and any devices placed in them.</li>',
        '<li><b>Bottom-right</b> - details for whatever is selected (room / rack / device), plus the issues list.</li>',
      '</ul>',
      '<h3>Try it</h3>',
      '<ol>',
        '<li>Click <b>+ Rack</b> in the top toolbar, then click an empty tile to drop a rack.</li>',
        '<li>Hover the <b>Equipment</b> palette on the left edge (or click the pin to keep it open).</li>',
        '<li>Drag a server onto an empty slot in the rack-elevation pane.</li>',
        '<li>Watch the readout at the top: racks, $ cost, watts vs. cap, BTU vs. cooling.</li>',
        '<li>Grab the door symbol and drop it on any wall to move the entrance.</li>',
      '</ol>',
      '<h3>Saving + sharing</h3>',
      '<p><b>Generate URL/State</b> packages your build into a code or a link. ',
      '<b>Load code</b> brings one back. Faculty hand out URLs with a scenario locked in.</p>',
      '<h3>Scenarios</h3>',
      '<p>Pick one from <b>Scenario library</b> to load a starter room with budget / cooling / ',
      'power constraints set by faculty. Your job is to fit the goal under those caps.</p>',
      '<p class="hr-muted">More detail in the <a href="docs/index.html" target="_blank" rel="noopener">Docs</a> (Student / Faculty / Maintainer pages).</p>',
      '<div class="hr-modal-actions">',
        '<button data-act="modal-close">Got it</button>',
      '</div>'
    ].join('');
  }

  function aboutHtml() {
    var year = new Date().getFullYear();
    return [
      '<img class="hr-modal-logo" src="images/ducky-small-canvas-clear-rack.png" alt="">',
      '<h2>About Hotrack</h2>',
      '<p><b>Hotrack</b> - a data-center build sandbox for teaching ',
      'opportunity cost in rack and room design.</p>',
      '<h3>Author</h3>',
      '<p>Dr. Douglas R. Bowie<br>',
      'J. Warren McClure School of Emerging Communication Technologies<br>',
      '<a href="https://www.ohio.edu/scripps-college/mcclure" ',
      'target="_blank" rel="noopener noreferrer">',
      'ohio.edu/scripps-college/mcclure</a></p>',
      '<p class="hr-muted">&copy; ' + year +
      ' Douglas R. Bowie. All rights reserved.</p>',
      '<p class="hr-muted">Custom-device id collisions on import are ',
      'resolved by overwrite (most-recent wins).</p>',
      '<div class="hr-modal-actions">',
        '<button data-act="modal-close">Close</button>',
      '</div>'
    ].join('');
  }

  function genCodeHtml(code, url) {
    return [
      '<h2>Generate URL/State</h2>',
      '<p class="hr-muted">Hand this code to a student or paste the URL into a chat. ',
      'Long codes (over ~8000 chars) may break in some tools; paste the bare code there instead.</p>',
      '<label class="hr-field"><b>Name</b> <input id="hr-meta-name" placeholder="e.g. Doug B."></label>',
      '<label class="hr-field"><b>Lab</b>  <input id="hr-meta-lab"  placeholder="e.g. ITS-3450-W1"></label>',
      '<label class="hr-field hr-field-block"><b>Code</b><textarea id="hr-code" readonly rows="5">' + esc(code) + '</textarea></label>',
      '<label class="hr-field hr-field-block"><b>URL</b><textarea id="hr-url" readonly rows="3">' + esc(url) + '</textarea></label>',
      '<div class="hr-modal-actions">',
        '<button data-act="copy-code">Copy code</button>',
        '<button data-act="copy-url">Copy URL</button>',
        '<button data-act="modal-close">Close</button>',
      '</div>'
    ].join('');
  }

  function loadCodeHtml() {
    return [
      '<h2>Load code</h2>',
      '<p class="hr-muted">Paste a Hotrack code or a full URL that contains one (anything after <code>#</code>).</p>',
      '<label class="hr-field hr-field-block"><textarea id="hr-load-input" rows="6" placeholder="Paste code or URL here…"></textarea></label>',
      '<div id="hr-load-err" class="hr-err"></div>',
      '<div class="hr-modal-actions">',
        '<button data-act="do-load">Load</button>',
        '<button data-act="modal-close">Cancel</button>',
      '</div>'
    ].join('');
  }

  function editRoomHtml() {
    var st = NS.ui.getState();
    var locked = (st.scenario && st.scenario.locked) || {};
    function dis(key) { return (locked[key] != null) ? ' disabled' : ''; }
    return [
      '<h2>Edit Room</h2>',
      st.scenario ?
        '<p class="hr-muted">Scenario: <b>' + esc(NS.scenarios.getMeta(st.scenario.id).title) +
        '</b> - locked fields are read-only.</p>' : '',
      '<label class="hr-field"><b>Width (tiles)</b>  <input type="number" min="2" max="80" id="hr-room-w" value="' + st.widthTiles + '"></label>',
      '<label class="hr-field"><b>Height (tiles)</b> <input type="number" min="2" max="80" id="hr-room-h" value="' + st.heightTiles + '"></label>',
      '<label class="hr-field"><b>Tile size (ft)</b> <input type="number" min="1" max="6" step="0.5" id="hr-room-tf" value="' + st.tileFeet + '"></label>',
      '<label class="hr-field"><b>Cooling (BTU/hr)</b> <input type="number" min="0" id="hr-room-cb" value="' + st.coolingBtu + '"' + dis('coolingBtu') + '></label>',
      '<label class="hr-field"><b>Power (W)</b>      <input type="number" min="0" id="hr-room-pw" value="' + st.powerWatts + '"' + dis('powerWatts') + '></label>',
      '<div class="hr-modal-actions">',
        '<button data-act="apply-room">Apply</button>',
        '<button data-act="modal-close">Cancel</button>',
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
    if (act === 'load-code') {
      menuOpen(false);
      showModal(loadCodeHtml());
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
    if (act === 'copy-code') { copyTextarea('hr-code'); return; }
    if (act === 'copy-url')  { copyTextarea('hr-url');  return; }
    if (act === 'scenariosmenu') {
      $('hr-scenariossub').classList.toggle('open');
      closeOtherFlyouts('hr-scenariossub');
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
    if (/^scenario-/.test(act)) {
      var id = act.slice('scenario-'.length);
      menuOpen(false);
      var s = NS.scenarios.loadScenario(id);
      if (s) {
        NS.encoding.clearHash();
        NS.ui.setState(s);
      }
      return;
    }
    if (act === 'cycle-dark-mode') { cycleTheme(); return; }
    if (act === 'hivis') { toggleHiVis(); return; }
    if (act === 'toggle-extended-cat') { toggleExtended(); return; }
    if (act === 'edit-room') {
      menuOpen(false);
      showModal(editRoomHtml());
      return;
    }
    if (act === 'apply-room') {
      var st2 = NS.ui.getState();
      var locked = (st2.scenario && st2.scenario.locked) || {};
      var patch = {
        widthTiles:  +$('hr-room-w').value,
        heightTiles: +$('hr-room-h').value,
        tileFeet:    +$('hr-room-tf').value
      };
      if (locked.coolingBtu == null) patch.coolingBtu = +$('hr-room-cb').value;
      if (locked.powerWatts == null) patch.powerWatts = +$('hr-room-pw').value;
      NS.room.editRoom(st2, patch);
      closeModal();
      NS.ui.setState(st2);
      return;
    }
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
        localStorage.removeItem('hotrack.palettePinned');
        localStorage.removeItem('hotrack.paletteW');
        localStorage.removeItem('hotrack.palFilter');
      } catch (e) {}
      menuOpen(false);
      NS.ui.toast('Cleared local preferences.');
      return;
    }
    if (act === 'about')      { menuOpen(false); showModal(aboutHtml()); return; }
    if (act === 'modal-close'){ closeModal(); return; }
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

  // ── Firefox reset (theme/hi-vis only; never touches location.hash) ───

  function resetFFDefaults() {
    if (!/Firefox\//.test(navigator.userAgent)) return;
    try {
      localStorage.removeItem(TH_KEY);
      localStorage.removeItem(HV_KEY);
      localStorage.removeItem(XC_KEY);
      localStorage.removeItem('hotrack.palettePinned');
      localStorage.removeItem('hotrack.paletteW');
      localStorage.removeItem('hotrack.palFilter');
    } catch (e) {}
  }

  function init() {
    resetFFDefaults();
    buildMenu();
    initTheme();
    initHiVis();
    initExtended();
    // Re-render the scenario flyout when files/scenarios.csv finishes
    // loading (HTTP only; file:// keeps the embedded fallback).
    if (NS.scenarios && NS.scenarios.onScenarioLoad) {
      NS.scenarios.onScenarioLoad(refreshScenarioFlyout);
    }

    $('hr-menu-btn').addEventListener('click', function (ev) {
      ev.stopPropagation();
      menuToggle();
    });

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
      }
    });
  }

  NS.menu = {
    setTheme: setTheme,
    toggleHiVis: toggleHiVis,
    extendedEnabled: extendedEnabled,
    toggleExtended: toggleExtended,
    showModal: showModal,
    closeModal: closeModal,
    init: init
  };
})(window.Hotrack = window.Hotrack || {});
