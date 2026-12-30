import test from 'node:test';
import assert from 'node:assert/strict';
import { createLatestWinsQueue } from '../.test-dist/ui/latestWins.js';

test('only the newest waiting value is sent after the running one finishes', () => {
  const sent = [];
  const queue = createLatestWinsQueue((value) => sent.push(value));

  queue.push('a');
  queue.push('ab');
  queue.push('abc');
  assert.deepEqual(sent, ['a']);

  queue.done();
  assert.deepEqual(sent, ['a', 'abc']);

  queue.done();
  assert.deepEqual(sent, ['a', 'abc']);

  queue.push('');
  assert.deepEqual(sent, ['a', 'abc', '']);
});
