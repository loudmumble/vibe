import { spawn, ChildProcess } from 'child_process';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import log from 'electron-log';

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

    const localPath = path.join(__dirname, '..', '..', 'resources', 'bin', binaryName);
    if (fs.existsSync(localPath)) {
      this.binaryPath = localPath;
    } else {
      const homeBin = path.join(os.homedir(), '.local', 'bin', binaryName);
      if (fs.existsSync(homeBin)) {
        this.binaryPath = homeBin;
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
    return this._available;
  }

  async transcribe(audioPath: string): Promise<TranscriptionResult> {
    if (!this._available || !this.binaryPath || !this.modelPath) {
      return { text: '', error: 'Whisper not available — no binary or model found' };
    }

    return new Promise((resolve) => {
      const args = [
        '-m', this.modelPath!,
        '-f', audioPath,
        '--no-timestamps',
        '-nt',
      ];

      let stdout = '';
      let stderr = '';

      const proc = spawn(this.binaryPath!, args, { timeout: 30000 });
      proc.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
      proc.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });

      proc.on('close', (code) => {
        if (code !== 0) {
          log.error(`[WhisperManager] Transcription failed (code ${code}): ${stderr.slice(0, 200)}`);
          resolve({ text: '', error: `Whisper exited with code ${code}` });
          return;
        }

        const text = stdout.trim();
        resolve({ text });
      });

      proc.on('error', (err) => {
        log.error('[WhisperManager] Transcription error:', err.message);
        resolve({ text: '', error: err.message });
      });
    });
  }

  stop() {
    if (this.process && !this.process.killed) {
      this.process.kill();
      this.process = null;
    }
  }
}

export const whisperManager = new WhisperManager();