import React from 'react';

export interface DesignerWorkspaceSelection {
  fileId: string;
  spreadId?: string;
  frameId?: string;
  storyId?: string;
  articleId?: string;
}

export function DesignerContextSummary({
  fileName, spreadId, frameId, storyId, storyContext, storyEditSafety, articleId, articleTitle,
}: {
  fileName?: string;
  spreadId?: string;
  frameId?: string;
  storyId?: string;
  storyContext?: string;
  storyEditSafety?: string;
  articleId?: string;
  articleTitle?: string;
}) {
  if (!fileName && !spreadId && !frameId && !storyId && !articleId) return null;
  const storyReadOnly = Boolean(storyId && (storyContext !== 'document-active' || storyEditSafety !== 'safe-editable'));
  return (
    <section aria-label="Seçili editoryal bağlam" className="mb-3 rounded border border-[#D6CEBE] bg-[#FBF9F5] p-3 text-xs text-[#44403C]">
      <strong className="block text-[#1C1917]">Seçili editoryal bağlam</strong>
      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
        {fileName && <span>Kaynak: <bdi className="break-all font-mono">{fileName}</bdi></span>}
        {spreadId && <span>Forma: <bdi className="break-all font-mono">{spreadId}</bdi></span>}
        {frameId && <span>Çerçeve: <bdi className="break-all font-mono">{frameId}</bdi></span>}
        {storyId && <span>Story: <bdi className="break-all font-mono">{storyId}</bdi> · {storyReadOnly ? 'Salt okunur; düzenleme hedefi değildir' : 'Güvenli Story bağlamı'}</span>}
        {articleId && <span>Makale: {articleTitle ? <bdi>{articleTitle}</bdi> : null} <bdi className="break-all font-mono">({articleId})</bdi></span>}
      </div>
    </section>
  );
}
