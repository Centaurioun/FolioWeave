import { constants, openSync, readSync, closeSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const MAX_SCAN_ENTRIES = 128;
const MAX_PLIST_BYTES = 128 * 1024;
const VERSION_PATTERN = /^\d+\.\d+(?:\.\d+)?(?:\.\d+)?$/;
const FALLBACK_INDESIGN_APP_NAME = 'Adobe InDesign 2027';

export interface DiscoveredInDesignBundleSync {
  readonly appName: string;
  readonly bundlePath: string;
  readonly year: number | null;
  readonly xmlPlistVersion: string | null;
}

export function extractInDesignAppName(bundlePath: string): string {
  return path.basename(bundlePath, '.app');
}

export function parseInDesignYearFromName(appName: string): number | null {
  const match = /\b(20\d{2})\b/.exec(appName);
  if (!match) return null;
  const year = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(year) ? year : null;
}

export function compareInDesignVersions(left: string, right: string): number {
  const a = left.split('.').slice(0, 4).map(Number);
  const b = right.split('.').slice(0, 4).map(Number);
  const len = Math.max(a.length, b.length, 3);
  for (let i = 0; i < len; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av < bv ? -1 : 1;
  }
  return 0;
}

function readXmlPlistVersionSync(bundlePath: string): string | null {
  const plistPath = path.join(bundlePath, 'Contents', 'Info.plist');
  let fd: number | undefined;
  try {
    fd = openSync(plistPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const buf = Buffer.alloc(MAX_PLIST_BYTES);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return null;
    const head = buf.subarray(0, 8).toString('ascii');
    if (head === 'bplist00') return null;
    const xml = buf.subarray(0, bytesRead).toString('utf8');
    const match = xml.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]{1,64})<\/string>/);
    const version = match?.[1]?.trim();
    return version && VERSION_PATTERN.test(version) ? version : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function scanNestedInDesignAppsSync(parentPath: string, out: string[]): void {
  try {
    const children = readdirSync(parentPath, { withFileTypes: true });
    let count = 0;
    for (const child of children) {
      count += 1;
      if (count > MAX_SCAN_ENTRIES) break;
      if (child.isDirectory() && /^Adobe InDesign.*\.app$/i.test(child.name)) {
        out.push(path.join(parentPath, child.name));
      }
    }
  } catch {
    // Ignore unreadable nested directory during synchronous default resolution.
  }
}

function scanRootInDesignAppsSync(root: string, out: string[]): void {
  try {
    const entries = readdirSync(root, { withFileTypes: true });
    let count = 0;
    for (const entry of entries) {
      count += 1;
      if (count > MAX_SCAN_ENTRIES) break;
      if (!entry.isDirectory() || !/^Adobe InDesign/i.test(entry.name)) continue;
      const candidatePath = path.join(root, entry.name);
      if (/\.app$/i.test(entry.name)) {
        out.push(candidatePath);
      } else {
        scanNestedInDesignAppsSync(candidatePath, out);
      }
    }
  } catch {
    // Missing or unreadable Applications root yields no bundles.
  }
}

function compareDiscoveredSync(
  left: DiscoveredInDesignBundleSync,
  right: DiscoveredInDesignBundleSync,
): number {
  if (left.xmlPlistVersion && right.xmlPlistVersion) {
    const verCmp = compareInDesignVersions(right.xmlPlistVersion, left.xmlPlistVersion);
    if (verCmp !== 0) return verCmp;
  }
  const yearCmp = (right.year ?? -1) - (left.year ?? -1);
  if (yearCmp !== 0) return yearCmp;
  return right.appName.localeCompare(left.appName);
}

export function discoverInstalledInDesignAppsSync(options: {
  readonly platform?: string;
  readonly applicationRoots?: readonly string[];
} = {}): DiscoveredInDesignBundleSync[] {
  const currentPlatform = options.platform ?? process.platform;
  if (currentPlatform !== 'darwin') return [];

  const roots = options.applicationRoots ?? ['/Applications', path.join(homedir(), 'Applications')];
  const bundlePaths: string[] = [];
  for (const root of roots) {
    scanRootInDesignAppsSync(root, bundlePaths);
  }

  const discovered: DiscoveredInDesignBundleSync[] = bundlePaths.map((bundlePath) => {
    const appName = extractInDesignAppName(bundlePath);
    return {
      appName,
      bundlePath,
      year: parseInDesignYearFromName(appName),
      xmlPlistVersion: readXmlPlistVersionSync(bundlePath),
    };
  });

  return discovered.sort(compareDiscoveredSync);
}

export function resolveDefaultInDesignAppName(options: {
  readonly envAppName?: string;
  readonly platform?: string;
  readonly applicationRoots?: readonly string[];
} = {}): string {
  const envName = options.envAppName ?? process.env.FOLIOWEAVE_INDESIGN_APP_NAME;
  if (typeof envName === 'string') {
    const trimmed = envName.trim();
    if (trimmed.length > 0 && trimmed.length <= 128 && !/[\u0000-\u001f\u007f]/.test(trimmed)) {
      return trimmed;
    }
  }
  const apps = discoverInstalledInDesignAppsSync({
    platform: options.platform,
    applicationRoots: options.applicationRoots,
  });
  return apps[0]?.appName ?? FALLBACK_INDESIGN_APP_NAME;
}
