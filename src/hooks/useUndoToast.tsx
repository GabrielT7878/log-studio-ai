import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

const DURATION_MS = 5000;

interface UndoToast {
  message: string;
  undo?: () => void;
  /** Passou o prazo sem desfazer (ex.: mandar o arquivo para a Lixeira). */
  expire?: () => void;
}

/** Aviso com "Desfazer". `node` é o que desenhar (dentro do diálogo aberto, se houver um). */
export function useUndoToast() {
  const [toast, setToast] = useState<UndoToast | null>(null);
  const current = useRef<UndoToast | null>(null);
  const timer = useRef<number | undefined>(undefined);

  const finish = useCallback((undone: boolean) => {
    const t = current.current;
    current.current = null;
    window.clearTimeout(timer.current);
    setToast(null);
    if (undone) t?.undo?.();
    else t?.expire?.();
  }, []);

  const show = useCallback(
    (message: string, undo?: () => void, expire?: () => void) => {
      finish(false);
      current.current = { message, undo, expire };
      setToast(current.current);
      timer.current = window.setTimeout(() => finish(false), DURATION_MS);
    },
    [finish],
  );

  useEffect(() => () => window.clearTimeout(timer.current), []);

  const node: ReactNode = toast && (
    <div className="tk-toast" role="status">
      <span>{toast.message}</span>
      {toast.undo && <button onClick={() => finish(true)}>Desfazer</button>}
    </div>
  );
  return { show, node };
}
