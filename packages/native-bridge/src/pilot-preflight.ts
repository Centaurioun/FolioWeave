import { opendir, open } from 'node:fs/promises';
import { homedir, platform, arch } from 'node:os';
import { join } from 'node:path';

const MAX_ENTRIES_PER_ROOT = 128;
const MAX_PLIST_BYTES = 128 * 1024;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

export interface LocalBundleMetadata {
  readonly version?: string;
}

/** Read-only source seam. Implementations must not start or contact applications. */
export interface LocalHostInventorySource {
  readonly platform: string;
  readonly architecture: string;
  candidates(): Promise<readonly string[]>;
  readBundleMetadata(bundlePath: string): Promise<LocalBundleMetadata | undefined>;
}

export interface LocalHostPreflightReport {
  readonly platform: string;
  readonly architecture: string;
  readonly installation: 'installed' | 'absent' | 'unknown' | 'unsupported-platform';
  readonly bundlePath?: string;
  readonly bundleVersion?: string;
  readonly documentedPluginMinimum: 'met' | 'not-met' | 'unknown';
  readonly documentedMinimumVersion: '18.5.0';
  readonly runtimeUxpVersion: 'unknown';
  readonly runningHost: 'unknown';
  readonly hostCompatibility: 'unknown';
}

function validVersion(value: unknown): value is string {
  return typeof value === 'string' && VERSION_PATTERN.test(value);
}

function compareVersions(left: string, right: string): number {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index]! < b[index]! ? -1 : 1;
  }
  return 0;
}

export async function inspectLocalInDesignHost(source: LocalHostInventorySource): Promise<LocalHostPreflightReport> {
  const base = {
    platform: source.platform,
    architecture: source.architecture,
    documentedMinimumVersion: '18.5.0' as const,
    runtimeUxpVersion: 'unknown' as const,
    runningHost: 'unknown' as const,
    hostCompatibility: 'unknown' as const,
  };
  if (source.platform !== 'darwin') {
    return { ...base, installation: 'unsupported-platform', documentedPluginMinimum: 'unknown' };
  }

  let candidates: readonly string[];
  try {
    candidates = await source.candidates();
  } catch {
    return { ...base, installation: 'unknown', documentedPluginMinimum: 'unknown' };
  }
  if (candidates.length === 0) {
    return { ...base, installation: 'absent', documentedPluginMinimum: 'unknown' };
  }

  let metadata: LocalBundleMetadata | undefined;
  let bundlePath: string | undefined;
  for (const candidate of candidates) {
    try {
      const found = await source.readBundleMetadata(candidate);
      if (found && validVersion(found.version)) {
        metadata = found;
        bundlePath = candidate;
        break;
      }
    } catch {
      // An unreadable bundle cannot establish either absence or its version.
    }
  }
  if (!metadata || !bundlePath) {
    return { ...base, installation: 'unknown', documentedPluginMinimum: 'unknown' };
  }
  return {
    ...base,
    installation: 'installed',
    bundlePath,
    bundleVersion: metadata.version,
    documentedPluginMinimum: compareVersions(metadata.version!, '18.5.0') >= 0 ? 'met' : 'not-met',
  };
}

function plistVersion(xml: string): string | undefined {
  const match = xml.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]{1,64})<\/string>/);
  const value = match?.[1]?.trim();
  return validVersion(value) ? value : undefined;
}

async function boundedPlistVersion(bundlePath: string): Promise<string | undefined> {
  const file = await open(join(bundlePath, 'Contents', 'Info.plist'), 'r');
  try {
    const buffer = Buffer.alloc(MAX_PLIST_BYTES + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_PLIST_BYTES) return undefined;
    return plistVersion(buffer.toString('utf8', 0, bytesRead));
  } finally {
    await file.close();
  }
}

export function createMacOSHostInventorySource(): LocalHostInventorySource {
  return {
    platform: platform(),
    architecture: arch(),
    async candidates() {
      const roots = ['/Applications', join(homedir(), 'Applications')];
      const found: string[] = [];
      let unreadableRoot = false;
      for (const root of roots) {
        try {
          const directory = await opendir(root);
          let inspected = 0;
          for await (const entry of directory) {
            inspected += 1;
            if (inspected > MAX_ENTRIES_PER_ROOT) throw new Error('Application inventory exceeded its entry limit.');
            if (entry.isDirectory() && /^Adobe InDesign.*\.app$/i.test(entry.name)) {
              found.push(join(root, entry.name));
            }
          }
        } catch {
          unreadableRoot = true;
        }
      }
      if (unreadableRoot) throw new Error('Application inventory is incomplete.');
      return found.slice(0, MAX_ENTRIES_PER_ROOT * 2);
    },
    async readBundleMetadata(bundlePath) {
      const version = await boundedPlistVersion(bundlePath);
      return version ? { version } : undefined;
    },
  };
}
