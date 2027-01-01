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

  function recomposeFit(ctx) {
    ctx.doc.recompose();
    if (ctx.doc.pages.length !== ctx.pageCount) throw new Error("adjust-fit-page-count-changed");
    if (String(ctx.story.contents) !== ctx.origText) throw new Error("adjust-fit-text-mutated");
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
      ctx.undoStack.push({ kind: "tracking", target: ctx.story, prev: prevTrk });
      ctx.story.texts[0].tracking = trk;
      prevTrk = trk;
      recomposeFit(ctx);
      if (rt.readUniformTracking(ctx.story) !== trk) throw new Error("adjust-fit-tracking-rejected");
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
      recomposeFit(ctx);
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

  function fitFrameEditable(frame) {
    if (!frame || frame.locked !== false) return false;
    if (!frame.itemLayer || frame.itemLayer.locked !== false) return false;
    return isTextFrameVisibleOnLayer(frame) && !isTextFrameOnMaster(frame.parentPage);
  }

  function tryAdjustFitFrameHeight(ctx) {
    if (ctx.maxFrameHeightIncreasePt <= 0) return false;
    var containers = ctx.story.textContainers;
    var lastFrame = containers[containers.length - 1];
    if (!fitFrameEditable(lastFrame)) return false;
    var info = computeLastFrameDelta(lastFrame, ctx.maxFrameHeightIncreasePt);
    if (!info) return false;
    ctx.attempts += 1;
    ctx.undoStack.push({ kind: "frameBounds", target: lastFrame, prev: lastFrame.geometricBounds });
    lastFrame.geometricBounds = [info.fb[0], info.fb[1], info.fb[2] + info.delta, info.fb[3]];
    recomposeFit(ctx);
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

  function restoreFitProperty(edit) {
    if (edit.kind === "tracking") {
      edit.target.texts[0].tracking = edit.prev;
      return rt.readUniformTracking(edit.target) === edit.prev;
    }
    if (edit.kind === "leading") {
      edit.target.leading = edit.prev;
      return edit.target.leading === edit.prev;
    }
    edit.target.geometricBounds = edit.prev;
    return String(rt.roundBounds(edit.target.geometricBounds)) === String(rt.roundBounds(edit.prev));
  }

  function revertFitUndoStack(doc, undoStack, start) {
    if (start === undoStack.length) return;
    var restored = true;
    for (var ui = undoStack.length - 1; ui >= start; ui--) {
      try {
        if (!restoreFitProperty(undoStack[ui])) restored = false;
      } catch (_restoreFailed) { restored = false; }
    }
    if (!restored) throw new Error("adjust-fit-restore-failed");
    undoStack.length = start;
    doc.recompose();
  }

  function tryRunFitStrategies(ctx) {
    // Each receipt names exactly one correction. Keep earlier targets in the
    // batch undo stack, but undo failed strategies on the current story.
    var start = ctx.undoStack.length;
    if (tryAdjustFitTracking(ctx)) return true;
    revertFitUndoStack(ctx.doc, ctx.undoStack, start);
    if (tryAdjustFitLeading(ctx)) return true;
    revertFitUndoStack(ctx.doc, ctx.undoStack, start);
    return tryAdjustFitFrameHeight(ctx);
  }

  function buildFitTargetContext(fitEnv, targetSpec, targetIndex, story) {
    return {
      doc: fitEnv.doc,
      pageCount: fitEnv.pageCount,
      story: story,
      origText: String(story.contents),
      origOverset: story.overflows,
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

  function snapshotFitTargets(fitEnv, targets) {
    for (var i = 0; i < targets.length; i++) {
      var result = evaluateStoryActiveVisibleCheck(fitEnv.doc, targets[i].storyId);
      if (!result.check.isActiveVisible || rt.numericId(result.story.id) !== targets[i].storyId) throw new Error("adjust-fit-story-inactive");
      if (typeof result.story.overflows !== "boolean") throw new Error("adjust-fit-overset-unmeasured");
      fitEnv.snapshots.push(buildFitTargetContext(fitEnv, targets[i], i, result.story));
    }
  }

  function fitSingleTarget(ctx) {
    if (!ctx.origOverset || ctx.story.overflows === false) return;
    if (!tryRunFitStrategies(ctx)) {
      throw new Error("adjust-fit-limit-reached:" + ctx.articlePosition);
    }
  }

  function resolveFitLimit(val, cap) {
    if (typeof val === "undefined") return 0;
    if (!rt.isFiniteNum(val) || val < 0) throw new Error("adjust-fit-limit-invalid");
    return Math.min(val, cap);
  }

  function resolveTrackingLimit(val) {
    if (typeof val === "undefined") return 10;
    if (!rt.isSafeInt(val) || val < 0) throw new Error("adjust-fit-limit-invalid");
    return Math.min(val, 15);
  }

  function validFitStoryId(t) {
    if (!t || typeof t.storyId !== "string") return false;
    return /^[1-9][0-9]*$/.test(t.storyId) && rt.isSafeInt(Number(t.storyId));
  }

  function registerFitTarget(t, index, seen) {
    if (!validFitStoryId(t)) throw new Error("adjust-fit-scope-invalid");
    var position = typeof t.position === "undefined" ? index + 1 : t.position;
    if (!rt.isSafeInt(position) || position < 1) throw new Error("adjust-fit-scope-invalid");
    if (seen["s" + t.storyId] || seen["p" + position]) throw new Error("adjust-fit-scope-invalid");
    seen["s" + t.storyId] = true;
    seen["p" + position] = true;
  }

  function assertValidFitTargetArray(targets) {
    if (!rt.isArray(targets) || targets.length < 1) throw new Error("adjust-fit-scope-invalid");
    if (targets.length > 100) throw new Error("adjust-fit-scope-invalid");
    var seen = {};
    for (var i = 0; i < targets.length; i++) registerFitTarget(targets[i], i, seen);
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

  function verifyFitSnapshots(env, restored) {
    if (env.doc.pages.length !== env.pageCount) throw new Error("adjust-fit-page-count-changed");
    for (var si = 0; si < env.snapshots.length; si++) {
      var ctx = env.snapshots[si];
      if (String(ctx.story.contents) !== ctx.origText) throw new Error("adjust-fit-text-mutated");
      if (ctx.story.overflows !== (restored ? ctx.origOverset : false)) throw new Error("adjust-fit-overset-changed");
    }
  }

  function handleAdjustStoryFit(params) {
    var doc = validateAdjustFitScope(params);
    var docId = rt.numericId(doc.id);
    var savedUnit = app.scriptPreferences.measurementUnit;
    var fitEnv = {
      doc: doc,
      pageCount: doc.pages.length,
      maxTrackingReduction: resolveTrackingLimit(params.maxTrackingReduction),
      maxLeadingReductionPt: resolveFitLimit(params.maxLeadingReductionPt, 1.5),
      maxFrameHeightIncreasePt: resolveFitLimit(params.maxFrameHeightIncreasePt, 18),
      undoStack: [],
      snapshots: [],
      adjustments: []
    };
    snapshotFitTargets(fitEnv, params.targets);
    try {
      app.scriptPreferences.measurementUnit = MeasurementUnits.POINTS;
      for (var i = 0; i < fitEnv.snapshots.length; i++) fitSingleTarget(fitEnv.snapshots[i]);
      verifyFitSnapshots(fitEnv, false);
      return { ok: true, operation: "adjust-story-fit", capturedAt: rt.isoNow(), documentId: docId, rolledBack: false, adjustments: fitEnv.adjustments };
    } catch (err) {
      revertFitUndoStack(doc, fitEnv.undoStack, 0);
      verifyFitSnapshots(fitEnv, true);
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

  function placementInventory(doc, names) {
    var remaining = {}, i;
    if (!rt.isArray(names) || names.length !== doc.links.length) throw new Error("recovery-placement-count");
    for (i = 0; i < names.length; i++) {
      var name = names[i];
      if (!/^Links\/fw-(fixed-)?[a-f0-9]{64}\.(png|jpg|tif|psd|ai|eps|pdf)$/.test(name)) throw new Error("recovery-placement-name");
      remaining[name] = (remaining[name] || 0) + 1;
    }
    return remaining;
  }

  function recoverLink(link, root, remaining, repair) {
    var key = "Links/" + link.name;
    if (!remaining[key]) throw new Error("recovery-placement-unknown");
    remaining[key]--;
    var file = new File(root + "/" + key);
    if (!file.exists) throw new Error("recovery-link-absent");
    if (repair) {
      link.relink(file);
      link.update();
      return;
    }
    if (link.status !== LinkStatus.NORMAL || rt.localLinkFile(link).fsName !== file.fsName) {
      throw new Error("recovery-link-unverified");
    }
  }

  function recoveredPlacements(doc, root, names, repair) {
    var remaining = placementInventory(doc, names), i;
    for (i = doc.links.length - 1; i >= 0; i--) recoverLink(doc.links.item(i), root, remaining, repair);
    doc.recompose();
    for (i = 0; i < doc.stories.length; i++) {
      if (doc.stories.item(i).overflows) throw new Error("recovery-overset");
    }
  }

  function handleExportIdmlFromIndd(params, heartbeatPath) {
    var io = validateExportIdmlInputs(params);
    rt.writeHeartbeat(heartbeatPath, "opening-indd-for-idml-export", { sourceInddPath: params.sourceInddPath });
    var doc = null;
    try {
      doc = app.open(io.srcFile, false);
      assertOpenedDocExportable(doc);
      if (params.recoveryPlacements) {
        var output = new File(io.srcFile.parent.fsName + "/recovered.indd");
        if (output.exists) throw new Error("recovery-output-exists");
        recoveredPlacements(doc, io.srcFile.parent.fsName, params.recoveryPlacements, true);
        doc.save(output);
        doc.close(SaveOptions.NO);
        doc = app.open(output, false);
        assertOpenedDocExportable(doc);
        recoveredPlacements(doc, output.parent.fsName, params.recoveryPlacements, false);
      }
      rt.writeHeartbeat(heartbeatPath, "exporting-idml-from-indd", { destinationIdmlPath: params.destinationIdmlPath });
      doc.exportFile(EXPORT_IDML, io.outFile, false);
      if (!io.outFile.exists) throw new Error("idml-export-file-not-created");
      var result = buildExportIdmlResult(doc, io, params);
      if (params.recoveryPlacements) result.recoveryVerified = true;
      return result;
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

  function nativeParagraphText(text) {
    return text.replace(/\r\n?|\n/g, "\u2028");
  }

  function nativeMultilineText(text) {
    return text.replace(/\r\n?|\n/g, "\r");
  }

  function isWordBoundary(text, offset) {
    if (!rt.isSafeInt(offset)) return false;
    if (offset < 0 || offset > text.length) return false;
    var code = text.charCodeAt(offset);
    if (code >= 0xDC00 && code <= 0xDFFF) return false;
    return offset === 0 || text.slice(offset - 1, offset + 1) !== "\r\n";
  }

  function isWordFlag(value) {
    return typeof value === "undefined" || value === true;
  }

  function hasValidEmphasis(span) {
    if (span.hyperlink && (typeof span.hyperlink !== "string" || !/^https?:\/\/[^\s]+$/i.test(span.hyperlink) || span.hyperlink.length > 2048)) return false;
    if (span.style && (typeof span.style !== "string" || span.style.length > 128)) return false;
    if (!isWordFlag(span.bold) || !isWordFlag(span.italic)) return false;
    if (!isWordFlag(span.underline)) return false;
    if (typeof span.position !== "undefined") return span.position === "superscript" || span.position === "subscript";
    return span.bold || span.italic || span.underline || span.style || span.hyperlink;
  }

  function validWordSpan(text, span, previousEnd) {
    if (!span || !hasValidEmphasis(span)) return false;
    if (!isWordBoundary(text, span.startUtf16) || !isWordBoundary(text, span.endUtf16)) return false;
    return span.startUtf16 >= previousEnd && span.startUtf16 < span.endUtf16;
  }

  function assertWordEmphasis(text, spans) {
    if (typeof spans === "undefined") return;
    if (typeof text !== "string" || !rt.isArray(spans)) throw new Error("native-word-emphasis-invalid");
    var end = 0;
    for (var i = 0; i < spans.length; i++) {
      var span = spans[i];
      if (!validWordSpan(text, span, end)) throw new Error("native-word-emphasis-invalid:" + i);
      end = span.endUtf16;
    }
  }

  function sameIndex(offset) { return offset; }

  // Map only boundaries of complete UTF-16 pairs. A host may count a pair as one Character.
  function collapsedIndex(text, pattern) {
    var removed = [], match;
    while ((match = pattern.exec(text)) !== null) removed.push(match.index + 2);
    if (!removed.length) return sameIndex;
    return function (offset) {
      var low = 0, high = removed.length;
      while (low < high) {
        var mid = Math.floor((low + high) / 2);
        if (removed[mid] <= offset) low = mid + 1;
        else high = mid;
      }
      return offset - low;
    };
  }

  function nativeCharacterIndex(text, count) {
    if (text.length === count) return sameIndex;
    var index = collapsedIndex(text, /[\uD800-\uDBFF][\uDC00-\uDFFF]/g);
    if (index(text.length) !== count) throw new Error("native-word-character-count-mismatch");
    return index;
  }

  function assertEmphasisValue(value, expected) {
    var values = rt.isArray(value) ? value : [value];
    if (!values.length) throw new Error("native-word-emphasis-mismatch");
    for (var i = 0; i < values.length; i++) {
      if (values[i] !== expected) throw new Error("native-word-emphasis-mismatch");
    }
  }

  function fontEmphasis(style) {
    var name = String(style).toLowerCase().replace(/[\s-]/g, "");
    return { bold: /^bold(italic|oblique)?$/.test(name), italic: /(italic|oblique)$/.test(name) };
  }

  function wordFontStyle(current, span) {
    var attrs = fontEmphasis(current);
    var bold = Boolean(span.bold || attrs.bold), italic = Boolean(span.italic || attrs.italic);
    if (bold === attrs.bold && italic === attrs.italic) return current;
    if (!bold) return "Italic";
    return italic ? "Bold Italic" : "Bold";
  }

  function checkWordFont(range, span, apply) {
    var raw = range.fontStyle;
    var names = rt.isArray(raw) ? raw : [raw];
    if (!names.length) throw new Error("native-word-emphasis-mismatch");
    var wanted = wordFontStyle(names[0], span);
    for (var i = 1; i < names.length; i++) {
      if (wordFontStyle(names[i], span) !== wanted) throw new Error("native-word-emphasis-mixed-face");
    }
    if (apply) range.fontStyle = wanted;
    assertEmphasisValue(range.fontStyle, wanted);
  }

  function wordProperty(range, key, expected, apply) {
    if (apply) range[key] = expected;
    assertEmphasisValue(range[key], expected);
  }

  function checkWordLink(range, url, apply) {
    var doc = app.documents.item(0);
    if (apply) {
      var source = doc.hyperlinkTextSources.add(range);
      var dest = doc.hyperlinkURLDestinations.add(url);
      doc.hyperlinks.add(source, dest);
    }
    var found = range.findHyperlinks();
    var group = found.length === 1 ? found[0] : null;
    var src = group && group.length === 1 ? group[0] : null;
    if (!src || src.sourceText.characters.length !== range.characters.length) throw new Error("native-word-link-range");
    for (var i = 0; i < doc.hyperlinks.length; i++) {
      var link = doc.hyperlinks.item(i);
      if (link.source.id === src.id && link.destination.destinationURL === url) return;
    }
    throw new Error("native-word-link-target");
  }

  function checkWordStyle(range, name, apply) {
    var styles = app.documents.item(0).allCharacterStyles, style = null;
    for (var i = 0; i < styles.length; i++) {
      if (styles[i].name !== name) continue;
      if (style) throw new Error("native-word-style-ambiguous");
      style = styles[i];
    }
    if (!style) throw new Error("native-word-style-unavailable");
    if (apply) range.appliedCharacterStyle = style;
    if (range.characters.item(0).appliedCharacterStyle.id !== style.id) throw new Error("native-word-style-changed");
  }

  function checkWordRange(range, span, apply) {
    if (span.style) checkWordStyle(range, span.style, apply);
    if (span.hyperlink) checkWordLink(range, span.hyperlink, apply);
    if (span.bold || span.italic) checkWordFont(range, span, apply);
    if (span.underline) wordProperty(range, "underline", true, apply);
    if (span.position) {
      var position = span.position === "superscript" ? Position.SUPERSCRIPT : Position.SUBSCRIPT;
      wordProperty(range, "position", position, apply);
    }
  }

  // Anchors consume native characters but never belong to a Word emphasis span.
  function visitWordSpan(ctx, span) {
    var start = span.startUtf16;
    while (start < span.endUtf16) {
      while (ctx.anchor < ctx.anchors.length && ctx.anchors[ctx.anchor].value.anchorUtf16 <= start) ctx.anchor++;
      var next = ctx.anchors[ctx.anchor];
      var end = next ? Math.min(next.value.anchorUtf16, span.endUtf16) : span.endUtf16;
      var shift = ctx.prefix + ctx.anchor;
      var first = ctx.nativeIndex(ctx.sourceIndex(start) + shift);
      var last = ctx.nativeIndex(ctx.sourceIndex(end) + shift) - 1;
      checkWordRange(ctx.characters.itemByRange(first, last), span, ctx.apply);
      start = end;
    }
  }

  function wordEmphasis(target, source, spans, options) {
    if (!spans || !spans.length) return;
    var ctx = {
      characters: target.characters, nativeIndex: nativeCharacterIndex(target.contents, target.characters.length),
      sourceIndex: collapsedIndex(source, /\r\n/g), anchor: 0,
      anchors: options.anchors || [], prefix: options.prefix || 0, apply: options.apply
    };
    for (var i = 0; i < spans.length; i++) visitWordSpan(ctx, spans[i]);
  }

  function gridCell(table, block, row, column) {
    var cells = table.rows.item(row).cells;
    if (!block.merges) return cells.item(column);
    for (var c = 0; c < cells.length; c++) {
      if (cells.item(c).parentColumn.index === column) return cells.item(c);
    }
    throw new Error("native-grid-cell-missing");
  }

  function mergeGrid(table, block) {
    var spans = block.merges || [];
    for (var i = spans.length - 1; i >= 0; i--) {
      var m = spans[i];
      var first = gridCell(table, block, m.row, m.column);
      var last = gridCell(table, block, m.row + m.height - 1, m.column + m.width - 1);
      first.merge(last);
    }
  }

  function registerSpanRow(grid, values, r, m) {
    for (var c = m.column; c < m.column + m.width; c++) {
      var key = r + ":" + c;
      if (grid[key]) throw new Error("native-grid-overlap");
      grid[key] = m;
      if ((r !== m.row || c !== m.column) && values[c] !== "") throw new Error("native-grid-hidden-content");
    }
  }

  function registerSpan(grid, block, m) {
    if (!m || !rt.isSafeInt(m.row) || !rt.isSafeInt(m.column) || !rt.isSafeInt(m.width) || !rt.isSafeInt(m.height) ||
          m.row < 0 || m.column < 0 || m.height < 1 || m.width < 1 || m.width + m.height < 3 ||
          m.row + m.height > block.rows.length || m.column + m.width > block.rows[0].length ||
          (m.row < block.headerRows && m.row + m.height > block.headerRows)) throw new Error("native-grid-invalid");
    for (var r = m.row; r < m.row + m.height; r++) registerSpanRow(grid, block.rows[r], r, m);
  }

  function tableGrid(block) {
    var grid = {};
    if (typeof block.merges === "undefined") return grid;
    if (!boundedArray(block.merges, 1, 100000)) throw new Error("native-grid-limit");
    for (var i = 0; i < block.merges.length; i++) {
      registerSpan(grid, block, block.merges[i]);
    }
    return grid;
  }

  function wordTableEmphasis(table, block, apply, templateFont) {
    var cells = block.cellEmphasis || [];
    for (var i = 0; i < cells.length; i++) {
      var cell = cells[i];
      var nativeText = gridCell(table, block, cell.row, cell.column).texts.item(0);
      if (apply && templateFont) nativeText.appliedFont = templateFont;
      wordEmphasis(nativeText, block.rows[cell.row][cell.column], cell.emphasis, {
        apply: apply, anchors: tableAnchors(block, cell.row, cell.column)
      });
    }
  }

  function populateTableRow(tbl, rowIndex, rowData, block) {
    for (var column = 0; column < rowData.length; column++) {
      var cell = tbl.rows.item(rowIndex).cells.item(column);
      if (block.merges && column >= tbl.rows.item(rowIndex).cells.length) break;
      var sourceColumn = block.merges ? cell.parentColumn.index : column;
      var expected = nativeMultilineText(rowData[sourceColumn]);
      cell.contents = expected;
      if (tbl.rows.item(rowIndex).cells.item(column).texts.item(0).contents !== expected) throw new Error("native-table-cell-readback-mismatch:" + rowIndex + ":" + column);
    }
  }

  function tableAnchors(block, row, column) {
    var anchors = [], list = block.nested || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].row === row && list[i].column === column) anchors.push({value:list[i]});
    }
    return anchors;
  }

  function insertTableIntoStory(story, block, addLeadingBreak) {
    if (addLeadingBreak) story.insertionPoints.item(-1).contents = "\r";
    insertAtPoint(story.insertionPoints.item(-1), block, story.characters.length ? story.characters.item(0).appliedFont : null);
  }

  function insertAtPoint(point, block, templateFont) {
    var rows = block.rows;
    var tbl = point.tables.add({ bodyRowCount: rows.length - (block.headerRows || 0), headerRowCount: block.headerRows || 0, columnCount: rows[0].length });
    mergeGrid(tbl, block);
    for (var row = 0; row < rows.length; row++) populateTableRow(tbl, row, rows[row], block);
    if (block.headerRows) {
      if (tbl.headerRowCount !== block.headerRows || tbl.rows.length !== rows.length) throw new Error("native-table-header-mismatch");
    }
    var children = block.nested || [];
    for (var n = children.length - 1; n >= 0; n--) {
      var child = children[n];
      var cell = gridCell(tbl, block, child.row, child.column);
      var text = cell.texts.item(0);
      var offset = nativeCharacterIndex(text.contents, text.characters.length)(child.anchorUtf16);
      insertAtPoint(cell.insertionPoints.item(offset), child.table, templateFont);
    }
    wordTableEmphasis(tbl, block, true, templateFont);
  }

  function verifyNoteAnchorPrefix(story, start, offset, expectedPrefix) {
    if (offset === 0) return;
    var prefix = story.characters.itemByRange(start, start + offset - 1).contents;
    if ((rt.isArray(prefix) ? prefix.join("") : prefix) !== expectedPrefix) {
      throw new Error("native-footnote-anchor-readback-mismatch");
    }
  }

  function insertWordEndnote(story, index, point) {
    var before = story.characters.length;
    var note = point.createEndnote();
    // InDesign may insert one extra space after the new reference.
    if (story.characters.length === before + 2 && story.characters.item(index + 1).contents === " ") {
      story.characters.item(index + 1).remove();
    }
    if (story.characters.length !== before + 1 || note.storyOffset.index !== index) throw new Error("native-endnote-anchor-mismatch");
    return note;
  }

  function verifyWordNoteStart(doc, note, apply) {
    if (typeof note.startAt === "undefined") return;
    if (!rt.isSafeInt(note.startAt) || note.startAt < 1 || note.startAt > 999) throw new Error("invalid-note-start");
    var end = note.kind === "endnote";
    var options = end ? doc.endnoteOptions : doc.footnoteOptions;
    var key = end ? "startEndnoteNumberAt" : "startAt";
    if (apply && options[key] !== note.startAt) {
      for (var i=0; i<doc.stories.length; i++) {
        var story = doc.stories.item(i);
        if ((end ? story.endnotes : story.footnotes).length) throw new Error("conflicting-note-numbering");
      }
      options[key] = note.startAt;
    }
    if (options[key] !== note.startAt) throw new Error("note-numbering-mismatch");
  }

  function placeAnchoredFootnote(story, index, note) {
    verifyWordNoteStart(app.documents.item(0),note,true);
    var point = story.insertionPoints.item(index);
    var item = note.kind === "endnote" ? insertWordEndnote(story, index, point) : point.footnotes.add();
    var noteText = nativeMultilineText(note.text);
    var initial = item.texts.item(0).contents;
    if (typeof initial !== "string" || initial.charCodeAt(0) !== 4) throw new Error("native-footnote-marker-unavailable");
    item.texts.item(0).insertionPoints.item(-1).contents = noteText;
    if (item.storyOffset.index !== index || item.texts.item(0).contents !== initial + noteText) {
      throw new Error("native-footnote-text-readback-mismatch");
    }
    // The default endnote style can point to an uninstalled Adobe font.
    // Inherit the template family only when it cannot supply an installed face.
    if (note.kind === "endnote") {
      var body = item.texts.item(0);
      if (note.emphasis && note.emphasis.length) body.appliedFont = story.characters.item(0).appliedFont;
    }
    wordEmphasis(item.texts.item(0), note.text, note.emphasis, { apply: true, prefix: initial.length });
  }

  var INLINE_TEXT_BOX_LABEL = "FolioWeave.InlineTextBox.v1";

  function orderedParagraphAnchors(block) {
    var anchors = [];
    var notes = block.footnotes || [], boxes = block.textBoxes || [];
    for (var i = 0; i < notes.length; i++) anchors.push({ kind: "note", value: notes[i], sourceOrder: i });
    for (var j = 0; j < boxes.length; j++) anchors.push({ kind: "box", value: boxes[j], sourceOrder: notes.length + j });
    return anchors.sort(function (a, b) {
      return a.value.anchorUtf16 - b.value.anchorUtf16 || a.sourceOrder - b.sourceOrder;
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
    if (!color || !color.isValid) return false;
    if (color.space !== ColorSpace.RGB || color.model !== ColorModel.PROCESS) return false;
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

  function placeAnchoredTextBox(story, index, box) {
    var frame = story.insertionPoints.item(index).textFrames.add({
      geometricBounds: ["0 pt", "0 pt", box.heightPt + " pt", box.widthPt + " pt"],
      label: INLINE_TEXT_BOX_LABEL
    });
    applyTextBoxPosition(frame, box.placement);
    applyTextBoxDecoration(frame, box.decoration);
    frame.contents = textBoxBody(box);
    if (frame.parent.index !== index || frame.parentStory.contents !== textBoxBody(box)) {
      throw new Error("native-text-box-readback-mismatch");
    }
    wordEmphasis(frame.parentStory, textBoxBody(box), box.emphasis, { apply: true });
  }

  function appendParagraphBlock(story, block, addLeadingBreak, pending) {
    var text = typeof block.text === "string" ? block.text : "";
    var body = nativeParagraphText(text);
    var start = story.insertionPoints.item(-1).index + (addLeadingBreak ? 1 : 0);
    story.insertionPoints.item(-1).contents = (addLeadingBreak ? "\r" : "") + body;
    var anchors = orderedParagraphAnchors(block);
    if (!anchors.length) return;
    var toIndex = nativeCharacterIndex(body, story.insertionPoints.item(-1).index - start);
    pending.push({ anchors: anchors, start: start, toIndex: toIndex, text: text });
  }

  function placeParagraphAnchors(story, paragraph) {
    var anchors = paragraph.anchors, start = paragraph.start;
    var toIndex = paragraph.toIndex, text = paragraph.text;
    for (var i = anchors.length - 1; i >= 0; i--) {
      var item = anchors[i], prefix = nativeParagraphText(text.slice(0, item.value.anchorUtf16));
      var offset = toIndex(prefix.length);
      verifyNoteAnchorPrefix(story, start, offset, prefix);
      if (item.kind === "box") placeAnchoredTextBox(story, start + offset, item.value);
      else placeAnchoredFootnote(story, start + offset, item.value);
    }
  }

  function uniqueStyleNames(all) {
    var byName = {};
    for (var i = 0; i < all.length; i++) {
      var key = "$" + all[i].name;
      byName[key] = Object.prototype.hasOwnProperty.call(byName, key) ? null : all[i];
    }
    return byName;
  }

  function exactParagraphStyles(doc, article) {
    if (article.requireExactParagraphStyles !== true) return null;
    var byName = uniqueStyleNames(doc.allParagraphStyles), resolved = [];
    for (var j = 0; j < article.blocks.length; j++) {
      var name = article.blocks[j].styleName;
      if (typeof name === "undefined") continue;
      var style = typeof name === "string" && name ? byName["$" + name] : null;
      if (!style || !style.isValid) throw new Error("native-word-paragraph-style-unresolved:" + j);
      resolved[j] = style;
    }
    return resolved;
  }

  function applyLegacyParagraphStyles(doc, art, block, para) {
    var mapped = block.styleName || (block.styleRole && art.paragraphStyleMap ? art.paragraphStyleMap[block.styleRole] : null);
    var style = mapped ? resolveNamedStyle(doc.paragraphStyles, "ParagraphStyle/", mapped) : null;
    if (style) para.appliedParagraphStyle = style;
    applyInlineRunStyles(doc, para, block.inlineRuns, art.characterStyleMap || null);
  }

  function wordParagraphFormatting(entry, index, block, apply) {
    var para = entry.story.paragraphs.item(index);
    var style = entry.styles && entry.styles[index];
    if (style) {
      if (apply) para.appliedParagraphStyle = style;
      if (!para.appliedParagraphStyle || para.appliedParagraphStyle.id !== style.id) {
        throw new Error("native-word-paragraph-style-mismatch:" + index);
      }
    }
    wordEmphasis(para, block.text, block.emphasis, { apply: apply, anchors: orderedParagraphAnchors(block) });
  }

  function applyArticleFormatting(doc, entry, preserve) {
    var art = entry.article, legacy = !preserve && !entry.styles;
    for (var i = 0; i < art.blocks.length; i++) {
      var block = art.blocks[i];
      if (block.kind === "table") continue;
      if (legacy && i < entry.story.paragraphs.length) {
        applyLegacyParagraphStyles(doc, art, block, entry.story.paragraphs.item(i));
      }
      if (entry.styles || block.emphasis) wordParagraphFormatting(entry, i, block, true);
    }
  }

  function isTableBlockReady(block) {
    if (block.kind !== "table") return false;
    return rt.isArray(block.rows) && block.rows.length > 0;
  }

  function insertComposeBlocks(story, blocks) {
    var pending = [];
    for (var bi = 0; bi < blocks.length; bi++) {
      var block = blocks[bi];
      if (isTableBlockReady(block)) insertTableIntoStory(story, block, bi > 0);
      else appendParagraphBlock(story, block, bi > 0, pending);
    }
    // Insert markers last so a terminal superscript cannot style the next
    // paragraph. Descending offsets remain valid after each insertion.
    for (var i = pending.length - 1; i >= 0; i--) placeParagraphAnchors(story, pending[i]);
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
      insertComposeBlocks(story, art.blocks);
    }
    applyArticleFormatting(doc, opts.entry, preserve);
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

  function boundedArray(value, min, max) {
    return rt.isArray(value) && value.length >= min && value.length <= max;
  }

  function boundedNumber(value, min, max) {
    return rt.isFiniteNum(value) && value >= min && value <= max;
  }

  function assertTableBlockShape(block, index) {
    if (!isTableBlockReady(block) || !boundedArray(block.rows[0], 1, Infinity)) {
      throw new Error("native-table-shape-invalid:" + index);
    }
    var count = block.headerRows;
    if (typeof count !== "undefined" && (typeof count !== "number" || count !== Math.floor(count) || count < 1 || count >= block.rows.length)) throw new Error("native-table-header-invalid");
    var width = block.rows[0].length;
    for (var row = 0; row < block.rows.length; row++) assertTableRowShape(block.rows[row], width, index, row);
  }

  function validCellEmphasis(item, rows) {
    if (!item || !rt.isArray(item.emphasis)) return false;
    if (!rt.isSafeInt(item.row) || !rt.isSafeInt(item.column)) return false;
    if (item.row < 0 || item.row >= rows.length) return false;
    return item.column >= 0 && item.column < rows[item.row].length;
  }

  function assertTableEmphasis(block, index) {
    if (typeof block.emphasis !== "undefined") throw new Error("native-word-table-emphasis-invalid");
    if (typeof block.cellEmphasis === "undefined") return;
    if (!rt.isArray(block.cellEmphasis)) throw new Error("native-word-table-emphasis-invalid");
    var seen = {};
    for (var i = 0; i < block.cellEmphasis.length; i++) {
      var item = block.cellEmphasis[i];
      if (!validCellEmphasis(item, block.rows)) throw new Error("native-word-table-emphasis-invalid:" + index);
      var key = item.row + ":" + item.column;
      if (seen[key]) throw new Error("native-word-table-emphasis-duplicate:" + index);
      seen[key] = true;
      assertWordEmphasis(block.rows[item.row][item.column], item.emphasis);
    }
  }

  function assertFootnoteAnchors(block, index) {
    if (typeof block.footnotes === "undefined") return;
    if (!rt.isArray(block.footnotes)) throw new Error("native-footnote-shape-invalid:" + index);
    for (var j = 0; j < block.footnotes.length; j++) {
      var note = block.footnotes[j];
      if (!note || typeof note.text !== "string") throw new Error("native-footnote-shape-invalid:" + index);
      if (!isWordBoundary(block.text, note.anchorUtf16)) {
        throw new Error("native-footnote-anchor-invalid:" + index + ":" + j);
      }
      if (typeof note.kind !== "undefined" && note.kind !== "endnote") throw new Error("native-note-kind-invalid");
      assertWordEmphasis(note.text, note.emphasis);
    }
  }

  function assertTextBoxPlacement(placement, index) {
    if (typeof placement === "undefined") return;
    if (!placement || placement.kind !== "column-leading-offset") throw new Error("native-text-box-position-invalid:" + index);
    if (!boundedNumber(placement.xPt, -2000, 2000) || !boundedNumber(placement.yPt, -2000, 2000)) {
      throw new Error("native-text-box-position-invalid:" + index);
    }
  }

  function assertTextBoxDecoration(decoration, index) {
    if (typeof decoration === "undefined") return;
    if (!decoration || !boundedArray(decoration.insetPt, 4, 4)) throw new Error("native-text-box-decoration-invalid:" + index);
    if (!boundedNumber(decoration.strokeWidthPt, 0, 50)) throw new Error("native-text-box-decoration-invalid:" + index);
    if (!/^[A-F0-9]{6}$/.test(decoration.fillRgb) || !/^[A-F0-9]{6}$/.test(decoration.strokeRgb)) {
      throw new Error("native-text-box-decoration-invalid:" + index);
    }
    for (var i = 0; i < 4; i++) {
      if (!boundedNumber(decoration.insetPt[i], 0, 100)) {
        throw new Error("native-text-box-inset-invalid:" + index);
      }
    }
  }

  function assertInlineBoxShape(box, index) {
    if (!box || !boundedArray(box.paragraphs, 1, 512)) throw new Error("native-text-box-shape-invalid:" + index);
    if (!boundedNumber(box.widthPt, Number.MIN_VALUE, 2000) || !boundedNumber(box.heightPt, Number.MIN_VALUE, 2000)) {
      throw new Error("native-text-box-shape-invalid:" + index);
    }
    for (var i = 0; i < box.paragraphs.length; i++) {
      if (typeof box.paragraphs[i] !== "string") throw new Error("native-text-box-text-invalid:" + index);
    }
  }

  function assertTextBoxAnchors(block, index) {
    if (typeof block.textBoxes === "undefined") return;
    if (!boundedArray(block.textBoxes, 0, 128)) {
      throw new Error("native-text-box-shape-invalid:" + index);
    }
    for (var i = 0; i < block.textBoxes.length; i++) {
      var box = block.textBoxes[i];
      assertInlineBoxShape(box, index);
      assertTextBoxPlacement(box.placement, index);
      assertTextBoxDecoration(box.decoration, index);
      assertWordEmphasis(textBoxBody(box), box.emphasis);
      if (!isWordBoundary(block.text, box.anchorUtf16)) {
        throw new Error("native-text-box-anchor-invalid:" + index);
      }
    }
  }

  function assertArticleEntryShape(art, ai) {
    if (!art || !art.targetStoryId) throw new Error("compose-article-entry-invalid:" + ai);
    if (!rt.isArray(art.blocks) || art.blocks.length === 0) throw new Error("compose-article-entry-invalid:" + ai);
    for (var bi = 0; bi < art.blocks.length; bi++) assertComposeBlock(art.blocks[bi], bi);
  }

  function assertNestedTables(block, depth) {
    if (typeof block.nested === "undefined") return;
    if (depth >= 8 || !boundedArray(block.nested, 1, 4096)) throw new Error("native-nested-table-limit");
    var previous = {};
    for (var i = 0; i < block.nested.length; i++) {
      var part = block.nested[i];
      if (!part || !rt.isSafeInt(part.row) || !rt.isSafeInt(part.column)) throw new Error("native-nested-cell");
      var row = block.rows[part.row], text = row && row[part.column];
      var key = part.row + ":" + part.column;
      if (typeof text !== "string" || !isWordBoundary(text, part.anchorUtf16) ||
          part.anchorUtf16 <= previous[key] || !part.table || part.table.kind !== "table") throw new Error("native-nested-anchor");
      previous[key] = part.anchorUtf16;
      assertComposeBlock(part.table, i, depth + 1);
    }
  }

  function assertComposeBlock(block, index, depth) {
    if (!block || typeof block !== "object") throw new Error("compose-block-invalid:" + index);
    if (block.kind === "table") {
      assertTableBlockShape(block, index);
      tableGrid(block);
      assertTableEmphasis(block, index);
      assertNestedTables(block, depth || 0);
      return;
    }
    if (typeof block.cellEmphasis !== "undefined") throw new Error("native-word-table-emphasis-invalid:" + index);
    var hasAnchors = block.footnotes || block.textBoxes;
    if (hasAnchors && typeof block.text !== "string") throw new Error("native-word-anchor-shape-invalid:" + index);
    assertWordEmphasis(block.text, block.emphasis);
    assertFootnoteAnchors(block, index);
    assertTextBoxAnchors(block, index);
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
      resolvedTargets.push({ article: art, story: evalRes.story, styles: exactParagraphStyles(doc, art) });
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

  function handleUpdateTocAndFolios(params, heartbeatPath) {
    if (typeof __FW_TOC_PATH !== "string" || !__FW_TOC_PATH) throw new Error("toc-module-unavailable");
    var tocFile = new File(__FW_TOC_PATH);
    if (!tocFile.exists) throw new Error("toc-module-unavailable");
    rt.tocHost = {
      evaluateStoryActiveVisibleCheck: evaluateStoryActiveVisibleCheck,
      isTextFrameOnMaster: isTextFrameOnMaster,
      requireSingleDocTarget: requireSingleDocTarget,
      resolveNativeStoryAnchor: resolveNativeStoryAnchor
    };
    $.evalFile(tocFile);
    return rt.handleUpdateTocAndFolios(params, heartbeatPath);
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

  var FIXED_PAGE_LABEL = "FolioWeave.FixedPage.v1:";

  function fixedPageRowValid(row, scope) {
    if (!row || !rt.isSafeInt(row.page)) return false;
    if (row.page < 1 || row.page > scope.pages.length) return false;
    if (scope.seen[row.page] || !/^[a-f0-9]{64}$/.test(row.sourceSha256)) return false;
    return row.name === "fw-fixed-" + row.sourceSha256 + ".pdf";
  }

  function resolveFixedPageAsset(scope, row) {
    if (!fixedPageRowValid(row, scope)) throw new Error("fixed-page-target-invalid");
    scope.seen[row.page] = true;
    var file = new File(scope.folder.fsName + "/" + row.name);
    if (!file.exists || file.alias) throw new Error("fixed-page-asset-unavailable");
    if (file.parent.fsName !== scope.folder.fsName) throw new Error("fixed-page-asset-unavailable");
    var page = scope.pages.item(row.page - 1), items = page.pageItems;
    var label = FIXED_PAGE_LABEL + row.sourceSha256;
    var frame = items.length === 1 && items.item(0).label === label ? items.item(0) : null;
    var available = frame || (scope.apply && items.length === 0);
    if (!available || page.masterPageItems.length !== 0) throw new Error("fixed-page-target-occupied:" + row.page);
    return { page: page, number: row.page, frame: frame, file: file, label: label };
  }

  function fixedFrameIds(tasks) {
    var allowed = {};
    for (var i = 0; i < tasks.length; i++) {
      var frame = tasks[i].frame;
      if (frame) allowed["item-" + frame.id] = true;
    }
    return allowed;
  }

  function rejectStaleFixedPages(doc, tasks) {
    var allowed = fixedFrameIds(tasks), items = doc.allPageItems;
    for (var j = 0; j < items.length; j++) {
      var item = items[j];
      if (String(item.label).indexOf(FIXED_PAGE_LABEL) !== 0) continue;
      if (!allowed["item-" + item.id]) throw new Error("fixed-page-stale-label");
    }
  }

  function verifyFixedPageLink(task, frame) {
    var error = "fixed-page-link-mismatch:" + task.number;
    if (frame.allGraphics.length !== 1) throw new Error(error);
    var graphic = frame.allGraphics[0], link = graphic.itemLink;
    if (!link || !link.isValid) throw new Error(error);
    if (link.status !== LinkStatus.NORMAL || graphic.pdfAttributes.pageNumber !== 1) throw new Error(error);
    var observed = rt.localLinkFile(link);
    var match = /^fw-fixed-([a-f0-9]{64})\.pdf$/.exec(observed.name);
    if (!match || observed.fsName !== task.file.fsName) throw new Error(error);
    if (FIXED_PAGE_LABEL + match[1] !== frame.label) throw new Error(error);
    return match[1];
  }

  function verifyFixedPageFrame(task, frame) {
    var page = frame.parentPage;
    if (!page || page.id !== task.page.id) throw new Error("fixed-page-identity-mismatch:" + task.number);
    if (page.documentOffset + 1 !== task.number || frame.label !== task.label) {
      throw new Error("fixed-page-identity-mismatch:" + task.number);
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
    task.frame = frame;
    return verifyFixedPageLink(task, frame);
  }

  function assertFixedPageCount(doc, params) {
    if (!rt.isSafeInt(params.expectedPhysicalPages) || doc.pages.length !== params.expectedPhysicalPages) {
      throw new Error("fixed-page-count-mismatch");
    }
  }

  function assertFixedPageTarget(doc, params, apply) {
    assertFixedPageCount(doc, params);
    if (apply) {
      if (doc.saved !== false) throw new Error("fixed-page-document-state");
      return;
    }
    if (params.allowUnsaved !== false || !params.expectedPath) throw new Error("fixed-page-target-path-required");
    if (!doc.saved || doc.modified) throw new Error("fixed-page-document-state");
  }

  function fixedPageTasks(doc, params, apply) {
    assertFixedPageTarget(doc, params, apply);
    var folder = new Folder(params.folder);
    if (!folder.exists || folder.alias) throw new Error("fixed-page-scope-invalid");
    if (folder.name !== "Links" || folder.fsName !== params.folder) throw new Error("fixed-page-scope-invalid");
    if (!boundedArray(params.rows, 1, 500)) throw new Error("fixed-page-scope-invalid");
    var tasks = [], scope = { seen: {}, pages: doc.pages, folder: folder, apply: apply };
    for (var i = 0; i < params.rows.length; i++) tasks.push(resolveFixedPageAsset(scope, params.rows[i]));
    rejectStaleFixedPages(doc, tasks);
    return tasks;
  }

  function handleFixedPageAssets(params) {
    var doc = requireSingleDocTarget(params, "fixed-page-parameters-missing");
    var apply = params.apply === true, tasks = fixedPageTasks(doc, params, apply);
    var pages = [], sourceSha256s = [];
    var prefs = app.pdfPlacePreferences, oldPage = prefs.pageNumber, oldCrop = prefs.pdfCrop;
    var oldUnit = app.scriptPreferences.measurementUnit;
    try {
      app.scriptPreferences.measurementUnit = MeasurementUnits.POINTS;
      if (apply) { prefs.pageNumber = 1; prefs.pdfCrop = PDFCrop.CROP_MEDIA; }
      for (var j = 0; j < tasks.length; j++) {
        sourceSha256s.push(placeOrVerifyFixedPage(tasks[j]));
        pages.push(tasks[j].frame.parentPage.documentOffset + 1);
      }
      assertFixedPageCount(doc, params);
      if (apply) rejectStaleFixedPages(doc, tasks);
    } finally {
      app.scriptPreferences.measurementUnit = oldUnit;
      if (apply) { prefs.pageNumber = oldPage; prefs.pdfCrop = oldCrop; }
    }
    return {
      ok: true, operation: "fixed-page-assets", documentId: rt.numericId(doc.id),
      pages: pages, physicalPages: doc.pages.length, sourceSha256s: sourceSha256s
    };
  }

  function verifyReopenedTableRow(row, block, ordinal, grid) {
    var values = block.rows[ordinal], visible = 0;
    for (var c = 0; c < values.length; c++) {
      var text = nativeMultilineText(values[c]);
      var span = grid[ordinal + ":" + c];
      if (span && (span.row !== ordinal || span.column !== c)) continue;
      var cell = row.cells.item(visible++);
      if ((cell.columnSpan || 1) !== (span ? span.width : 1) || (cell.rowSpan || 1) !== (span ? span.height : 1)) throw new Error("native-reopened-merge-mismatch");
      var anchors = tableAnchors(block, ordinal, c);
      var actual = cell.texts.item(0);
      if ((cell.tables ? cell.tables.length : 0) !== anchors.length) throw new Error("native-nested-count-mismatch");
      for (var n = 0; n < anchors.length; n++) {
        var child = anchors[n].value, index = child.anchorUtf16 + n;
        text = text.slice(0,index) + "\u0016" + text.slice(index);
        var offset = nativeCharacterIndex(actual.contents, actual.characters.length)(index);
        verifyReopenedTable(cell.tables.item(n), child.table, offset);
      }
      if (actual.contents !== text || cell.overflows === true) throw new Error("native-reopened-table-cell-mismatch:" + ordinal + ":" + c);
    }
  }

  function verifyReopenedTable(table, block, anchor) {
    var rows = block.rows;
    if (!table || table.storyOffset.index !== anchor) throw new Error("native-reopened-table-shape-mismatch");
    if (table.headerRowCount !== (block.headerRows || 0)) throw new Error("native-reopened-header-mismatch");
    if (table.rows.length !== rows.length || table.columns.length !== rows[0].length) throw new Error("native-reopened-table-shape-mismatch");
    var grid = tableGrid(block);
    for (var r = 0; r < rows.length; r++) verifyReopenedTableRow(table.rows.item(r), block, r, grid);
    wordTableEmphasis(table, block, false);
  }

  function appendExpectedFootnote(state, note, prefix, anchor) {
    var end = note.kind === "endnote";
    verifyWordNoteStart(state.doc,note,false);
    var nativeNote = end ? state.story.endnotes.item(state.ends) : state.story.footnotes.item(state.notes);
    if (end) prefix = "\u0004" + String(state.doc.endnoteOptions.endnoteSeparatorText);
    var text = nativeMultilineText(note.text);
    if (!nativeNote || !nativeNote.isValid) throw new Error("native-reopened-footnote-mismatch:" + state.notes);
    if (nativeNote.storyOffset.index !== anchor || nativeNote.texts.item(0).contents !== prefix + text) {
      throw new Error("native-reopened-footnote-mismatch:" + state.notes);
    }
    wordEmphasis(nativeNote.texts.item(0), note.text, note.emphasis, { apply: false, prefix: prefix.length });
    if (end) {
      if (nativeNote.texts.item(0).parentStory.overflows !== false) throw new Error("native-endnote-overflow");
      state.ends++;
    } else state.notes++;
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

  function verifyTextBoxReference(settings, anchor) {
    var reference = {
      anchoredPosition: AnchorPosition.ANCHORED, anchorPoint: AnchorPoint.TOP_LEFT_ANCHOR,
      horizontalReferencePoint: AnchoredRelativeTo.COLUMN_EDGE, horizontalAlignment: HorizontalAlignment.LEFT_ALIGN,
      verticalReferencePoint: VerticallyRelativeTo.TOP_OF_LEADING, verticalAlignment: VerticalAlignment.TOP_ALIGN,
      pinPosition: false, spineRelative: false
    };
    for (var key in reference) {
      if (Object.prototype.hasOwnProperty.call(reference, key) && settings[key] !== reference[key]) {
        throw new Error("native-text-box-reference-mismatch:" + anchor);
      }
    }
  }

  function verifyTextBoxPosition(frame, placement, anchor) {
    var settings = frame.anchoredObjectSettings;
    if (frame.textWrapPreferences.textWrapMode !== TextWrapModes.NONE) throw new Error("native-text-box-wrap-mismatch:" + anchor);
    if (!placement) {
      if (settings.anchoredPosition !== AnchorPosition.INLINE_POSITION) throw new Error("native-text-box-inline-mismatch:" + anchor);
      return;
    }
    verifyTextBoxReference(settings, anchor);
    if (Math.abs(settings.anchorXoffset + placement.xPt) > 0.05 ||
        Math.abs(settings.anchorYoffset - placement.yPt) > 0.05) throw new Error("native-text-box-offset-mismatch:" + anchor);
  }

  function verifyTextBoxDecoration(frame, decoration, anchor) {
    if (!decoration) return;
    if (Math.abs(frame.strokeWeight - decoration.strokeWidthPt) > 0.05) throw new Error("native-reopened-text-box-paint-mismatch:" + anchor);
    if (!nativeRgbMatches(frame.fillColor, decoration.fillRgb) || !nativeRgbMatches(frame.strokeColor, decoration.strokeRgb)) {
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
    if (!frame || frame.overflows !== false) throw new Error("native-reopened-text-box-mismatch:" + anchor);
    if (frame.parentStory.contents !== textBoxBody(box)) {
      throw new Error("native-reopened-text-box-mismatch:" + anchor);
    }
    wordEmphasis(frame.parentStory, textBoxBody(box), box.emphasis, { apply: false });
    verifyTextBoxPosition(frame, box.placement, anchor);
    verifyTextBoxDecoration(frame, box.decoration, anchor);
    var bounds = frame.geometricBounds;
    if (Math.abs(bounds[3] - bounds[1] - box.widthPt) > 0.05 ||
        Math.abs(bounds[2] - bounds[0] - box.heightPt) > 0.05) {
      throw new Error("native-reopened-text-box-bounds-mismatch:" + anchor);
    }
  }

  function appendStructuredAnchor(state, item) {
    var index = state.index(state.expected.length);
    if (item.kind === "note") {
      appendExpectedFootnote(state, item.value, state.notePrefix, index);
      state.expected += "\u0004";
      return;
    }
    if (!state.boxes) state.boxes = findReopenedInlineTextBoxes(state.story);
    verifyReopenedInlineTextBox(state.boxes[index], item.value, index);
    delete state.boxes[index];
    state.expected += "\uFFFC";
  }

  function appendStructuredParagraph(state, block) {
    var text = typeof block.text === "string" ? block.text : "";
    var body = nativeParagraphText(text), sourceIndex = collapsedIndex(text, /\r\n/g);
    var anchors = orderedParagraphAnchors(block);
    var cursor = 0;
    for (var i = 0; i < anchors.length; i++) {
      var offset = sourceIndex(anchors[i].value.anchorUtf16);
      state.expected += body.slice(cursor, offset);
      appendStructuredAnchor(state, anchors[i]);
      cursor = offset;
    }
    state.expected += body.slice(cursor);
  }

  function verifyStructuredCounts(state) {
    if (state.tables !== state.story.tables.length || state.notes !== state.story.footnotes.length) {
      throw new Error("native-reopened-structured-count-mismatch");
    }
    if (state.ends !== (state.story.endnotes ? state.story.endnotes.length : 0)) throw new Error("native-endnote-count-mismatch");
    if (!state.boxes) return;
    for (var key in state.boxes) {
      if (Object.prototype.hasOwnProperty.call(state.boxes, key)) throw new Error("native-reopened-text-box-count-mismatch");
    }
  }

  function expectedStructuredStory(doc, entry) {
    var state = {
      doc: doc, story: entry.story, expected: "", ends: 0, notes: 0, tables: 0, notePrefix: "\u0004" + String(doc.footnoteOptions.separatorText),
      index: nativeCharacterIndex(entry.story.contents, entry.story.characters.length)
    };
    for (var i = 0; i < entry.article.blocks.length; i++) {
      var block = entry.article.blocks[i];
      if (i > 0) state.expected += "\r";
      if (block.kind === "table") {
        var table = state.story.tables.item(state.tables++);
        verifyReopenedTable(table, block, state.index(state.expected.length));
        state.expected += "\u0016";
      } else {
        appendStructuredParagraph(state, block);
      }
    }
    verifyStructuredCounts(state);
    return state.expected;
  }

  function verifyReopenedStory(doc, entry, ordinal) {
    var plain = expectedPlainArticleText(entry.article.blocks);
    var expected = plain === null ? expectedStructuredStory(doc, entry) : plain;
    var actual = entry.story.contents;
    if (actual !== expected && actual !== expected + "\r") {
      throw new Error("native-reopened-story-text-mismatch:" + ordinal);
    }
    for (var i = 0; i < entry.article.blocks.length; i++) {
      var block = entry.article.blocks[i];
      if (block.kind === "table") continue;
      if (entry.styles || block.emphasis) wordParagraphFormatting(entry, i, block, false);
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
