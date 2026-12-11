/**
 * Guards and pickers for `unknown` values. Parsed model-output JSON, forge
 * payloads and Json columns all arrive untyped and are narrowed here, so the
 * shape checks stay identical across the modules that parse them.
 *
 * Dependency-free and pure, so server, client and groomer modules can import
 * it without pulling any other graph into their bundle.
 */

/** A JSON object as parsed: a non-null, non-array object. */
export type Obj = Record<string, unknown>;

export function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The string when non-empty (emptiness judged after trimming; the original, untrimmed text is kept). */
export function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}
