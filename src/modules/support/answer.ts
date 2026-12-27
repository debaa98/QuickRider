import { STATUSES, type Status } from '../orders/stateMachine.js';
import type { LookupResult, OrderFacts } from './tools.js';

const minutes = (n: number) => `${n} minute${n === 1 ? '' : 's'}`;

/** A complete answer written from the facts alone. Used without an LLM, and whenever one is not trusted. */
export function writeAnswer(question: string, facts: LookupResult | null): string {
  if (!facts) {
    return "I can't find any orders on your account yet. If you have an order number, send it to me and I'll look it up.";
  }
  if (!facts.found) return "I can't find that order on your account. Please check the order number and try again.";

  const f = facts;
  const parts = [`Your order from ${f.restaurant} is ${f.status_meaning} (status: ${f.status}).`];
  if (f.status === 'CANCELLED') {
    if (f.cancel_reason) parts.push(`Reason given: ${f.cancel_reason}.`);
    if (f.payment_status === 'REFUND_DUE') parts.push('Your payment is marked for refund.');
    return parts.join(' ');
  }
  if (f.status === 'DELIVERED') {
    if (f.is_late) {
      parts.push(`It arrived ${minutes(f.late_by_minutes)} later than promised because ${pastReason(f)}. Sorry about that.`);
    }
    return parts.join(' ');
  }
  if (f.status === 'PLACED' && f.payment_status === 'PENDING') {
    parts.push('We have not received the payment yet; the restaurant starts once it goes through.');
  }
  if (f.status === 'READY') {
    parts.push(f.rider_assigned ? `${f.rider_name ?? 'A rider'} is on the way to collect it.` : 'We are finding a rider for it.');
  }
  if (f.is_late) {
    parts.push(`It is running about ${minutes(f.late_by_minutes)} late because ${f.delay_reason_text}. Sorry about the wait.`);
  } else if (/\b(late|delay|delayed|why|slow|long)\b/i.test(question)) {
    parts.push('It is not late: it is still on schedule.');
  }
  if (f.eta_minutes !== null) parts.push(`It should reach you in about ${minutes(f.eta_minutes)}.`);
  return parts.join(' ');
}

const pastReason = (f: OrderFacts) =>
  (f.delay_reason_text ?? 'the trip took longer than planned')
    .replace('is taking', 'took').replace('are busy', 'were busy').replace('it is', 'it was').replace('is delivering', 'was delivering')
    .replace('we have lost', 'we lost').replace(' for the moment', '');

/** Wording that claims a stage has been reached, and the statuses in which that claim is true. */
const CLAIMS: [RegExp, readonly Status[]][] = [
  [/\b(was|been|is|already|got) (already )?(successfully )?(delivered|dropped off)\b|\bhas arrived\b/i, ['DELIVERED']],
  [/\b(was|been|is|already|got) (already )?cancell?ed\b/i, ['CANCELLED']],
  [/\b(on (its|the|their) way to you|out for delivery|(was|been|has|is|already) (already )?(picked up|collected))\b/i, ['PICKED_UP', 'DELIVERED']],
  [/\b(being (prepared|cooked|made)|(preparing|cooking|making) (your|the) (food|order|meal))\b/i, ['ACCEPTED']],
];
const NEGATED = /\b(not|n't|never|once|when|until|after|before|if|yet to be|as soon as)\b[^.!?;,]*$/i;

/**
 * Checks a model-written answer against what the tools returned. It must name the order's real
 * status code, no other code, no claim that contradicts it, and no number that is not a fact.
 * Returns what is wrong, or null when every checkable statement is backed by data.
 */
export function findUngrounded(answer: string, facts: OrderFacts): string | null {
  const codes = STATUSES.filter((s) => new RegExp(`\\b${s}\\b`).test(answer));
  if (!codes.includes(facts.status)) return 'does not state the real status';
  const wrong = codes.find((s) => s !== facts.status);
  if (wrong) return `mentions status ${wrong}`;

  for (const [claim, trueIn] of CLAIMS) {
    const match = claim.exec(answer);
    if (match && !trueIn.includes(facts.status) && !NEGATED.test(answer.slice(0, match.index)) && !/\bnot\b/i.test(match[0])) {
      return `claims "${match[0]}"`;
    }
  }

  const known = new Set(
    [facts.eta_minutes, facts.late_by_minutes].filter((n): n is number => n !== null && n > 0),
  );
  for (const [, value] of answer.matchAll(/(\d+)(?:\s*(?:-|–|to)\s*\d+)?\s*(?:more )?(?:min(?:ute)?s?|hours?|hrs?)\b/gi)) {
    if (!known.has(Number(value))) return `gives a time of ${value} that no tool returned`;
  }
  if (!facts.is_late && /\b(is|running|be) (\w+ ){0,3}late\b/i.test(answer) && !/\b(not|n't) (\w+ ){0,3}late\b/i.test(answer)) {
    return 'says the order is late';
  }
  return null;
}
