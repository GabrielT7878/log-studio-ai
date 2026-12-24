// Registro dos terminais (xterm.js + processo no backend).
//
// Cada card de terminal tem uma sessão aqui, que vive além do componente React:
// ao trocar de projeto o card desmonta, mas o xterm e o processo continuam
// (a saída segue sendo escrita no xterm). Ao voltar, o mesmo xterm é reanexado.
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { Channel } from "@tauri-apps/api/core";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { api, type PtyEvent } from "./api";
import type { AgentKind } from "./canvasNodes";
import { isWindows } from "./platform";

const BASE_FONT_SIZE = 13;
const MIN_FONT_SIZE = 4;

const THEME = {
  background: "#1b1b1f",
  foreground: "#e6e6e6",
  cursor: "#22c55e",
  cursorAccent: "#1b1b1f",
  selectionBackground: "rgba(59, 130, 246, 0.35)",
};

export interface TerminalTarget {
  space: string;
  project: string;
  /** "script" = janela Script (roda `command` e termina). */
  agent: AgentKind | "script";
  /** Comando do Script (só para agent = "script"). */
  command?: string;
  /** Tamanho da fonte a 100% de zoom (padrão 13). */
  fontSize?: number;
}

/** Estado de um Script: nunca rodou, rodando, terminou com 0, terminou com erro, parado pelo usuário. */
export type ScriptStatus = "idle" | "running" | "ok" | "error" | "stopped";
export interface ScriptState {
  status: ScriptStatus;
  /** Código de saída do último fim (null = desconhecido ou não terminou). */
  code: number | null;
}
const IDLE: ScriptState = { status: "idle", code: null };

interface Session extends TerminalTarget {
  id: string;
  term: Terminal;
  fit: FitAddon;
  host: HTMLDivElement;
  opened: boolean;
  /** Incrementa a cada início; eventos de uma geração antiga são ignorados. */
  generation: number;
  running: boolean;
  state: ScriptState;
  /** Tamanho da fonte a 100% de zoom. */
  fontSize: number;
  /** Último zoom do canvas aplicado. */
  zoom: number;
}

/** Quem acompanha o estado de cada sessão (janela Script). */
const listeners = new Map<string, Set<() => void>>();

function setState(s: Session, state: ScriptState) {
  s.state = state;
  listeners.get(s.id)?.forEach((fn) => fn());
}

const sessions = new Map<string, Session>();

// Ao iniciar o app (ou recarregar a página), encerra processos órfãos antes do primeiro terminal.
const ready = api.ptyKillAll().catch(() => undefined);

/** "file:///C:/pasta/x" → "C:\pasta\x"; "file:///home/x" → "/home/x" */
function fileUrlToPath(url: URL) {
  const path = decodeURIComponent(url.pathname);
  return /^\/[A-Za-z]:/.test(path) ? path.slice(1).replace(/\//g, "\\") : path;
}

/**
 * Ctrl+clique (ou Cmd) num link do terminal.
 * - http/https/mailto → abre no navegador/app padrão;
 * - file:// → mostra no Explorer (não executa o arquivo, por segurança).
 */
function openLink(event: MouseEvent, uri: string) {
  if (!event.ctrlKey && !event.metaKey) return;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return;
  }
  const action =
    url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:"
      ? openUrl(uri)
      : url.protocol === "file:"
        ? revealItemInDir(fileUrlToPath(url))
        : null;
  action?.catch((e) => console.warn("Não foi possível abrir o link:", e));
}

function createSession(id: string, target: TerminalTarget): Session {
  const term = new Terminal({
    fontFamily: '"Cascadia Mono", Consolas, monospace',
    fontSize: BASE_FONT_SIZE,
    cursorBlink: true,
    scrollback: 5000,
    theme: THEME,
    // Links embutidos pelos programas (OSC 8), ex.: os do Claude Code.
    linkHandler: {
      activate: (event, text) => openLink(event, text),
      allowNonHttpProtocols: true,
    },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  // URLs escritas como texto (https://...).
  term.loadAddon(new WebLinksAddon(openLink));
  // Linux: Ctrl+Shift+C copia, como nos terminais do sistema (Ctrl+Shift+V já cola sozinho).
  // No Windows o PowerShell cuida disso com Ctrl+C/V.
  term.attachCustomKeyEventHandler((e) => {
    if (isWindows || e.code !== "KeyC" || !e.ctrlKey || !e.shiftKey || e.altKey) return true;
    e.preventDefault();
    if (e.type === "keydown" && term.hasSelection()) document.execCommand("copy");
    return false;
  });
  const host = document.createElement("div");
  host.className = "term-host";

  const session: Session = {
    ...target,
    id,
    term,
    fit,
    host,
    opened: false,
    generation: 0,
    running: false,
    state: IDLE,
    fontSize: target.fontSize ?? BASE_FONT_SIZE,
    zoom: 1,
  };
  // Teclado → processo (inclui as respostas automáticas do xterm, ex.: posição do cursor).
  term.onData((data) => {
    if (session.running) api.ptyWrite(id, data).catch(() => undefined);
  });
  sessions.set(id, session);
  return session;
}

async function start(s: Session) {
  // Marca a nova geração antes de qualquer espera: evita iniciar duas vezes.
  const generation = ++s.generation;
  s.running = true;
  setState(s, { status: "running", code: null });
  await ready;
  if (s.generation !== generation) return; // excluído/reiniciado enquanto esperava
  const channel = new Channel<PtyEvent>();
  channel.onmessage = (ev) => {
    if (s.generation !== generation) return; // sessão antiga (reiniciada)
    if (ev.type === "data") {
      s.term.write(ev.data);
    } else {
      s.running = false;
      const code = ev.code == null ? "" : ` (código ${ev.code})`;
      s.term.write(`\r\n\x1b[90m[processo encerrado${code}]\x1b[0m\r\n`);
      setState(s, { status: ev.code === 0 ? "ok" : "error", code: ev.code });
    }
  };
  try {
    await api.ptySpawn(s.id, s.space, s.project, s.agent, s.term.cols, s.term.rows, channel, s.command);
  } catch (e) {
    if (s.generation !== generation) return;
    s.running = false;
    s.term.write(`\r\n\x1b[31m${String(e)}\x1b[0m\r\n`);
    setState(s, { status: "error", code: null });
  }
}

/** Ajusta colunas/linhas ao tamanho do card e avisa o processo. */
function fitSession(s: Session) {
  if (!s.host.isConnected) return;
  const dims = s.fit.proposeDimensions();
  if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) return;
  const cols = Math.max(2, dims.cols);
  const rows = Math.max(2, dims.rows);
  if (cols === s.term.cols && rows === s.term.rows) return;
  s.term.resize(cols, rows);
  if (s.running) api.ptyResize(s.id, cols, rows).catch(() => undefined);
}

/** Fonte na tela = tamanho do terminal (a 100%) × zoom do canvas. */
function applyZoom(s: Session, zoom: number) {
  s.zoom = zoom;
  const size = Math.max(MIN_FONT_SIZE, s.fontSize * zoom);
  if (s.term.options.fontSize !== size) s.term.options.fontSize = size;
}

/**
 * Muda o tamanho da fonte do terminal (Ctrl + roda). A janela não muda de tamanho:
 * colunas/linhas são recalculadas e o processo é avisado.
 */
export function setFontSize(id: string, fontSize: number) {
  const s = sessions.get(id);
  if (!s || s.fontSize === fontSize) return;
  s.fontSize = fontSize;
  applyZoom(s, s.zoom);
  // Espera o xterm medir a fonte nova antes de recalcular colunas/linhas.
  requestAnimationFrame(() => fitSession(s));
}

/**
 * Mostra o terminal `id` dentro de `container` (cria e inicia na primeira vez).
 * `autoStart` = false (Script): só cria/mostra; o processo inicia com `run`.
 */
export function attach(id: string, container: HTMLElement, target: TerminalTarget, zoom: number, autoStart = true) {
  const s = sessions.get(id) ?? createSession(id, target);
  container.appendChild(s.host);
  applyZoom(s, zoom);
  if (!s.opened) {
    s.term.open(s.host);
    s.opened = true;
  }
  // Espera o layout para medir o tamanho real.
  requestAnimationFrame(() => {
    fitSession(s);
    if (s.generation === 0 && autoStart) void start(s);
    else s.term.refresh(0, s.term.rows - 1);
  });
}

/** Tira o terminal da tela (o processo continua rodando). */
export function detach(id: string) {
  sessions.get(id)?.host.remove();
}

export function setZoom(id: string, zoom: number) {
  const s = sessions.get(id);
  if (s) applyZoom(s, zoom);
}

export function fit(id: string) {
  const s = sessions.get(id);
  if (s) fitSession(s);
}

export function focus(id: string) {
  sessions.get(id)?.term.focus();
}

/** Encerra o processo e roda o comando de novo (limpa a tela). */
export function restart(id: string) {
  const s = sessions.get(id);
  if (!s) return;
  s.term.reset();
  void start(s);
}

/** Encerra o processo e descarta o terminal (card excluído). */
export function kill(id: string) {
  const s = sessions.get(id);
  api.ptyKill(id).catch(() => undefined);
  if (!s) return;
  s.generation++;
  s.running = false;
  s.term.dispose();
  s.host.remove();
  sessions.delete(id);
  listeners.delete(id);
}

// ---------------- Prompt para o Claude Code ----------------

const PROMPT_READY_MS = 45_000;
const PROMPT_ECHO_MS = 5_000;
const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

/**
 * Cola `text` no Claude Code do terminal `id` e aperta Enter. Espera ele abrir (e o reinicia, se
 * tinha terminado). Só aperta Enter depois de ver o texto na tela: com um pedido de permissão
 * aberto, por exemplo, o Enter responderia ao pedido. Devolve false se não deu para confirmar.
 */
export async function sendPrompt(id: string, text: string): Promise<boolean> {
  const first = sessions.get(id);
  if (first && first.generation > 0 && !first.running) restart(id);

  const start = Date.now();
  let s: Session | undefined;
  let waited = false;
  for (;;) {
    s = sessions.get(id);
    const age = Date.now() - start;
    if (s && s.generation > 0 && !s.running) throw new Error("O Claude Code foi encerrado antes de receber o prompt.");
    // Pronto = pediu para receber colagens marcadas. O ConPTY antigo não repassa esse pedido.
    if (s?.running && (s.term.modes.bracketedPasteMode || (isWindows && age > 8000 && readLines(id, 1).length))) break;
    if (age > PROMPT_READY_MS) throw new Error("O Claude Code não ficou pronto a tempo. Tente mandar de novo.");
    waited = true;
    await sleep(150);
  }
  if (waited) await sleep(1000); // acabou de abrir: ainda está desenhando a tela

  // Sem caracteres de controle: um ESC no texto poderia encerrar a colagem.
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
  // O texto aparece na tela, ou, se for grande, "[Pasted text #1 +10 lines]".
  const squash = (t: string) => t.replace(/\s+/g, "");
  const needle = squash(clean).slice(0, 24);
  const seen = () => {
    const screen = squash(readLines(id, 5000).join(""));
    return screen.split(needle).length + (screen.match(/\[(Pasted|\.\.\.Truncated)text#/g)?.length ?? 0);
  };
  const before = seen();
  await api.ptyWrite(id, `\x1b[200~${clean.replace(/\n/g, "\r")}\x1b[201~`);
  const pasted = Date.now();
  while (seen() <= before) {
    if (Date.now() - pasted > PROMPT_ECHO_MS || sessions.get(id) !== s || !s.running) return false;
    await sleep(100);
  }
  await sleep(150);
  await api.ptyWrite(id, "\r");
  return true;
}

// ---------------- Script ----------------

/** Roda (ou roda de novo) o Script com o comando atual; limpa os logs. */
export function run(id: string, target: TerminalTarget) {
  const s = sessions.get(id) ?? createSession(id, target);
  s.command = target.command;
  s.space = target.space;
  s.project = target.project;
  s.term.reset();
  fitSession(s);
  void start(s);
}

/** Para o processo do Script (os logs ficam). */
export function stop(id: string) {
  const s = sessions.get(id);
  if (!s || !s.running) return;
  s.generation++; // ignora o "exit" do processo encerrado
  s.running = false;
  api.ptyKill(id).catch(() => undefined);
  s.term.write("\r\n\x1b[90m[parado]\x1b[0m\r\n");
  setState(s, { status: "stopped", code: null });
}

export function scriptState(id: string): ScriptState {
  return sessions.get(id)?.state ?? IDLE;
}

/** Avisa quando o estado do Script muda. Devolve a função para parar de ouvir. */
export function onScriptState(id: string, fn: () => void) {
  let set = listeners.get(id);
  if (!set) listeners.set(id, (set = new Set()));
  set.add(fn);
  return () => {
    set.delete(fn);
  };
}

/** Últimas `n` linhas da saída (texto puro, sem cores). */
export function readLines(id: string, n: number): string[] {
  const s = sessions.get(id);
  if (!s) return [];
  const buf = s.term.buffer.active;
  const lines: string[] = [];
  for (let i = 0; i < buf.length; i++) {
    const line = buf.getLine(i);
    if (!line) continue;
    const text = line.translateToString(true);
    // Linha quebrada pela largura do terminal: junta com a anterior.
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.slice(-n);
}
