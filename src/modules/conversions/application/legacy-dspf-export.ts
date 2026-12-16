import { posix } from 'node:path';

export const LEGACY_DSPF_SUPPORT_PATH = '_alsm/dspf-support.tsx';

export const LEGACY_DSPF_SUPPORT_SOURCE = `import { isValidElement, useEffect, type ComponentPropsWithoutRef, type ReactNode } from 'react';

export function DspfGrid({ children }: { children: ReactNode }) {
  return (
    <section className="overflow-x-auto">
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(80, 0.75rem)', gridAutoColumns: '0.75rem', gridAutoRows: '1.75rem', width: 'max-content' }}>
        {children}
      </div>
    </section>
  );
}

export function GridItem({ col, row, children }: { col: number; row: number; children: ReactNode }) {
  return <div style={{ gridColumnStart: col, gridRowStart: row, whiteSpace: 'pre' }}>{children}</div>;
}

export function Input({ maxLength, ...props }: ComponentPropsWithoutRef<'input'>) {
  return <input className="rounded-sm border border-slate-400 px-1" style={{ width: \`\${maxLength ?? 16}ch\` }} maxLength={maxLength} {...props} />;
}

export function Helmet({ children }: { children: ReactNode }) {
  useEffect(() => {
    if (!isValidElement<{ children?: ReactNode }>(children) || children.type !== 'title') return;
    if (typeof children.props.children !== 'string') return;
    const previousTitle = document.title;
    document.title = children.props.children;
    return () => { document.title = previousTitle; };
  }, [children]);
  return null;
}

export const httpConfig = { domain: (import.meta.env.VITE_API_BASE_URL || '').replace(/\\/$/, '') };
`;

/** Bring saved TSX from the original DSPF generator into the export tree without updating stored results. */
export function adaptLegacyDspfExport(content: string, relativePath: string): string {
  const oldImports = [
    { pattern: /^import \{ Helmet \} from ['"]react-helmet['"];?$/m, name: 'Helmet' },
    { pattern: /^import httpConfig from ['"]\.\.\/\.\.\/config\/httpConfig['"];?$/m, name: 'httpConfig' },
    { pattern: /^import \{ GridItem \} from ['"]\.\.\/\.\.\/components\/GridSystem['"];?$/m, name: 'GridItem' },
    { pattern: /^import Input from ['"]\.\.\/\.\.\/components\/Input['"];?$/m, name: 'Input' },
  ];
  // The original generator emitted both the grid and HTTP imports, even for display-only outputs.
  if (!oldImports[1].pattern.test(content) || !oldImports[2].pattern.test(content)) return content;

  const supportNames = oldImports.filter(({ pattern }) => pattern.test(content)).map(({ name }) => name);
  let source = oldImports.reduce((value, { pattern }) => value.replace(pattern, ''), content);
  const fragmentStart = /(return\s*\(\s*)<>(\s*<Helmet>)/;
  const fragmentEnd = /<\/>(\s*\);\s*}\s*)$/;
  if (fragmentStart.test(source) && fragmentEnd.test(source)) {
    source = source.replace(fragmentStart, '$1<DspfGrid>$2').replace(fragmentEnd, '</DspfGrid>$1');
    supportNames.push('DspfGrid');
  }
  source = source.replace(
    /for\s*\(const key in formData\)\s*\{\s*if\s*\(!formData\[key\]\)\s*\{\s*return;\s*}\s*}/,
    'if (Object.values(formData).some(value => !value)) return;',
  );
  const helper = posix.relative(posix.dirname(`components/${relativePath}`), LEGACY_DSPF_SUPPORT_PATH)
    .replace(/\.tsx$/, '');
  return `import { ${supportNames.join(', ')} } from ${JSON.stringify(helper)};\n${source}`;
}
