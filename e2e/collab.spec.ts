import { expect, test, type Page } from '@playwright/test';

async function getDocText(page: Page): Promise<string> {
  return page.locator('.cm-content').evaluate((el) => {
    const clone = el.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('.cm-remote-cursor').forEach((n) => n.remove());
    return clone.innerText.trimEnd();
  });
}

test('two-tab BroadcastChannel collab, offline divergence, per-peer undo, and encrypted IndexedDB reload', async ({
  context,
}) => {
  const tab1 = await context.newPage();
  await tab1.goto('/');

  const editor1 = tab1.locator('.cm-content');
  await expect(editor1).toBeVisible();

  await expect(tab1).toHaveURL(/\?room=studio-[0-9a-f]+#key=.+/);
  const roomUrl = tab1.url();

  const tab2 = await context.newPage();
  await tab2.goto(roomUrl);
  const editor2 = tab2.locator('.cm-content');
  await expect(editor2).toBeVisible();

  await expect(tab1.locator('.peer-count')).toContainText('1 peer');
  await expect(tab2.locator('.peer-count')).toContainText('1 peer');

  await editor1.click();
  await tab1.keyboard.type('Hello');
  await expect.poll(() => getDocText(tab2)).toBe('Hello');

  await editor2.click();
  await tab2.keyboard.press('End');
  await tab2.keyboard.type(' Zorv');
  await expect.poll(() => getDocText(tab1)).toBe('Hello Zorv');
  await expect.poll(() => getDocText(tab2)).toBe('Hello Zorv');
  await expect(tab1.locator('.status-bar')).toContainText('Words: 2, Characters: 10');

  await tab1.getByRole('button', { name: 'Simulate Offline' }).click();
  await expect(tab1.getByRole('button', { name: 'Go Online' })).toBeVisible();

  await editor1.click();
  await tab1.keyboard.press('End');
  await tab1.keyboard.type(' [A]');

  await editor2.click();
  await tab2.keyboard.press('End');
  await tab2.keyboard.type(' [B]');

  expect(await getDocText(tab1)).not.toContain('[B]');
  expect(await getDocText(tab2)).not.toContain('[A]');

  await tab1.getByRole('button', { name: 'Go Online' }).click();
  await expect.poll(() => getDocText(tab1)).toContain('[A]');
  await expect.poll(() => getDocText(tab1)).toContain('[B]');
  await expect.poll(() => getDocText(tab2)).toContain('[A]');
  await expect.poll(() => getDocText(tab2)).toContain('[B]');

  const convergedBeforeUndo = await getDocText(tab1);
  expect(await getDocText(tab2)).toBe(convergedBeforeUndo);

  const undoBtn = tab1.getByRole('button', { name: 'Undo', exact: true });
  await expect(undoBtn).toBeEnabled();
  await undoBtn.click();

  await expect.poll(() => getDocText(tab1)).not.toContain('[A]');
  await expect.poll(() => getDocText(tab1)).toContain('[B]');
  await expect.poll(() => getDocText(tab2)).not.toContain('[A]');
  await expect.poll(() => getDocText(tab2)).toContain('[B]');

  const convergedAfterUndo = await getDocText(tab1);
  expect(await getDocText(tab2)).toBe(convergedAfterUndo);

  await tab2.close();
  await tab1.reload();
  await expect(editor1).toBeVisible();
  await expect.poll(() => getDocText(tab1)).toBe(convergedAfterUndo);
  await expect(tab1.locator('[role="alert"]')).toHaveCount(0);
});

test('multi-peer offline merge: both peers edit offline, reconnect, converge, and reload from IndexedDB', async ({
  context,
}) => {
  const peerA = await context.newPage();
  await peerA.goto('/');
  const editorA = peerA.locator('.cm-content');
  await expect(editorA).toBeVisible();
  await expect(peerA).toHaveURL(/\?room=studio-[0-9a-f]+#key=.+/);
  const roomUrl = peerA.url();

  const peerB = await context.newPage();
  await peerB.goto(roomUrl);
  const editorB = peerB.locator('.cm-content');
  await expect(editorB).toBeVisible();

  await expect(peerA.locator('.peer-count')).toContainText('1 peer');
  await expect(peerB.locator('.peer-count')).toContainText('1 peer');

  await editorA.click();
  await peerA.keyboard.type('Base');
  await expect.poll(() => getDocText(peerB)).toBe('Base');

  // Both peers go offline before editing, so neither edit can leak across.
  await peerA.getByRole('button', { name: 'Simulate Offline' }).click();
  await expect(peerA.getByRole('button', { name: 'Go Online' })).toBeVisible();
  await peerB.getByRole('button', { name: 'Simulate Offline' }).click();
  await expect(peerB.getByRole('button', { name: 'Go Online' })).toBeVisible();

  await editorA.click();
  await peerA.keyboard.press('End');
  await peerA.keyboard.type(' [A-offline]');

  await editorB.click();
  await peerB.keyboard.press('End');
  await peerB.keyboard.type(' [B-offline]');

  await expect.poll(() => getDocText(peerA)).toBe('Base [A-offline]');
  await expect.poll(() => getDocText(peerB)).toBe('Base [B-offline]');

  // Reconnect in the opposite order to going offline.
  await peerB.getByRole('button', { name: 'Go Online' }).click();
  await peerA.getByRole('button', { name: 'Go Online' }).click();

  await expect.poll(() => getDocText(peerA)).toContain('[A-offline]');
  await expect.poll(() => getDocText(peerA)).toContain('[B-offline]');
  await expect.poll(() => getDocText(peerB)).toContain('[A-offline]');
  await expect.poll(() => getDocText(peerB)).toContain('[B-offline]');

  const converged = await getDocText(peerA);
  expect(converged).toContain('Base');
  await expect.poll(() => getDocText(peerB)).toBe(converged);

  // Close both peers so the next tab can only restore from IndexedDB,
  // with no live peer left to resync the merged state from.
  await peerA.close();
  await peerB.close();

  const restored = await context.newPage();
  await restored.goto(roomUrl);
  await expect(restored.locator('.cm-content')).toBeVisible();
  await expect.poll(() => getDocText(restored)).toBe(converged);
  await expect(restored.locator('[role="alert"]')).toHaveCount(0);

  // A late peer joining after the merge syncs the same converged state.
  const latePeer = await context.newPage();
  await latePeer.goto(roomUrl);
  await expect(latePeer.locator('.cm-content')).toBeVisible();
  await expect.poll(() => getDocText(latePeer)).toBe(converged);
  await expect(restored.locator('.peer-count')).toContainText('1 peer');
  await expect(latePeer.locator('.peer-count')).toContainText('1 peer');
});

test('WebRTC delta-sync: state vector on open, drop, offline edits, reconnect converges', async ({
  browser,
}) => {
  // Deterministic signaling relay inside the test: the same join-room /
  // room-peers / peer-joined / signal protocol as signaling/src/server.ts,
  // with no external server, STUN, or network involved. The DataChannel
  // itself is a real WebRTC connection between the two contexts.
  const relayPeers = new Map<string, { send: (message: string) => void }>();
  const installRelay = async (page: Page) => {
    await page.routeWebSocket(/ws:\/\/127\.0\.0\.1:8080/, (ws) => {
      let peerId: string | null = null;
      ws.onMessage((message) => {
        const msg = JSON.parse(String(message)) as {
          type: string;
          peerId?: string;
          to?: string;
          from?: string;
          data?: unknown;
        };
        if (msg.type === 'join-room' && msg.peerId) {
          peerId = msg.peerId;
          const existing = Array.from(relayPeers.keys()).filter((id) => id !== peerId);
          relayPeers.set(peerId, ws);
          ws.send(JSON.stringify({ type: 'room-peers', peers: existing }));
          for (const [id, peer] of relayPeers.entries()) {
            if (id !== peerId) {
              peer.send(JSON.stringify({ type: 'peer-joined', peerId }));
            }
          }
        } else if (msg.type === 'signal' && msg.to) {
          relayPeers
            .get(msg.to)
            ?.send(JSON.stringify({ type: 'signal', from: msg.from, data: msg.data }));
        }
      });
      ws.onClose(() => {
        if (peerId && relayPeers.get(peerId) === ws) {
          relayPeers.delete(peerId);
          for (const peer of relayPeers.values()) {
            peer.send(JSON.stringify({ type: 'peer-left', peerId }));
          }
        }
      });
    });
  };

  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  try {
    const peerA = await contextA.newPage();
    const peerB = await contextB.newPage();
    await installRelay(peerA);
    await installRelay(peerB);

    await peerA.goto('/?mode=webrtc');
    const editorA = peerA.locator('.cm-content');
    await expect(editorA).toBeVisible();
    await expect(peerA).toHaveURL(/\?mode=webrtc&room=studio-[0-9a-f]+#key=.+/);
    const roomUrl = new URL(peerA.url());
    roomUrl.searchParams.set('mode', 'webrtc');

    await peerB.goto(roomUrl.toString());
    const editorB = peerB.locator('.cm-content');
    await expect(editorB).toBeVisible();

    await expect(peerA.locator('.peer-count')).toContainText('1 peer', { timeout: 15_000 });
    await expect(peerB.locator('.peer-count')).toContainText('1 peer', { timeout: 15_000 });

    await editorA.click();
    await peerA.keyboard.type('Base');
    await expect.poll(() => getDocText(peerB), { timeout: 15_000 }).toBe('Base');

    const stateVectorRows = (page: Page) =>
      page.locator('.traffic-row[data-kind="state-vector"]').count();
    const deltaRows = (page: Page) => page.locator('.traffic-row[data-kind="delta"]').count();
    const svBeforeDrop = (await stateVectorRows(peerA)) + (await stateVectorRows(peerB));
    const deltaBeforeDrop = (await deltaRows(peerA)) + (await deltaRows(peerB));
    expect(svBeforeDrop).toBeGreaterThan(0);

    // Drop the DataChannel, then edit on both sides while disconnected.
    await peerA.getByRole('button', { name: 'Simulate Offline' }).click();
    await expect(peerA.getByRole('button', { name: 'Go Online' })).toBeVisible();
    await expect(peerA.locator('.peer-count')).toContainText('0 peers');
    await expect(peerB.locator('.peer-count')).toContainText('0 peers', { timeout: 15_000 });

    await editorA.click();
    await peerA.keyboard.press('End');
    await peerA.keyboard.type(' [A]');

    await editorB.click();
    await peerB.keyboard.press('End');
    await peerB.keyboard.type(' [B]');

    await expect.poll(() => getDocText(peerA)).toBe('Base [A]');
    await expect.poll(() => getDocText(peerB)).toBe('Base [B]');

    // Reconnect: state vectors are exchanged on channel reopen and only
    // the missing ops cross as deltas, converging both peers.
    await peerA.getByRole('button', { name: 'Go Online' }).click();
    await expect(peerA.locator('.peer-count')).toContainText('1 peer', { timeout: 15_000 });
    await expect(peerB.locator('.peer-count')).toContainText('1 peer', { timeout: 15_000 });
    await expect
      .poll(() => getDocText(peerA), { timeout: 15_000 })
      .toContain('[A]');
    await expect
      .poll(() => getDocText(peerA), { timeout: 15_000 })
      .toContain('[B]');
    await expect
      .poll(() => getDocText(peerB), { timeout: 15_000 })
      .toContain('[A]');
    await expect
      .poll(() => getDocText(peerB), { timeout: 15_000 })
      .toContain('[B]');
    expect(await getDocText(peerB)).toBe(await getDocText(peerA));

    await expect
      .poll(async () => (await stateVectorRows(peerA)) + (await stateVectorRows(peerB)), {
        timeout: 15_000,
      })
      .toBeGreaterThan(svBeforeDrop);
    await expect
      .poll(async () => (await deltaRows(peerA)) + (await deltaRows(peerB)), {
        timeout: 15_000,
      })
      .toBeGreaterThan(deltaBeforeDrop);
    await expect(peerA.locator('[role="alert"]')).toHaveCount(0);
    await expect(peerB.locator('[role="alert"]')).toHaveCount(0);
  } finally {
    await contextA.close();
    await contextB.close();
  }
});

test('offline peer edits and reconnects to converge with active connected peer', async ({
  context,
}) => {
  const activePeer = await context.newPage();
  await activePeer.goto('/');
  const activeEditor = activePeer.locator('.cm-content');
  await expect(activeEditor).toBeVisible();
  await expect(activePeer).toHaveURL(/\?room=studio-[0-9a-f]+#key=.+/);
  const roomUrl = activePeer.url();

  const offlinePeer = await context.newPage();
  await offlinePeer.goto(roomUrl);
  const offlineEditor = offlinePeer.locator('.cm-content');
  await expect(offlineEditor).toBeVisible();

  await expect(activePeer.locator('.peer-count')).toContainText('1 peer');
  await expect(offlinePeer.locator('.peer-count')).toContainText('1 peer');

  // Seed shared initial text before disconnect
  await activeEditor.click();
  await activePeer.keyboard.type('Shared:');
  await expect.poll(() => getDocText(offlinePeer)).toBe('Shared:');

  // Take one peer offline and perform concurrent local edits on both peers
  await offlinePeer.getByRole('button', { name: 'Simulate Offline' }).click();
  await expect(offlinePeer.getByRole('button', { name: 'Go Online' })).toBeVisible();

  await offlineEditor.click();
  await offlinePeer.keyboard.press('End');
  await offlinePeer.keyboard.type(' offline-edit');

  await activeEditor.click();
  await activePeer.keyboard.press('End');
  await activePeer.keyboard.type(' online-edit');

  await expect.poll(() => getDocText(offlinePeer)).toBe('Shared: offline-edit');
  await expect.poll(() => getDocText(activePeer)).toBe('Shared: online-edit');

  // Reconnect and verify full bidirectional convergence
  await offlinePeer.getByRole('button', { name: 'Go Online' }).click();
  await expect(offlinePeer.locator('.peer-count')).toContainText('1 peer', { timeout: 10_000 });
  await expect.poll(() => getDocText(activePeer), { timeout: 10_000 }).toContain('offline-edit');
  await expect.poll(() => getDocText(activePeer), { timeout: 10_000 }).toContain('online-edit');
  await expect.poll(() => getDocText(offlinePeer), { timeout: 10_000 }).toContain('offline-edit');
  await expect.poll(() => getDocText(offlinePeer), { timeout: 10_000 }).toContain('online-edit');

  const finalText = await getDocText(activePeer);
  expect(await getDocText(offlinePeer)).toBe(finalText);
  await expect(activePeer.locator('[role="alert"]')).toHaveCount(0);
  await expect(offlinePeer.locator('[role="alert"]')).toHaveCount(0);
});
