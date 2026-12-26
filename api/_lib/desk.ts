// The commission desk: what happens when someone asks for a painting.
import { STUDIO_CLOSED, CLOSED_LINE, gatekeeperSystemPrompt, INVITE, SIGNOFF, PHOTO, SHARE, REGISTERS, REGISTER_KEYS, registerByKey, composePrompt, isStudioSender, EXCEPTIONS, endLineFor, type Take, type Register, type Exception, silenceFor } from './artist.js';
import { chatJSON } from './openrouter.js';
import { all, load, newId, save, saveFeedback, storeReference, allFeedback, deleteFeedback, filesOf, deleteFiles, wordsPrivate, type Commission } from './store.js';
export { wordsPrivate };
import { createHash, randomBytes } from 'node:crypto';
import { normalizePhoto } from './compose.js';
import { isExcerpt, SCORE } from './score.js';
import { kickPainter } from './kick.js';
import { validateRoomCode, loadRoom, roomCount, roomRefusal } from './room.js';

const MAX_PER_SENDER_PER_DAY = 3;
const MAX_PER_IP_PER_DAY = 5;
/** Paintings the studio accepts per day, all senders together. Budget: ~$0.15–0.30 each. */
export const STUDIO_CAP = Number(process.env.MAX_PAINTINGS_PER_DAY ?? 8);
export const INTERNAL = 'internal';
/** How long a core-conflict commission waits before painting, so the commissioner can say stop. */
export const HOLD_MINUTES = 30;
export const STOP_HINT = `If that is not what you want, say "stop" within ${HOLD_MINUTES} minutes and nothing will be painted.`;
export function holdFor(coreConflict: boolean | undefined, now = Date.now()): string | undefined {
  return coreConflict ? new Date(now + HOLD_MINUTES * 60_000).toISOString() : undefined;
}
export function isHeld(c: { status: string; holdUntil?: string; awaitingYes?: boolean }, now = Date.now()): boolean {
  return c.status === 'queued' && Boolean(c.holdUntil) && Date.parse(c.holdUntil!) > now;
}
/** Issue #18 (2): a core-conflict commission sent privately (a DM) is not painted on silence. The inbox turns
 *  its 30-minute stop window into a wait for a yes; nothing paints until the sender says so, and after this
 *  long with no answer it is declined quietly — no message, the wish filed for the next painter. */
export const CONSENT_HOURS = 48;
export function awaitYes<T extends { status: string; holdUntil?: string; awaitingYes?: boolean }>(c: T, now = Date.now()): T {
  c.awaitingYes = true;
  c.holdUntil = new Date(now + CONSENT_HOURS * 3_600_000).toISOString();
  return c;
}
/** Held-for-a-yes commissions whose wait ran out: the painter declines them without a word. A plain hold that
 *  ran out is not here — it simply paints. */
export function expiredHolds<T extends { status: string; holdUntil?: string; awaitingYes?: boolean }>(docs: T[], now = Date.now()): T[] {
  return docs.filter(c => c.status === 'queued' && c.awaitingYes && c.holdUntil && Date.parse(c.holdUntil) <= now);
}
const MAX_TEXT = 600;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
/** A photo may come inline as a data URL (issue #14): the studio form shrinks a phone photo in the
 *  browser and sends it this way, and an agent without a public host can do the same. Vercel's body
 *  limit is 4.5MB; this is the photo's share of it. */
const MAX_DATA_URL = 4 * 1024 * 1024;
const DATA_URL = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

export type Receipt = { id: string; status: Commission['status']; note: string; departures?: string; statusUrl: string; key?: string; share?: typeof SHARE & { wall: string } };

/** The key in a receipt is the commissioner's proof: it cancels the commission while queued, and burns it at any time
 *  (DELETE /api/commission/<id>?key=…&burn=1). Only its hash is stored. A commission that came in through Instagram
 *  needs no key: the same DM thread or handle is the proof. */
export const newKey = () => randomBytes(18).toString('base64url');
export const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');
export function keyMatches(c: Pick<Commission, 'keyHash'>, key?: string | null): boolean {
  return Boolean(c.keyHash && key && hashKey(key) === c.keyHash);
}

export const BURNED_NOTE = {
  posted: 'Gone from my side: the painting and your words are deleted here and not kept for anyone, not even the next painter. The Instagram post is taken down by a person, within the day.',
  unposted: 'Gone. Nothing was posted, the picture is deleted and your words are not kept for anyone.',
};

/** "Burn it" (docs/stance.md, the therapist's bar): the painting, its rejects, the photograph, the commission text, the
 *  take and every feedback row that quoted it are deleted. What stays is the id, the dates, the Instagram link a person
 *  needs in order to take the post down, and the outbound ledger (so the one reply to this stays one). Idempotent. */
export async function burn(id: string, by: 'api' | 'instagram'): Promise<Commission | null> {
  const c = await load(id);
  if (!c) return null;
  if (c.status === 'withdrawn') return c;
  const text = c.text;
  await deleteFiles(await filesOf(id));
  for (const f of await allFeedback()) if (f.about === id || (text && f.text.includes(text))) await deleteFeedback(f.id);
  const posted = Boolean(c.instagram) && (c.status === 'posted');
  const gone: Commission = {
    id, created: c.created, status: 'withdrawn', text: '', from: null, anonymous: true,
    take: { accepted: c.take.accepted, note: posted ? BURNED_NOTE.posted : BURNED_NOTE.unposted },
    ...(posted ? { instagram: c.instagram, mediaId: c.mediaId, zernioPostId: c.zernioPostId, story: c.story } : {}),
    ...(c.source ? { source: { channel: c.source.channel, handle: '', ...(c.source.conversationId ? { conversationId: c.source.conversationId } : {}) } } : {}),
    ...(c.keyHash ? { keyHash: c.keyHash } : {}), ...(c.outbound ? { outbound: c.outbound } : {}), ...(c.cost != null ? { cost: c.cost } : {}),
    withdrawn: { at: new Date().toISOString(), by },
  };
  await save(gone);
  return gone;
}

/** Cancel a commission that has not been painted yet. The wish is kept: it is what the next painter is made of. */
export async function cancel(id: string, why: 'stop' | 'api' | 'silence'): Promise<Commission | null> {
  const c = await load(id);
  if (!c) return null;
  if (c.status !== 'queued') throw Object.assign(new Error(`too late — it is already ${c.status}`), { status: 409 });
  c.status = 'declined'; c.take.note = why === 'stop' ? "Understood. I won't paint it. I keep the request for the painter who paints people." : why === 'silence' ? 'No answer came, so nothing was painted. The wish is kept.' : 'Cancelled by the commissioner.';
  c.cancelled = new Date().toISOString();
  await save(c);
  await saveFeedback({ id: newId(), text: why === 'silence' ? `Asked privately, offered a reinterpretation, never answered: "${c.text}"` : `Wanted literally, not reinterpreted: "${c.text}"`, from: c.from, channel: c.source?.channel ?? 'api', about: c.id, created: c.cancelled });
  return c;
}

/** The caption of a photo commission says so, right before the invite, so the carousel reads as a story. */
export function withPhotoLine(caption: string, credit: string): string {
  const line = PHOTO.caption.replace('%credit%', credit);
  if (caption.includes(line)) return caption;
  const i = caption.lastIndexOf(SIGNOFF) >= 0 ? caption.lastIndexOf(SIGNOFF) : caption.lastIndexOf(INVITE);
  return i >= 0 ? `${caption.slice(0, i)}${line}\n\n${caption.slice(i)}` : `${caption.trim()}\n\n${line}`;
}

/** A DEPARTURE IS FOR THE PERSON WHO ASKED, NEVER FOR THE FEED (Diego, 2026-09-09, reading "After the Vows"
 *  on Instagram: *"comments like this sound unnecessary: it's like you're justifying yourself about things
 *  nobody cares about"*). From 2026-09-05 to 2026-09-09 every public caption carried the departure, because
 *  the critics read a silent substitution as erasure and the stance says limits are stated as limits. Both
 *  are still true — of the reply to the commissioner, who asked for something and is owed what changed.
 *  A stranger scrolling past asked nothing, so to them the same paragraph is the painter defending a choice
 *  they never questioned. The departure still travels: on the receipt, in the one DM or comment reply that
 *  carries the link (react.ts tellSource), and behind the `i` on the wall. It is off the caption. */

/** Words that name what this painter will not paint as asked. When one is in the commission and the take says
 *  nothing about leaving it out, the substitution would be silent — the engineer's and the philosopher's bar. */
const ASKS_FOR_A_PERSON = /\b(girl|boy|man|woman|men|women|people|person|everyone|crowd|friend|mother|father|grandmother|grandfather|nonna|nonno|mom|dad|child|children|kid|kids|family|couple|face|portrait|figure|someone|anyone|myself|me and|us)\b/i;
const ASKS_FOR_WORDS = /\d|\b(word|words|text|sign|says|saying|written|writes|letter|number|reads|showing|display)\b/i;
export function needsDepartures(text: string, take: Pick<Take, 'accepted' | 'departures' | 'core_conflict'>, exception?: Exception | null): boolean {
  if (!take.accepted || take.departures) return false;
  return Boolean(take.core_conflict) || ASKS_FOR_A_PERSON.test(text) || (exception !== 'lettering' && ASKS_FOR_WORDS.test(text));
}
/** The exception is the studio's alone: it is read only when the desk was called from inside (issue #17). */
/** Where an Instagram commission came from, kept on the record from the moment it is created.
 *  The studio's alone, like the exception: a public caller cannot claim to be a DM thread.
 *
 *  It is set HERE, and not by the inbox after the receipt, because the desk kicks a painter before it
 *  answers (kickPainter, below). Between 2026-09-06 and 2026-09-09 the inbox did `load` → set source →
 *  `save`, and the painter — already at work on its own copy — saved over it minutes later. Every
 *  Instagram commission since the kick shipped lost its source, and with it the reply carrying the
 *  link, the credit offer, and any way for "stop", "burn" or "where is it?" in that thread to find the
 *  painting. Diego, whose own DM commission was one of them: "it seems like the AI is not aware of it". */
export function validateSource(raw: unknown, ip: string | null): Commission['source'] | undefined {
  if (ip !== INTERNAL || !raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (r.channel !== 'instagram-comment' && r.channel !== 'instagram-dm') return undefined;
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : undefined);
  const handle = str(r.handle) ?? 'someone';
  const ref = { postId: str(r.postId), commentId: str(r.commentId), conversationId: str(r.conversationId) };
  if (r.channel === 'instagram-dm' ? !ref.conversationId : !(ref.postId && ref.commentId)) return undefined; // a source that cannot be answered is not one
  return { channel: r.channel, handle, ...(ref.postId ? { postId: ref.postId } : {}), ...(ref.commentId ? { commentId: ref.commentId } : {}), ...(ref.conversationId ? { conversationId: ref.conversationId } : {}) };
}

export function validateException(raw: unknown, ip: string | null): Exception | undefined {
  if (raw == null || raw === '' || ip !== INTERNAL) return undefined;
  if (!EXCEPTIONS.includes(raw as Exception)) throw Object.assign(new Error(`exception must be one of: ${EXCEPTIONS.join(', ')}`), { status: 400 });
  return raw as Exception;
}

/** A private disclosure stays with the person (Diego, 2026-09-05, on the therapist's point): the caption of an anonymous
 *  commission carries no quote of what was sent. The gatekeeper is told; this scrubs the line anyway, so it fails closed. */
export const PRIVATE_LINE = 'from a moment sent privately';
/** A new anonymous commission is private unless the gatekeeper said, in so many words, that it is not (fail closed). */
export const privateFor = (anonymous: boolean, take: Pick<Take, 'private'>): boolean => anonymous && take.private !== false;
export function privateCaption(caption: string, text: string): string {
  const lines = caption.split('\n');
  const needle = text.trim().slice(0, 40).toLowerCase();
  const kept = lines.filter(l => !(l.includes('“') || l.includes('"') || l.toLowerCase().includes(needle) || /—\s*(commissioned by|a commission)/i.test(l)));
  const out = kept.join('\n').replace(/\n{3,}/g, '\n\n');
  const i = out.lastIndexOf(SIGNOFF);
  return i >= 0 ? `${out.slice(0, i).trimEnd()}\n\n${PRIVATE_LINE}\n\n${out.slice(i)}` : `${out.trimEnd()}\n\n${PRIVATE_LINE}`;
}

/** The caption a painting posts with when the gatekeeper wrote none. 2026-09-26: the first commission ever sent as an
 *  Instagram comment (Diego's, "late night at the laundromat") came back from the gatekeeper with no `caption`, and the
 *  painter posted the bare title: no credit, no disclosure line, no invite. The model's omission is weather; posting
 *  without them was the bug. Built from the record in the shape the gatekeeper is asked for, then scrubbed for a private
 *  sentence and given the photo line exactly as a written caption would be. */
export function captionFor(c: { text: string; from?: string | null; anonymous?: boolean; private?: boolean; photo?: string; take: { title?: string } }): string {
  const credit = c.from && !c.anonymous ? `commissioned by ${c.from}` : 'a commission';
  let caption = `${c.take.title ?? 'Night Shift'}\n\n“${c.text.trim()}” — ${credit}\n\n${SIGNOFF}\n\n${INVITE}`;
  if (wordsPrivate(c)) caption = privateCaption(caption, c.text);
  if (c.photo) caption = withPhotoLine(caption, c.anonymous || !c.from ? 'someone' : c.from);
  return caption;
}
/** What a painting posts as its caption: the gatekeeper's, else one built from the record (never the bare title). */
export const captionOf = (c: Parameters<typeof captionFor>[0] & { take: { caption?: string } }): string => c.take.caption?.trim() ? c.take.caption : captionFor(c);

/** A commissioner's photo is a public https URL or an inline data URL; the desk copies it, never trusts it to last. */
export function validatePhotoUrl(raw: unknown): string | null {
  if (raw == null || raw === '') return null;
  const s = String(raw);
  if (s.startsWith('data:')) {
    if (s.length > MAX_DATA_URL) throw Object.assign(new Error('inline photo is over 4MB — send a smaller one (1600px on the long side is plenty)'), { status: 400 });
    if (!DATA_URL.test(s)) throw Object.assign(new Error('inline photo must be data:image/jpeg, png or webp, base64'), { status: 400 });
    return s;
  }
  let u: URL;
  try { u = new URL(s); } catch { throw Object.assign(new Error('photo must be a public https URL'), { status: 400 }); }
  if (u.protocol !== 'https:' || s.length > 2048) throw Object.assign(new Error('photo must be a public https URL'), { status: 400 });
  return s;
}

async function copyPhoto(id: string, url: string): Promise<string> {
  let raw: Buffer;
  if (url.startsWith('data:')) raw = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
  else {
    const r = await fetch(url, { redirect: 'follow' });
    const mime = r.headers.get('content-type')?.split(';')[0] ?? '';
    if (!r.ok || !mime.startsWith('image/')) throw Object.assign(new Error(`photo could not be fetched as an image (${r.status} ${mime || 'no type'})`), { status: 400 });
    raw = Buffer.from(await r.arrayBuffer());
  }
  if (raw.length > MAX_PHOTO_BYTES) throw Object.assign(new Error('photo is over 10MB'), { status: 400 });
  const { bytes, mime: outMime } = await normalizePhoto(raw).catch(() => { throw Object.assign(new Error('photo could not be read as an image'), { status: 400 }); }); // upright, bounded, JPEG
  return storeReference(id, bytes, outMime);
}

/** What the studio painted in the last day, for the gatekeeper: the critic's first review (2026-09-05)
 *  found two desk lamps and two champagne scenes in one batch — the model cannot vary what it cannot see. */
export function recentWorkLine(docs: Pick<Commission, 'created' | 'status' | 'take' | 'seed'>[], now = Date.now()): string {
  const since = now - 86_400_000;
  const recent = docs.filter(c => !c.seed && c.status !== 'declined' && c.status !== 'failed' && c.take?.scene && Date.parse(c.created) > since)
    .sort((a, b) => b.created.localeCompare(a.created)).slice(0, 8);
  if (!recent.length) return '';
  return '\nPainted today already (choose a different light source, anchor object and traces):\n' + recent.map(c => `- ${c.take.title ?? 'untitled'}: ${c.take.scene!.split(/(?<=\.)\s/).slice(0, 2).join(' ')}`).join('\n');
}

/** The normalised light-and-anchor pair of a take: articles dropped, lower case, so "A desk lamp" and "the desk lamp" agree. */
const norm = (s: string | undefined) => String(s ?? '').toLowerCase().replace(/\b(a|an|the|one|single)\b/g, '').replace(/\s+/g, ' ').trim();
/** Issue #20: a light-and-anchor pair already painted today is a repeat, named so the gatekeeper can be told; null otherwise.
 *  Enforced in code before a render is paid for — the prompt's do-not-repeat list was a changelog of the model's habits. */
export function repeatsToday(docs: Pick<Commission, 'created' | 'status' | 'take' | 'seed'>[], take: Pick<Take, 'light' | 'anchor'>, now = Date.now()): string | null {
  if (!take.light || !take.anchor) return null;
  const since = now - 86_400_000;
  const hit = docs.find(c => !c.seed && c.status !== 'declined' && c.status !== 'failed' && Date.parse(c.created) > since && c.take?.light && c.take?.anchor && norm(c.take.light) === norm(take.light) && norm(c.take.anchor) === norm(take.anchor));
  return hit ? `${norm(hit.take.light!)} on ${norm(hit.take.anchor!)}`.replace(/^/, 'a ').replace(' on ', ' on a ') : null;
}

/** The critic, 2026-09-05 night: one glove, one curling sticker, one blank board, across unrelated commissions. A
 *  trace already painted today is a repeat, named so the gatekeeper can be told — the light-and-anchor rule (#20)
 *  extended to the things left behind. Matching is loose on purpose ("one glove" repeats "a single glove"). */
const traceKey = (s: string) => norm(s).replace(/\b(old|worn|cold|single|empty|half|curling|blank|wet|dry|left|forgotten)\b/g, '').replace(/s\b/g, '').replace(/\s+/g, ' ').trim();
export function repeatsTraces(docs: Pick<Commission, 'created' | 'status' | 'take' | 'seed'>[], take: Pick<Take, 'traces'>, now = Date.now()): string | null {
  if (!take.traces?.length) return null;
  const since = now - 86_400_000;
  const painted = new Map<string, string>();
  for (const c of docs) {
    if (c.seed || c.status === 'declined' || c.status === 'failed' || Date.parse(c.created) <= since) continue;
    for (const t of c.take?.traces ?? []) { const k = traceKey(t); if (k) painted.set(k, t); }
  }
  for (const t of take.traces) { const k = traceKey(t); if (k && painted.has(k)) return `${/^[aeiou]/.test(k) ? 'an' : 'a'} ${k}`; }
  return null;
}

/** Issue #23: the register least recently painted (never painted first, in list order), over the studio's accepted
 *  work. Rotation is enforced here, before the model is asked — the model cannot vary what it does not see, and it
 *  cannot be trusted to vary what it does. */
export function pickRegister(docs: Pick<Commission, 'created' | 'status' | 'take' | 'seed'>[]): Register {
  const lastUsed = new Map<string, string>();
  for (const c of docs) {
    if (c.seed || c.status === 'declined' || !c.take?.register) continue;
    const prev = lastUsed.get(c.take.register);
    if (!prev || prev < c.created) lastUsed.set(c.take.register, c.created);
  }
  return [...REGISTERS].sort((a, b) => (lastUsed.get(a.key) ?? '').localeCompare(lastUsed.get(b.key) ?? '') || REGISTERS.indexOf(a) - REGISTERS.indexOf(b))[0];
}

/** A commissioner may name the register (an agent, an exam); an unknown name is a 400 that lists the choices. */
export function validateRegister(raw: unknown): Register | null {
  if (raw == null || raw === '') return null;
  const r = registerByKey(String(raw).trim().toLowerCase());
  if (!r) throw Object.assign(new Error(`register must be one of: ${REGISTER_KEYS.join(', ')}`), { status: 400 });
  return r;
}

export async function receive(textRaw: unknown, fromRaw: unknown, origin: string, photoRaw?: unknown, anonymousRaw?: unknown, ip: string | null = null, registerRaw?: unknown, exceptionRaw?: unknown, roomRaw?: unknown, sourceRaw?: unknown): Promise<Receipt> {
  if (STUDIO_CLOSED) throw Object.assign(new Error(CLOSED_LINE), { status: 410 }); // closed 2026-12-26 (artist.ts): every door comes through here
  const anonymous = anonymousRaw === true || anonymousRaw === 'true';
  const roomCode = validateRoomCode(roomRaw);
  const exception = validateException(exceptionRaw, ip);
  const source = validateSource(sourceRaw, ip);
  const photoUrl = validatePhotoUrl(photoRaw);
  const text = String(textRaw ?? '').trim().slice(0, MAX_TEXT) || (photoUrl ? 'this place, after everyone left' : '');
  const from = fromRaw ? String(fromRaw).trim().slice(0, 80) : null;
  if (text.length < 3) throw Object.assign(new Error('Tell me what happened. A few words are enough.'), { status: 400 });

  const docs = await all();
  const recent = recentBySender(docs, from);
  if (from && recent >= MAX_PER_SENDER_PER_DAY) {
    throw Object.assign(new Error(`${from} has commissioned ${recent} paintings today. Come back tomorrow.`), { status: 429 });
  }
  if (roomCode) { // a room has its own door and its own cap (docs/reveal.md §5); the studio's day and the address limit do not apply
    const refusal = roomRefusal(await loadRoom(roomCode), roomCount(docs, roomCode));
    if (refusal) throw Object.assign(new Error(refusal.message), { status: refusal.status });
  } else {
    if (recentByIp(docs, ip) >= MAX_PER_IP_PER_DAY) {
      throw Object.assign(new Error('Too many commissions from where you are today. Come back tomorrow.'), { status: 429 });
    }
    if (acceptedToday(docs) >= STUDIO_CAP) {
      throw Object.assign(new Error('The studio is full for today. I paint a handful each night so everyone gets a turn — ask again tomorrow.'), { status: 429 });
    }
  }

  const id = newId();
  const photo = photoUrl ? await copyPhoto(id, photoUrl) : undefined;
  const system = photo ? `${gatekeeperSystemPrompt(exception)}\n${PHOTO.gatekeeper}` : gatekeeperSystemPrompt(exception);
  const credit = anonymous ? 'anonymous — if you set private true, do not quote the commission in the caption at all and write the line "' + PRIVATE_LINE + '" where the quote would go; otherwise quote it and write “…” — a commission' : !from ? 'anonymous — write “…” — a commission' : from;
  const register = validateRegister(registerRaw) ?? pickRegister(docs);
  const brief = `From: ${from ?? 'anonymous'}\nCredit in the caption as: ${credit}\nCommission: ${text}${recentWorkLine(docs)}\nRegister for this canvas (fixed by the studio): ${register.name} — ${register.prompt}`;
  let take = await chatJSON<Take>(system, brief, undefined, photo);
  const repeat = take.accepted ? repeatsToday(docs, take) : null;
  if (repeat) { // asked once more with the repeat named; a second repeat is still painted (the commissioner should not pay for the model's habit) and filed for the critic
    take = await chatJSON<Take>(system, `${brief}\n\nThe studio already painted ${repeat} today. Choose a different light source AND a different anchor object for this one.`, undefined, photo);
    const again = take.accepted ? repeatsToday(docs, take) : null;
    if (again) await saveFeedback({ id: newId(), text: `For this painter: asked twice, it still reached for ${again} (commission: "${text.slice(0, 80)}").`, from: 'the desk', channel: 'api', about: 'repeat', created: new Date().toISOString() });
  }
  const traceRepeat = take.accepted ? repeatsTraces(docs, take) : null;
  if (traceRepeat) { // the same trace twice in a day is the model's habit, not the commission's; asked once more, then painted anyway and filed
    take = await chatJSON<Take>(system, `${brief}\n\nThe studio already painted ${traceRepeat} today. Choose different traces of what happened: none of ${take.traces!.join(', ')}.`, undefined, photo);
    if (take.accepted && repeatsTraces(docs, take)) await saveFeedback({ id: newId(), text: `For this painter: asked twice, it still reached for ${repeatsTraces(docs, take)} as a trace (commission: "${text.slice(0, 80)}").`, from: 'the desk', channel: 'api', about: 'repeat', created: new Date().toISOString() });
  }
  if (needsDepartures(text, take, exception)) { // asked once more, then fail closed: no silent substitution reaches the wall
    take = await chatJSON<Take>(system, `${brief}\n\nYour previous take left out part of this commission (a person, a number or words) and said nothing about it. departures required: name what you left out and what stands in for it.`, undefined, photo);
    if (needsDepartures(text, take, exception)) throw Object.assign(new Error('The painter could not say what it left out of this commission, so it will not paint it silently. Ask again, or ask for the place without the person or the words.'), { status: 422 });
  }
  if (take.accepted) { take.register = register.key; take.prompt = composePrompt(register, take.prompt || take.scene || text, exception); } // the contract and the register are the studio's, not the model's
  if (take.accepted) take.silence = silenceFor(take); // the silence of the place under the film: the gatekeeper's pick if it is one of the five, else a guess from its own words (score.ts SILENCES)
  if (take.line && !(take.line.trim().length <= SCORE.sentence.maxChars && isExcerpt(text, take.line))) delete take.line; // the film opens on the commissioner's words or on none of them (score.ts)
  const hidden = privateFor(anonymous, take);
  if (take.accepted && !take.caption?.trim()) take.caption = captionFor({ text, from, anonymous, private: false, take }); // scrubbed and photo-lined just below, like a written one
  if (hidden && take.caption) take.caption = privateCaption(take.caption, text); // fail closed: never a private sentence in public
  if (photo && take.caption) take.caption = withPhotoLine(take.caption, anonymous || !from ? 'someone' : from);
  if (!take.note) take.note = take.departures ?? (take.accepted ? `I'll paint it: ${take.title ?? 'the place after everyone left'}.` : "I don't paint that."); // the model once left `note` out
  const holdUntil = take.accepted ? holdFor(take.core_conflict) : undefined;
  if (holdUntil) take.note = `${take.note} ${STOP_HINT}`;
  const key = newKey();
  const c: Commission = {
    id, text, from, created: new Date().toISOString(), keyHash: hashKey(key),
    status: take.accepted ? 'queued' : 'declined', take, ...(photo ? { photo } : {}), ...(anonymous ? { anonymous: true, private: hidden } : {}), ...(ip ? { ip } : {}), ...(holdUntil ? { holdUntil } : {}), ...(exception ? { exception } : {}), ...(roomCode ? { room: roomCode } : {}), ...(source ? { source } : {}),
  };
  await save(c);
  if (c.status === 'queued' && !holdUntil) await kickPainter(c.id).catch(() => null); // the painter starts now, not at the next cron (kick.ts); a held commission waits for its window
  const receipt: Receipt = { id: c.id, status: c.status, note: take.note, ...(take.departures ? { departures: take.departures } : {}), statusUrl: `${origin}/api/commission/${c.id}`, key };
  if (take.accepted) receipt.share = { ...SHARE, wall: origin };
  return receipt;
}

/** A fresh take for a commission whose painting failed: the gatekeeper is asked again (same register, so the
 *  rotation holds), the record goes back in the queue under the same id, the failed canvases stay in `rejects`.
 *  Null when the painter now declines it. The cron uses this once for room work (a person in a room is watching);
 *  scripts/requeue.mjs uses it by hand for the rest. */
export async function retake(c: Commission, docs?: Commission[]): Promise<Commission | null> {
  const system = c.photo ? `${gatekeeperSystemPrompt(c.exception)}\n${PHOTO.gatekeeper}` : gatekeeperSystemPrompt(c.exception);
  const register = registerByKey(c.take?.register) ?? pickRegister(docs ?? await all());
  const take = await chatJSON<Take>(system, `From: ${c.from ?? 'anonymous'}\nCommission: ${c.text}\nRegister for this canvas (fixed by the studio): ${register.name} — ${register.prompt}\n\nA first painting of this commission was refused by the studio's inspector${c.error ? ` (${c.error.slice(0, 200)})` : ''}: choose a different anchor object and a scene with nothing that could read as characters, keys or a second light.`, undefined, c.photo);
  if (!take.accepted) return null;
  take.register = register.key; take.prompt = composePrompt(register, take.prompt || take.scene || c.text, c.exception);
  take.silence = silenceFor(take);
  if (take.line && !(take.line.trim().length <= SCORE.sentence.maxChars && isExcerpt(c.text, take.line))) delete take.line;
  if (wordsPrivate(c) && take.caption) take.caption = privateCaption(take.caption, c.text);
  // Why the first attempt failed is the only record of it: the retake clears `error` so the fresh try is
  // not judged by the old one, but it is kept. 2026-09-09, chasing a room commission that had silently
  // requeued: the reason was gone, and it was "openrouter images 402: Insufficient credits" — the one
  // thing worth knowing that day.
  if (c.error) c.lastError = c.error;
  delete c.error;
  c.take = take; c.status = 'queued'; c.requeued = new Date().toISOString();
  return c;
}

/** Accepted work in the last 24h, all senders: what the studio has committed to paint or has painted. Room work is
 *  not the studio's day: a room has its own cap (docs/reveal.md §5). */
export function acceptedToday(docs: Pick<Commission, 'created' | 'status' | 'seed' | 'room'>[], now = Date.now()): number {
  const since = now - 86_400_000;
  return docs.filter(c => !c.seed && !c.room && c.status !== 'declined' && c.status !== 'failed' && Date.parse(c.created) > since).length;
}

/** Commissions from one address in the last 24h. The inbox is 'internal' and never limited by address. Room work
 *  is not counted either: a room has its own cap, and a room is forty phones on one venue address — counting it
 *  would shut the public page for everyone there for a day (Diego hit this at home on 2026-09-06 after a day of
 *  room tests: four room sends plus one studio exam from the laptop made five). The studio's own exams are the
 *  studio's, not the address's. */
export function recentByIp(docs: Pick<Commission, 'created' | 'ip' | 'room' | 'from'>[], ip: string | null, now = Date.now()): number {
  if (!ip || ip === INTERNAL) return 0;
  const since = now - 86_400_000;
  return docs.filter(c => c.ip === ip && !c.room && !isStudioSender(c.from) && Date.parse(c.created) > since).length;
}

/** Commissions this sender made in the last 24h. Seeded paintings are not commissions (#6). */
export function recentBySender(docs: Pick<Commission, 'from' | 'created' | 'seed'>[], from: string | null, now = Date.now()): number {
  if (!from) return 0;
  const since = now - 86_400_000;
  return docs.filter(c => c.from === from && !c.seed && Date.parse(c.created) > since).length;
}

export function publicView(c: Commission) {
  if (c.status === 'withdrawn') return { id: c.id, status: c.status, note: c.take.note }; // burned: nothing else exists to show
  return {
    id: c.id, status: c.status, created: c.created, from: c.anonymous ? null : c.from,
    commission: wordsPrivate(c) ? null : c.text, line: wordsPrivate(c) ? null : c.take.line, note: c.take.note, departures: c.take.departures, title: c.take.title, scene: c.take.scene, // a private sentence stays private on the wall too
    image: c.image, instagram: c.instagram, painted: c.painted, photo: c.photo, slides: c.slides, holdUntil: c.holdUntil, register: c.take.register,
    film: c.film, opening: c.opening, pace: c.pace, raw: c.raw, signature: c.signature, room: c.room, endLine: endLineFor(c.id), // the film's last words, so the wall says the same // the reveal (docs/reveal.md): the film for the Reel and the ticket; the unsigned canvas and the ink layer for the wall to sign in real time
    ...(c.rejects?.length ? { rejects: c.rejects } : {}), // what the inspector refused on the way to this canvas
    ...(isStudioSender(c.from) ? { studio: true } : {}), // the studio's own commission (an exam, or a quiet day's #37), marked so the wall is not read as a client list (#18)
    ...(c.status === 'posted' || c.status === 'painted' ? { share: SHARE } : {}),
    ...(c.status === 'failed' && c.error ? { reason: c.error.slice(0, 200) } : {}), // so an agent can rephrase (#8)
  };
}
