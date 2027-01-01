(() => {
  const island = document.getElementById('arisIsland');
  const panelEl = document.getElementById('islandPanel');
  const barText = document.getElementById('islandBarText');
  const titleEl = document.getElementById('islandTitle');
  const pillEl = document.getElementById('islandPill');
  const heardEl = document.getElementById('islandHeard');
  const replyEl = document.getElementById('islandReply');
  const actionsEl = document.getElementById('islandActions');
  const stateButtons = Array.from(document.querySelectorAll('.chip[data-state]'));
  const sampleButtons = Array.from(document.querySelectorAll('.sample-btn[data-sample]'));

  const states = {
    idle: {
      bar: 'ARIS ready',
      title: 'Hidden until invoked',
      pill: 'Ctrl+Shift+Space',
      heard: '',
      reply: '',
      actions: false,
    },
    listening: {
      bar: 'Listening…',
      title: 'Local Whisper · On-device',
      pill: 'Esc to stop',
      heard: '"Open Visual Studio Code and maximize it."',
      reply: 'Audio stays on this PC while Whisper transcribes your words.',
      actions: false,
    },
    working: {
      bar: 'Working…',
      title: 'Planning desktop step',
      pill: 'ArisHands.exe',
      heard: '"Find the Send button and click it."',
      reply: 'Checking visible Windows accessibility controls and a temporary screenshot…',
      actions: false,
    },
    needs_attention: {
      bar: 'Needs approval',
      title: 'Confirm screen action',
      pill: 'Auto-cancels in 2:00',
      heard: 'Allow this screen action?',
      reply: 'Click "Send" in the foreground window. Cancel anytime with Esc.',
      actions: true,
    },
    done: {
      bar: 'Done',
      title: 'Action completed',
      pill: 'Temp image removed',
      heard: '"Open Visual Studio Code"',
      reply: 'Opened Visual Studio Code and tucked the island back out of your way.',
      actions: false,
    },
  };

  let sampleTimers = [];
  function clearSampleTimers() {
    while (sampleTimers.length) clearTimeout(sampleTimers.pop());
  }

  function applyState(stateName, overrides = {}) {
    if (!island || !states[stateName]) return;
    const cfg = { ...states[stateName], ...overrides };
    island.dataset.state = stateName;
    if (barText) barText.textContent = cfg.bar;
    if (titleEl) titleEl.textContent = cfg.title;
    if (pillEl) pillEl.textContent = cfg.pill;
    if (heardEl) heardEl.textContent = cfg.heard;
    if (replyEl) replyEl.textContent = cfg.reply;
    if (actionsEl) actionsEl.hidden = !cfg.actions;
    if (panelEl) panelEl.setAttribute('aria-hidden', String(stateName === 'idle'));

    stateButtons.forEach((btn) => {
      const active = btn.dataset.state === stateName;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  stateButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      clearSampleTimers();
      applyState(btn.dataset.state);
    });
  });

  document.querySelectorAll('[data-demo-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      clearSampleTimers();
      const action = btn.getAttribute('data-demo-action');
      if (action === 'allow') {
        applyState('done', {
          bar: 'Approved',
          title: 'Action completed',
          pill: 'Temp image removed',
          heard: 'Screen action approved',
          reply: 'Executed the requested click and cleared the temporary screenshot.',
        });
      } else {
        applyState('idle');
      }
    });
  });

  const flows = {
    launch: [
      [0, 'listening', { heard: '"Open Visual Studio Code."', reply: 'Transcribing locally with Whisper…' }],
      [850, 'working', { bar: 'Launching…', title: 'Direct app launch', pill: 'No screenshot needed', heard: '"Open Visual Studio Code."', reply: 'Matched a known Windows app directly.' }],
      [1900, 'done', { heard: '"Open Visual Studio Code."', reply: 'Visual Studio Code is open.' }],
    ],
    screen: [
      [0, 'listening', { heard: '"Click the Send button."', reply: 'Transcribing locally with Whisper…' }],
      [850, 'working', { heard: '"Click the Send button."', reply: 'Inspecting Windows UI Automation controls and a temporary screenshot…' }],
      [2000, 'needs_attention', { heard: 'Allow this screen action?', reply: 'Click the "Send" button in the active window. Pause before consequential actions.' }],
    ],
    chat: [
      [0, 'listening', { heard: '"Summarize why local STT matters."', reply: 'Transcribing locally with Whisper…' }],
      [850, 'working', { bar: 'Thinking…', title: 'Active provider · Gemini', pill: 'Text only', heard: '"Summarize why local STT matters."', reply: 'Sending only your transcript text—no screenshot captured.' }],
      [2000, 'done', { bar: 'Reply ready', title: 'Text-only response', pill: 'No screen sent', heard: '"Summarize why local STT matters."', reply: 'Audio stays on your PC, starts warm with Whisper, and keeps private dictation offline.' }],
    ],
  };

  sampleButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      clearSampleTimers();
      const steps = flows[btn.dataset.sample];
      if (!steps) return;
      steps.forEach(([delay, stateName, overrides]) => {
        sampleTimers.push(window.setTimeout(() => applyState(stateName, overrides), delay));
      });
    });
  });

  // Copy buttons for build commands
  document.querySelectorAll('.copy-btn[data-copy]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = document.getElementById(btn.dataset.copy);
      if (!target) return;
      const text = target.innerText.trim();
      try {
        await navigator.clipboard.writeText(text);
        const prev = btn.textContent;
        btn.textContent = 'Copied';
        btn.classList.add('copied');
        window.setTimeout(() => {
          btn.textContent = prev;
          btn.classList.remove('copied');
        }, 1800);
      } catch {
        const range = document.createRange();
        range.selectNodeContents(target);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
    });
  });
})();
