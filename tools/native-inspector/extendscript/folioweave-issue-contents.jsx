// InDesign TOC measurements and reserved Story generation (ExtendScript / ES3).
// The R14 dispatcher supplies the same document, visibility and anchor checks as composition.
(function (rt) {
  var evaluateStoryActiveVisibleCheck = rt.tocHost.evaluateStoryActiveVisibleCheck;
  var isTextFrameOnMaster = rt.tocHost.isTextFrameOnMaster;
  var requireSingleDocTarget = rt.tocHost.requireSingleDocTarget;
  var resolveNativeStoryAnchor = rt.tocHost.resolveNativeStoryAnchor;

  function usable(item) {
    return !!item && !!item.isValid;
  }

  function hasText(value) {
    return typeof value === "string" && /\S/.test(value);
  }

  function validPageLabel(label) {
    return hasText(label) && label.length <= 64;
  }

  function validIndex(index) {
    return rt.isSafeInt(index) && index >= 0;
  }

  function anySpecified(params, fields) {
    for (var i = 0; i < fields.length; i++) {
      if (params[fields[i]] !== undefined) return true;
    }
    return false;
  }

  function matchTocLabelPage(tocEntries, label) {
    var actual = null;
    for (var tei = 0; tei < tocEntries.length; tei++) {
      var tocLine = tocEntries[tei];
      var tabIdx = tocLine.lastIndexOf("\t");
      var split = tabIdx >= 0 ? tabIdx : tocLine.lastIndexOf(" ");
      if (split < 0 || tocLine.slice(0, split).replace(/\s+$/g, "") !== label) continue;
      var tail = tocLine.slice(split + 1).replace(/^\s+|\s+$/g, "");
      if (actual !== null || !validPageLabel(tail)) return null;
      actual = tail;
    }
    return actual;
  }

  function collectPageFolioStats(doc) {
    var pagesOut = [], blankUnexpectedPages = [], pageSigParts = [], pageLabelMap = {};
    for (var pi = 0; pi < doc.pages.length; pi++) {
      var pg = doc.pages.item(pi), pLabel = rt.boundedText(pg.name);
      if (!pLabel) throw new Error("toc-page-label-unavailable");
      var itemCount = pg.allPageItems ? pg.allPageItems.length : 0;
      pagesOut.push({ pageIndex: pi, pageNumber: pi + 1, pageLabel: pLabel, itemCount: itemCount });
      pageSigParts.push(pLabel.length + ":" + pLabel + ":" + itemCount);
      var key = "$" + pLabel;
      pageLabelMap[key] = (pageLabelMap[key] || 0) + 1;
      if (itemCount === 0) blankUnexpectedPages.push(pi + 1);
    }
    return { pagesOut: pagesOut, blankUnexpectedPages: blankUnexpectedPages, pageSigParts: pageSigParts, pageLabelMap: pageLabelMap };
  }

  function requireTocStory(doc, id) {
    var result = evaluateStoryActiveVisibleCheck(doc, id);
    if (!result.check.isActiveVisible) throw new Error("toc-story-not-active");
    return result.story;
  }

  function canonicalStoryId(id) {
    return typeof id === "string" && rt.numericId(Number(id)) === id;
  }

  function validateArticleStoryIds(ids) {
    if (ids === undefined) return [];
    if (!rt.isArray(ids)) throw new Error("toc-invalid-article-story-ids");
    if (!ids.length || ids.length > 500) throw new Error("toc-invalid-article-story-ids");
    var seen = {};
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      if (!canonicalStoryId(id) || seen["$" + id]) {
        throw new Error("toc-invalid-article-story-id:" + i);
      }
      seen["$" + id] = true;
    }
    return ids;
  }

  function firstTextFrame(story, id) {
    var points = story.insertionPoints;
    var point = points && points.item(0);
    if (!usable(point) || point.index !== 0) throw new Error("toc-article-start-unavailable:" + id);
    var frames = point.parentTextFrames;
    if (!frames || frames.length !== 1) throw new Error("toc-article-start-frame-ambiguous:" + id);
    return frames[0];
  }

  function visibleFrame(frame) {
    if (!usable(frame) || frame.visible !== true) return false;
    return frame.itemLayer && frame.itemLayer.visible === true;
  }

  function requireArticleStartFrame(story, id) {
    var frame = firstTextFrame(story, id);
    if (!visibleFrame(frame)) {
      throw new Error("toc-article-start-frame-hidden:" + id);
    }
    if (!frame.parentStory || rt.numericId(frame.parentStory.id) !== id) throw new Error("toc-article-frame-story-mismatch:" + id);
    return frame;
  }

  function samePage(actual, page, index) {
    if (!usable(actual) || !rt.numericId(page.id)) return false;
    return actual.id === page.id && actual.documentOffset === index;
  }

  function requireArticlePage(doc, page, id) {
    if (!usable(page) || isTextFrameOnMaster(page)) throw new Error("toc-article-page-unavailable:" + id);
    var index = page.documentOffset;
    if (!validIndex(index) || index >= doc.pages.length) throw new Error("toc-article-page-index-invalid:" + id);
    var actual = doc.pages.item(index);
    if (!samePage(actual, page, index)) {
      throw new Error("toc-article-page-identity-mismatch:" + id);
    }
    return actual;
  }

  function readArticleStart(doc, id) {
    var result = evaluateStoryActiveVisibleCheck(doc, id);
    if (!result.check.isActiveVisible || rt.numericId(result.story.id) !== id) throw new Error("toc-article-story-not-active:" + id);
    var page = requireArticleStartFrame(result.story, id).parentPage;
    var actual = requireArticlePage(doc, page, id);
    var label = page.name;
    if (!validPageLabel(label) || actual.name !== label) {
      throw new Error("toc-article-page-label-mismatch:" + id);
    }
    return { storyId: id, pageIndex: actual.documentOffset, pageLabel: label };
  }

  function measureArticleStarts(doc, ids, pageStats) {
    var starts = [];
    for (var i = 0; i < ids.length; i++) {
      var start = readArticleStart(doc, ids[i]);
      starts.push(start);
      if (!pageStats) continue;
      var page = pageStats.pagesOut[start.pageIndex];
      if (!page || page.pageLabel !== start.pageLabel) throw new Error("toc-article-page-changed:" + ids[i]);
      pageStats.pageSigParts.push("story:" + start.storyId + ":" + start.pageIndex + ":" + start.pageLabel.length + ":" + start.pageLabel);
    }
    return starts;
  }

  function collectTocLines(tocStory) {
    var tocEntries = [];
    if (!tocStory) return tocEntries;
    if (!tocStory.paragraphs || tocStory.overflows !== false) throw new Error("toc-story-unreadable-or-overset");
    for (var tpi = 0; tpi < tocStory.paragraphs.length; tpi++) {
      var line = String(tocStory.paragraphs.item(tpi).contents || "").replace(/[\r\n]+$/g, "");
      if (line.length > 256) throw new Error("toc-entry-too-long");
      if (/\S/.test(line)) tocEntries.push(line);
    }
    return tocEntries;
  }

  function resolveActualTocPage(exp, pageStats, tocEntries) {
    var observed = matchTocLabelPage(tocEntries, exp.label);
    if (observed !== exp.expectedPage) return observed;
    if (exp.pageIndex === undefined) return pageStats.pageLabelMap["$" + observed] === 1 ? observed : null;
    var page = pageStats.pagesOut[exp.pageIndex];
    return page ? page.pageLabel : null;
  }

  function validateExpectedTocPage(entry) {
    var page = entry.expectedPage;
    if (!validPageLabel(page)) throw new Error("toc-invalid-expected-page");
    if (entry.pageIndex !== undefined && !validIndex(entry.pageIndex)) throw new Error("toc-invalid-page-index");
  }

  function hasPageTarget(entry) {
    if (!entry || !hasText(entry.label)) throw new Error("toc-invalid-label");
    return entry.expectedPage !== undefined || entry.pageIndex !== undefined;
  }

  function validateTocTargets(expectedEntries, tocStoryId) {
    var targets = 0, seen = {};
    for (var i = 0; i < expectedEntries.length; i++) {
      var entry = expectedEntries[i];
      if (!hasPageTarget(entry)) continue;
      validateExpectedTocPage(entry);
      if (seen["$" + entry.label]) throw new Error("toc-ambiguous-label");
      seen["$" + entry.label] = true;
      targets++;
    }
    if (!targets && !tocStoryId) return false;
    if (targets !== expectedEntries.length) throw new Error("toc-incomplete-targets");
    return targets > 0;
  }

  function collectMismatchedFolios(expectedEntries, pageStats, tocEntries) {
    var mismatchedFolios = [];
    for (var ei = 0; ei < expectedEntries.length; ei++) {
      var exp = expectedEntries[ei];
      var expPage = exp.expectedPage;
      var actualFound = resolveActualTocPage(exp, pageStats, tocEntries);
      if (actualFound !== expPage) {
        mismatchedFolios.push({
          label: rt.boundedTextSafe(exp.label, 160) || "entry",
          expectedPage: expPage,
          actualPage: actualFound
        });
      }
    }
    return mismatchedFolios;
  }

  var RESERVED_TOC_MARKER = "[[FOLIOWEAVE_CONTENTS]]";

  function validTocField(value, limit) {
    return typeof value === "string" && value.length > 0 && value.length <= limit &&
      !/^\s|\s$|[\x00-\x1f\x7f\u2028\u2029]/.test(value);
  }

  function validateReservedTitles(titles, count) {
    if (!count) throw new Error("toc-title-count-mismatch");
    if (!rt.isArray(titles) || titles.length !== count) throw new Error("toc-title-count-mismatch");
    var seen = {};
    for (var i = 0; i < titles.length; i++) {
      if (!validTocField(titles[i], 160) || seen["$" + titles[i]]) throw new Error("toc-invalid-or-duplicate-title");
      seen["$" + titles[i]] = true;
    }
  }

  function previousTitle(row) {
    var fields = typeof row === "string" ? row.split("\t") : [];
    if (fields.length !== 2 || !validTocField(fields[1], 64)) throw new Error("toc-invalid-previous-row");
    return fields[0];
  }

  function previousTocText(rows, count) {
    if (rows === undefined) return RESERVED_TOC_MARKER;
    if (!rt.isArray(rows) || rows.length !== count) throw new Error("toc-previous-count-mismatch");
    var titles = [];
    for (var i = 0; i < rows.length; i++) {
      titles.push(previousTitle(rows[i]));
    }
    validateReservedTitles(titles, count);
    return rows.join("\r");
  }

  function reservedPage(doc, story, id) {
    if (!story.textContainers || story.textContainers.length !== 1) throw new Error("toc-frame-count-changed");
    var frame = requireArticleStartFrame(story, id);
    if (frame.id !== story.textContainers[0].id) throw new Error("toc-frame-identity-changed");
    return requireArticlePage(doc, frame.parentPage, id);
  }

  function checkReservedStory(doc, binding) {
    if (resolveNativeStoryAnchor(doc, binding.anchor) !== binding.id) throw new Error("toc-anchor-changed");
    var story = requireTocStory(doc, binding.id);
    if (rt.numericId(story.id) !== binding.id) throw new Error("toc-story-identity-mismatch");
    reservedPage(doc, story, binding.id);
    if (!binding.verifyOnly && story.contents !== binding.previous) throw new Error("toc-content-mismatch");
    return story;
  }

  function checkReservedMarker(doc, id) {
    for (var i = 0; i < doc.stories.length; i++) {
      var other = doc.stories.item(i);
      if (rt.numericId(other.id) !== id && other.contents === RESERVED_TOC_MARKER) throw new Error("toc-duplicate-marker");
    }
  }

  function savedReadback(doc, params) {
    if (params.previousTocEntries !== undefined) return false;
    if (params.allowUnsaved !== false || !params.expectedPath) return false;
    return doc.saved === true && doc.modified === false;
  }

  function validateReservedMode(doc, params) {
    if (anySpecified(params, ["tocStyleName", "tocStoryId", "expectedEntries"])) {
      throw new Error("toc-conflicting-targets");
    }
    if (params.verifyOnly !== undefined && typeof params.verifyOnly !== "boolean") throw new Error("toc-invalid-mode");
    if (!params.verifyOnly) return;
    if (!savedReadback(doc, params)) throw new Error("toc-reopened-saved-target-required");
  }

  function bindReservedToc(doc, params, ids) {
    if (!anySpecified(params, ["tocStoryAnchor", "articleTitles", "verifyOnly", "previousTocEntries"])) return null;
    validateReservedMode(doc, params);
    validateReservedTitles(params.articleTitles, ids.length);
    var id = resolveNativeStoryAnchor(doc, params.tocStoryAnchor);
    for (var i = 0; i < ids.length; i++) {
      if (id === ids[i]) throw new Error("toc-target-is-article");
    }
    checkReservedMarker(doc, id);
    return {
      id: id, anchor: params.tocStoryAnchor, titles: params.articleTitles,
      verifyOnly: params.verifyOnly === true, previous: previousTocText(params.previousTocEntries, ids.length)
    };
  }

  function reservedTocTargets(binding, starts, pageStats) {
    var targets = [];
    for (var i = 0; i < starts.length; i++) {
      var start = starts[i], label = start.pageLabel;
      if (!validTocField(label, 64) || pageStats.pageLabelMap["$" + label] !== 1) throw new Error("toc-ambiguous-page-label");
      targets.push({ label: binding.titles[i], expectedPage: label, pageIndex: start.pageIndex, order: i });
    }
    targets.sort(function (a, b) { return a.pageIndex - b.pageIndex || a.order - b.order; });
    return targets;
  }

  function reservedTocText(targets) {
    var lines = [];
    for (var i = 0; i < targets.length; i++) lines.push(targets[i].label + "\t" + targets[i].expectedPage);
    return lines.join("\r");
  }

  function writeReservedToc(doc, binding, targets) {
    var story = checkReservedStory(doc, binding);
    var next = reservedTocText(targets);
    if (binding.previous === next) return;
    rt.withLiteralText(doc, function () { story.contents = next; });
    if (story.contents !== next) throw new Error("toc-write-readback-mismatch");
    binding.previous = next;
  }

  function measureTocLayout(doc, session) {
    var pageStats = collectPageFolioStats(doc);
    var starts = measureArticleStarts(doc, session.ids, pageStats);
    var targets = session.binding ? reservedTocTargets(session.binding, starts, pageStats) : session.targets;
    return { stats: pageStats, starts: starts, targets: targets };
  }

  function confirmTocText(binding, story, content, targets) {
    if (!binding) return true;
    if (story.contents !== content) throw new Error("toc-content-mismatch");
    var matches = content === reservedTocText(targets);
    if (binding.verifyOnly && !matches) throw new Error("toc-content-mismatch");
    return matches;
  }

  function evaluateTocIteration(doc, session, layout) {
    var pageStats = layout.stats, tocStory = null;
    if (session.binding) tocStory = checkReservedStory(doc, session.binding);
    else if (session.storyId) tocStory = requireTocStory(doc, session.storyId);
    var tocEntries = collectTocLines(tocStory);
    var content = tocEntries.join("\r");
    var matches = confirmTocText(session.binding, tocStory, content, layout.targets);
    var mismatches = collectMismatchedFolios(layout.targets, pageStats, tocEntries);
    return {
      pagesOut: pageStats.pagesOut,
      articleStarts: layout.starts,
      blankUnexpectedPages: pageStats.blankUnexpectedPages,
      tocEntries: tocEntries,
      mismatchedFolios: mismatches,
      verified: matches && layout.targets.length > 0 && layout.targets.length === tocEntries.length && mismatches.length === 0,
      layoutSignature: pageStats.pageSigParts.join("|"),
      contentSignature: content
    };
  }

  function resolveTocStyle(doc, tocStyleName) {
    if (!tocStyleName || typeof tocStyleName !== "string") return null;
    try {
      var candidateToc = doc.tocStyles.itemByName(tocStyleName);
      if (candidateToc && candidateToc.isValid) return candidateToc;
    } catch (_eTocStyle) {}
    throw new Error("toc-style-not-found");
  }

  function runTocUpdatePass(doc, tocStyle) {
    if (tocStyle) doc.createTOC(tocStyle, true);
    try {
      if (doc.crossReferenceSources && doc.crossReferenceSources.length > 0) doc.crossReferenceSources.everyItem().update();
    } catch (_eXref) { throw new Error("toc-cross-reference-update-failed"); }
    doc.recompose();
  }

  function resolveTocMaxIterations(rawMax) {
    if (!rt.isSafeInt(rawMax) || rawMax < 1) return 3;
    return Math.min(rawMax, 5);
  }

  function prepareTocSession(doc, params) {
    var ids = validateArticleStoryIds(params.articleStoryIds);
    var binding = bindReservedToc(doc, params, ids);
    if (params.tocStoryId) requireTocStory(doc, params.tocStoryId);
    if (params.expectedEntries !== undefined && !rt.isArray(params.expectedEntries)) throw new Error("toc-invalid-targets");
    var entries = params.expectedEntries || [];
    return {
      ids: ids, binding: binding, storyId: params.tocStoryId, style: resolveTocStyle(doc, params.tocStyleName),
      targets: validateTocTargets(entries, params.tocStoryId) ? entries : []
    };
  }

  function advanceTocLayout(doc, session, layout) {
    if (session.binding && session.binding.verifyOnly) return measureTocLayout(doc, session);
    if (session.binding) writeReservedToc(doc, session.binding, layout.targets);
    runTocUpdatePass(doc, session.style);
    return measureTocLayout(doc, session);
  }

  function confirmedRows(layout, session, snapshot) {
    if (layout.targets.length && !snapshot.verified) return false;
    return !session.storyId || snapshot.tocEntries.length > 0;
  }

  function handleUpdateTocAndFolios(params, heartbeatPath) {
    var doc = requireSingleDocTarget(params, "missing-toc-params");
    var maxIterations = resolveTocMaxIterations(params.maxIterations);
    var session = prepareTocSession(doc, params);
    // Reject unmeasurable targets before any TOC or cross-reference update.
    var layout = measureTocLayout(doc, session);
    var previous = null, snapshot, iterations = 0;
    var layoutConverged = false, converged = false;

    for (var iter = 1; iter <= maxIterations; iter++) {
      iterations = iter;
      rt.writeHeartbeat(heartbeatPath, "updating-toc-and-folios", { iteration: iter });
      layout = advanceTocLayout(doc, session, layout);
      snapshot = evaluateTocIteration(doc, session, layout);
      layoutConverged = previous !== null && snapshot.pagesOut.length > 0 && previous.layoutSignature === snapshot.layoutSignature;
      converged = layoutConverged && previous.contentSignature === snapshot.contentSignature &&
        confirmedRows(layout, session, snapshot);
      if (converged) break;
      previous = snapshot;
    }

    var result = {
      ok: true,
      operation: "update-toc-and-folios",
      capturedAt: rt.isoNow(),
      documentId: rt.numericId(doc.id),
      converged: converged,
      layoutConverged: layoutConverged,
      tocContentVerified: snapshot.verified,
      iterations: iterations,
      maxIterations: maxIterations,
      tocEntriesCount: snapshot.tocEntries.length,
      tocEntries: snapshot.tocEntries,
      pages: snapshot.pagesOut,
      articleStarts: snapshot.articleStarts,
      mismatchedFolios: snapshot.mismatchedFolios,
      blankUnexpectedPages: snapshot.blankUnexpectedPages
    };
    if (session.binding) {
      result.tocStoryAnchor = session.binding.anchor;
      result.tocStoryId = session.binding.id;
      var target = requireTocStory(doc, session.binding.id);
      result.tocPageIndex = reservedPage(doc, target, session.binding.id).documentOffset;
      result.verifyOnly = session.binding.verifyOnly;
    }
    return result;
  }

  rt.handleUpdateTocAndFolios = handleUpdateTocAndFolios;
})($.global.__fwRuntime);
