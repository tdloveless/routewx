// Clients for the public services, and the functions the page calls.
'use strict';
const HOURLY = 'temperature_2m,precipitation,rain,showers,snowfall,wind_gusts_10m,'
  + 'visibility,weather_code,is_day,precipitation_probability';
const IGNORED_ALERTS = new Set(['Air Quality Alert', 'Beach Hazards Statement',
  'Rip Current Statement', 'Test Message']);
const STATES = Object.fromEntries(('AL Alabama,AK Alaska,AZ Arizona,AR Arkansas,CA California,'
  + 'CO Colorado,CT Connecticut,DE Delaware,DC District of Columbia,FL Florida,GA Georgia,HI Hawaii,'
  + 'ID Idaho,IL Illinois,IN Indiana,IA Iowa,KS Kansas,KY Kentucky,LA Louisiana,ME Maine,MD Maryland,'
  + 'MA Massachusetts,MI Michigan,MN Minnesota,MS Mississippi,MO Missouri,MT Montana,NE Nebraska,'
  + 'NV Nevada,NH New Hampshire,NJ New Jersey,NM New Mexico,NY New York,NC North Carolina,'
  + 'ND North Dakota,OH Ohio,OK Oklahoma,OR Oregon,PA Pennsylvania,RI Rhode Island,SC South Carolina,'
  + 'SD South Dakota,TN Tennessee,TX Texas,UT Utah,VT Vermont,VA Virginia,WA Washington,'
  + 'WV West Virginia,WI Wisconsin,WY Wyoming').split(',').map(s => [s.slice(0, 2), s.slice(3)]));
const MAX_SEGMENTS = 120;
const KEY_NAME = 'routewx.tomtom';

const cache = new Map();
let nextRouteTime = 0, currentPlan = null;

const pause = ms => new Promise(done => setTimeout(done, ms));
function tomtomKey() {
  try { return localStorage.getItem(KEY_NAME) || ''; } catch { return ''; }
}

class SourceError extends Error {
  constructor(message, status = 0) { super(message); this.status = status; }
}

async function getJson(service, url, ttlSeconds) {
  const kept = cache.get(url);
  if (kept && kept.until > Date.now()) return kept.data;
  let response, text;
  try {
    response = await fetch(url, {signal: AbortSignal.timeout(25000)});
    text = await response.text();
  } catch { throw new SourceError(`${service} could not be reached. Check your signal and try again.`); }
  let data = null;
  try { data = JSON.parse(text); } catch { /* handled below */ }
  if (!response.ok) {
    const reason = data?.reason || data?.message || data?.detail || '';
    throw new SourceError(`${service} returned HTTP ${response.status}. ${reason}`.trim(), response.status);
  }
  if (data == null) throw new SourceError(`${service} sent an unreadable reply.`);
  cache.set(url, {until: Date.now() + ttlSeconds * 1000, data});
  return data;
}

function tomtomError(error) {
  return [401, 403].includes(error.status) ? new SourceError('TomTom rejected the API key.') : error;
}

async function geocodeTomTom(query) {
  const url = `https://api.tomtom.com/search/2/search/${encodeURIComponent(query)}.json?`
    + new URLSearchParams({key: tomtomKey(), limit: 5, countrySet: 'US,CA,MX'});
  const data = await getJson('TomTom search', url, 3600);
  return data.results.map(r => ({
    name: [r.poi?.name, r.address.freeformAddress].filter(Boolean).join(', '),
    lat: r.position.lat, lon: r.position.lon}));
}

// "Bloomington, IN", "Bloomington Indiana" and "Bloomington" all need to work.
function splitCity(query) {
  const words = query.replace(/,\s*(USA?|United States)$/i, '').split(/[\s,]+/).filter(Boolean);
  for (const count of [3, 2, 1]) {
    if (words.length <= count) continue;
    const tail = words.slice(-count).join(' ').toLowerCase();
    const match = Object.entries(STATES).find(([short, long]) =>
      long.toLowerCase() === tail || short.toLowerCase() === tail);
    if (match) return {city: words.slice(0, -count).join(' '), state: match[1]};
  }
  return {city: query.trim(), state: null};
}

async function geocodeCity(query) {
  const {city, state} = splitCity(query);
  const url = 'https://geocoding-api.open-meteo.com/v1/search?'
    + new URLSearchParams({name: city, count: 50, language: 'en'});
  const data = await getJson('City search', url, 86400);
  return (data.results || []).filter(r => !state || r.admin1 === state).slice(0, 5).map(r => ({
    name: [r.name, r.admin2, r.admin1, r.country].filter(Boolean).join(', '),
    lat: r.latitude, lon: r.longitude}));
}

async function geocode(query) {
  const isStreet = /\d+\s+\S*[a-z]/i.test(query);
  let problem = null;
  if (tomtomKey()) {
    try {
      const found = await geocodeTomTom(query);
      if (found.length) return found;
    } catch (error) {
      problem = error instanceof SourceError ? tomtomError(error)
        : new SourceError('TomTom search sent an unexpected reply.');
    }
  } else if (isStreet) {
    throw new SourceError('Street addresses need a TomTom key. Without one, use a city or ZIP code.');
  }
  // A city-only search would silently misplace a street address.
  if (isStreet) { if (problem) throw problem; return []; }
  const found = await geocodeCity(query);
  if (!found.length && problem) throw problem;
  return found;
}

// Fastest route, plus alternatives when there are no stops (an OSRM limit).
async function getRoutes(points) {
  const wait = nextRouteTime - Date.now();
  nextRouteTime = Math.max(Date.now(), nextRouteTime) + 1100;   // server allows one a second
  if (wait > 0) await pause(wait);
  const path = points.map(p => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`).join(';');
  const data = await getJson('Routing', `https://router.project-osrm.org/route/v1/driving/${path}?`
    + new URLSearchParams({steps: true, geometries: 'geojson', overview: false,
      alternatives: points.length === 2}), 3600);
  if (data.code !== 'Ok') throw new SourceError(`No driving route found. ${data.message || ''}`.trim());
  return data.routes;
}

// Give every point a value by interpolating TomTom's sparse progress by distance.
function spread(points, progress, field) {
  const values = Array(points.length).fill(progress[0][field]);
  for (let k = 1; k < progress.length; k++) {
    const a = progress[k - 1], b = progress[k], hops = [];
    for (let i = a.pointIndex; i < b.pointIndex; i++) hops.push(milesBetween(points[i], points[i + 1]));
    const length = sum(hops);
    let done = 0;
    hops.forEach((hop, i) => {
      done += hop;
      const share = length ? done / length : (i + 1) / hops.length;
      values[a.pointIndex + i + 1] = a[field] + (b[field] - a[field]) * share;
    });
  }
  return values;
}

function roadNames(sections, count) {
  const names = Array(count).fill('');
  for (const s of sections.filter(s => s.sectionType === 'IMPORTANT_ROAD_STRETCH')) {
    const name = (s.roadNumbers || []).map(n => n.text).join('; ') || s.streetName?.text || '';
    for (let i = s.startPointIndex; i <= Math.min(count - 1, s.endPointIndex); i++) names[i] ||= name;
  }
  return names;
}

// Reshape a TomTom route into the OSRM form the planner reads, plus traffic details.
function convertTomTom(route) {
  const legPoints = route.legs.map(leg => leg.points.map(p => [p.longitude, p.latitude]));
  const points = legPoints.flat(), progress = route.progress;
  if (progress[0].pointIndex !== 0 || progress.at(-1).pointIndex !== points.length - 1)
    throw new SourceError("TomTom's travel times did not line up with its route.");
  const seconds = spread(points, progress, 'travelTimeInSeconds');
  const meters = spread(points, progress, 'distanceInMeters');
  const sections = route.sections || [], roads = roadNames(sections, points.length);
  let start = 0;
  const legs = legPoints.map(leg => {
    const steps = leg.slice(1).map((_, n) => {
      const i = start + n;
      return {duration: seconds[i + 1] - seconds[i], distance: meters[i + 1] - meters[i],
        ref: roads[i], geometry: {coordinates: [points[i], points[i + 1]]}};
    });
    start += leg.length;
    return {steps, summary: ''};
  });
  const counts = {};
  for (const road of roads.filter(Boolean)) counts[road] = (counts[road] || 0) + 1;
  legs[0].summary = Object.keys(counts).sort((a, b) => counts[b] - counts[a]).slice(0, 2)
    .map(r => r.split(';')[0]).join(', ');
  const slowdowns = sections.filter(s => s.sectionType === 'TRAFFIC').map(s => ({
    kind: s.simpleCategory || 'OTHER', delay: s.delayInSeconds || 0,
    mile: meters[s.startPointIndex] / 1609.344,
    lat: points[s.startPointIndex][1], lon: points[s.startPointIndex][0]}));
  return {legs, duration: route.summary.travelTimeInSeconds,
    traffic: {delay: route.summary.trafficDelayInSeconds, slowdowns}};
}

// Routes timed with current traffic, for a departure right now.
async function getLiveRoutes(points) {
  const path = points.map(p => `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`).join(':');
  const query = new URLSearchParams([['key', tomtomKey()], ['traffic', 'true'], ['departAt', 'now'],
    ['maxAlternatives', points.length === 2 ? 2 : 0], ['extendedRouteRepresentation', 'travelTime'],
    ['extendedRouteRepresentation', 'distance'], ['sectionType', 'traffic'],
    ['sectionType', 'importantRoadStretch']]);
  try {
    const data = await getJson('TomTom', `https://api.tomtom.com/routing/1/calculateRoute/${path}/json?${query}`, 60);
    return data.routes.map(convertTomTom);
  } catch (error) {
    if (error instanceof SourceError) throw tomtomError(error);
    throw new SourceError("TomTom's reply was not in the expected format.");
  }
}

// Hourly forecasts for all points, in batches that keep URLs short.
async function getForecasts(spots, lastNeeded) {
  const days = Math.min(16, Math.max(1, Math.ceil((lastNeeded - Date.now() / 1000) / 86400) + 2));
  const results = [];
  for (let i = 0; i < spots.length; i += 80) {
    const batch = spots.slice(i, i + 80);
    const data = await getJson('Open-Meteo', 'https://api.open-meteo.com/v1/forecast?' + new URLSearchParams({
      latitude: batch.map(s => s.lat.toFixed(3)).join(), longitude: batch.map(s => s.lon.toFixed(3)).join(),
      hourly: HOURLY, timeformat: 'unixtime', timezone: 'GMT', past_days: 1, forecast_days: days}), 1800);
    const locations = Array.isArray(data) ? data : [data];
    if (locations.length !== batch.length)
      throw new SourceError('Open-Meteo returned the wrong number of locations.');
    results.push(...locations);
  }
  return results;
}

function parseAlert({properties: p}) {
  const stamp = text => {
    if (!text) return null;
    const time = Date.parse(text) / 1000;
    if (Number.isNaN(time)) throw Error('bad alert time');
    return time;
  };
  return {id: p.id, event: p.event, severity: p.severity, headline: p.headline || p.event,
    instruction: p.instruction || '', start: stamp(p.onset || p.effective), end: stamp(p.ends)};
}

async function alertsAt({lat, lon}) {
  try {
    const data = await getJson('Weather alerts',
      `https://api.weather.gov/alerts/active?point=${lat.toFixed(4)},${lon.toFixed(4)}`, 300);
    const alerts = data.features.filter(f => f.properties.status === 'Actual').map(parseAlert);
    return {status: 'ok', alerts: alerts.filter(a => !IGNORED_ALERTS.has(a.event))};
  } catch (error) {
    // NWS rejects points outside its area with a 400 or 404.
    return {status: [400, 404].includes(error.status) ? 'uncovered' : 'failed', alerts: []};
  }
}

async function getAlerts(spots) {
  const results = Array(spots.length);
  let next = 0;
  const worker = async () => {
    while (next < spots.length) { const i = next++; results[i] = await alertsAt(spots[i]); }
  };
  await Promise.all(Array.from({length: 6}, worker));
  return results;
}

// Leave now still works without traffic, but says so.
async function findRoutes(points, live) {
  if (!live) return {raw: await getRoutes(points), traffic: null};
  if (!tomtomKey()) return {raw: await getRoutes(points), traffic: 'No TomTom key is set.'};
  try { return {raw: await getLiveRoutes(points), traffic: 'live'}; }
  catch (error) { return {raw: await getRoutes(points), traffic: error.message}; }
}

// Cut raw routes into timed segments, before any weather is attached.
function measureRoutes(raw, points, slowdown) {
  const dwell = points.slice(1, -1).map(p => p.dwell);
  return raw.map(route => {
    const driving = route.duration * slowdown;
    const interval = Math.max(15, driving / 60 / (MAX_SEGMENTS - route.legs.length));
    const {segments, total, miles} = buildSegments(route, dwell, slowdown, interval);
    if (!segments.length) throw Error('The start and destination are the same place.');
    return {name: route.legs.map(l => l.summary).filter(Boolean).join('; ') || 'Route', segments,
      drive_seconds: driving, total_seconds: total, miles, traffic: route.traffic || null};
  });
}

// Fetch the forecast and alerts at every segment. Nothing changes if the forecast fails.
async function attachWeather(segments, lastNeeded) {
  const [raw, alerts] = await Promise.all([getForecasts(segments, lastNeeded), getAlerts(segments)]);
  const forecasts = raw.map(parseForecast), status = {ok: 0, uncovered: 0, failed: 0};
  segments.forEach((seg, i) => {
    seg.forecast = forecasts[i];
    // A failed check must not erase an alert that is already known.
    if (alerts[i].status !== 'failed' || !seg.alerts) seg.alerts = alerts[i].alerts;
    status[alerts[i].status]++;
  });
  return status;
}

async function prepareRoutes(points, departures, slowdown, live) {
  const {raw, traffic} = await findRoutes(points, live);
  // Measured traffic replaces the user's allowance.
  const routes = measureRoutes(raw, points, traffic === 'live' ? 1 : slowdown);
  const last = departures.at(-1) + Math.max(...routes.map(r => r.total_seconds));
  const alertStatus = await attachWeather(routes.flatMap(r => r.segments), last);
  return {routes, alertStatus, traffic};
}

function scorePlan(config) {
  const p = currentPlan, {table, ranked} = optimize(p.routes, p.departures, config, p.arriveBy);
  return {alert_status: p.alertStatus, now: p.now, live: p.live, traffic_status: p.traffic,
    routes: p.routes.map(({segments, ...route}, i) => ({...route, options: table[i]})),
    best: distinctWindows(ranked)};
}

async function planTrip(body) {
  const config = mergeConfig(body.config), now = Date.now() / 1000, live = body.live;
  for (const p of body.points)
    if (!(Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180)) throw Error('Those coordinates are not valid.');
  if (!(body.delay_percent >= 0 && body.delay_percent <= 200))
    throw Error('Extra drive time must be between 0 and 200 percent.');
  if (body.points.some(p => !(p.dwell >= 0 && p.dwell <= 1440)))
    throw Error('Stop minutes must be between 0 and 1440.');
  const start = live ? now : body.start, step = body.step_minutes * 60;
  if (!(start > now - 3600)) throw Error('Choose a valid earliest departure that is not in the past.');
  if (start > now + 16 * 86400) throw Error('Forecasts only reach 16 days ahead.');
  const slots = live ? 1 : Math.floor(body.window_hours * 3600 / step) + 1;
  const departures = Array.from({length: slots}, (_, i) => start + i * step);
  const prepared = await prepareRoutes(body.points, departures, 1 + body.delay_percent / 100, live);
  currentPlan = {...prepared, departures, live, now, arriveBy: live ? null : body.arrive_by};
  return scorePlan(config);
}

function tripDetail(body) {
  const segments = currentPlan.routes[body.route].segments;
  const result = evaluate(segments, body.departure, mergeConfig(body.config), true);
  result.rows.forEach((row, i) => {
    const {line, lat, lon, road, mile} = segments[i];
    Object.assign(row, {line, lat, lon, road, mile});
  });
  const used = new Set(result.rows.flatMap(row => row.alerts || []));
  const known = new Map(segments.flatMap(s => s.alerts).map(a => [a.id, a]));
  result.alerts = [...used].sort().map(id => known.get(id));
  return result;
}
