/**
 * A UI projection can present a hidden runtime session as a MiniApp or BTW
 * conversation. Reuse its runtime ownership marker for host reads and updates;
 * presentation kind alone is not the host's visibility contract.
 */
export function shouldIncludeInternalSession(
  session: { sessionKind?: string; agentBackedTransient?: boolean } | undefined,
): boolean {
  return Boolean(session?.sessionKind === 'subagent' || session?.agentBackedTransient);
}

/**
 * Spark 隐藏会话（`spark-*`）持久化在 Spark 私有存储中，不在主聊会话 metadata 库里，
 * 向主聊 `restore_session_view` 等接口请求必然返回 `Session metadata not found`。
 */
export function isHiddenSparkSessionId(sessionId?: string | null): boolean {
  return typeof sessionId === 'string' && sessionId.startsWith('spark-');
}
