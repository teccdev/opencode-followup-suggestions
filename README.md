# opencode-followup-suggestions

Ghost-text follow-up suggestions for the OpenCode Web and Desktop composer.

When an assistant reply finishes, the empty composer shows a dim suggestion for what you might send next. Press `Tab` to insert it as a draft, `Alt+Backspace` to dismiss it for this turn, or just start typing. Nothing is ever sent automatically. Clear the input before the next turn and the suggestion comes back.

Suggestions come from the session's own model, using the end of the last assistant reply plus a sample of your recent short replies so the wording matches your usual tone.

## How it works

- Psychoscript GUI plugin (`./gui-experimental`). Requires OpenCode 2.6.6+ and GUI contract 1.22.
- Runs after a turn ends, and on session open, reload, or switch when `predictOnOpen` is enabled. The composer shows `Finding a follow-up…` while it waits.
- Makes one stateless `POST /api/experimental/generate/text` request with the session model at the lowest reasoning variant it supports. Nothing is added to the conversation.
- The prompt contains the instruction, your last message clipped to 250 chars, and the last 1800 chars of the assistant reply. It does not send the full transcript.
- Style examples are pulled from up to 20 recent root sessions. It keeps single-line user replies up to 120 chars, skipping each session's first prompt, slash commands, punctuation-only messages, and duplicates. Up to 24 examples go into the prompt for tone, casing, punctuation, and phrasing. The list is cached in the plugin host store for 5 minutes.
- Renders the result with `Composer.SetGhostText`, so typing hides it. Stale results are dropped on a new turn, session switch, revert, or compact.
- Listens with `Server.OnEvent("session.")` and no cross-server filter, which the Web host allows. Child sessions are skipped.

## Install

Paste this repo link and tell your agent to do it because you're lazy.

Or if you want to do it the old fashioned way:

Clone the repo:

```sh
git clone https://github.com/teccdev/opencode-followup-suggestions.git
```

Then add the directory to the `plugins` array in your global `opencode.json` or `opencode.jsonc`:

```jsonc
{
  "plugins": [
    "/absolute/path/to/opencode-followup-suggestions"
  ]
}
```

Restart OpenCode (or the desktop app) and open the Web UI. Approve the plugin's `server-write` trust prompt, then reload the page once so the bundle loads. Editing the plugin source changes its revision, so you will see the trust prompt again after changes.

## Options

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-followup-suggestions",
      "options": {
        "acceptKey": "tab",
        "dismissKey": "alt+backspace",
        "suggestKey": "mod+alt+s",
        "showAcceptKey": true,
        "predictOnOpen": true,
        "loadingText": "Finding a follow-up…",
        "styleExamples": 24,
        "styleMaxChars": 120,
        "styleSessions": 20,
        "timeoutMs": 30000,
        "debug": false,
        "enabled": true
      }
    }
  ]
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `acceptKey` | `"tab"` | Key that accepts the suggestion. Set to `"none"` to disable. |
| `dismissKey` | `"alt+backspace"` | Key that dismisses the suggestion for the current turn. Set to `"none"` to disable. The Web UI consumes `Escape` before plugins see it, so the default avoids it; use `"escape"` if your host passes Escape through. |
| `suggestKey` | `"mod+alt+s"` | Key that requests a suggestion manually (`Ctrl+Alt+S` on Linux/Windows, `Cmd+Option+S` on macOS). Set to `"none"` to disable the key; the palette command stays. |
| `showAcceptKey` | `true` | Show the accept key hint after the ghost text, like `[Tab]`. |
| `predictOnOpen` | `true` | Also predict when an idle session with an assistant reply is opened, reloaded, or switched to. |
| `loadingText` | `"Finding a follow-up…"` | Status ghost text shown while a prediction is running. Set to `""` to hide it. |
| `styleExamples` | `24` | Number of recent short user replies included as style examples (0–100). Set to `0` to disable style matching. |
| `styleMaxChars` | `120` | Maximum length of a past user message that counts as a short reply (20–500). Longer and multi-line prompts are ignored. |
| `styleSessions` | `20` | Number of recent root sessions scanned for style examples (1–50). Each session's first prompt is always ignored. |
| `timeoutMs` | `30000` | Timeout for the prediction request (1000–300000). |
| `enabled` | `true` | Turn automatic suggestions on or off. The manual command still works when off. |
| `debug` | `false` | Log plugin decisions to the browser/app console. |

You can also trigger a suggestion with `Ctrl+Alt+S` (`Cmd+Option+S` on macOS) or the **Suggest a follow-up prompt** command in the palette. The palette command shows `Finding a follow-up…` immediately and reports a toast if there is no assistant reply yet or the model returns nothing.

## Notes

- Style matching reads session history through the local OpenCode server and sends up to `styleExamples` short prompts to the session's model provider as part of the prediction request. Set `styleExamples: 0` to keep your prompts out of the request.
- No suggestion is generated for a brand-new empty session or while the session is busy.
