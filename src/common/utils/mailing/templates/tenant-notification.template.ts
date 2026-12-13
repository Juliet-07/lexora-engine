export interface TenantNotificationEmailData {
  to: string;
  firstName: string;
  title: string;
  description: string;
  link: string | null;
  appUrl: string;
}

// Titles and names can carry text a person typed (a project message, a
// client name), so they are escaped before going into the HTML. The
// description is left as given — existing callers pass their own markup.
const esc = (v: string) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

export function tenantNotificationTemplate(data: TenantNotificationEmailData): {
  subject: string;
  html: string;
} {
  const subject = data.title;
  const actionUrl = data.link ? `${data.appUrl}${data.link}` : data.appUrl;
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; color: #1A1A2E;">
      <div style="background:#4B0082; padding:20px 24px; border-radius:8px 8px 0 0;">
        <p style="color:#FFFFFF; font-size:16px; font-weight:bold; margin:0;">
          ${esc(data.title)}
        </p>
      </div>
      <div style="border:1px solid #E5E5EA; border-top:none; padding:24px; border-radius:0 0 8px 8px;">
        <p style="font-size:14px; line-height:1.6;">Hi ${esc(data.firstName)},</p>
        <p style="font-size:14px; line-height:1.6;">${esc(data.description)}</p>
        <div style="text-align:center; margin:24px 0;">
          <a href="${actionUrl}" style="background:#4B0082; color:#FFFFFF; padding:12px 28px; border-radius:6px; text-decoration:none; font-size:14px; font-weight:600; display:inline-block;">
            View in Lexora
          </a>
        </div>
      </div>
    </div>
  `;
  return { subject, html };
}
