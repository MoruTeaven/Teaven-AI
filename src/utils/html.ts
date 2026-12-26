/**
 * 纯 HTML 文本转义。
 *
 * 注意：只做 HTML 转义，不处理换行与反斜杠。
 * 展示多行 JSON / 文本时应依赖 <pre> 保留真实换行，
 * 若在此把 \n 转成字面量 \n，内容会挤成一行。
 */
export function escapeHtml(value: unknown): string {
  return String(value === undefined || value === null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
