"use strict";
// "Weg planen" in the side panel: the calmest walking way, from A to B or through points tapped on
// the map (see route.js for the maths).
//   Start: the "Von" address, else our location, else the first tapped point, else the searched
//          address or the middle of the map.
//   Ziel:  the "Nach" address, else the last tapped point (shown with a flag).
//   All other tapped points are walked through in order. Tap a point again to remove it.
// The round walk (RoutePlanner.plan) is built too, but set aside for now (Notion, 3.12.2026).
function setupPlanner(map, getStart) {
  const el = (id) => document.getElementById(id);
  // While the form is hidden (see index.html), the planner stays off, also for shared links.
  if (!el("routeForm") || el("routeForm").hidden || !window.RoutePlanner) return;
  let line = null,
    marks = [],
    points = [], // tapped points: L.marker
    picking = false;
  const tiles = new Map(); // tile key -> promise of its edges (loaded once)
  // The way gets its own layer above the areas (drawn as SVG), so a tap on it reaches it:
  // the canvas layers of dog zones and green areas would catch the tap otherwise.
  map.createPane("route").style.zIndex = 460;
  const routeRenderer = L.svg({ pane: "route" });
  let works = null,
    bans = null,
    shared = null; // the last planned way, for "Weg teilen"

  function tile(key) {
    if (!tiles.has(key))
      tiles.set(
        key,
        fetch("paths/" + key + ".json")
          .then((r) => (r.ok ? r.json() : { edges: [] }))
          .then((t) => t.edges)
          .catch(() => []),
      );
    return tiles.get(key);
  }
  const once = (value, load) => value || load();
  // Address in Vienna -> { lon, lat, name } (the city's address service, as the map search).
  async function address(text) {
    // A point as "48.165, 16.341" (latitude, longitude) also works, e.g. a spot without an address.
    const at = text.match(/^\s*(4[78]\.\d+)\s*[,;]\s*(1[67]\.\d+)\s*$/);
    if (at) return { lon: +at[2], lat: +at[1], name: "Punkt " + (+at[1]).toFixed(4) + ", " + (+at[2]).toFixed(4) };
    const url = new URL("https://data.wien.gv.at/daten/OGDAddressService.svc/GetAddressInfo");
    url.search = new URLSearchParams({ Address: text, crs: "EPSG:4326" });
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    const hit = (await res.json()).features?.[0];
    if (!hit) return null;
    const [lon, lat] = hit.geometry.coordinates;
    return { lon, lat, name: hit.properties.Adresse || text };
  }

  // ---------- tapped points ----------
  const FLAG_SVG =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M5 21V4M5 4h11l-2 4 2 4H5"/></svg>';
  // Which tapped point is what: start (no address and no location), ziel (no "Nach" address), else a number.
  function roles() {
    const startFromPoint = !el("routeFrom").value.trim() && (sharedStart || getStart().label !== "Unser Standort");
    const zielFromPoint = !el("routeTo").value.trim();
    return points.map((_, i) => {
      if (startFromPoint && i === 0 && points.length > 1) return "start";
      if (zielFromPoint && i === points.length - 1) return "ziel";
      return "via";
    });
  }
  function redraw() {
    let n = 0;
    roles().forEach((role, i) => {
      const label = role === "start" ? "Start" : role === "ziel" ? FLAG_SVG : String(++n);
      points[i].setIcon(
        L.divIcon({
          className: "route-point route-point-" + role,
          html: "<span>" + label + "</span>",
          iconSize: [26, 26],
          iconAnchor: [13, 13],
        }),
      );
      points[i].options.title = role === "start" ? "Start" : role === "ziel" ? "Ziel" : "Punkt " + n;
    });
    el("pointCount").textContent = points.length
      ? points.length + (points.length === 1 ? " Punkt" : " Punkte")
      : "Noch keine Punkte";
  }
  // A way is on the map: plan it again after a point was moved, added or removed.
  const replan = () => {
    if (line && points.length) el("routeForm").requestSubmit();
  };
  function addPoint(event, always, at = points.length) {
    if (!picking && !always) return;
    const marker = L.marker(event.latlng, { keyboard: false, bubblingMouseEvents: false, draggable: true }).addTo(map);
    // Tap a point again: it is removed. Drag it: it moves.
    marker.on("click", (e) => {
      L.DomEvent.stop(e);
      marker.remove();
      points = points.filter((p) => p !== marker);
      redraw();
      replan();
    });
    marker.on("dragend", replan);
    points.splice(at, 0, marker);
    redraw();
  }
  // Tap the planned way: a new point is put in there, between the points it lies between.
  function insertOnLine(e) {
    L.DomEvent.stop(e);
    const pts = line.getLatLngs();
    const nearest = (ll) => {
      let best = 0,
        bd = Infinity;
      pts.forEach((p, i) => {
        const d = map.distance(p, ll);
        if (d < bd) {
          bd = d;
          best = i;
        }
      });
      return best;
    };
    const at = nearest(e.latlng);
    const before = points.filter((p) => nearest(p.getLatLng()) <= at).length;
    addPoint({ latlng: e.latlng }, true, before);
    replan();
  }
  map.on("click", addPoint);
  // While picking, a tap on a dog zone or another area sets a point instead of opening its info.
  map.on("popupopen", (e) => {
    if (!picking) return;
    const at = e.popup.getLatLng();
    map.closePopup();
    addPoint({ latlng: at });
  });
  function pick(on) {
    picking = on;
    map.getContainer().classList.toggle("route-picking", on);
    el("pointBar").hidden = !on;
    el("routePick").setAttribute("aria-pressed", String(on));
    if (on) {
      redraw();
      // Phones: close the sheet so the map can be tapped.
      if (document.body.classList.contains("sheet-open")) el("sheetClose").click();
    }
  }
  el("routePick").onclick = () => pick(!picking);
  el("pointDone").onclick = () => pick(false);
  el("pointPlan").onclick = () => el("routeForm").requestSubmit();
  for (const id of ["routeFrom", "routeTo"]) el(id).addEventListener("input", redraw);

  function clear(all) {
    line?.remove();
    marks.forEach((m) => m.remove());
    line = null;
    marks = [];
    if (all) {
      points.forEach((p) => p.remove());
      points = [];
      redraw();
    }
    el("routeClear").hidden = !points.length;
    el("routeShare").hidden = true;
  }
  el("routeClear").onclick = () => {
    clear(true);
    el("routeText").textContent = "";
  };
  const pin = ([lon, lat], text, fill) =>
    L.circleMarker([lat, lon], { radius: 7, color: "#fff", weight: 2, fillColor: fill, fillOpacity: 1 })
      .bindTooltip(text)
      .addTo(map);

  // ---------- share a way as a link ----------
  // The link holds the points (latitude,longitude; …) and "mit Hund"; whoever opens it gets the same
  // points and the way is planned again (with their chosen time). No account, nothing stored.
  function shareLink() {
    const pts = shared.points.map(([lon, lat]) => lat.toFixed(5) + "," + lon.toFixed(5)).join(";");
    return location.origin + location.pathname + "#weg=" + pts + "&hund=" + (shared.withDog ? 1 : 0);
  }
  el("routeShare").onclick = async () => {
    if (!shared) return;
    const url = shareLink();
    try {
      if (navigator.share) {
        await navigator.share({ title: "Ruhiger Weg mit Hund", text: "Ein ruhiger Weg aus den Wiener Pfotenwegen:", url });
        return;
      }
      await navigator.clipboard.writeText(url);
      el("routeText").textContent += " Link kopiert – du kannst ihn jetzt einfügen und verschicken.";
    } catch (error) {
      if (error?.name === "AbortError") return; // closed the share window
      window.prompt("Diesen Link kopieren und verschicken:", url);
    }
  };
  // Opened from a shared link: put the points on the map and plan the way.
  function openShared() {
    const m = location.hash.match(/weg=([^&]+)/);
    if (!m) return;
    const pts = decodeURIComponent(m[1])
      .split(";")
      .map((p) => p.split(",").map(Number))
      .filter(([lat, lon]) => lat > 47 && lat < 49 && lon > 15 && lon < 18);
    if (pts.length < 2) return;
    el("routeDog").checked = !/hund=0/.test(location.hash);
    el("routeFrom").value = el("routeTo").value = "";
    // The shared points are the whole way: the first is the start, not our location.
    sharedStart = true;
    for (const [lat, lon] of pts) addPoint({ latlng: L.latLng(lat, lon) }, true);
    el("routeForm").requestSubmit();
    sharedStart = false;
  }
  let sharedStart = false;

  el("routeForm").onsubmit = async (event) => {
    event.preventDefault();
    const button = el("routePlan"),
      text = el("routeText");
    const fromText = el("routeFrom").value.trim(),
      toText = el("routeTo").value.trim();
    const tapped = points.map((p) => [p.getLatLng().lng, p.getLatLng().lat]);
    if (!toText && !tapped.length) {
      text.textContent = "Bitte ein Ziel eingeben oder Punkte auf der Karte antippen.";
      return;
    }
    const withDog = el("routeDog").checked,
      firstPlan = !line;
    button.disabled = el("pointPlan").disabled = true;
    text.textContent = "Weg wird gesucht …";
    el("pointText").textContent = "Weg wird gesucht …";
    try {
      // Start, Ziel and the points between them (see the top of this file).
      const via = [...tapped];
      let from, to;
      if (fromText) {
        const hit = await address(fromText);
        if (!hit) return (text.textContent = "Start nicht gefunden. Bitte Straße und Hausnummer prüfen.");
        from = { at: [hit.lon, hit.lat], name: hit.name };
      } else {
        const start = getStart();
        if (!sharedStart && (start.label === "Unser Standort" || via.length < 2 || toText))
          from = { at: [start.latlng.lng, start.latlng.lat], name: start.label };
        else from = { at: via.shift(), name: "Punkt auf der Karte" };
      }
      if (toText) {
        const hit = await address(toText);
        if (!hit) return (text.textContent = "Ziel nicht gefunden. Bitte Straße und Hausnummer prüfen.");
        to = { at: [hit.lon, hit.lat], name: hit.name };
      } else to = { at: via.pop(), name: "Punkt auf der Karte" };
      const all = [from.at, ...via, to.at];
      const keys = RoutePlanner.tilesForPoints(all);
      if (keys.length > 64) return (text.textContent = "Das ist zu weit für einen Fußweg. Für so weite Wege bitte Öffis nehmen.");
      const xs = all.map((p) => p[0]),
        ys = all.map((p) => p[1]);
      const [rowsByTile, sites, banData, zoneData] = await Promise.all([
        Promise.all(keys.map(tile)),
        (works = once(works, () => fetch("construction.json").then((r) => r.json()).then((j) => j.sites).catch(() => []))),
        withDog ? (bans = once(bans, () => DogData.load("bans").catch(() => null))) : null,
        // With a dog, ways through and along dog zones count as good as green ones.
        withDog
          ? DogData.load("dogs", DogData.region(Math.min(...xs) - 0.01, Math.min(...ys) - 0.01, Math.max(...xs) + 0.01, Math.max(...ys) + 0.01)).catch(() => null)
          : null,
      ]);
      const result = RoutePlanner.planPath({
        rows: rowsByTile.flat(),
        from: from.at,
        to: to.at,
        via,
        levels: {
          roadNoise: TimeNow.level("roadNoise"),
          railNoise: TimeNow.level("railNoise"),
          crowds: TimeNow.level("crowds"),
          works: TimeNow.level("works"),
        },
        withDog,
        bans: banData?.features || [],
        dogZones: zoneData?.features || [],
        works: sites,
      });
      if (result.error) return (text.textContent = el("pointText").textContent = result.error);
      clear(false);
      line = L.polyline(
        result.line.map(([lon, lat]) => [lat, lon]),
        { color: COLORS.petrol, weight: 6, opacity: 0.85, lineJoin: "round", bubblingMouseEvents: false, renderer: routeRenderer },
      )
        .on("click", insertOnLine)
        .addTo(map);
      // Start and Ziel get their own pins only when they did not come from a tapped point.
      if (fromText || from.name !== "Punkt auf der Karte") marks.push(pin(from.at, "Start: " + from.name, COLORS.petrol));
      if (toText) marks.push(pin(to.at, "Ziel: " + to.name, COLORS.orange));
      pick(false);
      // Show the whole way the first time; after moving a point the map stays where it is.
      if (firstPlan)
        setTimeout(() => {
          map.invalidateSize();
          map.fitBounds(line.getBounds(), { padding: [40, 40] });
        }, 300);
      const km = (result.length / 1000).toLocaleString("de-AT", { maximumFractionDigits: 1 });
      const parts = [km + " km, ca. " + result.minutes + " Minuten"];
      parts.push(result.longer < 50 ? "so kurz wie der kürzeste Weg" : result.longer + " m länger als der kürzeste Weg");
      if (result.calmer >= 5) parts.push(result.calmer + " % weniger Stress");
      parts.push(result.greenShare + " % im Grünen");
      parts.push(result.loud < 50 ? "fast nur ruhige Wege" : Math.round(result.loud / 10) * 10 + " m laut (ab 65 dB)");
      if (result.dogZone >= 50) parts.push(Math.round(result.dogZone / 10) * 10 + " m an oder in Hundezonen");
      if (result.sharedBikes >= 50) parts.push(Math.round(result.sharedBikes / 10) * 10 + " m Geh- und Radweg");
      if (result.mainCrossings)
        parts.push(result.mainCrossings + "× Hauptstraße queren" + (result.unmarkedCrossings ? "" : ", alle mit Zebrastreifen oder Ampel"));
      text.textContent =
        "Von " + from.name + " nach " + to.name + (via.length ? " über " + via.length + (via.length === 1 ? " Punkt" : " Punkte") : "") + ": " +
        parts.join(" · ") + ". Vorschlag ohne Gewähr – Schilder vor Ort beachten." +
        (withDog && !banData ? " Hinweis: Hundeverbotszonen konnten nicht geladen werden." : "");
      el("pointText").textContent = km + " km, ca. " + result.minutes + " Minuten";
      el("routeClear").hidden = false;
      // For "Weg teilen": all points of this way, in walking order.
      shared = { points: [from.at, ...via, to.at], withDog };
      el("routeShare").hidden = false;
    } catch {
      text.textContent = "Der Weg konnte gerade nicht berechnet werden. Bitte später nochmal probieren.";
    } finally {
      button.disabled = el("pointPlan").disabled = false;
    }
  };
  setTimeout(openShared, 500);
}
