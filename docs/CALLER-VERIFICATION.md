# Caller verification by text message

When someone phones and says who they are, staff can check that the caller is holding the mobile phone
you have on record for that person: the service texts a six-digit code to that number, the caller reads
it out, and the member of staff types in what they hear.

## How it works
1. The member of staff opens **Verify**, enters the mobile number **already on the person's record**
   and, optionally, a case or tenancy reference.
2. The service texts a one-time code to that number through your SMTP2GO account:
   > Together Housing: your code is 123456. Read it only to the Together Housing staff member you are
   > on the phone with now. Not on a call with us? Ignore this text.
3. The caller reads the code out. The member of staff types it in and the **service** says whether it
   matches. The code is never shown on the staff screen.
4. The result (matched, not matched, ran out of time) is written to the audit log against the member
   of staff, with the number masked and the reference.

The wording of the text is fixed. The feature cannot be used to send any other message.

## What a match does and does not show
A match shows that the caller can read texts sent to that number at this moment. It does **not** show:
* that the number belongs to the person, unless it is the number you already held for them. A code
  sent to a number the caller gives you during the call proves nothing, and the page says so;
* that nobody else has the phone, or that the number has not been moved to another SIM by fraud.

Treat it as one factor alongside your usual security questions, not a replacement for them.

## Safeguards
| Risk | Control |
|---|---|
| Staff "confirm" without really checking | The server compares the code; staff never see it. Only a keyed hash of the code is stored. |
| Guessing the code | Six digits, a capped number of wrong tries (default 5), short life (default 10 minutes). A wrong try closes nothing until the cap; then the check is closed and the right code no longer works. |
| Texting a number over and over | One number: at most 3 codes in 15 minutes and 10 in a day, whoever asks. Each member of staff: an hourly limit. The organisation: a daily limit. |
| Expensive or unexpected destinations | Only numbers starting with an allowed prefix can be texted (default `+447`, UK mobiles). |
| The caller is tricked into reading out a code | The text names the organisation, says to read it only to staff on a call in progress, and to ignore it otherwise. |
| Phone numbers kept longer than needed | The full number is held only while a code is live and is erased when the check ends. Afterwards only a masked form (country code and last three digits) and a keyed hash remain; rows are deleted after 30 days. The audit log keeps the masked number. |
| The API key leaks | Stored encrypted (AES-256-GCM, like the mail password), never returned by the API or shown again, never written to logs or error messages. |
| Anyone can use it | Off by default. Available to everyone who can send files, or only to people an administrator chooses. Auditors cannot use it. Settings changes need a recent sign-in and a reason and are audited. |

## Setting it up (Administration → Caller verification)
1. In SMTP2GO, make sure SMS is enabled and in credit on the account, and create an **API key**
   that is permitted to send SMS.
2. Paste the key into **New SMTP2GO API key** and choose the **account region** (Europe uses
   `eu-api.smtp2go.com`).
3. Optionally set the **sender name or number**. It must be one your SMTP2GO account may use. Leave
   it empty to let SMTP2GO pick.
4. Tick **Turn caller verification on**, choose who may use it, give a reason and save.
5. **Firewall:** this server must be able to make outbound HTTPS (port 443) connections to the API
   host for your region. Nothing inbound is needed.
6. Use **Send a test text** with your own mobile. It reports exactly what SMTP2GO replied.

## What is not confirmed
* SMTP2GO accepting a text is not the same as the text arriving. The service records "accepted by the
  provider"; it does not track delivery to the handset. If a caller says nothing arrived, send a new
  code (up to three per check) or fall back to your other checks.
* The SMTP2GO client is tested against a local stand-in that follows SMTP2GO's published API, not
  against the live service. The test-text button is the check that the real account, key, sender and
  firewall all work.
* Sender names are subject to SMTP2GO's and the mobile networks' rules, which this service cannot see.

## API summary
`POST /api/caller-checks` {phone, reference?} → `POST /api/caller-checks/:id/confirm` {code} →
`verified | wrong | failed | expired`; also `/resend`, `/cancel`, `GET /api/caller-checks` (own recent),
`GET /api/caller-checks/status`. Integration tests: `apps/api/src/test/23-caller-check.test.ts`.
