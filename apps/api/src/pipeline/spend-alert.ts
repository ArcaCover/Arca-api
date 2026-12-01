import type { ApifySpendRecord } from '../repositories/types.js';
import { SPEND_WINDOW_MS, committedUsd } from './apify-client.js';
import type { ScanCost } from './scan-cost.js';

/** The tag CloudWatch's metric filters look for (infra/aws, SPEND_ALARMS). One line per crossing, never a key or an email. */
export const SPEND_ALERT_TAG = '[spend-alert]';
const WINDOW_ROWS = 1000;

export type SpendAlertOptions = {
  /** USD of Apify runs over the last 24 hours that raises the alert. Null: no Apify alert. */
  apifyUsd: number | null;
  /** OpenAI tokens (input + output) over the last 24 hours that raises the alert. Null: no OpenAI alert. */
  openAiTokens: number | null;
  /** The Apify ledger's rows since a moment, as the spend ceiling reads them. */
  recentApifyRuns: (since: string, limit: number) => Promise<ApifySpendRecord[]>;
  now?: () => number;
  log?: (line: string) => void;
};

/**
 * Watches what the scans spend and tells the admins once a day's spend passes a threshold (the security review of
 * 2026-12-01: an alert, on purpose not a limit; a scan is never refused here). Apify is read from the run ledger, which
 * survives restarts; OpenAI has no ledger, so its tokens are added up in this process. Each provider alerts at most once
 * per 24 hours: the line raises a CloudWatch alarm whose topic mails the admins.
 */
export class SpendWatch {
  private readonly tokens: Array<{ at: number; tokens: number }> = [];
  private readonly lastAlert = { apify: Number.NEGATIVE_INFINITY, openai: Number.NEGATIVE_INFINITY };
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(private readonly options: SpendAlertOptions) {
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (line => console.warn(line));
  }

  /** Called once per finished pipeline run with what it spent. Never throws: a watch that fails must not fail a scan. */
  async record(cost: ScanCost): Promise<void> {
    const now = this.now();
    try { this.checkOpenAi(cost, now); } catch { /* Counting in memory cannot fail in practice; the scan goes on regardless. */ }
    try { await this.checkApify(now); } catch (error) {
      console.error(`[spend-alert] Apify spend could not be read: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown error'}`);
    }
  }

  private checkOpenAi(cost: ScanCost, now: number) {
    if (this.options.openAiTokens === null) return;
    const used = (cost.openai.inputTokens ?? 0) + (cost.openai.outputTokens ?? 0);
    if (used > 0) this.tokens.push({ at: now, tokens: used });
    while (this.tokens.length && this.tokens[0]!.at <= now - SPEND_WINDOW_MS) this.tokens.shift();
    const total = this.tokens.reduce((sum, item) => sum + item.tokens, 0);
    if (total >= this.options.openAiTokens && now - this.lastAlert.openai >= SPEND_WINDOW_MS) {
      this.lastAlert.openai = now;
      this.log(`${SPEND_ALERT_TAG} openai ${JSON.stringify({ windowHours: 24, tokens: total, threshold: this.options.openAiTokens })}`);
    }
  }

  private async checkApify(now: number) {
    if (this.options.apifyUsd === null || now - this.lastAlert.apify < SPEND_WINDOW_MS) return;
    const rows = await this.options.recentApifyRuns(new Date(now - SPEND_WINDOW_MS).toISOString(), WINDOW_ROWS);
    const usd = Math.round(rows.reduce((sum, row) => sum + committedUsd(row, now), 0) * 100) / 100;
    // A full page of rows is itself a day out of the ordinary: alert on it even if the sum looks small.
    if (usd >= this.options.apifyUsd || rows.length >= WINDOW_ROWS) {
      this.lastAlert.apify = now;
      this.log(`${SPEND_ALERT_TAG} apify ${JSON.stringify({ windowHours: 24, usd, runs: rows.length, threshold: this.options.apifyUsd })}`);
    }
  }
}
