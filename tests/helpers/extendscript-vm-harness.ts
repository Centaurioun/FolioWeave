import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import {
  DEFAULT_HOST_RUNTIME_JSX_PATH,
  type AppleEventDispatchInput,
  type AppleEventDispatchOutput,
} from '../../packages/native-bridge/src/appleevent-runner.ts';

const jsxSource = readFileSync(DEFAULT_HOST_RUNTIME_JSX_PATH, 'utf8');

export function createMockExtendScriptHost(initialDocs: any[] = [], modalState = false) {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'fw-jsx-test-vm-'));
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
      return files.has(this.fsName) || existsSync(this.fsName);
    }
    open(mode: 'r' | 'w'): boolean {
      this.mode = mode;
      return true;
    }
    read(): string {
      if (files.has(this.fsName)) return files.get(this.fsName) ?? '';
      try {
        return readFileSync(this.fsName, 'utf8');
      } catch {
        return '';
      }
    }
    write(content: string): void {
      files.set(this.fsName, content);
      try {
        writeFileSync(this.fsName, content, 'utf8');
      } catch {
        // Ignore in memory-only test paths
      }
    }
    close(): void {
      this.mode = null;
    }
  }

  function makeCollection<T>(items: T[], startId = 1000) {
    let currentId = startId;
    return {
      get length() {
        return items.length;
      },
      item(index: number) {
        return items[index];
      },
      itemByName(name: string) {
        return items.find((it: any) => it && (it as any).name === name);
      },
      itemByID(id: number) {
        return items.find((it: any) => it && (it as any).id === id);
      },
      add(props?: { name?: string }) {
        currentId += 1;
        const item = { id: currentId, name: props?.name ?? `Item-${currentId}`, isValid: true } as unknown as T;
        items.push(item);
        return item;
      },
    };
  }

  const pdfExportPresets = [
    { name: '[High Quality Print]', isValid: true },
    { name: '[Press Quality]', isValid: true },
  ];

  const fonts = [
    { name: 'Fraunces-Regular', status: 1718841198 }, // FontStatus.INSTALLED
    { name: 'SourceSerif4-Regular', status: 1718841198 },
  ];

  const app = {
    name: 'Adobe InDesign',
    version: '21.6.0.57',
    modalState,
    scriptPreferences: {
      userInteractionLevel: 'INTERACT_WITH_ALL',
    },
    pdfExportPresets: makeCollection(pdfExportPresets),
    fonts: makeCollection(fonts),
    documents: {
      get length() {
        return documents.length;
      },
      item(index: number) {
        return documents[index];
      },
      add(_showingWindow?: boolean) {
        const paragraphStyles: any[] = [
          { id: 101, name: '[No Paragraph Style]', isValid: true },
          { id: 102, name: '[Basic Paragraph]', isValid: true },
          { id: 103, name: 'Baslik_Ana', isValid: true },
          { id: 104, name: 'Govde_Metin', isValid: true },
        ];
        const characterStyles: any[] = [{ id: 201, name: '[None]', isValid: true }];
        const objectStyles: any[] = [
          { id: 301, name: '[None]', isValid: true },
          { id: 302, name: '[Normal Text Frame]', isValid: true },
        ];
        const textFrames: any[] = [];
        const stories: any[] = [];
        const links: any[] = [];

        function createStoryAndFrame(props?: Record<string, any>) {
          let internalText = '';
          const storyParagraphs: any[] = [];
          const storyId = props?.storyId ?? 401;
          const frameId = props?.frameId ?? 501;

          const story: any = {
            id: storyId,
            index: stories.length,
            isValid: true,
            overflows: false,
            get contents() {
              return internalText;
            },
            set contents(val: string) {
              internalText = val;
              storyParagraphs.length = 0;
              if (val.length > 0) {
                const paras = val.split('\r');
                for (const p of paras) {
                  storyParagraphs.push({
                    appliedParagraphStyle: paragraphStyles[1],
                    contents: p,
                  });
                }
              }
            },
            get characters() {
              return { length: internalText.length };
            },
            get paragraphs() {
              return {
                length: storyParagraphs.length,
                item(idx: number) {
                  if (idx < 0) return storyParagraphs[storyParagraphs.length + idx];
                  return storyParagraphs[idx];
                },
              };
            },
            get textContainers() {
              return textFrames;
            },
            insertionPoints: {
              item(_idx: number) {
                return {
                  set contents(textToAppend: string) {
                    internalText += textToAppend;
                    const paras = internalText.split('\r');
                    storyParagraphs.length = 0;
                    for (const p of paras) {
                      storyParagraphs.push({
                        appliedParagraphStyle: paragraphStyles[1],
                        contents: p,
                      });
                    }
                  },
                };
              },
            },
            textStyleRanges: makeCollection([{ appliedCharacterStyle: characterStyles[0] }]),
          };
          stories.push(story);

          const frame: any = {
            id: frameId,
            name: props?.name ?? 'MainFrame',
            geometricBounds: props?.geometricBounds ?? [36, 36, 180, 324],
            visible: true,
            previousTextFrame: null,
            nextTextFrame: null,
            overflows: false,
            overridden: false,
            appliedObjectStyle: objectStyles[1],
            parentStory: story,
            get contents() {
              return story.contents;
            },
            set contents(v: string) {
              story.contents = v;
            },
          };
          textFrames.push(frame);
          return frame;
        }

        // Initialize default initial story & frame
        createStoryAndFrame();

        const pageTextFrames = {
          ...makeCollection(textFrames),
          add(_layer?: any, _at?: any, _ref?: any, props?: any) {
            const actualProps = props ?? _layer ?? {};
            return createStoryAndFrame(actualProps);
          },
        };

        const page = {
          id: 210,
          index: 0,
          name: '1',
          bounds: [0, 0, 792, 612],
          appliedMaster: { id: 190, name: 'A-Master' },
          textFrames: pageTextFrames,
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
          fonts: makeCollection(fonts),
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
          paragraphStyles: makeCollection(paragraphStyles),
          characterStyles: makeCollection(characterStyles),
          objectStyles: makeCollection(objectStyles),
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
          exportFile(_format: any, targetFile: MockFile, _showingOptions: boolean, _preset: any) {
            files.set(targetFile.fsName, '%PDF-1.4\n%FolioWeave-Proof\n%%EOF');
            writeFileSync(targetFile.fsName, '%PDF-1.4\n%FolioWeave-Proof\n%%EOF', 'utf8');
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
    open(file: MockFile) {
      const doc = app.documents.add();
      doc.name = path.basename(file.fsName);
      doc.fullName = new MockFile(file.fsName);
      doc.filePath = new MockFile(path.dirname(file.fsName));
      doc.saved = true;
      doc.modified = false;
      return doc;
    },
  };

  async function runDispatch(input: AppleEventDispatchInput): Promise<AppleEventDispatchOutput> {
    const stepSlug = input.stepName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const paramsPath = path.join(input.runDir, `${stepSlug}-params.json`);
    const resultPath = path.join(input.runDir, `${stepSlug}-result.json`);
    const heartbeatPath = path.join(input.runDir, `${stepSlug}-heartbeat.json`);
    const bootstrapPath = path.join(input.runDir, `${stepSlug}-bootstrap.jsx`);

    await mkdir(input.runDir, { recursive: true });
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
      ExportFormat: { PDF_TYPE: 'PDF_TYPE' },
      FontStatus: { INSTALLED: 1718841198 },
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

  function cleanup() {
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  }

  return {
    app,
    documents,
    tempRoot,
    runDispatch,
    cleanup,
  };
}
