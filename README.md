# Catail Watch

Birlikte izlemek için küçük bir Windows uygulaması. Aç, oda kur, linki gönder: ekranın ya da bir video karşı tarafta akıcı
oynasın. Karşı tarafın hiçbir şey kurması gerekmez, linki tarayıcıda (telefonda da) açar.

- Ücretsiz ve açık kaynak (MIT). Hesap yok.
- Catail'in kedi temaları ve pati imleçleri; Catail-SS'in kedisini ve dilini kendiliğinden kullanır.

## Ne yapar

- Açılınca oda sunucusunu ve geçici internet adresini başlatır, seni doğrudan tarayıcıdaki oda sayfasına götürür.
- **Ekran paylaş**, **Link ile izle** (YouTube, mp4, m3u8; iki tarafta aynı anda oynar), **Bilgisayarımdaki video**.
- Mikrofon, kamera, sohbet, tepkiler, karekodla davet, oda kilidi, kişi çıkarma, duraklatma, küçük pencere, tam ekran.
- Kısayollar: Boşluk (oynat/duraklat), F (tam ekran), M (sessiz).
- Küçük durum penceresi: adres hazır mı, sayfayı aç, cloudflared'i kur, aktarma (TURN) sunucusu, odada biri varken kapatmadan önce sorar.

## Neden akıcı

- Görüntü 1-4 saniye geriden oynar; internetteki dalgalanma bu payın içinde erir.
- İki tarafın da donanımla çözebildiği en iyi biçim seçilir: AV1, H.265, VP9, yoksa H.264.
- 4K 60 kareye kadar. İnternet daralırsa kare sayısı değil çözünürlük düşer; bilgisayar yetişemezse kalite bir basamak iner.

## Ağ ve gizlilik

Stüdyonun öbür uygulamalarından farklı olarak Catail Watch'un işi internet üzerinden çalışmak; neyin nereye gittiği:

- Oda sunucusu bu bilgisayarda çalışır (`127.0.0.1:4780`). Dışarıdan erişim Cloudflare'in ücretsiz `cloudflared` tüneliyle olur;
  adres her açılışta değişir. Sayfa, oda bilgisi ve sohbet bu tünelden geçer.
- Ekran, dosya, ses ve kamera tarayıcıdan tarayıcıya şifreli gider (WebRTC); aktarma (TURN) sunucusu girilmedikçe sunucuya uğramaz.
  Doğrudan bağlantı için iki taraf birbirinin IP adresini öğrenir; adresler Google ve Cloudflare'in STUN sunucularıyla bulunur.
- Oda sayfasının yazı tipi Google Fonts'tan, YouTube oynatıcısı YouTube'dan, m3u8 oynatıcısı jsDelivr'dan yüklenir.
- `cloudflared` uygulamayla gelmez; yalnızca durum penceresinde **Kur**'a basılırsa Microsoft'un winget aracıyla kurulur.

## Sürüm çıkarmak

1. `package.json`, `src-tauri/Cargo.toml` ve `src-tauri/tauri.conf.json` içindeki sürümü yükselt, commit et, `vX.Y.Z` etiketini gönder.
2. GitHub Actions (`.github/workflows/release.yml`) testleri çalıştırır, kurulum dosyasını derler ve yayımlar. Organizasyondaki
   `TAURI_SIGNING_PRIVATE_KEY` secret'ı sayesinde kurulum dosyasının `.sig` dosyası da çıkar; Catail Launcher kurmadan önce onu doğrular.

## Geliştirme

```powershell
npm install
npm run tauri dev        # uygulamayı geliştirme modunda açar
npm test                 # pencere testleri (vitest) ve oda sayfasının denetimi
cd src-tauri
cargo test               # oda sunucusu testleri
cargo clippy --all-targets -- -D warnings
```

`npm run dev` durum penceresini tarayıcıda da açar; Tauri yokken komutlar `src/lib/devMocks.ts` ile örnek yanıt verir
(`?missing` cloudflared yokken, `?confirm` kapatma sorusunu gösterir). `CATAIL_WATCH_NO_ROOM=1` uygulamayı oda penceresini açmadan başlatır.

## Yapı

```
src/                  Durum penceresi (React + TypeScript), Catail'in teması, tr/en dil dosyaları
web/                  Misafirlerin tarayıcıda açtığı oda sayfası; uygulamanın içine gömülür ve oda sunucusundan sunulur
src-tauri/src/
  lib.rs              Uygulama: başlatma, pencere, oda sunucusu ve tünelin başlatılması
  commands.rs         Pencerenin çağırdığı komutlar
  server.rs           Oda sunucusu (sayfa, WebSocket, ortak video saati)
  tunnel.rs           cloudflared
  bridge.rs           Stüdyonun uygulamaları arasındaki yerel köprü (diğer depolarla aynı dosya)
```

## Lisans

MIT. Bkz. [LICENSE](LICENSE).
