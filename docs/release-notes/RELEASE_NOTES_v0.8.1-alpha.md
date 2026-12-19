# cumu v0.8.1-alpha — Artist pictures for everyone

A small update to v0.8.0-alpha: artist pictures from fanart.tv now work on every server without setting anything up.

## 🖼️ Artist pictures without your own key

- **Works out of the box.** cumu now has its own fanart.tv project key. After the update every server looks up artist pictures and banners in the background by itself, shortly after it starts. You don't need to enter anything.
- **Your personal key is optional.** You can still enter your own fanart.tv key in the admin dashboard under **AI & Metadaten → Künstlerbilder (fanart.tv)**, which is recommended. cumu then sends it along with its project key, as fanart.tv asks. With a personal key, new pictures reach you sooner.
- **Switching it off:** set `FANART_PROJECT_KEY` to an empty value (or to your own project key) in the server's environment.
- **Credit:** artist pages in the web app and the Android app now say that the pictures come from [fanart.tv](https://fanart.tv).

The first lookup takes a while on large libraries (about one to two seconds per artist). Artists you open are looked up first. Not every artist has pictures on fanart.tv; those keep showing an album cover.

## ⬆️ Updating

- **Server:** Docker / `cumu-update` pick up the new version as usual.
- **Android:** install the new APK from this release.
