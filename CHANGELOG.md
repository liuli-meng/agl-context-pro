# Changelog

## 0.3.4 — 2026-12-17

### 修复

- **Antigravity 2.39.0 兼容：旧发现链找不到 language_server。**
  2.39.0 起 LS 以 hub 模式启动（`--subclient_type hub`），**命令行不再有 `--csrf_token`**，
  改为把会话信息写进 `~/.gemini/antigravity/daemon/hub_<httpPort>.json`
  （`{ pid, httpsPort, httpPort, lsVersion, csrfToken }`）。旧 discovery（PowerShell CIM
  抓进程命令行取 `--csrf_token`）在 2.39.0 上返回空 → 扩展/状态栏永远「未发现 language_server」。
  现在 `discover()` 先读 hub 文件（按 mtime 最新优先 + RPC 探活排除残留文件），
  旧 CIM 链保留作 <2.39 兜底。实测 2.39.0 上 `node lsclient.js` 恢复正常。

- **桌面面板在 2.39.0 上拿不到 CSRF → 全部 RPC 401。**
  2.39.0 页面 `window.__APP_CONFIG__.csrfToken` 初始是空串（HTML 里就是 `""`），
  主世界 DOM 桥读到空；同时页面 HTML 的 `csrfToken` 外部请求也是空。
  实际 token 在官方页面的同源 localStorage：`agy_session_csrf_token`（实测与 hub 文件里的
  `csrfToken` 一致，隔离世界与主世界共享）。面板新增 `readCsrfFromStorage()` /
  `readCsrfFromCookie()` 兜底，顺序：DOM 桥 → localStorage → cookie → 全局 → hook；
  主世界桥轮询从 10s 放宽到 2min（500ms × 240），兜住官方延迟写入的 token。

- **升级后面板自动恢复：`node inject.js ensure`。**
  官方更新会整体替换 `app.asar`；汉化补丁重打（以官方 `.bak` 为基准重建）同样会冲掉面板。
  2026-12-10 升级 2.39.0 后汉化哨兵自动恢复了汉化，但面板没人重注 → 悬浮面板消失。
  `ensure` 幂等：面板在位不动，缺失才以当前 asar 为基准 install（保留汉化）。

- 模型表补 2.39.0 新条目：**Claude Opus 5.5 (M538) / Claude Sonnet 5.5 (M539)**，
  当前 Pro 账号下为 `disabled`；窗口口径沿用 Claude 160K，官方开放后按实测再调。

### 测试

- 新增 `readHubFiles` 单测（mtime 排序 / 缺字段和坏 JSON 跳过 / 目录不存在不抛）
- 新增 M538 / M539 / `claude-*-5-5-disabled` 窗口断言（lsclient.js 与 panel.js 两边）

### 说明

2.39.0 的 `GetUserStatus` / `GetTokenBase` / `GetAllCascadeTrajectories` /
`GetCascadeTrajectorySteps` 协议与字段位置（`modelUsage` 仍在 `step.metadata`）经实测无变化。

## 0.3.3 — 2026-11-27

### 修复

- **Gemini 4 全系的分母错了：还按 256K 算，实测已经溢出到 148%**。
  Google 在 2026-10-13 ~ 11-18 分四批放出 Gemini 4 家族（Argon / Carbon / Hydrogen / Neon），
  10 天后官方把 Antigravity 的模型列表整批换成新代号，**旧模型表全部失效**：

  | 官方 label | placeholder | 旧代码算出的分母 | 实际 |
  |---|---|---|---|
  | Gemini 4 Hydrogen (XHigh) | `MODEL_PLACEHOLDER_M528` | 256K | **1M** |
  | Gemini 4 Carbon / Neon / Argon | `M670` / `M536` / `M421` | 256K | **1M** |

  本机实测（2026-11-27，Antigravity 2.28.1）：`Gemini 4 Hydrogen (XHigh)` 单会话跑到
  **386,425 tokens 仍未触发压缩** —— 0.3.2 里「平台在 27 万截断」的结论对 Gemini 4 已不成立。
  后果是同一个会话显示 `379,763 / 256,000 = 148.34%`，进度条溢出、状态点永久红灯。

- **判系列不再靠 placeholder 编号，改用官方 `modelId`**。
  官方每次上模型都会整批重排 `MODEL_PLACEHOLDER_Mxx`（10 月是 M318，11 月 Gemini 4 变成
  M525~M528/M536/M670/M421），硬编码编号必然慢半拍。现在 `getUserStatus` 顺手把
  `modelOrAlias.model → config.modelId` 记进缓存，`guessContextLimit` / `limitOf` 用真名
  （`gemini-4-hydrogen-xhigh`）判系列，编号表降级为离线兜底。官方再换编号能自动跟上。

- **首次调用偶发「未发现 language_server」**。`listLsProcesses` 的 PowerShell 冷启动
  超时是 10s，首次加载 CIM/WMI 模块时会被截断成空串，整条发现链直接判「没装 Antigravity」。
  实测同一进程里第一次 `getUserStatus` 失败、紧接着第二次正常。空结果现会再用 20s 重试一次。

### 测试

- 纯函数 19 条（新增 Gemini 4 全系 1M、placeholder 编号表、`modelId` 翻译优先级、
  未知兜底与 `panel.js` 对齐）+ E2E 9 条，全绿

### 说明

Gemini 4 的 1M 是**原生窗口全开**，不是把 3.x 的老结论推翻成「平台不限」——
3.x 的老口径（Flash 256K / Pro 128K）仍然有效，两者在代码里是分开判的。
若后续实测发现 Gemini 4 也在更低处截断，只需调整 `GEMINI4_WINDOW` 一个常量。

## 0.3.2 — 2026-10-03

### 修复

- **分母用错了：把模型「原生窗口」当成了平台「截断阈值」**。
  桌面版面板里 Gemini 系写的是 `1M`，于是显示 `105K / 1M = 11%` 看着毫无压力 ——
  而 Antigravity 平台给 Gemini 3.5~3.8 Flash 的**截断阈值只有 256K**：
  实测压缩点落在 **27.0 ~ 27.9 万**（270124 / 278137 / 278569），实际已用掉四成。
  不只是数字难看 —— 用户在面板显示 11% 的时候，其实已经被自动压缩过一次了。
  - Gemini 3.5~3.8 Flash **256K** · Gemini 3.1 Pro **128K** · Claude 4.6 **160K** · GPT-OSS 120B **80K**
  - `lsclient.js` 与托盘版本来就是对的，**只有 `panel.js` 漏同步**；已补齐并统一口径
  - 未知模型的兜底从「1M」改为「256K」（平台默认模型就是 Flash 系）

### 说明

Gemini 模型原生确实支持 1M 上下文 —— 但那是**模型能力**，不是 Antigravity 里的**可用额度**。
平台在 256K 处截断（IDE 用启发式 tokenizer，估算漂移会让触发点略高于 256K）。
判据来自压缩现场：`CHECKPOINT` 步携带 `checkpoint.sessionSummary`（压缩后的摘要），
其 `retryInfos[0].usage` 记录触发时的真实用量（实测 `input 5849 + cacheRead 265417 = 271266`）。

### 测试

- 纯函数 17 条（新增 6 条 `limitOf` 分支，全部按平台阈值断言）+ E2E 9 条

## 0.3.1 — 2026-10-02

### 修复

- **对话用量口径漏掉缓存命中**：真实上下文改为 `inputTokens + cacheReadTokens + outputTokens`。
  旧实现只算 `input + output`，启用 prompt 缓存后会低估一个数量级
  （实测同一会话：5.3K vs 82K）。
- **对话用量恒为 0**：实测 `modelUsage` 挂在 `PLANNER_RESPONSE` 步上
  （该会话 1049 步：520 个 PLANNER_RESPONSE 全带用量，2 个 CHECKPOINT 一个都不带），
  而解析只认 `CHECKPOINT` → 状态栏的对话段永远不显示。改为两种类型都认。
- **取步接口忽略区间导致 21 倍重复拉取**：`GetCascadeTrajectorySteps` 忽略
  `startIndex`/`endIndex`，任何区间都返回整个会话（实测请求 `[1039,1049]` 仍回 1049 条）。
  桌面版面板曾按 50 一批分批拉 → 拿到 **21 份全量副本（1049 步 → 22029 条）**：
  每 5 秒白拉 20 倍数据，序列回绕（尾 33.5K 掉回首 15.3K）还会**伪造「已压缩」告警**。
  改为单次调用 + 本地尾部截断。
- **进度条与百分比对不上**：`Rules / Skills` 已被 LS 注入进 prompt、包含在 `modelUsage`
  里，进度条再画一段属重复计入。移除该段，明细行标注「已计入」。

### 变更

- 状态栏 / 明细文案：`checkpoints N · input X + output Y`
  → `用量步 N · 新增输入 X + 缓存命中 Y + 输出 Z`
- `conversation` 新增 `cacheReadTokens` / `usageSteps` 字段（`checkpoints` 保留兼容）
- 新增 `tailSteps()`：本地截尾，防大会话刷新时全量遍历
- 新增 `tools/verify-inject.js`：注入后校验 preload 内容与标记唯一性

### 测试

- 24 条（9 E2E + 15 纯函数）。新补：`PLANNER_RESPONSE` 形态、`cacheReadTokens` 计入 `used`、
  `tailSteps` 截尾、以及「重复副本回绕会伪造压缩判定」的回归锁。

## 0.3.0 — 2026-10-01

### 新增
- **官方额度视图（GetUserStatus）**：状态栏 tooltip 与明细弹层展示服务端下发的每模型剩余比例与重置时间、套餐名（Google AI Pro/Ultra/Free）、Credits
  - 数据与云端 `retrieveUserQuotaSummary` 同源，但由本地 LS 带凭据代理——扩展内零 OAuth、零云端请求
  - 处理 proto3 float 0.0 缺省坑：remainingFraction 缺失时按 resetTime 判定（epoch → 满额，未来时间 → 已用尽）
- 测试用例补齐（7 用例）

### 调研来源
- [Hhz0823/ZCode-Antigravity](https://github.com/Hhz0823/ZCode-Antigravity)（开源）：其 Windows 托盘的"5 小时/本周额度、重置时间"来自 Google 云端 quota 接口 + 自建网关 OAuth 代理；本项目改为走 LS 本地 `GetUserStatus` 等价实现
- [AGI-is-going-to-arrive](https://github.com/AGI-is-going-to-arrive/Antigravity-Context-Window-Monitor) 的 `fetchFullUserStatus()` 验证了 `GetUserStatus` 响应结构与 proto3 缺省坑

## 0.2.0 — 2026-10-01

### 新增
- **对话级用量监控**：状态栏新增第二段显示，展示当前 cascade 会话的实际 token 用量与模型上限百分比
  - 数据链路：`GetAllCascadeTrajectories`（带 metadata）→ 最近会话 → `GetCascadeTrajectorySteps` → 末个 CHECKPOINT 的 `modelUsage`
  - 模型上下文上限自动映射：Claude 系 160k / Gemini Pro 128k / Gemini 3.5+ Flash 256k / GPT-OSS 80k
  - 压缩检测：相邻 checkpoint input 骤降 >5000 判定发生过自动压缩，UI 显示 ⚠ 与回落量
  - 明细弹层列出最近 8 个历史会话（状态 / 步数 / 修改时间）
- **截断告警**：上下文预算发生截断（部分 Rules/Skills 未完整注入）时弹警告，同一会话只提醒一次
- **配置项** `aglContext.showConversation`（默认开）：关闭后状态栏只显示预算段
- **测试设施**：`test/mock-ls.js`（自签证书模拟 LS）+ `test/run-tests.js`（6 用例离线 E2E），`npm test` 一键运行
- **CI**：GitHub Actions 工作流（语法检查 + 测试 + VSIX 打包）

### 变更
- 状态栏颜色/告警阈值改为预算与对话两者取最差
- `package.json` 补充 `repository` / `homepage` / `bugs` 字段

## 0.1.0 — 2026-10-01

首个可用版本。

- 预算监控：`GetTokenBase` 全量拆解（总量 / 剩余 / Rules / Skills 逐项 / 截断标志）
- LS 自动发现：PowerShell CIM 提取 `--csrf_token` → netstat 反查端口 → HTTPS 探活筛选，热查询 ~20ms，与 IDE / 桌面版谁启动无关
- 三层展示：状态栏单行 / 悬停 Markdown / QuickPick 逐项明细，概要行一键复制全文
- 离线 VSIX 打包器 `build.py`（纯 Python zipfile，无 vsce 依赖）
