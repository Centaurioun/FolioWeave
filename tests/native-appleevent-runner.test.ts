import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  createOsascriptAppleEventRunner,
  createSingleFlightQueue,
  DEFAULT_HOST_RUNTIME_JSX_PATH,
  escapeExtendScriptString,
  executeGoalATask02NativeExperiment,
  RunnerSandboxError,
  type AppleEventDispatchInput,
  type AppleEventDispatchOutput,
  type RunnerLifecycleEvent,
} from '../packages/native-bridge/src/appleevent-runner.ts';
import {
  acquireDurableHostLock,
  HostLockStateError,
  type HostLockPayload,
} from '../packages/native-bridge/src/durable-host-lock.ts';

const jsxSource = readFileSync(DEFAULT_HOST_RUNTIME_JSX_PATH, 'utf8');

function createMockExtendScriptHost(initialDocs: any[] = [], modalState = false) {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'fw-jsx-vm-'));
  const files = new Map<string, string>();
  const documents = [...initialDocs];

  class MockFile {
    readonly fsName: string;
    encoding = 'UTF-8';
    lineFeed = 'Unix';
    private mode: 'r' | 'w' | null = null;
    constructor(inputPath: string | MockFile) {
      this.fsName = typeof inputPath === 'string' ? inputPath : inputPath.fsName;
    }
    get exists(): boolean {
      return files.has(this.fsName);
    }
    open(mode: 'r' | 'w'): boolean {
      this.mode = mode;
      return true;
    }
    read(): string {
      return files.get(this.fsName) ?? '';
    }
    write(content: string): void {
      files.set(this.fsName, content);
      try {
        writeFileSync(this.fsName, content, 'utf8');
      } catch {
        // Ignore if directory does not exist on real disk in pure VM tests
      }
    }
    close(): void {
      this.mode = null;
    }
  }

  function makeCollection<T>(items: T[], nextId?: number) {
    return {
      get length() {
        return items.length;
      },
      item(index: number) {
        return items[index];
      },
      ...(nextId !== undefined
        ? {
            add(props: { name: string }) {
              const st = { id: nextId, name: props.name } as unknown as T;
              items.push(st);
              return st;
            },
          }
        : {}),
    };
  }

  const app = {
    name: 'Adobe InDesign',
    version: '21.6.0.57',
    modalState,
    scriptPreferences: {
      userInteractionLevel: 'INTERACT_WITH_ALL',
    },
    documents: {
      get length() {
        return documents.length;
      },
      item(index: number) {
        return documents[index];
      },
      add(_showingWindow?: boolean) {
        const paragraphStyles: any[] = [
          { id: 101, name: '[No Paragraph Style]' },
          { id: 102, name: '[Basic Paragraph]' },
        ];
        const characterStyles: any[] = [{ id: 201, name: '[None]' }];
        const objectStyles: any[] = [
          { id: 301, name: '[None]' },
          { id: 302, name: '[Normal Text Frame]' },
        ];
        const textFrames: any[] = [];
        const stories: any[] = [];
        const links: any[] = [];

        const page = {
          id: 210,
          index: 0,
          name: '1',
          bounds: [0, 0, 792, 612],
          appliedMaster: { id: 190, name: 'A-Master' },
          textFrames: {
            add(_layer: unknown, _at: unknown, _ref: unknown, props: Record<string, any>) {
              const paragraph = { appliedParagraphStyle: paragraphStyles[1] };
              const styleRange = { appliedCharacterStyle: characterStyles[0] };
              const story = {
                id: 401,
                index: 0,
                overflows: false,
                paragraphs: makeCollection([paragraph]),
                textStyleRanges: makeCollection([styleRange]),
              };
              stories.push(story);
              const frame = {
                id: 501,
                name: props.name ?? null,
                geometricBounds: props.geometricBounds ?? [36, 36, 180, 324],
                visible: true,
                previousTextFrame: null,
                nextTextFrame: null,
                overflows: false,
                overridden: false,
                appliedObjectStyle: objectStyles[1],
                parentStory: story,
                contents: '',
              };
              textFrames.push(frame);
              return frame;
            },
          },
        };

        const spread = {
          id: 110,
          index: 0,
          pages: makeCollection([page]),
        };

        const doc: any = {
          id: 42,
          name: 'Untitled-1',
          fullName: null,
          filePath: null,
          saved: false,
          modified: true,
          viewPreferences: {
            horizontalMeasurementUnits: 'POINTS',
            verticalMeasurementUnits: 'POINTS',
          },
          textPreferences: {
            typographersQuotes: true,
          },
          spreads: makeCollection([spread]),
          pages: makeCollection([page]),
          textFrames: makeCollection(textFrames),
          stories: makeCollection(stories),
          paragraphStyles: makeCollection(paragraphStyles, 103),
          characterStyles: makeCollection(characterStyles, 202),
          objectStyles: makeCollection(objectStyles, 303),
          links: makeCollection(links),
          save(targetFile: MockFile) {
            this.name = path.basename(targetFile.fsName);
            this.fullName = new MockFile(targetFile.fsName);
            this.filePath = new MockFile(path.dirname(targetFile.fsName));
            this.saved = true;
            this.modified = false;
            files.set(targetFile.fsName, 'SYNTHETIC-INDD-BINARY-BYTES-FOR-TEST');
            writeFileSync(targetFile.fsName, 'SYNTHETIC-INDD-BINARY-BYTES-FOR-TEST', 'utf8');
          },
          close(_saveOptions?: string) {
            const idx = documents.indexOf(this);
            if (idx >= 0) documents.splice(idx, 1);
          },
        };

        documents.push(doc);
        return doc;
      },
    },
  };

  async function runDispatch(input: AppleEventDispatchInput): Promise<AppleEventDispatchOutput> {
    const stepSlug = input.stepName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const paramsPath = path.join(input.runDir, `${stepSlug}-params.json`);
    const resultPath = path.join(input.runDir, `${stepSlug}-result.json`);
    const heartbeatPath = path.join(input.runDir, `${stepSlug}-heartbeat.json`);
    const bootstrapPath = path.join(input.runDir, `${stepSlug}-bootstrap.jsx`);

    const paramsText = JSON.stringify(input.params, null, 2);
    files.set(paramsPath, paramsText);
    await writeFile(paramsPath, paramsText, { mode: 0o600 });
    await writeFile(bootstrapPath, '// mock bootstrap\n', { mode: 0o600 });

    const sandbox = {
      __FW_PARAMS_PATH: paramsPath,
      __FW_RESULT_PATH: resultPath,
      __FW_HEARTBEAT_PATH: heartbeatPath,
      app,
      File: MockFile,
      UserInteractionLevels: { NEVER_INTERACT: 'NEVER_INTERACT' },
      MeasurementUnits: { POINTS: 'POINTS' },
      SaveOptions: { NO: 'NO' },
      NothingEnum: { NOTHING: Symbol('NOTHING') },
      Date,
      Math,
      String,
      Number,
      Boolean,
      Array,
      Object,
      RegExp,
      Error,
      isNaN,
      isFinite,
    };

    const stdout = String(runInNewContext(jsxSource, sandbox, { timeout: 2000 }));
    const resultJson = files.get(resultPath) ?? '';
    const parsedResult = JSON.parse(resultJson) as Record<string, any>;
    return {
      stdout,
      resultJson,
      parsedResult,
      durationMs: 12,
      paramsPath,
      resultPath,
      bootstrapPath,
      heartbeatPath,
    };
  }

  return {
    app,
    documents,
    runDispatch,
    cleanup() {
      rmSync(tempRoot, { recursive: true, force: true });
    },
  };
}

test('single-flight queue serializes concurrent native dispatches strictly in FIFO order', async () => {
  const queue = createSingleFlightQueue();
  const order: string[] = [];

  const first = queue.enqueue(async () => {
    order.push('first-start');
    await new Promise((resolve) => setTimeout(resolve, 25));
    order.push('first-end');
    return 1;
  });
  const second = queue.enqueue(async () => {
    order.push('second-start');
    order.push('second-end');
    return 2;
  });

  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1, 1);
  assert.equal(r2, 2);
  assert.deepEqual(order, ['first-start', 'first-end', 'second-start', 'second-end']);
});

test('executeGoalATask02NativeExperiment completes end-to-end against the ExtendScript runtime and validates all FolioWeave contracts', async () => {
  const host = createMockExtendScriptHost();
  const runId = `test-vm-${Date.now().toString(16)}`;
  const outputDir = path.join(process.cwd(), '.local', 'artifacts', 'goal-a', 'task-02', runId);
  try {
    const result = await executeGoalATask02NativeExperiment({
      runId,
      outputDir,
      runner: host.runDispatch,
    });

    assert.equal(result.ok, true);
    assert.equal(result.host.preflightDocumentCount, 0);
    assert.equal(result.host.postCloseDocumentCount, 0);
    assert.equal(result.validation.targetResolverPassed, true);
    assert.equal(result.validation.normalizerPassed, true);
    assert.equal(result.validation.a4ResponseValidatorPassed, true);
    assert.equal(result.validation.strictExtensionSchemaPassed, true);
    assert.equal(result.validation.preAndPostInspectionHashMatched, true);
    assert.equal(result.artifacts.derivativeSha256Before, result.artifacts.derivativeSha256After);
    assert.equal(result.normalizedEnvelope.baseInspection.target.nativeDocumentId, '42');
    assert.equal(
      JSON.stringify(result.rawPanelReport).includes('FolioWeave synthetic inspection fixture.'),
      false,
      'raw panel report must never leak story prose',
    );
    assert.equal(
      JSON.stringify(result.normalizedEnvelope).includes('FolioWeave synthetic inspection fixture.'),
      false,
      'normalized envelope must never leak story prose',
    );
  } finally {
    host.cleanup();
    await rm(outputDir, { recursive: true, force: true });
  }
});

test('executeGoalATask02NativeExperiment refuses fail-closed when preflight detects an open user document or modal state', async () => {
  const hostWithDoc = createMockExtendScriptHost([{ id: 9, saved: true, modified: false }]);
  const runId1 = `test-open-doc-${Date.now().toString(16)}`;
  const outputDir1 = path.join(process.cwd(), '.local', 'artifacts', 'goal-a', 'task-02', runId1);
  try {
    await assert.rejects(
      () => executeGoalATask02NativeExperiment({ runId: runId1, outputDir: outputDir1, runner: hostWithDoc.runDispatch }),
      /zero open documents required/,
    );
  } finally {
    hostWithDoc.cleanup();
    await rm(outputDir1, { recursive: true, force: true });
  }

  const hostModal = createMockExtendScriptHost([], true);
  const runId2 = `test-modal-${Date.now().toString(16)}`;
  const outputDir2 = path.join(process.cwd(), '.local', 'artifacts', 'goal-a', 'task-02', runId2);
  try {
    await assert.rejects(
      () => executeGoalATask02NativeExperiment({ runId: runId2, outputDir: outputDir2, runner: hostModal.runDispatch }),
      /modal state/,
    );
  } finally {
    hostModal.cleanup();
    await rm(outputDir2, { recursive: true, force: true });
  }
});

test('executeGoalATask02NativeExperiment refuses output directories outside .local/artifacts/goal-a/task-02/', async () => {
  const host = createMockExtendScriptHost();
  const outsideDir = path.join(tmpdir(), `fw-outside-${Date.now()}`);
  try {
    await assert.rejects(
      () => executeGoalATask02NativeExperiment({ outputDir: outsideDir, runner: host.runDispatch }),
      /must be inside/,
    );
  } finally {
    host.cleanup();
    await rm(outsideDir, { recursive: true, force: true });
  }
});

function loadEs3JsonParseWithoutGlobalJson(): (text: string) => unknown {
  const maxDepthMatch = jsxSource.match(/var MAX_JSON_DEPTH = \d+;/);
  const isFiniteMatch = jsxSource.match(/function isFiniteNum\(v\) \{[\s\S]*?\n  \}/);
  const parserStart = jsxSource.indexOf('  function parseJsonEs3(text) {');
  const parserEnd = jsxSource.indexOf('  function readUtf8File(filePath) {');
  assert.ok(maxDepthMatch, 'MAX_JSON_DEPTH constant must exist in host runtime');
  assert.ok(isFiniteMatch, 'isFiniteNum helper must exist in host runtime');
  assert.ok(parserStart >= 0 && parserEnd > parserStart, 'parseJsonEs3 and jsonParse must exist in host runtime');

  const snippet = [
    '(function () {',
    maxDepthMatch[0],
    isFiniteMatch[0],
    jsxSource.slice(parserStart, parserEnd),
    'return jsonParse;',
    '})();',
  ].join('\n');

  const sandbox = {
    JSON: undefined,
    eval: () => {
      throw new Error('eval-must-not-be-called');
    },
    Number,
    String,
    Array,
    Object,
    Error,
    isNaN,
    isFinite,
  };

  const fn = runInNewContext(snippet, sandbox, { timeout: 2000 });
  assert.equal(typeof fn, 'function');
  return fn as (text: string) => unknown;
}

test('folioweave-host-runtime.jsx removes eval() and pure ES3 jsonParse decodes RFC 8259 payloads including raw U+2028, U+2029, surrogate pairs, and Turkish text without global JSON', () => {
  assert.equal(/\beval\s*\(/.test(jsxSource), false, 'host runtime must not contain eval(...)');
  const jsonParse = loadEs3JsonParseWithoutGlobalJson();

  const rawPayload =
    '{' +
    '"lineSep":"Satır\u2028sonu",' +
    '"paraSep":"Paragraf\u2029ayırıcı",' +
    '"turkish":"ÇğıİöşüçĞIİÖŞÜ — İstanbul\'da ılık öğle",' +
    '"surrogate":"\\uD83D\\uDE00\\uD83C\\uDDF9\\uD83C\\uDDF7",' +
    '"escapes":"\\"\\\\\\/\\b\\f\\n\\r\\t",' +
    '"numbers":[0,-0,42,-17.25,1e5,-2.5E-3],' +
    '"bools":[true,false,null],' +
    '"emptyObj":{},' +
    '"emptyArr":[]' +
    '}';

  const decoded = structuredClone(jsonParse(rawPayload)) as Record<string, unknown>;
  assert.equal(decoded.lineSep, 'Satır\u2028sonu');
  assert.equal(decoded.paraSep, 'Paragraf\u2029ayırıcı');
  assert.equal(decoded.turkish, "ÇğıİöşüçĞIİÖŞÜ — İstanbul'da ılık öğle");
  assert.equal(decoded.surrogate, '😀🇹🇷');
  assert.equal(decoded.escapes, '"\\/\b\f\n\r\t');
  assert.deepEqual(decoded.numbers, [0, -0, 42, -17.25, 100000, -0.0025]);
  assert.deepEqual(decoded.bools, [true, false, null]);
  assert.deepEqual(decoded.emptyObj, {});
  assert.deepEqual(decoded.emptyArr, []);
});

test('pure ES3 jsonParse enforces max nesting depth 32 and rejects malformed JSON and JS expressions without global JSON', () => {
  const jsonParse = loadEs3JsonParseWithoutGlobalJson();

  // Exact boundary matching appleevent-runner.ts (depth 0..32 allowed, depth 33 rejected)
  const depth32 = '['.repeat(32) + '1' + ']'.repeat(32);
  const parsed32 = jsonParse(depth32);
  assert.ok(Array.isArray(parsed32));

  const depth33 = '['.repeat(33) + '1' + ']'.repeat(33);
  assert.throws(() => jsonParse(depth33), /json-max-depth-exceeded/);

  const malformedCases: Array<[string, string]> = [
    ['empty string', ''],
    ['whitespace only', '   \t\r\n  '],
    ['trailing comma in array', '[1, 2,]'],
    ['trailing comma in object', '{"a": 1,}'],
    ['single-quoted string', "{'a': 'b'}"],
    ['unquoted object key', '{a: 1}'],
    ['leading zero positive', '01'],
    ['leading zero negative', '-01'],
    ['leading plus', '+1'],
    ['trailing decimal point', '1.'],
    ['leading decimal point', '.5'],
    ['incomplete exponent', '1e+'],
    ['unescaped newline control char', '"hello\nworld"'],
    ['unescaped NUL control char', '"hello\u0000world"'],
    ['invalid escape sequence', '"\\x20"'],
    ['truncated unicode escape', '"\\u123"'],
    ['non-hex unicode escape', '"\\u123g"'],
    ['unterminated string', '"unterminated'],
    ['unterminated array', '[1, 2'],
    ['unterminated object', '{"a": 1'],
    ['non-JSON whitespace U+2028 outside string', '\u2028{}'],
    ['BOM prefix', '\uFEFF{}'],
    ['trailing garbage', '{} []'],
    ['forbidden __proto__ key', '{"__proto__": {"polluted": true}}'],
    ['arbitrary JS IIFE', '(function(){ return 1; })()'],
    ['JS arithmetic expression', '1 + 1'],
  ];

  for (const [label, input] of malformedCases) {
    assert.throws(() => jsonParse(input), `expected malformed JSON (${label}) to throw`);
  }
});

test('folioweave-host-runtime.jsx executes place-docx-target-story without global JSON and preserves raw U+2028, U+2029, Turkish text, and surrogate pairs', () => {
  const files = new Map<string, string>();
  const paramsPath = '/tmp/fw-es3-place-params.json';
  const resultPath = '/tmp/fw-es3-place-result.json';
  const heartbeatPath = '/tmp/fw-es3-place-heartbeat.json';

  class InMemoryFile {
    readonly fsName: string;
    encoding = 'UTF-8';
    lineFeed = 'Unix';
    constructor(inputPath: string | InMemoryFile) {
      this.fsName = typeof inputPath === 'string' ? inputPath : inputPath.fsName;
    }
    get exists(): boolean {
      return files.has(this.fsName);
    }
    open(_mode: 'r' | 'w'): boolean {
      return true;
    }
    read(): string {
      return files.get(this.fsName) ?? '';
    }
    write(content: string): void {
      files.set(this.fsName, content);
    }
    close(): void {}
  }

  let storyContents = '';
  const story = {
    id: 401,
    isValid: true,
    overflows: false,
    textContainers: { length: 1 },
    get contents() {
      return storyContents;
    },
    set contents(val: string) {
      storyContents = val;
    },
    insertionPoints: {
      item(_idx: number) {
        return {
          set contents(val: string) {
            storyContents += val;
          },
        };
      },
    },
    get characters() {
      return { length: storyContents.length };
    },
    get paragraphs() {
      const parts = storyContents.split('\r');
      return {
        length: parts.length,
        item(_idx: number) {
          return { appliedParagraphStyle: null };
        },
      };
    },
  };

  const doc = {
    id: 42,
    name: 'manuscript.indd',
    fullName: new InMemoryFile('/tmp/manuscript.indd'),
    saved: true,
    modified: false,
    recompose() {},
    textPreferences: { typographersQuotes: true },
    stories: {
      length: 1,
      itemByID(id: number) {
        return id === 401 ? story : null;
      },
      item(i: number) {
        return i === 0 ? story : null;
      },
    },
    paragraphStyles: {
      itemByName(_name: string) {
        return { isValid: false };
      },
    },
  };

  const app = {
    modalState: false,
    scriptPreferences: { userInteractionLevel: 'INTERACT_WITH_ALL' },
    documents: {
      length: 1,
      item(i: number) {
        return i === 0 ? doc : null;
      },
    },
  };

  const block1Text = 'İlk satır\u2028ikinci satır — Çğıİöşü';
  const block2Text = 'Paragraf\u2029ayırıcı ve emoji 😀';
  const rawParams = JSON.stringify(
    {
      operation: 'place-docx-target-story',
      expectedNativeDocumentId: '42',
      expectedPath: '/tmp/manuscript.indd',
      targetStoryId: '401',
      blocks: [
        { text: block1Text, styleName: 'Body' },
        { text: block2Text, styleName: 'Body' },
      ],
    },
    null,
    2,
  );
  // Confirm JSON.stringify emits raw U+2028 and U+2029 (the original failure trigger).
  assert.ok(rawParams.includes('\u2028'));
  assert.ok(rawParams.includes('\u2029'));
  files.set(paramsPath, rawParams);

  const runRuntime = () =>
    String(
      runInNewContext(
        jsxSource,
        {
          __FW_PARAMS_PATH: paramsPath,
          __FW_RESULT_PATH: resultPath,
          __FW_HEARTBEAT_PATH: heartbeatPath,
          JSON: undefined,
          eval: () => {
            throw new Error('eval-must-not-be-called');
          },
          app,
          File: InMemoryFile,
          UserInteractionLevels: { NEVER_INTERACT: 'NEVER_INTERACT' },
          NothingEnum: { NOTHING: Symbol('NOTHING') },
          Date,
          Math,
          String,
          Number,
          Boolean,
          Array,
          Object,
          RegExp,
          Error,
          isNaN,
          isFinite,
        },
        { timeout: 2000 },
      ),
    );

  const stdout = runRuntime();
  assert.equal(stdout, 'OK');
  assert.equal(storyContents, `${block1Text}\r${block2Text}`);
  const result = JSON.parse(files.get(resultPath) ?? '{}') as Record<string, unknown>;
  assert.equal(result.ok, true);
  assert.equal(result.storyContents, `${block1Text}\r${block2Text}`);

  // Excessive nesting depth in params fails cleanly with ok: false.
  files.set(paramsPath, '['.repeat(33) + '1' + ']'.repeat(33));
  const depthOut = runRuntime();
  assert.match(depthOut, /^ERR:json-max-depth-exceeded/);
  const depthResult = JSON.parse(files.get(resultPath) ?? '{}') as Record<string, unknown>;
  assert.equal(depthResult.ok, false);
  assert.equal(depthResult.error, 'json-max-depth-exceeded');
});

test('escapeExtendScriptString escapes U+2028 and U+2029 and bootstrap.jsx emits valid ES3 string literals', async () => {
  const input = '/tmp/sayı\u2028bölüm\u2029dosya.json';
  const escaped = escapeExtendScriptString(input);
  assert.equal(escaped.includes('\u2028'), false, 'raw U+2028 must be escaped');
  assert.equal(escaped.includes('\u2029'), false, 'raw U+2029 must be escaped');
  assert.ok(escaped.includes('\\u2028'));
  assert.ok(escaped.includes('\\u2029'));
  assert.equal(runInNewContext(escaped), input);

  // Verify bootstrap.jsx generated by createOsascriptAppleEventRunner escapes U+2028/U+2029 in paths.
  const baseTemp = mkdtempSync(path.join(tmpdir(), 'fw-es3-bootstrap-'));
  const runDirWithSeps = path.join(baseTemp, 'run\u2028sep\u2029dir');
  try {
    await mkdir(runDirWithSeps, { mode: 0o700 });
    const mockSpawn = (() => {
      const child = new EventEmitter() as any;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.pid = 99999;
      child.kill = () => true;
      setImmediate(async () => {
        child.emit('spawn');
        const resultPath = path.join(runDirWithSeps, 'step_1-result.json');
        await writeFile(resultPath, JSON.stringify({ ok: true }), 'utf8');
        child.stdout.end('OK\n');
        child.stderr.end();
        child.emit('close', 0, null);
      });
      return child;
    }) as any;

    const runner = createOsascriptAppleEventRunner({ spawn: mockSpawn });
    const out = await runner({
      runDir: runDirWithSeps,
      stepName: 'step_1',
      params: { operation: 'preflight-host', note: 'a\u2028b\u2029c' },
    });

    const bootstrapContent = await readFile(out.bootstrapPath, 'utf8');
    assert.equal(bootstrapContent.includes('\u2028'), false, 'bootstrap.jsx must not contain raw U+2028');
    assert.equal(bootstrapContent.includes('\u2029'), false, 'bootstrap.jsx must not contain raw U+2029');
    assert.ok(bootstrapContent.includes('\\u2028'));
    assert.ok(bootstrapContent.includes('\\u2029'));
  } finally {
    rmSync(baseTemp, { recursive: true, force: true });
  }
});

async function createPostDispatchRunnerFixture(prefix: string) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  const runDir = path.join(base, 'run');
  const scriptDir = path.join(base, 'scripts');
  const binDir = path.join(base, 'bin');
  await mkdir(runDir, { mode: 0o700 });
  await mkdir(scriptDir, { mode: 0o700 });
  await mkdir(binDir, { mode: 0o700 });

  const scriptPath = path.join(scriptDir, 'stub-runtime.jsx');
  await writeFile(scriptPath, '// synthetic host runtime jsx\n', { mode: 0o600 });

  const stubBin = path.join(binDir, 'stub-osascript');
  await writeFile(stubBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await chmod(stubBin, 0o755);

  const makeChild = (pid: number) => {
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      pid: number;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      kill: () => boolean;
    };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.pid = pid;
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => true;
    return child;
  };

  return {
    base,
    runDir,
    scriptDir,
    scriptPath,
    stubBin,
    makeChild,
    cleanup: () => rm(base, { recursive: true, force: true }),
  };
}

test('createOsascriptAppleEventRunner wraps malformed post-dispatch result JSON into RUNNER_PROCESS_FAILED without emitting refused', async () => {
  const fx = await createPostDispatchRunnerFixture('fw-runner-malformed-');
  try {
    const lockPath = path.join(fx.base, 'host.lock');
    const lock = await acquireDurableHostLock('job-malformed-result', {
      lockFilePath: lockPath,
      heartbeatIntervalMs: 0,
    });
    const events: RunnerLifecycleEvent[] = [];

    const stubSpawn = (() => {
      const child = fx.makeChild(71001);
      setImmediate(async () => {
        child.emit('spawn');
        const resultPath = path.join(fx.runDir, '01-malformed-result.json');
        await writeFile(resultPath, '{not-valid-json', { mode: 0o600 });
        child.stdout.end('OK\n');
        child.stderr.end();
        child.exitCode = 0;
        child.emit('close', 0, null);
      });
      return child;
    }) as unknown as typeof import('node:child_process').spawn;

    const runner = createOsascriptAppleEventRunner({
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath,
      allowedScriptRoot: fx.scriptDir,
      durableLock: lock,
      spawn: stubSpawn,
      onLifecycle: (ev) => {
        events.push(ev);
      },
    });

    await assert.rejects(
      () => runner({ runDir: fx.runDir, stepName: '01-malformed', params: { operation: 'preflight-host' }, timeoutMs: 2500 }),
      (err: unknown) => {
        assert(err instanceof RunnerSandboxError);
        assert.equal(err.code, 'RUNNER_PROCESS_FAILED');
        assert.match(err.message, /Malformed JSON in IPC result file/);
        return true;
      },
    );

    const states = events.map((e) => e.state);
    assert.deepEqual(states, ['preflight-validated', 'locked', 'dispatched', 'unknown-outcome']);
    assert.equal(states.includes('refused'), false);
    assert.equal(lock.state, 'unknown-outcome');
    assert.equal(lock.isReleased, false);
    await assert.rejects(() => lock.release(), HostLockStateError);
    const onDisk = JSON.parse(await readFile(lockPath, 'utf8')) as HostLockPayload;
    assert.equal(onDisk.state, 'unknown-outcome');
  } finally {
    await fx.cleanup();
  }
});

test('createOsascriptAppleEventRunner wraps symlinked post-dispatch result file into RUNNER_PROCESS_FAILED without emitting refused', async () => {
  const fx = await createPostDispatchRunnerFixture('fw-runner-symlink-');
  try {
    const lockPath = path.join(fx.base, 'host.lock');
    const lock = await acquireDurableHostLock('job-symlink-result', {
      lockFilePath: lockPath,
      heartbeatIntervalMs: 0,
    });
    const events: RunnerLifecycleEvent[] = [];
    const decoyPath = path.join(fx.base, 'decoy.json');
    await writeFile(decoyPath, JSON.stringify({ ok: true }), { mode: 0o600 });

    const stubSpawn = (() => {
      const child = fx.makeChild(71002);
      setImmediate(async () => {
        child.emit('spawn');
        const resultPath = path.join(fx.runDir, '02-symlink-result.json');
        await unlink(resultPath);
        await symlink(decoyPath, resultPath);
        child.stdout.end('OK\n');
        child.stderr.end();
        child.exitCode = 0;
        child.emit('close', 0, null);
      });
      return child;
    }) as unknown as typeof import('node:child_process').spawn;

    const runner = createOsascriptAppleEventRunner({
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath,
      allowedScriptRoot: fx.scriptDir,
      durableLock: lock,
      spawn: stubSpawn,
      onLifecycle: (ev) => {
        events.push(ev);
      },
    });

    await assert.rejects(
      () => runner({ runDir: fx.runDir, stepName: '02-symlink', params: { operation: 'preflight-host' }, timeoutMs: 2500 }),
      (err: unknown) => {
        assert(err instanceof RunnerSandboxError);
        assert.equal(err.code, 'RUNNER_PROCESS_FAILED');
        assert.match(err.message, /Failed to verify IPC result file/);
        return true;
      },
    );

    const states = events.map((e) => e.state);
    assert.deepEqual(states, ['preflight-validated', 'locked', 'dispatched', 'unknown-outcome']);
    assert.equal(states.includes('refused'), false);
    assert.equal(lock.state, 'unknown-outcome');
    assert.equal(lock.isReleased, false);
  } finally {
    await fx.cleanup();
  }
});

test('createOsascriptAppleEventRunner preserves pre-dispatch refused event for invalid input and timeout', async () => {
  const fx = await createPostDispatchRunnerFixture('fw-runner-refused-');
  try {
    const events: RunnerLifecycleEvent[] = [];
    const runner = createOsascriptAppleEventRunner({
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath,
      allowedScriptRoot: fx.scriptDir,
      spawn: (() => {
        throw new Error('spawn must not be called for pre-dispatch rejections');
      }) as unknown as typeof import('node:child_process').spawn,
      onLifecycle: (ev) => {
        events.push(ev);
      },
    });

    await assert.rejects(
      () => runner({ runDir: fx.runDir, stepName: '../bad-step', params: { operation: 'preflight-host' }, timeoutMs: 1000 }),
      (err: unknown) => {
        assert(err instanceof RunnerSandboxError);
        assert.equal(err.code, 'RUNNER_INVALID_INPUT');
        return true;
      },
    );
    await assert.rejects(
      () => runner({ runDir: fx.runDir, stepName: 'valid-step', params: { operation: 'preflight-host' }, timeoutMs: 0 }),
      (err: unknown) => {
        assert(err instanceof RunnerSandboxError);
        assert.equal(err.code, 'RUNNER_INVALID_TIMEOUT');
        return true;
      },
    );

    assert.deepEqual(
      events.map((e) => e.state),
      ['refused', 'refused'],
    );
  } finally {
    await fx.cleanup();
  }
});
