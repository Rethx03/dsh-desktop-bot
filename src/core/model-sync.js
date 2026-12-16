/**
 * 把 DSH Desktop（desktop profile）里的模型提供商配置同步到 Bot 使用的 profile。
 *
 * 只搬运模型提供商相关条目（llm-pi-ai / llm-deepseek*），不碰
 * agent-default-model、界面设置等其它层；目标 profile 里已有的非模型条目原样保留，
 * 包括注释和 `!!js` 标签。API Key 仍由 DSH 的全局凭据层负责，不随 patch 复制。
 */
import { isDeepStrictEqual } from 'node:util';
import { isSeq, parseDocument } from 'yaml';

export const DSH_DESKTOP_PROFILE = 'desktop';
export const MODEL_SYNC_SOURCE_PROFILE = DSH_DESKTOP_PROFILE;

const MODEL_PROVIDER_IDS = new Set([
  'llm-pi-ai',
  'llm-deepseek',
  'llm-deepseek-account',
  'llm-deepseek-api-key',
]);

const MODEL_PROVIDER_NAME = /^@deepseek-ai\/dsh-llm-(?:pi-ai|deepseek(?:-account|-api-key)?)(?:\/|$)/;

export class ModelSyncError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ModelSyncError';
    this.code = code;
  }
}

/** 判断一个顶层 cordis.patch 条目是否属于模型提供商配置。 */
export function isModelProviderEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const id = typeof entry.id === 'string' ? entry.id : '';
  const name = typeof entry.name === 'string' ? entry.name : '';
  return MODEL_PROVIDER_IDS.has(id) || MODEL_PROVIDER_NAME.test(name);
}

function parsePatchDocument(text, label, code) {
  const doc = parseDocument(String(text ?? ''), { prettyErrors: true });
  if (doc.errors.length > 0) {
    throw new ModelSyncError(code, `${label} 的 cordis.patch.yml 解析失败：${doc.errors[0].message}`);
  }
  return doc;
}

function topLevelItems(doc, label, code) {
  if (!doc.contents) return [];
  if (!isSeq(doc.contents)) {
    throw new ModelSyncError(code, `${label} 的 cordis.patch.yml 顶层必须是 YAML 列表`);
  }
  return doc.contents.items;
}

function entryValue(item, doc) {
  return typeof item?.toJS === 'function' ? item.toJS(doc) : null;
}

function providerNames(entries) {
  const names = [];
  const seen = new Set();
  const add = (name) => {
    if (typeof name !== 'string' || name === '' || seen.has(name)) return;
    seen.add(name);
    names.push(name);
  };
  for (const entry of entries) {
    const providers = entry?.config?.providers;
    if (providers && typeof providers === 'object' && !Array.isArray(providers)) {
      for (const name of Object.keys(providers)) add(name);
    }
    if (typeof entry?.config?.provider === 'string') add(entry.config.provider);
  }
  return names;
}

/**
 * 把 source patch 里的模型提供商条目合并到 target patch。
 *
 * - source 没有模型提供商时不做任何改动（返回 changed=false）。
 * - source 有模型提供商时，以 source 为准替换 target 的模型提供商条目；
 *   target 的其它顶层条目、注释和标签保持不变。
 *
 * @param {string} sourceText desktop profile 的 cordis.patch.yml 内容
 * @param {string} targetText Bot profile 的 cordis.patch.yml 内容
 * @returns {{changed:boolean,text:string,modelEntries:number,providers:string[]}}
 */
export function mergeModelProviderPatches(sourceText, targetText) {
  const sourceDoc = parsePatchDocument(sourceText, `DSH Desktop（${DSH_DESKTOP_PROFILE}）profile`, 'INVALID_SOURCE_PATCH');
  const targetDoc = parsePatchDocument(targetText, 'Bot 使用的 DSH profile', 'INVALID_TARGET_PATCH');
  const sourceItems = topLevelItems(sourceDoc, `DSH Desktop（${DSH_DESKTOP_PROFILE}）profile`, 'INVALID_SOURCE_PATCH');
  const targetItems = topLevelItems(targetDoc, 'Bot 使用的 DSH profile', 'INVALID_TARGET_PATCH');

  const sourceModels = sourceItems.filter((item) => isModelProviderEntry(entryValue(item, sourceDoc)));
  if (sourceModels.length === 0) {
    return {
      changed: false,
      text: String(targetText ?? ''),
      modelEntries: 0,
      providers: [],
    };
  }

  const sourceModelValues = sourceModels.map((item) => entryValue(item, sourceDoc));
  const targetModelValues = targetItems
    .filter((item) => isModelProviderEntry(entryValue(item, targetDoc)))
    .map((item) => entryValue(item, targetDoc));
  const providers = providerNames(sourceModelValues);

  if (isDeepStrictEqual(sourceModelValues, targetModelValues)) {
    return {
      changed: false,
      text: String(targetText ?? ''),
      modelEntries: sourceModels.length,
      providers,
    };
  }

  const kept = targetItems.filter((item) => !isModelProviderEntry(entryValue(item, targetDoc)));
  if (!targetDoc.contents) {
    targetDoc.contents = targetDoc.createNode([]);
  }
  if (!isSeq(targetDoc.contents)) {
    throw new ModelSyncError('INVALID_TARGET_PATCH', 'Bot 使用的 DSH profile 的 cordis.patch.yml 顶层必须是 YAML 列表');
  }
  // 原来的 [] 是 flow 写法，加条目时改成块写法，方便直接打开文件查看。
  targetDoc.contents.flow = false;
  targetDoc.contents.items = [...kept, ...sourceModels.map((item) => item.clone())];

  const output = targetDoc.toString();
  const check = parseDocument(output);
  if (check.errors.length > 0) {
    throw new ModelSyncError('INVALID_RESULT_PATCH', `同步后的 profile 配置不是合法 YAML：${check.errors[0].message}`);
  }
  return {
    changed: true,
    text: output,
    modelEntries: sourceModels.length,
    providers,
  };
}

/**
 * 写入同步后的 profile patch，并重启 runtime 让配置生效；重启失败时回滚文件并恢复旧 runtime。
 *
 * 文件读写与重启动作都由调用方注入，方便在没有真实 DSH 的测试环境下覆盖回滚路径。
 * 写入成功之后的任何失败（读目录、启动 runtime、选择默认模型）都会触发回滚。
 *
 * @param {object} options
 * @param {string} options.targetPath
 * @param {boolean} options.targetExisted
 * @param {string} options.previousText
 * @param {string} options.nextText
 * @param {(filePath: string, text: string) => Promise<void>} options.writeFile
 * @param {(filePath: string) => Promise<void>} options.removeFile
 * @param {() => Promise<any>} options.applyRuntime
 * @param {() => Promise<void>} options.restoreRuntime
 * @param {(error: unknown) => void} [options.onRollbackError]
 */
export async function writeProfileAndReload({
  targetPath,
  targetExisted,
  previousText,
  nextText,
  writeFile,
  removeFile,
  applyRuntime,
  restoreRuntime,
  onRollbackError = () => {},
}) {
  try {
    await writeFile(targetPath, nextText);
  } catch (error) {
    throw Object.assign(
      new Error(`写入模型配置失败：${error?.message ?? error}`),
      { status: 500, code: 'CLAW_MODEL_SYNC_WRITE_FAILED', cause: error },
    );
  }
  try {
    return await applyRuntime();
  } catch (error) {
    let rollbackOk = false;
    let rollbackError = null;
    try {
      if (targetExisted) await writeFile(targetPath, previousText);
      else await removeFile(targetPath);
      await restoreRuntime();
      rollbackOk = true;
    } catch (failure) {
      rollbackError = failure;
      onRollbackError(failure);
    }
    const suffix = rollbackOk ? '（已回滚到原配置）' : '（回滚失败，请检查 DSH profile）';
    throw Object.assign(
      new Error(`同步 DSH 模型配置后启动失败：${error?.message ?? error}${suffix}`),
      {
        status: 502,
        code: 'CLAW_MODEL_SYNC_FAILED',
        rollbackOk,
        ...(rollbackError ? { rollbackError } : {}),
        cause: error,
      },
    );
  }
}
