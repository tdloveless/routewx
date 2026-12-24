// Drive mode: follows the phone along a planned route and shows the hazards ahead.
'use strict';
const OFF_ROUTE_MILES = 0.25;
const REFRESH_SECONDS = 15 * 60;
const REROUTE_GAP_SECONDS = 60;
const POOR_FIX_METERS = 300;
const TRIP_NAME = 'routewx.drive';
const HAZARD_WORDS = {rain: 'Rain', snow: 'Snow', ice: 'Ice risk', gust: 'Gusts',
  visibility: 'Low visibility', thunder: 'Thunderstorms', night: 'Darkness'};

// ---- Pure logic ----

// One line for the whole route, with drive time and miles at every point.
function buildTrack(route) {
  const points = [];
  let mile = 0;
  for (const seg of route.segments) {
    const hops = seg.line.map((p, i) => i ? milesBetween([seg.line[i - 1][1], seg.line[i - 1][0]], [p[1], p[0]]) : 0);
    const length = sum(hops);
    let done = 0;
    seg.line.forEach(([lat, lon], i) => {
      done += hops[i];
      const share = length ? done / length : i / (seg.line.length - 1);
      points.push({lat, lon, time: seg.start + share * (seg.end - seg.start), mile: mile + done});
    });
    mile += length;
  }
  // Straight lines between points run slightly short of the road distance.
  const scale = mile ? route.miles / mile : 1;
  for (const p of points) p.mile *= scale;
  return points;
}

// Closest place on the track between two mileposts; the earlier one wins a near tie.
function nearestOnTrack(track, here, fromMile = -Infinity, toMile = Infinity) {
  const perLat = 69.09, perLon = perLat * Math.cos(radians(here.lat));
  let best = null;
  for (let i = 1; i < track.length; i++) {
    const a = track[i - 1], b = track[i];
    if (b.mile < fromMile || a.mile > toMile) continue;
    const ax = (a.lon - here.lon) * perLon, ay = (a.lat - here.lat) * perLat;
    const dx = (b.lon - a.lon) * perLon, dy = (b.lat - a.lat) * perLat, size = dx * dx + dy * dy;
    const f = size ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / size)) : 0;
    const away = Math.hypot(ax + f * dx, ay + f * dy);
    if (!best || away < best.away - 0.02)
      best = {away, time: a.time + f * (b.time - a.time), mile: a.mile + f * (b.mile - a.mile)};
  }
  return best;
}

// Look just ahead first, so a route that crosses itself doesn't skip forward.
function locateOnTrack(track, here, lastMile, allowance = 0) {
  const limit = OFF_ROUTE_MILES + allowance;
  const near = nearestOnTrack(track, here, lastMile - 0.3, lastMile + 3);
  if (near && near.away <= limit) return near;
  const ahead = nearestOnTrack(track, here, lastMile - 0.3);
  return ahead && ahead.away <= limit ? ahead : null;
}

// True when a fresh route follows the one being driven.
function followsTrack(candidate, track, fromMile) {
  const left = track.at(-1).mile - fromMile, length = candidate.at(-1).mile;
  if (Math.abs(length - left) > Math.max(1, left * 0.05)) return false;
  const samples = Array.from({length: 40}, (_, i) => candidate[Math.floor(i * (candidate.length - 1) / 39)]);
  const close = samples.filter(p => (nearestOnTrack(track, p, fromMile - 0.5)?.away ?? 99) < 0.3).length;
  return close >= 38;
}

function describeRow(row, seg, config) {
  if (row.level == null) return 'No forecast';
  if (!row.level) return '';
  const names = Object.entries(row.levels).filter(([k, v]) => v === row.level && config[k].weight).map(([k]) => k);
  if (names.includes('alert')) {
    const active = seg.alerts.filter(a => row.alerts.includes(a.id));
    const top = active.find(a => (ALERT_LEVELS[a.severity] ?? CAUTION) === row.level);
    if (top) return top.event;
  }
  return names.map(k => HAZARD_WORDS[k]).filter(Boolean).join(' and ');
}

// Conditions now, the next hazard, and the first worse one beyond it.
function lookAhead(route, track, progress, now, config) {
  const left = route.segments.filter(s => s.end > progress.time);
  const total = track.at(-1), arrival = now + total.time - progress.time;
  const miles = Math.max(0, total.mile - progress.mile);
  if (!left.length) return {arrival: now, miles, now: null, next: null, worse: null, missing: 0};
  const departure = now - progress.time;
  const rows = evaluate(left, departure, config, true).rows;
  // The current segment is judged at this moment, not at its midpoint.
  const current = {...left[0], start: progress.time, mid: Math.max(progress.time, left[0].start)};
  rows[0] = evaluate([current], departure, config, true).rows[0];
  const spans = [];
  rows.forEach((row, i) => {
    const seg = left[i], text = describeRow(row, seg, config), last = spans.at(-1);
    if (last && last.level === row.level && last.text === text) { last.end = seg.end; return; }
    const start = Math.max(seg.start, progress.time);
    spans.push({level: row.level, text, end: seg.end, time: departure + start,
      miles: mileAt(track, start) - progress.mile});
  });
  spans[0].length = mileAt(track, spans[0].end) - progress.mile;
  const next = spans.slice(1).find(s => s.level) || null;
  const worse = next && spans.slice(1).filter(s => s.level > next.level).sort((a, b) => b.level - a.level || a.time - b.time)[0] || null;
  return {arrival, miles, now: spans[0], next, worse, missing: rows.filter(r => r.level == null).length};
}

function mileAt(track, time) {
  const i = track.findIndex(p => p.time >= time);
  if (i < 0) return track.at(-1).mile;
  if (!i) return track[0].mile;
  const a = track[i - 1], b = track[i];
  return b.time > a.time ? a.mile + (time - a.time) / (b.time - a.time) * (b.mile - a.mile) : b.mile;
}

// ---- Running a drive ----

let trip = null;
const seconds = () => Date.now() / 1000;

function newTrip(points, name, delayPercent) {
  return {points, name, delayPercent, route: null, track: null, progress: {time: 0, mile: 0}, fix: null,
    strays: 0, straySince: 0, stopSince: 0, busy: false, follow: true, weatherAt: 0, trafficAt: 0,
    lastTry: 0, lastReroute: 0, alertGaps: 0, problem: '', trafficNote: '', watch: null, timer: null, lock: null, done: false};
}

function useRoute(route) {
  trip.route = route;
  trip.track = buildTrack(route);
  trip.progress = {time: 0, mile: 0};
  trip.strays = trip.stopSince = 0;
  drawDriveRoute();
}

function onFix(position) {
  const c = position.coords, now = seconds();
  if (!trip || trip.done) return;
  trip.fix = {lat: c.latitude, lon: c.longitude, accuracy: c.accuracy, at: now};
  trip.locationProblem = '';
  drawPosition();
  if (c.accuracy > POOR_FIX_METERS) {
    trip.locationProblem = 'Location is too vague to follow the route. Check that Precise Location is on.';
  } else if (!trip.route) {
    updateDrive(true);
  } else {
    followFix(now);
  }
  showDrive();
}

function followFix(now) {
  const found = locateOnTrack(trip.track, trip.fix, trip.progress.mile, trip.fix.accuracy / 1609.344);
  if (!found) {
    if (!trip.strays++) trip.straySince = now;
    // Several fixes in a row, so one bad reading doesn't trigger a new route.
    if (trip.strays >= 3 && now - trip.straySince >= 10 && now - trip.lastReroute >= REROUTE_GAP_SECONDS)
      updateDrive(true);
    return;
  }
  trip.strays = 0;
  trip.progress = {time: found.time, mile: Math.max(found.mile, trip.progress.mile - 0.3)};
  passStops(now);
  if (trip.track.at(-1).mile - trip.progress.mile < 0.2) finishDrive();
}

// Drop stops already reached, and while parked at one count the wait already served.
function passStops(now) {
  const {segments} = trip.route, lastLeg = segments.at(-1).leg;
  const i = segments.findIndex((s, k) => k && s.leg !== segments[k - 1].leg
    && Math.abs(mileAt(trip.track, segments[k - 1].end) - trip.progress.mile) < 0.3);
  const leg = i > 0 ? segments[i - 1].leg + 1 : (segments.find(s => s.end > trip.progress.time) || segments.at(-1)).leg;
  const left = lastLeg - leg + 1;
  if (left < trip.points.length) { trip.points = trip.points.slice(-left); saveTrip(); }
  if (i < 0) { trip.stopSince = 0; return; }
  if (!trip.stopSince) trip.stopSince = now;
  const arrived = segments[i - 1].end;
  if (trip.progress.time < segments[i].start)
    trip.progress.time = Math.min(segments[i].start, arrived + now - trip.stopSince);
}

// Refresh weather, alerts and traffic; with reroute, start over from here.
async function updateDrive(reroute = false) {
  const mine = trip, now = seconds();
  if (mine.busy || !mine.fix) return;
  mine.busy = true;
  mine.lastTry = now;
  if (reroute) mine.lastReroute = now;
  showDrive();
  const points = [{lat: mine.fix.lat, lon: mine.fix.lon, dwell: 0}, ...mine.points];
  const slowdown = 1 + mine.delayPercent / 100;
  try {
    let fresh = null, traffic = null, trafficProblem = '';
    if (reroute) {
      const found = await findRoutes(points, true);
      traffic = found.traffic;
      fresh = measureRoutes(found.raw, points, traffic === 'live' ? 1 : slowdown)[0];
    } else if (tomtomKey()) {
      try {
        const options = measureRoutes(await getLiveRoutes(points), points, 1);
        fresh = options.find(r => followsTrack(buildTrack(r), mine.track, mine.progress.mile)) || null;
        if (fresh) traffic = 'live';
        else trafficProblem = 'Traffic could not be updated for this exact route.';
      } catch (error) { trafficProblem = error.message; }
    }
    const route = fresh || mine.route;
    const ahead = fresh ? route.segments : route.segments.filter(s => s.end > mine.progress.time);
    const status = await attachWeather(ahead, seconds() + route.total_seconds + 7200);
    if (trip !== mine) return;
    if (fresh) useRoute(fresh);
    mine.weatherAt = seconds();
    if (traffic === 'live') mine.trafficAt = seconds();
    mine.alertGaps = status.failed;
    mine.problem = '';
    mine.trafficNote = trafficProblem;
    mine.coloredAt = 0;
  } catch (error) {
    if (trip === mine) mine.problem = error.message;
  } finally {
    mine.busy = false;
    if (trip === mine) showDrive();
  }
}

function tick() {
  if (!trip || trip.done) return;
  const now = seconds();
  const wait = trip.problem ? 120 : REFRESH_SECONDS;
  if (trip.route) passStops(now);
  if (!trip.route || trip.strays >= 3) {
    if (now - trip.lastTry >= REROUTE_GAP_SECONDS) updateDrive(true);
  } else if (now - Math.max(trip.weatherAt, trip.lastTry) >= wait) updateDrive();
  showDrive();
}

function startDrive(route, points, name, delayPercent, planned) {
  trip = newTrip(points, name, delayPercent);
  if (route) {
    useRoute(route);
    // An optimizer plan has no traffic, so it is refreshed at the first fix.
    trip.weatherAt = trip.lastTry = planned.live ? planned.now : 0;
    if (route.traffic) trip.trafficAt = planned.now;
    trip.alertGaps = planned.alert_status.failed;
  }
  saveTrip();
  document.body.classList.add('driving');
  window.scrollTo(0, 0);
  if (map) { map.invalidateSize(); map.on('dragstart', stopFollowing); }
  watchPosition();
  trip.timer = setInterval(tick, 5000);
  keepAwake();
  showDrive();
}

function watchPosition() {
  if (!navigator.geolocation) { trip.locationProblem = 'This browser has no location service.'; return; }
  if (trip.watch != null) navigator.geolocation.clearWatch(trip.watch);
  trip.watch = navigator.geolocation.watchPosition(onFix, error => {
    if (!trip) return;
    trip.locationProblem = error.code === 1
      ? 'Location is turned off for RouteWx. Pull over and allow it in Settings.' : 'Waiting for a location signal.';
    showDrive();
  }, {enableHighAccuracy: true, maximumAge: 2000, timeout: 30000});
}

async function keepAwake() {
  const mine = trip;
  if (!mine || mine.done || document.visibilityState !== 'visible') return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (trip !== mine || mine.done) { lock.release(); return; }
    mine.lock = lock;
    mine.awake = true;
    lock.addEventListener('release', () => { mine.awake = false; });
  } catch { mine.awake = false; }
  showDrive();
}

// iOS pauses the page while another app is open, so catch up on return.
function onReturn() {
  if (!trip || trip.done || document.visibilityState !== 'visible') return;
  watchPosition();
  keepAwake();
  tick();
}

function release() {
  if (trip.watch != null) navigator.geolocation.clearWatch(trip.watch);
  clearInterval(trip.timer);
  trip.lock?.release().catch(() => {});
  forgetTrip();
}

function finishDrive() { trip.done = true; release(); }

function endDrive() {
  if (!trip.done) release();
  trip = null;
  document.body.classList.remove('driving');
  if (map) { map.off('dragstart', stopFollowing); driveLayer.clearLayers(); marker = null; map.invalidateSize(); }
  if (plan) show(true); else if (map) layer.clearLayers();
}

// Lets a drive be resumed if iOS closes the page.
function saveTrip() {
  store.set(TRIP_NAME, {points: trip.points, name: trip.name, delayPercent: trip.delayPercent, at: seconds()});
}
function forgetTrip() { try { localStorage.removeItem(TRIP_NAME); } catch { /* nothing stored */ } }
function savedTrip() {
  const saved = store.get(TRIP_NAME);
  return saved?.points?.length && seconds() - saved.at < 12 * 3600 ? saved : null;
}

// ---- Screen ----

let driveLayer = null, marker = null;

function drawDriveRoute() {
  if (!map) return;
  driveLayer ||= L.layerGroup().addTo(map);
  driveLayer.clearLayers();
  layer.clearLayers();
  marker = null;
  colorRoute();
  drawPosition();
}

function colorRoute() {
  if (!map || !trip.route) return;
  layer.clearLayers();
  const rows = evaluate(trip.route.segments, seconds() - trip.progress.time, config, true).rows;
  trip.route.segments.forEach((s, i) => {
    const passed = s.end <= trip.progress.time, level = rows[i].level;
    L.polyline(s.line, {color: '#222', weight: 10, opacity: passed ? 0.2 : 0.65, interactive: false}).addTo(layer);
    if (!passed) L.polyline(s.line, {color: color(level), weight: 7, interactive: false,
      dashArray: level == null ? '4 8' : null}).addTo(layer);
  });
  L.circleMarker(trip.route.segments.at(-1).line.at(-1),
    {radius: 8, color: '#111', fillColor: '#fff', fillOpacity: 1, weight: 3}).addTo(layer);
  marker?.bringToFront();
}

function drawPosition() {
  if (!map || !trip.fix) return;
  driveLayer ||= L.layerGroup().addTo(map);
  const here = [trip.fix.lat, trip.fix.lon];
  if (marker) marker.setLatLng(here);
  else marker = L.circleMarker(here, {radius: 10, color: '#fff', weight: 4, fillColor: '#1c5fb0', fillOpacity: 1}).addTo(driveLayer);
  if (trip.follow) map.setView(here, trip.zoomed ? map.getZoom() : 11, {animate: false});
  trip.zoomed = true;
}

function stopFollowing() { if (trip) { trip.follow = false; showDrive(); } }
function recenter() { trip.follow = true; drawPosition(); showDrive(); }

const distanceText = miles => miles < 1 ? 'less than 1 mi' : `${Math.round(miles)} mi`;
const hazardText = span => span.level == null ? 'No forecast' : `${MARK[span.level]} ${span.text}, ${LV[span.level]}`;

function driveStatus(now) {
  if (trip.locationProblem) return trip.locationProblem;
  if (!trip.fix) return 'Finding your position…';
  if (now - trip.fix.at > 30) return `Position last seen at ${clock(trip.fix.at)}. Distances may be wrong.`;
  if (!trip.route) return trip.busy ? 'Planning from here…' : trip.problem;
  if (trip.strays >= 3) return trip.busy ? 'Off the planned route. Checking a new one…'
    : `Off the planned route. ${trip.problem || 'A new one will be checked shortly.'}`;
  return trip.problem;
}

function showDrive() {
  if (!trip) return;
  const now = seconds(), set = (id, text) => { $(id).textContent = text; };
  $('drecenter').hidden = trip.follow || !map || trip.done;
  if (trip.done) {
    set('dnow', 'You have arrived'); $('dnow').style.borderColor = color(0);
    for (const id of ['dnext', 'dworse', 'deta', 'dstatus', 'dage']) set(id, '');
    set('dend', 'Close');
    return;
  }
  set('dend', 'End drive');
  set('dstatus', driveStatus(now));
  if (!trip.route) {
    set('dnow', trip.name ? `To ${trip.name}` : 'Drive mode');
    for (const id of ['dnext', 'dworse', 'deta', 'dage']) set(id, '');
    return;
  }
  const view = lookAhead(trip.route, trip.track, trip.progress, now, config);
  const {now: here, next, worse} = view;
  set('dnow', !here ? '' : here.level ? `Now: ${hazardText(here)} for ${distanceText(here.length)}`
    : here.level === 0 ? 'Now: ✓ OK' : 'Now: no forecast');
  $('dnow').style.borderColor = color(here ? here.level : null);
  // An unchecked stretch must never read as a safe one.
  const unsure = view.missing ? 'part of the forecast is missing' : trip.alertGaps ? 'not all alerts could be checked' : '';
  const spot = s => `${hazardText(s)}, in ${distanceText(s.miles)}, about ${clock(s.time)}`;
  set('dnext', next ? `Next: ${spot(next)}` : unsure ? `No hazards found ahead, but ${unsure}` : 'No hazards ahead above your limits');
  $('dnext').style.borderColor = color(next ? next.level : unsure ? null : 0);
  set('dworse', worse ? `Worse later: ${spot(worse)}` : '');
  $('dworse').style.borderColor = color(worse ? worse.level : 0);
  set('deta', `Arrive ${clock(view.arrival)} · ${distanceText(view.miles)} left`);
  const age = [trip.weatherAt ? `Weather checked ${clock(trip.weatherAt)}` : 'Updating weather…',
    trip.trafficAt ? `traffic ${clock(trip.trafficAt)}` : 'no live traffic'];
  if (trip.trafficNote) age.push(trip.trafficNote);
  if (view.missing) age.push('part of the forecast is missing');
  if (trip.alertGaps) age.push(`alerts could not be checked at ${trip.alertGaps} points`);
  if (trip.awake === false) age.push('the screen may turn off');
  set('dage', age.join(' · '));
  // Recolor about once a minute; the map doesn't need it on every fix.
  if (now - (trip.coloredAt || 0) > 60 && !trip.busy) { trip.coloredAt = now; colorRoute(); }
}
