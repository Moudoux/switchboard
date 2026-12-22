// Shared pieces of the GUI: icons, form controls, dialogs and toasts.

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

// ---- Icons --------------------------------------------------------------------------------------

// 24×24 outlines, drawn with the text's colour.
const paths = {
  source: "M4 12h11M11 7l5 5-5 5M20 4v16",
  filter: "M4 5h16l-6.2 7.4V19l-3.6-2v-4.6z",
  dedup: "M9 9h11v11H9zM5 15H4V4h11v1",
  group: "M12 4v5M12 9H5v4M12 9h7v4M12 9v4M3 13h4v5H3zM10 13h4v5h-4zM17 13h4v5h-4z",
  chat: "M4 5h16v11H10l-4 4v-4H4zM8.5 10.5h.01M12 10.5h.01M15.5 10.5h.01",
  phone: "M7 3h10v18H7zM11 18h2",
  mail: "M3 6h18v12H3zM3.5 6.5 12 13l8.5-6.5",
  screen: "M3 5h18v11H3zM9 20h6M12 16v4",
  broadcast: "M12 12h.01M8.5 15.5a5 5 0 0 1 0-7M15.5 8.5a5 5 0 0 1 0 7M5.6 18.4a9 9 0 0 1 0-12.8M18.4 5.6a9 9 0 0 1 0 12.8",
  webhook: "M8 6l-5 6 5 6M16 6l5 6-5 6M13.5 5l-3 14",
  plus: "M12 5v14M5 12h14",
  close: "M6 6l12 12M18 6 6 18",
  check: "M5 12.5l4.5 4.5L19 7.5",
  chevron: "M9 6l6 6-6 6",
  back: "M15 6l-6 6 6 6",
  undo: "M8 5 4 9l4 4M4 9h10a5.5 5.5 0 0 1 0 11h-3",
  redo: "M16 5l4 4-4 4M20 9H10a5.5 5.5 0 0 0 0 11h3",
  tidy: "M4 5h6v5H4zM4 14h6v5H4zM15 9.5h5v5h-5zM10 7.5h2.5v9H10M12.5 12H15",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5",
  copy: "M9 9h11v11H9zM5 15H4V4h11v1",
  warning: "M12 4 2.8 20h18.4zM12 10v4.5M12 17.3h.01",
  info: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5M12 8h.01",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM16 16l4.5 4.5",
  eye: "M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
  eyeOff: "M4 4l16 16M10 5.8A9 9 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-3 3.7M6.3 7.7A16.5 16.5 0 0 0 2.5 12S6 18.5 12 18.5a9 9 0 0 0 4-.9M10 10a3 3 0 0 0 4 4",
  refresh: "M20 5v5h-5M4 19v-5h5M19.5 10A8 8 0 0 0 5.6 7.5M4.5 14a8 8 0 0 0 13.9 2.5",
  send: "M4 12 20 4l-5 16-3.5-6.5zM11.5 13.5 20 4",
  key: "M8 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 12h9v4M17 12v3",
  user: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 20.5a8 8 0 0 1 16 0",
  signOut: "M10 4H5v16h5M15 8l4 4-4 4M19 12H9",
  routing: "M5 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM19 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM19 20a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM7 6h4c3 0 2 2 6 2M9 6c4 0 3 12 8 12",
  bell: "M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 21h4",
  settings: "M4 7h9M17 7h3M15 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM4 17h3M11 17h9M9 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4z",
  moon: "M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5z",
  external: "M14 4h6v6M20 4l-9 9M18 14v6H4V6h6",
} as const;
export type IconName = keyof typeof paths;

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden focusable="false">
      <path d={paths[name]} />
    </svg>
  );
}

/** An image from a URL someone typed in or sent, hidden while it can't be loaded. */
export function RemoteImage({ src, className }: { src: string; className: string }) {
  const [broken, setBroken] = useState<string>();
  if (broken === src) return null;
  return <img className={className} src={src} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setBroken(src)} />;
}

// ---- Buttons ------------------------------------------------------------------------------------

export function IconButton({ icon, label, onClick, disabled, danger, size }: {
  icon: IconName;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
  size?: number;
}) {
  return (
    <button type="button" className={`icon-button ${danger ? "danger" : ""}`} aria-label={label} title={label} disabled={disabled} onClick={onClick}>
      <Icon name={icon} size={size} />
    </button>
  );
}

/** Copies text. navigator.clipboard is missing outside HTTPS and localhost, so there's a fallback. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const box = document.createElement("textarea");
    box.value = text;
    box.style.position = "fixed";
    box.style.opacity = "0";
    document.body.append(box);
    box.select();
    const ok = document.execCommand("copy");
    box.remove();
    return ok;
  }
}

export function CopyButton({ text, label = "Copy", primary }: { text: string; label?: string; primary?: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <button
      type="button"
      className={`small ${primary ? "primary" : ""}`}
      onClick={async () => {
        if (await copyText(text)) setCopied(true);
        else toast("The browser didn't allow copying. Select the text and copy it instead.", { kind: "error" });
      }}
    >
      <Icon name={copied ? "check" : "copy"} size={14} />
      {copied ? "Copied" : label}
    </button>
  );
}

// ---- Form controls ------------------------------------------------------------------------------

/** A label over one control, with an optional line of help under it. */
export function Field({ label, help, children }: { label: ReactNode; help?: ReactNode; children: ReactNode }) {
  return (
    <div className="field">
      <label>
        <span className="field-label">{label}</span>
        {children}
      </label>
      {help && <div className="help">{help}</div>}
    </div>
  );
}

/** Like Field, for a set of controls that each have their own label. */
export function FieldSet({ label, help, children }: { label: string; help?: ReactNode; children: ReactNode }) {
  return (
    <div className="field" role="group" aria-label={label}>
      <span className="field-label">{label}</span>
      {children}
      {help && <div className="help">{help}</div>}
    </div>
  );
}

export function Switch({ checked, onChange, label, help }: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: ReactNode;
  help?: ReactNode;
}) {
  return (
    <label className="switch">
      <input type="checkbox" role="switch" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="switch-track" aria-hidden />
      <span>
        {label}
        {help && <span className="help">{help}</span>}
      </span>
    </label>
  );
}

/** A few choices side by side, one of them on. */
export function Segmented<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
}) {
  const name = useId();
  return (
    <div className="segmented" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <label key={o.value} className={o.value === value ? "on" : ""}>
          <input type="radio" name={name} checked={o.value === value} onChange={() => onChange(o.value)} />
          {o.label}
        </label>
      ))}
    </div>
  );
}

/** A credential: hidden until the eye is pressed. */
export function SecretInput({ value, placeholder, onChange }: { value: string; placeholder?: string; onChange: (v: string) => void }) {
  const [shown, setShown] = useState(false);
  return (
    <span className="input-with-button">
      <input
        className="mono"
        type={shown ? "text" : "password"}
        autoComplete="off"
        spellCheck={false}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
      {value && <IconButton icon={shown ? "eyeOff" : "eye"} label={shown ? "Hide" : "Show"} onClick={() => setShown((v) => !v)} />}
    </span>
  );
}

/** A whole number. What's typed is kept as it is until it's a usable number, so the box can be emptied. */
export function NumberInput({ value, min, onChange, label }: { value: number; min: number; onChange: (v: number) => void; label?: string }) {
  const [draft, setDraft] = useState<string>();
  return (
    <input
      type="number"
      inputMode="numeric"
      aria-label={label}
      min={min}
      step={1}
      value={draft ?? value}
      onChange={(e) => {
        setDraft(e.target.value);
        const n = Math.round(Number(e.target.value));
        if (e.target.value.trim() !== "" && Number.isFinite(n) && n >= min) onChange(n);
      }}
      onBlur={() => setDraft(undefined)}
    />
  );
}

const units = [
  { secs: 86400, label: "days" },
  { secs: 3600, label: "hours" },
  { secs: 60, label: "minutes" },
  { secs: 1, label: "seconds" },
];

/** A length of time, in the largest unit that shows it as a whole number. */
export function DurationField({ label, help, value, min = 1, onChange }: {
  label: string;
  help?: ReactNode;
  value: number;
  min?: number;
  onChange: (secs: number) => void;
}) {
  const [unit, setUnit] = useState(() => (value === 0 ? 1 : units.find((u) => value % u.secs === 0)!.secs));
  // Undo can bring back a value that isn't whole in the unit shown.
  const shown = value % unit === 0 ? unit : units.find((u) => value % u.secs === 0)!.secs;
  return (
    <FieldSet label={label} help={help}>
      <div className="duration">
        <NumberInput label={label} value={value / shown} min={Math.ceil(min / shown)} onChange={(v) => onChange(v * shown)} />
        <select
          aria-label={`${label}, unit`}
          value={shown}
          onChange={(e) => {
            const next = Number(e.target.value);
            setUnit(next);
            onChange(Math.max(min, (value / shown) * next));
          }}
        >
          {units.toReversed().map((u) => (
            <option key={u.secs} value={u.secs}>
              {u.label}
            </option>
          ))}
        </select>
      </div>
    </FieldSet>
  );
}

/** A part of a form that opens and closes, with what it's set to in its heading. */
export function Section({ title, summary, children, open }: { title: string; summary?: ReactNode; children: ReactNode; open?: boolean }) {
  return (
    <details className="section" open={open}>
      <summary>
        <Icon name="chevron" size={14} />
        <span className="section-title">{title}</span>
        {summary && <span className="section-summary">{summary}</span>}
      </summary>
      <div className="section-body">{children}</div>
    </details>
  );
}

export function Callout({ kind = "info", children }: { kind?: "info" | "warn" | "error" | "ok"; children: ReactNode }) {
  return (
    <div className={`callout ${kind}`} role={kind === "error" ? "alert" : undefined}>
      <Icon name={kind === "ok" ? "check" : kind === "info" ? "info" : "warning"} />
      <div>{children}</div>
    </div>
  );
}

export function EmptyState({ icon, title, children }: { icon: IconName; title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <span className="empty-icon">
        <Icon name={icon} size={22} />
      </span>
      <h2>{title}</h2>
      {children}
    </div>
  );
}

// ---- Menus --------------------------------------------------------------------------------------

/** Closes something when Escape is pressed or anything outside `ref` is. */
export function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Element)) latest.current();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      latest.current();
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [open]);
  return ref;
}

// ---- Dialogs and toasts --------------------------------------------------------------------------

type Question = { title: string; body: ReactNode; action: string; danger?: boolean; answer: (yes: boolean) => void };
type Toast = { id: number; text: string; kind: "ok" | "error" | "info"; action?: { label: string; run: () => void } };
type OverlayState = { question?: Question; toasts: Toast[] };

let state: OverlayState = { toasts: [] };
const listeners = new Set<() => void>();
function update(next: Partial<OverlayState>) {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
}

/** Asks before doing something, in the page's own dialog. Resolves to whether to go on. */
export function ask(question: Omit<Question, "answer">): Promise<boolean> {
  state.question?.answer(false);
  return new Promise((resolve) => {
    update({
      question: {
        ...question,
        answer: (yes) => {
          update({ question: undefined });
          resolve(yes);
        },
      },
    });
  });
}

let nextToast = 1;
export function toast(text: string, { kind = "ok", action }: Partial<Pick<Toast, "kind" | "action">> = {}) {
  const id = nextToast++;
  update({ toasts: [...state.toasts.slice(-2), { id, text, kind, action }] });
  setTimeout(() => dismiss(id), kind === "error" ? 9000 : action ? 7000 : 4000);
}
const dismiss = (id: number) => update({ toasts: state.toasts.filter((t) => t.id !== id) });

/** Draws the open dialog and the toasts. Rendered once, at the root. */
export function Overlays() {
  const { question, toasts } = useSyncExternalStore(
    useCallback((l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    }, []),
    () => state,
  );
  return (
    <>
      {question && <Dialog key={question.title} question={question} />}
      <div className="toasts" role="status">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`}>
            <Icon name={t.kind === "ok" ? "check" : t.kind === "error" ? "warning" : "info"} />
            <span>{t.text}</span>
            {t.action && (
              <button
                type="button"
                className="link"
                onClick={() => {
                  dismiss(t.id);
                  t.action!.run();
                }}
              >
                {t.action.label}
              </button>
            )}
            <IconButton icon="close" label="Dismiss" size={14} onClick={() => dismiss(t.id)} />
          </div>
        ))}
      </div>
    </>
  );
}

function Dialog({ question }: { question: Question }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby="dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        question.answer(false);
      }}
      onClick={(e) => {
        if (e.target === ref.current) question.answer(false);
      }}
    >
      <div className="dialog-body">
        <h2 id="dialog-title">{question.title}</h2>
        <div className="muted">{question.body}</div>
        <div className="dialog-actions">
          <button type="button" onClick={() => question.answer(false)}>
            Cancel
          </button>
          <button type="button" className={question.danger ? "danger-solid" : "primary"} autoFocus onClick={() => question.answer(true)}>
            {question.action}
          </button>
        </div>
      </div>
    </dialog>
  );
}
