import { Injectable, Logger } from '@nestjs/common';
import { gmail_v1, google } from 'googleapis';
import { bewaarMail, isProductie, omgevingMelding } from '../common/omgeving';
import { GoogleServiceAccount, laadGoogleCredentials, maakGoogleAuthClient } from './google.credentials';

/**
 * Verstuurt e-mail via de Gmail API, namens GOOGLE_ADMIN_EMAIL.
 *
 * Vereist dat het service account domain-wide delegation heeft voor de scope
 * https://www.googleapis.com/auth/gmail.send.
 */
@Injectable()
export class GoogleMailService {
  private readonly logger = new Logger(GoogleMailService.name);
  private readonly credentials: GoogleServiceAccount | undefined = laadGoogleCredentials();

  constructor() {
    this.logger.log(omgevingMelding());
  }

  /** Gmail client die namens GOOGLE_ADMIN_EMAIL mag versturen */
  private async getGmailApi(): Promise<gmail_v1.Gmail> {
    const authClient = maakGoogleAuthClient(
      this.credentials,
      ['https://www.googleapis.com/auth/gmail.send'],
      process.env.GOOGLE_ADMIN_EMAIL,
    );

    return google.gmail({ version: 'v1', auth: authClient });
  }

  /** De Gmail API verwacht het bericht als base64url (RFC 4648 §5) zonder padding */
  private base64UrlEncode(str: string): string {
    return Buffer.from(str)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  }

  /**
   * Verstuurt een HTML e-mail. Buiten productie (NODE_ENV) wordt de mail opgeslagen als
   * HTML bestand in MAIL_LOG_DIR.
   */
  async sendHtmlEmail({
    to,
    subject,
    html,
    cc,
    bcc,
  }: {
    to?: string;
    subject: string;
    html: string;
    cc?: string[];
    bcc?: string[];
  }): Promise<void> {
    if (!isProductie()) {
      this.logger.log(bewaarMail({ from: process.env.GOOGLE_ADMIN_EMAIL, to, cc, bcc, subject, html }));
      return;
    }

    const gmail = await this.getGmailApi();
    const headers = [`From: ${process.env.GOOGLE_ADMIN_EMAIL}`];

    if (to) headers.push(`To: ${to}`);
    if (cc?.length) headers.push(`Cc: ${cc.join(', ')}`);
    if (bcc?.length) headers.push(`Bcc: ${bcc.join(', ')}`);

    headers.push(`Subject: ${subject}`);
    headers.push('MIME-Version: 1.0');
    headers.push('Content-Type: text/html; charset=UTF-8');

    // Ruw RFC 2822 bericht: headers, lege regel, body
    const raw = this.base64UrlEncode(`${headers.join('\n')}\n\n${html}`);

    await gmail.users.messages.send({
      userId: 'me',
      requestBody: { raw },
    });
  }
}
