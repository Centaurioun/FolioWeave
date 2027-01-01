import type { StructuredArticle } from '../../packages/contracts/src/index.ts';
import { compileArticleForComposition } from './compiled-manuscript-composition.ts';
import { inspectNativeWordProjection } from './production/native-word-structures.ts';

// The basic parser cannot express grid spans in flat article segments.
// Keep the original loss ledger, and only unlock planning if the complete
// structured source can independently be reconstructed from these bytes.
export async function wordIntakeStatus(article: StructuredArticle, bytes: Buffer) {
  if (!article.lossAccounting.unsupportedBlocks) return 'parsed';
  try {
    const artifact = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
    const { blocks } = await inspectNativeWordProjection(bytes, artifact, { templateTypography: true });
    if (blocks.some((block) => block.merges?.length) || artifact.coverage.findings.some((f) => f.kind === 'equation')) {
      return 'parsed';
    }
  } catch {
    return 'partially-parsed';
  }
  return 'partially-parsed';
}
