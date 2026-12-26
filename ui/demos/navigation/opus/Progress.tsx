import { Ban, ChevronUp, CircleAlert, CircleCheck, CircleDashed, LoaderCircle, Square } from "lucide-react";
import { useId, useState } from "react";
import type { SwarmRun, SwarmTask } from "../../../src/types";
import "./style.css";

type Status = SwarmTask["status"];
const icons = { queued: CircleDashed, running: LoaderCircle, completed: CircleCheck, failed: CircleAlert, blocked: Ban, cancelled: Ban };
const labels: Record<Status, string> = { queued: "排队", running: "进行中", completed: "完成", failed: "失败", blocked: "受阻", cancelled: "已取消" };
// The rows that need eyes come first; the finished ones sink.
const order: Record<Status, number> = { running: 0, failed: 1, blocked: 2, queued: 3, cancelled: 4, completed: 5 };

/** One line that says what the subtasks are doing now, above the composer. */
function sentence(run?: SwarmRun) {
  if (!run) return { tone: "loading", text: "正在载入子任务…" };
  const of = (s: Status) => run.tasks.filter(task => task.status === s);
  const running = of("running"), failed = of("failed").length + of("blocked").length;
  const total = run.tasks.length, done = of("completed").length;
  if (!total) return { tone: "loading", text: "正在拆分子任务…" };
  if (running.length) {
    const more = running.length > 1 ? ` 等 ${running.length} 项` : "";
    return { tone: failed ? "warn" : "running", text: `正在处理「${running[0].part}」${more}`, failed };
  }
  if (done === total) return { tone: "done", text: "子任务已全部完成" };
  if (failed) return { tone: "warn", text: `${failed} 项子任务未能完成`, failed };
  if (of("queued").length) return { tone: "running", text: "子任务排队中，即将开始" };
  return { tone: "idle", text: "子任务已停止" };
}

export function Progress({ run, onShow, onStop }: { run?: SwarmRun; onShow: () => void; onStop?: () => void }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const tasks = run?.tasks ?? [];
  const done = tasks.filter(task => task.status === "completed").length;
  const line = sentence(run);
  const Lead = line.tone === "done" ? CircleCheck : line.tone === "warn" ? CircleAlert : line.tone === "idle" ? Ban : LoaderCircle;
  const spinning = line.tone === "running" || line.tone === "loading";
  const rows = tasks.map((task, index) => ({ task, index })).sort((a, b) => order[a.task.status] - order[b.task.status] || a.index - b.index);
  const expanded = open && tasks.length > 0;

  return (
    <section className="opus-swarm" data-tone={line.tone} data-open={expanded} aria-label="子任务进度">
      {expanded && <ol className="opus-swarm-list" id={listId}>
        {rows.map(({ task }) => {
          const Icon = icons[task.status];
          return (
            <li key={task.id} data-status={task.status} title={task.error || task.part}>
              <Icon size={13} className={task.status === "running" ? "spin" : undefined} aria-hidden="true" />
              <span>{task.part}</span>
              <small>{labels[task.status]}</small>
            </li>
          );
        })}
      </ol>}
      <div className="opus-swarm-bar">
        <button type="button" className="opus-swarm-main" data-testid="swarm-progress" disabled={!run}
          title="查看子任务卡片" onClick={onShow}>
          <Lead size={14} className={spinning ? "spin" : undefined} aria-hidden="true" />
          <span className="opus-swarm-text">{line.text}</span>
          {tasks.length > 0 && <small className="opus-swarm-count">
            <b>{done}</b>/{tasks.length}<i> 完成</i>
          </small>}
        </button>
        {tasks.length > 0 && <button type="button" className="opus-swarm-toggle" aria-expanded={expanded} aria-controls={listId}
          title={expanded ? "收起清单" : "展开清单"} aria-label={expanded ? "收起子任务清单" : "展开子任务清单"}
          onClick={() => setOpen(!open)}>
          <ChevronUp size={14} aria-hidden="true" />
        </button>}
        {onStop && <button type="button" className="opus-swarm-stop" data-testid="stop-swarm"
          title="停止这批子任务" aria-label="停止全部子任务" onClick={onStop}>
          <Square size={9} fill="currentColor" aria-hidden="true" /><span>停止全部</span>
        </button>}
        {tasks.length > 0 && <span className="opus-swarm-meter" aria-hidden="true">
          {tasks.map(task => <i key={task.id} data-status={task.status} />)}
        </span>}
      </div>
    </section>
  );
}
