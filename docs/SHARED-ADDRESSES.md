# Shared sending addresses

Some mail should come from a team rather than a person: a data protection team answering a subject
access request, for example. A shared sending address lets named members of staff send (or request)
files from a team mailbox instead of their own address.

## What it does
* An administrator adds the address and the name recipients should see, then ticks the people who may
  use it: **Administration → Shared sending addresses**.
* Those people, and nobody else, get a **From** line in the Send and Request composers. With one
  address it is a tick box ("Send from team@…"); with several it is a list. It is never ticked by default.
* When it is used:
  * the invitation, reminders and one-time-code emails are sent **from** the shared address, with
    replies going to it;
  * the emails and the recipient's page show the shared name and address **instead of** the member of
    staff's;
  * the transfer still belongs to the member of staff: it is in their Sent list, download notices go to
    them, and the audit log records them as the sender, with the shared address noted (`sentFrom`).

## Who can use it
Membership is decided only by an administrator and is enforced on the server, not by hiding the tick
box: creating, editing and sending are each checked against the list.
* Only people with the sender or administrator role can be chosen.
* The check is repeated at the moment of sending. If someone drafts a transfer and is then taken off
  the list (or the address is switched off or removed), the send is refused until they untick it.
* Adding an address, changing who may use it, switching it off, removing it and testing it all need a
  recent sign-in and are written to the audit log (`admin.send_as_*`) with the people added or removed.
* Removing an address does not rewrite history: transfers already sent from it keep showing it.

## Before relying on it: the mail side
The application can ask the mail server to send from any address; whether that works, and whether the
message is trusted when it arrives, is decided by your email provider and DNS.
1. The mail relay account (SMTP settings) must be allowed to send as the shared address. With most
   providers this means the address or its whole domain is a verified sender.
2. The domain's SPF and DKIM must cover the relay, as for the service's normal address. A shared
   address on a different domain needs its own records.
3. Use **Send a test to me** on the address. It sends one message from the shared address to the
   administrator pressing the button (never to anyone else) and reports what the mail server said.
   Check that it arrives and is not marked as junk.
4. Make sure the mailbox is read: replies from recipients go there.

## Limits
* Recipients are shown the team, not the individual. If a recipient needs to know who handled their
  case, say so in the note.
* A person who may use the address can send anything from it that the transfer policy allows; there
  is no second approval step.
