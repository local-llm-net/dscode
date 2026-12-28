use crate::session::SessionManager;
use dscode_extension_host::PathValidator;
use std::{process::Stdio, sync::Arc};
use tauri::{ipc::Channel, AppHandle, State};
use tauri_plugin_dialog::DialogExt;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::{mpsc, Mutex, RwLock},
};

const LIMIT: usize = 1024 * 1024;

#[derive(Default)]
pub struct AcpProcess(Mutex<Option<(String, mpsc::Sender<String>)>>);

#[tauri::command]
pub async fn acp_launch(
    app: AppHandle, root: String, args: Vec<String>, events: Channel<Option<String>>,
    session: State<'_, Arc<RwLock<SessionManager>>>,
    path_validator: State<'_, Arc<RwLock<PathValidator>>>, process: State<'_, AcpProcess>,
) -> Result<String, String> {
    let executable = tokio::task::spawn_blocking(move || {
        let picker = app.dialog().file().set_title("Run trusted ACP executable");
        #[cfg(windows)]
        let picker = picker.add_filter("Executable", &["exe"]);
        picker.blocking_pick_file().and_then(|p| p.into_path().ok())
    })
    .await
    .map_err(|e| e.to_string())?
    .ok_or("No executable selected.")?;
    if !executable.is_absolute()
        || (cfg!(windows) && !executable.to_string_lossy().to_lowercase().ends_with(".exe"))
    {
        return Err("Select a native executable.".into());
    }
    let cwd = super::agent::workspace(root, &session, &path_validator).await?;
    let mut active = process.0.lock().await;
    let mut command = Command::new(executable);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = command
        .current_dir(cwd)
        .args(args)
        .env_remove("CLOWD_API_KEY")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    let (tx, mut rx) = mpsc::channel::<String>(16);
    let id = uuid::Uuid::new_v4().to_string();
    *active = Some((id.clone(), tx));
    tokio::spawn(async move {
        let reader = async {
            loop {
                let mut line = String::new();
                match (&mut output).take(LIMIT as u64 + 1).read_line(&mut line).await {
                    Ok(n) if n > 0 && n <= LIMIT => {
                        if events.send(Some(line)).is_err() {
                            break;
                        }
                    }
                    _ => break,
                }
            }
        };
        let writer = async {
            while let Some(line) = rx.recv().await {
                if tokio::time::timeout(
                    std::time::Duration::from_secs(5),
                    input.write_all(line.as_bytes()),
                )
                .await
                .map_or(true, |r| r.is_err())
                {
                    break;
                }
            }
        };
        tokio::select! {
            _ = reader => {},
            _ = writer => {},
        }
        let _ = child.kill().await;
        let _ = events.send(None);
    });
    Ok(id)
}

#[tauri::command]
pub async fn acp_send(
    id: String, line: String, process: State<'_, AcpProcess>,
) -> Result<(), String> {
    if line.len() > LIMIT || line.contains(['\n', '\r']) {
        return Err("Invalid ACP frame.".into());
    }
    let active = process.0.lock().await;
    let (_, tx) = active.as_ref().filter(|(key, _)| key == &id).ok_or("Disconnected")?;
    tx.try_send(format!("{line}\n")).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn acp_stop(id: String, process: State<'_, AcpProcess>) -> Result<(), String> {
    let mut active = process.0.lock().await;
    if active.as_ref().is_some_and(|(key, _)| key == &id) {
        *active = None;
    }
    Ok(())
}
