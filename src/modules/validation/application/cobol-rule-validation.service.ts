import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import {
  AiValidationFindingDraft,
  AiValidationInput,
} from '../domain/ai-validator.port';
import {
  ValidationFindingCategory,
  ValidationFindingSeverity,
} from '../domain/validation-finding.types';

export interface CobolRawVariable {
  name: string;
  normalizedName: string;
  level: number;
  picClause?: string;
  isNumeric: boolean;
  isDecimalOrCurrency: boolean;
  isPackedDecimal: boolean;
  isString: boolean;
  rawStatement: string;
  line: number;
}

export interface CobolRawParagraph {
  name: string;
  normalizedName: string;
  hasSql: boolean;
  hasFileIo: boolean;
  line: number;
}

export interface JavaRawField {
  name: string;
  normalizedName: string;
  type: string;
  rawStatement: string;
  line: number;
}

export interface JavaRawMethod {
  name: string;
  normalizedName: string;
  returnType: string;
  line: number;
}

export interface CobolRuleValidationResult {
  findings: AiValidationFindingDraft[];
  summary: {
    cobolVariablesCount: number;
    cobolParagraphsCount: number;
    javaFieldsCount: number;
    javaMethodsCount: number;
  };
}

/**
 * KIẾN TRÚC HYBRID CHO COBOL -> JAVA: BƯỚC 1 & 2 - DETERMINISTIC RULE ENGINE
 * - Tốc độ: < 5ms
 * - Zero Hallucination
 * - Tự động đối chiếu các quy tắc kỹ thuật cơ bản giữa COBOL và Java:
 *   1. DATA_TYPE_MISMATCH: Tiền tệ/COMP-3 trong COBOL nhưng dùng float/double/String trong Java thay vì BigDecimal.
 *   2. VARIABLE_MAPPING_MISMATCH: Biến nghiệp vụ chính của COBOL bị bỏ rơi trong Java.
 *   3. MISSING_OPERATION: Paragraph/Section nghiệp vụ trong PROCEDURE DIVISION không có method Java tương ứng.
 *   4. DATABASE_MISMATCH: COBOL có EXEC SQL nhưng Java không có xử lý DB/Repository.
 *   5. FILE_IO_MISMATCH: COBOL có thao tác File I/O (READ/WRITE) nhưng Java không xử lý I/O.
 */
@Injectable()
export class CobolRuleValidationService {
  private readonly logger = new Logger(CobolRuleValidationService.name);
  private readonly cobolParseCache = new Map<
    string,
    {
      variables: CobolRawVariable[];
      paragraphs: CobolRawParagraph[];
      hasExecSql: boolean;
      hasFileIo: boolean;
    }
  >();

  /**
   * Chuẩn hóa tên biến/hàm (bỏ tiền tố WS-, OUT-, IN-, dấu gạch ngang sang camelCase)
   */
  normalizeIdentifier(rawName: string): string {
    // The engine names a paragraph method after the paragraph with its number kept and a leading "__":
    // 9910-DISPLAY-IO-STATUS becomes __9910DisplayIoStatus. Dropping the underscores and the paragraph
    // number on both sides lets the two names meet; without it every numbered paragraph looked missing.
    return rawName
      .toUpperCase()
      .replace(/^_+/, '')
      .replace(/^(WS|OUT|IN|FD|ARR|TEMP|REC)[-_]/, '')
      .replace(/^\d+[-_]?/, '')
      .replace(/[-_]/g, '');
  }

  /**
   * Bóc tách thông tin từ mã nguồn COBOL
   */
  parseCobol(content: string): {
    variables: CobolRawVariable[];
    paragraphs: CobolRawParagraph[];
    hasExecSql: boolean;
    hasFileIo: boolean;
  } {
    const cacheKey = createHash('sha256').update(content).digest('hex');
    const cached = this.cobolParseCache.get(cacheKey);
    if (cached) {
      return cached;
    }
    // The AI input numbers every line ("123 | text"); the rules read the program's own columns.
    const lines = content.split(/\r?\n/).map((line) => line.replace(/^\s*\d+ \| ?/, ''));
    const variables: CobolRawVariable[] = [];
    const paragraphs: CobolRawParagraph[] = [];
    let hasExecSql = false;
    let hasFileIo = false;

    let inDataDivision = false;
    let inProcedureDivision = false;
    let inExecCics = false;

    for (let i = 0; i < lines.length; i++) {
      const lineNum = i + 1;
      const rawLine = lines[i];

      // Bỏ qua dòng comment của COBOL (cột 7 có dấu * hoặc /)
      if (rawLine.length >= 7 && (rawLine[6] === '*' || rawLine[6] === '/')) {
        continue;
      }

      // Cắt bỏ 6 ký tự số thứ tự dòng ở cột đầu tiên của COBOL standard format nếu có
      let line = rawLine;
      if (/^\d{6}/.test(line)) {
        line = line.substring(6);
      }
      line = line.trim();

      if (/DATA\s+DIVISION/i.test(line)) {
        inDataDivision = true;
        inProcedureDivision = false;
        continue;
      }

      if (/PROCEDURE\s+DIVISION/i.test(line)) {
        inDataDivision = false;
        inProcedureDivision = true;
        continue;
      }

      if (/EXEC\s+SQL/i.test(line)) {
        hasExecSql = true;
      }

      if (/EXEC\s+CICS/i.test(line)) {
        inExecCics = true;
      }
      if (!inExecCics && /\b(READ|WRITE|REWRITE|OPEN|CLOSE)\s+[A-Za-z0-9_-]+/i.test(line)) {
        hasFileIo = true;
      }
      if (inExecCics && /END-EXEC/i.test(line)) {
        inExecCics = false;
      }

      // 1. Phân tích biến trong DATA DIVISION
      if (inDataDivision) {
        const varMatch = line.match(/^(\d{2})\s+([A-Za-z0-9_-]+)(.*)/i);
        if (varMatch) {
          const level = parseInt(varMatch[1], 10);
          const varName = varMatch[2];
          const rest = varMatch[3];

          // Bỏ qua FILLER
          if (varName.toUpperCase() !== 'FILLER') {
            const picMatch = rest.match(/PIC(?:TURE)?(?:\s+IS)?\s+([A-Za-z0-9()$V,.\-+]+)/i);
            const picClause = picMatch ? picMatch[1].toUpperCase().replace(/\.+$/, '') : undefined;
            const hasComp3 = /COMP-3|PACKED-DECIMAL/i.test(rest);
            const isDecimalOrCurrency =
              hasComp3 || (picClause !== undefined && (picClause.includes('V') || /\d\.\d/.test(picClause)));
            const isNumeric = isDecimalOrCurrency || (picClause !== undefined && /^S?9/.test(picClause));
            const isString = picClause !== undefined && (picClause.includes('X') || picClause.includes('A'));

            variables.push({
              name: varName,
              normalizedName: this.normalizeIdentifier(varName),
              level,
              picClause,
              isNumeric,
              isDecimalOrCurrency,
              isPackedDecimal: hasComp3,
              isString,
              rawStatement: line,
              line: lineNum,
            });
          }
        }
      }

      // 2. Phân tích Paragraph / Section trong PROCEDURE DIVISION
      if (inProcedureDivision) {
        // Một Paragraph thường bắt đầu ở đầu dòng và kết thúc bằng dấu chấm: vd "1000-PROCESS-DATA."
        const paraMatch = line.match(/^([A-Za-z0-9][A-Za-z0-9_-]+)\s*\.\s*$/);
        // A paragraph name starts in Area A (columns 8-11 of fixed format, or the left margin of free
        // format). A lone "WS-MESSAGE." further right is the last word of a statement, not a paragraph.
        const indent = rawLine.search(/\S/);
        const fixedFormat = /^[\s\d]{6} /.test(rawLine);
        const inAreaA = fixedFormat ? indent >= 7 && indent <= 10 : indent <= 3;
        if (paraMatch && inAreaA) {
          const paraName = paraMatch[1];
          if (!/^(IF|ELSE|END-IF|PERFORM|MOVE|EVALUATE|WHEN|COMPUTE|READ|WRITE|DISPLAY|EXIT|GOBACK|STOP|CALL)/i.test(paraName)) {
            paragraphs.push({
              name: paraName,
              normalizedName: this.normalizeIdentifier(paraName),
              hasSql: /EXEC\s+SQL/i.test(line),
              hasFileIo: /\b(READ|WRITE|REWRITE)\b/i.test(line),
              line: lineNum,
            });
          }
        }
      }
    }

    const result = { variables, paragraphs, hasExecSql, hasFileIo };
    if (this.cobolParseCache.size >= 500) {
      const oldestKey = this.cobolParseCache.keys().next().value;
      if (oldestKey) this.cobolParseCache.delete(oldestKey);
    }
    this.cobolParseCache.set(cacheKey, result);
    return result;
  }

  /**
   * Bóc tách thông tin từ mã nguồn Java
   */
  parseJava(content: string): {
    fields: JavaRawField[];
    methods: JavaRawMethod[];
    hasDatabaseOps: boolean;
    hasFileIoOps: boolean;
  } {
    const lines = content.split(/\r?\n/);
    const fields: JavaRawField[] = [];
    const methods: JavaRawMethod[] = [];

    const hasDatabaseOps =
      /@Query|@Repository|EntityManager|JdbcTemplate|Repository|\.save\(|\.findById\(|SELECT\s+|INSERT\s+INTO/i.test(
        content,
      );
    const hasFileIoOps =
      /File|FileReader|BufferedReader|FileWriter|Files\.|FileOutputStream|FileInputStream|RandomAccessFile|ItemReader|ItemWriter|FlatFile|Vsam|IndexedFile|FileRecord|CicsRuntime|startEq|startGe|startGt|readNext|readRecord|readByKey|deleteByKey|writeRecord/i.test(
        content,
      );

    for (let i = 0; i < lines.length; i++) {
      const lineNum = i + 1;
      const trimmed = lines[i].trim();

      // Bỏ qua comment
      if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
        continue;
      }

      // 1. Phân tích fields: private BigDecimal wsAmount; or public String name;
      const fieldMatch = trimmed.match(
        /(?:private|protected|public)?\s+(?:static\s+)?(?:final\s+)?([A-Za-z0-9_<>]+)\s+([A-Za-z0-9_]+)\s*(?:=|;)/,
      );
      if (fieldMatch) {
        const type = fieldMatch[1];
        const name = fieldMatch[2];
        if (!/^(class|interface|enum|return|if|else|throw)$/.test(type)) {
          fields.push({
            name,
            normalizedName: this.normalizeIdentifier(name),
            type,
            rawStatement: trimmed,
            line: lineNum,
          });
        }
      }

      // 2. Phân tích methods: public void processData(...) or public BigDecimal calculate()
      const methodMatch = trimmed.match(
        /(?:public|protected|private)?\s+(?:static\s+)?([A-Za-z0-9_<>]+)\s+([A-Za-z0-9_]+)\s*\([^)]*\)\s*(?:throws\s+[A-Za-z0-9_,\s]+)?\s*\{?/,
      );
      if (methodMatch) {
        const returnType = methodMatch[1];
        const methodName = methodMatch[2];
        if (!/^(if|for|while|switch|catch)$/.test(methodName) && !/^(class|interface|new)$/.test(returnType)) {
          methods.push({
            name: methodName,
            normalizedName: this.normalizeIdentifier(methodName),
            returnType,
            line: lineNum,
          });
        }
      }
    }

    return { fields, methods, hasDatabaseOps, hasFileIoOps };
  }

  /**
   * Chạy đối chiếu các quy tắc xác thực cơ học trên toàn bộ bundle (COBOL + .cpy copybooks vs toàn bộ .java)
   */
  validateBundle(
    sourceFiles: { path: string; content: string }[],
    targetFiles: { path: string; content: string }[],
  ): CobolRuleValidationResult {
    if (sourceFiles.length === 0 || targetFiles.length === 0) {
      return {
        findings: [],
        summary: {
          cobolVariablesCount: 0,
          cobolParagraphsCount: 0,
          javaFieldsCount: 0,
          javaMethodsCount: 0,
        },
      };
    }

    const primaryCobolFile =
      sourceFiles.find((f) => /\.(cbl|cob)$/i.test(f.path)) ?? sourceFiles[0];
    const primaryJavaFile =
      targetFiles.find((f) => /Tasklet\.java$/i.test(f.path)) ??
      targetFiles.find((f) => /Service\.java$/i.test(f.path)) ??
      targetFiles[0];

    const cobolVariables: Array<CobolRawVariable & { file: string }> = [];
    const cobolParagraphs: Array<CobolRawParagraph & { file: string }> = [];
    let hasExecSql = false;
    let hasFileIo = false;

    for (const src of sourceFiles) {
      const parsed = this.parseCobol(src.content);
      for (const v of parsed.variables) {
        cobolVariables.push({ ...v, file: src.path });
      }
      if (/\.(cbl|cob)$/i.test(src.path) || src === primaryCobolFile) {
        for (const p of parsed.paragraphs) {
          cobolParagraphs.push({ ...p, file: src.path });
        }
        if (parsed.hasExecSql) hasExecSql = true;
        if (parsed.hasFileIo) hasFileIo = true;
      }
    }

    const javaFields: Array<JavaRawField & { file: string }> = [];
    const javaMethods: Array<JavaRawMethod & { file: string }> = [];
    let hasDatabaseOps = false;
    let hasFileIoOps = false;

    for (const tgt of targetFiles) {
      const parsed = this.parseJava(tgt.content);
      for (const f of parsed.fields) {
        javaFields.push({ ...f, file: tgt.path });
      }
      for (const m of parsed.methods) {
        javaMethods.push({ ...m, file: tgt.path });
      }
      if (parsed.hasDatabaseOps) hasDatabaseOps = true;
      if (parsed.hasFileIoOps) hasFileIoOps = true;
    }

    const baseResult = this.runValidationRules(
      primaryCobolFile.path,
      primaryJavaFile.path,
      { variables: cobolVariables, paragraphs: cobolParagraphs, hasExecSql, hasFileIo },
      { fields: javaFields, methods: javaMethods, hasDatabaseOps, hasFileIoOps },
    );

    const extraFindings: AiValidationFindingDraft[] = [];

    // 5. QUY TẮC: LEVEL 1 - JAVA STUB / PLACEHOLDER DETECTION
    for (const tf of targetFiles) {
      if (
        /throw\s+new\s+UnsupportedOperationException\s*\(/i.test(tf.content) ||
        /Stub\s+generated\s+because|TODO:\s*implement\s+stub/i.test(tf.content)
      ) {
        extraFindings.push({
          category: ValidationFindingCategory.MISSING_OPERATION,
          severity: ValidationFindingSeverity.CRITICAL,
          title: `[CONVERSION_INTEGRITY] Generated Java stub detected in ${tf.path}`,
          explanation: `Generated Java artifact '${tf.path}' contains an unimplemented stub or UnsupportedOperationException instead of full COBOL business logic.`,
          suggestion: `Re-run COBOL-to-Java conversion after resolving the underlying parser/compile error, or implement the missing business methods manually.`,
          sourceLocation: { file: primaryCobolFile.path, startLine: 1, endLine: 1 },
          targetLocation: { file: tf.path, startLine: 1, endLine: 1 },
          expectedBehavior: `All converted COBOL paragraphs and data structures must be translated into executable Java logic.`,
          actualBehavior: `Java file contains stub / UnsupportedOperationException placeholder.`,
          confidence: 0.99,
        });
      }
    }

    // 6. QUY TẮC: SET ADDRESS OF -> CONTINUE PLACEHOLDER RISK
    for (const sf of sourceFiles) {
      const lines = sf.content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^\s*\d{0,6}\s*\*/.test(line)) continue;
        if (/\bSET\s+ADDRESS\s+OF\b/i.test(line)) {
          const allJava = targetFiles.map((t) => t.content).join('\n');
          // The converter binds a LINKAGE record pointed at storage outside the program (a pointer, an
          // operating-system control block) to binary zeros: getTiotEntry().write(CobolFunction.lowValues()).
          const target = /\bSET\s+ADDRESS\s+OF\s+([A-Za-z0-9][A-Za-z0-9-]*)/i.exec(line)?.[1];
          const getter = target
            ? 'get' +
              target
                .toLowerCase()
                .split('-')
                .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
                .join('')
            : null;
          const boundToEmptyStorage =
            getter !== null &&
            new RegExp(`\\.${getter}\\(\\)\\.write\\(\\s*CobolFunction\\.lowValues\\(\\)\\s*\\)`).test(allJava);
          const hasPointerBinding =
            boundToEmptyStorage || /setAddressOf|DFHCOMMAREA|commarea|ByteBuffer|MemorySegment/i.test(allJava);
          if (!hasPointerBinding) {
            extraFindings.push({
              category: ValidationFindingCategory.CONTROL_FLOW_MISMATCH,
              severity: ValidationFindingSeverity.HIGH,
              title: `[CONTROL_FLOW_MISMATCH] SET ADDRESS OF pointer binding may be dropped`,
              explanation: `COBOL uses 'SET ADDRESS OF' at line ${i + 1}, which CicsNormalizer/translator may normalize to CONTINUE without binding the target memory/linkage reference in Java.`,
              suggestion: `Verify that the Java target binds the linkage/COMMAREA object reference explicitly instead of executing a no-op.`,
              sourceLocation: { file: sf.path, startLine: i + 1, endLine: i + 1 },
              targetLocation: { file: primaryJavaFile.path, startLine: 1, endLine: 1 },
              expectedBehavior: `Target linkage structure should share or receive the referenced storage address/object.`,
              actualBehavior: `No explicit address/COMMAREA reference binding detected in generated Java.`,
              confidence: 0.85,
            });
          }
          break;
        }
      }
    }

    // The NUMVAL-C / CR-DB sign rule was removed: the runtime's CobolFunction.numValC negates values ending
    // in CR or DB, so the warning described a defect that does not exist and flagged every program using it.

    // 8. QUY TẮC: MISSING CALL TARGET IN JAVA
    for (const sf of sourceFiles) {
      const lines = sf.content.split(/\r?\n/);
      const allJava = targetFiles.map((t) => t.content).join('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^\s*\d{0,6}\s*\*/.test(line)) continue;
        const callMatch = line.match(/\bCALL\s+['"]([A-Z0-9_-]+)['"]/i);
        if (callMatch) {
          const callee = callMatch[1];
          const calleeUpper = callee.toUpperCase();
          if (calleeUpper === 'CEE3ABD' || calleeUpper === 'CEEDAYS' || calleeUpper === 'MVSWAIT') continue;
          const normalizedCallee = callee.replace(/[-_]/g, '').toLowerCase();
          if (!allJava.toLowerCase().includes(normalizedCallee)) {
            extraFindings.push({
              category: ValidationFindingCategory.MISSING_OPERATION,
              severity: ValidationFindingSeverity.HIGH,
              title: `[MISSING_CALL] COBOL CALL '${callee}' not found in generated Java`,
              explanation: `COBOL calls subprogram '${callee}' at line ${i + 1}, but no corresponding CallSupport or service invocation for '${callee}' was found in the generated Java code.`,
              suggestion: `Ensure '${callee}' is invoked via CallSupport or injected Spring bean with matching USING parameters.`,
              sourceLocation: { file: sf.path, startLine: i + 1, endLine: i + 1 },
              targetLocation: { file: primaryJavaFile.path, startLine: 1, endLine: 1 },
              expectedBehavior: `Subprogram '${callee}' must be invoked with equivalent parameters.`,
              actualBehavior: `No reference to '${callee}' detected in generated Java.`,
              confidence: 0.9,
            });
          }
        }
      }
    }

    return {
      findings: [...baseResult.findings, ...extraFindings],
      summary: baseResult.summary,
    };
  }

  /**
   * Chạy đối chiếu các quy tắc xác thực cơ học (Deterministic Rules)
   */
  validate(
    sourceFile: { path: string; content: string },
    targetFile: { path: string; content: string },
  ): CobolRuleValidationResult {
    const cobol = this.parseCobol(sourceFile.content);
    const java = this.parseJava(targetFile.content);

    return this.runValidationRules(
      sourceFile.path,
      targetFile.path,
      {
        variables: cobol.variables.map((v) => ({ ...v, file: sourceFile.path })),
        paragraphs: cobol.paragraphs.map((p) => ({ ...p, file: sourceFile.path })),
        hasExecSql: cobol.hasExecSql,
        hasFileIo: cobol.hasFileIo,
      },
      {
        fields: java.fields.map((f) => ({ ...f, file: targetFile.path })),
        methods: java.methods.map((m) => ({ ...m, file: targetFile.path })),
        hasDatabaseOps: java.hasDatabaseOps,
        hasFileIoOps: java.hasFileIoOps,
      },
    );
  }

  private runValidationRules(
    defaultSourcePath: string,
    defaultTargetPath: string,
    cobol: {
      variables: Array<CobolRawVariable & { file: string }>;
      paragraphs: Array<CobolRawParagraph & { file: string }>;
      hasExecSql: boolean;
      hasFileIo: boolean;
    },
    java: {
      fields: Array<JavaRawField & { file: string }>;
      methods: Array<JavaRawMethod & { file: string }>;
      hasDatabaseOps: boolean;
      hasFileIoOps: boolean;
    },
  ): CobolRuleValidationResult {
    const findings: AiValidationFindingDraft[] = [];

    // 1. QUY TẮC: DATA_TYPE_MISMATCH & VARIABLE_MAPPING_MISMATCH
    for (const cobVar of cobol.variables) {
      // Chỉ kiểm tra các biến có PIC clause và không phải biến phụ tá (FILLER)
      if (!cobVar.picClause) continue;

      // Tìm trường Java tương ứng bằng normalizedName
      const matchingField = java.fields.find(
        (jf) => jf.normalizedName === cobVar.normalizedName || jf.name.toLowerCase() === cobVar.name.toLowerCase().replace(/[-_]/g, ''),
      );

      // An item that REDEFINES a group is generated as get/set accessors over the shared storage, with no
      // field of its own (WS-REISSUE-DATE REDEFINES WS-ACCT-REISSUE-DATE becomes getWsReissueDate()).
      const flatName = cobVar.name.toLowerCase().replace(/[-_]/g, '');
      const hasAccessor =
        !matchingField && java.methods.some((jm) => ['get' + flatName, 'set' + flatName].includes(jm.name.toLowerCase()));

      if (!matchingField && !hasAccessor) {
        // Chỉ báo lỗi thiếu biến nếu là biến chính level 01 hoặc 77 có nghiệp vụ rõ ràng
        if (cobVar.level === 1 || cobVar.level === 77) {
          findings.push({
            category: ValidationFindingCategory.VARIABLE_MAPPING_MISMATCH,
            severity: ValidationFindingSeverity.MEDIUM,
            title: `[VARIABLE_MAPPING_MISMATCH] Variable ${cobVar.name} is missing in Java`,
            explanation: `COBOL variable '${cobVar.name}' (Level ${cobVar.level}, ${cobVar.picClause}) was declared in DATA DIVISION but has no corresponding field mapped in Java class.`,
            suggestion: `Add a corresponding field in Java: private ${cobVar.isDecimalOrCurrency ? 'BigDecimal' : cobVar.isNumeric ? 'Long' : 'String'} ${this.toCamelCase(cobVar.name)};`,
            sourceLocation: {
              file: cobVar.file,
              startLine: cobVar.line,
              endLine: cobVar.line,
            },
            targetLocation: {
              file: defaultTargetPath,
              startLine: 1,
              endLine: 1,
            },
            expectedBehavior: `Field corresponding to '${cobVar.name}' present in Java model.`,
            actualBehavior: `Field is missing in Java class.`,
            confidence: 0.95,
          });
        }
        continue;
      }
      if (!matchingField) continue; // mapped by accessors only: nothing to compare the type with

      // Kiểm tra DATA_TYPE_MISMATCH
      const javaType = matchingField.type.toLowerCase();

      // RULE 1.1: Tiền tệ / Fixed-point COMP-3 trong COBOL nhưng dùng float / double trong Java
      if (cobVar.isDecimalOrCurrency) {
        if (javaType === 'float' || javaType === 'double') {
          findings.push({
            category: ValidationFindingCategory.DATA_TYPE_MISMATCH,
            severity: ValidationFindingSeverity.CRITICAL,
            title: `[DATA_TYPE_MISMATCH] ${cobVar.name} uses binary floating-point '${matchingField.type}'`,
            explanation: `COBOL variable '${cobVar.name}' is defined with fixed-point decimal '${cobVar.picClause}' (financial precision), but Java mapped it to '${matchingField.type}'. Binary floating-point causes rounding and precision loss in financial computations.`,
            suggestion: `Change type to java.math.BigDecimal: private BigDecimal ${matchingField.name};`,
            sourceLocation: {
              file: cobVar.file,
              startLine: cobVar.line,
              endLine: cobVar.line,
            },
            targetLocation: {
              file: matchingField.file,
              startLine: matchingField.line,
              endLine: matchingField.line,
            },
            expectedBehavior: `Fixed-point decimal must map to BigDecimal for accurate financial math.`,
            actualBehavior: `Mapped to floating-point '${matchingField.type}'.`,
            confidence: 1.0,
          });
        } else if (javaType === 'string') {
          findings.push({
            category: ValidationFindingCategory.DATA_TYPE_MISMATCH,
            severity: ValidationFindingSeverity.HIGH,
            title: `[DATA_TYPE_MISMATCH] Numeric ${cobVar.name} mapped to String in Java`,
            explanation: `COBOL numeric/decimal variable '${cobVar.name}' (${cobVar.picClause}) was mapped to Java String, disabling arithmetic computations.`,
            suggestion: `Map to BigDecimal or Long instead of String: private BigDecimal ${matchingField.name};`,
            sourceLocation: {
              file: cobVar.file,
              startLine: cobVar.line,
              endLine: cobVar.line,
            },
            targetLocation: {
              file: matchingField.file,
              startLine: matchingField.line,
              endLine: matchingField.line,
            },
            expectedBehavior: `Numeric field must map to numeric type (BigDecimal/Long).`,
            actualBehavior: `Mapped to String.`,
            confidence: 0.98,
          });
        }
      }

      // RULE 1.2: Chuỗi PIC X nhưng lại map sang kiểu số trong Java
      if (cobVar.isString && (javaType === 'int' || javaType === 'long' || javaType === 'integer' || javaType === 'double')) {
        findings.push({
          category: ValidationFindingCategory.DATA_TYPE_MISMATCH,
          severity: ValidationFindingSeverity.HIGH,
          title: `[DATA_TYPE_MISMATCH] Alphanumeric ${cobVar.name} mapped to numeric ${matchingField.type}`,
          explanation: `COBOL variable '${cobVar.name}' is alphanumeric (${cobVar.picClause}) but Java mapped it to numeric '${matchingField.type}', risking NumberFormatException if alphanumeric characters are encountered.`,
          suggestion: `Change field type to String: private String ${matchingField.name};`,
          sourceLocation: {
            file: cobVar.file,
            startLine: cobVar.line,
            endLine: cobVar.line,
          },
          targetLocation: {
            file: matchingField.file,
            startLine: matchingField.line,
            endLine: matchingField.line,
          },
          expectedBehavior: `Alphanumeric PIC X field must map to String.`,
          actualBehavior: `Mapped to ${matchingField.type}.`,
          confidence: 0.98,
        });
      }
    }

    // 2. QUY TẮC: MISSING_OPERATION (Paragraphs trong PROCEDURE DIVISION)
    for (const para of cobol.paragraphs) {
      // Bỏ qua các paragraph nhỏ dạng exit / return thuần túy
      if (/EXIT|GOBACK|END|CONTINUE/i.test(para.name)) continue;

      const matchingMethod = java.methods.find(
        (jm) => jm.normalizedName === para.normalizedName || jm.name.toLowerCase() === para.name.toLowerCase().replace(/[-_]/g, ''),
      );

      if (!matchingMethod) {
        findings.push({
          category: ValidationFindingCategory.MISSING_OPERATION,
          severity: ValidationFindingSeverity.HIGH,
          title: `[MISSING_OPERATION] Procedure paragraph ${para.name} is missing in Java`,
          explanation: `COBOL procedure paragraph '${para.name}' in PROCEDURE DIVISION has no corresponding method implementation in Java class.`,
          suggestion: `Implement method: public void ${this.toCamelCase(para.name)}() { /* logic from ${para.name} */ }`,
          sourceLocation: {
            file: para.file,
            startLine: para.line,
            endLine: para.line,
          },
          targetLocation: {
            file: defaultTargetPath,
            startLine: 1,
            endLine: 1,
          },
          expectedBehavior: `Java class should provide an equivalent method for paragraph '${para.name}'.`,
          actualBehavior: `No method matching '${para.name}' found in Java class.`,
          confidence: 0.9,
        });
      }
    }

    // 3. QUY TẮC: DATABASE_MISMATCH (EXEC SQL)
    if (cobol.hasExecSql && !java.hasDatabaseOps) {
      findings.push({
        category: ValidationFindingCategory.DATABASE_MISMATCH,
        severity: ValidationFindingSeverity.HIGH,
        title: `[DATABASE_MISMATCH] EXEC SQL statements present in COBOL but missing in Java`,
        explanation: `COBOL source contains embedded EXEC SQL statements, but the converted Java code does not contain any database queries, Spring Data Repository, EntityManager, or JdbcTemplate operations.`,
        suggestion: `Inject a Repository or JdbcTemplate to execute equivalent SQL queries in Java.`,
        sourceLocation: {
          file: defaultSourcePath,
          startLine: 1,
          endLine: 1,
        },
        targetLocation: {
          file: defaultTargetPath,
          startLine: 1,
          endLine: 1,
        },
        expectedBehavior: `Database operations in COBOL must be represented by repository/SQL calls in Java.`,
        actualBehavior: `No database operations detected in Java class.`,
        confidence: 0.95,
      });
    }

    // 4. QUY TẮC: FILE_IO_MISMATCH
    if (cobol.hasFileIo && !java.hasFileIoOps && !java.hasDatabaseOps) {
      findings.push({
        category: ValidationFindingCategory.FILE_IO_MISMATCH,
        severity: ValidationFindingSeverity.MEDIUM,
        title: `[FILE_IO_MISMATCH] File I/O operations present in COBOL but missing in Java`,
        explanation: `COBOL program executes file operations (READ/WRITE/REWRITE on FD), but converted Java code lacks equivalent file stream or persistent storage processing.`,
        suggestion: `Add file processing logic using java.nio.file.Files or BufferedReader/BufferedWriter.`,
        sourceLocation: {
          file: defaultSourcePath,
          startLine: 1,
          endLine: 1,
        },
        targetLocation: {
          file: defaultTargetPath,
          startLine: 1,
          endLine: 1,
        },
        expectedBehavior: `File operations (READ/WRITE) should be handled via Java File I/O or Repository.`,
        actualBehavior: `No File I/O operations detected in Java.`,
        confidence: 0.9,
      });
    }

    return {
      findings,
      summary: {
        cobolVariablesCount: cobol.variables.length,
        cobolParagraphsCount: cobol.paragraphs.length,
        javaFieldsCount: java.fields.length,
        javaMethodsCount: java.methods.length,
      },
    };
  }

  /**
   * LEVEL 4: Cross-Program Dependency & Interface Contract Validation across a project.
   */
  analyzeCrossProgramDependencies(
    programs: Array<{ programName: string; sourceFiles: Array<{ path: string; content: string }> }>,
  ): {
    programsAnalyzed: number;
    callEdges: Array<{ caller: string; callee: string; callerUsingCount: number; calleeUsingCount: number | null; status: 'MATCH' | 'PARAM_MISMATCH' | 'MISSING_TARGET' }>;
    sharedCopybooks: string[];
    missingTargetsCount: number;
    paramMismatchesCount: number;
  } {
    const knownPrograms = new Map<string, { usingCount: number }>();
    const copybookUsers = new Map<string, Set<string>>();

    for (const prog of programs) {
      const baseName = prog.programName.replace(/\.(cbl|cob)$/i, '').toUpperCase();
      const combinedSource = prog.sourceFiles.map((f) => f.content).join('\n');
      const procUsing = combinedSource.match(/\bPROCEDURE\s+DIVISION\s+USING\s+([^.]+)\./i);
      const usingCount = procUsing
        ? procUsing[1].trim().split(/[\s,]+/).filter((t) => t && !/^(BY|REFERENCE|CONTENT|VALUE)$/i.test(t)).length
        : 0;
      knownPrograms.set(baseName, { usingCount });

      const copyMatches = combinedSource.matchAll(/\bCOPY\s+([A-Z0-9_-]+)/gi);
      for (const m of copyMatches) {
        const cpy = m[1].toUpperCase();
        if (!copybookUsers.has(cpy)) copybookUsers.set(cpy, new Set());
        copybookUsers.get(cpy)!.add(baseName);
      }
    }

    const callEdges: Array<{
      caller: string;
      callee: string;
      callerUsingCount: number;
      calleeUsingCount: number | null;
      status: 'MATCH' | 'PARAM_MISMATCH' | 'MISSING_TARGET';
    }> = [];

    for (const prog of programs) {
      const caller = prog.programName.replace(/\.(cbl|cob)$/i, '').toUpperCase();
      const combinedSource = prog.sourceFiles.map((f) => f.content).join('\n');
      const callMatches = combinedSource.matchAll(/\bCALL\s+['"]([A-Z0-9_-]+)['"](?:\s+USING\s+([^.\n]+))?/gi);
      for (const m of callMatches) {
        const callee = m[1].toUpperCase();
        const callerUsingCount = m[2]
          ? m[2].trim().split(/[\s,]+/).filter((t) => t && !/^(BY|REFERENCE|CONTENT|VALUE|END-CALL)$/i.test(t)).length
          : 0;
        const target = knownPrograms.get(callee);
        if (!target) {
          callEdges.push({ caller, callee, callerUsingCount, calleeUsingCount: null, status: 'MISSING_TARGET' });
        } else if (target.usingCount !== callerUsingCount) {
          callEdges.push({ caller, callee, callerUsingCount, calleeUsingCount: target.usingCount, status: 'PARAM_MISMATCH' });
        } else {
          callEdges.push({ caller, callee, callerUsingCount, calleeUsingCount: target.usingCount, status: 'MATCH' });
        }
      }
    }

    const sharedCopybooks = Array.from(copybookUsers.entries())
      .filter(([, users]) => users.size > 1)
      .map(([cpy]) => cpy)
      .sort();

    return {
      programsAnalyzed: programs.length,
      callEdges,
      sharedCopybooks,
      missingTargetsCount: callEdges.filter((e) => e.status === 'MISSING_TARGET').length,
      paramMismatchesCount: callEdges.filter((e) => e.status === 'PARAM_MISMATCH').length,
    };
  }

  private toCamelCase(str: string): string {
    return str
      .toLowerCase()
      .replace(/[-_]([a-z0-9])/g, (_, g) => g.toUpperCase())
      .replace(/^([A-Z])/, (_, g) => g.toLowerCase());
  }
}
