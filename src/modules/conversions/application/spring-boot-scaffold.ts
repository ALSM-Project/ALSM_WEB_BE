import type { ExcludedExportItem, ExportFileItem } from '../domain/export.types';
import { ALSM_RUNTIME_SOURCES } from './alsm-runtime-sources';
import {
  MAVEN_WRAPPER_CMD,
  MAVEN_WRAPPER_PROPERTIES,
  MAVEN_WRAPPER_SH,
  composeYmlContent,
  defaultDatabaseNameFor,
  deploymentGuideContent,
  dockerfileContent,
  dockerignoreContent,
  envExampleContent,
  gitignoreContent,
} from './spring-boot-deployment';
import {
  analyzeConvertedVsamMetadata,
  buildApiDocumentation,
  buildMigrationReport,
  isDomainRuntimeArtifact,
  springBatchMetadataSql,
  vsamDomainSchemaSql,
  type VsamAnalysisResult,
  type VsamTableMapping,
} from './vsam-postgres-schema';

export interface JavaSourceFile {
  relativePath: string;
  content: string;
}

export interface MigratedDataBundleInput {
  files: { path: string; content: Buffer | string }[];
  manifest?: {
    importOrder: string[];
    tables: {
      tableName: string;
      sourceFileName: string;
      sourceRecords: number;
      preparedRecords: number;
      rejectedRecords: number;
    }[];
  };
}

export interface SpringBootScaffoldInput {
  projectName: string;
  programs: { name: string; files: JavaSourceFile[] }[];
  excludedItems: ExcludedExportItem[];
  includeUnitTests: boolean;
  includeDocumentation: boolean;
  targetJavaVersion?: '17' | '21';
  migratedData?: MigratedDataBundleInput;
}

const APPLICATION_PACKAGE = 'com.alsm.modernized';
const SPRING_BOOT_VERSION = '3.3.5';

/**
 * Generated code written against the converter's own runtime (Common) uses Spring Batch 4
 * (JobBuilderFactory, StepBuilderFactory) and javax.persistence, which only exist up to
 * Spring Boot 2.x. Such code is built on Spring Boot 2.7 - the last 2.x line, which runs on
 * Java 8 up to 21 - instead of 3.3 / Java 21.
 */
const LEGACY_SPRING_BOOT_VERSION = '2.7.18';
const LEGACY_JAVA_VERSION = '1.8';
const LEGACY_RUNTIME_PREFIX = 'jp.co.alsm';
/** Lombok release that understands JDK 8 through 24; older ones break getters/setters on new JDKs. */
const LOMBOK_VERSION = '1.18.38';

/** Every converted program lives in jp.co.alsm.batch.<program>, next to jp.co.alsm.common/config. */
const BATCH_PACKAGE = 'jp.co.alsm.batch';
const LEGACY_APPLICATION_PACKAGE = 'jp.co.alsm';
const LEGACY_APPLICATION_CLASS = 'BatchApplication';
/** Package roots that belong to libraries, never to the converter's -pp/-dp output. */
const LIBRARY_ROOTS = new Set(['com', 'org', 'net', 'io', 'java', 'javax', 'jakarta', 'jp', 'lombok']);

interface BuildProfile {
  legacy: boolean;
  springBoot: string;
  java: string;
  label: string;
}

const JOB_LISTENER_IMPORT = 'jp.co.alsm.config.BaseJobExecutionListener';
const JOB_LISTENER_PATH = 'src/main/java/jp/co/alsm/config/BaseJobExecutionListener.java';
const JOB_LISTENER_SOURCE = `package jp.co.alsm.config;

import org.springframework.batch.core.JobExecution;
import org.springframework.batch.core.JobExecutionListener;
import org.springframework.batch.core.configuration.annotation.JobScope;
import org.springframework.context.annotation.Primary;
import org.springframework.stereotype.Component;

/** Listener the generated jobs register; it does nothing by default - add job-level hooks here. */
@Primary
@Component
@JobScope
public class BaseJobExecutionListener implements JobExecutionListener {

  @Override
  public void beforeJob(JobExecution jobExecution) {
  }

  @Override
  public void afterJob(JobExecution jobExecution) {
  }
}
`;

function needsJobListener(files: JavaSourceFile[], placed: PlacedJavaFile[]): boolean {
  const provided = placed.some((f) => f.packageName === 'jp.co.alsm.config' && f.className === 'BaseJobExecutionListener');
  return !provided && files.some((f) => f.content.includes(JOB_LISTENER_IMPORT));
}

function detectProfile(files: JavaSourceFile[], requestedJavaVersion?: '17' | '21'): BuildProfile {
  const legacy = files.some((f) =>
    /\b(?:JobBuilderFactory|StepBuilderFactory)\b|javax\.persistence|\bjp\.co\.alsm\./.test(f.content),
  );
  const legacyVer = requestedJavaVersion || (process.env.TARGET_JAVA_VERSION as '17' | '21') || '17';
  const modernVer = requestedJavaVersion || (process.env.TARGET_JAVA_VERSION as '17' | '21') || '21';
  return legacy
    ? {
        legacy,
        springBoot: LEGACY_SPRING_BOOT_VERSION,
        java: legacyVer,
        label: `Spring Boot 2.7 (Java ${legacyVer})`,
      }
    : { legacy, springBoot: SPRING_BOOT_VERSION, java: modernVer, label: `Spring Boot 3.3 (Java ${modernVer})` };
}

/**
 * The converter writes each program to <root>.<program> where <root> is whatever -pp/-dp it was
 * given (cobolprogramclasses on this platform). Spring has to scan the same packages it was told
 * about, so the export moves every program to jp.co.alsm.batch.<program> - package declarations,
 * imports and fully qualified names alike - and scans jp.co.alsm only.
 */
export function normalizeBatchPackages(files: JavaSourceFile[]): JavaSourceFile[] {
  const roots = new Set<string>();
  for (const file of files) {
    const match = /^([a-z]\w*)\.[a-z0-9_]\w*$/.exec(packageOf(file.content) ?? '');
    if (match && !LIBRARY_ROOTS.has(match[1])) roots.add(match[1]);
  }
  if (roots.size === 0) return files;
  const pattern = new RegExp(`(^|[^\\w.])(?:${[...roots].join('|')})\\.(?=[a-z0-9_])`, 'gm');
  return files.map((file) => ({
    relativePath: file.relativePath,
    content: file.content.replace(pattern, `$1${BATCH_PACKAGE}.`),
  }));
}

/** Packages the generated code may import without anything extra on the classpath. */
const PROVIDED_PACKAGE_PREFIXES = [
  'java.',
  'javax.',
  'jakarta.',
  'org.springframework.',
  'lombok.',
  'org.slf4j.',
  'org.junit.',
];

interface PlacedJavaFile {
  /** Path inside the project, e.g. src/main/java/cobolprogramclasses/cbact02c/Cbact02cTasklet.java */
  path: string;
  packageName?: string;
  className?: string;
  content: string;
}

/** A program the converted code calls but that was not part of the conversion. */
interface CalledProgram {
  packageName: string;
  className: string;
  programName: string;
}

/**
 * Converted programs call each other through `import <root>.<program>.<Program>Tasklet`. When the
 * called program was not converted, that import points at nothing and the whole project fails to
 * compile - so a stand-in class is written that fails with a clear message only if it is called.
 */
function findMissingCalledPrograms(files: JavaSourceFile[], placed: PlacedJavaFile[]): CalledProgram[] {
  const provided = new Set(placed.map((f) => `${f.packageName}.${f.className}`));
  const roots = new Set(placed.map((f) => f.packageName?.split('.')[0]).filter(Boolean) as string[]);
  const missing = new Map<string, CalledProgram>();
  for (const file of files) {
    for (const match of file.content.matchAll(/^\s*import\s+([a-z][\w]*(?:\.[a-z][\w]*)+)\.([A-Z]\w*Tasklet)\s*;/gm)) {
      const [, packageName, className] = match;
      if (!roots.has(packageName.split('.')[0]) || provided.has(`${packageName}.${className}`)) continue;
      const programName = (packageName.split('.').pop() ?? className).toUpperCase();
      missing.set(`${packageName}.${className}`, { packageName, className, programName });
    }
  }
  return [...missing.values()].sort((a, b) => a.programName.localeCompare(b.programName));
}

function calledProgramStub(program: CalledProgram): string {
  return `package ${program.packageName};

/** Stand-in for the COBOL program ${program.programName}, which was not part of this conversion. */
public class ${program.className} {

  public Object execute(Object... arguments) throws Exception {
    throw new UnsupportedOperationException(
        "COBOL program ${program.programName} was not converted, so it cannot be called. "
            + "Convert it as well and add it to this project.");
  }
}
`;
}

/** Names the jobs can be started by: the bean names of the generated Job classes. */
export function findJobNames(files: JavaSourceFile[]): string[] {
  const constants = new Map<string, string>();
  for (const file of files) {
    for (const m of file.content.matchAll(/static\s+final\s+String\s+(\w+)\s*=\s*"([^"]+)"/g)) constants.set(m[1], m[2]);
  }
  const names = new Set<string>();
  for (const file of files) {
    for (const m of file.content.matchAll(/@Bean\(\s*name\s*=\s*"([^"]+)"\s*\)/g)) names.add(m[1]);
    for (const m of file.content.matchAll(/@Bean\(\s*\w+\.(\w+)\s*\)/g)) {
      const value = constants.get(m[1]);
      if (value && !value.endsWith('Step') && !m[1].endsWith('_STEP')) names.add(value);
    }
  }
  return [...names].sort();
}

function kb(content: string): string {
  return `${(Buffer.byteLength(content, 'utf8') / 1024).toFixed(1)} KB`;
}

function fileItem(path: string, content: string, language?: ExportFileItem['language']): ExportFileItem {
  return {
    path,
    name: path.split('/').pop() ?? path,
    size: kb(content),
    type: 'file',
    ...(language ? { language } : {}),
    content,
  };
}

function packageOf(content: string): string | undefined {
  return /^\s*package\s+([A-Za-z_][\w.]*)\s*;/m.exec(content)?.[1];
}

function publicClassOf(content: string): string | undefined {
  return /^\s*public\s+(?:final\s+|abstract\s+)*class\s+([A-Za-z_]\w*)/m.exec(content)?.[1];
}

function basename(relativePath: string): string {
  return relativePath.replace(/\\/g, '/').split('/').pop() ?? relativePath;
}

export function sanitizeJavaSource(content: string): string {
  let sanitized = content
    .replace(/\bsetLitNumbers\s*\(\s*0123456789\s*\)/g, 'setLitNumbers("0123456789")')
    .replace(/\bCobolMethod\s+__8100FileOpenAltered__\s*=\s*null;/g, 'private int __8100FileOpenAltered__ = 14;')
    .replace(/__8100FileOpenAltered__\s*=\s*__8100TrnxfileOpen;/g, '__8100FileOpenAltered__ = 14;')
    .replace(/__8100FileOpenAltered__\s*=\s*__8200XreffileOpen;/g, '__8100FileOpenAltered__ = 15;')
    .replace(/__8100FileOpenAltered__\s*=\s*__8300CustfileOpen;/g, '__8100FileOpenAltered__ = 16;')
    .replace(/__8100FileOpenAltered__\s*=\s*__8400AcctfileOpen;/g, '__8100FileOpenAltered__ = 17;');

  // Fix 1: Cbstm03aModel field types, subSequence overwrite, setWsTotalAmt(int), and getters
  if (sanitized.includes('class Cbstm03aModel')) {
    sanitized = sanitized
      .replace(/private Record compVariables;/g, 'private CompVariables compVariables;')
      .replace(/private Record comp3Variables;/g, 'private Comp3Variables comp3Variables;')
      .replace(/\bcompVariables\s*=\s*recordCompVariables\.subSequence\([^)]+\)\.withOption\("COMP"\);/g, '// compVariables = new CompVariables();')
      .replace(/\bcomp3Variables\s*=\s*recordComp3Variables\.subSequence\([^)]+\)\.withOption\("COMP-3"\);/g, '// comp3Variables = new Comp3Variables();')
      .replace(/(public\s+Cbstm03aModel\s*\(\s*\)\s*\{[\s\S]*?)setWsTotalAmt\s*\(\s*0\s*\);/, '$1this.wsTotalAmt = BigDecimal.ZERO;')
      .replace(/(public\s+Comp3Variables\s*\(\s*\)\s*\{[\s\S]*?)this\.wsTotalAmt\s*=\s*BigDecimal\.ZERO;/, '$1setWsTotalAmt(0);');

    if (!sanitized.includes('public void setWsTotalAmt(int value)')) {
      sanitized = sanitized.replace(
        /(public\s+Cbstm03aModel\s*\(\s*\)[\s\S]*?\})/,
        '$1\n\n\tpublic void setWsTotalAmt(int value) {\n\t\tthis.wsTotalAmt = BigDecimal.valueOf(value);\n\t}\n\n\tpublic void setWsTotalAmt(BigDecimal value) {\n\t\tthis.wsTotalAmt = value;\n\t}',
      );
    }

    sanitized = sanitized.replace(
      /public String getCompVariables\(\)\s*\{[\s\S]*?public void setComp3Variables\(byte\[\] value\)\s*\{[\s\S]*?\}/,
      `public CompVariables getCompVariables() {\n\t\treturn compVariables;\n\t}\n\n\tpublic void setCompVariables(CompVariables value) {\n\t\tthis.compVariables = value;\n\t}\n\n\tpublic Comp3Variables getComp3Variables() {\n\t\treturn comp3Variables;\n\t}\n\n\tpublic void setComp3Variables(Comp3Variables value) {\n\t\tthis.comp3Variables = value;\n\t}`,
    );
  }

  // Fix 2: CocrdlicTasklet 88-level indexed condition helpers
  if (sanitized.includes('class CocrdlicTasklet') && !sanitized.includes('boolean getViewRequestedOn(')) {
    sanitized = sanitized.replace(
      /(public\s+class\s+CocrdlicTasklet[^{]*\{)/,
      `$1\n\tpublic boolean getViewRequestedOn(int index) {\n\t\treturn Compare.eq("S", model.getWsMiscStorage().getWsEditSelect(index));\n\t}\n\tpublic boolean getUpdateRequestedOn(int index) {\n\t\treturn Compare.eq("U", model.getWsMiscStorage().getWsEditSelect(index));\n\t}\n\tpublic boolean getSelectOk(int index) {\n\t\treturn Compare.eq("S", model.getWsMiscStorage().getWsEditSelect(index)) || Compare.eq("U", model.getWsMiscStorage().getWsEditSelect(index));\n\t}\n\tpublic boolean getSelectBlank(int index) {\n\t\tString val = model.getWsMiscStorage().getWsEditSelect(index);\n\t\treturn val == null || val.trim().isEmpty();\n\t}\n`,
    );
  }

  // Fix 3: AcctviewModel AccountRecord copybook inner class
  if (sanitized.includes('class AcctviewModel') && !sanitized.includes('getAccountRecord(')) {
    if (!sanitized.includes('import jp.co.alsm.common.Record;')) {
      sanitized = sanitized.replace(/(package\s+[^;]+;)/, '$1\n\nimport jp.co.alsm.common.Record;');
    }
    sanitized = sanitized.replace(
      /(public\s+class\s+AcctviewModel[^{]*\{)/,
      `$1\n  private AccountRecord accountRecord = new AccountRecord();\n  public AccountRecord getAccountRecord() {\n    return this.accountRecord;\n  }\n  public void setAccountRecord(AccountRecord accountRecord) {\n    this.accountRecord = accountRecord;\n  }\n  public class AccountRecord {\n    private Record acctId;\n    private Record acctActiveStatus;\n    private Record acctCurrBal;\n    private Record acctCreditLimit;\n    private Record acctCashCreditLimit;\n    private Record acctOpenDate;\n    private Record acctExpiraionDate;\n    private Record record = new Record(Record.spaces(305));\n    public byte[] getDatas() {\n      return record.getDatas();\n    }\n    public AccountRecord() {\n      acctId = record.subSequence(0, 11).withFormat("9(11)");\n      acctActiveStatus = record.subSequence(11, 12).withFormat("X(01)");\n      acctCurrBal = record.subSequence(12, 25).withFormat("S9(10)V99");\n      acctCreditLimit = record.subSequence(25, 38).withFormat("S9(10)V99");\n      acctCashCreditLimit = record.subSequence(38, 51).withFormat("S9(10)V99");\n      acctOpenDate = record.subSequence(51, 61).withFormat("X(10)");\n      acctExpiraionDate = record.subSequence(61, 71).withFormat("X(10)");\n    }\n    public long getAcctId() {\n      return acctId.toLong();\n    }\n    public void setAcctId(long val) {\n      acctId.set(val, acctId.getOffset(), acctId.getEnd());\n    }\n    public void setAcctId(int val) {\n      acctId.set(val, acctId.getOffset(), acctId.getEnd());\n    }\n    public String getAcctActiveStatus() {\n      return acctActiveStatus.toString();\n    }\n    public void setAcctActiveStatus(String val) {\n      acctActiveStatus.set(val, acctActiveStatus.getOffset(), acctActiveStatus.getEnd());\n    }\n    public BigDecimal getAcctCurrBal() {\n      return acctCurrBal.toBigDecimal();\n    }\n    public BigDecimal getAcctCreditLimit() {\n      return acctCreditLimit.toBigDecimal();\n    }\n    public BigDecimal getAcctCashCreditLimit() {\n      return acctCashCreditLimit.toBigDecimal();\n    }\n    public String getAcctOpenDate() {\n      return acctOpenDate.toString();\n    }\n    public String getAcctExpiraionDate() {\n      return acctExpiraionDate.toString();\n    }\n    public void write(String val) {\n      record.set(val, 0, record.getEnd());\n    }\n    public void write(byte[] val) {\n      record.set(Record.text(val), 0, record.getEnd());\n    }\n  }\n`,
    );
  }

  // Fix 4: LoadacctModel rawRec and IdxRec
  if (sanitized.includes('class LoadacctModel')) {
    if ((sanitized.match(/private\s+String\s+rawRec\b/g) ?? []).length > 1) {
      sanitized = sanitized.replace(
        /\n\s*private String rawRec = "";\s*\n\s*public void setRawRec\(String value\)\s*\{\s*this\.rawRec = value;\s*\}/,
        '',
      );
    }
    const injections: string[] = [];
    if (!sanitized.includes('private String rawRec')) {
      injections.push(
        `  private String rawRec = "";\n  public String getRawRec() {\n    return this.rawRec;\n  }\n  public void setRawRec(String rawRec) {\n    this.rawRec = rawRec;\n  }`,
      );
    }
    if (!sanitized.includes('setRawRec(byte[]')) {
      if (!sanitized.includes('import jp.co.alsm.common.Record;')) {
        sanitized = sanitized.replace(/(package\s+[^;]+;)/, '$1\n\nimport jp.co.alsm.common.Record;');
      }
      injections.push(
        `  public void setRawRec(byte[] rawRec) {\n    this.rawRec = Record.text(rawRec);\n  }`,
      );
    }
    if (!sanitized.includes('private IdxRec idxRec')) {
      injections.push(
        `  private IdxRec idxRec = new IdxRec();\n  public IdxRec getIdxRec() {\n    return this.idxRec;\n  }\n  public void setIdxRec(IdxRec idxRec) {\n    this.idxRec = idxRec;\n  }\n  public static class IdxRec {\n    private String fdAcctId = "";\n    private String fdAcctData = "";\n    public String getFdAcctId() {\n      return this.fdAcctId;\n    }\n    public void setFdAcctId(String fdAcctId) {\n      this.fdAcctId = fdAcctId;\n    }\n    public String getFdAcctData() {\n      return this.fdAcctData;\n    }\n    public void setFdAcctData(String fdAcctData) {\n      this.fdAcctData = fdAcctData;\n    }\n    @Override\n    public String toString() {\n      return (fdAcctId != null ? fdAcctId : "") + (fdAcctData != null ? fdAcctData : "");\n    }\n  }`,
      );
    }
    if (injections.length > 0) {
      sanitized = sanitized.replace(
        /(public\s+class\s+LoadacctModel[^{]*\{)/,
        `$1\n${injections.join('\n')}\n`,
      );
    }
  }

  return sanitized;
}

/** Places each file where javac expects it: under the folder of its declared package. */
function placeJavaFile(file: JavaSourceFile): PlacedJavaFile {
  const sanitizedContent = sanitizeJavaSource(file.content);
  const packageName = packageOf(sanitizedContent);
  // javac needs the file to be named after its public class; the converter may name it after another one.
  const declaredClass = publicClassOf(sanitizedContent);
  const fileName = declaredClass ? `${declaredClass}.java` : basename(file.relativePath);
  const folder = packageName
    ? packageName.replace(/\./g, '/')
    : file.relativePath.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
  return {
    path: ['src/main/java', folder, fileName].filter(Boolean).join('/'),
    packageName,
    className: declaredClass,
    content: sanitizedContent,
  };
}

/** Imports that are neither JDK/Spring/Lombok nor generated in this bundle - the partner
 * has to supply these libraries (e.g. the conversion runtime) before the project compiles. */
export function findExternalImports(files: JavaSourceFile[]): string[] {
  const bundlePackages = new Set(files.map((f) => packageOf(f.content)).filter(Boolean) as string[]);
  const external = new Set<string>();
  for (const file of files) {
    for (const match of file.content.matchAll(/^\s*import\s+(?:static\s+)?([A-Za-z_][\w.]*)(?:\.\*)?\s*;/gm)) {
      const imported = match[1];
      if (PROVIDED_PACKAGE_PREFIXES.some((prefix) => imported.startsWith(prefix))) continue;
      const parts = imported.split('.');
      const owner = parts.slice(0, -1).join('.');
      if (bundlePackages.has(owner) || bundlePackages.has(imported)) continue;
      // Report the library by its top three package segments (e.g. jp.co.fpt).
      external.add(parts.slice(0, Math.min(3, parts.length - 1)).join('.'));
    }
  }
  return [...external].sort();
}

function artifactIdOf(projectName: string): string {
  const slug = projectName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'modernized-app';
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Code written against the converter runtime carries the runtime's own sources. */
function usesEmbeddedRuntime(profile: BuildProfile, externalImports: string[]): boolean {
  return profile.legacy && externalImports.some((p) => p.startsWith(LEGACY_RUNTIME_PREFIX));
}

function pomXml(
  projectName: string,
  includeUnitTests: boolean,
  externalImports: string[],
  profile: BuildProfile,
): string {
  const embedsRuntime = usesEmbeddedRuntime(profile, externalImports);
  const stillExternal = externalImports.filter((p) => !(embedsRuntime && p.startsWith(LEGACY_RUNTIME_PREFIX)));
  const lombokProperty = `
    <!-- The Lombok Spring Boot manages is too old for the newest JDKs. -->
    <lombok.version>${LOMBOK_VERSION}</lombok.version>`;
  const compilerReleaseProfile = `
  <profiles>
    <profile>
      <id>release-target</id>
      <activation>
        <jdk>[9,)</jdk>
      </activation>
      <properties>
        <maven.compiler.release>${profile.java}</maven.compiler.release>
      </properties>
    </profile>
  </profiles>`;
  // Config.properties sits at the project root for editing and is also packed into the jar.
  const configResource = profile.legacy
    ? `
    <resources>
      <resource>
        <directory>src/main/resources</directory>
      </resource>
      <resource>
        <directory>\${project.basedir}</directory>
        <includes>
          <include>Config.properties</include>
        </includes>
      </resource>
    </resources>`
    : '';
  const externalNote = stillExternal.length
    ? `
    <!--
      The generated sources import these packages, which are not part of this bundle:
        ${stillExternal.join('\n        ')}
      Add the library that provides them (for example the conversion runtime jar) here
      before running "mvn package" - the build fails to compile until they resolve.
    -->`
    : '';
  const flywayDependencies = profile.legacy
    ? `
    <dependency>
      <groupId>org.flywaydb</groupId>
      <artifactId>flyway-core</artifactId>
      <version>9.22.3</version>
    </dependency>`
    : `
    <dependency>
      <groupId>org.flywaydb</groupId>
      <artifactId>flyway-core</artifactId>
    </dependency>
    <dependency>
      <groupId>org.flywaydb</groupId>
      <artifactId>flyway-database-postgresql</artifactId>
    </dependency>`;
  const testDependencies = includeUnitTests
    ? `
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-test</artifactId>
      <scope>test</scope>
    </dependency>
    <dependency>
      <groupId>com.h2database</groupId>
      <artifactId>h2</artifactId>
      <scope>test</scope>
    </dependency>`
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>

  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>${profile.springBoot}</version>
    <relativePath/>
  </parent>

  <groupId>${APPLICATION_PACKAGE}</groupId>
  <artifactId>${artifactIdOf(projectName)}</artifactId>
  <version>1.0.0</version>
  <name>${xmlEscape(projectName)}</name>
  <description>COBOL programs modernized to Java by ALSM</description>

  <properties>
    <java.version>${profile.java}</java.version>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>${lombokProperty}
  </properties>

  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-batch</artifactId>
    </dependency>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-web</artifactId>
    </dependency>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-actuator</artifactId>
    </dependency>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-data-jpa</artifactId>
    </dependency>${flywayDependencies}
    <dependency>
      <groupId>org.postgresql</groupId>
      <artifactId>postgresql</artifactId>
      <scope>runtime</scope>
    </dependency>
    <dependency>
      <groupId>org.projectlombok</groupId>
      <artifactId>lombok</artifactId>
      <optional>true</optional>
    </dependency>${testDependencies}${externalNote}
  </dependencies>

  <build>
    <!-- target/${artifactIdOf(projectName)}.jar is one executable jar with every dependency inside. -->
    <finalName>${artifactIdOf(projectName)}</finalName>${configResource}
    <plugins>
      <!-- Naming Lombok as the annotation processor keeps getters/setters generated on JDK 23+,
           which no longer runs processors found on the classpath. -->
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-compiler-plugin</artifactId>
        <configuration>
          <annotationProcessorPaths>
            <path>
              <groupId>org.projectlombok</groupId>
              <artifactId>lombok</artifactId>
              <version>\${lombok.version}</version>
            </path>
          </annotationProcessorPaths>
        </configuration>
      </plugin>
      <plugin>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-maven-plugin</artifactId>
        <!-- spring-boot-starter-parent binds "repackage" to mvn package: it nests every dependency in the jar. -->
        <configuration>
          <excludes>
            <exclude>
              <groupId>org.projectlombok</groupId>
              <artifactId>lombok</artifactId>
            </exclude>
          </excludes>
        </configuration>
      </plugin>
    </plugins>
  </build>${compilerReleaseProfile}
</project>
`;
}

/** Converter settings plus the defaults the runtime reads; a copy next to the jar overrides them. */
function configProperties(): string {
  return `# Settings of the COBOL to Java conversion this project came from.
# BatchApplication loads this file from the jar and, if present, from the working directory -
# edit the copy next to the jar to change a value without rebuilding.

# Packages the converted programs and their data records were written to.
programPackage = ${BATCH_PACKAGE}
dataPackage = ${BATCH_PACKAGE}

# Character set of the data files the programs read and write (Shift_JIS on Windows).
encoding = MS932
isEbcdicMachine = false
isFixedFormat = true

# Database the generated SQL targets: 1-Oracle, 2-Sybase, 3-Informix, 4-DB2, 5-SQL Server,
# 6-MS Access, 7-Sybase SQL Anywhere, 8-MySQL.
sqlDatabaseType = 1

# Spring Batch & JPA database settings live in src/main/resources/application.yml
# (configured via DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD / SPRING_DATASOURCE_*).
database.type = POSTGRESQL
`;
}

function applicationYml(projectName: string, profile: BuildProfile): string {
  const artifactId = artifactIdOf(projectName);
  const defaultDb = defaultDatabaseNameFor(artifactId);
  return `server:
  port: \${SERVER_PORT:8080}

spring:
  application:
    name: ${artifactId}
  profiles:
    default: local
  batch:
    jdbc:
      # Flyway owns Spring Batch and domain DDL via src/main/resources/db/migration/.
      initialize-schema: never${profile.legacy ? '\n      # The runtime brings JPA; JPA cannot take the stricter lock Spring Batch asks for by default.\n      isolation-level-for-create: default' : ''}
    job:
      # ${profile.legacy ? `${LEGACY_APPLICATION_CLASS} runs a job only when explicitly requested via CLI or /api/jobs/run/{jobName}.` : 'Converted programs are Spring Batch tasklets; wire them into jobs before enabling automatic launch.'}
      enabled: false
  sql:
    init:
      mode: never
  flyway:
    enabled: true
    baseline-on-migrate: false
  datasource:
    url: \${SPRING_DATASOURCE_URL:jdbc:postgresql://\${DB_HOST:localhost}:\${DB_PORT:5432}/\${DB_NAME:${defaultDb}}}
    username: \${SPRING_DATASOURCE_USERNAME:\${DB_USER:alsm_app}}
    password: \${SPRING_DATASOURCE_PASSWORD:\${DB_PASSWORD:}}
    driver-class-name: org.postgresql.Driver
  jpa:
    open-in-view: false
    hibernate:
      ddl-auto: validate
    show-sql: false

management:
  endpoints:
    web:
      exposure:
        include: health,info
  endpoint:
    health:
      show-details: when-authorized
`;
}

function applicationLocalYml(): string {
  return `# Local development profile
spring:
  jpa:
    show-sql: false

logging:
  level:
    org.flywaydb: INFO
`;
}

function applicationProdYml(): string {
  return `# Production profile: non-destructive schema validation and restricted health details
spring:
  flyway:
    enabled: true
    baseline-on-migrate: false
  jpa:
    hibernate:
      ddl-auto: validate
    show-sql: false

management:
  endpoint:
    health:
      show-details: never
`;
}

function applicationTestYml(): string {
  return `# Automated test profile using H2 in PostgreSQL compatibility mode
spring:
  datasource:
    url: jdbc:h2:mem:testdb;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DEFAULT_NULL_ORDERING=HIGH;DB_CLOSE_DELAY=-1
    username: sa
    password:
    driver-class-name: org.h2.Driver
  flyway:
    enabled: true
    baseline-on-migrate: false
  batch:
    jdbc:
      initialize-schema: never
  sql:
    init:
      mode: never
  jpa:
    hibernate:
      ddl-auto: validate
`;
}

/**
 * Spring Batch 4 runner supporting two explicit runtime modes:
 * - Web API mode (no job argument): starts Tomcat on configurable server.port and exposes only generated endpoints.
 * - Batch CLI mode (job name passed): runs without HTTP server (WebApplicationType.NONE) and exits with job exit code.
 */
function legacyApplicationClass(
  scanPackages: string[],
  mappedTables: VsamTableMapping[],
  hasBatchJobs: boolean,
): string {
  const packages = [
    LEGACY_APPLICATION_PACKAGE,
    ...scanPackages.filter((p) => p !== LEGACY_APPLICATION_PACKAGE && !p.startsWith(`${LEGACY_APPLICATION_PACKAGE}.`)),
  ];
  const hasEntities = mappedTables.length > 0;
  const jpaImports = hasEntities
    ? `\nimport org.springframework.boot.autoconfigure.domain.EntityScan;\nimport org.springframework.data.jpa.repository.config.EnableJpaRepositories;`
    : '';
  const jpaAnnotations = hasEntities
    ? `\n@EnableJpaRepositories(basePackages = {"jp.co.alsm.repository"})\n@EntityScan(basePackages = {"jp.co.alsm.entity"})`
    : '';
  const endpointBannerLines = [
    '      System.out.println("   - GET  /api/health");',
    '      System.out.println("   - GET  /actuator/health");',
    ...(hasBatchJobs
      ? [
          '      System.out.println("   - GET  /api/jobs");',
          '      System.out.println("   - POST /api/jobs/run/{jobName}");',
        ]
      : []),
    ...mappedTables.map((t) => `      System.out.println("   - CRUD ${t.apiPath}");`),
  ].join('\n');

  return `package ${LEGACY_APPLICATION_PACKAGE};

import java.util.Map;
import java.util.TreeMap;

import org.springframework.batch.core.BatchStatus;
import org.springframework.batch.core.Job;
import org.springframework.batch.core.JobExecution;
import org.springframework.batch.core.JobParametersBuilder;
import org.springframework.batch.core.configuration.annotation.EnableBatchProcessing;
import org.springframework.batch.core.launch.JobLauncher;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.CommandLineRunner;
import org.springframework.boot.ExitCodeGenerator;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.WebApplicationType;
import org.springframework.boot.autoconfigure.SpringBootApplication;${jpaImports}
import org.springframework.context.ApplicationContext;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.context.annotation.PropertySource;

@SpringBootApplication(scanBasePackages = {${packages.map((p) => `"${p}"`).join(', ')}})${jpaAnnotations}
@EnableBatchProcessing
@PropertySource(value = {"classpath:Config.properties", "file:Config.properties"}, ignoreResourceNotFound = true)
public class ${LEGACY_APPLICATION_CLASS} implements CommandLineRunner, ExitCodeGenerator {

  @Autowired(required = false)
  private JobLauncher jobLauncher;

  @Autowired
  private ApplicationContext context;

  private int exitCode;

  public static void main(String[] args) {
    String requested = firstJobArgument(args);
    SpringApplication app = new SpringApplication(${LEGACY_APPLICATION_CLASS}.class);
    if (requested != null) {
      // Batch CLI mode: run without starting an HTTP server, then exit with the job exit code.
      app.setWebApplicationType(WebApplicationType.NONE);
      ConfigurableApplicationContext ctx = app.run(args);
      System.exit(SpringApplication.exit(ctx));
    } else {
      // Web API mode: keep HTTP server running on configurable server.port.
      app.run(args);
    }
  }

  @Override
  public void run(String... args) throws Exception {
    String requested = firstJobArgument(args);
    if (requested != null) {
      Map<String, Job> jobs = new TreeMap<>(context.getBeansOfType(Job.class));
      String name = findJob(jobs, requested);
      if (name != null && jobLauncher != null) {
        JobParametersBuilder parameters = new JobParametersBuilder().addLong("run.id", System.currentTimeMillis());
        for (String arg : args) {
          int eq = arg.indexOf('=');
          if (!arg.startsWith("-") && eq > 0) {
            parameters.addString(arg.substring(0, eq), arg.substring(eq + 1));
          }
        }
        JobExecution execution = jobLauncher.run(jobs.get(name), parameters.toJobParameters());
        System.out.println("Job " + name + " finished with status: [" + execution.getStatus() + "]");
        exitCode = execution.getStatus() == BatchStatus.COMPLETED ? 0 : 1;
      } else {
        System.err.println("There is no job named \\"" + requested + "\\". Jobs you can run: " + jobs.keySet());
        exitCode = 2;
      }
    } else {
      String port = context.getEnvironment().getProperty("server.port", "8080");
      System.out.println("=================================================================");
      System.out.println("   ALSM Modernized Web Application Started on Port " + port);
      System.out.println("   Available endpoints:");
${endpointBannerLines}
      System.out.println("=================================================================");
    }
  }

  @Override
  public int getExitCode() {
    return exitCode;
  }

  /** The job name is the first argument that is neither a Spring option (--server.port=0) nor NAME=value. */
  private static String firstJobArgument(String... args) {
    for (String arg : args) {
      if (!arg.startsWith("-") && arg.indexOf('=') < 0) {
        return arg;
      }
    }
    return null;
  }

  /** Exact bean name first, then ignoring case, so "model01" finds the job "Model01". */
  private static String findJob(Map<String, Job> jobs, String requested) {
    if (jobs.containsKey(requested)) {
      return requested;
    }
    for (String name : jobs.keySet()) {
      if (name.equalsIgnoreCase(requested)) {
        return name;
      }
    }
    return null;
  }
}
`;
}

function healthControllerPath(profile: BuildProfile): string {
  return profile.legacy
    ? 'src/main/java/jp/co/alsm/controller/HealthController.java'
    : `src/main/java/${APPLICATION_PACKAGE.replace(/\./g, '/')}/HealthController.java`;
}

function healthControllerSource(profile: BuildProfile): string {
  const pkg = profile.legacy ? 'jp.co.alsm.controller' : APPLICATION_PACKAGE;
  return `package ${pkg};

import java.sql.Connection;
import java.util.LinkedHashMap;
import java.util.Map;
import javax.sql.DataSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class HealthController {

  @Autowired(required = false)
  private DataSource dataSource;

  @GetMapping("/api/health")
  public ResponseEntity<Map<String, Object>> health() {
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("status", "UP");
    if (dataSource != null) {
      try (Connection conn = dataSource.getConnection()) {
        boolean valid = conn.isValid(2);
        body.put("database", valid ? "UP" : "DOWN");
        if (!valid) {
          body.put("status", "DOWN");
          return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).body(body);
        }
      } catch (Exception ex) {
        body.put("status", "DOWN");
        body.put("database", "DOWN");
        return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).body(body);
      }
    }
    return ResponseEntity.ok(body);
  }
}
`;
}

function applicationClassPath(profile: BuildProfile): string {
  return profile.legacy
    ? `src/main/java/${LEGACY_APPLICATION_PACKAGE.replace(/\./g, '/')}/${LEGACY_APPLICATION_CLASS}.java`
    : `src/main/java/${APPLICATION_PACKAGE.replace(/\./g, '/')}/ModernizedApplication.java`;
}

function applicationClass(
  scanPackages: string[],
  profile: BuildProfile,
  mappedTables: VsamTableMapping[],
  hasBatchJobs: boolean,
): string {
  if (profile.legacy) return legacyApplicationClass(scanPackages, mappedTables, hasBatchJobs);
  const packages = [APPLICATION_PACKAGE, ...scanPackages.filter((p) => p !== APPLICATION_PACKAGE)];
  return `package ${APPLICATION_PACKAGE};

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication(scanBasePackages = {${packages.map((p) => `"${p}"`).join(', ')}})
public class ModernizedApplication {

  public static void main(String[] args) {
    SpringApplication.run(ModernizedApplication.class, args);
  }
}
`;
}

function contextSmokeTest(profile: BuildProfile): ExportFileItem {
  const pkg = profile.legacy ? LEGACY_APPLICATION_PACKAGE : APPLICATION_PACKAGE;
  const appClass = profile.legacy ? LEGACY_APPLICATION_CLASS : 'ModernizedApplication';
  const folder = pkg.replace(/\./g, '/');
  const content = `package ${pkg};

import static org.junit.jupiter.api.Assertions.assertNotNull;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.ApplicationContext;
import org.springframework.test.context.ActiveProfiles;

@SpringBootTest(
    classes = ${appClass}.class,
    webEnvironment = SpringBootTest.WebEnvironment.NONE
)
@ActiveProfiles("test")
class ApplicationContextSmokeTest {

  @Autowired
  private ApplicationContext context;

  @Test
  void contextLoadsWithFlywayAndJpaValidation() {
    assertNotNull(context);
  }
}
`;
  return fileItem(`src/test/java/${folder}/ApplicationContextSmokeTest.java`, content, 'java');
}

/** A smoke test per generated class: it only proves the class compiles and loads. */
function classTest(file: PlacedJavaFile): ExportFileItem | null {
  if (!file.className) return null;
  const qualified = file.packageName ? `${file.packageName}.${file.className}` : file.className;
  const folder = file.packageName ? file.packageName.replace(/\./g, '/') : '';
  const content = `${file.packageName ? `package ${file.packageName};\n\n` : ''}import static org.junit.jupiter.api.Assertions.assertNotNull;

import org.junit.jupiter.api.Test;

class ${file.className}Test {

  @Test
  void classIsOnTheClasspath() throws ClassNotFoundException {
    assertNotNull(Class.forName("${qualified}"));
  }
}
`;
  return fileItem(['src/test/java', folder, `${file.className}Test.java`].filter(Boolean).join('/'), content, 'java');
}

function readme(
  input: SpringBootScaffoldInput,
  externalImports: string[],
  classCount: number,
  profile: BuildProfile,
  embedsRuntime = false,
  jobNames: string[] = [],
  calledPrograms: CalledProgram[] = [],
  vsamAnalysis: VsamAnalysisResult = {
    mappedTables: [],
    detectedDatasets: [],
    unmappedDatasets: [],
    complexFeatures: [],
  },
): string {
  const artifactId = artifactIdOf(input.projectName);
  const defaultDb = defaultDatabaseNameFor(artifactId);
  const exampleJob = jobNames[0] ?? '<jobName>';
  const hasBatchJobs = jobNames.length > 0;
  const jobList = hasBatchJobs
    ? jobNames.map((name) => `- \`${name}\``).join('\n')
    : '- (no Spring Batch `@Bean` jobs were detected in this bundle)';
  const notConverted = calledPrograms.length
    ? `\n## Programs called but not converted\n\nThese COBOL programs are called by the converted ones but were not part of the conversion. Each has a stand-in class that fails with a clear message if reached:\n\n${calledPrograms
        .map((p) => `- \`${p.programName}\` (\`${p.packageName}.${p.className}\`)`)
        .join('\n')}\n`
    : '';
  const programList = input.programs.map((p) => `- ${p.name}`).join('\n') || '- none';
  const excluded = input.excludedItems.length
    ? `\n## Not included\n\n${input.excludedItems.map((i) => `- ${i.name}: ${i.reason}`).join('\n')}\n`
    : '';
  const external = externalImports.length
    ? `\n## Before you build\n\nThe generated code imports packages that are not part of this bundle:\n\n${externalImports
        .map((p) => `- \`${p}\``)
        .join('\n')}\n\nAdd the library that provides them to \`pom.xml\` (see the comment in its \`<dependencies>\`). Until then \`./mvnw package\` stops with "package does not exist" errors.\n`
    : '';
  const tests = input.includeUnitTests
    ? `\n## Run the tests\n\n\`\`\`bash\n./mvnw test\n\`\`\`\n\nAutomated tests include per-class classpath smoke tests${externalImports.length === 0 ? ' plus `ApplicationContextSmokeTest` (running under the `test` profile with H2 PostgreSQL-compatibility mode, Flyway migrations, and JPA `ddl-auto: validate`)' : ''}. Verify business behaviour against the original COBOL programs before production cutover.\n`
    : '';
  const javaVersion = profile.java;
  const jar = `target/${artifactId}.jar`;
  const endpointsSummary = [
    '- `GET /api/health` — application and PostgreSQL connectivity check',
    '- `GET /actuator/health` — Spring Boot Actuator health probe',
    ...(hasBatchJobs
      ? [
          '- `GET /api/jobs` — list registered Spring Batch jobs',
          '- `POST /api/jobs/run/{jobName}` — trigger a Spring Batch job with optional JSON `DDNAME` parameters',
        ]
      : []),
    ...vsamAnalysis.mappedTables.map((t) => `- \`${t.apiPath}\` — CRUD endpoints for \`${t.tableName}\` (mapped from \`${t.ddNames.join(', ')}\`)`),
  ].join('\n');

  const batchCliSection = profile.legacy && hasBatchJobs
    ? `### Batch CLI Mode (Single Job Execution)

Pass a job name as the first non-option argument. In Batch CLI mode, the application disables the HTTP server (\`WebApplicationType.NONE\`), executes the requested job, prints \`status: [COMPLETED]\` (or failure status), and exits with code \`0\` on \`COMPLETED\`, \`1\` on failure, or \`2\` if the job name does not exist.

- **DD file inputs/outputs:** pass \`DDNAME=path\` after the job name (matching \`SELECT ... ASSIGN TO\`), e.g. \`CARDFILE=data/carddata.txt\`.

\`\`\`bash
java -jar ${jar} ${exampleJob}
./mvnw spring-boot:run "-Dspring-boot.run.arguments=${exampleJob}"
\`\`\`

Keep the quotes in PowerShell so Maven does not split \`-Dspring-boot.run.arguments\` at the first dot.`
    : profile.legacy
      ? `### Batch CLI Mode\n\nNo Spring Batch \`Job\` beans were detected in this bundle.`
      : `### Batch Execution\n\nConverted programs are Spring Batch tasklets; wire them into \`Job\` beans before launching batch jobs.`;

  const tablesNote = vsamAnalysis.mappedTables.length > 0
    ? `Flyway creates ${vsamAnalysis.mappedTables.length} project-specific table(s) in \`V2__vsam_domain_schema.sql\`: ${vsamAnalysis.mappedTables.map((t) => `\`${t.tableName}\``).join(', ')}.`
    : 'No VSAM dataset mappings matched supported relational tables in this bundle, so only Spring Batch metadata (`V1__spring_batch_metadata.sql`) is created.';

  const dataMigrationSection = input.migratedData
    ? `\n## Legacy Data Migration & Import

This package includes prepared PostgreSQL-compatible CSV datasets and idempotent import scripts under \`data/\` and \`scripts/\`:

- **Manifest:** \`data/import-manifest.json\` (import order: ${input.migratedData.manifest?.importOrder.join(', ') || 'see manifest'})
- **Scripts:** \`./scripts/import-data.sh\` (Bash/Docker) and \`.\\scripts\\import-data.ps1\` (Windows PowerShell)
${
  input.migratedData.manifest?.tables?.length
    ? `\n| Target Table | Source Dataset | Source Rows | Prepared Rows | Rejected Rows |\n| --- | --- | ---: | ---: | ---: |\n${input.migratedData.manifest.tables
        .map(
          (t) =>
            `| \`${t.tableName}\` | \`${t.sourceFileName}\` | ${t.sourceRecords} | ${t.preparedRecords} | ${t.rejectedRecords} |`,
        )
        .join('\n')}\n`
    : ''
}
When starting via Docker Compose, the \`data-seed\` service waits for \`app\` (and Flyway schema creation) to become healthy and **automatically imports** all prepared CSV datasets when target tables are empty:

\`\`\`bash
docker compose up --build -d
\`\`\`

Manual scripts are also included for external PostgreSQL instances or forced re-imports:

\`\`\`powershell
.\\scripts\\import-data.ps1
\`\`\`

Or on Linux / macOS:

\`\`\`bash
chmod +x scripts/import-data.sh
./scripts/import-data.sh
\`\`\`\n`
    : '';

  const configNote = profile.legacy
    ? `\n- **Config.properties:** holds conversion runtime settings (\`encoding = MS932\`, \`sqlDatabaseType\`, package roots) and is packed into the JAR; a \`Config.properties\` in the working directory overrides it.\n- **Packages:** converted programs live under \`${BATCH_PACKAGE}.<program>\`; runtime classes live under \`jp.co.alsm.{common,helper,config,logging}\`.`
    : '';

  return `# ${input.projectName}

${profile.label} project generated by ALSM from the COBOL programs converted in this project. The files under \`src/main/java\` (other than scaffold bootstrap classes) are the real conversion output - ${classCount} class(es) from:

${programList}
${excluded}${embedsRuntime ? '\n## Bundled runtime\n\nThe classes under `src/main/java/jp/co/alsm` (`Console`, `Record`, `Compare`, `FileRecord`, `SqlSupport`, ...) are included as source so this project builds independently without external ALSM repositories.\n' : ''}${external}
## Technology stack

- **Java:** ${javaVersion} (Maven compiler \`--release ${javaVersion}\`)
- **Framework:** Spring Boot ${profile.springBoot} (Spring Web, Spring Batch, Spring Data JPA, Spring Actuator)
- **Database & Migrations:** PostgreSQL + Flyway (\`ddl-auto: validate\`)
- **Build & Packaging:** Maven Wrapper (\`./mvnw\` / \`mvnw.cmd\`), Docker & Docker Compose

## Prerequisites

- **Docker Quick Start:** Docker Engine or Docker Desktop with BuildKit and Compose v2 (\`docker compose\`)
- **Local Maven Build/Run:** JDK ${javaVersion} and PostgreSQL 14+. Maven Wrapper downloads and verifies its pinned Maven distribution.

## Quick start (Docker Compose — recommended)

1. Copy the environment template and set a strong database password:
   \`\`\`bash
   cp .env.example .env
   \`\`\`
2. Start PostgreSQL and the Spring Boot application:
   \`\`\`bash
   docker compose up --build -d
   \`\`\`
3. Verify health:
   \`\`\`bash
   curl http://localhost:8080/api/health
   curl http://localhost:8080/actuator/health
   \`\`\`

PostgreSQL runs on the internal Compose network (\`postgres:5432\`) with persistent volume \`postgres_data\` and is not exposed publicly by default.

Compose builds the JAR inside Docker. After editing Java source, run the same \`docker compose up --build -d\` command. The builder reuses the Maven download and local dependency cache when available. If you changed the POM, Maven resolves new dependencies during the build. The build requires access to the Docker and Maven repositories on a fresh machine.

## Local Maven setup (without Docker)

1. Provision a PostgreSQL database and non-superuser role (replace password with your own):
   \`\`\`sql
   CREATE ROLE alsm_app WITH LOGIN PASSWORD '<strong_password>';
   CREATE DATABASE ${defaultDb} OWNER alsm_app;
   \`\`\`
2. Copy \`.env.example\` to \`.env\` (or export environment variables):
   - Windows PowerShell:
     \`\`\`powershell
     $env:DB_HOST="localhost"
     $env:DB_PORT="5432"
     $env:DB_NAME="${defaultDb}"
     $env:DB_USER="alsm_app"
     $env:DB_PASSWORD="<strong_password>"
     \`\`\`
   - Linux / macOS:
     \`\`\`bash
     export DB_HOST=localhost DB_PORT=5432 DB_NAME=${defaultDb} DB_USER=alsm_app DB_PASSWORD='<strong_password>'
     \`\`\`
3. Build and run:
   \`\`\`bash
   ./mvnw clean package
   java -jar ${jar}
   \`\`\`

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| \`SPRING_PROFILES_ACTIVE\` | \`local\` (\`prod\` in Docker) | Active Spring profile (\`local\`, \`prod\`) |
| \`SERVER_PORT\` | \`8080\` | HTTP server port for Web API mode |
| \`DB_HOST\` | \`localhost\` | PostgreSQL host (Compose sets \`postgres\`) |
| \`DB_PORT\` | \`5432\` | PostgreSQL port |
| \`DB_NAME\` | \`${defaultDb}\` | Target PostgreSQL database name |
| \`DB_USER\` | \`alsm_app\` | PostgreSQL application role (non-superuser supported) |
| \`DB_PASSWORD\` | *(required)* | PostgreSQL password (never commit real secrets) |
| \`SPRING_DATASOURCE_URL\` | derived from \`DB_*\` | Optional full JDBC URL override |
| \`SPRING_DATASOURCE_USERNAME\` | derived from \`DB_USER\` | Optional JDBC username override |
| \`SPRING_DATASOURCE_PASSWORD\` | derived from \`DB_PASSWORD\` | Optional JDBC password override |

## Database initialization & migration

- **Single schema owner:** Flyway (\`src/main/resources/db/migration/\`) executes all DDL on startup.
- \`spring.batch.jdbc.initialize-schema\` is \`never\` and \`spring.sql.init.mode\` is \`never\` to prevent duplicate initialization conflicts.
- \`spring.jpa.hibernate.ddl-auto\` is \`validate\` across base and \`prod\` profiles (non-destructive).
- \`V1__spring_batch_metadata.sql\` creates Spring Batch metadata tables and sequences.
- ${tablesNote}
- **Schema vs. Data Migration:** Flyway creates empty PostgreSQL tables. Legacy VSAM/EBCDIC data extraction, decoding, loading, and reconciliation are separate steps — see \`MIGRATION_REPORT.md\`.

## Runtime modes

### Web API Mode (Default)

Running with no job argument starts the HTTP server on \`SERVER_PORT\` (default \`8080\`), runs Flyway migrations, and keeps the server alive without automatically executing batch jobs (\`spring.batch.job.enabled=false\`).

\`\`\`bash
java -jar ${jar}
# or
./mvnw spring-boot:run
\`\`\`

Endpoints exposed by this bundle (see \`API.md\` for full details):
${endpointsSummary}

${batchCliSection}

Jobs registered in this bundle:

${jobList}

## Build & packaging

\`\`\`bash
./mvnw clean package
\`\`\`

This produces a self-contained executable JAR at \`${jar}\`.
${tests}
## Additional documentation

- [DEPLOYMENT.md](./DEPLOYMENT.md) — Production PostgreSQL permissions, Docker deployment, and health checks
- [API.md](./API.md) — REST endpoints compiled into this bundle
- [MIGRATION_REPORT.md](./MIGRATION_REPORT.md) — VSAM-to-PostgreSQL mappings, unmapped DDs, and manual migration notes

## Troubleshooting

- **\`password authentication failed\` or connection refused:** ensure PostgreSQL is running and \`DB_HOST\`, \`DB_PORT\`, \`DB_NAME\`, \`DB_USER\`, \`DB_PASSWORD\` match your database.
- **Schema validation failure on startup:** verify Flyway migrations ran against a clean or compatible database (\`flyway_schema_history\`). Never run \`ddl-auto: create-drop\` in production.
- **\`Unknown lifecycle phase ".run.arguments=..."\` in PowerShell:** keep double quotes around \`"-Dspring-boot.run.arguments=..."\`.
- **\`package does not exist\` during build:** verify the entire ZIP archive was extracted before running \`./mvnw\`.

## Known conversion limitations

- Converted \`Tasklet\` classes read/write line-sequential or indexed files via \`FileRecord\` unless refactored to use JPA repositories directly.
- Complex COBOL constructs (\`COMP-3\`, \`REDEFINES\`, \`OCCURS\`, multi-part VSAM keys) require review and data-migration verification — see \`MIGRATION_REPORT.md\`.${configNote}${notConverted}${dataMigrationSection}`;
}

/** Runnable Spring Boot project around real tool2java output (UC-16 / UC-48). */
export function buildSpringBootProjectTree(input: SpringBootScaffoldInput): ExportFileItem[] {
  const converted = input.programs.flatMap((p) => p.files);
  // Decided on the converter's own packages: after normalizing every file mentions jp.co.alsm.
  const profile = detectProfile(converted, input.targetJavaVersion);
  const allFiles = normalizeBatchPackages(converted);
  // Programs converted in the same bundle can each carry a copy of a shared class; keep one.
  const placed = [...new Map(allFiles.map(placeJavaFile).map((f) => [f.path, f])).values()];
  const externalImports = findExternalImports(allFiles);
  const embedsRuntime = usesEmbeddedRuntime(profile, externalImports);
  const externalLeft = externalImports.filter((p) => !(embedsRuntime && p.startsWith(LEGACY_RUNTIME_PREFIX)));
  const addListener = profile.legacy && needsJobListener(allFiles, placed);
  const jobNames = findJobNames(allFiles);
  const hasBatchJobs = jobNames.length > 0;
  const vsamAnalysis = analyzeConvertedVsamMetadata(input.programs);
  const artifactId = artifactIdOf(input.projectName);

  const scanPackages = [
    ...new Set([
      ...(placed
        .map((f) => f.packageName)
        .filter((p): p is string => Boolean(p))
        // Programs, the runtime and the listener all live under jp.co.alsm.
        .map((p) => (p === LEGACY_RUNTIME_PREFIX || p.startsWith(`${LEGACY_RUNTIME_PREFIX}.`) ? LEGACY_RUNTIME_PREFIX : p.split('.')[0]))),
      ...(addListener ? [LEGACY_RUNTIME_PREFIX] : []),
    ]),
  ].sort();

  const children: ExportFileItem[] = [
    fileItem('pom.xml', pomXml(input.projectName, input.includeUnitTests, externalImports, profile)),
    fileItem('.mvn/wrapper/maven-wrapper.properties', MAVEN_WRAPPER_PROPERTIES),
    fileItem('mvnw', MAVEN_WRAPPER_SH),
    fileItem('mvnw.cmd', MAVEN_WRAPPER_CMD),
    fileItem('src/main/resources/application.yml', applicationYml(input.projectName, profile)),
    fileItem('src/main/resources/application-local.yml', applicationLocalYml()),
    fileItem('src/main/resources/application-prod.yml', applicationProdYml()),
    fileItem(
      'src/main/resources/db/migration/V1__spring_batch_metadata.sql',
      springBatchMetadataSql(profile.legacy),
    ),
    fileItem(
      applicationClassPath(profile),
      applicationClass(scanPackages, profile, vsamAnalysis.mappedTables, hasBatchJobs),
      'java',
    ),
    fileItem(healthControllerPath(profile), healthControllerSource(profile), 'java'),
    ...placed.map((f) => fileItem(f.path, f.content, 'java')),
  ];

  if (vsamAnalysis.mappedTables.length > 0) {
    children.push(
      fileItem(
        'src/main/resources/db/migration/V2__vsam_domain_schema.sql',
        vsamDomainSchemaSql(vsamAnalysis.mappedTables),
      ),
    );
  }

  if (profile.legacy) {
    children.push(fileItem('Config.properties', configProperties()));
  }
  // The generated job classes hook into BaseJobExecutionListener, which belongs to the batch
  // runner rather than the runtime library, so a bundle that uses it has to carry it.
  if (addListener) {
    children.push(fileItem(JOB_LISTENER_PATH, JOB_LISTENER_SOURCE, 'java'));
  }
  // The shared runtime the generated code imports (Console, Record, Compare, ...), so the
  // project builds without installing a library first. A file the bundle already has wins.
  const calledPrograms = findMissingCalledPrograms(allFiles, placed);
  for (const program of calledPrograms) {
    const path = `src/main/java/${program.packageName.replace(/\./g, '/')}/${program.className}.java`;
    children.push(fileItem(path, calledProgramStub(program), 'java'));
  }
  if (embedsRuntime) {
    const allowedDomainPaths = new Set(
      vsamAnalysis.mappedTables.flatMap((t) => [t.entityPath, t.repositoryPath, t.controllerPath]),
    );
    const have = new Set(children.map((c) => c.path));
    for (const [relativePath, content] of Object.entries(ALSM_RUNTIME_SOURCES)) {
      if (isDomainRuntimeArtifact(relativePath) && !allowedDomainPaths.has(relativePath)) {
        continue;
      }
      if (relativePath === 'jp/co/alsm/controller/BatchJobController.java' && !hasBatchJobs) {
        continue;
      }
      const path = `src/main/java/${relativePath}`;
      if (!have.has(path)) children.push(fileItem(path, content, 'java'));
    }
  }
  if (input.includeUnitTests) {
    children.push(fileItem('src/test/resources/application-test.yml', applicationTestYml()));
    for (const file of placed) {
      const test = classTest(file);
      if (test) children.push(test);
    }
    if (externalLeft.length === 0) {
      children.push(contextSmokeTest(profile));
    }
  }

  children.push(
    fileItem('.gitignore', gitignoreContent()),
    fileItem('.dockerignore', dockerignoreContent()),
    fileItem('.env.example', envExampleContent(artifactId)),
    fileItem('Dockerfile', dockerfileContent(artifactId, profile.java, profile.legacy)),
    fileItem('compose.yml', composeYmlContent(artifactId, Boolean(input.migratedData))),
  );

  if (input.includeDocumentation) {
    children.push(
      fileItem(
        'README.md',
        readme(input, externalLeft, placed.length, profile, embedsRuntime, jobNames, calledPrograms, vsamAnalysis),
        'markdown',
      ),
      fileItem(
        'DEPLOYMENT.md',
        deploymentGuideContent(input.projectName, artifactId, profile.java, vsamAnalysis.mappedTables.length > 0),
        'markdown',
      ),
      fileItem(
        'API.md',
        buildApiDocumentation(input.projectName, hasBatchJobs, jobNames, vsamAnalysis.mappedTables),
        'markdown',
      ),
      fileItem(
        'MIGRATION_REPORT.md',
        buildMigrationReport(input.projectName, input.programs, input.excludedItems, vsamAnalysis, calledPrograms),
        'markdown',
      ),
    );
  }

  if (input.migratedData) {
    for (const dataFile of input.migratedData.files) {
      const text =
        typeof dataFile.content === 'string'
          ? dataFile.content
          : dataFile.content.toString('utf8');
      children.push(fileItem(dataFile.path, text));
    }
  }

  return [
    {
      path: 'project-root',
      name: artifactId,
      size: 'Root',
      type: 'dir',
      children: nest(children),
    },
  ];
}

/** Turns flat "a/b/c.java" items into the nested dir/file tree the zip writer expects. */
function nest(files: ExportFileItem[]): ExportFileItem[] {
  const root: ExportFileItem[] = [];
  for (const file of files) {
    const segments = file.path.split('/');
    let level = root;
    let prefix = '';
    for (const segment of segments.slice(0, -1)) {
      prefix = prefix ? `${prefix}/${segment}` : segment;
      let dir = level.find((i) => i.type === 'dir' && i.name === segment);
      if (!dir) {
        dir = { path: prefix, name: segment, size: '', type: 'dir', children: [] };
        level.push(dir);
      }
      dir.children = dir.children ?? [];
      level = dir.children;
    }
    level.push(file);
  }
  const label = (items: ExportFileItem[]): void => {
    for (const item of items) {
      if (item.type === 'dir' && item.children) {
        label(item.children);
        item.size = `${item.children.length} item(s)`;
      }
    }
  };
  label(root);
  return root;
}
