# Windows behavior

ARIS runs as a Windows desktop application. The Electron main process owns the tray icon, startup preference, global shortcut, and transparent always-on-top island window. A small native Windows helper captures the virtual desktop, reads visible accessibility controls, and sends pointer and keyboard input for user-requested desktop tasks.

The island starts hidden. Its configured shortcut opens it and starts microphone capture; Escape stops the active turn. Speech is transcribed locally using Whisper. The selected model provider receives text for chat and, when the user explicitly requests a desktop task, a screenshot for the current planning step.

ARIS's settings window includes provider and model configuration, local API-key entry, shortcut editing, speech vocabulary, and conversation history. App settings and user data are stored outside the source files in the `ARIS-data` folder beside the installed app.

Windows 10 and Windows 11 are the target platforms. The installer uses the ARIS orb icon and creates an ARIS shortcut. Build instructions are in [README.md](README.md).
