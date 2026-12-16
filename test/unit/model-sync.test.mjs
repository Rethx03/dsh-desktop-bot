import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseDocument } from 'yaml';
import {
  ModelSyncError,
  isModelProviderEntry,
  mergeModelProviderPatches,
  writeProfileAndReload,
} from '../../src/core/model-sync.js';

const targetHeader = `# Your patch layer for this dsh profile
`;

test('模型同步：只识别模型提供商条目', () => {
  assert.equal(isModelProviderEntry({ id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai' }), true);
  assert.equal(isModelProviderEntry({ name: '@deepseek-ai/dsh-llm-pi-ai/provider' }), true);
  assert.equal(isModelProviderEntry({ id: 'llm-deepseek-account' }), true);
  assert.equal(isModelProviderEntry({ id: 'llm-retry', name: '@deepseek-ai/dsh-llm-retry' }), false);
  assert.equal(isModelProviderEntry({ id: 'agent-default-model', name: '@deepseek-ai/dsh-agent-default-model' }), false);
  assert.equal(isModelProviderEntry(null), false);
});

test('模型同步：desktop 的提供商条目写入空 profile，并保留目标注释', () => {
  const source = `# DSH Desktop profile
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: nairos
    model: nairos-lite
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      nairos:
        displayName: Nairos
        api: openai-completions
        models:
          - id: nairos-lite
`;
  const target = `${targetHeader}[]\n`;
  const result = mergeModelProviderPatches(source, target);

  assert.equal(result.changed, true);
  assert.equal(result.modelEntries, 1);
  assert.deepEqual(result.providers, ['nairos']);
  assert.ok(result.text.startsWith(targetHeader), '原文件头注释应保留');
  assert.doesNotMatch(result.text, /agent-default-model/);
  const parsed = parseDocument(result.text);
  assert.deepEqual(parsed.errors, []);
  const entries = parsed.toJS();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, 'llm-pi-ai');
  assert.deepEqual(Object.keys(entries[0].config.providers), ['nairos']);
});

test('模型同步：替换目标里的旧提供商条目，并保留其它条目和 !!js 标签', () => {
  const target = `${targetHeader}- id: foo
  disabled: !!js "!ctx.get('profileContext')"
  config:
    kept: true
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      old:
        api: openai-completions
`;
  const source = `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      nairos:
        displayName: Nairos
        api: openai-completions
`;
  const result = mergeModelProviderPatches(source, target);

  assert.equal(result.changed, true);
  assert.deepEqual(result.providers, ['nairos']);
  assert.match(result.text, /disabled: !!js "!ctx\.get\('profileContext'\)"/);
  assert.match(result.text, /kept: true/);
  const entries = parseDocument(result.text).toJS();
  assert.deepEqual(entries.map((entry) => entry.id), ['foo', 'llm-pi-ai']);
  assert.deepEqual(Object.keys(entries[1].config.providers), ['nairos']);
});

test('模型同步：源没有提供商或配置已一致时不改动文件', () => {
  const target = `${targetHeader}- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      nairos:
        api: openai-completions
`;
  const sourceWithoutProviders = `- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: nairos
`;
  const unchanged = mergeModelProviderPatches(sourceWithoutProviders, target);
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.text, target);
  assert.deepEqual(unchanged.providers, []);

  const sameSource = `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      nairos:
        api: openai-completions
`;
  const equal = mergeModelProviderPatches(sameSource, target);
  assert.equal(equal.changed, false);
  assert.equal(equal.text, target);
  assert.equal(equal.modelEntries, 1);
});

test('模型同步：非法 patch 抛出带错误码的 ModelSyncError', () => {
  assert.throws(
    () => mergeModelProviderPatches('- id: llm-pi-ai\n  config: [\n', '[]\n'),
    (error) => error instanceof ModelSyncError && error.code === 'INVALID_SOURCE_PATCH',
  );
  assert.throws(
    () => mergeModelProviderPatches('- id: llm-pi-ai\n  config: {}\n', 'id: not-a-list\n'),
    (error) => error instanceof ModelSyncError && error.code === 'INVALID_TARGET_PATCH',
  );
});

async function tempTarget(t, text) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claw-model-sync-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'cordis.patch.yml');
  if (text !== null) await writeFile(file, text, 'utf8');
  return file;
}

test('模型同步：runtime 启动失败时回滚 profile 文件并恢复旧 runtime', async (t) => {
  const previous = `${targetHeader}[]\n`;
  const targetPath = await tempTarget(t, previous);
  let restoreCalls = 0;
  await assert.rejects(
    writeProfileAndReload({
      targetPath,
      targetExisted: true,
      previousText: previous,
      nextText: `${targetHeader}- id: llm-pi-ai\n  config:\n    providers: {}\n`,
      writeFile,
      removeFile: (filePath) => rm(filePath, { force: true }),
      applyRuntime: async () => {
        throw new Error('DSH 启动失败');
      },
      restoreRuntime: async () => {
        restoreCalls += 1;
      },
    }),
    (error) => error.status === 502
      && error.code === 'CLAW_MODEL_SYNC_FAILED'
      && error.rollbackOk === true
      && /已回滚到原配置/.test(error.message),
  );
  assert.equal(await readFile(targetPath, 'utf8'), previous);
  assert.equal(restoreCalls, 1);
});

test('模型同步：目标文件原本不存在时，失败回滚会删除新建文件', async (t) => {
  const targetPath = await tempTarget(t, null);
  await assert.rejects(
    writeProfileAndReload({
      targetPath,
      targetExisted: false,
      previousText: '',
      nextText: `${targetHeader}- id: llm-pi-ai\n  config:\n    providers: {}\n`,
      writeFile,
      removeFile: (filePath) => rm(filePath, { force: true }),
      applyRuntime: async () => {
        throw new Error('DSH 启动失败');
      },
      restoreRuntime: async () => {},
    }),
    (error) => error.rollbackOk === true,
  );
  await assert.rejects(readFile(targetPath, 'utf8'), { code: 'ENOENT' });
});

test('模型同步：启动成功时保留新配置且不触发回滚', async (t) => {
  const targetPath = await tempTarget(t, `${targetHeader}[]\n`);
  let restoreCalls = 0;
  const result = await writeProfileAndReload({
    targetPath,
    targetExisted: true,
    previousText: `${targetHeader}[]\n`,
    nextText: `${targetHeader}- id: llm-pi-ai\n  config:\n    providers: {}\n`,
    writeFile,
    removeFile: (filePath) => rm(filePath, { force: true }),
    applyRuntime: async () => ({ ok: true }),
    restoreRuntime: async () => {
      restoreCalls += 1;
    },
  });
  assert.deepEqual(result, { ok: true });
  assert.match(await readFile(targetPath, 'utf8'), /llm-pi-ai/);
  assert.equal(restoreCalls, 0);
});

test('模型同步：回滚时旧 runtime 恢复失败会标明 rollbackOk=false', async (t) => {
  const previous = `${targetHeader}[]\n`;
  const targetPath = await tempTarget(t, previous);
  await assert.rejects(
    writeProfileAndReload({
      targetPath,
      targetExisted: true,
      previousText: previous,
      nextText: `${targetHeader}- id: llm-pi-ai\n  config:\n    providers: {}\n`,
      writeFile,
      removeFile: (filePath) => rm(filePath, { force: true }),
      applyRuntime: async () => {
        throw new Error('新配置启动失败');
      },
      restoreRuntime: async () => {
        throw new Error('旧配置也起不来');
      },
    }),
    (error) => error.rollbackOk === false && /回滚失败/.test(error.message),
  );
  assert.equal(await readFile(targetPath, 'utf8'), previous);
});

test('模型同步：写入 profile 失败时不触碰 runtime', async (t) => {
  const previous = `${targetHeader}[]\n`;
  const targetPath = await tempTarget(t, previous);
  let applyCalls = 0;
  let restoreCalls = 0;
  await assert.rejects(
    writeProfileAndReload({
      targetPath,
      targetExisted: true,
      previousText: previous,
      nextText: `${targetHeader}- id: llm-pi-ai\n  config:\n    providers: {}\n`,
      writeFile: async () => {
        throw new Error('磁盘只读');
      },
      removeFile: (filePath) => rm(filePath, { force: true }),
      applyRuntime: async () => {
        applyCalls += 1;
      },
      restoreRuntime: async () => {
        restoreCalls += 1;
      },
    }),
    (error) => error.status === 500
      && error.code === 'CLAW_MODEL_SYNC_WRITE_FAILED'
      && /写入模型配置失败/.test(error.message),
  );
  assert.equal(applyCalls, 0);
  assert.equal(restoreCalls, 0);
  assert.equal(await readFile(targetPath, 'utf8'), previous);
});

test('模型同步：回滚写入本身失败时报告 rollbackOk=false 且不恢复旧 runtime', async (t) => {
  const previous = `${targetHeader}[]\n`;
  const targetPath = await tempTarget(t, previous);
  let writeCalls = 0;
  let restoreCalls = 0;
  let rollbackErrors = 0;
  await assert.rejects(
    writeProfileAndReload({
      targetPath,
      targetExisted: true,
      previousText: previous,
      nextText: `${targetHeader}- id: llm-pi-ai\n  config:\n    providers: {}\n`,
      writeFile: async (filePath, text) => {
        writeCalls += 1;
        if (writeCalls === 2) throw new Error('回滚写入失败');
        await writeFile(filePath, text, 'utf8');
      },
      removeFile: (filePath) => rm(filePath, { force: true }),
      applyRuntime: async () => {
        throw new Error('新配置启动失败');
      },
      restoreRuntime: async () => {
        restoreCalls += 1;
      },
      onRollbackError: () => {
        rollbackErrors += 1;
      },
    }),
    (error) => error.rollbackOk === false && /回滚失败/.test(error.message),
  );
  assert.equal(writeCalls, 2);
  assert.equal(restoreCalls, 0);
  assert.equal(rollbackErrors, 1);
  assert.match(await readFile(targetPath, 'utf8'), /llm-pi-ai/);
});
