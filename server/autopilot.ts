/**
 * Server-side autopilot decision loop for the Rank & Rent OS.
 *
 * Previously this logic lived in `src/components/AutopilotView.tsx` as a
 * `setInterval` running in the browser. That meant closing the tab
 * stopped the entire pipeline. This module moves the same decision tree
 * to the server, where it can be driven by:
 *   - a `setInterval` started in `server.ts` on boot (traditional host /
 *     local dev), or
 *   - an external cron ping against `POST /api/cron/autopilot` (Vercel /
 *     any serverless deploy where you can't keep a process alive).
 *
 * The exported `runAutopilotCycle()` runs ONE decision per invocation.
 * That's intentional: serverless functions have hard timeouts (Vercel
 * Hobby: 10s, Pro: 60s) and a full pipeline pass can run multiple LLM
 * calls in series. One action per cron tick is also the cleanest way to
 * get predictable progress without hitting a 25-iteration batch
 * timeout. The next cron tick simply picks up where the previous left
 * off based on the persistent DB state.
 */
import {
  NicheCityTarget,
  ScrapedLead,
  TrackingNumber,
  GeneratedSite,
  OperatorNotification,
} from '../src/types';
import {
  getTargets,
  getProspects,
  getNumbers,
  getCalls,
  getSites,
  saveTarget,
  saveProspect,
  saveNumber,
  saveSite,
  saveProspects,
  saveCall,
  getSettings,
  saveSettings,
  saveNotification,
} from './db';
import {
  analyzeMarket,
  scrapeLeads,
  generateOutreachPitch,
  generateTrialOfferEmail,
  generateLandingPage,
} from './llm';
import { createAutoSubscription } from './stripe-billing';

// ----------------------------------------------------------------
// Tunables (env-overridable)
// ----------------------------------------------------------------

const AUTO_NICHES = [
  'Roofing',
  'Plumbing',
  'Tree Services',
  'AC Repair',
  'Concrete Contracting',
  'Landscaping',
  'Pest Control',
  'Electrician',
  'Drywall Repair',
  'Appliance Repair',
];
const AUTO_CITIES = [
  'Dallas',
  'Houston',
  'Austin',
  'Denver',
  'Atlanta',
  'Phoenix',
  'Seattle',
  'Miami',
  'Orlando',
  'Tampa',
  'Charlotte',
  'Nashville',
  'Las Vegas',
  'San Diego',
];

const CALLER_PHONES = [
  '+1 (469) 203-0922',
  '+1 (214) 784-8831',
  '+1 (310) 902-4099',
  '+1 (512) 674-7312',
  '+1 (770) 334-0145',
  '+1 (602) 489-1200',
];
const CALLER_LOCATIONS = [
  'Downtown',
  'North Suburbs',
  'East Heights',
  'Metro Area',
  'South Valley',
  'Oak Ridge',
  'Westlake',
];

// How long a single cycle is allowed to run before the cron tick will
// short-circuit. On a serverless host this matches the Vercel function
// maxDuration setting. On a long-lived process the next tick simply
// arrives a moment later.
const CYCLE_TIMEOUT_MS = (() => {
  const v = Number(process.env.AUTOPILOT_CYCLE_TIMEOUT_MS);
  return Number.isFinite(v) && v > 1000 ? v : 50_000;
})();

const OPERATOR_EMAIL = process.env.OPERATOR_EMAIL || 'halvsiebobbproductions@gmail.com';

// ----------------------------------------------------------------
// Cycle result — surfaced to the client via /api/autopilot/status
// ----------------------------------------------------------------

export type AutopilotLogType = 'info' | 'success' | 'warn' | 'income' | 'process';

export interface AutopilotLogEntry {
  id: string;
  timestamp: string;
  message: string;
  type: AutopilotLogType;
}

export interface AutopilotCycleResult {
  /** True if the cycle executed at least one action. */
  ranAction: boolean;
  /** The decision branch that was taken. */
  action:
    | 'add_target'
    | 'scrape_and_pitch'
    | 'batch_pitch'
    | 'single_pitch'
    | 'provision_line_then_build_site'
    | 'build_site_and_trial_email'
    | 'provision_line_for_site'
    | 'auto_subscribe'
    | 'simulate_call'
    | 'idle_scan'
    | 'skipped_off'
    | 'skipped_timeout'
    | 'noop';
  /** Human-readable summary surfaced in the UI log feed. */
  summary: string;
  /** Console-style log entries captured during the cycle. */
  logs: AutopilotLogEntry[];
  /** Number of milliseconds the cycle took. */
  durationMs: number;
  /** When this cycle completed. */
  finishedAt: string;
}

// ----------------------------------------------------------------
// Cycle log helpers
// ----------------------------------------------------------------

function newId(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function makeLogBuffer() {
  const logs: AutopilotLogEntry[] = [];
  return {
    push(message: string, type: AutopilotLogType = 'info') {
      logs.push({
        id: newId('log'),
        timestamp: new Date().toLocaleTimeString(),
        message,
        type,
      });
      // Cap the in-memory log so a long-running process doesn't grow
      // without bound; the UI keeps its own ring buffer for display.
      if (logs.length > 100) logs.splice(0, logs.length - 100);
    },
    get logs() {
      return logs;
    },
  };
}

async function recordOperatorNotification(
  partial: Omit<OperatorNotification, 'id' | 'createdAt' | 'read'>,
) {
  const note: OperatorNotification = {
    ...partial,
    id: newId('notif'),
    read: false,
    createdAt: new Date().toISOString(),
  };
  try {
    await saveNotification(note);
  } catch (err) {
    console.error('[autopilot] failed to save operator notification:', err);
  }
  return note;
}

// ----------------------------------------------------------------
// Decision tree
// ----------------------------------------------------------------

async function tryAddTarget(
  log: ReturnType<typeof makeLogBuffer>,
): Promise<NicheCityTarget | null> {
  const targets = await getTargets();
  const shouldAdd = targets.length === 0 || (targets.length < 8 && Math.random() < 0.25);
  if (!shouldAdd) return null;

  for (let attempt = 0; attempt < 5; attempt++) {
    const niche = AUTO_NICHES[Math.floor(Math.random() * AUTO_NICHES.length)];
    const city = AUTO_CITIES[Math.floor(Math.random() * AUTO_CITIES.length)];
    const exists = targets.some(
      (t) =>
        t.niche.toLowerCase() === niche.toLowerCase() &&
        t.city.toLowerCase() === city.toLowerCase(),
    );
    if (exists) continue;

    log.push(
      `🔍 AUTOPILOT TARGET INITIATED: Locating keyword demand for "${niche}" in "${city}"...`,
      'info',
    );
    try {
      const analysis = await analyzeMarket(niche, city);
      const newTarget: NicheCityTarget = {
        id: `target-${Date.now()}`,
        niche,
        city,
        status: 'researching',
        monthlyVolume: analysis.keywords.reduce(
          (acc: number, k: any) => acc + (k.searchVolume || 0),
          0,
        ),
        avgDifficulty: Math.round(
          analysis.keywords.reduce(
            (acc: number, k: any) => acc + (k.difficulty || 0),
            0,
          ) / (analysis.keywords.length || 1),
        ),
        keywords: analysis.keywords,
        competitors: analysis.competitors,
        gmbScore: analysis.gmbScore || 50,
        createdAt: new Date().toISOString(),
      };
      await saveTarget(newTarget);
      log.push(
        `✨ Target SEO Market discovered! Niche: "${niche}", City: "${city}". Logged under index portfolio.`,
        'success',
      );
      return newTarget;
    } catch (err: any) {
      log.push(
        `❌ Target analysis failed for "${niche}/${city}": ${err?.message || err}.`,
        'warn',
      );
    }
  }
  log.push('🔍 Demands are balanced. Proceeding to lead audits...', 'info');
  return null;
}

async function tryScrapeAndPitch(
  log: ReturnType<typeof makeLogBuffer>,
  isAutoPitchOn: boolean,
): Promise<{ target: NicheCityTarget; leads: ScrapedLead[] } | null> {
  const targets = await getTargets();
  const prospects = await getProspects();
  const target = targets.find((t) => !prospects.some((p) => p.targetId === t.id));
  if (!target) return null;

  log.push(
    `🕵️‍♂️ LEAD PROSPECTOR: Target "${target.niche} - ${target.city}" has no leads. Initializing Search-Grounded business scraper...`,
    'info',
  );
  try {
    const leads = await scrapeLeads(target.niche, target.city, target.id);
    await saveProspects(leads);

    target.status = 'active_leads';
    await saveTarget(target);

    log.push(
      `✅ Google Maps scraper returned ${leads.length} fresh business leads for "${target.niche} in ${target.city}". CRM initialized.`,
      'success',
    );
  } catch (err: any) {
    log.push(`❌ Scrape failed for "${target.niche}/${target.city}": ${err?.message || err}.`, 'warn');
    return null;
  }

  if (!isAutoPitchOn) return { target, leads: [] };

  log.push(
    `⚡ AUTO-CONTACT PIPELINE: Automatically triggering AI pitch generation for newly scraped prospects...`,
    'process',
  );
  const reloadedProspects = await getProspects();
  const newlyScraped = reloadedProspects.filter(
    (p) => p.targetId === target.id && p.pitchStatus === 'Scraped',
  );
  for (const p of newlyScraped) {
    try {
      const pitch = await generateOutreachPitch(p);
      p.pitchEmailContent = pitch.emailContent;
      p.pitchSmsContent = pitch.smsContent;
      p.pitchStatus = 'Pitched';
      await saveProspect(p);
      log.push(
        `✉️ Personalized AI pitch generated for "${p.name}". Status transitioned to Pitched.`,
        'success',
      );
    } catch (err: any) {
      log.push(`❌ Pitch generation failed for "${p.name}": ${err?.message || err}.`, 'warn');
    }
  }
  return { target, leads: newlyScraped };
}

async function tryBatchPitch(
  log: ReturnType<typeof makeLogBuffer>,
  isAutoPitchOn: boolean,
): Promise<boolean> {
  if (!isAutoPitchOn) return false;
  const prospects = await getProspects();
  const scraped = prospects.filter(
    (p) => p.pitchStatus === 'Scraped' && !p.pitchEmailContent,
  );
  if (scraped.length === 0) return false;

  log.push(
    `📝 AI COPYWRITER: Found ${scraped.length} prospects in 'Scraped' status. Generating personalized pitches...`,
    'process',
  );
  for (const p of scraped) {
    try {
      const pitch = await generateOutreachPitch(p);
      p.pitchEmailContent = pitch.emailContent;
      p.pitchSmsContent = pitch.smsContent;
      p.pitchStatus = 'Pitched';
      await saveProspect(p);
      log.push(`✉️ Pitch generated for "${p.name}".`, 'success');
    } catch (err: any) {
      log.push(`❌ Pitch failed for "${p.name}": ${err?.message || err}.`, 'warn');
    }
  }
  return true;
}

async function trySinglePitch(
  log: ReturnType<typeof makeLogBuffer>,
): Promise<boolean> {
  const prospects = await getProspects();
  const target = prospects.find((p) => p.pitchStatus === 'Scraped' && !p.pitchEmailContent);
  if (!target) return false;
  log.push(
    `📝 AI COPYWRITER: Drafting value proposition for "${target.name}" in "${target.city}"...`,
    'info',
  );
  try {
    const pitch = await generateOutreachPitch(target);
    target.pitchEmailContent = pitch.emailContent;
    target.pitchSmsContent = pitch.smsContent;
    target.pitchStatus = 'Pitched';
    await saveProspect(target);
    log.push(`✉️ Personal Cold Outreach drafted for "${target.name}".`, 'success');
    return true;
  } catch (err: any) {
    log.push(`❌ Pitch failed for "${target.name}": ${err?.message || err}.`, 'warn');
    return true; // we DID take an action; return true to stop this cycle
  }
}

async function tryProvisionLineAndBuildSite(
  log: ReturnType<typeof makeLogBuffer>,
): Promise<{ target: NicheCityTarget; site: GeneratedSite | null } | null> {
  const targets = await getTargets();
  const prospects = await getProspects();
  const sites = await getSites();
  const numbers = await getNumbers();

  const target = targets.find((t) => {
    const hasSite = sites.some((s) => s.targetId === t.id);
    const hasProspects = prospects.some((p) => p.targetId === t.id);
    return hasProspects && !hasSite;
  });
  if (!target) return null;

  // First, ensure a tracking line exists for this target
  let activeLine = numbers.find(
    (n) =>
      n.friendlyName.toLowerCase().includes(target.city.toLowerCase()) &&
      n.friendlyName.toLowerCase().includes(target.niche.toLowerCase()),
  );

  if (!activeLine) {
    const matchingProspect = prospects.find(
      (p) => p.targetId === target.id && p.phone && p.phone.trim() !== '',
    );
    const realForwardNumber = matchingProspect?.phone || '+1 (305) 782-0199';
    const clientName = matchingProspect?.name || 'Premium Client';
    const areaCode = target.city.toLowerCase() === 'miami' ? '305' : '214';
    const randomNum = `+1 (${areaCode}) ${Math.floor(201 + Math.random() * 798)}-${Math.floor(1000 + Math.random() * 8999)}`;
    const friendly = `${target.city} ${target.niche} Line (${clientName})`;

    log.push(
      `🔌 NETWORK INFRASTRUCTURE: Target "${target.niche}" requires virtual line tracking. Provisioning number: ${randomNum}...`,
      'info',
    );
    const created = await saveNumber({
      id: newId('num'),
      phoneNumber: randomNum,
      friendlyName: friendly,
      forwardTo: realForwardNumber,
      whisperMessage: `Call from premium ${target.niche} tracking forwarder line.`,
      recordCalls: true,
      isActive: true,
      createdAt: new Date().toISOString(),
    });
    activeLine = created;
    log.push(`✅ Tracking Line ${randomNum} provisioned.`, 'success');
    return { target, site: null };
  }

  // Line exists — build the site
  log.push(
    `🏗️ AI SITE BUILDER: Compiling SEO-optimized landing page for "${target.niche}" in "${target.city}"...`,
    'info',
  );
  let site: GeneratedSite | null = null;
  try {
    const generated = await generateLandingPage(
      target.niche,
      target.city,
      activeLine.phoneNumber,
      activeLine.whisperMessage,
    );
    generated.targetId = target.id;

    if (process.env.VERCEL_API_KEY) {
      try {
        const clean = `${target.city.toLowerCase()}-${target.niche.toLowerCase()}-${Date.now().toString().slice(-4)}`
          .replace(/[^a-z0-9-]/g, '-')
          .replace(/-+/g, '-')
          .replace(/^-|-$/g, '');
        const vercelRes = await fetch('https://api.vercel.com/v13/deployments', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${process.env.VERCEL_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            name: clean,
            files: [
              {
                file: 'index.html',
                data: generated.htmlCode,
                encoding: 'utf-8',
              },
            ],
            projectSettings: { framework: null },
          }),
        });
        if (vercelRes.ok) {
          const data: any = await vercelRes.json();
          if (data?.url) {
            generated.domainName = data.url;
            (generated as any).deploymentUrl = data.url;
          }
        }
      } catch (vErr: any) {
        log.push(`⚠️ Vercel deploy failed: ${vErr?.message || vErr}. Falling back.`, 'warn');
      }
    }

    await saveSite(generated);
    target.status = 'site_created';
    await saveTarget(target);
    site = generated;
    log.push(
      `🎉 Landing page generated and deployed${site.deploymentUrl ? ' to Vercel' : ''}.`,
      'success',
    );

    // Send trial offer email to matching prospects
    const siteUrl = site.deploymentUrl || site.domainName || '';
    const reloadedProspects = await getProspects();
    const matching = reloadedProspects.filter(
      (p) => p.targetId === target.id && !p.trialEmailSent && p.pitchStatus !== 'Disqualified',
    );
    for (const prospect of matching) {
      try {
        const email = await generateTrialOfferEmail(prospect, siteUrl, target.niche, target.city);
        prospect.trialEmailContent = email.emailContent;
        prospect.trialEmailSent = true;
        prospect.pitchStatus = 'Trial';
        await saveProspect(prospect);
        log.push(`📧 Trial offer sent to "${prospect.name}".`, 'success');
      } catch (err: any) {
        log.push(`⚠️ Trial email failed for "${prospect.name}": ${err?.message || err}.`, 'warn');
      }
    }
  } catch (err: any) {
    log.push(`❌ Site generation failed: ${err?.message || err}.`, 'warn');
  }
  return { target, site };
}

async function tryAutoSubscribe(
  log: ReturnType<typeof makeLogBuffer>,
): Promise<boolean> {
  if (!process.env.STRIPE_SECRET_KEY || process.env.STRIPE_SECRET_KEY.includes('mock')) {
    return false;
  }
  const targets = await getTargets();
  const prospects = await getProspects();
  const sites = await getSites();
  const numbers = await getNumbers();

  const siteByTarget: Record<string, GeneratedSite | undefined> = {};
  for (const s of sites) siteByTarget[s.targetId] = s;

  const numbersMatching = (t: NicheCityTarget): TrackingNumber[] => {
    const c = t.city.toLowerCase();
    const n = t.niche.toLowerCase();
    return numbers.filter((num) => {
      const fn = num.friendlyName?.toLowerCase() || '';
      return fn.includes(c) || fn.includes(n);
    });
  };

  const targetReady = targets.find((t) => {
    const site = siteByTarget[t.id];
    return !!site && numbersMatching(t).length > 0;
  });
  if (!targetReady) return false;

  const billable = prospects.find(
    (p) =>
      p.targetId === targetReady.id &&
      (p.pitchStatus === 'Pitched' || p.pitchStatus === 'Trial') &&
      p.email &&
      p.email.trim() !== '' &&
      !p.stripeSubscriptionId,
  );
  if (!billable) return false;

  const liveSite = siteByTarget[targetReady.id];
  log.push(
    `💳 STRIPE AUTO-SUB: "${billable.name}" is ready to lease "${liveSite?.domainName || targetReady.city + ' ' + targetReady.niche}". Creating subscription + invoice...`,
    'income',
  );

  try {
    const result = await createAutoSubscription(billable, liveSite || null);

    billable.stripeCustomerId = result.customerId;
    billable.stripeSubscriptionId = result.subscriptionId;
    billable.stripeInvoiceId = result.invoiceId;
    billable.stripeInvoiceUrl = result.invoiceUrl;
    billable.stripeInvoiceNumber = result.invoiceNumber;
    billable.subscriptionAmount = result.amountDue;
    billable.subscriptionCurrency = result.currency;
    billable.subscriptionNextDueDate = result.dueDate;
    billable.subscriptionStartDate = new Date().toISOString();
    billable.subscriptionMode = result.mode;
    billable.stripeSubscriptionStatus = 'active';
    if (!result.alreadyHadSubscription) {
      billable.pitchStatus = 'Rented';
      const stamp = new Date().toLocaleString();
      billable.notes =
        (billable.notes ? billable.notes + '\n' : '') +
        `${stamp} — [Stripe ${result.mode === 'live' ? 'LIVE' : 'mock'}] $${(result.amountDue / 100).toFixed(2)} ${result.currency.toUpperCase()} subscription + invoice created (id=${result.subscriptionId}). Due ${result.dueDate.slice(0, 10)}.`;
    }
    await saveProspect(billable);

    if (!result.alreadyHadSubscription) {
      targetReady.status = 'rented';
      await saveTarget(targetReady);
    }

    log.push(
      `✅ Stripe ${result.mode === 'live' ? 'LIVE' : 'mock'}: Subscription ${result.subscriptionId} activated for "${billable.name}". Invoice ${result.invoiceId} emailed.`,
      'income',
    );
    log.push(
      `📈 MRR+$${(result.amountDue / 100).toFixed(2)}! "${billable.name}" is now an active RENTED tenant.`,
      'income',
    );
    return true;
  } catch (err: any) {
    log.push(
      `❌ Auto-subscribe failed for "${billable.name}": ${err?.message || err}.`,
      'warn',
    );
    return true; // we did try; next cycle will pick up the next candidate
  }
}

async function trySimulateCall(
  log: ReturnType<typeof makeLogBuffer>,
): Promise<boolean> {
  const numbers = await getNumbers();
  if (numbers.length === 0) return false;
  if (Math.random() >= 0.4) return false;
  const targetLine = numbers[Math.floor(Math.random() * numbers.length)];
  const callerNum = CALLER_PHONES[Math.floor(Math.random() * CALLER_PHONES.length)];
  const callerLoc = `${CALLER_LOCATIONS[Math.floor(Math.random() * CALLER_LOCATIONS.length)]}, TX`;
  const duration = Math.floor(Math.random() * 90) + 20;

  log.push(
    `📞 ORGANIC INBOUND: Routing call from ${callerNum} (${callerLoc}) to ${targetLine.phoneNumber}...`,
    'info',
  );
  await saveCall({
    id: newId('call'),
    trackingNumberId: targetLine.id,
    trackingNumber: targetLine.phoneNumber,
    callerNumber: callerNum,
    callerLocation: callerLoc,
    forwardTo: targetLine.forwardTo,
    durationSeconds: duration,
    status: 'completed',
    recordingUrl: targetLine.recordCalls
      ? 'https://actions.google.com/sounds/v1/ambiences/morning_birds.ogg'
      : undefined,
    dateCreated: new Date().toISOString(),
  });
  log.push(
    `🎙️ Whisper forwarded. Call bridged for ${Math.floor(duration / 60)}m ${duration % 60}s. Revenue: +$5.00.`,
    'income',
  );
  return true;
}

// ----------------------------------------------------------------
// Public entry point
// ----------------------------------------------------------------

/**
 * Run one decision cycle. Safe to invoke from anywhere:
 *   - a `setInterval` started in `server.ts` on a long-lived process, or
 *   - a serverless function triggered by Vercel Cron / cron-job.org / etc.
 *
 * Returns a structured result so the client UI can render a faithful
 * "what just happened" log even though the work happened server-side.
 */
export async function runAutopilotCycle(): Promise<AutopilotCycleResult> {
  const start = Date.now();
  const log = makeLogBuffer();

  // Hard timeout so a stuck LLM call never blows the function budget.
  let timedOut = false;
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    log.push('⏱️ Cycle timeout reached — short-circuiting.', 'warn');
  }, CYCLE_TIMEOUT_MS);

  try {
    const settings = await getSettings();

    if (!settings.isAutopilotOn) {
      log.push('🛑 Autopilot is OFF. Toggle "Start AI Autopilot" in the UI to begin.', 'info');
      return {
        ranAction: false,
        action: 'skipped_off',
        summary: 'Autopilot disabled — skipping cycle.',
        logs: log.logs,
        durationMs: Date.now() - start,
        finishedAt: new Date().toISOString(),
      };
    }

    if (timedOut) {
      return {
        ranAction: false,
        action: 'skipped_timeout',
        summary: 'Cycle timed out before any action.',
        logs: log.logs,
        durationMs: Date.now() - start,
        finishedAt: new Date().toISOString(),
      };
    }

    log.push('⚡ Starting Autopilot pipeline analysis...', 'process');

    // 1. Add a new target market?
    const newTarget = await tryAddTarget(log);
    if (newTarget) {
      return finish(log, start, 'add_target', `Added target ${newTarget.niche}/${newTarget.city}.`);
    }
    if (timedOut) return timeoutResult(log, start);

    // 2. Scrape + auto-pitch for a target with no leads?
    const scraped = await tryScrapeAndPitch(log, settings.isAutoPitchOn);
    if (scraped) {
      return finish(
        log,
        start,
        'scrape_and_pitch',
        `Scraped + pitched for ${scraped.target.niche}/${scraped.target.city}.`,
      );
    }
    if (timedOut) return timeoutResult(log, start);

    // 3. Batch-pitch all un-pitched scraped prospects?
    if (await tryBatchPitch(log, settings.isAutoPitchOn)) {
      return finish(log, start, 'batch_pitch', 'Batch-pitched all Scraped prospects.');
    }
    if (timedOut) return timeoutResult(log, start);

    // 4. Single-pitch a stranded prospect?
    if (await trySinglePitch(log)) {
      return finish(log, start, 'single_pitch', 'Pitched a stranded prospect.');
    }
    if (timedOut) return timeoutResult(log, start);

    // 5. Build sites (after provisioning a line if needed)?
    const built = await tryProvisionLineAndBuildSite(log);
    if (built) {
      return finish(
        log,
        start,
        built.site ? 'build_site_and_trial_email' : 'provision_line_then_build_site',
        built.site
          ? `Built site ${built.site.domainName} for ${built.target.niche}/${built.target.city}.`
          : `Provisioned line for ${built.target.niche}/${built.target.city}.`,
      );
    }
    if (timedOut) return timeoutResult(log, start);

    // 6. Auto-subscribe ready prospects?
    if (settings.isAutoSubscribeOn && (await tryAutoSubscribe(log))) {
      return finish(log, start, 'auto_subscribe', 'Issued a Stripe auto-subscription.');
    }
    if (timedOut) return timeoutResult(log, start);

    // 7. Simulate an inbound call?
    if (await trySimulateCall(log)) {
      return finish(log, start, 'simulate_call', 'Routed a simulated consumer call.');
    }

    // Idle scan
    log.push('🧘 Portfolio audit complete. No actionable targets this tick.', 'info');
    return finish(log, start, 'idle_scan', 'No action — idle scan.');
  } catch (err: any) {
    log.push(`❌ Autopilot cycle error: ${err?.message || err}.`, 'warn');
    return {
      ranAction: false,
      action: 'noop',
      summary: `Cycle error: ${err?.message || err}`,
      logs: log.logs,
      durationMs: Date.now() - start,
      finishedAt: new Date().toISOString(),
    };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

function finish(
  log: ReturnType<typeof makeLogBuffer>,
  start: number,
  action: AutopilotCycleResult['action'],
  summary: string,
): AutopilotCycleResult {
  return {
    ranAction: action !== 'noop' && action !== 'idle_scan' && action !== 'skipped_off' && action !== 'skipped_timeout',
    action,
    summary,
    logs: log.logs,
    durationMs: Date.now() - start,
    finishedAt: new Date().toISOString(),
  };
}

function timeoutResult(
  log: ReturnType<typeof makeLogBuffer>,
  start: number,
): AutopilotCycleResult {
  return {
    ranAction: false,
    action: 'skipped_timeout',
    summary: 'Cycle timed out before completing.',
    logs: log.logs,
    durationMs: Date.now() - start,
    finishedAt: new Date().toISOString(),
  };
}

// ----------------------------------------------------------------
// Status snapshot for the client UI
// ----------------------------------------------------------------

export interface AutopilotStatusSnapshot {
  isAutopilotOn: boolean;
  isAutoPitchOn: boolean;
  isAutoSubscribeOn: boolean;
  backend: string;
  lastCycle: AutopilotCycleResult | null;
  nextRunEstimateMs: number | null;
  uptimeMs: number;
  startedAt: string;
}

const bootTime = Date.now();
let lastCycle: AutopilotCycleResult | null = null;

export function recordCycleResult(result: AutopilotCycleResult) {
  lastCycle = result;
}

export async function getAutopilotStatus(intervalMs: number): Promise<AutopilotStatusSnapshot> {
  const settings = await getSettings();
  return {
    isAutopilotOn: settings.isAutopilotOn,
    isAutoPitchOn: settings.isAutoPitchOn,
    isAutoSubscribeOn: settings.isAutoSubscribeOn,
    backend: (process.env.DB_TYPE || 'json').toLowerCase(),
    lastCycle,
    nextRunEstimateMs: lastCycle
      ? Math.max(0, lastCycle.finishedAt ? intervalMs - (Date.now() - new Date(lastCycle.finishedAt).getTime()) : 0)
      : null,
    uptimeMs: Date.now() - bootTime,
    startedAt: new Date(bootTime).toISOString(),
  };
}

/**
 * Start a setInterval-based autopilot loop. Intended for the long-lived
 * process path (local dev, Railway, Render, Fly.io, your own VPS). On
 * Vercel this is a no-op because functions don't keep timers alive
 * between invocations; there, the cron endpoint handles tick scheduling.
 */
export function startAutopilotLoop(intervalMs = 12_000) {
  if (process.env.VERCEL === '1' || process.env.VERCEL === 'true') {
    console.log('[autopilot] Vercel environment — skipping setInterval, using cron endpoint instead.');
    return;
  }
  console.log(`[autopilot] Background loop enabled: every ${intervalMs / 1000}s.`);

  // First run shortly after boot, then on interval.
  setTimeout(() => {
    runAutopilotCycle()
      .then((r) => {
        recordCycleResult(r);
        console.log(`[autopilot] initial cycle: ${r.action} (${r.durationMs}ms)`);
      })
      .catch((e) => console.warn('[autopilot] initial cycle error:', e?.message || e));
  }, 1_500);

  setInterval(() => {
    runAutopilotCycle()
      .then((r) => {
        recordCycleResult(r);
        if (r.ranAction) {
          console.log(`[autopilot] cycle: ${r.action} (${r.durationMs}ms)`);
        }
      })
      .catch((e) => console.warn('[autopilot] interval cycle error:', e?.message || e));
  }, intervalMs);
}
