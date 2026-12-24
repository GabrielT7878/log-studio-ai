import { useSyncExternalStore } from "react";
import { subscribeTasks, tasksVersion } from "../lib/tasks";

/** Redesenha quando qualquer tarefa muda; leia os dados com as funções de lib/tasks.ts. */
export function useTasksVersion() {
  return useSyncExternalStore(subscribeTasks, tasksVersion);
}
