import { isMainThread } from 'node:worker_threads';

// No test code may run until the parent has attached this process to its job.
if (isMainThread && process.env.SUITE_GATE) {
  delete process.env.SUITE_GATE;
  let command = '';
  for await (const chunk of process.stdin) command += chunk;
  if (command !== 'pinned:run') throw Error('Test file was not assigned to a Windows job');
}
