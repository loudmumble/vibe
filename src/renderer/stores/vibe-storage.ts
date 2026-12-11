/**
 * Custom storage adapter for Zustand persist middleware.
 * Writes to ~/.vibe/ instead of localStorage, so all configs
 * are in one place, easy to backup, and persist across reinstalls.
 *
 * NOTE: This file is Node.js-only. Vite excludes it via ssr:false
 * or by not including it in the browser bundle.
 * The renderer store loads it dynamically via import() or checks for window.
 */

// @ts-check
// This module should only be loaded in Electron main or Node.js context.
// Vite will externalize these modules automatically in SSR mode.

const fs = require('fs');
const path = require('path');
const os = require('os');

const VIBE_DIR = path.join(os.homedir(), '.vibe');
const STORAGE_DIR = path.join(VIBE_DIR, 'stores');

function ensureDir() {
  if (!fs.existsSync(STORAGE_DIR)) {
    fs.mkdirSync(STORAGE_DIR, { recursive: true });
  }
}

const vibeStorage = {
  getItem: (name: string): string | null => {
    try {
      const filePath = path.join(STORAGE_DIR, `${name}.json`);
      if (!fs.existsSync(filePath)) return null;
      return fs.readFileSync(filePath, 'utf-8');
    } catch {
      return null;
    }
  },

  setItem: (name: string, value: string) => {
    try {
      ensureDir();
      const filePath = path.join(STORAGE_DIR, `${name}.json`);
      const serialized = typeof value === 'string' ? value : JSON.stringify(value);
      
      // Atomic write to prevent corruption
      const tmpPath = `${filePath}.tmp_${process.pid}`;
      fs.writeFileSync(tmpPath, serialized, 'utf-8');
      fs.renameSync(tmpPath, filePath);
    } catch {
      // best effort
    }
  },

  removeItem: (name: string) => {
    try {
      const filePath = path.join(STORAGE_DIR, `${name}.json`);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch {
      // best effort
    }
  },
};

module.exports = { vibeStorage };
