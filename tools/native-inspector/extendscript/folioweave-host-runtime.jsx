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
  var MAX_TOTAL_ITEMS = 50000;
  var MAX_TEXT = 256;
  var MAX_PATH_CHARS = 2048;
  var MAX_STORY_CHARS = 262144;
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

  function jsonParse(text) {
    if (typeof JSON !== "undefined" && typeof JSON.parse === "function") {
      return JSON.parse(text);
    }
    var trimmed = String(text).replace(/^\s+|\s+$/g, "");
    if (!trimmed) throw new Error("empty-json-input");
    return eval("(" + trimmed + ")");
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
        index: pgi,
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

    if (typeof doc.recompose !== "function") throw new Error("recomposition-unavailable");
    doc.recompose();
    if (typeof story.overflows !== "boolean") throw new Error("story-overset-unmeasured");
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
    if (outFile.exists || !/\.indd$/i.test(expectedOutputPath)) throw new Error("new-indd-output-required");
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

    if (!preset || !preset.isValid || String(preset.name) !== String(presetName)) {
      throw new Error("approved-pdf-preset-unavailable");
    }

    writeHeartbeat(heartbeatPath, "exporting-pdf-proof", { preset: presetName, path: expectedOutputPath });

    var pdfFile = new File(expectedOutputPath);
    if (pdfFile.exists || !/\.pdf$/i.test(expectedOutputPath)) throw new Error("new-proof-output-required");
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

  function isSupportedImageFileName(name, sha256) {
    if (typeof name !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) return false;
    var prefix = "fw-" + sha256 + ".";
    if (name.indexOf(prefix) !== 0) return false;
    var ext = name.slice(prefix.length).toLowerCase();
    return (
      ext === "png" || ext === "jpg" || ext === "jpeg" ||
      ext === "pdf" || ext === "ai" || ext === "psd" ||
      ext === "tif" || ext === "tiff" || ext === "eps"
    );
  }

  function extractEffectivePpiPair(graphic) {
    try {
      var pair = graphic.effectivePpi;
      if (pair && pair.length === 2 && isFiniteNum(pair[0]) && isFiniteNum(pair[1]) && pair[0] > 0 && pair[1] > 0) {
        return [Math.round(pair[0] * 100) / 100, Math.round(pair[1] * 100) / 100];
      }
    } catch (_ePpi) {}
    return null;
  }

  function extractLinkXmpString(link, prop) {
    try {
      if (link && link.linkXmp && typeof link.linkXmp[prop] === "string") {
        var val = link.linkXmp[prop].replace(/^\s+|\s+$/g, "");
        if (val.length > 0) return val.slice(0, 512);
      }
    } catch (_eXmp) {}
    return null;
  }

  function handleIssueImages(params, heartbeatPath) {
    var docs = app.documents, apply = params.apply === true;
    if (docs.length !== 1 || getModalState() !== false || !isArray(params.items) ||
        !params.items.length || params.items.length > 4997 || (!apply && !params.expectedPath)) {
      throw new Error("image-scope-invalid");
    }
    var doc = findExactTargetDocument(docs, params.expectedNativeDocumentId, params.expectedPath, apply);
    if ((apply && doc.saved !== false) || (!apply && (!doc.saved || doc.modified))) throw new Error("image-document-state");
    var dir = new Folder(params.directory);
    if (!dir.exists || dir.alias || dir.name !== "Links" || dir.fsName !== params.directory) throw new Error("image-directory-invalid");
    var units = app.scriptPreferences.measurementUnit;
    var work = [], frames = [], used = {};
    function near(a, b) { return isFiniteNum(a) && isFiniteNum(b) && Math.abs(a - b) <= 0.25; }
    function relativeBounds(frame, page) {
      var b = roundBounds(frame.geometricBounds), p = roundBounds(page.bounds);
      if (!b || !p) throw new Error("image-bounds-unavailable");
      return [b[0]-p[0], b[1]-p[1], b[2]-p[0], b[3]-p[1]];
    }
    function aligned(frame, page, row) {
      var rect = relativeBounds(frame, page);
      for (var k = 0; k < 4; k++) if (!near(rect[k], row.rect[k])) return false;
      return true;
    }
    try {
      app.scriptPreferences.measurementUnit = MeasurementUnits.POINTS;
      var budget = { totalItems: 0 };
      var pages = readCollection(doc.pages, "image-page", budget);
      var groups = {};
      for (var i = 0; i < params.items.length; i++) {
        var row = params.items[i], page = pages[row.pageIndex];
        if (!page || !isSupportedImageFileName(row.name, row.sha256) ||
            (row.fit !== "cover" && row.fit !== "contain")) throw new Error("image-row-invalid");
        var file = new File(dir.fsName + "/" + row.name);
        if (!file.exists || file.alias || file.parent.fsName !== dir.fsName) throw new Error("image-file-unavailable");
        var key = "p" + row.pageIndex;
        if (!groups[key]) groups[key] = readCollection(page.rectangles, "image-rectangle", budget);
        var candidates = groups[key], target = null;
        for (var j = 0; j < candidates.length; j++) {
          var frame = candidates[j];
          if (!aligned(frame, page, row)) continue;
          if (apply && row.emptyGraphicRectangle === true) {
            if (row.originalName !== "empty-frame" || frame.graphics.length !== 0 ||
                frame.allPageItems.length !== 0 || frame.contentType !== ContentType.GRAPHIC_TYPE) continue;
          } else {
            if (frame.allGraphics.length !== 1) continue;
            var link = frame.allGraphics.item(0).itemLink;
            if (!link || !link.isValid || link.name !== (apply ? row.originalName : row.name)) continue;
          }
          if (target || frame.locked || !frame.visible || frame.nonprinting || !frame.itemLayer.visible ||
              frame.itemLayer.locked || frame.itemLayer.printable === false || frame.absoluteRotationAngle !== 0 ||
              frame.absoluteShearAngle !== 0 || frame.parentPage.id !== page.id) throw new Error("image-frame-unsafe");
          target = frame;
        }
        if (!target || used["f" + target.id]) throw new Error("image-frame-ambiguous");
        used["f" + target.id] = true;
        work.push({ frame: target, row: row, page: page, file: file });
      }
      for (var n = 0; n < work.length; n++) {
        var task = work[n], box = task.frame, item = task.row;
        if (docs.length !== 1 || getModalState() !== false || !doc.isValid ||
            String(doc.id) !== String(params.expectedNativeDocumentId) || !aligned(box, task.page, item)) {
          throw new Error("image-target-changed");
        }
        if (apply) {
          writeHeartbeat(heartbeatPath, "placing-image", { index: n });
          if (item.emptyGraphicRectangle === true) {
            if (box.allGraphics.length || box.allPageItems.length || box.contentType !== ContentType.GRAPHIC_TYPE)
              throw new Error("image-frame-occupied");
            box.place(task.file, false);
            if (box.allGraphics.length !== 1) throw new Error("image-place-failed");
          } else box.allGraphics.item(0).itemLink.relink(task.file);
          if (box.allGraphics.item(0).itemLink.status === LinkStatus.LINK_OUT_OF_DATE) box.allGraphics.item(0).itemLink.update();
          box.fit(item.fit === "cover" ? FitOptions.FILL_PROPORTIONALLY : FitOptions.PROPORTIONALLY);
          box.fit(FitOptions.CENTER_CONTENT);
        }
        var graphicObj = box.allGraphics.item(0), current = graphicObj.itemLink;
        if (!current.isValid || current.status !== LinkStatus.NORMAL || new File(current.filePath).fsName !== task.file.fsName ||
            !aligned(box, task.page, item) || graphicObj.absoluteRotationAngle !== 0 || graphicObj.absoluteShearAngle !== 0 ||
            graphicObj.absoluteHorizontalScale <= 0 || graphicObj.absoluteVerticalScale <= 0 ||
            !near(graphicObj.absoluteHorizontalScale, graphicObj.absoluteVerticalScale)) throw new Error("image-placement-changed");
        var b = relativeBounds(box, task.page), g = relativeBounds(graphicObj, task.page);
        var dx = g[3] - g[1] - (b[3] - b[1]), dy = g[2] - g[0] - (b[2] - b[0]);
        if (!near((b[0]+b[2])/2, (g[0]+g[2])/2) || !near((b[1]+b[3])/2, (g[1]+g[3])/2) ||
            (!near(dx,0) && !near(dy,0)) || (item.fit === "cover" ? dx < -0.25 || dy < -0.25 : dx > 0.25 || dy > 0.25)) {
          throw new Error("image-fit-mismatch");
        }
        var ppiPair = extractEffectivePpiPair(graphicObj);
        var minPpi = ppiPair ? Math.min(ppiPair[0], ppiPair[1]) : null;
        var cropBounds = {
          topPt: Math.round((g[0] - b[0]) * 1000) / 1000,
          leftPt: Math.round((g[1] - b[1]) * 1000) / 1000,
          bottomPt: Math.round((b[2] - g[2]) * 1000) / 1000,
          rightPt: Math.round((b[3] - g[3]) * 1000) / 1000
        };
        var captionText = extractLinkXmpString(current, "description");
        var creditText = extractLinkXmpString(current, "author");
        var frameResult = {
          frameRef: item.frameRef,
          sha256: item.sha256,
          pageIndex: item.pageIndex,
          bounds: b,
          graphic: g,
          cropBounds: cropBounds
        };
        if (minPpi !== null) frameResult.measuredEffectivePpi = minPpi;
        if (captionText !== null) frameResult.captionText = captionText;
        if (creditText !== null) frameResult.creditText = creditText;
        frames.push(frameResult);
      }
      if (!apply && doc.modified) throw new Error("image-inspection-mutated-document");
      return { ok: true, operation: "issue-images", documentId: numericId(doc.id), applied: apply, frames: frames };
    } finally {
      app.scriptPreferences.measurementUnit = units;
    }
  }

  function readUniformTracking(story) {
    try {
      var ranges = story.textStyleRanges;
      if (!ranges || !ranges.length || ranges.length > 4096) return null;
      var value = ranges[0].tracking;
      if (!isFiniteNum(value)) return null;
      for (var i = 1; i < ranges.length; i++) if (ranges[i].tracking !== value) return null;
      return value;
    } catch (_noTracking) { return null; }
  }

  // Runs only on the unsaved working copy. Never edit contents or a named style.
  function handleParagraphFlow(params) {
    var docs = app.documents, targets = params.targets;
    if (!targets || !targets.length || targets.length > 256 || docs.length !== 1 ||
        !isSafeInt(params.expectedNativeDocumentId)) throw new Error("flow-scope");
    var doc = findExactTargetDocument(docs, params.expectedNativeDocumentId, null, true);
    function guard() {
      if (!doc.isValid || doc.saved !== false || docs.length !== 1 || docs[0].id !== doc.id ||
          doc.id !== params.expectedNativeDocumentId || getModalState() !== false) throw new Error("flow-working-copy");
    }
    guard();
    var stories = readCollection(doc.stories, "story", {totalItems:0});
    var work = [], edits = [], balanced = 0, keeps = 0, count = 0, seen = {};
    for (var i=0;i<targets.length;i++) {
      var t=targets[i], s=null;
      for (var j=0;j<stories.length;j++) if (numericId(stories[j].id)===t.storyId) s=stories[j];
      if (!s || seen["s"+s.id] || !t.frameIds.length || s.textContainers.length!==t.frameIds.length ||
          s.paragraphs.length!==t.paragraphs || (count+=t.paragraphs)>20000) throw new Error("flow-identity");
      seen["s"+s.id]=true;
      for (var f=0;f<t.frameIds.length;f++) {
        var frame=s.textContainers[f];
        if (numericId(frame.id)!==t.frameIds[f] || frame.locked!==false || frame.itemLayer.locked!==false ||
            frame.itemLayer.visible!==true || frame.visible!==true) throw new Error("flow-frame");
      }
      work.push({story:s,target:t,text:String(s.contents),overflow:s.overflows});
    }
    function change(obj,key,value) {
      var previous=obj[key];
      if (typeof previous!==typeof value || previous===value) return false;
      edits.push({obj:obj,key:key,previous:previous});
      obj[key]=value;
      if (obj[key]!==value) throw new Error("flow-property-rejected");
      return true;
    }
    function restore() {
      guard();
      for (var r=edits.length-1;r>=0;r--) edits[r].obj[edits[r].key]=edits[r].previous;
      doc.recompose();
      guard();
      for (var c=0;c<edits.length;c++) {
        if (edits[c].obj[edits[c].key]!==edits[c].previous) throw new Error("flow-property-restore-failed");
      }
      for (var w=0;w<work.length;w++) if (String(work[w].story.contents)!==work[w].text ||
        work[w].story.overflows!==work[w].overflow) throw new Error("flow-restore");
    }
    try {
      for (var a=0;a<work.length;a++) {
        guard();
        var entry=work[a], story=entry.story;
        if (entry.overflow!==false) continue;
        var last=story.textContainers[story.textContainers.length-1].textFramePreferences;
        if (last.textColumnCount>1 && change(last,"verticalBalanceColumns",true)) balanced++;
        var headings={};
        for (var h=0;h<entry.target.headings.length;h++) headings["p"+entry.target.headings[h]]=true;
        for (var p=0;p<entry.target.paragraphs;p++) {
          var para=story.paragraphs.item(p);
          if (headings["p"+p]) {
            if (para.keepWithNext===0 && change(para,"keepWithNext",1)) keeps++;
          } else if (para.lines.length>=4 && para.keepAllLinesTogether===false) {
            var changedPara = false;
            if (para.keepLinesTogether===false && change(para,"keepLinesTogether",true)) changedPara = true;
            if (para.keepFirstLines<2 && change(para,"keepFirstLines",2)) changedPara = true;
            if (para.keepLastLines<2 && change(para,"keepLastLines",2)) changedPara = true;
            if (changedPara) keeps++;
          }
        }
      }
      doc.recompose();
      guard();
      for (var k=0;k<work.length;k++) if (String(work[k].story.contents)!==work[k].text ||
          work[k].story.overflows!==work[k].overflow) throw new Error("flow-rejected");
    } catch (failure) {
      restore();
      return {ok:true,operation:"paragraph-flow",documentId:String(doc.id),balanced:0,keeps:0,rolledBack:true};
    }
    return {ok:true,operation:"paragraph-flow",documentId:String(doc.id),balanced:balanced,keeps:keeps,rolledBack:false};
  }
  function handleBoundedTracking(params) {
    var docs = app.documents;
    var max = params.maximum;
    var targets = params.targets;
    var maxTargets = params.allowExtendedFit === true ? 64 : 8;
    if ((max !== 5 && max !== 10) || !targets || !isSafeInt(targets.length) ||
        targets.length < 1 || targets.length > maxTargets || getModalState() !== false ||
        !docs || docs.length !== 1 || !isSafeInt(params.expectedNativeDocumentId)) throw new Error("fit-scope-invalid");
    var doc = findExactTargetDocument(docs, params.expectedNativeDocumentId, null, true);
    var docId = numericId(doc.id);
    function guard() {
      if (docId !== String(params.expectedNativeDocumentId) || doc.saved !== false ||
          docs.length !== 1 || numericId(docs[0].id) !== docId || getModalState() !== false) {
        throw new Error("fit-working-copy-required");
      }
    }
    guard();
    var edits = [];
    var results = [];
    var stories = readCollection(doc.stories, "story", { totalItems: 0 });
    for (var i = 0; i < targets.length; i++) {
      var t = targets[i], story = null;
      for (var j = 0; j < stories.length; j++) {
        if (numericId(stories[j].id) === t.storyId) story = stories[j];
      }
      if (!story || !isSafeInt(t.position) || t.position < 1 || story.overflows !== true ||
          readUniformTracking(story) !== 0 || story.characters.length !== t.characters ||
          story.paragraphs.length !== t.paragraphs || !t.frameIds || !t.frameIds.length ||
          story.textContainers.length !== t.frameIds.length) throw new Error("fit-story-changed");
      for (var k = 0; k < t.frameIds.length; k++) {
        var frame = story.textContainers[k];
        if (numericId(frame.id) !== t.frameIds[k] || frame.locked !== false || frame.itemLayer.locked !== false ||
            frame.visible !== true || frame.itemLayer.visible !== true) throw new Error("fit-frame-locked-or-changed");
      }
      for (var d = 0; d < edits.length; d++) if (edits[d].id === t.storyId) throw new Error("fit-duplicate");
      edits.push({ id: t.storyId, story: story, position: t.position, original: String(story.contents) });
    }
    var touched = 0;
    try {
      for (var a = 0; a < edits.length; a++) {
        var edit = edits[a], value = 0;
        if (edit.story.overflows !== true) throw new Error("fit-reflow-changed");
        while (edit.story.overflows === true && value > -max) {
          guard();
          value -= 5;
          touched = a + 1;
          edit.story.texts[0].tracking = value;
          doc.recompose();
          guard();
          if (readUniformTracking(edit.story) !== value || String(edit.story.contents) !== edit.original) {
            throw new Error("fit-content-or-format-changed");
          }
        }
        if (edit.story.overflows !== false) throw new Error("fit-limit-reached");
        results.push({ position: edit.position, tracking: value, attempts: -value / 5 });
      }
      for (var b = 0; b < edits.length; b++) {
        if (edits[b].story.overflows !== false || String(edits[b].story.contents) !== edits[b].original) {
          throw new Error("fit-final-recompose-failed");
        }
      }
      return { ok: true, operation: "fit-overset-tracking", documentId: docId, changes: results };
    } catch (failure) {
      guard();
      for (var r = touched - 1; r >= 0; r--) edits[r].story.texts[0].tracking = 0;
      doc.recompose();
      guard();
      for (var v = 0; v < touched; v++) {
        if (readUniformTracking(edits[v].story) !== 0 || String(edits[v].story.contents) !== edits[v].original ||
            edits[v].story.overflows !== true) throw new Error("fit-restore-failed");
      }
      if (failure && failure.message === "fit-limit-reached") {
        return { ok:true, operation:"fit-limit-restored", documentId:docId,
          position:edits[touched - 1].position, maximum:max };
      }
      throw failure;
    }
  }

  function handleAdjustStoryFit(params) {
    var docs = app.documents;
    var targets = params && params.targets;
    if (!targets || !isArray(targets) || targets.length < 1 || targets.length > 64 ||
        getModalState() !== false || !docs || docs.length !== 1 || !isSafeInt(params.expectedNativeDocumentId)) {
      throw new Error("adjust-fit-scope-invalid");
    }
    var allowUnsaved = params.allowUnsaved !== false;
    var doc = findExactTargetDocument(docs, params.expectedNativeDocumentId, params.expectedPath || null, allowUnsaved);
    var docId = numericId(doc.id);
    if (doc.saved === true && !params.expectedPath) throw new Error("adjust-fit-working-copy-required");

    var maxTrackingReduction = isSafeInt(params.maxTrackingReduction) && params.maxTrackingReduction >= 0
      ? Math.min(params.maxTrackingReduction, 15) : 10;
    var maxLeadingReductionPt = typeof params.maxLeadingReductionPt === "number" && isFiniteNum(params.maxLeadingReductionPt) && params.maxLeadingReductionPt >= 0
      ? Math.min(params.maxLeadingReductionPt, 1.5) : 0;
    var maxFrameHeightIncreasePt = typeof params.maxFrameHeightIncreasePt === "number" && isFiniteNum(params.maxFrameHeightIncreasePt) && params.maxFrameHeightIncreasePt >= 0
      ? Math.min(params.maxFrameHeightIncreasePt, 18) : 0;

    var stories = readCollection(doc.stories, "story", { totalItems: 0 });
    var undoStack = [];
    var snapshots = [];
    var adjustments = [];
    var savedUnit = app.scriptPreferences.measurementUnit;

    function revertAll() {
      for (var r = undoStack.length - 1; r >= 0; r--) {
        var u = undoStack[r];
        if (u.kind === "tracking") u.target.texts[0].tracking = u.prev;
        else if (u.kind === "leading") u.target.leading = u.prev;
        else if (u.kind === "frameBounds") u.target.geometricBounds = u.prev;
      }
      doc.recompose();
    }

    try {
      app.scriptPreferences.measurementUnit = MeasurementUnits.POINTS;
      for (var i = 0; i < targets.length; i++) {
        var t = targets[i], story = null;
        for (var j = 0; j < stories.length; j++) {
          if (numericId(stories[j].id) === String(t.storyId)) { story = stories[j]; break; }
        }
        if (!story || !story.textContainers || !story.textContainers.length) throw new Error("adjust-fit-story-missing");
        var origText = String(story.contents);
        snapshots.push({ story: story, originalText: origText });
        if (story.overflows !== true) continue;

        var attempts = 0;
        var resolved = false;

        // 1. Bounded uniform tracking
        if (maxTrackingReduction > 0 && readUniformTracking(story) === 0) {
          var prevTrk = 0;
          for (var trk = -5; trk >= -maxTrackingReduction; trk -= 5) {
            attempts++;
            story.texts[0].tracking = trk;
            undoStack.push({ kind: "tracking", target: story, prev: prevTrk });
            prevTrk = trk;
            doc.recompose();
            if (String(story.contents) !== origText) throw new Error("adjust-fit-text-mutated");
            if (story.overflows === false) {
              adjustments.push({
                adjustmentId: "adj-" + i + "-trk",
                articlePosition: isSafeInt(t.position) ? t.position : (i + 1),
                strategy: "tracking",
                appliedValue: String(trk),
                attempts: attempts,
                oversetBefore: true,
                oversetAfter: false,
                rolledBack: false
              });
              resolved = true;
              break;
            }
          }
        }

        // 2. Bounded leading reduction (only if still overset and permitted)
        if (!resolved && maxLeadingReductionPt > 0 && story.paragraphs.length > 0) {
          var stepLead = 0.5;
          var steps = Math.floor(maxLeadingReductionPt / stepLead);
          for (var ls = 1; ls <= steps; ls++) {
            attempts++;
            var changedAny = false;
            for (var pi = 0; pi < story.paragraphs.length; pi++) {
              var para = story.paragraphs.item(pi);
              var curLead = safeNum(para.leading);
              var curPt = safeNum(para.pointSize);
              if (curLead !== null && curPt !== null && curLead - stepLead >= curPt) {
                undoStack.push({ kind: "leading", target: para, prev: para.leading });
                para.leading = curLead - stepLead;
                changedAny = true;
              }
            }
            if (!changedAny) break;
            doc.recompose();
            if (String(story.contents) !== origText) throw new Error("adjust-fit-text-mutated");
            if (story.overflows === false) {
              adjustments.push({
                adjustmentId: "adj-" + i + "-lead",
                articlePosition: isSafeInt(t.position) ? t.position : (i + 1),
                strategy: "leading",
                appliedValue: "-" + (ls * stepLead) + "pt",
                attempts: attempts,
                oversetBefore: true,
                oversetAfter: false,
                rolledBack: false
              });
              resolved = true;
              break;
            }
          }
        }

        // 3. Bounded last-frame height extension within page bottom bound
        if (!resolved && maxFrameHeightIncreasePt > 0) {
          var lastFrame = story.textContainers[story.textContainers.length - 1];
          var lastPage = null;
          try { lastPage = lastFrame.parentPage; } catch (_eP) {}
          var fb = roundBounds(lastFrame.geometricBounds);
          var pb = lastPage ? roundBounds(lastPage.bounds) : null;
          if (fb && pb && lastFrame.locked === false) {
            var availBottom = pb[2] - fb[2];
            var delta = Math.min(maxFrameHeightIncreasePt, Math.max(0, availBottom - 6));
            if (delta >= 1) {
              attempts++;
              undoStack.push({ kind: "frameBounds", target: lastFrame, prev: lastFrame.geometricBounds });
              lastFrame.geometricBounds = [fb[0], fb[1], fb[2] + delta, fb[3]];
              doc.recompose();
              if (String(story.contents) !== origText) throw new Error("adjust-fit-text-mutated");
              if (story.overflows === false) {
                adjustments.push({
                  adjustmentId: "adj-" + i + "-frm",
                  articlePosition: isSafeInt(t.position) ? t.position : (i + 1),
                  strategy: "frame-continuation",
                  appliedValue: "+" + Math.round(delta * 100) / 100 + "pt",
                  attempts: attempts,
                  oversetBefore: true,
                  oversetAfter: false,
                  rolledBack: false
                });
                resolved = true;
              }
            }
          }
        }

        if (!resolved && story.overflows === true) {
          throw new Error("adjust-fit-limit-reached:" + (t.position || (i + 1)));
        }
      }

      for (var si = 0; si < snapshots.length; si++) {
        if (String(snapshots[si].story.contents) !== snapshots[si].originalText) {
          throw new Error("adjust-fit-text-mutated");
        }
      }
      return {
        ok: true,
        operation: "adjust-story-fit",
        capturedAt: isoNow(),
        documentId: docId,
        rolledBack: false,
        adjustments: adjustments
      };
    } catch (err) {
      revertAll();
      return {
        ok: true,
        operation: "adjust-story-fit",
        capturedAt: isoNow(),
        documentId: docId,
        rolledBack: true,
        rollbackReason: err && err.message ? String(err.message) : String(err),
        adjustments: []
      };
    } finally {
      try {
        app.scriptPreferences.measurementUnit = savedUnit;
      } catch (_eUnitRestore) {}
    }
  }

    // Compare every external target after save, including inherited template links.
  function measureLinkRoots(checkedLinks, documentPath) {
      var roots = { inside: 0, outside: 0, unresolved: 0 };
      var expectedLinks = checkedLinks.length && new Folder(new File(documentPath).parent.fsName + "/Links");
      for (var ri = 0; ri < checkedLinks.length; ri++) {
        try {
          var targetLink = checkedLinks[ri];
          if (targetLink.status === LinkStatus.LINK_EMBEDDED) continue;
          if (!targetLink.filePath) { roots.unresolved++; continue; }
          var targetFile = new File(targetLink.filePath);
          if (!targetFile.exists || targetFile.alias || targetFile.parent.alias || expectedLinks.alias) roots.unresolved++;
          else if (targetFile.parent.fsName !== expectedLinks.fsName) roots.outside++;
          else roots.inside++;
        } catch (_rootUnavailable) { roots.unresolved++; }
      }
      return roots;
  }

  // Preserve the document warning. A range is evidence of use, never a substitution grant.
  function measureFontUse(stories, fonts, installed, documentPath, budget) {
    var wanted = {}, count = 0;
    for (var i = 0; i < fonts.length; i++) {
      var row = fonts[i];
      if (row.status === "installed" || !row.postScriptName) continue;
      var key = "$" + row.postScriptName;
      if (wanted[key]) return;
      wanted[key] = { installed: 0, documentLocal: 0, unavailable: 0 };
      count++;
    }
    if (!count) return;
    try {
      var local = documentPath ? new Folder(new File(documentPath).parent.fsName + "/Document fonts") : null;
      for (var j = 0; j < stories.length; j++) {
        var ranges = readCollection(stories[j].textStyleRanges, "font-range", budget);
        for (var k = 0; k < ranges.length; k++) {
          var font = ranges[k].appliedFont;
          if (!font || !font.postScriptName) return;
          var usage = wanted["$" + font.postScriptName];
          if (!usage) continue;
          if (font.status !== installed) { usage.unavailable++; continue; }
          usage.installed++;
          if (local && font.location) {
            var file = new File(font.location);
            if (file.exists && !file.alias && !file.parent.alias && file.parent.fsName === local.fsName) usage.documentLocal++;
          }
        }
      }
      for (var n = 0; n < fonts.length; n++) {
        var record = fonts[n];
        if (record.status !== "installed" && record.postScriptName) record.rangeUse = wanted["$" + record.postScriptName];
      }
    } catch (_unknownFontUse) {}
  }

  function classifyDocumentFontStatus(fntStatus, installedStatus) {
    if (fntStatus === installedStatus) return "installed";
    try {
      if (typeof FontStatus !== "undefined" && typeof FontStatus.SUBSTITUTED !== "undefined" && fntStatus === FontStatus.SUBSTITUTED) {
        return "substituted";
      }
    } catch (_eSub) {}
    if (fntStatus === 1718842210) return "substituted";
    if (typeof fntStatus === "undefined" || fntStatus === null) return "unknown";
    return "missing";
  }

  function reconcileDocumentAndCharacterRangeFonts(stories, fonts, installedStatus, budget) {
    var byKey = {};
    var order = [];

    function upsertEntry(fontObj, inDocList, inCharRange, storyId) {
      var fullName = null;
      var family = null;
      var style = null;
      var statusVal = null;
      try { fullName = boundedTextSafe(fontObj.name || fontObj.postScriptName || fontObj.fontFamily, 256); } catch (_eN) {}
      try { family = boundedTextSafe(fontObj.fontFamily, 160); } catch (_eF) {}
      try { style = boundedTextSafe(fontObj.fontStyleName, 80); } catch (_eS) {}
      try { statusVal = fontObj.status; } catch (_eSt) {}
      if (!fullName) fullName = family || "unknown-font";
      if (!family) family = fullName.split("\t")[0] || fullName;
      var key = "$" + fullName;
      if (!Object.prototype.hasOwnProperty.call(byKey, key)) {
        var entry = {
          fontFamily: family,
          fullName: fullName,
          inDocumentFontList: false,
          inCharacterRangeFonts: false,
          documentStatus: classifyDocumentFontStatus(statusVal, installedStatus),
          reconciliationStatus: "unknown",
          affectedStoryIds: [],
          _storySeen: {}
        };
        if (style) entry.fontStyle = style;
        byKey[key] = entry;
        order.push(entry);
      }
      var rec = byKey[key];
      if (inDocList) {
        rec.inDocumentFontList = true;
        rec.documentStatus = classifyDocumentFontStatus(statusVal, installedStatus);
      }
      if (inCharRange) rec.inCharacterRangeFonts = true;
      if (storyId && !Object.prototype.hasOwnProperty.call(rec._storySeen, storyId) && rec.affectedStoryIds.length < 256) {
        rec._storySeen[storyId] = true;
        rec.affectedStoryIds.push(storyId);
      }
    }

    for (var fi = 0; fi < fonts.length; fi++) {
      upsertEntry(fonts[fi], true, false, null);
    }

    try {
      for (var si = 0; si < stories.length; si++) {
        var st = stories[si];
        var sid = numericId(st && st.id);
        var ranges = readCollection(st.textStyleRanges, "reconcile-font-range", budget);
        for (var ri = 0; ri < ranges.length; ri++) {
          var rf = null;
          try { rf = ranges[ri].appliedFont; } catch (_eRf) {}
          if (rf && typeof rf === "object") {
            upsertEntry(rf, false, true, sid);
          }
        }
      }
    } catch (_eRangeScan) {}

    var out = [];
    for (var i = 0; i < order.length && i < 512; i++) {
      var item = order[i];
      if (!item.inDocumentFontList && item.inCharacterRangeFonts) {
        item.reconciliationStatus = "character-range-mismatch";
      } else if (item.inDocumentFontList && !item.inCharacterRangeFonts) {
        item.reconciliationStatus = "document-list-only";
      } else if (item.documentStatus === "missing" || item.documentStatus === "substituted") {
        item.reconciliationStatus = "missing-from-system";
      } else if (item.documentStatus === "installed") {
        item.reconciliationStatus = "verified-installed";
      } else {
        item.reconciliationStatus = "unknown";
      }
      delete item._storySeen;
      out.push(item);
    }
    return out;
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

    var recomposed = false;
    if (allowUnsaved && params.recomposeBeforeSave === true) {
      if (doc.saved === true || typeof doc.recompose !== "function") throw new Error("working-copy-recomposition-unavailable");
      doc.recompose();
      if (numericId(doc.id) !== id || docs.length !== 1 || getModalState() !== false) {
        throw new Error("document-changed-during-recomposition");
      }
      recomposed = true;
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
        index: pgi,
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
        lineCount: (function () {
          try { return safeLength(frame.lines); } catch (_noLines) { return null; }
        }()),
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
          throw new Error("story-content-unreadable");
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
        uniformTracking: readUniformTracking(story),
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

    measureFontUse(stories, fontRecords, installedStatus, paths.fullName, budget);
    var fontReconciliation = reconcileDocumentAndCharacterRangeFonts(stories, fonts, installedStatus, budget);
    var rasterEvidence = null;
    try {
      var graphics = readCollection(doc.allGraphics, "placed-graphic", budget);
      var measuredGraphics = [];
      for (var gi = 0; gi < graphics.length; gi++) {
        var graphic = graphics[gi];
        var effective = null;
        var graphicPage = null;
        var graphicBounds = null;
        try {
          var pair = graphic.effectivePpi;
          if (pair && pair.length === 2 && typeof pair[0] === "number" && typeof pair[1] === "number" &&
              isFinite(pair[0]) && isFinite(pair[1]) && pair[0] > 0 && pair[1] > 0) {
            effective = [pair[0], pair[1]];
          }
        } catch (_nonRaster) {}
        try { graphicPage = refId(graphic.parent.parentPage); } catch (_unpagedGraphic) {}
        try { graphicBounds = roundBounds(graphic.geometricBounds); } catch (_noGraphicBounds) {}
        measuredGraphics.push({ pageId: graphicPage, effectivePpi: effective, bounds: graphicBounds });
      }
      rasterEvidence = measuredGraphics;
    } catch (_graphicsUnavailable) { rasterEvidence = null; }
    var checkedLinks = readCollection(doc.links, "link", budget);
    var linkSummary = { total: checkedLinks.length, normal: 0, embedded: 0, missing: 0, modified: 0, unknown: 0 };
    if (doc.saved && paths.fullName) linkSummary.roots = measureLinkRoots(checkedLinks, paths.fullName);
    for (var li = 0; li < checkedLinks.length; li++) {
      try {
        var linkState = checkedLinks[li].status;
        if (typeof linkState === "undefined" || linkState === null) linkSummary.unknown++;
        else if (linkState === LinkStatus.NORMAL) linkSummary.normal++;
        else if (linkState === LinkStatus.LINK_EMBEDDED) linkSummary.embedded++;
        else if (linkState === LinkStatus.LINK_MISSING) linkSummary.missing++;
        else if (linkState === LinkStatus.LINK_OUT_OF_DATE) linkSummary.modified++;
        else linkSummary.unknown++;
      } catch (_linkFailure) { linkSummary.unknown++; }
    }
    var result = {
      ok: true,
      operation: "inspect-composed-document",
      linkSummary: linkSummary,
      graphicMeasurements: rasterEvidence,
      recomposed: recomposed,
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
      fontReconciliation: fontReconciliation,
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

  function evaluateStoryActiveVisibleCheck(doc, targetStoryId) {
    var story = null;
    var numericStoryId = Number(targetStoryId);
    try {
      if (isSafeInt(numericStoryId)) story = doc.stories.itemByID(numericStoryId);
    } catch (_eById) {}
    if (!story || !story.isValid) {
      for (var s = 0; s < doc.stories.length; s++) {
        var candidate = doc.stories.item(s);
        if (String(numericId(candidate && candidate.id)) === String(targetStoryId) || String(candidate.id) === String(targetStoryId)) {
          story = candidate;
          break;
        }
      }
    }
    if (!story || !story.isValid) {
      return {
        story: null,
        check: {
          storyId: String(targetStoryId),
          isActiveVisible: false,
          storyContext: "unknown",
          visibleFrameCount: 0,
          frameIds: [],
          checkStatus: "rejected-missing"
        }
      };
    }
    var containers = story.textContainers;
    var len = containers ? containers.length : 0;
    if (len === 0) {
      return {
        story: story,
        check: {
          storyId: numericId(story.id) || String(targetStoryId),
          isActiveVisible: false,
          storyContext: "orphan",
          visibleFrameCount: 0,
          frameIds: [],
          checkStatus: "rejected-orphan"
        }
      };
    }
    var frameIds = [];
    var docSpreadFrames = 0;
    var visibleDocSpreadFrames = 0;
    var masterOnlyFrames = 0;
    for (var i = 0; i < len; i++) {
      var tf = containers[i];
      var fid = numericId(tf && tf.id);
      if (fid) frameIds.push(fid);
      var parentSpread = null;
      var parentPage = null;
      try { parentPage = tf.parentPage; } catch (_ePp) {}
      try { parentSpread = parentPage ? parentPage.parent : tf.parent; } catch (_ePs) {}
      var isMaster = false;
      try {
        if (parentSpread && parentSpread.constructor && parentSpread.constructor.name === "MasterSpread") isMaster = true;
      } catch (_eMs) {}
      if (isMaster || !parentPage || isNothing(parentPage)) {
        masterOnlyFrames++;
        continue;
      }
      docSpreadFrames++;
      var isVisible = tf.visible !== false;
      try {
        if (tf.itemLayer && tf.itemLayer.visible === false) isVisible = false;
      } catch (_eLy) {}
      if (isVisible) visibleDocSpreadFrames++;
    }
    var sid = numericId(story.id) || String(targetStoryId);
    if (visibleDocSpreadFrames > 0) {
      return {
        story: story,
        check: {
          storyId: sid,
          isActiveVisible: true,
          storyContext: "document-active",
          visibleFrameCount: visibleDocSpreadFrames,
          frameIds: frameIds,
          checkStatus: "verified-active"
        }
      };
    }
    if (docSpreadFrames === 0 && masterOnlyFrames > 0) {
      return {
        story: story,
        check: {
          storyId: sid,
          isActiveVisible: false,
          storyContext: "master-spread-only",
          visibleFrameCount: 0,
          frameIds: frameIds,
          checkStatus: "rejected-master-only"
        }
      };
    }
    return {
      story: story,
      check: {
        storyId: sid,
        isActiveVisible: false,
        storyContext: "hidden-only",
        visibleFrameCount: 0,
        frameIds: frameIds,
        checkStatus: "rejected-hidden"
      }
    };
  }

  function resolveParagraphStyleByName(doc, styleName) {
    if (!styleName || typeof styleName !== "string") return null;
    var candidates = [styleName];
    if (styleName.indexOf("ParagraphStyle/") === 0) {
      candidates.push(styleName.slice("ParagraphStyle/".length));
    }
    for (var i = 0; i < candidates.length; i++) {
      try {
        var st = doc.paragraphStyles.itemByName(candidates[i]);
        if (st && st.isValid) return st;
      } catch (_ePs) {}
    }
    return null;
  }

  function resolveCharacterStyleByName(doc, styleName) {
    if (!styleName || typeof styleName !== "string") return null;
    var candidates = [styleName];
    if (styleName.indexOf("CharacterStyle/") === 0) {
      candidates.push(styleName.slice("CharacterStyle/".length));
    }
    for (var i = 0; i < candidates.length; i++) {
      try {
        var st = doc.characterStyles.itemByName(candidates[i]);
        if (st && st.isValid) return st;
      } catch (_eCs) {}
    }
    return null;
  }

  function handleExportIdmlFromIndd(params, heartbeatPath) {
    if (!params || typeof params !== "object") throw new Error("missing-export-idml-params");
    if (getModalState() !== false) throw new Error("host-in-modal-state");
    var docs = app && app.documents;
    if (!docs || docs.length !== 0) throw new Error("all-documents-must-be-closed");

    var sourceInddPath = params.sourceInddPath;
    var expectedOutputDir = params.expectedOutputDir || params.allowedFolder;
    var destinationIdmlPath = params.destinationIdmlPath;
    if (!sourceInddPath || !expectedOutputDir || !destinationIdmlPath) {
      throw new Error("missing-export-idml-paths");
    }
    if (!isWithinFolder(destinationIdmlPath, expectedOutputDir) || !/\.idml$/i.test(destinationIdmlPath)) {
      throw new Error("export-idml-destination-invalid");
    }
    if (params.allowedSourceDir && !isWithinFolder(sourceInddPath, params.allowedSourceDir)) {
      throw new Error("export-idml-source-outside-allowed-dir");
    }
    var srcFile = new File(sourceInddPath);
    if (!srcFile.exists) throw new Error("source-indd-not-found:" + sourceInddPath);
    var outFile = new File(destinationIdmlPath);
    if (outFile.exists) throw new Error("destination-idml-already-exists");

    writeHeartbeat(heartbeatPath, "opening-indd-for-idml-export", { sourceInddPath: sourceInddPath });
    var doc = null;
    try {
      doc = app.open(srcFile, false);
      if (!doc || !doc.isValid || (doc.saved !== true && doc.converted !== true)) {
        throw new Error("opened-indd-invalid-or-unsaved");
      }
      var id = numericId(doc.id);
      var pageCount = doc.pages ? doc.pages.length : 0;
      var spreadCount = doc.spreads ? doc.spreads.length : 0;
      var storyCount = doc.stories ? doc.stories.length : 0;
      var missingFonts = [];
      var installedStatus = (typeof FontStatus !== "undefined" && FontStatus.INSTALLED) ? FontStatus.INSTALLED : 1718841198;
      try {
        for (var fi = 0; fi < doc.fonts.length; fi++) {
          var fnt = doc.fonts.item(fi);
          if (fnt.status !== installedStatus) {
            var missingFontName = boundedText(fnt.name);
            if (missingFontName) missingFonts.push(missingFontName);
          }
        }
      } catch (_eFnt) {}
      var linkCount = doc.links ? doc.links.length : 0;
      var missingLinks = 0;
      try {
        for (var li = 0; li < doc.links.length; li++) {
          if (doc.links.item(li).status === LinkStatus.LINK_MISSING) missingLinks++;
        }
      } catch (_eLnk) {}

      writeHeartbeat(heartbeatPath, "exporting-idml-from-indd", { destinationIdmlPath: destinationIdmlPath });
      var idmlFormat = (typeof ExportFormat !== "undefined" && ExportFormat.INDESIGN_MARKUP) ? ExportFormat.INDESIGN_MARKUP : 1768189292;
      doc.exportFile(idmlFormat, outFile, false);
      if (!outFile.exists) throw new Error("idml-export-file-not-created");

      return {
        ok: true,
        operation: "export-idml-from-indd",
        capturedAt: isoNow(),
        documentId: id,
        sourcePath: sourceInddPath,
        exportedIdmlPath: fsPathOf(outFile) || destinationIdmlPath,
        pageCount: pageCount,
        spreadCount: spreadCount,
        storyCount: storyCount,
        missingFonts: missingFonts,
        linkSummary: { total: linkCount, missing: missingLinks }
      };
    } finally {
      if (doc && doc.isValid) {
        try {
          var saveNo = (typeof SaveOptions !== "undefined" && SaveOptions.NO) ? SaveOptions.NO : 1852776494;
          doc.close(saveNo);
        } catch (_eClose) {}
      }
    }
  }

  function extendStoryWithContinuationPage(doc, story, maxNewPages) {
    var createdPages = 0;
    var createdFrames = 0;
    var units = app.scriptPreferences.measurementUnit;
    try {
      app.scriptPreferences.measurementUnit = MeasurementUnits.POINTS;
      while (story.overflows === true && createdPages < maxNewPages) {
        var containers = story.textContainers;
        if (!containers || containers.length === 0) break;
        var lastFrame = containers[containers.length - 1];
        var lastPage = null;
        try { lastPage = lastFrame.parentPage; } catch (_eLp) {}
        if (!lastPage || isNothing(lastPage)) break;

        var frameBounds = roundBounds(lastFrame.geometricBounds);
        var lastPageBounds = roundBounds(lastPage.bounds);
        if (!frameBounds || !lastPageBounds) break;
        var relTop = frameBounds[0] - lastPageBounds[0];
        var relLeft = frameBounds[1] - lastPageBounds[1];
        var relBottom = frameBounds[2] - lastPageBounds[0];
        var relRight = frameBounds[3] - lastPageBounds[1];

        var newPage = doc.pages.add(LocationOptions.AFTER, lastPage);
        createdPages++;
        try {
          if (lastPage.appliedMaster && !isNothing(lastPage.appliedMaster)) {
            newPage.appliedMaster = lastPage.appliedMaster;
          }
        } catch (_eAm) {}
        var newPageBounds = roundBounds(newPage.bounds);
        if (!newPageBounds) break;
        var newFrame = newPage.textFrames.add({
          geometricBounds: [
            newPageBounds[0] + relTop,
            newPageBounds[1] + relLeft,
            newPageBounds[0] + relBottom,
            newPageBounds[1] + relRight
          ]
        });
        createdFrames++;
        try {
          if (lastFrame.textFramePreferences && newFrame.textFramePreferences) {
            newFrame.textFramePreferences.textColumnCount = lastFrame.textFramePreferences.textColumnCount;
            newFrame.textFramePreferences.textColumnGutter = lastFrame.textFramePreferences.textColumnGutter;
          }
        } catch (_ePref) {}
        lastFrame.nextTextFrame = newFrame;
        doc.recompose();
      }
    } finally {
      app.scriptPreferences.measurementUnit = units;
    }
    return { createdPages: createdPages, createdFrames: createdFrames };
  }

  function applyParagraphStyleMapping(doc, para, block, pMap) {
    var mappedName = block.styleName || (block.styleRole && pMap ? pMap[block.styleRole] : null);
    if (!mappedName) return;
    var pStyle = resolveParagraphStyleByName(doc, mappedName);
    if (pStyle) para.appliedParagraphStyle = pStyle;
  }

  function applyInlineRunStyles(doc, para, inlineRuns, cMap) {
    if (!isArray(inlineRuns) || inlineRuns.length === 0) return;
    var cursor = 0;
    var totalChars = para.characters.length;
    for (var ri = 0; ri < inlineRuns.length; ri++) {
      var run = inlineRuns[ri];
      var rText = typeof run.text === "string" ? run.text : "";
      var rLen = rText.length;
      if (rLen <= 0) continue;
      var startIdx = cursor;
      var endIdx = cursor + rLen - 1;
      cursor += rLen;
      if (startIdx >= totalChars || endIdx >= totalChars) break;
      var charStyleName = run.styleName || (run.role && cMap ? cMap[run.role] : null);
      if (charStyleName) {
        var cStyle = resolveCharacterStyleByName(doc, charStyleName);
        if (cStyle) {
          try {
            para.characters.itemByRange(startIdx, endIdx).appliedCharacterStyle = cStyle;
          } catch (_eCsRange) {}
        }
      }
    }
  }

  function handleComposeMultiArticle(params, heartbeatPath) {
    if (!params || typeof params !== "object") throw new Error("missing-compose-multi-article-params");
    if (getModalState() !== false) throw new Error("host-in-modal-state");
    var docs = app && app.documents;
    if (!docs || docs.length !== 1) throw new Error("document-count-must-equal-one");

    var allowUnsaved = params.allowUnsaved !== false;
    var doc = findExactTargetDocument(docs, params.expectedNativeDocumentId, params.expectedPath || null, allowUnsaved);
    var articles = params.articles;
    if (!isArray(articles) || articles.length === 0 || articles.length > 200) {
      throw new Error("compose-multi-article-invalid-articles");
    }

    // Pass 1: Self="uc29" Active/Visible Story Check for ALL articles before mutating
    var resolvedTargets = [];
    var storyChecks = [];
    for (var ai = 0; ai < articles.length; ai++) {
      var art = articles[ai];
      if (!art || !art.targetStoryId || !isArray(art.blocks) || art.blocks.length === 0) {
        throw new Error("compose-article-entry-invalid:" + ai);
      }
      var evalRes = evaluateStoryActiveVisibleCheck(doc, art.targetStoryId);
      storyChecks.push(evalRes.check);
      if (!evalRes.story || evalRes.check.checkStatus !== "verified-active") {
        throw new Error("target-story-not-active-visible:" + art.targetStoryId + ":" + evalRes.check.checkStatus);
      }
      resolvedTargets.push({ article: art, story: evalRes.story });
    }

    var allowContinuation = params.allowContinuationPages !== false;
    var maxCont = isSafeInt(params.maxContinuationPages) && params.maxContinuationPages >= 0
      ? Math.min(params.maxContinuationPages, 16)
      : 8;

    var createdPageCount = 0;
    var createdFrameCount = 0;
    var composedArticles = [];
    var oversetStoryIds = [];

    withLiteralText(doc, function () {
      for (var ti = 0; ti < resolvedTargets.length; ti++) {
        var entry = resolvedTargets[ti];
        var art = entry.article;
        var story = entry.story;
        writeHeartbeat(heartbeatPath, "composing-article", { articleId: art.articleId, storyId: art.targetStoryId });
        story.contents = "";

        var pendingStyles = [];
        var expectedParaIndex = 0;
        for (var bi = 0; bi < art.blocks.length; bi++) {
          var block = art.blocks[bi];
          if (block.kind === "table" && isArray(block.rows) && block.rows.length > 0) {
            if (bi > 0) story.insertionPoints.item(-1).contents = "\r";
            var colCount = isArray(block.rows[0]) ? block.rows[0].length : 0;
            if (colCount > 0) {
              var tbl = story.insertionPoints.item(-1).tables.add({
                bodyRowCount: block.rows.length,
                columnCount: colCount
              });
              for (var rr = 0; rr < block.rows.length; rr++) {
                var rowCells = block.rows[rr];
                for (var cc = 0; cc < colCount; cc++) {
                  tbl.rows.item(rr).cells.item(cc).contents = String((rowCells && rowCells[cc]) || "");
                }
              }
              expectedParaIndex += 1;
            }
            continue;
          }

          var rawText = typeof block.text === "string" ? block.text.replace(/\r\n?|\n/g, "\u2028") : "";
          story.insertionPoints.item(-1).contents = bi > 0 ? ("\r" + rawText) : rawText;
          if (isArray(block.footnotes) && block.footnotes.length > 0) {
            for (var fni = 0; fni < block.footnotes.length; fni++) {
              var fnSpec = block.footnotes[fni];
              var fn = story.insertionPoints.item(-1).footnotes.add();
              fn.texts.item(0).contents = String((fnSpec && fnSpec.text) || "");
            }
          }
          pendingStyles.push({ paraIndex: expectedParaIndex, block: block });
          expectedParaIndex += 1;
        }

        // Apply paragraph & inline styles by exact paragraph index so empty spacer
        // paragraphs (e.g. [prose, "", prose]) never clobber the preceding paragraph.
        for (var psi = 0; psi < pendingStyles.length; psi++) {
          var pending = pendingStyles[psi];
          if (pending.paraIndex < story.paragraphs.length) {
            var targetPara = story.paragraphs.item(pending.paraIndex);
            applyParagraphStyleMapping(doc, targetPara, pending.block, art.paragraphStyleMap || null);
            applyInlineRunStyles(doc, targetPara, pending.block.inlineRuns, art.characterStyleMap || null);
          }
        }

        doc.recompose();
        if (story.overflows === true && allowContinuation && maxCont > 0) {
          var cont = extendStoryWithContinuationPage(doc, story, maxCont);
          createdPageCount += cont.createdPages;
          createdFrameCount += cont.createdFrames;
        }
        var sid = numericId(story.id);
        var isOver = Boolean(story.overflows === true);
        if (isOver && sid) oversetStoryIds.push(sid);
        composedArticles.push({
          articleId: String(art.articleId || ""),
          storyId: sid,
          placedBlockCount: art.blocks.length,
          paragraphCount: story.paragraphs.length,
          characterCount: story.characters.length,
          overflows: isOver
        });
      }
    });

    return {
      ok: true,
      operation: "compose-multi-article",
      capturedAt: isoNow(),
      documentId: numericId(doc.id),
      storyChecks: storyChecks,
      composedArticles: composedArticles,
      pageCount: doc.pages ? doc.pages.length : 0,
      spreadCount: doc.spreads ? doc.spreads.length : 0,
      createdPageCount: createdPageCount,
      createdFrameCount: createdFrameCount,
      oversetStoryIds: oversetStoryIds
    };
  }

  function handleUpdateTocAndFolios(params, heartbeatPath) {
    if (!params || typeof params !== "object") throw new Error("missing-toc-params");
    if (getModalState() !== false) throw new Error("host-in-modal-state");
    var docs = app && app.documents;
    if (!docs || docs.length !== 1) throw new Error("document-count-must-equal-one");

    var allowUnsaved = params.allowUnsaved !== false;
    var doc = findExactTargetDocument(docs, params.expectedNativeDocumentId, params.expectedPath || null, allowUnsaved);
    var maxIterations = isSafeInt(params.maxIterations) && params.maxIterations >= 1
      ? Math.min(params.maxIterations, 5)
      : 3;

    var tocStyle = null;
    if (params.tocStyleName && typeof params.tocStyleName === "string") {
      try {
        var candidateToc = doc.tocStyles.itemByName(params.tocStyleName);
        if (candidateToc && candidateToc.isValid) tocStyle = candidateToc;
      } catch (_eTocStyle) {}
    }

    var tocStory = null;
    if (params.tocStoryId) {
      tocStory = evaluateStoryActiveVisibleCheck(doc, params.tocStoryId).story;
    }

    var expectedEntries = isArray(params.expectedEntries) ? params.expectedEntries : [];
    var prevSignature = null;
    var converged = false;
    var iterations = 0;
    var pagesOut = [];
    var tocEntries = [];
    var mismatchedFolios = [];
    var blankUnexpectedPages = [];

    for (var iter = 1; iter <= maxIterations; iter++) {
      iterations = iter;
      writeHeartbeat(heartbeatPath, "updating-toc-and-folios", { iteration: iter });
      if (tocStyle && typeof doc.createTOC === "function") {
        try { doc.createTOC(tocStyle, true); } catch (_eCreateToc) {}
      }
      try {
        if (doc.crossReferenceSources && doc.crossReferenceSources.length > 0) {
          doc.crossReferenceSources.everyItem().update();
        }
      } catch (_eXref) {}
      doc.recompose();

      pagesOut = [];
      blankUnexpectedPages = [];
      var pageSigParts = [];
      var pageLabelMap = {};
      for (var pi = 0; pi < doc.pages.length; pi++) {
        var pg = doc.pages.item(pi);
        var pLabel = boundedText(pg.name) || String(pi + 1);
        var itemCount = pg.allPageItems ? pg.allPageItems.length : 0;
        pagesOut.push({
          pageIndex: pi,
          pageNumber: pi + 1,
          pageLabel: pLabel,
          itemCount: itemCount
        });
        pageSigParts.push(pLabel + ":" + itemCount);
        pageLabelMap[pLabel] = pi + 1;
        if (itemCount === 0) blankUnexpectedPages.push(pi + 1);
      }

      tocEntries = [];
      if (tocStory && tocStory.isValid && tocStory.paragraphs) {
        for (var tpi = 0; tpi < tocStory.paragraphs.length; tpi++) {
          var line = String(tocStory.paragraphs.item(tpi).contents || "").replace(/[\r\n]+$/g, "");
          if (line.length > 0) tocEntries.push(boundedTextSafe(line, 256));
        }
      }

      mismatchedFolios = [];
      for (var ei = 0; ei < expectedEntries.length; ei++) {
        var exp = expectedEntries[ei];
        if (!exp || typeof exp.label !== "string") continue;
        var expPage = exp.expectedPage ? String(exp.expectedPage) : null;
        var actualFound = null;
        if (exp.pageIndex !== undefined && isSafeInt(exp.pageIndex) && pagesOut[exp.pageIndex]) {
          actualFound = pagesOut[exp.pageIndex].pageLabel;
        } else if (tocEntries.length > 0) {
          for (var tei = 0; tei < tocEntries.length; tei++) {
            var tocLine = tocEntries[tei];
            if (tocLine === exp.label || tocLine.indexOf(exp.label + "\t") === 0 || tocLine.indexOf(exp.label + " ") === 0) {
              var tabIdx = tocLine.lastIndexOf("\t");
              var tail = tabIdx >= 0 ? tocLine.slice(tabIdx + 1) : tocLine.slice(exp.label.length);
              var trimmedTail = tail.replace(/^\s+|\s+$/g, "");
              if (trimmedTail.length > 0) actualFound = trimmedTail;
              break;
            }
          }
        } else if (expPage && Object.prototype.hasOwnProperty.call(pageLabelMap, expPage)) {
          actualFound = expPage;
        }
        if (expPage && actualFound !== expPage) {
          mismatchedFolios.push({
            label: boundedTextSafe(exp.label, 160) || "entry",
            expectedPage: boundedTextSafe(expPage, 64) || "",
            actualPage: actualFound
          });
        }
      }

      var currSignature = pageSigParts.join("|") + "::" + tocEntries.join("|");
      if (iter > 1 && currSignature === prevSignature && mismatchedFolios.length === 0) {
        converged = true;
        break;
      }
      if (iter === 1 && !tocStyle && mismatchedFolios.length === 0 && maxIterations === 1) {
        converged = true;
        break;
      }
      prevSignature = currSignature;
    }

    return {
      ok: true,
      operation: "update-toc-and-folios",
      capturedAt: isoNow(),
      documentId: numericId(doc.id),
      converged: converged,
      iterations: iterations,
      maxIterations: maxIterations,
      tocEntriesCount: tocEntries.length > 0 ? tocEntries.length : expectedEntries.length,
      tocEntries: tocEntries,
      pages: pagesOut,
      mismatchedFolios: mismatchedFolios,
      blankUnexpectedPages: blankUnexpectedPages
    };
  }

  function handleApplySelectiveStoryRevision(params, heartbeatPath) {
    if (!params || typeof params !== "object") throw new Error("missing-selective-revision-params");
    if (getModalState() !== false) throw new Error("host-in-modal-state");
    var docs = app && app.documents;
    if (!docs || docs.length !== 1) throw new Error("document-count-must-equal-one");

    var allowUnsaved = params.allowUnsaved !== false;
    var doc = findExactTargetDocument(docs, params.expectedNativeDocumentId, params.expectedPath || null, allowUnsaved);
    var targetStoryId = params.targetStoryId;
    if (!targetStoryId) throw new Error("missing-target-story-id");

    var evalRes = evaluateStoryActiveVisibleCheck(doc, targetStoryId);
    if (!evalRes.story || evalRes.check.checkStatus !== "verified-active") {
      throw new Error("target-story-not-active-visible:" + targetStoryId);
    }
    var story = evalRes.story;
    var edits = params.edits;
    if (!isArray(edits) || edits.length === 0) throw new Error("missing-selective-revision-edits");
    if (!isSafeInt(params.expectedParagraphCount) || story.paragraphs.length !== params.expectedParagraphCount) {
      throw new Error("selective-revision-paragraph-count-mismatch");
    }

    var pCount = story.paragraphs.length;
    var editByIndex = {};
    var updatedIndices = [];
    for (var i = 0; i < edits.length; i++) {
      var ed = edits[i];
      if (!ed || !isSafeInt(ed.paragraphIndex) || ed.paragraphIndex < 0 || ed.paragraphIndex >= pCount) {
        throw new Error("selective-revision-index-out-of-range");
      }
      var pKey = "p" + ed.paragraphIndex;
      if (Object.prototype.hasOwnProperty.call(editByIndex, pKey)) {
        throw new Error("selective-revision-duplicate-index");
      }
      var currPara = story.paragraphs.item(ed.paragraphIndex);
      var currText = String(currPara.contents || "").replace(/\r$/, "");
      if (typeof ed.expectedCurrentText !== "string" || currText !== ed.expectedCurrentText) {
        throw new Error("selective-revision-source-mismatch:" + ed.paragraphIndex);
      }
      if (typeof ed.replacementText !== "string") {
        throw new Error("selective-revision-invalid-replacement");
      }
      editByIndex[pKey] = ed;
      updatedIndices.push(ed.paragraphIndex);
    }

    // Snapshot untouched paragraphs to verify zero drift after selective mutation
    var untouchedSnapshot = [];
    for (var pi = 0; pi < pCount; pi++) {
      if (Object.prototype.hasOwnProperty.call(editByIndex, "p" + pi)) continue;
      var uPara = story.paragraphs.item(pi);
      var uStyleName = null;
      try { uStyleName = uPara.appliedParagraphStyle ? String(uPara.appliedParagraphStyle.name) : null; } catch (_eUs) {}
      untouchedSnapshot.push({
        index: pi,
        text: String(uPara.contents || "").replace(/\r$/, ""),
        styleName: uStyleName
      });
    }

    writeHeartbeat(heartbeatPath, "applying-selective-story-revision", {
      targetStoryId: targetStoryId,
      editCount: updatedIndices.length
    });

    withLiteralText(doc, function () {
      for (var ei = 0; ei < edits.length; ei++) {
        var item = edits[ei];
        var para = story.paragraphs.item(item.paragraphIndex);
        var origRaw = String(para.contents || "");
        var hasTrailingCr = origRaw.length > 0 && origRaw.charAt(origRaw.length - 1) === "\r";
        var nextText = item.replacementText.replace(/\r\n?|\n/g, "\u2028");
        para.contents = hasTrailingCr ? (nextText + "\r") : nextText;
        if (item.styleName) {
          var pStyle = resolveParagraphStyleByName(doc, item.styleName);
          if (pStyle) para.appliedParagraphStyle = pStyle;
        }
      }
    });

    doc.recompose();
    if (story.paragraphs.length !== pCount) {
      throw new Error("selective-revision-paragraph-structure-changed");
    }
    for (var ui = 0; ui < untouchedSnapshot.length; ui++) {
      var snap = untouchedSnapshot[ui];
      var checkPara = story.paragraphs.item(snap.index);
      var afterText = String(checkPara.contents || "").replace(/\r$/, "");
      var afterStyle = null;
      try { afterStyle = checkPara.appliedParagraphStyle ? String(checkPara.appliedParagraphStyle.name) : null; } catch (_eAs) {}
      if (afterText !== snap.text || afterStyle !== snap.styleName) {
        throw new Error("selective-revision-corrupted-untouched-paragraph:" + snap.index);
      }
    }

    updatedIndices.sort(function (a, b) { return a - b; });
    return {
      ok: true,
      operation: "apply-selective-story-revision",
      capturedAt: isoNow(),
      documentId: numericId(doc.id),
      targetStoryId: numericId(story.id),
      updatedParagraphIndices: updatedIndices,
      preservedParagraphCount: untouchedSnapshot.length,
      paragraphCountAfter: story.paragraphs.length,
      overflows: Boolean(story.overflows === true)
    };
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
        if (op === "issue-images") return handleIssueImages(params, heartbeatPath);
        if (op === "paragraph-flow") return handleParagraphFlow(params);
        if (op === "fit-overset-tracking") return handleBoundedTracking(params);
        if (op === "adjust-story-fit") return handleAdjustStoryFit(params);
        if (op === "inspect-composed-document") return handleInspectComposedDocument(params);
        if (op === "close-synthetic-fixture") return handleCloseSyntheticFixture(params);
        if (op === "place-docx-target-story") return handlePlaceDocxTargetStory(params, heartbeatPath);
        if (op === "save-indd-derivative") return handleSaveInddDerivative(params, heartbeatPath);
        if (op === "export-pdf-proof") return handleExportPdfProof(params, heartbeatPath);
        if (op === "open-target-document") return handleOpenTargetDocument(params);
        if (op === "close-target-document") return handleCloseTargetDocument(params);
        if (op === "export-idml-from-indd") return handleExportIdmlFromIndd(params, heartbeatPath);
        if (op === "compose-multi-article") return handleComposeMultiArticle(params, heartbeatPath);
        if (op === "update-toc-and-folios") return handleUpdateTocAndFolios(params, heartbeatPath);
        if (op === "apply-selective-story-revision") return handleApplySelectiveStoryRevision(params, heartbeatPath);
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
