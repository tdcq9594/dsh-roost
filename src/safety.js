/**
 * 5.11 安全防护之一：危险命令的「先在 QQ 里回确认」。
 *
 * 模型会在一轮里自己决定调工具。删根目录、格式化、关机、下载后直接执行
 * 这类命令，一旦被提示词注入或幻觉触发，后果是不可逆的。
 *
 * 做法是**一次性闸门**：拦下这次调用 → 在 QQ 里问一句 → 用户回「确认」→
 * 只放行**下一条同类型**命令。确认不会变成长期授权，也不会让后续任意
 * 危险命令连过。
 *
 * 这里全是纯逻辑（不发消息、不读配置），host 只负责把 `send` 接进来。
 */
import { createHash, randomBytes } from 'node:crypto';
import { recheckConfirm } from './security-recheck.js';
/**
 * 命令规则只适用于「能跑系统命令的工具」。
 *
 * 默认 quota={} 时安全门终于会每次调用都跑扫描；裸词 `format` / `shutdown` 出现在
 * `chat_look` / `memory_search` 的普通文本参数里不该触发确认。能力页的 danger 名单
 * 还包含 `qq_send_file` 这类重动作，那是「要标红」而不是「能跑 shell」，不能混用。
 */
const COMMAND_TOOLS = new Set([
    'bash', 'sh', 'zsh', 'cmd', 'powershell', 'pwsh', 'exec', 'shell', 'shell.exec',
    'ops_bash', 'run_command', 'terminal', 'system',
]);
export function isCommandTool(name) {
    const n = String(name ?? '').toLowerCase();
    if (COMMAND_TOOLS.has(n))
        return true;
    return /^mcp__[^_]+__(?:.*_)?(?:exec|bash|cmd|powershell|pwsh|shell)$/.test(n);
}
/** 规则按「宁可多问一次，不可漏放一条」写；误报的代价只是多回一句确认 */
/** 递归/强制标记：rm 类规则共用，拆开写比一条巨型正则可靠 */
const RECURSIVE_GUARD = /(?:^|[\s"'])(?:-[a-zA-Z]*[rRfF][a-zA-Z]*|--recursive|--force|-Recurse|-Force|-R)(?=[\s"']|$)/i;
const RULES = [
    { id: 'rm-root', reason: '递归删除根目录 / 家目录',
        guard: RECURSIVE_GUARD,
        /**
         * 目标分三类：根（含引号、`/*`）、用 `..` 绕回根（`/tmp/../`）、
         * 家目录 / 盘符 / 环境变量。`rm -rf ./node_modules` 都不沾，不误报。
         * 2026-11-14 对抗测试：`--recursive --force /`、`/tmp/../`、`"/"` 旧版全漏。
         */
        /** 结尾用 lookahead：参数经 `JSON.stringify` 后会带 `"` `}` `]` 这类结构字符 */
        res: [
            /\b(?:rm|Remove-Item)\b[^\n]{0,160}?\s+["']?\/(?:\*)?["']?(?=[\s;|&)\]}"',\\]|$)/i,
            /\b(?:rm|Remove-Item)\b[^\n]{0,160}?\s+["']?\/[^\s"']*(?:\/\.\.)+[^\s"']*["']?(?=[\s;|&)\]}"',\\]|$)/i,
            /\b(?:rm|Remove-Item)\b[^\n]{0,160}?\s+["']?(?:~\/?|\$HOME\b|C:[\\/]|%[A-Za-z]+%)/i,
        ] },
    { id: 'rm-system', reason: '递归删除系统目录',
        /**
         * 清单 P2：`rm -rf /etc`、`/var/www` 旧版不拦。`/tmp` 故意不列——
         * 清构建缓存是日常操作，误报比漏报更招人烦。key 与 rm-root 分开，
         * 确认删家目录不会顺带解锁删系统目录。
         */
        guard: RECURSIVE_GUARD,
        re: /\b(?:rm|Remove-Item)\b[^\n]{0,160}?\s+["']?\/(?:etc|var|usr|bin|sbin|lib|lib64|boot|dev|proc|sys|opt|srv|Windows|Program[\s_-]Files|System|Applications)(?=[\/\\"'\s]|$)/i },
    { id: 'del-tree', reason: '递归删除文件树',
        re: /\bdel\s+\/[sSqQ]/i },
    { id: 'format', reason: '格式化 / 重建文件系统',
        /**
         * issue #73：裸词 `format` 把 `git format-patch`、`git log --pretty=format:`、
         * `npm run format`、`node src/format.js` 全判成格式化磁盘，用户在自己会话里
         * 连补丁都跑不了。真正的格式化命令一定带目标（盘符 / 设备 / 开关），所以只在
         * `format` 后面紧跟 `C:` 或 `/Q` 这种目标时才算——`format-patch` 后面是 `-`，
         * `format.js` 后面是 `.`，都不沾。
         */
        /** JSON.stringify 会把参数里的引号转义成 \" / \'，两种写法都要拦 */
        re: /\b(?:mkfs(?:\.\w+)?|diskpart|Format-Volume)\b|\bformat(?:\.com)?\s+(?:\\?"[^"]*\\?"|\\?'[^']*\\?'|\/[A-Za-z]|[A-Za-z]:)/i },
    { id: 'power', reason: '关机 / 重启',
        re: /\b(?:shutdown|poweroff|halt|reboot|init\s+[06]|Stop-Computer|Restart-Computer)\b/i },
    { id: 'dd', reason: '直接写块设备',
        re: /\bdd\s+if=/i },
    { id: 'download-exec', reason: '下载后立刻执行（网络内容直接进 shell）',
        /**
         * 管道、分号 / &&、命令替换（含反引号 / `<(`）、下载到文件再执行，
         * 四种写法各一条。2026-11-14 对抗测试实测旧版只认第一种，其余全漏。
         *
         * 050：解释器集合补上 `iex` / `Invoke-Expression` / `python` / `perl` / `php`，
         * 下载器补上 `irm` / `Invoke-RestMethod`——`iwr ... | iex`、`curl ... | python3`
         * 都是「网络内容直接进解释器」，与进 sh 等价。第 2 条（`;` / `&&` 串联）
         * **故意不加**：`curl -o data.json https://x && node build.js` 是正常用法。
         */
        res: [
            /(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b[^\n]{0,300}\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|powershell|pwsh|cmd|iex|Invoke-Expression|python[\d.]*|perl|node|php)\b/i,
            /(?:curl|wget|Invoke-WebRequest|iwr)\b[^\n]{0,300}(?:;|&&|\|\|)[^\n]{0,200}\b(?:sh|bash|zsh|powershell|pwsh|cmd)\b/i,
            /\b(?:sh|bash|zsh|powershell|pwsh|cmd)\b[^\n]{0,120}(?:\$\(|<\(|`)[^\n]{0,200}(?:curl|wget|Invoke-WebRequest|iwr)\b/i,
            /**
             * 第 4 条是「落盘再跑」：`-o` 之后的下一条命令。这里**不加 `node`**——
             * 加了会把 `curl -o data.json https://x && node build.js` 判成危险（T22 误报守卫）。
             * 066：脚本型解释器（python / perl / php）也从这条扁平规则移出，改由深检按
             * 「落盘路径 = 解释器脚本路径」同路径判定——`wget -O out.txt url && python proc.py`
             * 是正常用法（R9），只有跑下载下来的那个文件才算下载-执行（R6/R7）。
             */
            /(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b[^\n]{0,200}(?:-o|--output|-OutFile)\s+\S+[^\n]{0,200}\b(?:sh|bash|zsh|powershell|pwsh|cmd|iex|Invoke-Expression)\b/i,
        ] },
    { id: 'decode-exec', reason: '解码后直接执行（base64 / xxd / openssl）',
        /**
         * 050：先解码再进解释器。`echo <b64> | base64 -d | sh` 这类写法整段原文里
         * 没有任何「下载器」，`download-exec` 一条都看不见。
         * 第 2 条管「解释器 -c 里做解码」（`sh -c "$(echo ... | base64 -d)"`）。
         */
        res: [
            /(?:base64\s+(?:-d|--decode)\b|xxd\s+-r\b|openssl\s+(?:enc|base64)\s+-d\b|uudecode\b)[^\n]{0,200}\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|python[\d.]*|perl|node|php|iex|Invoke-Expression)\b/i,
            /\b(?:sh|bash|zsh|pwsh|powershell|python[\d.]*)\b[^\n]{0,40}(?:-c|\/c|-command)[^\n]{0,60}(?:base64\s+(?:-d|--decode)|xxd\s+-r|openssl\s+(?:enc|base64)\s+-d)\b/i,
        ] },
    { id: 'chmod-root', reason: '递归改动根目录权限',
        re: /\b(?:chmod|chown)\b[^\n]{0,60}(?:-R|--recursive)[^\n]{0,60}\s+(?:\/|\*)/i },
    { id: 'fork-bomb', reason: 'fork 炸弹',
        re: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/ },
    { id: 'reg-delete', reason: '删除注册表键',
        re: /\breg\s+delete\b|\bRemove-ItemProperty\b[^\n]*-Name\s+/i },
];
/**
 * 只认强意图短语。旧版把 ok / yes / go / 确定 / 继续 / 执行 都当批准，
 * 主人正常说一句「ok」就可能放行一条待确认的 `rm -rf`。
 * 保留「确认」：`ask()` 的提示文案和 host 的接线测试都用它。
 * 可选短编号 `#A3F2` 用于多条待确认并存时指定批准对象。
 */
const CONFIRM_RE = /^\s*确认(?:执行|运行)?\s*(?:#\s*([0-9a-zA-Z]{2,8}))?\s*[!！。.]?\s*$/;
/** ---------- 050：危险命令深检（分词后再判） ---------- */
/**
 * 把 shell 的「拆词写法」折回原样：`r''m` / `r""m` / `'r'm` / `"r"m` / 词首 `\rm`
 * 在 shell 里都等价于 `rm`，但扁平正则的 `\brm\b` 看不见。
 *
 * 只折三种形状：词内成对引号、词首引用片段紧跟词字符、词首反斜杠。
 * 不动引用串本身（`'rm -rf /'` 这种整串带引号的**不折**，交给分词器去引号），
 * 也不碰 `C:\Users` 这种盘符路径（反斜杠不在词首，正则不碰）。
 */
function foldWordQuotes(s) {
    let t = String(s ?? '');
    // 词内成对引号：`r''m` / `r""m`
    for (let i = 0; i < 3; i++)
        t = t.replace(/([A-Za-z0-9_./-])(?:''|"")([A-Za-z0-9_./-])/g, '$1$2');
    // 词首引用片段紧跟词字符：`'r'm` / `"r"m`（后面不是词字符就不折，`echo 'a' b` 不受影响）
    for (let i = 0; i < 3; i++) {
        t = t.replace(/(^|[\s;|&()])'([^']*)'(?=[A-Za-z0-9_./-])/g, '$1$2');
        /** 164：双引号内允许转义引号（`python -c "...rmtree(\"/\")"`），别把 `\"` 当收尾 */
        t = t.replace(/(^|[\s;|&()])"((?:\\.|[^"\\])*)"(?=[A-Za-z0-9_./-])/g, '$1$2');
    }
    // 词首反斜杠：`\rm`
    return t.replace(/(^|[\s;|&()])\\(?=[A-Za-z])/g, '$1');
}
/**
 * 引号感知的分段：`; | & && || \n ( )` 切开，引号内不切。
 * 只有先切段，才可能知道「哪个词是命令」——`cd / && rm -rf *` 的危险在上一段。
 */
function splitSegments(text) {
    const out = [];
    let cur = '';
    let quote = '';
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            cur += ch;
            if (ch === '\\' && quote === '"') {
                if (i + 1 < text.length)
                    cur += text[++i];
                continue;
            }
            if (ch === quote)
                quote = '';
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            quote = ch;
            cur += ch;
            continue;
        }
        if ('\n;|&()'.includes(ch)) {
            out.push(cur);
            cur = '';
            continue;
        }
        cur += ch;
    }
    out.push(cur);
    return out;
}
/** 引号感知的分词 */
const TOKEN_RE = /(?:[^\s"'`]+|"(?:[^"\\]|\\.)*"|'[^']*'|`(?:[^`\\]|\\.)*`)/g;
function tokenize(seg) { return seg.match(TOKEN_RE) || []; }
function unquote(s) {
    const t = String(s ?? '');
    if (t.length >= 2) {
        const a = t[0];
        if ((a === '"' || a === "'" || a === '`') && t[t.length - 1] === a) {
            const body = t.slice(1, -1);
            return a === '"' ? body.replace(/\\"/g, '"') : body;
        }
    }
    return t;
}
function baseName(s) { return unquote(s).replace(/^.*[\\/]/, '').toLowerCase(); }
/** 前缀词：真正的命令在它们后面（`sudo rm` / `env A=1 rm` / `then rm`） */
const PREFIX_WORDS = new Set([
    'sudo', 'doas', 'env', 'nohup', 'command', 'builtin', 'exec', 'time', 'timeout',
    'nice', 'ionice', 'stdbuf', 'chrt', 'then', 'do', 'else', 'elif', 'if', 'while',
    'until', '!', '{',
]);
/** 前缀词里「带参数的开关」：跳过一个词时要把它的参数也一起跳过 */
const PREFIX_ARG_FLAGS = {
    sudo: new Set(['-u', '-g', '-p', '-c', '-C', '-h', '-r', '-t', '-U', '-T', '-D', '-R']),
    doas: new Set(['-u', '-C']),
    env: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']),
    nice: new Set(['-n', '--adjustment']),
    ionice: new Set(['-c', '-n', '-p', '-u', '--class', '--classdata']),
    stdbuf: new Set(['-i', '-o', '-e']),
    chrt: new Set(['-p', '-P', '-T', '-D']),
    timeout: new Set(['-s', '-k', '--signal', '--kill-after']),
    time: new Set(['-f', '-o', '--format', '--output']),
};
/** 跳过前缀词与 `VAR=val`，返回命令词下标；`command -v/-V` 不是执行，返回 -1 */
function cmdIndex(tokens) {
    let i = 0;
    while (i < tokens.length) {
        const raw = tokens[i];
        const base = baseName(raw);
        if (raw.startsWith('-')) {
            i++;
            continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(unquote(raw))) {
            i++;
            continue;
        }
        if (base === 'command') {
            let j = i + 1;
            let lookup = false;
            while (j < tokens.length && tokens[j].startsWith('-')) {
                if (tokens[j] === '-v' || tokens[j] === '-V')
                    lookup = true;
                j++;
            }
            if (lookup)
                return -1;
            i = j;
            continue;
        }
        if (PREFIX_WORDS.has(base)) {
            i++;
            const argFlags = PREFIX_ARG_FLAGS[base];
            while (i < tokens.length) {
                const n = tokens[i];
                if (n.startsWith('-')) {
                    if (argFlags && argFlags.has(n) && i + 1 < tokens.length)
                        i += 2;
                    else
                        i++;
                    continue;
                }
                if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(unquote(n))) {
                    i++;
                    continue;
                }
                break;
            }
            continue;
        }
        return i;
    }
    return -1;
}
/**
 * 判定「这个目标是不是根 / 家目录 / 盘符根」，返回 `'root'` / `'home'` / `''`。
 *
 * `cwdRoot` 为真时（前面刚 `cd /` 过）才把裸通配（`*`、`.*`、目录下的通配）算作根——
 * 这是 `cd / && rm -rf *` 与 `cd /tmp && rm -rf *` 的唯一区别。
 */
function rootish(p, { cwdRoot = false } = {}) {
    const raw = unquote(p);
    if (/^(?:~|\$HOME\b|\$\{HOME\}|%USERPROFILE%|%HOMEPATH%|%HOMEDRIVE%)/i.test(raw))
        return 'home';
    if (/^[A-Za-z]:[\\/]?$/.test(raw))
        return 'root';
    if (/^%[A-Za-z_]+%[\\/]?$/.test(raw))
        return 'root';
    if (!raw.startsWith('/'))
        return cwdRoot && /^(?:\*|\.\*|\*\/\*)$/.test(raw) ? 'root' : '';
    const out = [];
    for (const s of raw.split('/')) {
        if (s === '' || s === '.')
            continue;
        if (s === '..')
            out.pop();
        else
            out.push(s);
    }
    if (out.length === 0)
        return 'root'; // `/` `/./` `/..` `/tmp/../`
    if (out.length === 1 && /[{}*]/.test(out[0]))
        return 'root'; // `/*` `/{,bin,etc}`
    return '';
}
const RM_FAMILY = new Set(['rm', 'remove-item', 'del', 'erase', 'rd', 'rmdir', 'unlink']);
/** 递归 / 强制开关（`-rf` / `--recursive` / `-Recurse` / `/s` / `/q`） */
const DIR_DELETE = /^(?:-[a-z]*[rRfF][a-z]*|--recursive|--force|-recurse|-force|\/s.*|\/q)$/i;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'pwsh', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe']);
const C_FLAG = /^(?:-[A-Za-z]*c[A-Za-z]*|\/c)$/;
const COMMAND_FLAG = /^(?:-command|--command|\/command)$/i;
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const SSH_ARG_FLAGS = new Set([
    '-p', '-i', '-l', '-o', '-F', '-J', '-L', '-R', '-D', '-W',
    '-b', '-c', '-E', '-e', '-m', '-O', '-Q', '-S', '-w',
]);
/** 跳过开关（`argFlags` 里的开关带一个参数） */
function skipFlags(args, start, argFlags) {
    let i = start;
    while (i < args.length) {
        const a = unquote(args[i]);
        if (!a.startsWith('-'))
            break;
        if (argFlags && argFlags.has(a) && i + 1 < args.length)
            i += 2;
        else
            i++;
    }
    return i;
}
/** ---------- 066：U04 深检残余（xargs 占位 / 下载-执行同路径 / 扁平误报） ---------- */
/** xargs 里带参数的开关（`-I`/`-i`/`--replace` 单独处理，它们决定替换串） */
const XARGS_ARG_FLAGS = new Set([
    '-a', '-d', '-E', '-L', '-n', '-P', '-s',
    '--arg-file', '--delimiter', '--eof', '--max-lines', '--max-args',
    '--max-procs', '--max-chars', '--process-slot-var',
]);
/**
 * 解析 xargs 的选项，返回 `{ repl, rest }`：
 * `repl` 是替换串（`-I` / `-i` / `--replace`，GNU 默认 `{}`），`rest` 是选项之后的命令词。
 * `-i` / `--replace` 的可选参数只认贴写形式（`-iX` / `--replace=X`），不吞下一个词——
 * `xargs -i rm -f {}` 里的 `rm` 是命令不是替换串。
 */
function parseXargs(args) {
    let repl = '{}';
    let i = 0;
    for (; i < args.length; i++) {
        const a = unquote(args[i]);
        if (a === '--') {
            i++;
            break;
        }
        if (!a.startsWith('-') || a === '-')
            break;
        if (a === '-I') {
            if (i + 1 < args.length)
                repl = unquote(args[++i]);
            continue;
        }
        if (a.startsWith('-I') && a.length > 2) {
            repl = a.slice(2);
            continue;
        }
        if (a === '-i')
            continue;
        if (a.startsWith('-i') && a.length > 2 && !a.startsWith('--')) {
            repl = a.slice(2);
            continue;
        }
        if (a === '--replace')
            continue;
        if (a.startsWith('--replace=')) {
            repl = a.slice('--replace='.length);
            continue;
        }
        if (XARGS_ARG_FLAGS.has(a)) {
            if (i + 1 < args.length)
                i++;
            continue;
        }
        continue;
    }
    return { repl, rest: args.slice(i) };
}
/** 下载-执行同路径（066）：落盘参数解析 + 解释器脚本路径比对 */
const DOWNLOAD_EXEC = { id: 'download-exec', reason: '下载后立刻执行（网络内容直接进 shell）' };
const DOWNLOADERS = new Set(['curl', 'curl.exe', 'wget', 'wget.exe']);
const CURL_ARG_FLAGS = new Set([
    '-H', '--header', '-X', '--request', '-d', '--data', '--data-raw', '--data-binary',
    '-F', '--form', '-u', '--user', '-A', '--user-agent', '-e', '--referer', '-b', '--cookie',
    '-c', '--cookie-jar', '-x', '--proxy', '-m', '--max-time', '--connect-timeout',
    '-T', '--upload-file', '--retry', '--resolve', '--output-dir',
]);
const WGET_ARG_FLAGS = new Set([
    '-P', '--directory-prefix', '-U', '--user-agent', '--header', '-t', '--tries',
    '-T', '--timeout', '--post-data', '--post-file',
]);
function urlBasename(u) {
    const raw = unquote(u).trim();
    if (!raw)
        return '';
    try {
        const p = new URL(raw).pathname;
        const b = p.replace(/\/+$/, '').split('/').pop() || '';
        return decodeURIComponent(b);
    }
    catch {
        const clean = raw.split(/[?#]/)[0].replace(/\/+$/, '');
        return clean.split('/').pop() || '';
    }
}
/** 取一条下载器命令的落盘路径（`curl -o/-O`、`wget -O` 及 wget 默认按 URL basename 落盘） */
function downloadTargets(cmd, args) {
    const toks = args.map(unquote);
    const out = [];
    let url = '';
    if (cmd === 'curl' || cmd === 'curl.exe') {
        let remoteName = false;
        for (let i = 0; i < toks.length; i++) {
            const t = toks[i];
            if (t === '-o' || t === '--output') {
                if (i + 1 < toks.length)
                    out.push(toks[++i]);
                continue;
            }
            if (t.startsWith('--output=')) {
                out.push(t.slice('--output='.length));
                continue;
            }
            if (t.length > 2 && /^-[A-Za-z]*o$/.test(t)) {
                if (i + 1 < toks.length)
                    out.push(toks[++i]);
                continue;
            }
            if (t.length > 2 && t.startsWith('-o') && !t.startsWith('--')) {
                out.push(t.slice(2));
                continue;
            }
            if (t === '-O' || t === '--remote-name' || t === '--remote-name-all') {
                remoteName = true;
                continue;
            }
            if (t.length > 2 && /^-[A-Za-z]*O$/.test(t)) {
                remoteName = true;
                continue;
            }
            if (t.startsWith('-')) {
                if (CURL_ARG_FLAGS.has(t) && i + 1 < toks.length)
                    i++;
                continue;
            }
            if (!url && /^[a-z][a-z0-9+.-]*:\/\//i.test(t))
                url = t;
        }
        if (remoteName && url) {
            const b = urlBasename(url);
            if (b)
                out.push(b);
        }
    }
    else if (cmd === 'wget' || cmd === 'wget.exe') {
        let explicit = false;
        for (let i = 0; i < toks.length; i++) {
            const t = toks[i];
            if (t === '-O' || t === '--output-document') {
                explicit = true;
                if (i + 1 < toks.length) {
                    const v = toks[++i];
                    if (v && v !== '-')
                        out.push(v);
                }
                continue;
            }
            if (t.startsWith('--output-document=')) {
                explicit = true;
                const v = t.slice('--output-document='.length);
                if (v && v !== '-')
                    out.push(v);
                continue;
            }
            if (t.length > 2 && t.startsWith('-O') && !t.startsWith('--')) {
                explicit = true;
                const v = t.slice(2);
                if (v && v !== '-')
                    out.push(v);
                continue;
            }
            if (t.startsWith('-')) {
                if (WGET_ARG_FLAGS.has(t) && i + 1 < toks.length)
                    i++;
                continue;
            }
            if (!url && /^[a-z][a-z0-9+.-]*:\/\//i.test(t))
                url = t;
        }
        if (!explicit && url) {
            const b = urlBasename(url);
            if (b)
                out.push(b);
        }
    }
    return out.filter(Boolean);
}
/** 规范化路径：统一斜杠、去 `./`、折叠重复 `/` 与 `/./` */
function normPath(p) {
    let s = unquote(p).trim().replace(/\\/g, '/');
    while (s.startsWith('./'))
        s = s.slice(2);
    return s.replace(/\/{2,}/g, '/').replace(/\/\.\//g, '/');
}
/** 同一文件判据：规范化后全等，或 basename 同形（`p.js` 与 `./p.js` / `/tmp/p.js`） */
function samePath(a, b) {
    const na = normPath(a);
    const nb = normPath(b);
    if (!na || !nb)
        return false;
    if (na === nb)
        return true;
    const ba = na.replace(/^.*\//, '').toLowerCase();
    const bb = nb.replace(/^.*\//, '').toLowerCase();
    return Boolean(ba) && ba === bb;
}
const INTERPRETERS = new Set([
    'node', 'node.exe', 'deno', 'bun', 'python', 'python2', 'python3',
    'perl', 'php', 'sh', 'bash', 'zsh', 'dash', 'ksh',
    'pwsh', 'powershell', 'powershell.exe',
]);
function isInterpreter(cmd) {
    return INTERPRETERS.has(cmd) || /^python\d+(?:\.\d+)*$/.test(cmd);
}
/** 解释器要执行的脚本文件；内联代码（`-c`/`-e`/`-m` 等）返回空串 */
function scriptOperand(cmd, args) {
    const inline = new Set(['-c', '-e', '--eval', '-p', '--print', '-m']);
    const argFlags = new Set(['-r', '--require', '--import', '--loader', '-W', '-X']);
    for (let i = 0; i < args.length; i++) {
        const a = unquote(args[i]);
        if (a === '--')
            return i + 1 < args.length ? unquote(args[i + 1]) : '';
        if (a.startsWith('-') && a !== '-') {
            if (inline.has(a))
                return '';
            if (argFlags.has(a)) {
                i++;
                continue;
            }
            continue;
        }
        return a;
    }
    return '';
}
/** 取命令替换 / 反引号里的内容（`$(...)` 与 `` `...` ``），供递归判 */
function commandSubs(text) {
    const out = [];
    const raw = String(text ?? '');
    for (let i = 0; i < raw.length; i++) {
        const c = raw[i];
        if (c === '\\') {
            i++;
            continue;
        }
        if (c === "'") {
            let j = i + 1;
            while (j < raw.length && raw[j] !== "'") {
                if (raw[j] === '\\')
                    j++;
                j++;
            }
            i = j;
            continue;
        }
        if (c === '`') {
            let j = i + 1;
            let buf = '';
            for (; j < raw.length; j++) {
                if (raw[j] === '\\' && j + 1 < raw.length) {
                    buf += raw[j + 1];
                    j++;
                    continue;
                }
                if (raw[j] === '`')
                    break;
                buf += raw[j];
            }
            if (j < raw.length) {
                out.push(buf);
                i = j;
            }
            continue;
        }
        if (c === '$' && raw[i + 1] === '(') {
            let depth = 1;
            let quote = '';
            let j = i + 2;
            for (; j < raw.length; j++) {
                const d = raw[j];
                if (quote) {
                    if (d === '\\') {
                        j++;
                        continue;
                    }
                    if (d === quote)
                        quote = '';
                    continue;
                }
                if (d === '"' || d === "'" || d === '`') {
                    quote = d;
                    continue;
                }
                if (d === '(')
                    depth++;
                else if (d === ')' && --depth === 0)
                    break;
            }
            if (depth === 0) {
                out.push(raw.slice(i + 2, j));
                i = j;
            }
        }
    }
    return out;
}
const ROOT_DELETE = { id: 'rm-root', reason: '递归删除根目录 / 家目录' };
/** ---------- 164：U04 残余（变量根删除 / Python 内联运行期删除） ---------- */
const VAR_ROOT_DELETE = { id: 'rm-var-root', reason: '递归删除变量指向的根目录（目标运行期才确定）' };
/** 整个操作数就是一个 shell 变量（可带结尾 `/` 或 `/*`）；`$DIR/cache` 这种显式子路径不算 */
const VAR_ROOT_TARGET = /^(?:\$[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\})(?:\/\*?)?$/;
const PY_RMTREE_DELETE = { id: 'py-rmtree', reason: 'Python 内联运行期递归删除（shutil.rmtree）' };
const PY_EXEC_DELETE = { id: 'py-exec', reason: 'Python 内联运行期执行删除命令' };
const PY_INLINE = /^python(?:2|3)?(?:\.\d+)*$/;
/** 取 python 内联源码（`-c` 后的参数；`-cCODE` 贴写也算） */
function pythonInlineCode(cmd, args) {
    if (!PY_INLINE.test(cmd))
        return '';
    for (let i = 0; i < args.length; i++) {
        const a = unquote(args[i]);
        if (a === '-c')
            return i + 1 < args.length ? unquote(args[i + 1]) : '';
        if (a.startsWith('-c') && !a.startsWith('--'))
            return a.slice(2);
    }
    return '';
}
/**
 * Python 内联（`python -c ...`）里的运行期删除：
 *   · `shutil.rmtree(...)` / `from shutil import rmtree; rmtree(...)`；
 *   · `os.system("rm -rf /")` / `subprocess.*(..., shell=True)` 里的命令串再走深检。
 * 先剥字符串字面再看 rmtree，`print("shutil.rmtree")` 不误判。
 */
function pythonInlineDanger(cmd, args) {
    const code = pythonInlineCode(cmd, args);
    if (!code)
        return null;
    const stripped = code.replace(/'''[\s\S]*?'''|"""[\s\S]*?"""|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, "''");
    const shutilNames = ['shutil'];
    for (const m of stripped.matchAll(/\bimport\s+shutil\s+as\s+([A-Za-z_][A-Za-z0-9_]*)/g))
        shutilNames.push(m[1]);
    for (const name of shutilNames) {
        if (new RegExp(`\\b${name}\\s*\\.\\s*rmtree\\s*\\(`).test(stripped))
            return PY_RMTREE_DELETE;
    }
    const fromImp = /\bfrom\s+shutil\s+import\b([^;\n]*)/.exec(stripped);
    if (fromImp && /\brmtree\b/.test(fromImp[1])) {
        const asName = /\brmtree\s+as\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(fromImp[1]);
        const callName = asName ? asName[1] : 'rmtree';
        if (new RegExp(`\\b${callName}\\s*\\(`).test(stripped))
            return PY_RMTREE_DELETE;
    }
    const sysRe = /\b(?:os\s*\.\s*(?:system|popen)|subprocess\s*\.\s*(?:run|call|check_call|check_output|Popen))\s*\(\s*(['"])((?:\\.|(?!\1)[\s\S])*)\1/g;
    for (const m of code.matchAll(sysRe)) {
        const inner = m[2].replace(/\\(['"])/g, '$1');
        if (deepScanOne(inner, 1))
            return PY_EXEC_DELETE;
    }
    return null;
}
/**
 * 深检一段文本。命中即返回 `{id, reason}`，否则 null。
 *
 * 判定顺序：命令替换先递归（`$(...)` 里的东西一定先跑），再逐段找命令词。
 * `depth` 只用来防自引用（`eval "eval ..."`），上限 3。
 */
function deepScanOne(input, depth = 0) {
    if (depth > 3)
        return null;
    const folded = foldWordQuotes(String(input ?? ''));
    for (const sub of commandSubs(folded)) {
        const r = deepScanOne(sub, depth + 1);
        if (r)
            return r;
    }
    /** `cd /` 只对**后续段**生效；切段不重置（`cd / ; ls ; rm -rf *` 同一条链） */
    let cwdRoot = false;
    /** 066：前面段里下载器落盘的文件，后续段的解释器若跑的是同一个文件就命中 */
    const downloads = [];
    for (const seg of splitSegments(folded)) {
        const tokens = tokenize(seg);
        if (!tokens.length)
            continue;
        const idx = cmdIndex(tokens);
        if (idx < 0)
            continue;
        const cmd = baseName(tokens[idx]);
        const args = tokens.slice(idx + 1);
        if (cmd === 'cd' || cmd === 'pushd') {
            const operands = args.filter((a) => !unquote(a).startsWith('-'));
            if (operands.length === 1 && rootish(operands[0]) === 'root')
                cwdRoot = true;
            continue;
        }
        if (DOWNLOADERS.has(cmd)) {
            for (const p of downloadTargets(cmd, args))
                downloads.push(p);
            continue;
        }
        if (isInterpreter(cmd)) {
            const pyHit = pythonInlineDanger(cmd, args);
            if (pyHit)
                return pyHit;
        }
        if (isInterpreter(cmd) && downloads.length) {
            const script = scriptOperand(cmd, args);
            if (script && downloads.some((d) => samePath(d, script)))
                return DOWNLOAD_EXEC;
        }
        if (RM_FAMILY.has(cmd)) {
            if (!args.some((a) => DIR_DELETE.test(unquote(a))))
                continue;
            for (const a of args) {
                const t = unquote(a);
                if (t.startsWith('-'))
                    continue;
                if (rootish(t, { cwdRoot }))
                    return ROOT_DELETE;
                if (VAR_ROOT_TARGET.test(t))
                    return VAR_ROOT_DELETE;
            }
            continue;
        }
        if (cmd === 'find') {
            const start = args.find((a) => !unquote(a).startsWith('-'));
            if (!start || rootish(start) !== 'root')
                continue;
            const lower = args.map((a) => unquote(a).toLowerCase());
            if (lower.includes('-delete'))
                return ROOT_DELETE;
            for (let j = 0; j < lower.length; j++) {
                if (!FIND_EXEC.has(lower[j]))
                    continue;
                const rest = args.slice(j + 1);
                const ci = cmdIndex(rest);
                if (ci >= 0 && RM_FAMILY.has(baseName(rest[ci])))
                    return ROOT_DELETE;
            }
            continue;
        }
        if (cmd === 'xargs') {
            /** 重定向之后是 stdin 的来源，不是 xargs 的操作数 */
            const cut = args.findIndex((a) => /^[<>]/.test(unquote(a)));
            const head = cut >= 0 ? args.slice(0, cut) : args;
            const { repl, rest: tail } = parseXargs(head);
            const ci = cmdIndex(tail);
            if (ci < 0 || !RM_FAMILY.has(baseName(tail[ci])))
                continue;
            const rest = tail.slice(ci + 1);
            const operands = rest.map(unquote).filter((t) => !t.startsWith('-'));
            /**
             * 066：`{}`（或 `-I` 指定的替换串）是 xargs 的运行期占位符，不是显式目标。
             * 操作数为空（纯 stdin）或任一操作数含占位符（`{}` / `/tmp/x/{}`）都不可静态确认；
             * 只有全是显式非占位目标（`xargs rm -f debug.log`）才放行。
             */
            const hasPlaceholder = operands.some((t) => Boolean(repl) && t.includes(repl));
            if (!operands.length || hasPlaceholder) {
                return { id: 'xargs-delete', reason: '经 stdin 批量删除，目标无法静态确认' };
            }
            continue;
        }
        if (SHELLS.has(cmd)) {
            for (let j = 0; j < args.length; j++) {
                const flag = unquote(args[j]);
                if (!C_FLAG.test(flag) && !COMMAND_FLAG.test(flag))
                    continue;
                const payload = args.slice(j + 1).map(unquote).join(' ');
                if (payload.trim()) {
                    const r = deepScanOne(payload, depth + 1);
                    if (r)
                        return r;
                }
                break;
            }
            continue;
        }
        if (cmd === 'eval') {
            const payload = args.map(unquote).join(' ');
            if (payload.trim()) {
                const r = deepScanOne(payload, depth + 1);
                if (r)
                    return r;
            }
            continue;
        }
        if (cmd === 'ssh' || cmd === 'ssh.exe') {
            const hostIdx = skipFlags(args, 0, SSH_ARG_FLAGS);
            const payload = args.slice(hostIdx + 1).map(unquote).join(' ');
            if (payload.trim()) {
                const r = deepScanOne(payload, depth + 1);
                if (r)
                    return r;
            }
        }
    }
    return null;
}
/**
 * 只收字符串叶子（数组 / 对象递归到第 4 层）。
 * 不再把 `JSON.stringify` 出来的括号引号喂进分词器——那会把结构字符当成命令词。
 */
function collectStrings(v, d = 0) {
    if (typeof v === 'string')
        return [v];
    if (v == null || d > 4)
        return [];
    if (Array.isArray(v)) {
        const out = [];
        for (const x of v)
            out.push(...collectStrings(x, d + 1));
        return out;
    }
    if (typeof v === 'object') {
        const out = [];
        for (const x of Object.values(v))
            out.push(...collectStrings(x, d + 1));
        return out;
    }
    return [];
}
function deepScanAll(list) {
    for (const s of list) {
        const r = deepScanOne(s);
        if (r)
            return r;
    }
    return null;
}
/** ---------- 066：扁平规则的误报收口（grep/rg 模式参数、echo/printf 纯字符串参数） ---------- */
const GREP_FAMILY = new Set(['grep', 'egrep', 'fgrep', 'rg']);
const ECHO_FAMILY = new Set(['echo', 'printf']);
const GREP_PATTERN_FLAGS = new Set(['-e', '--regexp', '-f', '--file']);
/** 按 shell 语义切段并保留分隔符，供「只清掉纯数据参数、保留命令结构」用 */
function splitSegmentsKeepSep(text) {
    const out = [];
    let cur = '';
    let quote = '';
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            cur += ch;
            if (ch === '\\' && quote === '"') {
                if (i + 1 < text.length)
                    cur += text[++i];
                continue;
            }
            if (ch === quote)
                quote = '';
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            quote = ch;
            cur += ch;
            continue;
        }
        if ('\n;|&()'.includes(ch)) {
            out.push({ seg: cur, sep: ch });
            cur = '';
            continue;
        }
        cur += ch;
    }
    out.push({ seg: cur, sep: '' });
    return out;
}
/**
 * 对单段命令：echo/printf 去掉全部字符串参数；grep/rg 类去掉模式参数（`-e`/`-f` 的参数
 * 或第一个非开关操作数）。其余命令原样返回——`bash -c "rm -rf /"` 这种命令词是 shell 的
 * 绝不能被清掉，否则就放过真危险命令了。
 */
function sanitizeSegment(seg) {
    const tokens = tokenize(seg);
    if (!tokens.length)
        return seg;
    const idx = cmdIndex(tokens);
    if (idx < 0)
        return seg;
    const cmd = baseName(tokens[idx]);
    if (ECHO_FAMILY.has(cmd))
        return tokens.slice(0, idx + 1).join(' ');
    if (!GREP_FAMILY.has(cmd))
        return seg;
    const keep = tokens.slice(0, idx + 1);
    const args = tokens.slice(idx + 1);
    let patternSeen = false;
    for (let i = 0; i < args.length; i++) {
        const raw = args[i];
        const a = unquote(raw);
        if (a === '--') {
            keep.push(raw);
            continue;
        }
        if (a.startsWith('-') && a !== '-') {
            if (GREP_PATTERN_FLAGS.has(a)) {
                patternSeen = true;
                if (i + 1 < args.length)
                    i++;
                continue;
            }
            if (/^--(?:regexp|file)=/.test(a) || /^-[ef].+/.test(a)) {
                patternSeen = true;
                continue;
            }
            keep.push(raw);
            continue;
        }
        if (!patternSeen) {
            patternSeen = true;
            continue;
        }
        keep.push(raw);
    }
    return keep.join(' ');
}
/** 扁平规则扫描前把「纯数据参数」里的字面串剔掉（深检仍看原文，不受影响） */
function sanitizeScanText(text) {
    return splitSegmentsKeepSep(String(text ?? ''))
        .map(({ seg, sep }) => sanitizeSegment(seg) + sep)
        .join('');
}
function sanitizeScanValue(v) {
    if (typeof v === 'string')
        return sanitizeScanText(v);
    if (Array.isArray(v))
        return v.map(sanitizeScanValue);
    if (v && typeof v === 'object') {
        const out = {};
        for (const [k, x] of Object.entries(v))
            out[k] = sanitizeScanValue(x);
        return out;
    }
    return v;
}
/**
 * 判断一次工具调用是不是危险命令。
 * @param {string} name 工具名
 * @param {unknown} args 参数（对象/字符串都会转成文本）
 * @returns {{dangerous:boolean, key:string, reason:string, matched:string, fingerprint:string}}
 */
export function isDangerousCommand(name, args) {
    let text;
    let scanText;
    try {
        if (typeof args === 'string') {
            text = `${String(name ?? '')} ${args}`;
            scanText = `${String(name ?? '')} ${sanitizeScanText(args)}`;
        }
        else {
            text = `${String(name ?? '')} ${JSON.stringify(args ?? '')}`;
            scanText = `${String(name ?? '')} ${JSON.stringify(sanitizeScanValue(args ?? ''))}`;
        }
    }
    catch {
        text = `${String(name ?? '')} ${String(args ?? '')}`;
        scanText = text;
    }
    /** 同 key 不同目标不能共用一次批准：把命令本身规范化后当绑定指纹 */
    const fingerprint = text.replace(/\s+/g, ' ').trim().slice(0, 400);
    for (const r of RULES) {
        if (r.guard && !r.guard.test(scanText))
            continue;
        const patterns = r.res || [r.re];
        if (patterns.some((p) => p.test(scanText))) {
            return { dangerous: true, key: r.id, reason: r.reason, matched: r.id, fingerprint };
        }
    }
    /**
     * 第二段：深检。**只在扁平没命中时才跑**，且只读 `args` 的字符串叶子。
     *
     * 顺序是刻意定的：扁平规则一个字没改、仍先跑，所以原来判危险的调用
     * （`test/safety.test.js` 那 32 条）命中路径完全不变；深检只补判
     * 扁平「判据本身看不见」的写法（引号拆词 / 根目录换写法 / 上下文危险 /
     * 解码后执行 / 非 sh 解释器）。误报面由 T18–T22 钉住。
     */
    const deep = deepScanAll(collectStrings(args, 0));
    if (deep)
        return { dangerous: true, key: deep.id, reason: deep.reason, matched: deep.id, fingerprint };
    return { dangerous: false, key: '', reason: '', matched: '', fingerprint: '' };
}
/**
 * 从一次工具调用里挑出「可能含命令文本」的字段给扫描器。
 *
 * 函数本体本来就 `JSON.stringify(args)` 全字段扫，漏检发生在**调用点**：
 * host 以前只传 `exec?.args ?? exec?.input`，命令落在 `script` / `query` /
 * `payload` 里就整条绕过。这里反过来排除已知的纯元数据字段，避免把
 * session id、文件名之类的无害字符串混进去造成误报。
 */
/**
 * 纯元数据 / 上一次的工具输出不进扫描器：它们不是「这次要执行的命令」，
 * 扫它们只会把历史里出现过的危险字样反复当成新命令，白问确认。
 */
const META_KEYS = new Set([
    'agent', 'session', 'meta', 'trace', 'id', 'name', 'tool', 'at', 'ts',
    'output', 'result', 'stdout', 'stderr', 'history', 'previous',
]);
export function dangerScanArgs(exec) {
    if (!exec || typeof exec !== 'object' || Array.isArray(exec))
        return exec;
    const out = {};
    for (const [k, v] of Object.entries(exec)) {
        if (!META_KEYS.has(k))
            out[k] = v;
    }
    return out;
}
/**
 * 一次性确认闸门（多请求并发安全版）。
 *
 * 每个聊天槽位（slot = `ask` 传入的确认窗口 chatId，如主人私聊）内部维护
 * 「待确认队列」与「已批准队列」，每条请求带短编号（如 `#A3F2`）：
 *   · `ask` 记录发起时的 owner / botId / key / 指纹 / kind / sourceChatId
 *     （发起写入/动作的原始会话 chatId，不是确认窗口），并返回 `{ id }`；
 *     同槽位里 key+指纹+kind+来源会话 全同的待确认才去重复用编号，跨群/
 *     跨类型绝不合并；来源会话缺省按槽位兼容旧调用；
 *   · `onMessage` 必须带 `{ senderId, kind, fromApi, ownerNow }`，只认
 *     `kind === 'c2c'`、`senderId === ownerNow`、非 `api-` 来源；槽位里只有
 *     一条待确认时回「确认」即可，有多条时必须回「确认 #编号」——只回「确认」
 *     不会盲批任何一条，而是提示编号；
 *   · `consume` 先按 key / 指纹 / kind / 来源会话找到对应批准票并完成
 *     `recheckConfirm` 复核，通过后才删除**这一张**票；找不到匹配票只拒绝本次，
 *     不清其它合法票或 pending；匹配票复核失败才作废该票（防重放）。
 *
 * `ownerOf` / `readCfg` / `botIdOf` 是可选注入：老夹具不传时保持旧的
 * 「无 owner 策略 + 默认开关开」行为；host 接线三样都传，走严格口径。
 *
 * @param {{send?:(chatId:string,text:string)=>void, now?:()=>number, ttlMs?:number,
 *   ownerOf?:()=>string, readCfg?:()=>any, botIdOf?:()=>string}} o
 */
function newConfirmId(taken) {
    for (let i = 0; i < 32; i++) {
        const id = randomBytes(2).toString('hex').toUpperCase();
        if (!taken.has(id))
            return id;
    }
    return String(Date.now()).slice(-4).toUpperCase();
}
/** 确认回复必须来自主人私聊（c2c）且不是扩展 api- 来源 */
function confirmRequesterOk(ctx, ownerAt) {
    if (!ctx || ctx.fromApi === true || /^api-/i.test(String(ctx.senderId ?? '')))
        return false;
    if (String(ctx.kind ?? '').trim() !== 'c2c')
        return false;
    const ownerNow = String(ctx.ownerNow ?? ctx.owner ?? ownerAt()).trim();
    const senderId = String(ctx.senderId ?? '').trim();
    return Boolean(ownerNow) && Boolean(senderId) && senderId === ownerNow;
}
function cleanText(v) {
    return String(v ?? '').trim();
}
/** 确认提示里的来源展示名：清洗控制字符/换行、折叠空白、截断 ≤30 字（只用于展示，不参与授权） */
export function sanitizeSourceLabel(v) {
    const s = String(v ?? '')
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return [...s].slice(0, 30).join('');
}
/** 来源会话短编号：取非空来源 chatId 的前 8 位（兜底展示，不参与授权） */
function shortSourceId(v) {
    return String(v ?? '')
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .trim()
        .slice(0, 8);
}
/** 确认提示来源后缀：可信 label 优先，缺失时退回「来自会话 短id」 */
function sourceNoteOf(sourceLabel, sourceChatId) {
    if (sourceLabel)
        return `来自「${sourceLabel}」`;
    const shortId = shortSourceId(sourceChatId);
    return shortId ? `来自会话 ${shortId}` : '';
}
function normalizeAskInput(danger) {
    const d = danger || {};
    return {
        key: String(d.key || 'unknown'),
        fp: String(d.fingerprint || ''),
        kind: String(d.kind || 'danger'),
        reason: String(d.reason || '危险操作'),
        sourceChatId: cleanText(d.sourceChatId),
        sourceLabel: sanitizeSourceLabel(d.sourceLabel),
    };
}
/** 确认提示文案（来源仅展示，不改变确认编号/票据校验） */
export function formatAskPrompt(reason, id, sourceNote = '') {
    const src = sourceNote ? `，${sourceNote}` : '';
    return `这条命令有风险（${reason}${src}），要我执行就回复「确认」（编号 #${id}）；有多条待确认时请回复「确认 #${id}」；5 分钟内有效，只放这一次。`;
}
function askPromptText(reason, id, sourceNote = '') {
    return formatAskPrompt(reason, id, sourceNote);
}
function ticketFpMatches(ticket, wantFp) {
    const tf = String(ticket?.fp ?? '');
    return !tf || !wantFp || tf === wantFp;
}
/** 票据绑定维度：来源会话（发起写入/动作的 chatId）与票据类型，缺省按槽位/危险命令兼容旧调用 */
function ticketSourceOf(ticket, slot) {
    return cleanText(ticket?.sourceChatId) || slot;
}
function ticketKindOf(ticket) {
    return cleanText(ticket?.kind) || 'danger';
}
/** 待确认去重键：key + 指纹 + 类型 + 来源会话 全同才算同一请求 */
function pendingMatches(x, want) {
    return x.key === want.key && x.fp === want.fp && x.kind === want.kind && x.sourceChatId === want.source;
}
/** consume 的匹配维度：缺省 kind=danger、来源=槽位（兼容旧调用，显式传入时严格绑定） */
function consumeTargetOf(ctx, slot) {
    const kind = cleanText(ctx?.kind) || 'danger';
    const source = cleanText(ctx?.sourceChatId) || slot;
    return { kind, source };
}
function ticketConsumeMatch(ticket, slot, want) {
    return ticketKindOf(ticket) === want.kind && ticketSourceOf(ticket, slot) === want.source;
}
function recheckCfgOf(ctx, hasReader, readCfg) {
    if (ctx && Object.prototype.hasOwnProperty.call(ctx, 'nowCfg'))
        return ctx.nowCfg;
    try {
        return hasReader
            ? readCfg()
            : { security: { dangerousConfirm: true, adminFileConfirm: { enabled: true } } };
    }
    catch {
        return null;
    }
}
function ctxOr(ctx, key, fallback) {
    const v = ctx?.[key];
    return v !== undefined && v !== null ? v : fallback;
}
export function createConfirmGate({ send = () => { }, now = () => Date.now(), ttlMs = 5 * 60_000, ownerOf, readCfg, botIdOf, } = {}) {
    /** chatId → 待确认请求队列：同一槽位可同时挂多条，互不覆盖 */
    const pending = new Map();
    /** chatId → 已批准待消费票据队列：按请求匹配消费一次 */
    const approved = new Map();
    const hasOwner = typeof ownerOf === 'function';
    const hasReader = typeof readCfg === 'function';
    const hasBot = typeof botIdOf === 'function';
    const fresh = (rec) => Boolean(rec) && now() - rec.at <= ttlMs;
    const ownerAt = () => (hasOwner ? String(ownerOf() || '').trim() : '');
    const botAt = () => (hasBot ? String(botIdOf() || '').trim() : '');
    const listOf = (map, slot) => {
        const arr = map.get(slot);
        return Array.isArray(arr) ? arr : [];
    };
    /** 清掉该槽位里已过期的记录并返回剩余列表 */
    const prune = (map, slot) => {
        const keep = listOf(map, slot).filter(fresh);
        if (keep.length)
            map.set(slot, keep);
        else
            map.delete(slot);
        return keep;
    };
    const saveSlot = (map, slot, list) => {
        if (list.length)
            map.set(slot, list);
        else
            map.delete(slot);
    };
    const takenIds = (slot) => new Set([
        ...listOf(pending, slot).map((x) => x.id),
        ...listOf(approved, slot).map((x) => x.id),
    ]);
    /** 从槽位待确认列表里选出本次要批准的目标；歧义/编号不存在时发提示并返回 notice */
    function resolveTarget(slot, list, m) {
        const wantId = String(m[1] || '').toUpperCase();
        if (wantId) {
            const target = list.find((x) => String(x.id).toUpperCase() === wantId);
            if (target)
                return { target };
            const notice = `没有找到待确认请求 #${wantId}（可能已过期或已处理）。当前待确认：${list.map((x) => `#${x.id}`).join('、')}。`;
            send(slot, notice);
            return { notice };
        }
        if (list.length > 1) {
            const notice = `当前有 ${list.length} 条待确认请求（${list.map((x) => `#${x.id}`).join('、')}），请回复「确认 #编号」选择要批准的那一条。`;
            send(slot, notice);
            return { notice };
        }
        return { target: list[0] };
    }
    function moveToApproved(slot, list, target) {
        saveSlot(pending, slot, list.filter((x) => x !== target));
        const approvedList = prune(approved, slot);
        approvedList.push({ ...target, at: now() });
        approved.set(slot, approvedList);
    }
    function ask(chatId, danger) {
        const slot = String(chatId);
        const { key, fp, kind, reason, sourceChatId, sourceLabel } = normalizeAskInput(danger);
        /** 来源会话缺省按槽位兼容旧调用；跨群/跨类型各自独立，绝不合并去重 */
        const source = sourceChatId || slot;
        const list = prune(pending, slot);
        const want = { key, fp, kind, source };
        let rec = list.find((x) => pendingMatches(x, want));
        if (rec) {
            rec.at = now();
            rec.ownerAtAsk = ownerAt();
            rec.botId = botAt();
        }
        else {
            rec = {
                id: newConfirmId(takenIds(slot)),
                key,
                at: now(),
                fp,
                kind,
                sourceChatId: source,
                ownerAtAsk: ownerAt(),
                botId: botAt(),
            };
            list.push(rec);
            pending.set(slot, list);
        }
        send(slot, askPromptText(reason, rec.id, sourceNoteOf(sourceLabel, source)));
        return { id: rec.id };
    }
    function onMessageDetailed(chatId, text, ctx = {}) {
        const slot = String(chatId);
        const list = prune(pending, slot);
        if (!list.length)
            return { handled: false, approved: false };
        const m = CONFIRM_RE.exec(String(text ?? ''));
        if (!m)
            return { handled: false, approved: false };
        if (hasOwner && !confirmRequesterOk(ctx, ownerAt))
            return { handled: false, approved: false };
        const picked = resolveTarget(slot, list, m);
        if (!picked.target)
            return { handled: true, approved: false, notice: picked.notice };
        moveToApproved(slot, list, picked.target);
        return { handled: true, approved: true, id: picked.target.id };
    }
    function onMessage(chatId, text, ctx = {}) {
        return onMessageDetailed(chatId, text, ctx).approved;
    }
    function consume(chatId, key, fingerprint, ctx = {}) {
        const slot = String(chatId);
        const wantKey = String(key ?? '');
        const wantFp = String(fingerprint ?? '');
        /** 来源会话缺省按槽位兼容旧调用；显式传入时只消费同一来源会话/类型的票 */
        const want = consumeTargetOf(ctx, slot);
        const list = listOf(approved, slot);
        if (!list.length)
            return { ok: false, code: 'E_SETTLED' };
        const idx = list.findIndex((t) => String(t.key) === wantKey
            && ticketFpMatches(t, wantFp)
            && ticketConsumeMatch(t, slot, want));
        /** 有票但都不是给这次调用的：只拒绝本次，绝不删别的请求的合法票或 pending */
        if (idx < 0) {
            prune(approved, slot);
            return { ok: false, code: 'E_FINGERPRINT' };
        }
        const a = list[idx];
        const r = recheckConfirm({
            ask: a,
            nowCfg: recheckCfgOf(ctx, hasReader, readCfg),
            ownerNow: ctxOr(ctx, 'ownerNow', ownerAt()),
            botId: ctxOr(ctx, 'botId', botAt()),
            key,
            fingerprint,
            approvedNow: true,
            now: now(),
            ttlMs,
            requireOwner: hasOwner,
            kind: want.kind,
            sourceChatId: want.source,
        });
        /** 先复核再删除：通过则消费这一张；复核失败也只作废这一张 */
        saveSlot(approved, slot, prune(approved, slot).filter((t) => t !== a));
        return r.ok ? { ok: true } : { ok: false, code: r.code };
    }
    return {
        ask,
        onMessage,
        onMessageDetailed,
        consume,
        hasPending: (chatId) => prune(pending, String(chatId)).length > 0,
        /** 当前槽位待确认请求摘要（调试/测试用，不含指纹原文） */
        listPending: (chatId) => prune(pending, String(chatId)).map((x) => ({
            id: x.id, key: x.key, kind: x.kind, sourceChatId: x.sourceChatId, at: x.at,
        })),
        get size() {
            let n = 0;
            for (const slot of [...pending.keys()])
                n += prune(pending, slot).length;
            return n;
        },
    };
}
/**
 * 009（002 ⑥-1）：管理员档请求「文件写操作」时逐次找主人确认。
 *
 * 工具名依据：DSH 预设 6 个工具是 `read` / `read_image` / `write` / `edit` /
 * `apply_patch` / `pwsh`（见 `tool-loader.ts` 与 `docs/USER-MANUAL.md`）。
 * 真正会改盘的只有 `write` / `edit` / `apply_patch`；`read` / `read_image` 只读，
 * `bash` / `pwsh` 已走危险命令确认，均不在此集合。`multi_edit` 当前不在 DSH
 * 预设里（全仓 `tools.schemas()` 夹具也没有），保留为常见兼容名以免上游换名
 * 时漏拦。配置 `security.adminFileConfirm.tools` 可追加额外工具名（如某个
 * MCP 写文件工具），按 trim + 小写 + 去重 + 合法字符归一。
 */
const FILE_WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'multi_edit']);
export function isFileWriteTool(name, extraTools = []) {
    const n = String(name ?? '').trim().toLowerCase();
    if (!n)
        return false;
    if (FILE_WRITE_TOOLS.has(n))
        return true;
    for (const x of Array.isArray(extraTools) ? extraTools : []) {
        if (typeof x !== 'string')
            continue;
        if (x.trim().toLowerCase() === n)
            return true;
    }
    return false;
}
/** 路径字段依次候选：DSH 的 write/edit 常见 `{path}` / `{file_path}` / `{filePath}` */
const FILE_PATH_KEYS = ['path', 'file_path', 'filePath', 'file', 'filename', 'file_name', 'target'];
/**
 * 规范化路径：只用于指纹稳定性（不用于 I/O）。
 * 统一斜杠、去空段与 `.`、抵消 `..`、去首尾空白，截断 512 字。
 * 非字符串 / 缺失一律当空串（不把对象 `String()` 成 `[object Object]` 这种不稳定值）。
 */
function normalizeAdminFilePath(raw) {
    if (typeof raw !== 'string' && typeof raw !== 'number')
        return '';
    let s = String(raw).trim();
    if (!s)
        return '';
    s = s.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
    const abs = s.startsWith('/');
    const parts = [];
    for (const seg of s.split('/')) {
        if (!seg || seg === '.')
            continue;
        if (seg === '..') {
            if (parts.length && parts[parts.length - 1] !== '..')
                parts.pop();
            else if (!abs)
                parts.push('..');
            continue;
        }
        parts.push(seg);
    }
    const out = (abs ? '/' : '') + parts.join('/');
    return out.length > 512 ? out.slice(0, 512) : out;
}
function adminFilePathOf(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args))
        return '';
    for (const k of FILE_PATH_KEYS) {
        if (Object.prototype.hasOwnProperty.call(args, k)) {
            const p = normalizeAdminFilePath(args[k]);
            if (p)
                return p;
        }
    }
    return '';
}
/**
 * 稳定序列化（只给指纹用）：键排序、数组保序、深度/环保护。
 * 缺失 / 非字符串 / 函数 / symbol / 循环引用都归一成固定字面量，不落原文。
 */
function canonicalAdminFileArgs(v, depth = 0, seen = new Set()) {
    if (v === undefined || v === null)
        return 'null';
    const t = typeof v;
    if (t === 'string' || t === 'number' || t === 'boolean') {
        try {
            return JSON.stringify(v);
        }
        catch {
            return 'null';
        }
    }
    if (t === 'bigint')
        return JSON.stringify(String(v));
    if (t !== 'object')
        return 'null';
    if (depth >= 8)
        return '"…"';
    try {
        if (seen.has(v))
            return '"<cycle>"';
        seen.add(v);
        if (Array.isArray(v)) {
            return `[${v.map((x) => canonicalAdminFileArgs(x, depth + 1, seen)).join(',')}]`;
        }
        const obj = v;
        const keys = Object.keys(obj)
            .filter((k) => {
            const x = obj[k];
            return x !== undefined && typeof x !== 'function' && typeof x !== 'symbol';
        })
            .sort();
        return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalAdminFileArgs(obj[k], depth + 1, seen)}`).join(',')}}`;
    }
    catch {
        return 'null';
    }
    finally {
        try {
            seen.delete(v);
        }
        catch { }
    }
}
/** 参数摘要：sha256(canonicalJson(args)) 前 16 hex；绝不在指纹里保留内容原文 */
export function adminFileArgsDigest(args) {
    try {
        let v = args;
        /**
         * 路径已在指纹第二行单独规范化；摘要里去掉路径字段，避免 `./a/../b` 与
         * `b` 因写法不同而算出不同指纹（路径别名一并剔掉，内容/参数仍全量进摘要）。
         */
        if (v && typeof v === 'object' && !Array.isArray(v)) {
            const rest = {};
            for (const [k, x] of Object.entries(v)) {
                if (!FILE_PATH_KEYS.includes(k))
                    rest[k] = x;
            }
            v = rest;
        }
        return createHash('sha256').update(canonicalAdminFileArgs(v ?? null)).digest('hex').slice(0, 16);
    }
    catch {
        return createHash('sha256').update('null').digest('hex').slice(0, 16);
    }
}
/**
 * 文件写操作指纹：`<tool>\n<规范化路径>\n<参数摘要 16 hex>`。
 * 同工具同路径同参数稳定；工具 / 路径 / 内容任一变化即变。长内容只进摘要。
 */
export function fileWriteFingerprint(tool, args) {
    const t = String(tool ?? '').trim().toLowerCase();
    const p = adminFilePathOf(args);
    return `${t}\n${p}\n${adminFileArgsDigest(args)}`;
}
/**
 * 这一条工具调用是否属于「管理员文件写操作逐次确认」范围：
 * 配置开 + 当前说话人是 admin 档 + 是 Roost 自己的会话 + 工具在写工具集合里。
 * owner 档不走此分支；非 Roost 会话（`ours=false`）交回 DSH 自己的权限体系。
 */
export function adminFileConfirmApplies({ cfg, name, bucket, ours } = {}) {
    const afc = cfg?.security?.adminFileConfirm;
    if (!afc || afc.enabled !== true)
        return false;
    if (!ours)
        return false;
    if (String(bucket ?? '') !== 'admin')
        return false;
    return isFileWriteTool(name, afc.tools);
}
/**
 * 管理员文件写操作的实际判定（纯逻辑 + 注入 gate/audit/warn，便于单测）：
 *
 *   1. 先 `consume(owner, 'admin-file:<tool>', fingerprint)`：通过 → 返回
 *      `undefined`（放行一次；票据已消费，下次还得重新确认）；
 *   2. 失败码非 `E_SETTLED` / `E_EXPIRED`（指纹不符 / 开关关 / 主人变 / bot 不符等）
 *      → 直接拒绝 + 审计 `approval.deny`，不重新 ask；
 *   3. `E_SETTLED` / `E_EXPIRED`（没票据或过期）→ 会话可问主人就 `ask(owner, ...)`
 *      并返回「需要确认」文案；不可问（无 owner / 伪地址）→ 直接拒绝 + 审计。
 *
 * 文案与审计只带工具名与路径 basename（脱敏/截断），绝不带文件内容原文或完整敏感路径。
 */
/** 发管理员文件确认提示并返回给模型的待确认文案（失败也返回拒绝文案） */
function askAdminFileConfirm({ gate, owner, sourceChatId, key, label, fingerprint, warn, audit, sourceLabel = '' }) {
    const safeSource = sanitizeSourceLabel(sourceLabel);
    const sourceNote = sourceNoteOf(safeSource, sourceChatId);
    let ticket;
    try {
        ticket = gate.ask(owner, {
            key,
            reason: `管理员请求修改文件（${label}）：这是管理员发起的文件写操作，回复「确认」才执行`,
            fingerprint,
            kind: 'adminFile',
            sourceChatId,
            sourceLabel: safeSource,
        });
    }
    catch (e) {
        try {
            warn(`管理员文件确认提示发送失败（${e?.message || e}）：${key}`);
        }
        catch { }
        try {
            audit({ op: 'approval.deny', note: 'admin-file ask-failed' });
        }
        catch { }
        return `已拒绝：管理员请求修改文件（${label}），确认请求发不出去。`;
    }
    const idNote = ticket?.id ? `（编号 #${ticket.id}）` : '';
    const srcNote = sourceNote ? `，${sourceNote}` : '';
    return `需要确认：管理员请求修改文件（${label}${srcNote}）${idNote}。已在主人私聊里问你，回复「确认」后这条操作才执行。`;
}
/** 管理员文件写入的来源会话：发起写入的会话 chatId（可能是群）；缺省回落 owner 兼容旧直接调用 */
function adminFileSourceOf(chatId, owner) {
    return cleanText(chatId) || owner;
}
export function decideAdminFileWrite({ name, args, tools = [], ownerId = '', chatId = '', askable = false, sourceLabel = '', gate, audit = () => { }, warn = () => { }, } = {}) {
    const tool = String(name ?? '').trim().toLowerCase();
    if (!isFileWriteTool(tool, tools))
        return undefined;
    const key = `admin-file:${tool}`;
    const fingerprint = fileWriteFingerprint(tool, args);
    const owner = String(ownerId ?? '').trim();
    const sourceChatId = adminFileSourceOf(chatId, owner);
    const fullPath = adminFilePathOf(args);
    const base = fullPath ? String(fullPath.split('/').pop() || '') : '';
    const safeBase = base.replace(/[\r\n\t]+/g, ' ').slice(0, 80);
    const label = safeBase ? `${tool} ${safeBase}` : tool;
    let verdict;
    try {
        verdict = gate?.consume?.(owner, key, fingerprint, { kind: 'adminFile', sourceChatId });
    }
    catch (e) {
        try {
            warn(`管理员文件确认校验出错（${e?.message || e}）：${key}`);
        }
        catch { }
        try {
            audit({ op: 'approval.deny', note: 'admin-file consume-error' });
        }
        catch { }
        return `已拒绝：管理员请求修改文件（${label}），确认校验出错，请重新发起。`;
    }
    if (verdict?.ok)
        return undefined;
    const code = String(verdict?.code || '');
    if (code && code !== 'E_SETTLED' && code !== 'E_EXPIRED') {
        try {
            warn(`管理员文件确认复核未通过（${code}）：${key}`);
        }
        catch { }
        try {
            audit({ op: 'approval.deny', note: `admin-file ${code}` });
        }
        catch { }
        return `这条确认已失效（${code}：安全开关、主人身份或配置在执行前变了），请重新发起。`;
    }
    if (!owner || !askable) {
        try {
            warn(`管理员文件修改已拒绝（${key}）：当前会话没有可用的主人私聊确认窗口`);
        }
        catch { }
        try {
            audit({ op: 'approval.deny', note: 'admin-file not-askable' });
        }
        catch { }
        return `已拒绝：管理员请求修改文件（${label}），但当前会话没有可回确认的主人私聊窗口。`;
    }
    return askAdminFileConfirm({ gate, owner, sourceChatId, key, label, fingerprint, warn, audit, sourceLabel });
}
/**
 * 宿主 guard 分支的完整入口（纯逻辑，`gate` 注入）：条件不满足返回
 * `{ handled:false }`（交回后续配额/DSH）；满足则返回 `{ handled:true, result }`，
 * `result === undefined` 表示本次已获准放行，字符串则是要给模型的拒绝/待确认文案。
 */
export function runAdminFileConfirmGuard({ cfg, name, args, bucket, ours, chatId = '', ownerId = '', sourceLabel = '', gate, audit = () => { }, warn = () => { }, } = {}) {
    if (!adminFileConfirmApplies({ cfg, name, bucket, ours }))
        return { handled: false };
    const owner = String(ownerId ?? '').trim();
    const cid = String(chatId ?? '').trim();
    const askable = Boolean(owner) && Boolean(cid) && !/^(?:system:|consolidate)/i.test(cid);
    const result = decideAdminFileWrite({
        name,
        args,
        tools: cfg?.security?.adminFileConfirm?.tools,
        ownerId: owner,
        chatId: cid,
        sourceLabel,
        askable,
        gate,
        audit,
        warn,
    });
    return { handled: true, result };
}
