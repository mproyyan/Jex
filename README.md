# Upwork Feed Radar (Chrome Extension MV3)

Ekstensi Chrome lokal (tanpa server / VPS, tanpa build step) untuk memantau job terbaru di `https://www.upwork.com/nx/find-work/my-feed?fromAppshell=1` saat prime time dan mengirim notifikasi instan.

## Fitur Utama

- **Cek otomatis di tab background**: Secara default membuka tab baru Upwork My Feed (`active: false`), menunggu selesai dimuat & dicek, lalu menutup tab My Feed lama sehingga selalu tersisa 1 tab terbaru (tersedia juga opsi *auto-close* atau *reuse 1 tab khusus*).
- **Deteksi job baru akurat**: Menggunakan ID unik `data-ev-opening_uid` / ID URL job dari struktur DOM Upwork terbaru (`[data-test="job-tile"]`). Pengecekan pertama disimpan sebagai *baseline* agar tidak memicu spam notifikasi.
- **Notifikasi multi-channel**:
  - Notifikasi desktop Chrome (klik langsung membuka halaman job terkait).
  - Suara alert ringan berbasis Web Audio API (via MV3 Offscreen Document, tanpa file audio eksternal).
  - **Telegram Bot (2 Bot terpisah, opsional)** — pisahkan notifikasi **Job Baru** dan pesan **Log / Sistem** (retry, Cloudflare challenge, pulih, dihentikan) ke dua bot/chat berbeda.
  - **Discord Webhook / Custom Webhook** (opsional) — otomatis format embed untuk Discord atau JSON POST untuk webhook lain.
- **Filter pintar**: Keyword wajib/kecuali, khusus *Payment verified*, dan lewati job yang sudah *Applied*.
- **Jadwal Prime Time**: Opsional batasi pengecekan ke rentang jam tertentu (mendukung lintas tengah malam, mis. `19:00`–`02:00`).
- **Aman & transparan**: Jika sesi logout atau muncul verifikasi keamanan/CAPTCHA, ekstensi langsung memberi tahu Anda dan membiarkan tab terbuka untuk login/verifikasi manual.

## Cara Instal di Chrome

1. Buka Chrome lalu masuk ke `chrome://extensions/`.
2. Aktifkan **Developer mode** di pojok kanan atas.
3. Klik **Load unpacked**.
4. Pilih folder `extension` di dalam project ini (`./extension`).
5. Sematkan (pin) ikon **Upwork Feed Radar** ke toolbar Chrome agar mudah dilihat status/badge-nya.

## Cara Menggunakan

1. Pastikan Anda sudah login ke Upwork di browser Chrome ini.
2. Klik ikon **Upwork Feed Radar**, lalu tekan **Mulai**.
   - Pengecekan pertama akan menyimpan job yang sudah ada sebagai baseline.
   - Mulai pengecekan berikutnya, setiap job baru yang lolos filter akan langsung memicu notifikasi.
3. Gunakan tab **Pengaturan** untuk mengatur:
   - Interval cek (default: `3` menit + jeda acak `+5–25` detik).
   - Mode tab (default: buka tab baru → tutup tab My Feed lama & sisakan 1; opsi lain: auto-close atau reuse 1 tab).
   - Filter keyword / Payment Verified / lewati Applied.
   - Channel notifikasi (Desktop, Suara, Telegram, Discord/Webhook).
4. Saat selesai prime time, klik **Stop** (atau aktifkan jadwal *Prime Time*).

## Setup Telegram Bot (Opsional — 2 Bot Terpisah)

1. Chat `@BotFather` di Telegram, kirim `/newbot`, lalu salin **Bot Token** (buat 2 bot jika ingin memisahkan notifikasi **Job Baru** dan **Log / Sistem**).
2. Kirim 1 pesan ke masing-masing bot tersebut, lalu ambil **Chat ID** Anda (mis. via `@userinfobot`).
3. Di tab **Pengaturan**, isi:
   - **Bot Job Baru** (`Telegram Bot Token — Job Baru` & `Chat ID`) untuk alert job baru saja, lalu klik **Test Bot Job**.
   - **Bot Log / Sistem** (`Telegram Bot Token — Log / Sistem` & `Chat ID`) untuk semua pesan selain job baru (gagal cek, Cloudflare challenge, retry, pulih, dihentikan), lalu klik **Test Bot Log**.
4. Klik **Simpan Pengaturan**.

## Setup Discord / Custom Webhook (Opsional)

- **Discord**: Channel Settings → Integrations → Webhooks → New Webhook → Copy Webhook URL.
- Paste URL ke tab **Pengaturan**, klik **Test Webhook**, lalu **Simpan Pengaturan**.
- Untuk custom webhook di luar `discord.com`/`discordapp.com`, Chrome akan meminta izin domain terkait secara otomatis saat Anda menekan **Test Webhook** atau **Simpan Pengaturan**.

## Setup Upload ke Supabase (Opsional — Edge Function)

Ekstensi dapat mengunggah setiap job baru secara netral ke endpoint Supabase Edge Function (`ingest-jobs`) tanpa mengganggu notifikasi Desktop, Suara, Telegram, atau Webhook:

1. Deploy Edge Function `ingest-jobs` di project Supabase Anda dengan secret `INGEST_SECRET` (jangan pernah memasukkan `service_role` key ke ekstensi).
2. Di tab **Pengaturan → Database (Supabase)**, aktifkan **Aktifkan Upload ke Supabase**, lalu isi:
   - **Ingest Edge Function URL** (mis. `https://<project-ref>.supabase.co/functions/v1/ingest-jobs`).
   - **Ingest Secret Key (`x-ingest-key`)** yang cocok dengan `INGEST_SECRET`.
   - **Scope Upload**: default `Semua job baru` (`all_new`, menandai hasil filter via `matchedFilter`), atau pilih `filtered_only` / `all_scraped` (menyertakan `recordSnapshots: true`).
   - Opsional: **Upload baseline pertama** dan **Catat log run / error / Cloudflare**.
3. Klik **Test Koneksi** — Chrome akan meminta izin domain Supabase menggunakan `optional_host_permissions` (mendukung Supabase Cloud maupun `localhost`).
4. Klik **Simpan Pengaturan**. Jika upload gagal sementara (offline / server 5xx), job otomatis disimpan di antrean lokal (maks. `300` job, dikirim ulang per batch `50` job) dan juga bisa disinkronkan manual melalui tombol **Sync Antrean**.

## Troubleshooting

- **Status `Perlu Login`**: Sesi Upwork Anda habis. Login kembali pada tab Upwork yang terbuka, lalu klik **Cek**.
- **Status `Verifikasi Keamanan`**: Upwork menampilkan halaman verifikasi/CAPTCHA. Selesaikan manual pada tab yang dibiarkan terbuka, lalu klik **Cek**.
- **Tidak ada job baru saat test**: Itu normal pada pengecekan pertama (baseline). Jika ingin mengulang dari awal, tekan **Reset Riwayat** di tab **Pengaturan**.
- **Ubah interval terlalu cepat**: Disarankan tetap di `2–5` menit dengan jeda acak aktif agar tetap natural.
