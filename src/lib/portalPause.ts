// Pausa as animações das páginas dos Portais que ninguém está vendo e, durante o movimento do
// canvas, as de todos: no Linux elas dividem a mesma thread com a interface, e um 3D (three.js)
// tira quadros do canvas. O outro lado é `src-tauri/src/portal_pause.js`, dentro da página.

/** iframe → escondido (fora da tela ou atrás de outra coisa). */
const frames = new Map<HTMLIFrameElement, boolean>();
let moving = false;

const send = (frame: HTMLIFrameElement, hidden: boolean) =>
  frame.contentWindow?.postMessage({ logStudioPortalPause: hidden || moving }, "*");

/** O Portal apareceu ou sumiu (ou a página acabou de carregar): avisa a página. */
export function setPortalHidden(frame: HTMLIFrameElement, hidden: boolean) {
  frames.set(frame, hidden);
  send(frame, hidden);
}

export function forgetPortal(frame: HTMLIFrameElement) {
  frames.delete(frame);
}

/** O canvas começou ou parou de se mover. */
export function setPortalsMoving(value: boolean) {
  if (moving === value) return;
  moving = value;
  frames.forEach((hidden, frame) => {
    if (!hidden) send(frame, hidden);
  });
}
