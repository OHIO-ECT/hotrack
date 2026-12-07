/*
 * Hotrack airflow (E24): how the air moves through the room, for the
 * Airflow layer in 2D and the Airflow toggle in the 3D view.
 *
 * A room with enough cooling shows no heat on the heat map, which leaves a
 * student asking where the heat went. This module draws the answer: the air
 * that carries it. Cold air leaves the cooling, the racks pull it in their
 * fronts and push it out their backs about 20 F warmer, and the returns and
 * in-row coolers take that warm air away.
 *
 * model(room, catalog) lays the room out on CELL_IN (6 in) cells and solves
 * a potential flow on them:
 *   solid         the room's outline, interior walls (a closed door is a
 *                 wall), blocked floor, rack bodies and in-row cooler bodies.
 *                 A cage wall (E25: a type with pass 1, wire mesh) is no
 *                 wall to the air, its doors included.
 *   a rack        pulls its air in across its front and pushes it out across
 *                 its back. Its CFM is its heat / (1.08 x RACK_RISE_F), so an
 *                 empty rack moves no air.
 *   in-row cooler pulls its CFM in across its back (the hot aisle) and blows
 *                 it out its front at its supply temperature
 *   supply        a floor tile or ceiling diffuser adds its CFM over its
 *                 24 in square; a return takes its CFM away there
 *   the room      whatever the placed units leave unbalanced comes from, or
 *                 goes to, the room as a whole (the base plant's own supply
 *                 and return, leaks), spread evenly over each connected part
 *                 of the floor so every part balances. E25: a part beside
 *                 an outer cage wall trades it through that wall instead,
 *                 as the heat map leaks heat there.
 * The solve finds phi with  sum over a cell's open faces (phi_n - phi_c) =
 * q_c,  so the air crossing a face is phi_n - phi_c (CFM, toward n). A second
 * pass carries temperature downstream (each cell mixes the air flowing into
 * it), with the base plant (room.coolingBtu) mixing its air in evenly. The
 * heat map is untouched: this is a picture of the air, not a second heat
 * model, and it raises no findings.
 *
 * createSim(field) runs particles through a field: they ride the flow,
 * vanish into a rack's front and come out its back, vanish into a cooler's
 * back and come out its front, leave at returns, and start again at
 * supplies or anywhere the air moves. Each carries a height (0 floor .. 1
 * ceiling) for the 3D view: warm air rises, cold air sinks, and a rack's
 * front or a ceiling return pulls the air to its own height.
 *
 * draw2D(ctx, sim, px) paints one frame of streaks on a 2D canvas.
 */
(function (NS) {
  'use strict';

  var CELL_IN = 6;           // inches per airflow cell
  var RACK_RISE_F = 20;      // a loaded rack warms its air about this much, front to back
  var FACE_H_FT = 7;         // the air crosses a cell face this tall (a rack's face)
  var PLANT_RISE_F = 20;     // the base plant's air per BTU, as the engine's HOT_AISLE_PROXY_F
  var T_MIN = 45, T_MAX = 130;
  // CFM across one face -> inches a second: CFM / (face ft^2) is feet a
  // minute, / 5 is inches a second.
  var CFM_TO_IPS = 1 / ((CELL_IN / 12) * FACE_H_FT * 5);

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  // E25: a wall type the air passes straight through (cage: pass 1).
  function passesAir(type) {
    var T = NS.data && NS.data.WALL_TYPES && NS.data.WALL_TYPES[type || 'drywall'];
    return !!(T && T.pass >= 1);
  }
  function geom() { return (NS.data && NS.data.GEOM) || { COOL_IN: 24 }; }

  // The cells whose centers fall inside the rectangle r = [x0, y0, x1, y1)
  // (inches), as [i0, i1, j0, j1] inclusive; a rectangle thinner than a
  // cell takes the cell under its middle.
  function cellBox(r, W, H) {
    var h = CELL_IN / 2;
    var i0 = Math.ceil((r[0] - h) / CELL_IN), i1 = Math.ceil((r[2] - h) / CELL_IN) - 1;
    var j0 = Math.ceil((r[1] - h) / CELL_IN), j1 = Math.ceil((r[3] - h) / CELL_IN) - 1;
    if (i1 < i0) i0 = i1 = Math.floor((r[0] + r[2]) / 2 / CELL_IN);
    if (j1 < j0) j0 = j1 = Math.floor((r[1] + r[3]) / 2 / CELL_IN);
    return [clamp(i0, 0, W - 1), clamp(i1, 0, W - 1), clamp(j0, 0, H - 1), clamp(j1, 0, H - 1)];
  }

  // The direction a body's back (hot side) faces.
  function hotDir(o) {
    switch (o) { case 'S': return [0, 1]; case 'E': return [1, 0]; case 'W': return [-1, 0]; default: return [0, -1]; }
  }

  // ── the model ─────────────────────────────────────────────────────────

  function model(room, catalog) {
    var RM = NS.room, EN = NS.engine;
    catalog = catalog || room;
    var Wi = room.widthTiles | 0, Hi = room.heightTiles | 0;
    var W = Math.max(1, Math.ceil(Wi / CELL_IN)), H = Math.max(1, Math.ceil(Hi / CELL_IN)), N = W * H;
    var solid = new Uint8Array(N);
    var i, j, c, k;

    // Solid: blocked floor, then rack and in-row cooler bodies.
    function fillSolid(r) {
      var b = cellBox(r, W, H);
      for (j = b[2]; j <= b[3]; j++) for (i = b[0]; i <= b[1]; i++) solid[j * W + i] = 1;
      return b;
    }
    var blk = (RM && RM.blockedRects) ? RM.blockedRects(room) : [];
    for (k = 0; k < blk.length; k++) {
      // Blocked floor takes only the cells it covers more than half of.
      var br = blk[k], bb = cellBox(br, W, H);
      for (j = bb[2]; j <= bb[3]; j++) {
        for (i = bb[0]; i <= bb[1]; i++) {
          var ox = Math.min(br[2], (i + 1) * CELL_IN) - Math.max(br[0], i * CELL_IN);
          var oy = Math.min(br[3], (j + 1) * CELL_IN) - Math.max(br[1], j * CELL_IN);
          if (ox > 0 && oy > 0 && ox * oy * 2 > CELL_IN * CELL_IN) solid[j * W + i] = 1;
        }
      }
    }
    var racks = room.racks || [], cools = room.coolSources || [];
    var bodies = [];   // { kind, box, o, cfm, supplyT }
    for (k = 0; k < racks.length; k++) {
      var rk = racks[k];
      var btu = EN && EN.summarizeRack ? (EN.summarizeRack(rk, catalog).btu || 0) : 0;
      bodies.push({ kind: 'rack', id: rk.id, box: fillSolid(RM.rackBodyRect(rk, room)), o: rk.orientation,
                    cfm: btu / (1.08 * RACK_RISE_F), rise: RACK_RISE_F });
    }
    for (k = 0; k < cools.length; k++) {
      if (cools[k].kind !== 'inrow') continue;
      bodies.push({ kind: 'cooler', id: cools[k].id, box: fillSolid(RM.inrowBodyRect(cools[k])), o: cools[k].orientation,
                    cfm: (cools[k].cfm | 0), supplyT: (cools[k].supplyTempF != null ? +cools[k].supplyTempF : 55) });
    }

    // Walls: an air-cell edge is shut when half or more of its inch edges
    // hold a wall (a door counts: doors stay closed). E25: a wall the air
    // passes straight through (cage) shuts nothing.
    var shutE = new Uint8Array(N), shutS = new Uint8Array(N), tally = {};
    (room.walls || []).forEach(function (wl) {
      if (passesAir(wl.type)) return;
      var key = wl.o === 'h' ? 'h' + Math.floor(wl.x / CELL_IN) + ',' + Math.round(wl.y / CELL_IN)
                             : 'v' + Math.round(wl.x / CELL_IN) + ',' + Math.floor(wl.y / CELL_IN);
      tally[key] = (tally[key] || 0) + 1;
    });
    Object.keys(tally).forEach(function (key) {
      if (tally[key] * 2 < CELL_IN) return;
      var xy = key.slice(1).split(','), a = +xy[0], b = +xy[1];
      if (key.charAt(0) === 'h') { if (b > 0 && b < H && a >= 0 && a < W) shutS[(b - 1) * W + a] = 1; }
      else if (a > 0 && a < W && b >= 0 && b < H) shutE[b * W + a - 1] = 1;
    });
    // Open faces: openE[c] joins c and c + 1, openS[c] joins c and c + W.
    var openE = new Uint8Array(N), openS = new Uint8Array(N), nOpen = new Uint8Array(N);
    for (j = 0; j < H; j++) {
      for (i = 0; i < W; i++) {
        c = j * W + i;
        if (solid[c]) continue;
        if (i + 1 < W && !solid[c + 1] && !shutE[c]) { openE[c] = 1; nOpen[c]++; nOpen[c + 1]++; }
        if (j + 1 < H && !solid[c + W] && !shutS[c]) { openS[c] = 1; nOpen[c]++; nOpen[c + W]++; }
      }
    }
    function isOpen(a, b) {   // a and b side by side
      if (b === a + 1) return !!openE[a];
      if (b === a - 1) return !!openE[b];
      if (b === a + W) return !!openS[a];
      if (b === a - W) return !!openS[b];
      return false;
    }

    // Sources and sinks (CFM). Lanes pair each cell a body breathes in
    // across with the cell its air leaves into, one per cell of its width.
    var q = new Float64Array(N);
    var srcT = new Float64Array(N), srcW = new Float64Array(N);    // fixed-temperature supply air
    var sinkTerm = new Float64Array(N);                            // air leaving the floor (returns)
    var bodyIn = [];                                               // per cell: [{ b, lane, w }]
    var lanes = [];                                                // { b, inC, outC, w }
    var stats = { rackCfm: 0, coolerCfm: 0, supplyCfm: 0, returnCfm: 0, plantCfm: 0,
                  movingRacks: 0, racks: racks.length };
    for (k = 0; k < bodies.length; k++) {
      var bd = bodies[k], bx = bd.box, d = hotDir(bd.o);
      var cand = [];
      // The front row of cells just outside the body and the back row just
      // outside it, matched across the body's width.
      if (d[1] !== 0) {
        var jb = d[1] < 0 ? bx[2] : bx[3], jf = d[1] < 0 ? bx[3] : bx[2];   // back row, front row of the body
        for (i = bx[0]; i <= bx[1]; i++) cand.push([i, jf - d[1], i, jf, i, jb + d[1], i, jb]);
      } else {
        var ib = d[0] < 0 ? bx[0] : bx[1], iff = d[0] < 0 ? bx[1] : bx[0];
        for (j = bx[2]; j <= bx[3]; j++) cand.push([iff - d[0], j, iff, j, ib + d[0], j, ib, j]);
      }
      var good = [];
      for (var ci = 0; ci < cand.length; ci++) {
        var cd = cand[ci];
        if (cd[0] < 0 || cd[0] >= W || cd[1] < 0 || cd[1] >= H || cd[4] < 0 || cd[4] >= W || cd[5] < 0 || cd[5] >= H) continue;
        var front = cd[1] * W + cd[0], frontIn = cd[3] * W + cd[2], back = cd[5] * W + cd[4], backIn = cd[7] * W + cd[6];
        if (solid[front] || solid[back]) continue;
        // A wall right against a face shuts that lane.
        if (shutAcross(frontIn, front) || shutAcross(backIn, back)) continue;
        good.push([front, back]);
      }
      // Its open front (cold side) and back (hot side) cells, kept for a
      // floor or ceiling unit standing over it (below).
      bd.front = good.map(function (gp) { return gp[0]; });
      bd.back = good.map(function (gp) { return gp[1]; });
      if (bd.kind === 'rack') { stats.rackCfm += bd.cfm; if (bd.cfm > 0) stats.movingRacks++; }
      else stats.coolerCfm += bd.cfm;
      if (!good.length || !(bd.cfm > 0)) continue;
      var per = bd.cfm / good.length;
      for (var g = 0; g < good.length; g++) {
        // A rack breathes in at its front and out at its back; a cooler the
        // other way round.
        var inC = bd.kind === 'rack' ? good[g][0] : good[g][1];
        var outC = bd.kind === 'rack' ? good[g][1] : good[g][0];
        q[inC] -= per; q[outC] += per;
        var ln = { b: k, inC: inC, outC: outC, w: per };
        lanes.push(ln);
        (bodyIn[inC] || (bodyIn[inC] = [])).push(ln);
      }
    }
    function shutAcross(a, b) {
      // The edge between a body cell and the cell beside it: walls shut it
      // even though the body cell itself is solid.
      if (b === a + 1) return !!shutE[a];
      if (b === a - 1) return !!shutE[b];
      if (b === a + W) return !!shutS[a];
      if (b === a - W) return !!shutS[b];
      return false;
    }

    // Floor tiles and ceiling diffusers over the open cells of their 24 in
    // squares. One standing wholly over a rack or in-row cooler works at
    // that body's faces: a supply feeds its front (a floor tile under an
    // open-bottom rack feeds it, as in the heat model) and a return draws on
    // its back. Over blocked floor, the nearest open cells.
    var units = [];   // { kind, role, cells, cfm }
    var CI = geom().COOL_IN || 24;
    for (k = 0; k < cools.length; k++) {
      var cs = cools[k];
      if (cs.kind === 'inrow') continue;
      var r0 = [cs.gridCell[0] | 0, cs.gridCell[1] | 0, (cs.gridCell[0] | 0) + CI, (cs.gridCell[1] | 0) + CI];
      var cells = [], isRet0 = cs.role === 'return';
      var ub = cellBox(r0, W, H), bestB = null, bestN = 0;
      for (j = ub[2]; j <= ub[3]; j++) for (i = ub[0]; i <= ub[1]; i++) if (!solid[j * W + i] && nOpen[j * W + i]) cells.push(j * W + i);
      if (!cells.length) {
        for (var bq = 0; bq < bodies.length; bq++) {
          var bb2 = bodies[bq].box;
          var ow = Math.min(ub[1], bb2[1]) - Math.max(ub[0], bb2[0]) + 1, oh = Math.min(ub[3], bb2[3]) - Math.max(ub[2], bb2[2]) + 1;
          if (ow > 0 && oh > 0 && ow * oh > bestN) { bestN = ow * oh; bestB = bodies[bq]; }
        }
        if (bestB) cells = (isRet0 ? bestB.back : bestB.front).slice();
      }
      for (var grow = 1; grow < 4 && !cells.length; grow++) {
        var gb = cellBox([r0[0] - grow * CELL_IN, r0[1] - grow * CELL_IN, r0[2] + grow * CELL_IN, r0[3] + grow * CELL_IN], W, H);
        for (j = gb[2]; j <= gb[3]; j++) for (i = gb[0]; i <= gb[1]; i++) if (!solid[j * W + i] && nOpen[j * W + i]) cells.push(j * W + i);
      }
      var cfm = cs.cfm | 0;
      if (!cells.length || cfm <= 0) continue;
      var isRet = cs.role === 'return';
      var T0 = cs.supplyTempF != null ? +cs.supplyTempF : 55;
      for (var u = 0; u < cells.length; u++) {
        var cc = cells[u], share = cfm / cells.length;
        if (isRet) { q[cc] -= share; sinkTerm[cc] += share; }
        else { q[cc] += share; srcT[cc] += share * T0; srcW[cc] += share; }
      }
      if (isRet) stats.returnCfm += cfm; else stats.supplyCfm += cfm;
      units.push({ kind: cs.kind, role: isRet ? 'return' : 'supply', cells: cells, cfm: cfm });
    }

    // Connected parts of the floor; each one balances on its own.
    var comp = new Int32Array(N).fill(-1), parts = [], stack = [];
    for (c = 0; c < N; c++) {
      if (solid[c] || comp[c] >= 0) continue;
      var id = parts.length, members = [];
      comp[c] = id; stack.push(c);
      while (stack.length) {
        var a = stack.pop(); members.push(a);
        var nbr = [a + 1, a - 1, a + W, a - W];
        for (var nb = 0; nb < 4; nb++) {
          var b2 = nbr[nb];
          if (b2 < 0 || b2 >= N || comp[b2] >= 0 || solid[b2]) continue;
          if (!isOpen(a, b2)) continue;
          comp[b2] = id; stack.push(b2);
        }
      }
      parts.push(members);
    }
    var plantCfm = Math.max(0, room.coolingBtu || 0) / (1.08 * PLANT_RISE_F);
    stats.plantCfm = plantCfm;
    var fluidCells = 0;
    for (c = 0; c < N; c++) if (!solid[c]) fluidCells++;
    var plantT = room.desiredTempF != null ? +room.desiredTempF : 65;
    var ambT = (EN && EN.estimateRoomTemp) ? clamp(EN.estimateRoomTemp(room, catalog).f, T_MIN, T_MAX) : plantT;
    // E25: the floor cells along an outer cage wall, weighted by how many
    // cage sides they touch. A part with any trades its unbalanced air
    // there; one with none spreads it evenly, as before.
    // W5: a cell counts the part of the outer wall at its middle, so a
    // stretch of cage in an otherwise solid wall trades air only there.
    var wt = room.wallTypes || null, edgeW = null, RMd = NS.room;
    function cageAt(side, along) {
      return passesAir((RMd && RMd.perimeterTypeAt) ? RMd.perimeterTypeAt(room, side, along) : (wt && wt[side]));
    }
    var anyCage = ['n', 's', 'e', 'w'].some(function (sd) {
      return passesAir(wt && wt[sd]) ||
             (room.perimSegs || []).some(function (sg) { return sg.side === sd && passesAir(sg.type); });
    });
    if (anyCage) {
      edgeW = new Float64Array(N);
      var Wi = room.widthTiles | 0, Hi = room.heightTiles | 0;
      for (j = 0; j < H; j++) {
        for (i = 0; i < W; i++) {
          c = j * W + i;
          if (solid[c]) continue;
          var xi = Math.min(Wi - 1, i * CELL_IN + CELL_IN / 2), yi = Math.min(Hi - 1, j * CELL_IN + CELL_IN / 2);
          edgeW[c] = (j === 0 && cageAt('n', xi) ? 1 : 0) + (j === H - 1 && cageAt('s', xi) ? 1 : 0) +
                     (i === 0 && cageAt('w', yi) ? 1 : 0) + (i === W - 1 && cageAt('e', yi) ? 1 : 0);
        }
      }
    }
    stats.cageOutCfm = 0; stats.cageInCfm = 0;
    var diffuse = new Float64Array(N);
    for (var pi = 0; pi < parts.length; pi++) {
      var mem = parts[pi], sum = 0, wsum = 0;
      for (k = 0; k < mem.length; k++) { sum += q[mem[k]]; if (edgeW) wsum += edgeW[mem[k]]; }
      var each = -sum / mem.length;
      if (Math.abs(each) < 1e-9) continue;
      if (wsum > 0) { if (sum > 0) stats.cageOutCfm += sum; else stats.cageInCfm -= sum; }
      for (k = 0; k < mem.length; k++) {
        c = mem[k];
        var e = wsum > 0 ? -sum * edgeW[c] / wsum : each;
        if (!e) continue;
        q[c] += e; diffuse[c] = e;
        if (e < 0) sinkTerm[c] -= e;
        else { srcT[c] += e * (plantCfm > 0 ? plantT : ambT); srcW[c] += e; }
      }
    }

    // Solve for phi by successive over-relaxation.
    var phi = new Float64Array(N), qmax = 0;
    for (c = 0; c < N; c++) if (Math.abs(q[c]) > qmax) qmax = Math.abs(q[c]);
    var iters = 0;
    if (qmax > 0) {
      var omega = Math.min(1.95, 2 / (1 + Math.sin(Math.PI / Math.max(W, H, 2))));
      var tol = qmax * 1e-5, maxIt = 6000;
      for (iters = 0; iters < maxIt; iters++) {
        var maxd = 0;
        for (c = 0; c < N; c++) {
          var n = nOpen[c];
          if (!n) continue;
          var s = 0;
          if (openE[c]) s += phi[c + 1];
          if ((c % W) > 0 && openE[c - 1]) s += phi[c - 1];
          if (openS[c]) s += phi[c + W];
          if (c >= W && openS[c - W]) s += phi[c - W];
          var dv = (s - q[c]) / n - phi[c];
          phi[c] += omega * dv;
          if (dv > maxd) maxd = dv; else if (-dv > maxd) maxd = -dv;
        }
        if (maxd < tol) break;
      }
    }
    // The air across each face (CFM, toward +x and +y), then each cell's
    // velocity (inches a second) as the mean of its two faces on each axis.
    var fE = new Float64Array(N), fS = new Float64Array(N);
    for (c = 0; c < N; c++) {
      if (openE[c]) fE[c] = phi[c + 1] - phi[c];
      if (openS[c]) fS[c] = phi[c + W] - phi[c];
    }
    var vx = new Float32Array(N), vy = new Float32Array(N), vmax = 0;
    for (j = 0; j < H; j++) {
      for (i = 0; i < W; i++) {
        c = j * W + i;
        if (solid[c]) continue;
        var ux = (fE[c] + (i > 0 ? fE[c - 1] : 0)) / 2, uy = (fS[c] + (j > 0 ? fS[c - W] : 0)) / 2;
        vx[c] = ux * CFM_TO_IPS; vy[c] = uy * CFM_TO_IPS;
        var sp = Math.sqrt(vx[c] * vx[c] + vy[c] * vy[c]);
        if (sp > vmax) vmax = sp;
      }
    }

    // How much air passes through each cell (all that flows in, plus what
    // enters it from above or below), so a particle entering it can leave
    // the floor in the same share the air does.
    var through = new Float64Array(N);
    for (c = 0; c < N; c++) {
      if (solid[c]) continue;
      var inflow = 0, f;
      if (openE[c]) { f = fE[c]; if (f < 0) inflow -= f; }
      if ((c % W) > 0 && openE[c - 1]) { f = fE[c - 1]; if (f > 0) inflow += f; }
      if (openS[c]) { f = fS[c]; if (f < 0) inflow -= f; }
      if (c >= W && openS[c - W]) { f = fS[c - W]; if (f > 0) inflow += f; }
      through[c] = inflow + srcW[c];
    }
    // Lanes' outflow cells receive the body's air (a fixed-temperature or
    // a warmed source); count it in their throughput too.
    for (k = 0; k < lanes.length; k++) through[lanes[k].outC] += lanes[k].w;

    // Temperature: upwind mixing, sweeping both ways until it settles.
    var T = new Float64Array(N).fill(ambT);
    var mix = fluidCells ? plantCfm / fluidCells : 0;
    var laneOut = [];   // per cell: lanes whose air leaves into it
    for (k = 0; k < lanes.length; k++) (laneOut[lanes[k].outC] || (laneOut[lanes[k].outC] = [])).push(lanes[k]);
    function relaxCell(cl) {
      var num = 0, den = 0, ff;
      if (openE[cl]) { ff = fE[cl]; if (ff < 0) { num -= ff * T[cl + 1]; den -= ff; } }
      if ((cl % W) > 0 && openE[cl - 1]) { ff = fE[cl - 1]; if (ff > 0) { num += ff * T[cl - 1]; den += ff; } }
      if (openS[cl]) { ff = fS[cl]; if (ff < 0) { num -= ff * T[cl + W]; den -= ff; } }
      if (cl >= W && openS[cl - W]) { ff = fS[cl - W]; if (ff > 0) { num += ff * T[cl - W]; den += ff; } }
      if (srcW[cl] > 0) { num += srcT[cl]; den += srcW[cl]; }
      var lo = laneOut[cl];
      if (lo) {
        for (var li = 0; li < lo.length; li++) {
          var L = lo[li], body = bodies[L.b];
          var tOut = body.kind === 'rack' ? T[L.inC] + body.rise : body.supplyT;
          num += L.w * tOut; den += L.w;
        }
      }
      if (mix > 0) { num += mix * plantT; den += mix; }
      var tn = den > 1e-9 ? num / den : ambT;
      return tn < T_MIN ? T_MIN : tn > T_MAX ? T_MAX : tn;
    }
    if (fluidCells) {
      for (var sweep = 0; sweep < 600; sweep++) {
        var change = 0, tv, dT;
        if (sweep & 1) {
          for (c = N - 1; c >= 0; c--) { if (solid[c]) continue; tv = relaxCell(c); dT = tv - T[c]; if (dT < 0) dT = -dT; if (dT > change) change = dT; T[c] = tv; }
        } else {
          for (c = 0; c < N; c++) { if (solid[c]) continue; tv = relaxCell(c); dT = tv - T[c]; if (dT < 0) dT = -dT; if (dT > change) change = dT; T[c] = tv; }
        }
        if (change < 0.02) break;
      }
    }

    // Where particles start over: the supplies and the room's own diffuse
    // supply (weights in CFM).
    var spawn = [], spawnTot = 0;
    for (c = 0; c < N; c++) {
      if (srcW[c] > 0) { spawn.push(c); spawnTot += srcW[c]; }
    }
    // Overhead units pull or drop the air at the ceiling, floor units at
    // the floor (3D heights).
    var unitH = new Float32Array(N).fill(-1);
    units.forEach(function (un) { for (var x = 0; x < un.cells.length; x++) unitH[un.cells[x]] = un.kind === 'overhead' ? 1 : 0; });

    // Cells where the air moves (over half an inch a second), weighted by the
    // square root of its speed: where a particle starts over.
    var moving = [], moveW = [], moveTot = 0;
    for (c = 0; c < N; c++) {
      if (solid[c]) continue;
      var spd = Math.sqrt(vx[c] * vx[c] + vy[c] * vy[c]);
      if (spd < 0.5) continue;
      moveTot += Math.sqrt(spd); moving.push(c); moveW.push(moveTot);
    }

    var tLo = T_MAX, tHi = T_MIN;
    for (c = 0; c < N; c++) if (!solid[c]) { if (T[c] < tLo) tLo = T[c]; if (T[c] > tHi) tHi = T[c]; }
    if (!fluidCells) { tLo = ambT; tHi = ambT; }
    tLo = Math.round(tLo);
    tHi = Math.max(tLo + RACK_RISE_F, Math.round(tHi));

    return {
      cell: CELL_IN, W: W, H: H, Wi: Wi, Hi: Hi, tLo: tLo, tHi: tHi,
      solid: solid, openE: openE, openS: openS, vx: vx, vy: vy, vmax: vmax, T: T,
      q: q, fE: fE, fS: fS,                                       // CFM: each cell's source, each face's flow
      through: through, sinkTerm: sinkTerm, bodyIn: bodyIn, lanes: lanes, bodies: bodies,
      srcW: srcW, spawn: spawn, spawnTot: spawnTot, unitH: unitH, diffuse: diffuse,
      moving: moving, moveW: moveW, moveTot: moveTot,
      plantT: plantT, ambT: ambT, fluidCells: fluidCells, iters: iters, stats: stats
    };
  }

  // ── temperature colours ───────────────────────────────────────────────
  // Each room's air is coloured from its own coldest (blue) to its warmest
  // (red), at least RACK_RISE_F apart, so a rack's exhaust reads hot beside
  // the air it drew in even when the cooling keeps the whole room cool. No
  // white in the ramp: the streaks have to show on the light 2D floor.
  var C_STOPS = [
    [0.00, [ 30,  80, 230]],
    [0.25, [  0, 165, 230]],
    [0.45, [ 30, 175, 140]],
    [0.62, [225, 185,  25]],
    [0.78, [245, 125,  20]],
    [0.92, [225,  40,  30]],
    [1.00, [165,   0,  75]]
  ];
  function colorRGB(u) {
    if (!(u > 0)) return C_STOPS[0][1].slice();
    for (var s = 1; s < C_STOPS.length; s++) {
      if (u <= C_STOPS[s][0]) {
        var a = C_STOPS[s - 1], b = C_STOPS[s], f = (u - a[0]) / (b[0] - a[0]);
        return [Math.round(a[1][0] + (b[1][0] - a[1][0]) * f), Math.round(a[1][1] + (b[1][1] - a[1][1]) * f),
                Math.round(a[1][2] + (b[1][2] - a[1][2]) * f)];
      }
    }
    return C_STOPS[C_STOPS.length - 1][1].slice();
  }
  // Where temperature T sits on field f's scale, 0 .. 1.
  function unitT(f, T) { return clamp((T - f.tLo) / (f.tHi - f.tLo), 0, 1); }
  // A CSS linear-gradient of the ramp, for the legend.
  function legendGradient() {
    return 'linear-gradient(to right, ' + C_STOPS.map(function (st) {
      return 'rgb(' + st[1][0] + ',' + st[1][1] + ',' + st[1][2] + ') ' + Math.round(st[0] * 100) + '%';
    }).join(', ') + ')';
  }

  // ── particles ─────────────────────────────────────────────────────────

  var V_REF = 20;          // in/s drawn at true speed; slower air is sped up, faster slowed
  var V_CAP = 70;          // the fastest a particle is drawn, in/s
  var TRAIL = 10;          // 3D trail points kept per particle
  var INSIDE_S = 0.45;     // seconds a particle spends crossing a rack or cooler

  function createSim(field, opts) {
    opts = opts || {};
    var sim = { field: null, parts: [], rackTop: opts.rackTop || 0.8, time: 0 };
    var rnd = opts.random || Math.random;

    function cellAt(f, x, y) {
      var i = Math.floor(x / CELL_IN), j = Math.floor(y / CELL_IN);
      if (i < 0) i = 0; else if (i >= f.W) i = f.W - 1;
      if (j < 0) j = 0; else if (j >= f.H) j = f.H - 1;
      return j * f.W + i;
    }
    // Bilinear over the open cells' centers (solid cells left out).
    function sample(f, arr, x, y) {
      var gx = x / CELL_IN - 0.5, gy = y / CELL_IN - 0.5;
      var i0 = Math.floor(gx), j0 = Math.floor(gy), fx = gx - i0, fy = gy - j0;
      var acc = 0, wt = 0;
      for (var dj = 0; dj < 2; dj++) {
        for (var di = 0; di < 2; di++) {
          var i = i0 + di, j = j0 + dj;
          if (i < 0 || j < 0 || i >= f.W || j >= f.H) continue;
          var cc = j * f.W + i;
          if (f.solid[cc]) continue;
          var w = (di ? fx : 1 - fx) * (dj ? fy : 1 - fy);
          acc += arr[cc] * w; wt += w;
        }
      }
      return wt > 1e-6 ? acc / wt : arr[cellAt(f, x, y)];
    }
    function tempAt(x, y) { return sample(sim.field, sim.field.T, x, y); }
    sim.tempAt = tempAt;

    function heightFor(T) { return clamp(0.08 + (T - 60) / 35 * 0.84, 0.05, 0.95); }

    function place(p, cc, jitter) {
      var f = sim.field, i = cc % f.W, j = (cc / f.W) | 0;
      p.x = Math.min(f.Wi - 0.5, (i + 0.5 + (rnd() - 0.5) * jitter) * CELL_IN);
      p.y = Math.min(f.Hi - 0.5, (j + 0.5 + (rnd() - 0.5) * jitter) * CELL_IN);
      p.px = p.x; p.py = p.y; p.jump = true; p.stuck = 0; p.n = 0;
    }
    function pickWeighted(list, weights, tot) {
      var r = rnd() * tot;
      for (var a = 0; a < list.length; a++) { r -= weights[list[a]]; if (r <= 0) return list[a]; }
      return list[list.length - 1];
    }
    // Start a particle over: at a supply after leaving the floor (when
    // there is one), else somewhere the air moves.
    function respawn(p, atSupply) {
      var f = sim.field;
      p.age = 0; p.life = 4 + rnd() * 8; p.inside = 0;
      if (atSupply && f.spawn.length && f.spawnTot > 0) {
        var cc = pickWeighted(f.spawn, f.srcW, f.spawnTot);
        place(p, cc, 0.95);
        p.h = f.unitH[cc] >= 0 ? (f.unitH[cc] ? 0.97 : 0.03) : heightFor(tempAt(p.x, p.y));
        return;
      }
      // Mostly where the air moves (binary search of the running weights),
      // now and then anywhere on the floor.
      if (f.moving.length && rnd() < 0.92) {
        var r = rnd() * f.moveTot, lo = 0, hi = f.moving.length - 1;
        while (lo < hi) { var mid = (lo + hi) >> 1; if (f.moveW[mid] < r) lo = mid + 1; else hi = mid; }
        place(p, f.moving[lo], 0.95);
        p.h = heightFor(tempAt(p.x, p.y));
        return;
      }
      for (var tries = 0; tries < 40; tries++) {
        var c2 = (rnd() * f.W * f.H) | 0;
        if (f.solid[c2]) continue;
        place(p, c2, 0.95);
        p.h = heightFor(tempAt(p.x, p.y));
        return;
      }
      place(p, 0, 0);
      p.life = 0.01;
    }
    // A particle at cell cc may leave the floor here, in the share the air
    // does: into a body's front (it comes out the other side) or a return.
    function tryCapture(p, cc) {
      var f = sim.field, th = f.through[cc];
      if (!(th > 0)) return false;
      var bi = f.bodyIn[cc], bodyW = 0, a;
      if (bi) for (a = 0; a < bi.length; a++) bodyW += bi[a].w;
      var term = f.sinkTerm[cc], tot = bodyW + term;
      if (tot <= 0 || rnd() * th > tot) return false;
      var r = rnd() * tot;
      if (bi) {
        for (a = 0; a < bi.length; a++) {
          r -= bi[a].w;
          if (r <= 0) { p.inside = INSIDE_S * (0.8 + rnd() * 0.4); p.lane = bi[a]; return true; }
        }
      }
      respawn(p, true);
      return true;
    }
    function emerge(p) {
      var f = sim.field, L = p.lane, body = f.bodies[L.b];
      place(p, L.outC, 0.8);
      p.h = body.kind === 'rack' ? 0.06 + rnd() * (sim.rackTop - 0.1) : 0.06 + rnd() * (sim.rackTop - 0.15);
      p.lane = null;
    }

    function setField(f) {
      sim.field = f;
      var area = f.fluidCells * CELL_IN * CELL_IN / 144;
      var want = opts.count || clamp(Math.round(area * (opts.density || 2.5)), 150, opts.max || 1600);
      if (!(f.vmax > 0.05) || !f.fluidCells) want = 0;
      while (sim.parts.length > want) sim.parts.pop();
      for (var a = 0; a < sim.parts.length; a++) {
        var p = sim.parts[a];
        if (p.inside > 0 && (!p.lane || !f.bodyIn[p.lane.inC])) p.inside = 0;
        if (p.inside > 0) {   // re-point the lane at the new field's
          var bi = f.bodyIn[p.lane.inC];
          p.lane = bi[0];
          continue;
        }
        if (f.solid[cellAt(f, p.x, p.y)] || p.x >= f.Wi || p.y >= f.Hi) respawn(p, false);
      }
      while (sim.parts.length < want) {
        var np = { x: 0, y: 0, px: 0, py: 0, h: 0.5, age: 0, life: 1, inside: 0, lane: null,
                   jump: true, stuck: 0, hist: new Float32Array(TRAIL * 3), n: 0, hi: 0 };
        respawn(np, false);
        np.age = rnd() * np.life;   // stagger their lives
        sim.parts.push(np);
      }
    }
    sim.setField = setField;

    function step(dt) {
      var f = sim.field;
      if (!f) return;
      sim.time += dt;
      for (var a = 0; a < sim.parts.length; a++) {
        var p = sim.parts[a];
        p.jump = false;
        if (p.inside > 0) {
          p.inside -= dt;
          if (p.inside <= 0) emerge(p);
          continue;
        }
        p.age += dt;
        if (p.age > p.life) { respawn(p, false); continue; }
        var ux = sample(f, f.vx, p.x, p.y), uy = sample(f, f.vy, p.x, p.y);
        var sp = Math.sqrt(ux * ux + uy * uy);
        if (sp > 1e-4) {
          var ds = Math.min(V_CAP, V_REF * Math.pow(sp / V_REF, 0.6)) / sp;
          ux *= ds; uy *= ds;
        }
        var c0 = cellAt(f, p.x, p.y);
        var nx = clamp(p.x + ux * dt, 0.5, f.Wi - 0.5), ny = clamp(p.y + uy * dt, 0.5, f.Hi - 0.5);
        var c1 = cellAt(f, nx, ny);
        if (c1 !== c0 && (f.solid[c1] || !openBetween(f, c0, c1))) {
          // It ran into a body, a wall or blocked floor: the body may take it
          // in; otherwise it slides along.
          if (tryCapture(p, c0)) continue;
          var cx = cellAt(f, nx, p.y), cy = cellAt(f, p.x, ny);
          if (cx === c0 || (!f.solid[cx] && openBetween(f, c0, cx))) { ny = p.y; c1 = cx; }
          else if (cy === c0 || (!f.solid[cy] && openBetween(f, c0, cy))) { nx = p.x; c1 = cy; }
          else { nx = p.x; ny = p.y; c1 = c0; }
        }
        if (nx === p.x && ny === p.y) {
          p.stuck += dt;
          if (p.stuck > 0.6) { respawn(p, false); continue; }
        } else p.stuck = 0;
        p.px = p.x; p.py = p.y; p.x = nx; p.y = ny;
        if (c1 !== c0 && tryCapture(p, c1)) continue;
        // Height: warm air rises, cool air sinks; a rack or cooler's front
        // or a ceiling or floor unit pulls the air to its height.
        var T = tempAt(p.x, p.y), tgt = heightFor(T), cc1 = c1;
        if (f.bodyIn[cc1]) tgt = 0.1 + rnd() * (sim.rackTop - 0.15);
        else if (f.unitH[cc1] >= 0 && f.sinkTerm[cc1] > 0) tgt = f.unitH[cc1];
        p.h += (tgt - p.h) * Math.min(1, dt * 1.3);
      }
    }
    function openBetween(f, a, b) {
      if (b === a + 1) return !!f.openE[a];
      if (b === a - 1) return !!f.openE[b];
      if (b === a + f.W) return !!f.openS[a];
      if (b === a - f.W) return !!f.openS[b];
      // Diagonal: open if either path around the corner is.
      var ia = a % f.W, ib = b % f.W;
      var viaX = a + (ib - ia), viaY = b - (ib - ia);
      return (!f.solid[viaX] && openBetween(f, a, viaX) && openBetween(f, viaX, b)) ||
             (!f.solid[viaY] && openBetween(f, a, viaY) && openBetween(f, viaY, b));
    }
    // Remember the last few positions for the 3D trails.
    function record() {
      for (var a = 0; a < sim.parts.length; a++) {
        var p = sim.parts[a];
        if (p.inside > 0) { p.n = 0; continue; }
        if (p.jump) p.n = 0;
        var at = p.hi * 3;
        p.hist[at] = p.x; p.hist[at + 1] = p.y; p.hist[at + 2] = p.h;
        p.hi = (p.hi + 1) % TRAIL;
        if (p.n < TRAIL) p.n++;
      }
    }
    sim.step = step;
    sim.record = record;
    sim.TRAIL = TRAIL;
    setField(field);
    return sim;
  }

  // ── 2D painter ────────────────────────────────────────────────────────
  // One frame: fade the old streaks a little, then draw each particle's
  // last move in its air's colour. `px` is canvas pixels an inch.
  var BINS = 14;
  function draw2D(ctx, sim, px, fade) {
    var cv = ctx.canvas;
    ctx.globalCompositeOperation = 'destination-in';
    ctx.fillStyle = 'rgba(0,0,0,' + (fade == null ? 0.88 : fade) + ')';
    ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.globalCompositeOperation = 'source-over';
    if (!sim || !sim.parts.length) return;
    var paths = [];
    for (var b = 0; b < BINS * 2; b++) paths.push([]);
    for (var a = 0; a < sim.parts.length; a++) {
      var p = sim.parts[a];
      if (p.inside > 0 || p.jump) continue;
      var dx = p.x - p.px, dy = p.y - p.py, d2 = dx * dx + dy * dy;
      if (d2 < 0.0025) continue;                    // still air: nothing to draw
      var bin = Math.round(unitT(sim.field, sim.tempAt(p.x, p.y)) * (BINS - 1));
      var fast = d2 > 0.03 ? 1 : 0;
      paths[bin * 2 + fast].push(p);
    }
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(1.5, Math.min(3.5, px * 0.7));
    for (var k = 0; k < paths.length; k++) {
      var list = paths[k];
      if (!list.length) continue;
      var rgb = colorRGB((k >> 1) / (BINS - 1));
      ctx.strokeStyle = 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',' + ((k & 1) ? 0.95 : 0.45) + ')';
      ctx.beginPath();
      for (var m = 0; m < list.length; m++) {
        ctx.moveTo(list[m].px * px, list[m].py * px);
        ctx.lineTo(list[m].x * px, list[m].y * px);
      }
      ctx.stroke();
    }
  }

  // Reduced motion: a still field of arrows, one a foot, each pointing the
  // way the air moves, as long as it is fast (compressed like the
  // particles') and coloured by its temperature.
  function drawArrows(ctx, f, px) {
    var cv = ctx.canvas;
    ctx.clearRect(0, 0, cv.width, cv.height);
    if (!f || !(f.vmax > 0.05)) return;
    var step = 2, len = 10 * px;
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(1.2, Math.min(2.5, px * 0.5));
    for (var j = 0; j < f.H; j += step) {
      for (var i = 0; i < f.W; i += step) {
        var c = j * f.W + i;
        if (f.solid[c]) continue;
        var ux = f.vx[c], uy = f.vy[c], sp = Math.sqrt(ux * ux + uy * uy);
        if (sp < 0.05) continue;
        var l = len * Math.min(1, Math.pow(sp / V_REF, 0.6));
        if (l < 2 * px) l = 2 * px;
        var x = (i + 0.5) * CELL_IN * px, y = (j + 0.5) * CELL_IN * px;
        var dx = ux / sp * l / 2, dy = uy / sp * l / 2, rgb = colorRGB(unitT(f, f.T[c]));
        ctx.strokeStyle = 'rgb(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ')';
        ctx.beginPath();
        ctx.moveTo(x - dx, y - dy); ctx.lineTo(x + dx, y + dy);
        var ax = x + dx, ay = y + dy, hx = -dx * 0.6, hy = -dy * 0.6;
        ctx.moveTo(ax + hx - hy * 0.6, ay + hy + hx * 0.6); ctx.lineTo(ax, ay); ctx.lineTo(ax + hx + hy * 0.6, ay + hy - hx * 0.6);
        ctx.stroke();
      }
    }
  }

  NS.airflow = {
    CELL_IN: CELL_IN,
    RACK_RISE_F: RACK_RISE_F,
    model: model,
    createSim: createSim,
    draw2D: draw2D,
    drawArrows: drawArrows,
    colorRGB: colorRGB,
    unitT: unitT,
    legendGradient: legendGradient
  };
})(window.Hotrack = window.Hotrack || {});
