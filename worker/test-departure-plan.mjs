// Tests for the departure plan's pure functions in worker.js.
//
// Why this file exists: on 2026-09-12 the Pridwin (Shelter Island) wedding
// delivery ran 2h45 late because nothing knew a clock time, a drive time,
// or when anyone should leave the garage. These functions are the rules
// that stop that happening again. They are pinned here so a changed word
// or a shifted minute is caught before a deploy.
//
// Run it with:  node worker/test-departure-plan.mjs
//
// No test framework and no network. Everything is pure.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseArrivalTime, wallClockToUtc, etHour, marketHour, marketTimeStr, weekdayDayLabel, dayBefore, hmsLabel,
  departureDestination, originFor, leaveByMs, refreshDue, movementState, pickupSeenByGps, alertStage,
  departureQueueId, cardStatus, departureCard, cardJobTag, buildLiveActivityContentState,
  routeSanity, extractArrivalTimes, windowsConflict, pushBodyByteCap,
  departureAlertTexts, onShiftLine, dayBeforeLines, stripDateShapes, bannerPlace, tagPlace,
  confirmedSameDayRequest, confirmedContactFirstName, nextCardPlan, CARD_ARRIVED_HOLD_MS,
  CARD_NEXT_LEAVE_MARGIN_MS, crewNotesPointerOn, boxesOnVan,
  DEPARTURE_BUFFER_SECONDS, FERRY_QUEUE_SECONDS, ROUTE_CALLS_PER_TICK_MAX, departureBufferSeconds,
  cushionApplied, planAlarmMs,
} from './worker.js';

const here = dirname(fileURLToPath(import.meta.url));
let passed = 0;
const pass = (m) => { passed++; console.log('PASS: ' + m); };
const T = (iso) => Date.parse(iso);
const MIN = 60000;

// ── fixtures (made up, no real customer data beyond the incident shape) ──
const GARAGE = { lat: 40.586659, lng: -74.323824 };
const KEARNY = { lat: 40.7555, lng: -74.1059 };
const PRIDWIN = { lat: 41.0879, lng: -72.3593 };
const PLAN = {
  plan_date: '2026-09-12', market: 'ny', state: 'planned',
  arrive_at: '2026-09-12T19:30:00.000Z', leave_by_at: '2026-09-12T14:55:00.000Z',
  drive_seconds: 11100, has_ferry: true, origin_label: 'NJ garage',
  dest_address: 'Pridwin Hotel, Shelter Island, NY', window_text: 'As close to 3:30/4 PM as possible',
  venue: 'Pridwin Hotel',
};
const ORDER = { id: '567ba3a6-7101-4eeb-bb74-4fd5069724cd', client_name: 'Abigail Canelle', venue: 'Pridwin Hotel', coconuts_qty: 100, stage: 'paid_full' };
const NOBODY = { market: 'ny', onShift: [], unreachable: [] };

// ── 1. parseArrivalTime, from the shared vectors ────────────────────
const vectors = JSON.parse(readFileSync(join(here, 'test-vectors', 'window-parse.json'), 'utf8'));
for (const v of vectors) {
  const got = parseArrivalTime(v.input, v.day, v.tz);
  for (const [key, want] of Object.entries(v.expect)) {
    assert.equal(got[key], want, `parseArrivalTime(${JSON.stringify(v.input)}).${key}: got ${JSON.stringify(got[key])}, want ${JSON.stringify(want)}`);
  }
}
pass(`parseArrivalTime: all ${vectors.length} shared vectors (range, exact, deadline, assumed, none, dates and phones stripped, DST, Vegas)`);
assert.equal(stripDateShapes('3:30/4 pm').text.includes('3:30/4'), true);
assert.equal(stripDateShapes('8-9 am').text.includes('8-9'), true);
assert.equal(stripDateShapes('9-12-2026 and 9/12').text.trim(), 'and');
pass('stripDateShapes never eats a clock\'s minutes or a dash time range, and strips dates with a year');

// ── 2. wall clock helpers ───────────────────────────────────────────
assert.equal(wallClockToUtc('2026-09-12', 15, 30, 'America/New_York'), '2026-09-12T19:30:00.000Z');
assert.equal(wallClockToUtc('2026-11-01', 14, 0, 'America/New_York'), '2026-11-01T19:00:00.000Z');
assert.equal(wallClockToUtc('2026-09-12', 14, 0, 'America/Los_Angeles'), '2026-09-12T21:00:00.000Z');
assert.equal(wallClockToUtc('2026-9-12', 14, 0, 'America/New_York'), null);
assert.equal(etHour('2026-09-11T22:00:00Z'), '18');
assert.equal(etHour('2026-12-11T23:00:00Z'), '18');
assert.equal(etHour('2026-09-11T21:59:00Z'), '17');
assert.equal(marketHour('2026-09-11T22:00:00Z', 'ny'), '18');
assert.equal(marketHour('2026-09-12T01:00:00Z', 'vegas'), '18');
assert.equal(marketHour('2026-09-11T22:00:00Z', 'vegas'), '15');
assert.equal(marketHour('2026-09-11T22:00:00Z', 'atlantis'), '18');
assert.equal(marketTimeStr('2026-09-12T19:30:00Z', 'ny'), '3:30 PM');
assert.equal(marketTimeStr('2026-09-12T19:30:00Z', 'vegas'), '12:30 PM PT');
assert.equal(weekdayDayLabel('2026-09-12'), 'Sat Sep 12');
assert.equal(dayBefore('2026-10-01'), '2026-09-30');
assert.equal(hmsLabel(11100), '3h 05m');
assert.equal(hmsLabel(900), '15m');
pass('wallClockToUtc, etHour, marketHour, marketTimeStr, weekday labels, hmsLabel');

// ── 3. departureDestination ─────────────────────────────────────────
let d = departureDestination({ invoice_fulfillment: { read_status: 'complete', address: 'Pridwin Hotel, Shelter Island, NY, US' }, delivery_notes: 'x', venue: 'y' });
assert.deepEqual(d, { address: 'Pridwin Hotel, Shelter Island, NY, US', source: 'invoice', usable: true, reason: null });
d = departureDestination({ invoice_fulfillment: { read_status: 'partial', address: 'Pridwin Hotel, Shelter Island, NY, US' }, delivery_notes: 'Pridwin Hotel, Shelter Island, NY' });
assert.equal(d.source, 'delivery_notes'); assert.equal(d.usable, true);
d = departureDestination({ venue: '45 Ocean Ave' });
assert.deepEqual(d, { address: '45 Ocean Ave', source: 'venue', usable: false, reason: 'address incomplete' });
d = departureDestination({ venue: "Gurney's, Montauk" });
assert.equal(d.usable, true);
d = departureDestination({ venue: '  ', delivery_notes: null });
assert.deepEqual(d, { address: null, source: null, usable: false, reason: 'no address' });
pass('departureDestination: invoice first, then notes, then venue; incomplete addresses never reach a router');

// ── 4. originFor ────────────────────────────────────────────────────
const jaydenOpen = { id: 's1', worker_name: 'Jayden Martin', worker_email: 'j@example.invalid', market: 'ny', clock_in_at: '2026-09-12T16:12:00Z', clock_in_lat: KEARNY.lat, clock_in_lng: KEARNY.lng };
let o = originFor({ market: 'ny', openShifts: [jaydenOpen], lastShift: null });
assert.deepEqual(o, { kind: 'garage', lat: GARAGE.lat, lng: GARAGE.lng, label: 'NJ garage', shiftId: null });
assert.equal(originFor({ market: 'ny', openShifts: [], lastShift: null }).kind, 'garage');
const lianOpen = { id: 's2', worker_name: 'Lian Alpuerto', worker_email: 'l@example.invalid', market: 'vegas', clock_in_at: '2026-09-12T16:00:00Z', clock_in_lat: 36.11, clock_in_lng: -115.17 };
o = originFor({ market: 'vegas', openShifts: [lianOpen], lastShift: null });
assert.deepEqual(o, { kind: 'clock_in', lat: 36.11, lng: -115.17, label: 'where Lian clocked in', shiftId: 's2' });
o = originFor({ market: 'vegas', openShifts: [], lastShift: { id: 's0', clock_in_lat: 36.12, clock_in_lng: -115.2 } });
assert.equal(o.kind, 'last_clock_in'); assert.equal(o.lat, 36.12); assert.equal(o.label, 'last clock-in spot in Vegas');
assert.equal(originFor({ market: 'vegas', openShifts: [], lastShift: null }).kind, 'none');
const reviewer = { ...lianOpen, id: 's9', worker_email: 'appreview@hamptonscoconuts.com', clock_in_at: '2026-09-12T15:00:00Z' };
assert.equal(originFor({ market: 'vegas', openShifts: [reviewer, lianOpen], lastShift: null }).shiftId, 's2');
pass('originFor: NY is always the garage; Vegas is the clock-in spot, then the last clock-in, then none; reviewer shifts skipped');

// ── 5. leaveByMs ────────────────────────────────────────────────────
assert.equal(leaveByMs({ arriveAtMs: T('2026-09-12T19:30:00Z'), driveSeconds: 11100, hasFerry: true }), T('2026-09-12T14:55:00Z'));
assert.equal(leaveByMs({ arriveAtMs: T('2026-09-12T18:00:00Z'), driveSeconds: 11100, hasFerry: true }), T('2026-09-12T13:25:00Z'));
assert.equal(leaveByMs({ arriveAtMs: T('2026-09-12T19:30:00Z'), driveSeconds: 11100, hasFerry: false }), T('2026-09-12T14:55:00Z') + 1800 * 1000);
assert.equal(leaveByMs({ arriveAtMs: T('2026-09-12T19:30:00Z'), driveSeconds: NaN, hasFerry: true }), null);
assert.equal(leaveByMs({ arriveAtMs: T('2026-09-12T19:30:00Z'), driveSeconds: -5, hasFerry: true }), null);
assert.equal(DEPARTURE_BUFFER_SECONDS, 3600); assert.equal(FERRY_QUEUE_SECONDS, 1800); assert.equal(ROUTE_CALLS_PER_TICK_MAX, 5);
pass('leaveByMs: arrival minus drive minus 1h minus 30m ferry, floored to the minute; bad inputs are null');
// The cushion (Sidd, 2026-12-10): none for a time set in the app (the crew's
// time, already one hour before the customer's); an hour for the customer's
// own time (copied from an email by hand, or the invoice's window); an hour
// for anything unknown (the safe side).
assert.equal(departureBufferSeconds('delivery_request', 'owner'), 0);
assert.equal(departureBufferSeconds('delivery_request', 'email'), 3600);
assert.equal(departureBufferSeconds('delivery_request', undefined), 3600);
assert.equal(departureBufferSeconds('delivery_request', 'Owner'), 3600);
assert.equal(departureBufferSeconds('invoice_window', 'owner'), 3600);
assert.equal(departureBufferSeconds('invoice_window', null), 3600);
assert.equal(departureBufferSeconds('none', 'owner'), 3600);
assert.equal(departureBufferSeconds(undefined, undefined), 3600);
assert.equal(leaveByMs({ arriveAtMs: T('2026-12-11T17:00:00Z'), driveSeconds: 5149, hasFerry: false, bufferSeconds: departureBufferSeconds('delivery_request', 'owner') }), T('2026-12-11T15:34:00Z'));
pass("departureBufferSeconds: no cushion for a time set in the app, an hour for the customer's own time (a 12:00 PM app time less 1h 26m is 10:34 AM)");

// ── 6. refreshDue ───────────────────────────────────────────────────
const arrive = T('2026-09-12T19:30:00Z');
const due = (hoursOut, extra) => refreshDue({ nowMs: arrive - hoursOut * 3600000, arriveAtMs: arrive, leaveByMs: arrive - 4.5 * 3600000, computedAtMs: null, state: 'planned', movement: 'nobody', inputsChanged: false, routeFailures: 0, ...extra });
assert.equal(due(36), false);
assert.equal(due(29), true);
assert.equal(due(26, { computedAtMs: arrive - 26 * 3600000 - 50 * MIN }), false);
assert.equal(due(26, { computedAtMs: arrive - 26 * 3600000 - 61 * MIN }), true);
const leave = arrive - 4.5 * 3600000;
const dueLeave = (minToLeave, sinceMin, extra) => refreshDue({ nowMs: leave - minToLeave * MIN, arriveAtMs: arrive, leaveByMs: leave, computedAtMs: leave - minToLeave * MIN - sinceMin * MIN, state: 'planned', movement: 'at_origin', inputsChanged: false, routeFailures: 0, ...extra });
assert.equal(dueLeave(120, 14), false);
assert.equal(dueLeave(120, 16), true);
assert.equal(dueLeave(40, 5), true);
assert.equal(refreshDue({ nowMs: arrive - 3 * 3600000, arriveAtMs: arrive, leaveByMs: leave, computedAtMs: arrive - 3 * 3600000 - 10 * MIN, state: 'planned', movement: 'departed', inputsChanged: false, routeFailures: 0 }), false);
assert.equal(refreshDue({ nowMs: arrive - 3 * 3600000, arriveAtMs: arrive, leaveByMs: leave, computedAtMs: arrive - 3 * 3600000 - 16 * MIN, state: 'planned', movement: 'departed', inputsChanged: false, routeFailures: 0 }), true);
assert.equal(refreshDue({ nowMs: arrive - 45 * MIN, arriveAtMs: arrive, leaveByMs: leave, computedAtMs: arrive - 51 * MIN, state: 'planned', movement: 'departed', inputsChanged: false, routeFailures: 0 }), true);
assert.equal(due(2, { state: 'arrived' }), false);
assert.equal(due(2, { state: 'closed' }), false);
assert.equal(refreshDue({ nowMs: arrive + 61 * MIN, arriveAtMs: arrive, leaveByMs: leave, computedAtMs: null, state: 'planned', movement: 'nobody', inputsChanged: false, routeFailures: 0 }), false);
assert.equal(due(40, { inputsChanged: true }), true);
assert.equal(due(10, { computedAtMs: arrive - 10 * 3600000 - 14 * MIN, routeFailures: 2 }), false);
assert.equal(due(10, { computedAtMs: arrive - 10 * 3600000 - 16 * MIN, routeFailures: 2 }), true);
assert.equal(due(10, { computedAtMs: arrive - 10 * 3600000 - 16 * MIN, routeFailures: 7 }), false);
pass('refreshDue: the cost-control cadence (30h horizon, hourly, 15 min, 5 min, departed, failures, arrived/closed, inputsChanged)');

// ── 7. movementState and pickupSeenByGps ────────────────────────────
const now = T('2026-09-12T17:12:00Z');
const fresh = (p, minAgo = 1) => ({ ...p, at: new Date(now - minAgo * MIN).toISOString() });
const nearGarage = (m) => ({ lat: GARAGE.lat + m / 111320, lng: GARAGE.lng });
const base = { marketHasGarage: true, origin: GARAGE, dest: PRIDWIN, clockInPoint: KEARNY, nowMs: now, pickupSeenAt: null, pickupSource: null, recentPoints: [], hasOpenShift: true };
assert.equal(movementState({ ...base, newestPoint: fresh({ lat: KEARNY.lat + 0.027, lng: KEARNY.lng }) }), 'moving_no_pickup');
assert.equal(movementState({ ...base, newestPoint: fresh({ lat: KEARNY.lat + 0.027, lng: KEARNY.lng }), pickupSeenAt: '2026-09-12T16:20:00Z' }), 'departed');
assert.equal(movementState({ ...base, newestPoint: fresh({ lat: KEARNY.lat + 0.027, lng: KEARNY.lng }), recentPoints: [fresh(nearGarage(350), 40)] }), 'departed');
assert.equal(movementState({ ...base, newestPoint: fresh({ lat: KEARNY.lat + 0.027, lng: KEARNY.lng }), recentPoints: [fresh(nearGarage(550), 40), fresh(nearGarage(550), 32)] }), 'departed');
assert.equal(pickupSeenByGps([fresh(nearGarage(550), 40), fresh(nearGarage(550), 38)], GARAGE), false);
assert.equal(movementState({ ...base, newestPoint: fresh({ lat: KEARNY.lat + 0.025, lng: KEARNY.lng }), pickupSource: 'claim' }), 'departed');
assert.equal(movementState({ ...base, newestPoint: fresh({ lat: KEARNY.lat + 0.025, lng: KEARNY.lng }, 20), pickupSource: 'claim' }), 'unknown');
assert.equal(movementState({ ...base, newestPoint: fresh(nearGarage(100)) }), 'at_origin');
assert.equal(movementState({ ...base, newestPoint: fresh(nearGarage(100), 20) }), 'unknown');
assert.equal(movementState({ ...base, newestPoint: fresh({ lat: KEARNY.lat + 0.0045, lng: KEARNY.lng }) }), 'at_origin');
assert.equal(movementState({ ...base, newestPoint: null, clockInPoint: null, hasOpenShift: false }), 'nobody');
assert.equal(movementState({ ...base, newestPoint: fresh({ lat: PRIDWIN.lat + 0.002, lng: PRIDWIN.lng }) }), 'arrived');
const vegasOrigin = { lat: 36.11, lng: -115.17 };
const vegasBase = { marketHasGarage: false, origin: vegasOrigin, dest: { lat: 36.1118, lng: -115.17 }, clockInPoint: vegasOrigin, nowMs: now, pickupSeenAt: null, pickupSource: null, recentPoints: [], hasOpenShift: true };
assert.equal(movementState({ ...vegasBase, newestPoint: fresh({ lat: 36.1118, lng: -115.17 }) }), 'arrived');
assert.equal(movementState({ ...vegasBase, dest: { lat: 36.2, lng: -115.3 }, newestPoint: fresh({ lat: 36.137, lng: -115.17 }) }), 'departed');
assert.equal(movementState({ ...vegasBase, dest: { lat: 36.2, lng: -115.3 }, newestPoint: fresh({ lat: 36.1105, lng: -115.17 }) }), 'at_origin');
pass('movementState: nobody, unknown, at_origin, moving_no_pickup, departed (GPS pickup, claim), arrived, Vegas rules');

// ── 8. alertStage ───────────────────────────────────────────────────
const stageAt = (m, extra = {}) => alertStage({ nowMs: now, leaveByMs: now + m * MIN, arriveAtMs: now + (m + 270) * MIN, movement: 'at_origin', etaMs: null, alerts: {}, silenced: false, claimed: false, ...extra });
assert.equal(stageAt(63), null);
assert.deepEqual(stageAt(58), { stage: 'heads_up', index: 0, send: true, alsoStamp: [] });
assert.equal(stageAt(58, { alerts: { heads_up: { at: 'x' } } }), null);
assert.equal(stageAt(4).stage, 'leave_now');
assert.deepEqual(stageAt(4).alsoStamp, ['heads_up']);
assert.equal(stageAt(-3).stage, 'leave_now');
let s = stageAt(-12, { alerts: { leave_now: {} } });
assert.equal(s.stage, 'late'); assert.equal(s.index, 10);
s = stageAt(-35, { alerts: { late_10: {}, leave_now: {}, heads_up: {} } });
assert.equal(s.index, 30); assert.deepEqual(s.alsoStamp, []);
s = stageAt(-65);
assert.equal(s.index, 60); assert.deepEqual(s.alsoStamp, [30, 10, 'leave_now', 'heads_up']);
const arr = now + 60 * MIN;
s = alertStage({ nowMs: now, leaveByMs: now - 200 * MIN, arriveAtMs: arr, movement: 'departed', etaMs: arr + 20 * MIN, alerts: {}, silenced: false, claimed: false });
assert.equal(s.stage, 'running_late');
assert.equal(alertStage({ nowMs: now + 10 * MIN, leaveByMs: now - 200 * MIN, arriveAtMs: arr, movement: 'departed', etaMs: arr + 20 * MIN, alerts: { running_late: { at: new Date(now).toISOString(), eta: arr + 20 * MIN } }, silenced: false, claimed: false }), null);
assert.equal(alertStage({ nowMs: now + 31 * MIN, leaveByMs: now - 200 * MIN, arriveAtMs: arr, movement: 'departed', etaMs: arr + 32 * MIN, alerts: { running_late: { at: new Date(now).toISOString(), eta: arr + 20 * MIN } }, silenced: false, claimed: false }).stage, 'running_late');
assert.equal(stageAt(-500, { movement: 'arrived' }), null);
assert.equal(alertStage({ nowMs: arr + 16 * MIN, leaveByMs: arr - 270 * MIN, arriveAtMs: arr, movement: 'at_origin', etaMs: null, alerts: {}, silenced: false, claimed: false }).stage, 'missed');
assert.equal(alertStage({ nowMs: arr + 16 * MIN, leaveByMs: arr - 270 * MIN, arriveAtMs: arr, movement: 'at_origin', etaMs: null, alerts: { missed: {} }, silenced: false, claimed: false }), null);
assert.equal(stageAt(-12, { movement: 'unknown', alerts: { leave_now: {} } }).stage, 'late');
// silence and claim rules
s = stageAt(-35, { silenced: true, alerts: { late_10: {}, leave_now: {}, heads_up: {} } });
assert.equal(s.stage, 'late'); assert.equal(s.index, 30); assert.equal(s.send, false);
assert.equal(alertStage({ nowMs: arr + 16 * MIN, leaveByMs: arr - 270 * MIN, arriveAtMs: arr, movement: 'at_origin', etaMs: null, alerts: {}, silenced: true, claimed: false }).send, true);
assert.equal(stageAt(-35, { claimed: true }), null);
assert.equal(alertStage({ nowMs: now, leaveByMs: now - 200 * MIN, arriveAtMs: arr, movement: 'departed', etaMs: arr + 20 * MIN, alerts: {}, silenced: false, claimed: true }).stage, 'running_late');
s = alertStage({ nowMs: arr + 16 * MIN, leaveByMs: arr - 270 * MIN, arriveAtMs: arr, movement: 'unknown', etaMs: null, alerts: {}, silenced: false, claimed: true });
assert.equal(s.stage, 'missed'); assert.equal(s.claim, true);
s = stageAt(-125, { alerts: { late_10: {}, late_30: {}, late_60: {}, leave_now: {}, heads_up: {} } });
assert.equal(s.index, 120); assert.deepEqual(s.alsoStamp, []);
assert.equal(stageAt(-12, { movement: 'moving_no_pickup', alerts: {} }).stage, 'moving_no_pickup');
assert.equal(stageAt(-12, { movement: 'moving_no_pickup', alerts: { moving_no_pickup: {}, leave_now: {} } }).stage, 'late');
pass('alertStage: heads_up, leave_now, late 10/30/60/120/180 with silent lower stamps, running_late, missed, silence, claim, moving_no_pickup');

// ── 9. departureQueueId ─────────────────────────────────────────────
const V5 = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const q1 = await departureQueueId(ORDER.id, PLAN.arrive_at, 'late', 30);
assert.equal(q1, await departureQueueId(ORDER.id, PLAN.arrive_at, 'late', 30));
assert.notEqual(q1, await departureQueueId(ORDER.id, PLAN.arrive_at, 'late', 60));
assert.notEqual(q1, await departureQueueId(ORDER.id, PLAN.arrive_at, 'leave_now', 0));
assert.notEqual(q1, await departureQueueId(ORDER.id, '2026-09-12T18:00:00.000Z', 'late', 30));
assert.match(q1, V5);
pass('departureQueueId: stable, distinct per stage/index/arrival, version-5 uuid');

// ── 10. cardStatus ──────────────────────────────────────────────────
const cs = (extra) => cardStatus({ plan: PLAN, nowMs: T('2026-09-12T13:00:00Z'), movement: 'nobody', etaMs: null, market: 'ny', ...extra });
assert.equal(cs(), 'Leave by 10:55a');
assert.equal(cs({ nowMs: T('2026-09-12T15:00:00Z') }), 'LEAVE NOW · Pridwin');
assert.equal(cs({ nowMs: T('2026-09-12T15:25:00Z') }), 'Late 30m · Pridwin');
assert.equal(cs({ nowMs: T('2026-09-12T17:42:00Z') }), 'Late 2h47m · Pridwin');
assert.equal(cs({ movement: 'departed', etaMs: T('2026-09-12T20:45:00Z') }), 'ETA 4:45p · Pridwin');
assert.equal(cs({ movement: 'departed', etaMs: T('2026-09-12T19:00:00Z') }), 'Enroute');
assert.equal(cs({ movement: 'arrived' }), 'On site · Pridwin');
assert.equal(cs({ movement: 'moving_no_pickup' }), 'No pickup · Pridwin');
assert.equal(cardStatus({ plan: { ...PLAN, venue: "Gurney's Montauk Resort" }, nowMs: T('2026-09-12T15:00:00Z'), movement: 'nobody', market: 'ny' }), "LEAVE NOW · Gurney's");
for (const text of [cs(), cs({ nowMs: T('2026-09-12T17:42:00Z') }), cs({ movement: 'arrived' })]) assert.ok(text.length <= 20, text);
pass('cardStatus: every lock-screen status fits 20 characters and reads as the catalogue says');

// ── 10b. departureCard: the structured card build 34 renders ────────
const dc = (extra) => departureCard({ plan: PLAN, nowMs: T('2026-09-12T13:00:00Z'), movement: 'nobody', etaMs: null, market: 'ny', order: ORDER, ...extra });
assert.deepEqual(dc(), {
  status: 'Leave by 10:55a', stage: 'garage', headline: 'Leave by 10:55 AM', jobTag: 'Canelle / Pridwin',
  leaveByISO: '2026-09-12T14:55:00.000Z', etaISO: null, lateMinutes: null,
});
// The first ten minutes past leave-by are LEAVE NOW, not a late count.
assert.deepEqual(dc({ nowMs: T('2026-09-12T15:00:00Z') }), { ...dc(), status: 'LEAVE NOW · Pridwin', headline: 'LEAVE NOW' });
assert.deepEqual(dc({ nowMs: T('2026-09-12T15:25:00Z') }), { ...dc(), status: 'Late 30m · Pridwin', headline: 'Late 30m', lateMinutes: 30 });
assert.deepEqual(dc({ nowMs: T('2026-09-12T17:42:00Z') }), { ...dc(), status: 'Late 2h47m · Pridwin', headline: 'Late 2h47m', lateMinutes: 167 });
// En route: the headline is 'ETA 4:45 | due 3:30' whenever the ETA is
// known (2026-12-07); the 20-character words only say ETA when it is
// later than the due time.
assert.deepEqual(dc({ movement: 'departed', etaMs: T('2026-09-12T20:45:00Z') }), { ...dc(), status: 'ETA 4:45p · Pridwin', stage: 'enroute', headline: 'ETA 4:45 | due 3:30', etaISO: '2026-09-12T20:45:00.000Z' });
assert.deepEqual(dc({ movement: 'departed', etaMs: T('2026-09-12T19:00:00Z') }), { ...dc(), status: 'Enroute', stage: 'enroute', headline: 'ETA 3:00 | due 3:30', etaISO: '2026-09-12T19:00:00.000Z' });
assert.deepEqual(dc({ movement: 'departed' }), { ...dc(), status: 'Enroute', stage: 'enroute', headline: 'En route' });
// Still driving after the due time: 'Late 6m' (red on build 44), counted
// from the due time, with the ETA kept for the phone.
assert.deepEqual(dc({ movement: 'departed', nowMs: T('2026-09-12T19:36:00Z'), etaMs: T('2026-09-12T19:50:00Z') }),
  { ...dc(), status: 'Late 6m · Pridwin', stage: 'enroute', headline: 'Late 6m', etaISO: '2026-09-12T19:50:00.000Z', lateMinutes: 6 });
assert.deepEqual(dc({ movement: 'departed', nowMs: T('2026-09-12T20:35:00Z') }),
  { ...dc(), status: 'Late 1h05m · Pridwin', stage: 'enroute', headline: 'Late 1h05m', lateMinutes: 65 });
// Less than a whole minute past due is not late yet.
assert.equal(dc({ movement: 'departed', nowMs: T('2026-09-12T19:30:40Z'), etaMs: T('2026-09-12T19:40:00Z') }).headline, 'ETA 3:40 | due 3:30');
// 'due' is the alarm's time, on the customer's clock: the earlier of the
// time on file (3:30 PM) and an undecided coordinator time (a crew time)
// with this row's cushion added back (twelfth review, 2026-12-12). An
// earlier one (1:00 PM crew time, 2:00 PM with the hour) wins...
const ALT = { ...PLAN, alt_arrive_at: '2026-09-12T17:00:00.000Z' };
assert.equal(dc({ plan: ALT, movement: 'departed', nowMs: T('2026-09-12T17:00:00Z'), etaMs: T('2026-09-12T17:48:00Z') }).headline, 'ETA 1:48 | due 2:00');
assert.equal(dc({ plan: ALT, movement: 'departed', nowMs: T('2026-09-12T17:00:00Z'), etaMs: T('2026-09-12T17:48:00Z') }).status, 'Enroute');
assert.equal(dc({ plan: ALT, movement: 'departed', nowMs: T('2026-09-12T17:00:00Z'), etaMs: T('2026-09-12T18:12:00Z') }).status, 'ETA 2:12p · Pridwin');
assert.deepEqual(dc({ plan: ALT, movement: 'departed', nowMs: T('2026-09-12T18:06:00Z'), etaMs: T('2026-09-12T18:20:00Z') }),
  { ...dc(), status: 'Late 6m · Pridwin', stage: 'enroute', headline: 'Late 6m', etaISO: '2026-09-12T18:20:00.000Z', lateMinutes: 6 });
// ...a later one never moves the alarm, and with no time on file there is no due.
assert.equal(dc({ plan: { ...PLAN, alt_arrive_at: '2026-09-12T21:00:00.000Z' }, movement: 'departed', etaMs: T('2026-09-12T19:00:00Z') }).headline, 'ETA 3:00 | due 3:30');
assert.deepEqual(dc({ plan: { ...PLAN, arrive_at: null, alt_arrive_at: '2026-09-12T18:00:00.000Z' }, movement: 'departed', nowMs: T('2026-09-12T19:00:00Z'), etaMs: T('2026-09-12T19:20:00Z') }),
  { ...dc(), status: 'Enroute', stage: 'enroute', headline: 'ETA 3:20 PM', etaISO: '2026-09-12T19:20:00.000Z' });
// Vegas reads its own clock en route too, with no ' PT' on the card.
assert.equal(dc({ plan: { ...PLAN, market: 'vegas', arrive_at: '2026-09-12T21:00:00.000Z' }, market: 'vegas', movement: 'departed', etaMs: T('2026-09-12T20:48:00Z') }).headline, 'ETA 1:48 | due 2:00');
assert.deepEqual(dc({ movement: 'arrived', nowMs: T('2026-09-12T21:00:00Z') }), { ...dc(), status: 'On site · Pridwin', stage: 'arrived', headline: 'On site' });
// Moving without a pickup keeps its warning words even when late.
assert.deepEqual(dc({ movement: 'moving_no_pickup', nowMs: T('2026-09-12T15:25:00Z') }), { ...dc(), status: 'No pickup · Pridwin', stage: 'enroute', headline: 'No pickup' });
// No leave-by yet: nothing to say, and nothing to count down to.
assert.deepEqual(dc({ plan: { ...PLAN, leave_by_at: null } }), { ...dc(), status: '', headline: '', leaveByISO: null });
// Vegas reads its own clock and never gets a " PT" suffix on the card.
assert.equal(dc({ plan: { ...PLAN, market: 'vegas' }, market: 'vegas' }).headline, 'Leave by 7:55 AM');
assert.equal(dc({ plan: { ...PLAN, market: 'vegas' }, market: 'vegas' }).status, 'Leave by 7:55a');
// The words never drift from cardStatus: same tree, same text.
for (const extra of [{}, { nowMs: T('2026-09-12T15:00:00Z') }, { nowMs: T('2026-09-12T17:42:00Z') }, { movement: 'departed', etaMs: T('2026-09-12T20:45:00Z') }, { movement: 'departed', nowMs: T('2026-09-12T19:36:00Z'), etaMs: T('2026-09-12T19:50:00Z') }, { movement: 'arrived' }, { movement: 'moving_no_pickup' }]) {
  assert.equal(dc(extra).status, cs(extra));
}
pass('departureCard: stage, headline, leaveByISO, etaISO and lateMinutes for every movement, words identical to cardStatus');

// ── 10b2. nextCardPlan: the card follows the next unfinished job (A3) ──
{
  const ARR = '2026-09-12T19:20:00.000Z';
  const job1 = { order_id: 'job-1', state: 'planned', leave_by_at: '2026-09-12T14:55:00Z' };
  const job2 = { order_id: 'job-2', state: 'planned', leave_by_at: '2026-09-12T20:30:00Z' };
  const done1 = { ...job1, state: 'arrived', alerts: { arrived_at: ARR } };
  const at = (iso) => T(iso);
  assert.equal(CARD_ARRIVED_HOLD_MS, 30 * MIN);
  assert.equal(nextCardPlan(null, at(ARR)), null);
  assert.equal(nextCardPlan([], at(ARR)), null);
  // Both planned: the earlier leave-by, whatever order the rows come in.
  assert.equal(nextCardPlan([job2, job1], at('2026-09-12T13:00:00Z')).order_id, 'job-1');
  // Job 1 arrived: "On site" for it until 30 minutes after the stamp, then job 2.
  assert.equal(nextCardPlan([done1, job2], at('2026-09-12T19:30:00Z')).order_id, 'job-1');
  assert.equal(nextCardPlan([done1, job2], at('2026-09-12T19:49:59Z')).order_id, 'job-1');
  assert.equal(nextCardPlan([done1, job2], at('2026-09-12T19:50:00Z')).order_id, 'job-2');
  assert.equal(nextCardPlan([job2, done1], at('2026-09-12T19:51:00Z')).order_id, 'job-2');
  // The last job finished and its 30 minutes are up: nothing left to show.
  assert.equal(nextCardPlan([done1], at('2026-09-12T19:51:00Z')), null);
  // An arrived row with no stamp (arrived before this rule) or a broken stamp is finished.
  assert.equal(nextCardPlan([{ ...job1, state: 'arrived' }, job2], at('2026-09-12T19:30:00Z')).order_id, 'job-2');
  assert.equal(nextCardPlan([{ ...job1, state: 'arrived', alerts: { arrived_at: 'soon' } }, job2], at('2026-09-12T19:30:00Z')).order_id, 'job-2');
  assert.equal(nextCardPlan([{ ...job1, state: 'arrived', alerts: null }], at('2026-09-12T19:30:00Z')), null);
  // Two jobs arrived inside the window: the latest arrival.
  const done2 = { ...job2, state: 'arrived', alerts: { arrived_at: '2026-09-12T19:25:00.000Z' } };
  assert.equal(nextCardPlan([done1, done2], at('2026-09-12T19:30:00Z')).order_id, 'job-2');
  // The hold ends early once the next job's leave-by is 15 minutes away or
  // past (review nit, 2026-12-07): a tight two-stop day counts down to job
  // 2 instead of saying On site for job 1.
  assert.equal(CARD_NEXT_LEAVE_MARGIN_MS, 15 * MIN);
  const tight2 = { order_id: 'job-2', state: 'planned', leave_by_at: '2026-09-12T19:40:00Z' };
  assert.equal(nextCardPlan([done1, tight2], at('2026-09-12T19:24:59Z')).order_id, 'job-1');
  assert.equal(nextCardPlan([done1, tight2], at('2026-09-12T19:25:00Z')).order_id, 'job-2');
  assert.equal(nextCardPlan([tight2, done1], at('2026-09-12T19:45:00Z')).order_id, 'job-2');
  // A planned row whose leave-by was already behind the crew when they
  // arrived (a stale row) never cuts the hold; after the hold it is next.
  const stale0 = { order_id: 'job-0', state: 'planned', leave_by_at: '2026-09-12T14:00:00Z' };
  assert.equal(nextCardPlan([done1, stale0], at('2026-09-12T19:30:00Z')).order_id, 'job-1');
  assert.equal(nextCardPlan([done1, stale0], at('2026-09-12T19:50:00Z')).order_id, 'job-0');
  // Second review (2026-12-07): 'due after this arrival' reads the arrival
  // times, not the leave-by. Job 2's leave-by (19:00) passed while the crew
  // were driving to job 1 (arrived 19:20), but it is due at 20:30: late,
  // not stale, so it cuts the hold at once (its boxes are still at the
  // garage: no movement on file, so the garage leave-by rule applies).
  const late2 = { order_id: 'job-2', state: 'planned', leave_by_at: '2026-09-12T19:00:00Z', arrive_at: '2026-09-12T20:30:00Z' };
  assert.equal(nextCardPlan([done1, late2], at('2026-09-12T19:21:00Z')).order_id, 'job-2');
  // Due before the crew reached job 1: twelfth review (2026-12-12), a
  // planned job whose due time has already passed is late, not stale, and
  // cuts the hold (the crew reached job 1 late while job 2 was due at 2:00
  // PM). A job the crew SKIPPED is hidden by the passed rule instead, which
  // needs the reached job's own time on file (see reachA below).
  const before2 = { ...late2, arrive_at: '2026-09-12T18:00:00Z' };
  assert.equal(nextCardPlan([done1, before2], at('2026-09-12T19:21:00Z')).order_id, 'job-2');
  // A pending coordinator time before the arrival, the time on file after
  // it: the job may still be ahead, so it cuts the hold.
  const alt2 = { ...late2, arrive_at: '2026-09-12T21:00:00Z', alt_arrive_at: '2026-09-12T19:10:00Z' };
  assert.equal(nextCardPlan([done1, alt2], at('2026-09-12T19:21:00Z')).order_id, 'job-2');
  // Both times before the arrival and already past: late too (twelfth review).
  const both2 = { ...late2, arrive_at: '2026-09-12T19:15:00Z', alt_arrive_at: '2026-09-12T19:10:00Z' };
  assert.equal(nextCardPlan([done1, both2], at('2026-09-12T19:21:00Z')).order_id, 'job-2');
  // A later job due after the arrival but leaving more than 15 minutes from now keeps the hold.
  const far2 = { ...late2, leave_by_at: '2026-09-12T20:00:00Z' };
  assert.equal(nextCardPlan([done1, far2], at('2026-09-12T19:21:00Z')).order_id, 'job-1');
  assert.equal(nextCardPlan([done1, far2], at('2026-09-12T19:45:00Z')).order_id, 'job-2');
  // Third review (2026-12-07): a job whose boxes are already on the van
  // (movement 'departed', the usual multi-stop day) is read by its own
  // ETA, not its garage leave-by, which passed before the crew even
  // reached job 1. Montauk due 6:30 PM (22:30Z), garage leave-by 2:30 PM.
  const van2 = { order_id: 'job-2', state: 'planned', movement: 'departed', leave_by_at: '2026-09-12T18:30:00Z', arrive_at: '2026-09-12T22:30:00Z', eta_at: '2026-09-12T19:56:00Z' };
  assert.equal(nextCardPlan([done1, van2], at('2026-09-12T19:21:00Z')).order_id, 'job-1');
  assert.equal(nextCardPlan([van2, done1], at('2026-09-12T19:49:59Z')).order_id, 'job-1');
  assert.equal(nextCardPlan([done1, van2], at('2026-09-12T19:50:00Z')).order_id, 'job-2');
  // Its ETA plus 15 minutes reaches the due time: the hold ends at once.
  const tightVan = { ...van2, arrive_at: '2026-09-12T20:10:00Z' };
  assert.equal(nextCardPlan([done1, tightVan], at('2026-09-12T19:21:00Z')).order_id, 'job-2');
  assert.equal(nextCardPlan([done1, { ...tightVan, arrive_at: '2026-09-12T20:11:01Z' }], at('2026-09-12T19:21:00Z')).order_id, 'job-1');
  // Already late by its ETA: the hold ends at once.
  assert.equal(nextCardPlan([done1, { ...van2, eta_at: '2026-09-12T22:40:00Z' }], at('2026-09-12T19:21:00Z')).order_id, 'job-2');
  // The due time is the alarm's (the earlier pending coordinator time, a
  // crew time: 19:05 plus the row's hour is 20:05 on the customer's clock).
  assert.equal(nextCardPlan([done1, { ...van2, alt_arrive_at: '2026-09-12T19:05:00Z' }], at('2026-09-12T19:21:00Z')).order_id, 'job-2');
  // No ETA on file: the hold ends once the due time is 15 minutes away.
  const noEta = { ...van2, eta_at: null, arrive_at: '2026-09-12T19:45:00Z' };
  assert.equal(nextCardPlan([done1, noEta], at('2026-09-12T19:29:59Z')).order_id, 'job-1');
  assert.equal(nextCardPlan([done1, noEta], at('2026-09-12T19:30:00Z')).order_id, 'job-2');
  // The same job with its boxes still at the garage keeps the leave-by rule.
  assert.equal(nextCardPlan([done1, { ...van2, movement: 'at_origin' }], at('2026-09-12T19:21:00Z')).order_id, 'job-2');
  assert.equal(nextCardPlan([done1, { ...van2, movement: 'moving_no_pickup' }], at('2026-09-12T19:21:00Z')).order_id, 'job-2');
  // Boxes on the van also when the GPS SAW them leave today
  // (alerts.left_garage_at) and has since gone quiet (an iPhone parked at
  // a stop sends no points), so the garage leave-by never cuts the hold
  // then (fourth review). A garage visit alone (pickup_seen_at, usually the
  // clock-in) is NOT enough: a phone sitting still at the garage reads
  // 'unknown' too (fifth review, 2026-12-07).
  const LEFT = { left_garage_at: '2026-09-12T13:10:00Z' };
  assert.equal(boxesOnVan({ movement: 'departed' }), true);
  assert.equal(boxesOnVan({ movement: 'unknown', alerts: LEFT }), true);
  // Seventh review (2026-12-07): only a quiet phone counts. The scan
  // clears the stamp at a clock-out, so 'nobody' gets the garage ladder.
  assert.equal(boxesOnVan({ movement: 'nobody', alerts: LEFT }), false);
  assert.equal(boxesOnVan({ movement: 'unknown', pickup_seen_at: '2026-09-12T13:05:00Z' }), false);
  assert.equal(boxesOnVan({ movement: 'nobody', pickup_seen_at: '2026-09-12T13:05:00Z', alerts: {} }), false);
  assert.equal(boxesOnVan({ movement: 'unknown' }), false);
  // Seventh review: any crew at the garage could be the driver still
  // loading, so 'at_origin' never counts as boxes on the van.
  assert.equal(boxesOnVan({ movement: 'at_origin', alerts: LEFT }), false);
  assert.equal(boxesOnVan({ movement: 'moving_no_pickup', alerts: LEFT }), false);
  assert.equal(boxesOnVan({ movement: 'unknown', alerts: 'x' }), false);
  assert.equal(boxesOnVan(null), false);
  // Twelfth review (2026-12-12): the quiet stamp counts only while the van
  // could still be on the way (its time plus the drive, the ferry allowance
  // and half an hour), so the row carries its drive time and a fresh stamp.
  // Thirteenth review: the stamp also stops 10 minutes after leave-by, so this
  // row's leave-by is 19:15Z and its stamp 19:10Z (live until 19:25Z).
  const quiet2 = { ...van2, leave_by_at: '2026-09-12T19:15:00Z', movement: 'unknown', pickup_seen_at: '2026-09-12T13:05:00Z', drive_seconds: 3600, has_ferry: false, alerts: { left_garage_at: '2026-09-12T19:10:00Z' }, eta_at: null };
  assert.equal(nextCardPlan([done1, quiet2], at('2026-09-12T19:21:00Z')).order_id, 'job-1');
  assert.equal(nextCardPlan([done1, { ...quiet2, alerts: {} }], at('2026-09-12T19:21:00Z')).order_id, 'job-2');
  // A job due BEFORE a job the crew already reached was done or skipped
  // with no arrival seen: it never cuts a hold and is never picked again.
  // Pier arrived 10:05 (due 10:30); Javits due 12:00 never flipped;
  // Rockefeller arrived 11:30 (due 12:30); Industry City due 15:00.
  const pier = { order_id: 'pier', state: 'arrived', arrive_at: '2026-09-12T14:30:00Z', leave_by_at: '2026-09-12T12:00:00Z', alerts: { arrived_at: '2026-09-12T14:05:00Z' } };
  const javits = { order_id: 'javits', state: 'planned', movement: 'departed', arrive_at: '2026-09-12T16:00:00Z', leave_by_at: '2026-09-12T13:30:00Z', eta_at: '2026-09-12T15:46:00Z' };
  const rock = { order_id: 'rock', state: 'arrived', arrive_at: '2026-09-12T16:30:00Z', leave_by_at: '2026-09-12T14:00:00Z', alerts: { arrived_at: '2026-09-12T15:30:00Z' } };
  const city = { order_id: 'city', state: 'planned', movement: 'departed', arrive_at: '2026-09-12T19:00:00Z', leave_by_at: '2026-09-12T16:40:00Z', eta_at: '2026-09-12T16:05:00Z' };
  assert.equal(nextCardPlan([pier, javits, rock, city], at('2026-09-12T15:35:00Z')).order_id, 'rock');
  assert.equal(nextCardPlan([pier, javits, rock, city], at('2026-09-12T16:00:00Z')).order_id, 'city');
  assert.equal(nextCardPlan([pier, javits, rock], at('2026-09-12T17:35:00Z')), null);
  // Before the crew reach Rockefeller, Javits is still the next job.
  assert.equal(nextCardPlan([pier, javits, { ...rock, state: 'planned', alerts: {} }, city], at('2026-09-12T15:00:00Z')).order_id, 'javits');
  // Two jobs due at the same time: reaching one never passes the other.
  assert.equal(nextCardPlan([{ ...rock, arrive_at: '2026-09-12T16:00:00Z' }, javits], at('2026-09-12T16:05:00Z')).order_id, 'javits');
  // Fifth review (2026-12-07): a reached job is measured by the time the
  // crew were aiming for (its alarm time, the earlier of the time on file
  // and a pending coordinator time), so a pending time on it, earlier or
  // later, never hides the real next stop.
  const reachA = { order_id: 'A', state: 'arrived', arrive_at: '2026-09-12T17:00:00Z', alt_arrive_at: '2026-09-12T15:00:00Z', leave_by_at: '2026-09-12T14:00:00Z', alerts: { arrived_at: '2026-09-12T15:55:00Z' } };
  const nextB = { order_id: 'B', state: 'planned', movement: 'departed', arrive_at: '2026-09-12T16:45:00Z', leave_by_at: '2026-09-12T15:00:00Z', eta_at: '2026-09-12T16:40:00Z' };
  for (const iso of ['2026-09-12T16:00:00Z', '2026-09-12T16:10:00Z', '2026-09-12T16:30:00Z']) assert.equal(nextCardPlan([reachA, nextB], at(iso)).order_id, 'B', iso);
  const reachLater = { ...reachA, alt_arrive_at: '2026-09-12T19:00:00Z', alerts: { arrived_at: '2026-09-12T16:50:00Z' } };
  const nextC = { ...nextB, order_id: 'C', arrive_at: '2026-09-12T18:30:00Z', eta_at: null };
  for (const iso of ['2026-09-12T17:25:00Z', '2026-09-12T17:30:00Z', '2026-09-12T18:00:00Z']) assert.equal(nextCardPlan([reachLater, nextC], at(iso)).order_id, 'C', iso);
  // A planned row with a leave-by beats one without; without any, the first planned row.
  const noLeave = { order_id: 'job-3', state: 'planned', leave_by_at: null };
  assert.equal(nextCardPlan([noLeave, job2], at('2026-09-12T13:00:00Z')).order_id, 'job-2');
  assert.equal(nextCardPlan([noLeave], at('2026-09-12T13:00:00Z')).order_id, 'job-3');
  // Any other state is never followed.
  assert.equal(nextCardPlan([{ ...job1, state: 'closed' }, { ...job2, state: 'no_route' }], at('2026-09-12T13:00:00Z')), null);
  pass('nextCardPlan: an arrived job for 30 minutes after its stamp (less when the next job must leave within 15 minutes: garage leave-by, or its ETA once its boxes are on the van), then the next planned job by leave-by; unstamped arrivals and other states never');
}

// ── 10c. cardJobTag never carries an email, a phone or a dollar ─────
assert.equal(cardJobTag(ORDER, PLAN.dest_address), 'Canelle / Pridwin');
assert.equal(cardJobTag({ client_name: 'Abigail Canelle', delivery_notes: 'Pridwin Hotel, Shelter Island, NY' }, null), 'Canelle / Pridwin');
assert.equal(cardJobTag(null, 'Pridwin Hotel, Shelter Island, NY'), 'Pridwin');
assert.equal(cardJobTag({ client_name: 'abigail@example.invalid', venue: 'Pridwin Hotel' }, null), 'Pridwin');
assert.equal(cardJobTag({ client_name: '862-899-1468', venue: 'Pridwin Hotel' }, null), 'Pridwin');
assert.equal(cardJobTag({ client_name: '$500 Deposit', venue: 'Pridwin Hotel' }, null), 'Deposit / Pridwin');
assert.equal(cardJobTag({ client_name: 'Marcus Lee', venue: '74 Wythe Ave, Brooklyn' }, null), 'Lee / Wythe');
// A venue with no safe word falls through to the delivery notes, then the plan's destination.
assert.equal(cardJobTag({ client_name: 'Marcus Lee', venue: '74', delivery_notes: 'Wythe Hotel, Brooklyn' }, null), 'Lee / Wythe');
assert.equal(cardJobTag({ client_name: 'Marcus Lee', venue: '74', delivery_notes: '(917) 555-0100' }, 'Pridwin Hotel'), 'Lee / Pridwin');
assert.equal(cardJobTag({ client_name: 'Tom Baker', venue: "Gurney's Montauk Resort" }, null), "Baker / Gurney's");
assert.equal(cardJobTag({ client_name: 'Dana Ruiz', venue: 'Southampton, NY' }, null), 'Ruiz / Southamp');
assert.equal(cardJobTag({ client_name: 'Anna Wolfeschlegelsteinhausen', venue: '' }, ''), 'Wolfeschlege');
assert.equal(cardJobTag({ client_name: 'sales@example.invalid', venue: '$$$' }, '917-555-0100'), null);
for (const o of [ORDER, { client_name: 'a@b.c', venue: '$9 (555) 123-4567' }, { client_name: 'Jo (917) 555-0100', venue: 'Pier 17' }]) {
  const tag = cardJobTag(o, 'Pridwin Hotel') || '';
  assert.ok(!/[@$\d]/.test(tag), tag);
}
pass('cardJobTag: surname / venue word, emails, phones, street numbers and dollars dropped, null when nothing safe is left');

// ── 10d. the content state carries the card's keys only when present ─
const REPORT = '2026-09-12T12:58:00.000Z';
const OLD_SHAPE = { status: 'At NJ Garage', statusMinutes: 0, lastReportISO: REPORT, marketLabel: 'NJ' };
assert.deepEqual(buildLiveActivityContentState('At NJ Garage', 0, REPORT, 'ny'), OLD_SHAPE);
assert.deepEqual(buildLiveActivityContentState('At NJ Garage', 0, REPORT, 'ny', null), OLD_SHAPE);
const garageCard = dc();
assert.deepEqual(buildLiveActivityContentState(garageCard.status, 0, REPORT, 'ny', garageCard), {
  status: 'Leave by 10:55a', statusMinutes: 0, lastReportISO: REPORT, marketLabel: 'NJ',
  stage: 'garage', headline: 'Leave by 10:55 AM', jobTag: 'Canelle / Pridwin', leaveByISO: '2026-09-12T14:55:00.000Z',
});
const lateCard = dc({ nowMs: T('2026-09-12T15:25:00Z') });
assert.deepEqual(buildLiveActivityContentState(lateCard.status, 0, REPORT, 'ny', lateCard), {
  status: 'Late 30m · Pridwin', statusMinutes: 0, lastReportISO: REPORT, marketLabel: 'NJ',
  stage: 'garage', headline: 'Late 30m', jobTag: 'Canelle / Pridwin', leaveByISO: '2026-09-12T14:55:00.000Z', lateMinutes: 30,
});
const etaCard = dc({ movement: 'departed', etaMs: T('2026-09-12T20:45:00Z') });
assert.deepEqual(buildLiveActivityContentState(etaCard.status, 0, REPORT, 'ny', etaCard), {
  status: 'ETA 4:45p · Pridwin', statusMinutes: 0, lastReportISO: REPORT, marketLabel: 'NJ',
  stage: 'enroute', headline: 'ETA 4:45 | due 3:30', jobTag: 'Canelle / Pridwin', leaveByISO: '2026-09-12T14:55:00.000Z', etaISO: '2026-09-12T20:45:00.000Z',
});
// The key order is fixed: the update path fingerprints the JSON text.
assert.deepEqual(Object.keys(buildLiveActivityContentState(etaCard.status, 0, REPORT, 'ny', etaCard)),
  ['status', 'statusMinutes', 'lastReportISO', 'marketLabel', 'stage', 'headline', 'jobTag', 'leaveByISO', 'etaISO']);
// Stopped wins: a stale GPS never gets a countdown or a late count painted over it.
assert.deepEqual(buildLiveActivityContentState('Stopped', 30, REPORT, 'ny', lateCard), { status: 'Stopped', statusMinutes: 30, lastReportISO: REPORT, marketLabel: 'NJ' });
// Garbage in the card adds nothing: unknown stage, bad dates, a zero or negative late count.
assert.deepEqual(buildLiveActivityContentState('Enroute', 0, REPORT, 'ny', { stage: 'flying', headline: '  ', jobTag: null, leaveByISO: 'nope', etaISO: '', lateMinutes: -3 }),
  { status: 'Enroute', statusMinutes: 0, lastReportISO: REPORT, marketLabel: 'NJ' });
assert.deepEqual(buildLiveActivityContentState('Enroute', 0, REPORT, 'ny', { stage: 'Enroute', lateMinutes: 0 }), { status: 'Enroute', statusMinutes: 0, lastReportISO: REPORT, marketLabel: 'NJ', stage: 'enroute' });
pass('buildLiveActivityContentState: old shape without a card, six optional keys with one, Stopped drops them, garbage adds nothing');

// ── 11. routeSanity ─────────────────────────────────────────────────
assert.deepEqual(routeSanity({ meters: 186700, driveSeconds: 11100, endLat: PRIDWIN.lat, endLng: PRIDWIN.lng, originLat: GARAGE.lat, originLng: GARAGE.lng, marketCenter: GARAGE }), { ok: true, reason: null });
assert.equal(routeSanity({ meters: 300000, driveSeconds: 12000, endLat: 39.28, endLng: -74.58, originLat: GARAGE.lat, originLng: GARAGE.lng, marketCenter: { lat: 41.1, lng: -72.3 } }).reason, 'too_far');
assert.equal(routeSanity({ meters: 1000, driveSeconds: 3000, endLat: GARAGE.lat + 0.45, endLng: GARAGE.lng, originLat: GARAGE.lat, originLng: GARAGE.lng, marketCenter: GARAGE }).reason, 'shorter_than_straight_line');
assert.equal(routeSanity({ meters: 186700, driveSeconds: 40000, endLat: PRIDWIN.lat, endLng: PRIDWIN.lng, originLat: GARAGE.lat, originLng: GARAGE.lng, marketCenter: GARAGE }).reason, 'implausible_duration');
assert.equal(routeSanity({ meters: 1000, driveSeconds: 100, endLat: null, endLng: null, originLat: GARAGE.lat, originLng: GARAGE.lng }).reason, 'no_end_point');
pass('routeSanity: too far, shorter than the straight line, implausible duration, no end point');

// ── 12. extractArrivalTimes ─────────────────────────────────────────
const body54869 = `Resending with the correct email address!\n\nWarmest Regards,\nAnadina Saladino (she/her)\nSlick Little Bride\n862-899-1468\n\n---------- Forwarded message ---------\nFrom: Anadina Saladino <example@example.invalid>\nDate: Thu, Sep 10, 2026 at 12:12 PM\nSubject: Abigail Canelle & Nolan Walsh-Day-of Coordination Timeline-09/12/2026\nTo: <a@example.invalid>\n\nHello, everyone,\nPlease find the timeline and floor plans attached.`;
assert.deepEqual(extractArrivalTimes(body54869), []);
let times = extractArrivalTimes(body54869 + '\n\n=== ATTACHMENT: Canelle-Walsh Timeline.pdf (PDF text, 20 pages) ===\n5:00 PM Ceremony\n2:00 PM Hamptons Coconuts arrival + setup\n');
assert.equal(times.length, 1); assert.equal(times[0].hh, 14); assert.equal(times[0].where, 'attachment:Canelle-Walsh Timeline.pdf'); assert.equal(times[0].label, '2:00 PM');
assert.deepEqual(extractArrivalTimes('2:00 PM Vendors arrive').map((t) => t.hh), [14]);
assert.deepEqual(extractArrivalTimes('2:00 PM   Rentals + Bar'), []);
times = extractArrivalTimes('1:30 PM\n2:00 PM\n4:00 PM\nRentals\nHamptons Coconuts\nCeremony');
assert.deepEqual(times.map((t) => t.hh), [14]);
assert.deepEqual(extractArrivalTimes('Vendor load-in 12:00-1:00 PM').map((t) => [t.hh, t.mm]), [[12, 0]]);
assert.deepEqual(extractArrivalTimes('Coconuts delivered by 2pm').map((t) => t.hh), [14]);
assert.deepEqual(extractArrivalTimes('delivery\n(631) 555-1200'), []);
assert.deepEqual(extractArrivalTimes('Coconut delivery 2').map((t) => t.hh), []);
times = extractArrivalTimes('3:00 PM vendor arrival\n2:00 PM Hamptons Coconuts\n1:00 PM delivery of chairs\n1:00 PM coconut water');
assert.deepEqual(times.map((t) => t.hh), [13, 14, 15]);
pass('extractArrivalTimes: coordinator body yields nothing, attachment lines yield the coconut time, tables paired, ceremony lines excluded, phones ignored');
// 12b. Mail plumbing never proposes a time (the 2026-09-14 "1:24 AM" false
// alarm: a customer's reply quoted Sidd's 1:24 AM email, and his address
// carries the word "hamptons").
const replyHeader = 'Thanks Sidd, that works for us.\n\nOn Mon, Sep 14, 2026 at 1:24 AM Sidd Saxena <sidd@hamptonscoconuts.com<mailto:sidd@hamptonscoconuts.com>> wrote:\n> Hi Nadege, following up on the quote.';
assert.deepEqual(extractArrivalTimes(replyHeader), []);
assert.deepEqual(extractArrivalTimes('From: Hamptons Coconuts <sidd@hamptonscoconuts.com>\nSent: Monday, September 14, 2026 1:24 AM\nTo: Charles'), []);
assert.deepEqual(extractArrivalTimes('Submitted 04:56 PM - 11 May 2026\nName: Charles'), []);
assert.deepEqual(extractArrivalTimes('On Mon, Sep 14, 2026 at 1:24 AM Hamptons Coconuts <sidd@hamptonscoconuts.com>\nwrote:'), []);
assert.deepEqual(extractArrivalTimes('> On 9/14/2026 at 1:24 AM, Hamptons Coconuts wrote:'), []);
assert.deepEqual(extractArrivalTimes('Meeting at 9:00 AM with sidd@hamptonscoconuts.com'), []);
// The real thing ABOVE a reply header still reads, and a line that merely
// starts with "on" is not a header. What sits under the header is quoted
// text (2026-09-14, reconfirmation plan section 5): the customer's own
// words come first, our email comes after, so a quoted line is never read
// as the answer, even when it names coconuts and a time.
assert.deepEqual(extractArrivalTimes('Coconuts should arrive by 2:00 PM please\n\nOn Mon, Sep 14, 2026 at 1:24 AM Sidd Saxena <sidd@hamptonscoconuts.com> wrote:\n> Hi Nadege, following up on the quote.').map((t) => t.hh), [14]);
assert.deepEqual(extractArrivalTimes('On Mon, Sep 14, 2026 at 1:24 AM Sidd Saxena <sidd@hamptonscoconuts.com> wrote:\n> Coconuts should arrive by 2:00 PM please').map((t) => t.hh), []);
assert.deepEqual(extractArrivalTimes('On site vendor arrival at 2:00 PM').map((t) => t.hh), [14]);
pass('extractArrivalTimes: reply attribution, Sent/Date/Submitted headers and addresses never yield a time; the coconut line above a header still does, a quoted one never');
// 12c. Our own reconfirmation template quoted back is never the answer
// (Gmail "wrote:" quoting, Apple Mail ">" quoting, and Outlook's own
// From/Sent block), while a coordinator PDF pasted BELOW the quote is
// still read, because attachment sections are never stripped.
const ourTemplateLine = 'Delivery: Saturday, September 19, arriving 3:30 PM';
const gmailQuote = 'Can we do 4:00 PM for the coconut delivery instead?\n\nOn Tue, Sep 15, 2026 at 10:00 AM Sidd Saxena <sidd@hamptonscoconuts.com> wrote:\n> Hi Jamie,\n>\n> ' + ourTemplateLine + '\n> Drop off: The Maidstone, 207 Main St, East Hampton, NY 11937';
assert.deepEqual(extractArrivalTimes(gmailQuote).map((t) => [t.hh, t.mm]), [[16, 0]]);
const appleQuote = 'Confirmed, thanks!\n\n> On Sep 15, 2026, at 10:00 AM, Sidd Saxena <sidd@hamptonscoconuts.com> wrote:\n>\n> ' + ourTemplateLine;
assert.deepEqual(extractArrivalTimes(appleQuote), []);
const outlookQuote = 'Looks good.\n\n________________________________\nFrom: Sidd Saxena <sidd@hamptonscoconuts.com>\nSent: Tuesday, September 15, 2026 10:00 AM\nTo: Jamie <jamie@example.invalid>\nSubject: Your coconuts for Saturday, September 19: quick reconfirm\n\nHi Jamie,\n\n' + ourTemplateLine;
assert.deepEqual(extractArrivalTimes(outlookQuote), []);
// A forwarded coordinator email keeps its header block (their From line is not ours).
assert.deepEqual(extractArrivalTimes('FYI\n\n---------- Forwarded message ---------\nFrom: Planner <planner@example.invalid>\nDate: Thu, Sep 10, 2026 at 12:12 PM\nSubject: Timeline\n\nHamptons Coconuts arrival 2:00 PM').map((t) => t.hh), [14]);
const pdfBelowQuote = 'See attached.\n\nOn Tue, Sep 15, 2026 at 10:00 AM Sidd Saxena <sidd@hamptonscoconuts.com> wrote:\n> ' + ourTemplateLine + '\n\n=== ATTACHMENT: Run of Show.pdf (PDF text, 3 pages) ===\n5:00 PM Ceremony\n2:00 PM Hamptons Coconuts arrival + setup\n';
const pdfTimes = extractArrivalTimes(pdfBelowQuote);
assert.deepEqual(pdfTimes.map((t) => [t.hh, t.where]), [[14, 'attachment:Run of Show.pdf']]);
pass('extractArrivalTimes: our template line quoted back (Gmail, Apple Mail, Outlook) is ignored; a forward and a PDF section below a quote are still read');
assert.equal(windowsConflict({ hh: 14, mm: 0 }, { hh: 15, mm: 30 }), true);
assert.equal(windowsConflict({ hh: 15, mm: 30 }, { hh: 15, mm: 40 }), false);
assert.equal(windowsConflict(null, { hh: 15, mm: 30 }), false);
pass('windowsConflict: more than 15 minutes apart');

// ── 13. pushBodyByteCap ─────────────────────────────────────────────
const enc = new TextEncoder();
assert.equal(pushBodyByteCap('x'.repeat(900), 1500), 'x'.repeat(900));
const eight = Array.from({ length: 8 }, (_, i) => '• ' + String(i).repeat(298)).join('\n');
let capped = pushBodyByteCap(eight, 1500);
assert.ok(enc.encode(capped).length <= 1500);
assert.equal(capped.split('\n').length, 5);
assert.ok(capped.endsWith('… plus 4 more in Calendar.'), capped.slice(-40));
const multibyte = Array.from({ length: 12 }, () => '• Abigail Canelle · Pridwin Hotel · arrive 3:30 PM · leave NJ garage by 10:55 AM · 100 coconuts: brand and box them TODAY (Fri) ✓✓✓✓✓✓✓✓✓✓').join('\n');
capped = pushBodyByteCap(multibyte, 1500);
assert.ok(enc.encode(capped).length <= 1500);
assert.equal(new TextDecoder('utf-8', { fatal: true }).decode(enc.encode(capped)), capped);
pass('pushBodyByteCap: under the cap unchanged, over the cap cut at bullets with the overflow line, never a broken character');

// ── 14. departureAlertTexts and onShiftLine ─────────────────────────
let t = departureAlertTexts(PLAN, ORDER, { ...NOBODY, stage: 'heads_up', minutesToLeave: 60, nowMs: T('2026-09-12T13:55:00Z') });
assert.equal(t.title, 'Leave in 1 hour: Canelle / Pridwin');
assert.equal(t.body, 'Leave NJ garage by 10:55 AM to arrive 3:30 PM. 3h 05m with traffic incl. ferry, +1h buffer, +30m ferry. On shift (NY): nobody clocked in.');
assert.equal(departureAlertTexts(PLAN, ORDER, { ...NOBODY, stage: 'heads_up', minutesToLeave: 25, nowMs: now }).title, 'Leave in 25 min: Canelle / Pridwin');
t = departureAlertTexts(PLAN, ORDER, { ...NOBODY, stage: 'leave_now', nowMs: T('2026-09-12T14:55:00Z') });
assert.equal(t.title, 'LEAVE NOW: Canelle / Pridwin');
assert.equal(t.body, 'Leave-by 10:55 AM is now. Arrive 3:30 PM at Pridwin Hotel, Shelter Island, NY. 3h 05m + ferry. On shift (NY): nobody clocked in.');
const jayden = { name: 'Jayden Martin', clockInAtIso: '2026-09-12T16:12:00Z', atGarage: false };
t = departureAlertTexts(PLAN, ORDER, { market: 'ny', stage: 'late', index: 30, nowMs: T('2026-09-12T16:35:00Z'), onShift: [jayden], unreachable: [] });
assert.equal(t.title, 'Late 30 min: Canelle / Pridwin');
assert.equal(t.body, 'Nobody has left the NJ garage. Leaving now arrives 4:10 PM with traffic, needed 3:30 PM. On shift (NY): Jayden Martin, clocked in at 12:12 PM, not seen at the garage.');
assert.equal(onShiftLine({ market: 'ny', onShift: [{ ...jayden, atGarage: true }], unreachable: ['Jayden Martin'] }), 'Jayden Martin, at the garage since 12:12 PM (no alerts on their phone)');
assert.equal(onShiftLine({ market: 'ny', onShift: [{ name: 'Jayden Martin', gpsStaleSinceIso: '2026-09-12T16:40:00Z' }], unreachable: [] }), 'Jayden Martin, GPS stale since 12:40 PM, cannot tell if moving');
assert.equal(onShiftLine({ market: 'ny', onShift: [jayden], unreachable: [], ack: { kind: 'on_my_way', name: 'Jayden Martin', atIso: '2026-09-12T16:14:00Z' } }), 'Jayden Martin, clocked in at 12:12 PM, not seen at the garage. Jayden tapped On my way at 12:14 PM');
assert.equal(departureAlertTexts(PLAN, ORDER, { ...NOBODY, stage: 'late', index: 120, nowMs: now }).title, 'Late 2h: Canelle / Pridwin');
t = departureAlertTexts(PLAN, ORDER, { market: 'ny', stage: 'running_late', nowMs: now, onShift: [jayden], unreachable: [], etaMs: T('2026-09-12T20:45:00Z') });
assert.equal(t.title, 'Running late: Canelle / Pridwin');
assert.equal(t.body, 'ETA 4:45 PM, due 3:30 PM. Call the venue from HC Field.');
t = departureAlertTexts(PLAN, ORDER, { ...NOBODY, stage: 'missed', nowMs: T('2026-09-12T19:45:00Z') });
assert.equal(t.title, 'ARRIVAL MISSED: Canelle / Pridwin');
assert.equal(t.body, 'It is 3:45 PM. The coconuts were needed at 3:30 PM at Pridwin Hotel, Shelter Island, NY, and nobody has left the NJ garage. Call the venue now.');
t = departureAlertTexts({ ...PLAN, arrive_at: '2026-09-12T18:00:00.000Z' }, ORDER, { ...NOBODY, stage: 'missed', nowMs: T('2026-09-12T18:15:00Z'), claim: { name: 'Jayden Martin', atIso: '2026-09-12T16:14:00Z' }, gpsSeenIso: '2026-09-12T17:40:00Z' });
assert.equal(t.body, 'Jayden Martin said they left the garage at 12:14 PM. It is 2:15 PM, the coconuts were needed at 2:00 PM at Pridwin Hotel, Shelter Island, NY, and no arrival has been seen (GPS 1:40 PM). Call the venue now.');
t = departureAlertTexts(PLAN, ORDER, { market: 'ny', stage: 'moving_no_pickup', nowMs: now, onShift: [jayden], unreachable: [], etaMs: T('2026-09-12T20:45:00Z') });
assert.equal(t.title, 'Moving, no pickup: Canelle / Pridwin');
assert.equal(t.body, "Jayden Martin is moving but has not been seen at the NJ garage, where the boxes are. ETA via the garage 4:45 PM, needed 3:30 PM. If they have the boxes, they should tap 'Left the garage with the boxes' in My Day.");
t = departureAlertTexts(PLAN, ORDER, { ...NOBODY, stage: 'crew_ack', ack: { kind: 'left_garage', name: 'Jayden Martin', atIso: '2026-09-12T16:14:00Z' } });
assert.equal(t.title, 'Jayden left the garage: Canelle / Pridwin');
assert.equal(t.body, "Jayden Martin tapped 'Left the garage with the boxes' at 12:14 PM. Late nags stop; you get an ETA warning only if traffic slips. Not right? Undo in Needs you.");
t = departureAlertTexts(PLAN, ORDER, { ...NOBODY, stage: 'crew_ack', ack: { kind: 'on_my_way', name: 'Jayden Martin', atIso: '2026-09-12T16:14:00Z' } });
assert.equal(t.title, 'Jayden is on it: Canelle / Pridwin');
t = departureAlertTexts({ ...PLAN, alt_arrive_at: '2026-09-12T18:00:00.000Z' }, ORDER, { ...NOBODY, stage: 'heads_up', minutesToLeave: 60, nowMs: now, unsilencedByTimeChange: true, multiStop: 2 });
assert.ok(t.body.includes('\nUnconfirmed: crew time 2:00 PM from a coordinator email (on file As close to 3:30/4 PM as possible). This alarm uses 2:00 PM. Open Needs you to Accept or Keep.'), t.body);
assert.ok(t.body.includes('\n2 stops in NY today: each leave-by assumes it is the only stop.'));
assert.ok(t.body.endsWith('\nAlerts un-silenced: the time changed.'));
t = departureAlertTexts({ ...PLAN, state: 'no_route', route_source: 'none', route_error: '403: key missing' }, ORDER, { ...NOBODY, stage: 'cannot_plan' });
assert.equal(t.title, 'Cannot plan departure: Canelle (Sat Sep 12)');
assert.equal(t.body, 'Apple Maps routing failed (403: key missing). Leave-by unknown until it works.');
assert.equal(departureAlertTexts({ ...PLAN, state: 'no_address', dest_address: '45 Ocean Ave' }, ORDER, { ...NOBODY, stage: 'cannot_plan' }).body, 'Address "45 Ocean Ave" is incomplete (no town or state); fix it on the invoice.');
assert.equal(departureAlertTexts({ ...PLAN, state: 'no_time', window_text: 'before the ceremony' }, ORDER, { ...NOBODY, stage: 'cannot_plan' }).body, 'Window reads "before the ceremony" and I cannot read a clock time from it. Fix it in Needs you.');
const vegasPlan = { ...PLAN, market: 'vegas', origin_label: 'where Lian clocked in', arrive_at: '2026-09-12T21:00:00.000Z', leave_by_at: '2026-09-12T19:30:00.000Z', has_ferry: false, drive_seconds: 1800, dest_address: 'Wynn, Las Vegas, NV' };
t = departureAlertTexts(vegasPlan, { client_name: 'Dana Ruiz', venue: 'Wynn' }, { market: 'vegas', stage: 'leave_now', nowMs: T('2026-09-12T19:30:00Z'), onShift: [], unreachable: [] });
assert.equal(t.body, 'Leave-by 12:30 PM PT is now. Arrive 2:00 PM PT at Wynn, Las Vegas, NV. 30m. On shift (Vegas): nobody clocked in.');
for (const text of [t.body, t.title]) { assert.ok(!text.includes('@')); assert.ok(!/\d{3}[\s.-]\d{3}[\s.-]\d{4}/.test(text)); assert.ok(!text.includes('$')); }
// A clock-in origin reads without 'the' in the late, moving and missed
// words too (ninth review: 'Nobody has left the where Lian clocked in').
const vegasOrder = { client_name: 'Dana Ruiz', venue: 'Wynn' };
const vLate = departureAlertTexts(vegasPlan, vegasOrder, { market: 'vegas', stage: 'late', index: 10, nowMs: T('2026-09-12T19:40:00Z'), onShift: [], unreachable: [] });
assert.ok(vLate.body.startsWith('Nobody has left where Lian clocked in. Leaving now arrives'), vLate.body);
const vMissed = departureAlertTexts(vegasPlan, vegasOrder, { market: 'vegas', stage: 'missed', nowMs: T('2026-09-12T21:15:00Z'), onShift: [], unreachable: [] });
assert.ok(vMissed.body.includes('and nobody has left where Lian clocked in. Call the venue now.'), vMissed.body);
const vMoving = departureAlertTexts(vegasPlan, vegasOrder, { market: 'vegas', stage: 'moving_no_pickup', nowMs: T('2026-09-12T19:40:00Z'), onShift: [{ name: 'Lian Alpuerto' }], unreachable: [] });
assert.ok(vMoving.body.includes('has not been seen at where Lian clocked in, where the boxes are.'), vMoving.body);
for (const text of [vLate.body, vMissed.body, vMoving.body]) assert.ok(!/the where/.test(text), text);
assert.ok(departureAlertTexts(PLAN, ORDER, { ...NOBODY, stage: 'late', index: 30, nowMs: T('2026-09-12T16:35:00Z') }).body.startsWith('Nobody has left the NJ garage.'));
pass('departureAlertTexts: heads_up, leave_now, late, running_late, missed (claim and no claim), moving_no_pickup, crew_ack, cannot_plan, Vegas, alt/multi/unsilenced tails, no contact details');
// ── 14c. running late names the site contact only behind the phone's gate ──
// The same gate the phone uses before it shows a driver the contact
// (order-delivery-details.js confirmedDeliveryWindow): confirmed, stamped,
// a window, the order's own day, and a checked invoice that agrees.
{
  const DR = { source: 'owner', status: 'confirmed', checked_at: '2026-09-10T15:00:00Z', date: '2026-09-12', window: '3:30 PM', contact_name: 'Maria Lopez', contact_phone: '(631) 555-0199' };
  const SAME_DAY = { ...ORDER, delivery_at_utc: '2026-09-12T00:00:00+00:00', delivery_request: DR };
  const withDr = (extra) => ({ ...SAME_DAY, delivery_request: { ...DR, ...extra } });
  const CHECKED = { source: 'quickbooks', read_status: 'complete', invoice_id: 'test-invoice-1', checked_at: '2026-09-10T15:00:00Z', delivery_date: '2026-09-12', delivery_window: '3:30  pm' };
  const late = (order, plan = PLAN) => departureAlertTexts(plan, order, { market: 'ny', stage: 'running_late', nowMs: now, onShift: [jayden], unreachable: [], etaMs: T('2026-09-12T20:45:00Z') }).body;
  const named = 'ETA 4:45 PM, due 3:30 PM. Call Maria from HC Field.';
  const venue = 'ETA 4:45 PM, due 3:30 PM. Call the venue from HC Field.';
  assert.equal(late(SAME_DAY), named);
  // An emailed time Sidd confirmed counts like his own entry (the phone's rule).
  assert.equal(late(withDr({ source: 'email' })), named);
  // The order's day falls back to event_start_at, as on the phone.
  assert.equal(late({ ...SAME_DAY, delivery_at_utc: null, event_start_at: '2026-09-12T00:00:00+00:00' }), named);
  // A checked invoice that agrees (same day; same window up to case and spaces) keeps the name.
  assert.equal(late({ ...SAME_DAY, invoice_fulfillment: CHECKED }), named);
  // An invoice that was not fully checked, or is linked to another invoice, is not read, as on the phone.
  assert.equal(late({ ...SAME_DAY, invoice_fulfillment: { ...CHECKED, read_status: 'partial', delivery_date: '2026-09-13' } }), named);
  assert.equal(late({ ...SAME_DAY, external_invoice_id: 'test-invoice-2', invoice_fulfillment: { ...CHECKED, delivery_window: '4 PM' } }), named);
  const closed = [
    ['still requested', withDr({ status: 'requested' })],
    ['conflict', withDr({ status: 'conflict' })],
    ['unknown source', withDr({ source: 'robot' })],
    ['no checked_at', withDr({ checked_at: '' })],
    ['bad checked_at', withDr({ checked_at: 'not a time' })],
    ['no window', withDr({ window: '   ' })],
    ['another day', withDr({ date: '2026-09-13' })],
    ['impossible day', withDr({ date: '2026-02-30' })],
    ['no day on the request', withDr({ date: undefined })],
    ['no day on the order', { ...SAME_DAY, delivery_at_utc: null, event_start_at: null }],
    ['checked invoice on another day', { ...SAME_DAY, invoice_fulfillment: { ...CHECKED, delivery_date: '2026-09-13' } }],
    ['checked invoice with a bad day', { ...SAME_DAY, invoice_fulfillment: { ...CHECKED, delivery_date: '2026-9-12' } }],
    ['checked invoice with another window', { ...SAME_DAY, invoice_fulfillment: { ...CHECKED, delivery_window: '4 PM' } }],
    ['linked invoice with another window', { ...SAME_DAY, external_invoice_id: 'test-invoice-1', invoice_fulfillment: { ...CHECKED, delivery_window: '4 PM' } }],
    ['request is a string', { ...SAME_DAY, delivery_request: 'Maria Lopez' }],
    ['request is an array', { ...SAME_DAY, delivery_request: [DR] }],
    ['first word is a phone', withDr({ contact_name: '917-555-0142 Maria' })],
    ['first word is an email', withDr({ contact_name: 'maria@example.invalid' })],
    ['blank name', withDr({ contact_name: '   ' })],
    ['no name', withDr({ contact_name: undefined })],
    ['name is not text', withDr({ contact_name: 42 })],
    ['no order', null],
  ];
  for (const [why, order] of closed) assert.equal(late(order), venue, why);
  assert.equal(confirmedSameDayRequest(SAME_DAY), DR);
  assert.equal(confirmedSameDayRequest(withDr({ status: 'requested' })), null);
  // Only the first word, punctuation trimmed: never the surname or a number.
  assert.equal(confirmedContactFirstName(withDr({ contact_name: '  Maria,  Lopez 631-555-0199' })), 'Maria');
  assert.equal(confirmedContactFirstName(withDr({ contact_name: "O'Brien" })), "O'Brien");
  // A title or a lead word is skipped, a role is no name at all (review
  // nit, 2026-12-07): never 'Call Dr from HC Field' or 'Ask for Front'.
  for (const [name, first] of [
    ['Dr. Sam Lee', 'Sam'], ['Mrs Maria Lopez', 'Maria'], ['Chef Ana', 'Ana'], ['Ask for Dr. Sam', 'Sam'],
    ['Call Maria (planner)', 'Maria'], ['"Maria" Lopez', 'Maria'],
    ['Dr.', ''], ['the front desk', ''], ['Front Desk', ''], ['Security', ''], ['Ask for the manager', ''],
    ['Venue Manager', ''], ['TBD', ''], ['n/a', ''], ['Concierge', ''],
    // Twelfth review (2026-12-12): a venue noun where the name should be is no name.
    ['Loading Dock Maria', ''], ['Dock Maria', ''], ['Valet Sam', ''], ['Parking Garage Lee', ''], ['Hotel Manager Jo', ''], ['Marketing Dept Ana', ''],
    ['Dockery Smith', 'Dockery'], ['Baylor Reed', 'Baylor'], ['Guest Services', ''], ['Maria Dock', 'Maria'],
    // Fourth review (2026-12-07): a role phrase with its own first word.
    ['Event manager Maria', ''], ['Catering Manager', ''], ['Property manager', ''], ['Wedding planner Jess', ''],
    ['Banquet captain Tom', ''], ['Events team', ''], ['Maria Lopez', 'Maria'], ['Eve Smith', 'Eve'],
    // Fifth review (2026-12-07): a field label or access word where the
    // name should be is no name ('Ask for Cell' never prints).
    ['Cell 631-555-0144', ''], ['Mobile: 631 555 0144', ''], ['Phone 6315550144', ''], ['Gate code 4417', ''],
    ['Day-of contact Maria', ''], ['Point of contact Maria', ''], ['POC Maria', ''], ['Code 4417', ''],
    ['Grace Kim', 'Grace'], ['Hunter Lee', 'Hunter'], ['Chase Ruiz', 'Chase'], ['Rose Park', 'Rose'], ['Sky Chen', 'Sky'],
  ]) assert.equal(confirmedContactFirstName(withDr({ contact_name: name })), first, name);
  assert.equal(late(withDr({ contact_name: 'Dr. Sam Lee' })), 'ETA 4:45 PM, due 3:30 PM. Call Sam from HC Field.');
  assert.equal(late(withDr({ contact_name: 'the front desk' })), venue);
  // 'due' is the alarm's time: an earlier undecided coordinator time wins.
  assert.equal(late(SAME_DAY, { ...PLAN, alt_arrive_at: '2026-09-12T17:00:00.000Z' }), 'ETA 4:45 PM, due 2:00 PM. Call Maria from HC Field.');
  assert.equal(late(SAME_DAY, { ...PLAN, alt_arrive_at: '2026-09-12T21:00:00.000Z' }), named);
  // Vegas prints Pacific with PT, as every Vegas banner does.
  const vegas = departureAlertTexts({ ...PLAN, market: 'vegas', arrive_at: '2026-09-12T21:00:00.000Z' }, { client_name: 'Dana Ruiz', venue: 'Wynn' }, { market: 'vegas', stage: 'running_late', nowMs: now, onShift: [], unreachable: [], etaMs: T('2026-09-12T21:30:00Z') });
  assert.equal(vegas.body, 'ETA 2:30 PM PT, due 2:00 PM PT. Call the venue from HC Field.');
  for (const order of [SAME_DAY, withDr({ contact_name: '917-555-0142 Maria' })]) {
    const body = late(order);
    assert.ok(!/555|0199|0142|Lopez|@/.test(body), body);
  }
  pass('running late: "ETA, due" with the alarm time; "Call Maria" only behind the phone\'s confirmed same-day gate, else the venue; never a number or a surname');
}

// ── 15. dayBeforeLines ──────────────────────────────────────────────
const orders = [
  ORDER,
  { id: 'o2', client_name: 'Marcus Lee', venue: 'Surf Lodge, Montauk', coconuts_qty: 50 },
  { id: 'o3', client_name: 'Dana Ruiz', venue: 'Topping Rose, Bridgehampton', coconuts_qty: 60 },
  { id: 'o4', client_name: 'Priya Shah', venue: '45 Ocean Ave' },
  { id: 'o5', client_name: 'Tom Baker', venue: "Gurney's, Montauk" },
];
const plans = new Map([
  [ORDER.id, PLAN],
  ['o2', { state: 'no_time', window_text: 'before the ceremony', dest_address: 'Surf Lodge, Montauk' }],
  ['o3', { state: 'needs_ampm', window_text: '7', dest_address: 'Topping Rose, Bridgehampton' }],
  ['o4', { state: 'no_address', dest_address: '45 Ocean Ave' }],
  ['o5', { state: 'no_route', route_source: 'none', route_error: '403: API not enabled', dest_address: "Gurney's, Montauk" }],
]);
const db = dayBeforeLines('ny', orders, plans,
  [{ client_name: 'Abigail Canelle', proposed_label: '2:00 PM', on_file_window: '3:30/4 PM' }],
  [{ client_name: 'Marcus Lee', why: 'coordinator PDF read, no arrival time found' }],
  ['Jayden Martin'], { day: '2026-09-12' });
assert.equal(db.title, 'Tomorrow Sat Sep 12 (NY): 5 jobs');
assert.equal(db.manageBody.split('\n')[0], '• Abigail Canelle · Pridwin Hotel, Shelter Island, NY · arrive 3:30 PM (window "As close to 3:30/4 PM as possible") · leave NJ garage by 10:55 AM (3h 05m predicted traffic incl. ferry, +1h buffer, +30m ferry) · 100 coconuts: brand and box them TODAY (Fri)');
assert.deepEqual(db.manageBody.split('\n').slice(1), [
  '• NO TIME ON FILE: Marcus Lee · Surf Lodge, Montauk · window reads "before the ceremony" and I cannot read a clock time from it. Fix it in Needs you.',
  '• AM OR PM? Dana Ruiz · Topping Rose, Bridgehampton · window "7" has no AM or PM, so no leave-by and no alerts until you settle it in Needs you.',
  '• NO ADDRESS: Priya Shah (venue: 45 Ocean Ave, incomplete) · add the full shipping address on the invoice.',
  "• NO DRIVE TIME: Tom Baker · Gurney's, Montauk · Apple Maps routing failed (403: API not enabled). Leave-by unknown.",
  "• UNDECIDED EMAIL about tomorrow: Canelle, crew time 2:00 PM from a coordinator email, on file 3:30/4 PM. Tomorrow's alarm uses the earlier crew time until you decide (Needs you).",
  '• UNREAD EMAIL about tomorrow: Marcus Lee, coordinator PDF read, no arrival time found. Open it in Outlook.',
  '• No alerts reach: Jayden Martin (phone not registered; ask them to open HC Field and allow notifications).',
]);
assert.equal(db.teamBody, '• Abigail Canelle · Pridwin Hotel, Shelter Island, NY · arrive 3:30 PM · leave NJ garage by 10:55 AM (3h 05m incl. ferry + 1h buffer) · 100 coconuts: brand and box them TODAY (Fri)');
const alt = dayBeforeLines('ny', [ORDER], new Map([[ORDER.id, { ...PLAN, alt_arrive_at: '2026-09-12T18:00:00.000Z', leave_by_at: '2026-09-12T13:25:00.000Z' }]]), [], [], [], { day: '2026-09-12' });
assert.ok(alt.teamBody.endsWith(' · time not final (crew time 2:00 PM from a coordinator email, Sidd is deciding); the alarm uses 9:25 AM'), alt.teamBody);
const many = dayBeforeLines('ny', Array.from({ length: 15 }, (_, i) => ({ id: 'm' + i, client_name: 'Client Number ' + i, venue: 'Some Long Venue Name ' + i + ', Southampton, NY', coconuts_qty: 100 })),
  new Map(Array.from({ length: 15 }, (_, i) => ['m' + i, { ...PLAN, dest_address: 'Some Long Venue Name ' + i + ', Southampton, NY' }])), [], [], [], { day: '2026-09-12' });
assert.ok(enc.encode(many.manageBody).length <= 1500 && many.manageBody.includes('… plus'), many.manageBody.length);
assert.ok(enc.encode(many.teamBody).length <= 1500);
assert.ok(many.manageBody.includes('15 stops in NY tomorrow') || many.manageBody.includes('… plus'));
for (const text of [db.manageBody, db.teamBody]) { assert.ok(!text.includes('@')); assert.ok(!text.includes('$')); }
pass('dayBeforeLines: the manage body byte for byte, the crew body, the alt-time crew line, the 1,500-byte cap');

// ── 15c. The crew's day-before line: 'Ask for' and the notes pointer (A4) ──
// Both only behind the phone's confirmed same-day gate. The name is its
// first word, digit-filtered; the notes' text never leaves hasDropoffNotes,
// which answers only whether they are there and not blank. The pointer
// also waits for the CREW_NOTES_POINTER switch (opts.notesPointer), off
// until the HC Field build that shows the notes is on the crew's phones
// (review nit, 2026-12-07). The owner's body is unchanged.
{
  const NOTES = 'Loading dock behind the kitchen, door code 8812, ask security at 212-555-0177';
  const DR = { source: 'owner', status: 'confirmed', checked_at: '2026-09-10T15:00:00Z', date: '2026-09-12', window: '3:30 PM', contact_name: 'Maria Lopez', contact_phone: '(631) 555-0199', dropoff_notes: NOTES };
  const SAME_DAY = { ...ORDER, delivery_at_utc: '2026-09-12T00:00:00+00:00', delivery_request: DR };
  const withDr = (extra) => ({ ...SAME_DAY, delivery_request: { ...DR, ...extra } });
  const CHECKED = { source: 'quickbooks', read_status: 'complete', invoice_id: 'test-invoice-1', checked_at: '2026-09-10T15:00:00Z', delivery_date: '2026-09-12', delivery_window: '3:30 PM' };
  const lines = (order, plan = PLAN, notesPointer = true) => dayBeforeLines('ny', [order], new Map([[order.id, plan]]), [], [], [], { day: '2026-09-12', notesPointer });
  const team = (order, plan) => lines(order, plan).teamBody;
  const base = '• Abigail Canelle · Pridwin Hotel, Shelter Island, NY · arrive 3:30 PM · leave NJ garage by 10:55 AM (3h 05m incl. ferry + 1h buffer) · 100 coconuts: brand and box them TODAY (Fri)';
  assert.equal(team(SAME_DAY), base + ' · Ask for Maria · Drop-off notes in the app');
  // With a contact and no notes, or notes and no contact.
  const noNotes = { ...DR };
  delete noNotes.dropoff_notes;
  assert.equal(team({ ...SAME_DAY, delivery_request: noNotes }), base + ' · Ask for Maria');
  assert.equal(team(withDr({ contact_name: undefined })), base + ' · Drop-off notes in the app');
  // Neither: the line is exactly the old one.
  const bare = { ...noNotes };
  delete bare.contact_name;
  assert.equal(team({ ...SAME_DAY, delivery_request: bare }), base);
  // A checked invoice that agrees keeps both.
  assert.equal(team({ ...SAME_DAY, invoice_fulfillment: CHECKED }), base + ' · Ask for Maria · Drop-off notes in the app');
  // Outside the gate there is neither: still requested, another day, a
  // checked invoice that disagrees on the window or the day, no order day.
  for (const [why, order] of [
    ['still requested', withDr({ status: 'requested' })],
    ['another day', withDr({ date: '2026-09-13' })],
    ['invoice window differs', { ...SAME_DAY, invoice_fulfillment: { ...CHECKED, delivery_window: '4 PM' } }],
    ['invoice day differs', { ...SAME_DAY, invoice_fulfillment: { ...CHECKED, delivery_date: '2026-09-13' } }],
    ['no order day', { ...ORDER, delivery_request: DR }],
  ]) assert.equal(team(order), base, why);
  // A phone typed as the name is dropped; the notes pointer stays.
  assert.equal(team(withDr({ contact_name: '917-555-0142 Maria' })), base + ' · Drop-off notes in the app');
  // Blank notes never point (review nit, 2026-12-07): empty, spaces, null
  // or not text is no notes, so the crew are never sent to an empty box.
  for (const blank of ['', '   ', '\t', null, 42, { text: NOTES }]) {
    assert.equal(team(withDr({ dropoff_notes: blank })), base + ' · Ask for Maria', JSON.stringify(blank));
  }
  // The switch: off (the default, any value but true) means no pointer
  // even with notes; the name is unaffected.
  assert.equal(lines(SAME_DAY, PLAN, false).teamBody, base + ' · Ask for Maria');
  assert.equal(lines(SAME_DAY, PLAN, 'on').teamBody, base + ' · Ask for Maria');
  assert.equal(dayBeforeLines('ny', [SAME_DAY], new Map([[SAME_DAY.id, PLAN]]), [], [], [], { day: '2026-09-12' }).teamBody, base + ' · Ask for Maria');
  assert.equal(lines(withDr({ contact_name: undefined }), PLAN, false).teamBody, base);
  for (const [env, on] of [
    [{ CREW_NOTES_POINTER: 'on' }, true], [{ CREW_NOTES_POINTER: ' ON ' }, true],
    [{ CREW_NOTES_POINTER: 'off' }, false], [{ CREW_NOTES_POINTER: 'true' }, false], [{ CREW_NOTES_POINTER: '' }, false],
    [{}, false], [null, false], [undefined, false],
  ]) assert.equal(crewNotesPointerOn(env), on, JSON.stringify(env));
  // With an undecided coordinator time the caveat stays last.
  const altTeam = team(SAME_DAY, { ...PLAN, alt_arrive_at: '2026-09-12T18:00:00.000Z', leave_by_at: '2026-09-12T13:25:00.000Z' });
  assert.ok(altTeam.includes(' · Ask for Maria · Drop-off notes in the app · time not final (crew time 2:00 PM from a coordinator email'), altTeam);
  // The owner and manager body is unchanged.
  const both = lines(SAME_DAY);
  assert.equal(both.manageBody, lines(ORDER).manageBody);
  // No digit from the contact or the notes, no surname and no note words, in any body.
  for (const text of [both.manageBody, both.teamBody, altTeam, team(withDr({ contact_name: '917-555-0142 Maria' }))]) {
    assert.ok(!/631|555|0199|8812|212|0177|917|0142/.test(text), text);
    assert.ok(!/Lopez|loading dock|door code|security|kitchen/i.test(text), text);
  }
  pass('day-before crew line: "Ask for Maria" and "Drop-off notes in the app" only behind the confirmed same-day gate, the pointer only for non-blank notes with the switch on; never a number, a surname or the notes');
}

// ── 15b. The on-site location mirror never reaches a banner (2026-12-07) ─
// Migration 038 copies delivery_request.location into orders.venue while
// it is set and keeps the old venue in venue_before. A location can hold a
// gate code and a phone number. Banners print venue_before (or 'the
// venue') instead; tags never carry a digit; routing still uses the text.
{
  const LOC = 'Back gate code 4417, call Sam 917-555-0142, Southampton NY';
  const mirrorRequest = { date: '2026-09-12', window: '2:00 PM', status: 'confirmed', source: 'owner', checked_at: '2026-09-10T12:00:00Z', location: LOC, venue_before: 'Seaside Club, Southampton, NY' };
  const mirrorOrder = { id: 'mirror-1', client_name: 'Dana Ruiz', venue: LOC, coconuts_qty: 60, stage: 'paid_full', delivery_request: mirrorRequest };
  const noBefore = { ...mirrorOrder, delivery_request: { ...mirrorRequest, venue_before: null } };
  const mirrorPlan = { ...PLAN, dest_address: LOC, venue: LOC };
  // Routing is unchanged: the router still gets the location text.
  assert.equal(departureDestination(mirrorOrder).address, LOC);
  assert.equal(departureDestination(mirrorOrder).usable, true);
  assert.equal(bannerPlace(mirrorOrder, LOC), 'Seaside Club, Southampton, NY');
  assert.equal(bannerPlace(mirrorOrder, '  back GATE code 4417,  call Sam 917-555-0142, Southampton NY '), 'Seaside Club, Southampton, NY');
  assert.equal(bannerPlace(noBefore, LOC), 'the venue');
  assert.equal(bannerPlace(mirrorOrder, 'Pridwin Hotel, Shelter Island, NY'), 'Pridwin Hotel, Shelter Island, NY');
  assert.equal(bannerPlace(ORDER, 'Seaside Club, Southampton, NY'), 'Seaside Club, Southampton, NY', 'no request on the order: a clean text stays');
  // Review fix 2026-12-07: access details never print, request or not; the clean venue does.
  assert.equal(bannerPlace(ORDER, LOC), 'Pridwin Hotel', 'no request, but a gate code and a cell: the clean venue');
  assert.equal(tagPlace(mirrorOrder, LOC), 'Seaside Club, Southampton, NY');
  assert.equal(tagPlace(noBefore, LOC), '');
  const texts = [];
  let mt = departureAlertTexts(mirrorPlan, mirrorOrder, { ...NOBODY, stage: 'leave_now', nowMs: T('2026-09-12T14:55:00Z') });
  assert.equal(mt.title, 'LEAVE NOW: Ruiz / Seaside');
  assert.equal(mt.body, 'Leave-by 10:55 AM is now. Arrive 3:30 PM at Seaside Club, Southampton, NY. 3h 05m + ferry. On shift (NY): nobody clocked in.');
  texts.push(mt.title, mt.body);
  mt = departureAlertTexts(mirrorPlan, noBefore, { ...NOBODY, stage: 'missed', nowMs: T('2026-09-12T19:45:00Z') });
  assert.equal(mt.title, 'ARRIVAL MISSED: Ruiz');
  assert.equal(mt.body, 'It is 3:45 PM. The coconuts were needed at 3:30 PM at the venue, and nobody has left the NJ garage. Call the venue now.');
  texts.push(mt.title, mt.body);
  mt = departureAlertTexts({ ...mirrorPlan, state: 'no_address' }, mirrorOrder, { ...NOBODY, stage: 'cannot_plan' });
  assert.equal(mt.body, 'Address "Seaside Club, Southampton, NY" is incomplete (no town or state); fix it on the invoice.');
  texts.push(mt.title, mt.body);
  for (const stage of ['heads_up', 'late', 'moving_no_pickup', 'running_late', 'crew_ack']) {
    const x = departureAlertTexts(mirrorPlan, mirrorOrder, { ...NOBODY, stage, index: 30, minutesToLeave: 30, nowMs: now, etaMs: T('2026-09-12T20:45:00Z'), ack: { kind: 'on_my_way', name: 'Jayden Martin', atIso: '2026-09-12T16:14:00Z' } });
    texts.push(x.title, x.body);
  }
  const mdb = dayBeforeLines('ny', [mirrorOrder, { ...mirrorOrder, id: 'mirror-2' }], new Map([['mirror-1', mirrorPlan], ['mirror-2', { state: 'no_address', dest_address: LOC }]]), [], [], [], { day: '2026-09-12' });
  assert.ok(mdb.manageBody.startsWith('• Dana Ruiz · Seaside Club, Southampton, NY · arrive 3:30 PM'), mdb.manageBody);
  assert.ok(mdb.manageBody.includes('• NO ADDRESS: Dana Ruiz (venue: Seaside Club, Southampton, NY, incomplete)'), mdb.manageBody);
  assert.ok(mdb.teamBody.startsWith('• Dana Ruiz · Seaside Club, Southampton, NY · arrive 3:30 PM'), mdb.teamBody);
  texts.push(mdb.title, mdb.manageBody, mdb.teamBody);
  const mc = departureCard({ plan: mirrorPlan, nowMs: T('2026-09-12T15:00:00Z'), movement: 'nobody', etaMs: null, market: 'ny', order: mirrorOrder });
  assert.equal(mc.status, 'LEAVE NOW · Seaside');
  assert.equal(mc.jobTag, 'Ruiz / Seaside');
  // Without venue_before the card tag drops the venue word entirely.
  const mc2 = departureCard({ plan: mirrorPlan, nowMs: T('2026-09-12T15:00:00Z'), movement: 'nobody', etaMs: null, market: 'ny', order: noBefore });
  assert.equal(mc2.status, 'LEAVE NOW');
  assert.equal(mc2.jobTag, 'Ruiz');
  texts.push(mc.status, mc.headline, mc.jobTag, mc2.status, mc2.jobTag);
  for (const text of texts) {
    assert.ok(!/4417|917|555|0142/.test(text), 'location digits leaked: ' + text);
    assert.ok(!/gate code|call Sam/i.test(text), 'location words leaked: ' + text);
    assert.ok(!text.includes('@') && !/\d{3}[\s.-]\d{3}[\s.-]\d{4}/.test(text), text);
  }
  // The digit filter on its own: a street number or a code is never a tag word.
  assert.equal(departureCard({ plan: { ...PLAN, venue: '1200 Ocean Rd' }, nowMs: T('2026-09-12T15:00:00Z'), movement: 'nobody', market: 'ny', order: null }).status, 'LEAVE NOW · Ocean');
  assert.equal(departureAlertTexts(PLAN, { client_name: 'Dana Ruiz', venue: '4417 Gate' }, { ...NOBODY, stage: 'leave_now', nowMs: T('2026-09-12T14:55:00Z') }).title, 'LEAVE NOW: Ruiz / Gate');
  assert.equal(departureAlertTexts(PLAN, { client_name: 'Dana Ruiz', venue: '4417' }, { ...NOBODY, stage: 'leave_now', nowMs: T('2026-09-12T14:55:00Z') }).title, 'LEAVE NOW: Ruiz');
  pass('location mirror: banners print venue_before or "the venue", tags drop digits and the mirror, routing still gets the text');
}

// ── 15d. No '+1h buffer' words when the leave-by carries no hour ───
// Sidd, 2026-12-10: "we already added the 1 hour buffer to the delivery
// time so you dont need that 1 hr buffer on the drive time". A time set in
// the app (buffer_seconds 0) and an earlier coordinator time (a crew time)
// print the drive alone; the 30 minute ferry stays. The Dec 11 job that
// raised it: 12:00 PM set in the app, 1h 07m from the NJ garage, leave 10:53 AM.
{
  const appJob = {
    plan_date: '2026-12-11', market: 'ny', state: 'planned', buffer_seconds: 0,
    arrive_at: '2026-12-11T17:00:00.000Z', leave_by_at: '2026-12-11T15:53:00.000Z',
    drive_seconds: 4020, has_ferry: false, origin_label: 'NJ garage',
    dest_address: 'Example Loft, New York, NY', window_text: '12:00 PM', venue: 'Example Loft',
  };
  const riley = { id: 'aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa', client_name: 'Riley Hartman', venue: 'Example Loft', coconuts_qty: 45, stage: 'invoiced' };
  assert.equal(cushionApplied(appJob), false);
  assert.equal(planAlarmMs(appJob), T('2026-12-11T17:00:00.000Z'));
  let h = departureAlertTexts(appJob, riley, { ...NOBODY, stage: 'heads_up', minutesToLeave: 60, nowMs: T('2026-12-11T14:53:00Z') });
  assert.ok(h.body.startsWith('Leave NJ garage by 10:53 AM to arrive 12:00 PM. 1h 07m with traffic. On shift (NY)'), h.body);
  const d = dayBeforeLines('ny', [riley], new Map([[riley.id, appJob]]), [], [], [], { day: '2026-12-11' });
  assert.ok(d.manageBody.includes('leave NJ garage by 10:53 AM (1h 07m predicted traffic) · 45 coconuts'), d.manageBody);
  assert.ok(d.teamBody.includes('leave NJ garage by 10:53 AM (1h 07m) · 45 coconuts'), d.teamBody);
  for (const s of [h.body, d.manageBody, d.teamBody]) assert.ok(!s.includes('buffer'), s);
  // A ferry job set in the app keeps its ferry words, never the hour.
  const ferryApp = { ...PLAN, buffer_seconds: 0, leave_by_at: '2026-09-12T15:55:00.000Z' };
  h = departureAlertTexts(ferryApp, ORDER, { ...NOBODY, stage: 'heads_up', minutesToLeave: 60, nowMs: T('2026-09-12T14:55:00Z') });
  assert.ok(h.body.includes('. 3h 05m with traffic incl. ferry, +30m ferry. '), h.body);
  const df = dayBeforeLines('ny', [ORDER], new Map([[ORDER.id, ferryApp]]), [], [], [], { day: '2026-09-12' });
  assert.ok(df.manageBody.includes('(3h 05m predicted traffic incl. ferry, +30m ferry)'), df.manageBody);
  assert.ok(df.teamBody.includes('(3h 05m incl. ferry)'), df.teamBody);
  // The customer's own time (buffer 3600, or an older row with none) keeps the hour.
  assert.equal(cushionApplied(PLAN), true);
  assert.equal(cushionApplied({ ...PLAN, buffer_seconds: 3600 }), true);
  assert.equal(planAlarmMs(PLAN), T('2026-09-12T18:30:00.000Z'));
  // An earlier coordinator time (a crew time) sets the alarm: no hour words.
  const altEarly = { ...PLAN, buffer_seconds: 3600, alt_arrive_at: '2026-09-12T18:00:00.000Z', leave_by_at: '2026-09-12T14:25:00.000Z' };
  assert.equal(cushionApplied(altEarly), false);
  assert.equal(planAlarmMs(altEarly), T('2026-09-12T18:00:00.000Z'));
  h = departureAlertTexts(altEarly, ORDER, { ...NOBODY, stage: 'heads_up', minutesToLeave: 60, nowMs: T('2026-09-12T13:25:00Z') });
  assert.ok(h.body.startsWith('Leave NJ garage by 10:25 AM to arrive 3:30 PM. 3h 05m with traffic incl. ferry, +30m ferry.'), h.body);
  assert.ok(h.body.includes('This alarm uses 2:00 PM.'), h.body);
  // A later coordinator time: the time on file, less its hour, still sets
  // the alarm, the hour words stay and the alt line names that alarm time.
  const altLate = { ...PLAN, buffer_seconds: 3600, alt_arrive_at: '2026-09-12T19:00:00.000Z' };
  assert.equal(cushionApplied(altLate), true);
  h = departureAlertTexts(altLate, ORDER, { ...NOBODY, stage: 'heads_up', minutesToLeave: 60, nowMs: T('2026-09-12T13:55:00Z') });
  assert.ok(h.body.includes('3h 05m with traffic incl. ferry, +1h buffer, +30m ferry.'), h.body);
  assert.ok(h.body.includes('\nUnconfirmed: crew time 3:00 PM from a coordinator email (on file As close to 3:30/4 PM as possible). This alarm uses 2:30 PM.'), h.body);
  // An app time with an earlier coordinator time: no hour either way.
  assert.equal(cushionApplied({ ...appJob, alt_arrive_at: '2026-12-11T16:30:00.000Z' }), false);
  assert.equal(planAlarmMs({ ...appJob, alt_arrive_at: '2026-12-11T16:30:00.000Z' }), T('2026-12-11T16:30:00.000Z'));
  assert.equal(planAlarmMs(null), null);
  pass('no "+1h buffer" words without the hour: a time set in the app (the Dec 11 job, leave 10:53 AM, 1h 07m) and an earlier coordinator time print the drive alone (ferry words kept); the customer\'s own time, an older row and a later coordinator time keep the hour, and the alt line names the real alarm time');
}

// ── 16. Twelfth review (2026-12-12): one clock, the stamp's window, two-point departure ──
{
  const WX = await import('./worker.js');
  // (1) One clock. A cushioned job (the customer's own time, buffer 3600) with an
  // undecided coordinator time: the alarm counts to the EARLIER of the time on
  // file and the coordinator's crew time plus its hour. Every printed 'due' and
  // 'needed' reads that one clock (the card, running late, ARRIVAL MISSED), and
  // the card reader asks for buffer_seconds (see the scan test).
  const cushioned = { ...PLAN, buffer_seconds: 3600, alt_arrive_at: '2026-09-12T17:30:00.000Z' };
  const etaMs = T('2026-09-12T20:05:00Z');
  assert.equal(departureCard({ plan: cushioned, nowMs: T('2026-09-12T17:00:00Z'), movement: 'departed', etaMs: T('2026-09-12T18:00:00Z'), market: 'ny', order: null }).headline, 'ETA 2:00 | due 2:30');
  assert.equal(departureCard({ plan: { ...cushioned, alt_arrive_at: '2026-09-12T18:30:00.000Z' }, nowMs: T('2026-09-12T17:00:00Z'), movement: 'departed', etaMs: T('2026-09-12T18:00:00Z'), market: 'ny', order: null }).headline, 'ETA 2:00 | due 3:30');
  assert.equal(departureCard({ plan: { ...cushioned, alt_arrive_at: '2026-09-12T17:30:00.000Z' }, nowMs: T('2026-09-12T18:36:00Z'), movement: 'departed', etaMs: T('2026-09-12T19:00:00Z'), market: 'ny', order: null }).headline, 'Late 6m');
  let rl = departureAlertTexts(cushioned, ORDER, { ...NOBODY, stage: 'running_late', etaMs, nowMs: T('2026-09-12T19:00:00Z') });
  assert.ok(rl.body.startsWith('ETA 4:05 PM, due 2:30 PM.'), rl.body);
  rl = departureAlertTexts({ ...cushioned, alt_arrive_at: '2026-09-12T18:30:00.000Z' }, ORDER, { ...NOBODY, stage: 'running_late', etaMs, nowMs: T('2026-09-12T19:00:00Z') });
  assert.ok(rl.body.startsWith('ETA 4:05 PM, due 3:30 PM.'), rl.body);
  const ms = departureAlertTexts(cushioned, ORDER, { ...NOBODY, stage: 'missed', nowMs: T('2026-09-12T18:45:00Z') });
  assert.ok(ms.body.includes('needed at 2:30 PM'), ms.body);
  // An owner time (buffer 0) with a coordinator time is the plain earlier of the two.
  const ownerAlt = { ...PLAN, buffer_seconds: 0, arrive_at: '2026-09-12T18:30:00.000Z', alt_arrive_at: '2026-09-12T18:00:00.000Z' };
  assert.equal(departureCard({ plan: ownerAlt, nowMs: T('2026-09-12T17:00:00Z'), movement: 'departed', etaMs: T('2026-09-12T17:48:00Z'), market: 'ny', order: null }).headline, 'ETA 1:48 | due 2:00');

  // (2) A late job is not hidden by an earlier-reached cushioned job. Job A is
  // the customer's own 3:00 PM (crew time 2:00 PM), reached 2:05 PM. Job B is a
  // time set in the app, 2:30 PM crew time (buffer 0), still planned. B is
  // earlier than A on the customer clock but LATER on the crew clock, so the
  // crew has not passed it: the card must show B (before: nothing at 2:40 PM).
  const A = { order_id: 'A', state: 'arrived', buffer_seconds: 3600, arrive_at: '2026-09-12T19:00:00Z', leave_by_at: '2026-09-12T17:00:00Z', movement: 'arrived', alerts: { arrived_at: '2026-09-12T18:05:00Z' } };
  const B = { order_id: 'B', state: 'planned', buffer_seconds: 0, arrive_at: '2026-09-12T18:30:00Z', leave_by_at: '2026-09-12T17:30:00Z', movement: 'nobody', alerts: {} };
  for (const now of ['2026-09-12T18:10:00Z', '2026-09-12T18:40:00Z']) assert.equal(nextCardPlan([A, B], T(now)).order_id, 'B', now);
  assert.equal(nextCardPlan([B, A], T('2026-09-12T18:40:00Z')).order_id, 'B');
  // Earlier on BOTH clocks (a cushioned job the crew skipped) stays hidden.
  const skipped = { ...B, buffer_seconds: 3600, arrive_at: '2026-09-12T18:00:00Z' };
  assert.equal(nextCardPlan([A, skipped], T('2026-09-12T18:40:00Z')), null);
  // The control (A is an owner crew time too): B shows, as before.
  assert.equal(nextCardPlan([{ ...A, buffer_seconds: 0, arrive_at: '2026-09-12T18:00:00Z' }, B], T('2026-09-12T18:40:00Z')).order_id, 'B');

  // (3) The departure stamp counts only for its window: the drive, the ferry
  // allowance and half an hour. No ferry, 1h drive, stamp 12:45 PM ET (16:45Z).
  assert.equal(WX.DEPARTURE_STAMP_MARGIN_MS, 30 * MIN);
  const stamp = { alerts: { left_garage_at: '2026-09-12T16:45:00.000Z' }, drive_seconds: 3600, has_ferry: false };
  assert.equal(WX.departureStampActive(stamp, T('2026-09-12T18:15:00Z')), true);
  assert.equal(WX.departureStampActive(stamp, T('2026-09-12T18:15:01Z')), false);
  assert.equal(WX.departureStampActive({ ...stamp, has_ferry: true }, T('2026-09-12T18:45:00Z')), true);
  assert.equal(WX.departureStampActive({ ...stamp, has_ferry: true }, T('2026-09-12T18:45:01Z')), false);
  assert.equal(WX.departureStampActive({ ...stamp, drive_seconds: null }, T('2026-09-12T17:00:00Z')), false);
  assert.equal(WX.departureStampActive({ ...stamp, drive_seconds: undefined }, T('2026-09-12T17:00:00Z')), false);
  assert.equal(WX.departureStampActive({ ...stamp, alerts: {} }, T('2026-09-12T17:00:00Z')), false);
  assert.equal(WX.departureStampActive({ ...stamp, alerts: { left_garage_at: 'soon' } }, T('2026-09-12T17:00:00Z')), false);
  assert.equal(WX.departureStampActive(stamp), true);
  assert.equal(boxesOnVan({ ...stamp, movement: 'unknown' }, T('2026-09-12T18:00:00Z')), true);
  assert.equal(boxesOnVan({ ...stamp, movement: 'unknown' }, T('2026-09-12T19:00:00Z')), false);
  assert.equal(boxesOnVan({ ...stamp, movement: 'departed' }, T('2026-09-12T23:00:00Z')), true);
  assert.equal(boxesOnVan({ ...stamp, movement: 'nobody' }, T('2026-09-12T17:00:00Z')), false);
  // Thirteenth review (2026-12-12): the stamp ALSO stops 10 minutes after the
  // later of the stamp and the garage leave-by, however long the drive is.
  // An uncorroborated stamp cannot tell an errand from a real trip, so the
  // late ladder resumes within minutes of leave-by. Leave-by 18:25Z,
  // a 3h05 drive and a ferry, errand stamp 18:00Z.
  assert.equal(WX.DEPARTURE_STAMP_AFTER_LEAVE_BY_MS, 10 * MIN);
  const long = { alerts: { left_garage_at: '2026-09-12T18:00:00.000Z' }, drive_seconds: 11100, has_ferry: true, leave_by_at: '2026-09-12T18:25:00Z' };
  assert.equal(WX.departureStampActive(long, T('2026-09-12T18:35:00Z')), true);
  assert.equal(WX.departureStampActive(long, T('2026-09-12T18:35:01Z')), false);
  assert.equal(WX.departureStampActive(long, T('2026-09-12T22:00:00Z')), false);
  // Without leave_by_at (older callers) the drive window alone applies.
  assert.equal(WX.departureStampActive({ ...long, leave_by_at: undefined }, T('2026-09-12T22:00:00Z')), true);
  assert.equal(WX.departureStampActive({ ...long, leave_by_at: null }, T('2026-09-12T22:00:00Z')), true);
  // An unreadable leave-by counts for nothing (the safe side).
  assert.equal(WX.departureStampActive({ ...long, leave_by_at: 'soon' }, T('2026-09-12T18:10:00Z')), false);
  // A stamp placed AFTER leave-by gets its own 10 minutes.
  assert.equal(WX.departureStampActive({ ...long, alerts: { left_garage_at: '2026-09-12T19:00:00.000Z' } }, T('2026-09-12T19:10:00Z')), true);
  assert.equal(WX.departureStampActive({ ...long, alerts: { left_garage_at: '2026-09-12T19:00:00.000Z' } }, T('2026-09-12T19:10:01Z')), false);
  // A short drive keeps its own, shorter window.
  assert.equal(WX.departureStampActive({ ...long, drive_seconds: 600, has_ferry: false, leave_by_at: '2026-09-12T18:35:00Z' }, T('2026-09-12T18:40:00Z')), true);
  assert.equal(WX.departureStampActive({ ...long, drive_seconds: 600, has_ferry: false, leave_by_at: '2026-09-12T18:35:00Z' }, T('2026-09-12T18:40:01Z')), false);
  // boxesOnVan reads the cap too, and a live GPS 'departed' never needs it.
  assert.equal(boxesOnVan({ ...long, movement: 'unknown' }, T('2026-09-12T18:30:00Z')), true);
  assert.equal(boxesOnVan({ ...long, movement: 'unknown' }, T('2026-09-12T20:00:00Z')), false);
  assert.equal(boxesOnVan({ ...long, movement: 'departed' }, T('2026-09-12T20:00:00Z')), true);
  // The late job cuts the hold (fix 6) is pinned in 10b2 (before2 and both2).

  // (5) No garage: a crew has departed only when it is over 800 m from BOTH its
  // own clock-in and the market's start point.
  const HUB = { lat: 36.10, lng: -115.20 }, HOME = { lat: 36.145, lng: -115.20 };
  assert.equal(WX.movedOffBothPoints(HUB, HOME, HUB), false);
  assert.equal(WX.movedOffBothPoints(HOME, HOME, HUB), false);
  assert.equal(WX.movedOffBothPoints({ lat: 36.20, lng: -115.20 }, HOME, HUB), true);
  assert.equal(WX.movedOffBothPoints({ lat: 36.1, lng: -115.2 + 0.005 }, HOME, HUB), false);
  assert.equal(WX.movedOffBothPoints({ lat: 36.20, lng: -115.20 }, null, HUB), true);
  assert.equal(WX.movedOffBothPoints(HUB, null, HUB), false);
  assert.equal(WX.movedOffBothPoints({ lat: 36.20, lng: -115.20 }, null, null), false);
  assert.equal(WX.movedOffBothPoints(null, HOME, HUB), false);
  const vegasBase = { marketHasGarage: false, origin: HUB, dest: { lat: 36.1265, lng: -115.1655 }, clockInPoint: HOME, nowMs: now, pickupSeenAt: null, pickupSource: null, recentPoints: [], hasOpenShift: true };
  assert.equal(movementState({ ...vegasBase, newestPoint: fresh(HUB) }), 'at_origin');
  assert.equal(movementState({ ...vegasBase, newestPoint: fresh(HOME) }), 'at_origin');
  assert.equal(movementState({ ...vegasBase, newestPoint: fresh({ lat: 36.20, lng: -115.20 }) }), 'departed');
  // The two-point rule is the one place the crew's start point and the market origin both count.
  assert.equal(movementState({ ...vegasBase, clockInPoint: HUB, newestPoint: fresh({ lat: 36.20, lng: -115.20 }) }), 'departed');

  // (3b) Progress: a short errand is not the van heading for the job.
  assert.equal(WX.DEPARTURE_PROGRESS_M, 5000);
  const errand = { lat: GARAGE.lat + 0.018, lng: GARAGE.lng };            // about 2 km
  const real = { lat: GARAGE.lat + 0.06, lng: GARAGE.lng + 0.06 };        // about 8 km
  assert.equal(WX.tripProgress(errand, [GARAGE], PRIDWIN), false);
  assert.equal(WX.tripProgress(real, [GARAGE], PRIDWIN), true);
  assert.equal(WX.tripProgress({ lat: 41.0, lng: -72.4 }, [GARAGE], PRIDWIN), true);
  assert.equal(WX.tripProgress(real, [GARAGE, real], PRIDWIN), false);
  assert.equal(WX.tripProgress(real, [], PRIDWIN), false);
  assert.equal(WX.tripProgress(null, [GARAGE], PRIDWIN), false);
  pass('twelfth review: one clock for the alarm and every printed due/needed (the card, running late, ARRIVAL MISSED); a late job shows beside a cushioned reached job; the departure stamp expires with its window; a crew is departed only when over 800 m from both its clock-in and the market start; a trip needs 5 km of progress');
}

console.log(`\nPASS: ${passed} departure plan checks. No network, no database.`);
