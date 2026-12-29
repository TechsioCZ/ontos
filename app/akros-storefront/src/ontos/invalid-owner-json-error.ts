/** A malformed successful owner reply remains a SyntaxError at the public Promise boundary. */
export class InvalidOwnerJsonError extends SyntaxError {
  readonly _tag = "InvalidOwnerJsonError";
  override name = "InvalidOwnerJsonError";
}
