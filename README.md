# ARIS for Windows

![ARIS blue orb](assets/icon/aris-orb.png)

ARIS is a Windows desktop assistant with a compact floating island, voice input, and optional desktop actions. Speech, the transcript, and ARIS's response appear in the island, which expands to fit its content.

## Features

- Wake ARIS with a configurable global keyboard shortcut; press **Esc** to stop the active turn.
- Transcribe speech locally with Whisper and show the recognized words in the island.
- Choose Gemini, Anthropic, OpenAI API, or a local OpenAI-compatible model endpoint.
- Configure model IDs, provider keys, shortcuts, a speech dictionary, and conversation history in Settings.
- Open known Windows apps and websites directly for clear launch requests.
- For an explicit desktop task, inspect a temporary screenshot and Windows accessibility controls, then perform requested clicks, typing, scrolling, and key presses. Consequential actions require approval.

ARIS does not continuously capture the screen. During a requested desktop task, the screenshot is sent to the selected model provider for that task step and then removed from temporary storage. Review the screen before asking ARIS to interact with apps that contain sensitive information.

## Build and run

Requirements: Windows 10 or 11, Node.js LTS with npm, and the .NET Framework 4.x compiler available on Windows.

```powershell
npm ci
npm run native:windows
npm run typecheck
npm run build
npm run dev
```

To build the Windows installer:

```powershell
npm run package:windows
```

The installer is written to `release/`. Use ARIS Settings to select a provider, enter its API key, and choose a model ID. Provider accounts and API usage are handled by their respective providers. ARIS stores its settings, keys, history, dictionary, and logs in `ARIS-data` beside the installed application.

## Privacy and security

- API keys and conversation history are local app data; they are not part of the source tree.
- Keep `.env`, `ARIS-data`, logs, temporary screenshots, and local settings out of version control.
- If a key is exposed, revoke it with the provider and create a replacement.
- Read [SECURITY.md](SECURITY.md) before reporting a vulnerability.

## License

ARIS is licensed under MIT. See [LICENSE](LICENSE). Whisper components retain their upstream license notices under `native/`.
