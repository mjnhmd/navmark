/**
 * Structured domain error hierarchy mapped to deterministic HTTP status codes and CLI exit codes.
 */

export class AppError extends Error {
  readonly code: string;
  readonly status: number = 400;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'AppError';
    this.code = code;
  }
}

export class ValidationError extends AppError {
  override readonly status = 400;

  constructor(message: string) {
    super('validation_error', message);
    this.name = 'ValidationError';
  }
}

export class NotFoundError extends AppError {
  override readonly status = 404;

  constructor(message: string) {
    super('not_found', message);
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends AppError {
  override readonly status = 409;
  readonly currentVersion: number;
  readonly conflictFields: string[];

  constructor(message: string, currentVersion: number, conflictFields: string[] = []) {
    super('version_conflict', message);
    this.name = 'ConflictError';
    this.currentVersion = currentVersion;
    this.conflictFields = conflictFields;
  }
}

export class IdempotencyMismatchError extends AppError {
  override readonly status = 422;

  constructor(message: string) {
    super('idempotency_mismatch', message);
    this.name = 'IdempotencyMismatchError';
  }
}
