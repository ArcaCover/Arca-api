import { describe, expect, it } from 'vitest';
import type { ApifySpendRecord } from '../../src/repositories/types.js';
import { SPEND_ALERT_TAG, SpendWatch } from '../../src/pipeline/spend-alert.js';
import type { ScanCost } from '../../src/pipeline/scan-cost.js';

const HOUR = 60 * 60 * 1000;
const cost = (inputTokens: number, outputTokens = 0): ScanCost => ({
  apify: { started: 0, refused: 0, resumed: 0, chargedUsd: 0, reservedUsd: 0, cachedUsd: 0 },
  openai: { requests: 1, inputTokens, outputTokens }, cacheHits: { apifyRuns: 0, websiteAnalysis: false },
});
const settled = (id: string, costUsd: number): ApifySpendRecord => ({ id, run_id: `run-${id}`, status: 'SUCCEEDED', cost_usd: costUsd,
  reserved_usd: 0.1, accounting_complete: true, expires_at: new Date(0).toISOString() } as ApifySpendRecord);

function watch(options: { apifyUsd?: number | null; openAiTokens?: number | null; runs?: ApifySpendRecord[] }) {
  let now = 1_000 * HOUR;
  const lines: string[] = [];
  const spend = new SpendWatch({ apifyUsd: options.apifyUsd ?? null, openAiTokens: options.openAiTokens ?? null,
    recentApifyRuns: async () => options.runs ?? [], now: () => now, log: line => lines.push(line) });
  return { spend, lines, advance: (ms: number) => { now += ms; } };
}

describe('SpendWatch', () => {
  it('alerts once when a day of OpenAI tokens passes the threshold, and again only a day later', async () => {
    const { spend, lines, advance } = watch({ openAiTokens: 1000 });
    await spend.record(cost(600));
    expect(lines).toEqual([]);
    await spend.record(cost(300, 200));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(new RegExp(`^\\${SPEND_ALERT_TAG} openai `));
    expect(JSON.parse(lines[0]!.replace(/^\S+ openai /, ''))).toEqual({ windowHours: 24, tokens: 1100, threshold: 1000 });
    await spend.record(cost(5000));
    expect(lines).toHaveLength(1);
    advance(25 * HOUR);
    await spend.record(cost(1200));
    expect(lines).toHaveLength(2);
  });

  it('forgets OpenAI tokens older than a day', async () => {
    const { spend, lines, advance } = watch({ openAiTokens: 1000 });
    await spend.record(cost(900));
    advance(25 * HOUR);
    await spend.record(cost(900));
    expect(lines).toEqual([]);
  });

  it('alerts on the Apify ledger once its last day passes the threshold, and never refuses anything', async () => {
    const below = watch({ apifyUsd: 5, runs: [settled('a', 2), settled('b', 2.5)] });
    await below.spend.record(cost(0));
    expect(below.lines).toEqual([]);
    const above = watch({ apifyUsd: 5, runs: [settled('a', 3), settled('b', 2.5)] });
    await above.spend.record(cost(0));
    await above.spend.record(cost(0));
    expect(above.lines).toEqual([`${SPEND_ALERT_TAG} apify {"windowHours":24,"usd":5.5,"runs":2,"threshold":5}`]);
  });

  it('does not throw when the ledger cannot be read', async () => {
    const spend = new SpendWatch({ apifyUsd: 1, openAiTokens: null, recentApifyRuns: async () => { throw new Error('down'); }, log: () => {} });
    await expect(spend.record(cost(0))).resolves.toBeUndefined();
  });
});
