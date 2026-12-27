"use strict";

const URLS = {
  cams: "data/nigeria_cams_latest.geojson",
  history: "data/nigeria_history.json",
  states: "data/nigeria_states.geojson",
  country: "data/nigeria_outline.geojson",
};
const BASEMAP_STYLE = "https://tiles.openfreemap.org/styles/positron";
// Used only if the national outline does not load.
const FALLBACK_BOUNDS = [
  [2.6, 4.2],
  [14.7, 13.95],
];
const NATIONAL_MAX_ZOOM = 7;
const HOUR = 60 * 60 * 1000;
const STALE_AFTER = 24 * HOUR;
const LATE_AFTER = 3 * HOUR; // the scheduled update runs every 2 hours
const STACKED = matchMedia("(max-width: 1023px)"); // the city details are below the map, as in styles.css
const FITTED = matchMedia("(min-width: 1024px) and (min-height: 600px)"); // only the readings scroll, as in styles.css
const MIN_HOURS_FOR_MEAN = 18;
const REGIONAL_KM = 50; // beyond about one cell of the coarser CAMS grid
const MAX_KM = 300; // everywhere in Nigeria is within 270 km of a listed location
const WHO_24H = { pm2_5: 15, pm10: 45 }; // guideline, µg/m³

const POLLUTANTS = [
  {
    key: "pm2_5",
    label: "PM2.5",
    info: "Very fine particles from smoke, vehicle exhaust and dust. They are small enough to travel deep into the lungs.",
  },
  {
    key: "pm10",
    label: "PM10",
    info: "Dust, smoke and other particles small enough to breathe in. PM10 includes PM2.5.",
  },
  {
    key: "nitrogen_dioxide",
    label: "Nitrogen dioxide (NO₂)",
    info: "Gas associated with traffic and fuel combustion.",
  },
  { key: "sulphur_dioxide", label: "Sulfur dioxide (SO₂)", info: "Gas produced by burning sulfur-containing fuels." },
  { key: "carbon_monoxide", label: "Carbon monoxide (CO)", info: "Gas produced by incomplete fuel combustion." },
  { key: "ozone", label: "Ground-level ozone (O₃)", info: "Pollution formed when other gases react in sunlight." },
  { key: "dust", label: "Mineral dust", info: "Fine soil and sand particles carried through the air." },
];
const PRIMARY = ["pm2_5", "pm10"];

// US EPA AQI categories. The index and category of each city are worked out in build_data.py, whose names these match.
// The page needs the PM2.5 limits only to categorise the national median; keep them in step with AQI_BREAKPOINTS there.
// Good and Moderate use the EPA's colours. The other four are adjusted to be easier to tell apart.
const AQI_CATEGORIES = [
  { name: "Good", maxIndex: 50, maxPm25: 9.0, color: "#00E400", health: "Air pollution poses little or no risk." },
  {
    name: "Moderate",
    maxIndex: 100,
    maxPm25: 35.4,
    color: "#FFFF00",
    health: "Acceptable for most people. A few who are unusually sensitive may feel effects.",
  },
  {
    name: "Unhealthy for Sensitive Groups",
    maxIndex: 150,
    maxPm25: 55.4,
    color: "#F4731C",
    health: "Children, older adults and people with heart or lung disease may feel effects.",
  },
  {
    name: "Unhealthy",
    maxIndex: 200,
    maxPm25: 125.4,
    color: "#E11D48",
    health: "Anyone may feel effects, especially children, older adults and people with heart or lung disease.",
  },
  {
    name: "Very Unhealthy",
    maxIndex: 300,
    maxPm25: 225.4,
    color: "#7C3AED",
    health: "The risk of health effects is higher for everyone.",
  },
  {
    name: "Hazardous",
    maxIndex: Infinity,
    maxPm25: Infinity,
    color: "#4C0519",
    health: "Everyone is likely to be affected, including healthy people.",
  },
];
const NO_AQI = { name: "Not available", color: "#8b95a3", health: "" };
const INK = "#0f172a";
const ACCENT = "#0f766e";
const MUTED = "#64748b";
const MARKER_EDGE = "#64748b"; // same as the .chip border

const state = {
  sites: new Map(), // id -> GeoJSON feature
  placed: new Map(), // id -> [lon, lat] at which the marker is drawn
  history: null,
  states: null,
  country: null,
  selected: null,
  outline: null, // name of the state picked in search
  distance: null, // { km, accuracyKm } from the user, when their position chose the selection
  hours: 24,
  pollutant: "pm2_5",
  info: null, // key of the pollutant whose explanation is open
};
let map = null;
let mapReady = false; // layers added
let mapPositioned = false; // initial extent known, or the map could not start
let nationalView = true; // until the user moves the map
let locateRequest = 0; // identifies the latest location request, so late answers can be ignored
let basemapFiltered = false;
let basemapBordersHidden = false;
let popup = null;
let chart = null;

const $ = (id) => document.getElementById(id);

/* ---------- Helpers ---------- */

function element(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);

function format(value) {
  if (!isNumber(value)) return "Not available";
  const scale = value >= 100 ? 1 : 10;
  // Halves round up. The tiny addition covers averages such as 67.95 that are stored a hair below the half.
  return (Math.round(value * scale + 1e-6) / scale).toLocaleString("en-GB");
}

function formatWat(time, options) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Lagos", hour12: false, ...options }).format(
    new Date(time),
  );
}
const formatDateTime = (time) =>
  formatWat(time, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

const formatHour = (time) => formatWat(time, { hour: "2-digit", minute: "2-digit" });

const age = (iso) => (iso ? Date.now() - Date.parse(iso) : Infinity);

// Staleness is judged when the page is viewed, so an old file cannot look current.
const isFresh = (p) => age(p.reading_at) <= STALE_AFTER;

function categoryOf(p) {
  if (!isFresh(p)) return NO_AQI;
  return AQI_CATEGORIES.find((c) => c.name === p.aqi_category) ?? NO_AQI;
}

/** Category of one pollutant's own index. Only pollutants with an EPA index have one. */
function pollutantCategory(p, key) {
  const index = p.aqi_indices?.[key];
  return isFresh(p) && isNumber(index) ? AQI_CATEGORIES.find((c) => index <= c.maxIndex) : NO_AQI;
}

function median(values) {
  const sorted = values.filter(isNumber).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const labelOf = (key) => POLLUTANTS.find((p) => p.key === key).label;

/** The location with the highest 24-hour PM2.5 average. */
const highest = (list) =>
  list.reduce((top, p) => (isNumber(p.pm2_5_24h_mean) && !(top?.pm2_5_24h_mean >= p.pm2_5_24h_mean) ? p : top), null);

const stateLabel = (name) => (name === "Federal Capital Territory" ? name : `${name} State`);

const cities = () => [...state.sites.values()].map((f) => f.properties);

/* ---------- Top bar, summary, legend ---------- */

const dayOf = (time) => formatWat(time, { day: "numeric", month: "short" });

/** The hour the newest readings are for. */
const dataHour = () =>
  cities()
    .map((p) => p.reading_at)
    .filter(Boolean)
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;

function renderUpdated() {
  const hour = dataHour();
  $("updated").textContent = hour ? `Readings for ${formatDateTime(hour)} WAT` : "No data loaded";
}

/** One line under the title when the readings are old or a file could not be loaded. A reason is given only when known. */
function renderNotice(failed) {
  const labels = { history: "chart history", states: "state boundaries", country: "the national outline" };
  const others = failed.filter((name) => name !== "cams").map((name) => labels[name]);
  const hour = dataHour();
  const noReadings = failed.includes("cams");
  const notices = [];
  if (!hour) notices.push("Could not load the readings.");
  else if (age(hour) > LATE_AFTER) {
    notices.push(`These readings are ${Math.floor(age(hour) / HOUR)} hours old.`);
    if (noReadings) notices.push("Newer ones could not be loaded.");
  }
  if (others.length) notices.push(`Could not load ${others.join(", ")}.`);
  if (notices.length && failed.length) notices.push("The page will retry in 15 minutes.");
  const fromDisk = failed.length && location.protocol === "file:";
  $("notice").textContent = fromDisk
    ? "Browsers block data files opened from disk. Run “python -m http.server” in this folder and open http://localhost:8000."
    : notices.join(" ");
  $("notice").hidden = !notices.length;
}

/** Coloured square and name of a category. */
function categoryTag(category) {
  const swatch = element("span", { className: "swatch" });
  swatch.style.background = category.color;
  return element("small", { className: "tag" }, swatch, category.name);
}

/** National figures. PM2.5 is given as 24-hour averages because that is what the AQI categories are defined for. */
function renderSummary() {
  const list = cities().filter((p) => isFresh(p) && isNumber(p.pm2_5_24h_mean));
  const unit = (text = "") => element("small", { textContent: `${text} µg/m³` });
  const middle = median(list.map((p) => p.pm2_5_24h_mean));
  const truncated = Math.floor(middle * 10 + 1e-6) / 10; // as EPA does before looking up a category
  $("m-median").replaceChildren(
    ...(list.length
      ? [format(middle), unit(), " ", categoryTag(AQI_CATEGORIES.find((c) => truncated <= c.maxPm25))]
      : ["Not available"]),
  );

  const rated = cities().filter((p) => categoryOf(p) !== NO_AQI);
  const unhealthy = AQI_CATEGORIES.findIndex((c) => c.name === "Unhealthy");
  const count = rated.filter((p) => AQI_CATEGORIES.indexOf(categoryOf(p)) >= unhealthy).length;
  $("m-count").replaceChildren(
    ...(rated.length ? [String(count), element("small", { textContent: ` of ${rated.length}` })] : ["Not available"]),
  );

  const top = highest(list);
  $("m-highest").disabled = !top;
  $("m-highest").dataset.id = top?.id ?? "";
  $("m-highest").replaceChildren(
    ...(top
      ? [
          element("span", { className: "link", textContent: top.name }),
          unit(` ${format(top.pm2_5_24h_mean)}`),
          " ",
          categoryTag(pollutantCategory(top, "pm2_5")),
        ]
      : ["Not available"]),
  );
}

/** Colour key. The grey "Not available" entry appears only when a location has no index. */
function renderLegend() {
  const missing = cities().some((p) => categoryOf(p) === NO_AQI);
  $("legend").replaceChildren(
    element("li", { className: "heading", textContent: "Air Quality Index (US EPA)" }),
    ...[...AQI_CATEGORIES, ...(missing ? [NO_AQI] : [])].map((c) => {
      const chip = element("span", { className: "chip" });
      chip.style.background = c.color;
      return element("li", {}, chip, c.name);
    }),
  );
}

/* ---------- Search ---------- */

/** Cities and states matching the query, best match first. */
function matches(query) {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const rank = (name) => (name.toLowerCase().startsWith(q) ? 0 : name.toLowerCase().includes(q) ? 1 : -1);
  const found = cities().map((p) => ({
    name: p.name,
    detail: p.state,
    rank: rank(p.name),
    pick: () => pickCity(p.id),
  }));
  for (const { properties: s } of state.states?.features ?? []) {
    const label = stateLabel(s.state);
    found.push({ name: label, detail: s.zone, rank: rank(label), pick: () => pickState(s.state, label) });
  }
  return found.filter((m) => m.rank >= 0).sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
}

function renderResults() {
  const query = $("search").value;
  const list = $("results");
  $("clear").hidden = !query;
  list.hidden = !query.trim();
  if (list.hidden) return;
  const found = matches(query);
  list.replaceChildren(
    ...found.map((m) => {
      const button = element("button", { type: "button" }, m.name, element("small", { textContent: m.detail }));
      button.addEventListener("click", m.pick);
      return element("li", {}, button);
    }),
  );
  if (!found.length) list.append(element("li", { className: "empty", textContent: "No matching city or state" }));
}

function closeSearch(text) {
  $("search").value = text;
  $("clear").hidden = !text;
  $("results").hidden = true;
}

function pickCity(id) {
  endLocate();
  closeSearch(state.sites.get(id).properties.name);
  outlineState(null);
  select(id, { fly: true });
}

/** Outline a state, zoom to it and show its city with the highest PM2.5. */
function pickState(name, label) {
  endLocate();
  closeSearch(label);
  outlineState(name);
  zoomToOutline();
  const top = highest(cities().filter((p) => p.state === name));
  if (top) select(top.id);
}

function clearSearch() {
  closeSearch("");
  outlineState(null);
  zoomToOutline();
  $("search").focus();
}

/* ---------- Map ---------- */

/** Draw a square map icon, suggesting a grid cell; MapLibre has no square point layer. Layers are [colour, inset], outermost first. */
function squareIcon(size, layers) {
  const canvas = element("canvas", { width: size, height: size });
  const ctx = canvas.getContext("2d");
  layers.forEach(([fill, inset]) => {
    ctx.fillStyle = fill;
    ctx.fillRect(inset, inset, size - 2 * inset, size - 2 * inset);
  });
  return ctx.getImageData(0, 0, size, size);
}

async function basemapStyle() {
  try {
    const response = await fetch(BASEMAP_STYLE, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } catch (error) {
    // State outlines and cities are local data, so the map is still usable.
    console.warn("Basemap unavailable; showing state outlines only.", error);
    return {
      version: 8,
      sources: {},
      layers: [{ id: "bg", type: "background", paint: { "background-color": "#f4f5f3" } }],
    };
  }
}

/** [[west, south], [east, north]] of GeoJSON features, or null when there are none. */
function boundsOf(features) {
  const box = [
    [Infinity, Infinity],
    [-Infinity, -Infinity],
  ];
  const extend = (c) => {
    if (typeof c[0] !== "number") {
      for (const inner of c) extend(inner);
      return;
    }
    box[0] = [Math.min(box[0][0], c[0]), Math.min(box[0][1], c[1])];
    box[1] = [Math.max(box[1][0], c[0]), Math.max(box[1][1], c[1])];
  };
  for (const f of features) extend(f.geometry.coordinates);
  return Number.isFinite(box[0][0]) ? box : null;
}

const nigeriaBounds = () => boundsOf(state.country?.features ?? []) ?? FALLBACK_BOUNDS;

const coordinates = (c) => (typeof c[0] === "number" ? [c] : c.flatMap(coordinates));

/** The [left, top] nearest the middle of the map that keeps a shape out of the covered boxes, or null. All in px. */
function clearPosition(shape, covered, { spareX, spareY, space, foot }) {
  let best = null;
  let bestOffset = Infinity;
  for (let left = space; left <= spareX - space + 1; left += 8) {
    for (let top = space; top <= spareY - foot + 1; top += 8) {
      const offset = Math.hypot(left - spareX / 2, top - spareY / 2);
      if (offset >= bestOffset) continue;
      const hidden = shape.some(([x, y]) =>
        covered.some((r) => x + left > r[0] && x + left < r[2] && y + top > r[1] && y + top < r[3]),
      );
      if (!hidden) [best, bestOffset] = [[left, top], offset];
    }
  }
  return best;
}

/** Show features as large as possible without the map buttons, legend or attribution covering them. */
function fitClear(features, bounds, options) {
  const space = 20;
  const foot = nationalView ? space : 32; // more room below a state, for names of cities beyond it
  const gap = 8;
  const label = 26; // room for a city name below the outline
  const beside = 30; // and to the left of it
  const frame = map.getContainer().getBoundingClientRect();
  const covered = [...map.getContainer().querySelectorAll(".maplibregl-ctrl"), $("legend")].map((control) => {
    const r = control.getBoundingClientRect();
    return [
      r.left - frame.left - gap,
      r.top - frame.top - label,
      r.right - frame.left + beside,
      r.bottom - frame.top + gap,
    ];
  });
  const mercator = (c) => maplibregl.MercatorCoordinate.fromLngLat(c);
  const west = mercator(bounds[0]);
  const east = mercator(bounds[1]);
  const vertices = features.flatMap((f) => coordinates(f.geometry.coordinates));
  const every = Math.ceil(vertices.length / 600); // a point every few pixels is enough here
  const points = vertices.filter((_, i) => i % every === 0).map(mercator);

  const largest = map.cameraForBounds(bounds, { padding: space, ...options })?.zoom ?? map.getMinZoom();
  for (let zoom = largest; zoom >= map.getMinZoom(); zoom -= 0.04) {
    const scale = 512 * 2 ** zoom;
    const spareX = frame.width - (east.x - west.x) * scale;
    const spareY = frame.height - (west.y - east.y) * scale;
    const shape = points.map((p) => [(p.x - west.x) * scale, (p.y - east.y) * scale]);
    const best = clearPosition(shape, covered, { spareX, spareY, space, foot });
    if (best) {
      const [left, top] = best;
      return map.fitBounds(bounds, { ...options, padding: { left, top, right: spareX - left, bottom: spareY - top } });
    }
  }
  map.fitBounds(bounds, { padding: space, ...options });
}

/** The smallest vertical shift that best keeps other cities off the attribution and legend when the map centres on a city. */
function clearShift(center, zoom) {
  const frame = map.getContainer().getBoundingClientRect();
  const boxes = [map.getContainer().querySelector(".maplibregl-ctrl-attrib"), $("legend")]
    .filter(Boolean)
    .map((control) => control.getBoundingClientRect())
    .filter((r) => r.top < frame.bottom - 1); // on a narrow page the legend is below the map
  const scale = 512 * 2 ** zoom;
  const middle = maplibregl.MercatorCoordinate.fromLngLat(center);
  const others = cityPoints().map((p) => [
    frame.width / 2 + (p.x - middle.x) * scale,
    frame.height / 2 + (p.y - middle.y) * scale,
  ]);
  // Room for a marker (10 px) with its name beside it (90 px) or below it (36 px).
  const isCovered = (x, y) =>
    y < frame.height + 24 &&
    boxes.some(
      (r) =>
        x > r.left - frame.left - 90 &&
        x < r.right - frame.left + 10 &&
        y > r.top - frame.top - 36 &&
        y < r.bottom - frame.top + 24,
    );
  const conflicts = (shift) => others.filter(([x, y]) => isCovered(x, y + shift)).length;
  const shifts = [0, 1, 2, 3, 4, 5, 6, 7].flatMap((step) => [-12 * step, 12 * step]);
  return shifts.reduce((best, shift) => (conflicts(shift) < conflicts(best) ? shift : best));
}

const cityPoints = () =>
  [...state.sites.values()].map((f) => maplibregl.MercatorCoordinate.fromLngLat(f.geometry.coordinates));

/** Return to the whole country. The selected location is left as it is. */
function showNigeria(duration = 700) {
  nationalView = true;
  popup?.remove();
  fitClear(state.country?.features ?? [], nigeriaBounds(), { maxZoom: NATIONAL_MAX_ZOOM, duration });
}

function homeButton() {
  const button = element("button", {
    type: "button",
    title: "Show all Nigeria",
    ariaLabel: "Show all Nigeria",
    className: "home",
  });
  button.innerHTML =
    '<svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M3 9.5 10 3.5l7 6M5 8.5V16.5h3.5v-4.5h3v4.5H15V8.5"/></svg>';
  button.addEventListener("click", () => showNigeria());
  return button;
}

async function initMap() {
  const [style] = await Promise.all([basemapStyle(), firstLoad]); // the opening view needs the outline
  try {
    map = new maplibregl.Map({
      container: "map",
      style,
      bounds: nigeriaBounds(),
      minZoom: 3.2, // low enough to fit the country on a small phone
      maxZoom: 10, // closer views would imply more detail than the model has
      // Wide enough to place Nigeria clear of the buttons and legend on a phone.
      maxBounds: [
        [-14, -22],
        [30, 30],
      ],
      dragRotate: false,
      pitchWithRotate: false,
      attributionControl: { compact: false },
    });
  } catch (error) {
    console.error(error);
    $("map-fallback").hidden = false;
    return;
  }
  map.touchZoomRotate.disableRotation();
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
  map.getContainer().querySelector(".maplibregl-ctrl-group").append(homeButton()); // one stack with + and −
  showNigeria(0);
  map
    .getCanvas()
    .setAttribute(
      "aria-label",
      "Map of air quality estimates. The search field selects the same locations by keyboard.",
    );
  map.on("movestart", (event) => {
    if (event.originalEvent) nationalView = false;
  });
  // MapLibre resizes itself with its container. Until the user moves the map, Nigeria is then fitted again.
  map.on("resize", () => {
    if (nationalView) showNigeria(0);
  });
  map.once("load", addLayers);
}

function addLayers() {
  // Drawn at 2x. White margin, then a thin dark edge: yellow would be lost on a light map without it.
  // The selected marker is larger, with a wide white halo inside a dark outline.
  for (const { name, color } of [...AQI_CATEGORIES, NO_AQI]) {
    map.addImage(
      `square-${name}`,
      squareIcon(28, [
        ["#ffffff", 0],
        [MARKER_EDGE, 2],
        [color, 4],
      ]),
      { pixelRatio: 2 },
    );
    map.addImage(
      `selected-${name}`,
      squareIcon(42, [
        [INK, 0],
        ["#ffffff", 2],
        [MARKER_EDGE, 7],
        [color, 9],
      ]),
      { pixelRatio: 2 },
    );
  }
  const empty = { type: "FeatureCollection", features: [] };

  map.addSource("states", { type: "geojson", data: state.states ?? empty });
  map.addLayer({ id: "states", type: "line", source: "states", paint: { "line-color": "#7b8794", "line-width": 0.8 } });
  map.addSource("country", { type: "geojson", data: state.country ?? empty });
  map.addLayer({
    id: "country",
    type: "line",
    source: "country",
    paint: { "line-color": "#475569", "line-width": 1.8 },
  });
  map.addLayer({
    id: "state-selected",
    type: "line",
    source: "states",
    filter: ["==", ["get", "state"], ""],
    paint: { "line-color": ACCENT, "line-width": 2 },
  });

  map.addSource("cams", { type: "geojson", data: empty });
  map.addSource("selected", { type: "geojson", data: empty });

  map.addLayer({
    id: "cams",
    type: "symbol",
    source: "cams",
    layout: { "icon-image": ["concat", "square-", ["get", "category"]], "icon-allow-overlap": true },
  });
  if (map.getStyle().glyphs) {
    const side = {
      left: [1.1, 0],
      right: [-1.1, 0],
      bottom: [0, -1.1],
      top: [0, 1.1],
      "bottom-left": [0.8, -0.8],
      "bottom-right": [-0.8, -0.8],
      "top-left": [0.8, 0.8],
      "top-right": [-0.8, 0.8],
    };
    // Diagonal places for a name.
    const [toRight, toLeft] = [
      ["bottom-left", "top-left"],
      ["bottom-right", "top-right"],
    ];
    const anchors = (...names) => ["literal", names.flatMap((name) => [name, side[name]])];
    const lon = ["get", "lon"];
    // Fixed positions where names would otherwise crowd in the national view, by zoom:
    // [below 4.3 (phones), 4.3 to 4.6, 4.6 to 6]. null leaves the choice to the map.
    const beside = ["left", [1.1, 0], "bottom", [0.8, -1.1]];
    const fixed = {
      "cams-kano": [null, ["bottom", [0, -1.1]], ["bottom", [0, -1.1]]],
      "cams-dutse": [
        ["left", [1.1, 0]],
        ["top", [0, 1.1]],
        ["top", [0, 1.1]],
      ],
      // To the right, or above when Lokoja is in the way: never low, where it would read as Akure's.
      "cams-ado-ekiti": [null, beside, beside],
      "cams-lagos": [
        ["top-right", [0.8, 1.1]],
        ["top-right", [0.8, 1.1]],
        ["top-right", [0.8, 1.1]],
      ],
      "cams-benin-city": [null, ["bottom-left", [0.4, -1.35]], ["right", [-1.1, 0]]],
      "cams-warri": [
        ["right", [-1.2, 0]],
        ["right", [-1.9, 0]],
        ["right", [-1.9, 0]],
      ],
      "cams-yenagoa": [
        ["top-right", [-2.3, 1.2]],
        ["right", [-1.1, 0.4]],
        ["right", [-1.1, 0.4]],
      ],
      "cams-port-harcourt": [
        ["top", [0.3, 1.1]],
        ["top", [0.3, 1.1]],
        ["top", [0.3, 1.1]],
      ],
    };
    const isFixed = ["in", ["get", "id"], ["literal", Object.keys(fixed)]];
    // Names of the westernmost and easternmost cities point inwards on phones, so the map's edge does not cut them off.
    const inwards = [
      "case",
      ["<", lon, 4.5],
      anchors("left", "bottom", "top", ...toRight),
      [">", lon, 12],
      anchors("right", "bottom", "top", ...toLeft),
      anchors("left", "right", "bottom", "top", ...toRight, ...toLeft),
    ];
    const usual = [
      "case",
      [">", lon, 12],
      anchors("right", "bottom", "top", ...toLeft, ...toRight),
      anchors("left", "right", "bottom", "top", ...toRight, ...toLeft),
    ];
    const position = (band) => [
      "match",
      ["get", "id"],
      ...Object.entries(fixed).flatMap(([id, bands]) => [id, bands[band] ? ["literal", bands[band]] : usual]),
      usual,
    ];
    // These sit below the markers so names give way to them; the fixed names are placed before the rest.
    // Names that do not fit stay hidden until zoomed in.
    const addNames = (id, filter, anchor, zooms = {}) =>
      map.addLayer(
        {
          id,
          filter,
          ...zooms,
          type: "symbol",
          source: "cams",
          layout: {
            "text-field": ["get", "name"],
            "text-font": ["Noto Sans Regular"],
            "text-size": 12,
            "text-variable-anchor-offset": anchor,
            "text-justify": "auto",
          },
          paint: { "text-color": INK, "text-halo-color": "#ffffff", "text-halo-width": 1.5 },
        },
        "cams",
      );
    addNames("names-inwards", ["!", isFixed], inwards, { maxzoom: 4.3 });
    addNames("names", ["!", isFixed], usual, { minzoom: 4.3 });
    // One layer per zoom range, because the map evaluates this setting only at whole zoom levels.
    addNames("names-phone", isFixed, position(0), { maxzoom: 4.3 });
    addNames("names-small", isFixed, position(1), { minzoom: 4.3, maxzoom: 4.6 });
    addNames("names-large", isFixed, ["step", ["zoom"], position(2), 6, usual], { minzoom: 4.6 });
  }
  map.addLayer({
    id: "selected",
    type: "symbol",
    source: "selected",
    layout: {
      "icon-image": ["concat", "selected-", ["get", "category"]],
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
    },
  });

  // Markers can overlap, so take the one whose centre is nearest the pointer.
  const nearestId = (hits, point) => {
    const distance = (hit) => map.project(placeOf(hit.properties.id)).dist(point);
    return hits.reduce((a, b) => (distance(b) < distance(a) ? b : a)).properties.id;
  };
  const reach = matchMedia("(pointer: coarse)").matches ? 14 : 4; // px around a tap or click
  map.on("click", (event) => {
    const { x, y } = event.point;
    const box = [
      [x - reach, y - reach],
      [x + reach, y + reach],
    ];
    const hits = map.queryRenderedFeatures(box, { layers: ["cams"] });
    if (!hits.length) return;
    const id = nearestId(hits, event.point);
    // A click replaces whatever was searched for or located before.
    endLocate();
    closeSearch("");
    if (state.sites.get(id).properties.state !== state.outline) outlineState(null);
    select(id, { showLabel: true });
  });
  let hovered = null;
  map.on("mousemove", "cams", ({ features, point }) => {
    const id = nearestId(features, point);
    if (id === hovered) return;
    hovered = id;
    map.getCanvas().style.cursor = "pointer";
    showCityLabel(state.sites.get(hovered));
  });
  map.on("mouseleave", "cams", () => {
    hovered = null;
    map.getCanvas().style.cursor = "";
    popup?.remove();
  });

  mapReady = true;
  if (nationalView) showNigeria(0); // the attribution has its text now, so its size is known
  updateMapData();
  map.on("zoomend", drawMarkers);
}

/**
 * Where each marker is drawn. Cities closer than a marker's width at this zoom, such as Asaba and Onitsha, are moved
 * apart by a few pixels. The data keep the true coordinates, and markers return to them as the map zooms in.
 */
function placeMarkers() {
  const size = map.getZoom() < 4.3 ? 10 : 13; // px between centres; phones have less room
  const points = [...state.sites.values()].map((f) => {
    const { x, y } = map.project(f.geometry.coordinates);
    return { id: f.properties.id, at: f.geometry.coordinates, x, y, moved: false };
  });
  for (let pass = 0, clear = false; !clear && pass < 60; pass += 1) {
    clear = true;
    for (const [i, a] of points.entries()) {
      for (const b of points.slice(i + 1)) {
        const [dx, dy] = [b.x - a.x, b.y - a.y];
        const axis = Math.abs(dx) >= Math.abs(dy) ? "x" : "y"; // the shorter way apart
        const gap = size - Math.max(Math.abs(dx), Math.abs(dy));
        if (gap <= 0.1) continue;
        const push = ((axis === "x" ? dx : dy) < 0 ? -gap : gap) / 2;
        a[axis] -= push;
        b[axis] += push;
        a.moved = b.moved = true;
        clear = false;
      }
    }
  }
  state.placed = new Map(points.map((p) => [p.id, p.moved ? map.unproject([p.x, p.y]).toArray() : p.at]));
}

const placeOf = (id) => state.placed.get(id) ?? state.sites.get(id).geometry.coordinates;

function drawMarkers() {
  if (!mapReady) return;
  placeMarkers();
  map.getSource("cams").setData({
    type: "FeatureCollection",
    features: cities().map((p) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: placeOf(p.id) },
      properties: { id: p.id, name: p.name, category: categoryOf(p).name, lon: placeOf(p.id)[0] },
    })),
  });
  markSelected();
}

function updateMapData() {
  if (!mapReady) return;
  drawMarkers();
  if (state.states) map.getSource("states").setData(state.states);
  if (state.country) map.getSource("country").setData(state.country);
  outlineState(state.outline);
  hideBasemapBorders();
  tidyBasemapLabels();
}

/** Our lines replace the basemap's border of Nigeria and its state-level lines, which follow other sources. */
function hideBasemapBorders() {
  if (basemapBordersHidden || !state.country || !state.states) return;
  basemapBordersHidden = true;
  const elsewhere = ["all", ["!=", ["get", "adm0_l"], "NGA"], ["!=", ["get", "adm0_r"], "NGA"]];
  if (map.getLayer("boundary_2")) map.setFilter("boundary_2", ["all", map.getFilter("boundary_2"), elsewhere]);
  if (map.getLayer("boundary_3")) map.setLayoutProperty("boundary_3", "visibility", "none");
}

/** Keep our city labels and Nigerian state names; drop duplicates and labels that only add clutter. */
function tidyBasemapLabels() {
  if (basemapFiltered || !state.sites.size || !state.states) return;
  basemapFiltered = true;
  const names = cities().flatMap((p) => [p.name, p.name.replace("-", " ")]);
  const stateNames = state.states.features.flatMap(({ properties: s }) => [s.state, `${s.state} State`]);
  // Cameroon has an Adamawa too. A small box is enough; testing against the full boundaries delays the markers.
  const cameroon = {
    type: "Polygon",
    coordinates: [
      [
        [11.8, 5.5],
        [15.5, 5.5],
        [15.5, 8.3],
        [11.8, 8.3],
        [11.8, 5.5],
      ],
    ],
  };
  const label = ["coalesce", ["get", "name_en"], ["get", "name"], ""];
  for (const id of ["label_city", "label_city_capital", "label_town"]) {
    if (map.getLayer(id)) map.setFilter(id, ["all", map.getFilter(id), ["!", ["in", label, ["literal", names]]]]);
  }
  if (map.getLayer("label_state")) {
    map.setFilter("label_state", [
      "all",
      map.getFilter("label_state"),
      ["in", label, ["literal", stateNames]],
      ["!", ["within", cameroon]],
    ]);
  }
  // In the national view, foreign cities, sea names and distant countries are cut off at the map edge or legend.
  for (const id of ["label_city", "label_city_capital", "water_name_point_label", "water_name_line_label"])
    if (map.getLayer(id)) map.setLayerZoomRange(id, 7, 24);
  const shown = ["Nigeria", "Benin", "Niger", "Chad", "Cameroon"];
  for (const id of ["label_country_1", "label_country_2", "label_country_3"]) {
    if (!map.getLayer(id)) continue;
    map.setFilter(id, ["all", map.getFilter(id), ["in", label, ["literal", shown]]]);
    map.setLayerZoomRange(id, 4.4, 9); // phones show the country below 4.4, with no room for its neighbours
    map.setLayoutProperty(id, "text-font", ["Noto Sans Regular"]);
    map.setPaintProperty(id, "text-color", "#94a3b8"); // lighter than the city names
  }
  if (map.getLayer("airport")) map.setLayoutProperty("airport", "visibility", "none");
}

function outlineState(name) {
  state.outline = name;
  if (mapReady) map.setFilter("state-selected", ["==", ["get", "state"], name ?? ""]);
}

/** Fit the outlined state, or the whole country when there is none. */
function zoomToOutline() {
  if (!mapReady) return;
  const features = state.states?.features.filter((f) => f.properties.state === state.outline) ?? [];
  const bounds = boundsOf(features);
  if (!bounds) return showNigeria();
  nationalView = false;
  popup?.remove();
  fitClear(features, bounds, { duration: 500 });
}

function markSelected() {
  if (!mapReady) return;
  const feature = state.sites.get(state.selected);
  const features = feature
    ? [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: placeOf(state.selected) },
          properties: { ...feature.properties, category: categoryOf(feature.properties).name },
        },
      ]
    : [];
  map.getSource("selected").setData({ type: "FeatureCollection", features });
}

/** Small label with the name, AQI and category, shown on hover, on a tap or click and, in the stacked layout, for a new selection. */
function showCityLabel({ properties: p }) {
  popup?.remove();
  popup = new maplibregl.Popup({ offset: 14, maxWidth: "none", closeButton: false, focusAfterOpen: false })
    .setLngLat(placeOf(p.id))
    .setText(`${p.name}, ${aqiText(p)}`)
    .addTo(map);
}

/* ---------- Location panel ---------- */

/**
 * Hourly values up to the hour of the city's reading, for the chart. The history is a second file from the same run;
 * if its value for that hour is not the city's reading, the two do not belong together and the history is not used.
 */
function seriesFor(p, key) {
  const series = state.history?.sites?.[p.id]?.[key];
  if (!series) return null;
  const last = Math.round((Date.parse(p.reading_at) - Date.parse(state.history.start)) / HOUR);
  return series[last] === p[key] ? series.slice(0, last + 1) : null;
}

/** Mean of the 24 hourly values ending at an index of a series, or null with fewer than 18 of them. For the chart line. */
function dailyMean(series, last) {
  const values = series.slice(Math.max(0, last - 23), last + 1).filter(isNumber);
  return values.length >= MIN_HOURS_FOR_MEAN ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

/** The index stops at 500, the top of the EPA table, so 500 means "500 or more". */
const aqiValue = (p) => (p.aqi >= 500 ? "500+" : String(p.aqi));

function aqiText(p) {
  const category = categoryOf(p);
  return category === NO_AQI ? "AQI not available" : `AQI ${aqiValue(p)} — ${category.name}`;
}

function renderAqi(p) {
  const category = categoryOf(p);
  const chip = element("span", { className: "chip" });
  chip.style.background = category.color;
  const value = category === NO_AQI ? [] : [element("span", { className: "aqi-value", textContent: aqiValue(p) })];
  const name = element("span", { className: "aqi-name", textContent: category.name });
  $("c-aqi").replaceChildren(element("small", { textContent: "24-hour AQI" }), " ", chip, ...value, " ", name);
  $("c-health").textContent = category.health;
  $("c-health").hidden = !category.health;
}

function infoButton({ key, label }) {
  const button = element("button", {
    type: "button",
    className: "info",
    textContent: "i",
    ariaLabel: `About ${label}`,
    ariaExpanded: String(state.info === key),
  });
  button.dataset.key = key;
  return button;
}

/** The 24-hour average as [text, note]. The note gives the hours used when some are missing, because gaps can bias it. */
function meanParts(p, key) {
  const hours = p[`${key}_24h_hours`];
  return [
    format(p[`${key}_24h_mean`]),
    hours < 24 ? [element("small", { textContent: ` (${hours} of 24 hours)` })] : [],
  ];
}

/** PM2.5 or PM10. The square belongs to the 24-hour average, which sets the category; the name appears only if it differs from the AQI's. */
function primaryReading(p, { key, label, info }) {
  const [mean, note] = meanParts(p, key);
  const category = pollutantCategory(p, key);
  const swatch = element("span", {
    className: "swatch",
    role: "img",
    ariaLabel: `${category.name}, 24-hour avg`,
    title: `${category.name}, based on the 24-hour avg`,
  });
  swatch.style.background = category.color;
  const rated = category !== NO_AQI;
  const unit = isNumber(p[key]) ? [element("small", { textContent: " µg/m³" })] : [];
  return element(
    "div",
    {},
    element("h3", { title: info, textContent: label }),
    element("p", { className: isNumber(p[key]) ? "value" : "value na" }, format(p[key]), ...unit),
    element(
      "p",
      { className: "mean" },
      ...(rated ? [swatch] : []),
      "24-hour avg ",
      element("strong", { textContent: mean }),
      ...note,
      rated && category !== categoryOf(p) ? ` · ${category.name}` : "",
    ),
  );
}

/** Table row for another pollutant, followed by its explanation when that is open. */
function pollutantRows(p, pollutant) {
  const { key, label, info } = pollutant;
  const [mean, note] = meanParts(p, key);
  const row = element(
    "tr",
    {},
    element("th", { scope: "row" }, label, " ", infoButton(pollutant)),
    element("td", { textContent: format(p[key]) }),
    element("td", {}, mean, ...note),
  );
  return state.info === key
    ? [row, element("tr", { className: "about" }, element("td", { colSpan: 3, textContent: info }))]
    : [row];
}

function renderPollutants(p) {
  // The date is already at the top of the page, so it is repeated only when this city's reading is from another day.
  const date = dayOf(p.reading_at) === dayOf(dataHour()) ? "" : `${dayOf(p.reading_at)}, `;
  const distance = state.distance ? ` · ${distanceKm()} from you` : "";
  $("c-time").textContent =
    `${age(p.reading_at) <= LATE_AFTER ? "Current" : "Last"} readings: ${date}${formatHour(p.reading_at)} WAT${distance}`;
  const primary = POLLUTANTS.filter(({ key }) => PRIMARY.includes(key));
  const shown = isFresh(p) ? p : { id: p.id }; // old readings are given as "Not available"
  $("c-primary").replaceChildren(...primary.map((x) => primaryReading(shown, x)));
  $("c-more").replaceChildren(
    ...POLLUTANTS.filter((x) => !primary.includes(x)).flatMap((x) => pollutantRows(shown, x)),
  );
}

/** How far the user is from the selected location, with the device's error margin when it matters. */
function distanceKm() {
  const { km, accuracyKm } = state.distance;
  const margin = accuracyKm >= 1 ? ` (± ${Math.round(accuracyKm)} km)` : "";
  return `${km < 1 ? "under 1" : Math.round(km)} km${margin}`;
}

function distanceText() {
  if (!state.distance) return "";
  const { km, accuracyKm } = state.distance;
  return `${km + accuracyKm > REGIONAL_KM ? "Regional estimate" : "Nearest estimate"}, approx. distance ${distanceKm()}`;
}

function renderPanel() {
  const feature = state.sites.get(state.selected);
  if (!feature) return;
  const p = feature.properties;

  $("c-name").textContent = p.name;
  $("c-place").textContent = `${stateLabel(p.state)}, ${p.zone}`;
  $("c-name").title = distanceText();
  renderAqi(p);

  const main = categoryOf(p) !== NO_AQI && p.aqi_pollutant;
  // PM2.5 is the usual main pollutant and the first reading below, so only another one is named.
  $("c-main").textContent = main ? `Main pollutant: ${labelOf(main)}` : "";
  $("c-main").hidden = !main || main === "pm2_5";

  const notices = [];
  const missing = main
    ? Object.entries(p.aqi_indices ?? {})
        .filter(([, index]) => index === null)
        .map(([key]) => key)
    : [];
  if (missing.length) notices.push(`The AQI leaves out ${missing.map(labelOf).join(", ")}: too few hourly values.`);
  if (!isFresh(p)) notices.push("The last readings are more than 24 hours old, so they are not shown.");
  if (p.carried_forward) notices.push("The last update failed for this location. These are its previous values.");
  $("c-notice").textContent = notices.join(" ");
  $("c-notice").hidden = !notices.length;

  renderPollutants(p);
  renderChart();
}

/* ---------- Chart ---------- */

const crosshair = {
  id: "crosshair",
  beforeDatasetsDraw({ ctx, tooltip, chartArea }) {
    if (!tooltip?.getActiveElements().length) return;
    ctx.save();
    ctx.strokeStyle = "#9aa4b1";
    ctx.beginPath();
    ctx.moveTo(tooltip.caretX, chartArea.top);
    ctx.lineTo(tooltip.caretX, chartArea.bottom);
    ctx.stroke();
    ctx.restore();
  },
};

// Names the WHO line on the chart itself, where the plotted lines leave room. Drawn first, so it never hides data.
const guidelineLabel = {
  id: "guidelineLabel",
  beforeDatasetsDraw(chart) {
    const { ctx, data, chartArea, scales } = chart;
    const guideline = data.datasets.find((d) => d.isGuideline);
    if (!guideline) return;
    ctx.save();
    ctx.font = "12px system-ui, sans-serif";
    ctx.textBaseline = "middle";
    const width = ctx.measureText(guideline.label).width + 6;
    const height = 16;
    const y = scales.y.getPixelForValue(guideline.data[0]);
    const lines = data.datasets.flatMap((d, i) => (d.isGuideline ? [] : [chart.getDatasetMeta(i).data]));
    const isClear = ([left, top]) =>
      top + height <= chartArea.bottom &&
      !lines.some((points) =>
        points.some((a, i) => {
          const b = points[i + 1] ?? a;
          return (
            !a.skip &&
            !b.skip &&
            b.x > left - 4 &&
            a.x < left + width + 4 &&
            Math.max(a.y, b.y) > top - 2 &&
            Math.min(a.y, b.y) < top + height + 2
          );
        }),
      );
    const across = Array.from({ length: 11 }, (_, i) => chartArea.left + 1 + (i / 10) * (chartArea.width - width - 2));
    const places = [y - height - 2, y + 2].flatMap((top) => across.map((left) => [left, top]));
    const [left, top] = places.find(isClear) ?? places[0];
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(left, top, width, height);
    ctx.fillStyle = MUTED;
    ctx.fillText(guideline.label, left + 3, top + height / 2 + 1);
    ctx.restore();
  },
};

// Marks the latest reading and gives its value in the space right of the plot.
const latestReading = {
  id: "latestReading",
  afterDatasetsDraw(chart) {
    const { ctx, data } = chart;
    const values = data.datasets[0]?.data ?? [];
    const point = chart.getDatasetMeta(0).data[values.length - 1];
    if (!point || !data.datasets[0].isCurrent || !isNumber(values.at(-1))) return;
    ctx.save();
    ctx.fillStyle = ACCENT;
    ctx.beginPath();
    ctx.arc(point.x, point.y, 3.5, 0, 2 * Math.PI);
    ctx.fill();
    ctx.font = "600 12px system-ui, sans-serif";
    ctx.textBaseline = "middle";
    ctx.fillText(format(values.at(-1)), point.x + 7, point.y);
    ctx.restore();
  },
};

function initChart() {
  chart = new Chart($("chart"), {
    type: "line",
    data: { labels: [], datasets: [] },
    options: {
      maintainAspectRatio: false,
      layout: { padding: { right: 38 } }, // room for the latest value
      animation: false,
      interaction: { mode: "index", intersect: false },
      scales: {
        x: {
          grid: { color: "#eceff2" },
          ticks: {
            color: MUTED,
            maxRotation: 0,
            autoSkip: false,
            callback(value) {
              const time = this.getLabelForValue(value);
              const hour = Number(formatWat(time, { hour: "2-digit" })) % 24;
              if (state.hours === 24)
                return hour === 0
                  ? ["00:00", dayOf(time)]
                  : hour % (this.width > 700 ? 3 : 6) === 0
                    ? formatHour(time)
                    : null;
              return hour === 0 ? dayOf(time).split(" ") : null; // two short lines fit a narrow panel
            },
          },
        },
        y: {
          beginAtZero: true,
          grid: { color: "#eceff2" },
          border: { display: false },
          ticks: { color: MUTED, maxTicksLimit: 6 },
          title: { display: true, text: "µg/m³", color: MUTED },
        },
      },
      plugins: {
        legend: { display: false }, // the key is in the page, above the chart
        tooltip: {
          backgroundColor: INK,
          cornerRadius: 2,
          filter: (item) => !item.dataset.isGuideline,
          callbacks: {
            title: ([item]) => (item ? `${formatDateTime(item.chart.data.labels[item.dataIndex])} WAT` : ""),
            label: (item) => ` ${item.dataset.label}: ${format(item.raw)} µg/m³`,
            footer: ([item]) =>
              item && !isNumber(item.chart.data.datasets[0].data[item.dataIndex]) ? "No estimate for this hour" : "",
          },
        },
      },
    },
    plugins: [crosshair, guidelineLabel, latestReading],
  });
}

function renderChart() {
  const label = labelOf(state.pollutant);
  const p = state.sites.get(state.selected).properties;
  const series = seriesFor(p, state.pollutant) ?? [];
  const values = series.slice(-state.hours);
  const missing = values.filter((v) => !isNumber(v)).length;
  const available = Boolean(chart) && missing < values.length;

  let message = missing ? `Gaps in the hourly line are hours with no estimate (${missing} of ${values.length}).` : "";
  if (!available) message = `No ${label} history is available for this location.`;
  if (!chart) message = "The chart could not load. Reload the page to try again.";
  $("chart-message").textContent = message;
  $("chart-message").hidden = !message;
  $("chart-box").hidden = $("chart-key").hidden = !available;
  if (!available) return;

  const end = Date.parse(p.reading_at);
  const times = values.map((_, i) => end - (values.length - 1 - i) * HOUR);
  const means = series.map((_, i) => dailyMean(series, i)).slice(-state.hours);
  const line = (name, data, color, extra) => ({
    label: name,
    data,
    borderColor: color,
    backgroundColor: color,
    borderWidth: 2,
    pointHoverRadius: 4,
    // Show a dot only where a reading has no neighbours and would otherwise be invisible.
    pointRadius: ({ dataIndex: i, dataset }) =>
      isNumber(dataset.data[i]) && !isNumber(dataset.data[i - 1]) && !isNumber(dataset.data[i + 1]) ? 2.5 : 0,
    ...extra,
  });
  // The WHO guideline is for a 24-hour mean, so it is drawn with the 24-hour mean and labelled as such.
  const guideline = WHO_24H[state.pollutant];
  chart.data = {
    labels: times,
    datasets: [
      line("Hourly", values, ACCENT, { isCurrent: isFresh(p) }),
      line("24-hour avg", means, INK, { borderWidth: 1.5 }),
      line(
        `WHO 24-hour guideline (${guideline})`,
        times.map(() => guideline),
        MUTED,
        { borderDash: [4, 4], borderWidth: 1, pointRadius: 0, pointHoverRadius: 0, isGuideline: true },
      ),
    ],
  };
  chart.update();
}

/* ---------- Selection, loading, start ---------- */

/** Great-circle distance in km between two [lon, lat] points (Haversine). */
function haversineKm([lon1, lat1], [lon2, lat2]) {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((lat2 - lat1) * rad) / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

const isPosition = ([lon, lat]) => isNumber(lon) && isNumber(lat) && Math.abs(lon) <= 180 && Math.abs(lat) <= 90;

/** The feature closest to a [lon, lat] point, as { id, km }. Ties are settled by id. */
function nearest(point, features) {
  return features
    .map((f) => ({ id: f.properties.id, km: haversineKm(point, f.geometry.coordinates) }))
    .sort((a, b) => a.km - b.km || a.id.localeCompare(b.id))[0];
}

/** Location nearest the centre of the opening national view: a visible one if possible, otherwise any. */
function nearestToCentre() {
  const [[west, south], [east, north]] = nigeriaBounds();
  const centre = [(west + east) / 2, (south + north) / 2]; // not getCenter(), which shifts to make room for the buttons
  const all = [...state.sites.values()];
  const visible = map ? all.filter((f) => map.getBounds().contains(f.geometry.coordinates)) : [];
  return nearest(centre, visible.length ? visible : all)?.id ?? null;
}

/** Runs once both the map extent and the data are known. Never replaces an existing selection. */
function selectDefault() {
  if (!mapPositioned || !state.sites.size || state.sites.has(state.selected)) return;
  select(nearestToCentre());
}

/** Drop any pending location request and the distance shown for the last one. */
function endLocate(message = "") {
  locateRequest += 1;
  state.distance = null;
  $("locate").textContent = "Use my location";
  $("locate-message").textContent = message;
}

/**
 * Select the location nearest the user. The position stays in the browser.
 * An automatic request is silent: it leaves the map view alone and reports no errors.
 */
async function locate({ automatic = false } = {}) {
  const fail = (message) => (automatic ? endLocate() : endLocate(message));
  if (!navigator.geolocation) return fail("This browser does not provide your location.");
  endLocate();
  const request = locateRequest;
  if (!automatic) $("locate").textContent = "Locating…";

  let coords;
  try {
    const wait = new Promise((resolve, reject) =>
      navigator.geolocation.getCurrentPosition(resolve, reject, {
        enableHighAccuracy: false,
        timeout: 15000,
        maximumAge: 5 * 60 * 1000,
      }),
    );
    [{ coords }] = await Promise.all([wait, firstLoad]);
  } catch (error) {
    if (request !== locateRequest) return;
    return fail(
      error.code === 1
        ? "Location access is blocked. Allow it in your browser's site settings, or search for a city instead."
        : "Your location could not be found.",
    );
  }
  if (request !== locateRequest) return; // the user has chosen something else since

  const point = [coords.longitude, coords.latitude];
  if (!isPosition(point)) return fail("Your location could not be found.");
  const site = nearest(point, [...state.sites.values()]);
  if (!site) return fail("Location data has not loaded.");
  if (site.km > MAX_KM) return fail("You are outside the area covered.");

  endLocate();
  closeSearch("");
  outlineState(null);
  state.distance = { km: site.km, accuracyKm: isNumber(coords.accuracy) ? coords.accuracy / 1000 : 0 };
  select(site.id, { fly: !automatic });
}

/** Locate on arrival only if permission was given earlier, so the page never prompts by itself. */
async function locateIfAllowed() {
  try {
    const { state: permission } = await navigator.permissions.query({ name: "geolocation" });
    if (permission === "granted" && locateRequest === 0) locate({ automatic: true });
  } catch {
    // Permission state is not available here; the button still works.
  }
}

function select(id, { fly = false, showLabel = false } = {}) {
  const feature = state.sites.get(id);
  if (!feature) return;
  if (id !== state.selected) $("readings").scrollTop = 0; // not when the same city is refreshed
  state.selected = id;
  renderPanel();
  markSelected();
  if ((fly || showLabel) && STACKED.matches) {
    $("search").blur(); // closes a phone's keyboard
    $("panel").scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }
  if (!mapReady) return;
  if (fly) {
    nationalView = false;
    const center = feature.geometry.coordinates;
    const zoom = Math.max(map.getZoom(), 7);
    map.easeTo({ center, zoom, offset: [0, clearShift(center, zoom)], duration: 600 });
  }
  if (showLabel || (fly && STACKED.matches)) showCityLabel(feature);
}

async function fetchJson(url) {
  const response = await fetch(url, { cache: "no-cache" });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

async function loadData() {
  // Each file is independent: losing one must not hide the others.
  // Boundaries never change, so they are requested once.
  const names = Object.keys(URLS).filter((n) => !["states", "country"].includes(n) || !state[n]);
  const results = await Promise.allSettled(names.map((n) => fetchJson(URLS[n])));
  const data = {};
  const failed = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") data[names[i]] = r.value;
    else {
      console.error(r.reason);
      failed.push(names[i]);
    }
  });

  if (data.cams) state.sites = new Map(data.cams.features.map((f) => [f.properties.id, f]));
  state.history = data.history ?? state.history;
  state.states = data.states ?? state.states;
  state.country = data.country ?? state.country;

  renderNotice(failed);
  renderUpdated();
  renderSummary();
  renderLegend();
  updateMapData();
  if (state.sites.has(state.selected))
    select(state.selected); // refresh the panel with the new values
  else selectDefault();
}

function initControls() {
  $("search").addEventListener("input", renderResults);
  $("search").addEventListener("keydown", (event) => {
    if (event.key === "Escape") $("results").hidden = true;
    if (event.key !== "Enter") return;
    matches(event.target.value)[0]?.pick();
  });
  $("clear").addEventListener("click", clearSearch);
  $("locate").addEventListener("click", () => locate());
  $("m-highest").addEventListener("click", ({ currentTarget }) => {
    endLocate();
    closeSearch("");
    outlineState(null);
    select(currentTarget.dataset.id, { fly: true });
  });
  $("panel").addEventListener("click", (event) => {
    const key = event.target.closest(".info")?.dataset.key;
    if (!key) return;
    state.info = state.info === key ? null : key;
    renderPollutants(state.sites.get(state.selected).properties);
    $("panel").querySelector(`.info[data-key="${key}"]`).focus();
  });
  document.addEventListener("click", (event) => {
    if (!event.target.closest(".search")) $("results").hidden = true;
  });

  const toggle = (id, onPick) =>
    $(id).addEventListener("click", (event) => {
      const picked = event.target.closest("button");
      if (!picked) return;
      for (const b of $(id).querySelectorAll("button")) b.setAttribute("aria-pressed", String(b === picked));
      onPick(picked.dataset);
      renderChart();
    });
  toggle("pollutant", ({ key }) => (state.pollutant = key));
  toggle("range", ({ hours }) => (state.hours = Number(hours)));
  // While the readings scroll on their own, Tab reaches them so the arrow keys can scroll them.
  const setReadingsFocus = () =>
    FITTED.matches ? $("readings").setAttribute("tabindex", "0") : $("readings").removeAttribute("tabindex");
  FITTED.addEventListener("change", setReadingsFocus);
  setReadingsFocus();
  $("more").addEventListener("toggle", () => {
    if ($("more").open) $("more").scrollIntoView({ block: "nearest" });
  });
}

initControls();
renderLegend();
if (window.Chart) initChart();
const firstLoad = loadData();
if (!window.maplibregl) $("map-fallback").hidden = false;
// The map takes its extent when it is created, so its centre is final once initMap returns.
Promise.resolve(window.maplibregl && initMap()).then(() => {
  mapPositioned = true;
  selectDefault();
});
locateIfAllowed();
setInterval(() => document.hidden || loadData(), 15 * 60 * 1000);
