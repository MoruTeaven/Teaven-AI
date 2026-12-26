/**
 * 异步任务的真实总时长计算。
 *
 * 为什么单独成模块：processor 每轮轮询都会重新取 startedAt，用它算出的耗时是
 * 「单轮轮询耗时」而非任务总时长；把口径抽出来才能被测试直接钉住。
 */
export function taskTotalDurationMs(
  task: { created_at?: string; completed_at?: string },
  fallbackMs: number
): number {
  const created = Date.parse(task.created_at || "");
  const completed = Date.parse(task.completed_at || "");
  if (Number.isFinite(created) && Number.isFinite(completed) && completed >= created) {
    return completed - created;
  }
  return fallbackMs;
}
