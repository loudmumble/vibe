// Single source of truth for the app version in renderer code — read from
// package.json so nothing is ever hardcoded. electron-builder names the
// deb/AppImage from the same field; install.sh reads it too.
import pkg from '../../package.json';

export const APP_VERSION: string = pkg.version;
