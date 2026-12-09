import { CodegenError } from "@uncutsql/core";
import type { CodegenDiagnostic } from "@uncutsql/core";

/** A codegen error carrying one error diagnostic with the given code, message and subjects. */
export const diagnosticError = (
  code: string,
  message: string,
  subjects: CodegenDiagnostic["subjects"],
): CodegenError =>
  new CodegenError({
    code,
    diagnostics: [{ code, message, severity: "error", subjects }],
    message,
  });
