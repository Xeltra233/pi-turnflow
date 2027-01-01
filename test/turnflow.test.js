import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import turnflow from "../index.js";

const limit = "400 当前会话模型已回复 105 轮，达到上限。This conversation has reached 105 model\n turns. (type=invalid_request_error param=session_turn_limit_exceeded)\n raw-http-request=C:\\logs\\request.json";
const assistant = (errorMessage = limit, extra = {}) => ({
  role: "assistant", stopReason: "error", errorMessage,
  timestamp: 1, provider: "fixture", model: "fixture", ...extra,
});


const oversize = "413 Request Entity Too Large";
function rescueHost(branch) {
  const h = harness();
  h.state.branch = branch;
  const { ctx } = h;
  ctx.agent = { kind: "main" };
  ctx.sessionManager.getBranch = () => [...h.entries, ...h.writes];
  ctx.sessionManager.getLeafId = () => String(h.entries.length);
  ctx.sessionManager.buildSessionContext = () => ({ messages: branch });
  ctx.sessionManager.getSessionFile = () => "parent.jsonl";
  h.entries = branch.map(message => ({ type: "message", message }));
  return h;
}
const picture = data => ({ type: "image", data, mimeType: "image/png" });
const upload = (timestamp, ...blocks) => ({ role: "user", timestamp, content: [{ type: "text", text: "compare" }, ...blocks] });

test("rescue does not guess which upload to isolate if timestamps collide", async () => {
  const h = rescueHost([upload(11, picture("a")), upload(11, picture("b"))]);
  await h.configure("rescue batch 1");
  assert.equal(h.sent.length, 0);
  assert.equal(h.writes.length, 0);
  assert.match(h.notices.at(-1)[0], /标识重复/);
});

test("rescue isolates exactly the chosen upload across reload, never the next one", async () => {
  const original = upload(11, picture("first"), picture("second"));
  const branch = [original, assistant(oversize)];
  const h = rescueHost(branch);
  await h.configure("rescue status");
  assert.match(h.notices.at(-1)[0], /图片.*2/);
  assert.equal(h.sent.length, 0);
  await h.configure("rescue batch 2");
  assert.equal(h.sent.length, 1);
  const images = messages => h.request(messages).flatMap(m => Array.isArray(m.content) ? m.content.filter(b => b.type === "image").map(b => b.data) : []);
  assert.deepEqual(images(branch), ["second"]);
  h.end(reply("observed"));
  h.emit("session_start");
  assert.deepEqual(images([...branch, upload(12, picture("next"))]), ["next"]);
  assert.equal(original.content.length, 3);
  assert.doesNotMatch(JSON.stringify(h.writes.at(-1)), /first|second/);
  await h.configure("rescue restore");
  assert.deepEqual(images(branch), ["first", "second"]);
  assert.equal(h.sent.length, 1);
});

test("rescue ignores cancelled, busy, stale and out-of-range selections", async () => {
  const branch = [upload(11, picture("material"))];
  const h = rescueHost(branch);
  h.ctx.mode = "tui";
  h.ctx.ui.select = () => undefined;
  await h.configure("rescue");
  h.ctx.ui.select = (_, items) => { h.state.session = "other"; return items[0]; };
  await h.configure("rescue");
  await h.configure("rescue batch 9");
  h.state.queued = true;
  await h.configure("rescue isolate");
  assert.equal(h.writes.length, 0);
  assert.deepEqual(h.sent, []);
});

test("rescue never strips unanswered uploads or retries a pasted or unrelated error", async () => {
  const big = picture("X".repeat(20000));
  const branch = [upload(10,big), assistant(oversize), upload(12), assistant(oversize, { timestamp: 14 })];
  const h = rescueHost(branch);
  h.ctx.setTimeout = cb => { h.timer = cb; return 1; };
  h.ctx.clearTimer = () => { h.timer = undefined; };
  for (const msg of [branch.at(-1), user(oversize), reply(oversize), assistant("400 context_length_exceeded"), assistant("502 upstream: 413"), assistant("413 Request Entity Too Large", { stopReason: "aborted" })]) {
    h.end(msg);
    h.emit("agent_settled");
    await h.timer?.();
  }
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.request(branch), branch);
});


test("rescue file keeps the original text locally and supplies a readable reference instead", async t => {
  const text = "ABC资料".repeat(3000);
  const branch = [{ role: "user", timestamp: 41, content: text }];
  const h = rescueHost(branch);
  await h.configure("rescue file");
  const path = h.writes.at(-1).data[0].file;
  t.after(() => { rmSync(path); rmdirSync(dirname(path)); });
  assert.equal(readFileSync(path, "utf8"), text);
  assert.equal(h.sent.length, 1);
  assert.equal(h.request(branch)[0].content[0].text.includes(path), true);
  assert.doesNotMatch(JSON.stringify(h.request(branch)), /ABC/);
  assert.equal(branch[0].content, text);
});

test("rescue keeps a current image untouched on 413 until explicitly isolated", async () => {
  const old = { ...reply("ok"), stopReason: "stop", timestamp: 23 };
  const error = assistant(oversize, { timestamp: 25 });
  const branch = [upload(22, picture("old".repeat(6000))), old, upload(24, picture("now")), error];
  const h = rescueHost(branch);
  h.ctx.setTimeout = cb => { h.timer = cb; return 1; };
  h.ctx.clearTimer = () => { h.timer = undefined; };
  h.end(error);
  await h.emit("agent_settled");
  await h.timer?.();
  assert.equal(h.sent.length, 1);
  const projected = h.request(branch);
  assert.equal(projected[0].content.some(b => b.type === "image"), false);
  assert.equal(projected[2].content[1].data, "now");
  h.end(assistant(oversize, { timestamp: 27 }));
  await h.emit("agent_settled");
  await h.timer?.();
  assert.equal(h.sent.length, 1);
  await h.configure("rescue isolate");
  assert.equal(h.request(branch)[2].content.some(b => b.type === "image"), false);
});

const sandbox = mkdtempSync(join(tmpdir(), "turnflow-settings-"));
after(() => rmSync(sandbox, { recursive: true, force: true }));
const profile = () => mkdtempSync(join(sandbox, "agent-"));

function harness(flag, dir = join(sandbox, "unconfigured")) {
  const handlers = new Map();
  const writes = [];
  const calls = [], notices = [], sent = [], commands = [];
  const state = { session: "session-a", idle: true, queued: false, branch: [], draft: "" };
  let command;
  const ctx = {
    mode: "rpc", model: { provider: "fixture" },
    modelRegistry: { getAvailable: () => [{ provider: "pirten" }, { provider: "xingchi" }] },
    sessionManager: {
      getSessionId: () => state.session,
      getSessionFile: () => "parent.jsonl",
      buildSessionProjection: () => ({ messages: state.branch }),
    },
    isIdle: () => state.idle,
    hasPendingMessages: () => state.queued,
    ui: { notify: (...args) => notices.push(args), getEditorText: () => state.draft },
    compact: options => {
      calls.push(options);
      options.onComplete({ summary: "summary" });
    },
  };
  function emit(type, data = {}) {
    let result;
    for (const handle of handlers.get(type)) result = handle({ type, ...data }, ctx);
    return result;
  }
  const end = (...messages) => emit("message_end", { message: messages.at(-1) });
  function sendMessage(message, options) {
    assert.equal(options.triggerTurn, true);
    sent.push(message);
    end({ role: "custom", ...message });
  }
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    turnflow({
      sendMessage,
      appendEntry: (customType, data) => writes.push({ type: "custom", customType, data }),
      sendUserMessage: (text, options) => {
        assert.equal(options.expandPromptTemplates, true);
        commands.push(text);
      },
      on(name, handler) {
        if (!handlers.has(name)) handlers.set(name, []);
        handlers.get(name).push(handler);
      },
      registerCommand: (name, def) => { command = def; },
      registerFlag() {},
      getFlag: () => flag,
    });
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
  const configure = (args = "") => command.handler(args, ctx);
  emit("session_start");
  return {
    state, ctx, calls, notices, emit, sent, end, configure, commands, sendMessage,
    writes,
    dispatch: () => configure(commands.shift().slice("/turnflow ".length)),
    request: messages => emit("context", { messages })?.messages ?? messages,
    flush: () => new Promise(resolve => setImmediate(resolve)),
  };
}

for (const text of [limit, '{"error":{"type":"invalid_request_error","param":"session_turn_limit_exceeded"}}']) {
  test(`exact turn-limit error compacts once: ${text.slice(0, 40)}`, async () => {
    const h = harness();
    assert.equal(h.end(assistant(text)), undefined, "never await compaction inside the event chain");
    assert.equal(h.calls.length, 1, "must enter compaction before Pi retries");
    await h.flush();
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].customType, "turnflow:compact");
    assert.equal(h.calls[0].mode, undefined, "preserve the user's compaction strategy");
    assert.deepEqual(h.notices, [["会话轮数达到上限，已自动压缩。", "info"]]);
  });
}

for (const text of [
  "ECONNRESET: The socket connection was closed unexpectedly.",
  "403 Insufficient account balance (type=INSUFFICIENT_BALANCE)",
  '404 Model "gpt-6-astra" is not supported (type=model_not_found)',
  "400 Bad Request (type=invalid_request_error)",
  "400 maximum context length exceeded (param=context_length_exceeded)",
  "当前会话模型已回复 105 轮，达到上限。请输入 /compact",
  "This conversation has reached 105 model turns. Run /compact to continue.",
  "session_turn_limit_exceeded",
  "400 (param=session_turn_limit_exceeded_extra)",
  "400 (param=session_turn_limit_exceeded-extra)",
  "400 (other_param=session_turn_limit_exceeded)",
  '{"param":"session_turn_limit_exceeded_extra"}',
  undefined,
]) {
  test(`does not broaden the trigger: ${text ?? "missing error"}`, async () => {
    const h = harness();
    h.end({ role: "assistant", stopReason: "error", errorMessage: text });
    await h.flush();
    assert.equal(h.calls.length, 0);
    assert.deepEqual(h.notices, []);
  });
}

for (const messages of [
  [],
  [{ role: "user", content: limit, errorMessage: limit, stopReason: "error" }],
  [{ role: "toolResult", errorMessage: limit, stopReason: "error" }],
  [assistant(limit, { stopReason: "stop", content: [{ type: "text", text: limit }] })],
  [assistant(limit, { stopReason: "aborted" })],
  [assistant(), { role: "user", content: "new input" }],
  [assistant(), assistant("403 Insufficient account balance")],
  [assistant(), assistant(undefined, { stopReason: "stop" })],
]) {
  test(`ignores prose or historical errors: ${JSON.stringify(messages)}`, async () => {
    const h = harness();
    h.end(...messages);
    await h.flush();
    assert.equal(h.calls.length, 0);
  });
}

test("duplicate events and recursive notifications never overlap compactions", async () => {
  const h = harness();
  const compact = h.ctx.compact;
  h.ctx.compact = options => {
    h.end(assistant());
    compact(options);
  };
  h.end(assistant());
  h.end(assistant());
  await h.flush();
  h.end(assistant());
  await h.flush();
  assert.equal(h.calls.length, 1);
});

test("a live failed turn and queued input do not postpone compaction", async () => {
  const h = harness();
  h.state.idle = false;
  h.state.queued = true;
  h.end(assistant());
  assert.equal(h.calls.length, 1, "claim the barrier before the old run can retry");
  assert.deepEqual(h.sent, []);
  await h.flush();
});

test("slow compaction holds the guard until completion without blocking event dispatch", async () => {
  const h = harness();
  const gate = Promise.withResolvers();
  const compact = h.ctx.compact;
  h.ctx.compact = async options => {
    await compact({ ...options, onComplete() {} });
    await gate.promise;
    options.onComplete({ summary: "summary" });
  };
  assert.equal(h.end(assistant()), undefined);
  assert.equal(h.calls.length, 1);
  await h.flush();
  h.end(assistant(limit, { timestamp: 2 }));
  assert.equal(h.calls.length, 1, "no second compaction while the summary is pending");
  assert.equal(h.notices.length, 0, "never announce success before commit");
  gate.resolve();
  await h.flush();
  assert.equal(h.notices[0][1], "info");
  h.end({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "continued" }] });
  h.end(assistant(limit, { timestamp: 2 }));
  await h.flush();
  assert.equal(h.calls.length, 2, "a later independent error remains eligible");
});

test("synchronous compaction failure releases the guard but does not retry that error", async () => {
  const h = harness();
  h.ctx.compact = () => { throw new Error("Compaction already in progress"); };
  h.end(assistant());
  await h.flush();
  h.end(assistant());
  await h.flush();
  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0][1], "error");
});

test("a new session is not suppressed by the prior session's error identity", async () => {
  const h = harness();
  h.end(assistant());
  await h.flush();
  h.state.session = "session-b";
  h.emit("session_start", { reason: "new" });
  h.end(assistant());
  await h.flush();
  assert.equal(h.calls.length, 2);
});

test("extension instances do not share compaction guards", async () => {
  const first = harness();
  const second = harness();
  first.end(assistant());
  second.end(assistant());
  await first.flush();
  await second.flush();
  assert.equal(first.calls.length, 1);
  assert.equal(second.calls.length, 1);
});

const cumulative = "400 本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响） (type=invalid_request_error param=invalid_request_error)\nraw-http-request=fixture.json";
const codedCap = "Error Code invalid_request_error: 本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）";
const persistentCap = "Error Code invalid_request_error: 本会话累计调用已达 100 次上限，跨日不清零，重发也可能计次。请新开会话继续，已有合格记录不受影响。";
test("cumulative cap warns once without compacting or responding to generic 400s", () => {
  const h = harness();
  h.ctx.mode = "print";
  h.end(user(cumulative));
  h.end(assistant(cumulative, { stopReason: "aborted" }));
  h.end(assistant(cumulative.replace("400", "403")));
  h.end(assistant("400 bad input (type=invalid_request_error param=invalid_request_error)"));
  h.end(assistant(`400 unrelated: ${cumulative}`));
  assert.deepEqual(h.notices, []);
  h.end(assistant(cumulative));
  h.end(assistant(cumulative));
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0][0], /\/turnflow continue/);
  assert.equal(h.calls.length, 0);
});

test("cumulative cap tolerates model labels, different counts, wrappers and new wording", () => {
  for (const text of ["✘ " + persistentCap.replace(": ", ": GPT "), persistentCap.replace("100", "101"),
    persistentCap.replace("跨日不清零，重发也可能计次。", ""), persistentCap + "\nunrelated", codedCap + "\nunrelated",
    codedCap.replace("100", "101"), codedCap.replace("Error Code invalid_request_error: ", "400 "),
    "当前对话的请求次数已达上限。请另开一个新对话。", "[model-x] 本会话累计\n调用已达到限额，请开启新会话！",
    '400: {"error":{"type":"invalid_request_error","message":"GPT 本会话累计调用已超出上限，请新建会话"}}']) {
    const h = harness();
    h.end(assistant(text));
    assert.equal(h.notices.length, 1, text);
    assert.match(h.notices[0][0], /累计调用已达上限/);
    assert.equal(h.calls.length, 0);
  }
});

test("cumulative cap rejects quotes, other codes and unrelated limits", () => {
  const h = harness();
  h.end(user(codedCap));
  h.end(reply(codedCap));
  h.end(user(persistentCap));
  for (const text of [persistentCap.replace("请新开会话继续", "请稍后重试"), "账号今日累计调用已达上限，请新开会话",
    "本会话上下文长度已达上限，请新开会话", "本会话累计调用未达上限，无需新开会话", "请新开会话继续",
    "当前会话的请求体大小已达上限，请新开会话", "本会话每分钟请求次数已达上限，请稍后重试或新开会话",
    "400: " + JSON.stringify({error:{message:"bad input",debug:codedCap}}), `log: ${codedCap}`,
    codedCap.replace("invalid_request_error", "server_error"), codedCap.replace("请新开会话继续", "请稍后重试"),
    "Error Code invalid_request_error: bad input"]) {
    h.end(assistant(text));
    assert.deepEqual(h.notices, [], text);
  }
  assert.equal(h.calls.length, 0);
});

const user = content => ({ role: "user", content });
const reply = text => ({
  role: "assistant", stopReason: "stop", content: [{ type: "text", text }],
  api: "fixture", provider: "fixture", model: "test", timestamp: 1, usage: {},
});
const history = n => Array.from({ length: n }, (_, i) => [user(`ask-${i}`), reply(`answer-${i}`)]).flat();
const responses = messages => messages.filter(m => m.role === "assistant");
const tool = id => ({ type: "toolCall", name: "read", id, arguments: { path: "private-argument" } });
const result = id => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: "raw-result" }] });

test("default, wrong provider and invalid options never opt in; overrides end at session switch", async () => {
  const input = history(100);
  for (const flag of [undefined, true, "fixture-other", "fixture:85:85", "fixture:85:0", "fixture:3", ":5:1"]) {
    assert.equal(harness(flag).request(input), input);
  }
  const h = harness("fixture");
  assert.notEqual(h.request(input), input);
  await h.configure("off");
  assert.equal(h.request(input), input);
  h.ctx.model.provider = "other";
  assert.equal(h.request(input), input);
  await h.configure("on");
  assert.notEqual(h.request(input), input);
  h.ctx.model.provider = "fixture";
  assert.equal(h.request(input), input);
  h.emit("session_start", { reason: "new" });
  assert.notEqual(h.request(input), input);
  h.ctx.model.provider = "other";
  assert.equal(h.request(input), input);
});

test("anchored windows reserve the digest turn, preserve every steer and stay stable between cuts", () => {
  const h = harness("fixture");
  const initial = history(85);
  assert.equal(h.request(initial), initial);
  const over = history(86);
  const original = structuredClone(over);
  const first = h.request(over);
  assert.deepEqual(over, original);
  assert.deepEqual(first.filter(m => m.role === "user"), over.filter(m => m.role === "user"));
  assert.deepEqual(first.slice(-62), over.slice(-62));
  const anchor = responses(first)[0];
  assert.match(anchor.content[0].text, /前 55 轮/);
  const end = responses(h.request(history(139)));
  assert.deepEqual(end[0], anchor);
  assert.equal(end.length, 85);
  const next = responses(h.request(history(140)));
  assert.match(next[0].content[0].text, /前 110 轮/);
  assert.deepEqual(next.slice(1), responses(history(140)).slice(-30));
  assert.deepEqual(h.calls, []);
});

test("all small windows retain the most recent replies and never exceed their configured cap", () => {
  for (let max = 2; max <= 8; max++) {
    for (let keep = 1; keep < max; keep++) {
      const h = harness(`fixture:${max}:${keep}`);
      for (let n = max + 1; n <= 3 * max; n++) {
        const before = history(n);
        const after = responses(h.request(before));
        assert.ok(after.length <= max);
        assert.deepEqual(after.slice(-keep), responses(before).slice(-keep));
      }
    }
  }
});

test("consecutive replies count once; errors and aborts do not count as model turns", () => {
  const h = harness("fixture:3:1");
  const input = [user("start"), reply("one"), reply("part two"), assistant(), user("again"),
    assistant(limit, { stopReason: "aborted" }), ...history(2)];
  assert.equal(h.request(input), input);
  assert.deepEqual(h.calls, []);
});

test("folds complete parallel exchanges without promoting payloads, preserves recent tool pairs and instructions", () => {
  const h = harness("fixture:4:2");
  const old = { ...reply("progress"), providerPayload: { raw: "native-history" }, responseId: "old-id" };
  old.content.push({ type: "thinking", thinking: "hidden" }, tool("a"), tool("b"));
  const system = { role: "system", content: "rules" };
  const dev = { role: "developer", content: "constraints" };
  const steer = user([{ type: "image", data: "prompt-image" }]);
  const summary = { role: "compactionSummary", summary: "prior summary" };
  const recent = [{ ...reply("active"), content: [tool("recent")] }, result("recent"), ...history(2), user("now")];
  const messages = [system, summary, user("start"), reply("first"), dev, steer, old, result("b"),
    { ...result("a"), isError: true }, ...recent];
  const output = h.request(messages);
  assert.deepEqual(output.slice(0, 5), [system, summary, user("start"), dev, steer]);
  assert.deepEqual(output.slice(6), recent);
  assert.equal(output[5].role, "assistant");
  assert.match(output[5].content[0].text, /progress[\s\S]*read:ok.*read:error/);
  assert.doesNotMatch(JSON.stringify(output), /hidden|native-history|old-id/);
  assert.doesNotMatch(JSON.stringify(output[5]), /raw-result|private-argument|toolCall/);
});

test("uncertain, duplicate and late tool pairings leave the request intact", () => {
  const old = { ...reply("old"), content: [tool("1")] };
  for (const messages of [
    [old, ...history(4)], [old, ...history(4), result("1")], [old, result("2"), ...history(4)],
    [old, result("1"), result("1"), ...history(4)], [old, result("1"), ...history(4), result("1")],
    [old, old, result("1"), ...history(4)],
  ]) {
    const h = harness("fixture:4:2");
    assert.equal(h.request(messages), messages);
    assert.equal(h.request(messages), messages);
    assert.equal(h.notices.length, 1);
    assert.equal(h.notices[0][1], "warning");
  }
});

test("TUI choices, cancel, invalid input and non-interactive status reflect the effective window", async () => {
  const h = harness();
  const input = history(90);
  await h.configure();
  assert.match(h.notices.at(-1)[0], /仅报错/);
  h.ctx.mode = "tui";
  const choose = async label => {
    h.ctx.ui.select = async (title, choices) => title.startsWith("选择要配置")
      ? choices.find(c => c.startsWith("fixture ·"))
      : choices.find(c => c.includes(label));
    await h.configure();
  };
  await choose("轻量");
  assert.equal(responses(h.request(input)).length, 18);
  await h.configure("status");
  assert.match(h.notices.at(-1)[0], /90 → 18/);
  h.ctx.ui.select = async () => undefined;
  await h.configure();
  h.ctx.ui.select = async (title, choices) => title.startsWith("选择要配置")
    ? choices.find(c => c.startsWith("fixture ·"))
    : choices.find(c => c.includes("自定义"));
  h.ctx.ui.input = async () => undefined;
  await h.configure();
  for (const value of ["-1 2", "4 4", "4 3.5", "4 1 2", "9007199254740992 3"]) {
    await h.configure(value);
    assert.equal(h.notices.at(-1)[1], "warning");
  }
  assert.equal(responses(h.request(input)).length, 18);
  h.ctx.ui.input = async () => "4 2";
  await choose("自定义");
  assert.equal(responses(h.request(input)).length, 3);
  h.emit("session_compact");
  await h.configure("status");
  assert.doesNotMatch(h.notices.at(-1)[0], /最近上下文/);
  await choose("仅报错");
  assert.equal(h.request(input), input);
});

test("TUI targets a manually selected provider when the session later falls back", async () => {
 const h = harness();
 h.ctx.mode = "tui";
 h.ctx.ui.select = async (title, choices) => title.startsWith("选择要配置")
   ? choices.find(c => c.startsWith("xingchi ·"))
   : choices.find(c => c.includes("锚点"));
 await h.configure();
 const input = history(86);
 assert.equal(h.request(input), input, "selecting xingchi must not configure the current fixture provider");
 h.ctx.model.provider = "xingchi";
 assert.notEqual(h.request(input), input, "the selected fallback provider must use its session policy");
});

test("provider defaults survive restart, match exact IDs across models, and stay in one profile", async () => {
 const dir = profile();
 const first = harness(undefined, dir);
  const input = history(86);
  await first.configure("global pirten 85 40");
  await first.configure("global xingchi on");
  await first.configure("list");
  assert.match(first.notices.at(-1)[0], /pirten.*40[\s\S]*xingchi.*30/);
  assert.equal(first.request(input), input);
  const next = harness(undefined, dir);
  for (const model of ["small", "large"]) {
    next.ctx.model = { provider: "pirten", id: model };
    assert.deepEqual(responses(next.request(input)).slice(1), responses(input).slice(-41));
  }
  for (const provider of ["Pirten", "pirten-other", "xingchi2", "other"]) {
    next.ctx.model = { provider, id: "pirten" };
    assert.equal(next.request(input), input);
  }
  next.ctx.model.provider = "xingchi";
  assert.deepEqual(responses(next.request(input)).slice(1), responses(input).slice(-31));
  const isolated = harness(undefined, profile());
  isolated.ctx.model.provider = "pirten";
  assert.equal(isolated.request(input), input);
  await next.configure("global off");
  const afterRemoval = harness(undefined, dir);
  afterRemoval.ctx.model.provider = "xingchi";
  assert.equal(afterRemoval.request(input), input);
  afterRemoval.ctx.model.provider = "pirten";
  assert.equal(responses(afterRemoval.request(input)).length, 42);
});

test("explicit session off and reset respect flag > saved policy, without persisting overrides", async () => {
  const dir = profile();
  const h = harness("fixture:5:2", dir);
  const input = history(5);
  await h.configure("global 4 2");
  assert.match(h.notices.at(-1)[0], /当前生效：.*启动参数/);
  assert.equal(h.request(input), input);
  await h.configure("3 1");
  assert.equal(responses(h.request(input)).length, 2);
  await h.configure("reset");
  assert.equal(h.request(input), input);
  const next = harness(undefined, dir);
  assert.equal(responses(next.request(input)).length, 4);
  await next.configure("off");
  assert.equal(next.request(input), input);
  await next.configure("global 3 1");
  assert.match(next.notices.at(-1)[0], /当前生效：.*本会话.*仅报错/);
  assert.equal(next.request(input), input);
  await next.configure("reset");
  assert.match(next.notices.at(-1)[0], /全局默认.*上限 3/);
  assert.equal(responses(next.request(input)).length, 2);
  await next.configure("off");
  next.emit("session_start", { reason: "new" });
  assert.equal(responses(next.request(input)).length, 2);
  assert.equal(responses(harness(undefined, dir).request(input)).length, 2);
});

test("two open instances merge other providers and pick up external settings on session switch", async () => {
  const dir = profile();
  const a = harness(undefined, dir);
  const b = harness(undefined, dir);
  const input = history(5);
  await a.configure("global 4 2");
  await b.configure("global __proto__ 3 1");
  assert.equal(responses(b.request(input)).length, 4);
  a.ctx.model.provider = "__proto__";
  a.emit("session_start", { reason: "new" });
  assert.equal(responses(a.request(input)).length, 2);
  await b.configure("global off");
  a.ctx.model.provider = "fixture";
  a.emit("session_start", { reason: "new" });
  assert.equal(a.request(input), input);
});

test("TUI only persists explicit global selections and cancellation leaves the profile untouched", async () => {
  const dir = profile();
  const h = harness(undefined, dir);
  h.ctx.mode = "tui";
  const choose = (...labels) => {
    h.ctx.ui.select = async (title, options) => {
      if (title.startsWith("选择要配置")) {
        const provider = options.find(c => c.startsWith("fixture ·"));
        assert.ok(provider, "missing provider option");
        return provider;
      }
      const label = labels.shift();
      if (!label) return;
      const option = options.find(c => c.includes(label));
      assert.ok(option, `missing option: ${label}`);
      return option;
    };
    return h.configure();
  };
  await choose("跨项目默认");
  h.ctx.ui.input = async () => undefined;
  await choose("跨项目默认", "自定义");
  h.ctx.ui.input = async () => "off";
  await choose("跨项目默认", "自定义");
  assert.equal(h.notices.at(-1)[1], "warning");
  await choose("本会话 · 锚点");
  await choose("清除本会话覆盖");
  assert.equal(existsSync(join(dir, "turnflow.json")), false);
  h.ctx.ui.input = async () => "4 2";
  await choose("跨项目默认", "自定义");
  const input = history(5);
  assert.equal(responses(harness(undefined, dir).request(input)).length, 4);
  await choose("跨项目默认", "移除全局默认");
  assert.equal(harness(undefined, dir).request(input), input);
});

test("invalid settings never replace existing files or prevent scoped error compaction", async () => {
  for (const text of ["{", "null", "[]", '{"fixture":{"max":4,"keep":4}}', '{"fixture":{"max":"4","keep":1}}']) {
    const dir = profile();
    const file = join(dir, "turnflow.json");
    writeFileSync(file, text);
    const h = harness(undefined, dir);
    const input = history(5);
    assert.equal(h.notices[0][1], "warning");
    assert.equal(h.request(input), input);
    await h.configure("global 4 2");
    assert.equal(h.notices.at(-1)[1], "error");
    assert.equal(readFileSync(file, "utf8"), text);
    assert.equal(existsSync(`${file}.tmp`), false);
    await h.configure("4 2");
    assert.equal(responses(h.request(input)).length, 4);
    h.end(assistant());
    assert.equal(h.calls.length, 1);
    await h.flush();
  }
});

test("invalid global commands and a concurrent writer cannot change the active or saved window", async () => {
  const dir = profile();
  const h = harness(undefined, dir);
  const file = join(dir, "turnflow.json");
  await h.configure("global 4 2");
  const original = readFileSync(file, "utf8");
  for (const cmd of ["global 4 0", "global 4 5", "global 2", "global other 4 4", "global 1.2 1"]) {
    await h.configure(cmd);
    assert.equal(h.notices.at(-1)[1], "warning");
  }
  writeFileSync(`${file}.tmp`, "another writer");
  await h.configure("global off");
  assert.equal(h.notices.at(-1)[1], "error");
  assert.equal(readFileSync(`${file}.tmp`, "utf8"), "another writer");
  assert.equal(readFileSync(file, "utf8"), original);
  assert.equal(responses(h.request(history(5))).length, 4);
});

test("callback failure releases the lock without continuing or repeating a failed request", () => {
  const h = harness();
  h.ctx.compact = options => h.calls.push(options);
  h.end(assistant());
  h.calls[0].onError(new Error("summary service unavailable"));
  h.end(assistant());
  assert.equal(h.calls.length, 1);
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0][0], /不重试.*summary service unavailable/);
  assert.deepEqual(h.sent, []);
  h.end(assistant(limit, { timestamp: 2 }));
  assert.equal(h.calls.length, 2);
});

test("a late compaction callback cannot send to a different branch or override a user", () => {
  for (const event of ["session_tree", "session_shutdown", "session_start", "message_end"]) {
    const h = harness();
    h.ctx.compact = options => h.calls.push(options);
    h.end(assistant());
    h.emit(event, { message: user("new task") });
    h.calls[0].onComplete();
    assert.deepEqual(h.sent, []);
  }
});

test("the first continued request stops on a second limit, manual input remains eligible", () => {
  const h = harness("fixture:4:2");
  h.request(history(6));
  h.end(assistant());
  h.end(assistant(limit, { timestamp: 2 }));
  assert.equal(h.calls.length, 1);
  assert.equal(h.sent.length, 1);
  assert.match(h.notices.at(-1)[0], /停止自动压缩/);
  h.end(user("retry"));
  h.end(assistant(limit, { timestamp: 3 }));
  assert.equal(h.calls.length, 2);
});

function cappedSession(error = codedCap) {
  const h = harness();
  h.state.branch = [user("original task"), reply("progress"), assistant(error)];
  const child = harness();
  child.state.session = "child";
  h.ctx.newSession = async ({ parentSession, setup, withSession }) => {
    assert.equal(parentSession, "parent.jsonl");
    h.emit("session_shutdown");
    await setup({ getSessionId: () => "child", appendMessage: m => child.state.branch.push(m) });
    await withSession({ ...child.ctx, sendMessage: child.sendMessage });
    return { cancelled: false };
  };
  return { h, child };
}

const notice = codedCap.slice(codedCap.indexOf(": ") + 2);
const body = { type: "invalid_request_error", param: "invalid_request_error", message: notice };
for (const error of [cumulative, codedCap, persistentCap, `400: ${JSON.stringify(body)}`, `fixture API error (400): ${JSON.stringify({ error: body })}`]) {
  test(`only dispatch after settlement; use fresh context once: ${error.slice(0, 32)}`, async () => {
    const { h, child } = cappedSession(error);
    h.end(h.state.branch.at(-1));
    assert.deepEqual(h.commands, []);
    h.emit("agent_settled");
    await h.dispatch();
    assert.deepEqual(h.sent, []);
    assert.deepEqual(child.state.branch, [user("original task")]);
    assert.equal(child.sent.length, 1);
    assert.match(child.sent[0].content, /progress/);
    assert.doesNotMatch(child.sent[0].content, /invalid_request_error/);
    child.end(assistant(cumulative));
    child.emit("agent_settled");
    assert.deepEqual(child.commands, []);
    assert.match(child.notices.at(-1)[0], /停止自动续接/);
  });
}

test("generic or quoted JSON, partial errors, non-400 status and unrelated fields cannot switch", () => {
  const h = harness();
  const json = JSON.stringify(body);
  for (const text of [`403: ${json}`, `log: 400: ${json}`, `400: ${json} more`, `400: ${json.slice(0, -1)}`,
    `400: ${JSON.stringify({ ...body, param: "other" })}`, `400: ${JSON.stringify({ ...body, message: "bad input", log: notice })}`]) {
    h.end(assistant(text));
    h.emit("agent_settled");
  }
  assert.deepEqual(h.commands, []);
  assert.deepEqual(h.notices, []);
});

test("manual continue uses the current projection after a normal reply, new input or other failure", async () => {
  for (const tail of [user("new input"), reply("done"), assistant("private error")]) {
    const { h, child } = cappedSession();
    h.state.branch = [user("task"), tail];
    await h.configure("continue");
    assert.deepEqual(child.state.branch, h.state.branch.filter(m => m.role === "user"));
    assert.equal(child.sent.length, 1);
    if (tail.role === "user") assert.equal(child.state.branch.at(-1).content, "new input");
    if (tail.stopReason === "stop") assert.match(child.sent[0].content, /done/);
    assert.doesNotMatch(child.sent[0].content, /private error/);
  }
});
test("manual recovery only uses projected messages, skips empty abort, limits agent reports and drops raw results", async () => {
  const { h, child } = cappedSession();
  const report = (status, text) => ({ ...result("id"), toolName: "subagent", content: [{ type: "text", text }],
    details: { results: [{ agent: "scout", status, messages: [reply("private child trace")] }] } });
  h.state.branch = [ { role: "compactionSummary", summary: "latest checkpoint" },
    { role: "branchSummary", summary: "branch summary" }, ...history(11),
    ...Array.from({ length: 8 }, (_, i) => report("completed", `work-${i}`)),
    report("failed", "private failure"), result("id"), assistant(codedCap),
    assistant("aborted", { stopReason: "aborted", content: [] }) ];
  await h.configure("continue");
  assert.equal(child.state.branch.length, 11);
  assert.equal(child.sent.length, 1);
  assert.match(child.sent[0].content, /latest checkpoint.*branch summary.*read:ok.*work-7.*scout:failed/);
  assert.doesNotMatch(child.sent[0].content, /private failure|private child trace|raw-result|work-0|answer-0/);
});

test("stale, busy, cancelled or unconfirmed sessions never receive the request", async () => {
  const { h, child } = cappedSession();
  let attempts = 0;
  h.ctx.newSession = async () => { attempts++; return { cancelled: true }; };
  for (const [i, tail] of [user("new input"), reply("done"), assistant("generic")].entries()) {
    h.end(assistant(codedCap, { timestamp: i + 1 }));
    h.emit("agent_settled");
    h.state.branch.push(tail);
    await h.dispatch();
    h.state.branch.pop();
  }
  const active = h.state.branch;
  h.state.branch = [];
  await h.configure("continue");
  h.state.branch = active;
  h.state.queued = true;
  await h.configure("continue");
  h.state.queued = false;
  assert.equal(attempts, 0);
  await h.configure("continue");
  assert.equal(attempts, 1);
  const gate = Promise.withResolvers();
  h.ctx.newSession = async ({ setup, withSession }) => {
    attempts++;
    await setup({ getSessionId: () => "other", appendMessage() {} });
    await gate.promise;
    await withSession({ ...child.ctx, sendMessage: child.sendMessage });
    return { cancelled: false };
  };
  const pending = h.configure("continue");
  await h.configure("continue");
  gate.resolve();
  await pending;
  assert.equal(attempts, 2);
  assert.deepEqual(child.sent, []);
  assert.equal(child.notices.at(-1)[1], "error");
});

test("automatic recovery rechecks drafts, approvals, cancellation, switches and stale tickets", async () => {
  for (const reason of ["draft", "session_shutdown", "session_tree", "input", "success", "ui_prompt_start", "aborted", "busy", "queue"]) {
    const { h, child } = cappedSession();
    h.ctx.newSession = () => assert.fail(reason);
    h.end(h.state.branch.at(-1));
    h.emit("agent_settled", { aborted: reason === "aborted" });
    if (reason === "draft") h.state.draft = "unfinished";
    else if (reason === "success") h.end(reply("done"));
    else if (reason === "busy") h.state.idle = false;
    else if (reason === "queue") h.state.queued = true;
    else if (reason !== "aborted") h.emit(reason);
    if (h.commands.length) await h.dispatch();
    assert.deepEqual(child.sent, []);
  }
});

test("only structured terminal subagent failures ask the parent to take over", () => {
  const h = harness();
  const worker = { agent: "scout", status: "failed", stopReason: "error", messages: [assistant(cumulative)] };
  const event = { toolName: "subagent", content: [{ type: "text", text: cumulative }], details: { results: [worker] } };
  assert.equal(h.emit("tool_result", { ...event, toolName: "read" }), undefined);
  assert.equal(h.emit("tool_result", { ...event, details: {} }), undefined);
  assert.match(h.emit("tool_result", event).content.at(-1).text, /scout.*接手/);
  worker.messages.push(reply(cumulative));
  assert.equal(h.emit("tool_result", event), undefined);
  assert.deepEqual(h.commands, []);
});
