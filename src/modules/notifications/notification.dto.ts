import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Matches, Max, Min } from 'class-validator';

export const NOTIFICATION_CATEGORIES = [
  'ORGANIZATION',
  'TEAM_MANAGEMENT',
  'PROJECT',
  'MODERNIZATION',
  'DOWNLOAD',
  'CONTRACT_BILLING',
  'SYSTEM',
] as const;

export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

const OBJECT_ID_REGEX = /^[a-f0-9]{24}$/i;

const SENSITIVE_KEY_PATTERN =
  /(password|secret|token|signature|private.?key|api.?key|credential|otp|salt|hash|cookie|authorization|cvv|pin)/i;

export function inferNotificationCategory(
  type?: string,
  resourceType?: string,
): NotificationCategory {
  const combined = `${type || ''} ${resourceType || ''}`.toUpperCase();

  if (
    combined.includes('DOWNLOAD') ||
    combined.includes('DELIVERABLE') ||
    combined.includes('EXPORT_PACKAGE') ||
    combined.includes('BUNDLE')
  ) {
    return 'DOWNLOAD';
  }

  if (
    combined.includes('CONTRACT') ||
    combined.includes('INVOICE') ||
    combined.includes('PAYMENT') ||
    combined.includes('QUOTE') ||
    combined.includes('SUBSCRIPTION') ||
    combined.includes('BILLING')
  ) {
    return 'CONTRACT_BILLING';
  }

  if (
    combined.includes('CONVERSION') ||
    combined.includes('VALIDATION') ||
    combined.includes('FINDING') ||
    combined.includes('SCREEN') ||
    combined.includes('MODERNIZATION') ||
    combined.includes('MIGRATION')
  ) {
    return 'MODERNIZATION';
  }

  if (
    combined.includes('PROJECT') ||
    combined.includes('RESOURCE_TRANSFER')
  ) {
    return 'PROJECT';
  }

  if (
    combined.includes('TEAM') ||
    combined.includes('TEMPORARY_ROLE') ||
    combined.includes('USER_ROLES') ||
    combined.includes('OFFBOARDING') ||
    combined.includes('ROLE_')
  ) {
    return 'TEAM_MANAGEMENT';
  }

  if (
    combined.includes('ORG_') ||
    combined.includes('ORGANIZATION') ||
    combined.includes('INVITATION') ||
    combined.includes('MEETING')
  ) {
    return 'ORGANIZATION';
  }

  return 'SYSTEM';
}

export function sanitizeNotificationMetadata(
  metadata?: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> | undefined {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) || depth > 3) {
    return undefined;
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (!key || SENSITIVE_KEY_PATTERN.test(key)) continue;
    if (value === undefined || value === null) continue;

    if (typeof value === 'string') {
      sanitized[key] = value.slice(0, 300);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      sanitized[key] = value;
    } else if (value instanceof Date) {
      sanitized[key] = value.toISOString();
    } else if (Array.isArray(value)) {
      sanitized[key] = value
        .slice(0, 20)
        .filter((item) => ['string', 'number', 'boolean'].includes(typeof item))
        .map((item) => (typeof item === 'string' ? item.slice(0, 120) : item));
    } else if (typeof value === 'object') {
      const nested = sanitizeNotificationMetadata(
        value as Record<string, unknown>,
        depth + 1,
      );
      if (nested && Object.keys(nested).length > 0) {
        sanitized[key] = nested;
      }
    }
  }

  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

export class ListNotificationsQueryDto {
  @ApiPropertyOptional({ default: 20, minimum: 1, maximum: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number = 20;

  @ApiPropertyOptional({ description: 'Keyset cursor (_id of the last item from the previous page)' })
  @IsOptional()
  @Matches(OBJECT_ID_REGEX, { message: 'Invalid notification cursor format.' })
  cursor?: string;

  @ApiPropertyOptional({ description: 'Alias of cursor for keyset pagination compatibility' })
  @IsOptional()
  @Matches(OBJECT_ID_REGEX, { message: 'Invalid notification cursor format.' })
  afterId?: string;

  @ApiPropertyOptional({ enum: ['true', 'false'] })
  @IsOptional()
  @IsIn(['true', 'false'])
  isRead?: 'true' | 'false';

  @ApiPropertyOptional({ enum: NOTIFICATION_CATEGORIES })
  @IsOptional()
  @IsIn(NOTIFICATION_CATEGORIES)
  category?: NotificationCategory;

  @ApiPropertyOptional({ description: 'Scope results to a specific organization ID' })
  @IsOptional()
  @Matches(OBJECT_ID_REGEX, { message: 'Invalid organizationId format.' })
  organizationId?: string;
}

export class NotificationScopeQueryDto {
  @ApiPropertyOptional({ enum: NOTIFICATION_CATEGORIES })
  @IsOptional()
  @IsIn(NOTIFICATION_CATEGORIES)
  category?: NotificationCategory;

  @ApiPropertyOptional({ description: 'Scope unread count to a specific organization ID' })
  @IsOptional()
  @Matches(OBJECT_ID_REGEX, { message: 'Invalid organizationId format.' })
  organizationId?: string;
}

export class MarkAllNotificationsReadDto {
  @ApiPropertyOptional({ enum: NOTIFICATION_CATEGORIES })
  @IsOptional()
  @IsIn(NOTIFICATION_CATEGORIES)
  category?: NotificationCategory;

  @ApiPropertyOptional({ description: 'Only mark notifications in this organization as read' })
  @IsOptional()
  @Matches(OBJECT_ID_REGEX, { message: 'Invalid organizationId format.' })
  organizationId?: string;
}

export class NotificationDto {
  @ApiProperty() id!: string;
  @ApiProperty() recipientId!: string;
  @ApiPropertyOptional() organizationId?: string;
  @ApiProperty() type!: string;
  @ApiProperty({ enum: NOTIFICATION_CATEGORIES }) category!: NotificationCategory;
  @ApiProperty() title!: string;
  @ApiProperty() message!: string;
  @ApiProperty() isRead!: boolean;
  @ApiPropertyOptional() readAt?: Date | null;
  @ApiPropertyOptional() actorId?: string;
  @ApiPropertyOptional() resourceType?: string;
  @ApiPropertyOptional() resourceId?: string;
  @ApiPropertyOptional() actionUrl?: string;
  @ApiPropertyOptional() link?: string;
  @ApiPropertyOptional({ type: Object }) metadata?: Record<string, unknown>;
  @ApiProperty() createdAt!: Date;
  @ApiProperty() updatedAt!: Date;
}
