const el = id => document.getElementById(id);
const status = text => { el('status').textContent = text; };
let recording = null;
let dictionary = [];

function renderDictionary() {
  const host = el('vocabularyList');
  host.replaceChildren();
  for (const word of dictionary) {
    const chip = document.createElement('span'); chip.className = 'vocabulary-chip';
    const label = document.createElement('span'); label.textContent = word;
    const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '×'; remove.title = `Remove ${word}`;
    remove.addEventListener('click', () => { dictionary = dictionary.filter(item => item !== word); renderDictionary(); });
    chip.append(label, remove); host.append(chip);
  }
}
function addDictionaryWord(value) {
  const word = value.trim().replace(/\s+/g, ' ').slice(0, 60);
  if (!word) return;
  if (!dictionary.some(item => item.toLocaleLowerCase() === word.toLocaleLowerCase())) dictionary.push(word);
  renderDictionary();
  el('vocabularyInput').value = '';
}

function endRecording(message = '') {
  if (recording) recording.classList.remove('recording');
  recording = null;
  document.querySelectorAll('.capture').forEach(button => { button.textContent = 'Record shortcut'; });
  window.arisSettings.captureShortcut(false);
  if (message) status(message);
}
document.querySelectorAll('.capture').forEach(button => button.addEventListener('click', () => {
  if (recording === button) { endRecording('Shortcut recording cancelled.'); return; }
  endRecording(); recording = button; button.classList.add('recording'); button.textContent = 'Press keys…';
  window.arisSettings.captureShortcut(true);
  status('Press the shortcut combination now.');
}));
window.addEventListener('keydown', event => {
  if (!recording) return;
  event.preventDefault(); event.stopPropagation();
  if (event.key === 'Escape') { endRecording('Shortcut recording cancelled.'); return; }
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(event.key)) return;
  const keyNames = { ' ': 'Space', ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down', Enter: 'Return', Backspace: 'Backspace', Delete: 'Delete', Tab: 'Tab' };
  let key = keyNames[event.key] || (event.key.length === 1 ? event.key.toUpperCase() : event.key);
  if (/^(CapsLock|NumLock|ScrollLock|Process|Unidentified)$/.test(key)) return;
  const modifiers = [];
  if (event.ctrlKey) modifiers.push('Control');
  if (event.altKey) modifiers.push('Alt');
  if (event.shiftKey) modifiers.push('Shift');
  if (event.metaKey) modifiers.push('Super');
  if (modifiers.length === 0) { status('Hold Control, Alt, Shift, or the Windows key with the key you want.'); return; }
  const input = el(recording.dataset.capture);
  input.value = [...modifiers, key].join('+');
  endRecording('Shortcut captured. Click Save changes to apply it.');
}, true);

document.querySelectorAll('.nav button').forEach(button => button.addEventListener('click', () => {
  document.querySelectorAll('.nav button').forEach(item => item.classList.toggle('active', item === button));
  document.querySelectorAll('.page').forEach(page => page.classList.toggle('active', page.id === button.dataset.page));
  if (button.dataset.page === 'history') loadHistory();
}));

window.arisSettings.read().then(s => {
  el('talkShortcut').value = s.talkShortcut || 'Control+Shift+Space';
  el('provider').value = s.provider || 'gemini';
  el('fastModel').value = s.fastModel || '';
  el('strongModel').value = s.strongModel || '';
  el('localUrl').value = s.localUrl || 'http://127.0.0.1:11434/v1/';
  dictionary = Array.isArray(s.dictionary) ? s.dictionary : [];
  renderDictionary();
  for (const provider of ['gemini', 'anthropic', 'openai']) {
    el(`${provider}KeyState`).textContent = s.hasKeys?.[provider] ? 'A key is saved on this device. Enter a new key to replace it.' : 'No key saved yet.';
  }
}).catch(() => status('Could not read current settings'));

el('save').addEventListener('click', async () => {
  if (recording) { endRecording('Finish or cancel shortcut recording before saving.'); return; }
  try {
    const result = await window.arisSettings.save({ provider: el('provider').value, speak: false,
      fastModel: el('fastModel').value, strongModel: el('strongModel').value, localUrl: el('localUrl').value,
      talkShortcut: el('talkShortcut').value, geminiKey: el('geminiKey').value,
      anthropicKey: el('anthropicKey').value, openaiKey: el('openaiKey').value, dictionary });
    if (!result?.ok) { status(result?.error || 'Could not save settings'); return; }
    for (const provider of ['gemini', 'anthropic', 'openai']) el(`${provider}Key`).value = '';
    status('Saved');
  } catch { status('Could not save settings'); }
});

async function loadHistory() {
  const host = el('historyList'); host.replaceChildren();
  try {
    const rows = await window.arisSettings.history();
    if (!Array.isArray(rows) || rows.length === 0) {
      const empty = document.createElement('div'); empty.className = 'empty'; empty.textContent = 'No saved conversations yet.'; host.append(empty); return;
    }
    for (const row of [...rows].reverse()) {
      const card = document.createElement('article'); card.className = 'turn';
      const time = document.createElement('time'); time.textContent = new Date(row.at).toLocaleString(); card.append(time);
      for (const [label, value] of [['You', row.user], ['ARIS', row.reply]]) {
        const title = document.createElement('strong'); title.textContent = label; card.append(title);
        const paragraph = document.createElement('p'); paragraph.textContent = value || ''; card.append(paragraph);
      }
      host.append(card);
    }
  } catch {
    const empty = document.createElement('div'); empty.className = 'empty'; empty.textContent = 'Could not load conversation history.'; host.append(empty);
  }
}
el('refreshHistory').addEventListener('click', loadHistory);
el('addVocabularyWord').addEventListener('click', () => addDictionaryWord(el('vocabularyInput').value));
el('vocabularyInput').addEventListener('keydown', event => {
  if (event.key === 'Enter') { event.preventDefault(); addDictionaryWord(el('vocabularyInput').value); }
});
