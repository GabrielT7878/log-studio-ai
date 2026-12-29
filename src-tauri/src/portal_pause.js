// Roda em toda página aberta num Portal (iframe), antes dos scripts dela: deixa o app pausar as
// animações (requestAnimationFrame, ex.: three.js) quando o Portal não está à vista ou o canvas
// está em movimento. A página não recarrega nem perde o estado: os quadros pedidos na pausa ficam
// guardados e seguem depois, como numa aba em segundo plano. Quem manda é `lib/portalPause.ts`.
(() => {
  if (window === window.top) return; // o próprio app
  const raf = window.requestAnimationFrame.bind(window);
  const caf = window.cancelAnimationFrame.bind(window);
  const running = new Map(); // id → id do navegador
  const waiting = new Map(); // id → função, à espera do fim da pausa
  let paused = false;
  let last = 0;

  const ask = (id, fn) => {
    running.set(
      id,
      raf((time) => {
        running.delete(id);
        if (paused) waiting.set(id, fn);
        else fn(time);
      }),
    );
  };
  window.requestAnimationFrame = (fn) => {
    if (typeof fn !== "function") return raf(fn); // o navegador dá o erro de sempre
    const id = ++last;
    if (paused) waiting.set(id, fn);
    else ask(id, fn);
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    waiting.delete(id);
    if (running.has(id)) caf(running.get(id));
    running.delete(id);
  };

  window.addEventListener(
    "message",
    (e) => {
      const pause = e.data?.logStudioPortalPause;
      if (typeof pause !== "boolean" || e.source !== window.parent) return;
      e.stopImmediatePropagation(); // a página não precisa saber
      paused = pause;
      for (let i = 0; i < window.frames.length; i++) window.frames[i].postMessage(e.data, "*");
      if (paused) return;
      const list = [...waiting];
      waiting.clear();
      for (const [id, fn] of list) ask(id, fn);
    },
    true,
  );
})();
