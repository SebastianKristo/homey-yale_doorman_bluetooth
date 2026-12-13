# Notes for Athom review

Paste the text below into the review notes when submitting the version at
https://tools.developer.homey.app.

---

**Why the app uses the `homey:manager:api` permission**

UniFi Door Access unlocks locks from other apps (Yale, Ajax and others) when UniFi reports an approved face, fingerprint or NFC tag. Each rule is created by the user in the app settings:

1. **Locks**: the app lists devices with the `locked` capability so the user can choose doors per rule, and writes `locked = false` on those doors only when a rule matches.
2. **Presence (optional)**: a rule can require that the person is home. The app then reads the home/away state of the Homey user, or the state of the one device the user selected for that person. Unknown presence counts as away, so the door stays locked.

**Branding**

This is an unofficial app. It is not made, supported or endorsed by Ubiquiti, as stated in the description.

The app only lists devices in its settings page so the user can choose. No data leaves the local network because of this permission.
