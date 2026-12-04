/**
 * inject-preview.test.ts · 注入成品预览（`mdcg_inject_preview`，仅调试）守卫
 *
 * 被守卫的不变量
 * --------------
 *   A 开关：`memory.injectDebug` OR env `MDCG_INJECT_DEBUG=1`（任一为真即开）；
 *     缺省 false，且缺省值写进 schema 的 memory 默认对象。
 *   B 注册时机：关闭时**完全不注册**（不是注册后拒绝）——工具目录零影响；
 *     开启时注册且**可调用**，返回值就是定稿结构
 *     `{ok, session, blocks:[{label,body,chars}], total_chars, diagnostics}`。
 *   C 同一内核：预览正文与真实注入**逐字一致**（两条投递通道各验一次）。
 *   D 零副作用（本任务的硬验收点）：
 *      D1 连续预览 N 次，结果逐字段相同（预览自身不累积状态）；
 *      D2 预览 N 次后真注入与「0 次预览」的真注入**逐字相同**——即预览没有吃掉
 *         `injectSeen` 的「同一条最多贴 2 次」配额；
 *      D3 diagnostics.state_advanced 恒为 false（预览面）。
 *   E 诊断能回答「为什么这块是空的」：disabled / empty / fail-closed / error 各有
 *     可读的 skip_reason；脱敏、截断、去重的读数可直接看出来源。
 *
 * ⚠️ 本文件**不** import 既有测试（同形态自建 harness）；auditPath 一律指向 tmpdir
 *    ——绝不得写真实 ~/.dsh，也绝不起 python（注册面测试用 mdcg.enabled=false）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import {
  installMemoryHooks,
  type MemoryHooksOptions,
  type MemoryHooksDisposer,
} from '../src/hooks.ts'
import {
  Config,
  apply as pluginApply,
  inject as pluginInject,
  injectDebugEnabled,
  name as pluginName,
} from '../src/index.ts'
import { INJECT_PREVIEW_TOOL, renderInjectPreview } from '../src/tools.ts'
import { escapePromptBraces, renderUntrustedMemoryBlock } from '../src/lib/prompt_safety.ts'
import { noteSession } from '../src/lib/session_state.ts'

// ─────────────────────────────────────────────────────────── 公共 harness

interface Assembly { contexts: Array<{ name: string; text: string }>; variables: Record<string, string> }
type AssembleHandler = (a: Assembly, c: unknown, n: () => Promise<unknown>) => Promise<unknown>
type PreStepHandler = (p: unknown, n: () => Promise<unknown>) => Promise<unknown>

interface SentMessage { content: Array<{ type: string; text: string }> }

/** 与注入内核同形的图替身：`extra.session` 在场 → 召回时间线；否则 → 身份层。
 *  每个实例自带独立数据，避免用例间互相污染。 */
function makeGraph(cfg: {
  recallItems?: Array<Record<string, unknown>>
  identityItems?: Array<Record<string, unknown>>
  recent?: Array<Record<string, unknown>>
  degraded?: string[]
  readItems?: Array<Record<string, unknown>>
  timelineThrows?: boolean
} = {}) {
  const calls = { timeline: 0, read: 0, sessionRecall: 0 }
  return {
    calls,
    isReady: (): boolean => true,
    async timeline(limit?: number, extra: Record<string, unknown> = {}) {
      calls.timeline += 1
      if (cfg.timelineThrows) throw new Error('图客户端炸了')
      const items = extra['session'] !== undefined
        ? (cfg.recallItems ?? [])
        : (cfg.identityItems ?? [])
      return { count: items.length, limit: limit ?? 4, items }
    },
    async read() {
      calls.read += 1
      return { ok: true, results: cfg.readItems ?? [] }
    },
    async sessionRecall() {
      calls.sessionRecall += 1
      return { ok: true, recent: cfg.recent ?? [], degraded: cfg.degraded ?? [] }
    },
    async remember() { return { ok: true } },
  }
}

/** 装一套 hooks（假的 ctx：只收事件监听），返回预览入口与两条投递通道。 */
function makeHarness(graph: object, overrides: Partial<MemoryHooksOptions> = {}) {
  const assembleHandlers: AssembleHandler[] = []
  const preStepHandlers: PreStepHandler[] = []
  const logs: Array<{ level: string; text: string }> = []
  const ctx = {
    logger: {
      info: (m: string) => { logs.push({ level: 'info', text: String(m) }) },
      warn: (m: string) => { logs.push({ level: 'warn', text: String(m) }) },
    },
    on(ev: string, fn: unknown) {
      if (ev === 'system-prompt/assemble') assembleHandlers.push(fn as AssembleHandler)
      else if (ev === 'agent/pre-step') preStepHandlers.push(fn as PreStepHandler)
    },
  }
  const handle: MemoryHooksDisposer = installMemoryHooks(ctx as never, graph as never, {
    userMessage: true, assistantMessage: false, toolResult: false,
    importance: 0.6, autoRecall: true, autoRecallLimit: 4, desensitize: false,
    // 落盘审计指向 tmpdir：本文件不测审计面，但绝不得写真实 ~/.dsh。
    auditPath: join(tmpdir(), 'dsh-hook-audit-inject-preview.json'),
    ...overrides,
  })
  /** 真实注入（message 通道）：返回本步**实际下发**的块正文（未包裹）。 */
  const preStep = async (sid = 'sess_P'): Promise<Array<{ label: string; text: string }>> => {
    assert.ok(preStepHandlers[0], '缺省通道应注册 agent/pre-step 监听')
    const decision = await preStepHandlers[0](
      { agent: { session: { id: sid } }, turn: 1, step: 1, signal: { aborted: false } },
      async () => ({ kind: 'enter', messages: [] }),
    ) as { kind: string; messages: SentMessage[] }
    return (decision.messages ?? []).map((m) => ({
      label: String(m.content[0]?.text ?? '').slice(0, 40),
      text: String(m.content[0]?.text ?? ''),
    }))
  }
  /** 真实注入（context 通道）：返回 contexts 里的整段文本。 */
  const assemble = async (): Promise<Assembly> => {
    const a: Assembly = { contexts: [], variables: {} }
    for (const handler of assembleHandlers) await handler(a, { agent: { session: { id: 'sess_P' } } }, async () => a)
    return a
  }
  return { handle, preStep, assemble, logs }
}

const RECALL_ITEMS = [
  { id: 'n1', layer: 'contextual', start: 1, end: 2, preview: '记忆甲：用户喜欢猫' },
  { id: 'n2', layer: 'knowledge', start: 3, end: 4, preview: '记忆乙：项目在改注入通道' },
]
const IDENTITY_ITEMS = [
  { id: 's1', layer: 'self', preview: '我是灵枢，长期维护者身份' },
  { id: 's2', layer: 'anchor', preview: '价值观：宁少注入不误导' },
]
const WINDOW_ITEMS = [
  { role: 'user', text: '窗口条目一', t: 1_700_000_000, session: 'sess_P', sensitivity: 'private' },
]

/** 通道包裹件（宿主侧真正看到的那段文本）：与 hooks 内两处 push 站点同构。 */
const wrap = (label: string, body: string): string =>
  escapePromptBraces(renderUntrustedMemoryBlock(label + '\n' + body))

// ─────────────────────────────────────────────────────────── A 开关判据

test('A1 开关判据：配置 OR env，任一为真即开；缺省关', () => {
  const saved = process.env.MDCG_INJECT_DEBUG
  try {
    delete process.env.MDCG_INJECT_DEBUG
    assert.equal(injectDebugEnabled(undefined), false, '无配置无 env → 关')
    assert.equal(injectDebugEnabled({}), false, '空配置 → 关')
    assert.equal(injectDebugEnabled({ injectDebug: false }), false, '显式 false → 关')
    assert.equal(injectDebugEnabled({ injectDebug: true }), true, '配置 true → 开')
    for (const raw of ['1', 'true', 'TRUE', ' on ', 'On']) {
      process.env.MDCG_INJECT_DEBUG = raw
      assert.equal(injectDebugEnabled({ injectDebug: false }), true, `env=${JSON.stringify(raw)} → 开`)
    }
    for (const raw of ['', '0', 'false', 'off', 'yes']) {
      process.env.MDCG_INJECT_DEBUG = raw
      assert.equal(injectDebugEnabled({ injectDebug: false }), false, `env=${JSON.stringify(raw)} → 关`)
    }
  } finally {
    if (saved === undefined) delete process.env.MDCG_INJECT_DEBUG
    else process.env.MDCG_INJECT_DEBUG = saved
  }
})

test('A2 schema 缺省：memory.injectDebug=false（默认面零变化）', () => {
  const cfg = (Config as unknown as (input: unknown) => { memory: { injectDebug?: boolean } })({})
  assert.equal(cfg.memory.injectDebug, false)
})

// ─────────────────────────────────────────────────────────── B 注册时机

/** 最小宿主：ToolRuntime + 本插件；`mdcg.enabled=false` ⇒ 不 spawn python。
 *  本组只测**注册面**（工具目录是否出现该工具），取数面在 C 组用替身直接测内核。 */
async function mountPlugin(injectDebug: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'lingshu-inject-preview-'))
  const root = new Context()
  // ToolRuntime 的 inject 是 ['systemPrompt']：缺它则服务永不 provide，
  // `root.tools` 为 undefined（本用例会静默变成「什么都没注册」）。
  const promptFiber = await root.plugin(SystemPrompt)
  const toolsFiber = await root.plugin(ToolRuntime)
  const pluginFiber = await root.plugin(
    { name: pluginName, inject: pluginInject, Config, apply: pluginApply },
    {
      python: 'python3',
      moduleArgs: ['-m', 'md_cg.mcp_server'],
      mdcg: { enabled: false },
      tools: 'core',
      memory: {
        // 真实 apply 会装 hooks：审计路径必须指到 tmpdir（绝不得写真实 ~/.dsh）。
        auditPath: join(dir, 'hook-audit.json'),
        injectDebug,
      },
      toolCallTimeoutMs: 5_000,
      maxRetryDelayMs: 1_000,
    },
  )
  return {
    root,
    // cordis：未 inject 的属性访问会抛，`get()` 是安全读法（与 src/index.ts 同口径）。
    names: (): string[] => {
      const tools = root.get('tools') as unknown as
        | { schemas(): Array<{ name: string }> }
        | undefined
      return tools ? tools.schemas().map((s) => s.name) : []
    },
    dispose: async () => {
      await pluginFiber.dispose()
      await toolsFiber.dispose()
      await promptFiber.dispose()
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* tmp 由系统清理 */ }
    },
  }
}

test('B1 injectDebug=false（缺省）：mdcg_inject_preview 完全不注册，工具目录零影响', async () => {
  const host = await mountPlugin(false)
  try {
    const names = host.names()
    assert.equal(names.includes(INJECT_PREVIEW_TOOL), false, '关闭时不得出现预览工具')
    assert.deepEqual(names, [], 'mdcg 关闭时工具目录应为空——关闭开关不引入任何工具')
  } finally {
    await host.dispose()
  }
})

test('B2 injectDebug=true：注册成功、可调用、返回值是定稿结构', async () => {
  const host = await mountPlugin(true)
  try {
    assert.deepEqual(host.names(), [INJECT_PREVIEW_TOOL], '开启时恰好注册这一个调试工具')
    const tools = host.root.get('tools') as unknown as {
      execute(input: Record<string, unknown>): Promise<{ isError: boolean; value: unknown; content: Array<{ type: string; text?: string }> }>
    }
    const r = await tools.execute({
      callId: 'call-inject-preview-1' as never,
      name: INJECT_PREVIEW_TOOL,
      arguments: {},
      signal: new AbortController().signal,
    })
    assert.equal(r.isError, false, '调用不应失败')
    const value = r.value as {
      ok: boolean
      session: string
      blocks: Array<{ label: string; body: string; chars: number }>
      total_chars: number
      diagnostics: Record<string, unknown>
    }
    assert.deepEqual(Object.keys(value).sort(),
      ['blocks', 'diagnostics', 'ok', 'session', 'total_chars'].sort(), '返回值字段与定稿一致')
    assert.equal(Array.isArray(value.blocks), true)
    assert.equal(typeof value.total_chars, 'number')
    // 本宿主 mdcg.enabled=false：诚实返回「没有可取数的图」，而不是伪造空块。
    assert.equal(value.ok, false)
    assert.equal(typeof (value.diagnostics as { error?: unknown }).error, 'string')
    const text = r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n')
    assert.ok(text.includes('【注入块正文预览】'), '渲染面应给出可读抬头')
    assert.ok(text.includes('只到块正文'), '抬头必须写明边界（不是模型看到的最终字节）')
    assert.ok(text.includes('diagnostics'), '渲染面应带诊断')
  } finally {
    await host.dispose()
  }
})

// ─────────────────────────────────────────────────────────── C 同一内核 + 零副作用

test('C1 预览正文与真实注入逐字一致（message 通道）', async () => {
  const graph = makeGraph({ recallItems: RECALL_ITEMS, identityItems: IDENTITY_ITEMS, recent: WINDOW_ITEMS })
  const h = makeHarness(graph, { autoRecallIdentity: true })
  const preview = await h.handle.previewInjection({ session: 'sess_C' })
  assert.equal(preview.ok, true, '预览应成功')
  const { diagnostics } = preview
  assert.ok(!('error' in diagnostics), '成功形态不该带 error')
  assert.equal(diagnostics.state_advanced, false, '预览不得推进状态')
  assert.equal(preview.blocks.length, 3, '三块都应产出（召回 / 身份 / 窗口）')

  // 真注入必须**晚于**预览：预览不推进配额，故两者起点相同 ⇒ 逐字可比。
  const sent = await h.preStep('sess_C')
  assert.equal(sent.length, preview.blocks.length, '真实注入块数应与预览一致')
  preview.blocks.forEach((b, i) => {
    assert.equal(sent[i]!.text, wrap(b.label, b.body), `第 ${i + 1} 块正文必须与预览逐字相同`)
  })
})

test('C1b 预览正文与真实注入逐字一致（context 旧通道，同一内核）', async () => {
  const graph = makeGraph({ recallItems: RECALL_ITEMS, recent: WINDOW_ITEMS })
  const h = makeHarness(graph, { injectVia: 'context' })
  const preview = await h.handle.previewInjection({ session: 'sess_P' })
  const a = await h.assemble()
  assert.equal(a.contexts.length, preview.blocks.length)
  preview.blocks.forEach((b, i) => {
    // 首轮 deltaBlock 必为 full：label + '\n' + body，再过 wrap。
    assert.equal(a.contexts[i]!.text, wrap(b.label, b.body),
      `contexts 第 ${i + 1} 块必须与预览逐字相同`)
  })
})

test('C2 零副作用：连续预览不累积、且不吃真实去重配额（硬验收点）', async () => {
  // 对照组：0 次预览，直接真注入。
  const control = makeHarness(makeGraph({ recallItems: RECALL_ITEMS }), { contextWindow: { enabled: false, turns: 10 } })
  const controlFirst = await control.preStep('sess_Q')
  assert.equal(controlFirst.length, 1, '对照组首轮应有召回块')

  // 试验组：先连预览 5 次，再真注入。
  const subject = makeHarness(makeGraph({ recallItems: RECALL_ITEMS }), { contextWindow: { enabled: false, turns: 10 } })
  const first = await subject.handle.previewInjection({ session: 'sess_Q' })
  for (let i = 2; i <= 5; i += 1) {
    const again = await subject.handle.previewInjection({ session: 'sess_Q' })
    assert.deepEqual(again, first, `第 ${i} 次预览必须与第 1 次逐字段相同（预览自身不累积状态）`)
  }
  const dedupe = (r: typeof first): number => {
    const d = r.diagnostics as { blocks: Array<{ kind: string; dedupe_dropped: number; kept_items: number }> }
    return d.blocks.find((b) => b.kind === 'recent-memory')!.dedupe_dropped
  }
  assert.equal(dedupe(first), 0, '5 次预览期间去重丢弃必须恒为 0（配额未被消耗）')

  const subjectFirst = await subject.preStep('sess_Q')
  assert.deepEqual(subjectFirst, controlFirst,
    '预览 5 次后的真注入必须与 0 次预览逐字相同（若预览吃了 injectSeen 配额，这里会红）')

  // 反向对照（决定性）：真注入各 1 次后，两边配额都应只推进 1，仍未到 cap=2。
  const after = await subject.handle.previewInjection({ session: 'sess_Q' })
  assert.equal(dedupe(after), 0, '真注入 1 次后同一条仍在配额内（cap=2）——读数与对照组一致')
})

test('C3 预览是纯读：图调用次数只增不减、graph 只被读方法访问', async () => {
  const graph = makeGraph({ recallItems: RECALL_ITEMS, recent: WINDOW_ITEMS })
  const h = makeHarness(graph, { autoRecallIdentity: true })
  await h.handle.previewInjection({ session: 'sess_R' })
  assert.deepEqual(
    { timeline: graph.calls.timeline, read: graph.calls.read, sessionRecall: graph.calls.sessionRecall },
    { timeline: 2, read: 0, sessionRecall: 1 },
    '一次预览 = 召回时间线 1 + 身份时间线 1 + 会话窗口 1（无 queryText 时不发 read）',
  )
})

// ─────────────────────────────────────────────────────────── D 结构 / 诊断

test('D1 结构与诊断：字段齐备，空块原因可读', async () => {
  const graph = makeGraph({ recallItems: [] })
  const h = makeHarness(graph)  // 默认：identity 关、contextWindow 开（空窗口）
  const r = await h.handle.previewInjection({ session: 'sess_S' })
  assert.equal(r.ok, true)
  assert.equal(r.session, 'sess_S')
  assert.deepEqual(r.blocks, [], '无条目 ⇒ 零块（真实注入同样不下发）')
  assert.equal(r.total_chars, 0)
  const d = r.diagnostics as unknown as {
    preview: boolean
    session_source: string
    state_advanced: boolean
    blocks: Array<{ kind: string; skip_reason: string | null; emitted: boolean; fetched_items: number }>
  }
  assert.equal(d.preview, true)
  assert.equal(d.session_source, 'param')
  assert.equal(d.state_advanced, false)
  const byKind = new Map(d.blocks.map((b) => [b.kind, b]))
  assert.match(String(byKind.get('recent-memory')!.skip_reason), /^empty: .*timeline/, '空召回要说明「服务端无条目」')
  assert.match(String(byKind.get('identity-anchor')!.skip_reason), /^disabled: .*autoRecallIdentity/, '身份块关要说明是配置关掉的')
  assert.match(String(byKind.get('session-window')!.skip_reason), /^empty: .*窗口无条目/, '空窗口要说明无条目')
  assert.equal(byKind.get('recent-memory')!.emitted, false)
})

test('D2 session 缺省 = 当前会话标识；session_source 标注来源', async () => {
  noteSession('sess_CURRENT')
  const h = makeHarness(makeGraph({ recallItems: RECALL_ITEMS }), { contextWindow: { enabled: false, turns: 10 } })
  const r = await h.handle.previewInjection()
  assert.equal(r.session, 'sess_CURRENT')
  assert.equal((r.diagnostics as unknown as { session_source: string }).session_source, 'current')
})

test('D3 limit 覆盖会明说「不再与真注入逐字可比」；缺省时不覆盖', async () => {
  const h = makeHarness(makeGraph({ recallItems: RECALL_ITEMS }))
  const plain = await h.handle.previewInjection({ session: 'sess_T' })
  const plainD = plain.diagnostics as unknown as { recall_limit_overridden: boolean; auto_recall_limit: number }
  assert.equal(plainD.recall_limit_overridden, false)
  assert.equal(plainD.auto_recall_limit, 4, '缺省用 memory.autoRecallLimit')
  const bumped = await h.handle.previewInjection({ session: 'sess_T', limit: 9 })
  const bd = bumped.diagnostics as unknown as {
    recall_limit_overridden: boolean; auto_recall_limit: number; notes: string[]
  }
  assert.equal(bd.recall_limit_overridden, true)
  assert.equal(bd.auto_recall_limit, 9)
  assert.ok(bd.notes.some((n) => n.includes('不再') && n.includes('逐字可比')), '必须明说可比性被破坏')
})

test('D4 降级 / 异常也给出可读原因（fail-closed 与 error 两态）', async () => {
  const degraded = makeHarness(makeGraph({ recallItems: RECALL_ITEMS, degraded: ['recent_global_window'] }))
  const d = await degraded.handle.previewInjection({ session: 'sess_U' })
  const dd = d.diagnostics as unknown as {
    blocks: Array<{ kind: string; skip_reason: string | null }>
  }
  assert.match(String(dd.blocks.find((b) => b.kind === 'session-window')!.skip_reason),
    /^fail-closed: .*全局窗口/, '取数降级要说明为何跳过')

  const boom = makeHarness(makeGraph({ timelineThrows: true }))
  const e = await boom.handle.previewInjection({ session: 'sess_U' })
  const ed = e.diagnostics as unknown as {
    blocks: Array<{ kind: string; skip_reason: string | null }>
  }
  assert.match(String(ed.blocks.find((b) => b.kind === 'recent-memory')!.skip_reason),
    /^error: /, '取数异常要在诊断里点名（不静默）')
})

test('D5 脱敏与截断读数：有块被脱敏时 diagnostics 明说，正文不含原文', async () => {
  const secret = 'sk-abcdefgh12345678'
  const h = makeHarness(makeGraph({ recallItems: [{ id: 'n9', layer: 'contextual', preview: `令牌 ${secret}` }] }), {
    contextWindow: { enabled: false, turns: 10 },
  })
  const r = await h.handle.previewInjection({ session: 'sess_V' })
  assert.equal(r.blocks.length, 1)
  assert.ok(!r.blocks[0]!.body.includes(secret), '注入副本不得含明文凭据')
  assert.ok(r.blocks[0]!.body.includes('[已过滤:'), '应替换成占位')
  const d = r.diagnostics as unknown as {
    notes: string[]
    blocks: Array<{ kind: string; desensitized: string; desense_chars: number }>
  }
  assert.equal(d.blocks.find((b) => b.kind === 'recent-memory')!.desensitized, 'renderer',
    '条目级凭据由块内渲染器先脱敏（issue #563①）⇒ 诊断标 renderer')
  assert.ok(d.notes.some((n) => n.includes('脱敏')), 'notes 应提示发生脱敏')
})

test('D6 人读渲染：正文原样（换行不转义），诊断给 JSON', () => {
  const text = renderInjectPreview({
    ok: true,
    session: 'sess_W',
    blocks: [{ label: '【灵枢最近记忆】', body: '- [contextual] 第一行\n- [knowledge] 第二行', chars: 33,
      would_send: true, would_send_reason: null }],
    total_chars: 33,
    diagnostics: {
      error: 'x',
    } as never,
  } as never)
  assert.ok(text.includes('- [contextual] 第一行\n- [knowledge] 第二行'), '正文换行必须原样保留')
  assert.ok(text.includes('【灵枢最近记忆】（33 字）'))
  assert.ok(text.includes('逢十轮提醒块') && text.includes('都不在预览内'),
    '渲染面必须写明 turnReminder 不在范围内')
})

// ─────────────────────────────────────────────────────────── E 发送判据 would_send
//
// 这一组守的是**最容易误判的那件事**：块正文渲染得出来，不等于这一步真会发。
// 六种静默（autoRecall 关 / 图未就绪 / 无会话 / 内容未变 / 间隔未到 / 缺 llm）
// 里，前五种都能在预览里被指出来；第六种（llm 未解析）如实标「未验证」。

test('E1 首轮（无发送账）：三块 would_send=true，通道=message', async () => {
  const graph = makeGraph({ recallItems: RECALL_ITEMS, identityItems: IDENTITY_ITEMS, recent: WINDOW_ITEMS })
  const h = makeHarness(graph, { autoRecallIdentity: true })
  const r = await h.handle.previewInjection({ session: 'sess_S1' })
  assert.equal(r.blocks.length, 3, '三块都应产出')
  for (const b of r.blocks) {
    assert.equal(b.would_send, true, `${b.label} 首轮无发送账 ⇒ 会发`)
    assert.equal(b.would_send_reason, null, '会发时 reason 必须为 null')
  }
  const d = r.diagnostics as { would_send: boolean; would_send_channel: string }
  assert.equal(d.would_send, true, '任一块会发 ⇒ 聚合为 true')
  assert.equal(d.would_send_channel, 'message')
})

test('E2 真注入一次后：同一内容 would_send=false / unchanged', async () => {
  const graph = makeGraph({ recallItems: RECALL_ITEMS, identityItems: IDENTITY_ITEMS, recent: WINDOW_ITEMS })
  const h = makeHarness(graph, { autoRecallIdentity: true })
  const sent = await h.preStep('sess_S2')
  assert.ok(sent.length > 0, '真注入应先发出块（否则本用例无意义）')
  const r = await h.handle.previewInjection({ session: 'sess_S2' })
  assert.equal(r.blocks.length, sent.length, '块数应与真注入一致')
  for (const b of r.blocks) {
    assert.equal(b.would_send, false, `${b.label} 内容逐字未变 ⇒ 真注入不会发`)
    assert.equal(b.would_send_reason, 'unchanged')
  }
  assert.equal((r.diagnostics as { would_send: boolean }).would_send, false,
    '全块都不发 ⇒ 聚合为 false')
})

test('E3 autoRecall=false：块照样渲染，但 would_send=false / auto_recall_off', async () => {
  const graph = makeGraph({ recallItems: RECALL_ITEMS, identityItems: IDENTITY_ITEMS, recent: WINDOW_ITEMS })
  const h = makeHarness(graph, { autoRecall: false, autoRecallIdentity: true })
  const r = await h.handle.previewInjection({ session: 'sess_S3' })
  assert.ok(r.blocks.length > 0, '内核仍渲染块——预览演示的是「会渲染什么」')
  for (const b of r.blocks) {
    assert.equal(b.would_send, false, '注入面整体关闭 ⇒ 一块都不发')
    assert.equal(b.would_send_reason, 'auto_recall_off')
  }
})

test('E4 injectIntervalMs 未到：内容变了也不发 / throttled', async () => {
  const cfg = { recallItems: RECALL_ITEMS, identityItems: IDENTITY_ITEMS, recent: WINDOW_ITEMS }
  const graph = makeGraph(cfg)
  const h = makeHarness(graph, { autoRecallIdentity: true, injectIntervalMs: 60_000 })
  await h.preStep('sess_S4')
  // 内容变了（不是 unchanged），但 60s 间隔远未到 ⇒ 真注入仍不发。
  cfg.recallItems = [{ id: 'n9', layer: 'knowledge', start: 9, end: 10, preview: '记忆丙：内容已变' }]
  const r = await h.handle.previewInjection({ session: 'sess_S4' })
  const recall = r.blocks.find((b) => b.label.includes('最近记忆'))
  assert.ok(recall, '应有召回块')
  assert.equal(recall!.would_send, false)
  assert.equal(recall!.would_send_reason, 'throttled')
  const d = r.diagnostics as { notes: string[] }
  assert.ok(d.notes.some((n) => n.includes('injectIntervalMs') && n.includes('时间')),
    'notes 必须写明 would_send 对时间敏感（否则会被当成保证）')
})

test('E5 零块：would_send=false 是结论而非预测', async () => {
  const graph = makeGraph({ recallItems: [] })
  const h = makeHarness(graph, { contextWindow: { enabled: false, turns: 10 } })
  const r = await h.handle.previewInjection({ session: 'sess_S5' })
  assert.equal(r.blocks.length, 0)
  const d = r.diagnostics as { would_send: boolean; notes: string[] }
  assert.equal(d.would_send, false)
  assert.ok(d.notes.some((n) => n.includes('零块')), 'notes 应说明零块即不发')
})

test('E6 context 通道：真注入一次后 would_send=false / unchanged（deltaBlock 判据）', async () => {
  const graph = makeGraph({ recallItems: RECALL_ITEMS, identityItems: IDENTITY_ITEMS, recent: WINDOW_ITEMS })
  const h = makeHarness(graph, { injectVia: 'context', autoRecallIdentity: true })
  const a = await h.assemble()
  assert.ok(a.contexts.length > 0, 'context 通道应先注入（否则本用例无意义）')
  const r = await h.handle.previewInjection({ session: 'sess_P' })
  assert.ok(r.blocks.length > 0)
  for (const b of r.blocks) {
    assert.equal(b.would_send, false, `${b.label} 与上一轮相同 ⇒ 快照通道也不发`)
    assert.equal(b.would_send_reason, 'unchanged')
  }
  assert.equal((r.diagnostics as { would_send_channel: string }).would_send_channel, 'context')
})

test('E7 渲染面：逐块标出会发/不发与原因', () => {
  const text = renderInjectPreview({
    ok: true,
    session: 'sess_S7',
    blocks: [
      { label: '【A】', body: 'x', chars: 1, would_send: true, would_send_reason: null },
      { label: '【B】', body: 'y', chars: 1, would_send: false, would_send_reason: 'unchanged' },
    ],
    total_chars: 2,
    diagnostics: { would_send: true, would_send_channel: 'message' } as never,
  })
  assert.ok(text.includes('【A】（1 字）· 会发'), '会发的块要标「会发」')
  assert.ok(text.includes('【B】（1 字）· 不发（unchanged）'), '不发的块要标原因')
  assert.ok(text.includes('would_send=true（message 通道）'), '抬头给聚合判据与通道')
})
