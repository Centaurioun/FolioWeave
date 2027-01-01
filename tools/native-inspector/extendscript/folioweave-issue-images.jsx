// InDesign image placement and measurement. Loaded from the verified host module directory.
(function (rt) {
  var IMAGE_ANCHOR_LABEL = "FolioWeave.NativeImageAnchor.v1";
  var IMAGE_TOLERANCE = 0.25;

  function requireImage(condition, code) {
    if (!condition) throw new Error(code);
  }

  function isSupportedImageFileName(name, sha256) {
    if (typeof name !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) return false;
    var prefix = "fw-" + sha256 + ".";
    if (name.indexOf(prefix) !== 0) return false;
    return /^(png|jpg|jpeg|pdf|ai|psd|tif|tiff|eps)$/.test(name.slice(prefix.length).toLowerCase());
  }

  function verifyRequestedXmp(link, prop, expected, code) {
    if (typeof expected === "undefined") return null;
    var observed = null;
    try {
      observed = link.linkXmp[prop];
    } catch (_eXmp) {}
    requireImage(typeof observed === "string" && observed === expected, code);
    return observed;
  }

  function singleDocumentReady(docs) {
    return docs.length === 1 && rt.getModalState() === false;
  }

  function validateImageScope(params, docs, unsaved) {
    var code = "image-scope-invalid";
    requireImage(typeof params.apply === "boolean", code);
    requireImage(unsaved ? params.expectedPath === null : params.expectedPath, code);
    requireImage(singleDocumentReady(docs), code);
    requireImage(rt.isArray(params.items), code);
    requireImage(params.items.length > 0 && params.items.length <= 4997, code);
  }

  function imageDirectory(path) {
    var dir = new Folder(path);
    requireImage(dir.exists && !dir.alias, "image-directory-invalid");
    requireImage(dir.name === "Links" && dir.fsName === path, "image-directory-invalid");
    return dir;
  }

  function imageDocumentScope(params) {
    var docs = app.documents, apply = params.apply === true;
    var unsaved = apply || params.inspectUnsaved === true;
    validateImageScope(params, docs, unsaved);
    var doc = rt.findExactTargetDocument(docs, params.expectedNativeDocumentId, params.expectedPath, unsaved);
    var wasModified = doc.modified;
    if (unsaved) requireImage(doc.saved === false, "image-document-state");
    else requireImage(doc.saved && wasModified === false, "image-document-state");
    if (!apply) requireImage(typeof wasModified === "boolean", "image-document-state");
    return {
      docs: docs, doc: doc, dir: imageDirectory(params.directory),
      apply: apply, unsaved: unsaved, wasModified: wasModified
    };
  }

  function onlyGraphic(box) {
    var graphics = box.allGraphics;
    if (!graphics || graphics.length !== 1) throw new Error("image-graphic-ambiguous");
    return typeof graphics.item === "function" ? graphics.item(0) : graphics[0];
  }

  function indexImageAnchors(doc, budget) {
    var byAnchor = {}, rects = rt.readCollection(doc.rectangles, "image-anchor", budget);
    for (var i = 0; i < rects.length; i++) {
      var token = rects[i].extractLabel(IMAGE_ANCHOR_LABEL);
      if (!token) continue;
      if (!/^[a-f0-9]{64}$/.test(token) || byAnchor[token]) throw new Error("image-anchor-ambiguous");
      byAnchor[token] = rects[i];
    }
    return byAnchor;
  }

  function near(a, b) {
    return rt.isFiniteNum(a) && rt.isFiniteNum(b) && Math.abs(a - b) <= IMAGE_TOLERANCE;
  }

  function relativeBounds(frame, page) {
    var b = rt.roundBounds(frame.geometricBounds), p = rt.roundBounds(page.bounds);
    if (!b || !p) throw new Error("image-bounds-unavailable");
    return [b[0]-p[0], b[1]-p[1], b[2]-p[0], b[3]-p[1]];
  }

  function imageAligned(frame, page, row) {
    var rect = relativeBounds(frame, page);
    for (var k = 0; k < 4; k++) {
      if (!near(rect[k], row.rect[k])) return false;
    }
    return true;
  }

  function validateImageRow(row, page) {
    var code = "image-row-invalid";
    requireImage(page && rt.isSafeInt(row.pageIndex), code);
    requireImage(page.documentOffset === row.pageIndex, code);
    var rect = row.rect;
    requireImage(rt.isArray(rect) && rect.length === 4, code);
    if (rect[2] <= rect[0] || rect[3] <= rect[1]) throw new Error(code);
    requireImage(isSupportedImageFileName(row.name, row.sha256), code);
    requireImage(row.fit === "cover" || row.fit === "contain", code);
  }

  function emptyImagePlaceholder(frame, row) {
    return row.originalName === "empty-frame" && frame.graphics.length === 0 &&
      frame.allPageItems.length === 0 && frame.contentType === ContentType.GRAPHIC_TYPE;
  }

  function imageContentMatches(frame, row, apply) {
    if (apply && row.emptyGraphicRectangle === true) return emptyImagePlaceholder(frame, row);
    if (frame.allGraphics.length !== 1) return false;
    var link = onlyGraphic(frame).itemLink;
    return link && link.isValid && link.name === (apply ? row.originalName : row.name);
  }

  function unrotatedAndUnsheared(item) {
    return item.absoluteRotationAngle === 0 && item.absoluteShearAngle === 0;
  }

  function writableImageLayer(layer) {
    return layer.visible && !layer.locked && layer.printable !== false;
  }

  function safeImageFrame(frame, page) {
    if (frame.locked || !frame.visible) return false;
    if (frame.nonprinting || !writableImageLayer(frame.itemLayer)) return false;
    return unrotatedAndUnsheared(frame) && frame.parentPage.id === page.id;
  }

  function matchesImageFrame(frame, match) {
    if (match.anchor) {
      if (frame.id !== match.anchor.id) return false;
      if (frame.extractLabel(IMAGE_ANCHOR_LABEL) !== match.row.frameAnchor) return false;
    }
    return imageAligned(frame, match.page, match.row) && imageContentMatches(frame, match.row, match.apply);
  }

  function selectImageFrame(candidates, match) {
    var target = null;
    for (var j = 0; j < candidates.length; j++) {
      var frame = candidates[j];
      if (!matchesImageFrame(frame, match)) continue;
      requireImage(!target && safeImageFrame(frame, match.page), "image-frame-unsafe");
      target = frame;
    }
    requireImage(target && rt.numericId(target.id), "image-frame-ambiguous");
    requireImage(rt.numericId(match.page.id), "image-frame-ambiguous");
    return target;
  }

  function resolveImageAnchor(token, doc, index) {
    if (typeof token === "undefined") return null;
    if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) throw new Error("image-anchor-invalid");
    if (!index.anchors) index.anchors = indexImageAnchors(doc, index.budget);
    if (!index.anchors[token]) throw new Error("image-anchor-missing");
    return index.anchors[token];
  }

  function stagedImageFile(dir, name) {
    var file = new File(dir.fsName + "/" + name);
    requireImage(file.exists && !file.alias, "image-file-unavailable");
    requireImage(file.parent.fsName === dir.fsName, "image-file-unavailable");
    return file;
  }

  // Resolve the entire batch before the first placement, sharing one collection budget.
  function prepareImageTasks(scope, items) {
    var index = { budget: { totalItems: 0 }, anchors: null };
    var pages = rt.readCollection(scope.doc.pages, "image-page", index.budget);
    var groups = {}, used = {}, work = [];
    for (var i = 0; i < items.length; i++) {
      var row = items[i], page = pages[row.pageIndex];
      validateImageRow(row, page);
      var anchor = resolveImageAnchor(row.frameAnchor, scope.doc, index);
      var file = stagedImageFile(scope.dir, row.name);
      var key = "p" + row.pageIndex;
      if (!groups[key]) groups[key] = rt.readCollection(page.rectangles, "image-rectangle", index.budget);
      var target = selectImageFrame(groups[key], { page: page, row: row, anchor: anchor, apply: scope.apply });
      requireImage(!used["f" + target.id], "image-frame-ambiguous");
      used["f" + target.id] = true;
      work.push({ frame: target, frameId: target.id, row: row, page: page, pageId: page.id, file: file });
    }
    return work;
  }

  function sameImageTarget(task) {
    var box = task.frame, item = task.row;
    if (box.id !== task.frameId || box.parentPage.id !== task.pageId) return false;
    if (box.parentPage.documentOffset !== item.pageIndex) return false;
    return !item.frameAnchor || box.extractLabel(IMAGE_ANCHOR_LABEL) === item.frameAnchor;
  }

  function checkImageTarget(scope, expectedId, task) {
    var code = "image-target-changed";
    requireImage(singleDocumentReady(scope.docs), code);
    requireImage(scope.doc.isValid && String(scope.doc.id) === String(expectedId), code);
    requireImage(imageAligned(task.frame, task.page, task.row), code);
    requireImage(sameImageTarget(task), code);
  }

  function placeIntoEmptyFrame(box, file) {
    requireImage(!box.allGraphics.length && !box.allPageItems.length, "image-frame-occupied");
    requireImage(box.contentType === ContentType.GRAPHIC_TYPE, "image-frame-occupied");
    box.place(file, false);
    requireImage(box.allGraphics.length === 1, "image-place-failed");
  }

  function placeImageTask(task) {
    var box = task.frame, item = task.row;
    if (item.emptyGraphicRectangle === true) placeIntoEmptyFrame(box, task.file);
    else onlyGraphic(box).itemLink.relink(task.file);
    if (onlyGraphic(box).itemLink.status === LinkStatus.LINK_OUT_OF_DATE) onlyGraphic(box).itemLink.update();
    box.fit(item.fit === "cover" ? FitOptions.FILL_PROPORTIONALLY : FitOptions.PROPORTIONALLY);
    box.fit(FitOptions.CENTER_CONTENT);
  }

  function checkImagePlacement(task, graphic, link) {
    var code = "image-placement-changed";
    requireImage(sameImageTarget(task), code);
    requireImage(link.isValid && link.status === LinkStatus.NORMAL, code);
    requireImage(rt.localLinkFile(link).fsName === task.file.fsName, code);
    requireImage(imageAligned(task.frame, task.page, task.row), code);
    requireImage(unrotatedAndUnsheared(graphic), code);
    if (graphic.absoluteHorizontalScale <= 0 || graphic.absoluteVerticalScale <= 0) throw new Error(code);
    requireImage(near(graphic.absoluteHorizontalScale, graphic.absoluteVerticalScale), code);
  }

  function measuredImageCrop(b, g, fit) {
    var code = "image-fit-mismatch";
    var dx = g[3] - g[1] - (b[3] - b[1]), dy = g[2] - g[0] - (b[2] - b[0]);
    requireImage(near((b[0] + b[2]) / 2, (g[0] + g[2]) / 2), code);
    requireImage(near((b[1] + b[3]) / 2, (g[1] + g[3]) / 2), code);
    // A proportional fit touches at least one pair of opposite edges.
    requireImage(near(dx, 0) || near(dy, 0), code);
    if (fit === "cover") {
      if (dx < -IMAGE_TOLERANCE || dy < -IMAGE_TOLERANCE) throw new Error(code);
    } else if (dx > IMAGE_TOLERANCE || dy > IMAGE_TOLERANCE) throw new Error(code);
    return {
      topPt: Math.round((g[0] - b[0]) * 1000) / 1000,
      leftPt: Math.round((g[1] - b[1]) * 1000) / 1000,
      bottomPt: Math.round((b[2] - g[2]) * 1000) / 1000,
      rightPt: Math.round((b[3] - g[3]) * 1000) / 1000
    };
  }

  function inspectImageTask(task) {
    var box = task.frame, item = task.row;
    var graphic = onlyGraphic(box), current = graphic.itemLink;
    checkImagePlacement(task, graphic, current);
    var b = relativeBounds(box, task.page), g = relativeBounds(graphic, task.page);
    var cropBounds = measuredImageCrop(b, g, item.fit);
    var ppiPair = rt.extractEffectivePpiPair(graphic);
    var captionText = verifyRequestedXmp(current, "description", item.captionText, "image-caption-mismatch");
    var creditText = verifyRequestedXmp(current, "author", item.creditText, "image-credit-mismatch");
    var frameResult = {
      frameRef: item.frameRef,
      sha256: item.sha256,
      pageIndex: box.parentPage.documentOffset,
      nativePageId: rt.numericId(box.parentPage.id),
      nativeFrameId: rt.numericId(box.id),
      linkedFilePath: rt.localLinkFile(current).fsName,
      bounds: b,
      graphic: g,
      cropBounds: cropBounds
    };
    if (item.frameAnchor) frameResult.frameAnchor = box.extractLabel(IMAGE_ANCHOR_LABEL);
    if (ppiPair) frameResult.measuredEffectivePpi = Math.min(ppiPair[0], ppiPair[1]);
    if (captionText !== null) frameResult.captionText = captionText;
    if (creditText !== null) frameResult.creditText = creditText;
    return frameResult;
  }

  function runImageTasks(scope, params, heartbeatPath) {
    var work = prepareImageTasks(scope, params.items), frames = [];
    for (var n = 0; n < work.length; n++) {
      checkImageTarget(scope, params.expectedNativeDocumentId, work[n]);
      if (scope.apply) {
        rt.writeHeartbeat(heartbeatPath, "placing-image", { index: n });
        placeImageTask(work[n]);
      }
      frames.push(inspectImageTask(work[n]));
    }
    return frames;
  }

  function handleIssueImages(params, heartbeatPath) {
    var scope = imageDocumentScope(params), doc = scope.doc;
    var units = app.scriptPreferences.measurementUnit;
    try {
      app.scriptPreferences.measurementUnit = MeasurementUnits.POINTS;
      var frames = runImageTasks(scope, params, heartbeatPath);
      if (!scope.apply) {
        requireImage(doc.modified === scope.wasModified && doc.saved === !scope.unsaved, "image-inspection-mutated-document");
      }
      return { ok: true, operation: "issue-images", documentId: rt.numericId(doc.id), applied: scope.apply, frames: frames };
    } finally {
      app.scriptPreferences.measurementUnit = units;
    }
  }

  rt.handleIssueImages = handleIssueImages;
})($.global.__fwRuntime);
