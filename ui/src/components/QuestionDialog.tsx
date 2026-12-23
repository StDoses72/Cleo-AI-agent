import { t as tr } from "../../electron/i18n.mjs";
import { useEffect, useRef } from "react";
import { ChevronLeft, ChevronRight, MessageCircleQuestion, X } from "lucide-react";
import type { useQuestions } from "../useQuestions";

/** One prompt at a time. The agent receives one complete set of answers on final submission. */
export function QuestionDialog({ questions }: { questions: ReturnType<ReturnType<typeof useQuestions>["forThread"]> }) {
  const card = useRef<HTMLElement>(null);
  const navigating = useRef(false);
  const { current: request, question, value, step, last, change } = questions;
  useEffect(() => {
    navigating.current = false;
    if (!questions.open || card.current?.closest('[data-pane-focus="false"]')) return;
    const body = card.current?.querySelector<HTMLElement>(".question-card-body");
    const field = body?.querySelector<HTMLElement>("input:checked") ?? body?.querySelector<HTMLElement>("input, textarea");
    field?.focus({ preventScroll: true });
  }, [questions.open, request?.threadId, request?.id, step]);
  if (!request || !question) return null;
  if (!questions.open) {
    return (
      <div className="question-banner" role="status">
        <MessageCircleQuestion size={15} /><span>{tr("questiondialog.the_agent_is_waiting_for_your_answer")}</span>
        <button onClick={questions.reopen}>{tr("questiondialog.answer_question")}</button>
      </div>
    );
  }
  const count = request.questions.length;
  const setText = (text: string) => change({
    selected: !question.multiple && text.trim() ? [] : value.selected, text,
  });
  const placeholder = question.options.length ? tr("questiondialog.custom_answer_optional") : tr("questiondialog.your_answer");
  return (
    <section ref={card} className="question-dialog question-card" role="dialog" aria-modal="false" aria-label={tr("questiondialog.agent_question")}
      onPointerDown={() => { navigating.current = false; }}
      onKeyDown={event => {
        // Let arrow keys browse a radio group without immediately leaving the question.
        navigating.current = event.key.startsWith("Arrow");
        if (!event.ctrlKey && !event.metaKey) event.stopPropagation();
        if ((event.key === "Enter" || event.key === "Escape") && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) {
          event.preventDefault();
          return;
        }
        if (event.key === "Escape") { event.preventDefault(); questions.collapse(); }
        if (event.key === "Enter" && event.target instanceof HTMLTextAreaElement && !event.shiftKey) {
          event.preventDefault();
          if (!event.repeat) void questions.submit();
        }
      }}>
      <form onSubmit={event => { event.preventDefault(); void questions.submit(); }}>
        <header>
          <MessageCircleQuestion size={15} />
          <h2>{question.header || tr("questiondialog.agent_question")}</h2>
          {count > 1 && <span className="question-progress" aria-live="polite">{step + 1} / {count}</span>}
          <button type="button" aria-label={tr("questiondialog.collapse_question")} onClick={questions.collapse}><X size={16} /></button>
        </header>
        <div className="question-card-body" key={JSON.stringify([request.threadId, request.id, step])}>
          <fieldset disabled={questions.busy}>
            <legend className="question-text">{question.question}</legend>
            {question.options.map(option => <label className="question-option" key={option.label}>
              <input type={question.multiple ? "checkbox" : "radio"} name={question.id} value={option.label}
                checked={value.selected.includes(option.label)} onChange={event => {
                  if (question.multiple) {
                    const selected = event.target.checked ? [...value.selected, option.label] : value.selected.filter(v => v !== option.label);
                    change({ ...value, selected });
                  } else {
                    change({ selected: [option.label], text: "" }, !navigating.current);
                  }
                }} />
              <span><strong>{option.label}</strong>{option.description && <small>{option.description}</small>}</span>
            </label>)}
            <div className="question-custom">
              {question.secret
                ? <input type="password" autoComplete="off" aria-label={placeholder} placeholder={placeholder}
                    value={value.text} onChange={e => setText(e.target.value)} maxLength={16000} />
                : <textarea aria-label={placeholder} placeholder={placeholder} rows={question.options.length ? 1 : 2}
                    value={value.text} onChange={e => setText(e.target.value)} maxLength={16000} />}
            </div>
          </fieldset>
        </div>
        {questions.error && <p role="alert" className="question-error">{questions.error}</p>}
        <footer>
          {step > 0 && <button type="button" className="question-previous" disabled={questions.busy} onClick={questions.previous}>
            <ChevronLeft size={14} />{tr("questiondialog.previous")}
          </button>}
          <button type="button" onClick={questions.collapse}>{tr("questiondialog.answer_later")}</button>
          <button type="submit" disabled={questions.busy || !questions.answered}>
            {questions.busy ? tr("questiondialog.submitting") : last ? tr("questiondialog.submit_answer")
              : <>{tr("questiondialog.next")}<ChevronRight size={14} /></>}
          </button>
        </footer>
      </form>
    </section>
  );
}
