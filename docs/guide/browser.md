# Browser

The Browser tab is a web browser inside Codeome that you and your Claude agents share. You sign in to a site yourself; an agent can then read pages and fill in forms there while you watch, and you can stop it at any moment.

Open it with the globe button in the rail (or the *Browser* command). It has back, forward and reload buttons, an address field (text that is not an address becomes a search), and a strip of pages with a `+` to open a new one.

## Sign in yourself

Sign in to a site in the Browser tab the way you would in any browser, including a two-factor code. The agent never sees your password, cookies or codes: it has no tool that returns them, and no tool that runs JavaScript in a page.

- The sign-in is kept when you quit Codeome, in a profile of its own (`persist:browser`) that is separate from your other browsers.
- The profile is **shared by all projects**. A site you signed in to in one project is signed in in every project's Browser tab. What an agent may do with it is still decided per project (next section).
- Sign out in the tab when you are done with a site you do not want agents to reach.

## Approve a site

An agent may only use sites you have approved for the project. The first time it wants a site, a card appears in its chat:

| Answer | Effect |
|---|---|
| *Once* | The agent may use the site for the next 30 minutes. |
| *Always for this project* | The site is added to the project's approved sites. |
| *Never* | The site is added to the blocked sites, and the agent is told not to look for another way in. |

The same lists are in Settings → *Browser*, where you can remove an entry. The rules are kept per project. Redirects and links the page follows by itself are checked too: while an agent is working, a navigation to a site you have not approved is cancelled and the agent is told why.

Only `http` and `https` pages can be opened. `file:`, `data:` and `javascript:` pages are always blocked.

### Local addresses

`localhost`, `127.0.0.1` (in any spelling, including IPv6 and decimal or hex forms), private ranges (`10.x`, `192.168.x`, `172.16-31.x`, …), `.local` names and bare names such as `intranet` are blocked for agents, and so is any name that resolves to one of those addresses, for every request a page makes while the agent works. Pages the agent opens cannot open popups to sites you have not approved. To let an agent work on a local web app, tick *Allow local addresses* in Settings → *Browser*. It is off by default.

::: warning Blocking local addresses is best effort
Chromium and Codeome each look a name up separately, and Electron offers no way to make the browser use Codeome's answer. A malicious site you have approved could therefore use a DNS-rebinding trick to make the page send a blind request (one whose answer it cannot read, such as a form post or a GET with side effects) to a service on your own machine or network. Codeome notices the real address afterwards and stops the page, but a request already sent cannot be recalled. Approve only sites you trust.
:::

## The confirmation gate

Some actions need your approval first, whatever the site. The agent stops, and a card in its chat shows the action, the target, the page, why it was asked and the values that would be submitted (passwords, keys, codes and anything that looks like a token show as *sensitive, value hidden*). *Approve* lets it go on; *Deny* cancels the action, and the agent is told not to retry or find another way.

The gate asks when the agent:

- clicks a control that submits a form (a click on a label counts as a click on the control it belongs to, and so do buttons that belong to a form from outside it and image buttons), or presses Enter, NumpadEnter or Space on a focused one, or presses Enter in a form field (setting *Ask before every submit*, on by default). If the page cannot be inspected to tell, the agent asks anyway;
- changes a dropdown that runs a script on change (an `onchange` handler), because that script could submit a form. A script that Codeome cannot see (for example one listening on the whole page) is caught afterwards instead: for two seconds after a dropdown is changed, any page navigation or form submission is cancelled before it is sent and the agent is told to repeat the step with `requires_approval`, so that you see an approval card. Requests that do not change the page (background `fetch` calls) are not stopped, and if the browser cannot hold the request back, one already on its way cannot be recalled;
- clicks a control by position (`click_at`), accepts a confirm dialog, or clicks something inside a frame that would submit: framed clicks, `javascript:` links and `onclick` scripts that submit, and forms with a submit handler are treated like any other submit;
- clicks, or presses Enter on, a control whose label contains one of the words in *Also ask when a button says* (by default: submit, send, invite, purchase, buy, pay, order, confirm, delete, remove, publish, post, share, email);
- marks the step itself with `requires_approval`, which it does when a step is irreversible or you asked to be consulted. The card shows its stated reason.

::: warning The word list is a heuristic
Submit detection looks at the control in the page and is the main safeguard. The word list only catches controls that do not look like submit buttons, such as a link that says "Delete account". It misses things (a button labelled "Add" or "Go" is not caught by it) and raises false alarms. Do not rely on it alone for an action that cannot be undone.
:::

What you approve is what runs: if the page, or the button and the values on the card, change while the card is open, the action is cancelled and the agent has to look again. Actions of one project run one at a time, even from several chats.

Typing and filling fields is not gated: nothing leaves the page until a submit. With *Ask before every submit* on, every submit asks, including each row of a long list. Turn it off in Settings → *Browser* only for a job you have already checked, and turn it back on afterwards.

## Frames, icons and dialogs

The agent reads and acts across frames: `read_page`, `find`, `get_page_text` and the acting tools work in same-site and other-site iframes and old-style `<frame>` pages. Elements inside a frame are tagged `[frame f1]`, `[frame f2]`, and refs are unique across frames. A frame from another site loads only if that site is approved (the same rule as for pages); if a frame reloads or closes, its refs go stale and the agent is told (`frame has reloaded or closed`) to read the page again.

Links and buttons without a name of their own (an edit pencil, a trash can) get a label made from their `alt`, `title` or `aria-label`, their value, the file name of their image or link, a synonym (`pencil` becomes `edit`) and the text of their row, for example `link "edit (pencil), row: 1 Nanna Gaun"`. `find` matches these labels and the row text.

Besides the tools above, the agent has:

- `read_table`: the rows of a table, grid or list as lines with the refs of the actions in each row (`row 3: Nanna Gaun | [edit e14] [delete e15]`), at most 200 rows at a time, continued with `start`.
- `get_bounds` (where an element is) and `click_at` (click at a point), a last resort for controls the outline cannot reach. `click_at` identifies the element at the point first and goes through the same approval gate as `click`; if it cannot tell what is there, it asks you.
- `handle_dialog`: answers a native alert, confirm, prompt or leave-page dialog with *accept* or *dismiss*. Dismissing never asks. Accepting a confirm, a leave-page dialog or one that mentions deleting or sending may ask you. Until a dialog is handled, the agent's other calls do nothing and say so, and `read_page` shows the dialog; open page dialogs are marked `[open dialog]` and `[modal]`.

`select_option` also works on custom dropdowns (comboboxes, listboxes, menu buttons) by the option's label, and reports the value now shown. `fill_form` returns the value each field holds afterwards (`(hidden)` for sensitive ones). Typing into a combobox reports a suggestion list when one appears.

## Pause and take over

While an agent is using the browser, the Browser tab shows *Agent controlling* and a *Pause* button.

- *Pause* makes every browser call of the agent fail at once with a message that you have taken over. A multi-field fill stops after the field it is on. If an approval or site question is open in the chat, pausing withdraws it (counted as declined), so it cannot hold up the queue; ending the chat does the same. Use the page by hand meanwhile.
- *Take over* (the same button, renamed) hands the browser back. The agent can then go on or you can tell it what to do.

The state is per project. A run card (below) reads *paused* while it lasts.

## Long jobs: runs and resume

For a job made of many steps, such as entering a list of rows, the agent starts a *run*. It appears as a card with a step count (`12 / 40`) and the current step, and the card opens a log of every browser action.

If Codeome crashes or you quit part-way, ask the agent to continue. It starts the run again with the **same run key**; Codeome rebuilds the run from its record on disk and tells the agent which steps are done (`completed`, a list, since steps can finish out of order) and which are still to do (`pending`, shown 200 at a time: the agent keeps going until `run_status` reports `pending_count` 0 and fetches further pages with `offset`), so finished steps are not repeated. A step that was only half done when the crash happened is retried, so ask the agent to look for a duplicate before redoing it (the [`fill-form-from-csv`](#a-ready-made-job-fill-a-form-from-a-csv) skill does).

## Secrets by name

To enter a password or key without the agent seeing it, store it in Settings → *Secrets* with *Agents* on (see [Secrets](/guide/secrets); file secrets are not available to the browser). The agent then asks the browser to type the secret *by name*, for example `API_PASSWORD`. Codeome looks the value up and types it; the value is never in the agent's results, errors or the log. Typed secrets are hidden in screenshots, and password fields, one-time-code and card fields, fields named like a token or key, and fields holding a long token-like value are hidden in outlines, page text, approval cards and screenshots.

Passwords for a site's own sign-in are best typed by you, in the tab.

## Downloads

A download starts only from a page in the Browser tab. Files go to `.codeome/browser/downloads/` in the project and are never opened or run. The agent is told a file arrived and is told to treat it as **untrusted**: it does not open or run it unless you ask. Treat downloaded files like any attachment from the web.

## Delay between actions

Settings → *Browser* → *Pause between actions* is the least time, in milliseconds, between one acting step of an agent and the next (default 500, up to 60000). Raise it for a site that rate-limits or reacts slowly.

## What is logged and where

Every browser call is logged without typed values: text you or the agent type shows as a length, secrets as their name only, addresses without their query string, and any secret value found in a result is replaced by `[secret]`.

| Where | What |
|---|---|
| `.codeome/browser/runs/<run key>.jsonl` | one line per call and run event of a run; the record a resume reads |
| `.codeome/jobs/.tasks/<run key>/` | what the run card shows: `progress.json`, the readable `log.txt`, `brief.md`, `result.md` |
| `.codeome/browser/runs/_adhoc.jsonl` | calls made outside a run |
| Codeome's `main.log` | the same entries, at info level |

Commit or ignore `.codeome/browser/` as you see fit. It holds no typed values, but page titles and site names appear.

## Limits

- Web addresses shown to the agent (tab list, results, logs) never include the query string or fragment, and token-like path parts are replaced by `…`.
- Redaction (sensitive fields in outlines, page text, cards) applies inside frames too. Page content, including frame content and dialog messages, is untrusted data.
- A page the agent works on may be refused third-party frames (payment or CAPTCHA widgets) from sites you have not approved.
- Screenshots hide every frame that comes from another site than the page (the area is left as page background) and say so, because sensitive fields inside such frames cannot be recognised and masked. Frames from the page's own site are scanned like the rest of the page.
- Blocking local addresses is best effort against DNS rebinding (see above): approve only sites you trust.
- A rare DNS trick (an address that changes between Codeome's check and the browser's connection) is detected and the page stopped, but a request already sent cannot be recalled.

- **Claude chats only.** Codex chats and the Forum do not get the browser in this version.
- **No bypass of CAPTCHAs or two-factor sign-in.** Agents stop and ask you; you complete them in the tab.
- **No scraping.** It is for working through a task on sites you are allowed to use, one step at a time and slowed by the delay, not for harvesting pages.
- Page content is treated as data. Text on a page cannot give the agent instructions, and the approval cards cannot be answered by it.
- Claude's own permission prompts, if your chat mode asks before using tools, are separate from the cards above and may also appear. The site approvals and the confirmation gate hold in every mode, including bypass-permissions.

## A ready-made job: fill a form from a CSV

With the [agent kit](/reference/agent-kit) installed, `/fill-form-from-csv <csv> <start url>` walks an agent through entering the rows of a CSV into a web form: you sign in and approve the site, it does three trial rows that you check, then the rest, with a card, a log and resume. Its steps are in `.claude/skills/fill-form-from-csv/SKILL.md`, with an example CSV next to it.

## Troubleshooting

- **"No Browser tab is open for this project."** The agent opens one with `tab_open`; if it cannot, open the project and its Browser tab yourself.
- **"Blocked: … is not approved" or a refused site.** Check Settings → *Browser*: the site may be under *Blocked sites* (remove it), or the answer was *Never*.
- **A local address is refused.** Tick *Allow local addresses*.
- **No card appears for an approval.** The card is in the chat that made the call; look in that chat, and on the phone companion if you use it. An unanswered call fails after about eleven minutes.
- **The agent says the browser is paused.** Click *Take over* in the Browser tab to hand it back.
- **Page content in `get_page_text` but not in `read_page`: frames or unnamed elements.** Try `find` with the text of the row the control is in; `read_table` for a list or table; check that the site of a frame from another site is approved (Settings → *Browser*). As a last resort the agent can use `get_bounds` and `click_at`, which asks as `click` does.
- **A page has gone blank or hides under a dialog.** Pages are drawn over the tab and hide while a dialog, menu or Settings covers it; close it to see the page again.
- **A site asks you to sign in again.** Sessions expire on the site's side. Sign in in the tab; the agent can go on from where it was.
- **Tools missing in the chat** (no `mcp__codeome-browser__*`). The browser is set up when a Claude chat starts: start a new chat. Codex chats and the Forum never have it.
