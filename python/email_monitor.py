"""
email_monitor.py
----------------
Keeps a tight eye on the Gmail inbox for job-application emails and updates the
dashboard + sends alerts. Two concerns split by time-sensitivity:

  * Verification CODES needed mid-apply are fetched in real time elsewhere
    (email_reader.py, called by the agentic Workday flow).
  * STATUS emails (application received, interview/next-steps, assessment,
    rejection, offer) are polled here on a schedule (hourly), classified, matched
    to a row in the `applications` table, and written to `response_status` so the
    Application Tracker shows live, color-coded status. Interviews/offers also
    trigger an alert.

Design follows the open-source trackers (JustAJobApp, CareerSync): a NARROW
filter (known ATS sender domains + application keywords, minus noise) so we only
ever look at job mail, then LLM classification, storing only metadata.

Usage:
  python3 email_monitor.py --hours 24 --dry-run     # read-only, prints findings
  python3 email_monitor.py --hours 2                # poll + update DB + alert
"""

import argparse
import email
import imaplib
import json
import os
import re
import smtplib
import sys
from email.header import decode_header
from email.mime.text import MIMEText
from datetime import datetime, timedelta, timezone
from pathlib import Path

from dotenv import load_dotenv
from openai import OpenAI

load_dotenv(dotenv_path=Path(__file__).parent / ".env")

IMAP_SERVER = os.getenv("IMAP_SERVER", "imap.gmail.com")
IMAP_EMAIL = os.getenv("IMAP_EMAIL", "")
IMAP_APP_PASSWORD = os.getenv("IMAP_APP_PASSWORD", "")
OPENAI_API_KEY = os.getenv("OPENAI_API_KEY")
SUPABASE_URL = os.getenv("SUPABASE_URL", "")
SUPABASE_KEY = os.getenv("SUPABASE_SERVICE_ROLE_KEY", "")
# Where to send alerts. Set ALERT_SMS_GATEWAY to a carrier email-to-SMS address
# (e.g. 7635551234@vtext.com for Verizon) to receive an actual TEXT for free via
# Gmail SMTP. Falls back to emailing IMAP_EMAIL (pushes to the phone's mail app).
ALERT_TO = os.getenv("ALERT_SMS_GATEWAY") or os.getenv("ALERT_TO") or IMAP_EMAIL

import logging
logger = logging.getLogger("email_monitor")
logging.basicConfig(level=logging.INFO, format="%(asctime)s - %(name)s - %(levelname)s - %(message)s")

# --- Narrow filter (adapted from JustAJobApp's public applied_email_filter.yaml) ---
FROM_INCLUDE = [
    "careers@", "ashbyhq.com", "greenhouse.io", "greenhouse-mail.io",
    "smartrecruiters.com", "myworkday.com", "@hire.lever.co", "lever.co",
    "@docusign.net", "icims.com", "jobvite.com", "workable.com", "bamboohr",
    "inmail-hit-reply@linkedin.com", "hit-reply@linkedin.com",
    "recruiting@", "talent@", "recruiter@",
]  # dropped generic noreply@/no-reply@ (caught Netlify/Apple/Google noise)
SUBJECT_INCLUDE = [
    "application received", "application submitted", "application has been submitted",
    "thank you for applying", "thanks for applying", "thank you for your application",
    "thank you for your interest", "your application", "received your application",
    "next step", "next steps", "interview", "assessment", "recruiting screen",
    "recruitment screen", "phone screen", "scheduling", "schedule", "round",
    "offer", "moving forward", "unfortunately", "not moving forward", "status of your application",
]
SUBJECT_EXCLUDE = [
    "verify your candidate account", "account created", "welcome to the", "% off",
    "sign in link", "newsletter", "found jobs", "mock interview", "posted",
    "matched new opportunities", "job search council", "do you want to finish your application",
    "new jobs", "recommended jobs", "job alert", "digest",
    "security alert", "confirm your signup", "privacy statement", "set up your",
    "take your project live", "ads setting", "partner ads", "sign-in attempt",
]
FROM_EXCLUDE = [
    "newsletter@", "notifications@github.com", "messaging-digest-noreply@linkedin.com",
    "@mail.beehiiv.com", "@groups.io", "@substack.com", "info@", "support@", "hello@",
    "member@", "digest", "marketing@",
]

CATEGORIES = ["confirmation", "interview", "assessment", "rejection", "offer", "verification_code", "other"]
ALERT_CATEGORIES = {"interview", "offer", "assessment"}


def _decode(s):
    if not s:
        return ""
    parts = decode_header(s)
    out = ""
    for txt, enc in parts:
        out += txt.decode(enc or "utf-8", errors="ignore") if isinstance(txt, bytes) else txt
    return out


def _body_text(msg) -> str:
    if msg.is_multipart():
        for part in msg.walk():
            if part.get_content_type() == "text/plain":
                try:
                    return part.get_payload(decode=True).decode(errors="ignore")
                except Exception:
                    continue
        # fallback to html stripped
        for part in msg.walk():
            if part.get_content_type() == "text/html":
                try:
                    html = part.get_payload(decode=True).decode(errors="ignore")
                    return re.sub(r"<[^>]+>", " ", html)
                except Exception:
                    continue
        return ""
    try:
        payload = msg.get_payload(decode=True)
        txt = payload.decode(errors="ignore") if payload else ""
        return re.sub(r"<[^>]+>", " ", txt) if "<html" in txt.lower() else txt
    except Exception:
        return ""


def _passes_filter(sender: str, subject: str) -> bool:
    s_from, s_subj = sender.lower(), subject.lower()
    if any(x in s_from for x in FROM_EXCLUDE):
        return False
    if any(x in s_subj for x in SUBJECT_EXCLUDE):
        return False
    return any(x in s_from for x in FROM_INCLUDE) or any(x in s_subj for x in SUBJECT_INCLUDE)


def fetch_recent_job_emails(hours: int = 24) -> list:
    """Return [{sender, subject, date, body}] for job-related emails in the window."""
    if not IMAP_EMAIL or not IMAP_APP_PASSWORD:
        raise RuntimeError("IMAP_EMAIL / IMAP_APP_PASSWORD not configured")
    M = imaplib.IMAP4_SSL(IMAP_SERVER, 993)
    M.login(IMAP_EMAIL, IMAP_APP_PASSWORD)
    M.select("INBOX")
    since = (datetime.now() - timedelta(hours=hours)).strftime("%d-%b-%Y")
    typ, data = M.search(None, f'(SINCE {since})')
    ids = data[0].split() if data and data[0] else []
    out = []
    for mid in ids[-120:]:  # cap
        typ, md = M.fetch(mid, "(RFC822)")
        if not md or not md[0]:
            continue
        msg = email.message_from_bytes(md[0][1])
        sender = _decode(msg.get("From", ""))
        subject = _decode(msg.get("Subject", ""))
        if not _passes_filter(sender, subject):
            continue
        out.append({
            "sender": sender, "subject": subject,
            "date": msg.get("Date", ""), "body": _body_text(msg)[:2500],
        })
    M.logout()
    return out


def classify_email(sender: str, subject: str, body: str) -> dict:
    """LLM classify -> {category, company, summary}. Cheap model, metadata only."""
    client = OpenAI(api_key=OPENAI_API_KEY)
    prompt = (
        "Classify this job-application email. Return JSON: "
        '{"category": one of '
        f"{CATEGORIES}, "
        '"company": "the hiring company name", '
        '"summary": "<=12 word summary of what it says"}. '
        "Categories: confirmation=application received/thanks for applying; "
        "interview=invite or scheduling an interview/phone screen/next steps; "
        "assessment=online assessment/coding test/take-home; "
        "rejection=not moving forward/unfortunately; offer=job offer; "
        "verification_code=contains a login/verification code; other=anything else.\n\n"
        f"FROM: {sender}\nSUBJECT: {subject}\nBODY: {body[:1500]}"
    )
    try:
        r = client.chat.completions.create(
            model="gpt-4o-mini",
            messages=[{"role": "user", "content": prompt}],
            temperature=0, response_format={"type": "json_object"}, max_tokens=120,
        )
        d = json.loads(r.choices[0].message.content)
        if d.get("category") not in CATEGORIES:
            d["category"] = "other"
        return d
    except Exception as e:
        logger.warning(f"classify failed: {e}")
        return {"category": "other", "company": "", "summary": ""}


def _supabase():
    from supabase import create_client
    return create_client(SUPABASE_URL, SUPABASE_KEY)


def match_application(sb, company: str):
    """Find the applications row whose company best matches. Returns row dict or None."""
    if not company:
        return None
    comp = company.lower().strip()
    rows = sb.table("applications").select("id,company,title,response_status").execute().data or []
    for r in rows:
        rc = (r.get("company") or "").lower()
        if rc and (rc in comp or comp in rc or rc.split()[0] == comp.split()[0]):
            return r
    return None


def send_alert(subject_line: str, body: str) -> bool:
    # Prefer a real Twilio SMS if creds are present (env or, in the Edge version,
    # Supabase secrets). Falls back to Gmail SMTP (which can hit a carrier
    # email-to-SMS gateway, also delivering a real text).
    sid = os.getenv("TWILIO_ACCOUNT_SID")
    tok = os.getenv("TWILIO_AUTH_TOKEN")
    t_from = os.getenv("TWILIO_FROM")
    t_to = os.getenv("TWILIO_TO")
    if sid and tok and t_from and t_to:
        try:
            import urllib.request, urllib.parse, base64
            data = urllib.parse.urlencode({"From": t_from, "To": t_to, "Body": f"{subject_line}\n{body[:300]}"}).encode()
            req = urllib.request.Request(
                f"https://api.twilio.com/2010-04-01/Accounts/{sid}/Messages.json",
                data=data,
                headers={"Authorization": "Basic " + base64.b64encode(f"{sid}:{tok}".encode()).decode()},
            )
            urllib.request.urlopen(req, timeout=15)
            logger.info(f"  ALERT (Twilio SMS) to {t_to}: {subject_line}")
            return True
        except Exception as e:
            logger.warning(f"  Twilio send failed ({e}); falling back to email")
    if not ALERT_TO or not IMAP_APP_PASSWORD:
        logger.warning("No alert target / SMTP creds -- skipping alert")
        return False
    try:
        msg = MIMEText(body)
        msg["Subject"] = subject_line
        msg["From"] = IMAP_EMAIL
        msg["To"] = ALERT_TO
        with smtplib.SMTP("smtp.gmail.com", 587) as s:
            s.starttls()
            s.login(IMAP_EMAIL, IMAP_APP_PASSWORD)
            s.sendmail(IMAP_EMAIL, [ALERT_TO], msg.as_string())
        logger.info(f"  ALERT sent to {ALERT_TO}: {subject_line}")
        return True
    except Exception as e:
        logger.warning(f"  alert send failed: {e}")
        return False


def run_monitor(hours: int = 2, dry_run: bool = False):
    emails = fetch_recent_job_emails(hours)
    logger.info(f"Found {len(emails)} job-related emails in last {hours}h")
    sb = None if dry_run else _supabase()
    results = []
    for e in emails:
        c = classify_email(e["sender"], e["subject"], e["body"])
        cat, company = c.get("category"), c.get("company", "")
        line = f"[{cat}] {company} | {e['subject'][:55]} | {c.get('summary','')}"
        results.append(line)
        logger.info("  " + line)
        if dry_run or cat in ("other", "verification_code"):
            continue
        app = match_application(sb, company)
        if not app:
            logger.info(f"    (no matching application for '{company}')")
            continue
        try:
            sb.table("applications").update({
                "response_status": cat,
                "response_checked_at": datetime.now(timezone.utc).isoformat(),
                "confirmation_text": (c.get("summary", "") or e["subject"])[:300],
                "classification_source": "email_monitor",
            }).eq("id", app["id"]).execute()
            logger.info(f"    -> {app['company']} response_status = {cat}")
        except Exception as ex:
            logger.warning(f"    DB update failed: {ex}")
        if cat in ALERT_CATEGORIES and app.get("response_status") != cat:
            send_alert(
                f"Job update: {cat.upper()} - {app['company']}",
                f"{cat.upper()} for {app['company']} ({app.get('title','')}).\n"
                f"Subject: {e['subject']}\nFrom: {e['sender']}\n{c.get('summary','')}",
            )
    return results


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--hours", type=int, default=2)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    run_monitor(hours=args.hours, dry_run=args.dry_run)
