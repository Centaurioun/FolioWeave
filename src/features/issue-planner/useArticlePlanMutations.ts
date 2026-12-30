import type { Dispatch, SetStateAction } from 'react';
import type {
  IssuePlanArticleItem,
  IssueSectionConstraint,
  LayoutArchetype,
  StructuredArticle,
} from '../../../packages/contracts/src/index.ts';
import {
  applyArticleArchetypeChange,
  applyArticleBindingConfirmed,
  applyArticleSectionChange,
  applyArticleStoryBinding,
  createArticlePlanItem,
  removeArticleItemAt,
  reorderArticleItems,
  toggleArticleLockAt,
} from './issuePlannerActions.ts';

interface UseArticlePlanMutationsOptions {
  items: IssuePlanArticleItem[];
  sectionConstraints: IssueSectionConstraint[];
  archetypes: LayoutArchetype[];
  articleById: ReadonlyMap<string, StructuredArticle>;
  setItems: Dispatch<SetStateAction<IssuePlanArticleItem[]>>;
  setSectionConstraintsTouched: Dispatch<SetStateAction<boolean>>;
  updateSection: (sectionId: string, update: Partial<IssueSectionConstraint>) => void;
}

export function useArticlePlanMutations(options: UseArticlePlanMutationsOptions) {
  const {
    items,
    sectionConstraints,
    archetypes,
    articleById,
    setItems,
    setSectionConstraintsTouched,
    updateSection,
  } = options;

  const handleArticleSectionChange = (index: number, sectionId: string) => {
    const destination = sectionConstraints.find((section) => section.sectionId === sectionId);
    const current = sectionConstraints.find((section) => section.sectionId === items[index].sectionId);
    if (current?.locked || destination?.locked) return;
    setSectionConstraintsTouched(true);
    setItems((previous) => applyArticleSectionChange(previous, index, sectionId, destination));
  };

  const handleArticleSectionLabelChange = (index: number, sectionLabel: string) => {
    const sectionId = items[index].sectionId;
    const section = sectionConstraints.find((candidate) => candidate.sectionId === sectionId);
    if (section?.locked) return;
    if (section) {
      updateSection(section.sectionId, { sectionLabel });
      setItems((previous) =>
        previous.map((item) => (item.sectionId === section.sectionId ? { ...item, sectionLabel } : item))
      );
      return;
    }
    setItems((previous) =>
      previous.map((item, itemIndex) => (itemIndex === index ? { ...item, sectionLabel } : item))
    );
  };

  const handleMoveItem = (index: number, direction: -1 | 1) => {
    const reordered = reorderArticleItems(items, index, direction);
    if (reordered) setItems(reordered);
  };

  const handleToggleLock = (index: number) => {
    setItems((previous) => toggleArticleLockAt(previous, index));
  };

  const handleRemoveItem = (index: number) => {
    const item = items[index];
    const section = sectionConstraints.find((candidate) => candidate.sectionId === item.sectionId);
    if (item.locked || section?.locked) return;
    setItems((previous) => removeArticleItemAt(previous, index));
  };

  const handleAddArticleToPlan = (article: StructuredArticle) => {
    const newItem = createArticlePlanItem(article, archetypes, items.length);
    setItems((previous) => [...previous, newItem]);
  };

  const handleArchetypeChange = (index: number, archetypeId: string) => {
    const article = articleById.get(items[index].articleId);
    const archetype = archetypes.find((candidate) => candidate.archetypeId === archetypeId);
    setItems((previous) =>
      applyArticleArchetypeChange(previous, { index, archetypeId, article, archetype })
    );
  };

  const handleStoryBindingChange = (
    index: number,
    targetIssueFileId: string | null,
    targetStoryId: string | null
  ) => {
    setItems((previous) =>
      applyArticleStoryBinding(previous, { index, targetIssueFileId, targetStoryId })
    );
  };

  const handleBindingConfirmedChange = (index: number, confirmed: boolean) => {
    setItems((previous) => applyArticleBindingConfirmed(previous, { index, confirmed }));
  };

  return {
    handleArticleSectionChange,
    handleArticleSectionLabelChange,
    handleMoveItem,
    handleToggleLock,
    handleRemoveItem,
    handleAddArticleToPlan,
    handleArchetypeChange,
    handleStoryBindingChange,
    handleBindingConfirmedChange,
  };
}
