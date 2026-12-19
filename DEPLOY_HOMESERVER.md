# Panduan Deployment Athena Scraper ke Home Server Linux

Panduan ini menjelaskan cara memindahkan **Athena Scraper** dari Windows ke home server Linux menggunakan Docker Compose (atau native Linux), termasuk cara melakukan login awal **Gemini Web** dan **Threads / X** melalui **TigerVNC**.

---

## 1. Struktur Data Persisten (`./data`)

Seluruh data persisten Athena Scraper disimpan di satu direktori yang dikontrol oleh env `DATA_DIR` (di Docker di-mount ke `/app/data`):

```text
data/
├── app.db                     # Database SQLite (scrape_jobs, raw_posts, pain_points, app_ideas)
├── scheduler.json             # Konfigurasi jadwal node-cron & preset pencarian
└── browser-profile/
    ├── gemini/                # Profil Chromium persisten untuk gemini.google.com
    ├── threads/               # Profil Chromium persisten untuk Threads (terisolasi)
    └── x/                     # Profil Chromium persisten untuk X / Twitter (terisolasi)
```

> **Catatan keamanan & kompatibilitas OS:**
> - File `data/app.db` dan `data/scheduler.json` **100% portabel** dari Windows ke Linux.
> - Folder `data/browser-profile/` dari Windows menggunakan enkripsi cookie Windows DPAPI sehingga **tidak dapat didekripsi oleh Chromium Linux**. Setelah migrasi ke home server Linux, cukup lakukan login ulang sekali lewat TigerVNC (Bagian 4 di bawah).

---

## 2. Memindahkan Repo & Folder `./data` dari Windows ke Home Server

### Langkah A — Hentikan Athena Scraper di Windows
Pastikan proses `npm run dev` atau `npm start` di Windows sudah dihentikan agar SQLite WAL (`app.db-wal` / `app.db-shm`) tertutup bersih.

### Langkah B — Salin Repo ke Home Server Linux
Disarankan menggunakan `git clone` di home server agar `node_modules/` Windows (termasuk binary native `better-sqlite3`) tidak ikut tersalin:

```bash
# Di home server Linux
git clone <URL-REPO-ANDA> ~/athena-scraper
cd ~/athena-scraper
mkdir -p data/browser-profile
```

*(Jika belum memakai Git remote, salin folder repo tanpa `node_modules/`, `dist/`, dan `data/` menggunakan `scp` atau `rsync`.)*

### Langkah C — Pindahkan Database & Konfigurasi Scheduler dari Windows
Dari **Windows PowerShell**, salin `app.db` dan `scheduler.json` ke home server:

```powershell
# Ganti user@IP-HOMESERVER sesuai alamat home server Anda
scp .\data\app.db user@IP-HOMESERVER:~/athena-scraper/data/app.db
scp .\data\scheduler.json user@IP-HOMESERVER:~/athena-scraper/data/scheduler.json
```

*(Opsional jika Anda memindahkan antar sesama Linux, Anda juga dapat menyalin `browser-profile/` dengan `rsync -av --exclude='Singleton*' ./data/ user@IP-HOMESERVER:~/athena-scraper/data/`.)*

---

## 3. Menjalankan dengan Docker Compose

Di home server Linux, masuk ke folder repo lalu jalankan:

```bash
cd ~/athena-scraper
docker compose up -d --build
```

Verifikasi container berjalan dan sehat:

```bash
docker compose ps
docker compose logs -f athena-scraper
curl http://127.0.0.1:3001/api/health
```

Secara default, `docker-compose.yml` hanya membuka port di loopback host (`127.0.0.1:3001`) agar dashboard tidak terekspos terbuka ke jaringan tanpa autentikasi.

### Akses dari Perangkat Lain (Tailscale / LAN) + Basic Auth
Jika Anda ingin membuka dashboard dari laptop/HP lain, buat file `.env` di folder `~/athena-scraper` dengan mengisi `BIND_HOST` ke IP Tailscale (direkomendasikan) atau IP LAN home server serta mengaktifkan `ATHENA_BASIC_AUTH`:

```dotenv
BIND_HOST=100.x.y.z
PORT=3001
ATHENA_BASIC_AUTH=admin:ganti-password-kuat
# Opsional: sesuaikan jika memakai domain reverse proxy atau BIND_HOST=0.0.0.0
ALLOWED_ORIGINS=http://localhost:3001,http://127.0.0.1:3001,http://100.x.y.z:3001
```

Jalankan `docker compose up -d` untuk menerapkan perubahan `.env`, lalu akses dari browser:

```text
http://<IP-TAILSCALE-ATAU-LAN>:3001
```
*(Endpoint `GET /api/health` tetap dapat diakses tanpa kredensial oleh Docker `HEALTHCHECK`, sedangkan seluruh Web UI, `/api/*`, dan stream SSE dilindungi oleh HTTP Basic Auth.)*

### Pengaturan Resource Penting pada `docker-compose.yml`
- **`volumes: ./data:/app/data`** — menyimpan SQLite `app.db`, `scheduler.json`, dan seluruh profil login Playwright secara persisten di host.
- **`mem_limit: 2g`** & **`browserLock`** — membatasi memori container dan memastikan maksimal hanya 1 proses Chromium yang aktif bersamaan.
- **`shm_size: 1gb`** — mencegah tab Chromium crash karena keterbatasan `/dev/shm` default Docker (64 MB).
- **`TZ=Asia/Jakarta`** — memastikan jadwal `node-cron` (misalnya `0 9 * * 1`, Senin 09:00) berjalan sesuai waktu WIB.
- **`restart: unless-stopped`** — otomatis menyala kembali setelah home server reboot.

---

## 4. Login Awal `login:gemini` & `login:social` lewat TigerVNC

Playwright membutuhkan login interaktif sekali saja (non-headless) agar sesi cookie tersimpan di `data/browser-profile/<platform>`.

### Metode A — X11 Display Forwarding ke Container Docker (Direkomendasikan)

1. Hubungkan VNC client ke sesi **TigerVNC** home server Anda, lalu buka **Terminal di dalam desktop TigerVNC**.
2. Pastikan variabel `DISPLAY` aktif (biasanya `:1` atau `:0`):
   ```bash
   echo $DISPLAY
   ```
3. Izinkan container Docker mengakses layar X11 TigerVNC sementara:
   ```bash
   xhost +local:docker
   ```
4. Masuk ke direktori proyek (`cd ~/athena-scraper`) dan jalankan sesi login **Gemini Web**:
   ```bash
   docker compose run --rm \
     -e DISPLAY=$DISPLAY \
     -e PLAYWRIGHT_HEADLESS=false \
     -v /tmp/.X11-unix:/tmp/.X11-unix \
     athena-scraper npm run login:gemini
   ```
   - Jendela Chromium akan muncul di layar TigerVNC Anda.
   - Login ke akun Google sampai halaman chat `gemini.google.com` siap digunakan.
   - **Tutup jendela Chromium** agar sesi tersimpan permanen ke `./data/browser-profile/gemini`.

5. *(Opsional)* Login akun cadangan untuk scraper **Threads** dan **X**:
   ```bash
   # Login Threads
   docker compose run --rm \
     -e DISPLAY=$DISPLAY \
     -e PLAYWRIGHT_HEADLESS=false \
     -v /tmp/.X11-unix:/tmp/.X11-unix \
     athena-scraper npm run login:social -- --platform=threads

   # Login X (Twitter)
   docker compose run --rm \
     -e DISPLAY=$DISPLAY \
     -e PLAYWRIGHT_HEADLESS=false \
     -v /tmp/.X11-unix:/tmp/.X11-unix \
     athena-scraper npm run login:social -- --platform=x
   ```
   Tutup jendela Chromium masing-masing setelah login berhasil.

6. Cabut kembali izin X11 lokal setelah selesai:
   ```bash
   xhost -local:docker
   ```

> **Tip:** Pastikan tidak ada job Gemini Web / medsos yang sedang berjalan saat melakukan login agar tidak terjadi bentrok lock pada folder profil yang sama.

---

### Metode B — Menjalankan Native Linux di Terminal TigerVNC (Tanpa Docker)

Jika Anda memilih menjalankan Node.js 22 langsung di host Linux (atau login native untuk mengisi folder `./data` yang sama):

1. Pasang dependensi dan Chromium Linux sekali saja:
   ```bash
   cd ~/athena-scraper
   npm ci
   npx --workspace=apps/server playwright install --with-deps chromium
   npm run build
   ```
2. Buka **Terminal di dalam sesi TigerVNC** (`echo $DISPLAY` harus terisi, misal `:1`), lalu jalankan:
   ```bash
   npm run login:gemini
   npm run login:social -- --platform=threads
   npm run login:social -- --platform=x
   ```
3. Untuk menjalankan aplikasi secara native di mode production (1 port `3001`):
   ```bash
   TZ=Asia/Jakarta npm start
   ```

---

## 5. Troubleshooting Singkat

- **Chromium gagal membuka profil (`ProcessSingleton` / `SingletonLock`) setelah mati mendadak:**
  Hapus sisa file lock di folder profil lalu jalankan ulang:
  ```bash
  rm -f ~/athena-scraper/data/browser-profile/*/Singleton*
  ```
- **Error `cannot open display` saat Metode A (Docker X11):**
  Pastikan Anda menjalankan perintah dari terminal *di dalam* TigerVNC (bukan SSH biasa tanpa `DISPLAY`), jalankan `xhost +local:docker`, dan cek `ls -la /tmp/.X11-unix`.
- **Update aplikasi di kemudian hari:**
  ```bash
  cd ~/athena-scraper
  git pull
  docker compose up -d --build
  ```
  Data di `./data` (`app.db`, `scheduler.json`, dan seluruh profil login) tetap aman tidak terhapus.
