import fs from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config.js';
import type { SettingsService } from './settings.js';

export interface SmsMessage {
  /** E.164, e.g. +447700900123 */
  to: string;
  content: string;
}
export interface SmsResult {
  /** Provider's id for the message, when it gives one. */
  id: string | null;
  /** Provider's status word at hand-over (e.g. "queued"). Acceptance by the provider is not delivery to the handset. */
  status: string;
}
export interface SmsSender {
  send(msg: SmsMessage): Promise<SmsResult>;
  describe(): string;
}

/** A failure that is safe to show to staff: never contains the API key or the message content. */
export class SmsError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
  }
}

/** In-memory sink for tests. */
export class MemorySms implements SmsSender {
  sent: SmsMessage[] = [];
  failNext: Error | null = null;
  async send(msg: SmsMessage): Promise<SmsResult> {
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw e;
    }
    this.sent.push(msg);
    return { id: `memory-${this.sent.length}`, status: 'queued' };
  }
  describe() {
    return 'memory';
  }
}

/** Writes each text to a file: a development sink that can never reach a real phone. */
export class FileSms implements SmsSender {
  constructor(private readonly dir: string) {}
  async send(msg: SmsMessage): Promise<SmsResult> {
    await fs.mkdir(this.dir, { recursive: true });
    const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`;
    await fs.writeFile(path.join(this.dir, name), `To: ${msg.to}\n\n${msg.content}\n`, { mode: 0o600 });
    return { id: `file:${name}`, status: 'queued' };
  }
  describe() {
    return `file:${this.dir}`;
  }
}

/** SMTP2GO API hosts by region (developers.smtp2go.com, "send-sms"). */
export const SMTP2GO_HOSTS = {
  global: 'https://api.smtp2go.com/v3',
  eu: 'https://eu-api.smtp2go.com/v3',
  eu2: 'https://eu2-api.smtp2go.com/v3',
  us: 'https://us-api.smtp2go.com/v3',
  au: 'https://au-api.smtp2go.com/v3',
} as const;

const PLAIN: Record<number, string> = {
  401: 'the API key was not accepted',
  402: 'the provider accepted the request but could not send it (check SMS is enabled and in credit on the account)',
  403: 'the API key is not allowed to send text messages',
  429: 'the provider is limiting how fast we can send; wait a minute and try again',
};

/**
 * SMTP2GO SMS: POST {region}/sms/send with the key in the X-Smtp2go-Api-Key header and a JSON body of
 * { destination: [number], content, sender? }. Success is HTTP 200 with data.total_sent and, per
 * message, { destination, message_id, status }. Errors carry error / error_code either at the top
 * level or under data (the provider's own pages show both), so both are read.
 */
export class Smtp2goSms implements SmsSender {
  constructor(
    private readonly settings: SettingsService,
    /** Overrides the regional host; used by tests to point at a local stand-in. */
    private readonly baseUrl?: string,
    private readonly timeoutMs = 10_000,
  ) {}

  async send(msg: SmsMessage): Promise<SmsResult> {
    const s = await this.settings.get('callerCheck');
    const key = await this.settings.getSecret('sms.apiKey');
    if (!key) throw new SmsError('No SMTP2GO API key has been saved', 'not_configured');
    const base = this.baseUrl ?? SMTP2GO_HOSTS[s.apiRegion];
    const body: Record<string, unknown> = { destination: [msg.to], content: msg.content };
    if (s.sender.trim()) body.sender = s.sender.trim();
    let res: Response;
    try {
      res = await fetch(`${base}/sms/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Smtp2go-Api-Key': key },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      const name = (e as { name?: string }).name;
      if (name === 'TimeoutError' || name === 'AbortError') throw new SmsError('the text provider did not answer in time', 'timeout');
      throw new SmsError('the text provider could not be reached from this server (check the firewall allows it)', 'unreachable');
    }
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      /* non-JSON body: handled by status below */
    }
    const j = (json ?? {}) as { error?: unknown; error_code?: unknown; data?: { error?: unknown; error_code?: unknown; total_sent?: unknown; messages?: { message_id?: unknown; status?: unknown }[]; statuses?: Record<string, unknown> } };
    if (!res.ok) {
      const detail = [j.data?.error ?? j.error, j.data?.error_code ?? j.error_code].filter((x): x is string => typeof x === 'string' && x.length > 0).join(' · ');
      const plain = PLAIN[res.status] ?? (res.status >= 500 ? 'the text provider had a problem; try again shortly' : 'the text provider refused the request');
      throw new SmsError(`${plain}${detail ? ` (${detail.slice(0, 200)})` : ''}`, `http_${res.status}`);
    }
    const first = j.data?.messages?.[0];
    const status = typeof first?.status === 'string' ? first.status : Object.keys(j.data?.statuses ?? {})[0] ?? 'accepted';
    // A 200 that sent nothing, or handed back a terminal failure, is still a failure to the person waiting on the phone.
    if ((typeof j.data?.total_sent === 'number' && j.data.total_sent < 1) || ['failed', 'rejected', 'cancelled', 'expired'].includes(status)) {
      throw new SmsError(`the text provider did not accept the message (status: ${status})`, 'not_sent');
    }
    return { id: typeof first?.message_id === 'string' ? first.message_id : null, status };
  }

  describe() {
    return 'smtp2go';
  }
}

/** Texts follow the mail transport: tests and development never reach a real phone. */
export function createSmsSender(config: Config, settings: SettingsService): SmsSender {
  if (config.MAIL_TRANSPORT === 'memory') return new MemorySms();
  if (config.MAIL_TRANSPORT === 'file') return new FileSms(path.join(path.dirname(config.MAIL_FILE_DIR ?? path.join(process.cwd(), 'var', 'mail')), 'sms'));
  return new Smtp2goSms(settings);
}
