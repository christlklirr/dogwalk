"use strict";
// Route planner: a calm round walk from a start point, using the walking network in paths/
// (made by tools/build-paths.cjs) and the stress points agreed in Notion ("Routenplaner 4").
//
// Every metre of way costs stress points (normal = 1). The planner tries rounds in 12 directions
// (start → A → B → start, a rough triangle) and keeps the one with the fewest points per metre whose
// length is close to the chosen time. Ways already used on the round cost extra, so it does not walk
// the same street there and back.
//
// Works in the browser (window.RoutePlanner) and in Node (for the tests).
(function (root) {
  const SCALE = 1e5;
  const KX = 74000,
    KY = 111000; // metres per degree in Vienna
  // Tile size as in tools/build-paths.cjs.
  const TW = 0.02,
    TH = 0.015;
  const CLS = { path: 0, sidewalk: 1, quiet: 2, pedestrian: 3, steps: 4, main: 5, crossing: 6 };
  // Bits 5–6 and 7–8 hold the road and rail noise band (0–3), see tools/build-paths.cjs.
  const FLAG = { besideMain: 1, marked: 2, mainCrossing: 4, green: 8, passage: 16, sharedBikes: 512, crossingStructure: 1024, narrowShared: 2048 };

  // Stress points per metre (Notion "Routenplaner 4", 3.12.2026). Level 2 = aktiv, 1 = teilweise.
  const COST = {
    green: 0.45, // green areas are top priority (Christine, 3.12.2026)
    normal: 1,
    besideMain: 1.5,
    // Noise band of the way (official noise map: 65 / 70 / 75+ dB), road and rail alike.
    noise: { 1: [1, 1.5, 2, 2.5], 2: [1, 2, 3, 4] },
    crowds: { 1: 2, 2: 3 }, // pedestrian zones while crowds count
    works: { 1: 3, 2: 3 }, // within 50 m of a building site while sites count
    crossing: 150, // metres-worth for crossing a main street without zebra or lights
    markedCrossing: 40,
    reuse: 4, // a way already used on this round
    sharedBikes: 1.5, // one path for walkers and cyclists (width mostly unknown: only a little)
    narrowShared: 3, // a shared path known to be narrow (below 2.5 m)
  };

  // ---------- small geometry helpers ----------
  const metres = (ax, ay, bx, by) => Math.hypot((bx - ax) * KX, (by - ay) * KY); // degrees in, metres out
  function inRing([x, y], ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i],
        [xj, yj] = ring[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  // Polygons as lists of rings ([lon, lat]); holes are respected.
  function polygonsOf(features) {
    const out = [];
    for (const f of features || []) {
      const g = f.geometry || f;
      const polys = g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : [];
      for (const rings of polys) {
        const xs = rings[0].map((p) => p[0]),
          ys = rings[0].map((p) => p[1]);
        out.push({ rings, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] });
      }
    }
    return out;
  }
  const inPolygon = (p, poly) =>
    p[0] >= poly.box[0] && p[0] <= poly.box[2] && p[1] >= poly.box[1] && p[1] <= poly.box[3] &&
    inRing(p, poly.rings[0]) && !poly.rings.slice(1).some((h) => inRing(p, h));
  function nearPolygon(p, poly, m) {
    const dx = m / KX,
      dy = m / KY;
    if (p[0] < poly.box[0] - dx || p[0] > poly.box[2] + dx || p[1] < poly.box[1] - dy || p[1] > poly.box[3] + dy) return false;
    if (inPolygon(p, poly)) return true;
    const r = poly.rings[0];
    for (let i = 1; i < r.length; i++) {
      const [ax, ay] = r[i - 1],
        [bx, by] = r[i];
      const vx = (bx - ax) * KX,
        vy = (by - ay) * KY,
        px = (p[0] - ax) * KX,
        py = (p[1] - ay) * KY,
        t = Math.max(0, Math.min(1, (px * vx + py * vy) / (vx * vx + vy * vy || 1)));
      if (Math.hypot(px - t * vx, py - t * vy) < m) return true;
    }
    return false;
  }

  // ---------- tiles ----------
  // The tiles a round of `metres` around [lon, lat] needs (at most 3 × 3).
  function tilesAround([lon, lat], length) {
    const r = Math.min(length / 2, 1600);
    const keys = new Set();
    for (const dx of [-r, 0, r])
      for (const dy of [-r, 0, r])
        keys.add(Math.floor((lon + dx / KX) / TW) + "_" + Math.floor((lat + dy / KY) / TH));
    return [...keys];
  }

  // ---------- graph ----------
  // edges: rows from the tiles. ctx: { levels, withDog, bans, works } (see plan()).
  function buildGraph(rows, ctx) {
    const index = new Map(),
      nodes = [], // [lon, lat]
      adj = [], // per node: list of edge ids
      edges = []; // { a, b, len, cost, pts, cls, flags }
    const node = (x, y) => {
      const k = x + "," + y;
      let i = index.get(k);
      if (i === undefined) {
        i = nodes.length;
        index.set(k, i);
        nodes.push([x / SCALE, y / SCALE]);
        adj.push([]);
      }
      return i;
    };
    const bans = ctx.withDog ? polygonsOf(ctx.bans) : [];
    ctx.zones = ctx.withDog ? polygonsOf(ctx.dogZones) : [];
    const works = (ctx.levels.works || 0) > 0 ? polygonsOf(ctx.works) : [];
    const seen = new Set();
    for (const row of rows) {
      const n = (row.length - 3) / 2,
        len = row[row.length - 3],
        cls = row[row.length - 2],
        flags = row[row.length - 1];
      const pts = [[row[0], row[1]]];
      for (let i = 1; i < n; i++) pts.push([pts[i - 1][0] + row[2 * i], pts[i - 1][1] + row[2 * i + 1]]);
      // Tiles may share an edge at their border: keep it once.
      const key = pts[0] + ";" + pts[n - 1] + ";" + len;
      if (seen.has(key)) continue;
      seen.add(key);
      const ll = pts.map(([x, y]) => [x / SCALE, y / SCALE]);
      const mid = ll[Math.floor(ll.length / 2)],
        probe = ll.length === 2 ? [(ll[0][0] + ll[1][0]) / 2, (ll[0][1] + ll[1][1]) / 2] : mid;
      // Dog ban areas are closed to the planner (with dog).
      if (bans.some((b) => inPolygon(probe, b))) continue;
      // Through a dog zone or along its edge (often there is no path inside, but you walk beside it).
      const zone = ctx.zones.length > 0 && ctx.zones.some((z) => nearPolygon(probe, z, 20));
      edges.push({ a: node(...pts[0]), b: node(...pts[n - 1]), len, cost: edgeCost(len, cls, flags, probe, ctx, works, zone), ll, cls, flags, zone });
      const id = edges.length - 1;
      adj[edges[id].a].push(id);
      adj[edges[id].b].push(id);
    }
    return { nodes, adj, edges };
  }
  function edgeCost(len, cls, flags, probe, ctx, works, zone) {
    const lv = ctx.levels || {};
    let f = COST.normal;
    if (flags & FLAG.green) f = COST.green;
    if (flags & FLAG.besideMain || cls === CLS.main) f = Math.max(f, COST.besideMain);
    // Stress sources: the strongest one counts (they are not added up).
    const road = (flags >> 5) & 3,
      rail = (flags >> 7) & 3;
    // On a bridge or in an underpass the loud road below does not count: better than crossing it.
    const across = flags & FLAG.crossingStructure;
    if (road && lv.roadNoise && !across) f = Math.max(f, COST.noise[lv.roadNoise][road]);
    if (rail && lv.railNoise && !across) f = Math.max(f, COST.noise[lv.railNoise][rail]);
    if (flags & FLAG.sharedBikes) f = Math.max(f, flags & FLAG.narrowShared ? COST.narrowShared : COST.sharedBikes);
    // With a dog, ways through or along a dog zone are as good as green ones, even beside a loud
    // road (e.g. Zanaschkagasse beside the Südosttangente): the dog zone matters more.
    if (zone) f = COST.green;
    // Pedestrian zones are busy, except wide park promenades (also mapped as "pedestrian", e.g. Augarten).
    if (cls === CLS.pedestrian && lv.crowds && !(flags & FLAG.green)) f = Math.max(f, COST.crowds[lv.crowds]);
    if (works.length && works.some((w) => nearPolygon(probe, w, 50))) f = Math.max(f, COST.works[lv.works]);
    let cost = len * f;
    if (cls === CLS.crossing && flags & FLAG.mainCrossing) cost += flags & FLAG.marked ? COST.markedCrossing : COST.crossing;
    return cost;
  }

  // ---------- shortest paths ----------
  class Heap {
    constructor() {
      this.a = [];
    }
    push(item, p) {
      const a = this.a;
      a.push([p, item]);
      let i = a.length - 1;
      while (i > 0) {
        const j = (i - 1) >> 1;
        if (a[j][0] <= a[i][0]) break;
        [a[i], a[j]] = [a[j], a[i]];
        i = j;
      }
    }
    pop() {
      const a = this.a,
        top = a[0],
        last = a.pop();
      if (a.length) {
        a[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1,
            r = l + 1;
          let m = i;
          if (l < a.length && a[l][0] < a[m][0]) m = l;
          if (r < a.length && a[r][0] < a[m][0]) m = r;
          if (m === i) break;
          [a[i], a[m]] = [a[m], a[i]];
          i = m;
        }
      }
      return top;
    }
    get size() {
      return this.a.length;
    }
  }
  // Cheapest path from s (to t, or to all nodes within `limit` points). used: edge ids that cost extra.
  function dijkstra(g, s, t, used, limit = Infinity) {
    const dist = new Map([[s, 0]]),
      via = new Map(),
      heap = new Heap();
    heap.push(s, 0);
    const goal = t === undefined ? null : g.nodes[t];
    const h = (v) => (goal ? metres(g.nodes[v][0], g.nodes[v][1], goal[0], goal[1]) * COST.green : 0);
    while (heap.size) {
      const [, v] = heap.pop();
      if (v === t) break;
      const dv = dist.get(v);
      if (dv > limit) break;
      for (const id of g.adj[v]) {
        const e = g.edges[id],
          w = e.a === v ? e.b : e.a,
          d = dv + e.cost * (used && used.has(id) ? COST.reuse : 1);
        if (d < (dist.has(w) ? dist.get(w) : Infinity)) {
          dist.set(w, d);
          via.set(w, id);
          heap.push(w, d + h(w));
        }
      }
    }
    return { dist, via };
  }
  function pathTo(g, tree, s, t) {
    if (!tree.dist.has(t)) return null;
    const ids = [];
    for (let v = t; v !== s; ) {
      const id = tree.via.get(v);
      ids.push(id);
      const e = g.edges[id];
      v = e.a === v ? e.b : e.a;
    }
    return ids.reverse();
  }
  function nearestNode(g, [lon, lat], among) {
    let best = -1,
      bd = Infinity;
    for (const i of among || g.nodes.keys()) {
      const d = metres(lon, lat, g.nodes[i][0], g.nodes[i][1]);
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    return { node: best, distance: bd };
  }
  const offset = ([lon, lat], bearing, m) => [lon + (Math.sin(bearing) * m) / KX, lat + (Math.cos(bearing) * m) / KY];

  // ---------- the round ----------
  // opts: { rows, start: [lon, lat], minutes, speedKmh = 3.5, maxLonger = 0.3,
  //         levels: { roadNoise, crowds, works } (0 ruhig, 1 teilweise, 2 aktiv),
  //         withDog, bans: GeoJSON features, works: GeoJSON features or [{ring}],
  //         dogZone: [lon, lat] or null (round should pass this point) }
  function plan(opts) {
    const speed = opts.speedKmh || 3.5;
    const target = ((opts.minutes || 30) / 60) * speed * 1000;
    const maxLen = target * (1 + (opts.maxLonger ?? 0.3)),
      minLen = target * 0.75;
    const works = (opts.works || []).map((w) => (w.ring ? { type: "Polygon", coordinates: [w.ring] } : w));
    const g = buildGraph(opts.rows, { levels: opts.levels || {}, withDog: !!opts.withDog, bans: opts.bans, dogZones: opts.dogZones, works });
    if (!g.nodes.length) return { error: "Kein Wegenetz geladen." };
    const start = nearestNode(g, opts.start);
    if (start.distance > 300) return { error: "Kein Weg in der Nähe des Starts gefunden." };
    const s = start.node;
    // Everything reachable from the start within a generous radius.
    const fromStart = dijkstra(g, s, undefined, null, maxLen * 4);
    const reach = [...fromStart.dist.keys()];
    const candidates = [];
    const tries = opts.dogZone ? [opts.dogZone] : null;
    // 12 directions × 2 shapes (narrow and wide triangle) × 2 sizes: 48 tries, well under a second.
    const shapes = [];
    for (let k = 0; k < 12; k++)
      for (const spread of [Math.PI / 3, Math.PI / 2])
        for (const size of [1, 0.75]) shapes.push([(k * Math.PI) / 6, spread, size]);
    for (const [bearing, spread, size] of shapes) {
      let r = (target / 3.6) * size;
      for (let attempt = 0; attempt < 3; attempt++) {
        const pA = tries ? tries[0] : offset(opts.start, bearing, r),
          pB = offset(opts.start, bearing + spread, r);
        const A = nearestNode(g, pA, reach).node,
          B = nearestNode(g, pB, reach).node;
        if (A === s || B === s || A === B) break;
        const leg1 = pathTo(g, fromStart, s, A);
        if (!leg1) break;
        const used = new Set(leg1);
        const leg2 = pathTo(g, dijkstra(g, A, B, used), A, B);
        if (!leg2) break;
        for (const id of leg2) used.add(id);
        const leg3 = pathTo(g, dijkstra(g, B, s, used), B, s);
        if (!leg3) break;
        const ids = [...leg1, ...leg2, ...leg3];
        const length = ids.reduce((m, id) => m + g.edges[id].len, 0);
        if (length >= minLen && length <= maxLen) {
          const c = score(g, ids, length);
          // Closer to the chosen time is a little better.
          c.score += (Math.abs(length - target) / target) * 0.3;
          candidates.push(c);
          break;
        }
        // Too short or too long: stretch or shrink the triangle and try again.
        r *= target / length;
      }
    }
    if (!candidates.length) return { error: "Keine passende Runde gefunden. Bitte anderen Start oder andere Dauer probieren." };
    candidates.sort((a, b) => a.score - b.score);
    const best = candidates[0];
    best.minutes = Math.round((best.length / 1000 / speed) * 60);
    best.startOffset = Math.round(start.distance);
    return best;
  }
  function score(g, ids, length) {
    let stress = 0,
      green = 0,
      besideMain = 0,
      crossings = 0,
      unmarked = 0,
      loud = 0,
      zone = 0,
      bikes = 0;
    const count = new Map();
    for (const id of ids) count.set(id, (count.get(id) || 0) + 1);
    let twice = 0;
    for (const [id, c] of count) if (c > 1) twice += g.edges[id].len * (c - 1);
    for (const id of ids) {
      const e = g.edges[id];
      stress += e.cost;
      if (e.flags & FLAG.green) green += e.len;
      if (e.flags & FLAG.besideMain || e.cls === CLS.main) besideMain += e.len;
      if ((e.flags >> 5) & 3 || (e.flags >> 7) & 3) loud += e.len;
      if (e.zone) zone += e.len;
      if (e.flags & FLAG.sharedBikes) bikes += e.len;
      if (e.cls === CLS.crossing && e.flags & FLAG.mainCrossing) {
        crossings++;
        if (!(e.flags & FLAG.marked)) unmarked++;
      }
    }
    // Line on the map: the edge points in walking order.
    const line = [];
    let at = null;
    for (const id of ids) {
      const e = g.edges[id];
      const pts = at === null || at === e.a ? e.ll : [...e.ll].reverse();
      at = at === null ? e.b : at === e.a ? e.b : e.a;
      if (line.length) pts.shift();
      line.push(...pts);
    }
    // Same way there and back counts against the round.
    return {
      score: stress / length + (twice / length) * 0.5,
      length: Math.round(length),
      stressPerMetre: +(stress / length).toFixed(2),
      greenShare: Math.round((green / length) * 100),
      besideMain: Math.round(besideMain),
      loud: Math.round(loud), // metres with 65 dB or more
      dogZone: Math.round(zone), // metres through or along dog zones
      sharedBikes: Math.round(bikes), // metres on paths shared with cyclists
      mainCrossings: crossings,
      unmarkedCrossings: unmarked,
      twiceShare: Math.round((twice / length) * 100),
      line, // [lon, lat] points
    };
  }

  // ---------- a way from A to B ----------
  // The tiles covering both points plus about 500 m around them.
  function tilesBetween([ax, ay], [bx, by]) {
    const mx = 500 / KX,
      my = 500 / KY;
    const keys = [];
    for (let x = Math.floor((Math.min(ax, bx) - mx) / TW); x <= Math.floor((Math.max(ax, bx) + mx) / TW); x++)
      for (let y = Math.floor((Math.min(ay, by) - my) / TH); y <= Math.floor((Math.max(ay, by) + my) / TH); y++)
        keys.push(x + "_" + y);
    return keys;
  }
  const MAX_WAY = 12000; // metres as the crow flies; further is not a walk any more
  // opts: { rows, from: [lon, lat], to: [lon, lat], speedKmh = 4, levels, withDog, bans, works }
  // Returns the calmest way and how much longer it is than the shortest one.
  // opts: { rows, from: [lon, lat], to: [lon, lat], via: [[lon, lat], …] (optional, in this order),
  //         speedKmh = 4, levels, withDog, bans, dogZones, works }
  // Returns the calmest way through all points and how much longer it is than the shortest one.
  function planPath(opts) {
    const points = [opts.from, ...(opts.via || []), opts.to];
    let crow = 0;
    for (let i = 1; i < points.length; i++) crow += metres(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1]);
    if (crow > MAX_WAY) return { error: "Der Weg ist mehr als 12 km lang. Für so weite Wege bitte Öffis nehmen." };
    const works = (opts.works || []).map((w) => (w.ring ? { type: "Polygon", coordinates: [w.ring] } : w));
    const g = buildGraph(opts.rows, { levels: opts.levels || {}, withDog: !!opts.withDog, bans: opts.bans, dogZones: opts.dogZones, works });
    if (!g.nodes.length) return { error: "Kein Wegenetz geladen." };
    const snapped = points.map((p) => nearestNode(g, p));
    const name = (i) => (i === 0 ? "des Starts" : i === points.length - 1 ? "des Ziels" : "von Punkt " + i);
    for (let i = 0; i < snapped.length; i++) if (snapped[i].distance > 300) return { error: "Kein Weg in der Nähe " + name(i) + " gefunden." };
    const short = { ...g, edges: g.edges.map((e) => ({ ...e, cost: e.len })) };
    const ids = [],
      shortIds = [];
    for (let i = 1; i < snapped.length; i++) {
      const a = snapped[i - 1].node,
        b = snapped[i].node;
      if (a === b) continue;
      const leg = pathTo(g, dijkstra(g, a, b), a, b);
      if (!leg) return { error: "Kein durchgehender Weg " + (i === 1 ? "vom Start" : "ab Punkt " + (i - 1)) + " gefunden" + (opts.withDog ? " (mit Hund sind Verbotszonen gesperrt)." : ".") };
      ids.push(...leg);
      shortIds.push(...(pathTo(short, dijkstra(short, a, b), a, b) || leg));
    }
    if (!ids.length) return { error: "Start und Ziel liegen am selben Punkt." };
    const length = ids.reduce((m, id) => m + g.edges[id].len, 0),
      shortest = shortIds.reduce((m, id) => m + g.edges[id].len, 0),
      shortestStress = shortIds.reduce((m, id) => m + g.edges[id].cost, 0);
    const result = score(g, ids, length);
    result.minutes = Math.round((length / 1000 / (opts.speedKmh || 4)) * 60);
    result.longer = Math.max(0, Math.round(length - shortest));
    // How much calmer than the shortest way (through the same points), in per cent of stress points.
    const stress = ids.reduce((m, id) => m + g.edges[id].cost, 0);
    result.calmer = shortestStress > 0 ? Math.max(0, Math.round((1 - stress / shortestStress) * 100)) : 0;
    return result;
  }
  // The tiles for a way through several points: the box around all of them.
  function tilesForPoints(points) {
    const xs = points.map((p) => p[0]),
      ys = points.map((p) => p[1]);
    return tilesBetween([Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]);
  }

  const api = { plan, planPath, tilesAround, tilesBetween, tilesForPoints, buildGraph, COST, CLS, FLAG, TW, TH };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.RoutePlanner = api;
})(typeof window !== "undefined" ? window : globalThis);
