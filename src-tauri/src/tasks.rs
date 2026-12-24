// Tarefas (kanban) de um projeto: `<projeto>/.logstudio/tarefas.json`.
// O formato de cada tarefa é definido (e validado) pelo frontend, em src/lib/tasks.ts.

use crate::workspace::{self, Kind, Node};
use serde::Serialize;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

type Res<T> = Result<T, String>;

/// Maior arquivo de tarefas (os anexos ficam em `anexos/`, fora dele).
const MAX_BYTES: usize = 20 * 1024 * 1024;

/// Tarefas de um projeto do espaço. Com `error`, o arquivo existe mas não pôde ser lido:
/// o frontend não deixa alterar, para não gravar por cima.
#[derive(Serialize, Debug)]
pub struct ProjectTasks {
    pub id: String,
    pub tasks: Value,
    pub error: Option<String>,
}

fn path(project: &Path) -> PathBuf {
    project.join(".logstudio").join("tarefas.json")
}

fn load(project: &Path) -> Res<Value> {
    let p = path(project);
    if !p.exists() {
        return Ok(json!([]));
    }
    let text = fs::read_to_string(&p).map_err(|e| format!("Não foi possível abrir as tarefas: {e}"))?;
    let mut data: Value =
        serde_json::from_str(&text).map_err(|e| format!("O arquivo de tarefas ({}) está danificado: {e}", p.display()))?;
    match data.get_mut("tasks").map(Value::take) {
        Some(tasks) if tasks.is_array() => Ok(tasks),
        _ => Err(format!("O arquivo de tarefas ({}) não está no formato esperado.", p.display())),
    }
}

/// Tarefas de todos os projetos do espaço. Um arquivo ilegível não impede os outros.
pub fn load_space(space: &Path) -> Res<Vec<ProjectTasks>> {
    fn walk(space: &Path, nodes: &[Node], out: &mut Vec<ProjectTasks>) -> Res<()> {
        for n in nodes {
            if n.kind == Kind::Folder {
                walk(space, &n.children, out)?;
                continue;
            }
            // O id é o caminho dentro do espaço, com "/".
            let dir = n.id.split('/').fold(space.to_path_buf(), |p, part| p.join(part));
            let (tasks, error) = match load(&dir) {
                Ok(t) => (t, None),
                Err(e) => (json!([]), Some(e)),
            };
            out.push(ProjectTasks { id: n.id.clone(), tasks, error });
        }
        Ok(())
    }
    let mut out = Vec::new();
    walk(space, &workspace::load(space)?, &mut out)?;
    Ok(out)
}

/// Salva as tarefas (num temporário e troca, para não corromper o arquivo se algo falhar).
pub fn save(project: &Path, tasks: &Value) -> Res<()> {
    if !tasks.is_array() {
        return Err("Formato de tarefas inválido.".into());
    }
    if !project.is_dir() {
        return Err("A pasta do projeto não existe mais.".into());
    }
    let text = serde_json::to_string_pretty(&json!({ "version": 1, "tasks": tasks })).map_err(|e| e.to_string())?;
    if text.len() > MAX_BYTES {
        return Err("Tarefas grandes demais para salvar (máximo 20 MB).".into());
    }
    let p = path(project);
    let fail = |e: std::io::Error| format!("Não foi possível salvar as tarefas: {e}");
    fs::create_dir_all(project.join(".logstudio")).map_err(fail)?;
    let tmp = p.with_extension("json.tmp");
    fs::write(&tmp, text).map_err(fail)?;
    fs::rename(&tmp, &p).map_err(fail)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn save_and_load_space_with_a_broken_file() {
        let space = std::env::temp_dir().join(format!("logstudio-tasks-{}", std::process::id()));
        let _ = fs::remove_dir_all(&space);
        fs::create_dir_all(&space).unwrap();
        let (_, a) = workspace::create(&space, None, Kind::Project).unwrap();
        let (_, folder) = workspace::create(&space, None, Kind::Folder).unwrap();
        let (_, b) = workspace::create(&space, Some(&folder), Kind::Project).unwrap();
        let dir = |id: &str| workspace::path_of(&space, id).unwrap();

        save(&dir(&b), &json!([{ "id": "t1", "text": "Olá" }])).unwrap();
        let find = |id: &str| load_space(&space).unwrap().into_iter().find(|p| p.id == id).unwrap();
        assert_eq!(find(&a).tasks, json!([]));
        assert_eq!(find(&b).tasks[0]["text"], "Olá");

        // Arquivo danificado: erro só nesse projeto, e o conteúdo continua lá.
        fs::create_dir_all(dir(&a).join(".logstudio")).unwrap();
        fs::write(path(&dir(&a)), "{ quebrado").unwrap();
        assert!(find(&a).error.unwrap().contains("danificado"));
        assert!(find(&b).error.is_none());

        assert!(save(&dir(&b), &json!({})).is_err());
        let gone = space.join("não existe");
        assert!(save(&gone, &json!([])).is_err() && !gone.exists());
        let _ = fs::remove_dir_all(&space);
    }
}
