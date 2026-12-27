// 宿主联测使用稳定的定义对象。继承项受 restrict 约束，本层与真实内核相同，
// 必须由 include 来源自行裁剪。保留注册/限制观测点，调用方仍校验实际入参。
export function toolScope(names, { onRegister, onRestrict } = {}) {
  const inherited = new Map(names.map(name => [name, { name }]));
  const masks = new Set();
  const sources = new Set();
  const changes = new Set();
  const guards = new Set();
  const admitted = name => ![...masks].some(mask => mask.has(name));

  function notify() {
    for (const fn of changes) fn();
  }
  function include(source) {
    sources.add(source);
    try {
      notify();
      for (const tool of source.getAll()) onRegister?.(tool);
    } catch (error) {
      sources.delete(source);
      throw error;
    }
    return () => { sources.delete(source); notify(); };
  }
  function getAll(scope) {
    const visible = new Map([...inherited].filter(([name]) => admitted(name)));
    for (const source of sources) {
      for (const tool of source.getAll(scope)) visible.set(tool.name, tool);
    }
    return [...visible.values()];
  }
  const tools = {
    include, getAll,
    guard(fn) { guards.add(fn); return () => guards.delete(fn); },
    register(tool) {
      return include({ get: n => n === tool.name ? tool : undefined, getAll: () => [tool] });
    },
    get(name, scope) {
      for (const source of sources) {
        const hit = source.get(name, scope);
        if (hit) return hit;
      }
      if (admitted(name)) return inherited.get(name);
    },
    restrict(filter) {
      onRestrict?.(filter);
      const mask = new Set(filter.deny);
      masks.add(mask);
      notify();
      return () => { masks.delete(mask); notify(); };
    },
  };
  return {
    tools,
    on(event, fn) {
      if (event !== 'tools/change') throw new Error('未知事件 ' + event);
      changes.add(fn);
      return () => changes.delete(fn);
    },
  };
}
