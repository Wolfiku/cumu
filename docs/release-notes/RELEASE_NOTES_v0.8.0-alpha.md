# cumu v0.8.0-alpha — Artist pictures, real shuffle & a tidier library

> ⚠️ **This is an alpha release.** cumu is still under active development. Expect bugs, back up your `data` folder before updating, and please report problems in the [issues](https://github.com/Wolfiku/cumu/issues).

---

## 🖼️ Artist pictures from fanart.tv

- **Artist picture and banner.** Artist pages now show a large banner at the top (fanart.tv *artistbackground*), and artist cards in the library, search and start page show the artist's picture (*artistthumb*). Without a banner the page uses the artist picture, otherwise an album cover as before.
- **Your own fanart.tv key.** Enter a personal fanart.tv API key in the admin dashboard under **AI & Metadaten → Künstlerbilder (fanart.tv)**. You get one for free with a fanart.tv account. **Key testen** checks it right away. Without a key nothing changes.
- **Stored on your server.** cumu finds each artist on MusicBrainz, downloads its pictures once into the cover folder and serves them itself. The apps never contact fanart.tv, your key stays on the server, and the pictures work offline. A picture that is already there is never replaced.
- **In the background.** Pictures are looked up after library scans, shortly after the server starts, after you save a new key, and first for artists you open. Artists without pictures are checked again after 30 days. The admin card shows the progress and has a **Fehlende Bilder erneut suchen** button.
- The Android app keeps covers and artist pictures in an image cache of up to 300 MB, so they show without a connection and load only once.

Artist images are provided by [fanart.tv](https://fanart.tv).

## 🔀 Shuffle like in every other player (web and Android)

- **Only songs of your queue.** With shuffle on, autoplay no longer adds similar songs from elsewhere. A shuffled playlist stays that playlist.
- **Endless, without repeats.** Every song plays once in random order before any song comes again. Then a new round is shuffled, and the last song of a round never plays again right away.
- **Web: "previous" goes back** to the song that really played before, instead of a random one.

## 📚 Android: library with a Start tab

- The first library tab is now **Start**: your shortcuts (*Lieblingssongs*, *Heruntergeladen*, *Alle Songs*), the playlists you made or may edit, and the albums you heard in the last 40 days.
- **Artists only behind their own tab.** The long list of artists no longer fills the Start tab; tap **Künstler** to see them.
- The *Playlists*, *Alben* and *Künstler* tabs show everything as before.

## ⬆️ Updating

- **Server:** Docker / `cumu-update` pick up the new version as usual. The database gets its new columns on the first start.
- **Android:** install the new APK from this release.
- **Optional:** enter your fanart.tv API key in the admin dashboard to get artist pictures.
