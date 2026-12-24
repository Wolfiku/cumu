# cumu

> A lightweight, self-hosted music & podcast streaming server — own your music, own your data.

```
  ██████╗██╗   ██╗███╗   ███╗██╗   ██╗
 ██╔════╝██║   ██║████╗ ████║██║   ██║
 ██║     ██║   ██║██╔████╔██║██║   ██║
 ██║     ██║   ██║██║╚██╔╝██║██║   ██║
 ╚██████╗╚██████╔╝██║ ╚═╝ ██║╚██████╔╝
  ╚═════╝ ╚═════╝ ╚═╝     ╚═╝ ╚═════╝
```

---

## 🚀 Quick Start (One-Line Installer)

Get **cumu** installed and running on Linux (Debian, Ubuntu, Proxmox LXC, Fedora, Arch) in seconds:

```bash
curl -fsSL https://raw.githubusercontent.com/Wolfiku/cumu/main/scripts/install.sh | bash
```

*(Note: If you are logged in as `root`, do not add `sudo` before the command.)*

> 📖 **Looking for Docker Compose, Debian `.deb` packages, or offline archives?**  
> Check out the complete [**INSTALL.md**](INSTALL.md) guide for all alternative deployment methods.

---

## ✨ Key Features

```
[+] Interactive Setup Wizard     — create your custom admin account on first launch
[+] Custom Port Support          — specify custom server port during install, in web setup, or via env
[+] Automated Daily Updates      — new releases via cron (Linux) & Watchtower (Docker), not every push
[+] Admin Update Dashboard       — check for and trigger system updates directly in the web UI
[+] Instant Drag & Drop Import   — drop audio files or full folders into browser UI or ./music
[+] Recursive Library Scanner    — auto-scans nested subdirectories (Artist/Album/Song.mp3)
[+] Podcast Search & Player      — search millions of shows/episodes, manage feeds & progress
[+] Audiobooks                   — speech tracks become audiobooks: chapters, speed, resume on every device
[+] Sleep Timer (Android)        — pause after a set time or at the end of the title, with fade-out
[+] Crossfade & Skip Silence     — real crossfade (web + Android), silence at start/end skipped, combined smartly
[+] Volume Normalization        — every song at the same loudness (ffmpeg EBU R128 analysis or ReplayGain)
[+] Autoplay                    — similar music continues when the queue is over (not after a playlist)
[+] PWA & Offline Mode           — save playlists offline for playback without internet
[+] Native Android App           — streaming, background playback, offline library & downloads (APK in Releases)
[+] Login Brute-Force Protection — failed logins are rate-limited per account and IP
[+] Multi-Format Audio           — MP3, FLAC, M4A, AAC, WAV, OGG, OPUS, ALAC support
[+] Embedded Artwork Extraction  — auto-extracts ID3 album covers or upload custom JPG/PNG
[+] Song Recognition             — songs are recognized by their sound (Chromaprint/AcoustID) and MusicBrainz, whole albums at a time
[+] Several Artists per Song     — main artist and guests are artists of their own, never one combined name
[+] Review Instead of Guessing   — uncertain songs are listed for the admin; re-matching a library shows a preview first
[+] Automatic Album Covers       — missing covers from MusicBrainz / Cover Art Archive, stored once in their own folder
[+] Artist Pictures (fanart.tv)  — artist picture and banner from fanart.tv, cached on the server; your own personal key optional (admin → AI & Metadaten)
[+] Audio Seeking & Range Stream — HTTP Range requests for instant scrubbing
[+] Playlists & Library          — manage playlists, favorite songs, albums, and artists
[+] Shared Playlists            — private, public (whole server) or shared by invitation, collaborative editing
[+] Social & Friends            — invitations, friends, things sent to you; send music to others, links to every item
[+] Privacy Controls            — invitations, shares, name visibility, statistics, blocking, delete history
[+] Devices & Remote Control    — see where music plays, control it and move playback between web and app
[+] Listening Parties           — listen in sync with others on the server, everyone controls the playback
[+] Modern Theme Engine          — clean, minimalist Studio Environment design system
[+] 100% Self-Hosted & Private   — SQLite backend, no cloud dependency, no telemetry
```

---

## ⚙️ Environment Variables

Customize runtime settings via `.env` or environment variables:

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP port server listens on |
| `HOST` | `0.0.0.0` | Network interface binding address |
| `SESSION_SECRET` | *(auto-generated)* | Secret key used for signing session cookies |
| `ADMIN_LOGIN_CODE` | *(auto-generated)* | Code every admin must enter at login (and during first-time setup). If missing, the server generates one on startup and writes it to `.env` (in Docker: `data/.env` inside the data volume) |
| `TRUST_PROXY` | *(off)* | Set when cumu runs behind a reverse proxy (`true`, a hop count like `1`, or an address/subnet like `loopback`), so login brute-force protection sees the real client IP |
| `MUSIC_PATH` | `./music` | Path to host music storage folder |
| `MAX_STORAGE_GB` | `50` | Maximum library storage quota in GB |
| `DB_PATH` | `./data/cumu.db` | Path to SQLite database file |
| `ACOUSTID_API_KEY` | *(empty)* | AcoustID **application** key ([register for free](https://acoustid.org/new-application)) to recognize songs by sound; can also be entered under admin → Zuordnung. Needs `fpcalc` (package `libchromaprint-tools` / `chromaprint`), which the installer sets up |
| `MUSICBRAINZ_URL` | `https://musicbrainz.org` | Another MusicBrainz server, e.g. your own mirror |

---

## 📄 License

Distributed under the **MIT License**. See [`LICENSE`](./LICENSE) for more information.
