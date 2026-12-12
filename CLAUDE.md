# CLAUDE.md — HC Dashboard (maintainer playbook)

> This dashboard is FINISHED and LIVE (redesigned 2026-07-06 by Claude
> Fable 5). Future sessions on any model MAINTAIN it. Do not redesign,
> do not add frameworks — it is a single-file PWA on purpose.

## What this is

- `index.html` — the ENTIRE dashboard (styles, markup, JS in one file,
  ~3,700 lines). Live at https://siddsaxena-master.github.io/hc-dashboard/
- `worker/worker.js` — Cloudflare Worker "Claudia": AI proxy (Claude API
  key lives in Cloudflare, never in the browser) + the 8am Telegram
  "Daily Game Plan" digest (includes ORDER TODAY coconut reminders,
  2-day rule).
- `migrations/*.sql` — numbered Supabase migrations. Never edit an old
  one; add the next number.
- `sw.js` — the offline cache. **Any index.html change needs the CACHE
  version in sw.js bumped (v3 -> v4 -> ...) or phones keep the old page.**

## How to deploy (both need Sidd's "yes do it")

- Dashboard page: commit on a branch, merge to main, `git push` — GitHub
  Pages serves main automatically in about a minute.
- Worker: `cd worker; npx wrangler deploy` (wrangler is already
  authenticated to Sidd's Cloudflare account, ss6929@columbia.edu).
- Migrations: paste the SQL into the Supabase SQL editor in Sidd's
  Chrome (login is GitHub SSO). Verify afterwards with a REST call:
  `GET https://omdcfphbwuwsrffdszlg.supabase.co/rest/v1/<table>?limit=1`
  with the anon key from index.html — expect HTTP 200.

## NEVER RUN 021 AFTER 015c (added 2026-09-10)

Migration 015c's header warns that 021 must not follow it. That warning is a
COMMENT ONLY: 015c installs no marker, no version row and no guard function, so
nothing stops it. Proved by execution in PGlite: after 015c, migrations 016, 017
and 018 apply cleanly and then 021 applies silently, replacing the corrected
hc_authorize_notification_device with a weaker one (no `for update of fw` roster
lock, no ever_issued_at write).

021 cannot run today because its own preflight demands 016/017/018, none applied.
The trap is for a future session following the numbered order. Same shape as the
027-after-029 trap. Fix properly by making 021 abort when
notification_device_security_state.ever_issued_at exists.

Also: 015c aborts on PostgreSQL 18 (fails safe, writes nothing). Production is
PostgreSQL 17.6 as of 2026-09-10. Run `select version()` before any future run.

## HC Field authentication rollout

- Never run migration 014. Migration 015 supersedes it and removes 014's
  unsafe anonymous attribution policies if they already exist.
- Migration 015 is the temporary compatibility stage. Test it in a disposable
  Supabase clone, back up production, and get Sidd's exact `yes do it` before
  running it in production.
- `migrations/015a_closed_live_activity_end_preservation.sql` runs after 015 and
  immediately before 016. It preserves only eligible closed-shift Apple END
  addresses with private rollback provenance. Freeze clock-ins, require zero
  open shifts, close the field apps, and run 015a plus 016 as one watched
  maintenance action. Do not edit migrations 015, 016, or 017.
- Migration 016 is the final cutoff. Run it only after every active phone has
  the authenticated app, notification rows are reconciled, physical-phone and
  service-role tests pass, and Sidd gives a separate exact approval.
- `migrations/016_field_auth_cutover_rollback.sql` is an emergency undo file,
  not a normal migration. It deliberately reopens the older anonymous phone
  access and cannot reconstruct notification tokens deleted by 016. Test it in
  a disposable clone before the cutover, and never run it without separate
  production review and Sidd's exact approval.
- After 017, the normal Worker and normal pushdrain are not schema-compatible
  yet. Use only `worker/end-drain-017.js` with
  `worker/wrangler.end-drain-017.toml` and `droplet/enddrain017.py`. The Worker
  has no public route, and the sender handles only `la_end`. Before 021, require
  zero closed Activity Update rows, zero live `device_id = id` rows, zero
  unfinished `la_end` rows, no blocked or exhausted END outcome, and visual
  confirmation that every owner or manager iPhone is clear. Then disable both
  temporary components.
- The disposable-project database rehearsal is
  `rehearsal/fake-apple-end-acceptance.mjs`. It is hard-locked to project
  `gfbtxfwavninuapjzksk`, requires the matching
  `HC_FAKE_APPLE_REHEARSAL_PROJECT` confirmation, invokes the real temporary
  producer, and substitutes a local accepted response for Apple. It never
  reads Apple credentials or contacts Apple. Run it only after rehearsal 013,
  with the disposable project's URL and service key already loaded in the
  process environment. It waits one full five-minute producer interval and
  requires both reviewed zero-count gates to pass.
- Deploy the normal current Worker and pushdrain only after migration 029.
- The full reviewed sequence is in
  `../hc-field-app/PRODUCTION-ROLLOUT-2026-08-27.md`.

## Data flow (who writes what)

- Jarvis (hc-invoice-bot on the droplet) syncs QuickBooks invoices into
  the Supabase `orders` table (create/update/void).
- This dashboard reads/writes `orders` (jbPull/jbPush, merge-duplicates)
  and writes `delivery_signatures`.
- The HC Field iPhone app (hc-field-app/) reads `orders` and
  `field_workers`, writes `shifts` and `shift_locations`.
- The iPhone app's owner Home tab must AGREE with renderStats /
  renderTodos / renderOps here. If you change business math in one,
  change the other (see hc-field-app/CLAUDE.md "Business math parity").

## Hard-won rules

- Stage mapping between the UI and Supabase lives in SB_STAGE_TO_UI /
  UI_STAGE_TO_SB (~line 2285). UI 'passed' = Supabase 'cancelled'.
- "Pending payment" excludes completed AND passed (cancelled) — a
  cancelled order's unpaid balance is never coming. "Revenue collected"
  counts everything ever received, including kept deposits.
- delivery_time is dashboard-local only; it does NOT sync to Supabase
  (rows store the date with a fake T12:00:00Z; noon = "no time set").
- Owner-only elements are gated with .owner-lock / .team-view-only CSS
  classes; do not leak owner numbers into team view.
- The anon Supabase key in this file is public by design (row-level
  security limits what it can do).
- Every Supabase read silently caps at 1000 rows. Reads of growable
  tables (orders is past 1100, shift_locations passes 1000 points on
  long shifts) must paginate — see worker.js readEvents and the shift
  summary route fetch for the offset-loop idiom. On a failed page
  return null/failure, never a partial list (a partial list is the
  same silent-miss bug in disguise).

## Order intake: Claudia's half (approval-first redesign, 2026-07-24)

- `intake_messages` (migrations 004 + 005) is a QUARANTINE table: every
  inbound order email lands there first via Jarvis's outlook_poller
  (Microsoft 365 mailbox — the wf_16/Gmail plan is DEAD, see
  hc-invoice-bot CLAUDE.md). Jarvis classifies each row every 2 minutes
  and stamps `classified_at`; THIS worker is now the card sender:
  every 5 minutes (`runIntakeCardScan`, cron `*/5 * * * *`) it sends
  Sidd a one-sentence natural-language card (Haiku summary,
  injection-fenced, plain text, fail-open to the subject line) with
  inline buttons: Invoice it / Skip / Full email. Button taps arrive
  as callback_query updates on the bot's EXISTING root webhook
  (`handleIntakeCallback`): Invoice it -> status 'approved' (Jarvis
  drafts ONLY approved rows, through its normal confirm gates), Skip
  -> 'dismissed', Full email -> chunked raw text. Guarded PATCHes
  everywhere; a decided card loses its buttons.
- Thread matching lives HERE (not in Jarvis) and it NEVER suppresses a
  card. A row whose normalized subject (Re:/Fw: stacks stripped, 14-day
  window) matches an invoiced/approved/drafting/final sibling still
  gets its card, with one extra line naming that sibling's id, SENDER
  and status ("check this is not a duplicate"), and the row stays
  pending_review. Sender is deliberately NOT part of the match: the
  2026-07-23 incident thread was answered by four people at three
  different companies. Naming the sender in the note is what lets Sidd
  tell a real thread reply from two unrelated leads that happen to
  share a subject line. A sibling
  that was merely carded and is still undecided does NOT count as
  handled — the follow-up email is usually the one carrying the real
  order details. Rows from @hamptonscoconuts.com skip thread matching
  entirely: those are the website's GoDaddy form notifications (same
  subject, each a DIFFERENT lead; never suppress them).
- A card also warns when the row carries an `external_invoice_id` while
  back in pending_review: that means Jarvis created an invoice from this
  email and then voided it at the PDF gate ("Heads up: invoice #N was
  created from this email earlier and then voided"). Approving again is
  allowed on purpose — under approval-first, Sidd's tap IS the
  authorization.
- Run the suppression tests before touching that logic:
  `node worker/test-intake-suppression.mjs` (no framework, no network,
  exits non-zero on failure). `normalizeSubject` and
  `findHandledThreadSibling` are named exports for exactly this.
- Telegram allows ONE webhook per bot. Buttons and chat messages share
  the root entry point ON PURPOSE; never re-point the webhook to a new
  path or pass `allowed_updates` to setWebhook (omitting it preserves
  the previous setting; filtering would silently kill Claudia's chat).
- **TG_WEBHOOK_SECRET is REQUIRED, not optional** (2026-07-25 security
  review). Without it the worker verifies nothing, and the only thing
  standing between the internet and a forged button tap is the chat id
  in the attacker's own JSON (`cb.message.chat.id`; `cb.from` is never
  consulted). A forged Skip would bury a real lead. It cannot cause a
  QuickBooks write (a draft still stops at Jarvis's CONFIRM, and the
  send at PDF_APPROVE, both needing Sidd's typed yes in his own chat),
  and this exposure predates the buttons for Claudia's chat commands,
  but close it: `wrangler secret put TG_WEBHOOK_SECRET` (long random
  value), `wrangler deploy`, then IMMEDIATELY register it:
  `curl -H "X-Setup-Secret: <value>" https://<worker-url>/setup-telegram-webhook`
  Use the header, not `?secret=` — a query string lands in Chrome
  history and Cloudflare logs. TIMING TRAP: between the deploy and that
  curl the worker 401s every real Telegram delivery, so Claudia is deaf
  to chat AND buttons until it lands. Telegram retries with backoff, so
  nothing is lost, but do not stop halfway.
- RLS is ON with ZERO policies ON PURPOSE. Raw customer messages are
  sensitive; the public anon key in index.html must get nothing. The
  dashboard page and the HC Field app never read this table. Do not
  add anon policies to it. Only service-role keys (this worker, Jarvis)
  and the n8n postgres role can reach it.
- The worker is the backstop, in a separate failure domain from n8n.
  Both in-flight statuses are watched — pending_review is waiting on
  Sidd, `approved` is waiting on Jarvis — because a tapped row that
  Jarvis never picks up would otherwise be invisible forever:
  - The 8am digest appends "Intake: N awaiting review (oldest Xh)" when
    anything is pending, a SEPARATE "Intake: N approved and still
    waiting on Jarvis" line when any approved row exists, plus a
    dead-man warning when no email intake has been seen in 24h (means
    the outlook-poller is down).
  - The hourly cron sends one-shot plain-text nags when a pending OR
    approved row crosses 4h of age, and again at 24h (stateless: each
    run only alerts rows that crossed the threshold within the last
    hour). Approved rows are worded differently ("approved but Jarvis
    has not drafted it yet") and add a line pointing at the jarvis-bot
    service.
- Deploying this change is CROSS-REPO and ORDER MATTERS (each step needs
  Sidd's "yes do it"):
  0. `cd worker && npx wrangler secret put TG_WEBHOOK_SECRET` (long
     random value; required, see the security bullet above).
  1. Run `migrations/005_intake_approvals.sql` in the Supabase SQL
     editor.
  2. Merge/deploy the Jarvis branch in hc-invoice-bot (autodeploy;
     verify the DEPLOYED line lands) so Jarvis understands `approved`.
  3. `cd worker && npx wrangler deploy`, then IMMEDIATELY
     `curl -H "X-Setup-Secret: <value>" https://<worker-url>/setup-telegram-webhook`
     (the worker 401s real Telegram traffic in between; do not stop
     between these two).
  `JARVIS_INTAKE_AUTODRAFT` must be ON in the droplet's .env or a tap
  moves the row to `approved` and nothing drafts it (the digest and nag
  lines above are what surface that).
  Rollback runs the other way: once THIS worker is live, reverting
  Jarvis to a version that does not understand `approved` strands every
  tapped row (old Jarvis's manual `invoice N` refuses them). So roll the
  worker back too, or re-run Jarvis's deploy. index.html is untouched
  either way, so NO sw.js cache bump is needed.
- Other halves of the feature: wf_16 + runbook docs/13_order_intake.md
  in the cold-email repo; the `invoice / show / skip` commands in
  hc-invoice-bot.

## MS Graph webhook: lead rows only, no Telegram (Sidd, 2026-09-22)

- Sidd decided 2026-09-22: NO Telegram alerts for forwarded mail. His
  Claudia intake cards (Invoice it / Skip) already cover every lead. The
  ms-graph path (`/webhooks/ms-graph`, queued in `webhook_intake_queue`,
  drained by `runWebhookIntakeScan` on the */5 cron) keeps the Emma mute,
  the Haiku classifier and the lead dedupe guard, and writes lead rows
  (stage inquiry, source website) and follow-up notes ONLY. It never queues
  an alert, whatever the category, should_alert, suppression or sibling
  outcome (`MS_GRAPH_TELEGRAM_ALERTS = false` in worker.js).
- So ms-graph does NOT need `WEBHOOK_OUTBOX_ID_KEY` or
  `WEBHOOK_OUTBOX_ENCRYPTION_KEY_CURRENT` (neither is set; before this change
  an accepted forward would 503 after writing its row and retry for ever
  with a fresh Haiku call each time). Formspree and Quo still alert through
  `enqueueWebhookTelegramAlerts` and still need both keys.
- Webhook lead rows accept market `vegas` (ms-graph and Formspree); ny,
  miami and other are unchanged, anything else still becomes ny.
- Same day, poller side (hc-invoice-bot outlook_poller.py): leave Sidd's
  inbox alone, never mark a forwarded email read.
- Pinned in `node worker/test-webhook-security.mjs` (every ms-graph case
  runs with both outbox keys absent). Ships with the next worker deploy,
  its own "yes do it".

## Claudia chat order writes switch (M3, built 2026-09-24, LOCAL ONLY)

Branch `fix/claudia-chat-order-writes-switch`, cut from feature/address-proposals
d62abcd (worker code identical to e335316, the code of live 657f45c0 ->
17daf095 -> 156087cf; verified with `npx wrangler deployments list`). Nothing
deployed.

- The why (2026-09-23 unified app audit, M3 "stop the money truth leaks"):
  Claudia's chat turns a message into create, update or delete on `orders`
  with the service key, outside HC App and its guards. The update path PATCHes
  the WHOLE row rebuilt from the lossy chat view: 'quoted' goes back as
  'inquiry' (030 allows that on an unpaid order), 'invoiced' goes back as
  'deposit_paid' (030 refuses it), a null deposit goes back as 0 (030 refuses
  it), and event and delivery times are reset to noon. The worker ignores the
  write result, so Claudia says "Done" even when 030 refused the write.
- Switch: worker secret `CLAUDIA_CHAT_ORDER_WRITES` (documented in
  `worker/wrangler.toml`). Unset, blank or 'on' = today's chat exactly. Any
  other value (use 'off') = answers only: questions and lists still work, and
  every create, update or delete intent writes NOTHING and gets one plain reply
  ("Chat edits are off, so nothing was changed. Please make this change in HC
  App: https://app.hamptonscoconuts.com"). Claude's own reply is not sent then.
  While off, only the answer actions ('none', 'list') let Claude's reply
  through; any other action, including a missing or odd one ('Update',
  'mark'), gets the off reply and the log says `(action other)`. Claude's
  prompt gets one extra block (return the action at once, no delete
  confirmation question, never claim a change, never say who has paid or
  owes: payment status comes from QuickBooks through Jarvis) and /start shows
  an answers-only help. A mistyped value counts as off. Intake card buttons
  are not affected.
- Answers-only context (review fix 2026-09-24): while off, the order list
  Claude sees uses the STORED stage word (quoted stays quoted, invoiced stays
  invoiced, fulfilled stays fulfilled), deposit_paid and paid_full both read
  'invoiced', and deposit_amount and balance_amount are left out. Why: the
  stored stage and the received amounts disagree with QuickBooks on about
  1,000 orders until the payment repair runs (payment-stage-truth), so the
  answers-only chat must not report who paid. `answersOnlyEventContext` does
  this from `sb_stage`, a read-only copy of orders.stage that
  `supabaseRowToEvent` now carries (eventToSupabaseRow never writes it). On
  mode still sends exactly today's context: a side-by-side run of d62abcd
  against this branch (20 chat scenarios times unset, 'on', ' On ' and '')
  gave 80 of 80 identical requests, bodies, logs and responses.
- Tests: `node worker/test-chat-order-writes.mjs` (31 checks, fake network:
  both switch states, writes happen when on, none when off, answers still
  work, the prompt is byte-identical when on, today's context when on and the
  answers-only context when off, odd actions refused when off and unchanged
  when on, source pin that every chat write call sits after the gate). 6 of 6
  deliberate code breaks caught at build, 10 of 10 after the review fixes.
- Windows note: with core.autocrlf=true, test-auth-rollback,
  test-live-activity-end, test-live-activity-start and
  test-notification-security fail 11 text checks on the CRLF checkout (they
  search migration files for multi-line text). On an LF export
  (`git -c core.autocrlf=false archive <commit> | tar -x -C <dir>`) they pass.
  Pre-existing, not a code problem.
- DASHBOARD_ORIGIN unchanged on purpose: HC App (hc-app main df03a58) calls
  Claudia only through `/parse-file`, which is switched off there
  (`upload_parse` is not in HC_APP_ENABLED_WRITES). If that is ever switched
  on, add https://app.hamptonscoconuts.com to the origin check first, or the
  browser call gets 403 "Origin not allowed".
- e61fe6c (fix/live-worker-payment-integrity, 2026-09-01) is NOT in this
  branch. It was cut from the 2026-08-07 line and no longer applies (its stage
  map hunk collides with the 2026-09-06 passed fix). Its read-side half (no
  lossy payment stages in what Claude sees) is covered for the off state by
  the answers-only context above, without its throw on an unknown stage. Its
  write-side half is not needed while the switch is off. If chat writes are
  ever wanted on again, port it first (diff-only PATCH, write confirmation,
  no payment stages or amounts) and review it again.
- Deploy (each step its own "yes do it", claim the OPERATOR BOARD line first):
  1. Run `npx --no-install wrangler deployments list` and WRITE DOWN the
     version id that is live right now (156087cf on 2026-09-24; it changes if
     anything else ships first, for example the coconut guard). That id is
     the rollback target for step 2. If the coconut guard
     (feature/coconut-guard, also on d62abcd) shipped first, merge this
     branch onto what is live before deploying.
  2. `cd worker && npx --no-install wrangler deploy` from this branch with
     the secret unset. No behavior change. Check the new version is 100%,
     one */5 tick is Ok in `npx wrangler tail`, and /start still shows the
     old help.
  3. `npx --no-install wrangler secret put CLAUDIA_CHAT_ORDER_WRITES`, value
     off. FIRST prove the secret landed on the live worker, before any
     write-shaped chat message: `npx --no-install wrangler deployments list`
     shows a new Secret Change at 100%, and
     `npx --no-install wrangler versions view <that id>` lists
     CLAUDIA_CHAT_ORDER_WRITES among the secret names (run both from
     `worker/`, never with `--config wrangler.end-drain-017.toml`). If the
     name is missing, stop: a write test would run today's whole-row PATCH.
     Then check from Sidd's chat: /start shows the answers-only help, a
     question is answered, and the write probe is a CREATE of an obviously
     fake lead, never a change to a real order: "add new event: TEST switch
     check, Dec 31, 1 coconut". Expect the HC App reply and NO "TEST switch
     check" row in HC App, plus `chat order write refused ... (action
     create)` in `npx wrangler tail`. (If the switch had failed, the damage is
     one junk inquiry row that can be marked Passed, not a rewritten order.)
  Undo step 3: `npx --no-install wrangler secret delete CLAUDIA_CHAT_ORDER_WRITES`.
  Undo step 2: `npx --no-install wrangler rollback <the id written down in
  step 1>` (156087cf-dc37-410f-92dd-59df8ac1b53a if nothing else shipped
  first; rolling back to 156087cf after another deploy would also remove
  that deploy). That code ignores the new secret; 156087cf is above
  657f45c0, so the MS_GRAPH_CLIENT_STATE rollback trap does not apply.

## CRM Step C: mail reader alarm and Google Voice guards (built 2026-09-28, LOCAL ONLY)

Branch `feature/crm-step-c-claudia`, cut from the live lineage a5b47f3. Plan:
STEP-C-PLAN.md section 5 (item 1 plus the guards) and INTERFACES.md section 5.
Nothing deployed. Ships at P5b as one Claudia deploy, its own "yes do it".

- Alarm (`runCrmRobotAlarmScan`, */5 chain right after the intake cards):
  reads `rpc/hc_crm_robot_health` (migration 052). Stale = the older of
  graph_ok_at and poller_ok_at over 30 minutes (judged 7:00 AM to 10:59 PM
  Eastern), or fail_streak 3, or a rate_limited line in the last hour. One
  plain Telegram "Mail reader stopped at 9:12 PM. The CRM is not updating
  from email." and later one "Mail reader is back." to the ALLOWED_CHAT_IDS
  chats. Memory lives in the database: `rpc/hc_crm_robot_alarm` is written
  FIRST, then the message; a message nobody got is recorded as send_failed
  and the stopped message is retried next tick. Armed only while the CRM
  master switch is On. Before 052 exists the health read is a 404 and the
  scan does nothing (log line only). At night an old heartbeat alone never
  alarms, and a still-old reader is never reported as back.
- Google Voice guards (rows with channel sms_forward are sorted in HC App
  only): the card scan and the hourly nag add `&channel=neq.sms_forward`,
  the 8am "awaiting review", "set aside as not-orders" and "skipped" reads
  add `&channel=eq.email`, and the digest gets "N texts or voicemails came
  in over the last 24h (sort them in HC App)" (only when N > 0). That line
  counts ARRIVALS by created_at, never status: a sorted text keeps status
  pending_review, so a status count would grow forever. The true New to
  sort count (texts included) comes with 053's hc_crm_sales_counts at P11.
  `isVoiceRelayAddress` (@txt.voice.google.com, voice-noreply@google.com)
  makes leadLookupEmail return null, reconfirmRecipientHolds return
  no_email, and the webhook lead row and Formspree row never store one.
- Not built now: migration 053, the 8am Sales line, Open in HC App buttons,
  the thread check (plan 5 items 2 to 4, P11). CLAUDIA_CHAT_ORDER_WRITES
  stays off.
- Tests: `node worker/test-crm-robot-alarm.mjs` (22 checks) and
  `node worker/test-google-voice-guards.mjs` (12 checks), fake network.
  A tick that sends nothing logs one line, `crm alarm: none (<reason>)`
  (master_off, healthy, night_hold or already_sent), never any data.
- Deploy (P5b, its own "yes do it", claim the OPERATOR BOARD hc-dashboard
  line first):
  1. From `worker/`, run `npx --no-install wrangler deployments list` and
     WRITE DOWN the live version id (08e36b45 on 2026-09-28). That id is the
     rollback target. If it is not 08e36b45 (for example the coconut guard
     G5 shipped first), merge that live branch into this one and rerun the
     tests before deploying, or this deploy silently removes that code.
  2. `cd worker && npx --no-install wrangler deploy` from THIS branch (never
     main; it already contains fix/claudia-chat-order-writes-switch a5b47f3,
     so the plan's "from fix/claudia-chat-order-writes-switch" means this
     branch). Check the new version is 100% and one */5 tick is Ok in
     `npx wrangler tail`.
  3. Live proof (the P5b checkpoint, the local test is not enough): within
     5 minutes `npx wrangler tail` shows `crm alarm: none (master_off)`
     (before 052 exists it shows `crm alarm: hc_crm_robot_health answered
     404` instead). After P6 turns the master switch On, it shows
     `crm alarm: none (healthy)`. P7 waits for this.
  4. Move the lineage forward so the next routine Claudia deploy cannot
     remove the alarm or the guards: fast-forward
     fix/claudia-chat-order-writes-switch to the commit you deployed
     (check it out, then `git merge --ff-only <that commit>`; never a
     rebase, never a force push) and push THAT branch (never main). Record the new live version id and that
     branch head on the OPERATOR BOARD line and in the dashboard-lineage
     memory. From then on either branch name is the live lineage.
  Undo: `npx --no-install wrangler rollback <the id from step 1>` (rolling
  back past another deploy also removes that deploy).

## Email reader: coconut counts from customer emails (migration 056, built 2026-10-01, LOCAL ONLY)

Branch `feature/crm-email-facts`, cut from the live lineage
fix/claudia-chat-order-writes-switch 7a6ff67 (NEVER main). Spec: scratchpad
deal-facts/DEAL-FACTS-SPEC.md section 2; SQL half: HC Secure
Backups/tools/crm/056 (APPLY-RUNBOOK-056.md). Nothing deployed. The why:
Test Customer wrote "350 coconuts" three times and her deal still said "Missing
count".

- DO NOT "FIX" THIS BACK. The Email reader is THIS worker. It reads stored
  email bodies exactly like the address and time scans already do. SQL
  (056's hc_crm_facts_* functions) receives numbers and reason codes only,
  never an email word. crm_mail_robot.py and the hc_crm_robot_* functions
  stay envelope only. The count lives in crm_email_facts and NEVER in
  orders.coconuts_qty, QuickBooks or Jarvis, so a robot count can never
  reach the 8am digest, the HC Field buy plan or an invoice.
- `runDealFactScan` is the LAST step of the */5 chain (after
  runWebhookIntakeScan), behind the worker secret `DEAL_FACTS` ('on' runs
  it; unset means no call at all). Three subrequests at most: (1)
  rpc/hc_crm_facts_tick {"p":{"v":1,"limit":10}}; stop on mode off or no
  items; (2) one GET intake_messages?id=in.(...)&select=id,raw_text; (3)
  rpc/hc_crm_facts_report with 1 to 10 items of exactly 8 keys (intake_id,
  order_id, link_id, result, value, reason, other_values, form_notice).
  Before 056 exists the tick answers 404 and the scan logs `deal facts:
  hc_crm_facts_tick answered 404, 056 is not live` and stops. Every log
  line is counts and codes only.
- `extractCoconutCounts(rawText, {eventDate})` is pure and strict: a number
  counts only next to a coconut word ("350 coconuts", "Coconuts: 350", up
  to 2 words from fresh, young, drinking, thai, branded, stamped, cracked,
  whole, logo between). The body is cut at the FIRST quote or forward of any
  kind (On ... wrote:, Original Message, an underscore line, ANY From: plus
  Sent:/Date: block, forwards, '>' lines) and at a '-- ' signature; our own
  "Count: N coconuts" bullet, money, phones, emails, links and clock times
  are ignored. Guesses, ranges, change words (except "drop off"), per-day
  or per-station amounts, multiplies, another event or another date in the
  paragraph, "1 350" style numbers and anything outside 10 to 5000 make it
  'unclear' (a card at most). Two different counts are 'several'. A count
  only in an attachment is unclear / attachment_only. The website form's
  coconut_count field is read as "Coconuts: N" (strict "New form submission
  on" heading test, copied from Jarvis). Spelled-out numbers are a miss.
- Deviation from the spec's guest rule, on purpose: a guest word within 3
  words drops a hit only when that hit's number is the nearest number to it
  and the coconut word is not between them. So "Coconuts: 350 guests" is
  dropped, but "200 guests and 150 coconuts" and "350 coconuts for our
  guests" still read. A 'none' result may carry reason guest_word or
  quoted_only (056 accepts both) for the Practice review.
- Review fixes (2026-10-02), each pinned in the test file section 4b:
  the guest check looks only at the 3 words around a hit (a 20,000
  character guest-dense paragraph took 8 to 27 seconds, now under 20 ms,
  same answers); the same count twice in one paragraph, or in two
  paragraphs of an email that names two weekdays, "weekend", "day 1" or
  "2-day", is per_unit (a weekend order is never read as half its total);
  more change words (lower, go down, change, instead, update, cancel, no
  longer, "actually" after the count, "not" or "rather than" right before
  it, '+' and arrows to another number) and hedges (maybe, might, "could
  go", "will confirm", "350+"); "350 Coconut Grove/Row/Ln" and "350
  coconut cups/waters" are not counts; more quote headers (From: plus To:
  or Subject:, "X wrote on Tue:", schrieb, a écrit, escribió); a bare year
  other than the deal's ("in 2025", "our 2025 event") is other_event;
  zero-width characters are removed and no-break spaces read as spaces;
  a 2xx answer that is not an object (or not a list for the intake read)
  logs one line instead of stopping silently.
- Tests: `node worker/test-deal-facts.mjs` (43 checks: the spec 2c vectors,
  Test Customer's three-email pattern, the website form, every trap, the review
  fixes with a timing check, the 056 shape rules, and the scan against a
  fake network). 20 of the first 21 planted bugs caught (the 21st removes a
  backstop the extractor cannot trip), and 23 of 23 for the review fixes.
- Ship order (each its own "yes do it", claim the OPERATOR BOARD lines
  first): 056 applied; then deploy THIS branch with DEAL_FACTS unset (write
  down the live version id first; if it is not 030440ec, merge the live
  branch in and rerun the tests); then HC App; then `wrangler secret put
  DEAL_FACTS` (on) with 056's switch on Practice for about 7 days; then On.
  Live proof with DEAL_FACTS unset: no facts-reader calls are made; the
  reader returns silently. Do not enable the secret to manufacture an off
  log. After an approved Practice activation, `npx wrangler tail` should
  show a counts or none line. Undo: `wrangler secret delete DEAL_FACTS`, or
  `npx --no-install wrangler rollback <the version written down>`.

## Website form fields on ms-graph leads (built 2026-10-07, LOCAL ONLY)

Branch `fix/website-form-fields`, stacked on PR 5 `fix/crm-reviewed-release-oct03`
f7aab0b (NEVER main). Design: workspace handoff-2026-10-05/FORM-FIELDS-DESIGN.md.
Nothing deployed. The why: a website quote form said 20 coconuts and the lead
showed none. The classifier prompt has no count or budget field, so the model
filed the form's coconut_count as guests (headcount) on 13 of 16 recent form
leads and often guessed market and event type.

- `parseWebsiteForm(text)` is pure and strict, the same reading rules as Jarvis
  parse_formspree_fields, factFormBlock (056) and the 2026-10-01 form-phones
  data fix (change all of them together). Only known labels, each checked:
  email (one plain address, never ours, a relay or Emma's domains), phone (HC
  App rule), event_date (real YYYY-MM-DD), coconut_count (digits, 1 to
  20000), budget (the site's choice shape only, any dash written "to"),
  event_type and delivery_market (the live site's options only, hc-seo-site
  quote.astro 25a4bf2; unknown text maps to nothing). The message is never
  returned. Orlando / Tampa maps to miami, as Jarvis _STATE_MARKETS does for
  Florida; the other non-NY cities map to other.
- OPEN DECISION FOR SIDD (review 2026-10-07): the form's "Hotel /
  hospitality" option is filed as event_type `other`, NOT `hospitality`
  (the design, section 3, said hospitality). In HC App, hospitality means a
  venue account: Sales shows the deal as type venue (hc-app main 3fb8598
  public/sales/core.js TYPE_MAP) and, once it books, isVenueStampOrder
  (public/index.html) groups it as a reusable venue house-stamp order
  instead of a one-off event. The old dashboard shows it as Other. The
  classifier never offered hospitality, so no website lead carried it
  before this reader. If Sidd says a hotel form is a venue account, change
  the one line in WEBSITE_FORM_EVENT_TYPES and its test, and expect those
  HC App effects.
- `websiteFormFromNotification` reads only a notice FROM @formspree.io or
  @formspree.com (the notification's From, never the model) with a plain-text
  body. HTML, other senders (a self-forward included) and GoDaddy notices keep
  the model's path unchanged. No GoDaddy parser until a real one is saved as
  a test case.
- In processMsGraphNotification, lead_inquiry with extracted_lead ONLY, the
  form's fields replace the model's BEFORE the dedupe guard
  (`applyWebsiteFormToLead`): email, phone, date, type and market when they
  passed; the name when the model's is empty or a different name; headcount
  null when it equals the form's count (a different guest number stays). The
  new row gets "Coconuts requested (form): N" and "Budget (form): <choice>"
  right after the subject line (HC App reads the subject from line 1; Sales
  hides the dollar amounts). This wording differs from the design (section
  3 said "Website form: 20 coconuts requested" and "Budget (website form):
  ..."); a recorded change, not a slip. Nothing reads these lines (no match
  in this worker, hc-app 3fb8598 public or Jarvis, checked 2026-10-07), so
  change the words only together with any future reader.
  orders.coconuts_qty is NEVER set from a form. In THIS release the request
  shows only in that notes line: the deal's Coconuts tile in HC App still
  says Missing count. The number reaches the tile through the 056 facts
  path only after DEAL_FACTS is on (Practice first) and the form email is
  linked to its deal (design decisions D3 and D4, not done; 0
  crm_intake_links exist). It ships with DEAL_FACTS unset and 056's switch
  Off, so tell Sidd to read the count from the notes until then. The
  suppressed path still appends today's note only, customer_reply / vendor /
  noise are untouched, and any failure keeps the model's fields. One log
  line per form lead names the fields read and changed, never a value. A
  Formspree notice that gives NO field (a changed layout, an HTML or
  missing body, junk values) logs one line instead, `ms_graph website
  form: formspree notice, no field read (body text|html|other|missing)`
  (`websiteFormRead`), so a silent fall back to the model's guesses can be
  told apart from ordinary mail. wrangler.toml has no [observability]
  block, so these lines exist only during a live `npx wrangler tail`; the
  one-week check in the live proof below is the backstop.
- The classifier prompt is unchanged on purpose (it affects every email).
- Tests: `node worker/test-website-form.mjs` (55 checks, fake network: the
  real layout, every market and event type option, junk values, blank and
  repeated labels, the sender and HTML gates, the suppressed, customer_reply
  and retry paths, today's row byte for byte for non-form mail, the
  no-field line for junk, a changed layout, HTML and a missing body). 32 of
  32 planted bugs caught. Jarvis parity on 14 notices: same email and phone.
- The same branch aligns the stale GPS wording check in
  test-webhook-security.mjs with f7aab0b's "no fresh location report" words.
- Ship with the PR 5 Claudia release (its own "yes do it", claim the
  OPERATOR BOARD hc-dashboard line first):
  1. WHICH COMMIT: deploy the reviewed head of THIS branch,
     fix/website-form-fields (8a01946 plus the 2026-10-07 review fixes on
     top). It already contains PR 5 f7aab0b and the live 7a6ff67. PR 5's own
     ship order above ("deploy THIS branch") means
     fix/crm-reviewed-release-oct03 at f7aab0b, which does NOT contain the
     form reader. Deploying f7aab0b
     ships PR 5 without it. To deploy from PR 5's branch instead, add this
     branch's commits to PR 5 and review them there first.
  2. FIRST CHECK: from `worker/`, `npx --no-install wrangler deployments
     list` must show 030440ec-7402-48be-96e2-5fa5187035ae (code 7a6ff67) as
     live. WRITE DOWN the live id either way; it is the undo target. If it
     is not 030440ec, something else shipped: merge that live branch into
     this one and rerun all 28 worker test files on an LF export (`git -c
     core.autocrlf=false archive <commit> | tar -x -C <dir>`, with a copy of
     ../hc-field-app/App.js beside <dir> for the payroll test) before
     deploying, or this deploy silently removes that code.
  3. `cd worker && npx --no-install wrangler deploy` with DEAL_FACTS unset,
     at a quiet minute outside 11:45 to 12:15 UTC and not at :00. Check the
     new version is 100% and one */5 tick is Ok in `npx wrangler tail`.
  4. MOVE THE LINEAGE FORWARD right after the deploy, so the next routine
     Claudia deploy cannot silently remove the form reader: fast-forward
     the live lineage branch fix/claudia-chat-order-writes-switch (7a6ff67
     today) to the deployed commit (check it out, then `git merge --ff-only
     <that commit>`; never a rebase, never a force push) and push THAT
     branch (never main). Record the new live version id and that branch
     head on the OPERATOR BOARD line and in the dashboard-lineage memory.
  5. UPSTREAM TRAP: this branch was cut from
     origin/fix/crm-reviewed-release-oct03, so git tracks PR 5's remote
     branch as its upstream. Run `git branch --unset-upstream` on
     fix/website-form-fields before ANY push, then push with its own name
     (`git push -u origin fix/website-form-fields`), so nothing can land
     these commits on PR 5's branch by accident.
  Undo: `npx --no-install wrangler rollback <the id written down in step 2>`
  (030440ec-7402-48be-96e2-5fa5187035ae if nothing else shipped first;
  rolling back past another deploy also removes that deploy). NEVER roll
  back below 657f45c0 while MS_GRAPH_CLIENT_STATE is set (see "Lead webhook
  fixed": the ms-graph alerts come back and retry for ever). After an undo,
  note on the OPERATOR BOARD that the lineage branch is ahead of the live
  worker, so the next deploy from it does not bring the reader back
  unnoticed.
  Live proof: the next form lead shows headcount empty, the form's type and
  market, the two notes lines, and `npx wrangler tail` shows one
  `ms_graph website form: read ...` line.
  One week after the deploy, a counts-only read-only check (counts, never
  names, emails or notes text): website lead rows (source website) created
  since the deploy, with versus without a `(form):` notes line, beside the
  number of Formspree notices that reached intake in the same week. Form
  leads with no `(form):` line at all means the reader stopped reading
  (Formspree changed its layout or the poller's body type); treat it as a
  bug to fix, not as quiet traffic.

## Payroll digest on Monday payday (built 2026-11-16, LOCAL ONLY)

Branch `feat/payroll-digest-monday`, cut from d7af6c5 (the code of live
ceb54e96 and of the secret-only version 0a0aee3f on top of it; NEVER main).
Nothing deployed. The why: Sidd pays the crew every MONDAY for the Monday to
Sunday week that just ended (New York time), and the payroll section only
came on Sundays.

- The section rides the daily `0 12 * * *` digest (12:00 UTC: 8am EDT in
  summer, 7am EST in winter) and shows only when the New York weekday is
  `PAYROLL_DIGEST_WEEKDAY` ('Mon'; it was 'Sun').
- `payrollDueWeek(nowMs)` names the week due today: the last FINISHED Mon-Sun
  ET week (on a Monday, last Monday through yesterday). Header: "Payroll due
  today for Mon Nov 9 to Sun Nov 15".
- A shift belongs to the week of its clock-in ET date (a Sunday night shift
  that ends Monday is in the week that ended Sunday), the same rule as the
  over-40 banner. Every unpaid closed shift that clocked in before this week
  is due today, one line per worker as before: older unpaid shifts are never
  dropped and the line says "includes N older shifts from before <Mon>".
  "Total due today" sums only those. Shifts that clocked in this week (from
  Monday 00:00 ET) are listed under "This week, not due yet" and left out of
  the total; due plus not due equals the old Sunday "Total owed". The over-40
  flag ("over 40h last week") counts the due week only. Reading the 200-row
  limit adds a line that the total may be short.
- Open shifts are never counted. The 14-hour forgotten clock-out flag is
  unchanged. A shift still clocked in that started before this week (say
  Sunday 6pm, still running at 7am Monday, under 14 hours) belongs to the
  week due today, so it gets its own line: "still clocked in since ... ET -
  not in today's total" (review fix 2026-11-16). Alone, it still shows the
  section. Once closed it is paid next Monday as an older shift.
- Known gap, Sidd's call (not changed): "Total due today" counts every closed
  unpaid shift, including ones HC Field holds for time review (under 1
  minute or over 24 hours, App.js payShiftTimeIssue) and leaves out of
  "Mark week paid". The old Sunday "Total owed" did the same.
- Pay math untouched (shiftMinutes, payCents, fmtHm, usd byte for byte), still
  equal to HC Field App.js payMins / payCents / fmtHm / moneyCents. App.js
  line 1366 still says "Sunday payroll digest" in a comment (hc-field-app,
  comment only, change it with the next app edit).
- Tests: `node worker/test-payroll-digest.mjs` (12 checks, fake network: the
  week label at both DST edges at 12:00 and 13:00 UTC, Monday yes and Sunday
  no by New York weekday, the full section, the open due-week shift flag,
  the exact 14:00 and 13:59 open edges and 40:00 and 39:59 over-40 edges,
  midnight shifts at both DST edges, totals equal to the old Sunday math,
  App.js parity, soft failure, the read limit line, the real cron path,
  source pins). It reads ../hc-field-app/App.js like
  test-payroll-payment-safety. There are now 29 worker test files (30 with
  test-dashboard-client-security.mjs). 18 of 18 planted bugs caught after
  the review fixes.
- Ship (its own OK, claim the OPERATOR BOARD hc-dashboard line first):
  1. From `worker/`, `npx --no-install wrangler deployments list` must show
     0a0aee3f-afaa-4a19-8b1a-75c51ddd2907 at 100% (Secret Change on
     ceb54e96 = d7af6c5). WRITE DOWN the live id; it is the undo target. If
     it is anything else, merge that live branch in and rerun all 30 test
     files on an LF export before deploying.
  2. `cd worker && npx --no-install wrangler deploy` from this branch, at a
     quiet minute outside 11:45 to 12:15 UTC and not at :00. No secret
     changes. Check the new version is 100% and one */5 tick is Ok in
     `npx wrangler tail`.
  3. Move the lineage forward: fast-forward fix/claudia-chat-order-writes-switch
     (d7af6c5) to the deployed commit (`git merge --ff-only`, never a rebase
     or force push) and push THAT branch, never main. Record the new live id
     on the OPERATOR BOARD line.
  Live proof: the next Sunday digest has no payroll section and the next
  Monday digest (12:00 UTC) starts the section with "Payroll due today for".
  Undo: `npx --no-install wrangler rollback 0a0aee3f-afaa-4a19-8b1a-75c51ddd2907`
  (payroll goes back to Sundays; rolling back past another deploy also
  removes that deploy; 0a0aee3f is above the 657f45c0 floor).

## Crew delivery flow, phase A (built 2026-12-07, LOCAL ONLY)

Branch `feat/field-flow-phase-a`, cut from 69e1922 (the code of live
7cb17234; NEVER main). Plan: workspace
handoff-2026-12-07/field-delivery-flow/DELIVERY-DETAILS-AUTOFILL-PLAN.md,
slices A1 to A4 (release R1 ships them together). Server only, no app build,
no migration. Sidd's rule: no banner, push, lock-screen card or Telegram text
ever shows a phone number, a gate code, drop-off note text or the on-site
location.

- A1 privacy. The 'Delivery time confirmed' banner prints client, day and
  window only; `delivery_request.location` is gone from it (and from its
  unused telegramText). Migration 038 copies the location into
  orders.venue while it is set, so every banner that prints a destination
  goes through `bannerPlace(order, text)`: when the text equals the
  location (spaces collapsed, case ignored) it prints `venue_before`, else
  'the venue'. Tags go through `tagPlace` (venue_before, else nothing) and
  `venueTag` now takes the first SAFE word (safeTagWord: no digit, no @, no
  $), so a street number or a code is never a tag. Routing is unchanged:
  departureDestination still hands the location text to the router. The
  day-before scan and the card reader now read delivery_request so the
  swap can happen there too. Review fixes (2026-12-07, same branch): without
  the order (a failed card read) the card tag carries NO place, since the
  stored destination could be the mirror. A plan whose destination came
  from the venue (dest_source 'venue') prints from the order's CURRENT
  venue (`planPlace`), never the stored plan text, which can still be the
  old location for one tick after an edit; the card read selects
  dest_source. The window is free text too, so every banner prints it
  through `bannerWindow`: only when every number is a clock ('2', '10:30',
  '1030am'), at most 4 numbers and 8 digits, and no '@', '$', '#' or access
  word (gate, code, door, call, phone, suite and the like); otherwise
  'in HC Field' (the confirmation, the alerts, cannot_plan, the alt line,
  the day-before lines and pending proposals, the proposal banner). The
  three automatic Telegram texts that print orders.venue (the 8am digest,
  the debrief prompt, the shift summary) and the reply scan's
  reconfirmation tag now read delivery_request and go through tagPlace.
  Access details anywhere in a destination (second review fix, from the
  HC App H1 review; rebuilt in the fourth review, 2026-12-07): the
  delivery notes are free text and become the banner destination when the
  invoice address is incomplete, so `placeHasAccessDetails` makes
  `bannerPlace` print the clean venue_before, else the clean venue, else
  'the venue'. Every check first folds look-alikes (`foldLookalikes`:
  NFKC, so fullwidth digits become digits, and every dash form becomes
  '-'). Access details are: an '@'; a word never found in an address
  (code, passcode, password, keypad, combo, combination, lockbox, keybox,
  keysafe, buzz, buzzer, intercom, alarm, call, text, cell, phone, mobile,
  tel); a code word glued or compound (gatecode, keycode, code4417,
  Callbox, key box, key safe); gate, pin, door, entry, entrance, access,
  key, lock, lock box, callbox or opener with a 2+ digit number after it;
  '#' with 3+ digits; 7+ digits in one run, or 10+ split by slashes, with
  a ZIP+4, a Queens house number and street ordinals left out. Then the
  ALLOW LIST (fourth review, because every round of word rules missed a
  new phrasing): any number of 3 or more digits hides the place unless it
  sits in an address position: a house number before a street word
  (within 3 words: '290 Old Montauk Hwy', '525 W 24th St'), a number
  starting a comma part and followed by a word ('Studio 525, ...', 'The
  1896'), a state plus ZIP, a labeled number (Suite, Unit, Apt, Floor,
  Pier, Route, Exit, Studio, Building, Hall, Terminal, PO Box, I-495,
  NY-27) or a street ordinal. Three or more single digits spaced apart
  ('4 4 1 7') also hide. So a room or booth number, a date and a venue
  whose name ends in a number ('Tribeca 360') print the fallback on
  purpose (the safe direction). Known limits: a bare code at the start of
  a comma part followed by a word ('4417 at the gate') and a spelled-out
  code still print. `bannerWindow` folds the same way, runs the same word
  and code checks (textHasAccessWords) and allows up to 12 digits of
  clocks. The four Telegram place lines use `telegramPlace` (nothing when
  the place carries access details), and the 8am digest's notes fallback
  is skipped the same way. Customer names (fourth review, pre-existing):
  a phone, code or email typed into client_name never prints in the
  digest, the reconfirmation tags, the debrief, the shift summary, the
  delivery confirmation, the day-before lines and the unread-email line.
  The lock screen tag skips street words, compass letters and 'The'
  (`placeTagWord`: no more 'Doe / St').
  Fifth review (2026-12-07): a house number counts only when no filler
  word (the, then, and, at, to, up, through, use, enter and the like)
  sits between it and the street word, and never right after an entry
  verb (enter, punch, dial, press, type, key, input, ring, use, code), so
  '4417 then the side street' and 'Punch 4417 drive up path' hide. A
  labelled number leaves the word 'lbl' behind, so 'Route 27, 199 Main St'
  still reads 199 as a house number. A written-out state ('New York
  11968', 'N.Y. 11968') counts as state plus ZIP. `bannerName` keeps a
  name's safe words in order ('Maria Lopez (cell 631-555-0144)' prints
  'Maria Lopez', 'Smith Wedding 2026' prints 'Smith Wedding'), drops
  every word with a digit, '@' or '$' and every access word (glued ones
  too, 'gatecode'), and falls back to the surname only when what is left
  still trips the check ('Key Box' over two words); the surname is never
  an access word ('Unnamed' instead). Accepted limits, the safe
  direction: a '#' suite after a street word ('200 Park Ave #1700') and a
  town plus ZIP with no state ('Southampton 11968') print the fallback,
  since 'Dune Rd #4417' could be a gate code.
  Sixth review (2026-12-07): more entry phrasings ('punch in', 'key
  in', 'hit', 'push', 'tap', 'opens with', 'w/', 'Enter - 4417',
  'Enter...4417') stop a number from reading as a house number. A street
  word that is also a verb (drive, walk, way, path, place, loop, row,
  court, circle, square, plaza, trail, lane, terrace, pike, alley) counts
  only after a name word or before another street word ('12 Ocean Dr',
  '209 Court St'), never right after the number ('4417 drive up to the
  house'). A number that starts a comma part is a house number only when
  one to four name words follow it up to the part's end (no sentence
  word, verb-like street word or spot word such as gate, door, side or
  back; 'via' stays a name word for '200 Via Mizner'). That closed
  'Seaside Club, 4417 drive up to the barn', '4417 back gate' and '4417
  at the gate', which printed before (the old allowance took any number
  at a part's start followed by a word; the planted bug run found it).
  Short numbers side by side ('44 17', '4 4 17', '41 7') hide as one
  number. The window hides a code typed digit by digit or in pairs
  ('4-4-1-7', '21 12'; 'Dec 12 2 pm' still prints). A contact name never
  starts with a label word (Ph, Mob, Ext, X, Dial, Enter, Punch, Box,
  Wifi, Fax, or anything the place check flags, such as 'Gatecode'). The
  lock screen tag skips filler words ('1221 Avenue of the Americas' tags
  'Americas'). Hidden by mistake before and printing again: 'T-Mobile
  Arena' (a hyphen-joined word is part of a name) and '7-Eleven' (a name
  with no access details prints its last word as typed). Accepted, the
  safe direction: a venue named with an access word ('Last Call', 'Tel
  Aviv') prints the fallback. Accepted, the other direction: a code at a
  part's start followed only by name words ('Seaside Club, 4417 Dune')
  still prints.
  Seventh review (2026-12-07): 'the NNNN' counts as a venue name only
  when it is the whole part ('The 1896, 592 Johnson Ave'), so 'The 4417
  at the side door' hides. A spot word (back, side, front, rear, gate,
  door, garage, dock, loading) right before a verb-like street word is
  not a name word ('4417 back way in', '4417 side drive up to the
  house'). An entry verb (with 'in', '-in' or glue such as '*', '=', '>'
  or '~') right before a number of 3 or more digits always hides, in
  capitals too ('PUNCH IN 44170' had read as an Indiana ZIP). Digits
  split by commas or dots ('4, 4, 1, 7', 'Pin 4,4,1,7', '44, 17') hide,
  in the window too. More phone labels are never a contact name (Txt,
  SMS, WhatsApp, Cellphone, Landline, Direct, Main and the like; Reach
  and Ring are lead-in words; a '#' is stripped). Hidden by mistake in
  the sixth round and printing again: a street name of up to five words,
  joined by 'of' or 'of the', that ends its part in a street word that
  is not also a verb ('400 Head of Pond Rd', '135 Two Holes of Water
  Rd', '1000 Martin Luther King Jr Blvd'), a curly apostrophe (folded to
  a plain one, 'Captain's Neck Ln'), '&', '+', 'and' or 'of' between
  part words ('620 Loft & Garden'), and a day of the month before a time
  range in the window ('Dec 12 2-4pm', 'Sat 12/12 2-4pm', 'Jan 9
  12-2pm'; 'Sat 21 12' still hides). Known limit: a code followed by a
  name word and then a verb-like street word ('4417 main drive to the
  barn') still prints.
  Eighth review (2026-12-08): the spot word rule applies only to the
  word right after the number. A later name word may be a spot word when
  its verb-like street word ends the part, since that is a street name
  ('Oheka Castle, 135 West Gate Drive, Huntington', '150 Stone Gate
  Lane', '120 Harbor Side Drive' print again); '4417 north side drive up
  to the house' still hides. 'of' never joins name words right after a
  spot word, 'left' or 'right' ('4417 opens rear of Dune Rd'), and open,
  opens, unlock and unlocks are sentence words. The window prints a
  one-digit day before a one-digit range ('Saturday, December 5, 1-3
  PM'), a day before 'noon' or before 'or' and an hour ('Dec 11, 12
  noon', 'Dec 12, 2 or 3pm'), the minutes of one clock beside the next
  hour ('9.30, 10.30', '2:30, 3') and a short list of hours ending in am
  or pm ('2, 3 or 4 pm'); '44, 17', '12.44, 17' and 'Mon 4/4 1-7' still
  hide. A contact name is never a messaging app or label word (FaceTime,
  Signal, Email, Work, Home, Alt, Emergency, Primary, Backup and the
  like), a doorbell ('Ring the bell') or a single letter ('C: 631...');
  joining words after a lead-in word are skipped and a slash splits
  words ('Call or text Maria', 'Call/text Maria' and 'Reach out to Ana'
  name Maria and Ana). Accepted, the safe direction: an initial before a
  surname ('J. Smith') names nobody.
  Ninth review (2026-12-09): directions verbs and who-goes words after
  a number are sentence words (take, go, follow, try, come, bring, get,
  deliver, pull, out, vendor, staff, crew; not 'head', for '400 Head of
  Pond Rd'), so 'Pool house, 4417 take side path' and '4417 out back
  way' hide again (round 8's later spot word rule had let them print).
  open, opens, unlock and unlocks before a code are entry verbs ('Pool
  house unlock 4417 Dune Rd'; 'Open 24/7' prints the fallback, since
  '24/7' reads as one 3-digit number), and a position
  word (end, top, bottom, corner) never takes 'of' after it and is a spot
  word at a part's start ('4417 end of Dune Rd'). A window's list of
  hours prints only when every hour is 1 to 12 ('4, 4 or 17 pm' and '0, 4
  or 7 pm' hide). More labels and pronouns name nobody (Line, Personal,
  Daytime, Evening, Weekend, Extension, Unit, Apt, Suite, Owner, me, her,
  them, TBC and the like; 'Day' too), and a joining word counts only after
  a lead-in word: a contact that starts with one ('To be confirmed', 'In
  charge: Jen', 'Or Cohen') names nobody, while '&', '/' or '-' alone are
  skipped as punctuation ('- Maria Lopez' names Maria).
  Tenth review (2026-12-09): a word that names the code right after it
  at the start of a part hides the place (pin, key, keys, access,
  opener, padlock, fob, disarm, arm, deadbolt, smartlock, latch, code,
  combo, passcode, password: 'Back barn, 4417 pin', 'Seaside Club, 4417
  key pad', '12 Dune Rd, Southampton, NY 11968, 4417 access'). These
  printed in the cannot-plan push, LEAVE NOW, ARRIVAL MISSED, the
  day-before line, the 8am digest and the Time change? email quote
  whenever the notes stood in for an unread invoice address. '12 Pin Oak
  Ln' and '6 Key West Ln' still print (read as a street number first).
  Time-of-day and self words name nobody (Morning, Afternoon, Weeknight,
  Evenings, Nights, Days, Weekends, Weekdays, Mine, Myself, Self, You,
  Pending, Same, pw, pwd, Pass).
  Eleventh review (2026-12-09): the code words also hide in the plural
  and glued ('4417 padlocks', '4417 latches', '4417 pinpad', '4417
  keyfob', '4417 keycard', '4417 combolock'), and security, star, pound,
  hash and alarm join them. A keypad label right before the code hides
  it ('key pad 4417 Dune Rd', 'Pin pad 4417', 'fob 4417', 'padlock
  4417'). A US address ends at its ZIP, so a part that starts with a 3+
  digit number right after a state plus ZIP hides the place ('..., NY
  11968, 4417 Main'). Invisible format characters (zero-width space and
  joiners, word joiner, soft hyphen, BOM) are dropped before every check,
  so a code typed with one between its digits reads as 4417, in the
  window too. More labels name nobody (AM, PM, a.m., p.m., Morn, Nite,
  Wknd, Before, After, Until, Till, Texts, Calls, Msg, VM, Voicemail),
  and 'only' is a joining word after a lead-in ('Call only Jen' names
  Jen, 'Only Jen' nobody). Eve, Pam, Amy and Tillie still print. Accepted,
  the safe side (as before): a venue named with a code word ('Lockbox
  Cafe') prints the fallback.
  Not covered, on purpose: the owner's own Claudia chat answers (he asks,
  the model reads the order list) and the customer's reconfirmation email
  (Sidd kept its Drop off line).
- A2 card and late words. En route the card headline reads
  'ETA 1:48 | due 2:00' (no AM or PM, both clocks side by side) and, once
  the due time passes while still driving, 'Late 6m' (lateMinutes counted
  from the due time; build 44 prints the headline first and colors Late
  red, so no app build). 'due' is the ALARM time (`alarmArriveMs`): the
  earlier of arrive_at and a pending 042 coordinator time (alt_arrive_at),
  the same rule the scan's alarm uses, so the card reader now selects
  alt_arrive_at. The running-late push body reads
  'ETA 2:12 PM, due 2:00 PM. Call Maria from HC Field.' The first name comes
  from `confirmedContactFirstName`, which rides on
  `confirmedSameDayRequest`, a port of the phone's crew gate
  (hc-field-dropoff/lib/order-delivery-details.js confirmedDeliveryWindow):
  owner or email source, status confirmed, a valid checked_at, a window,
  the request date equal to the order's day (delivery_at_utc, else
  event_start_at), and a checked QuickBooks invoice that agrees on date and
  window. Only the first word, digit-filtered by safeTagWord; a title or
  lead word (Dr, Mrs, Chef, Ask for, the) is skipped and a role (front desk,
  security, manager, TBD, and two-word roles such as Event manager,
  Catering Manager, Wedding planner or Banquet captain, fourth review) is
  no name at all; otherwise
  'Call the venue from HC Field.' Never a phone number. The worker's order
  reads do not carry external_invoice_id, so it is stricter than the phone
  there, never looser.
- A3 the card follows the next unfinished job. Before, the card took the
  first planned-or-arrived row by leave-by, so on a two-stop day it stuck
  on job 1's "On site" all day. Now `nextCardPlan` picks a just-arrived row
  only for 30 minutes (CARD_ARRIVED_HOLD_MS) after its arrival stamp, else
  the next planned row by leave-by. The scan stamps `alerts.arrived_at`
  (existing alerts jsonb, no schema change) once, on the tick the state
  flips to arrived, guarded on the key still being null, and again on a
  later tick while the crew's GPS is still at the stop if that write
  failed; a new time and an undecided coordinator time both keep the stamp.
  The hold ends early once a planned job still due after the arrival
  must be on the road within 15 minutes (CARD_NEXT_LEAVE_MARGIN_MS), so
  a tight second stop counts down, or shows Late, instead of saying On
  site. For a job whose boxes are still at the garage that is its
  leave-by (measured from the garage). For a job whose boxes are already
  on the van (movement 'departed', the usual multi-stop day) the garage
  leave-by passed before the crew reached stop 1, so it is its own ETA
  plus 15 minutes reaching its due time (the alarm's time), or with no
  ETA the due time itself 15 minutes away (third review). 'Still due' reads the job's arrival times (the later of arrive_at
  and a pending alt_arrive_at), not its leave-by: a job 2 whose leave-by
  passed while the crew drove to job 1 is late, not stale. Only a job
  whose every arrival time was already behind the crew when they arrived
  is stale and never cuts the hold. Arrived rows are frozen:
  movement stays 'arrived', no ETA, no en_route_shift_id, no route refresh
  (as before), and the card reader forces On site for them, so it never
  shows an ETA back to job 1. The card read now selects alerts and reads up
  to 20 rows. A row that arrived before this release has no stamp and is
  simply never shown again. Two vans in one market still share one card
  (the card is cached per market), a known limit.
  Fourth and fifth reviews (2026-12-07): `boxesOnVan` says the boxes are
  on the van when movement is 'departed', or the GPS SAW them leave today
  (alerts.left_garage_at) and has since gone quiet ('unknown', or
  'nobody' after a clock-out). A garage visit alone (pickup_seen_at,
  usually stamped at the clock-in AT the garage) is NOT enough: a phone
  sitting still at the garage reads 'unknown' too, so the fourth review's
  pickup rule silenced the whole late ladder in exactly the Pridwin case.
  The scan stamps alerts.left_garage_at once (existing alerts jsonb, no
  schema change), on the first tick movement is 'departed' on the job's
  own day, guarded on the key still being null; a new time on the same
  day and an undecided coordinator time keep it, a new day drops it. The
  card reads boxesOnVan as en route ('En route', then 'Late 6m'), the
  hold rule uses the job's own ETA for it, and the card read selects
  alerts (not pickup_seen_at). The scan's alert ladder treats the same
  case as departed, so a quiet iPhone parked at a stop never gets
  'Nobody has left the garage', and ARRIVAL MISSED then says 'The boxes
  left the NJ garage by 10:45 AM ...' ('by': the stamp is the first
  5-minute tick that saw it). The pickup stamp is written only on the
  job's own day (a prep-day garage visit the day before stamps nothing
  on tomorrow's job, an older bug), and a GPS pickup from another day is
  ignored and replaced by today's (compare-and-set on the old value; a
  crew tap is never overwritten). A planned job due BEFORE a job the
  crew already reached (done or skipped with no arrival seen, for
  example outside the 300 m circle at a big site) is passed: a reached
  job counts by its alarm time (alarmArriveMs), so a pending time on it
  never hides the real next stop. A passed job never cuts a hold and is
  never picked again. Known limit: a job done out of due order can drop
  off the card.
  Sixth review (2026-12-07): the departure stamp counts only while it
  is true. alerts.left_garage_shift records which shift carried the
  boxes. Only GPS points from the job's own day are evidence (a prep
  shift left open overnight still carries last evening's garage visit
  after midnight). A shift stamps it only when it reads 'departed' today
  and its OWN trail today shows the garage, or the crew tapped Left the
  garage today (with no garage: a shift clocked in today). Every tick the
  scan CLEARS it when that shift's newest point is within 400 m of the
  garage and newer than the stamp (a lunch run, a return for the next
  load; fresh or not, since a phone that came back and went still sends
  nothing more), when it is from another day, or when no pickup is held
  (the owner's Undo with nothing to re-stamp it). A clear whose write
  fails still counts for that tick (the safe side). The sixth review
  also let `boxesOnVan` count 'at_origin' beside a kept stamp (read as
  another crew at the garage); the seventh review took that back
  (below). The card ignores a stamp from another day until the
  scan clears it. 'Moving, no pickup' counts only on the job's own day
  and only for a shift clocked in that day: the fifth review's plan-day
  pickup rule had made it fire for tomorrow's job whenever a crew was six
  hours away from the garage today, and at night for a shift left open
  overnight (the live version stamped every upcoming job at any garage
  visit, so it never fired early there). ARRIVAL MISSED says the time the
  alarm used (an older bug: it printed the time on file when an earlier
  coordinator time was pending).
  Seventh review (2026-12-07): only a quiet phone counts. `boxesOnVan`
  is true for 'departed', or for a kept stamp beside 'unknown', never
  'nobody' or 'at_origin'. The scan also clears the stamp when the shift
  that carried the boxes is no longer on shift (clocked out at the venue
  or on the road: a later job's boxes may still be at the garage), when
  the stamp names no shift, and when ANY other crew on shift was last
  seen near the garage, fresh or not (the shift that drove off may be a
  helper on a lunch run or an errand while the driver is still loading,
  and a still phone sends no points). Each of those gets the full garage
  ladder, as on the live version: a nag too many, never a silent late
  job. A shift whose GPS read fails this tick keeps the stamp, but the
  stamp silences nothing for that tick. ARRIVAL MISSED takes its GPS
  time from the stamp's shift (a prep worker's fresh point is not the
  van's).
  The stamp is not written while any crew is near the garage (the
  next tick would only clear it again).
  Eighth review (2026-12-08): one departure vouches for ONE job. Every
  garage visit holds a pickup on every job of the day, so a van leaving
  with job 1's boxes silenced job 2's whole garage ladder while job 2's
  boxes sat at the garage. The stamp is now written, and kept, only on
  the planned job in that market and day that is due first (by its alarm
  time, ties by order id), among the jobs this tick plans: a stale row of
  a cancelled or moved job blocks nothing, and a plan made this tick
  counts. A later job is stamped once the earlier ones arrive and the van
  moves on. A failed read of the plans stops the tick (before, every row
  looked new: an arrived job was planned again and every stamp was
  cleared). A failed shifts read reads as nobody on shift (the full
  ladder, as on the live version) but neither clears nor writes the
  stamp, and the stamp silences nothing that tick. Where a shift is comes
  from its newest GPS point ever: the six hour trail's newest, else one
  more read with no time bound (once per shift per tick); the clock-in
  spot counts only for a shift that never sent a point, and a failed
  one-point read counts as an unread shift. So a crew who clocked in at
  the garage and then sat still at a stop for six hours is no longer read
  as standing at the garage. ARRIVAL MISSED reads the stamp for its words
  even on an unread tick (that rule only picks the ladder stage), and its
  GPS time is a real point of the van's shift, never its clock-in time.
  Ninth review (2026-12-09): and the van must really move on. Once an
  earlier job of the day has arrived, a shift vouches for the next job
  only with a GPS point of its own that is newer than the latest arrival
  stamp and more than 800 m from every arrived stop of that market and
  day (an arrived row with no stamp counts by its place). Before, a crew
  parked at job 1 read 'departed' for job 2 (pickup held, away from the
  garage), job 2 was stamped there, and once the parked phone went quiet
  job 2's whole garage ladder (LEAVE NOW, Late 10 to 180) was silent while
  its boxes sat at the garage. A stamp whose shift is still at, or back
  at, a reached stop is cleared. An arrival stamped this tick counts for
  the later jobs in the same tick (kept in memory even when its write
  fails), so a second phone in the van that went quiet just before the
  arrival vouches for nothing. ARRIVAL MISSED on a tick whose open shifts
  read fails takes its words from the kept stamp (it said 'nobody has
  left the NJ garage').
  Ninth review follow-up (2026-12-09, the departure lens and its
  skeptic): one TRIP vouches for one job, for good. The stamp also
  records the trip (alerts.left_garage_dep = shift|gps|<the shift's
  newest point within 600 m of the garage>, or shift|claim|<pickup
  time> after a crew tap, or shift|clockin|<clock-in> where there is no
  garage). A trip already on another job of that market and day (a live
  stamp, a cleared one, or one on a job that arrived) never stamps
  another job; the same trip is the same shift with a time at most 15
  minutes newer, or another shift within 15 minutes
  (DEPARTURE_SAME_TRIP_MS: two phones in one van leave together; before
  this a helper's phone vouched for job 2 on the very tick the driver's
  vouched for job 1). A clear, a new time and a coordinator time keep
  the trip on the row. So a van parked at stop 1, or driving on from it,
  never vouches for job 2 with the trip that carried job 1, and a time
  change while the van is out only clears the stamp; only a new garage
  visit and departure stamps job 2. The job a trip vouches for is the
  one that must LEAVE first (leave-by, then due time, then order id),
  not the one due first: a ferry job due later can leave earlier, and on
  a two-van day each van's job is the one whose boxes it took. A job
  already stamped by another shift is skipped. A tick that read no shift
  for the job (a failed shifts read, or a failed GPS read of a shift)
  keeps the saved movement and ETA instead of writing 'nobody' (the card
  had flipped to a garage Late count for one tick). When the stamp alone
  speaks for the boxes, ARRIVAL MISSED prints the stamp's own shift's GPS
  time or 'no GPS', never a helper's. A clock-in origin reads without
  'the' ('Nobody has left where Lian clocked in.').
  Tenth review (2026-12-09): a GPS-only departure vouches for a job only
  when it is the day's last open job. Three reviewer days still silenced
  a late job while its boxes sat at the garage: two phones in one van
  whose garage points were more than 15 minutes apart (two trips), a van
  leaving early with a later job's boxes (put on the earlier job), and a
  trip the GPS never wrote on job 1 (its phone quiet on the way out) that
  looked new once job 1 arrived. So a GPS trip (or a clock-in trip with
  no garage) stamps a job only when (1) no other job of that market and
  day is still open (anything not arrived or closed is open, a job that
  cannot be planned or has no plan row included) and (2) the trip's own
  garage visit is newer than the arrival time of every job of the day
  already done (a done job with no arrival time blocks it). A stamp that
  fails the same test is cleared (its trip id stays). The crew's own
  'Left the garage' tap on THAT job today is no guess and is not limited
  by this rule (the older rules still apply: one trip one job, ranked by
  leave-by, the van moved on from a reached stop).
  Eleventh review (2026-12-09): (1) the jobs already done today are read
  from the plans too, not only from this tick's orders. A job the owner
  marks Fulfilled or Completed in HC App after it arrived leaves the
  orders read but keeps its plan row; since the tenth review the trip
  that carried it then counted as fresh and stamped the next job while
  the van sat at the stop, so job 2's ladder went silent once the phone
  went quiet. The reached stops of the moved-on rule count such a job
  too. (2) An arrived or closed state is kept only on its own plan day
  and only with an arrival on that day (also on the live version): a job
  whose date moved after it arrived plans fresh on its new day instead
  of reading arrived all day with no LEAVE NOW, no late ladder and no
  ARRIVAL MISSED. Its arrival stamp then moves to alerts.arrived_prev_at
  (kept through a new time and a coordinator time), read only by the trip
  rule, so the van that carried that job's boxes today still cannot
  vouch for another job of the old day. A crew at today's stop never
  flips tomorrow's job at the same venue to arrived. (3) With no garage
  (Las Vegas) each crew is measured from ITS OWN clock-in spot, in
  movementState and in the stamp rule. The market's origin is the first
  crew's clock-in, so a second crew who clocked in at home 5 km away read
  'departed' all day without moving: the next job's ladder went quiet,
  its stamp kept it silent, and ARRIVAL MISSED said the boxes left. The
  route still starts at the market's origin.
  Twelfth review (2026-12-12), after merging the live worker dfc63a5 (the
  app time is the crew time, the customer's own time keeps its hour):
  (1) One clock. `alarmArriveMs` mixed two clocks: a pending coordinator
  time (a crew time) was compared bare with the time on file (the
  customer's). It is now the scan's own `arriveMs`: the earlier of the
  time on file and the coordinator time plus `planBufferSeconds` (3600
  when the column is missing), and null when there is no time on file
  (the scan plans nothing then). The card reader selects `buffer_seconds`,
  drive_seconds and has_ferry. The card's due, running late, ARRIVAL
  MISSED, `nextCardPlan` and the heading rank all read it. Tests:
  test-departure-plan.mjs 16 (card, running late, ARRIVAL MISSED
  on a cushioned job with a pending time), 10b2 (the alt rows now carry
  crew times), test-departure-scan.mjs 5b, 5e and 13c (the select pins
  buffer_seconds). (2) `nextCardPlan` hid a late owner-set job behind an
  earlier reached cushioned job: a job now counts as passed only when it
  is earlier than the reached job on BOTH the customer's and the crew's
  clock. Test: 16 (one cushioned and one owner job, the late one shows;
  one earlier on both stays hidden). (3) A short errand plus a quiet phone
  silenced the ladder. The departure stamp now (a) expires: it counts only
  while now is within drive_seconds, the ferry allowance and 30 minutes of
  its time (`departureStampActive`, used by `boxesOnVan`, the scan and the
  card reader; a row with no drive time counts for nothing), and the scan
  clears an expired stamp (the trip id stays); (b) needs progress before it
  is written: the crew's newest point at least 5 km from every spot the
  boxes could still be, or nearer the venue than the nearest of them
  (`tripProgress`); (c) is not written before leave-by less 90 minutes
  (`DEPARTURE_EARLIEST_MS`, an addition beyond the review, so a 7 AM
  errand cannot make a long-drive stamp). ARRIVAL MISSED prints 'the boxes
  left ... by' only while the stamp is active, else 'nobody has left'.
  Tests: 16 (expiry edges, progress), 5k (errand, hours-early phone,
  expiry, the ARRIVAL MISSED words), 5c to 5h now use stamps inside their
  window and 8 km trips. (4) A job removed from the orders read (fulfilled
  or cancelled before an arrival) left its plan row open, so the van's
  trip vouched for the next job. Chosen fix: an open plan row (any state
  but arrived or closed) of the same market and day now blocks the GPS
  stamp even when its order is not in this tick's read (`otherOpenJob`).
  The cost is the safe side: garage nags run for the day's other job while
  the phone is quiet, until that stale row is closed or arrives; the crew's
  own 'Left the garage' tap still stamps. The eighth review's 'a stale row
  blocks nothing' still holds for the first-due ranking (`headingFor`),
  not for this blocker. Test: 5k (c) and 5f. (5) Las Vegas, second crew
  who clocked in elsewhere and drove to the hub read 'departed'. A crew
  is departed only when over 800 m from BOTH its own clock-in and the
  market origin (`movedOffBothPoints`, shared by `movementState` and the
  scan's `movedOffClockIn`). Tests: 16 and 5k (d). (6) `nextCardPlan`
  `dueAfter`: a planned job already past its due time cuts the 30 minute
  On site hold (10b2 before2 and both2). (7) `dayInZone` builds one
  Intl.DateTimeFormat per zone, not one per GPS point (a scan of 8 jobs,
  4 shifts and 240 points built 7801 formatters and took 3.0 s; now 25 and
  0.55 s). Test: 5k (e) counts constructions. (8) Venue nouns (loading,
  dock, valet, parking, garage, hotel, guest and similar) are no contact
  first name. Test: 14c list. Scratch reproductions of all of these are
  recorded in the round 13 report.
  Thirteenth review (2026-12-12): an errand cannot silence the late ladder
  for a whole drive. A 12 km errand 35 minutes before leave-by, with a phone
  that went quiet after 6 minutes (nothing since, and no point back at the
  garage), stamped 'boxes on the van' and, for a 3h05 drive plus a ferry,
  hid LEAVE NOW and Late 10 to 180 until 3h45 after leave-by (the first
  banner came after the due time; ARRIVAL MISSED said 'The boxes left ...
  by', which was false; the card read En route; the owner's Undo did not
  clear it). (1) `departureStampActive` now ends at the EARLIER of the old
  window (stamp plus drive plus ferry plus 30 minutes) and 10 minutes after
  the LATER of the stamp and the garage leave-by
  (`DEPARTURE_STAMP_AFTER_LEAVE_BY_MS`). A stamp written before leave-by
  (van left early) holds to leave-by plus 10 minutes; one written after it
  (van left late) holds 10 minutes from itself. So the ladder (LEAVE NOW,
  Late 10, 30, 60) resumes within minutes of leave-by and the first late
  banner is the next 5 minute tick after the cap. The cost is the safe side:
  a van really en route whose phone died gets the ordinary Late banners
  from about 15 minutes after leave-by (the live version's behavior). The
  row now carries `leave_by_at` into every caller: both stampRow objects in
  the scan (the ladder and the words), the scan's own expiry check, and the
  card reader (which already selected it; `nextCardPlan` rows carry it). A
  row with NO leave_by_at (older callers and tests) keeps the drive window
  alone; one with an unreadable leave_by_at counts for nothing. A GPS
  'departed' reading needs no stamp, so a live phone is not affected. (2)
  ARRIVAL MISSED says 'The boxes left the NJ garage by ...' on a stamp alone
  only when the stamp's shift sent a GPS point AFTER the stamp (`stampBacked`
  in the scan). A tick that could not read that shift keeps the stamp's
  words (nothing to check against); otherwise it reads 'nobody has left'.
  Tests: test-departure-plan.mjs 16 (the cap's edges, no leave_by_at, a bad
  leave_by_at, a stamp after leave-by, a short drive, boxesOnVan), scan 5c
  (the quiet phone at 15:00Z inside the cap, the same row at 15:25Z gets Late
  30 and the stamp is cleared, ARRIVAL MISSED words on an unread tick, and
  'nobody has left' for a stamp the phone never backed up), 5k (b) (the new
  window edge, one minute past it), new 5l (the whole errand day tick by
  tick: Late 10 at 15:10Z and Late 30 at 15:25Z, nothing before), and 5e to
  5h and 13d re-timed so their stamps are still live (leave-by near the
  tick, or a van that left late). All three new checks fail on fd6d195
  (the round 12 commit).
  Fifteenth review (2026-12-12), from the round 14 review: ARRIVAL MISSED
  said 'The boxes left the NJ garage' for a job whose boxes never left, and
  the same bug kept that job's whole garage ladder silent. Two vans (Ann,
  Bob) clocked in at the garage; Ann drove off with job 1 and parked at
  stop 1 with a live phone; Bob sat at the garage with job 2's boxes. A
  plan row's movement is the strongest reading of ANY crew in the market,
  and Ann read 'departed' for job 2 too (away from the garage, and every
  garage visit holds a pickup on every job of the day). So job 2 had no
  LEAVE NOW and no Late nags, its running late ETA was Ann's, and at the due
  time ARRIVAL MISSED printed 'The boxes left the NJ garage. ... no arrival
  has been seen. Call the venue now.' (a Las Vegas crew that clocked in at
  home and drove to the hub printed 'The boxes left where Lian clocked in').
  (1) The shift loop no longer picks the movement; it keeps each shift's
  reading in `shiftFacts` (`state`, `shift`) and the movement is picked
  after the loop, once the one-job-per-trip helpers (rankOf to tripMayVouch,
  moved up unchanged above the pick) exist. A shift reading 'departed'
  counts as departed for THIS job (`carriesThisJob`) when the crew tapped
  'Left the garage' on this job, or NO other crew was last seen near the
  garage (fresh or not, the stamp's `otherAtGarage` rule: a lone van may be
  carrying both loads, so a live phone still keeps job 2's ladder quiet, as
  before), or this is the job that shift's trip is for (`onItsWayHere`:
  headingFor, movedOn, trip neither spent on another job nor older than an
  arrival of the day; a shift with no trip id only while no job of the day
  has been reached). Otherwise it reads 'at_origin' for this job: the
  garage ladder runs, no ETA, no en route shift, the card reads the garage.
  Of two departed shifts the one on its way to the job is the mover (its
  position makes the ETA). (2) ARRIVAL MISSED says 'The boxes left' only when
  the boxes are vouched for: a live departure stamp (written under the
  one-job rule) or a trip that passes tripMayVouch now, or the crew's tap;
  never in a market with no garage (a crew moving off its clock-in spot
  says nothing about the boxes). Any other departure says 'A crew left the
  NJ garage, but nobody has confirmed these boxes were on that van.'
  (`crewLeft`, `movementVouched`, `stampVouches`); a departure the phone
  never backed up still says 'nobody has left'. Cost, the safe side: with
  two crews, one at the garage, a van really en route for the first job
  gets the garage nags for the SECOND job (a nag too many), and a lone van
  parked at an earlier stop still keeps the later job quiet while its phone
  is live (unchanged, tested). Test: scan 5m (a) Late 30 and 'Nobody has
  left the NJ garage' with the row at_origin and no ETA, (b) ARRIVAL MISSED
  'nobody has left' and never 'boxes left', (c) the lone van control and
  its new 'A crew left' words, (d) Bob really driving to the job is
  stamped and is the mover, (e) a crew tap is taken at its word, (f) the
  Las Vegas words. It fails on b4e1e98. All 30 files pass on an LF export.
- A4 day-before crew line. The crew's 6 PM line for a job adds
  ' · Ask for Maria' and ' · Drop-off notes in the app', both only when
  `confirmedSameDayRequest` passes (the phone's crew gate, so the pointer
  never sends the crew to notes the app will not show them). The name is
  the first word, digit-filtered, with the same title and role rules. The
  notes' text never leaves `hasDropoffNotes` (pinned byte for byte in
  test-banner-privacy.mjs), which says yes only for a string that is not
  blank, so cleared or empty notes never point. The pointer also needs the
  worker secret CREW_NOTES_POINTER = on (documented in wrangler.toml);
  leave it unset until HC Field build 45 (plan F1) shows the notes and 075
  is live, or the crew are sent to an empty screen. The 'Ask for' part does
  not depend on it. The owner and manager body is unchanged. The
  day-before order read now also selects event_start_at and
  invoice_fulfillment for the gate.
- Known limits (not fixed here): no undo for a mistaken arrival (migration
  040 has no arrived-to-planned path, so a wrong arrival freezes the row;
  needs a new numbered migration and an owner control in the app). The
  phone's own departure alarm title (hc-field-dropoff App.js, about line
  5546) prints its own text and is a separate HC Field fix. The owner's
  Time change? banner quotes the coordinator's email line only when
  placeHasAccessDetails finds nothing in it (else the time alone). A window like '1030-1130am' (no am or pm right after the
  first number) prints as 'in HC Field'. Two older bugs found in the
  fifth review, the same on 69e1922, left for their own change: (1) the
  crew-tap echo decides 'left the garage' versus 'on my way' by comparing
  pickup_seen_at with ack_at, and 040's tap keeps an earlier pickup time
  (coalesce), so a Left the garage tap after a GPS pickup is echoed as
  'tapped On my way', and ARRIVAL MISSED's tap branch prints the pickup
  time, not the tap time (fix: decide from the pickup_source change and
  print ack_at). (2) A stop skipped with no arrival seen keeps getting a
  'Running late' push every 30 minutes for the rest of the shift, with an
  ETA from wherever the crew are, even after a later stop (the card's
  passed rule drops it; the scan has no equivalent).
  Known limits after the seventh review: (1) movement is still the
  strongest single shift, and a job's pickup counts for every shift, so
  a second crew away from the garage reads 'departed' for the day's jobs
  once anyone picked up (pre-existing). (2) A crew tap from another day
  is kept (pre-existing, fifth review). (3) A clock-out before an
  arrival is seen, and a prep worker at the garage while the driver is
  out and quiet, get the garage ladder again (the same nags as the live
  version, the safe side). (4) A shift clocked in just before midnight
  whose first point after midnight is already far from the garage gets
  early garage nags (the safe side). (5) Pre-existing, the same on the
  live version: the card ignores a crew's 'Left the garage' tap made
  with location off; two vans leaving in the same 5-minute tick share
  one stamp holder; and ARRIVAL MISSED can be swallowed as a duplicate
  after the owner taps Keep on a coordinator time that had already
  fired it.
  Known limits after the eighth review: (1) a van carrying two jobs'
  boxes gets the garage nags for the second job while its phone is quiet
  (the live version's behavior, the safe side). (2) A planned job the
  crew skipped with no arrival seen stays the first due for the rest of
  the day, so later jobs keep the garage ladder while the phone is quiet
  (the safe side). (3) A plan made for the first time on the same tick
  the van leaves counts only when its order is read before the later
  job's; the next tick corrects it. (4) ARRIVAL MISSED for a later job
  says the boxes left the NJ garage 'by' the time the van left the
  earlier stop: true, but later than the real time.
  Known limits after the ninth review: (1) two jobs whose stops are less
  than 800 m apart get job 2's garage nags while the van drives between
  them (it arrives within minutes; the safe side). (2) A van carrying
  two jobs' boxes on one trip gets job 2's garage nags whenever its phone
  is quiet ('Nobody has left the NJ garage'), as on the live version; in
  Las Vegas, with no garage, every job after the first does ('Nobody has
  left where Lian clocked in'). The safe side, a nag too many, never a
  silent late job. (3) Two vans that leave the garage within 15 minutes
  of each other read as one trip: the second van's job keeps its garage
  ladder while its phone is quiet (the safe side). (4) The crew's reset
  tap (reset_departure, migration 040) may wipe the trip from the row;
  the next departure then counts as new (as before this review).
  Known limits after the tenth review: (1) while two or more jobs of a
  market and day are open, a GPS departure stamps nothing, so every open
  job gets its garage nags whenever the van's phone is quiet, unless the
  crew taps 'Left the garage' on that job (the live version's behavior,
  the safe side). This covers two-van days too. (2) A crew carrying two
  loads that taps both jobs still gets job 2's nags while job 1 is open
  (the ranking and one-trip rules hold job 2 back). (3) A van that came
  back to the garage and left again with its phone quiet on the way out
  gets the garage ladder until a fresh point is seen (the safe side).
  (4) A closed job with no arrival time blocks GPS stamps for the rest of
  the day (the safe side).
  Known limits after the eleventh review: (1) while a phone reports live
  from away from the garage after today's pickup, every open job of the
  day reads 'departed' (movement is the strongest single shift, and a
  pickup counts for every job), so the garage ladder waits and only
  running late and missed can fire until the phone goes quiet or the van
  is back at the garage. A van parked at job 1 with a live phone gets no
  'Nobody has left the garage' for job 2 (since the fifth review; the
  stamp, fixed above, is what kept it silent after the phone went
  quiet). In Las Vegas the same holds for a crew that drove off from its
  own clock-in spot. (2) A row the live version flipped to arrived for
  tomorrow's job at a venue the crew visited today (no arrival stamp,
  plan date already tomorrow) still reads arrived on its day; new rows
  cannot. (3) Left for its own change (found in this round, the same on
  the live version): the orders and plans reads are bounded by the New
  York date, so a Las Vegas job after 9 PM Pacific drops out of the scan.
  Known limits after the twelfth review: (1) PRE-EXISTING LIVE DEFECT,
  not fixed here, for a follow-up: the 300 m arrival freeze. The scan flips
  EVERY planned job at a venue to arrived when any crew member is within
  300 m of it, and migration 040 has no undo for an arrival. Scenarios:
  the same-venue New York two-job Javits day (job 1 reached, job 2 at the
  same hall is frozen as arrived at once, so its LEAVE NOW, late ladder and
  ARRIVAL MISSED stop); and the Las Vegas staffing-phone-at-venue case (a
  crew phone already standing at the resort for staffing flips the day's
  delivery there to arrived before the boxes come). Needs a numbered
  migration for an arrived-to-planned path plus an owner control, or a
  per-job arrival rule (the van must carry that job's boxes). (2) A stale
  open plan row now blocks the GPS stamp until it is closed or arrives
  (see (4) above), so a cancelled job with an open row costs the day's
  other jobs garage nags while the phone is quiet. (3) A stamp that
  expired is cleared, so ARRIVAL MISSED for a van that really did leave
  hours ago but never reached the stop reads 'nobody has left'. (4) An
  errand 5 km or more from the garage with a quiet phone still stamps; the
  window used to run out only after the whole drive (a silent late job,
  fixed in the thirteenth review below: it now runs out 10 minutes after
  leave-by).
- Tests: `node worker/test-banner-privacy.mjs` (new: a source pin that no
  push builder or Telegram builder, and nothing in the departure block,
  reads contact_phone, and dropoff_notes only inside the byte-pinned
  hasDropoffNotes; then hostile synthetic orders (the mirror, a bad window,
  a stale plan) through every banner, card and push builder: no '@', no
  phone shape, no 3-digit run from the location, phone, notes or window;
  bannerWindow case by case; and the 8am digest, debrief and shift summary
  run through the real crons on a fake network).
  test-delivery-confirmation.mjs case 3 is FLIPPED: the gate code must be
  absent. test-departure-plan.mjs 15b pins the mirror case. A2 adds 14c
  (the contact gate, case by case) and the en route card pins;
  test-departure-scan.mjs 5b is a scan-level running-late push. A3 adds
  10b2 (nextCardPlan boundaries) and scan 13c, a two-stop day (flip stamp,
  On site at T+10, job 2 at T+31, frozen arrived row, stamp kept). A4 adds
  plan 15c (crew line with and without a contact or notes, every gate
  case, no digits from the contact or notes) and scan 12b (the real 6 PM
  push and the order read's columns). Review fixes add: plan 14c titles
  and roles, 10b2 the early hold end and the stale row, 15c blank notes and
  the switch; scan 12b the switch off by default, 13 no place without the
  order and the current venue for a stale plan, 13c the stamp retry (and
  no late stamp once the crew left). Fifth review: privacy adds the
  reviewers' leak sentences (filler words, entry verbs, route codes), the
  clean route, ZIP and NYC addresses and the name cases; plan 10b2 pins
  boxesOnVan on alerts.left_garage_at and the passed rule on the alarm
  time, 14c the label and access-word contacts; scan 5c is the quiet
  phone after a SEEN departure, the still phone at the garage (the full
  ladder), the clock-out and ARRIVAL MISSED 'by'; 5d is the departure
  stamp (once, same day, a new time, a coordinator time, a new day) and
  the pickup stamp (prep day, an old stamp ignored and replaced, a crew
  tap kept); 13d is the card on alerts. 64 of 66 planted bugs caught (the
  2 misses are covered by another rule). Sixth review: privacy adds the
  reviewers' sentences and the planted bug run's new ones (entry verbs,
  w/, verb-like street words, the part rule, split pairs, digit-by-digit
  windows, label words as a contact) and the clean T-Mobile Arena, Court
  St, Avenue of the Americas, Via Mizner and 7-Eleven; plan pins
  boxesOnVan 'at_origin' with a stamp; scan 5e is the stamp lifecycle (a
  lunch run, a return, 300 m away, no holder, two crews, the Undo,
  another day, hours of silence, a failed clear write, only the shift's
  own garage visit, a crew tap, prep past midnight then the morning, no
  'Moving, no pickup' for tomorrow, and ARRIVAL MISSED with a coordinator
  time); 13d adds 'at_origin' and an old-day stamp on the card. The scan
  fake takes opts.failPatch. 100 of 105 planted bugs caught; each of the
  5 misses is blocked by a second rule (the keypad word, the slash phone,
  the spaced digits rule under the pair rule, the plan-day pickup check
  under the plan-day evidence, the reset under the clear). The scan
  test's fake now honors state, plan_date and the select column list on
  order_departures reads, so a reader that forgets a column fails. There
  are now 30 worker test files (31 with test-dashboard-client-security.mjs).
  Seventh review: privacy adds the reviewers' sentences ('The 4417 at
  the side door', a spot word before a verb-like street word, capitals
  and glued entry verbs, comma and dot split digits, phone labels) and
  the clean Head of Pond Rd, Two Holes of Water Rd, a curly apostrophe,
  Loft & Garden, Martin Luther King Jr Blvd and the date windows; the
  plan pins boxesOnVan 'unknown' only; scan 5c expects the ladder after a
  clock-out and the van's own GPS time in ARRIVAL MISSED, 5e adds no
  holder, two crews, a helper's lunch run, a holder gone, an unread
  shift (the fake takes opts.failTrail) and no stamp while a crew is at
  the garage, and 13d keeps the garage count
  for 'nobody' and 'at_origin' beside a stamp. 126 of 134 planted bugs caught; 7 of the
  8 misses are blocked by a second rule (the keypad word, the slash
  phone, the plan-day pickup check, the reset under the clear, and the
  entry 'in', the entry glue and the comma access number under the new
  entry-code and comma digit rules), and the 8th (the stamp's shift for
  the GPS time also when the van reads 'departed') is a judgement call.
  Eighth review: privacy adds section 9 (the street names with a later
  spot word, the 'of' and 'opens' sentences, the window dates, noon,
  'or', clock minutes and hour lists, and the contact labels); the scan
  fake now honors the six hour bound and the row limit on GPS reads
  (newest first) and takes failDeparturesRead, failShiftsRead and
  failLastPoint; scan 5f is a two-job day (the quiet van keeps job 1's
  stamp while job 2's ladder runs, only job 1 is stamped at the
  departure, a stale row and a Las Vegas job block nothing, a plan made
  this tick counts, job 2 is stamped after job 1 arrives), the failed
  plans and shifts reads, a crew quiet for over six hours, a failed
  one-point read, ARRIVAL MISSED on an unread tick and no clock-in time
  printed as GPS, plus two older rules that had no test (the stamp names
  the shift whose own trail shows the garage, and a tick that never saw
  the van moving writes no stamp). 39 of 39 round 8 planted bugs caught
  (the round 7 bugs on the changed lines included); the round 7 set
  still catches 110 of 118 (the 8 misses are the 7 blocked by a second
  rule and the judgement call above; 16 more sit on lines round 8
  changed and are planted again in the round 8 set).
  Ninth review: privacy adds section 10 (the directions verbs, 'open' and
  'unlock' before a code, position words, the hour list limits, the new
  labels and the joining-word rule); scan 5g replays the reviewer's day
  (job 1 reached at 11:54, the phone parked there and quiet, job 2 gets
  LEAVE NOW and Late 10 in either read order, a point 500 m off is not
  moving on, a point 14 km away stamps job 2), a second quiet phone in the
  van, a stamp written at the stop cleared, an older arrived row with no
  stamp, and ARRIVAL MISSED on a failed shifts read. 21 of 22 round 9
  planted bugs caught (the 22nd drops the plan-day check on reached stops,
  which changes nothing: a later job is only stamped on its own day); the
  round 8 set still catches all 33 that apply (6 sit on lines round 9
  changed and are planted again in the round 9 set).
  Ninth review follow-up: plan 13 pins the Vegas words; scan 5d pins
  the trip id through a new time and a coordinator time, and 5h replays
  the reviewers' days: the trip that carried job 1 never stamps job 2
  (quiet, 14 km on, back at the garage), a new garage departure does
  (its newest garage point), two vans ranked by leave-by, both vans in
  one tick, two phones in one van, a time change while out, a tick that
  read no shift, and ARRIVAL MISSED on a failed read beside a quiet
  helper. 22 of 24 planted bugs caught (the 2 misses change nothing: one
  repeats the leftSeen check, the other the day the trip's time already
  carries). The reviewers' simulations give the same pushes as the
  reviewed commit on every day except the two-load van, which now gets
  job 2's garage nags while quiet, as the live version does.
  Tenth review: scan 5f, 5g and 5h now expect no GPS stamp while two jobs
  are open (both garage ladders run once the phone is quiet; a crew tap
  still stamps its own job) and 5g pins the reviewer's day where job 1's
  saved trip id differed from its real garage visit (the ninth-review code
  stamped job 2 there with job 1's trip). New 5h(2d) replays the two
  phones whose garage points are 80 minutes apart, and new scan 5i pins a
  job that cannot be planned yet as open, another day or market as no
  block, a closed job with and without an arrival time, a tap today
  versus yesterday, the day's only job, and a van back for a forgotten
  item (cleared, nags while quiet on the way out, stamped again by its
  new garage visit). Privacy adds section 11 (the code-naming words, the
  digest's notes fallback, Open 24/7 and the new contact words) and the
  Time change? quote 'Vendors arrive 1:30 PM; 4417 pin'. 30 of 31 round 10
  planted bugs caught (the miss drops the trip id check that leftSeen
  already makes); both old word lists fail the new privacy checks.
  Eleventh review: privacy adds section 12 (plural and glued code words,
  the keypad words, a label before the code, a part after the ZIP,
  invisible characters in the place, the window, the digest notes and the
  Time change? quote, and the new contact labels); scan 5j replays job 1
  marked Fulfilled after arriving (parked, driving on, a crew tap while
  parked then driving on, a new garage visit), job 1 moved to tomorrow
  after arriving (planned on its new day, its arrival kept as
  arrived_prev_at through a live tick and a coordinator time, an older
  row with no stamp, a row with the day before's arrival), the Las Vegas
  second crew at home (LEAVE NOW and Late 10, no stamp; driving off
  stamps with its own clock-in trip) and tomorrow's job at today's stop.
  Both new sections fail on the tenth-review commit 6483f5f. 22 of 25
  round 11 planted bugs caught (two misses repeat the per-crew clock-in
  rule, one changes nothing: a trip today is always newer than an earlier
  day's arrival); the round 10 set still catches 29 of its 30 (the same
  miss as before).

## Current uncommitted state (as of 2026-07-07)

index.html has the one-line pending-payment fix described above staged
locally, awaiting Sidd's "yes do it" to push + deploy (remember the
sw.js cache bump when it goes).

## NEVER RUN 016, 017 OR 022 AFTER 041 (added 2026-09-13)

Migration 041 lets crew phones (roster role team) keep ONE alert push token by
replacing `hc_sync_notification_device` with the 015 text plus a team branch.
Migrations 016, 017 and 022 each `create or replace` that same function with
the owner/manager-only rule and NO error, which silently strands every crew
phone again (proved by execution in `rehearsal/run-041-team-alert-push-pglite.mjs`,
scenario "THE TRAP DEMONSTRATED"). Rules:

- 015c before or after 041 is fine (015c never redefines this function).
- 016, 017 and 022 need REWRITTEN files that keep the team branch before they
  can ever run. 041's preflight refuses when 022's trigger function exists.
- 028 (owner MFA) is fine AFTER 041 and must never run before a 041 re-run;
  041's preflight refuses once 028 has renamed the function.
- A migration that drops the 008 anon policies on push_tokens (the D-L item)
  must stamp `notification_team_push_state.anon_push_policies_dropped_at` in
  the same transaction, or 041 refuses to re-apply.
- 041's rollback refuses once any crew token has been kept
  (`ever_kept_team_token_at`); repair forward.
- Rehearse: `node rehearsal/run-040-order-departures-pglite.mjs <pglite dir>`
  (38 scenarios) and `node rehearsal/run-041-team-alert-push-pglite.mjs <pglite dir>`
  (34 scenarios). Order in production: 040, then 041, each after Sidd's exact
  "yes do it". The worker's recipient rule (owners always; same-market
  managers; clocked-in team; every active team phone in the market when
  nobody is clocked in; App Review and inactive rows never) is written as SQL
  inside the 041 rehearsal and the worker query must match it.

## Departure plan: the worker's leave-by and LEAVE NOW banners (2026-09-13)

Built on `feature/departure-plan` after the Pridwin wedding miss. Spec:
`../DEPARTURE-PLAN-2026-09-12.md`. Rule from Sidd: no Telegram anywhere in
this feature; every message is an HC Field banner.

- `runDeparturePlanScan` runs LAST in the 5-minute chain. For every order in
  the next two days (stages quoted, invoiced, deposit_paid, paid_full) it
  reads the confirmed `delivery_request.window` (else the invoice window),
  parses a clock time, picks the destination (invoice address, then
  delivery_notes, then venue; incomplete addresses never reach a router),
  picks the start (NJ garage for ny; the clocked-in spot for vegas/miami),
  asks the router when `refreshDue` says so (at most 5 route calls a tick),
  writes ONE `order_departures` row per order, reads the crew's GPS trail
  for movement, and sends at most one banner per order per tick through
  `sendPushToMarket`. Honest states: no_time, needs_ampm, no_address,
  no_route, no_origin (one "Cannot plan" banner a day to owner + manager).
- Router: Apple Maps Server API (secrets APPLE_MAPS_KEY_ID, APPLE_MAPS_TEAM_ID,
  APPLE_MAPS_PRIVATE_KEY), Google Routes only as a fallback
  (GOOGLE_ROUTES_API_KEY). No key: `route_error 'key missing'`, no alerts,
  never a guessed number. Ferry = a directions step mentioning "ferry";
  verify with ONE real Shelter Island call after the key lands.
- Cadence: hourly from 30 h out, every 15 min inside 3 h to leave-by, every
  5 min inside the last hour or once departed. Buffers 60 min + 30 min ferry.
  Since 2026-12-10 (Sidd: "we already added the 1 hour buffer to the
  delivery time so you dont need that 1 hr buffer on the drive time"):
  `departureBufferSeconds` gives NO cushion to a confirmed time set in the
  app (delivery_request source 'owner', already one hour before the
  customer's time) and keeps the hour for a time copied from the
  customer's email by hand (source 'email'), for the invoice's own window
  and for anything unknown. An undecided coordinator time (042) is a crew
  time and gets none; the alarm uses the earlier crew time. The 30 minute
  ferry allowance is unchanged. row.buffer_seconds records it (0 or 3600)
  and HC Field build 45 prints the cushion words from it; build 44 still
  prints '+ 1h buffer' on every row until build 45. The worker's own
  banners and day-before lines print '+1h buffer' only when the leave-by
  really carries it (`cushionApplied`: a row with the hour whose time on
  file, not an earlier coordinator time, sets the alarm; a row written
  before the change, with no buffer_seconds, counts as the hour).
  `planAlarmMs` is the crew time the alarm uses, and the alt line names
  it. Inside the scan the alarm time is kept on the time-on-file clock (a
  coordinator time counts with the row's cushion added back), so the
  missed and late stages read one unit.
  Every time read out of an email becomes a crew time ONE HOUR EARLIER
  (`crewArrivalFromEmail`, CREW_LEAD_MINUTES 60): a delivery or serving
  time, a vendor arrival, load in or setup slot, and the answer to the
  reconfirmation email's 'arrival time' alike (Sidd, 2026-12-10: "No,
  move every time 1 hour earlier"); a time before 1:00 AM stays as
  written. The proposal scan compares like with like: an app time (source
  owner) meets the crew time, a time copied from the customer's email by
  hand (source email) meets the email's own time.
- Stages and stamps (`order_departures.alerts`): heads_up (60 min before),
  leave_now (inside 5 min), late_10/30/60/120/180, moving_no_pickup,
  running_late (departed, ETA 15+ min late, repeated only when the ETA moves
  10+ min after 30 min), missed (arrival + 15 min). Silenced jobs stamp but
  never send the nag stages; missed and running_late always send. A changed
  arrival time resets the stamps and lifts the silence. Recipients are
  resolved BEFORE the claim; zero phones = no claim + `no_recipients_at`.
- Recipients: owners always; same-market managers; the clocked-in team in
  that market, or every ACTIVE team phone in the market when nobody is
  clocked in; App Review and inactive rows never; a blank market = owners
  only. Crew phones need migration 041 to hold a token.
- `runDayBeforeDepartureScan` runs on the hourly cron: per market, at that
  market's 18:00 to 21:00, one owner/manager body and one crew body, stable
  queue ids so a repeat is a no-op.
- The lock-screen card: `runShiftStatusScan` prints the plan's words
  ("Leave by 10:55a", "LEAVE NOW · Pridwin", "Late 30m · Pridwin",
  "ETA 4:45p · Pridwin"); "Stopped" always wins.
- The crew's taps (on_my_way, left_garage, silence, unsilence,
  reset_departure) come through `hc_departure_action` (migration 040); the
  scan echoes each tap to owner + manager once.
- Proposed times (migration 042): `runProposalScan` (5-minute chain, just
  before the departure scan) reads a clock time out of every pending intake
  email Jarvis linked to an order (`extractArrivalTimes` over the FULL
  raw_text, PDF sections included). More than 15 minutes from the time on
  file, or nothing parsable on file: one `order_time_proposals` row, older
  pending proposals for that order retired as `newer_email`, one "Time
  change?" banner to the owner (full body) and same-market managers (short
  body), never crew. No readable time: one "Coordinator email" banner and the
  intake row marked `linked_no_time notified <iso>` in error_detail. The
  owner decides in the app through `hc_decide_proposed_time` (Accept goes
  through 038 under the owner's login; Keep changes nothing; both dismiss
  the intake row). `runStillWaitingScan` (hourly) nags the owner only:
  hourly inside 24 h, every 4 h from 72 h, quiet 22:00 to 07:00 market
  time, and retires a proposal the owner overtook by hand or whose order is
  cancelled. While a proposal is pending the departure alarm uses the
  EARLIER time (`alt_arrive_at`); an alt-only change keeps the nags already
  sent. Before 042 is applied the scan logs "proposals table missing" and
  does nothing. Telegram intake cards for linked rows only say to decide in
  the app; there are no Accept/Keep buttons on Telegram, ever (Sidd's rule).
- Tests: `node worker/test-departure-plan.mjs` (pure functions, shared
  vectors in `worker/test-vectors/window-parse.json`),
  `node worker/test-departure-scan.mjs` (the scan against a fake network) and
  `node worker/test-proposal-scan.mjs` (proposals, still waiting, alt time).
- Deploy order, each after Sidd's exact "yes do it": migration 040, then 041,
  then the droplet drainer swap (the deployed 26 KB copy cannot pass
  `payload.body` or collapse ids to Apple), then `npx wrangler deploy` from
  feature/departure-plan (NEVER main), then the Apple Maps secrets. Until the
  secrets exist the scan reports "routing unavailable" and sends nothing but
  the once-a-day cannot-plan banner.

## Team roster edits from the phone (migration 043, LIVE 2026-09-14)

APPLIED 2026-09-14 05:56 UTC via the SQL editor paste recipe (18,337 bytes,
sha1 a01a5d6b). Droplet probe: field_worker_edits answers 200 [] with the
service key and 401 without a bearer; hc_update_field_worker answers 401
without a bearer and 403/42501 for service_role (only a signed-in owner phone
may call it). Rollback: `043_team_roster_edit_rollback.sql` (roster rows are
not restored by it).

`migrations/043_team_roster_edit.sql` adds `hc_update_field_worker(worker,
patch)` (owner only; name, role owner|manager|team, market ny|vegas|miami,
active, hourly_rate_cents 0..25000) and the audit table `field_worker_edits`.
Guards: never your own role or access, never the last active owner, never
the App Review login's role/market/access, never someone still clocked in.
Switching off deletes push_tokens + live_activity_tokens for that email;
demotion to team deletes the card tokens. Email never changes (a new email
is a new row + auth user). Rehearse:
`node rehearsal/run-043-team-roster-edit-pglite.mjs <pglite dir>` (44
scenarios). Apply after 041 (any time). The HC Field Team screen (build 34)
is the caller. Offboarding by hand until then: scratchpad offboard scripts
(roster flag + tokens on the droplet, TestFlight tester on the laptop).

## Address proposals from customer email (migration 045, LIVE 2026-09-16; worker fd3befe9 + ADDRESS_PROPOSALS on since 2026-09-17)

Plan: `../PHASE2-ADDRESS-PROPOSALS-PLAN-2026-09-15.md` (sections 4 and 5a are
the worker's half). Built on `feature/address-proposals` (cut from
feature/departure-plan, NEVER main). The why: invoice 2049 carried Alison
Sheeley's Englewood, NJ address on one line and QuickBooks taxed it as NYC,
while the address sat in her August email the whole time.

- `runProposalScan` (5-minute chain) now also reads a drop off address out
  of every linked, invoiced intake email (`extractDeliveryAddresses` over the
  full raw_text, PDF sections included: street plus city and state, delivery
  context, never a signature, billing block, vendor list, PO box or our own
  garage; two distinct sites at the best rank = nothing). One pass per email,
  stamped in `intake_messages.address_scanned_at` (left null while the order
  has no invoice, so it is read again once invoiced). Agreement with a
  STRUCTURED invoice address (`invoice_fulfillment.address_structured` true,
  written by Jarvis) is silent; agreement with a one-line address still
  proposes (that is the tax bug); a structured address the owner wrote AFTER
  the email is stale and drops. A missing ZIP gets ONE Apple geocode, taken
  only when the house, town and state match; never a gate. Newest email wins
  within a tick (walked oldest first) and across ticks (a pending row from a
  newer email is never retired by an older one; same guard added to time
  proposals). The row lands in `order_address_proposals`; the banner is
  owner-only, city and state only, never the street, kind `address_change`,
  collapse `addr-<intake_id>`, thread `prop-<intake_id>`.
- Accept in HC Field (build 36, `hc_decide_proposed_address`) only QUEUES
  the address (status accepted, apply_status queued). Jarvis writes it to
  QuickBooks on the droplet behind `JARVIS_ADDRESS_APPLY` and re-syncs the
  order. The scan's follow-up loop then sends `address_applied` ("Address on
  the invoice: ...", from invoice_doc_number, total_moved, tax_zero) or
  `address_failed` once, stamping notified_at, and retires pending rows whose
  order was cancelled or whose on-file address moved (superseded / cancelled
  or owner_edit, apply_status null).
- The reconfirmation draft holds while an Address? row is pending or
  accepted-but-not-applied (queued, applying, failed): hold reason
  `pending_address_proposal`, words "an Address? row is waiting". 045
  widens 044's `order_reconfirmations.hold_reasons` check by that one word
  (dropped and re-added under the 044 name); without it every
  reconfirmation insert or rewrite for such an order would fail 23514 and
  the hold would never land. The 045 rollback puts 044's list back and
  refuses while any row still holds with the new word.
- An accepted address waiting for Jarvis is never undone by a newer email:
  the same address again is a repeat (no row), a different one is proposed
  beside it, and once Jarvis writes the accepted one the follow-up loop
  re-snapshots the newer pending row against the new invoice address
  (`resnapshotted` in the scan counts) instead of retiring it as
  owner_edit, so the owner decides it with both facts on the row.
- A replayed row on a job with no invoice yet is NOT dismissed on its first
  tick (the address pass did not run): it stays pending_review, hidden by
  the replayed_at filters, and is read again once the job is invoiced. So
  `intake_messages?status=eq.pending_review&replayed_at=not.is.null` can be
  non-empty for quoted jobs after a replay; see the rollback note below.
- The address STALE drop (a structured invoice address edited after the
  email) is logged per intake id (`address scan: intake #N stale ...`) and
  recorded in the replay note, never silent: QuickBooks' edit stamp moves on
  ANY save (a count edit re-synced by Jarvis too), so a customer's newer
  address behind a wrong structured one is a known gap. Decision for Sidd.
- The proposal scan's own intake read (`fetchProposalIntakes`) retries once
  without `replayed_at,address_scanned_at` on a 400 naming either column,
  so a worker deployed ahead of 045 keeps making time proposals.
- The time branch gained the STALE rule: an owner-confirmed
  `delivery_request` checked AFTER the email arrived means no time proposal.
  A LIVE email gets an hour of grace (TIME_STALE_LIVE_GRACE_MS): it is
  classified minutes after it lands, so a customer's correction that arrived
  seconds before the owner's tap on the previous email would otherwise read
  as stale and be lost. A replayed row keeps the strict compare.
- Replay (Jarvis `scripts/replay_intake_since.py`, section 6 of the plan)
  stamps old mail with `intake_messages.replayed_at`. `fetchIntakeLive`
  hides those rows from the cards, the reply scan, the digest and the nag
  (`&replayed_at=is.null`; a 400 naming the column, i.e. a worker ahead of
  045, retries once without it and logs). The proposal scan dismisses a
  replayed row on its first address-scanned tick with error_detail
  `replay: time=<...>, address=<...>`, and a replayed row on a cancelled
  order on its cancelled path with `replay: order cancelled` (neither
  branch runs there); with ADDRESS_PROPOSALS off replayed rows stay
  pending_review, invisible, until the switch comes on. Rows the scan
  never reads (a replayed row on a job whose delivery day passed before
  its first address pass, or on a quoted job never invoiced) stay
  pending_review on their own and need the one-line dismissal by stamp
  (PATCH `intake_messages?replayed_at=eq.<run stamp>&status=eq.pending_review`
  to dismissed, its own "yes do it"); the replay's `--report` lists them
  as still pending_review.
- A repeat is judged by the AGREE test (house number, first street word,
  the direction word when both sides carry one, the whole town or the
  ZIP), not the exact normalized key: a customer re-quoting the address
  without its ZIP or its direction word never retires an Accept-able
  pending row for a Dismiss-only one, brings back a kept address inside
  30 days, or adds a row beside an accepted one. 491 N Dean and 491 S Dean
  are two houses (a direction correction is proposed, never a repeat or
  a silent agree), and Englewood never agrees with Englewood Cliffs (the
  words after the town on file must be a state, a ZIP or nothing). The one
  exception: a pending row with no ZIP (Dismiss-only) is superseded by a
  newer email that brings the ZIP, so the owner gets Accept instead of a
  chat errand. The email's OWN pending row (a lost stamp, re-read next
  tick) is never superseded by itself: a ZIP found only on the re-read is
  written into that row in place (`zip_filled` in the log, no new banner).
- A forwarded email's `From:` line is found through the Date:/Sent:,
  Subject: and To: lines (Importance:/Attachments: too), the greeting and
  any distance a real Gmail, Outlook or Apple Mail forward puts between
  the header block and the message (`forwardedFromLine`): everything
  under a header block belongs to the forwarded sender. A one-line
  Outlook mobile header is cut at its next label, so only the sender part
  is tested. The customer's own forward is tested FIRST (her address on
  the order's client_email, her full name, or a first name or surname
  alone on the From: line), so a caterer or a DJ buying coconuts is the
  customer, not a vendor; then a vendor sender (ADDRESS_VENDOR_RE) rejects
  `vendor` and any other sender is the plan's forwarded From: `billing`
  rule. A lone `From:` label pasted paragraphs up with no header line
  beside it is not a block. A forward's own Subject: line is never read as
  a vendor label.
- A failed row that carries applied_at (QuickBooks holds the address, the
  app sync gave up after two days, address_apply.py MSG_SYNC_GAVE_UP) gets
  the "Address on the invoice, app not refreshed" banner, never "Address
  not saved".
- Two switches, both worker secrets, both default off (documented in
  `worker/wrangler.toml`): `ADDRESS_PROPOSALS` ('on' enables the branch;
  delete the secret to kill it) and `OWN_ADDRESS_DENYLIST` (comma separated
  "house number plus first street word" prefixes of our own addresses; the
  NJ garage is pinned in code as OWN_ADDRESS_MARKS).
- Tests: `node worker/test-address-extract.mjs` (the extractor, the key,
  the geocode match, the agreement verdict), `node worker/test-proposal-scan.mjs`
  (cases 8 to 24: switch, blank/differs/one-line/agree/stale, replay
  including the no-street outcome, the guarded dismissal URL and the
  cancelled-order row, time STALE, newest-email guards, follow-ups,
  geocode, texts, the pre-045 read fallback, state assumed from a town, a
  lost stamp (with the ZIP found only on the re-read), an accepted row in
  flight, the denylist and the 30-day edge, the AGREE-test repeat rule and
  the N-for-S correction, the sync give-up banner),
  `node worker/test-reconfirmation.mjs` (the hold, the reply scan's
  replayed_at filter), `node worker/test-intake-suppression.mjs` (cases 12
  to 16: fetchIntakeLive's retry rule and the card, nag, digest, dead-man
  and thread-sibling reads never touching a replayed row), and the
  migration rehearsal
  `node rehearsal/run-045-address-proposals-pglite.mjs <pglite dir>` (110
  scenarios, including the widened hold_reasons check and its rollback, and
  a no-break space on the invoice address that must not count as a move).
- Deploy order (plan section 8, each step its own "yes do it"): 045 through
  the SQL editor recipe FIRST (the filtered intake reads 400 otherwise),
  Jarvis PR (address_structured, apply step, replay script), then
  `npx wrangler deploy` from feature/address-proposals with ADDRESS_PROPOSALS
  unset, then build 36 on Sidd's phone, then `wrangler secret put
  ADDRESS_PROPOSALS` (on) and the denylist, then JARVIS_ADDRESS_APPLY on the
  droplet, then the replay (Alison's order first, dry run before --apply).
  Rollback note: a worker without the replayed_at filter must never run while
  `intake_messages?status=eq.pending_review&replayed_at=not.is.null` is
  non-empty, or the card scan would card every replayed row within minutes.
  Replayed rows on past-day or never-invoiced jobs never enter the scan, so
  that set only empties after the one-line dismissal by stamp above.
- Our own bullet quoted back is not news (added 2026-09-19, local until the
  next worker deploy): `quotesOwnDropOffLine` makes the verdict `agree` when
  the candidate's evidence line reads "Drop off: <the address on file>"
  (same words through normalizeAddressKey, so "St." and "St" agree), whatever
  `address_structured` says. Why: Sidd's edited test copy of Allie Sugano's
  reconfirmation (intake 67176, from sidd@) filed an Address? row for her own
  address and HELD her email (`pending_address_proposal`). Any other address
  after "Drop off:" still proposes. Pinned in test-address-extract.mjs 10b.

## Live Activity START and END claims (migration 046, APPLIED 2026-09-17 ~21:05 UTC)

APPLIED 2026-09-17 ~21:05 UTC on Sidd's "yes do it" (sha1
c516ea4db279007b273927c9437388b9a4882188, verified from the droplet); the
first server-started card reached Sidd's phone at 21:10 UTC. The text below
was written before the apply and is kept as the design record.

The lock-screen shift card on Sidd's phone the moment a crew member clocks
in, without opening the app. The worker (fd3befe9) and the droplet drainer
already run the START and END paths every five minutes and die at the claim:
the live database has no `hc_claim_live_activity_starts_v2`,
`hc_claim_live_activity_starts`, `hc_claim_live_activity_ends` or
`hc_validate_live_activity_start_delivery` (404 PGRST202 in the worker log).
`migrations/046_live_activity_claims.sql` adds exactly those four, the START
ledger `live_activity_start_deliveries` (service role only, RLS on, no
policy), the END lease columns on `live_activity_tokens`, and the queue and
ledger guards, copied from 017/018/022/025 with 025's manager market rule
inlined. It never touches `hc_sync_notification_device` (041), the 015
RPCs, the 015c functions or the 010/015 token indexes (the preflight
fingerprints them, the postflight compares).

- SIDD'S "YES DO IT" COVERS THREE SEPARATE THINGS (the 046 header lists
  them): (1) the plumbing above, which the rollback removes. (2) A ONE-WAY
  change on the live table: 046 CLOSES the 010 anonymous lane on
  `live_activity_tokens` (the two anon policies dropped, anon and PUBLIC
  revoked). With it open, the public anon key in index.html could rewrite
  Sidd's push_to_start token or plant one for a manager and be sent the
  crew card (proved in the rehearsal). Every phone has written tokens
  through the 015 RPC since the 2026-08-25 secure-auth build; the preflight
  refuses (55000) while a no-device token row (a pre-2026-08-25 phone) was
  written within 7 days and its message names the SELECT to run. The
  rollback does NOT reopen the lane. push_tokens and its 008 policies are
  untouched (041's marker rule). (3) LATENCY: the card lands on the
  worker's next five-minute cron tick after clock-in (`wrangler.toml`
  `*/5 * * * *` is the only call site of runLiveActivityStartScan; the app
  clocks in through the Supabase RPC hc_start_shift and never calls the
  worker), so "within about five minutes, without opening the app". A card
  at the moment of clock-in is a separate worker change, not 046.
- PAUSE WITHOUT ROLLBACK (mid-shift, reversible, no data loss): the
  rollback refuses while an open shift holds a START receipt, so to stop
  new claims run `revoke execute on function
  public.hc_claim_live_activity_starts_v2(timestamptz, timestamptz,
  timestamptz, integer), public.hc_claim_live_activity_starts(timestamptz,
  timestamptz, timestamptz, integer),
  public.hc_claim_live_activity_ends(timestamptz, timestamptz, integer)
  from service_role;`. The worker's scans return on the non-404 error
  within one tick, the drainer keeps finishing rows already queued (the
  validator is left alone), and the matching `grant execute` or a 046
  re-run resumes. Rehearsed. Roll back only once the shifts have closed.
- NEVER RUN 017, 018, 022 OR 025 AFTER 046: 025's preflight passes once the
  claim exists and silently replaces it (demonstrated in the rehearsal);
  017/022 also break 041 (section above). 018 as written refuses today for
  ONE reason only: authenticated still holds its Supabase default grants on
  `live_activity_tokens` (SELECT, TRUNCATE, REFERENCES, TRIGGER; 015:561
  revoked only insert, update, delete), and 018 names SELECT first (42501
  "client role retains direct live_activity_tokens SELECT"). The
  anon-policy refusal it had first is gone once 046 closes the lane, and
  its registration-RPC regex already matches 015. A `revoke all on table
  public.live_activity_tokens from authenticated` (016:563's text, a
  020-style cleanup) and 018 installs over 046 with no error, replacing the
  market-scoped claim and validator with its unscoped copies (a Vegas
  manager is then seeded for a NY crew shift; demonstrated in the
  rehearsal). Retire 018 as written before those grants are ever touched.
- Rollback `046_live_activity_claims_rollback.sql` refuses while a START
  receipt is claimed, unqueued and unanswered, while an open shift has any
  receipt, while push_queue holds an unfinished la_start/la_end, and while a
  token row carries an END lease. A receipt Apple already answered keeps its
  lease stamp (the worker's lost-response path) and never blocks. Releasing
  an END lease BY HAND needs one transaction with
  `select set_config('request.jwt.claim.role', 'service_role', true);`
  before the UPDATE: the SQL editor is not service_role and 046's reset
  trigger silently keeps the lease otherwise (recipe in both file headers).
- Verify from the droplet: `python3 verify046.py` (the file lives at the
  workspace root, `../partials-2026-09-14/verify046.py`, outside this repo;
  copy it up) is read-only; `--claim` runs the two real claims (seeds and
  leases, the worker re-claims within 5 minutes; tokens are never printed).
- Rehearse: `node rehearsal/run-046-live-activity-claims-pglite.mjs <pglite dir>`
  (110 scenarios: the worker's and drainer's exact calls and PATCH filters,
  the anon lane before and after, both rollback shapes, the pause lever,
  the 025 trap and the 018 trap).
- Install note: the first START scan after 046 seeds every open shift
  clocked in within 48 h; a phone already showing a locally started card
  (build 31+) carries two until its next foreground sweep. Apply with no
  open shift when possible. Needs Sidd's exact "yes do it".

## Passed leads (migration 047, APPLIED 2026-09-20 ~19:40 UTC)

APPLIED 2026-09-20 on Sidd's "yes do it" (sha1 9419edc2ecc78f2323f6e6d2e9441e0c96361c93, 18,943 bytes, "Success. No rows returned", no keyword dialog this time). Verified from the droplet (scratchpad verify047.py): orders.passed 200 (null on every row), both RPCs 403 42501 with the service key and 401 with no bearer (present and locked to signed-in owners), 045 and 046 intact. Rollback 047_passed_leads_rollback.sql refuses while any passed lead sits at stage cancelled.

Sidd's ask (2026-09-19): mark a lead as Passed from its Calendar card with
a reason, so "Natali Carvalho passed due to cheaper price with Cocolux" is
tracked. The word is PASSED, never lost (Sidd). Built on
`feature/address-proposals` with the app half in hc-field-app (build 37).

- `migrations/047_passed_leads.sql`: `orders.passed jsonb` (null, or
  {reason, competitor, note, at, by, prior_stage}; reason in price,
  competitor, timing, no_reply, event_cancelled, other; competitor <= 60,
  note <= 200; `at` is ISO text so the worker's text filter sorts), a partial
  index, `hc_mark_order_passed(p_order_id, p_reason, p_competitor, p_note)`
  and `hc_reopen_passed_order(p_order_id)`: security definer, owner checked
  inside, EXECUTE for authenticated only (anon and service_role revoked).
  Mark sets stage cancelled + cancelled_at + cancelled_reason
  'passed: price, Cocolux' and answers {applied:false, message:'Already
  marked passed.'} the second time; Reopen restores prior_stage (kept if the
  order was invoiced since). Rollback refuses while a passed row is still at
  stage cancelled. Preflight and postflight in the 045/046 style.
- Rehearse: `node rehearsal/run-047-passed-leads-pglite.mjs <pglite dir>`
  (70 scenarios). Apply through the SQL editor recipe, needs "yes do it".
- Worker: `buildPassedLeadsDigestLines` adds ONE line to the 8am digest when
  a lead was marked passed this Eastern month ("Passed leads this month: 4
  (price 2: Cocolux, competitor 1: Cocolux, no reply 1)"), one bounded
  service-key read, silent on zero or on any read error. Pinned in
  `worker/test-passed-leads.mjs`. Deploys with the next worker deploy.
- Known edges (reviewer 2026-09-19, all low): the web dashboard's stage
  editor can move a passed lead back to a live stage while `passed` stays
  set; a passed lead inside its 2-day departure window keeps its
  order_departures row until plan_date passes; the anon lane (pre-020) can
  read the passed note like every other orders column.

## Lead webhook fixed (2026-09-23)

Claudia lead webhook FIXED 2026-09-23 02:40 UTC (Sidd's "yes do it"). Cause: hc-dashboard commit 27e22bf (2026-08-27) made /webhooks/ms-graph require clientState equal to the worker secret MS_GRAPH_CLIENT_STATE; first deployed about 2026-09-06; the secret was never set (503 'Webhook unavailable') and the poller never sent a clientState. Last good forward 2026-09-06 18:28 UTC, first 503 2026-09-07 00:29 UTC, about 2,400 refusals a day; newest dashboard website lead row 2026-09-05 (168 website rows total). Jarvis intake cards were never affected. SIDD'S DECISIONS 2026-09-22: (1) NO Telegram alerts for forwarded mail (worker const MS_GRAPH_TELEGRAM_ALERTS = false, commit e335316), so the WEBHOOK_OUTBOX_* keys are NOT needed for ms-graph (Formspree and Quo still need them); (2) the poller NEVER marks mail read (his inbox). Rollout: worker deploy e335316 -> 657f45c0 (02:32 UTC, tick ok); Jarvis PR #178 squash-merged as 65dad9b (autodeploy 02:39 UTC, 1397 passed, poller 'configured: no'); droplet .env MS_GRAPH_CLIENT_STATE = 64 hex characters generated on the droplet and never printed (backup .env.bak-pre-clientstate-20260923T024010Z), outlook-poller restarted 02:40:10 'configured: yes'; the value piped droplet -> `npx wrangler secret put MS_GRAPH_CLIENT_STATE` -> version 17daf095 (02:40:33). Probe: a wrong clientState now answers 401 (was 503). No forward happened by 02:45 UTC (quiet night); a droplet watcher writes the first forward result to /tmp/webhook_first_forward.txt (12 hours). The poller also caps the forward body at 28,000 UTF-8 bytes (worker 413 limit 65,536), and tests/conftest.py clears MS_GRAPH_CLIENT_STATE so the deploy gate can never send a real forward. Vegas is now kept as a market on webhook lead rows. KILL: `wrangler secret delete MS_GRAPH_CLIENT_STATE` stops NEW intake only; rows already in webhook_intake_queue keep processing on the */5 cron (no attempt cap; the table is RPC-only, the service key gets 403). ROLLBACK TRAP: secrets survive code rollbacks. Rolling Claudia back BELOW 657f45c0 (ffd2a5de, 55ae3c69, 472e2778 and older) while MS_GRAPH_CLIENT_STATE is set turns the ms-graph Telegram alerts back on; they throw 503 on the missing outbox keys AFTER writing the row and retry for ever with a Haiku call each time. Delete MS_GRAPH_CLIENT_STATE FIRST. Not recovered: leads refused 2026-09-06 to 2026-09-23 never became dashboard rows (no backfill; a read-only list was offered). Formspree's direct route is still 503 (FORMSPREE_WEBHOOK_SIGNING_SECRET unset). Claudia's chat prompt VALID MARKETS still lacks vegas (worker.js about line 52).

## Customer artwork from email (migration 048, APPLIED 2026-09-21 ~22:45 UTC; worker and Jarvis NOT yet deployed)

APPLIED 2026-09-21 on Sidd's "yes do it" for step 1 (sha1 f9d43961076f0e0a53c57afb9db4bc39888d8bbc, 61,123 bytes, commit bb195a6, six base64 pieces into localStorage hc048, sha1 checked in page and again after monaco setValue, Run clicked by coordinate, "Potential issue detected" dialog confirmed via javascript, "Success. No rows returned"). The first attempt (sha1 9faada18) was REFUSED by its own preflight because the live hc_can_read_order_logo was pasted on 2026-09-06 with different line breaks than the 035 file; bb195a6 compares the helper with all whitespace removed (rehearsal 106 scenarios). Verified from the droplet (scratchpad verify048.py): order_artwork_proposals 200 [] with the service key and 401 with no bearer, intake_messages.email_meta + artwork_scanned_at 200, hc_decide_proposed_artwork and hc_approve_order_artwork 403/42501 service + 401 no-bearer (present, locked to signed-in owners), 047 passed column 200, 045 proposals 200, 035 helper present. Droplet check before it: Pillow 12.2.0 installed, Ghostscript 10.02.1, both hand-imported logo records present. Usage words PATCHed 2026-09-22 00:30 UTC on Sidd's "yes do it" (scratchpad patch_usage.py, dry run first, compare-and-set on logo_asset->>checked_at): Alison Sheeley f6fb2ffc files[0] 'Coconut branding, Sienna Beach' -> 'Coconut', Allie Sugano 4544bc23 files[0] 'Coconut branding, Caliray Sweat Check' -> 'Coconut'; status, checked_at and every other key byte-identical, neither order had an order_prep_state row (no stamp check reset), logo_received stays false until Approve artwork sets it. Worker DEPLOYED 2026-09-22 19:02 UTC on Sidd's "yes do it" (gate 2): `npx wrangler deploy` from 91fb4e3 -> version 55ae3c69 at 100%, ARTWORK_PROPOSALS unset (secret list checked by name), the 19:05 UTC tick ran Ok with artwork null and 0 exceptions. Rollback target 472e2778. Jarvis PR #177 squash-merged 2026-09-22 19:11 UTC as 43f3974 (gate 3), autodeploy 19:12 UTC passed (1384 tests on the droplet), poller boot log "artwork fetch is OFF", Ghostscript 10.02.1, Pillow 12.2.0 unchanged, 0 errors after restart. Zero candidate rows at that moment (email_meta is recorded from the restart on). Droplet switch ON 2026-09-22 20:06 UTC (gate 4): ARTWORK_FETCH_ENABLED=1 appended to the droplet .env (backup .env.bak-pre-artwork-20260922T200559Z), only outlook-poller restarted, boot log 'artwork fetch is ON', first pass 'nothing to do', clean for the next cycles. Worker switch ON 2026-09-22 20:31 UTC (gate 5): ARTWORK_PROPOSALS=on -> version ffd2a5de, 20:35 tick ok with artwork counters all 0. PHASE 3 FULLY LIVE. Expect: Approve artwork on an order whose reconfirmation was already sent raises 'Details changed after the email went out: logo changed' (worker.js:1466 reads logo_asset_status and logo_received); Done closes it, Resend emails the customer. STILL TO DO: Sidd's live taps (plan decision 14).

Phase 2 replay (G8/G9) DONE 2026-09-23 00:13:56 UTC on Sidd's "yes do it": G8's Alison rehearsal was moot (her 2026-09-18 delivery is past, so her order is no longer a linker candidate; her logo is already on the card). Dry runs (read-only) since 2026-08-01 on 3,544 messages, 6 open orders visible to the linker: default scope would insert 0; --all-mail (the plan's recommended scope, no recorded decision) would insert 1. 96 kept-but-not-linked (61 lead, 21 linked_conversation, 14 artwork_attachment: Stripe receipts, Uline, stamp vendor, Alison's past .eps, none belonging to the 6 open orders), so no --link used. Apply --all-mail: inserted 1 (intake #70513, jmcrumpwal@bacardi.com 'Sadie's Logo' 2026-09-03, order e634c5b8 Bacardi invoice 3557, delivery 2026-10-04), 0 errors, replayed_at 2026-09-23T00:13:56Z. END-TO-END PROOF of Phase 3: artwork pass 00:14:01 skipped inline image.png, made order_artwork_proposals #1 (sadies logo wordmark charcoal.png, verdict ready, preview 2087-sadies-logo-wordmark-charcoal-1b951114795d99d8-preview.png), worker tick 00:15:17 sent the Artwork? push (notified_at set) and dismissed the replayed intake row as designed. NOT brought in: 'Fw: Bacardi Logo' from manci@bacardi.com 2026-09-08 is a near duplicate of an intake row that predates email_meta, so the pass cannot read its files; if Sadie's wordmark is the wrong logo, that forward needs a small re-listing script (plan section 5a line 319), its own yes do it. Undo of the replay: dismiss (never delete) where replayed_at = 2026-09-23T00:13:56Z.

Plan: `../PHASE3-ARTWORK-PLAN-2026-09-21.md` (sections 3, 5b and 7 are this
repo's half; the standing artwork rules live in
`../hc-field-app/calendar-delivery-logo-release.md`). Built on
`feature/address-proposals` on top of the quoted-answers commit 0c55333,
NEVER main. The why: the crew brand the coconuts from the file the customer
emailed, and until now that file reached the card only by a hand import
(Alison's .ps, Allie's SVG) or not at all.

- The artwork record is `orders.logo_asset` (migration 035): `{status:
  received|approved|needs_review, checked_at, source_received_at,
  source_ref, files:[{file_name, mime_type, original_path, preview_path,
  usage, sha256, ...}]}`. Paths are object names inside the PRIVATE
  `order-logos` bucket; `hc_can_read_order_logo(name)` (035) is the only
  thing that lets a signed-in phone sign a URL for one, and the three 035
  storage policies call it by name. Migration 036 fingerprints status,
  checked_at and the five file keys: ANY write to logo_asset resets the
  crew's stamp check on purpose. The crew projection (035) strips every
  other key, so owner-only keys (approved_at, approved_by, source_ref, the
  hashes) never reach a manager or crew phone.
- `migrations/048_order_artwork_proposals.sql` adds `intake_messages.
  email_meta` (jsonb object: sender name, To/Cc, internetMessageId, the
  attachment listing; written by the poller and the replay script) and
  `intake_messages.artwork_scanned_at` (stamped by the droplet pass); the
  owner-only table `order_artwork_proposals` (one row per FILE, unique on
  (order_id, sha256) and (intake_id, attachment_id), verdict ready |
  no_preview | too_large | fetch_failed, status pending | used | declined |
  superseded, decided_via app | cancelled | date_passed | invoice_changed |
  artwork_changed | already_on_card, snapshots of the invoice, the delivery
  day and the card's checked_at); `hc_decide_proposed_artwork(p_order_id,
  p_proposal_id, p_decision use|skip|dismiss)` (owner only; use appends
  the ONE file to logo_asset with usage 'Coconut', approved_at and
  approved_by, sets logo_received true, and the record reads approved only
  when every file carries approved_at; skip and dismiss decline; every
  refusal is `{applied:false, message}` with the plan's section 2
  sentence, never a raise). Two deliberate deviations from the plan's
  words, both in the 048 header: (1) a Use it RE-TAKES the card snapshot
  (card_checked_at_snapshot, card_files_at_scan) of every other pending
  row for that order in the same transaction, because the owner's own tap
  is not a change under him; read literally, plan 3D/5b would refuse the
  second file of a front-and-back email as artwork_changed for good
  (unique on order and sha256). (2) The intake row is dismissed only once
  the worker has read the email (`address_scanned_at` not null): the
  pass makes rows about 3 minutes after the email, the worker ticks every
  5, and a tap in between must not hide a reply that also carries a time
  or an address from the reply scan and the proposal scan; an unread row
  stays pending_review for the next tick. A preview_path is always a
  ...-preview.png (the pass never writes a raster original as its own
  preview; the app draws a raster original by itself); `hc_approve_order_artwork(p_order_id,
  p_checked_at)` (owner only, compare-and-set on checked_at, refuses
  needs_review and any file whose usage is not one of the 035 words);
  `hc_can_read_order_logo` re-created with the 035 text verbatim plus one
  clause (an active OWNER phone may sign a proposal's paths while the row is
  pending or was decided in the last 30 days; managers and crew never); and
  a 25 MB `file_size_limit` on the bucket. Both functions execute for
  authenticated only (anon and service_role revoked explicitly). Preflight
  refuses unless the installed helper is byte for byte the 035 text (or
  048's own re-run of it), the bucket is private, and the 045 columns
  exist. The rollback refuses while any row is pending or while a used
  row's file is still on a card (take it off by hand first, decision 11);
  it puts the 035 helper text back byte for byte and never touches
  logo_asset.
- Rehearse: `node rehearsal/run-048-order-artwork-proposals-pglite.mjs <pglite dir>`
  (105 scenarios: apply twice, every refusal sentence, the 035 behaviour of
  the helper kept, the crew projection, the check constraints, both unique
  keys, use then use on one email with the sibling re-snapshot, the
  dismissal window on an email the worker has not read, Approve artwork,
  the 30-day window, both rollback refusals, rollback twice and re-apply,
  five preflight guards).
- Worker (`runArtworkFollowUps`, inside the 5-minute `runProposalScan`,
  behind the `ARTWORK_PROPOSALS` secret, unset means off; documented in
  `worker/wrangler.toml`): one owner-only "Artwork? <surname>, <day>" banner
  per EMAIL (a file COUNT, never a file name; collapse `art-<intake_id>`,
  thread `prop-<intake_id>`, kind `artwork_proposed`, or "Artwork not
  saved" / `artwork_failed` when nothing on the email was saved; data =
  intake_id and proposal_ids), then `notified_at` stamped on exactly the
  rows that were pushed (`id=in.(...)`); then the retire step (cancelled,
  delivery day before today in New York, invoice moved from the snapshot,
  card checked_at moved from the snapshot: superseded with decided_via).
  THE BANNER WAITS FOR THE PASS: the fresh read embeds
  `intake_messages!inner(artwork_scanned_at)` and a group whose email the
  pass has not stamped yet is deferred (`deferred` in the counts). The
  pass renders one file per pass and stamps at the end, so a front and a
  back land a minute apart; a tick between them would push "carries 1
  artwork file" and, because push_queue inserts with ignore-duplicates on
  a stable id, swallow the second file's push while stamping its row. An
  email unstamped for 30 minutes (ARTWORK_BANNER_WAIT_MS, an upload that
  keeps failing) gets its banner with the rows in hand, and a row landing
  after that gets its own push: the queue id is derived from the pushed
  row ids. The worker never fetches bytes, never renders, never writes
  artwork; the droplet pass (hc-invoice-bot, `ARTWORK_FETCH_ENABLED`)
  writes the rows. A pending Artwork? row never holds a reconfirmation
  (decision 10, pinned in `worker/test-reconfirmation.mjs`). Tests:
  `node worker/test-artwork-proposals.mjs` (12 scenarios), plus the
  switch-off pin in `worker/test-proposal-scan.mjs`.
- Committing this work: add the Phase 3 files BY NAME (migrations/048*,
  rehearsal/run-048*, worker/worker.js, worker/wrangler.toml,
  worker/test-artwork-proposals.mjs, worker/test-proposal-scan.mjs,
  worker/test-reconfirmation.mjs, CLAUDE.md), never `git add -A`: the
  tracked `droplet/__pycache__/pushdrain.cpython-314.pyc` sits modified in
  the working tree (Python 3.14 recompiled it before this job) and would
  ride along. Retire that tracked .pyc in its own housekeeping commit
  (`git rm --cached`; `__pycache__/` and `*.pyc` are already in
  .gitignore).
- Deploy order (plan section 8, each its own "yes do it"): the
  quoted-answers worker fix alone (G2), then 048 through the SQL editor
  recipe (G3; probe `rpc/hc_decide_proposed_artwork` and
  `rpc/hc_approve_order_artwork` answer 401 with no bearer, the table
  answers 200 `[]` with the service key), then the Jarvis PR (rows exist
  before banners), then `npx wrangler deploy` from feature/address-proposals
  with ARTWORK_PROPOSALS unset (G5), then the droplet switch (G6), then
  the app build (G7), and the worker secret LAST (G8: a banner saying "Open
  Needs you" must never point at nothing). Kill: `wrangler secret delete
  ARTWORK_PROPOSALS` (rows already made stay visible in the app, so tell
  Sidd); the 048 rollback only with zero pending rows.

## Departure plan, stage 0 truth checks (recorded 2026-09-13, read-only)

Plan: `../DEPARTURE-PLAN-2026-09-12.md` (original + the app-only revision).
Probed from the droplet with the app's exact parameter names.

- `hc_set_delivery_request(p_order_id,p_window)` = 401: migration 038 IS live.
- `hc_authorize_notification_device(p_device_id)` = 401: migration 015c IS live
  (applied 2026-09-10). Do not paste it again.
- `hc_enforce_notification_destination_authorization` = 404 (022 absent) and
  `hc_sync_notification_device_pre_mfa_028` = 404 (028 absent): 041's preflight
  can pass. 016/017/022 must NEVER run after 041 as written; 028 only after 041.
- push_tokens columns: apns_token, device_id, email, platform, updated_at.
  Rows on 2026-09-13: Sidd (device id set, refreshed 04:15Z), Jayden (device id
  set, refreshed 00:54Z, he is role MANAGER not team), Veronika (device id NULL,
  legacy 2026-08-05 row). Lian (team, vegas) has NO row: that is what 041 fixes.
- field_workers: App Review team/ny, Hashim Nadir team/ny, Jayden Martin
  MANAGER/ny, Lian Alpuerto team/vegas, Sidd owner/ny (+ one inactive duplicate),
  Veronika Bo team/ny (unpaid tester, deliberate $0/hr).
- push_queue columns: id, kind, outbox_type, payload, attempts, claimed_at,
  created_at, next_attempt_at, done_at, last_error, dead_lettered_at,
  dead_letter_reason. There is NO delivered_at; done_at is the success stamp.
- Deployed droplet drainer, SWAPPED 2026-09-14 02:01:43 UTC (Sidd's "yes do
  it"): /opt/jarvis-invoice-bot/pushdrain.py is now the repo copy, 75,355
  bytes, sha1 b3f81475be424bd00fdf848108e50e213d069b1f (commit c0958c8 on
  feature/departure-plan; custom "body" key, collapse/expiration headers,
  413 handling, la_update). Rollback copy kept beside it:
  pushdrain.py.bak-aug4-cb11c963 (26,084 bytes, sha1 cb11c963..., the
  2026-08-04 original). Startup log: "pushdrain starting: interval=20s
  apns=on", heartbeats depth=0, plus one expected ERROR line "webhook
  Telegram outbox configuration problem: the current webhook outbox
  encryption key is missing" (WEBHOOK_OUTBOX_ENCRYPTION_KEY_CURRENT is not in
  the droplet .env; no webhook_telegram rows exist; one Telegram health notice
  to the owner per 6 h). Queue at swap time: 0 pending, last 7 days all
  'push' rows (la_update + alert), all delivered.
- No ghost 'Canelle' inquiry rows; only the real order 567ba3a6.
- Worker branch fix/worker-intake-and-vegas tip db94db4; the departure work
  continues on feature/departure-plan cut from it. main has no field-ops code.
- WORKER DEPLOYED 2026-09-14 02:06 UTC (Sidd's "yes do it"): Cloudflare
  version acb7b4de-7e54-4bc6-a73b-1e8236c82bea from feature/departure-plan
  head 79ad7ba (`npx --yes wrangler@latest deploy`, wrangler 4.131.1,
  252.93 KiB). Previous live version 3a9ae8e1 (2026-09-10) is the rollback
  target. Deploy only from feature/departure-plan until it is merged.
- WORKER DEPLOYED AGAIN 2026-09-14 14:01 UTC (Sidd's "yes do it all"): live
  version 0ed08287-0cdb-452a-851e-5ed5680050a4 from feature/departure-plan
  head ca106bb (wrangler 4.131.2, 267.14 KiB). Adds POST /team/invite (the
  Team screen's "Add someone": owner-only, creates the Supabase login and
  the field_workers row, best-effort TestFlight invite with a 19-minute App
  Store Connect token; contract in worker/test-team-invite.mjs) and the
  structured lock-screen card fields (stage, headline, jobTag, leaveByISO,
  etaISO, lateMinutes; build 33 phones ignore them). Probed live: no token
  and a garbage token both answer 401 {"ok":false,"error":"Authentication
  required"} with Cache-Control no-store; GET still falls through to the
  "bot is running" text. Rollback target: acb7b4de.
- RECONFIRMATION EMAIL LIVE IN PHASE A (2026-09-15 01:45 UTC, Sidd's "yes
  do it"): migration 044 applied ~01:25 UTC (24,430 bytes, sha1 27fea548;
  verify with partials-2026-09-14/verify044.py from the droplet); worker
  version 5525e3df from feature/departure-plan d069010 (secrets OWNER_CELL,
  then RECONFIRM_MODE=auto and RECONFIRM_TEST_TO=sidd@... -> version
  f590675f); Jarvis PR #171 merged (main 8836816, poller restarted on the
  time-based poll with .outlook_poll_state.json), droplet .env
  RECONFIRM_SEND_ENABLED=1 + RECONFIRM_TEST_TO. Every released draft goes to
  Sidd's own inbox with a [TEST for ...] subject tag and hands the slot
  back; no customer receives anything until RECONFIRM_TEST_TO is removed
  from the droplet .env (Phase B, needs "yes do it"). The hourly scan
  logs `reconfirmation scan: {mode, seen, drafted, held, ...}`; it drafts
  only 08:00 to 21:00 market time (seen 0 outside those hours is normal).
  Rollback: worker RECONFIRM_MODE=off (secret) stops drafting; droplet
  RECONFIRM_SEND_ENABLED unset stops sending; 044 rollback file exists.
  Plan: ../RECONFIRMATION-EMAIL-PLAN-2026-09-14.md; names:
  ../RECONFIRMATION-CONTRACT-2026-09-14.md.
- WORKER DEPLOYED 2026-09-14 16:45 UTC (Sidd's "yes do it"): live version
  1dcf73f0-5e52-4053-a714-6abbfdefa065 from feature/departure-plan head
  42086c9. THE FIRST REAL FALSE ALARM of the proposal scan: a customer's
  reply quoted "On Mon, Sep 14, 2026 at 1:24 AM Sidd Saxena
  <sidd@hamptonscoconuts.com> wrote:", "hamptons" inside the address counted
  as the brand keyword, and the app asked Sidd about "1:24 AM".
  extractArrivalTimes now skips reply attribution and Sent/Date/Received/
  Submitted lines outright and reads keywords with addresses and phones
  blanked out (test-departure-plan.mjs 12b pins the exact shape). The one
  false row (intake 63184) was retired by hand: status superseded,
  decided_via cancelled. Rollback target: 0ed08287.
- ASC SECRETS SET 2026-09-14 ~05:50 UTC: ASC_KEY_ID, ASC_ISSUER_ID,
  ASC_PRIVATE_KEY (hc-field-app/credentials/AuthKey_MJTT8WC4HJ.p8, the same
  key finish_testflight.py uses) and ASC_CREW_GROUP_ID (the external crew
  group). Names only; `wrangler secret list` shows them.
- APPLE MAPS SECRETS SET 2026-09-14 ~02:55 UTC (Sidd's "keep going"): key
  "HC Maps Server" LWC6536DM2 on Maps ID maps.com.hamptonscoconuts.field,
  APPLE_MAPS_KEY_ID / APPLE_MAPS_TEAM_ID / APPLE_MAPS_PRIVATE_KEY loaded with
  `wrangler secret put` (the .p8 stays in Sidd's ~/Downloads; Apple never
  re-issues it). Verified with one real call through the worker's own
  appleMapsJwt: garage -> Pridwin 10,686 s with traffic / 9,851 s static,
  213.7 km, ferry detected ("Take the North Haven - Shelter Island Ferry").
  routeProvider(env) now returns 'apple_maps'.
- Postgres 17.6. Cloudflare plan tier and Google Cloud billing: not checked
  (Sidd's accounts).
- 2026-09-13 evening: MIGRATION 040 IS LIVE (Sidd's "yes do it, run 040").
  Pasted byte-for-byte (19,181 bytes, sha1 db63d7774dfd9123a879ecc15d3fe427cb47fcd3),
  "Success. No rows returned". Verified: RLS on, one select policy for
  authenticated, anon has nothing, service_role writes, hc_departure_action
  executable by authenticated only (anon and public false), 42 columns, 3
  indexes, 0 rows; from the droplet: service GET 200 `[]`, no-bearer GET and
  RPC both 401/42501. 041 (notification_team_push_state) and 042
  (order_time_proposals) still 404: not applied. Do not paste 040 again; a
  re-run is harmless (idempotent) but pointless.
- 2026-09-13 20:47 UTC: MIGRATION 041 IS LIVE (Sidd's "yes do it, run 041").
  Pasted byte-for-byte (15,903 bytes, sha1 d03cd8f21be5032baf68d0ad1f31f0fcb0c922a7).
  Verified: hc_sync_notification_device carries the team branch and the
  ever_kept_team_token_at stamp, grants unchanged (anon none, authenticated
  and service_role execute); notification_team_push_state one row, service
  only; push_tokens rows untouched (3), 008 anon policy still present; 022 and
  028 absent. From now on 016, 017 and 022 must NEVER run as written (see the
  section above). 042 still 404.
- 2026-09-13, after 041: MIGRATION 042 IS LIVE (Sidd's "yes do it, run 042"),
  as committed in 9c58a08 (15,857 bytes, sha1 d4166b0c2174092fdc2cbdd1cabe13470182c792).
  The file was fixed FIRST: Supabase default privileges grant execute on
  every new public function to anon, authenticated and service_role
  (`pg_default_acl` shows `service_role=X/postgres`), so any postflight that
  demands "service_role cannot execute" needs an explicit
  `revoke ... from service_role`. 040's hc_departure_action still carries the
  default service_role execute (harmless, auth.uid() is null; tidy up in a
  later migration). Verified from the droplet: table 200 `[]`, anon 401,
  service RPC 403 permission denied.
- SQL editor paste trap (seen on 041 and 042): a migration with `drop` or
  `revoke` makes Supabase open a "Potential issue detected" dialog after Run,
  and the Chrome extension's find/screenshot go blind (they wait for
  document_idle, which never comes) while it is up. The database tells the
  truth: probe the new object from the droplet before doing anything else.
  javascript_tool usually still works: read
  `document.querySelector('[role="alertdialog"]')` and click its "Run query"
  button from a page script. The Return key is a coin flip (it ran 041 but
  hit Cancel on 042). Never click Run a second time without knowing the state.
