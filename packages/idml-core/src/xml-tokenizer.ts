export type XmlTokenizerState =
  | 'TEXT'
  | 'TAG_OPEN'
  | 'TAG_NAME'
  | 'ATTR_SPACE'
  | 'ATTR_NAME'
  | 'ATTR_EQ'
  | 'ATTR_VALUE_QUOTED'
  | 'CLOSING_TAG'
  | 'PI'
  | 'COMMENT'
  | 'CDATA'
  | 'BANG_DECL';

export interface XmlTokenizerOptions {
  readonly entryPath: string;
  readonly maxDepth: number;
}

export interface XmlTokenizerResult {
  readonly maxObservedDepth: number;
}

const FORBIDDEN_DTD_KEYWORDS = new Set(['DOCTYPE', 'ENTITY', 'ELEMENT', 'ATTLIST']);

function isXmlWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isAsciiWordChar(code: number): boolean {
  return isAsciiLetter(code) || isAsciiDigit(code) || code === 0x5f || code === 0x2d;
}

function isNameStartChar(code: number): boolean {
  return isAsciiLetter(code) || code === 0x5f || code === 0x3a || code >= 0x80;
}

function isNameChar(code: number): boolean {
  return isNameStartChar(code) || isAsciiDigit(code) || code === 0x2d || code === 0x2e;
}

interface DelimitedConstruct {
  readonly delimiter: string;
  readonly unclosedReason: string;
}

const PI_CONSTRUCT: DelimitedConstruct = {
  delimiter: '?>',
  unclosedReason: 'içinde kapatılmamış XML işleme yönergesi tespit edildi',
};

const COMMENT_CONSTRUCT: DelimitedConstruct = {
  delimiter: '-->',
  unclosedReason: 'içinde kapatılmamış XML yorumu tespit edildi',
};

const CDATA_CONSTRUCT: DelimitedConstruct = {
  delimiter: ']]>',
  unclosedReason: 'içinde kapatılmamış CDATA bölümü tespit edildi',
};

type StateStepHandler = (session: XmlTokenizerSession) => void;

class XmlTokenizerSession {
  private readonly xmlText: string;
  private readonly entryPath: string;
  private readonly maxDepth: number;
  private readonly len: number;
  private readonly stack: string[] = [];

  private state: XmlTokenizerState = 'TEXT';
  private pos = 0;
  private tokenStart = 0;
  private tagNameStart = 0;
  private currentTagName = '';
  private sawAttrSpace = false;
  private attrQuote = 0;
  private attrQuoteStart = 0;
  private maxObservedDepth = 0;

  constructor(xmlText: string, options: XmlTokenizerOptions) {
    this.xmlText = xmlText;
    this.entryPath = options.entryPath;
    this.maxDepth = options.maxDepth;
    this.len = xmlText.length;
  }

  run(): XmlTokenizerResult {
    while (this.pos < this.len) {
      STATE_HANDLERS[this.state](this);
    }
    this.validateEndOfInput();
    return { maxObservedDepth: this.maxObservedDepth };
  }

  private currentChar(): number {
    return this.xmlText.charCodeAt(this.pos);
  }

  private skipWhile(predicate: (code: number) => boolean): number {
    const start = this.pos;
    while (this.pos < this.len && predicate(this.currentChar())) {
      this.pos += 1;
    }
    return this.pos - start;
  }

  private failSyntax(reason: string, offset = this.pos): never {
    throw new Error(`GUVENLIK_IHLALI_XML_SYNTAX: "${this.entryPath}" malformed XML — ${reason} (offset ${offset}).`);
  }

  private failDepth(effectiveDepth: number): never {
    throw new Error(
      `GUVENLIK_IHLALI_XML_DEPTH: "${this.entryPath}" XML iç içe geçme derinliği sınırını aştı (${effectiveDepth} > ${this.maxDepth}, offset ${this.tokenStart}).`,
    );
  }

  private assertNotEof(reason: string): void {
    if (this.pos >= this.len) {
      this.failSyntax(reason, this.tokenStart);
    }
  }

  private isAtCdataClose(): boolean {
    return (
      this.pos + 2 < this.len &&
      this.xmlText.charCodeAt(this.pos + 1) === 0x5d &&
      this.xmlText.charCodeAt(this.pos + 2) === 0x3e
    );
  }

  private enterElement(isSelfClosing: boolean): void {
    const effectiveDepth = this.stack.length + 1;
    if (effectiveDepth > this.maxDepth) {
      this.failDepth(effectiveDepth);
    }
    if (effectiveDepth > this.maxObservedDepth) {
      this.maxObservedDepth = effectiveDepth;
    }
    if (!isSelfClosing) {
      this.stack.push(this.currentTagName);
    }
  }

  private consumeSelfClosingTag(): void {
    if (this.pos + 1 >= this.len || this.xmlText.charCodeAt(this.pos + 1) !== 0x3e) {
      this.failSyntax(`bozuk kendi kendini kapatan etiket <${this.currentTagName}/> tespit edildi`);
    }
    this.enterElement(true);
    this.state = 'TEXT';
    this.pos += 2;
  }

  private tryCloseOpeningTag(): boolean {
    const ch = this.currentChar();
    if (ch === 0x3e) {
      this.enterElement(false);
      this.state = 'TEXT';
      this.pos += 1;
      return true;
    }
    if (ch === 0x2f) {
      this.consumeSelfClosingTag();
      return true;
    }
    return false;
  }

  private enterBangConstruct(): void {
    if (this.xmlText.startsWith('!--', this.pos)) {
      this.state = 'COMMENT';
      this.pos += 3;
      return;
    }
    if (this.xmlText.startsWith('![CDATA[', this.pos)) {
      this.state = 'CDATA';
      this.pos += 8;
      return;
    }
    this.state = 'BANG_DECL';
    this.pos += 1;
  }

  consumeDelimited(construct: DelimitedConstruct): void {
    const end = this.xmlText.indexOf(construct.delimiter, this.pos);
    if (end === -1) {
      this.failSyntax(construct.unclosedReason, this.tokenStart);
    }
    this.state = 'TEXT';
    this.pos = end + construct.delimiter.length;
  }

  private popMatchingTag(closeName: string): void {
    if (this.stack.length === 0) {
      this.failSyntax(`eşleşmeyen XML kapanış etiketi </${closeName}> tespit edildi`, this.tokenStart);
    }
    const expected = this.stack.pop()!;
    if (expected !== closeName) {
      this.failSyntax(
        `uyumsuz XML kapanış etiketi </${closeName}> tespit edildi (beklenen </${expected}>)`,
        this.tokenStart,
      );
    }
  }

  private extractBangKeyword(): string | null {
    this.skipWhile(isXmlWhitespace);
    const kwStart = this.pos;
    this.skipWhile(isAsciiLetter);
    if (this.pos === kwStart) {
      return null;
    }
    const hasBoundary = this.pos >= this.len || !isAsciiWordChar(this.currentChar());
    return hasBoundary ? this.xmlText.slice(kwStart, this.pos).toUpperCase() : null;
  }

  failBangDeclaration(): never {
    const keyword = this.extractBangKeyword();
    if (keyword !== null && FORBIDDEN_DTD_KEYWORDS.has(keyword)) {
      throw new Error(
        `GUVENLIK_IHLALI_XXE: "${this.entryPath}" içinde yasaklanmış XML DOCTYPE veya ENTITY bildirimi tespit edildi (offset ${this.tokenStart}).`,
      );
    }
    this.failSyntax('içinde izin verilmeyen XML bildirimi tespit edildi', this.tokenStart);
  }

  stepText(): void {
    const ch = this.currentChar();
    if (ch === 0x3c) {
      this.tokenStart = this.pos;
      this.state = 'TAG_OPEN';
      this.pos += 1;
      return;
    }
    if (ch === 0x5d && this.isAtCdataClose()) {
      this.failSyntax('metin içeriğinde geçersiz "]]>" dizisi tespit edildi');
    }
    this.pos += 1;
  }

  stepTagOpen(): void {
    const ch = this.currentChar();
    if (ch === 0x21) {
      this.enterBangConstruct();
      return;
    }
    if (ch === 0x3f) {
      this.state = 'PI';
      this.pos += 1;
      return;
    }
    if (ch === 0x2f) {
      this.state = 'CLOSING_TAG';
      this.pos += 1;
      return;
    }
    if (isNameStartChar(ch)) {
      this.tagNameStart = this.pos;
      this.state = 'TAG_NAME';
      this.pos += 1;
      return;
    }
    this.failSyntax('geçersiz XML etiket başlangıcı tespit edildi', this.tokenStart);
  }

  stepTagName(): void {
    this.skipWhile(isNameChar);
    this.currentTagName = this.xmlText.slice(this.tagNameStart, this.pos);
    this.assertNotEof(`kapatılmamış XML açılış etiketi <${this.currentTagName}> tespit edildi`);
    if (isXmlWhitespace(this.currentChar())) {
      this.sawAttrSpace = true;
      this.state = 'ATTR_SPACE';
      this.pos += 1;
      return;
    }
    if (this.tryCloseOpeningTag()) {
      return;
    }
    this.failSyntax('etiket adında beklenmeyen karakter tespit edildi');
  }

  stepAttrSpace(): void {
    if (this.skipWhile(isXmlWhitespace) > 0) {
      this.sawAttrSpace = true;
    }
    this.assertNotEof(`kapatılmamış XML açılış etiketi <${this.currentTagName}> tespit edildi`);
    if (this.tryCloseOpeningTag()) {
      return;
    }
    if (!isNameStartChar(this.currentChar())) {
      this.failSyntax('XML etiketi içinde beklenmeyen karakter tespit edildi');
    }
    if (!this.sawAttrSpace) {
      this.failSyntax('XML nitelikleri arasında zorunlu boşluk eksik');
    }
    this.state = 'ATTR_NAME';
    this.pos += 1;
  }

  stepAttrName(): void {
    this.skipWhile(isNameChar);
    this.skipWhile(isXmlWhitespace);
    this.assertNotEof('kapatılmamış XML niteliği tespit edildi');
    if (this.currentChar() !== 0x3d) {
      this.failSyntax('XML niteliği sonrasında "=" bekleniyordu');
    }
    this.state = 'ATTR_EQ';
    this.pos += 1;
  }

  stepAttrEq(): void {
    this.skipWhile(isXmlWhitespace);
    this.assertNotEof('kapatılmamış XML nitelik değeri tespit edildi');
    const ch = this.currentChar();
    if (ch !== 0x22 && ch !== 0x27) {
      this.failSyntax('XML nitelik değeri tırnak içine alınmamış');
    }
    this.attrQuote = ch;
    this.attrQuoteStart = this.pos;
    this.state = 'ATTR_VALUE_QUOTED';
    this.pos += 1;
  }

  stepAttrValueQuoted(): void {
    while (this.pos < this.len) {
      const ch = this.currentChar();
      if (ch === this.attrQuote) {
        this.sawAttrSpace = false;
        this.state = 'ATTR_SPACE';
        this.pos += 1;
        return;
      }
      if (ch === 0x3c) {
        this.failSyntax('XML nitelik değeri içinde ham "<" karakteri yasaktır');
      }
      this.pos += 1;
    }
  }

  stepClosingTag(): void {
    if (!isNameStartChar(this.currentChar())) {
      this.failSyntax('bozuk XML kapanış etiketi tespit edildi', this.tokenStart);
    }
    const closeNameStart = this.pos;
    this.pos += 1;
    this.skipWhile(isNameChar);
    const closeName = this.xmlText.slice(closeNameStart, this.pos);
    this.skipWhile(isXmlWhitespace);
    this.assertNotEof(`kapatılmamış XML kapanış etiketi </${closeName}> tespit edildi`);
    if (this.currentChar() !== 0x3e) {
      this.failSyntax(`bozuk XML kapanış etiketi </${closeName}> tespit edildi`);
    }
    this.popMatchingTag(closeName);
    this.state = 'TEXT';
    this.pos += 1;
  }

  stepPi(): void {
    if (!isNameStartChar(this.currentChar())) {
      this.failSyntax('bozuk XML işleme yönergesi tespit edildi', this.tokenStart);
    }
    this.consumeDelimited(PI_CONSTRUCT);
  }

  private validateEndOfInput(): void {
    if (this.state === 'ATTR_VALUE_QUOTED') {
      this.failSyntax('kapatılmamış XML nitelik tırnağı tespit edildi', this.attrQuoteStart);
    }
    if (this.state === 'BANG_DECL') {
      this.failBangDeclaration();
    }
    if (this.state !== 'TEXT') {
      this.failSyntax(`beklenmeyen dosya sonu (${this.state}) tespit edildi`, this.tokenStart);
    }
    if (this.stack.length > 0) {
      const unclosed = this.stack[this.stack.length - 1]!;
      this.failSyntax(`kapatılmamış XML etiketi <${unclosed}> tespit edildi`, this.len);
    }
  }
}

const STATE_HANDLERS: Readonly<Record<XmlTokenizerState, StateStepHandler>> = {
  TEXT: (session) => session.stepText(),
  TAG_OPEN: (session) => session.stepTagOpen(),
  TAG_NAME: (session) => session.stepTagName(),
  ATTR_SPACE: (session) => session.stepAttrSpace(),
  ATTR_NAME: (session) => session.stepAttrName(),
  ATTR_EQ: (session) => session.stepAttrEq(),
  ATTR_VALUE_QUOTED: (session) => session.stepAttrValueQuoted(),
  CLOSING_TAG: (session) => session.stepClosingTag(),
  PI: (session) => session.stepPi(),
  COMMENT: (session) => session.consumeDelimited(COMMENT_CONSTRUCT),
  CDATA: (session) => session.consumeDelimited(CDATA_CONSTRUCT),
  BANG_DECL: (session) => session.failBangDeclaration(),
};

/**
 * Single-pass, zero-dependency XML 1.0 streaming tokenizer state machine.
 * Enforces strict tag/attribute syntax, balanced element nesting with O(maxDepth)
 * stack memory, maxDepth limits, and fail-closed rejection of DTD/ENTITY or
 * unknown `<!` declarations.
 */
export function tokenizeAndValidateXmlStructure(
  xmlText: string,
  options: XmlTokenizerOptions,
): XmlTokenizerResult {
  return new XmlTokenizerSession(xmlText, options).run();
}
