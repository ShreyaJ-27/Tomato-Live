/** Every error the API returns on purpose. app.ts turns it into the one JSON error shape. */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const badRequest = (message: string, details = {}) =>
  new AppError(400, 'VALIDATION_ERROR', message, details);
export const unauthorized = (message = 'A valid bearer token is required') =>
  new AppError(401, 'UNAUTHORIZED', message);
export const forbidden = (message = 'You are not allowed to do this') =>
  new AppError(403, 'FORBIDDEN', message);
export const notFound = (what: string) =>
  new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (code: string, message: string, details = {}) =>
  new AppError(409, code, message, details);
