// Banner privacy pins (field flow phase A, 2026-12-07).
//
// Why this file exists: Sidd's rule is that no banner, push, lock-screen
// card or Telegram text ever shows a phone number, a gate code, drop-off
// note text or the on-site location. The on-site location
// (delivery_request.location) can hold a gate code, and migration 038 copies
// it into orders.venue while it is set. The contact phone and the drop-off
// notes (migration 075, not live yet) live inside the same delivery_request
// object that the departure and confirmation scans read.
//
// Three kinds of pin:
//   1. Source: no push builder reads contact_phone at all, and the only
//      code that looks at dropoff_notes is hasDropoffNotes, pinned byte for
//      byte (it answers yes or no), so the text can never be printed by
//      accident.
//   2. Behavior: every banner builder, fed a hostile order (a location with
//      a gate code, a phone and an email; a contact phone; drop-off notes
//      with a door code; a window with a gate code and a phone; a stale
//      plan destination from before a location edit), prints no '@', no
//      phone shape, no 3-digit run taken from any of them, and no note
//      words.
//   3. Telegram: the 8am digest, the debrief prompt and the shift summary
//      (the three automatic Telegram texts that print orders.venue) run
//      through the real crons against a fake network and never print the
//      on-site location (review fix, 2026-12-07).
//
// Run it with:  node worker/test-banner-privacy.mjs
// No test framework, no network. All fixtures are made up.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker, {
  deliveryConfirmationMessage, departureAlertTexts, dayBeforeLines, departureCard, cardStatus, cardJobTag,
  buildLiveActivityContentState, proposalTexts, reconfirmTag, reconfirmPushTexts, bannerPlace, tagPlace,
  confirmedContactFirstName, bannerWindow, WINDOW_IN_APP, placeHasAccessDetails, bannerName,
} from './worker.js';

const here = dirname(fileURLToPath(import.meta.url));
const SOURCE = readFileSync(join(here, 'worker.js'), 'utf8').replace(/\r\n/g, '\n');
let passed = 0;
const pass = (m) => { passed++; console.log('PASS: ' + m); };
const T = (iso) => Date.parse(iso);

// ── 1. source pins ───────────────────────────────────────────────────
// A top-level function's text: from its declaration line to the first
// closing brace at column 0 after it.
function functionSource(name) {
  const start = new RegExp('^(?:export\\s+)?(?:async\\s+)?function\\s+' + name + '\\s*\\(', 'm').exec(SOURCE);
  assert.ok(start, 'function ' + name + ' not found in worker.js');
  const end = SOURCE.indexOf('\n}\n', start.index);
  assert.ok(end > start.index, 'end of ' + name + ' not found');
  return SOURCE.slice(start.index, end + 2);
}
// Every function that builds or sends the words of a banner, a push, a
// lock-screen card or a Telegram line about a delivery.
const PUSH_BUILDERS = [
  'deliveryConfirmationMessage', 'runDeliveryConfirmationScan',
  'requestOf', 'isLocationMirror', 'venueBeforeMirror', 'bannerPlace', 'tagPlace',
  'venueTag', 'safeTagWord', 'cardJobTag', 'cardClockStr', 'cardTimeStr', 'departureCard', 'cardStatus',
  'buildLiveActivityContentState', 'departureCardStatusForMarket', 'departureCardWordsForMarket',
  'surname', 'jobTag', 'providerName', 'breakdown', 'onShiftLine', 'altLine', 'tails', 'lateLabel',
  'departureAlertTexts', 'dayBeforeLines', 'runDeparturePlanScan', 'runDayBeforeDepartureScan',
  'proposalTexts', 'runStillWaitingScan', 'reconfirmTag', 'reconfirmPushTexts',
  // A2 (2026-12-07): the contact gate, the en route clock and the alarm time.
  'gateText', 'gateStamp', 'gateDay', 'gateSameWindow', 'confirmedSameDayRequest', 'confirmedContactFirstName',
  'cardShortClock', 'cardLateLabel', 'alarmArriveMs',
  // A3: which row the card follows.
  'nextCardPlan',
  // Review fixes (2026-12-07): the notes yes or no, the plan's current
  // place, the banner-safe window, the pointer switch, and the three
  // automatic Telegram texts that print orders.venue.
  'hasDropoffNotes', 'planPlace', 'windowClockShape', 'bannerWindow', 'quotedWindow', 'crewNotesPointerOn',
  'runDailyDigest', 'runDebriefScan', 'buildShiftSummaryText',
];
// The ONLY code allowed to look at dropoff_notes, byte for byte. It
// answers yes or no (non-blank notes), so the text never leaves it. A
// change here is a privacy change: update this pin on purpose.
const HAS_NOTES_SOURCE = [
  'function hasDropoffNotes(request) {',
  "  if (!Object.prototype.hasOwnProperty.call(request, 'dropoff_notes')) return false;",
  "  const notes = request['dropoff_notes'];",
  "  return typeof notes === 'string' && notes.trim() !== '';",
  '}',
].join('\n');
assert.equal(functionSource('hasDropoffNotes'), HAS_NOTES_SOURCE, 'hasDropoffNotes changed: it must stay a yes or no');
assert.equal(SOURCE.split(HAS_NOTES_SOURCE).length, 2, 'hasDropoffNotes appears exactly once');
function assertNoForbiddenReads(label, text) {
  assert.ok(!/contact_phone/.test(text), label + ' mentions contact_phone');
  const rest = text.split(HAS_NOTES_SOURCE).join('');
  assert.ok(!/dropoff_notes/.test(rest), label + ' reads dropoff_notes outside hasDropoffNotes');
}
for (const name of PUSH_BUILDERS) assertNoForbiddenReads(name, functionSource(name));
pass(`source: ${PUSH_BUILDERS.length} push builders never read contact_phone, and dropoff_notes only inside the pinned hasDropoffNotes`);

// The whole departure block (pure functions and wiring) too, so a new
// helper added there cannot slip past the list above.
const blockStart = SOURCE.indexOf('// DEPARTURE PLAN, pure functions');
const blockEnd = SOURCE.indexOf('// end of the departure plan wiring');
assert.ok(blockStart > 0 && blockEnd > blockStart, 'departure block markers found');
assertNoForbiddenReads('the departure block', SOURCE.slice(blockStart, blockEnd));
assert.ok(SOURCE.slice(blockStart, blockEnd).includes(HAS_NOTES_SOURCE), 'hasDropoffNotes lives in the departure block');
pass('source: the departure block never reads contact_phone, and dropoff_notes only inside the pinned hasDropoffNotes');

// The pin itself must catch a real read (so the check is not a no-op).
assert.throws(() => assertNoForbiddenReads('planted', 'const x = dr.dropoff_notes;'));
assert.throws(() => assertNoForbiddenReads('planted', "const x = dr['dropoff_notes'];"));
assert.throws(() => assertNoForbiddenReads('planted', 'const { dropoff_notes } = dr;'));
assert.throws(() => assertNoForbiddenReads('planted', 'body += dr.contact_phone;'));
assert.throws(() => assertNoForbiddenReads('planted', "if (Object.prototype.hasOwnProperty.call(dr, 'dropoff_notes')) line += 'x';"));
assert.throws(() => assertNoForbiddenReads('planted', HAS_NOTES_SOURCE.replace("notes.trim() !== ''", 'notes')));
assert.doesNotThrow(() => assertNoForbiddenReads('planted', 'const a = 1;\n' + HAS_NOTES_SOURCE + '\nconst b = 2;'));

// Every order read in a builder that prints a place reads delivery_request
// along with venue, so tagPlace and bannerPlace can tell the on-site
// location mirror apart from a venue (review fix, 2026-12-07: the reply
// scan's read and the three Telegram texts lacked it).
{
  let checked = 0;
  for (const name of [...PUSH_BUILDERS, 'runReconfirmationReplyScan', 'fetchProposalIntakes']) {
    for (const read of functionSource(name).match(/orders(?:\?select=[^'&]*|!inner\([^)]*\))/g) || []) {
      if (!/venue/.test(read)) continue;
      checked++;
      assert.ok(/delivery_request/.test(read), `${name}: an order read takes venue without delivery_request: ${read}`);
    }
  }
  assert.ok(checked >= 10, 'enough order reads were checked: ' + checked);
  pass(`source: ${checked} order reads that take venue in a banner or Telegram builder also take delivery_request`);
}
pass('source pin catches planted reads (dot, bracket, destructuring, phone, a second presence check, an edited helper) and allows only the pinned helper');

// ── 2. behavior: a hostile order through every builder ──────────────
const LOC = 'Side gate code 4417, call Sam 917-555-0142 or sam@example.invalid, Southampton NY';
const PHONE = '(631) 555-0199';
const NOTES = 'Loading dock behind the kitchen, door code 8812, ask security at 212-555-0177';
const REQUEST = {
  date: '2026-09-12', window: '2:00 PM', status: 'confirmed', source: 'owner', checked_at: '2026-09-10T12:00:00Z',
  location: LOC, venue_before: 'Seaside Club, Southampton, NY',
  contact_name: 'Maria Lopez', contact_phone: PHONE, dropoff_notes: NOTES,
};
const ORDER = {
  id: '9b1d2c3e-4f50-4a61-8b72-0c93d4e5f601', client_name: 'Dana Ruiz', venue: LOC, delivery_notes: '',
  coconuts_qty: 60, market: 'ny', stage: 'paid_full', delivery_at_utc: '2026-09-12T00:00:00+00:00',
  event_start_at: '2026-09-12T00:00:00+00:00', delivery_request: REQUEST,
};
const NO_BEFORE = { ...ORDER, delivery_request: { ...REQUEST, venue_before: null } };
const PLAN = {
  plan_date: '2026-09-12', market: 'ny', state: 'planned',
  arrive_at: '2026-09-12T18:00:00.000Z', leave_by_at: '2026-09-12T14:00:00.000Z',
  drive_seconds: 7200, has_ferry: false, origin_label: 'NJ garage',
  dest_address: LOC, window_text: '2:00 PM',
};
// A free-text window that is not a time (review fix, 2026-12-07): a gate
// code and a phone typed into it. Banners print it as WINDOW_IN_APP.
const BAD_WINDOW = 'Noon to 2, gate code 7731, text 646-555-0123';
const ORDER_W = { ...ORDER, delivery_request: { ...REQUEST, window: BAD_WINDOW } };
const NO_BEFORE_W = { ...NO_BEFORE, delivery_request: { ...NO_BEFORE.delivery_request, window: BAD_WINDOW } };
const PLAN_W = { ...PLAN, window_text: BAD_WINDOW };
// A stale plan (review fix, 2026-12-07): the destination came from the
// venue, and the stored text is the OLD location from before the owner
// edited it, so it no longer equals the request's location.
const OLD_LOC = 'Back gate 5521, Seaside Club';
const STALE_PLAN = { ...PLAN, dest_source: 'venue', dest_address: OLD_LOC };
// Delivery notes with access details as the destination (review fix,
// 2026-12-07, from the HC App H1 review): with no complete invoice
// address the notes are the banner destination. The venue is clean in
// one order and carries a gate code in the other.
const NOTES_ADDR = 'Gate code 3391 at the back, call Pat 631-555-0144, 12 Dune Rd, Southampton NY';
const CODE_VENUE = 'Pool house, gate code 6620';
const ORDER_N = { ...ORDER, venue: 'Seaside Club, Southampton, NY', delivery_notes: NOTES_ADDR,
  delivery_request: { ...REQUEST, location: null, venue_before: null } };
const ORDER_N2 = { ...ORDER_N, venue: CODE_VENUE, delivery_request: null };
const PLAN_N = { ...PLAN, dest_source: 'delivery_notes', dest_address: NOTES_ADDR };
// Second review (2026-12-07): a code with no gate or call word ('keypad
// 4417 at the side door') after a clean street address.
const KEYPAD_NOTES = '12 Dune Rd, Southampton, NY 11968, keypad 4417 at the side door';
const ORDER_N3 = { ...ORDER_N, delivery_notes: KEYPAD_NOTES };
const PLAN_N3 = { ...PLAN, dest_source: 'delivery_notes', dest_address: KEYPAD_NOTES };
// A stale location with NO access word or digit (second review): only
// planPlace keeps it off the banners, so this fixture really tests it.
const OLD_LOC2 = 'Cabana behind the tennis courts';
const STALE_PLAN2 = { ...PLAN, dest_source: 'venue', dest_address: OLD_LOC2 };
// Every 3-digit run in a secret becomes a forbidden substring.
function digitRuns(text) {
  const digits = String(text).replace(/\D+/g, ' ').split(' ').filter(Boolean);
  const runs = new Set();
  for (const d of digits) for (let i = 0; i + 3 <= d.length; i++) runs.add(d.slice(i, i + 3));
  return [...runs];
}
const FORBIDDEN_RUNS = [...new Set([...digitRuns(LOC), ...digitRuns(PHONE), ...digitRuns(NOTES), ...digitRuns(BAD_WINDOW), ...digitRuns(OLD_LOC),
  ...digitRuns(NOTES_ADDR), ...digitRuns(CODE_VENUE), ...digitRuns(KEYPAD_NOTES)])];
const FORBIDDEN_WORDS = /loading dock|door code|security|gate code|back gate|call Sam|call Pat|keypad|tennis/i;
const PHONE_SHAPE = /\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/;
const texts = [];
const collect = (label, value) => {
  if (value == null) return;
  if (typeof value === 'object') { for (const [k, v] of Object.entries(value)) collect(label + '.' + k, v); return; }
  if (typeof value === 'string') texts.push([label, value]);
};

const shift = [{ name: 'Jayden Martin', clockInAtIso: '2026-09-12T12:12:00Z', atGarage: false }];
const baseCtx = { market: 'ny', onShift: shift, unreachable: [], nowMs: T('2026-09-12T14:30:00Z'), etaMs: T('2026-09-12T18:40:00Z'), minutesToLeave: 30 };
const stages = [
  ['heads_up', {}], ['leave_now', {}], ['late', { index: 10 }], ['late', { index: 120 }], ['moving_no_pickup', {}],
  ['running_late', {}], ['missed', {}], ['missed', { claim: { name: 'Jayden Martin', atIso: '2026-09-12T14:10:00Z' }, gpsSeenIso: '2026-09-12T15:00:00Z' }],
  ['crew_ack', { ack: { kind: 'left_garage', name: 'Jayden Martin', atIso: '2026-09-12T14:10:00Z' } }],
  ['crew_ack', { ack: { kind: 'on_my_way', name: 'Jayden Martin', atIso: '2026-09-12T14:10:00Z' } }],
];
// Every builder, for one order, one plan and one on-file window text.
function runAll(order, plan, onFileWindow) {
  collect('confirmation', deliveryConfirmationMessage(order));
  for (const [stage, extra] of stages) {
    collect('alert ' + stage, departureAlertTexts({ ...plan, alt_arrive_at: '2026-09-12T17:30:00.000Z' }, order, { ...baseCtx, stage, ...extra, multiStop: 2 }));
  }
  for (const state of ['needs_ampm', 'no_time', 'no_address', 'no_route', 'no_origin']) {
    collect('cannot_plan ' + state, departureAlertTexts({ ...plan, state }, order, { ...baseCtx, stage: 'cannot_plan' }));
  }
  const side = { dest_source: plan.dest_source, dest_address: plan.dest_address, window_text: plan.window_text };
  const plans = new Map([[order.id, plan], ['x2', { ...side, state: 'no_address' }], ['x3', { ...side, state: 'no_time' }]]);
  for (const notesPointer of [false, true]) {
    collect('daybefore', dayBeforeLines('ny', [order, { ...order, id: 'x2' }, { ...order, id: 'x3' }], plans,
      [{ client_name: 'Dana Ruiz', proposed_label: '1:30 PM', on_file_window: onFileWindow }],
      [{ client_name: 'Dana Ruiz', why: 'coordinator PDF read, no arrival time found' }], ['Jayden Martin'], { day: '2026-09-12', notesPointer }));
  }
  const cardArgs = [
    { nowMs: T('2026-09-12T12:00:00Z'), movement: 'nobody' },
    { nowMs: T('2026-09-12T14:03:00Z'), movement: 'at_origin' },
    { nowMs: T('2026-09-12T15:00:00Z'), movement: 'at_origin' },
    { nowMs: T('2026-09-12T16:00:00Z'), movement: 'departed', etaMs: T('2026-09-12T18:20:00Z') },
    { nowMs: T('2026-09-12T18:06:00Z'), movement: 'departed', etaMs: T('2026-09-12T18:20:00Z') },
    { nowMs: T('2026-09-12T18:30:00Z'), movement: 'arrived' },
    { nowMs: T('2026-09-12T15:00:00Z'), movement: 'moving_no_pickup' },
  ];
  for (const a of cardArgs) {
    for (const withOrder of [order, null]) {
      const card = departureCard({ plan: { ...plan, venue: plan.dest_address }, market: 'ny', etaMs: null, ...a, order: withOrder });
      collect('card', card);
      collect('content-state', buildLiveActivityContentState(card.status, 0, '2026-09-12T14:00:00.000Z', 'ny', card));
      collect('cardStatus', cardStatus({ plan, market: 'ny', etaMs: null, ...a, order: withOrder }));
    }
  }
  collect('cardJobTag', cardJobTag(order, LOC));
  for (const kind of ['time_change', 'still_waiting', 'linked_no_time']) {
    collect('proposal ' + kind, proposalTexts(kind, order, { day: '2026-09-12', label: '1:30 PM', onFileText: onFileWindow, onFileSource: 'you, in the app', hoursLeft: 20, leaveBy: '9:30 AM', originLabel: 'NJ garage', why: 'pdf_no_time' }));
  }
  const tag = reconfirmTag(order, LOC);
  collect('reconfirmTag', tag);
  for (const kind of ['previewed', 'reminded', 'held', 'changed', 'confirmed', 'bounced']) {
    collect('reconfirm ' + kind, reconfirmPushTexts(kind, { tag, day: '2026-09-12', market: 'ny', sendAfter: '2026-09-08T13:00:00Z', sendsItself: true, reasons: ['no_window'], note: 'site contact changed' }));
  }
}
const RUNS = [
  [ORDER, PLAN, '2:00 PM'], [NO_BEFORE, PLAN, '2:00 PM'],
  [ORDER_W, PLAN_W, BAD_WINDOW], [NO_BEFORE_W, PLAN_W, BAD_WINDOW],
  [ORDER, STALE_PLAN, '2:00 PM'], [NO_BEFORE, STALE_PLAN, '2:00 PM'],
  [ORDER_N, PLAN_N, '2:00 PM'], [ORDER_N2, PLAN_N, '2:00 PM'], [ORDER_N3, PLAN_N3, '2:00 PM'],
  [ORDER, STALE_PLAN2, '2:00 PM'], [NO_BEFORE, STALE_PLAN2, '2:00 PM'],
];
for (const [order, plan, onFileWindow] of RUNS) runAll(order, plan, onFileWindow);
// Hostile text check, shared with the Telegram section below.
// The Telegram texts use ' @ ' as a separator ('60 @ Seaside Club'), so
// there only an email shape (a character on both sides of the '@') counts.
function assertClean(label, text, atSeparator = false) {
  if (atSeparator) assert.ok(!/\S@\S/.test(text), `${label}: an email shape leaked: ${text}`);
  else assert.ok(!text.includes('@'), `${label}: an '@' leaked: ${text}`);
  assert.ok(!PHONE_SHAPE.test(text), `${label}: a phone shape leaked: ${text}`);
  for (const run of FORBIDDEN_RUNS) assert.ok(!text.includes(run), `${label}: the digits ${run} leaked: ${text}`);
  assert.ok(!FORBIDDEN_WORDS.test(text), `${label}: location, window or note words leaked: ${text}`);
  assert.ok(!text.includes('Lopez'), `${label}: the contact's surname leaked: ${text}`);
}
assert.ok(texts.length > 450, 'enough banner texts were produced: ' + texts.length);
for (const [label, text] of texts) assertClean(label, text);
pass(`behavior: ${texts.length} banner, card and push strings carry no '@', no phone shape, no 3-digit run from the location, phone, notes, a bad window or a stale plan, and no note words`);

// The bad window, builder by builder: each says where the time is instead.
assert.equal(deliveryConfirmationMessage(ORDER_W).body, 'Dana Ruiz · Sep 12 · time in HC Field');
assert.equal(departureAlertTexts({ ...PLAN_W, state: 'no_time' }, ORDER_W, { ...baseCtx, stage: 'cannot_plan' }).body,
  'Window in HC Field has no clock time I can read. Fix it in Needs you.');
assert.ok(departureAlertTexts({ ...PLAN_W, alt_arrive_at: '2026-09-12T17:30:00.000Z' }, ORDER_W, { ...baseCtx, stage: 'leave_now' })
  .body.includes('crew time 1:30 PM from a coordinator email (on file in HC Field)'));
{
  const lines = dayBeforeLines('ny', [ORDER_W], new Map([[ORDER_W.id, PLAN_W]]),
    [{ client_name: 'Dana Ruiz', proposed_label: '1:30 PM', on_file_window: BAD_WINDOW }], [], [], { day: '2026-09-12' });
  assert.ok(lines.manageBody.includes('arrive 2:00 PM (window in HC Field)'), lines.manageBody);
  assert.ok(lines.manageBody.includes('crew time 1:30 PM from a coordinator email, on file in HC Field.'), lines.manageBody);
}
assert.ok(proposalTexts('time_change', ORDER_W, { day: '2026-09-12', label: '1:30 PM', onFileText: BAD_WINDOW, onFileSource: 'you, in the app', hoursLeft: 20 })
  .body.includes('On file: the window in HC Field (you, in the app).'));
// A clean window still prints word for word, as before.
assert.equal(deliveryConfirmationMessage(ORDER).body, 'Dana Ruiz · Sep 12 · 2:00 PM');
assert.equal(departureAlertTexts({ ...PLAN, state: 'no_time', window_text: 'Noon to 2' }, ORDER, { ...baseCtx, stage: 'cannot_plan' }).body,
  'Window reads "Noon to 2" and I cannot read a clock time from it. Fix it in Needs you.');
pass('a window that is not a time prints as "in HC Field" on the confirmation, the alerts, the day-before lines and the proposal banner');

// bannerWindow, case by case: a time prints, anything else stays in the app.
for (const ok of ['2:00 PM', '2 PM', '1:30-3 PM', '10am to 2pm', '1030am-1130am', '9.30 to 10', 'Noon to 2', 'between 1 and 3', '3:30/4', '12:00-12:30', 'Afternoon']) {
  assert.equal(bannerWindow(ok), ok, ok);
}
for (const bad of [BAD_WINDOW, '2pm, 4417', 'gate 12', 'after 2, call 917 555 0142', '9175550142', '2 PM sam@example.invalid',
  '$50 tip at 2', 'Suite 400 at 2', 'door #4 at 2', '2 to 4, 7731', '1030-1130am', '25:00', '2:75', '1 2 3 4 5',
  // Third review (2026-12-07): a time in words with the code in short
  // dashed or spaced pieces passed the clock check.
  'Noon, keypad 4-4-1-7', 'Noon, combo 4-4-1-7', 'Noon, alarm 4 4 1 7', 'Noon, gatecode 4-4-1-7', 'Noon, keycode 4-4-1-7',
  'Noon, lock 4-4-1-7', 'Afternoon, combination 12-13', '2 PM, keypad 12', 'Noon, code 4-4-1-7', 'Noon, keypad 4417']) {
  assert.equal(bannerWindow(bad), WINDOW_IN_APP, bad);
}
// The window keeps its own number rules (the place filter's phone count
// is not applied), so a dotted range still prints.
assert.equal(bannerWindow('9.30-11.30'), '9.30-11.30');
assert.equal(bannerWindow(''), '');
assert.equal(bannerWindow(null), '');
pass('bannerWindow: clock-shaped windows print, a code, a phone, an email, an access word or a bare 4-digit number never does');

// The stale plan: the banner and the card read the order's CURRENT venue.
{
  const heads = departureAlertTexts(STALE_PLAN, ORDER, { ...baseCtx, stage: 'heads_up' });
  const leave = departureAlertTexts(STALE_PLAN, ORDER, { ...baseCtx, stage: 'leave_now' });
  assert.ok(leave.body.includes('at Seaside Club, Southampton, NY.'), leave.body);
  assert.ok(!JSON.stringify([heads, leave]).includes('5521'));
  assert.ok(departureAlertTexts(STALE_PLAN, NO_BEFORE, { ...baseCtx, stage: 'leave_now' }).body.includes('at the venue.'));
  const card = departureCard({ plan: { ...STALE_PLAN, venue: OLD_LOC }, market: 'ny', etaMs: null, nowMs: T('2026-09-12T14:03:00Z'), movement: 'at_origin', order: ORDER });
  assert.equal(card.jobTag, cardJobTag(ORDER, LOC));
  assert.ok(!JSON.stringify(card).includes('Back'), JSON.stringify(card));
  const nb = dayBeforeLines('ny', [ORDER], new Map([[ORDER.id, STALE_PLAN]]), [], [], [], { day: '2026-09-12' });
  assert.ok(nb.manageBody.includes('Dana Ruiz · Seaside Club, Southampton, NY · arrive'), nb.manageBody);
}
pass('a stale plan destination (from before a location edit) never prints: the banners, the card and the day-before line read the current venue');

// The helpers themselves: the printed place is the venue before the
// mirror, or 'the venue'; a tag source is the venue before, or nothing.
assert.equal(bannerPlace(ORDER, LOC), 'Seaside Club, Southampton, NY');
assert.equal(bannerPlace(NO_BEFORE, LOC), 'the venue');
assert.equal(tagPlace(NO_BEFORE, LOC), '');
pass('bannerPlace and tagPlace: venue_before, then "the venue" or nothing');

// Access details in any destination text (review fix, 2026-12-07): the
// notes (or a venue) with a gate code, a cell or an email print as the
// clean venue, else 'the venue'. Street addresses still print.
assert.equal(bannerPlace(ORDER_N, NOTES_ADDR), 'Seaside Club, Southampton, NY');
assert.equal(bannerPlace(ORDER_N2, NOTES_ADDR), 'the venue');
assert.equal(bannerPlace({ delivery_request: 'not an object' }, LOC), 'the venue');
assert.equal(bannerPlace({ delivery_request: 'not an object' }, 'Seaside  Club'), 'Seaside Club');
{
  const leave = departureAlertTexts(PLAN_N, ORDER_N, { ...baseCtx, stage: 'leave_now' });
  assert.ok(leave.body.includes('at Seaside Club, Southampton, NY.'), leave.body);
  assert.ok(departureAlertTexts(PLAN_N, ORDER_N2, { ...baseCtx, stage: 'leave_now' }).body.includes('at the venue.'));
  const nb = dayBeforeLines('ny', [ORDER_N], new Map([[ORDER_N.id, PLAN_N]]), [], [], [], { day: '2026-09-12' });
  assert.ok(nb.manageBody.includes('Dana Ruiz · Seaside Club, Southampton, NY · arrive'), nb.manageBody);
}
for (const ok of ['12 Dune Rd, Southampton, NY 11968', '525 W 24th St, Suite 3, New York, NY 10011', '305 Constitution Dr, Menlo Park, CA 94025',
  '100 Crandon Blvd, Key Biscayne, FL 33149', 'Calle Ocho, Miami, FL', 'The Textile Building, New York, NY', 'Hotel Chelsea, New York, NY',
  '12 Dune Rd, Southampton, NY 11968-1234', '345 Gates Ave, Brooklyn, NY', '12 Pin Oak Ln, East Hampton, NY', '1 Ocean Gate Dr, Montauk, NY 11954',
  'Golden Gate Club, San Francisco, CA', 'Main entrance, Seaside Club', 'Side door', 'Gate 5, Javits Center',
  // Third review (2026-12-07): look-alikes of the wider code rules, and
  // Queens hyphen addresses and a pier number that are not phones.
  'Block 12, Lot 5', 'PO Box 12', 'Exit 70, Route 27', '12 Westgate Rd', '1 Lock St', 'Entrance 12th St',
  'Terrace on the Park, 52-11 111th St, Flushing, NY 11368', '135-20 39th Ave, Flushing, NY 11354',
  'Crowne Plaza JFK, 138-10 135th Ave, Jamaica, NY 11436', 'Pier 94 711 12th Ave, New York, NY 10019', '']) {
  assert.equal(placeHasAccessDetails(ok), false, ok);
  assert.equal(bannerPlace(ORDER_N, ok), ok, ok);
}
for (const bad of [NOTES_ADDR, CODE_VENUE, 'Side door, call on arrival', 'Back entrance, text Jo', 'Lobby, pin 2231',
  'Buzz unit 4', 'Lockbox by the garage', 'Ring 9175550142', 'Front desk 917 555 0142', 'Front desk (631) 555-0199',
  'ask for sam@example.invalid', 'Phone ahead', 'Cell 6315550199', 'Passcode 7781 at the gate',
  KEYPAD_NOTES, 'combo 4417', '#4417', 'alarm 4417', 'side door 4417', 'gate is 4417', 'Gate: 4417', 'Entry #22', 'door-8812',
  'Access 551 by the pool', 'Combination 1234 on the box', '12 Dune Rd, NY 11968, 631 555 0144',
  // Third review (2026-12-07): glued and compound code words, '(' and '='
  // before the code, lock and lock box, spaced or dashed codes, slashes.
  'keypad4417', 'code4417', 'gate4417', 'PIN4417', 'Lockbox4417', 'gatecode 4417', 'gatecode4417', 'keycode 4417',
  'doorcode 4417', 'Callbox 4417', 'Gate (4417)', 'Gate=4417', 'lock 4417', 'lock box 4417', 'Gatecode: 4417',
  'gate code4417', 'lock 4-4-1-7', 'key 4 4 1 7', 'gate: #4417', '631/555/0144']) {
  assert.equal(placeHasAccessDetails(bad), true, bad);
  assert.equal(bannerPlace(ORDER_N2, bad), 'the venue', bad);
}
pass('bannerPlace: a place with a gate code, a call or text word, an email or a phone-length number prints as the clean venue or "the venue"; street addresses still print');

// Second review (2026-12-07): the keypad notes print as the clean venue;
// the stale location with no access word never prints (planPlace).
{
  assert.ok(departureAlertTexts(PLAN_N3, ORDER_N3, { ...baseCtx, stage: 'leave_now' }).body.includes('at Seaside Club, Southampton, NY.'));
  for (const order of [ORDER, NO_BEFORE]) {
    for (const stage of ['heads_up', 'leave_now', 'missed']) {
      const t = departureAlertTexts(STALE_PLAN2, order, { ...baseCtx, stage });
      assert.ok(!/tennis|Cabana/.test(t.title + ' ' + t.body), t.body);
    }
    const nb = dayBeforeLines('ny', [order], new Map([[order.id, STALE_PLAN2]]), [], [], [], { day: '2026-09-12' });
    assert.ok(!/tennis|Cabana/.test(nb.manageBody + ' ' + nb.teamBody), nb.manageBody);
  }
}
pass('a stale location with no access word never prints, and notes with only a keypad code print as the clean venue');

// The owner's Time change? banner quotes the email line only when it
// carries no access details (second review, 2026-12-07).
{
  const tc = (evidence) => proposalTexts('time_change', ORDER, { day: '2026-09-12', label: '1:30 PM', onFileText: '2:00 PM', onFileSource: 'you, in the app', evidence, where: 'body' }).body;
  assert.ok(tc('Coconut delivery at 1:30 PM').includes('(email: "Coconut delivery at 1:30 PM")'), tc('Coconut delivery at 1:30 PM'));
  for (const bad of ['Vendors arrive 1:30 PM, service gate code 4417', 'Vendors arrive 1:30 PM; 4417 pin', 'Arrive 1:30, call me at [phone]', 'Deliver 1:30 PM, side door 4417', 'Load in 1:30 PM, keypad 8812']) {
    const body = tc(bad);
    assert.ok(body.startsWith('A coordinator email says arrive 1:30 PM. On file:'), body);
    assert.ok(!/4417|8812|keypad|gate|call me/.test(body), body);
  }
}
pass('Time change? quotes the email line only when it has no gate code, call line, keypad or door number');

// The one name a push may carry: the contact's first word, behind the
// phone's confirmed same-day gate (A2). The hostile order passes the gate.
const lateBody = (order) => departureAlertTexts(PLAN, order, { ...baseCtx, stage: 'running_late' }).body;
assert.equal(confirmedContactFirstName(ORDER), 'Maria');
assert.ok(lateBody(ORDER).endsWith('. Call Maria from HC Field.'), lateBody(ORDER));
assert.ok(lateBody({ ...ORDER, delivery_request: { ...REQUEST, status: 'requested' } }).endsWith('. Call the venue from HC Field.'));
assert.ok(lateBody({ ...ORDER, delivery_request: { ...REQUEST, date: '2026-09-13' } }).endsWith('. Call the venue from HC Field.'));
assert.ok(lateBody({ ...ORDER, delivery_request: { ...REQUEST, contact_name: PHONE + ' Maria' } }).endsWith('. Call the venue from HC Field.'));
pass('running late names only the first word of a confirmed same-day contact, never a number or a surname');

// The day-before crew line (A4): 'Ask for' the first name and a pointer to
// the notes, behind the same gate; the notes' text never appears. The
// pointer also waits for the CREW_NOTES_POINTER switch (notesPointer), and
// blank notes never point (review nit, 2026-12-07).
const teamLine = (order, notesPointer = true) => dayBeforeLines('ny', [order], new Map([[order.id, PLAN]]), [], [], [], { day: '2026-09-12', notesPointer }).teamBody;
assert.ok(teamLine(ORDER).endsWith(' · Ask for Maria · Drop-off notes in the app'), teamLine(ORDER));
assert.ok(teamLine(ORDER, false).endsWith(' · Ask for Maria'), teamLine(ORDER, false));
for (const blank of ['', '   ', null, 42]) {
  assert.ok(teamLine({ ...ORDER, delivery_request: { ...REQUEST, dropoff_notes: blank } }).endsWith(' · Ask for Maria'), String(blank));
}
assert.ok(!/Ask for|Drop-off notes/.test(teamLine({ ...ORDER, delivery_request: { ...REQUEST, status: 'requested' } })));
assert.ok(!/Ask for|Drop-off notes/.test(teamLine({ ...ORDER, delivery_request: { ...REQUEST, date: '2026-09-13' } })));
pass('day-before crew line names only the first word of a confirmed same-day contact and points to non-blank notes, only with the switch on, without their text');

// ── 3. the automatic Telegram texts, through the real crons ──────────
// The 8am digest, the debrief prompt and the shift summary print
// orders.venue. Fed the hostile order (venue = the 038 mirror of the
// on-site location), each prints the venue it replaced, or no place.
const SB = 'https://example.invalid';
const ENV = { SUPABASE_URL: SB, SUPABASE_SERVICE_KEY: 'not-a-real-key', TG_BOT_TOKEN: 'x', ALLOWED_CHAT_IDS: '111' };
const SHIFT_ROW = {
  id: 'sh-1', worker_name: 'Jayden Martin', worker_email: 'jayden@example.test', market: 'ny',
  clock_in_at: '2026-09-12T12:00:00Z', clock_out_at: '2026-09-12T20:00:00Z', summary_sent_at: null,
};
const reply = (body) => ({
  ok: true, status: 200, headers: new Headers(),
  async json() { return body; }, async text() { return JSON.stringify(body); },
});
async function cronTelegram(cron, order) {
  const sent = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (urlValue, options = {}) => {
    const url = String(urlValue);
    const method = String(options.method || 'GET').toUpperCase();
    if (url.includes('api.telegram.org')) { sent.push(JSON.parse(options.body).text); return reply({ ok: true }); }
    if (!url.startsWith(SB + '/rest/v1/')) return reply({});
    const path = url.slice((SB + '/rest/v1/').length);
    // The digest, the debrief and the two shift summary order reads.
    if (method === 'GET' && (path.startsWith('orders?select=client_name,event_start_at,coconuts_qty,market,delivery_at_utc,venue,delivery_notes,delivery_request&')
      || path.startsWith('orders?select=id,client_name,venue,coconuts_qty,delivery_at_utc,delivery_request&')
      || path.startsWith('orders?select=client_name,venue,coconuts_qty,stage,market,total_cents,delivery_request&')
      || path.startsWith('orders?select=client_name,venue,coconuts_qty,stage,market,delivery_request&'))) return reply([order]);
    // The shift summary: one finished shift, its worker, and the claim.
    if (method === 'GET' && path.startsWith('shifts?select=*') && path.includes('summary_sent_at=is.null')) return reply([SHIFT_ROW]);
    if (method === 'GET' && path.startsWith('field_workers?select=email,name,hourly_rate_cents')) {
      return reply([{ email: SHIFT_ROW.worker_email, name: SHIFT_ROW.worker_name, hourly_rate_cents: 2137 }]);
    }
    if (method === 'PATCH' && path.startsWith('shifts?id=eq.' + SHIFT_ROW.id)) return reply([SHIFT_ROW]);
    return reply([]);
  };
  const waits = [];
  try {
    await worker.scheduled({ cron }, ENV, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
  } finally { globalThis.fetch = originalFetch; }
  return sent;
}
const TG_ORDER = { ...ORDER, delivery_at_utc: '2026-09-12T16:00:00+00:00' };
const TG_NO_BEFORE = { ...TG_ORDER, delivery_request: { ...REQUEST, venue_before: null } };
const tgChecks = [
  // The digest separates with a long dash, written here as \u2014.
  ['0 12 * * *', '🥥 *Daily Game Plan*', '  • Dana Ruiz \u2014 60 @ Seaside Club, Southampton, NY', '  • Dana Ruiz \u2014 60\n'],
  ['0 * * * *', '📝 *Post-event debrief*', '📍 Seaside Club, Southampton, NY', null],
  ['*/5 * * * *', 'Shift summary - Jayden Martin', '· Dana Ruiz @ Seaside Club, Southampton, NY - ', '· Dana Ruiz - '],
];
for (const [cron, head, withBefore, withoutBefore] of tgChecks) {
  for (const [order, expected] of [[TG_ORDER, withBefore], [TG_NO_BEFORE, withoutBefore]]) {
    const ours = (await cronTelegram(cron, order)).filter((t) => t.startsWith(head));
    assert.ok(ours.length >= 1, `${cron}: the ${head} text was sent`);
    for (const text of ours) {
      assertClean(cron, text, true);
      if (expected) assert.ok(text.includes(expected), `${cron}: expected ${JSON.stringify(expected)} in ${text}`);
      if (!expected) assert.ok(!text.includes('📍'), `${cron}: no place line without the venue before: ${text}`);
    }
  }
}
pass('Telegram: the 8am digest, the debrief prompt and the shift summary print the venue before the mirror (or no place), never the on-site location');

// Access details in the venue or the notes (review fix, 2026-12-07): the
// digest's notes fallback and every venue place print nothing then; a
// clean venue still prints.
{
  const TG_N = { ...TG_ORDER, venue: 'Seaside Club, Southampton, NY', delivery_notes: NOTES_ADDR, delivery_request: null };
  const TG_N_NOTES_ONLY = { ...TG_N, venue: '' };
  const TG_N_CODE_VENUE = { ...TG_N, venue: CODE_VENUE };
  for (const [cron, head, withBefore, withoutBefore] of tgChecks) {
    for (const [order, expected] of [[TG_N, withBefore], [TG_N_NOTES_ONLY, withoutBefore], [TG_N_CODE_VENUE, withoutBefore]]) {
      const ours = (await cronTelegram(cron, order)).filter((t) => t.startsWith(head));
      assert.ok(ours.length >= 1, `${cron}: the ${head} text was sent`);
      for (const text of ours) {
        assertClean(cron + ' notes', text, true);
        assert.ok(!/Pool house|Dune/.test(text), `${cron}: a place with access details printed: ${text}`);
        if (expected) assert.ok(text.includes(expected), `${cron}: expected ${JSON.stringify(expected)} in ${text}`);
        if (!expected) assert.ok(!text.includes('📍'), `${cron}: no place line: ${text}`);
      }
    }
  }
}
pass('Telegram: a venue or delivery notes carrying a gate code, a call word or a phone never print in the digest, the debrief or the shift summary');

// Fourth review (2026-12-07). The filter folds look-alike characters
// first (fullwidth digits, every dash form), and a number of three or
// more digits prints only in an address position (an allow list),
// because every round of word rules missed a new phrasing.
{
  const EN = '–', HY = '‐', NB = '‑', EM = '—', MINUS = '−';
  const FW = (s) => s.replace(/\d/g, (d) => String.fromCharCode(0xFF10 + Number(d)));
  const hidden = [
    `12 Dune Rd, Southampton, NY, front desk 631${EN}555${EN}0144`, `Seaside Club, front desk 631${HY}555${HY}0144`,
    `Front desk 631${NB}555${NB}0144`, `Jen (631) 555${EM}0144`, `631${MINUS}555${MINUS}0144`, 'Front desk ' + FW('6315550144'),
    'Gate ' + FW('4417'), 'Gate number is 4417', 'Gate # is 4417', 'Gate is: 4417', 'Side gate, 4417', 'Gate.4417', "The gate's 4417",
    'Gate/4417', 'Gate num 4417', 'Keybox 4417 by the door', 'Key box 4417', 'Key safe 4417', 'Key box by the side door',
    'Enter 4417 at the gate', 'Dial 4417 at the gate', '4417# at the gate', 'pwd: 4417',
    '12 Dune Rd, Southampton, NY 11968, gate “4417”', 'gate "4417"', `gate ${EN} 4417`, 'gate: *4417', 'garage 4417',
    'front desk ext. 4417', 'Gate [4417]', 'gate pw 4417', 'gate pass 4417', 'Gate key pad 4417', 'gate opens with 4417',
    'use 4417 at the gate', 'Enter 4 4 1 7 at the gate', 'Enter 4-4-1-7 at the gate', '+1 (631) 555-0144', '631 5550144',
    '12 Dune Rd, gate number is 4417, Southampton, NY 11968',
    // A two-digit code after an access word (the 3+ digit allow list
    // alone would print these).
    'Side door, lock 82', 'Pin 47 at the side gate',
    // Fifth review (2026-12-07): a code mid-sentence before a street word
    // is not a street number (sentence words between, or an entry verb
    // right before it).
    'Gate opens with 4417 then drive up to the main house', 'Punch in 4417 on your way in', 'Enter 4417 and drive through',
    'Front gate: punch 4417 and drive in', 'Use 4417 for the side path', 'Loading dock entrance on the west side, punch 4417 then walk to the back',
    'Shelter Island, NY 11965, enter 4417 at the Shore Rd gate', 'Pridwin Hotel, enter 4417 at the Shore Rd gate', 'Punch 4417 at the Dune Rd gate',
    'Enter 4417 at the Ocean Ave entrance', 'Use 4417 on the Main St side', 'Ring 4417 then Dune Rd', 'Enter 4417 and place the boxes by the pool',
    'Punch 4417 and drive around back', 'Gate 1 opens with 4417 then drive up', 'Ruiz estate, gate opens with 4417 then drive up',
    'Punch 4417 drive up path', 'Dial 4417 Main St entrance', 'Route 27 4417', 'Lot 4417 Route 27', 'Gate opens with 4417 Route 27 side',
    // Safe direction, on purpose: a room or booth number, a date and a
    // venue whose name ends in a 3+ digit number print as the fallback.
    'Room 1203', 'Javits Center, Booth 1203', 'Delivery 12/07/2026', 'Tribeca 360',
    // So do a ZIP after a town with no state, and a '#' suite of 3+ digits
    // (a code typed the same way could not be told apart).
    '12 Dune Rd, Southampton 11968', '200 Park Ave #1700, New York, NY 10166',
  ];
  for (const bad of hidden) {
    assert.equal(placeHasAccessDetails(bad), true, bad);
    assert.equal(bannerPlace(ORDER_N2, bad), 'the venue', bad);
  }
  // Real venues and street addresses still print word for word.
  const clean = [
    "Gurney's Montauk Resort, 290 Old Montauk Hwy, Montauk, NY 11954", 'The Surf Lodge, 183 Edgemere St, Montauk, NY 11954',
    'Nikki Beach Miami, 1 Ocean Dr, Miami Beach, FL 33139', 'Venetian Expo, 201 Sands Ave, Las Vegas, NV 89169',
    'Studio 525, 525 W 24th St, New York, NY 10011', 'Pier 59 Studios, Chelsea Piers, New York, NY 10011',
    'Gate House, 12 Main St, Sag Harbor, NY', 'Shelter Island Ferry, North Haven', '35-20 147 St, Flushing, NY 11354',
    '52-11 111th St, Corona, NY 11368', 'The 1896, 592 Johnson Ave, Brooklyn, NY 11237', 'Javits Center, 429 11th Ave, New York, NY 10001',
    'Phoenix Convention Center, 100 N 3rd St, Phoenix, AZ 85004',
    'Wynn Las Vegas, 3131 Las Vegas Blvd S, Las Vegas, NV 89109', 'Caesars Palace 3570 S Las Vegas Blvd, Las Vegas, NV 89109',
    '1 Hotel South Beach, 2341 Collins Ave, Miami Beach, FL 33139', 'Montauk Yacht Club, 32 Star Island Rd, Montauk, NY 11954',
    'East Hampton Airport, 200 Daniels Hole Rd, Wainscott, NY 11975', 'Southampton Inn, 91 Hill St, Southampton, NY 11968',
    'Route 114, Sag Harbor, NY', 'Exit 70 off I-495, Manorville, NY', 'NY-27, Water Mill, NY', '123 Main St, Colonia, NJ 07067',
    '1585 Broadway, New York, NY 10036', '330 Bowery, New York, NY 10012', 'Brooklyn Navy Yard, Building 92, 63 Flushing Ave, Brooklyn, NY 11205',
    'Industry City, 220 36th St, Brooklyn, NY 11232', 'Terminal 5, 610 W 56th St, New York, NY 10019', 'Unit 1203, 100 Collins Ave, Miami Beach, FL 33139',
    '525 W 24th St, Suite 300, New York, NY 10011', 'Seaside Club, 12 Dune Rd, Southampton, NY 11968-1234',
    '230 Fifth Rooftop, 1150 Broadway, New York, NY 10001', 'Hall 3, Javits Center', 'Pier 94, 711 12th Ave, New York, NY 10019',
    'PO Box 675, Sag Harbor, NY 11963', 'P.O. Box 1203, Southampton, NY 11969', 'Catch 22, Miami', 'Nobu 57, New York, NY',
    'Arrive 1:30, Seaside Club', 'Fontainebleau, 4441 Collins Ave, Miami Beach, FL 33140',
    'Resorts World, 3000 S Las Vegas Blvd, Las Vegas, NV 89109', 'The Pridwin, 81 Shore Rd, Shelter Island, NY 11964',
    // Fifth review (2026-12-07): a house number on a numbered route, and a
    // ZIP after a lower-case, dotted or spelled-out state.
    'Flowerfield, 199 Route 25A, St. James, NY, 11780', '2950 Route 112, Medford, NY 11763', '100 Route 17, Paramus, NJ 07652',
    '1550 US-9, Old Bridge, NJ', '300 NJ-17, Paramus, NJ 07652', '1980 Hwy 27, Southampton', '37645 Route 25, Peconic, NY',
    '12 dune rd, southampton, ny 11968', '12 Dune Rd, Southampton, New York 11968', '1901 Convention Center Dr, Miami Beach, Florida 33139',
    '3131 Las Vegas Blvd S, Las Vegas, Nevada 89109', '12 Dune Rd, Southampton, N.Y. 11968', '12 Dune Rd, Southampton, Ny 11968',
    '230 5th Ave, New York 10001', '350 Park Ave, New York, NY 10022', '1270 Avenue of the Americas, New York, NY 10020',
    'The Plaza, 768 5th Ave, New York, NY 10019', 'Cipriani 42nd Street, 110 E 42nd St, New York, NY 10017',
    'Spring Studios, 50 Varick St, New York, NY 10013', 'Brooklyn Expo Center, 72 Noble St, Brooklyn, NY 11222',
    'The Lighthouse at Chelsea Piers, Pier 61, New York, NY 10011', 'Hudson Yards, 20 Hudson Yards, Floor 5, New York, NY 10001',
  ];
  for (const ok of clean) {
    assert.equal(placeHasAccessDetails(ok), false, ok);
    assert.equal(bannerPlace(ORDER_N, ok), ok, ok);
  }
  // The window filter folds too, and allows up to 12 digits of clocks.
  assert.equal(bannerWindow('2 PM, Front desk ' + FW('6315550144')), WINDOW_IN_APP);
  assert.equal(bannerWindow(`2 PM, front desk 631${EN}555${EN}0144`), WINDOW_IN_APP);
  assert.equal(bannerWindow(`2${EN}4 PM`), '2-4 PM');
  assert.equal(bannerWindow('Setup at 4:00pm. Event from 6:00pm to 10:00pm'), 'Setup at 4:00pm. Event from 6:00pm to 10:00pm');
  assert.equal(bannerWindow('Arrive 10:30 AM, event 11:30 AM to 2:30 PM'), 'Arrive 10:30 AM, event 11:30 AM to 2:30 PM');
  assert.equal(bannerWindow('Noon, gate number is 4417'), WINDOW_IN_APP);
  // The 12-digit cap is a backstop: 12 digits of clocks print, 13 or more hide.
  assert.equal(bannerWindow('Setup 10:30, event 11:30 to 12:30'), 'Setup 10:30, event 11:30 to 12:30');
  assert.equal(bannerWindow('Setup 10:30, event 11:30 to 12:30, done 1:30'), WINDOW_IN_APP);
  // A fullwidth digit is a digit for the lock-screen tag as well.
  assert.equal(cardJobTag({ client_name: 'Jo ' + FW('6315550144'), venue: 'Seaside Club' }, null), 'Jo / Seaside');
}
pass('fourth review: look-alike dashes and digits are folded, every number of 3+ digits outside an address position hides, 40 real venues and addresses still print');

// The lock-screen tag skips street-type words, compass letters and 'The'.
assert.equal(cardJobTag({ client_name: 'Jo Doe', venue: '52-11 111th St, Corona, NY 11368' }, null), 'Doe / Corona');
assert.equal(cardJobTag({ client_name: 'Jo Doe', venue: 'The Surf Lodge' }, null), 'Doe / Surf');
assert.equal(cardJobTag({ client_name: 'Jo Doe', venue: '12 Dune Rd, Southampton, NY' }, null), 'Doe / Dune');
assert.equal(cardJobTag({ client_name: 'Jo Doe', venue: '610 W 56th St' }, null), 'Doe');
pass('the card tag skips street words, compass letters and "The" (no more "Doe / St")');

// A phone, code or email typed into the CUSTOMER name (fourth review,
// pre-existing): titles take the last safe word; whole-name prints fall
// back to it.
{
  const PHONE_NAME = 'Dana Ruiz 631-555-0144';
  const named = { ...ORDER_N, client_name: PHONE_NAME };
  assert.equal(bannerName('Dana Ruiz'), 'Dana Ruiz');
  // Fifth review (2026-12-07): every safe word is kept, in order; only a
  // word with a digit, '@' or '$', or an access word (cell, phone), drops.
  assert.equal(bannerName(PHONE_NAME), 'Dana Ruiz');
  assert.equal(bannerName('ACME Events LLC dana@example.invalid'), 'ACME Events LLC');
  assert.equal(bannerName('Smith Wedding 2026'), 'Smith Wedding');
  assert.equal(bannerName('Maria Lopez (cell 631-555-0144)'), 'Maria Lopez');
  assert.equal(bannerName('Priya & Theo Wedding 2027'), 'Priya & Theo Wedding');
  assert.equal(bannerName('Google NYC 2026 Holiday Party'), 'Google NYC Holiday Party');
  assert.equal(bannerName('Jo Doe x4417 ext 22'), 'Jo Doe');
  assert.equal(bannerName('Dana Ruiz &'), 'Dana Ruiz &');
  assert.equal(bannerName('Dana & 6315550144'), 'Dana');
  assert.equal(bannerName('1-800-Flowers'), 'Unnamed');
  // A glued access word is dropped like any other ('gatecode'); two safe
  // words that read as one together ('Key Box') fall back to the surname;
  // an access word is never the surname (fifth review follow-up).
  assert.equal(bannerName('Dana Ruiz gatecode 4417'), 'Dana Ruiz');
  assert.equal(bannerName('Dana Key Box Ruiz 4417'), 'Ruiz');
  assert.equal(bannerName('gatecode 4417'), 'Unnamed');
  assert.equal(bannerName('Callbox 4417'), 'Unnamed');
  assert.equal(bannerName('  '), '');
  assert.equal(bannerName(null), '');
  const texts = [];
  for (const stage of ['heads_up', 'leave_now', 'missed']) texts.push(departureAlertTexts(PLAN_N, named, { ...baseCtx, stage }));
  texts.push(departureAlertTexts({ ...PLAN_N, state: 'no_time', window_text: '' }, named, { ...baseCtx, stage: 'cannot_plan' }));
  texts.push(deliveryConfirmationMessage(named));
  texts.push(dayBeforeLines('ny', [named], new Map([[named.id, PLAN_N]]), [], [], [], { day: '2026-09-12' }));
  texts.push(proposalTexts('still_waiting', named, { day: '2026-09-12', hoursLeft: 3 }));
  const all = JSON.stringify(texts);
  assert.ok(!/631|555|0144/.test(all), all);
  assert.ok(all.includes('Ruiz'), all);
  assert.equal(deliveryConfirmationMessage(named).body.split(' · ')[0], 'Dana Ruiz');
  for (const [cron, head] of tgChecks) {
    const ours = (await cronTelegram(cron, { ...TG_ORDER, client_name: PHONE_NAME })).filter((t) => t.startsWith(head));
    assert.ok(ours.length >= 1, `${cron}: the ${head} text was sent`);
    for (const text of ours) {
      assert.ok(!/631|555-0144/.test(text), `${cron}: a phone in the customer name printed: ${text}`);
      assert.ok(text.includes('Ruiz'), text);
    }
  }
}
pass('a phone or email typed into the customer name never prints: titles, the confirmation, the day-before lines and the three Telegram texts show the surname');

// Sixth review (2026-12-07): more code shapes hide (entry phrasings, a
// code before a street word that is also a verb, split pairs, digit by
// digit windows, label words as a contact name), and names and places
// hidden by mistake print again.
{
  for (const bad of [
    'Punch in 4417 drive up to the house', 'Gate opens with 4417 drive up to the barn', 'Key in 4417 drive to the back',
    'Type in 4417 walk around to the pool', 'Hit 4417 drive in', 'Punch in 4417 Dune Rd gate',
    'Side gate opens w/ 4417 walk to the pool', 'Opens with 4417 way in back', 'Enter - 4417 Dune Rd', 'Enter...4417 Dune Rd',
    'Enter 44 17 at the side gate', 'Enter 4 4 17 at the gate', 'Enter 44 1 7 at the gate', 'Seaside Club, enter 44 17 at the gate',
    'Enter 44 17 at the side gate, 12 Dune Rd, Southampton, NY 11968', 'Gate opens with 4417 drive up to the barn, 12 Dune Rd, Southampton, NY 11968',
    // The new entry verbs and 'w/' before a real street name.
    'Push 4417 Ocean Ave side', 'Hit 4417 Dune Rd', 'Gate opens with 4417 Dune Rd side', 'Tap 4417 Main St', 'Use: 4417 Shore Rd entrance',
    'Side gate opens w/ 4417 Dune Rd', 'Opens w/ 4417 Main St',
    // A code that starts a comma part, then a sentence, a verb-like street
    // word or a spot word (no entry verb before it), found by the planted
    // bug run: these printed before the part rule was tightened.
    'Seaside Club, 4417 drive up to the barn', 'Seaside Club, 4417 walk around to the pool', '4417 drive up to the house',
    'Pool house, 4417 way in back', 'Seaside Club, 4417 then the side street', 'Seaside Club, 4417 to the side road',
    'Seaside Club, 4417 at the gate', 'Seaside Club, 4417 back gate', '4417 side door', 'Seaside Club, 4417 main gate', 'Seaside Club, 4417 drive',
    // Three digits split up.
    'Enter 41 7 at the gate', 'Seaside Club, 4 41 at the gate',
  ]) assert.equal(placeHasAccessDetails(bad), true, bad);
  for (const ok of [
    'T-Mobile Arena, 3780 S Las Vegas Blvd, Las Vegas, NV 89158', '209 Court St, Brooklyn, NY 11201', '1 Plaza Rd, Greenvale, NY 11548',
    '1221 Avenue of the Americas, New York, NY 10020', '12 Ocean Dr, Montauk, NY 11954', '10 Walk Hill St, Boston, MA 02126',
    'Pier 94, 711 12th Ave, New York, NY 10019', 'Block 12, Lot 5', 'Route 27, 2468 Montauk Hwy, Bridgehampton, NY 11932',
    '16 Court St, Brooklyn, NY 11241', '3 Court Square, Long Island City, NY 11101', '12 Lane Ave, Southampton, NY 11968',
    '5 Circle Dr, Montauk, NY 11954', '200 Via Mizner, Boca Raton, FL 33432', '3 Up Island Rd, Amagansett, NY 11930',
    '45 Old Town Rd, Southampton, NY 11968', '6 Key West Ln, East Hampton, NY 11937', 'One Tap Room, 12 Main St, Sag Harbor, NY 11963',
  ]) assert.equal(placeHasAccessDetails(ok), false, ok);
  for (const bad of ['Noon, enter 4-4-1-7', 'Noon, 4/4/1/7', 'Noon, enter 4 4 1 7', '2-4, enter 21 12', 'Noon, use the gatecode', 'Noon, callbox at the side']) assert.equal(bannerWindow(bad), WINDOW_IN_APP, bad);
  for (const ok of ['Dec 12 2pm', 'Dec 12 2 pm', 'Dec 12 2:30 PM', '2-4 PM', '3:30/4', 'between 1 and 3', 'Setup 10:30 AM, event 12 to 4 PM', 'Arrive 1:30, setup by 2']) assert.equal(bannerWindow(ok), ok, ok);
  for (const label of ['Mob 631 555 0199', 'Ph Maria', 'Ext 4417', 'Gatecode Maria', 'Dial 4417', 'Wifi Guest']) {
    assert.equal(confirmedContactFirstName({ ...ORDER, delivery_request: { ...REQUEST, contact_name: label } }), '', label);
  }
  assert.equal(cardJobTag({ client_name: 'Jo Doe', venue: 'T-Mobile Arena, 3780 S Las Vegas Blvd, Las Vegas, NV 89158' }, null), 'Doe / T-Mobile');
  assert.equal(cardJobTag({ client_name: 'Jo Doe', venue: '1221 Avenue of the Americas, New York, NY 10020' }, null), 'Doe / Americas');
  assert.equal(bannerName('7-Eleven'), '7-Eleven');
  assert.equal(bannerName('Dana Ruiz 44 17'), 'Dana Ruiz');
  const missed = departureAlertTexts({ ...PLAN_N, arrive_at: '2026-09-12T19:30:00Z', alt_arrive_at: '2026-09-12T17:00:00Z' }, { ...ORDER_N, client_name: '7-Eleven' }, { ...baseCtx, stage: 'missed', nowMs: T('2026-09-12T19:50:00Z') });
  assert.ok(missed.title.endsWith('7-Eleven') || missed.title.includes('7-Eleven'), missed.title);
  assert.ok(missed.body.includes('needed at 2:00 PM'), missed.body);
}
pass('sixth review: entry phrasings, split pairs and digit-by-digit codes hide; T-Mobile Arena, Court St, Avenue of the Americas and 7-Eleven print; label words are never a contact name; ARRIVAL MISSED says the alarm time');
// Seventh review (2026-12-07): 'the NNNN' only as a whole part, a spot
// word before a verb-like street word, entry verbs in capitals or glued,
// comma and dot separated digits, more phone labels as a contact name;
// clean addresses with long street names, 'of', a curly apostrophe or
// '&' print again; a day of the month before a time range prints.
{
  for (const bad of [
    'The 4417 at the side door, 12 Dune Rd, Southampton, NY 11968', 'Seaside Club, the 4417 at the gate', 'The 4417 opens the gate',
    'Seaside Club, the 4417 is for the side door',
    'Seaside Club, 4417 back way in', '4417 side drive up to the house', 'Seaside Club, 4417 side path to the pool',
    'Pool house, 4417 rear walk to the pool', 'Seaside Club, 4417 back drive up to the barn', 'Gate opens, 4417 back way', 'Seaside Club, 4417 front path',
    'Seaside Club, 4417 back way in, Southampton, NY 11968', '4417 back way in, 12 Dune Rd, Southampton, NY 11968',
    'Seaside Club, PUNCH IN 44170 AT THE GATE, Southampton, NY 11968', 'KEY IN 44170 AT THE GATE', 'TAP IN 44170', 'TYPE IN 44170', 'DIAL IN 44170',
    'Seaside Club, enter *4417 Dune Rd gate, Southampton, NY 11968', 'Enter=4417 Dune Rd', 'Press *4417 Ocean Ave', 'Tap-in 4417 Dune Rd',
    'Punch-in 4417 Main St', 'key-in 4417 Main St', 'Enter > 4417 Dune Rd', 'Enter ~4417 Dune Rd',
    'Side gate 4, 4, 1, 7, 12 Dune Rd, Southampton, NY 11968', 'Pin 4,4,1,7', 'Side door 4,4,1,7', 'Gate 4. 4. 1. 7', 'Seaside Club, 4, 4, 1, 7',
    'Seaside Club, 44, 17 at the gate', 'Seaside Club, 4. 4. 1. 7', 'Seaside Club, 4 . 4 . 1 . 7',
  ]) assert.equal(placeHasAccessDetails(bad), true, bad);
  const clean = [
    '400 Head of Pond Rd, Water Mill, NY 11976', '135 Two Holes of Water Rd, East Hampton, NY 11937', '215 Head of the Harbor Rd, St James, NY 11780',
    '100 Captain\u2019s Neck Ln, Southampton, NY 11968', "100 Captain's Neck Ln, Southampton, NY 11968",
    '620 Loft & Garden, 626 5th Ave, New York, NY 10111', '230 Fifth Rooftop Bar & Lounge, 1150 Broadway, New York, NY 10001',
    'Rutgers Newark, 1000 Martin Luther King Jr Blvd, Newark, NJ 07102', 'The 1896, 592 Johnson Ave, Brooklyn, NY 11237',
    '12 Back Bay Rd, Southampton, NY 11968', '20 Front St, Brooklyn, NY 11201', '1 Gate House Rd, Montauk, NY 11954',
  ];
  for (const ok of clean) {
    assert.equal(placeHasAccessDetails(ok), false, ok);
    assert.equal(bannerPlace({}, ok), ok, ok);
  }
  // The real banners: a 'the NNNN' code in the delivery notes never prints;
  // a long street name prints in full.
  const theCode = 'The 4417 at the side door, 12 Dune Rd, Southampton, NY 11968';
  for (const stage of ['leave_now', 'missed']) {
    const t = departureAlertTexts({ ...PLAN_N, dest_address: theCode }, { ...ORDER_N, venue: '', delivery_notes: theCode }, { ...baseCtx, stage });
    assert.ok(!t.body.includes('4417'), t.body);
  }
  const head = '400 Head of Pond Rd, Water Mill, NY 11976';
  const shown = departureAlertTexts({ ...PLAN_N, dest_source: 'invoice', dest_address: head }, { ...ORDER_N, venue: head, delivery_notes: '' }, { ...baseCtx, stage: 'leave_now' });
  assert.ok(shown.body.includes('at ' + head + '.'), shown.body);
  for (const bad of ['Noon, 4, 4, 1, 7', 'Noon, 4,4,1,7', '2 PM, 21,12', 'Noon. 4. 4. 1. 7', 'Sat 21 12', '21, 12', 'Gate 21 12']) assert.equal(bannerWindow(bad), WINDOW_IN_APP, bad);
  for (const ok of ['Dec 12 2-4pm', 'Sat 12/12 2-4pm', 'Dec 12 2 - 4 pm', 'Dec 12 10-11:30am', 'Thu Dec 10 3-5pm', 'Jan 9 12-2pm',
    'Sun 12/13 1-3 PM', 'Dec 12 9 to 11 am', '12/7 9-11am', 'Dec 12 2-4 PM', 'Dec 12 2 to 4 PM', 'Jan 5 1 to 3 PM', 'Sat 12 2-4pm',
    'Fri 13 11 to 1', 'Dec 12, 2-4 PM', 'Dec 12 2pm', 'Dec 12 2:30 PM']) assert.equal(bannerWindow(ok), ok, ok);
  for (const label of ['Txt 631-555-0144', 'SMS 631-555-0144', 'WhatsApp 631-555-0144', 'WA 631-555-0144', 'Cellphone 631-555-0144',
    'Telephone 631-555-0144', 'Cel 631-555-0144', 'iPhone 631-555-0144', 'Landline 631-555-0144', 'Contact# 631-555-0144',
    'Direct 631-555-0144', 'Main 631-555-0144', 'Reach 631-555-0144', 'Hp 631-555-0144', 'Ring 631-555-0144', '#631-555-0144']) {
    assert.equal(confirmedContactFirstName({ ...ORDER, delivery_request: { ...REQUEST, contact_name: label } }), '', label);
  }
  assert.equal(confirmedContactFirstName({ ...ORDER, delivery_request: { ...REQUEST, contact_name: 'Reach Maria' } }), 'Maria');
  assert.equal(confirmedContactFirstName({ ...ORDER, delivery_request: { ...REQUEST, contact_name: 'Maria#' } }), 'Maria');
}
pass('seventh review: a "the NNNN" code, a spot word before a verb-like street word, capitals and glued entry verbs, and comma or dot split digits hide; Head of Pond Rd, a curly apostrophe, Loft & Garden and Martin Luther King Jr Blvd print; a day of the month before a time range prints; phone labels are never a contact name');

// ── 9. eighth review (2026-12-08) ────────────────────────────────────
{
  // A spot word later in a street name prints (Oheka Castle and the like);
  // right after the number, or before a sentence, it still hides.
  const clean = [
    'Oheka Castle, 135 West Gate Drive, Huntington, NY 11743', '135 W Gate Drive, Huntington, NY 11743',
    '210 Old Gate Court, Southampton, NY 11968', '150 Stone Gate Lane, East Hampton, NY 11937', '120 Harbor Side Drive, Sag Harbor, NY 11963',
    '1000 Golden Gate Way, Montauk, NY 11954', '200 Lake Front Drive, Lake Hopatcong, NJ 07849', '15 North Gate Path, Amagansett, NY 11930',
  ];
  for (const ok of clean) {
    assert.equal(placeHasAccessDetails(ok), false, ok);
    assert.equal(bannerPlace({}, ok), ok, ok);
  }
  for (const bad of [
    '4417 back way in', 'Seaside Club, 4417 side drive up to the house', '4417 north side drive up to the house', 'Seaside Club, 4417 back way',
    'Seaside Club, 4417 opens rear of Dune Rd', 'Pool house: 4417 unlocks side of Dune Rd', 'Seaside Club, 4417 opens Dune Rd gate',
    'Seaside Club, 44170 opens back of Dune Rd', 'Seaside Club, 4417 unlocks rear of the barn Rd', 'Seaside Club, 4417 left of Dune Rd',
  ]) assert.equal(placeHasAccessDetails(bad), true, bad);
  // The window: a one-digit day before a one-digit range, 'noon', 'or N',
  // clock minutes beside the next hour and a short list of hours print;
  // codes typed in pairs still hide.
  for (const ok of ['Saturday, December 5, 1-3 PM', 'Dec 5 1-3 PM', 'Dec 5, 1-3 PM', 'Sat 12/5 2-4 PM', 'Jan 9 1-3 pm', 'Dec 11, 12 noon',
    'Friday, December 11, 12 noon', 'Dec 12, 2 or 3pm', '2, 3 or 4 pm', '1:30, 2 latest', '9.30, 10.30', '7.30, 8.30pm', '12.00, 1.00 pm',
    '8.45, 9.15', '2:30, 3', '10.30, 11', 'Fri 12.12, 2-4pm']) assert.equal(bannerWindow(ok), ok, ok);
  for (const bad of ['44, 17', '12.44, 17', '10:44, 17', '4.4, 17', 'Mon 4/4 1-7', 'Dec 4 4 17-1', '21 12', '44 17', 'Sat 21 12',
    '4 4 17', '4.4.1.7', '21, 12 or 4 pm']) assert.equal(bannerWindow(bad), WINDOW_IN_APP, bad);
  // Contact labels, single letters and a doorbell are no name; joining
  // words after a lead-in word are skipped.
  for (const label of ['C: 631-555-0199', 'M 917-555-0101', 'FaceTime 631-555-0144', 'Signal 631-555-0144', 'iMessage 631-555-0144',
    'Email events@example.com', 'Work 631-555-0144', 'Home 631-555-0144', 'Alt 631-555-0144', 'Emergency 631-555-0144',
    'Primary 631-555-0144', 'Backup 631-555-0144', 'Ring the bell', 'Ring the doorbell', 'J. Smith']) {
    assert.equal(confirmedContactFirstName({ ...ORDER, delivery_request: { ...REQUEST, contact_name: label } }), '', label);
  }
  for (const [typed, first] of [['Call or text Maria', 'Maria'], ['Call/text Maria', 'Maria'], ['Reach out to Ana', 'Ana'],
    ['Text or call Jo', 'Jo'], ['Ask for Al', 'Al']]) {
    assert.equal(confirmedContactFirstName({ ...ORDER, delivery_request: { ...REQUEST, contact_name: typed } }), first, typed);
  }
}
pass('eighth review: a spot word later in a street name prints (Oheka Castle, Stone Gate Lane) while one after the number or before "of" hides; one-digit dates, noon, "or", clock minutes and short hour lists print in the window while pairs still hide; contact labels, single letters and the doorbell are no name');

// ── 10. ninth review (2026-12-09) ────────────────────────────────────
{
  // Directions verbs and who-goes words after a code are sentence words,
  // 'open' and 'unlock' before a code are entry verbs, and 'of' after a
  // position word joins nothing; real street names still print.
  for (const bad of [
    'Pool house, 4417 take side path', 'Seaside Club, 4417 go back way', 'Seaside Club, 4417 out back way',
    'Pool house, 4417 follow back lane', 'Pool house, 4417 vendors side drive', 'Pool house, 4417 try side door way',
    'Seaside Club, 4417 deliver back way', 'Seaside Club, 4417 take side path, then tent', 'Seaside Club, 4417 take path',
    'Seaside Club, 4417 go this way', 'Pool house unlock 4417 Dune Rd', 'Pool house, open 4417 Dune Rd', 'Gate opens 4417 Dune Rd',
    'Seaside Club, 4417 end of Dune Rd', 'Seaside Club, 4417 top of Dune Rd', 'Seaside Club, 4417 corner of Dune Rd',
  ]) assert.equal(placeHasAccessDetails(bad), true, bad);
  for (const ok of [
    'Oheka Castle, 135 West Gate Drive, Huntington, NY 11743', '150 Stone Gate Lane, East Hampton, NY 11937',
    '400 Head of Pond Rd, Water Mill, NY 11976', '135 Two Holes of Water Rd, East Hampton, NY 11937', 'Open Air Cafe, 12 Main St, Sag Harbor, NY 11963',
    '120 Harbor Side Drive, Sag Harbor, NY 11963', '200 Lake Front Drive, Lake Hopatcong, NJ 07849', '290 Old Montauk Hwy, Montauk, NY 11954',
  ]) {
    assert.equal(placeHasAccessDetails(ok), false, ok);
    assert.equal(bannerPlace({}, ok), ok, ok);
  }
  // A list of hours ending in am or pm prints only when every hour is 1
  // to 12.
  for (const bad of ['4, 4 or 17 pm', '1, 2 or 13 pm', '9, 9 or 24 pm', '4,4 or 17pm', '4, 4 and 17 pm', '4, 17 or 4 pm', '4, 4, 17 or 4 pm', '0, 4 or 7 pm'])
    assert.equal(bannerWindow(bad), WINDOW_IN_APP, bad);
  for (const ok of ['2, 3 or 4 pm', '10, 11 or 12 pm', '1, 2 or 3:30 pm', 'Dec 12, 2 or 3pm']) assert.equal(bannerWindow(ok), ok, ok);
  // More labels and pronouns name nobody; a name that starts with a
  // joining word names nobody (no lead-in word before it); a lead-in word
  // then joining words still names the person.
  for (const label of ['Line: 631-555-0144', 'Call me at 631-555-0144', 'Personal cell 631-555-0144', 'Extension 4417',
    'Daytime 631-555-0144', 'Evening 631-555-0144', 'Weekend 631-555-0144', 'Unit 4417', 'Apt 4', 'Suite 200', 'Owner Maria',
    'Call her at 631-555-0144', 'Text him', 'Text them', 'Call us', 'TBC', 'To be confirmed', 'In charge: Jen', 'On arrival ask for Maria',
    'Up to the bride', 'Or Cohen', 'Call or 4417', 'Text at 631', 'Reach out on 631']) {
    assert.equal(confirmedContactFirstName({ ...ORDER, delivery_request: { ...REQUEST, contact_name: label } }), '', label);
  }
  for (const [typed, first] of [['Call or text Maria', 'Maria'], ['Call/text Maria', 'Maria'], ['Reach out to Ana', 'Ana'],
    ['- Maria Lopez', 'Maria'], ['& Maria', 'Maria'], ['Maria / Jen', 'Maria'], ['Dana', 'Dana'], ['Dr. Sam Lee', 'Sam'], ['Ask for Al', 'Al']]) {
    assert.equal(confirmedContactFirstName({ ...ORDER, delivery_request: { ...REQUEST, contact_name: typed } }), first, typed);
  }
}
pass('ninth review: directions verbs and who-goes words after a code, open or unlock before one and "of" after a position word hide while real street names print; every hour in a window list is 1 to 12; more labels, pronouns and a name starting with a joining word name nobody');

// ── 11. tenth review (2026-12-09) ────────────────────────────────────
{
  // A word that names the code, right after it at the start of a part,
  // hides the place; real street names with those words still print.
  for (const bad of [
    'Back barn, 4417 pin', 'Seaside Club, 4417 key pad', 'Pool house; 4417 PIN', '12 Dune Rd, Southampton, NY 11968, 4417 access',
    'Barn, 4417 padlock', 'Side gate, 4417 pin pad', 'Pool house, 4417 smartlock', '4417 deadbolt', '4417 Key', '4417 pin',
    'Pool house, 4417 fob', 'Pool house, 4417 opener', 'Pool house, 4417 code', 'Pool house, 4417 combo', 'Barn, 4417 keys at the desk',
  ]) {
    assert.equal(placeHasAccessDetails(bad), true, bad);
    assert.equal(bannerPlace({}, bad), 'the venue', bad);
  }
  for (const ok of ['12 Pin Oak Ln, East Hampton, NY 11937', '6 Key West Ln, Montauk, NY 11954', 'Seaside Club, 4417 Dune Rd', 'Open Road Cafe, 12 Main St, Sag Harbor, NY 11963']) {
    assert.equal(placeHasAccessDetails(ok), false, ok);
    assert.equal(bannerPlace({}, ok), ok, ok);
  }
  // 'Open 24/7' prints the fallback ('24/7' reads as one 3-digit number).
  assert.equal(placeHasAccessDetails('Open 24/7'), true);
  assert.equal(bannerPlace({}, 'Open 24/7'), 'the venue');
  // The 8am digest's notes fallback: '4417 pin' never prints.
  const pinNotes = { ...TG_ORDER, venue: '', delivery_notes: '4417 pin, pool house at the back', delivery_request: null };
  const digest = (await cronTelegram('0 12 * * *', pinNotes)).filter((x) => x.startsWith('🥥 *Daily Game Plan*'));
  assert.ok(digest.length >= 1, 'the digest was sent');
  for (const text of digest) {
    assertClean('digest pin notes', text, true);
    assert.ok(!/4417|pool house/i.test(text), text);
    assert.ok(text.includes('  • Dana Ruiz \u2014 60\n'), text);
  }
  // Time-of-day and self words name nobody.
  for (const label of ['Morning: 631-555-0144, evenings Jen', 'Morning', 'Afternoon', 'Afternoons 631', 'Weeknight 631', 'Weeknights 631',
    'Evenings', 'Nights', 'Days', 'Weekends', 'Weekdays', 'Mine', 'Myself', 'Self', 'You', 'Pending', 'Same as above', 'pw 4417', 'pwd', 'Pass 4417']) {
    assert.equal(confirmedContactFirstName({ ...ORDER, delivery_request: { ...REQUEST, contact_name: label } }), '', label);
  }
  for (const [typed, first] of [['Maria', 'Maria'], ['Jen (mornings)', 'Jen'], ['Dawn', 'Dawn']]) {
    assert.equal(confirmedContactFirstName({ ...ORDER, delivery_request: { ...REQUEST, contact_name: typed } }), first, typed);
  }
}
pass('tenth review: a word naming the code (pin, key pad, access, padlock, fob) right after it hides the place everywhere, the digest included, while Pin Oak Ln and Key West Ln print; Open 24/7 prints the fallback; time-of-day and self words name nobody');

// ── 12. eleventh review (2026-12-09) ─────────────────────────────────
{
  const ZW = '\u200B', SHY = '\u00AD', WJ = '\u2060', BOM = '\uFEFF';
  // Plurals, glued code words, the keypad words, a keypad label before the
  // code, a part after the ZIP and invisible characters between digits.
  for (const bad of [
    '12 Dune Rd, Southampton, NY 11968, 4417 pinpad', '12 Dune Rd, Southampton, NY 11968, 4417 padlocks', '12 Dune Rd, Southampton, NY 11968, 4417 keyfob',
    '12 Dune Rd, Southampton, NY 11968, 4417 security', '12 Dune Rd, Southampton, NY 11968, 4417 star', '12 Dune Rd, Southampton, NY 11968, 4417 Main',
    'Pool house, 4417 pinpad', 'Pool house, 4417 fobs', 'Pool house, 4417 keycard', 'Pool house, 4417 smartlocks', 'Pool house, 4417 deadbolts',
    'Pool house, 4417 latches', 'Pool house, 4417 openers', 'Pool house, 4417 locks', 'Pool house, 4417 combolock', 'Pool house, 4417 pound',
    'Pool house, 4417 hash', 'Pool house, 4417 alarm', 'Shed, 4417 both padlocks', 'Guard booth, 4417 security',
    'Seaside Club, key pad 4417 Dune Rd', 'Pin pad 4417 Dune Rd', '4417 pinpad, pool house at the back',
    'Seaside Club, fob 4417 Dune Rd', 'Barn, padlock 4417 Main St', 'key card 4417 Dune Rd', 'Pool house, deadbolt 4417 Dune Rd', 'smart lock 4417 Dune Rd', 'Key fob 4417 Dune Rd',
    '12 Dune Rd, Southampton, NY 11968, gate 4' + ZW + '4' + ZW + '1' + ZW + '7', 'Seaside Club, 44' + ZW + '17 pin', 'Gate 44' + SHY + '17', 'Gate 4' + WJ + '417', 'Door 44' + BOM + '17',
  ]) {
    assert.equal(placeHasAccessDetails(bad), true, bad);
    assert.equal(bannerPlace({}, bad), 'the venue', bad);
  }
  // Real names with those words still print.
  for (const ok of ['12 Pin Oak Ln, East Hampton, NY 11937', '6000 Key West Ln', '100 Star Island Dr, Miami Beach, FL 33139', 'Seaside Club, 12 Key Lime Ln',
    'Key Biscayne, 100 Crandon Blvd', '40 Pinecrest Dr', '5 Access Rd', '18 Keys Ct', 'The Latch, 4 Main St', 'Key Food, 120 Main St',
    '1000 Pound Ridge Rd, Pound Ridge, NY 10576', 'Seaside Club, 120 Kings Arms Rd', 'Armory, 68 Lexington Ave',
    'Oheka Castle, 135 West Gate Drive, Huntington, NY 11743', 'Bellagio, 3600 S Las Vegas Blvd, Las Vegas, NV 89109']) {
    assert.equal(placeHasAccessDetails(ok), false, ok);
    assert.equal(bannerPlace({}, ok), ok, ok);
  }
  // The window hides a code split by invisible characters.
  assert.equal(bannerWindow('Noon, 4' + ZW + '4' + ZW + '1' + ZW + '7'), 'in HC Field');
  assert.equal(bannerWindow('2 to 4 pm'), '2 to 4 pm');
  // The 8am digest's notes fallback and the Time change? quote.
  const padNotes = { ...TG_ORDER, venue: '', delivery_notes: '4417 pinpad, pool house at the back', delivery_request: null };
  const digest = (await cronTelegram('0 12 * * *', padNotes)).filter((x) => x.startsWith('🥥 *Daily Game Plan*'));
  assert.ok(digest.length >= 1, 'the digest was sent');
  for (const text of digest) {
    assertClean('digest pinpad notes', text, true);
    assert.ok(!/4417|pool house/i.test(text), text);
  }
  const tc = (evidence) => proposalTexts('time_change', ORDER, { day: '2026-09-12', label: '1:30 PM', onFileText: '2:00 PM', onFileSource: 'you, in the app', evidence, where: 'body' }).body;
  for (const bad of ['Vendors arrive 1:30 PM, 4417 pinpad', 'Load in 1:30 PM; 4417 security', 'Arrive 1:30 PM, 4417 padlocks', 'Coconut delivery at 1:30 PM, key pad 4417',
    'Coconut delivery at 1:30 PM, 4' + ZW + '4' + ZW + '1' + ZW + '7']) {
    const body = tc(bad);
    assert.ok(body.startsWith('A coordinator email says arrive 1:30 PM. On file:'), body);
    assert.ok(!/4417|4\u200B4|pinpad|padlock|security|key pad/i.test(body), body);
  }
  assert.ok(tc('Vendors arrive 1:30 PM').includes('(email: "Vendors arrive 1:30 PM")'));
  // More labels name nobody; 'only' joins after a lead-in word.
  for (const label of ['AM: Jen 631-555-0144 / PM: Sam 917-555-0101', 'Before 5: Jen', 'After 5 Sam', 'Until 3 Jen', 'Till 3 Jen', 'Text only 631-555-0144',
    'Morn 631-555-0144', 'Nite: Sam', 'Wknd: Sam', 'VM 631-555-0144', 'Voicemail', 'Texts: Jen', 'Calls: Jen', 'Msg Jen', 'A.M. Jen', 'p.m. Sam', 'Only Jen']) {
    assert.equal(confirmedContactFirstName({ ...ORDER, delivery_request: { ...REQUEST, contact_name: label } }), '', label);
  }
  for (const [typed, first] of [['Call only Jen', 'Jen'], ['Jen only', 'Jen'], ['Eve Smith', 'Eve'], ['Pam', 'Pam'], ['Amy', 'Amy'], ['Tillie', 'Tillie'], ['Amanda', 'Amanda'], ['Callum', 'Callum']]) {
    assert.equal(confirmedContactFirstName({ ...ORDER, delivery_request: { ...REQUEST, contact_name: typed } }), first, typed);
  }
}
pass('eleventh review: plural and glued code words (pinpad, padlocks, keyfob, keycard, combolock), security, star, pound, hash, a keypad label before the code, any 3+ digit part after a state and ZIP and invisible characters between digits hide the place, the window, the digest notes and the Time change? quote, while Pin Oak, Key West, Star Island, Pound Ridge and Kings Arms print; AM, PM, before, after, until, voicemail and the like name nobody');

console.log(`\nPASS: ${passed} banner privacy checks. No network, no database, no phone.`);
