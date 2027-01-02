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

function throwSyntaxError(entryPath: string, reason: string, offset: number): never {
  throw new Error(`GUVENLIK_IHLALI_XML_SYNTAX: "${entryPath}" malformed XML — ${reason} (offset ${offset}).`);
}

function throwDepthError(entryPath: string, effectiveDepth: number, maxDepth: number, offset: number): never {
  throw new Error(
    `GUVENLIK_IHLALI_XML_DEPTH: "${entryPath}" XML iç içe geçme derinliği sınırını aştı (${effectiveDepth} > ${maxDepth}, offset ${offset}).`,
  );
}

function throwBangDeclarationError(xmlText: string, i: number, tokenStart: number, entryPath: string): never {
  const len = xmlText.length;
  let kwStart = i;
  while (kwStart < len && isXmlWhitespace(xmlText.charCodeAt(kwStart))) kwStart += 1;
  let kwEnd = kwStart;
  while (kwEnd < len && isAsciiLetter(xmlText.charCodeAt(kwEnd))) kwEnd += 1;

  if (kwEnd > kwStart) {
    const keyword = xmlText.slice(kwStart, kwEnd).toUpperCase();
    const boundaryOk = kwEnd >= len || !isAsciiWordChar(xmlText.charCodeAt(kwEnd));
    if (boundaryOk && FORBIDDEN_DTD_KEYWORDS.has(keyword)) {
      throw new Error(
        `GUVENLIK_IHLALI_XXE: "${entryPath}" içinde yasaklanmış XML DOCTYPE veya ENTITY bildirimi tespit edildi (offset ${tokenStart}).`,
      );
    }
  }

  throwSyntaxError(entryPath, 'içinde izin verilmeyen XML bildirimi tespit edildi', tokenStart);
}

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
  const { entryPath, maxDepth } = options;
  const len = xmlText.length;
  const stack: string[] = [];

  let state: XmlTokenizerState = 'TEXT';
  let i = 0;
  let tokenStart = 0;
  let tagNameStart = 0;
  let currentTagName = '';
  let sawAttrSpace = false;
  let attrQuote = 0;
  let attrQuoteStart = 0;
  let maxObservedDepth = 0;

  const enterElement = (isSelfClosing: boolean): void => {
    const effectiveDepth = stack.length + 1;
    if (effectiveDepth > maxDepth) {
      throwDepthError(entryPath, effectiveDepth, maxDepth, tokenStart);
    }
    if (effectiveDepth > maxObservedDepth) {
      maxObservedDepth = effectiveDepth;
    }
    if (!isSelfClosing) {
      stack.push(currentTagName);
    }
  };

  while (i < len) {
    switch (state) {
      case 'TEXT': {
        const ch = xmlText.charCodeAt(i);
        if (ch === 0x3c) {
          tokenStart = i;
          state = 'TAG_OPEN';
          i += 1;
        } else if (
          ch === 0x5d &&
          i + 2 < len &&
          xmlText.charCodeAt(i + 1) === 0x5d &&
          xmlText.charCodeAt(i + 2) === 0x3e
        ) {
          throwSyntaxError(entryPath, 'metin içeriğinde geçersiz "]]>" dizisi tespit edildi', i);
        } else {
          i += 1;
        }
        break;
      }

      case 'TAG_OPEN': {
        const ch = xmlText.charCodeAt(i);
        if (ch === 0x21) {
          if (xmlText.startsWith('!--', i)) {
            state = 'COMMENT';
            i += 3;
          } else if (xmlText.startsWith('![CDATA[', i)) {
            state = 'CDATA';
            i += 8;
          } else {
            state = 'BANG_DECL';
            i += 1;
          }
        } else if (ch === 0x3f) {
          state = 'PI';
          i += 1;
        } else if (ch === 0x2f) {
          state = 'CLOSING_TAG';
          i += 1;
        } else if (isNameStartChar(ch)) {
          tagNameStart = i;
          state = 'TAG_NAME';
          i += 1;
        } else {
          throwSyntaxError(entryPath, 'geçersiz XML etiket başlangıcı tespit edildi', tokenStart);
        }
        break;
      }

      case 'TAG_NAME': {
        while (i < len && isNameChar(xmlText.charCodeAt(i))) i += 1;
        currentTagName = xmlText.slice(tagNameStart, i);
        if (i >= len) {
          throwSyntaxError(entryPath, `kapatılmamış XML açılış etiketi <${currentTagName}> tespit edildi`, tokenStart);
        }
        const ch = xmlText.charCodeAt(i);
        if (isXmlWhitespace(ch)) {
          sawAttrSpace = true;
          state = 'ATTR_SPACE';
          i += 1;
        } else if (ch === 0x3e) {
          enterElement(false);
          state = 'TEXT';
          i += 1;
        } else if (ch === 0x2f) {
          if (i + 1 >= len || xmlText.charCodeAt(i + 1) !== 0x3e) {
            throwSyntaxError(entryPath, `bozuk kendi kendini kapatan etiket <${currentTagName}/> tespit edildi`, i);
          }
          enterElement(true);
          state = 'TEXT';
          i += 2;
        } else {
          throwSyntaxError(entryPath, `etiket adında beklenmeyen karakter tespit edildi`, i);
        }
        break;
      }

      case 'ATTR_SPACE': {
        while (i < len && isXmlWhitespace(xmlText.charCodeAt(i))) {
          sawAttrSpace = true;
          i += 1;
        }
        if (i >= len) {
          throwSyntaxError(entryPath, `kapatılmamış XML açılış etiketi <${currentTagName}> tespit edildi`, tokenStart);
        }
        const ch = xmlText.charCodeAt(i);
        if (ch === 0x3e) {
          enterElement(false);
          state = 'TEXT';
          i += 1;
        } else if (ch === 0x2f) {
          if (i + 1 >= len || xmlText.charCodeAt(i + 1) !== 0x3e) {
            throwSyntaxError(entryPath, `bozuk kendi kendini kapatan etiket <${currentTagName}/> tespit edildi`, i);
          }
          enterElement(true);
          state = 'TEXT';
          i += 2;
        } else if (isNameStartChar(ch)) {
          if (!sawAttrSpace) {
            throwSyntaxError(entryPath, 'XML nitelikleri arasında zorunlu boşluk eksik', i);
          }
          state = 'ATTR_NAME';
          i += 1;
        } else {
          throwSyntaxError(entryPath, 'XML etiketi içinde beklenmeyen karakter tespit edildi', i);
        }
        break;
      }

      case 'ATTR_NAME': {
        while (i < len && isNameChar(xmlText.charCodeAt(i))) i += 1;
        while (i < len && isXmlWhitespace(xmlText.charCodeAt(i))) i += 1;
        if (i >= len) {
          throwSyntaxError(entryPath, 'kapatılmamış XML niteliği tespit edildi', tokenStart);
        }
        if (xmlText.charCodeAt(i) !== 0x3d) {
          throwSyntaxError(entryPath, 'XML niteliği sonrasında "=" bekleniyordu', i);
        }
        state = 'ATTR_EQ';
        i += 1;
        break;
      }

      case 'ATTR_EQ': {
        while (i < len && isXmlWhitespace(xmlText.charCodeAt(i))) i += 1;
        if (i >= len) {
          throwSyntaxError(entryPath, 'kapatılmamış XML nitelik değeri tespit edildi', tokenStart);
        }
        const ch = xmlText.charCodeAt(i);
        if (ch === 0x22 || ch === 0x27) {
          attrQuote = ch;
          attrQuoteStart = i;
          state = 'ATTR_VALUE_QUOTED';
          i += 1;
        } else {
          throwSyntaxError(entryPath, 'XML nitelik değeri tırnak içine alınmamış', i);
        }
        break;
      }

      case 'ATTR_VALUE_QUOTED': {
        while (i < len) {
          const ch = xmlText.charCodeAt(i);
          if (ch === attrQuote) {
            sawAttrSpace = false;
            state = 'ATTR_SPACE';
            i += 1;
            break;
          }
          if (ch === 0x3c) {
            throwSyntaxError(entryPath, 'XML nitelik değeri içinde ham "<" karakteri yasaktır', i);
          }
          i += 1;
        }
        break;
      }

      case 'CLOSING_TAG': {
        if (!isNameStartChar(xmlText.charCodeAt(i))) {
          throwSyntaxError(entryPath, 'bozuk XML kapanış etiketi tespit edildi', tokenStart);
        }
        const closeNameStart = i;
        i += 1;
        while (i < len && isNameChar(xmlText.charCodeAt(i))) i += 1;
        const closeName = xmlText.slice(closeNameStart, i);
        while (i < len && isXmlWhitespace(xmlText.charCodeAt(i))) i += 1;
        if (i >= len) {
          throwSyntaxError(entryPath, `kapatılmamış XML kapanış etiketi </${closeName}> tespit edildi`, tokenStart);
        }
        if (xmlText.charCodeAt(i) !== 0x3e) {
          throwSyntaxError(entryPath, `bozuk XML kapanış etiketi </${closeName}> tespit edildi`, i);
        }
        if (stack.length === 0) {
          throwSyntaxError(entryPath, `eşleşmeyen XML kapanış etiketi </${closeName}> tespit edildi`, tokenStart);
        }
        const expected = stack.pop()!;
        if (expected !== closeName) {
          throwSyntaxError(
            entryPath,
            `uyumsuz XML kapanış etiketi </${closeName}> tespit edildi (beklenen </${expected}>)`,
            tokenStart,
          );
        }
        state = 'TEXT';
        i += 1;
        break;
      }

      case 'PI': {
        if (!isNameStartChar(xmlText.charCodeAt(i))) {
          throwSyntaxError(entryPath, 'bozuk XML işleme yönergesi tespit edildi', tokenStart);
        }
        const end = xmlText.indexOf('?>', i);
        if (end === -1) {
          throwSyntaxError(entryPath, 'içinde kapatılmamış XML işleme yönergesi tespit edildi', tokenStart);
        }
        state = 'TEXT';
        i = end + 2;
        break;
      }

      case 'COMMENT': {
        const end = xmlText.indexOf('-->', i);
        if (end === -1) {
          throwSyntaxError(entryPath, 'içinde kapatılmamış XML yorumu tespit edildi', tokenStart);
        }
        state = 'TEXT';
        i = end + 3;
        break;
      }

      case 'CDATA': {
        const end = xmlText.indexOf(']]>', i);
        if (end === -1) {
          throwSyntaxError(entryPath, 'içinde kapatılmamış CDATA bölümü tespit edildi', tokenStart);
        }
        state = 'TEXT';
        i = end + 3;
        break;
      }

      case 'BANG_DECL': {
        throwBangDeclarationError(xmlText, i, tokenStart, entryPath);
      }
    }
  }

  if (state === 'ATTR_VALUE_QUOTED') {
    throwSyntaxError(entryPath, 'kapatılmamış XML nitelik tırnağı tespit edildi', attrQuoteStart);
  }
  if (state === 'BANG_DECL') {
    throwBangDeclarationError(xmlText, i, tokenStart, entryPath);
  }
  if (state !== 'TEXT') {
    throwSyntaxError(entryPath, `beklenmeyen dosya sonu (${state}) tespit edildi`, tokenStart);
  }
  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1]!;
    throwSyntaxError(entryPath, `kapatılmamış XML etiketi <${unclosed}> tespit edildi`, len);
  }

  return { maxObservedDepth };
}
