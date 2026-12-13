import { Hono } from "hono";
import type { Env, Vars } from "../lib/util";
import { safeNext, setFlash, str } from "../lib/util";
import { createSession, destroySession, hashPassword, randomToken, sha256Hex, verifyPassword } from "../lib/auth";
import { sendMail } from "../lib/mail";
import { Field, page } from "../views/layout";
import { socialProviders } from "./oauth";

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

const AuthPage = (p: { social: { key: string; name: string }[]; mode: "login" | "register"; next: string; error?: string; email?: string; name?: string; seller?: boolean }) => (
  <div class="auth">
    <h1>{p.mode === "login" ? "Sign in" : p.seller ? "Create your seller account" : "Create an account"}</h1>
    {p.seller && <p class="muted">First create your account, then tell us about your shop.</p>}
    {p.error && <div class="flash err">{p.error}</div>}
    <form method="post" action={p.mode === "login" ? "/login" : "/register"} class="form">
      <input type="hidden" name="next" value={p.next} />
      {p.mode === "register" && <Field label="Your name" name="name" value={p.name} required autocomplete="name" maxlength={80} />}
      <Field label="Email address" name="email" type="email" value={p.email} required autocomplete="email" maxlength={200} />
      <Field
        label="Password"
        name="password"
        type="password"
        required
        autocomplete={p.mode === "login" ? "current-password" : "new-password"}
        hint={p.mode === "register" ? "At least 10 characters." : undefined}
      />
      <button class="btn">{p.mode === "login" ? "Sign in" : "Create account"}</button>
    </form>
    {p.social.length > 0 && (
      <div class="social-signin">
        <p class="or"><span>or</span></p>
        {p.social.map((s) => (
          <a class={`btn ghost block social-btn social-${s.key}`} href={`/auth/${s.key}?next=${encodeURIComponent(p.next)}`}>Continue with {s.name}</a>
        ))}
        {p.mode === "register" && <small class="muted">We receive your name and email address from them, nothing else.</small>}
      </div>
    )}
    {p.mode === "login" && <p><a href="/forgot-password">Forgotten your password?</a></p>}
    {p.mode === "login" ? (
      <p>
        New here? <a href={`/register?next=${encodeURIComponent(p.next)}`}>Create an account</a>
      </p>
    ) : (
      <p>
        Already have an account? <a href={`/login?next=${encodeURIComponent(p.next)}`}>Sign in</a>
      </p>
    )}
  </div>
);

app.get("/login", (c) => {
  const next = safeNext(c.req.query("next"));
  if (c.get("user")) return c.redirect(next);
  return page(c, "Sign in", <AuthPage social={socialProviders(c.env)} mode="login" next={next} />);
});

app.get("/register", (c) => {
  const next = safeNext(c.req.query("next"));
  if (c.get("user")) return c.redirect(next);
  return page(c, "Create an account", <AuthPage social={socialProviders(c.env)} mode="register" next={next} seller={next.startsWith("/sell")} />);
});

app.post("/register", async (c) => {
  const f = await c.req.parseBody();
  const next = safeNext(f.next);
  const name = str(f.name, 80);
  const email = str(f.email, 200).toLowerCase();
  const password = typeof f.password === "string" ? f.password : "";
  const fail = (error: string) => page(c, "Create an account", <AuthPage social={socialProviders(c.env)} mode="register" next={next} error={error} email={email} name={name} seller={next.startsWith("/sell")} />, { status: 400 });
  if (!name) return fail("Please enter your name.");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail("Please enter a valid email address.");
  if (password.length < 10 || password.length > 200) return fail("Your password must be at least 10 characters.");
  const exists = await c.env.DB.prepare("SELECT 1 AS x FROM users WHERE email = ?").bind(email).first();
  if (exists) return fail("An account with that email already exists. Try signing in.");
  const role = c.env.ADMIN_EMAIL && email === c.env.ADMIN_EMAIL.toLowerCase() ? "admin" : "buyer";
  const res = await c.env.DB.prepare("INSERT INTO users (email, password_hash, name, role) VALUES (?, ?, ?, ?)")
    .bind(email, await hashPassword(password), name, role)
    .run();
  await createSession(c, res.meta.last_row_id as number);
  setFlash(c, "ok", `Welcome to ${c.env.SITE_NAME}, ${name.split(" ")[0]}.`);
  return c.redirect(next);
});

app.post("/login", async (c) => {
  const f = await c.req.parseBody();
  const next = safeNext(f.next);
  const email = str(f.email, 200).toLowerCase();
  const password = typeof f.password === "string" ? f.password : "";
  const user = await c.env.DB.prepare("SELECT id, password_hash FROM users WHERE email = ?").bind(email).first<{ id: number; password_hash: string }>();
  // Hash even when the account does not exist, so response time does not reveal which emails are registered.
  const ok = user ? await verifyPassword(password, user.password_hash) : (await hashPassword(password), false);
  if (!user || !ok) return page(c, "Sign in", <AuthPage social={socialProviders(c.env)} mode="login" next={next} error="That email and password do not match." email={email} />, { status: 400 });
  await createSession(c, user.id);
  return c.redirect(next);
});

// ---------- Forgotten password ----------

const RESET_MINUTES = 60;
const RESET_MAX_PER_HOUR = 3;

const ForgotPage = ({ sent, email, error }: { sent?: boolean; email?: string; error?: string }) => (
  <div class="auth">
    <h1>Forgotten your password?</h1>
    {sent ? (
      <>
        <div class="flash ok">If there is an account for {email}, we have sent it an email with a link to choose a new password.</div>
        <p>The link works for {RESET_MINUTES} minutes. If nothing arrives, check your junk folder, then try again.</p>
        <p><a href="/login">Back to sign in</a></p>
      </>
    ) : (
      <>
        <p class="muted">Enter the email address you signed up with and we will send you a link to choose a new password.</p>
        {error && <div class="flash err">{error}</div>}
        <form method="post" action="/forgot-password" class="form">
          <Field label="Email address" name="email" type="email" value={email} required autocomplete="email" maxlength={200} />
          <button class="btn">Send reset link</button>
        </form>
        <p><a href="/login">Back to sign in</a></p>
      </>
    )}
  </div>
);

app.get("/forgot-password", (c) => page(c, "Forgotten password", <ForgotPage />));

app.post("/forgot-password", async (c) => {
  const email = str((await c.req.parseBody()).email, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return page(c, "Forgotten password", <ForgotPage email={email} error="Please enter a valid email address." />, { status: 400 });
  const origin = new URL(c.req.url).origin;
  // The work happens after the response is sent, and the page is the same either way,
  // so neither the wording nor the timing reveals whether an email address is registered.
  c.executionCtx.waitUntil(
    (async () => {
      const user = await c.env.DB.prepare("SELECT id, name FROM users WHERE email = ?").bind(email).first<{ id: number; name: string }>();
      if (!user) return;
      const recent = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM password_resets WHERE user_id = ? AND created_at > datetime('now', '-1 hour')").bind(user.id).first<{ n: number }>();
      if ((recent?.n ?? 0) >= RESET_MAX_PER_HOUR) return;
      const token = randomToken();
      await c.env.DB.prepare("INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
        .bind(await sha256Hex(token), user.id, new Date(Date.now() + RESET_MINUTES * 60_000).toISOString())
        .run();
      await sendMail(c.env, {
        to: email,
        subject: `Reset your ${c.env.SITE_NAME} password`,
        paragraphs: [`Hello ${user.name.split(" ")[0]},`, `We received a request to reset the password for your ${c.env.SITE_NAME} account. Use the button below to choose a new one. The link works for ${RESET_MINUTES} minutes and can be used once.`],
        button: { label: "Choose a new password", url: `${origin}/reset-password?token=${token}` },
        footer: "If you did not ask for this, you can ignore this email. Your password will not change.",
      });
    })().catch((e) => console.error("password reset request failed", e))
  );
  return page(c, "Forgotten password", <ForgotPage sent email={email} />);
});

async function findReset(db: D1Database, token: string) {
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  return db
    .prepare("SELECT token_hash, user_id FROM password_resets WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?")
    .bind(await sha256Hex(token), new Date().toISOString())
    .first<{ token_hash: string; user_id: number }>();
}

const ResetPage = ({ token, error, invalid }: { token: string; error?: string; invalid?: boolean }) => (
  <div class="auth">
    <h1>Choose a new password</h1>
    {invalid ? (
      <>
        <div class="flash err">This reset link has expired or has already been used.</div>
        <p><a class="btn" href="/forgot-password">Send me a new link</a></p>
      </>
    ) : (
      <>
        {error && <div class="flash err">{error}</div>}
        <form method="post" action="/reset-password" class="form">
          <input type="hidden" name="token" value={token} />
          <Field label="New password" name="password" type="password" required autocomplete="new-password" hint="At least 10 characters." />
          <Field label="New password again" name="confirm" type="password" required autocomplete="new-password" />
          <button class="btn">Save new password</button>
        </form>
      </>
    )}
  </div>
);

app.get("/reset-password", async (c) => {
  const token = str(c.req.query("token"), 64);
  const reset = await findReset(c.env.DB, token);
  // Keep the token out of Referer headers sent to anywhere else.
  c.header("Referrer-Policy", "no-referrer");
  return page(c, "Choose a new password", <ResetPage token={token} invalid={!reset} />, { status: reset ? 200 : 400 });
});

app.post("/reset-password", async (c) => {
  const f = await c.req.parseBody();
  const token = str(f.token, 64);
  const password = typeof f.password === "string" ? f.password : "";
  c.header("Referrer-Policy", "no-referrer");
  const reset = await findReset(c.env.DB, token);
  if (!reset) return page(c, "Choose a new password", <ResetPage token={token} invalid />, { status: 400 });
  const fail = (error: string) => page(c, "Choose a new password", <ResetPage token={token} error={error} />, { status: 400 });
  if (password.length < 10 || password.length > 200) return fail("Your password must be at least 10 characters.");
  if (password !== f.confirm) return fail("The two passwords do not match.");
  // Claim the link first so it cannot be used twice, then change the password and sign out every device.
  const claimed = await c.env.DB.prepare("UPDATE password_resets SET used_at = datetime('now') WHERE token_hash = ? AND used_at IS NULL").bind(reset.token_hash).run();
  if (!claimed.meta.changes) return page(c, "Choose a new password", <ResetPage token={token} invalid />, { status: 400 });
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(await hashPassword(password), reset.user_id),
    c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(reset.user_id),
    c.env.DB.prepare("UPDATE password_resets SET used_at = datetime('now') WHERE user_id = ? AND used_at IS NULL").bind(reset.user_id),
  ]);
  await destroySession(c);
  setFlash(c, "ok", "Your password has been changed. Sign in with your new password.");
  return c.redirect("/login");
});

app.post("/logout", async (c) => {
  await destroySession(c);
  setFlash(c, "ok", "You have been signed out.");
  return c.redirect("/");
});

export default app;
