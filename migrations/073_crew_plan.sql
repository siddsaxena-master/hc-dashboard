-- ============================================================================
-- 073_crew_plan.sql
-- Automatic crew plan: the robot (Claudia) drafts who does what, when and
-- from where for the next 8 days; Sidd approves in HC App; crew get their
-- day on HC Field. Production, additive, ONE transaction.
-- Contract: handoff-2026-10-15/crew-schedule-2026-11-27/CREW-SCHEDULE-DESIGN.md
-- section 3 (the critic's edits are binding), tests/crew-plan-cases.json
-- (sha256 pinned in run-073-pglite.mjs) and tests/reply-shapes-073.md. Package:
-- HC Secure Backups/tools/crew/073. House pattern of 070 (days off) and 072.
--
-- In plain words:
-- - Seven new tables, all locked shut (row security on, no policies, every
--   right revoked): crew_plan_settings (one row: mode off, practice or on,
--   notify, manager may approve, the never-schedule list), crew_rules (per
--   market: boxes per car and friends, suggested from Sidd's Nov 26 sheet
--   and NOT confirmed), crew_sites (the NJ garage, later the Bronx cold
--   storage; never a door code), crew_people (roster rows by field_workers
--   id, NO market stored: the live field_workers.market is read every time;
--   helpers like Tom by one first name, never sent anything), crew_jobs (one
--   job card per job: cold storage, prep, branding, crew start, extras such
--   as an unbilled cart), crew_plan_days (one row per market and day: the
--   drafted or approved tasks, the open questions, a waiting proposal) and
--   crew_plan_log (append only; every write and its request key).
-- - Rows change only through 10 functions. Signed-in (owner checks inside):
--   hc_crew_plan_read, hc_crew_day_approve, hc_crew_day_choose,
--   hc_crew_day_save, hc_crew_setup_save. The robot (service key only):
--   hc_crew_plan_inputs, hc_crew_plan_put, hc_crew_site_geo_put,
--   hc_crew_departure_origins, hc_crew_run_log. The public key gets nothing.
-- - Three locks keep an approved day as Sidd approved it: the robot's put
--   never writes an approved day's tasks (it stores one proposal and marks
--   the day changed), a guard trigger refuses it anyway, and the twin tests
--   prove the stored row stays byte-identical. A cancelled, moved or
--   re-addressed job reads "On hold: Sidd is checking this job." to crew
--   (worked out at every read, never stored).
-- - The App Review login and the never-schedule list (Sidd's test login)
--   can never be on a row: every write, read and banner refuses them.
-- - Banners: a trigger queues HC Field banners into push_queue (070's
--   shape) when a day is approved (each crew person on it, only with mode on
--   and notify on) and when a proposal waits (the owner, with notify on and
--   mode practice or on). A banner failure never undoes a save.
-- - Part C: order_departures may now say origin_kind 'site' (one allowed
--   word added; nothing writes it until the worker switch is on, so the
--   departure plan is unchanged).
-- - Applies with mode off and notify off: nothing runs until the runbook
--   pastes say so.
-- - Changes nothing else: no orders column, trigger or policy; the 072 and
--   070 functions are only called (their texts are pinned).
--
-- ORDER RULES: needs 070 (days off) and 072 (calendar families) live. 069
-- and 071 may or may not be there. Undo 073 before 072, and 073 before 070.
-- Supersedes the assignment part of the reserved local 061 (a future 061
-- extends 073). Undo: 073_crew_plan_rollback.sql pastes (APPLY-RUNBOOK-073.md).
-- ============================================================================
begin;
set local lock_timeout = '10s';
set local statement_timeout = '120s';
set local idle_in_transaction_session_timeout = '600s';

-- ---------------------------------------------------------------------------
-- 0. Measured constants. set_constants.py writes the lines between the two
--    markers from the read-only captures (reference/shapes-073-*.txt and
--    072's verify-after file). Nothing else in this file changes at apply.
-- ---------------------------------------------------------------------------
-- @constants begin
select pg_catalog.set_config('hc073.never_schedule', 'd280a241-c1f2-4d69-b333-2d1c9823c8c8,65d826b6-1a6e-4dbf-9bdb-7f662cfe84ab', true),
       pg_catalog.set_config('hc073.roster', 'bdda0f72-b2fa-4648-a42e-bf65222aaed4:10,9a96b48e-bb5a-4d3a-a6bc-a91e18722264:10', true),
       pg_catalog.set_config('hc073.md5_family_day', '1199653d389a7337c30455f2b57aa994', true),
       pg_catalog.set_config('hc073.md5_family_json', 'c785385c699770a752341f932f2d395a', true),
       pg_catalog.set_config('hc073.md5_list_after_072', 'd3a10d5de5ff716e2d29951df5611b2f', true),
       pg_catalog.set_config('hc073.md5_070', 'hc_time_off_caller()=7a0f0e5616668469f182102f81cf1807;hc_time_off_day_words(date,date)=271998ecaef94e7603d3e0145b0b9d88;hc_time_off_is_app_review(text)=89b43dc08bb001b472c9f03d88365989;hc_time_off_name(uuid,boolean)=48fd5163102bbe1afcf48df1fe496c13', true),
       pg_catalog.set_config('hc073.origin_check', 'CHECK (((origin_kind IS NULL) OR (origin_kind = ANY (ARRAY[''garage''::text, ''clock_in''::text, ''last_clock_in''::text, ''none''::text]))))', true);
-- @constants end

-- ---------------------------------------------------------------------------
-- 1. Preflight. Refuses (the whole transaction rolls back, nothing changes)
--    unless every object 073 builds on is exactly as measured.
-- ---------------------------------------------------------------------------
do $preflight$
declare
  v_anon constant text := 'hc_revoke_notification_device(uuid,text), rls_auto_enable()';
  v_list constant text := 'public.hc_list_orders_for_current_user(timestamp with time zone,timestamp with time zone,text[],integer,integer)';
  v_wide constant text := 'CHECK (((origin_kind IS NULL) OR (origin_kind = ANY (ARRAY[''garage''::text, ''clock_in''::text, ''last_clock_in''::text, ''none''::text, ''site''::text]))))';
  v_found text;
  v_fp record;
  v_item text;
  v_id uuid;
  v_n integer;
begin
  if current_user <> 'postgres' then
    raise exception using errcode = '55000',
      message = pg_catalog.format('073 refuses: run this as the postgres login, not as %s.', current_user);
  end if;
  if pg_catalog.current_setting('server_version_num')::integer not between 170000 and 189999 then
    raise exception using errcode = '55000', message = '073 refuses: this file was checked on PostgreSQL 17 (production) and 18 (offline only).';
  end if;
  if coalesce(pg_catalog.current_setting('hc073.never_schedule', true), '') !~ '^[0-9a-f-]{36}(,[0-9a-f-]{36})*$'
     or coalesce(pg_catalog.current_setting('hc073.roster', true), '') !~ '^([0-9a-f-]{36}:[0-9]{1,4}(,[0-9a-f-]{36}:[0-9]{1,4})*)?$'
     or coalesce(pg_catalog.current_setting('hc073.md5_family_day', true), '') !~ '^[0-9a-f]{32}$'
     or coalesce(pg_catalog.current_setting('hc073.md5_family_json', true), '') !~ '^[0-9a-f]{32}$'
     or coalesce(pg_catalog.current_setting('hc073.md5_list_after_072', true), '') !~ '^[0-9a-f]{32}$'
     or coalesce(pg_catalog.current_setting('hc073.md5_070', true), '') !~ '^[a-z_]+\([a-z, ]*\)=[0-9a-f]{32}(;[a-z_]+\([a-z, ]*\)=[0-9a-f]{32})*$'
     or coalesce(pg_catalog.current_setting('hc073.origin_check', true), '') not like 'CHECK (%' then
    raise exception using errcode = '55000', message = '073 refuses: the measured constants are missing or not filled in (run set_constants.py).';
  end if;

  -- 3. Nothing named crew_* or hc_crew_* exists yet.
  select pg_catalog.string_agg(n.what || ' ' || n.name, ', ' order by n.what, n.name) into v_found
  from (
    select 'relation' as what, c.relname::text as name from pg_catalog.pg_class c
    where c.relnamespace = 'public'::regnamespace and (c.relname like 'crew\_%' or c.relname like 'hc\_crew\_%')
    union all
    select 'function', p.proname::text from pg_catalog.pg_proc p
    where p.pronamespace = 'public'::regnamespace and (p.proname like 'crew\_%' or p.proname like 'hc\_crew\_%')
    union all
    select 'trigger', g.tgname::text from pg_catalog.pg_trigger g
    where not g.tgisinternal and (g.tgname like 'crew\_%' or g.tgname like 'hc\_crew\_%')
    union all
    select 'type', t.typname::text from pg_catalog.pg_type t
    where t.typnamespace = 'public'::regnamespace and t.typrelid = 0 and (t.typname like 'crew\_%' or t.typname like 'hc\_crew\_%')) n;
  if v_found is not null then
    raise exception using errcode = '55000',
      message = '073 refuses: these crew plan objects already exist (073 applied already, or a stale copy): ' || v_found;
  end if;

  -- 1. 070 is live: its tables and the four functions 073 calls, as measured.
  if pg_catalog.to_regclass('public.field_time_off') is null or pg_catalog.to_regclass('public.field_time_off_contract') is null then
    raise exception using errcode = '55000', message = '073 refuses: 070 (days off) is not live: field_time_off is missing.';
  end if;
  foreach v_item in array pg_catalog.string_to_array(pg_catalog.current_setting('hc073.md5_070'), ';') loop
    if pg_catalog.to_regprocedure('public.' || pg_catalog.split_part(v_item, '=', 1)) is null
       or (select pg_catalog.md5(p.prosrc) from pg_catalog.pg_proc p
           where p.oid = pg_catalog.to_regprocedure('public.' || pg_catalog.split_part(v_item, '=', 1)))
          is distinct from pg_catalog.split_part(v_item, '=', 2) then
      raise exception using errcode = '55000',
        message = '073 refuses: 070''s ' || pg_catalog.split_part(v_item, '=', 1) || ' is missing or changed since 2026-11-27.';
    end if;
  end loop;

  -- 2. 072 is live: the job family column, the add-on table and the two
  --    family functions 073 calls, as 072's verify-after measured them; the
  --    order list function is 072's text.
  if not exists (select 1 from pg_catalog.pg_attribute a where a.attrelid = 'public.orders'::regclass
                 and a.attname = 'job_day_of' and not a.attisdropped)
     or pg_catalog.to_regclass('public.order_invoices') is null then
    raise exception using errcode = '55000', message = '073 refuses: 072 (calendar families) is not live: orders.job_day_of or order_invoices is missing.';
  end if;
  if (select pg_catalog.md5(p.prosrc) from pg_catalog.pg_proc p
      where p.oid = pg_catalog.to_regprocedure('public.hc_order_family_day(timestamp with time zone)'))
       is distinct from pg_catalog.current_setting('hc073.md5_family_day')
     or (select pg_catalog.md5(p.prosrc) from pg_catalog.pg_proc p
      where p.oid = pg_catalog.to_regprocedure('public.hc_order_family_json(uuid,boolean)'))
       is distinct from pg_catalog.current_setting('hc073.md5_family_json') then
    raise exception using errcode = '55000', message = '073 refuses: 072''s family functions are missing or changed since its verify-after.';
  end if;

  -- 4. The functions 072 pins (073 calls the identity and owner ones), as
  --    measured (pg_get_functiondef md5).
  for v_fp in select * from (values
      ('auth.uid()', 'ea3b41bf29e2ad573067939329aa088e'),
      ('auth.role()', '8a3e05459e07e0633d43c6fba2a2cdf4'),
      ('public.hc_current_worker_role()', '095a82bc931c2ca1b3b53d03803cf4d2'),
      ('public.hc_is_owner()', 'fec931962cc00ff929b440b504f52bde'),
      ('public.hc_can_access_order_market(text)', 'b3be18fd46423eb3c897ffcea8251012'),
      ('public.hc_protect_order_payment_fields()', '78282082fc0b71e364967d26145b6768'),
      ('public.set_updated_at()', '4d6804d5850641a33867814c9e76a714'),
      (v_list, pg_catalog.current_setting('hc073.md5_list_after_072'))
    ) as f(signature, expected) loop
    if pg_catalog.to_regprocedure(v_fp.signature) is null
       or pg_catalog.md5(pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(v_fp.signature))) is distinct from v_fp.expected then
      raise exception using errcode = '55000',
        message = '073 refuses: live function ' || v_fp.signature || ' is missing or changed (072 pins it).';
    end if;
  end loop;

  -- 5. The public key runs exactly these two functions.
  select pg_catalog.string_agg(f.oid::regprocedure::text, ', ' order by f.oid::regprocedure::text collate "C") into v_found
  from pg_catalog.pg_proc f
  where f.pronamespace = 'public'::regnamespace and pg_catalog.has_function_privilege('anon', f.oid, 'EXECUTE');
  if v_found is distinct from v_anon then
    raise exception using errcode = '55000',
      message = pg_catalog.format('073 refuses: the public key can run %s (it must be exactly %s).', coalesce(v_found, 'none'), v_anon);
  end if;

  -- 6. The departure origin list reads as measured on 2026-11-27 (or
  --    already has the one word 073 adds, after a remove that kept it).
  select pg_catalog.pg_get_constraintdef(k.oid) into v_found from pg_catalog.pg_constraint k
  where k.conrelid = pg_catalog.to_regclass('public.order_departures') and k.conname = 'order_departures_origin_kind_check';
  if v_found is null or v_found not in (pg_catalog.current_setting('hc073.origin_check'), v_wide) then
    raise exception using errcode = '55000',
      message = '073 refuses: order_departures_origin_kind_check is missing or not the measured text.';
  end if;

  -- 7. push_queue: exactly the two known triggers, row security on, and
  --    this session owns it or bypasses row security (070's check).
  if (select pg_catalog.string_agg(g.tgname || ':' || f.proname || '()', ',' order by g.tgname collate "C")
        from pg_catalog.pg_trigger g join pg_catalog.pg_proc f on f.oid = g.tgfoid
        where g.tgrelid = 'public.push_queue'::regclass and not g.tgisinternal)
       is distinct from 'push_queue_retain_unconfirmed_live_activity_start:hc_retain_unconfirmed_live_activity_start_queue(),'
         || 'push_queue_validate_live_activity_start:hc_validate_live_activity_start_queue()'
     or not exists (select 1 from pg_catalog.pg_class c where c.oid = 'public.push_queue'::regclass and c.relrowsecurity)
     or not (pg_catalog.pg_get_userbyid((select c.relowner from pg_catalog.pg_class c where c.oid = 'public.push_queue'::regclass)) = current_user
       or exists (select 1 from pg_catalog.pg_roles r where r.rolname = current_user and (r.rolbypassrls or r.rolsuper))) then
    raise exception using errcode = '55000', message = '073 refuses: push_queue triggers, row security or ownership are not as expected';
  end if;

  -- Columns 073 reads or writes, with their live types.
  select pg_catalog.string_agg(c.rel || '.' || c.col, ', ' order by c.rel, c.col) into v_found from (values
      ('public.field_workers','id','uuid'), ('public.field_workers','email','text'), ('public.field_workers','name','text'),
      ('public.field_workers','market','text'), ('public.field_workers','role','text'), ('public.field_workers','active','boolean'),
      ('public.field_workers','auth_user_id','uuid'),
      ('public.push_queue','id','uuid'), ('public.push_queue','kind','text'), ('public.push_queue','payload','jsonb'),
      ('public.push_queue','outbox_type','text'),
      ('public.push_tokens','email','text'), ('public.push_tokens','apns_token','text'),
      ('public.field_time_off','worker_id','uuid'), ('public.field_time_off','start_day','date'),
      ('public.field_time_off','end_day','date'), ('public.field_time_off','status','text'),
      ('public.orders','id','uuid'), ('public.orders','parent_order_id','uuid'), ('public.orders','stage','text'),
      ('public.orders','market','text'), ('public.orders','client_name','text'), ('public.orders','company','text'),
      ('public.orders','venue','text'), ('public.orders','delivery_notes','text'), ('public.orders','crack_type','text'),
      ('public.orders','stamp_status','text'), ('public.orders','logo_received','boolean'), ('public.orders','logo_asset','jsonb'),
      ('public.orders','invoice_fulfillment','jsonb'), ('public.orders','cancelled_at','timestamp with time zone'),
      ('public.orders','delivery_at_utc','timestamp with time zone'), ('public.orders','event_start_at','timestamp with time zone'),
      ('public.order_departures','origin_kind','text')
    ) as c(rel, col, typ)
  where not exists (select 1 from pg_catalog.pg_attribute a
    where a.attrelid = pg_catalog.to_regclass(c.rel) and a.attname = c.col and not a.attisdropped
      and pg_catalog.format_type(a.atttypid, a.atttypmod) = c.typ);
  if v_found is not null then
    raise exception using errcode = '55000', message = '073 refuses: these columns are missing or of another type: ' || v_found;
  end if;

  -- The seeds: the never-schedule list names real rows and one of them is
  -- the App Review login; each roster seed is an active, signed-up manager
  -- or team row that is neither; exactly one active owner has a login.
  foreach v_item in array pg_catalog.string_to_array(pg_catalog.current_setting('hc073.never_schedule'), ',') loop
    if not exists (select 1 from public.field_workers w where w.id = v_item::uuid) then
      raise exception using errcode = '55000', message = '073 refuses: a never-schedule id is not a field_workers row: ' || v_item;
    end if;
  end loop;
  if not exists (select 1 from public.field_workers w
                 where w.id = any (pg_catalog.string_to_array(pg_catalog.current_setting('hc073.never_schedule'), ',')::uuid[])
                   and public.hc_time_off_is_app_review(w.email)) then
    raise exception using errcode = '55000', message = '073 refuses: the never-schedule list must include the App Review login.';
  end if;
  foreach v_item in array pg_catalog.string_to_array(nullif(pg_catalog.current_setting('hc073.roster'), ''), ',') loop
    v_id := pg_catalog.split_part(v_item, ':', 1)::uuid;
    if not exists (select 1 from public.field_workers w
                   where w.id = v_id and w.active is true and w.auth_user_id is not null
                     and pg_catalog.lower(pg_catalog.btrim(w.role)) in ('manager', 'team')
                     and not public.hc_time_off_is_app_review(w.email)
                     and not (w.id = any (pg_catalog.string_to_array(pg_catalog.current_setting('hc073.never_schedule'), ',')::uuid[]))) then
      raise exception using errcode = '55000',
        message = '073 refuses: a roster seed is not an active, signed-up manager or team row outside the never-schedule list: ' || v_id::text;
    end if;
  end loop;
  select pg_catalog.count(*) into v_n from public.field_workers w
  where w.active is true and w.auth_user_id is not null and pg_catalog.lower(pg_catalog.btrim(w.role)) = 'owner'
    and not public.hc_time_off_is_app_review(w.email);
  if v_n <> 1 then
    raise exception using errcode = '55000', message = '073 refuses: there must be exactly one active owner with a login (found ' || v_n || ').';
  end if;
end
$preflight$;

-- ---------------------------------------------------------------------------
-- 2. Tables. Row security on, no policies, every right revoked (section 9).
-- ---------------------------------------------------------------------------
create table public.crew_plan_settings (
  id smallint primary key default 1 check (id = 1),
  mode text not null default 'off' check (mode in ('off', 'practice', 'on')),
  notify boolean not null default false,
  manager_can_approve boolean not null default false,
  never_schedule uuid[] not null default '{}',
  version integer not null default 1,
  updated_at timestamptz not null default pg_catalog.now(),
  updated_by text not null default 'migration 073'
);

create table public.crew_rules (
  market text not null check (market in ('ny', 'vegas', 'miami', 'la')),
  key text not null check (key in ('planned', 'boxes_per_car', 'two_people_over', 'receive_people', 'load_minutes',
                                   'unload_minutes', 'earliest_start_min', 'max_span_hours')),
  value numeric not null,
  confirmed boolean not null default false,
  version integer not null default 1,
  updated_at timestamptz not null default pg_catalog.now(),
  updated_by text not null default 'migration 073',
  primary key (market, key)
);

-- No column for door codes or keys, ever.
create table public.crew_sites (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  market text not null check (market in ('ny', 'vegas', 'miami', 'la')),
  kind text not null check (kind in ('base', 'cold_storage', 'other')),
  label text not null check (pg_catalog.char_length(label) between 1 and 40),
  address text check (address is null or pg_catalog.char_length(address) between 1 and 200),
  lat double precision,
  lng double precision,
  geo_status text not null default 'pending' check (geo_status in ('pending', 'found', 'failed', 'confirmed')),
  fence_m integer not null default 150 check (fence_m between 50 and 1000),
  hold_nights smallint check (hold_nights between 0 and 14),
  hold_confirmed boolean not null default false,
  can_prep text not null default 'unknown' check (can_prep in ('yes', 'no', 'unknown')),
  opens_at time,
  closes_at time,
  active boolean not null default true,
  version integer not null default 1,
  updated_at timestamptz not null default pg_catalog.now(),
  updated_by text not null default 'migration 073',
  constraint crew_sites_coords_check check ((lat is null) = (lng is null)
    and (lat is null or (lat between -90 and 90 and lng between -180 and 180))),
  constraint crew_sites_geo_check check (geo_status not in ('found', 'confirmed') or lat is not null)
);
create unique index crew_sites_one_base on public.crew_sites (market) where active and kind = 'base';
create unique index crew_sites_one_cold on public.crew_sites (market) where active and kind = 'cold_storage';

-- Roster rows store NO market: the live field_workers.market is read every time.
create table public.crew_people (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  kind text not null check (kind in ('roster', 'helper')),
  worker_id uuid references public.field_workers(id) on delete restrict,
  helper_name text check (helper_name is null or helper_name ~ '^[A-Z][A-Za-z''-]{0,19}$'),
  helper_market text check (helper_market is null or helper_market in ('ny', 'vegas', 'miami', 'la')),
  auto_pick text not null check (auto_pick in ('yes', 'ask', 'no')),
  drives text not null default 'unknown' check (drives in ('yes', 'no', 'unknown')),
  rank smallint not null default 100 check (rank between 0 and 1000),
  active boolean not null default true,
  version integer not null default 1,
  updated_at timestamptz not null default pg_catalog.now(),
  updated_by text not null default 'migration 073',
  constraint crew_people_shape_check check (
    (kind = 'roster' and worker_id is not null and helper_name is null and helper_market is null and auto_pick in ('yes', 'no'))
    or (kind = 'helper' and worker_id is null and helper_name is not null and helper_market is not null and auto_pick in ('ask', 'no'))),
  constraint crew_people_worker_key unique (worker_id)
);
create unique index crew_people_helper_uidx on public.crew_people (pg_catalog.lower(helper_name), helper_market) where kind = 'helper';

-- One card per job family head order (a plain uuid, no foreign key to orders).
create table public.crew_jobs (
  order_id uuid primary key,
  stage text not null default 'auto' check (stage in ('auto', 'always', 'never')),
  prep text not null default 'auto' check (prep in ('auto', 'skip', 'base', 'staging')),
  branding text not null default 'auto' check (branding in ('auto', 'yes', 'no')),
  crew_start time,
  people_min smallint check (people_min between 1 and 6),
  extras jsonb not null default '[]' check (pg_catalog.jsonb_typeof(extras) = 'array' and pg_catalog.jsonb_array_length(extras) <= 6),
  on_site jsonb not null default '[]' check (pg_catalog.jsonb_typeof(on_site) = 'array' and pg_catalog.jsonb_array_length(on_site) <= 4),
  version integer not null default 1,
  updated_at timestamptz not null default pg_catalog.now(),
  updated_by text not null default 'migration 073'
);

create table public.crew_plan_days (
  market text not null check (market in ('ny', 'vegas', 'miami', 'la')),
  plan_day date not null,
  status text not null default 'draft' check (status in ('draft', 'approved', 'changed')),
  tasks jsonb not null default '[]' check (pg_catalog.jsonb_typeof(tasks) = 'array' and pg_catalog.jsonb_array_length(tasks) <= 40),
  cancelled_keys text[] not null default '{}',
  gaps jsonb not null default '[]' check (pg_catalog.jsonb_typeof(gaps) = 'array'),
  red_count smallint not null default 0 check (red_count >= 0),
  amber_count smallint not null default 0 check (amber_count >= 0),
  inputs_md5 text check (inputs_md5 is null or inputs_md5 ~ '^[0-9a-f]{32}$'),
  proposal jsonb check (proposal is null or pg_catalog.jsonb_typeof(proposal) = 'object'),
  kept_md5 text[] not null default '{}',
  helper_told jsonb not null default '{}' check (pg_catalog.jsonb_typeof(helper_told) = 'object'),
  version integer not null default 1 check (version >= 1),
  approved_version integer not null default 0 check (approved_version >= 0),
  approved_tasks_md5 text,
  approved_at timestamptz,
  approved_by uuid,
  generated_at timestamptz,
  updated_at timestamptz not null default pg_catalog.now(),
  updated_by text not null default 'migration 073',
  primary key (market, plan_day),
  constraint crew_plan_days_state_check check (
    (status = 'draft' and approved_version = 0 and proposal is null)
    or (status = 'approved' and approved_version >= 1 and approved_at is not null and proposal is null)
    or (status = 'changed' and approved_version >= 1 and approved_at is not null and proposal is not null))
);

create table public.crew_plan_log (
  id bigserial primary key,
  at timestamptz not null default pg_catalog.clock_timestamp(),
  actor_kind text not null check (actor_kind in ('robot', 'owner', 'manager', 'runbook')),
  actor_worker_id uuid,
  market text,
  plan_day date,
  action text not null,
  request_key uuid unique,
  args_md5 text,
  result jsonb,
  before jsonb,
  after jsonb
);

alter table public.crew_plan_settings enable row level security;
alter table public.crew_rules enable row level security;
alter table public.crew_sites enable row level security;
alter table public.crew_people enable row level security;
alter table public.crew_jobs enable row level security;
alter table public.crew_plan_days enable row level security;
alter table public.crew_plan_log enable row level security;
revoke all on public.crew_plan_settings, public.crew_rules, public.crew_sites, public.crew_people, public.crew_jobs,
  public.crew_plan_days, public.crew_plan_log from public, anon, authenticated, service_role;
revoke all on sequence public.crew_plan_log_id_seq from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3. Private helpers (EXECUTE for no client role; section 9 revokes).
-- ---------------------------------------------------------------------------
-- The one clock (test suites replace it inside a rolled back transaction).
create function public.hc_crew_now()
returns timestamptz language sql volatile security definer set search_path = '' as $function$
  select pg_catalog.clock_timestamp();
$function$;

create function public.hc_crew_tz(p_market text)
returns text language sql immutable security definer set search_path = '' as $function$
  select case p_market when 'vegas' then 'America/Los_Angeles' when 'la' then 'America/Los_Angeles' else 'America/New_York' end;
$function$;

-- Today in a market's own time zone.
create function public.hc_crew_today(p_market text)
returns date language sql volatile security definer set search_path = '' as $function$
  select (public.hc_crew_now() at time zone public.hc_crew_tz(p_market))::date;
$function$;

create function public.hc_crew_market_words(p_market text)
returns text language sql immutable security definer set search_path = '' as $function$
  select case p_market when 'ny' then 'New York' when 'vegas' then 'Las Vegas' when 'miami' then 'Miami'
    when 'la' then 'Los Angeles' else 'another market' end;
$function$;

-- "Mon Nov 30" (070's words, ", 2027" when not this year in that market).
create function public.hc_crew_day_words(p_day date, p_market text)
returns text language sql volatile security definer set search_path = '' as $function$
  select public.hc_time_off_day_words(p_day, public.hc_crew_today(p_market));
$function$;

-- A stored 'HH:MM' as "6:00 AM"; Vegas adds " PT".
create function public.hc_crew_clock(p_hhmm text, p_market text)
returns text language sql immutable security definer set search_path = '' as $function$
  select case when p_hhmm is null then null
    else pg_catalog.to_char(('2000-01-01 ' || p_hhmm)::timestamp without time zone, 'FMHH12:MI AM')
      || case when p_market = 'vegas' then ' PT' else '' end end;
$function$;

-- Minutes after midnight of 'HH:MM', and back.
create function public.hc_crew_min(p_hhmm text)
returns integer language sql immutable security definer set search_path = '' as $function$
  select case when p_hhmm is null then null
    else pg_catalog.split_part(p_hhmm, ':', 1)::integer * 60 + pg_catalog.split_part(p_hhmm, ':', 2)::integer end;
$function$;

create function public.hc_crew_hhmm(p_min integer)
returns text language sql immutable security definer set search_path = '' as $function$
  select case when p_min is null or p_min < 0 or p_min > 1439 then null
    else pg_catalog.lpad((p_min / 60)::text, 2, '0') || ':' || pg_catalog.lpad((p_min % 60)::text, 2, '0') end;
$function$;

create function public.hc_crew_utc(p_at timestamptz)
returns text language sql immutable security definer set search_path = '' as $function$
  select pg_catalog.to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
$function$;

-- The word check (contract rules.word_check): no @, no $, no phone shape,
-- no run of 7 or more digits, no link (http or www.), no control
-- character, 1 to p_max characters; never the supplier's name as a word
-- start, never "billed" inside any word (unbilled too), and no money:
-- the words usd, dollar(s) and cent(s), an amount with thousands commas
-- (9,864) or with two decimals (9.50). Crew words, every gap word, reason,
-- label and address stored for a plan pass it.
create function public.hc_crew_text_ok(p text, p_max integer)
returns boolean language sql immutable security definer set search_path = '' as $function$
  select p is not null and pg_catalog.char_length(p) between 1 and p_max
    and p !~ '[@$]'
    and p !~ '\(?[0-9]{3}\)?[-. ][0-9]{3}[-. ][0-9]{4}'
    and p !~ '[0-9]{7,}'
    and p !~* 'http'
    and p !~* 'www\.'
    and p !~ '[[:cntrl:]]'
    and p !~* 'billed'
    and p !~* '\mweee'
    and p !~* '\m(usd|dollars?|cents?)\M'
    and p !~ '[0-9]{1,3}(,[0-9]{3})+'
    and p !~ '[0-9]+\.[0-9]{2}\M';
$function$;

-- THE Navigate address rule, shared with the robot (contract rules.held,
-- READ-12): every run of ASCII whitespace becomes one space and the ends
-- are trimmed; a text that fails the word check keeps only its comma parts
-- that pass, joined by ", "; nothing left, or more than 200 characters
-- (the to_address limit), is none. It never adds anything.
create function public.hc_crew_nav_clean(p text)
returns text language plpgsql immutable security definer set search_path = '' as $function$
declare
  v text := pg_catalog.btrim(pg_catalog.regexp_replace(coalesce(p, ''), '[ \t\n\r\f\v]+', ' ', 'g'), ' ');
begin
  if v = '' then
    return null;
  end if;
  if not public.hc_crew_text_ok(v, 1000000) then
    select pg_catalog.string_agg(x.part, ', ' order by x.n) into v
    from (select pg_catalog.btrim(e.part, ' ') as part, e.n
          from pg_catalog.unnest(pg_catalog.string_to_array(v, ',')) with ordinality as e(part, n)) x
    where x.part <> '' and public.hc_crew_text_ok(x.part, 1000000);
    if v is null or not public.hc_crew_text_ok(v, 1000000) then
      return null;
    end if;
  end if;
  if pg_catalog.char_length(v) > 200 then
    return null;
  end if;
  return v;
end
$function$;

create function public.hc_crew_bad(p_message text)
returns void language plpgsql volatile security definer set search_path = '' as $function$
begin
  raise exception using errcode = '22023', message = coalesce(p_message, 'Some details are not valid. Nothing changed.');
end
$function$;

-- The same refusal inside an expression (volatile, so never folded early).
create function public.hc_crew_fail(p_message text)
returns text language plpgsql volatile security definer set search_path = '' as $function$
begin
  raise exception using errcode = '22023', message = coalesce(p_message, 'Some details are not valid. Nothing changed.');
end
$function$;

-- The gap catalog (crew-plan-cases.json gap_codes): level and owner_only.
create function public.hc_crew_gap_catalog()
returns jsonb language sql immutable security definer set search_path = '' as $function$
  select '{
    "no_time": ["red", false], "no_address": ["red", false], "address_conflict": ["red", true],
    "people_short": ["red", false], "no_crew_in_market": ["red", false], "clash": ["red", false],
    "person_off": ["red", false], "no_staging": ["red", false], "hold_too_long": ["red", false],
    "hold_unknown": ["red", false], "prep_place_unknown": ["red", false], "equipment_no_time": ["red", false],
    "equipment_no_home": ["red", false], "rule_missing": ["red", false], "out_of_area": ["red", false],
    "needs_ampm": ["red", false], "calendar_check": ["red", true], "day_not_linked": ["red", true],
    "count_missing": ["red", true], "count_disputed": ["red", true], "boxes_short": ["red", true],
    "rule_unconfirmed": ["amber", false], "helper_ask": ["amber", false], "pending_day_off": ["amber", false],
    "long_day": ["amber", false], "no_arrival": ["amber", false], "start_after_leave_by": ["amber", false],
    "early_start": ["amber", false], "site_closed": ["amber", false], "late_supply": ["amber", false],
    "cut_unknown": ["amber", false], "branding_unknown": ["amber", false], "no_supply_record": ["amber", true],
    "drop_window_overlap": ["amber", false], "time_unconfirmed": ["amber", false],
    "time_proposal_pending": ["amber", false], "route_pending": ["amber", false], "hold_unconfirmed": ["amber", false],
    "addon_not_on_card": ["amber", true], "claim_no_drop_day": ["amber", true], "market_not_planned": ["amber", true]
  }'::jsonb;
$function$;

create function public.hc_crew_settings()
returns public.crew_plan_settings language plpgsql stable security definer set search_path = '' as $function$
declare
  v public.crew_plan_settings;
begin
  select * into v from public.crew_plan_settings s where s.id = 1;
  return v;
end
$function$;

-- The caller's active field_workers row (070's hc_time_off_caller way).
create function public.hc_crew_caller()
returns public.field_workers language plpgsql stable security definer set search_path = '' as $function$
begin
  return public.hc_time_off_caller();
end
$function$;

-- The owner gate: an active owner row, hc_is_owner(), never App Review or
-- the never-schedule list.
create function public.hc_crew_is_owner(p_me public.field_workers)
returns boolean language sql stable security definer set search_path = '' as $function$
  select p_me.id is not null and pg_catalog.lower(pg_catalog.btrim(p_me.role)) = 'owner' and public.hc_is_owner()
    and not public.hc_time_off_is_app_review(p_me.email)
    and not (p_me.id = any ((select s.never_schedule from public.crew_plan_settings s where s.id = 1)::uuid[]));
$function$;

-- A manager who may approve: active manager, manager_can_approve on, never
-- App Review or the never-schedule list. Returns the LIVE market, else null.
create function public.hc_crew_manager_market(p_me public.field_workers)
returns text language sql stable security definer set search_path = '' as $function$
  select case when p_me.id is not null and pg_catalog.lower(pg_catalog.btrim(p_me.role)) = 'manager'
      and (select s.manager_can_approve from public.crew_plan_settings s where s.id = 1)
      and not public.hc_time_off_is_app_review(p_me.email)
      and not (p_me.id = any ((select s.never_schedule from public.crew_plan_settings s where s.id = 1)::uuid[]))
    then nullif(pg_catalog.lower(pg_catalog.btrim(p_me.market)), '') end;
$function$;

-- Typed reads of one JSON value. Null (or JSON null) is null; a wrong type
-- or a value out of range raises 22023.
create function public.hc_crew_j_uuid(p jsonb)
returns uuid language plpgsql stable security definer set search_path = '' as $function$
begin
  if p is null or pg_catalog.jsonb_typeof(p) = 'null' then return null; end if;
  if pg_catalog.jsonb_typeof(p) <> 'string' or (p #>> '{}') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    perform public.hc_crew_bad(null);
  end if;
  return (p #>> '{}')::uuid;
end
$function$;

create function public.hc_crew_j_int(p jsonb, p_lo bigint, p_hi bigint)
returns bigint language plpgsql stable security definer set search_path = '' as $function$
begin
  if p is null or pg_catalog.jsonb_typeof(p) = 'null' then return null; end if;
  if pg_catalog.jsonb_typeof(p) <> 'number' or (p #>> '{}') !~ '^-?[0-9]{1,18}$'
     or (p #>> '{}')::bigint not between p_lo and p_hi then
    perform public.hc_crew_bad(null);
  end if;
  return (p #>> '{}')::bigint;
end
$function$;

create function public.hc_crew_j_text(p jsonb, p_max integer)
returns text language plpgsql stable security definer set search_path = '' as $function$
declare
  v text;
begin
  if p is null or pg_catalog.jsonb_typeof(p) = 'null' then return null; end if;
  if pg_catalog.jsonb_typeof(p) <> 'string' then perform public.hc_crew_bad(null); end if;
  v := nullif(pg_catalog.btrim(p #>> '{}', E' \t\n\r'), '');
  if v is not null and pg_catalog.char_length(v) > p_max then perform public.hc_crew_bad(null); end if;
  return v;
end
$function$;

create function public.hc_crew_j_enum(p jsonb, p_allowed text[])
returns text language plpgsql stable security definer set search_path = '' as $function$
begin
  if p is null or pg_catalog.jsonb_typeof(p) = 'null' then return null; end if;
  if pg_catalog.jsonb_typeof(p) <> 'string' or not ((p #>> '{}') = any (p_allowed)) then perform public.hc_crew_bad(null); end if;
  return p #>> '{}';
end
$function$;

create function public.hc_crew_j_hhmm(p jsonb)
returns text language plpgsql stable security definer set search_path = '' as $function$
begin
  if p is null or pg_catalog.jsonb_typeof(p) = 'null' then return null; end if;
  if pg_catalog.jsonb_typeof(p) <> 'string' or (p #>> '{}') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
    perform public.hc_crew_bad(null);
  end if;
  return p #>> '{}';
end
$function$;

create function public.hc_crew_j_bool(p jsonb)
returns boolean language plpgsql stable security definer set search_path = '' as $function$
begin
  if p is null or pg_catalog.jsonb_typeof(p) = 'null' then return null; end if;
  if pg_catalog.jsonb_typeof(p) <> 'boolean' then perform public.hc_crew_bad(null); end if;
  return (p #>> '{}')::boolean;
end
$function$;

create function public.hc_crew_j_date(p jsonb)
returns date language plpgsql stable security definer set search_path = '' as $function$
begin
  if p is null or pg_catalog.jsonb_typeof(p) = 'null' then return null; end if;
  if pg_catalog.jsonb_typeof(p) <> 'string' or (p #>> '{}') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then perform public.hc_crew_bad(null); end if;
  begin
    return (p #>> '{}')::date;
  exception when others then
    perform public.hc_crew_bad(null);
  end;
  return null;
end
$function$;

-- A worker's or helper's display name. Roster rows use 070's first-name
-- rule (p_owner_view as 070); helpers their one first name, with
-- " (helper)" when p_suffix.
create function public.hc_crew_person_name(p_person uuid, p_owner_view boolean, p_suffix boolean)
returns text language sql stable security definer set search_path = '' as $function$
  select coalesce((select case when p.kind = 'helper' then p.helper_name || case when p_suffix then ' (helper)' else '' end
                               else public.hc_time_off_name(p.worker_id, p_owner_view) end
                   from public.crew_people p where p.id = p_person), 'Crew member');
$function$;

-- Why a person may NOT be on a day of p_market (a plain sentence), else
-- null. The owner's own row passes in any market (Sidd works Vegas jobs
-- himself). Called by every write, every read and the notice trigger.
create function public.hc_crew_person_problem(p_person uuid, p_market text)
returns text language plpgsql stable security definer set search_path = '' as $function$
declare
  v_p public.crew_people;
  v_w public.field_workers;
  v_name text;
  v_role text;
  v_market text;
begin
  select * into v_p from public.crew_people p where p.id = p_person;
  if not found then
    return 'Some details are not valid. Nothing changed.';
  end if;
  if v_p.kind = 'helper' then
    if not v_p.active then
      return v_p.helper_name || ' is not active.';
    end if;
    if v_p.helper_market is distinct from p_market then
      return v_p.helper_name || ' works in ' || public.hc_crew_market_words(v_p.helper_market) || ', not '
        || public.hc_crew_market_words(p_market) || '.';
    end if;
    return null;
  end if;
  select * into v_w from public.field_workers w where w.id = v_p.worker_id;
  if not found then
    return 'Some details are not valid. Nothing changed.';
  end if;
  v_name := public.hc_time_off_name(v_w.id, false);
  if public.hc_time_off_is_app_review(v_w.email) then
    return 'The App Review login can never be on the crew plan.';
  end if;
  if v_w.id = any ((select s.never_schedule from public.crew_plan_settings s where s.id = 1)::uuid[]) then
    return v_name || ' can never be on the crew plan.';
  end if;
  if not v_p.active or v_w.active is not true then
    return v_name || ' is not active.';
  end if;
  if v_w.auth_user_id is null then
    return v_name || ' has no HC Field login.';
  end if;
  v_role := pg_catalog.lower(pg_catalog.btrim(v_w.role));
  if v_role is null or v_role not in ('owner', 'manager', 'team') then
    return v_name || ' cannot be on the crew plan.';
  end if;
  v_market := nullif(pg_catalog.lower(pg_catalog.btrim(v_w.market)), '');
  if v_role <> 'owner' and v_market is distinct from p_market then
    return v_name || ' works in ' || public.hc_crew_market_words(v_market) || ', not ' || public.hc_crew_market_words(p_market) || '.';
  end if;
  return null;
end
$function$;

create function public.hc_crew_person_ok(p_person uuid, p_market text)
returns boolean language sql stable security definer set search_path = '' as $function$
  select public.hc_crew_person_problem(p_person, p_market) is null;
$function$;

-- Why a crew_people row is locked whatever the market: app_review,
-- never_schedule, inactive, no_login, or null.
create function public.hc_crew_lock_reason(p_person uuid)
returns text language sql stable security definer set search_path = '' as $function$
  select case
    when p.id is null then 'inactive'
    when p.kind = 'helper' then case when p.active then null else 'inactive' end
    when w.id is null then 'inactive'
    when public.hc_time_off_is_app_review(w.email) then 'app_review'
    when w.id = any ((select s.never_schedule from public.crew_plan_settings s where s.id = 1)::uuid[]) then 'never_schedule'
    when not p.active or w.active is not true then 'inactive'
    when w.auth_user_id is null then 'no_login'
    else null end
  from (select 1) as one
  left join public.crew_people p on p.id = p_person
  left join public.field_workers w on w.id = p.worker_id;
$function$;

-- An order's market (blank is ny, as Jarvis files it).
create function public.hc_crew_order_market(p_order uuid)
returns text language sql stable security definer set search_path = '' as $function$
  select coalesce(nullif(pg_catalog.lower(pg_catalog.btrim(o.market)), ''), 'ny') from public.orders o where o.id = p_order;
$function$;

-- The client label: company when not blank, else client_name, trimmed,
-- first 40 characters.
create function public.hc_crew_client(p_order uuid)
returns text language sql stable security definer set search_path = '' as $function$
  select nullif(pg_catalog.left(pg_catalog.btrim(coalesce(nullif(pg_catalog.btrim(o.company), ''), o.client_name, '')), 40), '')
  from public.orders o where o.id = p_order;
$function$;

-- The live Navigate address of an order, as the robot stores it:
-- delivery_notes, else venue (notes that are blank after the whitespace
-- rule count as missing), cleaned by hc_crew_nav_clean.
create function public.hc_crew_nav(p_order uuid)
returns text language sql stable security definer set search_path = '' as $function$
  select public.hc_crew_nav_clean(case when pg_catalog.btrim(pg_catalog.regexp_replace(coalesce(o.delivery_notes, ''), '[ \t\n\r\f\v]+', ' ', 'g'), ' ') <> ''
                                       then o.delivery_notes else o.venue end)
  from public.orders o where o.id = p_order;
$function$;

-- An order's job day (072's day rule on its delivery marker).
create function public.hc_crew_job_day(p_order uuid)
returns date language sql stable security definer set search_path = '' as $function$
  select public.hc_order_family_day(coalesce(o.delivery_at_utc, o.event_start_at)) from public.orders o where o.id = p_order;
$function$;

-- The family head of an order (itself when it is day 1).
create function public.hc_crew_head(p_order uuid)
returns uuid language sql stable security definer set search_path = '' as $function$
  select coalesce(o.parent_order_id, o.id) from public.orders o where o.id = p_order;
$function$;

-- Cut words from structured fields: crack_type, else the invoice cracking,
-- else the family head's (review counts as none).
create function public.hc_crew_cut(p_order uuid)
returns text language sql stable security definer set search_path = '' as $function$
  with words(code, w) as (values ('straw', 'straw hole'), ('straw_hole', 'straw hole'), ('circle', 'circle'),
                                 ('cocktail', 'cocktail'), ('whole', 'whole')),
  chain as (
    select 1 as n, o.crack_type as c from public.orders o where o.id = p_order
    union all select 2, o.invoice_fulfillment ->> 'cracking' from public.orders o where o.id = p_order
    union all select 3, h.crack_type from public.orders o join public.orders h on h.id = o.parent_order_id where o.id = p_order
    union all select 4, h.invoice_fulfillment ->> 'cracking' from public.orders o join public.orders h on h.id = o.parent_order_id where o.id = p_order)
  select (select w.w from chain join words w on w.code = pg_catalog.lower(pg_catalog.btrim(chain.c)) order by chain.n limit 1);
$function$;

-- Branded: the head's job card says yes or no; auto means the stamp is
-- ordered or received, or a logo is on file.
create function public.hc_crew_branded(p_order uuid)
returns boolean language sql stable security definer set search_path = '' as $function$
  select case coalesce((select j.branding from public.crew_jobs j where j.order_id = h.id), 'auto')
    when 'yes' then true when 'no' then false
    else coalesce(h.stamp_status in ('ordered', 'received'), false) or coalesce(h.logo_received, false) or h.logo_asset is not null end
  from public.orders h where h.id = public.hc_crew_head(p_order);
$function$;

create function public.hc_crew_site_label(p_site uuid)
returns text language sql stable security definer set search_path = '' as $function$
  select s.label from public.crew_sites s where s.id = p_site;
$function$;

-- The job card extra named by an extra row's key, else null.
create function public.hc_crew_extra(p_key text)
returns jsonb language sql stable security definer set search_path = '' as $function$
  select (select e.x from public.crew_jobs j cross join lateral pg_catalog.jsonb_array_elements(j.extras) as e(x)
          where p_key ~ '^extra_(drop|pickup):[0-9a-f-]{36}:[a-z0-9_]{1,20}$'
            and j.order_id = pg_catalog.split_part(p_key, ':', 2)::uuid
            and e.x ->> 'key' = pg_catalog.split_part(p_key, ':', 3)
          limit 1);
$function$;

create function public.hc_crew_boxes_words(p_boxes integer)
returns text language sql immutable security definer set search_path = '' as $function$
  select case when p_boxes is null then 'the boxes' when p_boxes = 1 then '1 box' else p_boxes::text || ' boxes' end;
$function$;

-- "2 cars (Ana car 1, Cy car 2)": a person who drives car K reads "Name car
-- K", a rider just "Name"; helpers by first name only.
create function public.hc_crew_cars_words(p_cars integer, p_people jsonb)
returns text language sql stable security definer set search_path = '' as $function$
  select case when p_cars is null then null
    else p_cars::text || case when p_cars = 1 then ' car' else ' cars' end
      || coalesce(' (' || (select pg_catalog.string_agg(public.hc_crew_person_name(public.hc_crew_j_uuid(e.x -> 'person_id'), false, false)
                                 || coalesce(' car ' || (e.x ->> 'car'), ''), ', ' order by e.n)
                           from pg_catalog.jsonb_array_elements(case when pg_catalog.jsonb_typeof(p_people) = 'array' then p_people
                                                                     else '[]'::jsonb end) with ordinality as e(x, n)) || ')', '') end;
$function$;

-- THE one place task sentences are made, from structured fields only
-- (kind, times, site labels, the order's client label and to_address,
-- boxes, cars, first names). Never the supplier, never "billed", never
-- money, an email or a phone. The result passes the word check; when an
-- order's own label would fail it, "the client" is used instead.
create function public.hc_crew_words(p_task jsonb, p_market text, p_day date, p_held boolean)
returns text language plpgsql stable security definer set search_path = '' as $function$
declare
  v_kind text := p_task ->> 'kind';
  v_start text := p_task ->> 'start';
  v_end text := p_task ->> 'end';
  v_when text := p_task ->> 'when';
  v_order uuid := public.hc_crew_j_uuid(p_task -> 'order_id');
  v_from text := public.hc_crew_site_label(public.hc_crew_j_uuid(p_task -> 'from_site'));
  v_to text := public.hc_crew_site_label(public.hc_crew_j_uuid(p_task -> 'to_site'));
  v_addr text := nullif(pg_catalog.btrim(p_task ->> 'to_address'), '');
  v_boxes integer := (p_task ->> 'boxes')::integer;
  v_coco integer := (p_task ->> 'coconuts')::integer;
  v_cars text := public.hc_crew_cars_words((p_task ->> 'cars')::integer, p_task -> 'people');
  v_s text := public.hc_crew_clock(p_task ->> 'start', p_market);
  v_e text := public.hc_crew_clock(p_task ->> 'end', p_market);
  v_window text := '';
  v_client text;
  v_venue text;
  v_label text;
  v_cut text;
  v_jobday date;
  v_arrival integer;
  v_unload integer;
  v_words text;
  v_try integer;
begin
  if p_held then
    return 'On hold: Sidd is checking this job.';
  end if;
  if v_start is not null and v_end is not null then
    v_window := ' (' || v_s || ' to ' || v_e || ')';
  end if;
  -- The arrival (contract words.deliver), from the row's own fields: the
  -- robot keeps busy_to = arrival + unload_minutes on every deliver row with
  -- a known arrival, so it is busy_to minus the unload minutes when the row
  -- has a leave_by OR no busy_from yet (the route still pending); else, with
  -- a leave_by and drive_min and no busy_to, leave_by + drive_min + 60. A
  -- crew start with no leave_by shows its start only.
  if v_kind = 'deliver' then
    v_unload := coalesce((select r.value::integer from public.crew_rules r where r.market = p_market and r.key = 'unload_minutes'), 30);
    if (p_task ->> 'busy_to') is not null and ((p_task ->> 'leave_by') is not null or (p_task ->> 'busy_from') is null) then
      v_arrival := public.hc_crew_min(p_task ->> 'busy_to') - v_unload;
    elsif (p_task ->> 'leave_by') is not null and (p_task ->> 'drive_min') is not null then
      v_arrival := public.hc_crew_min(p_task ->> 'leave_by') + (p_task ->> 'drive_min')::integer + 60;
    end if;
  end if;
  v_label := coalesce(public.hc_crew_extra(p_task ->> 'key') ->> 'label', p_task ->> 'label', 'equipment');
  if v_kind in ('cart_drop', 'cart_pickup') then
    v_label := pg_catalog.lower(pg_catalog.left(v_label, 1)) || pg_catalog.substr(v_label, 2);
  end if;
  v_cut := public.hc_crew_cut(v_order);
  v_jobday := public.hc_crew_job_day(v_order);
  for v_try in 1..2 loop
    v_client := coalesce(case when v_try = 1 then public.hc_crew_client(v_order) end, 'the client');
    v_venue := coalesce(case when v_try = 1 then coalesce(nullif(pg_catalog.btrim(pg_catalog.split_part(v_addr, ',', 1)), ''),
                                                          nullif(pg_catalog.btrim((select o.venue from public.orders o where o.id = v_order)), '')) end,
                        'the venue');
    v_words := case v_kind
      when 'receive' then
        coalesce(v_from || ': check in ', 'Check in ') || public.hc_crew_boxes_words(v_boxes) || ' when they arrive' || v_window || '.'
        || case when v_from is null then ' Place: Sidd will confirm.' else '' end
      when 'move' then
        case when v_when = 'any_time' then 'After prep' else 'After the boxes arrive' || v_window end
        || ': take ' || public.hc_crew_boxes_words(v_boxes) || ' from ' || coalesce(v_from, 'the base') || ' to '
        || coalesce(v_to, 'the place Sidd names') || '.' || coalesce(' ' || v_cars || '.', '')
      when 'prep' then
        coalesce(v_s, 'Any time') || coalesce(' at ' || v_from, '') || ': prep ' || v_client
        || coalesce(' for ' || public.hc_crew_day_words(v_jobday, p_market), '')
        || coalesce(', ' || v_coco::text || case when v_coco = 1 then ' coconut' else ' coconuts' end, '')
        || coalesce(', ' || v_cut || ' cut', '')
        || case when public.hc_crew_branded(v_order) then ', branded' else '' end || '.'
        || case when v_from is null then ' Place: Sidd will confirm.' else '' end
      when 'deliver' then
        case when nullif(pg_catalog.concat_ws(' ', v_s, v_from), '') is not null
             then pg_catalog.concat_ws(' ', v_s, v_from) || ': pick up ' else 'Pick up ' end
        || public.hc_crew_boxes_words(v_boxes) || coalesce(', ' || v_cars, '') || '.'
        || case when v_addr is null then ' Deliver to ' || v_client || '. Address: Sidd will confirm.'
                else ' Deliver to ' || v_client || ' at ' || v_addr || '.' end
        || coalesce(' Arrive by ' || public.hc_crew_clock(public.hc_crew_hhmm(v_arrival), p_market) || '.', '')
        || case when v_start is null and v_arrival is null then ' Time: Sidd will confirm.' else '' end
      when 'cart_drop' then
        'Be at ' || v_venue || coalesce(' by ' || v_s, '') || ' with the ' || v_label || coalesce(' (from ' || v_from || ')', '') || '.'
        || coalesce(' ' || v_cars || '.', '') || case when v_start is null then ' Time: Sidd will confirm.' else '' end
      when 'cart_pickup' then
        case when v_start is null then 'At ' || v_venue else v_s || coalesce(' to ' || v_e, '') || ' at ' || v_venue end
        || ': pick up the ' || v_label || coalesce(' and bring it back to ' || v_to, '') || '.'
        || coalesce(' ' || v_cars || '.', '') || case when v_start is null then ' Time: Sidd will confirm.' else '' end
      when 'on_site' then
        case when v_start is null then 'At ' || v_venue else v_s || coalesce(' to ' || v_e, '') || ' at ' || v_venue end
        || ': stay with ' || v_client || ' (on site).' || case when v_start is null then ' Time: Sidd will confirm.' else '' end
      else
        coalesce(v_s || ': ', '') || coalesce(nullif(pg_catalog.rtrim(p_task ->> 'label', '.'), ''), 'Task') || '.'
      end;
    if public.hc_crew_text_ok(v_words, 1000) then
      return v_words;
    end if;
  end loop;
  raise exception using errcode = '22023', message = 'Some words are not allowed: no @, $, phone numbers, long numbers or links.';
end
$function$;

-- Held at READ time (never stored): cancelled (the order or its family head),
-- moved (the order was re-filed to another market than the day's, or a
-- deliver row whose order's job day is no longer the plan day) or address
-- (a deliver row whose live Navigate address, by the shared rule of
-- hc_crew_nav, differs from its to_address). Fulfilled or complete is done,
-- not held. A count change alone is not held.
create function public.hc_crew_hold_reason(p_task jsonb, p_market text, p_day date)
returns text language plpgsql stable security definer set search_path = '' as $function$
declare
  v_o public.orders;
  v_head_stage text;
  v_id uuid := public.hc_crew_j_uuid(p_task -> 'order_id');
begin
  if v_id is null then
    return null;
  end if;
  select * into v_o from public.orders o where o.id = v_id;
  if not found then
    return 'cancelled';
  end if;
  if v_o.parent_order_id is not null then
    select h.stage into v_head_stage from public.orders h where h.id = v_o.parent_order_id;
  end if;
  if v_o.stage = 'cancelled' or v_o.cancelled_at is not null or v_head_stage = 'cancelled' then
    return 'cancelled';
  end if;
  if v_o.stage in ('fulfilled', 'complete') then
    return null;
  end if;
  if public.hc_crew_order_market(v_id) is distinct from p_market then
    return 'moved';
  end if;
  if p_task ->> 'kind' = 'deliver' then
    if public.hc_order_family_day(coalesce(v_o.delivery_at_utc, v_o.event_start_at)) is distinct from p_day then
      return 'moved';
    end if;
    if public.hc_crew_nav(v_id) is distinct from public.hc_crew_nav_clean(p_task ->> 'to_address') then
      return 'address';
    end if;
  end if;
  return null;
end
$function$;

-- One stored task (design 3.4 plus route_at and why), types checked. Only
-- the shape: hc_crew_task_check checks what it says.
create function public.hc_crew_task_norm(p jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $function$
declare
  v_people jsonb := '[]'::jsonb;
  v_gaps text[];
  v_e jsonb;
  v_seen uuid[] := '{}';
  v_pid uuid;
  v_route text;
begin
  if p is null or pg_catalog.jsonb_typeof(p) <> 'object' then
    perform public.hc_crew_bad(null);
  end if;
  if p ? 'people' and pg_catalog.jsonb_typeof(p -> 'people') not in ('array', 'null') then
    perform public.hc_crew_bad(null);
  end if;
  for v_e in select e.x from pg_catalog.jsonb_array_elements(coalesce(nullif(p -> 'people', 'null'::jsonb), '[]'::jsonb)) as e(x) loop
    if pg_catalog.jsonb_typeof(v_e) <> 'object' then
      perform public.hc_crew_bad(null);
    end if;
    v_pid := public.hc_crew_j_uuid(v_e -> 'person_id');
    if v_pid is null or v_pid = any (v_seen) then
      perform public.hc_crew_bad(null);
    end if;
    v_seen := v_seen || v_pid;
    v_people := v_people || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('person_id', v_pid,
      'car', public.hc_crew_j_int(v_e -> 'car', 1, 6)));
  end loop;
  if pg_catalog.jsonb_array_length(v_people) > 8 then
    perform public.hc_crew_bad(null);
  end if;
  if p ? 'gaps' and pg_catalog.jsonb_typeof(p -> 'gaps') not in ('array', 'null') then
    perform public.hc_crew_bad(null);
  end if;
  v_route := public.hc_crew_j_text(p -> 'route_at', 40);
  if v_route is not null
     and v_route !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]{1,6})?)?(Z|[+-][0-9]{2}:[0-9]{2})$' then
    perform public.hc_crew_bad(null);
  end if;
  select pg_catalog.array_agg(distinct g.c order by g.c) into v_gaps
  from pg_catalog.jsonb_array_elements_text(coalesce(nullif(p -> 'gaps', 'null'::jsonb), '[]'::jsonb)) as g(c);
  if exists (select 1 from pg_catalog.unnest(coalesce(v_gaps, '{}')) as g(c) where not (public.hc_crew_gap_catalog() ? g.c)) then
    perform public.hc_crew_bad(null);
  end if;
  return pg_catalog.jsonb_build_object(
    'key', public.hc_crew_j_text(p -> 'key', 120),
    'source', public.hc_crew_j_enum(p -> 'source', array['robot', 'owner']),
    'kind', public.hc_crew_j_enum(p -> 'kind', array['receive', 'move', 'prep', 'deliver', 'cart_drop', 'cart_pickup', 'on_site', 'other']),
    'order_id', public.hc_crew_j_uuid(p -> 'order_id'),
    'supply_id', public.hc_crew_j_int(p -> 'supply_id', 1, 999999999999999999),
    'from_site', public.hc_crew_j_uuid(p -> 'from_site'),
    'to_site', public.hc_crew_j_uuid(p -> 'to_site'),
    'to_address', public.hc_crew_j_text(p -> 'to_address', 200),
    'boxes', public.hc_crew_j_int(p -> 'boxes', 0, 500),
    'coconuts', public.hc_crew_j_int(p -> 'coconuts', 0, 5000),
    'cars', public.hc_crew_j_int(p -> 'cars', 0, 6),
    'need', public.hc_crew_j_int(p -> 'need', 0, 8),
    'people', v_people,
    'start', public.hc_crew_j_hhmm(p -> 'start'),
    'end', public.hc_crew_j_hhmm(p -> 'end'),
    'busy_from', public.hc_crew_j_hhmm(p -> 'busy_from'),
    'busy_to', public.hc_crew_j_hhmm(p -> 'busy_to'),
    'when', public.hc_crew_j_enum(p -> 'when', array['after_drop', 'any_time']),
    'time_source', coalesce(public.hc_crew_j_enum(p -> 'time_source', array['owner', 'crew_start', 'arrival', 'supply_window', 'none']), 'none'),
    'leave_by', public.hc_crew_j_hhmm(p -> 'leave_by'),
    'drive_min', public.hc_crew_j_int(p -> 'drive_min', 0, 1440),
    'route_at', v_route,
    'gaps', pg_catalog.to_jsonb(coalesce(v_gaps, '{}'::text[])),
    'label', public.hc_crew_j_text(p -> 'label', 60),
    'words', null,
    'why', public.hc_crew_j_text(p -> 'why', 200));
end
$function$;

-- What one task says, checked: the key matches its kind and ids, robot rows
-- carry robot keys only, every person passes the person check for the
-- market, an order is in the market, a site is in the market, and every
-- text passes the word check. Raises 22023 with a plain sentence.
create function public.hc_crew_task_check(t jsonb, p_market text, p_robot boolean)
returns void language plpgsql stable security definer set search_path = '' as $function$
declare
  v_key text := t ->> 'key';
  v_kind text := t ->> 'kind';
  v_uuid constant text := '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
  v_order uuid := (t ->> 'order_id')::uuid;
  v_site uuid;
  v_e jsonb;
  v_problem text;
begin
  if v_key is null or v_kind is null or (t ->> 'source') is null then
    perform public.hc_crew_bad(null);
  end if;
  if v_key ~ ('^own:' || v_uuid || '$') then
    if p_robot or t ->> 'source' <> 'owner' then perform public.hc_crew_bad(null); end if;
  elsif v_key ~ '^(receive|move):[1-9][0-9]{0,17}$' then
    if v_kind <> pg_catalog.split_part(v_key, ':', 1) or (t ->> 'supply_id') is distinct from pg_catalog.split_part(v_key, ':', 2) then
      perform public.hc_crew_bad(null);
    end if;
  elsif v_key ~ ('^(prep|deliver):' || v_uuid || '$') then
    if v_kind <> pg_catalog.split_part(v_key, ':', 1) or (t ->> 'order_id') is distinct from pg_catalog.split_part(v_key, ':', 2) then
      perform public.hc_crew_bad(null);
    end if;
  elsif v_key ~ ('^extra_(drop|pickup):' || v_uuid || ':[a-z0-9_]{1,20}$') then
    if v_kind <> (case pg_catalog.split_part(v_key, ':', 1) when 'extra_drop' then 'cart_drop' else 'cart_pickup' end)
       or (t ->> 'order_id') is distinct from pg_catalog.split_part(v_key, ':', 2) then
      perform public.hc_crew_bad(null);
    end if;
  elsif v_key ~ ('^on_site:' || v_uuid || ':[1-4]$') then
    if v_kind <> 'on_site' or (t ->> 'order_id') is distinct from pg_catalog.split_part(v_key, ':', 2) then
      perform public.hc_crew_bad(null);
    end if;
  else
    perform public.hc_crew_bad(null);
  end if;
  if p_robot and (t ->> 'source' <> 'robot' or (t ->> 'label') is not null) then
    perform public.hc_crew_bad(null);
  end if;
  if v_kind = 'other' and (t ->> 'label') is null then
    perform public.hc_crew_bad(null);
  end if;
  for v_e in select e.x from pg_catalog.jsonb_array_elements(t -> 'people') as e(x) loop
    v_problem := public.hc_crew_person_problem((v_e ->> 'person_id')::uuid, p_market);
    if v_problem is not null then
      perform public.hc_crew_bad(v_problem);
    end if;
  end loop;
  if v_order is not null then
    if not exists (select 1 from public.orders o where o.id = v_order) then
      perform public.hc_crew_bad('That job is not in the calendar.');
    end if;
    if public.hc_crew_order_market(v_order) is distinct from p_market then
      perform public.hc_crew_bad('That job is not in ' || public.hc_crew_market_words(p_market) || '.');
    end if;
  end if;
  foreach v_site in array array[(t ->> 'from_site')::uuid, (t ->> 'to_site')::uuid] loop
    if v_site is not null and not exists (select 1 from public.crew_sites s where s.id = v_site and s.market = p_market) then
      perform public.hc_crew_bad(null);
    end if;
  end loop;
  if ((t ->> 'to_address') is not null and not public.hc_crew_text_ok(t ->> 'to_address', 200))
     or ((t ->> 'label') is not null and not public.hc_crew_text_ok(t ->> 'label', 60))
     or ((t ->> 'why') is not null and not public.hc_crew_text_ok(t ->> 'why', 200)) then
    perform public.hc_crew_bad('Some words are not allowed: no @, $, phone numbers, long numbers or links.');
  end if;
end
$function$;

-- A list of tasks: each normalised and checked, keys unique, at most 40.
create function public.hc_crew_tasks_ok(p_tasks jsonb, p_market text, p_robot boolean)
returns jsonb language plpgsql stable security definer set search_path = '' as $function$
declare
  v_out jsonb := '[]'::jsonb;
  v_t jsonb;
  v_keys text[] := '{}';
begin
  if p_tasks is null or pg_catalog.jsonb_typeof(p_tasks) <> 'array' or pg_catalog.jsonb_array_length(p_tasks) > 40 then
    perform public.hc_crew_bad(null);
  end if;
  for v_t in select e.x from pg_catalog.jsonb_array_elements(p_tasks) as e(x) loop
    v_t := public.hc_crew_task_norm(v_t);
    perform public.hc_crew_task_check(v_t, p_market, p_robot);
    if (v_t ->> 'key') = any (v_keys) then
      perform public.hc_crew_bad(null);
    end if;
    v_keys := v_keys || (v_t ->> 'key');
    v_out := v_out || pg_catalog.jsonb_build_array(v_t);
  end loop;
  return v_out;
end
$function$;

-- Words rebuilt for every row, then the R13 order: start (no start last),
-- kind, key, in byte order.
create function public.hc_crew_finish(p_tasks jsonb, p_market text, p_day date)
returns jsonb language sql stable security definer set search_path = '' as $function$
  select coalesce(pg_catalog.jsonb_agg(t.x || pg_catalog.jsonb_build_object('words', public.hc_crew_words(t.x, p_market, p_day, false))
           order by (t.x ->> 'start') is null, (t.x ->> 'start') collate "C", (t.x ->> 'kind') collate "C", (t.x ->> 'key') collate "C"),
         '[]'::jsonb)
  from pg_catalog.jsonb_array_elements(p_tasks) as t(x);
$function$;

-- The day's gap list: each entry {code, level, owner_only, task_key, words}
-- from the catalog, its words checked; entries for keys not on the day are
-- dropped; one entry per code and key; stored order red first, then
-- task_key (null first, byte order), then code.
create function public.hc_crew_gaps_ok(p_gaps jsonb, p_keys text[])
returns jsonb language plpgsql stable security definer set search_path = '' as $function$
declare
  v_cat jsonb := public.hc_crew_gap_catalog();
  v_e jsonb;
  v_code text;
  v_key text;
  v_words text;
  v_rows jsonb := '[]'::jsonb;
begin
  if p_gaps is null or pg_catalog.jsonb_typeof(p_gaps) <> 'array' or pg_catalog.jsonb_array_length(p_gaps) > 400 then
    perform public.hc_crew_bad(null);
  end if;
  for v_e in select e.x from pg_catalog.jsonb_array_elements(p_gaps) as e(x) loop
    if pg_catalog.jsonb_typeof(v_e) <> 'object' then perform public.hc_crew_bad(null); end if;
    v_code := public.hc_crew_j_text(v_e -> 'code', 40);
    v_key := public.hc_crew_j_text(v_e -> 'task_key', 120);
    v_words := public.hc_crew_j_text(v_e -> 'words', 300);
    if v_code is null or not (v_cat ? v_code)
       or (v_e ? 'level' and (v_e ->> 'level') is distinct from (v_cat -> v_code ->> 0))
       or (v_e ? 'owner_only' and (v_e -> 'owner_only') is distinct from (v_cat -> v_code -> 1)) then
      perform public.hc_crew_bad(null);
    end if;
    if v_words is null or not public.hc_crew_text_ok(v_words, 300) then
      perform public.hc_crew_bad('Some words are not allowed: no @, $, phone numbers, long numbers or links.');
    end if;
    if v_key is not null and not (v_key = any (coalesce(p_keys, '{}'))) then
      continue;
    end if;
    if exists (select 1 from pg_catalog.jsonb_array_elements(v_rows) as r(x)
               where r.x ->> 'code' = v_code and (r.x ->> 'task_key') is not distinct from v_key) then
      continue;
    end if;
    v_rows := v_rows || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('code', v_code, 'level', v_cat -> v_code ->> 0,
      'owner_only', v_cat -> v_code -> 1, 'task_key', v_key, 'words', v_words));
  end loop;
  return (select coalesce(pg_catalog.jsonb_agg(r.x order by (r.x ->> 'level') = 'red' desc, (r.x ->> 'task_key') is not null,
            (r.x ->> 'task_key') collate "C", (r.x ->> 'code') collate "C"), '[]'::jsonb)
          from pg_catalog.jsonb_array_elements(v_rows) as r(x));
end
$function$;

create function public.hc_crew_count(p_gaps jsonb, p_level text)
returns smallint language sql immutable security definer set search_path = '' as $function$
  select pg_catalog.count(*)::smallint from pg_catalog.jsonb_array_elements(p_gaps) as g(x) where g.x ->> 'level' = p_level;
$function$;

-- Owner rows' own gap list is the codes of the day gaps that name them.
create function public.hc_crew_owner_row_gaps(p_tasks jsonb, p_gaps jsonb)
returns jsonb language sql immutable security definer set search_path = '' as $function$
  select coalesce(pg_catalog.jsonb_agg(case when t.x ->> 'source' = 'owner'
      then pg_catalog.jsonb_set(t.x, '{gaps}', coalesce((select pg_catalog.jsonb_agg(distinct g.x ->> 'code' order by g.x ->> 'code')
             from pg_catalog.jsonb_array_elements(p_gaps) as g(x) where g.x ->> 'task_key' = t.x ->> 'key'), '[]'::jsonb))
      else t.x end order by t.n), '[]'::jsonb)
  from pg_catalog.jsonb_array_elements(p_tasks) with ordinality as t(x, n);
$function$;

-- A plan as the crew live it (what Sidd compares): the stored tasks without
-- the robot's route time and its why.
create function public.hc_crew_plan_md5(p_tasks jsonb)
returns text language sql immutable security definer set search_path = '' as $function$
  select pg_catalog.md5(coalesce((select pg_catalog.jsonb_agg(t.x - 'route_at' - 'why' order by t.n)
    from pg_catalog.jsonb_array_elements(p_tasks) with ordinality as t(x, n)), '[]'::jsonb)::text);
$function$;

-- Job card extras: up to 6, each {key, kind, label, billed, people,
-- home_site_id, drop, pickup}; times are the times AT THE VENUE.
create function public.hc_crew_extras_ok(p jsonb, p_market text)
returns jsonb language plpgsql stable security definer set search_path = '' as $function$
declare
  v_out jsonb := '[]'::jsonb;
  v_e jsonb;
  v_keys text[] := '{}';
  v_key text;
  v_label text;
  v_home uuid;
  v_slot text;
  v_when jsonb;
  v_drop jsonb;
  v_pickup jsonb;
begin
  if p is null or pg_catalog.jsonb_typeof(p) <> 'array' or pg_catalog.jsonb_array_length(p) > 6 then
    perform public.hc_crew_bad(null);
  end if;
  for v_e in select e.x from pg_catalog.jsonb_array_elements(p) as e(x) loop
    if pg_catalog.jsonb_typeof(v_e) <> 'object' then perform public.hc_crew_bad(null); end if;
    v_key := public.hc_crew_j_text(v_e -> 'key', 20);
    if v_key is null or v_key !~ '^[a-z0-9_]{1,20}$' or v_key = any (v_keys) then perform public.hc_crew_bad(null); end if;
    v_keys := v_keys || v_key;
    v_label := public.hc_crew_j_text(v_e -> 'label', 40);
    if v_label is null then perform public.hc_crew_bad(null); end if;
    if not public.hc_crew_text_ok(v_label, 40) then
      perform public.hc_crew_bad('Some words are not allowed: no @, $, phone numbers, long numbers or links.');
    end if;
    v_home := public.hc_crew_j_uuid(v_e -> 'home_site_id');
    if v_home is not null and not exists (select 1 from public.crew_sites s where s.id = v_home and s.market = p_market) then
      perform public.hc_crew_bad(null);
    end if;
    v_drop := null;
    v_pickup := null;
    foreach v_slot in array array['drop', 'pickup'] loop
      v_when := v_e -> v_slot;
      if v_when is null or pg_catalog.jsonb_typeof(v_when) <> 'object' then perform public.hc_crew_bad(null); end if;
      v_when := pg_catalog.jsonb_build_object('day', pg_catalog.to_char(public.hc_crew_j_date(v_when -> 'day'), 'YYYY-MM-DD'),
        'start', public.hc_crew_j_hhmm(v_when -> 'start'), 'end', public.hc_crew_j_hhmm(v_when -> 'end'));
      if v_slot = 'drop' then v_drop := v_when; else v_pickup := v_when; end if;
    end loop;
    if public.hc_crew_j_bool(v_e -> 'billed') is null then perform public.hc_crew_bad(null); end if;
    v_out := v_out || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'key', v_key,
      'kind', coalesce(public.hc_crew_j_enum(v_e -> 'kind', array['cart', 'cooler', 'other']), public.hc_crew_fail(null)),
      'label', v_label,
      'billed', public.hc_crew_j_bool(v_e -> 'billed'),
      'people', coalesce(public.hc_crew_j_int(v_e -> 'people', 1, 4), public.hc_crew_fail(null)::bigint),
      'home_site_id', v_home,
      'drop', v_drop,
      'pickup', v_pickup));
  end loop;
  return v_out;
end
$function$;

-- On site hours: up to 4, each {day, start, end, people 1..6}.
create function public.hc_crew_onsite_ok(p jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $function$
declare
  v_out jsonb := '[]'::jsonb;
  v_e jsonb;
begin
  if p is null or pg_catalog.jsonb_typeof(p) <> 'array' or pg_catalog.jsonb_array_length(p) > 4 then
    perform public.hc_crew_bad(null);
  end if;
  for v_e in select e.x from pg_catalog.jsonb_array_elements(p) as e(x) loop
    if pg_catalog.jsonb_typeof(v_e) <> 'object' or public.hc_crew_j_date(v_e -> 'day') is null
       or public.hc_crew_j_hhmm(v_e -> 'start') is null or public.hc_crew_j_hhmm(v_e -> 'end') is null
       or public.hc_crew_j_int(v_e -> 'people', 1, 6) is null then
      perform public.hc_crew_bad(null);
    end if;
    v_out := v_out || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'day', pg_catalog.to_char(public.hc_crew_j_date(v_e -> 'day'), 'YYYY-MM-DD'), 'start', v_e ->> 'start',
      'end', v_e ->> 'end', 'people', (v_e ->> 'people')::integer));
  end loop;
  return v_out;
end
$function$;

-- Per-day and per-key locks (taken before the request key lookup), and the
-- request key itself. Released at the end of the transaction.
create function public.hc_crew_lock(p_what text)
returns void language plpgsql volatile security definer set search_path = '' as $function$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('hc-crew:' || p_what, 0));
end
$function$;

-- A request key seen before: the same arguments return the first answer
-- (repeat true); other arguments are refused. Null when the key is new.
create function public.hc_crew_replay(p_key uuid, p_args_md5 text)
returns jsonb language plpgsql stable security definer set search_path = '' as $function$
declare
  v public.crew_plan_log;
begin
  select * into v from public.crew_plan_log l where l.request_key = p_key;
  if not found then
    return null;
  end if;
  if v.args_md5 is distinct from p_args_md5 then
    raise exception using errcode = '22023', message = 'That request key was already used for something else. Nothing changed.';
  end if;
  return pg_catalog.jsonb_set(v.result, '{repeat}', 'true'::jsonb);
end
$function$;

create function public.hc_crew_log(p_actor_kind text, p_actor uuid, p_market text, p_day date, p_action text, p_key uuid,
  p_args_md5 text, p_result jsonb, p_before jsonb, p_after jsonb)
returns void language sql volatile security definer set search_path = '' as $function$
  insert into public.crew_plan_log (actor_kind, actor_worker_id, market, plan_day, action, request_key, args_md5, result, before, after)
  values (p_actor_kind, p_actor, p_market, p_day, p_action, p_key, p_args_md5, p_result, p_before, p_after);
$function$;

-- A day's state for the log (no task text).
create function public.hc_crew_day_brief(d public.crew_plan_days)
returns jsonb language sql immutable security definer set search_path = '' as $function$
  select case when d.market is null then null else pg_catalog.jsonb_build_object('status', d.status, 'version', d.version,
    'approved_version', d.approved_version, 'inputs_md5', d.inputs_md5, 'tasks_md5', pg_catalog.md5(d.tasks::text),
    'proposal_md5', d.proposal ->> 'md5', 'red', d.red_count, 'amber', d.amber_count) end;
$function$;

-- ---------------------------------------------------------------------------
-- 4. Views of rows (who sees what lives here).
-- ---------------------------------------------------------------------------
-- A task as the owner sees it: the stored keys, then client, from_label,
-- to_label, held, hold_reason and billed (extra rows only).
create function public.hc_crew_task_owner(t jsonb, p_market text, p_day date)
returns jsonb language sql stable security definer set search_path = '' as $function$
  select t || pg_catalog.jsonb_build_object(
    'people', coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('person_id', e.x -> 'person_id',
        'name', public.hc_crew_person_name((e.x ->> 'person_id')::uuid, true, true),
        'kind', (select p.kind from public.crew_people p where p.id = (e.x ->> 'person_id')::uuid),
        'car', e.x -> 'car') order by e.n)
      from pg_catalog.jsonb_array_elements(t -> 'people') with ordinality as e(x, n)), '[]'::jsonb),
    'client', public.hc_crew_client((t ->> 'order_id')::uuid),
    'from_label', public.hc_crew_site_label((t ->> 'from_site')::uuid),
    'to_label', public.hc_crew_site_label((t ->> 'to_site')::uuid),
    'held', public.hc_crew_hold_reason(t, p_market, p_day) is not null,
    'hold_reason', public.hc_crew_hold_reason(t, p_market, p_day),
    'billed', case when (t ->> 'key') ~ '^extra_' then public.hc_crew_extra(t ->> 'key') -> 'billed' else 'null'::jsonb end);
$function$;

-- A task as crew see it. Never money, a billed flag, a supplier id, a gap
-- or a why. A held row says only "On hold: Sidd is checking this job.",
-- with no place, time, boxes or cars.
create function public.hc_crew_task_crew(t jsonb, p_market text, p_day date, p_me uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $function$
declare
  v_held boolean := public.hc_crew_hold_reason(t, p_market, p_day) is not null;
begin
  return pg_catalog.jsonb_build_object(
    'key', t -> 'key', 'kind', t -> 'kind',
    'order_id', case when v_held then 'null'::jsonb else t -> 'order_id' end,
    'start', case when v_held then 'null'::jsonb else t -> 'start' end,
    'end', case when v_held then 'null'::jsonb else t -> 'end' end,
    'when', case when v_held then 'null'::jsonb else t -> 'when' end,
    'leave_by', case when v_held then 'null'::jsonb else t -> 'leave_by' end,
    'held', v_held,
    'boxes', case when v_held then 'null'::jsonb else t -> 'boxes' end,
    'cars', case when v_held then 'null'::jsonb else t -> 'cars' end,
    'from_label', case when v_held then null else public.hc_crew_site_label((t ->> 'from_site')::uuid) end,
    'to_address', case when v_held then 'null'::jsonb else t -> 'to_address' end,
    'people', coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'name', public.hc_crew_person_name((e.x ->> 'person_id')::uuid, false, true),
        'car', e.x -> 'car',
        'me', (e.x ->> 'person_id')::uuid is not distinct from p_me,
        'helper', coalesce((select p.kind = 'helper' from public.crew_people p where p.id = (e.x ->> 'person_id')::uuid), false)) order by e.n)
      from pg_catalog.jsonb_array_elements(t -> 'people') with ordinality as e(x, n)), '[]'::jsonb),
    'words', case when v_held then 'On hold: Sidd is checking this job.' else t ->> 'words' end,
    'mine', p_me is not null and exists (select 1 from pg_catalog.jsonb_array_elements(t -> 'people') as e(x)
                                         where (e.x ->> 'person_id')::uuid = p_me));
end
$function$;

create function public.hc_crew_day_owner(d public.crew_plan_days)
returns jsonb language sql stable security definer set search_path = '' as $function$
  select pg_catalog.jsonb_build_object(
    'market', d.market, 'day', pg_catalog.to_char(d.plan_day, 'YYYY-MM-DD'), 'day_words', public.hc_crew_day_words(d.plan_day, d.market),
    'status', d.status, 'version', d.version, 'approved_version', d.approved_version,
    'approved_at', public.hc_crew_utc(d.approved_at),
    'approved_by_name', case when d.approved_by is not null then public.hc_time_off_name(d.approved_by, true) end,
    'generated_at', public.hc_crew_utc(d.generated_at), 'updated_at', public.hc_crew_utc(d.updated_at),
    'frozen', d.plan_day < public.hc_crew_today(d.market),
    'red_count', d.red_count, 'amber_count', d.amber_count,
    'tasks', coalesce((select pg_catalog.jsonb_agg(public.hc_crew_task_owner(t.x, d.market, d.plan_day) order by t.n)
                       from pg_catalog.jsonb_array_elements(d.tasks) with ordinality as t(x, n)), '[]'::jsonb),
    'gaps', d.gaps,
    'cancelled_keys', pg_catalog.to_jsonb(d.cancelled_keys),
    'proposal', case when d.proposal is null then null else pg_catalog.jsonb_build_object(
      'tasks', coalesce((select pg_catalog.jsonb_agg(public.hc_crew_task_owner(t.x, d.market, d.plan_day) order by t.n)
                         from pg_catalog.jsonb_array_elements(d.proposal -> 'tasks') with ordinality as t(x, n)), '[]'::jsonb),
      'gaps', coalesce(d.proposal -> 'gaps', '[]'::jsonb), 'reasons', coalesce(d.proposal -> 'reasons', '[]'::jsonb),
      'md5', d.proposal -> 'md5') end,
    'kept_count', pg_catalog.cardinality(d.kept_md5),
    'helpers_to_tell', case when d.status = 'draft' then '[]'::jsonb else coalesce((
      select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('person_id', h.id, 'name', h.helper_name) order by h.helper_name, h.id)
      from public.crew_people h
      where h.kind = 'helper'
        and exists (select 1 from pg_catalog.jsonb_array_elements(d.tasks) as t(x)
                    cross join lateral pg_catalog.jsonb_array_elements(t.x -> 'people') as e(p)
                    where (e.p ->> 'person_id')::uuid = h.id)
        and (d.helper_told ->> h.id::text) is distinct from d.approved_version::text), '[]'::jsonb) end);
$function$;

-- A day as a manager or team member sees it (null when a team member is
-- on none of its rows). The approved tasks rule on a changed day. The
-- robot's proposal reasons are owner words: a manager sees reasons [].
create function public.hc_crew_day_crew(d public.crew_plan_days, p_me uuid, p_team boolean, p_can boolean)
returns jsonb language plpgsql stable security definer set search_path = '' as $function$
declare
  v_tasks jsonb;
begin
  select coalesce(pg_catalog.jsonb_agg(public.hc_crew_task_crew(t.x, d.market, d.plan_day, p_me) order by t.n), '[]'::jsonb) into v_tasks
  from pg_catalog.jsonb_array_elements(d.tasks) with ordinality as t(x, n)
  where not p_team or exists (select 1 from pg_catalog.jsonb_array_elements(t.x -> 'people') as e(x) where (e.x ->> 'person_id')::uuid = p_me);
  if p_team and pg_catalog.jsonb_array_length(v_tasks) = 0 then
    return null;
  end if;
  return pg_catalog.jsonb_build_object(
    'market', d.market, 'day', pg_catalog.to_char(d.plan_day, 'YYYY-MM-DD'), 'day_words', public.hc_crew_day_words(d.plan_day, d.market),
    'status', d.status, 'approved_version', d.approved_version,
    'red_count', case when p_can then d.red_count else 0 end,
    'amber_count', case when p_can then d.amber_count else 0 end,
    'owner_only_count', case when p_can then (select pg_catalog.count(*) from pg_catalog.jsonb_array_elements(d.gaps) as g(x)
                                             where (g.x ->> 'owner_only')::boolean) else 0 end,
    'tasks', v_tasks,
    'gaps', case when p_can then coalesce((select pg_catalog.jsonb_agg(g.x order by g.n) from pg_catalog.jsonb_array_elements(d.gaps)
                                           with ordinality as g(x, n) where not (g.x ->> 'owner_only')::boolean), '[]'::jsonb)
                 else '[]'::jsonb end,
    'proposal', case when p_can and d.status = 'changed' and d.proposal is not null then pg_catalog.jsonb_build_object(
        'tasks', coalesce((select pg_catalog.jsonb_agg(public.hc_crew_task_crew(t.x, d.market, d.plan_day, p_me) order by t.n)
                           from pg_catalog.jsonb_array_elements(d.proposal -> 'tasks') with ordinality as t(x, n)), '[]'::jsonb),
        'reasons', '[]'::jsonb) end);
end
$function$;

-- A person: the owner view, exactly the 15 keys of reply-shapes 2.7 (no
-- email, no rate); p_robot adds the lower trimmed login email for push
-- routing. The setup reply row adds id and helper_name (hc_crew_setup_save).
create function public.hc_crew_person_json(p public.crew_people, p_robot boolean)
returns jsonb language sql stable security definer set search_path = '' as $function$
  select pg_catalog.jsonb_build_object(
    'person_id', p.id, 'kind', p.kind, 'worker_id', p.worker_id,
    'name', case when p.kind = 'helper' then p.helper_name else public.hc_time_off_name(p.worker_id, true) end,
    'role', case when p.kind = 'roster' then nullif(pg_catalog.lower(pg_catalog.btrim(w.role)), '') end,
    'market', case when p.kind = 'roster' then nullif(pg_catalog.lower(pg_catalog.btrim(w.market)), '') else p.helper_market end,
    'auto_pick', p.auto_pick, 'drives', p.drives, 'rank', p.rank, 'active', p.active,
    'locked', public.hc_crew_lock_reason(p.id) is not null, 'lock_reason', public.hc_crew_lock_reason(p.id),
    'has_login', p.kind = 'roster' and w.auth_user_id is not null,
    'has_push', p.kind = 'roster' and exists (select 1 from public.push_tokens t
      where pg_catalog.lower(pg_catalog.btrim(t.email)) = pg_catalog.lower(pg_catalog.btrim(w.email))
        and nullif(pg_catalog.btrim(t.apns_token), '') is not null),
    'version', p.version)
    || case when p_robot then pg_catalog.jsonb_build_object('email',
         case when p.kind = 'roster' then nullif(pg_catalog.lower(pg_catalog.btrim(w.email)), '') end) else '{}'::jsonb end
  from (select 1) as one left join public.field_workers w on w.id = p.worker_id;
$function$;

create function public.hc_crew_site_json(s public.crew_sites)
returns jsonb language sql stable security definer set search_path = '' as $function$
  select pg_catalog.jsonb_build_object('id', s.id, 'market', s.market, 'kind', s.kind, 'label', s.label, 'address', s.address,
    'lat', s.lat, 'lng', s.lng, 'geo_status', s.geo_status, 'fence_m', s.fence_m, 'hold_nights', s.hold_nights,
    'hold_confirmed', s.hold_confirmed, 'can_prep', s.can_prep, 'opens_at', pg_catalog.to_char(s.opens_at, 'HH24:MI'),
    'closes_at', pg_catalog.to_char(s.closes_at, 'HH24:MI'), 'active', s.active, 'version', s.version);
$function$;

create function public.hc_crew_rule_json(r public.crew_rules)
returns jsonb language sql stable security definer set search_path = '' as $function$
  select pg_catalog.jsonb_build_object('market', r.market, 'key', r.key, 'value', r.value, 'confirmed', r.confirmed, 'version', r.version);
$function$;

create function public.hc_crew_job_json(j public.crew_jobs)
returns jsonb language sql stable security definer set search_path = '' as $function$
  select pg_catalog.jsonb_build_object('order_id', j.order_id, 'client', public.hc_crew_client(j.order_id), 'stage', j.stage,
    'prep', j.prep, 'branding', j.branding, 'crew_start', pg_catalog.to_char(j.crew_start, 'HH24:MI'), 'people_min', j.people_min,
    'extras', j.extras, 'on_site', j.on_site, 'version', j.version);
$function$;

-- The job cards near a window: the head or any day of the job falls within
-- a week of it.
create function public.hc_crew_jobs_near(p_from date, p_to date)
returns jsonb language sql stable security definer set search_path = '' as $function$
  select coalesce(pg_catalog.jsonb_agg(public.hc_crew_job_json(j) order by j.order_id), '[]'::jsonb)
  from public.crew_jobs j
  where exists (select 1 from public.orders o where (o.id = j.order_id or o.parent_order_id = j.order_id)
                  and public.hc_order_family_day(coalesce(o.delivery_at_utc, o.event_start_at)) between p_from - 7 and p_to + 7);
$function$;

-- Every crew row, fingerprinted (the export proves it is fresh before a remove).
create function public.hc_crew_rows_md5()
returns text language sql stable security definer set search_path = '' as $function$
  select pg_catalog.md5(
    coalesce((select pg_catalog.string_agg(pg_catalog.to_jsonb(x)::text, ',' order by x.id) from public.crew_plan_settings x), '') || '|'
    || coalesce((select pg_catalog.string_agg(pg_catalog.to_jsonb(x)::text, ',' order by x.market, x.key) from public.crew_rules x), '') || '|'
    || coalesce((select pg_catalog.string_agg(pg_catalog.to_jsonb(x)::text, ',' order by x.id) from public.crew_sites x), '') || '|'
    || coalesce((select pg_catalog.string_agg(pg_catalog.to_jsonb(x)::text, ',' order by x.id) from public.crew_people x), '') || '|'
    || coalesce((select pg_catalog.string_agg(pg_catalog.to_jsonb(x)::text, ',' order by x.order_id) from public.crew_jobs x), '') || '|'
    || coalesce((select pg_catalog.string_agg(pg_catalog.to_jsonb(x)::text, ',' order by x.market, x.plan_day) from public.crew_plan_days x), '') || '|'
    || coalesce((select pg_catalog.string_agg(pg_catalog.to_jsonb(x)::text, ',' order by x.id) from public.crew_plan_log x), ''));
$function$;

-- ---------------------------------------------------------------------------
-- 5. Triggers: history is never deleted; an approved day changes only
--    through an owner function (lock 2); banners.
-- ---------------------------------------------------------------------------
create function public.hc_crew_guard()
returns trigger language plpgsql security definer set search_path = '' as $function$
begin
  if tg_op in ('DELETE', 'TRUNCATE') then
    raise exception using errcode = '42501', message = 'Crew plan history is kept; nothing is deleted.';
  end if;
  if tg_table_name = 'crew_plan_log' then
    raise exception using errcode = '42501', message = 'The crew plan log is append only.';
  end if;
  if tg_table_name = 'crew_plan_days' then
    if new.market is distinct from old.market or new.plan_day is distinct from old.plan_day then
      raise exception using errcode = '42501', message = 'A crew day keeps its market and date.';
    end if;
    if old.status in ('approved', 'changed') then
      if new.status = 'draft' then
        raise exception using errcode = '42501', message = 'An approved crew day changes only through Sidd''s tap.';
      end if;
      if (new.tasks is distinct from old.tasks or new.cancelled_keys is distinct from old.cancelled_keys
          or new.approved_version is distinct from old.approved_version or new.approved_tasks_md5 is distinct from old.approved_tasks_md5
          or new.approved_at is distinct from old.approved_at or new.approved_by is distinct from old.approved_by
          or new.helper_told is distinct from old.helper_told)
         and coalesce(pg_catalog.current_setting('hc.crew_writer', true), '') <> 'owner' then
        raise exception using errcode = '42501', message = 'An approved crew day changes only through Sidd''s tap.';
      end if;
    end if;
  end if;
  return new;
end
$function$;

create trigger crew_plan_days_guard before update or delete on public.crew_plan_days
  for each row execute function public.hc_crew_guard();
create trigger crew_plan_log_guard before update or delete on public.crew_plan_log
  for each row execute function public.hc_crew_guard();
create trigger crew_plan_settings_guard before delete on public.crew_plan_settings
  for each row execute function public.hc_crew_guard();
create trigger crew_rules_guard before delete on public.crew_rules
  for each row execute function public.hc_crew_guard();
create trigger crew_sites_guard before delete on public.crew_sites
  for each row execute function public.hc_crew_guard();
create trigger crew_people_guard before delete on public.crew_people
  for each row execute function public.hc_crew_guard();
create trigger crew_jobs_guard before delete on public.crew_jobs
  for each row execute function public.hc_crew_guard();

-- Statement level, so a delete or truncate that matches no row is refused
-- too, and the log refuses any update statement.
create function public.hc_crew_no_truncate()
returns trigger language plpgsql security definer set search_path = '' as $function$
begin
  if tg_op = 'UPDATE' then
    raise exception using errcode = '42501', message = 'The crew plan log is append only.';
  end if;
  raise exception using errcode = '42501', message = 'Crew plan history is kept; nothing is deleted.';
end
$function$;
create trigger crew_plan_settings_no_truncate before delete or truncate on public.crew_plan_settings for each statement execute function public.hc_crew_no_truncate();
create trigger crew_rules_no_truncate before delete or truncate on public.crew_rules for each statement execute function public.hc_crew_no_truncate();
create trigger crew_sites_no_truncate before delete or truncate on public.crew_sites for each statement execute function public.hc_crew_no_truncate();
create trigger crew_people_no_truncate before delete or truncate on public.crew_people for each statement execute function public.hc_crew_no_truncate();
create trigger crew_jobs_no_truncate before delete or truncate on public.crew_jobs for each statement execute function public.hc_crew_no_truncate();
create trigger crew_plan_days_no_truncate before delete or truncate on public.crew_plan_days for each statement execute function public.hc_crew_no_truncate();
create trigger crew_plan_log_no_truncate before update or delete or truncate on public.crew_plan_log for each statement execute function public.hc_crew_no_truncate();

-- One banner row, 070's push_queue shape word for word; collapse id and
-- thread id crew-<market>-<day> (never a Needs you strip prefix).
create function public.hc_crew_queue(p_id uuid, p_tokens jsonb, p_collapse text, p_title text, p_body text, p_kind text,
  p_market text, p_day date, p_time_sensitive boolean)
returns void language sql volatile security definer set search_path = '' as $function$
  insert into public.push_queue (id, kind, payload, outbox_type)
  values (p_id, 'alert', pg_catalog.jsonb_build_object(
      'tokens', p_tokens,
      'headers', pg_catalog.jsonb_build_object('topic', 'com.hamptonscoconuts.field', 'push_type', 'alert', 'priority', 10,
        'collapse_id', p_collapse),
      'aps', pg_catalog.jsonb_build_object('alert', pg_catalog.jsonb_build_object('title', p_title,
          'body', case when pg_catalog.octet_length(p_body) > 1490 then pg_catalog.left(p_body, 1480) || ' ...' else p_body end),
        'sound', 'default', 'thread-id', p_collapse)
        || case when p_time_sensitive then pg_catalog.jsonb_build_object('interruption-level', 'time-sensitive') else '{}'::jsonb end,
      'body', pg_catalog.jsonb_build_object('v', 1, 'kind', p_kind, 'market', p_market, 'day', pg_catalog.to_char(p_day, 'YYYY-MM-DD')),
      'telegram_text', null,
      'fallback_chat_ids', '[]'::jsonb),
    'push')
  on conflict (id) do nothing;
$function$;

-- Banners after a day changes (design 3.7). Its own exception block: a
-- failure raises a warning and never undoes the save. A held row (its job
-- cancelled, moved or re-addressed, checked live as every read does) reads
-- "On hold: Sidd is checking this job." in every crew banner, never its
-- stored words; a person whose rows are all held is told only that the day
-- is on hold. The owner is told when a new or replaced proposal waits, and
-- when the robot finds a held row on an approved day (even with no
-- proposal: a held owner row); the banner id carries the approved version,
-- the proposal md5 and the held rows, so each new state is sent once.
create function public.hc_crew_notice()
returns trigger language plpgsql security definer set search_path = '' as $function$
declare
  s public.crew_plan_settings;
  v_dw text;
  v_collapse text;
  v_person uuid;
  v_worker uuid;
  v_new text;
  v_old text;
  v_all_held boolean;
  v_title text;
  v_body text;
  v_tokens jsonb;
  v_held jsonb;
  v_sig text;
  v_reason text;
  v_order uuid;
  v_client text;
  v_hold constant text := 'On hold: Sidd is checking this job.';
begin
  begin
    select * into s from public.crew_plan_settings x where x.id = 1;
    if s.id is null or not s.notify or s.mode = 'off' then
      return null;
    end if;
    v_dw := public.hc_crew_day_words(new.plan_day, new.market);
    v_collapse := 'crew-' || new.market || '-' || pg_catalog.to_char(new.plan_day, 'YYYY-MM-DD');
    -- The held rows of the stored tasks, in stored order (never stored).
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('key', h.k, 'order_id', h.o, 'reason', h.r) order by h.n) into v_held
    from (select t.x ->> 'key' as k, t.x ->> 'order_id' as o, t.n, public.hc_crew_hold_reason(t.x, new.market, new.plan_day) as r
          from pg_catalog.jsonb_array_elements(new.tasks) with ordinality as t(x, n)) h
    where h.r is not null;
    -- Crew: each on-app roster person whose own words changed (or who is new
    -- on the day, or who left it), only with mode on.
    if s.mode = 'on' and new.approved_version > old.approved_version then
      for v_person in
        select distinct (e.x ->> 'person_id')::uuid
        from pg_catalog.jsonb_array_elements(new.tasks || case when old.approved_version > 0 then old.tasks else '[]'::jsonb end) as t(x)
        cross join lateral pg_catalog.jsonb_array_elements(t.x -> 'people') as e(x)
      loop
        v_worker := null;
        select p.worker_id into v_worker from public.crew_people p where p.id = v_person and p.kind = 'roster';
        if v_worker is null or not public.hc_crew_person_ok(v_person, new.market)
           or coalesce((select pg_catalog.lower(pg_catalog.btrim(w.role)) from public.field_workers w where w.id = v_worker), '')
              not in ('team', 'manager')
           or exists (select 1 from public.field_time_off f where f.worker_id = v_worker and f.status = 'approved'
                      and new.plan_day between f.start_day and f.end_day) then
          continue;
        end if;
        -- What the person sees, row by row: a held row reads the held words.
        select pg_catalog.string_agg(case when public.hc_crew_hold_reason(t.x, new.market, new.plan_day) is not null then v_hold
                                          else t.x ->> 'words' end, E'\n' order by t.n),
               pg_catalog.bool_and(public.hc_crew_hold_reason(t.x, new.market, new.plan_day) is not null)
          into v_new, v_all_held
        from pg_catalog.jsonb_array_elements(new.tasks) with ordinality as t(x, n)
        where exists (select 1 from pg_catalog.jsonb_array_elements(t.x -> 'people') as e(x) where (e.x ->> 'person_id')::uuid = v_person);
        v_old := null;
        if old.approved_version > 0 then
          select pg_catalog.string_agg(case when public.hc_crew_hold_reason(t.x, old.market, old.plan_day) is not null then v_hold
                                            else t.x ->> 'words' end, E'\n' order by t.n) into v_old
          from pg_catalog.jsonb_array_elements(old.tasks) with ordinality as t(x, n)
          where exists (select 1 from pg_catalog.jsonb_array_elements(t.x -> 'people') as e(x) where (e.x ->> 'person_id')::uuid = v_person);
        end if;
        if v_new is not distinct from v_old then
          continue;
        end if;
        if v_new is null then
          v_title := 'Your ' || v_dw || ' changed';
          v_body := 'You are off the plan for ' || v_dw || '.';
        else
          v_title := 'Your ' || v_dw || case when v_old is null then '' else ' changed' end;
          v_body := case when v_all_held then 'Your ' || v_dw || ' plan is on hold. Sidd will confirm.' else v_new end;
        end if;
        -- 070's per-worker token query, word for word.
        select pg_catalog.jsonb_agg(distinct t.apns_token order by t.apns_token) into v_tokens
          from public.field_workers w
          join public.push_tokens t on pg_catalog.lower(pg_catalog.btrim(t.email)) = pg_catalog.lower(pg_catalog.btrim(w.email))
          where w.id = v_worker and w.active is true and pg_catalog.lower(pg_catalog.btrim(w.role)) in ('team', 'manager')
            and pg_catalog.lower(pg_catalog.btrim(w.email)) <> 'appreview@hamptonscoconuts.com'
            and nullif(pg_catalog.btrim(t.apns_token), '') is not null;
        if v_tokens is not null then
          perform public.hc_crew_queue(pg_catalog.md5('hc-crew-v1' || new.market || pg_catalog.to_char(new.plan_day, 'YYYY-MM-DD')
              || new.approved_version::text || v_person::text || 'crew_plan')::uuid,
            v_tokens, v_collapse, v_title, v_body, 'crew_plan', new.market, new.plan_day, false);
        end if;
      end loop;
    end if;
    -- The owner (mode practice or on): a new or replaced proposal waits, or
    -- the robot finds a held row on an approved day (not for facts Sidd
    -- already kept his plan over). Time-sensitive when a row is held.
    if new.status in ('approved', 'changed')
       and ((new.proposal is not null and (new.proposal ->> 'md5') is distinct from (old.proposal ->> 'md5'))
            or (v_held is not null and new.updated_by = 'robot' and not (coalesce(new.inputs_md5, '') = any (new.kept_md5)))) then
      v_sig := coalesce((select pg_catalog.string_agg((h.x ->> 'key') || '=' || (h.x ->> 'reason'), ',' order by (h.x ->> 'key') collate "C")
                         from pg_catalog.jsonb_array_elements(v_held) as h(x)), '');
      v_reason := v_held -> 0 ->> 'reason';
      if v_reason is not null then
        v_order := (v_held -> 0 ->> 'order_id')::uuid;
        v_client := coalesce(public.hc_crew_client(v_order), 'A job');
        v_body := v_dw || ': ' || v_client || case v_reason
            when 'cancelled' then ' was cancelled.'
            when 'moved' then ' moved to '
              || case when public.hc_crew_order_market(v_order) is distinct from new.market
                      then public.hc_crew_market_words(public.hc_crew_order_market(v_order))
                      else coalesce(public.hc_crew_day_words(public.hc_crew_job_day(v_order), new.market), 'another day') end || '.'
            else ' has a new address.' end
          || ' Crew see On hold until you choose.';
      else
        v_body := v_dw || ' crew plan changed' || coalesce(': ' || (new.proposal -> 'reasons' ->> 0), '.')
          || ' Use new plan or keep yours in HC App.';
      end if;
      -- 063's owner token query, as 070 uses it.
      select pg_catalog.jsonb_agg(distinct t.apns_token order by t.apns_token) into v_tokens
        from public.field_workers w
        join public.push_tokens t on pg_catalog.lower(pg_catalog.btrim(t.email)) = pg_catalog.lower(pg_catalog.btrim(w.email))
        where w.active is true and pg_catalog.lower(pg_catalog.btrim(w.role)) = 'owner'
          and pg_catalog.lower(pg_catalog.btrim(w.email)) <> 'appreview@hamptonscoconuts.com'
          and nullif(pg_catalog.btrim(t.apns_token), '') is not null;
      if v_tokens is not null then
        perform public.hc_crew_queue(pg_catalog.md5('hc-crew-v1' || new.market || pg_catalog.to_char(new.plan_day, 'YYYY-MM-DD')
            || new.approved_version::text || coalesce(new.proposal ->> 'md5', '') || v_sig || 'owner' || 'crew_change')::uuid,
          v_tokens, v_collapse, 'Crew plan changed', v_body, 'crew_change', new.market, new.plan_day, v_reason is not null);
      end if;
    end if;
  exception when others then
    raise warning using message = '073 crew plan banner was not queued (' || sqlstate || '): ' || sqlerrm;
  end;
  return null;
end
$function$;
create trigger crew_plan_days_notice after update on public.crew_plan_days
  for each row execute function public.hc_crew_notice();

-- ---------------------------------------------------------------------------
-- 6. Entry points for signed-in users (EXECUTE to authenticated; owner and
--    manager checks inside). Raised errors carry one plain sentence.
-- ---------------------------------------------------------------------------
-- 6a. The read (design 3.5).
create function public.hc_crew_plan_read(p_from date, p_to date)
returns jsonb language plpgsql stable security definer set search_path = '' as $function$
declare
  v_me public.field_workers := public.hc_crew_caller();
  s public.crew_plan_settings := public.hc_crew_settings();
  v_role text;
  v_market text;
  v_person uuid;
  v_can boolean;
  v_team boolean;
  v_days jsonb;
  v_people jsonb;
  v_today jsonb;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'Sign in first.';
  end if;
  if p_from is null or p_to is null or p_to < p_from then
    raise exception using errcode = '22023', message = 'Some details are not valid. Nothing changed.';
  end if;
  if p_to - p_from + 1 > 92 then
    raise exception using errcode = '22023', message = 'Pick 92 days or fewer.';
  end if;
  v_role := nullif(pg_catalog.lower(pg_catalog.btrim(v_me.role)), '');
  v_market := nullif(pg_catalog.lower(pg_catalog.btrim(v_me.market)), '');
  if v_me.id is null or public.hc_time_off_is_app_review(v_me.email) or v_me.id = any (s.never_schedule)
     or v_role is null or v_role not in ('owner', 'manager', 'team')
     or (v_role <> 'owner' and (v_market is null or v_market not in ('ny', 'vegas', 'miami', 'la')))
     or (v_role = 'owner' and not public.hc_crew_is_owner(v_me)) then
    return pg_catalog.jsonb_build_object('v', 1, 'code', 'none', 'mode', null, 'role', null, 'market', null, 'can_approve', false,
      'today', '{}'::jsonb, 'from', pg_catalog.to_char(p_from, 'YYYY-MM-DD'), 'to', pg_catalog.to_char(p_to, 'YYYY-MM-DD'),
      'days', '[]'::jsonb, 'people', '[]'::jsonb, 'sites', '[]'::jsonb, 'rules', '[]'::jsonb, 'jobs', '[]'::jsonb,
      'message', 'No crew plan for this login.');
  end if;
  if v_role = 'owner' then
    return pg_catalog.jsonb_build_object('v', 1, 'code', 'ok', 'mode', s.mode, 'role', 'owner', 'market', null, 'can_approve', true,
      'today', pg_catalog.jsonb_build_object('ny', pg_catalog.to_char(public.hc_crew_today('ny'), 'YYYY-MM-DD'),
        'vegas', pg_catalog.to_char(public.hc_crew_today('vegas'), 'YYYY-MM-DD'),
        'miami', pg_catalog.to_char(public.hc_crew_today('miami'), 'YYYY-MM-DD'),
        'la', pg_catalog.to_char(public.hc_crew_today('la'), 'YYYY-MM-DD')),
      'from', pg_catalog.to_char(p_from, 'YYYY-MM-DD'), 'to', pg_catalog.to_char(p_to, 'YYYY-MM-DD'),
      'days', coalesce((select pg_catalog.jsonb_agg(public.hc_crew_day_owner(d) order by d.plan_day, d.market collate "C")
                        from public.crew_plan_days d where d.plan_day between p_from and p_to), '[]'::jsonb),
      'people', coalesce((select pg_catalog.jsonb_agg(public.hc_crew_person_json(p, false) order by p.kind, p.rank, p.id)
                          from public.crew_people p), '[]'::jsonb),
      'sites', coalesce((select pg_catalog.jsonb_agg(public.hc_crew_site_json(x) order by x.market, x.kind, x.label, x.id)
                         from public.crew_sites x), '[]'::jsonb),
      'rules', coalesce((select pg_catalog.jsonb_agg(public.hc_crew_rule_json(r) order by r.market, r.key) from public.crew_rules r), '[]'::jsonb),
      'jobs', public.hc_crew_jobs_near(p_from, p_to),
      'message', null);
  end if;
  v_can := v_role = 'manager' and s.manager_can_approve;
  v_today := pg_catalog.jsonb_build_object(v_market, pg_catalog.to_char(public.hc_crew_today(v_market), 'YYYY-MM-DD'));
  if s.mode <> 'on' then
    return pg_catalog.jsonb_build_object('v', 1, 'code', 'off', 'mode', s.mode, 'role', v_role, 'market', v_market, 'can_approve', v_can,
      'today', v_today, 'from', pg_catalog.to_char(p_from, 'YYYY-MM-DD'), 'to', pg_catalog.to_char(p_to, 'YYYY-MM-DD'),
      'days', '[]'::jsonb, 'people', '[]'::jsonb, 'sites', '[]'::jsonb, 'rules', '[]'::jsonb, 'jobs', '[]'::jsonb,
      'message', 'The crew plan is not on yet.');
  end if;
  select p.id into v_person from public.crew_people p where p.worker_id = v_me.id;
  v_team := v_role = 'team';
  select coalesce(pg_catalog.jsonb_agg(x.j order by x.plan_day, x.market collate "C"), '[]'::jsonb) into v_days
  from (select d.plan_day, d.market, public.hc_crew_day_crew(d, v_person, v_team, v_can) as j
        from public.crew_plan_days d
        where d.market = v_market and d.plan_day between p_from and p_to
          and (d.status in ('approved', 'changed') or (v_can and d.status = 'draft'))) x
  where x.j is not null;
  select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('person_id', p.id,
           'name', public.hc_crew_person_name(p.id, false, false), 'kind', p.kind, 'me', p.id is not distinct from v_person)
           order by p.kind, p.rank, p.id), '[]'::jsonb) into v_people
  from public.crew_people p
  where exists (select 1 from public.crew_plan_days d cross join lateral pg_catalog.jsonb_array_elements(d.tasks) as t(x)
                cross join lateral pg_catalog.jsonb_array_elements(t.x -> 'people') as e(x)
                where d.market = v_market and d.plan_day between p_from and p_to
                  and (d.status in ('approved', 'changed') or (v_can and d.status = 'draft'))
                  and (e.x ->> 'person_id')::uuid = p.id
                  and (not v_team or exists (select 1 from pg_catalog.jsonb_array_elements(t.x -> 'people') as m(x)
                                             where (m.x ->> 'person_id')::uuid = v_person)));
  return pg_catalog.jsonb_build_object('v', 1, 'code', 'ok', 'mode', s.mode, 'role', v_role, 'market', v_market, 'can_approve', v_can,
    'today', v_today, 'from', pg_catalog.to_char(p_from, 'YYYY-MM-DD'), 'to', pg_catalog.to_char(p_to, 'YYYY-MM-DD'),
    'days', v_days, 'people', v_people, 'sites', '[]'::jsonb, 'rules', '[]'::jsonb, 'jobs', '[]'::jsonb, 'message', null);
end
$function$;

-- 6b. Approve days (design 3.5): zero-red days together; a red day only
--     alone and only with p_confirm_red.
create function public.hc_crew_day_approve(p_request_key uuid, p_days jsonb, p_confirm_red boolean)
returns jsonb language plpgsql volatile security definer set search_path = '' as $function$
declare
  v_me public.field_workers := public.hc_crew_caller();
  s public.crew_plan_settings := public.hc_crew_settings();
  v_owner boolean := public.hc_crew_is_owner(v_me);
  v_mgr text;
  v_items jsonb := '[]'::jsonb;
  v_e jsonb;
  v_market text;
  v_day date;
  v_ver integer;
  v_md5 text;
  v_prev jsonb;
  d public.crew_plan_days;
  v_code text;
  v_msg text;
  v_reds integer := 0;
  v_red_day public.crew_plan_days;
  v_result jsonb;
  v_out jsonb;
begin
  if not v_owner then
    v_mgr := public.hc_crew_manager_market(v_me);
    if v_mgr is null then
      raise exception using errcode = '42501', message = 'Only Sidd can do this.';
    end if;
  end if;
  if p_request_key is null or p_days is null or pg_catalog.jsonb_typeof(p_days) <> 'array'
     or pg_catalog.jsonb_array_length(p_days) not between 1 and 14 then
    perform public.hc_crew_bad(null);
  end if;
  for v_e in select e.x from pg_catalog.jsonb_array_elements(p_days) as e(x) loop
    if pg_catalog.jsonb_typeof(v_e) <> 'object' then perform public.hc_crew_bad(null); end if;
    v_market := public.hc_crew_j_enum(v_e -> 'market', array['ny', 'vegas', 'miami', 'la']);
    v_day := public.hc_crew_j_date(v_e -> 'day');
    v_ver := public.hc_crew_j_int(v_e -> 'expected_version', 0, 2147483647);
    if v_market is null or v_day is null or v_ver is null
       or exists (select 1 from pg_catalog.jsonb_array_elements(v_items) as i(x)
                  where i.x ->> 'market' = v_market and i.x ->> 'day' = pg_catalog.to_char(v_day, 'YYYY-MM-DD')) then
      perform public.hc_crew_bad(null);
    end if;
    v_items := v_items || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('market', v_market,
      'day', pg_catalog.to_char(v_day, 'YYYY-MM-DD'), 'expected_version', v_ver));
  end loop;
  if not v_owner and exists (select 1 from pg_catalog.jsonb_array_elements(v_items) as i(x) where i.x ->> 'market' <> v_mgr) then
    raise exception using errcode = '42501', message = 'You can only approve days in your own market.';
  end if;
  v_md5 := pg_catalog.md5(pg_catalog.jsonb_build_object('fn', 'approve', 'by', v_me.id, 'days', v_items,
    'confirm_red', coalesce(p_confirm_red, false))::text);
  for v_e in select i.x from pg_catalog.jsonb_array_elements(v_items) as i(x) order by i.x ->> 'market', i.x ->> 'day' loop
    perform public.hc_crew_lock('day:' || (v_e ->> 'market') || ':' || (v_e ->> 'day'));
  end loop;
  perform public.hc_crew_lock('key:' || p_request_key::text);
  v_prev := public.hc_crew_replay(p_request_key, v_md5);
  if v_prev is not null then
    return v_prev;
  end if;

  -- A manager approves only while the plan is on (his own read answers off
  -- before that).
  if s.mode = 'off' or (not v_owner and s.mode <> 'on') then
    v_code := 'off';
    v_msg := 'The crew plan is off. Nothing was saved.';
  else
    for v_e in select i.x from pg_catalog.jsonb_array_elements(v_items) with ordinality as i(x, n) order by i.n loop
      select * into d from public.crew_plan_days x where x.market = v_e ->> 'market' and x.plan_day = (v_e ->> 'day')::date for update;
      -- A red question only Sidd can see (owner_only) is never approved by a
      -- manager: he cannot read it.
      if found and not v_owner and d.status = 'draft' and exists (select 1 from pg_catalog.jsonb_array_elements(d.gaps) as g(x)
           where g.x ->> 'level' = 'red' and (g.x ->> 'owner_only')::boolean) then
        raise exception using errcode = '42501', message = 'Sidd must check this day first.';
      end if;
      if not found then
        v_code := coalesce(v_code, 'stale');
      elsif d.plan_day < public.hc_crew_today(d.market) then
        v_code := 'frozen';
      elsif d.version <> (v_e ->> 'expected_version')::integer then
        if v_code is distinct from 'frozen' then v_code := 'stale'; end if;
      elsif d.status = 'changed' then
        if v_code is null then
          v_code := 'needs_choice';
          v_msg := public.hc_crew_day_words(d.plan_day, d.market) || ' has a new plan waiting. Pick Use new plan or Keep mine first.';
        end if;
      elsif d.status = 'draft' and d.red_count > 0 then
        v_reds := v_reds + 1;
        v_red_day := d;
      end if;
    end loop;
    if v_code = 'frozen' then
      v_msg := 'That day is over. Nothing was saved.';
    elsif v_code = 'stale' then
      v_msg := 'This changed since you looked. Nothing was saved.';
    elsif v_code is null and v_reds > 0 and pg_catalog.jsonb_array_length(v_items) > 1 then
      v_code := 'needs_confirm';
      v_msg := 'Days with open questions approve one at a time. Nothing was saved.';
    elsif v_code is null and v_reds > 0 and not coalesce(p_confirm_red, false) then
      v_code := 'needs_confirm';
      v_msg := 'Approve with ' || v_red_day.red_count || case when v_red_day.red_count = 1 then ' open question?' else ' open questions?' end;
    end if;
    if v_code is null then
      perform pg_catalog.set_config('hc.crew_writer', 'owner', true);
      update public.crew_plan_days x
        set status = 'approved', approved_version = x.approved_version + 1, version = x.version + 1,
            approved_tasks_md5 = pg_catalog.md5(x.tasks::text), approved_at = public.hc_crew_now(), approved_by = v_me.id,
            updated_at = public.hc_crew_now(), updated_by = case when v_owner then 'owner' else 'manager' end
        where x.status = 'draft'
          and exists (select 1 from pg_catalog.jsonb_array_elements(v_items) as i(x)
                      where i.x ->> 'market' = x.market and (i.x ->> 'day')::date = x.plan_day);
      perform pg_catalog.set_config('hc.crew_writer', '', true);
      v_code := 'done';
      v_msg := case when pg_catalog.jsonb_array_length(v_items) = 1
                    then 'Approved ' || public.hc_crew_day_words((v_items -> 0 ->> 'day')::date, v_items -> 0 ->> 'market') || '.'
                    else 'Approved ' || pg_catalog.jsonb_array_length(v_items) || ' days.' end;
    end if;
  end if;
  select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('market', i.x ->> 'market', 'day', i.x ->> 'day',
           'status', x.status, 'version', x.version, 'approved_version', x.approved_version) order by i.n), '[]'::jsonb) into v_out
  from pg_catalog.jsonb_array_elements(v_items) with ordinality as i(x, n)
  left join public.crew_plan_days x on x.market = i.x ->> 'market' and x.plan_day = (i.x ->> 'day')::date;
  v_result := pg_catalog.jsonb_build_object('v', 1, 'code', v_code, 'message', v_msg, 'repeat', false, 'days', v_out);
  perform public.hc_crew_log(case when v_owner then 'owner' else 'manager' end, v_me.id,
    case when pg_catalog.jsonb_array_length(v_items) = 1 then v_items -> 0 ->> 'market' end,
    case when pg_catalog.jsonb_array_length(v_items) = 1 then (v_items -> 0 ->> 'day')::date end,
    'approve', p_request_key, v_md5, v_result, null, null);
  return v_result;
end
$function$;

-- 6c. Use new plan, keep mine, or mark a helper told (design 3.5).
create function public.hc_crew_day_choose(p_request_key uuid, p_market text, p_day date, p_choice text, p_person_id uuid,
  p_expected_version integer)
returns jsonb language plpgsql volatile security definer set search_path = '' as $function$
declare
  v_me public.field_workers := public.hc_crew_caller();
  s public.crew_plan_settings := public.hc_crew_settings();
  v_owner boolean := public.hc_crew_is_owner(v_me);
  v_mgr text;
  v_md5 text;
  v_prev jsonb;
  d public.crew_plan_days;
  v_found boolean;
  v_code text;
  v_msg text;
  v_before jsonb;
  v_result jsonb;
  v_tasks jsonb;
  v_gaps jsonb;
begin
  if not v_owner then
    v_mgr := public.hc_crew_manager_market(v_me);
    if v_mgr is null or p_choice = 'told' then
      raise exception using errcode = '42501', message = 'Only Sidd can do this.';
    end if;
    if p_market is distinct from v_mgr then
      raise exception using errcode = '42501', message = 'You can only approve days in your own market.';
    end if;
  end if;
  if p_request_key is null or p_market is null or p_market not in ('ny', 'vegas', 'miami', 'la') or p_day is null
     or p_choice is null or p_choice not in ('use_new', 'keep', 'told') or p_expected_version is null or p_expected_version < 0
     or (p_choice = 'told') = (p_person_id is null) then
    perform public.hc_crew_bad(null);
  end if;
  v_md5 := pg_catalog.md5(pg_catalog.jsonb_build_object('fn', 'choose', 'by', v_me.id, 'market', p_market, 'day', p_day,
    'choice', p_choice, 'person', p_person_id, 'expected_version', p_expected_version)::text);
  perform public.hc_crew_lock('day:' || p_market || ':' || pg_catalog.to_char(p_day, 'YYYY-MM-DD'));
  perform public.hc_crew_lock('key:' || p_request_key::text);
  v_prev := public.hc_crew_replay(p_request_key, v_md5);
  if v_prev is not null then
    return v_prev;
  end if;
  select * into d from public.crew_plan_days x where x.market = p_market and x.plan_day = p_day for update;
  v_found := found;
  v_before := public.hc_crew_day_brief(d);
  -- A manager never takes a proposal that carries a red question only Sidd
  -- can see.
  if v_found and not v_owner and p_choice = 'use_new' and d.status = 'changed'
     and exists (select 1 from pg_catalog.jsonb_array_elements(coalesce(d.proposal -> 'gaps', '[]'::jsonb)) as g(x)
                 where g.x ->> 'level' = 'red' and (g.x ->> 'owner_only')::boolean) then
    raise exception using errcode = '42501', message = 'Sidd must check this day first.';
  end if;
  if s.mode = 'off' or (not v_owner and s.mode <> 'on') then
    v_code := 'off';
    v_msg := 'The crew plan is off. Nothing was saved.';
  elsif not v_found then
    v_code := case when p_choice = 'told' then 'not_approved' else 'no_proposal' end;
  elsif p_choice <> 'told' and d.plan_day < public.hc_crew_today(d.market) then
    v_code := 'frozen';
    v_msg := 'That day is over. Nothing was saved.';
  elsif d.version <> p_expected_version then
    v_code := 'stale';
    v_msg := 'This changed since you looked. Nothing was saved.';
  elsif p_choice <> 'told' and (d.status <> 'changed' or d.proposal is null) then
    v_code := 'no_proposal';
  elsif p_choice = 'told' and d.status = 'draft' then
    v_code := 'not_approved';
  end if;
  if v_code = 'no_proposal' then
    v_msg := 'There is no new plan to choose.';
  elsif v_code = 'not_approved' then
    v_msg := 'Approve the day before marking anyone told.';
  end if;
  if v_code is null then
    if p_choice = 'use_new' then
      v_tasks := d.proposal -> 'tasks';
      v_gaps := coalesce(d.proposal -> 'gaps', '[]'::jsonb);
      perform pg_catalog.set_config('hc.crew_writer', 'owner', true);
      update public.crew_plan_days x
        set tasks = v_tasks, gaps = v_gaps, red_count = public.hc_crew_count(v_gaps, 'red'),
            amber_count = public.hc_crew_count(v_gaps, 'amber'), proposal = null, status = 'approved',
            approved_version = x.approved_version + 1, approved_tasks_md5 = pg_catalog.md5(v_tasks::text),
            approved_at = public.hc_crew_now(), approved_by = v_me.id, version = x.version + 1,
            updated_at = public.hc_crew_now(), updated_by = case when v_owner then 'owner' else 'manager' end
        where x.market = p_market and x.plan_day = p_day;
      perform pg_catalog.set_config('hc.crew_writer', '', true);
      v_msg := 'Using the new plan for ' || public.hc_crew_day_words(p_day, p_market) || '.';
    elsif p_choice = 'keep' then
      update public.crew_plan_days x
        set kept_md5 = case when (x.proposal ->> 'md5') is null or (x.proposal ->> 'md5') = any (x.kept_md5) then x.kept_md5
                            else x.kept_md5 || (x.proposal ->> 'md5') end,
            proposal = null, status = 'approved', version = x.version + 1,
            updated_at = public.hc_crew_now(), updated_by = case when v_owner then 'owner' else 'manager' end
        where x.market = p_market and x.plan_day = p_day;
      v_msg := 'Kept your plan for ' || public.hc_crew_day_words(p_day, p_market) || '.';
    else
      if not exists (select 1 from public.crew_people p where p.id = p_person_id and p.kind = 'helper')
         or not exists (select 1 from pg_catalog.jsonb_array_elements(d.tasks) as t(x)
                        cross join lateral pg_catalog.jsonb_array_elements(t.x -> 'people') as e(x)
                        where (e.x ->> 'person_id')::uuid = p_person_id) then
        perform public.hc_crew_bad('Only a helper on this approved day can be marked told.');
      end if;
      perform pg_catalog.set_config('hc.crew_writer', 'owner', true);
      update public.crew_plan_days x
        set helper_told = x.helper_told || pg_catalog.jsonb_build_object(p_person_id::text, x.approved_version),
            version = x.version + 1, updated_at = public.hc_crew_now(), updated_by = 'owner'
        where x.market = p_market and x.plan_day = p_day;
      perform pg_catalog.set_config('hc.crew_writer', '', true);
      v_msg := 'Marked ' || public.hc_crew_person_name(p_person_id, true, false) || ' told.';
    end if;
    v_code := 'done';
    select * into d from public.crew_plan_days x where x.market = p_market and x.plan_day = p_day;
  end if;
  v_result := pg_catalog.jsonb_build_object('v', 1, 'code', v_code, 'message', v_msg, 'repeat', false,
    'day', pg_catalog.jsonb_build_object('market', p_market, 'day', pg_catalog.to_char(p_day, 'YYYY-MM-DD'), 'status', d.status,
      'version', d.version, 'approved_version', d.approved_version, 'helper_told', d.helper_told));
  perform public.hc_crew_log(case when v_owner then 'owner' else 'manager' end, v_me.id, p_market, p_day, 'choose:' || p_choice,
    p_request_key, v_md5, v_result, v_before, public.hc_crew_day_brief(d));
  return v_result;
end
$function$;

-- The editable fields of one owner row (anything else is the server's).
create function public.hc_crew_owner_in(p jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $function$
declare
  v_people jsonb;
begin
  if p is null or pg_catalog.jsonb_typeof(p) <> 'object' then
    perform public.hc_crew_bad(null);
  end if;
  v_people := public.hc_crew_task_norm(pg_catalog.jsonb_build_object('people', coalesce(p -> 'people', '[]'::jsonb))) -> 'people';
  return pg_catalog.jsonb_build_object(
    'kind', public.hc_crew_j_enum(p -> 'kind', array['receive', 'move', 'prep', 'deliver', 'cart_drop', 'cart_pickup', 'on_site', 'other']),
    'order_id', public.hc_crew_j_uuid(p -> 'order_id'),
    'from_site', public.hc_crew_j_uuid(p -> 'from_site'),
    'to_site', public.hc_crew_j_uuid(p -> 'to_site'),
    'to_address', public.hc_crew_j_text(p -> 'to_address', 200),
    'boxes', public.hc_crew_j_int(p -> 'boxes', 0, 500),
    'coconuts', public.hc_crew_j_int(p -> 'coconuts', 0, 5000),
    'cars', public.hc_crew_j_int(p -> 'cars', 0, 6),
    'need', public.hc_crew_j_int(p -> 'need', 0, 8),
    'people', v_people,
    'start', public.hc_crew_j_hhmm(p -> 'start'),
    'end', public.hc_crew_j_hhmm(p -> 'end'),
    'when', public.hc_crew_j_enum(p -> 'when', array['after_drop', 'any_time']),
    'label', public.hc_crew_j_text(p -> 'label', 60));
end
$function$;

-- 6d. Owner edits of a day (design 3.5): the whole list the day should have.
create function public.hc_crew_day_save(p_request_key uuid, p_market text, p_day date, p_tasks jsonb, p_cancelled_keys text[],
  p_expected_version integer)
returns jsonb language plpgsql volatile security definer set search_path = '' as $function$
declare
  v_me public.field_workers := public.hc_crew_caller();
  s public.crew_plan_settings := public.hc_crew_settings();
  v_md5 text;
  v_prev jsonb;
  d public.crew_plan_days;
  v_found boolean;
  v_code text;
  v_msg text;
  v_before jsonb;
  v_result jsonb;
  v_stored jsonb;
  v_p jsonb;
  v_in jsonb;
  v_old jsonb;
  v_new jsonb;
  v_out jsonb := '[]'::jsonb;
  v_keys text[] := '{}';
  v_edited text[] := '{}';
  v_cancel text[];
  v_gaps jsonb;
  v_final jsonb;
  v_key text;
  v_busy_from text;
  v_busy_to text;
  v_edit_keys constant text[] := array['kind', 'order_id', 'from_site', 'to_site', 'to_address', 'boxes', 'coconuts', 'cars', 'need',
                                       'people', 'start', 'end', 'when', 'label'];
begin
  if not public.hc_crew_is_owner(v_me) then
    raise exception using errcode = '42501', message = 'Only Sidd can do this.';
  end if;
  if p_request_key is null or p_market is null or p_market not in ('ny', 'vegas', 'miami', 'la') or p_day is null
     or p_tasks is null or pg_catalog.jsonb_typeof(p_tasks) <> 'array' or pg_catalog.jsonb_array_length(p_tasks) > 40
     or p_expected_version is null or p_expected_version < 0 or pg_catalog.cardinality(coalesce(p_cancelled_keys, '{}')) > 100
     or exists (select 1 from pg_catalog.unnest(coalesce(p_cancelled_keys, '{}')) as c(k)
                where c.k is null or c.k ~ '^own:' or c.k !~ '^(receive|move|prep|deliver|extra_drop|extra_pickup|on_site):[0-9a-z:_-]{1,110}$') then
    perform public.hc_crew_bad(null);
  end if;
  v_md5 := pg_catalog.md5(pg_catalog.jsonb_build_object('fn', 'save', 'by', v_me.id, 'market', p_market, 'day', p_day, 'tasks', p_tasks,
    'cancelled', pg_catalog.to_jsonb(coalesce(p_cancelled_keys, '{}')), 'expected_version', p_expected_version)::text);
  perform public.hc_crew_lock('day:' || p_market || ':' || pg_catalog.to_char(p_day, 'YYYY-MM-DD'));
  perform public.hc_crew_lock('key:' || p_request_key::text);
  v_prev := public.hc_crew_replay(p_request_key, v_md5);
  if v_prev is not null then
    return v_prev;
  end if;
  select * into d from public.crew_plan_days x where x.market = p_market and x.plan_day = p_day for update;
  v_found := found;
  v_before := public.hc_crew_day_brief(d);
  if s.mode = 'off' then
    v_code := 'off';
    v_msg := 'The crew plan is off. Nothing was saved.';
  elsif p_day < public.hc_crew_today(p_market) then
    v_code := 'frozen';
    v_msg := 'That day is over. Nothing was saved.';
  elsif coalesce(d.version, 0) <> p_expected_version then
    v_code := 'stale';
    v_msg := 'This changed since you looked. Nothing was saved.';
  elsif v_found and d.status = 'changed' then
    v_code := 'needs_choice';
    v_msg := public.hc_crew_day_words(p_day, p_market) || ' has a new plan waiting. Pick Use new plan or Keep mine first.';
  end if;
  if v_code is null then
    v_stored := coalesce(d.tasks, '[]'::jsonb);
    for v_p in select e.x from pg_catalog.jsonb_array_elements(p_tasks) as e(x) loop
      v_in := public.hc_crew_owner_in(v_p);
      v_key := public.hc_crew_j_text(v_p -> 'key', 120);
      v_old := null;
      if v_key is null then
        v_busy_from := v_in ->> 'start';
        v_busy_to := case when v_in ->> 'start' is null then null
          else coalesce(v_in ->> 'end', public.hc_crew_hhmm(least(public.hc_crew_min(v_in ->> 'start') + 60, 1439))) end;
        v_new := pg_catalog.jsonb_build_object('key', 'own:' || pg_catalog.gen_random_uuid()::text, 'source', 'owner',
            'supply_id', null, 'busy_from', v_busy_from, 'busy_to', v_busy_to,
            'time_source', case when v_in ->> 'start' is null then 'none' else 'owner' end,
            'leave_by', null, 'drive_min', null, 'route_at', null, 'gaps', '[]'::jsonb, 'words', null, 'why', null)
          || v_in || pg_catalog.jsonb_build_object('cars', coalesce(v_in -> 'cars', '0'::jsonb), 'need', coalesce(v_in -> 'need', '1'::jsonb));
        if v_new ->> 'kind' is null then perform public.hc_crew_bad(null); end if;
      else
        v_old := null;
        select t.x into v_old from pg_catalog.jsonb_array_elements(v_stored) as t(x) where t.x ->> 'key' = v_key;
        if v_old is null then
          perform public.hc_crew_bad(null);
        end if;
        if v_key !~ '^own:' and (v_in ->> 'kind') is distinct from (v_old ->> 'kind') then
          perform public.hc_crew_bad(null);
        end if;
        if (select pg_catalog.jsonb_object_agg(k, v_in -> k) from pg_catalog.unnest(v_edit_keys) as k)
           = (select pg_catalog.jsonb_object_agg(k, coalesce(v_old -> k, 'null'::jsonb)) from pg_catalog.unnest(v_edit_keys) as k) then
          v_new := v_old;
        else
          v_new := v_old || v_in || pg_catalog.jsonb_build_object('source', 'owner', 'gaps', '[]'::jsonb);
          if (v_in ->> 'start') is distinct from (v_old ->> 'start') or (v_in ->> 'end') is distinct from (v_old ->> 'end') then
            if v_in ->> 'start' is null then
              v_new := v_new || pg_catalog.jsonb_build_object('busy_from', null, 'busy_to', null, 'time_source', 'none');
            elsif v_old ->> 'kind' = 'deliver' and v_old ->> 'leave_by' is not null and v_old ->> 'busy_to' is not null
                  and (v_in ->> 'end') is not distinct from (v_old ->> 'end') then
              v_new := v_new || pg_catalog.jsonb_build_object('busy_from', v_in ->> 'start', 'time_source', 'owner');
            else
              v_new := v_new || pg_catalog.jsonb_build_object('busy_from', v_in ->> 'start',
                'busy_to', coalesce(v_in ->> 'end', public.hc_crew_hhmm(least(public.hc_crew_min(v_in ->> 'start') + 60, 1439))),
                'time_source', 'owner');
            end if;
          end if;
          v_edited := v_edited || v_key;
        end if;
      end if;
      v_new := public.hc_crew_task_norm(v_new);
      perform public.hc_crew_task_check(v_new, p_market, false);
      -- A delivery for a job goes to the job's own Navigate address (its
      -- delivery notes, else venue), so the crew words, the hold check and
      -- the leave-by alarm always agree. A new or changed address on such a
      -- row must equal it; an untouched one is kept (and reads held when the
      -- job's address moved, until Sidd picks the new plan).
      if v_new ->> 'kind' = 'deliver' and (v_new ->> 'order_id') is not null
         and (v_old is null or (v_new ->> 'to_address') is distinct from (v_old ->> 'to_address')
              or (v_new ->> 'order_id') is distinct from (v_old ->> 'order_id') or (v_new ->> 'kind') is distinct from (v_old ->> 'kind'))
         and (v_new ->> 'to_address') is distinct from public.hc_crew_nav((v_new ->> 'order_id')::uuid) then
        perform public.hc_crew_bad('Change the address in the job''s delivery notes.');
      end if;
      if (v_new ->> 'key') = any (v_keys) then
        perform public.hc_crew_bad(null);
      end if;
      v_keys := v_keys || (v_new ->> 'key');
      v_out := v_out || pg_catalog.jsonb_build_array(v_new);
    end loop;
    if exists (select 1 from pg_catalog.jsonb_array_elements(v_stored) as t(x)
               where not ((t.x ->> 'key') = any (v_keys)) and (t.x ->> 'key') !~ '^own:'
                 and not ((t.x ->> 'key') = any (coalesce(p_cancelled_keys, '{}')))) then
      perform public.hc_crew_bad('A removed robot row must be listed in cancelled keys.');
    end if;
    if exists (select 1 from pg_catalog.unnest(coalesce(p_cancelled_keys, '{}')) as c(k) where c.k = any (v_keys)) then
      perform public.hc_crew_bad(null);
    end if;
    select coalesce(pg_catalog.array_agg(distinct c.k order by c.k), '{}') into v_cancel
    from pg_catalog.unnest(coalesce(d.cancelled_keys, '{}') || coalesce(p_cancelled_keys, '{}')) as c(k);
    v_final := public.hc_crew_finish(v_out, p_market, p_day);
    select coalesce(pg_catalog.jsonb_agg(g.x order by g.n), '[]'::jsonb) into v_gaps
    from pg_catalog.jsonb_array_elements(coalesce(d.gaps, '[]'::jsonb)) with ordinality as g(x, n)
    where (g.x ->> 'task_key') is null or ((g.x ->> 'task_key') = any (v_keys) and not ((g.x ->> 'task_key') = any (v_edited)));
    if not v_found then
      insert into public.crew_plan_days (market, plan_day, status, tasks, cancelled_keys, gaps, red_count, amber_count, version,
        updated_at, updated_by)
      values (p_market, p_day, 'draft', v_final, v_cancel, v_gaps, public.hc_crew_count(v_gaps, 'red'),
        public.hc_crew_count(v_gaps, 'amber'), 1, public.hc_crew_now(), 'owner');
      v_msg := 'Saved ' || public.hc_crew_day_words(p_day, p_market) || '.';
    elsif d.status = 'draft' then
      update public.crew_plan_days x
        set tasks = v_final, cancelled_keys = v_cancel, gaps = v_gaps, red_count = public.hc_crew_count(v_gaps, 'red'),
            amber_count = public.hc_crew_count(v_gaps, 'amber'), version = x.version + 1, updated_at = public.hc_crew_now(),
            updated_by = 'owner'
        where x.market = p_market and x.plan_day = p_day;
      v_msg := 'Saved ' || public.hc_crew_day_words(p_day, p_market) || '.';
    else
      perform pg_catalog.set_config('hc.crew_writer', 'owner', true);
      update public.crew_plan_days x
        set tasks = v_final, cancelled_keys = v_cancel, gaps = v_gaps, red_count = public.hc_crew_count(v_gaps, 'red'),
            amber_count = public.hc_crew_count(v_gaps, 'amber'), version = x.version + 1,
            approved_version = x.approved_version + 1, approved_tasks_md5 = pg_catalog.md5(v_final::text),
            approved_at = public.hc_crew_now(), approved_by = v_me.id, updated_at = public.hc_crew_now(), updated_by = 'owner'
        where x.market = p_market and x.plan_day = p_day;
      perform pg_catalog.set_config('hc.crew_writer', '', true);
      v_msg := 'Saved and sent ' || public.hc_crew_day_words(p_day, p_market) || '.';
    end if;
    v_code := 'done';
    select * into d from public.crew_plan_days x where x.market = p_market and x.plan_day = p_day;
  end if;
  v_result := pg_catalog.jsonb_build_object('v', 1, 'code', v_code, 'message', v_msg, 'repeat', false,
    'day', pg_catalog.jsonb_build_object('market', p_market, 'day', pg_catalog.to_char(p_day, 'YYYY-MM-DD'), 'status', d.status,
      'version', d.version, 'approved_version', d.approved_version, 'red_count', d.red_count, 'amber_count', d.amber_count,
      'tasks', case when d.market is null then '[]'::jsonb else coalesce((select pg_catalog.jsonb_agg(
        public.hc_crew_task_owner(t.x, p_market, p_day) order by t.n) from pg_catalog.jsonb_array_elements(d.tasks) with ordinality as t(x, n)),
        '[]'::jsonb) end));
  perform public.hc_crew_log('owner', v_me.id, p_market, p_day, 'save', p_request_key, v_md5, v_result, v_before, public.hc_crew_day_brief(d));
  return v_result;
end
$function$;

-- 6e. Setup (design 3.5): places, people, rules and job cards. Works in
--     every mode (Sidd sets up while the plan is off).
create function public.hc_crew_setup_save(p_request_key uuid, p_kind text, p_row jsonb, p_expected_version integer)
returns jsonb language plpgsql volatile security definer set search_path = '' as $function$
declare
  v_me public.field_workers := public.hc_crew_caller();
  s public.crew_plan_settings := public.hc_crew_settings();
  v_md5 text;
  v_prev jsonb;
  v_code text := 'done';
  v_msg text := 'Saved.';
  v_row jsonb;
  v_result jsonb;
  v_before jsonb;
  v_id uuid;
  v_site public.crew_sites;
  v_person public.crew_people;
  v_rule public.crew_rules;
  v_job public.crew_jobs;
  v_w public.field_workers;
  v_found boolean;
  v_market text;
  v_kind text;
  v_label text;
  v_address text;
  v_geo text;
  v_name text;
  v_auto text;
  v_key text;
  v_value numeric;
  v_order public.orders;
  v_extras jsonb;
  v_onsite jsonb;
  v_text_bad constant text := 'Some words are not allowed: no @, $, phone numbers, long numbers or links.';
begin
  if not public.hc_crew_is_owner(v_me) then
    raise exception using errcode = '42501', message = 'Only Sidd can do this.';
  end if;
  if p_request_key is null or p_kind is null or p_kind not in ('site', 'person', 'rule', 'job') or p_row is null
     or pg_catalog.jsonb_typeof(p_row) <> 'object' or p_expected_version is null or p_expected_version < 0 then
    perform public.hc_crew_bad(null);
  end if;
  v_md5 := pg_catalog.md5(pg_catalog.jsonb_build_object('fn', 'setup', 'by', v_me.id, 'kind', p_kind, 'row', p_row,
    'expected_version', p_expected_version)::text);
  perform public.hc_crew_lock('setup:' || p_kind);
  perform public.hc_crew_lock('key:' || p_request_key::text);
  v_prev := public.hc_crew_replay(p_request_key, v_md5);
  if v_prev is not null then
    return v_prev;
  end if;

  if p_kind = 'site' then
    v_id := public.hc_crew_j_uuid(p_row -> 'id');
    if v_id is not null then
      select * into v_site from public.crew_sites x where x.id = v_id for update;
      if not found then perform public.hc_crew_bad(null); end if;
      v_before := public.hc_crew_site_json(v_site);
    end if;
    v_market := public.hc_crew_j_enum(p_row -> 'market', array['ny', 'vegas', 'miami', 'la']);
    v_kind := public.hc_crew_j_enum(p_row -> 'kind', array['base', 'cold_storage', 'other']);
    v_label := public.hc_crew_j_text(p_row -> 'label', 40);
    -- On an update a key that is left out keeps its value; only a JSON null
    -- clears it (address, hold_nights, opens_at and closes_at).
    v_address := case when v_id is not null and not (p_row ? 'address') then v_site.address
                      else public.hc_crew_j_text(p_row -> 'address', 200) end;
    if v_market is null or v_kind is null or v_label is null then perform public.hc_crew_bad(null); end if;
    if not public.hc_crew_text_ok(v_label, 40) or (v_address is not null and not public.hc_crew_text_ok(v_address, 200)) then
      perform public.hc_crew_bad(v_text_bad);
    end if;
    -- A planned market keeps its base: the only active base of a market
    -- whose planned rule is 1 is never switched off, moved to another market
    -- or turned into another kind of place.
    if v_id is not null and v_site.kind = 'base' and v_site.active
       and coalesce((select r.value from public.crew_rules r where r.market = v_site.market and r.key = 'planned'), 0) = 1
       and (not coalesce(public.hc_crew_j_bool(p_row -> 'active'), v_site.active) or v_kind <> 'base' or v_market <> v_site.market) then
      perform public.hc_crew_bad(public.hc_crew_market_words(v_site.market) || ' is planned, so its base stays active. Turn planning off first.');
    end if;
    if coalesce(public.hc_crew_j_bool(p_row -> 'active'), true)
       and exists (select 1 from public.crew_sites x where x.market = v_market and x.kind = v_kind and x.active
                     and x.id is distinct from v_id and v_kind in ('base', 'cold_storage')) then
      perform public.hc_crew_bad(public.hc_crew_market_words(v_market) || ' already has an active '
        || case when v_kind = 'base' then 'base' else 'cold storage' end || '.');
    end if;
    v_geo := public.hc_crew_j_enum(p_row -> 'geo_status', array['pending', 'found', 'failed', 'confirmed']);
    if v_id is null then
      if p_expected_version <> 0 then
        v_code := 'stale';
      else
        if v_geo is not null and v_geo <> 'pending' then perform public.hc_crew_bad(null); end if;
        insert into public.crew_sites (market, kind, label, address, geo_status, fence_m, hold_nights, hold_confirmed, can_prep,
          opens_at, closes_at, active, version, updated_at, updated_by)
        values (v_market, v_kind, v_label, v_address, 'pending', coalesce(public.hc_crew_j_int(p_row -> 'fence_m', 50, 1000), 150),
          public.hc_crew_j_int(p_row -> 'hold_nights', 0, 14), coalesce(public.hc_crew_j_bool(p_row -> 'hold_confirmed'), false),
          coalesce(public.hc_crew_j_enum(p_row -> 'can_prep', array['yes', 'no', 'unknown']), 'unknown'),
          public.hc_crew_j_hhmm(p_row -> 'opens_at')::time, public.hc_crew_j_hhmm(p_row -> 'closes_at')::time,
          coalesce(public.hc_crew_j_bool(p_row -> 'active'), true), 1, public.hc_crew_now(), 'owner')
        returning * into v_site;
      end if;
    elsif v_site.version <> p_expected_version then
      v_code := 'stale';
    else
      -- lat and lng are never taken from the owner; a changed address
      -- starts geocoding again; only a found result may be confirmed.
      if v_address is distinct from v_site.address then
        v_geo := 'pending';
      elsif v_geo is null or v_geo = v_site.geo_status then
        v_geo := v_site.geo_status;
      elsif not (v_geo = 'confirmed' and v_site.geo_status = 'found') then
        perform public.hc_crew_bad(null);
      end if;
      update public.crew_sites x
        set market = v_market, kind = v_kind, label = v_label, address = v_address,
            lat = case when v_geo = 'pending' then null else x.lat end, lng = case when v_geo = 'pending' then null else x.lng end,
            geo_status = v_geo, fence_m = coalesce(public.hc_crew_j_int(p_row -> 'fence_m', 50, 1000), x.fence_m),
            hold_nights = case when p_row ? 'hold_nights' then public.hc_crew_j_int(p_row -> 'hold_nights', 0, 14) else x.hold_nights end,
            -- A changed hold is always saved unconfirmed; Confirm is its own tap.
            hold_confirmed = case when p_row ? 'hold_nights' and public.hc_crew_j_int(p_row -> 'hold_nights', 0, 14) is distinct from x.hold_nights then false
                                  else coalesce(public.hc_crew_j_bool(p_row -> 'hold_confirmed'), x.hold_confirmed) end,
            can_prep = coalesce(public.hc_crew_j_enum(p_row -> 'can_prep', array['yes', 'no', 'unknown']), x.can_prep),
            opens_at = case when p_row ? 'opens_at' then public.hc_crew_j_hhmm(p_row -> 'opens_at')::time else x.opens_at end,
            closes_at = case when p_row ? 'closes_at' then public.hc_crew_j_hhmm(p_row -> 'closes_at')::time else x.closes_at end,
            active = coalesce(public.hc_crew_j_bool(p_row -> 'active'), x.active), version = x.version + 1,
            updated_at = public.hc_crew_now(), updated_by = 'owner'
        where x.id = v_id
        returning * into v_site;
    end if;
    v_row := public.hc_crew_site_json(v_site);

  elsif p_kind = 'person' then
    v_id := public.hc_crew_j_uuid(p_row -> 'id');
    if v_id is not null then
      select * into v_person from public.crew_people x where x.id = v_id for update;
      if not found then perform public.hc_crew_bad(null); end if;
      v_before := public.hc_crew_person_json(v_person, false);
    end if;
    v_kind := public.hc_crew_j_enum(p_row -> 'kind', array['roster', 'helper']);
    v_auto := public.hc_crew_j_enum(p_row -> 'auto_pick', array['yes', 'ask', 'no']);
    if v_kind is null or v_auto is null or (v_id is not null and v_kind <> v_person.kind) then
      perform public.hc_crew_bad(null);
    end if;
    if v_kind = 'roster' then
      select * into v_w from public.field_workers w where w.id = public.hc_crew_j_uuid(p_row -> 'worker_id');
      if v_w.id is null or (v_id is not null and v_w.id <> v_person.worker_id) then
        perform public.hc_crew_bad(null);
      end if;
      v_name := public.hc_time_off_name(v_w.id, false);
      if public.hc_time_off_is_app_review(v_w.email) then
        perform public.hc_crew_bad('The App Review login can never be on the crew plan.');
      end if;
      if v_w.id = any (s.never_schedule) then
        perform public.hc_crew_bad(v_name || ' can never be on the crew plan.');
      end if;
      if v_w.active is not true and coalesce(public.hc_crew_j_bool(p_row -> 'active'), true) then
        perform public.hc_crew_bad(v_name || ' is not active.');
      end if;
      if v_w.auth_user_id is null then
        perform public.hc_crew_bad(v_name || ' has no HC Field login.');
      end if;
      if v_auto = 'ask' or pg_catalog.lower(pg_catalog.btrim(v_w.role)) not in ('owner', 'manager', 'team') then
        perform public.hc_crew_bad(null);
      end if;
      -- The owner's own row is never auto-picked.
      if pg_catalog.lower(pg_catalog.btrim(v_w.role)) = 'owner' then
        v_auto := 'no';
      end if;
    else
      v_name := public.hc_crew_j_text(p_row -> 'helper_name', 40);
      if v_name is null or v_name !~ '^[A-Z][A-Za-z''-]{0,19}$' or not public.hc_crew_text_ok(v_name, 20) then
        perform public.hc_crew_bad('A helper is one first name, like Cy.');
      end if;
      if v_auto = 'yes' or public.hc_crew_j_enum(p_row -> 'helper_market', array['ny', 'vegas', 'miami', 'la']) is null then
        perform public.hc_crew_bad(null);
      end if;
      if exists (select 1 from public.crew_people x where x.kind = 'helper' and pg_catalog.lower(x.helper_name) = pg_catalog.lower(v_name)
                   and x.helper_market = p_row ->> 'helper_market' and x.id is distinct from v_id) then
        perform public.hc_crew_bad(null);
      end if;
    end if;
    if v_id is null then
      if p_expected_version <> 0 then
        v_code := 'stale';
      else
        if v_kind = 'roster' and exists (select 1 from public.crew_people x where x.worker_id = v_w.id) then
          perform public.hc_crew_bad(null);
        end if;
        insert into public.crew_people (kind, worker_id, helper_name, helper_market, auto_pick, drives, rank, active, version,
          updated_at, updated_by)
        values (v_kind, case when v_kind = 'roster' then v_w.id end, case when v_kind = 'helper' then v_name end,
          case when v_kind = 'helper' then p_row ->> 'helper_market' end, v_auto,
          coalesce(public.hc_crew_j_enum(p_row -> 'drives', array['yes', 'no', 'unknown']), 'unknown'),
          coalesce(public.hc_crew_j_int(p_row -> 'rank', 0, 1000), 100), coalesce(public.hc_crew_j_bool(p_row -> 'active'), true),
          1, public.hc_crew_now(), 'owner')
        returning * into v_person;
      end if;
    elsif v_person.version <> p_expected_version then
      v_code := 'stale';
    else
      update public.crew_people x
        set helper_name = case when v_kind = 'helper' then v_name end,
            helper_market = case when v_kind = 'helper' then p_row ->> 'helper_market' end,
            auto_pick = v_auto, drives = coalesce(public.hc_crew_j_enum(p_row -> 'drives', array['yes', 'no', 'unknown']), x.drives),
            rank = coalesce(public.hc_crew_j_int(p_row -> 'rank', 0, 1000), x.rank),
            active = coalesce(public.hc_crew_j_bool(p_row -> 'active'), x.active), version = x.version + 1,
            updated_at = public.hc_crew_now(), updated_by = 'owner'
        where x.id = v_id
        returning * into v_person;
    end if;
    -- The setup row is the owner person view plus id and helper_name
    -- (reply-shapes 2.7: only this reply carries them).
    v_row := public.hc_crew_person_json(v_person, false)
      || pg_catalog.jsonb_build_object('id', v_person.id, 'helper_name', v_person.helper_name);

  elsif p_kind = 'rule' then
    v_market := public.hc_crew_j_enum(p_row -> 'market', array['ny', 'vegas', 'miami', 'la']);
    v_key := public.hc_crew_j_enum(p_row -> 'key', array['planned', 'boxes_per_car', 'two_people_over', 'receive_people',
      'load_minutes', 'unload_minutes', 'earliest_start_min', 'max_span_hours']);
    if v_market is null or v_key is null or pg_catalog.jsonb_typeof(p_row -> 'value') is distinct from 'number' then
      perform public.hc_crew_bad(null);
    end if;
    v_value := (p_row ->> 'value')::numeric;
    if v_value <> pg_catalog.trunc(v_value) or v_value < (case v_key when 'boxes_per_car' then 1 when 'max_span_hours' then 1 else 0 end)
       or v_value > (case v_key when 'planned' then 1 when 'boxes_per_car' then 100 when 'two_people_over' then 500
                               when 'receive_people' then 8 when 'load_minutes' then 240 when 'unload_minutes' then 240
                               when 'earliest_start_min' then 1439 else 24 end) then
      perform public.hc_crew_bad(null);
    end if;
    if v_key = 'planned' and v_value = 1 and not exists (select 1 from public.crew_sites x where x.market = v_market
         and x.kind = 'base' and x.active and x.geo_status = 'confirmed' and x.lat is not null) then
      perform public.hc_crew_bad('Add a base with confirmed coordinates for ' || public.hc_crew_market_words(v_market) || ' first.');
    end if;
    select * into v_rule from public.crew_rules x where x.market = v_market and x.key = v_key for update;
    v_found := found;
    if v_found then
      v_before := public.hc_crew_rule_json(v_rule);
    end if;
    if coalesce(v_rule.version, 0) <> p_expected_version then
      v_code := 'stale';
    elsif not v_found then
      insert into public.crew_rules (market, key, value, confirmed, version, updated_at, updated_by)
      values (v_market, v_key, v_value, coalesce(public.hc_crew_j_bool(p_row -> 'confirmed'), false), 1, public.hc_crew_now(), 'owner')
      returning * into v_rule;
    else
      update public.crew_rules x
        set value = v_value, confirmed = coalesce(public.hc_crew_j_bool(p_row -> 'confirmed'), x.confirmed), version = x.version + 1,
            updated_at = public.hc_crew_now(), updated_by = 'owner'
        where x.market = v_market and x.key = v_key
        returning * into v_rule;
    end if;
    v_row := public.hc_crew_rule_json(v_rule);

  else
    v_id := public.hc_crew_j_uuid(p_row -> 'order_id');
    select * into v_order from public.orders o where o.id = v_id;
    if v_id is null or v_order.id is null then
      perform public.hc_crew_bad('That job is not in the calendar.');
    end if;
    if v_order.parent_order_id is not null then
      perform public.hc_crew_bad('Set the job card on day 1 of this job.');
    end if;
    v_market := public.hc_crew_order_market(v_id);
    v_extras := public.hc_crew_extras_ok(coalesce(p_row -> 'extras', '[]'::jsonb), v_market);
    v_onsite := public.hc_crew_onsite_ok(coalesce(p_row -> 'on_site', '[]'::jsonb));
    select * into v_job from public.crew_jobs x where x.order_id = v_id for update;
    v_found := found;
    if v_found then
      v_before := public.hc_crew_job_json(v_job);
    end if;
    if coalesce(v_job.version, 0) <> p_expected_version then
      v_code := 'stale';
    elsif not v_found then
      insert into public.crew_jobs (order_id, stage, prep, branding, crew_start, people_min, extras, on_site, version, updated_at, updated_by)
      values (v_id, coalesce(public.hc_crew_j_enum(p_row -> 'stage', array['auto', 'always', 'never']), 'auto'),
        coalesce(public.hc_crew_j_enum(p_row -> 'prep', array['auto', 'skip', 'base', 'staging']), 'auto'),
        coalesce(public.hc_crew_j_enum(p_row -> 'branding', array['auto', 'yes', 'no']), 'auto'),
        public.hc_crew_j_hhmm(p_row -> 'crew_start')::time, public.hc_crew_j_int(p_row -> 'people_min', 1, 6),
        v_extras, v_onsite, 1, public.hc_crew_now(), 'owner')
      returning * into v_job;
    else
      update public.crew_jobs x
        set stage = coalesce(public.hc_crew_j_enum(p_row -> 'stage', array['auto', 'always', 'never']), x.stage),
            prep = coalesce(public.hc_crew_j_enum(p_row -> 'prep', array['auto', 'skip', 'base', 'staging']), x.prep),
            branding = coalesce(public.hc_crew_j_enum(p_row -> 'branding', array['auto', 'yes', 'no']), x.branding),
            crew_start = public.hc_crew_j_hhmm(p_row -> 'crew_start')::time, people_min = public.hc_crew_j_int(p_row -> 'people_min', 1, 6),
            extras = v_extras, on_site = v_onsite, version = x.version + 1, updated_at = public.hc_crew_now(), updated_by = 'owner'
        where x.order_id = v_id
        returning * into v_job;
    end if;
    v_row := public.hc_crew_job_json(v_job);
  end if;

  if v_code = 'stale' then
    v_msg := 'This changed since you looked. Nothing was saved.';
  end if;
  v_result := pg_catalog.jsonb_build_object('v', 1, 'code', v_code, 'message', v_msg, 'repeat', false, 'kind', p_kind,
    'row', case when v_row ? 'market' and v_row ->> 'market' is null and p_kind = 'site' then null else v_row end);
  perform public.hc_crew_log('owner', v_me.id, null, null, 'setup:' || p_kind, p_request_key, v_md5, v_result, v_before,
    case when v_code = 'done' then v_row end);
  return v_result;
end
$function$;

-- ---------------------------------------------------------------------------
-- 7. Entry points for the robot (EXECUTE to service_role only).
-- ---------------------------------------------------------------------------
create function public.hc_crew_robot_gate()
returns void language plpgsql stable security definer set search_path = '' as $function$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception using errcode = '42501', message = 'Only the crew plan robot can do this.';
  end if;
end
$function$;

-- 7a. One read of what the robot needs and cannot read itself (070 revokes
--     the service key on field_time_off, so this runs as definer).
create function public.hc_crew_plan_inputs(p_from date, p_to date)
returns jsonb language plpgsql stable security definer set search_path = '' as $function$
declare
  s public.crew_plan_settings := public.hc_crew_settings();
  v_today jsonb;
begin
  perform public.hc_crew_robot_gate();
  if p_from is null or p_to is null or p_to < p_from then
    perform public.hc_crew_bad(null);
  end if;
  if p_to - p_from + 1 > 92 then
    perform public.hc_crew_bad('Pick 92 days or fewer.');
  end if;
  v_today := pg_catalog.jsonb_build_object('ny', pg_catalog.to_char(public.hc_crew_today('ny'), 'YYYY-MM-DD'),
    'vegas', pg_catalog.to_char(public.hc_crew_today('vegas'), 'YYYY-MM-DD'),
    'miami', pg_catalog.to_char(public.hc_crew_today('miami'), 'YYYY-MM-DD'),
    'la', pg_catalog.to_char(public.hc_crew_today('la'), 'YYYY-MM-DD'));
  if s.mode = 'off' then
    return pg_catalog.jsonb_build_object('v', 1, 'code', 'off', 'mode', s.mode, 'notify', s.notify,
      'manager_can_approve', s.manager_can_approve, 'never_schedule', '[]'::jsonb, 'settings_version', s.version,
      'today', v_today, 'from', pg_catalog.to_char(p_from, 'YYYY-MM-DD'), 'to', pg_catalog.to_char(p_to, 'YYYY-MM-DD'),
      'rules', '[]'::jsonb, 'sites', '[]'::jsonb, 'people', '[]'::jsonb, 'jobs', '[]'::jsonb, 'days', '[]'::jsonb,
      'time_off', '[]'::jsonb, 'message', 'The crew plan is off.');
  end if;
  return pg_catalog.jsonb_build_object('v', 1, 'code', 'ok', 'mode', s.mode, 'notify', s.notify,
    'manager_can_approve', s.manager_can_approve, 'never_schedule', pg_catalog.to_jsonb(s.never_schedule), 'settings_version', s.version,
    'today', v_today, 'from', pg_catalog.to_char(p_from, 'YYYY-MM-DD'), 'to', pg_catalog.to_char(p_to, 'YYYY-MM-DD'),
    'rules', coalesce((select pg_catalog.jsonb_agg(public.hc_crew_rule_json(r) order by r.market, r.key) from public.crew_rules r), '[]'::jsonb),
    'sites', coalesce((select pg_catalog.jsonb_agg(public.hc_crew_site_json(x) order by x.market, x.kind, x.label, x.id)
                       from public.crew_sites x), '[]'::jsonb),
    'people', coalesce((select pg_catalog.jsonb_agg(public.hc_crew_person_json(p, true) order by p.kind, p.rank, p.id)
                        from public.crew_people p), '[]'::jsonb),
    'jobs', public.hc_crew_jobs_near(p_from, p_to),
    'days', coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('market', d.market,
        'day', pg_catalog.to_char(d.plan_day, 'YYYY-MM-DD'), 'status', d.status, 'version', d.version, 'inputs_md5', d.inputs_md5,
        'approved_version', d.approved_version, 'approved_tasks_md5', d.approved_tasks_md5,
        'cancelled_keys', pg_catalog.to_jsonb(d.cancelled_keys), 'kept_md5', pg_catalog.to_jsonb(d.kept_md5),
        'owner_tasks', coalesce((select pg_catalog.jsonb_agg(t.x order by t.n) from pg_catalog.jsonb_array_elements(d.tasks)
                                 with ordinality as t(x, n) where t.x ->> 'source' = 'owner'), '[]'::jsonb),
        'approved_tasks', case when d.status in ('approved', 'changed') then d.tasks else '[]'::jsonb end,
        'proposal_md5', d.proposal ->> 'md5',
        -- The whole stored day (PUT-11, robot only): the robot keeps its
        -- drive times and failed route tries on its own draft rows, and the
        -- owner nudges, digest counts and practice scorecard read them.
        'tasks', d.tasks, 'gaps', d.gaps, 'red_count', d.red_count, 'amber_count', d.amber_count,
        'proposal', d.proposal) order by d.plan_day, d.market collate "C")
      from public.crew_plan_days d where d.plan_day between p_from and p_to), '[]'::jsonb),
    'time_off', coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('worker_id', f.worker_id,
        'start_day', pg_catalog.to_char(f.start_day, 'YYYY-MM-DD'), 'end_day', pg_catalog.to_char(f.end_day, 'YYYY-MM-DD'),
        'status', f.status) order by f.start_day, f.worker_id, f.id)
      from public.field_time_off f where f.status in ('approved', 'pending') and f.end_day >= p_from and f.start_day <= p_to), '[]'::jsonb),
    'message', null);
end
$function$;

-- 7b. The only robot write (design 4.5).
create function public.hc_crew_plan_put(p_request_key uuid, p_market text, p_day date, p_inputs_md5 text, p_expected_version integer,
  p_tasks jsonb, p_gaps jsonb, p_reasons text[])
returns jsonb language plpgsql volatile security definer set search_path = '' as $function$
declare
  s public.crew_plan_settings := public.hc_crew_settings();
  d public.crew_plan_days;
  v_found boolean;
  v_md5 text;
  v_prev jsonb;
  v_robot jsonb;
  v_base jsonb;
  v_owner_keys text[];
  v_final jsonb;
  v_keys text[];
  v_gaps jsonb;
  v_code text;
  v_msg text;
  v_before jsonb;
  v_result jsonb;
  v_reason text;
begin
  perform public.hc_crew_robot_gate();
  if p_request_key is null or p_market is null or p_market not in ('ny', 'vegas', 'miami', 'la') or p_day is null
     or p_inputs_md5 is null or p_inputs_md5 !~ '^[0-9a-f]{32}$' or p_expected_version is null or p_expected_version < 0
     or p_tasks is null or pg_catalog.jsonb_typeof(p_tasks) <> 'array' or pg_catalog.jsonb_array_length(p_tasks) > 40
     or p_gaps is null or pg_catalog.jsonb_typeof(p_gaps) <> 'array'
     or pg_catalog.cardinality(coalesce(p_reasons, '{}')) > 10 then
    perform public.hc_crew_bad(null);
  end if;
  v_md5 := pg_catalog.md5(pg_catalog.jsonb_build_object('fn', 'put', 'market', p_market, 'day', p_day, 'inputs_md5', p_inputs_md5,
    'expected_version', p_expected_version, 'tasks', p_tasks, 'gaps', p_gaps,
    'reasons', pg_catalog.to_jsonb(coalesce(p_reasons, '{}')))::text);
  perform public.hc_crew_lock('day:' || p_market || ':' || pg_catalog.to_char(p_day, 'YYYY-MM-DD'));
  perform public.hc_crew_lock('key:' || p_request_key::text);
  v_prev := public.hc_crew_replay(p_request_key, v_md5);
  if v_prev is not null then
    return v_prev;
  end if;
  foreach v_reason in array coalesce(p_reasons, '{}') loop
    if not public.hc_crew_text_ok(v_reason, 200) then
      perform public.hc_crew_bad('Some words are not allowed: no @, $, phone numbers, long numbers or links.');
    end if;
  end loop;
  -- Only a market whose planned rule is 1 gets robot rows (design R1); an
  -- unplanned market gets its owner-only notes (gaps) and nothing else.
  if pg_catalog.jsonb_array_length(p_tasks) > 0
     and coalesce((select r.value from public.crew_rules r where r.market = p_market and r.key = 'planned'), 0) <> 1 then
    perform public.hc_crew_bad(public.hc_crew_market_words(p_market) || ' is not planned, so the robot writes no rows there.');
  end if;
  v_robot := public.hc_crew_tasks_ok(p_tasks, p_market, true);
  select * into d from public.crew_plan_days x where x.market = p_market and x.plan_day = p_day for update;
  v_found := found;
  v_before := public.hc_crew_day_brief(d);
  if s.mode = 'off' then
    v_code := 'off';
    v_msg := 'The crew plan is off. Nothing was saved.';
  elsif p_day < public.hc_crew_today(p_market) then
    v_code := 'frozen';
    v_msg := 'That day is over. Nothing was saved.';
  elsif coalesce(d.version, 0) <> p_expected_version then
    v_code := 'stale';
    v_msg := 'This changed since you looked. Nothing was saved.';
  elsif v_found and d.inputs_md5 = p_inputs_md5 then
    v_code := 'same';
    v_msg := 'No change.';
  else
    -- Robot rows are replaced; owner rows, keys an owner row holds and
    -- cancelled keys are kept; every word is rebuilt here.
    v_base := coalesce(d.tasks, '[]'::jsonb);
    select coalesce(pg_catalog.array_agg(t.x ->> 'key'), '{}') into v_owner_keys
    from pg_catalog.jsonb_array_elements(v_base) as t(x) where t.x ->> 'source' = 'owner';
    select coalesce(pg_catalog.jsonb_agg(t.x order by t.n), '[]'::jsonb) into v_final
    from (select b.x, b.n from pg_catalog.jsonb_array_elements(v_base) with ordinality as b(x, n) where b.x ->> 'source' = 'owner'
          union all
          select r.x, 100 + r.n from pg_catalog.jsonb_array_elements(v_robot) with ordinality as r(x, n)
          where not ((r.x ->> 'key') = any (v_owner_keys)) and not ((r.x ->> 'key') = any (coalesce(d.cancelled_keys, '{}')))) t;
    if pg_catalog.jsonb_array_length(v_final) > 40 then
      perform public.hc_crew_bad(null);
    end if;
    select coalesce(pg_catalog.array_agg(t.x ->> 'key'), '{}') into v_keys from pg_catalog.jsonb_array_elements(v_final) as t(x);
    v_gaps := public.hc_crew_gaps_ok(p_gaps, v_keys);
    v_final := public.hc_crew_finish(public.hc_crew_owner_row_gaps(v_final, v_gaps), p_market, p_day);
    if not v_found then
      insert into public.crew_plan_days (market, plan_day, status, tasks, gaps, red_count, amber_count, inputs_md5, version,
        generated_at, updated_at, updated_by)
      values (p_market, p_day, 'draft', v_final, v_gaps, public.hc_crew_count(v_gaps, 'red'), public.hc_crew_count(v_gaps, 'amber'),
        p_inputs_md5, 1, public.hc_crew_now(), public.hc_crew_now(), 'robot');
      v_code := 'written';
      v_msg := 'Draft saved.';
    elsif d.status = 'draft' then
      update public.crew_plan_days x
        set tasks = v_final, gaps = v_gaps, red_count = public.hc_crew_count(v_gaps, 'red'), amber_count = public.hc_crew_count(v_gaps, 'amber'),
            inputs_md5 = p_inputs_md5, version = x.version + 1, generated_at = public.hc_crew_now(), updated_at = public.hc_crew_now(),
            updated_by = 'robot'
        where x.market = p_market and x.plan_day = p_day;
      v_code := 'written';
      v_msg := 'Draft saved.';
    elsif p_inputs_md5 = any (d.kept_md5) then
      -- Sidd kept his plan for these facts: not offered again.
      update public.crew_plan_days x
        set proposal = null, status = 'approved', inputs_md5 = p_inputs_md5, version = x.version + 1,
            generated_at = public.hc_crew_now(), updated_at = public.hc_crew_now(), updated_by = 'robot'
        where x.market = p_market and x.plan_day = p_day;
      v_code := 'kept';
      v_msg := 'Sidd kept his plan for these facts.';
    elsif public.hc_crew_plan_md5(v_final) = public.hc_crew_plan_md5(d.tasks) then
      -- New facts, the same plan: nothing for Sidd to choose (a waiting
      -- proposal goes away); the day's open questions follow the facts.
      update public.crew_plan_days x
        set proposal = null, status = 'approved', gaps = v_gaps, red_count = public.hc_crew_count(v_gaps, 'red'),
            amber_count = public.hc_crew_count(v_gaps, 'amber'), inputs_md5 = p_inputs_md5, version = x.version + 1,
            generated_at = public.hc_crew_now(), updated_at = public.hc_crew_now(), updated_by = 'robot'
        where x.market = p_market and x.plan_day = p_day;
      v_code := 'same';
      v_msg := 'No change.';
    else
      -- Lock 1: an approved day's tasks are never written here. One
      -- proposal waits for Sidd's Use new plan or Keep mine.
      update public.crew_plan_days x
        set proposal = pg_catalog.jsonb_build_object('tasks', v_final, 'gaps', v_gaps,
              'reasons', pg_catalog.to_jsonb(coalesce(p_reasons, '{}')), 'md5', p_inputs_md5),
            status = 'changed', inputs_md5 = p_inputs_md5, version = x.version + 1, generated_at = public.hc_crew_now(),
            updated_at = public.hc_crew_now(), updated_by = 'robot'
        where x.market = p_market and x.plan_day = p_day;
      v_code := 'change_proposed';
      v_msg := 'New plan waiting for Sidd.';
    end if;
    select * into d from public.crew_plan_days x where x.market = p_market and x.plan_day = p_day;
  end if;
  v_result := pg_catalog.jsonb_build_object('v', 1, 'code', v_code, 'message', v_msg, 'repeat', false, 'market', p_market,
    'day', pg_catalog.to_char(p_day, 'YYYY-MM-DD'), 'status', d.status, 'version', d.version, 'inputs_md5', d.inputs_md5);
  perform public.hc_crew_log('robot', null, p_market, p_day, 'put', p_request_key, v_md5, v_result, v_before, public.hc_crew_day_brief(d));
  return v_result;
end
$function$;

-- 7c. A geocode result, written once (found or failed). Only Sidd's tap in
--     HC App makes it confirmed.
create function public.hc_crew_site_geo_put(p_site_id uuid, p_version integer, p_lat double precision, p_lng double precision,
  p_status text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $function$
declare
  v public.crew_sites;
  v_code text;
  v_msg text;
  v_result jsonb;
begin
  perform public.hc_crew_robot_gate();
  if p_site_id is null or p_version is null or p_status is null or p_status not in ('found', 'failed')
     or (p_status = 'found' and (p_lat is null or p_lng is null or p_lat not between -90 and 90 or p_lng not between -180 and 180)) then
    perform public.hc_crew_bad(null);
  end if;
  select * into v from public.crew_sites x where x.id = p_site_id for update;
  if not found then
    perform public.hc_crew_bad(null);
  end if;
  if v.geo_status <> 'pending' then
    v_code := 'already';
    v_msg := 'Already geocoded.';
  elsif v.version <> p_version then
    v_code := 'stale';
    v_msg := 'This changed since you looked. Nothing was saved.';
  else
    update public.crew_sites x
      set lat = case when p_status = 'found' then p_lat end, lng = case when p_status = 'found' then p_lng end, geo_status = p_status,
          version = x.version + 1, updated_at = public.hc_crew_now(), updated_by = 'robot'
      where x.id = p_site_id
      returning * into v;
    v_code := 'done';
    v_msg := 'Saved.';
  end if;
  v_result := pg_catalog.jsonb_build_object('v', 1, 'code', v_code, 'message', v_msg, 'site_id', v.id, 'version', v.version,
    'geo_status', v.geo_status);
  perform public.hc_crew_log('robot', null, v.market, null, 'geo_put', null, null, v_result, null, null);
  return v_result;
end
$function$;

-- 7d. For the 5-minute departure scan, mode on only: each APPROVED deliver
--     row that is not held, its start place (confirmed coordinates only,
--     else null so the scan keeps the garage), its to_address and start.
create function public.hc_crew_departure_origins(p_from date, p_to date)
returns jsonb language plpgsql stable security definer set search_path = '' as $function$
declare
  s public.crew_plan_settings := public.hc_crew_settings();
begin
  perform public.hc_crew_robot_gate();
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from + 1 > 92 then
    perform public.hc_crew_bad(null);
  end if;
  if s.mode <> 'on' then
    return pg_catalog.jsonb_build_object('v', 1, 'code', 'off', 'trips', '[]'::jsonb, 'message', 'The crew plan is not on.');
  end if;
  return pg_catalog.jsonb_build_object('v', 1, 'code', 'ok', 'message', null, 'trips', coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('order_id', t.x -> 'order_id', 'market', d.market,
        'day', pg_catalog.to_char(d.plan_day, 'YYYY-MM-DD'), 'start', t.x -> 'start', 'to_address', t.x -> 'to_address',
        'origin', (select pg_catalog.jsonb_build_object('kind', case when x.kind = 'base' then 'base' else 'site' end, 'site_id', x.id,
                     'label', x.label, 'lat', x.lat, 'lng', x.lng, 'fence_m', x.fence_m)
                   from public.crew_sites x where x.id = (t.x ->> 'from_site')::uuid and x.active and x.geo_status = 'confirmed'
                     and x.lat is not null and x.lng is not null))
        order by d.plan_day, d.market collate "C", t.n)
    from public.crew_plan_days d
    cross join lateral pg_catalog.jsonb_array_elements(d.tasks) with ordinality as t(x, n)
    where d.plan_day between p_from and p_to and d.status in ('approved', 'changed') and t.x ->> 'kind' = 'deliver'
      and public.hc_crew_hold_reason(t.x, d.market, d.plan_day) is null), '[]'::jsonb));
end
$function$;

-- 7e. One log row per robot run (counts only).
create function public.hc_crew_run_log(p_request_key uuid, p_counts jsonb)
returns jsonb language plpgsql volatile security definer set search_path = '' as $function$
declare
  v_md5 text;
  v_prev jsonb;
  v_key text;
  v_id bigint;
  v_result jsonb;
begin
  perform public.hc_crew_robot_gate();
  if p_request_key is null or p_counts is null or pg_catalog.jsonb_typeof(p_counts) <> 'object' then
    perform public.hc_crew_bad(null);
  end if;
  for v_key in select k from pg_catalog.jsonb_object_keys(p_counts) as k loop
    if v_key not in ('days_seen', 'written', 'same', 'change_proposed', 'kept', 'stale', 'frozen', 'red', 'amber', 'routes', 'error') then
      perform public.hc_crew_bad(null);
    end if;
    if v_key = 'error' then
      -- The run log is owner only: the plain checks, without the supplier rule.
      if pg_catalog.jsonb_typeof(p_counts -> 'error') <> 'null'
         and (public.hc_crew_j_text(p_counts -> 'error', 200) is null
              or public.hc_crew_j_text(p_counts -> 'error', 200) ~ '[@$[:cntrl:]]|[0-9]{7,}|\(?[0-9]{3}\)?[-. ][0-9]{3}[-. ][0-9]{4}'
              or public.hc_crew_j_text(p_counts -> 'error', 200) ~* 'http') then
        perform public.hc_crew_bad('Some words are not allowed: no @, $, phone numbers, long numbers or links.');
      end if;
    else
      perform public.hc_crew_j_int(p_counts -> v_key, 0, 100000);
    end if;
  end loop;
  v_md5 := pg_catalog.md5(pg_catalog.jsonb_build_object('fn', 'run_log', 'counts', p_counts)::text);
  perform public.hc_crew_lock('key:' || p_request_key::text);
  v_prev := public.hc_crew_replay(p_request_key, v_md5);
  if v_prev is not null then
    return v_prev;
  end if;
  v_id := pg_catalog.nextval('public.crew_plan_log_id_seq');
  v_result := pg_catalog.jsonb_build_object('v', 1, 'code', 'done', 'message', 'Logged.', 'repeat', false, 'id', v_id);
  insert into public.crew_plan_log (id, actor_kind, action, request_key, args_md5, result, after)
  values (v_id, 'robot', 'run', p_request_key, v_md5, v_result, p_counts);
  return v_result;
end
$function$;

-- ---------------------------------------------------------------------------
-- 8. Seeds: mode off, notify off; the never-schedule list; the rules
--    suggested from Sidd's Nov 26 sheet (NOT confirmed); the NJ garage; the
--    owner's own row (never auto-picked) and the measured roster rows.
-- ---------------------------------------------------------------------------
insert into public.crew_plan_settings (id, mode, notify, manager_can_approve, never_schedule)
values (1, 'off', false, false, pg_catalog.string_to_array(pg_catalog.current_setting('hc073.never_schedule'), ',')::uuid[]);

insert into public.crew_rules (market, key, value, confirmed)
select m.market, r.key, case when r.key = 'planned' then case when m.market = 'ny' then 1 else 0 end else r.value end, false
from (values ('ny'), ('vegas'), ('miami'), ('la')) as m(market)
cross join (values ('planned', 0), ('boxes_per_car', 25), ('two_people_over', 25), ('receive_people', 1), ('load_minutes', 15),
                   ('unload_minutes', 30), ('earliest_start_min', 360), ('max_span_hours', 12)) as r(key, value);

-- The worker's GARAGE_LAT, GARAGE_LNG and GARAGE_RADIUS_M. One night of
-- holding is read from Sidd's sheet (not a 049 rule), so it is unconfirmed.
insert into public.crew_sites (market, kind, label, address, lat, lng, geo_status, fence_m, hold_nights, hold_confirmed, can_prep)
values ('ny', 'base', 'NJ garage', '55 Cambridge Dr, Colonia, NJ 07067', 40.586659, -74.323824, 'confirmed', 150, 1, false, 'yes');

insert into public.crew_people (kind, worker_id, auto_pick, drives, rank)
select 'roster', w.id, 'no', 'yes', 100 from public.field_workers w
where w.active is true and w.auth_user_id is not null and pg_catalog.lower(pg_catalog.btrim(w.role)) = 'owner'
  and not public.hc_time_off_is_app_review(w.email);

insert into public.crew_people (kind, worker_id, auto_pick, drives, rank)
select 'roster', pg_catalog.split_part(x.item, ':', 1)::uuid, 'yes', 'unknown', pg_catalog.split_part(x.item, ':', 2)::smallint
from pg_catalog.unnest(pg_catalog.string_to_array(nullif(pg_catalog.current_setting('hc073.roster'), ''), ',')) as x(item);

insert into public.crew_plan_log (actor_kind, action, result)
values ('runbook', 'apply 073', pg_catalog.jsonb_build_object('mode', 'off', 'notify', false));

-- ---------------------------------------------------------------------------
-- 9. Rights. Every hc_crew_ function revoked from every client role, then
--    the 5 signed-in entry points to authenticated and the 5 robot entry
--    points to service_role. The public key gets nothing.
-- ---------------------------------------------------------------------------
do $rights$
declare
  v_fn text;
begin
  for v_fn in select 'public.' || pg_catalog.quote_ident(p.proname) || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')'
              from pg_catalog.pg_proc p
              where p.pronamespace = 'public'::regnamespace and p.proname like 'hc\_crew\_%' loop
    execute 'revoke all on function ' || v_fn || ' from public, anon, authenticated, service_role';
  end loop;
end
$rights$;
grant execute on function public.hc_crew_plan_read(date, date), public.hc_crew_day_approve(uuid, jsonb, boolean),
  public.hc_crew_day_choose(uuid, text, date, text, uuid, integer),
  public.hc_crew_day_save(uuid, text, date, jsonb, text[], integer),
  public.hc_crew_setup_save(uuid, text, jsonb, integer) to authenticated;
grant execute on function public.hc_crew_plan_inputs(date, date),
  public.hc_crew_plan_put(uuid, text, date, text, integer, jsonb, jsonb, text[]),
  public.hc_crew_site_geo_put(uuid, integer, double precision, double precision, text),
  public.hc_crew_departure_origins(date, date), public.hc_crew_run_log(uuid, jsonb) to service_role;

-- ---------------------------------------------------------------------------
-- 10. Part C: one word added to the departure origin list (a superset, so
--     every current write still passes; nothing writes 'site' until the
--     worker switch is on). Skipped when a remove kept the wider list.
-- ---------------------------------------------------------------------------
do $origin$
begin
  if (select pg_catalog.pg_get_constraintdef(k.oid) from pg_catalog.pg_constraint k
      where k.conrelid = 'public.order_departures'::regclass and k.conname = 'order_departures_origin_kind_check')
     = pg_catalog.current_setting('hc073.origin_check') then
    set local lock_timeout = '5s';
    alter table public.order_departures
      drop constraint order_departures_origin_kind_check,
      add constraint order_departures_origin_kind_check check (origin_kind is null
        or origin_kind = any (array['garage', 'clock_in', 'last_clock_in', 'none', 'site']));
    set local lock_timeout = '10s';
  end if;
end
$origin$;

-- ---------------------------------------------------------------------------
-- 11. Postflight: everything as section 9 says, or nothing is kept.
-- ---------------------------------------------------------------------------
do $postflight$
declare
  v_found text;
  v_auth text;
  v_svc text;
begin
  select pg_catalog.string_agg(p.proname, ',' order by p.proname collate "C") into v_auth from pg_catalog.pg_proc p
  where p.pronamespace = 'public'::regnamespace and p.proname like 'hc\_crew\_%'
    and pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE');
  select pg_catalog.string_agg(p.proname, ',' order by p.proname collate "C") into v_svc from pg_catalog.pg_proc p
  where p.pronamespace = 'public'::regnamespace and p.proname like 'hc\_crew\_%'
    and pg_catalog.has_function_privilege('service_role', p.oid, 'EXECUTE');
  if v_auth is distinct from 'hc_crew_day_approve,hc_crew_day_choose,hc_crew_day_save,hc_crew_plan_read,hc_crew_setup_save'
     or v_svc is distinct from 'hc_crew_departure_origins,hc_crew_plan_inputs,hc_crew_plan_put,hc_crew_run_log,hc_crew_site_geo_put'
     or exists (select 1 from pg_catalog.pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'hc\_crew\_%'
                and (pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE') or not p.prosecdef
                     or p.proconfig is distinct from array['search_path=""'])) then
    raise exception using errcode = '55000', message = '073 postflight: function rights or settings are not as section 9 says';
  end if;
  select pg_catalog.string_agg(f.oid::regprocedure::text, ', ' order by f.oid::regprocedure::text collate "C") into v_found
  from pg_catalog.pg_proc f where f.pronamespace = 'public'::regnamespace and pg_catalog.has_function_privilege('anon', f.oid, 'EXECUTE');
  if v_found is distinct from 'hc_revoke_notification_device(uuid,text), rls_auto_enable()' then
    raise exception using errcode = '55000', message = '073 postflight: the public key list changed';
  end if;
  if exists (select 1 from pg_catalog.pg_class c where c.relnamespace = 'public'::regnamespace and c.relname like 'crew\_%'
             and c.relkind in ('r', 'S')
             and (c.relkind = 'r' and not c.relrowsecurity
                  or exists (select 1 from pg_catalog.pg_policy y where y.polrelid = c.oid)
                  or exists (select 1 from pg_catalog.aclexplode(coalesce(c.relacl, '{}'::aclitem[])) a
                             where a.grantee <> c.relowner))) then
    raise exception using errcode = '55000', message = '073 postflight: a crew table is not shut (row security, policies or rights)';
  end if;
  if (select pg_catalog.count(*) from pg_catalog.pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
      and c.relname in ('crew_plan_settings', 'crew_rules', 'crew_sites', 'crew_people', 'crew_jobs', 'crew_plan_days', 'crew_plan_log')) <> 7
     or (select pg_catalog.count(*) from pg_catalog.pg_trigger g where not g.tgisinternal and g.tgname like 'crew\_%') <> 15 then
    raise exception using errcode = '55000', message = '073 postflight: tables or triggers are not all there';
  end if;
  if not exists (select 1 from public.crew_plan_settings s where s.id = 1 and s.mode = 'off' and not s.notify and not s.manager_can_approve)
     or (select pg_catalog.count(*) from public.crew_rules) <> 32 then
    raise exception using errcode = '55000', message = '073 postflight: the settings or rules seeds are not as expected';
  end if;
  if (select pg_catalog.pg_get_constraintdef(k.oid) from pg_catalog.pg_constraint k
      where k.conrelid = 'public.order_departures'::regclass and k.conname = 'order_departures_origin_kind_check')
     is distinct from 'CHECK (((origin_kind IS NULL) OR (origin_kind = ANY (ARRAY[''garage''::text, ''clock_in''::text, ''last_clock_in''::text, ''none''::text, ''site''::text]))))' then
    raise exception using errcode = '55000', message = '073 postflight: the departure origin list is not the widened text';
  end if;
  raise notice '073 applied: mode off, notify off; % people, % site, 32 rules seeded',
    (select pg_catalog.count(*) from public.crew_people), (select pg_catalog.count(*) from public.crew_sites);
end
$postflight$;

commit;
