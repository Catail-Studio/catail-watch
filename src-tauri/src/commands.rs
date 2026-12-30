//! What the status window can ask for.

use std::path::PathBuf;

use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use crate::bridge;
use crate::server::Turn;
use crate::{show_room, start_tunnel, tunnel, update, App, Status};

pub fn turn_file(app: &AppHandle) -> Option<PathBuf> {
    let file = app.path().app_config_dir().ok()?.join("turn.json");
    carry_over(&file);
    Some(file)
}

/// The app was called Catail NearRoom up to 0.1.1, with its settings under `com.catail.nearroom`;
/// a relay server saved there is brought over once.
fn carry_over(file: &std::path::Path) {
    if file.exists() {
        return;
    }
    let Some(old) = file
        .parent()
        .and_then(|d| d.parent())
        .map(|d| d.join("com.catail.nearroom").join("turn.json"))
    else {
        return;
    };
    if old.is_file() {
        if let Some(dir) = file.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::copy(old, file);
    }
}

#[tauri::command]
pub fn status(state: State<App>) -> Status {
    state.status.lock().map(|s| s.clone()).unwrap_or_default()
}

#[tauri::command]
pub fn open_page(app: AppHandle) {
    show_room(&app);
}

#[tauri::command]
pub fn open_browser(app: AppHandle) {
    crate::open_browser(&app);
}

#[tauri::command]
pub async fn install_tunnel(app: AppHandle) {
    update(&app, |s| {
        s.tunnel = "installing";
        s.error.clear();
    });
    match tunnel::install().await {
        Ok(()) => start_tunnel(&app),
        Err(e) => update(&app, |s| {
            s.tunnel = "missing";
            s.error = e;
        }),
    }
}

#[tauri::command]
pub fn get_turn(app: AppHandle) -> Turn {
    turn_file(&app)
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

#[tauri::command]
pub fn save_turn(app: AppHandle, turn: Turn) -> Result<(), String> {
    let ok = turn.urls.trim().is_empty()
        || turn
            .urls
            .split(',')
            .all(|u| u.trim().starts_with("turn:") || u.trim().starts_with("turns:"));
    if !ok {
        return Err("ADDRESS".into());
    }
    let path = turn_file(&app).ok_or("PATH")?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let body = serde_json::to_vec_pretty(&turn).map_err(|e| e.to_string())?;
    std::fs::write(path, body).map_err(|e| e.to_string())?;
    app.state::<App>().hub.set_turn(turn);
    Ok(())
}

#[tauri::command]
pub fn quit(app: AppHandle) {
    app.exit(0);
}

#[derive(Serialize, Default)]
pub struct Look {
    pub cat: Option<String>,
    pub language: Option<String>,
}

/// The cat and language of the studio's other apps (Catail-SS first), to dress alike.
#[tauri::command]
pub fn studio_look() -> Look {
    [
        bridge::CATAIL,
        bridge::CONVERT,
        bridge::PDF,
        bridge::LAUNCHER,
    ]
    .iter()
    .filter_map(|app| bridge::read(app))
    .find(|p| !p.cat.is_empty())
    .map(|p| Look {
        cat: Some(p.cat),
        language: Some(p.language).filter(|l| !l.is_empty()),
    })
    .unwrap_or_default()
}
