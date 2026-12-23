//! Ambiente dos processos abertos pelo app no Linux/macOS.
//!
//! - Aberto pelo menu do sistema, o app não herda o PATH montado nos arquivos do shell
//!   (`~/.bashrc`, mise, nvm…). Aqui ele é lido uma vez do shell do usuário.
//! - Dentro de um AppImage, variáveis como `LD_LIBRARY_PATH` apontam para as bibliotecas
//!   do pacote e quebrariam os programas do terminal: são retiradas dos filhos.

use std::io::Read;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{mpsc, OnceLock};
use std::time::Duration;

const MARK: &str = "__LOGSTUDIO_ENV__";
/// Um arquivo de shell lento ou travado não pode impedir o terminal de abrir.
const TIMEOUT: Duration = Duration::from_secs(5);

/// Shell do usuário (`$SHELL`), ou o primeiro que existir.
pub fn shell() -> String {
    std::env::var("SHELL")
        .ok()
        .filter(|s| Path::new(s).is_absolute() && Path::new(s).is_file())
        .or_else(|| {
            ["/bin/bash", "/bin/zsh"].iter().find(|s| Path::new(s).is_file()).map(|s| s.to_string())
        })
        .unwrap_or_else(|| "/bin/sh".into())
}

/// PATH na saída de `env`, depois da marca (antes dela pode haver texto dos arquivos do shell).
fn parse_path(out: &str) -> Option<String> {
    let (_, env) = out.rsplit_once(MARK)?;
    env.lines()
        .find_map(|l| l.strip_prefix("PATH="))
        .filter(|p| !p.is_empty())
        .map(str::to_string)
}

fn read_path() -> Option<String> {
    let mut cmd = Command::new(shell());
    cmd.args(["-l", "-i", "-c", &format!("echo {MARK}; env")])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    for (key, value) in appimage_fixes() {
        match value {
            Some(v) => cmd.env(key, v),
            None => cmd.env_remove(key),
        };
    }
    // Sessão própria: um shell interativo tentaria assumir o terminal de onde o app foi aberto.
    // SAFETY: só chama `setsid`, que pode ser usada entre o fork e o exec.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut child = cmd.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut out = Vec::new();
        let _ = stdout.read_to_end(&mut out);
        let _ = tx.send(String::from_utf8_lossy(&out).into_owned());
    });
    let out = rx.recv_timeout(TIMEOUT).ok();
    let _ = child.kill();
    let _ = child.wait();
    parse_path(&out?)
}

/// PATH do shell do usuário (lido uma vez; None = não foi possível, usa o do app).
pub fn path() -> Option<&'static str> {
    static PATH: OnceLock<Option<String>> = OnceLock::new();
    PATH.get_or_init(read_path).as_deref()
}

/// Tira de uma lista separada por ":" o que está dentro de `appdir`. None = não sobrou nada.
fn without_appdir(value: &str, appdir: &str) -> Option<String> {
    let kept: Vec<&str> = value.split(':').filter(|p| !p.is_empty() && !p.starts_with(appdir)).collect();
    (!kept.is_empty()).then(|| kept.join(":"))
}

/// Mudanças para desfazer o ambiente do AppImage (vazio fora dele): valor novo ou None = remover.
fn appimage_fixes() -> Vec<(String, Option<String>)> {
    let Some(appdir) = std::env::var("APPDIR").ok().filter(|d| d.len() > 1) else {
        return Vec::new();
    };
    std::env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .filter(|(k, v)| v.contains(&appdir) || matches!(k.as_str(), "APPIMAGE" | "ARGV0" | "OWD"))
        .map(|(k, v)| {
            let fixed = if matches!(k.as_str(), "APPDIR" | "APPIMAGE" | "ARGV0" | "OWD") {
                None
            } else {
                without_appdir(&v, &appdir)
            };
            (k, fixed)
        })
        .collect()
}

/// Mudanças de ambiente para um processo aberto pelo app.
pub fn changes() -> Vec<(String, Option<String>)> {
    let mut out = appimage_fixes();
    if let Some(p) = path() {
        out.retain(|(k, _)| k != "PATH");
        out.push(("PATH".into(), Some(p.to_string())));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_path_after_mark() {
        let out = format!("PATH=/errado\nbem-vindo\n{MARK}\nHOME=/h\nPATH=/a:/b c\nX=1\n");
        assert_eq!(parse_path(&out).as_deref(), Some("/a:/b c"));
        assert_eq!(parse_path("PATH=/a"), None);
    }

    #[test]
    fn reads_path_of_real_shell() {
        let p = path().expect("o shell deveria informar o PATH");
        assert!(p.split(':').any(|d| d == "/usr/bin" || d == "/bin"), "{p}");
    }

    #[test]
    fn removes_appimage_entries() {
        assert_eq!(without_appdir("/tmp/.mount_x/usr/lib:/usr/lib", "/tmp/.mount_x").as_deref(), Some("/usr/lib"));
        assert_eq!(without_appdir("/tmp/.mount_x/usr/lib:", "/tmp/.mount_x"), None);
    }
}
