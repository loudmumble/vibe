// Minimal electron-log mock
const noop = () => {};
const log = {
  info: noop,
  warn: noop,
  error: noop,
  debug: noop,
  verbose: noop,
  silly: noop,
  transports: { file: { level: 'info' }, console: { level: 'info' } },
};
export default log;
