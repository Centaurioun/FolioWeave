import { constants } from 'node:fs';
import { opendir, open } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { homedir, platform, arch } from 'node:os';
import { join } from 'node:path';
import { buildScrubbedChildEnv } from './child-env.ts';

const MAX_ENTRIES_PER_ROOT = 128;
const MAX_PLIST_BYTES = 128 * 1024;
const VERSION_PATTERN = /^\d+\.\d+(?:\.\d+)?(?:\.\d+)?$/;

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
  /** Architecture of the Bun/Node process performing this inventory, not the app binary. */
  readonly inspectorArchitecture: string;
  /** The installed InDesign executable architecture is not inspected or executed. */
  readonly bundleArchitecture: 'unknown';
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
  const a = left.split('.').slice(0, 3).map(Number);
  while (a.length < 3) a.push(0);
  const b = right.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index]! < b[index]! ? -1 : 1;
  }
  return 0;
}

export async function inspectLocalInDesignHost(source: LocalHostInventorySource): Promise<LocalHostPreflightReport> {
  const base = {
    platform: source.platform,
    inspectorArchitecture: source.architecture,
    bundleArchitecture: 'unknown' as const,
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
  if (candidates.length !== 1) {
    return { ...base, installation: 'unknown', documentedPluginMinimum: 'unknown' };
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
  const trimmed = xml.trim();
  if (!trimmed.startsWith('<?xml') || !trimmed.includes('<plist') || !trimmed.endsWith('</plist>')) return undefined;
  const match = xml.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]{1,64})<\/string>/);
  const value = match?.[1]?.trim();
  return validVersion(value) ? value : undefined;
}

export type BinaryPlistExecFile = (
  file: string,
  args: readonly string[],
  options: {
    encoding: 'utf8';
    timeout: number;
    maxBuffer: number;
    shell: false;
    windowsHide: true;
    env: Record<string, string>;
  },
  callback: (error: Error | null, stdout: string) => void,
) => void;

export function readBinaryPlistVersion(
  plistPath: string,
  execFileImpl: BinaryPlistExecFile = execFile,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    // Fixed macOS metadata parser, fixed key and argv, no shell and no app launch.
    execFileImpl('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plistPath], {
      encoding: 'utf8', timeout: 1_500, maxBuffer: 4_096, shell: false, windowsHide: true,
      env: buildScrubbedChildEnv(),
    }, (error, stdout) => resolve(!error && validVersion(stdout.trim()) ? stdout.trim() : undefined));
  });
}

async function boundedPlistVersion(bundlePath: string, parseBinaryPlist: (plistPath: string) => Promise<string | undefined>): Promise<string | undefined> {
  const file = await open(join(bundlePath, 'Contents', 'Info.plist'), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_PLIST_BYTES) return undefined;
    const buffer = Buffer.alloc(MAX_PLIST_BYTES + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_PLIST_BYTES) return undefined;
    const contents = buffer.subarray(0, bytesRead);
    if (contents.subarray(0, 8).toString('ascii') === 'bplist00') return await parseBinaryPlist(join(bundlePath, 'Contents', 'Info.plist'));
    return plistVersion(contents.toString('utf8'));
  } finally {
    await file.close();
  }
}

export interface MacOSHostInventoryOptions {
  readonly platform?: string;
  readonly architecture?: string;
  readonly applicationRoots?: readonly string[];
  readonly readBinaryPlistVersion?: (plistPath: string) => Promise<string | undefined>;
}

export function createMacOSHostInventorySource(options: MacOSHostInventoryOptions = {}): LocalHostInventorySource {
  return {
    platform: options.platform ?? platform(),
    architecture: options.architecture ?? arch(),
    async candidates() {
      const roots = options.applicationRoots ?? ['/Applications', join(homedir(), 'Applications')];
      const found: string[] = [];
      let unreadableRoot = false;
      for (const root of roots) {
        try {
          const directory = await opendir(root);
          let inspected = 0;
          for await (const entry of directory) {
            inspected += 1;
            if (inspected > MAX_ENTRIES_PER_ROOT) throw new Error('Application inventory exceeded its entry limit.');
            if (!entry.isDirectory() || !/^Adobe InDesign/i.test(entry.name)) continue;
            const candidatePath = join(root, entry.name);
            if (/\.app$/i.test(entry.name)) {
              found.push(candidatePath);
              continue;
            }
            // Adobe commonly nests `Adobe InDesign <year>.app` in a version folder.
            const nested = await opendir(candidatePath).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== 'ENOENT') unreadableRoot = true;
              return undefined;
            });
            if (!nested) continue;
            let nestedInspected = 0;
            for await (const child of nested) {
              nestedInspected += 1;
              if (nestedInspected > MAX_ENTRIES_PER_ROOT) throw new Error('Nested application inventory exceeded its entry limit.');
              if (child.isDirectory() && /^Adobe InDesign.*\.app$/i.test(child.name)) found.push(join(candidatePath, child.name));
            }
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unreadableRoot = true;
        }
      }
      if (unreadableRoot) throw new Error('Application inventory is incomplete.');
      return found.slice(0, MAX_ENTRIES_PER_ROOT * 2).sort();
    },
    async readBundleMetadata(bundlePath) {
      const version = await boundedPlistVersion(bundlePath, options.readBinaryPlistVersion ?? ((plistPath) => readBinaryPlistVersion(plistPath)));
      return version ? { version } : undefined;
    },
  };
}
