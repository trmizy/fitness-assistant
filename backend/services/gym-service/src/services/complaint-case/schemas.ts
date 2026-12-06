import { z } from 'zod';
import { CASE_CLASSES, CASE_STATUSES } from './rules';

/**
 * Body request của các endpoint case khiếu nại. Mọi schema đều `.strict()`: trường không ai khai báo (`outcome`,
 * `amount`, `userId`, `reason`) bị từ chối thay vì bỏ qua, để client không tin mình đã đặt thứ mà server tự tính hoặc
 * lấy từ token.
 */
const text = (max: number) => z.string().trim().min(1).max(max);
const uuid = z.string().uuid();

export const openCaseBody = z
  .object({
    caseClass: z.enum(CASE_CLASSES as [string, ...string[]]),
    /** Chỉ MEM_*. Server kiểm nó thuộc người báo cáo của khiếu nại và thuộc gym của khiếu nại. */
    membershipId: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

export const assignBody = z.object({ investigatorId: z.string().trim().min(1).max(64).optional() }).strict();

export const transitionBody = z
  .object({ to: z.enum(['COLLECTING', 'AWAITING_PARTIES', 'ASSESSING', 'REJECTED_INTAKE']), reason: text(2000).optional() })
  .strict();

export const requestMoreBody = z
  .object({
    to: z.enum(['COLLECTING', 'AWAITING_PARTIES']).default('AWAITING_PARTIES'),
    note: text(2000),
    /** A1: ai được hỏi (và nhận đồng hồ phản hồi từ thông báo đã giao). Gym chỉ được hỏi bằng chứng / giải trình (C10). */
    parties: z.array(z.enum(['MEMBER', 'GYM'])).min(1).max(2).default(['MEMBER']),
  })
  .strict();

export const appealBody = z.object({ reason: text(4000) }).strict();
export const assignReviewerBody = z.object({ reviewerId: z.string().trim().min(1).max(64).optional() }).strict();

export const claimBody = z.object({ claimantRole: z.enum(['MEMBER', 'ADMIN_ON_BEHALF']), text: text(4000) }).strict();

export const assessmentBody = z
  .object({
    claimId: uuid,
    directEvidenceIds: z.array(uuid).max(100).default([]),
    indirectEvidenceIds: z.array(uuid).max(100).default([]),
    rebuttalEvidenceIds: z.array(uuid).max(100).default([]),
    relevanceNote: text(4000),
    verifiabilityNote: text(4000),
    consistencyNote: text(4000),
    result: z.enum(['ESTABLISHED', 'NOT_ESTABLISHED', 'REFUTED']),
    reasoning: text(8000),
  })
  .strict();

export const findingBody = z.object({ finding: z.enum(['ESTABLISHED', 'NOT_ESTABLISHED']), reasoning: text(8000) }).strict();

/** Không outcome, không số tiền, không lý do: outcome được tính từ (loại, finding) và số tiền bởi báo giá hoàn tiền có sẵn. */
export const proposalBody = z.object({ note: text(2000).optional(), appealResult: z.enum(['UPHOLD', 'OVERTURN_MEMBER', 'OVERTURN_GYM']).optional() }).strict();

export const decisionBody = z
  .object({
    result: z.enum(['APPROVED', 'REJECTED']),
    reason: text(4000),
    conflictOfInterestDeclaredNone: z.boolean(),
    evidenceChangeAcknowledged: z.boolean().default(false),
  })
  .strict();

export const ackBody = z.object({ note: text(2000) }).strict();

export const shareBody = z
  .object({ evidenceId: uuid.optional(), statementId: uuid.optional(), reason: text(2000), sharedWith: z.enum(['MEMBER', 'GYM']).default('MEMBER') })
  .strict()
  .refine((b) => (b.evidenceId ? 1 : 0) + (b.statementId ? 1 : 0) === 1, { message: 'Chỉ chọn đúng một mục để chia sẻ (bằng chứng hoặc lời khai)' });

export const statementBody = z.object({ text: text(5000), supplementReason: text(2000).optional() }).strict();

/** Chỉ metadata EXTERNAL_DOCUMENT: lớp này không lưu tệp nào. sha256 là lời khai của bên đó (một khẳng định, không phải xác minh). */
export const evidenceBody = z
  .object({
    description: text(2000),
    sha256: z.string().regex(/^[0-9a-fA-F]{64}$/, 'sha256 phải gồm 64 ký tự thập lục phân'),
    title: text(200).optional(),
    fileName: text(255).optional(),
  })
  .strict();

export const replaceProposeBody = z.object({ reason: text(4000) }).strict();
export const replaceApproveBody = z.object({ reason: text(4000), conflictOfInterestDeclaredNone: z.boolean() }).strict();
export const replaceRejectBody = z.object({ reason: text(4000) }).strict();

export const executeBody = z.object({ decisionId: uuid.optional() }).strict();
export const emptyBody = z.object({}).strict();

export const listQuery = z
  .object({
    status: z.enum(CASE_STATUSES as unknown as [string, ...string[]]).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).max(100000).default(0),
  })
  .strict();

/** F7: các route khiếu nại cũ kiểm enum của chúng ở đây (400, không bao giờ là 500 từ Prisma). */
export const COMPLAINT_STATUSES = ['OPEN', 'IN_PROGRESS', 'RESOLVED'] as const;
export const COMPLAINT_SOURCES = ['SELF_DETECTED', 'MEMBER_REPORT', 'PT_REPORT', 'PARTNER_DISCLOSED'] as const;
export const COMPLAINT_ISSUE_TYPES = ['CLEANLINESS', 'STAFF_BEHAVIOR', 'EQUIPMENT_CONDITION', 'FALSE_ADVERTISING', 'BILLING', 'SAFETY', 'OTHER'] as const;
