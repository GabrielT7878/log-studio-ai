import { useState } from "react";
import { useTasksVersion } from "../hooks/useTasks";
import { dayFromNow, getTasks, moveTask, taskProjects, tasksError, type Task } from "../lib/tasks";
import { TaskBoard, type BoardItem } from "./TaskBoard";

const FILTERS: Record<string, (t: Task) => boolean> = {
  Todas: () => true,
  "Para hoje": (t) => !!t.due && t.due <= dayFromNow() && t.status !== "done",
  Prioridade: (t) => t.priority && t.status !== "done",
};

/** Tarefas de todos os projetos do espaço, por cima do canvas. */
export function AllTasks({ onOpenTask, onToggleTask }: { onOpenTask: (item: BoardItem) => void; onToggleTask: (item: BoardItem) => void }) {
  useTasksVersion();
  const [tab, setTab] = useState("Todas");
  const projects = taskProjects();
  const broken = projects.filter((p) => tasksError(p));
  const items = projects.flatMap((project) =>
    (getTasks(project) ?? [])
      .filter(FILTERS[tab])
      .map((task): BoardItem => ({ ref: { space: project.space, projectId: project.projectId }, task, project })),
  );
  return (
    <section className="tk-all" aria-label="Tarefas de todos os projetos">
      <header>
        <h1>Tarefas</h1>
        <div className="tk-tabs">
          {Object.keys(FILTERS).map((name) => (
            <button key={name} className={name === tab ? "on" : ""} aria-pressed={name === tab} onClick={() => setTab(name)}>
              {name}
            </button>
          ))}
        </div>
      </header>
      {broken.map((p) => (
        <p key={p.projectId} className="tk-broken" role="alert">
          {p.name}: {tasksError(p)}
        </p>
      ))}
      <TaskBoard
        key={tab}
        items={items}
        onOpen={onOpenTask}
        onToggle={onToggleTask}
        onMove={(i, status, before) => moveTask(i.ref, i.task.id, status, before)}
      />
    </section>
  );
}
