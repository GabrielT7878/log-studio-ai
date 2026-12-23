import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { closeSettings, createInTree, expect, openSettings, spaceDir, test, treeItem, unique } from "./app";

test.describe("Backup", () => {
  test("faz backup da estrutura e do canvas e restaura numa pasta nova", async ({ app }) => {
    // Projeto com uma janela de anexo (canvas no .logstudio.json + arquivo em .logstudio/anexos).
    const project = unique("Backup");
    await createInTree(app, "Novo projeto", project);
    await treeItem(app, project).click();
    await app.locator(".canvas").click({ position: { x: 300, y: 300 } });
    await app.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(["a,b\n1,2\n"], "dados.csv", { type: "text/csv" }));
      document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true }));
    });
    await expect(app.locator(".attachment-node").last().locator(".at-name")).toHaveText("dados.csv");
    // Arquivos comuns do projeto NÃO entram no backup; só a pasta (estrutura) entra.
    const projectDir = join(spaceDir(), project);
    mkdirSync(join(projectDir, "src"), { recursive: true });
    writeFileSync(join(projectDir, "src", "main.ts"), "console.log(1);");
    writeFileSync(join(projectDir, "notas.md"), "olá");

    await openSettings(app);
    const modal = app.locator(".st-modal");
    await modal.getByRole("button", { name: "Fazer backup agora" }).click();
    await expect(modal.locator(".st-ok")).toContainText("Backup concluído", { timeout: 30_000 });

    const dir = join(process.env.LOGSTUDIO_BACKUP_DIR!, "versoes");
    const versions = readdirSync(dir).filter((n) => n.startsWith("LogStudio-backup-") && n.endsWith(".json"));
    expect(versions.length).toBeGreaterThan(0);
    expect(readdirSync(dir).some((n) => n.endsWith(".tmp"))).toBe(false);

    // O mais novo fica no topo da lista; restaurar pede confirmação.
    const list = modal.getByRole("list", { name: "Backups" });
    await list.getByRole("button", { name: "Restaurar…" }).first().click();
    await list.getByRole("button", { name: "Restaurar", exact: true }).click();
    const restored = modal.locator(".st-restored");
    await expect(restored).toBeVisible({ timeout: 30_000 });
    const target = (await restored.getAttribute("title"))!;

    const root = process.env.LOGSTUDIO_PROJECTS_ROOT!;
    expect(basename(target).startsWith(`${basename(root)}-restaurado-`)).toBe(true);
    const space = basename(spaceDir());
    const meta = readFileSync(join(target, space, ".logstudio.json"), "utf-8");
    expect(meta).toContain(project);
    expect(meta).toContain("dados.csv");
    const anexos = join(target, space, project, ".logstudio", "anexos");
    expect(existsSync(anexos) && readdirSync(anexos).some((n) => n.endsWith(".csv"))).toBe(true);
    expect(existsSync(join(target, space, project, "src"))).toBe(true);
    expect(existsSync(join(target, space, project, "src", "main.ts"))).toBe(false);
    expect(existsSync(join(target, space, project, "notas.md"))).toBe(false);

    await closeSettings(app);
  });

  test("liga e desliga o backup automático e a escolha fica salva", async ({ app }) => {
    await openSettings(app);
    const toggle = app.getByRole("switch", { name: "Backup automático" });
    // Nos testes e2e o automático vem desligado por padrão — mas as configurações do
    // build de testes ficam salvas entre execuções, então parte do estado atual.
    await expect(toggle).toHaveAttribute("aria-checked", /true|false/);
    const before = await toggle.getAttribute("aria-checked");
    const after = before === "true" ? "false" : "true";
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", after);

    await closeSettings(app);
    await openSettings(app);
    await expect(toggle).toHaveAttribute("aria-checked", after);

    await toggle.click(); // volta ao estado anterior (o app é compartilhado entre os testes)
    await expect(toggle).toHaveAttribute("aria-checked", before!);
    await closeSettings(app);
  });
});
