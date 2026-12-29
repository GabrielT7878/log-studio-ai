// Testes do app de verdade no Linux: `npm run e2e:build && npm run e2e:linux`.
// Cada teste abre o seu app, com pastas próprias. Em sequência: na mesma tela, uma janela tiraria
// o foco da outra.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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

  appTest("em tela cheia, o menu e os botões do topo ficam centralizados na faixa, sem cobrir a janela", async (app) => {
    await app.newProject("Tela cheia");
    await openShell(app);
    await app.clickOn('aside ~ .canvas [title="Menu"]'); // recolhe a barra: aparece o nome do projeto
    await app.until("nome do projeto", () => app.box(".ws-pill"));
    await app.clickOn(".term-fs-btn");
    await app.until("tela cheia", () => app.box(".term-node.fullscreen"));
    await sleep(500);
    const pos = await app.js(`() => {
      const rect = (s) => document.querySelector(s).getBoundingClientRect();
      const center = (s) => rect(s).y + rect(s).height / 2;
      return {
        strip: rect(".term-node.fullscreen").top,
        bottom: rect(".canvas-menu").bottom,
        centers: [".canvas-menu .round-btn", ".ws-pill", ".win-btn"].map(center),
      };
    }`);
    if (process.env.LOGSTUDIO_E2E_SHOTS) await app.screenshot("tela-cheia");
    assert.ok(pos.bottom <= pos.strip, `menu até ${pos.bottom}, janela a partir de ${pos.strip}`);
    for (const c of pos.centers) assert.ok(Math.abs(c - pos.strip / 2) <= 0.5, JSON.stringify(pos));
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

  appTest("script rodando reinicia pelo botão da janela", async (app) => {
    await app.newProject("Reiniciar");
    await app.useTool("Script");
    await app.until("campo do comando", () => app.box(".sc-editor-input"));
    await app.type("echo pid_$$_; sleep 50");
    await app.clickOn("button", "Salvar");
    assert.ok(!(await app.box('.sc-node [title="Reiniciar"]')), "parado, só tem o Executar");
    await app.clickOn('.sc-node [title="Executar"]');
    const pid = async () => /^pid_(\d+)_$/m.exec(await termText(app))?.[1];
    const first = await app.until("primeiro processo", pid);
    await app.clickOn('.sc-node [title="Reiniciar"]');
    await app.until("outro processo", async () => {
      const now = await pid();
      return now && now !== first;
    });
    await app.until("fim do processo antigo", () => !existsSync(`/proc/${first}`));
    assert.ok(await app.box(".sc-node.sc-running"));
    if (process.env.LOGSTUDIO_E2E_SHOTS) await app.screenshot("script-reiniciar");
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

  appTest("importar pasta copia para o espaço, mostra o andamento e abre o projeto", async (app) => {
    const source = join(app.root, "..", "fora", "Meu Site");
    mkdirSync(join(source, "src"), { recursive: true });
    writeFileSync(join(source, "src", "index.txt"), "conteúdo");
    for (let i = 0; i < 4000; i++) writeFileSync(join(source, "src", `${i}.txt`), "x");

    await app.newProject("Outro");
    await app.answerDialog(source);
    await app.js(`() => {
      window.__seen = [];
      new MutationObserver(() => {
        const el = document.querySelector(".import-status");
        if (el) window.__seen.push(el.textContent);
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
    }`);
    await app.sidebarMenu("Importar pasta…");
    await app.until("projeto importado", () => app.box("aside *", "Meu Site"));
    await app.until("fim do andamento", async () => !(await app.box(".import-status")));
    assert.match((await app.js("() => window.__seen")).join("|"), /Importando “Meu Site”/);

    const space = join(app.root, readdirSync(app.root).find((n) => statSync(join(app.root, n)).isDirectory()));
    assert.equal(readFileSync(join(space, "Meu Site", "src", "index.txt"), "utf8"), "conteúdo");
    assert.equal(readdirSync(join(space, "Meu Site", "src")).length, 4001);
    assert.ok(existsSync(join(source, "src", "index.txt")), "a pasta original continua no lugar");
    assert.deepEqual(readdirSync(space).filter((n) => n.startsWith(".logstudio-importando-")), []);
    const saved = () => JSON.parse(readFileSync(join(space, ".logstudio.json"), "utf8")).nodes.find((n) => n.name === "Meu Site");
    await app.until("projeto aberto", () => saved()?.kind === "project" && saved().active);
  });

  appTest("cancelar a importação não deixa nada no espaço", async (app) => {
    const source = join(app.root, "..", "Grande");
    for (let d = 0; d < 40; d++) {
      mkdirSync(join(source, `${d}`), { recursive: true });
      for (let i = 0; i < 1000; i++) writeFileSync(join(source, `${d}`, `${i}.txt`), "x");
    }
    await app.newProject("Outro");
    await app.answerDialog(source);
    await app.sidebarMenu("Importar pasta…");
    // Pelo evento, assim que aparecer: a cópia é rápida demais para mirar com o mouse.
    await app.js(`() => {
      const cancel = () => document.querySelector('[title="Cancelar importação"]')?.click();
      new MutationObserver(cancel).observe(document.body, { childList: true, subtree: true });
      cancel();
    }`);
    await app.until("fim do andamento", async () => !(await app.box(".import-status")));
    await sleep(300);
    const space = join(app.root, readdirSync(app.root).find((n) => statSync(join(app.root, n)).isDirectory()));
    assert.deepEqual(readdirSync(space).sort(), [".logstudio.json", "Outro"]);
    assert.equal(await app.box(".toast"), null, "cancelar não é erro");
  });

  appTest("backup guarda só o que mudou, exporta, verifica e restaura", async (app) => {
    await app.newProject("Dados");
    const space = join(app.root, readdirSync(app.root).find((n) => statSync(join(app.root, n)).isDirectory()));
    const photo = join(space, "Dados", ".logstudio", "imagens", "foto.bin");
    mkdirSync(join(photo, ".."), { recursive: true });
    writeFileSync(photo, randomBytes(400_000));

    const button = (text) => app.clickOn(".st-modal button", text);
    const okText = () => app.js(`() => document.querySelector(".st-ok")?.textContent ?? ""`);
    await app.clickOn('aside [title="Configurações"]');
    await button("Fazer backup agora");
    await app.until("primeiro backup", async () => /Backup concluído.* KB a mais/.test(await okText()));
    await sleep(1100); // outro segundo, outro nome
    await button("Fazer backup agora");
    await app.until("segundo backup", async () => /concluído.*(nada mudou|\D[0-9]{1,3} B a mais)/.test(await okText()));
    const backups = join(app.root, "..", "backups");
    // Mesma hora: a retenção guarda só o mais novo, que continua completo.
    assert.equal(readdirSync(join(backups, "versoes")).length, 1);

    await button("Verificar");
    await app.until("verificação", async () => /Tudo certo/.test(await okText()));

    const zip = join(app.root, "..", "copia.zip");
    await app.answerDialog(zip);
    await button("Exportar .zip…");
    await app.until("exportação", async () => /exportado/.test(await okText()));
    assert.equal(readFileSync(zip).subarray(0, 2).toString(), "PK");

    await button("Restaurar…");
    await button("Restaurar");
    const restored = await app.until("restauração", () => app.js(`() => document.querySelector(".st-restored")?.title`));
    assert.deepEqual(readFileSync(join(restored, "Pessoal", "Dados", ".logstudio", "imagens", "foto.bin")), readFileSync(photo));
    if (process.env.LOGSTUDIO_E2E_SHOTS) {
      await app.js(`() => document.querySelector(".st-backups").scrollIntoView({ block: "end" })`);
      await app.screenshot("backup");
    }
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

    // Fundo branco por padrão; o menu troca para escuro e a escolha fica salva no quadro.
    const isDark = () => app.js(`() => document.querySelector(".excalidraw").classList.contains("theme--dark")`);
    assert.equal(await isDark(), false);
    await app.clickOn('[data-testid="main-menu-trigger"]');
    await app.until("menu", () => app.box('[data-testid="toggle-dark-mode"]'));
    await app.clickOn('[data-testid="toggle-dark-mode"]');
    await app.until("tema escuro", isDark);
    await app.clickOn(".bd-fs-btn");
    await app.until("prévia escura", () => app.box(".bd-preview:not(.light) .bd-preview-img canvas"));
    // Traço (#1e1e1e) invertido: a prévia tem pixels claros.
    const light = await app.js(`() => {
      const c = document.querySelector(".bd-preview-img canvas");
      const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 200 && Math.min(d[i], d[i + 1], d[i + 2]) > 180) n++;
      return n;
    }`);
    assert.ok(light > 100, `pixels claros na prévia: ${light}`);
    await app.clickOn(".bd-fs-btn");
    await app.until("editor ainda escuro", isDark);
  });

  appTest("roda move e dá zoom nas janelas; em tela cheia elas não saem do lugar", async (app) => {
    await app.newProject("Mover");
    await app.useTool("Nota");
    await app.until("nota", () => app.box(".note-node"));
    await sleep(300);
    const wheel = (init) =>
      app.js(
        `(init) => {
          const el = document.querySelector(".canvas");
          const r = el.getBoundingClientRect();
          // Vários eventos no mesmo quadro: todos contam.
          for (let i = 0; i < 4; i++)
            el.dispatchEvent(new WheelEvent("wheel", { clientX: r.x, clientY: r.y, bubbles: true, cancelable: true, ...init }));
        }`,
        init,
      );
    const near = (a, b) => Math.abs(a - b) <= 1;
    const start = await app.box(".note-node");
    const canvas = await app.box(".canvas");

    await wheel({ deltaX: -20, deltaY: -10 });
    await app.until("nota deslocada", async () => {
      const b = await app.box(".note-node");
      return near(b.x, start.x + 80) && near(b.y, start.y + 40) && near(b.w, start.w);
    }, 3_000);

    // Zoom com o cursor no canto do canvas: posição e tamanho crescem juntos.
    await wheel({ deltaY: -50, ctrlKey: true });
    const k = Math.exp(200 * 0.0015);
    await app.until("nota ampliada", async () => {
      const b = await app.box(".note-node");
      return near(b.w, start.w * k) && near(b.x - canvas.x, (start.x + 80 - canvas.x) * k) && near(b.y - canvas.y, (start.y + 40 - canvas.y) * k);
    }, 3_000);

    const before = await app.box(".note-node");
    await app.clickOn(".note-fs-btn");
    await app.until("tela cheia", async () => {
      const b = await app.box(".note-node.fullscreen");
      return b && near(b.x, canvas.x) && near(b.y, canvas.y + 48) && near(b.w, canvas.w) && near(b.h, canvas.h - 48);
    }, 3_000);
    await app.clickOn(".note-fs-btn");
    await app.until("de volta ao lugar", async () => {
      const b = await app.box(".note-node:not(.fullscreen)");
      return b && near(b.x, before.x) && near(b.y, before.y) && near(b.w, before.w);
    }, 3_000);
  });

  appTest("animação do Portal pausa fora da tela, no movimento e atrás da tela cheia, sem recarregar", async (app) => {
    await app.newProject("Pausa");
    const space = readdirSync(app.root).find((n) => statSync(join(app.root, n)).isDirectory());
    const file = join(app.root, space, "Pausa", "anima.html");
    writeFileSync(file, `<script>let n = 0; const id = Math.random();
      const loop = () => { parent.postMessage({ quadro: ++n, id }, "*"); requestAnimationFrame(loop); }; loop();</script>`);
    await app.js(`() => { window.__f = { quadro: 0 }; addEventListener("message", (e) => { if (e.data?.quadro) window.__f = e.data; }); }`);
    await app.useTool("Portal");
    await app.type(file + KEY.enter);
    const frames = () => app.js("() => window.__f");
    /** Quadros da página em 500 ms. */
    const rate = async () => {
      const a = await frames();
      await sleep(500);
      return (await frames()).quadro - a.quadro;
    };
    await app.until("animação", async () => (await rate()) > 3);
    const { id } = await frames();
    const wheel = (deltaY) =>
      app.js(`(deltaY) => { document.querySelector(".canvas").dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true })); }`, deltaY);

    await wheel(5000);
    await sleep(600); // passou o movimento: o que segura agora é estar fora da tela
    assert.ok((await rate()) <= 1, "fora da tela, para");
    await wheel(-5000);
    await app.until("volta a animar", async () => (await rate()) > 3);

    // Movimento contínuo com o Portal à vista.
    await app.js(`() => { let d = 1; window.__m = setInterval(() => document.querySelector(".canvas").dispatchEvent(new WheelEvent("wheel", { deltaY: (d = -d) * 4, bubbles: true, cancelable: true })), 30); }`);
    await sleep(300);
    const during = await rate();
    await app.js("() => clearInterval(window.__m)");
    assert.ok(during <= 1, `no movimento, para: ${during}`);
    await app.until("anima depois do movimento", async () => (await rate()) > 3);

    // Tela cheia do próprio Portal: segue animando.
    await app.clickOn('.portal-node [title^="Tela cheia"]');
    await app.until("tela cheia", () => app.box(".portal-node.fullscreen"));
    assert.ok((await rate()) > 3, "em tela cheia, anima");
    await app.clickOn('.portal-node [title^="Sair da tela cheia"]');

    // Outra janela em tela cheia por cima.
    await app.js(`() => { document.querySelector(".canvas").dispatchEvent(new WheelEvent("wheel", { deltaX: -500, bubbles: true, cancelable: true })); }`);
    await sleep(500);
    await app.useTool("Nota");
    await app.clickOn(".note-fs-btn");
    await app.until("nota em tela cheia", () => app.box(".note-node.fullscreen"));
    await sleep(300);
    assert.ok((await rate()) <= 1, "atrás da tela cheia, para");
    await app.clickOn(".note-fs-btn");
    await app.until("anima de novo", async () => (await rate()) > 3);
    assert.equal((await frames()).id, id, "a página não recarregou");
  });
});
