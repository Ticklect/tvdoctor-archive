/**
 * An npm .cmd shim has to be invoked through cmd.exe on Windows. Keep the
 * entire /c command line in a single verbatim argument, including an outer
 * quote pair for cmd's /s stripping rule, so installed paths containing
 * spaces are not split at the first token.
 *
 * Reject variable expansion and command metacharacters rather than treating
 * smoke-test arguments as arbitrary shell source.
 */
export function windowsShimCommand(shimPath, args) {
  const values = [shimPath, ...args];
  for (const value of values) {
    if (typeof value !== "string" || value.length === 0
      || value.includes("\0") || value.includes("\r") || value.includes("\n")
      || /["%^!&|<>]/u.test(value)) {
      throw new TypeError("The package smoke shim received an unsafe Windows argument.");
    }
  }
  return `"${values.map((value) => `"${value}"`).join(" ")}"`;
}
