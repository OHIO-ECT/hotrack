/*
 * Hotrack scenario library.
 *
 * A scenario applies lockedConstraints onto a fresh room and seeds it with
 * any pre-placed racks/devices from startingRoom. The locked snapshot is
 * carried in the share code so reloads stay stable.
 */
(function (NS) {
  'use strict';

  var room = NS.room;

  var LIBRARY = [
    {
      id: 'budget-lab',
      title: 'Budget Lab',
      brief: 'Stand up a lab on $5,000.',
      goalText: 'Fit 16 VMs + 20 TB storage + 10 Gbps uplink under $5,000.',
      lockedConstraints: {
        budgetUsd: 5000,
        allowedCategories: ['server', 'switch', 'nas', 'pdu']
      },
      startingRoom: {
        widthTiles: 14, heightTiles: 10, tileFeet: 2,
        coolingBtu: 30000, powerWatts: 12000,
        racks: []
      }
    },
    {
      id: 'heat-wave',
      title: 'Heat Wave',
      brief: 'Cooling degraded to 40 kBTU/hr.',
      goalText: 'Sustain 30 VMs without tripping cooling headroom red.',
      lockedConstraints: { coolingBtu: 40000 },
      startingRoom: {
        widthTiles: 20, heightTiles: 14, tileFeet: 2,
        coolingBtu: 40000, powerWatts: 30000,
        racks: [{
          gridCell: [6, 6], orientation: 'N',
          devices: [
            { uStart: 0, cid: 'srv-1u-std' },
            { uStart: 1, cid: 'srv-1u-std' },
            { uStart: 2, cid: 'srv-1u-std' },
            { uStart: 3, cid: 'srv-1u-std' },
            { uStart: 4, cid: 'sw-1u-10g-48' }
          ]
        }]
      }
    },
    {
      id: 'gpu-crunch',
      title: 'GPU Crunch',
      brief: '4-GPU pod inside 18 kW.',
      goalText: 'Fit ≥4 GPUs and ≥256 VM-equivalent compute within 18 kW.',
      lockedConstraints: { powerWatts: 18000 },
      startingRoom: {
        widthTiles: 16, heightTiles: 12, tileFeet: 2,
        coolingBtu: 80000, powerWatts: 18000,
        racks: []
      },
      customCatalog: [
        { id:'cust-gpu-4u', name:'Training GPU 4U', category:'gpu', u:4,
          cost:38000, watts:2800, bwUpBps:1e11, bwDownBps:1e11,
          abilities:['gpu','compute'], gpuCount:4 }
      ]
    }
  ];

  function getMeta(id) {
    for (var i = 0; i < LIBRARY.length; i++) {
      if (LIBRARY[i].id === id) return LIBRARY[i];
    }
    return null;
  }

  function loadScenario(id) {
    var meta = getMeta(id);
    if (!meta) return null;
    var sr = meta.startingRoom;
    var st = room.createRoom({
      widthTiles: sr.widthTiles,
      heightTiles: sr.heightTiles,
      tileFeet: sr.tileFeet,
      coolingBtu: sr.coolingBtu,
      powerWatts: sr.powerWatts
    });

    // apply lockedConstraints on top of startingRoom
    var lc = meta.lockedConstraints || {};
    if (lc.coolingBtu != null) st.coolingBtu = lc.coolingBtu;
    if (lc.powerWatts != null) st.powerWatts = lc.powerWatts;

    // custom catalog (if any)
    if (meta.customCatalog) {
      for (var i = 0; i < meta.customCatalog.length; i++) {
        room.addCustomCatalog(st, meta.customCatalog[i]);
      }
    }

    // pre-placed racks + devices
    if (sr.racks) {
      for (var r = 0; r < sr.racks.length; r++) {
        var spec = sr.racks[r];
        var addRes = room.addRack(st, spec.gridCell, spec.orientation || 'N');
        if (!addRes.ok) continue;
        var rack = addRes.rack;
        if (spec.devices) {
          for (var d = 0; d < spec.devices.length; d++) {
            var dv = spec.devices[d];
            var entry = NS.data.getEntry(dv.cid, st.customCatalog);
            if (entry) {
              room.placeDevice(st, rack.id, dv.uStart, entry);
            }
          }
        }
      }
    }

    st.scenario = { id: meta.id, locked: cloneShallow(lc) };
    return st;
  }

  function cloneShallow(o) {
    var out = {};
    for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) out[k] = o[k];
    return out;
  }

  NS.scenarios = {
    LIBRARY: LIBRARY,
    getMeta: getMeta,
    loadScenario: loadScenario
  };
})(window.Hotrack = window.Hotrack || {});
