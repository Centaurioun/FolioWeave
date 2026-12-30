import type { ValidatedArchiveSession } from '../../index.ts';
import type {
  ComposeIdmlEndnote,
  ComposeIdmlTable,
} from '../story-xml-structured.ts';

/** Supported offline operation: replace all text in one simple active Story with plain text. */
export interface ComposeIdmlCharacterRun {
  text: string;
  characterStyleId?: string;
}

export interface ComposeIdmlParagraph {
  text: string;
  paragraphStyleId: string;
  characterStyleId?: string;
  /** Optional ordered, plain-text character-style runs; inline objects remain unsupported. */
  characterRuns?: ComposeIdmlCharacterRun[];
  /** Optional compiled DOCX table structure emitted as valid IDML <Table> XML. */
  table?: ComposeIdmlTable;
  /** Optional compiled DOCX endnote metadata emitted as valid IDML Story XML. */
  endnote?: ComposeIdmlEndnote;
}

export interface ComposeIdmlStoryRequest {
  source: Buffer;
  storyId: string;
  /** Legacy single-paragraph form; use paragraphs to retain explicit boundaries. */
  text?: string;
  paragraphs?: Array<string | ComposeIdmlParagraph>;
  /** Default mapping used by `text` and `paragraphs: string[]`; mapped paragraph objects carry their own style. */
  paragraphStyleId?: string;
  characterStyleId?: string;
}

export interface ComposeIdmlStoryResult {
  buffer: Buffer;
  sourceSha256: string;
  outputSha256: string;
  changedStoryId: string;
  warnings: string[];
  overset: 'not-measured';
  nativeLayoutVerified: false;
  proofLabel: 'approximate-structural-idml';
}

export interface ComposeIdmlStoriesRequest {
  source: Buffer;
  replacements: Array<{
    storyId: string;
    paragraphs: Array<string | ComposeIdmlParagraph>;
    paragraphStyleId?: string;
    characterStyleId?: string;
  }>;
  /** Optional pre-validated archive session for `source`; SHA-256 is verified against `source`. */
  sourceSession?: ValidatedArchiveSession;
}

export interface ComposeIdmlStoriesResult extends Omit<ComposeIdmlStoryResult, 'changedStoryId'> {
  changedStoryIds: string[];
}

export interface ComposeIdmlStoriesWithSessionsResult {
  result: ComposeIdmlStoriesResult;
  sourceSession: ValidatedArchiveSession;
  outputSession: ValidatedArchiveSession;
}

export type ComposerGuardReasonCode =
  | 'FW-05-006:UNSUPPORTED_TABLE'
  | 'FW-05-006:UNSUPPORTED_FOOTNOTE'
  | 'FW-05-006:UNSUPPORTED_NOTE'
  | 'FW-05-006:UNSUPPORTED_HYPERLINK'
  | 'FW-05-006:UNSUPPORTED_NESTED_FRAME'
  | 'FW-05-006:UNSUPPORTED_ANCHORED_OBJECT'
  | 'FW-05-006:UNSUPPORTED_TEXT_VARIABLE'
  | 'FW-05-006:UNSUPPORTED_XML_ELEMENT'
  | 'FW-05-006:UNSUPPORTED_HIDDEN_TEXT'
  | 'FW-05-006:UNSUPPORTED_CHANGE_TRACKING'
  | 'FW-05-006:UNSUPPORTED_NESTED_STORY'
  | 'FW-05-006:UNSUPPORTED_RICH_CONSTRUCT';

export interface IdmlRichObjectGuardEntry {
  elementName: string;
  localName: string;
  reasonCode: ComposerGuardReasonCode;
  disposition: 'unsupported';
  nativePlacement: 'blocked-goal-a';
}

export interface IdmlRichObjectGuardReport {
  contractId: 'FW-05-006';
  safeToCompose: boolean;
  unsupportedEntries: IdmlRichObjectGuardEntry[];
  lossAccounting: {
    unsupportedConstructCount: number;
    silentDrops: 0;
  };
}

export interface OrderedStoryAnalysis {
  storyId: string;
  storyTitle?: string;
  fullText: string;
  paragraphRangeCount: number;
  paragraphMarkCount: number;
  appliedParagraphStyles: string[];
  appliedCharacterStyles: string[];
  unsupportedConstructs: string[];
}

export type OrderedXmlNode = Record<string, unknown> & { ':@'?: Record<string, string> };
