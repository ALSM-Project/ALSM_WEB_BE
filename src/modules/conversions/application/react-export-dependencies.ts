import * as react18 from './react-export-locks/react-18.package-lock.json';
import * as react19 from './react-export-locks/react-19.package-lock.json';
import * as react18Tests from './react-export-locks/react-18-tests.package-lock.json';
import * as react19Tests from './react-export-locks/react-19-tests.package-lock.json';
import type { ExportConfiguration } from '../domain/export.types';

// Each lock was resolved from a clean directory. The lock's root package is also
// the dependency manifest for that profile, so npm ci never sees drifting ranges.
export function reactExportDependencies(config: ExportConfiguration, projectName: string) {
  const isReact19 = config.frameworkTarget === 'react-19';
  const lock = config.includeUnitTests
    ? (isReact19 ? react19Tests : react18Tests)
    : (isReact19 ? react19 : react18);
  const slug = projectName.replace(/[^a-z0-9._-]+/g, '-').replace(/^[._-]+|[._-]+$/g, '');
  const name = `${slug.slice(0, 210) || 'modernized'}-app`;
  const root = { ...lock.packages[''], name };
  return {
    manifest: JSON.stringify({
      ...root,
      private: true,
      type: 'module',
      scripts: {
        dev: 'vite',
        build: 'tsc -b && vite build',
        preview: 'vite preview',
        ...(config.includeUnitTests ? { test: 'vitest run' } : {}),
      },
    }, null, 2),
    lockfile: JSON.stringify({ ...lock, name, packages: { ...lock.packages, '': root } }, null, 2),
  };
}
