import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyEditorialSlotRole,
  collapseStyleName,
  normalizeStyleName,
} from './index.ts';

test('normalizeStyleName and collapseStyleName fold Turkish diacritics and İ/ı without corrupting ASCII I', () => {
  assert.equal(normalizeStyleName('Başlık'), 'baslik');
  assert.equal(normalizeStyleName('Alt Başlık'), 'alt baslik');
  assert.equal(normalizeStyleName('Ara Başlık'), 'ara baslik');
  assert.equal(normalizeStyleName('Resim Altı'), 'resim alti');
  assert.equal(normalizeStyleName('Alıntı'), 'alinti');
  assert.equal(normalizeStyleName('İmza'), 'imza');
  assert.equal(normalizeStyleName('Dipnot'), 'dipnot');
  assert.equal(normalizeStyleName('Gövde Metni'), 'govde metni');

  // Decomposed Unicode forms (e.g. I + combining dot above, or JS toLowerCase() i\u0307)
  assert.equal(normalizeStyleName('I\u0307mza'), 'imza');
  assert.equal(normalizeStyleName('i\u0307mza'), 'imza');

  // Exact uppercase ANA BAŞLIK, precomposed/decomposed ş, and dotted/dotless I
  assert.equal(normalizeStyleName('ANA BAŞLIK'), 'ana baslik');
  assert.equal(normalizeStyleName('ANA BAS\u0327LIK'), 'ana baslik');
  assert.equal(normalizeStyleName('Ana bas\u0327l\u0131k'), 'ana baslik');
  assert.equal(normalizeStyleName('ANA BAŞLİK'), 'ana baslik');
  assert.equal(normalizeStyleName('ANA BAŞLI\u0307K'), 'ana baslik');
  assert.equal(collapseStyleName('ANA BAŞLIK'), 'anabaslik');
  assert.equal(collapseStyleName('ANA BAS\u0327LIK'), 'anabaslik');
  assert.equal(collapseStyleName('ANA BAŞLİK'), 'anabaslik');

  // Capitalized English styles must keep ASCII I as i (never dotless ı)
  assert.equal(normalizeStyleName('TITLE'), 'title');
  assert.equal(normalizeStyleName('SUBTITLE'), 'subtitle');
  assert.equal(normalizeStyleName('BYLINE'), 'byline');
  assert.equal(normalizeStyleName('CAPTION'), 'caption');
  assert.equal(normalizeStyleName('HEADING 1'), 'heading 1');
  assert.equal(normalizeStyleName('Body Text First Indent'), 'body text first indent');
  assert.equal(normalizeStyleName('Body Text Indent'), 'body text indent');

  // Separator-collapsed form
  assert.equal(collapseStyleName('Alt Başlık'), 'altbaslik');
  assert.equal(collapseStyleName('Ara_Başlık'), 'arabaslik');
  assert.equal(collapseStyleName('Resim-Altı'), 'resimalti');
  assert.equal(collapseStyleName('Body Text First Indent'), 'bodytextfirstindent');

  // Empty / nullish safety
  assert.equal(normalizeStyleName(null), '');
  assert.equal(normalizeStyleName(undefined), '');
  assert.equal(collapseStyleName('   '), '');
});

test('classifyEditorialSlotRole classifies Turkish subheadings, Turkish aliases, and uppercase ASCII styles in strict specificity order', () => {
  // Turkish subheadings must never be shadowed by headline/baslik
  assert.equal(classifyEditorialSlotRole('Alt Başlık'), 'subtitle');
  assert.equal(classifyEditorialSlotRole('ALT BAŞLIK'), 'subtitle');
  assert.equal(classifyEditorialSlotRole('Ara Başlık'), 'heading');
  assert.equal(classifyEditorialSlotRole('ARA BAŞLIK'), 'heading');

  // Turkish aliases
  assert.equal(classifyEditorialSlotRole('Resim Altı'), 'caption');
  assert.equal(classifyEditorialSlotRole('Fotoğraf Altı'), 'caption');
  assert.equal(classifyEditorialSlotRole('Altyazı'), 'caption');
  assert.equal(classifyEditorialSlotRole('İmza'), 'byline');
  assert.equal(classifyEditorialSlotRole('I\u0307mza'), 'byline');
  assert.equal(classifyEditorialSlotRole('Yazar'), 'byline');
  assert.equal(classifyEditorialSlotRole('Alıntı'), 'pullQuote');
  assert.equal(classifyEditorialSlotRole('Gövde Metni'), 'body');
  assert.equal(classifyEditorialSlotRole('ANA BAŞLIK'), 'headline');
  assert.equal(classifyEditorialSlotRole('ANA BAS\u0327LIK'), 'headline');
  assert.equal(classifyEditorialSlotRole('ANA BAŞLİK'), 'headline');

  // Uppercase ASCII styles (must keep ASCII I as i, never tr-TR dotless ı)
  assert.equal(classifyEditorialSlotRole('HEADLINE'), 'headline');
  assert.equal(classifyEditorialSlotRole('TITLE'), 'headline');
  assert.equal(classifyEditorialSlotRole('SUBTITLE'), 'subtitle');
  assert.equal(classifyEditorialSlotRole('BYLINE'), 'byline');
  assert.equal(classifyEditorialSlotRole('CAPTION'), 'caption');
  assert.equal(classifyEditorialSlotRole('HEADING'), 'heading');
  assert.equal(classifyEditorialSlotRole('BASLIK'), 'headline');
  assert.equal(classifyEditorialSlotRole('METIN'), 'body');
  assert.equal(classifyEditorialSlotRole('PULL QUOTE'), 'pullQuote');

  // Strict specificity precedence
  assert.equal(classifyEditorialSlotRole('Caption Text'), 'caption');
  assert.equal(classifyEditorialSlotRole('Resim Altı Metni'), 'caption');
  assert.equal(classifyEditorialSlotRole('Subheading'), 'subtitle');

  // Optional includeBody: false for callers with fallback-only body behavior
  assert.equal(classifyEditorialSlotRole('Gövde Metni', { includeBody: false }), null);
  assert.equal(classifyEditorialSlotRole('METIN', { includeBody: false }), null);
  assert.equal(classifyEditorialSlotRole('Body Text', { includeBody: false }), null);
  assert.equal(classifyEditorialSlotRole('Alt Başlık', { includeBody: false }), 'subtitle');
  assert.equal(classifyEditorialSlotRole('HEADLINE', { includeBody: false }), 'headline');

  // Empty / nullish / unrecognized
  assert.equal(classifyEditorialSlotRole(null), null);
  assert.equal(classifyEditorialSlotRole(undefined), null);
  assert.equal(classifyEditorialSlotRole('   '), null);
  assert.equal(classifyEditorialSlotRole('Folio Page Number'), null);
});
