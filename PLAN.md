# Auto-populating Job Application Tracker + Coding Progress Dashboard

## Planning assumptions and feasibility

- Solo developer, **three weeks / 21 days**, with 3-4 focused hours per day. Days 7 and 14 each combine one build task with reserved buffer time; Day 21 is the final buffer/release day.
- Use **Node.js + TypeScript**, PostgreSQL, Redis/BullMQ, and React/Next.js. One TypeScript codebase keeps the API, worker, and shared schemas approachable for a solo developer.
- Reminder delivery uses a **Telegram bot**. Gmail remains read-only. Users pair a Telegram chat with a short-lived one-time code; the bot token stays in deployment secrets.
- Use deterministic extraction first and define an LLM adapter interface with a mock implementation only. Low-confidence results go to review. Consider a real provider only after the rules baseline is measured and shown to need it; no inbox text leaves the app in the initial plan.
- When a deadline timezone is absent, infer the user's configured timezone, mark it as inferred, and send it to review before scheduling.
- Dashboard setup uses public platform handles. GitHub GraphQL calls use a server-configured token with no repository scopes and query only public data.
- Build approximately 100 **synthetic, labeled** evaluation messages from redacted Greenhouse, Lever, Workday, and campus-email templates. Keep a small, gitignored local set of real messages for private sanity checks only. Call it a “synthetic benchmark” in the README and any resume description; do not imply the metrics prove general inbox accuracy.
- Checkpoints: end of **week 1**, Gmail sync + MIME/ATS parsing; end of **week 2**, full applications pipeline with Kanban/review + benchmark metrics; end of **week 3**, reminders + coding dashboard + README.
- Develop locally through the stable-pipeline checkpoint. Decide whether/where to deploy only after that checkpoint; hosting is not assumed free, so re-check current usage pricing then. Do not spend the limited implementation days on a provider choice before the pipeline works. A live URL remains a release gate before claiming the original definition of done.
- Keep a BullMQ-compatible Redis service for local development and verify Redis 6.2+ compatibility, blocking-command support, and duplicated connections. Managed/serverless Redis selection is a deployment decision, not a reason to weaken the durable outbox.
- The three-week scope is still aggressive. If work runs over, follow the explicit cut order below rather than compressing tests or reliability work.

## 1. Architecture overview

```mermaid
flowchart LR
  User[User's browser] --> Web[Next.js web app]
  Web --> API[TypeScript API]
  API --> PG[(PostgreSQL)]
  API --> Redis[(Redis / BullMQ)]
  API --> GoogleOAuth[Google OAuth<br/>gmail.readonly]
  GoogleOAuth --> Gmail[Gmail API]
  Gmail --> Sync[Gmail sync worker]
  Redis --> Sync
  Sync --> Mime[MIME decoding and cleanup]
  Mime --> Extract[Classification and extraction]
  Extract --> LLM[LLM adapter<br/>mock only in MVP]
  Extract --> Match[Entity matching and event reducer]
  Match --> PG
  PG --> ReminderScheduler[Reminder scheduler]
  Redis --> ReminderWorker[Reminder delivery worker]
  ReminderScheduler --> Redis
  ReminderWorker --> Telegram[Telegram Bot API]
  Telegram --> API
  ReminderWorker --> PG
  Redis --> SnapshotWorker[Coding snapshot worker]
  SnapshotWorker --> CF[Codeforces API]
  SnapshotWorker --> LC[LeetCode GraphQL]
  SnapshotWorker --> GH[GitHub GraphQL]
  SnapshotWorker --> PG
  Web --> API
  API --> PG
```

### Data flow by module

1. **Gmail ingestion:** The user grants only `https://www.googleapis.com/auth/gmail.readonly`. A bounded initial import establishes a Gmail history cursor; subsequent syncs request changes after that cursor. A sync worker processes changed messages inline (rather than enqueueing separate per-message jobs), records the unique message ledger/result, and advances the cursor only after the history page is durably processed. A failed page retries from its old cursor. The worker decodes MIME and extracts text in memory, then discards it. Message IDs and extracted event fields are persisted; bodies, attachments, and raw provider payloads are not.
2. **Classification and extraction:** Decode Gmail's MIME tree and base64url transfer encoding, prefer usable `text/plain`, and otherwise clean HTML into text in memory. Rules for Greenhouse, Lever, Workday, and campus recruiting templates inspect sender display name, subject, and body because ATS sender domains do not identify the employer. A rules-based classifier and schema validator handle clear messages. The LLM adapter has a mock only; low-confidence results go to review. Each result becomes an event, an explicit review item, or an irrelevant-message outcome. Matching and the event reducer update the application's current-stage projection.
3. **Reminders:** A database-backed scheduler creates durable notification-outbox rows for future 72h, 24h, and 3h deadlines. BullMQ wakes Telegram delivery workers; the database uniqueness key is authoritative. Workers retry transient failures, move exhausted work to a dead-letter state, and re-check that a reminder still corresponds to the current deadline before sending.
4. **Coding progress:** A daily worker calls platform adapters, normalizes responses, and stores dated snapshots. The API serves the latest snapshot when an upstream is unavailable and identifies its age so the UI can show a stale badge. Insights are computed from stored snapshots and application events using plain code/SQL.

### Component boundaries

- **Web:** Applications Kanban, sorted deadline list, review/correction UI, coding dashboard, and settings/deletion flow.
- **API:** Authentication/session handling, validated HTTP endpoints, authorization, read models, and enqueueing durable work.
- **Worker:** Gmail sync/classification, reminder scheduling/delivery, and coding snapshots. Keep worker entry points separate while sharing typed domain logic.
- **Database:** Source of truth for users, extracted events, stage projections, reminder intent/delivery state, sync cursor, and coding history.
- **Redis/BullMQ:** Work dispatch, delayed wakeups, retry/backoff, and operational dead-letter queue. Redis is not the source of truth for idempotency or historical snapshots.

## 2. Proposed repository structure

```text
inbox-pipeline/
  apps/
    api/                 # HTTP API, OAuth routes, auth/session middleware
    web/                 # Next.js pages and UI
    worker/              # BullMQ worker and scheduled jobs
  packages/
    db/                  # PostgreSQL migrations, queries, typed repositories
    domain/               # Shared schemas, stage reducer, matching, metrics
    integrations/
      gmail/              # Gmail API client and sync
      extraction/         # Rules, LLM adapter, validation
      notifications/      # Telegram bot adapter
      coding-platforms/   # Adapter interface and platform implementations
  evaluation/
    labeled-emails/       # Redacted synthetic ATS/campus templates and expected labels
    local-private/        # Optional real-message sanity fixtures; excluded by .gitignore
    evaluate.ts           # Per-class precision/recall report
  tests/
    integration/          # API/worker tests with mocked external APIs
  docker-compose.yml      # Local Postgres and Redis
  .gitignore              # Includes evaluation/local-private/
  .github/workflows/ci.yml
  README.md
```

Keep the initial implementation as a small monorepo with a package manager workspace. Avoid a separate microservice for each integration; deploy the API, web app, and worker as separate processes from the same repository.

## 3. Database schema

Use UUID primary keys, `timestamptz` for instants, UTC internally, and explicit IANA timezone strings for user-facing scheduling. Enforce ownership in every query; application/event IDs alone are never sufficient authorization.

| Table | Important columns and constraints |
|---|---|
| `users` | `id`, `email` (unique), `timezone`, `ghost_after_days` (default 14), optional `telegram_chat_id` and `telegram_connected_at`, `created_at`. Email comes from the authorized Gmail profile; Gmail OAuth does not request OpenID/profile scopes. |
| `oauth_credentials` | `user_id` (PK/FK), `provider`, `refresh_token_ciphertext`, `nonce`, `key_version`, optional encrypted access-token cache and expiry, granted scopes, `updated_at`. Unique `(user_id, provider)`. The refresh token is encrypted before persistence. |
| `gmail_sync_state` | `user_id` (PK/FK), `history_id`, `bootstrap_completed_at`, `last_success_at`, `sync_status`, `updated_at`. Cursor advancement occurs only after the corresponding page/work has been durably recorded. |
| `gmail_processed_messages` | `id`, `user_id`, `source_email_id`, `history_id_seen`, `status` (`processing`, `processed`, `irrelevant`, `failed_review`), `attempt_count`, `last_error_code`, timestamps. Unique `(user_id, source_email_id)`. This ledger is the idempotency guard; the Gmail sync worker processes a history page before advancing its cursor, so a separate per-message reconciler is deferred. |
| `applications` | `id`, `user_id`, `company_name`, `company_key`, `role_title`, `current_stage`, `last_event_at`, `created_at`, `updated_at`, optional `archived_at`. `current_stage` is a rebuildable projection, not the event source of truth. |
| `application_events` | `id`, `user_id`, nullable `application_id`, `source_email_id`, optional `source_thread_id`, `event_type`, `email_received_at`, `event_date`, extracted company/role, `deadline_at`, `deadline_timezone`, timezone provenance, `confidence`, classifier/extractor version, `review_status`, `review_reason`, `created_at`. Unique `(user_id, source_email_id)` makes processing idempotent. No body, snippet, attachment, or raw provider payload columns. |
| `notification_outbox` | `id`, `user_id`, `application_id`, `deadline_event_id`, `deadline_revision`, `channel` (retain column; v1 value `telegram`), `reminder_offset_minutes`, `idempotency_key` (unique), `due_at`, `status`, `attempt_count`, `next_attempt_at`, `lease_until`, `provider_message_id`, `last_error_code`, `sent_at`, timestamps. One logical row per deadline revision, offset, and channel. |
| `coding_platform_accounts` | `id`, `user_id`, `platform`, `handle`, `enabled`, `last_success_at`, `last_error_at`, `created_at`. Unique `(user_id, platform, handle)`. |
| `coding_daily_activity` | `id`, `account_id`, `activity_date`, `activity_count`, `activity_kind` (`problems_solved`, `submission_activity`, or `contributions`), nullable `easy_count`, `medium_count`, `hard_count`, optional platform-specific normalized JSON, `fetched_at`. Unique `(account_id, activity_date)`. Difficulty columns are nullable: LeetCode's calendar provides activity totals without difficulty, and GitHub reports contributions rather than solved problems. |
| `coding_profile_snapshots` | `id`, `account_id`, `fetched_at`, nullable normalized solved/contribution totals, optional rating/current streak fields, source status. Index latest snapshot by `(account_id, fetched_at DESC)`. |
| `coding_rating_history` | `id`, `account_id`, `rated_at`, `rating`, optional contest name/rank, `fetched_at`. Unique `(account_id, rated_at, rating)` to tolerate repeated snapshots. |

### Relationships and indexes

- `users` owns credentials, sync state, processed-message rows, applications, application events, notification rows, and coding accounts. Account deletion synchronously removes user-linked rows and queued jobs; no deletion-request table is retained.
- Each `application_events(user_id, source_email_id)` references its unique processed-message ledger row. Irrelevant messages update that ledger but do not become application events.
- An application has many events; an event may have no application while awaiting review. A correction updates the event's extracted fields or assignment directly and rebuilds projections for the old and new applications. A separate correction audit table is deferred to v2.
- Index `applications(user_id, current_stage)`, `applications(user_id, last_event_at DESC)`, and `application_events(application_id, event_date DESC)`.
- Add a partial index on non-null `application_events(deadline_at)` for upcoming deadlines and indexes on `application_events(user_id, review_status, created_at)` and `notification_outbox(status, next_attempt_at, due_at)`.
- Index coding history by `(account_id, activity_date)` and `(account_id, rated_at)`. Allow difficulty counts to be null; do not encode “unknown” as zero.
- Put check constraints on confidence range, event/stage values, reminder offsets, and status values. Use migrations for schema changes.

### Reminder idempotency model

Build `idempotency_key` deterministically from the user, application, deadline revision, offset, and channel (for example: `user/application/revision/1440/telegram`). A transaction inserts the outbox row with a unique key and commits before enqueueing/waking BullMQ. A uniqueness conflict means the logical reminder already exists. The database row survives Redis loss and can be redispatched by the reminder reconciliation job.

When a deadline changes, increment its revision and mark unsent rows for the prior revision `superseded`; create rows only for reminder times still in the future. Before delivery, re-read the event/revision and skip obsolete work. This provides effectively-once scheduling and recoverable at-least-once delivery. **Exactly-once delivery cannot be guaranteed** if a provider accepts a message but the worker crashes before recording success, unless that provider supports its own idempotency key. Prefer a provider with idempotent send support; document and test the ambiguous-send limitation.

## 4. Pipeline logic

### Classification and event creation

1. Process changed message IDs in the history-sync worker. Insert/claim `(user_id, Gmail message id)` in `gmail_processed_messages`; a repeated ID is a no-op. Do not advance the history cursor until all messages from that page have completed. A failed page retries from its previous cursor and the unique ledger makes completed messages safe to skip.
2. Decode MIME/base64url, choose `text/plain` where possible, or strip markup from HTML into transient text. Apply deterministic sender display-name, subject, and body rules before general extraction. ATS domains such as `greenhouse.io` and `myworkday.com` are not company identities; extract the employer from the display name, subject, or body. The MVP's LLM adapter is mocked; ambiguous output goes to review, not an external provider.
3. Validate event class, company/role strings, deadline parseability, timezone, and confidence. Reject malformed output rather than inventing fields.
4. Mark irrelevant mail in the processed-message ledger; do not create an application event. Persist extracted fields for relevant mail, not message content.
5. Match against the user's applications. Attach only a sufficiently confident unique match; otherwise save an unassigned event as `needs_review` with candidate IDs and reason.
6. Recompute the affected application's stage projection and deadline revision in a transaction. Store no full body or raw LLM prompt/response.

### Stage-transition rules

Stages are `Applied`, `OA`, `Interview`, `Offer`, and `Rejected`. Map confirmation to `Applied`, assessment invitation to `OA`, interview invitation to `Interview`, offer to `Offer`, and rejection to `Rejected`.

- Preserve all event evidence and derive a deterministic projection by applying events in `event_date` order, with stable tie-breaking by source email ID.
- Positive stage transitions move forward only: `Applied < OA < Interview < Offer`. A lower-stage event never regresses a higher current stage, even if it is processed later or has a later received timestamp.
- A rejection is permitted from any stage. Once projected as `Rejected`, later contradictory positive evidence does not silently reopen it; put the conflicting event into review. A user correction can explicitly change/reassign evidence and rebuild the projection.
- A later offer does not override a rejection automatically. This conservative policy avoids silently “resurrecting” a closed application; the review UI explains the conflict.
- Deadline updates are independent from stage progression. A newly classified deadline for the same application creates a new revision; a correction or reassignment rebuilds the old and new application's projections and reminder schedules.
- Store event/received times separately. Gmail sync arrival order is not the event chronology.

### Entity matching

Start with explainable normalization and role similarity, not embeddings or a learned model:

1. Normalize company text: lowercase, Unicode normalize, strip punctuation and common legal/recruiting suffixes (`Inc`, `Ltd`, `Recruiting Team`), collapse whitespace. Sender domain is supporting evidence, not a sole match key. For ATS messages, extract the employer from the display name, subject, or body because domains such as `greenhouse.io` and `myworkday.com` are shared.
2. Normalize role text similarly; compare token overlap plus a simple string similarity score. Missing role is treated as weak evidence, not a wildcard that authorizes a match across multiple roles.
3. Candidate score combines normalized company agreement and role similarity. Auto-match only above a conservative threshold and with a clear margin over the second candidate. A company match with multiple plausible roles is review-required.
4. If there is no unique high-confidence candidate, create a review item rather than a new application or guessed association. A clearly high-confidence first application-confirmation event may create a new application; ambiguous company/role extraction goes to review.
5. Show extracted company/role, confidence, and candidates in the review UI. User can select an existing application, create a new one, correct extracted fields, or mark irrelevant. Update the event directly and re-run projections. A correction audit and learned company-alias table are deferred to v2.

**Known limitations:** subsidiaries/parent companies, rebrands, staffing agencies, forwarded mail, role changes, vague titles (“Software Intern”), multiple jobs mentioned in one email, and sender domains shared by many employers can defeat the heuristic. These must fall back to review; do not address them with silent fuzzy guesses.

### Out-of-order, duplicate, and low-confidence cases

- **Duplicate:** unique `(user_id, source_email_id)` in the processed-message ledger (and on the event) makes retries idempotent; database constraints, not process memory, enforce uniqueness. Avoid a separate per-message queue/reconciler in v1: the page cursor stays put until inline processing finishes.
- **Confirmation arrives after OA:** stage rank prevents regression regardless of worker arrival order. Preserve the confirmation event for audit. If timestamps contradict the known transition, surface it as a conflict only when it creates ambiguity; do not discard evidence.
- **Expired Gmail history cursor:** do not refetch the full mailbox. Mark the cursor invalid, perform a bounded recovery query for messages after the last known successful timestamp (with overlap for safety), deduplicate by Gmail message ID, then establish a new cursor. Show a sync warning if recovery cannot prove completeness.
- **Unmatched / low confidence:** persist an unassigned review event and expose it in a “Needs review” queue. Do not silently drop it, attach it to the most recent company, or create a speculative application.
- **Bad extracted deadline/timezone:** keep the extracted event with an explicit review reason; do not create a reminder until the instant and timezone are confirmed.

### Derived application insights

- **Ghosted:** flag non-terminal applications whose `last_event_at` is older than `users.ghost_after_days` (default 14). Compute on read or in a lightweight query; do not create synthetic events. Make the threshold configurable.
- **Funnel:** count distinct applications that have ever reached each forward stage, using the monotonic stage/event history. An application counts as having reached Applied when its highest positive stage is Applied **or any higher stage**, even if no confirmation email was received. Report Applied → OA, OA → Interview, and Interview → Offer conversion as `next-stage count / prior-stage count`, with zero-denominator shown as unavailable. Rejections remain visible separately and do not inflate forward-stage conversions.
- **Cross-platform activity:** the combined heatmap marks whether there was activity on a day and shows per-platform values on detail; it must not sum unlike units as if all were problems solved. LeetCode displays calendar activity/submission totals with difficulty breakdown unavailable. GitHub is explicitly labeled **contributions**, not solved problems. Codeforces difficulty may be derived from problem ratings using a documented, versioned mapping; retain raw rating for reproducibility. Weekly-vs-average comparisons remain per platform/activity kind; consistency may count active calendar days across platforms.

## 5. API design and background jobs

All endpoints require an authenticated session except OAuth start/callback, the Telegram webhook (protected by its secret token), and health checks. Use pagination, input validation, user-scoped queries, and structured errors.

### Main endpoints

| Method and path | Purpose |
|---|---|
| `GET /auth/gmail/start` | Start OAuth with state/PKCE and the Gmail read-only scope only. |
| `GET /auth/gmail/callback` | Validate state, exchange code, read Gmail profile email, encrypt tokens, create session. |
| `GET /api/me` | User, timezone, sync status, and settings. |
| `POST /api/gmail/sync` | Enqueue incremental sync; return job/status ID. |
| `GET /api/gmail/sync-status` | Cursor/sync health and actionable history-expiry warning. |
| `GET /api/applications` | Paginated board data grouped by stage, with upcoming deadlines and ghosted status. |
| `GET /api/applications/:id` | Application details and extracted event history. |
| `PATCH /api/applications/:id` | Correct company/role; stage changes happen through corrected event evidence and projection replay. |
| `GET /api/application-events/review` | List unassigned/low-confidence/conflicting events. |
| `POST /api/application-events/:id/review` | Assign/create/mark irrelevant, correct fields, and replay projections. |
| `GET /api/insights/applications` | Funnel counts/conversion and ghosted applications. |
| `POST /api/telegram/connect` | Create a short-lived pairing code; user sends `/start <code>` to the Telegram bot to pair the chat. |
| `POST /api/telegram/webhook` | Validate Telegram's webhook secret and complete pairing from the one-time code. |
| `GET /api/reminders` / `PATCH /api/reminders/settings` | Upcoming delivery state, Telegram connection status, and timezone/reminder settings. |
| `GET /api/coding-progress` | Normalized metrics, activity series, rating series, and stale metadata. |
| `PUT /api/coding-platforms/:platform` | Add/update a public handle. |
| `DELETE /api/coding-platforms/:platform` | Remove an account and its snapshots. |
| `DELETE /api/me` | Synchronously delete user-linked data and queued work, attempt Gmail grant revocation, and return `{deleted: true, gmailRevocation: ...}` after local deletion. |

### Background jobs

- `gmail.bootstrap`: bounded initial lookback; paginated; records baseline before incremental sync. Never fetch an unbounded mailbox.
- `gmail.history-sync`: fetch changes since saved Gmail history ID and process each message inline through the message-processing function. Advance the cursor only after the whole history page is durable; on failure, retry the same page. The unique message ledger makes completed messages safe to skip.
- `gmail.process-message`: shared processing function called inline by `gmail.history-sync` (not a separate per-message queue); fetch/decode transient content, classify/extract, validate, match/review, persist event, and recompute projections transactionally.
- `reminders.reconcile`: find future deadlines and missing outbox rows; supersede obsolete deadline revisions; repair missing BullMQ wakeups.
- `reminders.deliver`: lease due outbox record, revalidate current revision, call Telegram Bot API, record result; retry transient failures with exponential backoff and jitter; move exhausted failures to a dead-letter state with a re-drive path.
- `coding.snapshot`: fetch enabled accounts through adapters, persist idempotent dated snapshots, and retain prior successful data on upstream errors.
## 6. Key decisions and trade-offs

| Decision | Chosen approach | Alternatives considered and trade-off |
|---|---|---|
| Gmail sync | Gmail History API cursor after a bounded initial import; overlap recovery and message-ID dedupe if cursor expires. | (1) Periodic full mailbox scan is simpler but violates the no-full-refetch requirement and scales poorly. (2) Timestamp-only polling is easy but can miss changes, deletions, or same-time messages. History is incremental but cursor expiry needs an explicit recovery path. |
| Extraction | Rules/schema validation first; an LLM adapter interface with a mock only in the MVP. | (1) Rules-only is private/predictable but brittle on varied templates. (2) A real LLM may improve recall but adds cost, hallucination risk, and disclosure/privacy work. Add a real provider only if measured rules-baseline results justify it. |
| Entity matching | Normalized company key + role similarity, conservative unique-match threshold, direct user correction of the event. | (1) Company-only matching merges multiple roles incorrectly. (2) Embeddings/LLM matching add complexity and opaque failure modes. The heuristic is explainable and testable but intentionally sends edge cases to review; aliases and correction audit are v2. |
| Reminder channel | Telegram bot paired through a short-lived one-time code; keep `channel` in the outbox for future channels. | Email would require a separate provider and sender identity; Discord adds another integration. Telegram keeps v1 focused, but users must start the bot and delivery is subject to Telegram limits. |
| Reminder idempotency | PostgreSQL unique outbox key is authoritative; BullMQ is a retryable dispatcher, with reconciliation and deadline revisions. | (1) Redis job IDs alone can be lost when Redis is reset and do not provide durable audit. (2) A distributed lock alone prevents concurrent sends but does not close the crash-after-send gap. The outbox survives queue loss; provider idempotency is still needed for strict effectively-once external delivery. |
| Upstream failure handling | Persist last good coding snapshot, return it with `stale=true`, fetched timestamp, and error age; retry in background. | (1) Fail the whole dashboard when one API is unavailable, losing useful data. (2) Serve old data without a stale indicator, which is misleading. Stale-while-error behavior preserves utility while being explicit about freshness. |
| Backend framework | Fastify API plus separate TypeScript worker. | NestJS offers more structure but adds framework concepts and setup overhead for this scope. FastAPI is viable but would split the language/runtime across frontend and backend. |
| Current stage | Keep a rebuildable projection on `applications`, derive it from retained events and corrections. | Compute the entire history on every board request (simpler writes, slower reads) or store only mutable stage (faster but loses explainability). Projection plus event history balances both. |

## 7. Security plan

- Request exactly the Gmail `gmail.readonly` OAuth scope. Use state/PKCE, strict redirect URI allowlisting, short-lived one-time OAuth state, secure/HttpOnly/SameSite cookies, and server-side code exchange. Do not request Gmail send/modify or Google profile scopes.
- Read the Gmail profile email through the Gmail API to identify the account. Do not treat OAuth state or a browser-supplied email as identity.
- Encrypt refresh tokens at rest using authenticated encryption (AES-256-GCM) with a versioned key held in the deployment secret store, never in the database, repository, or logs. Plan key rotation and fail closed if the key is unavailable. Avoid logging access/refresh tokens, message text, prompts, or provider responses.
- Serialize token refresh per user; persist a rotated refresh token atomically. On revocation/invalid grant, stop sync and require reconnection instead of retrying indefinitely.
- Keep secrets in deployment secret stores and local `.env` files excluded from source control. Use separate dev/test/prod credentials. Restrict CI secrets to the deployment job that needs them.
- Set up OAuth consent screen in test mode and register no more than 100 test users. [Google's current OAuth documentation](https://developers.google.com/identity/protocols/oauth2) says refresh tokens for external apps in `Testing` expire after **7 days** unless the only requested scopes are basic identity scopes (`openid`, `email`, or `profile`); `gmail.readonly` is not one of those scopes. Make reconnect a first-class flow: detect `invalid_grant`, pause sync, preserve local application data, show a clear reconnect action, and test token expiry. Mention weekly reconnects in the README.
- The MVP sends no email text to an external LLM: the adapter is mocked, and uncertain messages go to review. If evaluation later justifies a real provider, first decide user disclosure, minimum-text policy, retention/training settings, and provider credentials.
- Store the Telegram bot token only in server-side deployment secrets. Validate Telegram webhook secret tokens, pair chats with short-lived single-use codes, and never trust a client-supplied chat ID. Never place bot credentials in the browser bundle.
- One-click deletion should immediately disable sync and reminder generation, attempt Gmail grant revocation, synchronously remove encrypted tokens and relational user data, cancel pending jobs, and return success without a deletion-request table. Delivery workers must re-check that the user and reminder are still eligible immediately before sending, preventing queued work from notifying a deleted user. If Google revocation fails, the success response must say that local data is deleted but manual Google access revocation may still be needed. Document backup retention.
- Develop locally. Once the pipeline is stable, compare hosting costs and choose deployment. Before selecting managed Redis, confirm the service is Redis 6.2+ compatible, supports BullMQ's blocking commands and duplicated connections, and does not impose an unsuitable per-command/serverless polling model.
- Authorize every read/write by authenticated user ID; validate external input, enforce CSRF protections for state-changing cookie-authenticated requests, and rate-limit OAuth/sync/review endpoints.

## 8. Testing strategy

- **Unit:** stage reducer for forward-only progression, rejection conflicts, ties, and out-of-order arrival; entity matching for name variants, ATS display-name/subject/body company extraction, multiple roles at one company, missing roles, ambiguity thresholds, and reassignment; deadline revision/rescheduling; timezone parsing; idempotency-key creation; ghosting/funnel math; nullable difficulty and adapter normalization.
- **Integration:** run API/worker against test PostgreSQL and Redis. Mock Google OAuth/token and Gmail endpoints to cover consent, callback state validation, token refresh/rotation, `invalid_grant` and reconnect, multipart/base64url message decoding, pagination, history cursor advancement, duplicate messages, expired-history recovery, and user deletion. Assert no full email text is persisted or logged.
- **Reminder integration:** use a mocked Telegram Bot API; simulate repeated enqueue, worker crash before send, crash after provider acceptance, transient failure, exhausted retry/dead-letter, deadline change racing with delivery, and Redis job loss/reconciliation. Assert one durable logical reminder per unique key and explicitly test/report the provider-dependent ambiguous-send limitation.
- **Coding adapters:** mock each upstream response, empty profile, rate limit, malformed payload, and outage. The LeetCode outage test must return cached data with `stale=true` and the prior fetch timestamp. Assert GitHub is labeled as contributions and does not invent difficulty counts.
- **Extraction evaluation:** keep approximately 100 redacted synthetic examples based on the developer's own Greenhouse, Lever, Workday, and campus templates, covering all six classes, ATS sender domains, ambiguous company/role, dates/timezones, and irrelevant mail. A script reports per-class precision, recall, support, and confusion matrix. Keep the synthetic benchmark in CI; keep real-message sanity-check fixtures in a local gitignored directory only. State “synthetic benchmark” in README and resume language.
- **CI:** lint, type-check, unit tests, migration checks, mocked integration tests, and synthetic extraction evaluation on every push. Keep live external APIs and private real-message fixtures out of CI.
- **Manual acceptance:** verify OAuth test-user flow and reconnect, Kanban/review with sorted deadlines, Telegram pairing, 72h/24h/3h schedule, stale badge, one-click deletion, README architecture/trade-offs, and local release health checks. Deployment selection happens after the pipeline is stable.

## 9. Day-by-day breakdown

Each day has one primary task budgeted for 3-4 focused hours. Day 7 and Day 14 each combine a build task with reserved buffer time; Day 21 is the final buffer/release day. If a primary task does not fit, use the buffer or the cut order below rather than dropping tests.

### Week 1 — Gmail sync and parsing checkpoint

| Day | Task | Done check |
|---|---|---|
| 1 | Scaffold the TypeScript workspace, local Postgres/Redis, API/web/worker shells, and CI. | Local services start; CI runs lint, type-check, and a focused test command. No deployment provider is selected. |
| 2 | Add core migrations for users, encrypted credentials, sync state, unique processed-message ledger, applications, and events. | Migrations apply cleanly; ownership and unique `(user_id, source_email_id)` constraints pass tests. |
| 3 | Implement Gmail OAuth start/callback with state/PKCE and only `gmail.readonly`; add mocked Google OAuth tests. | Mock rejects invalid state and wrong scopes; valid callback creates a session and stores no raw token. |
| 4 | Implement encrypted refresh-token storage, token refresh, invalid-grant reconnect UX, and one-click deletion. | Mocked `invalid_grant` pauses sync but preserves applications until reconnect; deletion removes user rows/tokens and cancels jobs. |
| 5 | Implement bounded Gmail bootstrap and incremental History API sync. | Mock Gmail pages establish a cursor and subsequent sync reads only changes, not a full mailbox. |
| 6 | Make page processing idempotent and cursor advancement crash-safe; test duplicates and expired-history recovery. | Replaying a page creates no duplicate effects; cursor advances only after durable processing; no separate Gmail reconciler is needed. |
| 7 | **Build + buffer:** decode multipart/base64url MIME and extract ATS company clues. | Tests cover multipart plain+HTML, HTML-only cleanup, Greenhouse/Lever/Workday/campus display names, subjects, and bodies. End-of-week checkpoint: Gmail sync + MIME/ATS parsing work locally. |

### Week 2 — full applications pipeline checkpoint

| Day | Task | Done check |
|---|---|---|
| 8 | Implement deterministic six-class classification, typed extraction schema, validation, mock LLM adapter interface, and evaluation-runner skeleton. | Rules classify clear fixtures; malformed or ambiguous output becomes `needs_review`; runner reports per-class metrics; no external LLM request is made. |
| 9 | Implement deadline parsing, timezone provenance, and reminder eligibility validation. | Explicit and inferred timezones are distinguishable; invalid/uncertain deadlines cannot schedule reminders. |
| 10 | Implement normalized company/role matching and review thresholds, emphasizing ATS messages. | Tests cover name variants, Greenhouse/Workday sender domains, multiple roles at one company, and ambiguity without false auto-match. |
| 11 | Implement stage reducer, out-of-order handling, direct event correction, ghosted detection, and funnel math. | Late confirmation cannot regress OA; corrected event rebuilds stage; applications starting at OA count in the Applied funnel denominator. |
| 12 | Curate and label the approximately 100-message synthetic benchmark from redacted ATS/campus templates. | All six classes have expected labels; real sanity-check emails stay in a local gitignored directory. This is a high-risk 3-4-hour task; use the Day 14 buffer if needed rather than lowering label quality. |
| 13 | Implement applications/review API read models and focused API tests. | API returns board/review data plus 14-day ghosted and corrected funnel insights; applications first seen at OA count in the Applied denominator. |
| 14 | **Build + buffer:** implement the basic Kanban and needs-review correction flow, then run the full benchmark. | User can review an unmatched email and see its application updated; runner reports precision/recall/support and confusion matrix. End-of-week checkpoint: full application pipeline with Kanban/review and benchmark metrics. |

### Week 3 — reminders, coding dashboard, and README

| Day | Task | Done check |
|---|---|---|
| 15 | Add the PostgreSQL reminder outbox, idempotency key, and 72h/24h/3h scheduling. | Unique key prevents duplicate logical reminders; future reminders are scheduled once; missed/expired offsets are handled explicitly. |
| 16 | Implement Telegram pairing and notification delivery. | One-time pairing code links the user's chat; mocked Telegram API receives a due reminder; bot token is not stored in the database or browser. |
| 17 | Add delivery leases, retry/backoff, dead-letter handling, and deadline-change rescheduling. | Transient errors retry; exhausted jobs enter DLQ; a changed deadline supersedes old reminders and creates the valid new schedule. |
| 18 | Implement reminder reconciliation and crash/race integration tests. | Redis job loss is repaired from PostgreSQL; stale deadline revisions cannot send; ambiguous send/ack limitations are documented. |
| 19 | Implement coding adapter interface/schema and Codeforces daily activity/rating adapter. | Adapter contract exposes `fetchProfile`, `fetchDailyActivity`, and `fetchRatingHistory`; Codeforces fixture data persists idempotently and difficulty mapping retains raw rating. |
| 20 | Implement LeetCode adapter, daily snapshots, stale-cache response, and core metric calculations. | LeetCode outage returns cached data with `stale=true`; nullable difficulty stays unknown; heatmap/streak/consistency/weekly-vs-average calculations pass fixed fixtures. |
| 21 | **Final buffer + release:** wire the already-tested coding metrics into a plain dashboard, finish the README, and run release acceptance. Decide the deployment path after the week-2 pipeline checkpoint; deploy only if time permits without compromising correctness. | Required dashboard metrics and stale badge work; README includes architecture, trade-offs, and “synthetic benchmark” wording; acceptance results are recorded. GitHub GraphQL is deferred by default. If deployment does not fit the release buffer, report the live-URL DoD as unmet rather than claiming completion. This day is intentionally high-risk; cut dashboard polish first and preserve correctness/release checks. |

### Schedule risk and cut line

The three-week schedule is aggressive even at 3-4 hours per day. Preserve correctness gates: Gmail idempotency/dedupe, review for uncertain matches, token encryption/reconnect, outbox/reconciliation, and deletion. Cut in the requested order: (1) defer GitHub GraphQL, (2) replace any graphical timeline with a sorted deadline list, (3) reduce dashboard polish while retaining required metrics and stale behavior. If a task exceeds its timebox, move it to Day 7/14/21 or apply this cut order; do not silently cram it into another day or claim unfinished work is complete.

## 10. Risks and mitigations

| Risk | Mitigation |
|---|---|
| LeetCode unofficial GraphQL changes or blocks requests | Isolate it behind one adapter, set timeouts/rate limits, retain last good snapshot, expose stale age, and test outage behavior. Treat the endpoint as best-effort, not a source of truth. |
| Gmail restricted-scope OAuth test mode limits access to 100 testers and causes weekly reconnects | Google's current docs state that refresh tokens for external apps in `Testing` expire after 7 days for non-basic scopes; `gmail.readonly` is in scope. Detect `invalid_grant`, pause sync, preserve tracker data, offer reconnect, and document this limitation in README. |
| Rules baseline misses unusual messages | Keep the adapter interface and mock only; measure per-class precision/recall, route uncertain results to review, and consider a real provider only if measured results justify the privacy/cost trade-off. |
| ATS sender domain hides the employer, causing wrong company extraction | Parse MIME first; add Greenhouse/Lever/Workday/campus fixtures and rules for sender display name, subject, and body; route uncertain companies to review rather than matching by ATS domain. |
| Wrong entity match merges distinct roles or employers | Require unique company+role match above threshold; review ambiguous cases; allow direct event correction; test variants and multiple roles. |
| Deadline timezone ambiguity causes early/late reminders | Store UTC instant plus IANA zone and provenance; use user's zone only as an explicit inference; require review before scheduling inferred deadlines. |
| Worker crashes or queue data is lost | PostgreSQL reminder outbox is authoritative; reminder reconciliation restores queue work; lease/retry/dead-letter state is observable. Gmail sync does not advance its history cursor until inline page processing completes. Document external send/ack ambiguity. |
| OAuth refresh token is revoked or encryption key is misconfigured | Fail closed, stop processing, expose reconnect/operational error, and keep encryption key versioned in deployment secrets with rotation procedure. |
| Hosting costs or Redis incompatibility block deployment | Develop locally until the pipeline is stable, then compare current provider estimates. Confirm Redis 6.2+, blocking-command/duplicate-connection support, and billing behavior before deployment. |
| Three-week scope exceeds available time | Protect correctness and use the explicit cut order: GitHub adapter, graphical timeline (keep sorted deadlines), then dashboard polish. Do not silently drop a required test or claim unmet DoD. |
| Synthetic evaluation looks better than real-world accuracy | Base synthetic variants on real ATS/campus templates, keep only synthetic examples in CI, use a small local gitignored real-email set for sanity checks, and call all reported metrics a “synthetic benchmark.” |

## 11. Open questions before implementation

The following decisions are resolved from the latest planning feedback:

- Reminders use Telegram; the outbox retains its `channel` column.
- LLM support is an adapter interface with a mock only; a real provider is considered only after measuring the rules baseline.
- If the schedule slips, defer the GitHub adapter first.

Remaining decisions for after the pipeline is stable:

1. Which hosting provider and monthly budget are acceptable after comparing current prices and Redis compatibility?
2. If evaluation shows the rules baseline is inadequate, which real LLM provider and user disclosure/privacy policy are acceptable? Until decided, uncertain messages remain in review.

## Current references checked (2026-12-17)

- [Google OAuth 2.0 documentation](https://developers.google.com/identity/protocols/oauth2) — testing-mode refresh-token expiry guidance.
- [Railway pricing](https://railway.com/pricing) and [Fly.io pricing](https://fly.io/pricing/) — re-check after the stable-pipeline checkpoint before choosing a host.
- [BullMQ documentation](https://docs.bullmq.io/) and [connection guide](https://docs.bullmq.io/guide/connections) — Redis version support, worker connections, duplicated connection requirements, and blocking commands.
