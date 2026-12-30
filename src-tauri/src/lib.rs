//! Catail Watch: watching together. Opening the app starts the room server and its public
//! address, then opens the room in a window of its own. The same page can be opened in the
//! browser too, where a single tab can be shared with its sound. The small window shows the
//! state and keeps it all running.

mod bridge;
mod commands;
mod server;
mod tunnel;

use std::sync::Mutex;

use serde::Serialize;
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

use server::Hub;

const PORT: u16 = 4780;
const EVENT_STATUS: &str = "watch://status";
const EVENT_CONFIRM: &str = "watch://confirm-close";
const ROOM: &str = "room";

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub port: u16,
    /// "missing" (cloudflared isn't installed), "installing", "connecting" or "ready".
    pub tunnel: &'static str,
    pub url: String,
    pub error: String,
}

#[derive(Default)]
pub struct App {
    pub hub: Hub,
    pub status: Mutex<Status>,
    task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

pub fn update(app: &AppHandle, change: impl FnOnce(&mut Status)) {
    let state = app.state::<App>();
    let mut status = state.status.lock().unwrap_or_else(|e| e.into_inner());
    change(&mut status);
    let _ = app.emit(EVENT_STATUS, status.clone());
}

fn open(url: &str) {
    // rundll32 instead of `cmd /c start`: the address is never read by a shell.
    let _ = std::process::Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", url])
        .spawn();
}

fn port(app: &AppHandle) -> u16 {
    app.state::<App>()
        .status
        .lock()
        .map(|s| s.port)
        .unwrap_or(0)
}

/// The room page in the user's browser, for sharing a single tab with its sound.
pub fn open_browser(app: &AppHandle) {
    let port = port(app);
    if port != 0 {
        open(&format!("http://localhost:{port}/"));
    }
}

/// Only the room's own pages stay in its window; anything else goes to the browser.
fn is_room_page(url: &tauri::Url, port: u16) -> bool {
    url.scheme() == "http"
        && matches!(url.host_str(), Some("localhost" | "127.0.0.1"))
        && url.port() == Some(port)
}

/// The room, in a window of its own: brought forward if it's already open.
pub fn show_room(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(ROOM) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    let port = port(app);
    if port == 0 {
        return;
    }
    let Ok(url) = format!("http://localhost:{port}/").parse() else {
        return;
    };
    let built = WebviewWindowBuilder::new(app, ROOM, WebviewUrl::External(url))
        .title("Catail Watch")
        .inner_size(1180.0, 760.0)
        .min_inner_size(640.0, 480.0)
        .center()
        .background_color(tauri::window::Color(74, 13, 32, 255))
        .on_navigation(move |url| {
            let stay = is_room_page(url, port);
            if !stay && matches!(url.scheme(), "http" | "https") {
                open(url.as_str());
            }
            stay
        })
        // Links that open a new window (an invite on WhatsApp, the room in the browser).
        .on_new_window(|url, _| {
            if matches!(url.scheme(), "http" | "https") {
                open(url.as_str());
            }
            NewWindowResponse::Deny
        })
        .build();
    if let Err(e) = built {
        // Without its own window the room still works in the browser.
        eprintln!("room window: {e}");
        open_browser(app);
    }
}

pub fn start_tunnel(app: &AppHandle) {
    if tunnel::find().is_none() {
        update(app, |s| s.tunnel = "missing");
        return;
    }
    update(app, |s| {
        s.tunnel = "connecting";
        s.error.clear();
    });
    let state = app.state::<App>();
    let port = state.status.lock().map(|s| s.port).unwrap_or(PORT);
    let handle = app.clone();
    let task = tauri::async_runtime::spawn(async move {
        let report = handle.clone();
        tunnel::keep(port, move |url| {
            let url = url.unwrap_or_default();
            report.state::<App>().hub.set_public_url(&url);
            update(&report, |s| {
                s.tunnel = if url.is_empty() {
                    "connecting"
                } else {
                    "ready"
                };
                s.url = url;
            });
        })
        .await;
    });
    let old = state.task.lock().ok().and_then(|mut t| t.replace(task));
    if let Some(old) = old {
        old.abort();
    }
}

/// The cat and language the other studio apps use, passed on so the launcher sees one look.
fn announce() {
    let look = [
        bridge::CATAIL,
        bridge::CONVERT,
        bridge::PDF,
        bridge::LAUNCHER,
    ]
    .iter()
    .filter_map(|a| bridge::read(a))
    .find(|p| !p.cat.is_empty())
    .unwrap_or_default();
    bridge::announce(&bridge::Presence {
        app: bridge::WATCH.into(),
        version: env!("CARGO_PKG_VERSION").into(),
        exe: std::env::current_exe()
            .map(|p| p.display().to_string())
            .unwrap_or_default(),
        cat: look.cat,
        language: look.language,
        queue: None,
    });
}

pub fn run() {
    let _lock = bridge::hold_lock(bridge::WATCH);
    tauri::Builder::default()
        // Opening it again takes the user back to the page.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_room(app)
        }))
        .manage(App::default())
        .invoke_handler(tauri::generate_handler![
            commands::status,
            commands::open_page,
            commands::open_browser,
            commands::install_tunnel,
            commands::get_turn,
            commands::save_turn,
            commands::quit,
            commands::studio_look,
        ])
        .setup(|app| {
            announce();
            let app = app.handle().clone();
            app.state::<App>()
                .hub
                .set_turn(commands::get_turn(app.clone()));
            tauri::async_runtime::spawn(async move {
                match server::listen(PORT).await {
                    Ok((listener, port)) => {
                        let hub = app.state::<App>().hub.clone();
                        tauri::async_runtime::spawn(server::serve(listener, hub));
                        update(&app, |s| s.port = port);
                        start_tunnel(&app);
                        if std::env::var_os("CATAIL_WATCH_NO_ROOM").is_none() {
                            show_room(&app);
                        }
                    }
                    Err(e) => update(&app, |s| s.error = e.to_string()),
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // Closing the small window ends the room for everyone, so ask while someone is
                // in it. The room's own window just closes; the room keeps running.
                if window.label() != ROOM && window.state::<App>().hub.people() > 0 {
                    api.prevent_close();
                    let _ = window.emit(EVENT_CONFIRM, ());
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while running Catail Watch")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(task) = app
                    .state::<App>()
                    .task
                    .lock()
                    .ok()
                    .and_then(|mut t| t.take())
                {
                    task.abort();
                    // Dropping the task kills cloudflared; give the runtime a moment to do so.
                    std::thread::sleep(std::time::Duration::from_millis(200));
                }
            }
        });
}
