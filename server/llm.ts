import { KeywordMetric, CompetitorData, ScrapedLead, GeneratedSite } from "../src/types";

// Supported free models on OpenRouter
const FREE_MODELS = [
  "meta-llama/llama-3.3-70b-instruct:free",
  "meta-llama/llama-3.2-3b-instruct:free",
  "google/gemma-4-31b-it:free",
  "openrouter/free"
];

import {
  fetchRealSearchSnippets,
  parseCompetitorsFromSearchContext,
  parseLeadsFromSearchContext,
  scrapeContactInfoFromUrl
} from "../.agent/skills/web-scraper/scripts/scraper-engine";

// Robust JSON cleaning and parsing helper
function cleanAndParseJson(text: string): any {
  let cleaned = text.trim();
  // Remove markdown code block wrappers if the model returned them
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```(?:json)?\n?/i, "");
    cleaned = cleaned.replace(/\n?```$/i, "");
    cleaned = cleaned.trim();
  }
  return JSON.parse(cleaned);
}

// Unified call to LLM with Failover (Local LLM -> OpenRouter -> Groq -> Gemini)
async function callLlm(prompt: string, jsonMode = true): Promise<string> {
  const errors: string[] = [];

  // 0. Try Local LLM (Ollama or LM Studio OpenAI-compatible API)
  const localUrl = process.env.LOCAL_LLM_URL;
  if (localUrl && localUrl.trim() !== "") {
    try {
      const targetUrl = localUrl.endsWith("/chat/completions") ? localUrl : `${localUrl.replace(/\/$/, "")}/chat/completions`;
      console.log(`[LLM] Attempting Local LLM call at: ${targetUrl}`);
      const response = await fetch(targetUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: process.env.LOCAL_LLM_MODEL || "mistral",
          messages: jsonMode ? [
            { role: "system", content: "You must return a valid json object." },
            { role: "user", content: prompt }
          ] : [{ role: "user", content: prompt }],
          response_format: jsonMode ? { type: "json_object" } : undefined,
          temperature: 0.7
        })
      });

      if (response.ok) {
        const data = await response.json();
        const content = data.choices?.[0]?.message?.content;
        if (content) return content;
      } else {
        const errorText = await response.text();
        throw new Error(`Local LLM HTTP ${response.status}: ${errorText}`);
      }
    } catch (err: any) {
      console.warn(`[LLM] Local LLM failed:`, err.message || err);
      errors.push(`Local LLM (${localUrl}): ${err.message || err}`);
    }
  }

  // 1. Try OpenRouter
  const openRouterKey = process.env.OPENROUTER_API_KEY;
  if (openRouterKey && openRouterKey !== "MY_OPENROUTER_API_KEY" && openRouterKey.trim() !== "") {
    for (const model of FREE_MODELS) {
      try {
        console.log(`[LLM] Attempting OpenRouter call with model: ${model}`);
        const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${openRouterKey}`,
            "HTTP-Referer": "http://localhost:3000",
            "X-Title": "Rank & Rent OS"
          },
          body: JSON.stringify({
            model: model,
            messages: [{ role: "user", content: prompt }],
            response_format: jsonMode ? { type: "json_object" } : undefined,
            temperature: 0.7
          })
        });

        if (response.ok) {
          const data = await response.json();
          const content = data.choices?.[0]?.message?.content;
          if (content) return content;
        } else {
          const errorText = await response.text();
          throw new Error(`OpenRouter HTTP ${response.status}: ${errorText}`);
        }
      } catch (err: any) {
        console.warn(`[LLM] OpenRouter failed (${model}):`, err.message || err);
        errors.push(`OpenRouter (${model}): ${err.message || err}`);
      }
    }
  }

  // 2. Try Groq
  const groqKey = process.env.GROQ_API_KEY;
  if (groqKey && groqKey !== "MY_GROQ_API_KEY" && groqKey.trim() !== "") {
    const groqModels = ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"];
    for (const model of groqModels) {
      try {
        console.log(`[LLM] Attempting Groq call with model: ${model}`);
        const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${groqKey}`
          },
          body: JSON.stringify({
            model: model,
            messages: jsonMode ? [
              { role: "system", content: "You must return a valid json object." },
              { role: "user", content: prompt }
            ] : [{ role: "user", content: prompt }],
            response_format: jsonMode ? { type: "json_object" } : undefined,
            temperature: 0.7
          })
        });

        if (response.ok) {
          const data = await response.json();
          const content = data.choices?.[0]?.message?.content;
          if (content) return content;
        } else {
          const errorText = await response.text();
          throw new Error(`Groq HTTP ${response.status}: ${errorText}`);
        }
      } catch (err: any) {
        console.warn(`[LLM] Groq failed (${model}):`, err.message || err);
        errors.push(`Groq (${model}): ${err.message || err}`);
      }
    }
  }

  // 3. Try Gemini (Google AI Studio)
  const geminiKey = process.env.GEMINI_API_KEY;
  // Make sure geminiKey exists, is not default placeholder, and is not the OpenRouter key mapped to it
  if (geminiKey && geminiKey !== "MY_GEMINI_API_KEY" && geminiKey.trim() !== "" && !geminiKey.includes("sk-or-v1")) {
    const geminiModels = ["gemini-2.5-flash", "gemini-1.5-flash"];
    for (const model of geminiModels) {
      try {
        console.log(`[LLM] Attempting Gemini call with model: ${model}`);
        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            contents: [{
              parts: [{ text: prompt }]
            }],
            generationConfig: {
              responseMimeType: jsonMode ? "application/json" : undefined,
              temperature: 0.7
            }
          })
        });

        if (response.ok) {
          const data = await response.json();
          const content = data.candidates?.[0]?.content?.parts?.[0]?.text;
          if (content) return content;
        } else {
          const errorText = await response.text();
          throw new Error(`Gemini HTTP ${response.status}: ${errorText}`);
        }
      } catch (err: any) {
        console.warn(`[LLM] Gemini failed (${model}):`, err.message || err);
        errors.push(`Gemini (${model}): ${err.message || err}`);
      }
    }
  }

  throw new Error(`All configured AI APIs failed to respond. Verification report:\n- ${errors.join("\n- ")}`);
}

// Analyze market (keywords & competitors) grounded with real search data
export async function analyzeMarket(niche: string, city: string) {
  let searchContext = "";
  try {
    searchContext = await fetchRealSearchSnippets(`${niche} competitors in ${city}`);

    const prompt = `You are performing local SEO research. Here are real-time search engine results for "${niche}" in "${city}":
---
${searchContext}
---

Perform thorough keyword and competitor SEO research for the local niche "${niche}" in the city "${city}" using the real-world search insights above.
Provide realistic metrics based on current general search trends.
You must output a JSON object containing three properties: "keywords", "competitors", and "gmbScore".

Format requirements:
- "keywords": an array of 4 objects. Each object must have:
  * "keyword": string (e.g. "Dallas Roofing Repair")
  * "searchVolume": integer (monthly search volume, e.g. 800)
  * "difficulty": integer (difficulty to rank from 0 to 100)
  * "competition": string ("Low", "Medium", or "High")
  * "cpc": number (Estimated Cost Per Click in USD, e.g. 4.50)
- "competitors": an array of 3 objects representing actual local competitors ranking for this city. Use real domain names found in the search context if possible. Each object must have:
  * "domain": string (domain name, e.g. "roofingprodallas.com")
  * "rank": integer (organic rank from 1 to 10)
  * "estimatedTraffic": integer (estimated monthly traffic)
  * "backlinksCount": integer (estimated backlink count)
- "gmbScore": integer (GMB optimization opportunity score from 0 to 100, where 100 is extreme opportunity and 0 is saturated)

Return ONLY valid JSON that matches the schema above. Do not wrap in conversational markdown text.`;

    const rawResponse = await callLlm(prompt, true);
    return cleanAndParseJson(rawResponse);
  } catch (err) {
    console.error("Error in analyzeMarket, running fallback:", err);
    
    // Parse competitors directly from real search results snippets
    const competitors = parseCompetitorsFromSearchContext(searchContext, niche, city);
    
    const keywords = [
      { keyword: `${city} ${niche} repair`, searchVolume: 420, difficulty: 25, competition: "Medium" as const, cpc: 4.80 },
      { keyword: `best ${niche} in ${city}`, searchVolume: 280, difficulty: 32, competition: "High" as const, cpc: 5.50 },
      { keyword: `emergency ${niche} ${city}`, searchVolume: 150, difficulty: 18, competition: "Low" as const, cpc: 6.20 },
      { keyword: `${niche} contractor near me`, searchVolume: 590, difficulty: 38, competition: "High" as const, cpc: 4.10 }
    ];

    return {
      keywords,
      competitors,
      gmbScore: Math.floor(Math.random() * 20) + 45
    };
  }
}

export function cleanPhoneNumber(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const cleaned = phone.trim();
  if (cleaned.includes("555") || cleaned.includes("123-4567") || cleaned.includes("123-0099") || /555\d*/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

// Scrape Leads / Generate Prospects grounded with real business listings
export async function scrapeLeads(niche: string, city: string, targetId: string): Promise<ScrapedLead[]> {
  let searchContext = "";
  try {
    searchContext = await fetchRealSearchSnippets(`${niche} ${city} phone website email`);

    const prompt = `Here are some real-time web search results containing local business listings for "${niche}" in "${city}":
---
${searchContext}
---

Based on these actual search results, extract details for 5 real businesses operating in "${city}".
For each business, provide:
1. "name": string (real business name)
2. "website": string or null (real website URL from search results, or null if they don't seem to have one)
3. "phone": string or null (real phone number if found, or null if none found in the search context)
4. "rating": number (Google rating from 1.0 to 5.0)
5. "reviewCount": integer (review count)
6. "address": string (physical address)
7. "gmbStatus": string ("Unclaimed", "Claimed", or "Unknown")

CRITICAL: Do NOT invent or construct fake phone numbers or emails. If the exact phone number is not present in the provided search results, you MUST set "phone" to null. Never output any phone number containing '555' or mock placeholder data.
Make sure at least 2 entries have "website": null or "gmbStatus": "Unclaimed" to serve as good sales targets.
Return ONLY a valid JSON array of 5 objects matching these fields.`;

    const rawResponse = await callLlm(prompt, true);
    const scraped = cleanAndParseJson(rawResponse) as any[];

    const leads: ScrapedLead[] = scraped.map((lead, idx) => ({
      id: `lead-${targetId}-${idx}-${Date.now()}`,
      targetId,
      niche,
      city,
      name: lead.name,
      website: lead.website || null,
      phone: cleanPhoneNumber(lead.phone),
      rating: Number(lead.rating) || 0,
      reviewCount: Number(lead.reviewCount) || 0,
      address: lead.address,
      gmbStatus: lead.gmbStatus || "Unknown",
      pitchStatus: "Scraped",
      createdAt: new Date().toISOString()
    }));

    // Crawl actual website homepages for accurate, active phone/email info
    console.log(`[Scraper] Crawling websites for LLM extracted listings to verify actual phone/email...`);
    for (const lead of leads) {
      if (lead.website) {
        const contact = await scrapeContactInfoFromUrl(lead.website);
        if (contact.phone) lead.phone = cleanPhoneNumber(contact.phone);
        if (contact.email) {
          lead.notes = `[Verified Contact Info]\nEmail: ${contact.email}\nPhone: ${lead.phone || "Not found"}`;
        }
      }
    }
    return leads;
  } catch (err) {
    console.error("Error in scrapeLeads, running fallback:", err);
    // Ground fallback in real search snippets instead of fake mock list
    const fallbackLeads = await parseLeadsFromSearchContext(searchContext, targetId, niche, city);
    return fallbackLeads.map(l => ({
      ...l,
      phone: cleanPhoneNumber(l.phone)
    }));
  }
}

// Generate outreach pitch (Email + SMS)
export async function generateOutreachPitch(lead: ScrapedLead) {
  try {
    const prompt = `You are Robert, a successful lead generation / Rank & Rent entrepreneur.
Generate a compelling, non-spammy, highly consultative outreach pitch to a local business owner.
Business Name: "${lead.name}"
Location: "${lead.city}"
Website: ${lead.website ? `"${lead.website}"` : "None (No website!)"}
Google Business Profile: ${lead.gmbStatus} (Rating: ${lead.rating}, Reviews: ${lead.reviewCount})

If they have no website, highlight that you have built a pre-ranked high-performing lead generation site for ${lead.niche} in ${lead.city} and want to offer them a 100% FREE 7-Day trial (or send them a few free leads) to prove the value first.
If they have a website but unclaimed GMB, emphasize how fixing GMB and routing tracking lines will increase calls.

CRITICAL: In the email pitch, you MUST explicitly instruct the recipient to reply to you directly at your active email inbox: 'halvsiebobbproductions@gmail.com'. Use 'halvsiebobbproductions@gmail.com' in the email copy or sign-off so that any replies go to this email address.

You must output a JSON object containing:
- "emailContent": string (compelling email pitch)
- "smsContent": string (short, friendly SMS outreach message)

Return ONLY valid JSON.`;

    const rawResponse = await callLlm(prompt, true);
    return cleanAndParseJson(rawResponse);
  } catch (err) {
    console.error("Error in generateOutreachPitch, running fallback:", err);
    return {
      emailContent: `Hi ${lead.name} team,\n\nI noticed you don't have an active website for your ${lead.niche} services in ${lead.city}. I've actually pre-built a high-ranking lead generation site that is already attracting local customers. I'd love to forward you some phone calls completely free for 7 days just to prove it works.\n\nPlease reply directly to this email at halvsiebobbproductions@gmail.com if you're interested!\n\nBest,\nRobert`,
      smsContent: `Hey! I'm Robert. I set up a local lead line for ${lead.niche} in ${lead.city} and have a couple of customers looking for service right now. Want me to forward these calls to you for free this week?`
    };
  }
}

// Generate trial offer email after site deployment
export async function generateTrialOfferEmail(lead: ScrapedLead, siteUrl: string, niche: string, city: string) {
  try {
    const prompt = `You are Robert, a professional lead generation entrepreneur who builds high-ranking local service websites.
You have just built and deployed a beautiful, SEO-optimized website for a local ${niche} business in ${city}.

The live website URL is: ${siteUrl}

You are emailing the business owner at "${lead.name}" to let them know about the website you built for them.

Key points to include in the email:
1. You noticed their business and built a professional, SEO-optimized website specifically for their ${niche} services in ${city}.
2. The website is ALREADY LIVE and ranking — provide the URL: ${siteUrl}
3. You are giving them a completely FREE one-week trial of your lead generation service.
4. During the trial week, they will receive real customer calls and leads through the website at NO COST.
5. If they don't see results after the trial week, you will take down the website with zero obligation — no questions asked.
6. If they DO see results and like the service, they should reply to this email so you can discuss a fair monthly fee.
7. Emphasize that you are flexible on pricing and can work with them on the price and anything else they need.
8. Be warm, professional, and non-pushy. Make it clear this is a no-risk opportunity.

CRITICAL: The email MUST instruct the recipient to reply directly to: halvsiebobbproductions@gmail.com
Sign off the email with that email address.

You must output a JSON object containing:
- "subject": string (compelling email subject line)
- "emailContent": string (the full email body)

Return ONLY valid JSON.`;

    const rawResponse = await callLlm(prompt, true);
    return cleanAndParseJson(rawResponse);
  } catch (err) {
    console.error("Error in generateTrialOfferEmail, running fallback:", err);
    return {
      subject: `We built a free website for ${lead.name} — 1 week trial, no strings attached`,
      emailContent: `Hi ${lead.name} team,\n\nI'm Robert, and I specialize in building lead-generating websites for local ${niche} businesses.\n\nI noticed your business in ${city} and took the initiative to build a fully SEO-optimized, professional website designed to drive real customer calls directly to you.\n\nThe website is already live here: ${siteUrl}\n\nHere's what I'd like to offer:\n\n✅ A completely FREE one-week trial — real leads, real calls, zero cost\n✅ If you don't see results after the week, I'll take the site down. No questions asked, no obligation.\n✅ If you DO see results and want to keep the leads flowing, just reply to this email and we can discuss a monthly fee that works for your budget.\n\nI'm very flexible on pricing and happy to work with you on whatever you need.\n\nThis is a zero-risk opportunity to get more customers without spending a dime upfront. The website is already ranking and ready to go.\n\nPlease reply directly to halvsiebobbproductions@gmail.com and I'll get back to you right away.\n\nLooking forward to helping your business grow!\n\nBest,\nRobert\nhalvsiebobbproductions@gmail.com`
    };
  }
}

// Generate landing page details (HTML/Tailwind)
export async function generateLandingPage(niche: string, city: string, phone: string, whisper: string): Promise<GeneratedSite> {
  const targetId = `site-target-${Date.now()}`;
  try {
    const prompt = `You are an elite web designer and Rank & Rent SEO copywriter.
Generate a highly converting, fully responsive local landing page for "${niche}" in "${city}".
The landing page will have a prominent phone number tracking line: "${phone}".
We will route calls through this tracking line.

You must output a JSON object containing:
1. "siteTitle": SEO-optimized title (e.g. "Best ${niche} Services in ${city} | Free Quotes")
2. "metaDescription": SEO description containing phone number
3. "primaryColor": Suggested hex color theme (e.g., "#0284c7")
4. "heroHeadline": SEO-optimized hero headline
5. "heroSubheadline": Conversion-optimized subheadline
6. "services": array of at least 3 strings (services provided)
7. "htmlCode": Complete, beautiful, production-ready HTML code using Tailwind CSS for design. It should contain About Us, Services, Why Choose Us, Free Quote Form, Testimonials, and embed the phone number "${phone}" into call-to-action buttons. The form should submit with a success alert message. Do not include markdown wraps inside this string.

Return ONLY a valid JSON object matching these fields.`;

    const rawResponse = await callLlm(prompt, true);
    const data = cleanAndParseJson(rawResponse);

    return {
      id: `site-${Date.now()}`,
      targetId,
      niche,
      city,
      domainName: `${city.toLowerCase().replace(/\s+/g, '')}${niche.toLowerCase().replace(/\s+/g, '')}.com`,
      siteTitle: data.siteTitle,
      metaDescription: data.metaDescription,
      templateId: "modern-business",
      primaryColor: data.primaryColor || "#2563eb",
      heroHeadline: data.heroHeadline,
      heroSubheadline: data.heroSubheadline,
      services: data.services || [],
      htmlCode: data.htmlCode,
      createdAt: new Date().toISOString()
    };
  } catch (err) {
    console.error("Error in generateLandingPage, running fallback:", err);
    // Return high-quality fallback landing page HTML
    const fallbackTitle = `Affordable ${niche} in ${city} | Certified Local Professionals`;
    const fallbackMeta = `Need trusted ${niche} services in ${city}? Get fast, free estimate quotes and exceptional local services. Call ${phone} today!`;
    const fallbackHeadline = `Top-Rated ${niche} Services in ${city}`;
    const fallbackSub = `Get a Fast Free Quote & 100% Satisfaction Guarantee. Call Now!`;
    const services = ["Emergency Repairs", "Premium Quality Service", "Free Inspections & Consultations"];
    const fallbackHtml = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${fallbackTitle}</title>
    <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-slate-50 text-slate-800 font-sans">
    <header class="bg-white border-b border-slate-100 sticky top-0 z-50">
        <div class="max-w-7xl mx-auto px-4 py-4 flex flex-col sm:flex-row justify-between items-center gap-4">
            <div class="flex items-center gap-2">
                <span class="text-2xl font-black tracking-tight text-blue-600">${city} ${niche}</span>
            </div>
            <a href="tel:${phone}" class="bg-blue-600 hover:bg-blue-700 text-white font-bold px-6 py-3 rounded-full flex items-center gap-2 transition duration-200 shadow-md">
                <span>📞 Call Now: ${phone}</span>
            </a>
        </div>
    </header>

    <section class="relative bg-slate-900 text-white overflow-hidden py-24 px-4 text-center">
        <div class="absolute inset-0 bg-gradient-to-r from-blue-950 to-slate-950 opacity-90"></div>
        <div class="relative max-w-4xl mx-auto">
            <span class="text-blue-400 font-bold tracking-wider uppercase text-sm block mb-4">Professional & Reliable</span>
            <h1 class="text-4xl sm:text-5xl font-extrabold tracking-tight leading-tight mb-6">${fallbackHeadline}</h1>
            <p class="text-lg sm:text-xl text-slate-300 max-w-2xl mx-auto mb-10">${fallbackSub}</p>
            <div class="flex flex-col sm:flex-row justify-center items-center gap-4">
                <a href="tel:${phone}" class="w-full sm:w-auto bg-blue-500 hover:bg-blue-600 text-white font-black text-xl px-10 py-5 rounded-xl shadow-lg transition duration-200">
                    Call ${phone}
                </a>
                <a href="#quote" class="w-full sm:w-auto bg-slate-800 hover:bg-slate-700 text-slate-200 font-medium px-8 py-5 rounded-xl border border-slate-700 transition duration-200">
                    Get Free Quote
                </a>
            </div>
        </div>
    </section>

    <section class="py-20 px-4 max-w-7xl mx-auto">
        <div class="text-center mb-16">
            <h2 class="text-3xl font-bold tracking-tight text-slate-900">Our Premium Services</h2>
            <div class="w-16 h-1 bg-blue-600 mx-auto mt-4 rounded"></div>
        </div>
        <div class="grid md:grid-cols-3 gap-8">
            <div class="bg-white p-8 rounded-2xl shadow-sm border border-slate-100 hover:shadow-md transition">
                <div class="text-blue-600 text-3xl mb-4">🔧</div>
                <h3 class="text-xl font-bold mb-3">Residential Repairs</h3>
                <p class="text-slate-600">Complete solutions tailored for your home. Done right the first time by verified local experts.</p>
            </div>
            <div class="bg-white p-8 rounded-2xl shadow-sm border border-slate-100 hover:shadow-md transition">
                <div class="text-blue-600 text-3xl mb-4">🏢</div>
                <h3 class="text-xl font-bold mb-3">Commercial Contracting</h3>
                <p class="text-slate-600">Reliable scheduling and robust commercial support for business owners in our local communities.</p>
            </div>
            <div class="bg-white p-8 rounded-2xl shadow-sm border border-slate-100 hover:shadow-md transition">
                <div class="text-blue-600 text-3xl mb-4">⚡</div>
                <h3 class="text-xl font-bold mb-3">Emergency Support</h3>
                <p class="text-slate-600">24/7 dispatched calls ready to solve your issues immediately. Fast arrival and honest pricing.</p>
            </div>
        </div>
    </section>

    <section id="quote" class="bg-slate-100 py-20 px-4">
        <div class="max-w-4xl mx-auto bg-white rounded-3xl shadow-xl overflow-hidden grid md:grid-cols-2">
            <div class="bg-blue-600 text-white p-12 flex flex-col justify-between">
                <div>
                    <h2 class="text-3xl font-extrabold mb-6">Request A Free Quote</h2>
                    <p class="text-blue-100 mb-8">Let us know what you need, and a local technician will contact you shortly with an estimate.</p>
                </div>
                <div>
                    <p class="font-bold">Need Immediate Help?</p>
                    <a href="tel:${phone}" class="text-2xl font-black hover:underline">${phone}</a>
                </div>
            </div>
            <form class="p-12 space-y-6" onsubmit="event.preventDefault(); alert('Thank you! Your request has been submitted successfully.');">
                <div>
                    <label class="block text-sm font-bold text-slate-700 mb-2">Full Name</label>
                    <input type="text" required class="w-full border border-slate-200 rounded-xl px-4 py-3 focus:outline-none focus:ring-2 focus:ring-blue-600">
                </div>
                <div>
                    <label class="block text-sm font-bold text-slate-700 mb-2">Phone Number</label>
                    <input type="tel" required class="w-full border border-slate-200 rounded-xl px-4 py-3 focus:outline-none focus:ring-2 focus:ring-blue-600">
                </div>
                <div>
                    <label class="block text-sm font-bold text-slate-700 mb-2">Service Needed</label>
                    <textarea rows="3" required class="w-full border border-slate-200 rounded-xl px-4 py-3 focus:outline-none focus:ring-2 focus:ring-blue-600" placeholder="Describe your project..."></textarea>
                </div>
                <button type="submit" class="w-full bg-blue-600 hover:bg-blue-700 text-white font-bold py-4 rounded-xl transition duration-200 shadow-md">
                    Send Request
                </button>
            </form>
        </div>
    </section>

    <footer class="bg-slate-900 text-slate-400 py-12 px-4 text-center border-t border-slate-800">
        <p>&copy; ${new Date().getFullYear()} ${city} ${niche} Pro Leads. All rights reserved.</p>
        <p class="text-xs mt-2 text-slate-600">This lead generation site connects local customers with fully certified local service partners. Calls are forwarded to local licensed contractors.</p>
    </footer>
</body>
</html>`;

    return {
      id: `site-${Date.now()}`,
      targetId,
      niche,
      city,
      domainName: `${city.toLowerCase().replace(/\s+/g, '')}${niche.toLowerCase().replace(/\s+/g, '')}.com`,
      siteTitle: fallbackTitle,
      metaDescription: fallbackMeta,
      templateId: "modern-business",
      primaryColor: "#2563eb",
      heroHeadline: fallbackHeadline,
      heroSubheadline: fallbackSub,
      services,
      htmlCode: fallbackHtml,
      createdAt: new Date().toISOString()
    };
  }
}

// Error formatting helper
export function formatLlmError(err: any): string {
  if (!err) return "An unknown error occurred.";
  const msg = err.message || String(err);

  try {
    const errorMatch = msg.match(/\{.*\}/s);
    if (errorMatch) {
      const parsed = JSON.parse(errorMatch[0]);
      if (parsed.error && parsed.error.message) {
        return parsed.error.message;
      }
    }
  } catch (e) {
    // Ignore JSON parsing errors
  }

  if (msg.includes("429") || msg.toLowerCase().includes("quota") || msg.toLowerCase().includes("rate limit")) {
    return `OpenRouter API Quota/Rate Limit (429). Please verify your OpenRouter API Key in the secrets or check your OpenRouter dashboard.`;
  }
  if (msg.includes("401") || msg.toLowerCase().includes("unauthorized") || msg.toLowerCase().includes("invalid api key")) {
    return `OpenRouter Authentication Error (401). Please check that your OpenRouter API Key is correctly configured.`;
  }

  return msg;
}

// Alias for compatibility
export const formatGeminiError = formatLlmError;
