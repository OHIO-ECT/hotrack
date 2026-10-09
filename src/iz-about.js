/*
 * iz-about.js: the standard About box for every ECT app (Izzy Tools on W:,
 * ENE, and the apps on apps-01). One file, no dependencies, works from
 * file:// and from any server.
 *
 * CANONICAL COPY: W:\tools\nightshift\src\iz-about.js (repo OHIO-ECT/nightshift).
 * Every other app carries an identical copy. Change it here, then recopy it
 * everywhere; never edit a copy in place, or the apps drift apart again.
 *
 * The look is Nightshift's About box (user direction, 2026-10-07: "I want the
 * Nightshift about box to be the standard about box format. Make all other
 * apps match that."), which itself followed gHost Build's: a 420px card with a
 * dark green title bar and close icon, the app's logo centred over its name and
 * a one-line description, one paragraph on what the app does, an Author block,
 * an Ohio University block with Scripps and the McClure School as a link, the
 * Ohio logo on a white tile, and the copyright under a hairline, with a footer
 * strip holding a solid Close.
 *
 * It brings its own frame and colours, so it looks the same whatever the
 * app's own modals look like, and it reads the app's theme only to choose
 * light or dark.
 *
 * Usage:
 *
 *   IzAbout.show({
 *     name: 'Nightshift',                        // required
 *     sub: 'SOC alert triage simulator',         // one line under the name
 *     about: 'What the app does, one paragraph.', // string, or array of paragraphs
 *     logo: 'images/ducky.png',                  // the app's own mark, shown at 96px
 *     ohioLogo: '../Ohio-Primary-Logo.png',      // where this app keeps the Ohio logo
 *     authors: ['Dr. Douglas R. Bowie'],         // optional, this is the default
 *     license: 'MIT License.',                   // optional, this is the default;
 *                                                // false leaves the sentence out
 *     copyright: 'Douglas R. Bowie',             // optional holder for a personal app;
 *                                                // the default is Ohio University, ECT Dept.
 *     dark: function () { return ...; },         // optional, else read from the page
 *     hiVis: function () { return ...; },        // optional, High-Visibility inks
 *     fontSize: function () { return 13; }       // optional base px (13), scales the box
 *   });
 *
 * The McClure link is an outbound link, not a resource: the box loads nothing
 * from it, so it behaves the same offline and passes the shared scan.
 *
 * The file is stored with LF line endings everywhere, so the sha256 of every
 * copy matches the canonical one on disk, in git, and on the servers.
 */
(function (root) {
  'use strict';

  var CSS = [
    '.iz-about-overlay{position:fixed;inset:0;z-index:100000;display:flex;align-items:center;justify-content:center;',
    'padding:20px;box-sizing:border-box;background:rgba(2,66,48,0.45);',
    "font-family:'Segoe UI',Arial,sans-serif;font-size:var(--iz-about-fs,13px);line-height:normal;text-align:left;}",
    '.iz-about-overlay *,.iz-about-overlay *::before,.iz-about-overlay *::after{box-sizing:border-box;}',
    '.iz-about-card{display:flex;flex-direction:column;width:100%;max-width:424px;max-height:88vh;overflow:hidden;',
    'background:#ffffff;color:#16181a;border:2px solid #00694E;border-radius:10px;box-shadow:0 10px 40px rgba(0,0,0,0.2);}',
    '.iz-about-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:12px 18px;',
    'background:#024230;color:#ffffff;font-weight:700;font-size:calc(var(--iz-about-fs,13px)*1.35);cursor:move;user-select:none;}',
    '.iz-about-head span{margin:0;}',
    '.iz-about-x{background:transparent;color:#ffffff;border:none;border-radius:4px;padding:4px 8px;margin:0;',
    'font:inherit;font-weight:400;font-size:calc(var(--iz-about-fs,13px)*1.35);line-height:1;cursor:pointer;}',
    '.iz-about-x:hover{background:rgba(255,255,255,0.15);}',
    '.iz-about-body{overflow-y:auto;padding:18px;font-size:calc(var(--iz-about-fs,13px)*1.08);}',
    '.iz-about-top{display:flex;flex-direction:column;align-items:center;gap:6px;text-align:center;margin-bottom:4px;}',
    '.iz-about-top img{width:96px;height:96px;object-fit:contain;}',
    '.iz-about-name{margin:0;padding:0;font-size:calc(var(--iz-about-fs,13px)*1.4);font-weight:700;color:#024230;',
    'text-transform:none;letter-spacing:0;line-height:normal;border:none;}',
    '.iz-about-sub{color:#5d6169;}',
    '.iz-about-body p{margin:1em 0;line-height:normal;}',
    '.iz-about-subhead{margin:14px 0 4px;font-size:calc(var(--iz-about-fs,13px)*0.86);font-weight:700;',
    'text-transform:uppercase;letter-spacing:0.06em;color:#756E65;}',
    '.iz-about-body a,.iz-about-body a:visited{color:#00694E;text-decoration:underline;}',
    '.iz-about-ohio{box-sizing:content-box !important;display:block;margin:16px auto 0;max-width:180px;background:#ffffff;padding:6px;border-radius:6px;}',
    '.iz-about-copy{margin:16px 0 0 !important;padding-top:10px;border-top:1px solid #C8CDB0;',
    'font-size:calc(var(--iz-about-fs,13px)*0.86);color:#5d6169;}',
    '.iz-about-foot{display:flex;justify-content:flex-end;gap:10px;flex-wrap:wrap;padding:12px 18px;',
    'border-top:1px solid #C8CDB0;background:#f4f5f2;}',
    '.iz-about-close{margin:0;padding:7px 18px;border:2px solid #00694E;border-radius:6px;background:#00694E;color:#ffffff;',
    "font-family:inherit;font-weight:700;font-size:calc(var(--iz-about-fs,13px)*1.08);line-height:normal;cursor:pointer;}",
    '.iz-about-close:hover{background:#024230;border-color:#024230;}',
    '.iz-about-overlay.iz-dark{background:rgba(0,0,0,0.6);}',
    '.iz-dark .iz-about-card{background:#171b1d;color:#e6e9e4;border-color:#4fbf95;box-shadow:0 10px 40px rgba(0,0,0,0.5);}',
    '.iz-dark .iz-about-head{background:#2C8264;}',
    '.iz-dark .iz-about-name{color:#4fbf95;}',
    '.iz-dark .iz-about-sub,.iz-dark .iz-about-copy{color:#9aa2a6;}',
    '.iz-dark .iz-about-subhead{color:#9DA39B;}',
    '.iz-dark .iz-about-body a,.iz-dark .iz-about-body a:visited{color:#4fbf95;}',
    '.iz-dark .iz-about-copy,.iz-dark .iz-about-foot{border-top-color:#3A4046;}',
    '.iz-dark .iz-about-foot{background:#101314;}',
    '.iz-dark .iz-about-close{background:#4fbf95;border-color:#4fbf95;color:#06120e;}',
    '.iz-dark .iz-about-close:hover{background:#7fd9b6;border-color:#7fd9b6;}',
    // High-Visibility: full-strength ink, plain panels, heavier text.
    '.iz-hivis .iz-about-card{color:#000000;font-weight:600;}',
    '.iz-hivis .iz-about-sub,.iz-hivis .iz-about-copy{color:#26292c;}',
    '.iz-hivis .iz-about-foot{background:#ffffff;}',
    '.iz-dark.iz-hivis .iz-about-card{background:#000000;color:#ffffff;}',
    '.iz-dark.iz-hivis .iz-about-sub,.iz-dark.iz-hivis .iz-about-copy{color:#e2e6e8;}',
    '.iz-dark.iz-hivis .iz-about-foot{background:#000000;}'
  ].join('');

  var MCCLURE = 'https://www.ohio.edu/scripps-college/mcclure';
  var open = null;   // the open box, or null

  function injectCss() {
    if (document.getElementById('iz-about-css')) return;
    var s = document.createElement('style');
    s.id = 'iz-about-css';
    s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // The app's theme in effect, read the ways the ECT apps mark it.
  function pageIsDark() {
    var h = document.documentElement, b = document.body || h;
    var attr = (h.getAttribute('data-theme') || b.getAttribute('data-theme') ||
      h.getAttribute('data-bs-theme') || '').toLowerCase();
    if (attr === 'dark') return true;
    if (attr === 'light') return false;
    if (h.classList.contains('dark') || b.classList.contains('dark') ||
        h.classList.contains('dark-mode') || b.classList.contains('dark-mode')) return true;
    return false;
  }

  function close() {
    if (!open) return;
    var o = open;
    open = null;
    document.removeEventListener('keydown', o.onKey, true);
    if (o.overlay.parentNode) o.overlay.parentNode.removeChild(o.overlay);
    if (o.returnTo && o.returnTo.focus) { try { o.returnTo.focus(); } catch (e) { /* gone */ } }
  }

  function show(opts) {
    opts = opts || {};
    close();
    injectCss();

    var name = opts.name || document.title || 'About';
    var overlay = el('div', 'iz-about-overlay');
    var dark = typeof opts.dark === 'function' ? !!opts.dark() : (opts.dark != null ? !!opts.dark : pageIsDark());
    if (dark) overlay.classList.add('iz-dark');
    if (typeof opts.hiVis === 'function' ? opts.hiVis() : opts.hiVis) overlay.classList.add('iz-hivis');
    var fs = typeof opts.fontSize === 'function' ? opts.fontSize() : opts.fontSize;
    if (fs) overlay.style.setProperty('--iz-about-fs', (+fs) + 'px');

    var card = el('div', 'iz-about-card');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', 'iz-about-title');

    var head = el('div', 'iz-about-head');
    var title = el('span', null, 'About ' + name);
    title.id = 'iz-about-title';
    head.appendChild(title);
    var x = el('button', 'iz-about-x', '\u2715');
    x.type = 'button';
    x.title = 'Close';
    x.setAttribute('aria-label', 'Close');
    head.appendChild(x);
    card.appendChild(head);

    var body = el('div', 'iz-about-body');
    var top = el('div', 'iz-about-top');
    if (opts.logo) {
      var logo = el('img');
      logo.src = opts.logo;
      logo.alt = '';
      top.appendChild(logo);
    }
    var nm = el('div');
    nm.appendChild(el('div', 'iz-about-name', name));
    if (opts.sub) nm.appendChild(el('div', 'iz-about-sub', opts.sub));
    top.appendChild(nm);
    body.appendChild(top);

    [].concat(opts.about || []).forEach(function (para) { body.appendChild(el('p', null, para)); });

    var authors = opts.authors || ['Dr. Douglas R. Bowie'];
    body.appendChild(el('div', 'iz-about-subhead', authors.length > 1 ? 'Authors' : 'Author'));
    authors.forEach(function (a) { body.appendChild(el('div', null, a)); });

    body.appendChild(el('div', 'iz-about-subhead', 'Ohio University'));
    body.appendChild(el('div', null, 'Scripps College of Communication'));
    var school = el('a', null, 'J. Warren McClure School of Emerging Communication Technologies');
    school.href = MCCLURE;
    school.target = '_blank';
    school.rel = 'noopener';
    var line = el('div');
    line.appendChild(school);
    body.appendChild(line);

    if (opts.ohioLogo) {
      var ohio = el('img', 'iz-about-ohio');
      ohio.src = opts.ohioLogo;
      ohio.alt = 'Ohio University';
      body.appendChild(ohio);
    }

    // The license sentence must say what the repo's LICENSE says. An app with
    // no license passes false rather than borrowing MIT. The holder is Ohio
    // University, ECT Dept. for a department app; a personal app names its own
    // (user, 2026-10-07), which keeps the Ohio University block as affiliation.
    var lic = opts.license === false ? '' : ' ' + (opts.license || 'MIT License.');
    var holder = String(opts.copyright || 'Ohio University, ECT Dept.').replace(/\.?$/, '.');
    body.appendChild(el('p', 'iz-about-copy', '\u00A9 ' + new Date().getFullYear() +
      ' ' + holder + lic));
    card.appendChild(body);

    var foot = el('div', 'iz-about-foot');
    var btn = el('button', 'iz-about-close', 'Close');
    btn.type = 'button';
    foot.appendChild(btn);
    card.appendChild(foot);
    overlay.appendChild(card);

    // Every way out goes through close(): the icon, Close, the backdrop, Escape.
    x.addEventListener('click', close);
    btn.addEventListener('click', close);
    overlay.addEventListener('mousedown', function (ev) { if (ev.target === overlay) close(); });
    var onKey = function (ev) {
      if (ev.key === 'Escape') { ev.stopPropagation(); ev.preventDefault(); close(); }
    };
    document.addEventListener('keydown', onKey, true);

    // The title bar drags the card, as the house modals do.
    var drag = null, dx = 0, dy = 0;
    head.addEventListener('pointerdown', function (ev) {
      if (ev.target === x || ev.button !== 0) return;
      drag = { x: ev.clientX - dx, y: ev.clientY - dy };
      head.setPointerCapture && head.setPointerCapture(ev.pointerId);
    });
    head.addEventListener('pointermove', function (ev) {
      if (!drag) return;
      dx = ev.clientX - drag.x;
      dy = ev.clientY - drag.y;
      card.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
    });
    head.addEventListener('pointerup', function () { drag = null; });

    open = { overlay: overlay, onKey: onKey, returnTo: document.activeElement };
    document.body.appendChild(overlay);
    btn.focus();
    return overlay;
  }

  root.IzAbout = { show: show, close: close, isOpen: function () { return !!open; } };
})(window);
