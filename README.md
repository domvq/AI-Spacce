# Satellite Explorer (Stage 1 web app)

Browse live data from several satellites in one app, with a slot for the company's own forecast model.

| Tab | Satellite / source | Feed |
| --- | --- | --- |
| X-ray flux | GOES-19 (GOES-East), GOES-18 backup (NOAA SWPC) | `services.swpc.noaa.gov/json/goes/primary/xrays-7-day.json` + `xray-flares-7-day.json` |
| The Sun | SDO (NASA) | `sdo.gsfc.nasa.gov/assets/img/latest/latest_1024_<channel>.jpg` |
| Solar wind | L1 monitors: SOLAR-1, DSCOVR or ACE, whichever NOAA marks active | `services.swpc.noaa.gov/json/rtsw/rtsw_wind_1m.json` + `rtsw_mag_1m.json` (older layout as fallback) |
| Geomagnetic Kp | Ground magnetometer network (NOAA SWPC) | `services.swpc.noaa.gov/products/noaa-planetary-k-index.json` |
| Solar power | Sun position + NWS + NASA POWER | `api.weather.gov` gridpoint sky cover; `power.larc.nasa.gov` climatology (all-sky and clear-sky) |
| Event log | NASA CCMC DONKI | `kauai.ccmc.gsfc.nasa.gov/DONKI/WS/get/{FLR,CME,GST}` |
| Earth and fires | NOAA-20 (default), NOAA-21, Suomi NPP (VIIRS); Aqua (retiring); Terra (science ended Dec 1, 2026: archive dates only) | GIBS WMTS tiles, true colour + VIIRS thermal anomalies |
| Where they are now | 60 free-data satellites, or any CelesTrak group: all active (~15,000), Starlink, GPS, weather, Earth resources, science, space stations, geostationary | `celestrak.org/NORAD/elements/gp.php?GROUP=…&FORMAT=TLE`, one request per group, cached 2 h, positions computed in the browser with satellite.js |

**Satellite catalog:** 60 satellites whose data is free (NASA, NOAA, ESA/Copernicus, EUMETSAT, JAXA, JMA, KMA, ISRO, USGS and others), in six categories: Sun & space weather, weather, land & imaging, oceans & ice, atmosphere & climate, astronomy. Search it; each row shows the operator, what it measures, its orbit, its position now, a link to its data portal (marked open or free registration), and buttons for Map, Live feed (when the app has one) and Imagery. The same list (`satellites.json`) drives the data agents.

The map can switch to any whole group of satellites, so you can see every active satellite in orbit. Most of those don't publish free data; the map says so.

Every tab shows the spacecraft, its position now, its altitude, and the time of the latest reading in UTC and your local time, with its age. The event log shows where on the Sun each event happened and where the sunlit side of Earth was at that moment. The Ask box answers with the same details.

CelesTrak limits repeat downloads of big lists, so each group is fetched at most once every 2 hours per visitor. The worker caches orbit lists for 2 hours so all your visitors share one download. Requests time out after 15 seconds instead of hanging.

Positions: geostationary satellites fall back to their assigned slots if CelesTrak can't be reached. L1 monitors are shown above the point where the Sun is overhead, because L1 sits on the Sun–Earth line.

No API keys are needed for any of these.

## Run it

- **Locally:** open `index.html` in a browser. Add `?demo` to the URL to see it with sample data.
- **Host it:** put `index.html` in a GitHub Pages repo or Cloudflare Pages project. It's one file, with no build step.

## Public gateway (letting visitors use the site)

`worker.js` is a Cloudflare Worker that sits between visitors and the data sources. It keeps your keys on the server, caches every feed, and puts limits on visitors, so the public can use the site without touching what your backend agents need.

**How the agents stay protected**
- The agents (GitHub Actions) call NASA and NOAA directly with their own keys (GitHub secrets). The gateway uses **separate keys** (`PUBLIC_NASA_API_KEY`, `PUBLIC_FIRMS_MAP_KEY`), so visitors can't use up the agents' quota. Get a second free key for each.
- The vision AI key in the gateway should also be its own key, with a spending cap set at the AI provider.
- The gateway and the agents call the sources from different machines, so heavy website traffic can't get the agents' connection throttled.

**Limits (all set in `wrangler.toml`)**

| Limit | Default | When it's reached |
|---|---|---|
| Feed requests per visitor | 120 a minute | That visitor waits a minute |
| Uncached calls per source, whole site | 30 a minute | Visitors get the last good copy (kept 2 days) |
| AI analyses per visitor | 5 a day, 3 a minute | Measured findings still show; the AI text resets at midnight UTC |
| AI analyses, whole site | 200 a day | Same as above; this is your spending ceiling |

Feeds are cached for as long as the source takes to update: 1 min for NOAA space weather, 15 min for DONKI and FIRMS fires, 30 min for NWS, 2 h for CelesTrak, 1 day for imagery tiles and NASA POWER. If a source is down, the gateway serves its last good copy. Visitors are counted by a salted hash of their IP address; the address itself is never stored.

**Set it up**
1. `npx wrangler kv namespace create USAGE` and paste the id into `wrangler.toml`.
2. Add secrets with `npx wrangler secret put NAME`: `PUBLIC_NASA_API_KEY`, `PUBLIC_FIRMS_MAP_KEY`, `VISITOR_SALT` (any long random string), and for AI `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`.
3. Set `ALLOWED_ORIGIN` to your site and `USER_AGENT` to your app name and email, then `npx wrangler deploy`.
4. Put it on a custom domain (for example `data.yourdomain.com`). Cloudflare recommends this for production and the cache needs it.
5. In `index.html`, fill in `SITE = {gateway: 'https://data.yourdomain.com/?url=', vision: 'https://data.yourdomain.com/analyze'}` so every visitor uses it automatically. These are backend settings: visitors never see them.

`GET /usage` returns how many AI analyses the visitor has left today. Map tiles and solar images load straight from NASA as images, so they don't pass through the gateway.

## Solar power tab

- **On the ground:** pick a preset city, type coordinates, or use the Earth map's centre, then the panel type: flat, fixed tilt (set the angle; defaults to the latitude, max 45°), single-axis tracker or dual-axis tracker. You get today's sunlight, the light on the panels and the energy from your system size, **each with a likely range**, plus NASA's long-term average and the clear-sky maximum. The chart shows the forecast, its range band, the clear-sky curve and, when measurements are available, the satellite-measured hours as dots.
- **Where the numbers come from:** NWS cloud forecast (US), the imagery analyst's cloud reading (analyze the place on the Earth tab), and NASA's monthly average when nothing else is available. Panels: Erbs direct/diffuse split and an isotropic sky. The range is the spread between sources plus a margin that's widest on partly cloudy days. The data agents add the ECMWF global model and GOES-19 measured sunlight in the backend.
- **In orbit:** pick any catalog satellite to see whether it's in sunlight now, the share of each orbit in sunlight, eclipse minutes, the Sun's angle to its orbit, and the power from a panel area and cell efficiency you set. L1/L2 spacecraft stay in sunlight; Sun-orbiting probes aren't calculated.
- **Ask box:** "How much solar power in Miami today?", "solar power at 36.1, -115.2 with a tracker", "solar power here on flat panels" (uses the Earth map), "How much solar power does Hubble get?"
- **Feeds:** `api.weather.gov` (US cloud forecast) and `power.larc.nasa.gov` (NASA averages), both free. Both are on the gateway's allowed list.

## Imagery analyst (Earth tab)

- **Spectral views:** true colour, *Snow & ice vs cloud* (VIIRS bands M3-I3-M11 or MODIS 3-6-7: snow and ice red, water cloud white), and *Burn scars* (VIIRS M11-I2-I1 or MODIS 7-2-1).
- **Enhance:** auto contrast (2–98% stretch per channel), sharpen (unsharp mask), cut haze (haze-floor removal), vivid. Drag the slider to compare before and after.
- **Highlight:** cloud, water, vegetation, haze/smoke, burned or dark soil, or fire. The chosen class stays bright and the rest dims.
- **Compare with:** pick a second date to measure change (more water could mean flooding; less vegetation could mean drought, harvest or fire).
- **Analyze this view:** measures what's in view; counts fire clusters from VIIRS detections; checks the snow and burn-scar signatures in the shortwave-infrared views; then lists possible weather and environmental events, each with a confidence level, its evidence, and where to confirm it. Ask questions in the Ask box ("any smoke or flooding in the Earth view?") and it runs the same analysis.
- **Default imagery is VIIRS** (NOAA-20). Terra stopped collecting science data on Dec 1, 2026: its button says "archive only", and picking a date from Dec 1, 2026 on switches to NOAA-20 with a note. Aqua is marked retiring.
- **Optional vision AI:** deploy `worker.js` with these Worker secrets and the AI writes its own reading of the image: `LLM_BASE_URL` (any OpenAI-compatible API with image input, including your own if it accepts images), `LLM_API_KEY`, `LLM_MODEL` (a vision model). Set `SITE.vision` in `index.html` to the gateway's `/analyze` address. Your key never reaches the browser.

Limits: the analysis reads colour in browse imagery (JPEG tiles), not calibrated sensor measurements, and it sees one daytime pass. It can't see under cloud, at night, or how things move. Everything it reports is a possibility to confirm, not an official forecast or warning.

If the browser won't let the page read NASA's image pixels, the analyst says so; routing through the gateway fixes it (`gibs.earthdata.nasa.gov` is on its allowed list).

## Connecting the model

Set `SITE.forecast` near the top of `index.html` to your model's address. The **Model forecast** panel then calls `<forecast>/forecast/flare?window=24h` and expects:

```json
{ "probability": 0.27, "range": [0.20, 0.35], "explanation": "Two M-class flares from AR 14310 in 24 h; flux rising.", "model_version": "v0.1" }
```

`range` (optional) is the 80% likely range the data agents now produce; the page shows it next to the probability. That's the endpoint the Stage 1 backend will serve. Until it exists, the panel says "not connected" and shows no numbers.

## Not yet verified

- These feeds couldn't be reached from the build environment, so the live parsers are written to the published formats but haven't been run against real responses. The first live load is the test. If a tab errors, the message names the host.
- GIBS layer names (`VIIRS_NOAA20_CorrectedReflectance_TrueColor`, `VIIRS_NOAA20_Thermal_Anomalies_375m_All`) and tile levels should be checked in NASA Worldview if the map is blank.
- To rename the app, edit the `<h1 id="brand">` and `<title>`.
