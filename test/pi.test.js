import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(import.meta.dirname, "..");
const cli = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "bundle", "cli.js");
const cap = "本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）";
const persistentCap = "本会话累计调用已达 100 次上限，跨日不清零，重发也可能计次。请新开会话继续，已有合格记录不受影响。";
const text = m => typeof m.content === "string" ? m.content : m.content?.map(b => b.text).join("") ?? "";
const byRole = (messages, role) => messages.filter(m => m.role === role).map(text);

// A loopback OpenAI-compatible service exercises Pi's own HTTP error formatting,
// retry decisions, tool serialization and summary generation. No external model.
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-turnflow-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const requests = [];
  let calls = 0, retries = 0, repeated = false;
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    const { messages } = JSON.parse(data);
    const last = text(messages.at(-1));
    requests.push(messages);
    function fail(message, param = "invalid_request_error", status = 400) {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message, param, type: "invalid_request_error" } }));
    }
    function stream(delta, finish = "stop") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const event = { choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: finish }] };
      res.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
    }
    if (last.startsWith("<conversation>")) {
      return setTimeout(() => stream({ content: "TURNFLOW_TEST_SUMMARY" }), 80);
    }
    if (last === "trigger-413" || last === "reject-again" || (last.includes("部分材料已隔离") && byRole(messages, "user").includes("reject-again"))) {
      return fail("Request Entity Too Large", "request_too_large", 413);
    }
    if (last.startsWith("[turnflow]")) {
      if (repeated) return fail(cap);
      return stream({ content: "RESUMED" });
    }
    if (last === "other-error") return fail("unrelated request");
    if (last === "retry" && retries++ === 0) return fail("overloaded", "transient", 503);
    if (last.startsWith("trigger-limit")) return fail("rate limit", "session_turn_limit_exceeded");
    if (last === "persistent-cap") return fail(persistentCap);
    if (last === "model-cap") return fail("GPT " + persistentCap, null);
    if (last === "cap" || last === "double-cap") {
      repeated = last === "double-cap";
      return fail(cap);
    }
    if (last === "Task: trigger-child") return fail(cap);
    if (last === "delegate") {
      return stream({ tool_calls: [{ index: 0, id: "worker", type: "function",
        function: { name: "subagent", arguments: JSON.stringify({ agent: "scout", task: "trigger-child" }) } }] }, "tool_calls");
    }
    if (last === "run-read") {
      return stream({ tool_calls: [{ index: 0, id: `read_${++calls}`, type: "function",
        function: { name: "read", arguments: JSON.stringify({ path: "proof.txt" }) } }] }, "tool_calls");
    }
    stream({ content: messages.at(-1).role === "tool" ? "read-complete" : `done-${last}` });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolveClose => {
    server.close(resolveClose);
    server.closeAllConnections();
  }));
  const agent = join(dir, "agent");
  await mkdir(agent);
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { "turnflow-test": {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions",
    apiKey: "unused",
    models: [{ id: "fixture", input: ["text", "image"], contextWindow: 128000, maxTokens: 4096 }],
  } } }));
  await writeFile(join(agent, "settings.json"), JSON.stringify({
    retry: { enabled: true, baseDelayMs: 10, maxRetries: 1 },
    compaction: { enabled: false, keepRecentTokens: 4 },
  }));
  return { dir, requests, agent };
}

async function runPi({ dir, requests, agent }, scenario, { flags = [], tools = "read" } = {}) {
  const workspace = await mkdtemp(join(dir, "workspace-"));
  const env = { HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, TMPDIR: dir, PI_OFFLINE: "1" };
  for (const name of ["PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  const child = spawn(process.execPath, [cli, "--mode", "rpc", "--offline", "--no-approve",
    "--agent-dir", agent, "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files",
    "-e", root, "--model", "turnflow-test/fixture", "--thinking", "off", "--tools", tools, ...flags],
    { cwd: workspace, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const exited = once(child, "close");
  const input = createInterface({ input: child.stdout });
  const frames = [];
  let stderr = "", sequence = 0;
  child.stderr.on("data", chunk => { stderr += chunk; });
  input.on("line", line => frames.push(JSON.parse(line)));
  async function waitFor(predicate, start = 0) {
    for (;;) {
      for (; start < frames.length; start++) if (predicate(frames[start])) return frames[start];
      if (child.exitCode !== null || child.signalCode) throw new Error(`Pi exited ${child.exitCode}: ${stderr}`);
      const signal = AbortSignal.timeout(8000);
      try {
        await once(input, "line", { signal });
      } catch (error) {
        throw new Error(`Pi RPC: ${error.message}; ${stderr}; events: ${frames.map(f => f.type + (f.message?.errorMessage ?? (f.method === "notify" ? f.message : f.error ?? ""))).join(", ")}`);
      }
    }
  }
  async function command(type, fields = {}) {
    const id = String(++sequence);
    const start = frames.length;
    child.stdin.write(`${JSON.stringify({ type, id, ...fields })}\n`);
    const result = await waitFor(f => f.type === "response" && f.id === id, start);
    assert.equal(result.success, true, result.error);
    return result.data;
  }
  async function prompt(message, runs = 1) {
    const start = frames.length;
    const result = await command("prompt", { message });
    assert.equal(result.disposition, runs ? "started" : "handled");
    if (runs) await waitFor(f => f.type === "agent_settled" && --runs === 0, start);
    return frames.slice(start);
  }
  try {
    const { commands } = await command("get_commands");
    assert.ok(commands.some(c => c.name === "turnflow" && c.source === "extension"), stderr);
    assert.equal((await command("get_state")).model.provider, "turnflow-test");
    await scenario({ command, prompt, requests, workspace, frames, waitFor });
    assert.deepEqual(frames.filter(f => f.type === "extension_error"), []);
    child.stdin.end();
    assert.deepEqual(await exited, [0, null], stderr);
    console.log(`Pi RPC pid=${child.pid} exit=0`);
  } finally {
    input.close();
    if (child.exitCode === null && !child.signalCode) child.kill();
    await exited;
  }
}

for (const trigger of ["trigger-413", "reject-again"]) {
  test(`RPC rescues once, persists the filter and retains tool pairs: ${trigger}`, async t => {
    const host = await fixture(t);
    let saved;
    await runPi(host, async ({ command, prompt, requests, workspace }) => {
      await writeFile(join(workspace, "proof.txt"), "LARGE_BODY\n".repeat(1100));
      await prompt("first-task");
      await prompt("run-read");
      const n = requests.length;
      const events = await prompt(trigger, 2);
      assert.equal(requests.length, n + 2);
      assert.match(JSON.stringify(requests[n]), /LARGE_BODY/);
      assert.doesNotMatch(JSON.stringify(requests[n+1]), /LARGE_BODY/);
      assert.deepEqual(requests[n+1].filter(m => m.role === "tool").map(m => m.tool_call_id), ["read_1"]);
      if (trigger === "reject-again") assert.ok(events.some(f => f.method === "notify" && /停止自动重试/.test(f.message)));
      saved = (await command("get_state")).sessionFile;
      assert.match(await readFile(saved, "utf8"), /LARGE_BODY/);
    });
    await runPi(host, async ({ command, prompt, requests, waitFor, frames }) => {
      await prompt("inspect");
      assert.doesNotMatch(JSON.stringify(requests.at(-1)), /LARGE_BODY/);
      assert.match(JSON.stringify(requests.at(-1)), /first-task/);
      const at = frames.length;
      await prompt("/turnflow rescue new", 0);
      await waitFor(f => f.type === "agent_settled", at);
      assert.match(text(requests.at(-1).at(-1)), /first-task/);
      assert.doesNotMatch(JSON.stringify(requests.at(-1)), /LARGE_BODY/);
      assert.notEqual((await command("get_state")).sessionFile, saved);
    }, { flags: ["--session", saved] });
  });
}

test("RPC folds only outbound history, preserves tool pairs, and resets a session override", async t => {
  await runPi(await fixture(t), async ({ command, prompt, requests, workspace }) => {
    await writeFile(join(workspace, "proof.txt"), "PRIVATE_TOOL_BODY");
    for (const message of ["run-read", "third", "fourth", "run-read", "inspect"]) await prompt(message);
    const sent = requests.at(-1);
    assert.deepEqual(byRole(sent, "user"), ["run-read", "third", "fourth", "run-read", "inspect"]);
    assert.match(byRole(sent, "assistant")[0], /前 4 轮[\s\S]*read:ok/);
    assert.doesNotMatch(byRole(sent, "assistant")[0], /PRIVATE_TOOL_BODY/);
    assert.deepEqual(sent.flatMap(m => m.tool_calls?.map(c => c.id) ?? []), ["read_2"]);
    assert.deepEqual(sent.filter(m => m.role === "tool").map(m => m.tool_call_id), ["read_2"]);
    const { entries } = await command("get_entries");
    assert.equal(entries.some(e => e.type === "compaction"), false);
    assert.equal(entries.filter(e => e.message?.role === "assistant").length, 7);
    assert.equal(entries.filter(e => e.message?.role === "toolResult" && !e.message.isError).length, 2);
    await prompt("/turnflow off", 0);
    await prompt("unfolded");
    assert.equal(byRole(requests.at(-1), "assistant").length, 7);
    await command("new_session");
    const status = await prompt("/turnflow status", 0);
    assert.ok(status.some(f => f.method === "notify" && /启动参数.*上限 4/.test(f.message)));
  }, { flags: ["--turnflow", "turnflow-test:4:2"] });
});

test("RPC writes the selected Pi profile and reads it in a second workspace", async t => {
  const host = await fixture(t);
  await runPi(host, async ({ prompt }) => {
    await prompt("/turnflow global turnflow-test 4 2", 0);
    assert.deepEqual(JSON.parse(await readFile(join(host.agent, "turnflow.json"), "utf8")), {
      "turnflow-test": { max: 4, keep: 2 },
    });
  });
  await runPi(host, async ({ prompt, requests }) => {
    for (let i = 1; i <= 6; i++) await prompt(`step-${i}`);
    const replies = byRole(requests.at(-1), "assistant");
    assert.match(replies[0], /前 2 轮[\s\S]*done-step-1[\s\S]*done-step-2/);
    assert.deepEqual(replies.slice(1), ["done-step-3", "done-step-4", "done-step-5"]);
  });
});

test("RPC serializes slow compaction, continues once with the summary, preserves unrelated retries", async t => {
  await runPi(await fixture(t), async ({ command, prompt, requests }) => {
    await prompt("original goal");
    const before = await command("get_state");
    const ordinary = await prompt("other-error");
    assert.ok(!ordinary.some(f => f.type === "compaction_start"));
    const start = requests.length;
    const frames = await prompt("trigger-limit-with-a-retryable-message", 2);
    assert.equal(frames.filter(f => f.type === "compaction_start").length, 1);
    assert.equal(frames.filter(f => f.type === "compaction_end" && !f.aborted && f.result).length, 1);
    assert.equal(frames.filter(f => f.type === "auto_retry_start").length, 0);
    assert.equal(requests.length - start, 3, "one rejected request, one summary, one continuation");
    assert.match(text(requests[start+1].at(-1)), /^<conversation>/);
    assert.match(byRole(requests.at(-1), "user").join("\n"), /TURNFLOW_TEST_SUMMARY/);
    assert.equal((await command("get_state")).sessionId, before.sessionId);
    const { entries } = await command("get_entries");
    const summaries = entries.filter(e => e.type === "compaction");
    assert.equal(summaries.length, 1);
    assert.match(summaries[0].summary, /TURNFLOW_TEST_SUMMARY/);
    const retry = await prompt("retry");
    assert.ok(retry.some(f => f.type === "auto_retry_start"));
    assert.ok(retry.some(f => f.type === "message_end" && text(f.message) === "done-retry"));
  });
});

test("Pi's subagent example returns the failed task to the original parent without switching", async t => {
  const host = await fixture(t);
  await mkdir(join(host.agent, "agents"));
  await writeFile(join(host.agent, "agents", "scout.md"), "---\nname: scout\ndescription: local test\ntools: read\n---\n");
  const example = resolve(dirname(cli), "../../examples/extensions/subagent/index.ts");
  await runPi(host, async ({ prompt, requests, command }) => {
    const before = await command("get_state");
    const events = await prompt("delegate");
    const worker = events.find(f => f.type === "message_end" && f.message.role === "toolResult");
    assert.equal(worker?.message.details?.results?.[0]?.status, "failed");
    assert.match(text(worker.message), /scout.*接手/);
    assert.equal(requests.length, 3);
    assert.match(byRole(requests.at(-1), "tool")[0], /scout.*接手/);
    assert.equal((await command("get_state")).sessionId, before.sessionId);
  }, { flags: ["-e", example], tools: "read,subagent" });
});

test("RPC manual continue moves a successful conversation and sends the latest reply once", async t => {
  await runPi(await fixture(t), async ({ command, prompt, requests, frames, waitFor }) => {
    await prompt("first-task");
    const before = await command("get_state");
    const start = frames.length;
    await prompt("/turnflow continue", 0);
    await waitFor(f => f.type === "agent_settled", start);
    const after = await command("get_state");
    assert.notEqual(after.sessionId, before.sessionId);
    assert.equal(JSON.parse((await readFile(after.sessionFile, "utf8")).split("\n")[0]).parentSession, before.sessionFile);
    assert.equal(requests.length, 2);
    const sent = byRole(requests.at(-1), "user");
    assert.deepEqual(sent.slice(0, -1), ["first-task"]);
    assert.match(sent.at(-1), /done-first-task/);
  });
});

for (const trigger of ["cap", "persistent-cap", "model-cap", "double-cap"]) {
  test(`RPC links the original file and sends the active user history exactly once: ${trigger}`, async t => {
    await runPi(await fixture(t), async ({ command, prompt, requests }) => {
      await prompt("first-task");
      const before = await command("get_state");
      const events = await prompt(trigger, 2);
      const after = await command("get_state");
      assert.notEqual(before.sessionId, after.sessionId);
      assert.match(await readFile(before.sessionFile, "utf8"), /invalid_request_error/);
      const header = JSON.parse((await readFile(after.sessionFile, "utf8")).split("\n")[0]);
      assert.equal(header.parentSession, before.sessionFile);
      assert.equal(events.filter(f => f.type === "compaction_start").length, 0);
      assert.equal(requests.length, 3);
      const sent = byRole(requests.at(-1), "user");
      assert.deepEqual(sent.slice(0, -1), ["first-task", trigger]);
      assert.match(sent.at(-1), /请从中断处继续.*[\s\S]*done-first-task/);
      assert.doesNotMatch(JSON.stringify(requests.at(-1)), /invalid_request_error|_resume/);
      if (trigger === "double-cap") {
        assert.ok(events.some(f => f.method === "notify" && /停止自动续接/.test(f.message)));
      } else {
        await prompt("inspect");
        assert.deepEqual(byRole(requests.at(-1), "assistant"), ["RESUMED"]);
        assert.equal(byRole(requests.at(-1), "user").filter(m => m === "first-task").length, 1);
      }
    });
  });
}
