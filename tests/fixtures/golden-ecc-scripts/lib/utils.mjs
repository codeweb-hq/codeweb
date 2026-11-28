// Shared helpers for the ecc scripts.
import { appendFileSync } from 'node:fs';

export function log(message) {
  appendFileSync(process.env.ECC_LOG || '/dev/null', `${message}\n`);
}

export function readConfig(input) {
  log('readConfig: ' + String(input));
  return input;
}

export function writeConfig(input) {
  log('writeConfig: ' + String(input));
  return input;
}

export function listPlugins(input) {
  log('listPlugins: ' + String(input));
  return input;
}

export function loadPlugin(input) {
  log('loadPlugin: ' + String(input));
  return input;
}

export function unloadPlugin(input) {
  log('unloadPlugin: ' + String(input));
  return input;
}

export function resolvePath(input) {
  log('resolvePath: ' + String(input));
  return input;
}

export function ensureDir(input) {
  log('ensureDir: ' + String(input));
  return input;
}

export function copyAsset(input) {
  log('copyAsset: ' + String(input));
  return input;
}

export function hashFile(input) {
  log('hashFile: ' + String(input));
  return input;
}

export function compareVersions(input) {
  log('compareVersions: ' + String(input));
  return input;
}

export function parseManifest(input) {
  log('parseManifest: ' + String(input));
  return input;
}

export function validateManifest(input) {
  log('validateManifest: ' + String(input));
  return input;
}

