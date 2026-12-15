/**
 * HTTP 请求体读取（059）。
 *
 * 以前 `host.ts` 的 `readBody` 写 `for await (const c of req) s += c`：
 * Node 的流 chunk 是按字节切的 Buffer，`s += c` 让每个 chunk 各自做一次
 * UTF-8 解码——一个汉字 3 字节，跨 chunk 时两半各解成 U+FFFD，JSON 解析
 * 失败后整条请求体变成 `{}`（配置保存/面板提交/长消息静默丢）。
 *
 * 正确做法：按字节收齐（Buffer.concat）再整体 UTF-8 解码。
 * 读流中断的兜底与旧实现一致（当空体，不抛）。
 */
export async function readJsonBody(req) {
    const chunks = [];
    try {
        for await (const c of req) {
            if (typeof c === 'string')
                chunks.push(Buffer.from(c, 'utf8'));
            else if (Buffer.isBuffer(c))
                chunks.push(c);
            else if (c instanceof Uint8Array)
                chunks.push(Buffer.from(c));
        }
    }
    catch { }
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    }
    catch {
        return {};
    }
}
