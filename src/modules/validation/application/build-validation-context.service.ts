import { BadRequestException, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import * as path from 'path';
import { STORAGE_PORT, StoragePort } from '../../../shared/storage/storage.port';
import {
  CONVERSION_JOB_REPOSITORY,
  ConversionJobRepository,
  ConversionJobStatus,
} from '../../conversions/domain/conversion-job.types';
import { SCREEN_REPOSITORY, ScreenRepository } from '../../screens/domain/screen.types';
import { ValidationCodeFile, ValidationContext } from '../domain/validation-context.types';
import { validationArtifactFingerprint } from '../domain/validation-artifact-fingerprint';

export interface BuildValidationContextInput {
  organizationId: string;
  projectId: string;
  conversionJobId: string;
  targetFilePath?: string;
  artifactFingerprint?: string;
}

@Injectable()
export class BuildValidationContextService {
  constructor(
    @Inject(CONVERSION_JOB_REPOSITORY) private readonly conversionJobs: ConversionJobRepository,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    @Optional() @Inject(SCREEN_REPOSITORY) private readonly screens?: ScreenRepository,
  ) {}

  async execute(input: BuildValidationContextInput): Promise<ValidationContext> {
    const conversion = await this.conversionJobs.findById(
      input.conversionJobId,
      input.organizationId,
    );
    if (!conversion || conversion.projectId !== input.projectId) {
      throw new NotFoundException({
        code: 'VALIDATION_CONVERSION_NOT_FOUND',
        message: 'Conversion job was not found for validation',
      });
    }
    if (input.artifactFingerprint && input.artifactFingerprint !== validationArtifactFingerprint(conversion)) {
      throw new BadRequestException({
        code: 'VALIDATION_ARTIFACT_OUTDATED',
        message: 'The code version changed. Start validation for the current version.',
      });
    }
    if (conversion.status !== ConversionJobStatus.COMPLETED) {
      throw new BadRequestException({
        code: 'VALIDATION_CONVERSION_NOT_READY',
        message: 'Conversion job must be completed before validation context can be built',
      });
    }
    if (!conversion.inputReference) {
      throw new BadRequestException({
        code: 'VALIDATION_SOURCE_NOT_AVAILABLE',
        message: 'Legacy source artifacts are not available for validation',
      });
    }
    if (!conversion.resultReference) {
      throw new BadRequestException({
        code: 'VALIDATION_RESULT_NOT_AVAILABLE',
        message: 'Generated conversion artifacts are not available for validation',
      });
    }

    let screenName: string | undefined = (conversion as { screenName?: string }).screenName;
    if (conversion.screenId && this.screens) {
      try {
        const screen = await this.screens.findById(conversion.screenId, input.organizationId);
        if (screen?.name) screenName = screen.name;
      } catch {
        // ignore
      }
    }

    const [rawSourceFiles, rawTargetFiles] = await Promise.all([
      this.storage.readFiles(conversion.inputReference),
      this.storage.readFiles(conversion.resultReference),
    ]);

    const decodedSourceFiles = rawSourceFiles
      .filter((file) => !this.isExcludedDataArtifact(file.relativePath))
      .map((file) => this.decode(file.relativePath, file.content));
    const decodedTargetFiles = rawTargetFiles
      .filter((file) => !this.isExcludedDataArtifact(file.relativePath))
      .map((file) => this.decode(file.relativePath, file.content));

    // Select only the relevant source/target files whenever a program/screen is targeted,
    // preferring the explicit targetFilePath from the editor when it matches a screen in the bundle.
    let filteredSourceFiles = decodedSourceFiles;
    let filteredTargetFiles = decodedTargetFiles;
    const requestedStem = this.resolveRequestedStem(
      input.targetFilePath,
      decodedSourceFiles,
      decodedTargetFiles,
    );
    const effectiveScreenName = requestedStem ?? screenName;

    if (effectiveScreenName) {
      const cleanScreenName = path.basename(effectiveScreenName).toLowerCase();
      const cleanBaseWithoutExt = cleanScreenName.replace(/\.[^/.]+$/, '');
      const primaryFile =
        decodedSourceFiles.find((f) => path.basename(f.path).toLowerCase() === cleanScreenName) ??
        decodedSourceFiles.find(
          (f) =>
            path.basename(f.path).toLowerCase().replace(/\.[^/.]+$/, '') === cleanBaseWithoutExt,
        );

      if (primaryFile) {
        const byCopybook = new Map<string, ValidationCodeFile[]>();
        for (const file of decodedSourceFiles) {
          const base = path.basename(file.path).toLowerCase();
          if (base.endsWith('.cpy')) {
            const name = base.slice(0, -4);
            byCopybook.set(name, [...(byCopybook.get(name) ?? []), file]);
          }
        }
        const relevantFiles = new Set([primaryFile]);
        const dependencies = [primaryFile];
        for (let index = 0; index < dependencies.length; index++) {
          const copies = dependencies[index].content.matchAll(/\bCOPY\s+['"]?([A-Za-z0-9_-]+)['"]?/gi);
          for (const copy of copies) {
            for (const dependency of byCopybook.get(copy[1].toLowerCase()) ?? []) {
              if (relevantFiles.has(dependency)) continue;
              relevantFiles.add(dependency);
              dependencies.push(dependency);
            }
          }
        }

        const relevant = decodedSourceFiles.filter((f) => {
          const base = path.basename(f.path).toLowerCase();
          return relevantFiles.has(f) || base === cleanScreenName;
        });

        filteredSourceFiles = relevant.length > 0 ? relevant : [primaryFile];
      } else {
        const matchingFiles = decodedSourceFiles.filter(
          (f) => path.basename(f.path).toLowerCase().startsWith(cleanBaseWithoutExt),
        );
        if (matchingFiles.length > 0) {
          filteredSourceFiles = matchingFiles;
        }
      }

      const normalizedTargetPath = input.targetFilePath?.replace(/\\/g, '/').toLowerCase();
      const matchingTargets = decodedTargetFiles.filter((f) => {
        const normPath = f.path.replace(/\\/g, '/').toLowerCase();
        if (normalizedTargetPath && (normPath === normalizedTargetPath || normPath.endsWith(`/${normalizedTargetPath}`))) {
          return true;
        }
        const base = path.basename(f.path).toLowerCase().replace(/\.[^/.]+$/, '');
        return (
          base === cleanBaseWithoutExt ||
          base.startsWith(`${cleanBaseWithoutExt}.`) ||
          base.endsWith(`_${cleanBaseWithoutExt}`) ||
          base.includes(cleanBaseWithoutExt)
        );
      });
      if (matchingTargets.length > 0) {
        filteredTargetFiles = matchingTargets;
      } else if (String(conversion.conversionType) === 'COBOL_TO_JAVA') {
        const nonScaffold = decodedTargetFiles.filter(
          (f) =>
            !/\/jp\/co\/alsm\/(?:common|helper|cics|config|logging)\//i.test(f.path.replace(/\\/g, '/')) &&
            !/BatchApplication\.java$/i.test(f.path),
        );
        if (nonScaffold.length > 0) {
          filteredTargetFiles = nonScaffold;
        }
      }
    }

    return {
      conversionJobId: conversion.id,
      organizationId: conversion.organizationId,
      projectId: conversion.projectId,
      screenId: conversion.screenId,
      screenName,
      conversionType: conversion.conversionType,
      sourceFiles: filteredSourceFiles,
      targetFiles: filteredTargetFiles,
      toolVersion: conversion.toolVersion,
    };
  }

  private resolveRequestedStem(
    targetFilePath: string | undefined,
    sourceFiles: ValidationCodeFile[],
    targetFiles: ValidationCodeFile[],
  ): string | undefined {
    if (!targetFilePath) return undefined;
    const baseWithoutExt = path
      .basename(targetFilePath.replace(/\\/g, '/'))
      .toLowerCase()
      .replace(/\.[^/.]+$/, '');
    if (
      !baseWithoutExt ||
      baseWithoutExt === 'bmsroutes' ||
      baseWithoutExt === 'routes' ||
      baseWithoutExt === 'router'
    ) {
      return undefined;
    }
    const hasMatchingTarget = targetFiles.some((f) => {
      const targetStem = path.basename(f.path).toLowerCase().replace(/\.[^/.]+$/, '');
      return targetStem === baseWithoutExt || targetStem.startsWith(`${baseWithoutExt}.`);
    });
    const matchingSource = sourceFiles.find((f) => {
      const sourceStem = path.basename(f.path).toLowerCase().replace(/\.[^/.]+$/, '');
      return sourceStem === baseWithoutExt || sourceStem.startsWith(`${baseWithoutExt}.`);
    });
    return hasMatchingTarget && matchingSource ? path.basename(matchingSource.path) : undefined;
  }

  private isExcludedDataArtifact(relativePath: string): boolean {
    const normalized = relativePath.replace(/\\/g, '/').toLowerCase();
    const base = path.basename(normalized);
    if (
      normalized.includes('data-migration/') ||
      normalized.startsWith('vsam-data/') ||
      base.startsWith('rejected') ||
      base === 'import-manifest.json'
    ) {
      return true;
    }
    return /\.(dat|csv|rdb|vsam|parquet|xlsx?|zip|jar|class|exe|dll|so)$/i.test(base);
  }

  private decode(filePath: string, content: Buffer): ValidationCodeFile {
    return { path: filePath, content: content.toString('utf8') };
  }
}
