# Automations wiring

Module owner: `src/crates/assembly/core/src/flint_automations/`.
Self-contained; nothing outside it was edited.

## 1. Register the module

`src/crates/assembly/core/src/lib.rs`:

```rust
#[cfg(feature = "product-full")]
pub mod flint_automations;
```

`product-full` already enables `agent-runtime`, `scheduled-jobs` (for
`CronSchedule`/`CronJobTarget`) and `rusqlite`. Optional cleaner feature:

```toml
flint-automations = ["agent-runtime", "scheduled-jobs", "dep:rusqlite"]
```

The module validates trigger shape only. Cron expression validity and timezone
resolution stay with the existing scheduled-jobs runtime; GitHub repository
access and webhook secret strength remain host checks.

## 2. Storage

`AutomationStore::product()` opens
`~/.config/openbitfun/data/flint_automations.db` (same `user_data_dir` as
`flint_items.db`). WAL, `busy_timeout=5s`, `user_version=1` migration, one
connection per call. Tables:

* `automations` — trigger JSON (webhook plaintext blanked), `webhook_secret_hash`,
  target JSON, bound `item_id`.
* `automation_runs` — last 200 runs per automation.
* `automation_dedupe` — `(automation_id, dedupe_key)` primary key, claims pruned
  after 90 days.

Construct `AutomationService::new(AutomationStore::product()?)` once and keep
it in `AppState` (it is `Clone`; the SQLite path is the only state).

## 3. Commands

All requests are one structured `request` field:

```rust
flint_automations_list       ListAutomationsResponse { automations: Vec<AutomationView> }
flint_automations_get        GetAutomationRequest   { id } -> AutomationView
flint_automations_create     CreateAutomationRequest (= AutomationInput) -> AutomationView
flint_automations_update     UpdateAutomationRequest { id, ...AutomationInput } -> AutomationView
flint_automations_delete     DeleteAutomationRequest { id } -> DeleteAutomationResponse
flint_automations_set_enabled SetAutomationEnabledRequest { id, enabled } -> AutomationView
flint_automations_runs       AutomationRunsRequest { id, limit? } -> AutomationRunsResponse
flint_automation_dispatch_event  host-internal, not a UI command
```

`AutomationInput` fields: `name`, `prompt`, `target` (`CronJobTarget` wire shape
`{kind:"session"|"workspace",...}`), `trigger`, `enabled` (default true),
`itemId?`. `trigger` is exactly the editor payload from
`automationTrigger.ts`; `events` accepts legacy `pr_event`/`ci_status` and
serializes canonical `pull_request`/`check_suite`.

`AutomationView.trigger` always replaces the webhook secret with `********` and
reports `hasWebhookSecret`. Never add the digest to the view; it is not needed
by the renderer.

`update` is full replacement, not a patch: the renderer must resend the webhook
secret. An empty secret fails validation by design (no "keep existing"
sentinel).

Map `AutomationError` to the Tauri error string with `err.to_string()`; the
renderer can match `err.code()` via the `code: message` prefix if it grows
structured errors.

## 4. Schedule track

Timing belongs to the existing scheduled-jobs runtime; do not add a second cron
evaluator.

1. On `create`/`update` of an automation with `AutomationTrigger::Schedule`,
   mirror it into `CronService` with `CronJob.id = automation.id`,
   `payload.text = automation.prompt`, `target = automation.target`,
   `schedule = automation.trigger.schedule()`.
2. On `delete`/disable, mirror to `CronService`.
3. When the cron job fires, call
   `AutomationEngine::fire_schedule(&automation_id, scheduled_for_ms, Some(&cron_run_key))`.
   It claims a dedupe cursor, wakes `itemId` if bound, and records an
   `automation_runs` row. Passing the cron run key prevents a retried cron run
   from waking the same item twice.

If the host chooses not to mirror schedule automations yet, the schedule
trigger is still stored and visible, but it will not fire; do not silently
pretend it is scheduled.

## 5. Event track

Ingress normalizes provider payloads into `AutomationEvent`:

```rust
AutomationEvent::webhook(path, delivery_id, payload)
AutomationEvent::github(kind, repository, action, delivery_id, payload)
```

* **Webhook**: expose the requested `/hooks/<path>` route on the host, read the
  `X-Webhook-Delivery` header when present, verify
  `X-Webhook-Secret` with `automation.verify_webhook_secret(presented)` before
  lookup/dispatch, then call `engine.dispatch_event(&event)`. Return 404 for an
  unknown path and 401 for a bad secret; never echo either value.
* **GitHub**: validate the repository webhook HMAC with the host's existing
  GitHub integration secret, read `X-GitHub-Event` and `X-GitHub-Delivery`, and
  pass the JSON body. `pull_request` actions are carried in `action`; filter
  them with `where` conditions (`action = "opened"`), not new enum variants.
* Respond after `dispatch_event` returns; it is synchronous DB + sink work.
  If a sink can block, enqueue in the host and let the engine run on its worker.

`engine.dispatch_event` matches enabled automations, claims
`(automation_id, dedupe_key)` atomically, so GitHub redeliveries and webhook
retries cannot double-wake. Without a delivery id the key hashes the canonical
event JSON.

The engine is generic over `ItemWakeSink`:

```rust
impl ItemWakeSink for HostItemSink {
    fn wake_item(&self, wake: ItemWake) -> Result<(), String>;
    fn create_item(&self, item: ItemCreate) -> Result<(), String>;
}
```

Wire `wake_item` to the existing item/session wake path and `create_item` to the
todo/item creator. Both errors are stored as sanitized, length-capped run
detail and a failed wake creates one failure item only when
`wakeItemOnFailure` is true.

## 6. Wait track

A `wait` trigger is one-shot. The host runs a timer (reuse the scheduled-jobs
tick) calling `engine.fire_due_waits(now_ms)`. The dedupe key is the deadline, so
restarts and overlapping ticks cannot fire twice. Disabling an automation
before its deadline prevents firing; re-enabling after the deadline fires it
immediately (deadline dedupe still applies).

## 7. Remote scenarios

The automations database, event ingress, and wake sink live on the host that
runs the target session/workspace. In Peer Device Mode keep the default command
proxying (these commands are data-plane host operations, not controller-local
window/updater actions). For Remote Connect, the runtime host must expose event
ingress and its scheduler; a controller-side store would wake items on the wrong
machine. Remote workspaces are not an automation target in this module: the
`CronJobTarget` workspace ref is resolved by the existing scheduled-jobs
runtime, and event ingress is host-local.

## 8. Limits and tests

* Webhook path uniqueness is enforced across all automations at create/update.
* Conditions: max 20 per trigger, dotted path (numeric array indexes allowed),
  ops `= != in contains exists !exists`; `body.` prefix addresses the payload,
  plain paths resolve on the envelope then the payload.
* Name <= 120 chars, prompt <= 20,000 chars; target and trigger are required.
* `cargo test -p openbitfun-core --features product-full flint_automations`
  (only where Cargo is available). Tests cover secret-at-rest, alias round
  trip, condition ops, per-delivery dedupe, disable, wake failure item, wait
  one-shot, schedule slot dedupe, and webhook path conflicts.
