// Sends alerts to the Discord webhook from DISCORD_WEBHOOK_URL. Without the
// URL nothing is sent. A failed send is logged and never fails a deploy.
// Goes through safeFetch: the URL is checked, pinned and never redirected.
import { safeFetch } from './net/safe-fetch';

const MAX = 1900; // Discord allows 2000 characters per message

/** Sends one message. Returns whether Discord took it (false also when no webhook is set). */
export async function notifyDiscord(text: string, log: (line: string) => void = console.log): Promise<boolean> {
  const url = process.env.DISCORD_WEBHOOK_URL;
  if (!url) return false;
  try {
    const res = await safeFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // No pings from text that quotes a log line or a branch name.
      body: JSON.stringify({ content: text.slice(0, MAX), allowed_mentions: { parse: [] } }),
    });
    if (!res.ok) log(`discord alert failed: HTTP ${res.status}`);
    return res.ok;
  } catch (e) {
    log(`discord alert failed: ${(e as Error).message}`);
    return false;
  }
}

/** The message for a failed deploy. The error is cut short; it is a line from the engine, not a log dump. */
export function deployFailedText(project: string, service: string, tag: string, error: string | null | undefined): string {
  const reason = (error ?? 'no reason given').split('\n')[0]?.slice(0, 300) ?? '';
  return `Deploy failed: ${project}/${service} (${tag})\n${reason}`;
}
