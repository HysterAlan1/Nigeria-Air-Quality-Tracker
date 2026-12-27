#!/usr/bin/env python3
"""Build the data files for the Nigeria Air Quality Tracker.

Two layers are fetched and kept strictly apart:

  CAMS nodes      Model estimates for Nigerian cities, from Open-Meteo (no key).
  Ground sensors  Physical monitors, from OpenAQ v3 and AirQo.

Outputs, all in data/:

  nigeria_cams_latest.geojson      model nodes, current values
  nigeria_stations_latest.geojson  ground sensors, latest readings and last_seen
  nigeria_history.json             seven days of hourly values, keyed by site id

Optional environment variables:

  OPENAQ_API_KEY   enables OpenAQ stations, readings and history
  AIRQO_API_TOKEN  adds readings to the AirQo sites; their locations and
                   last-seen times are public and need no token

A value that no source reported is written as null, never estimated.
Python 3.11, standard library only.
"""

import json
import logging
import math
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta, timezone
from itertools import pairwise
from pathlib import Path

DATA_DIR = Path(__file__).resolve().parent.parent / "data"
CAMS_PATH = DATA_DIR / "nigeria_cams_latest.geojson"
STATIONS_PATH = DATA_DIR / "nigeria_stations_latest.geojson"
HISTORY_PATH = DATA_DIR / "nigeria_history.json"
STATES_PATH = DATA_DIR / "nigeria_states.geojson"

OPEN_METEO_URL = "https://air-quality-api.open-meteo.com/v1/air-quality"
OPENAQ_URL = "https://api.openaq.org/v3"
AIRQO_URL = "https://api.airqo.net/api/v2/devices"

WAT = timezone(timedelta(hours=1), "WAT")  # Nigeria has no daylight saving
TIMEOUT_SECONDS = 30
MAX_ATTEMPTS = 3
HISTORY_HOURS = 7 * 24
STALE_AFTER = timedelta(hours=24)
MIN_HOURS_FOR_MEAN = 18  # 75% of a day, the usual rule for a valid daily mean
READING_WINDOW = timedelta(hours=6)  # a station's readings must be this close together
SAME_SITE_KM = 0.5
MAX_GRID_OFFSET_KM = 50  # the coarsest CAMS cell is about 45 km wide
OPENAQ_REQUEST_GAP = 1.05  # seconds; the free tier allows 60 requests a minute

POLLUTANTS = ("pm2_5", "pm10", "nitrogen_dioxide", "sulphur_dioxide", "carbon_monoxide", "ozone", "dust")

# Abuja, 35 state capitals, and Lagos in place of Ikeja, plus Aba, Onitsha, Warri and Zaria.
# Coordinates: GeoNames, through the Open-Meteo geocoding API.
CITIES = (
    ("Aba", "Abia", 5.1066, 7.3667),
    ("Abakaliki", "Ebonyi", 6.3249, 8.1137),
    ("Abeokuta", "Ogun", 7.1557, 3.3451),
    ("Abuja", "Federal Capital Territory", 9.0579, 7.4951),
    ("Ado-Ekiti", "Ekiti", 7.6233, 5.2209),
    ("Akure", "Ondo", 7.2526, 5.1931),
    ("Asaba", "Delta", 6.1982, 6.7319),
    ("Awka", "Anambra", 6.2127, 7.0720),
    ("Bauchi", "Bauchi", 10.3103, 9.8439),
    ("Benin City", "Edo", 6.3382, 5.6258),
    ("Birnin Kebbi", "Kebbi", 12.4539, 4.1975),
    ("Calabar", "Cross River", 4.9589, 8.3270),
    ("Damaturu", "Yobe", 11.7470, 11.9608),
    ("Dutse", "Jigawa", 11.7562, 9.3390),
    ("Enugu", "Enugu", 6.4413, 7.4988),
    ("Gombe", "Gombe", 10.2897, 11.1673),
    ("Gusau", "Zamfara", 12.1702, 6.6641),
    ("Ibadan", "Oyo", 7.3776, 3.9059),
    ("Ilorin", "Kwara", 8.4966, 4.5421),
    ("Jalingo", "Taraba", 8.8937, 11.3596),
    ("Jos", "Plateau", 9.9285, 8.8921),
    ("Kaduna", "Kaduna", 10.5264, 7.4388),
    ("Kano", "Kano", 12.0001, 8.5167),
    ("Katsina", "Katsina", 12.9908, 7.6018),
    ("Lafia", "Nasarawa", 8.4939, 8.5153),
    ("Lagos", "Lagos", 6.4541, 3.3947),
    ("Lokoja", "Kogi", 7.7969, 6.7405),
    ("Maiduguri", "Borno", 11.8469, 13.1571),
    ("Makurdi", "Benue", 7.7338, 8.5214),
    ("Minna", "Niger", 9.6152, 6.5478),
    ("Onitsha", "Anambra", 6.1498, 6.7857),
    ("Osogbo", "Osun", 7.7710, 4.5570),
    ("Owerri", "Imo", 5.4836, 7.0333),
    ("Port Harcourt", "Rivers", 4.7774, 7.0134),
    ("Sokoto", "Sokoto", 13.0627, 5.2432),
    ("Umuahia", "Abia", 5.5249, 7.4946),
    ("Uyo", "Akwa Ibom", 5.0513, 7.9335),
    ("Warri", "Delta", 5.5174, 5.7501),
    ("Yenagoa", "Bayelsa", 4.9268, 6.2676),
    ("Yola", "Adamawa", 9.2084, 12.4815),
    ("Zaria", "Kaduna", 11.1113, 7.7227),
)
CAMS_BATCH_SIZE = 14

# US EPA breakpoints: Table 6 of the AQI Technical Assistance Document, EPA-403/B-26-003, May 2026.
# Name: (truncation step, lowest concentration covered, ((highest concentration, highest AQI), ...)).
# Units: PM in µg/m³, CO in ppm, other gases in ppb.
AQI_BREAKPOINTS = {
    "pm2_5": (0.1, 0, ((9.0, 50), (35.4, 100), (55.4, 150), (125.4, 200), (225.4, 300), (325.4, 500))),
    "pm10": (1, 0, ((54, 50), (154, 100), (254, 150), (354, 200), (424, 300), (604, 500))),
    "ozone_8h": (1, 0, ((54, 50), (70, 100), (85, 150), (105, 200), (200, 300))),
    "ozone_1h": (1, 125, ((164, 150), (204, 200), (404, 300), (604, 500))),
    "carbon_monoxide": (0.1, 0, ((4.4, 50), (9.4, 100), (12.4, 150), (15.4, 200), (30.4, 300), (50.4, 500))),
    "sulphur_dioxide": (1, 0, ((35, 50), (75, 100), (185, 150), (304, 200), (604, 300), (1004, 500))),
    "nitrogen_dioxide": (1, 0, ((53, 50), (100, 100), (360, 150), (649, 200), (1249, 300), (2049, 500))),
}
# The pollutants that have a US EPA index. Dust is not one of them; it counts only as part of PM.
AQI_POLLUTANTS = ("pm2_5", "pm10", "ozone", "nitrogen_dioxide", "sulphur_dioxide", "carbon_monoxide")
AQI_CATEGORIES = (
    (50, "Good"),
    (100, "Moderate"),
    (150, "Unhealthy for Sensitive Groups"),
    (200, "Unhealthy"),
    (300, "Very Unhealthy"),
    (500, "Hazardous"),
)

OPENAQ_PARAMETERS = {
    "pm25": "pm2_5",
    "pm10": "pm10",
    "no2": "nitrogen_dioxide",
    "so2": "sulphur_dioxide",
    "co": "carbon_monoxide",
    "o3": "ozone",
}
# EPA gas breakpoints are in ppb and ppm, but the feed gives µg/m³. µg/m³ per ppb at 25 °C and 1 atm (molar mass / 24.45).
UGM3_PER_PPB = {"nitrogen_dioxide": 1.88, "sulphur_dioxide": 2.62, "carbon_monoxide": 1.146, "ozone": 1.96}

log = logging.getLogger("build_data")


class FeedError(Exception):
    """A feed could not be read. The message is safe to log and publish."""


# ---------------------------------------------------------------- helpers


def request_json(url, params=None, headers=None):
    """GET a JSON document, retrying transient failures.

    Errors never include the query string, because it can carry a token.
    """
    full_url = f"{url}?{urllib.parse.urlencode(params, safe=',')}" if params else url
    request = urllib.request.Request(
        full_url, headers={"User-Agent": "nigeria-air-tracker/1.0", "Accept": "application/json", **(headers or {})}
    )
    host = urllib.parse.urlsplit(url).netloc
    for attempt in range(1, MAX_ATTEMPTS + 1):
        delay = 2**attempt
        try:
            with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            problem = f"{host} returned HTTP {error.code}"
            if error.code == 429:
                wait = error.headers.get("Retry-After") or error.headers.get("x-ratelimit-reset") or ""
                delay = min(int(wait), 60) if wait.isdigit() else 60
            elif 400 <= error.code < 500:
                raise FeedError(problem) from None
        except (OSError, ValueError) as error:
            problem = f"{host} failed ({type(error).__name__})"
        if attempt < MAX_ATTEMPTS:
            time.sleep(delay)
    raise FeedError(problem)


def parse_time(text):
    """Parse an ISO timestamp into an aware datetime, or None."""
    if not text:
        return None
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def iso(moment):
    return moment.astimezone(WAT).replace(microsecond=0).isoformat() if moment else None


def clean(value):
    """Return a plausible concentration, or None. Four decimals keep all the feeds' precision and drop float noise.

    Negative numbers are sentinels or sensor faults, not concentrations.
    """
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(value) or value < 0:
        return None
    return round(value, 4)


def slug(text):
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")


def load_json(path):
    """Read an earlier output; a missing or broken file counts as empty."""
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def distance_km(a, b):
    """Great-circle distance between two (lon, lat) pairs."""
    lon1, lat1, lon2, lat2 = map(math.radians, (*a, *b))
    h = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    return 12742 * math.asin(math.sqrt(h))


# ---------------------------------------------------------------- AQI


def sub_index(table, concentration):
    """US EPA index for a concentration, or None below the range the table covers.

    Above the top breakpoint the last segment is extended, as EPA specifies.
    The 8-hour ozone table is the exception: it defines nothing above 300.
    """
    step, c_low, breakpoints = AQI_BREAKPOINTS[table]
    c = math.floor(concentration / step + 1e-6) * step
    if c < c_low:
        return None
    i_low = 0 if c_low == 0 else 101  # only 1-hour ozone starts above zero
    for c_high, i_high in breakpoints:
        if c <= c_high + 1e-6 or (c_high, i_high) == breakpoints[-1]:
            exact = (i_high - i_low) / (c_high - c_low) * (c - c_low) + i_low
            index = math.floor(exact + 0.5)  # EPA rounds halves up; round() would not
            return min(index, 300) if table == "ozone_8h" else index
        c_low, i_low = c_high + step, i_high + 1


def mean_of(values, needed):
    """Mean of the values present, or None with too few, because gaps can bias it."""
    present = [v for v in values if v is not None]
    return sum(present) / len(present) if len(present) >= needed else None


def pollutant_index(pollutant, day):
    """US EPA index for one pollutant from its last 24 hourly values in µg/m³.

    Averaging periods: 24 hours for PM, 8 hours for ozone and CO, 1 hour for NO2 and SO2.
    Every period needs 75% of its hours. Means are not rounded first, because EPA truncates.
    """
    mean = mean_of(day, MIN_HOURS_FOR_MEAN)
    if mean is None:
        return None
    if pollutant in ("pm2_5", "pm10"):
        return sub_index(pollutant, mean)

    ugm3_per_ppb = UGM3_PER_PPB[pollutant]
    peak_1h = max(v for v in day if v is not None) / ugm3_per_ppb
    if pollutant == "nitrogen_dioxide":
        return sub_index(pollutant, peak_1h)
    if pollutant == "sulphur_dioxide":
        # From 305 ppb the table applies to the 24-hour mean; a lone 1-hour peak that high counts as 200.
        mean_24h = mean / ugm3_per_ppb
        return sub_index(pollutant, mean_24h) if mean_24h >= 305 else min(sub_index(pollutant, peak_1h), 200)

    windows = [mean_of(day[i : i + 8], 6) for i in range(len(day) - 7)]
    windows = [w for w in windows if w is not None]
    if not windows:
        return None
    peak_8h = max(windows) / ugm3_per_ppb
    if pollutant == "carbon_monoxide":
        return sub_index(pollutant, peak_8h / 1000)
    return max(sub_index("ozone_8h", peak_8h), sub_index("ozone_1h", peak_1h) or 0)


def aqi_fields(series):
    """24-hour averages and the overall US EPA AQI: the highest pollutant index over the last 24 hours.

    The AQI includes PM2.5, PM10, ozone, NO2, SO2 and CO (AQI_POLLUTANTS). Each series must end at the reading's
    hour, so an average covers the 24 hourly values up to it. Averages are stored unrounded (to 6 decimals).
    aqi_indices are not capped, so the main pollutant stays correct above 500. aqi stops at 500.
    """
    days = {p: series.get(p, [])[-24:] for p in POLLUTANTS}
    means = {p: mean_of(days[p], MIN_HOURS_FOR_MEAN) for p in POLLUTANTS}
    indices = {p: pollutant_index(p, days[p]) for p in AQI_POLLUTANTS}
    main = max((p for p in AQI_POLLUTANTS if indices[p] is not None), key=indices.get, default=None)
    aqi = min(indices[main], 500) if main else None
    return {
        **{f"{p}_24h_mean": None if m is None else round(m, 6) for p, m in means.items()},
        **{f"{p}_24h_hours": sum(v is not None for v in days[p]) for p in POLLUTANTS},
        "aqi": aqi,
        "aqi_category": next(name for top, name in AQI_CATEGORIES if aqi <= top) if main else None,
        "aqi_pollutant": main,
        "aqi_indices": indices,
    }


# ---------------------------------------------------------------- geography


class StateLookup:
    """Find the state and geopolitical zone for a point or a state name."""

    def __init__(self, path):
        document = json.loads(path.read_text(encoding="utf-8"))
        self.zones = {}
        self.rings = []  # (state, ring); even-odd counting makes hole handling automatic
        for feature in document["features"]:
            state = feature["properties"]["state"]
            self.zones[state] = feature["properties"]["zone"]
            geometry = feature["geometry"]
            polygons = [geometry["coordinates"]] if geometry["type"] == "Polygon" else geometry["coordinates"]
            self.rings += [(state, ring) for polygon in polygons for ring in polygon]

    def by_name(self, name):
        key = re.sub(r"\s+state$", "", (name or "").strip(), flags=re.IGNORECASE).lower()
        return next((state for state in self.zones if state.lower() == key), None)

    def by_point(self, lon, lat, tolerance_km=25):
        """State containing the point, or the nearest one within the tolerance."""
        inside = {}
        for state, ring in self.rings:
            for (x1, y1), (x2, y2) in pairwise(ring):
                if (y1 > lat) != (y2 > lat) and lon < (x2 - x1) * (lat - y1) / (y2 - y1) + x1:
                    inside[state] = not inside.get(state, False)
        found = next((state for state, is_inside in inside.items() if is_inside), None)
        if found:
            return found
        # Coastal sites can fall just outside the outline.
        gap, state = min((distance_km((lon, lat), point), state) for state, ring in self.rings for point in ring)
        return state if gap <= tolerance_km else None


# ---------------------------------------------------------------- history


class History:
    """Hourly series on one shared time grid that ends at the current hour."""

    def __init__(self, now, previous):
        self.end = now.replace(minute=0, second=0, microsecond=0)
        self.start = self.end - timedelta(hours=HISTORY_HOURS - 1)
        self.sites = {}
        self._previous = previous.get("sites", {})
        old_start = parse_time(previous.get("start"))
        self._shift = round((self.start - old_start) / timedelta(hours=1)) if old_start else None

    def index(self, moment):
        position = round((moment - self.start) / timedelta(hours=1))
        return position if 0 <= position < HISTORY_HOURS else None

    def series(self, pairs):
        """Place (datetime, value) pairs on the grid; hours without data stay null."""
        values = [None] * HISTORY_HOURS
        for moment, value in pairs:
            position = self.index(moment) if moment else None
            if position is not None:
                values[position] = clean(value)
        return values

    def until(self, series, moment):
        """The series cut off after the hour of a reading."""
        position = self.index(moment) if moment else None
        return {} if position is None else {name: values[: position + 1] for name, values in series.items()}

    def earlier(self, site_id):
        """The site's series from the previous run, moved onto the current grid."""
        if self._shift is None or self._shift < 0:
            return {}
        return {
            name: (values[self._shift :] + [None] * self._shift)[:HISTORY_HOURS]
            for name, values in self._previous.get(site_id, {}).items()
        }

    def store(self, site_id, series):
        kept = {name: values for name, values in series.items() if any(v is not None for v in values)}
        if kept:
            self.sites[site_id] = kept


# ---------------------------------------------------------------- features


def is_fresh(moment, now):
    return moment is not None and now - moment <= STALE_AFTER


def aqi_at(reading_at, now, history, series):
    """Averages and AQI for the 24 hours ending at a reading, or nulls if the reading is stale."""
    return aqi_fields(history.until(series, reading_at) if is_fresh(reading_at, now) else {})


def make_feature(site_id, layer, lon, lat, *, last_seen, reading_at, now, history, values, series, **extra):
    return {
        "type": "Feature",
        "id": site_id,
        "geometry": {"type": "Point", "coordinates": [round(lon, 5), round(lat, 5)]},
        "properties": {
            "id": site_id,
            "layer": layer,
            **extra,
            "last_seen": iso(last_seen),
            "reading_at": iso(reading_at),
            "stale": not is_fresh(last_seen, now),
            "carried_forward": False,
            **{name: values.get(name) for name in POLLUTANTS},
            **aqi_at(reading_at, now, history, series),
        },
    }


def carry_forward(features, history, now):
    """Reuse features from the previous run after a failed fetch.

    last_seen is left alone, so they become stale on their own.
    """
    for feature in features:
        p = feature["properties"]
        series = history.earlier(p["id"])
        history.store(p["id"], series)
        p["stale"] = not is_fresh(parse_time(p["last_seen"]), now)
        p["carried_forward"] = True
        p.update(aqi_at(parse_time(p["reading_at"]), now, history, series))
    return features


# ---------------------------------------------------------------- CAMS nodes


def check_locations(states):
    """Fail loudly if the city table has a duplicate or a city outside its state."""
    if len({slug(city[0]) for city in CITIES}) != len(CITIES):
        raise SystemExit("CITIES contains a duplicate name")
    for name, state, lat, lon in CITIES:
        found = states.by_point(lon, lat, tolerance_km=0)
        if found != state:
            raise SystemExit(f"{name} is listed in {state} but its coordinates fall in {found}")


def check_payload(payload, lat, lon, history):
    """Raise ValueError unless units, position and hours are what was asked for."""
    units = payload["hourly_units"]
    wrong = [p for p in POLLUTANTS if units.get(p, "").replace("μ", "µ") != "µg/m³"]
    if wrong:
        raise ValueError(f"unexpected units for {', '.join(wrong)}")
    if distance_km((lon, lat), (payload["longitude"], payload["latitude"])) > MAX_GRID_OFFSET_KM:
        raise ValueError("grid point too far from the city")
    if parse_time(payload["hourly"]["time"][-1]) != history.end:
        raise ValueError("unexpected last hour")


def fetch_cams_batch(cities, history):
    """Return one API payload per city, or None if the batch failed. Hours after the current one are not requested."""
    hour = "%Y-%m-%dT%H:%M"
    try:
        payload = request_json(
            OPEN_METEO_URL,
            {
                "latitude": ",".join(str(city[2]) for city in cities),
                "longitude": ",".join(str(city[3]) for city in cities),
                "hourly": ",".join(POLLUTANTS),
                "timezone": "GMT",
                "start_hour": history.start.astimezone(UTC).strftime(hour),
                "end_hour": history.end.astimezone(UTC).strftime(hour),
            },
        )
    except FeedError as error:
        log.warning("CAMS batch %s to %s: %s", cities[0][0], cities[-1][0], error)
        return None
    payload = payload if isinstance(payload, list) else [payload]
    if len(payload) != len(cities):
        log.warning("CAMS batch %s to %s: unexpected response size", cities[0][0], cities[-1][0])
        return None
    return payload


def build_cams(now, history, states, previous):
    batches = [CITIES[i : i + CAMS_BATCH_SIZE] for i in range(0, len(CITIES), CAMS_BATCH_SIZE)]
    with ThreadPoolExecutor(max_workers=len(batches)) as pool:
        responses = list(pool.map(lambda batch: fetch_cams_batch(batch, history), batches))

    earlier = {f["id"]: f for f in previous.get("features", [])}
    features, fetched = [], 0
    for batch, payloads in zip(batches, responses, strict=True):
        for city, payload in zip(batch, payloads or [None] * len(batch), strict=True):
            name, state, lat, lon = city
            site_id = f"cams-{slug(name)}"
            try:
                hourly = payload["hourly"]
                times = [parse_time(t) for t in hourly["time"]]
                check_payload(payload, lat, lon, history)
                reading_at = history.end
                series = {p: history.series(zip(times, hourly[p], strict=True)) for p in POLLUTANTS}
                values = {p: series[p][-1] for p in POLLUTANTS}  # the same numbers as the averages and the chart
                if all(v is None for v in values.values()):
                    raise ValueError("empty response")
            except (KeyError, TypeError, ValueError) as error:
                if payload is not None:
                    log.warning(
                        "CAMS %s: unusable response (%s)", name, error if type(error) is ValueError else type(error).__name__
                    )
                if site_id in earlier:
                    features += carry_forward([earlier[site_id]], history, now)
                continue
            history.store(site_id, series)
            features.append(
                make_feature(
                    site_id,
                    "cams",
                    lon,
                    lat,
                    last_seen=reading_at,
                    reading_at=reading_at,
                    now=now,
                    history=history,
                    values=values,
                    series=series,
                    name=name,
                    city=name,
                    state=state,
                    zone=states.zones[state],
                    source="Open-Meteo",
                    provider="Copernicus CAMS global model",
                    site_type="Model grid cell",
                    license="CC BY 4.0",
                )
            )
            fetched += 1
    log.info("CAMS: %d of %d nodes fetched", fetched, len(CITIES))
    return features, fetched


# ---------------------------------------------------------------- OpenAQ


def to_ugm3(pollutant, value, units):
    """Convert a reported concentration to µg/m³, or None if the unit is unknown."""
    if not isinstance(value, (int, float)):
        return None
    units = (units or "").replace("μ", "µ").lower()
    if units in ("µg/m³", "ug/m3", "µg/m3"):
        return clean(value)
    if units == "mg/m³":
        return clean(value * 1000)
    factor = UGM3_PER_PPB.get(pollutant)
    if factor and units == "ppb":
        return clean(value * factor)
    if factor and units == "ppm":
        return clean(value * factor * 1000)
    return None


class OpenAQ:
    def __init__(self, key):
        self._headers = {"X-API-Key": key}
        self._last_request = 0.0

    def get(self, path, **params):
        time.sleep(max(0.0, self._last_request + OPENAQ_REQUEST_GAP - time.monotonic()))
        self._last_request = time.monotonic()
        return request_json(f"{OPENAQ_URL}/{path}", params, self._headers).get("results") or []

    def locations(self):
        found, page = [], 1
        while True:
            batch = self.get("locations", iso="NG", limit=1000, page=page)
            found += batch
            if len(batch) < 1000:
                return found
            page += 1


def read_openaq_station(api, location, now, history, states):
    """Turn one OpenAQ location into a feature, fetching readings if it is active."""
    coordinates = location.get("coordinates") or {}
    lat, lon = coordinates.get("latitude"), coordinates.get("longitude")
    if lat is None or lon is None:
        return None
    site_id = f"openaq-{location['id']}"
    last_seen = parse_time((location.get("datetimeLast") or {}).get("utc"))

    sensors = {}
    for sensor in location.get("sensors") or []:
        pollutant = OPENAQ_PARAMETERS.get(sensor["parameter"]["name"])
        if pollutant:
            sensors[sensor["id"]] = (pollutant, sensor["parameter"].get("units"))

    readings = {}  # pollutant -> (time, value, sensor id)
    if is_fresh(last_seen, now):
        for row in api.get(f"locations/{location['id']}/latest", limit=100):
            pollutant, units = sensors.get(row.get("sensorsId"), (None, None))
            moment = parse_time((row.get("datetime") or {}).get("utc"))
            value = to_ugm3(pollutant, row.get("value"), units) if pollutant else None
            if moment and value is not None and (pollutant not in readings or moment > readings[pollutant][0]):
                readings[pollutant] = (moment, value, row["sensorsId"])

    reading_at = max((r[0] for r in readings.values()), default=None)
    # A station can have one live sensor and one that died months ago.
    readings = {p: r for p, r in readings.items() if reading_at - r[0] <= READING_WINDOW}

    series = {}
    if is_fresh(reading_at, now):
        for pollutant in ("pm2_5", "pm10"):
            if pollutant not in readings:
                continue
            sensor_id = readings[pollutant][2]
            try:
                rows = api.get(
                    f"sensors/{sensor_id}/hours",
                    datetime_from=history.start.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
                    limit=HISTORY_HOURS + 24,
                )
            except FeedError as error:
                log.warning("OpenAQ %s: no %s history (%s)", site_id, pollutant, error)
                series[pollutant] = history.earlier(site_id).get(pollutant, [])
                continue
            units = sensors[sensor_id][1]
            series[pollutant] = history.series(
                (
                    parse_time((((row.get("period") or {}).get("datetimeTo")) or {}).get("utc")),
                    to_ugm3(pollutant, row.get("value"), units),
                )
                for row in rows
            )
    history.store(site_id, series)

    licenses = location.get("licenses") or []
    state = states.by_point(lon, lat)
    return make_feature(
        site_id,
        "ground",
        lon,
        lat,
        last_seen=last_seen,
        reading_at=reading_at,
        now=now,
        history=history,
        values={p: r[1] for p, r in readings.items()},
        series=series,
        name=location.get("name") or f"OpenAQ location {location['id']}",
        city=location.get("locality"),
        state=state,
        zone=states.zones.get(state),
        source="OpenAQ",
        provider=(location.get("provider") or {}).get("name"),
        site_type="Reference monitor" if location.get("isMonitor") else "Low-cost sensor",
        license=", ".join(sorted({entry["name"] for entry in licenses if entry.get("name")})) or None,
        attribution=", ".join(sorted({(e.get("attribution") or {}).get("name") for e in licenses} - {None, ""})) or None,
        location_is_approximate=False,
    )


def build_openaq(now, history, states, key):
    api = OpenAQ(key)
    features, failures = [], 0
    for location in api.locations():
        try:
            feature = read_openaq_station(api, location, now, history, states)
        except (FeedError, KeyError, TypeError, ValueError) as error:
            failures += 1
            reason = error if isinstance(error, FeedError) else type(error).__name__
            log.warning("OpenAQ location %s skipped: %s", location.get("id"), reason)
            continue
        if feature:
            features.append(feature)
    log.info("OpenAQ: %d stations, %d failed", len(features), failures)
    return features, failures


# ---------------------------------------------------------------- AirQo


def airqo_nigeria_grid():
    """Find AirQo's Nigeria grid. This endpoint is public and needs no token."""
    skip, limit = 0, 80
    while True:
        payload = request_json(f"{AIRQO_URL}/grids/summary", {"limit": limit, "skip": skip})
        grids = payload.get("grids") or []
        for grid in grids:
            if grid.get("admin_level") == "country" and grid.get("name") == "nigeria":
                return grid
        skip += limit
        if not grids or skip >= (payload.get("meta") or {}).get("total", 0):
            raise FeedError("AirQo lists no Nigeria grid")


def airqo_readings(grid_id, token):
    """Latest calibrated hourly reading per site: {site_id: (time, values)}."""
    latest, skip, limit = {}, 0, 80
    while True:
        payload = request_json(f"{AIRQO_URL}/measurements/grids/{grid_id}", {"token": token, "limit": limit, "skip": skip})
        for row in payload.get("measurements") or []:
            moment, site = parse_time(row.get("time")), row.get("site_id")
            values = {
                pollutant: clean((row.get(field) or {}).get("value"))
                for field, pollutant in (("pm2_5", "pm2_5"), ("pm10", "pm10"), ("no2", "nitrogen_dioxide"))
            }
            has_reading = moment and site and any(v is not None for v in values.values())
            if has_reading and (site not in latest or moment > latest[site][0]):
                latest[site] = (moment, values)
        skip += limit
        if skip >= (payload.get("meta") or {}).get("total", 0):
            return latest


def build_airqo(now, history, states, token):
    """Return (features, problem). A problem means locations arrived but readings did not."""
    grid = airqo_nigeria_grid()
    readings, problem = {}, None
    if token:
        try:
            readings = airqo_readings(grid["_id"], token)
        except FeedError as error:
            problem = str(error)
            log.warning("AirQo readings: %s", problem)

    features = []
    for site in grid.get("sites") or []:
        lat, lon = site.get("approximate_latitude"), site.get("approximate_longitude")
        if lat is None or lon is None:
            continue
        site_id = f"airqo-{site['_id']}"
        reading_at, values = readings.get(site["_id"], (None, {}))
        # The API returns only the latest reading, so history builds up run by run.
        series = history.earlier(site_id)
        position = history.index(reading_at) if reading_at else None
        if position is not None:
            for pollutant, value in values.items():
                series.setdefault(pollutant, [None] * HISTORY_HOURS)[position] = value
        history.store(site_id, series)

        seen = [t for t in (parse_time(site.get("lastRawData")), reading_at) if t]
        state = states.by_name(site.get("region")) or states.by_point(lon, lat)
        features.append(
            make_feature(
                site_id,
                "ground",
                lon,
                lat,
                last_seen=max(seen, default=None),
                reading_at=reading_at,
                now=now,
                history=history,
                values=values,
                series=series,
                name=site.get("name") or site.get("search_name") or site_id,
                city=site.get("city"),
                state=state,
                zone=states.zones.get(state),
                source="AirQo",
                provider="AirQo site registry",
                site_type="Ground monitor",
                license=None,
                attribution="AirQo",
                location_is_approximate=True,
            )
        )
    log.info("AirQo: %d sites, %d with readings", len(features), len(readings))
    return features, problem


# ---------------------------------------------------------------- ground layer


def drop_duplicates(features, history):
    """OpenAQ relays some AirQo sites. Keep one entry per physical location.

    Only pairs from different sources are compared; the one with a reading, then
    the more recently seen, is kept.
    """
    never = datetime.min.replace(tzinfo=UTC)

    def rank(feature):
        p = feature["properties"]
        has_reading = any(p[name] is not None for name in POLLUTANTS)
        return (has_reading, parse_time(p["last_seen"]) or never, p["source"] == "OpenAQ")

    kept = []
    for feature in sorted(features, key=rank, reverse=True):
        p, point = feature["properties"], feature["geometry"]["coordinates"]
        twin = next(
            (
                k
                for k in kept
                if k["properties"]["source"] != p["source"] and distance_km(point, k["geometry"]["coordinates"]) <= SAME_SITE_KM
            ),
            None,
        )
        if twin:
            history.sites.pop(p["id"], None)
        else:
            kept.append(feature)
    if len(kept) < len(features):
        log.info("Ground sensors: %d duplicates removed", len(features) - len(kept))
    return sorted(kept, key=lambda f: f["id"])


def build_ground(now, history, states, previous):
    """Fetch every configured ground feed. One failing feed never affects another."""

    def carried(source):
        earlier = [f for f in previous.get("features", []) if f["properties"]["source"] == source]
        return carry_forward(earlier, history, now)

    features, sources = [], []

    key = os.environ.get("OPENAQ_API_KEY", "").strip()
    if not key:
        status, detail = "not_configured", "No OPENAQ_API_KEY is set, so OpenAQ stations are not included."
    else:
        try:
            found, failures = build_openaq(now, history, states, key)
            features += found
            status, detail = "ok", f"{len(found)} stations."
            if failures:
                status, detail = "partial", f"{len(found)} stations; {failures} could not be read."
        except FeedError as error:
            log.warning("OpenAQ: %s", error)
            features += carried("OpenAQ")
            status, detail = "failed", f"{error}. Showing the previous records."
    sources.append({"name": "OpenAQ", "status": status, "detail": detail})

    token = os.environ.get("AIRQO_API_TOKEN", "").strip()
    try:
        found, problem = build_airqo(now, history, states, token)
        features += found
        if problem:
            status, detail = "partial", f"{len(found)} site locations; readings failed: {problem}."
        elif token:
            status, detail = "ok", f"{len(found)} sites."
        else:
            status = "locations_only"
            detail = f"{len(found)} site locations and last-seen times. Readings need an AIRQO_API_TOKEN."
    except (FeedError, KeyError, TypeError) as error:
        reason = str(error) if isinstance(error, FeedError) else "Unexpected AirQo response"
        log.warning("AirQo: %s", reason)
        features += carried("AirQo")
        status, detail = "failed", f"{reason}. Showing the previous records."
    sources.append({"name": "AirQo", "status": status, "detail": detail})

    return drop_duplicates(features, history), sources


# ---------------------------------------------------------------- output


def write_if_changed(path, document):
    """Write atomically, and only when something other than updated_at changed."""

    def comparable(doc):
        copy = {k: v for k, v in doc.items() if k != "updated_at"}
        if "metadata" in copy:
            copy["metadata"] = {k: v for k, v in copy["metadata"].items() if k != "updated_at"}
        return copy

    if comparable(document) == comparable(load_json(path)):
        log.info("%s unchanged", path.name)
        return
    if document.get("type") == "FeatureCollection":
        # One feature per line keeps diffs readable.
        head = json.dumps({k: v for k, v in document.items() if k != "features"}, ensure_ascii=False, allow_nan=False)
        rows = ",\n".join(json.dumps(f, ensure_ascii=False, allow_nan=False) for f in document["features"])
        text = f'{head[:-1]}, "features": [\n{rows}\n]}}\n'
    else:
        text = json.dumps(document, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n"
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(text, encoding="utf-8", newline="\n")
    temporary.replace(path)
    log.info("%s written", path.name)


def collection(name, metadata, features):
    # RFC 7946 allows extra members but dropped "crs", so the CRS is plain metadata.
    return {
        "type": "FeatureCollection",
        "name": name,
        "metadata": {**metadata, "crs": "EPSG:4326", "units": "µg/m³"},
        "features": features,
    }


def main():
    logging.basicConfig(level=logging.INFO, format="%(levelname)-7s %(message)s")
    now = datetime.now(UTC).replace(microsecond=0)
    states = StateLookup(STATES_PATH)
    check_locations(states)
    old_cams, old_stations = load_json(CAMS_PATH), load_json(STATIONS_PATH)
    history = History(now, load_json(HISTORY_PATH))

    cams, fetched = build_cams(now, history, states, old_cams)
    stations, sources = build_ground(now, history, states, old_stations)

    if fetched == 0 and all(s["status"] in ("failed", "not_configured") for s in sources):
        log.error("Every feed failed; existing data files left unchanged.")
        return 1

    # A failed CAMS fetch must not make old model values look freshly updated.
    cams_updated = iso(now) if fetched else (old_cams.get("metadata") or {}).get("updated_at")
    cams_status = "ok" if fetched == len(CITIES) else "partial" if fetched else "failed"
    cams_source = {"name": "Open-Meteo / CAMS", "status": cams_status, "detail": f"{fetched} of {len(CITIES)} nodes fetched."}

    write_if_changed(CAMS_PATH, collection("nigeria_cams_latest", {"updated_at": cams_updated, "sources": [cams_source]}, cams))
    write_if_changed(STATIONS_PATH, collection("nigeria_stations_latest", {"updated_at": iso(now), "sources": sources}, stations))
    write_if_changed(
        HISTORY_PATH,
        {
            "updated_at": iso(now),
            "start": iso(history.start),
            "interval_hours": 1,
            "hours": HISTORY_HOURS,
            "units": "µg/m³",
            "sites": history.sites,
        },
    )
    stale = sum(f["properties"]["stale"] for f in stations)
    log.info("Done: %d CAMS nodes, %d ground sensors (%d stale)", len(cams), len(stations), stale)
    return 0


if __name__ == "__main__":
    sys.exit(main())
