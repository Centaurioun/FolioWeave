import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import path from 'node:path';
import {z} from 'zod';
import {inspectIdmlBuffer} from '../../../packages/idml-core/src/index.ts';
import {composeIdmlStories} from '../../../packages/idml-core/src/composer/index.ts';
import type { AppleEventScriptRunner } from '../../../packages/native-bridge/src/appleevent-runner.ts';
import {exportIdmlFromIndd} from '../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import {COORDINATED_HOST_LOCK_PATH, withDurableHostLock} from '../../../packages/native-bridge/src/durable-host-lock.ts';
import {
  getLeaseWriterFenceToken,
  requireWriterFenceToken,
  tryAcquireProjectWriterLease,
} from '../writer-authority.ts';
import {resolveStageRunner} from './neon106/native-stage-executor.ts';
import {templateStorySlots, type TemplateStorySlot} from '../template-story-slots.ts';
import {isContentsPlaceholder} from './native-contents-target.ts';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const PrepareReference = z.object({
  snapshot:digest, reference:digest, mode:z.enum(['inspect','convert','template']),
  expectedSha256:digest.optional(), allowLaunch:z.boolean().default(false),
  articles:z.array(digest).max(100).default([]), contents:digest.optional(),
  retain:z.array(digest).max(1000).default([]), offset:z.number().int().min(0).default(0),
}).strict();
type Input = z.output<typeof PrepareReference>;
export const fingerprint = (data:Buffer|string) => createHash('sha256').update(data).digest('hex');
const inspect = (data:Buffer) => inspectIdmlBuffer(data,{fileId:'reference',fileName:'reference.idml'});

export type ConvertReferenceOptions = {
  runner?: AppleEventScriptRunner;
  syntheticHostLockPath?: string;
  onBeforeWrite?: () => void | Promise<void>;
};

export async function convertReference(
  data: Buffer,
  root: string,
  env: NodeJS.ProcessEnv,
  allowLaunch: boolean,
  options?: ConvertReferenceOptions,
) {
  const lease = await tryAcquireProjectWriterLease(root, { createRoot: false });
  if (!lease.acquired) throw Error('WORKSPACE_WRITER_BUSY');
  const fenceToken = getLeaseWriterFenceToken(lease.lease);
  let runDir: string | undefined;
  try {
    const {runner, hostIdentity} = await resolveStageRunner({
      root,
      options: {env, allowLaunch, runner: options?.runner},
    });
    requireWriterFenceToken(fenceToken);
    runDir = await mkdtemp(path.join(root, 'reference-'));
    const sourceInddPath = path.join(runDir, 'source.indd');
    const destinationIdmlPath = path.join(runDir, 'reference.idml');
    await options?.onBeforeWrite?.();
    requireWriterFenceToken(fenceToken);
    await writeFile(sourceInddPath, data, {flag: 'wx', mode: 0o600});
    const receipt = await withDurableHostLock(randomUUID(), lock =>
      exportIdmlFromIndd({
        sourceInddPath,
        destinationIdmlPath,
        runDir: runDir!,
        runner: async request => {
          await lock.transitionState('dispatched', {step: request.stepName});
          const result = await runner(request);
          await lock.transitionState('response-received');
          return result;
        },
      }), {hostIdentity, lockFilePath: options?.syntheticHostLockPath ?? COORDINATED_HOST_LOCK_PATH});
    requireWriterFenceToken(fenceToken);
    const output = await readFile(destinationIdmlPath);
    if (receipt.exportedIdmlSha256 !== fingerprint(output) || receipt.sourceInddSha256 !== fingerprint(data)) {
      throw Error('REFERENCE_CHANGED');
    }
    return output;
  } finally {
    try {
      if (runDir) await rm(runDir, {recursive: true, force: true});
    } finally {
      await lease.lease.release();
    }
  }
}

function contentsHint(slot:TemplateStorySlot) {
  if(slot.story.referencedByFrameIds.length!==1) return false;
  const labels=slot.story.appliedParagraphStyles.join(' ').normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase();
  return /\b(toc|contents|icindekiler)\b/.test(labels) ||
    (slot.story.sampleExcerpt.match(/\t\d+(?=\s|$)/gu)?.length??0)>=2;
}

function inventory(report:Awaited<ReturnType<typeof inspect>>) {
  const slots=new Map(templateStorySlots(report).map(slot=>[slot.story.storyId,slot]));
  return report.stories.filter(s=>s.isActive && s.storyContext==='document-active' && !isContentsPlaceholder(s))
    .map(story=>{
      const slot=slots.get(story.storyId);
      return {id:fingerprint(story.storyId),story,slot,contentsCandidate:!!slot && contentsHint(slot)};
    });
}
type Row=ReturnType<typeof inventory>[number];

function describe({id,story,slot,contentsCandidate}:Row) {
  return {id,page:slot?.page,characters:story.characterCount,editable:!!slot,
    position:slot?.position,reserved:slot?.reserved,contentsCandidate};
}

function replacements(rows:Row[],input:Input) {
  const assignments=[...input.articles,...input.retain];
  if(input.contents) assignments.push(input.contents);
  const ids=new Set(assignments);
  if(!input.articles.length || ids.size!==assignments.length || ids.size!==rows.length ||
    rows.some(row=>!ids.has(row.id))) throw Error('ACCOUNT_FOR_ALL_STORIES');
  return rows.filter(row=>!input.retain.includes(row.id)).map(({id,story,slot})=>{
    const toc=id===input.contents;
    if(!slot || (toc && story.referencedByFrameIds.length!==1)) throw Error('INELIGIBLE_SLOT');
    const marker=toc?'CONTENTS':'ARTICLE_'+(input.articles.indexOf(id)+1);
    return {storyId:story.storyId,paragraphStyleId:story.appliedParagraphStyles[0],
      paragraphs:['[[FOLIOWEAVE_'+marker+']]']};
  });
}

export async function prepareLayout(data:Buffer,input:Input) {
  if(input.mode==='template' && fingerprint(data)!==input.expectedSha256) throw Error('REFERENCE_CHANGED');
  const report=await inspect(data);
  const rows=inventory(report);
  const existing=report.stories.filter(isContentsPlaceholder);
  if(input.mode==='inspect') return {summary:{sha256:fingerprint(data),total:rows.length,
    existingContents:existing.length,stories:rows.slice(input.offset,input.offset+32).map(describe)}};
  if(existing.length+Number(!!input.contents)>1) throw Error('AMBIGUOUS_CONTENTS');
  const changes=replacements(rows,input);
  const retained=rows.filter(row=>input.retain.includes(row.id));
  if(retained.some(row=>row.slot?.position)) throw Error('RETAINED_ARTICLE_MARKER');
  const composed=await composeIdmlStories({source:data,replacements:changes});
  const checked=await inspect(composed.buffer);
  const stories=new Map(checked.stories.map(s=>[s.storyId,s]));
  if(changes.some(c=>stories.get(c.storyId)?.sampleExcerpt!==c.paragraphs[0])) throw Error('INVALID_TEMPLATE');
  return {output:composed.buffer,summary:{articles:input.articles.length,retained:input.retain.length,
    warnings:composed.warnings.slice(0,10)}};
}
