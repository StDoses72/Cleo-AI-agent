import { useLayoutEffect, useRef, useState } from "react";
import {
  ArrowUpRight, Ban, ChevronLeft, ChevronRight, CircleAlert, CircleCheck,
  CircleDashed, GitFork, LoaderCircle, Square,
} from "lucide-react";
import type { SwarmRun } from "../../../src/types";
import "./style.css";

const states = {
  queued: [CircleDashed, "排队中"],
  running: [LoaderCircle, "进行中"],
  completed: [CircleCheck, "已完成"],
  failed: [CircleAlert, "失败"],
  blocked: [Ban, "受阻"],
  cancelled: [Ban, "已取消"],
} as const;

export function Progress({ run, onShow, onStop }: {
  run?: SwarmRun;
  onShow: () => void;
  onStop?: () => void;
}) {
  const rail = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [choice, setChoice] = useState<{ run?: string; task: string }>();
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(rail.current!);
    return () => observer.disconnect();
  }, []);

  const tasks = run?.tasks ?? [];
  const done = tasks.filter(task => task.status === "completed").length;
  const current = tasks.find(task => choice?.run === run?.id && choice?.task === task.id)
    ?? tasks.find(task => task.status === "running") ?? tasks[0];
  const index = tasks.indexOf(current);
  // Keep the focused status readable and reserve both arrows only when paging.
  const paged = width < tasks.length * 90 + 44 && tasks.length > 1;
  const count = Math.max(1, Math.floor((width - 44 - (paged ? 52 : 0)) / 90));
  const start = index < 0 ? 0 : Math.floor(index / count) * count;
  const select = (task: string) => setChoice({ run: run?.id, task });
  const step = (delta: number) => select(tasks[(index + delta + tasks.length) % tasks.length].id);

  return (
    <div className="astra-progress" role="group" aria-label="子任务进度">
      <button type="button" className="astra-jump" data-testid="swarm-progress" onClick={onShow}
        disabled={!run} title="跳转到会话中的子任务卡片"
        aria-label={run ? `查看子任务，已完成 ${done}/${tasks.length}` : "正在加载子任务"}>
        {run ? <GitFork size={14} /> : <LoaderCircle size={14} className="spin" />}
        <span>子任务</span>
        {run && <strong>{done}/{tasks.length}</strong>}
        <ArrowUpRight size={12} />
      </button>
      <div className="astra-rail" ref={rail}>
        {paged && <button type="button" aria-label="关注上一个子任务" onClick={() => step(-1)}>
          <ChevronLeft size={14} />
        </button>}
        <div className="astra-tasks">
          {!current && <span role="status">{run ? "等待分配" : "加载中…"}</span>}
          {tasks.slice(start, start + count).map((task, i) => {
            const [Icon, label] = states[task.status];
            const name = task.part.trim() || `子任务 ${start + i + 1}`;
            return (
              <button type="button" key={task.id} data-status={task.status}
                aria-pressed={task === current} onClick={() => select(task.id)}
                aria-label={`关注${name}，${label}`} title={`${name} · ${label}`}>
                <Icon size={13} className={task.status === "running" ? "spin" : undefined} />
                <span>{name}</span>
                {task === current && <small aria-live="polite">{label}</small>}
              </button>
            );
          })}
        </div>
        {paged && <button type="button" aria-label="关注下一个子任务" onClick={() => step(1)}>
          <ChevronRight size={14} />
        </button>}
      </div>
      {onStop && <button type="button" className="astra-stop" data-testid="stop-swarm"
        title="停止全部子任务" aria-label="停止全部子任务" onClick={onStop}>
        <Square size={10} fill="currentColor" />
        停止全部
      </button>}
    </div>
  );
}
