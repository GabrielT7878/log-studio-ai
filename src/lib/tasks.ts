// Tarefas (kanban) dos projetos: tipos, validação, datas, prompt para o Claude e a cópia em
// memória do que está em `<projeto>/.logstudio/tarefas.json` (salva com uma pequena espera).
// As tarefas são do projeto, não da janela: excluir a janela Tarefas não as apaga.

import { api, type Attached } from "./api";
import { ATTACHMENT_FILE } from "./canvasNodes";

export type TaskStatus = "todo" | "doing" | "done";

export interface Subtask {
  id: string;
  text: string;
  done: boolean;
  note: string;
  files: Attached[];
}

export interface Task {
  id: string;
  text: string;
  status: TaskStatus;
  /** "AAAA-MM-DD" ou "" (sem prazo). */
  due: string;
  priority: boolean;
  /** Criada pelo agente (Claude Code). */
  fromAgent: boolean;
  note: string;
  subtasks: Subtask[];
  /** Arquivos em `.logstudio/anexos/`. */
  files: Attached[];
}

export const TASK_COLUMNS: { status: TaskStatus; label: string; single: string }[] = [
  { status: "todo", label: "A fazer", single: "A fazer" },
  { status: "doing", label: "Fazendo", single: "Fazendo" },
  { status: "done", label: "Feitas", single: "Feita" },
];

export const TASK_TEXT_MAX = 1000;
export const TASK_NOTE_MAX = 50_000;

export const newSubtask = (text: string): Subtask => ({
  id: crypto.randomUUID(),
  text: text.slice(0, TASK_TEXT_MAX),
  done: false,
  note: "",
  files: [],
});

export const newTask = (text: string, extra: Partial<Omit<Task, "id" | "text">> = {}): Task => ({
  id: crypto.randomUUID(),
  text: text.slice(0, TASK_TEXT_MAX),
  status: "todo",
  due: "",
  priority: false,
  fromAgent: false,
  note: "",
  subtasks: [],
  files: [],
  ...extra,
});

/** Todos os arquivos da tarefa e das subtarefas. */
export const filesOf = (t: Task): Attached[] => [...t.files, ...t.subtasks.flatMap((s) => s.files)];

// ---------------- Validação ----------------

const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
const list = (v: unknown) =>
  (Array.isArray(v) ? v : []).filter((x): x is Record<string, unknown> => !!x && typeof x === "object");

const files = (v: unknown): Attached[] =>
  list(v).flatMap((f) =>
    typeof f.file === "string" && ATTACHMENT_FILE.test(f.file)
      ? [{ file: f.file, name: text(f.name, 200) || f.file, size: typeof f.size === "number" && f.size >= 0 ? f.size : 0 }]
      : [],
  );

/** Data existente no formato "AAAA-MM-DD". */
export function isDate(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T12:00:00`);
  return !Number.isNaN(d.getTime()) && iso(d) === v;
}

/** Valida o que veio do disco (descarta itens malformados e ids repetidos). */
export function sanitizeTasks(raw: unknown): Task[] {
  const seen = new Set<string>();
  const fresh = (id: unknown): id is string => {
    if (typeof id !== "string" || !id || seen.has(id)) return false;
    seen.add(id);
    return true;
  };
  return list(raw).flatMap((o): Task[] => {
    if (!fresh(o.id)) return [];
    return [
      {
        id: o.id,
        text: text(o.text, TASK_TEXT_MAX) || "Sem título",
        status: o.status === "doing" || o.status === "done" ? o.status : "todo",
        due: isDate(o.due) ? o.due : "",
        priority: o.priority === true,
        fromAgent: o.fromAgent === true,
        note: text(o.note, TASK_NOTE_MAX),
        files: files(o.files),
        subtasks: list(o.subtasks).flatMap((s): Subtask[] =>
          fresh(s.id)
            ? [
                {
                  id: s.id,
                  text: text(s.text, TASK_TEXT_MAX) || "Sem título",
                  done: s.done === true,
                  note: text(s.note, TASK_NOTE_MAX),
                  files: files(s.files),
                },
              ]
            : [],
        ),
      },
    ];
  });
}

// ---------------- Datas ----------------

function iso(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Data de hoje (+ `offset` dias), "AAAA-MM-DD". */
export function dayFromNow(offset = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return iso(d);
}

// Ao meio-dia: o horário de verão não muda a conta dos dias.
const noon = (d: string) => new Date(`${d}T12:00:00`);
const daysTo = (d: string) => Math.round((noon(d).getTime() - noon(dayFromNow()).getTime()) / 864e5);

/** Cor do prazo: "now" hoje ou atrasado, "soon" amanhã, "later" mais de 1 dia. */
export function dueLevel(d: string): "now" | "soon" | "later" {
  const n = daysTo(d);
  return n <= 0 ? "now" : n === 1 ? "soon" : "later";
}

export const weekday = (d: string) => noon(d).toLocaleDateString("pt-BR", { weekday: "long" });

/** "sexta-feira (Em 2 dias)" */
export function dueLabel(d: string) {
  const n = daysTo(d);
  const when =
    n === 0 ? "Hoje" : n === 1 ? "Amanhã" : n === -1 ? "Ontem" : n > 0 ? `Em ${n} dias` : `Há ${-n} dias`;
  return `${weekday(d)} (${when})`;
}

/** "Gerar versão amanhã !" → texto, prazo (hoje, amanhã, dd/mm) e prioridade (!). */
export function parseNewTask(raw: string): { text: string; due: string; priority: boolean } {
  let rest = raw.trim();
  let due = "";
  let priority = false;
  for (let i = 0; i < 2; i++) {
    let m: RegExpMatchArray | null;
    if ((m = rest.match(/^(.+?)\s*!$/))) {
      priority = true;
      rest = m[1];
    } else if ((m = rest.match(/^(.+)\s(hoje|amanh[ãa])$/i))) {
      due = dayFromNow(/hoje/i.test(m[2]) ? 0 : 1);
      rest = m[1];
    } else if ((m = rest.match(/^(.+)\s(\d{1,2})\/(\d{1,2})$/))) {
      const at = (year: number) => `${year}-${m![3].padStart(2, "0")}-${m![2].padStart(2, "0")}`;
      const year = new Date().getFullYear();
      // Data que já passou neste ano: é do ano que vem.
      const date = at(year) >= dayFromNow() ? at(year) : at(year + 1);
      if (!isDate(date)) break;
      due = date;
      rest = m[1];
    }
  }
  return { text: rest.trim(), due, priority };
}

// ---------------- Prompt ----------------

export const attachmentPath = (f: Attached) => `.logstudio/anexos/${f.file}`;

/** Texto para o Claude: a tarefa inteira ou, com `only`, uma subtarefa (com o título da tarefa como contexto). */
export function taskPrompt(t: Task, only?: Subtask): string {
  const paths = (l: Attached[]) => l.map(attachmentPath).join(", ");
  const attached = (l: Attached[]) => (l.length ? `(anexos: ${paths(l)})` : "");
  const box = (s: Subtask) => (s.done ? "[x]" : "[ ]");
  const out: string[] = [];
  if (only) {
    out.push(`## Tarefa: ${t.text}`, "## Fazer agora só esta subtarefa:", `- ${box(only)} ${only.text}`, attached(only.files));
    if (only.note.trim()) out.push("## Anotações da subtarefa:", only.note.trim());
  } else {
    out.push(`Tarefa: ${t.text}`);
    if (t.note.trim()) out.push(`Anotações:\n${t.note.trim()}`);
    if (t.files.length) out.push(`Anexos: ${paths(t.files)}`);
    if (t.subtasks.length) {
      // As anotações de cada subtarefa ficam recuadas embaixo dela.
      const lines = t.subtasks.map((s) => {
        const note = s.note.trim() ? `\nAnotações:\n${s.note.trim()}`.replace(/\n/g, "\n    ") : "";
        return [box(s), s.text, attached(s.files)].filter(Boolean).join(" ") + note;
      });
      out.push(`Subtarefas:\n${lines.join("\n")}`);
    }
  }
  return out.filter(Boolean).join("\n\n");
}

// ---------------- Cópia em memória ----------------

export interface TaskRef {
  space: string;
  projectId: string;
}

/** Projeto do espaço aberto (para o quadro de todos os projetos). */
export interface TaskProject extends TaskRef {
  name: string;
  color: string;
}

interface Entry {
  ref: TaskRef;
  tasks: Task[];
  /** O arquivo não pôde ser lido: não altera, para não gravar por cima. */
  error: string | null;
  /** Aumenta a cada alteração (para uma leitura antiga do disco não passar por cima). */
  rev: number;
  /** Há alteração ainda não salva. */
  dirty: boolean;
  timer: number | undefined;
  saving: Promise<void> | null;
}

const SAVE_DELAY_MS = 300;
const keyOf = (r: TaskRef) => `${r.space}\n${r.projectId}`;

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let projects: TaskProject[] = [];
let version = 0;
let reportError: (message: string) => void = (m) => console.warn(m);

function notify() {
  version++;
  listeners.forEach((fn) => fn());
}

export function subscribeTasks(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
export const tasksVersion = () => version;

/** Quem mostra os erros de salvar/carregar. */
export function onTasksError(fn: (message: string) => void) {
  reportError = fn;
}

/** Tarefas do projeto (null = ainda carregando ou não foi possível ler). */
export function getTasks(r: TaskRef): Task[] | null {
  const e = entries.get(keyOf(r));
  return e && !e.error ? e.tasks : null;
}
export const tasksError = (r: TaskRef) => entries.get(keyOf(r))?.error ?? null;
export const findTask = (r: TaskRef, id: string) => getTasks(r)?.find((t) => t.id === id);

export const taskProjects = () => projects;
export function setTaskProjects(list: TaskProject[]) {
  projects = list;
  notify();
}

let loadSeq = 0;

/** Lê do disco as tarefas de todos os projetos do espaço (ao abrir e quando os projetos mudam). */
export async function loadTasks(space: string) {
  const seq = ++loadSeq;
  // O que mudar (ou ainda estiver por salvar) durante a leitura vale mais do que o disco.
  const revs = new Map([...entries].map(([k, e]) => [k, e.dirty || e.saving ? -1 : e.rev]));
  let loaded: Awaited<ReturnType<typeof api.tasksLoad>>;
  try {
    loaded = await api.tasksLoad(space);
  } catch (e) {
    if (seq === loadSeq) reportError(String(e));
    return;
  }
  if (seq !== loadSeq) return;
  const found = new Set<string>();
  for (const p of loaded) {
    const ref = { space, projectId: p.id };
    const key = keyOf(ref);
    found.add(key);
    const old = entries.get(key);
    if (old && old.rev !== revs.get(key)) continue;
    entries.set(key, {
      ref,
      tasks: sanitizeTasks(p.tasks),
      error: p.error,
      rev: (old?.rev ?? 0) + 1,
      dirty: false,
      timer: undefined,
      saving: null,
    });
  }
  // Projetos que não existem mais (excluídos, renomeados ou movidos).
  for (const [key, e] of entries) {
    if (e.ref.space !== space || found.has(key)) continue;
    window.clearTimeout(e.timer);
    entries.delete(key);
  }
  notify();
}

/** Salva o que falta deste projeto. Um salvamento por vez, para o mais novo ser sempre o último. */
async function save(e: Entry): Promise<void> {
  window.clearTimeout(e.timer);
  while (e.saving) await e.saving;
  if (!e.dirty) return;
  e.dirty = false;
  e.saving = api
    .tasksSave(e.ref.space, e.ref.projectId, e.tasks)
    .catch((err) => {
      e.dirty = true; // tenta de novo na próxima alteração (ou ao fechar)
      reportError(String(err));
    })
    .finally(() => {
      e.saving = null;
    });
  await e.saving;
}

/** Salva já tudo o que estiver pendente e espera terminar. */
export async function flushTasks() {
  await Promise.all([...entries.values()].map((e) => (e.dirty || e.saving ? save(e) : undefined)));
}

/** Altera as tarefas do projeto. false = não carregadas (nada mudou). */
export function changeTasks(r: TaskRef, fn: (tasks: Task[]) => Task[]): boolean {
  const e = entries.get(keyOf(r));
  if (!e || e.error) return false;
  const next = fn(e.tasks);
  if (next === e.tasks) return true;
  e.tasks = next;
  e.rev++;
  e.dirty = true;
  window.clearTimeout(e.timer);
  e.timer = window.setTimeout(() => void save(e), SAVE_DELAY_MS);
  notify();
  return true;
}

export const patchTask = (r: TaskRef, id: string, patch: Partial<Task> | ((t: Task) => Partial<Task>)) =>
  changeTasks(r, (l) => l.map((t) => (t.id === id ? { ...t, ...(typeof patch === "function" ? patch(t) : patch) } : t)));

export const patchSubtask = (r: TaskRef, id: string, subId: string, patch: Partial<Subtask> | ((s: Subtask) => Partial<Subtask>)) =>
  patchTask(r, id, (t) => ({
    subtasks: t.subtasks.map((s) => (s.id === subId ? { ...s, ...(typeof patch === "function" ? patch(s) : patch) } : s)),
  }));

/** Coloca a tarefa na coluna `status`, antes de `beforeId` (null = no fim). */
export const moveTask = (r: TaskRef, id: string, status: TaskStatus, beforeId: string | null) =>
  changeTasks(r, (l) => {
    const task = l.find((t) => t.id === id);
    if (!task) return l;
    const rest = l.filter((t) => t.id !== id);
    const at = beforeId ? rest.findIndex((t) => t.id === beforeId) : -1;
    rest.splice(at < 0 ? rest.length : at, 0, { ...task, status });
    return rest;
  });

/** Manda para a Lixeira os anexos que nenhuma tarefa usa mais (depois do prazo de desfazer). */
export function releaseFiles(r: TaskRef, list: Attached[]) {
  const tasks = getTasks(r);
  if (!tasks) return; // projeto renomeado/movido enquanto isso: deixa os arquivos onde estão
  const used = new Set(tasks.flatMap(filesOf).map((f) => f.file));
  for (const f of list) {
    if (!used.has(f.file)) api.deleteAttachment(r.space, r.projectId, f.file).catch((e) => console.warn(e));
  }
}

// Fechar/recarregar o app: tenta salvar o que estiver pendente.
window.addEventListener("beforeunload", () => void flushTasks());
