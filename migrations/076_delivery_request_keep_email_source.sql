-- 076_delivery_request_keep_email_source.sql
--
-- Hamptons Coconuts, Supabase project omdcfphbwuwsrffdszlg (PostgreSQL 17.6).
-- Owner decision: Sidd, 2026-12-11, "Yes, fix it".
--
-- What it changes: ONE function, public.hc_set_delivery_request (038), the
-- single door HC App, HC Field and 042's Accept use to save a delivery time.
-- Same signature, owner, security definer, search_path, rights and comment.
--
-- Why: since 2026-12-10 the departure plan (Claudia worker,
-- departureBufferSeconds) reads a confirmed time with source 'owner' as the
-- CREW time (already one hour before the customer's time, no extra hour on
-- the drive) and a time with source 'email' (copied in from the customer's
-- email) as the customer's own time (one hour kept). 038 stamps 'owner' on
-- EVERY save, so editing only the contact or the on-site location of an
-- emailed time silently turned the customer's time into a crew time, and
-- the crew would arrive at the customer's time instead of an hour early.
--
-- The rule (the only behavior change): when the saved request is confirmed,
-- its source is exactly 'email', and the new window equals the saved window
-- (spaces collapsed, as 038 already does), the save keeps source 'email'
-- and the saved source_ref. Everything else is exactly 038: a changed
-- window, a cleared window, a requested or missing request, an owner row,
-- any other source, and every 042 Accept (detected through the call stack,
-- pg_context) save source 'owner'. checked_at and set_by are fresh on a
-- real edit and notified_at is dropped, as in 038; the worker's "Delivery
-- time confirmed" banner and its stale rule read source owner only, so a
-- kept email row sends no banner (none was ever sent for one) and stays
-- open to newer emails. An identical replay still changes nothing.
--
-- Safety: one transaction. The preflight refuses unless the installed text
-- is 038's (md5 60f33ba5c525b2d410118e27615271b1, line endings ignored; the live copy has CRLF)
-- or 076's own (a re-run), with 038's rights. The postflight checks the new
-- text, and that rights, owner and comment did not move.
-- Undo: 076_delivery_request_keep_email_source_rollback.sql (puts 038's text
-- back). Rows saved meanwhile keep their labels; both are valid 038 shapes.
-- The reserved 075 re-bodies this function: it must carry this rule.

begin;

do $preflight_076$
declare
  v_oid oid := pg_catalog.to_regprocedure('public.hc_set_delivery_request(uuid,text,text,date,text,text)');
  v_src text;
  v_secdef boolean;
  v_config text[];
  v_owner text;
  v_acl text;
  v_comment text;
begin
  if v_oid is null then
    raise exception using errcode = '55000', message = '076 refuses: public.hc_set_delivery_request(uuid,text,text,date,text,text) is missing';
  end if;
  if (select pg_catalog.count(*) from pg_catalog.pg_proc
      where pronamespace = 'public'::regnamespace and proname = 'hc_set_delivery_request') <> 1 then
    raise exception using errcode = '55000', message = '076 refuses: hc_set_delivery_request has more than one version';
  end if;
  select p.prosrc, p.prosecdef, p.proconfig, pg_catalog.pg_get_userbyid(p.proowner),
         coalesce(p.proacl::text, ''), coalesce(pg_catalog.obj_description(p.oid, 'pg_proc'), '')
    into v_src, v_secdef, v_config, v_owner, v_acl, v_comment
    from pg_catalog.pg_proc as p where p.oid = v_oid;
  -- Line endings do not count: the live copy was pasted with CRLF.
  if pg_catalog.md5(pg_catalog.replace(v_src, pg_catalog.chr(13), '')) not in ('60f33ba5c525b2d410118e27615271b1', 'd927a5e523f8916eae85f85fe8cb6d99') then
    raise exception using errcode = '55000',
      message = '076 refuses: the installed hc_set_delivery_request is not the expected text (md5 ' ||
        pg_catalog.md5(pg_catalog.replace(v_src, pg_catalog.chr(13), '')) || ')';
  end if;
  if v_secdef is not true or v_config is distinct from array['search_path=""'] then
    raise exception using errcode = '55000', message = '076 refuses: security definer or search_path changed';
  end if;
  if pg_catalog.has_function_privilege('anon', 'public.hc_set_delivery_request(uuid,text,text,date,text,text)', 'EXECUTE')
     or not pg_catalog.has_function_privilege('authenticated', 'public.hc_set_delivery_request(uuid,text,text,date,text,text)', 'EXECUTE') then
    raise exception using errcode = '55000', message = '076 refuses: execute rights are not the 038 ones';
  end if;
  -- Remembered for the postflight: rights, owner and comment must not move.
  perform pg_catalog.set_config('hc.m076_acl', v_acl, true);
  perform pg_catalog.set_config('hc.m076_owner', v_owner, true);
  perform pg_catalog.set_config('hc.m076_comment', pg_catalog.md5(v_comment), true);
end
$preflight_076$;

create or replace function public.hc_set_delivery_request(
  p_order_id uuid,
  p_window text,
  p_location text default null,
  p_date date default null,
  p_contact_name text default null,
  p_contact_phone text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_uid uuid := auth.uid();
  v_role text;
  v_market text;
  v_order public.orders%rowtype;
  -- Whitespace runs (including line breaks) collapse to one space, then the
  -- ends are trimmed. Blank input becomes null.
  v_window text := nullif(pg_catalog.btrim(
    pg_catalog.regexp_replace(coalesce(p_window, ''), '\s+', ' ', 'g')), '');
  v_location text := nullif(pg_catalog.btrim(
    pg_catalog.regexp_replace(coalesce(p_location, ''), '\s+', ' ', 'g')), '');
  -- The person the crew calls from the doorstep. Kept as free text on
  -- purpose: real contacts arrive as "Maria (venue coordinator)" and phones
  -- as "+1 631 555 0134 x2", and inventing a format would reject them.
  v_contact_name text := nullif(pg_catalog.btrim(
    pg_catalog.regexp_replace(coalesce(p_contact_name, ''), '\s+', ' ', 'g')), '');
  v_contact_phone text := nullif(pg_catalog.btrim(
    pg_catalog.regexp_replace(coalesce(p_contact_phone, ''), '\s+', ' ', 'g')), '');
  v_row_date date;
  v_existing jsonb;
  v_material jsonb;
  v_new jsonb;
  v_venue text;
  v_now timestamptz := pg_catalog.now();
  -- 076: the label the saved time carries, and its email reference when the
  -- keep rule below holds on to a time copied in from the customer's email.
  v_source text := 'owner';
  v_source_ref jsonb;
  v_context text;
begin
  if v_uid is null then
    raise exception using
      errcode = '42501',
      message = 'authenticated field worker required';
  end if;

  -- Who is calling: one active roster row, role and market normalized the
  -- same way 019 and 036 normalize them.
  select pg_catalog.lower(pg_catalog.btrim(w.role)),
         nullif(pg_catalog.lower(pg_catalog.btrim(w.market)), '')
  into v_role, v_market
  from public.field_workers as w
  where w.auth_user_id = v_uid
    and w.active is true
  limit 1;

  if v_role is null or v_role not in ('owner', 'manager') then
    raise exception using
      errcode = '42501',
      message = 'only an active owner or manager can confirm delivery details';
  end if;

  if p_order_id is null then
    raise exception using
      errcode = '22023',
      message = 'an order id is required';
  end if;

  -- Lock the row for the rest of this call so a QuickBooks re-sync or a
  -- second phone cannot slip in between the checks and the write.
  select o.* into v_order
  from public.orders as o
  where o.id = p_order_id
  for update;

  if not found then
    if v_role = 'owner' then
      raise exception using
        errcode = '22023',
        message = 'order not found';
    end if;
    -- A manager learns nothing about orders outside the market.
    raise exception using
      errcode = '42501',
      message = 'order access denied';
  end if;

  -- Managers: the order market must be nonblank and equal their own market.
  if v_role = 'manager' and (
       v_market is null
       or nullif(pg_catalog.lower(pg_catalog.btrim(v_order.market)), '') is null
       or pg_catalog.lower(pg_catalog.btrim(v_order.market)) <> v_market
     ) then
    raise exception using
      errcode = '42501',
      message = 'order access denied';
  end if;

  if pg_catalog.lower(pg_catalog.btrim(coalesce(v_order.stage, ''))) = 'cancelled' then
    raise exception using
      errcode = '22023',
      message = 'a cancelled order cannot take delivery details';
  end if;

  if v_window ~ '[[:cntrl:]]' or v_location ~ '[[:cntrl:]]'
     or v_contact_name ~ '[[:cntrl:]]' or v_contact_phone ~ '[[:cntrl:]]' then
    raise exception using
      errcode = '22023',
      message = 'delivery details must be plain text';
  end if;

  if v_window is not null and pg_catalog.length(v_window) > 80 then
    raise exception using
      errcode = '22023',
      message = 'delivery window must be 80 characters or fewer';
  end if;

  if v_location is not null and pg_catalog.length(v_location) > 200 then
    raise exception using
      errcode = '22023',
      message = 'delivery location must be 200 characters or fewer';
  end if;

  -- On-site access instructions do not go into a table the public key can
  -- still read. The window is allowed; only the location waits for 020.
  if v_location is not null
     and pg_catalog.has_table_privilege('anon', 'public.orders', 'SELECT') then
    raise exception using
      errcode = '42501',
      message = 'the on-site location cannot be saved until public read access to orders is removed; the delivery time can be saved now';
  end if;

  if v_contact_name is not null and pg_catalog.length(v_contact_name) > 80 then
    raise exception using
      errcode = '22023',
      message = 'contact name must be 80 characters or fewer';
  end if;

  if v_contact_phone is not null and pg_catalog.length(v_contact_phone) > 40 then
    raise exception using
      errcode = '22023',
      message = 'contact phone must be 40 characters or fewer';
  end if;

  -- The window is the anchor of a confirmation. A location or a contact
  -- without one would leave the crew details attached to nothing.
  if v_window is null
     and (v_location is not null or v_contact_name is not null
          or v_contact_phone is not null) then
    raise exception using
      errcode = '22023',
      message = 'a delivery window is required when setting a location or contact';
  end if;

  -- The row's own delivery date, the way the app buckets days: the UTC
  -- calendar date of the delivery marker, else of the event start. Reading it
  -- through 'UTC' keeps the answer the same whatever timezone the session has.
  v_row_date := coalesce(
    (v_order.delivery_at_utc at time zone 'UTC')::date,
    (v_order.event_start_at at time zone 'UTC')::date
  );

  if p_date is not null and (v_row_date is null or p_date <> v_row_date) then
    raise exception using
      errcode = '22023',
      message = pg_catalog.format(
        'delivery dates change through the invoice; this order is on %s',
        coalesce(pg_catalog.to_char(v_row_date, 'YYYY-MM-DD'), 'no date yet'));
  end if;

  v_existing := v_order.delivery_request;

  -- CLEAR: no window and no location.
  if v_window is null then
    if v_existing is null then
      -- Nothing to clear; a repeated clear changes nothing.
      return null;
    end if;
    v_venue := v_order.venue;
    -- Put the original venue back only while our mirror is still in place.
    -- If someone else changed venue meanwhile, their value stays.
    if (v_existing ? 'venue_before')
       and v_order.venue is not distinct from (v_existing ->> 'location') then
      v_venue := v_existing ->> 'venue_before';
    end if;
    update public.orders
    set delivery_request = null,
        venue = v_venue,
        updated_at = v_now
    where id = p_order_id;
    return null;
  end if;

  if v_row_date is null then
    raise exception using
      errcode = '22023',
      message = 'this order has no delivery date yet; set the date on the invoice first';
  end if;

  -- 076 (Sidd, 2026-12-11): a confirmed time copied in from the customer's
  -- email (source 'email') is the CUSTOMER's own time, and the departure
  -- plan keeps one hour on the drive for it. A save that keeps that same
  -- window, because only the contact or the location changed, keeps the
  -- label and its email reference, so the hour stays. A changed window is a
  -- new time typed in the app: the crew time, source owner, as before. Both
  -- apps trim the window and this function collapses its spaces, so an
  -- untouched window compares equal here.
  if pg_catalog.jsonb_typeof(v_existing) = 'object'
     and v_existing ->> 'status' = 'confirmed'
     and v_existing ->> 'source' = 'email'
     and nullif(pg_catalog.btrim(pg_catalog.regexp_replace(
           coalesce(v_existing ->> 'window', ''), '\s+', ' ', 'g')), '') = v_window then
    -- An Accept on a proposed time (042's hc_decide_proposed_time) saves the
    -- crew time it proposed, so it never keeps the email label, even when
    -- the proposed words happen to match the time on file.
    get diagnostics v_context = pg_context;
    if pg_catalog.strpos(coalesce(v_context, ''), 'hc_decide_proposed_time(') = 0 then
      v_source := 'email';
      v_source_ref := v_existing -> 'source_ref';
    end if;
  end if;

  -- The keys that describe the request itself.
  v_material := pg_catalog.jsonb_build_object(
    'date', pg_catalog.to_char(v_row_date, 'YYYY-MM-DD'),
    'window', v_window,
    'status', 'confirmed',
    'source', v_source
  );
  if v_source_ref is not null and pg_catalog.jsonb_typeof(v_source_ref) <> 'null' then
    v_material := v_material || pg_catalog.jsonb_build_object('source_ref', v_source_ref);
  end if;
  if v_location is not null then
    v_material := v_material || pg_catalog.jsonb_build_object('location', v_location);
  end if;
  if v_contact_name is not null then
    v_material := v_material || pg_catalog.jsonb_build_object('contact_name', v_contact_name);
  end if;
  if v_contact_phone is not null then
    v_material := v_material || pg_catalog.jsonb_build_object('contact_phone', v_contact_phone);
  end if;

  -- Replay safety: the same details again leave the request exactly as it is.
  -- checked_at, set_by, notified_at and venue_before stay, so a retried tap
  -- never re-announces a time the crew already heard about.
  if v_existing is not null
     and (v_existing - array['checked_at', 'set_by', 'notified_at', 'venue_before']) = v_material then
    -- ...but the mirrored venue may have been overwritten meanwhile (the web
    -- dashboard writes venue too, and venue is the ONLY place today's crew
    -- app shows the location). Re-tapping Confirm is the owner's only repair,
    -- so put the location back. The request itself is untouched, so this
    -- never re-notifies (2026-09-07 review).
    if v_location is not null and v_order.venue is distinct from v_location then
      update public.orders
      set venue = v_location,
          updated_at = v_now
      where id = p_order_id;
    end if;
    return v_existing;
  end if;

  -- A real edit: fresh checked_at (ISO 8601, UTC, the shape JavaScript
  -- produces), no notified_at, so the worker announces it again.
  v_new := v_material || pg_catalog.jsonb_build_object(
    'checked_at', pg_catalog.to_char(v_now at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'set_by', v_uid
  );

  v_venue := v_order.venue;
  if v_location is not null then
    -- venue_before is the venue to restore when the location is cleared. Keep
    -- the one we already hold only while our mirror is still in place; if
    -- someone else changed venue since (a QuickBooks correction, say), THAT
    -- is now the value a clear must restore, so capture it instead. Without
    -- this test a later clear resurrects a stale venue over a newer correct
    -- one, silently (2026-09-07 review).
    if v_existing is not null and (v_existing ? 'venue_before')
       and v_order.venue is not distinct from (v_existing ->> 'location') then
      v_new := v_new || pg_catalog.jsonb_build_object('venue_before', v_existing -> 'venue_before');
    else
      v_new := v_new || pg_catalog.jsonb_build_object('venue_before', v_order.venue);
    end if;
    v_venue := v_location;
  elsif v_existing is not null and (v_existing ? 'venue_before')
        and v_order.venue is not distinct from (v_existing ->> 'location') then
    -- Location removed while the window stays: restore the original venue.
    v_venue := v_existing ->> 'venue_before';
  end if;

  update public.orders
  set delivery_request = v_new,
      venue = v_venue,
      updated_at = v_now
  where id = p_order_id;

  return v_new;
end
$function$;

do $postflight_076$
declare
  v_oid oid := pg_catalog.to_regprocedure('public.hc_set_delivery_request(uuid,text,text,date,text,text)');
  v_src text;
  v_secdef boolean;
  v_config text[];
  v_owner text;
  v_acl text;
  v_comment text;
begin
  select p.prosrc, p.prosecdef, p.proconfig, pg_catalog.pg_get_userbyid(p.proowner),
         coalesce(p.proacl::text, ''), coalesce(pg_catalog.obj_description(p.oid, 'pg_proc'), '')
    into v_src, v_secdef, v_config, v_owner, v_acl, v_comment
    from pg_catalog.pg_proc as p where p.oid = v_oid;
  if v_oid is null
     or pg_catalog.md5(pg_catalog.replace(v_src, pg_catalog.chr(13), '')) <> 'd927a5e523f8916eae85f85fe8cb6d99'
     or v_secdef is not true
     or v_config is distinct from array['search_path=""']
     or v_owner <> pg_catalog.current_setting('hc.m076_owner')
     or v_acl <> pg_catalog.current_setting('hc.m076_acl')
     or pg_catalog.md5(v_comment) <> pg_catalog.current_setting('hc.m076_comment')
     or (select pg_catalog.count(*) from pg_catalog.pg_proc
         where pronamespace = 'public'::regnamespace and proname = 'hc_set_delivery_request') <> 1 then
    raise exception using errcode = '55000', message = '076 postflight: the function did not land exactly as written';
  end if;
  raise notice '076 postflight passed: hc_set_delivery_request md5 d927a5e523f8916eae85f85fe8cb6d99, rights, owner and comment unchanged';
end
$postflight_076$;

commit;
