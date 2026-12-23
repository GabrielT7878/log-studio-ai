import { useEffect } from "react";
import { api } from "../lib/api";
import { flushCanvas } from "./useCanvasNodes";

/** De quanto em quanto tempo verifica se precisa de backup. */
const CHECK_MS = 10 * 60 * 1000;
/** Idade máxima do último backup (segundos) antes de fazer outro. */
const MAX_AGE_S = 60 * 60;
/** De quanto em quanto tempo confere o conteúdo guardado (segundos). */
const VERIFY_AGE_S = 7 * 24 * 60 * 60;

/**
 * Backup automático (se ligado nas Configurações): ao abrir o app e a cada 10 min,
 * faz um backup se o último tiver mais de 1 hora — ou na hora, se o último foi
 * interrompido (queda de energia, app encerrado à força). Uma vez por semana, confere
 * também se o conteúdo guardado está íntegro.
 */
export function useAutoBackup(notify: (msg: string) => void) {
  useEffect(() => {
    let stopped = false;

    const verifyIfDue = async (last: number | null, backup: number | null) => {
      if (backup === null || (last !== null && Date.now() / 1000 - last <= VERIFY_AGE_S)) return;
      try {
        const { damaged } = await api.backupVerify();
        if (stopped || !damaged.length) return;
        notify(`${damaged.length} arquivo(s) dos backups estão danificados e sem conserto. Veja em Configurações → Backup.`);
      } catch (e) {
        // Interrompida (ex.: fechando o app): tenta de novo na próxima vez.
        if (!stopped && !/cancelada|em andamento/.test(String(e))) notify(`A verificação dos backups falhou: ${e}`);
      }
    };

    const check = async () => {
      try {
        const st = await api.backupStatus();
        if (stopped || !st.auto || st.running) return;
        const old = st.lastBackupAt === null || Date.now() / 1000 - st.lastBackupAt > MAX_AGE_S;
        if (!st.needsRecovery && !old) {
          await verifyIfDue(st.lastVerifiedAt, st.lastBackupAt);
          return;
        }
        await flushCanvas();
        const info = await api.backupCreate();
        if (stopped) return;
        const skipped = info.skipped.length ? ` ${info.skipped.length} arquivo(s) em uso ficaram de fora.` : "";
        notify(
          st.needsRecovery
            ? `O último backup foi interrompido; um novo backup foi feito.${skipped}`
            : `Backup automático concluído.${skipped}`,
        );
      } catch (e) {
        // Outro backup (manual ou ao fechar) já está rodando: tudo bem.
        if (!stopped && !String(e).includes("em andamento")) notify(`Backup automático falhou: ${e}`);
      }
    };

    check();
    const id = window.setInterval(check, CHECK_MS);
    return () => {
      stopped = true;
      window.clearInterval(id);
    };
  }, [notify]);
}
