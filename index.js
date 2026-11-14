// dsh-appdev-pipeline —— App 开发多 agent 流水线
//
// 落地主人定稿的框架：7 决策视角（MASTER/规划/产品/开发/审码/核验/记录官）
// + 串行闸（开发写完→审码→核验）+ 反循环四件套（计数器挂环外/硬顶/升级出口/人无环终点）。
//
// 两个 section：
//   appdev:role —— 按 session id 前缀给 6 个子 agent 注入人设卡；主 agent（depth 0）注入 MASTER 纪律。
// 两个工具（挂给每个 agent）：
//   dev_dispatch —— 派活，带串行闸 + 反循环计数器，状态落盘。
//   dev_state —— 查流水线当前状态。
//
// 自包含：不依赖 dsh-soul-md，人设卡内嵌在 cards.js。

import fs from 'node:fs';
import path from 'node:path';
import { 子agent人设卡, MASTER纪律 } from './cards.js';

export const name = 'dsh-appdev-pipeline';
export const inject = ['systemPrompt', 'subagents', 'tools'];

// defineTool：peer 依赖 @deepseek-ai/dsh-tools，插件目录解析不到就原样注册。
let defineTool = (spec) => spec;
try {
  const _t = await import('@deepseek-ai/dsh-tools');
  if (_t && typeof _t.defineTool === 'function') defineTool = _t.defineTool;
} catch { /* 拿不到就用原样 */ }

// ── 数据根目录 + 状态文件 ─────────────────────────────────────────────
const 家 = process.env.DSH_WHALE_HOME || '/home/ubuntu/.dsh';
const 状态目录 = path.join(家, 'appdev-pipeline');
const 状态路径 = path.join(状态目录, '状态.json');
const 槽位上限 = 3;

// ── 角色名 ↔ 前缀映射 ───────────────────────────────────────────────
const 角色别名 = {
  规划: 'planner', planner: 'planner',
  产品: 'product', product: 'product',
  开发: 'developer', developer: 'developer',
  审码: 'reviewer', reviewer: 'reviewer',
  核验: 'verifier', verifier: 'verifier',
  记录官: 'recorder', recorder: 'recorder',
};
const 角色名 = { planner: '规划', product: '产品', developer: '开发', reviewer: '审码', verifier: '核验', recorder: '记录官' };

// ── 状态读写 ────────────────────────────────────────────────────────
function 读状态() {
  try {
    const s = JSON.parse(fs.readFileSync(状态路径, 'utf8'));
    return { 需求: '', 需求id: '', 阶段: 'plan', 计数: { 开发审查: 0, 路线分歧: 0, 改路线: 0 }, 历史: [], ...s };
  } catch {
    return { 需求: '', 需求id: '', 阶段: 'plan', 计数: { 开发审查: 0, 路线分歧: 0, 改路线: 0 }, 历史: [] };
  }
}
function 写状态(状态) {
  try {
    fs.mkdirSync(状态目录, { recursive: true });
    fs.writeFileSync(状态路径, JSON.stringify(状态, null, 2));
  } catch (e) {
    console.error('[appdev-pipeline] 写状态失败:', e?.message);
  }
}

// ── 串行闸（纯函数：判断角色在当前阶段能不能派，返回新阶段或错误）──
const 阶段名 = { plan: '规划拆需求', implement: '开发写码', review: '审码', verify: '核验', done: '完成' };
function 过闸(阶段, 角色, 原因) {
  switch (角色) {
    case 'planner':
      return { ok: true, 新阶段: 'plan' };
    case 'product':
      return { ok: true, 新阶段: 阶段 };
    case 'developer':
      if (原因 === 'spike') return { ok: true, 新阶段: 阶段 }; // 路线验证，不动主线
      if (原因 === '打回') {
        if (阶段 === 'review' || 阶段 === 'verify') return { ok: true, 新阶段: 'implement' };
        return { ok: false, error: `「打回」只在审码(review)或核验(verify)阶段有效，当前是「${阶段名[阶段]}」。` };
      }
      if (阶段 === 'plan' || 阶段 === 'implement') return { ok: true, 新阶段: 'implement' };
      return { ok: false, error: `当前「${阶段名[阶段]}」不能直接派开发写。规划完(plan)才能开写；被打回用 原因='打回'。` };
    case 'reviewer':
      if (阶段 !== 'implement') return { ok: false, error: `审码闸拦下：开发还没写完（当前「${阶段名[阶段]}」）。串行闸：开发写完→先过审码→再核验。` };
      return { ok: true, 新阶段: 'review' };
    case 'verifier':
      if (阶段 !== 'review') return { ok: false, error: `核验闸拦下：审码还没过（当前「${阶段名[阶段]}」）。串行闸：审码通过才轮到核验。` };
      return { ok: true, 新阶段: 'verify' };
    case 'recorder':
      return { ok: true, 新阶段: 阶段 };
    default:
      return { ok: false, error: `未知角色「${角色}」` };
  }
}

// ── 反循环硬顶 ──────────────────────────────────────────────────────
const 硬顶表 = { 开发审查: 3, 路线分歧: 2, 改路线: 2 };
function 硬顶校验(计数) {
  for (const [k, 顶] of Object.entries(硬顶表)) {
    if ((计数[k] ?? 0) >= 顶) {
      return { ok: false, error: `反循环硬顶：${k} 已到 ${顶} 轮，闭环里解决不了了。停止派活，升级到人（带上僵局快照），让人给方向。` };
    }
  }
  return { ok: true };
}

// ── 派活文案模板 ────────────────────────────────────────────────────
function 派活文案(角色, 任务) {
  return [
    `【派活】主 agent（MASTER）交给你「${角色}」一个任务。`,
    ``,
    `任务：${任务}`,
    ``,
    `干完后把最终结果直接说清楚，按你的人设卡里「交回来的东西」的格式：结论 + 关键依据，别写过程流水账。`,
    ``,
    `【踩坑与修复】如果过程中踩了坑、改了做法，必须单独开一节写清楚：踩了什么、怎么修的。`,
  ].join('\n');
}

// ── dev_dispatch 工具 ───────────────────────────────────────────────
function dev_dispatch工具(ctx) {
  return defineTool({
    name: 'dev_dispatch',
    description: [
      '把 App 开发流水线的一个任务派给某个角色子 agent，后台跑，派完立刻返回。',
      '角色：planner(规划)=拆需求钉契约定技术路线；product(产品)=盯需求合理性；developer(开发)=唯一写代码；reviewer(审码)=白盒审代码；verifier(核验)=黑盒验功能；recorder(记录官)=融合回执。',
      '串行闸（硬的）：开发写完→先派审码(reviewer)→过了才派核验(verifier)。审码/核验打回开发用 原因="打回"。',
      '反循环：同一条闭环打回/分歧/改路线会累计计数，到硬顶就拒绝派活、要求升级到人。',
      '新需求开工：填 需求 字段会重置整条流水线状态。',
    ].join(' '),
    parameters: {
      角色: { type: 'string', required: true, description: '派给哪个角色。planner/product/developer/reviewer/verifier/recorder（可用中文：规划/产品/开发/审码/核验/记录官）' },
      任务: { type: 'string', required: true, description: '要派的任务，原样告诉子 agent。必须具体、自包含（子 agent 没有你的上下文）' },
      需求: { type: 'string', description: '可选。新需求开工时填，会重置整条流水线状态（阶段回 plan、计数清零）。同一需求后续派活别再填' },
      原因: { type: 'string', description: '可选。反循环计数用的触发信号：打回（审码/核验打回开发）/ 路线分歧（规划⇄产品僵住）/ 改路线（规划改技术路线）/ spike（规划下派原型验证路线，不动串行闸）' },
      深度: { type: 'number', description: '可选。绝对最大委托深度。不传默认当前深度+4' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          任务id: { type: 'string' },
          结果: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (!value) return [{ type: 'text', text: '派活没返回结果' }];
        if (value.ok) return [{ type: 'text', text: String(value.结果 || '') }];
        return [{ type: 'text', text: `派活失败：${value.error || '未知'}` }];
      },
    },
    async execute(args, exec) {
      let 任务id = '';
      try {
        if (!ctx?.subagents?.startActivation) return { ok: false, error: 'subagents 服务不可用' };
        const parent = exec?.agent;
        if (!parent) return { ok: false, error: '拿不到调用 agent（exec.agent 为空）' };

        const 角色 = 角色别名[String(args?.角色 || '').trim()] || null;
        if (!角色 || !角色名[角色]) {
          return { ok: false, error: `未知角色「${args?.角色}」。可用：planner(规划)/product(产品)/developer(开发)/reviewer(审码)/verifier(核验)/recorder(记录官)` };
        }
        const 任务 = String(args?.任务 || '').trim();
        if (!任务) return { ok: false, error: '任务不能为空' };
        const 原因 = String(args?.原因 || '').trim() || null;

        // 读状态
        const 状态 = 读状态();

        // 新需求开工：重置
        if (args?.需求 && String(args.需求).trim()) {
          状态.需求 = String(args.需求).trim();
          状态.需求id = 'req-' + Date.now().toString(36);
          状态.阶段 = 'plan';
          状态.计数 = { 开发审查: 0, 路线分歧: 0, 改路线: 0 };
        }

        // 串行闸
        const 闸 = 过闸(状态.阶段, 角色, 原因);
        if (!闸.ok) return 闸;

        // 反循环计数（在闸通过后、派活前累加）
        if (原因 === '打回') 状态.计数.开发审查 += 1;
        else if (原因 === '路线分歧') 状态.计数.路线分歧 += 1;
        else if (原因 === '改路线') 状态.计数.改路线 += 1;

        // 硬顶校验（计数到顶就拒绝，升级到人）
        const 顶 = 硬顶校验(状态.计数);
        if (!顶.ok) {
          写状态(状态);
          return { ok: false, error: `${顶.error}\n僵局快照：需求「${状态.需求.slice(0, 40)}」、阶段「${阶段名[状态.阶段]}」、计数 ${JSON.stringify(状态.计数)}。` };
        }

        // 流转阶段
        状态.阶段 = 闸.新阶段;

        // 槽位检查（顶层才数，避免派孙占槽位）
        const 当前深度 = (() => { try { return Number(exec?.agent?.session?.header?.delegationDepth ?? 0) || 0; } catch { return 0; } })();
        if (当前深度 === 0) {
          const 在跑 = 状态.历史.filter((x) => x.状态 === 'running');
          if (在跑.length >= 槽位上限) {
            return { ok: false, error: `槽位满了（${槽位上限} 个任务在跑）：${在跑.map((x) => `${x.角色}（${x.任务id}）`).join('、')}。等一个收工再派。` };
          }
        }

        // 派活
        任务id = 'ad-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
        const childId = `${角色}-${任务id}`;
        const 摘要 = 任务.replace(/\s+/g, ' ').slice(0, 60);

        // 记历史（running）
        状态.历史.push({ 任务id, 角色: 角色名[角色], 阶段: 状态.阶段, 摘要, 状态: 'running', 时间: Date.now() });
        写状态(状态);

        const activation = await ctx.subagents.startActivation({
          provider: 'spawn',
          label: `[appdev] ${角色名[角色]}: ${摘要}`,
          childId,
          request: {
            prompt: [{ type: 'text', text: 派活文案(角色名[角色], 任务) }],
            parent,
            maxDepth: args?.深度 ?? (当前深度 + 4),
          },
          signal: AbortSignal.timeout(90 * 60_000),
          delivery: 'parent',
        });

        // 收工记账（不 await，结算消息会投给 parent）
        const 收工 = activation?.result?.promise ?? activation?.result;
        if (收工 && typeof 收工.then === 'function') {
          收工.then((res) => {
            const s = 读状态();
            const 条 = s.历史.find((x) => x.任务id === 任务id);
            const 文本 = (res?.output || []).map((o) => o?.text || '').join('').slice(0, 200);
            const 成功 = res?.stopReason === 'completed' && 文本;
            if (条) { 条.状态 = 成功 ? 'done' : 'error'; 条.结果 = (文本 || res?.diagnostic || res?.stopReason || '').slice(0, 200); }
            写状态(s);
          }).catch((e) => {
            const s = 读状态();
            const 条 = s.历史.find((x) => x.任务id === 任务id);
            if (条) { 条.状态 = 'error'; 条.结果 = String(e?.message || e || '').slice(0, 200); }
            写状态(s);
          });
        }

        return { ok: true, 任务id, 结果: `已派「${角色名[角色]}」去干活（阶段 → ${阶段名[状态.阶段]}）。任务id ${任务id}。它收工会自己汇报，查进度用 dev_state。` };
      } catch (e) {
        // 遗言：派活中途被掐也要把 running 改成 error，别留幽灵
        if (任务id) {
          const s = 读状态();
          const 条 = s.历史.find((x) => x.任务id === 任务id);
          if (条) { 条.状态 = 'error'; 条.结果 = String(e?.message || e || '').slice(0, 200); }
          写状态(s);
        }
        return { ok: false, error: `派活异常：${e?.message || e}` };
      }
    },
  });
}

// ── dev_state 工具 ──────────────────────────────────────────────────
function dev_state工具(ctx) {
  return defineTool({
    name: 'dev_state',
    description: '查 App 开发流水线的当前状态：需求、阶段、各闭环计数、派活历史。主 agent（MASTER）用它判断下一步派谁、要不要升级到人。',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string' } } },
      render: (_args, value) => [{ type: 'text', text: String(value?.text || '没状态') }],
    },
    async execute() {
      const s = 读状态();
      const 计数 = Object.entries(s.计数 || {}).map(([k, v]) => `${k} ${v}/${硬顶表[k] ?? '—'}`).join('、');
      const 历史 = (s.历史 || []).slice(-10).map((x) => `  [${x.状态 === 'running' ? '跑' : x.状态 === 'done' ? '完' : '错'}] ${x.角色} @ ${x.阶段}：${x.摘要}${x.结果 ? ' → ' + x.结果.slice(0, 40) : ''}`).join('\n');
      const 行 = [
        `需求：${s.需求 ? `「${s.需求}」(${s.需求id})` : '（还没开工，用 dev_dispatch 的 需求 字段开工）'}`,
        `阶段：${阶段名[s.阶段] ?? s.阶段}`,
        `计数：${计数 || '全 0'}`,
        ``,
        `最近派活：`,
        `${历史 || '  （还没派过）'}`,
      ];
      return { text: 行.join('\n') };
    },
  });
}

// ── apply：注册 section + 挂工具 ────────────────────────────────────
export function apply(ctx) {
  // 人设卡 section：按 session id 前缀匹配子 agent；主 agent（depth 0）给 MASTER 纪律。
  const 角色前缀 = Object.keys(子agent人设卡);
  function 匹配角色卡(sid) {
    const 候选 = 角色前缀.filter((p) => sid.startsWith(p + '-')).sort((a, b) => b.length - a.length);
    return 候选[0] ? 子agent人设卡[候选[0]] : null;
  }

  const renderRole = (assembly) => {
    const agent = assembly?.agent;
    const sid = String(agent?.session?.id || '');
    if (!sid) return ''; // 拿不到 session id（异常/特殊组装路径），不注入，别猜它是主 agent
    const 卡 = 匹配角色卡(sid);
    if (卡) return 卡;
    let depth = 0;
    try { depth = Number(agent?.session?.header?.delegationDepth ?? 0) || 0; } catch { /* 忽略 */ }
    if (depth === 0) return MASTER纪律;
    return ''; // 流水线之外的子 agent，不注入
  };

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'appdev:role',
    order: 0.2, // 人格卡(0)之后、记忆注入(0.5)之前
    interpolate: false,
    text: renderRole,
  }), 'appdev-pipeline.role-section');

  // 工具挂到每个 agent（主 + 子），每个工具单独 try。
  const 已挂工具 = new WeakSet();
  ctx.on('agent/created', ({ agent }) => {
    if (!agent?.ctx?.tools?.register) return;
    if (已挂工具.has(agent)) return;
    已挂工具.add(agent);
    const 挂 = (工具) => { try { if (工具?.name) agent.ctx.tools.register(工具); } catch (e) { console.error('[appdev-pipeline] 挂工具失败:', e?.message); } };
    挂(dev_dispatch工具(ctx));
    挂(dev_state工具(ctx));
  });
}
