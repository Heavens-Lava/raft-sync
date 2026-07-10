// Textbook Raft consensus (Ongaro & Ousterhout, "In Search of an Understandable
// Consensus Algorithm"). No offline/self-leader deviations here on purpose —
// this module must be provably correct against the paper before we bend it
// for the offline personal-device use case in a later layer.

export const Role = Object.freeze({
  FOLLOWER: 'follower',
  CANDIDATE: 'candidate',
  LEADER: 'leader',
});

let requestIdCounter = 0;
function nextRequestId() {
  requestIdCounter += 1;
  return requestIdCounter;
}

export class RaftNode {
  // transport: { send(toId, message): void } — caller wires up delivery
  // (in-process queue for the simulation, a real socket later).
  constructor(id, peerIds, transport, { electionTimeoutRange = [150, 300], heartbeatInterval = 50 } = {}) {
    this.id = id;
    this.peerIds = peerIds.filter((p) => p !== id);
    this.transport = transport;

    // Persistent state (would be fsynced to disk in a real deployment).
    this.currentTerm = 0;
    this.votedFor = null;
    this.log = []; // { term, index, command }, index is 1-based per the paper

    // Volatile state, all nodes.
    this.commitIndex = 0;
    this.lastApplied = 0;
    this.role = Role.FOLLOWER;

    // Volatile state, leaders only (reset on election).
    this.nextIndex = {};
    this.matchIndex = {};

    this.electionTimeoutRange = electionTimeoutRange;
    this.heartbeatInterval = heartbeatInterval;
    this._electionDeadline = null;
    this._votesReceived = new Set();

    // Applied-command callback, set by the owning app.
    this.onApply = null;

    this._now = 0; // simulated clock, ticked externally by the test harness
    this._resetElectionDeadline();
  }

  // ---- simulated clock -----------------------------------------------

  tick(deltaMs) {
    this._now += deltaMs;

    if (this.role !== Role.LEADER && this._now >= this._electionDeadline) {
      this._startElection();
      return;
    }

    if (this.role === Role.LEADER) {
      if (this._lastHeartbeatAt === undefined || this._now - this._lastHeartbeatAt >= this.heartbeatInterval) {
        this._sendHeartbeats();
        this._lastHeartbeatAt = this._now;
      }
    }
  }

  _resetElectionDeadline() {
    const [min, max] = this.electionTimeoutRange;
    this._electionDeadline = this._now + min + Math.random() * (max - min);
  }

  // ---- role transitions ------------------------------------------------

  _becomeFollower(term) {
    this.role = Role.FOLLOWER;
    this.currentTerm = term;
    this.votedFor = null;
    this._resetElectionDeadline();
  }

  _startElection() {
    this.role = Role.CANDIDATE;
    this.currentTerm += 1;
    this.votedFor = this.id;
    this._votesReceived = new Set([this.id]);
    this._resetElectionDeadline();

    const lastLogIndex = this.log.length;
    const lastLogTerm = lastLogIndex > 0 ? this.log[lastLogIndex - 1].term : 0;

    for (const peerId of this.peerIds) {
      this.transport.send(peerId, {
        type: 'RequestVote',
        requestId: nextRequestId(),
        term: this.currentTerm,
        candidateId: this.id,
        lastLogIndex,
        lastLogTerm,
      });
    }

    // Single-node cluster: win immediately.
    this._maybeBecomeLeader();
  }

  _maybeBecomeLeader() {
    const majority = Math.floor((this.peerIds.length + 1) / 2) + 1;
    if (this.role === Role.CANDIDATE && this._votesReceived.size >= majority) {
      this.role = Role.LEADER;
      const lastIndex = this.log.length;
      for (const peerId of this.peerIds) {
        this.nextIndex[peerId] = lastIndex + 1;
        this.matchIndex[peerId] = 0;
      }
      this._sendHeartbeats();
      this._lastHeartbeatAt = this._now;
    }
  }

  // ---- client interface --------------------------------------------

  // Returns the log index the command was placed at, or null if this node
  // isn't the leader (caller must redirect to the known leader).
  propose(command) {
    if (this.role !== Role.LEADER) return null;
    const entry = { term: this.currentTerm, index: this.log.length + 1, command };
    this.log.push(entry);
    this.matchIndex[this.id] = entry.index;
    this._replicateToAll();
    return entry.index;
  }

  _replicateToAll() {
    for (const peerId of this.peerIds) {
      this._sendAppendEntries(peerId);
    }
  }

  _sendHeartbeats() {
    this._replicateToAll();
  }

  _sendAppendEntries(peerId) {
    const nextIdx = this.nextIndex[peerId] ?? this.log.length + 1;
    const prevLogIndex = nextIdx - 1;
    const prevLogTerm = prevLogIndex > 0 ? this.log[prevLogIndex - 1].term : 0;
    const entries = this.log.slice(prevLogIndex);

    this.transport.send(peerId, {
      type: 'AppendEntries',
      requestId: nextRequestId(),
      term: this.currentTerm,
      leaderId: this.id,
      prevLogIndex,
      prevLogTerm,
      entries,
      leaderCommit: this.commitIndex,
    });
  }

  // ---- message handling -----------------------------------------------

  receive(message) {
    if (message.term > this.currentTerm) {
      this._becomeFollower(message.term);
    }

    switch (message.type) {
      case 'RequestVote':
        this._handleRequestVote(message);
        break;
      case 'RequestVoteReply':
        this._handleRequestVoteReply(message);
        break;
      case 'AppendEntries':
        this._handleAppendEntries(message);
        break;
      case 'AppendEntriesReply':
        this._handleAppendEntriesReply(message);
        break;
      default:
        throw new Error(`Unknown message type: ${message.type}`);
    }
  }

  _handleRequestVote(msg) {
    const lastLogIndex = this.log.length;
    const lastLogTerm = lastLogIndex > 0 ? this.log[lastLogIndex - 1].term : 0;

    const logIsUpToDate =
      msg.lastLogTerm > lastLogTerm ||
      (msg.lastLogTerm === lastLogTerm && msg.lastLogIndex >= lastLogIndex);

    const canVote =
      msg.term >= this.currentTerm &&
      (this.votedFor === null || this.votedFor === msg.candidateId) &&
      logIsUpToDate;

    if (canVote) {
      this.votedFor = msg.candidateId;
      this._resetElectionDeadline();
    }

    this.transport.send(msg.candidateId, {
      type: 'RequestVoteReply',
      requestId: msg.requestId,
      term: this.currentTerm,
      voteGranted: canVote,
      voterId: this.id,
    });
  }

  _handleRequestVoteReply(msg) {
    if (this.role !== Role.CANDIDATE || msg.term !== this.currentTerm) return;
    if (msg.voteGranted) {
      this._votesReceived.add(msg.voterId);
      this._maybeBecomeLeader();
    }
  }

  _handleAppendEntries(msg) {
    if (msg.term < this.currentTerm) {
      this.transport.send(msg.leaderId, {
        type: 'AppendEntriesReply',
        requestId: msg.requestId,
        term: this.currentTerm,
        success: false,
        followerId: this.id,
      });
      return;
    }

    // Valid leader for this term: stay/become follower, reset timeout.
    this.role = Role.FOLLOWER;
    this.currentTerm = msg.term;
    this._resetElectionDeadline();

    const prevOk =
      msg.prevLogIndex === 0 ||
      (this.log.length >= msg.prevLogIndex && this.log[msg.prevLogIndex - 1].term === msg.prevLogTerm);

    if (!prevOk) {
      this.transport.send(msg.leaderId, {
        type: 'AppendEntriesReply',
        requestId: msg.requestId,
        term: this.currentTerm,
        success: false,
        followerId: this.id,
      });
      return;
    }

    // Truncate conflicting entries, then append new ones.
    for (const entry of msg.entries) {
      const existing = this.log[entry.index - 1];
      if (existing && existing.term !== entry.term) {
        this.log = this.log.slice(0, entry.index - 1);
      }
      if (!this.log[entry.index - 1]) {
        this.log.push(entry);
      }
    }

    if (msg.leaderCommit > this.commitIndex) {
      this.commitIndex = Math.min(msg.leaderCommit, this.log.length);
      this._applyCommitted();
    }

    this.transport.send(msg.leaderId, {
      type: 'AppendEntriesReply',
      requestId: msg.requestId,
      term: this.currentTerm,
      success: true,
      followerId: this.id,
      matchIndex: this.log.length,
    });
  }

  _handleAppendEntriesReply(msg) {
    if (this.role !== Role.LEADER || msg.term !== this.currentTerm) return;

    if (!msg.success) {
      // Backoff and retry with an earlier prevLogIndex.
      this.nextIndex[msg.followerId] = Math.max(1, (this.nextIndex[msg.followerId] ?? 1) - 1);
      this._sendAppendEntries(msg.followerId);
      return;
    }

    this.matchIndex[msg.followerId] = msg.matchIndex;
    this.nextIndex[msg.followerId] = msg.matchIndex + 1;
    this._maybeAdvanceCommitIndex();
  }

  _maybeAdvanceCommitIndex() {
    // Find the highest index replicated on a majority, committing only
    // entries from the current term (Raft safety rule, §5.4.2).
    const matchIndexes = [this.log.length, ...this.peerIds.map((p) => this.matchIndex[p] ?? 0)];
    matchIndexes.sort((a, b) => b - a);
    const majority = Math.floor((this.peerIds.length + 1) / 2) + 1;
    const candidateIndex = matchIndexes[majority - 1];

    if (
      candidateIndex > this.commitIndex &&
      this.log[candidateIndex - 1] &&
      this.log[candidateIndex - 1].term === this.currentTerm
    ) {
      this.commitIndex = candidateIndex;
      this._applyCommitted();
    }
  }

  _applyCommitted() {
    while (this.lastApplied < this.commitIndex) {
      this.lastApplied += 1;
      const entry = this.log[this.lastApplied - 1];
      if (this.onApply) this.onApply(entry.command, entry.index);
    }
  }
}
