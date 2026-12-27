import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function poll(check, interval, signal) {
  for (;;) {
    const value = await check();
    if (value) return value;
    await delay(interval, undefined, { signal });
  }
}

// Keep a referenced deadline even when check() hangs or only unref'd handles remain.
export async function waitFor(check, timeoutMs = 3000, label = '条件', interval = 10) {
  const controller = new AbortController();
  const { promise: deadline, reject } = Promise.withResolvers();
  const timeout = new Error(`等待超时：${label} (${timeoutMs}ms)`);
  const timer = setTimeout(reject, timeoutMs, timeout);
  try {
    return await Promise.race([poll(check, interval, controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export function tempDir(t, prefix = 'roost-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function closeServer(server) {
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  return closed;
}

// Keep the allocated socket bound. SSE responses may outlive the client under test.
export async function listenLoopback(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => closeServer(server));
  return `http://127.0.0.1:${server.address().port}`;
}

// Only use in sequential cases. Node isolates files in their own processes.
export function fixedLocalTime(t, hour, minute, zone = 'Asia/Shanghai') {
  const saved = process.env.TZ;
  if (saved === undefined) t.after(() => { delete process.env.TZ; });
  else t.after(() => { process.env.TZ = saved; });
  process.env.TZ = zone;
  const time = new Date(2026, 0, 1, hour, minute).getTime();
  return () => time;
}

export async function stopChild(child) {
  if (!child.pid) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'close', { signal: AbortSignal.timeout(5000) });
  child.kill('SIGKILL');
  await closed;
}
