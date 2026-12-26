//! The room server: hands out the page, introduces the people in a room to each other and keeps
//! the shared clock of a video opened by link. Shared screens never pass through here; they go
//! straight from browser to browser (WebRTC).

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use futures_util::{SinkExt, StreamExt};
use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};

const MAX_MEMBERS: usize = 8;
const MAX_MESSAGE: usize = 256 * 1024;
const CHAT_KEPT: usize = 50;
/// How long the seat of someone whose connection dropped is kept.
const GRACE: Duration = Duration::from_secs(20);
/// How long one person's loading video may hold everyone else.
const STALL_LIMIT: Duration = Duration::from_secs(10);

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct Turn {
    /// Comma separated `turn:` / `turns:` addresses.
    pub urls: String,
    pub username: String,
    pub credential: String,
}

#[derive(Clone, Debug, Serialize)]
struct Media {
    kind: String,
    by: String,
    sid: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    src: Option<String>,
    playing: bool,
    hold: bool,
    time: f64,
    at: f64,
}

impl Media {
    /// A video both sides load themselves, as opposed to a shared picture.
    fn is_sync(&self) -> bool {
        self.kind == "yt" || self.kind == "url"
    }
    fn position(&self, now: f64) -> f64 {
        if self.playing && !self.hold {
            self.time + (now - self.at) / 1000.0
        } else {
            self.time
        }
    }
    fn settle(&mut self) {
        let now = now_ms();
        self.time = self.position(now);
        self.at = now;
    }
}

struct Member {
    id: String,
    key: String,
    name: String,
    /// The open connection's number and outbox; `None` while it is dropped.
    conn: Option<(u64, UnboundedSender<Message>)>,
    /// Microphone/camera on: `{ sid, mic, cam }`.
    face: Option<Value>,
}

#[derive(Default)]
struct Room {
    /// In order of arrival; the first one runs the room.
    members: Vec<Member>,
    media: Option<Media>,
    stalled: HashMap<String, u64>,
    chat: VecDeque<Value>,
    locked: bool,
    banned: HashSet<String>,
}

impl Room {
    fn cast(&self, msg: &Value, except: Option<&str>) {
        let text = msg.to_string();
        for m in &self.members {
            if except != Some(m.id.as_str()) {
                if let Some((_, tx)) = &m.conn {
                    let _ = tx.send(Message::text(text.clone()));
                }
            }
        }
    }
    fn people(&self) -> Value {
        let list: Vec<Value> = self
            .members
            .iter()
            .enumerate()
            .map(|(i, m)| json!({ "id": m.id, "name": m.name, "face": m.face, "owner": i == 0 }))
            .collect();
        json!({ "t": "people", "people": list, "locked": self.locked })
    }
    fn cast_people(&self) {
        self.cast(&self.people(), None);
    }
    fn cast_media(&self) {
        self.cast(
            &json!({ "t": "media", "media": self.media, "now": now_ms() }),
            None,
        );
    }
    fn set_media(&mut self, media: Option<Media>) {
        self.stalled.clear();
        self.media = media;
        self.cast_media();
    }
    fn unstall(&mut self, id: &str) {
        if self.stalled.remove(id).is_none() || !self.stalled.is_empty() {
            return;
        }
        if let Some(m) = self.media.as_mut().filter(|m| m.hold) {
            m.at = now_ms();
            m.hold = false;
            self.cast_media();
        }
    }
    fn remove(&mut self, id: &str) {
        self.members.retain(|m| m.id != id);
        self.unstall(id);
        if self
            .media
            .as_ref()
            .is_some_and(|m| m.by == id && !m.is_sync())
        {
            self.set_media(None);
        }
        self.cast_people();
    }
}

#[derive(Default)]
struct Inner {
    rooms: HashMap<String, Room>,
    public_url: String,
    turn: Turn,
    next: u64,
}

#[derive(Clone, Default)]
pub struct Hub(Arc<Mutex<Inner>>);

struct Seat {
    room: String,
    id: String,
    conn: u64,
}

fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn new_id() -> String {
    format!("{:012x}", rand::rng().random::<u64>() >> 16)
}

fn valid_code(code: &str) -> bool {
    (6..=20).contains(&code.len())
        && code
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

fn clip(value: &Value, max: usize) -> String {
    value
        .as_str()
        .unwrap_or("")
        .trim()
        .chars()
        .filter(|c| !c.is_control() || *c == '\n')
        .take(max)
        .collect()
}

impl Hub {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The address others can reach; empty while there is none.
    pub fn set_public_url(&self, url: &str) {
        let mut inner = self.lock();
        inner.public_url = url.to_string();
        let msg = json!({ "t": "public", "url": url });
        for room in inner.rooms.values() {
            room.cast(&msg, None);
        }
    }
    pub fn set_turn(&self, turn: Turn) {
        self.lock().turn = turn;
    }
    /// How many people are connected, over all rooms.
    pub fn people(&self) -> usize {
        self.lock()
            .rooms
            .values()
            .flat_map(|r| &r.members)
            .filter(|m| m.conn.is_some())
            .count()
    }

    fn join(&self, msg: &Value, tx: &UnboundedSender<Message>) -> Result<Seat, &'static str> {
        let code = msg["room"].as_str().unwrap_or("").to_string();
        let key = msg["key"].as_str().unwrap_or("").to_string();
        if !valid_code(&code) || !(16..=64).contains(&key.len()) {
            return Err("bad");
        }
        let mut inner = self.lock();
        inner.next += 1;
        let conn = inner.next;
        let mut ice = vec![
            json!({ "urls": ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }),
        ];
        if !inner.turn.urls.trim().is_empty() {
            let urls: Vec<&str> = inner.turn.urls.split(',').map(str::trim).collect();
            ice.push(json!({ "urls": urls, "username": inner.turn.username, "credential": inner.turn.credential }));
        }
        let public_url = inner.public_url.clone();
        let room = inner.rooms.entry(code.clone()).or_default();
        let name = clip(&msg["name"], 24);
        let id = if let Some(me) = room.members.iter_mut().find(|m| m.key == key) {
            if let Some((_, old)) = me.conn.replace((conn, tx.clone())) {
                let _ = old.send(Message::Close(Some(CloseFrame {
                    code: 4001,
                    reason: "replaced".into(),
                })));
            }
            if !name.is_empty() {
                me.name = name;
            }
            me.id.clone()
        } else {
            if room.banned.contains(&key) {
                return Err("kicked");
            }
            if room.locked {
                return Err("locked");
            }
            if room.members.len() >= MAX_MEMBERS {
                return Err("full");
            }
            let id = new_id();
            room.members.push(Member {
                id: id.clone(),
                key,
                name,
                conn: Some((conn, tx.clone())),
                face: None,
            });
            id
        };
        let welcome = json!({
            "t": "welcome", "id": id, "ice": ice, "publicUrl": public_url,
            "chat": room.chat, "now": now_ms(),
        });
        let _ = tx.send(Message::text(welcome.to_string()));
        room.cast_people();
        let media = json!({ "t": "media", "media": room.media, "now": now_ms() });
        let _ = tx.send(Message::text(media.to_string()));
        Ok(Seat {
            room: code,
            id,
            conn,
        })
    }

    fn handle(&self, seat: &Seat, msg: &Value) {
        let mut inner = self.lock();
        inner.next += 1;
        let ticket = inner.next;
        let Some(room) = inner.rooms.get_mut(&seat.room) else {
            return;
        };
        let Some(index) = room.members.iter().position(|m| m.id == seat.id) else {
            return;
        };
        let me = seat.id.as_str();
        let owner = index == 0;
        let same_sid = room
            .media
            .as_ref()
            .is_some_and(|m| Some(m.sid.as_str()) == msg["sid"].as_str());
        match msg["t"].as_str().unwrap_or("") {
            "signal" => {
                let to = msg["to"].as_str().unwrap_or("");
                let target = room.members.iter().find(|m| m.id == to);
                if let Some((_, tx)) = target.and_then(|m| m.conn.as_ref()) {
                    let out = json!({ "t": "signal", "from": me, "data": msg["data"] });
                    let _ = tx.send(Message::text(out.to_string()));
                }
            }
            "start" => {
                let kind = msg["kind"].as_str().unwrap_or("");
                let src = msg["src"].as_str().unwrap_or("");
                let ok = match kind {
                    "screen" | "file" => true,
                    "yt" => {
                        src.len() == 11
                            && src
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                    }
                    "url" => src.starts_with("https://") && src.len() < 4000,
                    _ => false,
                };
                if ok {
                    let sync = kind == "yt" || kind == "url";
                    room.set_media(Some(Media {
                        kind: kind.into(),
                        by: me.into(),
                        sid: new_id(),
                        src: sync.then(|| src.to_string()),
                        playing: true,
                        hold: false,
                        time: msg["time"].as_f64().unwrap_or(0.0).max(0.0),
                        at: now_ms(),
                    }));
                }
            }
            "stop"
                if room
                    .media
                    .as_ref()
                    .is_some_and(|m| m.is_sync() || m.by == me) =>
            {
                room.set_media(None);
            }
            "ctl" if same_sid => {
                if let Some(m) = room.media.as_mut() {
                    // A shared screen only knows paused or not, and only its owner says so.
                    if !m.is_sync() && m.by != me {
                        return;
                    }
                    m.settle();
                    if let Some(t) = msg["time"].as_f64() {
                        m.time = t.max(0.0);
                    }
                    if let Some(p) = msg["playing"].as_bool() {
                        m.playing = p;
                    }
                }
                room.cast_media();
            }
            "stall" if same_sid => {
                if msg["on"].as_bool() != Some(true) {
                    room.unstall(me);
                    return;
                }
                let Some(m) = room.media.as_mut().filter(|m| m.is_sync() && m.playing) else {
                    return;
                };
                if room.stalled.contains_key(me) {
                    return;
                }
                if !m.hold {
                    m.settle();
                    m.hold = true;
                }
                room.stalled.insert(me.into(), ticket);
                room.cast_media();
                let (hub, code, id) = (self.clone(), seat.room.clone(), seat.id.clone());
                tokio::spawn(async move {
                    tokio::time::sleep(STALL_LIMIT).await;
                    if let Some(room) = hub.lock().rooms.get_mut(&code) {
                        if room.stalled.get(&id) == Some(&ticket) {
                            room.unstall(&id);
                        }
                    }
                });
            }
            "chat" => {
                let text = clip(&msg["text"], 500);
                if !text.is_empty() {
                    let line = json!({ "t": "chat", "from": me, "name": room.members[index].name, "text": text });
                    room.chat.push_back(line.clone());
                    while room.chat.len() > CHAT_KEPT {
                        room.chat.pop_front();
                    }
                    room.cast(&line, None);
                }
            }
            "react" => {
                let which = clip(&msg["which"], 12);
                room.cast(&json!({ "t": "react", "from": me, "which": which }), None);
            }
            "face" => {
                let face = &msg["face"];
                room.members[index].face = face.is_object().then(|| {
                    json!({
                        "sid": clip(&face["sid"], 20),
                        "mic": face["mic"].as_bool().unwrap_or(false),
                        "cam": face["cam"].as_bool().unwrap_or(false),
                    })
                });
                room.cast_people();
            }
            "lock" if owner => {
                room.locked = msg["on"].as_bool().unwrap_or(false);
                room.cast_people();
            }
            "kick" if owner => {
                let id = msg["id"].as_str().unwrap_or("").to_string();
                if id == me {
                    return;
                }
                let Some(m) = room.members.iter().find(|m| m.id == id) else {
                    return;
                };
                room.banned.insert(m.key.clone());
                if let Some((_, tx)) = &m.conn {
                    let _ = tx.send(Message::Close(Some(CloseFrame {
                        code: 4003,
                        reason: "kicked".into(),
                    })));
                }
                room.remove(&id);
            }
            _ => {}
        }
    }

    fn left(&self, seat: Seat) {
        {
            let mut inner = self.lock();
            let Some(room) = inner.rooms.get_mut(&seat.room) else {
                return;
            };
            let Some(m) = room.members.iter_mut().find(|m| m.id == seat.id) else {
                return;
            };
            if m.conn.as_ref().map(|c| c.0) != Some(seat.conn) {
                return; // already back on a newer connection
            }
            m.conn = None;
            room.unstall(&seat.id);
        }
        let hub = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(GRACE).await;
            let mut inner = hub.lock();
            let Some(room) = inner.rooms.get_mut(&seat.room) else {
                return;
            };
            if room
                .members
                .iter()
                .any(|m| m.id == seat.id && m.conn.is_none())
            {
                room.remove(&seat.id);
            }
            if room.members.is_empty() {
                inner.rooms.remove(&seat.room);
            }
        });
    }
}

async fn talk(hub: Hub, socket: WebSocket) {
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = unbounded_channel::<Message>();
    let mut writer = tokio::spawn(async move {
        let mut beat = tokio::time::interval(Duration::from_secs(20));
        loop {
            let msg = tokio::select! {
                m = rx.recv() => match m { Some(m) => m, None => break },
                _ = beat.tick() => Message::Ping(Default::default()),
            };
            let last = matches!(msg, Message::Close(_));
            if sink.send(msg).await.is_err() || last {
                break;
            }
        }
    });
    let mut seat: Option<Seat> = None;
    loop {
        let next = tokio::select! {
            // Browsers answer our pings, so a minute of silence means the line is dead.
            n = tokio::time::timeout(Duration::from_secs(60), stream.next()) => n,
            _ = &mut writer => break,
        };
        let Ok(Some(Ok(msg))) = next else { break };
        let Message::Text(text) = msg else { continue };
        let Ok(msg) = serde_json::from_str::<Value>(text.as_str()) else {
            continue;
        };
        if msg["t"] == "ping" {
            let pong = json!({ "t": "pong", "c": msg["c"], "s": now_ms() });
            let _ = tx.send(Message::text(pong.to_string()));
        } else if let Some(seat) = &seat {
            hub.handle(seat, &msg);
        } else if msg["t"] == "join" {
            match hub.join(&msg, &tx) {
                Ok(s) => seat = Some(s),
                Err(why) => {
                    let no = json!({ "t": "refused", "why": why });
                    let _ = tx.send(Message::text(no.to_string()));
                }
            }
        }
    }
    writer.abort();
    if let Some(seat) = seat {
        hub.left(seat);
    }
}

fn asset(kind: &'static str, body: &'static str) -> Response {
    (
        [
            (header::CONTENT_TYPE, kind),
            (header::CACHE_CONTROL, "no-cache"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::X_FRAME_OPTIONS, "DENY"),
            (header::REFERRER_POLICY, "strict-origin-when-cross-origin"),
        ],
        body,
    )
        .into_response()
}

fn page() -> Response {
    asset(
        "text/html; charset=utf-8",
        include_str!("../../web/index.html"),
    )
}

async fn qr(State(hub): State<Hub>, Path(code): Path<String>) -> Response {
    let base = hub.lock().public_url.clone();
    if !valid_code(&code) || base.is_empty() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(qr) = qrcode::QrCode::new(format!("{base}/o/{code}")) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let svg = qr
        .render::<qrcode::render::svg::Color>()
        .min_dimensions(240, 240)
        .build();
    (
        [
            (header::CONTENT_TYPE, "image/svg+xml"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        svg,
    )
        .into_response()
}

pub fn router(hub: Hub) -> Router {
    Router::new()
        .route("/", get(|| async { page() }))
        .route(
            "/o/{code}",
            get(|Path(code): Path<String>| async move {
                if valid_code(&code) {
                    page()
                } else {
                    StatusCode::NOT_FOUND.into_response()
                }
            }),
        )
        .route(
            "/app.js",
            get(|| async {
                asset(
                    "text/javascript; charset=utf-8",
                    include_str!("../../web/app.js"),
                )
            }),
        )
        .route(
            "/style.css",
            get(|| async {
                asset(
                    "text/css; charset=utf-8",
                    include_str!("../../web/style.css"),
                )
            }),
        )
        .route(
            "/icon.svg",
            get(|| async { asset("image/svg+xml", include_str!("../../web/icon.svg")) }),
        )
        .route("/qr/{code}", get(qr))
        .route("/health", get(|| async { "ok" }))
        .route(
            "/ws",
            get(|State(hub): State<Hub>, up: WebSocketUpgrade| async move {
                up.max_message_size(MAX_MESSAGE)
                    .on_upgrade(move |socket| talk(hub, socket))
            }),
        )
        .with_state(hub)
}

/// Listens on this computer only; the outside reaches it through the tunnel.
pub async fn listen(preferred: u16) -> std::io::Result<(TcpListener, u16)> {
    let listener = match TcpListener::bind(("127.0.0.1", preferred)).await {
        Ok(l) => l,
        Err(_) => TcpListener::bind(("127.0.0.1", 0)).await?,
    };
    let port = listener.local_addr()?.port();
    Ok((listener, port))
}

pub async fn serve(listener: TcpListener, hub: Hub) {
    let _ = axum::serve(listener, router(hub)).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::tungstenite::Message as Ws;

    type Client = tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >;

    async fn start() -> (Hub, u16) {
        let hub = Hub::default();
        let (listener, port) = listen(0).await.unwrap();
        tokio::spawn(serve(listener, hub.clone()));
        (hub, port)
    }
    async fn say(c: &mut Client, v: Value) {
        c.send(Ws::text(v.to_string())).await.unwrap();
    }
    async fn until(c: &mut Client, kind: &str) -> Value {
        let wait = async {
            loop {
                if let Ws::Text(t) = c.next().await.unwrap().unwrap() {
                    let v: Value = serde_json::from_str(t.as_str()).unwrap();
                    if v["t"] == kind {
                        return v;
                    }
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(5), wait)
            .await
            .unwrap_or_else(|_| panic!("no {kind}"))
    }
    async fn join(port: u16, key: &str) -> Client {
        let (mut c, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port}/ws"))
            .await
            .unwrap();
        say(
            &mut c,
            json!({ "t": "join", "room": "testroom", "key": key.repeat(16), "name": key }),
        )
        .await;
        c
    }

    #[tokio::test]
    async fn rooms_share_a_video_clock() {
        let (_hub, port) = start().await;
        let mut a = join(port, "a").await;
        until(&mut a, "media").await;
        let mut b = join(port, "b").await;
        until(&mut b, "media").await;
        assert_eq!(
            until(&mut a, "people").await["people"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        // A bad link is ignored, a good one reaches both.
        say(
            &mut a,
            json!({ "t": "start", "kind": "url", "src": "javascript:1" }),
        )
        .await;
        say(
            &mut a,
            json!({ "t": "start", "kind": "yt", "src": "aqz-KE-bpKQ", "time": 60 }),
        )
        .await;
        let m = until(&mut b, "media").await["media"].clone();
        assert_eq!(m["kind"], "yt");
        assert_eq!(m["time"], 60.0);
        // While one loads, both wait.
        say(&mut b, json!({ "t": "stall", "sid": m["sid"], "on": true })).await;
        until(&mut a, "media").await;
        assert_eq!(until(&mut a, "media").await["media"]["hold"], true);
        say(
            &mut b,
            json!({ "t": "stall", "sid": m["sid"], "on": false }),
        )
        .await;
        assert_eq!(until(&mut a, "media").await["media"]["hold"], false);
    }

    #[tokio::test]
    async fn only_the_owner_locks_and_removes() {
        let (_hub, port) = start().await;
        let mut a = join(port, "a").await;
        until(&mut a, "media").await;
        let mut b = join(port, "b").await;
        let b_id = until(&mut b, "welcome").await["id"].clone();
        until(&mut b, "media").await;
        until(&mut a, "people").await;
        say(&mut b, json!({ "t": "lock", "on": true })).await;
        say(&mut b, json!({ "t": "chat", "text": " selam " })).await;
        assert_eq!(until(&mut a, "chat").await["text"], "selam");
        say(&mut a, json!({ "t": "lock", "on": true })).await;
        assert_eq!(until(&mut a, "people").await["locked"], true);
        let mut c = join(port, "c").await;
        assert_eq!(until(&mut c, "refused").await["why"], "locked");
        say(&mut a, json!({ "t": "lock", "on": false })).await;
        say(&mut a, json!({ "t": "kick", "id": b_id })).await;
        until(&mut a, "people").await;
        assert_eq!(
            until(&mut a, "people").await["people"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        let mut again = join(port, "b").await;
        assert_eq!(until(&mut again, "refused").await["why"], "kicked");
    }

    #[test]
    fn room_codes() {
        assert!(valid_code("abc234xyz9"));
        assert!(!valid_code("abc"));
        assert!(!valid_code("abc/../def"));
    }
}
