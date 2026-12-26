// The studio's state as one public query — no secrets, no personal data. For Diego, for agents
// (MCP tool studio_status), and for the critic. "State is a query" is the house rule.
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { all, latestCritiques } from './_lib/store.js';
import { STUDIO_CAP, acceptedToday, isHeld } from './_lib/desk.js';
import { ARTIST, STUDIO_CLOSED } from './_lib/artist.js';
import { audience, instagramAccount, postInsights } from './_lib/zernio.js';
import { captionMatches } from './_lib/reconcile.js';
import { EXAMS, examSat, nextExam } from './_lib/exams.js';
import { PACE_KEYS } from './_lib/score.js';

/** Issue #48: per pace, how many Reels have Instagram's numbers, their views, and the share swiped away in the first
 *  three seconds (weighted by views, and the plain mean, since one Reel that reaches strangers can outweigh ten).
 *  Reels from before paces (pace null) are the old baseline and stay out. One pace wins after ten Reels of each. */
export function paceReadout(reels: { pace?: string | null; views?: number | null; skipRate?: number | null }[]) {
  const r1 = (x: number) => Math.round(x * 10) / 10;
  return Object.fromEntries(PACE_KEYS.map(p => {
    const rs = reels.filter(r => r.pace === p && r.views && r.skipRate != null);
    const views = rs.reduce((a, r) => a + r.views!, 0);
    return [p, { reels: rs.length, views, skipRate: views ? r1(rs.reduce((a, r) => a + r.skipRate! * r.views!, 0) / views) : null, skipRateMean: rs.length ? r1(rs.reduce((a, r) => a + r.skipRate!, 0) / rs.length) : null }];
  }));
}

export async function studioStatus() {
  const docs = (await all()).filter(c => !c.seed);
  const day = Date.now() - 86_400_000;
  const today = docs.filter(c => Date.parse(c.created) > day);
  const posted = docs.filter(c => c.status === 'posted');
  const spentToday = today.reduce((s, c) => s + (c.cost ?? 0), 0);
  const last = posted.sort((a, b) => (b.painted ?? '').localeCompare(a.painted ?? ''))[0];
  const critiques = await latestCritiques(1).catch(() => []);
  const aud = await audience().catch(() => null);
  const insights = await instagramAccount().then(a => a ? postInsights(a.id) : null).catch(() => null); // Instagram's own numbers per post, through Zernio; null when it cannot be read
  const reels = posted.filter(c => c.film && c.mediaId && (c.postedAs ? c.postedAs !== 'stills' : /\/reel\//.test(c.instagram ?? ''))).sort((a, b) => (b.painted ?? '').localeCompare(a.painted ?? '')).map(c => { const i = insights?.get(c.mediaId!); return { id: c.id, title: c.take.title, at: c.painted, instagram: c.instagram, distribution: c.distribution ?? 'feed', pace: c.pace ?? null, postedAs: c.postedAs ?? null, ...(i ? { views: i.views, reach: i.reach, held: i.held, avgWatchS: i.avgWatchS, skipRate: i.skipRate, shares: i.shares, saves: i.saves, comments: i.comments, syncedAt: i.syncedAt } : { views: null }) }; });
  return {
    artist: ARTIST.name, closed: STUDIO_CLOSED, build: process.env.BUILD_ID ?? null, // set per deployment by scripts/deploy-prod.sh; how the deploy proves itself
    instagram: `https://www.instagram.com/${ARTIST.handle}/`,
    queue: { waiting: docs.filter(c => c.status === 'queued' && !isHeld(c)).length, held: docs.filter(isHeld).length, painting: docs.filter(c => c.status === 'painting').length },
    today: { accepted: acceptedToday(docs), cap: STUDIO_CAP, declined: today.filter(c => c.status === 'declined').length, failed: today.filter(c => c.status === 'failed').length, cancelled: today.filter(c => c.cancelled).length, renderSpendUsd: Number(spentToday.toFixed(3)) },
    takedowns: docs.filter(c => c.status === 'withdrawn' && c.instagram && !c.withdrawn?.instagramDown).map(c => ({ id: c.id, instagram: c.instagram, since: c.withdrawn?.at })), // burned, and a person still has to delete the post: the one step Zernio cannot do on Instagram
    allTime: { posted: posted.length, withdrawn: docs.filter(c => c.status === 'withdrawn').length, renderSpendUsd: Number(docs.reduce((s, c) => s + (c.cost ?? 0), 0).toFixed(2)), photoCommissions: docs.filter(c => c.photo).length, fromInstagram: docs.filter(c => c.source).length },
    audience: aud, // followers/follows/posts — Zernio's daily snapshot; baseline 2026-09-05: 1 follower
    lastPosted: last ? { id: last.id, title: last.take.title, at: last.painted, instagram: last.instagram, film: last.film ?? null, filmMs: last.filmMs ?? null, filmError: last.filmError ?? null, postedAs: last.postedAs ?? null, /* the reveal (docs/reveal.md): the film, how long the server took to make it, and the SHAPE Instagram took — a refused carousel falls back to the plain Reel and would otherwise do so unseen */ captionOnInstagram: captionMatches(last) == null ? 'not read back yet' : captionMatches(last) ? 'matches what was sent' : 'DIFFERS from what was sent' } : null, // issue #22: a publish that cannot be read back is a claim
    captionMismatches: posted.filter(c => captionMatches(c) === false).map(c => c.id),
    // the A/B of the opening (score.ts OPENINGS): every posted Reel by its opening, newest first, to read against each Reel's retention graph in Instagram's insights
    openings: { dark: posted.filter(c => c.film && c.opening === 'dark').map(c => ({ id: c.id, title: c.take.title, instagram: c.instagram })), lit: posted.filter(c => c.film && c.opening === 'lit').map(c => ({ id: c.id, title: c.take.title, instagram: c.instagram })) },
    // every posted film with what Instagram reports for it (#11): views, reach, and how much of the film was
    // watched. The number the score is judged by; read it here instead of the app's insights by hand. Newest first.
    // The test is "did the POST carry the film", which is not the same as "does this painting have one" —
    // a still post with a film backfilled later is not a filmed post. That used to be read off a /reel/
    // permalink, and since 2026-09-09 a filmed painting posts as a carousel and lands on /p/, which would
    // have emptied this list without a word. `postedAs` says it outright; the URL is the fallback for
    // records written before that field existed.
    reels,
    paces: paceReadout(reels), // issue #48: the swipe-away rate of each opening pace, from the Reels filmed since it shipped
    lastCritique: critiques[0] ? { date: critiques[0].date, paintings: critiques[0].paintings, patterns: critiques[0].patterns, exam: critiques[0].exam ?? null, quiet: critiques[0].quiet ?? null, budget: critiques[0].budget ?? null } : null,
    exams: { sat: EXAMS.filter(e => examSat(e, docs)).map(e => e.key), next: nextExam(docs)?.key ?? null }, // the studio sits one each morning at the critic's run; a sitting that never filed shows as lastCritique.exam with a non-2xx status
    limits: { perSenderPerDay: 3, perAddressPerDay: 5, studioPerDay: STUDIO_CAP },
  };
}

export default async function handler(_req: VercelRequest, res: VercelResponse) {
  try { return res.setHeader('Cache-Control', 's-maxage=60').json(await studioStatus()); }
  catch (e: any) { return res.status(500).json({ error: e.message }); }
}
