import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  Ban,
  ChevronUp,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  LoaderCircle,
  Square,
  X,
} from "lucide-react";
import type { SwarmRun, SwarmTask } from "../../../src/types";
import "./style.css";

type TaskStatus = SwarmTask["status"];

const STATUS_LABEL: Record<TaskStatus, string> = {
  queued: "排队中",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  blocked: "已阻塞",
  cancelled: "已取消",
};

const ROLE_LABEL: Record<NonNullable<SwarmTask["role"]>, string> = {
  planner: "规划",
  worker: "执行",
  verifier: "验证",
};

const STATUS_ICON: Record<TaskStatus, typeof LoaderCircle> = {
  queued: CircleDashed,
  running: LoaderCircle,
  completed: CircleCheck,
  failed: CircleAlert,
  blocked: Ban,
  cancelled: Ban,
};

function formatProvider(provider?: string): string {
  if (!provider) return "";
  const key = provider.toLowerCase();
  if (key.startsWith("codex")) return "Codex";
  if (key.startsWith("claude")) return "Claude";
  if (key.startsWith("gemini")) return "Gemini";
  if (key.startsWith("antigravity")) return "Antigravity";
  if (key.startsWith("acp:")) return provider.slice(4);
  return provider;
}

function formatModel(model?: string): string {
  if (!model || model === "default") return "";
  return model.replace(/^gpt-/i, "GPT-");
}

function taskMeta(task: SwarmTask): string {
  return [
    task.role ? ROLE_LABEL[task.role] : "",
    formatProvider(task.provider),
    formatModel(task.model),
  ]
    .filter(Boolean)
    .join(" · ");
}

function pickPrimaryTask(tasks: SwarmTask[]): SwarmTask | undefined {
  return (
    tasks.find((task) => task.status === "running") ??
    tasks.find((task) => task.status === "failed") ??
    tasks.find((task) => task.status === "blocked") ??
    tasks.find((task) => task.status === "queued") ??
    tasks.at(-1)
  );
}

export function Progress({
  run,
  onShow,
  onStop,
}: {
  run?: SwarmRun;
  onShow: () => void;
  onStop?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();

  const tasks = run?.tasks ?? [];
  const total = tasks.length;

  const counts = useMemo(() => {
    const result: Record<TaskStatus, number> = {
      completed: 0,
      running: 0,
      failed: 0,
      blocked: 0,
      queued: 0,
      cancelled: 0,
    };
    for (const task of tasks) result[task.status] += 1;
    return result;
  }, [tasks]);

  const indexById = useMemo(
    () => new Map(tasks.map((task, index) => [task.id, index + 1])),
    [tasks],
  );

  const done = counts.completed;
  const activeId = hoveredId ?? (open ? selectedId : null);
  const previewTask =
    (activeId ? tasks.find((task) => task.id === activeId) : undefined) ??
    pickPrimaryTask(tasks);

  const overallState: TaskStatus = !run
    ? "running"
    : counts.running > 0 || run.status === "running" || run.status === "queued"
      ? "running"
      : counts.failed > 0 || run.status === "failed"
        ? "failed"
        : counts.blocked > 0
          ? "blocked"
          : total > 0 && done === total
            ? "completed"
            : run.status === "cancelled"
              ? "cancelled"
              : "queued";

  const OverallIcon = STATUS_ICON[overallState];

  // Keep local state clean when run disappears or task list changes.
  useEffect(() => {
    if (!run || total === 0) {
      setOpen(false);
      setSelectedId(null);
      setHoveredId(null);
      return;
    }
    if (selectedId && !tasks.some((task) => task.id === selectedId)) {
      setSelectedId(null);
    }
    if (hoveredId && !tasks.some((task) => task.id === hoveredId)) {
      setHoveredId(null);
    }
  }, [run, total, tasks, selectedId, hoveredId]);

  // Dismiss popover on outside click or Escape.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  // Scroll focused task row into view when selecting a segment on the track.
  useEffect(() => {
    if (!open || !selectedId || !listRef.current) return;
    const node = listRef.current.querySelector<HTMLElement>(
      `[data-task-id="${CSS.escape(selectedId)}"]`,
    );
    node?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [open, selectedId]);

  const handleSegmentClick = (taskId: string) => {
    if (open && selectedId === taskId) {
      setOpen(false);
      return;
    }
    setSelectedId(taskId);
    setOpen(true);
  };

  const handleTogglePopover = () => {
    if (!run || total === 0) return;
    setOpen((current) => !current);
  };

  const handleShowCard = () => {
    if (!run) return;
    setOpen(false);
    onShow();
  };

  const summaryChips: Array<{ status: TaskStatus; text: string }> = [
    counts.running ? { status: "running", text: `${counts.running} 运行中` } : null,
    counts.completed ? { status: "completed", text: `${counts.completed} 已完成` } : null,
    counts.failed ? { status: "failed", text: `${counts.failed} 失败` } : null,
    counts.blocked ? { status: "blocked", text: `${counts.blocked} 阻塞` } : null,
    counts.queued ? { status: "queued", text: `${counts.queued} 排队` } : null,
    counts.cancelled ? { status: "cancelled", text: `${counts.cancelled} 已取消` } : null,
  ].filter((item): item is { status: TaskStatus; text: string } => Boolean(item));

  return (
    <div
      ref={rootRef}
      className={`neon-swarm-root${open ? " is-open" : ""}`}
      data-state={overallState}
    >
      {open && run && total > 0 && (
        <section
          id={popoverId}
          className="neon-swarm-popover"
          role="dialog"
          aria-label="子任务状态详情"
        >
          <header className="neon-popover-head">
            <div className="neon-popover-title">
              <strong>子任务轨道</strong>
              <span className="neon-popover-ratio">
                {done}/{total}
              </span>
              {run.concurrency > 1 && (
                <small className="neon-popover-concurrency">并发 {run.concurrency}</small>
              )}
            </div>
            <div className="neon-popover-head-actions">
              <button
                type="button"
                className="neon-popover-jump"
                onClick={handleShowCard}
                title="定位到会话中的子任务卡片"
              >
                <span>定位卡片</span>
                <ArrowUpRight size={12} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="neon-popover-close"
                aria-label="关闭子任务浮层"
                onClick={() => setOpen(false)}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          </header>

          {summaryChips.length > 0 && (
            <div className="neon-popover-summary" aria-label="状态统计">
              {summaryChips.map((chip) => (
                <span key={chip.status} className="neon-summary-chip" data-status={chip.status}>
                  <i aria-hidden="true" />
                  {chip.text}
                </span>
              ))}
            </div>
          )}

          <div ref={listRef} className="neon-popover-list" role="list">
            {tasks.map((task, idx) => {
              const Icon = STATUS_ICON[task.status];
              const meta = taskMeta(task);
              const deps = task.after
                .map((depId) => indexById.get(depId))
                .filter((num): num is number => typeof num === "number");
              const focused = selectedId === task.id;
              const previewed = hoveredId === task.id;
              const showDetail = focused || task.status === "failed";
              return (
                <div
                  key={task.id}
                  role="listitem"
                  data-task-id={task.id}
                  data-status={task.status}
                  data-focused={focused || undefined}
                  data-previewed={previewed || undefined}
                  className="neon-task-item"
                  onMouseEnter={() => setHoveredId(task.id)}
                  onMouseLeave={() => setHoveredId((id) => (id === task.id ? null : id))}
                >
                  <button
                    type="button"
                    className="neon-task-row"
                    aria-expanded={showDetail && Boolean(task.error || task.output)}
                    onClick={() => setSelectedId((id) => (id === task.id ? null : task.id))}
                  >
                    <span className="neon-task-index">{idx + 1}</span>
                    <Icon
                      size={13}
                      aria-hidden="true"
                      className={`neon-task-icon${task.status === "running" ? " spin" : ""}`}
                    />
                    <span className="neon-task-main">
                      <span className="neon-task-title" title={task.part || task.id}>
                        {task.part || task.id}
                      </span>
                      {(meta || deps.length > 0 || task.attempts > 1) && (
                        <span className="neon-task-meta">
                          {meta && <span>{meta}</span>}
                          {deps.length > 0 && (
                            <span>前置 {deps.map((num) => `#${num}`).join("、")}</span>
                          )}
                          {task.attempts > 1 && <span>第 {task.attempts} 次尝试</span>}
                        </span>
                      )}
                    </span>
                    <span className="neon-task-badge" data-status={task.status}>
                      {STATUS_LABEL[task.status]}
                    </span>
                  </button>
                  {showDetail && task.error && (
                    <p className="neon-task-error" role="alert">
                      {task.error}
                    </p>
                  )}
                  {showDetail && !task.error && task.output && (
                    <p className="neon-task-output">{task.output}</p>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      <div className="neon-swarm-bar" role="region" aria-label="子任务状态栏">
        <button
          type="button"
          className="neon-swarm-jump"
          data-testid="swarm-progress"
          disabled={!run}
          title={run ? "点击定位到会话中的子任务卡片" : "子任务准备中"}
          onClick={handleShowCard}
        >
          <OverallIcon
            size={13}
            aria-hidden="true"
            className={`neon-jump-icon${overallState === "running" ? " spin" : ""}`}
          />
          <span className="neon-jump-label">子任务</span>
          <small className="neon-jump-count">
            {run ? `${done}/${total}` : "准备中"}
          </small>
          {run && <ArrowUpRight size={11} className="neon-jump-arrow" aria-hidden="true" />}
        </button>

        <span className="neon-bar-sep" aria-hidden="true" />

        <div className="neon-swarm-middle">
          {run && total > 0 ? (
            <div
              className="neon-swarm-track"
              role="group"
              aria-label="子任务分段进度轨道"
              data-dense={total > 8 || undefined}
            >
              {tasks.map((task, idx) => {
                const title = task.part || task.id;
                const statusText = STATUS_LABEL[task.status];
                const isSelected = open && selectedId === task.id;
                const isHovered = hoveredId === task.id;
                return (
                  <button
                    key={task.id}
                    type="button"
                    className="neon-track-seg"
                    data-status={task.status}
                    data-selected={isSelected || undefined}
                    data-hovered={isHovered || undefined}
                    aria-label={`#${idx + 1} ${title}（${statusText}）`}
                    title={`#${idx + 1} ${title} · ${statusText}`}
                    onMouseEnter={() => setHoveredId(task.id)}
                    onMouseLeave={() => setHoveredId((id) => (id === task.id ? null : id))}
                    onFocus={() => setHoveredId(task.id)}
                    onBlur={() => setHoveredId((id) => (id === task.id ? null : id))}
                    onClick={() => handleSegmentClick(task.id)}
                  >
                    <span className="neon-track-pill" aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="neon-swarm-track is-loading" aria-hidden="true">
              <span className="neon-track-skeleton" />
              <span className="neon-track-skeleton" />
              <span className="neon-track-skeleton" />
            </div>
          )}

          <button
            type="button"
            className="neon-swarm-caption"
            disabled={!run || total === 0}
            aria-expanded={open}
            aria-controls={open ? popoverId : undefined}
            title={
              previewTask
                ? `${previewTask.part || previewTask.id}（${STATUS_LABEL[previewTask.status]}）`
                : "正在准备子任务"
            }
            onClick={handleTogglePopover}
          >
            {previewTask ? (
              <>
                <i
                  className="neon-caption-dot"
                  data-status={previewTask.status}
                  aria-hidden="true"
                />
                <span className="neon-caption-text">{previewTask.part || previewTask.id}</span>
                <em className="neon-caption-state" data-status={previewTask.status}>
                  {STATUS_LABEL[previewTask.status]}
                </em>
              </>
            ) : (
              <span className="neon-caption-text is-muted">正在分配子任务…</span>
            )}
          </button>
        </div>

        <div className="neon-swarm-actions">
          <button
            type="button"
            className={`neon-swarm-expand${open ? " active" : ""}`}
            disabled={!run || total === 0}
            aria-expanded={open}
            aria-controls={open ? popoverId : undefined}
            aria-label={open ? "收起子任务列表" : "查看子任务列表"}
            title={open ? "收起子任务列表" : "查看子任务列表"}
            onClick={handleTogglePopover}
          >
            <ChevronUp size={13} aria-hidden="true" />
          </button>

          {onStop && (
            <button
              type="button"
              className="neon-swarm-stop"
              data-testid="stop-swarm"
              title="停止全部子任务"
              aria-label="停止全部子任务"
              onClick={onStop}
            >
              <Square size={9} fill="currentColor" aria-hidden="true" />
              <span className="neon-stop-label">
                停止<span className="neon-stop-extra">全部</span>
              </span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
