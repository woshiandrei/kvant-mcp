import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

/** List, get, and report tools. ChatGPT treats a missing readOnlyHint as a write. */
export const readOnlyAnnotations: ToolAnnotations = { readOnlyHint: true };

/** Deletes. Explicit so tools/list contains the hint; the spec default is already true. */
export const destructiveAnnotations: ToolAnnotations = { destructiveHint: true };
