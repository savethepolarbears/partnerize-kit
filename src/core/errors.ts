export type ErrorCategory = "USAGE" | "PRECONDITION" | "AUTH" | "TRANSIENT" | "GENERAL";

export const EXIT_CODE_BY_CATEGORY: Record<ErrorCategory, number> = {
  GENERAL: 1,
  USAGE: 2,
  PRECONDITION: 3,
  AUTH: 4,
  TRANSIENT: 5,
};

export class PartnerizeError extends Error {
  readonly category: ErrorCategory;
  readonly code: string;
  readonly retryable: boolean;
  readonly hint?: string;

  constructor(
    message: string,
    options: {
      category?: ErrorCategory;
      code?: string;
      retryable?: boolean;
      hint?: string;
      cause?: unknown;
    } = {}
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "PartnerizeError";
    this.category = options.category ?? "GENERAL";
    this.code = options.code ?? this.category;
    this.retryable = options.retryable ?? this.category === "TRANSIENT";
    this.hint = options.hint;
  }

  get exitCode(): number {
    return EXIT_CODE_BY_CATEGORY[this.category];
  }
}

export class PartnerizeApiError extends PartnerizeError {
  readonly status: number;
  readonly apiErrorCodes: string[];

  constructor(
    message: string,
    options: {
      status: number;
      apiErrorCodes?: string[];
      hint?: string;
      cause?: unknown;
    }
  ) {
    const category: ErrorCategory =
      options.status === 401 || options.status === 403
        ? "AUTH"
        : options.status === 404 || options.status === 409
          ? "PRECONDITION"
          : options.status === 400 || options.status === 422
            ? "USAGE"
            : options.status === 429 || options.status >= 500
              ? "TRANSIENT"
              : "GENERAL";

    super(message, {
      category,
      code: `HTTP_${options.status}`,
      retryable: options.status === 429 || options.status >= 500,
      hint: options.hint,
      cause: options.cause,
    });
    this.name = "PartnerizeApiError";
    this.status = options.status;
    this.apiErrorCodes = options.apiErrorCodes ?? [];
  }
}

export function toStructuredError(err: unknown): {
  exitCode: number;
  payload: {
    error: {
      code: string;
      category: ErrorCategory;
      message: string;
      retryable: boolean;
      hint?: string;
      status?: number;
    };
  };
} {
  if (err instanceof PartnerizeApiError) {
    return {
      exitCode: err.exitCode,
      payload: {
        error: {
          code: err.code,
          category: err.category,
          message: err.message,
          retryable: err.retryable,
          ...(err.hint ? { hint: err.hint } : {}),
          status: err.status,
        },
      },
    };
  }
  if (err instanceof PartnerizeError) {
    return {
      exitCode: err.exitCode,
      payload: {
        error: {
          code: err.code,
          category: err.category,
          message: err.message,
          retryable: err.retryable,
          ...(err.hint ? { hint: err.hint } : {}),
        },
      },
    };
  }
  if (err instanceof Error && (err.name === "ZodError" || err.name === "TypeError")) {
    return {
      exitCode: EXIT_CODE_BY_CATEGORY.USAGE,
      payload: {
        error: {
          code: err.name.toUpperCase(),
          category: "USAGE",
          message: err.message,
          retryable: false,
        },
      },
    };
  }
  return {
    exitCode: EXIT_CODE_BY_CATEGORY.GENERAL,
    payload: {
      error: {
        code: "INTERNAL_ERROR",
        category: "GENERAL",
        message: err instanceof Error ? err.message : String(err),
        retryable: false,
      },
    },
  };
}
