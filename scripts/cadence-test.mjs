#!/usr/bin/env node
/**
 * What actually buys a commentary call.
 *
 * The service logs for a 41-minute ride on 22 Nov show 78 calls at a
 * near-perfect 31-second spacing. That is not event-driven commentary, and the
 * reason was GAP_OPENING/GAP_CLOSING: they fire when one rider's gap moves
 * three seconds in ten, which in a group is true of somebody almost
 * continuously, so shouldFireNow()'s "a moderate event, once 25s have passed"
 * branch was satisfied on essentially every tick. A metronome wearing the
 * costume of event detection — and one that spent the whole anonymous monthly
 * allowance in a single ride on drift rather than on racing. (It did NOT, as
 * this header once claimed, push an ATTACK to third in the EVENTS block:
 * buildEventsText() sorts by score, so an ATTACK is always first. The cost was
 * the call itself.)
 *
 * Nothing in the suite could see this. overlay-boot-test.mjs drives `nearby`
 * in a tight loop, so every sample carries the same millisecond, sampleAgo()
 * never finds a reading ten seconds old and detectEvents() never reaches its
 * gap branch at all. So this drives a CLOCK: one tick per simulated second,
 * with Date.now() under the test's control, which is the only way the
 * thresholds and cooldowns are real.
 *
 * One process per case — announcer.mjs holds module-level tracks, cooldowns
 * and pendingEvents, and migrates at import.
 *
 *   node scripts/cadence-test.mjs
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

let bad = 0;
const check = (n, ok, d = '') => {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${n}${d ? ' — ' + d : ''}`);
    if (!ok) bad++;
};
const section = t => console.log(`\n=== ${t} ===`);

const CHILD = `
import { installGlobals, loadAnnouncer, el } from '${join(REPO, 'scripts/lib/stub-dom.mjs')}';
installGlobals();
const { mod, common: { settingsStore, subscribed } } = await loadAnnouncer();

// A clock the test owns. Both the nearby handler and lastGenerationEnd read
// Date.now(), so this is the whole of the cadence's sense of time.
let T = 1700000000000;
Date.now = () => T;

const CASE = JSON.parse(process.env.CASE || '{}');
for (const [k, v] of Object.entries(CASE.settings || {})) settingsStore.set(k, v);

// Every call is captured and failed: the fetch IS the thing being counted, and
// a real response would drag speech and history into a cadence test.
const calls = [];
console.error = () => {};
console.info = () => {};
globalThis.fetch = async (url, opts) => {
    calls.push({ at: (T - 1700000000000) / 1000, body: String(opts?.body || '') });
    throw new Error('captured — no network in this test');
};

await mod.lunaticAnnouncerMain();
const nearby = subscribed.get('nearby');
if (typeof nearby !== 'function') { process.stdout.write('{"error":"no nearby subscriber"}'); process.exit(0); }

/** One rider. gap is Sauce's sign convention: NEGATIVE means up the road. */
const rider = (id, gap, p5, p60) => ({
    athleteId: id, gap, watching: false,
    athlete: { fullname: 'R' + id, sanitizedFullname: 'Rider ' + id, weight: 70 },
    state: { heartrate: 160, speed: 40, grade: 0.02, power: p5 },
    stats: { power: { smooth: { 5: p5, 60: p60 } } }
});
const me = { athleteId: 99, gap: 0, watching: true,
    athlete: { fullname: 'You', sanitizedFullname: 'You', weight: 75 },
    state: { heartrate: 165, speed: 40, grade: 0.02, power: 300 },
    stats: { power: { smooth: { 5: 300, 60: 300 } } } };

/**
 * The scenario. Rider 1 rides away up the road at 0.4 s/s — a NEGATIVE gap,
 * per the convention noted on the rider() helper above — fast enough to clear
 * GAP_OPENING's 3-seconds-in-ten, deliberately short of DROPPED's 5, which is
 * exactly the everyday pack drift that was buying a call every 25 seconds.
 * Rider 2 sits steady. Nobody attacks and nobody cracks unless the case says.
 */
function frame(sec) {
    const drift = -12 - 0.4 * sec;
    let p5 = 300, p60 = 300;
    if (CASE.attackAt != null && sec >= CASE.attackAt && sec < CASE.attackAt + 6) {
        p5 = 520;                 // >= 400 and >= 1.6x the last minute
    }
    if (CASE.crackAt != null && sec >= CASE.crackAt) {
        p5 = 100; p60 = 260;      // <= 0.55x, and the gap is already widening
    }
    return [rider(1, drift, p5, p60), me, rider(2, 8, 290, 295)];
}

const settle = () => new Promise(r => setImmediate(r));

// Second 0 is the first tick of ride data, which fires once by design
// (firstDataFired) whatever the cadence says. Everything measured here is what
// happens AFTER that, so the first call is dropped from the count below.
for (let sec = 0; sec <= (CASE.seconds ?? 90); sec++) {
    nearby(frame(sec));
    await settle();
    T += 1000;
}

process.stdout.write(JSON.stringify({
    first: calls[0]?.at ?? null,
    after: calls.slice(1).map(c => c.at),
    // The prompt of the last call, to see whether a demoted kind still reaches it.
    lastBody: calls.length ? calls[calls.length - 1].body : ''
}));
process.exit(0);
`;

function run(settings, extra = {}) {
    const r = spawnSync(process.execPath, ['--input-type=module', '--eval', CHILD], {
        env: { ...process.env, CASE: JSON.stringify({ settings, ...extra }) },
        encoding: 'utf8',
        timeout: 30_000
    });
    if (r.error) return { error: String(r.error.message || r.error) };
    try { return JSON.parse(r.stdout); } catch { return { error: r.stderr || r.stdout || 'no output' }; }
}

// A key, so isProviderConfigured() is true; events on; no clock at all, so the
// ONLY thing that can buy a call is an event.
const EVENTS_ONLY = { claudeApiKey: 'fake-anthropic-key-cadence', aiProvider: 'anthropic',
    eventDriven: true, updateInterval: 0, minInterval: 12 };

// ---------------------------------------------------------------------------
section('gap drift alone does not buy a call');
let r = run(EVENTS_ONLY);
check('the first tick of ride data still speaks', r.first === 0, String(r.first ?? r.error));
// THE regression test. Before this change: a call at ~26s, then ~51s, ~76s —
// GAP_OPENING scoring 6 and the 25-second branch doing the rest.
check('and then 90 seconds of a rider sliding backwards says nothing',
    Array.isArray(r.after) && r.after.length === 0,
    r.after ? `fired at ${r.after.join('s, ')}s` : r.error);

// ---------------------------------------------------------------------------
section('it is not mute — a real event still buys one');
r = run(EVENTS_ONLY, { attackAt: 40 });
// Only the FIRST follow-up is asserted. generateCommentary() clears
// pendingEvents on success, and every call here is failed on purpose, so the
// attack stays pending and re-fires once minInterval is up — an artifact of
// capturing the request, not of the cadence.
check('an attack is spoken for', r.after?.length >= 1, r.after ? `fired at ${r.after.join('s, ')}s` : r.error);
check('and promptly, not on the next quarter minute',
    r.after?.[0] >= 40 && r.after?.[0] <= 46, String(r.after?.[0]));

// CRACKING scores 7. Demoting the gap kinds must not have demoted the tier
// they sat next to: this is the branch the metronome was abusing, working as
// designed for an event that deserves it.
r = run(EVENTS_ONLY, { crackAt: 40 });
check('a rider cracking does too', r.after?.length >= 1,
    r.after ? `fired at ${r.after.join('s, ')}s` : r.error);
check('after the 25-second wait its score asks for',
    r.after?.[0] >= 40, String(r.after?.[0]));

// ---------------------------------------------------------------------------
section('the longest-silence floor is what paces a quiet ride now');
r = run({ ...EVENTS_ONLY, updateInterval: 45 });
check('a quiet ride still gets a line', r.after?.length >= 1,
    r.after ? `fired at ${r.after.join('s, ')}s` : r.error);
// The honest size of this change: 25s -> 45s on the shipped default, not
// silence. Cutting the call rate further is the floor's job, not this one's.
check('paced by the floor, not by the 25-second branch', r.after?.[0] >= 45,
    `first follow-up at ${r.after?.[0]}s`);

// ---------------------------------------------------------------------------
section('a demoted event is still worth saying');
{
    // The point of demoting rather than deleting: the announcer should still be
    // able to describe the gap it is already talking about.
    const r2 = run({ ...EVENTS_ONLY, updateInterval: 45 });
    check('the prompt carries the gap drift as context',
        /GAP (OPENING|CLOSING)/.test(r2.lastBody || ''),
        (r2.lastBody || r2.error || '').match(/GAP [A-Z]+[^"\\n]*/)?.[0] || '(no EVENTS line)');
}

console.log(bad ? `\n${bad} check(s) failed.` : '\nall checks passed');
process.exit(bad ? 1 : 0);
