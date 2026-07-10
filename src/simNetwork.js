// Deterministic in-memory network for testing RaftNode instances together.
// Messages are queued, not delivered synchronously, so a message sent while
// handling another message doesn't recurse — it's processed on the next
// pump() call. Partitions let tests simulate devices going offline.

export class SimNetwork {
  constructor() {
    this.nodes = new Map(); // id -> RaftNode
    this.queue = []; // { toId, message }
    this.partitioned = new Set(); // ids currently cut off from everyone
  }

  register(node) {
    this.nodes.set(node.id, node);
  }

  send(toId, message) {
    this.queue.push({ toId, message });
  }

  partition(id) {
    this.partitioned.add(id);
  }

  heal(id) {
    this.partitioned.delete(id);
  }

  // Deliver all currently queued messages (one hop). Messages sent as a
  // result of delivery land in the queue for the next pump() call.
  pump() {
    const batch = this.queue;
    this.queue = [];
    for (const { toId, message } of batch) {
      if (this.partitioned.has(toId)) continue;
      const node = this.nodes.get(toId);
      if (!node) continue;
      node.receive(message);
    }
  }

  // Advance every node's clock and deliver messages, `rounds` times.
  tick(deltaMs, rounds = 1) {
    for (let i = 0; i < rounds; i++) {
      for (const node of this.nodes.values()) {
        if (!this.partitioned.has(node.id)) node.tick(deltaMs);
      }
      this.pump();
    }
  }

  leader() {
    return [...this.nodes.values()].find((n) => n.role === 'leader') ?? null;
  }
}
