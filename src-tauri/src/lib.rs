mod agent_bridge;
mod attachments;
mod backup;
mod backup_store;
mod boards;
mod fetch;
mod filename;
mod files;
mod images;
mod import;
mod local_site;
mod portal;
mod pty;
mod releases;
mod settings;
#[cfg(unix)]
mod shell_env;
mod spaces;
mod tasks;
mod usage;
mod watcher;
mod workspace;

use agent_bridge::Bridge;
use local_site::LocalSites;
use pty::{Agent, CanvasLink, PtyEvent, PtyManager};
use settings::Settings;
use tauri::ipc::Channel;
use spaces::SpacesInfo;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;
use workspace::{DropPos, Kind, Node, View};

type CmdResult<T> = Result<T, String>;

struct AppState {
    /// O Mutex também serializa as operações no disco (uma por vez).
    settings: Mutex<Settings>,
}

/// Executa `f` com a raiz dos projetos, segurando o lock durante a operação.
fn with_root<T>(state: &State<'_, AppState>, f: impl FnOnce(&Path) -> CmdResult<T>) -> CmdResult<T> {
    let guard = state
        .settings
        .lock()
        .map_err(|_| "Estado interno indisponível.".to_string())?;
    f(&guard.projects_root)
}

/// Executa `f` com o diretório do espaço de trabalho `space`.
fn with_space<T>(
    state: &State<'_, AppState>,
    space: &str,
    f: impl FnOnce(&Path) -> CmdResult<T>,
) -> CmdResult<T> {
    with_root(state, |root| f(&spaces::dir_of(root, space)?))
}

#[derive(serde::Serialize)]
struct Created {
    tree: Vec<Node>,
    id: String,
}

// ---------------- Configurações ----------------

#[tauri::command]
fn get_settings(state: State<'_, AppState>) -> CmdResult<Settings> {
    state
        .settings
        .lock()
        .map(|s| s.clone())
        .map_err(|_| "Estado interno indisponível.".to_string())
}

#[tauri::command(async)]
fn set_projects_root(app: AppHandle, state: State<'_, AppState>, path: String) -> CmdResult<Settings> {
    let path = PathBuf::from(path.trim());
    if !path.is_absolute() {
        return Err("Escolha um caminho absoluto.".into());
    }
    std::fs::create_dir_all(&path).map_err(|e| format!("Não foi possível criar o diretório: {e}"))?;

    let mut guard = state
        .settings
        .lock()
        .map_err(|_| "Estado interno indisponível.".to_string())?;
    let mut next = guard.clone();
    next.projects_root = path;
    settings::save(&app, &next)?;
    *guard = next.clone();
    Ok(next)
}

// ---------------- Backup ----------------

#[derive(Default)]
struct BackupState {
    /// Backup, verificação, exportação ou restauração: um de cada vez.
    running: AtomicBool,
    verifying: AtomicBool,
    cancel: AtomicBool,
}

/// Solta a trava de "backup em andamento" ao sair (inclusive em erro).
struct RunningGuard<'a>(&'a AtomicBool);
impl Drop for RunningGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct BackupStatus {
    dir: PathBuf,
    auto: bool,
    last_backup_at: Option<i64>,
    last_verified_at: Option<i64>,
    running: bool,
    /// O que está rodando é só a verificação (pode ser interrompida).
    verifying: bool,
    /// O último backup foi interrompido (ficou o marcador): fazer um agora.
    needs_recovery: bool,
}

fn backup_status_of(app: &AppHandle, state: &State<'_, AppState>, bk: &BackupState) -> CmdResult<BackupStatus> {
    let s = state
        .settings
        .lock()
        .map_err(|_| "Estado interno indisponível.".to_string())?;
    Ok(BackupStatus {
        dir: settings::backup_dir(app, &s),
        auto: settings::backup_auto(&s),
        last_backup_at: s.backup.last_backup_at,
        last_verified_at: s.backup.last_verified_at,
        running: bk.running.load(Ordering::SeqCst),
        verifying: bk.verifying.load(Ordering::SeqCst),
        needs_recovery: settings::backup_pending_file(app).is_ok_and(|p| p.exists()),
    })
}

/// (raiz, pasta de backups) — copiados para não segurar o lock durante o backup.
fn backup_paths(app: &AppHandle, state: &State<'_, AppState>) -> CmdResult<(PathBuf, PathBuf)> {
    let s = state
        .settings
        .lock()
        .map_err(|_| "Estado interno indisponível.".to_string())?;
    Ok((s.projects_root.clone(), settings::backup_dir(app, &s)))
}

/// Reserva a pasta de backups até o retorno ser descartado.
fn start_backup_work(bk: &BackupState) -> CmdResult<RunningGuard<'_>> {
    if bk.running.swap(true, Ordering::SeqCst) {
        return Err("Já há um backup em andamento.".into());
    }
    bk.cancel.store(false, Ordering::SeqCst);
    Ok(RunningGuard(&bk.running))
}

#[tauri::command(async)]
fn backup_status(app: AppHandle, state: State<'_, AppState>, bk: State<'_, BackupState>) -> CmdResult<BackupStatus> {
    backup_status_of(&app, &state, &bk)
}

/// Faz um backup da estrutura dos projetos e dos canvas. Emite `backup://progress` ({ done, total }).
#[tauri::command(async)]
fn backup_create(
    app: AppHandle,
    state: State<'_, AppState>,
    bk: State<'_, BackupState>,
) -> CmdResult<backup::BackupInfo> {
    let _running = start_backup_work(&bk)?;
    let (root, dest) = backup_paths(&app, &state)?;

    // Um .zip.tmp é de um backup interrompido das versões antigas do app.
    for tmp in backup::stale_tmps(&dest) {
        let _ = trash::delete(&tmp);
    }
    // O marcador só some depois do sucesso: se o app cair no meio, o próximo início refaz.
    let pending = settings::backup_pending_file(&app)?;
    if let Some(dir) = pending.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    std::fs::write(&pending, backup::now_secs().to_string())
        .map_err(|e| format!("Não foi possível iniciar o backup: {e}"))?;

    let version = app.package_info().version.to_string();
    let info = backup::create(&root, &dest, &version, &bk.cancel, |p| {
        let _ = app.emit("backup://progress", p);
    })?;

    backup::prune(&dest);
    if let Ok(mut s) = state.settings.lock() {
        s.backup.last_backup_at = Some(info.created_at);
        if let Err(e) = settings::save(&app, &s) {
            eprintln!("{e}");
        }
    }
    let _ = std::fs::remove_file(&pending);
    Ok(info)
}

/// Pede para o backup em andamento parar (o marcador fica: refaz no próximo início).
#[tauri::command]
fn backup_cancel(bk: State<'_, BackupState>) {
    bk.cancel.store(true, Ordering::SeqCst);
}

#[tauri::command(async)]
fn backup_list(app: AppHandle, state: State<'_, AppState>) -> CmdResult<Vec<backup::BackupInfo>> {
    let (_, dest) = backup_paths(&app, &state)?;
    Ok(backup::list(&dest))
}

/// Algo mudou desde o último backup? (sem backup ainda: sim)
#[tauri::command(async)]
fn backup_has_changes(app: AppHandle, state: State<'_, AppState>) -> CmdResult<bool> {
    let last = state
        .settings
        .lock()
        .map_err(|_| "Estado interno indisponível.".to_string())?
        .backup
        .last_backup_at;
    let (root, _) = backup_paths(&app, &state)?;
    Ok(last.is_none_or(|t| backup::changed_since(&root, t)))
}

/// Releases publicados no GitHub (changelog), do mais novo para o mais antigo.
#[tauri::command(async)]
fn releases_list(app: AppHandle) -> CmdResult<Vec<releases::ReleaseInfo>> {
    releases::fetch(&app.package_info().version.to_string())
}

/// Restaura o backup `file` (nome dentro da pasta de backups) numa pasta nova ao lado da raiz.
#[tauri::command(async)]
fn backup_restore(
    app: AppHandle,
    state: State<'_, AppState>,
    bk: State<'_, BackupState>,
    file: String,
) -> CmdResult<backup::Restored> {
    let _running = start_backup_work(&bk)?;
    let (root, dest) = backup_paths(&app, &state)?;
    backup::restore(&dest, &file, &root)
}

/// Exporta o backup `file` como `.zip` no caminho escolhido pelo usuário.
#[tauri::command(async)]
fn backup_export(
    app: AppHandle,
    state: State<'_, AppState>,
    bk: State<'_, BackupState>,
    file: String,
    target: String,
) -> CmdResult<()> {
    let target = PathBuf::from(target);
    if !target.is_absolute() {
        return Err("Escolha um caminho absoluto.".into());
    }
    let _running = start_backup_work(&bk)?;
    let (_, dest) = backup_paths(&app, &state)?;
    backup::export(&dest, &file, &target, &bk.cancel, |p| {
        let _ = app.emit("backup://progress", p);
    })
}

/// Confere o conteúdo guardado nos backups e conserta o que der a partir dos originais.
#[tauri::command(async)]
fn backup_verify(
    app: AppHandle,
    state: State<'_, AppState>,
    bk: State<'_, BackupState>,
) -> CmdResult<backup::Checked> {
    let _running = start_backup_work(&bk)?;
    bk.verifying.store(true, Ordering::SeqCst);
    let _verifying = RunningGuard(&bk.verifying);
    let (root, dest) = backup_paths(&app, &state)?;
    let checked = backup::verify(&root, &dest, &bk.cancel, |p| {
        let _ = app.emit("backup://progress", p);
    })?;
    if let Ok(mut s) = state.settings.lock() {
        s.backup.last_verified_at = Some(backup::now_secs());
        if let Err(e) = settings::save(&app, &s) {
            eprintln!("{e}");
        }
    }
    Ok(checked)
}

#[tauri::command(async)]
fn set_backup_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    bk: State<'_, BackupState>,
    auto: Option<bool>,
    dir: Option<String>,
) -> CmdResult<BackupStatus> {
    {
        let mut s = state
            .settings
            .lock()
            .map_err(|_| "Estado interno indisponível.".to_string())?;
        let mut next = s.clone();
        if let Some(auto) = auto {
            next.backup.auto = Some(auto);
        }
        if let Some(dir) = dir {
            let dir = PathBuf::from(dir.trim());
            if !dir.is_absolute() {
                return Err("Escolha um caminho absoluto.".into());
            }
            std::fs::create_dir_all(&dir).map_err(|e| format!("Não foi possível criar o diretório: {e}"))?;
            next.backup.dir = Some(dir);
        }
        settings::save(&app, &next)?;
        *s = next;
    }
    backup_status_of(&app, &state, &bk)
}

// ---------------- Fechar o app (backup ao fechar) ----------------

/// Tempo para a interface responder ao pedido de fechar; sem resposta (travada), fecha.
const CLOSE_ACK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

#[derive(Default)]
struct CloseState {
    /// `app_exit` foi chamado: o próximo pedido de fechar passa direto.
    allowed: AtomicBool,
    /// A interface recebeu o último `app://close-requested`.
    acked: AtomicBool,
}

/// Com o backup automático ligado, segura o fechamento da janela principal e avisa a
/// interface (`app://close-requested`), que faz o backup e chama `app_exit`.
fn on_close_requested(window: &tauri::Window, api: &tauri::CloseRequestApi) {
    if window.label() != "main" {
        return;
    }
    let app = window.app_handle().clone();
    let close = app.state::<CloseState>();
    if close.allowed.load(Ordering::SeqCst) {
        return;
    }
    let auto = app
        .state::<AppState>()
        .settings
        .lock()
        .map(|s| settings::backup_auto(&s))
        .unwrap_or(false);
    if !auto {
        return;
    }
    api.prevent_close();
    close.acked.store(false, Ordering::SeqCst);
    let _ = window.emit("app://close-requested", ());
    std::thread::spawn(move || {
        std::thread::sleep(CLOSE_ACK_TIMEOUT);
        if !app.state::<CloseState>().acked.load(Ordering::SeqCst) {
            app.exit(0);
        }
    });
}

/// A interface recebeu o pedido de fechar (cancela o fechamento forçado por tempo).
#[tauri::command]
fn close_ack(close: State<'_, CloseState>) {
    close.acked.store(true, Ordering::SeqCst);
}

/// Fecha o app de verdade (depois do backup, ou "Cancelar e fechar").
#[tauri::command]
fn app_exit(app: AppHandle, close: State<'_, CloseState>) {
    close.allowed.store(true, Ordering::SeqCst);
    app.exit(0);
}

// ---------------- Espaços de trabalho ----------------

#[tauri::command(async)]
fn list_spaces(state: State<'_, AppState>) -> CmdResult<SpacesInfo> {
    with_root(&state, spaces::info)
}

#[tauri::command(async)]
fn create_space(state: State<'_, AppState>, name: String) -> CmdResult<SpacesInfo> {
    with_root(&state, |root| spaces::create(root, &name))
}

#[tauri::command(async)]
fn select_space(state: State<'_, AppState>, name: String) -> CmdResult<()> {
    with_root(&state, |root| spaces::select(root, &name))
}

#[tauri::command(async)]
fn rename_space(state: State<'_, AppState>, old_name: String, new_name: String) -> CmdResult<SpacesInfo> {
    with_root(&state, |root| spaces::rename(root, &old_name, &new_name))
}

#[tauri::command(async)]
fn delete_space(
    state: State<'_, AppState>,
    ptys: State<'_, PtyManager>,
    bridge: State<'_, BridgeState>,
    name: String,
) -> CmdResult<SpacesInfo> {
    with_root(&state, |root| {
        // Terminais rodando dentro do espaço seguram a pasta (o Windows não deixa movê-la).
        stop_terminals_under(&ptys, &bridge, &spaces::dir_of(root, &name)?);
        spaces::delete(root, &name)
    })
}

/// Encerra os terminais com cwd em `dir` (ou dentro) e os desliga da ponte do agente.
fn stop_terminals_under(ptys: &PtyManager, bridge: &BridgeState, dir: &Path) {
    for id in ptys.kill_under(dir) {
        if let Some(b) = bridge.0.as_ref() {
            b.unregister(&id);
        }
    }
}

// ---------------- Árvore de pastas/projetos (dentro de um espaço) ----------------

#[tauri::command(async)]
fn load_tree(state: State<'_, AppState>, space: String) -> CmdResult<Vec<Node>> {
    with_space(&state, &space, workspace::load)
}

#[tauri::command(async)]
fn create_folder(state: State<'_, AppState>, space: String, parent: Option<String>) -> CmdResult<Created> {
    with_space(&state, &space, |dir| workspace::create(dir, parent.as_deref(), Kind::Folder))
        .map(|(tree, id)| Created { tree, id })
}

#[tauri::command(async)]
fn create_project(state: State<'_, AppState>, space: String, parent: Option<String>) -> CmdResult<Created> {
    with_space(&state, &space, |dir| workspace::create(dir, parent.as_deref(), Kind::Project))
        .map(|(tree, id)| Created { tree, id })
}

#[derive(Default)]
struct ImportState {
    running: AtomicBool,
    cancel: AtomicBool,
}

#[derive(serde::Serialize)]
struct Imported {
    tree: Vec<Node>,
    id: String,
    /// Links que não puderam ser copiados.
    skipped: u64,
}

/// Copia a pasta `source` (de qualquer lugar do disco, escolhida pelo usuário) para o espaço,
/// como projeto novo. Emite `import://progress` ({ done, total }); `None` = cancelado.
#[tauri::command(async)]
fn import_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    imp: State<'_, ImportState>,
    space: String,
    parent: Option<String>,
    source: String,
) -> CmdResult<Option<Imported>> {
    if imp.running.swap(true, Ordering::SeqCst) {
        return Err("Já há uma importação em andamento.".into());
    }
    let _running = RunningGuard(&imp.running);
    imp.cancel.store(false, Ordering::SeqCst);

    // A cópia pode demorar: não segura o lock, para o app continuar salvando.
    let space_dir = with_space(&state, &space, |dir| Ok(dir.to_path_buf()))?;
    let source = import::check_source(Path::new(&source), &space_dir)?;
    let name = source.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let copied = import::copy(&source, &space_dir, &imp.cancel, |p| {
        let _ = app.emit("import://progress", p);
    })?;
    let Some(copied) = copied else { return Ok(None) };
    let (tree, id) = with_space(&state, &space, |dir| workspace::adopt(dir, parent.as_deref(), &copied.dir, &name))?;
    Ok(Some(Imported { tree, id, skipped: copied.skipped }))
}

/// Pede para a importação em andamento parar (o que já foi copiado é descartado).
#[tauri::command]
fn import_cancel(imp: State<'_, ImportState>) {
    imp.cancel.store(true, Ordering::SeqCst);
}

#[tauri::command(async)]
fn rename_node(state: State<'_, AppState>, space: String, id: String, name: String) -> CmdResult<Vec<Node>> {
    with_space(&state, &space, |dir| workspace::rename(dir, &id, &name))
}

#[tauri::command(async)]
fn delete_node(
    state: State<'_, AppState>,
    ptys: State<'_, PtyManager>,
    bridge: State<'_, BridgeState>,
    space: String,
    id: String,
) -> CmdResult<Vec<Node>> {
    with_space(&state, &space, |dir| {
        stop_terminals_under(&ptys, &bridge, &workspace::path_of(dir, &id)?);
        workspace::delete(dir, &id)
    })
}

/// Arquiva o item (encerra antes os terminais abertos nele, senão o Windows não deixa mover).
#[tauri::command(async)]
fn archive_node(
    state: State<'_, AppState>,
    ptys: State<'_, PtyManager>,
    bridge: State<'_, BridgeState>,
    space: String,
    id: String,
) -> CmdResult<Vec<Node>> {
    with_space(&state, &space, |dir| {
        stop_terminals_under(&ptys, &bridge, &workspace::path_of(dir, &id)?);
        workspace::archive(dir, &id)
    })
}

#[tauri::command(async)]
fn unarchive_node(state: State<'_, AppState>, space: String, id: String) -> CmdResult<Vec<Node>> {
    with_space(&state, &space, |dir| workspace::unarchive(dir, &id))
}

#[tauri::command(async)]
fn move_node(
    state: State<'_, AppState>,
    space: String,
    drag_id: String,
    target_id: Option<String>,
    pos: DropPos,
) -> CmdResult<Vec<Node>> {
    with_space(&state, &space, |dir| {
        workspace::move_node(dir, &drag_id, target_id.as_deref(), pos)
    })
}

#[tauri::command(async)]
fn set_expanded(state: State<'_, AppState>, space: String, id: String, expanded: bool) -> CmdResult<()> {
    with_space(&state, &space, |dir| workspace::set_expanded(dir, &id, expanded))
}

#[tauri::command(async)]
fn set_active_project(state: State<'_, AppState>, space: String, id: Option<String>) -> CmdResult<()> {
    with_space(&state, &space, |dir| workspace::set_active(dir, id.as_deref()))
}

#[tauri::command(async)]
fn save_project_view(state: State<'_, AppState>, space: String, id: String, view: View) -> CmdResult<()> {
    with_space(&state, &space, |dir| workspace::save_view(dir, &id, view))
}

#[tauri::command(async)]
fn save_project_canvas(
    state: State<'_, AppState>,
    space: String,
    id: String,
    nodes: serde_json::Value,
) -> CmdResult<()> {
    with_space(&state, &space, |dir| workspace::save_canvas(dir, &id, nodes))
}

// ---------------- Fontes do sistema ----------------

/// Nomes das famílias de fontes instaladas (para o seletor de fonte das notas).
#[tauri::command(async)]
fn list_fonts() -> Vec<String> {
    #[cfg(windows)]
    {
        let mut names: Vec<String> = dwrote::FontCollection::system()
            .families_iter()
            .filter_map(|family| family.family_name().ok())
            .filter(|name| !name.is_empty() && !name.starts_with('@')) // '@' = variantes verticais
            .collect();
        names.sort_by_key(|n| n.to_lowercase());
        names.dedup();
        names
    }
    #[cfg(not(windows))]
    {
        // fontconfig: uma família por linha, às vezes com nomes alternativos ("Nome,Apelido").
        let out = std::process::Command::new("fc-list").args([":", "family"]).output();
        let text = out.map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
        let mut names: Vec<String> = text
            .lines()
            .filter_map(|l| l.split(',').next())
            .map(|n| n.replace('\\', "").trim().to_string())
            .filter(|n| !n.is_empty() && !n.starts_with('.'))
            .collect();
        names.sort_by_key(|n| n.to_lowercase());
        names.dedup();
        names
    }
}

// ---------------- Terminais (PTY) ----------------

/// Inicia (ou reinicia) o terminal `id` no diretório do projeto `project`.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
fn pty_spawn(
    state: State<'_, AppState>,
    ptys: State<'_, PtyManager>,
    bridge: State<'_, BridgeState>,
    id: String,
    space: String,
    project: String,
    agent: String,
    cols: u16,
    rows: u16,
    command: Option<String>,
    on_event: Channel<PtyEvent>,
) -> CmdResult<()> {
    // `command` só vale para agent = "script" (janela Script do canvas).
    let agent = Agent::parse(&agent, command)?;
    // O diretório vem da árvore real do espaço (nunca de um caminho enviado pelo frontend).
    let cwd = with_space(&state, &space, |dir| workspace::path_of(dir, &project))?;
    // Claude Code: liga o agente ao canvas do projeto (ferramentas MCP).
    let link = match (&agent, bridge.0.as_ref()) {
        (Agent::Claude, Some(b)) => match b.register(&id, &space, &project) {
            Ok((mcp_config, token)) => Some(CanvasLink {
                mcp_config,
                url: b.url(),
                token,
                terminal_id: id.clone(),
            }),
            Err(e) => {
                eprintln!("{e}");
                None
            }
        },
        _ => None,
    };
    ptys.spawn(id, agent, &cwd, cols, rows, on_event, link)
}

/// Agente: imagem a partir de um caminho (absoluto ou relativo ao projeto) ou URL http(s).
#[tauri::command(async)]
fn agent_import_image(
    state: State<'_, AppState>,
    space: String,
    project_id: String,
    source: String,
) -> CmdResult<String> {
    let dir = project_dir(&state, &space, &project_id)?;
    match fetch::resolve(&dir, &source)? {
        fetch::Source::Path(p) => images::import(&dir, &p),
        fetch::Source::Url(url) => {
            let (bytes, name) = fetch::download(&url, images::MAX_BYTES as u64)?;
            images::save(&dir, &bytes, Some(&name).filter(|n| !n.is_empty()).map(String::as_str))
        }
    }
}

/// Agente: anexo a partir de um caminho (absoluto ou relativo ao projeto) ou URL http(s).
#[tauri::command(async)]
fn agent_attach_file(
    state: State<'_, AppState>,
    space: String,
    project_id: String,
    source: String,
) -> CmdResult<attachments::Attached> {
    let dir = project_dir(&state, &space, &project_id)?;
    match fetch::resolve(&dir, &source)? {
        fetch::Source::Path(p) => attachments::import(&dir, &p),
        fetch::Source::Url(url) => {
            let (bytes, name) = fetch::download(&url, attachments::MAX_BYTES)?;
            attachments::save(&dir, if name.is_empty() { "arquivo" } else { &name }, &bytes)
        }
    }
}

// ---------------- Quadros (Excalidraw) ----------------

#[tauri::command(async)]
fn board_load(state: State<'_, AppState>, space: String, project_id: String, id: String) -> CmdResult<Option<String>> {
    let dir = project_dir(&state, &space, &project_id)?;
    boards::load(&dir, &id)
}

#[tauri::command(async)]
fn board_save(
    state: State<'_, AppState>,
    space: String,
    project_id: String,
    id: String,
    content: String,
) -> CmdResult<()> {
    let dir = project_dir(&state, &space, &project_id)?;
    boards::save(&dir, &id, &content)
}

#[tauri::command(async)]
fn board_delete(state: State<'_, AppState>, space: String, project_id: String, id: String) -> CmdResult<()> {
    let dir = project_dir(&state, &space, &project_id)?;
    boards::remove(&dir, &id)
}

// ---------------- Tarefas ----------------

/// Tarefas de todos os projetos do espaço.
#[tauri::command(async)]
fn tasks_load(state: State<'_, AppState>, space: String) -> CmdResult<Vec<tasks::ProjectTasks>> {
    with_space(&state, &space, tasks::load_space)
}

#[tauri::command(async)]
fn tasks_save(
    state: State<'_, AppState>,
    space: String,
    project_id: String,
    tasks: serde_json::Value,
) -> CmdResult<()> {
    with_space(&state, &space, |dir| tasks::save(&workspace::path_of(dir, &project_id)?, &tasks))
}

/// Ponte do agente (None se o servidor local não subiu).
struct BridgeState(Option<Arc<Bridge>>);

/// Resposta do canvas a um pedido do agente.
#[tauri::command]
fn agent_reply(bridge: State<'_, BridgeState>, req_id: u64, ok: bool, result: serde_json::Value) {
    if let Some(b) = bridge.0.as_ref() {
        b.reply(req_id, ok, result);
    }
}

#[tauri::command]
fn pty_write(ptys: State<'_, PtyManager>, id: String, data: String) -> CmdResult<()> {
    ptys.write(&id, &data)
}

#[tauri::command]
fn pty_resize(ptys: State<'_, PtyManager>, id: String, cols: u16, rows: u16) -> CmdResult<()> {
    ptys.resize(&id, cols, rows)
}

#[tauri::command]
fn pty_kill(ptys: State<'_, PtyManager>, bridge: State<'_, BridgeState>, id: String) {
    ptys.kill(&id);
    if let Some(b) = bridge.0.as_ref() {
        b.unregister(&id);
    }
}

/// Encerra todos os terminais (o frontend chama ao iniciar, para limpar órfãos de um recarregamento).
#[tauri::command]
fn pty_kill_all(ptys: State<'_, PtyManager>, bridge: State<'_, BridgeState>) {
    ptys.kill_all();
    if let Some(b) = bridge.0.as_ref() {
        b.unregister_all();
    }
}

/// Programa de arquivos do sistema, nas mensagens.
const FILE_MANAGER: &str = if cfg!(windows) { "Explorer" } else { "gerenciador de arquivos" };

#[tauri::command(async)]
fn open_in_explorer(app: AppHandle, state: State<'_, AppState>, space: String, id: String) -> CmdResult<()> {
    let path = with_space(&state, &space, |dir| workspace::path_of(dir, &id))?;
    app.opener()
        .open_path(path.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| format!("Não foi possível abrir no {FILE_MANAGER}: {e}"))
}

/// Cria a pasta (se ainda não existir) e a abre no Explorer.
fn open_dir(app: &AppHandle, dir: &Path, what: &str) -> CmdResult<()> {
    std::fs::create_dir_all(dir).map_err(|e| format!("Não foi possível abrir a pasta {what}: {e}"))?;
    app.opener()
        .open_path(dir.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| format!("Não foi possível abrir a pasta {what}: {e}"))
}

/// Abre no Explorer a pasta dos backups configurada.
#[tauri::command(async)]
fn backup_open_dir(app: AppHandle, state: State<'_, AppState>) -> CmdResult<()> {
    let dir = {
        let s = state.settings.lock().map_err(|_| "Estado interno indisponível.".to_string())?;
        settings::backup_dir(&app, &s)
    };
    open_dir(&app, &dir, "dos backups")
}

/// Abre no Explorer o diretório padrão dos projetos.
#[tauri::command(async)]
fn open_projects_root(app: AppHandle, state: State<'_, AppState>) -> CmdResult<()> {
    let dir = {
        let s = state.settings.lock().map_err(|_| "Estado interno indisponível.".to_string())?;
        s.projects_root.clone()
    };
    open_dir(&app, &dir, "dos projetos")
}

/// URL `vscode://file/<caminho>` (barras normais; caracteres especiais em %XX).
fn vscode_url(path: &Path) -> String {
    let p = path.to_string_lossy().replace('\\', "/");
    let mut out = String::from("vscode://file/");
    for b in p.trim_start_matches('/').bytes() {
        if b.is_ascii_alphanumeric() || b"-._~/:".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[tauri::command(async)]
fn open_in_vscode(app: AppHandle, state: State<'_, AppState>, space: String, id: String) -> CmdResult<()> {
    let path = with_space(&state, &space, |dir| workspace::path_of(dir, &id))?;
    app.opener()
        .open_url(vscode_url(&path), None::<&str>)
        .map_err(|e| format!("Não foi possível abrir no VS Code: {e}"))
}

// ---------------- Imagens do canvas ----------------

/// Diretório de um projeto (o lock é liberado antes de mexer nos arquivos).
fn project_dir(state: &State<'_, AppState>, space: &str, project_id: &str) -> CmdResult<PathBuf> {
    with_space(state, space, |dir| workspace::path_of(dir, project_id))
}

/// Decodifica "%XX" (os cabeçalhos HTTP só aceitam ASCII; o frontend usa encodeURIComponent).
pub(crate) fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn header(request: &tauri::ipc::Request<'_>, name: &str) -> CmdResult<String> {
    request
        .headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .and_then(percent_decode)
        .ok_or_else(|| format!("Cabeçalho {name} ausente."))
}

/// Imagem colada: corpo = bytes da imagem; cabeçalhos x-space / x-project
/// e x-name (opcional: nome original, usado no nome do arquivo salvo).
#[tauri::command]
fn save_canvas_image(state: State<'_, AppState>, request: tauri::ipc::Request<'_>) -> CmdResult<String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Imagem inválida.".into());
    };
    let dir = project_dir(&state, &header(&request, "x-space")?, &header(&request, "x-project")?)?;
    let name = header(&request, "x-name").ok();
    images::save(&dir, bytes, name.as_deref())
}

/// Imagens arrastadas do Explorer: copia cada uma para o projeto.
/// Ignora o que não for imagem; erro só se nenhuma der certo.
#[tauri::command(async)]
fn import_canvas_images(
    state: State<'_, AppState>,
    space: String,
    project_id: String,
    paths: Vec<String>,
) -> CmdResult<Vec<String>> {
    let dir = project_dir(&state, &space, &project_id)?;
    let mut names = Vec::new();
    let mut first_err = None;
    for p in paths.iter().map(Path::new).filter(|p| images::is_image_path(p)) {
        match images::import(&dir, p) {
            Ok(name) => names.push(name),
            Err(e) => {
                first_err.get_or_insert(e);
            }
        }
    }
    match (names.is_empty(), first_err) {
        (true, Some(e)) => Err(e),
        _ => Ok(names),
    }
}

#[tauri::command(async)]
fn read_canvas_image(
    state: State<'_, AppState>,
    space: String,
    project_id: String,
    file: String,
) -> CmdResult<tauri::ipc::Response> {
    let dir = project_dir(&state, &space, &project_id)?;
    images::read(&dir, &file).map(tauri::ipc::Response::new)
}

#[tauri::command(async)]
fn delete_canvas_image(state: State<'_, AppState>, space: String, project_id: String, file: String) -> CmdResult<()> {
    let dir = project_dir(&state, &space, &project_id)?;
    images::remove(&dir, &file)
}

// ---------------- Navegador de arquivos ("Pasta") ----------------
// Caminhos sempre relativos ao diretório do projeto (validados em files::resolve).

#[tauri::command(async)]
fn fs_list(state: State<'_, AppState>, space: String, project_id: String, rel: String) -> CmdResult<Vec<files::Entry>> {
    let dir = project_dir(&state, &space, &project_id)?;
    files::list(&dir, &rel)
}

/// Observa a pasta `rel` do projeto: mudanças viram o evento `fs-changed` com `key`.
#[tauri::command(async)]
fn fs_watch(
    app: AppHandle,
    state: State<'_, AppState>,
    watches: State<'_, watcher::Watches>,
    space: String,
    project_id: String,
    rel: String,
    key: String,
) -> CmdResult<()> {
    let dir = files::resolve(&project_dir(&state, &space, &project_id)?, &rel)?;
    watches.watch(app, key, &dir)
}

#[tauri::command]
fn fs_unwatch(watches: State<'_, watcher::Watches>, key: String) {
    watches.unwatch(&key);
}

#[tauri::command(async)]
fn fs_read_text(
    state: State<'_, AppState>,
    space: String,
    project_id: String,
    rel: String,
) -> CmdResult<files::TextFile> {
    let dir = project_dir(&state, &space, &project_id)?;
    files::read_text(&dir, &rel)
}

#[tauri::command(async)]
fn fs_read_bytes(
    state: State<'_, AppState>,
    space: String,
    project_id: String,
    rel: String,
) -> CmdResult<tauri::ipc::Response> {
    let dir = project_dir(&state, &space, &project_id)?;
    files::read_bytes(&dir, &rel).map(tauri::ipc::Response::new)
}

#[tauri::command(async)]
fn fs_write_text(
    state: State<'_, AppState>,
    space: String,
    project_id: String,
    rel: String,
    content: String,
) -> CmdResult<()> {
    let dir = project_dir(&state, &space, &project_id)?;
    files::write_text(&dir, &rel, &content)
}

#[tauri::command(async)]
fn fs_create(
    state: State<'_, AppState>,
    space: String,
    project_id: String,
    dir: String,
    name: String,
    is_dir: bool,
) -> CmdResult<String> {
    let root = project_dir(&state, &space, &project_id)?;
    files::create(&root, &dir, &name, is_dir)
}

#[tauri::command(async)]
fn fs_move(
    state: State<'_, AppState>,
    space: String,
    project_id: String,
    from: String,
    to_dir: String,
) -> CmdResult<String> {
    let root = project_dir(&state, &space, &project_id)?;
    files::move_item(&root, &from, &to_dir)
}

/// Renomeia o arquivo/pasta `rel` do projeto; devolve o caminho relativo novo.
#[tauri::command(async)]
fn fs_rename(state: State<'_, AppState>, space: String, project_id: String, rel: String, name: String) -> CmdResult<String> {
    let root = project_dir(&state, &space, &project_id)?;
    files::rename(&root, &rel, &name)
}

/// Manda o arquivo/pasta `rel` do projeto para a Lixeira.
#[tauri::command(async)]
fn fs_delete(state: State<'_, AppState>, space: String, project_id: String, rel: String) -> CmdResult<()> {
    let root = project_dir(&state, &space, &project_id)?;
    files::delete(&root, &rel)
}

#[tauri::command(async)]
fn fs_search(
    state: State<'_, AppState>,
    space: String,
    project_id: String,
    query: String,
) -> CmdResult<Vec<files::SearchHit>> {
    let dir = project_dir(&state, &space, &project_id)?;
    files::search(&dir, &query)
}

// ---------------- Portal (página web no canvas) ----------------

/// Diz se o site bloqueia ser mostrado dentro do app (iframe).
#[tauri::command(async)]
fn portal_check(url: String) -> CmdResult<portal::FrameCheck> {
    portal::check(&url)
}

struct LocalSitesState(Option<Arc<LocalSites>>);

/// URL para mostrar no Portal um HTML do projeto (`file` relativo ao projeto).
/// Serve só a pasta desse arquivo, numa origem própria (ver `local_site.rs`).
#[tauri::command(async)]
fn portal_local_url(
    state: State<'_, AppState>,
    sites: State<'_, LocalSitesState>,
    space: String,
    project_id: String,
    file: String,
) -> CmdResult<String> {
    let sites = sites.0.as_ref().ok_or("O servidor do Portal não está disponível.")?;
    let dir = project_dir(&state, &space, &project_id)?;
    let path = files::resolve(&dir, &file)?;
    if !path.is_file() {
        return Err(format!("Arquivo não encontrado: {file}"));
    }
    if !local_site::is_html(&path) {
        return Err("O Portal só abre arquivos .html ou .htm.".into());
    }
    let root = path.parent().ok_or("Caminho inválido.")?;
    sites.url_for(root, &path)
}

/// Caminho escolhido no seletor de arquivos → caminho relativo ao projeto ("a/b.html").
/// Só converte (não lê nem altera nada); recusa arquivos fora do projeto.
#[tauri::command(async)]
fn portal_relative_path(
    state: State<'_, AppState>,
    space: String,
    project_id: String,
    path: String,
) -> CmdResult<String> {
    let outside = || "Só é possível abrir arquivos HTML de dentro do projeto.".to_string();
    let dir = project_dir(&state, &space, &project_id)?;
    let real_dir = std::fs::canonicalize(&dir).map_err(|e| e.to_string())?;
    let real = std::fs::canonicalize(&path).map_err(|_| format!("Arquivo não encontrado: {path}"))?;
    let rel = real.strip_prefix(&real_dir).map_err(|_| outside())?;
    let parts: Vec<String> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .collect();
    if parts.is_empty() {
        return Err(outside());
    }
    Ok(parts.join("/"))
}

// ---------------- Anexos (qualquer arquivo no canvas) ----------------

/// Arquivos escolhidos no seletor ou arrastados do Explorer: copia cada um para os anexos.
/// Ignora os que falharem; erro só se nenhum der certo.
#[tauri::command(async)]
fn import_attachments(
    state: State<'_, AppState>,
    space: String,
    project_id: String,
    paths: Vec<String>,
) -> CmdResult<Vec<attachments::Attached>> {
    let dir = project_dir(&state, &space, &project_id)?;
    let mut out = Vec::new();
    let mut first_err = None;
    for p in &paths {
        match attachments::import(&dir, Path::new(p)) {
            Ok(a) => out.push(a),
            Err(e) => {
                first_err.get_or_insert(e);
            }
        }
    }
    match (out.is_empty(), first_err) {
        (true, Some(e)) => Err(e),
        _ => Ok(out),
    }
}

/// Arquivo colado (Ctrl+V): corpo = bytes; cabeçalhos x-space / x-project / x-name.
#[tauri::command]
fn save_attachment(state: State<'_, AppState>, request: tauri::ipc::Request<'_>) -> CmdResult<attachments::Attached> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Arquivo inválido.".into());
    };
    let dir = project_dir(&state, &header(&request, "x-space")?, &header(&request, "x-project")?)?;
    attachments::save(&dir, &header(&request, "x-name")?, bytes)
}

/// Caminho do anexo para o protocolo de assets (PDF/vídeo/áudio). Libera só esse arquivo.
#[tauri::command(async)]
fn attachment_src(
    app: AppHandle,
    state: State<'_, AppState>,
    space: String,
    project_id: String,
    file: String,
) -> CmdResult<String> {
    let dir = project_dir(&state, &space, &project_id)?;
    let path = attachments::path(&dir, &file)?;
    app.asset_protocol_scope()
        .allow_file(&path)
        .map_err(|e| format!("Não foi possível liberar o anexo: {e}"))?;
    Ok(path.to_string_lossy().to_string())
}

/// Texto de um anexo (prévia de texto/código; até 5 MB).
#[tauri::command(async)]
fn attachment_read_text(
    state: State<'_, AppState>,
    space: String,
    project_id: String,
    file: String,
) -> CmdResult<files::TextFile> {
    let dir = project_dir(&state, &space, &project_id)?;
    attachments::path(&dir, &file)?;
    files::read_text(&attachments::dir(&dir), &file)
}

/// Abre o anexo no app padrão do sistema (nunca executáveis/scripts).
#[tauri::command(async)]
fn open_attachment(
    app: AppHandle,
    state: State<'_, AppState>,
    space: String,
    project_id: String,
    file: String,
) -> CmdResult<()> {
    if attachments::is_dangerous(&file) {
        return Err("Por segurança, executáveis e scripts não são abertos pelo app.".into());
    }
    let dir = project_dir(&state, &space, &project_id)?;
    let path = attachments::path(&dir, &file)?;
    app.opener()
        .open_path(path.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| format!("Não foi possível abrir: {e}"))
}

/// Mostra o anexo selecionado no Explorer.
#[tauri::command(async)]
fn reveal_attachment(
    app: AppHandle,
    state: State<'_, AppState>,
    space: String,
    project_id: String,
    file: String,
) -> CmdResult<()> {
    let dir = project_dir(&state, &space, &project_id)?;
    let path = attachments::path(&dir, &file)?;
    app.opener()
        .reveal_item_in_dir(&path)
        .map_err(|e| format!("Não foi possível mostrar no {FILE_MANAGER}: {e}"))
}

#[tauri::command(async)]
fn delete_attachment(state: State<'_, AppState>, space: String, project_id: String, file: String) -> CmdResult<()> {
    let dir = project_dir(&state, &space, &project_id)?;
    attachments::remove(&dir, &file)
}

// ---------------- Uso do plano dos agentes ----------------

/// Limites de uso (5h, semanal, por modelo) do agente, pedidos ao próprio CLI (~1–5 s).
#[tauri::command(async)]
fn agent_usage(agent: String) -> usage::Report {
    usage::report(&agent)
}

/// Tempo máximo da splash: se a interface não chamar `splash_done`, mostra o app assim mesmo.
const SPLASH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// Fecha a splash e mostra a janela principal. Sem splash (ex.: build e2e), não faz nada.
fn finish_splash(app: &AppHandle) {
    let Some(splash) = app.get_webview_window("splash") else {
        return;
    };
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        let _ = main.set_focus();
    }
    let _ = splash.close();
}

/// Texto de status mostrado na splash enquanto o app carrega.
#[tauri::command]
fn splash_status(app: AppHandle, text: String) {
    let _ = app.emit_to("splash", "splash-status", text);
}

/// A interface terminou de carregar: fecha a splash e mostra a janela principal.
#[tauri::command]
fn splash_done(app: AppHandle) {
    finish_splash(&app);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Páginas dos Portais: pausa das animações (ver portal_pause.js).
        .plugin(
            tauri::plugin::Builder::<_, ()>::new("portal-pause")
                .js_init_script_on_all_frames(include_str!("portal_pause.js"))
                .build(),
        )
        .setup(|app| {
            // Lê o PATH do shell em segundo plano, para o primeiro terminal não esperar.
            #[cfg(unix)]
            std::thread::spawn(shell_env::path);
            let settings = settings::load(app.handle());
            let _ = std::fs::create_dir_all(&settings.projects_root);
            app.manage(AppState {
                settings: Mutex::new(settings),
            });
            app.manage(PtyManager::default());
            app.manage(BackupState::default());
            app.manage(ImportState::default());
            app.manage(CloseState::default());
            app.manage(watcher::Watches::default());
            let bridge = Bridge::start(app.handle().clone())
                .map_err(|e| eprintln!("{e}"))
                .ok();
            app.manage(BridgeState(bridge));
            let sites = LocalSites::start().map_err(|e| eprintln!("{e}")).ok();
            app.manage(LocalSitesState(sites));
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(SPLASH_TIMEOUT);
                finish_splash(&handle);
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                on_close_requested(window, api);
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_settings,
            set_projects_root,
            backup_status,
            backup_create,
            backup_cancel,
            backup_list,
            backup_has_changes,
            backup_restore,
            backup_export,
            backup_verify,
            set_backup_settings,
            releases_list,
            close_ack,
            app_exit,
            list_spaces,
            create_space,
            select_space,
            rename_space,
            delete_space,
            load_tree,
            create_folder,
            create_project,
            import_folder,
            import_cancel,
            rename_node,
            delete_node,
            archive_node,
            unarchive_node,
            move_node,
            set_expanded,
            set_active_project,
            save_project_view,
            save_project_canvas,
            list_fonts,
            pty_spawn,
            pty_write,
            pty_resize,
            pty_kill,
            pty_kill_all,
            open_in_explorer,
            open_in_vscode,
            backup_open_dir,
            open_projects_root,
            agent_reply,
            board_load,
            board_save,
            board_delete,
            tasks_load,
            tasks_save,
            agent_import_image,
            agent_attach_file,
            save_canvas_image,
            import_canvas_images,
            read_canvas_image,
            delete_canvas_image,
            fs_list,
            fs_delete,
            fs_rename,
            fs_watch,
            fs_unwatch,
            fs_read_text,
            fs_read_bytes,
            fs_write_text,
            fs_search,
            fs_create,
            fs_move,
            portal_check,
            portal_local_url,
            portal_relative_path,
            import_attachments,
            save_attachment,
            attachment_src,
            attachment_read_text,
            open_attachment,
            reveal_attachment,
            delete_attachment,
            agent_usage,
            splash_status,
            splash_done,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // Ao fechar o app, encerra todos os terminais.
            if let tauri::RunEvent::Exit = event {
                app.state::<PtyManager>().kill_all();
                if let Some(b) = app.state::<BridgeState>().0.as_ref() {
                    b.unregister_all();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    #[test]
    fn decodes_percent_headers() {
        assert_eq!(super::percent_decode("Espa%C3%A7o%20A").as_deref(), Some("Espaço A"));
        assert_eq!(super::percent_decode("a%2Fb").as_deref(), Some("a/b"));
        assert_eq!(super::percent_decode("%ZZ"), None);
    }

    #[test]
    fn builds_vscode_url() {
        let p = std::path::Path::new(r"C:\Users\Eu\LogStudio\Projetos\Espaço A\P&D 100%");
        assert_eq!(
            super::vscode_url(p),
            "vscode://file/C:/Users/Eu/LogStudio/Projetos/Espa%C3%A7o%20A/P%26D%20100%25"
        );
    }

    #[test]
    fn lists_installed_fonts() {
        let fonts = super::list_fonts();
        println!("{} fontes; ex.: {:?}", fonts.len(), &fonts[..fonts.len().min(5)]);
        #[cfg(windows)]
        assert!(fonts.iter().any(|f| f == "Consolas" || f == "Arial"), "{fonts:?}");
        #[cfg(not(windows))]
        assert!(!fonts.is_empty());
    }
}
