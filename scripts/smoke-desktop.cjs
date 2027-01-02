const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repo = path.resolve(__dirname, '..');
const [, , ...args] = process.argv;

if (!process.versions.electron) {
  const [whisper, model, recording] = args.map(file => path.resolve(file));
  assert.ok(whisper && model && recording, 'Pass the native whisper-cli, model, and WAV fixture');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-smoke-'));
  try {
    const prefix = process.platform === 'win32' ? 'win32' : process.platform;
    const extension = process.platform === 'win32' ? '.exe' : '';
    const launcher = path.join(profile, '.local', 'bin', `whisper-cpp-${prefix}-${process.arch}${extension}`);
    const modelDir = path.join(profile, '.cache', 'vibe', 'whisper-models');
    fs.mkdirSync(path.dirname(launcher), { recursive: true });
    fs.mkdirSync(modelDir, { recursive: true });
    fs.copyFileSync(whisper, launcher);
    if (process.platform !== 'win32') fs.chmodSync(launcher, 0o755);
    fs.copyFileSync(model, path.join(modelDir, 'ggml-base.en.bin'));
    fs.mkdirSync(path.join(profile, 'electron'));

    const result = spawnSync(require('electron'), [__filename, profile, recording], {
      cwd: repo,
      stdio: 'inherit',
      timeout: 120_000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `Electron desktop smoke failed (${result.signal ?? result.status})`);
  } finally {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
} else {
  runElectron(...args);
}

function runElectron(profile, recording) {
  const { app, safeStorage, systemPreferences } = require('electron');
  os.homedir = () => profile;
  require('node:module').syncBuiltinESMExports();
  app.setPath('home', profile);
  app.setPath('userData', path.join(profile, 'electron'));
  app.setAppLogsPath(path.join(profile, 'logs'));
  safeStorage.isEncryptionAvailable = () => false;

  // The fixture replaces the OS capture boundary. Chromium's recorder, the WAV
  // conversion, desktop IPC, and the native Whisper process all run normally.
  if (process.platform === 'darwin') {
    const getMediaAccessStatus = systemPreferences.getMediaAccessStatus.bind(systemPreferences);
    systemPreferences.getMediaAccessStatus = type => type === 'microphone' ? 'granted' : getMediaAccessStatus(type);
  }
  global.fetch = async () => { throw new Error('HTTP is disabled in the desktop smoke test'); };

  app.once('browser-window-created', (_event, window) => {
    verifyDesktop(window, profile, recording).then(() => app.quit()).catch(error => {
      console.error(error);
      app.exit(1);
    });
  });
  require(path.join(repo, 'dist/main/index.js'));
}

function inWindow(window, fn, ...args) {
  return window.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`, true);
}

async function waitFor(window, description, fn, seconds = 25) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const result = await inWindow(window, fn).catch(() => undefined);
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  const details = await inWindow(window, () => ({
    alert: document.querySelector('[role="alert"]')?.textContent,
    status: document.querySelector('[role="status"]')?.textContent,
    draft: document.querySelector('textarea[data-agent-input]')?.value,
  })).catch(() => null);
  throw new Error(`Timed out waiting for ${description}. ${JSON.stringify(details)}`);
}

async function verifyDesktop(window, profile, recording) {
  await waitFor(window, 'first-run or Orchestrator controls', () => Boolean(
    document.querySelector('button[title="Skip setup"], textarea[data-agent-input]'),
  ));
  await inWindow(window, () => document.querySelector('button[title="Skip setup"]')?.click());
  await waitFor(window, 'Orchestrator Dictate control', () => Boolean(document.querySelector('button[aria-label="Dictate prompt"]')));
  await inWindow(window, () => document.querySelector('button[title="Skip tour (Esc)"]')?.click());

  // Verify the selected file actually runs, not only that the PTY opens.
  const filePath = path.join(profile, "O'Brien terminal check.cjs");
  const marker = path.join(profile, 'file-ran.txt');
  fs.writeFileSync(filePath, "require('node:fs').writeFileSync('file-ran.txt', __filename)");
  const result = await inWindow(window, (cwd, filePath) =>
    window.electronAPI.ptyCreate(cwd, { filePath }), profile, filePath);
  assert.ok(result.success, result.error);
  try {
    for (let i = 0; i < 150 && !fs.existsSync(marker); i++) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(fs.readFileSync(marker, 'utf8'), fs.realpathSync(filePath));
  } finally {
    await inWindow(window, id => window.electronAPI.ptyKill(id), result.id);
  }

  const terminalCommand = process.platform === 'win32'
    ? "Write-Output ('VIBE_' + 'TERMINAL_SMOKE')\r"
    : "printf '%s%s\\n' VIBE_ TERMINAL_SMOKE\r";
  await inWindow(window, async (cwd, command) => {
    const api = window.electronAPI;
    const terminal = await api.ptyCreate(cwd);
    if (!terminal.success) throw new Error(terminal.error ?? 'Vibe could not start the terminal');
    try {
      await new Promise((resolve, reject) => {
        let output = '';
        const timer = setTimeout(() => {
          unsubscribe();
          reject(new Error('The integrated terminal did not print the expected result'));
        }, 15_000);
        const unsubscribe = api.onPtyData((id, data) => {
          if (id !== terminal.id) return;
          output = (output + data).slice(-8192);
          if (output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').includes('VIBE_TERMINAL_SMOKE')) {
            clearTimeout(timer);
            unsubscribe();
            resolve();
          }
        });
        void api.ptyWrite(terminal.id, command);
      });
    } finally {
      await api.ptyKill(terminal.id);
    }
  }, profile, terminalCommand);
  console.log(`Desktop terminal passed on ${process.platform}/${process.arch}`);

  await inWindow(window, base64 => {
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext();
      await context.resume();
      const destination = context.createMediaStreamDestination();
      const source = context.createBufferSource();
      const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
      source.buffer = await context.decodeAudioData(bytes.buffer);
      source.connect(destination);
      source.addEventListener('ended', () => { document.documentElement.dataset.smokeAudioEnded = 'true'; });
      source.start(context.currentTime + 0.5);
      return destination.stream;
    };
    const field = document.querySelector('textarea[data-agent-input]');
    field.focus();
  }, fs.readFileSync(recording).toString('base64'));

  const draftPrefix = 'Existing editable draft.  \n```text\n';
  window.webContents.insertText(draftPrefix);
  await waitFor(window, 'existing draft', () => document.querySelector('textarea[data-agent-input]')?.value === 'Existing editable draft.  \n```text\n');
  await inWindow(window, () => document.querySelector('button[aria-label="Dictate prompt"]').click());
  await waitFor(window, 'recording to start', () => Boolean(document.querySelector('button[aria-label="Stop recording"]')));
  await waitFor(window, 'fixture audio to finish', () => document.documentElement.dataset.smokeAudioEnded === 'true');
  await inWindow(window, () => document.querySelector('button[aria-label="Stop recording"]').click());
  const draft = await waitFor(window, 'the Whisper transcript in the Orchestrator draft', () => {
    const text = document.querySelector('textarea[data-agent-input]')?.value;
    return text && /ask not what your country can do for you/i.test(text) ? text : false;
  }, 35);
  assert.ok(draft.startsWith(draftPrefix), 'Dictation must preserve the existing draft');
  assert.ok(await inWindow(window, () => {
    const field = document.querySelector('textarea[data-agent-input]');
    return !field.readOnly && !field.disabled && Boolean(document.querySelector('button[aria-label="Send prompt"]:enabled, button[title="Send"]:enabled'));
  }), 'The transcript must remain editable and wait for Send');
  assert.deepEqual(fs.readdirSync(path.join(profile, 'electron', 'dictation-tmp')), []);
  console.log(`Desktop dictation passed on ${process.platform}/${process.arch}`);
}
