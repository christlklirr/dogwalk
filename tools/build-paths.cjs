// Builds the walking network for the route planner: small tiles in paths/ (one JSON file per tile).
// Run with:  cd tools && npm install && node build-paths.cjs
// It downloads tools/osm/wien.osm.pbf (OpenStreetMap, about 50 MB, updated daily) if it is missing;
// delete that file to get fresh data. Source: © OpenStreetMap contributors (ODbL). The tiles are
// a derived database and stay under the ODbL.
//
// What is kept: every way people may walk on (footways, sidewalks, park paths, passages, steps,
// pedestrian zones, quiet and main streets). Left out: motorways, ways marked private or "no walking",
// and streets whose sidewalks are mapped as their own lines (people walk on those instead).
//
// Tile format (paths/<x>_<y>.json), all positions as whole numbers (degrees × 100000, about 1 m):
//   { "tile": [x, y], "edges": [[x0, y0, dx1, dy1, …, length_m, class, flags], …] }
// An edge runs from one junction to the next; its points are stored as the first point and then
// differences. Edges touching several tiles are stored in the tile of their first point; the planner
// joins tiles by matching end points.
//   class: 0 path/footway, 1 sidewalk, 2 quiet street, 3 pedestrian zone, 4 steps, 5 main street,
//          6 crossing
//   flags: 1 beside a main street, 2 marked crossing (zebra or lights), 4 crossing of a main street,
//          8 in a park, green area or allotment garden, 16 covered passage,
//          bits 5–6 (×32): road noise 0–3, bits 7–8 (×128): rail noise 0–3
//          (0 below 65 dB, 1 = 65–70, 2 = 70–75, 3 = 75 dB and more; official noise map, see noise.cjs),
//          512 shared with bikes (one path for both, not separated), 1024 bridge or underpass,
//          2048 shared with bikes and known to be narrow (width below 2.5 m)
"use strict";
const fs = require("fs");
const path = require("path");
const { Writable } = require("stream");
const parseOSM = require("osm-pbf-parser");
const { loadNoise } = require("./noise.cjs");

const SOURCE = "https://download.openstreetmap.fr/extracts/europe/austria/wien.osm.pbf";
const PBF = path.join(__dirname, "osm", "wien.osm.pbf");
const OUT = path.join(__dirname, "..", "paths");
// Tile size: about 1.5 km × 1.7 km. A 60-minute round needs at most 3 × 3 tiles around the start.
const TW = 0.02,
  TH = 0.015;
const SCALE = 1e5;
// A point counts as green when at least this share of the city green layer lies around it.
const GREEN_SHARE = Number(process.env.GREEN_SHARE || 0.75);
const KX = 74000,
  KY = 111000; // metres per degree in Vienna
const MAIN = new Set(["primary", "secondary", "tertiary", "primary_link", "secondary_link", "tertiary_link"]);
const QUIET = new Set(["residential", "living_street", "service", "unclassified", "road", "track"]);
const PATHS = new Set(["footway", "path", "cycleway", "bridleway", "corridor"]);
const GREEN = (t) =>
  ["park", "garden", "playground", "dog_park", "nature_reserve", "recreation_ground"].includes(t.leisure) ||
  ["grass", "meadow", "forest", "recreation_ground", "village_green", "cemetery", "allotments"].includes(t.landuse) ||
  ["wood", "scrub", "grassland", "heath"].includes(t.natural);

async function download() {
  if (fs.existsSync(PBF)) return;
  fs.mkdirSync(path.dirname(PBF), { recursive: true });
  console.log("Lade " + SOURCE + " …");
  const res = await fetch(SOURCE, { headers: { "User-Agent": "dogwalk-map/1.0 (open data map)" } });
  if (!res.ok) throw Error("Download fehlgeschlagen: " + res.status);
  fs.writeFileSync(PBF, Buffer.from(await res.arrayBuffer()));
}

// One pass over the file; onItem gets each node, way or relation.
function read(onItem) {
  return new Promise((resolve, reject) =>
    fs
      .createReadStream(PBF)
      .pipe(parseOSM())
      .pipe(
        new Writable({
          objectMode: true,
          write(items, _, next) {
            for (const it of items) onItem(it);
            next();
          },
        }),
      )
      .on("finish", resolve)
      .on("error", reject),
  );
}

function walkClass(t) {
  const h = t.highway;
  if (!h || t.area === "yes") return null;
  if (t.foot === "no" || t.foot === "private") return null;
  if ((t.access === "private" || t.access === "no") && !["yes", "designated", "permissive"].includes(t.foot)) return null;
  if (h === "footway" && t.footway === "sidewalk") return 1;
  if (h === "footway" && t.footway === "crossing") return 6;
  if (h === "steps") return 4;
  if (h === "pedestrian") return 3;
  if (PATHS.has(h)) return h === "cycleway" && !["yes", "designated"].includes(t.foot) ? null : 0;
  const separate = ["sidewalk", "sidewalk:both", "sidewalk:left", "sidewalk:right"].some((k) => t[k] === "separate");
  if (MAIN.has(h)) return separate ? null : 5;
  if (QUIET.has(h)) return separate ? null : 2;
  return null; // motorways, trunk roads, platforms, construction …
}

async function main() {
  await download();
  console.log("Lade Lärmkarte …");
  const raster = await loadNoise();
  const noise = raster.level;
  // Pass 1: ways and relations, to know which nodes are needed.
  const walk = [], // { refs, cls, flags }
    mainRoads = [], // refs of main streets (also those with separate sidewalks)
    greenWays = new Map(), // way id -> refs (closed green ways and multipolygon members)
    greenRel = []; // outer member way ids per green multipolygon
  const wayRefs = new Map(); // id -> refs for possible multipolygon members
  const mainNode = new Set();
  await read((it) => {
    if (it.type === "way") {
      const t = it.tags || {};
      const cls = walkClass(t);
      if (cls !== null) {
        let flags = 0;
        if (t.tunnel === "building_passage" || t.covered === "yes") flags |= 16;
        // Walkers and cyclists share one narrow path (e.g. along the Liesing): bikes come close.
        const bikes = t.highway === "cycleway" || ["designated", "yes"].includes(t.bicycle);
        if (bikes && [0, 3].includes(cls) && t.segregated !== "yes") {
          flags |= 512;
          // Width is rarely mapped (about 5 %); only a known narrow path counts as really unpleasant.
          const width = parseFloat(String(t.width || "").replace(",", "."));
          if (width > 0 && width < 2.5) flags |= 2048;
        }
        // Bridges and underpasses: a calm way across a big road, even if the road below is loud.
        if ((t.bridge && t.bridge !== "no") || t.tunnel === "yes" || t.layer < 0) flags |= 1024;
        if (cls === 6 && ["zebra", "marked", "traffic_signals", "uncontrolled"].includes(t.crossing)) flags |= 2;
        walk.push({ refs: it.refs, cls, flags });
      }
      if (MAIN.has(t.highway) || t.highway === "trunk") {
        mainRoads.push(it.refs);
        for (const r of it.refs) mainNode.add(r);
      }
      if (GREEN(t) && it.refs.length > 3 && it.refs[0] === it.refs[it.refs.length - 1]) greenWays.set(it.id, it.refs);
      else if (!t.highway && !t.building) wayRefs.set(it.id, it.refs);
    } else if (it.type === "relation") {
      const t = it.tags || {};
      if (t.type === "multipolygon" && GREEN(t))
        greenRel.push(it.members.filter((m) => m.type === "way" && m.role !== "inner").map((m) => m.ref));
    }
  });
  // Green multipolygons: join their outer ways into closed rings.
  const rings = [...greenWays.values()];
  for (const ids of greenRel) {
    const parts = ids.map((id) => greenWays.get(id) || wayRefs.get(id)).filter(Boolean).map((r) => [...r]);
    while (parts.length) {
      let ring = parts.shift();
      let grown = true;
      while (ring[0] !== ring[ring.length - 1] && grown) {
        grown = false;
        for (let i = 0; i < parts.length; i++) {
          const p = parts[i],
            end = ring[ring.length - 1];
          if (p[0] === end) ring = ring.concat(p.slice(1));
          else if (p[p.length - 1] === end) ring = ring.concat(p.slice(0, -1).reverse());
          else continue;
          parts.splice(i, 1);
          grown = true;
          break;
        }
      }
      if (ring.length > 3 && ring[0] === ring[ring.length - 1]) rings.push(ring);
    }
  }
  wayRefs.clear();
  const need = new Set();
  for (const w of walk) for (const r of w.refs) need.add(r);
  for (const r of mainRoads) for (const n of r) need.add(n);
  for (const r of rings) for (const n of r) need.add(n);
  // Pass 2: positions of the needed nodes (whole numbers, ~1 m).
  const pos = new Map();
  await read((it) => {
    if (it.type === "node" && need.has(it.id)) pos.set(it.id, [Math.round(it.lon * SCALE), Math.round(it.lat * SCALE)]);
  });
  need.clear();
  const P = (id) => pos.get(id);

  // Grid indexes (cells of about 40 m) for main streets and green areas.
  const CELL = 50; // in 1e-5 degrees
  const cellKey = (x, y) => Math.floor(x / CELL) + ":" + Math.floor(y / CELL);
  const roadGrid = new Map();
  for (const refs of mainRoads)
    for (let i = 1; i < refs.length; i++) {
      const a = P(refs[i - 1]),
        b = P(refs[i]);
      if (!a || !b) continue;
      const seg = [a, b];
      for (const k of new Set([cellKey(...a), cellKey(...b), cellKey((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)])) {
        if (!roadGrid.has(k)) roadGrid.set(k, []);
        roadGrid.get(k).push(seg);
      }
    }
  const metres = ([ax, ay], [bx, by]) => Math.hypot(((bx - ax) / SCALE) * KX, ((by - ay) / SCALE) * KY);
  function nearMainRoad([x, y], limit = 18) {
    const cx = Math.floor(x / CELL),
      cy = Math.floor(y / CELL);
    for (let i = -1; i <= 1; i++)
      for (let j = -1; j <= 1; j++)
        for (const [a, b] of roadGrid.get(cx + i + ":" + (cy + j)) || []) {
          const dx = ((b[0] - a[0]) / SCALE) * KX,
            dy = ((b[1] - a[1]) / SCALE) * KY,
            px = ((x - a[0]) / SCALE) * KX,
            py = ((y - a[1]) / SCALE) * KY,
            t = Math.max(0, Math.min(1, (px * dx + py * dy) / (dx * dx + dy * dy || 1)));
          if (Math.hypot(px - t * dx, py - t * dy) < limit) return true;
        }
    return false;
  }
  const polys = rings
    .map((r) => r.map(P).filter(Boolean))
    .filter((r) => r.length > 3)
    .map((r) => {
      const xs = r.map((p) => p[0]),
        ys = r.map((p) => p[1]);
      return { r, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] };
    });
  const GCELL = 500; // ~500 m cells for the green index
  const greenGrid = new Map();
  for (const p of polys)
    for (let gx = Math.floor(p.box[0] / GCELL); gx <= Math.floor(p.box[2] / GCELL); gx++)
      for (let gy = Math.floor(p.box[1] / GCELL); gy <= Math.floor(p.box[3] / GCELL); gy++) {
        const k = gx + ":" + gy;
        if (!greenGrid.has(k)) greenGrid.set(k, []);
        greenGrid.get(k).push(p);
      }
  function inGreen([x, y]) {
    for (const p of greenGrid.get(Math.floor(x / GCELL) + ":" + Math.floor(y / GCELL)) || []) {
      if (x < p.box[0] || x > p.box[2] || y < p.box[1] || y > p.box[3]) continue;
      let inside = false;
      for (let i = 0, j = p.r.length - 1; i < p.r.length; j = i++) {
        const [xi, yi] = p.r[i],
          [xj, yj] = p.r[j];
        if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
      }
      if (inside) return true;
    }
    return false;
  }

  // Junctions: nodes used by more than one walkable way, and way ends.
  const uses = new Map();
  for (const w of walk)
    w.refs.forEach((r, i) => uses.set(r, (uses.get(r) || 0) + (i === 0 || i === w.refs.length - 1 ? 2 : 1)));
  const tiles = new Map();
  let edges = 0,
    total = 0;
  for (const w of walk) {
    let part = [];
    const flush = () => {
      const pts = part.map(P).filter(Boolean);
      part = [];
      if (pts.length < 2) return;
      let len = 0;
      for (let i = 1; i < pts.length; i++) len += metres(pts[i - 1], pts[i]);
      if (len < 0.5) return;
      const mid = pts[Math.floor(pts.length / 2)],
        midpoint = pts.length === 2 ? [(pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2] : mid;
      let flags = w.flags;
      if ((w.cls === 1 || w.cls === 0) && nearMainRoad(midpoint)) flags |= 1;
      if (w.cls === 6 && w.refs.some((r) => mainNode.has(r))) flags |= 4;
      // Green: inside an OpenStreetMap park or green area, or mostly beside the city green areas.
      let green = 0,
        samples = 0;
      // Loudest noise band along the way, checked about every 10 m.
      let road = 0,
        rail = 0;
      for (let i = 0; i < pts.length; i++) {
        const steps = i === 0 ? 1 : Math.max(1, Math.round(metres(pts[i - 1], pts[i]) / 10));
        for (let k = 1; k <= steps; k++) {
          const t = i === 0 ? 1 : k / steps,
            x = i === 0 ? pts[0][0] : pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t,
            y = i === 0 ? pts[0][1] : pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t;
          road = Math.max(road, noise("road", x / SCALE, y / SCALE));
          rail = Math.max(rail, noise("rail", x / SCALE, y / SCALE));
          samples++;
          if (raster.green(x / SCALE, y / SCALE) >= GREEN_SHARE) green++;
        }
      }
      if (w.cls !== 5 && (inGreen(midpoint) || green >= samples / 2)) flags |= 8;
      flags |= road * 32 + rail * 128;
      const row = [pts[0][0], pts[0][1]];
      for (let i = 1; i < pts.length; i++) row.push(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      row.push(Math.round(len), w.cls, flags);
      const key = Math.floor(pts[0][0] / SCALE / TW) + "_" + Math.floor(pts[0][1] / SCALE / TH);
      if (!tiles.has(key)) tiles.set(key, []);
      tiles.get(key).push(row);
      edges++;
      total += len;
    };
    w.refs.forEach((r, i) => {
      part.push(r);
      if (i > 0 && i < w.refs.length - 1 && uses.get(r) > 1) {
        flush();
        part.push(r);
      }
    });
    flush();
  }
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT);
  let bytes = 0;
  for (const [key, list] of tiles) {
    const text = JSON.stringify({ tile: key.split("_").map(Number), edges: list });
    fs.writeFileSync(path.join(OUT, key + ".json"), text);
    bytes += text.length;
  }
  fs.writeFileSync(
    path.join(OUT, "index.json"),
    JSON.stringify({ built: new Date().toISOString().slice(0, 10), source: "OpenStreetMap (ODbL)", tile: [TW, TH], scale: SCALE, tiles: [...tiles.keys()].sort() }),
  );
  console.log(
    tiles.size + " Kacheln, " + edges + " Wegstücke, " + Math.round(total / 1000) + " km, " + (bytes / 1e6).toFixed(1) + " MB",
  );
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
