/**
 * editor.mjs — 卡片编辑、背景图安全替换/移除、卡片删除的事务封装。
 * 保证：先持久化保存卡片数据，确认成功后再清理不再被引用的旧背景图；失败时回滚内存数据。
 */

import { deleteImageIfUnused } from "./storage.mjs";

/**
 * 在事务成功保存后，安全清理临时上传但未采用的背景图及旧背景图。
 */
export function cleanupOrphanBgImages({ candidateFiles, cards, deleteFn }) {
  const unique = [...new Set((candidateFiles || []).filter(Boolean))];
  const removed = [];
  for (const f of unique) {
    if (deleteImageIfUnused(f, cards, deleteFn)) {
      removed.push(f);
    }
  }
  return removed;
}
