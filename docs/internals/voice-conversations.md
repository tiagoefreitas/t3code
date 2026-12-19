# Voice conversations

The [shared controller](../../packages/client-runtime/src/voice-mode/controller.ts)
owns a single WebRTC peer per client. The Mac uses Electron media APIs and the
iOS app uses react-native-webrtc. Audio travels between the client and OpenAI.
The T3 connection handles signaling, captions and call state.

Native Codex voice requires permission to operate the thread. The server checks the active
provider binding and resumes the same Codex thread under its current runtime
policy if the provider process went idle. It prevents idle release during a
call. Starting voice from a draft creates the thread in the selected workspace
without sending a message. The server establishes the first Codex binding
under the thread lock. Pi starts its first turn when the call hands work to the
selected model. Dictation has its own control and keeps text editable across
the transition from draft to thread.

The [Codex adapter](../../apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts)
checks the account and default OpenAI route again at call time. A V3 session
uses the account voice and omits the optional workspace startup context.
[CodexVoice](../../apps/server/src/provider/CodexVoice.ts) sends final answers
back for speech. Ending the stream requests a realtime stop. A failed stop
retains provider ownership until termination is confirmed.

A spoken request can steer an active run or start new work. When an unsolicited
native turn starts on an idle thread, the adapter requests interruption and
waits for its outcome. It imports work that already finished and submits the
unfinished request through T3's normal continuation path. This avoids repeating
an action that already completed. The conversation keeps the coding handoff
and result. Temporary captions stay out of the thread history.

## Pi and paired Mac clients

The [Pi Live Voice adapter](../../apps/server/scripts/mac-voice/pi.mjs) uses
the extension's conversation engine with a client-owned WebRTC peer. The Mac
negotiates subscription audio. The [client](../../packages/client-runtime/src/voice-mode/macVoice.ts)
submits each delegation once to the open thread through ordinary T3 message
dispatch. This keeps model selection, tools, queuing and approvals on the thread
server. It also lets a Pi thread on a second paired server use Mac audio without
giving that server a Mac connection. See the [installation guide](../../apps/server/scripts/mac-voice/README.md)
for the build pins and permissions.

Bind a spoken result to its own user message, run, provider thread, provider
instance and model. A different queued turn can complete first. Pi can emit
an unphased final assistant message, so requiring Codex's final-answer phase
for Pi would leave the caller waiting. Ignore partial messages and tool output.
The client sends the speech service the selected answer or bounded excerpts
of a long answer. The full response remains available in the thread.
