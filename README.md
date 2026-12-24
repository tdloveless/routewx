# RouteWx (phone version)

Weather along a drive at the time you reach each point, and the best time to leave. Everything runs in
the browser; there is no server.

## Publish on GitHub Pages

1. Create a **public** repository, for example `routewx`.
2. Upload the files in this folder to the top level of the repository, not the folder itself.
3. Open Settings > Pages. Set Source to "Deploy from a branch", choose `main` and `/(root)`, then Save.
4. After a few minutes, the app is at `https://<your-username>.github.io/routewx/`.

## Put it on an iPhone

1. Open that address in Safari, tap Share, then Add to Home Screen.
2. Open RouteWx **from the new icon**, then enter your TomTom key there. The icon can keep separate
   storage from Safari, so a key entered in Safari may not carry over.

Never put the key in these files: the repository is public. The key is stored in the browser, where other
pages on the same `<your-username>.github.io` address could read it.

## With and without a TomTom key

| | With a key | Without |
|---|---|---|
| Finding places | Street addresses and landmarks | Cities and ZIP codes |
| Leave now | Live traffic | Your last extra-time allowance (starts at 10%), labeled as no traffic |
| Find the best time | No traffic used | Same |

## How scoring works

The route is cut into segments of about 15 minutes. Each gets the forecast for the hour you reach it and is
rated against your limits. Score = minutes x level points x hazard weight, plus a cost for longer routes.
The lowest score wins. Incomplete forecasts are never treated as clear or recommended. Defaults are in
`DEFAULT_CONFIG` in `planner.js`.

## Limits

- Ice is inferred from air temperature and recent precipitation. There is no pavement data.
- Forecasts are hourly model output, not radar. Alerts cover the US only.
- With stops, TomTom times each leg as if you didn't pause.
- Needs a connection. Nothing is saved for offline use.

## Services

Your route points are sent to these services: Open-Meteo (non-commercial use; limits on calls per day),
the OSRM demo server (light use only), api.weather.gov, TomTom (with your key), and OpenStreetMap map tiles.
