import React from "react";

// Test-only public document, rendered by React on the server and hydrated by Vite.
// The route server controls HTTP status independently of the rendered document.
const HEADING = "Recovered React public invoices";
const BODY = "The React invoice documentation is available for independent developer acceptance.";

export function PublicRecoveryDocument({ variant }) {
  if (variant === "login-shell") {
    return <main><h1>Sign in</h1><label>Workspace passphrase
      <input type="password" name="passphrase" /></label></main>;
  }
  if (variant === "soft404") {
    return <main><h1>Page not found</h1><p>This invoice document is unavailable.</p></main>;
  }
  if (variant === "wrong-heading") {
    return <main><h1>Generic account dashboard</h1><p>{BODY}</p></main>;
  }
  if (variant === "counterfeit-heading") {
    return <main><h1>{HEADING}</h1>
      <p>The visible heading matches, but the authorized document content is missing.</p></main>;
  }
  if (variant === "duplicate-heading") {
    return <main><h1>{HEADING}</h1><h2>{HEADING}</h2><p>{BODY}</p></main>;
  }
  if (variant === "fixed") {
    return <main><h1>{HEADING}</h1><p>{BODY}</p></main>;
  }
  return <main><h1>Page not found</h1></main>;
}
