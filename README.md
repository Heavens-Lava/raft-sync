# raft-sync

A Raft-structured, offline-tolerant sync engine for personal multi-device apps
(laptop + desktop + phone) — built as a depth project, not (yet) a product.

## Why this exists

Most local-first sync today is CRDT-based (Automerge, Yjs, Electric SQL,
PowerSync) because CRDTs sidestep consensus entirely. That's a good trade for
loosely-structured data, but it forces your data model into conflict-free
shapes, which gets painful for relational data with referential integrity
(e.g. finance transactions, a scene graph).

Raft gives you strong consistency and lets you keep normal relational/object
data — but real Raft assumes a majority of a fixed cluster is *always*
reachable, which is false for personal devices (your phone and laptop are
rarely online at the same time). Implemented naively, Raft would simply
refuse most writes.

**The actual project is: keep Raft's log-and-replication mechanics, but
replace its availability assumption with something that fits 2-3 personal
devices that are usually offline from each other.** That hybrid — not
"reimplement the Raft paper" — is the interesting and mostly-unexplored part.
See `docs/DESIGN.md` for the full reasoning trail.

## Intended real use

Two existing local apps are the intended first real users of this:
- **openfinance** — local-first personal finance dashboard. Its
  transactions themselves are *not* synced (see milestone 4 below for
  why) — what's synced is category overrides and categorization rules,
  the actual small, structured, user-edited state in that app.
- **3d-Interactive dashboard** — this repo's "personal OS" world/zone
  state. Not yet wired up.

v1 scope is deliberately narrow: two devices, same LAN only (mDNS-style
discovery, no relay/cloud component), one app wired up first (openfinance).
Cross-network sync (phone at a coffee shop) is an explicit later problem,
likely solved with Tailscale-style networking rather than a custom relay.

## Project status

**Milestone 4 of the planned sequence is complete.** See `docs/DESIGN.md`
for the full milestone list and what's next.

| Milestone | Status | What it proves |
|---|---|---|
| 1. Textbook Raft (single-process, simulated network) | ✅ done | Leader election, log replication, and the core safety property (a partitioned minority can't elect a leader or commit; a healed node catches up) are correct against the paper. |
| 2. Offline/self-leader deviation + LWW reconciliation | ✅ done | The actual novel part: a device with no reachable peers keeps accepting writes instead of blocking, and two devices that diverged while apart converge deterministically on reconnect. |
| 3. Real network transport + LAN discovery | ✅ done | Two real OS processes, real WebSocket sockets, real mDNS discovery, reconcile-over-the-wire protocol. Proven end-to-end by `test/wsTransport.integration.test.js` (real sockets, no mocks) and a manual two-terminal CLI (`bin/device.js`). |
| 4. Wire to real openfinance data | ✅ done | A real headless-browser session driving the actual openfinance UI (Playwright, not a mock) recategorizes a transaction; the write travels through a browser-side adapter, over a real WebSocket, into a running `PersonalDevice`'s local log — observed independently by a second client on the same app-server. See `src/appServer.js`, openfinance's `src/lib/sync.js`, and the milestone 4 write-up in `docs/DESIGN.md` for what changed from the original plan and two real bugs caught along the way. |
| 5. (maybe) Field-level merge, conflict UI | not started | Only build this if LWW's failure modes actually bother you in practice — resist building it speculatively. |

## Code map

- **`src/raftNode.js`** — Textbook Raft (Ongaro & Ousterhout). Leader
  election with randomized timeouts, AppendEntries replication, the
  majority-commit safety rule (§5.4.2: only commit entries from the
  leader's *current* term). Deliberately has **no** offline/self-leader
  logic — this file must stay provably correct against the paper on its
  own, so the deviation in `personalDevice.js` can be trusted to be an
  explicit, isolated addition rather than tangled into consensus logic.

- **`src/simNetwork.js`** — Deterministic in-memory network for tests.
  Messages queue instead of delivering synchronously (so a message sent
  while handling another message doesn't recurse). Supports `partition(id)`
  / `heal(id)` to simulate a device going offline, and `tick(deltaMs,
  rounds)` to advance every node's clock and pump message delivery.

- **`src/personalDevice.js`** — The actual novel layer. Wraps a `RaftNode`
  and adds exactly one behavior the paper doesn't have: after
  `offlineThresholdMs` with no peer contact, the device stops trying to
  reach consensus and becomes a **self-leader** — leader of a cluster of
  one, appending to a local log tagged with its own `(deviceId, epoch)`.
  `write()` therefore *always succeeds*, unlike `RaftNode.propose()` which
  returns `null` if you're not the leader. `reconcile(peer)` merges two
  devices' local logs using last-writer-wins by timestamp per logical
  `command.key`, and is idempotent (safe to call again on already-merged
  logs — see the test for why that needed a real bug fix, not just an
  assumption).

- **`test/raftNode.test.js`** — Correctness tests for vanilla Raft: single
  node wins election, proposals replicate and commit, non-leaders reject
  proposals, a partitioned minority can't make progress while the majority
  can, a healed node catches up. If you ever touch `raftNode.js`, these
  must stay green before anything else matters.

- **`test/personalDevice.test.js`** — Tests for the offline/reconcile
  layer: writes always succeed while offline, independent devices keep
  independent logs, non-conflicting entries merge cleanly, conflicting
  entries resolve via LWW with `onConflict` firing, reconciliation is
  idempotent, and epoch numbers bump on each new offline stint. Also
  covers `applyRemoteLog` (the wire-protocol counterpart to `reconcile`,
  see below).

- **`src/wsTransport.js`** — Real WebSocket transport implementing the
  same `{ send(toId, message) }` interface `SimNetwork` provides in
  tests, so `RaftNode`/`PersonalDevice` don't know or care that messages
  now cross an actual network. Each device runs both a WS *server* (so
  peers can connect to it) and opens WS *client* connections to peers it
  discovers, so a connection can exist in either direction — sockets are
  keyed by the peer's self-announced id (sent as a `hello` frame), not by
  which side dialed. If both sides happen to dial each other
  simultaneously, the lexicographically-smaller device id's connection
  wins and the duplicate is closed.

- **`src/discovery.js`** — LAN auto-discovery via mDNS/Bonjour
  (`bonjour-service`), the same category of mechanism Syncthing/AirPlay
  use. Publishes this device's id in a TXT record and watches for other
  `raft-sync` services on the network. Explicitly **not** cross-network —
  a phone on cellular won't find a laptop on home Wi-Fi this way. That's
  intentional; see the "Cross-network sync" note below.

- **`src/runDevice.js`** — Wires `PersonalDevice` + `WsTransport` +
  `Discovery` + a real `setInterval` clock together. This is the module
  that turns the transport-agnostic core into something you actually run
  as a process. Implements the reconcile-over-the-wire protocol: on a new
  peer connection, if this device has pending local (self-leader) writes,
  it sends a `ReconcileRequest` containing its local log; the peer merges
  it via `PersonalDevice.applyRemoteLog` and replies with its own
  `ReconcileResponse`. Both sides end up running the identical merge
  (`PersonalDevice.mergeLogs`) on the same two inputs, so they converge
  without either side directly mutating the other's state across the
  network — unlike the in-process `reconcile(peer)` method (still used by
  unit tests), which *can* mutate a live peer object directly because
  there's no network in between.

- **`bin/device.js`** — Manual two-terminal demo CLI. Run
  `node bin/device.js --id laptop --port 6001 --peers desktop` in one
  terminal and the desktop equivalent in another (same machine or two
  machines on the same LAN) to type JSON commands and watch them sync
  live. This is the fastest way to *feel* the system working, not just
  see tests pass.

- **`test/wsTransport.integration.test.js`** — The test that actually
  proves milestone 3: two real `WsTransport` instances on real localhost
  sockets (not `SimNetwork`), two real `PersonalDevice`s that diverge
  while "apart," then a real `connectTo()` call, waiting on real async
  message delivery until both sides converge. This is the one to run
  after touching `wsTransport.js` or the reconcile wire protocol — the
  other tests can't catch bugs that only show up with real network
  timing/serialization.

- **`src/appServer.js`** — The browser-facing half of milestone 4. A
  browser can't run a WebSocket *server* or do mDNS, so this is a plain
  JSON-over-WebSocket API a browser app connects to *as a client*,
  running inside the same companion process as `WsTransport`/`Discovery`
  but on a separate port (deliberately separate protocol/audience from
  device-to-device Raft traffic). Protocol: client sends
  `{type:'write', command:{key,value}}` or `{type:'getState'}`; server
  pushes `{type:'state', entries:[...]}` on connect and again after every
  applied write or reconcile (via `device.onApply`/`device.onReconcile`).
  "State" here is the latest value per logical key folded from
  `device.localLog` — this milestone only syncs small key/value app
  state, not the committed Raft log.

- **`src/runDevice.js`**'s `appPort` option starts `appServer.js`
  alongside the peer transport when set (see `bin/device.js --app-port`).

- **`test/appServer.integration.test.js`** — Real `ws` client against a
  real `appServer.js` instance: write-then-read-back, and reconcile
  pushing fresh state to a connected client unprompted. Caught two real
  bugs — see `docs/DESIGN.md` milestone 4 notes before touching this file
  or `personalDevice.js`'s `onReconcile`/`onConflict` hooks.

## Running tests

```
npm test
```

(Uses Node's built-in test runner — no framework dependency. Node 20+
required; developed against Node 25.)

## Running the manual two-device demo

```
node bin/device.js --id laptop --port 6001 --peers desktop
```

...and in a second terminal (same machine or another one on the same
Wi-Fi):

```
node bin/device.js --id desktop --port 6002 --peers laptop
```

Type a JSON command like `{"key":"transaction:1","value":"coffee $4"}` in
either terminal and press enter. If both processes are already connected
(discovery found each other, or you're testing on one machine where mDNS
on loopback may or may not work depending on OS/network config), you'll
see `[peer] applied ...` show up on the other side. Write to the same key
on both sides before they connect to watch a real conflict resolve.

Note: mDNS discovery relies on multicast, which can be unreliable on
loopback/localhost depending on your OS and network adapter config. If two
processes on the same machine don't find each other automatically, that's
a discovery/multicast environment quirk, not a sign the sync logic is
broken — `test/wsTransport.integration.test.js` proves the transport and
reconciliation protocol work by connecting directly, bypassing discovery.

## Running the openfinance integration (milestone 4)

1. In `raft-sync/`: `node bin/device.js --id laptop --port 6001 --peers desktop --app-port 7001`
2. In `openfinance/` (a sibling directory to `raft-sync/`, cloned from
   `Heavens-Lava/openfinance`): `npm install` (first time), then
   `npx vite` to start the dev server.
3. Open the printed dev server URL, click "Try demo data," go to
   Transactions, click "Customize," and change a transaction's category.
4. That write reaches `PersonalDevice.localLog` in the `raft-sync`
   process — visible in that terminal's log output, or by connecting a
   second WebSocket client to `ws://localhost:7001` and watching for
   `{type:'state', ...}` pushes.

To see two-device sync, repeat steps 1-2 for a `desktop` device on a
different port (`--port 6002 --app-port 7002`) and a second `openfinance`
dev server instance — recategorizing a transaction on one should appear
on the other once both `raft-sync` processes discover each other (same
caveats as the mDNS note above apply).

## Known gaps after milestone 4

- **No reconnect backoff/retry.** If `connectTo()` fails (peer briefly
  unreachable), nothing currently retries the connection — it relies on
  discovery re-firing `onPeerFound` for the same peer, which `bonjour-service`
  does periodically but not on a tight guaranteed interval. Fine for a demo,
  worth revisiting before this is load-bearing for a real app.
- **No message authentication/encryption.** Anyone on the LAN who can see
  the mDNS announcement and connect to the WebSocket port can send this
  device Raft/reconcile messages, and anyone who can reach `appServer.js`'s
  port can read/write your category overrides and rules. Irrelevant for a
  home-network demo, would matter before shipping this as infrastructure
  for actual private data (see `docs/DESIGN.md`'s note on why a future
  relay would need to only forward encrypted entries it can't read).
- **Cross-network sync is still explicitly out of scope.** mDNS only finds
  peers on the same LAN/broadcast domain. Syncing a phone on cellular with
  a home desktop needs either a relay or something like Tailscale making
  the devices *appear* to be on the same network — deferred by design, not
  forgotten (see `docs/DESIGN.md`).
- **`appServer.js` isn't started automatically alongside `openfinance`.**
  You have to remember to run the companion process yourself; there's no
  packaging (Electron/Tauri sidecar, launchd/systemd service, etc.) that
  starts it for you. Fine for a depth-project demo, not fine for
  something a non-technical user would run.
- **Only two openfinance keyspaces are synced** (category overrides,
  rules) — imported transactions/files are not, by design (see the
  milestone 4 write-up in `docs/DESIGN.md` for why). If `openfinance`
  grows other small user-edited settings later, they are not automatically
  synced — each new synced keyspace needs an explicit `createSyncedStore()`
  call in `App.jsx`.

## Design decisions worth knowing before you change anything

- **LWW by timestamp was a deliberate scope choice, not an oversight.**
  Field-level merge or explicit conflict-surfacing-to-the-user are both
  more "correct" but were explicitly deferred — see `docs/DESIGN.md` for
  the reasoning. Don't build them speculatively; build them if LWW's
  data-loss behavior actually causes a problem once this is wired to real
  data.
- **The self-leader deviation trades Raft's single-leader safety guarantee
  for availability.** This is done knowingly, not accidentally — a vanilla
  Raft reviewer would (correctly) call this "not Raft" once a device
  starts self-leading. That's fine; the point of this project was never
  "implement Raft," it's "solve personal offline sync using Raft's
  mechanics as a foundation."
- **`raftNode.js` and `personalDevice.js` are kept strictly separate.** If
  you're tempted to add offline handling directly into `RaftNode`, don't —
  the value of milestone 1 is that it's a small, testable, paper-faithful
  reference implementation you can trust. All the "personal device" fuzziness
  belongs in the wrapper layer.

## Continuing this work (for another agent or future you)

Read `docs/DESIGN.md` first — it has the full reasoning trail (why not pure
CRDT, why not pure Raft, what "instant" actually means in this design, what
the honest technical framing is, and the milestone 4 write-up on the
data-model correction and two real bugs caught by testing against a real
browser). Then look at the milestone table above and pick up at milestone 5
(field-level merge / conflict UI — only if LWW's failure modes are actually
felt) unless something in milestones 1-4 needs revisiting. Read the "Known
gaps after milestone 4" section above before assuming the networking layer
or the openfinance integration is production-ready — it's a working demo,
not a hardened deployment. Note `openfinance` is a separate git repo
(`Heavens-Lava/openfinance`, cloned as a sibling directory to `raft-sync/`)
— changes there need to be committed/reviewed separately from this repo.
