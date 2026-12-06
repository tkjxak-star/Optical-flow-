# Interpolator FPS

Aplikasi Android untuk membuat gerakan video lebih halus. Aplikasi ini menyisipkan frame baru di antara frame asli
dengan **optical flow**, misalnya dari 30 fps menjadi 60 atau 120 fps, atau untuk membuat slow motion yang tetap mulus.
Semua diproses di HP, tanpa internet dan tanpa upload.

Alurnya mengikuti cara kerja editor video berbasis node:

```
Root (Project Settings) ── Video (layer) ── ☰ → Time Interpolation → Optical Flow X
```

## Fitur

| Bagian | Isi |
|---|---|
| **Halaman awal** | Daftar proyek (thumbnail, nama, tanggal, ukuran), **Baru** / **Import**, urut waktu ↑↓, tampilan daftar/grid, **Kelola** (hapus banyak), menu ••• (Buka, Ganti nama, Duplikat, Hapus), tab **Hasil Ekspor**. Proyek tersimpan otomatis di HP |
| **Node Root → Project Settings** | Ratio, Resolution, **FPS** (24–240), Preview Resolution, Isi bingkai, Export |
| **Node Video → ☰ → Time Interpolation** | Dialog **Optical Flow X** |
| Usage | **Frame Mix** (sisip frame baru) / **Motion Blur** (blur gerak dari beberapa sub-frame) |
| Frame Blending | **Blending** (area tertutup dicampur lembut) / **Nearest** (diambil dari frame terdekat, lebih tajam) |
| HD (slow) | Estimasi gerak resolusi tinggi, lebih akurat tetapi lebih lambat |
| Remove Duplicate | Melewati frame kembar (rekaman lag atau konversi FPS) supaya celahnya diisi interpolasi |
| Motion Sensitivity | 0 = *Ghost* (gerak rata, bisa berbayang), 1 = *Noisy* (detail, bisa berbintik). Default 0,7 |
| Kecepatan | 1×, 0,75×, 0,5×, 0,25×, 0,125× (slow motion) |
| Pratinjau | ▶ merender 2 detik hasil di resolusi pratinjau lalu memutarnya berulang. 👁 membandingkan dengan video asli |
| Export | MP4 H.264 + audio (AAC, atau Opus jika HP tidak punya encoder AAC), kualitas Low/Medium/High, bitrate audio 128–320 kbps |
| Ekspor di latar belakang | Boleh pindah ke aplikasi lain: progres tampil di **status bar** (foreground service + wake lock), aplikasi tidak ditutup sistem |
| Simpan | Otomatis ke `Movies/InterpolatorFPS/` (atau `Documents/InterpolatorFPS/`), atau **Bagikan…** ke Galeri, Drive, WhatsApp, dll. |

## Cara kerja

1. **Estimasi gerak** (`www/js/flow.js`, berjalan di Web Worker). Kedua frame diperkecil, lalu pergeseran blok 8×8
   dicari bertingkat (piramida, kasar ke halus) dalam dua arah, A→B dan B→A. Hasilnya dibersihkan dari outlier tanpa
   menghapus objek kecil, lalu dihitung *consistency* maju-mundur untuk mendeteksi area yang tertutup.
2. **Sintesis frame** (`www/js/gl.js`, WebGL2 di GPU). Untuk posisi waktu `t`, frame A dan B digeser sepanjang vektor
   gerak ke posisi tengah lalu dicampur. Area yang tertutup diambil dari frame yang masih melihatnya.
   Motion Blur = beberapa sub-frame yang dijumlahkan.
3. **Encode** (`www/js/mux.js`). Frame langsung di-encode oleh encoder perangkat (WebCodecs, hardware), lalu
   dibungkus ke MP4 bersama audio asli.

Pergantian adegan dideteksi otomatis supaya tidak muncul bayangan ganda.

## Pasang di HP

1. Buka tab **Releases** di repo ini, unduh `Interpolator-FPS.apk` dari build terbaru.
2. Buka file APK di HP, izinkan *Instal dari sumber tidak dikenal*, lalu pasang.

Butuh Android 7+ dengan **Android System WebView / Chrome versi 94+** (untuk WebCodecs dan WebGL2).
Perbarui *Android System WebView* di Play Store jika ekspor tidak bisa dimulai.

## Build sendiri

Setiap push ke `main` otomatis membuat APK lewat GitHub Actions (`.github/workflows/android.yml`).
Untuk build di komputer (butuh Node 20, JDK 17, Android SDK):

```bash
npm install
npx cap add android
npx cap sync android
cd android && ./gradlew assembleDebug
# APK: android/app/build/outputs/apk/debug/app-debug.apk
```

Coba di browser komputer tanpa build Android:

```bash
npm run serve   # buka http://localhost:8080 (Chrome/Edge)
```

## Struktur

```
www/
  index.html        tampilan: viewer, toolbar, node strip, panel, timeline, dialog, export
  css/app.css
  js/app.js         halaman awal, editor, pratinjau, export, simpan/bagikan
  js/db.js          penyimpanan proyek & video (IndexedDB)
  js/native.js      jembatan ke Android: notifikasi progres, simpan file, bagikan
  js/demux.js       pembaca struktur MP4 (sampel video/audio, rotasi, timestamp)
  js/engine.js      timeline output, pemilihan pasangan frame, Remove Duplicate, Frame Mix / Motion Blur
  js/flow.js        optical flow (block matching hierarkis) + Web Worker
  js/gl.js          renderer WebGL2 (warp, occlusion, Nearest, akumulasi blur, fit)
  js/source.js      decoder WebCodecs (frame tepat, VFR, tetap jalan di latar belakang) + cadangan elemen video
  js/mux.js         muxer MP4 (H.264 + AAC/Opus) dan WebM
native/android/    MainActivity, ExportService (foreground service), plugin BackgroundTask, patch.py
capacitor.config.json
.github/workflows/android.yml
```

## Batasan

- Gerakan sangat cepat atau objek yang saling menutupi bisa menyisakan sedikit artefak di tepi objek.
  Metode ini block matching klasik, bukan model AI seperti RIFE.
- Audio hanya disertakan pada kecepatan 1×.
- Video panjang beresolusi tinggi butuh waktu. Ekspor tetap berjalan saat aplikasi di latar belakang,
  tetapi beberapa merek HP (Xiaomi, Oppo, Vivo) punya penghemat baterai agresif: setel aplikasi ke
  "Tanpa batasan" di pengaturan baterai bila ekspor terhenti.
- Video proyek disalin ke penyimpanan aplikasi, jadi butuh ruang kosong seukuran video.
