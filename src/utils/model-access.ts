import type { AuthContext } from "../types";

/**
 * 用户是否已启用该模型。
 * - enabled_models 未设置：不限制（全部启用）
 * - enabled_models 为空数组：全部弃用
 * - 否则只启用白名单内的别名
 */
export function userEnabledModelAllows(auth: AuthContext, alias: string): boolean {
  const enabled = auth.enabled_models;
  return !enabled || enabled.includes(alias);
}
