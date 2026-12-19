import { spawn, ChildProcess } from 'child_process';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import log from 'electron-log';
import { processRegistry } from './process-registry';

const WHISPER_BINARIES: Record<string, string> = {
  darwin_arm64: 'whisper-cpp-darwin-arm64',
  darwin_x64: 'whisper-cpp-darwin-x64',
  linux_x64: 'whisper-cpp-linux-x64',
  linux_arm64: 'whisper-cpp-linux-arm64',
  win32_x64: 'whisper-cpp-win32-x64.exe',
};

export interface TranscriptionResult {
  text: string;
  confidence?: number;
  language?: string;
  error?: string;
}

export class WhisperManager {
  private binaryPath: string | null = null;
  private modelPath: string | null = null;
  private process: ChildProcess | null = null;
  private _available: boolean = false;

  constructor() {
    this.resolvePaths();
  }

  private resolvePaths() {
    const platform = process.platform;
    const arch = os.arch();
    const key = `${platform}_${arch === 'arm64' ? 'arm64' : 'x64'}`;
    const binaryName = WHISPER_BINARIES[key];
    if (!binaryName) {
      log.info('[WhisperManager] No binary for platform:', key);
      return;
    }

    const candidates: string[] = [];
    if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
      candidates.push(
        path.join(process.resourcesPath, 'bin', binaryName),
        path.join(process.resourcesPath, 'resources', 'bin', binaryName),
      );
    }
    candidates.push(
      path.join(__dirname, '..', '..', 'resources', 'bin', binaryName),
      path.join(os.homedir(), '.local', 'bin', binaryName),
      path.join(os.homedir(), '.local', 'bin', platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli'),
    );
    if (platform === 'darwin') {
      candidates.push('/opt/homebrew/bin/whisper-cli', '/usr/local/bin/whisper-cli');
    }
    if (platform === 'linux') candidates.push('/usr/local/bin/whisper-cli', '/usr/bin/whisper-cli');
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        this.binaryPath = candidate;
        break;
      }
    }

    const defaultModel = path.join(os.homedir(), '.cache', 'vibe', 'whisper-models', 'ggml-base.en.bin');
    if (fs.existsSync(defaultModel)) {
      this.modelPath = defaultModel;
    }

    this._available = !!(this.binaryPath && this.modelPath);
    log.info(`[WhisperManager] Available: ${this._available}, Binary: ${this.binaryPath}, Model: ${this.modelPath}`);
  }

  get available(): boolean {
    if (!this._available) this.resolvePaths();
    return this._available;
  }

  async transcribe(audioPath: string): Promise<TranscriptionResult> {
    if (!this._available || !this.binaryPath || !this.modelPath) {
      return { text: '', error: 'Whisper not available — no binary or model found' };
    }

    // Stop any previous in-flight transcription cleanly
    this.stop();

    return new Promise((resolve) => {
      const args = [
        '-m', this.modelPath!,
        '-f', audioPath,
        '--no-timestamps',
      ];

      let stdout = '';
      let stderr = '';
      let settled = false;

      const proc = spawn(this.binaryPath!, args, { timeout: 30000 });
      this.process = proc;
      processRegistry.register(proc);

      const cleanup = () => {
        processRegistry.unregister(proc);
        if (this.process === proc) {
          this.process = null;
        }
      };

      proc.stdout?.on('data', (data: Buffer) => { stdout += data.toString(); });
      proc.stderr?.on('data', (data: Buffer) => { stderr += data.toString(); });

      proc.on('close', (code) => {
        cleanup();
        if (settled) return;
        settled = true;
        if (code !== 0) {
          log.error(`[WhisperManager] Transcription failed (code ${code}): ${stderr.slice(0, 200)}`);
          resolve({ text: '', error: `Whisper exited with code ${code}` });
          return;
        }

        const text = stdout.trim();
        resolve({ text });
      });

      proc.on('error', (err) => {
        cleanup();
        if (settled) return;
        settled = true;
        log.error('[WhisperManager] Transcription error:', err.message);
        resolve({ text: '', error: err.message });
      });
    });
  }

  stop() {
    if (this.process) {
      const proc = this.process;
      this.process = null;
      processRegistry.unregister(proc);
      if (!proc.killed) {
        try { proc.kill(); } catch { /* already exited */ }
      }
    }
  }
}

export const whisperManager = new WhisperManager();
