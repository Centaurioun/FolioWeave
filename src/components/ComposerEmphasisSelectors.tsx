import React from 'react';
import {
  type CompositionEmphasisStyleMappings,
  type IdmlStyleRecord,
} from '../../packages/contracts/src/index.ts';
import {
  type ArticleEmphasisRequirements,
  type ArticleEmphasisStyleMappingState,
  type BlockDirectEmphasisKey,
  formatDirectEmphasisLabel,
  formatEmphasisKeyLabel,
} from './composerEmphasis.ts';
import {
  type ArticleComposerMappingState,
  type ArticleStyleGroupSummary,
  getMappingForStyleGroup,
  type ResolvedArticleEmphasisState,
} from './composerModel.ts';

export interface ComposerStyleGroupEmphasisSelectorsProps {
  articleId: string;
  controlSuffix: string;
  styleGroup: Pick<
    ArticleStyleGroupSummary,
    'role' | 'sourceStyleName' | 'distinctEmphasisKeys' | 'distinctCharacterStyleNames'
  >;
  emphasisStyleMappings: ArticleEmphasisStyleMappingState | undefined;
  characterStyles: IdmlStyleRecord[];
  inputClass: string;
  onEmphasisStyleChange: (articleId: string, key: BlockDirectEmphasisKey, value: string) => void;
  onNamedCharacterStyleChange: (articleId: string, styleName: string, value: string) => void;
}

export function ComposerStyleGroupEmphasisSelectors({
  articleId,
  controlSuffix,
  styleGroup,
  emphasisStyleMappings,
  characterStyles,
  inputClass,
  onEmphasisStyleChange,
  onNamedCharacterStyleChange,
}: ComposerStyleGroupEmphasisSelectorsProps) {
  return (
    <div className="space-y-2 border-t border-[#E7E2D8]/70 pt-2.5">
      <p className="text-[11px] leading-4 text-[#625C56]">
        Satır içi vurgu eşlemeleri bu makaledeki tüm stil grupları için ortak uygulanır.
      </p>
      {styleGroup.distinctEmphasisKeys.map((emphasisKey) => (
        <div key={emphasisKey}>
          <label
            className="mb-1 block text-xs font-medium text-[#57534E]"
            htmlFor={`emphasis-${articleId}-${controlSuffix}-${emphasisKey}`}
          >
            Karakter stili · {formatEmphasisKeyLabel(emphasisKey)}
          </label>
          <select
            id={`emphasis-${articleId}-${controlSuffix}-${emphasisKey}`}
            data-role={styleGroup.role}
            data-source-style={styleGroup.sourceStyleName ?? ''}
            data-emphasis-key={emphasisKey}
            className={inputClass}
            value={emphasisStyleMappings?.[emphasisKey] ?? ''}
            onChange={(event) => onEmphasisStyleChange(articleId, emphasisKey, event.target.value)}
          >
            <option value="">Stil seçilmedi</option>
            {characterStyles.map((style) => (
              <option key={style.styleId} value={style.styleId}>
                {style.name}
              </option>
            ))}
          </select>
        </div>
      ))}
      {styleGroup.distinctCharacterStyleNames.map((docxStyleName, styleIdx) => (
        <div key={docxStyleName}>
          <label
            className="mb-1 block text-xs font-medium text-[#57534E]"
            htmlFor={`charstyle-${articleId}-${controlSuffix}-${styleIdx}`}
          >
            DOCX karakter stili: {docxStyleName}
          </label>
          <select
            id={`charstyle-${articleId}-${controlSuffix}-${styleIdx}`}
            data-role={styleGroup.role}
            data-source-style={styleGroup.sourceStyleName ?? ''}
            data-docx-character-style={docxStyleName}
            className={inputClass}
            value={emphasisStyleMappings?.characterStyles?.[docxStyleName] ?? ''}
            onChange={(event) => onNamedCharacterStyleChange(articleId, docxStyleName, event.target.value)}
          >
            <option value="">Stil seçilmedi</option>
            {characterStyles.map((style) => (
              <option key={style.styleId} value={style.styleId}>
                {style.name}
              </option>
            ))}
          </select>
        </div>
      ))}
    </div>
  );
}

export interface ComposerArticleEmphasisSummaryTableProps {
  emphasisRequirements: ArticleEmphasisRequirements;
  sanitizedEmphasis: CompositionEmphasisStyleMappings | undefined;
  stylesById: ReadonlyMap<string, IdmlStyleRecord>;
}

export function ComposerArticleEmphasisSummaryTable({
  emphasisRequirements,
  sanitizedEmphasis,
  stylesById,
}: ComposerArticleEmphasisSummaryTableProps) {
  return (
    <div className="rounded border border-[#E7E2D8] bg-[#FBF9F5] p-2.5">
      <p className="mb-1.5 text-xs font-semibold text-[#1C1917]">
        Makale vurgu ve karakter stili eşlemeleri
      </p>
      <table className="w-full border-collapse text-left text-xs">
        <thead>
          <tr className="border-b border-[#E7E2D8] text-[#625C56]">
            <th className="py-1 font-medium">Vurgu / DOCX karakter stili</th>
            <th className="py-1 font-medium">IDML karakter stili</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[#E7E2D8]/60 font-mono-tabular text-[#1C1917]">
          {emphasisRequirements.directEmphasis.map((item) => {
            const mappedId = sanitizedEmphasis?.[item.key];
            const mappedStyle = mappedId ? stylesById.get(mappedId) : undefined;
            return (
              <tr key={`review-direct-${item.key}`}>
                <td className="py-1 pr-2 text-[#57534E]">
                  {formatDirectEmphasisLabel(item.key)} ({item.blockCount} blok)
                </td>
                <td className="py-1 break-words">
                  {mappedStyle?.name ?? mappedId ?? 'atanmadı'}
                </td>
              </tr>
            );
          })}
          {emphasisRequirements.namedCharacterStyles.map((item) => {
            const mappedId = sanitizedEmphasis?.characterStyles?.[item.styleName];
            const mappedStyle = mappedId ? stylesById.get(mappedId) : undefined;
            return (
              <tr key={`review-named-${item.styleName}`}>
                <td className="py-1 pr-2 text-[#57534E]">
                  DOCX: {item.styleName} ({item.blockCount} blok)
                </td>
                <td className="py-1 break-words">
                  {mappedStyle?.name ?? mappedId ?? 'atanmadı'}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export interface ComposerStyleGroupReviewTableProps {
  styleGroups: ArticleStyleGroupSummary[];
  articleMapping: ArticleComposerMappingState | undefined;
  resolvedEmphasis: ResolvedArticleEmphasisState;
  stylesById: ReadonlyMap<string, IdmlStyleRecord>;
}

export function ComposerStyleGroupReviewTable({
  styleGroups,
  articleMapping,
  resolvedEmphasis,
  stylesById,
}: ComposerStyleGroupReviewTableProps) {
  return (
    <table className="w-full border-collapse text-left text-xs">
      <thead>
        <tr className="border-b border-[#E7E2D8] text-[#625C56]">
          <th className="py-1 font-medium">Rol / Kaynak stili</th>
          <th className="py-1 font-medium">Paragraf / Karakter stili</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-[#E7E2D8]/60 font-mono-tabular text-[#1C1917]">
        {styleGroups.map((styleGroup) => {
          const mapped = getMappingForStyleGroup(articleMapping, styleGroup);
          const paragraphStyle = mapped?.paragraphStyleId
            ? stylesById.get(mapped.paragraphStyleId)
            : undefined;
          const onlyEmphasisKey =
            !styleGroup.requiresEmphasisMappings && styleGroup.distinctEmphasisKeys.length === 1
              ? styleGroup.distinctEmphasisKeys[0]
              : undefined;
          const resolvedSingleCharStyleId =
            mapped?.characterStyleId ??
            (onlyEmphasisKey
              ? resolvedEmphasis.mappings?.[onlyEmphasisKey] ??
                articleMapping?.emphasisStyleMappings?.[onlyEmphasisKey]
              : undefined);
          const characterStyle = resolvedSingleCharStyleId
            ? stylesById.get(resolvedSingleCharStyleId)
            : undefined;
          const emphasisParts: string[] = [];
          if (styleGroup.requiresEmphasisMappings) {
            for (const emphasisKey of styleGroup.distinctEmphasisKeys) {
              const mappedId =
                resolvedEmphasis.mappings?.[emphasisKey] ??
                articleMapping?.emphasisStyleMappings?.[emphasisKey];
              const mappedStyle = mappedId ? stylesById.get(mappedId) : undefined;
              emphasisParts.push(
                `${formatEmphasisKeyLabel(emphasisKey)}: ${mappedStyle?.name ?? 'atanmadı'}`
              );
            }
            for (const charStyleName of styleGroup.distinctCharacterStyleNames) {
              const mappedId =
                resolvedEmphasis.mappings?.characterStyles?.[charStyleName] ??
                articleMapping?.emphasisStyleMappings?.characterStyles?.[charStyleName];
              const mappedStyle = mappedId ? stylesById.get(mappedId) : undefined;
              emphasisParts.push(`${charStyleName}: ${mappedStyle?.name ?? 'atanmadı'}`);
            }
          }
          const styleSummary =
            styleGroup.requiresEmphasisMappings && emphasisParts.length > 0
              ? `${paragraphStyle?.name ?? 'atanmadı'} · ${emphasisParts.join(', ')}`
              : styleGroup.mixedCharacterStyleBlocks
              ? `${paragraphStyle?.name ?? 'atanmadı'} (düz ${styleGroup.blockCount - styleGroup.characterStyleBlockCount} · vurgulu ${styleGroup.characterStyleBlockCount}: + ${characterStyle?.name ?? 'atanmadı'})`
              : styleGroup.needsCharacterStyle
              ? `${paragraphStyle?.name ?? 'atanmadı'} + ${characterStyle?.name ?? 'atanmadı'}`
              : paragraphStyle?.name ?? 'atanmadı';
          const rowLabel = styleGroup.hasSiblingSourceStyles
            ? `${styleGroup.role} · ${styleGroup.sourceStyleName ?? 'adsız'} (${styleGroup.blockCount})`
            : `${styleGroup.role} (${styleGroup.blockCount})`;
          return (
            <tr key={styleGroup.groupKey}>
              <td className="py-1.5 pr-2 text-[#57534E]">{rowLabel}</td>
              <td className="py-1.5 break-words">{styleSummary}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
