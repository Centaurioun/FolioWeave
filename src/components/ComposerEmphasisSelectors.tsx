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
import { type ArticleStyleGroupSummary } from './composerModel.ts';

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
  stylesById: Map<string, IdmlStyleRecord>;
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
