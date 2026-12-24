// Tarefas (kanban) no app de verdade no Linux. Roda junto com `npm run e2e:linux`.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { KEY, openApp, sleep } from "./driver.mjs";

const PORT = Number(process.env.LOGSTUDIO_E2E_PORT ?? 4480) + 50;
const ESC = "\uE00C";
let next = 0;

/** "claude" de mentira: pede colagem marcada, mostra o que recebe e grava em `out`. */
const FAKE_CLAUDE = (out) => `#!/usr/bin/env python3
import os, sys, tty
tty.setraw(0)
open(${JSON.stringify(out + ".args")}, "w").write("\\n".join(sys.argv[1:]))
deaf = os.path.exists(${JSON.stringify(out + ".surdo")})
os.write(1, b"\\x1b[?2004hpronto\\r\\n")
while True:
    data = os.read(0, 65536)
    if not data: break
    with open(${JSON.stringify(out)}, "ab") as f: f.write(data)
    if not deaf: os.write(1, data.replace(b"\\x1b[200~", b"").replace(b"\\x1b[201~", b"").replace(b"\\r", b"\\r\\n"))
`;

function appTest(name, fn) {
  const port = PORT + next++;
  test(name, { timeout: 60_000 }, async () => {
    // Shell próprio, para o PATH do app ter o "claude" de mentira (e nunca o de verdade).
    const home = mkdtempSync(join(tmpdir(), "logstudio-claude-"));
    const received = join(home, "recebido");
    writeFileSync(join(home, "claude"), FAKE_CLAUDE(received));
    writeFileSync(join(home, "shell"), `#!/bin/bash\nexport PATH="${home}:$PATH"\nif [ "$1" = -l ]; then shift; fi\nif [ "$1" = -i ]; then shift; fi\nexec /bin/bash --norc --noprofile "$@"\n`);
    for (const f of ["claude", "shell"]) chmodSync(join(home, f), 0o755);
    const old = process.env.SHELL;
    process.env.SHELL = join(home, "shell");
    let app;
    try {
      app = await openApp(port);
      await fn(app, received);
    } catch (e) {
      await app?.screenshot(`linux-${port}`).catch(() => {});
      throw e;
    } finally {
      process.env.SHELL = old;
      await app?.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
}

const shot = async (app, name) => {
  if (!process.env.LOGSTUDIO_E2E_SHOTS) return;
  await sleep(400);
  await app.screenshot(name);
};
const spaceDir = (app) => join(app.root, readdirSync(app.root).find((n) => statSync(join(app.root, n)).isDirectory()));
const tasksFile = (app, project) => join(spaceDir(app), project, ".logstudio", "tarefas.json");
const saved = (app, project) => {
  try {
    return JSON.parse(readFileSync(tasksFile(app, project), "utf8")).tasks;
  } catch {
    return null;
  }
};
const cards = (app, status) =>
  app.js(`(s) => [...document.querySelectorAll('.tk-col[data-status="' + s + '"] .tk-card .tk-text')].map((e) => e.textContent)`, status);

/** Abre a janela Tarefas e cria as tarefas em "A fazer". */
async function addTasks(app, ...texts) {
  await app.clickOn('.toolbar [title="Tarefas"]');
  await app.clickOn('.tk-col[data-status="todo"] .tk-new button');
  await app.until("campo", () => app.js(`() => document.activeElement?.matches(".tk-new input")`));
  for (const t of texts) await app.type(t + KEY.enter);
  await app.chord(ESC);
}

describe("Tarefas", { concurrency: 1 }, () => {
  appTest("cria, arrasta entre colunas, salva no projeto e sobrevive a renomear", async (app) => {
    await app.newProject("Kanban");
    await addTasks(app, "um", "dois amanha !", "tres");
    assert.deepEqual(await cards(app, "todo"), ["um", "dois", "tres"]);
    await shot(app, "tarefas-janela");

    const from = await app.box(".tk-text", "tres");
    const to = await app.box('.tk-col[data-status="doing"] .tk-cards');
    await app.drag([from.cx, from.cy], [from.cx + 40, from.cy], [to.cx, to.y + 40], [to.cx, to.y + 30], [to.cx, to.y + 30]);
    await app.until("coluna Fazendo", async () => (await cards(app, "doing")).join() === "tres");
    await app.until("fim da animação", async () => !(await app.box(".tk-ghost")));
    assert.equal(await app.box(".tk-dialog"), null, "arrastar não abre a tarefa");

    // Para cima, na mesma coluna.
    const two = await app.box(".tk-text", "dois");
    const one = await app.box(".tk-text", "um");
    await app.drag([two.cx, two.cy], [two.cx, two.cy - 20], [one.cx, one.cy - 12], [one.cx, one.cy - 14], [one.cx, one.cy - 14]);
    await app.until("nova ordem", async () => (await cards(app, "todo")).join() === "dois,um");
    await app.until("salvo", () => saved(app, "Kanban")?.map((t) => `${t.text}:${t.status}`).join() === "dois:todo,um:todo,tres:doing");
    const two2 = saved(app, "Kanban")[0];
    assert.ok(two2.priority && /^\d{4}-\d\d-\d\d$/.test(two2.due), JSON.stringify(two2));

    // Alteração pendente + renomear o projeto: vai junto para o caminho novo.
    await app.clickOn('.tk-col[data-status="todo"] .tk-check');
    await app.js(`() => {
      const row = [...document.querySelectorAll('aside [data-kind="project"]')].find((e) => e.textContent.includes("Kanban"));
      row.dispatchEvent(new MouseEvent("contextmenu", { clientX: 100, clientY: 300, button: 2, bubbles: true, cancelable: true }));
    }`);
    await app.clickOn("button", "Renomear");
    await app.until("campo do nome", () => app.box(".tree-rename"));
    await app.type("Novo" + KEY.enter);
    await app.until("arquivo no caminho novo", () => saved(app, "Novo")?.filter((t) => t.status === "done").length === 1);
    await app.until("tarefas na janela", async () => (await cards(app, "done")).length === 1);
    assert.ok(!existsSync(join(spaceDir(app), "Kanban")), "a pasta antiga não volta");
  });

  appTest("detalhes: anotações, subtarefas, anexos, prazo e desfazer", async (app) => {
    await app.newProject("Detalhes");
    await addTasks(app, "Tarefa");
    await app.clickOn(".tk-text", "Tarefa");
    await app.until("detalhes", () => app.box(".tk-detail"));

    await app.clickOn('.tk-detail [aria-label="Anotações"]');
    await app.type(`linha 1${KEY.enter}linha 2`);
    await app.clickOn(".tk-save");
    await app.clickOn('.tk-detail [aria-label="Nova subtarefa"]');
    await app.type(`primeira${KEY.enter}segunda${KEY.enter}`);
    await app.until("subtarefas", () => saved(app, "Detalhes")?.[0].subtasks.length === 2);
    assert.equal(saved(app, "Detalhes")[0].note, "linha 1\nlinha 2");

    // Subtarefa inteira: anotação direto, lápis só no título, anexo.
    await app.clickOn(".tk-sub-text", "primeira");
    await app.until("subtarefa", () => app.box(".tk-subtask"));
    await app.clickOn('[aria-label="Anotações da subtarefa"]');
    await app.type("nota longa ".repeat(30));
    await app.chord(ESC);
    assert.ok(await app.box(".tk-subtask"), "Esc na anotação só sai da edição");
    await app.clickOn('.tk-subtask [title="Alterar título"]');
    await app.until("campo do título com altura para o texto", () =>
      app.js(`() => {
        const el = document.querySelector(".tk-edit textarea");
        return !!el && el.clientHeight > 30 && el.scrollHeight <= el.clientHeight;
      }`),
    );
    await app.type(" mudada" + KEY.enter);
    await app.until("título", () => app.box(".tk-subtask h2", "primeira mudada"));
    const png = join(app.root, "..", "foto.png");
    writeFileSync(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
    await app.answerDialog(png);
    await app.clickOn(".tk-subtask .tk-attach button", "Anexar");
    await app.until("miniatura", () => app.js(`() => document.querySelector(".tk-subtask .tk-file img")?.naturalWidth === 1`));
    await shot(app, "tarefas-subtarefa");
    const file = saved(app, "Detalhes")?.[0].subtasks[0].files[0]?.file ?? (await app.until("anexo salvo", () => saved(app, "Detalhes")[0].subtasks[0].files[0]?.file));
    assert.ok(existsSync(join(spaceDir(app), "Detalhes", ".logstudio", "anexos", file)));
    await app.chord(ESC);
    await app.until("volta aos detalhes", async () => !(await app.box(".tk-subtask")));
    await app.until("aviso de anotação cortada", () => app.box(".tk-sub-note span", "Ver anotação completa"));

    // Colar um arquivo com a tarefa aberta: é dela, e não uma janela nova no canvas.
    await app.js(`() => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File(["oi"], "nota.txt", { type: "text/plain" }));
      document.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    }`);
    await app.until("anexo colado", () => saved(app, "Detalhes")[0].files[0]?.name === "nota.txt");
    assert.equal(await app.js(`() => document.querySelectorAll(".canvas-node").length`), 1);

    await app.js(`() => {
      const el = document.querySelector('.tk-detail input[type="date"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10));
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }`);
    await app.until("prazo", () => app.box(".tk-when.tk-due-later"));
    await app.clickOn(".tk-priority");
    await shot(app, "tarefas-detalhes");

    // Delete com a tarefa aberta não mexe na janela selecionada atrás.
    await app.chord("\uE017");
    await sleep(200);
    assert.equal(await app.box(".st-overlay"), null);

    await app.clickOn(".tk-detail .tk-foot button", "Excluir");
    await app.until("excluída", async () => (await cards(app, "todo")).length === 0);
    await app.clickOn(".tk-toast button", "Desfazer");
    await app.until("de volta", async () => (await cards(app, "todo")).length === 1);

    // Excluir a janela não apaga as tarefas.
    await app.clickOn(".tasks-node .bd-title");
    await app.clickOn('.node-toolbar [title="Excluir"]');
    await app.until("janela excluída", async () => !(await app.box(".tasks-node")));
    await app.clickOn('.toolbar [title="Tarefas"]');
    await app.until("tarefas continuam", async () => (await cards(app, "todo")).join() === "Tarefa");
  });

  appTest("mandar para o Claude: revisa, abre o terminal, cola e aperta Enter", async (app, received) => {
    await app.newProject("Envio");
    await addTasks(app, "Fazer algo");
    await app.clickOn(".tk-text", "Fazer algo");
    await app.clickOn('.tk-detail [aria-label="Nova subtarefa"]');
    await app.type(`parte um${KEY.enter}`);
    await app.clickOn(".tk-detail .tk-go");
    const prompt = () => app.js(`() => document.querySelector(".tk-prompt textarea").value`);
    await app.until("revisão", () => app.box(".tk-prompt"));
    assert.equal(await prompt(), "Tarefa: Fazer algo\n\nSubtarefas:\n[ ] parte um");
    await shot(app, "tarefas-prompt");
    await app.clickOn(".tk-prompt button", "Cancelar");
    assert.equal(await app.box(".term-node"), null, "cancelar não abre terminal");

    await app.clickOn(".tk-detail .tk-go");
    await app.type(" editado");
    await app.clickOn(".tk-prompt .tk-go");
    const got = () => (existsSync(received) ? readFileSync(received, "utf8") : "");
    await app.until("Enter depois da colagem", () => got().endsWith("\x1b[201~\r"), 20_000);
    assert.equal(got().split("\x1b[200~")[1], "Tarefa: Fazer algo\r\rSubtarefas:\r[ ] parte um editado\x1b[201~\r");
    await app.until("em Fazendo", () => saved(app, "Envio")[0].status === "doing");
    await shot(app, "tarefas-enviada");

    // Claude que não mostra a colagem (ex.: pedido de permissão aberto): sem Enter, texto guardado.
    writeFileSync(received + ".surdo", "");
    await app.clickOn(".term-node .term-title");
    await app.clickOn('.node-toolbar [title="Reiniciar"]');
    writeFileSync(received, "");
    await app.clickOn('.toolbar [title="Tarefas"]');
    await sleep(500);
    await app.clickOn(".tk-text", "Fazer algo");
    await app.clickOn(".tk-sub-text", "parte um");
    await app.clickOn(".tk-subtask .tk-go");
    assert.match(await prompt(), /^## Tarefa: Fazer algo\n\n## Fazer agora só esta subtarefa:\n\n- \[ \] parte um$/);
    await app.type(" xyz");
    await app.clickOn(".tk-prompt .tk-go");
    await app.until("aviso", () => app.js(`() => /não mostrou o prompt/.test(document.querySelector(".toast")?.textContent ?? "")`), 20_000);
    assert.ok(got().endsWith("\x1b[201~"), "sem Enter");
    await app.clickOn('.toolbar [title="Tarefas"]');
    await sleep(500);
    await app.clickOn(".tk-text", "Fazer algo");
    await app.clickOn(".tk-sub-text", "parte um");
    await app.clickOn(".tk-subtask .tk-go");
    assert.match(await prompt(), /xyz$/);
  });

  appTest("ferramentas do agente: lista, cria, altera e recusa argumentos errados", async (app, received) => {
    await app.newProject("Agente");
    await addTasks(app, "do usuário");
    await app.clickOn(".tk-text", "do usuário");
    await app.clickOn(".tk-detail .tk-go");
    await app.clickOn(".tk-prompt .tk-go");
    await app.until("enviada", () => saved(app, "Agente")?.[0].status === "doing", 20_000);
    const config = JSON.parse(readFileSync(readFileSync(`${received}.args`, "utf8").split("\n")[1], "utf8"));
    const { url, headers } = Object.values(config.mcpServers)[0];
    const call = async (name, args) => {
      const r = await fetch(url, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      const { result } = await r.json();
      const text = result.content[0].text;
      return result.isError ? { error: text } : JSON.parse(text);
    };
    const [mine] = (await call("tasks_list", { status: "doing" })).tasks;
    assert.equal(mine.text, "do usuário");
    const made = await call("task_create", { text: "do agente", due: "2030-01-31", subtasks: ["a", "b"] });
    await app.until("cartão com a marca", () => app.js(`() => document.querySelector('.tk-col[data-status="todo"] .tk-meta')?.textContent.includes("Claude")`));
    await call("task_update", { id: made.id, status: "done", add_subtasks: ["c"], subtasks: [{ id: made.subtasks[0].id, done: true }] });
    await app.until("salva", () => saved(app, "Agente")[1]?.status === "done");
    const t = saved(app, "Agente")[1];
    assert.deepEqual([t.due, t.fromAgent, t.subtasks.map((s) => `${s.text}:${s.done}`).join()], ["2030-01-31", true, "a:true,b:false,c:false"]);
    assert.match((await call("task_update", { id: made.id, due: "31/02" })).error, /AAAA-MM-DD/);
    assert.match((await call("task_update", { id: "nada", text: "x" })).error, /não existe/);
  });

  appTest("tarefas de todos os projetos, e arquivo danificado não é sobrescrito", async (app) => {
    await app.newProject("Alfa");
    await addTasks(app, "da alfa");
    await app.until("salvo", () => saved(app, "Alfa")?.length === 1);
    await app.newProject("Beta");
    await addTasks(app, "da beta !");
    await app.until("salvo", () => saved(app, "Beta")?.length === 1);
    await app.clickOn(".tasks-row");
    await app.until("quadro geral", () => app.box(".tk-all"));
    const all = () => app.js(`() => [...document.querySelectorAll(".tk-all .tk-text")].map((e) => e.textContent)`);
    assert.deepEqual((await all()).sort(), ["da alfa", "da beta"]);
    assert.equal(await app.js(`() => document.querySelector(".tasks-row b").textContent`), "2");
    await shot(app, "tarefas-todas");
    await app.clickOn(".tk-tabs button", "Prioridade");
    await app.until("filtro", async () => (await all()).join() === "da beta");
    await app.clickOn(".tk-tabs button", "Todas");

    // Mandar uma tarefa de outro projeto abre o projeto dela.
    await app.clickOn(".tk-all .tk-text", "da alfa");
    await app.clickOn(".tk-detail .tk-go");
    await app.clickOn(".tk-prompt .tk-go");
    await app.until("projeto Alfa aberto", () => app.js(`() => document.querySelector('aside [aria-current="true"]').textContent.includes("Alfa")`));
    await app.until("enviada", () => saved(app, "Alfa")[0].status === "doing", 20_000);
    assert.equal(await app.box(".tk-all"), null);

    mkdirSync(join(spaceDir(app), "Beta", ".logstudio"), { recursive: true });
    writeFileSync(tasksFile(app, "Beta"), "{ quebrado");
    await app.newProject("Gama"); // a lista de projetos mudou: lê tudo de novo
    await app.clickOn("aside *", "Beta");
    await app.until("aviso na janela", () => app.js(`() => /danificado/.test(document.querySelector(".tk-message")?.textContent ?? "")`));
    assert.equal(readFileSync(tasksFile(app, "Beta"), "utf8"), "{ quebrado");
  });
});
