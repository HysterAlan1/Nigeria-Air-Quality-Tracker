# Nigeria Air Quality Tracker

A web map of estimated air quality in 41 Nigerian cities, covering all 36 states and the Federal Capital Territory. The values come from a global atmospheric model, the Copernicus Atmosphere Monitoring Service (CAMS), and not from sensors on the ground.

**Live site:** not deployed yet. See [Deployment and scheduled updates](#deployment-and-scheduled-updates).

![The tracker with Lafia selected: a map of 41 cities coloured by air quality category, beside the city's readings and a 24-hour chart](docs/screenshot.png)

## What you can do with it

- See the US EPA Air Quality Index (AQI) of all 41 cities on one map.
- Select a city on the map, search for a city or state, or use your location to find the nearest listed city. Your position stays in your browser.
- Read a city's latest PM2.5 and PM10, their 24-hour averages, and four gases and mineral dust.
- Chart hourly PM2.5 or PM10 over the past 24 hours or 7 days, against the World Health Organization (WHO) 24-hour guideline.
- See the national median PM2.5, how many cities are at Unhealthy or worse, and the city with the highest PM2.5.
- Download the readings as [GeoJSON](#geojson-output).

## Data

**Source.** Readings come from the [Open-Meteo Air Quality API](https://open-meteo.com/en/docs/air-quality-api), which serves CAMS model data. No key is needed.

| Variable | Field name | Unit | In the AQI |
|---|---|---|---|
| PM2.5, fine particles | `pm2_5` | µg/m³ | Yes |
| PM10, particles up to 10 µm | `pm10` | µg/m³ | Yes |
| Nitrogen dioxide (NO₂) | `nitrogen_dioxide` | µg/m³ | Yes |
| Sulfur dioxide (SO₂) | `sulphur_dioxide` | µg/m³ | Yes |
| Carbon monoxide (CO) | `carbon_monoxide` | µg/m³ | Yes |
| Ground-level ozone (O₃) | `ozone` | µg/m³ | Yes |
| Mineral dust | `dust` | µg/m³ | No |

**Coverage.** Each city is one point. Every state has at least one, and Abia, Anambra, Delta and Kaduna have two.

- **North Central:** Abuja (FCT), Ilorin (Kwara), Jos (Plateau), Lafia (Nasarawa), Lokoja (Kogi), Makurdi (Benue), Minna (Niger)
- **North East:** Bauchi (Bauchi), Damaturu (Yobe), Gombe (Gombe), Jalingo (Taraba), Maiduguri (Borno), Yola (Adamawa)
- **North West:** Birnin Kebbi (Kebbi), Dutse (Jigawa), Gusau (Zamfara), Kaduna and Zaria (Kaduna), Kano (Kano), Katsina (Katsina), Sokoto (Sokoto)
- **South East:** Aba and Umuahia (Abia), Abakaliki (Ebonyi), Awka and Onitsha (Anambra), Enugu (Enugu), Owerri (Imo)
- **South South:** Asaba and Warri (Delta), Benin City (Edo), Calabar (Cross River), Port Harcourt (Rivers), Uyo (Akwa Ibom), Yenagoa (Bayelsa)
- **South West:** Abeokuta (Ogun), Ado-Ekiti (Ekiti), Akure (Ondo), Ibadan (Oyo), Lagos (Lagos), Osogbo (Osun)

**Resolution.** Open-Meteo lists the CAMS global forecast at 0.4° (about 45 km), in 3-hour steps. The API returns a value for every hour, so there are more hourly values than model steps.

**Update frequency.** Open-Meteo lists a new CAMS global forecast every 12 hours. This project is set to fetch data every 2 hours once it is on GitHub. Until then, it updates only when you run the script.

**Time zone.** Times are shown in West Africa Time (WAT, UTC+1).

**Ground sensors.** The script also writes a separate file of ground sensors from [OpenAQ](https://docs.openaq.org/) and [AirQo](https://platform.airqo.net/docs/api/intro/). The page does not show it. Without keys it holds only AirQo site locations and last-seen times. Model and sensor values are never combined.

**Boundaries.** The national outline and state borders come from the [Nigeria COD-AB dataset](https://data.humdata.org/dataset/cod-ab-nga). The map uses a simplified copy, no more than 100 m from the original lines.

## Method

The calculations are in `scripts/build_data.py`. The page reads the results and works out only the national figures and the chart's average line.

### Current readings

Each run requests 168 hourly values per pollutant, ending at the current hour. A city's reading is the last of those values. Later forecast hours are not requested.

A run rejects a city's data if the units are not µg/m³, the last hour is not the current one, or the model point is more than 50 km from the city.

### 24-hour averages

The mean of the 24 hourly values ending at the hour of the reading. At least 18 must be present. If any are missing, the page shows how many were used, for example "(23 of 24 hours)".

### National median

The middle value of the cities' 24-hour PM2.5 averages. Each city counts once, whatever its population, so this is not a measure of what the average person breathes. Its category uses the PM2.5 breakpoints below.

"Unhealthy or worse" counts cities with an AQI above 150.

### AQI

Each city's AQI is the highest of six pollutant indices, calculated with the US EPA's formula and breakpoints. The pollutant that sets it is recorded in `aqi_pollutant`.

Breakpoints are from Table 6 of the EPA's [Technical Assistance Document for the Reporting of Daily Air Quality](https://document.airnow.gov/technical-assistance-document-for-the-reporting-of-daily-air-quailty.pdf) (EPA-403/B-26-003, May 2026). Each cell is the highest concentration in that category.

| Pollutant | Averaging period | Unit | Good (0–50) | Moderate (51–100) | Unhealthy for Sensitive Groups (101–150) | Unhealthy (151–200) | Very Unhealthy (201–300) | Hazardous (301–500) |
|---|---|---|---:|---:|---:|---:|---:|---:|
| PM2.5 | 24 hours | µg/m³ | 9.0 | 35.4 | 55.4 | 125.4 | 225.4 | 325.4 |
| PM10 | 24 hours | µg/m³ | 54 | 154 | 254 | 354 | 424 | 604 |
| O₃ | Highest 8-hour mean | ppb | 54 | 70 | 85 | 105 | 200 | – |
| O₃, from 125 ppb | Highest hour | ppb | – | – | 164 | 204 | 404 | 604 |
| CO | Highest 8-hour mean | ppm | 4.4 | 9.4 | 12.4 | 15.4 | 30.4 | 50.4 |
| SO₂ | Highest hour | ppb | 35 | 75 | 185 | 304 | 604 | 1,004 |
| NO₂ | Highest hour | ppb | 53 | 100 | 360 | 649 | 1,249 | 2,049 |

- All periods fall within the 24 hours ending at the reading. The EPA uses calendar days, so results can differ from an official daily AQI.
- Ozone uses the higher of its two indices.
- For SO₂, a 24-hour mean of 305 ppb or more replaces the highest hour. Otherwise the index stops at 200.
- Gases are converted from µg/m³ at 25 °C and 1 atm. One ppb is 1.88 µg/m³ of NO₂, 2.62 of SO₂, 1.146 of CO and 1.96 of O₃.
- The AQI stops at 500, which the page shows as "500+".
- Good and Moderate use the EPA's colours. The other four are adjusted so they are easier to tell apart.

### Rounding

Averages are stored to 6 decimal places and are not rounded before the AQI is calculated. As the EPA specifies, concentrations are cut down (not rounded) to 0.1 µg/m³ for PM2.5, 0.1 ppm for CO and a whole number for the rest. The index is then rounded to a whole number, with halves rounded up.

On the page, values of 100 or more are shown as whole numbers and smaller ones to one decimal place.

### Missing values

- A missing value is stored as `null` and shown as "Not available". It is never replaced with zero or an estimate.
- Negative concentrations are treated as missing.
- A pollutant needs 18 of the last 24 hours to have an index, and an 8-hour mean needs 6 of its 8 hours. A pollutant without an index is left out of the AQI, and the page says so.
- Readings more than 24 hours old are shown as "Not available" and left out of the national figures.

### WHO guideline

The dashed line on the chart is the [WHO 2021 guideline](https://www.who.int/publications/i/item/9789240034228) for a 24-hour average: 15 µg/m³ for PM2.5 and 45 µg/m³ for PM10. Compare it with the 24-hour average line, not with single hours.

## How data flows

```mermaid
flowchart LR
    A["Open-Meteo API<br/>CAMS model values"] --> C["build_data.py<br/>checks, averages, AQI"]
    B["OpenAQ and AirQo<br/>ground sensors"] --> C
    C --> D["Readings<br/>GeoJSON"]
    C --> E["7-day history<br/>JSON"]
    C --> F["Ground sensors<br/>GeoJSON, not shown"]
    G["COD-AB boundaries"] --> H["build_boundaries.py<br/>checks, simplifies"]
    H --> I["States and outline<br/>GeoJSON"]
    D --> J["Web page<br/>map, panel and chart"]
    E --> J
    I --> J
```

The page calls neither Open-Meteo nor the sensor networks. It loads the files in `data/` and checks for newer ones every 15 minutes while its tab is visible.

## Limitations

- **These are modelled estimates, not ground sensor readings.** They have not been compared with monitors in Nigeria for this project.
- **One point does not represent a whole city.** A model cell is about 45 km wide, so it cannot show a busy road, a market or a dump fire. Nearby cities can share a cell: Asaba and Onitsha have the same values for everything except CO.
- **Recent values can change.** The provider may revise recent hours. The next update replaces them.
- **Data can be late.** The model, the API, GitHub's scheduler or the site build can each add a delay.
- **Extreme dust can leave gaps.** In the data checked in December 2026, PM10 was missing above about 3,277 µg/m³. Averages that lose those hours read too low.
- **Close markers are moved slightly.** When zoomed out, neighbours such as Asaba and Onitsha are drawn a few pixels apart. The data keep the true coordinates.
- **Boundaries are for reference only.** Published datasets disagree on some state borders by several kilometres.

Do not use this for medical decisions or regulatory reporting.

## Tech stack

- **Plain HTML, CSS and JavaScript.** The page is a few static files, so it needs no build step or server code.
- **[MapLibre GL JS](https://maplibre.org/maplibre-gl-js/docs/) 4.7.1.** Open-source map library that draws the GeoJSON files directly.
- **[OpenFreeMap](https://openfreemap.org/) Positron.** A pale base map that needs no key and keeps the city colours readable.
- **[Chart.js](https://www.chartjs.org/docs/latest/) 4.4.4.** Draws the line chart and leaves gaps where hours are missing.
- **Python 3.11, standard library only.** The update script has nothing to install, on your computer or on GitHub.
- **Shapely and pyproj.** Used only by the boundary script, to simplify shared borders without opening gaps between states.
- **GitHub Actions and Pages.** Fetch the data on a schedule and host the page from the same repository.

MapLibre and Chart.js load from public CDNs, so the page needs an internet connection.

## Run it locally

You need Python 3.11 or later and a current web browser. Run these commands from the project folder:

```bash
python scripts/build_data.py
python -m http.server 8000
```

Then open <http://localhost:8000>. The first command updates `data/` and is optional, because the project includes a copy of the data. If your system has no `python` command, try `python3`, or `py` on Windows.

### Environment variables

Both are optional and affect only the ground sensor file.

- `OPENAQ_API_KEY` adds OpenAQ stations and readings. [Register for a free key](https://explore.openaq.org/register).
- `AIRQO_API_TOKEN` adds readings to the AirQo sites.

Set them in your shell, not in a file in the project:

```bash
export OPENAQ_API_KEY="your-key"      # macOS, Linux
$env:OPENAQ_API_KEY = "your-key"      # Windows PowerShell
```

### Rebuild the boundaries

You need this only if the files in `boundaries/source/` change. It requires Shapely 2.1 or later. Different Shapely versions can give very slightly different lines.

```bash
python -m pip install "shapely>=2.1" pyproj
python scripts/build_boundaries.py
```

### Check your changes

The tests need only Python. [Ruff](https://docs.astral.sh/ruff/) formats and checks the Python code, and [Biome](https://biomejs.dev/) (which needs Node.js) does the same for JavaScript and CSS.

```bash
python -m unittest discover tests
python -m pip install ruff
python -m ruff format
python -m ruff check
npx @biomejs/biome@2.6.12 check --write
```

## Project structure

```text
.github/workflows/   scheduled data update
boundaries/source/   original COD-AB boundary files
data/                files the page loads, written by the scripts
docs/                screenshot for this README
scripts/             data and boundary scripts
tests/               tests of the AQI and averages
```

The page itself is `index.html`, `styles.css` and `app.js`.

## Deployment and scheduled updates

The repository includes a workflow, `.github/workflows/update.yml`, for GitHub Actions and Pages. It has not run yet, because the project is not on GitHub.

1. Push the contents of this folder to the root of a public GitHub repository.
2. In **Settings → Pages**, choose **Deploy from a branch**, then your default branch and `/ (root)`.
3. Optional: in **Settings → Secrets and variables → Actions**, add `OPENAQ_API_KEY` and `AIRQO_API_TOKEN`.
4. In **Actions → Update air quality data**, choose **Run workflow** to test it.

The workflow then runs every 2 hours, at 7 minutes past the hour. It runs the data script, commits `data/` if anything changed, and asks Pages to rebuild. That last step is needed because [commits made by a workflow do not trigger a Pages build](https://docs.github.com/en/actions/concepts/security/github_token).

GitHub [can delay or drop scheduled runs](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule) at busy times. In a public repository, it also turns schedules off after 60 days without repository activity.

## GeoJSON output

`data/nigeria_cams_latest.geojson` has one point per city. Coordinates are WGS 84 (EPSG:4326), longitude first. `metadata.updated_at` is when the file was fetched; `reading_at` is the hour the values are for.

| Field | Type | Unit | Meaning |
|---|---|---|---|
| `id` | string | – | Stable identifier, such as `cams-lagos` |
| `layer` | string | – | Always `cams` in this file |
| `name`, `city` | string | – | City name |
| `state`, `zone` | string | – | State and geopolitical zone |
| `source`, `provider`, `site_type`, `license` | string | – | Where the values come from and their licence |
| `reading_at` | string | ISO 8601, +01:00 | Hour of the reading |
| `last_seen` | string | ISO 8601, +01:00 | Same as `reading_at` in this file |
| `stale` | boolean | – | Reading was over 24 hours old when the file was written |
| `carried_forward` | boolean | – | City's last fetch failed, so these are earlier values |
| `pm2_5`, `pm10`, `nitrogen_dioxide`, `sulphur_dioxide`, `carbon_monoxide`, `ozone`, `dust` | number or null | µg/m³ | Value for the hour of the reading |
| `<pollutant>_24h_mean` | number or null | µg/m³ | 24-hour average |
| `<pollutant>_24h_hours` | integer | hours | Hourly values available for the average, 0 to 24 |
| `aqi` | integer or null | index | Overall AQI, 0 to 500 |
| `aqi_category` | string or null | – | Category name |
| `aqi_pollutant` | string or null | – | Pollutant that sets the AQI |
| `aqi_indices` | object | index | Index of each of the six pollutants, integer or null; can exceed 500 |

Lagos at 13:00 WAT on 27 December 2026, with some fields left out:

```json
{
  "type": "Feature",
  "id": "cams-lagos",
  "geometry": { "type": "Point", "coordinates": [3.3947, 6.4541] },
  "properties": {
    "name": "Lagos",
    "state": "Lagos",
    "reading_at": "2026-12-27T13:00:00+01:00",
    "pm2_5": 48.4,
    "pm2_5_24h_mean": 45.679167,
    "pm2_5_24h_hours": 24,
    "aqi": 126,
    "aqi_category": "Unhealthy for Sensitive Groups",
    "aqi_pollutant": "pm2_5"
  }
}
```

`data/nigeria_history.json` holds the hourly values behind the chart: 168 per pollutant for each city `id`. The first is for the hour in `start`.

## Troubleshooting

- **"These readings are 16 hours old."** The page shows this when the newest reading is more than 3 hours old. Locally, run `python scripts/build_data.py` and reload. On GitHub, open the **Actions** tab, check the latest run's log, then choose **Run workflow**. If the schedule has been turned off, turn it back on there.
- **The update ran, but the live site is still old.** Look in the workflow log for "Pages build not requested". Check that Pages is set to deploy from a branch.
- **The workflow cannot commit.** In **Settings → Actions → General → Workflow permissions**, choose **Read and write permissions**.
- **"Every feed failed; existing data files left unchanged."** No source could be reached. Check your connection and run the script again. If only some cities fail, they keep their earlier values and are marked `carried_forward`.
- **"Browsers block data files opened from disk."** Open the page through `python -m http.server 8000`, not by double-clicking `index.html`.
- **"Python was not found" on Windows.** Install Python from [python.org](https://www.python.org/downloads/), then open a new terminal.
- **PM10 shows "Not available".** The API returned no value for that hour, which can happen in extreme dust.
- **AirQo readings are missing on GitHub.** AirQo may block GitHub's changing addresses. Site locations still load, and the page is not affected.

## Credits and licences

**Data**

- Air quality: contains modified [Copernicus Atmosphere Monitoring Service](https://atmosphere.copernicus.eu/) information, through [Open-Meteo](https://open-meteo.com/en/licence), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Open-Meteo's free API is [for non-commercial use](https://open-meteo.com/en/terms).
- City coordinates: [GeoNames](https://www.geonames.org/export/), CC BY 4.0.
- Ground sensor file: AirQo and, with a key, OpenAQ. Each OpenAQ station lists its own licence. AirQo's site list states none, so ask AirQo before reusing it.

**Boundaries**

- [Nigeria COD-AB](https://data.humdata.org/dataset/cod-ab-nga), from the Office of the Surveyor General of the Federation and the United Nations Cartographic Section, published by OCHA, CC BY-IGO. Simplified for this map. The lines imply no position on the legal status of any border.

**Base map**

- [OpenFreeMap](https://openfreemap.org/), © [OpenMapTiles](https://openmaptiles.org/), data from [OpenStreetMap](https://www.openstreetmap.org/copyright).

**Code**

- No licence has been chosen yet, so no permission to reuse the code is given.
