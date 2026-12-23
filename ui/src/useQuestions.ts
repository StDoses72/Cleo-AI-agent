import { t as tr } from "../electron/i18n.mjs";
import { useEffect, useRef, useState } from "react";
import { placeLiveItem } from "./timeline-cache";
import { requestKey } from "./request-key";
import { cleoClient } from "./services/cleoClient";
import type { QuestionRequest, Thread } from "./types";

export type QuestionDraft = Record<string, { selected: string[]; text: string }>;
type Draft = { step: number; values: QuestionDraft };

export function useQuestions(visible: (Thread | null)[], update: (id: string, fn: (t: Thread) => Thread) => void) {
  const [requests, setRequests] = useState<QuestionRequest[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string[]>([]);
  const sending = useRef(new Set<string>());
  const revision = useRef(new Map<string, number>());
  const bump = (id: string) => revision.current.set(id, (revision.current.get(id) ?? 0) + 1);
  const owners = useRef(new Map<string, string>());
  const restore = (threadId: string, pending: QuestionRequest[], expected: number | undefined) => {
    if (revision.current.get(threadId) !== expected) return;
    for (const request of pending) owners.current.set(requestKey(threadId, request.id), threadId);
    setRequests(current => [...current.filter(request => request.threadId !== threadId), ...pending]);
  };

  useEffect(() => {
    let active = true;
    for (const thread of visible) {
      if (!thread) continue;
      const version = revision.current.get(thread.id);
      void cleoClient.getPendingQuestions(thread.id).then(pending => {
        if (active) restore(thread.id, pending, version);
      }).catch(() => {
        if (active && version === revision.current.get(thread.id)) setRequests(current => current.map(q => q.threadId === thread.id ? { ...q, status: "unavailable" } : q));
      });
    }
    return () => { active = false; };
  }, [visible[0]?.id, visible[1]?.id]);

  const receive = (request: QuestionRequest, turnId?: string, showInTimeline = true) => {
    bump(request.threadId);
    owners.current.set(requestKey(request.threadId, request.id), request.threadId);
    setRequests(current => [...current.filter(q => q.threadId !== request.threadId || q.id !== request.id), request]);
    if (showInTimeline) update(request.threadId, current => ({ ...current, items: placeLiveItem(current.items, {
      id: request.id, type: "question", request, turnId, cursor: request.cursor, order: request.order, epoch: request.epoch,
    }, true, request.id, current.history?.epoch) }));
  };
  const resolve = (threadId: string, value: Pick<QuestionRequest, "id" | "status" | "answers">) => {
    bump(threadId);
    setRequests(current => current.filter(q => q.threadId !== threadId || q.id !== value.id));
    update(threadId, current => ({ ...current, items: current.items.map(item => item.type === "question" && item.id === value.id ? { ...item, request: { ...item.request, ...value } } : item) }));
    setDrafts(current => { const next = { ...current }; delete next[requestKey(threadId, value.id)]; return next; });
    setCollapsed(current => { const next = { ...current }; delete next[requestKey(threadId, value.id)]; return next; });
    setErrors(current => { const next = { ...current }; delete next[requestKey(threadId, value.id)]; return next; });
    owners.current.delete(requestKey(threadId, value.id));
  };
  const finish = (threadId: string) => {
    bump(threadId);
    setRequests(current => current.filter(q => q.threadId !== threadId));
    update(threadId, current => ({ ...current, items: current.items.map(item => item.type === "question" && item.request.status === "pending" ? { ...item, request: { ...item.request, status: "unavailable" } } : item) }));
    const ids = [...owners.current].filter(([, owner]) => owner === threadId).map(([id]) => id);
    setDrafts(current => Object.fromEntries(Object.entries(current).filter(([id]) => !ids.includes(id))));
    setCollapsed(current => Object.fromEntries(Object.entries(current).filter(([id]) => !ids.includes(id))));
    setErrors(current => Object.fromEntries(Object.entries(current).filter(([id]) => !ids.includes(id))));
    for (const id of ids) owners.current.delete(id);
  };
  const forThread = (thread: Thread | null) => {
    const current = requests.find(q => q.threadId === thread?.id && q.status === "pending") ?? null;
    const key = current ? requestKey(current.threadId, current.id) : "";
    const { step, values: draft } = drafts[key] ?? { step: 0, values: {} };
    const question = current?.questions[step];
    const value = question && Object.hasOwn(draft, question.id)
      ? draft[question.id] : { selected: [], text: "" };
    const answered = Boolean(value.selected.length || value.text.trim());
    const last = step + 1 === current?.questions.length;
    const edit = (values: QuestionDraft, page: number) => {
      if (!current || sending.current.has(key) || !current.questions[page]) return;
      setDrafts(d => ({ ...d, [key]: { step: page, values } }));
      if (errors[key]) setErrors(e => ({ ...e, [key]: "" }));
    };
    const submit = async () => {
      const request = current;
      if (!request || !answered || sending.current.has(key)) return;
      if (!last) {
        edit(draft, step + 1);
        return;
      }
      const answers = Object.fromEntries(request.questions.map(q => {
        const value = draft[q.id] ?? { selected: [], text: "" };
        const text = value.text.trim();
        return [q.id, q.multiple ? [...value.selected, ...(text ? [text] : [])] : text ? [text] : value.selected];
      }));
      if (Object.values(answers).some(values => !values.length)) {
        setErrors(errors => ({ ...errors, [key]: tr("usequestions.answer_every_question_before_submitting") })); return;
      }
      sending.current.add(key); setBusy(current => [...current, key]);
      setErrors(errors => ({ ...errors, [key]: "" }));
      try {
        await cleoClient.resolveQuestion(request.threadId, request.id, answers);
        const visible = { ...answers };
        for (const q of request.questions) if (q.secret) visible[q.id] = [tr("conversation.hidden")];
        resolve(request.threadId, { id: request.id, status: "answered", answers: visible });
      } catch (failure) {
        setErrors(errors => ({ ...errors, [key]: failure instanceof Error ? failure.message : tr("usequestions.submission_failed_you_can_retry") }));
      } finally { sending.current.delete(key); setBusy(current => current.filter(value => value !== key)); }
    };
    return { current, submit,
      open: Boolean(current && !collapsed[key]), busy: busy.includes(key),
      error: current ? errors[key] : undefined,
      question, value, step, last, answered,
      previous: () => edit(draft, step - 1),
      change: (next: QuestionDraft[string], advance = false) => {
        if (question) edit({ ...draft, [question.id]: next }, advance && !last ? step + 1 : step);
      },
      collapse: () => { if (current) setCollapsed(c => ({ ...c, [key]: true })); },
      reopen: () => { if (current) setCollapsed(c => ({ ...c, [key]: false })); },
    };
  };
  return { forThread, pending: requests.filter(q => q.status === "pending"), receive, resolve, finish, restore,
    version: (threadId: string) => revision.current.get(threadId) };
}
