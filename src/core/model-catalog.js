/**
 * DSH 模型目录的规范化助手。
 *
 * /api/models 返回的 provider → model → reasoning_options 是设置、启动恢复、
 * 模型同步和 /api/turn 的共同输入。模型选择（provider + id + 可选思考强度）
 * 只有一种清洗规则：路由必须存在，思考强度必须是该模型实际公布的档位。
 */

/** 把 provider → model 目录摊平成带 reasoning_options 的模型列表。 */
export function flattenModelProviders(providers) {
  return (providers ?? []).flatMap((provider) =>
    (provider?.models ?? []).map((entry) => ({
      provider: provider.provider,
      name: entry.name ?? entry.id,
      id: entry.id,
      reasoning_options: Array.isArray(entry.reasoning_options) ? entry.reasoning_options : [],
    })));
}

/**
 * 清洗一个模型选择。
 *
 * - 路由在目录中找不到时返回 null（调用方决定是回退还是报错）；
 * - 路由存在但思考强度缺失、为空或不在该模型的 reasoning_options 中时，
 *   返回不带 reasoningEffort 的选择，回到适配器默认档位。
 *
 * @param {{provider?: unknown, id?: unknown, reasoningEffort?: unknown}|null|undefined} selection
 * @param {Array<{provider:string, models?: Array<{id:string, reasoning_options?: unknown[]}>}>} providers
 * @returns {{provider:string,id:string,reasoningEffort?:string}|null}
 */
export function normalizeModelSelection(selection, providers) {
  if (!selection || typeof selection !== 'object') return null;
  const providerId = typeof selection.provider === 'string' ? selection.provider : '';
  const modelId = typeof selection.id === 'string' ? selection.id : '';
  if (!providerId || !modelId) return null;
  const provider = (providers ?? []).find((item) => item?.provider === providerId);
  const model = (provider?.models ?? []).find((item) => item?.id === modelId);
  if (!model) return null;
  const effort = typeof selection.reasoningEffort === 'string' ? selection.reasoningEffort : '';
  const options = Array.isArray(model.reasoning_options) ? model.reasoning_options : [];
  const keepEffort = effort !== '' && options.some((option) => String(option?.id) === effort);
  return {
    provider: providerId,
    id: modelId,
    ...(keepEffort ? { reasoningEffort: effort } : {}),
  };
}
