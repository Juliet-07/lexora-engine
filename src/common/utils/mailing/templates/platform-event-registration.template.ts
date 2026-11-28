export interface PlatformEventRegistrationEmailData {
  to: string;
  firstName: string;
  eventTitle: string;
  whenLabel: string;
  venue: string;
}

// Sent when someone registers for a Lexora Africa event on the public
// website — confirms we hold their place / interest.
export function platformEventRegistrationTemplate(
  data: PlatformEventRegistrationEmailData,
): { subject: string; html: string } {
  const { firstName, eventTitle, whenLabel, venue } = data;
  const year = new Date().getFullYear();
  const firmName = process.env.FIRM_NAME || 'Lexora';
  const esc = (s: string) =>
    String(s ?? '').replace(
      /[&<>"]/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!,
    );
  return {
    subject: `You're registered — ${eventTitle}`,
    html: `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width, initial-scale=1.0"/></head>
<body style="margin:0;padding:0;background-color:#f2f0ed;font-family:'Georgia',serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background-color:#f2f0ed;padding:48px 0;"><tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="background-color:#ffffff;border:1px solid #ddd8d0;border-radius:6px;overflow:hidden;">
<tr><td style="background-color:#4B0082;padding:32px 44px;">
<p style="margin:0 0 4px;font-size:10px;letter-spacing:4px;text-transform:uppercase;color:#c9a84c;font-family:Arial,sans-serif;">${esc(firmName)}</p>
<h1 style="margin:0;font-size:22px;font-weight:normal;color:#ffffff;">Your registration is received</h1></td></tr>
<tr><td style="background-color:#c9a84c;height:3px;font-size:0;">&nbsp;</td></tr>
<tr><td style="padding:36px 44px 8px;">
<p style="margin:0 0 16px;font-size:15px;color:#2c2c2c;line-height:1.8;">Hi <strong>${esc(firstName)}</strong>,</p>
<p style="margin:0 0 16px;font-size:15px;color:#2c2c2c;line-height:1.8;">Thank you for registering for <strong>${esc(eventTitle)}</strong>. We will send the full details and any joining instructions closer to the date.</p></td></tr>
<tr><td style="padding:8px 44px 28px;"><table width="100%" cellpadding="0" cellspacing="0" style="background-color:#f8f6f1;border-left:4px solid #c9a84c;border-radius:3px;"><tr><td style="padding:20px 24px;font-family:Arial,sans-serif;font-size:15px;color:#2c2c2c;">
<p style="margin:0 0 6px;font-size:10px;letter-spacing:2px;text-transform:uppercase;color:#999999;">When &amp; where</p>
<p style="margin:0;">${esc(whenLabel)}${venue ? ' &middot; ' + esc(venue) : ''}</p></td></tr></table></td></tr>
<tr><td style="background-color:#f2f0ed;border-top:1px solid #e0dbd4;padding:18px 44px;"><p style="margin:0;font-size:11px;color:#aaaaaa;text-align:center;font-family:Arial,sans-serif;">&copy; ${year} ${esc(firmName)}. Kigali, Rwanda.</p></td></tr>
</table></td></tr></table></body></html>`,
  };
}
