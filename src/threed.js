/*
 * Hotrack 3D view (3D1): a full-window WebGL render of the current build
 * for walk-through / fly-through. Self-contained raw WebGL - no external
 * library, no build step (matches the IIFE-on-window.Hotrack pattern and
 * the "source files ARE the deployed app" rule). All geometry is
 * procedural (extruded boxes), so no image assets ship.
 *
 * It is a READ-ONLY projection of the DOM-free room model (racks, walls,
 * door, devices). It never mutates state. Launched from the hamburger
 * "3D View" item; takes over the whole window with an Exit control.
 *
 * First increment: floor + perimeter walls (with the door gap) + racks
 * (dark frames with category-colored device bands), orbit + walk + fly
 * camera. Cooling/connections/heat overlays are a follow-up.
 */
(function (NS) {
  'use strict';

  var UNIT_H = 0.05;            // world height per rack-U (48U -> 2.4 tiles tall)
  var WALL_H = 0.85, WALL_T = 0.12;

  var CAT_RGB = {
    server: [0.227, 0.486, 0.412], switch: [0.176, 0.376, 0.510],
    nas:    [0.478, 0.349, 0.157], gpu:    [0.490, 0.184, 0.361],
    ups:    [0.349, 0.310, 0.141], pdu:    [0.239, 0.275, 0.329],
    other:  [0.314, 0.376, 0.376]
  };
  function catRgb(c) { return CAT_RGB[c] || CAT_RGB.other; }
  function hexRgb(h) {
    if (!h) return null;
    var m = /^#?([0-9a-f]{6})$/i.exec(String(h));
    if (!m) return null;
    var n = parseInt(m[1], 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }

  // ── tiny mat4 (column-major) ──────────────────────────────────────────
  function perspective(fovy, aspect, near, far) {
    var f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
    return [f / aspect,0,0,0, 0,f,0,0, 0,0,(far+near)*nf,-1, 0,0,2*far*near*nf,0];
  }
  function lookAt(e, c, up) {
    var z0=e[0]-c[0], z1=e[1]-c[1], z2=e[2]-c[2];
    var zl=1/(Math.hypot(z0,z1,z2)||1); z0*=zl; z1*=zl; z2*=zl;
    var x0=up[1]*z2-up[2]*z1, x1=up[2]*z0-up[0]*z2, x2=up[0]*z1-up[1]*z0;
    var xl=Math.hypot(x0,x1,x2); xl = xl ? 1/xl : 0; x0*=xl; x1*=xl; x2*=xl;
    var y0=z1*x2-z2*x1, y1=z2*x0-z0*x2, y2=z0*x1-z1*x0;
    return [x0,y0,z0,0, x1,y1,z1,0, x2,y2,z2,0,
      -(x0*e[0]+x1*e[1]+x2*e[2]), -(y0*e[0]+y1*e[1]+y2*e[2]), -(z0*e[0]+z1*e[1]+z2*e[2]), 1];
  }
  function mul(a, b) {
    var o = new Array(16);
    for (var c = 0; c < 4; c++) for (var r = 0; r < 4; r++) {
      o[c*4+r] = a[r]*b[c*4] + a[4+r]*b[c*4+1] + a[8+r]*b[c*4+2] + a[12+r]*b[c*4+3];
    }
    return o;
  }

  // ── geometry: append an axis-aligned box (24 verts of flat-shaded tris) ─
  function pushBox(P, N, C, x0,y0,z0, x1,y1,z1, col) {
    var v = [[x0,y0,z0],[x1,y0,z0],[x1,y1,z0],[x0,y1,z0],[x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1]];
    var faces = [
      {i:[0,2,1,0,3,2], n:[0,0,-1]}, {i:[4,5,6,4,6,7], n:[0,0,1]},
      {i:[4,7,3,4,3,0], n:[-1,0,0]}, {i:[1,2,6,1,6,5], n:[1,0,0]},
      {i:[4,0,1,4,1,5], n:[0,-1,0]}, {i:[3,7,6,3,6,2], n:[0,1,0]}
    ];
    for (var f = 0; f < 6; f++) {
      var fa = faces[f];
      for (var k = 0; k < 6; k++) {
        var c = v[fa.i[k]];
        P.push(c[0],c[1],c[2]); N.push(fa.n[0],fa.n[1],fa.n[2]); C.push(col[0],col[1],col[2]);
      }
    }
  }

  // A horizontal cell quad (normal up) with a colour at each of its four
  // corners; the rasterizer interpolates between them, so a grid of these
  // reads as a smooth gradient instead of flat blocks. Corner order:
  // c0=(x,z) c1=(x+1,z) c2=(x+1,z+1) c3=(x,z+1).
  function pushHeatQuad(P, N, C, x, z, y, c0, c1, c2, c3) {
    function v(px, pz, c) { P.push(px, y, pz); N.push(0,1,0); C.push(c[0],c[1],c[2]); }
    v(x,z,c0); v(x+1,z,c1); v(x+1,z+1,c2);
    v(x,z,c0); v(x+1,z+1,c2); v(x,z+1,c3);
  }

  // Hot-side direction for a rack orientation, in (dx,dz) tile units.
  function hotDir(o) {
    switch (o) { case 'S': return [0,1]; case 'E': return [1,0]; case 'W': return [-1,0]; default: return [0,-1]; }
  }

  // Build the merged scene geometry from room state. `heat` (optional) is
  // an engine.computeHeatField result; when present the floor is tinted
  // per tile so hot zones read spatially (mirrors the 2D overlay).
  function buildScene(st, heat) {
    var P = [], N = [], C = [];
    var W = st.widthTiles, H = st.heightTiles;

    // floor (dark base) + optional smooth heat tint painted on top
    var FB = [0.10, 0.12, 0.13];
    pushBox(P,N,C, 0,-0.06,0, W,0,H, FB);
    if (heat && heat.max > 0 && NS.engine && NS.engine.heatColorRGB) {
      // Per-CORNER colours (averaged from the up-to-4 adjacent cells, with
      // out-of-room treated as 0). Interpolating these across each cell
      // quad gives a smooth gradient + a soft fade to the dark floor at the
      // plume edge, matching the 2D overlay's bilinear look.
      function tAt(x, z) { return (x < 0 || z < 0 || x >= W || z >= H) ? 0 : heat.field[z*W+x] / heat.max; }
      var CW = W + 1, cc = new Array(CW * (H + 1)), chot = new Array(CW * (H + 1));
      for (var cz = 0; cz <= H; cz++) {
        for (var cx = 0; cx <= W; cx++) {
          var t = (tAt(cx-1,cz-1) + tAt(cx,cz-1) + tAt(cx-1,cz) + tAt(cx,cz)) / 4;
          var idx = cz*CW + cx;
          chot[idx] = t >= 0.012;
          var w = (t < 0.02) ? 0 : Math.min(1, 0.12 + 0.88*t);
          var rgb = NS.engine.heatColorRGB(t);
          cc[idx] = [ FB[0] + (rgb.r/255 - FB[0])*w, FB[1] + (rgb.g/255 - FB[1])*w, FB[2] + (rgb.b/255 - FB[2])*w ];
        }
      }
      for (var z = 0; z < H; z++) {
        for (var x = 0; x < W; x++) {
          var i0 = z*CW+x, i1 = z*CW+(x+1), i2 = (z+1)*CW+(x+1), i3 = (z+1)*CW+x;
          if (!(chot[i0] || chot[i1] || chot[i2] || chot[i3])) continue;   // fully-cold cell -> bare floor
          pushHeatQuad(P,N,C, x, z, 0.004, cc[i0], cc[i1], cc[i2], cc[i3]);
        }
      }
    }

    // walls with a door gap
    var door = (NS.room.effectiveDoor ? NS.room.effectiveDoor(st) : (st.door || { wall:'s', pos:Math.floor(W/2) }));
    var wcol = [0.42,0.40,0.36];
    function wallX(z0, z1) {  // north/south walls run along X; split around a door gap
      var gap = (door.wall === 'n' && z0 < WALL_T) || (door.wall === 's' && z0 > H - WALL_T - 0.01);
      if (gap) {
        var p = door.pos;
        if (p > 0)     pushBox(P,N,C, 0,0,z0, p,WALL_H,z1, wcol);
        if (p+1 < W)   pushBox(P,N,C, p+1,0,z0, W,WALL_H,z1, wcol);
      } else pushBox(P,N,C, 0,0,z0, W,WALL_H,z1, wcol);
    }
    function wallZ(x0, x1) {  // east/west walls run along Z
      var gap = (door.wall === 'w' && x0 < WALL_T) || (door.wall === 'e' && x0 > W - WALL_T - 0.01);
      if (gap) {
        var p = door.pos;
        if (p > 0)     pushBox(P,N,C, x0,0,0, x1,WALL_H,p, wcol);
        if (p+1 < H)   pushBox(P,N,C, x0,0,p+1, x1,WALL_H,H, wcol);
      } else pushBox(P,N,C, x0,0,0, x1,WALL_H,H, wcol);
    }
    wallX(0, WALL_T);             // north
    wallX(H - WALL_T, H);         // south
    wallZ(0, WALL_T);             // west
    wallZ(W - WALL_T, W);         // east

    // racks
    var racks = st.racks || [];
    for (var i = 0; i < racks.length; i++) {
      var r = racks[i], gx = r.gridCell[0], gy = r.gridCell[1];
      var hd = hotDir(r.orientation);
      // footprint: anchor tile + 0.5 tile into the hot side
      var x0 = gx + (hd[0] < 0 ? -0.5 : 0), x1 = gx + 1 + (hd[0] > 0 ? 0.5 : 0);
      var z0 = gy + (hd[1] < 0 ? -0.5 : 0), z1 = gy + 1 + (hd[1] > 0 ? 0.5 : 0);
      var ru = r.rackUnits || 48, rh = ru * UNIT_H;
      var frame = hexRgb(r.color) || [0.11,0.17,0.15];
      pushBox(P,N,C, x0,0,z0, x1,rh,z1, frame);
      // device bands - protrude slightly so they read against the frame
      var e = 0.035, slots = r.slots || [];
      for (var u = 0; u < slots.length; u++) {
        var sl = slots[u];
        if (!sl || !sl.cid) continue;
        var ent = NS.data.getEntry(sl.cid, st.customCatalog);
        if (!ent) continue;
        var span = ent.u || 1;
        var by0 = u * UNIT_H + 0.004, by1 = (u + span) * UNIT_H - 0.004;
        pushBox(P,N,C, x0-e,by0,z0-e, x1+e,by1,z1+e, catRgb(ent.category));
      }
    }
    return { pos: new Float32Array(P), nrm: new Float32Array(N), col: new Float32Array(C), count: P.length/3, W: W, H: H };
  }

  // ── GL plumbing ───────────────────────────────────────────────────────
  var VS = 'attribute vec3 aPos;attribute vec3 aNormal;attribute vec3 aColor;' +
    'uniform mat4 uMVP;varying vec3 vN;varying vec3 vC;' +
    'void main(){gl_Position=uMVP*vec4(aPos,1.0);vN=aNormal;vC=aColor;}';
  var FS = 'precision mediump float;varying vec3 vN;varying vec3 vC;uniform vec3 uLight;' +
    'void main(){float d=max(dot(normalize(vN),uLight),0.0);float l=0.38+0.62*d;gl_FragColor=vec4(vC*l,1.0);}';

  function compile(gl, type, src) {
    var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  }

  // ── module state ──────────────────────────────────────────────────────
  var overlay = null, gl = null, prog = null, scene = null, raf = 0;
  var listeners = [], buffers = [];
  var cam = null;   // { az, el, dist, target:[x,y,z], eye:[], mode }
  var curState = null, heatField = null, showHeat = false;

  function on(el, ev, fn, opts) { el.addEventListener(ev, fn, opts); listeners.push([el, ev, fn, opts]); }

  function open(st) {
    if (overlay) return;
    if (!st) st = NS.ui && NS.ui.getState && NS.ui.getState();
    if (!st) return;

    overlay = document.createElement('div');
    overlay.className = 'hr-3d';
    overlay.innerHTML =
      '<canvas class="hr-3d-canvas"></canvas>' +
      '<div class="hr-3d-bar">' +
        '<span class="hr-3d-title">3D View</span>' +
        '<span class="hr-3d-hint">Drag to orbit · Wheel to zoom · W/A/S/D + Q/E to fly · Esc to exit</span>' +
        '<button type="button" class="hr-3d-toggle" data-3d="heat" aria-pressed="false" title="Toggle the heat-field floor overlay">Heat</button>' +
        '<button type="button" class="hr-3d-exit" aria-label="Exit 3D view">Exit 3D</button>' +
      '</div>';
    document.body.appendChild(overlay);
    document.documentElement.classList.add('hr-3d-active');

    var canvas = overlay.querySelector('.hr-3d-canvas');
    try { gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl'); } catch (e) { gl = null; }
    if (!gl) { showFallback(); return; }

    prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    gl.useProgram(prog);
    gl.enable(gl.DEPTH_TEST);
    gl.clearColor(0.04, 0.06, 0.07, 1);

    curState = st;
    showHeat = false;
    heatField = (NS.engine && NS.engine.computeHeatField) ? NS.engine.computeHeatField(st, st) : null;

    scene = buildScene(st, null);
    uploadScene();

    // camera framed on the room
    var span = Math.max(scene.W, scene.H);
    cam = { az: -0.9, el: 0.75, dist: span * 1.25,
            target: [scene.W/2, 0.8, scene.H/2] };

    wireInput(canvas);
    var ht = overlay.querySelector('[data-3d="heat"]');
    if (ht) on(ht, 'click', function () {
      showHeat = !showHeat;
      ht.classList.toggle('on', showHeat);
      ht.setAttribute('aria-pressed', showHeat ? 'true' : 'false');
      rebuild();
    });
    resize();
    on(window, 'resize', resize);
    render();
  }

  function bindBuffer(attr, data, size) {
    var b = gl.createBuffer();
    buffers.push(b);
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    var loc = gl.getAttribLocation(prog, attr);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
  }

  function uploadScene() {
    for (var i = 0; i < buffers.length; i++) gl.deleteBuffer(buffers[i]);
    buffers = [];
    bindBuffer('aPos', scene.pos, 3);
    bindBuffer('aNormal', scene.nrm, 3);
    bindBuffer('aColor', scene.col, 3);
  }

  function rebuild() {
    if (!gl || !curState) return;
    scene = buildScene(curState, showHeat ? heatField : null);
    uploadScene();
    render();
  }

  function eyePos() {
    var ce = Math.cos(cam.el), se = Math.sin(cam.el), ca = Math.cos(cam.az), sa = Math.sin(cam.az);
    return [ cam.target[0] + cam.dist * ce * sa,
             cam.target[1] + cam.dist * se,
             cam.target[2] + cam.dist * ce * ca ];
  }

  function resize() {
    if (!overlay) return;
    var canvas = overlay.querySelector('.hr-3d-canvas');
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var w = overlay.clientWidth, h = overlay.clientHeight;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
    gl.viewport(0, 0, canvas.width, canvas.height);
    render();
  }

  function render() {
    if (!gl || !scene) return;
    var canvas = overlay.querySelector('.hr-3d-canvas');
    var aspect = canvas.width / Math.max(1, canvas.height);
    var proj = perspective(Math.PI / 3.4, aspect, 0.05, 500);
    var view = lookAt(eyePos(), cam.target, [0, 1, 0]);
    var mvp = mul(proj, view);
    gl.uniformMatrix4fv(gl.getUniformLocation(prog, 'uMVP'), false, new Float32Array(mvp));
    var L = [0.45, 0.92, 0.35], ll = 1 / Math.hypot(L[0],L[1],L[2]);
    gl.uniform3f(gl.getUniformLocation(prog, 'uLight'), L[0]*ll, L[1]*ll, L[2]*ll);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, scene.count);
  }

  function wireInput(canvas) {
    var drag = null;
    on(canvas, 'pointerdown', function (ev) {
      drag = { x: ev.clientX, y: ev.clientY };
      try { canvas.setPointerCapture(ev.pointerId); } catch (e) {}
    });
    on(canvas, 'pointermove', function (ev) {
      if (!drag) return;
      cam.az -= (ev.clientX - drag.x) * 0.008;
      cam.el = Math.max(0.05, Math.min(1.5, cam.el + (ev.clientY - drag.y) * 0.006));
      drag.x = ev.clientX; drag.y = ev.clientY;
      render();
    });
    on(canvas, 'pointerup', function () { drag = null; });
    on(canvas, 'pointercancel', function () { drag = null; });
    on(canvas, 'wheel', function (ev) {
      ev.preventDefault();
      cam.dist = Math.max(0.6, Math.min(200, cam.dist * (ev.deltaY > 0 ? 1.12 : 1 / 1.12)));
      render();
    }, { passive: false });

    on(overlay.querySelector('.hr-3d-exit'), 'click', close);
    on(document, 'keydown', function (ev) {
      if (ev.key === 'Escape') { escClose(ev); return; }
      // Fly: move the camera target along the view's ground plane + vertical.
      var step = 0.5, ca = Math.cos(cam.az), sa = Math.sin(cam.az);
      var k = ev.key.toLowerCase(), moved = true;
      if (k === 'w')      { cam.target[0] -= step * sa; cam.target[2] -= step * ca; }
      else if (k === 's') { cam.target[0] += step * sa; cam.target[2] += step * ca; }
      else if (k === 'a') { cam.target[0] -= step * ca; cam.target[2] += step * sa; }
      else if (k === 'd') { cam.target[0] += step * ca; cam.target[2] -= step * sa; }
      else if (k === 'q') { cam.target[1] += step; }
      else if (k === 'e') { cam.target[1] = Math.max(0, cam.target[1] - step); }
      else moved = false;
      if (moved) { ev.preventDefault(); render(); }
    });
  }

  // Shown when WebGL can't be obtained: drop the (blank) canvas + hint and
  // present a centered explanation with a way back to the 2D app.
  function showFallback() {
    overlay.classList.add('hr-3d-nogl');
    var cv = overlay.querySelector('.hr-3d-canvas'); if (cv && cv.parentNode) cv.parentNode.removeChild(cv);
    var hint = overlay.querySelector('.hr-3d-hint'); if (hint && hint.parentNode) hint.parentNode.removeChild(hint);
    var panel = document.createElement('div');
    panel.className = 'hr-3d-fallback';
    panel.innerHTML =
      '<h2>3D View Unavailable</h2>' +
      '<p>This browser or device does not have WebGL available, so the data-center 3D view cannot render.</p>' +
      '<p class="hr-3d-fallback-tip">Try enabling hardware acceleration or updating your browser, or continue in the 2D view.</p>' +
      '<button type="button" class="hr-3d-fallback-btn">Return to 2D View</button>';
    overlay.appendChild(panel);
    on(panel.querySelector('.hr-3d-fallback-btn'), 'click', close);
    var barExit = overlay.querySelector('.hr-3d-bar .hr-3d-exit');
    if (barExit) on(barExit, 'click', close);
    on(document, 'keydown', escClose);
  }

  function escClose(ev) { if (!ev || ev.key === 'Escape') close(); }

  function close() {
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    for (var i = 0; i < listeners.length; i++) {
      var L = listeners[i];
      try { L[0].removeEventListener(L[1], L[2], L[3]); } catch (e) {}
    }
    listeners = [];
    if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
    overlay = null; gl = null; prog = null; scene = null; cam = null;
    buffers = []; curState = null; heatField = null; showHeat = false;
    document.documentElement.classList.remove('hr-3d-active');
  }

  NS.threed = { open: open, close: close };
})(window.Hotrack = window.Hotrack || {});
