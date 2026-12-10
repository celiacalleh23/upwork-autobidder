import { describe, expect, it } from 'vitest';
import { assembleLetter, BIDDER_HOURLY_USD, checkAnswers, checkLetter, checkOpening, cleanScreeningAnswer, computeBid, contactDetailsIn, countSentences, fallbackTitleOpening, metaLanguageIn, problemsInWritten, repairFirstPerson, repairOpening, resolveSendBid, swapLoomLink, thirdPersonIn, titleOnlyOpeningProblem, toFirstPerson } from '../src/pipeline/letter';
import { readFileSync } from 'node:fs';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings';

const s = (bid: Partial<Settings['bid']> = {}): Settings => ({ ...structuredClone(DEFAULT_SETTINGS), bid: { hourly: 'client_max', fixed: 'client_budget', profileRate: 0, ...bid } });

const TEMPLATE = `Hi there,

{opening}

I recorded a quick Loom for you explaining exactly how I'd grow your email revenue: {loom_link}

My Visual Flow Framework
https://miro.com/app/board/uXjVJnINQFw=/

Talk soon,
Rafa`;
const OPENING = 'Your welcome and browse-abandonment flows are the fastest wins here, and I would start by rebuilding both in Klaviyo.';
const LOOM = 'https://www.loom.com/share/de64065f88f648be910277062a18e601';

describe('assembleLetter', () => {
  it('puts the opening and the Loom link in place and keeps the rest word for word', () => {
    const letter = assembleLetter(TEMPLATE, OPENING, LOOM);
    expect(letter).toBe(TEMPLATE.replace('{opening}', OPENING).replace('{loom_link}', LOOM));
    expect(checkLetter(letter, LOOM)).toBeNull();
  });
  it('drops the Loom line when there is no video yet', () => {
    const letter = assembleLetter(TEMPLATE, OPENING, null);
    expect(letter).not.toContain('Loom');
    expect(letter).toContain('My Visual Flow Framework');
  });
  it('puts the opening first when the template has no {opening}', () => {
    expect(assembleLetter('Talk soon,\nRafa', OPENING, null)).toBe(`${OPENING}\n\nTalk soon,\nRafa`);
  });
  it('rejects letters over 5,000 characters', () => {
    expect(checkLetter('x'.repeat(5001), null)).toMatch(/longer than 5000/);
  });
});

describe('title-only opening', () => {
  const capes = 'Email Marketing Expert Needed to Build 5 Automated Sales Flows for CAPES';
  const shopify = 'Klaviyo Email Marketing Expert for Shopify | Strategy, Flows & Campaigns';
  const capesOpening = 'The five automated sales flows for CAPES are the email marketing work I would set up first.';
  const shopifyOpening = 'The Klaviyo flows and campaigns for Shopify are where I would start.';
  const leaked = 'The saved job post did not include a description, so this sentence adds no requirement that was not stated.';

  it('accepts a natural sentence for the real titles and rejects a pasted title', () => {
    expect(titleOnlyOpeningProblem(capesOpening, capes)).toBeNull();
    expect(titleOnlyOpeningProblem(shopifyOpening, shopify)).toBeNull();
    expect(capesOpening).not.toMatch(/Needed|\||Expert/);
    expect(shopifyOpening).not.toMatch(/Needed|\||Expert/);
    expect(titleOnlyOpeningProblem(capes, capes)).toMatch(/hiring words|raw title/);
    expect(titleOnlyOpeningProblem(`${shopify} is the work I would take on today.`, shopify)).toMatch(/raw title|hiring words|title divider/);
    expect(titleOnlyOpeningProblem(leaked, capes)).toMatch(/internal wording/);
    expect(titleOnlyOpeningProblem(`${capesOpening} ${'extra '.repeat(40)}`, capes)).toMatch(/35 words|300/);
    expect(checkLetter(leaked, null)).toMatch(/internal wording/);
    expect(checkLetter('Hi there,\n\n{opening}', null)).toMatch(/template placeholder/);
  });

  it('falls back to a short opener that names the email or Klaviyo work', () => {
    expect(fallbackTitleOpening(capes)).toBe('The email marketing work in your post is where I would start.');
    expect(fallbackTitleOpening(shopify)).toBe('The Klaviyo and email marketing work in your post is where I would start.');
    for (const title of [capes, shopify]) {
      const opening = fallbackTitleOpening(title);
      expect(titleOnlyOpeningProblem(opening, title)).toBeNull();
      expect(metaLanguageIn(assembleLetter('Hi there,\n\n{opening}', opening, null))).toBeNull();
      expect(opening).not.toContain(title);
    }
  });
});

describe('resolveSendBid', () => {
  it('uses the existing job read, assumes hourly when the type is unknown, and infers a fixed amount', () => {
    const settings = s();
    expect(resolveSendBid({ jobType: null, bid: null, bidBasis: null, liveType: 'hourly', liveBudget: null, settings })).toEqual({ jobType: 'hourly', bid: BIDDER_HOURLY_USD, basis: 'bidder-hourly-usd', hold: null });
    expect(resolveSendBid({ jobType: 'hourly', bid: null, bidBasis: null, liveType: null, liveBudget: null, settings }).bid).toBe(30);
    expect(resolveSendBid({ jobType: 'hourly', bid: 30, bidBasis: 'bidder-hourly-usd', liveType: 'hourly', liveBudget: '40.00–55.00/hr', settings })).toMatchObject({ bid: 55, basis: 'client', hold: null });
    expect(resolveSendBid({ jobType: null, bid: null, bidBasis: null, liveType: 'fixed', liveBudget: '80.00', settings })).toMatchObject({ jobType: 'fixed', bid: 80, basis: 'client', hold: null });
    expect(resolveSendBid({ jobType: 'fixed', bid: null, bidBasis: null, liveType: 'fixed', liveBudget: null, settings })).toMatchObject({ jobType: 'fixed', bid: 300, basis: 'inferred-fixed-usd', hold: null });
    expect(resolveSendBid({ jobType: null, bid: null, bidBasis: null, liveType: null, liveBudget: null, settings })).toMatchObject({ jobType: 'hourly', bid: 30, basis: 'bidder-hourly-usd', hold: null });
  });
});

describe('checkOpening', () => {
  it('accepts a normal opening', () => expect(checkOpening(OPENING)).toBeNull());
  it('rejects links, contact details, placeholders and bad lengths', () => {
    expect(checkOpening(`${OPENING} See www.example.com for more.`)).toBe('the opening contains a link');
    expect(checkOpening(`${OPENING} Email me at rafa@example.com.`)).toMatch(/link|email/);
    expect(checkOpening(`${OPENING} Call +1 415 555 0100.`)).toBe('the opening contains a phone number');
    expect(checkOpening(`${OPENING} {loom_link}`)).toBe('the opening contains a template placeholder');
    expect(checkOpening('Too short.')).toBe('the opening is too short');
    expect(checkOpening('a'.repeat(301))).toMatch(/longer than 300/);
  });
});

describe('checkAnswers', () => {
  it('needs one clean answer per question', () => {
    const q = ['How many Klaviyo accounts have you managed?', 'What is your availability?'];
    expect(checkAnswers(q, [{ question: q[0], answer: 'Dozens over 9 years.' }, { question: q[1], answer: 'Happy to discuss on a call.' }])).toBeNull();
    expect(checkAnswers(q, [{ question: q[0], answer: 'Dozens.' }])).toMatch(/expected 2 answers/);
    expect(checkAnswers(q.slice(0, 1), [{ question: q[0], answer: 'See my site rafa.com' }])).toBe('an answer contains a link');
  });
});

describe('computeBid', () => {
  it('hourly: top of the client range, else the profile rate', () => {
    expect(computeBid('hourly', '10.00–30.00/hr', s())).toBe(30);
    expect(computeBid('hourly', '30.00+/hr', s())).toBe(30);
    expect(computeBid('hourly', '', s({ profileRate: 45 }))).toBe(45);
    expect(computeBid('hourly', '', s())).toBeNull();
    expect(computeBid('hourly', '10.00–30.00/hr', s({ hourly: 'profile', profileRate: 45 }))).toBe(45);
  });
  it('fixed: the budget, or budget + 10%', () => {
    expect(computeBid('fixed', '200.00', s())).toBe(200);
    expect(computeBid('fixed', '200.00', s({ fixed: 'budget_plus_10' }))).toBe(220);
    expect(computeBid('fixed', '', s())).toBeNull();
  });
});

describe('contactDetailsIn', () => {
  it('flags contact details but not the template links', () => {
    expect(contactDetailsIn('Reach me on WhatsApp')).toBe('a social handle or outside contact link');
    expect(contactDetailsIn('WhatsApp me')).toBe('a social handle or outside contact link');
    expect(contactDetailsIn('message me on Telegram')).toBe('a social handle or outside contact link');
    expect(contactDetailsIn('my Skype')).toBe('a social handle or outside contact link');
    expect(contactDetailsIn('https://wa.me/15551212')).toBe('a social handle or outside contact link');
    expect(contactDetailsIn('https://gamma.app/docs/Rafa-Email-Design-Samples-t4tjgljjfjmu5ad')).toBeNull();
  });
  it('allows channel mentions and workplace at-phrases', () => {
    expect(contactDetailsIn('WhatsApp marketing')).toBeNull();
    expect(contactDetailsIn('your WhatsApp and Klaviyo flows')).toBeNull();
    expect(contactDetailsIn('Telegram bot')).toBeNull();
    expect(contactDetailsIn('Five years @shopify on lifecycle flows.')).toBeNull();
    expect(contactDetailsIn('The flows@Klaviyo setup is where I would start today.')).toBeNull();
    expect(contactDetailsIn('Ping me @rafaela_flows today.')).toBe('a social handle or outside contact link');
    expect(checkOpening('Your WhatsApp marketing and Klaviyo flows are the fastest place I would start.')).toBeNull();
    expect(checkOpening('Your WhatsApp and Klaviyo flows are where I would start the rebuild.')).toBeNull();
    expect(checkOpening('The Telegram bot in your post is the first piece I would set up.')).toBeNull();
  });
});

describe('links', () => {
  const customer = 'Your Customer.io welcome flow is where I would start the rebuild.';
  const asp = 'The ASP.NET service in your post is where I would start the rebuild.';
  const node = 'The Node.js service in your post is where I would start the rebuild.';
  const acme = 'The acme.com checkout is where I would start the rebuild today.';
  it('allows product names and domains from the job, and still rejects personal sites and real URLs', () => {
    expect(checkOpening(customer)).toBeNull();
    expect(checkOpening(asp)).toBeNull();
    expect(checkOpening(node)).toBeNull();
    expect(problemsInWritten('See my site rafa.com')).toBe('a link');
    expect(checkOpening(`${OPENING} See www.example.com for more.`)).toBe('the opening contains a link');
    expect(checkOpening(`${OPENING} See https://customer.io/docs today.`)).toBe('the opening contains a link');
    expect(checkOpening(acme)).toBe('the opening contains a link');
    expect(checkOpening(acme, 'Please rebuild the acme.com checkout.')).toBeNull();
    expect(checkOpening(acme, 'Please rebuild the Acme.com checkout.')).toBeNull();
    expect(problemsInWritten('See my site rafa.com', 'A post about girafa.com only')).toBe('a link');
  });
});

describe('opening repair', () => {
  const first = 'Your welcome flow is the fastest win in this post.';
  const second = 'I would rebuild it in Klaviyo before the campaigns.';
  it('trims to the first valid sentence and strips a personal site', () => {
    expect(repairOpening(`${first} ${second}`, 'Klaviyo welcome flows')).toBe(first);
    const stripped = repairOpening('Your welcome flow is the fastest win in this post, see my site rafa.com.', 'Klaviyo welcome flows');
    expect(stripped).not.toMatch(/rafa\.com/i);
    expect(checkOpening(stripped)).toBeNull();
    expect(repairOpening('Reach me on WhatsApp.', 'Klaviyo welcome flows')).toBe(fallbackTitleOpening('Klaviyo welcome flows'));
  });
});

describe('disclosure', () => {
  it('appends the AI disclosure line only when given', () => {
    expect(assembleLetter('Hi,\n\n{opening}', OPENING, null, 'Drafted with AI assistance and reviewed by me.')).toBe(`Hi,\n\n${OPENING}\n\nDrafted with AI assistance and reviewed by me.`);
    expect(assembleLetter('Hi,\n\n{opening}', OPENING, null, null)).toBe(`Hi,\n\n${OPENING}`);
  });
});

describe('sentence limit', () => {
  // The first real opening (Oct 21): 4 sentences, repeating the template's claims.
  const real = "Your Shopify store's email setup likely has gaps in its flows that are costing you revenue, and finding them is exactly what a good Klaviyo audit should do. I'd review your current flows and strategy, flag what's missing or underperforming, and give you clear, practical recommendations, then help implement them. As a Klaviyo Master Certified Partner with 9+ years in the platform, I focus on getting email to drive 30-50% of total store revenue.";
  it('counts sentences without splitting numbers or abbreviations', () => {
    expect(countSentences(real)).toBe(3);
    expect(countSentences(`${real} Let's talk.`)).toBe(4);
    expect(countSentences('Revenue grew 4.5x in Q2, e.g. from flows. That is the goal.')).toBe(2);
  });
  it('allows one sentence only (Siv, Oct 27)', () => {
    expect(checkOpening(`${OPENING} Second one here.`)).toBe('the opening has 2 sentences (max 1)');
    expect(checkOpening(OPENING)).toBeNull();
  });
});

describe('personal sentence off', () => {
  it('drops the {opening} line and keeps the rest word for word', () => {
    const letter = assembleLetter(TEMPLATE, '', LOOM);
    expect(letter.startsWith(`Hi there,\n\nI recorded a quick Loom for you`)).toBe(true);
    expect(letter).not.toContain('{opening}');
    expect(letter).toContain(LOOM);
  });
});

describe('first person', () => {
  const phrase = 'Getting your Klaviyo workflows, campaigns and forms talking to WooCommerce and WordPress without gaps is the real job here, so Rafa would start by mapping each form and customer journey to the right list or flow.';
  const signed = `${phrase}\n\nTalk soon,\nRafa`;
  it('rewrites the third-person phrase and its variants, and leaves a sign-off name', async () => {
    expect(phrase).toContain('so Rafa would start by mapping each form and customer journey');
    expect(thirdPersonIn(phrase)).toBe('third person');
    expect(toFirstPerson(phrase)).toContain('so I would start by mapping each form and customer journey');
    expect(toFirstPerson(phrase)).not.toMatch(/\bRafa\b/);
    expect(toFirstPerson('Rafa has mapped flows like these before.')).toBe('I have mapped flows like these before.');
    expect(toFirstPerson("Rafaela's first step is the welcome flow.")).toBe('my first step is the welcome flow.');
    expect(toFirstPerson('Rafa will map each form before the campaigns.')).toBe('I will map each form before the campaigns.');
    expect(toFirstPerson('Rafaela Eguiguren would start with the forms.')).toBe('I would start with the forms.');
    expect(thirdPersonIn(signed)).toBe('third person');
    expect(toFirstPerson(signed)).toBe(`${toFirstPerson(phrase)}\n\nTalk soon,\nRafa`);
    expect(thirdPersonIn('Hi there,\n\nI would start with the welcome flow.\n\nTalk soon,\nRafa')).toBeNull();
    expect(thirdPersonIn('Best,\nRafaela Eguiguren')).toBeNull();
    expect(thirdPersonIn("I'm Rafa and I would start with the forms you listed.")).toBeNull();
    expect(checkOpening(phrase)).toMatch(/third person/);
    expect(cleanScreeningAnswer('Rafa would map the forms first.')).toBe('I would map the forms first.');
    expect(cleanScreeningAnswer('Rafa has done this for Shopify stores.')).toBe('I have done this for Shopify stores.');
    const repaired = await repairFirstPerson(signed, async () => signed);
    expect(repaired).toContain('so I would start');
    expect(repaired).toContain('Talk soon,\nRafa');
    expect(thirdPersonIn(repaired)).toBeNull();
    expect(await repairFirstPerson(signed, async () => { throw new Error('rewrite failed'); })).toBe(repaired);
  });
  it('keeps links, the Talk soon sign-off, and "I\'m Rafa", and still rewrites a third-person sentence', async () => {
    const samples = 'https://gamma.app/docs/Rafa-Email-Design-Samples-t4tjgljjfjmu5ad';
    const stories = 'https://gamma.app/docs/Rafa-Client-Video-Testimonials-xp68qnga87ay14x';
    const plain = 'http://example.com/Rafa-notes';
    const signOff = 'Talk soon,\n\nRafa\nKlaviyo Master Certified Partner';
    const letter = `Hi there,\n\nI'm Rafa and I build flows.\n\nSo Rafa would start with the welcome flow.\n\nSamples: ${samples}\n\nStories: ${stories}\n\nNotes: ${plain}\n\n${signOff}`;
    const local = toFirstPerson(letter);
    expect(local).toContain("I'm Rafa and I build flows.");
    expect(local).toContain('So I would start with the welcome flow.');
    expect(local).not.toContain('Rafa would');
    expect(local).toContain(samples);
    expect(local).toContain(stories);
    expect(local).toContain(plain);
    expect(local.endsWith(signOff)).toBe(true);
    expect(local).not.toContain('/I-');
    expect(thirdPersonIn(local)).toBeNull();
    const safe = `I'm Rafa and I build flows.\n\n${samples}\n\n${signOff}`;
    expect(thirdPersonIn(safe)).toBeNull();
    expect(toFirstPerson(safe)).toBe(safe);
    let seen = '';
    const repaired = await repairFirstPerson(letter, async (text) => {
      seen = text;
      return text.replace(/\bRafa(?:ela)?(?:\s+Eguiguren)?\b/g, 'I');
    });
    expect(seen).not.toContain('gamma.app');
    expect(seen).not.toContain('example.com');
    expect(seen).not.toContain('Talk soon');
    expect(seen).not.toContain("I'm Rafa");
    expect(seen).toContain('Rafa would');
    expect(repaired).toContain('So I would start with the welcome flow.');
    expect(repaired).toContain("I'm Rafa and I build flows.");
    expect(repaired).toContain(samples);
    expect(repaired).toContain(stories);
    expect(repaired).toContain(plain);
    expect(repaired).toContain(signOff);
    expect(repaired).not.toContain('/I-');
    expect(repaired).not.toMatch(/Talk soon,\n\nI\b/);
    expect(await repairFirstPerson(safe, async () => 'I broke the links')).toBe(safe);
  });
  it('tells the letter and the screening answers to speak as Rafa', () => {
    const src = readFileSync(new URL('../src/claude.ts', import.meta.url), 'utf8');
    const opening = src.slice(src.indexOf('export async function writeOpening'), src.indexOf('export async function rewriteLetter'));
    const answers = src.slice(src.indexOf('export async function answerQuestions'));
    const repair = src.slice(src.indexOf('export async function rewriteLetter'), src.indexOf('export async function answerQuestions'));
    for (const block of [opening, answers, repair]) {
      expect(block).toContain('LETTER_VOICE');
      expect(block).not.toContain('${WHO}');
    }
    expect(src).toContain('Write in the first person, as Rafa herself');
    expect(src).toContain('Never name yourself (Rafa, Rafaela, or Rafaela Eguiguren)');
  });
});

describe('swapLoomLink', () => {
  it('replaces any Loom share link with the current video, leaving other links alone', () => {
    const NEW = 'https://www.loom.com/share/eea7d413d42f4c1ebb726c188f54ea74';
    const letter = 'Hi,\n\nLoom: https://www.loom.com/share/de64065f88f648be910277062a18e601?sid=abc\n\nhttps://miro.com/app/board/uXjVJnINQFw=/';
    expect(swapLoomLink(letter, NEW)).toBe(`Hi,\n\nLoom: ${NEW}\n\nhttps://miro.com/app/board/uXjVJnINQFw=/`);
    expect(swapLoomLink('No video here.', NEW)).toBe('No video here.');
  });
});
