import { Check, ChevronDown, Folder, FolderOpen, GitBranch, LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { t as tr } from "../../electron/i18n.mjs";
import type { Checkout, CheckoutOptions, SourceControlOp } from "../types";
import { useDismiss } from "./useDismiss";

export interface CheckoutActions {
  run: <T>(op: SourceControlOp, params?: Record<string, unknown>) => Promise<T>;
  switchWorktree: (path: string) => Promise<void>;
  locked: boolean;
  checkoutBusy: boolean;
  branch: string | null;
}

const folder = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) || path;
const branchLabel = (branch: string | null) => branch ?? tr("review.detached_head");

export function CheckoutPicker({ path, actions, draft, busy, onReveal }: {
  path: string;
  actions: CheckoutActions;
  draft: boolean;
  busy: boolean;
  onReveal: (path: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const [head, setHead] = useState<Checkout>();
  const [options, setOptions] = useState<CheckoutOptions>();
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const run = useRef(actions.run);
  run.current = actions.run;
  useDismiss(open, () => setOpen(false), wrap, trigger);

  // Independent of the changes panel. Only enumerate local refs while the picker is open.
  useEffect(() => {
    if (pending) return;
    let disposed = false;
    let reading = false;
    const refresh = async () => {
      if (reading || document.hidden) return;
      reading = true;
      try {
        const result = await run.current<CheckoutOptions>(open ? "checkoutOptions" : "checkout");
        if (disposed || !result?.root) return;
        setHead(old => old?.root === result.root && old.branch === result.branch ? old : result);
        setReadError("");
        if (open) setOptions(result);
      } catch (reason) {
        if (!disposed && open) {
          setOptions(undefined);
          setReadError(reason instanceof Error ? reason.message : String(reason));
        }
      } finally {
        reading = false;
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, busy || open ? 2000 : 5000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [busy, open, pending, actions.branch]);

  const root = head?.root ?? path;
  const branch = branchLabel(head ? head.branch : actions.branch);
  const locked = busy || pending || actions.locked;
  const match = (value: string) => value.toLowerCase().includes(query.trim().toLowerCase());
  const trees = options?.worktrees.filter(tree => match(tree.path + " " + branchLabel(tree.branch))) ?? [];
  const branches = options?.branches.filter(match) ?? [];
  const choose = async (value: string, tree: boolean) => {
    if (locked || !options) return;
    if (tree && !draft && !window.confirm(tr("checkout.move", { p0: value }))) return;
    setPending(true);
    setError("");
    try {
      if (tree) await actions.switchWorktree(value);
      else setHead(await actions.run<Checkout>("switchBranch", { branch: value, expectedBranch: options.branch }));
      setOpen(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPending(false);
    }
  };

  return <div ref={wrap} className="checkout-picker">
    <button type="button" className="branch-button" aria-haspopup="dialog" aria-expanded={open}
      title={root + "\n" + branch + "\n" + tr("checkout.choose")} disabled={pending}
      aria-label={tr("checkout.choose") + " · " + root + " · " + branch}
      ref={trigger} onClick={() => { setOpen(!open); setQuery(""); setError(""); setOptions(undefined); }}>
      {pending ? <LoaderCircle size={13} className="spin" /> : <Folder size={13} />}
      <span>{folder(root)}</span>
      <GitBranch size={13} /><span>{branch}</span><ChevronDown size={12} />
    </button>
    {open && <div role="dialog" aria-label={tr("checkout.choose")} className="checkout-menu surface-popover">
      <input autoFocus type="search" placeholder={tr("checkout.filter")} value={query}
        onChange={event => setQuery(event.target.value)} />
      {(error || readError) && <p role="alert">{error || readError}</p>}
      {pending ? <p>{tr("checkout.switching")}</p>
        : busy || actions.checkoutBusy ? <p>{tr("checkout.disabled")}</p> : null}
      {!options && !error && !readError && <p><LoaderCircle size={14} className="spin" /></p>}
      {options && !trees.length && !branches.length && <p>{tr("checkout.empty")}</p>}
      {trees.length > 0 && <h4>{tr("checkout.worktrees")}</h4>}
      {trees.map(tree => <button type="button" key={tree.path} title={tree.path} aria-current={tree.path === root}
        disabled={locked || tree.path === root} onClick={() => void choose(tree.path, true)}>
        <Folder size={14} /><span>{folder(tree.path)}<small>{branchLabel(tree.branch)}</small></span>
        {tree.path === root && <Check size={14} />}
      </button>)}
      {branches.length > 0 && <h4>{tr("checkout.local")}</h4>}
      {branches.map(name => <button type="button" key={name} title={name}
        disabled={locked || actions.checkoutBusy} onClick={() => void choose(name, false)}>
        <GitBranch size={14} /><span>{name}</span>
      </button>)}
      <button type="button" className="checkout-reveal" title={path} onClick={() => { setOpen(false); onReveal(path); }}>
        <FolderOpen size={14} />{tr("checkout.reveal")}
      </button>
    </div>}
  </div>;
}
