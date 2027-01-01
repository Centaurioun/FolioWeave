export type TransferReviewReason =
  | 'section_layout'
  | 'text_direction'
  | 'word_structure'
  | 'complex_script_format'
  | 'bookmark'
  | 'property'
  | 'loss_accounting'
  | 'paragraph_identity';

export class TransferReviewRequired extends Error {
  constructor(readonly reason: TransferReviewReason) {
    super('WORD_TEMPLATE_TRANSFER_REQUIRES_MANUAL_REVIEW');
  }
}
