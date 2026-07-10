# Design notes and reasoning trail

This document captures *why* the project is shaped the way it is, not just
what the code does (that's in the README's code map). It exists so another
agent — or Jeffrey in six months — doesn't have to re-derive the reasoning
from scratch.

## Origin: what problem is this actually solving?

The goal going in was explicitly a **depth project**: technical mastery over
popularity or attention, and specifically something that stretches into
systems/distributed-systems territory. The candidate directions considered
were an OS kernel, a compiler/JIT, a Raft-based sync engine, and a
transformer-from-scratch. Local-first sync/consensus was picked because it
connects to real apps already in progress (openfinance, this dashboard),
not because it's abstractly the "best" choice — a project you'll actually
use teaches you more than one you abandon after the interesting part is
understood.

## Why not just use a CRDT library (Automerge/Yjs/Electric SQL/PowerSync)?

Because that's the well-trodden path, and the goal was depth *and*
non-triviality — building something that's already a mature solved problem
doesn't stretch you the same way. CRDTs are also a genuine technical
trade-off, not just "the old way": they sidestep consensus by requiring your
data to be shaped as conflict-free structures, which is awkward for
relational data with referential integrity (e.g. finance transactions,
foreign-key-like relationships in a scene graph). Raft lets you keep normal
relational/object semantics. That's the real justification for choosing
Raft's mechanics as a foundation, not just "CRDTs are boring."

## Why not just implement vanilla Raft?

Because vanilla Raft's core assumption — a majority of a fixed cluster is
*always* reachable — is false for 2-3 personal devices. Your phone and
laptop are rarely online at the same time. Implemented literally, a
personal-device Raft cluster would refuse most writes, which makes it
useless for the actual use case. This is the mismatch that has to be solved,
and solving it is where the actual novelty and difficulty of this project
lives — not in re-deriving the leader-election RPC from the paper (that
part is well understood and just needs to be implemented correctly, which
milestone 1 does).

## The core design: self-leader-when-offline + reconcile-on-reconnect

When a device can't reach any peer for a threshold period, instead of
blocking writes (real Raft) or restructuring all data as CRDTs (the popular
alternative), it becomes a **self-leader**: leader of a cluster of one,
appending to a local log under its own `(deviceId, epoch)`. This is an
explicit, acknowledged deviation from Raft's safety model — a Raft purist
would correctly say "this is no longer Raft" the moment two devices are
both self-leading simultaneously, because that's exactly the split-brain
scenario Raft's single-leader invariant exists to prevent.

**That's fine and intentional.** The honest framing (used throughout this
project) is: this is Raft's *log structure and replication mechanics*
married to a *multi-leader, offline-tolerant reconciliation layer* that Raft
itself doesn't specify — closer to a hybrid of Raft + operational
transform/CRDT-style merge than pure Raft. The depth is in designing that
hybrid correctly and knowing exactly where and why it deviates, not in
pretending it's textbook Raft with a networking layer bolted on.

### Why keep `raftNode.js` and `personalDevice.js` strictly separate

`raftNode.js` needs to be a small, provably-correct, paper-faithful
reference implementation on its own — testable in isolation against known
Raft safety properties (see `test/raftNode.test.js`, especially the
partition test). If offline/self-leader logic were mixed into the same
class, it would become impossible to tell whether a test failure was a
genuine Raft bug or a consequence of the offline deviation. Keeping them
separate means the deviation in `personalDevice.js` is auditable as an
explicit, isolated addition.

### Terms vs. epochs

In real Raft, `currentTerm` prevents split-brain: a stale leader that sees a
higher term recognizes it's stale and steps down, and this works because
the leader can always reach enough peers to find out. In this design, an
offline self-leader *can't* be told it's stale in real time — there's no
one to tell it. So `PersonalDevice.epoch` is a different concept: a
per-device counter that increments each time the device re-enters
self-leader mode after having been online. It's used purely to distinguish
separate offline stints during reconciliation, not to prevent writes in
real time (since there's no way to enforce that against a genuinely
offline device).

## Merge policy: last-writer-wins by timestamp (chosen for milestone 2)

Three options were considered when a true conflict occurs (both devices
wrote to the *same logical key* while apart, not just one being ahead of
the other):

1. **Last-writer-wins by timestamp** — simplest, works fine for most
   personal data, silently loses information (the losing write is
   discarded, though recorded in a conflict list for visibility via
   `onConflict`). **This is what's implemented.**
2. **Field-level merge** — if different fields changed on each device,
   merge the non-conflicting fields automatically. More correct, but
   starts to resemble CRDT-style merge logic, and adds real complexity.
3. **Surface conflicts, no auto-resolve** — don't guess; queue both
   versions and require the app layer (UI) to resolve. Most correct,
   most work to wire up end-to-end.

**Decision: start with LWW, and don't build the fancier options
speculatively.** The plan is to wire this to real data (openfinance
transactions) and only invest in field-level merge or conflict UI if LWW's
data-loss behavior actually causes a felt problem in practice. This mirrors
general project guidance (don't build for hypothetical future
requirements) — LWW is cheap to build and cheap to replace later if it
turns out to be wrong for the real dataset.

## What "instant" sync actually means (expectation-setting)

On the same LAN, sync should feel near-instant (sub-second) once two
devices discover each other — new log entries can be pushed the moment
they're appended (leader-to-follower push, same as real Raft replication),
not polled. But this only holds when both devices are online and reachable
*at the same time*. The whole point of this design is that it also has to
work when they're not — offline queue + reconcile-on-reconnect. Both paths
need to stay real in the implementation; it would be easy to accidentally
build only the happy path and let "sync" quietly become an assumption that
both devices are always reachable.

## Product potential (explicitly deprioritized for now)

There's a real, narrow gap in the market: local-first sync tooling is
dominated by CRDT-based solutions (Replicache/Zero, Electric SQL,
PowerSync) precisely because Raft's availability assumptions don't fit
personal devices — most engineers who hit this problem reach for a CRDT
library rather than reconsidering Raft. A Raft-log-based engine that keeps
relational semantics is a real, if narrow, pitch (buyers would be other
developers, competing against well-funded, well-marketed CRDT players).

**Decision: build this as the depth project first, decide on productizing
later.** Optimizing for "this must become a product" before validating the
merge-conflict design works on real data would pull effort toward API
polish and marketing before the hard part (correctness) is even proven —
backwards for something whose entire value proposition is "the hard part is
right."

## Milestone plan (see README status table for current progress)

1. **Textbook Raft, single-process, simulated network.** Get leader
   election, log replication, and the majority-commit safety rule
   provably correct before introducing any personal-device deviation.
   ✅ Done — `src/raftNode.js` + `src/simNetwork.js` +
   `test/raftNode.test.js`.

2. **Self-leader-when-offline + LWW reconciliation.** The actual novel
   layer. A device with no reachable peers keeps accepting writes; two
   devices that diverged while apart converge deterministically (and
   idempotently — re-reconciling shouldn't re-report old conflicts) on
   reconnect. ✅ Done — `src/personalDevice.js` +
   `test/personalDevice.test.js`.

   Bug worth knowing about: the first implementation of `reconcile()`
   reported a "conflict" any time the *same already-merged entry* was
   seen via both devices' logs on a second reconcile call, because it
   compared the wrong identity (iteration-order "owner" instead of the
   entry's actual originating `deviceId`/`epoch`/`seq`). Fixed by
   comparing entry identity directly. If you modify `reconcile()`, keep
   the idempotency test — it's the one that catches this class of bug.

3. **Real network transport.** Replace `SimNetwork` with something that
   actually crosses process/device boundaries — WebSocket to start
   (`src/wsTransport.js`, using the `ws` package for the server side
   since Node has a built-in WebSocket *client* but no server). Added
   same-LAN discovery via mDNS/Bonjour (`src/discovery.js`, using
   `bonjour-service`) so two devices on the same Wi-Fi find each other
   without manual IP entry, the same category of mechanism
   Syncthing/AirPlay use. Cross-network sync (different networks
   entirely) remains an explicit non-goal — likely solved later with
   Tailscale-style networking rather than a custom relay, so as not to
   compromise the "no cloud reads your data" property. ✅ Done —
   `src/wsTransport.js` + `src/discovery.js` + `src/runDevice.js` +
   `bin/device.js` (manual demo CLI) +
   `test/wsTransport.integration.test.js` (real sockets, no mocks).

   **Design problem that came up mid-milestone and had to be solved
   properly, not stubbed:** the original `PersonalDevice.reconcile(peer)`
   from milestone 2 takes a live `PersonalDevice` *object* and mutates
   both `this.localLog` and `peer.localLog` directly — that only works
   when both devices are in the same JS process (which is all milestone 2
   tested). Across a real network, there is no shared object to mutate;
   each side only has its own device and whatever the other side sends it
   over the wire. Initially this was stubbed with an always-empty
   in-process `knownDevices` map in `runDevice.js`, which would have
   silently made reconciliation a no-op for any real two-process run —
   exactly the case this milestone exists to prove. That was caught and
   fixed before landing, not shipped: the merge logic was refactored out
   into `PersonalDevice.mergeLogs(logA, logB)`, a pure static function
   over two plain log arrays (no object identity, fully serializable).
   `reconcile(peer)` (in-process, still used by unit tests) and
   `applyRemoteLog(remoteLog)` (wire protocol — takes a plain array that
   arrived as JSON over a WebSocket message) both call the same
   `mergeLogs` underneath, so there's exactly one merge algorithm, tested
   once, used both ways. The wire protocol itself
   (`ReconcileRequest`/`ReconcileResponse` in `runDevice.js`) is
   deliberately symmetric and idempotent: either side may send the first
   request when a connection opens, the other always replies with its own
   log, and because `mergeLogs` is idempotent (see the milestone 2 bug
   note above), processing both directions never double-applies anything
   — there's no need for leader-election-style tie-breaking about who
   "goes first."

4. **Wire to real openfinance data.** ✅ Done — but the plan going in was
   wrong about what "openfinance transactions" actually are, and that had
   to be corrected before writing any integration code, not after.

   **The data-model correction.** The plan (from milestones 1-3's design
   notes) assumed transactions were directly user-edited records with
   obvious conflict cases like "edit the amount on both devices." Reading
   the actual `openfinance` source (`src/lib/finance.js`,
   `src/lib/storage.js`) before writing anything showed this is false:
   transactions are *derived*, recomputed from imported bank CSV files
   every time (`parseRows`/`loadFromFiles`), each with a deterministic id
   — there is no "edit a transaction" feature at all, and syncing large
   recomputed CSV-derived data through a small command log would have
   been the wrong fit anyway (see the CRDT-vs-Raft framing in this doc:
   Raft's mechanics suit small structured commands, not bulk blob sync).
   The actual small, structured, user-edited state in `openfinance` is
   two things, both already flat key→value shaped in the existing code:
   **category overrides** (transaction id → category, `App.jsx`'s
   `catOverrides` / `mf_cat_overrides_v1`) and **categorization rules**
   (keyword → category, `App.jsx`'s `rules` / `mf_rules_v1`). Both have
   real conflict scenarios (recategorize the same transaction differently
   on two devices while apart) and both fit the `{key, value}` command
   shape `PersonalDevice.write()` already expects, unmodified. **Lesson:
   clone and read the real target codebase before integrating against it
   — the design doc's example was a plausible guess, not a verified
   fact, and guessing would have produced an integration for a feature
   that doesn't exist.**

   **The architecture problem this created.** `openfinance` runs in a
   browser, which can't run a WebSocket *server* or do mDNS (both of
   which `WsTransport`/`Discovery` need). Resolved with a **local
   companion process**: the same Node process from milestone 3
   (`bin/device.js`) now optionally also runs `src/appServer.js`, a
   plain WebSocket API a browser connects to *as a client*. This is
   deliberately a separate port and protocol from device-to-device Raft
   traffic — different audience (an app asking for its own data) from
   different concerns (consensus/reconcile messages between peers).
   `openfinance/src/lib/sync.js` is the browser-side adapter: it connects
   to `ws://localhost:7001` (configurable), and `App.jsx`'s `categorize()`
   and `setRules()` now write through it (with `localStorage` kept as an
   always-present fallback/cache — sync is additive, `openfinance` must
   keep working standalone with no companion process running).

   **Two real bugs caught by testing against a real browser, not just
   unit tests:**

   1. **Missing `onReconcile` hook.** `PersonalDevice.applyRemoteLog`
      only fired `onConflict`, which is called *exclusively* when a
      same-key collision is resolved — a clean merge (peer sent a
      brand-new key, no collision) fired nothing. `appServer.js`
      broadcasts fresh state to browser clients from `onApply`/(what was
      meant to be) a reconcile hook, so a client would never learn about
      a newly-synced value unless it happened to collide with something
      local. Fixed by adding a dedicated `onReconcile(merged, conflicts)`
      hook on `PersonalDevice` that fires on *any* log change from a
      merge, conflict or not, kept deliberately separate from
      `onConflict` (a listener that wants "state changed, refresh" is a
      different need from "a collision was resolved, maybe show the
      user"). Covered by two regression tests in
      `test/personalDevice.test.js` (clean-merge-fires,
      no-op-merge-doesn't).

   2. **Duplicate broadcast on write.** `appServer.js`'s write handler
      called `device.write(...)` (which synchronously fires `onApply`,
      wired to call `broadcastState()`) and *then* called
      `broadcastState()` again explicitly right after — every write sent
      two `state` messages to every connected client instead of one.
      Caught by `test/appServer.integration.test.js` hanging under
      `node --test` (see below for why "hanging" rather than "assertion
      failed" — that part was a second, unrelated bug in the test
      itself). Fixed by removing the redundant explicit call and
      documenting that `onApply` already covers it.

   **A real WebSocket-client timing bug in the test itself, not the
   production code**, worth recording because the diagnostic process
   took longer than the fix: `test/appServer.integration.test.js`
   initially hung indefinitely under `node --test` (not a slow test — an
   actual hang, confirmed by running the same test body as a plain script
   with tracing). Root cause: `appServer.js` sends the initial `state`
   message synchronously the moment the server sees a new connection, but
   the test's `connectClient()` helper only attached a `once('message')`
   listener *after* awaiting the `open` event on a later tick — so the
   server's immediate push could arrive and fire with zero listeners
   attached, and `ws` does not buffer past events for listeners added
   later. The message was silently lost, and the test's subsequent
   `await nextMessage()` waited forever for a message that would never
   come. Two false leads were chased first (Windows Firewall prompting
   silently for the new listening socket; ~29 orphaned `node.exe`
   processes from earlier killed test runs holding ports) — both real
   things worth knowing about in a Windows dev environment, but neither
   was the actual cause here. Fixed by rewriting the test's
   `connectClient()` to queue every message from the moment the socket is
   *constructed* (before `open` even fires), so nothing sent immediately
   on connect can be missed — the general-purpose fix for testing any
   server that pushes data proactively on connect. **If you see a
   WebSocket-based test hang with no error, suspect a listener-attached-
   too-late race before suspecting the environment.**

   **How this was actually verified**, since "the code compiles" and
   "unit tests pass" don't prove a cross-process, cross-language (Node
   companion process + browser) integration works: a real headless
   Chromium session (Playwright), driving the real `openfinance` dev
   server — clicking "Try demo data," navigating to the Transactions
   view, entering customize mode, and changing a real transaction's
   category via the real `<select>` in the real UI — while a second, raw
   WebSocket client independently connected to the same `appServer.js`
   instance observed the resulting `catOverride:demo-0-9-Starbucks` entry
   arrive in `PersonalDevice.localLog`. This is what "wire to a real
   dataset" is supposed to mean: a bug here shows up as "my browser click
   didn't reach the sync engine," not as a failing assertion in isolated
   test data.

   Files: `src/appServer.js`, `src/runDevice.js` (`appPort` option),
   `openfinance/src/lib/sync.js`, `openfinance/src/App.jsx` (catOverrides
   and rules now write through the synced store),
   `test/appServer.integration.test.js`.

5. **(Maybe) field-level merge, conflict UI.** Only build if LWW's
   failure modes are actually felt once real data is flowing — now that
   milestone 4 wires this to a real UI, this is the first milestone where
   that could actually be observed rather than hypothesized.
   **Not started.**
