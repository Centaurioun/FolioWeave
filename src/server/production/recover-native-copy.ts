import {mkdir, mkdtemp, realpath, rm, utimes, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {randomUUID} from 'node:crypto';
import type {AppleEventScriptRunner} from '../../../packages/native-bridge/src/appleevent-runner.ts';
import {withDurableHostLock, COORDINATED_HOST_LOCK_PATH} from '../../../packages/native-bridge/src/durable-host-lock.ts';
import {exportIdmlFromIndd} from '../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import {
  getLeaseWriterFenceToken,
  requireWriterFenceToken,
  tryAcquireProjectWriterLease,
} from '../writer-authority.ts';
import {resolveStageRunner} from './neon106/native-stage-executor.ts';
import {NativeDraftManifestSchema} from './native-draft-delivery.ts';
import {readBounded, sha256Hex} from './delivery-files.ts';

async function checked(root:string, name:string, limit:number, digest:string) {
  const bytes = await readBounded({path:join(root,name),limit});
  if (sha256Hex(bytes)!==digest) throw Error('RESTORE_ITEM_CHANGED');
  return bytes;
}

export type RecoverNativeCopyOptions = {
  runner?: AppleEventScriptRunner;
  syntheticHostLockPath?: string;
  onBeforeStageLinks?: () => void | Promise<void>;
};

// Verify an editable derivative, never save over the archive extraction.
// A delivery package does not contain the full application database.
export async function recoverNativeCopy(
  extracted: {root: string; manifestSha256: string},
  allowLaunch: boolean,
  options?: RecoverNativeCopyOptions,
) {
  const raw = await checked(extracted.root,'manifest.json',4*1024*1024,extracted.manifestSha256);
  const data = NativeDraftManifestSchema.parse(JSON.parse(raw.toString('utf8')));
  if (data.schemaVersion !== '1.1.0') throw Error('PLACEMENT_INVENTORY_REQUIRED');
  const root = await realpath(process.env.FOLIOWEAVE_DATA_DIR || join(homedir(),'.local','share','folioweave'));
  const lease = await tryAcquireProjectWriterLease(root, { createRoot: false });
  if (!lease.acquired) throw Error('WORKSPACE_WRITER_BUSY');
  const fenceToken = getLeaseWriterFenceToken(lease.lease);
  let runDir: string | undefined;
  try {
    const {runner, hostIdentity} = await resolveStageRunner({
      root,
      options: {env: process.env, allowLaunch, runner: options?.runner},
    });
    requireWriterFenceToken(fenceToken);
    runDir = await mkdtemp(join(root,'recovered-'));
    await mkdir(join(runDir,'Links'),{mode:0o700});
    await options?.onBeforeStageLinks?.();
    for (const link of data.linkInventory) {
      const bytes = await checked(extracted.root,link.name,link.sizeBytes,link.sha256);
      const file = join(runDir,link.name);
      requireWriterFenceToken(fenceToken);
      await writeFile(file,bytes,{flag:'wx',mode:0o600});
      await utimes(file,link.mtimeMs/1000,link.mtimeMs/1000);
    }
    const sourceInddPath = join(extracted.root,data.indd.name);
    await checked(extracted.root,data.indd.name,data.indd.sizeBytes,data.indd.sha256);
    const receipt = await withDurableHostLock(randomUUID(), lock =>
      exportIdmlFromIndd({runDir: runDir!,sourceInddPath,destinationIdmlPath:join(runDir!,'recovered.idml'),
        recovery:{placements:data.placementNames,sourceSha256:data.indd.sha256},runner:async request=>{
          await lock.transitionState('dispatched',{step:request.stepName});
          const reply=await runner(request);
          await lock.transitionState('response-received');
          return reply;
        }}),{hostIdentity,lockFilePath: options?.syntheticHostLockPath ?? COORDINATED_HOST_LOCK_PATH});
    if (!receipt.recoveryVerified || receipt.pageCount!==data.pageCount || receipt.linkSummary.missing ||
        receipt.linkSummary.total!==data.placementNames.length) throw Error('RESTORED_DRAFT_NOT_VERIFIED');
    requireWriterFenceToken(fenceToken);
    for (const link of data.linkInventory) await checked(runDir,link.name,link.sizeBytes,link.sha256);
    const name = 'recovered.indd';
    requireWriterFenceToken(fenceToken);
    const bytes = await readBounded({path:join(runDir,name),limit:128*1024*1024});
    return {path:join(runDir,name),sha256:sha256Hex(bytes),idmlSha256:receipt.exportedIdmlSha256,
      pageCount:receipt.pageCount,links:receipt.linkSummary.total,overset:false,missingFonts:receipt.missingFonts.length,
      validationStatus:'native-app-verified',projectRestoreCompleted:false,printReady:false,publicationApproved:false};
  } catch (error) {
    if (runDir) await rm(runDir, {recursive: true, force: true}).catch(() => undefined);
    throw error;
  } finally {
    await lease.lease.release();
  }
}
