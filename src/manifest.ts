import { createHash } from 'node:crypto';
import { contentType, MAX_SITE_BYTES, normalizePath, pathClaims, Rejection, requireIndexHtml, type RuleCode } from './rules.js';
import type { ManifestFile } from './storage/store.js';

export type DeployKind = 'site' | 'html';
export type ManifestCode =
  | RuleCode
  | 'bad-entry'
  | 'unsupported-entry-type'
  | 'too-large'
  | 'too-many-entries'
  | 'hash-size-conflict'
  | 'not-single-file';
export type Blob = { sha256: string; size: number; contentType: string };
export type DeployManifest = {
  kind: DeployKind;
  files: [path: string, file: ManifestFile][];
  // One per distinct hash, sorted by hash. contentType comes from the first path that uses the hash.
  blobs: Blob[];
  deployId: string;
};

export const MAX_ENTRIES = 10_000;
const HEX64 = /^[0-9a-f]{64}$/;

function reject(reason: ManifestCode, detail: string, entry?: string): never {
  throw new Rejection(reason, detail, entry);
}
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// Applies the tar validator's rules to the client's list of tar headers. Throws Rejection<ManifestCode>.
export function validateManifest(kind: DeployKind, entries: unknown): DeployManifest {
  if (!Array.isArray(entries)) reject('bad-entry', 'files must be an array');
  if (entries.length > MAX_ENTRIES) reject('too-many-entries', `more than ${MAX_ENTRIES} entries`);
  const claim = pathClaims();
  const files: [string, ManifestFile][] = [];
  let total = 0;
  for (const entry of entries as unknown[]) {
    if (!isObject(entry) || typeof entry.path !== 'string') reject('bad-entry', 'each entry needs a string path');
    const { path: raw, type, size, sha256 } = entry;
    if (type !== 'file' && type !== 'dir') reject('unsupported-entry-type', `entry type ${JSON.stringify(type)}`, raw);
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
      reject('bad-entry', 'size must be a non-negative integer', raw);
    }
    if (type === 'dir' && size !== 0) reject('bad-entry', 'directory entry has a non-zero size', raw);
    total += size;
    if (total > MAX_SITE_BYTES) reject('too-large', `entry sizes exceed ${MAX_SITE_BYTES} bytes`, raw);
    const path = normalizePath(raw, type);
    if (path === undefined) continue;
    claim(path, type);
    if (type === 'dir') continue;
    if (typeof sha256 !== 'string' || !HEX64.test(sha256)) reject('bad-entry', 'sha256 must be 64 lowercase hex characters', raw);
    files.push([path, { sha256, contentType: contentType(path), size }]);
  }
  files.sort(([a], [b]) => byCodeUnit(a, b));
  requireIndexHtml(files.map(([path]) => path));
  if (kind === 'html' && entries.length !== 1) reject('not-single-file', 'an html deploy is exactly one index.html');

  const blobs = new Map<string, Blob>();
  for (const [path, file] of files) {
    const prior = blobs.get(file.sha256);
    if (prior && prior.size !== file.size) reject('hash-size-conflict', `${file.sha256} is listed with two sizes`, path);
    if (!prior) blobs.set(file.sha256, { sha256: file.sha256, size: file.size, contentType: file.contentType });
  }
  return {
    kind,
    files,
    blobs: [...blobs.values()].sort((a, b) => byCodeUnit(a.sha256, b.sha256)),
    deployId: createHash('sha256').update(canonicalJson(kind, files)).digest('hex'),
  };
}

// Built by hand so key order is exact for any path, including integer-like ones that JS objects would reorder.
function canonicalJson(kind: DeployKind, files: [string, ManifestFile][]): string {
  const entries = files.map(
    ([path, f]) => `${JSON.stringify(path)}:{"contentType":${JSON.stringify(f.contentType)},"sha256":"${f.sha256}","size":${f.size}}`,
  );
  return `{"files":{${entries.join(',')}},"kind":${JSON.stringify(kind)},"renderer":null}`;
}

// The stored deployments/<deployId>.json, in the shape parseManifest reads.
export function deploymentJson(manifest: DeployManifest, createdAt: string, deviceId: string): string {
  const files = Object.fromEntries(manifest.files.map(([path, f]) => [path, f]));
  return JSON.stringify({ files, kind: manifest.kind, renderer: null, createdAt, deviceId });
}
