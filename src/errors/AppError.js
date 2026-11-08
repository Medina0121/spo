export default class AppError extends Error {
  constructor(message, code = "APP_ERROR") {
    super(message);
    this.name = "AppError";
    this.code = code;
    Error.captureStackTrace?.(this, this.constructor);
  }
}