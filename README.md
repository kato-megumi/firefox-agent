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
| `browser_text` | Plain visible text; can be limited to one element, or to the text after the last occurrence of a marker |
| `browser_click` / `browser_type` / `browser_key` / `browser_scroll` | Act on an element, given by ref **or by name** |
| `browser_screenshot` | JPEG of the visible area; supports `maxWidth` downscaling and `clipRef`/`clip` cropping |
| `browser_element_src` | Return the `src` or `href` of a snapshot element (nearest `<img>` inside it, or the element itself) |
| `browser_fetch_image` | Fetch an `http(s):` or `blob:` URL on an allowed host; returns image content or writes to `saveTo` |
| `browser_paginate` | Click a next/previous control N times in one call and collect an excerpt of each page (waits for each page to settle) |
| `browser_frames` | List a tab's iframes; pass the `frameId` to snapshot/text/click/type/key/scroll/wait to work inside one |
| `browser_wait` | Wait until text appears and/or disappears and/or the page stops changing, and optionally return the text |

### Fewer calls per task

- **By name instead of by ref.** `browser_click`, `browser_type`, `browser_key` and `browser_scroll` take
  `name` (and optionally `role`) instead of `ref`: `browser_type {name: "Search", text: "…", submit: true}`.
  No snapshot first. Names are matched against the same controls a snapshot lists (case-insensitive, exact
  match preferred, else "contains"), so this reaches nothing a snapshot would not show; password and card
  fields are refused exactly as before. If the element is not there yet it keeps looking for a few seconds.
  If several match, the error lists them with refs rather than guessing.
- **Outline in the same call.** `browser_open`, `browser_navigate`, `browser_click`, `browser_type` and
  `browser_key` accept `snapshot: true` and return the page outline once the page has settled. If the page
  ended up on a site that is not allowed, the action's result still comes back and the outline is withheld.
- **Wait, then read.** `browser_wait` takes `text` (appears), `gone` (disappears) and `settleMs` (page text
  unchanged for that long, i.e. a streamed reply has finished); `read: true` returns the text in the same
  call, and `from` starts it at the last occurrence of a marker (the newest reply in a chat).

## Skills (ready-made recipes)

`.claude/skills/` holds three Claude Code skills that use these tools to put a question to a chatbot you are
signed in to, then bring back the answer: `ask-gemini`, `ask-chatgpt`, `ask-claude`. Each is four or five tool
calls. The site has to be on the allowed list first. They send only the question you gave, because those are
third-party services. Each file records what was checked on the live site and what was not, and on which kind of account (ChatGPT
was checked on a Free plan, claude.ai and Gemini on work accounts). They cover choosing a model or effort level
where the page offers one (claude.ai does, ChatGPT Free has a "Think" toggle, Gemini showed none). What a page
offers depends on the plan, so the skills tell Claude to read the page rather than assume.

## Several Claude Code sessions at once

Every session starts its own copy of the server, but the extension can only connect to one port. So the
copies cooperate: the first one to bind the port is the **hub** (it talks to the extension); the others
join it at `/proxy` and forward their tool calls through it. `browser_status` tells you which you are
(`"session": "hub"` or `"shared via hub"`).

If the hub's session ends, another session takes over the port within a few seconds and the extension
reconnects on its own. Calls in flight at that moment fail with a "went away, try again" error (clicks and
typing are not retried automatically, since they may already have happened). Nothing is lost on the browser
side: the allowed sites, the tabs the agent opened and the element refs all live in the extension and the page.

## Safety model

The extension can see every site you are logged in to, so it is deliberately restrictive:

- **Per-site allowlist.** Nothing works until *you* allow a site in the popup. Tabs on other sites
  are hidden from the agent (only counted), and every action re-checks the site at the moment it runs.
  The agent cannot change the list.
- **Kill switch.** *Agent control enabled* in the popup disconnects it immediately.
- **Localhost only, authenticated.** The server binds `127.0.0.1`, accepts only connections whose
  `Origin` is a browser extension (websites cannot forge this) and whose `Host` is localhost
  (DNS-rebinding), and requires the shared token, which lives in `~/.config/firefox-agent/token` (mode 600).
- **Sessions join through `/proxy`.** That door refuses any connection that carries an `Origin` header (every
  browser sends one, so no website and no extension can use it), checks `Host`, and needs the same token.
- **No passwords.** `browser_type` refuses password, card-number and one-time-code fields, and
  snapshots never print their values. Sign in yourself, then hand over.
- **Login redirects.** If an SSO redirect lands on a site that is not allowed, the agent is locked out
  of that page by design. Sign in yourself; once you are back on an allowed site it carries on.
- **Prompt-injection hygiene.** Page content is labelled untrusted in tool output and the tool
  descriptions tell the model never to follow instructions found in it. That reduces the risk but does not remove
  it — only allow sites you trust, and keep sensitive sites (mail, banking, admin consoles) off the list.
- No raw JavaScript execution, no cookie access, and no extension file access: those are intentionally not offered (`browser_fetch_image` with `saveTo` writes only the fetched asset into an existing directory supplied by the MCP caller).

## Limitations

- Iframe content is not in the top-level snapshot (an `[iframe …]` line marks where it is). Use `browser_frames` and pass `frameId`. Each frame's own site must be on the allowed list, so apps that render in a different host (e.g. Salesforce managed packages on `*.vf.force.com`) need that host added in the popup. Open shadow DOM is traversed.
- Clicks and keys are synthetic events; a few sites ignore those. `browser_key` supports single keys, not combos.
- One browser at a time (port 17655; change with `FIREFOX_AGENT_PORT` on the server and *Port* in the popup,
  and use the same port in every session). Sessions share the same tabs and the same allowlist: one session
  can close a tab another opened, and two sessions driving the same page at once can step on each other.
- A hub that is stuck rather than ended still holds the port; the other sessions say it is not responding and
  the way out is to end that session. Copies of this server from before sharing existed cannot be joined
  either: a session started next to one reports the port as in use by a program it cannot share through, and
  takes over automatically once that copy exits.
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
npm test           # fast unit tests (captureGeometry, fetch-image path/URL checks)
npm run e2e        # real headless Zen + temporary profile + local fixture site
npx web-ext@10 lint --source-dir ../extension
```

After you change extension code, reload the extension in `about:debugging` (and reconnect the MCP server). Zen
serves a temporary add-on's files from disk, so until you do, new pages get the new content script while the
background script is still the old one, and calls between them fail (a wait then reports the last error).

`npm run e2e` never touches your own Zen profile or the internet. Use `-- --browser <path>` to test another Gecko binary.
