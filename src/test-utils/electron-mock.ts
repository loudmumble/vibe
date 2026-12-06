// Minimal Electron mock for testing main process modules outside Electron
export class BrowserWindow {
  webContents = { send: () => {} };
  constructor() {}
}

export const ipcMain = {
  handle: () => {},
  on: () => {},
  removeHandler: () => {},
};

export const app = {
  getPath: (name: string) => `/tmp/vibe-test/${name}`,
  getVersion: () => '1.0.0-test',
  quit: () => {},
  on: () => {},
};

export const dialog = {
  showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
  showSaveDialog: async () => ({ canceled: true, filePath: undefined }),
};

export const shell = {
  openExternal: async () => {},
  openPath: async () => '',
};

export default { BrowserWindow, ipcMain, app, dialog, shell };
