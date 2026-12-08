import type { Env } from "./util";

const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]!);

/** Send a simple transactional email: a few paragraphs and an optional button. Returns false if it could not be sent. */
export async function sendMail(
  env: Env,
  msg: { to: string; subject: string; paragraphs: string[]; button?: { label: string; url: string }; footer?: string }
): Promise<boolean> {
  if (!env.EMAIL) {
    console.error("email not sent: no EMAIL binding configured");
    return false;
  }
  const site = env.SITE_NAME;
  const text = [...msg.paragraphs, msg.button ? `${msg.button.label}:\n${msg.button.url}` : "", msg.footer ?? "", `${site}`].filter(Boolean).join("\n\n");
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f7f5f2;font-family:Segoe UI,Arial,sans-serif;color:#23272a">
<div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e3dfe6;border-radius:10px;padding:28px">
<p style="margin:0 0 18px;font-family:Georgia,serif;font-size:20px;color:#162b47">${esc(site)}</p>
${msg.paragraphs.map((p) => `<p style="margin:0 0 14px;line-height:1.5">${esc(p)}</p>`).join("\n")}
${msg.button ? `<p style="margin:22px 0"><a href="${esc(msg.button.url)}" style="background:#1f3a5f;color:#ffffff;text-decoration:none;padding:11px 22px;border-radius:999px;font-weight:600;display:inline-block">${esc(msg.button.label)}</a></p>
<p style="margin:0 0 14px;font-size:13px;color:#666d70">If the button does not work, copy this link into your browser:<br>${esc(msg.button.url)}</p>` : ""}
${msg.footer ? `<p style="margin:18px 0 0;font-size:13px;color:#666d70">${esc(msg.footer)}</p>` : ""}
</div></body></html>`;
  try {
    await env.EMAIL.send({ from: { email: env.MAIL_FROM, name: site }, to: msg.to, subject: msg.subject, text, html });
    return true;
  } catch (e) {
    console.error("email send failed", msg.subject, e);
    return false;
  }
}
