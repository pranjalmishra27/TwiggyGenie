export type ErrorCode =
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "NOT_FOUND"
  | "CONFLICT"
  | "RESTAURANT_CLOSED"
  | "DIET_VIOLATION"
  | "ALLERGEN_VIOLATION"
  | "BUDGET_EXCEEDED"
  | "DIFFERENT_RESTAURANT"
  | "CART_EMPTY"
  | "QUANTITY_LIMIT"
  | "CONFIRMATION_REQUIRED"
  | "CONFIRMATION_INVALID"
  | "CONFIRMATION_EXPIRED"
  | "CONFIRMATION_USED"
  | "CART_CHANGED"
  | "HIGH_VALUE_ACK_REQUIRED"
  | "OVER_BUDGET_ACK_REQUIRED"
  | "CANNOT_CANCEL";

const HTTP: Partial<Record<ErrorCode, number>> = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  NOT_FOUND: 404,
  CONFLICT: 409,
};

export class TwiggyError extends Error {
  constructor(
    public code: ErrorCode,
    message: string,
    public details: Record<string, unknown> = {},
  ) {
    super(message);
  }
  get status(): number {
    return HTTP[this.code] ?? 422;
  }
  toJSON() {
    return { error: { code: this.code, message: this.message, ...this.details } };
  }
}

export const fail = (code: ErrorCode, message: string, details?: Record<string, unknown>): never => {
  throw new TwiggyError(code, message, details);
};
