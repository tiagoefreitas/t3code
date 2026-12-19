# T3 Code Voice on a Mac

The desktop and iPhone apps use the same Mac projects, threads, and approvals. The desktop app can own the regular T3 home. While another T3 desktop owns it, Voice connects as a paired client and waits for the owner to quit. The on-demand Mac helper opens no listening port and never opens the T3 database. Native Codex calls and dictation use the server's own methods when available.

To keep using Voice on its own, leave it running when you quit regular T3. It takes over the same local server address when the previous owner releases it. On a shared home from nightly 6171, Voice defers an optional database index until regular T3 upgrades the database. You can still reopen that home with the older app after quitting Voice.

## Install on the Mac

Use the Mac account running T3 and a checkout with the locked dependencies installed. This build expects Apple Silicon Homebrew Node and Codex under `/opt/homebrew/bin`. Sign in with ChatGPT in the default Codex profile. For Pi calls install [Pi Live Voice](https://github.com/IgorWarzocha/howaboua-agent-stuff/tree/main/packages/pi-live-voice) 0.1.2 in the T3 Pi profile, register the package path in `~/.local/share/t3-pi/agent/settings.json` and sign in to OpenAI Codex in that Pi profile. The installer bundles the extension's conversation engine and keeps its license. Omit `--with-pi` for a Codex-only setup.

```sh
node apps/server/scripts/mac-voice/install.mjs --with-pi
export APP_VARIANT=preview
export T3_VOICE_MAC_ID="$(cat "$HOME/.t3/userdata/environment-id")"
export T3_VOICE_MAC_PUBLIC_KEY="$(cat "$HOME/.local/libexec/t3-code-voice/identity.pub")"
export VITE_T3_VOICE_MAC_ID="$T3_VOICE_MAC_ID"
export VITE_T3_VOICE_MAC_PUBLIC_KEY="$T3_VOICE_MAC_PUBLIC_KEY"
```

Set the native variables when generating the iOS project and the Vite variables when building the desktop renderer. Use the actual environment ID for a custom data directory. Sign and install the preview with its own bundle identifier. Keep `identity.pem` on this Mac. The installer preserves that identity across updates. Changing it requires a new signed app.

To allow voice on one other thread server, also set `EXPO_PUBLIC_T3_VOICE_REMOTE_ID` and `VITE_T3_VOICE_REMOTE_ID` to that server's verified environment ID before bundling. Pair each client directly with both environments. The remote connection needs thread read and operate access. Only the pinned Mac runs the helper. Pairing a remote server this way gives that server no connection back to the Mac.

## Pair and use

Pair the preview with the pinned Mac over a trusted connection. Grant this client `orchestration:read`, `orchestration:operate`, `terminal:read`, and `terminal:operate`. Terminal access allows shell commands on the Mac. Grant it only to a trusted device. Revoking the session removes access.

- For multilingual dictation, choose **Settings → Voice**, select **Codex subscription** on the Mac and confirm. The completed recording goes through the Mac to the Codex transcription service. The resulting text stays in the composer for review.
- To start a live conversation, choose Codex or a Pi model and tap the waveform. You can start in a new, empty thread. Any unsent text or attachments stay in the composer. The microphone beside the waveform is for dictation. Only one can use the microphone at a time.
- During a call, **Mute** pauses your microphone and **Stop** ends the call. Work already accepted by T3 stays in the thread.
- Pi Live Voice uses the Mac's Codex subscription for speech. The thread's current Pi model handles work and keeps its own tools, permissions and usage costs. A busy thread queues a request. A model or session change invalidates the call's binding. Long Pi replies are summarized from clearly marked excerpts and the full answer stays in T3.

The client checks the paired environment and permissions, starts a fixed command in a dedicated terminal, and verifies the Mac's signature before sending encrypted data. The helper exits on shutdown, disconnection, or inactivity. If the Mac, connection, or subscription is unavailable, the client does not send audio to a different provider.
