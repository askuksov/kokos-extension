# Kokos Password Manager browser extension

Saves site logins into
[Kokos Password Manager](https://github.com/askuksov/kokos-app), the local-first
encrypted password manager, and fills login forms from it. Works in Chrome and
other Chromium browsers (Manifest V3) and in Firefox 140 or later.

The extension talks only to the Kokos desktop app on the same machine, over the
native-messaging host `dev.kuksov.kokos`. The app stays the sole authority: the
extension keeps no long-term secrets, and every read of a password for a site
needs that site's permission, granted in a confirmation dialog of the app.
Neither the extension nor the host makes any network request.

Passkeys (beta, off by default): turned on in the extension's settings, Kokos
can save and use websites' passkeys on the sites you enabled. The extension
hooks `navigator.credentials` in the page's top frame and asks you there
whether to use Kokos or another device; the app then asks for approval (unless
you allowed the site there) and signs. In a site's account field, the field's
Kokos list also offers its passkeys, next to the browser's own suggestions.
The WebAuthn Signal API reaches Kokos too, which hides passkeys a site no
longer knows. The page origin is always the browser's, never the page's claim.
See
[the user guide](https://github.com/askuksov/kokos-app/blob/main/docs/passkeys.md).

## Setup

1. Install the Kokos desktop app.
2. In Kokos, open **Settings → Browser integration** and install the
   native-messaging host for your browser.
3. Install the extension and add its id to the allowed list on the same page.

Install it from the [Chrome Web Store](https://chromewebstore.google.com/detail/kokos/bomiboipfgkkpdpdgpnanimjkilabddb)
or [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/kokos-password-manager/).

## Enterprise installs (Firefox)

Firefox asks for consent to the extension's data handling when a person
installs it. When an administrator installs it through the `ExtensionSettings`
policy, Firefox skips that prompt, so the extension asks itself: until the
user agrees in its toolbar popup, it sends no page address and no login to the
app. The user can withdraw on the extension's settings page.

An administrator who has settled consent on the users' behalf can grant it in
`policies.json`:

```json
{
  "policies": {
    "3rdparty": {
      "Extensions": {
        "kokos-password-manager@kuksov.dev": { "dataCollectionConsent": true }
      }
    }
  }
}
```

The value is `true` (a macOS configuration profile delivers it as `1`, which also counts). Chrome is not affected.

## Develop

Requires Node.js 22.13 or later.

```sh
npm install
npm run dev            # Chrome, with live reload
npm run dev:firefox
npm run build          # production build in .output/
npm run build:firefox
npm run compile        # type check
npm test               # unit tests (builds both targets for the manifest test)
```

## Security

Report vulnerabilities privately, as [SECURITY.md](SECURITY.md) describes. Never
in a public issue.

## Contributing

Bug reports, feature requests and design questions are welcome as issues. Pull
requests are not accepted; [CONTRIBUTING.md](CONTRIBUTING.md) explains why.

## Licence

MIT License. See [LICENSE](LICENSE).

The licence covers the code, not the name. "Kokos" and the Kokos logo are not
licensed: a fork or a derivative may not be distributed under this name or a
confusingly similar one.
