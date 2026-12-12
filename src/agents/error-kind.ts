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
