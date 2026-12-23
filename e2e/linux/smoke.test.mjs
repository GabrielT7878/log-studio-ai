// Testes do app de verdade no Linux: `npm run e2e:build && npm run e2e:linux`.
// Cada teste abre o seu app, com pastas próprias. Em sequência: na mesma tela, uma janela tiraria
// o foco da outra.
import assert from "node:assert/strict";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { KEY, openApp, sleep } from "./driver.mjs";

const BASE_PORT = Number(process.env.LOGSTUDIO_E2E_PORT ?? 4480);
let next = 0;

function appTest(name, fn) {
  const port = BASE_PORT + next++;
  test(name, { timeout: 60_000 }, async () => {
    const app = await openApp(port);
    try {
      await fn(app);
    } catch (e) {
      await app.screenshot(`linux-${port}`).catch(() => {});
      throw e;
    } finally {
      await app.close();
    }
  });
}

const termText = (app) =>
  app.js(`() => [...document.querySelectorAll(".xterm-rows > div")].map((d) => d.textContent.trimEnd()).join("\\n")`);

/** Abre um terminal com o prompt "$ " e a tela limpa. */
async function openShell(app) {
  await app.useTool("Terminal");
  await app.js(`() => [...document.querySelectorAll("button")].find((b) => /^Terminal \\(/.test(b.textContent.trim())).click()`);
  await app.until("prompt", async () => /[$#%>]/.test(await termText(app)));
  await app.clickOn(".xterm-screen");
  await app.type(`PS1='$ '; clear${KEY.enter}`);
  await app.until("tela limpa", async () => (await termText(app)).trim() === "$");
}

/** Linha do terminal que começa com o texto: posição e largura de um caractere. */
const lineBox = (app, start) =>
  app.js(
    `(t) => {
      const el = [...document.querySelectorAll(".xterm-rows > div")].find((e) => e.textContent.startsWith(t));
      const span = el.querySelector("span");
      const r = el.getBoundingClientRect();
      return { x: r.x, cy: r.y + r.height / 2, ch: span.getBoundingClientRect().width / span.textContent.length };
    }`,
    start,
  );

describe("Linux", { concurrency: 1 }, () => {
  appTest("terminal roda comandos, copia e cola", async (app) => {
    await app.newProject("Terminal");
    await openShell(app);
    await app.type(`echo copia_$((3*3))${KEY.enter}`);
    await app.until("saída do comando", async () => /^copia_9$/m.test(await termText(app)));
    assert.match(await app.js(`() => document.querySelector(".term-path").textContent`), /\.\.\/Pessoal\/Terminal/);

    const line = await lineBox(app, "copia_9");
    await app.drag([line.x + 1, line.cy], [line.x + line.ch * 4, line.cy], [line.x + line.ch * 7, line.cy]);
    await app.chord(KEY.ctrl, KEY.shift, "C");
    await sleep(300);
    await app.type("echo ");
    await app.chord(KEY.ctrl, KEY.shift, "V");
    await sleep(500);
    await app.type(`_fim${KEY.enter}`);
    await app.until("texto colado", async () => /^copia_9_fim$/m.test(await termText(app)), 5_000);
  });

  appTest("script mostra a saída e o código de erro", async (app) => {
    await app.newProject("Scripts");
    await app.useTool("Script");
    await app.until("campo do comando", () => app.box(".sc-editor-input"));
    await app.type("echo saida_$((1+1)); exit 2");
    await app.clickOn("button", "Salvar");
    await app.clickOn('.sc-node [title="Executar"]');
    await app.until("status de erro", () => app.box(".sc-node.sc-error"));
    assert.match(await termText(app), /^saida_2$/m);
  });

  appTest("Portal abre um HTML do projeto pelo caminho absoluto", async (app) => {
    await app.newProject("Portal");
    const space = readdirSync(app.root).find((n) => statSync(join(app.root, n)).isDirectory());
    const file = join(app.root, space, "Portal", "pagina.html");
    writeFileSync(file, "<h1>oi</h1>");
    await app.useTool("Portal");
    await app.type(file + KEY.enter);
    await app.until("página", () => app.box("iframe"));
    assert.match(await app.js(`() => document.querySelector("iframe").src`), /\/pagina\.html$/);
  });

  appTest("imagem colada vira janela e o quadro desenha", async (app) => {
    await app.newProject("Quadro");
    await app.js(`() => {
      const canvas = Object.assign(document.createElement("canvas"), { width: 80, height: 60 });
      const bytes = Uint8Array.from(atob(canvas.toDataURL("image/png").split(",")[1]), (c) => c.charCodeAt(0));
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([bytes], "x.png", { type: "image/png" }));
      document.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true }));
    }`);
    await app.until("imagem", () => app.js(`() => [...document.querySelectorAll(".canvas-node img")].some((i) => i.naturalWidth === 80)`));

    await app.useTool("Desenhar");
    await app.clickOn(".bd-fs-btn");
    await app.until("Excalidraw", () => app.box(".excalidraw canvas"));
    await sleep(1000);
    const c = await app.box(".excalidraw canvas");
    await app.click(c.cx, c.cy);
    await app.type("r");
    await sleep(200);
    await app.drag([c.cx - 90, c.cy - 60], [c.cx, c.cy], [c.cx + 90, c.cy + 60]);
    // Com uma forma selecionada, o Excalidraw mostra o painel de propriedades.
    await app.until("retângulo", () => app.box(".excalidraw .selected-shape-actions"), 5_000);
  });
});
