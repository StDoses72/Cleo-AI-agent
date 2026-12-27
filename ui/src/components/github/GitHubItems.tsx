import { t as tr } from "../../../electron/i18n.mjs";
import {
  Check,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleSlash,
  CircleX,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  LoaderCircle,
  MessageSquare,
  SquarePen,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { GitHubIssue, GitHubLabel, GitHubLinkedPullRequest, GitHubPullRequest, PullRequestState } from "../../github-types";
import { ago } from "../workflows/workflow-labels";
import type { PullSection } from "./github-model";

export type Item = GitHubPullRequest | GitHubIssue;
/** The task started from an issue: its conversation's title and how it stands now, in the words the sidebar uses for it. */
export interface IssueTask { title: string; tone: "running" | "attention" | "idle"; label: string }
/** The task in a conversation; null once the conversation no longer exists. */
export type TaskLookup = (threadId: string) => IssueTask | null;

export const isPull = (item: Item): item is GitHubPullRequest => "branch" in item;

export const sectionLabel = (section: PullSection) => ({
  review: tr("github.section_review"), action: tr("github.section_action"), ready: tr("github.section_ready"),
  waiting: tr("github.section_waiting"), draft: tr("review.pull_request_draft"), other: tr("github.section_other"),
})[section];

/** The mark for a pull request's state: its shape and label say it, the colour only repeats it. */
export function pullMark(state: PullRequestState, draft: boolean) {
  if (state === "merged") return { icon: GitMerge, tone: "merged", label: tr("review.pull_request_merged") };
  if (state === "closed") return { icon: GitPullRequestClosed, tone: "closed", label: tr("review.pull_request_closed") };
  return draft ? { icon: GitPullRequestDraft, tone: "draft", label: tr("review.pull_request_draft") }
    : { icon: GitPullRequest, tone: "open", label: tr("review.pull_request_open") };
}

function stateMark(item: Item) {
  if (isPull(item)) return pullMark(item.state, item.draft);
  return item.state === "open" ? { icon: CircleDot, tone: "open", label: tr("review.pull_request_open") }
    : item.closedAs === "not_planned" ? { icon: CircleSlash, tone: "draft", label: tr("github.not_planned") }
    : item.closedAs === "duplicate" ? { icon: CircleSlash, tone: "draft", label: tr("github.duplicate") }
    : { icon: CircleCheck, tone: "merged", label: tr("review.pull_request_closed") };
}

/** One line for a set of checks, worst news first; null where none ran. */
function checksMark(checks: GitHubPullRequest["checks"]) {
  if (checks.failed) return { icon: CircleX, tone: "closed", label: tr("review.checks_failed", { p0: checks.failed }) };
  if (checks.pending) return { icon: CircleDashed, tone: "pending", label: tr("review.checks_pending", { p0: checks.pending }) };
  if (checks.passed) return { icon: Check, tone: "open", label: tr("review.checks_passed", { p0: checks.passed }) };
  return null;
}

function reviewLabel(review: GitHubPullRequest["review"]) {
  return review === "approved" ? tr("github.approved") : review === "changes_requested" ? tr("github.changes_requested")
    : review === "review_required" ? tr("github.review_required") : "";
}

function Labels({ labels, limit = labels.length }: { labels: GitHubLabel[]; limit?: number }) {
  return <>
    {labels.slice(0, limit).map((label) => (
      <span className="github-label" key={label.name}><i style={{ background: `#${label.color}` }} aria-hidden="true" />{label.name}</span>
    ))}
    {labels.length > limit ? <span className="github-label">+{labels.length - limit}</span> : null}
  </>;
}

/** A pull request that closes an issue, as it shows on the issue: its number, state and checks. */
function PullChip({ pull }: { pull: GitHubLinkedPullRequest }) {
  const mark = pullMark(pull.state, pull.draft);
  const checks = pull.state === "open" ? checksMark(pull.checks) : null;
  return (
    <span className="github-chip" title={`${pull.title} · ${mark.label}${checks ? ` · ${checks.label}` : ""}`}>
      <span className={`github-state ${mark.tone}`}><mark.icon size={13} aria-label={mark.label} /></span>#{pull.number}
      {checks ? <span className={`github-state ${checks.tone}`}><checks.icon size={12} aria-label={checks.label} /></span> : null}
    </span>
  );
}

/** The task started from an issue: its conversation's title and, while something is happening in it, how it stands. */
function TaskChip({ task }: { task: IssueTask }) {
  return (
    <span className={`github-chip task ${task.tone}`} title={[task.title, task.label].filter(Boolean).join(" · ")}>
      {task.tone === "running" ? <LoaderCircle className="spin" size={12} aria-hidden="true" /> : <SquarePen size={12} aria-hidden="true" />}
      <span>{task.title}</span>
      {task.label ? <small>{task.label}</small> : null}
    </span>
  );
}

/** The task an issue's conversation holds, while that conversation exists. */
export const issueTask = (issue: GitHubIssue, taskOf: TaskLookup) => issue.taskThreadId ? taskOf(issue.taskThreadId) : null;

/** What has been started for an issue: its task and the pull requests that close it. */
function IssueLinks({ issue, taskOf }: { issue: GitHubIssue; taskOf: TaskLookup }) {
  const task = issueTask(issue, taskOf);
  if (!task && !issue.pullRequests.length) return null;
  return (
    <span className="github-links">
      {task ? <TaskChip task={task} /> : null}
      {issue.pullRequests.map((pull) => <PullChip key={pull.number} pull={pull} />)}
    </span>
  );
}

interface RowProps {
  item: Item;
  active: boolean;
  taskOf: TaskLookup;
  onSelect: () => void;
}

export function Row({ item, active, taskOf, onSelect }: RowProps) {
  const mark = stateMark(item);
  const checks = isPull(item) ? checksMark(item.checks) : null;
  const review = isPull(item) && item.state === "open" ? reviewLabel(item.review) : "";
  return (
    <li>
      <button className={`github-row ${active ? "active" : ""}`} type="button" aria-pressed={active} data-testid="github-row" onClick={onSelect}>
        <span className={`github-state ${mark.tone}`} title={mark.label}><mark.icon size={16} aria-label={mark.label} /></span>
        <span className="github-row-main">
          <strong>{item.title}</strong>
          <span className="github-row-meta">
            <span>#{item.number}</span><span>{item.author}</span>
            {isPull(item) ? <code>{item.branch}</code> : null}
            {isPull(item) ? item.closes.map((number) => <span className="github-closes" key={number} title={tr("github.closes_value", { p0: number })}><CircleDot size={11} aria-hidden="true" />#{number}</span>) : null}
            <Labels labels={item.labels} />
          </span>
        </span>
        <span className="github-row-side">
          {isPull(item) ? null : <IssueLinks issue={item} taskOf={taskOf} />}
          {review ? <span className="github-review">{review}</span> : null}
          {checks ? <span className={`github-state ${checks.tone}`} title={checks.label}><checks.icon size={14} aria-label={checks.label} /></span> : null}
          {item.comments ? <span className="github-comments"><MessageSquare size={13} aria-hidden="true" />{item.comments}</span> : null}
          <time dateTime={item.updatedAt}>{ago(Date.parse(item.updatedAt))}</time>
        </span>
      </button>
    </li>
  );
}

/** Purpose: One list under several headings. A heading names its group and counts it, and stays in
 * view while its rows scroll; a group with nothing in it is left out. */
export function GroupedList<K extends string>({ groups, label, selected, taskOf, onSelect }: {
  groups: { key: K; items: Item[] }[];
  label: (key: K) => string;
  selected: number | null;
  taskOf: TaskLookup;
  onSelect: (number: number) => void;
}) {
  return <>
    {groups.filter((group) => group.items.length).map((group) => (
      <section className="github-group" key={group.key} data-testid="github-group" data-group={group.key} aria-label={label(group.key)}>
        <h4>{label(group.key)}<small>{group.items.length}</small></h4>
        <ul>{group.items.map((item) => <Row key={item.number} item={item} active={item.number === selected} taskOf={taskOf} onSelect={() => onSelect(item.number)} />)}</ul>
      </section>
    ))}
  </>;
}

interface DetailProps {
  item: Item;
  taskOf: TaskLookup;
  onStartTask: () => void;
  /** Open the conversation of the task behind an issue. */
  onOpenTask: (threadId: string) => void;
  /** Show another item of the same repository: the pull request closing an issue, or the issue a pull request closes. */
  onShowPull: (pull: GitHubLinkedPullRequest) => void;
  onShowIssue: (number: number) => void;
}

/** Purpose: One item's details, as a pane beside the list. It carries no control to put itself away:
 * the window's toolbar shows and hides it. */
export function Detail({ item, taskOf, onStartTask, onOpenTask, onShowPull, onShowIssue }: DetailProps) {
  const mark = stateMark(item);
  const pull = isPull(item) ? item : null;
  const issue = isPull(item) ? null : item;
  const checks = pull ? [
    pull.checks.failed ? tr("review.checks_failed", { p0: pull.checks.failed }) : "",
    pull.checks.pending ? tr("review.checks_pending", { p0: pull.checks.pending }) : "",
    pull.checks.passed ? tr("review.checks_passed", { p0: pull.checks.passed }) : "",
  ].filter(Boolean).join(" · ") : "";
  const people = pull ? pull.reviewers : issue!.assignees;
  const task = issue ? issueTask(issue, taskOf) : null;
  const threadId = issue?.taskThreadId ?? "";
  return (
    <aside className="github-detail" data-testid="github-detail" aria-label={`#${item.number} ${item.title}`}>
      <header>
        <span className={`github-badge ${mark.tone}`}><mark.icon size={13} aria-hidden="true" />{mark.label}</span>
        <span className="github-number">#{item.number}</span>
      </header>
      <div className="github-detail-scroll">
        <h3>{item.title}</h3>
        <dl>
          {task ? <div><dt>{tr("computerpanel.task")}</dt><dd>
            <button className="github-link-button" type="button" data-testid="github-open-task" onClick={() => onOpenTask(threadId)}><TaskChip task={task} /></button></dd></div> : null}
          {issue?.pullRequests.length ? <div><dt>Pull request</dt><dd>{issue.pullRequests.map((linked) => (
            <button className="github-link-button" type="button" key={linked.number} data-testid="github-linked-pull" onClick={() => onShowPull(linked)}><PullChip pull={linked} /></button>
          ))}</dd></div> : null}
          {pull?.closes.length ? <div><dt>Issue</dt><dd>{pull.closes.map((number) => (
            <button className="github-link-button" type="button" key={number} data-testid="github-linked-issue" onClick={() => onShowIssue(number)}>
              <span className="github-chip"><CircleDot size={12} aria-hidden="true" />#{number}</span></button>
          ))}</dd></div> : null}
          <div><dt>{tr("github.author")}</dt><dd>{item.author}</dd></div>
          {pull ? <div><dt>{tr("github.branch")}</dt><dd><code>{pull.branch}</code><ChevronRight size={12} aria-label="→" /><code>{pull.base}</code></dd></div> : null}
          {pull ? <div><dt>{tr("github.changes")}</dt><dd>
            <span className="github-diff"><span>+{pull.additions}</span><span>−{pull.deletions}</span></span>
            {tr("github.files_value", { p0: pull.changedFiles })}</dd></div> : null}
          {checks ? <div><dt>{tr("github.checks")}</dt><dd>{checks}</dd></div> : null}
          {pull?.review ? <div><dt>{tr("github.review")}</dt><dd>{reviewLabel(pull.review)}</dd></div> : null}
          {people.length ? <div><dt>{pull ? tr("github.reviewers") : tr("github.assignees")}</dt><dd>{people.join(", ")}</dd></div> : null}
          <div><dt>{tr("github.updated")}</dt><dd><time dateTime={item.updatedAt}>{ago(Date.parse(item.updatedAt))}</time></dd></div>
          {item.labels.length ? <div><dt>{tr("github.labels")}</dt><dd className="github-detail-labels"><Labels labels={item.labels} /></dd></div> : null}
        </dl>
        {item.body.trim() ? <Body text={item.body} /> : null}
      </div>
      <footer>
        {/* An issue that already has a task leads with it; starting another stays possible. */}
        {task ? <button className="settings-primary" type="button" onClick={() => onOpenTask(threadId)}>{tr("github.open_task")}</button> : null}
        <button className={task ? "settings-action" : "settings-primary"} type="button" data-testid="github-start-task" onClick={onStartTask}>{tr("app.new_task")}</button>
        <a className="settings-action github-link" href={item.url} target="_blank" rel="noreferrer"><ExternalLink size={14} />{tr("github.open_on_github")}</a>
      </footer>
    </aside>
  );
}

/** An item's description, which GitHub keeps as Markdown. It is someone else's text: its HTML is left
 * out, its pictures show as their captions, and its links open outside the app. */
function Body({ text }: { text: string }) {
  return (
    <div className="github-detail-body">
      <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{
        a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>,
        img: ({ alt }) => alt ? <em>{alt}</em> : null,
      }}>{text.trim()}</ReactMarkdown>
    </div>
  );
}
