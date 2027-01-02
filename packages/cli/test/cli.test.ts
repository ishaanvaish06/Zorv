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

function runCli(
  args: string[],
  options?: { cwd?: string },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: options?.cwd,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', rejectRun);
    child.on('close', (code) => {
      resolveRun({ code, stdout, stderr });
    });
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

    const delta = remoteDoc.insert(5, ' ro');
    const encDelta = await encryptPayload(key, delta, 0x02);
    const deltaFrame = new Uint8Array(1 + encDelta.byteLength);
    deltaFrame[0] = 0x02;
    deltaFrame.set(encDelta, 1);
    ws.send(deltaFrame);

    await waitFor(() => readFileSync(filePath, 'utf8') === 'hello ro', 'disk write in read-only mode');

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

test('--version and -v print package.json version and exit 0', async () => {
  const pkg = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as {
    version: string;
  };
  for (const flag of ['--version', '-v']) {
    const res = await runCli([flag]);
    assert.equal(res.code, 0);
    assert.equal(res.stdout.trim(), pkg.version);
    assert.equal(res.stderr, '');
  }
});

test('--help and -h print usage, options, and examples and exit 0', async () => {
  for (const flag of ['--help', '-h']) {
    const res = await runCli([flag]);
    assert.equal(res.code, 0);
    assert.equal(res.stderr, '');
    assert.match(res.stdout, /Usage: zorv <file>/);
    assert.ok(res.stdout.includes('export'));
    assert.ok(res.stdout.includes('--read-only'));
    assert.ok(res.stdout.includes('--format'));
    assert.match(res.stdout, /--url <web-url>/);
    assert.match(res.stdout, /--host <addr>/);
    assert.match(res.stdout, /--port <num>/);
    assert.match(res.stdout, /--relay <wss-url>/);
    assert.match(res.stdout, /--help/);
    assert.match(res.stdout, /--version/);
    assert.match(res.stdout, /Examples:/);
    assert.match(res.stdout, /zorv README\.md/);

    const fileHelp = await runCli(['notes.md', flag]);
    assert.equal(fileHelp.code, 0);
    assert.ok(fileHelp.stdout.includes('Examples:'));

    const exportHelp = await runCli(['export', flag]);
    assert.equal(exportHelp.code, 0);
    assert.ok(exportHelp.stdout.includes('zorv export'));
    assert.ok(exportHelp.stdout.includes('--out'));
  }
});

test('missing file, unknown option, and invalid option values exit 1 with usage on stderr', async () => {
  const missingFile = await runCli([]);
  assert.equal(missingFile.code, 1);
  assert.equal(missingFile.stdout, '');
  assert.match(missingFile.stderr, /Usage: zorv <file>/);

  const unknownFlag = await runCli(['--unknown']);
  assert.equal(unknownFlag.code, 1);
  assert.match(unknownFlag.stderr, /Unknown option "--unknown"/);

  const missingPortVal = await runCli(['notes.md', '--port']);
  assert.equal(missingPortVal.code, 1);
  assert.match(missingPortVal.stderr, /Missing value for --port/);

  const invalidPort = await runCli(['notes.md', '--port', 'abc']);
  assert.equal(invalidPort.code, 1);
  assert.match(invalidPort.stderr, /Invalid port "abc"/);
});

test('--help and --version work regardless of argument position', async () => {
  const pkg = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as {
    version: string;
  };

  const helpAfter = await runCli(['notes.md', '--port', '9000', '--help']);
  assert.equal(helpAfter.code, 0);
  assert.equal(helpAfter.stderr, '');
  assert.match(helpAfter.stdout, /Usage: zorv <file>/);

  const versionAfter = await runCli(['notes.md', '--port', '9000', '--version']);
  assert.equal(versionAfter.code, 0);
  assert.equal(versionAfter.stderr, '');
  assert.equal(versionAfter.stdout.trim(), pkg.version);
});

test('port validation rejects negative, decimal, malformed, and out-of-range ports and accepts 0 and 65535', async () => {
  for (const badPort of ['-1', '80.5', 'abc', '65536']) {
    const res = await runCli(['notes.md', '--port', badPort]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, new RegExp(`Invalid port "${badPort.replace('.', '\\.')}"`));
  }

  for (const validPort of ['0', '65535']) {
    const res = await runCli(['notes.md', '--port', validPort, '--unknown']);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /Unknown option "--unknown"/);
    assert.doesNotMatch(res.stderr, /Invalid port/);
  }
});

test('missing values for --url, --host, and --relay exit 1 with error on stderr', async () => {
  for (const flag of ['--url', '--host', '--relay']) {
    const res = await runCli(['notes.md', flag]);
    assert.equal(res.code, 1);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, new RegExp(`Missing value for ${flag}`));
  }
});

test('export -v and export --version print package.json version and exit 0', async () => {
  const pkg = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as {
    version: string;
  };
  for (const flag of ['-v', '--version']) {
    const res = await runCli(['export', flag]);
    assert.equal(res.code, 0);
    assert.equal(res.stdout.trim(), pkg.version);
    assert.equal(res.stderr, '');
  }
});

test('export treats -v and ./-v as --out operands and other value options do not trigger version', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zorv-cli-export-dashv-'));
  const srcPath = join(dir, 'source.md');
  writeFileSync(srcPath, 'dash-v export content', 'utf8');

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

    const resBare = await runCli(['export', shareUrl, '--out', '-v', '--format', 'json'], { cwd: dir });
    assert.equal(resBare.code, 0);
    assert.equal(readFileSync(join(dir, '-v'), 'utf8'), 'dash-v export content');
    const bareSummary = JSON.parse(resBare.stdout.trim()) as { status: string; bytes: number };
    assert.equal(bareSummary.status, 'exported');
    assert.equal(bareSummary.bytes, 21);

    rmSync(join(dir, '-v'));

    const resRel = await runCli(['export', shareUrl, '--out', './-v', '--format', 'json'], { cwd: dir });
    assert.equal(resRel.code, 0);
    assert.equal(readFileSync(join(dir, '-v'), 'utf8'), 'dash-v export content');
    const relSummary = JSON.parse(resRel.stdout.trim()) as { status: string; bytes: number };
    assert.equal(relSummary.status, 'exported');
    assert.equal(relSummary.bytes, 21);

    const badExportFormat = await runCli(['export', shareUrl, '--format', '-v', '--out', join(dir, 'out.md')]);
    assert.equal(badExportFormat.code, 1);
    assert.match(badExportFormat.stderr, /Invalid --format value: -v/);

    const rootUrlOperand = await runCli(['--url', '-v']);
    assert.equal(rootUrlOperand.code, 1);
    assert.equal(rootUrlOperand.stdout, '');
    assert.match(rootUrlOperand.stderr, /Usage: zorv <file>/);
  } finally {
    const exited = new Promise<void>((r) => serverChild.once('exit', () => r()));
    serverChild.kill('SIGTERM');
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
});
