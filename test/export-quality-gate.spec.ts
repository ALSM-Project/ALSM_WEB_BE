import type JSZipType from 'jszip';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const JSZip = require('jszip') as typeof JSZipType;
import { buildSpringBootProjectTree } from '../src/modules/conversions/application/spring-boot-scaffold';
import { ExportCodeService } from '../src/modules/conversions/application/export-code.service';
import type { ExportFileItem } from '../src/modules/conversions/domain/export.types';

const flatten = (items: ExportFileItem[]): ExportFileItem[] =>
  items.flatMap((i) => (i.type === 'dir' ? flatten(i.children ?? []) : [i]));
const find = (items: ExportFileItem[], path: string) => flatten(items).find((f) => f.path === path);

const UNRELATED_JOB = `package cobolprogramclasses.payroll01;
import org.springframework.batch.core.configuration.annotation.JobBuilderFactory;
import org.springframework.context.annotation.Bean;
import jp.co.alsm.config.BaseJobExecutionListener;
public class Payroll01Job {
  @Bean(name = "Payroll01")
  public org.springframework.batch.core.Job payroll01() { return null; }
}`;

const UNRELATED_TASKLET = `package cobolprogramclasses.payroll01;
import jp.co.alsm.common.FileRecord;
public class Payroll01Tasklet {
  private FileRecord empFile = (new FileRecord()).withRecLen(120);
  public void init() { empFile.withDdName("EMPMAST"); }
}`;

const VSAM_JOB = `package cobolprogramclasses.cbact01c;
import org.springframework.batch.core.configuration.annotation.JobBuilderFactory;
import org.springframework.context.annotation.Bean;
import jp.co.alsm.config.BaseJobExecutionListener;
public class Cbact01cJob {
  @Bean(name = "Cbact01c")
  public org.springframework.batch.core.Job cbact01c() { return null; }
}`;

const VSAM_TASKLET = `package cobolprogramclasses.cbact01c;
import jp.co.alsm.common.FileRecord;
public class Cbact01cTasklet {
  private FileRecord acctFile = (new FileRecord()).withRecLen(300);
  private FileRecord cardFile = (new FileRecord()).withRecLen(150);
  private FileRecord outFile = (new FileRecord()).withRecLen(116);
  public void init() {
    acctFile.withDdName("ACCTFILE");
    cardFile.withDdName("CARDFILE");
    outFile.withDdName("OUTFILE");
  }
}`;

describe('Enterprise Export Quality Gate', () => {
  const base = {
    projectName: 'Payroll System',
    excludedItems: [],
    includeUnitTests: true,
    includeDocumentation: true,
  };

  it('never leaks hardcoded developer credentials, superuser roles, or unrelated carddemo schemas', () => {
    const tree = buildSpringBootProjectTree({
      ...base,
      targetJavaVersion: '17',
      programs: [{ name: 'PAYROLL01', files: [
        { relativePath: 'payroll01/Payroll01Job.java', content: UNRELATED_JOB },
        { relativePath: 'payroll01/Payroll01Tasklet.java', content: UNRELATED_TASKLET },
      ] }],
    });

    const allFiles = flatten(tree);
    const serialized = allFiles.map((f) => `${f.path}\n${f.content ?? ''}`).join('\n');

    expect(serialized).not.toContain('hoang180904');
    expect(serialized).not.toContain('jdbc:postgresql://localhost:5432/carddemo');
    expect(serialized).not.toContain('SPRING_DATASOURCE_USERNAME:postgres');
    expect(serialized).not.toContain('jdbc:h2:mem:batchdb');

    // Unrelated COBOL project must NOT receive CardDemo entities, controllers, or V2 business tables.
    expect(find(tree, 'src/main/java/jp/co/alsm/entity/AccountEntity.java')).toBeUndefined();
    expect(find(tree, 'src/main/java/jp/co/alsm/controller/AccountController.java')).toBeUndefined();
    expect(find(tree, 'src/main/resources/db/migration/V2__vsam_domain_schema.sql')).toBeUndefined();

    // Unmapped DDs are documented honestly in MIGRATION_REPORT.md without fabricating fake tables.
    const migrationReport = find(tree, 'MIGRATION_REPORT.md')?.content ?? '';
    expect(migrationReport).toContain('EMPMAST');
    expect(migrationReport).toContain('Record length: 120 bytes');
  });

  it('generates project-specific VSAM tables, entities, controllers, and Flyway migrations only for detected datasets', () => {
    const tree = buildSpringBootProjectTree({
      ...base,
      projectName: 'Account Card Batch',
      targetJavaVersion: '21',
      programs: [{ name: 'CBACT01C', files: [
        { relativePath: 'cbact01c/Cbact01cJob.java', content: VSAM_JOB },
        { relativePath: 'cbact01c/Cbact01cTasklet.java', content: VSAM_TASKLET },
      ] }],
    });

    // ACCTFILE & CARDFILE mapped -> accounts & credit_cards generated; unrelated customers/daily_transactions omitted.
    expect(find(tree, 'src/main/java/jp/co/alsm/entity/AccountEntity.java')).toBeDefined();
    expect(find(tree, 'src/main/java/jp/co/alsm/controller/AccountController.java')).toBeDefined();
    expect(find(tree, 'src/main/java/jp/co/alsm/entity/CreditCardEntity.java')).toBeDefined();
    expect(find(tree, 'src/main/java/jp/co/alsm/entity/CustomerEntity.java')).toBeUndefined();
    expect(find(tree, 'src/main/java/jp/co/alsm/entity/DailyTransactionEntity.java')).toBeUndefined();

    const v2 = find(tree, 'src/main/resources/db/migration/V2__vsam_domain_schema.sql')?.content ?? '';
    expect(v2).toContain('CREATE TABLE IF NOT EXISTS accounts');
    expect(v2).toContain('CREATE TABLE IF NOT EXISTS credit_cards');
    expect(v2).not.toContain('CREATE TABLE IF NOT EXISTS customers');

    const apiDoc = find(tree, 'API.md')?.content ?? '';
    expect(apiDoc).toContain('/api/accounts');
    expect(apiDoc).toContain('/api/credit-cards');
    expect(apiDoc).toContain('/api/jobs');
    expect(apiDoc).not.toContain('/api/customers');
  });

  it('produces valid non-duplicate pom.xml for both Java 17 and Java 21 with Maven Wrapper', () => {
    for (const javaVer of ['17', '21'] as const) {
      const tree = buildSpringBootProjectTree({
        ...base,
        targetJavaVersion: javaVer,
        programs: [{ name: 'CBACT01C', files: [{ relativePath: 'cbact01c/Cbact01cJob.java', content: VSAM_JOB }] }],
      });

      const pom = find(tree, 'pom.xml')?.content ?? '';
      expect(pom).toContain(`<java.version>${javaVer}</java.version>`);
      expect(pom).toContain(`<maven.compiler.release>${javaVer}</maven.compiler.release>`);

      // No duplicate artifactId entries inside <dependencies>
      const depsBlock = pom.split('<dependencies>')[1]?.split('</dependencies>')[0] ?? '';
      const artifacts = [...depsBlock.matchAll(/<artifactId>([^<]+)<\/artifactId>/g)].map((m) => m[1]);
      expect(new Set(artifacts).size).toBe(artifacts.length);

      // Maven Wrapper & Docker files included
      expect(find(tree, 'mvnw')?.content).not.toContain('\r\n');
      expect(find(tree, 'mvnw.cmd')).toBeDefined();
      expect(find(tree, '.mvn/wrapper/maven-wrapper.properties')).toBeDefined();
      expect(find(tree, 'Dockerfile')?.content).toContain(`eclipse-temurin:${javaVer}-jdk-alpine`);
      expect(find(tree, 'Dockerfile')?.content).toContain(`eclipse-temurin:${javaVer}-jre-alpine`);
    }
  });

  it('enforces single Flyway schema ownership, non-destructive prod profile, and secure Compose defaults', () => {
    const tree = buildSpringBootProjectTree({
      ...base,
      targetJavaVersion: '17',
      programs: [{ name: 'CBACT01C', files: [{ relativePath: 'cbact01c/Cbact01cJob.java', content: VSAM_JOB }] }],
    });

    const appYml = find(tree, 'src/main/resources/application.yml')?.content ?? '';
    expect(appYml).toContain('initialize-schema: never');
    expect(appYml).toContain('mode: never');
    expect(appYml).toContain('ddl-auto: validate');
    expect(appYml).toContain('enabled: true');

    const prodYml = find(tree, 'src/main/resources/application-prod.yml')?.content ?? '';
    expect(prodYml).toContain('ddl-auto: validate');
    expect(prodYml).not.toContain('create-drop');
    expect(prodYml).not.toContain('update');

    const compose = find(tree, 'compose.yml')?.content ?? '';
    expect(compose).toContain('jdbc:postgresql://postgres:5432/');
    expect(compose).toContain('condition: service_healthy');
    expect(compose).not.toMatch(/^\s*ports:\s*\n\s*-\s*"5432:5432"/m);

    const envExample = find(tree, '.env.example')?.content ?? '';
    expect(envExample).toContain('DB_PASSWORD=change_me_strong_password');
    expect(find(tree, '.env')).toBeUndefined();
  });

  it('sets executable unix permissions on mvnw inside the generated ZIP archive', async () => {
    const service = new ExportCodeService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const tree = buildSpringBootProjectTree({
      ...base,
      targetJavaVersion: '21',
      programs: [{ name: 'CBACT01C', files: [{ relativePath: 'cbact01c/Cbact01cJob.java', content: VSAM_JOB }] }],
    });
    const buffer = await service.zipFileTree(tree);
    const zip = await JSZip.loadAsync(buffer);
    const mvnwEntry = zip.file('mvnw');
    expect(mvnwEntry).not.toBeNull();
    const perms = Number(mvnwEntry?.unixPermissions ?? 0);
    expect(perms & 0o111).toBeTruthy();
  });
});
