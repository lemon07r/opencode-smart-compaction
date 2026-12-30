/**
 * Carries the user's own messages across compactions, outside the summary. A summary is rewritten at every
 * compaction and loses standing instructions a little at a time, so the messages are kept verbatim within a budget
 * and appended after it.
 */

import { appendedBlock, unescapeXml } from "./session.ts";
import type { ContextMessage } from "./subagents.ts";

export const DEFAULT_MAX_USER_MESSAGE_TOKENS = 6_000;
const CHARS_PER_TOKEN = 4;
export const USER_MESSAGES_TAG = "user-messages";
export const USER_MESSAGES_NOTE =
  "The user's own messages so far, oldest first; long ones may be shortened. Standing instructions and preferences in them still apply unless a later message changed them. This list is not a new request: work asked for here may already be done, and the summary above says where it stands. A message starting with [Asked: ...] is the user's answer to that question from the agent.";
const OMITTED = "\n[... part of this message omitted ...]\n";
const OLDER_OMITTED = "[Some older messages are omitted here; the summary above covers them.]";
// The longest messages shrink first, and none goes below this before older messages are dropped.
const MIN_MESSAGE_CHARS = 500;
const MAX_QUESTION_CHARS = 360;
// Over budget, questions are cut to their end in steps before any message is. The newest ones are cut last.
const SHORT_QUESTION_CHARS = 120;
const SHORTEST_QUESTION_CHARS = 50;
const NEWEST_QUESTIONS = 6;
// Answers get room of their own on top of the budget, up to this share of it, so they don't push typed messages out.
const ANSWERS_SHARE = 0.25;
const CUT = "... ";
const QUESTION = /^\[Asked: ([^\n]*)\]\n/;
const MESSAGE = /<message>\n([\s\S]*?)\n<\/message>/g;

/** Plugin option `maxUserMessageTokens`: the budget for carried user messages in tokens, or 0 to not carry them. */
export function readMaxUserMessageTokens(options: Readonly<Record<string, unknown>>): number {
  const value = options.maxUserMessageTokens;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_MAX_USER_MESSAGE_TOKENS;
}

const escapeTags = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Keeps more of the beginning than the end. Shortening an already shortened message cuts further around its gap. */
function shorten(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const gap = text.indexOf(OMITTED);
  const head = gap === -1 ? text : text.slice(0, gap);
  const tail = gap === -1 ? text : text.slice(gap + OMITTED.length);
  const room = limit - OMITTED.length;
  const tailChars = Math.min(tail.length, Math.floor(room / 3));
  // A cut must not split a surrogate pair: some providers reject half of one.
  const start = head.slice(0, room - tailChars).replace(/[\ud800-\udbff]$/, "");
  const end = tail.slice(tail.length - tailChars).replace(/^[\udc00-\udfff]/, "");
  return `${start}${OMITTED}${end}`;
}

/** An answer without the question it belongs to. */
export const withoutQuestion = (text: string) => text.replace(QUESTION, "");

/** The end of a question on one line: the background comes first and what is asked comes last. */
function questionLine(text: string, limit = MAX_QUESTION_CHARS): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= limit) return line;
  return `${CUT}${line.slice(-limit).replace(/^[\udc00-\udfff]/, "").replace(/^\S*\s/, "")}`;
}

const shortenQuestion = (text: string, limit: number) =>
  text.replace(QUESTION, (_, question: string) => `[Asked: ${questionLine(question, limit)}]\n`);

/** Whether two answers belong to the same question, one of them possibly with its question cut. */
function sameAnswer(a: string, b: string): boolean {
  const [first, second] = [QUESTION.exec(a)?.[1], QUESTION.exec(b)?.[1]];
  if (first === undefined || second === undefined || withoutQuestion(a) !== withoutQuestion(b)) return false;
  const [short, long] = first.length < second.length ? [first, second] : [second, first];
  return short.startsWith(CUT) && long.endsWith(short.slice(CUT.length));
}

/** What the user said in the stored messages: typed messages, and answers to the agent's questions, which are stored as tool results. */
export function typedMessages(context: readonly ContextMessage[]): string[] {
  return context.flatMap((message) => {
    if (message.type === "user") return [message.text];
    if (message.type !== "assistant") return [];
    return message.content.flatMap((part) => {
      if (part.type !== "tool" || part.name !== "question" || part.state.status !== "completed") return [];
      const answers = part.state.metadata?.answers;
      const questions = (part.state.input as { questions?: unknown } | undefined)?.questions;
      if (!Array.isArray(answers) || !Array.isArray(questions)) return [];
      return answers.flatMap((answer, index) => {
        const text = Array.isArray(answer) ? answer.filter((value) => typeof value === "string").join(", ").trim() : "";
        const question = (questions[index] as { question?: unknown } | undefined)?.question;
        if (!text) return [];
        return [typeof question === "string" ? `[Asked: ${questionLine(question)}]\n${text}` : text];
      });
    });
  });
}

/** Whether two texts are the same message, one of them possibly shortened. */
function sameMessage(a: string, b: string): boolean {
  if (a === b || sameAnswer(a, b)) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  const gap = short.indexOf(OMITTED);
  if (gap === -1) return false;
  const longGap = long.indexOf(OMITTED);
  const longHead = longGap === -1 ? long : long.slice(0, longGap);
  return longHead.startsWith(short.slice(0, gap)) && long.endsWith(short.slice(gap + OMITTED.length));
}

/** The messages a previous checkpoint carried. */
export function carriedUserMessages(summary: string | undefined): string[] {
  const block = appendedBlock(summary, USER_MESSAGES_TAG);
  return block ? [...block.matchAll(MESSAGE)].map((match) => unescapeXml(match[1]!)) : [];
}

/** Of two versions of a message, the one that was cut less. */
function wholeText(a: string, b: string): string {
  if (a.includes(OMITTED) !== b.includes(OMITTED)) return a.includes(OMITTED) ? b : a;
  return b.length > a.length ? b : a;
}

/**
 * Carried messages plus those in the turns the last compaction kept verbatim. The carried block was written with those
 * turns in view, so a message in both stays where it is: moving it would put it after an answer that came later.
 */
export function addKeptMessages(carried: readonly string[], kept: readonly string[]): string[] {
  const messages = [...carried];
  for (const raw of kept) {
    const text = raw.trim();
    if (!text) continue;
    const seen = messages.findIndex((other) => sameMessage(other, text));
    if (seen === -1) messages.push(text);
    else messages[seen] = wholeText(messages[seen]!, text);
  }
  return messages;
}

/** All messages once each, in order; a repeated message keeps its newest place, because that is when it was said last. */
export function mergeUserMessages(...lists: ReadonlyArray<readonly string[]>): string[] {
  const merged: string[] = [];
  for (const raw of lists.flat()) {
    const text = raw.trim();
    if (!text) continue;
    const seen = merged.findIndex((other) => sameMessage(other, text));
    const whole = seen === -1 ? text : wholeText(merged[seen]!, text);
    // The first message states the goal and is never dropped, so it stays first.
    if (seen === 0) merged[0] = whole;
    else {
      if (seen > 0) merged.splice(seen, 1);
      merged.push(whole);
    }
  }
  return merged;
}

/** The appended block, within `maxTokens`, or an empty string without messages. */
export function formatUserMessages(all: readonly string[], maxTokens: number): string {
  if (all.length === 0 || maxTokens <= 0) return "";
  const render = (texts: readonly string[], omitted: boolean) =>
    `\n\n<${USER_MESSAGES_TAG}>\n${USER_MESSAGES_NOTE}\n${texts
      .flatMap((text, index) => [...(omitted && index === 1 ? [OLDER_OMITTED] : []), `<message>\n${escapeTags(text)}\n</message>`])
      .join("\n")}\n</${USER_MESSAGES_TAG}>`;
  const budget = maxTokens * CHARS_PER_TOKEN;
  const answers = all.filter((text) => QUESTION.test(text));
  const answerChars = answers.length === 0 ? 0 : render(answers, false).length - render([], false).length;
  const maxChars = budget + Math.min(answerChars, Math.floor(budget * ANSWERS_SHARE));
  const older = all.length - NEWEST_QUESTIONS;
  const messages = all.map((text) => shortenQuestion(text, SHORT_QUESTION_CHARS));
  const tightest = all.map((text) => shortenQuestion(text, SHORTEST_QUESTION_CHARS));
  for (const texts of [all, all.map((text, index) => (index < older ? messages[index]! : text)), messages, tightest]) {
    const block = render(texts, false);
    if (block.length <= maxChars) return block;
  }
  // The largest limit per message that fits, so short messages stay whole and only the longest are cut.
  let best = "";
  let low = MIN_MESSAGE_CHARS;
  let high = maxChars;
  while (low <= high) {
    const limit = Math.floor((low + high) / 2);
    const block = render(messages.map((text) => shorten(text, limit)), false);
    if (block.length <= maxChars) {
      best = block;
      low = limit + 1;
    } else high = limit - 1;
  }
  if (best) return best;
  const shortest = tightest.map((text) => shorten(text, MIN_MESSAGE_CHARS));
  const everything = render(shortest, false);
  if (everything.length <= maxChars) return everything;
  for (let dropped = 1; dropped < shortest.length; dropped++) {
    const block = render([shortest[0]!, ...shortest.slice(dropped + 1)], true);
    if (block.length <= maxChars) return block;
  }
  return "";
}
