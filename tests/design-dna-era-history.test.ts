import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ArchetypeLibraryStore } from '../packages/design-dna/src/index.ts';
import { buildSyntheticIdmlBuffer, getSampleDesignProfile } from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { DesignDnaView } from '../src/components/r25/DesignDnaWorkspaceView.tsx';
import {
  appendProjectEditorialOverride,
  buildProjectDesignDnaSummary,
  extractProjectDesignDna,
  type PersistedProjectDesignDnaState,
} from '../src/server/design-dna-state.ts';

test('Design DNA scopes override history to the selected era and preserves the project ledger', async () => {
  const report = await inspectIdmlBuffer(await buildSyntheticIdmlBuffer('minimal-valid'), {
    fileId: 'history', fileName: 'history.idml', isSampleData: false,
  });
  let designProfile = { ...getSampleDesignProfile(), isSampleData: false };
  let state: PersistedProjectDesignDnaState | undefined;
  for (const eraId of ['spring', 'summer', 'fall']) {
    ({ state, designProfile } = extractProjectDesignDna({
      projectId: 'history', publicationName: designProfile.publicationName, reports: [report],
      existingProfile: designProfile, existingState: state, eraId,
    }));
    const store = ArchetypeLibraryStore.fromJSON(state.library);
    store.reviewArchetype(designProfile.archetypes[0].archetypeId, {
      decision: 'approved', actorId: 'editor', reason: 'Synthetic approval', expectedEraId: eraId,
    });
    state.library = store.toJSON();
  }
  assert.ok(state);
  for (const [eraId, reason] of [['spring', 'First choice'], ['fall', 'Other choice'], ['spring', 'Last choice']]) {
    const selected = state.library.archetypes.find((item) => item.designEraId === eraId);
    assert.ok(selected);
    ({ state } = appendProjectEditorialOverride({
      state, expectedStateVersion: state.stateVersion, actorId: 'editor', reason,
      targetDesignEraId: eraId, selectedDesignEraId: eraId, selectedArchetypeId: selected.archetypeId,
    }));
  }

  const designDna = buildProjectDesignDnaSummary(state);
  const before = JSON.stringify(designDna);
  const render = (selectedEraId: string) => renderToStaticMarkup(
    createElement(DesignDnaView, { designProfile, designDna, selectedEraId }),
  );
  const spring = render('spring');
  assert.ok(!spring.includes('Other choice'), 'Fall history leaked into the selected spring era');
  assert.match(spring, /First choice.*Last choice/s);
  assert.match(spring, /Seçili dönemdeki değişiklikler \(2\)/);
  assert.match(spring, /Proje kayıt zinciri doğrulandı \(3\)/);
  const fall = render('fall');
  assert.match(fall, /Other choice/);
  assert.doesNotMatch(fall, /First choice|Last choice/);
  const summer = render('summer');
  assert.doesNotMatch(summer, /First choice|Other choice|Last choice|Seçili dönemdeki değişiklikler/);
  assert.match(summer, /Proje kayıt zinciri doğrulandı \(3\)/);
  assert.equal(JSON.stringify(designDna), before);
});
