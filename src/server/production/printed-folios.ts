import { z } from 'zod';
import { NativePageEvidence } from './native-pages.ts';
import { reviewFolios } from './folio-review.ts';

export const FolioInput = z
  .object({
    pdfSha256: z.string().regex(/^[0-9a-f]{64}$/),
    observations: z
      .array(
        z
          .object({
            physicalPage: z.number().int().positive(),
            printedObservation: z.string().max(128).nullable(),
            expectedHidden: z.boolean(),
          })
          .strict(),
      )
      .max(10000),
    contents: z
      .array(z.object({ position: z.number().int().positive(), label: z.string().max(128) }).strict())
      .max(100),
  })
  .strict();

export function printedFolios(data: unknown, input: z.infer<typeof FolioInput>) {
  const proof = NativePageEvidence.parse(data);
  if (proof.pdfSha256 !== input.pdfSha256) throw new Error('STALE_PROOF');
  const observations = new Map(input.observations.map((o) => [o.physicalPage, o]));
  if (
    observations.size !== input.observations.length ||
    input.observations.some((o) => o.physicalPage > proof.pages)
  )
    throw new Error('INVALID_OBSERVATIONS');
  const pages = Array.from({ length: proof.pages }, (_, i) => {
    const observed = observations.get(i + 1);
    return {
      physicalPage: i + 1,
      nativeLabel: proof.pageLabels?.[i] ?? null,
      printedObservation: observed?.printedObservation ?? null,
      expectedHidden: observed?.expectedHidden ?? false,
      observationSource: observed ? ('editor' as const) : null,
    };
  });
  const toc = input.contents.map((row) => {
    const article = proof.articles.find((a) => a.position === row.position);
    if (!article || article.firstComposedPageIndex === null || article.unmeasuredFrameCount)
      throw new Error('UNMEASURED_START');
    return { ...row, physicalPage: article.firstComposedPageIndex + 1 };
  });
  return reviewFolios(pages, toc);
}
