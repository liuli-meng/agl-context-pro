/**
 * Antigravity 上下文预算 - 纯 Node 实现的 LS 客户端（扩展核心模块）
 *
 * 发现链路（全部本地、只读）：
 *   0. 【2.39+】hub 发现文件：~/.gemini/antigravity/daemon/hub_<httpPort>.json
 *      （pid / httpsPort / httpPort / lsVersion / csrfToken）。
 *      2.39.0 起 LS 以 hub 模式运行，命令行不再带 --csrf_token，只能从这里拿 CSRF。
 *   1. 旧版（<2.39）：PowerShell CIM 找到 language_server.exe 进程 -> 命令行里的 --csrf_token
 *   2. netstat 按 PID 反查监听端口（IDE / 桌面版谁起的 LS 都能找到）
 *   3. 对候选 (端口, CSRF) 探活 HTTPS RPC，首个 200 即命中
 *
 * 为什么不用日志解析端口：IDE 和桌面版的日志目录不同，而 netstat 与谁启动无关。
 * 为什么探活能选对端口：LS 开两个口（HTTPS gRPC + HTTP），
 * 只有 HTTPS 口能完成 TLS 握手，HTTP 口连接直接失败，天然筛选。
 */
'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');

const SERVICE = 'exa.language_server_pb.LanguageServerService';
const CSRF_RE = /--csrf_token[= ]+([0-9a-fA-F-]{36})/;
const APPDIR_RE = /--app_data_dir[= ]+(\S+)/;

// 对话级用量相关（逆向自官方 trajectory 结构）
const STEP_TYPE_CHECKPOINT = 'CORTEX_STEP_TYPE_CHECKPOINT';
const STEP_TYPE_PLANNER = 'CORTEX_STEP_TYPE_PLANNER_RESPONSE';

// ⚠ 2026-10-02 实测：modelUsage 挂在 PLANNER_RESPONSE 步上，CHECKPOINT 步
//   可能一个都不带（该会话 1049 步：520 个 PLANNER_RESPONSE 全带用量，
//   2 个 CHECKPOINT 都不带）。只认 CHECKPOINT 会让对话用量恒为 0 —— 
//   状态栏的对话段会永远不显示。两个类型都认。
const STEP_TYPES_WITH_USAGE = [STEP_TYPE_PLANNER, STEP_TYPE_CHECKPOINT];

const COMPRESSION_MIN_DROP = 5000; // 相邻用量上下文总量下降超此值判定发生过压缩
const STEP_TAIL = 400;             // 只拉会话尾部 400 步：覆盖用量 + 压缩检测，避免大会话拖慢轮询

// ---------------------------------------------------------------- 基础工具

function run(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(cmd, args, {
      windowsHide: true,
      timeout: timeoutMs || 8000,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    }, (err, stdout) => resolve(err ? '' : String(stdout || '')));
  });
}

function rpc(port, csrf, method, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body || {}));
    const req = https.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/' + SERVICE + '/' + method,
      // Node 的 https 默认不走系统代理，天然避开「本地请求被代理劫持 502」的坑
      headers: {
        'Content-Type': 'application/json',
        'X-Codeium-Csrf-Token': csrf,
        'Connect-Protocol-Version': '1',
        'Content-Length': data.length,
      },
      timeout: timeoutMs || 8000,
      rejectUnauthorized: false, // LS 用自签证书
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          reject(new Error('HTTP ' + res.statusCode + ': ' + buf.slice(0, 160)));
          return;
        }
        try {
          resolve(buf ? JSON.parse(buf) : {});
        } catch (e) {
          reject(new Error('JSON 解析失败: ' + e.message));
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.write(data);
    req.end();
  });
}

// ---------------------------------------------------------------- 进程发现

/** 所有 language_server.exe 进程：[{pid, csrf, appDataDir}] */
async function listLsProcesses() {
  const script =
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;' +
    "Get-CimInstance Win32_Process -Filter \"Name='language_server.exe'\" " +
    '| Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress';
  const args = ['-NoProfile', '-NonInteractive', '-Command', script];
  let out = await run('powershell.exe', args, 10000);
  // PowerShell 冷启动偶尔超过 10s（首次加载 CIM/WMI 模块），此时 run() 超时返回空串，
  // 会让整条发现链误判成「没装 Antigravity」。空结果再给一次更宽的机会。
  // ⚠ 2026-11-27 实机复现：同一个进程下第一次 getUserStatus 报「未发现 language_server」，
  //   紧接着第二次就正常 —— 就是这里被超时坑掉的。
  if (!out.trim()) out = await run('powershell.exe', args, 20000);
  if (!out.trim()) return [];

  let parsed;
  try {
    parsed = JSON.parse(out);
  } catch (e) {
    return [];
  }
  // 只有一个结果时 PowerShell 返回对象而非数组
  const arr = Array.isArray(parsed) ? parsed : [parsed];

  const found = [];
  for (const p of arr) {
    const cmd = String(p.CommandLine || '');
    const csrf = cmd.match(CSRF_RE);
    if (!csrf) continue;
    const appdir = cmd.match(APPDIR_RE);
    found.push({
      pid: p.ProcessId,
      csrf: csrf[1],
      appDataDir: appdir ? appdir[1] : '?',
    });
  }
  return found;
}

/** netstat 按 PID 反查 LISTENING 端口 */
async function listeningPorts(pid) {
  const out = await run('netstat.exe', ['-ano'], 8000);
  const ports = new Set();
  const re = new RegExp('\\sTCP\\s+\\S*:(\\d+)\\s+\\S+\\s+LISTENING\\s+' + pid + '\\s*$');
  for (const line of out.split('\n')) {
    const m = line.match(re);
    if (m && m[1] !== '0') ports.add(Number(m[1]));
  }
  return [...ports];
}

// ---------------------------------------------------------------- 发现 + 会话

let session = null; // {port, csrf, pid, appDataDir}

/**
 * 【Antigravity 2.39.0 起】hub 发现文件。
 *
 * 实测（2026-12-17，2.39.0）：language_server.exe 命令行变成
 *   --standalone --subclient_type hub ... --host_bridge_url=http://127.0.0.1:<port>
 *   --read_host_bridge_token_from_stdin
 * 不再有 --csrf_token！LS 启动时把会话写进
 *   %USERPROFILE%\.gemini\antigravity\daemon\hub_<httpPort>.json
 *   { "pid": 28976, "httpsPort": 60141, "httpPort": 60142,
 *     "lsVersion": "2.39.0", "csrfToken": "6e1469d0-..." }
 * 官方界面与扩展都改从这份文件找 LS。旧文件（进程已退）会残留，靠探活甄别。
 */
const HUB_DIRS = [
  path.join(os.homedir(), '.gemini', 'antigravity', 'daemon'),
  path.join(os.homedir(), '.gemini', 'antigravity-ide', 'daemon'),
];

/** 读 hub_*.json：按 mtime 降序返回合法条目（纯 IO，坏文件跳过） */
function readHubFiles(dirs) {
  const list = [];
  for (const dir of dirs || HUB_DIRS) {
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { continue; }
    for (const name of names) {
      if (!/^hub_.+\.json$/.test(name)) continue;
      try {
        const p = path.join(dir, name);
        const st = fs.statSync(p);
        const info = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (!info || !Number(info.httpsPort) || !info.csrfToken) continue;
        list.push({
          pid: Number(info.pid) || 0,
          httpsPort: Number(info.httpsPort),
          httpPort: Number(info.httpPort) || 0,
          lsVersion: String(info.lsVersion || ''),
          csrfToken: String(info.csrfToken),
          mtime: st.mtimeMs,
        });
      } catch (e) { /* 坏文件 / 正被写 */ }
    }
  }
  list.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
  return list;
}

/** 探活所有候选，返回首个可用的会话；全失败返回 null */
async function discover() {
  // 0) 2.39+：hub 发现文件（最新优先；残留旧文件靠 RPC 探活排除）
  for (const h of readHubFiles()) {
    try {
      await rpc(h.httpsPort, h.csrfToken, 'GetTokenBase', {}, 2500);
      session = {
        port: h.httpsPort,
        csrf: h.csrfToken,
        pid: h.pid,
        appDataDir: 'hub' + (h.lsVersion ? ' (v' + h.lsVersion + ')' : ''),
      };
      return session;
    } catch (e) { /* 端口没开 / 不是 LS / CSRF 过期，继续试下一个 */ }
  }
  // 1) 旧版（<2.39）：命令行 --csrf_token + netstat 反查端口
  const procs = await listLsProcesses();
  for (const proc of procs) {
    const ports = await listeningPorts(proc.pid);
    for (const port of ports) {
      try {
        await rpc(port, proc.csrf, 'GetAuthStatus', {}, 2500);
        session = { port, csrf: proc.csrf, pid: proc.pid, appDataDir: proc.appDataDir };
        return session;
      } catch (e) {
        // TLS 握手失败（那是 HTTP 口）或 CSRF 不匹配，继续试下一个
      }
    }
  }
  return null;
}

/** 取当前会话；失效自动重新发现一次。
 *  测试钩子：设置环境变量 AGL_MOCK_SESSION='{"port":n,"csrf":"x"}' 可跳过进程发现。 */
async function getSession() {
  if (session) return session;
  if (process.env.AGL_MOCK_SESSION) {
    try {
      session = JSON.parse(process.env.AGL_MOCK_SESSION);
      return session;
    } catch (e) { /* 非法值则走正常发现 */ }
  }
  return discover();
}

// ---------------------------------------------------------------- 业务封装

/**
 * 拉一次 GetTokenBase 并整理成友好结构。
 * 返回 { ok, total, budget, remaining, percent, truncated, groups, session }
 * 失败返回 { ok:false, error }
 */
async function getContext() {
  let s = await getSession();
  if (!s) return { ok: false, error: '未发现运行中的 language_server（Antigravity / IDE 未启动？）' };

  let raw;
  try {
    raw = await rpc(s.port, s.csrf, 'GetTokenBase', {}, 8000);
  } catch (e) {
    // 会话可能已失效（LS 重启换了端口），重新发现一次再试
    session = null;
    s = await discover();
    if (!s) return { ok: false, error: 'LS 连接失效且重新发现失败' };
    try {
      raw = await rpc(s.port, s.csrf, 'GetTokenBase', {}, 8000);
    } catch (e2) {
      return { ok: false, error: String(e2.message || e2) };
    }
  }

  const base = (raw && raw.customizationTokenBase) || {};
  const total = base.totalTokens || 0;
  const budget = raw.customizationBudget || 0;
  return {
    ok: true,
    total,
    budget,
    remaining: raw.remainingBudget || 0,
    percent: budget ? (100.0 * total / budget) : 0,
    truncated: !!(raw.truncatedCustomizationTokenBase
      && Object.keys(raw.truncatedCustomizationTokenBase).length),
    rulesBudget: raw.rulesBudget || 0,
    rulesRemaining: raw.remainingRulesBudget || 0,
    groups: base.groups || [],
    session: { port: s.port, pid: s.pid, appDataDir: s.appDataDir },
  };
}

// ---------------------------------------------------------------- 对话级用量

/**
 * placeholder → 官方 modelId 的映射缓存（由 getUserStatus 填充）。
 *
 * 为什么需要它：官方 `MODEL_PLACEHOLDER_Mxx` 编号无语义，且每次上新模型都会整批重排
 * （2026-10-02 时是 M16/M35/M318，2026-11 起 Gemini 4 全系换成 M421/M525~M528/M536/M670）。
 * 硬编码编号永远追不上，而 `GetUserStatus` 的每条 config 都带可读的 `modelId`
 * （`gemini-4-hydrogen-xhigh` / `claude-sonnet-4-6`）—— 用真名判系列才能自动跟上。
 * placeholder 表只作「拿不到 modelId 时的离线兜底」。
 */
const aliasModelIds = new Map();
let modelsIndexed = false; // 是否已从 GetUserStatus 建过一次 placeholder → modelId 缓存

const GEMINI4_WINDOW = 1048576; // Gemini 4 全系原生 1M（1,048,576）

/** placeholder 离线兜底表（2026-11-27 实测 GetUserStatus 的完整模型表） */
const PLACEHOLDER_LIMITS = {
  // Gemini 4：Carbon / Neon / Hydrogen(Low~XHigh) / Argon —— 原生 1M
  M670: GEMINI4_WINDOW,                                        // Carbon
  M536: GEMINI4_WINDOW,                                        // Neon
  M421: GEMINI4_WINDOW,                                        // Argon
  M527: GEMINI4_WINDOW, M526: GEMINI4_WINDOW,                  // Hydrogen Low / Medium
  M525: GEMINI4_WINDOW, M528: GEMINI4_WINDOW,                  // Hydrogen High / XHigh
  // Gemini 3.x Flash（平台 256K）
  M318: 256000, M319: 256000, M320: 256000,                    // 3.8 Flash
  M298: 256000, M299: 256000, M300: 256000,                    // 3.7 Flash
  M71: 256000, M72: 256000, M73: 256000,                       // 3.6 Flash
  // Gemini Pro（平台 128K）
  M16: 128000, M36: 128000, M18: 128000, M37: 128000,
  // Claude（平台 160K）
  M35: 160000, M26: 160000,
  // Claude 5.5（2026-12-17 实测 2.39.0 模型表：Opus 5.5=M538 / Sonnet 5.5=M539，
  // 当前 Pro 账号下为 disabled；沿用 Claude 160K 口径，官方开放后按实测再调）
  M538: 160000, M539: 160000,
};

/**
 * 按模型名猜测上下文上限。
 *
 * ⚠ 口径分两代，别混：
 *   · Gemini 3.x 及更早：Antigravity 平台会提前截断（Flash 256K / Pro 128K），
 *     实测压缩点 270124 / 278137 / 278569。
 *   · Gemini 4 全系：**1M 原生窗口全开**。2026-11-27 本机实测 `Gemini 4 Hydrogen (XHigh)`
 *     单会话跑到 386,425 tokens 仍未触发压缩，旧的 256K 结论对新模型已不成立；
 *     若还按 256K 当分母，百分比会算出 148%（溢出），进度条和告警全部失真。
 */
function guessContextLimit(modelId) {
  const raw = String(modelId || '');
  const id = (aliasModelIds.get(raw.toUpperCase()) || raw)
    .toLowerCase().replace(/[^a-z0-9.]+/g, '-');

  // 1) Gemini 4 全系（Carbon / Neon / Hydrogen / Argon）
  if (id.includes('gemini-4') || id.includes('gemini4')) return GEMINI4_WINDOW;

  // 2) Claude 系（平台按 160K 计）
  if (id.includes('claude') || id.includes('opus')
      || id.includes('sonnet') || id.includes('haiku')) return 160000;

  // 3) GPT-OSS
  if (id.includes('gpt') || id.includes('oss')) return 80000;

  // 4) Gemini 3.x：Pro 128K，3.5+ Flash 256K
  if (id.includes('gemini')) {
    if (id.includes('pro')) return 128000;
    const v = id.match(/gemini-3[-.](\d+)/);
    const minor = v ? parseInt(v[1], 10) : NaN;
    return (!Number.isNaN(minor) && minor >= 5) ? 256000 : 128000;
  }

  // 5) placeholder 离线兜底
  const ph = id.match(/model-placeholder-(m\d+)/);
  if (ph) {
    const hit = PLACEHOLDER_LIMITS[ph[1].toUpperCase()];
    if (hit) return hit;
  }
  return 256000; // 平台默认模型（Flash 系）
}

/** 解析 GetAllCascadeTrajectories 响应 → 按最近修改降序的会话数组（纯函数，可测） */
function parseTrajectories(summaries) {
  return Object.entries(summaries || {}).map(([cascadeId, d]) => {
    let model = '';
    for (const latest of [d.latestTaskBoundaryStep, d.latestNotifyUserStep]) {
      const meta = latest && latest.step && latest.step.metadata;
      if (meta) {
        if (meta.generatorModel) model = meta.generatorModel;
        if (meta.requestedModel && meta.requestedModel.model) model = meta.requestedModel.model;
      }
    }
    return {
      cascadeId,
      summary: d.summary || cascadeId,
      status: d.status || '',
      stepCount: d.stepCount || 0,
      lastModifiedTime: d.lastModifiedTime || '',
      model,
    };
  }).sort((a, b) => (b.lastModifiedTime || '').localeCompare(a.lastModifiedTime || ''));
}

/**
 * 本地截尾。
 *
 * ⚠ 实测（2026-10-02，Antigravity 2.19.1）：`GetCascadeTrajectorySteps`
 *   **忽略 startIndex / endIndex** —— 请求 `[1039,1049]` 回来的仍是完整 1049 条，
 *   所以下面那个 start/endIndex 只是「万一将来支持」的保险，别指望它省流量。
 *   上万步的大会话每 5 秒全量遍历纯属浪费，这里在本地只留尾部 STEP_TAIL 步：
 *   取最新 modelUsage、做近段压缩检测都够用。
 */
function tailSteps(steps, cap) {
  const arr = Array.isArray(steps) ? steps : [];
  const n = cap > 0 ? cap : STEP_TAIL;
  return arr.length > n ? arr.slice(arr.length - n) : arr;
}

/** 解析 steps 数组 → 对话用量（纯函数，可测） */
function parseConversationSteps(steps) {
  let lastUsage = null;
  let prevCtx = -1;
  let compressed = false;
  let compressionDrop = 0;
  let usageSteps = 0;
  let toolOutputTokens = 0;
  for (const step of steps || []) {
    const type = step.type || '';
    const meta = step.metadata || {};
    if (STEP_TYPES_WITH_USAGE.includes(type)) {
      const mu = meta.modelUsage;
      if (mu) {
        const inputTokens = parseInt(String(mu.inputTokens || '0'), 10) || 0;
        const cacheReadTokens = parseInt(String(mu.cacheReadTokens || '0'), 10) || 0;
        const outputTokens = parseInt(String(mu.outputTokens || '0'), 10) || 0;
        // 真实上下文 = 未命中的新增输入 + 命中的缓存部分 + 本轮输出
        // （inputTokens 单独一个数只是「本轮增量」，不是上下文规模）
        const ctx = inputTokens + cacheReadTokens + outputTokens;
        if (ctx > 0) {
          if (prevCtx > 0 && ctx < prevCtx
              && (prevCtx - ctx) > COMPRESSION_MIN_DROP) {
            compressed = true;
            compressionDrop = prevCtx - ctx;
          }
          prevCtx = ctx;
          lastUsage = { inputTokens, cacheReadTokens, outputTokens, ctx, model: mu.model || '' };
          usageSteps++;
        }
      }
    } else if (meta.toolCallOutputTokens) {
      toolOutputTokens += meta.toolCallOutputTokens;
    }
  }
  return { lastUsage, compressed, compressionDrop, usageSteps, toolOutputTokens };
}

/**
 * 拉取对话级用量：最新 cascade 会话 + 其余会话摘要。
 * 返回 { ok, conversation, others, session }，失败 { ok:false, error }。
 * conversation: { cascadeId, summary, status, stepCount, lastModifiedTime,
 *                 model, used, limit, percent, checkpoints,
 *                 inputTokens, outputTokens, toolOutputTokens,
 *                 compressed, compressionDrop }
 */
async function getConversation() {
  let s = await getSession();
  if (!s) return { ok: false, error: '未发现运行中的 language_server' };

  // 分母判定依赖官方模型表（placeholder → modelId）。状态栏/面板可能先于额度查询跑起来，
  // 缓存空着就只能落到 placeholder 兜底表 —— 这里补一次，保证第一帧就按真名算。
  // 只在没建过缓存时触发一次，之后零额外开销。
  if (!modelsIndexed) await getUserStatus();

  let list;
  try {
    // 请求体必须带 metadata，否则返回空 {}（官方扩展同样如此）
    list = await rpc(s.port, s.csrf, 'GetAllCascadeTrajectories',
      { metadata: { ideName: 'antigravity', extensionName: 'antigravity' } }, 10000);
  } catch (e) {
    session = null;
    s = await discover();
    if (!s) return { ok: false, error: 'LS 连接失效且重新发现失败' };
    try {
      list = await rpc(s.port, s.csrf, 'GetAllCascadeTrajectories',
        { metadata: { ideName: 'antigravity', extensionName: 'antigravity' } }, 10000);
    } catch (e2) {
      return { ok: false, error: String(e2.message || e2) };
    }
  }

  const convs = parseTrajectories(list && list.trajectorySummaries);
  if (!convs.length) {
    return { ok: true, conversation: null, others: [], session: { port: s.port } };
  }

  const cur = convs[0];
  let stepsResp;
  try {
    // start/endIndex 会被 LS 忽略（见 tailSteps 注释），真正生效的是本地截尾
    const start = Math.max(0, cur.stepCount - STEP_TAIL);
    stepsResp = await rpc(s.port, s.csrf, 'GetCascadeTrajectorySteps',
      { cascadeId: cur.cascadeId, startIndex: start, endIndex: cur.stepCount }, 15000);
  } catch (e) {
    return { ok: false, error: 'GetCascadeTrajectorySteps: ' + String(e.message || e) };
  }

  const p = parseConversationSteps(tailSteps((stepsResp && stepsResp.steps) || []));
  const model = (p.lastUsage && p.lastUsage.model) ? p.lastUsage.model : cur.model;
  const limit = guessContextLimit(model);
  const inputTokens = p.lastUsage ? p.lastUsage.inputTokens : 0;
  const cacheReadTokens = p.lastUsage ? p.lastUsage.cacheReadTokens : 0;
  const outputTokens = p.lastUsage ? p.lastUsage.outputTokens : 0;
  // ⚠ 口径必须与桌面版面板、托盘版一致：真实上下文 = 新增输入 + 缓存命中 + 本轮输出。
  //   漏掉 cacheReadTokens 会把上下文规模低估一个数量级（实测 4.9K vs 33.5K）。
  const used = inputTokens + cacheReadTokens + outputTokens;

  return {
    ok: true,
    conversation: {
      cascadeId: cur.cascadeId,
      summary: cur.summary,
      status: cur.status,
      stepCount: cur.stepCount,
      lastModifiedTime: cur.lastModifiedTime,
      model,
      used,
      limit,
      percent: limit ? (100.0 * used / limit) : 0,
      // 语义已从「checkpoint 数量」改为「带用量的步数」（旧的恒为 0）；
      // usageSteps 是新名字，checkpoints 保留给老调用方
      checkpoints: p.usageSteps,
      usageSteps: p.usageSteps,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      toolOutputTokens: p.toolOutputTokens,
      compressed: p.compressed,
      compressionDrop: p.compressionDrop,
    },
    others: convs.slice(1, 9),
    session: { port: s.port },
  };
}

// ---------------------------------------------------------------- 官方额度（GetUserStatus）

/**
 * 拉取官方额度视图：每模型剩余比例 + 重置时间 + 套餐 + Credits。
 * 与 ZCode-Antigravity 走云端 retrieveUserQuotaSummary 同源同效，
 * 但 LS 已带凭据代理，扩展内一个 RPC 即可，无需 OAuth / 网关。
 * 返回 { ok, plan, credits, models, session }，失败 { ok:false, error }。
 * models: [{ model, label, remainingPercent, resetTime, isDefault }]
 */
async function getUserStatus() {
  let s = await getSession();
  if (!s) return { ok: false, error: '未发现运行中的 language_server' };

  const body = { metadata: { ideName: 'antigravity', extensionName: 'antigravity' } };
  let raw;
  try {
    raw = await rpc(s.port, s.csrf, 'GetUserStatus', body, 10000);
  } catch (e) {
    session = null;
    s = await discover();
    if (!s) return { ok: false, error: 'LS 连接失效且重新发现失败' };
    try {
      raw = await rpc(s.port, s.csrf, 'GetUserStatus', body, 10000);
    } catch (e2) {
      return { ok: false, error: String(e2.message || e2) };
    }
  }

  const us = (raw && raw.userStatus) || {};
  const configs = (us.cascadeModelConfigData && us.cascadeModelConfigData.clientModelConfigs) || [];

  // 顺手记下 placeholder → 官方 modelId，供 guessContextLimit 判窗口（见 aliasModelIds）。
  // 只要面板/状态栏跑过一次额度查询，后面的对话用量就能按真名算分母，官方换编号自动跟上。
  for (const c of configs) {
    const alias = String((c.modelOrAlias && c.modelOrAlias.model) || '');
    const real = String(c.modelId || '');
    if (alias && real) aliasModelIds.set(alias.toUpperCase(), real);
  }

  // proto3 float 0.0 不序列化的坑：remainingFraction 缺失时，
  // resetTime 是 epoch → 额度未动（满），是真实未来时间 → 已用尽（0）
  const resolveFraction = (q) => {
    if (!q) return 1;
    if (q.remainingFraction != null) return q.remainingFraction;
    const rt = q.resetTime || '';
    return (!rt || rt === '1970-01-01T00:00:00Z') ? 1 : 0;
  };

  const models = configs.map((c) => ({
    model: (c.modelOrAlias && c.modelOrAlias.model) || '',
    label: c.label || '',
    remainingPercent: Math.round(resolveFraction(c.quotaInfo) * 1000) / 10,
    resetTime: (c.quotaInfo && c.quotaInfo.resetTime) || '',
    isDefault: !!(us.cascadeModelConfigData && us.cascadeModelConfigData.defaultOverrideModelConfig
      && us.cascadeModelConfigData.defaultOverrideModelConfig.modelOrAlias
      && us.cascadeModelConfigData.defaultOverrideModelConfig.modelOrAlias.model === (c.modelOrAlias && c.modelOrAlias.model)),
  })).filter((m) => m.model && m.label);

  const planInfo = us.planStatus && us.planStatus.planInfo;
  const credits = (us.userTier && us.userTier.availableCredits) || [];

  modelsIndexed = true; // 模型表已建，getConversation 不必再补拉

  return {
    ok: true,
    plan: (planInfo && (planInfo.displayName || planInfo.name)) || '',
    credits,
    models,
    session: { port: s.port },
  };
}

// ---------------------------------------------------------------- 展示格式化

/** 1673 -> "1.7k"，20000 -> "20k" */
function fmtNum(n) {
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
  return String(n);
}

/** 状态点：<65 蓝 / <85 橙 / 其余红 */
function statusDot(percent) {
  if (percent >= 85) return '🔴';
  if (percent >= 65) return '🟠';
  return '🔵';
}

module.exports = {
  getContext, getConversation, getUserStatus, discover, rpc,
  parseTrajectories, parseConversationSteps, tailSteps, guessContextLimit,
  readHubFiles,
  fmtNum, statusDot, SERVICE,
};

// 直接 node lsclient.js 时自测
if (require.main === module) {
  (async () => {
    console.log('发现 LS…');
    const ctx = await getContext();
    if (!ctx.ok) {
      console.log('失败:', ctx.error);
      return;
    }
    console.log(`会话: 端口 ${ctx.session.port}, PID ${ctx.session.pid}, app_data_dir=${ctx.session.appDataDir}`);
    console.log(`上下文: ${ctx.total} / ${ctx.budget} (${ctx.percent.toFixed(1)}%), 剩余 ${ctx.remaining}${ctx.truncated ? ' ⚠已截断' : ''}`);
    for (const g of ctx.groups) {
      console.log(`  [${g.name}] ${g.numTokens}`);
      for (const ch of (g.children || [])) {
        console.log(`      ${String(ch.numTokens).padStart(6)}  ${ch.name}`);
      }
    }
    console.log('\n---- 对话级用量 ----');
    const conv = await getConversation();
    if (!conv.ok) {
      console.log('失败:', conv.error);
      return;
    }
    if (!conv.conversation) {
      console.log('尚无任何 cascade 会话');
      return;
    }
    const c = conv.conversation;
    console.log(`会话: ${c.summary} (${c.cascadeId.slice(0, 8)}…, 状态 ${c.status}, ${c.stepCount} 步)`);
    console.log(`模型: ${c.model || '?'} → 上限 ${c.limit}`);
    console.log(`用量: ${c.used} / ${c.limit} (${c.percent.toFixed(1)}%)`
      + ` [input ${c.inputTokens} + output ${c.outputTokens} + 工具输出≈${c.toolOutputTokens}]`);
    console.log(`checkpoints: ${c.checkpoints}${c.compressed ? ` · ⚠检测到压缩（回落 ${c.compressionDrop}）` : ''}`);
    if (conv.others.length) {
      console.log(`其他会话 ${conv.others.length} 个:`);
      for (const o of conv.others) {
        console.log(`  - ${o.summary.slice(0, 40)} (${o.status}, ${o.stepCount} 步, ${o.lastModifiedTime.slice(0, 16)})`);
      }
    }
  })();
}
