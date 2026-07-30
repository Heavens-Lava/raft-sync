import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncedText } from '../src/textDoc.js';

// Deterministic PRNG so the fuzz test below is reproducible on failure —
// a flaky-looking CRDT test is much harder to debug than a seeded one.
function mulberry32(seed) {
  let a = seed;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('two replicas converge after exchanging a single insert', () => {
  const laptop = new SyncedText('doc-1');
  const desktop = new SyncedText('doc-1');

  laptop.insert(0, 'hello');
  SyncedText.sync(laptop, desktop);

  assert.equal(desktop.toString(), 'hello');
  assert.equal(laptop.toString(), desktop.toString());
});

test('two replicas converge after concurrent non-overlapping inserts', () => {
  const laptop = new SyncedText('doc-1');
  const desktop = new SyncedText('doc-1');

  laptop.insert(0, 'hello ');
  SyncedText.sync(laptop, desktop);

  // Both now hold "hello ". Edit at different, non-conflicting positions
  // while "apart" (no sync in between).
  laptop.insert(6, 'world');
  desktop.insert(0, '>> ');

  SyncedText.sync(laptop, desktop);

  assert.equal(laptop.toString(), desktop.toString());
  assert.equal(laptop.toString(), '>> hello world');
});

test('two replicas converge after concurrent edits at the same position', () => {
  const laptop = new SyncedText('doc-1');
  const desktop = new SyncedText('doc-1');

  laptop.insert(0, 'base');
  SyncedText.sync(laptop, desktop);

  // Both insert at index 4 (end of "base") while apart — a real conflict
  // a last-writer-wins log (personalDevice.js's approach) would have to
  // pick a winner for and silently drop the loser. A CRDT keeps both.
  laptop.insert(4, 'A');
  desktop.insert(4, 'B');

  SyncedText.sync(laptop, desktop);

  assert.equal(laptop.toString(), desktop.toString());
  assert.equal(laptop.toString().length, 6, 'both concurrent inserts must survive, not just one');
  assert.ok(laptop.toString().includes('A'));
  assert.ok(laptop.toString().includes('B'));
});

test('deletes concurrent with edits at a later position converge without corrupting the surviving text', () => {
  const laptop = new SyncedText('doc-1');
  const desktop = new SyncedText('doc-1');

  laptop.insert(0, 'hello world');
  SyncedText.sync(laptop, desktop);

  laptop.delete(0, 6); // laptop removes "hello "
  desktop.insert(11, '!'); // desktop appends, unaware of laptop's delete

  SyncedText.sync(laptop, desktop);

  assert.equal(laptop.toString(), desktop.toString());
  assert.equal(laptop.toString(), 'world!');
});

test('re-syncing already-converged replicas is a no-op', () => {
  const laptop = new SyncedText('doc-1');
  const desktop = new SyncedText('doc-1');

  laptop.insert(0, 'stable');
  SyncedText.sync(laptop, desktop);
  SyncedText.sync(laptop, desktop);

  assert.equal(laptop.toString(), 'stable');
  assert.equal(desktop.toString(), 'stable');
});

test('sync only transfers each side\'s missing deltas, not the full document', () => {
  const laptop = new SyncedText('doc-1');
  const desktop = new SyncedText('doc-1');

  laptop.insert(0, 'a long shared prefix that both sides already have');
  SyncedText.sync(laptop, desktop);

  laptop.insert(laptop.length, ' - laptop addition');
  const delta = laptop.encodeStateAsUpdate(desktop.encodeStateVector());

  assert.ok(
    delta.byteLength < laptop.encodeStateAsUpdate().byteLength,
    'a delta since desktop\'s state vector should be smaller than the full document state'
  );
});

test('randomized concurrent edits across many rounds always converge (fuzz)', () => {
  const rand = mulberry32(42);
  const alphabet = 'abcdefg ';

  const laptop = new SyncedText('doc-1');
  const desktop = new SyncedText('doc-1');

  function randomEdit(replica) {
    const len = replica.length;
    if (len === 0 || rand() < 0.7) {
      const index = Math.floor(rand() * (len + 1));
      const char = alphabet[Math.floor(rand() * alphabet.length)];
      replica.insert(index, char);
    } else {
      const index = Math.floor(rand() * len);
      const deleteLen = Math.min(len - index, 1 + Math.floor(rand() * 3));
      replica.delete(index, deleteLen);
    }
  }

  for (let round = 0; round < 200; round++) {
    // Both devices edit "apart" for a random number of ops before syncing,
    // simulating two laptops that aren't reachable every keystroke.
    const laptopOps = Math.floor(rand() * 3);
    const desktopOps = Math.floor(rand() * 3);
    for (let i = 0; i < laptopOps; i++) randomEdit(laptop);
    for (let i = 0; i < desktopOps; i++) randomEdit(desktop);

    if (rand() < 0.5) {
      SyncedText.sync(laptop, desktop);
    }
  }

  // Final sync guarantees convergence regardless of how the loop above left things.
  SyncedText.sync(laptop, desktop);

  assert.equal(laptop.toString(), desktop.toString(), 'replicas must converge after 200 rounds of concurrent edits');
});
