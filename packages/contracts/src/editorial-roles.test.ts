import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyStyleRole,
  inferSpreadContentRole,
  mapStyleRoleToArchetypeSlotRole,
  mapStyleRoleToPlannerSlot,
} from './index.ts';

test('classifyStyleRole classifies Turkish and English editorial styles without shadowing', () => {
  assert.equal(classifyStyleRole('Başlık'), 'headline');
  assert.equal(classifyStyleRole('ANA BAŞLIK'), 'headline');
  assert.equal(classifyStyleRole('Alt Başlık'), 'subtitle');
  assert.equal(classifyStyleRole('Spot_Metin'), 'subtitle');
  assert.equal(classifyStyleRole('Ara Başlık'), 'heading');
  assert.equal(classifyStyleRole('Resim Altı'), 'caption');
  assert.equal(classifyStyleRole('Alıntı'), 'pullquote');
  assert.equal(classifyStyleRole('İmza'), 'byline');
  assert.equal(classifyStyleRole('Dipnot'), 'footnote');
  assert.equal(classifyStyleRole('Dipnot_Metni'), 'footnote');
  assert.equal(classifyStyleRole('Tablo_Baslik'), 'table');
  assert.equal(classifyStyleRole('Table Cell'), 'table');
  assert.equal(classifyStyleRole('Gövde Metni'), 'body');
  assert.equal(classifyStyleRole('ParagraphStyle/Govde_Metin'), 'body');
  assert.equal(classifyStyleRole('Suitable Note', { pointSize: 9.5 }), 'unclassified');
  assert.equal(classifyStyleRole('Kutu Notu', { pointSize: 9.5 }), 'unclassified');
  assert.equal(classifyStyleRole('Custom Large', { pointSize: 24 }), 'headline');
  assert.equal(classifyStyleRole('Custom Deck', { pointSize: 14 }), 'subtitle');
  assert.equal(classifyStyleRole('Custom Small', { pointSize: 7.5 }), 'caption');
});

test('slot mapping helpers align design-dna and issue-planner slot vocabularies', () => {
  assert.equal(mapStyleRoleToArchetypeSlotRole('body'), 'body-flow');
  assert.equal(mapStyleRoleToPlannerSlot('body'), 'body');
  assert.equal(mapStyleRoleToArchetypeSlotRole('footnote'), 'footnote-zone');
  assert.equal(mapStyleRoleToPlannerSlot('footnote'), 'footnote');
  assert.equal(mapStyleRoleToArchetypeSlotRole('table'), 'table-zone');
  assert.equal(mapStyleRoleToPlannerSlot('table'), 'table');
  assert.equal(mapStyleRoleToArchetypeSlotRole('pullquote'), 'pullquote');
  assert.equal(mapStyleRoleToPlannerSlot('pullquote'), 'pullQuote');
  assert.equal(mapStyleRoleToArchetypeSlotRole('unclassified'), null);
  assert.equal(mapStyleRoleToPlannerSlot('unclassified'), null);
});

test('inferSpreadContentRole avoids misclassifying 2-thread hero spreads as interview', () => {
  assert.equal(
    inferSpreadContentRole({
      pageCount: 2,
      textFrameCount: 3,
      imageFrameCount: 1,
      imageOccupancyRatio: 0.25,
      hasHeroImage: true,
      threadCount: 2,
      maxThreadWordCapacity: 900,
      detectedRoles: ['headline', 'body'],
      styleNames: ['Baslik_Ana', 'Govde_Metin'],
    }),
    'essay'
  );

  assert.equal(
    inferSpreadContentRole({
      pageCount: 2,
      textFrameCount: 2,
      imageFrameCount: 1,
      imageOccupancyRatio: 0.2,
      hasHeroImage: true,
      threadCount: 2,
      detectedRoles: ['headline', 'body'],
      styleNames: ['Söyleşi Başlık', 'Konusmaci_Kalin', 'Govde_Metin'],
    }),
    'interview'
  );

  assert.equal(
    inferSpreadContentRole({
      pageCount: 2,
      textFrameCount: 1,
      imageFrameCount: 2,
      imageOccupancyRatio: 0.55,
      hasHeroImage: true,
      threadCount: 1,
      detectedRoles: ['caption'],
      styleNames: ['Resim Altı'],
    }),
    'photo-essay'
  );

  assert.equal(
    inferSpreadContentRole({
      pageCount: 1,
      textFrameCount: 1,
      imageFrameCount: 0,
      detectedRoles: ['body'],
      styleNames: ['Govde_Metin'],
    }),
    'column'
  );

  assert.equal(
    inferSpreadContentRole({
      pageCount: 2,
      textFrameCount: 2,
      imageFrameCount: 0,
      maxThreadWordCapacity: 1900,
      detectedRoles: ['headline', 'body'],
      styleNames: ['Baslik_Ana', 'Govde_Metin'],
    }),
    'dossier'
  );
});
