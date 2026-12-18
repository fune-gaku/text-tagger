// What a failure records about an exception: its class, if the class is a known one, else "Error".
// An error's message may quote the text or the answer, and its name and class name are chosen by
// whoever threw it, so only names from this list are kept.

const KNOWN = new Set([
  // The OpenAI and Anthropic SDKs' errors. The OpenAI SDK's do not set name, so the class name is read.
  "OpenAIError",
  "AnthropicError",
  "APIError",
  "APIUserAbortError",
  "APIConnectionError",
  "APIConnectionTimeoutError",
  "BadRequestError",
  "AuthenticationError",
  "PermissionDeniedError",
  "NotFoundError",
  "ConflictError",
  "UnprocessableEntityError",
  "RateLimitError",
  "InternalServerError",
  "LengthFinishReasonError",
  "ContentFilterFinishReasonError",
  // JavaScript's own, and the ones fetch and timers throw.
  "SyntaxError",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "AbortError",
  "TimeoutError",
]);

/** Whether name is one errorKind can give: a known class name, or "Error". */
export function isErrorKind(name: string): boolean {
  return name === "Error" || KNOWN.has(name);
}

/**
 * A request the API refused for a reason that holds for the whole run, not for one row, as the
 * openai SDK throws it: HTTP 401, 403 and 404 (the key, its permissions, the model), and the HTTP 429
 * that says the credits or a spend or usage limit ran out (QUOTA_CODES).
 */
export type Refusal = "AuthenticationError" | "PermissionDeniedError" | "NotFoundError" | "RateLimitError";

/** The HTTP status of each refusal. */
export const REFUSAL_STATUS: Readonly<Record<Refusal, number>> = Object.freeze({
  AuthenticationError: 401,
  PermissionDeniedError: 403,
  NotFoundError: 404,
  RateLimitError: 429,
});

const REFUSALS: readonly Refusal[] = [
  "AuthenticationError",
  "PermissionDeniedError",
  "NotFoundError",
  "RateLimitError",
];

/**
 * The codes of a 429 that sending again cannot get past: OpenAI's billing codes (credits, and the
 * spend and usage limits), and insufficient_quota, the type those come with. A 429 with another code
 * or none, such as a rate limit that time clears (rate_limit_exceeded, slow_down), is not a refusal:
 * it stays a failure of its row. The type is not read: OpenAI's documents tell the cause by the code.
 */
const QUOTA_CODES: ReadonlySet<string> = new Set([
  "credit_balance_exhausted",
  "project_spend_limit_exceeded",
  "organization_spend_limit_exceeded",
  "api_key_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
  "insufficient_quota",
]);

/**
 * The refusal an error is, or null: an Error whose class name and whose status (a number) are one
 * of the pairs in REFUSAL_STATUS, and for a RateLimitError, whose code is one of QUOTA_CODES. It goes
 * by that shape, not by the SDK's own classes, which the main entry does not import: an agent of the
 * caller's that throws the same shape is taken at its word. The status and the code are compared,
 * never kept. Never throws.
 */
export function refusalOf(error: unknown): Refusal | null {
  try {
    if (!(error instanceof Error)) return null;
    const className: unknown = error.constructor.name;
    const status: unknown = "status" in error ? error.status : undefined;
    const refusal = REFUSALS.find((kind) => kind === className && REFUSAL_STATUS[kind] === status);
    if (refusal !== "RateLimitError") return refusal ?? null;
    const code: unknown = "code" in error ? error.code : undefined;
    return typeof code === "string" && QUOTA_CODES.has(code) ? refusal : null;
  } catch {
    // A getter or a proxy that throws: nothing can be told about it.
    return null;
  }
}

/**
 * Thrown by runTagging in place of a send the API refused, and of every send after it in the same
 * pass, which is not made. It holds nothing of the API's error. storeWriteAgent writes no outcome for
 * it: the attempt stays open and no failure is counted.
 */
export class RefusedError extends Error {
  constructor() {
    super("the API refused a request in this pass");
    this.name = "RefusedError";
  }
}

/** The error's class name or name when it is a known one; otherwise "Error". Never throws. */
export function errorKind(error: unknown): string {
  try {
    if (typeof error !== "object" || error === null) return "Error";
    const className: unknown = error.constructor.name;
    if (typeof className === "string" && KNOWN.has(className)) return className;
    const name: unknown = "name" in error ? error.name : undefined;
    if (typeof name === "string" && KNOWN.has(name)) return name;
  } catch {
    // A getter that throws: nothing known can be read.
  }
  return "Error";
}
