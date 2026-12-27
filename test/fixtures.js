import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Deadline stays referenced even if the service under test uses unref() timers (Node 22).
// Check for a state change, never rerun the action under test.
export async function waitFor(check, timeoutMs = 3000, label = '条件', interval = 10) {
  let poll;
  let deadline;
  let stopped = false;
  try {
    return await new Promise((resolve, reject) => {
      deadline = setTimeout(() => reject(new Error(`等待超时：${label} (${timeoutMs}ms)`)), timeoutMs);
      async function inspect() {
        try {
          const value = await check();
          if (value) resolve(value);
          else if (!stopped) poll = setTimeout(inspect, interval);
        } catch (error) { reject(error); }
      }
      void inspect();
    });
  } finally {
    stopped = true;
    clearTimeout(poll);
    clearTimeout(deadline);
  }
}

export function tempDir(t, prefix = 'roost-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

// Keep the allocated socket bound. SSE responses may outlive the client under test.
export async function listenLoopback(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close((err) => err ? reject(err) : resolve());
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

// Only use in sequential cases. Node isolates files in their own processes.
export function fixedLocalTime(t, hour, minute, zone = 'Asia/Shanghai') {
  const saved = process.env.TZ;
  t.after(() => {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  });
  process.env.TZ = zone;
  const time = new Date(2026, 0, 1, hour, minute).getTime();
  return () => time;
}

export async function stopChild(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'close', { signal: AbortSignal.timeout(5000) });
  child.kill('SIGKILL');
  await closed;
}
