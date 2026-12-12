import * as JSZip from 'jszip';
import { ExportCodeService } from '../src/modules/conversions/application/export-code.service';
import type { ExportConfiguration } from '../src/modules/conversions/domain/export.types';

describe('React export scaffold', () => {
  const service = new ExportCodeService({} as never, {} as never, {} as never, {} as never);
  const config: ExportConfiguration = {
    projectId: 'project', projectName: 'Acme', selectedScreenIds: ['screen'],
    outputOption: 'scaffold', frameworkTarget: 'react-19', stylingOption: 'tailwind',
    includeTypeScriptStrict: true, includeUnitTests: true, includeDocumentation: true, includeStorybook: false,
  };
  const dspf = [
    "import { Helmet } from 'react-helmet';",
    "import httpConfig from '../../config/httpConfig';",
    "import { GridItem } from '../../components/GridSystem';",
    "import Input from '../../components/Input';",
    'export default function First() { return (<> <Helmet><title>First</title></Helmet><GridItem col={3} row={2}><Input /></GridItem></>); }',
  ].join('\r\n');

  it.each([
    ['react-18', false, '^18.3.1'],
    ['react-18', true, '^18.3.1'],
    ['react-19', false, '^19.2.8'],
    ['react-19', true, '^19.2.8'],
  ] as const)('matches the lock and manifest for %s, with tests = %s', async (frameworkTarget, includeUnitTests, react) => {
    const tree = service.buildReactProjectTree({ ...config, frameworkTarget, includeUnitTests }, 'Acme', [{
      screenId: 'screen', componentName: 'First', language: 'typescript',
      files: [{ relativePath: 'First.tsx', content: 'export default function First() { return null; }' }],
    }]);
    const zip = await JSZip.loadAsync(await service.zipFileTree(tree));
    const manifest = JSON.parse((await zip.file('package.json')?.async('string')) ?? '{}');
    const lock = JSON.parse((await zip.file('package-lock.json')?.async('string')) ?? '{}');
    expect(lock.packages['']).toEqual(expect.objectContaining({
      name: manifest.name, version: manifest.version,
      dependencies: manifest.dependencies, devDependencies: manifest.devDependencies,
    }));
    expect(manifest.dependencies.react).toBe(react);
    expect(Boolean(manifest.devDependencies.vitest)).toBe(includeUnitTests);
  });

  it('routes saved DSPF and named BMS screens once, with their actual export styles', async () => {
    const bms = { relativePath: 'Second.tsx', content: 'export function Second() { return null; }' };
    const tree = service.buildReactProjectTree(config, 'Acme', [
      { screenId: 'first', componentName: 'First', language: 'typescript', files: [{ relativePath: 'First.tsx', content: dspf }] },
      { screenId: 'second', componentName: 'Second', language: 'typescript', files: [bms, bms] },
    ]);
    const zip = await JSZip.loadAsync(await service.zipFileTree(tree));
    const app = await zip.file('src/App.tsx')?.async('string');
    expect(app).toContain('import Screen0 from "./components/First"');
    expect(app).toContain('import { Second as Screen1 } from "./components/Second"');
    expect(app?.match(/path="\/Second"/g)).toHaveLength(1);
    expect(await zip.file('src/components/First.tsx')?.async('string')).toContain('from "../_alsm/dspf-support"');
    expect(await zip.file('src/components/Second.tsx')?.async('string')).toBe(bms.content);
    expect(zip.file('src/_alsm/dspf-support.tsx')).not.toBeNull();
  });
});
