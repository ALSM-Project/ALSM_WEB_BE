import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { TEAM_REPOSITORY, TeamKind, TeamRepository } from '../domain/team.types';
import { TeamAccessService, teamId } from './team-access.service';
import {
  CONVERSION_JOB_REPOSITORY,
  ConversionJobRepository,
} from '../../conversions/domain/conversion-job.types';
import { PROJECT_REPOSITORY, ProjectRepository } from '../../projects/domain/project.types';
import { USER_REPOSITORY, UserRepository } from '../../users/domain/user.repository';
import { TEAM_UNIT_OF_WORK, TeamUnitOfWork } from './team-unit-of-work.port';
import { NotificationsService } from '../../notifications/notifications.service';

@Injectable()
export class AssignTeamJobService {
  constructor(
    private readonly access: TeamAccessService,
    @Inject(TEAM_REPOSITORY) private readonly teams: TeamRepository,
    @Inject(CONVERSION_JOB_REPOSITORY) private readonly jobs: ConversionJobRepository,
    @Inject(PROJECT_REPOSITORY) private readonly projects: ProjectRepository,
    @Inject(USER_REPOSITORY) private readonly users: UserRepository,
    @Inject(TEAM_UNIT_OF_WORK) private readonly atomic: TeamUnitOfWork,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}
  async execute(
    userId: string,
    organizationHeader: string | undefined,
    id: string,
    jobSelector: string,
    memberSelector: string,
    assignmentSelector: string,
  ) {
    const organization = await this.access.administer(userId, organizationHeader);
    const assignmentId = teamId(assignmentSelector);
    const team = await this.teams.findById(teamId(id), organization.id);
    if (!team || team.kind !== TeamKind.CONVERSION)
      throw new NotFoundException({
        code: 'TEAM_NOT_FOUND',
        message: 'Conversion Team is unavailable',
      });
    const jobId = teamId(jobSelector),
      memberId = teamId(memberSelector);
    const job = await this.jobs.findById(jobId, organization.id);
    const project = job ? await this.projects.findById(job.projectId, organization.id) : null;
    if (
      !job ||
      job.organizationId !== organization.id ||
      !project ||
      project.id !== job.projectId ||
      project.organizationId !== organization.id ||
      project.deletedAt ||
      !team.memberIds.includes(memberId) ||
      !organization.members.some((m) => m.userId === memberId) ||
      !team.projectAssignments.some(
        (p) => p.projectId === job.projectId && p.memberIds.includes(memberId),
      ) ||
      !(await this.users.findById(memberId))?.isActive
    ) {
      throw new BadRequestException({
        code: 'INVALID_TEAM_JOB_ASSIGNMENT',
        message:
          'A current team member, explicit project assignment and existing job in this organization are required',
      });
    }
    const assignment = await this.atomic.run(async (repositories) => {
      await repositories.audit.append({
        actorUserId: userId,
        organizationId: organization.id,
        action: 'TEAM_JOB_ASSIGNMENT_REQUESTED',
        resourceType: 'team',
        resourceId: team.id,
        metadata: { jobId, memberId, assignmentId },
      });
      const result = await repositories.assignments.assign({
        assignmentId,
        organizationId: organization.id,
        teamId: team.id,
        projectId: job.projectId,
        jobId,
        memberId,
        assignedBy: userId,
      });
      if (!result)
        throw new ConflictException({
          code: 'TEAM_JOB_ALREADY_ASSIGNED',
          message:
            'This job already has an active assignment; revoke it explicitly before reassignment',
        });
      await repositories.audit.append({
        actorUserId: userId,
        organizationId: organization.id,
        action: result.replayed ? 'TEAM_JOB_ASSIGNMENT_RECONCILED' : 'TEAM_JOB_ASSIGNED',
        resourceType: 'team_job_assignment',
        resourceId: result.id,
        metadata: { teamId: team.id, jobId, memberId },
      });
      return result;
    }, assignmentId);

    if (this.notifications && !assignment.replayed) {
      await this.notifications
        .createForUsers({
          recipientUserIds: [memberId],
          type: 'TEAM_JOB_ASSIGNED',
          category: 'TEAM_MANAGEMENT',
          organizationId: organization.id,
          actorId: userId,
          title: 'Conversion Job Assigned',
          message: `You were assigned a conversion job for project "${project.name}" in team "${team.name}".`,
          resourceType: 'CONVERSION_JOB',
          resourceId: jobId,
          actionUrl: '/queue',
          eventKey: `team-job-assigned-${assignment.id}`,
          metadata: { teamId: team.id, teamName: team.name, projectId: project.id, projectName: project.name },
        })
        .catch(() => {});
    }

    return assignment;
  }
}
