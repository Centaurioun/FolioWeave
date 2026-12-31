// Offline review harness. Run only in a fresh private directory with hash-checked
// FolioWeave RTF derivatives. No project mutation or native publication approval.
(function () {
  var root = File($.fileName).parent.fsName + "/";
  var target = File(root + "flow.indd"), result = File(root + "flow.txt");
  var files = Folder(root).getFiles("*.rtf");
  if (!files.length || files.length > 100 || app.documents.length || target.exists || result.exists)
    throw Error("REVIEW_CONFLICT");
  for (var k = 0; k < files.length; k++) {
    var file = File(root + k + ".rtf");
    if (!file.exists || file.alias || file.length > 16777216) throw Error("INVALID_INPUT");
  }
  var stalled = [];
  var previous = app.scriptPreferences.userInteractionLevel, doc = null, indexes = [];
  function place(frame, input) {
    var prefs = app.wordRTFImportPreferences;
    var quotes = prefs.useTypographersQuotes, strip = prefs.removeFormatting;
    try {
      prefs.useTypographersQuotes = false;
      prefs.removeFormatting = false;
      if (prefs.useTypographersQuotes || prefs.removeFormatting) throw Error("IMPORT_PREFERENCES");
      frame.place(input, false);
    } finally {
      try { prefs.removeFormatting = strip; } finally { prefs.useTypographersQuotes = quotes; }
    }
  }
  function addFrame(first) {
    if (doc.pages.length >= 400) throw Error("PAGE_LIMIT");
    var page = first ? doc.pages[0] : doc.pages.add(LocationOptions.AT_END);
    var bounds = page.bounds;
    return page.textFrames.add({geometricBounds:[bounds[0]+43,bounds[1]+71,bounds[2]-52,bounds[3]-62]});
  }
  try {
    app.scriptPreferences.userInteractionLevel = UserInteractionLevels.NEVER_INTERACT;
    doc = app.documents.add(false);
    doc.viewPreferences.horizontalMeasurementUnits = MeasurementUnits.POINTS;
    doc.viewPreferences.verticalMeasurementUnits = MeasurementUnits.POINTS;
    doc.documentPreferences.facingPages = false;
    doc.documentPreferences.pageWidth = 552.76;
    doc.documentPreferences.pageHeight = 765.35;
    for (var i = 0; i < files.length; i++) {
      var frame = addFrame(i === 0);
      indexes.push(doc.pages.length - 1);
      frame.label = "transfer-" + i;
      place(frame, File(root + i + ".rtf"));
      var story = frame.parentStory.getElements()[0], count = 1;
      doc.recompose();
      while (story.overflows) {
        if (!frame.characters.length) { stalled.push(i); break; }
        if (++count > 32) throw Error("FLOW_STALLED "+i+" "+count+" "+frame.characters.length+" "+story.characters.length+" "+frame.geometricBounds);
        var next = addFrame(false);
        next.previousTextFrame = frame;
        frame = next.getElements()[0];
        doc.recompose();
      }
    }
    doc.save(target);
    doc.close(SaveOptions.NO);
    doc = null;
    if (app.documents.length) throw Error("BUSY");
    doc = app.open(target, false);
    if (doc.fullName.fsName !== target.fsName) throw Error("IDENTITY");
    doc.recompose();
    var rows = [];
    for (var j = 0; j < files.length; j++) {
      var head = doc.pages[indexes[j]].textFrames[0];
      var end = j+1 < indexes.length ? indexes[j+1] : doc.pages.length;
      if (head.label !== "transfer-"+j || head.parentStory.textContainers.length !== end-indexes[j])
        throw Error("FRAME_IDENTITY");
      rows.push([j,head.parentStory.overflows,encodeURIComponent(String(head.parentStory.contents))].join("|"));
    }
    result.encoding = "UTF-8";
    if (!result.open("w")) throw Error("RESULT");
    try { result.write(rows.join("\n")); } finally { result.close(); }
    return [rows.length,doc.pages.length,stalled.length].join("/");
  } finally {
    try { if (doc && doc.isValid) doc.close(SaveOptions.NO); }
    finally { app.scriptPreferences.userInteractionLevel = previous; }
  }
}());
