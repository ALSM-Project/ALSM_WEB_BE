import { BadRequestException } from '@nestjs/common';

export const PAYMENT_MODES = ['ONE_TIME', 'INSTALLMENT', 'MILESTONE'] as const;
export const PAYMENT_TRIGGERS = ['SIGNED', 'FIXED_DATE', 'RELATIVE_DATE', 'MILESTONE_ACCEPTED', 'FINAL_ACCEPTANCE'] as const;
export const RESTRICTABLE_ACTIONS = ['PROJECT_CREATE', 'SOURCE_UPLOAD', 'CONVERSION_START', 'BUILD_REQUEST', 'DELIVERABLE_RELEASE'] as const;
export enum PaymentStageStatus {
  Scheduled = 0,
  PendingCondition = 1,
  Due = 2,
  PartiallyPaid = 3,
  Paid = 4,
  Overdue = 5,
  Cancelled = 6,
}

export interface PaymentStage {
  sequence: number;
  name: string;
  description: string;
  amountVnd: number;
  basisPoints?: number;
  trigger: typeof PAYMENT_TRIGGERS[number];
  paymentDate?: string;
  days: number;
  milestone?: number;
}

export interface ContractPaymentSchedule {
  version: number;
  mode: typeof PAYMENT_MODES[number];
  currency: 'VND';
  totalVnd: number;
  activationStages: number[];
  deliveryStages: number[];
  graceDays: number;
  reminderDays: number[];
  restrictedActions: typeof RESTRICTABLE_ACTIONS[number][];
  stages: PaymentStage[];
}

const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
export const DAY_MS = 86_400_000;

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new BadRequestException({ code: 'INVALID_PAYMENT_SCHEDULE', message });
}

export function isVnd(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function dateOnly(value: unknown): value is string {
  if (typeof value !== 'string' || !dayPattern.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

export function roundPercentVnd(base: number, percent: number): number {
  const parts = String(percent).match(/^(\d{1,3})(?:\.(\d{1,2}))?$/);
  check(Number.isSafeInteger(base) && base >= 0 && parts && percent <= 100, 'VND totals and percentages must have supported precision.');
  const bps = BigInt(parts[1]) * 100n + BigInt((parts[2] ?? '').padEnd(2, '0'));
  return Number((BigInt(base) * bps + 5000n) / 10000n);
}

export function buildPaymentSchedule(
  input: unknown,
  totalVnd: number,
  currency: string,
  effectiveDate: string,
  endDate: string,
  milestoneCount: number,
  version = 1,
): ContractPaymentSchedule {
  check(input && typeof input === 'object' && !Array.isArray(input), 'Payment terms are required.');
  const draft = input as Record<string, unknown>;
  check(currency === 'VND' && isVnd(totalVnd), 'Payment schedules require a positive whole-VND contract total.');
  check(dateOnly(effectiveDate) && dateOnly(endDate) && effectiveDate <= endDate, 'Contract dates are invalid.');
  check(PAYMENT_MODES.includes(draft.mode as ContractPaymentSchedule['mode']), 'Invalid payment mode.');
  const mode = draft.mode as ContractPaymentSchedule['mode'];
  check(Array.isArray(draft.stages) && draft.stages.length > 0 && draft.stages.length <= 100, 'Enter between 1 and 100 payment stages.');
  check(mode === 'ONE_TIME' ? draft.stages.length === 1 : draft.stages.length > 1, 'Stage count does not match the payment mode.');
  const byPercent = draft.stages.every(item => item && typeof item === 'object' && item.basisPoints !== undefined);
  let allocation = 0n;
  let allocatedBps = 0;
  const stages = draft.stages.map((row, index): PaymentStage => {
    check(row && typeof row === 'object' && !Array.isArray(row), 'Invalid stage.');
    const sequence = index + 1;
    check(row.sequence === undefined || row.sequence === sequence, 'Stages must use consecutive unique sequence numbers.');
    check(typeof row.name === 'string' && row.name.trim().length > 0 && row.name.length <= 120, 'A stage name is required.');
    check(row.description === undefined || (typeof row.description === 'string' && row.description.length <= 500), 'Stage description is too long.');
    check(PAYMENT_TRIGGERS.includes(row.trigger), 'Choose a valid payment condition.');
    check(integer(row.days ?? 0, 0, 3650), 'Payment terms must use whole days.');
    if (row.trigger === 'FIXED_DATE') {
      check(dateOnly(row.paymentDate) && row.paymentDate >= effectiveDate && row.paymentDate <= endDate, 'Fixed due date must be within the contract term.');
      check(!row.days, 'A fixed due date cannot also have a relative delay.');
    } else {
      check(row.paymentDate === undefined, 'Only fixed-date stages accept a calendar date.');
    }
    if (row.trigger === 'MILESTONE_ACCEPTED' || row.trigger === 'FINAL_ACCEPTANCE') {
      check(integer(row.milestone, 1, milestoneCount), 'Select a milestone that belongs to this contract.');
      if (row.trigger === 'FINAL_ACCEPTANCE') check(row.milestone === milestoneCount, 'Final acceptance must refer to the final milestone.');
    } else {
      check(row.milestone === undefined, 'Only acceptance stages may reference milestones.');
    }
    let amountVnd: number;
    if (byPercent) {
      check(integer(row.basisPoints, 1, 10000), 'Percentage must be between 0.01 and 100.');
      allocatedBps += row.basisPoints;
      check(allocatedBps <= 10000, 'Stage percentages exceed 100%.');
      const cumulative = BigInt(totalVnd) * BigInt(allocatedBps) / 10000n;
      amountVnd = Number(cumulative - allocation);
    } else {
      check(row.basisPoints === undefined && isVnd(row.amountVnd), 'Use either positive whole-VND amounts or percentages for all stages.');
      amountVnd = row.amountVnd;
    }
    check(isVnd(amountVnd), 'Each stage must allocate at least one VND.');
    allocation += BigInt(amountVnd);
    return {
      sequence, name: row.name.trim(), description: row.description?.trim() ?? '',
      amountVnd, ...(byPercent ? { basisPoints: row.basisPoints } : {}),
      trigger: row.trigger, days: row.days ?? 0,
      ...(row.paymentDate ? { paymentDate: row.paymentDate } : {}),
      ...(row.milestone ? { milestone: row.milestone } : {}),
    };
  });
  check(allocation === BigInt(totalVnd) && (!byPercent || allocatedBps === 10000), 'Allocated amounts must equal the contract total.');
  check(stages[0].trigger === 'SIGNED', 'The initial stage must become payable at signature.');
  check(mode !== 'MILESTONE' || stages.some(stage => stage.milestone), 'A milestone-based schedule needs an acceptance stage.');
  const selection = (items: unknown): number[] => {
    check(Array.isArray(items) && items.every(item => integer(item, 1, stages.length)) && new Set(items).size === items.length, 'Invalid payment stage selection.');
    return items;
  };
  const activationStages = selection(draft.activationStages ?? [1]);
  check(activationStages.length > 0 && activationStages.every(number => !stages[number - 1].milestone), 'Activation requires a payment stage independent of milestone acceptance.');
  const deliveryStages = selection(draft.deliveryStages ?? []);
  const graceDays = draft.graceDays ?? 0;
  const reminderDays = draft.reminderDays ?? [];
  const restrictedActions = draft.restrictedActions ?? [];
  check(integer(graceDays, 0, 3650), 'Grace period must use whole days.');
  check(Array.isArray(reminderDays) && reminderDays.every(day => integer(day, 0, 365)) && new Set(reminderDays).size === reminderDays.length, 'Invalid reminder days.');
  check(Array.isArray(restrictedActions) && restrictedActions.every(action => RESTRICTABLE_ACTIONS.includes(action)) && new Set(restrictedActions).size === restrictedActions.length, 'Invalid restriction policy.');
  return { version, mode, currency, totalVnd, stages, activationStages, deliveryStages, graceDays, reminderDays, restrictedActions };
}

export function stageTiming(stage: PaymentStage, signedAt: Date, acceptedAt?: Date) {
  if (stage.trigger === 'FIXED_DATE') {
    const activation = new Date(`${stage.paymentDate}T00:00:00+07:00`);
    return { activation, dueAt: new Date(activation.valueOf() + DAY_MS - 1) };
  }
  const anchor = stage.milestone ? acceptedAt : signedAt;
  if (!anchor) return undefined;
  const deadline = new Date(anchor.valueOf() + stage.days * DAY_MS);
  return { activation: stage.trigger === 'RELATIVE_DATE' ? deadline : anchor, dueAt: deadline };
}

export function paymentScheduleDocument(terms?: ContractPaymentSchedule) {
  if (!terms) return undefined;
  const headings = ['Stage', 'Description', 'Percentage', 'Amount', 'Payment condition', 'Due date'];
  const rows = terms.stages.map(stage => [
    `${stage.sequence}. ${stage.name}`,
    stage.description,
    stage.basisPoints === undefined ? '—' : `${(stage.basisPoints / 100).toFixed(2)}%`,
    `${stage.amountVnd.toLocaleString('vi-VN')} VND`,
    stage.milestone ? `${stage.trigger === 'FINAL_ACCEPTANCE' ? 'Final acceptance' : 'Acceptance'} · milestone ${stage.milestone}` :
      stage.trigger === 'FIXED_DATE' ? 'Agreed calendar date' : 'Contract signed',
    stage.paymentDate ?? `${stage.days} day(s) after ${stage.milestone ? 'acceptance' : 'signature'}`,
  ]);
  const paragraphs = [
    `${terms.mode.replaceAll('_', ' ')} · ${terms.totalVnd.toLocaleString('vi-VN')} VND · Schedule v${terms.version}`,
    `Service activation after confirmed full payment of stages ${terms.activationStages.join(', ')} and the agreed effective date.`,
    `Grace period: ${terms.graceDays} day(s). After grace, the following new actions are restricted: ${terms.restrictedActions.join(', ') || 'none'}.`,
    `New deliverable payment clearance: ${terms.deliveryStages.length ? 'stages ' + terms.deliveryStages.join(', ') : 'no payment stage prerequisite'}.`,
  ];
  return { headings, rows, paragraphs };
}
