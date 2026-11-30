import { ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';

export interface ResolvedPdfFonts {
  regular: string;
  bold: string;
  italic: string;
}

async function firstReadablePath(candidates: Array<string | undefined>): Promise<string> {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      await access(candidate, constants.R_OK);
      return candidate;
    } catch {
      // Try next candidate
    }
  }
  return '';
}

export async function resolveUnicodePdfFonts(config?: ConfigService): Promise<ResolvedPdfFonts> {
  const configuredRegular = config?.get<string>('CONTRACT_PDF_FONT_PATH')?.trim();
  const configuredBold = config?.get<string>('CONTRACT_PDF_FONT_BOLD_PATH')?.trim();
  const configuredItalic = config?.get<string>('CONTRACT_PDF_FONT_ITALIC_PATH')?.trim();

  const regular = await firstReadablePath([
    configuredRegular,
    resolve('fonts/times.ttf'),
    resolve('ALSM_WEB_BE/fonts/times.ttf'),
    'C:\\Windows\\Fonts\\times.ttf',
    'C:\\Windows\\Fonts\\arial.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSerif-Regular.ttf',
    '/usr/share/fonts/truetype/liberation2/LiberationSerif-Regular.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  ]);

  if (!regular) {
    throw new ServiceUnavailableException({
      code: 'CONTRACT_PDF_FONT_UNAVAILABLE',
      message: 'Vietnamese Unicode TrueType font is not available on the server.',
    });
  }

  const bold = await firstReadablePath([
    configuredBold,
    resolve('fonts/timesbd.ttf'),
    resolve('ALSM_WEB_BE/fonts/timesbd.ttf'),
    'C:\\Windows\\Fonts\\timesbd.ttf',
    'C:\\Windows\\Fonts\\arialbd.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSerif-Bold.ttf',
    '/usr/share/fonts/truetype/liberation2/LiberationSerif-Bold.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  ]);

  const italic = await firstReadablePath([
    configuredItalic,
    resolve('fonts/timesi.ttf'),
    resolve('ALSM_WEB_BE/fonts/timesi.ttf'),
    'C:\\Windows\\Fonts\\timesi.ttf',
    'C:\\Windows\\Fonts\\ariali.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSerif-Italic.ttf',
    '/usr/share/fonts/truetype/liberation2/LiberationSerif-Italic.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSerif-Italic.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Oblique.ttf',
  ]);

  return {
    regular,
    bold: bold || regular,
    italic: italic || regular,
  };
}
