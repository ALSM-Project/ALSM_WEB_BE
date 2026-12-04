import { Inject, Injectable } from '@nestjs/common';
import { MEETING_REPOSITORY, MeetingRecord, MeetingRepository, MeetingStatus } from '../domain/meeting.types';
import { KeysetPaginationMeta } from '../../../shared/pagination/keyset-pagination';

@Injectable()
export class ListMeetingsService {
  constructor(@Inject(MEETING_REPOSITORY) private readonly meetings: MeetingRepository) {}

  async execute(params?: {
    status?: MeetingStatus;
    cursor?: string;
    limit?: number;
  }): Promise<{ items: MeetingRecord[]; pagination: KeysetPaginationMeta; limit: number }> {
    return this.meetings.list(params);
  }
}
