import { convertFileSrc } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { Check, File, Flag, Paperclip, Pencil, Plus, Save, SquarePen, Trash2, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTasksVersion } from "../hooks/useTasks";
import { api, type Attached } from "../lib/api";
import { IMAGE_FILE_EXT } from "../lib/attachments";
import {
  changeTasks,
  dayFromNow,
  dueLabel,
  dueLevel,
  filesOf,
  findTask,
  newSubtask,
  patchSubtask,
  patchTask,
  releaseFiles,
  TASK_COLUMNS,
  TASK_NOTE_MAX,
  TASK_TEXT_MAX,
  taskPrompt,
  weekday,
  type Subtask,
  type TaskRef,
} from "../lib/tasks";
import { SendToClaudeIcon } from "./SendToClaudeIcon";
import { scrollToEnd } from "./TaskBoard";

const MAX_BYTES = 200 * 1024 * 1024;

/** Terminal do Claude para onde o prompt pode ir. */
export interface ClaudeTarget {
  id: string;
  title: string;
}

/** Prompt confirmado pelo usuário. `terminalId` null = o app escolhe (ou abre um). */
export interface TaskSend {
  ref: TaskRef;
  taskId: string;
  subtaskId: string | null;
  text: string;
  terminalId: string | null;
}

interface Props {
  taskRef: TaskRef;
  taskId: string;
  onClose: () => void;
  onSend: (send: TaskSend) => void;
  /** Terminais do Claude no projeto da tarefa (null = o projeto não está aberto no canvas). */
  targets: ClaudeTarget[] | null;
  /** Texto que não chegou a ser enviado, para não perder o que foi editado. */
  unsent: (taskId: string, subtaskId: string | null) => string | undefined;
  notify: (message: string, undo?: () => void, expire?: () => void) => void;
  toast: ReactNode;
}

/** `<dialog>` modal. Esc e clique fora chamam `onClose` (que pode recusar). */
function Dialog({
  className = "",
  label,
  onClose,
  children,
}: {
  className?: string;
  label: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const downOutside = useRef(false);
  useLayoutEffect(() => {
    const el = ref.current!;
    if (!el.open) el.showModal();
    if (!el.contains(document.activeElement) || document.activeElement?.tagName !== "TEXTAREA") el.focus();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={ref}
      tabIndex={-1}
      aria-label={label}
      className={`tk-dialog ${className}`}
      onCancel={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        e.stopPropagation(); // os atalhos do canvas não valem com o diálogo aberto
        if (e.key !== "Escape") return;
        e.preventDefault();
        onClose();
      }}
      onPointerDown={(e) => {
        e.stopPropagation();
        downOutside.current = e.target === e.currentTarget;
      }}
      onClick={(e) => e.target === e.currentTarget && downOutside.current && onClose()}
    >
      {children}
    </dialog>
  );
}

/** Texto que cresce com o conteúdo. */
function AutoTextarea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement> & { focus?: boolean }) {
  const { focus, ...rest } = props;
  const ref = useRef<HTMLTextAreaElement>(null);
  const fit = () => {
    const el = ref.current!;
    const scroller = el.closest(".tk-body");
    const top = scroller?.scrollTop ?? 0;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
    if (scroller) scroller.scrollTop = top; // encolher para medir mexe na rolagem
  };
  useLayoutEffect(fit, [props.value]);
  // O efeito acima roda antes de o diálogo pai abrir: ainda oculto, o campo mede 0.
  // Mede de novo quando ele ganha largura (e sempre que ela muda, pois o texto requebra).
  useLayoutEffect(() => {
    let width = 0;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width === width) return;
      width = entry.contentRect.width;
      fit();
    });
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, []);
  // Efeito comum (e não de layout): roda depois de o diálogo abrir.
  useEffect(() => {
    if (!focus) return;
    const el = ref.current!;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [focus]);
  return <textarea ref={ref} rows={1} spellCheck={false} {...rest} />;
}

const thumbs = new Map<string, Promise<string>>();
function thumbUrl(r: TaskRef, file: string) {
  const key = `${r.space}\n${r.projectId}\n${file}`;
  let url = thumbs.get(key);
  if (!url) {
    url = api.attachmentSrc(r.space, r.projectId, file).then((path) => convertFileSrc(path));
    url.catch(() => thumbs.delete(key));
    thumbs.set(key, url);
  }
  return url;
}

function FileChip({ taskRef, file, onRemove, onError }: { taskRef: TaskRef; file: Attached; onRemove: () => void; onError: (m: string) => void }) {
  const [src, setSrc] = useState<string | null>(null);
  const image = IMAGE_FILE_EXT.test(file.name);
  useEffect(() => {
    if (!image) return;
    let alive = true;
    thumbUrl(taskRef, file.file)
      .then((u) => alive && setSrc(u))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [taskRef.space, taskRef.projectId, file.file, image]);
  return (
    <div className="tk-file">
      <button
        className="tk-file-open"
        title={`Abrir ${file.name}`}
        onClick={() => api.openAttachment(taskRef.space, taskRef.projectId, file.file).catch((e) => onError(String(e)))}
      >
        {src ? <img src={src} alt="" /> : <i><File size={18} /></i>}
        <span>{file.name}</span>
      </button>
      <button className="tk-x" title="Remover anexo" onClick={onRemove}>
        <X size={14} />
      </button>
    </div>
  );
}

/** Anotações: só leitura até clicar; salva enquanto digita. */
function NoteBox({
  label,
  value,
  onChange,
  onAttach,
  hot,
  children,
}: {
  label: string;
  value: string;
  onChange: (note: string) => void;
  onAttach: () => void;
  hot: boolean;
  children: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const leave = () => {
    setEditing(false);
    box.current?.querySelector("textarea")?.blur();
  };
  return (
    <div ref={box} className={`tk-note${editing ? " editing" : ""}${hot ? " over" : ""}`}>
      <AutoTextarea
        aria-label={label}
        placeholder="Clique para escrever detalhes, links, ideias"
        readOnly={!editing}
        maxLength={TASK_NOTE_MAX}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onFocus={() => setEditing(true)}
        // A pequena espera evita que o botão Salvar suma no meio do clique.
        onBlur={(e) => {
          const el = e.currentTarget;
          window.setTimeout(() => document.activeElement !== el && setEditing(false), 200);
        }}
        onKeyDown={(e) => {
          if (e.key !== "Escape" && !(e.key === "Enter" && (e.ctrlKey || e.metaKey))) return;
          e.preventDefault();
          e.stopPropagation();
          leave();
        }}
      />
      {children}
      <div className="tk-attach">
        <button onClick={onAttach}>
          <Paperclip size={15} />
          Anexar
        </button>
        ou arraste e cole arquivos aqui
        {editing && (
          <button className="tk-save" title="Salvar anotação (Ctrl+Enter)" onClick={leave}>
            <Save size={15} />
            Salvar
          </button>
        )}
      </div>
    </div>
  );
}

/** Anotação na lista: no máximo 2 linhas, com aviso quando há mais. */
function NotePreview({ note }: { note: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current!;
    const measure = () => setCut(el.scrollHeight > el.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [note]);
  return (
    <div className="tk-sub-note">
      <div ref={ref}>{note}</div>
      {cut && <span>Ver anotação completa</span>}
    </div>
  );
}

/** O que está sendo alterado no diálogo de alteração (nada é gravado antes de Salvar). */
interface Draft {
  /** null = título da tarefa. */
  subId: string | null;
  titleOnly: boolean;
  noteFirst: boolean;
  text: string;
  note: string;
  files: Attached[];
}

/** Para onde vai um anexo: subtarefa (id), tarefa (null) ou o rascunho em edição. */
type Owner = string | null | "draft";

/** Detalhes de uma tarefa e os diálogos que abrem por cima: subtarefa, alteração e prompt. */
export function TaskDialogs({ taskRef, taskId, onClose, onSend, targets, unsent, notify, toast }: Props) {
  useTasksVersion();
  const task = findTask(taskRef, taskId);
  const [subId, setSubId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [prompt, setPrompt] = useState<{ subId: string | null; text: string; initial: string; target: string } | null>(null);
  const [warning, setWarning] = useState("");
  const [hot, setHot] = useState<Owner | undefined>(undefined);
  const [newText, setNewText] = useState("");
  const body = useRef<HTMLDivElement>(null);

  // Tarefa que deixou de existir (desfeita pelo agente, projeto excluído…): fecha.
  const gone = !task;
  useEffect(() => {
    if (gone) onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- só quando some
  }, [gone]);

  const sub = subId ? task?.subtasks.find((s) => s.id === subId) : undefined;

  // ---- Anexos ----
  const addFiles = (owner: Owner, added: Attached[]) => {
    if (!added.length) return;
    if (owner === "draft") setDraft((d) => d && { ...d, files: [...d.files, ...added] });
    else if (owner) patchSubtask(taskRef, taskId, owner, (s) => ({ files: [...s.files, ...added] }));
    else patchTask(taskRef, taskId, (t) => ({ files: [...t.files, ...added] }));
  };
  const addPaths = (owner: Owner, paths: string[]) =>
    api
      .importAttachments(taskRef.space, taskRef.projectId, paths)
      .then((l) => addFiles(owner, l))
      .catch((e) => notify(String(e)));
  const pick = async (owner: Owner) => {
    const picked = await openFileDialog({ multiple: true, directory: false, title: "Anexar arquivos" });
    const paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
    if (paths.length) await addPaths(owner, paths);
  };
  const removeFile = (owner: string | null, f: Attached) => {
    const from = owner ? task?.subtasks.find((s) => s.id === owner) : task;
    const at = from?.files.findIndex((x) => x.file === f.file) ?? -1;
    if (at < 0) return;
    const drop = (o: { files: Attached[] }) => ({ files: o.files.filter((x) => x.file !== f.file) });
    const restore = (o: { files: Attached[] }) => ({ files: [...o.files.slice(0, at), f, ...o.files.slice(at)] });
    const change = (fn: typeof drop) =>
      owner ? patchSubtask(taskRef, taskId, owner, fn) : patchTask(taskRef, taskId, fn);
    change(drop);
    notify("Anexo removido", () => change(restore), () => releaseFiles(taskRef, [f]));
  };

  /** Dono de um arquivo colado/solto: o diálogo de cima, ou a subtarefa sob o mouse. */
  const ownerAt = (el: Element | null | undefined): Owner | undefined => {
    if (prompt || (draft && draft.titleOnly)) return undefined;
    if (draft) return "draft";
    return sub?.id ?? el?.closest<HTMLElement>("[data-sub]")?.dataset.sub ?? null;
  };
  const files = useRef({ ownerAt, addFiles, addPaths });
  files.current = { ownerAt, addFiles, addPaths };

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const list = Array.from(e.clipboardData?.files ?? []);
      if (!list.length) return;
      e.preventDefault();
      const owner = files.current.ownerAt(document.querySelector("dialog .tk-sub:hover"));
      if (owner === undefined) return;
      for (const file of list) {
        if (file.size > MAX_BYTES) {
          notify(`"${file.name}" é grande demais (máximo 200 MB).`);
          continue;
        }
        file
          .arrayBuffer()
          .then((b) => api.saveAttachment(taskRef.space, taskRef.projectId, file.name || "imagem.png", new Uint8Array(b)))
          .then((a) => files.current.addFiles(owner, [a]))
          .catch((err) => notify(String(err)));
      }
    };
    document.addEventListener("paste", onPaste);

    let unlisten: (() => void) | undefined;
    let disposed = false;
    getCurrentWebview()
      .onDragDropEvent(({ payload: ev }) => {
        if (ev.type === "leave") return setHot(undefined);
        const dpr = window.devicePixelRatio || 1; // a posição vem em pixels físicos
        const owner = files.current.ownerAt(document.elementFromPoint(ev.position.x / dpr, ev.position.y / dpr));
        if (ev.type !== "drop") return setHot(owner);
        setHot(undefined);
        if (owner !== undefined && ev.paths.length) void files.current.addPaths(owner, ev.paths);
      })
      .then((fn) => (disposed ? fn() : (unlisten = fn)))
      .catch((e) => console.warn(e));
    return () => {
      disposed = true;
      unlisten?.();
      document.removeEventListener("paste", onPaste);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- o resto vem por refs
  }, [taskRef.space, taskRef.projectId]);

  if (!task) return null;

  // ---- Alterar (título, ou subtarefa inteira) ----
  const edit = (s: Subtask | null, titleOnly: boolean, noteFirst = false) => {
    const o = s ?? task;
    setWarning("");
    setDraft({ subId: s?.id ?? null, titleOnly, noteFirst, text: o.text, note: o.note, files: o.files });
  };
  const draftText = draft?.text.replace(/\s*\n\s*/g, " ").trim() ?? "";
  const original = draft && (draft.subId ? task.subtasks.find((s) => s.id === draft.subId) : task);
  const cancelDraft = () => {
    // Anexos que só existiam no rascunho.
    if (draft && original) {
      const kept = new Set(original.files.map((f) => f.file));
      releaseFiles(taskRef, draft.files.filter((f) => !kept.has(f.file)));
    }
    setDraft(null);
  };
  const closeDraft = () => {
    if (!draft || !original) return setDraft(null);
    const same =
      draftText === original.text &&
      draft.note === original.note &&
      draft.files.map((f) => f.file).join() === original.files.map((f) => f.file).join();
    if (same) setDraft(null);
    else setWarning("Há alterações não salvas");
  };
  const saveDraft = () => {
    if (!draft || !original || !draftText) return;
    const patch = draft.titleOnly ? { text: draftText } : { text: draftText, note: draft.note, files: draft.files };
    const removed = original.files.filter((f) => !draft.files.some((x) => x.file === f.file));
    if (draft.subId) patchSubtask(taskRef, taskId, draft.subId, patch);
    else patchTask(taskRef, taskId, patch);
    if (!draft.titleOnly) releaseFiles(taskRef, removed);
    setDraft(null);
  };

  // ---- Mandar para o Claude: sempre passa pela revisão do prompt ----
  const review = (s: Subtask | null) => {
    const initial = taskPrompt(task, s ?? undefined);
    setWarning("");
    setPrompt({ subId: s?.id ?? null, initial, text: unsent(taskId, s?.id ?? null) ?? initial, target: targets?.[0]?.id ?? "" });
  };
  const closePrompt = () => {
    if (prompt && prompt.text !== prompt.initial) setWarning("O prompt foi alterado. Cancelar descarta.");
    else setPrompt(null);
  };
  const send = () => {
    if (!prompt?.text.trim()) return;
    const terminalId = targets?.some((t) => t.id === prompt.target) ? prompt.target : null;
    onSend({ ref: taskRef, taskId, subtaskId: prompt.subId, text: prompt.text.trim(), terminalId });
  };

  // ---- Excluir ----
  const removeTask = () => {
    let at = 0;
    changeTasks(taskRef, (l) => {
      at = l.findIndex((t) => t.id === taskId);
      return l.filter((t) => t.id !== taskId);
    });
    onClose();
    notify(
      "Tarefa excluída",
      () => changeTasks(taskRef, (l) => [...l.slice(0, at), task, ...l.slice(at)]),
      () => releaseFiles(taskRef, filesOf(task)),
    );
  };
  const removeSub = (s: Subtask) => {
    const at = task.subtasks.indexOf(s);
    setSubId(null);
    patchTask(taskRef, taskId, (t) => ({ subtasks: t.subtasks.filter((x) => x.id !== s.id) }));
    notify(
      "Subtarefa excluída",
      () => patchTask(taskRef, taskId, (t) => ({ subtasks: [...t.subtasks.slice(0, at), s, ...t.subtasks.slice(at)] })),
      () => releaseFiles(taskRef, s.files),
    );
  };

  const addSub = () => {
    const text = newText.trim();
    if (!text) return;
    patchTask(taskRef, taskId, (t) => ({ subtasks: [...t.subtasks, newSubtask(text)] }));
    setNewText("");
    requestAnimationFrame(() => scrollToEnd(body.current));
  };

  const fileList = (owner: string | null, list: Attached[], className = "tk-files") =>
    list.length > 0 && (
      <div className={className} onClick={(e) => e.stopPropagation()}>
        {list.map((f) => (
          <FileChip key={f.file} taskRef={taskRef} file={f} onRemove={() => removeFile(owner, f)} onError={notify} />
        ))}
      </div>
    );

  const done = task.status === "done";
  const toggleSub = (s: Subtask) => patchSubtask(taskRef, taskId, s.id, { done: !s.done });
  const top = prompt ? "prompt" : draft ? "draft" : sub ? "sub" : "task";
  // O diálogo de cima bloqueia o resto da página: o aviso precisa estar dentro dele.
  const toastIn = (name: typeof top) => top === name && toast;

  return (
    <>
      <Dialog label="Detalhes da tarefa" className={`tk-detail${done ? " done" : ""}`} onClose={onClose}>
        <div className="tk-head">
          <button
            className="tk-check"
            title={done ? "Reabrir" : "Concluir"}
            onClick={() => patchTask(taskRef, taskId, { status: done ? "todo" : "done" })}
          >
            <Check size={14} strokeWidth={3.5} />
          </button>
          <h2>{task.text}</h2>
          <button className="tk-x" title="Alterar título" onClick={() => edit(null, true)}>
            <Pencil size={16} />
          </button>
          <button className="tk-x tk-close" title="Fechar (Esc)" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className="tk-body" ref={body}>
          <div className="tk-controls">
            <div className="tk-seg">
              {TASK_COLUMNS.map((c) => (
                <button
                  key={c.status}
                  data-status={c.status}
                  className={task.status === c.status ? "on" : ""}
                  aria-pressed={task.status === c.status}
                  onClick={() => patchTask(taskRef, taskId, { status: c.status })}
                >
                  {c.single}
                </button>
              ))}
            </div>
            <button
              className={`tk-chip tk-priority${task.priority ? " on" : ""}`}
              aria-pressed={task.priority}
              onClick={() => patchTask(taskRef, taskId, { priority: !task.priority })}
            >
              <Flag size={16} />
              Prioridade
            </button>
            <label className={`tk-chip${task.due && !done && task.due < dayFromNow() ? " late" : ""}`}>
              Prazo
              <input type="date" value={task.due} max="9999-12-31" onChange={(e) => patchTask(taskRef, taskId, { due: e.target.value })} />
            </label>
            {task.due && (
              <span className={`tk-chip tk-when${done ? "" : ` tk-due-${dueLevel(task.due)}`}`}>
                {done ? weekday(task.due) : dueLabel(task.due)}
              </span>
            )}
          </div>

          <h3>Anotações</h3>
          <NoteBox
            label="Anotações"
            value={task.note}
            onChange={(note) => patchTask(taskRef, taskId, { note })}
            onAttach={() => void pick(null).catch((e) => notify(String(e)))}
            hot={hot === null}
          >
            {fileList(null, task.files)}
          </NoteBox>

          <h3>
            Subtarefas{" "}
            {task.subtasks.length > 0 && (
              <b>
                {task.subtasks.filter((s) => s.done).length} de {task.subtasks.length}
              </b>
            )}
          </h3>
          {task.subtasks.map((s) => (
            <div
              key={s.id}
              data-sub={s.id}
              className={`tk-sub${s.done ? " done" : ""}${hot === s.id ? " over" : ""}`}
              onClick={(e) => {
                const button = (e.target as HTMLElement).closest("button");
                if (!button || button.classList.contains("tk-sub-text")) setSubId(s.id);
              }}
            >
              <button
                className="tk-check"
                title={s.done ? "Reabrir" : "Concluir"}
                aria-label={`${s.done ? "Reabrir" : "Concluir"}: ${s.text}`}
                onClick={() => toggleSub(s)}
              >
                <Check size={11} strokeWidth={3.5} />
              </button>
              <div className="tk-sub-main">
                <button className="tk-sub-text" title="Ver a subtarefa inteira">
                  {s.text}
                </button>
                {s.note.trim() && <NotePreview note={s.note.trim()} />}
                {fileList(s.id, s.files, "tk-files small")}
              </div>
              {!s.done && (
                <button className="tk-x" title="Mandar só esta subtarefa para o Claude Code" onClick={() => review(s)}>
                  <SendToClaudeIcon size={17} />
                </button>
              )}
              {!s.note.trim() && (
                <button className="tk-x" title="Anotar" onClick={() => edit(s, false, true)}>
                  <SquarePen size={15} />
                </button>
              )}
              <button className="tk-x" title="Alterar subtarefa" onClick={() => edit(s, false)}>
                <Pencil size={15} />
              </button>
              <button className="tk-x" title="Anexar" onClick={() => void pick(s.id).catch((e) => notify(String(e)))}>
                <Paperclip size={15} />
              </button>
              <button className="tk-x danger" title="Excluir subtarefa" onClick={() => removeSub(s)}>
                <Trash2 size={15} />
              </button>
            </div>
          ))}
          <label className="tk-sub-add">
            <Plus size={16} />
            <input
              placeholder="Nova subtarefa"
              aria-label="Nova subtarefa"
              autoComplete="off"
              spellCheck={false}
              maxLength={TASK_TEXT_MAX}
              value={newText}
              onChange={(e) => setNewText(e.target.value)}
              onFocus={() => scrollToEnd(body.current)}
              onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && addSub()}
            />
          </label>
        </div>

        <div className="tk-foot">
          <button onClick={removeTask}>
            <Trash2 size={16} />
            Excluir
          </button>
          {!done && (
            <button className="tk-go" onClick={() => review(null)}>
              <SendToClaudeIcon size={21} />
              {task.subtasks.length ? "Mandar tudo para o Claude Code" : "Mandar para o Claude Code"}
            </button>
          )}
        </div>
        {toastIn("task")}
      </Dialog>

      {sub && (
        <Dialog label="Subtarefa" className={`tk-subtask${sub.done ? " done" : ""}`} onClose={() => setSubId(null)}>
          <div className="tk-of">Subtarefa de: {task.text}</div>
          <div className="tk-head">
            <button className="tk-check" title={sub.done ? "Reabrir" : "Concluir"} onClick={() => toggleSub(sub)}>
              <Check size={14} strokeWidth={3.5} />
            </button>
            <h2>{sub.text}</h2>
            <button className="tk-x" title="Alterar título" onClick={() => edit(sub, true)}>
              <Pencil size={16} />
            </button>
            <button className="tk-x tk-close" title="Fechar (Esc)" onClick={() => setSubId(null)}>
              <X size={18} />
            </button>
          </div>
          <div className="tk-body">
            <h3>Anotações</h3>
            <NoteBox
              label="Anotações da subtarefa"
              value={sub.note}
              onChange={(note) => patchSubtask(taskRef, taskId, sub.id, { note })}
              onAttach={() => void pick(sub.id).catch((e) => notify(String(e)))}
              hot={hot === sub.id}
            >
              {fileList(sub.id, sub.files)}
            </NoteBox>
          </div>
          <div className="tk-foot">
            <button onClick={() => removeSub(sub)}>
              <Trash2 size={16} />
              Excluir
            </button>
            {!sub.done && (
              <button className="tk-go" onClick={() => review(sub)}>
                <SendToClaudeIcon size={21} />
                Mandar só esta subtarefa
              </button>
            )}
          </div>
          {toastIn("sub")}
        </Dialog>
      )}

      {draft && (
        <Dialog label={draft.titleOnly ? "Alterar título" : "Alterar subtarefa"} className="tk-form tk-edit" onClose={closeDraft}>
          <h2>{draft.titleOnly ? "Alterar título" : "Alterar subtarefa"}</h2>
          <label>
            {draft.titleOnly ? "Título" : "Subtarefa"}
            <AutoTextarea
              focus={!draft.noteFirst}
              maxLength={TASK_TEXT_MAX}
              value={draft.text}
              onChange={(e) => {
                setWarning("");
                setDraft({ ...draft, text: e.target.value });
              }}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                e.preventDefault();
                saveDraft();
              }}
            />
          </label>
          {!draft.titleOnly && (
            <>
              <label>
                Anotações
                <AutoTextarea
                  className="tk-tall"
                  focus={draft.noteFirst}
                  placeholder="Escreva detalhes, links, ideias"
                  maxLength={TASK_NOTE_MAX}
                  value={draft.note}
                  onChange={(e) => {
                    setWarning("");
                    setDraft({ ...draft, note: e.target.value });
                  }}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey)) return;
                    e.preventDefault();
                    saveDraft();
                  }}
                />
              </label>
              <div className={`tk-edit-files${hot === "draft" ? " over" : ""}`}>
                {draft.files.length > 0 && (
                  <div className="tk-files small">
                    {draft.files.map((f) => (
                      <FileChip
                        key={f.file}
                        taskRef={taskRef}
                        file={f}
                        onRemove={() => setDraft({ ...draft, files: draft.files.filter((x) => x !== f) })}
                        onError={notify}
                      />
                    ))}
                  </div>
                )}
                <div className="tk-attach">
                  <button onClick={() => void pick("draft").catch((e) => notify(String(e)))}>
                    <Paperclip size={15} />
                    Anexar
                  </button>
                  ou arraste e cole arquivos aqui
                </div>
              </div>
            </>
          )}
          <div className="tk-foot">
            <p role="status">{warning}</p>
            <button onClick={cancelDraft}>Cancelar</button>
            <button className="tk-go" title="Salvar (Ctrl+Enter)" disabled={!draftText} onClick={saveDraft}>
              <Save size={16} />
              Salvar
            </button>
          </div>
          {toastIn("draft")}
        </Dialog>
      )}

      {prompt && (
        <Dialog label="Revisar e mandar" className="tk-form tk-prompt" onClose={closePrompt}>
          <h2>Revisar e mandar</h2>
          <p className="tk-hint">É isto que o Claude Code vai receber. Mude o que quiser antes de mandar.</p>
          <label>
            Prompt
            <AutoTextarea
              className="tk-tall"
              focus
              value={prompt.text}
              onChange={(e) => {
                setWarning("");
                setPrompt({ ...prompt, text: e.target.value });
              }}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey)) return;
                e.preventDefault();
                send();
              }}
            />
          </label>
          {targets && targets.length > 1 ? (
            <label className="tk-target">
              Terminal
              <select value={prompt.target} onChange={(e) => setPrompt({ ...prompt, target: e.target.value })}>
                {targets.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p className="tk-hint tk-where">
              {targets === null
                ? "O projeto desta tarefa será aberto no canvas."
                : targets.length === 1
                  ? `Vai para o terminal “${targets[0].title}”.`
                  : "Um terminal novo do Claude Code será aberto."}
            </p>
          )}
          <div className="tk-foot">
            <p role="status">{warning}</p>
            <button onClick={() => setPrompt(null)}>Cancelar</button>
            <button className="tk-go" title="Mandar (Ctrl+Enter)" disabled={!prompt.text.trim()} onClick={send}>
              <SendToClaudeIcon size={21} />
              Mandar
            </button>
          </div>
          {toastIn("prompt")}
        </Dialog>
      )}
    </>
  );
}
