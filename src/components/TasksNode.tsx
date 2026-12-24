import { ListTodo } from "lucide-react";
import { useTasksVersion } from "../hooks/useTasks";
import { TASKS_MIN_H, TASKS_MIN_W, type NodePatch, type TasksNodeData } from "../lib/canvasNodes";
import { dragPointer } from "../lib/dragPointer";
import { changeTasks, getTasks, moveTask, newTask, parseNewTask, tasksError } from "../lib/tasks";
import { FullscreenButton } from "./FullscreenButton";
import { ResizeHandles, startNodeResize, type ResizeDir } from "./ResizeHandles";
import { TaskBoard, type BoardItem } from "./TaskBoard";

interface Props {
  node: TasksNodeData;
  space: string;
  projectId: string;
  zoom: number;
  selected: boolean;
  onSelect: (id: string) => void;
  onChange: (id: string, patch: NodePatch) => void;
  fullscreen?: boolean;
  onToggleFullscreen?: (id: string) => void;
  onOpenTask: (item: BoardItem) => void;
  onToggleTask: (item: BoardItem) => void;
}

/** Janela Tarefas: o kanban do projeto. As tarefas ficam no projeto; a janela só as mostra. */
export function TasksNode({ node, space, projectId, zoom, selected, onSelect, onChange, fullscreen = false, onToggleFullscreen, onOpenTask, onToggleTask }: Props) {
  useTasksVersion();
  const ref = { space, projectId };
  const tasks = getTasks(ref);
  const error = tasksError(ref);
  const done = tasks?.filter((t) => t.status === "done").length ?? 0;

  const onHeaderDown = (e: React.PointerEvent<HTMLElement>) => {
    onSelect(node.id);
    const { x, y } = node;
    dragPointer(e, (dx, dy) => onChange(node.id, { x: x + dx / zoom, y: y + dy / zoom }));
  };
  const startResize = (e: React.PointerEvent, dir: ResizeDir) => {
    onSelect(node.id);
    startNodeResize(e, dir, node, zoom, onChange, { min: { w: TASKS_MIN_W, h: TASKS_MIN_H } });
  };

  return (
    <div
      className={`canvas-node board-node tasks-node${selected ? " selected" : ""}${fullscreen ? " fullscreen" : ""}`}
      data-node-id={node.id}
      style={
        {
          "--nx": node.x,
          "--ny": node.y,
          "--nw": node.w,
          "--nh": node.h,
          zIndex: selected ? 2 : 1,
        } as React.CSSProperties
      }
      onPointerDown={() => onSelect(node.id)}
    >
      <div className="bd-header" onPointerDown={onHeaderDown}>
        <ListTodo size={14} />
        <span className="bd-title">Tarefas</span>
        {tasks && tasks.length > 0 && (
          <span className="tk-count">
            {done} de {tasks.length} feitas
          </span>
        )}
        {onToggleFullscreen && (
          <FullscreenButton className="bd-fs-btn" size={13} active={fullscreen} onToggle={() => onToggleFullscreen(node.id)} />
        )}
      </div>
      <div className="tk-progress">
        <div style={{ width: `${tasks?.length ? (done / tasks.length) * 100 : 0}%` }} />
      </div>
      <div className="tk-window">
        {tasks ? (
          <TaskBoard
            items={tasks.map((task) => ({ ref, task }))}
            onOpen={onOpenTask}
            onToggle={onToggleTask}
            onMove={(i, status, before) => moveTask(i.ref, i.task.id, status, before)}
            onAdd={(status, raw) => {
              const { text, ...extra } = parseNewTask(raw);
              changeTasks(ref, (l) => [...l, newTask(text, { ...extra, status })]);
            }}
          />
        ) : (
          <div className="tk-message">{error ?? "Carregando tarefas…"}</div>
        )}
      </div>
      <ResizeHandles onStart={startResize} />
    </div>
  );
}
