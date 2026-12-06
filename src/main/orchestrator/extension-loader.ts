/**
 * ExtensionLoader — runtime TypeScript/JavaScript extension loader for Vibe.
 *
 * Scans ~/.vibe/extensions/ for extension modules, loads them using jiti
 * (runtime TypeScript compiler) when available, and falls back to require() for
 * plain .js files. Each extension receives an ExtensionAPI for registering tools,
 * commands, and event handlers.
 *
 * Runs in Electron's main process with full Node.js access.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import log from 'electron-log';
import type {
  ExtensionAPI,
  Extension,
  ExtensionFactory,
  ExtensionEvent,
  ExtensionEventHandler,
  RegisteredCommand,
  ToolDefinition,
  LoadExtensionsResult,
} from './types';
import { ToolRegistry } from './tool-registry';
import type { ToolDefinition as RegistryToolDefinition } from './tool-registry';
import { assertUserOwnedConfig } from '../security/config-trust';

const CONFIG_DIR = '.vibe';
const EXTENSIONS_DIR = 'extensions';

// ─── Jiti Types ──────────────────────────────────────────────────────────────

/** Minimal shape for jiti's runtime instance */
interface JitiInstance {
  import(modulePath: string): Promise<Record<string, unknown>>;
}

/** Factory function exported by the jiti package */
type CreateJitiFn = (url: string, options?: Record<string, unknown>) => JitiInstance;

// ─── ExtensionLoader ─────────────────────────────────────────────────────────

export class ExtensionLoader {
  private extensions: Map<string, Extension> = new Map();
  private commands: Map<string, RegisteredCommand> = new Map();
  private eventHandlers: Map<ExtensionEvent, ExtensionEventHandler[]> = new Map();
  private toolRegistry: ToolRegistry;
  private config: Record<string, unknown>;

  /** Tracks loaded file paths to prevent duplicate loading */
  private loadedPaths: Set<string> = new Set();

  /** Whether jiti is available for TypeScript loading */
  private jitiAvailable = false;
  private createJitiFn: CreateJitiFn | null = null;
  private jitiInitialized = false;

  constructor(toolRegistry: ToolRegistry, config?: Record<string, unknown>) {
    this.toolRegistry = toolRegistry;
    this.config = config ?? {};
  }

  // ─── Public API ──────────────────────────────────────────────────────────

  /**
   * Load all extensions from the default directory (~/.vibe/extensions/).
   */
  async loadDefaults(): Promise<LoadExtensionsResult> {
    const defaultDir = path.join(os.homedir(), CONFIG_DIR, EXTENSIONS_DIR);
    return this.loadFromDir(defaultDir);
  }

  /**
   * Load extensions from a specific directory.
   * Creates the directory if it doesn't exist.
   */
  async loadFromDir(dir: string): Promise<LoadExtensionsResult> {
    await this.initJiti();

    const loaded: Extension[] = [];
    const errors: Array<{ path: string; error: string }> = [];

    // Ensure the extensions directory exists
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (mkdirErr: unknown) {
      const msg = mkdirErr instanceof Error ? mkdirErr.message : String(mkdirErr);
      log.warn(`[ExtensionLoader] Could not create extensions directory ${dir}: ${msg}`);
      return { extensions: loaded, errors };
    }

    // Discover extension entry points
    const entryPoints = this.discoverExtensions(dir);
    if (entryPoints.length === 0) {
      log.info(`[ExtensionLoader] No extensions found in ${dir}`);
      return { extensions: loaded, errors };
    }

    log.info(`[ExtensionLoader] Discovered ${entryPoints.length} extension(s) in ${dir}`);

    // Load each discovered extension
    for (const filePath of entryPoints) {
      const resolved = path.resolve(filePath);

      // Skip already-loaded files (prevents duplicate handlers on repeated calls)
      if (this.loadedPaths.has(resolved)) {
        log.info(`[ExtensionLoader] Skipping already-loaded extension: ${filePath}`);
        continue;
      }

      const { extension, error } = await this.loadExtensionFile(filePath);

      if (error) {
        errors.push({ path: filePath, error });
        log.error(`[ExtensionLoader] Failed to load ${filePath}: ${error}`);
        continue;
      }

      if (extension) {
        loaded.push(extension);
        this.loadedPaths.add(resolved);
      }
    }

    log.info(
      `[ExtensionLoader] Loaded ${loaded.length} extension(s), ${errors.length} error(s) from ${dir}`
    );

    return { extensions: loaded, errors };
  }

  /**
   * Get all registered commands.
   */
  getCommands(): RegisteredCommand[] {
    return Array.from(this.commands.values());
  }

  /**
   * Get a command by name.
   */
  getCommand(name: string): RegisteredCommand | undefined {
    return this.commands.get(name);
  }

  /**
   * Execute a command by name.
   * Returns undefined if the command doesn't exist.
   */
  async executeCommand(name: string, args: string[]): Promise<string | undefined> {
    const command = this.commands.get(name);
    if (!command) {
      return undefined;
    }

    try {
      return await command.execute(args);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[ExtensionLoader] Command "/${name}" threw: ${msg}`);
      return `Command "/${name}" failed: ${msg}`;
    }
  }

  /**
   * Fire an event to all subscribed handlers.
   * Errors in individual handlers are caught and logged — they never prevent
   * other handlers from executing.
   */
  async fireEvent(event: ExtensionEvent, data: unknown): Promise<void> {
    const handlers = this.eventHandlers.get(event);
    if (!handlers || handlers.length === 0) return;

    for (const handler of handlers) {
      try {
        await handler(event, data);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error(`[ExtensionLoader] Event handler for "${event}" threw: ${msg}`);
      }
    }
  }

  /**
   * Get all loaded extensions.
   */
  getExtensions(): Extension[] {
    return Array.from(this.extensions.values());
  }

  /**
   * Dispose all extensions (cleanup).
   * Catches and logs errors from individual dispose() calls to ensure
   * all extensions get a chance to clean up.
   */
  async dispose(): Promise<void> {
    for (const [name, extension] of this.extensions) {
      if (typeof extension.dispose === 'function') {
        try {
          extension.dispose();
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          log.error(`[ExtensionLoader] Failed to dispose extension "${name}": ${msg}`);
        }
      }
    }

    this.extensions.clear();
    this.commands.clear();
    this.eventHandlers.clear();
    this.loadedPaths.clear();
    log.info('[ExtensionLoader] All extensions disposed');
  }

  // ─── Private Helpers ─────────────────────────────────────────────────────

  /**
   * Lazily initialize jiti. Called once before the first extension load.
   * If jiti is not installed, logs a warning and enables .js-only fallback mode.
   */
  private async initJiti(): Promise<void> {
    if (this.jitiInitialized) return;
    this.jitiInitialized = true;

    try {
      // Use a variable to prevent TypeScript from resolving the module at compile time.
      // jiti is an optional runtime dependency — it may not be installed.
      const jitiPath = 'jiti';
      const jitiModule: Record<string, unknown> = await import(jitiPath);

      // Handle both named export and default export shapes
      const factory =
        (jitiModule.createJiti as CreateJitiFn | undefined) ??
        ((jitiModule.default as Record<string, unknown> | undefined)?.createJiti as CreateJitiFn | undefined);

      if (typeof factory === 'function') {
        this.createJitiFn = factory;
        this.jitiAvailable = true;
        log.info('[ExtensionLoader] jiti loaded — TypeScript extensions enabled');
      } else {
        log.warn(
          '[ExtensionLoader] jiti module found but createJiti is not a function. ' +
          'TypeScript extensions will not be available.'
        );
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(
        `[ExtensionLoader] jiti package not available (${msg}). ` +
        'Only .js extensions will be loaded. ' +
        'Install jiti for TypeScript extension support: npm install jiti'
      );
    }
  }

  /**
   * Discover extension entry points in a directory.
   *
   * Discovery rules:
   * - Direct .ts/.js files → extension entry point
   * - Subdirectories with index.ts or index.js → extension entry point
   * - Hidden files/directories (starting with .) are skipped
   * - No recursion beyond one level
   */
  private discoverExtensions(dir: string): string[] {
    const discovered: string[] = [];

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (readErr: unknown) {
      const msg = readErr instanceof Error ? readErr.message : String(readErr);
      log.warn(`[ExtensionLoader] Could not read directory ${dir}: ${msg}`);
      return discovered;
    }

    for (const entry of entries) {
      // Skip hidden files/directories
      if (entry.name.startsWith('.')) continue;

      const entryPath = path.join(dir, entry.name);

      // Direct .ts or .js files
      if ((entry.isFile() || entry.isSymbolicLink()) && this.isExtensionFile(entry.name)) {
        discovered.push(entryPath);
        continue;
      }

      // Subdirectories — look for index.ts or index.js
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        const indexTs = path.join(entryPath, 'index.ts');
        const indexJs = path.join(entryPath, 'index.js');

        if (fs.existsSync(indexTs)) {
          discovered.push(indexTs);
        } else if (fs.existsSync(indexJs)) {
          discovered.push(indexJs);
        }
      }
    }

    return discovered;
  }

  /**
   * Check if a filename is a loadable extension file.
   */
  private isExtensionFile(name: string): boolean {
    return name.endsWith('.ts') || name.endsWith('.js');
  }

  /**
   * Load a single extension file.
   *
   * Uses jiti for .ts and .js files when available.
   * Falls back to require() for .js files when jiti is not installed.
   * TypeScript files without jiti produce an error.
   */
  private async loadExtensionFile(
    filePath: string
  ): Promise<{ extension: Extension | null; error: string | null }> {
    const trust = assertUserOwnedConfig(filePath, {
      baseDir: path.dirname(path.resolve(filePath)),
      allowMissing: false,
    });
    if (!trust.trusted) {
      return {
        extension: null,
        error: `Refusing to load untrusted extension "${filePath}": ${trust.reason ?? 'failed config trust check'}`,
      };
    }

    const ext = path.extname(filePath);
    const isTypeScript = ext === '.ts';

    // TypeScript files require jiti
    if (isTypeScript && !this.jitiAvailable) {
      return {
        extension: null,
        error:
          'Cannot load TypeScript extension without jiti. ' +
          'Install jiti for TypeScript support: npm install jiti',
      };
    }

    try {
      let moduleExports: Record<string, unknown>;

      if (this.jitiAvailable && this.createJitiFn) {
        // Use jiti for both .ts and .js files (consistent module resolution)
        const jiti = this.createJitiFn(__filename, {
          interopDefault: true,
          requireCache: false,
        });
        moduleExports = await jiti.import(filePath);
      } else {
        // Fallback: require() for .js files only
        // Clear from require cache to support reloading
        const resolved = require.resolve(filePath);
        delete require.cache[resolved];
        moduleExports = require(filePath) as Record<string, unknown>;
      }

      // Extract the factory function from exports
      const factory = this.extractFactory(moduleExports);
      if (!factory) {
        return {
          extension: null,
          error: `Extension does not export a valid factory function (expected default export): ${filePath}`,
        };
      }

      // Create the API and invoke the factory
      const api = this.createAPI(filePath);
      let extension: Extension;

      try {
        extension = await factory(api);
      } catch (factoryErr: unknown) {
        const msg = factoryErr instanceof Error ? factoryErr.message : String(factoryErr);
        return {
          extension: null,
          error: `Extension factory threw an error: ${msg}`,
        };
      }

      // Validate the returned Extension object
      if (!extension || typeof extension.name !== 'string' || extension.name.length === 0) {
        return {
          extension: null,
          error: 'Extension factory must return an object with a non-empty "name" property',
        };
      }

      // Store the extension
      this.extensions.set(extension.name, extension);
      log.info(
        `[ExtensionLoader] Loaded extension: ${extension.name}` +
        (extension.version ? ` v${extension.version}` : '')
      );

      return { extension, error: null };
    } catch (loadErr: unknown) {
      const msg = loadErr instanceof Error ? loadErr.message : String(loadErr);
      return {
        extension: null,
        error: `Failed to load extension file: ${msg}`,
      };
    }
  }

  /**
   * Extract the ExtensionFactory from a loaded module's exports.
   *
   * Handles multiple export conventions:
   * - `export default function(api) { ... }` → moduleExports.default
   * - `module.exports = function(api) { ... }` → moduleExports itself (with interopDefault)
   * - Nested default from CJS/ESM interop → moduleExports.default.default
   */
  private extractFactory(moduleExports: Record<string, unknown>): ExtensionFactory | null {
    // Direct function (module.exports = function, or interopDefault resolved it)
    if (typeof moduleExports === 'function') {
      return moduleExports as unknown as ExtensionFactory;
    }

    // Standard default export
    if (typeof moduleExports.default === 'function') {
      return moduleExports.default as ExtensionFactory;
    }

    // Nested default (some CJS↔ESM interop scenarios produce this)
    const defaultExport = moduleExports.default as Record<string, unknown> | undefined;
    if (defaultExport && typeof defaultExport.default === 'function') {
      return defaultExport.default as ExtensionFactory;
    }

    return null;
  }

  /**
   * Create the ExtensionAPI that gets passed to each extension's factory function.
   *
   * The API provides:
   * - registerTool: Register a custom tool in the ToolRegistry
   * - registerCommand: Register a slash command
   * - on: Subscribe to lifecycle events
   * - getConfig: Read the extension config (copy, not reference)
   * - log: Log messages with the extension's name prefix
   */
  private createAPI(extensionPath: string): ExtensionAPI {
    const extName = path.basename(extensionPath, path.extname(extensionPath));

    return {
      registerTool: (tool: ToolDefinition): void => {
        // Validate tool definition before registration
        if (!tool.id || typeof tool.id !== 'string') {
          log.warn(
            `[ExtensionLoader] Extension "${extName}" tried to register a tool without a valid id — skipping`
          );
          return;
        }
        if (typeof tool.execute !== 'function') {
          log.warn(
            `[ExtensionLoader] Extension "${extName}" tool "${tool.id}" has no execute function — skipping`
          );
          return;
        }
        if (!tool.description || typeof tool.description !== 'string') {
          log.warn(
            `[ExtensionLoader] Extension "${extName}" tool "${tool.id}" has no description — registering anyway`
          );
        }

        try {
          // ToolDefinition from types.ts and tool-registry.ts share the same runtime shape
          // (id, description, parameters, execute). The minor type-level differences in
          // ToolParameter and ToolResult are compatible at runtime.
          this.toolRegistry.register(tool as unknown as RegistryToolDefinition);
          log.info(`[ExtensionLoader] Extension "${extName}" registered tool: ${tool.id}`);
        } catch (regErr: unknown) {
          const msg = regErr instanceof Error ? regErr.message : String(regErr);
          log.error(
            `[ExtensionLoader] Extension "${extName}" failed to register tool "${tool.id}": ${msg}`
          );
        }
      },

      registerCommand: (command: RegisteredCommand): void => {
        if (!command.name || typeof command.name !== 'string') {
          log.warn(
            `[ExtensionLoader] Extension "${extName}" tried to register a command without a name — skipping`
          );
          return;
        }
        if (typeof command.execute !== 'function') {
          log.warn(
            `[ExtensionLoader] Extension "${extName}" command "${command.name}" has no execute function — skipping`
          );
          return;
        }

        this.commands.set(command.name, command);
        log.info(`[ExtensionLoader] Extension "${extName}" registered command: /${command.name}`);
      },

      on: (event: ExtensionEvent, handler: ExtensionEventHandler): void => {
        const handlers = this.eventHandlers.get(event) ?? [];
        handlers.push(handler);
        this.eventHandlers.set(event, handlers);
      },

      getConfig: (): Record<string, unknown> => {
        // Return a shallow copy so extensions can't mutate the loader's config
        return { ...this.config };
      },

      log: (message: string): void => {
        log.info(`[Extension:${extName}] ${message}`);
      },
    };
  }
}
