/**
 * 设置页模型下拉的数据整形。
 *
 * DSH 的模型目录会为每个模型提供 reasoning_options；这里把模型与思考强度整理成
 * 两级选项，并计算「未显式保存强度时实际生效的档位」：
 *   - 模型有默认档位时，默认选项就是该档位；
 *   - 模型没有默认档位时，额外提供「默认」选项（对应不向 DSH 传 reasoning_effort）。
 */

export const REASONING_AUTO_LABEL = '默认';

/** @param {{reasoning_options?: Array<{id?: unknown, name?: unknown, default?: unknown}>}} entry */
export function reasoningChoices(entry) {
  const raw = Array.isArray(entry?.reasoning_options) ? entry.reasoning_options : [];
  const seen = new Set();
  const efforts = [];
  for (const item of raw) {
    if (!item || item.id === undefined || item.id === null) continue;
    const value = String(item.id);
    if (value === '' || seen.has(value)) continue;
    seen.add(value);
    efforts.push({
      value,
      label: String(item.name ?? item.id),
      ...(item.default === true ? { default: true } : {}),
    });
  }
  if (efforts.length === 0) return [];
  const choices = [];
  if (!efforts.some((effort) => effort.default === true)) {
    choices.push({ value: null, label: REASONING_AUTO_LABEL, auto: true });
  }
  choices.push(...efforts);
  return choices;
}

/**
 * 当前实际生效的思考强度选项：已保存值优先，否则回退到模型默认档位 / 默认项。
 * @param {Array<{value: string|null, label: string, default?: boolean, auto?: boolean}>} choices
 * @param {string|null|undefined} storedEffort
 */
export function effectiveReasoningChoice(choices, storedEffort) {
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const stored = typeof storedEffort === 'string' && storedEffort !== '' ? storedEffort : null;
  if (stored !== null) {
    const matched = choices.find((choice) => choice.value === stored);
    if (matched) return matched;
  }
  return choices.find((choice) => choice.default === true)
    ?? choices.find((choice) => choice.auto === true)
    ?? choices[0]
    ?? null;
}

/** 设置里保存的模型选择（provider/id/reasoningEffort）→ 下拉当前值。 */
export function modelRouteValue(selection) {
  return selection && typeof selection.provider === 'string' && typeof selection.id === 'string'
    ? `${selection.provider}/${selection.id}`
    : '';
}

/**
 * 把 /api/models 的 provider → model 目录整成模型下拉的选项。
 * 每个模型携带 children（思考强度列表）；当前模型按已保存强度标记选中项，
 * 其它模型按默认/默认项标记，方便进入二级列表时直接高亮。
 */
export function buildModelOptions(providers, selection = null) {
  const current = modelRouteValue(selection);
  const options = [];
  for (const provider of providers ?? []) {
    for (const entry of provider?.models ?? []) {
      const value = `${provider.provider}/${entry.id}`;
      const choices = reasoningChoices(entry);
      const isCurrent = value === current;
      const effective = effectiveReasoningChoice(choices, isCurrent ? selection?.reasoningEffort : null);
      options.push({
        value,
        label: String(entry.name ?? entry.id),
        group: provider.name ?? provider.provider,
        provider: provider.provider,
        model: entry.id,
        children: choices.map((choice) => ({
          ...choice,
          selected: choice.value === (effective?.value ?? null),
        })),
      });
    }
  }
  return options;
}

/** 触发器文案、标题和当前生效的思考强度。 */
export function describeModelSelection(option, selection) {
  if (!option) return null;
  const effort = effectiveReasoningChoice(option.children, selection?.reasoningEffort);
  return {
    text: effort ? `${option.label} · ${effort.label}` : option.label,
    title: [option.group, option.label, effort ? `思考强度 ${effort.label}` : '']
      .filter(Boolean)
      .join(' · '),
    label: option.label,
    group: option.group,
    effort,
  };
}
