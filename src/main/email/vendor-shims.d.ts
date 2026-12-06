/**
 * Minimal ambient module declaration for mailparser.
 *
 * mailparser ships no types and has no @types package, so the MODULE is
 * declared here (type-only, emits no JS) so the real
 * `import { simpleParser } from 'mailparser'` in email-service.ts both
 * type-checks under `strict` AND binds at runtime.
 *
 * NOTE: nodemailer is intentionally NOT declared here. As of nodemailer v10 the
 * package is written in TypeScript and ships its own type definitions, so a
 * hand-rolled `declare module 'nodemailer'` would collide with the bundled
 * declarations ("conflicting declarations"). email-service.ts imports
 * `createTransport` from the package's own types instead.
 */

declare module 'mailparser' {
  export interface Address { name: string; address: string }
  export interface ParsedMail {
    subject?: string;
    from?: { text: string; html?: string; value: Address[] };
    to?: { text: string; html?: string; value: Address[] };
    cc?: { text: string; html?: string; value: Address[] };
    bcc?: { text: string; html?: string; value: Address[] };
    date?: Date;
    messageId?: string;
    inReplyTo?: string;
    references?: string | string[];
    text?: string;
    html?: string;
    attachments?: Array<{ filename?: string; contentType: string; content: Buffer; size: number }>;
  }
  export function simpleParser(source: Buffer | string, options?: { keepCcidLinks?: boolean }): Promise<ParsedMail>;
}
