import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

export function killGroup(pid, kill = process.kill) {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw Error('Invalid process group');
  try {
    kill(-pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

function posixGroups() {
  return {
    options: { detached: true, stdio: ['ignore', 'inherit', 'inherit'] },
    args: [],
    attach: child => () => killGroup(child.pid),
    close() {},
  };
}

// Commands and acknowledgements are FIFO. A stuck helper loses its job handles
// on termination, so even a broken control pipe cannot hold the suite open.
function channel(helper) {
  const replies = createInterface({ input: helper.stdout })[Symbol.asyncIterator]();
  helper.stdin.on('error', () => helper.kill());
  async function exchange(line) {
    const timer = setTimeout(() => helper.kill(), 10000);
    try {
      if (line) helper.stdin.write(line + '\n');
      const { value } = await replies.next();
      if (value !== (line ? 'ok' : 'ready')) throw Error('Windows job helper unavailable or stopped');
    } finally {
      clearTimeout(timer);
    }
  }
  return exchange;
}

async function bindJob(child, id, exchange) {
  child.stdin.on('error', () => {}); // write callbacks report a closed gate
  await exchange(`pin ${id} ${child.pid}`);
  const close = () => exchange('close ' + id);
  try {
    // Verify the original pipe is live *after* pinning the handle. Never attach
    // or kill by a PID looked up later, even if the child exits unexpectedly.
    await promisify(child.stdin.write.bind(child.stdin))('pinned:');
    await exchange('attach ' + id);
    child.stdin.end('run');
    return close;
  } catch (error) {
    await close();
    throw error;
  }
}

async function startHelper(env) {
  const exe = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const script = readFileSync(new URL('./windows-jobs.ps1', import.meta.url), 'utf8');
  const helper = spawn(exe, ['-NoProfile', '-NonInteractive', '-Command', script], {
    cwd: env.TEMP, env, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(helper, 'close').catch(error => [error.message]);
  const exchange = channel(helper);
  try {
    await exchange();
  } catch (error) {
    helper.kill();
    throw error;
  }
  const close = async () => {
    helper.stdin.end();
    const timer = setTimeout(() => helper.kill(), 5000);
    const [code] = await closed;
    clearTimeout(timer);
    if (code !== 0) throw Error('Windows job helper failed: ' + code);
  };
  return { exchange, close };
}

async function windowsJobs(env) {
  const { exchange, close } = await startHelper(env);
  let next = 0;
  return {
    options: { windowsHide: true, stdio: ['pipe', 'inherit', 'inherit'] },
    args: ['--import', new URL('./windows-gate.mjs', import.meta.url).href],
    attach: child => bindJob(child, ++next, exchange),
    close,
  };
}

export function processTrees(env) {
  return process.platform === 'win32' ? windowsJobs(env) : posixGroups();
}
