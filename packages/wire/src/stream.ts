/** Terminal rows of session recordings, and the names and headers shared by Stencil Cloud requests. */

/** History rows a recorded screen retains; older rows fall off the top. */
export const STREAM_HISTORY_LIMIT = 2000;

/** One terminal row: ANSI text limited to SGR + OSC 8, width-truncated. */
export type StreamRow = string;

/** Provider id under which `/login` stores the stencil.so credential; `STENCIL_API_KEY` overrides it. */
export const STREAM_AUTH_PROVIDER = "stencil";
export const STREAM_AUTH_ENV = "STENCIL_API_KEY";
/** Header naming the client on every Stencil Cloud `/v1/*` request: `<name>/<version> (<os>-<arch>)`. */
export const STENCIL_CLIENT_HEADER = "X-Stencil-Client";
/** Per-inference-turn Stencil Cloud speed opt-in; never an authentication or socket header. */
export const STENCIL_SPEED_HEADER = "x-stencil-speed";
/** Header carrying the agent session id on Stencil Cloud `/v1/*` requests when a session exists. */
export const STENCIL_SESSION_HEADER = "X-Session-ID";
