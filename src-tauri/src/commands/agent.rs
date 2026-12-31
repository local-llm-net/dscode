use crate::session::SessionManager;
use dscode_extension_host::PathValidator;
use serde::Serialize;
use std::{io::Read, path::PathBuf, process::Stdio, sync::Arc, time::Duration};
use tauri::State;
use tokio::{io::AsyncReadExt, process::Command, sync::RwLock};

type Validator<'a> = State<'a, Arc<RwLock<PathValidator>>>;
type Session<'a> = State<'a, Arc<RwLock<SessionManager>>>;

pub(super) async fn workspace(
    root: String, session: &Session<'_>, validator: &Validator<'_>,
) -> Result<PathBuf, String> {
    let folders = session.read().await.get_state().await.workspace_folders;
    let validator = validator.read().await.clone();
    tokio::task::spawn_blocking(move || {
        let path = validator.validate_file_path(&root)?;
        if !path.is_dir()
            || !folders.iter().any(|dir| dir.canonicalize().as_ref().ok() == Some(&path))
        {
            return Err("Open this workspace folder first.".into());
        }
        Ok(path)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn agent_read(
    root: String, path: String, session: Session<'_>, path_validator: Validator<'_>,
) -> Result<String, String> {
    let root = workspace(root, &session, &path_validator).await?;
    let validator = path_validator.read().await.clone();
    tokio::task::spawn_blocking(move || {
        let file = validator.validate_file_path(&path)?;
        if !file.starts_with(&root) || !file.is_file() {
            return Err("Select a source file inside this workspace.".into());
        }
        let mut text = String::new();
        std::fs::File::open(file)
            .and_then(|f| f.take(32769).read_to_string(&mut text))
            .map_err(|_| "Cannot read this file as UTF-8.")?;
        if text.len() > 32768 || text.contains('\0') {
            return Err("Choose a text file up to 32 KiB.".into());
        }
        Ok(text)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn test_args(test: &str) -> Result<(&'static str, &'static [&'static str]), String> {
    match test {
        "npm test" => Ok((if cfg!(windows) { "npm.cmd" } else { "npm" }, &["test"])),
        "pnpm test" => Ok((if cfg!(windows) { "pnpm.cmd" } else { "pnpm" }, &["test"])),
        "yarn test" => Ok((if cfg!(windows) { "yarn.cmd" } else { "yarn" }, &["test"])),
        "bun test" => Ok(("bun", &["test"])),
        "cargo test" => Ok(("cargo", &["test"])),
        "go test ./..." => Ok(("go", &["test", "./..."])),
        "python -m pytest" => Ok(("python", &["-m", "pytest"])),
        _ => Err("Unsupported project test command.".into()),
    }
}

async fn tail(mut stream: impl tokio::io::AsyncRead + Unpin) -> String {
    let mut data = Vec::new();
    let mut buf = [0; 4096];
    while let Ok(n) = stream.read(&mut buf).await {
        if n == 0 {
            break;
        }
        data.extend_from_slice(&buf[..n]);
        if data.len() > 16384 {
            data.drain(..data.len() - 16384);
        }
    }
    String::from_utf8_lossy(&data).into_owned()
}

#[derive(Serialize)]
pub struct TestReport {
    code: Option<i32>,
    output: String,
}

#[tauri::command]
pub async fn agent_test(
    root: String, test: String, session: Session<'_>, path_validator: Validator<'_>,
) -> Result<TestReport, String> {
    let dir = workspace(root, &session, &path_validator).await?;
    run_tests(dir, &test).await
}

async fn run_tests(dir: PathBuf, test: &str) -> Result<TestReport, String> {
    let (program, args) = test_args(test)?;
    let mut cmd = Command::new(program);
    cmd.args(args)
        .current_dir(dir)
        .env("CI", "true")
        .env_remove("CLOWD_API_KEY")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = cmd.spawn().map_err(|e| format!("Cannot start {program}: {e}"))?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let result = tokio::time::timeout(Duration::from_secs(300), async {
        tokio::join!(child.wait(), tail(stdout), tail(stderr))
    })
    .await;
    let Ok((status, out, err)) = result else {
        if let Some(id) = child.id() {
            #[cfg(windows)]
            let _ = Command::new("taskkill.exe")
                .creation_flags(0x08000000)
                .args(["/PID", &id.to_string(), "/T", "/F"])
                .status()
                .await;
            #[cfg(unix)]
            let _ =
                Command::new("/bin/kill").args(["-KILL", "--", &format!("-{id}")]).status().await;
        }
        let _ = child.kill().await;
        return Err("Tests timed out after five minutes.".into());
    };
    Ok(TestReport {
        code: status.map_err(|e| e.to_string())?.code(),
        output: format!("{out}\n{err}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_fixed_test_commands_are_accepted() {
        assert_eq!(test_args("cargo test").unwrap().1, &["test"]);
        assert!(test_args("npm test -- extra").is_err());
        assert!(test_args("unknown").is_err());
    }

    #[tokio::test]
    async fn bounds_test_output() {
        let text = "a".repeat(20000) + "end";
        let output = tail(text.as_bytes()).await;
        assert_eq!(output.len(), 16384);
        assert!(output.ends_with("end"));
    }

    #[tokio::test]
    #[ignore = "requires npm and node on PATH"]
    async fn runs_fixture_in_selected_directory() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("package.json"),
            r#"{"scripts":{"test":"node -e \"console.log('fixture-output');process.exit(1)\""}}"#,
        )
        .unwrap();
        let report = run_tests(dir.path().canonicalize().unwrap(), "npm test").await.unwrap();
        assert_eq!(report.code, Some(1), "{}", report.output);
        assert!(report.output.contains("fixture-output"), "{}", report.output);
    }
}
