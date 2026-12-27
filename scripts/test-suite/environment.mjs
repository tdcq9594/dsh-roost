import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const privateKey = /^(?:QQ|DSH|ROOST|OPENAI|DEEPSEEK|ANTHROPIC|CODEX_API|GITHUB_TOKEN|NODE_TEST|NPM_CONFIG_|.*_PROXY$)/i;
const location = /^(?:HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|TMP|TEMP|TMPDIR|XDG_.*_HOME|PSModuleAnalysisCachePath|SUITE_GATE|SUITE_RESULT)$/i;

function childEnvironment(root) {
  const dir = name => {
    const absolute = join(root, name);
    mkdirSync(absolute);
    return absolute;
  };
  const home = dir('home');
  const temp = dir('tmp');
  const cache = dir('cache');
  const entries = Object.entries(process.env).filter(([key]) => !privateKey.test(key) && !location.test(key));
  return {
    ...Object.fromEntries(entries),
    HOME: home, USERPROFILE: home, APPDATA: dir('app'), LOCALAPPDATA: dir('local'),
    TEMP: temp, TMP: temp, TMPDIR: temp, XDG_CACHE_HOME: cache,
    PSModuleAnalysisCachePath: join(cache, 'ModuleAnalysisCache'),
    DSH_ROOST_DEBOUNCER_OFFLINE: '1',
    ROOST_LAUNCHER_DIR: dir('launcher'), npm_config_cache: dir('npm'), npm_config_offline: 'true',
  };
}

// Node 22 on Windows can fail fs.cpSync inside the system profile's TEMP.
// Prefer a writable sibling outside the checkout. Read-only parents use OS temp.
function makeRoot(checkout) {
  if (process.platform === 'win32' && checkout) {
    try {
      return mkdtempSync(join(dirname(resolve(checkout)), '.d6-'));
    } catch (error) {
      if (!['EACCES', 'EPERM', 'EROFS'].includes(error.code)) throw error;
    }
  }
  return mkdtempSync(join(resolve(tmpdir()), 'd6-'));
}

export function sandbox(checkout) {
  const root = makeRoot(checkout);
  const dispose = () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  try {
    return { root, env: childEnvironment(root), dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
