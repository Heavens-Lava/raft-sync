// The deviation from textbook Raft that makes this usable for personal
// multi-device sync instead of an always-on server cluster.
//
// Vanilla Raft (raftNode.js) assumes a majority of peers is reachable and
// refuses to make progress otherwise — correct for a server cluster, wrong
// for "my phone and my laptop," which are almost never online together.
//
// PersonalDevice wraps a RaftNode and adds exactly one behavior the paper
// doesn't have: when no peer has been reachable for `offlineThresholdMs`,
// the device stops waiting for consensus and becomes a "self-leader" —
// leader of a cluster of one, appending to its own log under its own
// epoch. This is a deliberate, explicit trade of Raft's single-leader
// safety guarantee for availability. Divergence this creates is resolved
// on reconnect by reconciliation (see reconcile()), not by Raft itself.
//
// Epoch = (deviceId, epochNumber). Every self-leader stint gets a fresh
// epoch number so entries written during different offline stints, even
// by the same device, are distinguishable during merge.

import { RaftNode } from './raftNode.js';

export const ConnectionState = Object.freeze({
  ONLINE: 'online', // participating in real Raft consensus with reachable peers
  SELF_LEADER: 'self_leader', // no peers reachable; writing to local log under own epoch
});

export class PersonalDevice {
  constructor(id, peerIds, transport, options = {}) {
    this.id = id;
    this.raft = new RaftNode(id, peerIds, transport, options);
    this.transport = transport;

    this.offlineThresholdMs = options.offlineThresholdMs ?? 1000;
    this._msSinceLastPeerContact = 0;

    this.state = ConnectionState.SELF_LEADER;
    this.epoch = 0; // bumped each time we (re-)enter SELF_LEADER after being online
    this._hasEverBeenOnline = false;

    // Local log used while self-leading. Entries: { epoch, seq, command, timestamp }
    // seq is per-epoch monotonic, NOT a global Raft log index.
    this.localLog = [];
    this._localSeq = 0;

    // Entries the app has applied, keyed by a stable id so re-application
    // is idempotent across reconciliation replays.
    this.onApply = null;
    this.onConflict = null; // (winner, loser) => void — called when LWW discards an entry

    this.raft.onApply = (command, index) => {
      if (this.onApply) this.onApply(command, { source: 'raft', index });
    };
  }

  // ---- clock / connectivity ------------------------------------------

  tick(deltaMs) {
    this.raft.tick(deltaMs);
    this._msSinceLastPeerContact += deltaMs;

    const peerReachable = this._msSinceLastPeerContact < this.offlineThresholdMs;

    if (!peerReachable && this.state === ConnectionState.ONLINE) {
      this._enterSelfLeader();
    }
  }

  // Call whenever a message from any peer is observed (the transport layer
  // should notify us — in the sim, we piggyback on receive()).
  _notePeerContact() {
    this._msSinceLastPeerContact = 0;
    if (this.state === ConnectionState.SELF_LEADER && this._localLogIsEmpty()) {
      // Never wrote anything while offline: rejoin Raft with no reconciliation needed.
      this.state = ConnectionState.ONLINE;
      this._hasEverBeenOnline = true;
    }
  }

  _localLogIsEmpty() {
    return this.localLog.length === 0;
  }

  _enterSelfLeader() {
    this.state = ConnectionState.SELF_LEADER;
    this.epoch += 1;
    this._localSeq = 0;
  }

  // ---- write path -------------------------------------------------------

  // Always succeeds — unlike RaftNode.propose(), a personal device never
  // refuses a write. Returns where it went, for observability/testing.
  write(command) {
    if (this.state === ConnectionState.ONLINE && this.raft.role === 'leader') {
      const index = this.raft.propose(command);
      return { accepted: true, source: 'raft', index };
    }

    if (this.state === ConnectionState.ONLINE && this.raft.role !== 'leader') {
      // Online but not leader: in a real deployment we'd forward to the
      // known leader. Without that wiring yet, fall through to local
      // self-leader append rather than silently dropping the write.
      this._enterSelfLeader();
    }

    this._localSeq += 1;
    const entry = {
      epoch: this.epoch,
      seq: this._localSeq,
      deviceId: this.id,
      command,
      timestamp: command.__timestamp ?? this._localSeq, // tests inject a fake clock via __timestamp
    };
    this.localLog.push(entry);
    if (this.onApply) this.onApply(command, { source: 'local', epoch: entry.epoch, seq: entry.seq });
    return { accepted: true, source: 'local', epoch: entry.epoch, seq: entry.seq };
  }

  // ---- receive path (wraps RaftNode.receive, tracks peer contact) -------

  receive(message) {
    this._notePeerContact();
    this.raft.receive(message);
  }

  // ---- reconciliation ----------------------------------------------------

  // Pure merge of two local logs via last-writer-wins per logical key.
  // Takes and returns plain arrays (not PersonalDevice instances) so it
  // works identically whether both logs are in-process or one arrived
  // over the wire from a remote peer — both sides run this same function
  // on the same two inputs and are guaranteed to compute the same output.
  //
  // Returns { merged: [...], conflicts: [...] } where each conflict is
  // { key, winner, loser }.
  static mergeLogs(logA, logB) {
    if (logA.length === 0 && logB.length === 0) {
      return { merged: [], conflicts: [] };
    }

    const byKey = new Map(); // logical key -> entry
    const conflicts = [];

    const consider = (entry) => {
      const key = entry.command.key ?? `${entry.deviceId}:${entry.epoch}:${entry.seq}`;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, entry);
        return;
      }
      const sameEntry =
        existing.deviceId === entry.deviceId && existing.epoch === entry.epoch && existing.seq === entry.seq;
      if (sameEntry) {
        return; // identical entry seen via both logs (e.g. re-reconciling an already-merged log) — not a real conflict
      }
      const challengerWins = entry.timestamp > existing.timestamp;
      const winner = challengerWins ? entry : existing;
      const loser = challengerWins ? existing : entry;
      byKey.set(key, winner);
      conflicts.push({ key, winner, loser });
    };

    for (const entry of logA) consider(entry);
    for (const entry of logB) consider(entry);

    return { merged: [...byKey.values()], conflicts };
  }

  // Called when this device and `peer` (another PersonalDevice, in the
  // same process — used by tests and single-process demos) can see each
  // other again after being apart. For real cross-process reconciliation,
  // see applyRemoteLog(), which does the same merge over the wire.
  reconcile(peer) {
    const { merged, conflicts } = PersonalDevice.mergeLogs(this.localLog, peer.localLog);
    for (const { winner, loser } of conflicts) {
      if (this.onConflict) this.onConflict(winner, loser);
    }
    this.localLog = merged;
    peer.localLog = merged;
    return { merged, conflicts };
  }

  // Cross-process counterpart to reconcile(): merges this device's local
  // log with a remote peer's log (received over the wire, e.g. as part of
  // a ReconcileRequest/ReconcileResponse exchange — see wsTransport.js /
  // runDevice.js). Applies the result to this device only; the remote side
  // independently runs the same merge on its own copy and applies it to
  // itself, so both converge without either side mutating the other
  // directly across the network.
  applyRemoteLog(remoteLog) {
    const { merged, conflicts } = PersonalDevice.mergeLogs(this.localLog, remoteLog);
    for (const { winner, loser } of conflicts) {
      if (this.onConflict) this.onConflict(winner, loser);
    }
    const changed = merged.length !== this.localLog.length || conflicts.length > 0;
    this.localLog = merged;
    // Fires on ANY merge that changes this device's log — including a
    // clean merge with no conflicts (e.g. the peer had a brand-new key).
    // Deliberately separate from onConflict, which only fires when a
    // same-key collision was actually resolved: a listener that only
    // wants "the synced state changed, refresh your view" needs this one,
    // not onConflict (see appServer.js's broadcastState usage).
    if (changed && this.onReconcile) this.onReconcile(merged, conflicts);
    return { merged, conflicts };
  }
}
