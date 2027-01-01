import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { InspectComposedNativeDocumentOptions } from './document-lineage-observation.ts';
import {
  ComposedIdmlVerificationError,
  NativeComposedInspectionReportSchema,
  type NativeComposedInspectionReport,
} from './native-verification-contracts.ts';

const inventoryKeys = ['spreads', 'pages', 'textFrames', 'stories', 'fonts', 'fontReconciliation', 'graphicMeasurements'] as const;
const pageSize = 8;
const maxRows = 20_000;
const rowCount = () => z.number().int().min(0).max(maxRows);
const inventoryPageSchema = z.object({
  offset: rowCount(),
  nextOffset: rowCount().nullable(),
  totals: z.object({
    spreads: rowCount(), pages: rowCount(), textFrames: rowCount(), stories: rowCount(),
    fonts: rowCount(), fontReconciliation: rowCount(), graphicMeasurements: rowCount(),
  }).strict(),
}).strict();
const replySchema = NativeComposedInspectionReportSchema.extend({
  inventoryPage: inventoryPageSchema.optional(),
  inventoryCapture: z.string().regex(/^[a-f0-9]{32}$/).optional(),
});
type Reply = z.infer<typeof replySchema>;
type Page = NonNullable<Reply['inventoryPage']>;

function fail(reason: string): never {
  throw new ComposedIdmlVerificationError('NATIVE_COMPOSED_INSPECTION_FAILED', reason);
}

function verifyPage(reply: Reply, page: Page, offset: number) {
  const largest = Math.max(...Object.values(page.totals));
  const next = offset + pageSize < largest ? offset + pageSize : null;
  if (page.offset !== offset || page.nextOffset !== next) fail('Native inventory page cursor mismatch.');
  for (const key of inventoryKeys) {
    const expected = Math.min(pageSize, Math.max(0, page.totals[key] - offset));
    if ((reply[key]?.length ?? 0) !== expected) fail('Native inventory page is incomplete.');
  }
}

function inventoryIdentity(reply: Reply, page: Page): string {
  return JSON.stringify([reply.document, page.totals, reply.preflightSummary, reply.linkSummary]);
}

function appendInventory(report: Reply, next: Reply): void {
  report.spreads.push(...next.spreads);
  report.pages.push(...next.pages);
  report.textFrames.push(...next.textFrames);
  report.stories.push(...next.stories);
  report.fonts.push(...next.fonts);
  report.fontReconciliation?.push(...(next.fontReconciliation ?? []));
  report.graphicMeasurements?.push(...(next.graphicMeasurements ?? []));
}

async function requestPage(options: InspectComposedNativeDocumentOptions, params: Record<string, unknown>, offset?: number) {
  const dispatch = await options.runner({
    runDir: options.runDir,
    stepName: offset === undefined ? options.stepName : `${options.stepName}-inventory-${offset}`,
    params: offset === undefined ? params : { ...params, inventoryOffset: offset, recomposeBeforeSave: false },
    timeoutMs: options.timeoutMs ?? 15_000,
  });
  return { reply: parseReply(options, dispatch.parsedResult), resultPath: dispatch.resultPath };
}

function parseReply(options: InspectComposedNativeDocumentOptions, raw: unknown) {
  const parsed = replySchema.safeParse(raw);
  if (!parsed.success) fail('Invalid inspect-composed-document payload.');
  if (String(options.targetDocument.nativeDocumentId) !== parsed.data.document.id) {
    fail('Native inventory belongs to another document.');
  }
  return parsed.data;
}

async function readCapturedPage(options: InspectComposedNativeDocumentOptions, resultPath: string, capture: string, offset: number) {
  if (path.dirname(resultPath) !== await realpath(options.runDir)) fail('Invalid native inventory directory.');
  const file = await open(resultPath + `.inventory-${capture}-${offset}.json`, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > 512 * 1024) fail('Native inventory page exceeds its limit.');
    const bytes = Buffer.alloc(stat.size + 1);
    const read = await file.read(bytes, 0, bytes.length, 0);
    if (read.bytesRead !== stat.size) fail('Native inventory page changed while reading.');
    return parseReply(options, JSON.parse(bytes.toString('utf8', 0, stat.size)));
  } finally {
    await file.close();
  }
}

export async function readPagedComposedInspection(
  options: InspectComposedNativeDocumentOptions,
  params: Record<string, unknown>,
): Promise<NativeComposedInspectionReport> {
  const capture = randomBytes(16).toString('hex');
  const { reply: report, resultPath } = await requestPage(options, { ...params, inventoryCapture: capture });
  if (report.inventoryCapture && report.inventoryCapture !== capture) fail('Native inventory capture mismatch.');
  const first = report.inventoryPage;
  if (!first) return report;
  verifyPage(report, first, 0);
  const identity = inventoryIdentity(report, first);
  let offset = first.nextOffset;
  while (offset !== null) {
    const next = report.inventoryCapture
      ? await readCapturedPage(options, resultPath, capture, offset)
      : (await requestPage(options, params, offset)).reply;
    const page = next.inventoryPage;
    if (!page || inventoryIdentity(next, page) !== identity) fail('Native inventory changed during inspection.');
    verifyPage(next, page, offset);
    appendInventory(report, next);
    offset = page.nextOffset;
  }
  delete report.inventoryPage;
  delete report.inventoryCapture;
  return report;
}
