import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { ImapFlow } from "npm:imapflow@1.0.164";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

// ── Load secrets from vault ──
async function getSecret(name: string): Promise<string> {
  const { data, error } = await supabase.rpc('get_secret', { secret_name: name });
  if (error || !data) {
    // Fallback to env var
    const envVal = Deno.env.get(name);
    if (envVal) return envVal;
    throw new Error(`Secret '${name}' not found in vault or env`);
  }
  return data;
}

async function getSecretOptional(name: string): Promise<string> {
  try {
    return await getSecret(name);
  } catch {
    return Deno.env.get(name) || "";
  }
}

// ── ATS sender patterns ──
const ATS_PATTERNS = [
  /no-?reply@greenhouse\.io/i,
  /no-?reply@.*\.greenhouse\.io/i,
  /@lever\.co/i,
  /@ashbyhq\.com/i,
  /@myworkday\.com/i,
  /@myworkdayjobs\.com/i,
  /talent|recruit|hiring|careers|hr@/i,
  /noreply.*@/i,
];

interface EmailMsg {
  uid: number;
  messageId: string;
  from: string;
  fromName: string;
  to: string;
  subject: string;
  bodySnippet: string;
  date: Date;
}

// ── Fetch recent emails via IMAP ──
async function fetchRecentEmails(imapEmail: string, imapPass: string, imapServer: string, hoursBack = 2): Promise<EmailMsg[]> {
  const client = new ImapFlow({
    host: imapServer,
    port: 993,
    secure: true,
    auth: { user: imapEmail, pass: imapPass },
    logger: false,
  });

  const emails: EmailMsg[] = [];

  try {
    await client.connect();
    const lock = await client.getMailboxLock("INBOX");

    try {
      const since = new Date(Date.now() - hoursBack * 60 * 60 * 1000);
      const uids = await client.search({ since }, { uid: true });
      if (!uids || uids.length === 0) return emails;

      const recentUids = uids.slice(-50);

      for await (const msg of client.fetch(recentUids, {
        uid: true,
        envelope: true,
        bodyStructure: true,
        source: { start: 0, maxLength: 4000 },
      })) {
        const env = msg.envelope;
        if (!env) continue;

        const fromAddr = env.from?.[0]?.address || "";
        const fromName = env.from?.[0]?.name || "";
        const toAddr = env.to?.[0]?.address || "";
        const subject = env.subject || "";
        const messageId = env.messageId || `uid-${msg.uid}`;

        const isATS = ATS_PATTERNS.some(p => p.test(fromAddr) || p.test(fromName));
        const isJobRelated = /interview|application|applied|candidate|position|role|offer|reject|move forward|next step/i.test(subject);

        if (!isATS && !isJobRelated) continue;

        let bodySnippet = "";
        try {
          const source = msg.source?.toString() || "";
          const bodyStart = source.indexOf("\r\n\r\n");
          if (bodyStart > -1) {
            bodySnippet = source.substring(bodyStart + 4, bodyStart + 2004)
              .replace(/<[^>]*>/g, " ")
              .replace(/\s+/g, " ")
              .trim()
              .substring(0, 500);
          }
        } catch { /* ignore */ }

        emails.push({ uid: msg.uid, messageId, from: fromAddr, fromName, to: toAddr, subject, bodySnippet, date: env.date || new Date() });
      }
    } finally {
      lock.release();
    }
    await client.logout();
  } catch (err) {
    console.error("IMAP error:", err);
    try { await client.logout(); } catch { /* ignore */ }
  }

  return emails;
}

// ── Classify email with GPT-4o-mini ──
async function classifyEmail(email: EmailMsg, companies: string[], openaiKey: string): Promise<{ classification: string; confidence: number; matchedCompany: string }> {
  const prompt = `You are classifying a job application email. Given the email below, determine:
1. classification: one of: confirmation, rejection, interview_request, assessment, follow_up, unknown
2. confidence: 0.0 to 1.0
3. matched_company: which company from the list this email is from (or "unknown")

Companies I applied to: ${companies.join(", ")}

Email:
From: ${email.fromName} <${email.from}>
Subject: ${email.subject}
Body: ${email.bodySnippet}

Rules:
- "interview_request" = they want to schedule an interview, talk, or meet
- "assessment" = they want me to take a test, coding challenge, or assessment
- "confirmation" = confirming they received my application
- "rejection" = they are not moving forward
- "follow_up" = general status update or follow-up
- "unknown" = not clearly job-application related

Respond ONLY with JSON: {"classification": "...", "confidence": 0.X, "matched_company": "..."}`;

  const resp = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${openaiKey}` },
    body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: prompt }], temperature: 0.1, max_tokens: 100 }),
  });

  const data = await resp.json();
  const text = data.choices?.[0]?.message?.content || "{}";

  try {
    const parsed = JSON.parse(text.replace(/```json?\n?|```/g, "").trim());
    return { classification: parsed.classification || "unknown", confidence: parsed.confidence || 0.5, matchedCompany: parsed.matched_company || "unknown" };
  } catch {
    return { classification: "unknown", confidence: 0.3, matchedCompany: "unknown" };
  }
}

// ── Send Twilio SMS ──
async function sendSMS(message: string, twilioSid: string, twilioAuth: string, twilioFrom: string, notifyPhone: string): Promise<boolean> {
  if (!twilioSid || !twilioAuth || !twilioFrom || !notifyPhone) {
    console.log("Twilio not configured - skipping SMS:", message);
    return false;
  }

  try {
    const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${twilioSid}/Messages.json`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Authorization": "Basic " + btoa(`${twilioSid}:${twilioAuth}`) },
      body: new URLSearchParams({ To: notifyPhone, From: twilioFrom, Body: message }),
    });

    if (!resp.ok) { console.error("Twilio error:", await resp.text()); return false; }
    console.log("SMS sent:", message);
    return true;
  } catch (err) {
    console.error("SMS failed:", err);
    return false;
  }
}

// ── Match email to application ──
async function findApplication(companyName: string): Promise<string | null> {
  if (!companyName || companyName === "unknown") return null;
  const { data } = await supabase.from("applications").select("id").ilike("company", `%${companyName}%`).order("applied_at", { ascending: false }).limit(1);
  return data?.[0]?.id || null;
}

// ── Main handler ──
Deno.serve(async (_req: Request) => {
  const startTime = Date.now();
  console.log("check-emails: starting...");

  try {
    // Load secrets from vault
    const [imapEmail, imapPass, imapServer, openaiKey, twilioSid, twilioAuth, twilioFrom, notifyPhone] = await Promise.all([
      getSecret('IMAP_EMAIL'),
      getSecret('IMAP_APP_PASSWORD'),
      getSecretOptional('IMAP_SERVER').then(v => v || 'imap.gmail.com'),
      getSecret('OPENAI_API_KEY'),
      getSecretOptional('TWILIO_ACCOUNT_SID'),
      getSecretOptional('TWILIO_AUTH_TOKEN'),
      getSecretOptional('TWILIO_FROM_NUMBER'),
      getSecretOptional('NOTIFY_PHONE_NUMBER'),
    ]);

    console.log(`Secrets loaded. IMAP: ${imapEmail}, Twilio configured: ${!!twilioSid}`);

    // Get list of companies we've applied to
    const { data: apps } = await supabase.from("applications").select("company").order("applied_at", { ascending: false });
    const companies = [...new Set((apps || []).map((a: any) => a.company))];
    console.log(`Companies applied to: ${companies.join(", ")}`);

    // Fetch recent emails
    const emails = await fetchRecentEmails(imapEmail, imapPass, imapServer, 2);
    console.log(`Found ${emails.length} ATS-related emails`);

    let newCount = 0;
    let interviewCount = 0;

    for (const email of emails) {
      // Dedup
      const { data: existing } = await supabase.from("application_emails").select("id").eq("message_id", email.messageId).limit(1);
      if (existing && existing.length > 0) continue;

      // Classify
      const result = await classifyEmail(email, companies, openaiKey);
      console.log(`  ${email.subject} → ${result.classification} (${result.confidence}) [${result.matchedCompany}]`);

      // Find matching application
      const appId = await findApplication(result.matchedCompany);

      // Insert email record
      const { error: insertErr } = await supabase.from("application_emails").insert({
        application_id: appId,
        from_address: email.from,
        from_name: email.fromName,
        to_address: email.to,
        subject: email.subject,
        body_snippet: email.bodySnippet,
        received_at: email.date.toISOString(),
        message_id: email.messageId,
        classification: result.classification,
        confidence: result.confidence,
        matched_company: result.matchedCompany,
      });

      if (insertErr) { console.error("Insert error:", insertErr); continue; }
      newCount++;

      // Update application response_status
      if (appId && result.confidence >= 0.7) {
        const statusMap: Record<string, string> = {
          confirmation: "confirmed",
          interview_request: "interview_requested",
          assessment: "assessment",
          rejection: "rejected",
          follow_up: "follow_up",
        };
        const newStatus = statusMap[result.classification];
        if (newStatus) {
          await supabase.from("applications").update({ response_status: newStatus }).eq("id", appId);
        }
      }

      // Send SMS for interview requests
      if (result.classification === "interview_request" && result.confidence >= 0.7) {
        const sent = await sendSMS(`Interview request from ${result.matchedCompany}! Subject: ${email.subject.substring(0, 80)}`, twilioSid, twilioAuth, twilioFrom, notifyPhone);
        if (sent) {
          await supabase.from("application_emails").update({ sms_sent: true, sms_sent_at: new Date().toISOString() }).eq("message_id", email.messageId);
        }
        interviewCount++;
      }

      // Also SMS for assessments
      if (result.classification === "assessment" && result.confidence >= 0.7) {
        await sendSMS(`Assessment/test from ${result.matchedCompany}! Subject: ${email.subject.substring(0, 80)}`, twilioSid, twilioAuth, twilioFrom, notifyPhone);
      }
    }

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    const summary = { emails_scanned: emails.length, new_processed: newCount, interview_alerts: interviewCount, elapsed_seconds: elapsed, companies_tracked: companies.length };
    console.log("check-emails: done", summary);

    return new Response(JSON.stringify(summary), { headers: { "Content-Type": "application/json" } });
  } catch (err) {
    console.error("check-emails error:", err);
    return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers: { "Content-Type": "application/json" } });
  }
});
