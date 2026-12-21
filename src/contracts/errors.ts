/** UMCM V2.0 R2.1 §10.1 错误码。HTTP 状态与 retryable 由本表唯一决定。 */
export type ErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_HASH'
  | 'UNAUTHORIZED'
  | 'NOT_FOUND'
  | 'ATTACHMENT_MISSING'
  | 'ATTACHMENT_QUOTA'
  | 'OPERATION_CONFLICT'
  | 'CHECKPOINT_CONFLICT'
  | 'TASK_CONFLICT'
  | 'PLAN_STALE'
  | 'PLAN_EXPIRED'
  | 'USAGE_CONFLICT'
  | 'PAYLOAD_TOO_LARGE'
  | 'BUDGET_EXHAUSTED'
  | 'QUEUE_BUSY'
  | 'STORE_UNAVAILABLE'
  | 'CORE_NOT_READY'
  | 'CAPABILITY_UNSUPPORTED'
  | 'STORAGE_FULL'
  | 'ARCHIVE_CORRUPT'
  | 'API_VERSION_UNSUPPORTED'
  | 'LOCK_HELD'
  | 'EPOCH_MISMATCH'
  | 'INTERNAL';

const TABLE: Record<ErrorCode, { status: number; retryable: boolean }> = {
  INVALID_INPUT: { status: 400, retryable: false },
  INVALID_HASH: { status: 400, retryable: false },
  UNAUTHORIZED: { status: 401, retryable: false },
  NOT_FOUND: { status: 404, retryable: false },
  ATTACHMENT_MISSING: { status: 404, retryable: false },
  ATTACHMENT_QUOTA: { status: 507, retryable: false },
  OPERATION_CONFLICT: { status: 409, retryable: false },
  CHECKPOINT_CONFLICT: { status: 409, retryable: false },
  TASK_CONFLICT: { status: 409, retryable: false },
  PLAN_STALE: { status: 409, retryable: false },
  PLAN_EXPIRED: { status: 409, retryable: false },
  USAGE_CONFLICT: { status: 409, retryable: false },
  PAYLOAD_TOO_LARGE: { status: 413, retryable: false },
  BUDGET_EXHAUSTED: { status: 429, retryable: true },
  QUEUE_BUSY: { status: 429, retryable: true },
  STORE_UNAVAILABLE: { status: 503, retryable: true },
  CORE_NOT_READY: { status: 503, retryable: true },
  CAPABILITY_UNSUPPORTED: { status: 501, retryable: false },
  STORAGE_FULL: { status: 507, retryable: false },
  ARCHIVE_CORRUPT: { status: 500, retryable: false },
  API_VERSION_UNSUPPORTED: { status: 426, retryable: false },
  LOCK_HELD: { status: 409, retryable: false },
  /** A04：请求携带的数据库恢复代次与当前有效代次不一致（或缺失）；重新对账后可重试。 */
  EPOCH_MISMATCH: { status: 409, retryable: true },
  INTERNAL: { status: 500, retryable: false },
};

export class UmcmError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly retryable: boolean;
  /** 仅用于内部日志的短诊断码，不含用户正文或凭据。 */
  readonly detail?: string;

  constructor(code: ErrorCode, message: string, detail?: string) {
    super(message);
    this.name = 'UmcmError';
    this.code = code;
    this.status = TABLE[code].status;
    this.retryable = TABLE[code].retryable;
    this.detail = detail;
  }
}

export function invalid(message: string, detail?: string): UmcmError {
  return new UmcmError('INVALID_INPUT', message, detail);
}
