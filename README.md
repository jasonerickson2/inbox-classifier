# Inbox Classifier

With applications out at dozens of companies, the replies pile up fast and they all look the same in a list: confirmations, rejections, interview requests, take-home assessments. I didn't want to read through all of it every day. I wanted a dashboard that showed live status per company and a text when something actually needed me.

So this reads recent mail, keeps only the job-application traffic, has GPT-4o-mini sort each message into confirmation, rejection, interview request, assessment, or follow-up, matches it to the right application in Postgres, updates the status, and texts me through Twilio when an interview or assessment lands.

I ended up building it three times, once for each runtime I wanted to try. That part was on purpose. It's a clean way to see what each platform is actually good at.

## apps-script/

Google Apps Script version. Runs hourly on Google's servers under your own Gmail authorization, so there's no OAuth token to refresh and no machine to keep on. Secrets live in Script Properties. This is the one I'd recommend starting with: paste it into script.google.com, set the properties listed in the file header, add an hourly trigger, done.

## edge-function/

Supabase Edge Function in Deno/TypeScript. Opens a raw IMAP connection over TLS from the edge runtime using ImapFlow, pulls secrets from Supabase Vault (with env fallback), dedupes by message ID, and only writes a status change when classification confidence is 0.7 or higher. Schedule it with pg_cron or an external ping.

Before committing to this architecture I wrote a five-line probe function to confirm the Deno edge runtime could actually do TLS sockets to imap.gmail.com. It could. Cheap test, saved a possible dead end.

## python/

The original. IMAP polling with curated sender and subject filters (the keyword lists came from watching real ATS traffic), OpenAI classification, Supabase update, SMS via carrier email-to-SMS gateway as a free alternative to Twilio.

## Classification

All three use the same prompt shape: here's the email, here's the list of companies I applied to, hand back JSON with a category, a confidence score, and the matched company. Anything the model isn't sure about gets stored but doesn't move the status. The categories feed a color-coded pipeline view so I can see the whole funnel at a glance.

## Notes

The sender and subject filter lists are the real value here. Running every email through the model would be slow and cost money for nothing, so the filters throw out the bulk of the inbox noise before anything reaches GPT. The keyword lists came from watching real ATS mail and noting what actually shows up.
