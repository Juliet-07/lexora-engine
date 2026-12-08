import { existsSync } from 'fs';
import { homedir } from 'os';
import { isAbsolute, join, resolve } from 'path';
import * as dotenv from 'dotenv';

// ─────────────────────────────────────────────────────────────
// Where uploaded files live ON THE SERVER — one place.
//
// Documents belong on the server's own disk, not inside the application's
// folder: the app can then be redeployed, rebuilt or replaced without
// touching (or losing) anything users have uploaded, and the storage is the
// server's, not the app's.
//
// Layout under the storage root (unchanged from before, so every file URL
// already saved in the database — "/uploads/..." — keeps working):
//
//     <STORAGE_ROOT>/uploads/…            publicly served at /uploads
//     <STORAGE_ROOT>/private-uploads/…    never served statically
//
// Choosing the root:
//   1. STORAGE_ROOT in the environment / .env  (e.g. /home/lexoraadmin/lexora-storage
//      or ~/lexora-storage). Always wins.
//   2. Otherwise, if this install already has an "uploads" or "private-uploads"
//      folder inside the app folder, keep using it — so a deploy of this code
//      never makes existing documents vanish before they have been moved.
//   3. Otherwise (a fresh server or a developer machine): ~/lexora-storage.
// ─────────────────────────────────────────────────────────────

// Constants below are read while modules are still being imported — before
// Nest's ConfigModule has loaded .env — so load it here too. dotenv never
// overrides a variable that is already set.
dotenv.config();

export type StorageRootSource = 'env' | 'legacy-in-app' | 'default-home';

function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

function resolveStorageRoot(): { root: string; source: StorageRootSource } {
  const fromEnv = process.env.STORAGE_ROOT?.trim();
  if (fromEnv) {
    const expanded = expandHome(fromEnv);
    return {
      root: isAbsolute(expanded) ? expanded : resolve(process.cwd(), expanded),
      source: 'env',
    };
  }

  const appDir = process.cwd();
  if (
    existsSync(join(appDir, 'uploads')) ||
    existsSync(join(appDir, 'private-uploads'))
  ) {
    return { root: appDir, source: 'legacy-in-app' };
  }

  return { root: join(homedir(), 'lexora-storage'), source: 'default-home' };
}

const resolved = resolveStorageRoot();

// The URL helpers throughout the app cut a disk path at its first "uploads/"
// to build a file URL. A root that itself contains an "uploads" folder would
// make that cut land in the wrong place and silently save broken URLs, so
// refuse such a root up front instead.
if (/(^|[\\/])(private-)?uploads([\\/]|$)/.test(resolved.root)) {
  throw new Error(
    `STORAGE_ROOT ("${resolved.root}") must not contain a folder called "uploads" or "private-uploads" — pick e.g. ~/lexora-storage.`,
  );
}

/** Absolute path of the storage root on the server. */
export const STORAGE_ROOT = resolved.root;
export const STORAGE_ROOT_SOURCE = resolved.source;

/** `<root>/uploads/<...segments>` — the publicly served tree. */
export const uploadsPath = (...segments: string[]): string =>
  join(STORAGE_ROOT, 'uploads', ...segments);

/** `<root>/private-uploads/<...segments>` — never served statically. */
export const privateUploadsPath = (...segments: string[]): string =>
  join(STORAGE_ROOT, 'private-uploads', ...segments);

/**
 * Disk path for a stored file URL such as "/uploads/hr/notices/a.pdf"
 * (the form saved in the database).
 */
export const storagePath = (fileUrl: string): string =>
  join(STORAGE_ROOT, fileUrl.replace(/^\/+/, ''));

/**
 * Older records saved the ABSOLUTE disk path of a file
 * (e.g. "/home/app/lexora-engine/uploads/finance/x.png"). Once the files
 * live under STORAGE_ROOT that old absolute path is stale, so map it onto the
 * current root by its "uploads/…" or "private-uploads/…" tail. Falls back to
 * the path as given when the mapped file isn't there (e.g. files not moved
 * yet), so nothing that worked before stops working.
 */
export function resolveStoredPath(stored: string): string;
export function resolveStoredPath(stored: null | undefined): null | undefined;
export function resolveStoredPath(
  stored: string | null | undefined,
): string | null | undefined;
export function resolveStoredPath(
  stored: string | null | undefined,
): string | null | undefined {
  if (!stored) return stored;
  const norm = stored.replace(/\\/g, '/');
  const m = norm.match(/(?:^|\/)(private-uploads|uploads)\/(.+)$/);
  if (!m) return stored;
  const mapped = join(STORAGE_ROOT, m[1], m[2]);
  return existsSync(mapped) || !existsSync(stored) ? mapped : stored;
}
