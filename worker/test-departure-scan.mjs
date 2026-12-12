// Tests for the departure plan's wiring in worker.js: the five-minute
// scan, the market-wide push, and the Apple Maps client, all against a
// fake network. Nothing here can reach Supabase, Apple or a phone.
//
// Run it with:  node worker/test-departure-scan.mjs
//
// The Saturday this exists for: 2026-09-12, order 567ba3a6 (Pridwin Hotel,
// Shelter Island), window "As close to 3:30/4 PM as possible", 3h05m drive
// with a ferry, nobody told to leave. Every case below is a moment of that
// day replayed through the real code.

import assert from 'node:assert/strict';
import {
  runDeparturePlanScan, sendPushToMarket, resolveMarketRecipients, routeProvider, appleMapsJwt,
  appleDirectionsHasFerry, computeRoute, enqueuePush, runDayBeforeDepartureScan, departureCardStatusForMarket,
  departureCardWordsForMarket, runShiftStatusScan,
} from './worker.js';

let passed = 0;
const pass = (m) => { passed++; console.log('PASS: ' + m); };
const SB = 'https://example.invalid';
const ORDER_ID = '567ba3a6-7101-4eeb-bb74-4fd5069724cd';
const GARAGE = { lat: 40.586659, lng: -74.323824 };
const PRIDWIN = { lat: 41.0879, lng: -72.3593 };
const T = (iso) => Date.parse(iso);
const MIN = 60000;

// A throwaway P-256 key so the Apple token path signs for real.
async function fakeAppleKeyPem() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const der = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const b64 = Buffer.from(der).toString('base64').replace(/(.{64})/g, '$1\n');
  return '-----BEGIN PRIVATE KEY-----\n' + b64 + '\n-----END PRIVATE KEY-----\n';
}
const APPLE_ENV = { SUPABASE_URL: SB, SUPABASE_SERVICE_KEY: 'not-a-real-key', APPLE_MAPS_KEY_ID: 'ABCDEFGHIJ', APPLE_MAPS_TEAM_ID: 'TEAM123456', APPLE_MAPS_PRIVATE_KEY: await fakeAppleKeyPem() };
const NO_KEY_ENV = { SUPABASE_URL: SB, SUPABASE_SERVICE_KEY: 'not-a-real-key' };

const ROSTER = [
  { email: 'owner@example.invalid', name: 'Sidd', role: 'owner', market: 'ny', active: true },
  { email: 'ny.manager@example.invalid', name: 'Jayden Martin', role: 'manager', market: 'ny', active: true },
  { email: 'miami.manager@example.invalid', name: 'Mia', role: 'manager', market: 'miami', active: true },
  { email: 'crew@example.invalid', name: 'Hashim Nadir', role: 'team', market: 'ny', active: true },
  { email: 'vegas@example.invalid', name: 'Lian Alpuerto', role: 'team', market: 'vegas', active: true },
  { email: 'appreview@hamptonscoconuts.com', name: 'App Review', role: 'team', market: 'ny', active: true },
];
const TOKENS = { 'owner@example.invalid': 'owner-token', 'ny.manager@example.invalid': 'manager-token', 'miami.manager@example.invalid': 'miami-token', 'crew@example.invalid': 'crew-token', 'vegas@example.invalid': 'vegas-token' };

function pridwinOrder(extra = {}) {
  return {
    id: ORDER_ID, client_name: 'Abigail Canelle', venue: 'Pridwin Hotel', delivery_notes: 'Pridwin Hotel, Shelter Island, NY',
    delivery_at_utc: '2026-09-12T00:00:00+00:00', event_start_at: '2026-09-12T00:00:00+00:00', stage: 'paid_full', market: 'ny', coconuts_qty: 100,
    delivery_request: { date: '2026-09-12', window: 'As close to 3:30/4 PM as possible', status: 'confirmed', source: 'email', checked_at: '2026-09-06T19:29:22.762Z' },
    invoice_fulfillment: { read_status: 'complete', address: 'Pridwin Hotel, Shelter Island, NY, US', delivery_date: '2026-09-12' },
    ...extra,
  };
}
const plannedRow = (extra = {}) => ({
  order_id: ORDER_ID, plan_date: '2026-09-12', market: 'ny', state: 'planned', window_text: 'As close to 3:30/4 PM as possible',
  arrive_source: 'delivery_request', arrive_kind: 'range', arrive_at: '2026-09-12T19:30:00+00:00',
  origin_kind: 'garage', origin_lat: GARAGE.lat, origin_lng: GARAGE.lng, origin_label: 'NJ garage',
  dest_source: 'invoice', dest_address: 'Pridwin Hotel, Shelter Island, NY, US', dest_lat: PRIDWIN.lat, dest_lng: PRIDWIN.lng,
  drive_seconds: 11100, static_seconds: 10000, distance_meters: 186700, has_ferry: true, route_source: 'apple_maps', route_error: null,
  buffer_seconds: 3600, ferry_seconds: 1800, leave_by_at: '2026-09-12T14:55:00+00:00', eta_at: null,
  movement: 'nobody', pickup_seen_at: null, pickup_source: null, en_route_shift_id: null,
  silenced_at: null, silenced_by: null, ack_at: null, ack_by: null, ack_name: null,
  alerts: {}, computed_at: '2026-09-12T13:50:00+00:00', next_refresh_at: null, updated_at: '2026-09-12T13:50:00+00:00',
  ...extra,
});
// Thirteenth review (2026-12-12): the departure stamp also stops 10 minutes
// after the garage leave-by, so a scenario about a live stamp needs a leave-by
// near its tick. These two make a job whose leave-by is the given time (the
// email-source job here has an hour of cushion, a 3h05 drive and 30 minutes of
// ferry: it arrives 4h35 after leave-by, and the clock reads in New York
// summer time, UTC minus 4).
function arrivalForLeaveBy(leaveByIso) {
  const arriveMs = new Date(leaveByIso).getTime() + (4 * 60 + 35) * 60000;
  const ny = new Date(arriveMs - 4 * 3600000);
  const h = ny.getUTCHours(), m = ny.getUTCMinutes();
  return { arriveIso: new Date(arriveMs).toISOString(), text: `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}` };
}
function orderLeavingAt(leaveByIso, extra = {}) {
  const dr = { ...pridwinOrder().delivery_request, window: arrivalForLeaveBy(leaveByIso).text };
  return pridwinOrder({ delivery_request: dr, ...extra });
}
function rowLeavingAt(leaveByIso, extra = {}) {
  const a = arrivalForLeaveBy(leaveByIso);
  return plannedRow({ window_text: a.text, arrive_kind: 'exact', arrive_at: a.arriveIso, leave_by_at: new Date(leaveByIso).toISOString(), ...extra });
}
function reply(status, data = null) {
  return { ok: status >= 200 && status < 300, status, async json() { return data; }, async text() { return data == null ? '' : JSON.stringify(data); } };
}
// The fake world. `plans` is the order_departures table (by order id) and
// is mutated by the scan's upserts and PATCHes exactly as PostgREST would.
function harness(opts = {}) {
  const calls = [];
  const plans = new Map((opts.plans || []).map((p) => [p.order_id, { ...p }]));
  const shifts = opts.shifts || [];
  const points = opts.points || {};
  const tokens = opts.tokens || TOKENS;
  const apple = { tokenCalls: 0, geocode: 0, directions: 0, etas: 0 };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (urlValue, options = {}) => {
    const url = String(urlValue);
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url, method, body, headers: options.headers || {} });
    const u = new URL(url);
    if (u.origin === 'https://maps-api.apple.com') {
      if (u.pathname === '/v1/token') { apple.tokenCalls++; return reply(200, { accessToken: 'fake-access', expiresInSeconds: 1800 }); }
      // A Las Vegas address lands in Las Vegas; everything else is the Pridwin.
      const vegasQuery = /las vegas/i.test(u.searchParams.get('q') || '');
      const vegasDest = /^36\./.test(u.searchParams.get('destination') || u.searchParams.get('destinations') || '');
      if (u.pathname === '/v1/geocode') { apple.geocode++; return reply(200, { results: [vegasQuery ? { coordinate: { latitude: 36.1265, longitude: -115.1655 } } : { coordinate: { latitude: PRIDWIN.lat, longitude: PRIDWIN.lng } }] }); }
      if (u.pathname === '/v1/directions') {
        apple.directions++;
        if (vegasDest) return reply(200, { routes: [{ name: 'S Las Vegas Blvd', distanceMeters: 4000, durationSeconds: 700 }], steps: [{ instructions: 'Head north' }] });
        return reply(200, { routes: [{ name: 'I-495 E', distanceMeters: 186700, durationSeconds: 10000 }], steps: [{ instructions: 'Merge onto I-495 E' }, { instructions: 'Take the ferry to Shelter Island' }] });
      }
      if (u.pathname === '/v1/etas') {
        apple.etas++;
        if (vegasDest) return reply(200, { etas: [{ destination: { latitude: 36.1265, longitude: -115.1655 }, distanceMeters: 4000, expectedTravelTimeSeconds: 900, staticTravelTimeSeconds: 700, transportType: 'Automobile' }] });
        return reply(200, { etas: [{ destination: { latitude: PRIDWIN.lat, longitude: PRIDWIN.lng }, distanceMeters: 186700, expectedTravelTimeSeconds: 11100, staticTravelTimeSeconds: 10000, transportType: 'Automobile' }] });
      }
      return reply(404, {});
    }
    if (!url.startsWith(SB + '/rest/v1/')) throw new Error('unexpected offline fetch: ' + method + ' ' + url);
    const path = url.slice((SB + '/rest/v1/').length);
    if (method === 'GET' && path.startsWith('orders?')) {
      const m = /market=eq\.([a-z]+)/.exec(path);
      // Honour an id filter too, so the worker's by-id read is really proved.
      const idm = /id=eq\.([^&]+)/.exec(path);
      return reply(200, (opts.orders || [])
        .filter((o) => !m || String(o.market || 'ny') === m[1])
        .filter((o) => !idm || String(o.id) === decodeURIComponent(idm[1])));
    }
    if (method === 'GET' && path.startsWith('order_departures?')) {
      // opts.failDeparturesRead: the scan's plan read fails (eighth review).
      if (opts.failDeparturesRead && path.includes('plan_date=gte.')) return reply(503, { message: 'down' });
      let rows = [...plans.values()];
      const m = /market=eq\.([a-z]+)/.exec(path);
      if (m) rows = rows.filter((r) => r.market === m[1]);
      // Honour a state list and a single plan date too, and hand back only
      // the columns asked for (missing ones as null, like PostgREST), so a
      // reader that forgets a column it uses is caught (2026-12-07).
      const st = /state=in\.\(([^)]*)\)/.exec(path);
      if (st) rows = rows.filter((r) => st[1].split(',').includes(r.state));
      const pd = /plan_date=eq\.([0-9-]+)/.exec(path);
      if (pd) rows = rows.filter((r) => r.plan_date === pd[1]);
      const sel = /select=([^&]+)/.exec(path);
      if (sel && sel[1] !== '*') {
        const cols = decodeURIComponent(sel[1]).split(',');
        rows = rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c] === undefined ? null : r[c]])));
      }
      return reply(200, rows);
    }
    // Undecided coordinator times (042): `proposals` rows, all pending.
    if (method === 'GET' && path.startsWith('order_time_proposals?')) return reply(200, opts.proposals || []);
    if (method === 'GET' && path.startsWith('shifts?')) {
      // opts.failShiftsRead: the scan's open shifts read fails (eighth review).
      if (path.includes('clock_out_at=is.null')) return opts.failShiftsRead && path.includes('clock_in_lat') ? reply(503, { message: 'down' }) : reply(200, shifts);
      return reply(200, []);
    }
    if (method === 'GET' && path.startsWith('shift_locations?')) {
      const id = /shift_id=eq\.([^&]+)/.exec(path)[1];
      // opts.failTrail: shift ids whose GPS read fails this tick (seventh review).
      if ((opts.failTrail || []).includes(decodeURIComponent(id))) return reply(503, { message: 'down' });
      // opts.failLastPoint: only the one-point read with no time bound fails
      // (eighth review).
      if ((opts.failLastPoint || []).includes(decodeURIComponent(id)) && !path.includes('at=gte.')) return reply(503, { message: 'down' });
      // Newest first, the time bound and the row limit honoured (eighth
      // review), so the six hour trail and the one-point read differ.
      let pts = [...(points[id] || [])].sort((a, b) => T(b.at) - T(a.at));
      const gte = /at=gte\.([^&]+)/.exec(path);
      if (gte) pts = pts.filter((p) => T(p.at) >= T(decodeURIComponent(gte[1])));
      const lim = /limit=(\d+)/.exec(path);
      if (lim) pts = pts.slice(0, Number(lim[1]));
      return reply(200, pts);
    }
    if (method === 'GET' && path.startsWith('field_workers?')) return reply(200, ROSTER);
    // Live Activity update tokens: `laTokens` rows are { shift_id, email, token }.
    if (method === 'GET' && path.startsWith('live_activity_tokens?')) {
      const id = decodeURIComponent(/shift_id=eq\.([^&]+)/.exec(path)[1]);
      return reply(200, (opts.laTokens || []).filter((r) => r.shift_id === id).map((r) => ({ email: r.email, token: r.token })));
    }
    if (method === 'GET' && path.startsWith('push_tokens?')) {
      const list = decodeURIComponent(path.split('email=in.(')[1].split(')')[0]);
      const wanted = list.split(',').map((s) => s.replace(/"/g, '').trim().toLowerCase());
      return reply(200, wanted.filter((e) => tokens[e]).map((e) => ({ email: e, apns_token: tokens[e] })));
    }
    if (method === 'POST' && path.startsWith('order_departures?on_conflict=order_id')) {
      const merged = { ...(plans.get(body.order_id) || plannedRow({ state: 'pending', alerts: {} })), ...body };
      if (!plans.has(body.order_id)) { merged.alerts = {}; merged.pickup_seen_at = null; merged.pickup_source = null; merged.silenced_at = null; merged.ack_at = null; }
      plans.set(body.order_id, merged);
      return reply(201, [merged]);
    }
    if (method === 'PATCH' && path.startsWith('order_departures?order_id=eq.')) {
      const id = decodeURIComponent(/order_id=eq\.([^&]+)/.exec(path)[1]);
      const row = plans.get(id);
      if (!row) return reply(200, []);
      const guardAlerts = /alerts->>([a-z_0-9]+)=is\.null/.exec(path);
      // opts.failArrivedStamp: the arrival stamp write fails that many
      // times (a database blip), to prove the retry (2026-12-07).
      if (guardAlerts && guardAlerts[1] === 'arrived_at' && opts.failArrivedStamp > 0) { opts.failArrivedStamp--; return reply(503, { message: 'fake outage' }); }
      // opts.failPatch(path, body): fail a chosen write (a database blip),
      // to prove the scan errs on the safe side (sixth review).
      if (opts.failPatch && opts.failPatch(path, body)) return reply(503, { message: 'fake outage' });
      if (guardAlerts && row.alerts && row.alerts[guardAlerts[1]] !== undefined) return reply(200, []);
      if (path.includes('pickup_seen_at=is.null') && row.pickup_seen_at) return reply(200, []);
      // A compare-and-set on the old pickup value (fifth review follow-up).
      const eqPickup = /pickup_seen_at=eq\.([^&]+)/.exec(path);
      if (eqPickup && new Date(decodeURIComponent(eqPickup[1])).getTime() !== new Date(row.pickup_seen_at).getTime()) return reply(200, []);
      Object.assign(row, body);
      return reply(200, [row]);
    }
    if (method === 'POST' && path === 'push_queue') return reply(201, null);
    if (method === 'GET' && path.startsWith('push_queue?id=eq.')) return reply(200, []);
    throw new Error('unexpected offline fetch: ' + method + ' ' + url);
  };
  return {
    calls, plans, apple,
    queuePosts: () => calls.filter((c) => c.method === 'POST' && c.url === SB + '/rest/v1/push_queue').map((c) => c.body),
    patches: () => calls.filter((c) => c.method === 'PATCH'),
    upserts: () => calls.filter((c) => c.method === 'POST' && c.url.startsWith(SB + '/rest/v1/order_departures')).map((c) => c.body),
    restore: () => { globalThis.fetch = originalFetch; },
  };
}
const realNow = Date.now;
async function at(iso, fn) {
  Date.now = () => T(iso);
  try { return await fn(); } finally { Date.now = realNow; }
}
async function scanAt(iso, env, opts) {
  const h = harness(opts);
  try {
    const counts = await at(iso, () => runDeparturePlanScan(env));
    return { h, counts };
  } finally { h.restore(); }
}
const fresh = (p, nowIso, minAgo) => ({ ...p, at: new Date(T(nowIso) - minAgo * MIN).toISOString() });
const crewShift = { id: 's-crew', worker_name: 'Hashim Nadir', worker_email: 'crew@example.invalid', market: 'ny', clock_in_at: '2026-09-12T16:12:00Z', clock_in_lat: GARAGE.lat + 0.0009, clock_in_lng: GARAGE.lng };

// ── 1. Saturday 9:55 AM: the first plan and the heads-up ────────────
{
  const { h, counts } = await scanAt('2026-09-12T13:55:00Z', APPLE_ENV, { orders: [pridwinOrder()] });
  assert.equal(h.apple.tokenCalls, 1); assert.equal(h.apple.geocode, 1); assert.equal(h.apple.directions, 1); assert.equal(h.apple.etas, 1);
  const up = h.upserts()[0];
  assert.equal(up.state, 'planned');
  assert.equal(up.arrive_at, '2026-09-12T19:30:00.000Z');
  assert.equal(up.leave_by_at, '2026-09-12T14:55:00.000Z');
  assert.equal(up.drive_seconds, 11100); assert.equal(up.has_ferry, true); assert.equal(up.route_source, 'apple_maps');
  assert.equal(up.dest_lat, PRIDWIN.lat); assert.equal(up.origin_label, 'NJ garage'); assert.equal(up.movement, 'nobody');
  for (const k of ['alerts', 'pickup_seen_at', 'pickup_source', 'silenced_at', 'ack_at', 'ack_name']) assert.ok(!(k in up), k + ' must never be in the upsert body');
  const posts = h.queuePosts();
  assert.equal(posts.length, 1);
  const q = posts[0];
  assert.equal(q.payload.aps.alert.title, 'Leave in 1 hour: Canelle / Pridwin');
  assert.equal(q.payload.aps.alert.body, 'Leave NJ garage by 10:55 AM to arrive 3:30 PM. 3h 05m with traffic incl. ferry, +1h buffer, +30m ferry. On shift (NY): nobody clocked in.');
  assert.deepEqual([...q.payload.tokens].sort(), ['crew-token', 'manager-token', 'owner-token']);
  assert.equal(q.payload.headers.collapse_id, 'dep-' + ORDER_ID);
  assert.equal(q.payload.headers.expiration, Math.floor(T('2026-09-12T14:55:00Z') / 1000));
  assert.equal(q.payload.telegram_text, null); assert.deepEqual(q.payload.fallback_chat_ids, []);
  assert.equal(q.payload.body.kind, 'heads_up'); assert.equal(q.payload.body.order_id, ORDER_ID); assert.equal(q.payload.aps['thread-id'], ORDER_ID);
  assert.ok(h.plans.get(ORDER_ID).alerts.heads_up.queue_id === q.id);
  assert.equal(counts.alerts, 1); assert.equal(counts.routeCalls, 1); assert.equal(counts.planned, 1);
  pass('9:55 AM: Apple geocode + directions (ferry seen) + etas once, plan stored, heads-up to owner, manager and every NY crew phone, nothing to Vegas or Miami');
}
// ── 2. No routing key: honest no_route, owner told once ─────────────
{
  const { h, counts } = await scanAt('2026-09-12T13:55:00Z', NO_KEY_ENV, { orders: [pridwinOrder()] });
  assert.equal(h.apple.tokenCalls, 0);
  const up = h.upserts()[0];
  assert.equal(up.state, 'no_route'); assert.equal(up.route_error, 'key missing'); assert.equal(up.leave_by_at, null);
  const q = h.queuePosts()[0];
  assert.equal(q.payload.aps.alert.title, 'Cannot plan departure: Canelle (Sat Sep 12)');
  assert.equal(q.payload.aps.alert.body, 'Apple Maps routing failed (key missing). Leave-by unknown until it works.');
  assert.deepEqual([...q.payload.tokens].sort(), ['manager-token', 'owner-token']);
  assert.equal(h.plans.get(ORDER_ID).alerts.cannot_plan, '2026-09-12');
  assert.equal(counts.noRoute, 1); assert.equal(counts.alerts, 0);
  pass('no key: state no_route, "routing unavailable" to owner and manager only, never a guessed leave-by');
  const again = await scanAt('2026-09-12T14:00:00Z', NO_KEY_ENV, { orders: [pridwinOrder()], plans: [h.plans.get(ORDER_ID)] });
  assert.equal(again.h.queuePosts().length, 0);
  pass('the cannot-plan nag goes once per day, not every tick');
}
// ── 3. No time and AM/PM ambiguity ──────────────────────────────────
{
  const { h } = await scanAt('2026-09-12T13:55:00Z', APPLE_ENV, { orders: [pridwinOrder({ delivery_request: null, invoice_fulfillment: { read_status: 'complete', address: 'Pridwin Hotel, Shelter Island, NY, US' } })] });
  assert.equal(h.upserts()[0].state, 'no_time');
  assert.equal(h.apple.tokenCalls, 0);
  assert.equal(h.queuePosts()[0].payload.aps.alert.body, 'No delivery time on file. Set one in Needs you.');
  const amb = await scanAt('2026-09-12T13:55:00Z', APPLE_ENV, { orders: [pridwinOrder({ delivery_request: { date: '2026-09-12', window: '7', status: 'confirmed', source: 'owner', checked_at: 'x' } })] });
  assert.equal(amb.h.upserts()[0].state, 'needs_ampm');
  assert.equal(amb.h.upserts()[0].arrive_at, '2026-09-12T11:00:00.000Z');
  assert.ok(amb.h.queuePosts()[0].payload.aps.alert.body.includes('has no AM or PM'));
  pass('no clock time and a bare "7" are reported, never routed, never alerted');
}
// ── 4. 11:25 AM, Hashim clocked in at the garage: Late 30 ──────────
{
  const nowIso = '2026-09-12T15:25:00Z';
  const row = plannedRow({ alerts: { heads_up: { at: 'x' }, leave_now: { at: 'x' }, late_10: { at: 'x' } } });
  const { h, counts } = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [row], shifts: [crewShift], points: { 's-crew': [fresh({ lat: GARAGE.lat + 0.0009, lng: GARAGE.lng }, nowIso, 1)] } });
  // Past leave-by the drive time refreshes every five minutes (it was
  // computed 95 minutes ago), but the stored coordinates and the ferry
  // answer are reused: one ETA call, no geocode, no directions.
  assert.equal(h.apple.etas, 1); assert.equal(h.apple.geocode, 0); assert.equal(h.apple.directions, 0);
  const q = h.queuePosts()[0];
  assert.equal(q.payload.aps.alert.title, 'Late 30 min: Canelle / Pridwin');
  assert.equal(q.payload.aps.alert.body, 'Nobody has left the NJ garage. Leaving now arrives 3:00 PM with traffic, needed 3:30 PM. On shift (NY): Hashim Nadir, at the garage since 12:12 PM.');
  assert.deepEqual([...q.payload.tokens].sort(), ['crew-token', 'manager-token', 'owner-token']);
  assert.ok(h.plans.get(ORDER_ID).alerts.late_30);
  assert.equal(h.plans.get(ORDER_ID).movement, 'at_origin');
  assert.equal(counts.alerts, 1);
  pass('late 30: names the clocked-in worker at the garage, goes to the clocked-in crew phone');
}
// ── 5. Departed: pickup seen by GPS, moving away, no more nags ──────
{
  const nowIso = '2026-09-12T16:00:00Z';
  const row = plannedRow({ alerts: { heads_up: {}, leave_now: {}, late_10: {}, late_30: {} }, computed_at: '2026-09-12T15:57:00+00:00' });
  const away = { lat: GARAGE.lat + 0.06, lng: GARAGE.lng + 0.06 }; // about 8 km out: real progress (DEPARTURE_PROGRESS_M is 5 km)
  const { h } = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [row], shifts: [crewShift], points: { 's-crew': [fresh(away, nowIso, 1), fresh({ lat: GARAGE.lat + 0.002, lng: GARAGE.lng }, nowIso, 30)] } });
  const stored = h.plans.get(ORDER_ID);
  assert.equal(stored.pickup_source, 'gps'); assert.ok(stored.pickup_seen_at);
  assert.equal(stored.movement, 'departed'); assert.equal(stored.en_route_shift_id, 's-crew');
  assert.ok(stored.eta_at, 'an ETA is stored once departed');
  assert.equal(h.queuePosts().length, 0);
  pass('departed: the garage visit is seen in the trail, the departure is stamped, an ETA appears, and no late banner fires');
}
// ── 5b. Running late: 'ETA, due' with the alarm time; the contact only behind the gate ─
{
  const nowIso = '2026-09-12T16:20:00Z';
  // Already departed with the boxes; the route was refreshed 10 minutes ago.
  const row = () => plannedRow({ movement: 'departed', pickup_seen_at: '2026-09-12T15:40:00+00:00', pickup_source: 'gps', alerts: { heads_up: {}, leave_now: {}, late_10: {}, late_30: {}, late_60: {} }, computed_at: '2026-09-12T16:10:00+00:00' });
  const away = { lat: GARAGE.lat + 0.06, lng: GARAGE.lng + 0.06 }; // about 8 km out: real progress (DEPARTURE_PROGRESS_M is 5 km)
  const run = (order, proposals) => scanAt(nowIso, APPLE_ENV, { orders: [order], plans: [row()], shifts: [crewShift], points: { 's-crew': [fresh(away, nowIso, 1)] }, proposals });
  const DR = { ...pridwinOrder().delivery_request, contact_name: 'Maria Lopez', contact_phone: '(631) 555-0199' };
  const bodyOf = (h) => {
    const posts = h.queuePosts();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].payload.body.kind, 'running_late');
    assert.equal(posts[0].payload.aps.alert.title, 'Running late: Canelle / Pridwin');
    return posts[0].payload.aps.alert.body;
  };
  // ETA 3:55 PM (3h 05m drive plus the ferry allowance from here) against 3:30 PM.
  assert.equal(bodyOf((await run(pridwinOrder())).h), 'ETA 3:55 PM, due 3:30 PM. Call the venue from HC Field.');
  assert.equal(bodyOf((await run(pridwinOrder({ delivery_request: DR }))).h), 'ETA 3:55 PM, due 3:30 PM. Call Maria from HC Field.');
  // The request is for another day: the alarm still runs on its time, but
  // the name is held back, exactly as the phone holds it back.
  assert.equal(bodyOf((await run(pridwinOrder({ delivery_request: { ...DR, date: '2026-09-13' } }))).h), 'ETA 3:55 PM, due 3:30 PM. Call the venue from HC Field.');
  // An undecided coordinator time of 1:00 PM (a crew time; 2:00 PM with this
  // email-source row's hour added back) moves the alarm, so 'due' says 2:00
  // PM, the time the alarm counts to (twelfth review, 2026-12-12).
  const proposals = [{ order_id: ORDER_ID, intake_id: 'intake-1', proposed_arrive_at: '2026-09-12T17:00:00+00:00', proposed_label: '1:00 PM' }];
  const { h } = await run(pridwinOrder({ delivery_request: DR }), proposals);
  assert.equal(bodyOf(h), 'ETA 3:55 PM, due 2:00 PM. Call Maria from HC Field.');
  assert.equal(h.plans.get(ORDER_ID).alt_arrive_at, '2026-09-12T17:00:00.000Z');
  for (const c of h.queuePosts()) assert.ok(!/555|0199|Lopez|@/.test(JSON.stringify(c.payload.aps.alert)), 'no number or surname in the push');
  pass('running late: "ETA 3:55 PM, due 3:30 PM", due follows an undecided earlier time, "Call Maria" only for a confirmed same-day request');
}
// ── 5c. Boxes on the van, GPS gone quiet: no garage nags (fourth, fifth and seventh reviews) ─
{
  // The pickup was stamped at 10:40 AM and the GPS SAW the van leave at
  // 10:45 AM (alerts.left_garage_at); the crew's iPhone has sent nothing for
  // 90 minutes since (parked at a stop), so the movement reads 'unknown'.
  // Thirteenth review (2026-12-12): the stamp also stops 10 minutes after
  // leave-by (14:55Z), so the quiet phone's silence is checked at 15:00Z,
  // inside that window, with the LEAVE NOW banner still unsent. The old
  // 15:25Z tick (the stamp 35 minutes old, the phone quiet) is the next
  // block: the garage ladder is back by then.
  const nowIso = '2026-09-12T15:00:00Z';
  const away = { lat: GARAGE.lat + 0.06, lng: GARAGE.lng + 0.06 }; // about 8 km out: real progress (DEPARTURE_PROGRESS_M is 5 km)
  const atGarage = { lat: GARAGE.lat + 0.0009, lng: GARAGE.lng };
  const LEFT = { left_garage_at: '2026-09-12T14:50:00.000Z', left_garage_shift: 's-crew', left_garage_dep: 's-crew|gps|2026-09-12T14:45:00.000Z' };
  const row = (extra = {}) => plannedRow({ movement: 'departed', pickup_seen_at: '2026-09-12T14:45:00+00:00', pickup_source: 'gps', alerts: { heads_up: {}, ...LEFT }, computed_at: '2026-09-12T14:57:00+00:00', ...extra });
  const run = (r, opts = {}) => scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [r], shifts: [crewShift], points: { 's-crew': [fresh(away, nowIso, 90)] }, ...opts });
  const quiet = await run(row());
  assert.equal(quiet.h.plans.get(ORDER_ID).movement, 'unknown');
  assert.equal(quiet.h.queuePosts().length, 0);
  assert.equal(quiet.h.plans.get(ORDER_ID).alerts.leave_now, undefined);
  // The same quiet GPS with NO pickup seen still nags: the garage ladder is real then.
  const nopickup = await run(row({ movement: 'nobody', pickup_seen_at: null, pickup_source: null, alerts: { heads_up: {} } }));
  assert.equal(nopickup.h.queuePosts().length, 1);
  assert.equal(nopickup.h.queuePosts()[0].payload.aps.alert.title, 'LEAVE NOW: Canelle / Pridwin');
  // THIRTEENTH REVIEW: 15:25Z, the stamp is 35 minutes old and the phone has
  // sent nothing since before it. The stamp stopped at 15:05Z (10 minutes
  // after leave-by), so the garage ladder resumes: Late 30. A quiet phone
  // after a short errand can no longer silence it for the whole drive.
  const lateNow = '2026-09-12T15:25:00Z';
  const resumed = await scanAt(lateNow, APPLE_ENV, { orders: [pridwinOrder()], plans: [row({ alerts: { heads_up: {}, leave_now: {}, late_10: {}, ...LEFT }, computed_at: '2026-09-12T15:22:00+00:00' })], shifts: [crewShift], points: { 's-crew': [fresh(away, lateNow, 90)] } });
  assert.equal(resumed.h.queuePosts().length, 1);
  assert.equal(resumed.h.queuePosts()[0].payload.aps.alert.title, 'Late 30 min: Canelle / Pridwin');
  assert.equal(resumed.h.plans.get(ORDER_ID).alerts.left_garage_at, undefined, 'the expired stamp is cleared');
  // Fifth review (2026-12-07), the Pridwin case: the pickup was stamped at
  // clock-in at the garage and the phone is STILL at the garage, sitting
  // still (an iPhone that does not move sends no points), so the movement
  // reads 'unknown'. No departure was ever seen: the full late ladder runs.
  const stillAtGarage = await run(row({ movement: 'at_origin', alerts: { heads_up: {} } }), { points: { 's-crew': [fresh(atGarage, nowIso, 60)] } });
  assert.equal(stillAtGarage.h.plans.get(ORDER_ID).movement, 'unknown');
  assert.equal(stillAtGarage.h.plans.get(ORDER_ID).alerts.left_garage_at, undefined);
  assert.equal(stillAtGarage.h.queuePosts().length, 1);
  assert.equal(stillAtGarage.h.queuePosts()[0].payload.aps.alert.title, 'LEAVE NOW: Canelle / Pridwin');
  assert.ok(stillAtGarage.h.queuePosts()[0].payload.aps.alert.body.startsWith('Leave-by '));
  // Seventh review (2026-12-07): the crew clocked out after a seen
  // departure (movement 'nobody'). The van is no longer tracked and a later
  // job's boxes may still be at the garage, so the stamp is cleared and the
  // garage ladder runs, as on the live version (a nag too many is safe).
  // With only a pickup and no departure seen, 'nobody' nags too.
  const clockedOut = await run(row(), { shifts: [], points: {} });
  assert.equal(clockedOut.h.plans.get(ORDER_ID).movement, 'nobody');
  assert.equal(clockedOut.h.plans.get(ORDER_ID).alerts.left_garage_at, undefined);
  assert.equal(clockedOut.h.queuePosts().length, 1);
  assert.equal(clockedOut.h.queuePosts()[0].payload.aps.alert.title, 'LEAVE NOW: Canelle / Pridwin');
  const clockedOutNoDeparture = await run(row({ alerts: { heads_up: {} } }), { shifts: [], points: {} });
  assert.equal(clockedOutNoDeparture.h.queuePosts()[0].payload.aps.alert.title, 'LEAVE NOW: Canelle / Pridwin');
  // ARRIVAL MISSED says the boxes left, by the time the departure was SEEN
  // (3:40 PM), never the clock-in pickup (3:35 PM). Twelfth review: the stamp
  // must still be inside its window. Thirteenth review: that window also ends
  // 10 minutes after the stamp (leave-by was 10:55 AM, this van left 4h45 late),
  // so this tick (3:47 PM) is inside it. This tick could not read the van's
  // GPS (a failed read), so the kept stamp speaks for the boxes (the words
  // come from the stamp alone, with no GPS time).
  const lateIso = '2026-09-12T19:47:00Z';
  const LEFT_LATE = { left_garage_at: '2026-09-12T19:40:00.000Z', left_garage_shift: 's-crew', left_garage_dep: 's-crew|gps|2026-09-12T19:35:00.000Z' };
  const ladderDone = { heads_up: {}, leave_now: {}, late_10: {}, late_30: {}, late_60: {}, late_120: {}, late_180: {} };
  const missedRow = row({ pickup_seen_at: '2026-09-12T19:35:00+00:00', alerts: { ...ladderDone, ...LEFT_LATE }, computed_at: '2026-09-12T19:44:00+00:00' });
  const { h } = await scanAt(lateIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [missedRow], shifts: [crewShift], points: { 's-crew': [fresh(away, lateIso, 2)] }, failTrail: ['s-crew'] });
  const q = h.queuePosts();
  assert.equal(q.length, 1);
  assert.equal(q[0].payload.aps.alert.title, 'ARRIVAL MISSED: Canelle / Pridwin');
  const body = q[0].payload.aps.alert.body;
  assert.ok(body.startsWith('The boxes left the NJ garage by 3:40 PM. It is 3:47 PM, the coconuts were needed at 3:30 PM at '), body);
  assert.ok(body.endsWith(', and no arrival has been seen (no GPS). Call the venue now.'), body);
  assert.ok(!/nobody has left|3:35/i.test(body), body);
  // THIRTEENTH REVIEW: the same tick with a phone that sent its last point
  // BEFORE the stamp (27 minutes ago, an errand that went quiet): the stamp
  // alone cannot say the boxes left, so ARRIVAL MISSED never says 'The boxes
  // left ... by' (it falls back to 'nobody has left', and no GPS time from
  // another crew), however many other crew are away.
  const otherCrew = { ...crewShift, id: 's-other', worker_name: 'Jayden Martin', worker_email: 'ny.manager@example.invalid', clock_in_at: '2026-09-12T13:00:00Z', clock_in_lat: away.lat, clock_in_lng: away.lng };
  const quietBefore = await scanAt(lateIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [missedRow], shifts: [crewShift], points: { 's-crew': [fresh(away, lateIso, 27)] } });
  const qb = quietBefore.h.queuePosts();
  assert.equal(qb.length, 1);
  assert.equal(qb[0].payload.aps.alert.title, 'ARRIVAL MISSED: Canelle / Pridwin');
  assert.ok(qb[0].payload.aps.alert.body.startsWith('It is 3:47 PM. The coconuts were needed at 3:30 PM at '), qb[0].payload.aps.alert.body);
  assert.ok(/nobody has left the NJ garage\. Call the venue now\.$/.test(qb[0].payload.aps.alert.body), qb[0].payload.aps.alert.body);
  assert.ok(!/boxes left|GPS/i.test(qb[0].payload.aps.alert.body), qb[0].payload.aps.alert.body);
  const two = await scanAt(lateIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [missedRow], shifts: [otherCrew, crewShift], points: { 's-other': [fresh({ lat: away.lat + 0.01, lng: away.lng }, lateIso, 20)], 's-crew': [fresh(away, lateIso, 27)] } });
  const tq = two.h.queuePosts();
  assert.equal(tq.length, 1);
  assert.equal(tq[0].payload.aps.alert.title, 'ARRIVAL MISSED: Canelle / Pridwin');
  assert.ok(!/boxes left|GPS/i.test(tq[0].payload.aps.alert.body), tq[0].payload.aps.alert.body);
  pass('boxes on the van only after a departure was SEEN: a quiet phone after leaving gets no garage nag, a still phone AT the garage gets the full ladder, a clock-out after leaving gets the ladder again (stamp cleared), and ARRIVAL MISSED says when the van was seen leaving and the van\'s own GPS time');
}
// ── 5d. The departure stamp and the pickup stamp belong to the job's own day (fifth review) ─
{
  // Section 5's departure stamps alerts.left_garage_at once, on the tick it is seen.
  const nowIso = '2026-09-12T16:00:00Z';
  const away = { lat: GARAGE.lat + 0.06, lng: GARAGE.lng + 0.06 }; // about 8 km out: real progress (DEPARTURE_PROGRESS_M is 5 km)
  const atGarage = { lat: GARAGE.lat + 0.002, lng: GARAGE.lng };
  const row = plannedRow({ alerts: { heads_up: {}, leave_now: {}, late_10: {}, late_30: {} }, computed_at: '2026-09-12T15:57:00+00:00' });
  const dep = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [row], shifts: [crewShift], points: { 's-crew': [fresh(away, nowIso, 1), fresh(atGarage, nowIso, 30)] } });
  assert.equal(dep.h.plans.get(ORDER_ID).alerts.left_garage_at, '2026-09-12T16:00:00.000Z');
  // The trip id (ninth review): the shift and its newest garage point.
  assert.equal(dep.h.plans.get(ORDER_ID).alerts.left_garage_dep, 's-crew|gps|2026-09-12T15:30:00.000Z');
  // A second tick never moves it.
  const again = await scanAt('2026-09-12T16:05:00Z', APPLE_ENV, { orders: [pridwinOrder()], plans: [dep.h.plans.get(ORDER_ID)], shifts: [crewShift], points: { 's-crew': [fresh(away, '2026-09-12T16:05:00Z', 1)] } });
  assert.equal(again.h.plans.get(ORDER_ID).alerts.left_garage_at, '2026-09-12T16:00:00.000Z');
  // A new time keeps it (the same day); a coordinator time keeps it too.
  const moved = await scanAt('2026-09-12T16:10:00Z', APPLE_ENV, { orders: [pridwinOrder({ delivery_request: { date: '2026-09-12', window: '4:00 PM', status: 'confirmed', source: 'owner', checked_at: '2026-09-12T16:08:00Z' } })], plans: [dep.h.plans.get(ORDER_ID)], shifts: [crewShift], points: { 's-crew': [fresh(away, '2026-09-12T16:10:00Z', 1)] } });
  assert.equal(moved.h.plans.get(ORDER_ID).arrive_at, '2026-09-12T20:00:00.000Z');
  assert.equal(moved.h.plans.get(ORDER_ID).alerts.left_garage_at, '2026-09-12T16:00:00.000Z');
  assert.equal(moved.h.plans.get(ORDER_ID).alerts.left_garage_shift, 's-crew');
  assert.equal(moved.h.plans.get(ORDER_ID).alerts.left_garage_dep, 's-crew|gps|2026-09-12T15:30:00.000Z');
  // An undecided coordinator time (only the alarm time moves) keeps it too.
  const altIso = '2026-09-12T16:05:00Z';
  const altRow = plannedRow({ movement: 'departed', pickup_seen_at: '2026-09-12T15:50:00+00:00', pickup_source: 'gps', alerts: { heads_up: {}, leave_now: {}, left_garage_at: '2026-09-12T16:00:00.000Z', left_garage_shift: 's-crew', left_garage_dep: 's-crew|gps|2026-09-12T15:30:00.000Z' } });
  const altMove = await scanAt(altIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [altRow], shifts: [crewShift], points: { 's-crew': [fresh(away, altIso, 1)] }, proposals: [{ order_id: ORDER_ID, intake_id: 'intake-1', proposed_arrive_at: '2026-09-12T18:00:00+00:00', proposed_label: '2:00 PM' }] });
  assert.equal(altMove.h.plans.get(ORDER_ID).alt_arrive_at, '2026-09-12T18:00:00.000Z');
  assert.equal(altMove.h.plans.get(ORDER_ID).alerts.left_garage_at, '2026-09-12T16:00:00.000Z');
  assert.equal(altMove.h.plans.get(ORDER_ID).alerts.left_garage_shift, 's-crew');
  assert.equal(altMove.h.plans.get(ORDER_ID).alerts.left_garage_dep, 's-crew|gps|2026-09-12T15:30:00.000Z');
  // Prep day: the crew are at the garage the day BEFORE (Fri Sep 11, 3 PM
  // ET) and then drive home. Saturday's job gets no pickup stamp and no
  // departure stamp, so Saturday's ladder and 'Moving, no pickup' still run.
  const prepIso = '2026-09-11T19:00:00Z';
  const prepShift = { ...crewShift, id: 's-prep', clock_in_at: '2026-09-11T18:00:00Z' };
  const prep = await scanAt(prepIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [plannedRow({ alerts: {} })], shifts: [prepShift], points: { 's-prep': [fresh(away, prepIso, 1), fresh(atGarage, prepIso, 30)] } });
  const prepRow = prep.h.plans.get(ORDER_ID);
  assert.equal(prepRow.pickup_seen_at, null);
  assert.equal(prepRow.alerts.left_garage_at, undefined);
  assert.equal(prep.h.patches().filter((c) => c.url.includes('pickup_seen_at=is.null')).length, 0);
  // A pickup stamp left from an earlier day (before this rule) is ignored:
  // Saturday the crew clock in at home and drive off without the garage,
  // so the owner hears 'Moving, no pickup', not silence.
  const home = { lat: GARAGE.lat + 0.2, lng: GARAGE.lng + 0.2 };
  const homeShift = { ...crewShift, id: 's-home', clock_in_at: '2026-09-12T14:00:00Z', clock_in_lat: home.lat, clock_in_lng: home.lng };
  const stale = plannedRow({ pickup_seen_at: '2026-09-11T19:05:00+00:00', pickup_source: 'gps', alerts: { heads_up: {}, leave_now: {}, late_10: {} } });
  const sat = await scanAt('2026-09-12T15:25:00Z', APPLE_ENV, { orders: [pridwinOrder()], plans: [stale], shifts: [homeShift], points: { 's-home': [fresh({ lat: home.lat + 0.03, lng: home.lng }, '2026-09-12T15:25:00Z', 1)] } });
  assert.equal(sat.h.plans.get(ORDER_ID).movement, 'moving_no_pickup');
  assert.equal(sat.h.queuePosts()[0].payload.aps.alert.title, 'Moving, no pickup: Canelle / Pridwin');
  // The same old stamp never blocks today's real pickup: the crew load at
  // the garage and drive off, the old GPS stamp is replaced (guarded on its
  // exact old value), the van reads departed and the departure is stamped.
  const loadIso = '2026-09-12T15:00:00Z';
  const load = await scanAt(loadIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [stale], shifts: [crewShift], points: { 's-crew': [fresh(away, loadIso, 1), fresh(atGarage, loadIso, 30)] } });
  const loaded = load.h.plans.get(ORDER_ID);
  assert.equal(loaded.pickup_seen_at, '2026-09-12T15:00:00.000Z');
  assert.equal(loaded.pickup_source, 'gps');
  assert.equal(loaded.movement, 'departed');
  assert.equal(loaded.alerts.left_garage_at, '2026-09-12T15:00:00.000Z');
  assert.equal(load.h.patches().filter((c) => c.url.includes('pickup_seen_at=eq.2026-09-11T19%3A05%3A00%2B00%3A00')).length, 1);
  assert.equal(load.h.queuePosts().filter((p) => /Moving, no pickup/.test(p.payload.aps.alert.title)).length, 0);
  // A crew tap from another day is never overwritten by the GPS.
  const tapped = await scanAt(loadIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [{ ...stale, pickup_source: 'claim' }], shifts: [crewShift], points: { 's-crew': [fresh(away, loadIso, 1), fresh(atGarage, loadIso, 30)] } });
  assert.equal(tapped.h.plans.get(ORDER_ID).pickup_seen_at, '2026-09-11T19:05:00+00:00');
  assert.equal(tapped.h.plans.get(ORDER_ID).pickup_source, 'claim');
  // A job moved to a new day drops the old day's departure stamp, so the
  // new day's garage ladder runs.
  const movedDay = await scanAt(loadIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [plannedRow({ arrive_at: '2026-09-11T19:30:00+00:00', alerts: { heads_up: {}, left_garage_at: '2026-09-11T16:00:00.000Z' } })], shifts: [crewShift], points: { 's-crew': [fresh(atGarage, loadIso, 1)] } });
  assert.equal(movedDay.h.plans.get(ORDER_ID).alerts.left_garage_at, undefined);
  pass('the departure stamp is written once on the job\'s day and survives a new time; a prep-day garage visit stamps nothing on tomorrow\'s job; an old GPS pickup stamp is ignored and replaced by today\'s pickup (a crew tap never is); a new day drops an old departure stamp');
}
// ── 5e. The departure stamp counts only while it is true (sixth review) ─
{
  const nowIso = '2026-09-12T15:25:00Z';
  const away = { lat: GARAGE.lat + 0.06, lng: GARAGE.lng + 0.06 }; // about 8 km out: real progress (DEPARTURE_PROGRESS_M is 5 km)
  const atGarage = { lat: GARAGE.lat + 0.0009, lng: GARAGE.lng };
  const LEFT = { left_garage_at: '2026-09-12T14:45:00.000Z', left_garage_shift: 's-crew', left_garage_dep: 's-crew|gps|2026-09-12T14:40:00.000Z' };
  // Thirteenth review (2026-12-12): the stamp also stops 10 minutes after the
  // garage leave-by, so these rows carry a leave-by of 10:25 AM (15:25Z, the
  // tick) and the van left EARLY (10:45 AM is 14:45Z, 40 minutes before); the
  // LEAVE NOW banner is the garage nag that a cleared or ignored stamp lets out.
  const NAGGED = { heads_up: {} };
  const LB = '2026-09-12T15:25:00Z';
  const row = (extra = {}) => rowLeavingAt(LB, { movement: 'departed', pickup_seen_at: '2026-09-12T14:40:00+00:00', pickup_source: 'gps', alerts: { ...NAGGED, ...LEFT }, computed_at: '2026-09-12T15:22:00+00:00', ...extra });
  const run = (r, pts, opts = {}) => scanAt(nowIso, APPLE_ENV, { orders: [orderLeavingAt(LB)], plans: [r], shifts: [crewShift], points: { 's-crew': pts }, ...opts });
  const left = (h) => h.plans.get(ORDER_ID).alerts.left_garage_at;
  const late30 = (h) => {
    const q = h.queuePosts();
    assert.equal(q.length, 1);
    assert.equal(q[0].payload.aps.alert.title, 'LEAVE NOW: Canelle / Pridwin');
    assert.ok(q[0].payload.aps.alert.body.startsWith('Leave-by '), q[0].payload.aps.alert.body);
  };
  // A lunch run: the van left at 10:45 AM, came back to the garage at 11:05
  // AM and the phone has sat still there since (no points, 'unknown'). The
  // stamp is cleared and the full ladder runs again.
  const lunch = await run(row(), [fresh(atGarage, nowIso, 20), fresh(away, nowIso, 35)]);
  assert.equal(lunch.h.plans.get(ORDER_ID).movement, 'unknown');
  assert.equal(left(lunch.h), undefined);
  assert.equal(lunch.h.plans.get(ORDER_ID).alerts.left_garage_shift, undefined);
  late30(lunch.h);
  // Back at the garage for the next load, phone still sending: cleared too.
  const reload = await run(row(), [fresh(atGarage, nowIso, 2), fresh(away, nowIso, 35)]);
  assert.equal(reload.h.plans.get(ORDER_ID).movement, 'at_origin');
  assert.equal(left(reload.h), undefined);
  late30(reload.h);
  // Hours of silence after leaving (no points left in the trail): the
  // shift's clock-in spot at the garage is OLDER than the stamp, so it is
  // not a return, and the stamp stays.
  const earlyShift = { ...crewShift, clock_in_at: '2026-09-12T14:30:00Z' };
  const longQuiet = await run(row(), [], { shifts: [earlyShift] });
  assert.equal(left(longQuiet.h), LEFT.left_garage_at);
  assert.equal(longQuiet.h.queuePosts().length, 0);
  // The clear's write fails (a database blip): this tick still treats the
  // stamp as gone, so the nag goes out (the safe side).
  let blips = 0;
  const blip = await run(row(), [fresh(atGarage, nowIso, 20), fresh(away, nowIso, 35)], { failPatch: (path, body) => !/alerts->>/.test(path) && !!body && !!body.alerts && !('left_garage_at' in body.alerts) && blips++ === 0 });
  assert.ok(blips >= 1);
  late30(blip.h);
  // Parked about 300 m from the garage: still the garage by the depart
  // radius (400 m), so it is a return too.
  const nearby = await run(row(), [fresh({ lat: GARAGE.lat + 0.0027, lng: GARAGE.lng }, nowIso, 2), fresh(away, nowIso, 35)]);
  assert.equal(nearby.h.plans.get(ORDER_ID).movement, 'at_origin');
  assert.equal(left(nearby.h), undefined);
  late30(nearby.h);
  // A stamp with no shift on it (seventh review): cleared, even with the
  // only crew away from the garage, and the ladder runs.
  const noHolder = await run(row({ alerts: { ...NAGGED, left_garage_at: LEFT.left_garage_at } }), [fresh(away, nowIso, 90)]);
  assert.equal(left(noHolder.h), undefined);
  late30(noHolder.h);
  // Two crews: the driver's phone is quiet at a stop, a prep worker is at
  // the garage. Seventh review: the one at the garage could be the driver
  // still loading (the shift that drove off a helper on an errand), so the
  // stamp is cleared and the full ladder runs, as on the live version.
  const prepper = { ...crewShift, id: 's-prep', worker_name: 'Jayden Martin', worker_email: 'ny.manager@example.invalid', clock_in_at: '2026-09-12T12:00:00Z' };
  const two = await run(row(), null, { shifts: [crewShift, prepper], points: { 's-crew': [fresh(away, nowIso, 90)], 's-prep': [fresh(atGarage, nowIso, 2)] } });
  assert.equal(two.h.plans.get(ORDER_ID).movement, 'at_origin');
  assert.equal(left(two.h), undefined);
  late30(two.h);
  // The helper's lunch run (seventh review): the helper's phone left the
  // garage and is quiet 40 minutes out; the driver's phone sits still at
  // the garage (50 minutes, no new points). The van has not left: cleared,
  // and the ladder runs.
  const helper = { ...crewShift, id: 's-help', worker_name: 'Jayden Martin', worker_email: 'ny.manager@example.invalid', clock_in_at: '2026-09-12T12:00:00Z' };
  const lunchHelper = await run(row({ alerts: { ...NAGGED, left_garage_at: LEFT.left_garage_at, left_garage_shift: 's-help', left_garage_dep: 's-help|gps|2026-09-12T14:40:00.000Z' } }), null, { shifts: [crewShift, helper], points: { 's-crew': [fresh(atGarage, nowIso, 50)], 's-help': [fresh(away, nowIso, 40)] } });
  assert.equal(lunchHelper.h.plans.get(ORDER_ID).movement, 'unknown');
  assert.equal(left(lunchHelper.h), undefined);
  late30(lunchHelper.h);
  // The shift that carried the boxes is no longer on shift: cleared.
  const gone = await run(row({ alerts: { ...NAGGED, left_garage_at: LEFT.left_garage_at, left_garage_shift: 's-help', left_garage_dep: 's-help|gps|2026-09-12T14:40:00.000Z' } }), [fresh(away, nowIso, 90)]);
  assert.equal(left(gone.h), undefined);
  late30(gone.h);
  // Another shift's GPS read fails this tick (it could be at the garage):
  // the stamp is kept, but it does not silence this tick's ladder.
  const unread = await run(row(), null, { shifts: [crewShift, prepper], points: { 's-crew': [fresh(away, nowIso, 90)], 's-prep': [fresh(atGarage, nowIso, 2)] }, failTrail: ['s-prep'] });
  assert.equal(left(unread.h), LEFT.left_garage_at);
  late30(unread.h);
  // A moving driver while a prep worker is at the garage: no stamp is
  // written (the next tick would only clear it again), and no garage nag.
  const moving = await run(row({ alerts: NAGGED }), null, { shifts: [crewShift, prepper], points: { 's-crew': [fresh(away, nowIso, 1), fresh(atGarage, nowIso, 30)], 's-prep': [fresh(atGarage, nowIso, 2)] } });
  assert.equal(moving.h.plans.get(ORDER_ID).movement, 'departed');
  assert.equal(left(moving.h), undefined);
  assert.ok(!moving.h.queuePosts().some((p) => /^Late /.test(p.payload.aps.alert.title)), JSON.stringify(moving.h.queuePosts().map((p) => p.payload.aps.alert.title)));
  // The same driver alone: stamped, and the stamp names the driver's shift.
  const alone = await run(row({ alerts: NAGGED }), [fresh(away, nowIso, 1), fresh(atGarage, nowIso, 30)]);
  assert.equal(left(alone.h), '2026-09-12T15:25:00.000Z');
  assert.equal(alone.h.plans.get(ORDER_ID).alerts.left_garage_shift, 's-crew');
  // The owner's Undo (pickup cleared) with no garage visit in the trail to
  // re-stamp it: no pickup is held, so the stamp goes and the ladder runs.
  const undone = await run(row({ pickup_seen_at: null, pickup_source: null }), [fresh(away, nowIso, 90)]);
  assert.equal(left(undone.h), undefined);
  late30(undone.h);
  // A stamp from another day on today's job (a reset that failed) is
  // cleared on the next tick, even with the time unchanged.
  const oldDay = await run(row({ alerts: { ...NAGGED, left_garage_at: '2026-09-11T16:00:00.000Z', left_garage_shift: 's-crew', left_garage_dep: 's-crew|gps|2026-09-11T15:55:00.000Z' } }), [fresh(away, nowIso, 90)]);
  assert.equal(left(oldDay.h), undefined);
  late30(oldDay.h);
  // The stamp needs the shift's OWN garage visit today: crew A loaded at
  // the garage and is still there, crew B is miles away and never came by.
  // B is not the van with the boxes, so nothing is stamped.
  const other = { ...crewShift, id: 's-other', worker_name: 'Jayden Martin', worker_email: 'ny.manager@example.invalid', clock_in_at: '2026-09-12T13:00:00Z', clock_in_lat: away.lat, clock_in_lng: away.lng };
  const notMine = await run(row({ alerts: NAGGED }), null, { shifts: [crewShift, other], points: { 's-crew': [fresh(atGarage, nowIso, 2)], 's-other': [fresh({ lat: away.lat + 0.001, lng: away.lng }, nowIso, 1)] } });
  assert.equal(left(notMine.h), undefined);
  // The crew's tap today ('Left the garage with the boxes') counts as the
  // garage visit for the stamp, and the stamp names the shift.
  const tap = await run(rowLeavingAt(LB, { pickup_seen_at: '2026-09-12T15:00:00+00:00', pickup_source: 'claim', alerts: NAGGED, computed_at: '2026-09-12T15:22:00+00:00' }), [fresh(away, nowIso, 1)]);
  assert.equal(tap.h.plans.get(ORDER_ID).movement, 'departed');
  assert.equal(left(tap.h), '2026-09-12T15:25:00.000Z');
  assert.equal(tap.h.plans.get(ORDER_ID).alerts.left_garage_shift, 's-crew');
  // Prep past midnight: a shift clocked in Friday 9 PM ET, at the garage
  // until 11:30 PM, left open overnight. At 12:20 AM Saturday its phone
  // moves away. Friday's garage visit is not Saturday's pickup: no pickup
  // stamp, no departure stamp, and no 'Moving, no pickup' at night.
  const night = { ...crewShift, id: 's-night', clock_in_at: '2026-09-12T01:00:00Z' };
  const midIso = '2026-09-12T04:20:00Z';
  const mid = await scanAt(midIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [plannedRow({ alerts: {} })], shifts: [night], points: { 's-night': [fresh(away, midIso, 2), fresh(atGarage, midIso, 50)] } });
  assert.equal(mid.h.plans.get(ORDER_ID).pickup_seen_at, null);
  assert.equal(left(mid.h), undefined);
  assert.notEqual(mid.h.plans.get(ORDER_ID).movement, 'departed');
  assert.equal(mid.h.queuePosts().length, 0);
  // The same open shift reaches the garage Saturday morning and drives off:
  // that visit is today's, so the pickup and the departure are stamped.
  const amIso = '2026-09-12T14:05:00Z';
  const am = await scanAt(amIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [plannedRow({ alerts: {} })], shifts: [night], points: { 's-night': [fresh(away, amIso, 1), fresh(atGarage, amIso, 30)] } });
  assert.equal(am.h.plans.get(ORDER_ID).pickup_source, 'gps');
  assert.equal(left(am.h), '2026-09-12T14:05:00.000Z');
  assert.equal(am.h.plans.get(ORDER_ID).alerts.left_garage_shift, 's-night');
  // Friday 4 PM: the crew left the garage at 7 AM (now outside the six hour
  // trail) and are driving. Saturday's job is not theirs to carry yet: no
  // 'Moving, no pickup' for it (the live version stamped every upcoming
  // job at a garage visit, so it never fired there either).
  const friIso = '2026-09-11T20:00:00Z';
  const fri = { ...crewShift, id: 's-fri', clock_in_at: '2026-09-11T11:00:00Z' };
  const friScan = await scanAt(friIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [plannedRow({ alerts: {} })], shifts: [fri], points: { 's-fri': [fresh(away, friIso, 1)] } });
  assert.notEqual(friScan.h.plans.get(ORDER_ID).movement, 'moving_no_pickup');
  assert.equal(friScan.h.queuePosts().length, 0);
  // ARRIVAL MISSED with an undecided earlier coordinator time (1:00 PM, a
  // crew time, so 2:00 PM on this email row's clock): the body says the time
  // the alarm used, not the 3:30 PM on file (twelfth review: the cushion
  // goes back on the coordinator's time).
  const lateIso = '2026-09-12T19:50:00Z';
  const LEFT_LATE = { left_garage_at: '2026-09-12T16:45:00.000Z', left_garage_shift: 's-crew', left_garage_dep: 's-crew|gps|2026-09-12T16:40:00.000Z' };
  const missedRow = row({ pickup_seen_at: '2026-09-12T16:40:00+00:00', alerts: { ...NAGGED, late_30: {}, late_60: {}, late_120: {}, late_180: {}, ...LEFT_LATE }, computed_at: '2026-09-12T19:47:00+00:00' });
  const proposals = [{ order_id: ORDER_ID, intake_id: 'intake-1', proposed_arrive_at: '2026-09-12T17:00:00+00:00', proposed_label: '1:00 PM' }];
  const missed = await scanAt(lateIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [missedRow], shifts: [crewShift], points: { 's-crew': [fresh(away, lateIso, 60)] }, proposals });
  const mq = missed.h.queuePosts();
  assert.equal(mq.length, 1);
  assert.equal(mq[0].payload.aps.alert.title, 'ARRIVAL MISSED: Canelle / Pridwin');
  // (Thirteenth review: this stamp, 4h50 old, no longer speaks for the boxes,
  // so the body reads 'nobody has left'; the needed time is the point here.)
  assert.ok(/coconuts were needed at 2:00 PM at /.test(mq[0].payload.aps.alert.body), mq[0].payload.aps.alert.body);
  pass('the departure stamp counts only while true: cleared by a return to the garage (still or moving), by the owner\'s Undo, on another day, with no shift on it, when its shift clocked out, and when any other crew was last seen at the garage; an unread shift keeps it but silences nothing; only the shift that visited the garage today (or tapped) stamps it; an overnight prep shift stamps nothing until today\'s garage visit; no "Moving, no pickup" for tomorrow\'s job; ARRIVAL MISSED says the alarm\'s time');
}
// ── 5f. One departure vouches for one job; failed reads change nothing (eighth review) ─
{
  const nowIso = '2026-09-12T15:25:00Z';
  const away = { lat: GARAGE.lat + 0.06, lng: GARAGE.lng + 0.06 }; // about 8 km out: real progress (DEPARTURE_PROGRESS_M is 5 km)
  const atGarage = { lat: GARAGE.lat + 0.0009, lng: GARAGE.lng };
  const LEFT = { left_garage_at: '2026-09-12T14:45:00.000Z', left_garage_shift: 's-crew', left_garage_dep: 's-crew|gps|2026-09-12T14:40:00.000Z' };
  const NAGGED = { heads_up: {}, leave_now: {}, late_10: {} };
  const PICKUP = { pickup_seen_at: '2026-09-12T14:40:00+00:00', pickup_source: 'gps' };
  // Job 1 is due at noon (leave by 7:25 AM); job 2 is the Pridwin at 3:30.
  const EARLY_ID = '11111111-2222-4333-8444-555555555555';
  const early = pridwinOrder({ id: EARLY_ID, client_name: 'Jo Early', delivery_request: { date: '2026-09-12', window: '12 PM', status: 'confirmed', source: 'email', checked_at: '2026-09-06T19:29:22.762Z' } });
  const earlyRow = (extra = {}) => plannedRow({ order_id: EARLY_ID, window_text: '12 PM', arrive_kind: 'exact', arrive_at: '2026-09-12T16:00:00.000Z', leave_by_at: '2026-09-12T11:25:00.000Z', movement: 'departed', ...PICKUP, computed_at: '2026-09-12T15:22:00+00:00', alerts: { ...NAGGED, late_30: {}, late_60: {}, late_120: {}, late_180: {} }, ...extra });
  const pridwinRow = (extra = {}) => plannedRow({ movement: 'departed', ...PICKUP, computed_at: '2026-09-12T15:22:00+00:00', alerts: { ...NAGGED }, ...extra });
  const two = (plans, pts, opts = {}) => scanAt(nowIso, APPLE_ENV, { orders: [early, pridwinOrder()], plans, shifts: [crewShift], points: { 's-crew': pts }, ...opts });
  const leftOf = (h, id) => h.plans.get(id).alerts.left_garage_at;
  const titles = (h) => h.queuePosts().map((q) => q.payload.aps.alert.title);
  // Tenth review (2026-12-09): a GPS-only departure cannot tell whose
  // boxes left while two jobs of the day are open, so neither job keeps a
  // GPS stamp then. The van left and its phone went quiet: both stamps are
  // cleared (each trip id stays, spent), and the garage ladder runs for
  // both (the live version's behavior, a nag too many, never silence).
  const quiet = await two([earlyRow({ alerts: { ...earlyRow().alerts, ...LEFT } }), pridwinRow({ alerts: { ...NAGGED, ...LEFT } })], [fresh(away, nowIso, 90)]);
  assert.equal(leftOf(quiet.h, EARLY_ID), undefined);
  assert.equal(quiet.h.plans.get(EARLY_ID).alerts.left_garage_dep, LEFT.left_garage_dep);
  assert.equal(leftOf(quiet.h, ORDER_ID), undefined);
  assert.ok(titles(quiet.h).includes('Late 30 min: Canelle / Pridwin'), JSON.stringify(titles(quiet.h)));
  // The moment the van drives off with two jobs open: no job is stamped.
  const off = await two([earlyRow(), pridwinRow()], [fresh(away, nowIso, 1), fresh(atGarage, nowIso, 30)]);
  assert.equal(leftOf(off.h, EARLY_ID), undefined);
  assert.equal(leftOf(off.h, ORDER_ID), undefined);
  // The crew's own 'Left the garage' tap on job 1 is no guess: job 1 is
  // stamped even with job 2 open, and job 2 is not.
  const tapped = await two([earlyRow({ pickup_seen_at: '2026-09-12T15:20:00.000Z', pickup_source: 'claim' }), pridwinRow()], [fresh(away, nowIso, 1)]);
  assert.equal(leftOf(tapped.h, EARLY_ID), '2026-09-12T15:25:00.000Z');
  assert.equal(tapped.h.plans.get(EARLY_ID).alerts.left_garage_dep, 's-crew|claim|2026-09-12T15:20:00.000Z');
  assert.equal(leftOf(tapped.h, ORDER_ID), undefined);
  // A stale planned row of a job no longer in the work list (cancelled,
  // moved or marked Fulfilled before an arrival was seen), due even
  // earlier. Twelfth review (2026-12-12): it now BLOCKS the GPS stamp for
  // its market and day (the van may be the one driving to it, and the next
  // job's whole ladder would go silent): the garage ladder runs while the
  // phone is quiet. A row of ANOTHER day or market still blocks nothing, and
  // an arrived or closed stale row is a done job, not an open one.
  const staleRow = plannedRow({ order_id: '99999999-2222-4333-8444-555555555555', arrive_at: '2026-09-12T15:00:00.000Z', leave_by_at: '2026-09-12T10:25:00.000Z' });
  const offSole = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [staleRow, pridwinRow()], shifts: [crewShift], points: { 's-crew': [fresh(away, nowIso, 1), fresh(atGarage, nowIso, 30)] } });
  assert.equal(leftOf(offSole.h, ORDER_ID), undefined);
  for (const harmless of [{ plan_date: '2026-09-13' }, { market: 'vegas' }, { state: 'arrived', alerts: { arrived_at: '2026-09-12T14:00:00.000Z' } }]) {
    const other = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [{ ...staleRow, ...harmless }, pridwinRow()], shifts: [crewShift], points: { 's-crew': [fresh(away, nowIso, 1), fresh(atGarage, nowIso, 30)] } });
    assert.equal(leftOf(other.h, ORDER_ID), '2026-09-12T15:25:00.000Z', JSON.stringify(harmless));
    assert.equal(other.h.plans.get(ORDER_ID).alerts.left_garage_shift, 's-crew');
  }
  // Job 1 is planned for the first time this very tick: the plan made this
  // tick counts, so job 2 is still not stamped.
  const fresh1 = await two([pridwinRow()], [fresh(away, nowIso, 1), fresh(atGarage, nowIso, 30)]);
  assert.equal(fresh1.h.plans.get(EARLY_ID).state, 'planned');
  assert.equal(leftOf(fresh1.h, ORDER_ID), undefined);
  // Job 1 arrived at 10:50 AM and the van drives on. Its last garage
  // visit (10:35 AM) is OLDER than that arrival, so it is the trip that
  // carried job 1, even though job 1's row never recorded it (tenth review:
  // a phone quiet on the way out): job 2 is NOT stamped and its ladder runs.
  // A Las Vegas job due at noon there (3 PM Eastern, before the Pridwin)
  // is another van's and blocks nothing here.
  const stop = { lat: PRIDWIN.lat - 0.2, lng: PRIDWIN.lng - 0.2 };
  const VEGAS_ID = '22222222-3333-4444-8555-666666666666';
  const vegasOrder = pridwinOrder({ id: VEGAS_ID, client_name: 'Vee Gas', market: 'vegas', venue: 'Bellagio', delivery_notes: '', delivery_request: { date: '2026-09-12', window: '12 PM', status: 'confirmed', source: 'email', checked_at: '2026-09-06T19:29:22.762Z' }, invoice_fulfillment: { read_status: 'complete', address: 'Bellagio, 3600 S Las Vegas Blvd, Las Vegas, NV 89109', delivery_date: '2026-09-12' } });
  const vegasShift = { id: 's-vegas', worker_name: 'Lian Alpuerto', worker_email: 'vegas@example.invalid', market: 'vegas', clock_in_at: '2026-09-12T15:00:00Z', clock_in_lat: 36.1, clock_in_lng: -115.2 };
  const after = await scanAt(nowIso, APPLE_ENV, { orders: [early, vegasOrder, pridwinOrder()], plans: [earlyRow({ state: 'arrived', movement: 'arrived', alerts: { ...earlyRow().alerts, arrived_at: '2026-09-12T14:50:00.000Z' } }), pridwinRow()],
    shifts: [crewShift, vegasShift], points: { 's-crew': [fresh(stop, nowIso, 1), fresh(atGarage, nowIso, 50)], 's-vegas': [{ lat: 36.1, lng: -115.2, at: '2026-09-12T15:20:00.000Z' }] } });
  assert.equal(after.h.plans.get(EARLY_ID).state, 'arrived');
  assert.equal(after.h.plans.get(VEGAS_ID).state, 'planned');
  assert.equal(after.h.plans.get(VEGAS_ID).arrive_at, '2026-09-12T19:00:00.000Z');
  assert.equal(leftOf(after.h, ORDER_ID), undefined);
  // Half an hour later the phone has gone quiet: job 2's garage ladder runs
  // (on the reviewed commit it was silent until ARRIVAL MISSED).
  const afterQuiet = await scanAt('2026-09-12T15:55:00Z', APPLE_ENV, { orders: [early, vegasOrder, pridwinOrder()], plans: [...after.h.plans.values()].map((p) => JSON.parse(JSON.stringify(p))),
    shifts: [crewShift, vegasShift], points: { 's-crew': [fresh(stop, nowIso, 1), fresh(atGarage, nowIso, 50)], 's-vegas': [{ lat: 36.1, lng: -115.2, at: '2026-09-12T15:20:00.000Z' }] } });
  assert.equal(leftOf(afterQuiet.h, ORDER_ID), undefined);
  assert.ok(titles(afterQuiet.h).some((x) => /^Late .*: Canelle \/ Pridwin$/.test(x)), JSON.stringify(titles(afterQuiet.h)));
  // Back at the garage at 11:10 AM (after the arrival) and off again: a new
  // trip, so the day's last open job is stamped; the Vegas job blocks
  // nothing.
  const after2 = await scanAt(nowIso, APPLE_ENV, { orders: [early, vegasOrder, pridwinOrder()], plans: [earlyRow({ state: 'arrived', movement: 'arrived', alerts: { ...earlyRow().alerts, arrived_at: '2026-09-12T14:50:00.000Z' } }), pridwinRow()],
    shifts: [crewShift, vegasShift], points: { 's-crew': [fresh(away, nowIso, 1), fresh(atGarage, nowIso, 15)], 's-vegas': [{ lat: 36.1, lng: -115.2, at: '2026-09-12T15:20:00.000Z' }] } });
  assert.equal(leftOf(after2.h, ORDER_ID), '2026-09-12T15:25:00.000Z');
  assert.equal(after2.h.plans.get(ORDER_ID).alerts.left_garage_dep, 's-crew|gps|' + new Date(T(nowIso) - 15 * MIN).toISOString());
  // A reached job with no arrival time (an older row) blocks the stamp:
  // the trip cannot be shown to be newer than it.
  const after3 = await scanAt(nowIso, APPLE_ENV, { orders: [early, pridwinOrder()], plans: [earlyRow({ state: 'arrived', movement: 'arrived' }), pridwinRow()],
    shifts: [crewShift], points: { 's-crew': [fresh(away, nowIso, 1), fresh(atGarage, nowIso, 15)] } });
  assert.equal(leftOf(after3.h, ORDER_ID), undefined);
  // Two crews away from the garage, both reading 'departed' (a job's
  // pickup counts for every shift): the stamp names the shift whose own
  // trail today shows the garage, never the first one listed.
  const roamer = { ...crewShift, id: 's-roam', worker_name: 'Jayden Martin', worker_email: 'ny.manager@example.invalid', clock_in_at: '2026-09-12T13:00:00Z', clock_in_lat: away.lat, clock_in_lng: away.lng };
  const whose = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [pridwinRow()], shifts: [roamer, crewShift], points: { 's-roam': [fresh({ lat: away.lat + 0.01, lng: away.lng }, nowIso, 1)], 's-crew': [fresh(away, nowIso, 1), fresh(atGarage, nowIso, 30)] } });
  assert.equal(whose.h.plans.get(ORDER_ID).alerts.left_garage_shift, 's-crew');
  // A tick that never saw the van moving (its last point, after the garage
  // visit, is already stale): no stamp is written that tick, and the
  // garage ladder runs (the safe side).
  const unseen = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [pridwinRow()], shifts: [crewShift], points: { 's-crew': [fresh(away, nowIso, 30), fresh(atGarage, nowIso, 50)] } });
  assert.equal(unseen.h.plans.get(ORDER_ID).movement, 'unknown');
  assert.equal(leftOf(unseen.h, ORDER_ID), undefined);
  assert.ok(titles(unseen.h).includes('Late 30 min: Canelle / Pridwin'), JSON.stringify(titles(unseen.h)));
  // The plans read fails: the tick stops. Nothing is planned again, no
  // stamp is cleared and nothing is sent.
  const noPlans = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [pridwinRow({ alerts: { ...NAGGED, ...LEFT } })], shifts: [crewShift], points: { 's-crew': [fresh(away, nowIso, 90)] }, failDeparturesRead: true });
  assert.ok(noPlans.counts.failed >= 1);
  assert.equal(noPlans.h.upserts().length, 0);
  assert.equal(noPlans.h.patches().length, 0);
  assert.equal(noPlans.h.queuePosts().length, 0);
  assert.equal(leftOf(noPlans.h, ORDER_ID), LEFT.left_garage_at);
  // The shifts read fails: the stamp is neither cleared nor trusted, and
  // the garage ladder runs (nobody reads as on shift, as on the live version).
  const noShifts = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [pridwinRow({ alerts: { ...NAGGED, ...LEFT } })], shifts: [crewShift], points: { 's-crew': [fresh(away, nowIso, 90)] }, failShiftsRead: true });
  assert.equal(leftOf(noShifts.h, ORDER_ID), LEFT.left_garage_at);
  assert.ok(titles(noShifts.h).includes('Late 30 min: Canelle / Pridwin'), JSON.stringify(titles(noShifts.h)));
  // A second crew clocked in at the garage at 7 AM, drove to a stop and has
  // sent nothing for almost seven hours (outside the six hour trail). Its
  // last real point is away, so it is not read as standing at the garage:
  // the stamp stays. The van's own phone sent nothing since before the stamp
  // (thirteenth review), so ARRIVAL MISSED does not say the boxes left.
  const lateIso = '2026-09-12T19:47:00Z';
  // The stamp must still be inside its window at 3:47 PM (twelfth review:
  // the drive and the ferry; thirteenth review: also 10 minutes after the
  // stamp or the leave-by, whichever is later): the van left at 3:40 PM here.
  const LEFT_LATE = { left_garage_at: '2026-09-12T19:40:00.000Z', left_garage_shift: 's-crew', left_garage_dep: 's-crew|gps|2026-09-12T19:35:00.000Z' };
  const missedRow = pridwinRow({ pickup_seen_at: '2026-09-12T19:35:00+00:00', alerts: { ...NAGGED, late_30: {}, late_60: {}, late_120: {}, late_180: {}, ...LEFT_LATE }, computed_at: '2026-09-12T19:44:00+00:00' });
  const other = { ...crewShift, id: 's-other', worker_name: 'Jayden Martin', worker_email: 'ny.manager@example.invalid', clock_in_at: '2026-09-12T11:00:00Z', clock_in_lat: atGarage.lat, clock_in_lng: atGarage.lng };
  const longQuiet = await scanAt(lateIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [missedRow], shifts: [crewShift, other], points: { 's-crew': [fresh(away, lateIso, 60)], 's-other': [{ ...away, at: '2026-09-12T13:00:00.000Z' }] } });
  assert.equal(leftOf(longQuiet.h, ORDER_ID), LEFT_LATE.left_garage_at);
  const lq = longQuiet.h.queuePosts();
  assert.equal(lq.length, 1);
  assert.equal(lq[0].payload.aps.alert.title, 'ARRIVAL MISSED: Canelle / Pridwin');
  assert.ok(lq[0].payload.aps.alert.body.startsWith('It is 3:47 PM. The coconuts were needed at '), lq[0].payload.aps.alert.body);
  assert.ok(lq[0].payload.aps.alert.body.endsWith('and nobody has left the NJ garage. Call the venue now.'), lq[0].payload.aps.alert.body);
  // The second crew's one-point read fails: the stamp is kept but silences
  // nothing this tick (the crew could be at the garage).
  // (Thirteenth review: a stamp lives only until 10 minutes after leave-by,
  // so this job's leave-by is the tick, 11:25 AM, and LEAVE NOW is the nag.)
  const LB = '2026-09-12T15:25:00Z';
  const lpFail = await scanAt(nowIso, APPLE_ENV, { orders: [orderLeavingAt(LB)], plans: [rowLeavingAt(LB, { movement: 'departed', ...PICKUP, computed_at: '2026-09-12T15:22:00+00:00', alerts: { heads_up: {}, ...LEFT } })], shifts: [crewShift, other], points: { 's-crew': [fresh(away, nowIso, 90)] }, failLastPoint: ['s-other'] });
  assert.equal(leftOf(lpFail.h, ORDER_ID), LEFT.left_garage_at);
  assert.ok(titles(lpFail.h).includes('LEAVE NOW: Canelle / Pridwin'), JSON.stringify(titles(lpFail.h)));
  // The same crew never sent a point at all: its clock-in spot at the
  // garage counts, so the stamp is cleared (the safe side).
  const never = await scanAt(lateIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [missedRow], shifts: [crewShift, other], points: { 's-crew': [fresh(away, lateIso, 60)] } });
  assert.equal(leftOf(never.h, ORDER_ID), undefined);
  // ARRIVAL MISSED on a tick when another shift's GPS read fails: the stamp
  // is kept and the words still say the boxes left (the unread rule picks
  // the ladder stage only; with a read that failed there is nothing to check
  // the stamp against).
  const unread = await scanAt(lateIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [missedRow], shifts: [crewShift, other], points: { 's-crew': [fresh(away, lateIso, 60)] }, failTrail: ['s-other'] });
  assert.equal(leftOf(unread.h, ORDER_ID), LEFT_LATE.left_garage_at);
  const uq = unread.h.queuePosts();
  assert.equal(uq.length, 1);
  assert.equal(uq[0].payload.aps.alert.title, 'ARRIVAL MISSED: Canelle / Pridwin');
  assert.ok(uq[0].payload.aps.alert.body.startsWith('The boxes left the NJ garage by 3:40 PM.'), uq[0].payload.aps.alert.body);
  // The van's shift never sent a point (only its clock-in spot): the GPS
  // time in ARRIVAL MISSED is never the clock-in time.
  const early9 = { ...crewShift, clock_in_at: '2026-09-12T13:00:00Z', clock_in_lat: away.lat, clock_in_lng: away.lng };
  const noGps = await scanAt(lateIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [missedRow], shifts: [early9], points: {} });
  const nq = noGps.h.queuePosts();
  assert.equal(nq.length, 1);
  assert.ok(!nq[0].payload.aps.alert.body.includes('GPS 9:00 AM'), nq[0].payload.aps.alert.body);
  pass('one departure vouches for one job: with two jobs open no GPS stamp is kept (a crew tap still stamps its own job), a trip older than the last arrival never stamps the next job, a new garage visit does; a failed plans read stops the tick, a failed shifts read neither clears nor trusts the stamp; a crew quiet for over six hours is placed by its last real point; ARRIVAL MISSED says the boxes left on an unread tick and never prints a clock-in time as GPS');
}
// ── 5g. The van must move on from stop 1 before job 2 counts (ninth review) ─
{
  // One crew: at the garage 9:30 AM, job 1 (Old Westbury, due noon) reached
  // at 11:54, then the phone sits at job 1 and sends nothing more. Job 2 is
  // the Pridwin at 6 PM (leave by 1:25 PM) and its boxes are still at the
  // garage. Before this rule job 2 was stamped 'left the garage' while the
  // van was parked at job 1, and its whole garage ladder went silent.
  const A = { lat: 40.80, lng: -73.60 };
  const EARLY_ID = '11111111-2222-4333-8444-555555555555';
  const CHECKED = '2026-09-06T19:29:22.762Z';
  const early = pridwinOrder({ id: EARLY_ID, client_name: 'Jo Early', venue: 'Old Westbury Gardens',
    delivery_request: { date: '2026-09-12', window: '12 PM', status: 'confirmed', source: 'email', checked_at: CHECKED },
    invoice_fulfillment: { read_status: 'complete', address: 'Old Westbury Gardens, Old Westbury, NY, US', delivery_date: '2026-09-12' } });
  const job2 = pridwinOrder({ delivery_request: { date: '2026-09-12', window: '6 PM', status: 'confirmed', source: 'email', checked_at: CHECKED } });
  const PICK = { pickup_seen_at: '2026-09-12T13:30:00.000Z', pickup_source: 'gps' };
  const shift = { ...crewShift, clock_in_at: '2026-09-12T13:20:00Z' };
  const garagePt = { lat: GARAGE.lat + 0.0009, lng: GARAGE.lng, at: '2026-09-12T13:30:00.000Z' };
  const midPt = { lat: 40.70, lng: -74.0, at: '2026-09-12T14:30:00.000Z' };
  const atA = { ...A, at: '2026-09-12T15:54:00.000Z' };
  const row1 = plannedRow({ order_id: EARLY_ID, window_text: '12 PM', arrive_kind: 'exact', arrive_at: '2026-09-12T16:00:00.000Z',
    dest_address: 'Old Westbury Gardens, Old Westbury, NY, US', dest_lat: A.lat, dest_lng: A.lng, drive_seconds: 3600, static_seconds: 3400, distance_meters: 70000, has_ferry: false,
    leave_by_at: '2026-09-12T14:00:00.000Z', movement: 'departed', ...PICK, computed_at: '2026-09-12T15:52:00.000Z',
    alerts: { heads_up: {}, leave_now: {}, left_garage_at: '2026-09-12T13:45:00.000Z', left_garage_shift: 's-crew', left_garage_dep: 's-crew|gps|2026-09-12T13:40:00.000Z' } });
  const row2 = plannedRow({ window_text: '6 PM', arrive_kind: 'exact', arrive_at: '2026-09-12T22:00:00.000Z', leave_by_at: '2026-09-12T17:25:00.000Z',
    movement: 'departed', ...PICK, computed_at: '2026-09-12T15:52:00.000Z', alerts: {} });
  const leftOf = (h, id) => h.plans.get(id).alerts.left_garage_at;
  const titles = (h) => h.queuePosts().map((q) => q.payload.aps.alert.title);
  const copy = (h) => [...h.plans.values()].map((p) => JSON.parse(JSON.stringify(p)));
  // Both read orders: job 1 first, and job 2 first.
  for (const orders of [[early, job2], [job2, early]]) {
    const tag = orders[0].id === EARLY_ID ? 'job 1 read first' : 'job 2 read first';
    const parked = { 's-crew': [garagePt, midPt, atA] };
    const t1 = await scanAt('2026-09-12T15:55:00Z', APPLE_ENV, { orders, plans: [row1, row2], shifts: [shift], points: parked });
    assert.equal(t1.h.plans.get(EARLY_ID).state, 'arrived', tag);
    assert.equal(leftOf(t1.h, ORDER_ID), undefined, tag);
    let plans = copy(t1.h);
    const t2 = await scanAt('2026-09-12T16:00:00Z', APPLE_ENV, { orders, plans, shifts: [shift], points: parked });
    assert.equal(leftOf(t2.h, ORDER_ID), undefined, tag);
    plans = copy(t2.h);
    // The parked phone has gone quiet: LEAVE NOW at the leave-by, then Late
    // 10, as on the live version.
    const t3 = await scanAt('2026-09-12T17:20:00Z', APPLE_ENV, { orders, plans, shifts: [shift], points: parked });
    assert.equal(leftOf(t3.h, ORDER_ID), undefined, tag);
    assert.ok(titles(t3.h).includes('LEAVE NOW: Canelle / Pridwin'), tag + ' ' + JSON.stringify(titles(t3.h)));
    plans = copy(t3.h);
    const t4 = await scanAt('2026-09-12T17:40:00Z', APPLE_ENV, { orders, plans, shifts: [shift], points: parked });
    assert.ok(titles(t4.h).includes('Late 10 min: Canelle / Pridwin'), tag + ' ' + JSON.stringify(titles(t4.h)));
    plans = copy(t4.h);
    // A GPS point near job 1 (500 m off, the far end of the grounds) is not
    // moving on.
    const nearA = { lat: A.lat + 0.0045, lng: A.lng, at: '2026-09-12T17:43:00.000Z' };
    const t5 = await scanAt('2026-09-12T17:45:00Z', APPLE_ENV, { orders, plans, shifts: [shift], points: { 's-crew': [garagePt, midPt, atA, nearA] } });
    assert.equal(leftOf(t5.h, ORDER_ID), undefined, tag);
    plans = copy(t5.h);
    // The van drives off from job 1 (a fresh point 14 km away). Its last
    // garage visit (9:30 AM) is older than job 1's arrival, so it is the
    // trip that carried job 1 (tenth review: job 1's row saved a different
    // trip id here, and the ninth review's code reused 9:30 for job 2).
    // Job 2 is not stamped; its ladder keeps running.
    const onRoad = { lat: 40.85, lng: -73.45, at: '2026-09-12T17:48:00.000Z' };
    const t6 = await scanAt('2026-09-12T17:50:00Z', APPLE_ENV, { orders, plans, shifts: [shift], points: { 's-crew': [garagePt, midPt, atA, nearA, onRoad] } });
    assert.equal(leftOf(t6.h, ORDER_ID), undefined, tag);
    plans = copy(t6.h);
    // Its phone goes quiet: job 2's garage ladder runs again.
    const t7 = await scanAt('2026-09-12T18:20:00Z', APPLE_ENV, { orders, plans, shifts: [shift], points: { 's-crew': [garagePt, midPt, atA, nearA, onRoad] } });
    assert.ok(titles(t7.h).some((x) => /^Late .*: Canelle \/ Pridwin$/.test(x)), tag + ' ' + JSON.stringify(titles(t7.h)));
  }
  // Two phones in one van: the driver's phone reaches job 1 while the
  // helper's phone went quiet on the highway 3 minutes before. The helper's
  // last point is far from job 1 but older than the arrival, so it vouches
  // for nothing, and job 2 is not stamped while the van is parked there.
  const helper = { ...crewShift, id: 's-help', worker_name: 'Jayden Martin', worker_email: 'ny.manager@example.invalid', clock_in_at: '2026-09-12T13:20:00Z' };
  const highway = { lat: 40.78, lng: -73.70, at: '2026-09-12T15:52:00.000Z' };
  const twoPhones = await scanAt('2026-09-12T15:55:00Z', APPLE_ENV, { orders: [early, job2], plans: [row1, row2], shifts: [shift, helper], points: { 's-crew': [garagePt, midPt, atA], 's-help': [garagePt, midPt, highway] } });
  assert.equal(twoPhones.h.plans.get(EARLY_ID).state, 'arrived');
  assert.equal(leftOf(twoPhones.h, ORDER_ID), undefined);
  // A stamp already written at stop 1 (by the round 8 code) is cleared
  // while its shift is still there, and the ladder runs.
  const arrived1 = { ...row1, state: 'arrived', movement: 'arrived', alerts: { ...row1.alerts, arrived_at: '2026-09-12T15:55:00.000Z' } };
  const stale2 = { ...row2, alerts: { left_garage_at: '2026-09-12T15:55:00.000Z', left_garage_shift: 's-crew', left_garage_dep: 's-crew|gps|2026-09-12T15:50:00.000Z' } };
  const cleared = await scanAt('2026-09-12T17:20:00Z', APPLE_ENV, { orders: [early, job2], plans: [arrived1, stale2], shifts: [shift], points: { 's-crew': [garagePt, midPt, atA] } });
  assert.equal(leftOf(cleared.h, ORDER_ID), undefined);
  assert.ok(titles(cleared.h).includes('LEAVE NOW: Canelle / Pridwin'), JSON.stringify(titles(cleared.h)));
  // Job 2 tapped 'Left the garage' (the crew carries both loads): it is
  // still not stamped while the van is parked at job 1 (job 1's older row
  // has no trip id, so only the moved-on rule holds it), and a stamp
  // already on it is cleared while its holder is still parked there.
  const tapped2 = { ...row2, pickup_seen_at: '2026-09-12T13:35:00.000Z', pickup_source: 'claim' };
  const row1done = { ...row1, state: 'arrived', movement: 'arrived', alerts: { heads_up: {}, leave_now: {}, left_garage_at: '2026-09-12T13:45:00.000Z', left_garage_shift: 's-crew', arrived_at: '2026-09-12T15:55:00.000Z' } };
  const tappedParked = await scanAt('2026-09-12T16:00:00Z', APPLE_ENV, { orders: [early, job2], plans: [row1done, tapped2], shifts: [shift], points: { 's-crew': [garagePt, midPt, atA] } });
  assert.equal(leftOf(tappedParked.h, ORDER_ID), undefined);
  const clearedTap = await scanAt('2026-09-12T17:20:00Z', APPLE_ENV, { orders: [early, job2], plans: [arrived1, { ...stale2, pickup_seen_at: tapped2.pickup_seen_at, pickup_source: 'claim' }], shifts: [shift], points: { 's-crew': [garagePt, midPt, atA] } });
  assert.equal(leftOf(clearedTap.h, ORDER_ID), undefined);
  // An arrived job with no arrival stamp (an older row) still counts by its
  // place: a crew 500 m from it (outside the arrival circle, so no stamp is
  // written now) does not vouch for job 2.
  const noStamp = { ...row1, state: 'arrived', movement: 'arrived' };
  const older = await scanAt('2026-09-12T15:55:00Z', APPLE_ENV, { orders: [early, job2], plans: [noStamp, row2], shifts: [shift], points: { 's-crew': [garagePt, midPt, { lat: A.lat + 0.0045, lng: A.lng, at: '2026-09-12T15:54:00.000Z' }] } });
  assert.equal(older.h.plans.get(EARLY_ID).alerts.arrived_at, undefined);
  assert.equal(leftOf(older.h, ORDER_ID), undefined);
  // ARRIVAL MISSED on a tick whose open shifts read fails: the kept stamp
  // speaks for the boxes (it said 'nobody has left the NJ garage').
  // (Thirteenth review: the stamp also stops 10 minutes after it was written
  // or the leave-by, so this van left at 3:40 PM and the tick is 3:47 PM.)
  const lateIso = '2026-09-12T19:47:00Z';
  const away = { lat: GARAGE.lat + 0.06, lng: GARAGE.lng + 0.06 }; // about 8 km out: real progress (DEPARTURE_PROGRESS_M is 5 km)
  const LEFT_LATE = { left_garage_at: '2026-09-12T19:40:00.000Z', left_garage_shift: 's-crew', left_garage_dep: 's-crew|gps|2026-09-12T19:35:00.000Z' };
  const missedRow = plannedRow({ movement: 'unknown', pickup_seen_at: '2026-09-12T19:35:00+00:00', pickup_source: 'gps', computed_at: '2026-09-12T19:44:00+00:00', alerts: { heads_up: {}, leave_now: {}, late_10: {}, late_30: {}, late_60: {}, late_120: {}, late_180: {}, ...LEFT_LATE } });
  const unreadMissed = await scanAt(lateIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [missedRow], shifts: [crewShift], points: { 's-crew': [fresh(away, lateIso, 60)] }, failShiftsRead: true });
  const mq = unreadMissed.h.queuePosts();
  assert.equal(mq.length, 1);
  assert.equal(mq[0].payload.aps.alert.title, 'ARRIVAL MISSED: Canelle / Pridwin');
  assert.ok(mq[0].payload.aps.alert.body.startsWith('The boxes left the NJ garage by 3:40 PM.'), mq[0].payload.aps.alert.body);
  assert.ok(!/nobody has left/i.test(mq[0].payload.aps.alert.body), mq[0].payload.aps.alert.body);
  pass('after job 1 arrives, job 2 is stamped only once the van moves on (a point newer than the arrival, over 800 m from every reached stop), in either read order; a parked quiet phone gets LEAVE NOW and Late 10 for job 2; a stamp written at the stop is cleared; ARRIVAL MISSED on a failed shifts read says the boxes left');
}

// ── 5h. One trip vouches for one job, ranked by leave-by (ninth review) ─
{
  const EARLY_ID = '11111111-2222-4333-8444-555555555555';
  const CHECKED = '2026-09-06T19:29:22.762Z';
  const PICK = { pickup_seen_at: '2026-09-12T13:30:00.000Z', pickup_source: 'gps' };
  const leftOf = (h, id) => h.plans.get(id).alerts.left_garage_at;
  const depOf = (h, id) => h.plans.get(id).alerts.left_garage_dep;
  const titles = (h) => h.queuePosts().map((q) => q.payload.aps.alert.title);
  const copy = (h, extra = {}) => [...h.plans.values()].map((p) => ({ ...JSON.parse(JSON.stringify(p)), ...extra }));
  const away = { lat: GARAGE.lat + 0.06, lng: GARAGE.lng + 0.06 }; // about 8 km out: real progress (DEPARTURE_PROGRESS_M is 5 km)
  const atGarage = { lat: GARAGE.lat + 0.0009, lng: GARAGE.lng };
  // (1) The trip that carried job 1 never vouches for job 2: the van at
  // stop 1, then 14 km on, still leaves job 2's ladder running; a NEW
  // garage visit and departure stamps job 2 with a new trip id.
  {
    const A = { lat: 40.80, lng: -73.60 };
    const early = pridwinOrder({ id: EARLY_ID, client_name: 'Jo Early', venue: 'Old Westbury Gardens',
      delivery_request: { date: '2026-09-12', window: '12 PM', status: 'confirmed', source: 'email', checked_at: CHECKED },
      invoice_fulfillment: { read_status: 'complete', address: 'Old Westbury Gardens, Old Westbury, NY, US', delivery_date: '2026-09-12' } });
    const job2 = pridwinOrder({ delivery_request: { date: '2026-09-12', window: '6 PM', status: 'confirmed', source: 'email', checked_at: CHECKED } });
    const shift = { ...crewShift, clock_in_at: '2026-09-12T13:20:00Z' };
    const garagePt = { ...atGarage, at: '2026-09-12T13:30:00.000Z' };
    const midPt = { lat: 40.70, lng: -74.0, at: '2026-09-12T14:30:00.000Z' };
    const atA = { ...A, at: '2026-09-12T15:54:00.000Z' };
    const TRIP1 = 's-crew|gps|2026-09-12T13:30:00.000Z';
    const row1 = plannedRow({ order_id: EARLY_ID, window_text: '12 PM', arrive_kind: 'exact', arrive_at: '2026-09-12T16:00:00.000Z',
      dest_address: 'Old Westbury Gardens, Old Westbury, NY, US', dest_lat: A.lat, dest_lng: A.lng, drive_seconds: 3600, static_seconds: 3400, distance_meters: 70000, has_ferry: false,
      leave_by_at: '2026-09-12T14:00:00.000Z', movement: 'departed', ...PICK, computed_at: '2026-09-12T15:52:00.000Z',
      alerts: { heads_up: {}, leave_now: {}, left_garage_at: '2026-09-12T13:45:00.000Z', left_garage_shift: 's-crew', left_garage_dep: TRIP1 } });
    const row2 = plannedRow({ window_text: '6 PM', arrive_kind: 'exact', arrive_at: '2026-09-12T22:00:00.000Z', leave_by_at: '2026-09-12T17:25:00.000Z',
      movement: 'departed', ...PICK, computed_at: '2026-09-12T15:52:00.000Z', alerts: {} });
    const orders = [early, job2];
    let pts = [garagePt, midPt, atA];
    const t1 = await scanAt('2026-09-12T15:55:00Z', APPLE_ENV, { orders, plans: [row1, row2], shifts: [shift], points: { 's-crew': pts } });
    assert.equal(t1.h.plans.get(EARLY_ID).state, 'arrived');
    assert.equal(depOf(t1.h, EARLY_ID), TRIP1);
    assert.equal(leftOf(t1.h, ORDER_ID), undefined);
    // The van drives 14 km on from job 1 (to job 2, or back to the garage:
    // the scan cannot tell): job 2 is still not stamped by trip 1.
    pts = [...pts, { lat: 40.85, lng: -73.45, at: '2026-09-12T17:48:00.000Z' }];
    const t2 = await scanAt('2026-09-12T17:50:00Z', APPLE_ENV, { orders, plans: copy(t1.h), shifts: [shift], points: { 's-crew': pts } });
    assert.equal(leftOf(t2.h, ORDER_ID), undefined);
    // Its phone goes quiet: job 2's garage ladder runs (as on the live
    // version for a van carrying both loads; a nag too many, never silence).
    const t3 = await scanAt('2026-09-12T18:20:00Z', APPLE_ENV, { orders, plans: copy(t2.h), shifts: [shift], points: { 's-crew': pts } });
    assert.ok(titles(t3.h).some((x) => /^Late .*: Canelle \/ Pridwin$/.test(x)), JSON.stringify(titles(t3.h)));
    // Back at the garage, then off again: a new trip stamps job 2.
    pts = [...pts, { ...atGarage, at: '2026-09-12T19:00:00.000Z' }, { ...atGarage, at: '2026-09-12T19:10:00.000Z' }];
    const t4 = await scanAt('2026-09-12T19:12:00Z', APPLE_ENV, { orders, plans: copy(t3.h), shifts: [shift], points: { 's-crew': pts } });
    assert.equal(leftOf(t4.h, ORDER_ID), undefined);
    pts = [...pts, { ...away, at: '2026-09-12T19:30:00.000Z' }];
    const t5 = await scanAt('2026-09-12T19:31:00Z', APPLE_ENV, { orders, plans: copy(t4.h), shifts: [shift], points: { 's-crew': pts } });
    assert.equal(leftOf(t5.h, ORDER_ID), '2026-09-12T19:31:00.000Z');
    // The trip is the NEWEST garage point (19:10, not 19:00).
    assert.equal(depOf(t5.h, ORDER_ID), 's-crew|gps|2026-09-12T19:10:00.000Z');
    assert.equal(depOf(t5.h, EARLY_ID), TRIP1);
  }
  // (2) Two vans. Job 1 is due first (1 PM) but leaves later (11:15 AM);
  // the Pridwin is due later (3:30 PM) but leaves first (10:55 AM, the
  // ferry). Tenth review (2026-12-09): with both jobs open, the GPS alone
  // cannot tell whose boxes left, so Hashim's GPS departure at 10:55 stamps
  // neither job, and once his phone is quiet BOTH garage ladders run (the
  // live version's behavior: a nag too many, never silence).
  {
    const early = pridwinOrder({ id: EARLY_ID, client_name: 'Jo Early', delivery_request: { date: '2026-09-12', window: '1 PM', status: 'confirmed', source: 'email', checked_at: CHECKED } });
    const PICK2 = { pickup_seen_at: '2026-09-12T14:15:00.000Z', pickup_source: 'gps' };
    const rowA = plannedRow({ order_id: EARLY_ID, window_text: '1 PM', arrive_kind: 'exact', arrive_at: '2026-09-12T17:00:00.000Z', leave_by_at: '2026-09-12T15:15:00.000Z',
      drive_seconds: 2700, static_seconds: 2500, distance_meters: 40000, has_ferry: false,
      movement: 'at_origin', ...PICK2, computed_at: '2026-09-12T14:58:00.000Z', alerts: { heads_up: {} } });
    // Thirteenth review: the Pridwin's stamp stops 10 minutes after its
    // leave-by, so the Pridwin here leaves at 11:12 AM (15:12Z), still before
    // job 1's 11:15 AM.
    const PB = '2026-09-12T15:12:00Z';
    const pOrder = orderLeavingAt(PB);
    const rowB = rowLeavingAt(PB, { movement: 'at_origin', ...PICK2, computed_at: '2026-09-12T14:58:00.000Z', alerts: { heads_up: {}, leave_now: {} } });
    // The crew's own 'Left the garage' tap on a job (pickup_source claim).
    const tapA = { ...rowA, pickup_seen_at: '2026-09-12T15:18:00.000Z', pickup_source: 'claim' };
    const tapB = { ...rowB, pickup_seen_at: '2026-09-12T14:57:00.000Z', pickup_source: 'claim' };
    const hashim = { ...crewShift, clock_in_at: '2026-09-12T14:15:00Z' };
    const pat = { ...crewShift, id: 's-pat', worker_name: 'Pat Doe', worker_email: 'pat@example.invalid', clock_in_at: '2026-09-12T15:05:00Z' };
    const hPts = [{ ...atGarage, at: '2026-09-12T14:40:00.000Z' }, { ...away, at: '2026-09-12T14:59:00.000Z' }];
    const v1 = await scanAt('2026-09-12T15:00:00Z', APPLE_ENV, { orders: [early, pOrder], plans: [rowA, rowB], shifts: [hashim], points: { 's-crew': hPts } });
    assert.equal(leftOf(v1.h, ORDER_ID), undefined);
    assert.equal(leftOf(v1.h, EARLY_ID), undefined);
    const quietGps = await scanAt('2026-09-12T15:40:00Z', APPLE_ENV, { orders: [early, pOrder], plans: copy(v1.h, { computed_at: '2026-09-12T15:38:00.000Z' }), shifts: [hashim], points: { 's-crew': hPts } });
    assert.ok(titles(quietGps.h).some((x) => /^Late .*: Early \/ Pridwin$/.test(x)), JSON.stringify(titles(quietGps.h)));
    assert.ok(titles(quietGps.h).some((x) => /^Late .*: Canelle \/ Pridwin$/.test(x)), JSON.stringify(titles(quietGps.h)));
    // Hashim taps 'Left the garage' on the Pridwin: his trip stamps the
    // Pridwin, not job 1, and job 1's garage ladder keeps running. Pat
    // then leaves with job 1 and taps it: the Pridwin (another van's) is
    // skipped and Pat's trip stamps job 1.
    const c1 = await scanAt('2026-09-12T15:00:00Z', APPLE_ENV, { orders: [early, pOrder], plans: [rowA, tapB], shifts: [hashim], points: { 's-crew': hPts } });
    assert.equal(leftOf(c1.h, ORDER_ID), '2026-09-12T15:00:00.000Z');
    assert.equal(c1.h.plans.get(ORDER_ID).alerts.left_garage_shift, 's-crew');
    assert.equal(leftOf(c1.h, EARLY_ID), undefined);
    const pPts = [{ ...atGarage, at: '2026-09-12T15:10:00.000Z' }, { lat: away.lat + 0.01, lng: away.lng, at: '2026-09-12T15:19:00.000Z' }];
    const c2plans = copy(c1.h, { computed_at: '2026-09-12T15:18:00.000Z' }).map((r) => (r.order_id === EARLY_ID ? { ...r, pickup_seen_at: tapA.pickup_seen_at, pickup_source: 'claim' } : r));
    const c2 = await scanAt('2026-09-12T15:20:00Z', APPLE_ENV, { orders: [early, pOrder], plans: c2plans, shifts: [hashim, pat], points: { 's-crew': hPts, 's-pat': pPts } });
    assert.equal(leftOf(c2.h, EARLY_ID), '2026-09-12T15:20:00.000Z');
    assert.equal(c2.h.plans.get(EARLY_ID).alerts.left_garage_shift, 's-pat');
    assert.equal(c2.h.plans.get(ORDER_ID).alerts.left_garage_shift, 's-crew');
    // Without Pat's tap, job 1 is never stamped by his GPS trip while the
    // Pridwin is still open.
    const c2gps = await scanAt('2026-09-12T15:20:00Z', APPLE_ENV, { orders: [early, pOrder], plans: copy(c1.h, { computed_at: '2026-09-12T15:18:00.000Z' }), shifts: [hashim, pat], points: { 's-crew': hPts, 's-pat': pPts } });
    assert.equal(leftOf(c2gps.h, EARLY_ID), undefined);
    // Hashim's phone goes quiet and nobody else is out: job 1 (no stamp)
    // gets its garage ladder, the tapped Pridwin stays quiet.
    const quiet = await scanAt('2026-09-12T15:40:00Z', APPLE_ENV, { orders: [early, pOrder], plans: copy(c1.h, { computed_at: '2026-09-12T15:38:00.000Z' }), shifts: [hashim], points: { 's-crew': hPts } });
    assert.ok(titles(quiet.h).some((x) => /^Late .*: Early \/ Pridwin$/.test(x)), JSON.stringify(titles(quiet.h)));
    assert.ok(!titles(quiet.h).some((x) => /^Late .*: Canelle \/ Pridwin$/.test(x)), JSON.stringify(titles(quiet.h)));
    // Hashim (holding the Pridwin's stamp) goes back to the garage and
    // leaves again, and job 1 is tapped. His new trip is not ranked past
    // his own Pridwin stamp, so it does not stamp job 1 (the safe side).
    const hBack = [...hPts, { ...atGarage, at: '2026-09-12T15:30:00.000Z' }, { ...away, at: '2026-09-12T15:40:00.000Z' }];
    const backAgain = await scanAt('2026-09-12T15:41:00Z', APPLE_ENV, { orders: [early, pOrder],
      // (Thirteenth review: the Pridwin's stamp is the 11:35 AM one here, so
      // it is still inside its 10 minutes after its leave-by at 11:41.)
      plans: copy(c1.h, { computed_at: '2026-09-12T15:39:00.000Z' }).map((r) => (r.order_id === EARLY_ID ? { ...r, pickup_seen_at: '2026-09-12T15:35:00.000Z', pickup_source: 'claim' } : { ...r, alerts: { ...r.alerts, left_garage_at: '2026-09-12T15:35:00.000Z' } })), shifts: [hashim], points: { 's-crew': hBack } });
    assert.equal(backAgain.h.plans.get(ORDER_ID).alerts.left_garage_shift, 's-crew');
    assert.equal(leftOf(backAgain.h, EARLY_ID), undefined);
    // (2b) Both vans in one tick, the second loaded 20 minutes earlier, both
    // jobs tapped: the Pridwin is stamped by Hashim, and the job read next in
    // the same tick is stamped by Pat (the first stamp is already in memory).
    const pEarly = [{ ...atGarage, at: '2026-09-12T14:20:00.000Z' }, { lat: away.lat + 0.01, lng: away.lng, at: '2026-09-12T14:58:00.000Z' }];
    const both = await scanAt('2026-09-12T15:00:00Z', APPLE_ENV, { orders: [pOrder, early], plans: [{ ...tapA, pickup_seen_at: '2026-09-12T14:55:00.000Z' }, tapB], shifts: [hashim, pat], points: { 's-crew': hPts, 's-pat': pEarly } });
    assert.equal(both.h.plans.get(ORDER_ID).alerts.left_garage_shift, 's-crew');
    assert.equal(both.h.plans.get(EARLY_ID).alerts.left_garage_shift, 's-pat');
    // The same tick with GPS only: neither job is stamped.
    const bothGps = await scanAt('2026-09-12T15:00:00Z', APPLE_ENV, { orders: [pOrder, early], plans: [rowA, rowB], shifts: [hashim, pat], points: { 's-crew': hPts, 's-pat': pEarly } });
    assert.equal(leftOf(bothGps.h, ORDER_ID), undefined);
    assert.equal(leftOf(bothGps.h, EARLY_ID), undefined);
    // (2c) Two phones in ONE van: driver and helper leave the garage
    // together (garage points two minutes apart) with the Pridwin tapped.
    // Only the tapped job is stamped; the helper's phone never vouches for
    // the other job, that tick or the next.
    const helper = { ...pat, clock_in_at: '2026-09-12T14:16:00Z' };
    const helpPts = [{ ...atGarage, at: '2026-09-12T14:42:00.000Z' }, { lat: away.lat + 0.0005, lng: away.lng, at: '2026-09-12T14:58:00.000Z' }];
    const van1 = await scanAt('2026-09-12T15:00:00Z', APPLE_ENV, { orders: [pOrder, early], plans: [rowA, tapB], shifts: [hashim, helper], points: { 's-crew': hPts, 's-pat': helpPts } });
    assert.equal(leftOf(van1.h, ORDER_ID), '2026-09-12T15:00:00.000Z');
    assert.equal(leftOf(van1.h, EARLY_ID), undefined);
    const van2 = await scanAt('2026-09-12T15:05:00Z', APPLE_ENV, { orders: [pOrder, early], plans: copy(van1.h), shifts: [hashim, helper],
      points: { 's-crew': [...hPts, { ...away, at: '2026-09-12T15:04:00.000Z' }], 's-pat': [...helpPts, { lat: away.lat + 0.0005, lng: away.lng, at: '2026-09-12T15:04:00.000Z' }] } });
    assert.equal(leftOf(van2.h, EARLY_ID), undefined);
    // Both jobs tapped, two phones in one van: the helper's phone is the
    // same trip, so it never stamps job 1 either.
    const van1tap = await scanAt('2026-09-12T15:00:00Z', APPLE_ENV, { orders: [pOrder, early], plans: [{ ...tapA, pickup_seen_at: '2026-09-12T14:58:00.000Z' }, tapB], shifts: [hashim, helper], points: { 's-crew': hPts, 's-pat': helpPts } });
    assert.equal(leftOf(van1tap.h, ORDER_ID), '2026-09-12T15:00:00.000Z');
    assert.equal(leftOf(van1tap.h, EARLY_ID), undefined);
    // (2d) Tenth review: two phones in one van whose last garage points are
    // 80 minutes apart (the helper's phone sat at the garage early, the
    // driver loaded later) read as two trips. GPS only: neither job is
    // stamped, so neither garage ladder goes silent.
    const help80 = [{ ...atGarage, at: '2026-09-12T13:20:00.000Z' }, { lat: away.lat + 0.0005, lng: away.lng, at: '2026-09-12T14:58:00.000Z' }];
    const twophone = await scanAt('2026-09-12T15:00:00Z', APPLE_ENV, { orders: [pOrder, early], plans: [rowA, rowB], shifts: [hashim, { ...helper, clock_in_at: '2026-09-12T13:10:00Z' }], points: { 's-crew': hPts, 's-pat': help80 } });
    assert.equal(leftOf(twophone.h, ORDER_ID), undefined);
    assert.equal(leftOf(twophone.h, EARLY_ID), undefined);
    const twophoneQuiet = await scanAt('2026-09-12T15:40:00Z', APPLE_ENV, { orders: [pOrder, early], plans: copy(twophone.h, { computed_at: '2026-09-12T15:38:00.000Z' }), shifts: [hashim, { ...helper, clock_in_at: '2026-09-12T13:10:00Z' }], points: { 's-crew': hPts, 's-pat': help80 } });
    assert.ok(titles(twophoneQuiet.h).some((x) => /^Late .*: Early \/ Pridwin$/.test(x)), JSON.stringify(titles(twophoneQuiet.h)));
    assert.ok(titles(twophoneQuiet.h).some((x) => /^Late .*: Canelle \/ Pridwin$/.test(x)), JSON.stringify(titles(twophoneQuiet.h)));
  }
  // (3) A time change while the van is out only clears the stamp: the van
  // left with job 1's boxes (the crew tapped 'Left the garage' on job 1;
  // tenth review: GPS alone stamps nothing while two jobs are open), then
  // job 1 moved to 6 PM (now leaving after the Pridwin). Job 1's stamp is
  // cleared but its trip id stays, and the Pridwin (boxes at the garage) is
  // never stamped by that trip, so its ladder runs once the phone is quiet.
  {
    const nowIso = '2026-09-12T15:25:00Z';
    const NAGGED = { heads_up: {}, leave_now: {}, late_10: {} };
    const PICKUP = { pickup_seen_at: '2026-09-12T14:40:00+00:00', pickup_source: 'gps' };
    const early = (window) => pridwinOrder({ id: EARLY_ID, client_name: 'Jo Early', delivery_request: { date: '2026-09-12', window, status: 'confirmed', source: 'email', checked_at: CHECKED } });
    const earlyRow = plannedRow({ order_id: EARLY_ID, window_text: '12 PM', arrive_kind: 'exact', arrive_at: '2026-09-12T16:00:00.000Z', leave_by_at: '2026-09-12T11:25:00.000Z', movement: 'departed', ...PICKUP, computed_at: '2026-09-12T15:22:00+00:00', alerts: { ...NAGGED, late_30: {}, late_60: {}, late_120: {}, late_180: {} } });
    const pridwinRow = plannedRow({ movement: 'departed', ...PICKUP, computed_at: '2026-09-12T15:22:00+00:00', alerts: { ...NAGGED } });
    const pts = [fresh(away, nowIso, 1), fresh(atGarage, nowIso, 30)];
    const off = await scanAt(nowIso, APPLE_ENV, { orders: [early('12 PM'), pridwinOrder()], plans: [{ ...earlyRow, pickup_seen_at: '2026-09-12T14:58:00.000Z', pickup_source: 'claim' }, pridwinRow], shifts: [crewShift], points: { 's-crew': pts } });
    const TRIP = 's-crew|gps|' + new Date(T(nowIso) - 30 * MIN).toISOString();
    assert.equal(leftOf(off.h, EARLY_ID), '2026-09-12T15:25:00.000Z');
    assert.equal(depOf(off.h, EARLY_ID), TRIP);
    const moved = await scanAt('2026-09-12T15:30:00Z', APPLE_ENV, { orders: [early('6 PM'), pridwinOrder()], plans: copy(off.h), shifts: [crewShift], points: { 's-crew': pts } });
    assert.equal(moved.h.plans.get(EARLY_ID).arrive_at, '2026-09-12T22:00:00.000Z');
    assert.equal(leftOf(moved.h, EARLY_ID), undefined);
    assert.equal(depOf(moved.h, EARLY_ID), TRIP);
    assert.equal(leftOf(moved.h, ORDER_ID), undefined);
    // The crew tapped the Pridwin too: the trip that carried job 1 still
    // never stamps it (one trip, one job).
    const movedTap = await scanAt('2026-09-12T15:30:00Z', APPLE_ENV, { orders: [early('6 PM'), pridwinOrder()],
      plans: copy(off.h).map((r) => (r.order_id === ORDER_ID ? { ...r, pickup_seen_at: '2026-09-12T15:00:00.000Z', pickup_source: 'claim' } : r)), shifts: [crewShift], points: { 's-crew': pts } });
    assert.equal(leftOf(movedTap.h, ORDER_ID), undefined);
    const later = await scanAt('2026-09-12T16:05:00Z', APPLE_ENV, { orders: [early('6 PM'), pridwinOrder()], plans: copy(moved.h), shifts: [crewShift], points: { 's-crew': pts } });
    assert.equal(leftOf(later.h, ORDER_ID), undefined);
    assert.ok(titles(later.h).some((x) => /^Late .*: Canelle \/ Pridwin$/.test(x)), JSON.stringify(titles(later.h)));
  }
  // (4) A tick that read no shift keeps the saved movement (the card does
  // not flip to a garage Late count), and ARRIVAL MISSED on a tick whose
  // only shift's GPS read failed still says the boxes left, with no other
  // crew's GPS time.
  {
    // (Thirteenth review: the stamp lives to 10 minutes after the 10:55 AM
    // leave-by, so the quiet tick is 11:00 AM.)
    const nowIso = '2026-09-12T15:00:00Z';
    const LEFT = { left_garage_at: '2026-09-12T14:45:00.000Z', left_garage_shift: 's-crew', left_garage_dep: 's-crew|gps|2026-09-12T14:40:00.000Z' };
    const quietRow = plannedRow({ movement: 'unknown', pickup_seen_at: '2026-09-12T14:40:00+00:00', pickup_source: 'gps', computed_at: '2026-09-12T14:58:00+00:00', alerts: { heads_up: {}, leave_now: {}, ...LEFT } });
    const noShifts = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [quietRow], shifts: [crewShift], points: { 's-crew': [fresh(away, nowIso, 60)] }, failShiftsRead: true });
    assert.equal(noShifts.h.plans.get(ORDER_ID).movement, 'unknown');
    const noTrail = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [quietRow], shifts: [crewShift], points: { 's-crew': [fresh(away, nowIso, 60)] }, failTrail: ['s-crew'] });
    assert.equal(noTrail.h.plans.get(ORDER_ID).movement, 'unknown');
    assert.equal(leftOf(noTrail.h, ORDER_ID), LEFT.left_garage_at);
    const lateIso = '2026-09-12T19:47:00Z';
    const LEFT_LATE = { left_garage_at: '2026-09-12T19:40:00.000Z', left_garage_shift: 's-crew', left_garage_dep: 's-crew|gps|2026-09-12T19:35:00.000Z' };
    const missedRow = plannedRow({ movement: 'unknown', pickup_seen_at: '2026-09-12T19:35:00+00:00', pickup_source: 'gps', computed_at: '2026-09-12T19:44:00+00:00', alerts: { heads_up: {}, leave_now: {}, late_10: {}, late_30: {}, late_60: {}, late_120: {}, late_180: {}, ...LEFT_LATE } });
    const missed = await scanAt(lateIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [missedRow], shifts: [crewShift], points: { 's-crew': [fresh(away, lateIso, 60)] }, failTrail: ['s-crew'] });
    const mq = missed.h.queuePosts();
    assert.equal(mq.length, 1);
    assert.equal(mq[0].payload.aps.alert.title, 'ARRIVAL MISSED: Canelle / Pridwin');
    assert.ok(mq[0].payload.aps.alert.body.startsWith('The boxes left the NJ garage by 3:40 PM.'), mq[0].payload.aps.alert.body);
    assert.ok(mq[0].payload.aps.alert.body.includes('(no GPS)'), mq[0].payload.aps.alert.body);
    // The van's shift unread beside a quiet helper far away: the words come
    // from the stamp and the GPS time is not the helper's.
    const helper = { ...crewShift, id: 's-help', worker_name: 'Pat Doe', worker_email: 'pat@example.invalid' };
    const besideHelper = await scanAt(lateIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [missedRow], shifts: [crewShift, helper],
      points: { 's-crew': [fresh(away, lateIso, 60)], 's-help': [fresh({ lat: away.lat + 0.02, lng: away.lng }, lateIso, 90)] }, failTrail: ['s-crew'] });
    const hq = besideHelper.h.queuePosts();
    assert.equal(hq.length, 1);
    assert.equal(hq[0].payload.aps.alert.title, 'ARRIVAL MISSED: Canelle / Pridwin');
    assert.ok(hq[0].payload.aps.alert.body.startsWith('The boxes left the NJ garage by 3:40 PM.'), hq[0].payload.aps.alert.body);
    assert.ok(hq[0].payload.aps.alert.body.includes('(no GPS)'), hq[0].payload.aps.alert.body);
  }
  pass('one trip vouches for one job: the trip that carried job 1 never stamps job 2 (a new garage departure does, read from its newest garage point); with two vans the job that must leave first is the one stamped and another van\'s job is skipped; two phones in one van are one trip; a time change only clears a stamp; a tick that read no shift keeps the saved movement and ARRIVAL MISSED reads the kept stamp with no other crew\'s GPS time');
}

// ── 5i. A GPS trip vouches only for the day's last open job (tenth review) ─
{
  const nowIso = '2026-09-12T15:25:00Z';
  const away = { lat: GARAGE.lat + 0.06, lng: GARAGE.lng + 0.06 }; // about 8 km out: real progress (DEPARTURE_PROGRESS_M is 5 km)
  const atGarage = { lat: GARAGE.lat + 0.0009, lng: GARAGE.lng };
  const NAGGED = { heads_up: {}, leave_now: {}, late_10: {} };
  const PICKUP = { pickup_seen_at: '2026-09-12T14:40:00+00:00', pickup_source: 'gps' };
  const pridwinRow = (extra = {}) => plannedRow({ movement: 'departed', ...PICKUP, computed_at: '2026-09-12T15:22:00+00:00', alerts: { ...NAGGED }, ...extra });
  const leftOf = (h) => h.plans.get(ORDER_ID).alerts.left_garage_at;
  const depOf = (h) => h.plans.get(ORDER_ID).alerts.left_garage_dep;
  const titles = (h) => h.queuePosts().map((q) => q.payload.aps.alert.title);
  const copy = (h) => [...h.plans.values()].map((p) => JSON.parse(JSON.stringify(p)));
  // A second job of the day that cannot be planned yet (no time on file)
  // is still open: the Pridwin's GPS departure stamps nothing.
  const NOTIME_ID = '33333333-4444-4555-8666-777777777777';
  const noTime = pridwinOrder({ id: NOTIME_ID, client_name: 'No Time', delivery_request: null, invoice_fulfillment: { read_status: 'complete', address: 'Pridwin Hotel, Shelter Island, NY, US' } });
  const leaving = [fresh(atGarage, nowIso, 30), fresh(away, nowIso, 1)];
  const open = await scanAt(nowIso, APPLE_ENV, { orders: [noTime, pridwinOrder()], plans: [pridwinRow()], shifts: [crewShift], points: { 's-crew': leaving } });
  assert.equal(open.h.plans.get(NOTIME_ID).state, 'no_time');
  assert.equal(leftOf(open.h), undefined);
  // The day's only job: the same departure stamps it.
  const sole = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [pridwinRow()], shifts: [crewShift], points: { 's-crew': leaving } });
  assert.equal(leftOf(sole.h), '2026-09-12T15:25:00.000Z');
  assert.equal(depOf(sole.h), 's-crew|gps|' + new Date(T(nowIso) - 30 * MIN).toISOString());
  // Forgotten item: the stamped van came back to the garage. The stamp is
  // cleared (its trip id stays on the row) and the garage ladder runs.
  const TRIP1 = 's-crew|gps|2026-09-12T14:40:00.000Z';
  const stamped = pridwinRow({ alerts: { ...NAGGED, left_garage_at: '2026-09-12T14:45:00.000Z', left_garage_shift: 's-crew', left_garage_dep: TRIP1 } });
  const trail = [{ ...atGarage, at: '2026-09-12T14:40:00.000Z' }, { ...away, at: '2026-09-12T14:50:00.000Z' }, { ...atGarage, at: '2026-09-12T15:23:00.000Z' }];
  const back = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [stamped], shifts: [crewShift], points: { 's-crew': trail } });
  assert.equal(leftOf(back.h), undefined);
  assert.equal(depOf(back.h), TRIP1);
  // It leaves again with its phone quiet on the way out: nothing vouches
  // for the boxes, so the garage ladder keeps running.
  const quietOut = await scanAt('2026-09-12T16:10:00Z', APPLE_ENV, { orders: [pridwinOrder()], plans: copy(back.h), shifts: [crewShift], points: { 's-crew': trail } });
  assert.equal(leftOf(quietOut.h), undefined);
  assert.ok(titles(quietOut.h).some((x) => /^Late .*: Canelle \/ Pridwin$/.test(x)), JSON.stringify(titles(quietOut.h)));
  // It leaves again and the GPS sees it: the new garage visit is a new
  // trip and stamps the job again.
  const again = await scanAt('2026-09-12T15:31:00Z', APPLE_ENV, { orders: [pridwinOrder()], plans: copy(back.h), shifts: [crewShift], points: { 's-crew': [...trail, { ...away, at: '2026-09-12T15:30:00.000Z' }] } });
  assert.equal(leftOf(again.h), '2026-09-12T15:31:00.000Z');
  assert.equal(depOf(again.h), 's-crew|gps|2026-09-12T15:23:00.000Z');
  // A crew tap on THIS job today stamps it even with another job open; a
  // tap from yesterday does not.
  const tapToday = await scanAt(nowIso, APPLE_ENV, { orders: [noTime, pridwinOrder()], plans: [pridwinRow({ pickup_seen_at: '2026-09-12T15:00:00.000Z', pickup_source: 'claim' })], shifts: [crewShift], points: { 's-crew': leaving } });
  assert.equal(leftOf(tapToday.h), '2026-09-12T15:25:00.000Z');
  const tapYesterday = await scanAt(nowIso, APPLE_ENV, { orders: [noTime, pridwinOrder()], plans: [pridwinRow({ pickup_seen_at: '2026-09-11T20:00:00.000Z', pickup_source: 'claim' })], shifts: [crewShift], points: { 's-crew': leaving } });
  assert.equal(leftOf(tapYesterday.h), undefined);
  // A job on another day blocks nothing.
  const TOMORROW_ID = '44444444-5555-4666-8777-888888888888';
  const tomorrow = pridwinOrder({ id: TOMORROW_ID, client_name: 'Tom Morrow', delivery_at_utc: '2026-09-13T00:00:00+00:00', event_start_at: '2026-09-13T00:00:00+00:00',
    delivery_request: { date: '2026-09-13', window: '12 PM', status: 'confirmed', source: 'email', checked_at: '2026-09-06T19:29:22.762Z' },
    invoice_fulfillment: { read_status: 'complete', address: 'Pridwin Hotel, Shelter Island, NY, US', delivery_date: '2026-09-13' } });
  const withTomorrow = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder(), tomorrow], plans: [pridwinRow()], shifts: [crewShift], points: { 's-crew': leaving } });
  assert.equal(leftOf(withTomorrow.h), '2026-09-12T15:25:00.000Z');
  // A closed job counts as done: a trip newer than its arrival stamps the
  // Pridwin; with no arrival time on it the trip cannot be shown to be
  // newer, so nothing is stamped.
  const EARLY_ID = '11111111-2222-4333-8444-555555555555';
  const early = pridwinOrder({ id: EARLY_ID, client_name: 'Jo Early', delivery_request: { date: '2026-09-12', window: '12 PM', status: 'confirmed', source: 'email', checked_at: '2026-09-06T19:29:22.762Z' } });
  const closedRow = (alerts) => plannedRow({ order_id: EARLY_ID, window_text: '12 PM', arrive_kind: 'exact', arrive_at: '2026-09-12T16:00:00.000Z', leave_by_at: '2026-09-12T11:25:00.000Z', state: 'closed', movement: 'arrived', alerts });
  const closedDone = await scanAt(nowIso, APPLE_ENV, { orders: [early, pridwinOrder()], plans: [closedRow({ arrived_at: '2026-09-12T14:00:00.000Z' }), pridwinRow()], shifts: [crewShift], points: { 's-crew': leaving } });
  assert.equal(closedDone.h.plans.get(EARLY_ID).state, 'closed');
  assert.equal(leftOf(closedDone.h), '2026-09-12T15:25:00.000Z');
  const closedNoTime = await scanAt(nowIso, APPLE_ENV, { orders: [early, pridwinOrder()], plans: [closedRow({}), pridwinRow()], shifts: [crewShift], points: { 's-crew': leaving } });
  assert.equal(leftOf(closedNoTime.h), undefined);
  // An arrival in another market blocks nothing.
  const VEGAS_ID = '22222222-3333-4444-8555-666666666666';
  const vegasOrder = pridwinOrder({ id: VEGAS_ID, client_name: 'Vee Gas', market: 'vegas', venue: 'Bellagio', delivery_notes: '', delivery_request: { date: '2026-09-12', window: '12 PM', status: 'confirmed', source: 'email', checked_at: '2026-09-06T19:29:22.762Z' }, invoice_fulfillment: { read_status: 'complete', address: 'Bellagio, 3600 S Las Vegas Blvd, Las Vegas, NV 89109', delivery_date: '2026-09-12' } });
  const vegasDone = plannedRow({ order_id: VEGAS_ID, market: 'vegas', window_text: '12 PM', arrive_kind: 'exact', arrive_at: '2026-09-12T19:00:00.000Z', dest_lat: 36.11, dest_lng: -115.17, state: 'arrived', movement: 'arrived', alerts: { arrived_at: '2026-09-12T15:20:00.000Z' } });
  const withVegas = await scanAt(nowIso, APPLE_ENV, { orders: [vegasOrder, pridwinOrder()], plans: [vegasDone, pridwinRow()], shifts: [crewShift], points: { 's-crew': leaving } });
  assert.equal(withVegas.h.plans.get(VEGAS_ID).state, 'arrived');
  assert.equal(leftOf(withVegas.h), '2026-09-12T15:25:00.000Z');
  pass('tenth review: a GPS trip vouches only for the day\'s last open job (a job that cannot be planned yet is open, another day or market blocks nothing, a closed job needs its arrival time); a crew tap today stamps its own job, yesterday\'s does not; the day\'s only job is stamped; a van back for a forgotten item is cleared, nags while quiet on the way out, and is stamped again by its new garage visit');
}

// ── 5j. Eleventh review: a job done today still counts after it leaves the orders read; a moved job plans fresh; with no garage a crew leaves only by moving off its own clock-in ─
{
  const nowIso = '2026-09-12T15:25:00Z';
  const away = { lat: GARAGE.lat + 0.06, lng: GARAGE.lng + 0.06 }; // about 8 km out: real progress (DEPARTURE_PROGRESS_M is 5 km)
  const atGarage = { lat: GARAGE.lat + 0.0009, lng: GARAGE.lng };
  const NAGGED = { heads_up: {}, leave_now: {}, late_10: {} };
  const PICKUP = { pickup_seen_at: '2026-09-12T14:40:00+00:00', pickup_source: 'gps' };
  const pridwinRow = (extra = {}) => plannedRow({ movement: 'departed', ...PICKUP, computed_at: '2026-09-12T15:22:00+00:00', alerts: { ...NAGGED }, ...extra });
  const leftOf = (h) => h.plans.get(ORDER_ID).alerts.left_garage_at;
  const titles = (h) => h.queuePosts().map((q) => q.payload.aps.alert.title);
  const copy = (h) => [...h.plans.values()].map((p) => JSON.parse(JSON.stringify(p)));
  const lateNag = (h) => titles(h).some((x) => /^Late .*: Canelle \/ Pridwin$/.test(x));
  // While a phone reports from away from the garage after today's pickup,
  // the Pridwin reads 'departed' and its garage ladder waits (only running
  // late and missed can fire). The stamp is what would keep it silent
  // after that phone goes quiet, so each case checks no stamp on the live
  // tick and the garage ladder 20 minutes later with the phone quiet.
  const quietLater = (h, orders, pts) => scanAt('2026-09-12T15:45:00Z', APPLE_ENV, { orders, plans: copy(h), shifts: [crewShift], points: { 's-crew': pts } });
  // Job 1 (Hudson Yards, 11 AM) left the garage at 10:40 AM and arrived at
  // 11:10 AM; then the owner marked it Fulfilled, so it left the orders read.
  const EARLY_ID = '11111111-2222-4333-8444-555555555555';
  const STOP = { lat: 40.7536, lng: -74.0011 };
  const HUDSON = 'Hudson Yards, 500 W 33rd St, New York, NY 10001, US';
  const earlyRow = (extra = {}) => plannedRow({ order_id: EARLY_ID, window_text: '11 AM', arrive_kind: 'exact', arrive_at: '2026-09-12T15:00:00.000Z', leave_by_at: '2026-09-12T13:20:00.000Z',
    dest_address: HUDSON, dest_lat: STOP.lat, dest_lng: STOP.lng, drive_seconds: 2400, static_seconds: 2000, distance_meters: 30000, has_ferry: false,
    state: 'arrived', movement: 'arrived', alerts: { arrived_at: '2026-09-12T15:10:00.000Z' }, ...extra });
  const morning = [{ ...atGarage, at: '2026-09-12T14:40:00.000Z' }, { ...away, at: '2026-09-12T14:55:00.000Z' }, { ...STOP, at: '2026-09-12T15:10:00.000Z' }];
  // (a) The van is still parked at job 1: nothing vouches for the
  // Pridwin's boxes, which are still at the garage. Its ladder runs.
  const parkedPts = [...morning, { ...STOP, at: '2026-09-12T15:24:00.000Z' }];
  const parked = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [earlyRow(), pridwinRow()], shifts: [crewShift], points: { 's-crew': parkedPts } });
  assert.equal(leftOf(parked.h), undefined);
  const parkedQuiet = await quietLater(parked.h, [pridwinOrder()], parkedPts);
  assert.equal(leftOf(parkedQuiet.h), undefined);
  assert.ok(lateNag(parkedQuiet.h), JSON.stringify(titles(parkedQuiet.h)));
  // (a2) A crew tap on the Pridwin while still parked at job 1: the stamp
  // waits until the van moves on from job 1's stop, though job 1 left the
  // orders read; driving on, it stamps.
  const tapped = pridwinRow({ pickup_seen_at: '2026-09-12T15:20:00.000Z', pickup_source: 'claim' });
  const tapParked = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [earlyRow(), tapped], shifts: [crewShift], points: { 's-crew': parkedPts } });
  assert.equal(leftOf(tapParked.h), undefined);
  // (b) It drove on from job 1 without going back to the garage: the
  // morning trip carried job 1's boxes, so it still vouches for nothing.
  const onwardPts = [...morning, { lat: STOP.lat + 0.05, lng: STOP.lng, at: '2026-09-12T15:24:00.000Z' }];
  const onward = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [earlyRow(), pridwinRow()], shifts: [crewShift], points: { 's-crew': onwardPts } });
  assert.equal(leftOf(onward.h), undefined);
  const tapOnward = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [earlyRow(), tapped], shifts: [crewShift], points: { 's-crew': onwardPts } });
  assert.equal(leftOf(tapOnward.h), '2026-09-12T15:25:00.000Z');
  const onwardQuiet = await quietLater(onward.h, [pridwinOrder()], onwardPts);
  assert.equal(leftOf(onwardQuiet.h), undefined);
  assert.ok(lateNag(onwardQuiet.h), JSON.stringify(titles(onwardQuiet.h)));
  // (c) It went back to the garage after job 1 and left again: a new trip,
  // newer than the arrival, stamps the Pridwin.
  const reload = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [earlyRow(), pridwinRow()], shifts: [crewShift], points: { 's-crew': [...morning, { ...atGarage, at: '2026-09-12T15:18:00.000Z' }, { ...away, at: '2026-09-12T15:24:00.000Z' }] } });
  assert.equal(leftOf(reload.h), '2026-09-12T15:25:00.000Z');
  // (d) Job 1 arrived, then its date moved to tomorrow: it plans fresh on
  // its new day (not arrived), and its arrival today still keeps the
  // morning trip from vouching for the Pridwin.
  const earlyTomorrow = pridwinOrder({ id: EARLY_ID, client_name: 'Jo Early', venue: 'Hudson Yards', delivery_notes: '',
    delivery_at_utc: '2026-09-13T00:00:00+00:00', event_start_at: '2026-09-13T00:00:00+00:00',
    delivery_request: { date: '2026-09-13', window: '11 AM', status: 'confirmed', source: 'email', checked_at: '2026-09-06T19:29:22.762Z' },
    invoice_fulfillment: { read_status: 'complete', address: HUDSON, delivery_date: '2026-09-13' } });
  const moved = await scanAt(nowIso, APPLE_ENV, { orders: [earlyTomorrow, pridwinOrder()], plans: [earlyRow(), pridwinRow()], shifts: [crewShift], points: { 's-crew': onwardPts } });
  const movedRow = moved.h.plans.get(EARLY_ID);
  assert.equal(movedRow.plan_date, '2026-09-13');
  assert.equal(movedRow.state, 'planned');
  assert.equal(movedRow.alerts.arrived_at, undefined);
  assert.equal(movedRow.alerts.arrived_prev_at, '2026-09-12T15:10:00.000Z');
  assert.equal(leftOf(moved.h), undefined);
  const movedQuiet = await quietLater(moved.h, [earlyTomorrow, pridwinOrder()], onwardPts);
  assert.equal(leftOf(movedQuiet.h), undefined);
  assert.equal(movedQuiet.h.plans.get(EARLY_ID).alerts.arrived_prev_at, '2026-09-12T15:10:00.000Z');
  assert.ok(lateNag(movedQuiet.h), JSON.stringify(titles(movedQuiet.h)));
  // The phone live again, still no new garage visit: the kept arrival
  // still blocks the morning trip.
  const livePts = [...onwardPts, { lat: STOP.lat + 0.06, lng: STOP.lng, at: '2026-09-12T15:49:00.000Z' }];
  const movedLive = await scanAt('2026-09-12T15:50:00Z', APPLE_ENV, { orders: [earlyTomorrow, pridwinOrder()], plans: copy(movedQuiet.h), shifts: [crewShift], points: { 's-crew': livePts } });
  assert.equal(leftOf(movedLive.h), undefined);
  // A coordinator time for the moved job keeps the kept arrival.
  const movedAlt = await scanAt('2026-09-12T15:55:00Z', APPLE_ENV, { orders: [earlyTomorrow, pridwinOrder()], plans: copy(movedLive.h), shifts: [crewShift],
    points: { 's-crew': [...livePts, { lat: STOP.lat + 0.06, lng: STOP.lng, at: '2026-09-12T15:54:00.000Z' }] },
    proposals: [{ order_id: EARLY_ID, intake_id: 'intake-9', proposed_arrive_at: '2026-09-13T14:30:00+00:00', proposed_label: '10:30 AM' }] });
  assert.equal(movedAlt.h.plans.get(EARLY_ID).alt_arrive_at, '2026-09-13T14:30:00.000Z');
  assert.equal(movedAlt.h.plans.get(EARLY_ID).alerts.arrived_prev_at, '2026-09-12T15:10:00.000Z');
  assert.equal(leftOf(movedAlt.h), undefined);
  // An arrived row with no arrival stamp (an older row) plans fresh on a
  // new date too.
  const movedNoStamp = await scanAt(nowIso, APPLE_ENV, { orders: [earlyTomorrow, pridwinOrder()], plans: [earlyRow({ alerts: {} }), pridwinRow()], shifts: [crewShift], points: { 's-crew': onwardPts } });
  assert.equal(movedNoStamp.h.plans.get(EARLY_ID).state, 'planned');
  // A row already on the new day whose arrival was the day before (a crew
  // at the venue a day early) plans fresh on its day.
  const earlyArrived = await scanAt('2026-09-13T14:00:00Z', APPLE_ENV, { orders: [earlyTomorrow], shifts: [], points: {},
    plans: [earlyRow({ plan_date: '2026-09-13', arrive_at: '2026-09-13T15:00:00.000Z', leave_by_at: '2026-09-13T13:20:00.000Z', alerts: { arrived_at: '2026-09-12T19:20:00.000Z' } })] });
  assert.equal(earlyArrived.h.plans.get(EARLY_ID).state, 'planned');
  // On its new day nobody has reached it, so its own ladder runs.
  const nextDay = await scanAt('2026-09-13T14:00:00Z', APPLE_ENV, { orders: [earlyTomorrow], plans: copy(movedQuiet.h), shifts: [], points: {} });
  assert.equal(nextDay.h.plans.get(EARLY_ID).state, 'planned');
  assert.ok(titles(nextDay.h).some((x) => /Early \/ Hudson$/.test(x)), JSON.stringify(titles(nextDay.h)));
  // (e) Vegas (no garage): Lian delivered job 1 and her phone went quiet
  // there; a second crew clocks in at home, 5 km from where Lian clocked in
  // (the market's start point), and does not move. They have not left with
  // job 2's boxes: job 2 gets LEAVE NOW and then Late 10, never a departure
  // stamp. (Before, the second crew read 'departed' from Lian's spot.)
  const lianQuiet = [{ lat: 36.1265, lng: -115.1655, at: '2026-09-12T16:52:00.000Z' }];
  const VEGAS_ID = '22222222-3333-4444-8555-666666666666';
  const VEGAS2_ID = '55555555-6666-4777-8888-999999999999';
  const vegasReq = (window) => ({ date: '2026-09-12', window, status: 'confirmed', source: 'email', checked_at: '2026-09-06T19:29:22.762Z' });
  const vegasFul = { read_status: 'complete', address: 'Bellagio, 3600 S Las Vegas Blvd, Las Vegas, NV 89109', delivery_date: '2026-09-12' };
  const vegas1 = pridwinOrder({ id: VEGAS_ID, client_name: 'Vee Gas', market: 'vegas', venue: 'Bellagio', delivery_notes: '', delivery_request: vegasReq('9 AM'), invoice_fulfillment: vegasFul });
  const vegas2 = pridwinOrder({ id: VEGAS2_ID, client_name: 'Wyn Second', market: 'vegas', venue: 'Bellagio', delivery_notes: '', delivery_request: vegasReq('12 PM'), invoice_fulfillment: vegasFul });
  const vegas1Done = plannedRow({ order_id: VEGAS_ID, market: 'vegas', window_text: '9 AM', arrive_kind: 'exact', arrive_at: '2026-09-12T16:00:00.000Z', dest_lat: 36.1265, dest_lng: -115.1655,
    origin_kind: 'clock_in', state: 'arrived', movement: 'arrived', alerts: { arrived_at: '2026-09-12T16:50:00.000Z' } });
  const lian = { id: 's-lian', worker_name: 'Lian Alpuerto', worker_email: 'vegas@example.invalid', market: 'vegas', clock_in_at: '2026-09-12T15:00:00Z', clock_in_lat: 36.10, clock_in_lng: -115.20 };
  const second = { id: 's-vegas2', worker_name: 'Rey Ortiz', worker_email: 'vegas@example.invalid', market: 'vegas', clock_in_at: '2026-09-12T17:00:00Z', clock_in_lat: 36.145, clock_in_lng: -115.20 };
  let vegasPlans = [vegas1Done];
  const vegasTitles = [];
  for (const iso of ['2026-09-12T17:30:00Z', '2026-09-12T17:46:00Z', '2026-09-12T17:57:00Z']) {
    const { h } = await scanAt(iso, APPLE_ENV, { orders: [vegas1, vegas2], plans: vegasPlans, shifts: [lian, second],
      points: { 's-lian': lianQuiet, 's-vegas2': [fresh({ lat: 36.145, lng: -115.20 }, iso, 1)] } });
    assert.equal(h.plans.get(VEGAS2_ID).movement, 'at_origin', iso);
    vegasPlans = copy(h);
    assert.equal(h.plans.get(VEGAS2_ID).alerts.left_garage_at, undefined, iso);
    vegasTitles.push(...titles(h).filter((x) => /Wyn Second|Second \//.test(x) || /Bellagio$/.test(x)));
  }
  assert.ok(vegasTitles.some((x) => /^LEAVE NOW/.test(x)), JSON.stringify(vegasTitles));
  assert.ok(vegasTitles.some((x) => /^Late 10 min/.test(x)), JSON.stringify(vegasTitles));
  // The same crew driving off from its own clock-in spot does leave: job 2
  // is stamped.
  const drove = await scanAt('2026-09-12T17:30:00Z', APPLE_ENV, { orders: [vegas1, vegas2], plans: [vegas1Done], shifts: [lian, second],
    points: { 's-lian': lianQuiet, 's-vegas2': [{ lat: 36.145, lng: -115.20, at: '2026-09-12T17:10:00.000Z' }, fresh({ lat: 36.20, lng: -115.20 }, '2026-09-12T17:30:00Z', 1)] } });
  assert.equal(drove.h.plans.get(VEGAS2_ID).alerts.left_garage_at, '2026-09-12T17:30:00.000Z');
  assert.equal(drove.h.plans.get(VEGAS2_ID).alerts.left_garage_dep, 's-vegas2|clockin|2026-09-12T17:00:00.000Z');
  // (f) A crew at today's stop never marks tomorrow's job at the same
  // venue as arrived.
  const TOMORROW_ID = '44444444-5555-4666-8777-888888888888';
  const tomorrowHere = pridwinOrder({ id: TOMORROW_ID, client_name: 'Tom Morrow', delivery_at_utc: '2026-09-13T00:00:00+00:00', event_start_at: '2026-09-13T00:00:00+00:00',
    delivery_request: { date: '2026-09-13', window: '12 PM', status: 'confirmed', source: 'email', checked_at: '2026-09-06T19:29:22.762Z' },
    invoice_fulfillment: { read_status: 'complete', address: 'Pridwin Hotel, Shelter Island, NY, US', delivery_date: '2026-09-13' } });
  const atStop = await scanAt('2026-09-12T19:20:00Z', APPLE_ENV, { orders: [pridwinOrder(), tomorrowHere], plans: [pridwinRow()], shifts: [crewShift], points: { 's-crew': [fresh(PRIDWIN, '2026-09-12T19:20:00Z', 1)] } });
  assert.equal(atStop.h.plans.get(ORDER_ID).state, 'arrived');
  assert.equal(atStop.h.plans.get(TOMORROW_ID).state, 'planned');
  assert.equal((atStop.h.plans.get(TOMORROW_ID).alerts || {}).arrived_at, undefined);
  pass('eleventh review: a job marked Fulfilled after arriving still blocks the morning trip (van parked or driving on), a new garage visit stamps; a job moved after arriving plans fresh and keeps today\'s arrival for the trip rule; in Vegas a crew who has not moved off its own clock-in never stamps job 2');
}
// ── 5k. Twelfth review (2026-12-12): errands, expiry, stale rows, the hub, the formatter ─
{
  const away = { lat: GARAGE.lat + 0.06, lng: GARAGE.lng + 0.06 };    // about 8 km out: real progress
  const errand = { lat: GARAGE.lat + 0.018, lng: GARAGE.lng };       // about 2 km out: a coffee run
  const atGarage = { lat: GARAGE.lat + 0.002, lng: GARAGE.lng };
  const copy = (h) => [...h.plans.values()].map((p) => JSON.parse(JSON.stringify(p)));
  const titles = (h) => h.queuePosts().map((q) => q.payload.aps.alert.title);
  const lateNag = (h) => titles(h).some((x) => /^Late .*: Canelle \/ Pridwin$/.test(x));
  const leftOf = (h, id = ORDER_ID) => h.plans.get(id).alerts.left_garage_at;
  // (a) A short errand with a phone that then goes quiet never stamps a
  // departure: the boxes stay at the garage and the late ladder keeps running.
  const nowIso = '2026-09-12T16:00:00Z';
  const row = plannedRow({ alerts: { heads_up: {}, leave_now: {}, late_10: {}, late_30: {} }, computed_at: '2026-09-12T15:57:00+00:00' });
  const out = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [row], shifts: [crewShift], points: { 's-crew': [fresh(errand, nowIso, 1), fresh(atGarage, nowIso, 30)] } });
  assert.equal(leftOf(out.h), undefined);
  const quietIso = '2026-09-12T17:05:00Z';
  const quiet = await scanAt(quietIso, APPLE_ENV, { orders: [pridwinOrder()], plans: copy(out.h), shifts: [crewShift], points: { 's-crew': [fresh(errand, quietIso, 64), fresh(atGarage, quietIso, 90)] } });
  assert.equal(leftOf(quiet.h), undefined);
  assert.ok(lateNag(quiet.h), JSON.stringify(titles(quiet.h)));
  // The same trip with real progress (8 km out) does stamp, as before.
  const real = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [row], shifts: [crewShift], points: { 's-crew': [fresh(away, nowIso, 1), fresh(atGarage, nowIso, 30)] } });
  assert.equal(leftOf(real.h), '2026-09-12T16:00:00.000Z');
  // A phone seen out hours before leave-by (a 7 AM errand) never stamps, even 8 km out.
  const earlyIso = '2026-09-12T11:00:00Z';
  const early = await scanAt(earlyIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [plannedRow({ alerts: {}, computed_at: '2026-09-12T10:57:00+00:00' })], shifts: [crewShift], points: { 's-crew': [fresh(away, earlyIso, 1), fresh(atGarage, earlyIso, 30)] } });
  assert.equal(leftOf(early.h), undefined);

  // (b) A stamp counts only for its window: the drive 3h05 + ferry 30 min + 30
  // min (4h05) AND, thirteenth review, 10 minutes after the later of the stamp
  // and the garage leave-by. The stamp is 10:45 AM ET (14:45Z), leave-by 10:55
  // AM, so it holds until 11:05 AM (15:05Z). Inside it the quiet phone stays
  // silent; after it the stamp is cleared and the garage ladder runs, and
  // ARRIVAL MISSED says nobody has left (no corroboration), never 'the boxes left'.
  const OLD = { left_garage_at: '2026-09-12T14:45:00.000Z', left_garage_shift: 's-crew', left_garage_dep: 's-crew|gps|2026-09-12T14:40:00.000Z' };
  const LADDER = { heads_up: {}, leave_now: {}, late_10: {}, late_30: {}, late_60: {}, late_120: {} };
  const stamped = (computed, extra = {}) => plannedRow({ movement: 'unknown', pickup_seen_at: '2026-09-12T14:40:00+00:00', pickup_source: 'gps', computed_at: computed, alerts: { ...LADDER, ...OLD }, ...extra });
  const inside = await scanAt('2026-09-12T15:05:00Z', APPLE_ENV, { orders: [pridwinOrder()], plans: [stamped('2026-09-12T15:02:00+00:00')], shifts: [crewShift], points: { 's-crew': [fresh(away, '2026-09-12T15:05:00Z', 120)] } });
  assert.equal(leftOf(inside.h), OLD.left_garage_at);
  assert.equal(inside.h.queuePosts().length, 0);
  const justOut = await scanAt('2026-09-12T15:06:00Z', APPLE_ENV, { orders: [pridwinOrder()], plans: [stamped('2026-09-12T15:03:00+00:00', { alerts: { heads_up: {}, leave_now: {}, ...OLD } })], shifts: [crewShift], points: { 's-crew': [fresh(away, '2026-09-12T15:06:00Z', 120)] } });
  assert.equal(leftOf(justOut.h), undefined, 'one minute past the 10 minutes: the stamp is cleared');
  assert.ok(titles(justOut.h).includes('Late 10 min: Canelle / Pridwin'), JSON.stringify(titles(justOut.h)));
  const outside = await scanAt('2026-09-12T19:00:00Z', APPLE_ENV, { orders: [pridwinOrder()], plans: [stamped('2026-09-12T18:57:00+00:00')], shifts: [crewShift], points: { 's-crew': [fresh(away, '2026-09-12T19:00:00Z', 120)] } });
  assert.equal(leftOf(outside.h), undefined);
  assert.ok(lateNag(outside.h), JSON.stringify(titles(outside.h)));
  assert.ok(outside.h.queuePosts().some((q) => /^Nobody has left the NJ garage/.test(q.payload.aps.alert.body)), JSON.stringify(outside.h.queuePosts().map((q) => q.payload.aps.alert.body)));
  const missedIso = '2026-09-12T19:50:00Z';
  const missedRow = stamped('2026-09-12T19:47:00+00:00', { alerts: { ...LADDER, late_180: {}, ...OLD } });
  const missed = await scanAt(missedIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [missedRow], shifts: [crewShift], points: { 's-crew': [fresh(away, missedIso, 120)] } });
  const mq = missed.h.queuePosts();
  assert.equal(mq.length, 1);
  assert.equal(mq[0].payload.aps.alert.title, 'ARRIVAL MISSED: Canelle / Pridwin');
  assert.ok(/nobody has left/i.test(mq[0].payload.aps.alert.body) && !/boxes left/.test(mq[0].payload.aps.alert.body), mq[0].payload.aps.alert.body);
  // The card reads the same window: a stamp past it shows the garage count.
  // (The card-reader read asks for drive_seconds and has_ferry: see 13d.)

  // (c) A job removed from the orders read (fulfilled or cancelled) leaves its
  // plan row open. A trip that carried that job must not vouch for the next one:
  // an open plan row of the same market and day blocks the stamp, so a quiet
  // phone gets the garage ladder for job 2 (before: stamped at once, silent to the end).
  const STALE_ID = '99999999-8888-4777-8666-555555555555';
  const staleRow = plannedRow({ order_id: STALE_ID, window_text: '11 AM', arrive_kind: 'exact', arrive_at: '2026-09-12T15:00:00.000Z', leave_by_at: '2026-09-12T13:20:00.000Z', dest_address: 'Hudson Yards, 500 W 33rd St, New York, NY 10001, US', dest_lat: 40.7536, dest_lng: -74.0011, drive_seconds: 2400, has_ferry: false, alerts: { heads_up: {}, leave_now: {} } });
  const j2Row = plannedRow({ alerts: { heads_up: {}, leave_now: {}, late_10: {}, late_30: {} }, computed_at: '2026-09-12T15:57:00+00:00' });
  const live = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [staleRow, j2Row], shifts: [crewShift], points: { 's-crew': [fresh(away, nowIso, 1), fresh(atGarage, nowIso, 30)] } });
  assert.equal(leftOf(live.h), undefined);
  const lateIso = '2026-09-12T17:05:00Z';
  const stillQuiet = await scanAt(lateIso, APPLE_ENV, { orders: [pridwinOrder()], plans: copy(live.h), shifts: [crewShift], points: { 's-crew': [fresh(away, lateIso, 64), fresh(atGarage, lateIso, 90)] } });
  assert.equal(leftOf(stillQuiet.h), undefined);
  assert.ok(lateNag(stillQuiet.h), JSON.stringify(titles(stillQuiet.h)));
  // A row that is arrived or closed, or another day or market, blocks nothing.
  for (const harmless of [{ state: 'arrived', alerts: { arrived_at: '2026-09-12T14:00:00.000Z' } }, { plan_date: '2026-09-13' }, { market: 'vegas' }]) {
    const ok = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [{ ...staleRow, ...harmless }, j2Row], shifts: [crewShift], points: { 's-crew': [fresh(away, nowIso, 1), fresh(atGarage, nowIso, 30)] } });
    assert.equal(leftOf(ok.h), '2026-09-12T16:00:00.000Z', JSON.stringify(harmless));
  }

  // (d) Las Vegas: a second crew that clocked in elsewhere and drove to the hub
  // (the market's start point) has not left; it is departed only when over
  // 800 m from BOTH its own clock-in and the hub.
  const VEGAS2_ID = '55555555-6666-4777-8888-999999999999';
  const vegasFul = { read_status: 'complete', address: 'Bellagio, 3600 S Las Vegas Blvd, Las Vegas, NV 89109', delivery_date: '2026-09-12' };
  const vegasOrder = pridwinOrder({ id: VEGAS2_ID, client_name: 'Wyn Second', market: 'vegas', venue: 'Bellagio', delivery_notes: '', delivery_request: { date: '2026-09-12', window: '12 PM', status: 'confirmed', source: 'email', checked_at: '2026-09-06T19:29:22.762Z' }, invoice_fulfillment: vegasFul });
  const lian = { id: 's-lian', worker_name: 'Lian Alpuerto', worker_email: 'vegas@example.invalid', market: 'vegas', clock_in_at: '2026-09-12T15:00:00Z', clock_in_lat: 36.10, clock_in_lng: -115.20 };
  const second = { id: 's-vegas2', worker_name: 'Rey Ortiz', worker_email: 'vegas@example.invalid', market: 'vegas', clock_in_at: '2026-09-12T17:00:00Z', clock_in_lat: 36.145, clock_in_lng: -115.20 };
  const hubIso = '2026-09-12T17:57:00Z';
  const lianAtHub = [{ lat: 36.10, lng: -115.20, at: '2026-09-12T17:55:00.000Z' }];
  const atHub = await scanAt(hubIso, APPLE_ENV, { orders: [vegasOrder], plans: [], shifts: [lian, second],
    points: { 's-lian': lianAtHub, 's-vegas2': [{ lat: 36.145, lng: -115.20, at: '2026-09-12T17:10:00.000Z' }, fresh({ lat: 36.10, lng: -115.20 }, hubIso, 1)] } });
  assert.equal(atHub.h.plans.get(VEGAS2_ID).movement, 'at_origin');
  assert.equal(leftOf(atHub.h, VEGAS2_ID), undefined);
  // Driving past the hub to somewhere else is leaving.
  const gone = await scanAt(hubIso, APPLE_ENV, { orders: [vegasOrder], plans: [], shifts: [lian, second],
    points: { 's-lian': lianAtHub, 's-vegas2': [{ lat: 36.145, lng: -115.20, at: '2026-09-12T17:10:00.000Z' }, fresh({ lat: 36.20, lng: -115.20 }, hubIso, 1)] } });
  assert.equal(gone.h.plans.get(VEGAS2_ID).movement, 'departed');

  // (e) The day formatter is built once per zone, not once per GPS point.
  const Orig = Intl.DateTimeFormat;
  let built = 0;
  Intl.DateTimeFormat = new Proxy(Orig, { construct(target, args) { built++; return new target(...args); } });
  try {
    const manyIso = '2026-09-12T20:00:00Z';
    const pts = []; for (let k = 0; k < 150; k++) pts.push({ at: new Date(T(manyIso) - k * 90000).toISOString(), lat: GARAGE.lat + 0.001 * (k % 7), lng: GARAGE.lng });
    const shifts = [crewShift, { ...crewShift, id: 's-two', worker_email: 'two@example.invalid' }];
    await scanAt(manyIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [plannedRow()], shifts, points: { 's-crew': pts, 's-two': pts } });
  } finally { Intl.DateTimeFormat = Orig; }
  assert.ok(built < 60, 'Intl.DateTimeFormat built ' + built + ' times in one scan');
  pass('twelfth review: a short errand never stamps a departure and an hours-early phone never does; a stamp expires with its window and the ladder and the ARRIVAL MISSED words then say nobody left; a stale open plan row of the day blocks the stamp (a closed or other-day row does not); a Vegas crew at the hub reads at_origin, one driving off departed; one day formatter per zone');
}
// ── 5l. Thirteenth review (2026-12-12): an errand inside the last 90 minutes before leave-by, then a phone that goes quiet ─
{
  // Leave-by 10:55 AM ET (14:55Z), a 3h05 drive plus a ferry, one crew,
  // nobody else at the garage, clocked in at the garage 9:00 AM. At 10:20 AM
  // the crew drives a 12 km errand; the phone sends points until 10:26 AM
  // (5.8 km out) and nothing after, with no point back at the garage. The
  // 10:30 AM tick sees the van leave and stamps it. The boxes never left, the
  // van really leaves after 11 AM. The stamp used to hold for the whole drive
  // (4h05), so LEAVE NOW and Late 10, 30, 60 and the rest were silent until
  // 2:50 PM. Now it stops 10 minutes after leave-by.
  const GARAGE_PT = { lat: GARAGE.lat + 0.0009, lng: GARAGE.lng };
  const van = { ...crewShift, id: 's-van', clock_in_at: '2026-09-12T13:00:00Z', clock_in_lat: GARAGE_PT.lat, clock_in_lng: GARAGE_PT.lng };
  const trail = [];
  for (let m = 0; m <= 80; m++) trail.push({ at: new Date(T('2026-09-12T13:00:00Z') + m * 60000).toISOString(), lat: GARAGE_PT.lat, lng: GARAGE_PT.lng });
  for (let m = 1; m <= 6; m++) trail.push({ at: new Date(T('2026-09-12T14:20:00Z') + m * 60000).toISOString(), lat: GARAGE.lat + 0.052 * (m / 6), lng: GARAGE.lng });
  const sent = [];
  let plans = [plannedRow({ computed_at: '2026-09-12T13:50:00+00:00' })];
  let stampAt = null;
  const stampSeen = [];
  for (let t = T('2026-09-12T13:55:00Z'); t <= T('2026-09-12T15:35:00Z'); t += 5 * 60000) {
    const iso = new Date(t).toISOString();
    const pts = trail.filter((p) => T(p.at) <= t).reverse();
    const r = await scanAt(iso, APPLE_ENV, { orders: [pridwinOrder()], plans, shifts: [van], points: { 's-van': pts } });
    plans = [...r.h.plans.values()].map((p) => JSON.parse(JSON.stringify(p)));
    const al = r.h.plans.get(ORDER_ID).alerts || {};
    if (al.left_garage_at && !stampAt) stampAt = al.left_garage_at;
    stampSeen.push(iso.slice(11, 16) + (al.left_garage_at ? '+' : '-'));
    for (const q of r.h.queuePosts()) sent.push(iso.slice(11, 16) + ' ' + q.payload.aps.alert.title);
  }
  assert.equal(stampAt, '2026-09-12T14:30:00.000Z', 'the 10:30 AM tick stamps the errand as a departure: ' + stampSeen.join(' '));
  const when = (re) => sent.filter((s) => re.test(s)).map((s) => s.slice(0, 5));
  // Nothing between the stamp (14:30Z) and 10 minutes after leave-by (15:05Z).
  assert.deepEqual(sent.filter((s) => s.slice(0, 5) > '14:25' && s.slice(0, 5) <= '15:05'), [], JSON.stringify(sent));
  // The ladder is back within minutes of that: Late 10 at the 15:10Z tick
  // (leave-by plus 15 minutes), Late 30 at 15:25Z.
  assert.deepEqual(when(/Late 10 min/), ['15:10'], JSON.stringify(sent));
  assert.deepEqual(when(/Late 30 min/), ['15:25'], JSON.stringify(sent));
  assert.ok(sent.some((s) => /^13:55 Leave in 1 hour/.test(s)), JSON.stringify(sent));
  // The expired stamp was cleared by the scan.
  assert.equal(plans[0].alerts.left_garage_at, undefined);
  pass('thirteenth review: a 12 km errand 35 minutes before leave-by with a phone that goes quiet stamps a departure, but the stamp stops 10 minutes after leave-by, so Late 10 and Late 30 go out on the next ticks instead of staying silent for the whole 4h05 drive');
}
// ── 5m. Fifteenth review (2026-12-12): a van parked at stop 1 does not speak for the next job while another crew sits at the garage ─
{
  // Two vans (Ann, Bob), both clocked in at the garage. Job 1 (Hudson Yards)
  // was reached at 11:10 AM ET by Ann, who parked there with a live phone.
  // Job 2 (the Pridwin, leave-by 10:55 AM ET) has its boxes at the garage
  // with Bob, whose phone is live and never moved. Ann's 'departed' reading
  // (away from the garage, every garage visit holds a pickup on every job)
  // silenced the Pridwin's whole garage ladder, put her position in its
  // ETA, and ARRIVAL MISSED said 'The boxes left the NJ garage'.
  const EARLY_ID = '11111111-2222-4333-8444-555555555555';
  const STOP = { lat: 40.7536, lng: -74.0011 };
  const HUDSON = 'Hudson Yards, 500 W 33rd St, New York, NY 10001, US';
  const away = { lat: GARAGE.lat + 0.06, lng: GARAGE.lng + 0.06 };
  const atGarage = { lat: GARAGE.lat + 0.0009, lng: GARAGE.lng };
  const PICKUP = { pickup_seen_at: '2026-09-12T14:40:00+00:00', pickup_source: 'gps' };
  const earlyRow = () => plannedRow({ order_id: EARLY_ID, window_text: '11 AM', arrive_kind: 'exact', arrive_at: '2026-09-12T15:00:00.000Z', leave_by_at: '2026-09-12T13:20:00.000Z',
    dest_address: HUDSON, dest_lat: STOP.lat, dest_lng: STOP.lng, drive_seconds: 2400, static_seconds: 2000, distance_meters: 30000, has_ferry: false,
    state: 'arrived', movement: 'arrived', alerts: { arrived_at: '2026-09-12T15:10:00.000Z' } });
  const ann = { ...crewShift, id: 's-ann', worker_name: 'Ann Lee', worker_email: 'ann@example.invalid', clock_in_at: '2026-09-12T13:00:00Z', clock_in_lat: atGarage.lat, clock_in_lng: atGarage.lng };
  const bob = { ...crewShift, id: 's-bob', worker_name: 'Bob Ray', worker_email: 'bob@example.invalid', clock_in_at: '2026-09-12T13:00:00Z', clock_in_lat: atGarage.lat, clock_in_lng: atGarage.lng };
  const annPts = (lastIso) => [{ ...atGarage, at: '2026-09-12T14:40:00.000Z' }, { ...away, at: '2026-09-12T14:55:00.000Z' }, { ...STOP, at: '2026-09-12T15:10:00.000Z' }, { ...STOP, at: lastIso }];
  const bobPts = (lastIso) => [{ ...atGarage, at: '2026-09-12T13:00:00.000Z' }, { ...atGarage, at: lastIso }];
  const titles = (h) => h.queuePosts().map((q) => q.payload.aps.alert.title);
  const bodies = (h) => h.queuePosts().map((q) => q.payload.aps.alert.body);
  const pridwinRow = (alerts) => plannedRow({ movement: 'departed', ...PICKUP, computed_at: '2026-09-12T15:22:00+00:00', alerts });
  const early = [{ iso: '2026-09-12T15:25:00Z', last: '2026-09-12T15:24:00.000Z', alerts: { heads_up: {}, leave_now: {}, late_10: {} } }][0];

  // (a) 10:55 AM + 30: Late 30 is due. Both vans live. The garage ladder runs
  // ('Nobody has left the NJ garage'), the row reads at_origin, there is no ETA,
  // and Ann's trip is not stamped on the Pridwin.
  const two = await scanAt(early.iso, APPLE_ENV, { orders: [pridwinOrder()], plans: [earlyRow(), pridwinRow(early.alerts)], shifts: [ann, bob], points: { 's-ann': annPts(early.last), 's-bob': bobPts(early.last) } });
  const row = two.h.plans.get(ORDER_ID);
  assert.equal(row.movement, 'at_origin');
  assert.equal(row.eta_at, null);
  assert.equal(row.alerts.left_garage_at, undefined);
  assert.deepEqual(titles(two.h), ['Late 30 min: Canelle / Pridwin']);
  assert.ok(/^Nobody has left the NJ garage\./.test(bodies(two.h)[0]), bodies(two.h)[0]);
  // Before the 15th review the same tick read 'departed' and sent nothing.

  // (b) 3:50 PM ET (19:50Z), twenty minutes past the 3:30 PM due time: ARRIVAL
  // MISSED says nobody left, never that the boxes left, and there is no ETA.
  const done = { heads_up: {}, leave_now: {}, late_10: {}, late_30: {}, late_60: {}, late_120: {}, late_180: {} };
  const missedTick = await scanAt('2026-09-12T19:50:00Z', APPLE_ENV, { orders: [pridwinOrder()], plans: [earlyRow(), pridwinRow(done)], shifts: [ann, bob], points: { 's-ann': annPts('2026-09-12T19:49:00.000Z'), 's-bob': bobPts('2026-09-12T19:49:00.000Z') } });
  assert.deepEqual(titles(missedTick.h), ['ARRIVAL MISSED: Canelle / Pridwin']);
  assert.ok(/nobody has left the NJ garage\. Call the venue now\.$/.test(bodies(missedTick.h)[0]), bodies(missedTick.h)[0]);
  assert.ok(!/boxes left/.test(bodies(missedTick.h)[0]), bodies(missedTick.h)[0]);
  assert.equal(missedTick.h.plans.get(ORDER_ID).movement, 'at_origin');

  // (c) Control: the same day with Ann alone (no crew at the garage) reads as
  // before: she may be carrying both loads, so a live phone keeps the ladder
  // quiet. ARRIVAL MISSED no longer says the boxes left though: her trip is
  // older than job 1's arrival, so nothing says these boxes were on that van.
  const alone = await scanAt(early.iso, APPLE_ENV, { orders: [pridwinOrder()], plans: [earlyRow(), pridwinRow(early.alerts)], shifts: [ann], points: { 's-ann': annPts(early.last) } });
  assert.equal(alone.h.plans.get(ORDER_ID).movement, 'departed');
  assert.deepEqual(titles(alone.h), []);
  // (her live ETA from stop 1 has already been announced, so only the missed alarm is left)
  const doneRunning = { ...done, running_late: { at: '2026-09-12T19:45:00.000Z', eta: T('2026-09-12T20:30:00Z') } };
  const aloneMissed = await scanAt('2026-09-12T19:50:00Z', APPLE_ENV, { orders: [pridwinOrder()], plans: [earlyRow(), pridwinRow(doneRunning)], shifts: [ann], points: { 's-ann': annPts('2026-09-12T19:49:00.000Z') } });
  assert.deepEqual(titles(aloneMissed.h), ['ARRIVAL MISSED: Canelle / Pridwin']);
  assert.ok(/^A crew left the NJ garage, but nobody has confirmed these boxes were on that van\. /.test(bodies(aloneMissed.h)[0]), bodies(aloneMissed.h)[0]);
  assert.ok(!/The boxes left/.test(bodies(aloneMissed.h)[0]), bodies(aloneMissed.h)[0]);

  // (d) Bob really drives off with the Pridwin's boxes (a new garage visit
  // after job 1's arrival, away from it now, Ann still parked at stop 1): the
  // Pridwin is stamped to Bob's trip, reads departed with Bob as the mover (his
  // position, not Ann's, makes the ETA), and the ladder is quiet.
  const bobGone = [{ ...atGarage, at: '2026-09-12T13:00:00.000Z' }, { ...atGarage, at: '2026-09-12T15:15:00.000Z' }, { ...away, at: '2026-09-12T15:24:00.000Z' }];
  const driving = await scanAt(early.iso, APPLE_ENV, { orders: [pridwinOrder()], plans: [earlyRow(), pridwinRow(early.alerts)], shifts: [ann, bob], points: { 's-ann': annPts(early.last), 's-bob': bobGone } });
  const dRow = driving.h.plans.get(ORDER_ID);
  assert.equal(dRow.movement, 'departed');
  assert.equal(dRow.en_route_shift_id, 's-bob');
  assert.equal(dRow.alerts.left_garage_shift, 's-bob');
  assert.deepEqual(titles(driving.h), []);

  // (e) A crew tap on the Pridwin is taken at its word whoever sits at the garage.
  const tapped = pridwinRow(early.alerts); tapped.pickup_seen_at = '2026-09-12T15:20:00.000Z'; tapped.pickup_source = 'claim';
  const tap = await scanAt(early.iso, APPLE_ENV, { orders: [pridwinOrder()], plans: [earlyRow(), tapped], shifts: [ann, bob], points: { 's-ann': annPts(early.last), 's-bob': bobPts(early.last) } });
  assert.deepEqual(titles(tap.h).filter((x) => /^Late /.test(x)), []);

  // (f) Las Vegas, no garage: a crew that moved off where it clocked in is not
  // proof of where the boxes are, so ARRIVAL MISSED says a crew left and
  // nobody has confirmed the boxes (it used to say 'The boxes left where Lian
  // clocked in', also when he had only driven to the hub).
  const VID = '55555555-6666-4777-8888-999999999999';
  const vOrder = pridwinOrder({ id: VID, client_name: 'Wyn Second', market: 'vegas', venue: 'Bellagio', delivery_notes: '',
    delivery_request: { date: '2026-09-12', window: '12 PM', status: 'confirmed', source: 'owner', checked_at: '2026-09-06T19:29:22.762Z' },
    invoice_fulfillment: { read_status: 'complete', address: 'Bellagio, 3600 S Las Vegas Blvd, Las Vegas, NV 89109', delivery_date: '2026-09-12' } });
  const lian = { id: 's-lian', worker_name: 'Lian Alpuerto', worker_email: 'vegas@example.invalid', market: 'vegas', clock_in_at: '2026-09-12T15:00:00Z', clock_in_lat: 36.10, clock_in_lng: -115.20 };
  const vRow = plannedRow({ order_id: VID, market: 'vegas', window_text: '12 PM', arrive_kind: 'exact', arrive_at: '2026-09-12T19:00:00.000Z', buffer_seconds: 0,
    origin_kind: 'clock_in', origin_lat: 36.10, origin_lng: -115.20, origin_label: 'where Lian clocked in', dest_address: 'Bellagio, 3600 S Las Vegas Blvd, Las Vegas, NV 89109',
    dest_lat: 36.1265, dest_lng: -115.1655, drive_seconds: 900, static_seconds: 700, distance_meters: 4000, has_ferry: false, leave_by_at: '2026-09-12T18:45:00.000Z',
    movement: 'departed', computed_at: '2026-09-12T19:10:00+00:00', alerts: { heads_up: {}, leave_now: {}, late_10: {}, late_30: {}, late_60: {}, running_late: { at: '2026-09-12T19:00:00.000Z', eta: T('2026-09-12T19:40:00Z') } } });
  const vegas = await scanAt('2026-09-12T19:16:00Z', APPLE_ENV, { orders: [vOrder], plans: [vRow], shifts: [lian], points: { 's-lian': [{ lat: 36.20, lng: -115.20, at: '2026-09-12T19:15:00.000Z' }] } });
  assert.deepEqual(titles(vegas.h), ['ARRIVAL MISSED: Second / Bellagio']);
  assert.ok(/^A crew left where Lian clocked in, but nobody has confirmed these boxes were on that van\. /.test(bodies(vegas.h)[0]), bodies(vegas.h)[0]);
  assert.ok(!/boxes left/i.test(bodies(vegas.h)[0]), bodies(vegas.h)[0]);
  pass('fifteenth review: with another crew at the garage, a van parked at stop 1 (live phone) no longer silences the next job (it reads at_origin, no ETA, Late 30 and "nobody has left" at ARRIVAL MISSED); alone it still may be carrying both loads but ARRIVAL MISSED only says a crew left; the van really driving to the job speaks for it; a tap is taken at its word; with no garage a crew moving off its clock-in never says the boxes left');
}
// ── 6. Silenced: stamped, never sent ────────────────────────────────
{
  const nowIso = '2026-09-12T15:25:00Z';
  const row = plannedRow({ silenced_at: '2026-09-12T15:10:00+00:00', alerts: { heads_up: {}, leave_now: {}, late_10: {} } });
  const { h } = await scanAt(nowIso, APPLE_ENV, { orders: [pridwinOrder()], plans: [row] });
  assert.equal(h.queuePosts().length, 0);
  assert.ok(h.plans.get(ORDER_ID).alerts.late_30.silent);
  pass('silenced: late 30 is stamped so un-silencing never replays it, and nothing is sent');
}
// ── 7. Nobody reachable: no claim, a visible stamp ──────────────────
{
  const { h } = await scanAt('2026-09-12T13:55:00Z', APPLE_ENV, { orders: [pridwinOrder()], tokens: {} });
  assert.equal(h.queuePosts().length, 0);
  const stored = h.plans.get(ORDER_ID);
  assert.ok(stored.alerts.no_recipients_at);
  assert.equal(stored.alerts.heads_up, undefined);
  pass('zero phones: the stage is not claimed, no_recipients_at is stamped, and the same stage comes back next tick');
}
// ── 8. A changed arrival time resets the stamps and lifts a silence ─
{
  const row = plannedRow({ silenced_at: '2026-09-12T13:00:00+00:00', alerts: { heads_up: {}, leave_now: {} }, computed_at: '2026-09-12T13:50:00+00:00' });
  const order = pridwinOrder({ delivery_request: { date: '2026-09-12', window: '2:00 PM', status: 'confirmed', source: 'owner', checked_at: '2026-09-12T13:52:00Z' } });
  // A time set in the app is the crew's time (Sidd, 2026-12-10), so no
  // hour of cushion: 2:00 PM less 3h 05m and the 30 minute ferry is 10:25.
  const { h } = await scanAt('2026-09-12T14:20:00Z', APPLE_ENV, { orders: [order], plans: [row] });
  const stored = h.plans.get(ORDER_ID);
  assert.equal(stored.arrive_at, '2026-09-12T18:00:00.000Z');
  assert.equal(stored.silenced_at, null);
  assert.equal(stored.buffer_seconds, 0, 'a time set in the app gets no cushion');
  assert.equal(stored.leave_by_at, '2026-09-12T14:25:00.000Z');
  const q = h.queuePosts()[0];
  // Five minutes to the new leave-by counts as "now" (one tick wide).
  assert.equal(q.payload.aps.alert.title, 'LEAVE NOW: Canelle / Pridwin');
  assert.ok(q.payload.aps.alert.body.endsWith('Alerts un-silenced: the time changed.'));
  pass('a new time (Accept or owner edit): stamps reset, silence lifted, the next banner says so');
}
// ── 8a. The cushion (Sidd, 2026-12-10): only the customer's own time ─
// keeps the hour. 3:30 PM, a 3h 05m drive and the 30 minute ferry.
{
  const cases = [
    { name: 'set in the app', dr: { date: '2026-09-12', window: '3:30 PM', status: 'confirmed', source: 'owner', checked_at: '2026-09-11T13:52:00Z' }, inv: null, source: 'delivery_request', buffer: 0, leave: '2026-09-12T15:55:00.000Z' },
    { name: "copied from the customer's email", dr: { date: '2026-09-12', window: '3:30 PM', status: 'confirmed', source: 'email', checked_at: '2026-09-06T19:29:22.762Z' }, inv: null, source: 'delivery_request', buffer: 3600, leave: '2026-09-12T14:55:00.000Z' },
    { name: "the invoice's own window", dr: null, inv: '3:30 PM', source: 'invoice_window', buffer: 3600, leave: '2026-09-12T14:55:00.000Z' },
    { name: 'a requested (not confirmed) time falls back to the invoice', dr: { date: '2026-09-12', window: '3:30 PM', status: 'requested', source: 'owner', checked_at: '2026-09-11T13:52:00Z' }, inv: '3:30 PM', source: 'invoice_window', buffer: 3600, leave: '2026-09-12T14:55:00.000Z' },
  ];
  for (const c of cases) {
    const order = pridwinOrder({ delivery_request: c.dr, invoice_fulfillment: { read_status: 'complete', address: 'Pridwin Hotel, Shelter Island, NY, US', delivery_date: '2026-09-12', ...(c.inv ? { delivery_window: c.inv } : {}) } });
    const { h } = await scanAt('2026-09-12T12:55:00Z', APPLE_ENV, { orders: [order] });
    const up = h.upserts()[0];
    assert.equal(up.arrive_source, c.source, c.name);
    assert.equal(up.arrive_at, '2026-09-12T19:30:00.000Z', c.name);
    assert.equal(up.buffer_seconds, c.buffer, c.name);
    assert.equal(up.leave_by_at, c.leave, c.name);
  }
  pass('the cushion: none for a time set in the app, an hour for an email-copied time and for the invoice window');
}
// ── 9. Vegas: the crew there, not the NY crew ───────────────────────
{
  const lian = { id: 's-lian', worker_name: 'Lian Alpuerto', worker_email: 'vegas@example.invalid', market: 'vegas', clock_in_at: '2026-09-12T16:00:00Z', clock_in_lat: 36.11, clock_in_lng: -115.17 };
  const order = pridwinOrder({ id: 'v1', client_name: 'Dana Ruiz', venue: 'Wynn', delivery_notes: 'Wynn Las Vegas, Las Vegas, NV', market: 'vegas', invoice_fulfillment: null, delivery_request: { date: '2026-09-12', window: '2 PM', status: 'confirmed', source: 'owner', checked_at: 'x' } });
  // 1:45 PM PT: 15 minutes before the leave-by (2 PM set in the app is the
  // crew's time, so no cushion: 2 PM less the 15 minute drive is 1:45 PM).
  const { h } = await scanAt('2026-09-12T20:30:00Z', APPLE_ENV, { orders: [order], shifts: [lian], points: { 's-lian': [fresh({ lat: 36.11, lng: -115.17 }, '2026-09-12T20:30:00Z', 1)] } });
  const up = h.upserts()[0];
  assert.equal(up.origin_kind, 'clock_in'); assert.equal(up.origin_label, 'where Lian clocked in');
  assert.equal(up.arrive_at, '2026-09-12T21:00:00.000Z');
  const q = h.queuePosts()[0];
  assert.ok(q, 'a banner was queued');
  assert.deepEqual([...q.payload.tokens].sort(), ['owner-token', 'vegas-token']);
  assert.ok(q.payload.aps.alert.body.includes('PT'));
  pass('Vegas: starts where Lian clocked in, times print in Pacific, only Lian and the owner are addressed');
}
// ── 10. sendPushToMarket recipients and the payload shape ───────────
{
  const h = harness({ shifts: [] });
  try {
    const r = await resolveMarketRecipients(APPLE_ENV, 'ny', { recipients: 'all' });
    assert.deepEqual(r.people.map((p) => p.email), ['owner@example.invalid', 'ny.manager@example.invalid', 'crew@example.invalid']);
    const shiftReads = () => h.calls.filter((c) => c.url.includes('/rest/v1/shifts?')).length;
    const before = shiftReads();
    const manage = await resolveMarketRecipients(APPLE_ENV, 'ny', { recipients: 'manage' });
    assert.deepEqual(manage.people.map((p) => p.email), ['owner@example.invalid', 'ny.manager@example.invalid']);
    assert.equal(shiftReads(), before, 'recipients "manage" never reads shifts');
    const sent = await sendPushToMarket(APPLE_ENV, 'ny', 'T', 'B', { queueId: '11111111-1111-5111-8111-111111111111', collapseId: 'dep-x', teamBody: 'crew words', kind: 'late', orderId: 'x', day: '2026-09-12', expiration: 123 });
    assert.equal(sent.queued, true);
    const posts = h.queuePosts();
    assert.equal(posts.length, 2);
    const crewRow = posts.find((p) => p.payload.aps.alert.body === 'crew words');
    assert.deepEqual(crewRow.payload.tokens, ['crew-token']);
    assert.notEqual(crewRow.id, '11111111-1111-5111-8111-111111111111');
    for (const p of posts) { assert.equal(p.payload.telegram_text, null); assert.deepEqual(p.payload.fallback_chat_ids, []); assert.equal(p.payload.headers.collapse_id, 'dep-x'); assert.equal(p.payload.headers.expiration, 123); assert.equal(p.payload.body.kind, 'late'); }
  } finally { h.restore(); }
  pass('sendPushToMarket: owners, same-market manager, crew; manage never reads shifts; a different crew body makes a second row with a derived id');
}
// ── 11. enqueuePush keeps a caller collapse id and trims a huge body ─
{
  const h = harness({});
  try {
    await enqueuePush(APPLE_ENV, 'alert', { tokens: ['t'], headers: { topic: 'x' }, aps: { alert: { title: 'T', body: 'x'.repeat(6000) } }, body: { v: 1 } }, '22222222-2222-5222-8222-222222222222');
    const row = h.queuePosts()[0];
    assert.equal(row.payload.headers.collapse_id, '22222222-2222-5222-8222-222222222222');
    assert.ok(new TextEncoder().encode(JSON.stringify({ aps: row.payload.aps, body: row.payload.body })).length <= 3800);
    await enqueuePush(APPLE_ENV, 'alert', { tokens: ['t'], headers: { topic: 'x', collapse_id: 'dep-y' }, aps: { alert: { title: 'T', body: 'short' } } }, null);
    assert.equal(h.queuePosts()[1].payload.headers.collapse_id, 'dep-y');
  } finally { h.restore(); }
  pass('enqueuePush: the queue id stays the collapse id by default, a caller id is kept, a 6,000-character body is trimmed under 3,800 bytes');
}
// ── 12. The day-before message at 6 PM Eastern ──────────────────────
{
  const h = harness({ orders: [pridwinOrder()], plans: [plannedRow()], shifts: [] });
  try {
    const counts = await at('2026-09-11T22:10:00Z', () => runDayBeforeDepartureScan(APPLE_ENV));
    assert.equal(counts.sent, 1);
    const posts = h.queuePosts();
    const manage = posts.find((p) => p.payload.tokens.includes('owner-token'));
    assert.equal(manage.payload.aps.alert.title, 'Tomorrow Sat Sep 12 (NY): 1 job');
    assert.ok(manage.payload.aps.alert.body.startsWith('• Abigail Canelle · Pridwin Hotel, Shelter Island, NY, US · arrive 3:30 PM (window "As close to 3:30/4 PM as possible") · leave NJ garage by 10:55 AM (3h 05m predicted traffic incl. ferry, +1h buffer, +30m ferry) · 100 coconuts: brand and box them TODAY (Fri)'));
    const crew = posts.find((p) => p.payload.tokens.includes('crew-token') && !p.payload.tokens.includes('owner-token'));
    assert.ok(crew, 'the crew get their own body');
    assert.ok(!crew.payload.aps.alert.body.includes('(window'));
  } finally { h.restore(); }
  const quiet = harness({ orders: [pridwinOrder()], plans: [plannedRow()] });
  try {
    const counts = await at('2026-09-11T20:10:00Z', () => runDayBeforeDepartureScan(APPLE_ENV));
    assert.equal(counts.sent, 0); assert.equal(quiet.queuePosts().length, 0);
  } finally { quiet.restore(); }
  pass('day-before: at 6 PM Eastern one manage body and one crew body; at 4 PM nothing');
}
// ── 12b. The day-before crew push names the contact behind the gate (A4) ─
{
  const DR = { ...pridwinOrder().delivery_request, contact_name: 'Maria Lopez', contact_phone: '(631) 555-0199', dropoff_notes: 'Door code 8812, ask security at 212-555-0177' };
  const ON = { ...APPLE_ENV, CREW_NOTES_POINTER: 'on' };
  const bodies = async (order, env = ON) => {
    const h = harness({ orders: [order], plans: [plannedRow()], shifts: [] });
    try {
      await at('2026-09-11T22:10:00Z', () => runDayBeforeDepartureScan(env));
      const posts = h.queuePosts();
      const crew = posts.find((p) => p.payload.tokens.includes('crew-token') && !p.payload.tokens.includes('owner-token'));
      const manage = posts.find((p) => p.payload.tokens.includes('owner-token'));
      const read = h.calls.find((c) => c.url.includes('/rest/v1/orders?'));
      return { crew: crew.payload.aps.alert.body, manage: manage.payload.aps.alert.body, url: read.url };
    } finally { h.restore(); }
  };
  const named = await bodies(pridwinOrder({ delivery_request: DR }));
  assert.ok(named.crew.endsWith(' · 100 coconuts: brand and box them TODAY (Fri) · Ask for Maria · Drop-off notes in the app'), named.crew);
  assert.ok(!named.manage.includes('Ask for') && !named.manage.includes('Drop-off'), named.manage);
  // The CREW_NOTES_POINTER switch unset (the default until the HC Field
  // build that shows the notes is on the crew's phones): no pointer, the
  // name stays. Blank notes never point, even with the switch on.
  const off = await bodies(pridwinOrder({ delivery_request: DR }), APPLE_ENV);
  assert.ok(off.crew.endsWith(' · 100 coconuts: brand and box them TODAY (Fri) · Ask for Maria'), off.crew);
  const offWord = await bodies(pridwinOrder({ delivery_request: DR }), { ...APPLE_ENV, CREW_NOTES_POINTER: 'off' });
  assert.ok(offWord.crew.endsWith(' · Ask for Maria'), offWord.crew);
  const blank = await bodies(pridwinOrder({ delivery_request: { ...DR, dropoff_notes: '   ' } }));
  assert.ok(blank.crew.endsWith(' · Ask for Maria'), blank.crew);
  // The order read carries what the gate needs.
  for (const col of ['delivery_request', 'event_start_at', 'invoice_fulfillment']) assert.ok(new RegExp('select=[^&]*' + col).test(named.url), col + ' in ' + named.url);
  // A checked invoice for another day holds both back, exactly as the phone does.
  const held = await bodies(pridwinOrder({ delivery_request: DR, invoice_fulfillment: { source: 'quickbooks', read_status: 'complete', invoice_id: 'test-invoice-1', checked_at: '2026-09-10T12:00:00Z', address: 'Pridwin Hotel, Shelter Island, NY, US', delivery_date: '2026-09-13' } }));
  assert.ok(held.crew.endsWith('brand and box them TODAY (Fri)'), held.crew);
  for (const b of [named.crew, named.manage, held.crew, off.crew, blank.crew]) assert.ok(!/555|0199|8812|212|0177|Lopez|security|door code/i.test(b), b);
  pass('day-before scan: the crew push says "Ask for Maria" and, with CREW_NOTES_POINTER on and notes not blank, points to the notes for a confirmed same-day request, never the number or the notes; the owner push is unchanged');
}
// ── 13. The lock-screen card comes from the plan ────────────────────
{
  const h = harness({ plans: [plannedRow()], orders: [pridwinOrder()] });
  try {
    assert.deepEqual(await at('2026-09-12T13:00:00Z', () => departureCardStatusForMarket(APPLE_ENV, 'ny', T('2026-09-12T13:00:00Z'))), {
      status: 'Leave by 10:55a', stage: 'garage', headline: 'Leave by 10:55 AM', jobTag: 'Canelle / Pridwin',
      leaveByISO: '2026-09-12T14:55:00.000Z', etaISO: null, lateMinutes: null,
    });
    assert.deepEqual(await at('2026-09-12T15:25:00Z', () => departureCardStatusForMarket(APPLE_ENV, 'ny', T('2026-09-12T15:25:00Z'))), {
      status: 'Late 30m · Pridwin', stage: 'garage', headline: 'Late 30m', jobTag: 'Canelle / Pridwin',
      leaveByISO: '2026-09-12T14:55:00.000Z', etaISO: null, lateMinutes: 30,
    });
    assert.equal(await departureCardStatusForMarket(APPLE_ENV, 'vegas', T('2026-09-12T13:00:00Z')), null);
    // The string path for callers that only want the words.
    assert.equal(await at('2026-09-12T13:00:00Z', () => departureCardWordsForMarket(APPLE_ENV, 'ny', T('2026-09-12T13:00:00Z'))), 'Leave by 10:55a');
    assert.equal(await at('2026-09-12T15:25:00Z', () => departureCardWordsForMarket(APPLE_ENV, 'ny', T('2026-09-12T15:25:00Z'))), 'Late 30m · Pridwin');
    assert.equal(await departureCardWordsForMarket(APPLE_ENV, 'vegas', T('2026-09-12T13:00:00Z')), null);
  } finally { h.restore(); }
  // No order row (read failed or gone): the card still goes out, with NO
  // place in the tag (review nit, 2026-12-07): without delivery_request the
  // stored destination could be the on-site location mirror.
  const bare = harness({ plans: [plannedRow({ dest_source: 'venue', dest_address: 'Side gate 4417, Pridwin Hotel, Shelter Island, NY' })] });
  try {
    const card = await at('2026-09-12T13:00:00Z', () => departureCardStatusForMarket(APPLE_ENV, 'ny', T('2026-09-12T13:00:00Z')));
    assert.equal(card.status, 'Leave by 10:55a'); assert.equal(card.jobTag, null);
    const late = await at('2026-09-12T15:25:00Z', () => departureCardStatusForMarket(APPLE_ENV, 'ny', T('2026-09-12T15:25:00Z')));
    assert.equal(late.status, 'Late 30m'); assert.equal(late.jobTag, null);
    for (const c of [card, late]) assert.ok(!/Pridwin|Side|gate|4417/.test(JSON.stringify(c)), JSON.stringify(c));
  } finally { bare.restore(); }
  // A venue-sourced plan whose stored text is stale (the location was
  // edited after the last tick) reads the order's CURRENT venue, so the old
  // text never becomes a tag; the read asks for dest_source.
  const staleDest = harness({ plans: [plannedRow({ dest_source: 'venue', dest_address: 'Back gate 5521, Shelter Island' })], orders: [pridwinOrder()] });
  try {
    const card = await at('2026-09-12T15:25:00Z', () => departureCardStatusForMarket(APPLE_ENV, 'ny', T('2026-09-12T15:25:00Z')));
    assert.equal(card.status, 'Late 30m · Pridwin'); assert.equal(card.jobTag, 'Canelle / Pridwin');
    const read = staleDest.calls.find((c) => c.url.includes('/rest/v1/order_departures?'));
    assert.ok(/select=[^&]*dest_source/.test(read.url), read.url);
  } finally { staleDest.restore(); }
  // A plan with no leave-by and nobody moving has nothing to say yet.
  const quiet = harness({ plans: [plannedRow({ leave_by_at: null })], orders: [pridwinOrder()] });
  try {
    assert.equal(await at('2026-09-12T13:00:00Z', () => departureCardStatusForMarket(APPLE_ENV, 'ny', T('2026-09-12T13:00:00Z'))), null);
  } finally { quiet.restore(); }
  // En route (2026-12-07): 'ETA 4:45 | due 3:30', then 'Late 6m' after the due time.
  const enroute = harness({ plans: [plannedRow({ movement: 'departed', eta_at: '2026-09-12T20:45:00+00:00' })], orders: [pridwinOrder()] });
  try {
    const card = await at('2026-09-12T16:00:00Z', () => departureCardStatusForMarket(APPLE_ENV, 'ny', T('2026-09-12T16:00:00Z')));
    assert.deepEqual(card, {
      status: 'ETA 4:45p · Pridwin', stage: 'enroute', headline: 'ETA 4:45 | due 3:30', jobTag: 'Canelle / Pridwin',
      leaveByISO: '2026-09-12T14:55:00.000Z', etaISO: '2026-09-12T20:45:00.000Z', lateMinutes: null,
    });
    const late = await at('2026-09-12T19:36:00Z', () => departureCardStatusForMarket(APPLE_ENV, 'ny', T('2026-09-12T19:36:00Z')));
    assert.equal(late.headline, 'Late 6m'); assert.equal(late.status, 'Late 6m · Pridwin'); assert.equal(late.lateMinutes, 6); assert.equal(late.stage, 'enroute');
  } finally { enroute.restore(); }
  // 'due' is the alarm's time: the card reads alt_arrive_at and buffer_seconds
  // (the fake hands back only the columns asked for, so a missing column
  // would show 3:30, or add the wrong cushion). Twelfth review: the pending
  // time is a crew time (1:00 PM), so with this row's hour the alarm is 2:00 PM.
  const alt = harness({ plans: [plannedRow({ movement: 'departed', alt_arrive_at: '2026-09-12T17:00:00+00:00', eta_at: '2026-09-12T17:48:00+00:00' })], orders: [pridwinOrder()] });
  try {
    const card = await at('2026-09-12T17:00:00Z', () => departureCardStatusForMarket(APPLE_ENV, 'ny', T('2026-09-12T17:00:00Z')));
    assert.equal(card.headline, 'ETA 1:48 | due 2:00'); assert.equal(card.status, 'Enroute');
    const read = alt.calls.find((c) => c.url.includes('/rest/v1/order_departures?'));
    assert.ok(/select=[^&]*alt_arrive_at/.test(read.url), read.url);
    assert.ok(/select=[^&]*buffer_seconds/.test(read.url), read.url);
    const late = await at('2026-09-12T18:06:00Z', () => departureCardStatusForMarket(APPLE_ENV, 'ny', T('2026-09-12T18:06:00Z')));
    assert.equal(late.headline, 'Late 6m'); assert.equal(late.lateMinutes, 6);
  } finally { alt.restore(); }
  pass('card: the structured card before and after leave-by, the words path, no place in the tag without the order, the current venue for a stale plan, null with no plan or no leave-by, en route "ETA | due" and "Late 6m" against the alarm time');
}
// ── 13d. Card: boxes seen leaving, then the GPS quiet, read as en route (fourth and fifth reviews) ─
{
  // Only a quiet phone counts (seventh review): the scan clears the stamp
  // for a clock-out ('nobody') and for any crew at the garage ('at_origin').
  // Twelfth review (2026-12-12): the stamp counts only for its window (its
  // time plus the 3h05 drive, the 30 minute ferry allowance and half an
  // hour, so 7:55 PM for a 15:50Z stamp); the card read asks for the drive
  // time and the ferry flag too. Thirteenth review: the stamp also stops 10
  // minutes after the later of itself and the garage leave-by (14:55Z), so
  // the 15:50Z stamp holds to 16:00Z; a van that left at 3:28 PM holds to 3:38.
  for (const movement of ['unknown']) {
    const h = harness({ plans: [plannedRow({ movement, pickup_seen_at: '2026-09-12T14:40:00+00:00', pickup_source: 'gps', alerts: { left_garage_at: '2026-09-12T15:50:00.000Z' }, eta_at: null })], orders: [pridwinOrder()] });
    try {
      const card = await at('2026-09-12T16:00:00Z', () => departureCardStatusForMarket(APPLE_ENV, 'ny', T('2026-09-12T16:00:00Z')));
      assert.equal(card.stage, 'enroute', movement); assert.equal(card.headline, 'En route', movement);
      assert.equal(card.status, 'Enroute', movement); assert.equal(card.lateMinutes, null, movement);
      const justPast = await at('2026-09-12T16:01:00Z', () => departureCardStatusForMarket(APPLE_ENV, 'ny', T('2026-09-12T16:01:00Z')));
      assert.equal(justPast.stage, 'garage', movement); assert.equal(justPast.lateMinutes, 66, movement);
      // A van that left late (3:28 PM, the alarm 3:30 PM) is en route and late at 3:36 PM.
      const lateVan = harness({ plans: [plannedRow({ movement, pickup_seen_at: '2026-09-12T19:20:00+00:00', pickup_source: 'gps', alerts: { left_garage_at: '2026-09-12T19:28:00.000Z' }, eta_at: null })], orders: [pridwinOrder()] });
      try {
        const late = await at('2026-09-12T19:36:00Z', () => departureCardStatusForMarket(APPLE_ENV, 'ny', T('2026-09-12T19:36:00Z')));
        assert.equal(late.headline, 'Late 6m', movement); assert.equal(late.stage, 'enroute', movement);
      } finally { lateVan.restore(); }
      // The fake hands back only the columns asked for: the read must ask for alerts.
      const read = h.calls.find((c) => c.url.includes('/rest/v1/order_departures?'));
      assert.ok(/select=[^&]*alerts/.test(read.url), read.url);
      assert.ok(/select=[^&]*drive_seconds/.test(read.url) && /select=[^&]*has_ferry/.test(read.url), read.url);
      // Past the window the stamp counts for nothing: the garage count runs.
      const expired = await at('2026-09-12T20:05:00Z', () => departureCardStatusForMarket(APPLE_ENV, 'ny', T('2026-09-12T20:05:00Z')));
      assert.equal(expired.stage, 'garage', movement); assert.equal(expired.lateMinutes, 5 * 60 + 10, movement);
    } finally { h.restore(); }
  }
  // A pickup (the clock-in at the garage) with no departure seen: the
  // garage leave-by still runs the card, quiet phone or not (fifth review).
  // A stamp from another day is ignored by the card until the scan clears
  // it (sixth review).
  for (const extra of [{ movement: 'unknown' }, { movement: 'unknown', pickup_seen_at: '2026-09-12T14:40:00+00:00', pickup_source: 'gps', alerts: {} },
    { movement: 'unknown', pickup_seen_at: '2026-09-12T14:40:00+00:00', pickup_source: 'gps', alerts: { left_garage_at: '2026-09-11T14:45:00.000Z' } }]) {
    const garage = harness({ plans: [plannedRow(extra)], orders: [pridwinOrder()] });
    try {
      const card = await at('2026-09-12T16:00:00Z', () => departureCardStatusForMarket(APPLE_ENV, 'ny', T('2026-09-12T16:00:00Z')));
      assert.equal(card.stage, 'garage'); assert.equal(card.lateMinutes, 65);
    } finally { garage.restore(); }
  }
  // 'nobody' or 'at_origin' beside a stamp (a row the scan has not cleared
  // yet) keeps the garage late count.
  for (const movement of ['nobody', 'at_origin']) {
    const g = harness({ plans: [plannedRow({ movement, pickup_seen_at: '2026-09-12T14:40:00+00:00', pickup_source: 'gps', alerts: { left_garage_at: '2026-09-12T14:45:00.000Z' }, eta_at: null })], orders: [pridwinOrder()] });
    try {
      const card = await at('2026-09-12T16:00:00Z', () => departureCardStatusForMarket(APPLE_ENV, 'ny', T('2026-09-12T16:00:00Z')));
      assert.equal(card.stage, 'garage', movement); assert.equal(card.lateMinutes, 65, movement);
    } finally { g.restore(); }
  }
  pass('card: a departure seen and then the GPS quiet (unknown) reads "En route", then "Late 6m" past due; nobody or at_origin beside a stamp keeps the garage count; a pickup with no departure seen, or a stamp from another day, keeps the garage late count');
}
// ── 13c. A two-stop day: the card follows the next unfinished job (A3) ─
{
  const ORDER2 = '0f6a1b2c-3d4e-4f50-8a61-72b3c4d5e6f7';
  const SURF = { lat: 41.0359, lng: -71.9545 };
  const surfOrder = pridwinOrder({
    id: ORDER2, client_name: 'Marcus Lee', venue: 'Surf Lodge', delivery_notes: 'Surf Lodge, Montauk, NY',
    // source 'email' (the customer's own time, copied in): it keeps the one
    // hour on the drive, so its garage leave-by stays 2:30 PM. A time set in
    // the app (source 'owner') is already the crew time and gets no hour
    // (Sidd, 2026-12-10).
    delivery_request: { date: '2026-09-12', window: '6:30 PM', status: 'confirmed', source: 'email', checked_at: '2026-09-10T12:00:00Z' },
    invoice_fulfillment: { read_status: 'complete', address: 'Surf Lodge, Montauk, NY, US', delivery_date: '2026-09-12' },
  });
  // Job 1 (Pridwin, due 3:30 PM) is being driven to; job 2 (Surf Lodge, due
  // 6:30 PM) already saw the morning pickup. Both routes are fresh. Job 2's
  // drive is the real one from the NJ garage (3 hours), so its leave-by is
  // 2:30 PM: long gone by the time the crew reach the Pridwin, as on every
  // real multi-stop day (third review, 2026-12-07).
  const job1 = plannedRow({ movement: 'departed', pickup_seen_at: '2026-09-12T15:40:00+00:00', pickup_source: 'gps', alerts: { heads_up: {}, leave_now: {} }, computed_at: '2026-09-12T19:18:00+00:00' });
  const job2 = plannedRow({
    order_id: ORDER2, window_text: '6:30 PM', arrive_kind: 'exact', arrive_at: '2026-09-12T22:30:00+00:00', leave_by_at: '2026-09-12T18:30:00+00:00',
    dest_address: 'Surf Lodge, Montauk, NY, US', dest_lat: SURF.lat, dest_lng: SURF.lng, drive_seconds: 10800, static_seconds: 10200, distance_meters: 190000, has_ferry: false,
    movement: 'departed', pickup_seen_at: '2026-09-12T15:40:00+00:00', pickup_source: 'gps', alerts: {}, computed_at: '2026-09-12T19:15:00+00:00',
  });
  const points = { 's-crew': [fresh({ lat: PRIDWIN.lat + 0.0005, lng: PRIDWIN.lng }, '2026-09-12T19:20:00Z', 1)] };
  const h = harness({ orders: [pridwinOrder(), surfOrder], plans: [job1, job2], shifts: [crewShift], points });
  const card = (iso) => at(iso, () => departureCardStatusForMarket(APPLE_ENV, 'ny', T(iso)));
  try {
    // 3:20 PM: the crew reach the Pridwin. Job 1 flips to arrived and the flip is stamped once.
    await at('2026-09-12T19:20:00Z', () => runDeparturePlanScan(APPLE_ENV));
    const one = h.plans.get(ORDER_ID);
    assert.equal(one.state, 'arrived'); assert.equal(one.movement, 'arrived');
    assert.equal(one.alerts.arrived_at, '2026-09-12T19:20:00.000Z');
    assert.ok(one.alerts.heads_up && one.alerts.leave_now, 'the stamp joins the existing alerts');
    assert.equal(h.plans.get(ORDER2).state, 'planned');
    assert.equal(h.queuePosts().length, 0, 'an arrival sends no banner');
    // Ten minutes in: "On site" for job 1.
    assert.deepEqual(await card('2026-09-12T19:30:00Z'), {
      status: 'On site · Pridwin', stage: 'arrived', headline: 'On site', jobTag: 'Canelle / Pridwin',
      leaveByISO: '2026-09-12T14:55:00.000Z', etaISO: null, lateMinutes: null,
    });
    // Job 2's garage leave-by (2:30 PM) is long past, but its boxes are on
    // the van and its own ETA from the Pridwin is far ahead of 6:30 PM, so
    // job 1 keeps "On site" for the whole 30 minutes.
    assert.equal(h.plans.get(ORDER2).leave_by_at, '2026-09-12T18:30:00.000Z');
    assert.equal(h.plans.get(ORDER2).movement, 'departed');
    assert.equal((await card('2026-09-12T19:21:00Z')).headline, 'On site');
    assert.equal((await card('2026-09-12T19:49:00Z')).headline, 'On site');
    // Thirty-one minutes in: job 2, already on the road (its pickup was seen this morning).
    assert.deepEqual(await card('2026-09-12T19:51:00Z'), {
      status: 'Enroute', stage: 'enroute', headline: 'ETA 4:00 | due 6:30', jobTag: 'Lee / Surf',
      leaveByISO: '2026-09-12T18:30:00.000Z', etaISO: '2026-09-12T20:00:00.000Z', lateMinutes: null,
    });
    // 3:55 PM: the crew drive on toward Montauk. Job 1 stays arrived: no
    // movement, no ETA back to it, the stamp unchanged, and no route call.
    points['s-crew'] = [fresh({ lat: 41.06, lng: -72.15 }, '2026-09-12T19:55:00Z', 1)];
    h.plans.get(ORDER2).computed_at = '2026-09-12T19:50:00+00:00';
    const before = { ...h.apple };
    await at('2026-09-12T19:55:00Z', () => runDeparturePlanScan(APPLE_ENV));
    assert.deepEqual(h.apple, before, 'no route call for the finished job (and job 2 was fresh)');
    const still = h.plans.get(ORDER_ID);
    assert.equal(still.state, 'arrived'); assert.equal(still.movement, 'arrived'); assert.equal(still.eta_at, null);
    assert.equal(still.alerts.arrived_at, '2026-09-12T19:20:00.000Z');
    assert.equal(h.plans.get(ORDER2).movement, 'departed');
    assert.ok(h.plans.get(ORDER2).eta_at, 'job 2 has its own ETA');
    assert.equal((await card('2026-09-12T19:55:00Z')).jobTag, 'Lee / Surf');
    assert.equal(h.queuePosts().length, 0);
  } finally { h.restore(); }
  // The card reader alone, from stored rows: job 2's leave-by, then its en route words.
  const stored = (job2Extra) => harness({ orders: [pridwinOrder(), surfOrder], plans: [
    plannedRow({ state: 'arrived', movement: 'departed', eta_at: '2026-09-12T19:50:00+00:00', alerts: { arrived_at: '2026-09-12T19:20:00.000Z' } }),
    { ...job2, movement: 'at_origin', ...job2Extra },
  ] });
  // Job 2's boxes still at the garage (a second run), leave-by 4:30 PM:
  // the garage leave-by rule.
  let r = stored({ leave_by_at: '2026-09-12T20:30:00+00:00' });
  try {
    // Inside the 30 minutes the stored 'departed' and ETA on the arrived row are ignored.
    const onSite = await card('2026-09-12T19:40:00Z');
    assert.equal(onSite.headline, 'On site'); assert.equal(onSite.etaISO, null); assert.equal(onSite.stage, 'arrived');
    const next = await card('2026-09-12T19:51:00Z');
    assert.equal(next.status, 'Leave by 4:30p'); assert.equal(next.headline, 'Leave by 4:30 PM'); assert.equal(next.jobTag, 'Lee / Surf');
    const read = r.calls.find((c) => c.url.includes('/rest/v1/order_departures?'));
    assert.ok(/select=[^&]*alerts/.test(read.url) && /limit=20/.test(read.url), read.url);
  } finally { r.restore(); }
  r = stored({ movement: 'departed', eta_at: '2026-09-12T22:10:00+00:00' });
  try {
    assert.equal((await card('2026-09-12T20:40:00Z')).headline, 'ETA 6:10 | due 6:30');
  } finally { r.restore(); }
  // From stored rows, job 2 on the van with its garage leave-by (2:30 PM)
  // long past: its own ETA (3:56 PM, due 6:30 PM) keeps job 1 On site;
  // an ETA within 15 minutes of the due time ends the hold.
  r = stored({ movement: 'departed', eta_at: '2026-09-12T19:56:00+00:00' });
  try {
    assert.equal((await card('2026-09-12T19:40:00Z')).headline, 'On site');
  } finally { r.restore(); }
  r = stored({ movement: 'departed', eta_at: '2026-09-12T22:20:00+00:00' });
  try {
    assert.equal((await card('2026-09-12T19:40:00Z')).headline, 'ETA 6:20 | due 6:30');
  } finally { r.restore(); }
  // A new time on a finished job keeps its arrival stamp (only the nags reset);
  // so does an undecided coordinator time moving the alarm.
  const doneRow = () => plannedRow({ state: 'arrived', movement: 'arrived', alerts: { arrived_at: '2026-09-12T19:20:00.000Z', leave_now: {}, late_10: {} }, computed_at: '2026-09-12T19:18:00+00:00' });
  const newTime = pridwinOrder({ delivery_request: { date: '2026-09-12', window: '3:00 PM', status: 'confirmed', source: 'owner', checked_at: '2026-09-12T19:21:00Z' } });
  let run = await scanAt('2026-09-12T19:25:00Z', APPLE_ENV, { orders: [newTime], plans: [doneRow()] });
  let kept = run.h.plans.get(ORDER_ID);
  assert.equal(kept.state, 'arrived'); assert.equal(kept.alerts.arrived_at, '2026-09-12T19:20:00.000Z'); assert.equal(kept.alerts.leave_now, undefined);
  run = await scanAt('2026-09-12T19:25:00Z', APPLE_ENV, { orders: [pridwinOrder()], plans: [doneRow()], proposals: [{ order_id: ORDER_ID, intake_id: 'intake-2', proposed_arrive_at: '2026-09-12T19:00:00+00:00', proposed_label: '3:00 PM' }] });
  kept = run.h.plans.get(ORDER_ID);
  assert.equal(kept.alerts.arrived_at, '2026-09-12T19:20:00.000Z'); assert.ok(kept.alerts.leave_now);
  assert.equal(run.h.apple.etas + run.h.apple.directions + run.h.apple.geocode, 0, 'a finished job never refreshes its route');
  // A job that arrived before this rule has no stamp and never gets one
  // later, so it cannot come back as "On site" after the release.
  run = await scanAt('2026-09-12T19:25:00Z', APPLE_ENV, { orders: [pridwinOrder()], plans: [plannedRow({ state: 'arrived', movement: 'arrived', alerts: { leave_now: {} }, computed_at: '2026-09-12T19:18:00+00:00' })] });
  assert.equal(run.h.plans.get(ORDER_ID).alerts.arrived_at, undefined);
  // The stamp write fails on the flip tick (review nit, 2026-12-07): the
  // next tick, with the crew's GPS still at the stop, writes it then; once
  // they have left, a missing stamp is never written.
  {
    const atStop = { 's-crew': [fresh({ lat: PRIDWIN.lat + 0.0005, lng: PRIDWIN.lng }, '2026-09-12T19:20:00Z', 1)] };
    const opts = { orders: [pridwinOrder()], plans: [{ ...job1 }], shifts: [crewShift], points: atStop, failArrivedStamp: 1 };
    const hh = harness(opts);
    try {
      await at('2026-09-12T19:20:00Z', () => runDeparturePlanScan(APPLE_ENV));
      assert.equal(hh.plans.get(ORDER_ID).state, 'arrived');
      assert.equal(hh.plans.get(ORDER_ID).alerts.arrived_at, undefined, 'the flip tick write failed');
      atStop['s-crew'] = [fresh({ lat: PRIDWIN.lat + 0.0005, lng: PRIDWIN.lng }, '2026-09-12T19:25:00Z', 1)];
      await at('2026-09-12T19:25:00Z', () => runDeparturePlanScan(APPLE_ENV));
      assert.equal(hh.plans.get(ORDER_ID).alerts.arrived_at, '2026-09-12T19:25:00.000Z', 'stamped on the retry');
      assert.equal(hh.queuePosts().length, 0);
    } finally { hh.restore(); }
    const gone = { 's-crew': [fresh({ lat: PRIDWIN.lat + 0.0005, lng: PRIDWIN.lng }, '2026-09-12T19:20:00Z', 1)] };
    const left = harness({ orders: [pridwinOrder()], plans: [{ ...job1 }], shifts: [crewShift], points: gone, failArrivedStamp: 1 });
    try {
      await at('2026-09-12T19:20:00Z', () => runDeparturePlanScan(APPLE_ENV));
      gone['s-crew'] = [fresh({ lat: 41.06, lng: -72.15 }, '2026-09-12T19:40:00Z', 1)];
      await at('2026-09-12T19:40:00Z', () => runDeparturePlanScan(APPLE_ENV));
      assert.equal(left.plans.get(ORDER_ID).state, 'arrived');
      assert.equal(left.plans.get(ORDER_ID).alerts.arrived_at, undefined, 'the crew left: never stamped late');
    } finally { left.restore(); }
  }
  pass('two-stop day: the arrival is stamped once (retried while the crew are still at the stop), "On site" for 30 minutes, then job 2 (leave-by, then en route); a finished job keeps no ETA, no route refresh, and its stamp through a new time');
}
// ── 13b. The shift scan sends the card; location uncertainty wins ─
{
  const laShift = (id) => ({ id, worker_name: 'Hashim Nadir', worker_email: 'crew@example.invalid', market: 'ny', clock_in_at: '2026-09-12T12:30:00Z', clock_in_lat: GARAGE.lat + 0.0009, clock_in_lng: GARAGE.lng });
  const laTokens = (id) => [{ shift_id: id, email: 'owner@example.invalid', token: 'la-owner-' + id }];
  const contentStates = (h) => h.queuePosts().filter((p) => p.kind === 'la_update').map((p) => ({ tokens: p.payload.tokens, state: p.payload.aps['content-state'], event: p.payload.aps.event }));
  // At the garage at 9:00 AM with a plan: the words every build renders plus the six new keys.
  const atGarage = harness({ plans: [plannedRow()], orders: [pridwinOrder()], shifts: [laShift('la-1')], points: { 'la-1': [fresh(GARAGE, '2026-09-12T13:00:00Z', 2)] }, laTokens: laTokens('la-1') });
  try {
    await at('2026-09-12T13:00:00Z', () => runShiftStatusScan(APPLE_ENV));
    const sent = contentStates(atGarage);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].event, 'update');
    assert.deepEqual(sent[0].tokens, ['la-owner-la-1']);
    assert.deepEqual(sent[0].state, {
      status: 'Leave by 10:55a', statusMinutes: 0, lastReportISO: '2026-09-12T12:58:00.000Z', marketLabel: 'NJ',
      stage: 'garage', headline: 'Leave by 10:55 AM', jobTag: 'Canelle / Pridwin', leaveByISO: '2026-09-12T14:55:00.000Z',
    });
    // The same tick again changes nothing the phone would see: no second update.
    await at('2026-09-12T13:00:00Z', () => runShiftStatusScan(APPLE_ENV));
    assert.equal(contentStates(atGarage).length, 1);
    // One more late minute is something the phone would see: it goes out.
    atGarage.plans.get(ORDER_ID).leave_by_at = '2026-09-12T12:30:00+00:00';
    await at('2026-09-12T13:00:00Z', () => runShiftStatusScan(APPLE_ENV));
    const late = contentStates(atGarage);
    assert.equal(late.length, 2);
    assert.equal(late[1].state.status, 'Late 30m · Pridwin'); assert.equal(late[1].state.headline, 'Late 30m'); assert.equal(late[1].state.lateMinutes, 30);
  } finally { atGarage.restore(); }
  // A GPS stamp 30 minutes old cannot prove a stop or carry the plan's keys.
  const stopped = harness({ plans: [plannedRow()], orders: [pridwinOrder()], shifts: [laShift('la-2')], points: { 'la-2': [fresh({ lat: 40.7555, lng: -74.1059 }, '2026-09-12T13:00:00Z', 30)] }, laTokens: laTokens('la-2') });
  try {
    await at('2026-09-12T13:00:00Z', () => runShiftStatusScan(APPLE_ENV));
    const sent = contentStates(stopped);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].state, { status: 'Location delayed', statusMinutes: 30, lastReportISO: '2026-09-12T12:30:00.000Z', marketLabel: 'NJ', stage: 'location_delayed', headline: 'Location delayed' });
    // The plan was never even read for a stopped shift.
    assert.ok(!stopped.calls.some((c) => c.url.includes('order_departures?')));
  } finally { stopped.restore(); }
  pass('shift scan: content-state carries the card, dedupes on it, resends on a new late count; location uncertainty keeps precedence and skips the plan');
}
// ── 14. The router facade and the Apple token ───────────────────────
{
  assert.equal(routeProvider(APPLE_ENV), 'apple_maps'); assert.equal(routeProvider({ GOOGLE_ROUTES_API_KEY: 'k' }), 'google_routes'); assert.equal(routeProvider({}), 'none');
  const jwt = await appleMapsJwt(APPLE_ENV, T('2026-09-12T13:00:00Z'));
  const [head, claims] = jwt.split('.').slice(0, 2).map((p) => JSON.parse(Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString()));
  assert.deepEqual(head, { alg: 'ES256', kid: 'ABCDEFGHIJ', typ: 'JWT' });
  assert.equal(claims.iss, 'TEAM123456'); assert.equal(claims.exp - claims.iat, 1800);
  assert.equal(appleDirectionsHasFerry({ steps: [{ instructions: 'Board the North Ferry' }] }), true);
  assert.equal(appleDirectionsHasFerry({ steps: [{ instructions: 'Turn left' }], routes: [{ name: 'I-495' }] }), false);
  const noKey = await computeRoute({}, { originLat: 1, originLng: 1, destAddress: 'x' });
  assert.deepEqual(noKey, { ok: false, provider: 'none', error: 'key missing' });
  pass('router: Apple first, Google fallback, honest "key missing"; the Apple token is a 30-minute ES256 JWT');
}

console.log(`\nPASS: ${passed} departure scan checks. No network, no database, no phone.`);
