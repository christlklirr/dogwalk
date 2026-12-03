// Noise levels from the official noise map of Austria (laerminfo.at, Lden 2022) and the green areas
// of the City of Vienna (Flächen-Mehrzweckkarte, the same layer the map shows) for the route planner.
// The map is only offered as pictures (WMS). We fetch it for Vienna once, about 5 m per pixel, in
// blocks of 1000 × 1000 pixels (kept in tools/noise/ so a new run needs no download), and read the
// colour at a point: 0 = below 65 dB, 1 = 65–70 dB, 2 = 70–75 dB, 3 = 75 dB and more.
"use strict";
const fs = require("fs");
const path = require("path");
const { PNG } = require("pngjs");

const SOURCES = {
  road: ["https://inspire.lfrz.gv.at/000804/wms", "2022_STRASSE_24H_ZONEN_OE"],
  rail: ["https://inspire.lfrz.gv.at/000804/wms", "2022_SCHIENE_24H_ZONEN_OE"],
  // Green areas incl. courtyards, private gardens and allotments: every drawn pixel is green.
  green: ["https://data.wien.gv.at/daten/geo", "ogdwien:FMZKGRUEN2OGD"],
};
const BOX = [16.18, 48.11, 16.58, 48.33]; // west, south, east, north (Vienna)
const PX = 1000; // pixels per block side
const BW = 0.0675, // block width in degrees (about 5 m per pixel)
  BH = 0.045;
const DIR = path.join(__dirname, "noise");
// Colours of the noise bands in the map (as in environment.js); 55 and 60 dB count as quiet.
const BANDS = [
  [[226, 242, 192], 0],
  [[243, 197, 130], 0],
  [[204, 71, 62], 1],
  [[118, 8, 92], 2],
  [[67, 11, 74], 3],
];

async function block(kind, bx, by) {
  const file = path.join(DIR, kind + "_" + bx + "_" + by + ".png");
  if (!fs.existsSync(file)) {
    const w = BOX[0] + bx * BW,
      s = BOX[1] + by * BH;
    const url =
      SOURCES[kind][0] +
      "?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&STYLES=&FORMAT=image/png&TRANSPARENT=true&CRS=EPSG:4326" +
      "&LAYERS=" + SOURCES[kind][1] +
      "&BBOX=" + [s, w, s + BH, w + BW].join(",") + // WMS 1.3.0 with EPSG:4326: latitude first
      "&WIDTH=" + PX + "&HEIGHT=" + PX;
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetch(url, { headers: { "User-Agent": "dogwalk-map/1.0 (open data map)" } });
        if (!res.ok || !String(res.headers.get("content-type")).includes("png")) throw Error("WMS " + res.status);
        fs.mkdirSync(DIR, { recursive: true });
        fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
        break;
      } catch (error) {
        if (attempt >= 3) throw error;
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
  }
  return PNG.sync.read(fs.readFileSync(file));
}

// Loads all blocks of both layers; returns level(kind, lon, lat).
async function loadNoise(log = () => {}) {
  const nx = Math.ceil((BOX[2] - BOX[0]) / BW),
    ny = Math.ceil((BOX[3] - BOX[1]) / BH);
  const images = { road: [], rail: [], green: [] };
  for (const kind of ["road", "rail", "green"])
    for (let bx = 0; bx < nx; bx++)
      for (let by = 0; by < ny; by++) {
        images[kind][bx + ":" + by] = await block(kind, bx, by);
        log(kind + " " + (bx * ny + by + 1) + "/" + nx * ny);
      }
  // Band of one pixel, or null for outlines, labels and empty pixels.
  function band(img, x, y) {
    if (x < 0 || y < 0 || x >= img.width || y >= img.height) return null;
    const i = (y * img.width + x) * 4;
    if (img.data[i + 3] < 128) return 0; // transparent: no noise band here
    const r = img.data[i],
      g = img.data[i + 1],
      b = img.data[i + 2];
    let best = null,
      bd = 60 * 60; // only colours close to a band count
    for (const [[br, bg, bb], level] of BANDS) {
      const d = (br - r) ** 2 + (bg - g) ** 2 + (bb - b) ** 2;
      if (d < bd) {
        bd = d;
        best = level;
      }
    }
    return best;
  }
  // Share of green pixels in a 5 × 5 window (about 25 m) around a point, 0 to 1. Paths in a park
  // are not drawn green themselves, so the surroundings decide.
  function green(lon, lat) {
    const bx = Math.floor((lon - BOX[0]) / BW),
      by = Math.floor((lat - BOX[1]) / BH);
    const img = images.green[bx + ":" + by];
    if (!img) return 0;
    const x = Math.floor(((lon - BOX[0] - bx * BW) / BW) * PX),
      y = Math.floor((1 - (lat - BOX[1] - by * BH) / BH) * PX);
    let on = 0,
      all = 0;
    for (let i = -2; i <= 2; i++)
      for (let j = -2; j <= 2; j++) {
        const px = x + i,
          py = y + j;
        if (px < 0 || py < 0 || px >= img.width || py >= img.height) continue;
        all++;
        if (img.data[(py * img.width + px) * 4 + 3] >= 128) on++;
      }
    return all ? on / all : 0;
  }
  return { level, green };
  function level(kind, lon, lat) {
    const bx = Math.floor((lon - BOX[0]) / BW),
      by = Math.floor((lat - BOX[1]) / BH);
    const img = images[kind][bx + ":" + by];
    if (!img) return 0;
    const x = Math.floor(((lon - BOX[0] - bx * BW) / BW) * PX),
      y = Math.floor((1 - (lat - BOX[1] - by * BH) / BH) * PX);
    // The loudest band in a 3 × 3 pixel window (about 15 m), skipping outlines.
    let max = 0;
    for (let i = -1; i <= 1; i++)
      for (let j = -1; j <= 1; j++) {
        const v = band(img, x + i, y + j);
        if (v !== null && v > max) max = v;
      }
    return max;
  }
}

module.exports = { loadNoise };
