// FolioWeave R14 Native InDesign Operations (ExtendScript / ES3)
// Loaded on demand by folioweave-host-runtime.jsx via verified __FW_R14_PATH.

(function (rt) {
  var SAVE_OPTIONS_NO = (typeof SaveOptions !== "undefined" && SaveOptions.NO) ? SaveOptions.NO : 1852776494;
  var FONT_INSTALLED = (typeof FontStatus !== "undefined" && FontStatus.INSTALLED) ? FontStatus.INSTALLED : 1718841198;
  var EXPORT_IDML = (typeof ExportFormat !== "undefined" && ExportFormat.INDESIGN_MARKUP) ? ExportFormat.INDESIGN_MARKUP : 1768189292;

  function requireParamsObject(params, errCode) {
    if (!params || typeof params !== "object") throw new Error(errCode);
  }

  function assertModalClear() {
    if (rt.getModalState() !== false) throw new Error("host-in-modal-state");
  }

  function requireSingleDocTarget(params, errCode) {
    requireParamsObject(params, errCode);
    assertModalClear();
    var docs = app && app.documents;
    if (!docs || docs.length !== 1) throw new Error("document-count-must-equal-one");
    var allowUnsaved = params.allowUnsaved !== false;
    return rt.findExactTargetDocument(docs, params.expectedNativeDocumentId, params.expectedPath || null, allowUnsaved);
  }

  function safeCloseDoc(doc) {
    if (!doc || !doc.isValid) return;
    try { doc.close(SAVE_OPTIONS_NO); } catch (_eClose) {}
  }

  function findFitStoryById(stories, storyId) {
    var targetId = String(storyId);
    for (var j = 0; j < stories.length; j++) {
      if (rt.numericId(stories[j].id) === targetId) return stories[j];
    }
    return null;
  }

  function buildFitAdjustment(spec) {
    return {
      adjustmentId: spec.adjustmentId,
      articlePosition: spec.articlePosition,
      strategy: spec.strategy,
      appliedValue: spec.appliedValue,
      attempts: spec.attempts,
      oversetBefore: true,
      oversetAfter: false,
      rolledBack: false
    };
  }

  function tryAdjustFitTracking(ctx) {
    if (ctx.maxTrackingReduction <= 0) return false;
    if (rt.readUniformTracking(ctx.story) !== 0) return false;
    var prevTrk = 0;
    for (var trk = -5; trk >= -ctx.maxTrackingReduction; trk -= 5) {
      ctx.attempts += 1;
      ctx.story.texts[0].tracking = trk;
      ctx.undoStack.push({ kind: "tracking", target: ctx.story, prev: prevTrk });
      prevTrk = trk;
      ctx.doc.recompose();
      if (String(ctx.story.contents) !== ctx.origText) throw new Error("adjust-fit-text-mutated");
      if (ctx.story.overflows === false) {
        ctx.adjustments.push(buildFitAdjustment({
          adjustmentId: "adj-" + ctx.targetIndex + "-trk",
          articlePosition: ctx.articlePosition,
          strategy: "tracking",
          appliedValue: String(trk),
          attempts: ctx.attempts
        }));
        return true;
      }
    }
    return false;
  }

  function tryReduceParaLeading(para, stepLead, undoStack) {
    var curLead = rt.safeNum(para.leading);
    var curPt = rt.safeNum(para.pointSize);
    if (curLead === null || curPt === null) return false;
    if (curLead - stepLead < curPt) return false;
    undoStack.push({ kind: "leading", target: para, prev: para.leading });
    para.leading = curLead - stepLead;
    return true;
  }

  function reduceParagraphLeadingStep(story, stepLead, undoStack) {
    var changedAny = false;
    for (var pi = 0; pi < story.paragraphs.length; pi++) {
      if (tryReduceParaLeading(story.paragraphs.item(pi), stepLead, undoStack)) {
        changedAny = true;
      }
    }
    return changedAny;
  }

  function tryAdjustFitLeading(ctx) {
    if (ctx.maxLeadingReductionPt <= 0) return false;
    if (ctx.story.paragraphs.length <= 0) return false;
    var stepLead = 0.5;
    var steps = Math.floor(ctx.maxLeadingReductionPt / stepLead);
    for (var ls = 1; ls <= steps; ls++) {
      ctx.attempts += 1;
      if (!reduceParagraphLeadingStep(ctx.story, stepLead, ctx.undoStack)) break;
      ctx.doc.recompose();
      if (String(ctx.story.contents) !== ctx.origText) throw new Error("adjust-fit-text-mutated");
      if (ctx.story.overflows === false) {
        ctx.adjustments.push(buildFitAdjustment({
          adjustmentId: "adj-" + ctx.targetIndex + "-lead",
          articlePosition: ctx.articlePosition,
          strategy: "leading",
          appliedValue: "-" + (ls * stepLead) + "pt",
          attempts: ctx.attempts
        }));
        return true;
      }
    }
    return false;
  }

  function computeLastFrameDelta(lastFrame, maxInc) {
    var lastPage = null;
    try { lastPage = lastFrame.parentPage; } catch (_eP) {}
    var fb = rt.roundBounds(lastFrame.geometricBounds);
    var pb = lastPage ? rt.roundBounds(lastPage.bounds) : null;
    if (!fb || !pb) return null;
    var delta = Math.min(maxInc, Math.max(0, (pb[2] - fb[2]) - 6));
    if (delta < 1) return null;
    return { fb: fb, delta: delta };
  }

  function tryAdjustFitFrameHeight(ctx) {
    if (ctx.maxFrameHeightIncreasePt <= 0) return false;
    var containers = ctx.story.textContainers;
    var lastFrame = containers[containers.length - 1];
    if (!lastFrame || lastFrame.locked !== false) return false;
    var info = computeLastFrameDelta(lastFrame, ctx.maxFrameHeightIncreasePt);
    if (!info) return false;
    ctx.attempts += 1;
    ctx.undoStack.push({ kind: "frameBounds", target: lastFrame, prev: lastFrame.geometricBounds });
    lastFrame.geometricBounds = [info.fb[0], info.fb[1], info.fb[2] + info.delta, info.fb[3]];
    ctx.doc.recompose();
    if (String(ctx.story.contents) !== ctx.origText) throw new Error("adjust-fit-text-mutated");
    if (ctx.story.overflows !== false) return false;
    ctx.adjustments.push(buildFitAdjustment({
      adjustmentId: "adj-" + ctx.targetIndex + "-frm",
      articlePosition: ctx.articlePosition,
      strategy: "frame-continuation",
      appliedValue: "+" + Math.round(info.delta * 10) / 10 + "pt",
      attempts: ctx.attempts
    }));
    return true;
  }

  function revertFitUndoStack(doc, undoStack) {
    for (var ui = undoStack.length - 1; ui >= 0; ui--) {
      var u = undoStack[ui];
      if (u.kind === "tracking") u.target.texts[0].tracking = u.prev;
      else if (u.kind === "leading") u.target.leading = u.prev;
      else if (u.kind === "frameBounds") u.target.geometricBounds = u.prev;
    }
    doc.recompose();
  }

  function tryRunFitStrategies(ctx) {
    if (tryAdjustFitTracking(ctx)) return true;
    if (tryAdjustFitLeading(ctx)) return true;
    return tryAdjustFitFrameHeight(ctx);
  }

  function buildFitTargetContext(fitEnv, targetSpec, targetIndex, story) {
    return {
      doc: fitEnv.doc,
      story: story,
      origText: String(story.contents),
      targetIndex: targetIndex,
      articlePosition: rt.isSafeInt(targetSpec.position) ? targetSpec.position : (targetIndex + 1),
      maxTrackingReduction: fitEnv.maxTrackingReduction,
      maxLeadingReductionPt: fitEnv.maxLeadingReductionPt,
      maxFrameHeightIncreasePt: fitEnv.maxFrameHeightIncreasePt,
      undoStack: fitEnv.undoStack,
      adjustments: fitEnv.adjustments,
      attempts: 0
    };
  }

  function requireFitStory(stories, storyId) {
    var story = findFitStoryById(stories, storyId);
    if (!story || !story.textContainers) throw new Error("adjust-fit-story-missing");
    if (story.textContainers.length === 0) throw new Error("adjust-fit-story-missing");
    return story;
  }

  function fitSingleTarget(fitEnv, targetSpec, targetIndex) {
    var story = requireFitStory(fitEnv.stories, targetSpec.storyId);
    var ctx = buildFitTargetContext(fitEnv, targetSpec, targetIndex, story);
    fitEnv.snapshots.push({ story: story, originalText: ctx.origText });
    if (story.overflows !== true) return;
    var resolved = tryRunFitStrategies(ctx);
    if (!resolved && story.overflows === true) {
      throw new Error("adjust-fit-limit-reached:" + ctx.articlePosition);
    }
  }

  function resolveFitLimit(val, cap) {
    if (typeof val !== "number" || !rt.isFiniteNum(val)) return 0;
    if (val < 0) return 0;
    return Math.min(val, cap);
  }

  function resolveTrackingLimit(val) {
    if (!rt.isSafeInt(val) || val < 0) return 10;
    return Math.min(val, 15);
  }

  function assertValidFitTargetArray(targets) {
    if (!rt.isArray(targets) || targets.length < 1) throw new Error("adjust-fit-scope-invalid");
    if (targets.length > 64) throw new Error("adjust-fit-scope-invalid");
  }

  function validateAdjustFitScope(params) {
    requireParamsObject(params, "adjust-fit-scope-invalid");
    assertModalClear();
    assertValidFitTargetArray(params.targets);
    if (!rt.isSafeInt(params.expectedNativeDocumentId)) throw new Error("adjust-fit-scope-invalid");
    var doc = requireSingleDocTarget(params, "adjust-fit-scope-invalid");
    if (doc.saved === true && !params.expectedPath) throw new Error("adjust-fit-working-copy-required");
    return doc;
  }

  function verifyFitSnapshots(snapshots) {
    for (var si = 0; si < snapshots.length; si++) {
      if (String(snapshots[si].story.contents) !== snapshots[si].originalText) {
        throw new Error("adjust-fit-text-mutated");
      }
    }
  }

  function handleAdjustStoryFit(params) {
    var doc = validateAdjustFitScope(params);
    var docId = rt.numericId(doc.id);
    var savedUnit = app.scriptPreferences.measurementUnit;
    var fitEnv = {
      doc: doc,
      stories: rt.readCollection(doc.stories, "story", { totalItems: 0 }),
      maxTrackingReduction: resolveTrackingLimit(params.maxTrackingReduction),
      maxLeadingReductionPt: resolveFitLimit(params.maxLeadingReductionPt, 1.5),
      maxFrameHeightIncreasePt: resolveFitLimit(params.maxFrameHeightIncreasePt, 18),
      undoStack: [],
      snapshots: [],
      adjustments: []
    };
    try {
      app.scriptPreferences.measurementUnit = MeasurementUnits.POINTS;
      for (var i = 0; i < params.targets.length; i++) fitSingleTarget(fitEnv, params.targets[i], i);
      verifyFitSnapshots(fitEnv.snapshots);
      return { ok: true, operation: "adjust-story-fit", capturedAt: rt.isoNow(), documentId: docId, rolledBack: false, adjustments: fitEnv.adjustments };
    } catch (err) {
      revertFitUndoStack(doc, fitEnv.undoStack);
      return {
        ok: true, operation: "adjust-story-fit", capturedAt: rt.isoNow(), documentId: docId, rolledBack: true,
        rollbackReason: err && err.message ? String(err.message) : String(err), adjustments: []
      };
    } finally {
      try { app.scriptPreferences.measurementUnit = savedUnit; } catch (_eUnitRestore) {}
    }
  }

  function findStoryByNumericId(doc, targetStoryId) {
    var numericStoryId = Number(targetStoryId);
    if (!rt.isSafeInt(numericStoryId)) return null;
    try {
      var byId = doc.stories.itemByID(numericStoryId);
      return (byId && byId.isValid) ? byId : null;
    } catch (_eById) {
      return null;
    }
  }

  function storyMatchesTargetId(candidate, want) {
    if (String(rt.numericId(candidate && candidate.id)) === want) return true;
    return String(candidate && candidate.id) === want;
  }

  function findTargetStory(doc, targetStoryId) {
    var direct = findStoryByNumericId(doc, targetStoryId);
    if (direct) return direct;
    var want = String(targetStoryId);
    for (var s = 0; s < doc.stories.length; s++) {
      var candidate = doc.stories.item(s);
      if (storyMatchesTargetId(candidate, want)) return candidate;
    }
    return null;
  }

  function isTextFrameOnMaster(parentPage) {
    if (!parentPage || rt.isNothing(parentPage)) return true;
    try {
      var parentSpread = parentPage.parent;
      return Boolean(parentSpread && parentSpread.constructor && parentSpread.constructor.name === "MasterSpread");
    } catch (_eMs) {
      return false;
    }
  }

  function isTextFrameVisibleOnLayer(tf) {
    if (tf.visible === false) return false;
    try {
      if (tf.itemLayer && tf.itemLayer.visible === false) return false;
    } catch (_eLy) {}
    return true;
  }

  function buildStoryCheck(spec) {
    return {
      storyId: spec.sid,
      isActiveVisible: spec.isActiveVisible,
      storyContext: spec.storyContext,
      visibleFrameCount: spec.visibleFrameCount,
      frameIds: spec.frameIds,
      checkStatus: spec.checkStatus
    };
  }

  function collectStoryFrameStats(containers) {
    var stats = { frameIds: [], docSpreadFrames: 0, visibleDocSpreadFrames: 0, masterOnlyFrames: 0 };
    for (var i = 0; i < containers.length; i++) {
      var tf = containers[i];
      var fid = rt.numericId(tf && tf.id);
      if (fid) stats.frameIds.push(fid);
      var parentPage = null;
      try { parentPage = tf.parentPage; } catch (_ePp) {}
      if (isTextFrameOnMaster(parentPage)) {
        stats.masterOnlyFrames += 1;
        continue;
      }
      stats.docSpreadFrames += 1;
      if (isTextFrameVisibleOnLayer(tf)) stats.visibleDocSpreadFrames += 1;
    }
    return stats;
  }

  function buildInactiveStoryResult(story, sid, st) {
    var isMasterOnly = st.docSpreadFrames === 0 && st.masterOnlyFrames > 0;
    var ctx = isMasterOnly ? "master-spread-only" : "hidden-only";
    var status = isMasterOnly ? "rejected-master-only" : "rejected-hidden";
    return {
      story: story,
      check: buildStoryCheck({ sid: sid, isActiveVisible: false, storyContext: ctx, visibleFrameCount: 0, frameIds: st.frameIds, checkStatus: status })
    };
  }

  function evaluateStoryActiveVisibleCheck(doc, targetStoryId) {
    var story = findTargetStory(doc, targetStoryId);
    if (!story || !story.isValid) {
      return { story: null, check: buildStoryCheck({ sid: String(targetStoryId), isActiveVisible: false, storyContext: "unknown", visibleFrameCount: 0, frameIds: [], checkStatus: "rejected-missing" }) };
    }
    var containers = story.textContainers;
    var sid = rt.numericId(story.id) || String(targetStoryId);
    if (!containers || containers.length === 0) {
      return { story: story, check: buildStoryCheck({ sid: sid, isActiveVisible: false, storyContext: "orphan", visibleFrameCount: 0, frameIds: [], checkStatus: "rejected-orphan" }) };
    }
    var st = collectStoryFrameStats(containers);
    if (st.visibleDocSpreadFrames === 0) return buildInactiveStoryResult(story, sid, st);
    return { story: story, check: buildStoryCheck({ sid: sid, isActiveVisible: true, storyContext: "document-active", visibleFrameCount: st.visibleDocSpreadFrames, frameIds: st.frameIds, checkStatus: "verified-active" }) };
  }

  function resolveNamedStyle(collection, prefix, styleName) {
    if (!styleName || typeof styleName !== "string") return null;
    var candidates = [styleName];
    if (styleName.indexOf(prefix) === 0) candidates.push(styleName.slice(prefix.length));
    for (var i = 0; i < candidates.length; i++) {
      try {
        var st = collection.itemByName(candidates[i]);
        if (st && st.isValid) return st;
      } catch (_eSt) {}
    }
    return null;
  }

  function collectMissingFonts(doc) {
    var missingFonts = [];
    try {
      for (var fi = 0; fi < doc.fonts.length; fi++) {
        var fnt = doc.fonts.item(fi);
        if (fnt.status === FONT_INSTALLED) continue;
        var fn = rt.boundedText(fnt.name);
        if (fn) missingFonts.push(fn);
      }
    } catch (_eFnt) {}
    return missingFonts;
  }

  function countMissingLinks(doc) {
    var missingLinks = 0;
    try {
      for (var li = 0; li < doc.links.length; li++) {
        if (doc.links.item(li).status === LinkStatus.LINK_MISSING) missingLinks += 1;
      }
    } catch (_eLnk) {}
    return missingLinks;
  }

  function validateExportFolderBounds(params, expectedOutputDir) {
    if (!rt.isWithinFolder(params.destinationIdmlPath, expectedOutputDir)) {
      throw new Error("export-idml-destination-invalid");
    }
    if (!/\.idml$/i.test(params.destinationIdmlPath)) {
      throw new Error("export-idml-destination-invalid");
    }
    if (params.allowedSourceDir && !rt.isWithinFolder(params.sourceInddPath, params.allowedSourceDir)) {
      throw new Error("export-idml-source-outside-allowed-dir");
    }
  }

  function assertExportPathsPresent(params, expectedOutputDir) {
    if (!params.sourceInddPath || !expectedOutputDir) throw new Error("missing-export-idml-paths");
    if (!params.destinationIdmlPath) throw new Error("missing-export-idml-paths");
  }

  function openExportFiles(sourceInddPath, destinationIdmlPath) {
    var srcFile = new File(sourceInddPath);
    if (!srcFile.exists) throw new Error("source-indd-not-found:" + sourceInddPath);
    var outFile = new File(destinationIdmlPath);
    if (outFile.exists) throw new Error("destination-idml-already-exists");
    return { srcFile: srcFile, outFile: outFile };
  }

  function validateExportIdmlInputs(params) {
    requireParamsObject(params, "missing-export-idml-params");
    assertModalClear();
    var docs = app && app.documents;
    if (!docs || docs.length !== 0) throw new Error("all-documents-must-be-closed");
    var expectedOutputDir = params.expectedOutputDir || params.allowedFolder;
    assertExportPathsPresent(params, expectedOutputDir);
    validateExportFolderBounds(params, expectedOutputDir);
    return openExportFiles(params.sourceInddPath, params.destinationIdmlPath);
  }

  function assertOpenedDocExportable(doc) {
    if (!doc || !doc.isValid) throw new Error("opened-indd-invalid-or-unsaved");
    if (doc.saved !== true && doc.converted !== true) throw new Error("opened-indd-invalid-or-unsaved");
  }

  function collectionCount(col) {
    return col ? col.length : 0;
  }

  function buildExportIdmlResult(doc, io, params) {
    return {
      ok: true,
      operation: "export-idml-from-indd",
      capturedAt: rt.isoNow(),
      documentId: rt.numericId(doc.id),
      sourcePath: params.sourceInddPath,
      exportedIdmlPath: rt.fsPathOf(io.outFile) || params.destinationIdmlPath,
      pageCount: collectionCount(doc.pages),
      spreadCount: collectionCount(doc.spreads),
      storyCount: collectionCount(doc.stories),
      missingFonts: collectMissingFonts(doc),
      linkSummary: { total: collectionCount(doc.links), missing: countMissingLinks(doc) }
    };
  }

  function handleExportIdmlFromIndd(params, heartbeatPath) {
    var io = validateExportIdmlInputs(params);
    rt.writeHeartbeat(heartbeatPath, "opening-indd-for-idml-export", { sourceInddPath: params.sourceInddPath });
    var doc = null;
    try {
      doc = app.open(io.srcFile, false);
      assertOpenedDocExportable(doc);
      rt.writeHeartbeat(heartbeatPath, "exporting-idml-from-indd", { destinationIdmlPath: params.destinationIdmlPath });
      doc.exportFile(EXPORT_IDML, io.outFile, false);
      if (!io.outFile.exists) throw new Error("idml-export-file-not-created");
      return buildExportIdmlResult(doc, io, params);
    } finally {
      safeCloseDoc(doc);
    }
  }

  function copyFrameColumns(lastFrame, newFrame) {
    try {
      if (!lastFrame.textFramePreferences || !newFrame.textFramePreferences) return;
      newFrame.textFramePreferences.textColumnCount = lastFrame.textFramePreferences.textColumnCount;
      newFrame.textFramePreferences.textColumnGutter = lastFrame.textFramePreferences.textColumnGutter;
    } catch (_ePref) {}
  }

  function addPageWithMaster(doc, lastPage) {
    var newPage = doc.pages.add(LocationOptions.AFTER, lastPage);
    try {
      if (lastPage.appliedMaster && !rt.isNothing(lastPage.appliedMaster)) {
        newPage.appliedMaster = lastPage.appliedMaster;
      }
    } catch (_eAm) {}
    return newPage;
  }

  function appendContinuationPageFrame(doc, lastFrame) {
    var lastPage = null;
    try { lastPage = lastFrame.parentPage; } catch (_eLp) {}
    if (!lastPage || rt.isNothing(lastPage)) return null;
    var fb = rt.roundBounds(lastFrame.geometricBounds);
    var pb = rt.roundBounds(lastPage.bounds);
    if (!fb || !pb) return null;
    var newPage = addPageWithMaster(doc, lastPage);
    var npb = rt.roundBounds(newPage.bounds);
    if (!npb) return null;
    var newFrame = newPage.textFrames.add({
      geometricBounds: [npb[0] + (fb[0] - pb[0]), npb[1] + (fb[1] - pb[1]), npb[0] + (fb[2] - pb[0]), npb[1] + (fb[3] - pb[1])]
    });
    copyFrameColumns(lastFrame, newFrame);
    lastFrame.nextTextFrame = newFrame;
    doc.recompose();
    return newFrame;
  }

  function extendStoryWithContinuationPage(doc, story, maxNewPages) {
    var createdPages = 0, createdFrames = 0;
    var units = app.scriptPreferences.measurementUnit;
    try {
      app.scriptPreferences.measurementUnit = MeasurementUnits.POINTS;
      while (story.overflows === true && createdPages < maxNewPages) {
        var containers = story.textContainers;
        if (!containers || containers.length === 0) break;
        if (!appendContinuationPageFrame(doc, containers[containers.length - 1])) break;
        createdPages += 1;
        createdFrames += 1;
      }
    } finally {
      app.scriptPreferences.measurementUnit = units;
    }
    return { createdPages: createdPages, createdFrames: createdFrames };
  }

  function applySingleInlineRun(doc, para, runInfo) {
    var charStyleName = runInfo.run.styleName || (runInfo.run.role && runInfo.cMap ? runInfo.cMap[runInfo.run.role] : null);
    if (!charStyleName) return;
    var cStyle = resolveNamedStyle(doc.characterStyles, "CharacterStyle/", charStyleName);
    if (!cStyle) return;
    try { para.characters.itemByRange(runInfo.startIdx, runInfo.endIdx).appliedCharacterStyle = cStyle; } catch (_eCsRange) {}
  }

  function applyInlineRunStyles(doc, para, inlineRuns, cMap) {
    if (!rt.isArray(inlineRuns) || inlineRuns.length === 0) return;
    var cursor = 0, totalChars = para.characters.length;
    for (var ri = 0; ri < inlineRuns.length; ri++) {
      var run = inlineRuns[ri];
      var rLen = typeof run.text === "string" ? run.text.length : 0;
      if (rLen <= 0) continue;
      var startIdx = cursor, endIdx = cursor + rLen - 1;
      cursor += rLen;
      if (startIdx >= totalChars || endIdx >= totalChars) break;
      applySingleInlineRun(doc, para, { run: run, startIdx: startIdx, endIdx: endIdx, cMap: cMap });
    }
  }

  function populateTableRow(tbl, rowIndex, rowData) {
    for (var column = 0; column < rowData.length; column++) {
      var cell = tbl.rows.item(rowIndex).cells.item(column);
      var expected = rowData[column].replace(/\r\n?|\n/g, "\r");
      cell.contents = expected;
      if (tbl.rows.item(rowIndex).cells.item(column).texts.item(0).contents !== expected) throw new Error("native-table-cell-readback-mismatch:" + rowIndex + ":" + column);
    }
  }

  function insertTableIntoStory(story, rows, addLeadingBreak) {
    if (addLeadingBreak) story.insertionPoints.item(-1).contents = "\r";
    var tbl = story.insertionPoints.item(-1).tables.add({ bodyRowCount: rows.length, columnCount: rows[0].length });
    for (var row = 0; row < rows.length; row++) populateTableRow(tbl, row, rows[row]);
  }

  function nativeParagraphText(text) {
    return text.replace(/\r\n?|\n/g, "\u2028");
  }

  function noteAnchorOffset(text, note) {
    return nativeParagraphText(text.slice(0, note.anchorUtf16)).length;
  }

  function verifyNoteAnchorPrefix(story, start, offset, expectedPrefix) {
    if (offset === 0) return;
    var prefix = story.characters.itemByRange(start, start + offset - 1).contents;
    if ((rt.isArray(prefix) ? prefix.join("") : prefix) !== expectedPrefix) {
      throw new Error("native-footnote-anchor-readback-mismatch");
    }
  }

  function placeAnchoredFootnote(story, start, text, note) {
    var offset = noteAnchorOffset(text, note);
    verifyNoteAnchorPrefix(story, start, offset, nativeParagraphText(text.slice(0, note.anchorUtf16)));
    var item = story.insertionPoints.item(start + offset).footnotes.add();
    var noteText = note.text.replace(/\r\n?|\n/g, "\r");
    var initial = item.texts.item(0).contents;
    if (typeof initial !== "string" || initial.charCodeAt(0) !== 4) throw new Error("native-footnote-marker-unavailable");
    item.texts.item(0).insertionPoints.item(-1).contents = noteText;
    if (item.storyOffset.index !== start + offset || item.texts.item(0).contents !== initial + noteText) {
      throw new Error("native-footnote-text-readback-mismatch");
    }
  }

  var INLINE_TEXT_BOX_LABEL = "FolioWeave.InlineTextBox.v1";

  function orderedParagraphAnchors(block) {
    var anchors = [];
    var notes = block.footnotes || [], boxes = block.textBoxes || [];
    for (var i = 0; i < notes.length; i++) anchors.push({ kind: "note", value: notes[i] });
    for (var j = 0; j < boxes.length; j++) anchors.push({ kind: "box", value: boxes[j], sourceOrder: j });
    return anchors.sort(function (a, b) {
      return a.value.anchorUtf16 - b.value.anchorUtf16 || (a.sourceOrder || 0) - (b.sourceOrder || 0);
    });
  }

  function textBoxBody(box) {
    var paragraphs = [];
    for (var i = 0; i < box.paragraphs.length; i++) paragraphs.push(nativeParagraphText(box.paragraphs[i]));
    return paragraphs.join("\r");
  }

  function applyTextBoxPosition(frame, placement) {
    var settings = frame.anchoredObjectSettings;
    frame.textWrapPreferences.textWrapMode = TextWrapModes.NONE;
    if (!placement) {
      settings.anchoredPosition = AnchorPosition.INLINE_POSITION;
      return;
    }
    settings.anchoredPosition = AnchorPosition.ANCHORED;
    settings.anchorPoint = AnchorPoint.TOP_LEFT_ANCHOR;
    settings.horizontalReferencePoint = AnchoredRelativeTo.COLUMN_EDGE;
    settings.horizontalAlignment = HorizontalAlignment.LEFT_ALIGN;
    settings.verticalReferencePoint = VerticallyRelativeTo.TOP_OF_LEADING;
    settings.verticalAlignment = VerticalAlignment.TOP_ALIGN;
    settings.anchorXoffset = (-placement.xPt) + " pt";
    settings.anchorYoffset = placement.yPt + " pt";
    settings.pinPosition = false;
    settings.spineRelative = false;
  }

  function nativeRgbMatches(color, rgb) {
    if (!color || !color.isValid || color.space !== ColorSpace.RGB || color.model !== ColorModel.PROCESS) return false;
    var values = color.colorValue;
    for (var i = 0; i < 3; i++) {
      if (!rt.isFiniteNum(values[i]) || Math.abs(values[i] - parseInt(rgb.substr(i * 2, 2), 16)) > 0.01) return false;
    }
    return true;
  }

  function ensureTextBoxColor(doc, rgb) {
    var name = "FolioWeave Box RGB " + rgb;
    var color = doc.colors.itemByName(name);
    if (color.isValid) {
      if (!nativeRgbMatches(color, rgb)) throw new Error("native-text-box-color-conflict");
      return color;
    }
    return doc.colors.add({
      name: name, model: ColorModel.PROCESS, space: ColorSpace.RGB,
      colorValue: [parseInt(rgb.substr(0, 2), 16), parseInt(rgb.substr(2, 2), 16), parseInt(rgb.substr(4, 2), 16)]
    });
  }

  function applyTextBoxDecoration(frame, decoration) {
    if (!decoration) return;
    var doc = app.documents.item(0);
    frame.fillColor = ensureTextBoxColor(doc, decoration.fillRgb);
    frame.strokeColor = ensureTextBoxColor(doc, decoration.strokeRgb);
    frame.strokeWeight = decoration.strokeWidthPt + " pt";
    var insets = [];
    for (var i = 0; i < 4; i++) insets.push(decoration.insetPt[i] + " pt");
    frame.textFramePreferences.insetSpacing = insets;
  }

  function placeAnchoredTextBox(story, start, text, box) {
    var offset = noteAnchorOffset(text, box);
    verifyNoteAnchorPrefix(story, start, offset, nativeParagraphText(text.slice(0, box.anchorUtf16)));
    var frame = story.insertionPoints.item(start + offset).textFrames.add({
      geometricBounds: ["0 pt", "0 pt", box.heightPt + " pt", box.widthPt + " pt"],
      label: INLINE_TEXT_BOX_LABEL
    });
    applyTextBoxPosition(frame, box.placement);
    applyTextBoxDecoration(frame, box.decoration);
    frame.contents = textBoxBody(box);
    if (frame.parent.index !== start + offset || frame.parentStory.contents !== textBoxBody(box)) {
      throw new Error("native-text-box-readback-mismatch");
    }
  }

  function appendParagraphBlock(story, block, addLeadingBreak) {
    var text = typeof block.text === "string" ? block.text : "";
    var start = story.insertionPoints.item(-1).index + (addLeadingBreak ? 1 : 0);
    story.insertionPoints.item(-1).contents = (addLeadingBreak ? "\r" : "") + nativeParagraphText(text);
    var anchors = orderedParagraphAnchors(block);
    for (var i = anchors.length - 1; i >= 0; i--) {
      if (anchors[i].kind === "box") placeAnchoredTextBox(story, start, text, anchors[i].value);
      else placeAnchoredFootnote(story, start, text, anchors[i].value);
    }
  }

  function applyPendingParagraphStyles(doc, story, pendingStyles, art) {
    for (var psi = 0; psi < pendingStyles.length; psi++) {
      var pending = pendingStyles[psi];
      if (pending.paraIndex >= story.paragraphs.length) continue;
      var targetPara = story.paragraphs.item(pending.paraIndex);
      var blk = pending.block;
      var mappedName = blk.styleName || (blk.styleRole && art.paragraphStyleMap ? art.paragraphStyleMap[blk.styleRole] : null);
      var pStyle = mappedName ? resolveNamedStyle(doc.paragraphStyles, "ParagraphStyle/", mappedName) : null;
      if (pStyle) targetPara.appliedParagraphStyle = pStyle;
      applyInlineRunStyles(doc, targetPara, blk.inlineRuns, art.characterStyleMap || null);
    }
  }

  function isTableBlockReady(block) {
    if (block.kind !== "table") return false;
    return rt.isArray(block.rows) && block.rows.length > 0;
  }

  function insertComposeBlocks(story, blocks) {
    var pendingStyles = [], expectedParaIndex = 0;
    for (var bi = 0; bi < blocks.length; bi++) {
      var block = blocks[bi];
      if (isTableBlockReady(block)) {
        insertTableIntoStory(story, block.rows, bi > 0);
        expectedParaIndex += 1;
        continue;
      }
      appendParagraphBlock(story, block, bi > 0);
      pendingStyles.push({ paraIndex: expectedParaIndex, block: block });
      expectedParaIndex += 1;
    }
    return pendingStyles;
  }

  function resolveArticleContinuation(opts, story) {
    if (story.overflows !== true) return { createdPages: 0, createdFrames: 0 };
    if (!opts.allowContinuation || opts.maxCont <= 0) return { createdPages: 0, createdFrames: 0 };
    return extendStoryWithContinuationPage(opts.doc, story, opts.maxCont);
  }

  function expectedPlainArticleText(blocks) {
    var expected = [];
    for (var i = 0; i < blocks.length; i++) {
      var block = blocks[i];
      if (block.kind === "table" || orderedParagraphAnchors(block).length) return null;
      expected.push(typeof block.text === "string" ? nativeParagraphText(block.text) : "");
    }
    return expected.join("\r");
  }

  function composeSingleArticleEntry(opts) {
    var doc = opts.doc, art = opts.entry.article, story = opts.entry.story;
    rt.writeHeartbeat(opts.heartbeatPath, "composing-article", { articleId: art.articleId, storyId: art.targetStoryId });
    var expectedText = expectedPlainArticleText(art.blocks);
    var preserve = opts.preserveMatchingStoryFormatting && expectedText !== null && story.contents === expectedText;
    if (!preserve) {
      story.contents = "";
      var pendingStyles = insertComposeBlocks(story, art.blocks);
      applyPendingParagraphStyles(doc, story, pendingStyles, art);
    }
    doc.recompose();
    var cont = resolveArticleContinuation(opts, story);
    if (expectedText !== null && story.contents !== expectedText) throw new Error("native-compose-text-readback-mismatch");
    var sid = rt.numericId(story.id), isOver = Boolean(story.overflows === true);
    return {
      createdPages: cont.createdPages,
      createdFrames: cont.createdFrames,
      oversetStoryId: isOver && sid ? sid : null,
      summary: {
        articleId: String(art.articleId || ""),
        storyId: sid,
        placedBlockCount: art.blocks.length,
        paragraphCount: story.paragraphs.length,
        characterCount: story.characters.length,
        overflows: isOver
      }
    };
  }

  function assertTableRowShape(row, width, index, rowIndex) {
    if (!rt.isArray(row) || row.length !== width) throw new Error("native-table-shape-invalid:" + index);
    for (var column = 0; column < width; column++) {
      if (typeof row[column] !== "string") throw new Error("native-table-cell-invalid:" + index + ":" + rowIndex + ":" + column);
    }
  }

  function assertTableBlockShape(block, index) {
    if (!isTableBlockReady(block) || !rt.isArray(block.rows[0]) || !block.rows[0].length) {
      throw new Error("native-table-shape-invalid:" + index);
    }
    var width = block.rows[0].length;
    for (var row = 0; row < block.rows.length; row++) assertTableRowShape(block.rows[row], width, index, row);
  }

  function assertFootnoteAnchors(block, index) {
    if (typeof block.footnotes === "undefined") return;
    if (!rt.isArray(block.footnotes) || typeof block.text !== "string") throw new Error("native-footnote-shape-invalid:" + index);
    var seen = {};
    for (var j = 0; j < block.footnotes.length; j++) {
      var note = block.footnotes[j], offset = note && note.anchorUtf16;
      var split = block.text.charCodeAt(offset);
      if (!note || typeof note.text !== "string" || !rt.isSafeInt(offset) || offset < 0 ||
          offset > block.text.length || (split >= 0xDC00 && split <= 0xDFFF) ||
          block.text.slice(offset - 1, offset + 1) === "\r\n" || seen[offset]) {
        throw new Error("native-footnote-anchor-invalid:" + index + ":" + j);
      }
      seen[offset] = true;
    }
  }

  function assertTextBoxPlacement(placement, index) {
    if (typeof placement === "undefined") return;
    if (!placement || placement.kind !== "column-leading-offset" ||
        !rt.isFiniteNum(placement.xPt) || !rt.isFiniteNum(placement.yPt) ||
        Math.max(Math.abs(placement.xPt), Math.abs(placement.yPt)) > 2000) {
      throw new Error("native-text-box-position-invalid:" + index);
    }
  }

  function assertTextBoxDecoration(decoration, index) {
    if (typeof decoration === "undefined") return;
    if (!decoration || !/^[A-F0-9]{6}$/.test(decoration.fillRgb) || !/^[A-F0-9]{6}$/.test(decoration.strokeRgb) ||
        !rt.isFiniteNum(decoration.strokeWidthPt) || decoration.strokeWidthPt < 0 || decoration.strokeWidthPt > 50 ||
        !rt.isArray(decoration.insetPt) || decoration.insetPt.length !== 4) {
      throw new Error("native-text-box-decoration-invalid:" + index);
    }
    for (var i = 0; i < 4; i++) {
      if (!rt.isFiniteNum(decoration.insetPt[i]) || decoration.insetPt[i] < 0 || decoration.insetPt[i] > 100) {
        throw new Error("native-text-box-inset-invalid:" + index);
      }
    }
  }

  function assertInlineBoxShape(box, index) {
    if (!box || !rt.isFiniteNum(box.widthPt) || !rt.isFiniteNum(box.heightPt) ||
        Math.min(box.widthPt, box.heightPt) <= 0 || Math.max(box.widthPt, box.heightPt) > 2000 ||
        !rt.isArray(box.paragraphs) || !box.paragraphs.length || box.paragraphs.length > 512) {
      throw new Error("native-text-box-shape-invalid:" + index);
    }
    for (var i = 0; i < box.paragraphs.length; i++) {
      if (typeof box.paragraphs[i] !== "string") throw new Error("native-text-box-text-invalid:" + index);
    }
  }

  function assertTextBoxAnchors(block, index) {
    if (typeof block.textBoxes === "undefined") return;
    if (!rt.isArray(block.textBoxes) || block.textBoxes.length > 128 || typeof block.text !== "string") {
      throw new Error("native-text-box-shape-invalid:" + index);
    }
    var anchors = {};
    var notes = block.footnotes || [];
    for (var n = 0; n < notes.length; n++) anchors[notes[n].anchorUtf16] = true;
    for (var i = 0; i < block.textBoxes.length; i++) {
      var box = block.textBoxes[i];
      assertInlineBoxShape(box, index);
      assertTextBoxPlacement(box.placement, index);
      assertTextBoxDecoration(box.decoration, index);
      var offset = box.anchorUtf16, code = block.text.charCodeAt(offset);
      if (!rt.isSafeInt(offset) || offset < 0 || offset > block.text.length || anchors[offset] ||
          (code >= 0xDC00 && code <= 0xDFFF) || block.text.slice(offset - 1, offset + 1) === "\r\n") {
        throw new Error("native-text-box-anchor-invalid:" + index);
      }
    }
  }

  function assertArticleEntryShape(art, ai) {
    if (!art || !art.targetStoryId) throw new Error("compose-article-entry-invalid:" + ai);
    if (!rt.isArray(art.blocks) || art.blocks.length === 0) throw new Error("compose-article-entry-invalid:" + ai);
    for (var bi = 0; bi < art.blocks.length; bi++) {
      if (!art.blocks[bi] || typeof art.blocks[bi] !== "object") throw new Error("compose-block-invalid:" + bi);
      if (art.blocks[bi].kind === "table") assertTableBlockShape(art.blocks[bi], bi);
      else {
        assertFootnoteAnchors(art.blocks[bi], bi);
        assertTextBoxAnchors(art.blocks[bi], bi);
      }
    }
  }

  function resolveNativeStoryAnchor(doc, token) {
    if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) throw new Error("invalid-native-story-anchor");
    var frames = doc.textFrames, match = null;
    for (var fi = 0; fi < frames.length; fi++) {
      var frame = frames.item(fi);
      if (!frame.isValid || frame.extractLabel("FolioWeave.NativeStoryAnchor.v1") !== token) continue;
      if (match !== null) throw new Error("ambiguous-native-story-anchor");
      match = rt.numericId(frame.parentStory.id);
    }
    if (match === null) throw new Error("missing-native-story-anchor");
    return match;
  }

  function validateArticleTargetEntry(doc, art, ai) {
    assertArticleEntryShape(art, ai);
    var targetId = art.targetStoryAnchor ? resolveNativeStoryAnchor(doc, art.targetStoryAnchor) : art.targetStoryId;
    var evalRes = evaluateStoryActiveVisibleCheck(doc, targetId);
    if (!evalRes.story || evalRes.check.checkStatus !== "verified-active") {
      throw new Error("target-story-not-active-visible:" + art.targetStoryId + ":" + evalRes.check.checkStatus);
    }
    return evalRes;
  }

  function resolveComposeTargets(doc, articles) {
    if (!rt.isArray(articles) || articles.length === 0) throw new Error("compose-multi-article-invalid-articles");
    if (articles.length > 200) throw new Error("compose-multi-article-invalid-articles");
    var resolvedTargets = [], storyChecks = [], seenStories = {};
    for (var ai = 0; ai < articles.length; ai++) {
      var art = articles[ai];
      var evalRes = validateArticleTargetEntry(doc, art, ai);
      var storyKey = "story-" + rt.numericId(evalRes.story.id);
      if (Object.prototype.hasOwnProperty.call(seenStories, storyKey)) throw new Error("duplicate-native-compose-story");
      seenStories[storyKey] = true;
      storyChecks.push(evalRes.check);
      resolvedTargets.push({ article: art, story: evalRes.story });
    }
    return { resolvedTargets: resolvedTargets, storyChecks: storyChecks };
  }

  function handleComposeMultiArticle(params, heartbeatPath) {
    var doc = requireSingleDocTarget(params, "missing-compose-multi-article-params");
    var targets = resolveComposeTargets(doc, params.articles);
    var allowContinuation = params.allowContinuationPages !== false;
    var maxCont = (rt.isSafeInt(params.maxContinuationPages) && params.maxContinuationPages >= 0)
      ? Math.min(params.maxContinuationPages, 16) : 8;
    var createdPageCount = 0, createdFrameCount = 0, composedArticles = [], oversetStoryIds = [];

    rt.withLiteralText(doc, function () {
      for (var ti = 0; ti < targets.resolvedTargets.length; ti++) {
        var res = composeSingleArticleEntry({
          doc: doc,
          entry: targets.resolvedTargets[ti],
          preserveMatchingStoryFormatting: params.preserveMatchingStoryFormatting === true,
          allowContinuation: allowContinuation,
          maxCont: maxCont,
          heartbeatPath: heartbeatPath
        });
        createdPageCount += res.createdPages;
        createdFrameCount += res.createdFrames;
        if (res.oversetStoryId) oversetStoryIds.push(res.oversetStoryId);
        composedArticles.push(res.summary);
      }
    });

    return {
      ok: true,
      operation: "compose-multi-article",
      capturedAt: rt.isoNow(),
      documentId: rt.numericId(doc.id),
      storyChecks: targets.storyChecks,
      composedArticles: composedArticles,
      pageCount: doc.pages ? doc.pages.length : 0,
      spreadCount: doc.spreads ? doc.spreads.length : 0,
      createdPageCount: createdPageCount,
      createdFrameCount: createdFrameCount,
      oversetStoryIds: oversetStoryIds
    };
  }

  function matchesTocLinePrefix(tocLine, label) {
    if (tocLine === label) return true;
    if (tocLine.indexOf(label + "\t") === 0) return true;
    return tocLine.indexOf(label + " ") === 0;
  }

  function matchTocLabelPage(tocEntries, label) {
    for (var tei = 0; tei < tocEntries.length; tei++) {
      var tocLine = tocEntries[tei];
      if (!matchesTocLinePrefix(tocLine, label)) continue;
      var tabIdx = tocLine.lastIndexOf("\t");
      var tail = (tabIdx >= 0 ? tocLine.slice(tabIdx + 1) : tocLine.slice(label.length)).replace(/^\s+|\s+$/g, "");
      return tail.length > 0 ? tail : null;
    }
    return null;
  }

  function collectPageFolioStats(doc) {
    var pagesOut = [], blankUnexpectedPages = [], pageSigParts = [], pageLabelMap = {};
    for (var pi = 0; pi < doc.pages.length; pi++) {
      var pg = doc.pages.item(pi), pLabel = rt.boundedText(pg.name) || String(pi + 1);
      var itemCount = pg.allPageItems ? pg.allPageItems.length : 0;
      pagesOut.push({ pageIndex: pi, pageNumber: pi + 1, pageLabel: pLabel, itemCount: itemCount });
      pageSigParts.push(pLabel + ":" + itemCount);
      pageLabelMap[pLabel] = pi + 1;
      if (itemCount === 0) blankUnexpectedPages.push(pi + 1);
    }
    return { pagesOut: pagesOut, blankUnexpectedPages: blankUnexpectedPages, pageSigParts: pageSigParts, pageLabelMap: pageLabelMap };
  }

  function hasReadableTocParagraphs(tocStory) {
    if (!tocStory || !tocStory.isValid) return false;
    return Boolean(tocStory.paragraphs);
  }

  function collectTocLines(tocStory) {
    var tocEntries = [];
    if (!hasReadableTocParagraphs(tocStory)) return tocEntries;
    for (var tpi = 0; tpi < tocStory.paragraphs.length; tpi++) {
      var line = String(tocStory.paragraphs.item(tpi).contents || "").replace(/[\r\n]+$/g, "");
      if (line.length > 0) tocEntries.push(rt.boundedTextSafe(line, 256));
    }
    return tocEntries;
  }

  function resolveIndexedTocPage(exp, pagesOut) {
    if (exp.pageIndex === undefined || !rt.isSafeInt(exp.pageIndex)) return null;
    return pagesOut[exp.pageIndex] ? pagesOut[exp.pageIndex].pageLabel : null;
  }

  function resolveActualTocPage(exp, pageStats, tocEntries, expPage) {
    var indexedPage = resolveIndexedTocPage(exp, pageStats.pagesOut);
    if (indexedPage !== null) return indexedPage;
    if (tocEntries.length > 0) return matchTocLabelPage(tocEntries, exp.label);
    if (Object.prototype.hasOwnProperty.call(pageStats.pageLabelMap, expPage)) return expPage;
    return null;
  }

  function isValidExpectedTocEntry(exp) {
    if (!exp || typeof exp.label !== "string") return false;
    return Boolean(exp.expectedPage);
  }

  function collectMismatchedFolios(expectedEntries, pageStats, tocEntries) {
    var mismatchedFolios = [];
    for (var ei = 0; ei < expectedEntries.length; ei++) {
      var exp = expectedEntries[ei];
      if (!isValidExpectedTocEntry(exp)) continue;
      var expPage = String(exp.expectedPage);
      var actualFound = resolveActualTocPage(exp, pageStats, tocEntries, expPage);
      if (actualFound !== expPage) {
        mismatchedFolios.push({
          label: rt.boundedTextSafe(exp.label, 160) || "entry",
          expectedPage: rt.boundedTextSafe(expPage, 64) || "",
          actualPage: actualFound
        });
      }
    }
    return mismatchedFolios;
  }

  function evaluateTocIteration(doc, tocStory, expectedEntries) {
    var pageStats = collectPageFolioStats(doc);
    var tocEntries = collectTocLines(tocStory);
    return {
      pagesOut: pageStats.pagesOut,
      blankUnexpectedPages: pageStats.blankUnexpectedPages,
      tocEntries: tocEntries,
      mismatchedFolios: collectMismatchedFolios(expectedEntries, pageStats, tocEntries),
      signature: pageStats.pageSigParts.join("|") + "::" + tocEntries.join("|")
    };
  }

  function resolveTocStyle(doc, tocStyleName) {
    if (!tocStyleName || typeof tocStyleName !== "string") return null;
    try {
      var candidateToc = doc.tocStyles.itemByName(tocStyleName);
      if (candidateToc && candidateToc.isValid) return candidateToc;
    } catch (_eTocStyle) {}
    return null;
  }

  function runTocUpdatePass(doc, tocStyle) {
    if (tocStyle && typeof doc.createTOC === "function") {
      try { doc.createTOC(tocStyle, true); } catch (_eCreateToc) {}
    }
    try {
      if (doc.crossReferenceSources && doc.crossReferenceSources.length > 0) doc.crossReferenceSources.everyItem().update();
    } catch (_eXref) {}
    doc.recompose();
  }

  function resolveTocMaxIterations(rawMax) {
    if (!rt.isSafeInt(rawMax) || rawMax < 1) return 3;
    return Math.min(rawMax, 5);
  }

  function isTocSnapshotConverged(spec) {
    if (spec.snapshot.mismatchedFolios.length > 0) return false;
    if (spec.iter > 1 && spec.snapshot.signature === spec.prevSignature) return true;
    return spec.iter === 1 && !spec.tocStyle && spec.maxIterations === 1;
  }

  function handleUpdateTocAndFolios(params, heartbeatPath) {
    var doc = requireSingleDocTarget(params, "missing-toc-params");
    var maxIterations = resolveTocMaxIterations(params.maxIterations);
    var tocStyle = resolveTocStyle(doc, params.tocStyleName);
    var tocStory = params.tocStoryId ? evaluateStoryActiveVisibleCheck(doc, params.tocStoryId).story : null;
    var expectedEntries = rt.isArray(params.expectedEntries) ? params.expectedEntries : [];
    var prevSignature = null, converged = false, iterations = 0;
    var snapshot = { pagesOut: [], blankUnexpectedPages: [], tocEntries: [], mismatchedFolios: [], signature: "" };

    for (var iter = 1; iter <= maxIterations; iter++) {
      iterations = iter;
      rt.writeHeartbeat(heartbeatPath, "updating-toc-and-folios", { iteration: iter });
      runTocUpdatePass(doc, tocStyle);
      snapshot = evaluateTocIteration(doc, tocStory, expectedEntries);
      if (isTocSnapshotConverged({ iter: iter, snapshot: snapshot, prevSignature: prevSignature, tocStyle: tocStyle, maxIterations: maxIterations })) {
        converged = true;
        break;
      }
      prevSignature = snapshot.signature;
    }

    return {
      ok: true,
      operation: "update-toc-and-folios",
      capturedAt: rt.isoNow(),
      documentId: rt.numericId(doc.id),
      converged: converged,
      iterations: iterations,
      maxIterations: maxIterations,
      tocEntriesCount: snapshot.tocEntries.length > 0 ? snapshot.tocEntries.length : expectedEntries.length,
      tocEntries: snapshot.tocEntries,
      pages: snapshot.pagesOut,
      mismatchedFolios: snapshot.mismatchedFolios,
      blankUnexpectedPages: snapshot.blankUnexpectedPages
    };
  }

  function assertRevisionIndexInRange(ed, pCount) {
    if (!ed || !rt.isSafeInt(ed.paragraphIndex)) throw new Error("selective-revision-index-out-of-range");
    if (ed.paragraphIndex < 0 || ed.paragraphIndex >= pCount) throw new Error("selective-revision-index-out-of-range");
  }

  function validateRevisionEditEntry(story, ed, pCount, editByIndex) {
    assertRevisionIndexInRange(ed, pCount);
    var pKey = "p" + ed.paragraphIndex;
    if (Object.prototype.hasOwnProperty.call(editByIndex, pKey)) throw new Error("selective-revision-duplicate-index");
    var currText = String(story.paragraphs.item(ed.paragraphIndex).contents || "").replace(/\r$/, "");
    if (typeof ed.expectedCurrentText !== "string" || currText !== ed.expectedCurrentText) {
      throw new Error("selective-revision-source-mismatch:" + ed.paragraphIndex);
    }
    if (typeof ed.replacementText !== "string") throw new Error("selective-revision-invalid-replacement");
    editByIndex[pKey] = ed;
    return ed.paragraphIndex;
  }

  function validateSelectiveRevisionEdits(story, edits, expectedParagraphCount) {
    if (!rt.isArray(edits) || edits.length === 0) throw new Error("missing-selective-revision-edits");
    var pCount = story.paragraphs.length;
    if (!rt.isSafeInt(expectedParagraphCount) || pCount !== expectedParagraphCount) {
      throw new Error("selective-revision-paragraph-count-mismatch");
    }
    var editByIndex = {}, updatedIndices = [];
    for (var i = 0; i < edits.length; i++) {
      updatedIndices.push(validateRevisionEditEntry(story, edits[i], pCount, editByIndex));
    }
    updatedIndices.sort(function (a, b) { return a - b; });
    return { editByIndex: editByIndex, updatedIndices: updatedIndices };
  }

  function readParagraphStyleName(para) {
    try {
      return para.appliedParagraphStyle ? String(para.appliedParagraphStyle.name) : null;
    } catch (_ePs) {
      return null;
    }
  }

  function captureUntouchedParagraphs(story, pCount, editByIndex) {
    var untouchedSnapshot = [];
    for (var pi = 0; pi < pCount; pi++) {
      if (Object.prototype.hasOwnProperty.call(editByIndex, "p" + pi)) continue;
      var uPara = story.paragraphs.item(pi);
      untouchedSnapshot.push({
        index: pi,
        text: String(uPara.contents || "").replace(/\r$/, ""),
        styleName: readParagraphStyleName(uPara)
      });
    }
    return untouchedSnapshot;
  }

  function applySingleParagraphRevision(doc, story, item) {
    var para = story.paragraphs.item(item.paragraphIndex), origRaw = String(para.contents || "");
    var hasTrailingCr = origRaw.length > 0 && origRaw.charAt(origRaw.length - 1) === "\r";
    var nextText = item.replacementText.replace(/\r\n?|\n/g, "\u2028");
    para.contents = hasTrailingCr ? (nextText + "\r") : nextText;
    if (!item.styleName) return;
    var pStyle = resolveNamedStyle(doc.paragraphStyles, "ParagraphStyle/", item.styleName);
    if (pStyle) para.appliedParagraphStyle = pStyle;
  }

  function verifyUntouchedParagraphs(story, untouchedSnapshot) {
    for (var ui = 0; ui < untouchedSnapshot.length; ui++) {
      var snap = untouchedSnapshot[ui], checkPara = story.paragraphs.item(snap.index);
      var afterText = String(checkPara.contents || "").replace(/\r$/, "");
      var afterStyle = readParagraphStyleName(checkPara);
      if (afterText !== snap.text || afterStyle !== snap.styleName) {
        throw new Error("selective-revision-corrupted-untouched-paragraph:" + snap.index);
      }
    }
  }

  function handleApplySelectiveStoryRevision(params, heartbeatPath) {
    var doc = requireSingleDocTarget(params, "missing-selective-revision-params");
    var targetStoryId = params.targetStoryId;
    if (!targetStoryId) throw new Error("missing-target-story-id");
    var evalRes = evaluateStoryActiveVisibleCheck(doc, targetStoryId);
    if (!evalRes.story || evalRes.check.checkStatus !== "verified-active") {
      throw new Error("target-story-not-active-visible:" + targetStoryId);
    }
    var story = evalRes.story, pCount = story.paragraphs.length;
    var validated = validateSelectiveRevisionEdits(story, params.edits, params.expectedParagraphCount);
    var untouchedSnapshot = captureUntouchedParagraphs(story, pCount, validated.editByIndex);

    rt.writeHeartbeat(heartbeatPath, "applying-selective-story-revision", { targetStoryId: targetStoryId, editCount: validated.updatedIndices.length });
    rt.withLiteralText(doc, function () {
      for (var ei = 0; ei < params.edits.length; ei++) applySingleParagraphRevision(doc, story, params.edits[ei]);
    });
    doc.recompose();
    if (story.paragraphs.length !== pCount) throw new Error("selective-revision-paragraph-structure-changed");
    verifyUntouchedParagraphs(story, untouchedSnapshot);

    return {
      ok: true,
      operation: "apply-selective-story-revision",
      capturedAt: rt.isoNow(),
      documentId: rt.numericId(doc.id),
      targetStoryId: rt.numericId(story.id),
      updatedParagraphIndices: validated.updatedIndices,
      preservedParagraphCount: untouchedSnapshot.length,
      paragraphCountAfter: story.paragraphs.length,
      overflows: Boolean(story.overflows === true)
    };
  }

  function resolveFixedPageAsset(doc, folder, row, seen, apply) {
    if (!row || !rt.isSafeInt(row.page) || row.page < 1 || row.page > doc.pages.length || seen[row.page] ||
        !/^[a-f0-9]{64}$/.test(row.sourceSha256) || row.name !== "fw-fixed-" + row.sourceSha256 + ".pdf") {
      throw new Error("fixed-page-target-invalid");
    }
    seen[row.page] = true;
    var file = new File(folder.fsName + "/" + row.name);
    if (!file.exists || file.alias || file.parent.fsName !== folder.fsName) throw new Error("fixed-page-asset-unavailable");
    var page = doc.pages.item(row.page - 1);
    var items = page.pageItems;
    var label = "FolioWeave.FixedPage.v1:" + row.sourceSha256;
    var frame = items.length === 1 && items.item(0).label === label ? items.item(0) : null;
    if (!frame && (!apply || items.length !== 0 || page.masterPageItems.length !== 0)) {
      throw new Error("fixed-page-target-occupied:" + row.page);
    }
    return { page: page, number: row.page, frame: frame, file: file, label: label };
  }

  function verifyFixedPageFrame(task, frame) {
    var graphic = frame.allGraphics.length === 1 ? frame.allGraphics[0] : null;
    var link = graphic && graphic.itemLink;
    if (!link || !link.isValid || link.status !== LinkStatus.NORMAL ||
        new File(link.filePath).fsName !== task.file.fsName || graphic.pdfAttributes.pageNumber !== 1) {
      throw new Error("fixed-page-link-mismatch:" + task.number);
    }
    var pageBounds = task.page.bounds, bounds = frame.geometricBounds;
    for (var k = 0; k < 4; k++) {
      if (!rt.isFiniteNum(bounds[k]) || Math.abs(bounds[k] - pageBounds[k]) > 0.25) {
        throw new Error("fixed-page-bounds-mismatch:" + task.number);
      }
    }
  }

  function placeOrVerifyFixedPage(task) {
    var frame = task.frame;
    if (!frame) {
      frame = task.page.rectangles.add({ geometricBounds: task.page.bounds, strokeWeight: 0, label: task.label });
      frame.place(task.file);
      frame.fit(FitOptions.PROPORTIONALLY);
      frame.fit(FitOptions.CENTER_CONTENT);
    }
    verifyFixedPageFrame(task, frame);
    return task.number;
  }

  function handleFixedPageAssets(params) {
    var doc = requireSingleDocTarget(params, "fixed-page-parameters-missing");
    var apply = params.apply === true;
    if ((apply && doc.saved !== false) || (!apply && (!doc.saved || doc.modified))) throw new Error("fixed-page-document-state");
    var folder = new Folder(params.folder);
    if (!folder.exists || folder.alias || folder.name !== "Links" || folder.fsName !== params.folder ||
        !rt.isArray(params.rows) || params.rows.length < 1 || params.rows.length > 500) {
      throw new Error("fixed-page-scope-invalid");
    }
    var tasks = [], seen = {}, pages = [];
    for (var i = 0; i < params.rows.length; i++) tasks.push(resolveFixedPageAsset(doc, folder, params.rows[i], seen, apply));
    var prefs = app.pdfPlacePreferences, oldPage = prefs.pageNumber, oldCrop = prefs.pdfCrop;
    var oldUnit = app.scriptPreferences.measurementUnit;
    try {
      app.scriptPreferences.measurementUnit = MeasurementUnits.POINTS;
      if (apply) { prefs.pageNumber = 1; prefs.pdfCrop = PDFCrop.CROP_MEDIA; }
      for (var j = 0; j < tasks.length; j++) pages.push(placeOrVerifyFixedPage(tasks[j]));
    } finally {
      app.scriptPreferences.measurementUnit = oldUnit;
      if (apply) { prefs.pageNumber = oldPage; prefs.pdfCrop = oldCrop; }
    }
    return { ok: true, operation: "fixed-page-assets", documentId: rt.numericId(doc.id), pages: pages };
  }

  function verifyReopenedTableRow(row, values, ordinal) {
    for (var c = 0; c < values.length; c++) {
      var text = values[c].replace(/\r\n?|\n/g, "\r");
      if (row.cells.item(c).texts.item(0).contents !== text) throw new Error("native-reopened-table-cell-mismatch:" + ordinal + ":" + c);
    }
  }

  function verifyReopenedTable(table, rows, anchor) {
    if (!table || table.storyOffset.index !== anchor || table.rows.length !== rows.length ||
        table.columns.length !== rows[0].length) throw new Error("native-reopened-table-shape-mismatch");
    for (var r = 0; r < rows.length; r++) verifyReopenedTableRow(table.rows.item(r), rows[r], r);
  }

  function appendExpectedFootnote(state, note, prefix, anchor) {
    var nativeNote = state.story.footnotes.item(state.notes);
    var text = note.text.replace(/\r\n?|\n/g, "\r");
    if (!nativeNote || !nativeNote.isValid || nativeNote.storyOffset.index !== anchor ||
        nativeNote.texts.item(0).contents !== prefix + text) throw new Error("native-reopened-footnote-mismatch:" + state.notes);
    state.notes++;
  }

  function findReopenedInlineTextBoxes(story) {
    var boxes = {};
    var items = story.allPageItems;
    for (var i = 0; i < items.length; i++) {
      var frame = items[i];
      if (frame.label !== INLINE_TEXT_BOX_LABEL || frame.parent.parentStory.id !== story.id) continue;
      if (boxes[frame.parent.index]) throw new Error("native-reopened-text-box-ambiguous");
      boxes[frame.parent.index] = frame;
    }
    return boxes;
  }

  function verifyTextBoxPosition(frame, placement, anchor) {
    var settings = frame.anchoredObjectSettings;
    if (frame.textWrapPreferences.textWrapMode !== TextWrapModes.NONE) throw new Error("native-text-box-wrap-mismatch:" + anchor);
    if (!placement) {
      if (settings.anchoredPosition !== AnchorPosition.INLINE_POSITION) throw new Error("native-text-box-inline-mismatch:" + anchor);
      return;
    }
    if (settings.anchoredPosition !== AnchorPosition.ANCHORED ||
        settings.anchorPoint !== AnchorPoint.TOP_LEFT_ANCHOR ||
        settings.horizontalReferencePoint !== AnchoredRelativeTo.COLUMN_EDGE ||
        settings.horizontalAlignment !== HorizontalAlignment.LEFT_ALIGN ||
        settings.verticalReferencePoint !== VerticallyRelativeTo.TOP_OF_LEADING ||
        settings.verticalAlignment !== VerticalAlignment.TOP_ALIGN ||
        settings.pinPosition || settings.spineRelative) throw new Error("native-text-box-reference-mismatch:" + anchor);
    if (Math.abs(settings.anchorXoffset + placement.xPt) > 0.05 ||
        Math.abs(settings.anchorYoffset - placement.yPt) > 0.05) throw new Error("native-text-box-offset-mismatch:" + anchor);
  }

  function verifyTextBoxDecoration(frame, decoration, anchor) {
    if (!decoration) return;
    if (!nativeRgbMatches(frame.fillColor, decoration.fillRgb) || !nativeRgbMatches(frame.strokeColor, decoration.strokeRgb) ||
        Math.abs(frame.strokeWeight - decoration.strokeWidthPt) > 0.05) {
      throw new Error("native-reopened-text-box-paint-mismatch:" + anchor);
    }
    var inset = frame.textFramePreferences.insetSpacing;
    for (var i = 0; i < 4; i++) {
      var actual = rt.isArray(inset) ? inset[i] : inset;
      if (!rt.isFiniteNum(actual) || Math.abs(actual - decoration.insetPt[i]) > 0.05) {
        throw new Error("native-reopened-text-box-inset-mismatch:" + anchor);
      }
    }
  }

  function verifyReopenedInlineTextBox(frame, box, anchor) {
    if (!frame || frame.parentStory.contents !== textBoxBody(box) || frame.overflows !== false) {
      throw new Error("native-reopened-text-box-mismatch:" + anchor);
    }
    verifyTextBoxPosition(frame, box.placement, anchor);
    verifyTextBoxDecoration(frame, box.decoration, anchor);
    var bounds = frame.geometricBounds;
    if (Math.abs(bounds[3] - bounds[1] - box.widthPt) > 0.05 ||
        Math.abs(bounds[2] - bounds[0] - box.heightPt) > 0.05) {
      throw new Error("native-reopened-text-box-bounds-mismatch:" + anchor);
    }
  }

  function appendStructuredParagraph(state, block) {
    var text = typeof block.text === "string" ? block.text : "";
    var body = nativeParagraphText(text);
    var anchors = orderedParagraphAnchors(block);
    var cursor = 0;
    for (var i = 0; i < anchors.length; i++) {
      var item = anchors[i], offset = noteAnchorOffset(text, item.value);
      state.expected += body.slice(cursor, offset);
      var index = state.expected.length;
      if (item.kind === "box") {
        if (!state.boxes) state.boxes = findReopenedInlineTextBoxes(state.story);
        verifyReopenedInlineTextBox(state.boxes[index], item.value, index);
        delete state.boxes[index];
        state.expected += "\uFFFC";
      } else {
        appendExpectedFootnote(state, item.value, state.notePrefix, index);
        state.expected += "\u0004";
      }
      cursor = offset;
    }
    state.expected += body.slice(cursor);
  }

  function expectedStructuredStory(doc, entry) {
    var state = { story: entry.story, expected: "", notes: 0, tables: 0, notePrefix: "\u0004" + String(doc.footnoteOptions.separatorText) };
    for (var i = 0; i < entry.article.blocks.length; i++) {
      var block = entry.article.blocks[i];
      if (i > 0) state.expected += "\r";
      if (block.kind === "table") {
        var table = state.story.tables.item(state.tables++);
        verifyReopenedTable(table, block.rows, state.expected.length);
        state.expected += "\u0016";
      } else {
        appendStructuredParagraph(state, block);
      }
    }
    if (state.tables !== state.story.tables.length || state.notes !== state.story.footnotes.length) {
      throw new Error("native-reopened-structured-count-mismatch");
    }
    if (state.boxes) {
      for (var key in state.boxes) if (Object.prototype.hasOwnProperty.call(state.boxes, key)) {
        throw new Error("native-reopened-text-box-count-mismatch");
      }
    }
    return state.expected;
  }

  function verifyReopenedStory(doc, entry, ordinal) {
    var plain = expectedPlainArticleText(entry.article.blocks);
    var expected = plain === null ? expectedStructuredStory(doc, entry) : plain;
    var actual = entry.story.contents;
    if (actual !== expected && actual !== expected + "\r") {
      throw new Error("native-reopened-story-text-mismatch:" + ordinal);
    }
    if (entry.story.overflows !== false) throw new Error("native-reopened-story-fit-unverified:" + ordinal);
  }

  function handleVerifyReopenedArticleStories(params) {
    if (params.allowUnsaved !== false || !params.expectedPath) throw new Error("native-reopened-target-path-required");
    var doc = requireSingleDocTarget(params, "native-reopened-target-missing");
    if (!doc.saved || doc.modified) throw new Error("native-reopened-target-not-saved");
    var targets = resolveComposeTargets(doc, params.articles).resolvedTargets;
    var oldUnit = app.scriptPreferences.measurementUnit;
    try {
      app.scriptPreferences.measurementUnit = MeasurementUnits.POINTS;
      for (var i = 0; i < targets.length; i++) verifyReopenedStory(doc, targets[i], i + 1);
    } finally {
      app.scriptPreferences.measurementUnit = oldUnit;
    }
    return { ok: true, operation: "verify-reopened-article-stories", documentId: rt.numericId(doc.id), verified: targets.length };
  }

  var R14_HANDLERS = {
    "adjust-story-fit": handleAdjustStoryFit,
    "fixed-page-assets": handleFixedPageAssets,
    "verify-reopened-article-stories": handleVerifyReopenedArticleStories,
    "export-idml-from-indd": handleExportIdmlFromIndd,
    "compose-multi-article": handleComposeMultiArticle,
    "update-toc-and-folios": handleUpdateTocAndFolios,
    "apply-selective-story-revision": handleApplySelectiveStoryRevision
  };

  rt.dispatchR14 = function (op, params, heartbeatPath) {
    if (!Object.prototype.hasOwnProperty.call(R14_HANDLERS, op)) return null;
    return R14_HANDLERS[op](params, heartbeatPath);
  };
})($.global.__fwRuntime);
