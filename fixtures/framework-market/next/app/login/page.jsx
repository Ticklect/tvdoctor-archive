"use client";

export default function Login() {
  const submit = async (event) => {
    event.preventDefault();
    const reply = await fetch("/__market-login", { method: "POST",
      body: event.currentTarget.elements.passphrase.value });
    if (reply.ok) location.assign("/app/invoices");
  };
  return <main><h1>Next.js workspace sign in</h1><form onSubmit={submit}>
    <label>Workspace passphrase <input type="password" name="passphrase" autoFocus /></label>
    <button type="submit">Sign in</button></form></main>;
}
