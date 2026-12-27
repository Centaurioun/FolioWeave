import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import {
  inspectIdmlArchiveSession,
  withIdmlArchiveSessionScope,
} from '../packages/idml-core/src/index.ts';

test('request-scoped IDML archive cache does not share mutable entry buffers with consumers', async () => {
  const source = await buildSyntheticIdmlBuffer('minimal-valid');
  const options = { fileId: 'cache-isolation', fileName: 'minimal.idml' };

  await withIdmlArchiveSessionScope(async () => {
    const first = await inspectIdmlArchiveSession(source, options);
    const firstDesignmap = first.entries.get('designmap.xml');
    assert.ok(firstDesignmap, 'expected validated designmap.xml entry');
    const validatedBytes = Buffer.from(firstDesignmap.buffer);
    const validatedPageCount = first.report.counts.pages;
    const validatedManifestPath = first.report.zipManifest[0]?.path;
    const validatedStoryCount = first.storiesById.size;
    const validatedSpreadCount = first.spreadsById.size;

    firstDesignmap.buffer[0] = firstDesignmap.buffer[0]! ^ 0xff;
    first.report.counts.pages = -1;
    if (first.report.zipManifest[0]) first.report.zipManifest[0].path = 'mutated/path.xml';
    (first.storiesById as Map<string, readonly unknown[]>).clear();
    (first.spreadsById as Map<string, unknown>).clear();

    const cached = await inspectIdmlArchiveSession(source, options);
    const cachedDesignmap = cached.entries.get('designmap.xml');
    assert.ok(cachedDesignmap, 'expected cached validated designmap.xml entry');
    assert.deepEqual(
      cachedDesignmap.buffer,
      validatedBytes,
      'a consumer mutation must not poison the request-scoped cached archive entry',
    );
    assert.equal(cached.report.counts.pages, validatedPageCount, 'nested report objects must be isolated');
    assert.equal(cached.report.zipManifest[0]?.path, validatedManifestPath, 'report arrays must be isolated');
    assert.equal(cached.storiesById.size, validatedStoryCount, 'session maps must be isolated');
    assert.equal(cached.spreadsById.size, validatedSpreadCount, 'session maps must be isolated');
  });
});
