import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { webcrypto } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZorvDoc } from '@zorv/core';
import { WebSocket } from 'ws';

const __dirname = dirname(fileURLToPath(import.meta.url));
const cliEntry = resolve(__dirname, '../dist/bin.js');

async function encryptPayload(
  key: webcrypto.CryptoKey,
  plaintext: Uint8Array,
  tag: number,
): Promise<Uint8Array> {
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const aad = new Uint8Array([tag]);
  const ct = new Uint8Array(
    await webcrypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad.buffer },
      key,
      plaintext.slice().buffer,
    ),
  );
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(iv, 0);
  out.set(ct, 12);
  return out;
}

async function decryptPayload(
  key: webcrypto.CryptoKey,
  enc: Uint8Array,
  tag: number,
): Promise<Uint8Array | null> {
  try {
    const aad = new Uint8Array([tag]);
    const plain = await webcrypto.subtle.decrypt(
      { name: 'AES-GCM', iv: enc.subarray(0, 12), additionalData: aad.buffer },
      key,
      enc.subarray(12).slice().buffer,
    );
    return new Uint8Array(plain);
  } catch {
    return null;
  }
}

function waitFor(cond: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  return new Promise<void>((resolveWait, rejectWait) => {
    const deadline = Date.now() + timeoutMs;
    const iv = setInterval(() => {
      if (cond()) {
        clearInterval(iv);
        resolveWait();
      } else if (Date.now() > deadline) {
        clearInterval(iv);
        rejectWait(new Error(`Timed out waiting for: ${label}`));
      }
    }, 20);
  });
}

async function captureBanner(
  extraArgs: string[],
  envOverrides: Record<string, string | undefined> = {},
): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'zorv-cli-color-test-'));
  const filePath = join(dir, 'notes.md');
  writeFileSync(filePath, 'hello', 'utf8');
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  const child = spawn(process.execPath, [cliEntry, filePath, '--port', '0', ...extraArgs], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });

  try {
    return await new Promise<string>((resolveOut, rejectOut) => {
      let stdout = '';
      const timer = setTimeout(() => rejectOut(new Error(`CLI timed out. Output: ${stdout}`)), 5000);
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        if (/http:\/\/localhost:\d+\/\?room=[^\s]+#key=[^\s]+/.test(stdout)) {
          clearTimeout(timer);
          resolveOut(stdout);
        }
      });
    });
  } finally {
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    child.kill('SIGTERM');
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('cli disables ANSI output with --no-color and NO_COLOR', async () => {
  const byFlag = await captureBanner(['--no-color'], { NO_COLOR: undefined });
  assert.ok(byFlag.includes('Shareable E2EE Room URL'));
  assert.ok(!byFlag.includes('\x1b['));

  const byEnv = await captureBanner([], { NO_COLOR: '1' });
  assert.ok(!byEnv.includes('\x1b['));

  const colored = await captureBanner([], { NO_COLOR: undefined });
  assert.ok(colored.includes('\x1b['));

  const emptyEnv = await captureBanner([], { NO_COLOR: '' });
  assert.ok(emptyEnv.includes('\x1b['));
});

test('cli loads file, syncs E2EE binary frames, writes back to disk, and watches local edits without echo loop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zorv-cli-test-'));
  const filePath = join(dir, 'notes.md');
  writeFileSync(filePath, 'hello', 'utf8');
  const port = 30000 + Math.floor(Math.random() * 10000);

  const child = spawn(process.execPath, [cliEntry, filePath, '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    const shareUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      let stdout = '';
      const timer = setTimeout(() => rejectUrl(new Error(`CLI timed out. Output: ${stdout}`)), 5000);
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        const match = stdout.match(/http:\/\/localhost:\d+\/\?room=[^\s]+#key=[A-Za-z0-9_-]+/);
        if (match) {
          clearTimeout(timer);
          resolveUrl(match[0]);
        }
      });
    });

    const parsed = new URL(shareUrl);
    const wsUrl = parsed.searchParams.get('ws')!;
    const keyB64 = new URLSearchParams(parsed.hash.slice(1)).get('key')!;
    const rawKey = Buffer.from(keyB64, 'base64url');
    const key = await webcrypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);

    const remoteDoc = await ZorvDoc.create(2n);
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';

    const receivedTexts: string[] = [];
    ws.on('message', async (raw) => {
      const frame = new Uint8Array(raw as ArrayBuffer);
      const tag = frame[0];
      const plain = await decryptPayload(key, frame.subarray(1), tag);
      if (!plain) return;
      if (tag === 0x01) {
        const svEnc = await encryptPayload(key, remoteDoc.getStateVector(), 0x01);
        const svFrame = new Uint8Array(1 + svEnc.byteLength);
        svFrame[0] = 0x01;
        svFrame.set(svEnc, 1);
        ws.send(svFrame);
      } else if (tag === 0x02) {
        remoteDoc.applyDelta(plain);
        receivedTexts.push(remoteDoc.getText());
      }
    });

    await waitFor(() => remoteDoc.getText() === 'hello', 'initial sync');

    const delta = remoteDoc.insert(5, ' cli');
    const encDelta = await encryptPayload(key, delta, 0x02);
    const deltaFrame = new Uint8Array(1 + encDelta.byteLength);
    deltaFrame[0] = 0x02;
    deltaFrame.set(encDelta, 1);
    ws.send(deltaFrame);

    await waitFor(() => readFileSync(filePath, 'utf8') === 'hello cli', 'disk write');

    writeFileSync(filePath, 'hello cli!', 'utf8');

    await waitFor(() => remoteDoc.getText() === 'hello cli!', 'local edit sync');

    await new Promise((r) => setTimeout(r, 150));
    assert.equal(readFileSync(filePath, 'utf8'), 'hello cli!');
    assert.ok(receivedTexts.includes('hello cli!'));

    ws.close();
    remoteDoc.destroy();
  } finally {
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    child.kill('SIGTERM');
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli --read-only receives remote updates and writes to disk without broadcasting local edits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zorv-cli-readonly-'));
  const filePath = join(dir, 'notes.md');
  writeFileSync(filePath, 'hello', 'utf8');
  const port = 40000 + Math.floor(Math.random() * 10000);

  const child = spawn(process.execPath, [cliEntry, filePath, '--port', String(port), '--read-only'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    const shareUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      let stdout = '';
      const timer = setTimeout(() => rejectUrl(new Error(`CLI timed out. Output: ${stdout}`)), 5000);
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        const match = stdout.match(/http:\/\/localhost:\d+\/\?room=[^\s]+#key=[A-Za-z0-9_-]+/);
        if (match) {
          clearTimeout(timer);
          resolveUrl(match[0]);
        }
      });
    });

    const parsed = new URL(shareUrl);
    const wsUrl = parsed.searchParams.get('ws')!;
    const keyB64 = new URLSearchParams(parsed.hash.slice(1)).get('key')!;
    const rawKey = Buffer.from(keyB64, 'base64url');
    const key = await webcrypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);

    const remoteDoc = await ZorvDoc.create(2n);
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';

    const receivedTexts: string[] = [];
    ws.on('message', async (raw) => {
      const frame = new Uint8Array(raw as ArrayBuffer);
      const tag = frame[0];
      const plain = await decryptPayload(key, frame.subarray(1), tag);
      if (!plain) return;
      if (tag === 0x01) {
        const svEnc = await encryptPayload(key, remoteDoc.getStateVector(), 0x01);
        const svFrame = new Uint8Array(1 + svEnc.byteLength);
        svFrame[0] = 0x01;
        svFrame.set(svEnc, 1);
        ws.send(svFrame);
      } else if (tag === 0x02) {
        remoteDoc.applyDelta(plain);
        receivedTexts.push(remoteDoc.getText());
      }
    });

    await waitFor(() => remoteDoc.getText() === 'hello', 'initial sync');

    // Remote edit must still propagate to local disk
    const delta = remoteDoc.insert(5, ' ro');
    const encDelta = await encryptPayload(key, delta, 0x02);
    const deltaFrame = new Uint8Array(1 + encDelta.byteLength);
    deltaFrame[0] = 0x02;
    deltaFrame.set(encDelta, 1);
    ws.send(deltaFrame);

    await waitFor(() => readFileSync(filePath, 'utf8') === 'hello ro', 'disk write in read-only mode');

    // Local disk edit must NOT be broadcast back to remote peers
    const countBeforeLocalEdit = receivedTexts.length;
    writeFileSync(filePath, 'hello ro local-change', 'utf8');
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(remoteDoc.getText(), 'hello ro');
    assert.equal(receivedTexts.length, countBeforeLocalEdit);

    ws.close();
    remoteDoc.destroy();
  } finally {
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    child.kill('SIGTERM');
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli --format json emits structured JSON startup payload and rejects invalid format', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zorv-cli-json-'));
  const filePath = join(dir, 'notes.md');
  writeFileSync(filePath, 'hello', 'utf8');

  const child = spawn(process.execPath, [cliEntry, filePath, '--port', '0', '--read-only', '--format', 'json'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    const payload = await new Promise<Record<string, unknown>>((resolveJson, rejectJson) => {
      let stdout = '';
      const timer = setTimeout(() => rejectJson(new Error(`CLI timed out. Output: ${stdout}`)), 5000);
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        const line = stdout.trim().split(/\r?\n/)[0];
        if (line?.startsWith('{') && line.endsWith('}')) {
          clearTimeout(timer);
          resolveJson(JSON.parse(line) as Record<string, unknown>);
        }
      });
    });

    assert.equal(payload.status, 'listening');
    assert.equal(payload.readOnly, true);
    assert.equal(typeof payload.roomId, 'string');
    assert.equal(typeof payload.port, 'number');
    assert.ok(String(payload.wsUrl).startsWith('ws://localhost:'));
    assert.ok(String(payload.shareUrl).includes('#key='));
  } finally {
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    child.kill('SIGTERM');
    await exited;
  }

  const badChild = spawn(process.execPath, [cliEntry, filePath, '--format', 'xml'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const badExit = await new Promise<number | null>((resolveExit) => {
    badChild.once('exit', (code) => resolveExit(code));
  });
  assert.equal(badExit, 1);

  rmSync(dir, { recursive: true, force: true });
});

test('cli prints help with --help and -h and exits 0', async () => {
  const runHelp = (args: string[]) =>
    new Promise<{ code: number | null; stdout: string }>((resolveRun, rejectRun) => {
      const child = spawn(process.execPath, [cliEntry, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.once('error', rejectRun);
      child.once('close', (code) => resolveRun({ code, stdout }));
    });

  for (const flag of ['--help', '-h']) {
    const root = await runHelp([flag]);
    assert.equal(root.code, 0);
    assert.ok(root.stdout.includes('Usage:'));
    assert.ok(root.stdout.includes('export'));
    assert.ok(root.stdout.includes('--read-only'));
    assert.ok(root.stdout.includes('--format'));
    assert.ok(root.stdout.includes('Examples:'));

    const fileHelp = await runHelp(['notes.md', flag]);
    assert.equal(fileHelp.code, 0);
    assert.ok(fileHelp.stdout.includes('Examples:'));

    const exportHelp = await runHelp(['export', flag]);
    assert.equal(exportHelp.code, 0);
    assert.ok(exportHelp.stdout.includes('zorv export'));
    assert.ok(exportHelp.stdout.includes('--out'));
  }
});

test('cli export subcommand connects to active room and writes document state to output file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zorv-cli-export-'));
  const srcPath = join(dir, 'source.md');
  const outPath = join(dir, 'dumped.md');
  writeFileSync(srcPath, 'hello export world', 'utf8');

  const serverChild = spawn(process.execPath, [cliEntry, srcPath, '--port', '0', '--format', 'json'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    const shareUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      let stdout = '';
      const timer = setTimeout(() => rejectUrl(new Error(`CLI timed out. Output: ${stdout}`)), 5000);
      serverChild.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        const line = stdout.trim().split(/\r?\n/)[0];
        if (line?.startsWith('{') && line.endsWith('}')) {
          clearTimeout(timer);
          const parsed = JSON.parse(line) as { shareUrl: string };
          resolveUrl(parsed.shareUrl);
        }
      });
    });

    const exportChild = spawn(
      process.execPath,
      [cliEntry, 'export', shareUrl, '--out', outPath, '--format', 'json'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let exportStdout = '';
    exportChild.stdout.on('data', (chunk: Buffer) => {
      exportStdout += chunk.toString('utf8');
    });
    const exportCode = await new Promise<number | null>((resolveCode) => {
      exportChild.once('exit', (code) => resolveCode(code));
    });

    assert.equal(exportCode, 0);
    assert.equal(readFileSync(outPath, 'utf8'), 'hello export world');
    const summary = JSON.parse(exportStdout.trim()) as { status: string; bytes: number };
    assert.equal(summary.status, 'exported');
    assert.equal(summary.bytes, 18);
  } finally {
    const exited = new Promise<void>((r) => serverChild.once('exit', () => r()));
    serverChild.kill('SIGTERM');
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
});
