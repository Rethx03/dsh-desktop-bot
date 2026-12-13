# 第 05 轮 · 模型目录（目标模式第 6 轮续）

- 日期：2026-12-13
- 目标：让 UI 能拿到可选模型列表，不再硬编码 provider/model
- 结论：**接通**。测试 51/51；核心 e2e 19/19（含目录校验）

---

## 1. 协议扩展

新增一条命令与一条帧（见 `docs/PROTOCOL.md`）：

```jsonc
// host → runtime
{"v":1,"type":"models"}
// runtime → host
{"v":1,"type":"models","providers":[
  {"provider":"deepseek-account","name":"DeepSeek","models":[
    {"id":"deepseek-flash","name":"…","reasoning_options":[{"id":"low","name":"Low"},…]}
  ]}
]}
```

- runtime 侧读 `ctx.llm.listProviders()` / `listModels()` / `resolveModelInfo()`，把推理档位一并带出；
- 单个 provider 失败只降级为空列表，不影响其它 provider；
- 客户端 `listModels()` 带 15s 超时，进程退出会明确 reject。

## 2. 对外 API

```js
const providers = await core.listModels();
// [{ provider, name, models: [{ id, name, reasoning_options }] }]
```

发送时仍然由 host 显式传 `model`，目录只解决"选什么"，不解决"必须选"。

## 3. 测试

| 层 | 新增 | 结果 |
|---|---|---|
| 协议单测 | `models` 命令/帧校验 | 51/51 全量通过 |
| client 集成 | `listModels()` 解析 mock 目录 | 同上 |
| core 集成 | `core.listModels()` | 同上 |
| 真实 e2e | 目录包含 `deepseek-account/deepseek-flash` | **19/19** |

e2e 输出：

```
models: deepseek-account/deepseek-flash, deepseek-account/deepseek-reasoner
PASS  模型目录可读  (1 个 provider)
PASS  目录包含本次使用的模型  (deepseek-account/deepseek-flash)
```

## 4. 遗留

1. 追问卡（`ctx.userQuestions`）。
2. 目录的缓存与失效策略（目前每次显式请求）。
3. UI 选择器接线（仓库外）。

## 5. 复跑

```powershell
$node = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
& $node --test --test-timeout=30000 "test/unit/*.test.mjs" "test/integration/*.test.mjs"
& $node scripts/e2e-core.mjs --report docs/test-rounds/artifacts/core-e2e-round-05.json
```
