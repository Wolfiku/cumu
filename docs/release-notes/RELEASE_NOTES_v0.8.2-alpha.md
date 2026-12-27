# cumu v0.8.2-alpha — Listening parties you can actually join

Joining a listening party could do nothing: the invitation disappeared and nobody was in the party. This release fixes that. **Update the server and the Android app.**

## 🎉 Listening parties

- **Works behind every reverse proxy.** Joining needed a WebSocket (`/ws`). When cumu runs behind a domain whose proxy does not pass WebSockets on, joining failed every time without a message. cumu now falls back to plain HTTP by itself, on the same port, in the web app and the Android app. Playing on other devices benefits too.
- **Short interruptions no longer end the party.** A device that loses its connection (Wi-Fi to mobile data, page reload) keeps its place for 2 minutes and is back by itself.
- **Invitations stay until you are in.** The button shows "Beitreten …" while joining, and you see a message when it does not work.
- **Parties that are over** no longer stay on the screen.

## 📖 Documentation

- `INSTALL.md` explains the reverse proxy settings for WebSockets (nginx, Nginx Proxy Manager, Synology). They are optional now, but the connection is faster with them.

## ⬆️ Updating

- **Server:** Docker / `cumu-update` pick up the new version as usual. Running parties end when the server restarts.
- **Android:** install the new APK from this release.
