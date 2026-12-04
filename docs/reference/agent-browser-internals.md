# Agent browser internals

Developer notes for the Browser tab and the tools Claude agents use in it. For using it, see [Browser](/guide/browser).

## Architecture

```
Claude chat ── stdio ──> browser-mcp.js ── unix socket ──> broker ──> browser-policy.js (rules)
 (--mcp-config)           (one per chat)   (token per chat)    │
                                                               ├──> browser-cdp.js ──> WebContentsView (persist:browser)
                                                               └──> browser-runs.js ──> .codeome/browser, .codeome/jobs/.tasks
```

| Piece | File | Does |
|---|---|---|
| Pane | `main/browser.js` | `WebContentsView`s laid over the tab, one per page, in the `persist:browser` session; sandboxed, no preload. Normalizes addresses (http/https only), saves downloads, calls a navigation guard. |
| CDP layer | `main/browser-cdp.js` | In-process DevTools protocol over `webContents.debugger`: outline with refs, click, type, select, scroll, wait, screenshot, console and network logs. Takes a debugger-like object, so tests use a fake. |
| Broker | `main/browser-broker.js` | Authenticates a call, runs the pipeline below, holds the `tools` table. Decides nothing itself. |
| Policy | `main/browser-policy.js` | Site rules, gate, pause, delay, secrets, redaction, `guard`. |
| Runs | `main/browser-runs.js` | `run_*` tools; the resume record and run card files. |
| MCP relay | `main/browser-mcp.js` | Dependency-free stdio MCP server: `tools/list` and `tools/call` are forwarded to the broker. No logic. |
| Wiring | `main/main.js` ("Agent browser broker") | Creates policy, runs and broker; writes a per-chat MCP config; revokes on chat exit. |
| Renderer | `renderer/js/browser.js`, Browser section of `renderer/js/settings.js` | The tab (toolbar, pages, *Agent controlling*, Pause), and the per-project settings. |

Per chat, `browserMcpConfig` registers a random token with the broker and writes a `0600` config file with `BROWSER_SOCKET`, `BROWSER_TOKEN` and `BROWSER_PROJECT`; `chat.buildArgs` passes it as `--mcp-config`. The MCP server runs as the app binary with `ELECTRON_RUN_AS_NODE=1`. Forum chats and Codex sessions get no config. The socket lives in a `0700` folder under the temp dir.

Settings are stored in the app config as `browserPolicy[<project path>]`: `{ allow, never, allowLocal, gateEverySubmit, keywords, patterns, delay }`. `settingsOf` fills defaults and drops bad values. `patterns` (extra gate regexes) has no UI yet; it is read from the config.

## Request flow

Every call goes through `call()` in the broker, in this order. The first failure ends the call with an error, which is logged.

1. **Authenticate**: the token must exist and its project must equal the request's `project`.
2. **Paused**: a project the user has taken over refuses at once. From here to the handler, every wait (queue, delay, site question, approval card) is followed by `shouldStop()`: a paused project or a revoked token (the chat ended) stops the call there (and both also withdraw the project's or chat's open cards: `policy.cancelAsks` answers them as declined and `deps.dismiss` asks the chat to remove the card, so a pending question cannot hold the queue; `exclusive()` always releases in a `finally`), and the same callback is passed into the CDP calls so a single `type` stops between its clear and insert steps.
3. **Required arguments** from the schema; `policy.begin` (drives the *Agent controlling* badge).
4. **Queue and delay**: `act` tools of one project run one at a time, in arrival order (`exclusive()` in the broker), so two chats cannot interleave actions. Each queued action then waits until `delay` ms after the previous one ended.
5. **Site check**: the address the tool touches (`tool.url(args)`, normalized by the host) or, for `page` tools, the page now showing, goes to `policy.checkSite`. It may ask the user (Once / Always / Never). Local, non-http(s) and *Never* sites fail.
6. **Target**: refs are resolved to role and name for the log and the gate; for click, and for Enter, NumpadEnter and Space, the page itself reports whether the control submits a form (`inspect`, `inspectFocus`). For `select_option` and `fill_form` dropdowns, `inspectChange` reports whether choosing could run a script (see below). If the page cannot be asked, the answer is `{ unknown: true }` and the gate asks: it fails closed.
7. **Gate**: `policy.gate`; may ask the user to approve.
8. **Paused again, then verified**: the user may have paused (or the chat ended) while a card was open. Then the approval is bound to what was checked: the active page id and URL and the inspected target (including the values on the card, and which DOM node each ref names) are read again, and any difference aborts the call with `Aborted: the page changed…`, nothing done.
9. **Secrets**: `secret` names become values here (`withSecrets`), in the main process, and go only to the handler.
10. **Handler**. A string result, or `{ text, page: true }` for text from a page, which is wrapped in `<untrusted_page_content>` with a reminder that it is data.
11. **Redact and log**: results, errors and the log entry pass through `policy.redact`; typed values are replaced by lengths. Every address that leaves the main process (tabs, results, find, network, console, errors, notes, log) goes through `safeUrl()` / `scrubUrls()` (`main/browser-url.js`): no query, fragment or login, and path segments that look like tokens (24+ of `[A-Za-z0-9_-]`) become `…`. Download and blocked-navigation notes are appended; `policy.end`.

All of it runs in the Electron main process, so it holds in every chat permission mode. Nothing depends on Claude's permission prompts.

## Frames, sessions and refs

`browser-cdp.js` keeps one page session and, for each out-of-process frame, a frame session. `attach()` calls `Target.setAutoAttach` with `flatten: true` on the page; `onAttached` records each `iframe` target (`targets`, keyed by session id), enables `Page`, `DOM`, `Accessibility` and `Runtime` on it and asks it to auto-attach its own children. `onDetached` drops the session and every ref, mask and fill mark that belonged to it. Frames in the page's own process come from the pierced DOM and `Page.getFrameTree`. Both kinds are walked by `snapshot()` and tagged `f1`, `f2` in order of first sight (`tagOf`).

Nodes are keyed `sid:backendNodeId` (`nodeKey`), and each key gets one ref from a single counter, so refs are unique across frames and stable across snapshots. A ref stores its `sid`; `resolveRef` refuses one whose session has gone (`frame has reloaded or closed`), and a navigation attaches a new session with new refs. Commands for a ref go to its session through `sendTo(sid, ...)`. `getBounds` adds the frame offset (`frameOffset`) to the box model to give page coordinates. A cross-origin frame is still a navigation of the page: the net guard checks its host like any other.

`hitTest(x, y)` backs `click_at` and `inspectAt`: `DOM.getNodeForLocation` in the page, and while the node is an `IFRAME` or `FRAME` with a frame session, again in that session with the point moved by the iframe's box. A frame without a session, or any failure, returns null, which the gate treats as unknown and asks.

Derived labels (alt, title, aria-label, value, image or link file name, `ICON_SYNONYMS`, row text) are built in `snapshot()` for unnamed interactive elements and the gate sees the same label from `INSPECT_FN` (`label`, `row`, `code`), so keywords such as "delete" match an icon-only link.

**Native dialogs.** `Page.javascriptDialogOpening` and `Closed` fill the `dialogs` map. A page with a dialog open answers no DOM, Runtime or Input command, so the broker checks `session.dialog()` before any `page` tool except those in `DIALOG_OK` and returns `Nothing was done: ...`; acting calls race the page against the dialog (`raced`) and return the dialog instead of hanging; `read_page` prints it at the top. `handle_dialog` answers through `Page.handleJavaScriptDialog`.

**Gate extensions** (`gateDecision`): `click_at` is gated like `click` on the element hit-tested at the point (`inspectAt`); `handle_dialog` with `dismiss` never asks, `accept` asks for a confirm, a `beforeunload`, or a message that matches the keywords; `INSPECT_FN` also reports `formHandler` (a form with `onsubmit` or a submit listener), `posts` (an `onclick` or `javascript:` address calling `submit()`, `requestSubmit()` or `__doPostBack()`) and image inputs, each treated as a submit. Screenshots hide `iframe`/`frame` elements the page cannot vouch for (see Sensitive fields).

## Add a tool

1. **Entry in `tools`** (`main/browser-broker.js`):

   ```js
   hover: { description: 'Move the pointer over an element.', page: true, act: true,
     schema: acting({ ref: REF }, ['ref']),
     async handler(a, { session }) { await (await session()).hover(a.ref); return `Hovered ${a.ref}.`; } },
   ```

   - `schema` is JSON Schema; use `obj`, `acting` (adds `requires_approval` and `reason`) and `required`. The schema is what the agent sees in `tools/list`.
   - `page: true` makes the site check use the page now showing. `url(args)` instead gives the address the tool opens. Set one of them for anything that touches a page, or the site check will not apply.
   - `act: true` for anything that changes the page: it is rate-limited by `delay` and can be gated. Reading tools stay without it.
   - The handler gets `(args, ctx)` with `ctx.session()` (CDP layer), `ctx.host`, `ctx.runs`, `ctx.project`, `ctx.chatId` and `ctx.checkPaused()`. A handler with several steps calls `checkPaused()` between them. Throw an `Error` with a clear message to fail. Return `{ page: true, text }` for anything that came from a web page.
2. **CDP method**, if the tool needs a new page operation, in `main/browser-cdp.js`, with a fake-debugger test in `test/browser-cdp.test.js`.
3. **Policy hooks**: decide whether the new tool can submit or send. If so, `gateDecision` in `main/browser-policy.js` must cover it (today `click` and `press_key` Enter are inspected; others rely on `requires_approval`). If it takes a value from the agent, add its field to `LENGTH_ONLY` or handle it in `logArgs`, and to `withSecrets` if it can take a secret.
4. **Tests**: `test/browser-broker.test.js` (schema, errors, policy order, redaction), `test/browser-policy.test.js` for new rules, `test/browser-mcp.test.js` only if the relay changes.
5. **E2E**: add a check to `test/browser-e2e.js` (`npm run test:browser-e2e`) when the tool acts on a real page.
6. Mention it in [Browser](/guide/browser) if users can notice it.

## Add a gate pattern

- A word that should always ask: add it to `DEFAULT_KEYWORDS` in `browser-policy.js`. Words match at the start of a word in the control's label (`order` matches "Order now", not "reorder").
- A rule that is more than a word: add a branch in `gateDecision`, returning `{ needs: true, why }`. `why` is shown to the user. `target.info` carries `{ tag, type, role, text, submit, form }` read from the page; prefer that over label text.
- A user-set rule: `patterns` in the project's `browserPolicy` (regexes tested against `role + label`, case-insensitive, 50 at most, each under 200 characters).
- Test it in `test/browser-policy.test.js` with `gateDecision`, including a case that must **not** ask. The keyword rule is a heuristic: keep the submit-control test as the main rule.

## Files and tests

| Source | Tests |
|---|---|
| `main/browser.js` | `test/browser.test.js` |
| `main/browser-cdp.js` | `test/browser-cdp.test.js` |
| `main/browser-broker.js` | `test/browser-broker.test.js` |
| `main/browser-policy.js` | `test/browser-policy.test.js` |
| `main/browser-runs.js` | `test/browser-runs.test.js` |
| `main/browser-mcp.js` | `test/browser-mcp.test.js` |
| `main/browser-url.js`, `browser-sensitive.js`, `browser-fs.js`, `browser-net.js` and the review fixes | `test/browser-review.test.js` |
| all of the above, in a real view | `test/browser-e2e.js` |

`npm test` runs the unit tests. `npm run test:browser-e2e` opens a hidden Electron window against a local form and checks that a submit blocks until approved, deny and pause hold, and secrets never reach results or logs (`env -u ELECTRON_RUN_AS_NODE` is already in the script).

## Run files

`run_start` with a key already on disk replays `.codeome/browser/runs/<key>.jsonl` (the truth; a torn last line is skipped) and returns `resumed` and the state of the run. `resumed` is true when any step was recorded, failed ones included (a run with only failed steps keeps its history). Steps can finish out of order, so the answer carries no cursor to trust blindly: `completed` is the explicit sorted list of done or skipped indices (`completed_count` its length), `pending` one page of the indices still to do (failed ones included; `limit` at most 200, `offset` into the list from `run_status`; `pending_count` has the true number and `next_pending_offset` points at the next page, or is null at the end; the agent continues until `pending_count` is 0 and never treats a list shorter than `pending_count` as complete), `next_index` the lowest index not done, and `last_step` only the highest completed index, for information. The agent must skip every index in `completed`. `progress.json` is derived from the jsonl, in the same format as the job progress of `codeome-agent`. Each chat can write only the run it started or resumed. Run keys are `[A-Za-z0-9][\w.-]{0,63}`, and every path is built below the project with symlinks refused.

## Security invariants

Keep all of these. A change that weakens one needs the security review.

- **No cookies, headers or storage tools, and no tool that evaluates JavaScript from the agent.** `get_network` returns method, status and address only; the CDP layer has no call that takes caller-supplied code.
- **Secrets stay in the main process.** The agent gives a name; `withSecrets` resolves it just before the handler. Values never go in an error, a result or a log; `policy.redact` runs on every outgoing text and the log, and `type` marks the field so screenshots hide it. Password values never appear in outlines. File secrets are never offered.
- **Everything the page says is data.** Page text is wrapped and flagged untrusted; downloads are saved under `.codeome/browser/downloads/`, never opened, and announced as untrusted.
- **Scoping by project.** A token is tied to one project; the broker rejects any other. `browser.find(project)` never falls back to another project's pane. Settings, approvals ("Once" included), pause, runs and files are all per project.
- **Enforcement only in the main process.** The renderer shows state and asks; the MCP relay forwards. Neither decides anything, and no rule may depend on a Claude permission prompt.
- **Scope of addresses.** Only http and https; local and private addresses off unless the project opts in. The hostname classifier (`isLocalHost`) understands IPv6 forms, IPv4-mapped / compatible / NAT64 / 6to4 addresses, decimal, octal and hex IPv4, short forms such as `127.1`, a login in front of the host, a trailing dot and punycode, and treats anything it cannot read as local. A session-level `webRequest.onBeforeRequest` hook (`main/browser-net.js`, installed in `browser.js`) sees every request of every frame, subframe, popup and form post: while an agent is working it cancels main-frame and subframe navigations to sites that are not approved (the `guard`), and any request whose host is local by name or resolves (`dns.lookup`, all addresses, cached 10 s) to a local or private address, unless the project allows local addresses. A name that cannot be resolved is refused (fail closed). Popups (`window.open`) run the same guard before a page is created. **Limits, stated plainly:** blocking local addresses is best effort against DNS rebinding. A malicious site the user approved could still make a blind request to a local service (one whose answer the page cannot read, such as a form post or a side-effecting GET), and nothing here can close that. The address we look up and the address Chromium connects to are two lookups, so a rebinding answer can slip through between them. Electron 44 has no `setResolveHostFunction` to pin Chromium's resolution. `onResponseStarted` therefore checks the IP Chromium really connected to and stops the page if it is local, but that cannot undo a request already sent. The guide tells users to approve only sites they trust. The hook is active only while an agent is working (and for a few seconds after), so the user browsing by hand is unaffected; sites that embed third-party frames (payment or CAPTCHA widgets) are refused those frames while an agent works.
- **Dropdowns that submit.** Choosing an option fires `input` and `change`, and a page script can submit a form from those. A `select` whose form or itself has an inline `onchange`, or a `change` listener registered directly on it or its form, is gated like a submit (`inspectChange`; listeners higher up, which frameworks use for delegation, are not examined, or every page would be flagged). Even when not gated, `selectOption` replaces `form.submit()`/`requestSubmit()` and cancels `submit` events during the synchronous dispatch, and and then keeps a hold for `SELECT_HOLD_MS` (2 s): the Fetch domain is enabled for the window and any document request that is a form submission (non-GET) or belongs to the main frame is fulfilled with an empty 204 before it leaves (`onPaused`), `Page.frameRequestedNavigation` and non-GET document `Network.requestWillBeSent` events are counted, and `Page.stopLoading` is sent (a moment later: it crashes Electron from inside the event handler). The call then fails telling the agent to retry with `requires_approval: true`; the retry goes through the gate, and an approved gate (`allowSubmit`, any approved card for these tools) skips the hold. This catches what the gate cannot see, such as a `change` listener on `document`. `fill_form` calls `selectOption` with `wait: false` per dropdown and `settleHold()` once after the last field. Same-document changes (`pushState`, fragments) and `fetch`/XHR are not navigations and are left alone. **Limits:** if `Fetch.enable` fails only the after-the-fact `stopLoading` is left, and a request already sent cannot be recalled; a handler that waits longer than the hold is not seen; a script that writes with `fetch` is not stopped. That is why the gate comes first.
- **Sensitive fields.** One classifier (`main/browser-sensitive.js`) decides, for the outline, page text, approval cards and screenshots: `type=password`; autocomplete `one-time-code`, `cc-*`, `current-password`, `new-password`; a name, id, aria-label, placeholder or label matching token / secret / api key / otp / 2fa / passcode / pin / ssn / card / cvv / iban; or a value that looks like a token (24+ characters of `[A-Za-z0-9_\-.+/=]`, no spaces). They show as `(sensitive, value hidden)` (`(password)` for password fields). Fields the agent filled itself stay visible to it, except password-like ones and ones filled from a project secret; the card and the screenshot have no such exemption. The text a field holds is also left out of the outline's child text and of page text (Chrome mirrors it into a text node and the input's shadow tree). The in-page copy of the rules is generated from the same source and a test keeps them equal. It is a heuristic: a secret in an innocently named field with a short value is not recognised; screenshots cannot mask fields inside cross-origin frames, so they fail closed: `crossOriginFrames()` lists the `iframe`/`frame` elements of the DOM whose frame is not in `Page.getFrameTree` (out-of-process frames are not listed there) or whose origin differs from the page's (`about:blank` and `about:srcdoc` are skipped), each gets `data-codeome-hide-frame` (CSS `visibility: hidden`) for the capture and loses it afterwards, and the result carries a `note` that the broker adds as text next to the image. When the frame tree or an element cannot be read, every frame, object and embed element is hidden. The clicked-control inspection (`INSPECT_FN`) resolves a click inside a `<label>` to `label.control` and uses `.form`, which covers `form="id"` buttons outside their form and `input[type=image]`.
- **Downloads.** Every path component under the project is lstat-checked (a symlink is refused) at each `will-download`, and the file is created with `O_EXCL | O_NOFOLLOW`. Chromium opens it again to write, so a local process of the same user that swaps a link in between could still win.
- **Fail closed.** A question that gets no answer counts as a refusal, and any error in the pipeline fails the call; a paused project refuses before anything runs.
- **Logs carry no typed values**, no query strings and no secret values.
