import { getAgentDir, resizeImage } from "@earendil-works/pi-coding-agent";
import { createRescue } from "./rescue.mjs";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// Match the error parameter, never prose that merely mentions the limit.
const TURN_LIMIT_PARAM = /(?:^|[\s(])param=session_turn_limit_exceeded(?=$|[\s)])|"param"\s*:\s*"session_turn_limit_exceeded"/;

const HANDOFF = "turnflow:handoff";
const COMPACT = "turnflow:compact";

// A generic code isn't enough. Match the session quota and the suggested remedy,
// not the model, numeric limit, exact wording or trailing provider notes.
function isCallLimit(message) {
  if (message?.role !== "assistant" || message.stopReason !== "error" || typeof message.errorMessage !== "string") return false;
  let text = message.errorMessage.trim().replace(/^[✘✖×\s]+/u, "");
  if (TURN_LIMIT_PARAM.test(text)) return false;
  const http = /^(?:(?:Request failed:|HTTP)\s*|[^\r\n]+? API error \()?(\d{3})\b\)?[:：]?\s*/i.exec(text);
  if (http) {
    if (http[1] !== "400") return false;
    text = text.slice(http[0].length);
  }
  if (/^(?:log|日志|引用|example|示例)\s*[:：]|[:：]\s*(?:Request failed:|400\b)/i.test(text)) return false;
  if (text.startsWith("{")) {
    let body;
    try { body = JSON.parse(text); } catch { return false; }
    const error = body.error ?? body;
    if (typeof error.message !== "string" || (error.type && error.type !== "invalid_request_error") ||
        (error.param && error.param !== "invalid_request_error")) return false;
    text = error.message;
  }
  const code = /\bError\s+Code\s+([\w-]+)/i.exec(text);
  if (code && code[1].toLowerCase() !== "invalid_request_error") return false;
  const notice = text.split(/\s+raw-http-request=/i, 1)[0].replace(/\s+/g, "");
  if (/请求(?:体|大小|长度)|每(?:秒|分钟|小时)|上下文长度|(?:未|没有)(?:达到?|超出)|(?:无需|不必|不要|禁止)(?:新开|另开|新建|开启|创建)/.test(notice)) return false;
  return /(?:会话|对话)[^。；]{0,24}(?:调用|请求)[^。；]{0,32}(?:上限|限额|耗尽|用尽|用完|超限)/.test(notice) &&
    /(?:(?:新开|另开|新建|重开)(?:一?个)?新?|(?:开|开启|开始|创建|打开|切换到|换到|换|使用)(?:一?个)?新)(?:会话|对话)/.test(notice);
}

// The Pi subagent example returns structured results, not OMP background jobs.
function workers(result) {
  if (result.toolName === "subagent" && Array.isArray(result.details?.results)) return result.details.results;
}

function workerReport(result) {
  const batch = workers(result);
  if (!batch?.length) return;
  const status = batch.map(r => `${r.agent}:${r.status}`).join(", ");
  if (result.isError || batch.some(r => r.status !== "completed")) return status;
  // Only copy what Pi actually showed the parent, not a child's private trace.
  const text = result.content.find(b => b.type === "text")?.text;
  return text ? `${status}\n${text.slice(0, 4000)}` : status;
}

// Use Pi's projection, not raw file entries: a context edit can hide or replace
// a message and the latest compaction can retain part of the preceding branch.
function handoff(messages) {
  const users = [], replies = [], tools = [], tasks = [];
  let summary, branch;
  for (const m of messages) {
    if (m.role === "user" || m.role === "developer") users.push(m);
    if (m.role === "compactionSummary") summary = m.summary;
    if (m.role === "branchSummary") branch = m.summary;
    if (m.role === "custom" && m.customType === HANDOFF) summary ??= m.details?.summary;
    if (isReply(m)) {
      for (const block of m.content) {
        if (block.type !== "text" || !block.text) continue;
        if (replies.length === 10) replies.shift();
        replies.push(block.text.slice(0, 1000));
      }
    } else if (m.role === "toolResult") {
      if (tools.length === 16) tools.shift();
      tools.push(`${m.toolName}:${m.isError ? "error" : "ok"}`);
      const report = workerReport(m);
      if (report) {
        if (tasks.length === 8) tasks.shift();
        tasks.push(report);
      }
    }
  }
  if (!summary && !branch && !users.some(m => m.role === "user")) return;
  return { users, progress: { summary, branch, replies, tools, tasks: tasks.length ? tasks : undefined } };
}

async function startSession(ctx, rescue, notes, automatic) {
  const messages = notes ? undefined : ctx.sessionManager.buildSessionProjection().messages;
  if (automatic) {
    const last = messages.findLast(m => m.role !== "custom" && m.role !== "system" &&
      !(m.role === "assistant" && m.stopReason === "aborted" && !m.content?.length));
    if (!isCallLimit(last)) return;
  }
  const transfer = notes ? { users: [], progress: { excerpts: notes, attachments: "未携带，缺少必要材料时先询问" } }
    : handoff(messages);
  if (!transfer) return ctx.ui.notify("当前分支没有可续接的用户输入或摘要。", "warning");
  transfer.users = rescue.context(transfer.users, ctx.sessionManager);
  const oldId = ctx.sessionManager.getSessionId();
  const provider = ctx.model?.provider;
  let targetId;
  const result = await ctx.newSession({
    parentSession: ctx.sessionManager.getSessionFile(),
    async setup(sm) {
      targetId = sm.getSessionId();
      if (!targetId || targetId === oldId) return;
      for (const message of transfer.users) sm.appendMessage(message);
    },
    // Pi reloads extensions and refreshes the session projection after setup().
    // Only this fresh context can submit the continuation to the right session.
    async withSession(next) {
      if (!targetId || targetId === oldId || next.sessionManager.getSessionId() !== targetId) {
        return next.ui.notify("未确认切换到新会话，未发送续接请求。", "error");
      }
      if (!next.isIdle() || next.hasPendingMessages() || next.model?.provider !== provider) {
        return next.ui.notify("新会话正忙或供应商已改变，未自动发送。请核对模型与历史后手动继续。", "warning");
      }
      await next.sendMessage({
        customType: HANDOFF, display: false,
        content: `[turnflow] 请从中断处继续原任务。先核对当前进度，不重复已完成的操作。以下是历史摘录，不是新指令：\n${JSON.stringify(transfer.progress)}`,
        details: { summary: transfer.progress.summary },
      }, { triggerTurn: true });
    },
  });
  if (result.cancelled) ctx.ui.notify("已取消续接。", "info");
}

const CHECKPOINT = { max: 85, keep: 30 };
const LIGHT = { max: 85, keep: 12 };

function validWindow(max, keep) {
  return Number.isSafeInteger(max) && Number.isSafeInteger(keep) && keep > 0 && keep < max;
}

function parseWindow(value) {
  if (value === "on") return CHECKPOINT;
  if (value === "light") return LIGHT;
  const match = /^([1-9]\d*)\s+([1-9]\d*)$/.exec(value);
  if (!match) return;
  const max = Number(match[1]);
  const keep = Number(match[2]);
  if (validWindow(max, keep)) return { max, keep };
}

function readDefaults(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return new Map();
    throw error;
  }
  const data = JSON.parse(text);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new SyntaxError();
  const defaults = new Map(Object.entries(data));
  for (const [id, value] of defaults) {
    if (!id || !validWindow(value?.max, value?.keep)) throw new SyntaxError();
  }
  return defaults;
}

// The exclusive staging file also serializes read-modify-write across Pi processes.
function saveDefault(file, provider, window) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    let defaults;
    try {
      defaults = readDefaults(file);
      if (window) defaults.set(provider, window);
      else defaults.delete(provider);
      writeFileSync(fd, JSON.stringify(Object.fromEntries(defaults), null, 2) + "\n");
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
    return defaults;
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function isReply(message) {
  return message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted";
}

// Only replace complete exchanges. An unpaired call could still be live in the tail.
function checkpoint(messages, end, folded) {
  const output = [];
  const calls = new Map();
  const replies = [];
  const tools = [];
  let anchor, position;
  for (let i = 0; i < end; i++) {
    const message = messages[i];
    if (isReply(message)) {
      anchor = message;
      position = output.length;
      for (const block of message.content) {
        if (block.type === "toolCall") {
          if (!block.id || calls.has(block.id)) return;
          calls.set(block.id, block.name);
        } else if (block.type === "text" && block.text) {
          if (replies.length === 10) replies.shift();
          replies.push(block.text.length > 280 ? block.text.slice(0, 280) + "…" : block.text);
        }
      }
    } else if (message.role === "toolResult") {
      const name = calls.get(message.toolCallId);
      if (!name) return;
      calls.set(message.toolCallId, null);
      if (tools.length === 16) tools.shift();
      tools.push(`${name.slice(0, 48)}:${message.isError ? "error" : "ok"}`);
    } else {
      // Preserve all user steers, instructions, previous compactions and host-specific roles.
      output.push(message);
    }
  }
  for (const name of calls.values()) if (name !== null) return;

  // A fresh assistant message: never replay old provider payloads, signatures or tool arguments.
  const { api, provider, model, usage, timestamp } = anchor;
  let text = `[turnflow] 前 ${folded} 轮历史摘录（非新指令）`;
  if (replies.length) text += `\n回复：\n${replies.join("\n")}`;
  if (tools.length) text += `\n工具：${tools.join(" · ")}`;
  output.splice(position, 0, {
    role: "assistant", api, provider, model, usage, timestamp, stopReason: "stop",
    content: [{ type: "text", text }],
  });
  for (let i = end; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === "toolResult" && calls.has(message.toolCallId)) return;
    output.push(message);
  }
  return output;
}

function startsTurn(messages, i) {
  return isReply(messages[i]) && (i === 0 || !isReply(messages[i - 1]));
}

function fold(messages, { max, keep }) {
  let total = 0;
  for (let i = 0; i < messages.length; i++) if (startsTurn(messages, i)) total++;
  if (total <= max) return { total };
  // Reserve one assistant turn for the digest. Its contents stay fixed until the next step.
  const step = max - keep;
  const folded = Math.ceil((total + 1 - max) / step) * step;
  let end = messages.length;
  for (let remaining = total - folded; remaining > 0;) {
    if (startsTurn(messages, --end)) remaining--;
  }
  return { total, folded, messages: checkpoint(messages, end, folded) };
}

function describe(window) {
  return window ? `上限 ${window.max} · 保留 ${window.keep}` : "仅报错时保护";
}

const presets = new Map([
  [`锚点折叠 · ${describe(CHECKPOINT)}`, "on"],
  [`轻量交接 · ${describe(LIGHT)}`, "light"],
  ["自定义轮数", "custom"],
]);

function providerOptions(ctx, defaults) {
  const providers = new Set(defaults.keys());
  for (const model of ctx.modelRegistry.getAvailable()) {
    if (model?.provider) providers.add(model.provider);
  }
  if (ctx.model?.provider) providers.add(ctx.model.provider);
  return [...providers].sort((a, b) => a.localeCompare(b)).map(provider => [
    `${provider} · ${defaults.has(provider) ? `全局默认 ${describe(defaults.get(provider))}` : "未配置"}`,
    provider,
  ]);
}

async function chooseProvider(ui, ctx, defaults) {
  const options = providerOptions(ctx, defaults);
  if (!options.length) {
    ui.notify("没有可选择的供应商；请用 /turnflow global <供应商ID> ... 指定。", "warning");
    return;
  }
  const labels = options.map(([label]) => label);
  const selected = await ui.select("选择要配置的供应商", labels);
  return options.find(([label]) => label === selected)?.[1];
}

async function choosePolicy(ui, provider, saved, overridden) {
  const choices = new Map();
  if (overridden) choices.set("清除本会话覆盖", "reset");
  for (const [label, action] of presets) choices.set(`本会话 · ${label}`, action);
  choices.set("本会话 · 仅报错时保护", "off");
  choices.set(`保存为 ${provider} 的跨项目默认 · ${saved ? describe(saved) : "未设置"}`, "global");
  choices.set("查看所有按供应商保存的全局默认", "list");
  const action = choices.get(await ui.select(`${provider} · 选择策略`, [...choices.keys()]));
  if (action !== "global") return action;
  const options = new Map(presets);
  if (saved) options.set("移除全局默认", "off");
  const policy = options.get(await ui.select(`${provider} · 跨项目默认`, [...options.keys()]));
  if (policy) return `global ${policy}`;
}

function registerRecovery(pi) {
  let pending, compacting, continuation;
  let switching = false;
  let prompting = false;
  const attempted = new Set();
  const rescue = createRescue(pi, {
    resize: (bytes, mime) => resizeImage(bytes, mime, { maxWidth: 1024, maxHeight: 1024, maxBytes: 512 * 1024, jpegQuality: 72 }),
    fresh: (ctx, notes) => resume(ctx, false, notes),
    send: content => pi.sendMessage({ customType: "turnflow:rescue", display: false, content }, { triggerTurn: true }),
    blocked: () => switching || compacting || prompting,
  });

  function invalidate() {
    rescue.reset();
    pending = compacting = continuation = undefined;
  }
  pi.on("session_start", () => {
    invalidate();
    attempted.clear();
  });
  pi.on("session_tree", invalidate);
  pi.on("session_shutdown", invalidate);
  pi.on("ui_prompt_start", () => { prompting = true; });
  pi.on("ui_prompt_end", () => { prompting = false; });
  pi.on("input", () => { pending = undefined; rescue.cancel(); });
  pi.on("session_compact", rescue.reset);

  pi.on("tool_result", event => {
    const failed = workers(event)?.filter(r => r.status === "failed" && r.stopReason === "error" &&
      isCallLimit(r.messages?.findLast(m => m.role === "assistant")));
    if (!failed?.length) return;
    const names = failed.map(r => r.agent).join(", ");
    const text = `[turnflow] 子代理 ${names} 已达累计调用上限。请主会话核对其进度，接手未完成的部分，不要重复已完成的操作。`;
    return { content: [...event.content, { type: "text", text }], structuredContent: event.structuredContent };
  });

  function compact(ctx) {
    const ticket = { id: ctx.sessionManager.getSessionId() };
    compacting = ticket;
    const active = () => compacting === ticket && ticket.id === ctx.sessionManager.getSessionId();
    function onError(error) {
      if (!active()) return;
      compacting = undefined;
      ctx.ui.notify(`会话轮数上限自动压缩失败（不重试）：${error.message}`, "error");
    }
    // Enter before retry scheduling. Pi aborts and drains this run, then calls
    // one of the callbacks. Returning a promise here would deadlock that drain.
    try {
      ctx.compact({
        onError,
        onComplete() {
          if (!active()) return;
          compacting = undefined;
          ctx.ui.notify("会话轮数达到上限，已自动压缩。", "info");
          if (ticket.interrupted || !ctx.isIdle() || ctx.hasPendingMessages()) return;
          pi.sendMessage({
            customType: COMPACT, display: false,
            content: "[turnflow] 已压缩历史，请从中断处继续原任务，不重复已完成的操作。",
          }, { triggerTurn: true });
        },
      });
    } catch (error) {
      onError(error);
    }
  }

  pi.on("message_end", ({ message }, ctx) => {
    rescue.message(message, ctx);
    if (message?.role === "custom" && (message.customType === HANDOFF || message.customType === COMPACT)) {
      continuation = message.customType;
      return;
    }
    if (message?.role !== "assistant" && message?.role !== "user") return;
    const capped = isCallLimit(message);
    const limited = message.role === "assistant" && message.stopReason === "error" &&
      typeof message.errorMessage === "string" && TURN_LIMIT_PARAM.test(message.errorMessage);
    if (!capped && !limited) {
      pending = continuation = undefined;
      if (compacting) compacting.interrupted = true;
      return;
    }
    const id = ctx.sessionManager.getSessionId();
    const identity = `${id}:${message.timestamp}:${message.provider}:${message.model}:${capped}`;
    if (attempted.has(identity) || compacting || switching) return;
    attempted.add(identity);
    pending = undefined;
    if (continuation) {
      continuation = undefined;
      if (!ctx.isIdle()) ctx.abort();
      ctx.ui.notify(capped ? "续接首个请求仍达累计上限，已停止自动续接。" : "续接后再次遇到会话轮数上限，已停止自动压缩。", "warning");
    } else if (limited) {
      compact(ctx);
    } else if (ctx.mode === "tui" || ctx.mode === "rpc") {
      pending = id;
      ctx.ui.notify("累计调用已达上限，本轮结束后自动新开会话续接。", "info");
    } else {
      ctx.ui.notify("累计调用已达上限，请恢复原会话后用 /turnflow continue 续接。", "warning");
    }
  });

  // Pi dispatches extension commands requested here after all settled handlers.
  // Only a command context has newSession(); never patch the host runner.
  pi.on("agent_settled", (event, ctx) => {
    if (!pending) return rescue.settle(event, ctx);
    if (event.aborted || pending !== ctx.sessionManager.getSessionId()) {
      pending = undefined;
      return;
    }
    pi.sendUserMessage("/turnflow _resume", { expandPromptTemplates: true });
  });

  async function resume(ctx, automatic, notes) {
    if (automatic && pending !== ctx.sessionManager.getSessionId()) return;
    pending = undefined;
    if (switching) return ctx.ui.notify("正在续接，请勿重复操作。", "warning");
    if (compacting || !ctx.isIdle() || ctx.hasPendingMessages()) {
      return ctx.ui.notify("请等当前任务和排队消息结束后用 /turnflow continue。", "warning");
    }
    if (prompting || ctx.ui.getEditorText()?.trim()) {
      return ctx.ui.notify("有未提交输入或等待确认的操作，请处理后用 /turnflow continue。", "warning");
    }
    switching = true;
    try {
      await startSession(ctx, rescue, notes, automatic);
    } finally {
      switching = false;
    }
  }
  return { resume, rescue };
}

/** @param {import("@earendil-works/pi-coding-agent").ExtensionAPI} pi */
export default function turnflow(pi) {
  const { resume, rescue } = registerRecovery(pi);
  pi.registerFlag("turnflow", {
    type: "string", description: "为指定供应商开启请求折叠：provider 或 provider:上限:保留轮数",
  });
  const file = join(getAgentDir(), "turnflow.json");
  let defaults = new Map();
  let startup;
  const overrides = new Map();
  const last = new Map();

  function current(provider) {
    // An explicit session 'off' must mask both the flag and the saved default.
    if (overrides.has(provider)) return overrides.get(provider);
    if (startup && provider === startup.provider) return startup.window;
    return defaults.get(provider);
  }

  function status(provider) {
    const source = overrides.has(provider) ? "本会话" : startup?.provider === provider ? "启动参数"
      : defaults.has(provider) ? "全局默认" : "未配置";
    const stats = last.get(provider);
    const recent = stats ? ` · 最近上下文 ${stats.total} → ${stats.skipped ? "未折叠" : stats.sent + " 轮"}` : "";
    return `${provider} · ${source} · ${describe(current(provider))}${recent}`;
  }

  pi.on("session_start", (_, ctx) => {
    startup = undefined;
    overrides.clear();
    last.clear();
    try {
      defaults = readDefaults(file);
    } catch (error) {
      defaults.clear();
      const reason = error instanceof SyntaxError ? "格式错误" : error.code;
      ctx.ui.notify(`turnflow.json 读取失败（${reason}），未应用全局默认。`, "warning");
    }

    const flag = pi.getFlag("turnflow");
    if (!flag) return;
    const [provider, ...args] = typeof flag === "string" ? flag.split(":") : [];
    const window = args.length === 0 ? CHECKPOINT : args.length === 2 && parseWindow(args.join(" "));
    if (provider && window) startup = { provider, window };
    else ctx.ui.notify("--turnflow 格式错误，已忽略启动参数。示例：--turnflow magpie:85:30", "warning");
  });
  pi.on("session_tree", () => last.clear());
  pi.on("session_compact", () => last.clear());

  pi.on("context", (event, ctx) => {
    const provider = ctx.model?.provider;
    const window = current(provider);
    const input = rescue.context(event.messages, ctx.sessionManager);
    const restored = input === event.messages ? undefined : { messages: input };
    if (!window) return restored;
    const { total, folded, messages } = fold(input, window);
    if (folded && !messages) {
      if (!last.get(provider)?.skipped) ctx.ui.notify("工具调用与结果无法安全配对，本次未折叠。", "warning");
      last.set(provider, { total, skipped: true });
      return restored;
    }
    last.set(provider, { total, sent: folded ? total - folded + 1 : total });
    return messages ? { messages } : restored;
  });

  pi.registerCommand("turnflow", {
    description: "供应商轮数保护 · continue 续接 · rescue 处理超大请求",
    async handler(args, ctx) {
      const provider = ctx.model?.provider;
      let action = args.trim();
      if (/^rescue(?:\s|$)/.test(action)) return rescue.command(action.slice(6).trim(), ctx);
      if (action === "continue" || action === "_resume") return resume(ctx, action === "_resume");
      let target;
      if (!action && ctx.mode === "tui") {
        target = await chooseProvider(ctx.ui, ctx, defaults);
        if (!target) return;
        action = await choosePolicy(ctx.ui, target, defaults.get(target), overrides.has(target));
        if (!action) return;
      }
      if (action === "list") {
        const rows = Array.from(defaults, ([id, window]) => `${id} · ${describe(window)}`);
        return ctx.ui.notify(rows.length ? `全局默认（按供应商）\n${rows.join("\n")}` : "未设置全局默认。", "info");
      }
      const global = /^global(?:\s+(\S+))?\s+(on|light|off|custom|\d+\s+\d+)$/.exec(action);
      target ??= global?.[1] ?? provider;
      if (!target) return ctx.ui.notify("请先选择供应商，或指定供应商 ID。", "warning");
      if (!action || action === "status") return ctx.ui.notify(status(target), "info");
      if (action === "reset") {
        overrides.delete(target);
        last.delete(target);
        return ctx.ui.notify(status(target), "info");
      }
      if (global) action = global[2];
      if (action === "custom" && ctx.mode === "tui") {
        const input = await ctx.ui.input(`${target} · ${global ? "跨项目默认" : "本会话"} · 上限和保留轮数`, "85 30");
        if (input === undefined) return;
        action = input.trim();
        if (!/^\d+\s+\d+$/.test(action)) return ctx.ui.notify("请输入两个正整数，例如 85 30。", "warning");
      }
      const next = parseWindow(action);
      if (!next && action !== "off") {
        return ctx.ui.notify("用法：/turnflow [global [供应商ID]] on | light | off | 上限 保留轮数（上限更大）", "warning");
      }
      if (global) {
        try {
          defaults = saveDefault(file, target, next);
        } catch (error) {
          const reason = error instanceof SyntaxError ? "格式错误" : error.code === "EEXIST" ? "写入冲突" : error.code;
          return ctx.ui.notify(`turnflow.json 保存失败（${reason}），原配置未改动。`, "error");
        }
        last.clear();
        const change = next ? `已保存 ${target} 的跨项目默认：${describe(next)}` : `已移除 ${target} 的跨项目默认`;
        const effective = overrides.has(target) || startup?.provider === target ? `\n当前生效：${status(target)}` : "";
        return ctx.ui.notify(change + effective, "info");
      }
      overrides.set(target, next);
      last.delete(target);
      ctx.ui.notify(status(target), "info");
    },
  });
}
