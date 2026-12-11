import log from 'electron-log';
import type { EmailService } from './email-service';
import type { TriageResult, TriageCategory, TriageAction } from './email-types';

const TRIAGE_SYSTEM_PROMPT = `You are an email triage assistant. Analyze the email and classify it into exactly one category:
- urgent: requires immediate action (e.g., production incident, security alert, time-sensitive request)
- important: needs a response but not time-critical (e.g., project discussion, request for info)
- normal: routine correspondence (e.g., FYI threads, status updates)
- newsletter: marketing emails, digests, automated notifications
- spam: unsolicited or clearly unwanted

Also suggest actions from: flag_urgent, auto_reply_draft, auto_tag, auto_archive, mark_read, flag_spam
And provide relevant tags (e.g., work, finance, project-name, personal).

Respond in JSON format:
{"category":"...","confidence":0.0-1.0,"suggestedActions":["..."],"summary":"one-line summary","tags":["..."]}`;

const SUMMARIZE_SYSTEM_PROMPT = `Summarize the following email in 1-2 sentences. Focus on what action is needed, if any. Be concise.`;

const REPLY_DRAFT_SYSTEM_PROMPT = `You are drafting a professional email reply. Based on the original email, write a concise, appropriate response. Match the tone and formality of the original. Be brief but complete.`;

function selectTriagePrompt(emailContent: string): string {
  const truncated = emailContent.slice(0, 4000);
  return `${TRIAGE_SYSTEM_PROMPT}\n\nEmail:\n${truncated}`;
}

async function callLLM(
  providers: any,
  prompt: string,
  systemPrompt: string,
  maxTokens: number = 500,
): Promise<string | null> {
  if (!providers) {
    log.warn('[EmailTriage] LLM providers not configured — triage/summarize/reply unavailable. Configure a provider in Settings.');
    return null;
  }

  try {
    if (typeof providers.complete === 'function') {
      const result = await providers.complete({
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: prompt },
        ],
        maxTokens,
        temperature: 0.1,
      });
      return result?.content || result?.text || null;
    }

    // ProviderRegistry integration: resolve active default provider + model and stream chat().
    if (typeof providers.getProvider === 'function' && typeof providers.getSettings === 'function') {
      const settings = providers.getSettings();
      const enabledIds: string[] = typeof providers.getEnabledProviderIds === 'function'
        ? providers.getEnabledProviderIds()
        : [];
      const providerId = (settings?.defaultProvider && enabledIds.includes(settings.defaultProvider))
        ? settings.defaultProvider
        : enabledIds[0];
      if (!providerId) {
        log.warn('[EmailTriage] No enabled AI provider available in ProviderRegistry.');
        return null;
      }
      const provider = providers.getProvider(providerId);
      if (!provider || typeof provider.chat !== 'function') return null;

      let model = settings?.defaultModel || '';
      if (!model && typeof providers.getProviderModels === 'function') {
        const models = providers.getProviderModels(providerId);
        model = models?.[0]?.id || '';
      }
      if (!model && typeof providers.getAllModels === 'function') {
        const allModels = providers.getAllModels();
        model = allModels?.[0]?.id || '';
      }
      if (!model) {
        log.warn(`[EmailTriage] No model configured for provider ${providerId}.`);
        return null;
      }

      let text = '';
      for await (const chunk of provider.chat({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: prompt },
        ],
        maxTokens,
        temperature: 0.1,
      })) {
        if (chunk?.text) text += chunk.text;
        else if (chunk?.type === 'text' && typeof chunk.content === 'string') text += chunk.content;
      }
      return text.trim() || null;
    }

    log.warn('[EmailTriage] Unsupported providers object passed to EmailService.');
    return null;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`[EmailTriage] LLM call failed: ${msg}`);
    return null;
  }
}

function parseTriageResponse(raw: string | null): TriageResult | null {
  if (!raw) return null;

  try {
    const cleaned = raw.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
    const parsed = JSON.parse(cleaned);

    const validCategories: TriageCategory[] = ['urgent', 'important', 'normal', 'newsletter', 'spam'];
    const validActions: TriageAction[] = ['flag_urgent', 'auto_reply_draft', 'auto_tag', 'auto_archive', 'mark_read', 'flag_spam'];

    const category = validCategories.includes(parsed.category) ? parsed.category : 'normal';
    const confidence = typeof parsed.confidence === 'number' ? Math.max(0, Math.min(1, parsed.confidence)) : 0.5;
    const suggestedActions = (parsed.suggestedActions || []).filter((a: string) => validActions.includes(a as TriageAction));
    const summary = typeof parsed.summary === 'string' ? parsed.summary : '';
    const tags = (parsed.tags || []).filter((t: unknown) => typeof t === 'string');

    return { uid: '', category, confidence, suggestedActions, summary, tags };
  } catch {
    log.warn('[EmailTriage] Failed to parse triage response');
    return null;
  }
}

export async function triageEmails(
  service: EmailService,
  accountId: string,
  folder: string,
  uids: string[],
  providers: any,
): Promise<TriageResult[]> {
  const results: TriageResult[] = [];

  for (const uid of uids) {
    try {
      const email = await service.getEmail(accountId, folder, uid);
      const content = `Subject: ${email.subject}\nFrom: ${email.from.address}\nDate: ${email.date}\n\n${email.textBody.slice(0, 4000)}`;

      const raw = await callLLM(providers, content, TRIAGE_SYSTEM_PROMPT);
      const triage = parseTriageResponse(raw);

      if (triage) {
        triage.uid = uid;
        results.push(triage);
      } else {
        results.push({
          uid,
          category: 'normal',
          confidence: 0.3,
          suggestedActions: ['mark_read'],
          summary: email.subject || '(no subject)',
          tags: [],
        });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[EmailTriage] Failed to triage UID ${uid}: ${msg}`);
      results.push({
        uid,
        category: 'normal',
        confidence: 0,
        suggestedActions: [],
        summary: 'Triage failed',
        tags: [],
      });
    }
  }

  return results;
}

export async function summarizeEmail(
  service: EmailService,
  accountId: string,
  folder: string,
  uid: string,
  providers: any,
): Promise<string> {
  try {
    const email = await service.getEmail(accountId, folder, uid);
    const content = `Subject: ${email.subject}\nFrom: ${email.from.address}\n\n${email.textBody.slice(0, 3000)}`;
    const summary = await callLLM(providers, content, SUMMARIZE_SYSTEM_PROMPT, 200);
    return summary || email.subject || '(no summary available)';
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`[EmailTriage] Summarize failed: ${msg}`);
    return '(summary unavailable)';
  }
}

export async function generateReplyDraft(
  service: EmailService,
  accountId: string,
  folder: string,
  uid: string,
  providers: any,
): Promise<string> {
  try {
    const email = await service.getEmail(accountId, folder, uid);
    const latestReply = email.thread?.messages?.[0]?.bodyHtml || email.textBody;
    const content = `Original email:\nSubject: ${email.subject}\nFrom: ${email.from.address}\n\n${latestReply.slice(0, 3000)}`;
    const draft = await callLLM(providers, content, REPLY_DRAFT_SYSTEM_PROMPT, 800);
    return draft || '(reply draft unavailable)';
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`[EmailTriage] Reply draft failed: ${msg}`);
    return '(reply draft unavailable)';
  }
}