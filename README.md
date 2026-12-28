# WeatherPlot

A containerised web app that plots hourly weather forecasts (temperature and wind speed) for multiple locations on a single interactive dual-axis chart. Data is sourced from a [HighByte](https://www.highbyte.com/) Intelligence Hub via the vendor-neutral [i3x industrial data API](https://github.com/cesmii/i3X), with the National Weather Service's hourly forecast underneath.

> **HighByte configuration:** the Intelligence Hub deployment that backs this app (connections, pipelines, and the `Weather` namespace exposed over i3x) lives in this repository as [`intelligencehub-deployment_WeatherPlot.json`](intelligencehub-deployment_WeatherPlot.json). The compose stack ships a tiny pointer file (`deployment-settings_WeatherPlot.json`) that tells the Hub, on startup, to clone this repo and apply that deployment — so bringing the stack up on a fresh host gives you a fully configured Hub with no manual import step. A sibling deployment [`intelligencehub-deployment_WeatherToTRMNL.json`](intelligencehub-deployment_WeatherToTRMNL.json) is included for pushing the same NOAA forecast data to a TRMNL ePaper display; see the Appendix for details.

![overview](screenshot.png)

---

## 1. Quick start (Docker Compose)

```sh
git clone https://github.com/glenwirth/WeatherPlot.git
cd WeatherPlot
docker compose up -d --build
```

`-d` runs the stack detached so the terminal returns right after the containers start. Use `docker compose logs -f` to follow their output, or `docker compose down` to stop everything.

This brings up three containers:

| Container | What it does |
|---|---|
| `highbyte-settings` | One-shot: copies the tiny `deployment-settings_WeatherPlot.json` pointer into the Hub's data volume, then exits. |
| `highbyte` | HighByte Intelligence Hub, clones the referenced deployment from this repository (`glenwirth/WeatherPlot`) on first start and applies it. Needs internet access on first boot. Exposes i3x on `8885`, config on `45245`, MQTT on `1885`. |
| `weatherplot` | The ASP.NET Core web app. Listens on `5086`. |

Open **http://localhost:5086** in a browser, enter your Intelligence Hub username and password on the Connection panel, click **Connect**. The chart loads all locations under the `Weather` root.

### Open it from a phone on the same Wi-Fi

The layout, controls, chart, popup, and tooltip are all responsive and touch-friendly (tap a point for its tooltip, pinch to zoom the time axis). Point your phone's browser at `http://<HOST_LAN_IP>:5086` instead of `localhost` (e.g. `http://192.168.1.50:5086`) — find the host's address with `ipconfig` on Windows or `ip addr` on Linux. Then set the **Base URL** on the Connection panel to that same host IP on port `8885` (e.g. `http://192.168.1.50:8885`); `host.docker.internal` only resolves from inside the container, not from the phone.

### Overriding defaults

Copy `.env.example` to `.env` and edit any of:

| Variable | Default | What it controls |
|---|---|---|
| `PORT` | `5086` | The WeatherPlot web app's host port |
| `HIGHBYTE_DATA_PORT` | `8885` | Hub REST data port |
| `HIGHBYTE_CONFIG_PORT` | `45245` | Hub configuration UI |
| `HIGHBYTE_MQTT_PORT` | `1885` | Hub MQTT broker |
| `HIGHBYTE_DEPLOYMENT_FILE_NAME` | `deployment-settings_WeatherPlot.json` | Pointer file mounted into the init container; references the real deployment inside this repo. Swap it for a different pointer file to deploy a different Hub project. |

---

## 2. The chart

Dual Y-axis canvas chart, hand-drawn in `wwwroot/app.js`:

- **Left Y-axis (Temperature °F):** solid lines, 2 px.
- **Right Y-axis (Wind Speed mph):** dashed lines, 1.5 px.
- **X-axis (Time):** hourly ticks at 2 h / 6 h / 12 h spacing depending on zoom; day boundaries labelled by date.

### Toolbar

| Control | Behaviour |
|---|---|
| **Refresh** | `GET /api/forecast` on the server, which fans out: `GET /i3x/v1/objects` (filters children of `Weather`), then `POST /i3x/v1/objects/value` with all `Weather.<name>.Forecast` elementIds in one call. |
| **Temperature** checkbox | Toggle the solid temperature lines and the left Y-axis. |
| **Wind Speed** checkbox | Toggle the dashed wind-speed lines and the right Y-axis. |
| **Live** checkbox | When checked, the browser opens an SSE connection to `GET /api/forecast/stream` after the first Refresh; a small green pulsing dot next to the status line shows while the stream is connected. Uncheck to pause. See §9 for the mechanics. |
| **Location:** button | Opens a multi-select popup (Select All / Unselect All + a checkbox list of every location). |
| **Reset Zoom** | Dimmed until you zoom; restores the full time range. |
| **Export PDF** | Triggers the browser's print dialog — pick *Save as PDF* for a clean one-page PDF of the chart (toolbar/panels are hidden via `@media print`). |

### Mouse

| Action | Result |
|---|---|
| Hover over the plot | Snap-to-nearest-point tooltip with location name, time, temp, wind direction + speed, and the NWS short forecast. |
| **Scroll up** over the plot | Zoom in by 1 / 1.25× per notch, centered at the cursor's X position. |
| **Scroll down** over the plot | Zoom out by 1.25× per notch. |

Zoom limits: can't go tighter than 1 hour or wider than the full data range. Y-axis auto-rescales to the visible window on every zoom.

---

## 3. Connection panel & credentials

When the page first loads you see the Connection panel at the top with three fields and a Connect button:

- **Base URL** — your Intelligence Hub server, e.g. `http://localhost:8885`. Only the host root is needed; the app appends `/data/v1/login` and `/i3x/v1/...` per call. In the Docker stack this defaults to `http://host.docker.internal:8885` so the container can reach the Hub.
- **Username** — defaults to `administrator`.
- **Password** — leave blank to keep the previously-saved password (the placeholder text shows `(saved)` when one is stored); re-type it to update.

### What happens on Connect

1. The browser sends `PUT /api/settings` with `{ baseUrl, username, password }`. The server writes `settings.json` (encrypted password) to `/data/WeatherPlot/` inside the container.
2. The server sends `POST /api/connect`, which calls `POST {baseUrl}/data/v1/login` with `{"username","password"}` to obtain a bearer token, then verifies it works with a probe call.
3. On success, the toolbar enables, `Refresh` fires, and the chart draws.

### Where the password is stored

| Platform | How the password is protected at rest |
|---|---|
| Windows | DPAPI `CurrentUser` scope. |
| Linux (the container) | ASP.NET Core `DataProtectionProvider` writing a keyring to `/data/WeatherPlot/keys/`. |

Either way, `settings.json` only ever holds a Base64-encoded encrypted blob. The browser is told `HasPassword: true|false` — the plaintext is never sent back to it. Copying the file to a different host yields an empty password on load.

Switching the Base URL to a different host clears any kept password: a new server means re-entering credentials.

---

## 4. Server-side API (what the browser calls)

All requests come **from the browser to the ASP.NET Core server**, which proxies them to HighByte. The i3x bearer token never reaches the browser.

| Endpoint | What it does |
|---|---|
| `GET /api/settings` | Returns `{ baseUrl, username, hasPassword }`. |
| `PUT /api/settings` | Saves updated `{ baseUrl, username, password? }`. Blank password keeps the saved one (when the host matches); a new host always clears it. |
| `POST /api/connect` | Logs in afresh, reads `/i3x/v1/info`, and does a probe `GET /i3x/v1/objects` to make sure the token actually authorizes data calls. Returns `{ serverName, specVersion, serverVersion }` on success. |
| `GET /api/locations` | Returns the display names of every direct child of the `Weather` root. |
| `GET /api/forecast?names=A,B,C` | Fetches each location's `Forecast` and returns an array of `{ name, points: [{ time, temperature, windSpeed, windDirection, forecast }] }`. Omit `names` to fetch all locations. |

Errors from the upstream Hub are relayed as `401` (login refused) or `502` (anything else) with `{ error: "..." }` bodies that the browser surfaces in the status line.

---

## 5. Code layout

```
WeatherPlot/
├── Dockerfile                                     Multi-stage: sdk:8.0 → aspnet:8.0
├── compose.yaml                                   weatherplot + highbyte-settings + highbyte
├── .env.example                                   Documented defaults (copy to .env to override)
├── deployment-settings_WeatherPlot.json           Pointer the Hub uses to clone this repo at startup
├── intelligencehub-deployment_WeatherPlot.json    Hub project behind this app (connections, Weather namespace, i3x)
├── intelligencehub-deployment_WeatherToTRMNL.json Sibling Hub project that pushes NOAA forecasts to a TRMNL ePaper display (see Appendix)
├── Weather_Forecast_Dashboard_Plug.zip            TRMNL Private Plugin bundle — "Weather Forecast" screen (settings.yml + full.liquid)
├── Wind_Forecast_Dashboard_Plug.zip               TRMNL Private Plugin bundle — "Wind Forecast" screen (settings.yml + full.liquid)
├── weather_forecast_dashboard.jpg                 Rendered preview of the Weather Forecast plugin as it appears on the TRMNL device
├── wind_forecast_dashboard.jpg                    Rendered preview of the Wind Forecast plugin as it appears on the TRMNL device
├── WeatherPlot.Web/
│   ├── WeatherPlot.Web.csproj              net8.0 + System.Security.Cryptography.ProtectedData
│   ├── Program.cs                          Minimal-API endpoints above
│   ├── Models/
│   │   ├── AppSettings.cs                  BaseUrl, Username, ProtectedPassword
│   │   └── I3xModels.cs                    i3X response shapes + flat ForecastPoint for the UI
│   ├── Services/
│   │   ├── SettingsService.cs              Load/save with DPAPI (Win) or DataProtection (Linux)
│   │   ├── HubLogin.cs                     POST /data/v1/login, token caching, DelegatingHandler
│   │   └── I3xClient.cs                    GET /objects, POST /objects/value, flatten Periods
│   └── wwwroot/
│       ├── index.html                      Connection panel + Controls + chart canvas
│       ├── styles.css                      Dark theme, print stylesheet hides controls
│       └── app.js                          Canvas chart, zoom, hover, multi-select dropdown
└── README.md                               This file
```

### Key classes

| Class | Role |
|---|---|
| `AppSettings` | Persisted connection fields; URL normalisation; default from `I3X_BASE_URL`. |
| `SettingsService` | Load/save with cross-platform encryption. |
| `HubLogin` | Logs into `/data/v1/login`, caches token, forces a re-login if the server returns 401 once. |
| `HubLoginHandler` | `DelegatingHandler` that attaches the bearer token to every outbound request and retries once on 401. |
| `I3xClient` | WeatherPlot-shaped wrappers: `GetLocationNamesAsync()` + `GetForecastsAsync(names)`. |

---

## 6. Design pattern

Follows the same shape as [i3XLocationTracker](https://github.com/glenwirth/i3XLocationTracker):

- **Credentials live on the server, not the browser.** The browser sends username/password to `PUT /api/settings` once; the server persists them encrypted and uses them to log into HighByte on every API call. The i3x bearer token never crosses to the browser. (Browsers don't have DPAPI.)
- **One compose stack, three containers.** An init container seeds the Hub's data volume with the deployment file; the Hub reloads that on every start; the web app connects over Docker's `host.docker.internal` bridge.
- **The Hub login endpoint is HighByte-specific, not i3x-standard.** The i3x spec has no login — tokens are provisioned server-side in general. On a Hub instance with *Allow Login Authentication* turned on (the default for this deployment), `POST /data/v1/login` returns a short-lived bearer token that works for `/i3x/v1/*` on the same host.

---

## 7. Local development (without Docker)

Requires the .NET 8 SDK. With HighByte running somewhere reachable:

```sh
cd WeatherPlot.Web
dotnet run                   # Listens on http://localhost:5086
```

Then open http://localhost:5086 and point the Base URL at your Hub (e.g. `http://localhost:8885` if it's on the same host, outside Docker).

Settings land in `%AppData%\WeatherPlot\settings.json` on Windows or `~/.config/WeatherPlot/settings.json` on Linux (or wherever `XDG_CONFIG_HOME` points).

---

## 8. Version history

- **v1 – v13** — single-file WinForms desktop app (historical; see git history). Features: dual-axis chart, scroll zoom, multi-select, Export PDF, Connect dialog with persisted DPAPI-encrypted bearer token.
- **v14** — rewritten as an ASP.NET Core web app, containerised with Docker Compose, server-side credentials with `POST /data/v1/login` (username/password model matching [i3XLocationTracker](https://github.com/glenwirth/i3XLocationTracker)), canvas chart ported to JavaScript.
- **v15** — mobile support: responsive CSS + touch handlers (tap-to-tooltip, pinch-to-zoom). The Hub deployment is now self-hosted in this repository instead of being pulled from a separate `HighBytePublic` repo, so `docker compose up -d --build` on a fresh host yields a fully configured stack with no external deployment dependency. Companion `WeatherToTRMNL` deployment added (see Appendix).
- **v16** — collapsible Connection + Controls panels (click the header to toggle) and the chart is pinned to the viewport so it always fits on screen. Connection panel auto-collapses after a successful Connect.
- **v17** — live updates via i3X streaming: a new `GET /api/forecast/stream` SSE endpoint on the server, backed by the i3X subscription API (`/subscriptions` → `.../register` → `.../sync`, with a plain 60 s re-read fallback if the Hub doesn't implement subscriptions). Browser auto-opens the stream after the first Refresh and shows a pulsing green dot while it's live. See §9.

---

## 9. Live updates via i3X streaming

Once the first **Refresh** has loaded data, the browser opens an EventSource against **`GET /api/forecast/stream`** on the ASP.NET Core server. Each message on that stream is a full `LocationForecast[]` snapshot that replaces the chart's state wholesale, so the chart stays current without any manual Refresh. A small green pulsing dot next to the status line shows while the stream is live. Uncheck **Live** in the Controls panel to pause; re-check to reconnect.

### How the server gets the updates

The server uses the i3X subscription API (introduced in the i3X 1.0 spec at [github.com/cesmii/i3X](https://github.com/cesmii/i3X)):

1. `POST /i3x/v1/subscriptions` → the Hub returns a `subscriptionId`.
2. `POST /i3x/v1/subscriptions/register` with every `Weather.<name>.Forecast` elementId.
3. Every 10 seconds, `POST /i3x/v1/subscriptions/sync` with the `lastSequenceNumber` the Hub last returned. When the response lists any changed elements, the server re-reads all forecasts (one `POST /i3x/v1/objects/value` call) and pushes a fresh snapshot to the browser.
4. On client disconnect, `POST /i3x/v1/subscriptions/delete`.

The baseline-required `/subscriptions/sync` poll keeps the server honest for Hubs that haven't implemented the optional SSE push on the i3X side (`/subscriptions/stream`). If the Hub doesn't implement subscriptions at all, the server **falls back** to a plain 60-second re-read loop and the browser still gets a periodic snapshot — the `Live` indicator looks the same either way.

### SSE envelope

```
event: update
data: [{"name":"Louisville","points":[{"time":"2026-12-28T15:00:00","temperature":46.3,"windSpeed":"7 mph","windDirection":"NW","forecast":"Partly Sunny"}, …]}, …]

event: error
data: {"error":"...","status":401}
```

The browser handles `update` by replacing `forecasts` and calling `draw()`; `error` is surfaced in the status line. Transport failures auto-reconnect via the browser's native EventSource behaviour.

---

## Appendix. The `WeatherToTRMNL` companion deployment

[`intelligencehub-deployment_WeatherToTRMNL.json`](intelligencehub-deployment_WeatherToTRMNL.json) is a **second, independent Intelligence Hub project** that ships in this repo alongside the WeatherPlot project. It is not referenced by the default `deployment-settings_WeatherPlot.json` and does **not** need to be deployed to run WeatherPlot. It is included here so one Hub can also drive a [TRMNL](https://trmnl.com) ePaper display with the same NOAA forecast data.

### What TRMNL is

[TRMNL](https://trmnl.com) is an open-source ePaper display that shows at-a-glance information — calendars, weather, dashboards — as a rotating series of full-screen cards. Each card is a **plugin**: either one of the 1,500+ built-in plugins listed at [trmnl.com/integrations](https://trmnl.com/integrations), or a **private plugin** you build yourself. A private plugin is defined on your TRMNL account as an HTML + [Liquid](https://shopify.github.io/liquid/) template with named `merge_variables`; TRMNL renders the template whenever it needs a fresh frame. A private plugin can either have TRMNL's servers poll a URL you own, or be **fed push-style** by POSTing JSON to a webhook of the form:

```
POST https://usetrmnl.com/api/custom_plugins/<plugin-uuid>
{ "merge_variables": { "temperature": 42, "windspeed": 8, ... } }
```

The UUID in the path is the plugin's handle; the keys inside `merge_variables` are whatever your Liquid template reads.

### The two plugins

This deployment feeds **two different private plugins** on the TRMNL account — each a distinct screen the device cycles to — from a single NOAA pull. Both templates render Highcharts-style ePaper visualisations with a title line suffixed **"— Contextualized using HighByte"**. Each plugin has a public share link on TRMNL that shows the latest rendered frame:

#### Weather Forecast · [live preview](https://trmnl.com/w/RRp86AvMSF3Xswb4zLrPTVLA)

![Weather Forecast dashboard on a TRMNL ePaper display](weather_forecast_dashboard.jpg)

#### Wind Forecast · [live preview](https://trmnl.com/w/3JiEjcQ4aAmf341ZejJm3ysu)

![Wind Forecast dashboard on a TRMNL ePaper display](wind_forecast_dashboard.jpg)

| Plugin | TRMNL push endpoint (UUID) | HighByte pipeline | What it shows |
|---|---|---|---|
| **Weather Forecast** (template id `283070`, refresh 5 min) | `…8a242671‑…‑0be4a01bf0a7` | `SendForecastToTRMNL` — reads `Location`, pulls NOAA Forecast, extracts `Periods[0]` into `time`, `temperature`, `windspeed`, `winddirection`, `forecast` plus the hourly arrays `temperatures`, `windspeeds`, `winddirections` | A temperature-led "now + next" card: current reading up top, a small forecast curve beneath. |
| **Wind Forecast** (template id `397025`, refresh 15 min) | `…a33d415e‑…‑1b4b9498d61a` | `SendNOAAForecastToTRMNL` — reads the hourly Forecast, builds `WeatherForTRMNLData` with full arrays of `temperatures`, `windspeeds`, `windgusts`, `winddirections` across the forecast horizon | A wind-led card: wind-speed and gust series across the next several hours, with wind-direction markers. |

Both pipelines share two REST connections — `NOAA_RestAPI` → `https://forecast.weather.gov/` and `TRMNL_RestAPI` → `https://usetrmnl.com` — and are tagged `WeatherToTRMNL` so the Hub UI can enable/disable them as a group.

> The exact mapping of pipeline → plugin UUID depends on which plugin you created on your TRMNL account first; the UUIDs above are the ones baked into the deployment file and the one it will POST to. Confirm by looking at each plugin's **webhook URL** in the TRMNL web UI — the `/api/custom_plugins/<uuid>` path there must match the pipeline's `endpointURL`.

### The plugin templates ship in-repo

The two private plugins are included as TRMNL-exportable zip bundles so a new user can recreate the whole stack end-to-end:

| File | Contents |
|---|---|
| [`Weather_Forecast_Dashboard_Plug.zip`](Weather_Forecast_Dashboard_Plug.zip) | `settings.yml` (strategy: webhook, refresh: 5 min) + `full.liquid` (~18 KB Liquid template — reads `temperature`, `temperatures`, `windspeed`, `windspeeds`, `winddirection`, `winddirections`, `forecast`, `time`, `location`). |
| [`Wind_Forecast_Dashboard_Plug.zip`](Wind_Forecast_Dashboard_Plug.zip) | `settings.yml` (strategy: webhook, refresh: 15 min) + `full.liquid` (~18 KB — reads the same plus `windgust`, `windgusts`). |

Each archive is in the format TRMNL emits from a plugin's **Export** button. Both `settings.yml` files use Liquid placeholders (`{{ url }}`, `{{ token }}`, `{{ location }}`) for anything host-specific, so no credentials ride along in the committed files.

### Running it end-to-end

1. **Import both plugins into your TRMNL account.** On [usetrmnl.com](https://usetrmnl.com), open **Plugins → Private Plugins → New**, choose **Import**, and upload each zip in turn. TRMNL will assign a fresh webhook UUID to each new plugin.
2. **Point the HighByte pipelines at the new UUIDs.** Open [`intelligencehub-deployment_WeatherToTRMNL.json`](intelligencehub-deployment_WeatherToTRMNL.json) and replace the two `endpointURL: "/api/custom_plugins/<uuid>"` values with the UUIDs TRMNL just gave you.
3. **Opt the companion project in.** In [`deployment-settings_WeatherPlot.json`](deployment-settings_WeatherPlot.json), add a second entry to `fragments` so both projects get applied:

   ```json
   {
     "details": {
       "type": "git",
       "deployFile": "intelligencehub-deployment_WeatherToTRMNL.json",
       "repoName": "WeatherPlot",
       "ref": "main"
     },
     "keyPaths": []
   }
   ```
4. **Re-up the stack.** `docker compose up -d --build`. The Hub reapplies the deployment on every start, so it picks up changes to either project automatically on the next up. Within a few minutes the two cards will start cycling on the ePaper device.
