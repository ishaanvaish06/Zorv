import test from 'node:test';
import assert from 'node:assert/strict';
import { PersistenceSession } from '../.test-dist/worker/persistence.js';

test('rapid edits postpone the snapshot until the last edit settles', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const writes = [];
  const session = new PersistenceSession(assert.fail, task => task());
  session.scheduleSnapshot(async () => writes.push(1));
  t.mock.timers.tick(200);
  session.scheduleSnapshot(async () => writes.push(2));
  t.mock.timers.tick(200);
  assert.deepEqual(writes, []);
  t.mock.timers.tick(300);
  assert.deepEqual(writes, [2]);
  session.scheduleSnapshot(async () => writes.push(3));
  session.close();
  t.mock.timers.tick(500);
  assert.deepEqual(writes, [2]);
});

for (const name of ['QuotaExceededError', 'NotFoundError']) {
  test(`${name} reports once and leaves the existing store untouched`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const messages = [];
    const session = new PersistenceSession(message => messages.push(message), task => task());
    let writes = 0;
    session.scheduleSnapshot(async () => writes++);
    await session.run(async () => { throw new DOMException('failed', name); });
    await session.run(async () => writes++);
    t.mock.timers.tick(500);
    assert.equal(writes, 0);
    assert.equal(messages.length, 1);
    assert.match(messages[0], name === 'QuotaExceededError' ? /full/ : /unavailable/);
  });
}

test('a queued snapshot is skipped if another edit arrives before it runs', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const queued = [];
  const session = new PersistenceSession(assert.fail, async task => queued.push(task));
  const writes = [];
  session.scheduleSnapshot(async () => writes.push(1));
  t.mock.timers.tick(500);
  session.scheduleSnapshot(async () => writes.push(2));
  await queued.shift()();
  t.mock.timers.tick(500);
  await queued.shift()();
  assert.deepEqual(writes, [2]);
});
