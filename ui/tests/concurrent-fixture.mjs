export async function installConcurrentRuns(page) {
  await page.evaluate(async () => {
    const { cleoClient } = await import("/src/services/cleoClient.ts");
    const snapshot = await cleoClient.loadWorkspace();
    const rows = new Map(snapshot.threads.map(thread => [thread.id, [...thread.items]]));
    const active = new Map();
    const pendingQuestions = new Map();
    window.runs = active; window.cancelledRuns = []; window.decisions = []; window.historyLoads = [];
    window.answers = []; window.answerWaiters = new Map();
    const pageOf = id => {
      const items = rows.get(id).map((item, order) => ({ ...item, order, cursor: String(order) }));
      return { items, before: "0", after: String(items.length - 1), total: items.length, hasBefore: false, hasAfter: false, revision: String(items.length) };
    };
    cleoClient.loadTimeline = async id => { window.historyLoads.push(id); return pageOf(id); };
    cleoClient.loadThread = async id => {
      const { items, ...history } = pageOf(id);
      const loaded = { ...snapshot.threads.find(t => t.id === id), items, history, status: active.has(id) ? "running" : "completed" };
      if (window.deferThread === id) {
        window.deferThread = null;
        await new Promise(resolve => { window.releaseThreadRead = resolve; });
      }
      return loaded;
    };
    cleoClient.streamTurn = async function* (id, prompt, _attachments, runId) {
      const queue = []; let wake; let finished = false;
      const emit = event => {
        if (event.type === "upsert-item" || event.type === "turn-started") {
          const stored = rows.get(id);
          const index = stored.findIndex(item => item.id === event.item.id);
          const order = index < 0 ? stored.length : index;
          event.item = { ...event.item, order, cursor: String(order), turnId: runId };
          if (index < 0) stored.push(event.item); else stored[index] = event.item;
        }
        queue.push(event); wake?.(); wake = null;
      };
      const run = { runId, emit, finish: () => { finished = true; wake?.(); } };
      active.set(id, run);
      emit({ type: "turn-started", item: { id: `${id}:${runId}`, type: "message", role: "user", content: prompt, time: "" } });
      try {
        while (!finished || queue.length) {
          if (!queue.length) await new Promise(resolve => { wake = resolve; });
          while (queue.length) yield queue.shift();
        }
      } finally { if (active.get(id) === run) active.delete(id); }
    };
    cleoClient.cancelRun = async (id, runId) => {
      window.cancelledRuns.push({ id, runId });
      const run = active.get(id);
      if (run?.runId === runId) { run.emit({ type: "error", message: "cancelled" }); run.finish(); }
    };
    cleoClient.resolveApproval = async (threadId, approvalId, decision) => {
      window.decisions.push({ threadId, approvalId, decision });
      active.get(threadId).emit({ type: "approval-resolved", response: { id: approvalId, decision } });
    };
    cleoClient.getPendingQuestions = async id => pendingQuestions.has(id) ? [pendingQuestions.get(id)] : [];
    cleoClient.resolveQuestion = async (threadId, questionId, answers) => {
      window.answers.push({ threadId, questionId, answers });
      await new Promise(resolve => window.answerWaiters.set(threadId, resolve));
      const request = { ...pendingQuestions.get(threadId), status: "answered", answers };
      pendingQuestions.delete(threadId);
      active.get(threadId).emit({ type: "question-resolved", request });
    };
    window.askQuestion = id => {
      const request = { id: "same-question-id", threadId: id, provider: "codex", status: "pending",
        questions: [{ id: "detail", header: "补充", question: `Question for ${id}`, multiple: false, options: [] }] };
      pendingQuestions.set(id, request);
      active.get(id).emit({ type: "question-request", request });
    };
    window.askApproval = id => active.get(id).emit({ type: "approval-request", request: {
      id: "same-provider-request", threadId: id, kind: "command", method: "test", turnId: active.get(id).runId,
      itemId: "tool", command: `command for ${id}`, reason: "test permission", cwd: "fixture",
      availableDecisions: ["accept", "decline", "cancel"], commandActions: [], permissions: null, grantRoot: null, startedAtMs: 0,
    } });
  });
}
