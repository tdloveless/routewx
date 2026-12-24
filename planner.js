// Route timing, hazard scoring and departure optimization. Pure logic, no network.
// This is a port of planner.py from the Mac version and must give the same scores.
'use strict';
const [CLEAR, CAUTION, BAD, SEVERE] = [0, 1, 2, 3];
const THUNDER_CODES = {95: BAD, 96: SEVERE, 99: SEVERE};
const FREEZING_CODES = {56: BAD, 57: SEVERE, 66: SEVERE, 67: SEVERE};
const ALERT_LEVELS = {Extreme: SEVERE, Severe: SEVERE, Moderate: BAD};
const REQUIRED = ['temp', 'precip', 'rain', 'snow', 'gust', 'code'];
const REFREEZE_HOURS = 6;
const WET_INCHES = 0.005;

// Each hazard has [caution, bad, severe] limits and a weight.
// These are starting values to tune, not an engineering or safety standard.
const DEFAULT_CONFIG = {
  rain: {limits: [0.10, 0.30, 0.60], weight: 1},       // in/h
  snow: {limits: [0.10, 0.50, 1.00], weight: 1.5},     // in/h
  ice: {limits: [35, 32, 28], weight: 2},              // deg F while precipitating
  gust: {limits: [35, 46, 58], weight: 1},             // mph
  visibility: {limits: [3, 1, 0.25], weight: 1},       // miles
  thunder: {weight: 1},
  alert: {weight: 2},
  night: {weight: 0},
  level_points: [0, 1, 4, 12],   // points per minute at each level
  drive_minute_points: 1,        // cost of a minute longer than the fastest route
  wait_hour_points: 0,           // cost of leaving an hour later
};

const radians = degrees => degrees * Math.PI / 180;
const sum = values => values.reduce((a, b) => a + b, 0);

// Halves go to the even number, matching the Python version.
function roundEven(x) {
  const low = Math.floor(x), rest = x - low;
  return rest === 0.5 ? low + (low % 2 === 0 ? 0 : 1) : Math.round(x);
}

// Great-circle miles between [lon, lat] pairs.
function milesBetween(a, b) {
  const lat1 = radians(a[1]), lat2 = radians(b[1]), dLon = radians(b[0]) - radians(a[0]);
  const h = Math.sin((lat2 - lat1) / 2) ** 2
    + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Flatten a leg to [seconds, miles, lon, lat, road], constant speed within a step.
function legVertices(leg, slowdown) {
  const vertices = [];
  let clock = 0, odometer = 0;
  for (const step of leg.steps) {
    const coords = step.geometry.coordinates;
    const hops = coords.slice(1).map((point, i) => milesBetween(coords[i], point));
    const length = sum(hops), road = step.ref || step.name || '';
    if (!vertices.length) vertices.push([0, 0, ...coords[0], road]);
    if (!length) { clock += step.duration * slowdown; continue; }
    const stepMiles = step.distance / 1609.344;
    let done = 0;
    hops.forEach((hop, i) => {
      done += hop;
      vertices.push([clock + step.duration * slowdown * done / length,
        odometer + stepMiles * done / length, ...coords[i + 1], road]);
    });
    clock += step.duration * slowdown;
    odometer += stepMiles;
  }
  return {vertices, duration: clock, miles: odometer};
}

function atTime(vertices, when) {
  for (let i = 1; i < vertices.length; i++) {
    const a = vertices[i - 1], b = vertices[i];
    if (when <= b[0]) {
      const f = b[0] > a[0] ? (when - a[0]) / (b[0] - a[0]) : 1;
      return [when, ...[1, 2, 3].map(k => a[k] + f * (b[k] - a[k])), b[4]];
    }
  }
  return [when, ...vertices.at(-1).slice(1)];
}

// Keep the map fast: drop interior points but never the ends.
function thin(points, limit = 200) {
  if (points.length <= limit) return points;
  const stride = (points.length - 1) / (limit - 1);
  return Array.from({length: limit}, (_, i) => points[roundEven(i * stride)]);
}

// Cut a route into equal-time segments, each sampled at its midpoint in time.
function buildSegments(route, dwellMinutes = [], slowdown = 1, intervalMinutes = 15) {
  const segments = [];
  let clock = 0, odometer = 0;
  route.legs.forEach((leg, number) => {
    if (number) clock += dwellMinutes[number - 1] * 60;
    const {vertices, duration, miles} = legVertices(leg, slowdown);
    const count = duration ? Math.max(1, Math.ceil(duration / (intervalMinutes * 60))) : 0;
    for (let i = 0; i < count; i++) {
      const start = duration * i / count, end = duration * (i + 1) / count;
      const [first, middle, last] = [start, (start + end) / 2, end].map(t => atTime(vertices, t));
      const inside = vertices.filter(v => start < v[0] && v[0] < end).map(v => v.slice(2, 4));
      const line = thin([first.slice(2, 4), ...inside, last.slice(2, 4)]);
      segments.push({
        start: clock + start, end: clock + end, mid: clock + (start + end) / 2,
        mile: odometer + middle[1], lon: middle[2], lat: middle[3], road: middle[4], leg: number,
        line: line.map(([lon, lat]) => [+lat.toFixed(5), +lon.toFixed(5)]),
      });
    }
    clock += duration;
    odometer += miles;
  });
  return {segments, total: clock, miles: odometer};
}

// Convert one Open-Meteo location (metric) to US units.
function parseForecast(location) {
  const hourly = location.hourly;
  const series = (name, factor = 1, offset = 0) =>
    hourly[name].map(v => v == null ? null : v * factor + offset);
  const showers = series('showers', 1 / 25.4);
  return {
    start: hourly.time[0], count: hourly.time.length,
    temp: series('temperature_2m', 1.8, 32), precip: series('precipitation', 1 / 25.4),
    rain: series('rain', 1 / 25.4).map((r, i) => r == null || showers[i] == null ? null : r + showers[i]),
    snow: series('snowfall', 1 / 2.54), gust: series('wind_gusts_10m', 1 / 1.609344),
    visibility: series('visibility', 1 / 1609.344), code: hourly.weather_code,
    is_day: hourly.is_day, chance: hourly.precipitation_probability,
  };
}

// Weather at a time, or null if required data are missing.
function conditionsAt(forecast, when) {
  const position = (when - forecast.start) / 3600, i = Math.floor(position);
  if (i < 0 || i + 1 >= forecast.count) return null;
  if (REQUIRED.some(k => forecast[k][i] == null || forecast[k][i + 1] == null)) return null;
  const f = position - i, near = i + roundEven(f), temp = forecast.temp;
  const visibilities = forecast.visibility.slice(i, i + 2).filter(v => v != null);
  const earlier = forecast.precip.slice(Math.max(0, i + 1 - REFREEZE_HOURS), i + 1);
  // Sums and gusts are stamped at the END of their hour, so (i, i+1] is entry i+1.
  return {
    temp: temp[i] + f * (temp[i + 1] - temp[i]),
    precip: forecast.precip[i + 1], rain: forecast.rain[i + 1], snow: forecast.snow[i + 1],
    gust: forecast.gust[i + 1], chance: forecast.chance[i + 1] ?? null,
    visibility: visibilities.length ? Math.min(...visibilities) : null,
    code: forecast.code[near], codes: forecast.code.slice(i, i + 2),
    is_day: forecast.is_day[near], recent_wet: earlier.some(p => (p || 0) >= WET_INCHES),
  };
}

const rising = (value, limits) => limits.filter(limit => value >= limit).length;
const falling = (value, limits) => limits.filter(limit => value <= limit).length;
const worstCode = (codes, table) => Math.max(...codes.map(c => table[c] ?? CLEAR));

// Proxy from air temperature and moisture; there is no pavement data.
function iceLevel(weather, limits) {
  const level = worstCode(weather.codes, FREEZING_CODES);
  if (weather.precip >= WET_INCHES) return Math.max(level, falling(weather.temp, limits));
  if (weather.recent_wet && weather.temp <= 32) return Math.max(level, BAD);
  return level;
}

// Alerts in force at a time. No stated end counts as still active.
const activeAlerts = (alerts, when) =>
  alerts.filter(a => a.start <= when && (a.end == null || when < a.end));

function hazardLevels(weather, alerts, config) {
  return {
    rain: rising(weather.rain, config.rain.limits),
    snow: rising(weather.snow, config.snow.limits),
    ice: iceLevel(weather, config.ice.limits),
    gust: rising(weather.gust, config.gust.limits),
    visibility: weather.visibility == null ? CLEAR
      : falling(weather.visibility, config.visibility.limits),
    thunder: worstCode(weather.codes, THUNDER_CODES),
    alert: Math.max(CLEAR, ...alerts.map(a => ALERT_LEVELS[a.severity] ?? CAUTION)),
    night: weather.is_day ? CLEAR : CAUTION,
  };
}

// Score one departure. Missing forecasts are reported, never treated as clear.
function evaluate(segments, departure, config, detail = false) {
  let points = 0, worst = CLEAR, missing = 0;
  const rows = [], byHazard = {};
  for (const seg of segments) {
    const when = departure + seg.mid, weather = conditionsAt(seg.forecast, when);
    if (!weather) { missing++; rows.push({level: null, time: when}); continue; }
    const alerts = activeAlerts(seg.alerts, when);
    const levels = hazardLevels(weather, alerts, config);
    const minutes = (seg.end - seg.start) / 60;
    let level = CLEAR;
    for (const [name, value] of Object.entries(levels)) {
      const cost = config.level_points[value] * config[name].weight * minutes;
      if (cost) { byHazard[name] = (byHazard[name] || 0) + cost; points += cost; }
      // A hazard the user weighted to zero should not color the map either.
      if (config[name].weight) level = Math.max(level, value);
    }
    worst = Math.max(worst, level);
    if (detail) rows.push({level, time: when, levels, weather, alerts: alerts.map(a => a.id)});
  }
  const result = {departure, arrival: departure + segments.at(-1).end, points, worst, missing,
    by_hazard: byHazard};
  if (detail) result.rows = rows;
  return result;
}

// Score every route and departure; return options per route and ranked valid options.
function optimize(routes, departures, config, arriveBy = null) {
  const fastest = Math.min(...routes.map(r => r.drive_seconds)), ranked = [];
  const table = routes.map((route, index) => {
    const extra = (route.drive_seconds - fastest) / 60 * config.drive_minute_points;
    return departures.map(departure => {
      const option = evaluate(route.segments, departure, config);
      const wait = (departure - departures[0]) / 3600 * config.wait_hour_points;
      option.score = Math.round((option.points + extra + wait) * 10) / 10;
      option.late = arriveBy != null && option.arrival > arriveBy;
      option.route = index;
      if (!option.missing && !option.late) ranked.push(option);
      return option;
    });
  });
  ranked.sort((a, b) => a.score - b.score || a.departure - b.departure || a.route - b.route);
  return {table, ranked};
}

// Best options at least a gap apart, so the list is not three adjacent slots.
function distinctWindows(ranked, count = 3, gapSeconds = 7200) {
  const chosen = [];
  for (const option of ranked) {
    if (chosen.every(c => Math.abs(option.departure - c.departure) >= gapSeconds)) chosen.push(option);
    if (chosen.length === count) break;
  }
  return chosen;
}

// Overlay user settings on defaults, rejecting anything malformed.
function mergeConfig(custom) {
  const number = value => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
      throw Error('Settings must be zero or positive numbers.');
    return value;
  };
  const ordered = (values, sign) => values.every((v, i) => !i || sign * (v - values[i - 1]) >= 0);
  const merged = {};
  for (const [key, standard] of Object.entries(DEFAULT_CONFIG)) {
    const given = custom?.[key] ?? standard;
    if (Array.isArray(standard)) {
      merged[key] = given.map(number);
      if (given.length !== standard.length || !ordered(given, 1))
        throw Error('Level points must increase from clear to severe.');
    } else if (typeof standard === 'object') {
      merged[key] = {weight: number(given.weight ?? standard.weight)};
      if (!standard.limits) continue;
      const limits = (given.limits ?? standard.limits).map(number);
      if (limits.length !== 3 || !ordered(limits, standard.limits[0] > standard.limits[2] ? -1 : 1))
        throw Error(`The ${key} limits must run in order from caution to severe.`);
      merged[key].limits = limits;
    } else merged[key] = number(given);
  }
  return merged;
}
