import { z } from 'zod';

export const IdmlGeometryBoundsSchema = z.object({
  top: z.number(),
  left: z.number(),
  bottom: z.number(),
  right: z.number(),
});

export const IdmlSpreadRecordSchema = z.object({
  spreadId: z.string().min(1),
  filePath: z.string().min(1),
  spreadType: z.enum(['document-spread', 'master-spread']),
  declaredOrder: z.number().int().nonnegative().nullable().optional(),
  declaredInDesignMap: z.boolean().optional(),
  pageCount: z.number().int().nonnegative(),
  pages: z.array(
    z.object({
      pageId: z.string(),
      name: z.string(),
      appliedMaster: z.string().nullable(),
      geometricBounds: z
        .object({
          top: z.number(),
          left: z.number(),
          bottom: z.number(),
          right: z.number(),
        })
        .nullable(),
      rawBounds: IdmlGeometryBoundsSchema.nullable().optional(),
      worldBounds: IdmlGeometryBoundsSchema.nullable().optional(),
      coordinateFrame: z.enum(['raw-object', 'spread-world']).optional(),
      polygon: z.array(z.object({ x: z.number(), y: z.number() })).nullable().optional(),
    })
  ),
  textFrameIds: z.array(z.string()),
  imageFrameIds: z.array(z.string()),
});

export type IdmlSpreadRecord = z.infer<typeof IdmlSpreadRecordSchema>;

/**
 * Maps each declared `designmap.xml` spread or master-spread `src` reference
 * to its 0-based declaration index (preserving first occurrence on duplicates).
 */
export function buildDeclaredSpreadOrderMap(refs: readonly string[]): Map<string, number> {
  const orderMap = new Map<string, number>();
  for (const ref of refs) {
    if (!orderMap.has(ref)) {
      orderMap.set(ref, orderMap.size);
    }
  }
  return orderMap;
}

/**
 * Filters out undeclared archive spreads (`declaredInDesignMap === false`) and
 * optionally restricts by `spreadType`, then sorts by `declaredOrder` ascending.
 *
 * Legacy reports missing `declaredOrder` / `declaredInDesignMap` remain supported:
 * spreads with `declaredInDesignMap === undefined` are kept and fall back to their
 * original array index when `declaredOrder` is absent.
 */
export function orderDeclaredSpreads(
  spreads: readonly IdmlSpreadRecord[],
  spreadType?: IdmlSpreadRecord['spreadType'],
): IdmlSpreadRecord[] {
  const indexed = spreads
    .map((spread, index) => ({ spread, index }))
    .filter(
      ({ spread }) =>
        spread.declaredInDesignMap !== false &&
        (spreadType === undefined || spread.spreadType === spreadType),
    );

  indexed.sort((a, b) => {
    if (spreadType === undefined && a.spread.spreadType !== b.spread.spreadType) {
      return a.spread.spreadType === 'document-spread' ? -1 : 1;
    }
    const orderA = typeof a.spread.declaredOrder === 'number' ? a.spread.declaredOrder : null;
    const orderB = typeof b.spread.declaredOrder === 'number' ? b.spread.declaredOrder : null;
    if (orderA !== null && orderB !== null && orderA !== orderB) {
      return orderA - orderB;
    }
    if (orderA !== null && orderB === null) return -1;
    if (orderA === null && orderB !== null) return 1;
    return a.index - b.index;
  });

  return indexed.map(({ spread }) => spread);
}
