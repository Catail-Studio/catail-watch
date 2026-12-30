//! A temporary public address for the local server, through Cloudflare's free `cloudflared`.
//! Its process lives and dies with the app; if it stops it is started again with a new address.

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub fn find() -> Option<PathBuf> {
    let mut places: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| {
            std::env::split_paths(&p)
                .map(|d| d.join("cloudflared.exe"))
                .collect()
        })
        .unwrap_or_default();
    for base in ["ProgramFiles(x86)", "ProgramFiles"] {
        if let Some(b) = std::env::var_os(base) {
            places.push(PathBuf::from(b).join("cloudflared").join("cloudflared.exe"));
        }
    }
    places.into_iter().find(|p| p.is_file())
}

fn quiet(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut c = Command::new(program);
    c.stdin(Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    c.creation_flags(CREATE_NO_WINDOW);
    c
}

/// Installs cloudflared from Microsoft's package source. Runs only when the user presses the
/// button that says so.
pub async fn install() -> Result<(), String> {
    let out = quiet("winget")
        .args([
            "install",
            "--id",
            "Cloudflare.cloudflared",
            "-e",
            "--source",
            "winget",
            "--accept-package-agreements",
            "--accept-source-agreements",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await
        .map_err(|e| e.to_string())?;
    if find().is_some() {
        return Ok(());
    }
    let text = String::from_utf8_lossy(&out.stdout);
    Err(text
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("winget")
        .trim()
        .to_string())
}

/// `https://<words>.trycloudflare.com` in a log line.
fn address_in(line: &str) -> Option<String> {
    let rest = &line[line.find("https://")?..];
    let end = rest.find(".trycloudflare.com")? + ".trycloudflare.com".len();
    let url = &rest[..end];
    let host = &url["https://".len()..url.len() - ".trycloudflare.com".len()];
    let ok = !host.is_empty()
        && host != "api"
        && host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    ok.then(|| url.to_string())
}

/// Waits until the address can be looked up on the internet. Cloudflare can take several
/// minutes to publish it after the tunnel connects (about seven and a half when measured); a
/// phone that asks earlier is told it doesn't exist and its network remembers that answer for
/// a while, so the invite waits for this. Gives up after fifteen minutes and shows it anyway.
async fn reachable(url: &str) {
    let host = url.trim_start_matches("https://");
    for _ in 0..450 {
        tokio::time::sleep(Duration::from_secs(2)).await;
        if tokio::net::lookup_host((host, 443)).await.is_ok() {
            return;
        }
    }
}

/// Keeps a tunnel to `port` open for as long as the app runs, reporting each new address
/// (`Some`) once it can be reached, and each loss (`None`).
pub async fn keep(port: u16, report: impl Fn(Option<String>) + Send + Sync + 'static) {
    let report = std::sync::Arc::new(report);
    let mut wait = 2;
    loop {
        let Some(exe) = find() else { return };
        let child = quiet(exe)
            // TCP instead of the default QUIC: some home connections drop long UDP sessions.
            .args([
                "tunnel",
                "--no-autoupdate",
                "--protocol",
                "http2",
                "--url",
                &format!("http://127.0.0.1:{port}"),
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn();
        if let Ok(mut child) = child {
            let mut announce = None;
            if let Some(err) = child.stderr.take() {
                let mut lines = BufReader::new(err).lines();
                let mut url = None;
                while let Ok(Some(line)) = lines.next_line().await {
                    if url.is_none() {
                        url = address_in(&line);
                    }
                    if announce.is_none() && line.contains("Registered tunnel connection") {
                        if let Some(url) = url.clone() {
                            let report = report.clone();
                            announce = Some(tokio::spawn(async move {
                                reachable(&url).await;
                                report(Some(url));
                            }));
                            wait = 2;
                        }
                    }
                }
            }
            if let Some(announce) = announce {
                announce.abort();
            }
            let _ = child.wait().await;
        }
        report(None);
        tokio::time::sleep(Duration::from_secs(wait)).await;
        wait = (wait * 2).min(60);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_address() {
        assert_eq!(
            address_in("INF |  https://two-words-here.trycloudflare.com     |").as_deref(),
            Some("https://two-words-here.trycloudflare.com")
        );
        assert_eq!(
            address_in("POST https://api.trycloudflare.com/tunnel"),
            None
        );
        assert_eq!(address_in("https://developers.cloudflare.com/x"), None);
    }
}
