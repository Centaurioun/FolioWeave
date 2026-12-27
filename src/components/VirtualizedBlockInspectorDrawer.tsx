import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import type { ContentSegment, IdmlStyleRecord } from '../../packages/contracts/src/index.ts';
import {
  blockIsBlocked,
  blockNeedsCharacterStyle,
  type ArticleMetadata,
  type RoleStyleAssignment,
} from '../hooks/useIssueComposerState.ts';

export const DEFAULT_VIRTUAL_VIEWPORT_HEIGHT = 480;
export const DEFAULT_VIRTUAL_ROW_HEIGHT = 104;
export const DEFAULT_VIRTUAL_OVERSCAN = 4;
export const DEFAULT_EXPANDED_EXTRA_HEIGHT = 116;

export interface VirtualWindowParams {
  itemCount: number;
  scrollTop: number;
  viewportHeight: number;
  baseRowHeight: number;
  overscan: number;
  expandedIndices?: ReadonlySet<number>;
  expandedExtraHeight?: number;
}

export interface VirtualWindowResult {
  startIndex: number;
  endIndex: number;
  totalHeight: number;
  offsetTop: number;
  rowHeights: number[];
}

export function computeVirtualWindow(params: VirtualWindowParams): VirtualWindowResult {
  const {
    itemCount,
    scrollTop,
    viewportHeight,
    baseRowHeight,
    overscan,
    expandedIndices,
    expandedExtraHeight = DEFAULT_EXPANDED_EXTRA_HEIGHT,
  } = params;

  if (itemCount <= 0) {
    return { startIndex: 0, endIndex: 0, totalHeight: 0, offsetTop: 0, rowHeights: [] };
  }

  const hasExpanded = Boolean(expandedIndices && expandedIndices.size > 0);

  if (!hasExpanded) {
    const totalHeight = itemCount * baseRowHeight;
    const maxScrollTop = Math.max(0, totalHeight - viewportHeight);
    const clampedScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop);
    const visibleStart = Math.floor(clampedScrollTop / baseRowHeight);
    const visibleEnd = Math.ceil((clampedScrollTop + viewportHeight) / baseRowHeight);
    const startIndex = Math.max(0, Math.min(itemCount, visibleStart - overscan));
    const endIndex = Math.min(itemCount, Math.max(startIndex, visibleEnd + overscan));
    const rowHeights = new Array<number>(endIndex - startIndex).fill(baseRowHeight);
    return {
      startIndex,
      endIndex,
      totalHeight,
      offsetTop: startIndex * baseRowHeight,
      rowHeights,
    };
  }

  // Dynamic cumulative offset calculation when one or more rows are expanded
  const offsets = new Array<number>(itemCount + 1);
  offsets[0] = 0;
  for (let i = 0; i < itemCount; i += 1) {
    const height = baseRowHeight + (expandedIndices!.has(i) ? expandedExtraHeight : 0);
    offsets[i + 1] = offsets[i]! + height;
  }
  const totalHeight = offsets[itemCount]!;
  const maxScrollTop = Math.max(0, totalHeight - viewportHeight);
  const clampedScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop);

  // Binary search for first index whose bottom > clampedScrollTop
  let lo = 0;
  let hi = itemCount - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1]! <= clampedScrollTop) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const visibleStart = lo;

  const viewportBottom = clampedScrollTop + viewportHeight;
  let visibleEnd = visibleStart;
  while (visibleEnd < itemCount && offsets[visibleEnd]! < viewportBottom) {
    visibleEnd += 1;
  }

  const startIndex = Math.max(0, visibleStart - overscan);
  const endIndex = Math.min(itemCount, visibleEnd + overscan);
  const rowHeights: number[] = [];
  for (let i = startIndex; i < endIndex; i += 1) {
    rowHeights.push(offsets[i + 1]! - offsets[i]!);
  }

  return {
    startIndex,
    endIndex,
    totalHeight,
    offsetTop: offsets[startIndex]!,
    rowHeights,
  };
}

export function filterInspectorBlocks(
  blocks: readonly ContentSegment[],
  searchQuery: string,
  roleFilter: string,
  blockedOnly: boolean,
): ContentSegment[] {
  const normalizedQuery = searchQuery.trim().toLocaleLowerCase('tr-TR');
  const result: ContentSegment[] = [];

  for (const block of blocks) {
    if (roleFilter !== 'all' && block.role !== roleFilter) continue;
    if (blockedOnly && !blockIsBlocked(block)) continue;
    if (normalizedQuery) {
      const idMatch = block.sourceBlockId.toLocaleLowerCase('tr-TR').includes(normalizedQuery);
      const textMatch = block.text.toLocaleLowerCase('tr-TR').includes(normalizedQuery);
      const roleMatch = block.role.toLocaleLowerCase('tr-TR').includes(normalizedQuery);
      const styleMatch = (block.styleName ?? '').toLocaleLowerCase('tr-TR').includes(normalizedQuery);
      if (!idMatch && !textMatch && !roleMatch && !styleMatch) continue;
    }
    result.push(block);
  }

  return result;
}

export interface VirtualizedBlockInspectorDrawerProps {
  articleMeta: ArticleMetadata;
  roleStyles: Readonly<Record<string, RoleStyleAssignment>>;
  stylesById: ReadonlyMap<string, IdmlStyleRecord>;
  targetStoryLabel: string;
  onClose: () => void;
  viewportHeight?: number;
  baseRowHeight?: number;
  overscan?: number;
}

export const VirtualizedBlockInspectorDrawer: React.FC<VirtualizedBlockInspectorDrawerProps> = ({
  articleMeta,
  roleStyles,
  stylesById,
  targetStoryLabel,
  onClose,
  viewportHeight = DEFAULT_VIRTUAL_VIEWPORT_HEIGHT,
  baseRowHeight = DEFAULT_VIRTUAL_ROW_HEIGHT,
  overscan = DEFAULT_VIRTUAL_OVERSCAN,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [roleFilter, setRoleFilter] = useState('all');
  const [blockedOnly, setBlockedOnly] = useState(false);
  const [scrollTop, setScrollTop] = useState(0);
  const [expandedBlockIds, setExpandedBlockIds] = useState<Set<string>>(() => new Set());

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // Reset filters and scroll position when inspected article changes
  useEffect(() => {
    setSearchQuery('');
    setRoleFilter('all');
    setBlockedOnly(false);
    setScrollTop(0);
    setExpandedBlockIds(new Set());
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, [articleMeta.article.articleId]);

  // Reset scroll to top when filters change
  useEffect(() => {
    setScrollTop(0);
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, [searchQuery, roleFilter, blockedOnly]);

  // Escape key closes drawer
  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    },
    [onClose],
  );

  // Deterministic keyboard scrolling for expanded long block text region
  const handleExpandedTextKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    const element = event.currentTarget;
    const pageStep = Math.max(1, element.clientHeight - 24);
    if (
      event.key === 'PageDown' ||
      event.key === 'PageUp' ||
      event.key === 'Home' ||
      event.key === 'End' ||
      event.key === ' '
    ) {
      event.preventDefault();
      if (event.key === 'Home') {
        element.scrollTop = 0;
      } else if (event.key === 'End') {
        element.scrollTop = element.scrollHeight;
      } else {
        const direction = event.key === 'PageUp' || (event.key === ' ' && event.shiftKey) ? -1 : 1;
        element.scrollTop += direction * pageStep;
      }
    }
  }, []);

  const filteredBlocks = useMemo(
    () => filterInspectorBlocks(articleMeta.sortedBlocks, searchQuery, roleFilter, blockedOnly),
    [articleMeta.sortedBlocks, searchQuery, roleFilter, blockedOnly],
  );

  const expandedIndices = useMemo(() => {
    const indices = new Set<number>();
    if (expandedBlockIds.size === 0) return indices;
    for (let i = 0; i < filteredBlocks.length; i += 1) {
      if (expandedBlockIds.has(filteredBlocks[i]!.sourceBlockId)) {
        indices.add(i);
      }
    }
    return indices;
  }, [filteredBlocks, expandedBlockIds]);

  const virtualWindow = useMemo(
    () =>
      computeVirtualWindow({
        itemCount: filteredBlocks.length,
        scrollTop,
        viewportHeight,
        baseRowHeight,
        overscan,
        expandedIndices,
      }),
    [filteredBlocks.length, scrollTop, viewportHeight, baseRowHeight, overscan, expandedIndices],
  );

  const visibleBlocks = useMemo(
    () => filteredBlocks.slice(virtualWindow.startIndex, virtualWindow.endIndex),
    [filteredBlocks, virtualWindow.startIndex, virtualWindow.endIndex],
  );

  const toggleExpand = useCallback((sourceBlockId: string) => {
    setExpandedBlockIds((prev) => {
      const next = new Set(prev);
      if (next.has(sourceBlockId)) {
        next.delete(sourceBlockId);
      } else {
        next.add(sourceBlockId);
      }
      return next;
    });
  }, []);

  const rangeStart = filteredBlocks.length === 0 ? 0 : virtualWindow.startIndex + 1;
  const rangeEnd = virtualWindow.endIndex;

  return (
    <aside
      id="composer-block-inspector-drawer"
      role="region"
      aria-labelledby="composer-inspector-title"
      onKeyDown={handleKeyDown}
      className="flex w-full flex-col overflow-hidden rounded-lg border border-[#D6CEBE] bg-white shadow-xs lg:w-[36%] lg:min-w-[340px]"
    >
      {/* Drawer Header */}
      <div className="border-b border-[#E7E2D8] bg-[#FBF9F5] px-4 py-3.5">
        <div className="flex items-center justify-between gap-2">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-[#9A3412]">
            Sanallaştırılmış Blok Denetçisi
          </p>
          <div className="flex items-center gap-2">
            <span
              className="font-mono-tabular text-[11px] text-[#57534E]"
              data-testid="inspector-range-label"
            >
              Blok {rangeStart}–{rangeEnd} / {filteredBlocks.length}
            </span>
            <button
              type="button"
              onClick={onClose}
              aria-label="Blok denetçisini kapat"
              className="rounded border border-[#D6CEBE] bg-white p-1 text-[#57534E] transition-colors hover:bg-[#F3EFE8] hover:text-[#1C1917] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
        <h3
          id="composer-inspector-title"
          className="mt-1 font-serif-editorial text-lg font-semibold text-[#1C1917] [overflow-wrap:anywhere]"
        >
          {articleMeta.article.title}
        </h3>
        <p className="mt-0.5 break-all text-[11px] text-[#57534E]">
          Story: <code className="font-mono-tabular text-[#1C1917]">{targetStoryLabel}</code> · DOCX SHA-256:{' '}
          <code className="font-mono-tabular">{articleMeta.article.sourceSha256.slice(0, 12)}</code>
        </p>
      </div>

      {/* Filter Controls */}
      <div className="flex flex-col gap-2.5 border-b border-[#E7E2D8] bg-white p-3">
        <div className="relative">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#625C56]"
            aria-hidden="true"
          />
          <input
            ref={searchInputRef}
            id="composer-block-search"
            type="search"
            aria-label="Blok ara"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder="Blok ara..."
            className="w-full rounded-md border border-[#D6CEBE] bg-white py-1.5 pl-8 pr-3 text-sm text-[#1C1917] placeholder:text-[#625C56] focus:border-[#9A3412] focus:outline-none focus:ring-2 focus:ring-[#9A3412]/25"
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="sr-only" htmlFor="composer-block-role-filter">
            Rol filtresi
          </label>
          <select
            id="composer-block-role-filter"
            aria-label="Rol filtresi"
            value={roleFilter}
            onChange={(event) => setRoleFilter(event.target.value)}
            className="rounded-md border border-[#D6CEBE] bg-white px-2.5 py-1 text-xs font-medium text-[#1C1917] focus:border-[#9A3412] focus:outline-none focus:ring-2 focus:ring-[#9A3412]/25"
          >
            <option value="all">Tüm roller ({articleMeta.sortedBlocks.length})</option>
            {articleMeta.roles.map((role) => (
              <option key={role} value={role}>
                {role}
              </option>
            ))}
          </select>

          <label className="inline-flex cursor-pointer select-none items-center gap-2 text-xs font-medium text-[#57534E]">
            <input
              id="composer-blocked-only-toggle"
              type="checkbox"
              checked={blockedOnly}
              onChange={(event) => setBlockedOnly(event.target.checked)}
              className="h-4 w-4 rounded border-[#D6CEBE] accent-[#9A3412]"
            />
            <span>Yalnızca engelli ({articleMeta.blockedCount})</span>
          </label>
        </div>
      </div>

      {/* Virtualized Viewport */}
      {filteredBlocks.length === 0 ? (
        <div className="p-6 text-center text-sm text-[#57534E]">
          Filtreyle eşleşen blok bulunamadı.
        </div>
      ) : (
        <div
          ref={scrollContainerRef}
          data-testid="virtualized-block-viewport"
          tabIndex={0}
          role="region"
          aria-label={`${articleMeta.article.title} sanallaştırılmış blok listesi`}
          onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
          style={{ height: `${viewportHeight}px` }}
          className="relative overflow-y-auto focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#9A3412]"
        >
          <div style={{ height: `${virtualWindow.totalHeight}px`, position: 'relative' }}>
            <div
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                transform: `translateY(${virtualWindow.offsetTop}px)`,
              }}
            >
              {visibleBlocks.map((block, offsetIdx) => {
                const blocked = blockIsBlocked(block);
                const isExpanded = expandedBlockIds.has(block.sourceBlockId);
                const rowHeight = virtualWindow.rowHeights[offsetIdx] ?? baseRowHeight;
                const assigned = roleStyles[block.role];
                const paraStyleName = assigned?.paragraphStyleId
                  ? stylesById.get(assigned.paragraphStyleId)?.name ?? assigned.paragraphStyleId
                  : 'atanmadı';
                const needsChar = blockNeedsCharacterStyle(block);
                const charStyleName = assigned?.characterStyleId
                  ? stylesById.get(assigned.characterStyleId)?.name ?? assigned.characterStyleId
                  : 'atanmadı';
                const hasLongText = block.text.length > 110 || block.text.includes('\n');

                return (
                  <article
                    key={block.sourceBlockId}
                    data-testid="virtualized-block-row"
                    data-block-id={block.sourceBlockId}
                    data-blocked={blocked ? 'true' : 'false'}
                    data-expanded={isExpanded ? 'true' : 'false'}
                    data-role={block.role}
                    style={{ height: `${rowHeight}px` }}
                    className={`box-border flex flex-col overflow-hidden border-b border-[#E7E2D8] px-3.5 py-2.5 transition-colors ${
                      blocked
                        ? 'border-l-[3px] border-l-[#B45309] bg-[#FFFBEB] hover:bg-[#FEF3C7]/60'
                        : 'bg-white hover:bg-[#FBF9F5]'
                    }`}
                  >
                    <div className="mb-1 flex shrink-0 flex-wrap items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1.5">
                        <code className="font-mono-tabular text-[11px] font-medium text-[#57534E]">
                          #{block.orderIndex + 1} · {block.sourceBlockId}
                        </code>
                        {blocked && (
                          <span className="rounded-full border border-[#F59E0B]/40 bg-[#FEF3C7] px-2 py-0.5 text-[11px] font-semibold text-[#92400E]">
                            Engelli
                          </span>
                        )}
                      </div>
                      <span className="rounded bg-[#F3EFE8] px-2 py-0.5 font-mono-tabular text-[11px] text-[#57534E]">
                        {block.role}
                      </span>
                    </div>

                    {isExpanded ? (
                      <div
                        data-testid="expanded-block-text"
                        tabIndex={0}
                        role="region"
                        aria-label={`${block.sourceBlockId} tam blok metni`}
                        onKeyDown={handleExpandedTextKeyDown}
                        className="min-h-0 flex-1 overflow-y-auto rounded border border-[#E7E2D8] bg-[#FBF9F5]/60 px-2 py-1.5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#9A3412]"
                      >
                        <p className="whitespace-pre-wrap text-xs leading-5 text-[#1C1917] [overflow-wrap:anywhere]">
                          {block.text || '(Boş kaynak bloğu)'}
                        </p>
                      </div>
                    ) : (
                      <p
                        className={`min-h-0 flex-1 overflow-hidden text-xs leading-5 text-[#1C1917] [overflow-wrap:anywhere] ${
                          blocked ? 'line-clamp-1' : 'line-clamp-2'
                        }`}
                      >
                        {block.text || '(Boş kaynak bloğu)'}
                      </p>
                    )}

                    <div className="mt-1 flex shrink-0 items-center justify-between gap-1.5 text-[11px] text-[#57534E]">
                      <span className="truncate">
                        Stil: <code className="font-mono-tabular">{paraStyleName}</code>
                        {needsChar ? (
                          <>
                            {' · '}Karakter: <code className="font-mono-tabular">{charStyleName}</code>
                          </>
                        ) : null}
                      </span>
                      {hasLongText && (
                        <button
                          type="button"
                          onClick={() => toggleExpand(block.sourceBlockId)}
                          aria-expanded={isExpanded}
                          className="inline-flex shrink-0 items-center gap-0.5 font-medium text-[#9A3412] hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
                        >
                          {isExpanded ? (
                            <>
                              <span>Daralt</span>
                              <ChevronUp className="h-3 w-3" aria-hidden="true" />
                            </>
                          ) : (
                            <>
                              <span>Tamamını göster</span>
                              <ChevronDown className="h-3 w-3" aria-hidden="true" />
                            </>
                          )}
                        </button>
                      )}
                    </div>

                    {blocked && (
                      <p
                        className={`mt-1 shrink-0 text-[11px] font-medium text-[#92400E] ${
                          isExpanded ? '[overflow-wrap:anywhere]' : 'truncate'
                        }`}
                      >
                        Bulgular: {block.unsupportedFormattingFlags.join(', ') || block.preservationStatus}
                        {block.revisions.length > 0 ? ` · değişiklik: ${block.revisions.length}` : ''}
                        {block.referencedFootnoteIds.length > 0 ? ` · dipnot: ${block.referencedFootnoteIds.length}` : ''}
                        {block.inlineFormatting.hasLinks ? ' · bağlantı var' : ''}
                      </p>
                    )}
                  </article>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </aside>
  );
};
