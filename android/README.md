# Cumbria Handmade for Android

A Trusted Web Activity: the app opens https://cumbriahandmade.co.uk full screen in the phone's Chrome, so
everything the website does (shopping, basket, Stripe checkout, Google/Apple sign-in, seller shops, photo
uploads, admin) works the same in the app, and every change you deploy to the website appears in the app at once.

## Building

There is no Android toolchain on this PC, so GitHub builds it: push to `main` (or run the **Android app**
workflow by hand under the repository's Actions tab) and download `cumbria-handmade-android` from the run.

For a signed build add two repository secrets (Settings > Secrets and variables > Actions):

- `ANDROID_KEYSTORE_BASE64`: the contents of `upload-keystore.base64.txt`
- `ANDROID_KEYSTORE_PASSWORD`: the contents of `keystore-password.txt`

Both files are in `Downloads\cumbriahandmade-android-signing`, outside the repo. Keep that folder backed up:
updates to the app must be signed with the same key.

## Full screen without an address bar

Android checks `https://cumbriahandmade.co.uk/.well-known/assetlinks.json`, which lists the signing key's
fingerprint (`ANDROID_CERT_SHA256` in `wrangler.jsonc`). Deploy the website after changing it. If the app goes on
Google Play, Play re-signs it: add Play's "App signing key certificate" SHA-256 (Play Console > App integrity)
to `ANDROID_CERT_SHA256`, comma-separated, and deploy.

## Icons

`node scripts/make-app-icons.mjs` remakes the app and web-app icons from `public/logo-icon.svg`.
