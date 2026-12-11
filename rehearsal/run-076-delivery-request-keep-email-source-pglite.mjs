// Synthetic, in-memory PostgreSQL only. Never accepts a connection URL.
// node rehearsal/run-076-delivery-request-keep-email-source-pglite.mjs <absolute @electric-sql/pglite package directory>
//
// Rehearses migration 076 (a confirmed time copied in from the customer's
// email keeps its 'email' label when only the contact or the location
// changes) on the fake roster and orders the 038 and 042 rehearsals use,
// with 004/005, the 015 role functions, 034, 038 and the real 042 applied
// first. Real migration files run as written. 038 is installed with CRLF
// line endings, the way the live copy was pasted, so the preflight's
// line-ending rule is exercised for real.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageDir = process.argv[2];
assert.ok(packageDir && isAbsolute(packageDir) && process.argv.length === 3,
  'Pass only the absolute local PGlite package directory');
const packageInfo = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'));
assert.equal(packageInfo.name, '@electric-sql/pglite');
assert.equal(packageInfo.version, '0.5.8');
const { PGlite } = await import(pathToFileURL(join(packageDir, 'dist/index.js')).href);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const lf = text => text.replace(/\r\n/g, '\n');
const [fixture, m019, m015, m004, m005, m034, m038, m042] = (await Promise.all([
  'rehearsal/calendar-logo-local-setup.sql',
  'migrations/019_dashboard_auth_transition.sql',
  'migrations/015_field_auth_transition.sql',
  'migrations/004_intake_messages.sql',
  'migrations/005_intake_approvals.sql',
  'migrations/034_calendar_delivery_details.sql',
  'migrations/038_delivery_request_owner_edit.sql',
  'migrations/042_order_time_proposals.sql',
].map(file => readFile(join(root, file), 'utf8')))).map(lf);
// 076 and its rollback run byte for byte as committed (LF files).
const [migration, rollback] = await Promise.all([
  'migrations/076_delivery_request_keep_email_source.sql',
  'migrations/076_delivery_request_keep_email_source_rollback.sql',
].map(file => readFile(join(root, file), 'utf8')));
assert.ok(!migration.includes('\r') && !rollback.includes('\r'), '076 files are LF');

const MD5_038_LF = '60f33ba5c525b2d410118e27615271b1';   // 038 body, LF
const MD5_LIVE_CRLF = 'a1e44cbfcc14d9eed346baa1766faf27'; // read live 2026-12-11 (md5 of prosrc)
const MD5_076 = 'd927a5e523f8916eae85f85fe8cb6d99';
assert.ok(migration.includes(MD5_038_LF) && migration.includes(MD5_076), '076 names both texts');
assert.ok(rollback.includes(MD5_038_LF) && rollback.includes(MD5_076), 'the rollback names both texts');

const guard = "current_database() <> 'hc_calendar_logo_rehearsal'";
assert.equal(fixture.split(guard).length, 2);
const setup = fixture.replace(guard, "current_database() <> 'postgres'");
function slice(text, from, to, label) {
  const a = text.indexOf(from);
  const b = text.indexOf(to, a);
  assert.ok(a >= 0 && b > a, label);
  return text.slice(a, b + to.length);
}
const projectionSql = slice(m019, 'create or replace function public.hc_list_orders_for_current_user(', '-- Delivery confirmation is the one write allowed', '019 projection').replace('-- Delivery confirmation is the one write allowed', '');
const roleSql = slice(m015, 'create or replace function public.hc_current_worker_role()', 'coalesce(public.hc_current_worker_role() = \'owner\', false)\n$function$;', '015 role functions')
  + '\ngrant execute on function public.hc_current_worker_role() to authenticated, service_role;'
  + '\ngrant execute on function public.hc_is_active_worker() to authenticated, service_role;'
  + '\ngrant execute on function public.hc_can_manage_shifts() to authenticated, service_role;'
  + '\ngrant execute on function public.hc_is_owner() to authenticated, service_role;';
const statusSql = slice(m005, 'alter table public.intake_messages\n  drop constraint if exists intake_messages_status_check;', 'add column if not exists classified_at timestamptz;', '005 status list');

const users = Object.fromEntries(['owner', 'manager', 'team', 'inactive', 'guest', 'blank', 'miami']
  .map((name, index) => [name, `20000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`]));
const orders = [1, 2, 3, 4, 5, 6].map(id => `30000000-0000-4000-8000-${String(id).padStart(12, '0')}`);
const [nyOrder, miamiOrder, , , , cancelledOrder] = orders;
const SIG = 'public.hc_set_delivery_request(uuid,text,text,date,text,text)';
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const OLD_STAMP = '2026-09-01T10:00:00.000Z';
const SOURCE_REF = { intake_id: 4242, kind: 'customer_email' };

let db;
let passed = 0;
let current = { name: null, role: 'postgres' };
const pass = message => { passed++; console.log(`PASS: ${message}`); };
async function scalar(sql, params = []) { return (await db.query(sql, params)).rows[0]?.value; }
async function identity(name = null, role = 'authenticated') {
  current = { name, role };
  await db.exec('reset role;');
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [name ? users[name] ?? name : '']);
  if (role !== 'postgres') await db.exec(`set role ${role};`);
}
async function asPostgres(work) {
  const caller = current;
  await identity(null, 'postgres');
  try { return await work(); } finally { await identity(caller.name, caller.role); }
}
async function denied(label, sql, params = [], code = '42501') {
  await assert.rejects(db.query(sql, params), error => error.code === code, label);
  pass(label);
}
const request = id => asPostgres(() => scalar('select delivery_request as value from public.orders where id = $1', [id]));
const venue = id => asPostgres(() => scalar('select venue as value from public.orders where id = $1', [id]));
const setRequest = (order, window, location = null, contactName = null, contactPhone = null) =>
  scalar('select public.hc_set_delivery_request($1, $2, $3, null::date, $4, $5) as value', [order, window, location, contactName, contactPhone]);
// Puts a request on the row exactly as a hand copy from the customer's email
// left it (the live shape: checked_at, date, source, source_ref, status, window).
const putRequest = (id, value) => asPostgres(() =>
  db.query('update public.orders set delivery_request = $2::jsonb where id = $1', [id, value === null ? null : JSON.stringify(value)]));
const emailRow = (window, extra = {}) => ({
  date: '2026-09-10', window, status: 'confirmed', source: 'email', checked_at: OLD_STAMP, source_ref: SOURCE_REF, ...extra,
});
const fn = () => asPostgres(async () => (await db.query(
  `select pg_catalog.md5(p.prosrc) as raw, pg_catalog.md5(pg_catalog.replace(p.prosrc, chr(13), '')) as lf,
          p.prosecdef as secdef, p.proconfig::text as config, pg_catalog.pg_get_userbyid(p.proowner) as owner,
          coalesce(p.proacl::text, '') as acl, pg_catalog.md5(coalesce(pg_catalog.obj_description(p.oid, 'pg_proc'), '')) as comment,
          (select count(*)::int from pg_proc where pronamespace = 'public'::regnamespace and proname = 'hc_set_delivery_request') as versions
     from pg_proc p where p.oid = pg_catalog.to_regprocedure($1)`, [SIG])).rows[0]);
// A whole file that must refuse: it raises, and its own transaction is
// rolled back so the session is clean again.
async function refuses(label, sql, pattern) {
  await identity(null, 'postgres');
  await assert.rejects(db.exec(sql), error => error.code === '55000' && pattern.test(error.message), label);
  await db.exec('rollback;');
  pass(label);
}

try {
  db = await PGlite.create();
  const ident = (await db.query('select current_database() as name, version() as version')).rows[0];
  assert.equal(ident.name, 'postgres');
  assert.ok(ident.version.includes('(PGlite 0.5.8)'));
  console.log('Running real SQL with synthetic rows only in in-memory PGlite 0.5.8.');
  await db.exec(setup + projectionSql + roleSql);
  await db.exec(m004);
  await db.exec(statusSql);
  await db.exec(`alter table public.orders add column updated_at timestamptz not null default now();
    update public.orders set venue = 'Fake Beach Club', delivery_notes = '1 Fake Lane, Southampton' where id = '${nyOrder}';
    insert into public.orders(id, client_name, delivery_at_utc, stage, market, total_cents)
      values ('${cancelledOrder}', 'Fake cancelled order', '2026-09-13T12:00:00Z', 'cancelled', 'ny', 12000);`);
  await db.exec(m034);
  // 038 exactly as the live copy holds it: the file's text with CRLF.
  await db.exec(m038.replace(/\n/g, '\r\n'));
  await db.exec(m042);

  // ── before 076: the installed text is the live one ──
  const before = await fn();
  assert.equal(before.raw, MD5_LIVE_CRLF, 'the CRLF install equals the live function, byte for byte');
  assert.equal(before.lf, MD5_038_LF);
  pass('038 installed with CRLF matches the live md5 a1e44cbf (and 60f33ba5 with line endings ignored)');

  // 038 today: a contact edit on an emailed time turns it into an app time.
  await putRequest(nyOrder, emailRow('1:00 PM'));
  await identity('owner');
  let dr = await setRequest(nyOrder, '1:00 PM', null, 'Site lead', '555-0100');
  assert.equal(dr.source, 'owner');
  assert.equal(dr.source_ref, undefined);
  pass('the bug, shown on 038: a contact edit turns the customer time into a crew time (source owner)');

  // ── apply 076, twice ──
  await identity(null, 'postgres');
  await db.exec(migration);
  await db.exec(migration);
  const after = await fn();
  assert.equal(after.lf, MD5_076);
  assert.equal(after.raw, MD5_076);
  assert.equal(after.versions, 1);
  for (const key of ['secdef', 'config', 'owner', 'acl', 'comment']) assert.equal(after[key], before[key], key);
  assert.equal(after.config, '{"search_path=\\"\\""}');
  pass('076 applies twice; one version; md5 d927a5e5; security definer, search_path, owner, rights and comment unchanged');
  assert.equal(await scalar(`select has_function_privilege('anon', '${SIG}', 'execute') as value`), false);
  assert.equal(await scalar(`select has_function_privilege('authenticated', '${SIG}', 'execute') as value`), true);
  assert.equal(await scalar(`select has_function_privilege('service_role', '${SIG}', 'execute') as value`), false);
  pass('rights as 038: authenticated only (live also keeps the Supabase default service_role grant, compared, never changed)');

  // ── the rule ──
  await putRequest(nyOrder, emailRow('1:00 PM'));
  await identity('owner');
  dr = await setRequest(nyOrder, '1:00 PM', null, 'Site lead', '555-0100');
  assert.equal(dr.source, 'email');
  assert.deepEqual(dr.source_ref, SOURCE_REF);
  assert.equal(dr.status, 'confirmed');
  assert.equal(dr.window, '1:00 PM');
  assert.equal(dr.contact_name, 'Site lead');
  assert.equal(dr.contact_phone, '555-0100');
  assert.match(dr.checked_at, ISO_MS);
  assert.notEqual(dr.checked_at, OLD_STAMP);
  assert.equal(dr.set_by, users.owner);
  assert.deepEqual(await request(nyOrder), dr);
  pass('a contact edit on a confirmed emailed time keeps source email and its source_ref (fresh checked_at, set_by)');

  await putRequest(nyOrder, emailRow('1:00 PM'));
  dr = await setRequest(nyOrder, '  1:00   PM ', 'Back gate');
  assert.equal(dr.source, 'email');
  assert.deepEqual(dr.source_ref, SOURCE_REF);
  assert.equal(dr.window, '1:00 PM');
  assert.equal(dr.location, 'Back gate');
  assert.equal(dr.venue_before, 'Fake Beach Club');
  assert.equal(await venue(nyOrder), 'Back gate');
  pass('a location edit keeps the label too, and the venue mirror works as in 038; extra spaces still read as the same window');

  await putRequest(nyOrder, emailRow('1:00 PM', { notified_at: OLD_STAMP }));
  dr = await setRequest(nyOrder, '1:00 PM', null, 'Front desk');
  assert.equal(dr.source, 'email');
  assert.equal(dr.notified_at, undefined);
  pass('a real edit drops notified_at, as 038 does (the banner reads source owner only, so nothing is sent for it)');

  await putRequest(nyOrder, emailRow('1:00 PM'));
  dr = await setRequest(nyOrder, '12:00 PM', null, 'Site lead');
  assert.equal(dr.source, 'owner');
  assert.equal(dr.source_ref, undefined);
  assert.equal(dr.window, '12:00 PM');
  pass('a changed window is a new time typed in the app: source owner, no source_ref (038 behavior)');

  await putRequest(nyOrder, emailRow('1:00 PM'));
  const replay = await setRequest(nyOrder, '1:00 PM');
  assert.deepEqual(replay, emailRow('1:00 PM'));
  assert.deepEqual(await request(nyOrder), emailRow('1:00 PM'));
  pass('saving an emailed time with nothing changed is a replay: the row is left exactly as it is');

  await putRequest(nyOrder, emailRow('1:00 PM', { source_ref: undefined }));
  dr = await setRequest(nyOrder, '1:00 PM', null, 'Site lead');
  assert.equal(dr.source, 'email');
  assert.ok(!('source_ref' in dr));
  await putRequest(nyOrder, emailRow('1:00 PM', { source_ref: null }));
  dr = await setRequest(nyOrder, '1:00 PM', null, 'Site lead');
  assert.equal(dr.source, 'email');
  assert.ok(!('source_ref' in dr));
  pass('an emailed time with no source_ref (missing or null) keeps the label and writes no source_ref key');

  await putRequest(nyOrder, emailRow('1:00 PM', { status: 'requested' }));
  dr = await setRequest(nyOrder, '1:00 PM', null, 'Site lead');
  assert.equal(dr.source, 'owner');
  assert.equal(dr.status, 'confirmed');
  pass('a requested (unconfirmed) emailed time still converts on save, as in 038');

  for (const source of ['guess', 'owner', 'Email']) {
    await putRequest(nyOrder, emailRow('1:00 PM', { source }));
    dr = await setRequest(nyOrder, '1:00 PM', null, 'Site lead ' + source);
    assert.equal(dr.source, 'owner', source);
  }
  await putRequest(nyOrder, null);
  dr = await setRequest(nyOrder, '1:00 PM', null, 'Site lead');
  assert.equal(dr.source, 'owner');
  pass('an owner row, another source word, or no request at all saves source owner (038 behavior)');

  await putRequest(nyOrder, emailRow('1:00 PM', { location: 'Back gate', venue_before: 'Fake Beach Club' }));
  await asPostgres(() => db.query("update public.orders set venue = 'Back gate' where id = $1", [nyOrder]));
  dr = await setRequest(nyOrder, '');
  assert.equal(dr, null);
  assert.equal(await request(nyOrder), null);
  assert.equal(await venue(nyOrder), 'Fake Beach Club');
  pass('a clear still clears and puts the venue back (038 behavior)');

  // A manager in the same market goes through the same rule.
  await putRequest(nyOrder, emailRow('1:00 PM'));
  await identity('manager');
  dr = await setRequest(nyOrder, '1:00 PM', null, 'Manager contact');
  assert.equal(dr.source, 'email');
  assert.equal(dr.set_by, users.manager);
  pass('a same-market manager editing the contact also keeps the label');

  // ── 042 Accept always saves the crew time it proposed, as source owner ──
  await putRequest(nyOrder, emailRow('2:00 PM', { contact_name: 'Tara' }));
  const intakeId = await asPostgres(() => scalar(
    "insert into public.intake_messages (channel, source_msg_id, from_addr, subject, raw_text, classification, status, order_id, classified_at) values ('email', 'm076-accept', 'coordinator@example.invalid', 'Timeline', 'body', 'order', 'pending_review', $1, now()) returning id as value",
    [nyOrder]));
  await identity(null, 'service_role');
  await db.query(
    'insert into public.order_time_proposals (intake_id, order_id, proposed_arrive_at, proposed_label, evidence_line, evidence_where, on_file_window, found_at) values ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)',
    [intakeId, nyOrder, '2026-09-10T18:00:00Z', '2:00 PM', 'arrive by 3 PM', 'body', '2:00 PM', new Date(Date.now() + 60000).toISOString()]);
  await identity('owner');
  const accepted = await scalar('select public.hc_decide_proposed_time($1, $2, $3) as value', [nyOrder, intakeId, 'accept']);
  assert.equal(accepted.applied, true);
  dr = await request(nyOrder);
  assert.equal(dr.window, '2:00 PM');
  assert.equal(dr.source, 'owner');
  assert.equal(dr.source_ref, undefined);
  assert.equal(dr.contact_name, 'Tara');
  pass('042 Accept of a proposed crew time equal to the emailed words saves source owner (the call stack check)');

  // ── who may call it ──
  await putRequest(nyOrder, emailRow('1:00 PM'));
  await identity(null, 'anon');
  await denied('anon cannot call it', `select public.hc_set_delivery_request($1, '1:00 PM', null, null, 'x', null)`, [nyOrder]);
  await identity(null, 'service_role');
  await denied('service_role cannot call it in this rehearsal (as 038)', `select public.hc_set_delivery_request($1, '1:00 PM', null, null, 'x', null)`, [nyOrder]);
  await identity('team');
  await denied('crew cannot call it', `select public.hc_set_delivery_request($1, '1:00 PM', null, null, 'x', null)`, [nyOrder]);
  await identity('miami');
  await denied('crew from another market cannot change this order', `select public.hc_set_delivery_request($1, '1:00 PM', null, null, 'x', null)`, [nyOrder]);
  assert.deepEqual(await request(nyOrder), emailRow('1:00 PM'));
  pass('every refused call left the row untouched');

  // ── rollback, twice, then 076 again ──
  await identity(null, 'postgres');
  await db.exec(rollback);
  await db.exec(rollback);
  const rolled = await fn();
  assert.equal(rolled.lf, MD5_038_LF);
  for (const key of ['secdef', 'config', 'owner', 'acl', 'comment']) assert.equal(rolled[key], before[key], key);
  pass('the rollback runs twice, restores the 038 text (md5 60f33ba5, LF) and keeps rights, owner and comment');
  await putRequest(nyOrder, emailRow('1:00 PM'));
  await identity('owner');
  dr = await setRequest(nyOrder, '1:00 PM', null, 'Site lead');
  assert.equal(dr.source, 'owner');
  pass('after the rollback a contact edit converts again: 038 behavior is back');
  await identity(null, 'postgres');
  await db.exec(migration);
  assert.equal((await fn()).lf, MD5_076);
  pass('076 applies again on the LF 038 text the rollback leaves');

  // ── refusals ──
  // Only the function statement of 038 (re-running the whole 038 file would
  // trip 038's own projection guard, which is not what is being tested).
  const function038 = slice(m038, 'create or replace function public.hc_set_delivery_request(', '$function$;', '038 function');
  const changed038 = function038.replace('-- Replay safety: the same details again', '-- Replay safety (edited by hand): the same details again');
  assert.notEqual(changed038, function038);
  await identity(null, 'postgres');
  await db.exec(rollback);
  await db.exec(changed038);
  const handEdited = (await fn()).lf;
  await refuses('076 refuses a hand-edited function and changes nothing', migration, /not the expected text/);
  assert.equal((await fn()).lf, handEdited);
  await refuses('the rollback refuses a hand-edited function too', rollback, /not the expected text/);
  assert.equal((await fn()).lf, handEdited);
  await db.exec(function038);
  assert.equal((await fn()).lf, MD5_038_LF);
  await db.exec(`grant execute on function ${SIG} to anon;`);
  await refuses('076 refuses when anon can execute', migration, /execute rights/);
  await db.exec(`revoke execute on function ${SIG} from anon;`);
  await db.exec(`alter function ${SIG} security invoker;`);
  await refuses('076 refuses when security definer is gone', migration, /security definer/);
  await db.exec(`alter function ${SIG} security definer;`);
  await db.exec(migration);
  assert.equal((await fn()).lf, MD5_076);
  pass('after the guards are put back, 076 applies');

  console.log(`PASS: ${passed} local runtime scenarios. No live systems were contacted.`);
  console.log('Limits: one in-memory connection; no PostgREST, no phone or HC App UI, no worker scan, no concurrency.');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (db) await db.close();
}
