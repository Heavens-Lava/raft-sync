import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RaftNode } from '../src/raftNode.js';
import { SimNetwork } from '../src/simNetwork.js';

function makeCluster(ids) {
  const net = new SimNetwork();
  const nodes = ids.map((id) => new RaftNode(id, ids, net));
  nodes.forEach((n) => net.register(n));
  return { net, nodes };
}

function electLeader(net, { maxRounds = 50, deltaMs = 20 } = {}) {
  for (let i = 0; i < maxRounds; i++) {
    net.tick(deltaMs);
    const leader = net.leader();
    if (leader) return leader;
  }
  throw new Error('No leader elected within maxRounds');
}

test('a single node in a 3-node cluster becomes leader', () => {
  const { net } = makeCluster(['a', 'b', 'c']);
  const leader = electLeader(net);
  assert.ok(leader, 'expected a leader to be elected');
  const leaders = [...net.nodes.values()].filter((n) => n.role === 'leader');
  assert.equal(leaders.length, 1, 'exactly one leader should exist');
});

test('proposed commands replicate to all followers and commit', () => {
  const { net, nodes } = makeCluster(['a', 'b', 'c']);
  const leader = electLeader(net);

  const applied = { a: [], b: [], c: [] };
  nodes.forEach((n) => {
    n.onApply = (command) => applied[n.id].push(command);
  });

  const idx = leader.propose({ op: 'set', key: 'x', value: 1 });
  assert.ok(idx, 'propose should return a log index on the leader');

  net.tick(20, 10); // give AppendEntries/replies time to flow

  for (const n of nodes) {
    assert.deepEqual(n.log.map((e) => e.command), [{ op: 'set', key: 'x', value: 1 }]);
    assert.deepEqual(applied[n.id], [{ op: 'set', key: 'x', value: 1 }]);
  }
});

test('non-leader nodes reject proposals', () => {
  const { net, nodes } = makeCluster(['a', 'b', 'c']);
  electLeader(net);
  const follower = nodes.find((n) => n.role !== 'leader');
  assert.equal(follower.propose({ op: 'noop' }), null);
});

test('minority partition cannot elect a leader or commit; majority can', () => {
  const { net, nodes } = makeCluster(['a', 'b', 'c', 'd', 'e']);
  const originalLeader = electLeader(net);

  // Partition the leader plus one follower into a minority (2 of 5).
  const others = nodes.filter((n) => n.id !== originalLeader.id);
  const minorityPartner = others[0];
  const majorityNodes = others.slice(1);

  net.partition(originalLeader.id);
  net.partition(minorityPartner.id);

  // Majority side (3 of 5) should elect a new leader.
  let majorityLeader = null;
  for (let i = 0; i < 50; i++) {
    net.tick(20);
    majorityLeader = majorityNodes.find((n) => n.role === 'leader');
    if (majorityLeader) break;
  }
  assert.ok(majorityLeader, 'majority partition should elect a leader');

  const committedIdx = majorityLeader.propose({ op: 'set', key: 'y', value: 2 });
  assert.ok(committedIdx);
  net.tick(20, 10);
  assert.equal(majorityLeader.commitIndex, committedIdx, 'majority should commit the entry');

  // Minority side: the old leader should have stepped down (or be unable to
  // commit anything new) since it can no longer reach a majority.
  const minorityCommitBefore = originalLeader.commitIndex;
  originalLeader.propose({ op: 'set', key: 'z', value: 3 }); // may locally append if still self-labeled leader
  net.tick(20, 5);
  assert.equal(
    originalLeader.commitIndex,
    minorityCommitBefore,
    'minority-side leader must not advance commitIndex without a majority'
  );
});

test('healed partition reconciles: minority follower catches up to majority log', () => {
  const { net, nodes } = makeCluster(['a', 'b', 'c']);
  const leader = electLeader(net);
  const isolated = nodes.find((n) => n.id !== leader.id);

  net.partition(isolated.id);

  leader.propose({ op: 'set', key: 'x', value: 1 });
  net.tick(20, 10);
  assert.equal(isolated.log.length, 0, 'isolated node should not receive entries while partitioned');

  net.heal(isolated.id);
  net.tick(20, 20);

  assert.deepEqual(
    isolated.log.map((e) => e.command),
    leader.log.map((e) => e.command),
    'healed node should catch up to the leader log'
  );
});
