# Next session (updated 2026-12-24)

## State

Published as the public repo https://github.com/Moudoux/switchboard (MIT licence). Commits use the user's GitHub noreply address, set in this repo's git config. CI builds `ghcr.io/moudoux/switchboard` on pushes to `main`.

### Built and verified

- **Server** (`server/`, ~2,000 lines of Rust): ingest, SQLite schema, routing graph with validation, filters, templated HTTP targets, retries with backoff and jitter and `Retry-After`, fallbacks, retention cleanup, passkey-only auth with `enroll`, the GUI's API, SSE live events, and the `health` command. Six unit tests cover routing, conditions, templates, backoff and time formatting.
- **End to end against a scratch database:**
  - **Ingest:** `202` in about 1 ms; 401 without a token, 400 for an invalid body.
  - **Retries and fallback:** a dead target retried 3 times, gave up, and its fallback was delivered. Rendered URL, header and body reached a local receiver.
  - **Crash recovery:** the server was killed with SIGKILL during a retry, and the delivery was sent after restart.
  - **Presets:** the Discord, Claude Monitor and webhook presets render valid JSON through `/api/test`.
  - **Passkeys:** register through the enrolment link, sign out, sign in, all in headless Chrome with a virtual authenticator. A used link is rejected.
- **GUI** (`web/`): routing editor, notification history with deliveries and attempts, and passkey settings. Screenshots were checked in light and dark mode.
- **Image:** builds for amd64 and arm64 (63 MB and 73 MB). The amd64 container became healthy and served the GUI, and the arm64 binary ran under QEMU.
- **CI:** `just check` passes locally, and `actionlint` is clean. The workflow hasn't run on GitHub yet.

### Version 0.2.0 (2026-11-25, tagged `v0.2.0`, running on the Pi)

- **Dedupe node** (`dedup` in the graph): key template, window, `new` and `duplicate` outputs. Keys are stored as SHA-256 in `dedup_keys` and cleaned up hourly. A notification that only a dedupe node stopped gets status `duplicate`, and a note in `notifications.notes` with the original's id.
- **Quiet hours** on every target (`quietHours`, in `server/src/quiet_hours.rs`): start, end, days, IANA zone (jiff 1.0 with the tz database bundled), hold or drop, and a minimum priority that still goes through. A held delivery is `pending` with `held_until`, and its give-up time counts from then. A dropped delivery is `skipped`. Manual **Send again** and **Retry** skip both dedupe and quiet hours.
- **Apprise target** (`apprise` in the graph): talks to an Apprise API server, stateless (`/notify/` with `urls`) or stateful (`/notify/<key>` with `tag`). Priority sets the type: 4 is warning, 5 is failure. A 424 is retried. Taken from the apprise-api README: 424 means a service failed *or* no tag matched.
- **History filter by target:** `GET /api/targets` (targets in the graph plus targets that are only in the history), and `?target=` on `/api/notifications`. With a target set, the status counts and filters cover only that target's deliveries. New status filters: held, skipped, duplicate.
- **Migration** `0002_dedup_quiet_hours.sql`. **Tests:** 13, including a handler-level test (`api::admin::tests`) that runs the router and the list handler against a scratch database.
- **0.2.1:** `index.html` is served with `Cache-Control: no-cache`, and `/assets/*` with `immutable`. Before this, a browser could keep showing the previous GUI for hours after an update, which happened on the Pi with 0.2.0. Also: the Dockerfile's cargo registry cache is `sharing=locked`, because the parallel amd64 and arm64 builds broke each other's crate unpacking on a cold cache.
- **Not verified:** the GUI in a browser, and a real Apprise server. Loopback TCP on the Arch machine timed out on 2026-11-25, even for `python -m http.server` plus curl outside the sandbox, so neither a test server nor headless Chrome could be reached. It was likely OpenSnitch or a firewall rule. `just check` passes, including the typed GUI build.

### Version 0.3.0: group node (2026-11-25, released by CI)

- **Group node** (`group` in the graph, `GroupNode` in `graph.rs`): passes everything on to every target or group on its single output, which may lead only to targets and groups. A target's `fallback` may lead to a group; `Graph::fallbacks` expands groups (cycles and the failing target itself are skipped). Same rules in `isValidConnection`. The node card counts its outgoing connections with `useNodeConnections`.
- **Verified:** `just check` (test `routes_through_groups`), and end to end on a scratch database: source → group → two dead targets, the first falling back to a second group of two; all four deliveries were created, the last two as fallbacks. A group → source edge is rejected on save.
- **Not verified:** the GUI in a browser (node card colour `#d9875f`, inspector, connecting handles).

### Single sign-on with OpenID Connect (2026-11-28, not released yet)

- **What:** generic OIDC sign-in (`server/src/api/oidc.rs`, with the client in `oidc/client.rs` since 0.4.2). Code flow with PKCE S256, `state`, `nonce`, confidential client (secret sent with HTTP Basic). Discovery and JWKS are cached for 10 minutes and forgotten after a failed callback; a token signed with a key not in the cached JWKS fetches it again at once (at most once a minute).
- **Identities** are `oidc_identities` (migration `0003_oidc.sql`), keyed by (issuer, `sub`). Only linked ones sign in. Linking: Settings → **Link single sign-on** (`purpose: link`, needs a session), or the `enroll` page (`purpose: enroll`, uses up the token). An unlinked identity is sent to `/?sso=unlinked` with no session.
- **Flow state** (state, nonce, PKCE verifier, purpose) is in memory under the SHA-256 of a random token in the `switchboard_oidc` cookie (`SameSite=Lax`, `HttpOnly`, path `/api/auth/oidc`, 10 minutes), like passkey ceremonies. The session cookie stays `Strict`; a link from Settings records the starting session's hash and checks it is still live at the callback, because the Strict cookie isn't sent on the redirect back.
- **Callback:** `GET /api/auth/oidc/callback`, always a 303 into the GUI with `?sso=linked|unlinked|denied|expired|failed|signed-out` on anything but a plain sign-in.
- **Own HTTP client** for the issuer: no redirects, 15 s timeout, 1 MiB answers, plus `SWITCHBOARD_OIDC_CA_FILE` merged into the platform roots (`tls_certs_merge`). Deliveries keep their own client, unchanged.
- **`SWITCHBOARD_PASSKEY_LOGIN=false`** hides passkey sign-in (and `login/start` answers 403); registering a passkey through `enroll` still works. Removing a passkey or identity is refused when no way in would be left.
- **Tested:** `api::oidc::tests` run the real router against a mock provider on a local port (Ed25519-signed ID tokens, PKCE and client-secret checks): unlinked rejected, wrong state, wrong nonce, missing or foreign cookie, provider error, link from Settings then sign in, other `sub` rejected, link after sign-out refused, link through enrolment, last identity can't be removed, status and 403 with passkeys off. `config::tests` cover the settings.
- **Auto-register** (`SWITCHBOARD_OIDC_AUTO_REGISTER`, default `false`): an unlinked (issuer, `sub`) is linked in a transaction at sign-in, then gets a session. **Allowed groups** (`SWITCHBOARD_OIDC_ALLOWED_GROUPS`, comma-separated) gate every use of an identity, linked or not, including linking from Settings and `enroll` (`?sso=not-allowed`), and add the `groups` scope. `groups` is read from the ID token (`ExtraClaims` in `oidc.rs`, a list of names or one string). With auto-register on, the provider counts as a way in, so the last identity or passkey can be removed (it's linked again at the next sign-in). No migration was needed. Tests: auto-register on and off, groups pass and fail (missing, empty, wrong, already linked, link from Settings), another issuer refused, a `sub` linked at another issuer not accepted.
- **Not verified:** against the real Pocket ID at `https://auth.devops.lan` in a browser, and the custom CA against a real TLS server (only that the file is loaded at start).

### Dedicated targets and icons (2026-12-01, not committed or released yet)

- **New target types** in the graph: `discord` (`DiscordTarget`: `webhookUrl`, `username`, `icon` avatar|thumbnail|none, `mention`, `mentionPriority` or null), `ntfy` (`NtfyTarget`: `server`, `topic`, `token`, `tags`, `markdown`) and `claude-monitor` (`MonitorTarget`: `url` of the board, `textSize` 1-4, `showSource`). Their messages are built in Rust (`render_discord`, `render_ntfy`, `render_monitor` in `engine/send.rs`), not from templates. Every target's name, timeout, retries and quiet hours are a flattened `TargetCommon`; `Target::common()` replaces the per-field matches.
- **Old presets:** `http` nodes made from the old Discord, ntfy and Claude Monitor templates keep working. The inspector offers **Convert**, which keeps the node id (so its edges), name, retries and quiet hours, and takes the webhook URL, ntfy server, topic and Bearer token, or the board's address. The `+ Target` menu now has Discord, ntfy, Claude Monitor, Apprise and Webhook.
- **Icons:** `icon` on a notification (JSON field, or the `Icon` header for plain text; an http(s) URL of at most 2,000 bytes) and `icon` on a source node. The ingest handler stores the notification's own icon or else the source's in the new `notifications.icon` column (migration `0004_icons.sql`), so history keeps what was used. Templates get `n.icon`, filters can use the `icon` field. Discord uses it as `avatar_url` or the embed thumbnail, ntfy as `icon`. The Claude Monitor firmware can't draw images, and Apprise API has no per-message image, so neither uses it. The GUI shows the icon on the source card, in the source inspector (with a preview) and in the history.
- **Test request display:** an `Authorization` header shows as `Bearer •••` in the GUI's test result.
- **Verified:** `just check` (30 tests, including `renders_discord_messages`, `renders_ntfy_messages`, `renders_monitor_documents`, `validates_dedicated_targets`). End to end on a scratch database: the source icon as the default, overridden by a JSON `icon` and by an `Icon` header, a `file://` icon refused with 400, the icon in `/api/notifications`, and `/api/test` rendering each new target's request.
- **Not verified:** the new forms and cards in a browser, and real Discord and ntfy servers (avatar, thumbnail and icon display).

### Version 0.4.1: dependency updates (2026-12-15)

- **Updated:** all Rust and web dependencies to their newest version at least 7 days old. TLS moved from ring to aws-lc-rs, and React Flow from 12 to 13 (change handlers get a changeset instead of an array; its styles are in a CSS layer, so the app's global element styles win over them).
- **Held back by the 7-day rule:** `ecdsa` 0.17.1 and `p521` 0.14.1 (RUSTSEC-2026-0675 and -0662 affect P-521 signing; Switchboard only verifies signatures), and `serde` 1.0.230 (1.0.229 is yanked, with no advisory). `cargo update` picks them up once they're old enough.
- **Verified:** `just check`, the multi-arch image build, and the routing editor in headless Chrome (load, select, connect, refuse a bad connection, move, delete, discard, save).

### Version 0.4.2: own OpenID Connect client (2026-12-15)

- **Why:** `openidconnect` 4.1.0 needs `rsa` 0.9 (RUSTSEC-2023-0071) and the unmaintained `chrono`. Upstream has moved to `rsa` 0.10 in git but hasn't released it, and replacing `chrono` is still an open pull request.
- **What:** `server/src/api/oidc/client.rs`, on reqwest and `jsonwebtoken` 12 with aws-lc-rs, after the clients in CashPulse and Ferrofluid. It keeps what `openidconnect` checked: only algorithms the provider announces, HS* only with the client secret, exactly one matching key, `iss`, `aud` (no other audiences), `exp`, `nonce`, `at_hash`, and no `cty` or `crit` headers. The client ID and secret are form-encoded in HTTP Basic. The routes, the database and the settings are unchanged.
- **Left in `Cargo.lock`:** `chrono`, as an optional dependency that isn't compiled, so `cargo audit` still lists it. `rsa` 0.10.0 (fixed) comes with webauthn-rs.
- **Also:** Rust 1.100.1, Node 26, Debian 13 images, Ubuntu 26.04 runners, and no more stray box behind group nodes.
- **Verified:** `just check` (34 tests), the multi-arch image, and starting a sign-in against the real Pocket ID (discovery and keys), and an HTTPS delivery to a public server. Run `cargo build` before testing by hand: `cargo test` doesn't rebuild `target/debug/switchboard`. **Not verified:** a complete sign-in with Pocket ID in a browser.

### The shared security baseline (2026-12-15, released in 0.5.0)

The same baseline as CashPulse, Ferrofluid, Tidemark and Driftwatch.

- **Audit:** `cargo audit -D warnings` passes, and runs in CI and in `just check` (`just audit` alone). `ecdsa` 0.17.1, `p521` 0.14.1 and `serde` 1.0.230 are in, as security and yank fixes newer than 7 days. One exception in `server/.cargo/audit.toml`: `chrono` (RUSTSEC-2026-0543, unmaintained), which is locked but never built (serde_with's `alloc` feature names `chrono_0_4?/alloc`, and Cargo locks optional dependencies behind weak features). `ring` is in `Cargo.lock` the same way, and isn't built either (`cargo tree -i ring --target all -e all` is empty).
- **Held back by the 7-day rule (no advisory):** webauthn-rs 0.6.3 (drops `x509-parser`), rustls 0.23.49 (0.23.48 already offers X25519MLKEM768 first), aws-lc-rs 1.20.0, tokio 1.54.2, jiff 1.1.1, rand 0.10.5, tracing 0.1.45, tracing-subscriber 0.3.24, and their transitive updates. `cargo update` picks them up once they're old enough.
- **Hardening:** `PR_SET_DUMPABLE` 0 at start (no core dumps, no ptrace or `/proc/<pid>/mem` by other processes of the user); default features off on every dependency; release profile with thin LTO, one codegen unit and stripped symbols. webauthn-rs is without `attestation`, which only adds attested passkeys; stored `Passkey`s are unchanged.
- **OIDC, from CashPulse:** a fixed algorithm allowlist (on top of what the provider announces); `iat` required and `iat`/`nbf` not more than 60 s in the future; and a token signed with a key that isn't in the cached JWKS fetches the keys again during the same sign-in (at most once a minute). New tests: those checks, the key refresh, a replayed and an expired sign-in, token endpoint refusals (unknown code, wrong PKCE verifier), a discovery document for another issuer, and an unreachable provider.
- **Also:** `rust-version = "1.100"` in `server/Cargo.toml`, and the builder image pinned to `rust:1.100.1-trixie`.

### Version 0.5.0: email target through AgentMail (2026-12-16)

- **What:** `agentmail` in the graph (`AgentMailTarget`: `apiKey`, `inbox`, `to`, `region` us|eu), `render_agentmail` in `engine/send.rs`. AgentMail was picked over Resend (needs a verified domain to email anyone but yourself) and Gmail over SMTP (an app password that can also read the mailbox, and a mail library).
- **Idempotency:** the key is the delivery's id and a hash of the request. AgentMail answers 409 with the same code (`conflict`) for a request still in progress and for a key reused with other content; the hash rules out the second, so every 409 is retried. From its docs (`/errors.md`, `/knowledge-base/preventing-duplicate-sends.md`).
- **Write-only API key:** `hide_keys` and `restore_keys` in `api/admin.rs`. `/api/test` takes the node's `id` to use the saved key. Discord, ntfy, Apprise and HTTP credentials are still sent to the GUI.
- **Limits:** the free plan has 100 emails a day. See the daily limit below.
- **Look:** `email_html` draws a rounded card (tables and inline styles, with dark mode through a `<style>`). Checked in Chrome only, not in real mail apps.
- **Not verified:** a real send with a real key, and whether a free account can email any address (the docs name no restriction, but no promise either).

### GUI overhaul (2026-12-22, released in 0.6.0)

- **Shared pieces** are in `web/src/ui.tsx`: inline SVG icons, form controls, `ask()` in place of `confirm()`, and `toast()` in place of `alert()`. No new dependencies. `web/src/flow/kinds.ts` has each node type's name, icon and hint for the palette, cards and side panel.
- **Routing:** a palette to click or drag from, undo and redo, **Tidy up** (`layout.ts`), a **Disconnect** button on a selected connection, and a menu of node types when a connection is let go over the canvas. `problems.ts` shows what's unfinished on each card; the server's validation still decides. "Unsaved" compares with the saved graph, so undoing back to it is clean. **Save and make a token** does both.
- **The editor stays mounted** once opened, hidden on other pages and under the sign-in page when a session runs out, so unsaved changes survive both.
- **Notifications:** a source filter, days, the open notification in the address (`?id=`), arrow keys, and live updates that keep what **Load older** added.
- **React Flow 13:** `fitView`'s `padding` as a number is in pixels, not a fraction.
- **Verified** in WebKit (a `WKWebView` driven from a Swift script, since Chrome isn't installed on the Mac) against a scratch database, with scripted clicks and drags, in dark, light and phone sizes.
- **Not verified:** real passkey and single sign-on flows, touch, and other browsers.

### Daily email limit (2026-12-22, released in 0.7.0)

- **What:** `dailyLimit` on `agentmail` nodes (missing is 100, null is none), counted in `email_sends` (migration `0005_email_sends.sql`) by `engine/quota.rs`. Room is reserved in one SQL statement before sending and given back when the email certainly wasn't sent; a timeout keeps it. At the limit the delivery fails without an attempt and its fallbacks start.
- **From AgentMail's docs** (`/knowledge-base/rate-limits.md`, `/knowledge-base/agent-sign-up-limits.md`): the limit is per account, each recipient is one email, and the refusal is a 429 with `Daily send limit exceeded`, which is now final instead of retried. When its day starts isn't documented; we use midnight UTC.
- **GUI:** `GET /api/email-usage`, refreshed on the `usage` event, shown on the card and in the side panel.
- **Not verified:** against the real AgentMail, including the text of its 429.

### GUI consistency and phones (2026-12-24, not released yet)

- **Phones:** the toolbar fits down to 320 px (it used to push Save off the screen as soon as there were changes), page names show under their icons, and an **Add** button with names and hints stands in for the icon-only palette on small and touch screens. A graph that would be too small to read when fitted starts at its left end at a readable zoom (`showGraph` in `FlowEditor.tsx`). Touch targets are at least 36 px, and every field is 16 px, so iOS doesn't zoom in on focus.
- **History:** `/api/notifications` also counts `retrying` deliveries (tried at least once), so the list no longer says "Sending" for a retry.
- **Errors:** a server that can't be reached says so, instead of showing the sign-in page or a JSON parse error. `problems.ts` now also catches icon URLs, unnamed headers, quiet hours without days, Apprise keys and names Discord refuses.
- **Checked** in headless Chromium with a scripted tour: 320, 390, 844×390, 900, 1024 (touch), 1280 and 1440 px, in light and dark. **Not verified:** a real phone, and Safari.

### Review fixes (2026-12-24, not released yet)

- **Transactions** start with `db::begin_write` (`BEGIN IMMEDIATE`). A plain `begin()` that read first failed with SQLITE_BUSY_SNAPSHOT when another connection committed in between, which could leave a notification unrouted until a restart. Use it for every transaction that writes.
- **Fallbacks** work again after **Try again** and **Send again**: only targets that got a delivery since the start of the failing chain are skipped, not every target the notification ever went to.
- **Send again** with no matching target leaves the notification's status alone (it used to become "No route"), and an unknown id is a 404.
- **Stopping** ends the `/api/events` streams (`AppState::stopping`). An open GUI used to keep the server from stopping.
- **Deliveries:** `Retry-After: nan` no longer panics, only the start of a target's answer is read, and a huge give-up time can't overflow.
- **Smaller:** search takes `%` and `_` literally, "is" ignores case beyond ASCII, plain-text headers may be UTF-8, `Bearer` in any case, and passkey ceremonies are capped at 1,000 like single sign-on's.
- **GUI:** errors name the real cause (only 502 to 504 mean unreachable), a notification is called deleted only on a 404, **Undo** on the delete message brings back what was deleted even after other changes, and a failed status check after signing in or out says so.
- **Checked:** `just check`'s commands, stopping with an open event stream, and the GUI changes in headless Chromium.

## Next steps, in order

0. **Check 0.2.0 by hand once loopback works:** add a dedupe node and an Apprise target in the GUI, turn on quiet hours, and look at the inspector, the node cards and the history filter in light and dark mode. Run an Apprise API container (`caronc/apprise`) and use **Send a test notification** with an `ntfy://` URL.

1. **Test with Discord as the receiver.** For now this is the only target the user wants to test. Run Switchboard (locally with `just server` + `just web`, or on the Pi), then:
   - Add a Discord target (or convert the old preset node), set an icon on the source, and paste the channel's webhook URL in the GUI. The user pastes it; it's a credential, so don't ask for it in chat.
   - Use **Send a test notification**, then post real notifications with a source token.
   - Check the priority colours, `@here` at priority 5, long bodies (cut at 4000 characters), and a 429 from Discord's rate limit (it should honour `Retry-After`).
2. **Deploy on the Pi** through `system-config/pi`; propose the changes and let the user apply them:
   - A `switchboard` task: `~/stacks/switchboard/compose.yaml` from `deploy/compose.yaml`, `container_name: switchboard` on the external `nginx` network, and `SWITCHBOARD_ORIGIN=https://notify.devops.lan`.
   - A proxy template `notify.conf.template` from `deploy/nginx.conf.template`, plus its `include` line in `nginx.conf`.
   - DNS for `notify.devops.lan` if AdGuard doesn't already have a wildcard rewrite.
   - **Check that the user's browsers trust the `*.devops.lan` certificate.** Passkeys refuse certificate errors. If they don't trust it, use the Tailscale name (`notify.<tailnet>.ts.net`) as the origin.
   - Then `docker exec -it switchboard switchboard enroll`. The user runs this; it prints a one-time link.
   - The Claude Monitor target needs the board's IP, because containers can't resolve `claude-monitor.local`.

**Not planned now:** a Surface RT viewer. The design only has to stay open to more kinds of receivers: Claude Monitor, Discord, the Surface RT later. A possible later shape is a "viewer channel" node that viewer clients subscribe to over SSE with a viewer token, which also works behind NAT.

## Ideas not built yet

- Rate limiting, or grouping repeats into one digest (dedupe only drops or diverts them).
- Re-checking quiet hours on retries (today they apply only when a delivery is created).
- Other target types: exec, MQTT, SMTP (Apprise covers many of these through its server).
- An Apprise API service in `deploy/compose.yaml`.
- A secrets store for templates (`{{ secrets.discord_url }}`). Today a Discord webhook URL, which is itself a credential, is stored in the graph JSON and shown in the GUI.
- Delivery counts on the graph's target nodes.
- Graph version history and rollback in the GUI. Every version is already stored in `graph_versions`.
- API tokens for scripting the admin API.
- Integration tests for the API handlers.

## Decisions made

- **When the ack is sent:** the ingest endpoint answers after one SQLite insert (WAL, `synchronous=NORMAL`), not before. That takes about a millisecond, and the alternative would lose acknowledged notifications on a crash. The user asked for an immediate ack; this keeps it immediate in practice while staying durable.
- **Senders:** one endpoint for every sender. The source is identified by its token.
- **Auth:** passkeys only (webauthn-rs, pure Rust, no OpenSSL), with a single admin user.
- **Dependencies:** nothing younger than 7 days, unless it's a security fix that matters here. pnpm enforces this (`minimumReleaseAge`); Cargo doesn't, so check publish dates (`pubtime` in the crates.io index) after `cargo update`.
- **TLS:** rustls with aws-lc-rs, because rustls deprecated its ring provider in 0.23.48 (no post-quantum key exchange).
