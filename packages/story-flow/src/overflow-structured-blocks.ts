import type {
  EditorialFlowBlock,
  ExistingFrameThreadLink,
  LayoutFrameGeometry,
  TypographyLockSpec,
  WrappedLine,
} from './overflow-layout.ts';

export function paragraphSpacingLines(typography: TypographyLockSpec): number {
  const totalSpacingPt = typography.paragraphSpaceBeforePt + typography.paragraphSpaceAfterPt;
  if (totalSpacingPt <= 0) return 0;
  return Math.ceil(totalSpacingPt / typography.leadingPt);
}

/**
 * Compute deterministic bounded line budgets for editorial blocks including
 * compiled DOCX tables and endnotes while preserving exact wrapped characters.
 */
export function estimateStructuredBlockLinesWithWrapper(
  block: EditorialFlowBlock,
  charsPerLine: number,
  typography: TypographyLockSpec,
  wrapText: (text: string, maxCharsPerLine: number) => WrappedLine[]
): { lines: WrappedLine[]; totalLines: number } {
  const lines = wrapText(block.text, charsPerLine);
  const spacingLines = paragraphSpacingLines(typography);

  if (block.role === 'table') {
    const metrics = block.tableMetrics;
    if (metrics) {
      const colCount = Math.max(1, metrics.columnCount);
      const charsPerCellLine = Math.max(4, Math.floor((charsPerLine - (colCount - 1) * 2) / colCount));
      let rowLines = 0;
      if (metrics.cellTexts && metrics.cellTexts.length > 0) {
        for (const row of metrics.cellTexts) {
          let maxCellLines = 1;
          for (const cellText of row) {
            const cellWrapped = wrapText(cellText, charsPerCellLine);
            if (cellWrapped.length > maxCellLines) {
              maxCellLines = cellWrapped.length;
            }
          }
          // Account for cell text lines plus bounded row padding/rule height (1 line)
          rowLines += maxCellLines + 1;
        }
      } else {
        rowLines = metrics.rowCount * 2;
      }
      // Top/bottom table border budget (+1 line) plus paragraph spacing
      return { lines, totalLines: Math.max(lines.length, rowLines) + 1 + spacingLines };
    }
    const inferredRows = Math.max(1, block.text.split(/\r\n?|\n/).length);
    return { lines, totalLines: lines.length + inferredRows + 1 + spacingLines };
  }

  if (block.role === 'endnote') {
    // Endnote block adds 1 line for endnote divider/index spacing on top of wrapped text
    return { lines, totalLines: lines.length + 1 + spacingLines };
  }

  return { lines, totalLines: lines.length + spacingLines };
}

export function validateExistingLinks(
  initialFrames: readonly LayoutFrameGeometry[],
  existingLinks: readonly ExistingFrameThreadLink[]
): { valid: boolean; diagnostics: string[] } {
  const diagnostics: string[] = [];
  const frameIds = new Set(initialFrames.map((f) => f.frameId));
  const linkById = new Map<string, ExistingFrameThreadLink>();

  for (const link of existingLinks) {
    if (!frameIds.has(link.frameId)) {
      diagnostics.push(`Link references unknown frame "${link.frameId}".`);
      continue;
    }
    if (linkById.has(link.frameId)) {
      diagnostics.push(`Duplicate thread link entry for frame "${link.frameId}".`);
      continue;
    }
    linkById.set(link.frameId, link);
  }

  for (const link of linkById.values()) {
    if (link.previousFrameId !== null) {
      const prev = linkById.get(link.previousFrameId);
      if (!prev) {
        diagnostics.push(
          frameIds.has(link.previousFrameId)
            ? `Frame "${link.frameId}" PreviousTextFrame "${link.previousFrameId}" has no link entry in existingLinks.`
            : `Frame "${link.frameId}" PreviousTextFrame references unknown frame "${link.previousFrameId}".`
        );
      } else if (prev.nextFrameId !== link.frameId) {
        diagnostics.push(
          `Non-reciprocal link: "${link.frameId}" -> prev "${link.previousFrameId}", but "${link.previousFrameId}" next is "${String(prev.nextFrameId)}".`
        );
      }
    }
    if (link.nextFrameId !== null) {
      const next = linkById.get(link.nextFrameId);
      if (!next) {
        diagnostics.push(
          frameIds.has(link.nextFrameId)
            ? `Frame "${link.frameId}" NextTextFrame "${link.nextFrameId}" has no link entry in existingLinks.`
            : `Frame "${link.frameId}" NextTextFrame references unknown frame "${link.nextFrameId}".`
        );
      } else if (next.previousFrameId !== link.frameId) {
        diagnostics.push(
          `Non-reciprocal link: "${link.frameId}" -> next "${link.nextFrameId}", but "${link.nextFrameId}" prev is "${String(next.previousFrameId)}".`
        );
      }
    }
  }

  // Detect cycles and multiple heads
  const heads = [...linkById.values()].filter((l) => l.previousFrameId === null);
  if (linkById.size > 0 && heads.length === 0) {
    diagnostics.push('Thread cycle detected: no head frame (previousFrameId === null).');
  } else if (heads.length > 1) {
    diagnostics.push(
      `Ambiguous thread: multiple head frames (${heads.map((h) => h.frameId).join(', ')}).`
    );
  }

  for (const head of heads) {
    const visited = new Set<string>();
    let current: string | null = head.frameId;
    let hitUnknownFrame = false;
    while (current !== null) {
      if (visited.has(current)) {
        diagnostics.push(`Thread cycle detected revisiting frame "${current}".`);
        break;
      }
      const node = linkById.get(current);
      if (!node) {
        hitUnknownFrame = true;
        break;
      }
      visited.add(current);
      current = node.nextFrameId;
    }
    if (!hitUnknownFrame && heads.length === 1 && visited.size !== linkById.size) {
      diagnostics.push(
        `Disconnected or cyclic thread: reached ${visited.size} of ${linkById.size} linked frames.`
      );
    }
  }

  return { valid: diagnostics.length === 0, diagnostics };
}
