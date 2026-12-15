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
 */
const CONFIRM_RE = /^\s*确认(?:执行|运行)?\s*[!！。.]?\s*$/;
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
        t = t.replace(/(^|[\s;|&()])"([^"]*)"(?=[A-Za-z0-9_./-])/g, '$1$2');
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
 * 一次性确认闸门。
 * @param {{send?:(chatId:string,text:string)=>void, now?:()=>number, ttlMs?:number}} o
 */
export function createConfirmGate({ send = () => { }, now = () => Date.now(), ttlMs = 5 * 60_000 } = {}) {
    /** chatId → { key, at }：等用户回确认 */
    const pending = new Map();
    /** chatId → { key, at }：已确认，消费一次就删 */
    const approved = new Map();
    const fresh = (rec) => Boolean(rec) && now() - rec.at <= ttlMs;
    return {
        /** 拦下这次调用，并在 QQ 里问一句 */
        ask(chatId, danger) {
            const key = String(danger?.key || 'unknown');
            pending.set(String(chatId), { key, at: now(), fp: String(danger?.fingerprint || '') });
            send(String(chatId), `这条命令有风险（${danger?.reason || '危险操作'}），要我执行就回「确认」；5 分钟内有效，只放这一次。`);
        },
        /** 用户回了一句：只有存在待确认且精确匹配时才算数，绝不吞正常聊天 */
        onMessage(chatId, text) {
            const k = String(chatId);
            const p = pending.get(k);
            if (!p)
                return false;
            if (!fresh(p)) {
                pending.delete(k);
                return false;
            }
            if (!CONFIRM_RE.test(String(text ?? '')))
                return false;
            approved.set(k, { key: p.key, at: now(), fp: p.fp });
            pending.delete(k);
            return true;
        },
        /**
         * 放行前调：匹配且没过期就消费掉。
         * 传了 `fingerprint` 就必须和确认时那条命令一致——否则「确认删
         * 这个临时目录」会连带放行紧接着的另一条 `rm -rf /`。
         */
        consume(chatId, key, fingerprint) {
            const k = String(chatId);
            const a = approved.get(k);
            if (!a || a.key !== String(key) || !fresh(a))
                return false;
            if (a.fp && fingerprint && a.fp !== String(fingerprint))
                return false;
            approved.delete(k);
            return true;
        },
        hasPending: (chatId) => Boolean(fresh(pending.get(String(chatId)))),
        get size() { return pending.size; },
    };
}
