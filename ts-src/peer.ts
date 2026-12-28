/**
 * 宿主交回的调用方 Peer，挂在 req 上给路由 handler / 审计用。
 * 用 Symbol 避免与 req 已有字段撞名，也不会进入序列化结果。
 */
export const PEER = Symbol.for('roost.peer');
