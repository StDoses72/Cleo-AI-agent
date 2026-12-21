// One turn or catalog per subprocess. Keep model credentials inside OpenCode.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const lines = createInterface({input: process.stdin});
const input = lines[Symbol.asyncIterator]();
const send = data => process.stdout.write(JSON.stringify(data) + "\n");
let host, sessionID;
let interrupted = false;
lines.on("close", () => { interrupted = true; });

async function models(location, plans) {
  const catalog = new Set();
  const disabled = new Set();
  for (const {info} of await host.config.get({location})) {
    for (const id of plans) {
      const provider = info?.providers?.[id];
      if (provider?.activation === "disabled") disabled.add(id);
      for (const model of Object.keys(provider?.models ?? {})) catalog.add(id + "/" + model);
    }
  }
  for (const model of (await host.model.list({location, types: ["chat"]})).data) {
    if (plans.includes(model.providerID)) catalog.add(model.providerID + "/" + model.id);
  }
  return [...catalog].filter(key => !disabled.has(key.split("/")[0]));
}

// Each turn gets a new embedded host. Keep the desktop client key and delegation
// binding local to it, including on resume. Never edit the user's OpenCode config.
async function attachTools(location, servers) {
  const names = Object.keys(servers);
  if (!names.length) return;
  for (const server of names) {
    const {command, args} = servers[server];
    await host.experimental.mcp.add({
      location, server,
      config: {type: "local", command: [command, ...args], pool: false, codemode: false},
    });
  }
  // add() can resolve before tools/list. Sending immediately loses the first
  // turn's tools, particularly when starting the packaged Python runtime.
  const deadline = Date.now() + 30000;
  while (!interrupted && Date.now() < deadline) {
    const {data} = await host.mcp.list({location});
    const states = names.map(name => data.find(s => s.name === name)?.status.status);
    if (states.every(state => state === "connected")) return;
    if (states.some(state => state && state !== "pending" && state !== "connected")) break;
    await sleep(100);
  }
  throw Error("Cleo MCP startup failed");
}

async function run(req) {
  const { OpenCode, Session } = await import(process.argv[2]);
  // A new SDK host recovers unfinished tools in its store. Keep concurrent
  // workers out of their parent's store, including during a foreground Swarm.
  const id = req.session ?? Session.ID.create();
  if (!/^ses_[a-zA-Z0-9]+$/.test(id)) throw Error("Invalid OpenCode session");
  const file = join(dirname(req.db), id + ".db");
  // Existing sessions without a dedicated file still live in glm.db.
  const db = req.type === "models" || (req.session && !existsSync(file)) ? req.db : file;
  const location = {directory: process.cwd()};
  host = await OpenCode.create({
    database: {path: db},
    models: {fetch: false, snapshot: true},
    config: {project: false, file: process.env.OPENCODE_CONFIG},
  });
  if (req.type === "models") return {models: await models(location, req.plans)};
  const [providerID, ...parts] = req.model.split("/");
  const model = {providerID, id: parts.join("/")};
  if (!req.plans.includes(providerID) || !model.id) throw Error("Invalid GLM model");
  await attachTools(location, req.servers ?? {});
  const sessions = host.sessions;
  const permissions = [{action: "*", resource: "*", effect: "ask"}];
  const current = req.session ? await sessions.get({sessionID: req.session})
    : await sessions.create({id, location, model, permissions, title: "Cleo · GLM"});
  sessionID = current.id;
  if (req.session) {
    if (sessionID !== req.session || !req.plans.includes(current.model?.providerID)
        || current.location.directory !== location.directory)
      throw Error("Unexpected OpenCode session");
    if (current.model.id !== model.id || current.model.providerID !== providerID)
      await sessions.switchModel({sessionID, model});
  }
  send({type: "session", id: sessionID});
  const previous = new Set((await sessions.context({sessionID})).map(m => m.id));
  const tools = new Set();
  const results = new Set();
  if (interrupted) throw Error("Closed");
  await sessions.prompt({sessionID, text: req.text});
  let idleSince;
  while (!interrupted) {
    const active = (await sessions.active())[sessionID];
    // Avoid transferring the entire conversation on every poll during generation.
    const pending = (await host.permission.request.list({location})).data
      .filter(p => p.sessionID === sessionID);
    const messages = active && !pending.length ? []
      : (await sessions.context({sessionID})).filter(m => !previous.has(m.id));
    for (const message of messages.filter(m => m.type === "assistant")) {
      for (const part of message.content) {
        if (part.type === "tool" && !tools.has(part.id)) {
          send({type: "tool", name: part.name, id: part.id});
          tools.add(part.id);
        }
        if (part.type === "tool" && part.time.completed && !results.has(part.id)) {
          send({type: "tool_result", id: part.id, status: part.state.status});
          results.add(part.id);
        }
      }
    }
    if (active) idleSince = undefined;
    else {
      idleSince ??= Date.now();
      if (Date.now() - idleSince > 10000) throw Error("No terminal reply");
      const last = messages.findLast(m => m.type === "assistant");
      if (last?.error?.type === "aborted") return {type: "interrupted"};
      if (last?.error || last?.finish === "error") throw Error("GLM turn failed");
      if (last?.time.completed && last.finish !== "tool-calls") {
        const text = last.content.filter(p => p.type === "text").map(p => p.text).join("");
        if (!text) throw Error("Empty GLM reply");
        return {text};
      }
      if ((await sessions.get({sessionID})).outcome === "failed") throw Error("Turn failed");
    }
    for (const p of (await host.permission.request.list({location})).data) {
      if (p.sessionID !== sessionID) continue;
      send({type: "permission", action: p.action, resources: p.resources});
      const answer = await input.next();
      const decision = !answer.done && JSON.parse(answer.value).allow ? "once" : "reject";
      await host.permission.reply({sessionID, requestID: p.id, decision});
    }
    for (const form of await sessions.form.list({sessionID})) {
      await sessions.form.cancel({sessionID, formID: form.id});
    }
    await sleep(180);
  }
  await sessions.interrupt({sessionID});
  throw Error("Closed");
}

try {
  const request = JSON.parse((await input.next()).value);
  const result = await run(request);
  send({type: "result", ...result});
} catch {
  send({type: "error"});
} finally {
  lines.close();
  await host?.close();
}
