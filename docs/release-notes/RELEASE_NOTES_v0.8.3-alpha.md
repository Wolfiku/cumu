# cumu v0.8.3-alpha — Change the music folder without breaking the server

After changing the music folder in cumu, the server could fail to start once the old folder was deleted or unmounted. This release fixes that and repairs existing installations. **Only the server needs the update.**

## 📁 Music folder

- **cumu starts even when the old folder is gone.** The systemd service was tied to the folder chosen during installation (`status=226/NAMESPACE`).
- **Uploads and deleting work in the new folder.** It was read-only for cumu before. The `cumu` user still needs write permission there.
- **Scans use the folder you chose.** A folder changed in versions before 0.4.5 could be forgotten by the scanner after a restart. cumu corrects this on startup when the old folder is missing or empty.
- **Docker / NAS:** updating with the installer takes over the folder set in cumu instead of creating the old one again.

## 📦 Installation

- The `.deb` package no longer stops with an error because of a missing service file.
- The systemd service now uses `ProtectSystem=full` instead of `strict`, because the music folder can be anywhere. System folders stay read-only.

## ⬆️ Updating

- **Without Docker:** the daily auto-update or `sudo cumu-update` repairs the service, even if cumu does not start at the moment. Database, users and settings stay.
- **Docker:** Watchtower picks up the new version as usual. If the container no longer starts because a shared folder was deleted, run the installer again and choose "Aktualisieren".
- **Android:** no changes in the app.
