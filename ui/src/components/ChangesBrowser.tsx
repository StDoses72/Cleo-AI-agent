import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ChevronDown, ChevronUp, Copy, FileCode2, FileQuestion, FolderOpen, Image as ImageIcon,
  LoaderCircle, MessageSquare, PanelTopClose, PanelTopOpen, RotateCcw, Search, X,
} from "lucide-react";
import { t as tr } from "../../electron/i18n.mjs";
import imageTypes from "../../electron/image-types.json";
import type { WorkspaceFilePreview } from "../computer-types";
import type { ChangeFile } from "../types";
import { changeRoot } from "./FilesPanel";
import type { ReviewComment } from "./ReviewActions";

function extension(path: string) {
  return path.match(/\.[^.\/]+$/)?.[0].toLowerCase() ?? "";
}

function previewKind(file: ChangeFile) {
  if (Object.hasOwn(imageTypes.mime, extension(file.path))) return "image";
  if (file.additions || file.deletions) return "text";
  if (/^File contents not included \(/m.test(file.diff)) return "omitted";
  if (/^(?:Binary files .* differ|GIT binary patch)\r?$/m.test(file.diff)) return "binary";
  if (!file.diff.trim()) return "missing";
  return "text";
}

type ImageResult =
  | { status: "ok"; size: number; url: string }
  | { status: "large" | "missing" | "invalid" };

async function readImage(root: string, path: string, source: "disk" | "git", oid?: string): Promise<ImageResult> {
  const desktop = window.cleoDesktop;
  if (source === "git") {
    if (!oid || !desktop?.git) return { status: "missing" };
    return desktop.git<ImageResult>("gitImage", { root, path, oid });
  }
  if (!desktop?.files) return { status: "missing" };
  const current = await desktop.files<WorkspaceFilePreview>("read", { root: await changeRoot(root), path });
  if (current.size > imageTypes.maxPreviewBytes) return { status: "large" };
  if (current.kind !== "image") return { status: "invalid" };
  return { status: "ok", size: current.size, url: current.url };
}

function ImageVersion({ root, path, label, source, oid }: {
  root: string; path: string; label: string; source: "disk" | "git"; oid?: string;
}) {
  const [image, setImage] = useState<ImageResult>();
  useEffect(() => {
    let current = true;
    void readImage(root, path, source, oid).then(
      result => { if (current) setImage(result); },
      () => { if (current) setImage({ status: "missing" }); },
    );
    return () => { current = false; };
  }, [root, path, source, oid]);
  return <figure className="change-image">
    <figcaption>{label}
      {image?.status === "ok" && <small>{fileSize(image.size)}</small>}
    </figcaption>
    {!image ? <div role="status"><LoaderCircle size={15} className="spin" />{tr("changes.loading")}</div>
      : image.status === "ok" ? <div className="change-image-canvas">
        <img src={image.url} alt={label + " · " + path} onError={() => setImage({ status: "invalid" })} />
      </div> : <div role="status">{image.status === "large" ? tr("changes.too_large", { p0: fileSize(imageTypes.maxPreviewBytes) })
        : image.status === "invalid" ? tr("changes.decode_failed")
        : source === "disk" ? tr("changes.unreadable") : tr("changes.missing_version")}</div>}
  </figure>;
}

function fileSize(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  return bytes < 1024 * 1024 ? Math.ceil(bytes / 1024) + " KB" : +(bytes / (1024 * 1024)).toFixed(1) + " MB";
}

function FilePreview({ root, file, workspace, onOpenFile, children }: {
  root: string; file: ChangeFile; workspace: boolean; onOpenFile?: (path: string) => void; children: ReactNode;
}) {
  const kind = previewKind(file);
  const [code, setCode] = useState(false);
  if (kind === "text") return children;
  const { path, diff, status } = file;
  // Ignore anything inside a hunk. In a snapshot an absent ID is an absent
  // version, never permission to substitute HEAD or the current disk file.
  const header = diff.split(/^@@/m, 1)[0];
  const ids = /^index ([0-9a-f]{4,64})\.\.([0-9a-f]{4,64})(?: [0-7]+)?\r?$/m.exec(header);
  const textDiff = kind === "image" && /^@@ /m.test(diff);
  const format = extension(path).slice(1).toUpperCase();
  return <>
    {textDiff && <div className="change-format">
      <button type="button" aria-pressed={!code} onClick={() => setCode(false)}>{tr("changes.picture")}</button>
      <button type="button" aria-pressed={code} onClick={() => setCode(true)}>{tr("inspector.code_diff")}</button>
    </div>}
    {textDiff && code ? children : <div className="change-media">
      {kind === "image" ? <div className="change-images">
        {status !== "added" && <ImageVersion key={"before:" + ids?.[1]} root={root} path={path} source="git"
          oid={ids?.[1] ?? (workspace ? "HEAD" : undefined)} label={tr("changes.before")} />}
        {status !== "deleted" && <ImageVersion key={"after:" + ids?.[2]} root={root} path={path} source={workspace ? "disk" : "git"}
          oid={ids?.[2]} label={tr(workspace ? "inspector.current_workspace_title" : "changes.after")} />}
      </div> : <div className="change-unavailable">
        <FileQuestion size={22} />
        <strong>{kind === "binary" ? [format, tr("filespanel.binary_file")].filter(Boolean).join(" · ")
          : tr(kind === "omitted" ? "changes.omitted" : "changes.no_content")}</strong>
        {onOpenFile && <button type="button" onClick={() => onOpenFile(path)}>
          <FolderOpen size={13} />{tr("inspector.open_in_files")}
        </button>}
      </div>}
      {!!header && <details className="change-metadata">
        <summary>{tr("changes.metadata")}</summary>
        <code>{header.split(/^GIT binary patch/m, 1)[0].trim()}</code>
      </details>}
    </div>}
  </>;
}

type BrowserProps = {
  root: string;
  changes: ChangeFile[];
  workspace: boolean;
  selectedPath: string;
  onSelect: (path: string) => void;
  onCopy: (path: string) => void;
  onOpenFile?: (path: string) => void;
  comments: ReviewComment[];
  onRevert?: (path: string) => void;
  reverting: string | null;
  busy: boolean;
  renderDiff: (file: ChangeFile) => ReactNode;
};

export function ChangesBrowser({ root, changes, workspace, selectedPath, onSelect, onCopy, onOpenFile,
  comments, onRevert, reverting, busy, renderDiff }: BrowserProps) {
  const [query, setQuery] = useState("");
  const [previewOnly, setPreviewOnly] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const needle = query.trim().toLowerCase();
  const files = useMemo(() => needle ? changes.filter(file => file.path.toLowerCase().includes(needle)) : changes, [changes, needle]);
  const index = Math.max(0, files.findIndex(file => file.path === selectedPath));
  const selected = files[index];
  const expanded = previewOnly && !!selected;
  const additions = files.reduce((total, file) => total + file.additions, 0);
  const deletions = files.reduce((total, file) => total + file.deletions, 0);
  const move = (position: number, focus = false) => {
    if (!files[position]) return;
    onSelect(files[position].path);
    if (focus) list.current?.querySelectorAll<HTMLButtonElement>('[role="option"]')[position]?.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    if (!expanded) list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected?.path, expanded, needle]);
  const open = workspace && selected?.status !== "deleted" ? onOpenFile : undefined;
  const toggle = tr(expanded ? "changes.restore_list" : "changes.expand");
  return <>
    <div className="change-summary" hidden={expanded}>
      <span>{tr("conversation.value_files", { p0: files.length })}</span>
      {(additions > 0 || deletions > 0) && <div><strong>+{additions}</strong><em>−{deletions}</em></div>}
      <label className="change-filter">
        <Search size={13} aria-hidden="true" />
        <input ref={search} value={query} placeholder={tr("changes.filter")} aria-label={tr("changes.filter")}
          onChange={event => setQuery(event.target.value)} onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") { event.stopPropagation(); setQuery(""); }
            if (event.key === "ArrowDown" || event.key === "Enter") { event.preventDefault(); move(index, true); }
          }} />
        {query && <button type="button" aria-label={tr("changes.clear_filter")} onClick={() => { setQuery(""); search.current?.focus(); }}>
          <X size={12} />
        </button>}
      </label>
    </div>
    <div ref={list} hidden={expanded} className="changed-files" role="listbox" aria-label={tr("inspector.changed_files")}>
      {files.map((file, position) => {
        const kind = previewKind(file);
        const slash = file.path.lastIndexOf("/");
        return <div className={`changed-file${position === index ? " active" : ""}`} key={file.path}>
          <button type="button" role="option" className="changed-file-select" aria-selected={position === index}
            tabIndex={position === index ? 0 : -1} title={file.path} onClick={() => onSelect(file.path)}
            onKeyDown={event => {
              const target = { ArrowDown: position + 1, ArrowUp: position - 1, Home: 0, End: files.length - 1 }[event.key];
              if (target !== undefined) { event.preventDefault(); move(target, true); }
            }}>
            <small className={`change-status ${file.status}`} title={file.status}>{file.status.slice(0, 1).toUpperCase()}</small>
            <span className="change-name">
              <b>{file.path.slice(slash + 1)}</b>
              {slash > 0 && <i dir="rtl"><bdi>{file.path.slice(0, slash)}</bdi></i>}
            </span>
            {comments.some(comment => comment.path === file.path) && <MessageSquare size={12} className="file-comment-mark" />}
            {kind === "text" ? <em className="change-counts"><ins>+{file.additions}</ins><del>−{file.deletions}</del></em>
              : <em className="change-type">{kind === "image" && <ImageIcon size={12} />}
                {extension(file.path).slice(1).toUpperCase() || tr("filespanel.binary_file")}</em>}
          </button>
          {onRevert && <button type="button" className="changed-file-revert" disabled={busy} tabIndex={position === index ? 0 : -1}
            aria-label={tr("review.revert_file_value", { p0: file.path })} title={tr("review.revert_file_value", { p0: file.path })}
            onClick={() => onRevert(file.path)}>
            <RotateCcw className={reverting === file.path ? "spin" : ""} size={13} />
          </button>}
        </div>;
      })}
    </div>
    {!selected ? <div className="inspector-empty" role="status">{tr("changes.no_match")}</div>
      : <div className="diff-viewer">
        <header>
          <div>
            {previewKind(selected) === "image" ? <ImageIcon size={13} /> : <FileCode2 size={13} />}
            <span title={selected.path} dir="rtl"><bdi>{selected.path}</bdi></span>
          </div>
          {files.length > 1 && <>
            <button type="button" aria-label={tr("changes.previous")} title={tr("changes.previous")}
              disabled={index === 0} onClick={() => move(index - 1)}><ChevronUp size={14} /></button>
            <button type="button" aria-label={tr("changes.next")} title={tr("changes.next")}
              disabled={index === files.length - 1} onClick={() => move(index + 1)}><ChevronDown size={14} /></button>
          </>}
          {open && <button type="button" title={tr("inspector.open_in_files")} aria-label={tr("inspector.open_in_files")}
            onClick={() => open(selected.path)}><FolderOpen size={13} /></button>}
          <button type="button" title={tr("filespanel.copy_path")} aria-label={tr("filespanel.copy_path")}
            onClick={() => onCopy(selected.path)}><Copy size={13} /></button>
          <button type="button" title={toggle} aria-label={toggle} aria-expanded={expanded}
            onClick={() => setPreviewOnly(!expanded)}>{expanded ? <PanelTopOpen size={14} /> : <PanelTopClose size={14} />}</button>
        </header>
        <FilePreview key={selected.path} root={root} file={selected} workspace={workspace} onOpenFile={open}>
          {renderDiff(selected)}
        </FilePreview>
      </div>}
  </>;
}
