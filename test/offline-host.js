// 真实入站会触发去抖模型准备。宿主在同步 apply 时读取离线开关。
// 即使直接 node --test 单跑，也只测试消息和记忆逻辑，不准备模型资源。
export function applyOfflineHost(host, ctx) {
  const key = 'DSH_ROOST_DEBOUNCER_OFFLINE';
  const previous = process.env[key];
  process.env[key] = '1';
  try {
    return host.apply(ctx);
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}
