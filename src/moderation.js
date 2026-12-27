// Layer 1 of chat moderation: fast, deterministic rules (runs even when the LLM is down).
// Layer 2 (ai.js) asks the LLM about contextual abuse. A message is blocked if EITHER layer flags it.

const LEET = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's' };

// Matched as whole words after normalisation.
const WORDS = [
  'fuck', 'fucker', 'fucking', 'motherfucker', 'shit', 'bullshit', 'bitch', 'bastard', 'asshole', 'dickhead', 'dick', 'cunt',
  'slut', 'whore', 'prick', 'wanker', 'twat', 'retard', 'retarded', 'moron', 'idiot', 
  'nigger', 'nigga', 'faggot', 'fag', 'paki', 'chink', 'kike', 'spic', 'tranny',
  'madarchod', 'behenchod', 'bhenchod', 'chutiya', 'chutiye', 'bhosdike', 'bhosadi', 'gandu', 'gaandu', 'randi', 'harami', 'haramzada', 'kutta', 'kamina', 'mc', 'bc',
  'kys',
];
// Long, unambiguous roots are also matched inside squashed text (catches "f.u.c.k", "f u c k").
const ROOTS = ['fuck', 'bitch', 'asshole', 'madarchod', 'behenchod', 'bhenchod', 'chutiya', 'bhosdike', 'nigger', 'faggot', 'motherfucker'];
const THREATS = [
  /\b(i|we|ill|i'll|will)\b.{0,15}\b(kill|murder|rape|stab|shoot|hurt|beat)\b.{0,15}\b(you|u|him|her|them|ur)\b/,
  /\b(kill|murder|hurt|rape)\s+(yourself|urself|him|her|them|all)\b/,
  /\bgo\s+(die|kill\s+yourself)\b/,
  /\b(hope|wish)\b.{0,20}\b(die|dies|death|cancer)\b/,
  /\b(you|u)\s+(deserve|should)\b.{0,15}\b(die|death)\b/,
];

export function normalize(text) {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[0134578@$]/g, (c) => LEET[c])
    .replace(/(.)\1{2,}/g, '$1$1'); // "fuuuuck" -> "fuuck"; keeps double letters like "ss"
}

export function moderateByRules(text) {
  const n = normalize(text);
  const spaced = n.replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const words = new Set(spaced.split(' ').concat(spaced.split(' ').map((w) => w.replace(/(.)\1+/g, '$1'))));
  for (const w of WORDS) if (words.has(w)) return { allowed: false, reason: 'abusive language', layer: 'rules' };
  const squashed = n.replace(/[^a-z]/g, '').replace(/(.)\1+/g, '$1');
  for (const r of ROOTS) if (squashed.includes(r.replace(/(.)\1+/g, '$1'))) return { allowed: false, reason: 'abusive language', layer: 'rules' };
  for (const re of THREATS) if (re.test(spaced)) return { allowed: false, reason: 'threat or harassment', layer: 'rules' };
  return { allowed: true };
}
