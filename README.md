# Nigeria Air Quality Tracker

A web map of air quality in 41 Nigerian cities, covering all 36 states and the Federal Capital Territory. Values are modelled estimates from the Copernicus Atmosphere Monitoring Service (CAMS), not ground sensor readings, so don't use them for medical or regulatory decisions.

**Live site:** <https://hysteralan1.github.io/Nigeria-Air-Quality-Tracker/>

![Map of 41 cities coloured by air quality, beside one city's readings and chart](docs/screenshot.png)

## What you can do

- Compare the US EPA Air Quality Index (AQI) across cities.
- Search by city or state, or find the nearest listed city.
- See PM2.5, PM10, four gases and mineral dust.
- Chart PM2.5 or PM10 over the past 24 hours or 7 days.
- Download the latest readings as GeoJSON.

## Data and method

- **Source:** CAMS model data through the [Open-Meteo Air Quality API](https://open-meteo.com/en/docs/air-quality-api), at about 45 km resolution.
- **Schedule:** a GitHub Actions workflow is set to fetch data every 2 hours. Runs can be delayed.
- **Time zone:** West Africa Time (UTC+1).
- **Averages:** the 24 hourly values ending at the reading, with at least 18 required.
- **AQI:** the highest of six pollutant indices (PM2.5, PM10, O₃, NO₂, SO₂, CO), using [US EPA breakpoints](https://document.airnow.gov/technical-assistance-document-for-the-reporting-of-daily-air-quailty.pdf). It uses a rolling 24 hours, so it can differ from an official daily AQI.
- **Missing values:** shown as "Not available", never as zero.

The calculations are in `scripts/build_data.py`.

## Built with

HTML, CSS and JavaScript, MapLibre GL JS, Chart.js, OpenFreeMap and Python.

## GeoJSON

`data/nigeria_cams_latest.geojson` has one point per city in WGS 84, with the reading time, pollutant values in µg/m³, 24-hour averages and AQI.

## Credits

- Air quality: contains modified [Copernicus Atmosphere Monitoring Service](https://atmosphere.copernicus.eu/) information, through [Open-Meteo](https://open-meteo.com/en/licence), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Open-Meteo's free API is for non-commercial use.
- City coordinates: [GeoNames](https://www.geonames.org/), CC BY 4.0.
- Boundaries: [Nigeria COD-AB](https://data.humdata.org/dataset/cod-ab-nga), Office of the Surveyor General of the Federation and UN Cartographic Section, published by OCHA, CC BY-IGO. Simplified for this map.
- Base map: [OpenFreeMap](https://openfreemap.org/), © [OpenMapTiles](https://openmaptiles.org/), data from [OpenStreetMap](https://www.openstreetmap.org/copyright).
