// Tests for route.js with a small made-up network (a grid of streets), no real data needed.
// Run with:  node --test tests/
const test = require("node:test");
const assert = require("node:assert/strict");
const R = require("../route.js");

const SCALE = 1e5;
const LON = 16.35,
  LAT = 48.2;
// A grid of 11 × 11 crossings, 100 m apart. flagsFor(i, j, horizontal) can mark single edges.
function grid(flagsFor = () => [1, 0]) {
  const dx = 100 / 74000,
    dy = 100 / 111000;
  const rows = [];
  const p = (i, j) => [Math.round((LON + i * dx) * SCALE), Math.round((LAT + j * dy) * SCALE)];
  for (let i = 0; i <= 10; i++)
    for (let j = 0; j <= 10; j++) {
      for (const [h, ni, nj] of [[true, i + 1, j], [false, i, j + 1]]) {
        if (ni > 10 || nj > 10) continue;
        const a = p(i, j),
          b = p(ni, nj);
        const [cls, flags] = flagsFor(i, j, h);
        rows.push([a[0], a[1], b[0] - a[0], b[1] - a[1], 100, cls, flags]);
      }
    }
  return rows;
}
const center = [LON + 500 / 74000, LAT + 500 / 111000];
const lonAt = (i) => LON + (i * 100) / 74000;

test("finds a round close to the chosen time", () => {
  const r = R.plan({ rows: grid(), start: center, minutes: 30, levels: {} });
  assert.equal(r.error, undefined);
  assert.ok(r.length >= 1750 * 0.75 && r.length <= 1750 * 1.3, "length " + r.length);
  // It ends where it starts.
  assert.deepEqual(r.line[0], r.line[r.line.length - 1]);
});

test("avoids a loud street while road noise counts, but uses it when it is quiet", () => {
  // The whole column i = 5 to the right of the start is a main street.
  const rows = grid((i, j, h) => (!h && i === 5 ? [R.CLS.main, 0] : [R.CLS.quiet, 0]));
  const loud = R.plan({ rows, start: center, minutes: 30, levels: { roadNoise: 2 } });
  const quiet = R.plan({ rows, start: center, minutes: 30, levels: { roadNoise: 0 } });
  assert.ok(loud.besideMain <= quiet.besideMain, loud.besideMain + " vs " + quiet.besideMain);
  assert.ok(loud.stressPerMetre <= 1.5);
});

test("prefers green paths", () => {
  // Everything east of the start is a park.
  const rows = grid((i) => (i >= 5 ? [R.CLS.path, R.FLAG.green] : [R.CLS.quiet, 0]));
  const r = R.plan({ rows, start: center, minutes: 30, levels: {} });
  assert.ok(r.greenShare >= 60, "green " + r.greenShare);
});

test("never enters a dog ban area with a dog, but may without", () => {
  // Ban area: the whole eastern half (columns 6 to 10).
  const ban = {
    type: "Feature",
    geometry: {
      type: "Polygon",
      coordinates: [[[lonAt(5.5), LAT - 0.01], [lonAt(11), LAT - 0.01], [lonAt(11), LAT + 0.02], [lonAt(5.5), LAT + 0.02], [lonAt(5.5), LAT - 0.01]]],
    },
  };
  const rows = grid((i) => (i >= 6 ? [R.CLS.path, R.FLAG.green] : [R.CLS.quiet, 0]));
  const dog = R.plan({ rows, start: center, minutes: 30, levels: {}, withDog: true, bans: [ban] });
  assert.equal(dog.error, undefined);
  assert.ok(dog.line.every(([lon]) => lon < lonAt(5.6)), "with dog the round stays west of the ban area");
  const human = R.plan({ rows, start: center, minutes: 30, levels: {}, withDog: false, bans: [ban] });
  assert.ok(human.line.some(([lon]) => lon > lonAt(6)), "without dog the green east side is used");
});

test("a start far from any way gives a clear message", () => {
  const r = R.plan({ rows: grid(), start: [LON + 0.1, LAT + 0.1], minutes: 30, levels: {} });
  assert.match(r.error, /Kein Weg/);
});

test("needs at most 3 × 3 tiles", () => {
  assert.ok(R.tilesAround([16.37, 48.2], 3500).length <= 9);
});

test("A → B: takes a calm detour instead of the loud direct street", () => {
  // Row j = 5 is a loud main street; the quiet streets around it are a little longer.
  const rows = grid((i, j, h) => (h && j === 5 ? [R.CLS.main, 0] : [R.CLS.quiet, 0]));
  const from = [LON, LAT + 500 / 111000],
    to = [lonAt(10), LAT + 500 / 111000];
  const r = R.planPath({ rows, from, to, levels: { roadNoise: 2 } });
  assert.equal(r.error, undefined);
  assert.ok(r.besideMain < 1000, "beside main " + r.besideMain);
  assert.ok(r.longer > 0 && r.calmer > 0, "longer " + r.longer + ", calmer " + r.calmer);
});

test("A → B with a dog never crosses a ban area", () => {
  const ban = {
    type: "Feature",
    geometry: { type: "Polygon", coordinates: [[[lonAt(4.5), LAT + 300 / 111000], [lonAt(5.5), LAT + 300 / 111000], [lonAt(5.5), LAT + 700 / 111000], [lonAt(4.5), LAT + 700 / 111000], [lonAt(4.5), LAT + 300 / 111000]]] },
  };
  const from = [LON, LAT + 500 / 111000],
    to = [lonAt(10), LAT + 500 / 111000];
  const r = R.planPath({ rows: grid(), from, to, levels: {}, withDog: true, bans: [ban] });
  assert.equal(r.error, undefined);
  const lat = (m) => LAT + m / 111000;
  assert.ok(!r.line.some(([lon, la]) => lon > lonAt(4.6) && lon < lonAt(5.4) && la > lat(350) && la < lat(650)));
});

test("A → B: a far destination gets a clear message", () => {
  const r = R.planPath({ rows: grid(), from: [16.2, 48.1], to: [16.5, 48.3], levels: {} });
  assert.match(r.error, /Öffis/);
});

test("A → B through points: passes every point in order", () => {
  const from = [LON, LAT],
    via = [[lonAt(5), LAT + 900 / 111000]],
    to = [lonAt(10), LAT];
  const r = R.planPath({ rows: grid(), from, to, via, levels: {} });
  assert.equal(r.error, undefined);
  const near = (p) => r.line.some(([x, y]) => Math.hypot((x - p[0]) * 74000, (y - p[1]) * 111000) < 5);
  assert.ok(near(via[0]), "goes through the point");
  assert.ok(r.length >= 1800, "detour through the point, length " + r.length);
});

test("on a bridge the loud road below does not count", () => {
  const loudBridge = R.FLAG.crossingStructure | (3 << 5);
  const rows = grid((i, j, h) => (h && j === 5 ? [R.CLS.path, i === 5 ? loudBridge : 3 << 5] : [R.CLS.quiet, 0]));
  const g = R.buildGraph(rows, { levels: { roadNoise: 2 }, withDog: false });
  const bridge = g.edges.find((e) => e.flags & R.FLAG.crossingStructure);
  const loud = g.edges.find((e) => !(e.flags & R.FLAG.crossingStructure) && (e.flags >> 5) & 3);
  assert.equal(bridge.cost, 100);
  assert.equal(loud.cost, 400);
});
