// FolioWeave R14 Native InDesign Operations (ExtendScript / ES3)
// Loaded on demand by folioweave-host-runtime.jsx via verified __FW_R14_PATH.

(function (rt) {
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
    if (ctx.maxTrackingReduction <= 0 || rt.readUniformTracking(ctx.story) !== 0) return false;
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

  function reduceParagraphLeadingStep(story, stepLead, undoStack) {
    var changedAny = false;
    for (var pi = 0; pi < story.paragraphs.length; pi++) {
      var para = story.paragraphs.item(pi);
      var curLead = rt.safeNum(para.leading);
      var curPt = rt.safeNum(para.pointSize);
      if (curLead !== null && curPt !== null && curLead - stepLead >= curPt) {
        undoStack.push({ kind: "leading", target: para, prev: para.leading });
        para.leading = curLead - stepLead;
        changedAny = true;
      }
    }
    return changedAny;
  }

  function tryAdjustFitLeading(ctx) {
    if (ctx.maxLeadingReductionPt <= 0 || ctx.story.paragraphs.length <= 0) return false;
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

  function tryAdjustFitFrameHeight(ctx) {
    if (ctx.maxFrameHeightIncreasePt <= 0) return false;
    var containers = ctx.story.textContainers;
    var lastFrame = containers[containers.length - 1];
    if (!lastFrame || lastFrame.locked !== false) return false;
    var lastPage = null;
    try { lastPage = lastFrame.parentPage; } catch (_eP) {}
    var fb = rt.roundBounds(lastFrame.geometricBounds);
    var pb = lastPage ? rt.roundBounds(lastPage.bounds) : null;
    if (!fb || !pb) return false;
    var delta = Math.min(ctx.maxFrameHeightIncreasePt, Math.max(0, (pb[2] - fb[2]) - 6));
    if (delta < 1) return false;
    ctx.attempts += 1;
    ctx.undoStack.push({ kind: "frameBounds", target: lastFrame, prev: lastFrame.geometricBounds });
    lastFrame.geometricBounds = [fb[0], fb[1], fb[2] + delta, fb[3]];
    ctx.doc.recompose();
    if (String(ctx.story.contents) !== ctx.origText) throw new Error("adjust-fit-text-mutated");
    if (ctx.story.overflows !== false) return false;
    ctx.adjustments.push(buildFitAdjustment({
      adjustmentId: "adj-" + ctx.targetIndex + "-frm",
      articlePosition: ctx.articlePosition,
      strategy: "frame-continuation",
      appliedValue: "+" + (Math.round(delta * 100) / 100) + "pt",
      attempts: ctx.attempts
    }));
    return true;
  }

  function revertFitUndoStack(doc, undoStack) {
    for (var r = undoStack.length - 1; r >= 0; r--) {
      var u = undoStack[r];
      if (u.kind === "tracking") u.target.texts[0].tracking = u.prev;
      else if (u.kind === "leading") u.target.leading = u.prev;
      else if (u.kind === "frameBounds") u.target.geometricBounds = u.prev;
    }
    doc.recompose();
  }

  function fitSingleTarget(fitEnv, targetSpec, targetIndex) {
    var story = findFitStoryById(fitEnv.stories, targetSpec.storyId);
    if (!story || !story.textContainers || !story.textContainers.length) {
      throw new Error("adjust-fit-story-missing");
    }
    var origText = String(story.contents);
    fitEnv.snapshots.push({ story: story, originalText: origText });
    if (story.overflows !== true) return;
    var ctx = {
      doc: fitEnv.doc,
      story: story,
      origText: origText,
      targetIndex: targetIndex,
      articlePosition: rt.isSafeInt(targetSpec.position) ? targetSpec.position : (targetIndex + 1),
      maxTrackingReduction: fitEnv.maxTrackingReduction,
      maxLeadingReductionPt: fitEnv.maxLeadingReductionPt,
      maxFrameHeightIncreasePt: fitEnv.maxFrameHeightIncreasePt,
      undoStack: fitEnv.undoStack,
      adjustments: fitEnv.adjustments,
      attempts: 0
    };
    var resolved = tryAdjustFitTracking(ctx) || tryAdjustFitLeading(ctx) || tryAdjustFitFrameHeight(ctx);
    if (!resolved && story.overflows === true) {
      throw new Error("adjust-fit-limit-reached:" + (targetSpec.position || (targetIndex + 1)));
    }
  }

  function resolveFitLimit(val, cap) {
    return (typeof val === "number" && rt.isFiniteNum(val) && val >= 0) ? Math.min(val, cap) : 0;
  }

  function handleAdjustStoryFit(params) {
    var docs = app.documents;
    var targets = params && params.targets;
    if (!targets || !rt.isArray(targets) || targets.length < 1 || targets.length > 64 ||
        rt.getModalState() !== false || !docs || docs.length !== 1 || !rt.isSafeInt(params.expectedNativeDocumentId)) {
      throw new Error("adjust-fit-scope-invalid");
    }
    var allowUnsaved = params.allowUnsaved !== false;
    var doc = rt.findExactTargetDocument(docs, params.expectedNativeDocumentId, params.expectedPath || null, allowUnsaved);
    var docId = rt.numericId(doc.id);
    if (doc.saved === true && !params.expectedPath) throw new Error("adjust-fit-working-copy-required");

    var undoStack = [];
    var snapshots = [];
    var adjustments = [];
    var savedUnit = app.scriptPreferences.measurementUnit;
    var fitEnv = {
      doc: doc,
      stories: rt.readCollection(doc.stories, "story", { totalItems: 0 }),
      maxTrackingReduction: rt.isSafeInt(params.maxTrackingReduction) && params.maxTrackingReduction >= 0
        ? Math.min(params.maxTrackingReduction, 15) : 10,
      maxLeadingReductionPt: resolveFitLimit(params.maxLeadingReductionPt, 1.5),
      maxFrameHeightIncreasePt: resolveFitLimit(params.maxFrameHeightIncreasePt, 18),
      undoStack: undoStack,
      snapshots: snapshots,
      adjustments: adjustments
    };
    try {
      app.scriptPreferences.measurementUnit = MeasurementUnits.POINTS;
      for (var i = 0; i < targets.length; i++) fitSingleTarget(fitEnv, targets[i], i);
      for (var si = 0; si < snapshots.length; si++) {
        if (String(snapshots[si].story.contents) !== snapshots[si].originalText) throw new Error("adjust-fit-text-mutated");
      }
      return { ok: true, operation: "adjust-story-fit", capturedAt: rt.isoNow(), documentId: docId, rolledBack: false, adjustments: adjustments };
    } catch (err) {
      revertFitUndoStack(doc, undoStack);
      return {
        ok: true, operation: "adjust-story-fit", capturedAt: rt.isoNow(), documentId: docId, rolledBack: true,
        rollbackReason: err && err.message ? String(err.message) : String(err), adjustments: []
      };
    } finally {
      try { app.scriptPreferences.measurementUnit = savedUnit; } catch (_eUnitRestore) {}
    }
  }

  function findTargetStory(doc, targetStoryId) {
    var story = null;
    var numericStoryId = Number(targetStoryId);
    try {
      if (rt.isSafeInt(numericStoryId)) story = doc.stories.itemByID(numericStoryId);
    } catch (_eById) {}
    if (story && story.isValid) return story;
    for (var s = 0; s < doc.stories.length; s++) {
      var candidate = doc.stories.item(s);
      if (String(rt.numericId(candidate && candidate.id)) === String(targetStoryId) || String(candidate.id) === String(targetStoryId)) {
        return candidate;
      }
    }
    return null;
  }

  function isTextFrameOnMaster(tf, parentPage) {
    if (!parentPage || rt.isNothing(parentPage)) return true;
    try {
      var parentSpread = parentPage.parent;
      if (parentSpread && parentSpread.constructor && parentSpread.constructor.name === "MasterSpread") return true;
    } catch (_eMs) {}
    return false;
  }

  function isTextFrameVisibleOnLayer(tf) {
    if (tf.visible === false) return false;
    try {
      if (tf.itemLayer && tf.itemLayer.visible === false) return false;
    } catch (_eLy) {}
    return true;
  }

  function buildStoryCheck(sid, isActiveVisible, storyContext, visibleFrameCount, frameIds, checkStatus) {
    return {
      storyId: sid,
      isActiveVisible: isActiveVisible,
      storyContext: storyContext,
      visibleFrameCount: visibleFrameCount,
      frameIds: frameIds,
      checkStatus: checkStatus
    };
  }

  function evaluateStoryActiveVisibleCheck(doc, targetStoryId) {
    var story = findTargetStory(doc, targetStoryId);
    if (!story || !story.isValid) {
      return { story: null, check: buildStoryCheck(String(targetStoryId), false, "unknown", 0, [], "rejected-missing") };
    }
    var containers = story.textContainers;
    var len = containers ? containers.length : 0;
    var sid = rt.numericId(story.id) || String(targetStoryId);
    if (len === 0) {
      return { story: story, check: buildStoryCheck(sid, false, "orphan", 0, [], "rejected-orphan") };
    }
    var frameIds = [], docSpreadFrames = 0, visibleDocSpreadFrames = 0, masterOnlyFrames = 0;
    for (var i = 0; i < len; i++) {
      var tf = containers[i];
      var fid = rt.numericId(tf && tf.id);
      if (fid) frameIds.push(fid);
      var parentPage = null;
      try { parentPage = tf.parentPage; } catch (_ePp) {}
      if (isTextFrameOnMaster(tf, parentPage)) { masterOnlyFrames += 1; continue; }
      docSpreadFrames += 1;
      if (isTextFrameVisibleOnLayer(tf)) visibleDocSpreadFrames += 1;
    }
    if (visibleDocSpreadFrames > 0) {
      return { story: story, check: buildStoryCheck(sid, true, "document-active", visibleDocSpreadFrames, frameIds, "verified-active") };
    }
    if (docSpreadFrames === 0 && masterOnlyFrames > 0) {
      return { story: story, check: buildStoryCheck(sid, false, "master-spread-only", 0, frameIds, "rejected-master-only") };
    }
    return { story: story, check: buildStoryCheck(sid, false, "hidden-only", 0, frameIds, "rejected-hidden") };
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

  function handleExportIdmlFromIndd(params, heartbeatPath) {
    if (!params || typeof params !== "object") throw new Error("missing-export-idml-params");
    if (rt.getModalState() !== false) throw new Error("host-in-modal-state");
    var docs = app && app.documents;
    if (!docs || docs.length !== 0) throw new Error("all-documents-must-be-closed");

    var sourceInddPath = params.sourceInddPath;
    var expectedOutputDir = params.expectedOutputDir || params.allowedFolder;
    var destinationIdmlPath = params.destinationIdmlPath;
    if (!sourceInddPath || !expectedOutputDir || !destinationIdmlPath) throw new Error("missing-export-idml-paths");
    if (!rt.isWithinFolder(destinationIdmlPath, expectedOutputDir) || !/\.idml$/i.test(destinationIdmlPath)) {
      throw new Error("export-idml-destination-invalid");
    }
    if (params.allowedSourceDir && !rt.isWithinFolder(sourceInddPath, params.allowedSourceDir)) {
      throw new Error("export-idml-source-outside-allowed-dir");
    }
    var srcFile = new File(sourceInddPath);
    if (!srcFile.exists) throw new Error("source-indd-not-found:" + sourceInddPath);
    var outFile = new File(destinationIdmlPath);
    if (outFile.exists) throw new Error("destination-idml-already-exists");

    rt.writeHeartbeat(heartbeatPath, "opening-indd-for-idml-export", { sourceInddPath: sourceInddPath });
    var doc = null;
    try {
      doc = app.open(srcFile, false);
      if (!doc || !doc.isValid || (doc.saved !== true && doc.converted !== true)) throw new Error("opened-indd-invalid-or-unsaved");
      var installedStatus = (typeof FontStatus !== "undefined" && FontStatus.INSTALLED) ? FontStatus.INSTALLED : 1718841198;
      var missingFonts = [], missingLinks = 0;
      try {
        for (var fi = 0; fi < doc.fonts.length; fi++) {
          var fnt = doc.fonts.item(fi);
          var fn = fnt.status !== installedStatus ? rt.boundedText(fnt.name) : null;
          if (fn) missingFonts.push(fn);
        }
      } catch (_eFnt) {}
      try {
        for (var li = 0; li < doc.links.length; li++) {
          if (doc.links.item(li).status === LinkStatus.LINK_MISSING) missingLinks += 1;
        }
      } catch (_eLnk) {}

      rt.writeHeartbeat(heartbeatPath, "exporting-idml-from-indd", { destinationIdmlPath: destinationIdmlPath });
      var idmlFormat = (typeof ExportFormat !== "undefined" && ExportFormat.INDESIGN_MARKUP) ? ExportFormat.INDESIGN_MARKUP : 1768189292;
      doc.exportFile(idmlFormat, outFile, false);
      if (!outFile.exists) throw new Error("idml-export-file-not-created");

      return {
        ok: true,
        operation: "export-idml-from-indd",
        capturedAt: rt.isoNow(),
        documentId: rt.numericId(doc.id),
        sourcePath: sourceInddPath,
        exportedIdmlPath: rt.fsPathOf(outFile) || destinationIdmlPath,
        pageCount: doc.pages ? doc.pages.length : 0,
        spreadCount: doc.spreads ? doc.spreads.length : 0,
        storyCount: doc.stories ? doc.stories.length : 0,
        missingFonts: missingFonts,
        linkSummary: { total: doc.links ? doc.links.length : 0, missing: missingLinks }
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

  function appendContinuationPageFrame(doc, lastFrame) {
    var lastPage = null;
    try { lastPage = lastFrame.parentPage; } catch (_eLp) {}
    if (!lastPage || rt.isNothing(lastPage)) return null;
    var fb = rt.roundBounds(lastFrame.geometricBounds);
    var pb = rt.roundBounds(lastPage.bounds);
    if (!fb || !pb) return null;
    var newPage = doc.pages.add(LocationOptions.AFTER, lastPage);
    try {
      if (lastPage.appliedMaster && !rt.isNothing(lastPage.appliedMaster)) newPage.appliedMaster = lastPage.appliedMaster;
    } catch (_eAm) {}
    var npb = rt.roundBounds(newPage.bounds);
    if (!npb) return null;
    var newFrame = newPage.textFrames.add({
      geometricBounds: [npb[0] + (fb[0] - pb[0]), npb[1] + (fb[1] - pb[1]), npb[0] + (fb[2] - pb[0]), npb[1] + (fb[3] - pb[1])]
    });
    try {
      if (lastFrame.textFramePreferences && newFrame.textFramePreferences) {
        newFrame.textFramePreferences.textColumnCount = lastFrame.textFramePreferences.textColumnCount;
        newFrame.textFramePreferences.textColumnGutter = lastFrame.textFramePreferences.textColumnGutter;
      }
    } catch (_ePref) {}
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
      var charStyleName = run.styleName || (run.role && cMap ? cMap[run.role] : null);
      if (!charStyleName) continue;
      var cStyle = resolveNamedStyle(doc.characterStyles, "CharacterStyle/", charStyleName);
      if (cStyle) {
        try { para.characters.itemByRange(startIdx, endIdx).appliedCharacterStyle = cStyle; } catch (_eCsRange) {}
      }
    }
  }

  function insertTableIntoStory(story, rows, addLeadingBreak) {
    if (addLeadingBreak) story.insertionPoints.item(-1).contents = "\r";
    var colCount = rt.isArray(rows[0]) ? rows[0].length : 0;
    if (colCount <= 0) return false;
    var tbl = story.insertionPoints.item(-1).tables.add({ bodyRowCount: rows.length, columnCount: colCount });
    for (var rr = 0; rr < rows.length; rr++) {
      for (var cc = 0; cc < colCount; cc++) {
        tbl.rows.item(rr).cells.item(cc).contents = String((rows[rr] && rows[rr][cc]) || "");
      }
    }
    return true;
  }

  function composeSingleArticleEntry(opts) {
    var doc = opts.doc, art = opts.entry.article, story = opts.entry.story;
    rt.writeHeartbeat(opts.heartbeatPath, "composing-article", { articleId: art.articleId, storyId: art.targetStoryId });
    story.contents = "";

    var pendingStyles = [], expectedParaIndex = 0;
    for (var bi = 0; bi < art.blocks.length; bi++) {
      var block = art.blocks[bi];
      if (block.kind === "table" && rt.isArray(block.rows) && block.rows.length > 0) {
        if (insertTableIntoStory(story, block.rows, bi > 0)) expectedParaIndex += 1;
        continue;
      }
      var rawText = typeof block.text === "string" ? block.text.replace(/\r\n?|\n/g, "\u2028") : "";
      story.insertionPoints.item(-1).contents = bi > 0 ? ("\r" + rawText) : rawText;
      var fnCount = rt.isArray(block.footnotes) ? block.footnotes.length : 0;
      for (var fni = 0; fni < fnCount; fni++) {
        story.insertionPoints.item(-1).footnotes.add().texts.item(0).contents = String((block.footnotes[fni] && block.footnotes[fni].text) || "");
      }
      pendingStyles.push({ paraIndex: expectedParaIndex, block: block });
      expectedParaIndex += 1;
    }

    for (var psi = 0; psi < pendingStyles.length; psi++) {
      var pending = pendingStyles[psi];
      if (pending.paraIndex >= story.paragraphs.length) continue;
      var targetPara = story.paragraphs.item(pending.paraIndex);
      var mappedName = pending.block.styleName || (pending.block.styleRole && art.paragraphStyleMap ? art.paragraphStyleMap[pending.block.styleRole] : null);
      var pStyle = mappedName ? resolveNamedStyle(doc.paragraphStyles, "ParagraphStyle/", mappedName) : null;
      if (pStyle) targetPara.appliedParagraphStyle = pStyle;
      applyInlineRunStyles(doc, targetPara, pending.block.inlineRuns, art.characterStyleMap || null);
    }
    doc.recompose();

    var cont = (story.overflows === true && opts.allowContinuation && opts.maxCont > 0)
      ? extendStoryWithContinuationPage(doc, story, opts.maxCont)
      : { createdPages: 0, createdFrames: 0 };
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

  function handleComposeMultiArticle(params, heartbeatPath) {
    if (!params || typeof params !== "object") throw new Error("missing-compose-multi-article-params");
    if (rt.getModalState() !== false) throw new Error("host-in-modal-state");
    var docs = app && app.documents;
    if (!docs || docs.length !== 1) throw new Error("document-count-must-equal-one");

    var allowUnsaved = params.allowUnsaved !== false;
    var doc = rt.findExactTargetDocument(docs, params.expectedNativeDocumentId, params.expectedPath || null, allowUnsaved);
    var articles = params.articles;
    if (!rt.isArray(articles) || articles.length === 0 || articles.length > 200) throw new Error("compose-multi-article-invalid-articles");

    var resolvedTargets = [], storyChecks = [];
    for (var ai = 0; ai < articles.length; ai++) {
      var art = articles[ai];
      if (!art || !art.targetStoryId || !rt.isArray(art.blocks) || art.blocks.length === 0) throw new Error("compose-article-entry-invalid:" + ai);
      var evalRes = evaluateStoryActiveVisibleCheck(doc, art.targetStoryId);
      storyChecks.push(evalRes.check);
      if (!evalRes.story || evalRes.check.checkStatus !== "verified-active") {
        throw new Error("target-story-not-active-visible:" + art.targetStoryId + ":" + evalRes.check.checkStatus);
      }
      resolvedTargets.push({ article: art, story: evalRes.story });
    }

    var allowContinuation = params.allowContinuationPages !== false;
    var maxCont = rt.isSafeInt(params.maxContinuationPages) && params.maxContinuationPages >= 0
      ? Math.min(params.maxContinuationPages, 16) : 8;
    var createdPageCount = 0, createdFrameCount = 0, composedArticles = [], oversetStoryIds = [];

    rt.withLiteralText(doc, function () {
      for (var ti = 0; ti < resolvedTargets.length; ti++) {
        var res = composeSingleArticleEntry({
          doc: doc,
          entry: resolvedTargets[ti],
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
      storyChecks: storyChecks,
      composedArticles: composedArticles,
      pageCount: doc.pages ? doc.pages.length : 0,
      spreadCount: doc.spreads ? doc.spreads.length : 0,
      createdPageCount: createdPageCount,
      createdFrameCount: createdFrameCount,
      oversetStoryIds: oversetStoryIds
    };
  }

  function matchTocLabelPage(tocEntries, label) {
    for (var tei = 0; tei < tocEntries.length; tei++) {
      var tocLine = tocEntries[tei];
      if (tocLine !== label && tocLine.indexOf(label + "\t") !== 0 && tocLine.indexOf(label + " ") !== 0) continue;
      var tabIdx = tocLine.lastIndexOf("\t");
      var tail = (tabIdx >= 0 ? tocLine.slice(tabIdx + 1) : tocLine.slice(label.length)).replace(/^\s+|\s+$/g, "");
      return tail.length > 0 ? tail : null;
    }
    return null;
  }

  function evaluateTocIteration(doc, tocStory, expectedEntries) {
    var pagesOut = [], blankUnexpectedPages = [], pageSigParts = [], pageLabelMap = {}, tocEntries = [];
    for (var pi = 0; pi < doc.pages.length; pi++) {
      var pg = doc.pages.item(pi), pLabel = rt.boundedText(pg.name) || String(pi + 1);
      var itemCount = pg.allPageItems ? pg.allPageItems.length : 0;
      pagesOut.push({ pageIndex: pi, pageNumber: pi + 1, pageLabel: pLabel, itemCount: itemCount });
      pageSigParts.push(pLabel + ":" + itemCount);
      pageLabelMap[pLabel] = pi + 1;
      if (itemCount === 0) blankUnexpectedPages.push(pi + 1);
    }
    if (tocStory && tocStory.isValid && tocStory.paragraphs) {
      for (var tpi = 0; tpi < tocStory.paragraphs.length; tpi++) {
        var line = String(tocStory.paragraphs.item(tpi).contents || "").replace(/[\r\n]+$/g, "");
        if (line.length > 0) tocEntries.push(rt.boundedTextSafe(line, 256));
      }
    }
    var mismatchedFolios = [];
    for (var ei = 0; ei < expectedEntries.length; ei++) {
      var exp = expectedEntries[ei];
      if (!exp || typeof exp.label !== "string" || !exp.expectedPage) continue;
      var expPage = String(exp.expectedPage), actualFound = null;
      if (exp.pageIndex !== undefined && rt.isSafeInt(exp.pageIndex) && pagesOut[exp.pageIndex]) {
        actualFound = pagesOut[exp.pageIndex].pageLabel;
      } else if (tocEntries.length > 0) {
        actualFound = matchTocLabelPage(tocEntries, exp.label);
      } else if (Object.prototype.hasOwnProperty.call(pageLabelMap, expPage)) {
        actualFound = expPage;
      }
      if (actualFound !== expPage) {
        mismatchedFolios.push({
          label: rt.boundedTextSafe(exp.label, 160) || "entry",
          expectedPage: rt.boundedTextSafe(expPage, 64) || "",
          actualPage: actualFound
        });
      }
    }
    return {
      pagesOut: pagesOut,
      blankUnexpectedPages: blankUnexpectedPages,
      tocEntries: tocEntries,
      mismatchedFolios: mismatchedFolios,
      signature: pageSigParts.join("|") + "::" + tocEntries.join("|")
    };
  }

  function handleUpdateTocAndFolios(params, heartbeatPath) {
    if (!params || typeof params !== "object") throw new Error("missing-toc-params");
    if (rt.getModalState() !== false) throw new Error("host-in-modal-state");
    var docs = app && app.documents;
    if (!docs || docs.length !== 1) throw new Error("document-count-must-equal-one");

    var allowUnsaved = params.allowUnsaved !== false;
    var doc = rt.findExactTargetDocument(docs, params.expectedNativeDocumentId, params.expectedPath || null, allowUnsaved);
    var maxIterations = rt.isSafeInt(params.maxIterations) && params.maxIterations >= 1 ? Math.min(params.maxIterations, 5) : 3;

    var tocStyle = null;
    if (params.tocStyleName && typeof params.tocStyleName === "string") {
      try {
        var candidateToc = doc.tocStyles.itemByName(params.tocStyleName);
        if (candidateToc && candidateToc.isValid) tocStyle = candidateToc;
      } catch (_eTocStyle) {}
    }

    var tocStory = params.tocStoryId ? evaluateStoryActiveVisibleCheck(doc, params.tocStoryId).story : null;
    var expectedEntries = rt.isArray(params.expectedEntries) ? params.expectedEntries : [];
    var prevSignature = null, converged = false, iterations = 0;
    var snapshot = { pagesOut: [], blankUnexpectedPages: [], tocEntries: [], mismatchedFolios: [], signature: "" };

    for (var iter = 1; iter <= maxIterations; iter++) {
      iterations = iter;
      rt.writeHeartbeat(heartbeatPath, "updating-toc-and-folios", { iteration: iter });
      if (tocStyle && typeof doc.createTOC === "function") { try { doc.createTOC(tocStyle, true); } catch (_eCreateToc) {} }
      try { if (doc.crossReferenceSources && doc.crossReferenceSources.length > 0) doc.crossReferenceSources.everyItem().update(); } catch (_eXref) {}
      doc.recompose();

      snapshot = evaluateTocIteration(doc, tocStory, expectedEntries);
      if (iter > 1 && snapshot.signature === prevSignature && snapshot.mismatchedFolios.length === 0) { converged = true; break; }
      if (iter === 1 && !tocStyle && snapshot.mismatchedFolios.length === 0 && maxIterations === 1) { converged = true; break; }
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

  function validateSelectiveRevisionEdits(story, edits, expectedParagraphCount) {
    if (!rt.isArray(edits) || edits.length === 0) throw new Error("missing-selective-revision-edits");
    var pCount = story.paragraphs.length;
    if (!rt.isSafeInt(expectedParagraphCount) || pCount !== expectedParagraphCount) throw new Error("selective-revision-paragraph-count-mismatch");
    var editByIndex = {}, updatedIndices = [];
    for (var i = 0; i < edits.length; i++) {
      var ed = edits[i];
      if (!ed || !rt.isSafeInt(ed.paragraphIndex) || ed.paragraphIndex < 0 || ed.paragraphIndex >= pCount) throw new Error("selective-revision-index-out-of-range");
      var pKey = "p" + ed.paragraphIndex;
      if (Object.prototype.hasOwnProperty.call(editByIndex, pKey)) throw new Error("selective-revision-duplicate-index");
      var currText = String(story.paragraphs.item(ed.paragraphIndex).contents || "").replace(/\r$/, "");
      if (typeof ed.expectedCurrentText !== "string" || currText !== ed.expectedCurrentText) throw new Error("selective-revision-source-mismatch:" + ed.paragraphIndex);
      if (typeof ed.replacementText !== "string") throw new Error("selective-revision-invalid-replacement");
      editByIndex[pKey] = ed;
      updatedIndices.push(ed.paragraphIndex);
    }
    updatedIndices.sort(function (a, b) { return a - b; });
    return { editByIndex: editByIndex, updatedIndices: updatedIndices };
  }

  function handleApplySelectiveStoryRevision(params, heartbeatPath) {
    if (!params || typeof params !== "object") throw new Error("missing-selective-revision-params");
    if (rt.getModalState() !== false) throw new Error("host-in-modal-state");
    var docs = app && app.documents;
    if (!docs || docs.length !== 1) throw new Error("document-count-must-equal-one");

    var allowUnsaved = params.allowUnsaved !== false;
    var doc = rt.findExactTargetDocument(docs, params.expectedNativeDocumentId, params.expectedPath || null, allowUnsaved);
    var targetStoryId = params.targetStoryId;
    if (!targetStoryId) throw new Error("missing-target-story-id");

    var evalRes = evaluateStoryActiveVisibleCheck(doc, targetStoryId);
    if (!evalRes.story || evalRes.check.checkStatus !== "verified-active") throw new Error("target-story-not-active-visible:" + targetStoryId);
    var story = evalRes.story, pCount = story.paragraphs.length;
    var validated = validateSelectiveRevisionEdits(story, params.edits, params.expectedParagraphCount);
    var untouchedSnapshot = [];
    for (var pi = 0; pi < pCount; pi++) {
      if (Object.prototype.hasOwnProperty.call(validated.editByIndex, "p" + pi)) continue;
      var uPara = story.paragraphs.item(pi), uStyleName = null;
      try { uStyleName = uPara.appliedParagraphStyle ? String(uPara.appliedParagraphStyle.name) : null; } catch (_eUs) {}
      untouchedSnapshot.push({ index: pi, text: String(uPara.contents || "").replace(/\r$/, ""), styleName: uStyleName });
    }

    rt.writeHeartbeat(heartbeatPath, "applying-selective-story-revision", { targetStoryId: targetStoryId, editCount: validated.updatedIndices.length });
    rt.withLiteralText(doc, function () {
      for (var ei = 0; ei < params.edits.length; ei++) {
        var item = params.edits[ei], para = story.paragraphs.item(item.paragraphIndex), origRaw = String(para.contents || "");
        var hasTrailingCr = origRaw.length > 0 && origRaw.charAt(origRaw.length - 1) === "\r";
        var nextText = item.replacementText.replace(/\r\n?|\n/g, "\u2028");
        para.contents = hasTrailingCr ? (nextText + "\r") : nextText;
        if (item.styleName) {
          var pStyle = resolveNamedStyle(doc.paragraphStyles, "ParagraphStyle/", item.styleName);
          if (pStyle) para.appliedParagraphStyle = pStyle;
        }
      }
    });

    doc.recompose();
    if (story.paragraphs.length !== pCount) throw new Error("selective-revision-paragraph-structure-changed");
    for (var ui = 0; ui < untouchedSnapshot.length; ui++) {
      var snap = untouchedSnapshot[ui], checkPara = story.paragraphs.item(snap.index);
      var afterText = String(checkPara.contents || "").replace(/\r$/, ""), afterStyle = null;
      try { afterStyle = checkPara.appliedParagraphStyle ? String(checkPara.appliedParagraphStyle.name) : null; } catch (_eAs) {}
      if (afterText !== snap.text || afterStyle !== snap.styleName) throw new Error("selective-revision-corrupted-untouched-paragraph:" + snap.index);
    }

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

  function handleOpenTargetDocument(params) {
    if (!params || typeof params !== "object") throw new Error("missing-open-params");
    if (rt.getModalState() !== false) throw new Error("host-in-modal-state");
    var allowUnsaved = Boolean(params.allowUnsaved === true);
    var filePath = params.filePath;
    var allowedFolder = params.allowedFolder || params.expectedOutputDir;
    if (allowedFolder && !rt.isWithinFolder(filePath, allowedFolder)) throw new Error("open-refused-outside-allowed-folder");
    var f = new File(filePath);
    if (!f.exists) throw new Error("file-to-open-not-found:" + filePath);
    var doc = app.open(f);
    if (!allowUnsaved && doc.saved !== true) {
      try { doc.close((typeof SaveOptions !== "undefined" && SaveOptions.NO) ? SaveOptions.NO : 1852776494); } catch (_eClose) {}
      throw new Error("opened-document-not-saved");
    }
    var paths = rt.resolveDocumentFilePaths(doc);
    return {
      ok: true,
      operation: "open-target-document",
      capturedAt: rt.isoNow(),
      documentId: rt.numericId(doc.id),
      name: rt.boundedText(doc.name),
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
      return { ok: true, operation: "close-target-document", capturedAt: rt.isoNow(), closedDocumentId: null, remainingDocumentCount: 0 };
    }
    var allowUnsaved = Boolean(params.allowUnsaved === true);
    var doc = rt.findExactTargetDocument(docs, params.expectedNativeDocumentId, params.expectedPath || null, allowUnsaved);
    var id = rt.numericId(doc && doc.id);
    doc.close((typeof SaveOptions !== "undefined" && SaveOptions.NO) ? SaveOptions.NO : 1852776494);
    return { ok: true, operation: "close-target-document", capturedAt: rt.isoNow(), closedDocumentId: id, remainingDocumentCount: app.documents.length };
  }

  rt.dispatchR14 = function (op, params, heartbeatPath) {
    if (op === "adjust-story-fit") return handleAdjustStoryFit(params);
    if (op === "open-target-document") return handleOpenTargetDocument(params);
    if (op === "close-target-document") return handleCloseTargetDocument(params);
    if (op === "export-idml-from-indd") return handleExportIdmlFromIndd(params, heartbeatPath);
    if (op === "compose-multi-article") return handleComposeMultiArticle(params, heartbeatPath);
    if (op === "update-toc-and-folios") return handleUpdateTocAndFolios(params, heartbeatPath);
    if (op === "apply-selective-story-revision") return handleApplySelectiveStoryRevision(params, heartbeatPath);
    return null;
  };
})($.global.__fwRuntime);
