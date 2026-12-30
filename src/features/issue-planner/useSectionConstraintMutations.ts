import type { Dispatch, SetStateAction } from 'react';
import type {
  IssuePlanArticleItem,
  IssueSectionConstraint,
  VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import { applyOptionalSectionNumber } from './issuePlannerActions.ts';
import type { OptionalSectionNumberField } from './issuePlannerModel.ts';

interface UseSectionConstraintMutationsOptions {
  baselinePlan: VersionedIssuePlan | null;
  baselineSectionById: ReadonlyMap<string, IssueSectionConstraint>;
  sectionConstraints: IssueSectionConstraint[];
  isBusy: boolean;
  isSaving: boolean;
  setSectionConstraints: Dispatch<SetStateAction<IssueSectionConstraint[]>>;
  setSectionConstraintsTouched: Dispatch<SetStateAction<boolean>>;
  setItems: Dispatch<SetStateAction<IssuePlanArticleItem[]>>;
}

export function useSectionConstraintMutations(options: UseSectionConstraintMutationsOptions) {
  const {
    baselinePlan,
    baselineSectionById,
    sectionConstraints,
    isBusy,
    isSaving,
    setSectionConstraints,
    setSectionConstraintsTouched,
    setItems,
  } = options;

  const handleAddSection = () => {
    const sectionId = `section-${globalThis.crypto.randomUUID()}`;
    setSectionConstraintsTouched(true);
    setSectionConstraints((previous) => [
      ...previous,
      {
        sectionId,
        sectionLabel: 'Yeni bölüm',
        orderIndex: previous.length,
        locked: false,
        startPageParity: 'any',
      },
    ]);
  };

  const handleRemoveDraftSection = (sectionId: string) => {
    if (baselineSectionById.has(sectionId)) return;
    setSectionConstraints((previous) => {
      const next = previous.filter((section) => section.sectionId !== sectionId);
      if (next.length === 0 && baselinePlan?.sectionConstraints === undefined) {
        setSectionConstraintsTouched(false);
      }
      return next;
    });
    setItems((previous) =>
      previous.map((item) => {
        if (item.sectionId !== sectionId) return item;
        const { sectionId: _removed, ...rest } = item;
        return rest;
      })
    );
  };

  const updateSection = (sectionId: string, update: Partial<IssueSectionConstraint>) => {
    setSectionConstraintsTouched(true);
    setSectionConstraints((previous) =>
      previous.map((section) => (section.sectionId === sectionId ? { ...section, ...update } : section))
    );
  };

  const handleSectionPanelLabelChange = (sectionId: string, sectionLabel: string) => {
    updateSection(sectionId, { sectionLabel });
    setItems((previous) =>
      previous.map((item) => (item.sectionId === sectionId ? { ...item, sectionLabel } : item))
    );
  };

  const updateOptionalSectionNumber = (
    sectionId: string,
    field: OptionalSectionNumberField,
    value: string
  ) => {
    if (isBusy || isSaving) return;
    const targetSection = sectionConstraints.find((section) => section.sectionId === sectionId);
    if (targetSection?.locked) return;
    setSectionConstraintsTouched(true);
    setSectionConstraints((previous) =>
      applyOptionalSectionNumber(previous, sectionId, field, value)
    );
  };

  return {
    handleAddSection,
    handleRemoveDraftSection,
    updateSection,
    handleSectionPanelLabelChange,
    updateOptionalSectionNumber,
  };
}
