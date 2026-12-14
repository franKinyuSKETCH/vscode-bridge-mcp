/** Error with a stable code that the bridge sends back to the MCP server. */
export class HandlerError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
