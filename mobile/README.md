# Nanma CRM – phone app (Android + iPhone)

A small app shell (Capacitor) that opens https://crm.nanmabranding.cloud full screen.
CRM updates reach the app instantly; the app itself rarely needs rebuilding.

Built automatically by `.github/workflows/mobile.yml`:

* **Android** – builds `Nanma-CRM.apk` and publishes it as the `android-latest` release.
  Staff download it from https://crm.nanmabranding.cloud/android
* **iPhone** – always checks that the iPhone app builds. Uploading to TestFlight needs an
  Apple Developer account and these repository secrets:
  `IOS_CERT_P12_BASE64`, `IOS_CERT_PASSWORD`, `IOS_PROFILE_BASE64`, `IOS_TEAM_ID`,
  `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_KEY_P8_BASE64`.
