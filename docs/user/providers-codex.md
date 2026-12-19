# Codex

T3 Code runs OpenAI's Codex CLI on your environment and uses the CLI's own sign-in.

## Set up Codex

Click **Set up** next to Codex on the Welcome page, or **Add provider → Codex → Sign in to Codex** in **Settings → Providers**. T3 Code installs the Codex CLI if it is missing, then signs you in.

- **Same computer**: OpenAI's sign-in page opens in your browser. Sign in with your ChatGPT account and T3 Code updates.
- **Another device**: T3 Code shows a code. Open the link, enter the code, and sign in. The first time, turn on device code sign-in in your ChatGPT security settings.
- **API key**: Pick **API key** as the sign-in method and paste your key.
- **Your own login**: You can also run `codex login` on the environment's machine. To use a custom binary or `CODEX_HOME`, add a Codex instance with **Configure manually**. See [provider setup](./install.md#providers).

If provider status checks time out on a slower machine, set `T3CODE_CODEX_PROBE_TIMEOUT_MS=60000` in the server environment and restart. See [Provider check timeouts](./install.md#provider-check-timeouts).

## Use multiple accounts

Configure multiple CLI logins with a **shadow home** so work and personal accounts can continue the same threads:

```bash
mkdir -p ~/.codex_personal
CODEX_HOME=~/.codex_personal codex login
```

| Instance       | CODEX_HOME path | Shadow home path    |
| -------------- | --------------- | ------------------- |
| Codex Work     | `~/.codex`      | _(leave empty)_     |
| Codex Personal | `~/.codex`      | `~/.codex_personal` |

![Settings → Providers with a Codex instance selected; its CODEX_HOME path and Shadow home path fields are highlighted](./images/provider-instance-card.webp)

- Both instances must share the same **CODEX_HOME path**. Keep the shadow directory fresh—don't copy your full Codex home into it.
- The shadow account needs file-based credential storage (`auth.json`); see [OpenAI's credential storage guide](https://learn.chatgpt.com/docs/auth#credential-storage).
- Use a separate **CODEX_HOME path** (no shadow home) if you want completely isolated sessions.

To switch accounts mid-thread, pick another compatible Codex instance sharing the same **CODEX_HOME path** from the model picker.

## Connect a ChatGPT account

T3 Code can also run its own Codex runtime on a ChatGPT account connection. Open **Settings → Providers → Add provider → Codex** and choose **Connect a ChatGPT account instead**. Connections you made earlier keep working as before.

- **Usage limits**: T3 Code cannot show 5-hour and weekly limits for this connection. **Manage usage** opens shared usage and credits in ChatGPT. Use a Codex CLI subscription sign-in to see limits in T3 Code.
- **Remote sign-in**: If sign-in doesn't return automatically, paste the full `localhost` redirect URL into the sign-in panel.
- **Speed options**: Fast and Ultrafast speeds are not available on this connection. Use the Codex CLI sign-in for them.
- **Use existing CLI** on the connection's settings switches it to the Codex CLI.
- Disconnecting stops running threads while preserving history.

## Features and options

- Choose **Persistent** under **Reasoning** in the model picker to let Codex work longer on a task. This can use up your limits faster. Choose another level to turn it off. Only models and accounts that offer Persistent show it.
- **Image generation**: Supported when your Codex version, model, and account allow it. If disabled in Codex config, add `-c features.image_generation=true` to the instance's **Launch arguments** (applies to new sessions).
- **Async questions**: Codex can ask a question while continuing to work; answer in the question panel (steers the active turn or starts a new one) or dismiss it without sending.
- **App access approvals**: Respond to external app access requests directly in chat (one-time, session, or permanent depending on the tool).
- **MCP OAuth sign-in**: Open **Settings → Tools**, select **Sign in** next to the server, approve in your browser, and paste the final redirect URL into **Finish sign-in** (requires provider management permission).
- **Daybreak**: Models with cyber access programs show a **Cyber Access** option (`Standard` or `Daybreak`, initialized from `daybreak = true` in `config.toml`).
- **Usage limits**: Limit stops display the exhausted window, reset time, and (on workspace plans) whether credits or spend limits need adjustment.
- **Feedback to OpenAI**: Send `/feedback <description>` in an existing Codex thread to upload conversation and Codex logs to OpenAI.

## OpenAI Chrome extension

Using your signed-in Chrome profile via [OpenAI's Chrome extension](https://learn.chatgpt.com/docs/chrome-extension) requires a browser connection for the Codex thread. For remote environments, forward the remote page's port or use a reachable URL—T3 Code's built-in preview browser uses its own separate session.

## Use Daybreak

Models with cyber access programs show a Cyber Access option in the model
options. It starts on Standard, or on Daybreak when `config.toml` in your Codex
home sets `daybreak = true` or the model only runs under Daybreak. Your choice carries
over to new threads. Custom models do not offer it. If Codex rejects a turn
because your login lacks the program, switch Cyber Access back to Standard or
sign in to Codex with an account that has it.

## Voice conversations

In T3 Code Voice, select a project and choose Codex or a Pi model. Press the
waveform beside the [dictation microphone](./voice-input.md) to start talking.
You can start with an empty thread. Any unsent text and attachments stay in the
composer. On Mac you can also press `F8` or use `/voice`. If Codex goes idle,
the next call reconnects to the same thread.

Allow microphone access when the operating system asks. The strip above the
composer shows live captions, mute and stop. On iPhone, leaving the conversation
or putting T3 Code Voice in the background ends the call. Keep the paired Mac
awake and connected. The command palette also provides voice controls on Mac.

The server checks your ChatGPT sign-in and the default Codex route before each
call. API keys and provider overrides are unsupported. The account determines
which voice you hear.

Coding requests go to the thread's selected model. In a Pi thread, the Codex
subscription provides speech and Pi uses its own model, tools and approvals.
The request and answer appear in the conversation and the answer is read aloud.
The app keeps live captions out of the conversation history.
