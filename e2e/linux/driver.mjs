// Cliente WebDriver mínimo para o app de verdade no Linux (WebKitWebDriver, do WebKitGTK).
// O Playwright não serve aqui: o WebKitGTK não tem a porta CDP que o WebView2 oferece.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const EXE = fileURLToPath(new URL("../../src-tauri/target/debug/log-studio-ai", import.meta.url));
const OUT = fileURLToPath(new URL("../../test-results/", import.meta.url));
const SHIFTED = /[A-Z~!@#$%^&*()_+{}|:"<>?]/;

export const KEY = { enter: "\uE007", shift: "\uE008", ctrl: "\uE009" };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Abre o app com pastas temporárias de projetos e backups. */
export async function openApp(port) {
  if (!existsSync(EXE)) throw new Error(`Build de testes não encontrado: ${EXE}\nRode antes: npm run e2e:build`);
  const temp = mkdtempSync(join(tmpdir(), "logstudio-e2e-"));
  const root = join(temp, "projetos");
  mkdirSync(root);
  const driver = spawn("WebKitWebDriver", ["-p", String(port)], {
    stdio: "ignore",
    env: {
      ...process.env,
      GDK_BACKEND: process.env.GDK_BACKEND ?? "x11", // no Wayland, a cópia exige um clique físico
      LOGSTUDIO_PROJECTS_ROOT: root,
      LOGSTUDIO_BACKUP_DIR: join(temp, "backups"),
      TAURI_WEBVIEW_AUTOMATION: "true",
    },
  });
  const failed = new Promise((_, reject) =>
    driver.once("error", () => reject(new Error("WebKitWebDriver não encontrado (Fedora: webkitgtk6.0/webkit2gtk4.1; Debian: webkit2gtk-driver)."))),
  );

  const call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const { value } = await res.json();
    if (value?.error) throw new Error(`${value.error}: ${value.message}`);
    return value;
  };

  let session;
  const close = async () => {
    if (session) await call("DELETE", session).catch(() => {});
    driver.kill();
    rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  };
  try {
    await Promise.race([sleep(700), failed]);
    const capabilities = { alwaysMatch: { "webkitgtk:browserOptions": { binary: EXE, args: [] } } };
    session = `/session/${(await call("POST", "/session", { capabilities })).sessionId}`;
  } catch (e) {
    await close();
    throw e;
  }

  const js = (fn, ...args) => call("POST", `${session}/execute/sync`, { script: `return (${fn}).apply(null, arguments)`, args });
  const actions = (list) => call("POST", `${session}/actions`, { actions: list });
  const move = ([x, y]) => ({ type: "pointerMove", duration: 30, x: Math.round(x), y: Math.round(y) });
  const mouse = (list) => actions([{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions: list }]);
  const down = { type: "pointerDown", button: 0 };
  const up = { type: "pointerUp", button: 0 };
  const click = (x, y) => mouse([move([x, y]), down, up]);
  /** Arrasta passando pelos pontos. */
  const drag = (first, ...rest) => mouse([move(first), down, ...rest.map(move), up]);
  const press = (key) => ({ type: "keyDown", value: key });
  const release = (key) => ({ type: "keyUp", value: key });
  const keys = (list) => actions([{ type: "key", id: "keyboard", actions: list }]);
  const type = (text) =>
    keys(
      [...text].flatMap((c) =>
        SHIFTED.test(c) ? [press(KEY.shift), press(c), release(c), release(KEY.shift)] : [press(c), release(c)],
      ),
    );
  /** Teclas juntas, ex.: chord(KEY.ctrl, KEY.shift, "C"). */
  const chord = (...list) => keys([...list.map(press), ...list.toReversed().map(release)]);

  /** Posição do último elemento visível com o seletor (e o texto exato, se houver). */
  const box = (selector, text = null) =>
    js(
      `(s, t) => {
        const el = [...document.querySelectorAll(s)].filter((e) => e.getClientRects().length && (t === null || e.textContent.trim() === t)).pop();
        if (!el) return null;
        if (el.closest(".st-content")) el.scrollIntoView({ block: "nearest" });
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
      }`,
      selector,
      text,
    );
  const until = async (label, fn, ms = 15_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const value = await fn();
      if (value) return value;
      if (Date.now() > end) throw new Error(`Tempo esgotado: ${label}`);
      await sleep(150);
    }
  };
  const clickOn = async (selector, text) => {
    // Espera parar no lugar: janelas abrem com animação e o conteúdo carrega depois.
    let last = null;
    const b = await until(`${selector} ${text ?? ""}`, async () => {
      const now = await box(selector, text);
      const still = now && last && now.cx === last.cx && now.cy === last.cy;
      last = now;
      return still && now;
    });
    await click(b.cx, b.cy);
  };

  /** Botão direito no vazio da barra lateral + item do menu. */
  const sidebarMenu = async (label) => {
    // Pelo evento: o driver do WebKitGTK deixa o botão direito "preso" depois do clique.
    await js(`() => {
      const r = document.querySelector("aside").getBoundingClientRect();
      const at = { clientX: r.x + r.width / 2, clientY: r.y + r.height * 0.6 };
      document.elementFromPoint(at.clientX, at.clientY).dispatchEvent(new MouseEvent("contextmenu", { ...at, button: 2, bubbles: true, cancelable: true }));
    }`);
    await clickOn("button", label);
  };
  /** Cria um projeto pela barra lateral e o abre. */
  const newProject = async (name) => {
    await until("barra lateral", () => box("aside"), 30_000);
    await sleep(500);
    await sidebarMenu("Novo projeto");
    await until("campo do nome", () => js(`() => document.activeElement?.tagName === "INPUT"`));
    await type(name + KEY.enter);
    await clickOn("aside *", name);
    await until("projeto aberto", () => js(`() => document.querySelector('.toolbar [title="Terminal"]')?.disabled === false`));
    await sleep(300);
  };
  /** O seletor de arquivos é uma janela do sistema: responde por ele com `path`. */
  const answerDialog = (path) =>
    js(
      `(path) => {
        const real = window.fetch;
        window.fetch = (url, init) =>
          /plugin:dialog\\|(open|save)/.test(decodeURIComponent(String(url)))
            ? Promise.resolve(new Response(JSON.stringify(path), { headers: { "Content-Type": "application/json", "Tauri-Response": "ok" } }))
            : real(url, init);
      }`,
      path,
    );
  /** Escolhe a ferramenta e clica no canto superior esquerdo do canvas. */
  const useTool = async (title) => {
    await clickOn(`.toolbar [title="${title}"]`);
    const c = await box(".canvas");
    await click(c.x + c.w * 0.1, c.y + c.h * 0.16);
    await sleep(400);
  };
  const screenshot = async (name) => {
    mkdirSync(OUT, { recursive: true });
    writeFileSync(join(OUT, `${name}.png`), Buffer.from(await call("GET", `${session}/screenshot`), "base64"));
  };

  return { root, js, click, drag, type, chord, box, until, clickOn, sidebarMenu, newProject, answerDialog, useTool, screenshot, close };
}
