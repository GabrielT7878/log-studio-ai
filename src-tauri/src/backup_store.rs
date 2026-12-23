//! Conteúdo dos backups: cada arquivo é guardado uma única vez, com o hash (SHA-256) como nome.
//!
//! `<backups>/objetos/ab/ab3f….gz` — gzip comum, que abre em qualquer programa. Um objeto nunca
//! muda depois de gravado; vários backups (e arquivos iguais) usam o mesmo.

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, BufReader, BufWriter, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime};

const OBJECTS_DIR: &str = "objetos";
const TMP_PREFIX: &str = "tmp-";
const DAMAGED_EXT: &str = "danificado";
/// A limpeza poupa objetos recentes: outro computador que use a mesma pasta pode ter gravado o
/// objeto e ainda não a versão que aponta para ele.
const GRACE: Duration = Duration::from_secs(24 * 3600);

pub struct Store {
    dir: PathBuf,
}

/// Objeto guardado por `put`.
#[derive(Debug)]
pub struct Stored {
    pub hash: String,
    /// Tamanho do conteúdo original.
    pub size: u64,
    /// Bytes gravados no disco (0 = o conteúdo já existia).
    pub added: u64,
}

#[derive(Debug)]
pub enum PutError {
    /// O arquivo de origem não pôde ser lido.
    Source,
    Write(io::Error),
}

#[derive(Debug)]
pub enum ReadError {
    /// O objeto sumiu ou o conteúdo não confere com o hash.
    Damaged,
    Io(io::Error),
}

/// Apaga o temporário se ele não virar objeto.
struct Temp(PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn hex(hasher: Sha256) -> String {
    hasher.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

pub fn valid_hash(hash: &str) -> bool {
    hash.len() == 64 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Copia calculando o hash. O erro diz de que lado foi: leitura (`Err(None)`) ou escrita.
fn copy_hashing(src: &mut impl Read, out: &mut impl Write) -> Result<(String, u64), Option<io::Error>> {
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut size = 0;
    loop {
        let n = match src.read(&mut buf) {
            Ok(0) => return Ok((hex(hasher), size)),
            Ok(n) => n,
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(_) => return Err(None),
        };
        hasher.update(&buf[..n]);
        out.write_all(&buf[..n]).map_err(Some)?;
        size += n as u64;
    }
}

/// Hash de um arquivo do disco (None = não deu para ler).
pub fn hash_file(path: &Path) -> Option<String> {
    let mut file = File::open(path).ok()?;
    copy_hashing(&mut file, &mut io::sink()).ok().map(|(hash, _)| hash)
}

impl Store {
    pub fn new(backups: &Path) -> Self {
        Self { dir: backups.join(OBJECTS_DIR) }
    }

    fn path(&self, hash: &str) -> PathBuf {
        self.dir.join(&hash[..2]).join(format!("{hash}.gz"))
    }

    pub fn has(&self, hash: &str) -> bool {
        valid_hash(hash) && self.path(hash).is_file()
    }

    /// Guarda o conteúdo de `src`. Quando devolve Ok, o objeto está gravado de fato no disco.
    pub fn put(&self, src: &mut impl Read) -> Result<Stored, PutError> {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        fs::create_dir_all(&self.dir).map_err(PutError::Write)?;
        let nanos = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let tmp = Temp(self.dir.join(format!("{TMP_PREFIX}{nanos}-{n}")));

        let file = File::create(&tmp.0).map_err(PutError::Write)?;
        let mut gz = GzEncoder::new(BufWriter::new(file), Compression::default());
        let (hash, size) = copy_hashing(src, &mut gz).map_err(|e| e.map_or(PutError::Source, PutError::Write))?;
        let target = self.path(&hash);
        if target.is_file() {
            // Renova a data: a limpeza de outro computador não deve apagá-lo agora.
            let _ = File::options().write(true).open(&target).and_then(|f| f.set_modified(SystemTime::now()));
            return Ok(Stored { hash, size, added: 0 });
        }
        let file = gz
            .finish()
            .and_then(|w| w.into_inner().map_err(|e| e.into_error()))
            .map_err(PutError::Write)?;
        file.sync_all().map_err(PutError::Write)?;
        let added = file.metadata().map(|m| m.len()).unwrap_or(0);
        drop(file);
        if let Some(dir) = target.parent() {
            fs::create_dir_all(dir).map_err(PutError::Write)?;
        }
        fs::rename(&tmp.0, &target).map_err(PutError::Write)?;
        Ok(Stored { hash, size, added })
    }

    /// Escreve o conteúdo em `out`, conferindo o hash. Com erro, o que foi escrito não vale.
    pub fn read(&self, hash: &str, out: &mut impl Write) -> Result<u64, ReadError> {
        if !valid_hash(hash) {
            return Err(ReadError::Damaged);
        }
        let file = File::open(self.path(hash)).map_err(|e| match e.kind() {
            ErrorKind::NotFound => ReadError::Damaged,
            _ => ReadError::Io(e),
        })?;
        // Erro do disco (ex.: pendrive removido) não é o mesmo que conteúdo estragado.
        let mut source = Watched { inner: BufReader::new(file), error: None };
        let result = copy_hashing(&mut GzDecoder::new(&mut source), out);
        if let Some(e) = source.error {
            return Err(ReadError::Io(e));
        }
        match result {
            Ok((found, size)) if found == hash => Ok(size),
            Ok(_) | Err(None) => Err(ReadError::Damaged),
            Err(Some(e)) => Err(ReadError::Io(e)),
        }
    }

    /// Tira o objeto estragado do caminho, para o conteúdo poder ser gravado de novo.
    pub fn set_aside(&self, hash: &str) {
        let path = self.path(hash);
        let _ = fs::rename(&path, path.with_extension(DAMAGED_EXT));
    }

    /// Apaga os objetos que não estão em `used`. Devolve quantos bytes liberou.
    pub fn clean(&self, used: &HashSet<String>) -> u64 {
        self.clean_older_than(used, GRACE)
    }

    fn clean_older_than(&self, used: &HashSet<String>, grace: Duration) -> u64 {
        let old = |meta: &fs::Metadata| {
            meta.modified().ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age >= grace)
        };
        let mut freed = 0;
        for entry in walkdir::WalkDir::new(&self.dir).min_depth(1).max_depth(2).into_iter().flatten() {
            if !entry.file_type().is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy();
            let garbage = match name.split_once('.') {
                Some((hash, "gz" | DAMAGED_EXT)) => valid_hash(hash) && !used.contains(hash),
                None => name.starts_with(TMP_PREFIX),
                _ => false, // não é do app: não mexe
            };
            let Ok(meta) = entry.metadata() else { continue };
            if garbage && old(&meta) && fs::remove_file(entry.path()).is_ok() {
                freed += meta.len();
            }
        }
        freed
    }

    #[cfg(test)]
    pub fn clean_now(&self, used: &HashSet<String>) -> u64 {
        self.clean_older_than(used, Duration::ZERO)
    }

    #[cfg(test)]
    pub fn object_path(&self, hash: &str) -> PathBuf {
        self.path(hash)
    }
}

/// Guarda o erro de leitura do disco, que o descompactador misturaria com o de conteúdo.
struct Watched<R> {
    inner: R,
    error: Option<io::Error>,
}
impl<R: Read> Read for Watched<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.inner.read(buf).inspect_err(|e| {
            if e.kind() != ErrorKind::Interrupted {
                self.error = Some(io::Error::new(e.kind(), e.to_string()));
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(tag: &str) -> PathBuf {
        let nanos = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_nanos();
        std::env::temp_dir().join(format!("logstudio-store-{tag}-{nanos}"))
    }

    #[test]
    fn same_content_is_stored_once() {
        let dir = temp("dedup");
        let store = Store::new(&dir);
        let a = store.put(&mut &b"oi"[..]).unwrap();
        let b = store.put(&mut &b"oi"[..]).unwrap();
        assert!(a.added > 0 && a.size == 2);
        assert_eq!((b.added, &b.hash), (0, &a.hash));
        let mut out = Vec::new();
        assert_eq!(store.read(&a.hash, &mut out).unwrap(), 2);
        assert_eq!(out, b"oi");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn damaged_and_missing_objects_are_detected() {
        let dir = temp("dano");
        let store = Store::new(&dir);
        let a = store.put(&mut &b"conteudo"[..]).unwrap();
        let other = store.put(&mut &b"outro"[..]).unwrap();
        // Gzip válido, mas com o conteúdo de outro arquivo.
        fs::copy(store.path(&other.hash), store.path(&a.hash)).unwrap();
        assert!(matches!(store.read(&a.hash, &mut io::sink()), Err(ReadError::Damaged)));
        // Cortado no meio.
        fs::write(store.path(&a.hash), [0x1f, 0x8b, 8]).unwrap();
        assert!(matches!(store.read(&a.hash, &mut io::sink()), Err(ReadError::Damaged)));
        store.set_aside(&a.hash);
        assert!(!store.has(&a.hash));
        assert!(matches!(store.read(&a.hash, &mut io::sink()), Err(ReadError::Damaged)));
        assert!(store.put(&mut &b"conteudo"[..]).unwrap().added > 0);
        assert!(matches!(store.read("../x", &mut io::sink()), Err(ReadError::Damaged)));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn clean_spares_used_recent_and_foreign_files() {
        let dir = temp("limpa");
        let store = Store::new(&dir);
        let used = store.put(&mut &b"usado"[..]).unwrap();
        let loose = store.put(&mut &b"solto"[..]).unwrap();
        fs::write(dir.join(OBJECTS_DIR).join("leia-me.txt"), "do usuário").unwrap();
        let keep = HashSet::from([used.hash.clone()]);
        assert_eq!(store.clean(&keep), 0, "recente: fica");
        assert!(store.clean_now(&keep) > 0);
        assert!(store.has(&used.hash) && !store.has(&loose.hash));
        assert!(dir.join(OBJECTS_DIR).join("leia-me.txt").exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
