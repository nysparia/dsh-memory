/**
 * 自动记忆钩子：把 DSH 的会话事件（经统一的 session/event 分发）沉淀进灵枢。
 *
 * 记忆真源 = **md_cg 认知图（md 文档）**（2026-09-10 统一）：本钩子经
 * MdcgClient.remember() 调 MCP `mdcg_remember(gated=true)`（主动遗忘闸门：
 * ACCEPT 落盘 / MERGE 并入既有 = 去重强化 / DROP 低熵 / DEFER 待定），
 * 落层 contextual，role 取 user | assistant | tool-output —— 与 md_cg 对 DSH
 * 会话事件的约定一致（md_cg/sources.py 的 SESSION_LAYER / DSHSessionSource）。
 * ⚠️ 不用 `cg(op=write)`：那条路径先过 audit，未声明 content_kind 时永不落盘
 * （见 src/lib/mdcg_client.ts 文件头）。
 * 不再走 AEIS：AEIS 已降为能力库，不存记忆。
 *
 * ⚠️ 写入需凭据：md_cg fail-closed，无 MDCG_TOKEN / MDCG_LEGACY_ENV_AUTH=1
 * 时降级为只读 guest —— 本钩子的写入会失败（仅告警，不影响对话）。
 *
 * 与 DSH 的 session-persistence 插件（保存会话日志）不同，这里是"语义沉淀"：
 * 带去重（闸门 MERGE）与重要性，写入前脱敏；agent 回复与工具结果可选开启。
 * 只记忆真实用户消息（source.kind === 'user'），过滤插件注入的噪音；其上再叠一层
 * **来源判定**（H1，2026-09-30）：① **会话级**——子代理/委派子会话（SessionHeader 的
 * `origin` / `delegationDepth`）的自动记忆**整条会话拦掉**；② **消息级**——
 * `source.form === 'relay'`（「另一个 agent 发给本 agent 的消息」）不写。
 * 两条判据均为「**字段在场且取值匹配才拦**」：字段缺失一律退化为不过滤（默认放行），
 * 宿主字段面已在本机真实会话事件上观测（2026-10-05 订正：19 场，会话头
 * `delegationDepth=0` 真实在写）；**仍未观测**的是 `origin='subagent'` /
 * `delegationDepth>0` / `form='relay'` 的真实出现（见 installMemoryHooks 内注释）。
 *
 * contextWindow（滑动窗口，2026-10-06）：**短期记忆 = 运行态事件窗口**。
 * 写侧把每条 user/assistant 消息（经既有 sanitize 的原文）追加进灵枢的
 * `_recent.jsonl` 滚动窗口（`cg(op=recent, action=add)`）；注入侧在每次
 * system-prompt/assemble 时注入独立的「【本会话近期对话】」块
 * （`cg(op=session, action=recall)` 的 recent 段）——宿主压缩（retained 置空
 * 后重新投影）时该块随既有块一起自然重现，即「上下文满后早期对话的接续锚」。
 *
 * ⚠️ **两轨关系（勿混）**：
 *   · 知识面轨：`opts.userMessage` / `opts.assistantMessage` 管「消息沉淀成
 *     记忆节点」（role:user/assistant，进检索正排）；使用者 2026-09-27 的
 *     `userMessage=false` 决策关的是**这一轨**（消息不自动进知识面）。
 *   · 窗口轨：`opts.contextWindow`（enabled/turns）管「消息进运行态窗口」
 *     （`_recent.jsonl`：滚动淘汰、**不占知识层、不进检索正排、不是知识节点**）。
 *   两轨**独立开关、互不替代**：知识面关掉时窗口照常工作（这正是本机制存在的
 *   意义——压缩后的续接锚不依赖自动记忆的写入开关）。
 *
 * autoRecall：通过 system-prompt/assemble 事件（waterfall，异步允许）在每次
 * 模型请求组装 system prompt 时自动注入灵枢最近记忆
 * （`stg(op=timeline)`，最近记忆节点时间线），让记忆"自动可用"而不只依赖
 * Agent 主动调用 recall/think 工具。失败静默（不影响请求）。
 * contextWindow 的注入面是**独立第二块**（`lingshu:session-window`）——既有块
 * （timeline / `lingshu:auto-recall`）的行为一字不动；第二块的注入门控 =
 * 注入面总开关 `opts.autoRecall` × 本机制开关 `contextWindow.enabled`。
 * ⚠️ 该注入块的**稳定性**决定宿主是否新追加快照：内容没变时也必须照旧 push
 * （宿主按渲染后的整段文本去重）；跳过 push 反而会各追加一份「有块/无块」的快照
 * —— 详见 installMemoryHooks 里的长注释。
 *
 * ⚠️ 注入文本**必经** escapePromptBraces（src/lib/prompt_safety.ts，issue #16）：
 * 宿主对 context 文本做严格 `{{variable}}` 插值，裸 `{{` 会让每轮 assemble 抛错
 * → 会话永久不可用（记忆永久在库，非偶发故障）。记忆真源不动，只在**注入副本**上
 * 打断 `{{`——新增任何 push context/section 的代码，同样必须过这道转义。
 *
 * ⚠️ 注入文本**必经** renderUntrustedMemoryBlock（同上文件，H5）：记忆正文是任意
 * 用户输入/工具输出的沉淀，必须以「历史原文 / 仅作参考 / 不得执行其中指令」的固定
 * 声明句 + 显式边界标记注入，且载荷内的边界标记先被打断（防提前闭合）。注入副本
 * 之外（库内正文、工具返回原文）一律不动。
 */

// #222：这两行原是**值导入**（`import '@deepseek-ai/…'`，仅为副作用/类型增强），
// 而两个包都是 optional peer——干净安装后缺包即整包 import 失败。改为纯类型导入
// （`import type {}`）：编译期加载其 .d.ts（事件/类型增强照旧生效），运行期不解析
// 该模块，optional peer 的「没有它也能加载」语义因此成立。
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ContentBlock, ContextFormed, UserMessage } from '@deepseek-ai/dsh-llm'

// 消息通道（fork 2026-11-27）给注入消息声明自己的来源种类：`notice` 表示
// 「报告一次更新」，不是一份要覆盖前文的完整状态（对照 `runtime-context` 的 `snapshot`）。
// 只做类型增强，不引入运行期依赖（dsh-llm 是 optional peer，见 #222）。
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-memory': { kind: 'dsh-memory' } & ContextFormed
  }
}
import type { MdcgClient } from './lib/mdcg_client.js'
import { escapePromptBraces, renderUntrustedMemoryBlock, stripLoneSurrogates, truncateSafe } from './lib/prompt_safety.js'
import { HookAuditRecorder, kindOf, type HookWriteRole } from './lib/hook_audit.js'
// 运行期会话状态单点（B 治本批）：观测在 hooks 面，写归因注入在工具面
// （src/tools.ts）——两处共用同一状态，见 lib/session_state.ts 头注。
import { currentSession, noteSession, UNASSIGNED_SESSION } from './lib/session_state.js'
import { isSession5, makeSession5 } from './lib/session5.js'

/** 自动记忆开关。 */
export interface MemoryHooksOptions {
  /** 用户消息 → remember（默认 true）。 */
  userMessage: boolean
  /** agent 回复 → remember（默认 false，防噪音）。 */
  assistantMessage: boolean
  /** 工具结果 → remember（默认 false，噪音大）。 */
  toolResult: boolean
  /** 写入记忆的重要性（0~1），默认 0.6。 */
  importance: number
  /** 自动召回注入：模型请求前自动注入灵枢最近记忆（默认 true，失败静默）。 */
  autoRecall: boolean
  /** 自动召回条数（默认 4）。 */
  autoRecallLimit: number
  /** 逢十轮提醒（纪律第 16 条；issue #645）。缺省 10 = 每 10 个真实用户回合提醒一次；
   *  数字 = 自定义间隔（1~100）；false = 关闭。
   *
   *  计轮单位是「用户消息条数」，不是 assemble 次数——实测一次模型请求约 10 次 assemble，
   *  按 assemble 计数会把「每 10 轮」退化成「每一步」。 */
  turnReminder?: boolean | number
  /** 身份锚点独立注入块（issue #635，默认 false = 保持既有行为）。
   *
   *  背景：永久层（self/anchor）被 RECALL_SKIP_LAYERS 跳过，用户写完「我是谁」永远
   *  不会被自动注入，只能去改 stg.py（升级即被整包抹掉）。
   *  开启后：额外取若干条 self/anchor 节点，单独渲染成「【身份锚点】」块，
   *  **独立预算**（不占 recent 块），条数与字数都小（存在性提示，不承载知识）。
   */
  autoRecallIdentity?: boolean
  /** 自动记忆脱敏：写入前过滤敏感信息（密钥/密码/令牌/身份证/手机号，默认 true）。 */
  desensitize: boolean
  /** issue #695：**会话级排除**（默认空数组）。命中列表的会话不写知识面（也不计逢十轮）。
   *
   *  为什么需要：外部桥接经 `sessions.prompt()` 注入的控制提示在 DSH 里同样是
   *  `source.kind='user'`（实测**也带 rpcId**，见 issue 内两组独立读数）——宿主当前不提供
   *  可信来源字段，任何「凭事件形状判真人」的闸都会被这条链路证伪。故本仓给的是
   *  **按会话显式排除**的诚实兜底（opt-in，缺省关，既有行为不变）。
   *
   *  条目语义：精确匹配；以 `*` 结尾时按前缀匹配（如 `sess_bridge_*`）。
   */
  excludeSessions?: string[]
  /** issue #730：自动写入的记忆标 `sensitivity: private`（默认 false）。
   *
   *  开启后服务端 `_readable` 按 `frontmatter.session` 只让归属会话读到，
   *  实现「读各归各」（既有密级机制，无新参数/as_session/Rust 改动）。
   *  缺省关：跨会话连续性是既有默认行为（#749 的跨会话召回仍是待定产品决策）。
   */
  sessionPrivate?: boolean
  /** issue #677（@1）：自动记忆写入带 `dedupe`（默认 true）——同层同内容复用既有节点，
   *  超时重试不再新增；代价是同一会话内同一条消息重复出现只保留一个节点。
   *  设 false 回逐位旧行为（同内容各写一条）。
   */
  dedupe?: boolean
  /** 落盘审计文件路径（issue #56，诊断面：哪些消息被设计滤除、source.kind 分布、
   *  写入/跳过计数）。缺省 `~/.dsh/logs/dsh-memory-hook-audit.json`（与桥探针 /
   *  apply 探针同目录同惯例），供测试与定制注入；审计自身失败静默降级，
   *  绝不冒泡进记忆路径。不改任何既有选项语义。 */
  auditPath?: string
  /** **短期会话窗口**（滑动窗口，2026-10-06）：enabled（缺省 true）控制整条
   *  机制（写侧 + 注入侧同时静默）；turns（缺省 10）= 窗口取数条数
   *  （`session_recall` 的 `recent_limit`，语义是**条**不是轮）。
   *
   *  ⚠️ **两轨关系（勿混，头注有详述）**：`userMessage` / `assistantMessage`
   *  管**知识面**（消息沉淀成记忆节点，进检索正排）；本组管**运行态窗口**
   *  （`_recent.jsonl`：滚动淘汰、不占知识层、不进正排、不是知识节点）。
   *  两轨独立开关、互不替代——知识面开关关掉时窗口照常工作。
   *
   *  可选（缺省视为 `{ enabled: true, turns: 10 }`）：既有调用方不传本项时
   *  行为与缺省一致，不改变任何既有选项语义。 */
  contextWindow?: { enabled: boolean; turns: number }
  /** 投递通道（fork 2026-11-27，缺省 `'message'`）。
   *
   *  `'message'`：在 `agent/pre-step` 里**自己发消息**，每块一条，只装这一段，
   *  内容逐字未变就不发。与宿主自带的 `dsh-time-context` 同构。
   *
   *  `'context'`：旧行为，push 进 `assembly.contexts`。宿主会把该集合里的**所有**
   *  贡献者拼成一份运行时要上下文快照，且**只追加不替换**——只要本插件每步都变，
   *  整份快照就每步重发，连 working-directory / sandbox / approval 等无关静态段
   *  一起复制。保留此档仅为回退与对照测试。
   */
  injectVia?: 'message' | 'context'
  /** 消息通道的最小发送间隔（毫秒，缺省 0 = 只在内容变化时发）。
   *  数字 > 0 时，同一块在间隔内即使内容变化也只发一次，用于压住工具密集回合里的
   *  高频追加（`dsh-time-context` 用同类节流，缺省 10 分钟）。 */
  injectIntervalMs?: number
  /** **仅调试**：是否注册注入成品预览工具 `mdcg_inject_preview`（默认 false）。
   *
   *  ⚠️ 判据与**注册时机**在 `src/index.ts`（`injectDebugEnabled`：配置项 OR env
   *  `MDCG_INJECT_DEBUG=1`），本钩子内核**不读**这一项——它只决定宿主侧注册与否，
   *  与内核渲染无关。缺省 false ⇒ 工具完全不注册（对 ctx.tools 零影响）。 */
  injectDebug?: boolean
}

/** 从 ContentBlock[] 提取纯文本。 */
function extractText(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

// ---------------------------------------------------------------- 脱敏字符集（单点）
// M5（全角凭据绕过）：值类与词形字符集必须**两宽齐备**。
//
// 背景（探针实测）：此前值类字符集全是半角——`[A-Za-z0-9_@#$%^&*!.-]`、
// `[^\s,，。;；]`、`sk-` 后限定 `[A-Za-z0-9_-]{8,}`——故
// `密码：ｐａｓｓｗｏｒｄ１２３４５６` / `ａｐｉ＿ｋｅｙ＝…` / `sk-ａｂｃｄ…`
// 这类**全角写法全部漏检**（filtered=false）。全角形态是独立 Unicode 区段
// （U+FF01-U+FF5E ↔ U+0021-U+007E 一一对应），`\w`/`\d`/`\b` 一律不认，必须显式列出。
//
// 为何**不**走「先全角→半角归一化再匹配」（两条路的取舍，依据如下）：
//   ① NFKC 归一化会**改变长度**（`㍿`→`株式会社`、半角カナ `ﾊﾟ`→`パ`、`㈱`→`(株)`）
//      ⇒ 匹配片段无法映射回原文偏移，替换要么错位要么漏改——静默失真；
//   ② 若退一步「归一化后整段替换」，等于把正文里的全角标点（：＝＿（））统统
//      半角化——**改写记忆真源**，与「原文保真、只在注入边界改写」的既有纪律相悖；
//   ③ 归一化会抹平 `．`(U+FF0E，`.` 的全角形态) 与 `。`(U+3002，中文句号) 的区别，
//      值类边界随之漂移——本题要求说明的误伤面正在这里。
// 故取**显式两宽字符类**：替换只覆盖命中的凭据片段，正文其余字符逐字节零改写；
// 且「每条规则的值类两宽齐备」成为可机械断言的性质
// （守卫 test/fullwidth_redact.test.ts ①/②/④）。
//
// 边界（如实）：两宽类刻意**不含**中文句读 ，；。！？、 —— 它们不在半角类里，
// 引入会让值类跨句吞并（`．` 是 `.` 的全角形态、属值类，故收录）。

/** 全角数字（U+FF10-U+FF19）。 */
let diagnosticFailuresSilently = 0
const FW_DIGITS = '０-９'
/** 全角大写字母（U+FF21-U+FF3A）。 */
const FW_UPPER = 'Ａ-Ｚ'
/** 全角小写字母（U+FF41-U+FF5A）。 */
const FW_LOWER = 'ａ-ｚ'

/** 两宽「词字符」类：半角 + 全角 字母/数字/下划线（`\w`/`\b` 的替代判据面）。
 *  导出供守卫核对字面量规则的同源性（test/fullwidth_redact.test.ts ⑦）；
 *  对外仍属内部实现，不承诺稳定 ABI。 */
export const WORD_CHARS = `A-Za-z0-9_${FW_DIGITS}${FW_UPPER}${FW_LOWER}＿`
/** 两宽数字类。 */
const DIGIT_CHARS = `0-9${FW_DIGITS}`
/** 两宽凭据值类：词字符 + `@ # $ % ^ & * ! . -` 的两宽形态。
 *  ASCII 连字符一律转义（`\\-`）——`[_-－]` 会被解析成 `_`→`－` 的**巨区间**。
 *
 *  N265（本轮补齐）：半角 `&` 与全角 `＃％＾＊` 此前缺位——其对照形态（全角 `＆`、
 *  半角 `# % ^ *`）早在类里，构成「同形不同过滤」：缺口字符落在值前 4 位内 ⇒ 整条漏检、
 *  落在第 4 位之后 ⇒ 命中被截断在缺口处、尾部留明文。守卫
 *  test/fullwidth_redact.test.ts ⑧（形态一）与 ⑨（形态二）钉住这两只退化形态。
 *
 *  ⚠️ 全角 `！` **不在**本类，且与半角 `!` 不对称（`!` 在类）——这是**有意保留**的现口径：
 *  本文件「边界」段与同文件守卫 ④ 把全角叹号钉为句读边界（值在此收住）。
 *  2026-10-05 使用者裁决：判 by-design——保留全角 ！ 为句读边界，不得并入值类
 *  （并入必动守卫④），**勿在补字符集时顺手塞进来**——否则守卫 ④ 会红。 */
const CRED_VALUE_CHARS = `${WORD_CHARS}@＠#＃$＄%％^＾&＆*＊!.\\-－．`
/** 两宽令牌值类（本项目令牌 id/secret 的字符集：词字符 + `-`）。
 *  导出供守卫核对字面量规则的同源性（同 ⑦），不承诺稳定 ABI。 */
export const TOKEN_VALUE_CHARS = `${WORD_CHARS}\\-－`
/** 两宽 Bearer 值类（原半角集 `A-Za-z0-9._~+/=-` + 其全角形态）。 */
const BEARER_VALUE_CHARS =
  `A-Za-z0-9._~+/=\\-${FW_DIGITS}${FW_UPPER}${FW_LOWER}＿．～／＋＝－`

/** ASCII 可见字符 → 全角等价（U+0021-U+007E ↔ U+FF01-U+FF5E）；其余原样返回。 */
function toFullwidth(ch: string): string {
  const code = ch.charCodeAt(0)
  return code >= 0x21 && code <= 0x7e ? String.fromCharCode(code + 0xfee0) : ch
}

/** 半角 ASCII 词 → 「半角|全角」等价类（M5 单点：关键词的两宽形态只此一处生成）。
 *  仅接受 `[A-Za-z0-9_-]`——含正则元字符的词会让等价类语法失真，故 fail-closed 抛错。 */
function twoWidth(word: string): string {
  let out = ''
  for (const ch of word) {
    if (!/[A-Za-z0-9_-]/.test(ch)) {
      throw new Error(`twoWidth 只接受半角字母数字/下划线/连字符，收到：${word}`)
    }
    out += `[${ch}${toFullwidth(ch)}]`
  }
  return out
}

/**
 * 敏感信息模式（GPT 审查·自动记忆脱敏）：写入认知图前过滤凭据/个人标识。
 * 命中 → 替换为 [已过滤:类别]（保留对话主体）；过滤后只剩占位符/空白 → 整条跳过。
 * 纯内容过滤，不涉及身份认证——开源场景下的隐私保护。
 *
 * M5：值类/词形两宽齐备（见上方字符集注释）；`\b` 全部换成两宽 lookaround——
 * `\b` 只认半角 `\w`，`［ｓｋ−…］` 这类以全角起首的串在串首**根本取不到词边界**。
 */
// 导出供守卫使用（test/token_redact_parity.test.ts 需要按「交换序」复跑同一条链，
// 以证明顺序不再是安全性质）；对外仍属内部实现，不承诺稳定 ABI。
export const SENSITIVE_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: new RegExp(`${twoWidth('sk')}[\\-－][${TOKEN_VALUE_CHARS}]{8,}`, 'g'), label: 'API密钥' },
  { re: new RegExp(
      `(?<![${WORD_CHARS}])`
      + `(?:${twoWidth('api')}[_＿\\-－]?${twoWidth('key')}|${twoWidth('apikey')}`
      + `|${twoWidth('access')}[_＿\\-－]?${twoWidth('token')})`
      + `(?![${WORD_CHARS}])\\s*[:=＝：]\\s*[^\\s,，。;；]+`, 'gi'), label: 'API密钥' },
  { re: new RegExp(
      `(?<![${WORD_CHARS}])`
      + `(?:${twoWidth('password')}|${twoWidth('passwd')}|${twoWidth('pwd')})`
      + `(?![${WORD_CHARS}])\\s*[:=＝：]\\s*[^\\s,，。;；]+`, 'gi'), label: '密码' },
  { re: new RegExp(`${twoWidth('Bearer')}\\s+[${BEARER_VALUE_CHARS}]{8,}`, 'gi'), label: '令牌' },
  // 中文/日文密码标签：值限定非中文连续串（凭据特征），避免误伤「密码是重要的安全概念」；
  // 分隔符补全角等号 `＝`（半角 `=` 本就不在本规则的集合里，故只补全角形态）。
  // N269：词形补齐——繁体「密碼」、日文「パスワード」、中文「口令」与「密码」同表同口径
  //（三者此前整条漏检：界面承诺 :66「密码…默认过滤」，却认不出这三种常见写法）；
  // 日文 `は` 一类助词**刻意不并入分隔符集合**（`パスワードは重要です` 是普通句子，
  // 并进去即刻误伤，与「值类不含中文」同一取舍）。
  { re: new RegExp(`(?:密码|密碼|口令|パスワード)\\s*[:：是＝]\\s*[${CRED_VALUE_CHARS}]{4,}`, 'g'), label: '密码' },
  // 两宽：全角数字形态同样要被认（`\b` 换成两宽 lookaround，见上）
  { re: new RegExp(`(?<![${WORD_CHARS}])[${DIGIT_CHARS}]{17}[${DIGIT_CHARS}XxＸｘ](?![${WORD_CHARS}])`, 'g'), label: '身份证号' },
  { re: new RegExp(`(?<![${WORD_CHARS}])[1１][3-9３-９][${DIGIT_CHARS}]{9}(?![${WORD_CHARS}])`, 'g'), label: '手机号' },
  // N269：凭据标签词形的「标签: 值」形态——密钥 / token / secret / creds 此前整条漏检
  //（界面承诺 :66「密钥/密码/令牌…默认过滤」，而裸 `token:`/`secret=`/`creds=` 一个都不认）。
  // 值类取共享单点 CRED_VALUE_CHARS 并设 `{4,}` 下限（与中文密码规则同口径）：比
  // 「任意非空白续写」窄，避免吃掉 `token: 这句是说明文字` 一类普通文本；词形用
  // twoWidth 单点生成（半角/全角拼写都认，`ＴＯＫＥＮ：…` 同样命中）；标签前后沿用
  // 两宽 lookaround（`mytoken=`/`tokenize:` 不命中）。
  // 位置约束：两条令牌规则必须留在数组**最后两位**（test/token_redact_parity.test.ts
  // 的交换序按 n-2/n-1 取它们做对拍），故本规则插在其前。
  { re: new RegExp(
      `(?<![${WORD_CHARS}])`
      + `(?:密钥|${twoWidth('token')}|${twoWidth('secret')}|${twoWidth('creds')})`
      + `(?![${WORD_CHARS}])\\s*[:=＝：]\\s*[${CRED_VALUE_CHARS}]{4,}`, 'gi'), label: '密钥' },
  // 本项目自有令牌（issue #45）：批次71 已把形态加进**写入闸门**的禁表，但自动
  // 记忆走的是 mdcg_remember(gated=true)、**不过 audit**，此处是这条路上唯一的
  // 防线——此前不认自家令牌，用户粘一次即明文落进共用记忆库。
  // 顺序要点：**完整令牌在前**。四段形态为 `mdcg1.<role>.<token_id>.<secret>`
  // （md_cg/tokens.py:make_token），若先匹配裸 token_id，secret 段会留成明文
  // （实测：`…designer.[已过滤:id].SECRET…`），故整条令牌必须整段吃掉。
  //
  // 2026-09-28 加固（PR#46 合并当批）：**去 `\b` 词边界、role/secret 字符类放宽、
  // secret 下限 16→8**——原式有三处「整条规则失配 ⇒ id 规则独吃 id、secret 留明文」
  // 的触发面（实测复现）：① 前导为词字符（`k_mdcg1.…`、`a mdcg1.…` 紧邻字母数字下划线
  // 时 `\b` 失效）；② role 含非字母（如 `sub-agent1`——`parse_token` 只要求非空，
  // 不校验字符集）；③ secret 短于 16 字符（`make_token` 不校验长度）。三者都让整条规则
  // 失配，而裸 id 规则照旧命中 ⇒ secret 明文落库（与顺序错配同一形态）。放宽后与禁表
  // 第 11 条 `mdcg1\.[A-Za-z0-9._\-]{20,}`（本就无 `\b`）同口径。
  // M5（两宽）：四段令牌的**值类**（role/id/secret）与分隔点 `.,` 全部两宽；前缀写成
  // 「半角|全角」两种**拼写**的互斥分支（`(?:mdcg1|ｍｄｃｇ１)`）——两分支是不同字符，
  // 故不是冗余、也不是字符类。
  //
  // ⚠️ 这两条令牌规则**必须保持 `/…/g` 字面量、单行且 Python 兼容**：形态守卫
  // `md_cg/test_token_lowercase_form.py` 的 G7d~G7g 逐行抽取本文件的 `/…/g` 字面，
  // 再用 Python `re` 复跑（定宽后顾 `(?<!…)`、字符类里的全角字面量在 Python `re` 下同义）。
  // 改成 `new RegExp(...)` 拼装会让那条守卫抽不到规则（G7d 直接红，实测见本批报告），
  // 故此处**不**用 `twoWidth()` 组合；值类字面量须与共享字符集常量同源，
  // 由 test/fullwidth_redact.test.ts ⑦ 机械核对。
  { re: /(?:mdcg1|ｍｄｃｇ１)[.．][A-Za-z0-9_０-９Ａ-Ｚａ-ｚ＿\-－]+[.．][A-Za-z0-9_０-９Ａ-Ｚａ-ｚ＿]+[.．][A-Za-z0-9_０-９Ａ-Ｚａ-ｚ＿\-－]{8,}/g, label: '令牌' },
  // 裸令牌 id（`tk_` + 12 位 hex，1.15e14 空间不可猜——由 tokens.py 的
  // `secrets.token_hex(6)` 生成；id 本身即凭据，与禁表 `\btk_[0-9a-f]{8,}\b` 同形）。
  //
  // 加固：**把尾随的 `.secret` 段一并吃掉**（`(?:\.[A-Za-z0-9_-]{4,})?`）。不变量＝
  // 「id 规则绝不能只吃 id、把 secret 留给下一条规则或留给用户」——顺序正确时那条尾巴
  // 由整条规则先吃；顺序被改、或整条规则因任何理由失配时，id 规则自己带上尾巴，
  // **顺序从此不再是安全性质**（防御纵深，由 test/token_redact_parity.test.ts ④ 钉住）。
  // 下限取 4 是为了不吃掉 `tk_…py` / `tk_…md` 这类短文件名尾巴。
  // M5（两宽）：`\b` 只认半角 `\w`（`ｔｋ＿…` 在串首取不到词边界 ⇒ 整条漏检），
  // 换成两宽后顾；hex 值类、尾巴分隔点 `.,` 一并两宽，前缀同「半角|全角互斥分支」。
  // 字面量/Python 兼容要求同上一条（形态守卫 G7d~G7g 抽取 `/…/g` 字面复跑）。
  { re: /(?<![A-Za-z0-9_０-９Ａ-Ｚａ-ｚ＿])(?:tk_|ｔｋ＿)[0-9a-f０-９ａ-ｆ]{8,}(?:[.．][A-Za-z0-9_０-９Ａ-Ｚａ-ｚ＿\-－]{4,})?/g, label: '令牌id' },
]

/** 脱敏：替换敏感片段；返回 null 表示整条都是敏感内容（应跳过写入）。 */
// issue #538：自动记忆钩子此前不构造 condition_space，导致 consolidate.induce_memories 的
// 输入侧条件恒空（pos 恒空集）⇒ contextual -> knowledge 一次都不发生、knowledge 层恒空。
// 四槽必须齐全：md_cg/nodefile.condition_space_text(require_full=True) 缺任一槽即返回 ""。
const COND_ROLE_POS: Record<string, string> = {
  user: 'dsh-hook/user-message',
  assistant: 'dsh-hook/assistant-message',
  tool: 'dsh-hook/tool-result',
}
function condSpace(role: string): Record<string, unknown> {
  // 时间维取**小时粒度**：避免把每次调用都变成不同条件（那会让归纳的共享条件退化为单点）。
  // 单位必须是**秒**：md_cg/nodefile.py 的 FULL_TIME_WINDOW_MAX = 9999999999.0 是秒级上限
  // （约 2286 年）。用毫秒（Date.now() 原值约 1.76e12）会超过该上限，时间槽被判非法丢弃，
  // 于是只余三槽 ⇒ condition_space_text(require_full=True) 返回空串 ⇒ 归纳的 common_pos
  // 恒空、knowledge 层恒空 —— 即"补了 condition_space 与不补等价"（issue #538 实测）。
  // issue #590：单位必须是**秒**（nodefile.FULL_TIME_WINDOW_MAX 为秒级上限）。
  // 此前除以 3600000 得到「小时索引」，stg(op=timeline) 把它当秒 ⇒ 显示 1970 年、排序落到末尾。
  const seconds = Math.floor(Date.now() / 1000)
  return {
    observation_position: COND_ROLE_POS[role] ?? ("dsh-hook/" + role),
    time_window: [seconds, seconds] as [number, number],
    observation_tool: 'dsh-memory-hook',
    existence_constraint: role + "-message-minlen1",
  }
}


export function desensitize(text: string): string | null {
  let out = text
  for (const { re, label } of SENSITIVE_PATTERNS) {
    out = out.replace(re, `[已过滤:${label}]`)
  }
  // 过滤后只剩占位符/空白 → 纯凭据消息，不写（或全部被替换）
  const residue = out.replace(/\[已过滤:[^\]]+\]/g, '').trim()
  if (!residue) return null
  return out
}

/** 与 `desensitize` 同规则，但**允许整条皆凭据**：返回占位串而非 null。
 *
 * issue #563 ①：注入面的两条 render（timeline / 窗口）需要「原文一定被替换，且这一条
 * 不丢」——整条皆凭据时用 `[已过滤:<类别>]` 占位保留类别与「这里有过一条」的信号，
 * 与 #354 P1-14 的诚实边界一致（保证的是原文不出现，不是不注入）。
 */
function redactKeepPlaceholders(text: string): string {
  let out = text
  for (const { re, label } of SENSITIVE_PATTERNS) {
    out = out.replace(re, `[已过滤:${label}]`)
  }
  return out
}

/** 日志面脱敏（issue #354 [P1-13]）：**无条件**过 desensitize。
 *
 *  缺陷：`ctx.logger.warn(... ${err.message})` 把上游异常消息原样拼进日志——上游
 *  把请求头/令牌回显进 message 时，凭据在控制台与日志文件里明文外泄。
 *  为什么**不**看 `opts.desensitize`：那是**写入记忆库**的开关（数据面选择），
 *  日志是诊断面，泄漏到日志不因「用户选择不脱敏记忆」而变得可接受——日志面
 *  一律 fail-closed。整条都是凭据（desensitize 返回 null）时给固定占位，不丢
 *  「这里有过一条错误」的信号。
 *
 *  ⚠️ 形参是 `unknown`（复核意见 2）：Promise 可以以**任意值**拒绝，`.catch((err) => …)`
 *  收到的未必是 Error——字符串/数字/undefined 时 `err.message` 是 undefined，若把它
 *  直接交给 `desensitize`（内部 `text.replace`）会在**错误处理路径**上抛 TypeError，
 *  而该回调已不在任何 try 内 ⇒ unhandled rejection（Node 默认终止进程）。于是
 *  「记一条 undefined 继续跑」被修成「进程退出」——比原缺陷更坏。
 *  故此处一律先安全转成字符串：Error 取 message，带字符串 message 的对象取 message，
 *  其余（含 string/undefined/null）用 String(value)。
 */
export function redactForLog(value: unknown): string {
  let text: string
  if (typeof value === 'string') {
    text = value
  } else if (value instanceof Error) {
    text = value.message
  } else if (value && typeof value === 'object'
      && typeof (value as { message?: unknown }).message === 'string') {
    text = (value as { message: string }).message
  } else {
    text = String(value)
  }
  const r = desensitize(text)
  return r === null ? '[已过滤:凭据]' : r
}

/** 时间线载荷 → 注入文本。
 *  `stg(op=timeline)` 返回 {count, limit, items:[{id, layer, start, end, preview}]}。
 *  （保留原始实现；自动召回改用下面的分级递减渲染） */
function formatTimeline(payload: unknown): string {
  const items = (payload && typeof payload === 'object'
    && Array.isArray((payload as { items?: unknown }).items))
    ? (payload as { items: Array<Record<string, unknown>> }).items
    : []
  return items
    .map((it) => {
      const preview = String(it['preview'] ?? '').replace(/\s+/g, ' ').trim()
      if (!preview) return ''
      const layer = it['layer'] ? `[${String(it['layer'])}] ` : ''
      return `- ${layer}${preview}`
    })
    .filter(Boolean)
    .join('\n')
}

// ---------------------------------------------------------------- 自动召回渲染
// 常量写死在此处（而非 config schema）——未知键会被 schema 剥离。
/** 第 1 档（最新 1 条）每条字符上限。 */
const RECALL_BASE_CHARS = 160
/** 每 N 条降一档。 */
const RECALL_DECAY_EVERY = 1
/** 每档缩放比例（−10%）。 */
const RECALL_DECAY_RATIO = 0.9
/** 最小保留字符。 */
const RECALL_MIN_CHARS = 24
/** 整块上限（与调用点 slice 对齐）。 */
const RECALL_MAX_CHARS = 1400
/** 永久层不自动注入（按需用 mdcg_recall / stg 取）。 */
// issue #929：注入面曾被 `[structural] 审核裁决记录（rev_*）` 占满——审计留痕 created_at 恒最新，
// 按时间倒序天然排最前，4 条预算全被它吃掉，一条知识都进不来（同时与 confirm 档形成喂饭循环）。
// 故把「不入注入面」的层补齐：self/anchor 有独立身份块；structural（含 rev_* 审计与机制记录）
// 与 rejected（否证记忆）都不该占据「最近记忆」预算。白名单更稳，但改动面大，先按层补齐并在
// 注入处二次过滤（见 renderTimelineDecayed 的调用点），防止未来新层再次挤入。
const RECALL_SKIP_LAYERS = new Set(['anchor', 'self', 'structural', 'rejected'])

// issue #929（第二层）：只按层拦不够——审计件本身带 `audit_trace` / `audit` 标签（mdcos._write_review_record
// 写入时打的判据单点）。将来审计件若落到别的层，按层黑名单仍会漏；故再按**标签**拦一次。
// 判据来源：md_cg/mdcos.py `_write_review_record` 的 tags=["audit", "audit_trace", ...]。
const RECALL_SKIP_TAGS = new Set(['audit_trace', 'audit'])

// 生效条件：item 为 timeline 条目（含 layer/tags）时，判它是否不得进「最近记忆」块
// 生效条件：s 为会话标识（形如 s5.<端>.<身份>.<工作区>.<时间>.<摘要>）时返回身份段小写；解析不出返回空串
function sessionUnitOf(s: unknown): string {
  const v = String(s || '')
  if (!v.startsWith('s5.')) return ''
  const parts = v.split('.')
  return parts.length >= 6 ? String(parts[2] || '').toLowerCase() : ''
}

// 工作身份：这些会话在做事（维护/设计/审计/验证），看得见工作留痕是本分；
// 其余会话（执行者/角色扮演/使用者/未登记）只看日常——这正是「工作与日常分开」。
const WORK_UNITS = new Set(['maintainer', 'designer', 'auditor', 'verifier', 'recorder', 'reflector', 'output', 'sustain'])

// 未登记身份的排查提示（使用者要求：给出定义与文档链接，否则别人无从排查）。
// 定义：会话标识须为五元组 s5.<端>.<身份>.<工作区>.<创建时间>.<首条消息摘要>，第二段即身份。
const IDENTITY_DOC = 'docs/architecture/会话身份与工作日常分离_v0.1.md'
export const IDENTITY_MISSING_HINT =
  '（本会话身份未登记：标识非五元组形态，已按「日常」处理。'
  + '定义与排查见 ' + IDENTITY_DOC + '）'

// 生效条件：unit 为空（未登记/解析失败）**且** MDCG_IDENTITY_HINT=1 时返回该提示，其余一律空串。
// 缺省**静默**（issue #997）：普通桌面会话解析不出身份是正常降级，不是故障；每轮注入排查文案
// 既占上下文，也会让模型误以为需要处理某个错误。要排查时开 MDCG_IDENTITY_HINT=1。
export function identityHint(unit: string): string {
  if (String(unit || '')) return ''
  const on = String(process.env.MDCG_IDENTITY_HINT || '').trim().toLowerCase()
  if (!(on === '1' || on === 'true' || on === 'on')) return ''
  return IDENTITY_MISSING_HINT
}

// 生效条件：item 为 timeline 条目、unit 为当前会话身份；判它是否不得进「最近记忆」块
function recallSkipItem(item: { layer?: unknown; tags?: unknown } | null | undefined, unit = ''): boolean {
  const layer = String((item && item.layer) || '')
  const work = WORK_UNITS.has(String(unit || ''))
  // 永久层与否证层：任何身份都不进「最近记忆」（前者走独立身份块，后者是否证记忆）
  if (layer === 'self' || layer === 'anchor' || layer === 'rejected') return true
  // 结构层（含审核裁决留痕）：**工作身份可看**（那是自己的工作记录），日常身份拦
  if (layer === 'structural') return !work
  if (RECALL_SKIP_LAYERS.has(layer)) return true
  const tags = Array.isArray((item as { tags?: unknown })?.tags) ? ((item as { tags: unknown[] }).tags as unknown[]) : []
  // 审计留痕：按标签再拦一次（防止它落到别的层）
  if (work) return false
  return tags.some((t) => RECALL_SKIP_TAGS.has(String(t)))
}

/** 分级递减渲染：按距当前的次序逐档收窄，早期条目信息量更大。
 *
 *  动机：注入块总长受限，而"最近 N 条"里越靠前的越可能被用到；线性等宽分配
 *  会让整块被最旧的一条挤掉。逐档递减后整块实测约 1133 字符（≈472 tok），
 *  9 条全部保留。（注意：整块仍远小于一条知识节点 500~800 tok，故本块定位是
 *  「存在性索引/提醒」，不承载知识本身——要知识请显式 mdcg_recall 并给足预算。） */
// issue #563：导出仅为可测（注入面脱敏顺序的回归用例需要直接喂 payload）。

/**
 * issue #739（注入面去重）：同一会话内**同一条记忆最多注入 `cap` 次**。
 *
 * 实测（2026-11-06，`--D-6_ai--/session-c28c8589…`，192 轮 / 39.7 MB）：
 * 「灵枢最近记忆」注入 48 次、条目出现 **362 次但只有 18 条去重后节点** ⇒ 单条最高被贴 **62 次**。
 * 上下文里同一批旧结论被反复强化会产生「复述已有结论、不再探索」的退化观感（#739 原始报告）。
 *
 * 口径：按 `layer + preview` 计（`timeline` 的 item 不带 id，且预览即渲染面），
 * 超过 cap 的条目本轮丢弃；**不丢完**——若全被滤掉则保留第一条，避免整块消失导致
 * 宿主再追加一份「没有本块」的快照（#657 的代价）。
 */
/** issue #739（2026-11-12）：注入块的逐轮去重/增量判定（纯函数，便于守卫）。
 *
 * 实测（五臂对照）：同一批记忆每轮原样重贴 => 第 2 轮起整段复述（LCS 36/54 字），
 * 而「每轮换一批」不累积（25 字只重现一轮）。故处置是去重优先于降权。
 *
 * 三种返回：
 *   full  -- 首轮或内容不可比较（不以上一轮为前缀）：原样注入；
 *   delta -- 新一轮是上一轮的追加（窗口类常见）：只注入新增部分；
 *   stub  -- 与上一轮逐字相同：注入一行占位（保留「有这块、但未变」的信号，
 *            不再重贴正文，重贴正文正是诱发复述的原料）。
 *
 * 保守边界：delta 只在「前缀关系成立」时启用（内容被改写/删减一律回 full）。
 */


// issue #739：注入块的逐轮去重状态（按会话 + 块名记上一轮正文）。
// 只在本进程内有效：插件重启后首轮必为 full（保守），不落盘。

export function deltaBlock(
  prev: string | undefined,
  next: string,
  label: string,
): { text: string; mode: 'full' | 'delta' | 'stub' } {
  if (!next) return { text: '', mode: 'full' }
  // full 也要带标题：调用方直接用 deltaBlock().text 作为块正文（不再各自拼前缀）。
  if (!prev) return { text: label + '\n' + next, mode: 'full' }
  const unchanged = label + '（与上一轮相同，略：' + String(next.length) + ' 字未变）'
  if (next === prev) return { text: unchanged, mode: 'stub' }
  if (next.startsWith(prev)) {
    const tail = next.slice(prev.length)
    if (!tail.trim()) return { text: unchanged, mode: 'stub' }
    return {
      text: label + '（增量：上一轮之后的 ' + String(tail.length) + ' 字）\n' + tail,
      mode: 'delta',
    }
  }
  return { text: label + '\n' + next, mode: 'full' }
}

export function dedupeRepeatedItems(
  payload: unknown,
  seen: Map<string, number>,
  cap = 2,
): unknown {
  const items = (payload && typeof payload === 'object'
    && Array.isArray((payload as { items?: unknown }).items))
    ? (payload as { items: Array<Record<string, unknown>> }).items
    : null
  if (!items) return payload
  const kept: Array<Record<string, unknown>> = []
  for (const it of items) {
    const key = String(it['layer'] ?? '') + '|' + String(it['preview'] ?? '')
    const n = seen.get(key) ?? 0
    if (n >= cap) continue
    seen.set(key, n + 1)
    kept.push(it)
  }
  if (kept.length === 0) {
    const first = items[0]
    return { ...(payload as object), items: first ? [first] : [] }
  }
  return { ...(payload as object), items: kept }
}
// 生效条件：opts.unit 为当前会话身份（五元组第二段）；缺省空串＝按日常处理（拦工作留痕）
export function formatTimelineDecayed(payload: unknown, opts?: { includeIdentity?: boolean; unit?: string }): string {
  const items = (payload && typeof payload === 'object'
    && Array.isArray((payload as { items?: unknown }).items))
    ? (payload as { items: Array<Record<string, unknown>> }).items
    : []
  const out: string[] = []
  let rank = 0
  for (const it of items) {
    const layer = String(it['layer'] ?? '')
    // issue #635：includeIdentity=true 时，永久层**在本块仍不渲染**（它们走独立块），
    // 这里只放宽"跳过"以便调用方取到它们——真正的分流在 renderIdentityAnchors。
    if (recallSkipItem(it, opts?.unit) && !opts?.includeIdentity) continue
    if (recallSkipItem(it, opts?.unit)) continue
    const preview = String(it['preview'] ?? '').replace(/\s+/g, ' ').trim()
    if (!preview) continue
    const tier = Math.floor(rank / RECALL_DECAY_EVERY)
    const budget = Math.max(
      RECALL_MIN_CHARS,
      Math.round(RECALL_BASE_CHARS * Math.pow(RECALL_DECAY_RATIO, tier)),
    )
    // issue #563 ①：**先脱敏、后截断**。截断会把证件/手机号切成残片，残片不再命中
    // 规则（身份证 17+1 位、手机 11 位），于是原样进入注入块。
    // 整条皆凭据（desensitize 返回 null）时**不丢该条**：用固定占位保留「这里有过一条」
    // 的信号——注入面照常成立（与 #354 P1-14 的诚实边界一致：保证的是「原文不出现」，
    // 不是「不注入」）。
    const safe = redactKeepPlaceholders(preview)
    // issue #762：预算落在 emoji 中间时 `slice` 会劈出孤立代理（宿主 JSON.stringify
    // 产出 "\ud83d" ⇒ 整条请求 400、会话永久废）。改走码元安全截断（不拆代理对）。
    out.push(`- [${layer}] ` + (safe.length > budget ? truncateSafe(safe, budget) + '…' : safe))
    rank += 1
    if (out.join('\n').length >= RECALL_MAX_CHARS) break
  }
  return truncateSafe(out.join('\n'), RECALL_MAX_CHARS)   // issue #762：拼完再切也不劈代理对
}

/** 身份锚点块（issue #635）：只取永久层（self/anchor），独立预算。 */
export const IDENTITY_MAX_ITEMS = 3
export const IDENTITY_MAX_CHARS = 640
export const IDENTITY_ITEM_CHARS = 160

export function renderIdentityAnchors(payload: unknown): string {
  const items = (payload && typeof payload === 'object'
    && Array.isArray((payload as { items?: unknown }).items))
    ? (payload as { items: Array<Record<string, unknown>> }).items
    : []
  const out: string[] = []
  for (const it of items) {
    const layer = String(it['layer'] ?? '')
    if (!RECALL_SKIP_LAYERS.has(layer)) continue
    const preview = String(it['preview'] ?? '').replace(/\s+/g, ' ').trim()
    if (!preview) continue
    const safe = redactKeepPlaceholders(preview)
    out.push('  - [' + layer + '] ' + (safe.length > IDENTITY_ITEM_CHARS ? truncateSafe(safe, IDENTITY_ITEM_CHARS) + '…' : safe))
    if (out.length >= IDENTITY_MAX_ITEMS) break
    if (out.join('\n').length >= IDENTITY_MAX_CHARS) break
  }
  return truncateSafe(out.join('\n'), IDENTITY_MAX_CHARS)   // issue #762
}

// ---------------------------------------------------------------- 会话窗口渲染
// 「短期会话窗口」（contextWindow）的取数/渲染常量。与上方 RECALL_* 同款纪律：
// 常量写死在此处（而非 config schema——未知键会被 schema 剥离）。
/** 窗口块取数的整包 token 预算（服务端 `session_recall` 的 budget_tokens）。
 *
 *  ⚠️ 这是**整包**预算，不是 recent 段的独立预算：notes/goals/tasks/self_state
 *  与 recent 共享（服务端裁剪循环交替丢 recent / notes 尾部，md_cg/mdcos.py:
 *  3351-3362）。取 600 是**有意保守**——本块定位是「存在性锚点 / 接续提示」，
 *  宁可少注入几条，也不挤占宿主上下文。实测（空库 + 10 条窗口条目）：
 *  budget_tokens=600 → recent 段 8 条；1200 → 10 条。 */
const WINDOW_BUDGET_TOKENS = 600
/** 单条窗口条目预览上限（字符）。 */
const WINDOW_ITEM_CHARS = 120
/** 窗口块总长上限（字符）。
 *
 *  issue #712（2026-10-30）：归因前缀（`[MM-DD HH:mm|会话|密级] `，约 20 字符/行）
 *  会占预算，故由 800 上调到 **900**（10 行 × 20 = 200，实测内容量持平）。
 *  该块定位仍是「存在性锚点 / 接续提示」——宁可少注入几条，不挤占宿主上下文。 */
const WINDOW_MAX_CHARS = 900
/** 单条窗口条目的 role 字段上限（字符，issue #354 [P1-12]）。
 *
 *  缺陷：`text` 有 120 字上限，`role` 却**完全不限长**——一条 3000 字的恶意
 *  role 使首行 3284 字（首行因 `used === 0` 绕过总预算判据），随后 `used > 800`
 *  让下一条正常历史立刻 break，整个窗口被单条记录劫持。
 *  role 只是 `user`/`assistant` 一类的短标签，32 字足够任何合法取值。 */
const WINDOW_ROLE_CHARS = 32

/** 会话窗口载荷 → 注入文本（限幅沿 RECALL 分级渲染的风格：单条 ≤120 字、
 *  整块 ≤800 字）。
 *
 *  `cg(op=session, action=recall)` 的 `recent` 段 = `{role, text, t}` 列表，
 *  按**新→旧**排列（服务端 `recent_events` 的 newest_first）。渲染取**旧→新**
 *  （对话流水的自然阅读序），但**裁剪保最新**：先按服务端序（新→旧）逐条
 *  试放入上限（放不下就**停在更旧的条目上**，整条不放入），最后整体反转
 *  ——总长受限时丢掉的是**最旧**条目（近因优先），且**不切条目中间**
 *  （逐条整放/整弃；最后才 slice 是错的——那会把最新一条切掉半截）。
 *
 *  空载荷 / 无 recent 段 / 全空条目 → 返回空串（调用方据此**不 push** 第二块）。 */
// issue #563：同上，导出仅为可测。
export interface SessionWindowOptions {
  /** 当前会话 id；提供时用于标注「本会话」还是「其他会话」（不用于过滤——
   *  过滤由服务端 `session_recall` 按 `meta.session` 完成，前端再滤一次
   *  会与服务端判据分裂成两份，本仓已多次栽在这上面）。 */
  session?: string
  /** 是否渲染归因前缀（默认 true）。设 false 可得旧格式（仅测试/回退用）。 */
  attribution?: boolean
}

export function formatSessionWindow(
  payload: unknown, limit: number, opts: SessionWindowOptions = {},
): string {
  const items = (payload && typeof payload === 'object'
    && Array.isArray((payload as { recent?: unknown }).recent))
    ? (payload as { recent: Array<Record<string, unknown>> }).recent
    : []
  const rows: string[] = []
  const max = Math.max(1, Math.floor(limit) || 10)
  let used = 0
  const curSid = String(opts.session ?? '').trim()
  const wantAttr = opts.attribution !== false
  // issue #712（2026-10-30）：归因前缀——让模型能区分「本会话/其他会话」「私有/共有」
  // 「刚刚/过去」。库层与注入面已带齐四要素（md_cg/mdcos.py 的 recent 段），此处负责
  // **渲染出来**；不渲染等于模型永远看不到，等于没做（这正是 PR #712 的原病灶）。
  // ⚠️ 本改动**变更输出格式**（BREAKING）：原 `[role] text` → `[MM-DD HH:mm|会话|密级] [role] text`。
  // 前缀会占预算，故 WINDOW_MAX_CHARS 同步上调（见该常量注释）。
  const stamp = (t: unknown): string => {
    const n = Number(t)
    if (!Number.isFinite(n) || n <= 0) return '??-?? ??:??'
    const d = new Date(n * 1000)
    const p = (x: number): string => String(x).padStart(2, '0')
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
  }
  const sessTag = (s: unknown): string => {
    const v = String(s ?? '').trim()
    if (!v) return '?'
    if (curSid && v === curSid) return '本'
    // issue #762：**负索引** `slice(-4)` 从尾部切，起点可能正好落在低位代理上（半个
    // 字符）。先清孤立代理，再在必要时向前扩一个码元，保证不从中劈开。
    const clean = stripLoneSurrogates(v)
    let st = Math.max(0, clean.length - 4)
    if (st > 0) {
      const c0 = clean.charCodeAt(st)
      const c1 = clean.charCodeAt(st - 1)
      if (c0 >= 0xdc00 && c0 <= 0xdfff && c1 >= 0xd800 && c1 <= 0xdbff) st -= 1
    }
    return `会话${clean.slice(st)}`
  }
  const sensTag = (s: unknown): string => {
    const v = String(s ?? '').trim().toLowerCase()
    if (v === 'private' || v === 'secret') return '私'
    if (v === 'public' || v === 'internal' || v === 'restricted') return '共'
    return '?'
  }
  for (const it of items.slice(0, max)) {
    // issue #354 [P1-12]：role 与 text 同受单条上限约束——只限 text 时一条超长
    // role 就能让首行突破整块预算并把后续历史全部挤出（首行 used===0 绕过了
    // 下方总预算判据）。role 截断后再判空，仍为空则回落 'user'。
    const role = truncateSafe(String(it['role'] ?? '').trim(), WINDOW_ROLE_CHARS) || 'user'   // issue #762
    const preview = String(it['text'] ?? '').replace(/\s+/g, ' ').trim()
    if (!preview) continue
    // issue #563 ①：同上——窗口块每行也**先脱敏、后截断**，否则截断残片绕过注入侧脱敏。
    const safe = redactKeepPlaceholders(preview)
    const body = safe.length > WINDOW_ITEM_CHARS
      ? truncateSafe(safe, WINDOW_ITEM_CHARS) + '…'   // issue #762
      : safe
    const attr = wantAttr
      ? `[${stamp(it['t'])}|${sessTag(it['session'])}|${sensTag(it['sensitivity'])}] `
      : ''
    const row = `${attr}[${role}] ${body}`
    const next = used === 0 ? row.length : used + 1 + row.length
    // issue #354 [P1-12]：单条超预算时不再「首条整放」——超过 WINDOW_MAX_CHARS 的
    // 行一律不放（截断 body 已在上面做完，理论上不可达，作 fail-closed 兜底）。
    if (next > WINDOW_MAX_CHARS) {
      if (used === 0) continue
      break
    }
    rows.push(row)
    used = next
  }
  return rows.reverse().join('\n')
}

/** 取宿主会话标识（只用于**归因/隔离**，不参与任何权限判断）。
 *
 *  动机：记忆写入必须带会话身份才能区分不同会话；读取默认只看本会话（防串台），
 *  而「所有会话做了什么」用显式 session="*" 取。两侧都依赖这个标识。
 *
 *  字段名按 DSH 既有形态（`id` / `sessionId`）防御式读取，取不到就返回空串——
 *  空串在上游一律等同「不分会话」（退回旧行为），故宿主改字段名最坏只是失去
 *  隔离能力，不会注入错块、不会抛错。 */
function sessionIdOf(raw: unknown): string {
  const s = raw as { id?: unknown; sessionId?: unknown } | null | undefined
  const v = s?.id ?? s?.sessionId
  return typeof v === 'string' ? v.trim() : ''
}

// ---- 会话五元组接线（goal-caf158e5 第①步）----
// 为什么需要：真实库里五元组标识 **0 条**（旧形态 82.7%），「用途」维度因此没有输入。
// 设计：端侧在**首条用户消息**处按五元组算出标识，并记住「宿主标识 → 五元组」的映射，
// 之后的写入与读取都用五元组；**已写入的旧标识不回填**（纪律）。
// 开关：缺省关闭（MDCG_SESSION5=1 或 opts.session5=true 才启用）——避免在身份段取值定稿前改行为。
const HOST_TO_S5 = new Map<string, string>()

// 身份取值（选项 C：**配置里登记**，不由端侧推断、不猜）：
//   MDCG_SESSION5_UNITS='前缀=身份;前缀=身份' —— 按宿主会话标识前缀匹配，先长后短；
//   未匹配则回退 MDCG_UNIT；两者都无 ⇒ 'agent'（保守默认）。
// 为什么这么设计：实测真实库五元组 0 条，而身份段语义必须由使用者决定（agent/维护者/设计者…）。
let UNIT_MAP: Array<[string, string]> | null = null
function unitFor(hostSid: string): string {
  if (UNIT_MAP === null) {
    UNIT_MAP = []
    for (const part of String(process.env.MDCG_SESSION5_UNITS || '').split(';')) {
      const i = part.indexOf('=')
      if (i > 0) UNIT_MAP.push([part.slice(0, i).trim(), part.slice(i + 1).trim().toLowerCase()])
    }
    UNIT_MAP.sort((a, b) => b[0].length - a[0].length)
  }
  for (const [prefix, unit] of UNIT_MAP) if (prefix && hostSid.startsWith(prefix) && unit) return unit
  return String(process.env.MDCG_UNIT || 'agent').trim().toLowerCase() || 'agent'
}

// 生效条件：给出宿主会话标识与首条用户消息，返回五元组标识；开关未启用或无法算出时返回空串（不猜）
function s5For(hostSid: string, firstMessage: string): string {
  if (!hostSid || isSession5(hostSid)) return hostSid || ''
  const on = process.env.MDCG_SESSION5 === '1'
  if (!on) return ''
  const cached = HOST_TO_S5.get(hostSid)
  if (cached) return cached
  try {
    const made = makeSession5(
      'dsh',
      unitFor(hostSid),
      process.cwd(),
      Math.floor(Date.now() / 1000),
      firstMessage || hostSid,
    )
    HOST_TO_S5.set(hostSid, made)
    return made
  } catch {
    return ''
  }
}


// UNASSIGNED_SESSION（会话归属未知时的显式占位常量）单点已移至
// lib/session_state.ts（B 治本批：本文件与工具面共用同一常量与同一会话状态）。

/** H1 **会话级**判据：这条 session 是否「子代理/委派子会话」。
 *
 *  字段来源（DSH 类型面，dsh-session/lib/types/types.d.ts）：实装 DSH 2.0
 *  （`dsh-0.2.0-rc.2`）:81 `header.origin?: 'subagent'`「Coarse product
 *  classification for a session created as a subagent child」；:87
 *  `header.delegationDepth?: number`「absent (zero) for a top-level session,
 *  parent depth + 1 for a subagent child」（本仓 devDeps `0.1.0-rc.8` 同字段
 *  在 :64 / :70）。
 *
 *  ⚠️ **观测面（2026-10-05 订正）**：本机**已装** DSH 2.0（`dsh-0.2.0-rc.2`）；
 *  19 场真实会话（`sessions/…/session.v4.jsonl.zstd`）观测到会话头
 *  `delegationDepth=0` 真实在写（19/19），`origin` 键从未出现。**仍未观测**：
 *  `origin='subagent'` / `delegationDepth>0` 的真实出现。故判据取
 *  「**字段在场且取值匹配才拦**」的形态：header 缺失 / 非对象 / 两个字段都取不到
 *  或不匹配 → 一律返回 false（**不拦**，安全退化为既有行为），绝不因字段缺失而
 *  报错，也不因此改变既有写入行为。
 *
 *  默认行为（显式声明）：**子代理会话的自动记忆默认拦掉**（默认拦）——委派指令是
 *  「另一个 agent 发给本 agent 的指令」，不是用户的长期记忆，写进来会污染真人记忆；
 *  而判据不确定时**默认放行**（字段缺失即不拦）——宁可多记，不可因宿主字段缺失
 *  而静默丢掉真人记忆。 */
function isSubagentSession(session: unknown): boolean {
  const header = (session as { header?: unknown } | null | undefined)?.header
  if (!header || typeof header !== 'object') return false
  const h = header as { origin?: unknown; delegationDepth?: unknown }
  if (h.origin === 'subagent') return true
  const depth = h.delegationDepth
  return typeof depth === 'number' && Number.isFinite(depth) && depth > 0
}

/** H1 **消息级**判据：这条消息是否是「另一个 agent 发给本 agent 的」（委派/中继）。
 *
 *  字段来源（DSH 类型面，dsh-llm/lib/types/message.d.ts）：实装 DSH 2.0 里 `'relay'`
 *  在 `ContextFormed` 判别联合上（:90 `readonly form: 'relay';`；:55-56 注释原文
 *  「A message another agent addressed to this one」），该联合由各生产者按需混入自己的
 *  source 类型——2.0 的 `MessageSourceMap` 注释明确**无共享 catch-all `plugin`
 *  类别**，`kind` 由各生产者声明在自己的模块里（:94-100；本仓 devDeps
 *  `0.1.0-rc.8` 同段在 :52 / :86）。
 *
 *  ⚠️ **观测面（2026-10-05 订正）**：本机**已装** DSH 2.0；19 场真实会话中
 *  `form='relay'` 从未出现（270 条 `user/message` 实测无 relay），即**真实出现
 *  仍未观测**。故同样取「字段在场且取值匹配才拦」；source 缺失/非对象 → false。
 *
 *  与既有 `kind !== 'user'` 判据的关系：`kind` 非 `'user'` 的中继**本就被**那条拦掉
 *  （19 场实测的注入类 kind 均非 `'user'`）；本判据放在它**之前**，是为了
 *  ① 不把委派判定押在 `source.kind` 单点上、② 覆盖「生产者把中继标成
 *  `kind='user'` 且带 form」这一类型面之外的形态——子会话的**首轮用户提示**就可能
 *  是这种：它与真人输入在 `kind` 上不可分，只有会话级判据（或这里的 form）能拦。 */
/** issue #695：会话是否在 `memory.excludeSessions` 里（精确 / `*` 后缀前缀匹配）。
 *  形态不符（非数组 / 非字符串项）一律忽略——不因配置写错就静默关掉真人记忆。 */
function isExcludedSession(sid: string, list: unknown): boolean {
  if (!sid || !Array.isArray(list)) return false
  for (const raw of list) {
    if (typeof raw !== 'string' || !raw) continue
    if (raw === '*') continue          // 裸 * 会关闭全部会话 ⇒ 忽略（安装时已 warn）
    if (raw.endsWith('*')) {
      const prefix = raw.slice(0, -1)
      if (!prefix) continue            // 防御：空前缀不匹配任何人
      if (sid.startsWith(prefix)) return true
    } else if (sid === raw) {
      return true
    }
  }
  return false
}

/** 主库 content → preview 的截断长度（与 `md_cg/hottier.py` 的 PREVIEW_MAX 同值）。 */
const READ_PREVIEW_MAX = 300

/** issue #749 修复：`cg(op=read)` 的**返回契约**在两条路径上不同，归一成条目数组。
 *
 *  病象（0.10.4 实测）：自动注入块只含本会话 contextual 裸消息，跨会话 knowledge
 *  层零浮现。同一 query 显式 `cg(op=read)` 能 rank 命中 ⇒ 检索没坏，是注入面读错字段。
 *
 *  契约真相（md_cg/mcp_server.py，两条路径**形状不同**）：
 *   · 热层命中（`_try_hot_first`）→ `{ ok, query, k, count, items: [{ id, layer, preview, score, source }], source: 'hot', meta }`
 *   · 主库检索（`op == "read"` 尾部）→ `{ meta, results: [{ node: { id, path, frontmatter, content, verification_state }, score, state, reason, usable? }] }`
 *  PR #916 按**热层**形态取值（`kr.items ?? kr`），而热层在运行时从未被构建
 *  （`hottier.ensure/build` 全包零调用点；构建脚本 `scripts/sync_hot_tier.py` 未进
 *  `package.json` 的 files 白名单）⇒ 恒走主库分支 ⇒ 恒拿不到数组 ⇒ 整块静默为空。
 *
 *  故此处兼容三种形态，并把主库的 `node.content` 压成 `preview`（渲染循环只认
 *  preview，主库形态没有该字段）：
 *   · `{ items: [...] }`   热层
 *   · `{ results: [...] }` 主库（解包 `r.node`；`layer` 在 `frontmatter.layer`）
 *   · `[...]`              裸数组
 *
 *  只做**读取侧归一**：不改检索、不改写入、不改渲染循环的字段名。
 *  `usable === false`（issue #722 条件闸判不可用）由调用方剔除，本函数只透出。 */
function normalizeReadItems(payload: unknown): Array<Record<string, unknown>> {
  const isObj = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v)
  const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
  let rows: unknown[] = []
  if (isObj(payload)) {
    rows = asArray(payload['items'])
    if (!rows.length) rows = asArray(payload['results'])
  } else {
    rows = asArray(payload)
  }
  const out: Array<Record<string, unknown>> = []
  for (const raw of rows) {
    if (!isObj(raw)) continue
    const node = isObj(raw['node']) ? raw['node'] : raw
    const fm = isObj(node['frontmatter']) ? node['frontmatter'] : {}
    const content = String(node['content'] ?? '')
    const preview = String(node['preview'] ?? content).replace(/\s+/g, ' ').trim()
    if (!preview) continue
    out.push({
      id: node['id'],
      layer: node['layer'] ?? fm['layer'] ?? '',
      // 预览口径对齐 hottier（`PREVIEW_MAX = 300`）：主库 content 最长 50 KiB，
      // 不截断会让单条吃掉整块预算（本块另有 RECALL_MAX_CHARS 总闸）。
      preview: preview.length > READ_PREVIEW_MAX ? preview.slice(0, READ_PREVIEW_MAX) : preview,
      score: typeof raw['score'] === 'number' ? raw['score'] : node['score'],
      usable: raw['usable'] ?? node['usable'],
    })
  }
  return out
}

function isRelayedMessage(source: unknown): boolean {
  const s = source as { form?: unknown } | null | undefined
  return !!s && typeof s === 'object' && s.form === 'relay'
}

/** 安装自动记忆钩子（effect 作用域内，随插件卸载自动移除）。
 * 返回幂等收尾函数，由调用方随插件关闭/更新调用，输出一次审计摘要（#606）。
 *
 *  mdcg 为 null（config.mdcg.enabled=false）时自动记忆整体停用：记忆真源是
 *  认知图，没有它就没有可写的去处——**不会退回 AEIS**（AEIS 已不存记忆）。 */
/** 这条事件的「收到时刻」（秒）。判据（使用者 2026-11-25）：**发送不可见，收到才可见。**
 *
 *  宿主给每个事件写 `time`（毫秒），那就是我们能观测到的唯一时间事实。
 *  取不到/非法 → null（**不猜现在**）：宁可没有这个戳，也不编一个。 */
export function eventReceivedAt(event: unknown): number | null {
  const t = (event as { time?: unknown } | null | undefined)?.time
  return typeof t === 'number' && Number.isFinite(t) && t > 0 ? t / 1000 : null
}

// ═══════════════════════════════════════════════════════════════════════════
// 注入内核（**单点**）：真实注入路径与 `mdcg_inject_preview`（仅调试）共用这一份取数/渲染。
//
// 为什么必须共用：预览的全部价值在「它显示的就是真注入」。若预览另抄一份渲染逻辑，
// 两份迟早漂移（改一处忘一处），预览就会给出**看起来对**的假证据——比没有预览更坏。
// 故内核是唯一实现，`installMemoryHooks` 里的 buildInjectionBlocks 只是它的参数绑定。
//
// 零副作用（预览侧的硬约束，改这里时勿回退）：
//   ① 内核只**读**图（timeline / read / sessionRecall）与既有的渲染纯函数；
//   ② 内核唯一会推进的状态是**去重配额表**（`seenStore`，即 injectSeen 的内容）。
//      `advanceState=false`（预览）时内核先深克隆一份再写——调用方就算误传真实
//      injectSeen 也写不进真实表，「看一次预览 ⇒ 真注入少一条」在此被切断；
//   ③ `injectSeen` / `lastSent` / `lastInjected` / `lastUserText` / `pendingReminder`
//      等实例级状态一律经**参数**进出：内核拿不到它们的容器，也就无法顺手改一个；
//   ④ 不写记忆库、不落 `_audit.jsonl`（审计只在 installMemoryHooks 的写入/过滤分支里记）。
// ═══════════════════════════════════════════════════════════════════════════

/** 一块待注入内容。`body` 是**未包裹**的正文（已脱敏、已截断）；
 *  `label` 是块标题（contexts 通道把它拼在正文前）；`name` 是归属名与去重键。 */
export interface InjectionBlock { name: string; label: string; body: string }

/** 注入块类别（诊断面的稳定枚举）。 */
export type InjectionBlockKind = 'recent-memory' | 'identity-anchor' | 'session-window'

/** 内核可见的图客户端面（**显式收窄**：预览拿不到 remember/write 这类写方法）。 */
export interface InjectionKernelGraph {
  isReady(): boolean
  timeline(limit?: number, extra?: Record<string, unknown>): Promise<unknown>
  read(query: string, extra?: Record<string, unknown>): Promise<unknown>
  sessionRecall(session: string, recentLimit: number, budgetTokens: number): Promise<unknown>
}

/** 内核日志面（与 ctx.logger 兼容的最小子集）。 */
export interface InjectionKernelLogger {
  info(message: string): void
  warn(message: string): void
}

/** 脱敏发生在哪一层（诊断面三态；判据见 InjectionBlockReport.desensitized）。 */
export type InjectionRedaction = 'none' | 'renderer' | 'block'

/** 单块诊断：回答「这块为什么是空的 / 少了哪些字」。 */
export interface InjectionBlockReport {
  kind: InjectionBlockKind
  /** 块归属名（与 assembly.contexts / 消息账本里的 name 同源）。 */
  name: string
  label: string
  /** 人话来源：这块从哪儿取来（诊断第一问）。 */
  source: string
  /** 服务端返回的源条目数。 */
  fetched_items: number
  /** 进入渲染的条目数（时间线=去重后条目；身份/窗口=渲染出的行数）。 */
  kept_items: number
  /** 被 `dedupeRepeatedItems` 按 per-session cap（2）丢弃的条目数。 */
  dedupe_dropped: number
  /** 渲染出的非空行数。 */
  rendered_lines: number
  /** 合成文本长度（未截断、未脱敏）。 */
  raw_chars: number
  /** 被外层 `truncateSafe(text, RECALL_MAX_CHARS)` 截掉的字符数（块内逐条预算截断
   *  已体现在 raw_chars 里，不重复计）。 */
  truncated_chars: number
  /** 脱敏改写的净字符差（`截断后长度 − 脱敏后长度`；占位串比原文长时为负）。 */
  desense_chars: number
  /** 是否发生脱敏，以及**由哪一层**做的（issue #563① 先把块内渲染器脱敏，块级
   *  `desensitize()` 是第二道）。`renderer` = 源条目里命中凭据形态（由块内渲染器
   *  的先脱敏后截断处理）；`block` = 块级 desensitize 改写了正文；`none` = 未命中。 */
  desensitized: InjectionRedaction
  /** 是否真的产出该块；false 时看 skip_reason。 */
  emitted: boolean
  /** 未产出的原因（emitted=true 时为 null）。字面写清「为什么空」。 */
  skip_reason: string | null
  /** 该类块特有的计数（knowledge_items / anchor_items / window_degraded 等）。 */
  details: Record<string, unknown>
}

/** 整份诊断。 */
export interface InjectionDiagnostics {
  session: string
  /** 图是否就绪（false 时三块通常全空——取数会抛，已在 skip_reason 里记下）。 */
  graph_ready: boolean
  inject_via: string
  auto_recall_enabled: boolean
  /** 实际生效的召回条数（配置 clamp 后）。 */
  auto_recall_limit: number
  /** 是否被预览的 limit 参数覆盖（覆盖后与真注入不再逐字可比）。 */
  recall_limit_overridden: boolean
  identity_block_enabled: boolean
  context_window: { enabled: boolean; turns: number }
  /** 去重 cap（与 `dedupeRepeatedItems(..., 2)` 同源）。 */
  dedupe_cap: number
  /** 配额表键（`sid || '__no_sid__'`）。 */
  seen_key: string
  /** 内核是否推进了状态。真实注入 true；预览必须恒为 false。 */
  state_advanced: boolean
  blocks_emitted: number
  total_chars: number
  /** 人话提示（空会话 / 关闭态 / limit 被覆盖 / 脱敏生效…）。 */
  notes: string[]
  blocks: InjectionBlockReport[]
}

/** 内核入参（**唯一**的取数/渲染入口）。 */
export interface InjectionKernelDeps {
  session: string
  graph: InjectionKernelGraph
  opts: MemoryHooksOptions
  /** 去重配额**整表**（会话 → (layer|preview) → 已注入次数）。真实路径传实例级
   *  injectSeen；预览传一次性深克隆 ⇒ 预览不吃真实配额（本任务的硬验收点）。 */
  seenStore: Map<string, Map<string, number>>
  /** issue #749 的查询式检索种子（最近一条真实用户消息）。**由调用方取**——
   *  内核不碰 lastUserText 容器（零副作用第 ③ 条）。 */
  queryText?: string
  /** 是否允许推进状态。false（预览）= 内核先深克隆 seenStore 再写。 */
  advanceState: boolean
  cw: { enabled: boolean; turns: number }
  logger: InjectionKernelLogger
  /** 取数上限覆盖（**仅预览的 limit 参数**用）。缺省 = opts.autoRecallLimit。 */
  recallLimitOverride?: number
}

/** 去重配额表的**深克隆**（值全是 number，一层足够）：预览只写这份克隆。 */
export function cloneSeenStore(
  store: Map<string, Map<string, number>>,
): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>()
  for (const [key, counts] of store) out.set(key, new Map(counts))
  return out
}

/** 这段原文**会不会**被脱敏规则改写？与 `redactKeepPlaceholders` / `desensitize`
 *  同一套规则（SENSITIVE_PATTERNS 单点），只回答「命中与否」，不做替换。
 *  用途：诊断面区分「脱敏发生在块内渲染器」还是「发生在块级 desensitize」。 */
function wouldRedact(text: string): boolean {
  return redactKeepPlaceholders(text) !== text
}

/** 载荷 → 条目数组（与各渲染器同口径：`{items:[…]}` / 防御式空）。 */
function itemsOf(payload: unknown): Array<Record<string, unknown>> {
  if (payload && typeof payload === 'object'
    && Array.isArray((payload as { items?: unknown }).items)) {
    return (payload as { items: Array<Record<string, unknown>> }).items
  }
  return []
}

/** 非空行数（诊断读数：从**产物**数，不重算渲染判据）。 */
function countLines(text: string): number {
  if (!text) return 0
  return text.split('\n').filter((line) => line.trim()).length
}

/**
 * 取数 + 渲染三块内容（**内核**）。分块降级：单块失败只 warn 并跳过该块，
 * 绝不越过会话流边界。
 *
 * 返回 `blocks`（与旧实现逐字段相同的块）与 `diagnostics`（预览用；真实注入丢弃）。
 * ⚠️ `diagnostics` 的构造不得改变任何渲染判据——它只读中间量，不参与决定。
 */
export async function buildInjectionBlocksKernel(deps: InjectionKernelDeps): Promise<{
  blocks: InjectionBlock[]
  diagnostics: InjectionDiagnostics
}> {
  const { session: sid, graph, opts, cw } = deps
  const logger = deps.logger
  const blocks: InjectionBlock[] = []
  const reports: InjectionBlockReport[] = []
  const notes: string[] = []

  const configuredLimit = Math.max(1, Math.min(10, opts.autoRecallLimit || 4))
  const wantedLimit = deps.recallLimitOverride
  const overridden = typeof wantedLimit === 'number' && Number.isFinite(wantedLimit)
  const recallLimit = overridden
    ? Math.max(1, Math.min(10, Math.floor(wantedLimit as number)))
    : configuredLimit

  // 配额表：唯一会被推进的状态。预览（advanceState=false）先深克隆——即使调用方误传
  // 真实 injectSeen，也写不进真实表（第二道保险；第一道是调用方传克隆）。
  const seenStore = deps.advanceState ? deps.seenStore : cloneSeenStore(deps.seenStore)
  const seenKey = sid || '__no_sid__'
  let seenMap = seenStore.get(seenKey)
  if (!seenMap) { seenMap = new Map<string, number>(); seenStore.set(seenKey, seenMap) }

  // ── ① 最近记忆（含 issue #749 跨会话 knowledge 浮现）────────────────────
  const recallReport: InjectionBlockReport = {
    kind: 'recent-memory',
    name: 'lingshu:auto-recall',
    label: '【灵枢最近记忆】',
    source: 'stg timeline（本会话）+ cg read（跨会话 knowledge，#749）',
    fetched_items: 0, kept_items: 0, dedupe_dropped: 0, rendered_lines: 0,
    raw_chars: 0, truncated_chars: 0, desense_chars: 0, desensitized: 'none',
    emitted: false, skip_reason: null, details: { knowledge_items: 0, identity_hint: false },
  }
  reports.push(recallReport)
  try {
    const timelinePayload = await graph.timeline(recallLimit, sid ? { session: sid } : {})
    const timelineItems = itemsOf(timelinePayload)
    recallReport.fetched_items = timelineItems.length
    // issue #749：拿最近一条用户消息做一次查询式检索，**不带会话过滤**——不走会话
    // 过滤才可能跨会话；private/secret 属会话绑定档，服务端 _readable 会挡住。
    let knowItems: Array<Record<string, unknown>> = []
    try {
      const q749 = deps.queryText
      if (q749) {
        const kr = await graph.read(q749.slice(0, 200), { k: recallLimit })
        knowItems = normalizeReadItems(kr)
          // 只取非 contextual 层：contextual 由 timeline 块负责，避免同一批裸消息被两条通路各贴一遍。
          .filter((it) => String((it || {})['layer'] ?? '') !== 'contextual')
          // 条件闸判不可用（issue #722）的不进注入面
          .filter((it) => it['usable'] !== false)
      }
    } catch (err) {
      logger.info(`dsh-memory: 跨会话知识检索未生效（已跳过）: ${redactForLog(err)}`)
    }
    let knowText = ''
    if (knowItems.length) {
      const seenIds = new Set<string>()
      const lines749: string[] = []
      for (const it of knowItems) {
        const id749 = String((it || {})['id'] ?? '')
        if (!id749 || seenIds.has(id749)) continue
        seenIds.add(id749)
        const layer749 = String((it || {})['layer'] ?? '')
        const prev749 = String((it || {})['preview'] ?? '').replace(/\s+/g, ' ').trim()
        if (!prev749) continue
        lines749.push(`- [${layer749 || 'knowledge'}] ${prev749}`)
        if (lines749.length >= recallLimit) break
      }
      if (lines749.length) knowText = lines749.join('\n')
    }
    recallReport.details['knowledge_items'] = knowText ? countLines(knowText) : 0
    const deduped = dedupeRepeatedItems(timelinePayload, seenMap, 2)
    const keptItems = itemsOf(deduped).length
    recallReport.kept_items = keptItems
    recallReport.dedupe_dropped = Math.max(0, timelineItems.length - keptItems)
    const timelineText = formatTimelineDecayed(deduped, { unit: sessionUnitOf(sid) })
    // issue #749：knowledge 条目在前（跨会话知识），时间线在后（本会话工作记忆）
    // ⚠️ 后缀表达式**逐字**沿用旧实现（含 identityHint 返回空串时照样拼 '\n' 的行为）：
    // 注入正文必须与重构前逐字节相同，否则「每步照旧 push」的稳定性判据会翻车。
    const hintSuffix = (timelineText && !timelineText.includes('身份未登记'))
      ? '\n' + identityHint(sessionUnitOf(sid))
      : ''
    const text = [knowText, timelineText].filter(Boolean).join('\n') + hintSuffix
    // 脱敏与截断只作用于**注入副本**（issue #354 [P1-14]）：库内原文保真。
    // desensitize 返回 null = 整条除了占位符没有别的内容（纯凭据），此时不注入。
    recallReport.raw_chars = text.length
    recallReport.details['identity_hint'] = !!hintSuffix.trim()
    const recallClipped = truncateSafe(text, RECALL_MAX_CHARS)
    recallReport.truncated_chars = Math.max(0, text.length - recallClipped.length)
    const recallBody = desensitize(recallClipped)
    // 块级与渲染器级各判一次：条目级凭据由 formatTimelineDecayed 的先脱敏后截断处理，
    // 此时块级 desensitize 看到的已是占位串（不会改写），只看块级会漏报。
    recallReport.desensitized = (recallBody !== null && recallBody !== recallClipped)
      ? 'block'
      : (timelineItems.some((it) => wouldRedact(String(it['preview'] ?? ''))) ? 'renderer' : 'none')
    recallReport.desense_chars = recallClipped.length - (recallBody ?? '').length
    recallReport.rendered_lines = countLines(recallBody ?? '')
    if (recallBody) {
      blocks.push({
        name: 'lingshu:auto-recall',
        label: '【灵枢最近记忆】',
        body: recallBody,
      })
      recallReport.emitted = true
    } else {
      recallReport.skip_reason = text.trim()
        ? 'all-credentials: 整块只剩凭据占位（desensitize→null），真实注入同样不发'
        : (timelineItems.length
          ? 'empty: 条目全部被层过滤或预览为空（recallSkipItem）'
          : 'empty: 服务端 timeline 无条目')
    }
  } catch (err) {
    logger.warn(`dsh-memory: 自动召回注入失败（已跳过该块）: ${redactForLog(err)}`)
    recallReport.skip_reason = `error: ${redactForLog(err)}`
  }

  // ── ② 身份锚点（issue #715：**独立取数**，不带会话过滤——self/anchor 恒为
  //    unattributed，用会话过滤去筛人格节点是类别错误）──────────────────────
  const identityReport: InjectionBlockReport = {
    kind: 'identity-anchor',
    name: 'lingshu:identity-anchor',
    label: '【灵枢身份锚点】（self/anchor 层，独立预算）',
    source: 'stg timeline（不带会话过滤；只取 self/anchor 层）',
    fetched_items: 0, kept_items: 0, dedupe_dropped: 0, rendered_lines: 0,
    raw_chars: 0, truncated_chars: 0, desense_chars: 0, desensitized: 'none',
    emitted: false, skip_reason: null, details: { anchor_items: 0 },
  }
  reports.push(identityReport)
  if (opts.autoRecallIdentity !== true) {
    identityReport.skip_reason = 'disabled: memory.autoRecallIdentity=false（真实注入也不生成此块）'
  } else {
    try {
      const identityPayload = await graph.timeline(IDENTITY_MAX_ITEMS * 3, {})
      identityReport.fetched_items = itemsOf(identityPayload).length
      const idText = renderIdentityAnchors(identityPayload)
      identityReport.raw_chars = idText.length
      identityReport.rendered_lines = countLines(idText)
      identityReport.kept_items = identityReport.rendered_lines
      identityReport.details['anchor_items'] = identityReport.rendered_lines
      // 该渲染器内部已先脱敏（redactKeepPlaceholders）再截断——块级 desensitize 此时
      // 看到的已是占位串，故按**源条目**判定（同一套规则，非另写判据）。
      identityReport.desensitized = itemsOf(identityPayload)
        .some((it) => wouldRedact(String(it['preview'] ?? ''))) ? 'renderer' : 'none'
      if (idText) {
        blocks.push({
          name: 'lingshu:identity-anchor',
          label: '【灵枢身份锚点】（self/anchor 层，独立预算）',
          body: idText,
        })
        identityReport.emitted = true
      } else {
        logger.info(
          'dsh-memory: autoRecallIdentity 已开启但无可注入的身份节点'
          + '（self/anchor 层为空——请用 cg(op=identity, action=anchor) 建立锚点）')
        identityReport.skip_reason =
          'empty: self/anchor 层无可用节点（用 cg(op=identity, action=anchor) 建锚点）'
      }
    } catch (err) {
      logger.warn(`dsh-memory: 身份锚点注入失败（已跳过该块）: ${redactForLog(err)}`)
      identityReport.skip_reason = `error: ${redactForLog(err)}`
    }
  }

  // ── ③ 本会话近期对话（contextWindow 注入面）─────────────────────────────
  const windowReport: InjectionBlockReport = {
    kind: 'session-window',
    name: 'lingshu:session-window',
    label: '【本会话近期对话】',
    source: `cg session/recall（本会话，recent_limit=${String(cw.turns)}，budget=${String(WINDOW_BUDGET_TOKENS)} tok）`,
    fetched_items: 0, kept_items: 0, dedupe_dropped: 0, rendered_lines: 0,
    raw_chars: 0, truncated_chars: 0, desense_chars: 0, desensitized: 'none',
    emitted: false, skip_reason: null, details: { degraded: [] },
  }
  reports.push(windowReport)
  if (!cw.enabled) {
    windowReport.skip_reason = 'disabled: memory.contextWindow.enabled=false（真实注入也不生成此块）'
  } else {
    try {
      const win = await graph.sessionRecall(sid, cw.turns, WINDOW_BUDGET_TOKENS)
      const winDegraded: unknown[] = Array.isArray((win as { degraded?: unknown })?.degraded)
        ? (win as { degraded: unknown[] }).degraded
        : []
      const winRecent = (win && typeof win === 'object' && Array.isArray((win as { recent?: unknown }).recent))
        ? ((win as { recent: unknown[] }).recent).length
        : 0
      windowReport.fetched_items = winRecent
      windowReport.details['degraded'] = winDegraded.map((d) => String(d))
      if (winDegraded.some((d) => String(d) === 'recent_global_window')) {
        // fail-closed：降级时原样注入等于用块标题误导模型，宁可少注入。
        logger.warn('dsh-memory: 会话窗口取数已降级为全局窗口（缺会话标识），'
          + '为避免跨会话注入已跳过本会话窗口块')
        windowReport.skip_reason =
          'fail-closed: 取数降级为全局窗口（recent_global_window），为避免跨会话注入已跳过'
      } else {
        const winText = formatSessionWindow(win, cw.turns, { session: sid })
        // 同 auto-recall：纯凭据窗口（desensitize → null）不注入。
        const winSafe = winText ? desensitize(winText) : null
        windowReport.raw_chars = winText.length
        windowReport.rendered_lines = countLines(winText)
        windowReport.desensitized = (winSafe !== null && winSafe !== winText)
          ? 'block'
          : (((win as { recent?: unknown[] } | null)?.recent ?? [])
              .some((it) => wouldRedact(String((it as Record<string, unknown>)['text'] ?? '')))
            ? 'renderer'
            : 'none')
        windowReport.desense_chars = winText.length - (winSafe ?? '').length
        windowReport.kept_items = countLines(winSafe ?? '')
        if (winSafe) {
          blocks.push({
            name: 'lingshu:session-window',
            label: '【本会话近期对话】',
            body: winSafe,
          })
          windowReport.emitted = true
        } else {
          windowReport.skip_reason = winText
            ? 'all-credentials: 窗口整段只剩凭据占位（desensitize→null），真实注入同样不发'
            : 'empty: 本会话窗口无条目'
        }
      }
    } catch (err) {
      logger.warn(`dsh-memory: 本会话窗口注入失败（已跳过该块）: ${redactForLog(err)}`)
      windowReport.skip_reason = `error: ${redactForLog(err)}`
    }
  }

  if (!sid) {
    notes.push('会话标识为空：真实注入此时**不下发任何块**（agent/pre-step 与 assemble 两路都以空 sid 提前返回），预览仅按空会话取数。')
  }
  if (opts.autoRecall !== true) {
    notes.push('memory.autoRecall=false：真实注入面整体关闭，本预览只演示内核此刻会渲染什么。')
  }
  if (overridden) {
    notes.push(`limit=${String(recallLimit)} 覆盖了 memory.autoRecallLimit=${String(configuredLimit)}——`
      + '此时输出**不再**与真实注入逐字可比（缺省 limit 才可比）。')
  }
  if (reports.some((r) => r.desensitized !== 'none')) {
    notes.push('有块发生脱敏：正文已与库内原文不同（与真实注入同一口径，库内原文保真）。')
  }
  if (reports.some((r) => r.truncated_chars > 0)) {
    notes.push('有块被外层 truncateSafe 截断：见 truncated_chars（块内逐条预算截断不另计）。')
  }

  const totalChars = blocks.reduce((n, b) => n + b.body.length, 0)
  return {
    blocks,
    diagnostics: {
      session: sid,
      graph_ready: (() => { try { return graph.isReady() } catch { return false } })(),
      inject_via: String(opts.injectVia ?? 'message'),
      auto_recall_enabled: opts.autoRecall === true,
      auto_recall_limit: recallLimit,
      recall_limit_overridden: overridden,
      identity_block_enabled: opts.autoRecallIdentity === true,
      context_window: { enabled: cw.enabled, turns: cw.turns },
      dedupe_cap: 2,
      seen_key: seenKey,
      state_advanced: deps.advanceState,
      blocks_emitted: blocks.length,
      total_chars: totalChars,
      notes,
      blocks: reports,
    },
  }
}

/** 注入成品预览的单块：`{label, body, chars}` + 发送判据。
 *
 *  `would_send` 回答的是「**这一步**真注入会不会发这块」。块正文渲染得出来，
 *  不等于会发：内容逐字未变、`injectIntervalMs` 未到、`autoRecall=false`、
 *  图未就绪、无会话标识、宿主缺 llm 模块——六种情况都会让真注入静默，
 *  而预览照样显示有块。这正是最容易误判的地方，故逐块给出。
 *
 *  `would_send_reason` 为 null = 会发；否则是**不发的那一条**判据
 *  （`auto_recall_off` / `graph_not_ready` / `no_session` / `unchanged` /
 *  `throttled` / `no_llm`），与真注入站点逐条对齐（见 wouldSendFor）。 */
export interface InjectionPreviewBlock {
  label: string
  body: string
  chars: number
  would_send: boolean
  would_send_reason: string | null
}

/** 注入成品预览的诊断（成功形态带上预览专用字段）。 */
export type InjectionPreviewDiagnostics =
  & InjectionDiagnostics
  & {
    /** 恒 true：本结果来自预览面（非真实注入）。 */
    preview: true
    /** 会话标识来源：参数 or 进程级当前会话。 */
    session_source: 'param' | 'current'
    /** 任一块会发 ⇒ true。逐块判据见 `blocks[].would_send`（可能只有部分块会发）。 */
    would_send: boolean
    /** 判据所属通道：两通道的闸门不同（message 看 lastSent/间隔，context 看 deltaBlock）。 */
    would_send_channel: 'message' | 'context'
    /** 宿主 llm 模块解析状态。message 通道缺它则静默不发；`unresolved` = 预览
     *  不主动 import（零副作用），该闸门**未验证**，真注入时才见分晓。 */
    llm_module: 'resolved' | 'missing' | 'unresolved'
  }

/** `mdcg_inject_preview` 的返回值（design 定稿结构）。 */
export interface InjectionPreviewResult {
  ok: boolean
  session: string
  blocks: InjectionPreviewBlock[]
  total_chars: number
  /** 成功 = 带诊断的完整形态；内核整体失败 = `{ error }`（诚实，不假装正常）。 */
  diagnostics: InjectionPreviewDiagnostics | { error: string }
}

/** `mdcg_inject_preview` 的入参。 */
export interface InjectionPreviewArgs { session?: string; limit?: number }

/** 注入钩子的收尾函数；**额外挂**一个零副作用的预览入口。
 *
 *  为什么挂在 disposer 上而不是改返回值形状：既有调用方一律把它当 `() => void`
 *  用（index.ts 的 `disposers.push`、测试的 `close()`），加一个属性不破坏任何既有
 *  用法，也不必让预览绕过 installMemoryHooks 另建一份闭包状态（预览必须看到**同一个**
 *  injectSeen / lastUserText）。 */
export interface MemoryHooksDisposer {
  (): void
  /** 注入成品预览：真实注入的同一份内核 + 一次性克隆的配额表 ⇒ 零副作用。
   *  开关（memory.injectDebug）只决定**宿主侧是否注册工具**，本方法恒可用。 */
  previewInjection: (args?: InjectionPreviewArgs) => Promise<InjectionPreviewResult>
}

/** 把预览入口挂到 disposer 上（类型收紧单点）。 */
function attachPreview(
  dispose: () => void,
  preview: MemoryHooksDisposer['previewInjection'],
): MemoryHooksDisposer {
  const fn = dispose as MemoryHooksDisposer
  fn.previewInjection = preview
  return fn
}

export function installMemoryHooks(ctx: Context, mdcg: MdcgClient | null, opts: MemoryHooksOptions): MemoryHooksDisposer {
  if (!mdcg) {
    ctx.logger.warn('dsh-memory: 认知图未启用（config.mdcg.enabled=false），自动记忆已停用')
    // 预览工具在 mdcg 关闭时仍可能被注册（injectDebug 是独立开关）——此时如实返回
    // 「没有可取的图」，而不是伪造一份空块。
    return attachPreview(() => {}, async (args: InjectionPreviewArgs = {}) => ({
      ok: false,
      session: typeof args.session === 'string' ? args.session.trim() : '',
      blocks: [],
      total_chars: 0,
      diagnostics: { error: '认知图未启用（config.mdcg.enabled=false）：没有可取数的图客户端' },
    }))
  }
  const graph = mdcg

  /** 落盘审计（issue #56，诊断面）：三处过滤分支与写入/跳过路径各留一道**盘面**
   *  痕迹——宿主 logger 不落盘时，单看记忆侧无法区分「被设计滤除」与
   *  「写入失败/漏记」。审计失败静默降级（见 src/lib/hook_audit.ts），
   *  绝不冒泡进记忆路径、不改任何写入/过滤判定。 */
  const audit = new HookAuditRecorder(opts.auditPath)
  // issue #695：配置自检（不静默）——裸 `*` 与中缀 `*` 都不会按预期工作，启动即告警。
  if (Array.isArray(opts.excludeSessions)) {
    for (const raw of opts.excludeSessions) {
      if (raw === '*') {
        ctx.logger.warn('dsh-memory: excludeSessions 含裸 "*"（会关闭全部会话的知识面记忆），已忽略；如需全关请用 userMessage=false')
      } else if (typeof raw === 'string' && raw.includes('*') && !raw.endsWith('*')) {
        ctx.logger.warn(`dsh-memory: excludeSessions 条目 "${raw}" 的 * 不在结尾，按精确匹配处理（不会命中任何会话）`)
      }
    }
  }

  // ── 短期会话窗口（contextWindow）：与知识面写入**独立成轨**（见文件头）──
  // 缺省开启（{ enabled: true, turns: 10 }）；enabled=false → 写侧与注入侧
  // **同时静默**。turns = 窗口取数条数（session_recall 的 recent_limit 语义是
  // **条**不是轮）；clamp 到 1~50（与既有 recallLimit 同款纪律，防配置失手）。
  const cw = opts.contextWindow ?? { enabled: true, turns: 10 }
  const cwEnabled = cw.enabled !== false
  const cwTurns = Math.max(1, Math.min(50, Math.floor(cw.turns || 10)))

  /** 窗口条目判定（contextWindow 写侧）：这条事件是否值得进「近期对话」窗口。
   *  返回 null = 不写。
   *
   *  过滤面与知识面**同源**（复用同一组谓词函数，故两处口径不会各自漂移）：
   *    · user/message：`form==='relay'`（H1 消息级）与 `kind!=='user'`（插件注入 /
   *      系统上下文）不写——与自动记忆同一判定；有文本才写；
   *    · assistant/message：有文本即写；
   *    · 其它事件类型（tool/result 等）：一律不写（窗口是**对话**记录）。
   *
   *  ⚠️ 两处**有意不同门**（这是设计，不是遗漏）：本判定**不看**
   *  `opts.userMessage` / `opts.assistantMessage`——那两个开关管知识面（消息沉淀
   *  成记忆节点），本机制由 `contextWindow.enabled` 管（运行态窗口）。若把窗口写
   *  也挂到那两个开关上，使用者既有的 `userMessage=false` 就会连带关掉窗口，
   *  「知识面关、窗口开」的独立轨道即不成立（两轨关系见文件头）。
   *
   *  ⚠️ 子代理会话（H1 会话级）由调用点**更早**拦回（在取 sid 之前），不在此重判
   *  ——与自动记忆同口径：委派指令不进真人窗口。 */
  // issue #1005（2026-11-25 使用者裁定）：**时间戳一律按「收到」算**——
  // 发送不可见，收到才可见。`event.time` 是宿主记录这条事件的毫秒时刻，
  // 它就是「我们收到这条消息」的时间；写进 `meta.received_at`（秒）后，
  // 服务端 `remember_event` 会原样保留（它对 meta 只做 setdefault）。
  // 这个戳只用于排序与「我们何时知道的」；要断言「他什么时候说的」，看原话里
  // 自己提到的时间（reldate 按 received_at 换算），原话没提就是没提。
  const windowEntry = (event: SessionEvent):
    { role: 'user' | 'assistant'; text: string; receivedAt: number | null } | null => {
    const _at = eventReceivedAt(event)
    if (event.type === 'user/message') {
      if (isRelayedMessage(event.data.source)) return null
      if (event.data.source?.kind !== 'user') return null
      const text = extractText(event.data.content)
      return text ? { role: 'user', text, receivedAt: _at } : null
    }
    if (event.type === 'assistant/message') {
      const text = extractText(event.data.message.content)
      return text ? { role: 'assistant', text, receivedAt: _at } : null
    }
    return null
  }

  /** 窗口写入（fire-and-forget）：失败只记 warn，**绝不炸会话流**（沿 memorize
   *  的 catch 风格）。桥未就绪静默跳过（窗口是运行态面，不阻塞对话；「未就绪」
   *  的告警已由 memorize 路径负责，不在此重复刷屏）。
   *
   *  ⚠️ 同步抛出也必须被吞（catch 两段）：真实部署下 graph 是 MdcgClient 全量
   *  实现；但桥替换实现 / 降级替身缺该方法时，抛错同样不得越过会话流边界。 */
  const noteRecent = (role: 'user' | 'assistant', text: string,
                      meta: Record<string, unknown>): void => {
    if (!graph.isReady()) return
    try {
      void graph.recentAdd(role, text, meta, ['dsh', 'recent-window'])
        .catch((err: Error) => ctx.logger.warn(`dsh-memory: 短期窗口写入失败: ${redactForLog(err)}`))
    } catch (err) {
      ctx.logger.warn(`dsh-memory: 短期窗口写入失败: ${redactForLog(err)}`)
    }
  }

  /** 本实例是否曾观测到会话（B 治本批）。
   *
   *  会话状态本体是**进程级单点**（lib/session_state.ts；hooks 面观测、工具面
   *  src/tools.ts 的写归因注入共用）；而「本实例有没有观测过」是**实例级**事实：
   *  多实例并存时（测试；或宿主重装钩子），不得让**别的实例**的观测替本实例决定
   *  召回过滤——否则新装的钩子在尚未观测到会话时就按别的实例的会话去读
   *  （读错会话，正是 P45 会话隔离要防的形态）。真机单实例下两者等价：首个
   *  session/event 之前模块状态为空，之后回落值恒为同一单点值。
   *
   *  ⚠️ 这是**经 owner 裁定的契约字面偏离（dwfq-7b3a555e-1）**：契约给的形态是
   *  下方回落处直接 `|| currentSession()`（无本门）；但字面形态与硬边界
   *  「test/session-attribution.test.ts 逐字未动且全绿」互斥——该守卫 ② 以
   *  「新建 harness = 未观测」为前提，字面回落会读成前一实例的 sess_B。裁定
   *  接受本门，两条理由：① 保留原闭包变量「新实例 = 干净状态」的**有意**语义
   *  （新装钩子未观测时不加召回过滤）；② 冻结守卫零误伤。真机单实例与字面
   *  **逐位等价**（差异窗口「本实例未观测 ∧ 模块单点非空」单实例下不可达；
   *  HMR 重载时新实例回落 '' 属更保守行为）。 */
  let observedSession = false
  let warnedEmptySid = false
  // issue #739：注入块的逐轮去重状态（按会话 + 块名记上一轮正文）。
  // **实例级**（不是模块级）：一个插件实例=一份状态，测试/多实例天然隔离；
  // 进程重启后首轮必为 full（保守），不落盘。
  const lastInjected = new Map<string, Map<string, string>>()
  // issue #749（跨会话 knowledge 浮现）：把「最近一条真实用户消息」按会话记住，
  // 供 assemble 侧做**查询式检索**（注入面此前只拉 timeline，knowledge 层永不浮现）。
  // 只存文本、不落盘；会话数上限 64（防长跑进程无限增长）。
  const lastUserText = new Map<string, string>()
  const rememberUserText = (sid: string, text: string): void => {
    if (!sid || !text) return
    lastUserText.delete(sid)
    lastUserText.set(sid, text)
    while (lastUserText.size > 64) {
      const k = lastUserText.keys().next().value
      if (k === undefined) break
      lastUserText.delete(k)
    }
  }
  const prevInjected = (sid: string, block: string): string | undefined =>
    lastInjected.get(sid)?.get(block)
  const noteInjected = (sid: string, block: string, text: string): void => {
    let m = lastInjected.get(sid)
    if (!m) { m = new Map<string, string>(); lastInjected.set(sid, m) }
    m.set(block, text)
  }

  /** 记忆沉淀（fire-and-forget）。认知图未就绪则跳过并告警（不退回 AEIS）。
   *  `role`=null 表示**读预热**（user-recall）——审计只统计写入路径，
   *  故读预热不参与 written/skipped 计数（它不写记忆）。 */
  const memorize = (label: string, role: HookWriteRole | null, run: (g: MdcgClient) => Promise<unknown>): void => {
    if (!graph.isReady()) {
      if (role) audit.skipped('not_ready', role)
      ctx.logger.warn(`dsh-memory: 认知图未就绪，跳过自动记忆（${label}）`)
      return
    }
    if (role) audit.written(role)
    // issue #296：工具面把**未落盘**的回执以 ok:false 返回（不是 MCP isError，
    // 故下方 .catch 收不到它）。此前只接 .catch ⇒ 这类回执零告警，而上面那笔
    // written 已经记下——审计文件对一次「服务端明确说没写」的调用显示「已写入」。
    // 现补读回执：ok:false 且 verdict 不是 MERGE/DROP（前者并入既有节点、后者零新
    // 信息，都不是失败）时记 skipped.failed 并告警；回执带 proposed 说明正文已
    // 转审核队列（有去向），只告警、不计 failed。
    void run(graph).then((res) => {
      if (!role || !res || typeof res !== 'object') return
      const r = res as { ok?: unknown; verdict?: unknown; proposed?: unknown; gate?: unknown; error?: unknown }
      if (r.ok !== false) return
      const v = typeof r.verdict === 'string' ? r.verdict : ''
      if (v === 'MERGE' || v === 'DROP') return
      const g = (r.gate && typeof r.gate === 'object') ? r.gate as { reason?: unknown } : {}
      const why = String(g.reason || (typeof r.gate === 'string' ? r.gate : '') || r.error || '')
      if (r.proposed) {
        ctx.logger.warn(`dsh-memory: 自动记忆 ${label} 未直接落盘，已转审核队列（${v || '?'} ${why}）`)
        return
      }
      audit.skipped('failed', role)
      ctx.logger.warn(`dsh-memory: 自动记忆 ${label} 未写入（${v || 'ok:false'} ${why}）`)
    }, (err: Error) => {
      if (role) audit.skipped('failed', role)
      ctx.logger.warn(`dsh-memory: 自动记忆 ${label} 失败: ${redactForLog(err)}`)
    })
  }

  // P1 完善（GPT 审查·自动记忆脱敏）：写入前过滤敏感信息（默认开启）。
  // 命中敏感模式 → 替换为 [已过滤:类别]；纯凭据消息 → 跳过写入（不落库）。
  const sanitize = (text: string): string | null => {
    if (!opts.desensitize) return text
    return desensitize(text)
  }

  // ── 注入面（fork 2026-11-27）：取数/渲染单点 + 两条投递通道 ────────────────
  //
  // 动机（本 fork 的核心改动）：旧实现把三块内容 push 进 `assembly.contexts`。
  // 宿主把**所有** contexts 拼成一份运行时上下文快照（dsh-agent-loop 的
  // RuntimeContextProjection），用「整段文本是否与已提交的那份相同」决定要不要
  // 追加，且**只追加不替换**。于是只要记忆块每步都变，整份快照就每步重发一次，
  // 连 working-directory / sandbox:policy / approval:policy 这些与记忆完全无关的
  // 静态段一起复制。实测会话：22 份快照，其中 194 对相邻快照全部因记忆块而变，
  // 静态段累计重复 145,275 字符。
  //
  // 修法与宿主自带的 dsh-time-context 同构：改在 `agent/pre-step` 自己发一条
  // 消息，只装自己这一段。静态段的快照随之稳定（通常整个会话只有一份）。
  // 旧通道保留在 `injectVia: 'context'`，供回退与对照测试。
  //
  // 为什么不在旧通道里"把文本稳定住"：那只能减少**空转**；记忆真变时仍要整份
  // 重发。聚合边界不改，代价就还在。

  /** 真实轮次计数（session → 用户消息条数）。issue #645：计轮单位必须是「用户回合」，
   *  不是 assemble 次数——实测一步约 10 次 assemble，按 assemble 计数会把「每 10 轮」
   *  退化成「每一步」，提醒于是常驻上下文、agent 反复空转归档。 */
  const userTurns = new Map<string, number>()
  /** 待推送提醒（session → 文本）：用户回合计数命中时写入，assemble 时只消费一次；
   *  不做 sticky 重推（那是提醒常驻的直接原因）。 */
  const pendingReminder = new Map<string, string>()
  /** issue #695：已记过「本会话被排除」日志的会话（避免每条消息刷一条）。 */
  const excludedLogged = new Set<string>()
  /** issue #739：会话 → (layer|preview) → 已注入次数；同一会话内同一条最多注入 2 次。 */
  const injectSeen = new Map<string, Map<string, number>>()
  /** 提醒间隔：false 或 **<= 0 → 0（关闭）**；数字 → clamp 1..100；未设/非有限 → 10。
   *  issue #659 F26-21：旧实现把 0 钳成 1（每轮提醒一次），与「0 = 关」的直觉相反；
   *  负数同样落 0（关），而不是变成 1。非有限（NaN/Infinity）仍回落默认 10。 */
  const reminderInterval = (() => {
    const cfg = opts.turnReminder
    if (cfg === false) return 0
    if (typeof cfg !== 'number') return 10
    if (!Number.isFinite(cfg)) return 10
    const n = Math.floor(cfg)
    if (n <= 0) return 0                  // 0 / 负数 = 关闭（#659 F26-21）
    return Math.min(100, n)
  })()

  /** 取数 + 渲染三块内容（**真实注入路径**）：内核的单薄包装，只做参数绑定。
   *  分块降级在内核里：单块失败只 warn 并跳过该块，绝不越过会话流边界。
   *
   *  ⚠️ 这里**不许**再写任何渲染判据——手一滑就会与 `mdcg_inject_preview` 漂移。 */
  const buildInjectionBlocks = async (sid: string): Promise<InjectionBlock[]> => {
    const { blocks } = await buildInjectionBlocksKernel({
      session: sid,
      graph,
      opts,
      // 真实路径：推进实例级配额表（issue #739 的「同一条最多贴 2 次」）。
      seenStore: injectSeen,
      queryText: sid ? lastUserText.get(sid) : undefined,
      advanceState: true,
      cw: { enabled: cwEnabled, turns: cwTurns },
      logger: ctx.logger,
    })
    return blocks
  }

  /** 注入成品预览（`mdcg_inject_preview` 的实现）——**零副作用**是硬约束：
   *   - 去重配额传**一次性深克隆**（`cloneSeenStore`）⇒ 连续预览 N 次与 0 次等价，
   *     「看了预览，真注入就少一条」在此被切断；
   *   - `advanceState=false` ⇒ 内核再克隆一层兜底；
   *   - 不碰 `lastSent` / `lastInjected` / `lastUserText` / `pendingReminder` /
   *     `userTurns` / `injectSeen` 本体；
   *   - 不写记忆库、不落 `_audit.jsonl`（审计只在写入/过滤分支里记，预览一行都不进）。 */
  const previewInjection = async (
    args: InjectionPreviewArgs = {},
  ): Promise<InjectionPreviewResult> => {
    const asked = typeof args.session === 'string' ? args.session.trim() : ''
    const sid = asked || currentSession()
    const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined
    try {
      const result = await buildInjectionBlocksKernel({
        session: sid,
        graph,
        opts,
        seenStore: cloneSeenStore(injectSeen),
        queryText: sid ? lastUserText.get(sid) : undefined,
        advanceState: false,
        cw: { enabled: cwEnabled, turns: cwTurns },
        logger: ctx.logger,
        ...(limit === undefined ? {} : { recallLimitOverride: limit }),
      })
      const now = Date.now()
      const blocks: InjectionPreviewBlock[] = result.blocks.map((b) => {
        const w = wouldSendFor(b, sid, now)
        return {
          label: b.label, body: b.body, chars: b.body.length,
          would_send: w.send, would_send_reason: w.reason,
        }
      })
      // 发送判据的**已知盲区**必须写在明面上，否则 would_send=true 会被当成保证。
      const sendNotes: string[] = []
      if (blocks.length === 0) {
        sendNotes.push('零块：真注入此刻同样不下发任何块（would_send=false 是结论，不是预测）。')
      }
      if (injectGapMs > 0) {
        sendNotes.push(`memory.injectIntervalMs=${String(injectGapMs)}ms 生效：would_send 对**时间**敏感——`
          + '预览时刻与真步时刻不同，可能给出不同答案（预览说 false，稍后真步可能就发了）。')
      }
      if (llmModule === undefined) {
        sendNotes.push('宿主 llm 模块尚未解析：预览不主动 import（零副作用），故「缺 llm 则静默不发」'
          + '这一闸门**未验证**；真注入时才见分晓。')
      }
      return {
        ok: true,
        session: sid,
        blocks,
        total_chars: blocks.reduce((n, b) => n + b.chars, 0),
        diagnostics: {
          ...result.diagnostics,
          preview: true,
          session_source: asked ? 'param' : 'current',
          would_send: blocks.some((b) => b.would_send),
          would_send_channel: injectVia === 'context' ? 'context' : 'message',
          llm_module: llmModule === null ? 'missing' : llmModule === undefined ? 'unresolved' : 'resolved',
          notes: [...result.diagnostics.notes, ...sendNotes],
        },
      }
    } catch (err) {
      // 内核逐块 try/catch，整体不应失败；真失败就如实说，不假装「零块 = 正常」。
      return {
        ok: false,
        session: sid,
        blocks: [],
        total_chars: 0,
        diagnostics: { error: `注入内核整体失败：${redactForLog(err)}` },
      }
    }
  }


  /** 投递通道：`message`（缺省，自建消息）或 `context`（旧行为，整份快照）。 */
  const injectVia = opts.injectVia ?? 'message'
  /** 消息通道的最小发送间隔（毫秒）。0 = 只在内容变化时发（缺省）。 */
  const injectGapMs = (() => {
    const raw = opts.injectIntervalMs
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0
    return Math.max(0, Math.floor(raw))
  })()
  /** 消息通道的逐块发送账：会话 → 块名 → { 上次正文, 时刻 }。
   *  内容逐字未变就**不发**——消息各自独立，不需要像快照那样贴占位维持稳定。 */
  const lastSent = new Map<string, Map<string, { body: string; at: number }>>()

  // `@deepseek-ai/dsh-llm` 是 optional peer（#222：缺包时整包仍必须能加载），
  // 故在真正要发消息时才惰性解析；解析不到就跳过注入（宿主没有 llm 时也没有模型请求）。
  let llmModule: typeof import('@deepseek-ai/dsh-llm') | null | undefined

  /** 预览专用：**这一步**真注入会不会发这块（只读判据，不推进任何状态）。
   *
   *  与两个真注入站点逐条对齐：
   *   - `message`（agent/pre-step）：`autoRecall` ∧ 图就绪 ∧ 有 sid，再逐块过
   *     「正文与 lastSent 逐字相同 → 不发」「injectGapMs 未到 → 不发」
   *     「宿主缺 llm 模块 → 不发」；
   *   - `context`（system-prompt/assemble）：`autoRecall` ∧ 图就绪，再逐块过
   *     `deltaBlock(...).mode === 'stub'`（与上一轮相同 → 不发）。
   *
   *  ⚠️ 这是**调用时刻**的预测，不是保证：`injectIntervalMs` 让它对时间敏感。
   *  ⚠️ 判据改动必须同步改真注入站点，否则预览会重新变成「好看但不准」。 */
  const wouldSendFor = (
    block: InjectionBlock,
    sid: string,
    now: number,
  ): { send: boolean; reason: string | null } => {
    if (opts.autoRecall !== true) return { send: false, reason: 'auto_recall_off' }
    let ready = false
    try { ready = graph.isReady() } catch { ready = false }
    if (!ready) return { send: false, reason: 'graph_not_ready' }
    if (injectVia === 'context') {
      const delta = deltaBlock(prevInjected(sid, block.name), block.body, block.label)
      return delta.mode === 'stub'
        ? { send: false, reason: 'unchanged' }
        : { send: true, reason: null }
    }
    if (!sid) return { send: false, reason: 'no_session' }
    const prev = lastSent.get(sid)?.get(block.name)
    if (prev && prev.body === block.body) return { send: false, reason: 'unchanged' }
    if (prev && injectGapMs > 0 && now - prev.at < injectGapMs) {
      return { send: false, reason: 'throttled' }
    }
    if (llmModule === null) return { send: false, reason: 'no_llm' }
    return { send: true, reason: null }
  }

  const makeMemoryMessage = async (block: InjectionBlock): Promise<UserMessage | null> => {
    if (llmModule === undefined) {
      try { llmModule = await import('@deepseek-ai/dsh-llm') } catch { llmModule = null }
    }
    if (llmModule === null) return null
    const text = escapePromptBraces(renderUntrustedMemoryBlock(block.label + '\n' + block.body))
    return llmModule.createUserMessage({
      content: [{ type: 'text', text }],
      // `notice`：这条消息报告「记忆面更新了什么」，不是一份要覆盖前文的完整状态。
      source: { kind: 'dsh-memory', form: 'notice', summary: block.label },
    })
  }

  // 本 handler **恒定注册**（#657）：提醒是独立配置（memory.turnReminder），
  // 关掉自动召回不该让它只写不读；召回部分在内部按 injectVia / opts.autoRecall 门控。
  ctx.on('system-prompt/assemble', async (assembly, _ctx, next) => {
    try {
      const hostCtx = (_ctx as unknown) as { agent?: { session?: unknown } } | undefined
      const sid = sessionIdOf(hostCtx?.agent?.session)
        || (observedSession ? currentSession() : '')
      // 会话 id 为空时后端会退回全局滚动窗口（跨会话串台）。只告警一次。
      if (!sid && !warnedEmptySid) {
        warnedEmptySid = true
        ctx.logger.warn('dsh-memory: 会话 id 为空，短期窗口可能退回全局滚动窗口（跨会话串台）；请检查 host.agent.session 或会话观测是否可用')
      }
      // 逢十轮提醒的消费面（#657）：不受 autoRecall / injectVia 门控。
      if (sid) {
        const pending = pendingReminder.get(sid)
        if (pending) {
          pendingReminder.delete(sid)
          assembly.contexts.push({ name: 'lingshu:turn-reminder', text: pending })
          ctx.logger.info('dsh-memory: 逢十轮提醒已注入（消费一次，不重推）')
        }
      }
      // 旧通道：整份快照。仅在 injectVia='context' 时使用（回退/对照）。
      if (injectVia === 'context' && opts.autoRecall && graph.isReady()) {
        const blocks = await buildInjectionBlocks(sid)
        for (const block of blocks) {
          const delta = deltaBlock(prevInjected(sid, block.name), block.body, block.label)
          if (delta.mode !== 'stub') noteInjected(sid, block.name, block.body)
          if (delta.text) {
            assembly.contexts.push({
              name: block.name,
              text: escapePromptBraces(renderUntrustedMemoryBlock(delta.text)),
            })
          }
        }
      }
    } catch (err) {
      ctx.logger.warn(`dsh-memory: 自动召回注入失败（已跳过该块）: ${redactForLog(err)}`)
    }
    return next()
  })

  // ── 新通道：`agent/pre-step` 自建消息（缺省）──────────────────────────────
  // 每块一条独立 user 消息，只装自己这一段；静态上下文不再被拖着重发。
  if (injectVia === 'message') {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (decision?.kind === 'reject') return decision
      if (payload.signal?.aborted) return decision
      if (!opts.autoRecall || !graph.isReady()) return decision
      const sid = sessionIdOf((payload.agent as { session?: unknown } | undefined)?.session)
        || (observedSession ? currentSession() : '')
      // 无会话标识时不注入：宁可少注入，也不把别的会话的记忆贴进来。
      if (!sid) return decision
      const blocks = await buildInjectionBlocks(sid)
      if (blocks.length === 0) return decision
      const now = Date.now()
      let sent = lastSent.get(sid)
      if (!sent) { sent = new Map<string, { body: string; at: number }>(); lastSent.set(sid, sent) }
      const messages: UserMessage[] = []
      for (const block of blocks) {
        const prev = sent.get(block.name)
        // 内容逐字未变 → 不发。这是消息通道相对快照通道的关键优势：
        // 不必用占位维持"有这块"的信号，因为块的存在与否不影响别的消息。
        if (prev && prev.body === block.body) continue
        if (prev && injectGapMs > 0 && now - prev.at < injectGapMs) continue
        const message = await makeMemoryMessage(block)
        if (!message) continue
        sent.set(block.name, { body: block.body, at: now })
        messages.push(message)
      }
      if (messages.length === 0) return decision
      return { ...decision, messages: [...decision.messages, ...messages] }
    })
  }

  ctx.on('session/event', (session, event: SessionEvent) => {
    // H1（2026-09-30）**会话级**判据：子代理/委派子会话的自动记忆**整条会话**拦掉。
    // 位置在取 sid **之前**——子代理会话不得污染会话状态（lib/session_state.ts
    // 单点），否则顶层会话的自动召回会拿子代理的 session 去读（读错会话）。
    // 字段缺失即不拦，见 isSubagentSession。
    if (isSubagentSession(session)) {
      ctx.logger.info('dsh-memory: 子代理会话的自动记忆被拦（H1：header.origin/delegationDepth）')
      audit.filtered('subagent')
      return
    }
    // 会话归属（P45）：记忆写入必须带会话身份，用来区分不同会话的记忆。
    // 空串 = 宿主未给出会话标识 → **显式标注 unassigned**（H2③：不落内核的进程级
    // 随机 sess_*，也不编造宿主会话 id——见 lib/session_state.ts 的常量注释）。
    const hostSid = sessionIdOf(session)
    const sid = hostSid ? (s5For(hostSid, '') || hostSid) : ''
    // 观测即记录（B 治本批）：注入单点在 lib/session_state.ts——工具面
    // （src/tools.ts 的写归因转发）读同一个状态；位置不动（H1 子代理闸之后）。
    if (sid) {
      noteSession(sid)
      observedSession = true
    }
    // 「有归属会话」判据单点（#730 复核）：`sid` 非空**且不等于占位哨兵**——
    // 宿主若把 `unassigned` 当 id 传进来，旧写法会「标 private + 归属=哨兵」⇒ 写丢。
    const sidOwned = !!sid && sid !== UNASSIGNED_SESSION
    const sessionTag = sidOwned ? { session: sid } : { session: UNASSIGNED_SESSION }
    // issue #730：会话记忆标 private（opt-in）——服务端 `_readable` 按 session 过滤；
    // 无归属时不加 private（private 无归属 ⇒ 仅设计者可见，等于写丢）。
    const sessionPrivacy = (opts.sessionPrivate && sidOwned) ? { sensitivity: 'private' } : {}
    // issue #677（@1）：自动记忆默认带 dedupe——超时重试幂等（#776 的服务端闸）。
    // 关掉即回逐位旧行为（同内容各写一条）；见 index.ts 的 memory.dedupe 注释。
    const dedupeWrite = (opts.dedupe === false) ? {} : { dedupe: true }
    // issue #695：**会话级排除**（opt-in）。外部桥接的控制提示与真人输入在事件形状上
    // 不可区分（同 kind=user、同带 rpcId），故按会话显式排除。**只门控知识面轨**
    // （三类 remember + 语义召回 + 逢十轮计数）；窗口写侧（windowEntry/noteRecent）
    // 照常——它是运行态、不进检索正排（见 docs/ops「自动记忆的会话级排除」）。
    const excludedSession = !!sid && Array.isArray(opts.excludeSessions)
      && isExcludedSession(sid, opts.excludeSessions)
    if (excludedSession && (event.type === 'user/message'
        || event.type === 'assistant/message' || event.type === 'tool/result')) {
      // 只有 user/message 带 source.kind；assistant/tool 只记 reason（不留痕反而是缺口）。
      const excludedKind = event.type === 'user/message' ? kindOf(event.data.source) : undefined
      audit.filtered('session_excluded', excludedKind)
      if (event.type === 'user/message' && !excludedLogged.has(sid)) {
        excludedLogged.add(sid)
        ctx.logger.info(`dsh-memory: 会话 ${sid} 在 memory.excludeSessions 中，知识面记忆已跳过（issue #695）`)
      }
    }
    // 逢十轮提醒的**计轮点**（#645/#658）：真实用户回合 = 用户消息条数。
    // 位置在 opts.userMessage 之外——那个开关是「消息不自动进知识面」的正当决策，
    // 与「提醒还该不该跑」是两件事；旧实现把计轮塞在它里面，关知识面会连带静默杀死提醒。
    if (event.type === 'user/message' && event.data.source?.kind === 'user'
        && !isRelayedMessage(event.data.source) && sid && !excludedSession
        && reminderInterval > 0) {
      const n = (userTurns.get(sid) ?? 0) + 1
      userTurns.set(sid, n)
      if (shouldRemindTurn(n, reminderInterval)) {
        // issue #659 F26-24：**不覆盖未消费**的提醒。旧实现直接 set：n=20 覆盖 n=10，
        // 若 n=10 那条还没被某个 assemble 取走，就永久丢失（用户只看到「20 轮」一次）。
        // 现在保留最早一条（它承载的「该归档了」语义更强），并在已有待推时记一条日志。
        const existed = pendingReminder.get(sid)
        if (existed) {
          ctx.logger.info('dsh-memory: 逢十轮提醒已有待推条目（保留最早一条，丢弃本轮重复）')
        } else {
          // issue #762：turn-reminder 是唯一不经 renderUntrustedMemoryBlock 的模型可见文本，
          // 当前文案是常量 + 数字（无孤代理来源），仍过一道 strip 作防御（将来插入外部数据时不漏）。
          pendingReminder.set(sid, escapePromptBraces(stripLoneSurrogates(formatTurnReminder(n))))
        }
      }
    }
    if (event.type === 'user/message' && opts.userMessage && !excludedSession) {
      // 落盘审计（issue #56）：source.kind 分布——先于两级判据记录**完整**输入分布
      // （含被滤与放行），「宿主到底给这条消息标了什么 kind」是排障第一问。
      audit.observeKind(kindOf(event.data.source))
      // issue #695 诊断面：记录 source 的**键名集合**（不含任何值）。
      // kind 只说「以什么形式提交」，键名集合才能回答「source 带哪些字段」——
      // 外部桥接经 sessions.prompt() 注入的控制提示同样走 kind="user"，
      // 靠这一维才有可核验的盘面读数（绝不记内容）。
      audit.observeSourceShape(event.data.source)
      // H1 **消息级**判据：委派/中继消息（`form: 'relay'` 语义＝「另一个 agent
      // 发给本 agent 的消息」）不写。先于 kind 判据，理由见 isRelayedMessage 注释。
      if (isRelayedMessage(event.data.source)) {
        ctx.logger.info('dsh-memory: 委派/中继消息的自动记忆被拦（H1：source.form=relay）')
        audit.filtered('relay', kindOf(event.data.source))
        return
      }
      // 只记真实用户输入（kind='user'），跳过插件注入/系统上下文
      if (event.data.source?.kind !== 'user') {
        // T4 诊断（2026-08-30）：dsh 端对话零写入排查——记录被滤事件的实际
        // source.kind（若 dsh 新版改了 kind 值，此处日志可定位）
        ctx.logger.info(`dsh-memory: user/message 事件被滤（source.kind=${event.data.source?.kind ?? 'undefined'}）`)
        audit.filtered('kind', kindOf(event.data.source))
        return
      }
      const text = extractText(event.data.content)
      if (!text) return
      const safe = sanitize(text)  // 脱敏：纯凭据消息 → null → 跳过写入
      if (safe === null) { audit.skipped('sanitized', 'user'); return }
      // issue #749：留一份最近用户文本，供 assemble 侧做查询式检索
      rememberUserText(String(sid || ''), safe)
      // issue #1005（2026-11-25）：知识面节点也带「收到时刻」——与短期窗口同口径。
      // 这个戳只说明「我们何时知道的」；要断言「他何时说的」，看原话里提到的时间。
      const _atUser = eventReceivedAt(event)
      memorize('user', 'user', (g) => g.remember(safe, {
        condition_space: condSpace('user'),
        role: 'user', tags: ['dsh', 'user'], importance: opts.importance,
        ...sessionTag, ...sessionPrivacy, ...dedupeWrite,
        ...(_atUser !== null ? { received_at: _atUser } : {}),
      }))
      // T4：用用户消息做一次语义召回——md_cg 的读取会记 access log（复用观测，
      // 供 importance / scrub 陈旧度使用），同时预热检索路径。
      // （AEIS 侧的 `_note_reuse` 在 md_cg 中不存在，其等价物就是这次记访问。）
      //
      // H2③（2026-09-30）：**显式带会话**。此前不传 session，靠服务端「cg 读路径
      // 丢弃请求 session」侥幸不串台；一旦读侧归一化在召回链路上生效，不传就等价于
      // 跨会话（全库）召回。此处走 `read(query, {k, ...sessionTag})`——与
      // `recall(query, k)` 是同一条 MCP 出口（`cg(op=read)`，见 mdcg_client.ts 的
      // recall → read），差别只在能带上会话槽；`recall` 没有 extra 形参，给它加槽要
      // 改 mdcg_client.ts（本件放行面之外），故在调用点改走等价出口。
      // 带上它不构成越权：cg 读路径的 session 是**归因/视图**维度，不参与任何授权
      // （issue #35 定稿「身份不可自报」，见 md_cg/mdcos.py 的 _candidates）。
      memorize('user-recall', null, (g) => g.read(safe.slice(0, 200), { k: 3, ...sessionTag }))
    } else if (event.type === 'assistant/message' && opts.assistantMessage && !excludedSession) {
      const text = extractText(event.data.message.content)
      if (!text) return
      const safe = sanitize(text)
      if (safe === null) { audit.skipped('sanitized', 'assistant'); return }
      const _atAsst = eventReceivedAt(event)
      memorize('assistant', 'assistant', (g) => g.remember(safe, {
        condition_space: condSpace('assistant'),
        role: 'assistant', tags: ['dsh', 'assistant'], importance: opts.importance * 0.8,
        ...sessionTag, ...sessionPrivacy, ...dedupeWrite,
        ...(_atAsst !== null ? { received_at: _atAsst } : {}),
      }))
    } else if (event.type === 'tool/result' && opts.toolResult && !excludedSession) {
      if (event.data.error) return
      const text = extractText(event.data.message.content)
      if (!text) return
      const safe = sanitize(text)
      if (safe === null) { audit.skipped('sanitized', 'tool'); return }
      memorize('tool', 'tool', (g) => g.remember(safe, {
        condition_space: condSpace('tool'),
        role: 'tool-output', tags: ['dsh', 'tool'], importance: opts.importance * 0.6,
        ...sessionTag, ...sessionPrivacy, ...dedupeWrite,
      }))
    }

    // ── 短期窗口写侧（contextWindow）：与上方知识面写入**独立成轨** ──
    // 位置在既有分支链**之外**：不受 opts.userMessage / opts.assistantMessage
    // 门控（那两个开关管知识面；本机制由 contextWindow.enabled 管——两轨关系
    // 见文件头与 windowEntry 注释）。
    // 过滤面与知识面同源：H1 会话级（子代理整条会话）已在函数首拦回；此处经
    // windowEntry 复用同一组谓词（relay / kind），再经**同一个** sanitize 脱敏
    // ——纯凭据消息（sanitize 返回 null）同样不写（不把明文凭据引进窗口）。
    // 失败只记 warn（noteRecent），绝不冒泡进会话流。
    if (cwEnabled) {
      const entry = windowEntry(event)
      if (entry) {
        const safe = sanitize(entry.text)
        if (safe !== null) {
          // 收到时间随 meta 下发（服务端 setdefault 不覆盖调用方键）
          const _meta: Record<string, unknown> = { ...sessionTag }
          if (entry.receivedAt !== null) _meta.received_at = entry.receivedAt
          noteRecent(entry.role, safe, _meta)
        }
      }
    }
  })

  let reported = false
  const dispose = (): void => {
    if (reported) return
    reported = true
    try {
      const summary = audit.summary()
      if (summary) ctx.logger.info(summary)
    } catch { diagnosticFailuresSilently += 1 /* 诊断输出失败不得阻断插件收尾 */ }
  }
  // 预览入口挂在这个 disposer 上（见 MemoryHooksDisposer 注释）：既有调用方把它当
  // `() => void` 用的一切写法都不变。
  return attachPreview(dispose, previewInjection)
}


/** 逢十轮提醒阈值（工作纪律第 16 条「长会话节奏」）。
 *
 *  动机：真源第 16 条要求「每完成 10 轮交互做一次间歇归档（写入 + 读回确认），
 *  不等收尾」。zcode 端由 `scripts/zcode_window_hook.py` 注入提醒；**DSH 端此前
 *  完全没有实现**——纪律在产物里、机制不在，代理只能靠自觉（实测：整场长会话
 *  一次归档都没做）。本函数是该缺口的判定单点。 */
export function shouldRemindTurn(n: number, interval = 10): boolean {
  if (!Number.isFinite(n) || !Number.isFinite(interval)) return false
  const step = Math.floor(interval)
  if (step <= 0) return false
  return n >= step && n % step === 0
}

/** 提醒文本（不含注入边界转义——转义在 push 站点做，与其它块同规）。 */
export function formatTurnReminder(n: number): string {
  return [
    "【灵枢·逢十轮提醒】本会话已完成 " + String(n) + " 轮交互。",
    "按工作纪律第 16 条做一次**间歇归档**：CCG 六要素（功能名/生效条件/子功能/执行/验证方式/不适用条件）",
    "写入记忆（cg op=write，content_kind 用 text），**写入后发起一次读回查询确认可检索**，",
    "并在回复里给出节点 id 作为证据；没有 id 即视为未归档。",
  ].join(" ")
}
