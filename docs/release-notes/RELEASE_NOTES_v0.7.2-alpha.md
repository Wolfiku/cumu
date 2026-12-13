# cumu v0.7.2-alpha — Security fix

A security fix for v0.7.1-alpha. **Please update the server.** The Android app is unchanged.

## 🔒 Security

- **Other websites can no longer use your cumu login.** Until now the server accepted requests from any website with the signed-in user's session. A page on another site could therefore act in cumu as you while you were logged in. Now only cumu itself and the cumu app may do that; requests from other sites are treated as not logged in.
- **Uploading over `/api/upload` now needs an admin account**, like the upload in the web app (`/admin/upload`).

Thanks to the person who reported this privately.

## ⚙️ New setting

- `CUMU_ALLOWED_ORIGINS`: if you run your own web front end on another address that calls cumu with the login, list its origins here, comma-separated (e.g. `https://music.example.com`). Most installations need nothing.

## ⬆️ Updating

- **Server:** Docker / `cumu-update` pick up the new version as usual.
- **Android:** nothing to do.
