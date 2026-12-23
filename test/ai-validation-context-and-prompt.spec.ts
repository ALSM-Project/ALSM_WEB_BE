import { ContextMinimizationService, javaBoilerplateIndices } from '../src/modules/validation/application/context-minimization.service';
import {
  buildAiValidationPrompt,
  SEMANTIC_COBOL_JAVA_PROMPT_VERSION,
} from '../src/modules/validation/infrastructure/ai-validation.prompt';

const modelSource = [
  'public class DemoModel {',
  '\tprivate Record amount;',
  '\tpublic DemoModel() {',
  '\t\tamount = record.subSequence(0,9).withFormat("9(09)");',
  '\t}',
  '',
  '\tpublic int getAmount() {',
  '\t\treturn amount.toInt();',
  '\t}',
  '',
  '\tpublic void setAmount(int value) {',
  '\t\tamount.set(value, amount.getOffset(), amount.getEnd());',
  '\t}',
  '',
  '\tpublic void setAmount(String value) {',
  '\t\tamount.set(value, amount.getOffset(), amount.getEnd());',
  '\t}',
  '}',
].join('\n');

describe('context for AI validation', () => {
  const minimizer = new ContextMinimizationService();

  it('finds setter overload blocks and blank lines as boilerplate', () => {
    const omitted = javaBoilerplateIndices(modelSource.split('\n'));
    expect([...omitted].sort((a, b) => a - b)).toEqual([5, 9, 10, 11, 12, 13, 14, 15, 16]);
  });

  it('treats the generated getXxxRaw() accessors as boilerplate too', () => {
    const lines = ['class M {', '\tpublic int getA() {', '\t\treturn a.toInt();', '\t}', '\tpublic String getARaw() {', '\t\treturn a.toString();', '\t}', '}'];
    expect([...javaBoilerplateIndices(lines)].sort((x, y) => x - y)).toEqual([4, 5, 6]);
  });

  it('sends a generated Model whole except the boilerplate, with original line numbers', () => {
    const out = minimizer.minimizeFile(
      { path: 'DemoModel.java', content: modelSource },
      { maxSnippetCharsPerFile: 90_000, fullFileThresholdLines: 0, omitJavaBoilerplate: true },
    );
    expect(out.numberedSnippet).toContain('4 | \t\tamount = record.subSequence(0,9).withFormat("9(09)");');
    expect(out.numberedSnippet).toContain('7 | \tpublic int getAmount() {');
    expect(out.numberedSnippet).not.toContain('setAmount');
    expect(out.numberedSnippet).toContain('18 | }');
    expect(out.coverageRatio).toBe(1);
    expect(out.wasMinimized).toBe(false);
    expect(out.skippedRangesCount).toBe(0);
  });

  it('keeps a long logic file whole instead of cutting it at 600 lines', () => {
    const lines = Array.from({ length: 700 }, (_, i) => `        MOVE ${i} TO WS-X${i}.`);
    const out = minimizer.minimizeFile(
      { path: 'Tasklet.java', content: lines.join('\n') },
      { maxSnippetCharsPerFile: 120_000, fullFileThresholdLines: 3_000 },
    );
    expect(out.coverageRatio).toBe(1);
    expect(out.wasMinimized).toBe(false);
  });

  it('tells the model not to report absent evidence, missing externals or padding', () => {
    const { instructions } = buildAiValidationPrompt(
      { conversionJobId: 'j', sourceFiles: [], targetFiles: [] },
      SEMANTIC_COBOL_JAVA_PROMPT_VERSION,
    );
    expect(instructions).toContain('Never report something because it is not shown');
    expect(instructions).toContain('omit any finding below 0.7');
    expect(instructions).toContain('do not pad the list');
    expect(instructions).toContain('left out; the line numbers keep their original values');
    expect(instructions).not.toContain('at most the 8 highest-severity');
  });
});
