// FolioWeave Native InDesign Host Runtime (ExtendScript / ES3)
// Reuses proven patterns from:
// - indesign-audit-mcp (_core.jsx, inspect.jsx, geometry.jsx: UTF-8 JSON file IPC, withLiteralText, itemKind)
// - zachshallbetter/adobe-mcp (script.js: NEVER_INTERACT try/finally envelope, stable ID addressing)
// - nutriandrea/adobe-indesign-mcp (extendScriptHelpers.ts: explicit target document resolution, JSON polyfill)
// - FolioWeave Goal A PR #38 (synthetic fixture creator & A4 read-only inspector bounds and privacy rules)

(function () {
  var MAX_INPUT_CHARS = 524288;
  var MAX_OUTPUT_CHARS = 524288;
  var MAX_ITEMS = 5000;
  var MAX_TOTAL_ITEMS = 8000;
  var MAX_TEXT = 256;
  var MAX_PATH_CHARS = 2048;
  var MAX_STORY_CHARS = 262144;
  var MAX_JSON_DEPTH = 32;
  var FIXTURE_TEXT = "FolioWeave synthetic inspection fixture.";

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  function pad3(n) {
    if (n < 10) return "00" + n;
    if (n < 100) return "0" + n;
    return String(n);
  }

  function isoNow() {
    var d = new Date();
    return (
      d.getUTCFullYear() +
      "-" +
      pad2(d.getUTCMonth() + 1) +
      "-" +
      pad2(d.getUTCDate()) +
      "T" +
      pad2(d.getUTCHours()) +
      ":" +
      pad2(d.getUTCMinutes()) +
      ":" +
      pad2(d.getUTCSeconds()) +
      "." +
      pad3(d.getUTCMilliseconds()) +
      "Z"
    );
  }

  function isFiniteNum(v) {
    return typeof v === "number" && !isNaN(v) && isFinite(v);
  }

  function isSafeInt(v) {
    return isFiniteNum(v) && Math.floor(v) === v && v >= -9007199254740991 && v <= 9007199254740991;
  }

  function isArray(v) {
    if (!v || typeof v !== "object") return false;
    if (v instanceof Array || Object.prototype.toString.call(v) === "[object Array]") return true;
    return typeof v.length === "number" && typeof v.slice === "function" && typeof v.join === "function";
  }

  function escapeJsonString(str) {
    var s = String(str);
    var out = '"';
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      var code = s.charCodeAt(i);
      if (ch === '"') out += '\\"';
      else if (ch === "\\") out += "\\\\";
      else if (ch === "\b") out += "\\b";
      else if (ch === "\f") out += "\\f";
      else if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (ch === "\t") out += "\\t";
      else if (code < 0x20 || code === 0x2028 || code === 0x2029) {
        var hex = code.toString(16);
        while (hex.length < 4) hex = "0" + hex;
        out += "\\u" + hex;
      } else {
        out += ch;
      }
    }
    return out + '"';
  }

  function jsonStringify(val) {
    if (val === null || typeof val === "undefined") return "null";
    if (typeof val === "boolean") return val ? "true" : "false";
    if (typeof val === "number") return isFiniteNum(val) ? String(val) : "null";
    if (typeof val === "string") return escapeJsonString(val);
    if (isArray(val)) {
      var arrParts = [];
      for (var i = 0; i < val.length; i++) {
        arrParts.push(jsonStringify(val[i]));
      }
      return "[" + arrParts.join(",") + "]";
    }
    if (typeof val === "object") {
      var objParts = [];
      for (var k in val) {
        if (Object.prototype.hasOwnProperty.call(val, k) && typeof val[k] !== "undefined" && typeof val[k] !== "function") {
          objParts.push(escapeJsonString(k) + ":" + jsonStringify(val[k]));
        }
      }
      return "{" + objParts.join(",") + "}";
    }
    return "null";
  }

  function parseJsonEs3(text) {
    var s = String(text);
    var len = s.length;
    var pos = 0;

    function isDigit(code) {
      return code >= 0x30 && code <= 0x39;
    }

    function skipWs() {
      while (pos < len) {
        var c = s.charCodeAt(pos);
        if (c === 0x20 || c === 0x09 || c === 0x0A || c === 0x0D) {
          pos++;
        } else {
          break;
        }
      }
    }

    function parseHex4() {
      if (pos + 4 > len) {
        throw new Error("json-invalid-unicode-escape");
      }
      var val = 0;
      for (var i = 0; i < 4; i++) {
        var c = s.charCodeAt(pos);
        var digit;
        if (c >= 0x30 && c <= 0x39) digit = c - 0x30;
        else if (c >= 0x41 && c <= 0x46) digit = c - 0x41 + 10;
        else if (c >= 0x61 && c <= 0x66) digit = c - 0x61 + 10;
        else throw new Error("json-invalid-unicode-escape");
        val = (val << 4) | digit;
        pos++;
      }
      return String.fromCharCode(val);
    }

    function parseString() {
      if (s.charCodeAt(pos) !== 0x22) {
        throw new Error("json-expected-string");
      }
      pos++;
      var parts = null;
      var chunkStart = pos;
      while (pos < len) {
        var code = s.charCodeAt(pos);
        if (code === 0x22) {
          var tail = s.slice(chunkStart, pos);
          pos++;
          if (parts === null) return tail;
          if (tail.length > 0) parts.push(tail);
          return parts.join("");
        }
        if (code === 0x5C) {
          if (parts === null) parts = [];
          if (pos > chunkStart) parts.push(s.slice(chunkStart, pos));
          pos++;
          if (pos >= len) throw new Error("json-unterminated-escape");
          var esc = s.charAt(pos);
          pos++;
          if (esc === '"') parts.push('"');
          else if (esc === "\\") parts.push("\\");
          else if (esc === "/") parts.push("/");
          else if (esc === "b") parts.push("\b");
          else if (esc === "f") parts.push("\f");
          else if (esc === "n") parts.push("\n");
          else if (esc === "r") parts.push("\r");
          else if (esc === "t") parts.push("\t");
          else if (esc === "u") parts.push(parseHex4());
          else throw new Error("json-invalid-escape");
          chunkStart = pos;
        } else if (code < 0x20) {
          throw new Error("json-unescaped-control-char");
        } else {
          // Raw U+2028, U+2029, Turkish/Unicode BMP and surrogate code units are legal in RFC 8259 strings.
          pos++;
        }
      }
      throw new Error("json-unterminated-string");
    }

    function parseNumber() {
      var start = pos;
      if (s.charCodeAt(pos) === 0x2D) {
        pos++;
      }
      if (pos >= len || !isDigit(s.charCodeAt(pos))) {
        throw new Error("json-invalid-number");
      }
      if (s.charCodeAt(pos) === 0x30) {
        pos++;
        if (pos < len && isDigit(s.charCodeAt(pos))) {
          throw new Error("json-leading-zero");
        }
      } else {
        pos++;
        while (pos < len && isDigit(s.charCodeAt(pos))) {
          pos++;
        }
      }
      if (pos < len && s.charCodeAt(pos) === 0x2E) {
        pos++;
        if (pos >= len || !isDigit(s.charCodeAt(pos))) {
          throw new Error("json-invalid-fraction");
        }
        while (pos < len && isDigit(s.charCodeAt(pos))) {
          pos++;
        }
      }
      if (pos < len && (s.charCodeAt(pos) === 0x65 || s.charCodeAt(pos) === 0x45)) {
        pos++;
        if (pos < len && (s.charCodeAt(pos) === 0x2B || s.charCodeAt(pos) === 0x2D)) {
          pos++;
        }
        if (pos >= len || !isDigit(s.charCodeAt(pos))) {
          throw new Error("json-invalid-exponent");
        }
        while (pos < len && isDigit(s.charCodeAt(pos))) {
          pos++;
        }
      }
      var num = Number(s.slice(start, pos));
      if (!isFiniteNum(num)) {
        throw new Error("json-number-out-of-range");
      }
      return num;
    }

    function parseArray(depth) {
      pos++; // consume '['
      skipWs();
      var arr = [];
      if (pos < len && s.charCodeAt(pos) === 0x5D) {
        pos++;
        return arr;
      }
      while (true) {
        arr.push(parseValue(depth + 1));
        skipWs();
        if (pos >= len) throw new Error("json-unterminated-array");
        var c = s.charCodeAt(pos);
        if (c === 0x2C) {
          pos++;
          skipWs();
        } else if (c === 0x5D) {
          pos++;
          return arr;
        } else {
          throw new Error("json-expected-comma-or-bracket");
        }
      }
    }

    function parseObject(depth) {
      pos++; // consume '{'
      skipWs();
      var obj = {};
      if (pos < len && s.charCodeAt(pos) === 0x7D) {
        pos++;
        return obj;
      }
      while (true) {
        if (pos >= len || s.charCodeAt(pos) !== 0x22) {
          throw new Error("json-expected-property-name");
        }
        var key = parseString();
        if (key === "__proto__") {
          throw new Error("json-forbidden-key:__proto__");
        }
        skipWs();
        if (pos >= len || s.charCodeAt(pos) !== 0x3A) {
          throw new Error("json-expected-colon");
        }
        pos++;
        skipWs();
        obj[key] = parseValue(depth + 1);
        skipWs();
        if (pos >= len) throw new Error("json-unterminated-object");
        var c = s.charCodeAt(pos);
        if (c === 0x2C) {
          pos++;
          skipWs();
        } else if (c === 0x7D) {
          pos++;
          return obj;
        } else {
          throw new Error("json-expected-comma-or-brace");
        }
      }
    }

    function parseValue(depth) {
      if (depth > MAX_JSON_DEPTH) {
        throw new Error("json-max-depth-exceeded");
      }
      skipWs();
      if (pos >= len) {
        throw new Error("json-unexpected-end");
      }
      var c = s.charCodeAt(pos);
      if (c === 0x7B) return parseObject(depth);
      if (c === 0x5B) return parseArray(depth);
      if (c === 0x22) return parseString();
      if (c === 0x74) {
        if (s.slice(pos, pos + 4) === "true") {
          pos += 4;
          return true;
        }
        throw new Error("json-invalid-literal");
      }
      if (c === 0x66) {
        if (s.slice(pos, pos + 5) === "false") {
          pos += 5;
          return false;
        }
        throw new Error("json-invalid-literal");
      }
      if (c === 0x6E) {
        if (s.slice(pos, pos + 4) === "null") {
          pos += 4;
          return null;
        }
        throw new Error("json-invalid-literal");
      }
      if (c === 0x2D || isDigit(c)) {
        return parseNumber();
      }
      throw new Error("json-unexpected-token");
    }

    skipWs();
    if (pos >= len) {
      throw new Error("empty-json-input");
    }
    var result = parseValue(0);
    skipWs();
    if (pos !== len) {
      throw new Error("json-unexpected-trailing-content");
    }
    return result;
  }

  function jsonParse(text) {
    if (typeof JSON !== "undefined" && typeof JSON.parse === "function") {
      return JSON.parse(text);
    }
    return parseJsonEs3(text);
  }

  function readUtf8File(filePath) {
    var f = new File(filePath);
    if (!f.exists) throw new Error("ipc-input-file-missing:" + filePath);
    f.encoding = "UTF-8";
    if (!f.open("r")) throw new Error("ipc-input-file-open-failed:" + filePath);
    try {
      return f.read();
    } finally {
      f.close();
    }
  }

  function writeUtf8File(filePath, content) {
    var f = new File(filePath);
    f.encoding = "UTF-8";
    f.lineFeed = "Unix";
    if (!f.open("w")) throw new Error("ipc-output-file-open-failed:" + filePath);
    try {
      f.write(content);
    } finally {
      f.close();
    }
  }

  function writeHeartbeat(heartbeatPath, stage, details) {
    if (!heartbeatPath) return;
    try {
      writeUtf8File(
        heartbeatPath,
        jsonStringify({
          timestamp: isoNow(),
          stage: stage,
          details: details || null
        })
      );
    } catch (_e) {}
  }

  function isNothing(val) {
    if (val === null || typeof val === "undefined") return true;
    try {
      if (typeof NothingEnum !== "undefined" && val === NothingEnum.NOTHING) return true;
    } catch (_e) {}
    return false;
  }

  function numericId(value) {
    return isSafeInt(value) && value >= 0 ? String(value) : null;
  }

  function refId(value) {
    if (isNothing(value) || typeof value !== "object") return null;
    try {
      return numericId(value.id);
    } catch (_e) {
      return null;
    }
  }

  function refIdSafe(value) {
    return refId(value);
  }

  function boundedText(value) {
    if (isNothing(value)) return null;
    var s = String(value);
    if (s.length === 0) return null;
    return s.slice(0, MAX_TEXT);
  }

  function boundedTextSafe(value, maxLen) {
    try {
      if (isNothing(value)) return null;
      var s = String(value);
      if (s.length === 0) return null;
      var limit = typeof maxLen === "number" && maxLen > 0 ? maxLen : MAX_TEXT;
      return s.slice(0, limit);
    } catch (_e) {
      return null;
    }
  }

  function safeLength(col) {
    try {
      if (col && isSafeInt(col.length) && col.length >= 0) {
        return col.length;
      }
    } catch (_e) {}
    return 0;
  }

  function safeNum(val) {
    try {
      if (typeof Leading !== "undefined" && typeof Leading.AUTO !== "undefined" && val === Leading.AUTO) {
        return null;
      }
    } catch (_eLead) {}
    try {
      if (typeof val === "number" && isFiniteNum(val) && val !== 1818584692) {
        return val;
      }
    } catch (_e) {}
    return null;
  }

  function safeStrLen(val) {
    try {
      if (typeof val === "string") return val.length;
      if (!isNothing(val)) return String(val).length;
    } catch (_e) {}
    return 0;
  }

  function safeColumnCount(frame) {
    try {
      if (frame && frame.textFramePreferences && isSafeInt(frame.textFramePreferences.textColumnCount)) {
        return frame.textFramePreferences.textColumnCount;
      }
    } catch (_e1) {}
    try {
      if (frame && isSafeInt(frame.columnCount)) {
        return frame.columnCount;
      }
    } catch (_e2) {}
    return null;
  }

  function normalizeUnitEnum(unitVal) {
    if (isNothing(unitVal)) return null;
    if (typeof MeasurementUnits !== "undefined") {
      if (typeof MeasurementUnits.POINTS !== "undefined" && unitVal === MeasurementUnits.POINTS) return "POINTS";
      if (typeof MeasurementUnits.PICAS !== "undefined" && unitVal === MeasurementUnits.PICAS) return "PICAS";
      if (typeof MeasurementUnits.INCHES !== "undefined" && unitVal === MeasurementUnits.INCHES) return "INCHES";
      if (typeof MeasurementUnits.INCHES_DECIMAL !== "undefined" && unitVal === MeasurementUnits.INCHES_DECIMAL) return "INCHES_DECIMAL";
      if (typeof MeasurementUnits.MILLIMETERS !== "undefined" && unitVal === MeasurementUnits.MILLIMETERS) return "MILLIMETERS";
      if (typeof MeasurementUnits.CENTIMETERS !== "undefined" && unitVal === MeasurementUnits.CENTIMETERS) return "CENTIMETERS";
    }
    var num = typeof unitVal === "number" ? unitVal : Number(unitVal);
    if (num === 2054188905) return "POINTS";
    if (num === 2054187363) return "PICAS";
    if (num === 2053729891) return "INCHES";
    if (num === 2053729892) return "INCHES_DECIMAL";
    if (num === 2053991795) return "MILLIMETERS";
    if (num === 2053336435) return "CENTIMETERS";
    var s = boundedText(unitVal);
    if (s === "POINTS" || s === "MeasurementUnits.POINTS") return "POINTS";
    if (s === "PICAS" || s === "MeasurementUnits.PICAS") return "PICAS";
    if (s === "INCHES" || s === "MeasurementUnits.INCHES") return "INCHES";
    if (s === "INCHES_DECIMAL" || s === "MeasurementUnits.INCHES_DECIMAL") return "INCHES_DECIMAL";
    if (s === "MILLIMETERS" || s === "MeasurementUnits.MILLIMETERS") return "MILLIMETERS";
    if (s === "CENTIMETERS" || s === "MeasurementUnits.CENTIMETERS") return "CENTIMETERS";
    return s;
  }

  function orderedContainerIdsFrom(col) {
    var ids = [];
    if (!col || !isSafeInt(col.length) || col.length <= 0) {
      return ids;
    }
    if (col.length > MAX_ITEMS) {
      throw new Error("story-text-containers-over-limit");
    }
    for (var i = 0; i < col.length; i++) {
      var item = null;
      try {
        item = typeof col.item === "function" ? col.item(i) : col[i];
      } catch (_e) {}
      var cid = refIdSafe(item);
      if (cid !== null) {
        ids.push(cid);
      }
    }
    return ids;
  }

  function fsPathOf(fileOrFolder) {
    if (isNothing(fileOrFolder)) return null;
    try {
      if (typeof fileOrFolder === "string") {
        return fileOrFolder.length > 0 && fileOrFolder.length <= MAX_PATH_CHARS ? fileOrFolder : null;
      }
      if (typeof fileOrFolder.fsName === "string" && fileOrFolder.fsName.length > 0) {
        return fileOrFolder.fsName.length <= MAX_PATH_CHARS ? fileOrFolder.fsName : null;
      }
      if (typeof fileOrFolder.nativePath === "string" && fileOrFolder.nativePath.length > 0) {
        return fileOrFolder.nativePath.length <= MAX_PATH_CHARS ? fileOrFolder.nativePath : null;
      }
      var f = new File(fileOrFolder);
      if (typeof f.fsName === "string" && f.fsName.length > 0 && f.fsName.length <= MAX_PATH_CHARS) {
        return f.fsName;
      }
    } catch (_e) {}
    return null;
  }

  function resolveDocumentFilePaths(doc) {
    var fullNamePath = null;
    var folderPath = null;
    var derivedFilePath = null;
    try {
      fullNamePath = fsPathOf(doc.fullName);
    } catch (_e1) {}
    try {
      var rawFilePath = doc.filePath;
      var rawFs = fsPathOf(rawFilePath);
      if (rawFs) {
        folderPath = rawFs;
        var docName = doc && typeof doc.name === "string" ? doc.name : "";
        if (fullNamePath && rawFs === fullNamePath) {
          derivedFilePath = rawFs;
        } else if (docName && rawFs.slice(-docName.length - 1) === "/" + docName) {
          derivedFilePath = rawFs;
        } else if (docName) {
          derivedFilePath = rawFs.replace(/\/+$/, "") + "/" + docName;
        } else {
          derivedFilePath = rawFs;
        }
      }
    } catch (_e2) {}
    return {
      fullName: fullNamePath,
      filePath: derivedFilePath,
      folderPath: folderPath
    };
  }

  function findExactTargetDocument(docs, expectedNativeDocumentId, expectedPath, allowUnsaved) {
    if (!docs || docs.length === 0) throw new Error("no-documents-open");
    var hasExpectedId = expectedNativeDocumentId !== null && typeof expectedNativeDocumentId !== "undefined" && String(expectedNativeDocumentId).length > 0;
    if (allowUnsaved === true) {
      if (!hasExpectedId) {
        throw new Error("exact-document-targeting-required");
      }
      var expectedUnsavedIdStr = String(expectedNativeDocumentId);
      for (var u = 0; u < docs.length; u++) {
        var uCandidate = docs.item(u);
        var uCid = numericId(uCandidate && uCandidate.id);
        if (uCid !== expectedUnsavedIdStr) continue;
        if (uCandidate && uCandidate.saved === false) {
          if (docs.length === 1) {
            return uCandidate;
          }
          continue;
        }
        if (uCandidate && uCandidate.saved === true) {
          var uPaths = resolveDocumentFilePaths(uCandidate);
          var uPathMatches = !expectedPath || (uPaths.fullName === expectedPath || uPaths.filePath === expectedPath);
          if (uPathMatches) {
            return uCandidate;
          }
        }
      }
      throw new Error("exact-target-document-not-found:" + expectedUnsavedIdStr + ":" + (expectedPath || ""));
    }
    if (!hasExpectedId && !expectedPath) {
      throw new Error("exact-document-targeting-required");
    }
    var expectedIdStr = hasExpectedId ? String(expectedNativeDocumentId) : null;
    for (var i = 0; i < docs.length; i++) {
      var candidate = docs.item(i);
      var cid = numericId(candidate && candidate.id);
      var paths = resolveDocumentFilePaths(candidate);
      var idMatches = !expectedIdStr || (cid === expectedIdStr);
      var pathMatches = !expectedPath || (paths.fullName === expectedPath || paths.filePath === expectedPath);
      if (idMatches && pathMatches) {
        return candidate;
      }
    }
    throw new Error("exact-target-document-not-found:" + (expectedIdStr || "") + ":" + (expectedPath || ""));
  }

  function isWithinFolder(pathStr, folderStr) {
    if (typeof pathStr !== "string" || typeof folderStr !== "string" || pathStr.length === 0 || folderStr.length === 0) {
      return false;
    }
    var normPath = pathStr.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
    var normFolder = folderStr.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/\/+$/, "");
    if (!normFolder || normFolder === "/" || /^[a-zA-Z]:$/.test(normFolder)) return false;
    if (normPath.charAt(0) !== "/" && !/^[a-zA-Z]:\//.test(normPath)) return false;
    if (normFolder.charAt(0) !== "/" && !/^[a-zA-Z]:\//.test(normFolder)) return false;
    var pathSegs = normPath.split("/");
    for (var i = 0; i < pathSegs.length; i++) {
      if (pathSegs[i] === "." || pathSegs[i] === "..") return false;
    }
    var folderSegs = normFolder.split("/");
    for (var j = 0; j < folderSegs.length; j++) {
      if (folderSegs[j] === "." || folderSegs[j] === "..") return false;
    }
    return normPath.indexOf(normFolder + "/") === 0;
  }

  function readCollection(col, label, budget) {
    if (!col || !isSafeInt(col.length) || col.length < 0 || col.length > MAX_ITEMS) {
      throw new Error(label + "-collection-unavailable-or-over-limit");
    }
    var rows = [];
    for (var i = 0; i < col.length; i++) {
      budget.totalItems += 1;
      if (budget.totalItems > MAX_TOTAL_ITEMS) {
        throw new Error("aggregate-inspection-work-over-limit");
      }
      var item = typeof col.item === "function" ? col.item(i) : col[i];
      rows.push(item);
    }
    return rows;
  }

  function roundBounds(value) {
    if (!isArray(value) || value.length !== 4) return null;
    var out = [];
    for (var i = 0; i < 4; i++) {
      var v = Number(value[i]);
      if (!isFiniteNum(v)) return null;
      out.push(Math.round(v * 1000) / 1000);
    }
    return out;
  }

  function uniqueSortedStrings(arr) {
    var seen = {};
    var unique = [];
    for (var i = 0; i < arr.length; i++) {
      var val = arr[i];
      if (typeof val === "string" && val.length > 0 && !Object.prototype.hasOwnProperty.call(seen, val)) {
        seen[val] = true;
        unique.push(val);
      }
    }
    unique.sort();
    return unique;
  }

  function withNeverInteract(fn) {
    var prevLevel = null;
    var hadLevel = false;
    try {
      if (app && app.scriptPreferences && typeof UserInteractionLevels !== "undefined") {
        prevLevel = app.scriptPreferences.userInteractionLevel;
        hadLevel = true;
        app.scriptPreferences.userInteractionLevel = UserInteractionLevels.NEVER_INTERACT;
      }
    } catch (_e1) {}
    try {
      return fn();
    } finally {
      if (hadLevel && prevLevel !== null) {
        try {
          app.scriptPreferences.userInteractionLevel = prevLevel;
        } catch (_e2) {}
      }
    }
  }

  function withLiteralText(doc, fn) {
    var prevTypo = null;
    var hadTypo = false;
    try {
      if (doc && doc.textPreferences) {
        prevTypo = doc.textPreferences.typographersQuotes;
        hadTypo = true;
        doc.textPreferences.typographersQuotes = false;
      }
    } catch (_e1) {}
    try {
      return fn();
    } finally {
      if (hadTypo && prevTypo !== null) {
        try {
          doc.textPreferences.typographersQuotes = prevTypo;
        } catch (_e2) {}
      }
    }
  }

  function getModalState() {
    try {
      var value = app && app.modalState;
      return typeof value === "boolean" ? value : null;
    } catch (_e) {
      return null;
    }
  }

  function handlePreflightHost() {
    var docs = app && app.documents ? app.documents : null;
    if (!docs || !isSafeInt(docs.length) || docs.length < 0 || docs.length > MAX_ITEMS) {
      throw new Error("host-document-count-unknown");
    }
    var docCount = docs.length;
    var openDocs = [];
    for (var i = 0; i < docCount; i++) {
      var d = typeof docs.item === "function" ? docs.item(i) : docs[i];
      openDocs.push({
        id: numericId(d && d.id),
        saved: Boolean(d && d.saved === true),
        modified: Boolean(d && d.modified === true)
      });
    }
    var modalState = getModalState();
    // ExtendScript's nested conditional expressions can mis-evaluate.
    var modalObservationState = "unknown";
    if (modalState === false) modalObservationState = "clear";
    else if (modalState === true) modalObservationState = "modal-present";
    return {
      ok: true,
      operation: "preflight-host",
      capturedAt: isoNow(),
      host: {
        name: boundedText(app && app.name),
        version: boundedText(app && app.version),
        modalState: modalState,
        modalObservation: {
          state: modalObservationState,
          source: "indesign-dom-modal-state"
        },
        documentCount: docCount,
        openDocuments: openDocs
      }
    };
  }

  function handleCreateSyntheticFixture(params, heartbeatPath) {
    if (!params || typeof params !== "object") throw new Error("missing-create-params");
    var expectedOutputDir = params.expectedOutputDir;
    var expectedOutputPath = params.expectedOutputPath;
    if (!isWithinFolder(expectedOutputPath, expectedOutputDir)) {
      throw new Error("temporary-file-location-could-not-be-confirmed");
    }
    if (getModalState() !== false) {
      throw new Error("host-in-modal-state");
    }
    if (!app || !app.documents || app.documents.length !== 0) {
      throw new Error("all-documents-must-be-closed");
    }
    var outFile = new File(expectedOutputPath);
    if (outFile.exists) {
      throw new Error("target-synthetic-file-already-exists");
    }

    var doc = null;
    var saveAttempted = false;
    var saveCompleted = false;
    writeHeartbeat(heartbeatPath, "creating-synthetic-document", { expectedOutputPath: expectedOutputPath });

    try {
      doc = app.documents.add(true);
      if (!doc || !doc.pages || doc.pages.length < 1) {
        throw new Error("synthetic-document-page-unavailable");
      }

      // Ensure document units are POINTS before creating geometry and before saving
      // so subsequent inspection is 100% read-only and never dirties doc.modified.
      try {
        if (typeof MeasurementUnits !== "undefined" && doc.viewPreferences) {
          doc.viewPreferences.horizontalMeasurementUnits = MeasurementUnits.POINTS;
          doc.viewPreferences.verticalMeasurementUnits = MeasurementUnits.POINTS;
        }
      } catch (_unitErr) {}

      var paragraphStyle = doc.paragraphStyles.add({ name: "FolioWeave Synthetic Body" });
      var characterStyle = doc.characterStyles.add({ name: "FolioWeave Synthetic Emphasis" });
      var objectStyle = doc.objectStyles.add({ name: "FolioWeave Synthetic Frame" });

      var page = doc.pages.item(0);
      var frame = page.textFrames.add(undefined, undefined, undefined, {
        name: "FolioWeave Synthetic Fixture Frame",
        geometricBounds: [36, 36, 180, 324]
      });
      if (!frame || !frame.parentStory) {
        throw new Error("synthetic-story-unavailable");
      }

      withLiteralText(doc, function () {
        frame.contents = FIXTURE_TEXT;
      });

      if (!frame.parentStory.paragraphs || frame.parentStory.paragraphs.length < 1) {
        throw new Error("synthetic-story-paragraphs-unavailable");
      }
      frame.parentStory.paragraphs.item(0).appliedParagraphStyle = paragraphStyle;
      if (frame.parentStory.textStyleRanges && frame.parentStory.textStyleRanges.length > 0) {
        frame.parentStory.textStyleRanges.item(0).appliedCharacterStyle = characterStyle;
      }
      frame.appliedObjectStyle = objectStyle;

      writeHeartbeat(heartbeatPath, "saving-synthetic-document", { expectedOutputPath: expectedOutputPath });
      saveAttempted = true;
      doc.save(outFile);
      saveCompleted = true;

      var resolvedPaths = resolveDocumentFilePaths(doc);
      var savedPath = resolvedPaths.fullName;
      var documentId = numericId(doc.id);
      var spreadId = doc.spreads && doc.spreads.length > 0 ? numericId(doc.spreads.item(0).id) : null;
      var pageId = numericId(page.id);
      var storyId = numericId(frame.parentStory.id);
      var frameId = numericId(frame.id);
      var paragraphStyleId = numericId(paragraphStyle.id);
      var characterStyleId = numericId(characterStyle.id);
      var objectStyleId = numericId(objectStyle.id);

      if (
        savedPath !== expectedOutputPath ||
        doc.saved !== true ||
        doc.modified !== false ||
        !documentId ||
        !pageId ||
        !storyId ||
        !frameId ||
        !paragraphStyleId
      ) {
        throw new Error("saved-synthetic-document-identity-unavailable");
      }

      writeHeartbeat(heartbeatPath, "saved-synthetic-document", {
        documentId: documentId,
        fullName: savedPath
      });

      return {
        ok: true,
        operation: "create-synthetic-fixture",
        capturedAt: isoNow(),
        receipt: {
          kind: "synthetic-fixture-setup-only",
          fullName: savedPath,
          folderPath: resolvedPaths.folderPath,
          documentId: documentId,
          spreadId: spreadId,
          pageId: pageId,
          pageCount: doc.pages.length,
          spreadCount: doc.spreads.length,
          storyId: storyId,
          textFrameId: frameId,
          paragraphStyleId: paragraphStyleId,
          characterStyleId: characterStyleId,
          objectStyleId: objectStyleId,
          savedInDisposableExperimentStorage: true
        }
      };
    } catch (err) {
      var errMsg = err && err.message ? String(err.message) : String(err);
      var docIdOnErr = doc ? numericId(doc.id) : null;
      var docSavedOnErr = Boolean(doc && doc.saved === true);
      var docModifiedOnErr = Boolean(doc && doc.modified === true);
      if (doc && typeof doc.close === "function") {
        try {
          doc.close(SaveOptions.NO);
        } catch (_closeErr) {}
      }
      if (saveAttempted && !saveCompleted) {
        return {
          ok: false,
          operation: "create-synthetic-fixture",
          error: errMsg,
          receipt: {
            kind: "synthetic-fixture-save-outcome-unknown",
            reason: "save-call-threw",
            provenance: "native-host-reported-untrusted",
            documentId: docIdOnErr,
            saved: docSavedOnErr,
            modified: docModifiedOnErr,
            inspectionPermitted: false
          }
        };
      }
      if (saveCompleted) {
        var obsPaths = doc ? resolveDocumentFilePaths(doc) : { fullName: null };
        return {
          ok: false,
          operation: "create-synthetic-fixture",
          error: errMsg,
          receipt: {
            kind: "synthetic-fixture-setup-failed",
            reason: "post-save-validation-failed",
            provenance: "native-host-reported-untrusted",
            expectedPath: expectedOutputPath,
            observedPath: isWithinFolder(obsPaths.fullName, expectedOutputDir) ? obsPaths.fullName : null,
            documentId: docIdOnErr,
            saved: docSavedOnErr,
            modified: docModifiedOnErr,
            inspectionPermitted: false
          }
        };
      }
      return {
        ok: false,
        operation: "create-synthetic-fixture",
        error: errMsg
      };
    }
  }

  function requireTarget(target) {
    var keys = [
      "projectId",
      "sourceArtifactId",
      "sourceSha256",
      "derivativeArtifactId",
      "derivativeSha256",
      "issuePlanId",
      "issuePlanVersion",
      "requestId",
      "expectedPath",
      "expectedNativeDocumentId"
    ];
    if (!target || typeof target !== "object" || isArray(target)) {
      throw new Error("target-fields-invalid");
    }
    var count = 0;
    for (var k in target) {
      if (Object.prototype.hasOwnProperty.call(target, k)) count += 1;
    }
    if (count !== keys.length) throw new Error("target-fields-invalid");
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      if (!Object.prototype.hasOwnProperty.call(target, key)) throw new Error("target-fields-invalid");
      if (key === "issuePlanVersion") continue;
      var maxLen = key === "expectedPath" ? MAX_PATH_CHARS : MAX_TEXT;
      if (typeof target[key] !== "string" || target[key].length === 0 || target[key].length > maxLen) {
        throw new Error("target-field-invalid-" + key);
      }
    }
    if (
      !/^[a-f0-9]{64}$/.test(target.sourceSha256) ||
      !/^[a-f0-9]{64}$/.test(target.derivativeSha256) ||
      !isSafeInt(target.issuePlanVersion) ||
      target.issuePlanVersion < 0
    ) {
      throw new Error("target-fingerprint-or-version-invalid");
    }
    return target;
  }

  function handleInspectTargetDocument(params) {
    if (!params || typeof params !== "object") throw new Error("missing-inspect-params");
    var target = requireTarget(params.target);

    if (getModalState() !== false) {
      throw new Error("host-in-modal-state");
    }
    var docs = app && app.documents;
    if (!docs || docs.length !== 1) {
      throw new Error("document-count-must-equal-one");
    }
    var doc = docs.item(0);
    var id = numericId(doc && doc.id);
    var paths = resolveDocumentFilePaths(doc);
    var fullName = paths.fullName;
    var filePath = paths.filePath;
    if (
      id === null ||
      id !== target.expectedNativeDocumentId ||
      fullName !== target.expectedPath ||
      filePath !== target.expectedPath ||
      doc.saved !== true ||
      doc.modified !== false
    ) {
      throw new Error("exact-saved-unmodified-document-identity-required");
    }

    var budget = { totalItems: 0 };
    var spreads = readCollection(doc.spreads, "spread", budget);
    var pages = readCollection(doc.pages, "page", budget);
    var frames = readCollection(doc.textFrames, "text-frame", budget);
    var stories = readCollection(doc.stories, "story", budget);
    var paragraphStyles = readCollection(doc.paragraphStyles, "paragraph-style", budget);
    var characterStyles = readCollection(doc.characterStyles, "character-style", budget);
    var objectStyles = readCollection(doc.objectStyles, "object-style", budget);
    var links = readCollection(doc.links, "link", budget);

    var frameByStory = {};
    var frameRecords = [];
    for (var fi = 0; fi < frames.length; fi++) {
      var frame = frames[fi];
      var frameId = numericId(frame.id);
      var storyId = refId(frame.parentStory);
      if (frameId === null) throw new Error("text-frame-id-unavailable");
      if (storyId !== null) {
        if (!frameByStory[storyId]) frameByStory[storyId] = [];
        frameByStory[storyId].push(frameId);
      }
      frameRecords.push({
        id: frameId,
        name: null,
        storyId: storyId,
        bounds: roundBounds(frame.geometricBounds),
        visible: typeof frame.visible === "boolean" ? frame.visible : null,
        previousFrameId: refId(frame.previousTextFrame),
        nextFrameId: refId(frame.nextTextFrame),
        overset: typeof frame.overflows === "boolean" ? frame.overflows : null,
        overridden: typeof frame.overridden === "boolean" ? frame.overridden : null,
        objectStyleId: refId(frame.appliedObjectStyle)
      });
    }

    var storyRecords = [];
    for (var si = 0; si < stories.length; si++) {
      var story = stories[si];
      var sId = numericId(story.id);
      if (sId === null) throw new Error("story-id-unavailable");
      var sFrameIds = frameByStory[sId] || [];
      var paragraphs = readCollection(story.paragraphs, "paragraph", budget);
      var pStyleIds = [];
      for (var pi = 0; pi < paragraphs.length; pi++) {
        var psId = refId(paragraphs[pi].appliedParagraphStyle);
        if (psId) pStyleIds.push(psId);
      }
      var styleRanges = readCollection(story.textStyleRanges, "text-style-range", budget);
      var cStyleIds = [];
      for (var ri = 0; ri < styleRanges.length; ri++) {
        var csId = refId(styleRanges[ri].appliedCharacterStyle);
        if (csId) cStyleIds.push(csId);
      }
      storyRecords.push({
        id: sId,
        index: isSafeInt(story.index) && story.index >= 0 ? story.index : si,
        context: sFrameIds.length > 0 ? "document-active" : "orphan-or-unplaced",
        frameIds: sFrameIds,
        overset: typeof story.overflows === "boolean" ? story.overflows : null,
        paragraphStyleIds: uniqueSortedStrings(pStyleIds),
        characterStyleIds: uniqueSortedStrings(cStyleIds)
      });
    }

    var pageRecords = [];
    for (var pgi = 0; pgi < pages.length; pgi++) {
      var pg = pages[pgi];
      pageRecords.push({
        id: numericId(pg.id),
        index: isSafeInt(pg.index) && pg.index >= 0 ? pg.index : pgi,
        name: null,
        bounds: roundBounds(pg.bounds),
        appliedMasterId: refId(pg.appliedMaster)
      });
    }

    var spreadRecords = [];
    for (var spi = 0; spi < spreads.length; spi++) {
      var sp = spreads[spi];
      var spPages = readCollection(sp.pages, "spread-page", budget);
      var spPageIds = [];
      for (var sppi = 0; sppi < spPages.length; sppi++) {
        var pid = numericId(spPages[sppi].id);
        if (pid) spPageIds.push(pid);
      }
      spreadRecords.push({
        id: numericId(sp.id),
        index: isSafeInt(sp.index) && sp.index >= 0 ? sp.index : spi,
        pageIds: spPageIds
      });
    }

    var styleRecords = [];
    for (var psi = 0; psi < paragraphStyles.length; psi++) {
      styleRecords.push({
        id: numericId(paragraphStyles[psi].id),
        kind: "paragraph",
        name: null
      });
    }
    for (var csi = 0; csi < characterStyles.length; csi++) {
      styleRecords.push({
        id: numericId(characterStyles[csi].id),
        kind: "character",
        name: null
      });
    }
    for (var osi = 0; osi < objectStyles.length; osi++) {
      styleRecords.push({
        id: numericId(objectStyles[osi].id),
        kind: "object",
        name: null
      });
    }

    var linkRecords = [];
    for (var li = 0; li < links.length; li++) {
      var lnk = links[li];
      linkRecords.push({
        id: numericId(lnk.id),
        state: boundedText(lnk.status) || "unknown",
        resourceKind: "other"
      });
    }

    var panelReport = {
      schemaVersion: "1.0.0",
      classification: "native-host-reported-untrusted",
      capturedAt: isoNow(),
      host: {
        name: boundedText(app && app.name),
        version: boundedText(app && app.version),
        uxpVersion: null
      },
      target: target,
      document: {
        id: id,
        fullName: fullName,
        filePath: filePath,
        saved: Boolean(doc.saved === true),
        modified: Boolean(doc.modified === true),
        pageCount: pages.length,
        spreadCount: spreads.length,
        storyCount: stories.length
      },
      spreads: spreadRecords,
      pages: pageRecords,
      textFrames: frameRecords,
      stories: storyRecords,
      styles: styleRecords,
      links: linkRecords,
      limitations: [
        "host and script identity are untrusted claims",
        "target hashes are caller-supplied and verified externally outside ExtendScript",
        "story text, filesystem bytes and link paths are omitted",
        "master-item override relationships are not measured"
      ]
    };

    var serializedReport = jsonStringify(panelReport);
    if (serializedReport.length > MAX_OUTPUT_CHARS) {
      throw new Error("metadata-report-exceeds-size-limit");
    }

    return {
      ok: true,
      operation: "inspect-target-document",
      capturedAt: panelReport.capturedAt,
      panelReport: panelReport,
      nativeDiagnostics: {
        executionEngine: "indesign-extendscript-appleevent",
        totalTraversedItems: budget.totalItems,
        rawDocumentFolder: paths.folderPath,
        horizontalUnits: doc.viewPreferences ? String(doc.viewPreferences.horizontalMeasurementUnits) : null,
        verticalUnits: doc.viewPreferences ? String(doc.viewPreferences.verticalMeasurementUnits) : null
      }
    };
  }

  function handleCloseSyntheticFixture(params) {
    if (!params || typeof params !== "object") throw new Error("missing-close-params");
    var expectedOutputDir = params.expectedOutputDir;
    var expectedPath = params.expectedPath;
    var expectedNativeDocumentId = params.expectedNativeDocumentId;
    if (!isWithinFolder(expectedPath, expectedOutputDir)) {
      throw new Error("close-refused-outside-disposable-folder");
    }
    var docs = app && app.documents;
    if (!docs || docs.length !== 1) {
      throw new Error("close-refused-document-count-must-equal-one");
    }
    var doc = findExactTargetDocument(docs, expectedNativeDocumentId, expectedPath);
    var id = numericId(doc && doc.id);
    var paths = resolveDocumentFilePaths(doc);
    if (
      id === null ||
      id !== expectedNativeDocumentId ||
      paths.fullName !== expectedPath ||
      doc.saved !== true ||
      doc.modified !== false
    ) {
      throw new Error("close-refused-identity-or-state-mismatch");
    }
    doc.close(SaveOptions.NO);
    return {
      ok: true,
      operation: "close-synthetic-fixture",
      capturedAt: isoNow(),
      closedDocumentId: id,
      remainingDocumentCount: app.documents.length
    };
  }

  function handlePlaceDocxTargetStory(params, heartbeatPath) {
    if (!params || typeof params !== "object") throw new Error("missing-place-docx-params");
    if (getModalState() !== false) throw new Error("host-in-modal-state");

    var docs = app && app.documents;
    if (!docs || docs.length === 0) throw new Error("no-documents-open");

    var targetStoryId = params.targetStoryId;
    if (!targetStoryId) throw new Error("missing-target-story-id");

    var doc = findExactTargetDocument(docs, params.expectedNativeDocumentId, params.expectedPath);

    var story = null;
    var numericStoryId = Number(targetStoryId);
    try {
      if (isSafeInt(numericStoryId)) {
        story = doc.stories.itemByID(numericStoryId);
      }
    } catch (_eStory) {}

    if (!story || !story.isValid) {
      for (var s = 0; s < doc.stories.length; s++) {
        var stItem = doc.stories.item(s);
        if (String(numericId(stItem.id)) === String(targetStoryId) || String(stItem.id) === String(targetStoryId)) {
          story = stItem;
          break;
        }
      }
    }

    if (!story || !story.isValid) {
      throw new Error("target-story-not-found:" + targetStoryId);
    }

    var textContainers = story.textContainers;
    if (!textContainers || textContainers.length === 0) {
      throw new Error("target-story-is-orphan-or-unplaced:" + targetStoryId);
    }

    var blocks = params.blocks;
    if (!isArray(blocks) || blocks.length === 0) {
      throw new Error("missing-or-empty-blocks");
    }

    writeHeartbeat(heartbeatPath, "placing-docx-story", { targetStoryId: targetStoryId, blockCount: blocks.length });

    withLiteralText(doc, function () {
      story.contents = "";
      for (var b = 0; b < blocks.length; b++) {
        var block = blocks[b];
        var blockText = typeof block.text === "string" ? block.text : "";
        var insertionPoint = story.insertionPoints.item(-1);
        if (b > 0) {
          insertionPoint.contents = "\r" + blockText;
        } else {
          insertionPoint.contents = blockText;
        }

        if (block.styleName) {
          try {
            var pStyle = doc.paragraphStyles.itemByName(block.styleName);
            if (pStyle && pStyle.isValid) {
              story.paragraphs.item(-1).appliedParagraphStyle = pStyle;
            }
          } catch (_eStyle) {}
        }
      }
    });

    var readBackText = story.contents;
    var overflows = Boolean(story.overflows === true);

    return {
      ok: true,
      operation: "place-docx-target-story",
      capturedAt: isoNow(),
      documentId: numericId(doc.id),
      targetStoryId: numericId(story.id),
      characterCount: story.characters.length,
      paragraphCount: story.paragraphs.length,
      placedBlockCount: blocks.length,
      overflows: overflows,
      documentModified: doc.modified,
      storyContents: readBackText
    };
  }

  function handleSaveInddDerivative(params, heartbeatPath) {
    if (!params || typeof params !== "object") throw new Error("missing-save-params");
    var expectedOutputDir = params.expectedOutputDir || params.allowedFolder;
    var expectedOutputPath = params.destinationPath || params.expectedOutputPath;

    if (!expectedOutputPath || !expectedOutputDir) {
      throw new Error("missing-output-path-or-dir");
    }
    if (!isWithinFolder(expectedOutputPath, expectedOutputDir)) {
      throw new Error("output-path-outside-allowed-derivative-folder");
    }

    var allowUnsaved = Boolean(params.allowUnsaved === true);
    var docs = app && app.documents;
    var doc = findExactTargetDocument(docs, params.expectedNativeDocumentId, params.expectedPath || null, allowUnsaved);
    var currentPaths = resolveDocumentFilePaths(doc);
    if (expectedOutputPath && (expectedOutputPath === currentPaths.fullName || expectedOutputPath === currentPaths.filePath)) {
      throw new Error("refusing-in-place-template-save");
    }

    writeHeartbeat(heartbeatPath, "saving-indd-derivative", { path: expectedOutputPath });

    var outFile = new File(expectedOutputPath);
    doc.save(outFile);

    if (doc.saved !== true || doc.modified !== false) {
      throw new Error("derivative-save-failed-state-dirty");
    }

    var resolvedPaths = resolveDocumentFilePaths(doc);
    return {
      ok: true,
      operation: "save-indd-derivative",
      capturedAt: isoNow(),
      documentId: numericId(doc.id),
      savedPath: resolvedPaths.fullName || expectedOutputPath,
      saved: doc.saved,
      modified: doc.modified
    };
  }

  function handleExportPdfProof(params, heartbeatPath) {
    if (!params || typeof params !== "object") throw new Error("missing-export-pdf-params");
    var expectedOutputDir = params.expectedOutputDir || params.allowedFolder;
    var expectedOutputPath = params.destinationPath || params.expectedOutputPath;
    var presetName = params.pdfExportPreset || "[High Quality Print]";

    if (!expectedOutputPath || !expectedOutputDir) {
      throw new Error("missing-pdf-path-or-dir");
    }
    if (!isWithinFolder(expectedOutputPath, expectedOutputDir)) {
      throw new Error("pdf-output-path-outside-allowed-folder");
    }

    var allowUnsaved = Boolean(params.allowUnsaved === true);
    var docs = app && app.documents;
    var doc = findExactTargetDocument(docs, params.expectedNativeDocumentId, params.expectedPath || null, allowUnsaved);

    var preset = null;
    try {
      preset = app.pdfExportPresets.itemByName(presetName);
    } catch (_ePreset) {}

    if (!preset || !preset.isValid) {
      if (app.pdfExportPresets && app.pdfExportPresets.length > 0) {
        preset = app.pdfExportPresets.item(0);
        presetName = preset.name;
      } else {
        throw new Error("pdf-export-preset-not-found:" + presetName);
      }
    }

    writeHeartbeat(heartbeatPath, "exporting-pdf-proof", { preset: presetName, path: expectedOutputPath });

    var pdfFile = new File(expectedOutputPath);
    var format = (typeof ExportFormat !== "undefined" && ExportFormat.PDF_TYPE) ? ExportFormat.PDF_TYPE : 1952412773;
    doc.exportFile(format, pdfFile, false, preset);

    var oversetStories = [];
    var unmeasurableOversetStories = [];
    try {
      if (!doc.stories || !isSafeInt(doc.stories.length)) {
        unmeasurableOversetStories.push("stories-collection-unavailable");
      } else {
        for (var s = 0; s < doc.stories.length; s++) {
          var st = null;
          try {
            st = typeof doc.stories.item === "function" ? doc.stories.item(s) : doc.stories[s];
            if (st && typeof st.overflows === "boolean") {
              if (st.overflows === true) {
                oversetStories.push(numericId(st.id));
              }
            } else {
              unmeasurableOversetStories.push(numericId(st && st.id) || ("story-index-" + s));
            }
          } catch (_eStItem) {
            unmeasurableOversetStories.push(numericId(st && st.id) || ("story-index-" + s));
          }
        }
      }
    } catch (_eSt) {
      unmeasurableOversetStories.push("stories-collection-error");
    }

    var oversetFrames = [];
    var unmeasurableOversetFrames = [];
    try {
      if (!doc.textFrames || !isSafeInt(doc.textFrames.length)) {
        unmeasurableOversetFrames.push("textframes-collection-unavailable");
      } else {
        for (var fi = 0; fi < doc.textFrames.length; fi++) {
          var tf = null;
          try {
            tf = typeof doc.textFrames.item === "function" ? doc.textFrames.item(fi) : doc.textFrames[fi];
            if (tf && typeof tf.overflows === "boolean") {
              if (tf.overflows === true) {
                oversetFrames.push(numericId(tf.id));
              }
            } else {
              unmeasurableOversetFrames.push(numericId(tf && tf.id) || ("frame-index-" + fi));
            }
          } catch (_eTfItem) {
            unmeasurableOversetFrames.push(numericId(tf && tf.id) || ("frame-index-" + fi));
          }
        }
      }
    } catch (_eTf) {
      unmeasurableOversetFrames.push("textframes-collection-error");
    }

    var missingFonts = [];
    var installedStatus = (typeof FontStatus !== "undefined" && FontStatus.INSTALLED) ? FontStatus.INSTALLED : 1718841198;
    try {
      for (var f = 0; f < doc.fonts.length; f++) {
        var fnt = doc.fonts.item(f);
        if (fnt.status !== installedStatus) {
          missingFonts.push(boundedText(fnt.name));
        }
      }
    } catch (_eFnt) {}

    return {
      ok: true,
      operation: "export-pdf-proof",
      capturedAt: isoNow(),
      documentId: numericId(doc.id),
      outputPath: fsPathOf(pdfFile) || expectedOutputPath,
      pdfExportPreset: presetName,
      pageCount: doc.pages ? doc.pages.length : 0,
      spreadCount: doc.spreads ? doc.spreads.length : 0,
      preflightSummary: {
        hasOverset: oversetStories.length > 0 || oversetFrames.length > 0,
        oversetStoryIds: oversetStories,
        oversetFrameIds: oversetFrames,
        unmeasurableOversetStoryIds: unmeasurableOversetStories,
        unmeasurableOversetFrameIds: unmeasurableOversetFrames,
        hasMissingFonts: missingFonts.length > 0,
        missingFonts: missingFonts
      }
    };
  }

  function handleInspectComposedDocument(params) {
    if (!params || typeof params !== "object") throw new Error("missing-inspect-composed-params");
    if (getModalState() !== false) throw new Error("host-in-modal-state");

    var docs = app && app.documents;
    if (!docs || docs.length !== 1) {
      throw new Error("document-count-must-equal-one");
    }

    var allowUnsaved = Boolean(params.allowUnsaved === true);
    var expectedId = params.expectedNativeDocumentId;
    var hasExpectedId = expectedId !== null && typeof expectedId !== "undefined" && String(expectedId).length > 0;
    if (!hasExpectedId) {
      throw new Error("exact-document-targeting-required");
    }
    var expectedPath = params.expectedPath || null;
    if (!allowUnsaved && !expectedPath) {
      throw new Error("expected-path-required");
    }

    var doc = findExactTargetDocument(docs, expectedId, expectedPath, allowUnsaved);
    var id = numericId(doc && doc.id);
    if (id === null) {
      throw new Error("document-id-unavailable");
    }
    if (!allowUnsaved && (doc.saved !== true || doc.modified !== false)) {
      throw new Error("exact-saved-unmodified-document-identity-required");
    }
    if (allowUnsaved && doc.saved === true && !expectedPath) {
      throw new Error("expected-path-required");
    }

    var includeStoryContents = params.includeStoryContents !== false;
    var paths = resolveDocumentFilePaths(doc);
    var budget = { totalItems: 0 };
    var spreads = readCollection(doc.spreads, "spread", budget);
    var pages = readCollection(doc.pages, "page", budget);
    var frames = readCollection(doc.textFrames, "text-frame", budget);
    var stories = readCollection(doc.stories, "story", budget);
    var fonts = doc.fonts ? readCollection(doc.fonts, "font", budget) : [];

    var spreadRecords = [];
    var spreadIdByPageId = {};
    for (var spi = 0; spi < spreads.length; spi++) {
      var sp = spreads[spi];
      var spId = numericId(sp && sp.id);
      var spPages = readCollection(sp.pages, "spread-page", budget);
      var spPageIds = [];
      for (var sppi = 0; sppi < spPages.length; sppi++) {
        var pid = numericId(spPages[sppi] && spPages[sppi].id);
        if (pid) {
          spPageIds.push(pid);
          if (spId !== null) {
            spreadIdByPageId[pid] = spId;
          }
        }
      }
      spreadRecords.push({
        id: spId,
        index: isSafeInt(sp.index) && sp.index >= 0 ? sp.index : spi,
        pageIds: spPageIds
      });
    }

    var pageRecords = [];
    for (var pgi = 0; pgi < pages.length; pgi++) {
      var pg = pages[pgi];
      var pgId = numericId(pg && pg.id);
      var pgSpreadId = null;
      try {
        pgSpreadId = refIdSafe(pg.parent);
      } catch (_ePgPar) {}
      if (pgSpreadId === null && pgId !== null && Object.prototype.hasOwnProperty.call(spreadIdByPageId, pgId)) {
        pgSpreadId = spreadIdByPageId[pgId];
      }
      pageRecords.push({
        id: pgId,
        index: isSafeInt(pg.index) && pg.index >= 0 ? pg.index : pgi,
        name: boundedText(pg.name),
        spreadId: pgSpreadId,
        bounds: roundBounds(pg.bounds)
      });
    }

    var frameByStory = {};
    var oversetFrameIds = [];
    var frameRecords = [];
    for (var fi = 0; fi < frames.length; fi++) {
      var frame = frames[fi];
      var frameId = numericId(frame && frame.id);
      if (frameId === null) throw new Error("text-frame-id-unavailable");
      var frameStoryId = refId(frame.parentStory);
      if (frameStoryId !== null) {
        if (!Object.prototype.hasOwnProperty.call(frameByStory, frameStoryId)) {
          frameByStory[frameStoryId] = [];
        }
        frameByStory[frameStoryId].push(frameId);
      }
      var framePage = null;
      try {
        framePage = frame.parentPage;
      } catch (_eFp) {}
      var framePageId = refIdSafe(framePage);
      var resolvedSpreadId = null;
      try {
        if (framePage && !isNothing(framePage)) {
          resolvedSpreadId = refIdSafe(framePage.parent);
        }
      } catch (_eFsp) {}
      if (resolvedSpreadId === null && framePageId !== null && Object.prototype.hasOwnProperty.call(spreadIdByPageId, framePageId)) {
        resolvedSpreadId = spreadIdByPageId[framePageId];
      }
      if (resolvedSpreadId === null) {
        try {
          resolvedSpreadId = refIdSafe(frame.parent);
        } catch (_eFpar) {}
      }
      var frameOverset = typeof frame.overflows === "boolean" ? frame.overflows : null;
      if (frameOverset === true) {
        oversetFrameIds.push(frameId);
      }
      var frameChars = null;
      try {
        frameChars = frame.characters;
      } catch (_eFc) {}
      var frameContentsVal = null;
      try {
        frameContentsVal = frame.contents;
      } catch (_eFcnt) {}

      frameRecords.push({
        id: frameId,
        name: boundedText(frame.name),
        storyId: frameStoryId,
        pageId: framePageId,
        spreadId: resolvedSpreadId,
        bounds: roundBounds(frame.geometricBounds),
        visible: typeof frame.visible === "boolean" ? frame.visible : null,
        previousFrameId: refId(frame.previousTextFrame),
        nextFrameId: refId(frame.nextTextFrame),
        overset: frameOverset,
        columnCount: safeColumnCount(frame),
        characterCount: safeLength(frameChars),
        contentsPreview: boundedTextSafe(frameContentsVal, 120)
      });
    }

    var storyRecords = [];
    var oversetStoryIds = [];
    var totalStoryChars = 0;
    for (var si = 0; si < stories.length; si++) {
      var story = stories[si];
      var sId = numericId(story && story.id);
      if (sId === null) throw new Error("story-id-unavailable");
      var sFrameIds = Object.prototype.hasOwnProperty.call(frameByStory, sId) ? frameByStory[sId] : [];
      var sContainerIds = [];
      try {
        sContainerIds = orderedContainerIdsFrom(story.textContainers);
      } catch (_eTc) {
        if (_eTc && _eTc.message === "story-text-containers-over-limit") throw _eTc;
      }
      var sOverset = typeof story.overflows === "boolean" ? story.overflows : null;
      if (sOverset === true) {
        oversetStoryIds.push(sId);
      }
      var paragraphs = readCollection(story.paragraphs, "paragraph", budget);
      var paragraphRecords = [];
      for (var pi = 0; pi < paragraphs.length; pi++) {
        var para = paragraphs[pi];
        var pStyle = null;
        try {
          pStyle = para.appliedParagraphStyle;
        } catch (_ePs) {}
        var pStyleName = null;
        try {
          pStyleName = pStyle && !isNothing(pStyle) ? boundedTextSafe(pStyle.name) : null;
        } catch (_ePsn) {}

        var pFont = null;
        try {
          pFont = para.appliedFont;
        } catch (_ePf) {}
        var pFontName = null;
        try {
          if (pFont && !isNothing(pFont)) {
            if (typeof pFont === "string") {
              pFontName = boundedTextSafe(pFont);
            } else if (typeof pFont === "object") {
              pFontName = boundedTextSafe(pFont.fontFamily || pFont.name);
            }
          }
        } catch (_ePfn) {}

        var pPointSize = null;
        try {
          pPointSize = safeNum(para.pointSize);
        } catch (_ePts) {}

        var pLeading = null;
        try {
          pLeading = safeNum(para.leading);
        } catch (_eLead) {}

        var pContents = null;
        try {
          pContents = para.contents;
        } catch (_ePc) {}

        paragraphRecords.push({
          index: pi,
          styleName: pStyleName,
          fontName: pFontName,
          pointSize: pPointSize,
          leading: pLeading,
          textLength: safeStrLen(pContents)
        });
      }

      var sChars = null;
      try {
        sChars = story.characters;
      } catch (_eSch) {}
      var sName = null;
      try {
        sName = boundedTextSafe(story.name);
      } catch (_eSnm) {}

      var storyContentsOut = null;
      if (includeStoryContents) {
        var rawStoryText = "";
        try {
          rawStoryText = isNothing(story.contents) ? "" : String(story.contents);
        } catch (_eSct) {
          rawStoryText = "";
        }
        totalStoryChars += rawStoryText.length;
        if (totalStoryChars > MAX_STORY_CHARS) {
          throw new Error("story-contents-exceeds-size-limit");
        }
        storyContentsOut = rawStoryText;
      }

      storyRecords.push({
        id: sId,
        index: isSafeInt(story.index) && story.index >= 0 ? story.index : si,
        name: sName,
        context: sFrameIds.length > 0 ? "document-active" : "orphan-or-unplaced",
        frameIds: sFrameIds,
        containerFrameIds: sContainerIds,
        overset: sOverset,
        characterCount: safeLength(sChars),
        paragraphCount: paragraphs.length,
        paragraphs: paragraphRecords,
        contents: storyContentsOut
      });
    }

    var fontRecords = [];
    var missingFonts = [];
    var installedStatus = (typeof FontStatus !== "undefined" && FontStatus.INSTALLED) ? FontStatus.INSTALLED : 1718841198;
    for (var fni = 0; fni < fonts.length; fni++) {
      var fnt = fonts[fni];
      var fntName = null;
      try {
        fntName = boundedText(fnt.name);
      } catch (_eFn1) {}
      var fntFamily = null;
      try {
        fntFamily = boundedTextSafe(fnt.fontFamily);
      } catch (_eFn2) {}
      var fntPsName = null;
      try {
        fntPsName = boundedTextSafe(fnt.postScriptName);
      } catch (_eFn3) {}
      var fntStatus = null;
      try {
        fntStatus = fnt.status;
      } catch (_eFn4) {}
      var isInstalled = fntStatus === installedStatus;
      if (!isInstalled) {
        missingFonts.push(fntName || fntPsName || fntFamily || "unknown-font");
      }
      fontRecords.push({
        name: fntName,
        fontFamily: fntFamily,
        postScriptName: fntPsName,
        status: isInstalled ? "installed" : "missing-or-uninstalled",
        rawStatus: boundedText(fntStatus)
      });
    }

    var hUnits = null;
    var vUnits = null;
    try {
      if (doc.viewPreferences) {
        hUnits = normalizeUnitEnum(doc.viewPreferences.horizontalMeasurementUnits);
        vUnits = normalizeUnitEnum(doc.viewPreferences.verticalMeasurementUnits);
      }
    } catch (_eUnits) {}

    var result = {
      ok: true,
      operation: "inspect-composed-document",
      capturedAt: isoNow(),
      document: {
        id: id,
        name: boundedText(doc.name),
        fullName: paths.fullName,
        filePath: paths.filePath,
        saved: Boolean(doc.saved === true),
        modified: Boolean(doc.modified === true),
        pageCount: pages.length,
        spreadCount: spreads.length,
        storyCount: stories.length,
        textFrameCount: frames.length,
        horizontalUnits: hUnits,
        verticalUnits: vUnits
      },
      spreads: spreadRecords,
      pages: pageRecords,
      textFrames: frameRecords,
      stories: storyRecords,
      fonts: fontRecords,
      preflightSummary: {
        hasOverset: oversetStoryIds.length > 0 || oversetFrameIds.length > 0,
        oversetStoryIds: oversetStoryIds,
        oversetFrameIds: oversetFrameIds,
        hasMissingFonts: missingFonts.length > 0,
        missingFonts: missingFonts
      }
    };

    var serialized = jsonStringify(result);
    if (serialized.length > MAX_OUTPUT_CHARS) {
      throw new Error("composed-inspection-report-exceeds-size-limit");
    }

    return result;
  }

  function handleOpenTargetDocument(params) {
    if (!params || typeof params !== "object") throw new Error("missing-open-params");
    if (getModalState() !== false) throw new Error("host-in-modal-state");
    var allowUnsaved = Boolean(params.allowUnsaved === true);
    var filePath = params.filePath;
    var allowedFolder = params.allowedFolder || params.expectedOutputDir;
    if (allowedFolder && !isWithinFolder(filePath, allowedFolder)) {
      throw new Error("open-refused-outside-allowed-folder");
    }
    var f = new File(filePath);
    if (!f.exists) {
      throw new Error("file-to-open-not-found:" + filePath);
    }
    var doc = app.open(f);
    if (!allowUnsaved && doc.saved !== true) {
      try {
        var saveNo = (typeof SaveOptions !== "undefined" && SaveOptions.NO) ? SaveOptions.NO : 1852776494;
        doc.close(saveNo);
      } catch (_eClose) {}
      throw new Error("opened-document-not-saved");
    }
    var paths = resolveDocumentFilePaths(doc);
    return {
      ok: true,
      operation: "open-target-document",
      capturedAt: isoNow(),
      documentId: numericId(doc.id),
      name: boundedText(doc.name),
      filePath: paths.fullName || paths.filePath,
      saved: Boolean(doc.saved === true),
      modified: Boolean(doc.modified === true),
      pageCount: doc.pages ? doc.pages.length : 0,
      spreadCount: doc.spreads ? doc.spreads.length : 0,
      storyCount: doc.stories ? doc.stories.length : 0
    };
  }

  function handleCloseTargetDocument(params) {
    if (!params || typeof params !== "object") throw new Error("missing-close-params");
    var docs = app && app.documents;
    if (!docs || docs.length === 0) {
      return {
        ok: true,
        operation: "close-target-document",
        capturedAt: isoNow(),
        closedDocumentId: null,
        remainingDocumentCount: 0
      };
    }
    var allowUnsaved = Boolean(params.allowUnsaved === true);
    var doc = findExactTargetDocument(docs, params.expectedNativeDocumentId, params.expectedPath || null, allowUnsaved);
    var id = numericId(doc && doc.id);
    var saveNo = (typeof SaveOptions !== "undefined" && SaveOptions.NO) ? SaveOptions.NO : 1852776494;
    doc.close(saveNo);
    return {
      ok: true,
      operation: "close-target-document",
      capturedAt: isoNow(),
      closedDocumentId: id,
      remainingDocumentCount: app.documents.length
    };
  }

  function main() {
    if (typeof __FW_PARAMS_PATH !== "string" || typeof __FW_RESULT_PATH !== "string") {
      throw new Error("missing-ipc-file-globals");
    }
    var heartbeatPath = typeof __FW_HEARTBEAT_PATH === "string" ? __FW_HEARTBEAT_PATH : null;
    try {
      var rawParams = readUtf8File(__FW_PARAMS_PATH);
      if (rawParams.length > MAX_INPUT_CHARS) {
        throw new Error("ipc-params-exceed-size-limit");
      }
      var params = jsonParse(rawParams);
      var op = params && typeof params.operation === "string" ? params.operation : "";

      var result = withNeverInteract(function () {
        if (op === "preflight-host") return handlePreflightHost();
        // Recheck at the native mutation boundary, including recovery close.
        if (getModalState() !== false) throw new Error("host-in-modal-state-or-unknown");
        if (op === "create-synthetic-fixture") return handleCreateSyntheticFixture(params, heartbeatPath);
        if (op === "inspect-target-document") return handleInspectTargetDocument(params);
        if (op === "inspect-composed-document") return handleInspectComposedDocument(params);
        if (op === "close-synthetic-fixture") return handleCloseSyntheticFixture(params);
        if (op === "place-docx-target-story") return handlePlaceDocxTargetStory(params, heartbeatPath);
        if (op === "save-indd-derivative") return handleSaveInddDerivative(params, heartbeatPath);
        if (op === "export-pdf-proof") return handleExportPdfProof(params, heartbeatPath);
        if (op === "open-target-document") return handleOpenTargetDocument(params);
        if (op === "close-target-document") return handleCloseTargetDocument(params);
        throw new Error("unsupported-operation:" + op);
      });

      writeUtf8File(__FW_RESULT_PATH, jsonStringify(result));
      return "OK";
    } catch (err) {
      var errorPayload = {
        ok: false,
        capturedAt: isoNow(),
        error: err && err.message ? String(err.message) : String(err),
        line: err && typeof err.line === "number" ? err.line : null
      };
      try {
        writeUtf8File(__FW_RESULT_PATH, jsonStringify(errorPayload));
      } catch (_writeErr) {}
      return "ERR:" + errorPayload.error;
    }
  }

  return main();
})();
