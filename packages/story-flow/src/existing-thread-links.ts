export interface ThreadLinkFrameRef {
  readonly frameId: string;
}

export interface ThreadLinkEntry {
  readonly frameId: string;
  readonly previousFrameId: string | null;
  readonly nextFrameId: string | null;
}

export interface ExistingLinksValidationResult {
  valid: boolean;
  diagnostics: string[];
  orderedFrameIds: string[];
}

export function validateExistingLinks(
  initialFrames: readonly ThreadLinkFrameRef[],
  existingLinks: readonly ThreadLinkEntry[]
): ExistingLinksValidationResult {
  const diagnostics: string[] = [];
  const frameIds = new Set(initialFrames.map((f) => f.frameId));
  const linkById = new Map<string, ThreadLinkEntry>();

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

  let orderedFrameIds: string[] = [];
  for (const head of heads) {
    const visited = new Set<string>();
    const chain: string[] = [];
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
      chain.push(current);
      current = node.nextFrameId;
    }
    if (!hitUnknownFrame && heads.length === 1 && visited.size !== linkById.size) {
      diagnostics.push(
        `Disconnected or cyclic thread: reached ${visited.size} of ${linkById.size} linked frames.`
      );
    }
    if (heads.length === 1) {
      orderedFrameIds = chain;
    }
  }

  return { valid: diagnostics.length === 0, diagnostics, orderedFrameIds };
}

export function checkInitialFramesMatchThreadOrder(
  initialFrames: readonly ThreadLinkFrameRef[],
  expectedPrefix: readonly string[]
): { matches: boolean; orderMessage?: string } {
  const actualPrefix = initialFrames.slice(0, expectedPrefix.length).map((f) => f.frameId);
  const matches =
    actualPrefix.length === expectedPrefix.length &&
    expectedPrefix.every((frameId, idx) => actualPrefix[idx] === frameId);
  if (matches) {
    return { matches: true };
  }
  return {
    matches: false,
    orderMessage: `initialFrames order [${initialFrames.map((f) => f.frameId).join(' -> ')}] does not match existingLinks head-to-tail thread order [${expectedPrefix.join(' -> ')}].`,
  };
}
