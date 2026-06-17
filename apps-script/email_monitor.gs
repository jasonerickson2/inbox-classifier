/**
 * email_monitor.gs - Google Apps Script job-application inbox monitor.
 *
 * Runs hourly on Google's servers (no Mac needed, no OAuth token expiry - it runs
 * under your own authorization). For each recent job-related email it:
 *   1. classifies it via OpenAI (confirmation/interview/assessment/rejection/offer/code/other)
 *   2. matches it to a row in your Supabase `applications` table (by company)
 *   3. writes response_status so the dashboard shows live, color-coded status
 *   4. texts you via Twilio on interview / offer / assessment
 *
 * SETUP (one time):
 *   1. Go to script.google.com -> New project -> paste this file.
 *   2. Project Settings -> Script Properties, add:
 *        OPENAI_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
 *        TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM, TWILIO_TO
 *   3. Run monitorInbox() once -> approve the Gmail/External-requests permissions.
 *   4. Triggers (clock icon) -> Add Trigger -> monitorInbox, Time-driven, Hourly.
 */

// ---- config ----
function P(k){ return PropertiesService.getScriptProperties().getProperty(k) || ''; }

var FROM_INCLUDE = ['careers@','greenhouse.io','greenhouse-mail.io','ashbyhq.com','smartrecruiters.com',
  'myworkday.com','hire.lever.co','lever.co','docusign.net','icims.com','jobvite.com','workable.com','bamboohr',
  'inmail-hit-reply@linkedin.com','hit-reply@linkedin.com','recruiting@','talent@','recruiter@'];
var SUBJECT_INCLUDE = ['application received','application submitted','thank you for applying','thanks for applying',
  'thank you for your application','your application','received your application','next step','next steps','interview',
  'assessment','phone screen','recruiting screen','scheduling','schedule','round','offer','moving forward','unfortunately','status of your application'];
var SUBJECT_EXCLUDE = ['verify your candidate account','account created','welcome to the','% off','sign in link',
  'newsletter','found jobs','mock interview','matched new opportunities','job alert','digest','new jobs','recommended jobs',
  'security alert','confirm your signup','privacy statement','set up your','take your project live','ads setting','partner ads','sign-in attempt'];
var FROM_EXCLUDE = ['newsletter@','notifications@github.com','messaging-digest-noreply@linkedin.com','beehiiv.com',
  'groups.io','substack.com','info@','support@','hello@','member@','marketing@'];
var ALERT_CATS = {interview:1, offer:1, assessment:1};

function passesFilter(from, subj){
  var f=from.toLowerCase(), s=subj.toLowerCase();
  if (FROM_EXCLUDE.some(function(x){return f.indexOf(x)>=0;})) return false;
  if (SUBJECT_EXCLUDE.some(function(x){return s.indexOf(x)>=0;})) return false;
  return FROM_INCLUDE.some(function(x){return f.indexOf(x)>=0;}) || SUBJECT_INCLUDE.some(function(x){return s.indexOf(x)>=0;});
}

function classify(from, subj, body){
  var prompt = 'Classify this job-application email. Return JSON {"category":one of '
    + '["confirmation","interview","assessment","rejection","offer","verification_code","other"],'
    + '"company":"hiring company","summary":"<=12 words"}. '
    + 'interview=invite/scheduling a screen or interview; assessment=coding test/take-home; '
    + 'rejection=not moving forward; offer=job offer; confirmation=application received; '
    + 'verification_code=login code.\n\nFROM: '+from+'\nSUBJECT: '+subj+'\nBODY: '+body.substring(0,1500);
  var res = UrlFetchApp.fetch('https://api.openai.com/v1/chat/completions', {
    method:'post', contentType:'application/json',
    headers:{Authorization:'Bearer '+P('OPENAI_API_KEY')},
    muteHttpExceptions:true,
    payload: JSON.stringify({model:'gpt-4o-mini', temperature:0,
      response_format:{type:'json_object'}, max_tokens:120,
      messages:[{role:'user', content:prompt}]})
  });
  try { return JSON.parse(JSON.parse(res.getContentText()).choices[0].message.content); }
  catch(e){ return {category:'other', company:'', summary:''}; }
}

function sbGet(company){
  var url = P('SUPABASE_URL')+'/rest/v1/applications?select=id,company,title,response_status';
  var res = UrlFetchApp.fetch(url, {headers:{apikey:P('SUPABASE_SERVICE_ROLE_KEY'),
    Authorization:'Bearer '+P('SUPABASE_SERVICE_ROLE_KEY')}, muteHttpExceptions:true});
  var rows = JSON.parse(res.getContentText()||'[]');
  var c = (company||'').toLowerCase();
  for (var i=0;i<rows.length;i++){
    var rc=(rows[i].company||'').toLowerCase();
    if (rc && (c.indexOf(rc)>=0 || rc.indexOf(c)>=0)) return rows[i];
  }
  return null;
}

function sbUpdate(id, cat, summary){
  var url = P('SUPABASE_URL')+'/rest/v1/applications?id=eq.'+id;
  UrlFetchApp.fetch(url, {method:'patch', contentType:'application/json',
    headers:{apikey:P('SUPABASE_SERVICE_ROLE_KEY'), Authorization:'Bearer '+P('SUPABASE_SERVICE_ROLE_KEY'), Prefer:'return=minimal'},
    muteHttpExceptions:true,
    payload: JSON.stringify({response_status:cat, response_checked_at:new Date().toISOString(),
      confirmation_text:(summary||'').substring(0,300), classification_source:'gmail_apps_script'})});
}

function sendSms(text){
  var sid=P('TWILIO_ACCOUNT_SID'); if(!sid) return;
  var url='https://api.twilio.com/2010-04-01/Accounts/'+sid+'/Messages.json';
  UrlFetchApp.fetch(url, {method:'post', muteHttpExceptions:true,
    headers:{Authorization:'Basic '+Utilities.base64Encode(sid+':'+P('TWILIO_AUTH_TOKEN'))},
    payload:{From:P('TWILIO_FROM'), To:P('TWILIO_TO'), Body:text.substring(0,300)}});
}

function monitorInbox(){
  // job-ish threads from the last ~2 hours (overlap is fine; updates are idempotent)
  var threads = GmailApp.search('newer_than:2h -in:sent', 0, 60);
  var seen = PropertiesService.getScriptProperties().getProperty('SEEN_IDS') || '';
  var seenSet = {}; seen.split(',').forEach(function(x){seenSet[x]=1;});
  var newSeen = [];
  for (var t=0;t<threads.length;t++){
    var msgs = threads[t].getMessages();
    var m = msgs[msgs.length-1];
    var id = m.getId();
    if (seenSet[id]) continue;
    newSeen.push(id);
    var from=m.getFrom(), subj=m.getSubject()||'';
    if (!passesFilter(from, subj)) continue;
    var body=(m.getPlainBody()||'').substring(0,2000);
    var c = classify(from, subj, body);
    if (c.category==='other' || c.category==='verification_code') continue;
    var app = sbGet(c.company);
    if (!app) { Logger.log('no match: '+c.company+' / '+subj); continue; }
    if (app.response_status !== c.category){
      sbUpdate(app.id, c.category, c.summary);
      Logger.log(app.company+' -> '+c.category);
      if (ALERT_CATS[c.category]) sendSms(c.category.toUpperCase()+': '+app.company+' ('+(app.title||'')+'). '+(c.summary||subj));
    }
  }
  // remember last 400 message ids to avoid reprocessing
  var keep = (newSeen.concat(seen.split(','))).filter(Boolean).slice(0,400);
  PropertiesService.getScriptProperties().setProperty('SEEN_IDS', keep.join(','));
}
