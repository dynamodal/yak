# Sync: accounts, devices, spaces, signaling

How sync works today. Decisions and reasons: `decisions/sync.md`.

## Three jobs, kept apart

| Job | Carried by | Human involved |
| --- | --- | --- |
| Data: Yjs updates between devices | WebRTC data channel, device to device; the relay's data link when none opens | Never |
| Signaling: set up that channel (offer, answer, hello) | Encrypted messages through a mailbox: the site's relay (`wss://…/signal`, default) or ntfy.sh | Never, after pairing |
| Pairing: give a device a one-time code, approved on an enrolled device | Typed, scanned (QR) or pasted, once per device | Once |

- Document data never touches the signaling mailbox. A direct link keeps syncing if the server is down.
- Only when no direct path opens does data pass through the relay, sealed end to end (next section).

## Sync code

- 128 random bits as 28 base32 characters (two are checks); case, spaces and dashes ignored.
- HKDF-SHA256 derives the mailbox topic and a non-extractable AES-256-GCM key that encrypts and authenticates every signaling message.
- Stored in `localStorage` until the device leaves.
- Session descriptions (with DTLS fingerprints) travel inside authenticated messages, so the server cannot sit in the middle.

## Account, devices, spaces

- **Account:** the devices that hold one sync code. Its document `account/<id>` (spaces and names, devices, removals, which spaces each device keeps, personal settings) syncs to every device.
- **Space:** a sync boundary, not a display boundary. Shared part `space/<id>` (projects, clients, tags, notes, tasks); private part `space/<id>/private` (time entries, rates), only for the account's devices.
- **Keeps:** each device keeps some spaces (`keeps` map, `<deviceId>:<spaceId>`). A space syncs between two devices only if both keep it. A new device keeps nothing until chosen; a space created elsewhere is undecided until chosen.
- **Create, archive, remove:** Settings (the Your data table, then the space's page). Archived spaces (`<id>:archived`) are hidden but still kept and synced; removed ones (`<id>:deleted`) stop syncing everywhere. Decisions S26–S30.
- **Mesh:** every device links to every other (cap 8); edits relay through devices in between.
- `DocMux` runs one Yjs sync per document over one data channel; a second frame type carries JSON control messages (today only "switch to this new sync code").
- `PeerLink` splits messages larger than the peer's max-message-size into pieces and joins them again (`link-chunks.ts`), and holds back pieces while the send buffer is full.
- Filter: `allowsDoc` in `src/app/sync-filter.ts`.

## Relay fallback

- No direct link 5 s after an offer or answer → each device opens a data link to the other through the site's relay: `wss://…/signal/<topic>/link/<pair>`. `<pair>` = first 16 bytes of SHA-256 over the topic and both device ids (sorted), so the relay learns no device id. Not offered with ntfy.sh.
- The Worker forwards each binary frame to the other socket of the pair (at most two) and keeps nothing; it tells the survivor with `{"event":"left"}` when one ends. Signaling broadcasts never reach link sockets.
- Every message is sealed whole with the account key (AES-GCM, bound to topic and pair), then cut into 32 KiB pieces with a plain header (message id, index, count). The relay sees ciphertext, sizes and timing. `hello`/`ack` frames, also sealed, tell each device the other is there.
- Sending is paced under the Worker's caps (about 320 kB/s and 30 frames/s); the Worker closes a socket above 4 MiB or 400 frames per 10 s, or a frame over 64 KiB. A catch-up of several MB takes tens of seconds.
- Direct is still tried: the usual offer retries run, and while on the relay the initiator makes a fresh offer after 1 and 2 minutes, then every 5 minutes; a network change (`online`, `navigator.connection` `change`), resume or Reconnect starts again at 1 minute. When a direct link opens the sessions keep running unchanged and the relay link is closed 3 s later.

### Why not directly (#110)

- Offers and answers carry UDP host candidates (local and `.local` names) and UDP server-reflexive ones (the public address STUN saw); TCP, relay, link-local and 100.64/10 are trimmed (`trimSdp`). No trickle: gathering waits at most 4 s.
- Each attempt ends in one record (`src/sync/link-diagnostics.ts`), kept in memory, the last 10 per other device: role, trigger, candidate kinds and counts on both sides, NAT kind (`varies` when two STUN servers saw different public ports), same public address yes/no/unknown, the stage reached (`no answer`, `no addresses`, `replaced while checking`, `connectivity checks failed`, `secure channel did not open`, `open`), pairs tried, the chosen path and RTT. Addresses and ports are read while the attempt runs and not kept.
- Likely reasons a pair on one home network stays on the relay: both browsers hide local addresses behind `.local` names (no camera permission) and the network does not resolve them; one device is briefly on mobile data or a VPN (full tunnel, "block local network", managed `WebRtcIPHandlingPolicy`); guest Wi-Fi or client isolation; a host firewall dropping inbound UDP.
- Not open to a browser (Tailscale's other tricks): UPnP / NAT-PMP / PCP port mapping, port spraying, raw UDP probes. The relay link plays DERP's part.
- One debug-log line per attempt (`attempt …`); a device row on the relay says "Why not directly:" with a plain reason; Advanced › Connection report shows every device's attempts without names, ids, addresses or ports, copied only on request.
- A relay socket whose other device is not there is closed after 10 min.
- A forced reconnect keeps a relay socket that is open or connecting and replaces only one that dropped; a socket that died silently is found by its own ping (25 s) or connect timeout (15 s) (S-186).
- Status: the device's row says "Syncing through the relay". The header chip is unchanged.
- Cost: the Durable Object bills incoming WebSocket messages at 20 to 1 as requests, and ping/pong is answered without waking it. A 10 MB catch-up is about 320 frames, so about 16 billed requests; an idle room costs nothing.

## Relay limits

- Scarce unit on the Cloudflare Free plan: **requests** (about 100 000 a day; confirm in the dashboard). Static assets are not counted; only `/signal/*` runs Worker code. Bytes are not billed, so they are not the budget.
- **Account budget:** the Worker and the rooms add up their estimated requests in one `RelayBudget` object: 1 per call (refused ones too), 1 more per accepted socket, 1 per 20 relayed messages. Default 50 000 a day (`RELAY_DAY_REQUESTS`), reset at UTC midnight. At 80% new data links are refused (503); at 100% every `/signal` connection is, and relayed messages are dropped. Open links get `{"event":"limit","reason":"service"}`.
- **The estimate errs low:** each Worker instance reports every 50 requests or 30 s, rooms every 200 messages, so a burst can overshoot a little. That is why the budget is half the quota.
- **Kill switch:** `RELAY=off` (a variable in the dashboard or `wrangler.jsonc`) refuses everything at once.
- `Origin` must be the site, Obsidian or `ALLOWED_ORIGINS`; otherwise 403.
- New connections a minute: 60 per address and topic (`CONNECT_LIMIT`), 120 per address in all, status checks included (`ADDRESS_LIMIT`); past it the upgrade is accepted and closed at once with code 4429 (below). Accounts behind one VPN or office address do not crowd each other out.
- Per address and UTC day, kept by `RelayBudget` (as hashes and counts only): accepted sockets may spend 10% of the day's requests (`ADDRESS_DAY_SHARE`, 2 per socket, so 2 500 at the default) and open 150 different topics (`ADDRESS_DAY_TOPICS`); past either, the upgrade is closed with code 4430 (below). Messages on open sockets are not attributed to an address; the per-socket caps bound them.
- A device told this by a close code (below) opens no sockets for the time given, then starts over; open links stay. A minute for 4429; for 4430 until the `reset` time (at least 1 min; 30 min if the reset is missing or more than 25 h away), and the status line says "Sync paused by the relay until <time>" (S-186).
- Per socket: signaling 20 messages and links 400 frames or 4 MiB per 10 s; a frame is at most 8 KiB (signaling) or 64 KiB (links). Above that the Worker closes the socket.
- Per room: 100 MiB of link data per UTC day (`RELAY_DAY_BYTES`), a fairness limit, not a cost limit. Past it the room's two devices get `reason":"day"`.
- Devices wait longer after repeated failed connects (every attempt is a request): up to 5 minutes after six in a row.

### Operator stats (off until set up)

- With the `RELAY_STATS` Analytics Engine binding, each relayed message writes one data point: a room hash (first 8 hex of SHA-256 of the topic), the kind (`signal` or `link`, the relay fallback) and the size. No content, addresses or device ids.
- `GET /signal/admin/stats?hours=24` with `Authorization: Bearer <ADMIN_KEY>` queries it through the Cloudflare SQL API and returns rows per hour and kind. It needs the secrets `ADMIN_KEY`, `CF_ACCOUNT_ID` and `CF_API_TOKEN` (a token with Account Analytics read); without them it answers 404. Never put them in the repo.
- To turn on: enable Workers Analytics Engine for the account, uncomment `analytics_engine_datasets` in `wrangler.jsonc`, `npx wrangler secret put` the three secrets, deploy.
- App: `#/settings/network` (not in the Settings list) asks for the admin key once per device (`localStorage`, never synced) and shows active rooms, messages, bytes and the share carried by relay data links.

### Relay usage (#109)

- No Analytics Engine needed: `RelayBudget` keeps the day's estimated requests and relayed messages per UTC hour (today and the day before), and per room seen today, under the room's short hash: its kind, devices now, most devices at once, data links now and pairs that met on a data link. At UTC midnight the hashes go (rooms still open carry over); a daily total of counts is kept 30 days.
- Room kind: the app adds `?k=a` (account), `s` (shared space) or `i` (one-time code, share link) to every relay socket (`RoomKind`, `src/core/protocol-ids.ts`); a socket without it (an older build) counts as `o`.
- Each room tells the budget object its devices and links when a socket opens or closes: one counted request each, so a socket now costs about 4 estimated requests instead of 2.
- `GET /signal/admin/usage`, `Authorization: Bearer <ADMIN_KEY>` (only that secret; 404 without it): used, budget, the 80% cutoff, the plan's 100 000, requests and messages per hour, rooms by kind, accounts and devices now and today, data links, 30 daily totals. Counts only, no hashes.
- `#/settings/network` shows it first: today against the budget, the projection to midnight (`projectDay`: the pace of the last three hours), 24 hourly bars, the counts and the 30 days.
- Every user: `GET /signal/<topic>/stats` also returns `relay` (accounts and devices now and today, shared spaces today, the share of the day's allowance, messages per hour for 24 hours), shown in the relay details on Advanced; from half the allowance a line says so. Never one room's figures.
- Known limit: a room whose sockets vanish without a close (a deploy, a crash) keeps its devices "now" until its next socket opens or the day ends.
### Relay stats

- `GET /signal/<topic>/stats` (the topic is the only secret): devices and data links connected now, messages and bytes in the last hour and 24 hours, last activity. The room keeps 10-minute buckets in its storage and sees no content or device ids, so there is no per-device activity.
- The Devices page shows "Relay: 3 devices connected · 420 messages today" when opened, then once a minute while visible; each ask is three counted requests (Worker, room, budget object).

### Telling whose limit it is

A browser hides the status and body of a failed WebSocket handshake, so the per-address limits are not HTTP 429 on the handshake. The Worker accepts the upgrade and closes at once with a code from the application range and a short reason (`src/sync/relay-refusal.ts`, `refuseSocket` in `worker/index.ts`):

| Close code | Reason | Meaning |
| --- | --- | --- |
| 4429 | `rate retry=<seconds>` | Too many connections a minute from this address (`CONNECT_LIMIT`, `ADDRESS_LIMIT`) |
| 4430 | `day scope=share\|topics reset=<unix seconds>` | This address spent its share of the day or its topics (`RelayBudget.admit`) |

- The app shows a network limit and pauses only when one of these codes arrives, for the time it names. Any other close or failure is a plain drop: normal backoff (1 s doubling to 15 s, 5 min after 6 failures), no pause, no limit message.
- The refusal is answered by the Worker itself: no room request, no entry in the daily tally, one counted call as the 429 was. A refused socket still opens and closes in the browser, so a publish sent in that instant is lost; hellos are repeated when the pause ends.
- Still plain HTTP: 503 `service` (budget spent, `RELAY=off`), 403 `origin`, and 429 on `GET /signal/status` and `/signal/<topic>/stats`.
- Older clients treat the 4429/4430 close as a plain drop and retry at their normal backoff (at most every 15 s), which is the same pace as before and no worse for the relay. A newer client that meets an HTTP 429 from an older Worker gets no code; the status check then decides (below).
- Every other refusal is JSON with `"service":"yak-relay"` and an `X-Relay-Limit` header (`service`, `origin`, `address`). When a socket fails without a code, the app asks `GET /signal/status` (at most every 2 minutes), only to tell Cloudflare's own errors from ours, and the Devices page says:

| Answer | The page says |
| --- | --- |
| Our JSON, `state: limited` | Yak's relay has used its daily allowance for all users, paused until about `<time>` |
| Our JSON, `state: ok` | The relay cannot be reached right now (the connection dropped); retrying with the normal backoff, no pause |
| Our JSON, `state: ok`, `originAllowed: false` | The relay does not accept connections from this page |
| Our JSON with HTTP 429 (an older Worker refusing the status call) | The relay turned this connection away; no new connections for the `Retry-After` time (90 s if none) |
| Not our JSON (an error page, 5xx, 429) | Cloudflare is refusing requests (its quota or an outage) |
| No answer, online | The relay cannot be reached from this network |
| Close 4429 / 4430 | This network opened too many connections in a minute / used its daily share or topics (reset time shown); no probe |
| A link event `day` / `rate` | Your account's daily data allowance / sending too fast |

- Every line adds that direct sync is not affected.

### Not covered by the Worker

- A call that reaches the Worker is already counted by Cloudflare, so abuse by refused calls still spends quota. Add a Cloudflare **rate-limiting rule** (Security › WAF) for `/signal*` per address, and **usage notifications** (Notifications) for Workers requests, so you hear before the quota is gone. Both are dashboard settings.
- When the Free quota is spent Cloudflare itself stops running the Worker; whether the static site keeps loading then should be verified once on the deployed site.
- Tested against `wrangler dev` with `node scripts/check-worker.mjs`.

## Running your own relay

- Deploy this repo's Worker to your Cloudflare account: `npm run build`, then `npx wrangler deploy` (change `name` and drop the `routes` entry in `wrangler.jsonc`, or set your own custom domain).
- Allow your own pages: add `"vars": { "ALLOWED_ORIGINS": "https://your.site" }` (comma-separated; the relay's own host is always allowed). Change `RELAY_DAY_BYTES` and the `ratelimits` numbers to taste.
- Point devices at it: Devices › Advanced › Connection server, `wss://your-relay/signal`. All devices of an account must use the same one; a QR code or pairing carries the address.
- The relay holds no data and no keys: a Durable Object per account forwards sealed frames. Self-hosting changes who sees ciphertext sizes and timing, nothing else.

## Tabs

- One tab per browser profile runs the mesh, chosen by a Web Lock named after the pairing's storage key (`src/sync/tabs.ts`).
- Other tabs sync their documents with that tab over a `BroadcastChannel`, with the same `DocMux`; their status shows the syncing tab's links.
- A tab takes over when the syncing tab closes, when it gets no answer from it within 2 s (a frozen background tab), or when the person pairs, joins, changes the code or presses Reconnect there.
- Without Web Locks or `BroadcastChannel`, every tab runs its own mesh.

## Reconnecting

- Event-driven: after sleep, a network change or a reload, the device announces itself (`hello`); the initiator answers with an offer.
- Automatic triggers (visible, focus, edits, a 3-minute safety timer while disconnected) only announce, backing off from 20 s to 15 min while nobody answers.
- Forced triggers (`online`, `navigator.connection` `change`, resume, back-forward restore, Reconnect now) make fresh offers.
- A `connection` `change` counts only when `type` or `effectiveType` changed (Chromium fires it whenever its estimates move); every event counts when neither exists. The first reconnects at once, the next waits 30 s, doubling to 5 min, back to 30 s after 10 quiet minutes; a change during the wait is held to its end. Ignored or held changes log one line per 10 min (S-186).
- Edits to the shared debug logs are not edits for this (S-164).
- The signaling stream restarts at most every 15 s on forced triggers and every 60 s on others; between restarts the transport retries with its own backoff (S-164).
- No answer to an offer: retry after 15 s and 60 s, then wait for the peer's hello.
- An HTTP 429 from ntfy pauses publishing for 60 s.
- State exchange repeats 1 s after a link opens and every 30 s, so a lost message heals.

## Status

- Header chip and top of the Devices page: this device (Not syncing, Offline, No other devices, Waiting, Connecting…, Syncing · n of m, Can't reach the connection server).
- Each row: one other device (Syncing, Waiting, Connecting). "Check again" on Waiting rows.

## Removing, leaving, changing the code

- **Remove:** marks the device removed in the account document; every device ignores it until allowed again. Cooperative, not security: it still knows the code.
- **Remove, keys required (#258, S-295):** needs the passphrase. The account key signs the removal of the device's keys (`src/core/key-removals.ts`); every device stops counting its approval, so none verifies its handshake or seals anything to it. Nothing rotates: a device that was off syncs on return as before. No "Allow again".
  - A device that sees the signed removal of its own keys (a stolen one running the normal app) stops syncing and drops its keys; Devices says to join again with a one-time code.
  - Threat model (S-258g): not defended against a removed device running modified code. It still knows the sync secret, so it can see hellos on the mailbox topic and send junk there, but gets no link, document or relay frame.
- **Join again, keys required (S-295):** Devices › Join again or remove this device. Stops syncing and makes new device keys, keeps the data and the account; a one-time code and an approval bring it back. For a removed device, or one that stopped finding the others.
- **Leave this account:** marks this device `left`, forgets the code, and can erase chosen spaces' local copies at the next start.
- **Reset this device's data:** Devices page. One space, or everything (also the account document and the sync code). A safety backup file comes first; the page says about how many changes exist only here (`SyncService.onlyHere`). Erased at the next start (`src/app/reset.ts`), then the space refills from a linked device that keeps it, or the device rejoins with the code. The history log is kept unless chosen.
- **Change the code (accounts not yet switched to device keys, S-311b):** sent over the encrypted link to devices linked at that moment; the others need the new code typed once. The way to lock out a lost device: remove it, then change the code. With keys required the others ignore it (S-258b), so Devices does not offer it.

## Rolling back

- The account-id move (#255) can no longer be rolled back (S-295b): a device folds the old account document into the new one on start and forgets the old id.
- Rolling back device keys slice 2 (#256) to the slice 1 build needs no step: slice 1 ignores certificates, grants, handovers and `required`, and sends no signatures or `vp`, so updated devices seal with the shared key for it. Going forward again, a device whose account id changed meanwhile treats its pin as another account's and pins afresh.
- Rolling back #295 to the #258 build needs no step: it reads the same removal records; it would rotate keys again at the next removal.
- Before shipping a release that moves data, set `backupFirst` in `src/offline/update-meta.json`: the running build then tells people to make a backup before they reload.

## Trust limit

- History: before device keys, every device with the code was equally trusted and could claim to be any device. The key model above replaces that; what remains is per-space grants (#1).
- Compatible mode (#255, S-76a–c): each device and the account have key pairs and publish their public keys in the account document; the Devices page shows which devices have keys. The account document moves to the account key's fingerprint id (S-76r).
- Slice 2 (#256): the device holding the account key certifies the others; certified devices sign offers and answers and seal relay frames with pair keys (S-256, S-76f). In compatible mode nothing is refused and the code still admits everyone; a pair whose key fails falls back to the shared key (S-256c). A device pins the account key it follows and ignores unsigned changes (S-256d). Once the account requires keys (slice 3), a device without a certificate gets no document.
- Keys required (#257, S-257–S-257h): the owner reviews the devices and flips a one-way switch; only approved devices sync, new ones join by one-time invite with a code compared on both screens, and the sync code alone gets no link or document. Until an account switches, the first bullet still holds.
- Removal (#258, S-295): signed with the passphrase; no device links to a removed one any more.
- Always on (#311, S-311): a new account is key-required from its first device (the passphrase is asked at "Start syncing") and a joining device always makes keys; an older keyless account switches from a banner on Devices, and a device left out joins again (S-311b).
- Sharing with other accounts is built (#259, S-259 to S-259f).

## Key model

- Goal: a device that is not approved cannot get an account's data, even holding an old code. Sharing a space with another account.
- Not goals: taking back data a device already synced; hiding data from the relay (sealed already) or from the person's own browser; read-only members; rejecting junk edits (Yjs cannot).
- Researched and rejected as a base: Keyhive, Willow/Meadowcap, secsync, DXOS. None fits Yjs, peer-to-peer and cross-account sharing without a rewrite.

| Thing | What | Where it lives |
| --- | --- | --- |
| Passphrase | The person's; also the backup key's source (PBKDF2). Needed to approve or remove a device and to start or end a share; not for everyday use, sync or backups | Never stored; cached in memory a few minutes |
| Account key pair | P-256 ECDSA; signs device certificates, removals and share changes. Account id = fingerprint of its public half | Public half and the passphrase-encrypted private half in `account/<id>`; the encrypted half is also in backups |
| Device key pair | P-256 ECDSA (sign) and ECDH (pair keys). Private halves are non-extractable, in IndexedDB, never exported or backed up | Public halves and certificate in the account document under `keys.<deviceId>` |
| One-time code | Opens the join mailbox only; expires after 15 minutes; both screens show a short code to compare | Typed, scanned or pasted |

- Pairing: the new device sends its public keys sealed with the code; the approving device (passphrase) signs a certificate. Someone with only the code can ask, not get in.
- Offers and answers are signed over the session description; relay and signaling frames are sealed with a pair key from ECDH of the two device keys. The relay sees ciphertext, sizes and timing.
- Within an account every approved device is trusted with all of it; `keeps` is a filter on what a device asks for, not a guard against a hostile approved device. Per-space keys are issue #1.
- Forgotten passphrase: no data lost and devices keep syncing; approving, removing and sharing are lost.
- Obsidian plugin: a device like any other, with its own keys (O-257).
- Existing accounts moved without a reset (F39): the account document was copied to `account/<fingerprint>`, and keys are now always on for new accounts (S-311).

## Security review (alpha, #203)

What was checked and found sound, so it is not re-derived:

- **Sync code:** 128 bits from `crypto.getRandomValues`; the 10-bit check catches typos only.
- **Keys:** HKDF-SHA256, fixed salt, separate `info` for topic and key. AES-GCM 256-bit, random 96-bit nonce per message; the AAD binds the topic (signaling) or topic, pair and kind (relay).
- **Relay:** topic pattern enforced; room size and per-socket message, frame and byte caps; signaling and link sockets kept apart; stores only byte and request counts.
- **No HTML sink:** no `innerHTML` or `dangerouslySetInnerHTML`; notes are CodeMirror text and links open notes only, so no `javascript:` link runs. The CSP (`public/_headers`) allows first-party scripts only.
- **QR:** drawn as SVG; the payload is parsed and its secret validated.
- **CSV:** `csvField` prefixes cells starting with `=`, `+`, `-`, `@`, tab or CR with `'`.
- **Backup restore:** format and ids validated, each update probed in a scratch document, checksums verified before the merge.
- **Service worker:** same-origin GET only; `/signal/*` untouched.
- **Dependencies:** `npm audit` clean, lockfile committed, CI uses `npm ci`; no secrets in the repo.

Accepted limits (S-203):

- **Replay:** signaling nonces are kept in memory for 5 minutes on the relay's clock, so after a reload an old `hello` is accepted again; relay frames carry no counter. A stale handshake fails at DTLS, Yjs updates are idempotent, and a replayed "switch code" is sealed with a key no longer in use. With device keys (#76) add a per-link counter.
- **Sync code in `localStorage`:** any script on the origin reads it; the risk is XSS, which the missing HTML sink and the CSP close. The derived AES key is already non-extractable. With device keys the code can be dropped after pairing.

## Known limits

- Devices on other networks connect directly only when both routers allow it (STUN is set, device setting in Devices › STUN servers); behind a NAT that maps per destination, carrier NAT or strict firewalls there is no path, and the relay fallback carries the data. TURN is not set.
- ntfy.sh rate limits are not guaranteed; it also forwards ciphertext to Firebase for Android push.
- Chrome may hide LAN addresses behind mDNS `.local`; asking for camera permission first makes it use real addresses.
- Cloudflare Workers Free plan: about 100 000 requests a day for the whole account.
- The relay's own budget is 50 000 estimated requests a day (`RELAY_DAY_REQUESTS`, UTC reset): at 80% new data links are refused, at 100% every `/signal` connection is refused and relayed messages are dropped. `RELAY=off` is the manual kill switch.
- The owner gets Cloudflare's usage notification at 85% of the plan limit.
