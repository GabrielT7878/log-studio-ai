//! Backup da estrutura dos projetos e dos canvas (todos os espaços), em versões.
//!
//! - Entram: `.logstudio-workspaces.json`, o `.logstudio.json` de cada espaço (árvore +
//!   janelas de todos os projetos), tudo dentro de `<projeto>/.logstudio/` (imagens,
//!   anexos, quadros) e as pastas (vazias). Os demais arquivos dos projetos NÃO entram.
//! - Pastas de dependências/build (`node_modules`, `target`…) nem são percorridas.
//! - `versoes/<nome>.json`: a lista do que existia no momento (caminho → hash). O conteúdo fica
//!   em `objetos/`, guardado uma vez só (`backup_store.rs`): uma versão nova só ocupa o que
//!   mudou, e mesmo assim é completa — não depende de nenhuma outra.
//! - A lista só é gravada depois de todos os objetos dela: um backup interrompido (queda de
//!   energia, app encerrado à força) nunca parece válido.
//! - Retenção em camadas: o mais novo de cada uma das últimas 24 horas, 7 dias e 4 semanas que
//!   têm backup. As versões que saem são apagadas de vez (na Lixeira continuariam ocupando
//!   espaço); os `.zip` vão para a Lixeira.
//! - Os `.zip` das versões antigas do app continuam listados e restauráveis; o mesmo formato
//!   serve para exportar um backup.
//! - Restaurar extrai sempre numa pasta NOVA ao lado da raiz (nunca sobrescreve).

use crate::backup_store::{hash_file, valid_hash, PutError, ReadError, Store};
use chrono::{Datelike, Local, TimeZone};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, BufWriter, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use walkdir::WalkDir;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

type Res<T> = Result<T, String>;

pub const MANIFEST_FILE: &str = "backup-manifest.json";
pub const PENDING_FILE: &str = "backup.pending";
const MANIFEST_VERSION: u32 = 1;
const PREFIX: &str = "LogStudio-backup-";
const TMP_EXT: &str = ".zip.tmp";
const VERSIONS_DIR: &str = "versoes";
const VERSION_FORMAT: u32 = 2;
/// Um arquivo mexido tão perto do backup anterior pode ter mudado sem a data mudar: relê.
const RECENT_NS: i128 = 2_000_000_000;

const KEEP_HOURS: usize = 24;
const KEEP_DAYS: usize = 7;
const KEEP_WEEKS: usize = 4;

/// Pastas que não são percorridas (nem a estrutura delas entra no backup).
const SKIP_DIRS: &[&str] = &["node_modules", "target", "dist", ".git", ".venv", "venv", "__pycache__"];
/// Pasta com os arquivos das janelas do canvas (imagens, anexos, quadros).
const CANVAS_DIR: &str = ".logstudio";
/// Arquivos de metadados do app (lista de espaços; árvore + canvas de um espaço).
const META_FILES: &[&str] = &[".logstudio-workspaces.json", ".logstudio.json"];

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub version: u32,
    pub app_version: String,
    /// Segundos desde 1970 (UTC).
    pub created_at: i64,
    pub spaces: Vec<String>,
    pub files: u64,
    pub bytes: u64,
    /// Arquivos que não puderam ser lidos (ex.: travados por outro programa).
    #[serde(default)]
    pub skipped: Vec<String>,
}

/// Um backup encontrado na pasta de destino (enviado ao frontend).
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    pub file: String,
    /// Versão: tamanho total do conteúdo. `.zip`: tamanho do arquivo.
    pub size: u64,
    /// Quanto a versão ocupou a mais no disco (None = `.zip`, que é sempre inteiro).
    pub added: Option<u64>,
    pub created_at: i64,
    pub spaces: Vec<String>,
    pub files: u64,
    pub skipped: Vec<String>,
}

/// Uma versão do backup (`versoes/<nome>.json`).
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct Version {
    format: u32,
    app_version: String,
    created_at: i64,
    spaces: Vec<String>,
    skipped: Vec<String>,
    added: u64,
    /// Pastas, com `/`, cada uma depois da que a contém.
    dirs: Vec<String>,
    files: Vec<VersionFile>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct VersionFile {
    path: String,
    hash: String,
    size: u64,
    /// Data de modificação (nanossegundos desde 1970).
    mtime: i64,
}

impl Version {
    fn info(&self, file: String) -> BackupInfo {
        BackupInfo {
            file,
            size: self.files.iter().map(|f| f.size).sum(),
            added: Some(self.added),
            created_at: self.created_at,
            spaces: self.spaces.clone(),
            files: self.files.len() as u64,
            skipped: self.skipped.clone(),
        }
    }
}

/// Resultado de uma restauração.
#[derive(Serialize, Clone, Debug)]
pub struct Restored {
    pub path: String,
    /// Arquivos cujo conteúdo guardado está danificado (não foram restaurados).
    pub damaged: Vec<String>,
}

/// Resultado da verificação dos backups.
#[derive(Serialize, Clone, Debug, Default)]
pub struct Checked {
    pub objects: u64,
    /// Estavam danificados e foram regravados a partir do arquivo original.
    pub repaired: u64,
    /// Arquivos danificados sem conserto.
    pub damaged: Vec<String>,
}

#[derive(Serialize, Clone, Copy, Debug)]
pub struct Progress {
    pub done: u64,
    pub total: u64,
}

pub fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn skipped_dir(name: &str) -> bool {
    // (a cópia de uma importação em andamento também não entra)
    SKIP_DIRS.iter().any(|d| d.eq_ignore_ascii_case(name)) || name.starts_with(crate::import::TMP_PREFIX)
}

fn same_path(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// O arquivo entra no backup? Só metadados do app e o que está em `.logstudio/`.
fn wanted_file(root: &Path, path: &Path) -> bool {
    let name = path.file_name().map(|n| n.to_string_lossy()).unwrap_or_default();
    if name.to_lowercase().ends_with(".tmp") {
        return false;
    }
    META_FILES.contains(&name.as_ref())
        || path
            .strip_prefix(root)
            .is_ok_and(|rel| rel.parent().is_some_and(|p| p.components().any(|c| c.as_os_str() == CANVAS_DIR)))
}

/// Entradas que entram no backup: todas as pastas (menos `SKIP_DIRS` e a pasta de
/// backups, se estiver dentro da raiz) e os arquivos de `wanted_file`. Sem a raiz e
/// sem links simbólicos.
fn collect(root: &Path, dest: &Path) -> Res<Vec<walkdir::DirEntry>> {
    let mut out = Vec::new();
    let walker = WalkDir::new(root).follow_links(false).sort_by_file_name().into_iter().filter_entry(|e| {
        e.depth() == 0
            || !e.file_type().is_dir()
            || (!skipped_dir(&e.file_name().to_string_lossy()) && !same_path(e.path(), dest))
    });
    for entry in walker {
        let entry = entry.map_err(|e| format!("Não foi possível ler {}: {e}", root.display()))?;
        let ft = entry.file_type();
        if entry.depth() == 0 || ft.is_symlink() || (ft.is_file() && !wanted_file(root, entry.path())) {
            continue;
        }
        out.push(entry);
    }
    Ok(out)
}

/// Caminho dentro do zip: relativo à raiz, com `/`.
fn zip_name(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let parts: Vec<String> = rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// Nome livre para uma versão criada em `ts` (segundos), sem colidir com outra em `versions`.
fn file_name_for(versions: &Path, ts: i64) -> String {
    let stamp = Local
        .timestamp_opt(ts, 0)
        .single()
        .map(|d| d.format("%Y-%m-%d_%H%M%S").to_string())
        .unwrap_or_else(|| ts.to_string());
    let mut name = format!("{PREFIX}{stamp}.json");
    let mut n = 2;
    while versions.join(&name).exists() {
        name = format!("{PREFIX}{stamp}-{n}.json");
        n += 1;
    }
    name
}

/// Do mais antigo para o mais novo. No mesmo segundo, vale o número do nome ("x" < "x-2" < "x-10").
fn age_order(a: (i64, &str), b: (i64, &str)) -> std::cmp::Ordering {
    (a.0, a.1.len(), a.1).cmp(&(b.0, b.1.len(), b.1))
}

fn mtime_ns(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .and_then(|d| i64::try_from(d.as_nanos()).ok())
        .unwrap_or(0)
}

/// Cria um backup de `root` em `dest`: grava só o conteúdo que ainda não está guardado.
/// `progress` é chamado durante a cópia; `cancel` interrompe (o que já foi guardado é
/// aproveitado pelo próximo backup).
pub fn create(
    root: &Path,
    dest: &Path,
    app_version: &str,
    cancel: &AtomicBool,
    mut progress: impl FnMut(Progress),
) -> Res<BackupInfo> {
    if !root.is_dir() {
        return Err(format!("A pasta de projetos não existe: {}", root.display()));
    }
    let versions_dir = dest.join(VERSIONS_DIR);
    fs::create_dir_all(&versions_dir).map_err(|e| format!("Não foi possível criar a pasta de backups: {e}"))?;
    let store = Store::new(dest);

    // Mesmo tamanho e data que no backup anterior: não precisa nem ler o arquivo.
    let previous = versions(dest)
        .0
        .into_iter()
        .max_by(|(a, x), (b, y)| age_order((x.created_at, a), (y.created_at, b)))
        .map(|(_, v)| v);
    let previous_ns = previous.as_ref().map_or(0, |v| i128::from(v.created_at) * 1_000_000_000);
    let known: HashMap<&str, &VersionFile> =
        previous.iter().flat_map(|v| &v.files).map(|f| (f.path.as_str(), f)).collect();

    let created_at = now_secs();
    let entries = collect(root, dest)?;
    let total = entries.iter().filter(|e| e.file_type().is_file()).count() as u64;
    let mut version = Version {
        format: VERSION_FORMAT,
        app_version: app_version.to_string(),
        created_at,
        spaces: entries
            .iter()
            .filter(|e| e.depth() == 1 && e.file_type().is_dir())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect(),
        skipped: Vec::new(),
        added: 0,
        dirs: Vec::new(),
        files: Vec::new(),
    };

    let mut done = 0;
    progress(Progress { done, total });
    for entry in &entries {
        if cancel.load(Ordering::Relaxed) {
            return Err("Backup cancelado.".into());
        }
        let Some(path) = zip_name(root, entry.path()) else { continue };
        if entry.file_type().is_dir() {
            version.dirs.push(path);
            continue;
        }
        done += 1;
        // A data vem antes do conteúdo: se o arquivo mudar no meio, o próximo backup o relê.
        let meta = fs::metadata(entry.path()).ok();
        let (size, mtime) = meta.as_ref().map_or((0, 0), |m| (m.len(), mtime_ns(m)));
        let same = known.get(path.as_str()).filter(|f| {
            mtime != 0
                && f.size == size
                && f.mtime == mtime
                && i128::from(mtime) < previous_ns - RECENT_NS
                && store.has(&f.hash)
        });
        if let Some(f) = same {
            version.files.push(VersionFile { path, hash: f.hash.clone(), size, mtime });
        } else {
            let stored = File::open(entry.path()).map_err(|_| PutError::Source).and_then(|mut f| store.put(&mut f));
            match stored {
                Ok(s) => {
                    version.added += s.added;
                    version.files.push(VersionFile { path, hash: s.hash, size: s.size, mtime });
                }
                Err(PutError::Source) => version.skipped.push(path),
                Err(PutError::Write(e)) => return Err(format!("Erro ao escrever o backup: {e}")),
            }
        }
        if done % 50 == 0 || done == total {
            progress(Progress { done, total });
        }
    }

    let name = file_name_for(&versions_dir, created_at);
    let json = serde_json::to_vec(&version).map_err(|e| e.to_string())?;
    write_atomic(&versions_dir.join(&name), &json).map_err(|e| format!("Não foi possível finalizar o backup: {e}"))?;
    Ok(version.info(name))
}

/// Escreve num temporário, confirma no disco e só então põe o nome final.
fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let tmp = path.with_extension("tmp");
    let mut file = File::create(&tmp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    fs::rename(&tmp, path)
}

fn read_version(path: &Path) -> Option<Version> {
    let version: Version = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    (version.format == VERSION_FORMAT).then_some(version)
}

/// Versões de `dest`. O segundo valor é false se alguma não pôde ser lida (estragada, ou de
/// um app mais novo): sem saber o que ela usa, nada pode ser apagado de `objetos/`.
fn versions(dest: &Path) -> (Vec<(String, Version)>, bool) {
    let read = match fs::read_dir(dest.join(VERSIONS_DIR)) {
        Ok(read) => read,
        Err(e) => return (Vec::new(), e.kind() == io::ErrorKind::NotFound),
    };
    let mut out = Vec::new();
    let mut all = true;
    for entry in read {
        let Ok(entry) = entry else {
            all = false;
            continue;
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_version_name(&name) {
            continue;
        }
        match read_version(&entry.path()) {
            Some(v) => out.push((name, v)),
            None => all = false,
        }
    }
    (out, all)
}

/// Apaga as versões que a retenção descarta e o conteúdo que nenhuma outra usa.
pub fn prune(dest: &Path) {
    for file in to_prune(&list(dest)) {
        if let Ok(path) = path_of(dest, &file) {
            // O `.zip` pode ter sido posto ali pelo usuário: Lixeira.
            let result = if is_zip_name(&file) {
                trash::delete(&path).map_err(|e| e.to_string())
            } else {
                fs::remove_file(&path).map_err(|e| e.to_string())
            };
            if let Err(e) = result {
                eprintln!("Não foi possível apagar o backup {file}: {e}");
            }
        }
    }
    if let Some(used) = used_hashes(dest) {
        Store::new(dest).clean(&used);
    }
}

/// Hashes usados pelas versões de `dest` (None = alguma versão está ilegível).
fn used_hashes(dest: &Path) -> Option<HashSet<String>> {
    let (versions, all) = versions(dest);
    all.then(|| versions.into_iter().flat_map(|(_, v)| v.files).map(|f| f.hash).collect())
}

/// Relê todo o conteúdo guardado e confere os hashes. O que estiver danificado é regravado a
/// partir do arquivo original, se ele ainda existir igual em `root`.
pub fn verify(
    root: &Path,
    dest: &Path,
    cancel: &AtomicBool,
    mut progress: impl FnMut(Progress),
) -> Res<Checked> {
    let store = Store::new(dest);
    let (versions, all) = versions(dest);
    let mut paths: BTreeMap<&str, HashSet<&str>> = BTreeMap::new();
    for file in versions.iter().flat_map(|(_, v)| &v.files) {
        paths.entry(&file.hash).or_default().insert(&file.path);
    }
    let total = paths.len() as u64;
    let mut out = Checked { objects: total, ..Checked::default() };
    for (i, (hash, paths)) in paths.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            return Err("Verificação cancelada.".into());
        }
        match store.read(hash, &mut io::sink()) {
            Ok(_) => {}
            Err(ReadError::Io(e)) => return Err(format!("Não foi possível ler os backups: {e}")),
            Err(ReadError::Damaged) => {
                if valid_hash(hash) {
                    store.set_aside(hash);
                }
                let fixed = paths
                    .iter()
                    .filter(|p| safe_path(p).is_some())
                    .map(|p| root.join(p))
                    .filter(|p| hash_file(p).as_deref() == Some(*hash))
                    .any(|p| File::open(p).is_ok_and(|mut f| store.put(&mut f).is_ok_and(|s| s.hash == *hash)));
                if fixed {
                    out.repaired += 1;
                } else {
                    let mut names: Vec<String> = paths.iter().map(|p| p.to_string()).collect();
                    names.sort();
                    out.damaged.append(&mut names);
                }
            }
        }
        let done = i as u64 + 1;
        if done % 20 == 0 || done == total {
            progress(Progress { done, total });
        }
    }
    if !all {
        out.damaged.push(format!("{VERSIONS_DIR} (a lista de um dos backups não pôde ser lida)"));
    }
    Ok(out)
}

/// Exporta o backup `file` como um `.zip` completo em `target` (para guardar em outro lugar).
/// Para restaurá-lo, basta pô-lo na pasta de backups: ele aparece na lista.
pub fn export(
    dest: &Path,
    file: &str,
    target: &Path,
    cancel: &AtomicBool,
    mut progress: impl FnMut(Progress),
) -> Res<()> {
    let source = path_of(dest, file)?;
    let werr = |e: &dyn std::fmt::Display| format!("Não foi possível exportar: {e}");
    let real = |p: &Path| fs::canonicalize(p).ok();
    if real(dest).is_some_and(|d| target.parent().and_then(real).is_some_and(|t| t.starts_with(d))) {
        return Err("Escolha outra pasta: na dos backups, os antigos são apagados com o tempo.".into());
    }
    let mut tmp_name = target.file_name().ok_or("Escolha um nome para o arquivo.")?.to_os_string();
    tmp_name.push(".tmp");
    let tmp = target.with_file_name(tmp_name);
    let result = if is_version_name(file) {
        read_version(&source)
            .ok_or_else(|| "Este backup está danificado.".to_string())
            .and_then(|v| write_zip(&Store::new(dest), &v, &tmp, cancel, &mut progress))
    } else {
        fs::copy(&source, &tmp).map(|_| ()).map_err(|e| werr(&e))
    };
    let result = result.and_then(|()| fs::rename(&tmp, target).map_err(|e| werr(&e)));
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

fn write_zip(
    store: &Store,
    version: &Version,
    path: &Path,
    cancel: &AtomicBool,
    progress: &mut impl FnMut(Progress),
) -> Res<()> {
    let werr = |e: &dyn std::fmt::Display| format!("Não foi possível exportar: {e}");
    let mut zip = ZipWriter::new(BufWriter::new(File::create(path).map_err(|e| werr(&e))?));
    let opts = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .large_file(true);
    for dir in &version.dirs {
        zip.add_directory(dir.as_str(), opts).map_err(|e| werr(&e))?;
    }
    let total = version.files.len() as u64;
    for (i, f) in version.files.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            return Err("Exportação cancelada.".into());
        }
        zip.start_file(f.path.as_str(), opts).map_err(|e| werr(&e))?;
        store.read(&f.hash, &mut zip).map_err(|e| match e {
            ReadError::Damaged => format!("“{}” está danificado neste backup. Nada foi exportado.", f.path),
            ReadError::Io(e) => werr(&e),
        })?;
        progress(Progress { done: i as u64 + 1, total });
    }
    let manifest = Manifest {
        version: MANIFEST_VERSION,
        app_version: version.app_version.clone(),
        created_at: version.created_at,
        spaces: version.spaces.clone(),
        files: total,
        bytes: version.files.iter().map(|f| f.size).sum(),
        skipped: version.skipped.clone(),
    };
    let json = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
    zip.start_file(MANIFEST_FILE, opts).map_err(|e| werr(&e))?;
    zip.write_all(&json).map_err(|e| werr(&e))?;
    let writer = zip.finish().map_err(|e| werr(&e))?;
    let file = writer.into_inner().map_err(|e| werr(&e.error()))?;
    file.sync_all().map_err(|e| werr(&e))
}

fn read_manifest(path: &Path) -> Option<Manifest> {
    let mut archive = ZipArchive::new(File::open(path).ok()?).ok()?;
    let mut entry = archive.by_name(MANIFEST_FILE).ok()?;
    let mut json = String::new();
    entry.read_to_string(&mut json).ok()?;
    serde_json::from_str(&json).ok()
}

fn is_zip_name(name: &str) -> bool {
    name.starts_with(PREFIX) && name.ends_with(".zip")
}

fn is_version_name(name: &str) -> bool {
    name.starts_with(PREFIX) && name.ends_with(".json")
}

/// Backups válidos em `dest` (versões e `.zip`), do mais novo para o mais antigo.
pub fn list(dest: &Path) -> Vec<BackupInfo> {
    let mut out: Vec<BackupInfo> = versions(dest).0.into_iter().map(|(file, v)| v.info(file)).collect();
    out.extend(fs::read_dir(dest).into_iter().flatten().flatten().filter_map(|e| {
        let file = e.file_name().to_string_lossy().into_owned();
        if !is_zip_name(&file) || !e.path().is_file() {
            return None;
        }
        let m = read_manifest(&e.path())?;
        Some(BackupInfo {
            size: e.metadata().map(|m| m.len()).unwrap_or(0),
            added: None,
            file,
            created_at: m.created_at,
            spaces: m.spaces,
            files: m.files,
            skipped: m.skipped,
        })
    }));
    out.sort_by(|a, b| age_order((b.created_at, &b.file), (a.created_at, &a.file)));
    out
}

/// `.zip.tmp` deixados por backups interrompidos.
pub fn stale_tmps(dest: &Path) -> Vec<PathBuf> {
    let Ok(read) = fs::read_dir(dest) else { return Vec::new() };
    read.flatten()
        .filter(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            n.starts_with(PREFIX) && n.ends_with(TMP_EXT)
        })
        .map(|e| e.path())
        .collect()
}

/// Backups que a retenção em camadas descarta. `backups` deve vir do mais novo
/// para o mais antigo (como `list` devolve).
pub fn to_prune(backups: &[BackupInfo]) -> Vec<String> {
    let mut keep: HashSet<&str> = HashSet::new();
    let mut tier = |limit: usize, key: &dyn Fn(i64) -> Option<String>| {
        let mut seen: Vec<String> = Vec::new();
        for b in backups {
            let Some(k) = key(b.created_at) else { continue };
            if seen.contains(&k) {
                continue;
            }
            if seen.len() == limit {
                break;
            }
            seen.push(k);
            keep.insert(b.file.as_str());
        }
    };
    let local = |ts: i64| Local.timestamp_opt(ts, 0).single();
    tier(KEEP_HOURS, &|ts| local(ts).map(|d| d.format("%Y-%m-%d %H").to_string()));
    tier(KEEP_DAYS, &|ts| local(ts).map(|d| d.format("%Y-%m-%d").to_string()));
    tier(KEEP_WEEKS, &|ts| {
        local(ts).map(|d| {
            let w = d.iso_week();
            format!("{}-{}", w.year(), w.week())
        })
    });
    backups
        .iter()
        .filter(|b| !keep.contains(b.file.as_str()))
        .map(|b| b.file.clone())
        .collect()
}

/// Caminho de um backup de `dest` pelo nome (sem aceitar caminhos).
pub fn path_of(dest: &Path, file: &str) -> Res<PathBuf> {
    if file.contains(['/', '\\']) || file.contains("..") {
        return Err("Backup inválido.".into());
    }
    let p = if is_version_name(file) {
        dest.join(VERSIONS_DIR).join(file)
    } else if is_zip_name(file) {
        dest.join(file)
    } else {
        return Err("Backup inválido.".into());
    };
    if !p.is_file() {
        return Err("Backup não encontrado.".into());
    }
    Ok(p)
}

/// Caminho relativo guardado numa versão → caminho do sistema (None = absoluto ou com `..`).
fn safe_path(path: &str) -> Option<PathBuf> {
    let p = Path::new(path);
    (!path.is_empty() && p.components().all(|c| matches!(c, Component::Normal(_)))).then(|| p.to_path_buf())
}

/// Extrai o backup `file` numa pasta nova ao lado de `root` (`<raiz>-restaurado-<data>`).
/// Se falhar no meio, a pasta parcial vai para a Lixeira.
pub fn restore(dest: &Path, file: &str, root: &Path) -> Res<Restored> {
    let source = path_of(dest, file)?;
    if is_version_name(file) {
        let version = read_version(&source).ok_or("Este arquivo não é um backup válido.")?;
        // Confere todos os caminhos antes de criar qualquer pasta.
        for path in version.dirs.iter().chain(version.files.iter().map(|f| &f.path)) {
            safe_path(path).ok_or_else(|| format!("Caminho inválido no backup: {path}"))?;
        }
        let store = Store::new(dest);
        restore_into(root, version.created_at, |target| restore_version(&store, &version, target))
    } else {
        let manifest = read_manifest(&source).ok_or("Este arquivo não é um backup válido.")?;
        validate_paths(&source)?;
        restore_into(root, manifest.created_at, |target| extract(&source, target).map(|()| Vec::new()))
    }
}

fn restore_into(root: &Path, created_at: i64, fill: impl FnOnce(&Path) -> Res<Vec<String>>) -> Res<Restored> {
    let parent = root.parent().ok_or("A pasta de projetos não tem pasta-mãe.")?;
    let base = root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "Projetos".into());
    let stamp = Local
        .timestamp_opt(created_at, 0)
        .single()
        .map(|d| d.format("%Y-%m-%d_%H%M").to_string())
        .unwrap_or_else(|| created_at.to_string());
    let mut target = parent.join(format!("{base}-restaurado-{stamp}"));
    let mut n = 2;
    while target.exists() {
        target = parent.join(format!("{base}-restaurado-{stamp}-{n}"));
        n += 1;
    }
    fs::create_dir_all(&target).map_err(|e| format!("Não foi possível criar {}: {e}", target.display()))?;
    match fill(&target) {
        Ok(damaged) => Ok(Restored { path: target.to_string_lossy().into_owned(), damaged }),
        Err(e) => {
            let _ = trash::delete(&target);
            Err(e)
        }
    }
}

/// Recria pastas e arquivos em `target`. Um arquivo danificado não impede os outros: fica de
/// fora e volta na lista.
fn restore_version(store: &Store, version: &Version, target: &Path) -> Res<Vec<String>> {
    let cerr = |path: &Path, e: &dyn std::fmt::Display| format!("Não foi possível criar {}: {e}", path.display());
    let mut damaged = Vec::new();
    for dir in version.dirs.iter().filter_map(|d| safe_path(d)) {
        let dir = target.join(dir);
        fs::create_dir_all(&dir).map_err(|e| cerr(&dir, &e))?;
    }
    for f in &version.files {
        let Some(rel) = safe_path(&f.path) else { continue };
        let out = target.join(rel);
        if let Some(dir) = out.parent() {
            fs::create_dir_all(dir).map_err(|e| cerr(dir, &e))?;
        }
        let mut file = File::create(&out).map_err(|e| cerr(&out, &e))?;
        match store.read(&f.hash, &mut file) {
            Ok(_) => {
                if let Ok(ns) = u64::try_from(f.mtime) {
                    let _ = file.set_modified(UNIX_EPOCH + std::time::Duration::from_nanos(ns));
                }
            }
            Err(ReadError::Damaged) => {
                drop(file);
                let _ = fs::remove_file(&out);
                damaged.push(f.path.clone());
            }
            Err(ReadError::Io(e)) => return Err(format!("Erro ao ler o backup: {e}")),
        }
    }
    Ok(damaged)
}

/// Recusa o backup inteiro (antes de criar qualquer pasta) se algum caminho
/// for absoluto ou tiver `..` (zip-slip).
fn validate_paths(zip_path: &Path) -> Res<()> {
    let rerr = |e: &dyn std::fmt::Display| format!("Erro ao ler o backup: {e}");
    let mut archive = ZipArchive::new(File::open(zip_path).map_err(|e| rerr(&e))?).map_err(|e| rerr(&e))?;
    for i in 0..archive.len() {
        let entry = archive.by_index(i).map_err(|e| rerr(&e))?;
        if entry.enclosed_name().is_none() {
            let name = entry.name().map(|n| n.into_owned()).unwrap_or_default();
            return Err(format!("Caminho inválido no backup: {name}"));
        }
    }
    Ok(())
}

fn extract(zip_path: &Path, target: &Path) -> Res<()> {
    let rerr = |e: &dyn std::fmt::Display| format!("Erro ao ler o backup: {e}");
    let mut archive = ZipArchive::new(File::open(zip_path).map_err(|e| rerr(&e))?).map_err(|e| rerr(&e))?;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| rerr(&e))?;
        let name = entry.name().map(|n| n.into_owned()).unwrap_or_default();
        if name == MANIFEST_FILE {
            continue;
        }
        // `enclosed_name` recusa caminhos absolutos e `..` (zip-slip).
        let Some(rel) = entry.enclosed_name() else {
            return Err(format!("Caminho inválido no backup: {name}"));
        };
        let out = target.join(rel);
        if entry.is_dir() {
            fs::create_dir_all(&out).map_err(|e| rerr(&e))?;
            continue;
        }
        if let Some(dir) = out.parent() {
            fs::create_dir_all(dir).map_err(|e| rerr(&e))?;
        }
        let mut f = File::create(&out).map_err(|e| format!("Não foi possível criar {}: {e}", out.display()))?;
        io::copy(&mut entry, &mut f).map_err(|e| rerr(&e))?;
    }
    Ok(())
}

/// Algo que entra no backup mudou depois de `since` (segundos)?
/// Pastas contam: criar, apagar ou renomear dentro delas muda a data delas.
pub fn changed_since(root: &Path, since: i64) -> bool {
    let walker = WalkDir::new(root).follow_links(false).into_iter().filter_entry(|e| {
        e.depth() == 0 || !e.file_type().is_dir() || !skipped_dir(&e.file_name().to_string_lossy())
    });
    walker.flatten().any(|e| {
        (e.file_type().is_dir() || wanted_file(root, e.path()))
            && e.metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .is_some_and(|d| d.as_secs() as i64 > since)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("logstudio-backup-{name}-{}", now_secs_nanos()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn now_secs_nanos() -> u128 {
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
    }

    fn sample_root(base: &Path) -> PathBuf {
        let root = base.join("Projetos");
        let p = root.join("Pessoal").join("Projeto A");
        fs::create_dir_all(p.join(".logstudio").join("quadros")).unwrap();
        fs::create_dir_all(p.join("node_modules").join("lib")).unwrap();
        fs::create_dir_all(p.join(".git")).unwrap();
        fs::create_dir_all(p.join("src")).unwrap();
        fs::write(p.join("src").join("main.rs"), "fn main() {}").unwrap();
        fs::create_dir_all(root.join("Trabalho").join("Vazio")).unwrap();
        fs::write(root.join(".logstudio-workspaces.json"), "{}").unwrap();
        fs::write(root.join("Pessoal").join(".logstudio.json"), "{\"canvas\":1}").unwrap();
        fs::write(p.join("notas.md"), "olá").unwrap();
        fs::write(p.join(".logstudio").join("quadros").join("q.excalidraw"), "{}").unwrap();
        fs::write(p.join("node_modules").join("lib").join("x.js"), "x").unwrap();
        fs::write(p.join(".git").join("HEAD"), "ref").unwrap();
        fs::write(p.join("lixo.tmp"), "t").unwrap();
        root
    }

    fn files_under(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> = WalkDir::new(dir)
            .into_iter()
            .flatten()
            .filter(|e| e.depth() > 0)
            .map(|e| zip_name(dir, e.path()).unwrap())
            .collect();
        v.sort();
        v
    }

    #[test]
    fn only_meta_and_canvas_files() {
        let root = Path::new("R");
        assert!(wanted_file(root, Path::new("R/.logstudio-workspaces.json")));
        assert!(wanted_file(root, Path::new("R/Pessoal/.logstudio.json")));
        assert!(wanted_file(root, Path::new("R/Pessoal/P/.logstudio/anexos/a.pdf")));
        assert!(!wanted_file(root, Path::new("R/Pessoal/P/.logstudio/anexos/a.pdf.tmp")));
        assert!(!wanted_file(root, Path::new("R/Pessoal/P/notas.md")));
        assert!(!wanted_file(root, Path::new("R/Pessoal/P/jogo.iso")));
        assert!(skipped_dir("Node_Modules") && !skipped_dir("targets"));
    }

    #[test]
    fn creates_lists_and_restores() {
        let base = temp("roundtrip");
        let root = sample_root(&base);
        let dest = base.join("Backups");
        let mut last = Progress { done: 0, total: 0 };
        let info = create(&root, &dest, "0.0.0", &AtomicBool::new(false), |p| last = p)
            .unwrap();

        assert!(is_version_name(&info.file) && info.added.unwrap() > 0);
        assert_eq!(info.spaces, vec!["Pessoal".to_string(), "Trabalho".to_string()]);
        assert_eq!(info.files, 3);
        assert_eq!((last.done, last.total), (3, 3));
        assert!(stale_tmps(&dest).is_empty());

        let listed = list(&dest);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].file, info.file);

        let restored = PathBuf::from(restore(&dest, &info.file, &root).unwrap().path);
        assert!(restored.file_name().unwrap().to_string_lossy().starts_with("Projetos-restaurado-"));
        let expected = vec![
            ".logstudio-workspaces.json",
            "Pessoal",
            "Pessoal/.logstudio.json",
            "Pessoal/Projeto A",
            "Pessoal/Projeto A/.logstudio",
            "Pessoal/Projeto A/.logstudio/quadros",
            "Pessoal/Projeto A/.logstudio/quadros/q.excalidraw",
            "Pessoal/Projeto A/src",
            "Trabalho",
            "Trabalho/Vazio",
        ];
        assert_eq!(files_under(&restored), expected);
        assert_eq!(fs::read_to_string(restored.join("Pessoal/.logstudio.json")).unwrap(), "{\"canvas\":1}");

        // Uma segunda restauração do mesmo backup não sobrescreve a primeira.
        let again = PathBuf::from(restore(&dest, &info.file, &root).unwrap().path);
        assert_ne!(again, restored);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn skips_backup_dir_inside_root() {
        let base = temp("inside");
        let root = sample_root(&base);
        let dest = root.join("Backups");
        create(&root, &dest, "0.0.0", &AtomicBool::new(false), |_| {}).unwrap();
        let second = create(&root, &dest, "0.0.0", &AtomicBool::new(false), |_| {}).unwrap();
        assert_eq!(second.files, 3, "o backup anterior não pode entrar no novo");
        assert_eq!(list(&dest).len(), 2);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn cancel_creates_no_version() {
        let base = temp("cancel");
        let root = sample_root(&base);
        let dest = base.join("Backups");
        let err = create(&root, &dest, "0.0.0", &AtomicBool::new(true), |_| {}).unwrap_err();
        assert_eq!(err, "Backup cancelado.");
        assert!(list(&dest).is_empty());
        let _ = fs::remove_dir_all(&base);
    }

    fn backup(root: &Path, dest: &Path) -> BackupInfo {
        create(root, dest, "0.0.0", &AtomicBool::new(false), |_| {}).unwrap()
    }

    /// Conteúdo que não comprime, para os tamanhos em disco dizerem algo.
    fn noise(len: usize, seed: u64) -> Vec<u8> {
        let mut x = seed;
        (0..len)
            .map(|_| {
                x = x.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
                (x >> 56) as u8
            })
            .collect()
    }

    fn version_of(dest: &Path, info: &BackupInfo) -> Version {
        read_version(&path_of(dest, &info.file).unwrap()).unwrap()
    }

    fn hash_of(dest: &Path, info: &BackupInfo, suffix: &str) -> String {
        version_of(dest, info).files.iter().find(|f| f.path.ends_with(suffix)).unwrap().hash.clone()
    }

    const PHOTO: &str = "Pessoal/Projeto A/.logstudio/foto.png";

    #[test]
    fn new_versions_store_only_what_changed() {
        let base = temp("versoes");
        let root = sample_root(&base);
        let dest = base.join("Backups");
        fs::write(root.join(PHOTO), noise(300_000, 1)).unwrap();

        let first = backup(&root, &dest);
        assert!(first.added.unwrap() > 290_000);
        let same = backup(&root, &dest);
        assert_eq!((same.added, same.files, same.size), (Some(0), first.files, first.size));

        fs::write(root.join("Pessoal/.logstudio.json"), "{\"canvas\":2}").unwrap();
        let changed = backup(&root, &dest);
        assert!((1..1000).contains(&changed.added.unwrap()), "{:?}", changed.added);

        // Cada versão é completa e guarda o seu próprio momento.
        for (info, canvas) in [(&first, "{\"canvas\":1}"), (&changed, "{\"canvas\":2}")] {
            let r = restore(&dest, &info.file, &root).unwrap();
            assert!(r.damaged.is_empty());
            let dir = PathBuf::from(r.path);
            assert_eq!(fs::read_to_string(dir.join("Pessoal/.logstudio.json")).unwrap(), canvas);
            assert_eq!(fs::read(dir.join(PHOTO)).unwrap(), noise(300_000, 1));
        }
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn unchanged_files_are_not_read_but_recent_ones_are() {
        let base = temp("datas");
        let root = sample_root(&base);
        let dest = base.join("Backups");
        let photo = root.join(PHOTO);
        let write = |bytes: &[u8], time: SystemTime| {
            fs::write(&photo, bytes).unwrap();
            File::options().write(true).open(&photo).unwrap().set_modified(time).unwrap();
        };
        // Data recente e igual, mesmo tamanho, conteúdo diferente: precisa perceber.
        let now = SystemTime::now();
        write(b"aaaa", now);
        let a = backup(&root, &dest);
        write(b"bbbb", now);
        let b = backup(&root, &dest);
        assert_ne!(hash_of(&dest, &a, "foto.png"), hash_of(&dest, &b, "foto.png"));
        // Data antiga e igual: confia nela, sem reler (é o que torna o backup rápido).
        let old = now - std::time::Duration::from_secs(3600);
        write(b"cccc", old);
        let c = backup(&root, &dest);
        write(b"dddd", old);
        assert_eq!(hash_of(&dest, &c, "foto.png"), hash_of(&dest, &backup(&root, &dest), "foto.png"));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn verify_repairs_from_original_and_reports_the_rest() {
        let base = temp("verifica");
        let root = sample_root(&base);
        let dest = base.join("Backups");
        fs::write(root.join(PHOTO), "foto").unwrap();
        let info = backup(&root, &dest);
        let store = Store::new(&dest);
        let check = || verify(&root, &dest, &AtomicBool::new(false), |_| {}).unwrap();
        let ok = check();
        assert_eq!((ok.repaired, ok.damaged.len()), (0, 0));

        let photo = hash_of(&dest, &info, "foto.png");
        fs::write(store.object_path(&photo), "lixo").unwrap();
        assert_eq!(check().repaired, 1);
        assert!(check().damaged.is_empty());

        // Sem o original: avisa, e a restauração traz todo o resto.
        fs::write(store.object_path(&photo), "lixo").unwrap();
        fs::write(root.join(PHOTO), "outra").unwrap();
        assert_eq!(check().damaged, vec![PHOTO.to_string()]);
        let r = restore(&dest, &info.file, &root).unwrap();
        assert_eq!(r.damaged, vec![PHOTO.to_string()]);
        assert!(!Path::new(&r.path).join(PHOTO).exists());
        assert!(Path::new(&r.path).join("Pessoal/.logstudio.json").exists());
        // Exportar um backup incompleto não é aceito.
        let out = base.join("x.zip");
        assert!(export(&dest, &info.file, &out, &AtomicBool::new(false), |_| {}).is_err());
        assert!(!out.exists() && !base.join("x.zip.tmp").exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn exported_zip_is_listed_and_restores_the_same() {
        let base = temp("exporta");
        let root = sample_root(&base);
        let (dest, other) = (base.join("Backups"), base.join("Pendrive"));
        fs::create_dir_all(&other).unwrap();
        let info = backup(&root, &dest);
        let zip = "LogStudio-backup-2026-12-23_102340.zip";
        export(&dest, &info.file, &other.join(zip), &AtomicBool::new(false), |_| {}).unwrap();

        // Na própria pasta de backups a retenção apagaria a cópia do usuário.
        assert!(export(&dest, &info.file, &dest.join(zip), &AtomicBool::new(false), |_| {}).is_err());

        let listed = list(&other);
        assert_eq!((listed.len(), listed[0].files, listed[0].added), (1, info.files, None));
        let a = restore(&dest, &info.file, &root).unwrap().path;
        let b = restore(&other, zip, &root).unwrap().path;
        assert_eq!(files_under(Path::new(&a)), files_under(Path::new(&b)));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn prune_removes_old_versions_and_their_content() {
        let base = temp("retencao");
        let root = sample_root(&base);
        let dest = base.join("Backups");
        let versions_dir = dest.join(VERSIONS_DIR);
        fs::write(root.join(PHOTO), "antiga").unwrap();
        let old = backup(&root, &dest);
        let old_hash = hash_of(&dest, &old, "foto.png");
        fs::write(root.join(PHOTO), "nova").unwrap();
        let new = backup(&root, &dest);
        // Mesma hora: a retenção fica só com a mais nova.
        let hour = Local.with_ymd_and_hms(2026, 11, 17, 10, 10, 0).unwrap().timestamp();
        for (info, at) in [(&old, hour), (&new, hour + 60)] {
            let v = Version { created_at: at, ..version_of(&dest, info) };
            fs::write(versions_dir.join(&info.file), serde_json::to_vec(&v).unwrap()).unwrap();
        }

        // Com uma versão ilegível, nenhum conteúdo pode ser apagado.
        let bad = versions_dir.join("LogStudio-backup-ruim.json");
        fs::write(&bad, "{").unwrap();
        assert!(used_hashes(&dest).is_none());
        assert_eq!(verify(&root, &dest, &AtomicBool::new(false), |_| {}).unwrap().damaged.len(), 1);
        fs::remove_file(&bad).unwrap();

        prune(&dest);
        assert_eq!(list(&dest).iter().map(|b| b.file.clone()).collect::<Vec<_>>(), vec![new.file.clone()]);
        let store = Store::new(&dest);
        store.clean_now(&used_hashes(&dest).unwrap());
        assert!(!store.has(&old_hash) && store.has(&hash_of(&dest, &new, "foto.png")));
        assert!(restore(&dest, &new.file, &root).unwrap().damaged.is_empty());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn restore_rejects_paths_outside_in_versions() {
        let base = temp("fora");
        let root = sample_root(&base);
        let dest = base.join("Backups");
        let info = backup(&root, &dest);
        let mut v = version_of(&dest, &info);
        v.files[0].path = "../fora.txt".into();
        fs::write(path_of(&dest, &info.file).unwrap(), serde_json::to_vec(&v).unwrap()).unwrap();
        assert!(restore(&dest, &info.file, &root).unwrap_err().starts_with("Caminho inválido"));
        assert!(!base.join("fora.txt").exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn path_of_rejects_paths() {
        let base = temp("pathof");
        assert!(path_of(&base, "..\\x.zip").is_err());
        assert!(path_of(&base, "LogStudio-backup-../../x.zip").is_err());
        assert!(path_of(&base, "outro.zip").is_err());
        assert_eq!(path_of(&base, "LogStudio-backup-1.zip").unwrap_err(), "Backup não encontrado.");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn restore_rejects_zip_slip() {
        let base = temp("slip");
        let zip_path = base.join("LogStudio-backup-mau.zip");
        let mut zip = ZipWriter::new(File::create(&zip_path).unwrap());
        let opts = SimpleFileOptions::default();
        zip.start_file("../fora.txt", opts).unwrap();
        zip.write_all(b"x").unwrap();
        let m = Manifest {
            version: 1,
            app_version: "0".into(),
            created_at: 0,
            spaces: vec![],
            files: 1,
            bytes: 1,
            skipped: vec![],
        };
        zip.start_file(MANIFEST_FILE, opts).unwrap();
        zip.write_all(&serde_json::to_vec(&m).unwrap()).unwrap();
        zip.finish().unwrap();

        let root = base.join("Projetos");
        fs::create_dir_all(&root).unwrap();
        assert!(restore(&base, "LogStudio-backup-mau.zip", &root).unwrap_err().starts_with("Caminho inválido"));
        assert!(!base.join("fora.txt").exists());
        // Nada foi criado (nem foi para a Lixeira).
        assert_eq!(fs::read_dir(&base).unwrap().count(), 2);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn detects_changes() {
        let base = temp("changed");
        let root = sample_root(&base);
        assert!(changed_since(&root, now_secs() - 3600));
        assert!(!changed_since(&root, now_secs() + 3600));
        let _ = fs::remove_dir_all(&base);
    }

    fn info(file: &str, ts: i64) -> BackupInfo {
        BackupInfo { file: file.into(), size: 0, added: None, created_at: ts, spaces: vec![], files: 0, skipped: vec![] }
    }

    #[test]
    fn retention_tiers() {
        // Um backup por hora durante 40 dias, do mais novo para o mais antigo.
        let now = Local.with_ymd_and_hms(2026, 11, 17, 12, 30, 0).unwrap().timestamp();
        let backups: Vec<BackupInfo> = (0..40 * 24).map(|h| info(&format!("b{h}"), now - h * 3600)).collect();
        let pruned = to_prune(&backups);
        let kept: Vec<&BackupInfo> = backups.iter().filter(|b| !pruned.contains(&b.file)).collect();

        // As 24 horas mais recentes ficam.
        for b in &backups[..24] {
            assert!(!pruned.contains(&b.file), "{} deveria ficar", b.file);
        }
        // No máximo 24 + 7 + 4; 4 semanas (do calendário) representadas.
        assert!(kept.len() <= KEEP_HOURS + KEEP_DAYS + KEEP_WEEKS);
        assert!(kept.len() > KEEP_HOURS);
        let weeks: HashSet<u32> = kept
            .iter()
            .map(|b| Local.timestamp_opt(b.created_at, 0).unwrap().iso_week().week())
            .collect();
        assert_eq!(weeks.len(), KEEP_WEEKS);
        let oldest = kept.iter().map(|b| b.created_at).min().unwrap();
        assert!(now - oldest >= 14 * 24 * 3600, "deveria guardar semanas antigas");
        // Os mais antigos de todos (40 dias) saem.
        assert!(pruned.contains(&backups.last().unwrap().file));
    }

    #[test]
    fn retention_keeps_newest_of_same_hour() {
        let t = Local.with_ymd_and_hms(2026, 11, 17, 10, 10, 0).unwrap().timestamp();
        let backups = vec![info("novo", t + 600), info("velho", t)];
        assert_eq!(to_prune(&backups), vec!["velho".to_string()]);
    }
}
