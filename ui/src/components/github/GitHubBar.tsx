import { t as tr } from "../../../electron/i18n.mjs";
import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Check, ChevronDown, Tag, X } from "lucide-react";
import type { GitHubLabel } from "../../github-types";
import { useDismiss } from "../useDismiss";

export interface LabelChoice { label: GitHubLabel; count: number }

/** A menu under a button in the bar: it closes on a click elsewhere, and on Escape without closing the
 * dialog around it (inside a dialog Escape is the dialog's to answer, so an open menu takes it first). */
function useMenu() {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useDismiss(open, () => setOpen(false), wrap, trigger);
  const onKeyDown = (event: KeyboardEvent) => {
    if (!open || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    trigger.current?.focus();
  };
  return { open, setOpen, wrap, trigger, onKeyDown };
}

/** Purpose: Pick one of several from the bar: which repository, which order. The button shows the
 * current choice; choosing another closes the menu. */
export function Picker<T extends string>({ icon, label, value, options, onChange, testId, strong = false }: {
  icon: ReactNode;
  /** What is being picked, for assistive technology and the menu's name. */
  label: string;
  value: T;
  options: { value: T; label: string; note?: string }[];
  onChange: (value: T) => void;
  testId: string;
  /** The choice reads as part of the page's title rather than as a control. */
  strong?: boolean;
}) {
  const menu = useMenu();
  const current = options.find((option) => option.value === value);
  return (
    <div className="github-menu" ref={menu.wrap} onKeyDown={menu.onKeyDown}>
      <button ref={menu.trigger} className={`github-bar-button ${strong ? "strong" : ""} ${menu.open ? "active" : ""}`} type="button"
        aria-haspopup="menu" aria-expanded={menu.open} aria-label={`${label}: ${current?.label ?? ""}`} data-testid={testId}
        onClick={() => menu.setOpen((open) => !open)}>
        {icon}<span>{current?.label ?? label}</span><ChevronDown size={13} />
      </button>
      {menu.open ? (
        <div className="github-menu-list surface-popover" role="menu" aria-label={label} data-testid={`${testId}-menu`}>
          {options.map((option) => (
            <button key={option.value} type="button" role="menuitemradio" aria-checked={option.value === value}
              data-testid={`${testId}-option`} data-value={option.value}
              onClick={() => { menu.setOpen(false); if (option.value !== value) onChange(option.value); }}>
              <span>{option.label}</span>{option.note ? <small>{option.note}</small> : null}
              {option.value === value ? <Check size={14} /> : <span className="github-menu-check" aria-hidden="true" />}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

const toggled = (labels: string[], name: string) => labels.includes(name) ? labels.filter((value) => value !== name) : [...labels, name];

/** Purpose: Narrow the list to items carrying any of the chosen labels; none chosen shows them all.
 * The menu stays open while several are chosen. */
export function LabelFilter({ choices, labels, onChange }: { choices: LabelChoice[]; labels: string[]; onChange: (labels: string[]) => void }) {
  const menu = useMenu();
  return (
    <div className="github-menu" ref={menu.wrap} onKeyDown={menu.onKeyDown}>
      <button ref={menu.trigger} className={`github-bar-button ${menu.open ? "active" : ""}`} type="button" aria-haspopup="menu" aria-expanded={menu.open}
        disabled={!choices.length} data-testid="github-labels" onClick={() => menu.setOpen((open) => !open)}>
        <Tag size={14} /><span>{tr("github.labels")}</span>{labels.length ? <small>{labels.length}</small> : null}<ChevronDown size={13} />
      </button>
      {menu.open ? (
        <div className="github-menu-list surface-popover" role="menu" aria-label={tr("github.labels")} data-testid="github-labels-menu">
          {choices.map(({ label, count }) => (
            <button key={label.name} type="button" role="menuitemcheckbox" aria-checked={labels.includes(label.name)}
              data-testid="github-label-option" data-value={label.name} onClick={() => onChange(toggled(labels, label.name))}>
              <i style={{ background: `#${label.color}` }} aria-hidden="true" /><span>{label.name}</span><small>{count}</small>
              {labels.includes(label.name) ? <Check size={14} /> : <span className="github-menu-check" aria-hidden="true" />}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Purpose: The chosen labels, each as a chip that removes it. */
export function LabelChips({ choices, labels, onChange }: { choices: LabelChoice[]; labels: string[]; onChange: (labels: string[]) => void }) {
  if (!labels.length) return null;
  return (
    <>
      {labels.map((name) => (
        <span className="github-condition" key={name} data-testid="github-label-chip">
          <i style={{ background: `#${choices.find((item) => item.label.name === name)?.label.color ?? "888888"}` }} aria-hidden="true" />{name}
          <button type="button" aria-label={tr("github.remove_value", { p0: name })} onClick={() => onChange(toggled(labels, name))}><X size={12} /></button>
        </span>
      ))}
      {labels.length > 1 ? <button className="github-conditions-clear" type="button" onClick={() => onChange([])}>{tr("github.clear_conditions")}</button> : null}
    </>
  );
}
