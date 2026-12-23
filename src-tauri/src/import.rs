//! Importar uma pasta de fora do app: copia o conteúdo para o espaço, como projeto novo.
//!
//! - A pasta original nunca é alterada.
//! - A cópia é feita numa pasta oculta do espaço (`TMP_PREFIX`) e só recebe o nome final no
//!   fim (`workspace::adopt`): uma cópia que falha ou é cancelada nunca aparece como projeto.
//! - Entra tudo, inclusive arquivos ocultos (`.git`, `.env`). Links simbólicos continuam links.

use crate::backup::Progress;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use walkdir::WalkDir;

type Res<T> = Result<T, String>;

pub const TMP_PREFIX: &str = ".logstudio-importando-";
/// Intervalo mínimo entre avisos de progresso.
const PROGRESS_EVERY: Duration = Duration::from_millis(100);

/// Cópia pronta, ainda na pasta temporária (apagada se não virar projeto).
#[derive(Debug)]
pub struct Copied {
    pub dir: PathBuf,
    /// Links que não puderam ser recriados (ex.: Windows sem permissão para criar links).
    pub skipped: u64,
}

impl Drop for Copied {
    fn drop(&mut self) {
        // Só a cópia incompleta feita aqui; depois de `adopt` a pasta já não existe.
        let _ = fs::remove_dir_all(&self.dir);
    }
}

/// Confere a pasta escolhida: precisa existir e não pode conter o espaço de destino.
pub fn check_source(source: &Path, space_dir: &Path) -> Res<PathBuf> {
    if !source.is_absolute() {
        return Err("Escolha um caminho absoluto.".into());
    }
    let real = fs::canonicalize(source).map_err(|_| format!("Pasta não encontrada: {}", source.display()))?;
    if !real.is_dir() {
        return Err("Escolha uma pasta, não um arquivo.".into());
    }
    let dest = fs::canonicalize(space_dir).map_err(|e| e.to_string())?;
    if dest.starts_with(&real) {
        return Err("Esta pasta contém o espaço de trabalho do Log Studio: escolha uma pasta de dentro dela.".into());
    }
    Ok(real)
}

#[cfg(unix)]
fn copy_link(from: &Path, to: &Path) -> bool {
    fs::read_link(from).and_then(|target| std::os::unix::fs::symlink(target, to)).is_ok()
}

#[cfg(windows)]
fn copy_link(from: &Path, to: &Path) -> bool {
    use std::os::windows::fs::{symlink_dir, symlink_file};
    let Ok(target) = fs::read_link(from) else { return false };
    if from.is_dir() {
        return symlink_dir(target, to).is_ok();
    }
    // Criar links exige permissão no Windows: para arquivos, a cópia do conteúdo serve.
    symlink_file(target, to).is_ok() || fs::copy(from, to).is_ok()
}

fn copy_file(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::copy(from, to)?;
    // Mantém a data de modificação (builds incrementais e git dependem dela).
    if let Ok(time) = fs::metadata(from).and_then(|m| m.modified()) {
        let _ = fs::File::options().write(true).open(to).and_then(|f| f.set_modified(time));
    }
    Ok(())
}

/// Copia `source` para uma pasta temporária em `space_dir`. `None` = cancelado.
pub fn copy(
    source: &Path,
    space_dir: &Path,
    cancel: &AtomicBool,
    mut progress: impl FnMut(Progress),
) -> Res<Option<Copied>> {
    // Só uma importação por vez: o que sobrou é de uma interrompida (ex.: queda de energia).
    for entry in fs::read_dir(space_dir).map_err(|e| e.to_string())?.flatten() {
        if entry.file_name().to_string_lossy().starts_with(TMP_PREFIX) {
            let _ = fs::remove_dir_all(entry.path());
        }
    }

    let mut entries = Vec::new();
    for entry in WalkDir::new(source).min_depth(1).follow_links(false) {
        if cancel.load(Ordering::Relaxed) {
            return Ok(None);
        }
        entries.push(entry.map_err(|e| format!("Não foi possível ler a pasta: {e}. Nada foi importado."))?);
    }
    let total = entries.len() as u64;
    progress(Progress { done: 0, total });

    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let dir = space_dir.join(format!("{TMP_PREFIX}{nanos}"));
    fs::create_dir(&dir).map_err(|e| format!("Não foi possível criar a cópia: {e}"))?;
    let mut copied = Copied { dir, skipped: 0 };

    let mut last = Instant::now();
    for (i, entry) in entries.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            return Ok(None);
        }
        let rel = entry.path().strip_prefix(source).map_err(|e| e.to_string())?;
        let to = copied.dir.join(rel);
        let kind = entry.file_type();
        let result = if kind.is_dir() {
            fs::create_dir(&to)
        } else if kind.is_symlink() {
            if !copy_link(entry.path(), &to) {
                copied.skipped += 1;
            }
            Ok(())
        } else if kind.is_file() {
            copy_file(entry.path(), &to)
        } else {
            Ok(()) // soquetes, pipes e dispositivos não são dados do projeto
        };
        result.map_err(|e| format!("Não foi possível copiar “{}”: {e}. Nada foi importado.", rel.display()))?;
        if last.elapsed() >= PROGRESS_EVERY {
            last = Instant::now();
            progress(Progress { done: i as u64 + 1, total });
        }
    }
    progress(Progress { done: total, total });
    Ok(Some(copied))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::{self, Kind};

    fn temp(tag: &str) -> PathBuf {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("logstudio-import-{tag}-{nanos}"));
        fs::create_dir_all(dir.join("espaco")).unwrap();
        dir
    }

    fn sample(base: &Path, name: &str) -> PathBuf {
        let src = base.join(name);
        fs::create_dir_all(src.join("src/vazia")).unwrap();
        fs::create_dir_all(src.join(".git")).unwrap();
        fs::write(src.join("src/main.rs"), "fn main() {}").unwrap();
        fs::write(src.join(".git/HEAD"), "ref").unwrap();
        src
    }

    fn leftovers(space: &Path) -> usize {
        fs::read_dir(space)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(TMP_PREFIX))
            .count()
    }

    #[test]
    fn copies_everything_and_becomes_a_project() {
        let base = temp("ok");
        let (space, src) = (base.join("espaco"), sample(&base, "meu-app"));
        #[cfg(unix)]
        std::os::unix::fs::symlink("src/main.rs", src.join("atalho")).unwrap();
        let (_, folder) = workspace::create(&space, None, Kind::Folder).unwrap();

        let mut last = Progress { done: 0, total: 0 };
        let copied = copy(&src, &space, &AtomicBool::new(false), |p| last = p).unwrap().unwrap();
        assert_eq!((last.done, copied.skipped), (last.total, 0));
        // Enquanto copia, nada aparece na árvore.
        assert_eq!(workspace::load(&space).unwrap().len(), 1);

        let (_, id) = workspace::adopt(&space, Some(&folder), &copied.dir, "meu-app").unwrap();
        drop(copied);
        assert_eq!(id, format!("{folder}/meu-app"));
        let dir = space.join(&folder).join("meu-app");
        assert_eq!(fs::read_to_string(dir.join("src/main.rs")).unwrap(), "fn main() {}");
        assert!(dir.join(".git/HEAD").is_file() && dir.join("src/vazia").is_dir());
        #[cfg(unix)]
        assert_eq!(fs::read_link(dir.join("atalho")).unwrap(), Path::new("src/main.rs"));
        assert!(src.join("src/main.rs").is_file(), "a original continua no lugar");

        // De novo, na raiz: nome repetido na mesma pasta ganha número; o tipo é projeto.
        for expected in ["meu-app", "meu-app (2)"] {
            let copied = copy(&src, &space, &AtomicBool::new(false), |_| {}).unwrap().unwrap();
            let (tree, id) = workspace::adopt(&space, None, &copied.dir, "meu-app").unwrap();
            assert_eq!(id, expected);
            assert_eq!(tree.iter().find(|n| n.id == id).unwrap().kind, Kind::Project);
        }
        assert_eq!(leftovers(&space), 0);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn cancel_leaves_nothing_behind() {
        let base = temp("cancela");
        let (space, src) = (base.join("espaco"), sample(&base, "app"));
        fs::create_dir(space.join(format!("{TMP_PREFIX}antiga"))).unwrap();
        let cancel = AtomicBool::new(false);
        // Cancela no primeiro aviso, com a lista de arquivos já pronta.
        let result = copy(&src, &space, &cancel, |_| cancel.store(true, Ordering::Relaxed)).unwrap();
        assert!(result.is_none());
        assert_eq!(leftovers(&space), 0);
        assert!(workspace::load(&space).unwrap().is_empty());
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn unreadable_file_fails_without_leftovers() {
        use std::os::unix::fs::PermissionsExt;
        let base = temp("erro");
        let (space, src) = (base.join("espaco"), sample(&base, "app"));
        let locked = src.join("trancado");
        fs::write(&locked, "x").unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        if fs::read(&locked).is_err() {
            // (como root a leitura funciona e não há o que testar)
            let err = copy(&src, &space, &AtomicBool::new(false), |_| {}).unwrap_err();
            assert!(err.contains("trancado"), "{err}");
            assert_eq!(leftovers(&space), 0);
        }
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn refuses_bad_sources() {
        let base = temp("origem");
        let space = base.join("espaco");
        fs::write(base.join("arquivo"), "x").unwrap();
        assert!(check_source(&base, &space).is_err(), "contém o destino");
        assert!(check_source(&space, &space).is_err(), "é o destino");
        assert!(check_source(&base.join("arquivo"), &space).is_err());
        assert!(check_source(&base.join("nao-existe"), &space).is_err());
        assert!(check_source(Path::new("relativo"), &space).is_err());
        assert!(check_source(&sample(&base, "app"), &space).is_ok());
        let _ = fs::remove_dir_all(&base);
    }
}
