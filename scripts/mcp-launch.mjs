#!/usr/bin/env node
/** Stable entry point for MCP clients and desktop launchers. */
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureRuntime, runtimeError } from './mcp-runtime.mjs';
import { selectUpdate } from './mcp-update.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

let entry;
try {
  entry = selectUpdate(root, runtimeError) ?? ensureRuntime(root);
} catch (error) {
  // Stdout belongs to the MCP protocol.
  console.error('[browserd] ' + error.message);
  process.exit(1);
}
await import(pathToFileURL(entry).href);
