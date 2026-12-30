import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const mcpEntry = resolve(__dirname, '../dist/index.js');

test('mcp stdio server handles concurrent multi-agent patches and stats', async () => {
  const child = spawn(process.execPath, [mcpEntry], { stdio: ['pipe', 'pipe', 'pipe'] });

  const responses: Array<Record<string, unknown>> = [];
  let buf = '';
  child.stdout.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim()) {
        responses.push(JSON.parse(line) as Record<string, unknown>);
      }
    }
  });

  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'zorv_open_buffer', arguments: { roomId: 'r1', initialText: 'hello' } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'zorv_apply_patch', arguments: { roomId: 'r1', index: 5, deleteLen: 0, insertText: ' agentA' } } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'zorv_apply_patch', arguments: { roomId: 'r1', index: 0, deleteLen: 0, insertText: 'agentB: ' } } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'zorv_read_buffer', arguments: { roomId: 'r1' } } },
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'zorv_get_stats', arguments: { roomId: 'r1' } } },
    { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'zorv_apply_patch', arguments: { roomId: 'r1', index: 0, deleteLen: 4294967296, insertText: '' } } },
    { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'zorv_close_buffer', arguments: { roomId: 'r1' } } },
  ];

  for (const r of requests) {
    child.stdin.write(`${JSON.stringify(r)}\n`);
  }
  child.stdin.write('null\n');
  child.stdin.end();

  await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));

  assert.equal(responses.length, 10);
  const readRes = responses[5].result as { content: Array<{ text: string }> };
  assert.equal(readRes.content[0].text, 'agentB: hello agentA');

  const statsRes = responses[6].result as { content: Array<{ text: string }> };
  const stats = JSON.parse(statsRes.content[0].text) as { activeChars: number };
  assert.equal(stats.activeChars, 'agentB: hello agentA'.length);

  assert.equal((responses[7].result as { isError?: boolean }).isError, true);
  assert.equal((responses[8].result as { content: Array<{ text: string }> }).content[0].text, 'closed:r1');
  assert.equal((responses[9].error as { code: number }).code, -32600);
});

test('zorv_inspect_document returns metadata and state vector without mutating state', async () => {
  const child = spawn(process.execPath, [mcpEntry], { stdio: ['pipe', 'pipe', 'pipe'] });

  const responses: Array<Record<string, unknown>> = [];
  let buf = '';
  child.stdout.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim()) {
        responses.push(JSON.parse(line) as Record<string, unknown>);
      }
    }
  });

  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'zorv_open_buffer', arguments: { roomId: 'inspect-room', initialText: 'hello world' } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'zorv_apply_patch', arguments: { roomId: 'inspect-room', index: 5, deleteLen: 6, insertText: '' } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'zorv_inspect_document', arguments: { roomId: 'inspect-room' } } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'zorv_read_buffer', arguments: { roomId: 'inspect-room' } } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'zorv_close_buffer', arguments: { roomId: 'inspect-room' } } },
  ];

  for (const r of requests) {
    child.stdin.write(`${JSON.stringify(r)}\n`);
  }
  child.stdin.end();

  await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));

  assert.equal(responses.length, 6);
  const inspectRes = responses[3].result as { content: Array<{ text: string }> };
  const metadata = JSON.parse(inspectRes.content[0].text) as {
    roomId: string;
    characterCount: number;
    tombstoneCount: number;
    stateVector: { byteLength: number; hex: string; base64: string };
  };

  assert.equal(metadata.roomId, 'inspect-room');
  assert.equal(metadata.characterCount, 5);
  assert.equal(metadata.tombstoneCount, 6);
  assert.ok(metadata.stateVector.byteLength > 0);
  assert.equal(metadata.stateVector.hex.length, metadata.stateVector.byteLength * 2);
  assert.ok(metadata.stateVector.base64.length > 0);

  const readRes = responses[4].result as { content: Array<{ text: string }> };
  assert.equal(readRes.content[0].text, 'hello');
});

async function runMcpSession(
  requests: Array<Record<string, unknown>>,
): Promise<Array<Record<string, unknown>>> {
  const child = spawn(process.execPath, [mcpEntry], { stdio: ['pipe', 'pipe', 'pipe'] });
  const responses: Array<Record<string, unknown>> = [];
  let buf = '';
  child.stdout.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim()) {
        responses.push(JSON.parse(line) as Record<string, unknown>);
      }
    }
  });
  for (const r of requests) {
    child.stdin.write(`${JSON.stringify(r)}\n`);
  }
  child.stdin.end();
  await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
  return responses;
}

test('tools/list exposes the list and close buffer input schemas', async () => {
  const [response] = await runMcpSession([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
  const { tools } = response.result as {
    tools: Array<{
      name: string;
      inputSchema: { type: string; properties: Record<string, { type: string }>; required?: string[] };
    }>;
  };
  const list = tools.find((tool) => tool.name === 'zorv_list_buffers');
  const close = tools.find((tool) => tool.name === 'zorv_close_buffer');
  assert.ok(list, 'missing zorv_list_buffers');
  assert.ok(close, 'missing zorv_close_buffer');
  assert.equal(list.inputSchema.type, 'object');
  assert.deepEqual(list.inputSchema.properties, {});
  assert.deepEqual(list.inputSchema.required ?? [], []);
  assert.equal(close.inputSchema.type, 'object');
  assert.equal(close.inputSchema.properties.roomId.type, 'string');
  assert.deepEqual(close.inputSchema.required, ['roomId']);
});

test('zorv_list_buffers tracks open rooms and zorv_close_buffer clears only the selected room', async () => {
  const responses = await runMcpSession([
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'zorv_list_buffers' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'zorv_open_buffer', arguments: { roomId: 'a', initialText: 'old' } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'zorv_open_buffer', arguments: { roomId: 'b' } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'zorv_list_buffers', arguments: {} } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'zorv_close_buffer', arguments: { roomId: 'a' } } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'zorv_list_buffers' } },
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'zorv_close_buffer', arguments: { roomId: 'a' } } },
    { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'zorv_open_buffer', arguments: { roomId: 'a' } } },
  ]);
  const results = responses.map((response) => response.result as { content: Array<{ text: string }>; isError?: boolean });
  assert.deepEqual(JSON.parse(results[0].content[0].text), []);
  assert.deepEqual(JSON.parse(results[3].content[0].text), ['a', 'b']);
  assert.equal(results[4].content[0].text, 'closed:a');
  assert.deepEqual(JSON.parse(results[5].content[0].text), ['b']);
  assert.equal(results[6].isError, true);
  assert.match(results[6].content[0].text, /Buffer not open/);
  assert.equal(results[7].content[0].text, '');
});

test('multi-agent presence, section leases, conflict enforcement, and release work via ZorvMap', async () => {
  const responses = await runMcpSession([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'zorv_open_buffer', arguments: { roomId: 'coord-room', initialText: 'HEADER\nBODY\nFOOTER' } },
    },
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'zorv_register_presence',
        arguments: { roomId: 'coord-room', agentId: 'agent-a', cursor: 0, selectionEnd: 6, status: 'editing' },
      },
    },
    {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'zorv_acquire_lease',
        arguments: { roomId: 'coord-room', agentId: 'agent-a', start: 0, end: 6, section: 'header' },
      },
    },
    // Overlapping lease by agent-b is denied with conflict details
    {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'zorv_acquire_lease',
        arguments: { roomId: 'coord-room', agentId: 'agent-b', start: 4, end: 11, section: 'overlap' },
      },
    },
    // Non-overlapping adjacent lease [6, 12) by agent-b is granted
    {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'zorv_acquire_lease',
        arguments: { roomId: 'coord-room', agentId: 'agent-b', start: 6, end: 12, section: 'body' },
      },
    },
    // Patch by agent-b inside agent-a's leased section [0, 6) is rejected
    {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'zorv_apply_patch',
        arguments: { roomId: 'coord-room', index: 0, deleteLen: 6, insertText: 'HACK', agentId: 'agent-b' },
      },
    },
    // Patch by agent-a inside its own leased section succeeds
    {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'zorv_apply_patch',
        arguments: { roomId: 'coord-room', index: 0, deleteLen: 6, insertText: 'TITLE!', agentId: 'agent-a' },
      },
    },
    // List active leases & presence backed by ZorvMap
    {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'zorv_list_leases', arguments: { roomId: 'coord-room' } },
    },
    // Release agent-a leases
    {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'zorv_release_lease', arguments: { roomId: 'coord-room', agentId: 'agent-a' } },
    },
    // Now agent-b can acquire [0, 6)
    {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'zorv_acquire_lease',
        arguments: { roomId: 'coord-room', agentId: 'agent-b', start: 0, end: 6, section: 'header' },
      },
    },
    {
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'zorv_close_buffer', arguments: { roomId: 'coord-room' } },
    },
  ]);

  assert.equal(responses.length, 13);

  const tools = ((responses[1].result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
  for (const name of ['zorv_register_presence', 'zorv_acquire_lease', 'zorv_release_lease', 'zorv_list_leases']) {
    assert.ok(tools.includes(name), `missing tool ${name}`);
  }

  const presenceRes = JSON.parse((responses[3].result as { content: Array<{ text: string }> }).content[0].text) as {
    activeAgents: number;
    presence: { agentId: string; cursor: number; selectionEnd: number };
  };
  assert.equal(presenceRes.activeAgents, 1);
  assert.equal(presenceRes.presence.agentId, 'agent-a');
  assert.equal(presenceRes.presence.selectionEnd, 6);

  const leaseA = JSON.parse((responses[4].result as { content: Array<{ text: string }> }).content[0].text) as {
    granted: boolean;
    lease: { leaseId: string; agentId: string };
  };
  assert.equal(leaseA.granted, true);

  const conflictB = JSON.parse((responses[5].result as { content: Array<{ text: string }> }).content[0].text) as {
    granted: boolean;
    conflict: { agentId: string; leaseId: string };
  };
  assert.equal(conflictB.granted, false);
  assert.equal(conflictB.conflict.agentId, 'agent-a');

  const leaseB = JSON.parse((responses[6].result as { content: Array<{ text: string }> }).content[0].text) as {
    granted: boolean;
  };
  assert.equal(leaseB.granted, true);

  // Conflict-guarded patch rejected for agent-b
  const badPatch = responses[7].result as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(badPatch.isError, true);
  assert.match(badPatch.content[0].text, /conflicts with active lease/);

  // Owner patch succeeds for agent-a
  const goodPatch = responses[8].result as { isError?: boolean; content: Array<{ text: string }> };
  assert.notEqual(goodPatch.isError, true);
  assert.equal(goodPatch.content[0].text, 'TITLE!\nBODY\nFOOTER');

  const listRes = JSON.parse((responses[9].result as { content: Array<{ text: string }> }).content[0].text) as {
    leases: Array<{ agentId: string }>;
    presence: Array<{ agentId: string }>;
    metaDeltaBytes: number;
  };
  assert.equal(listRes.leases.length, 2);
  assert.equal(listRes.presence.length, 1);
  assert.ok(listRes.metaDeltaBytes > 0);

  const releaseRes = JSON.parse((responses[10].result as { content: Array<{ text: string }> }).content[0].text) as {
    released: string[];
    remainingLeases: number;
  };
  assert.deepEqual(releaseRes.released, [leaseA.lease.leaseId]);
  assert.equal(releaseRes.remainingLeases, 1);

  const reacquireB = JSON.parse((responses[11].result as { content: Array<{ text: string }> }).content[0].text) as {
    granted: boolean;
  };
  assert.equal(reacquireB.granted, true);
});

test('expired leases are pruned automatically and non-owners cannot release another agent lease', async () => {
  const child = spawn(process.execPath, [mcpEntry], { stdio: ['pipe', 'pipe', 'pipe'] });
  const responses: Array<Record<string, unknown>> = [];
  let buf = '';
  const waiters: Array<() => void> = [];

  child.stdout.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim()) {
        responses.push(JSON.parse(line) as Record<string, unknown>);
        const w = waiters.shift();
        if (w) w();
      }
    }
  });

  const sendReq = async (req: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const p = new Promise<void>((resolveWait) => waiters.push(resolveWait));
    child.stdin.write(`${JSON.stringify(req)}\n`);
    await p;
    return responses[responses.length - 1];
  };

  await sendReq({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  await sendReq({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'zorv_open_buffer', arguments: { roomId: 'ttl-room', initialText: 'abcdefghij' } },
  });

  const acq = await sendReq({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'zorv_acquire_lease', arguments: { roomId: 'ttl-room', agentId: 'a1', start: 0, end: 5, ttlMs: 40 } },
  });
  const acqPayload = JSON.parse((acq.result as { content: Array<{ text: string }> }).content[0].text) as {
    granted: boolean;
    lease: { leaseId: string };
  };
  assert.equal(acqPayload.granted, true);

  // Non-owner cannot release a1's active lease
  const hijack = await sendReq({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'zorv_release_lease',
      arguments: { roomId: 'ttl-room', agentId: 'a2', leaseId: acqPayload.lease.leaseId },
    },
  });
  assert.equal((hijack.result as { isError?: boolean }).isError, true);

  // Wait for TTL expiry, then a2 can acquire the same range
  await new Promise((r) => setTimeout(r, 60));
  const afterExpiry = await sendReq({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'zorv_acquire_lease', arguments: { roomId: 'ttl-room', agentId: 'a2', start: 0, end: 5 } },
  });
  const afterPayload = JSON.parse((afterExpiry.result as { content: Array<{ text: string }> }).content[0].text) as {
    granted: boolean;
  };
  assert.equal(afterPayload.granted, true);

  await sendReq({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'zorv_close_buffer', arguments: { roomId: 'ttl-room' } },
  });
  child.stdin.end();
  await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
});

test('zorv_diff computes structured line and char diffs for snapshots and state-vector baselines', async () => {
  const responses = await runMcpSession([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    // Mode 1: explicit snapshot pair
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'zorv_diff',
        arguments: {
          fromText: 'alpha\nbeta\ngamma',
          toText: 'alpha\nBETA\ngamma\ndelta',
          granularity: 'both',
        },
      },
    },
    // Mode 1: unchanged snapshots
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'zorv_diff',
        arguments: { fromText: 'same', toText: 'same', granularity: 'char' },
      },
    },
    // Open a room, inspect to capture baseline state vector, then patch
    {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'zorv_open_buffer', arguments: { roomId: 'diff-room', initialText: 'line1\nline2' } },
    },
    {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'zorv_inspect_document', arguments: { roomId: 'diff-room' } },
    },
    {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'zorv_apply_patch', arguments: { roomId: 'diff-room', index: 11, deleteLen: 0, insertText: '\nline3' } },
    },
    // Mode 2: baselineText vs room
    {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'zorv_diff',
        arguments: { roomId: 'diff-room', baselineText: 'line1\nline2', granularity: 'line' },
      },
    },
    // Invalid mode combination -> isError
    {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'zorv_diff',
        arguments: { roomId: 'diff-room', fromText: 'a', toText: 'b', baselineText: 'a' },
      },
    },
    // Invalid hex state vector -> isError
    {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'zorv_diff',
        arguments: { roomId: 'diff-room', baselineStateVectorHex: 'zz-not-hex' },
      },
    },
    {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'zorv_close_buffer', arguments: { roomId: 'diff-room' } },
    },
  ]);

  assert.equal(responses.length, 11);

  const toolNames = ((responses[1].result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
  assert.ok(toolNames.includes('zorv_diff'), 'tools/list must include zorv_diff');

  const pairDiff = JSON.parse((responses[2].result as { content: Array<{ text: string }> }).content[0].text) as {
    mode: string;
    changed: boolean;
    lineDiff: {
      ops: Array<{ op: string; text: string }>;
      summary: { insertedLines: number; deletedLines: number; unchangedLines: number };
    };
    charDiff: {
      ops: Array<{ op: string; text: string }>;
      summary: { insertedChars: number; deletedChars: number; unchangedChars: number };
    };
    unified: string;
  };
  assert.equal(pairDiff.mode, 'snapshots');
  assert.equal(pairDiff.changed, true);
  assert.equal(pairDiff.lineDiff.summary.deletedLines, 1);
  assert.equal(pairDiff.lineDiff.summary.insertedLines, 2);
  assert.equal(pairDiff.lineDiff.summary.unchangedLines, 2);
  assert.ok(pairDiff.unified.includes('-beta'));
  assert.ok(pairDiff.unified.includes('+BETA'));
  assert.ok(pairDiff.unified.includes('+delta'));
  assert.ok(pairDiff.charDiff.summary.insertedChars > 0);

  const unchangedDiff = JSON.parse((responses[3].result as { content: Array<{ text: string }> }).content[0].text) as {
    changed: boolean;
    lineDiff?: unknown;
    charDiff: { summary: { insertedChars: number; deletedChars: number; unchangedChars: number } };
  };
  assert.equal(unchangedDiff.changed, false);
  assert.equal(unchangedDiff.lineDiff, undefined);
  assert.equal(unchangedDiff.charDiff.summary.insertedChars, 0);
  assert.equal(unchangedDiff.charDiff.summary.deletedChars, 0);
  assert.equal(unchangedDiff.charDiff.summary.unchangedChars, 4);

  const roomBaselineDiff = JSON.parse((responses[7].result as { content: Array<{ text: string }> }).content[0].text) as {
    mode: string;
    roomId: string;
    changed: boolean;
    deltaBytes: number;
    lineDiff: { summary: { insertedLines: number; deletedLines: number; unchangedLines: number } };
    charDiff?: unknown;
  };
  assert.equal(roomBaselineDiff.mode, 'room_baseline_text');
  assert.equal(roomBaselineDiff.roomId, 'diff-room');
  assert.equal(roomBaselineDiff.changed, true);
  assert.ok(roomBaselineDiff.deltaBytes > 0);
  assert.equal(roomBaselineDiff.lineDiff.summary.insertedLines, 1);
  assert.equal(roomBaselineDiff.lineDiff.summary.deletedLines, 0);
  assert.equal(roomBaselineDiff.charDiff, undefined);

  assert.equal((responses[8].result as { isError?: boolean }).isError, true);
  assert.equal((responses[9].result as { isError?: boolean }).isError, true);

  // Interactive session to test baselineStateVectorHex & baselineStateVectorBase64 against live room state
  const child = spawn(process.execPath, [mcpEntry], { stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  let buf = '';
  child.stdout.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const msg = JSON.parse(line) as Record<string, unknown>;
        const cb = pending.get(msg.id as number);
        if (cb) {
          pending.delete(msg.id as number);
          cb(msg);
        }
      }
      nl = buf.indexOf('\n');
    }
  });
  const sendReq = (msg: Record<string, unknown>): Promise<Record<string, unknown>> =>
    new Promise((resolve) => {
      pending.set(msg.id as number, resolve);
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    });

  await sendReq({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  await sendReq({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'zorv_open_buffer', arguments: { roomId: 'sv-room', initialText: 'hello\nworld' } },
  });
  const inspectRes = await sendReq({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'zorv_inspect_document', arguments: { roomId: 'sv-room' } },
  });
  const inspectData = JSON.parse((inspectRes.result as { content: Array<{ text: string }> }).content[0].text) as {
    stateVector: { hex: string; base64: string };
  };

  await sendReq({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'zorv_apply_patch', arguments: { roomId: 'sv-room', index: 6, deleteLen: 5, insertText: 'zorv!' } },
  });

  const svHexDiffRes = await sendReq({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'zorv_diff',
      arguments: { roomId: 'sv-room', baselineStateVectorHex: inspectData.stateVector.hex },
    },
  });
  const svHexDiff = JSON.parse((svHexDiffRes.result as { content: Array<{ text: string }> }).content[0].text) as {
    mode: string;
    changed: boolean;
    deltaBytes: number;
    unified: string;
    charDiff: { summary: { insertedChars: number; deletedChars: number } };
  };
  assert.equal(svHexDiff.mode, 'room_state_vector');
  assert.equal(svHexDiff.changed, true);
  assert.ok(svHexDiff.deltaBytes > 0);
  assert.ok(svHexDiff.unified.includes('-world'));
  assert.ok(svHexDiff.unified.includes('+zorv!'));
  assert.ok(svHexDiff.charDiff.summary.deletedChars > 0);
  assert.ok(svHexDiff.charDiff.summary.insertedChars > 0);

  // Base64 variant should produce the same diff
  const svB64DiffRes = await sendReq({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: {
      name: 'zorv_diff',
      arguments: { roomId: 'sv-room', baselineStateVectorBase64: inspectData.stateVector.base64, granularity: 'line' },
    },
  });
  const svB64Diff = JSON.parse((svB64DiffRes.result as { content: Array<{ text: string }> }).content[0].text) as {
    changed: boolean;
    unified: string;
  };
  assert.equal(svB64Diff.changed, true);
  assert.equal(svB64Diff.unified, svHexDiff.unified);

  // Unknown baseline state vector fails closed
  const unknownSvRes = await sendReq({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: {
      name: 'zorv_diff',
      arguments: { roomId: 'sv-room', baselineStateVectorHex: 'deadbeef' },
    },
  });
  assert.equal((unknownSvRes.result as { isError?: boolean }).isError, true);

  await sendReq({
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'zorv_close_buffer', arguments: { roomId: 'sv-room' } },
  });
  child.stdin.end();
  await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
});

