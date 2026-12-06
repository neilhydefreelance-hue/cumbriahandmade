import { Hono } from "hono";
import type { Env, Vars } from "../lib/util";
import { safeNext, setFlash, str } from "../lib/util";
import { createSession, destroySession, hashPassword, verifyPassword } from "../lib/auth";
import { Field, page } from "../views/layout";

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

const AuthPage = (p: { mode: "login" | "register"; next: string; error?: string; email?: string; name?: string; seller?: boolean }) => (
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
  return page(c, "Sign in", <AuthPage mode="login" next={next} />);
});

app.get("/register", (c) => {
  const next = safeNext(c.req.query("next"));
  if (c.get("user")) return c.redirect(next);
  return page(c, "Create an account", <AuthPage mode="register" next={next} seller={next.startsWith("/sell")} />);
});

app.post("/register", async (c) => {
  const f = await c.req.parseBody();
  const next = safeNext(f.next);
  const name = str(f.name, 80);
  const email = str(f.email, 200).toLowerCase();
  const password = typeof f.password === "string" ? f.password : "";
  const fail = (error: string) => page(c, "Create an account", <AuthPage mode="register" next={next} error={error} email={email} name={name} seller={next.startsWith("/sell")} />, { status: 400 });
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
  if (!user || !ok) return page(c, "Sign in", <AuthPage mode="login" next={next} error="That email and password do not match." email={email} />, { status: 400 });
  await createSession(c, user.id);
  return c.redirect(next);
});

app.post("/logout", async (c) => {
  await destroySession(c);
  setFlash(c, "ok", "You have been signed out.");
  return c.redirect("/");
});

export default app;
