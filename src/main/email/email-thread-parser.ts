import { type ThreadMessage } from './email-types';

const WROTE = `(?:wrote|écrit|escribió|scrisse|schrieb|skrev|schreef|napisał|написал|napsal|написа|έγραψε|katselivat|napisao|написав|napisała|napisali|hat geschrieben|kirjoitti|написала|escreveu)`;

const FROM = `(?:From|Från|Von|De|Da|От|Od|Van|差出人|发件人|寄件人|Lähettäjä|Avsender|Pošiljatelj|Frá)`;

const SENT = `(?:Sent|Skickat|Gesendet|Envoy[ée]|Inviato|Enviado|Verzonden|Отправлено|Wysłane|Date|送信日時|发送时间|寄件日期|Sendt|Lähetetty|Tarih|Datum|Data)`;

const SUBJ = `(?:Subject|Ämne|Betreff|Objet|Oggetto|Asunto|Onderwerp|Тема|Temat|件名|主题|主旨|Emne|Aihe|Konu)`;

const TO_RE = `(?:To|Till|An|À|A|Voor|Para|Naar|Кому|Do|宛先|收件人|Komu)`;

const CCBCC = `(?:Cc|Bcc|Kopie|Skrytá kopie|Копия)`;

const ORIG_RE = new RegExp(
  `(?:^|\\n)[\\s>]*[-_=]{3,}\\s*(?:Original\\s+Message|Forwarded\\s+message|` +
  `Ursprüngliche\\s+Nachricht|` +
  `Mensaje\\s+original|Messaggio\\s+originale|Message\\s+d['']origine|` +
  `Oorspronkelijk\\s+bericht|Original\\s+meddelande|原文|原始邮件|転送)` +
  `\\s*[-_=]{3,}`,
  'im',
);

const WROTE_LINE_RE = new RegExp(`^\\s*On\\s.+?\\s${WROTE}\\s*:\\s*$`, 'im');

const OUTLOOK_HEADER_RE = new RegExp(
  `${FROM}\\s*:\\s*[^\\n]+\\s*\\n\\s*(?:.+\\n)?${SENT}\\s*:\\s*[^\\n]+\\s*\\n`,
  'im',
);

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function stripHtmlTags(html: string): string {
  return html.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();
}

function splitPlainTextByQuotedLines(text: string): ThreadMessage[] {
  const lines = text.split('\n');
  const messages: ThreadMessage[] = [];
  let currentLevel = 0;
  let currentBody: string[] = [];

  for (const line of lines) {
    const quotedMatch = line.match(/^(>+)\s?(.*)$/);
    if (quotedMatch) {
      const level = quotedMatch[1].length;
      const content = quotedMatch[2];
      if (level !== currentLevel && currentBody.length > 0) {
        messages.push({
          level: currentLevel,
          bodyHtml: escapeHtml(currentBody.join('\n').trim()),
          meta: null,
        });
        currentBody = [];
      }
      currentLevel = level;
      currentBody.push(content);
    } else {
      if (currentLevel > 0 && currentBody.length > 0) {
        messages.push({
          level: currentLevel,
          bodyHtml: escapeHtml(currentBody.join('\n').trim()),
          meta: null,
        });
        currentBody = [];
      }
      currentLevel = 0;
      currentBody.push(line);
    }
  }

  if (currentBody.length > 0) {
    messages.push({
      level: currentLevel,
      bodyHtml: escapeHtml(currentBody.join('\n').trim()),
      meta: null,
    });
  }

  return messages.length > 0 ? messages : [{ level: 0, bodyHtml: escapeHtml(text.trim()), meta: null }];
}

function parseHtmlBlockquotes(html: string): ThreadMessage[] {
  const messages: ThreadMessage[] = [];

  const bqRegex = /<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi;
  const bqMatches = [...html.matchAll(bqRegex)];

  if (bqMatches.length === 0) {
    return [];
  }

  const beforeBq = html.slice(0, bqMatches[0].index).trim();
  if (beforeBq) {
    messages.push({ level: 0, bodyHtml: beforeBq, meta: null });
  }

  for (let i = 0; i < bqMatches.length; i++) {
    const bqContent = bqMatches[i][1].trim();
    const level = i + 1;
    const attributionMatch = bqContent.match(
      new RegExp(`^(.+?)\\s*(?:${WROTE}|wrote)\\s*:?\\s*$`, 'im'),
    );

    messages.push({
      level,
      bodyHtml: bqContent,
      meta: attributionMatch ? attributionMatch[1].trim() : null,
    });
  }

  return messages;
}

export function parseThread(rawContent: string): { messages: ThreadMessage[]; subject: string; participants: string[] } {
  const isHtml = /<html[\s>]/i.test(rawContent) || /<div[\s>]/i.test(rawContent) || /<p[\s>]/i.test(rawContent);

  let messages: ThreadMessage[];

  if (isHtml) {
    const bqParsed = parseHtmlBlockquotes(rawContent);
    if (bqParsed.length > 0) {
      messages = bqParsed;
    } else {
      const plainText = stripHtmlTags(rawContent);
      messages = splitPlainTextByQuotedLines(plainText);
    }
  } else {
    messages = splitPlainTextByQuotedLines(rawContent);
  }

  messages = messages.filter(m => m.bodyHtml.trim().length > 0);

  if (messages.length === 0) {
    messages = [{ level: 0, bodyHtml: isHtml ? rawContent : escapeHtml(rawContent), meta: null }];
  }

  const participants: string[] = [];
  const subject = '';

  return { messages, subject, participants };
}

export function extractLatestReply(rawContent: string): string {
  const { messages } = parseThread(rawContent);
  const topLevel = messages.filter(m => m.level === 0);
  if (topLevel.length > 0) {
    return stripHtmlTags(topLevel[0].bodyHtml).trim();
  }
  return stripHtmlTags(messages[0]?.bodyHtml || '').trim();
}

export function detectMultilingualReply(body: string): { isReply: boolean; language: string } {
  const replyIndicators = [
    WROTE_LINE_RE,
    ORIG_RE,
    OUTLOOK_HEADER_RE,
  ];

  for (const re of replyIndicators) {
    if (re.test(body)) {
      const cjkMatch = body.match(/[\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af]/);
      const language = cjkMatch
        ? (body.match(/[\u3040-\u309f\u30a0-\u30ff]/) ? 'ja' : body.match(/[\uac00-\ud7af]/) ? 'ko' : 'zh')
        : 'en';

      return { isReply: true, language };
    }
  }

  return { isReply: false, language: 'en' };
}