#!/usr/bin/env node
import { webcrypto } from 'node:crypto';
import { existsSync, readFileSync, renameSync, watch, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZorvDoc } from '@zorv/core';
import { WebSocket, WebSocketServer } from 'ws';

type CryptoKey = webcrypto.CryptoKey;

const FRAME_STATE_VECTOR = 0x01;
const FRAME_DELTA = 0x02;
const FRAME_PRESENCE = 0x03;
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function computeMinimalDiff(
  prev: string,
  next: string,
): { from: number; to: number; insert: string } | null {
  if (prev === next) {
    return null;
  }
  let start = 0;
  const minLen = Math.min(prev.length, next.length);
  while (start < minLen && prev.charCodeAt(start) === next.charCodeAt(start)) {
    start += 1;
  }
  if (
    start > 0 &&
    ((start < prev.length && isLowSurrogate(prev.charCodeAt(start))) ||
      (start < next.length && isLowSurrogate(next.charCodeAt(start)))) &&
    isHighSurrogate(prev.charCodeAt(start - 1))
  ) {
    start -= 1;
  }
  let prevEnd = prev.length;
  let nextEnd = next.length;
  while (prevEnd > start && nextEnd > start && prev.charCodeAt(prevEnd - 1) === next.charCodeAt(nextEnd - 1)) {
    prevEnd -= 1;
    nextEnd -= 1;
  }
  if (
    (prevEnd > start && prevEnd < prev.length && isHighSurrogate(prev.charCodeAt(prevEnd - 1)) && isLowSurrogate(prev.charCodeAt(prevEnd))) ||
    (nextEnd > start && nextEnd < next.length && isHighSurrogate(next.charCodeAt(nextEnd - 1)) && isLowSurrogate(next.charCodeAt(nextEnd)))
  ) {
    prevEnd += 1;
    nextEnd += 1;
  }
  return {
    from: start,
    to: prevEnd,
    insert: next.slice(start, nextEnd),
  };
}

async function encryptPayload(key: CryptoKey, plaintext: Uint8Array, tag: number): Promise<Uint8Array> {
  const iv = webcrypto.getRandomValues(new Uint8Array(IV_BYTES));
  const aad = new Uint8Array([tag]);
  const ciphertext = new Uint8Array(
    await webcrypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad.buffer },
      key,
      plaintext.slice().buffer,
    ),
  );
  const out = new Uint8Array(IV_BYTES + ciphertext.byteLength);
  out.set(iv, 0);
  out.set(ciphertext, IV_BYTES);
  return out;
}

async function decryptPayload(key: CryptoKey, encrypted: Uint8Array, tag: number): Promise<Uint8Array | null> {
  if (encrypted.byteLength < IV_BYTES + GCM_TAG_BYTES) {
    return null;
  }
  const iv = encrypted.slice(0, IV_BYTES);
  const ciphertext = encrypted.slice(IV_BYTES);
  const aad = new Uint8Array([tag]);
  try {
    const plain = await webcrypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: aad.buffer },
      key,
      ciphertext.buffer,
    );
    return new Uint8Array(plain);
  } catch {
    return null;
  }
}

function rawDataToUint8Array(raw: Buffer | ArrayBuffer | Buffer[]): Uint8Array {
  if (Array.isArray(raw)) {
    return new Uint8Array(Buffer.concat(raw));
  }
  if (raw instanceof Buffer) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return new Uint8Array(raw);
}

function atomicWriteFile(filePath: string, content: string): void {
  const tmpPath = `${filePath}.zorv-${process.pid}-${Date.now()}.tmp`;
  writeFileSync(tmpPath, content, 'utf8');
  renameSync(tmpPath, filePath);
}

function encodeFrame(tag: number, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(1 + payload.byteLength);
  frame[0] = tag;
  frame.set(payload, 1);
  return frame;
}

type OutputFormat = 'text' | 'json';

const USAGE_LINE =
  'Usage: zorv <file> [--url <web-url>] [--host <addr>] [--port <num>] [--relay <wss-url>] [--no-color] [--read-only] [--format text|json]';

function getPackageVersion(): string {
  const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
  return pkg.version ?? '0.0.0';
}

function formatHelpText(): string {
  return [
    `zorv v${getPackageVersion()} — Zero-database local file P2P E2EE live sync`,
    '',
    'Usage: zorv <file> [options]',
    '       zorv export <share-url|ws-url> --out <file> [options]',
    '       zorv [--help | -h] [--version | -v]',
    '',
    'Commands:',
    '  export    Export the current document state from an active room',
    '',
    'Arguments:',
    '  <file>                  Local file to share and sync (created if missing)',
    '',
    'Options:',
    '  --url <web-url>         Base URL of the Zorv web app (default: http://localhost:5173)',
    '  --host <addr>           Interface address to bind (default: 127.0.0.1)',
    '  --port <num>            WebSocket port to bind, 0-65535 (default: 8080)',
    '  --relay <wss-url>       External WebSocket relay URL to embed in the share link',
    '  --no-color              Disable ANSI colors in terminal output',
    '  --read-only             Receive remote updates without broadcasting local edits',
    '  --format <text|json>    Output format (default: text)',
    '  -h, --help              Show this help message and exit',
    '  -v, --version           Show package version and exit',
    '',
    'Export options:',
    '  -o, --out <file>        Output file path (required)',
    '  --key <base64url-key>   Decryption key (read from share URL hash when omitted)',
    '  --timeout <ms>          Timeout in milliseconds (default: 5000)',
    '  --format <text|json>    Output format (default: text)',
    '',
    'Examples:',
    '  zorv README.md',
    '  zorv notes.md --port 9000',
    '  zorv notes.md --host 0.0.0.0 --port 8080 --read-only --format json',
    '  zorv notes.md --url https://zorv.example.com --relay wss://relay.example.com',
    '  zorv export "http://localhost:5173/?room=...&mode=ws-relay&ws=...#key=..." --out notes.md',
  ].join('\n');
}

const EXPORT_HELP_TEXT = `Usage:
  zorv export <share-url|ws-url> --out <file> [options]

Options:
  -o, --out <file>        Output file path (required)
  --key <base64url-key>   Decryption key (read from share URL hash when omitted)
  --timeout <ms>          Timeout in milliseconds (default: 5000)
  --format <text|json>    Output format (default: text)
  -h, --help              Show this help message and exit
  -v, --version           Show package version and exit

Examples:
  zorv export "http://localhost:5173/?room=...&mode=ws-relay&ws=...#key=..." --out notes.md
  zorv export ws://localhost:8080 --key <base64url-key> --out notes.md`;

// Keep in sync with the space-separated value options consumed by parseArgs() and parseExportArgs().
const ROOT_VALUE_FLAGS = new Set(['--url', '--host', '--port', '--relay', '--format']);
const EXPORT_VALUE_FLAGS = new Set(['--out', '-o', '--key', '--timeout', '--format']);

function isHelpFlag(arg: string): boolean {
  return arg === '--help' || arg === '-h';
}

function isVersionFlag(arg: string): boolean {
  return arg === '--version' || arg === '-v';
}

function hasStandaloneFlag(
  argv: string[],
  predicate: (arg: string) => boolean,
  valueFlags: ReadonlySet<string>,
): boolean {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      break;
    }
    if (predicate(arg)) {
      return true;
    }
    if (valueFlags.has(arg)) {
      i += 1;
    }
  }
  return false;
}

function failUsage(message?: string): never {
  if (message) {
    console.error(`Error: ${message}`);
  }
  console.error(USAGE_LINE);
  console.error('Run "zorv --help" for usage examples and options.');
  process.exit(1);
}

function parseArgs(argv: string[]): {
  filePath: string;
  baseUrl: string;
  host: string;
  port: number;
  relayUrl?: string;
  noColor: boolean;
  readOnly: boolean;
  format: OutputFormat;
} {
  let filePath = '';
  let baseUrl = 'http://localhost:5173';
  let host = '127.0.0.1';
  let port = 8080;
  let relayUrl: string | undefined;
  let noColor = false;
  let readOnly = false;
  let format: OutputFormat = 'text';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--url') {
      if (i + 1 >= argv.length) {
        failUsage('Missing value for --url');
      }
      baseUrl = argv[++i];
    } else if (arg === '--host') {
      if (i + 1 >= argv.length) {
        failUsage('Missing value for --host');
      }
      host = argv[++i];
    } else if (arg === '--port') {
      if (i + 1 >= argv.length) {
        failUsage('Missing value for --port');
      }
      const rawPort = argv[++i];
      const parsed = Number.parseInt(rawPort, 10);
      if (!/^\d+$/.test(rawPort) || !Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        failUsage(`Invalid port "${rawPort}". Expected an integer between 0 and 65535.`);
      }
      port = parsed;
    } else if (arg === '--relay') {
      if (i + 1 >= argv.length) {
        failUsage('Missing value for --relay');
      }
      relayUrl = argv[++i];
    } else if (arg === '--no-color') {
      noColor = true;
    } else if (arg === '--read-only') {
      readOnly = true;
    } else if (arg === '--format' || arg.startsWith('--format=')) {
      const value = arg.startsWith('--format=') ? arg.slice('--format='.length) : argv[++i];
      if (value !== 'text' && value !== 'json') {
        console.error(`Invalid --format value: ${value ?? '(missing)'}. Expected "text" or "json".`);
        process.exit(1);
      }
      format = value;
    } else if (arg.startsWith('-')) {
      failUsage(`Unknown option "${arg}"`);
    } else {
      filePath = arg;
    }
  }

  if (!filePath) {
    failUsage();
  }

  return {
    filePath: resolve(filePath),
    baseUrl: baseUrl.replace(/\/+$/, ''),
    host,
    port,
    relayUrl,
    noColor,
    readOnly,
    format,
  };
}

function parseExportArgs(argv: string[]): {
  wsUrl: string;
  keyB64: string;
  outPath: string;
  timeoutMs: number;
  format: OutputFormat;
} {
  let targetUrl = '';
  let outPath = '';
  let keyB64 = '';
  let timeoutMs = 5000;
  let format: OutputFormat = 'text';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if ((arg === '--out' || arg === '-o') && argv[i + 1]) {
      outPath = argv[++i];
    } else if (arg === '--key' && argv[i + 1]) {
      keyB64 = argv[++i];
    } else if (arg === '--timeout' && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i], 10);
      if (Number.isInteger(parsed) && parsed > 0) {
        timeoutMs = parsed;
      }
    } else if (arg === '--format' || arg.startsWith('--format=')) {
      const value = arg.startsWith('--format=') ? arg.slice('--format='.length) : argv[++i];
      if (value !== 'text' && value !== 'json') {
        console.error(`Invalid --format value: ${value ?? '(missing)'}. Expected "text" or "json".`);
        process.exit(1);
      }
      format = value;
    } else if (!arg.startsWith('-') && !targetUrl) {
      targetUrl = arg;
    }
  }

  let wsUrl = targetUrl;
  if (targetUrl.startsWith('http://') || targetUrl.startsWith('https://')) {
    const parsed = new URL(targetUrl);
    wsUrl = parsed.searchParams.get('ws') ?? '';
    if (!keyB64 && parsed.hash) {
      keyB64 = new URLSearchParams(parsed.hash.slice(1)).get('key') ?? '';
    }
  }

  if (!wsUrl || !keyB64 || !outPath) {
    console.error(
      'Usage: zorv export <share-url|ws-url> --out <file> [--key <base64url-key>] [--timeout <ms>] [--format text|json]',
    );
    process.exit(1);
  }

  return { wsUrl, keyB64, outPath: resolve(outPath), timeoutMs, format };
}

async function runExport(argv: string[]): Promise<void> {
  const { wsUrl, keyB64, outPath, timeoutMs, format } = parseExportArgs(argv);
  const rawKey = Buffer.from(keyB64, 'base64url');
  const roomKey = await webcrypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
  const doc = await ZorvDoc.create();

  await new Promise<void>((resolveExport, rejectExport) => {
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    let settled = false;

    const finish = (err?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      ws.terminate();
      if (err) {
        rejectExport(err);
      } else {
        resolveExport();
      }
    };

    const timer = setTimeout(() => {
      finish(new Error(`Timed out after ${timeoutMs}ms waiting for room state from ${wsUrl}`));
    }, timeoutMs);

    ws.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));

    ws.on('message', (raw, isBinary) => {
      if (!isBinary) {
        return;
      }
      void (async () => {
        try {
          const data = rawDataToUint8Array(raw as Buffer | ArrayBuffer | Buffer[]);
          if (data.byteLength === 0) {
            return;
          }
          const tag = data[0];
          const body = data.subarray(1);
          const plain = await decryptPayload(roomKey, body, tag);
          if (!plain) {
            return;
          }
          if (tag === FRAME_STATE_VECTOR) {
            const emptySv = doc.getStateVector();
            const encSv = await encryptPayload(roomKey, emptySv, FRAME_STATE_VECTOR);
            ws.send(encodeFrame(FRAME_STATE_VECTOR, encSv));
          } else if (tag === FRAME_DELTA) {
            doc.applyDelta(plain);
            const text = doc.getText();
            atomicWriteFile(outPath, text);
            if (format === 'json') {
              console.log(
                JSON.stringify({
                  status: 'exported',
                  outPath,
                  bytes: Buffer.byteLength(text, 'utf8'),
                }),
              );
            } else {
              console.log(`Exported ${Buffer.byteLength(text, 'utf8')} bytes to ${outPath}`);
            }
            finish();
          }
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      })();
    });
  });

  doc.destroy();
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === 'export') {
    const exportArgs = argv.slice(1);
    if (hasStandaloneFlag(exportArgs, isHelpFlag, EXPORT_VALUE_FLAGS)) {
      console.log(EXPORT_HELP_TEXT);
      return;
    }
    if (hasStandaloneFlag(exportArgs, isVersionFlag, EXPORT_VALUE_FLAGS)) {
      console.log(getPackageVersion());
      return;
    }
    await runExport(exportArgs);
    return;
  }
  if (hasStandaloneFlag(argv, isHelpFlag, ROOT_VALUE_FLAGS)) {
    console.log(formatHelpText());
    return;
  }
  if (hasStandaloneFlag(argv, isVersionFlag, ROOT_VALUE_FLAGS)) {
    console.log(getPackageVersion());
    return;
  }

  const { filePath, baseUrl, host, port, relayUrl, noColor, readOnly, format } = parseArgs(argv);
  const colorEnabled = !noColor && !process.env.NO_COLOR && format === 'text';
  const paint = (code: string, text: string): string => (colorEnabled ? `\x1b[${code}m${text}\x1b[0m` : text);

  if (!existsSync(filePath)) {
    writeFileSync(filePath, '', 'utf8');
  }

  const initialText = readFileSync(filePath, 'utf8');
  const doc = await ZorvDoc.create();
  if (initialText.length > 0) {
    doc.insert(0, initialText);
  }

  const roomBytes = webcrypto.getRandomValues(new Uint8Array(4));
  const roomId = `studio-${Buffer.from(roomBytes).toString('hex')}`;
  const roomKey = await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
    'encrypt',
    'decrypt',
  ]);
  const rawKey = new Uint8Array(await webcrypto.subtle.exportKey('raw', roomKey));
  const keyB64 = toBase64Url(rawKey);

  const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
  const wss = new WebSocketServer({ host, port, maxPayload: MAX_PAYLOAD_BYTES });
  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (err: Error) => rejectListen(err);
    wss.once('error', onError);
    wss.once('listening', () => {
      wss.off('error', onError);
      resolveListen();
    });
  });
  wss.on('error', (err) => {
    console.error('WebSocket server error:', err);
  });
  const actualPort = (wss.address() as { port: number }).port;
  const rawDisplayHost = host === '0.0.0.0' || host === '127.0.0.1' ? 'localhost' : host;
  const displayHost = rawDisplayHost.includes(':') ? `[${rawDisplayHost}]` : rawDisplayHost;
  const localWsUrl = `ws://${displayHost}:${actualPort}`;
  const effectiveWsUrl = relayUrl ?? localWsUrl;
  const wsParam = encodeURIComponent(effectiveWsUrl);
  const shareUrl = `${baseUrl}/?room=${roomId}&mode=ws-relay&ws=${wsParam}#key=${keyB64}`;

  let lastWrittenText = initialText;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  function broadcastFrame(frame: Uint8Array, exclude?: WebSocket): void {
    for (const client of wss.clients) {
      if (client !== exclude && client.readyState === WebSocket.OPEN) {
        client.send(frame);
      }
    }
  }

  async function syncFromDisk(): Promise<void> {
    if (readOnly) {
      return;
    }
    let diskText: string;
    try {
      diskText = readFileSync(filePath, 'utf8');
    } catch {
      return;
    }
    if (diskText === lastWrittenText) {
      return;
    }
    const currentDocText = doc.getText();
    const diff = computeMinimalDiff(currentDocText, diskText);
    if (!diff) {
      lastWrittenText = diskText;
      return;
    }

    const deltas: Uint8Array[] = [];
    if (diff.to > diff.from) {
      const delDelta = doc.delete(diff.from, diff.to - diff.from);
      if (delDelta.byteLength > 0) {
        deltas.push(delDelta);
      }
    }
    if (diff.insert.length > 0) {
      const insDelta = doc.insert(diff.from, diff.insert);
      if (insDelta.byteLength > 0) {
        deltas.push(insDelta);
      }
    }

    lastWrittenText = doc.getText();
    for (const delta of deltas) {
      const encrypted = await encryptPayload(roomKey, delta, FRAME_DELTA);
      broadcastFrame(encodeFrame(FRAME_DELTA, encrypted));
    }
  }

  wss.on('connection', (ws) => {
    void (async () => {
      try {
        const sv = doc.getStateVector();
        const encSv = await encryptPayload(roomKey, sv, FRAME_STATE_VECTOR);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(encodeFrame(FRAME_STATE_VECTOR, encSv));
        }
      } catch (err) {
        console.error('Failed to send initial state vector:', err);
      }
    })();

    ws.on('message', (raw, isBinary) => {
      if (!isBinary) {
        return;
      }
      void (async () => {
        try {
          const data = rawDataToUint8Array(raw);
          if (data.byteLength === 0) {
            return;
          }
          const tag = data[0];
          const body = data.subarray(1);

          if (tag === FRAME_STATE_VECTOR) {
            const plainSv = await decryptPayload(roomKey, body, FRAME_STATE_VECTOR);
            if (!plainSv) {
              return;
            }
            const delta = doc.encodeDelta(plainSv);
            if (delta.byteLength > 0) {
              const encrypted = await encryptPayload(roomKey, delta, FRAME_DELTA);
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(encodeFrame(FRAME_DELTA, encrypted));
              }
            }
            return;
          }

          if (tag === FRAME_PRESENCE) {
            const plainPresence = await decryptPayload(roomKey, body, FRAME_PRESENCE);
            if (!plainPresence) {
              return;
            }
            broadcastFrame(data, ws);
            return;
          }

          if (tag === FRAME_DELTA) {
            const plain = await decryptPayload(roomKey, body, FRAME_DELTA);
            if (!plain) {
              return;
            }
            if (!readOnly) {
              await syncFromDisk();
            }
            const integrated = doc.applyDelta(plain);
            if (integrated > 0) {
              const nextText = doc.getText();
              if (nextText !== lastWrittenText) {
                lastWrittenText = nextText;
                atomicWriteFile(filePath, nextText);
              }
              broadcastFrame(data, ws);
            }
          }
        } catch (err) {
          console.error('Error handling WebSocket message:', err);
        }
      })();
    });
  });

  const targetName = basename(filePath);
  const watcher = readOnly
    ? null
    : watch(dirname(filePath), (_eventType, filename) => {
        if (filename && filename.toString() !== targetName) {
          return;
        }
        if (debounceTimer !== null) {
          clearTimeout(debounceTimer);
        }
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          void syncFromDisk().catch((err) => {
            console.error('Failed to sync file changes:', err);
          });
        }, 80);
      });
  watcher?.on('error', (err) => {
    console.error('File watcher error:', err);
  });

  if (format === 'json') {
    console.log(
      JSON.stringify({
        status: 'listening',
        file: filePath,
        roomId,
        host,
        port: actualPort,
        wsUrl: localWsUrl,
        relayUrl: relayUrl ?? null,
        shareUrl,
        readOnly,
      }),
    );
  } else {
    console.log('');
    console.log(paint('1', `Zorv E2EE live sync active for ${basename(filePath)} (${filePath})`));
    if (readOnly) {
      console.log('Read-only mode enabled: remote updates write to disk, local edits are not broadcast.');
    }
    console.log(`WebSocket sync server listening on ${paint('36', `ws://${host}:${actualPort}`)}`);
    if (relayUrl) {
      console.log(`Remote relay URL: ${paint('36', relayUrl)}`);
    } else {
      console.log('For remote teammates, expose this port via Cloudflare Tunnel:');
      console.log(`  cloudflared tunnel --url http://localhost:${actualPort}`);
    }
    console.log('');
    console.log('Shareable E2EE Room URL (copy & open in any browser):');
    console.log(`  ${paint('36', shareUrl)}`);
    console.log('');
    console.log('Press Ctrl+C to stop.');
  }

  const shutdown = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    watcher?.close();
    wss.close();
    doc.destroy();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

void main();
