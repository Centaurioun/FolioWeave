import {rtfHeader,rtfText} from './production/editable-word.ts';
import JSZip from 'jszip';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { ProposalHash, ProposalId } from '../../packages/contracts/src/agent-proposals.ts';
import { loadAndValidateZipArchive } from '../../packages/idml-core/src/index.ts';
import { wordReviewMaterial } from './word-review-material.ts';
import type { ProjectRepository } from './repository.ts';

export const WordImageSelection = z.object({
  projectId: ProposalId, fileId: ProposalId, sourceSha256: ProposalHash,
  approved: z.array(ProposalHash).min(1).max(100), localUseConfirmed: z.literal(true),
}).strict();

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export async function exportWordImages(repo: ProjectRepository, input: z.infer<typeof WordImageSelection>) {
  const { projectId, fileId, sourceSha256, approved } = input;
  const { ir } = await wordReviewMaterial(repo, projectId, fileId, sourceSha256);
  const source = repo.getFileBuffer(fileId);
  if (!source || sha(source) !== sourceSha256 || new Set(approved).size !== approved.length ||
      ir.mediaLibrary.sourceSha256 !== sourceSha256) throw new Error('IMAGE_SELECTION_CHANGED');
  const { entries } = await loadAndValidateZipArchive(source, { archiveLabel: 'DOCX',
    maxCompressedBytes: 25 * 1024 * 1024, maxUncompressedBytes: 60 * 1024 * 1024,
    maxSingleEntryUncompressedBytes: 25 * 1024 * 1024, maxEntries: 1000, maxCompressionRatio: 120 });
  const available = new Map<string, Buffer>();
  for (const [path, entry] of entries) {
    if (/^word\/media\/[^/]+\.(?:png|jpe?g)$/i.test(path)) available.set(sha(entry.buffer), entry.buffer);
  }
  const zip = new JSZip();
  const inventory = [];
  const date = new Date('2000-01-01T00:00:00Z');
  for (const digest of approved) {
    const matches = ir.mediaLibrary.assets.filter(a => a.sha256 === digest);
    const image = available.get(digest);
    const asset = matches[0];
    if (!image || matches.length !== 1 || asset.rights.status === 'restricted' ||
        !asset.occurrences.length || asset.byteLength !== image.length) throw new Error('MEDIA_NOT_AVAILABLE');
    const png = asset.contentType === 'image/png' && image.length >= 45 &&
      image.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' && image.subarray(-8).toString('hex') === '49454e44ae426082';
    const jpeg = asset.contentType === 'image/jpeg' && image.length >= 5 &&
      image.readUIntBE(0, 3) === 0xffd8ff && image.readUInt16BE(image.length - 2) === 0xffd9;
    if (!png && !jpeg) throw new Error('UNSUPPORTED_WORD_IMAGE');
    const name = 'fw-' + digest + (png ? '.png' : '.jpg');
    zip.file(name, image, { date, compression: 'STORE' });
    inventory.push({ name, sha256: digest, bytes: image.length, sourcePositions: asset.occurrences.map(o => o.sourceOrder + 1),
      captionCandidates: asset.captions.map(c => c.text), sourceRights: asset.rights.status,
      placementApproved: false, publicationApproved: false });
  }
  const captions=inventory.flatMap(row=>row.captionCandidates.map((text,index)=>
    rtfText(row.name)+'\\tab '+(index+1)+'\\par '+rtfText(text)+'\\par\\par '));
  const review=captions.length?Buffer.from(rtfHeader+captions.join('')+'}','ascii'):null;
  if (review && review.length>8*1024*1024) throw new Error('CAPTION_REVIEW_TOO_LARGE');
  const captionReview=review?{name:'caption-candidates-'+sha(review).slice(0,16)+'.rtf',sha256:sha(review),
    validationStatus:'editor-review-required',count:captions.length}:null;
  if (review && captionReview) zip.file(captionReview.name,review,{date,compression:'DEFLATE'});
  const manifest = Buffer.from(JSON.stringify({ format: 'folioweave-word-images-v1', sourceSha256,
    validationStatus: 'editor-review-required', sourceAssets: ir.mediaLibrary.assets.length,
    captionReview, excludedAssets: ir.mediaLibrary.assets.length - inventory.length, inventory }, null, 2));
  if (manifest.length > 4 * 1024 * 1024) throw new Error('MEDIA_INVENTORY_TOO_LARGE');
  zip.file('manifest.json', manifest, { date, compression: 'STORE' });
  const bytes = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
  return { bytes, sha256: sha(bytes) };
}
