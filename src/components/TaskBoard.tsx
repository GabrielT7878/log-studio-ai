import { Calendar, Check, Flag, Folder, ListTodo, Paperclip, Plus, SquarePen, SquareTerminal } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  dayFromNow,
  dueLabel,
  dueLevel,
  filesOf,
  TASK_COLUMNS,
  TASK_TEXT_MAX,
  type Task,
  type TaskProject,
  type TaskRef,
  type TaskStatus,
} from "../lib/tasks";

/** Uma tarefa no quadro. `project` = mostra de qual projeto ela é (quadro de todos os projetos). */
export interface BoardItem {
  ref: TaskRef;
  task: Task;
  project?: TaskProject;
}

interface Props {
  items: BoardItem[];
  onOpen: (item: BoardItem) => void;
  onToggle: (item: BoardItem) => void;
  /** Solta na coluna `status`, antes da tarefa `beforeId` do mesmo projeto (null = no fim). */
  onMove: (item: BoardItem, status: TaskStatus, beforeId: string | null) => void;
  /** Ausente = sem "Nova tarefa". */
  onAdd?: (status: TaskStatus, text: string) => void;
}

const EASE = "cubic-bezier(.2,.8,.2,1)";
const LIFT_PX = 5;
const keyOf = (i: BoardItem) => `${i.ref.projectId}\n${i.task.id}`;
const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Rola a lista até o fim (sem scrollIntoView, que rolaria também o canvas). */
export const scrollToEnd = (el: Element | null | undefined) =>
  el?.scrollTo({ top: el.scrollHeight, behavior: calm() ? "auto" : "smooth" });

function CardBody({ item, onToggle }: { item: BoardItem; onToggle?: () => void }) {
  const { task: t, project } = item;
  const done = t.status === "done";
  const count = filesOf(t).length;
  const hasNote = !!t.note.trim() || t.subtasks.some((s) => s.note.trim());
  const due = t.due && !done;
  const action = done ? "Reabrir" : "Concluir";
  const meta = (t.priority && !done) || due || t.subtasks.length || hasNote || count || t.fromAgent || project;
  return (
    <>
      <div className="tk-card-top">
        <button
          className="tk-check"
          title={action}
          aria-label={`${action}: ${t.text}`}
          onClick={(e) => {
            e.stopPropagation();
            onToggle?.();
          }}
        >
          <Check strokeWidth={3.5} />
        </button>
        <button className="tk-text">{t.text}</button>
      </div>
      {meta ? (
        <div className="tk-meta">
          {t.priority && !done && (
            <span className="tk-flag" title="Prioridade">
              <Flag />
            </span>
          )}
          {due && (
            <span
              className={`tk-due-${dueLevel(t.due)}`}
              title={`${t.due < dayFromNow() ? "Atrasada" : "Prazo"}: ${t.due.split("-").reverse().join("/")}`}
            >
              <Calendar />
              {dueLabel(t.due)}
            </span>
          )}
          {t.subtasks.length > 0 && (
            <span title="Subtarefas">
              <ListTodo />
              {t.subtasks.filter((s) => s.done).length}/{t.subtasks.length}
            </span>
          )}
          {hasNote && (
            <span title="Tem anotações">
              <SquarePen />
            </span>
          )}
          {count > 0 && (
            <span title="Anexos">
              <Paperclip />
              {count}
            </span>
          )}
          {t.fromAgent && (
            <span title="Criada pelo Claude Code">
              <SquareTerminal />
              Claude
            </span>
          )}
          {project && (
            <span className="tk-project" title={project.projectId}>
              <Folder color={project.color} />
              <em>{project.name}</em>
            </span>
          )}
        </div>
      ) : null}
    </>
  );
}

function NewTaskInput({ onAdd, onClose }: { onAdd: (text: string) => void; onClose: () => void }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.focus({ preventScroll: true }), []);
  return (
    <input
      ref={ref}
      placeholder="Nova tarefa"
      aria-label="Nova tarefa"
      autoComplete="off"
      spellCheck={false}
      maxLength={TASK_TEXT_MAX}
      onKeyDown={(e) => {
        if (e.key === "Escape") return onClose();
        const value = e.currentTarget.value.trim();
        if (e.key !== "Enter" || e.nativeEvent.isComposing || !value) return;
        e.currentTarget.value = "";
        onAdd(value);
      }}
      // Com texto escrito, sair do campo não joga nada fora.
      onBlur={(e) => !e.currentTarget.value.trim() && onClose()}
    />
  );
}

/** Onde o cartão arrastado está: coluna e o cartão que vem depois dele (null = no fim). */
interface Slot {
  status: TaskStatus;
  before: string | null;
}
interface Drag extends Slot {
  key: string;
  width: number;
  height: number;
  fontSize: string;
}

/** Quadro kanban: três colunas; arrastar muda a coluna e a ordem. Medidas em `em` (o zoom do canvas muda a fonte). */
export function TaskBoard({ items, onOpen, onToggle, onMove, onAdd }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const ghost = useRef<HTMLDivElement>(null);
  const [adding, setAdding] = useState<TaskStatus | null>(null);
  const [drag, setDragState] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const setDrag = (d: Drag | null) => {
    dragRef.current = d;
    setDragState(d);
  };
  /** Depois de arrastar, o clique que vem junto não abre a tarefa. */
  const dragged = useRef(false);
  const stop = useRef<() => void>(() => {});
  useEffect(() => () => stop.current(), []);

  // Dados mais recentes, para os ouvintes do arraste.
  const latest = useRef({ items, onMove });
  latest.current = { items, onMove };

  const active = drag && items.find((i) => keyOf(i) === drag.key);
  const column = (status: TaskStatus) => {
    const list = items.filter((i) => i.task.status === status && i !== active);
    if (active && drag.status === status) {
      const at = list.findIndex((i) => keyOf(i) === drag.before);
      list.splice(at < 0 ? list.length : at, 0, active);
    }
    return list;
  };

  // Os cartões deslizam de onde estavam para onde ficaram. Posições dentro da coluna e em `em`:
  // mover ou dar zoom no canvas não conta como mudança.
  const positions = useRef<Map<string, { status: string; top: number }> | null>(null);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const fs = parseFloat(getComputedStyle(el).fontSize) || 14;
    const old = positions.current;
    const now = new Map<string, { status: string; top: number }>();
    el.querySelectorAll<HTMLElement>(".tk-card").forEach((card) => {
      const key = card.dataset.key!;
      const status = card.closest<HTMLElement>(".tk-col")!.dataset.status!;
      const top = card.offsetTop / fs;
      now.set(key, { status, top });
      if (!old || calm() || card.classList.contains("gap")) return;
      const was = old.get(key);
      if (was?.status === status && Math.abs(was.top - top) < 0.05) return;
      // Ainda deslizando da mudança anterior: continua de onde está na tela.
      const t = getComputedStyle(card).transform;
      const moving = t && t !== "none" ? new DOMMatrix(t).m42 : 0;
      card.getAnimations().forEach((a) => a.cancel());
      const from =
        was?.status === status
          ? { transform: `translateY(${(was.top - top) * fs + moving}px)` }
          : { opacity: 0, transform: "scale(.95)" };
      card.animate([from, { opacity: 1, transform: "none" }], { duration: 200, easing: EASE });
    });
    positions.current = now;
  });

  const startPress = (e: React.PointerEvent<HTMLElement>, item: BoardItem) => {
    if (e.button !== 0 || e.pointerType === "touch" || (e.target as HTMLElement).closest(".tk-check") || dragRef.current) return;
    const card = e.currentTarget;
    const press = { x: e.clientX, y: e.clientY };
    const at = { ...press };
    let origin: Slot | null = null; // null = ainda não levantou o cartão
    let ended = false;
    let raf = 0;
    let offset = { x: 0, y: 0 };
    let last = 0;
    let lastX = 0;
    let tilt = 0;
    let size = 1;

    const cards = (col: Element) => [...col.querySelectorAll<HTMLElement>(".tk-card:not(.gap)")];

    const lift = () => {
      const box = card.getBoundingClientRect();
      const next = card.nextElementSibling as HTMLElement | null;
      origin = { status: item.task.status, before: next?.dataset.key ?? null };
      offset = { x: press.x - box.left, y: press.y - box.top };
      lastX = box.left;
      last = performance.now();
      document.documentElement.classList.add("tk-dragging");
      setDrag({ key: keyOf(item), ...origin, width: box.width, height: box.height, fontSize: getComputedStyle(card).fontSize });
      raf = requestAnimationFrame(tick);
    };

    /** Acha a coluna e a posição em que o cartão está. */
    const place = (dt: number) => {
      const d = dragRef.current;
      const board = root.current;
      const gap = board?.querySelector<HTMLElement>(".tk-card.gap");
      if (!d || !board || !gap) return;
      const mid = at.x - offset.x + d.width / 2;
      const distance = (c: Element) => {
        const b = c.getBoundingClientRect();
        return Math.abs(b.left + b.width / 2 - mid);
      };
      const col = [...board.querySelectorAll<HTMLElement>(".tk-col")].reduce((a, c) => (distance(c) < distance(a) ? c : a));
      const box = col.querySelector<HTMLElement>(".tk-cards")!;
      const b = box.getBoundingClientRect();
      if (at.y < b.top + 36) box.scrollTop -= dt * 0.5;
      else if (at.y > b.bottom - 36) box.scrollTop += dt * 0.5;
      // Compara com as posições sem o espaço aberto: assim os cartões não trocam de lugar sozinhos.
      const top = at.y - offset.y - b.top + box.scrollTop;
      const step = gap.offsetHeight + parseFloat(getComputedStyle(gap).marginBottom);
      const shift = (t: HTMLElement) => (gap.parentElement === box && t.offsetTop > gap.offsetTop ? step : 0);
      const next = cards(col).find((t) => t.offsetTop - shift(t) + t.offsetHeight / 2 > top);
      const slot: Slot = { status: col.dataset.status as TaskStatus, before: next?.dataset.key ?? null };
      if (slot.status !== d.status || slot.before !== d.before) setDrag({ ...d, ...slot });
    };

    const tick = (now: number) => {
      if (ended || !dragRef.current) return;
      const dt = Math.min(40, now - last) || 16;
      last = now;
      const x = at.x - offset.x;
      const y = at.y - offset.y;
      const k = 1 - Math.exp(-dt / 70);
      // Inclina conforme a velocidade horizontal e volta a ficar reto quando o mouse para.
      const want = calm() ? 0 : Math.max(-5, Math.min(5, ((x - lastX) / dt) * 4));
      lastX = x;
      tilt += (want - tilt) * k;
      size += ((calm() ? 1 : 1.03) - size) * k;
      if (ghost.current) {
        ghost.current.classList.add("up"); // a sombra aparece aos poucos
        ghost.current.style.transform = `translate(${x}px,${y}px) rotate(${tilt}deg) scale(${size})`;
      }
      place(dt);
      raf = requestAnimationFrame(tick);
    };

    const commit = () => {
      const d = dragRef.current;
      const { items: list, onMove: move } = latest.current;
      const it = d && list.find((i) => keyOf(i) === d.key);
      if (!d || !it || !origin || (d.status === origin.status && d.before === origin.before)) return;
      // No quadro de todos os projetos, a ordem só vale entre tarefas do mesmo projeto.
      const col = list.filter((i) => i.task.status === d.status && i !== it);
      const from = d.before ? col.findIndex((i) => keyOf(i) === d.before) : -1;
      const next = from < 0 ? undefined : col.slice(from).find((i) => i.ref.projectId === it.ref.projectId);
      move(it, d.status, next?.task.id ?? null);
    };

    const end = (save: boolean) => {
      if (ended) return;
      ended = true;
      cleanup();
      if (!origin) return;
      dragged.current = true;
      window.setTimeout(() => (dragged.current = false), 0);
      if (save) place(0);
      else if (dragRef.current) setDrag({ ...dragRef.current, ...origin });
      if (save) commit();
      // No próximo quadro, com o espaço já no lugar final: o cartão encaixa nele.
      requestAnimationFrame(() => {
        const gap = root.current?.querySelector<HTMLElement>(".tk-card.gap");
        const g = ghost.current;
        if (!gap || !g) return setDrag(null);
        const box = gap.parentElement!;
        if (gap.offsetTop < box.scrollTop) box.scrollTop = gap.offsetTop;
        else if (gap.offsetTop + gap.offsetHeight > box.scrollTop + box.clientHeight)
          box.scrollTop = gap.offsetTop + gap.offsetHeight - box.clientHeight;
        const b = gap.getBoundingClientRect();
        g.classList.remove("up");
        g.animate([{ transform: g.style.transform }, { transform: `translate(${b.left}px,${b.top}px)` }], {
          duration: calm() ? 0 : 220,
          easing: EASE,
          fill: "forwards",
        })
          .finished.catch(() => undefined)
          .then(() => setDrag(null));
      });
    };

    const move = (ev: PointerEvent) => {
      at.x = ev.clientX;
      at.y = ev.clientY;
      if (!origin && Math.hypot(at.x - press.x, at.y - press.y) > LIFT_PX) lift();
    };
    const up = (ev: PointerEvent) => {
      at.x = ev.clientX;
      at.y = ev.clientY;
      end(true);
    };
    const cancel = () => end(false);
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || !origin) return;
      ev.preventDefault();
      ev.stopPropagation();
      end(false);
    };
    const cleanup = () => {
      cancelAnimationFrame(raf);
      document.documentElement.classList.remove("tk-dragging");
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", key, true);
    };
    stop.current = () => {
      ended = true;
      cleanup();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", key, true);
  };

  /** Coluna para rolar até o fim depois do próximo desenho (campo aberto ou tarefa criada). */
  const scrollCol = useRef<TaskStatus | null>(null);
  useEffect(() => {
    if (!scrollCol.current) return;
    scrollToEnd(root.current?.querySelector(`[data-status="${scrollCol.current}"] .tk-cards`));
    scrollCol.current = null;
  });

  return (
    <div className="tk-board" ref={root}>
      {TASK_COLUMNS.map(({ status, label }) => {
        const list = column(status);
        return (
          <section key={status} className={`tk-col${drag?.status === status ? " over" : ""}`} data-status={status}>
            <h2>
              {label}
              <b>{list.length}</b>
            </h2>
            <div className="tk-cards fb-scroll">
              {list.map((item) => (
                <div
                  key={keyOf(item)}
                  data-key={keyOf(item)}
                  className={`tk-card${item.task.status === "done" ? " done" : ""}${item === active ? " gap" : ""}`}
                  onPointerDown={(e) => startPress(e, item)}
                  onClick={() => !dragged.current && onOpen(item)}
                >
                  <CardBody item={item} onToggle={() => onToggle(item)} />
                </div>
              ))}
              {list.length === 0 && <div className="tk-none">Arraste uma tarefa para cá</div>}
            </div>
            {onAdd && status !== "done" && (
              <div className="tk-new">
                {adding === status ? (
                  <>
                    <NewTaskInput
                      onClose={() => setAdding(null)}
                      onAdd={(text) => {
                        scrollCol.current = status;
                        onAdd(status, text);
                      }}
                    />
                    <p>Ex.: Gerar versão amanhã ! (prazo e prioridade)</p>
                  </>
                ) : (
                  <button
                    onClick={() => {
                      scrollCol.current = status;
                      setAdding(status);
                    }}
                  >
                    <Plus />
                    Nova tarefa
                  </button>
                )}
              </div>
            )}
          </section>
        );
      })}
      {drag &&
        active &&
        createPortal(
          <div
            ref={ghost}
            className={`tk-card tk-ghost${active.task.status === "done" ? " done" : ""}`}
            style={{ width: drag.width, height: drag.height, fontSize: drag.fontSize }}
          >
            <CardBody item={active} />
          </div>,
          document.body,
        )}
    </div>
  );
}
