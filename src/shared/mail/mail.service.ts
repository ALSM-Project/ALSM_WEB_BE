import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';

@Injectable()
export class MailService implements OnModuleInit {
  private readonly logger = new Logger(MailService.name);
  private transporter: Transporter | null = null;
  private readonly fromAddress: string;

  constructor(private readonly config: ConfigService) {
    const host = this.config.get<string>('SMTP_HOST', '');
    const port = this.config.get<number>('SMTP_PORT', 587);
    const secure = this.config.get<boolean>('SMTP_SECURE', false);
    const user = this.config.get<string>('SMTP_USER', '');
    const pass = this.config.get<string>('SMTP_PASS', '');
    const rawFrom = (this.config.get<string>('SMTP_FROM', '') || user || 'noreply@alsm.io').trim();

    // Normalize to RFC 5322: support "Name <email>", "Name email", or bare "email"
    if (rawFrom.includes('<') && rawFrom.includes('>')) {
      this.fromAddress = rawFrom;
    } else if (/\s+[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawFrom)) {
      const lastSpace = rawFrom.lastIndexOf(' ');
      const displayName = rawFrom.slice(0, lastSpace).trim().replace(/^"|"$/g, '');
      const emailPart = rawFrom.slice(lastSpace + 1).trim();
      this.fromAddress = displayName ? `"${displayName}" <${emailPart}>` : `"ALSM Enterprise" <${emailPart}>`;
    } else {
      this.fromAddress = `"ALSM Enterprise" <${rawFrom}>`;
    }

    if (host) {
      this.transporter = nodemailer.createTransport({
        host,
        port,
        secure,
        auth: user ? { user, pass } : undefined,
        // Reuse authenticated SMTP connections: a fresh TCP + TLS + AUTH handshake per message
        // is what made OTP delivery take several seconds.
        pool: true,
        maxConnections: 3,
        maxMessages: 100,
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 15_000,
      });
      this.logger.log(`MailService initialized — SMTP host: ${host}:${port} | from: ${this.fromAddress}`);
    } else {
      this.logger.warn('SMTP_HOST not configured — email sending is DISABLED (emails will be logged only)');
    }
  }

  /** Notify a staff member when a project ownership / assignment is transferred to them (UC-84). */
  /** Opens the first pooled connection at startup so the first OTP email does not pay the handshake. */
  onModuleInit(): void {
    if (!this.transporter || typeof this.transporter.verify !== 'function') return;
    void Promise.resolve(this.transporter.verify()).then(
      () => this.logger.log('SMTP connection pool warmed up'),
      (err: unknown) =>
        this.logger.warn(`SMTP warm-up failed: ${err instanceof Error ? err.message : 'unknown error'}`),
    );
  }

  async sendProjectOwnershipTransferNotification(params: {
    to: string;
    assigneeName: string;
    projectName: string;
    projectId: string;
    transferredByName: string;
    reason?: string;
    notes?: string;
  }): Promise<boolean> {
    const esc = (value?: string) =>
      (value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const assigneeName = esc(params.assigneeName);
    const projectName = esc(params.projectName);
    const transferredByName = esc(params.transferredByName);
    const reason = esc(params.reason);
    const notes = esc(params.notes);

    const subject = `[ALSM] Project Assignment Transferred: ${params.projectName}`;
    const text = [
      `Hello ${params.assigneeName},`,
      '',
      `Project "${params.projectName}" (ID: ${params.projectId}) has been transferred to you by ${params.transferredByName}.`,
      params.reason ? `Reason: ${params.reason}` : '',
      params.notes ? `Notes: ${params.notes}` : '',
      '',
      'You can now access and manage this project in your workspace.',
      '',
      'Best regards,',
      'ALSM Team',
    ]
      .filter((line) => line !== undefined)
      .join('\n');

    const html = `
      <!DOCTYPE html>
      <html lang="en">
        <head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /></head>
        <body style="margin:0;padding:32px;background:#f5f7fa;font-family:Arial,sans-serif;color:#091E42;">
          <table role="presentation" style="max-width:600px;margin:0 auto;background:#fff;border-radius:12px;padding:32px;width:100%;">
            <tr><td>
              <h1 style="font-size:20px;color:#0652CC;margin:0 0 20px;">Project Assignment Transferred (UC-84)</h1>
              <p>Hello <strong>${assigneeName}</strong>,</p>
              <p>The ownership and workspace assignment for project <strong>"${projectName}"</strong> has been transferred to you by <strong>${transferredByName}</strong>.</p>
              ${reason ? `<p><strong>Reason:</strong> ${reason}</p>` : ''}
              ${notes ? `<p><strong>Briefing / Notes:</strong> ${notes}</p>` : ''}
              <p style="margin-top:24px;">This project and its modernization queue items are now active in your workspace.</p>
              <p style="margin-top:28px;">Best regards,<br /><strong>ALSM Enterprise Platform</strong></p>
            </td></tr>
          </table>
        </body>
      </html>`;

    if (!this.transporter) {
      this.logger.warn(
        `[EMAIL SKIPPED - No SMTP] Project transfer notification for ${params.projectName} to ${params.to}`,
      );
      return false;
    }

    try {
      await this.transporter.sendMail({
        from: this.fromAddress,
        to: params.to,
        subject,
        text,
        html,
      });
      this.logger.log(`Project transfer notification sent to ${params.to} for project ${params.projectName}`);
      return true;
    } catch (error) {
      this.logger.warn(
        `Failed to send project transfer notification to ${params.to}: ${(error as Error).message}`,
      );
      return false;
    }
  }

  /** Notify a new lead contact after the lead has been committed successfully. */
  async sendLeadCreatedNotification(params: {
    to: string;
    contactName: string;
    companyName: string;
  }): Promise<boolean> {
    const escapeHtml = (value: string) =>
      value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    const contactName = escapeHtml(params.contactName);
    const companyName = escapeHtml(params.companyName);
    const subject = '[ALSM] Our consulting team would like to connect with you';
    const text = [
      `Hello ${params.contactName},`,
      '',
      `The ALSM consulting team has received your inquiry regarding ${params.companyName}.`,
      'A consultant will reach out shortly to discuss your organization’s system modernization needs.',
      '',
      'If you did not request this contact, please disregard this email.',
      '',
      'Best regards,',
      'The ALSM Team',
    ].join('\n');
    const html = `
      <!DOCTYPE html>
      <html lang="en">
        <head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /></head>
        <body style="margin:0;padding:32px;background:#f5f7fa;font-family:Arial,sans-serif;color:#091E42;">
          <table role="presentation" style="max-width:600px;margin:0 auto;background:#fff;border-radius:12px;padding:32px;width:100%;">
            <tr><td>
              <h1 style="font-size:22px;margin:0 0 24px;">ALSM</h1>
              <p>Hello ${contactName},</p>
              <p>The ALSM consulting team has received your inquiry regarding <strong>${companyName}</strong>.</p>
              <p>A consultant will reach out shortly to discuss your organization’s system modernization needs.</p>
              <p>If you did not request this contact, please disregard this email.</p>
              <p style="margin-top:28px;">Best regards,<br /><strong>The ALSM Team</strong></p>
            </td></tr>
          </table>
        </body>
      </html>`;

    if (!this.transporter) {
      this.logger.warn('Lead contact notification skipped because SMTP is not configured.');
      return false;
    }

    try {
      await this.transporter.sendMail({
        from: this.fromAddress,
        to: params.to,
        subject,
        html,
        text,
      });
      this.logger.log('Lead contact notification email sent.');
      return true;
    } catch {
      this.logger.error('Lead contact notification email could not be delivered.');
      return false;
    }
  }

  /**
   * Send a Google Meet invitation email to a single attendee.
   */
  async sendMeetingInvite(params: {
    to: string;
    hostName: string;
    hostEmail: string;
    meetingTitle: string;
    meetingUrl: string;
    scheduledStartTime: Date;
    scheduledEndTime: Date;
    description: string;
    projectName: string;
  }): Promise<void> {
    const {
      to,
      hostName,
      hostEmail,
      meetingTitle,
      meetingUrl,
      scheduledStartTime,
      scheduledEndTime,
      description,
      projectName,
    } = params;

    const dateFormatter = new Intl.DateTimeFormat('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    const formattedStart = dateFormatter.format(scheduledStartTime);
    const timeFormatter = new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    const formattedEnd = timeFormatter.format(scheduledEndTime);

    const subject = `[ALSM] You're invited: ${meetingTitle}`;

    const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <title>Meeting Invitation</title>
</head>
<body style="margin:0;padding:0;background:#f5f7fa;font-family:'Segoe UI',Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f7fa;padding:40px 0;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 4px 16px rgba(0,0,0,.08);">
          <!-- Header -->
          <tr>
            <td style="background:linear-gradient(135deg,#00AC47 0%,#0052CC 100%);padding:32px 40px;text-align:center;">
              <div style="display:inline-block;background:rgba(255,255,255,.15);border-radius:12px;padding:12px 20px;">
                <span style="font-size:28px;">📹</span>
              </div>
              <h1 style="color:#fff;margin:16px 0 4px;font-size:22px;font-weight:700;">Google Meet Invitation</h1>
              <p style="color:rgba(255,255,255,.85);margin:0;font-size:14px;">You have been invited to an online meeting</p>
            </td>
          </tr>

          <!-- Body -->
          <tr>
            <td style="padding:36px 40px;">
              <p style="color:#091E42;font-size:16px;margin:0 0 24px;">Hello,</p>
              <p style="color:#42526E;font-size:14px;line-height:1.6;margin:0 0 24px;">
                <strong style="color:#091E42;">${hostName}</strong> (${hostEmail}) has invited you to a Google Meet online meeting.
              </p>

              <!-- Meeting Card -->
              <table width="100%" cellpadding="0" cellspacing="0" style="background:#F7F9FC;border:1px solid #D9E2EC;border-radius:10px;margin-bottom:28px;">
                <tr>
                  <td style="padding:24px 28px;">
                    <h2 style="color:#091E42;font-size:18px;font-weight:700;margin:0 0 20px;">${meetingTitle}</h2>

                    <table width="100%" cellpadding="0" cellspacing="0">
                      <tr>
                        <td style="padding:6px 0;vertical-align:top;width:28px;color:#0652CC;">📅</td>
                        <td style="padding:6px 0;color:#091E42;font-size:14px;">
                          <strong>${formattedStart}</strong> – ${formattedEnd} (Vietnam Time)
                        </td>
                      </tr>
                      <tr>
                        <td style="padding:6px 0;vertical-align:top;width:28px;color:#0652CC;">📁</td>
                        <td style="padding:6px 0;color:#42526E;font-size:14px;">
                          Project: <strong>${projectName}</strong>
                        </td>
                      </tr>
                      ${description ? `
                      <tr>
                        <td style="padding:6px 0;vertical-align:top;width:28px;color:#0652CC;">📝</td>
                        <td style="padding:6px 0;color:#42526E;font-size:14px;">${description}</td>
                      </tr>` : ''}
                    </table>
                  </td>
                </tr>
              </table>

              <!-- CTA Button -->
              <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:28px;">
                <tr>
                  <td align="center">
                    <a href="${meetingUrl}"
                       style="display:inline-block;background:#0652CC;color:#fff;font-size:16px;font-weight:700;text-decoration:none;padding:14px 40px;border-radius:8px;letter-spacing:.3px;">
                      Join Google Meet
                    </a>
                  </td>
                </tr>
              </table>

              <!-- Meet Link -->
              <table width="100%" cellpadding="0" cellspacing="0" style="background:#E8F1FF;border-radius:8px;margin-bottom:24px;">
                <tr>
                  <td style="padding:14px 18px;">
                    <p style="margin:0;font-size:11px;color:#42526E;text-transform:uppercase;letter-spacing:.8px;font-weight:600;margin-bottom:6px;">Meeting Link</p>
                    <a href="${meetingUrl}" style="color:#0652CC;font-family:monospace;font-size:13px;font-weight:600;text-decoration:none;">${meetingUrl}</a>
                  </td>
                </tr>
              </table>

              <p style="color:#6B778C;font-size:12px;line-height:1.5;margin:0;">
                If you cannot attend, please inform <strong>${hostEmail}</strong> as soon as possible.
              </p>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background:#F7F9FC;border-top:1px solid #D9E2EC;padding:20px 40px;text-align:center;">
              <p style="margin:0;font-size:11px;color:#6B778C;">
                This invitation was sent automatically by <strong>ALSM Enterprise Platform</strong>.<br/>
                Do not reply to this email.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

    if (!this.transporter) {
      // Dev fallback: just log the email content
      this.logger.log(`[EMAIL SKIPPED - No SMTP] To: ${to} | Subject: ${subject} | Meet: ${meetingUrl}`);
      return;
    }

    try {
      await this.transporter.sendMail({
        from: this.fromAddress,
        to,
        subject,
        html,
      });
      this.logger.log(`Meeting invite sent to ${to} for meeting: ${meetingTitle}`);
    } catch (err: unknown) {
      // Log but don't throw — email failure should not break meeting creation
      this.logger.error(`Failed to send meeting invite to ${to}: ${(err as Error).message}`);
    }
  }

  /** Notify one selected attendee that a product demo has been scheduled. */
  async sendScheduledDemoNotification(params: {
    to: string;
    companyName: string;
    contactName: string;
    demoTitle: string;
    scheduledAt: Date;
    durationMinutes: number;
    agenda?: string;
    scheduledByEmail: string;
  }): Promise<boolean> {
    if (!this.transporter) {
      this.logger.warn('Scheduled demo notification skipped because SMTP is not configured.');
      return false;
    }

    const escapeHtml = (value: string) => value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
    const formattedDate = new Intl.DateTimeFormat('vi-VN', {
      dateStyle: 'full',
      timeStyle: 'short',
      timeZone: 'Asia/Ho_Chi_Minh',
    }).format(params.scheduledAt);
    const agenda = params.agenda?.trim();
    const subject = `[ALSM] Demo Scheduled: ${params.demoTitle}`;
    const text = [
      'Hello,',
      `You are invited to attend a product demo with ${params.companyName}.`,
      `Topic: ${params.demoTitle}`,
      `Time: ${formattedDate} (Vietnam Time)`,
      `Duration: ${params.durationMinutes} minutes`,
      ...(agenda ? [`Agenda: ${agenda}`] : []),
      `Scheduled by: ${params.scheduledByEmail}`,
      `Contact: ${params.contactName}`,
      'This email confirms that the demo schedule has been recorded; it does not include a meeting link or calendar invite.',
    ].join('\n\n');
    const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8" /></head>
<body style="font-family:Arial,sans-serif;color:#091E42;line-height:1.6">
  <h2>Product Demo Scheduled</h2>
  <p>Hello, you are invited to attend a product demo with <strong>${escapeHtml(params.companyName)}</strong>.</p>
  <p><strong>Topic:</strong> ${escapeHtml(params.demoTitle)}<br />
     <strong>Time:</strong> ${escapeHtml(formattedDate)} (Vietnam Time)<br />
     <strong>Duration:</strong> ${params.durationMinutes} minutes<br />
     <strong>Scheduled by:</strong> ${escapeHtml(params.scheduledByEmail)}<br />
     <strong>Contact:</strong> ${escapeHtml(params.contactName)}</p>
  ${agenda ? `<p><strong>Agenda:</strong><br />${escapeHtml(agenda).replace(/\n/g, '<br />')}</p>` : ''}
  <p>This email confirms that the demo schedule has been recorded; it does not include a meeting link or calendar invite.</p>
</body></html>`;

    try {
      await this.transporter.sendMail({ from: this.fromAddress, to: params.to, subject, text, html });
      return true;
    } catch {
      this.logger.error('Scheduled demo notification email could not be delivered.');
      return false;
    }
  }

  /**
   * UC-48: tells a partner their modernized code bundle is ready. Returns false when SMTP is
   * not configured (nothing was sent) and throws when the SMTP server rejects the message,
   * so the caller can record the real delivery outcome.
   */
  async sendPartnerExportNotification(params: {
    to: string;
    projectName: string;
    packageName: string;
    targetFramework: string;
    includedCount: number;
    excludedItems: { name: string; reason: string }[];
    customNotes?: string;
    portalUrl: string;
  }): Promise<boolean> {
    const esc = (value: string) =>
      value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    const { to, projectName, packageName, targetFramework, includedCount, excludedItems, portalUrl } =
      params;
    const notes = params.customNotes?.trim();
    const subject = `[ALSM] Modernized Code Bundle Ready: ${projectName}`;

    const excludedRows = excludedItems.length
      ? `
              <p style="color:#091E42;font-size:14px;font-weight:700;margin:24px 0 8px;">Not included (${excludedItems.length})</p>
              <ul style="color:#42526E;font-size:13px;line-height:1.6;margin:0;padding-left:20px;">
                ${excludedItems.map((i) => `<li><strong>${esc(i.name)}</strong>: ${esc(i.reason)}</li>`).join('')}
              </ul>`
      : '';
    const notesBlock = notes
      ? `
              <p style="color:#091E42;font-size:14px;font-weight:700;margin:24px 0 8px;">Notes from the conversion team</p>
              <div style="background:#F7F9FC;border:1px solid #D9E2EC;border-radius:8px;padding:14px 18px;color:#42526E;font-size:13px;line-height:1.6;white-space:pre-wrap;">${esc(notes)}</div>`
      : '';

    const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <title>Code Bundle Ready</title>
</head>
<body style="margin:0;padding:0;background:#f5f7fa;font-family:'Segoe UI',Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f7fa;padding:40px 0;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 4px 16px rgba(0,0,0,.08);">
          <tr>
            <td style="background:#0652CC;padding:28px 40px;">
              <h1 style="color:#fff;margin:0 0 4px;font-size:20px;font-weight:700;">Your modernized code bundle is ready</h1>
              <p style="color:rgba(255,255,255,.85);margin:0;font-size:14px;">${esc(projectName)}</p>
            </td>
          </tr>
          <tr>
            <td style="padding:32px 40px;">
              <table width="100%" cellpadding="0" cellspacing="0" style="background:#F7F9FC;border:1px solid #D9E2EC;border-radius:10px;">
                <tr><td style="padding:18px 24px;color:#42526E;font-size:14px;line-height:1.8;">
                  Package: <strong style="color:#091E42;font-family:monospace;">${esc(packageName)}</strong><br/>
                  Target: <strong style="color:#091E42;">${esc(targetFramework)}</strong><br/>
                  Converted items included: <strong style="color:#091E42;">${includedCount}</strong>
                </td></tr>
              </table>
              ${excludedRows}
              ${notesBlock}
              <table width="100%" cellpadding="0" cellspacing="0" style="margin:28px 0 8px;">
                <tr>
                  <td align="center">
                    <a href="${esc(portalUrl)}"
                       style="display:inline-block;background:#0652CC;color:#fff;font-size:15px;font-weight:700;text-decoration:none;padding:12px 32px;border-radius:8px;">
                      Open Partner Download Center
                    </a>
                  </td>
                </tr>
              </table>
              <p style="color:#6B778C;font-size:12px;line-height:1.5;margin:16px 0 0;">
                The package includes a README with setup steps. Contact your ALSM conversion team if anything is missing.
              </p>
            </td>
          </tr>
          <tr>
            <td style="background:#F7F9FC;border-top:1px solid #D9E2EC;padding:18px 40px;text-align:center;">
              <p style="margin:0;font-size:11px;color:#6B778C;">Sent automatically by <strong>ALSM Enterprise Platform</strong>. Do not reply to this email.</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

    const text = [
      `Your modernized code bundle for ${projectName} is ready.`,
      `Package: ${packageName}`,
      `Target: ${targetFramework}`,
      `Converted items included: ${includedCount}`,
      ...(excludedItems.length
        ? ['', 'Not included:', ...excludedItems.map((i) => `- ${i.name}: ${i.reason}`)]
        : []),
      ...(notes ? ['', 'Notes from the conversion team:', notes] : []),
      '',
      `Partner Download Center: ${portalUrl}`,
    ].join('\n');

    if (!this.transporter) {
      this.logger.warn(`[EMAIL SKIPPED - No SMTP] To: ${to} | Subject: ${subject}`);
      return false;
    }

    await this.transporter.sendMail({ from: this.fromAddress, to, subject, html, text });
    this.logger.log(`Export notification sent to ${to} for ${packageName}`);
    return true;
  }

  /** Notify customer when an electronic contract has been signed and invoice is issued */
  async sendContractSignedNotification(params: {
    to: string;
    customerName: string;
    contractNumber: string;
    totalValueVnd: number;
    invoiceNumber: string;
    paymentUrl: string;
  }): Promise<boolean> {
    const esc = (value?: string) =>
      (value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const subject = `[ALSM Enterprise] Electronic Contract ${params.contractNumber} Signed Successfully`;
    const formattedAmount = (params.totalValueVnd || 0).toLocaleString('en-US');

    const html = `<!DOCTYPE html>
<html>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;margin:0;padding:24px;background:#F0F4F8;color:#091E42;">
  <div style="max-width:600px;margin:0 auto;background:#fff;border-radius:12px;border:1px solid #D9E2EC;overflow:hidden;box-shadow:0 4px 12px rgba(9,30,66,0.06);">
    <div style="background:#244A70;padding:28px 32px;color:#fff;">
      <h2 style="margin:0;font-size:20px;font-weight:700;">Electronic Contract Signed Successfully</h2>
      <p style="margin:6px 0 0;font-size:13px;opacity:0.9;">Contract Number: ${esc(params.contractNumber)}</p>
    </div>
    <div style="padding:32px;">
      <p style="margin:0 0 16px;font-size:14px;line-height:1.6;">Dear <strong>${esc(params.customerName)}</strong>,</p>
      <p style="margin:0 0 20px;font-size:14px;line-height:1.6;">
        Your electronic modernization contract has been verified and signed successfully in compliance with applicable legal and cryptographic security standards.
      </p>
      <div style="background:#F7F9FC;border:1px solid #E2E8F0;border-radius:8px;padding:20px;margin-bottom:24px;">
        <table width="100%" style="font-size:13px;line-height:1.8;">
          <tr>
            <td style="color:#6B778C;width:40%;">Contract Number:</td>
            <td style="font-weight:700;color:#091E42;">${esc(params.contractNumber)}</td>
          </tr>
          <tr>
            <td style="color:#6B778C;">Issued Invoice Number:</td>
            <td style="font-weight:700;color:#244A70;">${esc(params.invoiceNumber)}</td>
          </tr>
          <tr>
            <td style="color:#6B778C;">Total Payment Amount:</td>
            <td style="font-weight:700;color:#00875A;font-size:15px;">${formattedAmount} VND</td>
          </tr>
          <tr>
            <td style="color:#6B778C;">Verification Method:</td>
            <td style="color:#091E42;">Digital Electronic Signature &amp; SHA-256 Cryptographic Certificate</td>
          </tr>
        </table>
      </div>
      <div style="text-align:center;margin:32px 0;">
        <a href="${esc(params.paymentUrl)}" style="display:inline-block;background:#244A70;color:#fff;font-size:15px;font-weight:700;text-decoration:none;padding:12px 32px;border-radius:8px;box-shadow:0 2px 4px rgba(36,74,112,0.2);">
          View Invoice &amp; Pay by Bank Transfer
        </a>
      </div>
      <p style="margin:0;font-size:12px;color:#6B778C;line-height:1.5;">
        * As soon as the system confirms your invoice payment, your organization account on <strong>ALSM Partner Portal (Web 3)</strong> will be automatically activated with your contract quota.
      </p>
    </div>
    <div style="background:#F7F9FC;border-top:1px solid #D9E2EC;padding:16px;text-align:center;font-size:11px;color:#6B778C;">
      ALSM Enterprise Platform — Comprehensive Legacy Software Modernization Platform.
    </div>
  </div>
</body>
</html>`;

    if (!this.transporter) {
      this.logger.warn(`[EMAIL SKIPPED - No SMTP] To: ${params.to} | Subject: ${subject}`);
      return false;
    }
    await this.transporter.sendMail({ from: this.fromAddress, to: params.to, subject, html });
    this.logger.log(`Contract signed notification email sent to ${params.to}`);
    return true;
  }

  /** Notify customer when their Web 3 Partner Portal workspace and contract quotas are activated */
  async sendWeb3ActivationNotification(params: {
    to: string;
    companyName: string;
    contractNumber: string;
    serviceMode: string;
    screensQuota: number;
    portalUrl: string;
  }): Promise<boolean> {
    const esc = (value?: string) =>
      (value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const subject = `[ALSM Partner Portal] Congratulations! ${params.companyName} Account Activated`;
    const modeLabel =
      params.serviceMode === 'ALSM_MANAGED' || params.serviceMode === 'WE_CONVERT_FOR_YOU'
        ? 'Managed Modernization Services'
        : params.serviceMode === 'HYBRID'
        ? 'Enterprise Hybrid Modernization Model'
        : 'Platform-Based Modernization Workspace';

    const html = `<!DOCTYPE html>
<html>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;margin:0;padding:24px;background:#F0F4F8;color:#091E42;">
  <div style="max-width:600px;margin:0 auto;background:#fff;border-radius:12px;border:1px solid #D9E2EC;overflow:hidden;box-shadow:0 4px 12px rgba(9,30,66,0.06);">
    <div style="background:#244A70;padding:28px 32px;color:#fff;">
      <h2 style="margin:0;font-size:20px;font-weight:700;">Web 3 Partner Portal Account Activated</h2>
      <p style="margin:6px 0 0;font-size:13px;opacity:0.9;">Organization: ${esc(params.companyName)}</p>
    </div>
    <div style="padding:32px;">
      <p style="margin:0 0 16px;font-size:14px;line-height:1.6;">Dear <strong>${esc(params.companyName)}</strong>,</p>
      <p style="margin:0 0 20px;font-size:14px;line-height:1.6;">
        ALSM confirms that your contract and payment have been completed. Your workspace on <strong>ALSM Web 3 Partner Portal</strong> has been automatically provisioned and activated with full permissions.
      </p>
      <div style="background:#F7F9FC;border:1px solid #E2E8F0;border-radius:8px;padding:20px;margin-bottom:24px;">
        <table width="100%" style="font-size:13px;line-height:1.8;">
          <tr>
            <td style="color:#6B778C;width:40%;">Contract Number:</td>
            <td style="font-weight:700;color:#091E42;">${esc(params.contractNumber)}</td>
          </tr>
          <tr>
            <td style="color:#6B778C;">Service Mode:</td>
            <td style="font-weight:700;color:#244A70;">${modeLabel}</td>
          </tr>
          <tr>
            <td style="color:#6B778C;">Screen Quota:</td>
            <td style="font-weight:700;color:#00875A;font-size:14px;">${params.screensQuota} modernized screens</td>
          </tr>
          <tr>
            <td style="color:#6B778C;">Administrator Role:</td>
            <td style="font-weight:700;color:#091E42;">ORGANIZATION_OWNER</td>
          </tr>
          <tr>
            <td style="color:#6B778C;">System Status:</td>
            <td style="font-weight:700;color:#00875A;">ACTIVE • Ready for Conversion</td>
          </tr>
        </table>
      </div>
      <div style="text-align:center;margin:32px 0;">
        <a href="${esc(params.portalUrl)}" style="display:inline-block;background:#244A70;color:#fff;font-size:15px;font-weight:700;text-decoration:none;padding:12px 32px;border-radius:8px;box-shadow:0 2px 4px rgba(36,74,112,0.2);">
          Sign In to ALSM Partner Portal (Web 3)
        </a>
      </div>
      <p style="margin:0;font-size:12px;color:#6B778C;line-height:1.5;">
        * You do not need to re-sign your contract on Web 3. All contract details and quotas have been synchronized automatically.
      </p>
    </div>
    <div style="background:#F7F9FC;border-top:1px solid #D9E2EC;padding:16px;text-align:center;font-size:11px;color:#6B778C;">
      ALSM Enterprise Platform — Comprehensive Legacy Software Modernization Platform.
    </div>
  </div>
</body>
</html>`;

    if (!this.transporter) {
      this.logger.warn(`[EMAIL SKIPPED - No SMTP] To: ${params.to} | Subject: ${subject}`);
      return false;
    }
    await this.transporter.sendMail({ from: this.fromAddress, to: params.to, subject, html });
    this.logger.log(`Web 3 Activation notification email sent to ${params.to}`);
    return true;
  }

  /** Send a payment reminder email before/on stage due date based on contract billingTerms.reminderDays. */
  async sendPaymentDueReminderEmail(params: {
    to: string;
    customerName: string;
    contractNumber: string;
    stageName: string;
    amountVnd: number;
    dueDate: string;
    daysUntilDue: number;
    contractUrl: string;
  }): Promise<boolean> {
    const esc = (value?: string) =>
      (value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const dueLabel =
      params.daysUntilDue === 0
        ? 'Payment due today'
        : `${params.daysUntilDue} day(s) until payment is due`;

    const subject = `[ALSM] Payment reminder (${dueLabel}) · ${params.contractNumber}`;
    const formattedAmount = `${Math.round(params.amountVnd).toLocaleString('vi-VN')} VND`;
    const html = `<!DOCTYPE html>
<html>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;margin:0;padding:24px;background:#F0F4F8;color:#091E42;">
  <div style="max-width:600px;margin:0 auto;background:#fff;border-radius:12px;border:1px solid #D9E2EC;overflow:hidden;">
    <div style="background:#244A70;padding:24px 28px;color:#fff;">
      <h2 style="margin:0;font-size:18px;font-weight:700;">Contract Payment Reminder</h2>
      <p style="margin:6px 0 0;font-size:13px;opacity:0.9;">Contract ${esc(params.contractNumber)}</p>
    </div>
    <div style="padding:28px;">
      <p style="margin:0 0 14px;font-size:14px;">Dear <strong>${esc(params.customerName)}</strong>,</p>
      <p style="margin:0 0 18px;font-size:14px;line-height:1.6;">
        ALSM would like to remind you of the payment schedule for installment <strong>${esc(params.stageName)}</strong> under contract <strong>${esc(params.contractNumber)}</strong>:
      </p>
      <div style="background:#F7F9FC;border:1px solid #E2E8F0;border-radius:8px;padding:16px;margin-bottom:20px;">
        <table width="100%" style="font-size:13px;line-height:1.8;">
          <tr><td style="color:#6B778C;width:40%;">Installment:</td><td style="font-weight:700;">${esc(params.stageName)}</td></tr>
          <tr><td style="color:#6B778C;">Amount:</td><td style="font-weight:700;color:#00875A;">${formattedAmount}</td></tr>
          <tr><td style="color:#6B778C;">Due date:</td><td style="font-weight:700;">${esc(params.dueDate)} (${esc(dueLabel)})</td></tr>
        </table>
      </div>
      <div style="text-align:center;margin:24px 0;">
        <a href="${esc(params.contractUrl)}" style="display:inline-block;background:#244A70;color:#fff;font-size:14px;font-weight:700;text-decoration:none;padding:11px 26px;border-radius:8px;">
          View &amp; Pay Contract
        </a>
      </div>
    </div>
  </div>
</body>
</html>`;

    if (!this.transporter) {
      this.logger.warn(`[EMAIL SKIPPED - No SMTP] To: ${params.to} | Subject: ${subject}`);
      return false;
    }
    await this.transporter.sendMail({ from: this.fromAddress, to: params.to, subject, html });
    this.logger.log(`Payment due reminder email sent to ${params.to} (${params.contractNumber})`);
    return true;
  }

  /** Send a 6-digit OTP to verify customer electronic contract signing when SMS gateway is not active. */
  async sendContractSigningOtpEmail(params: {
    to: string;
    customerName: string;
    contractNumber: string;
    code: string;
    expiresMinutes?: number;
  }): Promise<boolean> {
    const esc = (value?: string) =>
      (value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const expires = params.expiresMinutes ?? 5;
    const subject = `[ALSM] OTP to confirm signing of contract ${params.contractNumber}`;
    const html = `<!DOCTYPE html>
<html>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;margin:0;padding:24px;background:#F0F4F8;color:#091E42;">
  <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:12px;border:1px solid #D9E2EC;overflow:hidden;">
    <div style="background:#244A70;padding:22px 28px;color:#fff;">
      <h2 style="margin:0;font-size:18px;font-weight:700;">Electronic Contract Signing Verification</h2>
      <p style="margin:6px 0 0;font-size:13px;opacity:0.9;">Contract ${esc(params.contractNumber)}</p>
    </div>
    <div style="padding:28px;">
      <p style="margin:0 0 14px;font-size:14px;">Dear <strong>${esc(params.customerName)}</strong>,</p>
      <p style="margin:0 0 16px;font-size:14px;line-height:1.6;">
        Please enter the 6-digit OTP below to complete electronic signing verification for contract <strong>${esc(params.contractNumber)}</strong>:
      </p>
      <div style="background:#F7F9FC;border:1px dashed #94A3B8;border-radius:10px;padding:18px;text-align:center;margin:20px 0;">
        <div style="font-size:30px;font-weight:800;letter-spacing:8px;font-family:monospace;color:#244A70;">${esc(params.code)}</div>
        <div style="font-size:12px;color:#64748B;margin-top:8px;">This code is valid for ${expires} minutes. Do not share it with anyone.</div>
      </div>
    </div>
  </div>
</body>
</html>`;

    if (!this.transporter) {
      throw new Error('SMTP_NOT_CONFIGURED: Cannot deliver contract signing OTP email.');
    }
    try {
      await this.transporter.sendMail({ from: this.fromAddress, to: params.to, subject, html });
      this.logger.log(`Contract signing OTP email sent to ${params.to} (${params.contractNumber})`);
      return true;
    } catch (error) {
      this.logger.error(
        `Failed to send contract signing OTP email to ${params.to} (${params.contractNumber}): ${(error as Error).message}`,
      );
      throw error;
    }
  }
}
