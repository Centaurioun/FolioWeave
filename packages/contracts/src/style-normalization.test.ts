import test from 'node:test';
import assert from 'node:assert/strict';
import { collapseStyleName, normalizeStyleName } from './style-normalization.ts';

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
