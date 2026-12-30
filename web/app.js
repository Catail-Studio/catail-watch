const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const rand = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');
const isSync = m => !!m && (m.kind === 'yt' || m.kind === 'url');
const stored = (key, value) => {
  try { return value === undefined ? localStorage.getItem(key) || '' : localStorage.setItem(key, value); } catch { return ''; }
};

let code = location.pathname.match(/^\/o\/([a-z0-9]{6,20})$/)?.[1] || '';
// Inside the Catail Watch app's own window (not a browser).
const inApp = !!window.__TAURI_INTERNALS__;
// The app hands the room over to the browser with the seat's key, so it stays the same person.
const handover = new URLSearchParams(location.hash.slice(1));
if (code && /^[a-z0-9]{16,64}$/.test(handover.get('k') || '')) {
  sessionStorage.setItem('koltuk', handover.get('k'));
  if (handover.has('n')) stored('watch.name', handover.get('n').slice(0, 24));
  history.replaceState(null, '', location.pathname);
} else handover.delete('k');
let ws, me = '', people = [], locked = false, media = null, ice = [], publicUrl = '', clockOffset = 0, bestRtt = Infinity;
let shownSid = '';
let player = null, lastCmd = 0, lastPlay = 0, lastSeek = 0, stalledMe = false, stallTimer, dragging = false, triedSince = 0;

/* ---------- giriş ---------- */
if (code) {
  $('homeTitle').textContent = 'Koltuğun hazır';
  $('homeText').textContent = 'Odaya gir, video sende de aynı anda oynasın.';
  $('enter').textContent = 'Odaya gir';
}
$('name').value = stored('watch.name');
$('door').onsubmit = e => {
  e.preventDefault();
  if (!code) { code = rand(10); history.replaceState(null, '', '/o/' + code); }
  stored('watch.name', $('name').value.trim());
  $('enter').disabled = true;
  $('homeError').textContent = '';
  connect();
};

function secretKey() {
  let k = sessionStorage.getItem('koltuk');
  if (!k) sessionStorage.setItem('koltuk', k = rand(32));
  return k;
}
const send = msg => { if (ws?.readyState === 1) ws.send(JSON.stringify(msg)); };
const signal = (to, data) => send({ t: 'signal', to, data });

const REFUSED = { full: 'Oda dolu.', locked: 'Oda kilitli. Odayı açan kişiden kilidi kaldırmasını iste.', kicked: 'Bu odadan çıkarıldın.', bad: 'Oda linki geçersiz.' };
let retry = 0;
function connect() {
  const sock = ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  let pinger;
  sock.onopen = () => {
    send({ t: 'join', room: code, key: secretKey(), name: $('name').value.trim() });
    const ping = () => send({ t: 'ping', c: performance.now() });
    bestRtt = Infinity;
    for (let i = 0; i < 5; i++) setTimeout(ping, i * 200);
    pinger = setInterval(ping, 10_000);
  };
  sock.onmessage = e => onMessage(JSON.parse(e.data));
  sock.onclose = e => {
    clearInterval(pinger);
    if (sock !== ws || sock.refused) return;
    if (e.code === 4001) return leaveRoom(inApp ? 'Oda tarayıcında açıldı. Bu pencereyi kapatabilirsin.' : 'Bu oda başka bir sekmede açıldı.');
    if (e.code === 4003) return leaveRoom(REFUSED.kicked);
    if (me) hint('Sunucu bağlantısı koptu, yeniden bağlanılıyor…');
    else $('homeError').textContent = 'Sunucuya ulaşılamıyor, tekrar deneniyor…';
    setTimeout(connect, Math.min(8000, 500 * 2 ** retry++));
  };
}
function leaveRoom(why) {
  applyMedia(null); stopLocal(); setFace(false, false);
  for (const id of [...ins.keys()]) closeIn(id);
  $('room').hidden = true; $('home').hidden = false;
  $('enter').disabled = false; $('homeError').textContent = why;
}

function onMessage(m) {
  switch (m.t) {
    case 'pong': {
      const now = performance.now(), rtt = now - m.c;
      if (rtt <= bestRtt) { bestRtt = rtt; clockOffset = m.s + rtt / 2 - now; }
      break;
    }
    case 'refused':
      ws.refused = true; ws.close();
      leaveRoom(REFUSED[m.why] || 'Odaya girilemedi.');
      break;
    case 'welcome':
      retry = 0;
      me = m.id; ice = m.ice; publicUrl = m.publicUrl;
      if (bestRtt === Infinity) clockOffset = m.now - performance.now();
      $('home').hidden = true; $('room').hidden = false;
      hint('');
      $('lines').replaceChildren(); m.chat.forEach(addLine);
      send({ t: 'face', face: face.stream ? face.info : null });
      break;
    case 'public': publicUrl = m.url; showInvite(); break;
    case 'people': people = m.people; locked = m.locked; showPeople(); break;
    case 'media':
      // Yayıncı sayfayı yenilediyse eski yayın artık yok.
      if (m.media && !isSync(m.media) && m.media.by === me && !local) { send({ t: 'stop' }); m.media = null; }
      applyMedia(m.media);
      break;
    case 'chat': addLine(m, true); break;
    case 'react': floatReaction(m.which); break;
    case 'signal': onSignal(m.from, m.data).catch(err => console.warn('sinyal', err)); break;
  }
}

/* ---------- oda arayüzü ---------- */
const notice = text => { $('notice').textContent = text; $('notice').hidden = !text; };
const hint = text => { if ($('hint').textContent !== text) $('hint').textContent = text; };
const nameOf = id => people.find(p => p.id === id)?.name || (id === me ? 'Sen' : 'Misafir');
// iPadOS presents itself as a Mac; its touch points give it away.
const onPhone = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
const hasRelay = () => ice.some(s => [s.urls].flat().some(u => /^turns?:/i.test(String(u))));
/* When no direct link forms between two devices (often mobile data), say why and what helps.
   There is no relay of ours: only the room's owner can add their own (TURN) in the app's window. */
const noLink = who => hasRelay()
  ? `${who} bağlanılamadı, tekrar deneniyor… Aktarma (TURN) sunucusunun adresini ve parolasını kontrol edin.`
  : onPhone
    ? `${who} bağlanılamadı: mobil internet çoğu zaman doğrudan bağlantıya izin vermez. Odayı açan bilgisayarla aynı Wi-Fi'ye bağlan. Olmazsa odayı açan kişi uygulamanın penceresinden kendi aktarma (TURN) sunucusunu girebilir.`
    : `${who} bağlanılamadı: aradaki ağ doğrudan bağlantıya izin vermiyor. Aynı Wi-Fi'ye ya da başka bir internete geçmeyi deneyin. Olmazsa odayı açan kişi uygulamanın penceresinden kendi aktarma (TURN) sunucusunu girebilir.`;
const isLocalHost = ['localhost', '127.0.0.1'].includes(location.hostname);
const inviteUrl = () => {
  const base = publicUrl || (isLocalHost ? '' : location.origin);
  return base && base.replace(/\/$/, '') + '/o/' + code;
};

function showInvite() {
  const url = inviteUrl();
  $('copy').disabled = !url;
  $('whats').toggleAttribute('aria-disabled', !url);
  if (url) $('whats').href = 'https://wa.me/?text=' + encodeURIComponent('Gel birlikte izleyelim: ' + url);
  else $('whats').removeAttribute('href');
  $('inviteState').textContent = url ? 'Telefonun kamerasıyla okut ya da linki gönder.' : 'İnternet adresi hazırlanıyor, birkaç dakika sürebilir. Hazır olunca link ve karekod burada çıkar.';
  $('qr').hidden = !publicUrl;
  if (publicUrl) $('qr').src = '/qr/' + code + '?' + encodeURIComponent(publicUrl);
}
function showPeople() {
  $('peopleButton').textContent = people.length < 2 ? 'Yalnızsın' : `${people.length} kişi`;
  const owner = people[0]?.id === me;
  $('lock').hidden = !owner;
  $('lock').textContent = locked ? 'Kilidi aç' : 'Odayı kilitle';
  $('peopleList').replaceChildren(...people.map(p => {
    const li = document.createElement('li'), who = document.createElement('span');
    who.textContent = (p.name || 'Misafir') + (p.id === me ? ' (sen)' : '') + (p.owner ? ', oda sahibi' : '');
    li.append(who);
    if (owner && p.id !== me) {
      const b = document.createElement('button');
      b.textContent = 'Çıkar'; b.onclick = () => send({ t: 'kick', id: p.id });
      li.append(b);
    }
    return li;
  }));
  const ids = new Set(people.map(p => p.id));
  for (const k of outs.keys()) if (!ids.has(k.split(':')[1])) closeOut(k);
  showInvite(); syncFaces();
}
$('lock').onclick = () => send({ t: 'lock', on: !locked });
$('copy').onclick = async () => {
  try { await navigator.clipboard.writeText(inviteUrl()); $('copy').textContent = 'Kopyalandı'; }
  catch { prompt('Linki kopyala:', inviteUrl()); }
  await sleep(1800);
  $('copy').textContent = 'Linki kopyala';
};

// Yan panel: davet + kişiler ya da sohbet
function togglePanel(which) {
  const show = $(which).hidden;
  $('invite').hidden = $('chat').hidden = true;
  $(which).hidden = !show;
  $('side').hidden = !show;
  if (which === 'chat' && show) { $('chatButton').textContent = 'Sohbet'; $('chatButton').classList.remove('new'); $('lines').scrollTop = 1e9; $('say').focus(); }
}
$('peopleButton').onclick = () => togglePanel('invite');
$('inviteButton').onclick = () => togglePanel('invite');
$('chatButton').onclick = () => togglePanel('chat');
function addLine(m, live) {
  const p = document.createElement('p'), b = document.createElement('b');
  b.textContent = m.name || 'Misafir';
  p.append(b, ' ' + m.text);
  $('lines').append(p); $('lines').scrollTop = 1e9;
  if (live && m.from !== me && $('chat').hidden) {
    $('chatButton').textContent = 'Yeni mesaj'; $('chatButton').classList.add('new');
    toast(`${m.name || 'Misafir'}: ${m.text}`);
  }
}
let toastTimer;
function toast(text) {
  $('toast').textContent = text; $('toast').hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, 4000);
}
$('sayForm').onsubmit = e => {
  e.preventDefault();
  const text = $('say').value.trim();
  if (text) send({ t: 'chat', text });
  $('say').value = '';
};
const REACTIONS = { kalp: '❤️', gul: '😂', sasir: '😮', agla: '😢', alkis: '👏' };
for (const [which, face] of Object.entries(REACTIONS)) {
  const b = document.createElement('button');
  b.type = 'button'; b.textContent = face; b.setAttribute('aria-label', 'Tepki: ' + which);
  b.onclick = () => send({ t: 'react', which });
  $('reactions').append(b);
}
function floatReaction(which) {
  if (!Object.hasOwn(REACTIONS, which) || document.hidden) return;
  const s = document.createElement('span');
  s.className = 'float'; s.textContent = REACTIONS[which]; s.style.left = 10 + Math.random() * 70 + '%';
  $('stage').append(s); setTimeout(() => s.remove(), 2600);
}

const canShare = !!navigator.mediaDevices?.getDisplayMedia;
if (!canShare) {
  $('shareScreen').disabled = true;
  $('screenHelp').textContent = 'Telefon tarayıcıları ekran paylaşamıyor. Paylaşan kişi bilgisayardan girsin, sen buradan izleyebilirsin.';
}

/* ---------- uygulama penceresi ---------- */
// The app's window has no tabs, so a single tab with its sound is shared from the browser.
const browserLink = () => {
  const q = new URLSearchParams({ k: secretKey(), n: $('name').value.trim() });
  return `${location.origin}/o/${code}#${q}`;
};
if (inApp) {
  $('screenHelp').innerHTML = 'Bir pencereyi ya da ekranının tamamını paylaşabilirsin. Sesin de gitmesi için açılan pencerede <b>Sistem sesiyle paylaş</b>ı aç. Sadece bir sekmeyi sesiyle paylaşmak için odayı <a id="toBrowserHelp" href="#" target="_blank">tarayıcıda aç</a>.';
  $('toBrowser').hidden = false;
  for (const a of [$('toBrowser'), $('toBrowserHelp')]) a.onclick = () => { a.href = browserLink(); };
  // The video fills the window; the window fills the screen.
  document.addEventListener('fullscreenchange', () => {
    window.__TAURI_INTERNALS__.invoke('plugin:window|set_fullscreen', { label: 'room', value: !!document.fullscreenElement }).catch(() => {});
  });
}

function applyMedia(next) {
  media = next;
  const sid = next?.sid || '';
  if (sid !== shownSid) {
    shownSid = sid;
    clearStage();
    if (next) mount(next);
  }
  $('pick').hidden = !!next;
  for (const el of document.querySelectorAll('.onair')) el.hidden = !next;
  if (isSync(next)) syncTick();
  else if (next) showPaused();
}

function clearStage() {
  closeIn('show'); clearTimeout(wantTimer);
  const keepLocal = local && media?.by === me && !isSync(media) && (!local.sid || local.sid === media.sid);
  if (!keepLocal) stopLocal();
  player?.destroy(); player = null;
  stalledMe = false; clearTimeout(stallTimer);
  const v = $('video');
  if (!local) { v.pause(); v.srcObject = null; v.removeAttribute('src'); v.load(); }
  v.hidden = true; v.controls = false; $('yt').hidden = true; $('tap').hidden = true;
  $('stats').textContent = ''; notice(''); hint('');
}

function mount(m) {
  const sync = isSync(m), mine = !sync && m.by === me, screen = mine && m.kind === 'screen';
  $('play').hidden = !sync && !screen;
  for (const id of ['seek', 'clock']) $(id).hidden = !sync;
  $('bufBox').hidden = sync || mine;
  $('qualBox').hidden = !mine;
  $('volBox').hidden = mine;
  $('stop').hidden = !sync && !mine;
  $('stats').hidden = sync;
  $('swap').hidden = $('soundBox').hidden = !screen;
  $('pip').hidden = !document.pictureInPictureEnabled || mine || m.kind === 'yt';
  if (sync) mountPlayer(m);
  else if (mine) mountMine();
  else { notice('Görüntü bekleniyor…'); want(); }
  keepAwake();
}
// Ekran paylaşımında "playing", yayının duraklatılıp duraklatılmadığını taşır.
function showPaused() {
  if (media.by === me) {
    if (local?.kind === 'screen') {
      $('play').textContent = media.playing ? 'Duraklat' : 'Devam et';
      for (const t of local.stream.getTracks()) t.enabled = media.playing && (t.kind === 'video' || $('sound').checked);
    }
    if (!media.playing) notice('Yayın duraklatıldı, karşı taraf görmüyor.');
    else if (/duraklatıldı/.test($('notice').textContent)) notice('');
  } else if (!media.playing) notice('Yayın kısa bir süre duraklatıldı.');
  else if (/duraklatıldı/.test($('notice').textContent)) notice('');
}

$('stop').onclick = () => send({ t: 'stop' });
const toggleFull = () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else if ($('room').requestFullscreen) $('room').requestFullscreen().catch(() => {});
  else $('video').webkitEnterFullscreen?.();
};
$('full').onclick = toggleFull;
$('pip').onclick = () => {
  if (document.pictureInPictureElement) document.exitPictureInPicture();
  else $('video').requestPictureInPicture?.().catch(() => {});
};
let idleTimer;
for (const ev of ['pointermove', 'pointerdown', 'keydown']) addEventListener(ev, () => {
  $('room').classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => $('room').classList.add('idle'), 2500);
});
addEventListener('keydown', e => {
  if ($('room').hidden || !media || e.ctrlKey || e.metaKey || e.altKey || e.target.closest('input,select,button,a')) return;
  if (e.key === ' ' || e.key === 'k') { if (!$('play').hidden) { e.preventDefault(); $('play').click(); } }
  else if (e.key === 'f') toggleFull();
  else if (e.key === 'm' && !$('volBox').hidden) { $('vol').value = $('vol').value === '0' ? 100 : 0; $('vol').oninput(); }
});
$('vol').oninput = () => {
  const v = $('vol').value / 100;
  $('video').volume = v; $('video').muted = v === 0;
  player?.volume(v);
};

let lock;
async function keepAwake() {
  if (!media || document.hidden || (lock && !lock.released)) return;
  try { lock = await navigator.wakeLock?.request('screen'); } catch { /* pil tasarrufu izin vermeyebilir */ }
}
document.addEventListener('visibilitychange', keepAwake);

/* ---------- kalite ---------- */
const QUALITY = {
  '720p30': { h: 720, fps: 30, kbps: 3500 },
  '720p60': { h: 720, fps: 60, kbps: 6000 },
  '1080p30': { h: 1080, fps: 30, kbps: 8000 },
  '1080p60': { h: 1080, fps: 60, kbps: 14000 },
  '1440p60': { h: 1440, fps: 60, kbps: 22000 },
  '2160p60': { h: 2160, fps: 60, kbps: 40000 },
};
// "Otomatik" en yüksekten başlar, bilgisayar yetişemezse bir basamak iner.
const LADDER = ['1440p60', '1080p60', '1080p30', '720p30'];
let step = 0;
const quality = () => QUALITY[$('quality').value] || QUALITY[LADDER[step]];

// En iyi sıkıştırandan başlayarak: aynı internetle AV1 belirgin biçimde daha net görüntü verir.
const CODECS = ['AV1', 'H265', 'VP9', 'H264'];
async function hardware(what, h, fps, kbps) {
  const ok = await Promise.all(CODECS.map(async c => {
    try {
      const r = await navigator.mediaCapabilities[what]({ type: 'webrtc', video: { contentType: 'video/' + c + (c === 'H264' ? ';level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640034' : ''), width: Math.round(h * 16 / 9), height: h, bitrate: kbps * 1000, framerate: fps } });
      return r.supported && r.powerEfficient;
    } catch { return false; }
  }));
  return CODECS.filter((_, i) => ok[i]);
}
let encoders, decoders;
const hwEncoders = () => encoders ??= hardware('encodingInfo', 1080, 60, 14000).then(list => {
  if (!list.length) step = Math.max(step, 2); // ekran kartı sıkıştıramıyorsa işlemciyi boğma
  return list;
});
const hwDecoders = () => decoders ??= hardware('decodingInfo', 1080, 60, 14000);

/* ---------- yayın bağlantıları ----------
   İki kanal var: "show" (ekran ya da dosya) ve "face" (mikrofon ve kamera).
   İzleyen "want" gönderir, yayınlayan teklif eder. */
let local = null;           // { stream, kind, sid, url }
const outs = new Map();     // "kanal:izleyen" -> { pc, n, queue, caps }
const ins = new Map();      // "show" ya da "face:kişi" -> { pc, n, queue, jitter, freezes, sid }
const newPc = () => new RTCPeerConnection({ iceServers: ice, bundlePolicy: 'max-bundle' });

const capture = () => navigator.mediaDevices.getDisplayMedia({
  video: { displaySurface: 'browser', height: { max: Math.max(1080, quality().h) }, frameRate: { ideal: quality().fps, max: 60 } },
  // Konuşma için ayarlanmış filtreler film sesini bozar, hepsi kapalı.
  // restrictOwnAudio: uygulamada bilgisayar sesi alınırken odadakilerin sesi geri gitmesin.
  audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2, sampleRate: 48000, suppressLocalAudioPlayback: false, restrictOwnAudio: inApp },
  // Tarayıcıda sekme sesi yeter; tüm bilgisayar sesi alınırsa görüntülü konuşmadaki kişi kendi
  // sesini duyar. Uygulamanın penceresinde sekme yok, ses ancak bilgisayar sesinden gelir.
  systemAudio: inApp ? 'include' : 'exclude', surfaceSwitching: 'include', selfBrowserSurface: 'exclude',
});
$('shareScreen').onclick = $('swap').onclick = async () => {
  try { startLocal(await capture(), 'screen'); }
  catch (err) { if (err.name !== 'NotAllowedError') hint('Ekran paylaşımı açılamadı: ' + err.message); }
};
$('sound').onchange = () => { if (media) showPaused(); };

$('pickFile').onclick = () => $('file').click();
$('file').onchange = async () => {
  const file = $('file').files[0];
  $('file').value = '';
  if (!file) return;
  const v = $('video');
  if (!v.captureStream) return hint('Dosya paylaşmak için Chrome ya da Edge kullan.');
  const url = URL.createObjectURL(file);
  v.srcObject = null; v.src = url; v.muted = false; v.volume = $('vol').value / 100;
  try {
    await new Promise((ok, no) => { v.onloadeddata = ok; v.onerror = no; });
    if (!v.videoWidth) throw 0;
  } catch {
    URL.revokeObjectURL(url); v.removeAttribute('src'); v.load();
    return hint('Tarayıcı bu dosyayı açamadı. mp4 (H.264) ya da webm dene.');
  } finally { v.onloadeddata = v.onerror = null; }
  startLocal(v.captureStream(), 'file', url);
};

function startLocal(stream, kind, url = '') {
  stopLocal();
  hint(''); step = 0; encoders = undefined;
  local = { stream, kind, url, sid: '' };
  const track = stream.getVideoTracks()[0];
  if (track) {
    track.contentHint = 'motion';   // "metin" değil "film" gibi sıkıştır
    if (kind === 'screen') track.onended = () => { if (local?.stream === stream) send({ t: 'stop' }); };
  }
  send({ t: 'start', kind });
}
function stopLocal() {
  if (!local) return;
  for (const k of [...outs.keys()]) if (k.startsWith('show:')) closeOut(k);
  if (local.kind === 'screen') local.stream.getTracks().forEach(t => t.stop());
  if (local.url) { const v = $('video'); v.pause(); v.removeAttribute('src'); v.load(); URL.revokeObjectURL(local.url); }
  local = null;
}
function mountMine() {
  if (!local) return;
  local.sid = media.sid;
  const v = $('video');
  v.hidden = false;
  if (local.kind === 'screen') {
    v.srcObject = local.stream; v.muted = true;
    v.play().catch(() => {});
    $('soundBox').hidden = !local.stream.getAudioTracks().length;
    const surface = local.stream.getVideoTracks()[0]?.getSettings().displaySurface;
    if (!local.stream.getAudioTracks().length) {
      hint(surface && surface !== 'browser'
        ? 'Şu an ses gitmiyor. "Kaynağı değiştir"e bas ve "Sekme" bölümünden videonun sekmesini seç.'
        : 'Şu an ses gitmiyor. "Kaynağı değiştir"e bas ve "Sekme sesini de paylaş" seçeneğini aç.');
    } else hint(inApp ? 'En net görüntü için videoyu kendi penceresinde tam ekran yap.' : 'En net görüntü için videoyu kendi sekmesinde tam ekran yap.');
  } else {
    v.controls = true;
    v.play().catch(() => {});
    hint('Bu sekme açık kalsın. Videoyu buradan oynat, durdur, ileri sar; karşı taraf aynısını görür.');
  }
}

async function serve(viewer, ch, caps) {
  const stream = ch === 'show' ? local?.stream : face.stream;
  if (!stream) return;
  const key = ch + ':' + viewer;
  closeOut(key);
  const pc = newPc(), o = { pc, ch, n: rand(8), queue: [], caps };
  outs.set(key, o);
  pc.onicecandidate = e => { if (e.candidate) signal(viewer, { ch, n: o.n, ice: e.candidate, to: 'in' }); };
  pc.onconnectionstatechange = () => {
    if (outs.get(key) !== o) return;
    if (pc.connectionState === 'failed') hint(noLink(`${nameOf(viewer)} kişisine görüntü gidemiyor;`).replace('; bağlanılamadı', ''));
    else if (pc.connectionState === 'connected' && $('hint').textContent.includes(nameOf(viewer) + ' kişisine')) hint('');
  };
  for (const track of stream.getTracks()) pc.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
  if (ch === 'show') {
    const mine = await hwEncoders(), first = CODECS.find(c => mine.includes(c) && caps.dec?.includes(c)) || 'H264';
    if (outs.get(key) !== o) return;
    const all = RTCRtpReceiver.getCapabilities?.('video')?.codecs || [];
    const rank = c => (c.mimeType.toUpperCase() === 'VIDEO/' + first ? 0 : c.mimeType.toUpperCase() === 'VIDEO/H264' ? 1 : 2) - (/profile-level-id=64/.test(c.sdpFmtpLine) ? 0.5 : 0);
    const vt = pc.getTransceivers().find(t => t.sender.track?.kind === 'video');
    try { vt?.setCodecPreferences([...all].sort((a, b) => rank(a) - rank(b))); } catch (e) { console.warn('codec', e); }
  }
  await pc.setLocalDescription(await pc.createOffer());
  signal(viewer, { ch, n: o.n, sid: ch === 'show' ? media?.sid : face.info?.sid, offer: pc.localDescription });
}
function closeOut(key) { outs.get(key)?.pc.close(); outs.delete(key); }

async function tune(o) {
  const q = quality();
  for (const s of o.pc.getSenders()) {
    if (!s.track) continue;
    const p = s.getParameters();
    if (!p.encodings?.length) continue;
    const film = o.ch === 'show';
    if (s.track.kind === 'video') {
      const set = s.track.getSettings(), have = Math.min(set.height || q.h, set.width || Infinity);
      // Karşı ekranın gösterebileceğinden fazlasını yollama: aynı veri daha net kareye gider.
      const wanted = film ? Math.min(q.h, Math.max(720, o.caps.px || q.h)) : 360;
      Object.assign(p.encodings[0], { maxBitrate: film ? q.kbps * 1000 : 500_000, maxFramerate: film ? q.fps : 24, scaleResolutionDownBy: Math.max(1, have / wanted), priority: film ? 'high' : 'low', networkPriority: film ? 'high' : 'low' });
      p.degradationPreference = 'maintain-framerate'; // internet daralırsa kare değil çözünürlük düşsün
    } else {
      Object.assign(p.encodings[0], { maxBitrate: film ? 256_000 : 40_000, priority: 'high', networkPriority: 'high' });
    }
    await s.setParameters(p).catch(e => console.warn('ayar', e));
  }
}
async function retune() {
  const track = local?.stream.getVideoTracks()[0], q = quality();
  if (local?.kind === 'screen') await track?.applyConstraints({ height: { max: q.h }, frameRate: { ideal: q.fps, max: 60 } }).catch(() => {});
  for (const o of outs.values()) if (o.ch === 'show') tune(o);
}
$('quality').onchange = () => { step = 0; retune(); };

// Bir ses/görüntü biçiminin fmtp satırına seçenek ekler.
function addFmtp(sdp, codecRe, extra) {
  const pts = [...sdp.matchAll(/^a=rtpmap:(\d+) ([\w-]+)\//gm)].filter(x => codecRe.test(x[2])).map(x => x[1]);
  for (const pt of pts) {
    const line = new RegExp(`^a=fmtp:${pt} .*$`, 'm');
    sdp = line.test(sdp)
      ? sdp.replace(line, l => l + ';' + extra)
      : sdp.replace(new RegExp(`^(a=rtpmap:${pt} .*)$`, 'm'), (_, l) => `${l}\r\na=fmtp:${pt} ${extra}`);
  }
  return sdp;
}
// Tarayıcı normalde 0,3 Mbps ile başlayıp yavaş yavaş açılır; son ölçülen hıza yakın başlat.
function startKbps() {
  const last = Number(stored('watch.kbps'));
  return Math.round(Math.min(quality().kbps, last ? Math.min(12000, Math.max(1500, last * 0.8)) : 5000));
}

/* ---------- izleme ---------- */
let wantTimer;
async function want() {
  clearTimeout(wantTimer);
  if (!media || isSync(media) || media.by === me) return;
  const sid = media.sid, dec = await hwDecoders();
  if (media?.sid !== sid) return;
  signal(media.by, { want: 'show', caps: { dec, px: Math.round(Math.min(screen.width, screen.height) * devicePixelRatio) } });
  wantTimer = setTimeout(() => {
    if (ins.get('show')?.pc.connectionState === 'connected') return;
    notice(noLink('Yayına'));
    want();
  }, 12_000);
}
function closeIn(key) { ins.get(key)?.pc.close(); ins.delete(key); }

async function onSignal(from, d) {
  if (d.want === 'show' || d.want === 'face') return serve(from, d.want, d.caps || {});
  if (d.ch !== 'show' && d.ch !== 'face') return;
  if (d.offer) return accept(from, d);
  const inKey = d.ch === 'show' ? 'show' : 'face:' + from;
  if (d.answer) {
    const o = outs.get(d.ch + ':' + from);
    if (o?.n !== d.n) return;
    const plain = d.answer.sdp;
    try {
      if (d.ch !== 'show') throw 0;
      await o.pc.setRemoteDescription({ type: 'answer', sdp: addFmtp(plain, /^(H264|H265|VP8|VP9|AV1)$/, `x-google-start-bitrate=${startKbps()}`) });
    } catch { await o.pc.setRemoteDescription({ type: 'answer', sdp: plain }); }
    for (const c of o.queue.splice(0)) await o.pc.addIceCandidate(c);
    return tune(o);
  }
  if (d.ice) {
    const p = d.to === 'in' ? ins.get(inKey) : outs.get(d.ch + ':' + from);
    if (p?.n !== d.n) return;
    if (p.pc.remoteDescription) await p.pc.addIceCandidate(d.ice);
    else p.queue.push(d.ice);
  }
}

async function accept(from, d) {
  const show = d.ch === 'show', key = show ? 'show' : 'face:' + from;
  if (show ? media?.by !== from || media.sid !== d.sid : people.find(p => p.id === from)?.face?.sid !== d.sid) return;
  ins.get(key)?.pc.close();
  const pc = newPc();
  const inc = { pc, n: d.n, queue: [], jitter: 1000, freezes: 0, sid: d.sid };
  ins.set(key, inc);
  const stream = new MediaStream();
  pc.onicecandidate = e => { if (e.candidate) signal(from, { ch: d.ch, n: d.n, ice: e.candidate, to: 'out' }); };
  pc.ontrack = e => {
    stream.addTrack(e.track);
    if (!show) return attachFace(from, stream);
    setBuffer();
    const v = $('video');
    v.hidden = false; v.controls = false;
    if (v.srcObject !== stream) v.srcObject = stream;
    v.volume = $('vol').value / 100; v.muted = $('vol').value === '0';
    v.play().then(() => { $('tap').hidden = true; }, err => { if (err.name === 'NotAllowedError') $('tap').hidden = false; });
  };
  let lost;
  const again = () => {
    if (ins.get(key) !== inc) return;
    if (show) { notice('Bağlantı koptu, yeniden kuruluyor…'); want(); }
    else { closeIn(key); syncFaces(); }
  };
  pc.onconnectionstatechange = () => {
    if (ins.get(key) !== inc) return;
    clearTimeout(lost);
    if (pc.connectionState === 'connected' && show) { notice(''); clearTimeout(wantTimer); showPaused(); }
    if (pc.connectionState === 'failed') again();
    if (pc.connectionState === 'disconnected') lost = setTimeout(again, 4000);
  };
  await pc.setRemoteDescription(d.offer);
  for (const c of inc.queue.splice(0)) await pc.addIceCandidate(c);
  const answer = await pc.createAnswer();
  try {
    if (!show) throw 0;
    await pc.setLocalDescription({ type: 'answer', sdp: addFmtp(answer.sdp, /^opus$/i, 'stereo=1;sprop-stereo=1;maxaveragebitrate=256000') });
  } catch { await pc.setLocalDescription(answer); }
  signal(from, { ch: d.ch, n: d.n, answer: pc.localDescription });
}
$('tap').onclick = () => { $('tap').hidden = true; if (player) player.play(); else $('video').play().catch(() => {}); };

// Akıcılığın sırrı: görüntü biraz geç oynar, internetteki dalgalanma bu payın içinde erir.
function setBuffer() {
  const inc = ins.get('show');
  if (!inc) return;
  const ms = $('buffer').value === 'auto' ? inc.jitter : Number($('buffer').value);
  for (const r of inc.pc.getReceivers()) {
    try {
      if ('jitterBufferTarget' in r) r.jitterBufferTarget = ms;
      else if ('playoutDelayHint' in r) r.playoutDelayHint = ms / 1000;
    } catch (e) { console.warn('tampon', e); }
  }
}
$('buffer').onchange = setBuffer;

/* ---------- mikrofon ve kamera ---------- */
const face = { stream: null, info: null };
async function setFace(mic, cam) {
  let stream = null;
  if (mic || cam) {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: mic && { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: cam && { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24 }, facingMode: 'user' },
      });
    } catch (e) {
      return hint(e.name === 'NotAllowedError' ? 'Tarayıcı izin vermedi. Adres çubuğundaki simgeden mikrofon ya da kamera iznini aç.' : 'Mikrofon ya da kamera açılamadı.');
    }
  }
  const old = face.stream;
  for (const k of [...outs.keys()]) if (k.startsWith('face:')) closeOut(k);
  face.stream = stream;
  face.info = stream && { sid: rand(12), mic, cam };
  old?.getTracks().forEach(t => t.stop());
  $('mic').textContent = mic ? 'Mikrofonu kapat' : 'Mikrofon'; $('mic').classList.toggle('on', mic);
  $('cam').textContent = cam ? 'Kamerayı kapat' : 'Kamera'; $('cam').classList.toggle('on', cam);
  send({ t: 'face', face: face.info });
}
$('mic').onclick = () => setFace(!face.info?.mic, !!face.info?.cam);
$('cam').onclick = () => setFace(!!face.info?.mic, !face.info?.cam);
if (!navigator.mediaDevices?.getUserMedia) $('mic').hidden = $('cam').hidden = true;

function syncFaces() {
  const live = new Map(people.filter(p => p.face).map(p => [p.id, p]));
  for (const key of [...ins.keys()]) {
    if (key.startsWith('face:') && live.get(key.slice(5))?.face.sid !== ins.get(key).sid) closeIn(key);
  }
  for (const tile of [...$('faces').children]) if (!live.has(tile.dataset.id)) tile.remove();
  for (const [id, p] of live) {
    let tile = [...$('faces').children].find(t => t.dataset.id === id);
    if (!tile) {
      tile = document.createElement('figure'); tile.dataset.id = id;
      const v = document.createElement('video'); v.playsInline = true; v.autoplay = true; v.muted = id === me;
      tile.append(v, document.createElement('figcaption')); $('faces').append(tile);
    }
    tile.classList.toggle('voice', !p.face.cam);
    tile.lastChild.textContent = nameOf(id) + (p.face.mic ? '' : ', sessiz');
    if (id === me) { if (tile.firstChild.srcObject !== face.stream) tile.firstChild.srcObject = face.stream; }
    else if (!ins.has('face:' + id) && tile.dataset.asked !== p.face.sid + (tile.dataset.tries || '')) {
      tile.dataset.asked = p.face.sid + (tile.dataset.tries || '');
      signal(id, { want: 'face' });
      setTimeout(() => {
        if (tile.isConnected && ins.get('face:' + id)?.pc.connectionState !== 'connected') {
          closeIn('face:' + id); tile.dataset.tries = Date.now(); syncFaces();
          hint(noLink(`${nameOf(id)} kişisinin kamerasına`));
        }
      }, 10_000);
    }
  }
}
function attachFace(id, stream) {
  const v = [...$('faces').children].find(t => t.dataset.id === id)?.firstChild;
  if (!v) return;
  if (v.srcObject !== stream) v.srcObject = stream;
  v.play().catch(() => {});
}

/* ---------- canlı ölçüm ---------- */
const num = (x, d = 1) => x.toLocaleString('tr-TR', { maximumFractionDigits: d });
async function measure() {
  if (!media || isSync(media)) return;
  const mine = media.by === me;
  const pc = mine ? [...outs.values()].find(o => o.ch === 'show' && o.pc.connectionState === 'connected')?.pc : ins.get('show')?.pc;
  if (!pc) { if (mine) $('stats').textContent = 'Yayındasın, izleyen bekleniyor'; return; }
  let s, src, avail, sound; const codecs = {};
  (await pc.getStats()).forEach(r => {
    if (r.type === 'codec') codecs[r.id] = r.mimeType.split('/')[1];
    if (r.type === 'candidate-pair' && r.nominated) avail = r.availableOutgoingBitrate;
    if (r.type === 'inbound-rtp' && r.kind === 'audio') sound = r;
    if (r.kind !== 'video') return;
    if (r.type === (mine ? 'outbound-rtp' : 'inbound-rtp')) s = r;
    if (r.type === 'media-source') src = r;
  });
  if (!s) return;
  const bytes = mine ? s.bytesSent : s.bytesReceived, last = pc.last;
  pc.last = { bytes, at: s.timestamp };
  if (!last) return;
  const mbps = Math.max(0, (bytes - last.bytes) * 8 / (s.timestamp - last.at) / 1000);
  $('stats').textContent = `${s.frameHeight || 0}p, ${num(s.framesPerSecond || 0, 0)} kare/sn, ${num(mbps)} Mbps${codecs[s.codecId] ? ', ' + codecs[s.codecId] : ''}`;
  if (mine) {
    if (avail > 1e6) stored('watch.kbps', String(Math.round(avail / 1000)));
    // İlk saniyelerde tarayıcı hızı ölçer; ancak kalıcı sorunda karar ver.
    const why = s.qualityLimitationReason;
    pc.slow = why === 'cpu' || (src?.framesPerSecond > 20 && s.framesPerSecond < src.framesPerSecond * 0.6) ? (pc.slow || 0) + 1 : 0;
    pc.narrow = why === 'bandwidth' ? (pc.narrow || 0) + 1 : 0;
    if (pc.slow >= 4) {
      pc.slow = 0;
      if ($('quality').value === 'auto' && step < LADDER.length - 1) { step++; retune(); }
      else hint('Bilgisayar sıkıştırmaya yetişemiyor. Daha düşük bir kalite akıcılığı artırır.');
    } else if (pc.narrow === 10 && s.frameHeight < 720) hint('İnternetin yükleme hızı düşük, akıcı kalsın diye çözünürlük azaltıldı.');
  } else {
    const inc = ins.get('show');
    // Sabit sahnede kare gelmemesi donma değildir. Ses hep aktığı için gerçek kopmayı o gösterir (0,1 saniyelik dilimler).
    const f = sound ? Math.floor(((sound.concealedSamples || 0) - (sound.silentConcealedSamples || 0)) / 4800) : s.freezeCount || 0;
    // Tampon büyürken görüntü zaten bir an bekler; o bekleyişi yeni bir donma sayma.
    const now = performance.now();
    inc.calm ??= now + 8000;
    if (media.playing && now > inc.calm && f > inc.freezes && $('buffer').value === 'auto' && inc.jitter < 4000) { inc.jitter += 1000; inc.calm = now + 10_000; setBuffer(); }
    inc.freezes = f;
  }
}
setInterval(() => measure().catch(() => {}), 2000);

/* ---------- link ile eşzamanlı izleme ---------- */

function parseLink(text) {
  let u;
  try { u = new URL(text.trim()); } catch { return null; }
  const host = u.hostname.replace(/^(www|m|music)\./, '');
  let id = '';
  if (host === 'youtu.be') id = u.pathname.slice(1, 12);
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') id = u.searchParams.get('v') || u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{11})/)?.[1] || '';
  if (/^[\w-]{11}$/.test(id)) {
    const t = (u.searchParams.get('t') || '').match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
    return { kind: 'yt', src: id, time: t ? (t[1] | 0) * 3600 + (t[2] | 0) * 60 + (t[3] | 0) : 0 };
  }
  if (u.protocol === 'https:' && /\.(mp4|webm|m4v|mov|ogv|m3u8)$/i.test(u.pathname)) return { kind: 'url', src: u.href };
  return null;
}
$('linkForm').onsubmit = e => {
  e.preventDefault();
  const m = parseLink($('link').value);
  if (!m) return hint('Bu link doğrudan oynatılamıyor. Videoyu kendi sitesinde aç ve "Ekran paylaş" ile göster.');
  hint(''); $('link').value = '';
  send({ t: 'start', ...m });
};

const serverNow = () => performance.now() + clockOffset;
const shouldPlay = () => media.playing && (!media.hold || stalledMe);
const target = () => media.playing && !media.hold ? media.time + (serverNow() - media.at) / 1000 : media.time;
const control = change => send({ t: 'ctl', sid: media.sid, ...change });

const loadScript = src => new Promise((ok, no) => {
  const s = document.createElement('script');
  s.src = src; s.onload = ok; s.onerror = () => no(new Error('yüklenemedi'));
  document.head.append(s);
});
let ytApi;
const loadYt = () => ytApi ??= new Promise((ok, no) => {
  window.onYouTubeIframeAPIReady = ok;
  loadScript('https://www.youtube.com/iframe_api').catch(e => { ytApi = null; no(e); });
});

async function mountPlayer(m) {
  notice('Video yükleniyor…');
  triedSince = 0; lastSeek = 0;
  try {
    const p = m.kind === 'yt' ? await makeYt(m) : await makeHtml(m);
    if (media?.sid !== m.sid) return p.destroy();
    player = p;
    p.volume($('vol').value / 100);
    notice('');
    syncTick();
  } catch (e) {
    if (media?.sid === m.sid) notice(e.message || 'Video açılamadı.');
  }
}

async function makeYt(m) {
  await loadYt();
  const box = document.createElement('div');
  $('yt').replaceChildren(box); $('yt').hidden = false;
  const S = { ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3 };
  const p = await new Promise((ok, no) => {
    const y = new YT.Player(box, {
      width: '100%', height: '100%', videoId: m.src,
      playerVars: { autoplay: 0, controls: 0, disablekb: 1, playsinline: 1, rel: 0, start: Math.floor(target()), origin: location.origin },
      events: {
        onReady: () => ok(y),
        onError: e => {
          const msg = e.data === 101 || e.data === 150
            ? 'Bu videonun sahibi başka sitede oynatmaya izin vermemiş. Bitir ve ekran paylaşımını kullan.'
            : 'YouTube bu videoyu açamadı.';
          no(new Error(msg)); if (media?.sid === m.sid) notice(msg);
        },
        onStateChange: e => {
          if (media?.sid !== m.sid || !player) return;
          stall(e.data === S.BUFFERING);
          // Videonun üstüne dokunup durdurma/başlatma da herkese yansısın.
          if (document.hidden || performance.now() - lastCmd < 1200) return;
          if (e.data === S.PAUSED && shouldPlay() && y.getCurrentTime() < y.getDuration() - 1) control({ playing: false });
          if (e.data === S.PLAYING && !media.playing) control({ playing: true });
        },
      },
    });
  });
  return {
    yt: true,
    play: () => p.playVideo(), pause: () => p.pauseVideo(), seek: t => p.seekTo(t, true),
    time: () => p.getCurrentTime() || 0, dur: () => p.getDuration() || 0,
    paused: () => ![S.PLAYING, S.BUFFERING].includes(p.getPlayerState()),
    rate: () => {}, volume: v => { p.setVolume(v * 100); if (v) p.unMute(); else p.mute(); },
    destroy: () => { p.destroy(); $('yt').replaceChildren(); },
  };
}

async function makeHtml(m) {
  const v = $('video');
  let hls;
  v.srcObject = null; v.hidden = false; v.preload = 'auto';
  const fail = 'Video açılamadı. Site dışarıdan oynatmayı engelliyor olabilir; bitir ve ekran paylaşımını kullan.';
  const loaded = new Promise((ok, no) => { v.onloadedmetadata = ok; v.onerror = () => no(new Error(fail)); });
  loaded.catch(() => {});
  if (/\.m3u8$/i.test(new URL(m.src).pathname) && !v.canPlayType('application/vnd.apple.mpegurl')) {
    if (!window.Hls) await loadScript('https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js');
    hls = new Hls({ maxBufferLength: 60 });
    hls.loadSource(m.src); hls.attachMedia(v);
    await Promise.race([loaded, new Promise((_, no) => hls.on(Hls.Events.ERROR, (_e, d) => { if (d.fatal) no(new Error(fail)); }))]);
  } else { v.src = m.src; await loaded; }
  v.onwaiting = () => stall(true);
  v.onplaying = v.oncanplay = () => stall(false);
  return {
    play: () => v.play().catch(err => { if (err.name === 'NotAllowedError') $('tap').hidden = false; }),
    pause: () => v.pause(), seek: t => { v.currentTime = t; },
    time: () => v.currentTime, dur: () => Number.isFinite(v.duration) ? v.duration : 0,
    paused: () => v.paused, rate: r => { if (v.playbackRate !== r) v.playbackRate = r; },
    volume: x => { v.volume = x; v.muted = x === 0; },
    destroy: () => { hls?.destroy(); v.onwaiting = v.onplaying = v.oncanplay = v.onloadedmetadata = v.onerror = null; v.playbackRate = 1; },
  };
}

// Birinin videosu yüklenirken takılırsa herkes kısa süre bekler, kimse geride kalmaz.
function stall(on) {
  clearTimeout(stallTimer);
  if (on) stallTimer = setTimeout(() => {
    if (!player || !isSync(media) || !media.playing || stalledMe) return;
    stalledMe = true; send({ t: 'stall', sid: media.sid, on: true });
  }, 500);
  else if (stalledMe) { stalledMe = false; send({ t: 'stall', sid: media?.sid, on: false }); }
}

const fmt = s => { s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0'); };

function syncTick() {
  if (!isSync(media)) return;
  $('play').textContent = media.playing ? 'Duraklat' : 'Oynat';
  if (!player) return;
  const now = performance.now(), dur = player.dur(), want = dur ? Math.min(target(), dur) : target();
  if (!dragging) { $('seek').value = dur ? want / dur * 1000 : 0; $('clock').textContent = dur ? `${fmt(want)} / ${fmt(dur)}` : fmt(want); }
  const ended = dur && want >= dur - 0.4;
  const go = shouldPlay() && !ended;
  if (go && player.paused()) {
    triedSince ||= now;
    if (now - lastPlay > 1500) { lastPlay = lastCmd = now; player.play(); }
    if (player.yt && now - triedSince > 5000) notice('Başlamadıysa videonun üstüne bir kez dokun.');
  } else {
    if (triedSince) { triedSince = 0; $('tap').hidden = true; notice(''); }
    if (!go && !player.paused()) { lastPlay = 0; lastCmd = now; player.pause(); }
  }
  if (media.hold) notice(stalledMe ? 'Videon yükleniyor…' : 'Karşı tarafın videosu yükleniyor, birlikte devam edeceksiniz…');
  else if (!triedSince && /yükleniyor/.test($('notice').textContent)) notice('');
  if (stalledMe) return;

  const drift = player.time() - want, off = Math.abs(drift);
  const seek = () => { if (now - lastSeek < 3000) return; lastSeek = lastCmd = now; player.seek(want); };
  if (!go) { player.rate(1); if (off > 0.4) seek(); }
  else if (off > (player.yt ? 0.7 : 0.4)) seek();
  else player.rate(off > 0.05 ? 1 - Math.max(-0.08, Math.min(0.08, drift * 0.4)) : 1); // fark edilmeden yetiş
}
setInterval(syncTick, 400);

$('play').onclick = () => { if (media) control(isSync(media) ? { playing: !media.playing, time: target() } : { playing: !media.playing }); };
$('seek').oninput = () => { dragging = true; if (player) $('clock').textContent = `${fmt($('seek').value / 1000 * player.dur())} / ${fmt(player.dur())}`; };
$('seek').onchange = () => { dragging = false; if (player?.dur()) { lastSeek = 0; control({ time: $('seek').value / 1000 * player.dur() }); } };
addEventListener('beforeunload', e => { if (local && outs.size) e.preventDefault(); });

// Opened from the app's window: straight back into the same seat.
if (handover.has('k')) $('door').requestSubmit();
