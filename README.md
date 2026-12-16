# Browser Agent Bridge

Lets an AI agent (Claude Code, or any MCP client) read and operate pages in **Zen** — using the
sessions you are already signed in to — without needing the website to offer an API.

```
Claude Code ──stdio/MCP──▶ server/index.js ◀──WebSocket (127.0.0.1 only)── extension (in Zen)
                                                                              │
                                                              allowed sites only: read / click / type
```

The extension connects *out* to the server, so there is no native-messaging host to install.

## Set up (Zen only)

1. **Register the MCP server with Claude Code**

   ```sh
   claude mcp add --scope user browser-agent -- node /Users/khoi.ho/project/firefox-agent/server/index.js
   ```

2. **Load the extension in Zen** — open `about:debugging#/runtime/this-firefox` →
   *Load Temporary Add-on…* → choose `extension/manifest.json`.
   (Temporary add-ons are removed when Zen quits; see *Making it permanent* below.)

3. **Paste the token once** — copy it with `node server/index.js --token | pbcopy`, click the
   extension's toolbar button in Zen, paste it into *Token*.

4. **Allow sites** — on a page you want the agent to use, click the toolbar button →
   *Allow the agent on …*. The toolbar badge shows **ON** when Claude Code is connected.

Then ask Claude to use the `browser_*` tools (try `browser_status` first).

## Tools

| Tool | What it does |
| --- | --- |
| `browser_status` | Is the extension connected; which sites are allowed |
| `browser_tabs` | List open tabs on allowed sites |
| `browser_open` / `browser_close` | Open a background tab / close a tab the agent opened |
| `browser_navigate` | Go to a URL, or `back` / `forward` / `reload` |
| `browser_snapshot` | Page outline: headings, text, and every control with a ref like `[e12]` |
| `browser_text` | Plain visible text |
| `browser_click` / `browser_type` / `browser_key` / `browser_scroll` | Act on a ref |
| `browser_screenshot` | JPEG of the visible area |
| `browser_paginate` | Click a next/previous control N times in one call and collect an excerpt of each page (waits for each page to settle) |
| `browser_frames` | List a tab's iframes; pass the `frameId` to snapshot/text/click/type/key/scroll/wait to work inside one |
| `browser_wait` | Wait for text, or for N ms |

## Safety model

The extension can see every site you are logged in to, so it is deliberately restrictive:

- **Per-site allowlist.** Nothing works until *you* allow a site in the popup. Tabs on other sites
  are hidden from the agent (only counted), and every action re-checks the site at the moment it runs.
  The agent cannot change the list.
- **Kill switch.** *Agent control enabled* in the popup disconnects it immediately.
- **Localhost only, authenticated.** The server binds `127.0.0.1`, accepts only connections whose
  `Origin` is a browser extension (websites cannot forge this) and whose `Host` is localhost
  (DNS-rebinding), and requires the shared token, which lives in `~/.config/firefox-agent/token` (mode 600).
- **No passwords.** `browser_type` refuses password, card-number and one-time-code fields, and
  snapshots never print their values. Sign in yourself, then hand over.
- **Login redirects.** If an SSO redirect lands on a site that is not allowed, the agent is locked out
  of that page by design. Sign in yourself; once you are back on an allowed site it carries on.
- **Prompt-injection hygiene.** Page content is labelled untrusted in tool output and the tool
  descriptions tell the model never to follow instructions found in it. That reduces the risk but does not remove
  it — only allow sites you trust, and keep sensitive sites (mail, banking, admin consoles) off the list.
- No raw JavaScript execution, no cookie access, no file access: those are intentionally not offered.

## Limitations

- Iframe content is not in the top-level snapshot (an `[iframe …]` line marks where it is). Use `browser_frames` and pass `frameId`. Each frame's own site must be on the allowed list, so apps that render in a different host (e.g. Salesforce managed packages on `*.vf.force.com`) need that host added in the popup. Open shadow DOM is traversed.
- Clicks and keys are synthetic events; a few sites ignore those. `browser_key` supports single keys, not combos.
- One browser and one Claude Code session can drive the bridge at a time (port 17655; change with
  `FIREFOX_AGENT_PORT` on the server and *Port* in the popup).
- The popup UI is plain and was checked by reading, not by automated tests (the tools cannot open extension pages).

## Making it permanent

Zen is built on release Firefox (Gecko 160 here), which normally only keeps *signed* add-ons, so a temporary
add-on has to be re-loaded after each restart (the popup settings may or may not survive; not verified).
To install it for good, get a free signing key at addons.mozilla.org (Developer Hub → API keys), then:

```sh
npx web-ext@10 sign --source-dir extension --channel=unlisted \
  --api-key=<JWT issuer> --api-secret=<JWT secret>
```

Open the resulting `.xpi` in Zen. The manifest already declares no data collection.

## Development

```sh
cd server && npm install
npm run e2e        # real headless Zen + temporary profile + local fixture site; 31 checks
npx web-ext@10 lint --source-dir ../extension
```

`npm run e2e` never touches your own Zen profile or the internet. Use `-- --browser <path>` to test another Gecko binary.
