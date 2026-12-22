# Switchboard

A small, self-hosted notification server. Every project you run sends its notifications to one endpoint, and Switchboard stores them and routes them onwards: to webhooks, Discord, a status display, or anything else that takes an HTTP request. You wire up the routing as a graph in a web GUI.

A sender only ever needs one URL and one token. Changing where notifications end up never touches the senders.

```
 backup script ─┐                       ┌─▶ Discord #alerts ──(fallback)──▶ status display
 3D printer ────┼─▶ Switchboard ─ filter┤
 home server ───┘    (stores it,        └─▶ archive webhook
                      answers at once)
```

## Features

- **One ingest endpoint:** `POST /api/v1/notify` with JSON, or plain text for quick shell use. Each source has its own token.
- **Answers at once:** a notification is stored in SQLite and acknowledged with `202 Accepted` in about a millisecond. Routing and delivery happen afterwards, so a sender is never held up by a slow or broken target.
- **Routing graph:** draw sources, filters and targets in the GUI with [React Flow](https://reactflow.dev). Filters route on priority, tags, title, body, source or anything in the notification's `data`, with a `match` and an `else` output.
- **Deduplication:** a dedupe node lets a notification through once and sends repeats with the same key down a `duplicate` branch, or nowhere, for a time window.
- **Quiet hours:** each target can hold its notifications until morning, or drop them, with urgent ones still going through. Times follow the target's time zone and daylight saving.
- **Built-in targets:** Discord (an embed through a channel webhook, coloured by priority, with an optional mention for urgent ones), ntfy (push to the phone app, ntfy.sh or self-hosted), email (to any address, through [AgentMail](https://www.agentmail.to)) and the Claude Monitor display each have their own short form in the GUI.
- **Icons:** give each source an icon in the GUI, and a notification can bring its own instead. Discord shows it as the avatar or in the embed, ntfy on Android, and HTTP templates get it as `n.icon`.
- **Apprise:** a native target for an [Apprise API](https://github.com/caronc/apprise-api) server reaches Telegram, ntfy, email, Pushover, Matrix and the 100+ other services Apprise supports.
- **Flexible HTTP targets:** the URL, headers and body are [Jinja templates](https://docs.rs/minijinja), so one target type covers webhooks, Home Assistant, Gotify, Slack and most other services.
- **Retries and fallbacks:** each target retries with exponential backoff and jitter, honours `Retry-After`, and gives up after a number of attempts or a length of time. When a target gives up, the notification goes on to its fallback targets.
- **Survives restarts:** everything is in SQLite. After a crash or restart, unrouted notifications are routed and interrupted deliveries are sent again.
- **History:** every notification, delivery and attempt, with HTTP status, error and response, live in the GUI. Filter it by target, status or text. Redeliver a notification or retry a single delivery with one click.
- **Passkeys and single sign-on:** the GUI has no passwords. Sign in with a passkey, or through any OpenID Connect provider (Pocket ID, Authelia, Authentik, Keycloak and others) once its account is linked. The first passkey or link is made through a one-time link printed in the server's terminal.
- **Small:** one Rust binary that also serves the GUI, and a multi-arch image for `linux/amd64` and `linux/arm64` (Raspberry Pi).

## Running it

```sh
docker run -d --name switchboard -p 8080:8080 -v ./data:/data \
  -e SWITCHBOARD_ORIGIN=https://notify.example.lan \
  ghcr.io/moudoux/switchboard:latest
```

Passkeys only work over HTTPS with a certificate the browser trusts, or on `http://localhost`. Put Switchboard behind your reverse proxy and set `SWITCHBOARD_ORIGIN` to the address you open it at. [deploy/](deploy/) has a compose file and an nginx site.

Then register your first passkey:

```sh
docker exec -it switchboard switchboard enroll
```

It prints a link that works once, within 15 minutes. Open it, register a passkey (or link single sign-on, below), and you're signed in. Add more passkeys later under **Settings**, or run `enroll` again to set one up on another device. The command only runs in a terminal, so the link never ends up in a log. It's also the way back in if you ever lock yourself out.

## Single sign-on (OpenID Connect)

Switchboard can sign in through an OpenID Connect provider, with the authorization code flow, PKCE (S256), `state` and `nonce`, as a confidential client. It reads the provider's endpoints from `<issuer>/.well-known/openid-configuration`, and checks the ID token's signature against the provider's keys, and its `iss`, `aud`, `exp` and `nonce`.

1. In the provider, add a client (confidential, with a secret) with the callback URL `https://<your Switchboard>/api/auth/oidc/callback`, the address in `SWITCHBOARD_ORIGIN` plus that path. The scopes are `openid profile email` unless you change `SWITCHBOARD_OIDC_SCOPES`; only `openid` is needed.
2. Set `SWITCHBOARD_OIDC_ISSUER`, `SWITCHBOARD_OIDC_CLIENT_ID` and `SWITCHBOARD_OIDC_CLIENT_SECRET_FILE` (or `SWITCHBOARD_OIDC_CLIENT_SECRET`), and restart. When the provider's certificate comes from your own CA, point `SWITCHBOARD_OIDC_CA_FILE` at it.
3. **Link your account.** Unless auto-registration is on (below), only a linked account can sign in; any other gets an error and no session. An account is the provider's issuer and its user id (`sub`), never the email address. Either:
   - signed in with a passkey, open **Settings** and click **Link an account**, or
   - run `switchboard enroll` and, on its page, choose the single sign-on button instead of registering a passkey.
4. Optionally, set `SWITCHBOARD_PASSKEY_LOGIN=false`, so the sign-in page only offers single sign-on. Passkeys you have stay registered, and `enroll` still works.

### Letting the provider decide who signs in

With `SWITCHBOARD_OIDC_AUTO_REGISTER=true`, an account that isn't linked yet is linked the first time it signs in, and gets a session. Switchboard has one shared owner, so everyone who signs in can do everything. **The provider's access settings are then the real gate**: limit who may use the client there, such as Pocket ID's allowed user groups for the client. Accounts linked this way show under **Settings** like the others and can be unlinked, but unlinking only lasts until the account signs in again; to keep someone out for good, take their access away at the provider.

`SWITCHBOARD_OIDC_ALLOWED_GROUPS` adds a check in Switchboard too: with a list such as `switchboard,admins`, signing in and linking need one of those names in the ID token's `groups` claim, and the `groups` scope is asked for. This applies to accounts already linked as well. The provider must put group names in the ID token, as Pocket ID, Authelia and Authentik do.

Matching is always by issuer and `sub`. An ID token from another issuer is refused, and an account linked at a former issuer doesn't sign in at the new one.

Senders' tokens on `/api/v1/notify` are not affected.

## Sending notifications

In the GUI, add a **source** for each project, save, and make a token for it. Then:

```sh
curl -X POST https://notify.example.lan/api/v1/notify \
  -H "Authorization: Bearer $SWITCHBOARD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"title": "Backup done", "body": "2.1 GB in 4 min", "priority": 3, "tags": ["backup"]}'
```

| Field      | Type            | Notes                                                       |
|------------|-----------------|-------------------------------------------------------------|
| `title`    | string          | A title or a body is required (`message` works for `body`). |
| `body`     | string          |                                                             |
| `priority` | 1–5             | 1 is lowest, 5 is urgent. Default 3.                        |
| `tags`     | list of strings |                                                             |
| `url`      | string          | A link the notification is about.                           |
| `icon`     | string          | An http(s) image URL. Default: the source's icon.           |
| `data`     | object          | Anything else, for filters and templates.                   |

[SENDING-NOTIFICATIONS.md](SENDING-NOTIFICATIONS.md) is a self-contained guide to sending, with examples in Python, Node and shell, written so that an agent or a script's author can follow it without reading anything else.

Unknown fields are rejected, so typos show up straight away. The answer is `202 {"id": "..."}`, or `400`/`401` with `{"error": "..."}`.

For shell scripts, plain text works too:

```sh
echo "nightly backup failed" | curl -X POST https://notify.example.lan/api/v1/notify \
  -H "Authorization: Bearer $SWITCHBOARD_TOKEN" -H "Content-Type: text/plain" \
  -H "Title: Backup" -H "Priority: 5" -H "Tags: backup,failed" --data-binary @-
```

## Routing

- **Source:** where notifications come in. Connect it to filters, groups or targets. It can have an icon URL, used for notifications that don't send their own `icon`. The icon a notification got is stored with it, so changing a source's icon later doesn't change past ones.
- **Filter:** a list of conditions, all or any of which must match. A notification leaves through `match` when it passes and `else` when it doesn't. Fields are `title`, `body`, `priority`, `tags`, `source`, `url`, `icon` and `data.<path>`, such as `data.printer.bed`. Text comparisons ignore case, and `tags contains x` means one of the tags is `x`.
- **Dedupe:** works out a key for each notification from a template (by default the source, title and body). The first notification with a key leaves through `new`. One with the same key leaves through `duplicate` while the last one that went through `new` is less than the window old. Leave `duplicate` unconnected to drop repeats. What a dedupe node has seen is kept in the database, so it survives restarts. A notification that only a dedupe node stopped is shown as a **duplicate** in the history, with a link to the original.
- **Group:** bundles targets. Everything that reaches a group goes on to every target and group connected to its output, so a source or filter needs one edge to reach them all, and a target's `fallback` can lead to a whole group. A group's output connects only to targets and groups.
- **Discord target:** posts to a channel webhook. The embed has the title (linked to `url`), the body (cut at 4,096 characters), a colour by priority, and the source and tags in the footer. Set the name it posts as, where the icon goes (avatar, embed thumbnail or nowhere), and a mention (`@here`, `@everyone`, `<@&role id>`) for priority 5, 4 and up, everything or nothing. Discord's `429` is retried after its `Retry-After`.
- **ntfy target:** publishes to a topic on ntfy.sh or your own server, with an optional access token. Priorities 1–5 are ntfy's own, `url` opens on a tap, the icon is shown on Android, and tags can be sent (ntfy shows emoji names as emoji). A new target gets a random topic, because anyone who knows a topic's name can read it on ntfy.sh.
- **Email target (AgentMail):** emails one or more addresses from an inbox at [AgentMail](https://www.agentmail.to), so it needs no mail server or domain of your own. Make an inbox and an API key (`message_send` is the only permission it needs) in its [console](https://console.agentmail.to). The title is the subject, and the message is a card with the source, a coloured priority label, the title, the body, a button for `url` and the tags, with a plain text version for mail apps that don't show HTML. Addresses in the same target see each other. The API key is write-only: the GUI never gets it back after saving, though the database holds it in plain text, like other targets' credentials. Each delivery has an idempotency key, so a retry doesn't send a second email. **Daily limit:** AgentMail limits how many emails a plan can send a day (100 on the free one). The target counts its emails, shows today's count on its card, and stops at the limit you set (100 unless you change it, or none). From then on notifications go straight to its `fallback`, or fail when nothing is connected. As at AgentMail, each address counts as one email. Targets with the same API key count together, and tests and **Try again** count too. The day starts at midnight UTC; AgentMail doesn't document when its own does. Emails sent outside Switchboard aren't counted, but when AgentMail says the daily limit is reached, the fallback takes over at once as well.
- **Claude Monitor target:** draws the title in a colour by priority, the body and the source on the board's 320×240 screen through `POST <address>/display`. The board can't show images, so it has no icon.
- **HTTP target:** sends any request, built from templates. Targets made from the old Discord, ntfy and Claude Monitor templates show a **Convert** button that turns them into the matching target, keeping their connections, retries and quiet hours.
- Every target has a bottom `fallback` handle: connect it to other targets or groups to try them once it gives up.
- **Apprise target:** sends to an Apprise API server, either to a list of [Apprise URLs](https://github.com/caronc/apprise/wiki) (`POST /notify/`) or to a configuration saved on the server by its key, with an optional tag (`POST /notify/<key>`). The title and body are templates. Priority 4 is sent as Apprise's `warning`, 5 as `failure`, and the rest as `info`. Apprise answers `424` when a service failed or no URL matched the tag, and that is retried. A retry notifies every URL again, so give a service its own target when duplicates matter. The Apprise API takes no image per message, so icons aren't sent.

A notification reaching the same target by two paths is delivered to it once.

### Quiet hours

Every target can have quiet hours: a daily period, such as 22:00 to 07:00, on the days you pick, in an IANA time zone (the GUI fills in your browser's; empty uses the server's `TZ`). A period whose end isn't after its start runs past midnight, and belongs to the day it starts on. During quiet hours a new delivery is either **held** until they end or **dropped** (shown as *skipped*). Notifications of priority 5, or 4 and 5, can still go through. A held delivery's give-up time counts from the end of quiet hours. Quiet hours are checked when a delivery is created, and fallback targets check their own. **Send again**, **Try again** and **Send now** in the history send at once, ignoring dedupe nodes and quiet hours. Saving the graph applies it to new notifications at once; deliveries already queued keep their target but use its current settings.

### Templates

The URL, header values and body of an HTTP target, and the title and body of an Apprise target, are templates. The notification is `n`:

| Variable                         | Value                                     |
|----------------------------------|-------------------------------------------|
| `n.title`, `n.body`              | text, or none                             |
| `n.text`                         | the body, or the title if there's no body |
| `n.priority`                     | 1–5                                       |
| `n.tags`                         | list                                      |
| `n.url`                          | text, or none                             |
| `n.icon`                         | the icon URL, or none                     |
| `n.data`                         | the `data` object; missing keys are empty |
| `n.source.name`, `n.source.id`   | the source                                |
| `n.receivedAt`, `n.receivedAtMs` | RFC 3339 time, and Unix milliseconds      |
| `n.id`                           | the notification's id                     |

Use `|tojson` to put values into JSON safely: `{"text": {{ n.text|tojson }}}`. `{{ n|tojson }}` sends everything. A body that is valid JSON is sent as `application/json` unless a `Content-Type` header says otherwise. The **Send a test** button in the GUI shows exactly what a target sends and what came back.

### Retries

A failed attempt is retried when it was a network error, a timeout, or HTTP 408, 425, 429 or 5xx. Other 4xx answers, such as a wrong URL or a bad token, give up at once. The wait starts at the first wait, doubles after each failure up to the longest wait, varies by ±20%, and is never shorter than the target's `Retry-After`. The delivery gives up after the number of attempts, or when the next attempt would come after the give-up time, whichever comes first. Its fallbacks then start.

## Configuration

| Variable                     | Default                 | Meaning                                                                 |
|------------------------------|-------------------------|-------------------------------------------------------------------------|
| `SWITCHBOARD_ORIGIN`         | `http://localhost:8080` | The address the GUI is opened at. Passkeys are bound to its host.       |
| `SWITCHBOARD_LISTEN`         | `0.0.0.0:8080`          | Address and port to listen on.                                          |
| `SWITCHBOARD_DB`             | `data/switchboard.db`   | The SQLite database (`/data/switchboard.db` in the image).              |
| `SWITCHBOARD_WEB_DIR`        | `web/dist`              | The built GUI (`/app/web` in the image).                                |
| `SWITCHBOARD_RETENTION_DAYS` | `30`                    | Notifications older than this are deleted, unless still being delivered. |
| `SWITCHBOARD_CONCURRENCY`    | `16`                    | Deliveries sent at the same time.                                       |
| `SWITCHBOARD_COOKIE_SECURE`  | `true`                  | Set `false` only to use the GUI over plain HTTP on a hostname other than localhost. Passkeys won't work there anyway. |
| `SWITCHBOARD_PASSKEY_LOGIN`  | `true`                  | Set `false` to offer only single sign-on on the sign-in page. Needs `SWITCHBOARD_OIDC_ISSUER`. `enroll` links still work. |
| `SWITCHBOARD_OIDC_ISSUER`    | unset (off)             | The OpenID Connect issuer, such as `https://auth.example.lan`. Single sign-on is off without it. |
| `SWITCHBOARD_OIDC_CLIENT_ID` |                         | The client's id at the provider. Needed with an issuer.                 |
| `SWITCHBOARD_OIDC_CLIENT_SECRET_FILE` |                | A file holding the client secret (surrounding whitespace is ignored), such as a Docker secret. |
| `SWITCHBOARD_OIDC_CLIENT_SECRET` |                     | The client secret itself, instead of the file. Set one of the two.      |
| `SWITCHBOARD_OIDC_SCOPES`    | `openid profile email`  | Scopes to ask for, separated by spaces or commas. `openid` is always sent. |
| `SWITCHBOARD_OIDC_CA_FILE`   | unset                   | A PEM file of CA certificates trusted, besides the system's, when talking to the provider. Deliveries don't use it. |
| `SWITCHBOARD_OIDC_BUTTON_LABEL` | `Sign in with SSO`   | The sign-in button's text, such as `Sign in with Pocket ID`.            |
| `SWITCHBOARD_OIDC_AUTO_REGISTER` | `false`             | `true` links an account that isn't linked yet when it signs in, so the provider decides who gets in. |
| `SWITCHBOARD_OIDC_ALLOWED_GROUPS` | unset              | Comma-separated group names. When set, signing in and linking need one of them in the ID token's `groups` claim, and the `groups` scope is requested. |
| `TZ`                         | UTC                     | The time zone for quiet hours that don't name one, such as `Europe/Stockholm`. |
| `RUST_LOG`                   | `switchboard=info`      | Log level.                                                              |

## Development

Needs Rust (see `server/rust-toolchain.toml`), Node 26 and pnpm. With [just](https://github.com/casey/just):

```sh
just server   # the API on :8080, with SWITCHBOARD_ORIGIN=http://localhost:5173
just web      # the GUI on :5173, proxying /api to the server
just check    # formatting, clippy, tests and the GUI build
just image    # the multi-arch image, locally
```

Open http://localhost:5173, then run `just enroll` for the first passkey's link.

| Path                         | What it is                                                    |
|------------------------------|---------------------------------------------------------------|
| `server/src/api/ingest.rs`   | The ingest endpoint                                           |
| `server/src/graph.rs`        | The graph's types, validation, filters and routing            |
| `server/src/engine/`         | The router with dedupe, the delivery worker with retries and fallbacks, and HTTP and Apprise sending |
| `server/src/quiet_hours.rs`  | Quiet hours                                                   |
| `server/src/api/auth.rs`     | Passkeys, sessions and `enroll`                               |
| `server/src/api/oidc.rs`     | Single sign-on with OpenID Connect                            |
| `server/src/api/admin.rs`    | The GUI's API                                                 |
| `server/migrations/`         | The SQLite schema                                             |
| `web/src/flow/`              | The routing editor                                            |
| `web/src/Notifications.tsx`  | The notification history                                      |
| `web/src/ui.tsx`             | The GUI's icons, form controls, dialogs and toasts            |

Pushes to `main` publish `ghcr.io/moudoux/switchboard:latest`. When a push to `main` passes CI and its version (in `server/Cargo.toml` and `web/package.json`) has no tag yet, CI releases it. The same image is also tagged `1.2.0` and `1.2`, and a `v1.2.0` tag and GitHub Release are created. To release, bump the version in both files.

## License

[MIT](LICENSE)
